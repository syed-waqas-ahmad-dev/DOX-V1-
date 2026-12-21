'use server';

/**
 * @file actions/wallet.actions.ts
 * @description Customer store credit wallet & transaction ledger server actions.
 * Enforces strict role-based authorization (CUSTOMER/MANAGER restricted to self,
 * cross-customer access strictly limited to SUPER_ADMIN/ADMIN).
 * Strict TypeScript: ZERO `any`.
 */

import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { User } from '@/models/User';
import { WalletTransaction } from '@/models/WalletTransaction';
import { AuditLog } from '@/models/AuditLog';
import { successResponse, errorResponse, type ActionResult } from '@/lib/response';
import { handleActionError } from '@/lib/error-handler';
import { MockDb } from '@/lib/db/mock-store';
import { TransactionStatus, UserRole, type IWalletTransaction } from '@/types';
import {
  ADMIN_WALLET_ADJUSTMENT_MAX_PKR,
  ADMIN_WALLET_SUPER_ADMIN_ONLY_ABOVE_PKR,
} from '@/lib/constants';
import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { verifyElevatedAdminAuth } from '@/lib/auth-guard';
import {
  addCreditInternal,
  deductCreditInternal,
  executeWithOptionalTransaction,
} from '@/lib/services/wallet.service';

/**
 * Retrieve user's current wallet balance.
 * Requires authenticated session. Non-elevated roles (CUSTOMER, MANAGER) are strictly
 * restricted to their own wallet balance. Only SUPER_ADMIN and ADMIN may query another user.
 */
export async function getWalletBalance(userId?: string): Promise<ActionResult<{ balance: number }>> {
  let targetUserId = userId;
  try {
    let session = null;
    try {
      session = await getServerSession(authOptions);
    } catch {
      session = null;
    }

    const sessionUser = session?.user as
      | { id?: string; email?: string; role?: string; revoked?: boolean }
      | undefined;

    if (!sessionUser || sessionUser.revoked || !sessionUser.id) {
      return errorResponse('Unauthenticated: Please sign in to view wallet balance.');
    }

    let isElevatedAdmin = false;
    if (userId && userId.trim() !== sessionUser.id) {
      const elevatedAuth = await verifyElevatedAdminAuth();
      if (!elevatedAuth.authorized) {
        return errorResponse("Unauthorized: Cannot access another customer's wallet balance.");
      }
      isElevatedAdmin = true;
    }

    // Admins can query target userId; non-admins strictly default to session user ID
    targetUserId = isElevatedAdmin && userId ? userId.trim() : sessionUser.id;

    if (!targetUserId || typeof targetUserId !== 'string' || !targetUserId.trim()) {
      return errorResponse('Invalid session: Missing user identifier.');
    }

    const cleanTargetId = targetUserId.trim();
    if (!Types.ObjectId.isValid(cleanTargetId)) {
      return errorResponse('Invalid request: Target user identifier must be a valid MongoDB ID.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable: Unable to retrieve wallet balance.');
      }
      const balance = MockDb.getWalletBalance(cleanTargetId);
      return successResponse({ balance });
    }

    const user = await User.findById(cleanTargetId).select('walletBalance').lean();
    if (!user) {
      return errorResponse('User not found.');
    }

    return successResponse({ balance: user.walletBalance || 0 });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * Retrieve transaction history for a user.
 * Requires authenticated session. Non-elevated roles (CUSTOMER, MANAGER) are strictly
 * restricted to their own ledger. Only SUPER_ADMIN and ADMIN may inspect another user's ledger.
 */
export async function getWalletTransactions(
  userId?: string
): Promise<ActionResult<IWalletTransaction[]>> {
  let targetUserId = userId;
  try {
    let session = null;
    try {
      session = await getServerSession(authOptions);
    } catch {
      session = null;
    }

    const sessionUser = session?.user as
      | { id?: string; email?: string; role?: string; revoked?: boolean }
      | undefined;

    if (!sessionUser || sessionUser.revoked || !sessionUser.id) {
      return errorResponse('Unauthenticated: Please sign in to view transaction history.');
    }

    let isElevatedAdmin = false;
    if (userId && userId.trim() !== sessionUser.id) {
      const elevatedAuth = await verifyElevatedAdminAuth();
      if (!elevatedAuth.authorized) {
        return errorResponse("Unauthorized: Cannot access another customer's transaction ledger.");
      }
      isElevatedAdmin = true;
    }

    targetUserId = isElevatedAdmin && userId ? userId.trim() : sessionUser.id;

    if (!targetUserId || typeof targetUserId !== 'string' || !targetUserId.trim()) {
      return errorResponse('Invalid session: Missing user identifier.');
    }

    const cleanTargetId = targetUserId.trim();
    if (!Types.ObjectId.isValid(cleanTargetId)) {
      return errorResponse('Invalid request: Target user identifier must be a valid MongoDB ID.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable: Unable to retrieve transaction history.');
      }
      const txs = MockDb.getWalletTransactions(cleanTargetId);
      return successResponse(txs as IWalletTransaction[]);
    }

    const txs = await WalletTransaction.find({
      userId: new Types.ObjectId(cleanTargetId),
    })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    return successResponse(JSON.parse(JSON.stringify(txs || [])));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * Admin: Manually adjust customer wallet credit or debit.
 * Strictly limited to SUPER_ADMIN and ADMIN (live DB verified).
 * Validates amount, target ID, and reason server-side, and records an AuditLog entry.
 */
export async function adminAdjustWallet(
  userId: string,
  amount: number,
  type: 'credit' | 'debit',
  reason: string
): Promise<ActionResult<{ balance: number; transaction: IWalletTransaction }>> {
  try {
    const auth = await verifyElevatedAdminAuth();
    if (!auth.authorized || !auth.userId) {
      return errorResponse('Unauthorized: Administrative clearance required.');
    }

    if (!userId || typeof userId !== 'string' || !userId.trim()) {
      return errorResponse('Invalid target user identifier.');
    }
    const cleanUserId = userId.trim();
    if (!Types.ObjectId.isValid(cleanUserId)) {
      return errorResponse('Invalid target user identifier: must be a valid MongoDB ID.');
    }

    if (cleanUserId === String(auth.userId).trim()) {
      return errorResponse('Unauthorized: Administrators cannot adjust their own wallet balance.');
    }

    const hasValidDecimals =
      typeof amount === 'number' &&
      Number.isFinite(amount) &&
      Math.abs(Math.round(amount * 100) - amount * 100) < 1e-9;

    if (
      typeof amount !== 'number' ||
      isNaN(amount) ||
      !isFinite(amount) ||
      amount < 1 ||
      !hasValidDecimals ||
      amount > ADMIN_WALLET_ADJUSTMENT_MAX_PKR
    ) {
      return errorResponse(
        `Invalid adjustment amount: must be at least PKR 1, up to PKR ${ADMIN_WALLET_ADJUSTMENT_MAX_PKR.toLocaleString('en-US')}, with at most 2 decimal places.`
      );
    }

    if (
      amount > ADMIN_WALLET_SUPER_ADMIN_ONLY_ABOVE_PKR &&
      auth.role !== UserRole.SUPER_ADMIN
    ) {
      return errorResponse(
        `Unauthorized: Wallet adjustments above PKR ${ADMIN_WALLET_SUPER_ADMIN_ONLY_ABOVE_PKR.toLocaleString('en-US')} require Super Admin clearance.`
      );
    }

    if (type !== 'credit' && type !== 'debit') {
      return errorResponse("Invalid adjustment type: must be 'credit' or 'debit'.");
    }

    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (!trimmedReason || trimmedReason.length < 3 || trimmedReason.length > 200) {
      return errorResponse('Adjustment reason must be between 3 and 200 characters.');
    }

    const referenceId = `ADJ-${crypto.randomUUID()}`;
    const description =
      type === 'credit' ? `Admin adjustment: ${trimmedReason}` : `Admin deduction: ${trimmedReason}`;

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable: Unable to adjust wallet balance.');
      }
      const targetMockUser = MockDb.getUserById(cleanUserId);
      if (!targetMockUser || targetMockUser.isDeleted || targetMockUser.isActive === false) {
        return errorResponse('Target user account is unavailable.');
      }
      if (auth.role !== UserRole.SUPER_ADMIN && targetMockUser.role !== UserRole.CUSTOMER) {
        return errorResponse('Unauthorized: Administrators may only adjust customer wallets.');
      }
      const mockRes =
        type === 'credit'
          ? await addCreditInternal(cleanUserId, amount, description, referenceId)
          : await deductCreditInternal(cleanUserId, amount, description, referenceId);
      if (!mockRes.success) {
        return errorResponse(mockRes.error);
      }
      if (!mockRes.data) {
        return errorResponse('Failed to adjust wallet balance.');
      }
      return successResponse({
        balance: mockRes.data.balance,
        transaction: mockRes.data.transaction,
      });
    }

    if (!Types.ObjectId.isValid(auth.userId)) {
      return errorResponse('Unauthorized: Valid administrator identifier required for audit logging.');
    }

    const adminObjectId = new Types.ObjectId(auth.userId);
    const targetObjectId = new Types.ObjectId(cleanUserId);
    const isProduction = process.env.NODE_ENV === 'production';

    const result = await executeWithOptionalTransaction(
      async (activeSession) => {
        if (isProduction && !activeSession) {
          throw new Error('MongoDB ACID transaction session is required for wallet adjustments in production.');
        }

        const targetUser = await User.findById(targetObjectId)
          .select('role isDeleted isActive')
          .session(activeSession || null)
          .lean();

        if (!targetUser || Boolean(targetUser.isDeleted) || targetUser.isActive === false) {
          return errorResponse('Target user account is unavailable.');
        }

        if (auth.role !== UserRole.SUPER_ADMIN && targetUser.role !== UserRole.CUSTOMER) {
          return errorResponse('Unauthorized: Administrators may only adjust customer wallets.');
        }

        const mutationResult =
          type === 'credit'
            ? await addCreditInternal(
                cleanUserId,
                amount,
                description,
                referenceId,
                TransactionStatus.COMPLETED,
                activeSession
              )
            : await deductCreditInternal(
                cleanUserId,
                amount,
                description,
                referenceId,
                activeSession
              );

        if (!mutationResult.success) {
          return errorResponse(mutationResult.error);
        }
        if (!mutationResult.data) {
          return errorResponse('Failed to adjust wallet balance.');
        }

        const balanceAfter = mutationResult.data.balance;
        const balanceBefore = mutationResult.data.balanceBefore;

        try {
          const auditDocs = await AuditLog.create(
            [
              {
                adminId: adminObjectId,
                action: type === 'credit' ? 'ADMIN_WALLET_CREDIT' : 'ADMIN_WALLET_DEBIT',
                entity: 'User',
                entityId: targetObjectId,
                changes: {
                  before: { walletBalance: balanceBefore },
                  after: {
                    type,
                    amount,
                    reason: trimmedReason,
                    referenceId,
                    walletBalance: balanceAfter,
                    transactionId: mutationResult.data.transaction?._id?.toString(),
                    timestamp: new Date().toISOString(),
                  },
                },
              },
            ],
            activeSession ? { session: activeSession } : {}
          );

          if (!auditDocs || auditDocs.length === 0) {
            throw new Error('Failed to persist wallet adjustment audit log.');
          }
        } catch (auditErr) {
          // Compensate wallet balance when running in explicit standalone fallback (no DB transaction)
          if (!activeSession) {
            const rollbackRef = `RBK-${referenceId}`;
            if (type === 'credit') {
              await deductCreditInternal(
                cleanUserId,
                amount,
                `Audit rollback for ${referenceId}`,
                rollbackRef
              ).catch(() => null);
            } else {
              await addCreditInternal(
                cleanUserId,
                amount,
                `Audit rollback for ${referenceId}`,
                rollbackRef
              ).catch(() => null);
            }
          }
          throw auditErr;
        }

        return successResponse({
          balance: balanceAfter,
          transaction: mutationResult.data.transaction,
        });
      },
      { allowStandaloneFallback: !isProduction }
    );

    return result;
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * Admin: Get overview of all wallet ledger transactions.
 * Strictly limited to SUPER_ADMIN and ADMIN (live DB verified).
 */
export async function getAllWalletOverviewAdmin(): Promise<
  ActionResult<{
    totalCreditsGiven: number;
    totalDebits: number;
    transactions: IWalletTransaction[];
  }>
> {
  try {
    const auth = await verifyElevatedAdminAuth();
    if (!auth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable: Unable to retrieve wallet overview.');
      }
      const txs = MockDb.getWalletTransactions();
      const credits = txs.filter((t) => t.type === 'credit').reduce((s, t) => s + t.amount, 0);
      const debits = txs.filter((t) => t.type === 'debit').reduce((s, t) => s + t.amount, 0);
      return successResponse({
        totalCreditsGiven: credits,
        totalDebits: debits,
        transactions: txs as IWalletTransaction[],
      });
    }

    const txs = await WalletTransaction.find().sort({ createdAt: -1 }).limit(100).lean();
    const credits = txs.filter((t) => t.type === 'credit').reduce((s, t) => s + t.amount, 0);
    const debits = txs.filter((t) => t.type === 'debit').reduce((s, t) => s + t.amount, 0);

    return successResponse({
      totalCreditsGiven: credits,
      totalDebits: debits,
      transactions: JSON.parse(JSON.stringify(txs)),
    });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}
