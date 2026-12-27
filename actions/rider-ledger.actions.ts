'use server';

/**
 * @file actions/rider-ledger.actions.ts
 * @description Elevated-administrator Server Actions for F-05 Rider Ledger (Phase 2C-D).
 *
 * SECURITY BOUNDARIES:
 * - Every exported action independently calls `verifyElevatedAdminAuth()` (SUPER_ADMIN / ADMIN only).
 * - DELIVERY MANAGER (even with legacy persisted `delivery:settle`), RIDER, CUSTOMER, and GUEST are denied.
 * - Actor metadata is derived exclusively from the live server-verified auth result; client-supplied
 *   actor fields are rejected by strict Zod schemas.
 * - Database readiness is required; financial operations fail closed and never fall back to MockDb.
 * - Soft-deleted riders remain visible for COD settlement, statements, reconciliation, and verified
 *   reversals, while wallet adjustments on soft-deleted riders are blocked inside the same transaction.
 * - Reversals enforce `original.partnerId === expectedPartnerId` inside the same transaction session.
 *
 * IMPORTANT LIMITATIONS (DO NOT MODIFY PROTECTED SERVICES):
 * - `reconcileRiderLedger()` is wrapped in `executeWithOptionalTransaction(..., { allowStandaloneFallback: false })`,
 *   which currently invokes `session.startTransaction()` without an explicit `readConcern: { level: 'snapshot' }`.
 *   Actual MongoDB snapshot isolation guarantees require a real replica-set staging test.
 * - `reconcileRiderLedger()` loads all ledger entries for a rider in memory.
 * - `getRiderLedgerEntries()` uses offset/limit pagination (default 50, max 100), not cursor pagination.
 *
 * Strict TypeScript: ZERO `any`.
 */

import { Types } from 'mongoose';
import { z } from 'zod';
import { connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { isElevatedAdminRole, verifyElevatedAdminAuth } from '@/lib/auth-guard';
import { AppError, handleActionError } from '@/lib/error-handler';
import { errorResponse, successResponse, type ActionResult } from '@/lib/response';
import { escapeRegex } from '@/lib/sanitize';
import {
  adjustRiderWallet,
  getRiderLedgerEntries,
  reconcileRiderLedger,
  reverseRiderLedgerEntry,
  settleRiderCod,
  type RiderLedgerMutationResult,
} from '@/lib/services/rider-ledger.service';
import { executeWithOptionalTransaction } from '@/lib/services/wallet.service';
import { DeliveryPartner } from '@/models/DeliveryPartner';
import { RiderLedgerEntry } from '@/models/RiderLedgerEntry';
import {
  RiderLedgerActorType,
  RiderLedgerBucket,
  UserRole,
  type DeliveryPartnerStatus,
  type IRiderLedgerEntry,
  type ReconcileRiderLedgerResult,
  type RiderLedgerActorInput,
} from '@/types';

const MAX_IDEMPOTENCY_KEY_LEN = 160;
const MIN_NOTE_LEN = 5;
const MAX_NOTE_LEN = 500;
const DEFAULT_STATEMENT_LIMIT = 50;
const MAX_STATEMENT_LIMIT = 100;
const POSITIVE_PKR_STRING_REGEX = /^\d+(?:\.\d{1,2})?$/;

export type RiderLedgerRosterFilter = 'all' | 'active' | 'soft_deleted' | 'outstanding_cod';

export interface LedgerRiderSummary {
  _id: string;
  name: string;
  phone: string;
  city: string;
  status: DeliveryPartnerStatus;
  isDeleted: boolean;
  walletBalance: number;
  codCollectedBalance: number;
  totalDeliveries: number;
}

export interface RidersForLedgerResult {
  riders: LedgerRiderSummary[];
  totalOutstandingCod: number;
  softDeletedOutstandingCod: number;
  totalCount: number;
  activeCount: number;
  softDeletedCount: number;
}

const objectIdSchema = (label: string) =>
  z
    .string({ message: `${label} must be a valid identifier string.` })
    .trim()
    .refine((value) => Types.ObjectId.isValid(value), {
      message: `Invalid ${label}.`,
    });

const mandatoryNoteSchema = z
  .string({ message: 'A reason/note is required for this financial operation.' })
  .trim()
  .min(MIN_NOTE_LEN, `Reason/note must be at least ${MIN_NOTE_LEN} characters.`)
  .max(MAX_NOTE_LEN, `Reason/note cannot exceed ${MAX_NOTE_LEN} characters.`);

const idempotencyKeySchema = z
  .string({ message: 'Idempotency key is required.' })
  .trim()
  .min(1, 'Idempotency key is required.')
  .max(MAX_IDEMPOTENCY_KEY_LEN, `Idempotency key cannot exceed ${MAX_IDEMPOTENCY_KEY_LEN} characters.`);

function hasAtMostTwoDecimals(value: number): boolean {
  const str = String(value);
  if (str.includes('e-') || str.includes('E-')) {
    return false;
  }
  if (str.includes('e') || str.includes('E')) {
    return true;
  }
  const dotIndex = str.indexOf('.');
  if (dotIndex === -1) {
    return true;
  }
  return str.length - dotIndex - 1 <= 2;
}

/**
 * Strictly parses a positive PKR amount with at most two decimal places.
 * Rejects zero, negative values, NaN, Infinity, malformed strings, and 3+ decimal places.
 * Never rounds or silently converts invalid inputs.
 */
function parseStrictPositivePkrAmount(
  raw: unknown,
  label: string
): { ok: true; value: number } | { ok: false; error: string } {
  if (typeof raw === 'string') {
    if (raw.length === 0 || raw !== raw.trim()) {
      return { ok: false, error: `${label} must be a valid positive PKR amount.` };
    }
    if (!POSITIVE_PKR_STRING_REGEX.test(raw)) {
      return {
        ok: false,
        error: `${label} must be a positive PKR amount with at most two decimal places.`,
      };
    }
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { ok: false, error: `${label} must be a finite PKR amount greater than 0.` };
    }
    return { ok: true, value: parsed };
  }

  if (typeof raw === 'number') {
    if (Object.is(raw, -0) || !Number.isFinite(raw) || raw <= 0) {
      return { ok: false, error: `${label} must be a finite PKR amount greater than 0.` };
    }
    if (!hasAtMostTwoDecimals(raw)) {
      return {
        ok: false,
        error: `${label} cannot have more than two decimal places.`,
      };
    }
    return { ok: true, value: raw };
  }

  return { ok: false, error: `${label} must be a positive PKR amount.` };
}

const positivePkrSchema = (label: string) =>
  z.unknown().transform((raw, ctx): number => {
    const parsed = parseStrictPositivePkrAmount(raw, label);
    if (!parsed.ok) {
      ctx.addIssue({
        code: 'custom',
        message: parsed.error,
      });
      return z.NEVER;
    }
    return parsed.value;
  });

const settleRiderCodSchema = z
  .object({
    partnerId: objectIdSchema('delivery partner ID'),
    amountReceived: positivePkrSchema('Settlement amountReceived'),
    idempotencyKey: idempotencyKeySchema,
    note: mandatoryNoteSchema,
  })
  .strict();

const adjustRiderWalletSchema = z
  .object({
    partnerId: objectIdSchema('delivery partner ID'),
    direction: z.enum(['credit', 'debit'], {
      message: 'Adjustment direction must be either "credit" or "debit".',
    }),
    amount: positivePkrSchema('Wallet adjustment amount'),
    idempotencyKey: idempotencyKeySchema,
    note: mandatoryNoteSchema,
  })
  .strict();

const reverseRiderLedgerEntrySchema = z
  .object({
    expectedPartnerId: objectIdSchema('expected delivery partner ID'),
    originalEntryId: objectIdSchema('original ledger entry ID'),
    idempotencyKey: idempotencyKeySchema,
    note: mandatoryNoteSchema,
  })
  .strict();

const reconcilePartnerIdSchema = objectIdSchema('delivery partner ID');

const getStatementSchema = z
  .object({
    partnerId: objectIdSchema('delivery partner ID'),
    bucket: z.enum([RiderLedgerBucket.WALLET, RiderLedgerBucket.COD]).optional(),
    limit: z
      .number({ message: 'Limit must be a number.' })
      .int('Limit must be an integer.')
      .min(1, 'Limit must be at least 1.')
      .max(MAX_STATEMENT_LIMIT, `Limit cannot exceed ${MAX_STATEMENT_LIMIT}.`)
      .optional(),
    offset: z
      .number({ message: 'Offset must be a number.' })
      .int('Offset must be an integer.')
      .min(0, 'Offset cannot be negative.')
      .optional(),
  })
  .strict();

const getRidersForLedgerSchema = z
  .object({
    filter: z.enum(['all', 'active', 'soft_deleted', 'outstanding_cod']).optional(),
    search: z.string().trim().max(100, 'Search query cannot exceed 100 characters.').optional(),
  })
  .strict();

export interface SettleRiderCodActionInput {
  partnerId: string;
  amountReceived: number | string;
  idempotencyKey: string;
  note: string;
}

export interface AdjustRiderWalletActionInput {
  partnerId: string;
  direction: 'credit' | 'debit';
  amount: number | string;
  idempotencyKey: string;
  note: string;
}

export interface ReverseRiderLedgerEntryActionInput {
  expectedPartnerId: string;
  originalEntryId: string;
  idempotencyKey: string;
  note: string;
}

export interface GetRiderLedgerStatementActionInput {
  partnerId: string;
  bucket?: RiderLedgerBucket;
  limit?: number;
  offset?: number;
}

export interface GetRidersForLedgerActionInput {
  filter?: RiderLedgerRosterFilter;
  search?: string;
}

async function requireElevatedLedgerActor(): Promise<
  { ok: true; actor: RiderLedgerActorInput; role: UserRole } | { ok: false; error: string }
> {
  const auth = await verifyElevatedAdminAuth();
  if (!auth.authorized || !auth.userId || !isElevatedAdminRole(auth.role)) {
    return {
      ok: false,
      error: 'Unauthorized: Elevated administrator clearance required.',
    };
  }

  const cleanUserId = auth.userId.trim();
  if (!cleanUserId || !Types.ObjectId.isValid(cleanUserId)) {
    return {
      ok: false,
      error: 'Unauthorized: Valid administrator identifier required.',
    };
  }

  const isSuperAdmin = auth.role === UserRole.SUPER_ADMIN;
  return {
    ok: true,
    role: auth.role as UserRole,
    actor: {
      actorType: RiderLedgerActorType.ADMIN,
      actorId: cleanUserId,
      actorName: isSuperAdmin ? 'Super Admin' : 'Admin',
    },
  };
}

async function ensureDbConnectedForLedger(): Promise<ActionResult<never> | null> {
  await connectToDatabase();
  if (!isDatabaseConnected()) {
    return errorResponse(
      'Database connection unavailable. Rider ledger operation was not applied.'
    );
  }
  return null;
}

function toSafeBalanceNumber(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value === 0 ? 0 : value;
  }
  return 0;
}

function formatZodError(error: z.ZodError): ActionResult<never> {
  const fieldErrors: Record<string, string[]> = {};
  for (const issue of error.issues) {
    const path = issue.path.join('.') || 'general';
    if (!fieldErrors[path]) {
      fieldErrors[path] = [];
    }
    fieldErrors[path].push(issue.message);
  }
  const firstMessage =
    error.issues[0]?.message || 'Validation failed. Please correct the highlighted fields.';
  return errorResponse(firstMessage, fieldErrors);
}

/**
 * 1. Partial or full COD office settlement for active or soft-deleted riders.
 * Delegates all balance and ledger updates atomically to `settleRiderCod()`.
 */
export async function settleRiderCodAction(
  input: SettleRiderCodActionInput
): Promise<ActionResult<RiderLedgerMutationResult>> {
  try {
    const auth = await requireElevatedLedgerActor();
    if (!auth.ok) return errorResponse(auth.error);

    const parsed = settleRiderCodSchema.safeParse(input);
    if (!parsed.success) return formatZodError(parsed.error);

    const dbErr = await ensureDbConnectedForLedger();
    if (dbErr) return dbErr;

    return await settleRiderCod({
      partnerId: parsed.data.partnerId,
      amountReceived: parsed.data.amountReceived,
      idempotencyKey: parsed.data.idempotencyKey,
      note: parsed.data.note,
      actor: auth.actor,
    });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * 2. Forward wallet credit or debit adjustment for active (non-soft-deleted) riders only.
 * Enforces `isDeleted !== true` inside the same MongoDB transaction session before calling
 * `adjustRiderWallet()`, preventing TOCTOU races against concurrent soft-deletion.
 */
export async function adjustRiderWalletAction(
  input: AdjustRiderWalletActionInput
): Promise<ActionResult<RiderLedgerMutationResult>> {
  try {
    const auth = await requireElevatedLedgerActor();
    if (!auth.ok) return errorResponse(auth.error);

    const parsed = adjustRiderWalletSchema.safeParse(input);
    if (!parsed.success) return formatZodError(parsed.error);

    const dbErr = await ensureDbConnectedForLedger();
    if (dbErr) return dbErr;

    const { partnerId, direction, amount, idempotencyKey, note } = parsed.data;
    const delta = direction === 'credit' ? amount : -amount;

    return await executeWithOptionalTransaction<ActionResult<RiderLedgerMutationResult>>(
      async (session) => {
        if (!session) {
          throw new AppError('Active MongoDB transaction session is required.');
        }

        const partner = await DeliveryPartner.findById(partnerId)
          .select('isDeleted')
          .session(session)
          .lean();
        if (!partner) {
          return errorResponse('Delivery partner not found.');
        }
        if (partner.isDeleted === true) {
          return errorResponse(
            'Wallet adjustments are blocked for soft-deleted delivery partners.'
          );
        }

        return await adjustRiderWallet(
          {
            partnerId,
            delta,
            idempotencyKey,
            note,
            actor: auth.actor,
          },
          { session }
        );
      },
      { allowStandaloneFallback: false }
    );
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * 3. Full compensating reversal for an existing ledger entry belonging to `expectedPartnerId`.
 * Verifies `String(original.partnerId) === expectedPartnerId` inside the same MongoDB transaction
 * session before delegating to `reverseRiderLedgerEntry()`.
 */
export async function reverseRiderLedgerEntryAction(
  input: ReverseRiderLedgerEntryActionInput
): Promise<ActionResult<RiderLedgerMutationResult>> {
  try {
    const auth = await requireElevatedLedgerActor();
    if (!auth.ok) return errorResponse(auth.error);

    const parsed = reverseRiderLedgerEntrySchema.safeParse(input);
    if (!parsed.success) return formatZodError(parsed.error);

    const dbErr = await ensureDbConnectedForLedger();
    if (dbErr) return dbErr;

    const { expectedPartnerId, originalEntryId, idempotencyKey, note } = parsed.data;

    return await executeWithOptionalTransaction<ActionResult<RiderLedgerMutationResult>>(
      async (session) => {
        if (!session) {
          throw new AppError('Active MongoDB transaction session is required.');
        }

        const original = await RiderLedgerEntry.findById(originalEntryId)
          .select('partnerId')
          .session(session)
          .lean();
        if (!original) {
          return errorResponse('Original ledger entry not found.');
        }
        if (String(original.partnerId) !== expectedPartnerId) {
          return errorResponse(
            'Cross-rider reversal rejected: original ledger entry does not belong to the selected rider.'
          );
        }

        return await reverseRiderLedgerEntry(
          {
            originalEntryId,
            idempotencyKey,
            note,
            actor: auth.actor,
          },
          { session }
        );
      },
      { allowStandaloneFallback: false }
    );
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * 4. Read-only reconciliation wrapped in `executeWithOptionalTransaction(..., { allowStandaloneFallback: false })`.
 * NOTE: `executeWithOptionalTransaction()` calls `session.startTransaction()` without an explicit
 * `readConcern: { level: 'snapshot' }` option; real MongoDB replica-set snapshot isolation must
 * be verified in staging before claiming strict snapshot guarantees.
 * Also note that `reconcileRiderLedger()` loads all entries for the rider into memory.
 */
export async function reconcileRiderLedgerAction(
  partnerId: string
): Promise<ActionResult<ReconcileRiderLedgerResult>> {
  try {
    const auth = await requireElevatedLedgerActor();
    if (!auth.ok) return errorResponse(auth.error);

    const parsed = reconcilePartnerIdSchema.safeParse(partnerId);
    if (!parsed.success) return formatZodError(parsed.error);

    const dbErr = await ensureDbConnectedForLedger();
    if (dbErr) return dbErr;

    return await executeWithOptionalTransaction<ActionResult<ReconcileRiderLedgerResult>>(
      async (session) => {
        if (!session) {
          throw new AppError('Active MongoDB transaction session is required.');
        }

        return await reconcileRiderLedger(parsed.data, auth.actor, { session });
      },
      { allowStandaloneFallback: false }
    );
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * 5. Read-only paginated ledger statement for elevated administrators (active and soft-deleted riders).
 * Preserves `getRiderLedgerEntries()` offset/limit pagination (default 50, max 100) and sort order.
 */
export async function getRiderLedgerStatementAction(
  input: GetRiderLedgerStatementActionInput
): Promise<ActionResult<IRiderLedgerEntry[]>> {
  try {
    const auth = await requireElevatedLedgerActor();
    if (!auth.ok) return errorResponse(auth.error);

    const parsed = getStatementSchema.safeParse(input);
    if (!parsed.success) return formatZodError(parsed.error);

    const dbErr = await ensureDbConnectedForLedger();
    if (dbErr) return dbErr;

    return await getRiderLedgerEntries(
      {
        partnerId: parsed.data.partnerId,
        bucket: parsed.data.bucket,
        limit: parsed.data.limit ?? DEFAULT_STATEMENT_LIMIT,
        offset: parsed.data.offset ?? 0,
      },
      {
        actorType: RiderLedgerActorType.ADMIN,
        actorId: auth.actor.actorId,
      }
    );
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * 6. Elevated-admin-only read-only rider roster including soft-deleted riders and COD totals.
 * Never returns passwords, password hashes, tokenVersion, or sensitive auth metadata.
 * Does not alter ordinary dispatch queries (`getAllDeliveryPartners`, `getDeliveryPartnerById`).
 */
export async function getRidersForLedgerAction(
  filters?: GetRidersForLedgerActionInput
): Promise<ActionResult<RidersForLedgerResult>> {
  try {
    const auth = await requireElevatedLedgerActor();
    if (!auth.ok) return errorResponse(auth.error);

    const parsed = getRidersForLedgerSchema.safeParse(filters ?? {});
    if (!parsed.success) return formatZodError(parsed.error);

    const dbErr = await ensureDbConnectedForLedger();
    if (dbErr) return dbErr;

    const filterMode: RiderLedgerRosterFilter = parsed.data.filter ?? 'all';
    const query: Record<string, unknown> = {};

    if (filterMode === 'active') {
      query.isDeleted = false;
    } else if (filterMode === 'soft_deleted') {
      query.isDeleted = true;
    } else if (filterMode === 'outstanding_cod') {
      query.codCollectedBalance = { $gt: 0 };
    }

    if (parsed.data.search) {
      const escaped = escapeRegex(parsed.data.search);
      if (escaped) {
        const regex = new RegExp(escaped, 'i');
        query.$or = [{ name: regex }, { phone: regex }, { city: regex }];
      }
    }

    const [docs, allSummaryDocs] = await Promise.all([
      DeliveryPartner.find(query)
        .select('_id name phone city status isDeleted walletBalance codCollectedBalance totalDeliveries')
        .sort({ isDeleted: 1, codCollectedBalance: -1, name: 1 })
        .lean(),
      DeliveryPartner.find({})
        .select('isDeleted codCollectedBalance')
        .lean(),
    ]);

    let totalOutstandingCod = 0;
    let softDeletedOutstandingCod = 0;
    let activeCount = 0;
    let softDeletedCount = 0;

    for (const row of allSummaryDocs) {
      const deleted = Boolean(row.isDeleted);
      if (deleted) {
        softDeletedCount += 1;
      } else {
        activeCount += 1;
      }
      const cod = toSafeBalanceNumber(row.codCollectedBalance);
      if (cod > 0) {
        totalOutstandingCod += cod;
        if (deleted) {
          softDeletedOutstandingCod += cod;
        }
      }
    }

    const riders: LedgerRiderSummary[] = docs.map((doc) => ({
      _id: String(doc._id),
      name: typeof doc.name === 'string' ? doc.name : '',
      phone: typeof doc.phone === 'string' ? doc.phone : '',
      city: typeof doc.city === 'string' ? doc.city : '',
      status: doc.status as DeliveryPartnerStatus,
      isDeleted: Boolean(doc.isDeleted),
      walletBalance: toSafeBalanceNumber(doc.walletBalance),
      codCollectedBalance: toSafeBalanceNumber(doc.codCollectedBalance),
      totalDeliveries:
        typeof doc.totalDeliveries === 'number' && Number.isFinite(doc.totalDeliveries)
          ? doc.totalDeliveries
          : 0,
    }));

    return successResponse({
      riders,
      totalOutstandingCod,
      softDeletedOutstandingCod,
      totalCount: allSummaryDocs.length,
      activeCount,
      softDeletedCount,
    });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}
