/**
 * @file lib/services/rider-ledger.service.ts
 * @description Server-only core service for append-only delivery rider financial ledger operations.
 * Manages separate `wallet` and `cod` buckets atomically inside MongoDB ACID transactions via
 * `executeWithOptionalTransaction(..., { allowStandaloneFallback: false })`.
 *
 * IMPORTANT — AUTHORIZATION BOUNDARY:
 * This module is an internal service (NOT a Server Action endpoint). Phase 2C Server Actions MUST
 * verify live database identity and role via `verifyElevatedAdminAuth()` (SUPER_ADMIN / ADMIN)
 * before invoking privileged methods here. Defense-in-depth `actor.actorType` checks below reject
 * unauthorized actor types such as MANAGER or RIDER on financial mutations and reconciliation.
 *
 * Strict TypeScript: ZERO `any`.
 */

import 'server-only';
import mongoose, { Types } from 'mongoose';
import { isDatabaseConnected } from '@/lib/db/connect';
import { AppError, handleActionError } from '@/lib/error-handler';
import { errorResponse, successResponse, type ActionResult } from '@/lib/response';
import {
  executeWithOptionalTransaction,
  isTransientTransactionError,
  isUnknownCommitResultError,
} from '@/lib/services/wallet.service';
import { DeliveryPartner } from '@/models/DeliveryPartner';
import { RiderLedgerEntry } from '@/models/RiderLedgerEntry';
import {
  RiderLedgerActorType,
  RiderLedgerBucket,
  RiderLedgerDirection,
  RiderLedgerEntryType,
  type AdjustRiderWalletInput,
  type GetRiderLedgerEntriesInput,
  type IRiderLedgerEntry,
  type OpeningBalanceCutoverResult,
  type ReconcileRiderLedgerResult,
  type RecordDeliveryCompletionLedgerInput,
  type RecordOpeningBalanceInput,
  type ReverseRiderLedgerEntryInput,
  type RiderLedgerActorInput,
  type RiderLedgerBucketReconciliation,
  type RiderLedgerCallerContext,
  type RiderLedgerReconciliationStatus,
  type SettleRiderCodInput,
} from '@/types';

const ARITHMETIC_EPSILON = 1e-6;
const MAX_IDEMPOTENCY_KEY_LEN = 160;
const MAX_NOTE_LEN = 500;
const MAX_CUTOVER_BATCH_LEN = 120;
const MAX_ACTOR_ID_LEN = 128;
const MAX_ACTOR_NAME_LEN = 120;
const DEFAULT_LEDGER_PAGE_SIZE = 50;
const MAX_LEDGER_PAGE_SIZE = 100;

export interface RiderLedgerServiceOptions {
  session?: mongoose.ClientSession;
}

export interface RiderLedgerMutationResult {
  entry: IRiderLedgerEntry;
  balanceBefore: number;
  balanceAfter: number;
  idempotentReplay: boolean;
}

export interface DeliveryCompletionLedgerResult {
  commissionEntry: IRiderLedgerEntry;
  codEntry: IRiderLedgerEntry | null;
  walletBefore: number;
  walletAfter: number;
  codBefore: number;
  codAfter: number;
}

interface MongoDuplicateErrorLike {
  code?: number;
  message?: string;
  keyPattern?: Record<string, unknown>;
}

interface NormalizedActor {
  actorType: RiderLedgerActorType;
  actorId: string;
  actorName?: string;
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as MongoDuplicateErrorLike;
  return (
    candidate.code === 11000 ||
    (typeof candidate.message === 'string' && candidate.message.includes('E11000'))
  );
}

function duplicateErrorMessage(error: unknown, fallback: string): string {
  if (!error || typeof error !== 'object') return fallback;
  const candidate = error as MongoDuplicateErrorLike;
  const msg = typeof candidate.message === 'string' ? candidate.message : '';
  const keyPattern = candidate.keyPattern ?? {};
  if (
    ('partnerId' in keyPattern && 'bucket' in keyPattern) ||
    msg.includes('partner_bucket_opening_unique')
  ) {
    return 'An opening balance entry already exists for this rider and bucket.';
  }
  if (
    'reversesEntryId' in keyPattern ||
    msg.includes('reverses_entry_unique') ||
    msg.includes('reversesEntryId')
  ) {
    return 'This ledger entry has already been reversed.';
  }
  if (
    'idempotencyKey' in keyPattern ||
    msg.includes('partner_idempotency_unique') ||
    msg.includes('idempotencyKey')
  ) {
    return 'Duplicate request detected: this idempotency key has already been processed.';
  }
  if (
    msg.includes('assignment_delivery_commission_unique') ||
    msg.includes('assignment_cod_collected_unique')
  ) {
    return 'Delivery ledger entries have already been recorded for this assignment.';
  }
  return fallback;
}

function validateTrimmedString(
  raw: unknown,
  label: string,
  maxLength: number
): { ok: true; value: string } | { ok: false; error: string } {
  if (typeof raw !== 'string') {
    return { ok: false, error: `${label} must be a string.` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: `${label} is required.` };
  }
  if (trimmed.length > maxLength) {
    return { ok: false, error: `${label} cannot exceed ${maxLength} characters.` };
  }
  return { ok: true, value: trimmed };
}

function validateOptionalNote(
  raw: unknown
): { ok: true; value?: string } | { ok: false; error: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'Note must be a string.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: undefined };
  }
  if (trimmed.length > MAX_NOTE_LEN) {
    return { ok: false, error: `Note cannot exceed ${MAX_NOTE_LEN} characters.` };
  }
  return { ok: true, value: trimmed };
}

function validateActor(
  actor: RiderLedgerActorInput | undefined,
  allowedTypes: readonly RiderLedgerActorType[]
): { ok: true; value: NormalizedActor } | { ok: false; error: string } {
  if (!actor || typeof actor !== 'object') {
    return { ok: false, error: 'Unauthorized: Actor metadata is required.' };
  }
  if (!allowedTypes.includes(actor.actorType)) {
    return {
      ok: false,
      error: 'Unauthorized: Actor role is not permitted for this rider ledger operation.',
    };
  }
  const idCheck = validateTrimmedString(actor.actorId, 'Actor ID', MAX_ACTOR_ID_LEN);
  if (!idCheck.ok) {
    return { ok: false, error: 'Unauthorized: Valid actor ID is required.' };
  }
  let actorName: string | undefined;
  if (actor.actorName !== undefined && actor.actorName !== null) {
    if (typeof actor.actorName !== 'string') {
      return { ok: false, error: 'Actor name must be a string.' };
    }
    const trimmedName = actor.actorName.trim();
    if (trimmedName.length > MAX_ACTOR_NAME_LEN) {
      return { ok: false, error: `Actor name cannot exceed ${MAX_ACTOR_NAME_LEN} characters.` };
    }
    actorName = trimmedName || undefined;
  }
  return {
    ok: true,
    value: {
      actorType: actor.actorType,
      actorId: idCheck.value,
      ...(actorName ? { actorName } : {}),
    },
  };
}

function validateObjectId(raw: unknown, label: string): { ok: true; id: Types.ObjectId } | { ok: false; error: string } {
  if (typeof raw !== 'string' || !Types.ObjectId.isValid(raw.trim())) {
    return { ok: false, error: `Invalid ${label}.` };
  }
  return { ok: true, id: new Types.ObjectId(raw.trim()) };
}

function getOppositeDirection(
  bucket: RiderLedgerBucket,
  direction: RiderLedgerDirection
): RiderLedgerDirection | null {
  if (bucket === RiderLedgerBucket.WALLET) {
    if (direction === RiderLedgerDirection.CREDIT) return RiderLedgerDirection.DEBIT;
    if (direction === RiderLedgerDirection.DEBIT) return RiderLedgerDirection.CREDIT;
    return null;
  }
  if (bucket === RiderLedgerBucket.COD) {
    if (direction === RiderLedgerDirection.INCREASE) return RiderLedgerDirection.DECREASE;
    if (direction === RiderLedgerDirection.DECREASE) return RiderLedgerDirection.INCREASE;
    return null;
  }
  return null;
}

function signedDeltaFor(direction: RiderLedgerDirection, amount: number): number {
  if (direction === RiderLedgerDirection.CREDIT || direction === RiderLedgerDirection.INCREASE) {
    return amount;
  }
  return -amount;
}

function toPlainEntry(doc: unknown): IRiderLedgerEntry {
  const plain =
    doc && typeof (doc as { toObject?: () => unknown }).toObject === 'function'
      ? (doc as { toObject: () => unknown }).toObject()
      : doc;
  return JSON.parse(JSON.stringify(plain)) as IRiderLedgerEntry;
}

function ensureDatabaseReady(existingSession?: mongoose.ClientSession): ActionResult<never> | null {
  if (!existingSession && !isDatabaseConnected()) {
    return errorResponse(
      'Database connection unavailable. Rider ledger operation was not applied.'
    );
  }
  return null;
}

function getBalanceField(bucket: RiderLedgerBucket): 'walletBalance' | 'codCollectedBalance' {
  return bucket === RiderLedgerBucket.WALLET ? 'walletBalance' : 'codCollectedBalance';
}

function assertFiniteBalance(
  doc: Record<string, unknown>,
  field: 'walletBalance' | 'codCollectedBalance'
): { ok: true; value: number } | { ok: false; error: string } {
  const val = doc[field];
  if (!isFiniteNumber(val)) {
    return {
      ok: false,
      error: `Corrupted or missing rider ${field} detected; flagged for manual review without modification.`,
    };
  }
  return { ok: true, value: normalizeZero(val) };
}

/**
 * Transactional write-gate: requires an initialized opening_balance entry for `(partnerId, bucket)`
 * before allowing any non-opening financial balance mutation.
 */
async function ensureOpeningBalanceExists(
  partnerId: Types.ObjectId | string,
  bucket: RiderLedgerBucket,
  session: mongoose.ClientSession
): Promise<{ ok: true } | { ok: false; error: string }> {
  const opening = await RiderLedgerEntry.findOne({
    partnerId,
    bucket,
    entryType: RiderLedgerEntryType.OPENING_BALANCE,
  })
    .select('_id')
    .session(session)
    .lean();
  if (!opening) {
    return {
      ok: false,
      error: `Opening balance has not been initialized for rider ${bucket} bucket. Complete cutover before recording financial mutations.`,
    };
  }
  return { ok: true };
}

/**
 * Settles a rider's collected COD cash partially or in full using explicit `amountReceived`.
 * Permits settling outstanding COD obligations for soft-deleted riders (owner policy #7).
 * Fails closed if MongoDB transactions are unavailable.
 */
export async function settleRiderCod(
  input: SettleRiderCodInput,
  options?: RiderLedgerServiceOptions
): Promise<ActionResult<RiderLedgerMutationResult>> {
  try {
    const actorCheck = validateActor(input.actor, [RiderLedgerActorType.ADMIN]);
    if (!actorCheck.ok) return errorResponse(actorCheck.error);

    const partnerCheck = validateObjectId(input.partnerId, 'delivery partner ID');
    if (!partnerCheck.ok) return errorResponse(partnerCheck.error);

    if (!isFiniteNumber(input.amountReceived) || input.amountReceived <= 0) {
      return errorResponse('Settlement amountReceived must be a finite number greater than 0.');
    }

    const keyCheck = validateTrimmedString(
      input.idempotencyKey,
      'Idempotency key',
      MAX_IDEMPOTENCY_KEY_LEN
    );
    if (!keyCheck.ok) return errorResponse(keyCheck.error);

    const noteCheck = validateOptionalNote(input.note);
    if (!noteCheck.ok) return errorResponse(noteCheck.error);

    const dbErr = ensureDatabaseReady(options?.session);
    if (dbErr) return dbErr;

    const partnerId = partnerCheck.id;
    const amountReceived = input.amountReceived;
    const idempotencyKey = keyCheck.value;
    const actor = actorCheck.value;

    return await executeWithOptionalTransaction(
      async (session) => {
        if (!session) {
          throw new AppError('Active MongoDB transaction session is required.');
        }

        const existing = await RiderLedgerEntry.findOne({ partnerId, idempotencyKey })
          .session(session)
          .lean();
        if (existing) {
          if (
            existing.entryType !== RiderLedgerEntryType.COD_OFFICE_SETTLEMENT ||
            existing.bucket !== RiderLedgerBucket.COD ||
            Math.abs(existing.amount - amountReceived) > ARITHMETIC_EPSILON
          ) {
            return errorResponse(
              'Idempotency key has already been used for a different rider ledger operation.'
            );
          }
          return successResponse({
            entry: toPlainEntry(existing),
            balanceBefore: existing.balanceBefore,
            balanceAfter: existing.balanceAfter,
            idempotentReplay: true,
          });
        }

        const openingGate = await ensureOpeningBalanceExists(
          partnerId,
          RiderLedgerBucket.COD,
          session
        );
        if (!openingGate.ok) {
          return errorResponse(openingGate.error);
        }

        // Note: intentionally does NOT filter `isDeleted: false` so soft-deleted riders'
        // existing COD obligations remain settleable per owner policy.
        const prePartner = await DeliveryPartner.findOneAndUpdate(
          {
            _id: partnerId,
            codCollectedBalance: { $gte: amountReceived },
          },
          { $inc: { codCollectedBalance: -amountReceived } },
          { returnDocument: 'before', session }
        ).lean();

        if (!prePartner) {
          const check = await DeliveryPartner.findById(partnerId)
            .select('codCollectedBalance')
            .session(session)
            .lean();
          if (!check) {
            return errorResponse('Delivery partner not found.');
          }
          if (!isFiniteNumber(check.codCollectedBalance)) {
            return errorResponse(
              'Rider COD balance is missing or invalid; flagged for manual review without modification.'
            );
          }
          if (check.codCollectedBalance < 0) {
            return errorResponse(
              'Rider COD balance is negative (legacy anomaly); flagged for manual review without modification.'
            );
          }
          return errorResponse(
            `Settlement amount (PKR ${amountReceived}) exceeds outstanding COD balance (PKR ${check.codCollectedBalance}).`
          );
        }

        const balCheck = assertFiniteBalance(
          prePartner as unknown as Record<string, unknown>,
          'codCollectedBalance'
        );
        if (!balCheck.ok) {
          throw new AppError(balCheck.error);
        }

        const balanceBefore = balCheck.value;
        const balanceAfter = normalizeZero(balanceBefore - amountReceived);

        let created: IRiderLedgerEntry;
        try {
          const docs = await RiderLedgerEntry.create(
            [
              {
                partnerId,
                bucket: RiderLedgerBucket.COD,
                entryType: RiderLedgerEntryType.COD_OFFICE_SETTLEMENT,
                direction: RiderLedgerDirection.DECREASE,
                amount: amountReceived,
                signedDelta: -amountReceived,
                balanceBefore,
                balanceAfter,
                actorType: actor.actorType,
                actorId: actor.actorId,
                ...(actor.actorName ? { actorName: actor.actorName } : {}),
                ...(noteCheck.value ? { note: noteCheck.value } : {}),
                idempotencyKey,
              },
            ],
            { session }
          );
          if (!docs || docs.length === 0) {
            throw new AppError('Failed to create COD settlement ledger entry.');
          }
          created = toPlainEntry(docs[0]);
        } catch (err: unknown) {
          if (isDuplicateKeyError(err)) {
            throw new AppError(
              duplicateErrorMessage(
                err,
                'Duplicate request detected: this idempotency key has already been processed.'
              )
            );
          }
          throw err;
        }

        return successResponse({
          entry: created,
          balanceBefore,
          balanceAfter,
          idempotentReplay: false,
        });
      },
      { existingSession: options?.session, allowStandaloneFallback: false }
    );
  } catch (error: unknown) {
    if (options?.session && (isTransientTransactionError(error) || isUnknownCommitResultError(error))) {
      throw error;
    }
    return handleActionError(error);
  }
}

/**
 * Applies a documented forward wallet credit or debit inside a MongoDB ACID transaction.
 * Debits enforce atomic `$gte` sufficiency and never clamp negative balances to zero.
 */
export async function adjustRiderWallet(
  input: AdjustRiderWalletInput,
  options?: RiderLedgerServiceOptions
): Promise<ActionResult<RiderLedgerMutationResult>> {
  try {
    const actorCheck = validateActor(input.actor, [RiderLedgerActorType.ADMIN]);
    if (!actorCheck.ok) return errorResponse(actorCheck.error);

    const partnerCheck = validateObjectId(input.partnerId, 'delivery partner ID');
    if (!partnerCheck.ok) return errorResponse(partnerCheck.error);

    if (!isFiniteNumber(input.delta) || input.delta === 0) {
      return errorResponse('Wallet adjustment delta must be a non-zero finite number.');
    }

    const keyCheck = validateTrimmedString(
      input.idempotencyKey,
      'Idempotency key',
      MAX_IDEMPOTENCY_KEY_LEN
    );
    if (!keyCheck.ok) return errorResponse(keyCheck.error);

    const noteCheck = validateOptionalNote(input.note);
    if (!noteCheck.ok) return errorResponse(noteCheck.error);

    const dbErr = ensureDatabaseReady(options?.session);
    if (dbErr) return dbErr;

    const partnerId = partnerCheck.id;
    const isDebit = input.delta < 0;
    const absAmount = Math.abs(input.delta);
    const signedDelta = isDebit ? -absAmount : absAmount;
    const entryType = isDebit
      ? RiderLedgerEntryType.ADMIN_ADJUSTMENT_DEBIT
      : RiderLedgerEntryType.ADMIN_ADJUSTMENT_CREDIT;
    const direction = isDebit ? RiderLedgerDirection.DEBIT : RiderLedgerDirection.CREDIT;
    const idempotencyKey = keyCheck.value;
    const actor = actorCheck.value;

    return await executeWithOptionalTransaction(
      async (session) => {
        if (!session) {
          throw new AppError('Active MongoDB transaction session is required.');
        }

        const existing = await RiderLedgerEntry.findOne({ partnerId, idempotencyKey })
          .session(session)
          .lean();
        if (existing) {
          if (
            existing.entryType !== entryType ||
            existing.bucket !== RiderLedgerBucket.WALLET ||
            existing.direction !== direction ||
            Math.abs(existing.amount - absAmount) > ARITHMETIC_EPSILON
          ) {
            return errorResponse(
              'Idempotency key has already been used for a different rider ledger operation.'
            );
          }
          return successResponse({
            entry: toPlainEntry(existing),
            balanceBefore: existing.balanceBefore,
            balanceAfter: existing.balanceAfter,
            idempotentReplay: true,
          });
        }

        const openingGate = await ensureOpeningBalanceExists(
          partnerId,
          RiderLedgerBucket.WALLET,
          session
        );
        if (!openingGate.ok) {
          return errorResponse(openingGate.error);
        }

        const filter = isDebit
          ? { _id: partnerId, walletBalance: { $gte: absAmount } }
          : { _id: partnerId };

        const prePartner = await DeliveryPartner.findOneAndUpdate(
          filter,
          { $inc: { walletBalance: signedDelta } },
          { returnDocument: 'before', session }
        ).lean();

        if (!prePartner) {
          const check = await DeliveryPartner.findById(partnerId)
            .select('walletBalance')
            .session(session)
            .lean();
          if (!check) {
            return errorResponse('Delivery partner not found.');
          }
          if (!isFiniteNumber(check.walletBalance)) {
            return errorResponse(
              'Rider wallet balance is missing or invalid; flagged for manual review without modification.'
            );
          }
          if (check.walletBalance < 0) {
            return errorResponse(
              'Rider wallet balance is negative (legacy anomaly); flagged for manual review without modification.'
            );
          }
          return errorResponse(
            `Insufficient rider wallet balance. Available: PKR ${check.walletBalance}.`
          );
        }

        const balCheck = assertFiniteBalance(
          prePartner as unknown as Record<string, unknown>,
          'walletBalance'
        );
        if (!balCheck.ok) {
          throw new AppError(balCheck.error);
        }

        const balanceBefore = balCheck.value;
        const balanceAfter = normalizeZero(balanceBefore + signedDelta);
        if (isDebit && balanceAfter < 0) {
          throw new AppError('Wallet debit cannot result in a negative balance.');
        }

        let created: IRiderLedgerEntry;
        try {
          const docs = await RiderLedgerEntry.create(
            [
              {
                partnerId,
                bucket: RiderLedgerBucket.WALLET,
                entryType,
                direction,
                amount: absAmount,
                signedDelta,
                balanceBefore,
                balanceAfter,
                actorType: actor.actorType,
                actorId: actor.actorId,
                ...(actor.actorName ? { actorName: actor.actorName } : {}),
                ...(noteCheck.value ? { note: noteCheck.value } : {}),
                idempotencyKey,
              },
            ],
            { session }
          );
          if (!docs || docs.length === 0) {
            throw new AppError('Failed to create wallet adjustment ledger entry.');
          }
          created = toPlainEntry(docs[0]);
        } catch (err: unknown) {
          if (isDuplicateKeyError(err)) {
            throw new AppError(
              duplicateErrorMessage(
                err,
                'Duplicate request detected: this idempotency key has already been processed.'
              )
            );
          }
          throw err;
        }

        return successResponse({
          entry: created,
          balanceBefore,
          balanceAfter,
          idempotentReplay: false,
        });
      },
      { existingSession: options?.session, allowStandaloneFallback: false }
    );
  } catch (error: unknown) {
    if (options?.session && (isTransientTransactionError(error) || isUnknownCommitResultError(error))) {
      throw error;
    }
    return handleActionError(error);
  }
}

/**
 * Atomically increments rider delivery counters/balances and appends delivery commission
 * (plus COD collected entry when `codAmount > 0`) inside the same MongoDB ACID transaction.
 * Intended to be composed inside Phase 2C delivery completion transactions.
 */
export async function recordDeliveryCompletionEntries(
  input: RecordDeliveryCompletionLedgerInput,
  options?: RiderLedgerServiceOptions
): Promise<ActionResult<DeliveryCompletionLedgerResult>> {
  try {
    const actorCheck = validateActor(input.actor, [
      RiderLedgerActorType.RIDER,
      RiderLedgerActorType.ADMIN,
      RiderLedgerActorType.MANAGER,
      RiderLedgerActorType.SYSTEM,
    ]);
    if (!actorCheck.ok) return errorResponse(actorCheck.error);

    const partnerCheck = validateObjectId(input.partnerId, 'delivery partner ID');
    if (!partnerCheck.ok) return errorResponse(partnerCheck.error);

    const assignmentCheck = validateObjectId(input.assignmentId, 'delivery assignment ID');
    if (!assignmentCheck.ok) return errorResponse(assignmentCheck.error);

    const orderCheck = validateObjectId(input.orderId, 'order ID');
    if (!orderCheck.ok) return errorResponse(orderCheck.error);

    const orderNumCheck = validateTrimmedString(input.orderNumber, 'Order number', 64);
    if (!orderNumCheck.ok) return errorResponse(orderNumCheck.error);

    if (!isFiniteNumber(input.commissionAmount) || input.commissionAmount <= 0) {
      return errorResponse('Delivery commission amount must be a finite number greater than 0.');
    }

    if (!isFiniteNumber(input.codAmount) || input.codAmount < 0) {
      return errorResponse('COD amount must be a finite non-negative number.');
    }

    const dbErr = ensureDatabaseReady(options?.session);
    if (dbErr) return dbErr;

    const partnerId = partnerCheck.id;
    const assignmentId = assignmentCheck.id;
    const orderId = orderCheck.id;
    const orderNumber = orderNumCheck.value;
    const commissionAmount = input.commissionAmount;
    const codAmount = normalizeZero(input.codAmount);
    const actor = actorCheck.value;

    const commissionKey = `delivery_commission:${assignmentId.toHexString()}`;
    const codKey = `cod_collected:${assignmentId.toHexString()}`;

    return await executeWithOptionalTransaction(
      async (session) => {
        if (!session) {
          throw new AppError('Active MongoDB transaction session is required.');
        }

        const walletGate = await ensureOpeningBalanceExists(
          partnerId,
          RiderLedgerBucket.WALLET,
          session
        );
        if (!walletGate.ok) {
          return errorResponse(walletGate.error);
        }
        if (codAmount > 0) {
          const codGate = await ensureOpeningBalanceExists(
            partnerId,
            RiderLedgerBucket.COD,
            session
          );
          if (!codGate.ok) {
            return errorResponse(codGate.error);
          }
        }

        const incUpdate: Record<string, number> = {
          totalDeliveries: 1,
          walletBalance: commissionAmount,
        };
        if (codAmount > 0) {
          incUpdate.codCollectedBalance = codAmount;
        }

        const prePartner = await DeliveryPartner.findOneAndUpdate(
          { _id: partnerId },
          { $inc: incUpdate },
          { returnDocument: 'before', session }
        ).lean();

        if (!prePartner) {
          throw new AppError('Delivery partner record not found.');
        }

        const walletCheck = assertFiniteBalance(
          prePartner as unknown as Record<string, unknown>,
          'walletBalance'
        );
        if (!walletCheck.ok) {
          throw new AppError(walletCheck.error);
        }

        const codCheck = assertFiniteBalance(
          prePartner as unknown as Record<string, unknown>,
          'codCollectedBalance'
        );
        if (!codCheck.ok) {
          throw new AppError(codCheck.error);
        }

        const walletBefore = walletCheck.value;
        const walletAfter = normalizeZero(walletBefore + commissionAmount);
        const codBefore = codCheck.value;
        const codAfter = normalizeZero(codBefore + codAmount);

        let commissionEntry: IRiderLedgerEntry;
        let codEntry: IRiderLedgerEntry | null = null;

        try {
          const commissionDocs = await RiderLedgerEntry.create(
            [
              {
                partnerId,
                bucket: RiderLedgerBucket.WALLET,
                entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
                direction: RiderLedgerDirection.CREDIT,
                amount: commissionAmount,
                signedDelta: commissionAmount,
                balanceBefore: walletBefore,
                balanceAfter: walletAfter,
                assignmentId,
                orderId,
                orderNumber,
                actorType: actor.actorType,
                actorId: actor.actorId,
                ...(actor.actorName ? { actorName: actor.actorName } : {}),
                idempotencyKey: commissionKey,
              },
            ],
            { session }
          );
          if (!commissionDocs || commissionDocs.length === 0) {
            throw new AppError('Failed to create delivery commission ledger entry.');
          }
          commissionEntry = toPlainEntry(commissionDocs[0]);

          if (codAmount > 0) {
            const codDocs = await RiderLedgerEntry.create(
              [
                {
                  partnerId,
                  bucket: RiderLedgerBucket.COD,
                  entryType: RiderLedgerEntryType.COD_COLLECTED,
                  direction: RiderLedgerDirection.INCREASE,
                  amount: codAmount,
                  signedDelta: codAmount,
                  balanceBefore: codBefore,
                  balanceAfter: codAfter,
                  assignmentId,
                  orderId,
                  orderNumber,
                  actorType: actor.actorType,
                  actorId: actor.actorId,
                  ...(actor.actorName ? { actorName: actor.actorName } : {}),
                  idempotencyKey: codKey,
                },
              ],
              { session }
            );
            if (!codDocs || codDocs.length === 0) {
              throw new AppError('Failed to create COD collected ledger entry.');
            }
            codEntry = toPlainEntry(codDocs[0]);
          }
        } catch (err: unknown) {
          if (isDuplicateKeyError(err)) {
            throw new AppError(
              duplicateErrorMessage(
                err,
                'Delivery ledger entries have already been recorded for this assignment.'
              )
            );
          }
          throw err;
        }

        return successResponse({
          commissionEntry,
          codEntry,
          walletBefore,
          walletAfter,
          codBefore,
          codAfter,
        });
      },
      { existingSession: options?.session, allowStandaloneFallback: false }
    );
  } catch (error: unknown) {
    if (options?.session && (isTransientTransactionError(error) || isUnknownCommitResultError(error))) {
      throw error;
    }
    return handleActionError(error);
  }
}

/**
 * Creates a full compensating reversal entry and reverses the corresponding rider balance
 * atomically inside a MongoDB ACID transaction.
 *
 * Enforces all cross-document invariants using the authoritative DB original entry:
 * - Original must exist, must not be `opening_balance`, and must not be `reversal`.
 * - Partner ID, bucket, and exact amount are derived solely from the original entry.
 * - Direction is strictly inverted (`credit`↔`debit`, `increase`↔`decrease`).
 * - At most one reversal per original entry (guarded by DB-level `reverses_entry_unique` index).
 */
export async function reverseRiderLedgerEntry(
  input: ReverseRiderLedgerEntryInput,
  options?: RiderLedgerServiceOptions
): Promise<ActionResult<RiderLedgerMutationResult>> {
  try {
    const actorCheck = validateActor(input.actor, [RiderLedgerActorType.ADMIN]);
    if (!actorCheck.ok) return errorResponse(actorCheck.error);

    const origCheck = validateObjectId(input.originalEntryId, 'original ledger entry ID');
    if (!origCheck.ok) return errorResponse(origCheck.error);

    const keyCheck = validateTrimmedString(
      input.idempotencyKey,
      'Idempotency key',
      MAX_IDEMPOTENCY_KEY_LEN
    );
    if (!keyCheck.ok) return errorResponse(keyCheck.error);

    const noteCheck = validateOptionalNote(input.note);
    if (!noteCheck.ok) return errorResponse(noteCheck.error);

    const dbErr = ensureDatabaseReady(options?.session);
    if (dbErr) return dbErr;

    const originalEntryId = origCheck.id;
    const idempotencyKey = keyCheck.value;
    const actor = actorCheck.value;

    return await executeWithOptionalTransaction(
      async (session) => {
        if (!session) {
          throw new AppError('Active MongoDB transaction session is required.');
        }

        const original = await RiderLedgerEntry.findById(originalEntryId)
          .session(session)
          .lean();
        if (!original) {
          return errorResponse('Original ledger entry not found.');
        }

        if (original.entryType === RiderLedgerEntryType.OPENING_BALANCE) {
          return errorResponse(
            'Opening balance entries cannot be reversed. Create a documented forward adjustment instead.'
          );
        }

        if (original.entryType === RiderLedgerEntryType.REVERSAL) {
          return errorResponse(
            'Reversal entries cannot themselves be reversed. Create a documented forward adjustment instead.'
          );
        }

        if (!isFiniteNumber(original.amount) || original.amount <= 0) {
          return errorResponse(
            'Original ledger entry has an invalid amount; cannot safely reverse.'
          );
        }

        const oppositeDirection = getOppositeDirection(
          original.bucket as RiderLedgerBucket,
          original.direction as RiderLedgerDirection
        );
        if (!oppositeDirection) {
          return errorResponse(
            'Original ledger entry has an incompatible bucket/direction combination; cannot safely reverse.'
          );
        }

        const partnerId = original.partnerId;
        const bucket = original.bucket as RiderLedgerBucket;
        const amount = original.amount;
        const signedDelta = signedDeltaFor(oppositeDirection, amount);
        const balanceField = getBalanceField(bucket);

        // Pre-check idempotency key and duplicate reversal (DB unique indexes remain authoritative).
        const existingByKey = await RiderLedgerEntry.findOne({ partnerId, idempotencyKey })
          .session(session)
          .lean();
        if (existingByKey) {
          if (
            existingByKey.entryType === RiderLedgerEntryType.REVERSAL &&
            existingByKey.reversesEntryId &&
            String(existingByKey.reversesEntryId) === String(original._id) &&
            existingByKey.bucket === bucket &&
            existingByKey.direction === oppositeDirection &&
            Math.abs(existingByKey.amount - amount) <= ARITHMETIC_EPSILON
          ) {
            return successResponse({
              entry: toPlainEntry(existingByKey),
              balanceBefore: existingByKey.balanceBefore,
              balanceAfter: existingByKey.balanceAfter,
              idempotentReplay: true,
            });
          }
          return errorResponse(
            'Idempotency key has already been used for a different rider ledger operation.'
          );
        }

        const existingReversal = await RiderLedgerEntry.findOne({
          reversesEntryId: original._id,
          entryType: RiderLedgerEntryType.REVERSAL,
        })
          .session(session)
          .lean();
        if (existingReversal) {
          return errorResponse('This ledger entry has already been reversed.');
        }

        const openingGate = await ensureOpeningBalanceExists(partnerId, bucket, session);
        if (!openingGate.ok) {
          return errorResponse(openingGate.error);
        }

        const isDecrease = signedDelta < 0;
        const partnerFilter = isDecrease
          ? { _id: partnerId, [balanceField]: { $gte: amount } }
          : { _id: partnerId };

        const prePartner = await DeliveryPartner.findOneAndUpdate(
          partnerFilter,
          { $inc: { [balanceField]: signedDelta } },
          { returnDocument: 'before', session }
        ).lean();

        if (!prePartner) {
          const check = await DeliveryPartner.findById(partnerId)
            .select(balanceField)
            .session(session)
            .lean();
          if (!check) {
            return errorResponse('Delivery partner not found.');
          }
          const currentBalance = (check as unknown as Record<string, unknown>)[balanceField];
          if (!isFiniteNumber(currentBalance)) {
            return errorResponse(
              `Rider ${balanceField} is missing or invalid; flagged for manual review without modification.`
            );
          }
          if (currentBalance < 0) {
            return errorResponse(
              `Rider ${balanceField} is negative (legacy anomaly); flagged for manual review without modification.`
            );
          }
          return errorResponse(
            `Insufficient ${balanceField} to reverse this entry. Available: PKR ${currentBalance}.`
          );
        }

        const balCheck = assertFiniteBalance(
          prePartner as unknown as Record<string, unknown>,
          balanceField
        );
        if (!balCheck.ok) {
          throw new AppError(balCheck.error);
        }

        const balanceBefore = balCheck.value;
        const balanceAfter = normalizeZero(balanceBefore + signedDelta);
        if (isDecrease && balanceAfter < 0) {
          throw new AppError(`Reversal cannot reduce ${balanceField} below zero.`);
        }

        let created: IRiderLedgerEntry;
        try {
          const docs = await RiderLedgerEntry.create(
            [
              {
                partnerId,
                bucket,
                entryType: RiderLedgerEntryType.REVERSAL,
                direction: oppositeDirection,
                amount,
                signedDelta,
                balanceBefore,
                balanceAfter,
                reversesEntryId: original._id,
                ...(original.assignmentId ? { assignmentId: original.assignmentId } : {}),
                ...(original.orderId ? { orderId: original.orderId } : {}),
                ...(original.orderNumber ? { orderNumber: original.orderNumber } : {}),
                actorType: actor.actorType,
                actorId: actor.actorId,
                ...(actor.actorName ? { actorName: actor.actorName } : {}),
                ...(noteCheck.value ? { note: noteCheck.value } : {}),
                idempotencyKey,
              },
            ],
            { session }
          );
          if (!docs || docs.length === 0) {
            throw new AppError('Failed to create reversal ledger entry.');
          }
          created = toPlainEntry(docs[0]);
        } catch (err: unknown) {
          if (isDuplicateKeyError(err)) {
            throw new AppError(
              duplicateErrorMessage(err, 'This ledger entry has already been reversed.')
            );
          }
          throw err;
        }

        return successResponse({
          entry: created,
          balanceBefore,
          balanceAfter,
          idempotentReplay: false,
        });
      },
      { existingSession: options?.session, allowStandaloneFallback: false }
    );
  } catch (error: unknown) {
    if (options?.session && (isTransientTransactionError(error) || isUnknownCommitResultError(error))) {
      throw error;
    }
    return handleActionError(error);
  }
}

/**
 * Records an opening balance snapshot for a single rider bucket inside a MongoDB transaction.
 * Does NOT modify DeliveryPartner balances.
 * - Uses deterministic idempotencyKey `opening_balance:${cutoverBatchId}:${bucket}`.
 * - Negative legacy balances are skipped and returned for manual review without modification.
 * - Existing opening balances return `status: 'already_exists'` idempotently.
 */
export async function recordOpeningBalance(
  input: RecordOpeningBalanceInput,
  options?: RiderLedgerServiceOptions
): Promise<ActionResult<OpeningBalanceCutoverResult>> {
  try {
    const actorCheck = validateActor(input.actor, [
      RiderLedgerActorType.ADMIN,
      RiderLedgerActorType.SYSTEM,
    ]);
    if (!actorCheck.ok) return errorResponse(actorCheck.error);

    const partnerCheck = validateObjectId(input.partnerId, 'delivery partner ID');
    if (!partnerCheck.ok) return errorResponse(partnerCheck.error);

    if (
      input.bucket !== RiderLedgerBucket.WALLET &&
      input.bucket !== RiderLedgerBucket.COD
    ) {
      return errorResponse('Invalid ledger bucket.');
    }

    const batchCheck = validateTrimmedString(
      input.cutoverBatchId,
      'Cutover batch ID',
      MAX_CUTOVER_BATCH_LEN
    );
    if (!batchCheck.ok) return errorResponse(batchCheck.error);

    const noteCheck = validateOptionalNote(input.note);
    if (!noteCheck.ok) return errorResponse(noteCheck.error);

    const dbErr = ensureDatabaseReady(options?.session);
    if (dbErr) return dbErr;

    const partnerId = partnerCheck.id;
    const bucket = input.bucket;
    const cutoverBatchId = batchCheck.value;
    const actor = actorCheck.value;
    const idempotencyKey = `opening_balance:${cutoverBatchId}:${bucket}`;
    if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LEN) {
      return errorResponse('Cutover batch ID produces an idempotency key exceeding maximum length.');
    }

    const balanceField = getBalanceField(bucket);

    return await executeWithOptionalTransaction(
      async (session) => {
        if (!session) {
          throw new AppError('Active MongoDB transaction session is required.');
        }

        const partner = await DeliveryPartner.findById(partnerId)
          .select('walletBalance codCollectedBalance isDeleted')
          .session(session)
          .lean();
        if (!partner) {
          return errorResponse('Delivery partner not found.');
        }

        const balCheck = assertFiniteBalance(
          partner as unknown as Record<string, unknown>,
          balanceField
        );
        if (!balCheck.ok) {
          return errorResponse(balCheck.error);
        }

        const actualBalance = balCheck.value;

        if (actualBalance < 0) {
          return successResponse({
            status: 'skipped_negative' as const,
            bucket,
            actualBalance,
            manualReviewReason: `Negative legacy ${balanceField} (${actualBalance}) skipped and flagged for manual review; balance was not modified or normalized.`,
          });
        }

        const existingOpening = await RiderLedgerEntry.findOne({
          partnerId,
          bucket,
          entryType: RiderLedgerEntryType.OPENING_BALANCE,
        })
          .session(session)
          .lean();

        if (existingOpening) {
          return successResponse({
            status: 'already_exists' as const,
            bucket,
            actualBalance,
            entry: toPlainEntry(existingOpening),
          });
        }

        const preExistingNonOpening = await RiderLedgerEntry.findOne({
          partnerId,
          bucket,
          entryType: { $ne: RiderLedgerEntryType.OPENING_BALANCE },
        })
          .select('_id')
          .session(session)
          .lean();
        if (preExistingNonOpening) {
          return errorResponse(
            `Cannot record opening balance: non-opening ledger entries already exist for rider ${bucket} bucket; flagged for manual review without modification.`
          );
        }

        const amount = Math.abs(actualBalance);

        let created: IRiderLedgerEntry;
        try {
          const docs = await RiderLedgerEntry.create(
            [
              {
                partnerId,
                bucket,
                entryType: RiderLedgerEntryType.OPENING_BALANCE,
                direction: RiderLedgerDirection.OPENING,
                amount,
                signedDelta: 0,
                balanceBefore: actualBalance,
                balanceAfter: actualBalance,
                actorType: actor.actorType,
                actorId: actor.actorId,
                ...(actor.actorName ? { actorName: actor.actorName } : {}),
                ...(noteCheck.value ? { note: noteCheck.value } : {}),
                idempotencyKey,
                metadata: {
                  expectedBalance: actualBalance,
                  cutoverBatchId,
                },
              },
            ],
            { session }
          );
          if (!docs || docs.length === 0) {
            throw new AppError('Failed to create opening balance ledger entry.');
          }
          created = toPlainEntry(docs[0]);
        } catch (err: unknown) {
          if (isDuplicateKeyError(err)) {
            throw new AppError(
              duplicateErrorMessage(
                err,
                'An opening balance entry already exists for this rider and bucket.'
              )
            );
          }
          throw err;
        }

        return successResponse({
          status: 'created' as const,
          bucket,
          actualBalance,
          entry: created,
        });
      },
      { existingSession: options?.session, allowStandaloneFallback: false }
    );
  } catch (error: unknown) {
    if (options?.session && (isTransientTransactionError(error) || isUnknownCommitResultError(error))) {
      throw error;
    }
    return handleActionError(error);
  }
}

/**
 * Read-only reconciliation comparing live DeliveryPartner balances against the append-only ledger.
 * Strictly restricted to elevated ADMIN actors.
 */
export async function reconcileRiderLedger(
  partnerIdRaw: string,
  actor: RiderLedgerActorInput,
  options?: RiderLedgerServiceOptions
): Promise<ActionResult<ReconcileRiderLedgerResult>> {
  try {
    const actorCheck = validateActor(actor, [RiderLedgerActorType.ADMIN]);
    if (!actorCheck.ok) return errorResponse(actorCheck.error);

    const partnerCheck = validateObjectId(partnerIdRaw, 'delivery partner ID');
    if (!partnerCheck.ok) return errorResponse(partnerCheck.error);

    const dbErr = ensureDatabaseReady(options?.session);
    if (dbErr) return dbErr;

    const partnerId = partnerCheck.id;
    const session = options?.session || null;

    const partner = await DeliveryPartner.findById(partnerId)
      .select('walletBalance codCollectedBalance')
      .session(session)
      .lean();
    if (!partner) {
      return errorResponse('Delivery partner not found.');
    }

    const walletCheck = assertFiniteBalance(
      partner as unknown as Record<string, unknown>,
      'walletBalance'
    );
    const codCheck = assertFiniteBalance(
      partner as unknown as Record<string, unknown>,
      'codCollectedBalance'
    );

    const entries = await RiderLedgerEntry.find({ partnerId })
      .select('bucket entryType signedDelta balanceAfter')
      .session(session)
      .lean();

    const buildSummary = (
      bucket: RiderLedgerBucket,
      balCheck: { ok: true; value: number } | { ok: false; error: string }
    ): RiderLedgerBucketReconciliation => {
      const bucketEntries = entries.filter((e) => e.bucket === bucket);
      const openingEntries = bucketEntries.filter(
        (e) => e.entryType === RiderLedgerEntryType.OPENING_BALANCE
      );
      const nonOpeningEntries = bucketEntries.filter(
        (e) => e.entryType !== RiderLedgerEntryType.OPENING_BALANCE
      );
      const openingEntryCount = openingEntries.length;
      let hasInvalidLedgerEntry = false;
      let runningDeltaSum = 0;
      for (const entry of nonOpeningEntries) {
        if (!isFiniteNumber(entry.signedDelta)) {
          hasInvalidLedgerEntry = true;
          break;
        }
        const nextSum = runningDeltaSum + entry.signedDelta;
        if (!isFiniteNumber(nextSum)) {
          hasInvalidLedgerEntry = true;
          break;
        }
        runningDeltaSum = nextSum;
      }
      const signedDeltaSum = hasInvalidLedgerEntry ? 0 : normalizeZero(runningDeltaSum);

      let openingBalance = 0;
      if (openingEntryCount === 1) {
        const rawOpeningBalance = openingEntries[0].balanceAfter;
        if (!isFiniteNumber(rawOpeningBalance)) {
          hasInvalidLedgerEntry = true;
        } else {
          openingBalance = normalizeZero(rawOpeningBalance);
        }
      }

      if (!balCheck.ok) {
        return {
          status: 'FAIL' as RiderLedgerReconciliationStatus,
          reason: 'INVALID_LIVE_BALANCE',
          liveBalance: 0,
          ledgerBalance: 0,
          openingBalance,
          signedDeltaSum,
          drift: 0,
          balanced: false,
          entryCount: bucketEntries.length,
          hasOpeningBalance: openingEntryCount > 0,
          openingEntryCount,
        };
      }

      const liveBalance = balCheck.value;

      if (openingEntryCount > 1) {
        return {
          status: 'FAIL' as RiderLedgerReconciliationStatus,
          reason: 'DUPLICATE_OPENING_BALANCE',
          liveBalance,
          ledgerBalance: 0,
          openingBalance: 0,
          signedDeltaSum,
          drift: 0,
          balanced: false,
          entryCount: bucketEntries.length,
          hasOpeningBalance: true,
          openingEntryCount,
        };
      }

      if (hasInvalidLedgerEntry) {
        return {
          status: 'FAIL' as RiderLedgerReconciliationStatus,
          reason: 'INVALID_LEDGER_ENTRY',
          liveBalance,
          ledgerBalance: 0,
          openingBalance,
          signedDeltaSum,
          drift: 0,
          balanced: false,
          entryCount: bucketEntries.length,
          hasOpeningBalance: openingEntryCount > 0,
          openingEntryCount,
        };
      }

      if (openingEntryCount === 0) {
        const ledgerBalance = signedDeltaSum;
        const drift = normalizeZero(liveBalance - ledgerBalance);
        if (!isFiniteNumber(ledgerBalance) || !isFiniteNumber(drift)) {
          return {
            status: 'FAIL' as RiderLedgerReconciliationStatus,
            reason: 'INVALID_LEDGER_ENTRY',
            liveBalance,
            ledgerBalance: 0,
            openingBalance: 0,
            signedDeltaSum,
            drift: 0,
            balanced: false,
            entryCount: bucketEntries.length,
            hasOpeningBalance: false,
            openingEntryCount: 0,
          };
        }
        if (liveBalance < 0) {
          return {
            status: 'FAIL' as RiderLedgerReconciliationStatus,
            reason: 'NEGATIVE_LEGACY_BALANCE_MANUAL_REVIEW',
            liveBalance,
            ledgerBalance,
            openingBalance: 0,
            signedDeltaSum,
            drift,
            balanced: false,
            entryCount: bucketEntries.length,
            hasOpeningBalance: false,
            openingEntryCount: 0,
          };
        }
        return {
          status: 'UNINITIALIZED' as RiderLedgerReconciliationStatus,
          reason: 'MISSING_OPENING_BALANCE',
          liveBalance,
          ledgerBalance,
          openingBalance: 0,
          signedDeltaSum,
          drift,
          balanced: false,
          entryCount: bucketEntries.length,
          hasOpeningBalance: false,
          openingEntryCount: 0,
        };
      }

      const ledgerBalance = normalizeZero(openingBalance + signedDeltaSum);
      const drift = normalizeZero(liveBalance - ledgerBalance);

      if (!isFiniteNumber(ledgerBalance) || !isFiniteNumber(drift)) {
        return {
          status: 'FAIL' as RiderLedgerReconciliationStatus,
          reason: 'INVALID_LEDGER_ENTRY',
          liveBalance,
          ledgerBalance: 0,
          openingBalance,
          signedDeltaSum,
          drift: 0,
          balanced: false,
          entryCount: bucketEntries.length,
          hasOpeningBalance: true,
          openingEntryCount: 1,
        };
      }

      if (Math.abs(drift) > ARITHMETIC_EPSILON) {
        return {
          status: 'FAIL' as RiderLedgerReconciliationStatus,
          reason: 'BALANCE_DRIFT',
          liveBalance,
          ledgerBalance,
          openingBalance,
          signedDeltaSum,
          drift,
          balanced: false,
          entryCount: bucketEntries.length,
          hasOpeningBalance: true,
          openingEntryCount: 1,
        };
      }

      if (liveBalance < 0) {
        return {
          status: 'FAIL' as RiderLedgerReconciliationStatus,
          reason: 'NEGATIVE_LIVE_BALANCE',
          liveBalance,
          ledgerBalance,
          openingBalance,
          signedDeltaSum,
          drift,
          balanced: false,
          entryCount: bucketEntries.length,
          hasOpeningBalance: true,
          openingEntryCount: 1,
        };
      }

      return {
        status: 'PASS' as RiderLedgerReconciliationStatus,
        liveBalance,
        ledgerBalance,
        openingBalance,
        signedDeltaSum,
        drift,
        balanced: true,
        entryCount: bucketEntries.length,
        hasOpeningBalance: true,
        openingEntryCount: 1,
      };
    };

    return successResponse({
      partnerId: partnerId.toHexString(),
      wallet: buildSummary(RiderLedgerBucket.WALLET, walletCheck),
      cod: buildSummary(RiderLedgerBucket.COD, codCheck),
    });
  } catch (error: unknown) {
    if (options?.session && (isTransientTransactionError(error) || isUnknownCommitResultError(error))) {
      throw error;
    }
    return handleActionError(error);
  }
}

/**
 * Read-only paginated ledger statement lookup with strict ownership enforcement.
 * ADMIN may read any rider; RIDER may read only their own `partnerId`; MANAGER is denied.
 */
export async function getRiderLedgerEntries(
  input: GetRiderLedgerEntriesInput,
  caller: RiderLedgerCallerContext,
  options?: RiderLedgerServiceOptions
): Promise<ActionResult<IRiderLedgerEntry[]>> {
  try {
    if (!caller || typeof caller !== 'object') {
      return errorResponse('Unauthorized: Caller context is required.');
    }

    const partnerCheck = validateObjectId(input.partnerId, 'delivery partner ID');
    if (!partnerCheck.ok) return errorResponse(partnerCheck.error);

    if (caller.actorType === RiderLedgerActorType.ADMIN) {
      const idCheck = validateTrimmedString(caller.actorId, 'Actor ID', MAX_ACTOR_ID_LEN);
      if (!idCheck.ok) return errorResponse('Unauthorized: Valid actor ID is required.');
    } else if (caller.actorType === RiderLedgerActorType.RIDER) {
      if (!caller.partnerId || caller.partnerId.trim() !== partnerCheck.id.toHexString()) {
        return errorResponse('Unauthorized: You may only view your own ledger entries.');
      }
    } else {
      return errorResponse('Unauthorized: Role is not permitted to view rider ledger entries.');
    }

    if (
      input.bucket !== undefined &&
      input.bucket !== RiderLedgerBucket.WALLET &&
      input.bucket !== RiderLedgerBucket.COD
    ) {
      return errorResponse('Invalid ledger bucket filter.');
    }

    const rawLimit = input.limit ?? DEFAULT_LEDGER_PAGE_SIZE;
    const limit = Math.min(
      Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : DEFAULT_LEDGER_PAGE_SIZE),
      MAX_LEDGER_PAGE_SIZE
    );
    const rawOffset = input.offset ?? 0;
    const offset = Math.max(0, Number.isFinite(rawOffset) ? Math.floor(rawOffset) : 0);

    const dbErr = ensureDatabaseReady(options?.session);
    if (dbErr) return dbErr;

    const filter: Record<string, unknown> = { partnerId: partnerCheck.id };
    if (input.bucket) {
      filter.bucket = input.bucket;
    }

    const docs = await RiderLedgerEntry.find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .skip(offset)
      .limit(limit)
      .session(options?.session || null)
      .lean();

    return successResponse(docs.map((d) => toPlainEntry(d)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}
