/**
 * @file lib/services/wallet.service.ts
 * @description Internal customer store credit wallet & transaction ledger core service.
 * Server-only service module (NOT a public Server Action endpoint).
 * Handles atomic balance changes, debit idempotency, credit recording, and optional replica set transactions.
 * Strict TypeScript: ZERO `any`.
 */

import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { User } from '@/models/User';
import { WalletTransaction } from '@/models/WalletTransaction';
import { successResponse, errorResponse, type ActionResult } from '@/lib/response';
import { handleActionError, AppError } from '@/lib/error-handler';
import { MockDb } from '@/lib/db/mock-store';
import { TransactionStatus, type IWalletTransaction } from '@/types';
import mongoose, { Types } from 'mongoose';
import { revalidatePath } from 'next/cache';

export class TransactionUnavailableError extends Error {
  public readonly topologyType: string;
  public readonly reason: string;

  constructor(message: string, topologyType: string, reason: string) {
    super(message);
    this.name = 'TransactionUnavailableError';
    this.topologyType = topologyType;
    this.reason = reason;
  }
}

export interface MongoTransactionSupportStatus {
  supported: boolean;
  topologyType: string;
  reason?:
    | 'NOT_CONNECTED'
    | 'STANDALONE'
    | 'REPLICA_SET_NO_PRIMARY'
    | 'NO_LOGICAL_SESSIONS'
    | 'UNKNOWN';
}

export class TransactionRetryExhaustedError extends Error {
  public readonly attempts: number;
  public readonly elapsedMs: number;
  public readonly originalError: unknown;

  constructor(message: string, attempts: number, elapsedMs: number, originalError: unknown) {
    super(message);
    this.name = 'TransactionRetryExhaustedError';
    this.attempts = attempts;
    this.elapsedMs = elapsedMs;
    this.originalError = originalError;
  }
}

export class TransactionCommitUncertainError extends Error {
  public readonly commitAttempts: number;
  public readonly elapsedMs: number;
  public readonly originalError: unknown;

  constructor(message: string, commitAttempts: number, elapsedMs: number, originalError: unknown) {
    super(message);
    this.name = 'TransactionCommitUncertainError';
    this.commitAttempts = commitAttempts;
    this.elapsedMs = elapsedMs;
    this.originalError = originalError;
  }
}

export interface ExecuteTransactionOptions {
  existingSession?: mongoose.ClientSession;
  /**
   * Multi-document operations (e.g., checkout order creation, multi-item restocking)
   * MUST fail closed when MongoDB does not support ACID transactions.
   * Only callers with proven compensating rollback and idempotency keys may opt in,
   * and standalone fallback is ALWAYS blocked when NODE_ENV === 'production'.
   */
  allowStandaloneFallback?: boolean;
  maxRetries?: number;
  maxCommitRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  maxRetryTimeMs?: number;
  readConcern?: { level: 'local' | 'majority' | 'linearizable' | 'snapshot' | 'available' };
  writeConcern?: { w?: number | 'majority'; j?: boolean; wtimeout?: number };
}

interface MongoTopologyDescriptionLike {
  type?: string;
  logicalSessionTimeoutMinutes?: number | null;
}

interface MongoClientLike {
  topology?: {
    description?: MongoTopologyDescriptionLike;
  };
}

interface HelloCommandResponse {
  setName?: string;
  msg?: string;
  isWritablePrimary?: boolean;
  ismaster?: boolean;
  logicalSessionTimeoutMinutes?: number | null;
}

interface MongoErrorLike {
  message?: string;
  code?: number;
  errorLabels?: unknown;
  hasErrorLabel?: (label: string) => boolean;
}

let cachedSingleTopologyResult: {
  clientRef: unknown;
  rawType: string;
  status: MongoTransactionSupportStatus;
} | null = null;

/**
 * Resets cached topology probe results (intended for unit/integration tests).
 */
export function resetTransactionTopologyCache(): void {
  cachedSingleTopologyResult = null;
}

function hasMongoErrorLabel(err: unknown, label: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as MongoErrorLike;
  if (typeof candidate.hasErrorLabel === 'function') {
    try {
      if (candidate.hasErrorLabel(label)) return true;
    } catch {
      // Ignore non-standard error object implementations
    }
  }
  if (Array.isArray(candidate.errorLabels) && candidate.errorLabels.includes(label)) {
    return true;
  }
  return false;
}

export function isTransientTransactionError(err: unknown): boolean {
  return hasMongoErrorLabel(err, 'TransientTransactionError');
}

export function isUnknownCommitResultError(err: unknown): boolean {
  return hasMongoErrorLabel(err, 'UnknownTransactionCommitResult');
}

function computeJitteredBackoffMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  remainingMs: number | null
): number {
  if (baseDelayMs <= 0 || maxDelayMs <= 0) return 0;
  const expCap = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, Math.max(0, attempt - 1)));
  const jittered = Math.floor(Math.random() * (expCap + 1));
  if (remainingMs !== null) {
    return Math.max(0, Math.min(jittered, remainingMs));
  }
  return Math.max(0, jittered);
}

async function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return;
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Inspects actual MongoDB client topology and server capabilities (`hello` command for
 * Single/Unknown connections) rather than assuming `readyState === 1` implies ACID support.
 */
export async function detectMongoTransactionSupport(): Promise<MongoTransactionSupportStatus> {
  if (!mongoose.connection || mongoose.connection.readyState !== 1) {
    cachedSingleTopologyResult = null;
    return {
      supported: false,
      topologyType: 'Disconnected',
      reason: 'NOT_CONNECTED',
    };
  }

  const client =
    typeof mongoose.connection.getClient === 'function'
      ? (mongoose.connection.getClient() as unknown as MongoClientLike)
      : null;

  const description = client?.topology?.description;
  const rawType = description?.type || 'Unknown';

  if (
    rawType === 'ReplicaSetWithPrimary' ||
    rawType === 'Sharded' ||
    rawType === 'LoadBalanced'
  ) {
    if (description?.logicalSessionTimeoutMinutes === null) {
      return {
        supported: false,
        topologyType: rawType,
        reason: 'NO_LOGICAL_SESSIONS',
      };
    }
    return {
      supported: true,
      topologyType: rawType,
    };
  }

  if (rawType === 'ReplicaSetNoPrimary') {
    return {
      supported: false,
      topologyType: rawType,
      reason: 'REPLICA_SET_NO_PRIMARY',
    };
  }

  if (
    cachedSingleTopologyResult &&
    cachedSingleTopologyResult.clientRef === client &&
    cachedSingleTopologyResult.rawType === rawType
  ) {
    return cachedSingleTopologyResult.status;
  }

  let status: MongoTransactionSupportStatus = {
    supported: false,
    topologyType: rawType,
    reason: 'UNKNOWN',
  };

  try {
    const admin = mongoose.connection.db?.admin?.();
    if (admin && typeof admin.command === 'function') {
      const hello = (await admin.command({ hello: 1 })) as HelloCommandResponse;
      const isReplOrMongos = Boolean(hello?.setName || hello?.msg === 'isdbgrid');
      const hasLogicalSessions =
        hello?.logicalSessionTimeoutMinutes !== null &&
        hello?.logicalSessionTimeoutMinutes !== undefined;
      const isWritable = hello?.isWritablePrimary === true || hello?.ismaster === true || hello?.msg === 'isdbgrid';

      if (isReplOrMongos && hasLogicalSessions && isWritable) {
        status = {
          supported: true,
          topologyType: hello?.msg === 'isdbgrid' ? 'Sharded' : 'DirectReplicaSet',
        };
      } else if (!isReplOrMongos) {
        status = {
          supported: false,
          topologyType: 'Single',
          reason: 'STANDALONE',
        };
      } else if (!hasLogicalSessions) {
        status = {
          supported: false,
          topologyType: rawType,
          reason: 'NO_LOGICAL_SESSIONS',
        };
      } else {
        status = {
          supported: false,
          topologyType: rawType,
          reason: 'REPLICA_SET_NO_PRIMARY',
        };
      }
    }
  } catch {
    status = {
      supported: false,
      topologyType: rawType,
      reason: 'UNKNOWN',
    };
  }

  cachedSingleTopologyResult = {
    clientRef: client,
    rawType,
    status,
  };

  return status;
}

function isFailedActionResult(val: unknown): boolean {
  return (
    typeof val === 'object' &&
    val !== null &&
    'success' in val &&
    (val as { success?: unknown }).success === false
  );
}

/**
 * Executes database mutations inside a real MongoDB ACID transaction when supported.
 * - Verifies actual cluster topology before opening a transaction.
 * - Fails closed if topology is unsupported unless `allowStandaloneFallback` is explicitly enabled
 *   for proven-safe compensating single-entity operations.
 * - Retries ONLY on genuine MongoDB `TransientTransactionError` / `UnknownTransactionCommitResult`
 *   labels using a fresh session/transaction attempt on each retry.
 * - Never falls back to sessionless execution or MockDb after transaction startup or partial work.
 */
export async function executeWithOptionalTransaction<T>(
  action: (session?: mongoose.ClientSession) => Promise<T>,
  sessionOrOptions?: mongoose.ClientSession | ExecuteTransactionOptions
): Promise<T> {
  const isSessionArg =
    sessionOrOptions &&
    typeof (sessionOrOptions as mongoose.ClientSession).inTransaction === 'function';

  const options: ExecuteTransactionOptions = isSessionArg
    ? { existingSession: sessionOrOptions as mongoose.ClientSession }
    : ((sessionOrOptions as ExecuteTransactionOptions | undefined) ?? {});

  if (options.existingSession) {
    return await action(options.existingSession);
  }

  const topology = await detectMongoTransactionSupport();

  if (!topology.supported) {
    const canFallbackToStandalone =
      topology.reason === 'STANDALONE' &&
      Boolean(options.allowStandaloneFallback) &&
      process.env.NODE_ENV !== 'production';

    if (canFallbackToStandalone) {
      return await action(undefined);
    }

    throw new TransactionUnavailableError(
      `Multi-document MongoDB transaction unavailable (topology: ${topology.topologyType}, reason: ${topology.reason || 'UNSUPPORTED'}). A Replica Set, mongos, or MongoDB Atlas cluster is required.`,
      topology.topologyType,
      topology.reason || 'UNKNOWN'
    );
  }

  const maxAttempts = Math.max(1, options.maxRetries ?? 3);
  const maxCommitRetries = Math.max(1, options.maxCommitRetries ?? 10);
  const retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? 25);
  const retryMaxDelayMs = Math.max(retryBaseDelayMs, options.retryMaxDelayMs ?? 250);
  const maxRetryTimeMs = Math.max(0, options.maxRetryTimeMs ?? 3500);
  const startedAt = Date.now();
  const startTxOptions: Parameters<mongoose.ClientSession['startTransaction']>[0] =
    options.readConcern || options.writeConcern
      ? {
          ...(options.readConcern ? { readConcern: options.readConcern } : {}),
          ...(options.writeConcern ? { writeConcern: options.writeConcern } : {}),
        }
      : undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let session: mongoose.ClientSession | null = null;
    try {
      session = await mongoose.startSession();
      session.startTransaction(startTxOptions);
    } catch (startupErr) {
      cachedSingleTopologyResult = null;
      if (session) {
        await session.endSession().catch(() => null);
      }
      throw startupErr;
    }

    try {
      const result = await action(session);

      if (isFailedActionResult(result)) {
        if (session.inTransaction()) {
          await session.abortTransaction().catch(() => null);
        }
        return result;
      }

      for (let commitAttempt = 1; commitAttempt <= maxCommitRetries; commitAttempt++) {
        try {
          await session.commitTransaction();
          return result;
        } catch (commitErr) {
          // Commit retries MUST stay inside this loop — never retry transaction body after uncertain commit.
          if (isUnknownCommitResultError(commitErr)) {
            const elapsedMs = Date.now() - startedAt;
            const remainingMs = maxRetryTimeMs > 0 ? maxRetryTimeMs - elapsedMs : null;
            if (commitAttempt >= maxCommitRetries || (remainingMs !== null && remainingMs <= 0)) {
              throw new TransactionCommitUncertainError(
                `Transaction commit outcome remained unknown after ${commitAttempt} commit attempt(s) (${elapsedMs}ms).`,
                commitAttempt,
                elapsedMs,
                commitErr
              );
            }
            const delayMs = computeJitteredBackoffMs(
              commitAttempt,
              retryBaseDelayMs,
              retryMaxDelayMs,
              remainingMs
            );
            await sleepMs(delayMs);
            continue;
          }
          throw commitErr;
        }
      }
      throw new TransactionCommitUncertainError(
        'Transaction commit exceeded maximum commit retry attempts with uncertain outcome.',
        maxCommitRetries,
        Date.now() - startedAt,
        undefined
      );
    } catch (txErr) {
      const isUncertainCommit =
        txErr instanceof TransactionCommitUncertainError || isUnknownCommitResultError(txErr);

      if (!isUncertainCommit && session.inTransaction()) {
        await session.abortTransaction().catch(() => null);
      }

      if (isUncertainCommit) {
        // Per MongoDB transactions spec: NEVER replay the transaction body when commit outcome is uncertain.
        if (txErr instanceof TransactionCommitUncertainError) {
          throw txErr;
        }
        throw new TransactionCommitUncertainError(
          'Transaction commit outcome remained unknown.',
          1,
          Date.now() - startedAt,
          txErr
        );
      }

      // Retry the transaction body in a fresh session ONLY when TransientTransactionError occurs
      // without UnknownTransactionCommitResult.
      if (isTransientTransactionError(txErr)) {
        const elapsedMs = Date.now() - startedAt;
        const remainingMs = maxRetryTimeMs > 0 ? maxRetryTimeMs - elapsedMs : null;
        if (attempt < maxAttempts && (remainingMs === null || remainingMs > 0)) {
          const delayMs = computeJitteredBackoffMs(
            attempt,
            retryBaseDelayMs,
            retryMaxDelayMs,
            remainingMs
          );
          await sleepMs(delayMs);
          continue;
        }
        throw new TransactionRetryExhaustedError(
          `Transaction exceeded transient retry limits after ${attempt} attempt(s) (${elapsedMs}ms).`,
          attempt,
          elapsedMs,
          txErr
        );
      }

      throw txErr;
    } finally {
      await session.endSession().catch(() => null);
    }
  }

  throw new Error('Transaction exceeded maximum retry attempts.');
}

const WALLET_ARITHMETIC_EPSILON = 1e-6;
const WALLET_IDEMPOTENCY_MISMATCH_MESSAGE =
  'Idempotency key conflict: this referenceId was already used for a different wallet transaction amount.';

class WalletIdempotencyDuplicateError extends Error {
  public readonly originalError: unknown;

  constructor(originalError: unknown) {
    super('Duplicate wallet transaction idempotency key conflict.');
    this.name = 'WalletIdempotencyDuplicateError';
    this.originalError = originalError;
  }
}

interface WalletDuplicateKeyErrorLike {
  code?: unknown;
  message?: unknown;
  keyPattern?: unknown;
  keyValue?: unknown;
  cause?: {
    code?: unknown;
    message?: unknown;
    keyPattern?: unknown;
    keyValue?: unknown;
  };
}

function hasExactWalletIdempotencyKeyPattern(keyPattern: unknown): boolean {
  if (!keyPattern || typeof keyPattern !== 'object' || Array.isArray(keyPattern)) {
    return false;
  }
  const keys = Object.keys(keyPattern as Record<string, unknown>);
  if (keys.length !== 3) return false;
  const kp = keyPattern as Record<string, unknown>;
  return kp.userId === 1 && kp.referenceId === 1 && kp.type === 1;
}

function isWalletTransactionIdempotencyDuplicateError(
  error: unknown,
  expectedUserId: string,
  expectedReferenceId: string,
  expectedType: 'credit' | 'debit'
): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as WalletDuplicateKeyErrorLike;
  const code = typeof candidate.code === 'number' ? candidate.code : candidate.cause?.code;
  const msg =
    typeof candidate.message === 'string'
      ? candidate.message
      : typeof candidate.cause?.message === 'string'
        ? candidate.cause.message
        : '';

  if (code !== 11000 && !msg.includes('E11000')) {
    return false;
  }

  const keyPattern = candidate.keyPattern ?? candidate.cause?.keyPattern;
  const matchesPattern =
    keyPattern !== undefined
      ? hasExactWalletIdempotencyKeyPattern(keyPattern)
      : /wallet_transactions[\s\S]*userId_1_referenceId_1_type_1/.test(msg);

  if (!matchesPattern) {
    return false;
  }

  const keyValue = candidate.keyValue ?? candidate.cause?.keyValue;
  if (keyValue && typeof keyValue === 'object' && !Array.isArray(keyValue)) {
    const kv = keyValue as Record<string, unknown>;
    if (kv.referenceId !== undefined && kv.referenceId !== expectedReferenceId) {
      return false;
    }
    if (kv.type !== undefined && kv.type !== expectedType) {
      return false;
    }
    if (kv.userId !== undefined && String(kv.userId) !== expectedUserId) {
      return false;
    }
  }

  return true;
}

async function resolveWalletIdempotencyReplay(
  existingTx: IWalletTransaction,
  cleanUserId: string,
  expectedType: 'credit' | 'debit',
  expectedAbsAmount: number,
  activeSession?: mongoose.ClientSession | null
): Promise<ActionResult<{ balance: number; balanceBefore: number; transaction: IWalletTransaction }>> {
  if (existingTx.status !== TransactionStatus.COMPLETED) {
    const refLabel = existingTx.referenceId ? ` (${existingTx.referenceId})` : '';
    return errorResponse(
      `Existing wallet transaction${refLabel} has non-completed status "${String(existingTx.status)}"; manual reconciliation required.`
    );
  }

  if (
    existingTx.type !== expectedType ||
    typeof existingTx.amount !== 'number' ||
    !Number.isFinite(existingTx.amount) ||
    Math.abs(existingTx.amount - expectedAbsAmount) > WALLET_ARITHMETIC_EPSILON
  ) {
    return errorResponse(WALLET_IDEMPOTENCY_MISMATCH_MESSAGE);
  }

  const user = await User.findById(cleanUserId)
    .select('walletBalance')
    .session(activeSession || null)
    .lean();
  if (!user) {
    return errorResponse('User account not found.');
  }
  const currentBal = assertValidLegacyWalletBalance(user.walletBalance, cleanUserId);
  const balanceAfterTx =
    typeof existingTx.balanceAfter === 'number' ? existingTx.balanceAfter : currentBal;
  const signedDelta =
    existingTx.type === 'debit' ? -(existingTx.amount || 0) : (existingTx.amount || 0);
  const balanceBefore = Math.max(0, balanceAfterTx - signedDelta);

  return successResponse({
    balance: currentBal,
    balanceBefore,
    transaction: JSON.parse(JSON.stringify(existingTx)),
  });
}

function assertValidLegacyWalletBalance(rawBalance: unknown, userId: string): number {
  if (rawBalance === undefined || rawBalance === null) {
    return 0;
  }
  if (typeof rawBalance !== 'number' || !Number.isFinite(rawBalance) || rawBalance < 0) {
    throw new AppError(
      `Invalid persisted wallet balance for user ${userId}. Refusing to clamp or mutate balance; manual reconciliation required.`
    );
  }
  return rawBalance;
}

/**
 * Internal service: Add credit to user's wallet and record in transaction ledger.
 * Validates target user ID, supports idempotency via referenceId, and applies atomic updates.
 */
export async function addCreditInternal(
  userId: string,
  amount: number,
  description: string,
  referenceId?: string,
  status: TransactionStatus = TransactionStatus.COMPLETED,
  session?: mongoose.ClientSession
): Promise<ActionResult<{ balance: number; balanceBefore: number; transaction: IWalletTransaction }>> {
  let cleanUserId = '';
  let absAmount = 0;
  let expectedType: 'credit' | 'debit' = 'credit';
  let cleanReferenceId: string | undefined;

  try {
    if (!userId || typeof userId !== 'string' || !userId.trim()) {
      return errorResponse('Invalid user ID: identifier is required.');
    }
    cleanUserId = userId.trim();

    if (typeof amount !== 'number' || isNaN(amount) || !isFinite(amount)) {
      return errorResponse('Invalid credit amount: amount must be a valid number.');
    }

    absAmount = Math.abs(amount);
    expectedType = amount >= 0 ? 'credit' : 'debit';
    cleanReferenceId = typeof referenceId === 'string' ? referenceId.trim() || undefined : undefined;

    await connectToDatabase();

    const isValidObjId = Boolean(cleanUserId && Types.ObjectId.isValid(cleanUserId));

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot adjust wallet balance.');
      }
      const balanceBefore = MockDb.getWalletBalance(cleanUserId);
      const res = MockDb.adjustWallet(
        cleanUserId,
        absAmount,
        expectedType,
        description,
        cleanReferenceId
      );
      try {
        revalidatePath('/dashboard/referrals');
        revalidatePath('/admin');
      } catch {
        // Ignored during testing or background execution
      }
      return successResponse({
        balance: res.balance,
        balanceBefore,
        transaction: res.tx as IWalletTransaction,
      });
    }

    if (!isValidObjId) {
      return errorResponse('Invalid user ID format.');
    }

    return await executeWithOptionalTransaction(
      async (activeSession) => {
        const currentSession = session || activeSession;

        // Idempotency check: if referenceId is provided, check for existing ledger entry and verify amount matches
        if (cleanReferenceId) {
          const existingTx = await WalletTransaction.findOne({
            userId: new Types.ObjectId(cleanUserId),
            referenceId: cleanReferenceId,
            type: expectedType,
          }).session(currentSession || null);
          if (existingTx) {
            return await resolveWalletIdempotencyReplay(
              existingTx,
              cleanUserId,
              expectedType,
              absAmount,
              currentSession
            );
          }
        }

        const userFilter =
          amount < 0
            ? { _id: new Types.ObjectId(cleanUserId), walletBalance: { $gte: absAmount } }
            : { _id: new Types.ObjectId(cleanUserId) };

        const preUser = await User.findOneAndUpdate(
          userFilter,
          { $inc: { walletBalance: amount } },
          { returnDocument: 'before', session: currentSession || undefined }
        );

        if (!preUser) {
          if (amount < 0) {
            const userCheck = await User.findById(cleanUserId)
              .select('walletBalance')
              .session(currentSession || null)
              .lean();
            if (!userCheck) {
              return errorResponse('User account not found.');
            }
            return errorResponse(`Insufficient wallet balance. Available: PKR ${userCheck.walletBalance || 0}`);
          }
          return errorResponse('User account not found.');
        }

        const balanceBefore = assertValidLegacyWalletBalance(preUser.walletBalance, cleanUserId);
        const newBalance = balanceBefore + amount;
        if (!Number.isFinite(newBalance) || newBalance < 0) {
          throw new AppError(
            `Computed wallet balance (${String(newBalance)}) is invalid for user ${cleanUserId}. Transaction aborted.`
          );
        }

        let transaction;
        try {
          const createdDocs = await WalletTransaction.create(
            [
              {
                userId: new Types.ObjectId(cleanUserId),
                amount: absAmount,
                type: expectedType,
                description,
                referenceId: cleanReferenceId,
                balanceAfter: newBalance,
                status,
              },
            ],
            currentSession ? { session: currentSession } : {}
          );
          transaction = createdDocs[0];
        } catch (txErr) {
          // Compensating rollback ONLY in explicit non-production standalone mode (never inside an active transaction)
          if (!currentSession) {
            await User.findByIdAndUpdate(cleanUserId, { $inc: { walletBalance: -amount } });
          }
          // Let transaction abort cleanly first; recover post-abort ONLY for owned calls & exact idempotency index E11000
          if (
            !session &&
            cleanReferenceId &&
            !isTransientTransactionError(txErr) &&
            !isUnknownCommitResultError(txErr) &&
            isWalletTransactionIdempotencyDuplicateError(
              txErr,
              cleanUserId,
              cleanReferenceId,
              expectedType
            )
          ) {
            throw new WalletIdempotencyDuplicateError(txErr);
          }
          throw txErr;
        }

        try {
          revalidatePath('/dashboard/referrals');
          revalidatePath('/admin');
        } catch {
          // Ignored during testing or background execution
        }

        return successResponse({
          balance: newBalance,
          balanceBefore,
          transaction: JSON.parse(JSON.stringify(transaction)),
        });
      },
      {
        existingSession: session,
        allowStandaloneFallback: process.env.NODE_ENV !== 'production',
      }
    );
  } catch (error: unknown) {
    if (error instanceof WalletIdempotencyDuplicateError && cleanReferenceId && !session) {
      try {
        const existingTx = await WalletTransaction.findOne({
          userId: new Types.ObjectId(cleanUserId),
          referenceId: cleanReferenceId,
          type: expectedType,
        }).lean();
        if (existingTx) {
          return await resolveWalletIdempotencyReplay(
            existingTx,
            cleanUserId,
            expectedType,
            absAmount,
            null
          );
        }
        return handleActionError(error.originalError);
      } catch (recoveryErr: unknown) {
        return handleActionError(recoveryErr);
      }
    }
    if (session && (isTransientTransactionError(error) || isUnknownCommitResultError(error))) {
      throw error;
    }
    return handleActionError(error);
  }
}

/**
 * Internal service: Deduct credit from user's wallet atomically on checkout.
 * Validates balance sufficiency with $gte condition and provides debit idempotency.
 */
export async function deductCreditInternal(
  userId: string,
  amount: number,
  description: string,
  referenceId?: string,
  session?: mongoose.ClientSession
): Promise<ActionResult<{ balance: number; balanceBefore: number; transaction: IWalletTransaction }>> {
  let cleanUserId = '';
  let cleanReferenceId: string | undefined;

  try {
    if (!userId || typeof userId !== 'string' || !userId.trim()) {
      return errorResponse('Invalid user ID: identifier is required.');
    }
    cleanUserId = userId.trim();

    if (typeof amount !== 'number' || isNaN(amount) || !isFinite(amount) || amount <= 0) {
      return errorResponse('Deduct amount must be greater than zero.');
    }

    cleanReferenceId = typeof referenceId === 'string' ? referenceId.trim() || undefined : undefined;

    await connectToDatabase();

    const isValidObjId = Boolean(cleanUserId && Types.ObjectId.isValid(cleanUserId));

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot deduct wallet balance.');
      }
      const balanceBefore = MockDb.getWalletBalance(cleanUserId);
      if (balanceBefore < amount) {
        return errorResponse(`Insufficient wallet balance. Available: PKR ${balanceBefore}`);
      }
      const res = MockDb.adjustWallet(cleanUserId, amount, 'debit', description, cleanReferenceId);
      try {
        revalidatePath('/dashboard/referrals');
        revalidatePath('/admin');
      } catch {
        // Ignored during testing
      }
      return successResponse({
        balance: res.balance,
        balanceBefore,
        transaction: res.tx as IWalletTransaction,
      });
    }

    if (!isValidObjId) {
      return errorResponse('Invalid user ID format.');
    }

    return await executeWithOptionalTransaction(
      async (activeSession) => {
        const currentSession = session || activeSession;

        // Debit Idempotency: prevent double-deduction on retries/concurrent requests with same referenceId and verify amount matches
        if (cleanReferenceId) {
          const existingTx = await WalletTransaction.findOne({
            userId: new Types.ObjectId(cleanUserId),
            referenceId: cleanReferenceId,
            type: 'debit',
          }).session(currentSession || null);
          if (existingTx) {
            return await resolveWalletIdempotencyReplay(
              existingTx,
              cleanUserId,
              'debit',
              amount,
              currentSession
            );
          }
        }

        // Atomic Balance Deduction: Update only if walletBalance is sufficient ($gte: amount)
        const preUser = await User.findOneAndUpdate(
          { _id: new Types.ObjectId(cleanUserId), walletBalance: { $gte: amount } },
          { $inc: { walletBalance: -amount } },
          { returnDocument: 'before', session: currentSession || undefined }
        );

        if (!preUser) {
          const userCheck = await User.findById(cleanUserId).select('walletBalance').session(currentSession || null).lean();
          if (!userCheck) {
            return errorResponse('User account not found.');
          }
          const currentBal = userCheck.walletBalance || 0;
          return errorResponse(`Insufficient wallet balance. Available: PKR ${currentBal}`);
        }

        const balanceBefore = assertValidLegacyWalletBalance(preUser.walletBalance, cleanUserId);
        const newBalance = balanceBefore - amount;
        if (!Number.isFinite(newBalance) || newBalance < 0) {
          throw new AppError(
            `Computed wallet balance (${String(newBalance)}) is invalid for user ${cleanUserId}. Transaction aborted.`
          );
        }

        let transaction;
        try {
          const createdDocs = await WalletTransaction.create(
            [
              {
                userId: new Types.ObjectId(cleanUserId),
                amount,
                type: 'debit',
                description,
                referenceId: cleanReferenceId,
                balanceAfter: newBalance,
              },
            ],
            currentSession ? { session: currentSession } : {}
          );
          transaction = createdDocs[0];
        } catch (txErr) {
          // Compensating rollback ONLY in explicit non-production standalone mode (never inside an active transaction)
          if (!currentSession) {
            await User.findByIdAndUpdate(cleanUserId, { $inc: { walletBalance: amount } });
          }
          // Let transaction abort cleanly first; recover post-abort ONLY for owned calls & exact idempotency index E11000
          if (
            !session &&
            cleanReferenceId &&
            !isTransientTransactionError(txErr) &&
            !isUnknownCommitResultError(txErr) &&
            isWalletTransactionIdempotencyDuplicateError(
              txErr,
              cleanUserId,
              cleanReferenceId,
              'debit'
            )
          ) {
            throw new WalletIdempotencyDuplicateError(txErr);
          }
          throw txErr;
        }

        try {
          revalidatePath('/dashboard/referrals');
          revalidatePath('/admin');
        } catch {
          // Ignored during testing
        }

        return successResponse({
          balance: newBalance,
          balanceBefore,
          transaction: JSON.parse(JSON.stringify(transaction)),
        });
      },
      {
        existingSession: session,
        allowStandaloneFallback: process.env.NODE_ENV !== 'production',
      }
    );
  } catch (error: unknown) {
    if (error instanceof WalletIdempotencyDuplicateError && cleanReferenceId && !session) {
      try {
        const existingTx = await WalletTransaction.findOne({
          userId: new Types.ObjectId(cleanUserId),
          referenceId: cleanReferenceId,
          type: 'debit',
        }).lean();
        if (existingTx) {
          return await resolveWalletIdempotencyReplay(
            existingTx,
            cleanUserId,
            'debit',
            amount,
            null
          );
        }
        return handleActionError(error.originalError);
      } catch (recoveryErr: unknown) {
        return handleActionError(recoveryErr);
      }
    }
    if (session && (isTransientTransactionError(error) || isUnknownCommitResultError(error))) {
      throw error;
    }
    return handleActionError(error);
  }
}
