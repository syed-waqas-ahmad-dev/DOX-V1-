/**
 * @file lib/services/rider-registration.service.ts
 * @description Server-only atomic rider registration service (F-05 Phase 2C-B).
 * Registers a DeliveryPartner together with initial zero-balance WALLET and COD
 * opening ledger entries inside a single MongoDB ACID transaction.
 *
 * OWNER-APPROVED DECISIONS ENFORCED HERE:
 * 1. Soft-deleted phone numbers remain reserved (unique phone index preserved; callers
 *    must not filter `isDeleted: false` on duplicate phone pre-checks).
 * 2. Actor attribution:
 *    - SUPER_ADMIN / ADMIN -> ledger actorType: ADMIN, actorId: verified server userId.
 *    - MANAGER             -> ledger actorType: SYSTEM, actorId: 'system:rider-registration',
 *                             actorName: 'Rider Registration System'. Actual initiating manager
 *                             identity is preserved in DeliveryPartner.createdByAdminId and a
 *                             bounded ledger entry note.
 * 3. Any failure or non-'created' status from recordOpeningBalance() (including 'already_exists',
 *    'skipped_negative', or a transient error swallowed by recordOpeningBalance) throws AppError
 *    to abort the outer transaction cleanly with no automatic retry.
 * 4. Real MongoDB transactions are mandatory (`allowStandaloneFallback: false`). MockDb is never
 *    called or treated as ledger-backed registration.
 *
 * Strict TypeScript: ZERO `any`.
 */

import 'server-only';
import { Types } from 'mongoose';
import { isDatabaseConnected } from '@/lib/db/connect';
import { AppError } from '@/lib/error-handler';
import { executeWithOptionalTransaction } from '@/lib/services/wallet.service';
import { recordOpeningBalance } from '@/lib/services/rider-ledger.service';
import { DeliveryPartner, type IDeliveryPartnerDocument } from '@/models/DeliveryPartner';
import {
  DeliveryPartnerStatus,
  RiderLedgerActorType,
  RiderLedgerBucket,
  UserRole,
  type IRiderLedgerEntry,
  type RiderLedgerActorInput,
} from '@/types';
import type { HydratedDocument } from 'mongoose';

const MAX_ACTOR_ID_LEN = 128;
const MAX_ACTOR_NAME_LEN = 120;
const MAX_CUTOVER_BATCH_LEN = 120;
const MAX_IDEMPOTENCY_KEY_LEN = 160;
const MAX_NOTE_LEN = 500;

export const SYSTEM_RIDER_REGISTRATION_ACTOR = Object.freeze({
  actorType: RiderLedgerActorType.SYSTEM,
  actorId: 'system:rider-registration',
  actorName: 'Rider Registration System',
} as const);

export interface RiderRegistrationActorContext {
  userId: string | null;
  role: UserRole | null;
  displayName?: string | null;
}

export interface ResolvedRegistrationActor {
  ledgerActor: RiderLedgerActorInput;
  createdByAdminId: string;
  note?: string;
}

export interface RiderRegistrationPartnerInput {
  name: string;
  phone: string;
  cnic: string;
  bikeNumber: string;
  password: string;
  area: string;
  city: string;
  photo?: string;
  role?: 'rider' | 'partner';
  currentLoad?: number;
  totalDeliveries?: number;
  currentLat?: number;
  currentLng?: number;
  lastLocationUpdate?: Date;
}

export interface CreateDeliveryPartnerWithLedgerParams {
  partnerData: RiderRegistrationPartnerInput;
  actorContext: RiderRegistrationActorContext;
}

export interface CreateDeliveryPartnerWithLedgerResult {
  partner: HydratedDocument<IDeliveryPartnerDocument>;
  walletOpeningEntry: IRiderLedgerEntry;
  codOpeningEntry: IRiderLedgerEntry;
}

interface DuplicateKeyErrorShape {
  code?: number;
  message?: string;
  keyPattern?: Record<string, unknown>;
}

/**
 * Normalizes Pakistani phone numbers into `03XXXXXXXXX` format when applicable.
 */
export function normalizeRiderPhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.startsWith('923')) {
    return '0' + digits.slice(2);
  }
  if (digits.startsWith('3') && digits.length === 10) {
    return '0' + digits;
  }
  return digits;
}

/**
 * Detects MongoDB duplicate-key errors for the global unique DeliveryPartner.phone index.
 */
export function isPhoneDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as DuplicateKeyErrorShape;
  const msg = typeof candidate.message === 'string' ? candidate.message : '';
  const isDup = candidate.code === 11000 || msg.includes('E11000');
  if (!isDup) return false;

  const keyPattern = candidate.keyPattern;
  if (keyPattern && Object.prototype.hasOwnProperty.call(keyPattern, 'phone')) {
    return true;
  }
  return /\bphone\b/i.test(msg);
}

/**
 * Detects TransactionUnavailableError without coupling callers to internal error class imports.
 */
export function isTransactionUnavailableError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TransactionUnavailableError';
}

function sanitizeOptionalDisplayName(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_ACTOR_NAME_LEN);
}

/**
 * Resolves live, server-verified caller identity into DeliveryPartner attribution and
 * RiderLedgerEntry opening-balance actor attribution.
 *
 * Strictly rejects unauthenticated, blank, or non-authorized roles.
 */
export function resolveRegistrationActor(
  actorContext: RiderRegistrationActorContext
): ResolvedRegistrationActor {
  if (!actorContext || typeof actorContext !== 'object') {
    throw new AppError('Unauthorized: Server-verified actor context is required.');
  }

  const rawUserId = typeof actorContext.userId === 'string' ? actorContext.userId.trim() : '';
  if (!rawUserId || rawUserId.length > MAX_ACTOR_ID_LEN) {
    throw new AppError('Unauthorized: Valid server-verified user ID is required.');
  }

  if (actorContext.role === UserRole.SUPER_ADMIN || actorContext.role === UserRole.ADMIN) {
    const actorName = sanitizeOptionalDisplayName(actorContext.displayName);
    return {
      ledgerActor: {
        actorType: RiderLedgerActorType.ADMIN,
        actorId: rawUserId,
        ...(actorName ? { actorName } : {}),
      },
      createdByAdminId: rawUserId,
    };
  }

  if (actorContext.role === UserRole.MANAGER) {
    const rawNote = `Initial zero-balance opening entry created during rider registration by manager ${rawUserId}.`;
    return {
      ledgerActor: {
        actorType: SYSTEM_RIDER_REGISTRATION_ACTOR.actorType,
        actorId: SYSTEM_RIDER_REGISTRATION_ACTOR.actorId,
        actorName: SYSTEM_RIDER_REGISTRATION_ACTOR.actorName,
      },
      createdByAdminId: rawUserId,
      note: rawNote.slice(0, MAX_NOTE_LEN),
    };
  }

  throw new AppError('Unauthorized: Caller role is not permitted to register delivery partners.');
}

function buildCutoverBatchId(partnerIdHex: string): string {
  const cutoverBatchId = `registration:${partnerIdHex}`;
  if (cutoverBatchId.length > MAX_CUTOVER_BATCH_LEN) {
    throw new AppError('Registration cutover batch ID exceeds maximum allowed length.');
  }
  const walletKeyLen = `opening_balance:${cutoverBatchId}:${RiderLedgerBucket.WALLET}`.length;
  const codKeyLen = `opening_balance:${cutoverBatchId}:${RiderLedgerBucket.COD}`.length;
  if (walletKeyLen > MAX_IDEMPOTENCY_KEY_LEN || codKeyLen > MAX_IDEMPOTENCY_KEY_LEN) {
    throw new AppError('Registration opening-balance idempotency key exceeds maximum allowed length.');
  }
  return cutoverBatchId;
}

/**
 * Atomically creates a DeliveryPartner document (walletBalance: 0, codCollectedBalance: 0)
 * and records its mandatory zero-value WALLET and COD opening ledger entries within a single
 * real MongoDB ACID transaction (`allowStandaloneFallback: false`).
 *
 * Any failure or non-'created' opening-balance result throws AppError to abort the transaction.
 */
export async function createDeliveryPartnerWithLedger(
  params: CreateDeliveryPartnerWithLedgerParams
): Promise<CreateDeliveryPartnerWithLedgerResult> {
  if (!isDatabaseConnected()) {
    throw new AppError('Database connection unavailable. Cannot register delivery partner.');
  }

  const resolvedActor = resolveRegistrationActor(params.actorContext);
  const { partnerData } = params;

  const partnerDocument = {
    name: partnerData.name,
    phone: partnerData.phone,
    cnic: partnerData.cnic,
    bikeNumber: partnerData.bikeNumber,
    password: partnerData.password,
    area: partnerData.area,
    city: partnerData.city,
    ...(partnerData.photo !== undefined ? { photo: partnerData.photo } : {}),
    ...(partnerData.role !== undefined ? { role: partnerData.role } : {}),
    ...(partnerData.currentLoad !== undefined ? { currentLoad: partnerData.currentLoad } : {}),
    ...(partnerData.totalDeliveries !== undefined ? { totalDeliveries: partnerData.totalDeliveries } : {}),
    ...(partnerData.currentLat !== undefined ? { currentLat: partnerData.currentLat } : {}),
    ...(partnerData.currentLng !== undefined ? { currentLng: partnerData.currentLng } : {}),
    ...(partnerData.lastLocationUpdate !== undefined
      ? { lastLocationUpdate: partnerData.lastLocationUpdate }
      : {}),
    status: DeliveryPartnerStatus.ACTIVE,
    walletBalance: 0,
    codCollectedBalance: 0,
    isDeleted: false,
    createdByAdminId: resolvedActor.createdByAdminId,
  };

  return await executeWithOptionalTransaction(
    async (session) => {
      if (!session) {
        throw new AppError('Active MongoDB transaction session is required for rider registration.');
      }

      const createdDocs = await DeliveryPartner.create([partnerDocument], { session });
      const createdPartner = Array.isArray(createdDocs) ? createdDocs[0] : undefined;
      if (!createdPartner || !createdPartner._id) {
        throw new AppError('Failed to create delivery partner record inside registration transaction.');
      }

      const partnerIdHex = createdPartner._id.toString();
      if (!Types.ObjectId.isValid(partnerIdHex)) {
        throw new AppError('Created delivery partner returned an invalid identifier.');
      }

      const cutoverBatchId = buildCutoverBatchId(partnerIdHex);

      const walletResult = await recordOpeningBalance(
        {
          partnerId: partnerIdHex,
          bucket: RiderLedgerBucket.WALLET,
          cutoverBatchId,
          actor: resolvedActor.ledgerActor,
          ...(resolvedActor.note ? { note: resolvedActor.note } : {}),
        },
        { session }
      );

      if (!walletResult.success) {
        throw new AppError(
          `Rider registration aborted: wallet opening balance entry failed (${walletResult.error}).`
        );
      }
      if (walletResult.data.status !== 'created' || !walletResult.data.entry) {
        throw new AppError(
          `Rider registration aborted: wallet opening balance returned unexpected status '${walletResult.data.status}'.`
        );
      }
      if (walletResult.data.actualBalance !== 0) {
        throw new AppError(
          'Rider registration aborted: initial wallet opening balance must be zero.'
        );
      }

      const codResult = await recordOpeningBalance(
        {
          partnerId: partnerIdHex,
          bucket: RiderLedgerBucket.COD,
          cutoverBatchId,
          actor: resolvedActor.ledgerActor,
          ...(resolvedActor.note ? { note: resolvedActor.note } : {}),
        },
        { session }
      );

      if (!codResult.success) {
        throw new AppError(
          `Rider registration aborted: COD opening balance entry failed (${codResult.error}).`
        );
      }
      if (codResult.data.status !== 'created' || !codResult.data.entry) {
        throw new AppError(
          `Rider registration aborted: COD opening balance returned unexpected status '${codResult.data.status}'.`
        );
      }
      if (codResult.data.actualBalance !== 0) {
        throw new AppError(
          'Rider registration aborted: initial COD opening balance must be zero.'
        );
      }

      return {
        partner: createdPartner,
        walletOpeningEntry: walletResult.data.entry,
        codOpeningEntry: codResult.data.entry,
      };
    },
    { allowStandaloneFallback: false }
  );
}
