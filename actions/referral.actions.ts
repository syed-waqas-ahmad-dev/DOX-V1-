'use server';

/**
 * @file actions/referral.actions.ts
 * @description Customer viral referral engine, tracking, automatic Rs. 200 wallet reward,
 * and 10% discount promo generation for OX Shoes Pakistan.
 * Enforces strict role-based access control (CUSTOMER/MANAGER restricted to self,
 * cross-customer access strictly limited to SUPER_ADMIN/ADMIN).
 * Strict TypeScript: ZERO `any`.
 */

import crypto from 'node:crypto';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { User } from '@/models/User';
import { Referral } from '@/models/Referral';
import { Order } from '@/models/Order';
import { getWalletBalance, getWalletTransactions } from './wallet.actions';
import { successResponse, errorResponse, type ActionResult } from '@/lib/response';
import { handleActionError } from '@/lib/error-handler';
import { MockDb } from '@/lib/db/mock-store';
import { ReferralStatus, type IReferral, type IWalletTransaction } from '@/types';
import { Types } from 'mongoose';
import { revalidatePath } from 'next/cache';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { verifyElevatedAdminAuth, verifyReferralsAuthorization } from '@/lib/auth-guard';
import { completeReferralInternal, cancelReferralInternal } from '@/lib/services/referral.service';

const APP_URL =
  process.env.NEXT_PUBLIC_APP_URL ||
  process.env.NEXT_PUBLIC_URL ||
  process.env.NEXTAUTH_URL ||
  'https://oxshoes.pk';

/**
 * Generate user's full viral referral link: https://domain/r/[referralCode]
 * Non-elevated roles (CUSTOMER, MANAGER) are strictly restricted to their own referral link.
 * Unauthenticated requests supplying an arbitrary userId are rejected.
 */
export async function generateMyReferralLink(
  userId?: string,
  providedCode?: string
): Promise<ActionResult<{ link: string; code: string }>> {
  try {
    let code = providedCode || '';

    let session = null;
    try {
      session = await getServerSession(authOptions);
    } catch {
      session = null;
    }

    const sessionUser = session?.user as { id?: string; email?: string; role?: string; revoked?: boolean } | undefined;

    if (sessionUser?.revoked) {
      return errorResponse('Unauthenticated: Session expired. Please sign in again.');
    }

    let targetUserId = userId;

    if (sessionUser?.id) {
      let isElevatedAdmin = false;
      if (userId && userId.trim() !== sessionUser.id) {
        const elevatedAuth = await verifyElevatedAdminAuth();
        if (!elevatedAuth.authorized) {
          return errorResponse("Unauthorized: Cannot inspect another customer's referral link.");
        }
        isElevatedAdmin = true;
      }
      targetUserId = isElevatedAdmin && userId ? userId.trim() : sessionUser.id;
    } else {
      if (userId || !providedCode) {
        return errorResponse('Unauthenticated: Please sign in to view referral link.');
      }
    }

    if (targetUserId && !providedCode) {
      if (!Types.ObjectId.isValid(targetUserId)) {
        return errorResponse('Invalid user ID format for referral link generation.');
      }

      await connectToDatabase();
      if (isDatabaseConnected()) {
        const user = await User.findById(targetUserId);

        if (user) {
          if (user.referralCode && user.referralCode.trim()) {
            code = user.referralCode.trim().toUpperCase();
          } else {
            const alnum = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
            const randomSuffix = () => {
              let s = '';
              for (let i = 0; i < 6; i++) s += alnum[crypto.randomInt(0, alnum.length)];
              return s;
            };
            const initialHex = user._id
              ? user._id.toString().slice(-6).toUpperCase()
              : randomSuffix();
            let savedCode = `USR-${initialHex}`;
            for (let attempt = 0; attempt < 5; attempt++) {
              const candidate = attempt === 0 ? savedCode : `USR-${randomSuffix()}`;
              user.referralCode = candidate;
              try {
                await user.save();
                savedCode = candidate;
                break;
              } catch (saveErr: unknown) {
                const isDup =
                  saveErr &&
                  typeof saveErr === 'object' &&
                  ((saveErr as { code?: number }).code === 11000 ||
                    String((saveErr as { message?: string }).message || '').includes('E11000'));
                if (!isDup || attempt === 4) throw saveErr;
              }
            }
            code = savedCode;
          }
        }
      }
    }

    const sanitizedCode = code.replace(/[^A-Z0-9_-]/gi, '').toUpperCase();
    const finalCode = sanitizedCode || 'OX-REFERRAL';

    const domain = APP_URL.replace(/\/+$/, '');
    const link = `${domain}/r/${encodeURIComponent(finalCode)}`;

    return successResponse({ link, code: finalCode });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * Read-only validation of a referral code on landing page visit (/r/[code]).
 * Never writes arbitrary unauthenticated Referral documents into MongoDB.
 */
export async function trackReferralClick(
  code: string
): Promise<ActionResult<{ tracked: boolean; referrerName?: string }>> {
  try {
    if (!code || typeof code !== 'string' || !code.trim()) {
      return successResponse({ tracked: false });
    }

    const normalizedCode = code.trim().toUpperCase();
    if (!/^[A-Z0-9_-]{3,30}$/.test(normalizedCode)) {
      return successResponse({ tracked: false });
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return successResponse({ tracked: false });
      }
      return successResponse({ tracked: true, referrerName: 'OX Shoes VIP Member' });
    }

    const referrer = await User.findOne({ referralCode: normalizedCode, isActive: { $ne: false } })
      .select('name')
      .lean();
    if (!referrer) {
      return successResponse({ tracked: false });
    }

    return successResponse({
      tracked: true,
      referrerName: referrer.name,
    });
  } catch {
    return successResponse({ tracked: false });
  }
}

/**
 * Complete referral on referee's first successful order:
 * - Mark referral as ReferralStatus.APPROVED
 * - Credit referrer with Rs. 200 (walletBalance += 200) + ledger log via addCreditInternal
 * - Issue a 10% off thank-you coupon for the referred user if not already generated
 * Strictly limited to SUPER_ADMIN and ADMIN.
 */
export async function completeReferral(
  referredUserId: string,
  orderId?: string
): Promise<
  ActionResult<{
    completed: boolean;
    rewardAmount: number;
    referrerId?: string;
    couponCode?: string;
    alreadyRewarded?: boolean;
    manualReviewRequired?: boolean;
    reason?: string;
  }>
> {
  try {
    const auth = await verifyElevatedAdminAuth();
    if (!auth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance required to manually complete referrals.');
    }

    const result = await completeReferralInternal(referredUserId, orderId);

    if (result.success) {
      try {
        revalidatePath('/dashboard/referrals');
        revalidatePath('/admin');
      } catch {
        // Ignored
      }
    }

    return successResponse({
      completed: result.success,
      rewardAmount: result.rewardAmount,
      referrerId: result.referrerId,
      couponCode: result.couponCode,
      alreadyRewarded: result.alreadyRewarded,
      manualReviewRequired: result.manualReviewRequired,
      reason: result.reason,
    });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * Get referrals made by the logged-in user
 */
export async function getMyReferrals(
  userId?: string
): Promise<ActionResult<{ referrals: IReferral[]; totalEarned: number }>> {
  let targetUserId = userId;
  try {
    let session = null;
    try {
      session = await getServerSession(authOptions);
    } catch {
      session = null;
    }

    const sessionUser = session?.user as { id?: string; email?: string; role?: string; revoked?: boolean } | undefined;
    const authCheck = await verifyReferralsAuthorization(sessionUser, userId);
    if (!authCheck.success || !authCheck.data) {
      return authCheck as ActionResult<{ referrals: IReferral[]; totalEarned: number }>;
    }

    targetUserId = authCheck.data.targetUserId;

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable: Unable to retrieve referrals.');
      }
      const refs = MockDb.getReferralsByUser(targetUserId);
      const totalEarned = refs
        .filter((r) => r.status === ReferralStatus.APPROVED)
        .reduce((sum, r) => sum + (r.rewardAmount || 200), 0);
      return successResponse({ referrals: refs as IReferral[], totalEarned });
    }

    const refs = await Referral.find({
      referrerId: new Types.ObjectId(targetUserId),
    })
      .sort({ createdAt: -1 })
      .lean();

    const totalEarned = (refs || [])
      .filter((r) => r.status === ReferralStatus.APPROVED || (r.status as string) === 'Completed')
      .reduce((sum, r) => sum + (r.rewardAmount || 200), 0);

    return successResponse({
      referrals: JSON.parse(JSON.stringify(refs || [])),
      totalEarned,
    });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * Get unified wallet & referral status for customer dashboard.
 * Requires authenticated session. Non-elevated roles (CUSTOMER, MANAGER) are strictly
 * restricted to their own wallet data. Nested calls independently enforce their authorization.
 * Any authorization failure fails immediately to prevent partial data leakage.
 */
export async function getMyWallet(userId?: string): Promise<
  ActionResult<{
    walletBalance: number;
    totalEarned: number;
    referrals: IReferral[];
    transactions: IWalletTransaction[];
    referralCode: string;
    referralLink: string;
  }>
> {
  try {
    let session = null;
    try {
      session = await getServerSession(authOptions);
    } catch {
      session = null;
    }

    const sessionUser = session?.user as { id?: string; email?: string; role?: string; revoked?: boolean } | undefined;

    if (!sessionUser?.id || sessionUser.revoked) {
      return errorResponse('Unauthenticated: Please sign in to view your referral wallet.');
    }

    let isElevatedAdmin = false;
    let targetUserId = userId;

    if (userId && userId.trim() !== sessionUser.id) {
      const elevatedAuth = await verifyElevatedAdminAuth();
      if (!elevatedAuth.authorized) {
        return errorResponse("Unauthorized: Cannot access another customer's wallet data.");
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

    const [balanceRes, referralsRes, txsRes, linkRes] = await Promise.all([
      getWalletBalance(cleanTargetId),
      getMyReferrals(cleanTargetId),
      getWalletTransactions(cleanTargetId),
      generateMyReferralLink(cleanTargetId),
    ]);

    // Fail closed if any authorization checks failed
    if (!balanceRes.success && (balanceRes.error || '').includes('Unauthorized')) {
      return errorResponse(balanceRes.error || 'Unauthorized');
    }
    if (!referralsRes.success && (referralsRes.error || '').includes('Unauthorized')) {
      return errorResponse(referralsRes.error || 'Unauthorized');
    }
    if (!txsRes.success && (txsRes.error || '').includes('Unauthorized')) {
      return errorResponse(txsRes.error || 'Unauthorized');
    }
    if (!linkRes.success && (linkRes.error || '').includes('Unauthorized')) {
      return errorResponse(linkRes.error || 'Unauthorized');
    }

    const balance = balanceRes.success && balanceRes.data ? balanceRes.data.balance : 0;
    const referrals = referralsRes.success && referralsRes.data ? referralsRes.data.referrals : [];
    const totalEarned =
      referralsRes.success && referralsRes.data
        ? referralsRes.data.totalEarned
        : referrals.filter((r) => r.status === ReferralStatus.APPROVED || (r.status as string) === 'Completed').reduce((sum, r) => sum + (r.rewardAmount || 200), 0);
    const transactions = txsRes.success && txsRes.data ? txsRes.data : [];
    const referralCode = linkRes.success && linkRes.data ? linkRes.data.code : 'OX-REFERRAL';
    const referralLink =
      linkRes.success && linkRes.data
        ? linkRes.data.link
        : `${APP_URL.replace(/\/+$/, '')}/r/${referralCode}`;

    return successResponse({
      walletBalance: balance,
      totalEarned,
      referrals,
      transactions,
      referralCode,
      referralLink,
    });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * Admin: Retrieve all platform referrals.
 * Strictly limited to SUPER_ADMIN and ADMIN.
 */
export async function getAllReferralsAdmin(): Promise<
  ActionResult<{
    referrals: IReferral[];
    totalReferrals: number;
    completedCount: number;
    totalRewardsDistributed: number;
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
        return errorResponse('Database connection unavailable: Unable to retrieve referrals overview.');
      }
      const refs = MockDb.getAllReferrals();
      const completed = refs.filter((r) => r.status === ReferralStatus.APPROVED);
      return successResponse({
        referrals: refs as IReferral[],
        totalReferrals: refs.length,
        completedCount: completed.length,
        totalRewardsDistributed: completed.length * 200,
      });
    }

    const refs = await Referral.find()
      .populate('referrerId', 'name email referralCode')
      .populate('refereeId', 'name email')
      .sort({ createdAt: -1 })
      .lean();

    const completed = refs.filter(
      (r) => r.status === ReferralStatus.APPROVED || (r.status as string) === 'Completed'
    );

    return successResponse({
      referrals: JSON.parse(JSON.stringify(refs)),
      totalReferrals: refs.length,
      completedCount: completed.length,
      totalRewardsDistributed: completed.reduce((sum, r) => sum + (r.rewardAmount || 200), 0),
    });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

/**
 * Approve referral - delegates strictly to the authoritative referral reward completion engine.
 * Never flips Referral.status to APPROVED independently or queries non-canonical wallet references.
 * Strictly limited to SUPER_ADMIN and ADMIN (live DB verified).
 */
export async function approveReferral(referredOrderId: string): Promise<ActionResult<{ approved: boolean }>> {
  try {
    const auth = await verifyElevatedAdminAuth();
    if (!auth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance required.');
    }

    if (!referredOrderId || typeof referredOrderId !== 'string' || !referredOrderId.trim()) {
      return errorResponse('Invalid order identifier.');
    }

    await connectToDatabase();

    const cleanId = referredOrderId.trim();
    let targetOrderId = '';
    let targetUserId = '';

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot approve referral.');
      }
      const mockOrder = MockDb.getOrderById(cleanId) || MockDb.trackOrder(cleanId);
      if (!mockOrder) {
        return errorResponse('Order not found.');
      }
      if (!mockOrder.userId) {
        return errorResponse('Order does not belong to a registered customer account.');
      }
      targetOrderId = mockOrder._id.toString();
      targetUserId = mockOrder.userId.toString();
    } else {
      let order: { _id?: Types.ObjectId | string; userId?: Types.ObjectId | string | null } | null = null;
      if (Types.ObjectId.isValid(cleanId)) {
        order = await Order.findById(cleanId).select('_id userId').lean();
      }
      if (!order) {
        order = await Order.findOne({ orderNumber: cleanId.toUpperCase() }).select('_id userId').lean();
      }
      if (!order || !order._id) {
        return errorResponse('Order not found.');
      }
      if (!order.userId) {
        return errorResponse('Order does not belong to a registered customer account.');
      }
      targetOrderId = order._id.toString();
      targetUserId = order.userId.toString();
    }

    const result = await completeReferralInternal(targetUserId, targetOrderId);
    if (!result.success) {
      return errorResponse(result.reason || 'Referral is not eligible for approval.');
    }

    try {
      revalidatePath('/dashboard/referrals');
      revalidatePath('/admin');
    } catch {
      // Ignored in tests
    }

    return successResponse({ approved: true });
  } catch (error) {
    return handleActionError(error);
  }
}

/**
 * Cancel referral - if order is cancelled/returned/refunded.
 * Strictly limited to SUPER_ADMIN and ADMIN (live DB verified).
 */
export async function cancelReferral(
  referredOrderId: string
): Promise<ActionResult<{ cancelled: boolean }>> {
  try {
    const auth = await verifyElevatedAdminAuth();
    if (!auth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance required to cancel referrals.');
    }

    if (!referredOrderId || typeof referredOrderId !== 'string' || !referredOrderId.trim()) {
      return errorResponse('Invalid order identifier: a valid Order ID or Order Number is required.');
    }

    await connectToDatabase();

    const cleanId = referredOrderId.trim();

    // Check if order exists before attempting cancellation to provide better error feedback
    let orderDoc: unknown = null;
    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot cancel referral.');
      }
      orderDoc = MockDb.getOrderById(cleanId) || MockDb.trackOrder(cleanId);
    } else {
      if (Types.ObjectId.isValid(cleanId)) {
        orderDoc = await Order.findById(cleanId).lean();
      }
      if (!orderDoc) {
        orderDoc = await Order.findOne({ orderNumber: cleanId.toUpperCase() }).lean();
      }
    }

    if (!orderDoc) {
      return errorResponse(`Order not found: "${cleanId}" does not match any existing record.`);
    }

    const result = await cancelReferralInternal(cleanId, undefined, auth.userId || undefined);

    if (result.success) {
      try {
        revalidatePath('/dashboard/referrals');
        revalidatePath('/admin');
      } catch {
        // Ignored
      }
    }

    return result.success 
      ? successResponse({ cancelled: true }, result.alreadyCancelled ? 'Referral already cancelled.' : undefined)
      : errorResponse('Failed to cancel referral: internal consistency error.');
  } catch (error) {
    return handleActionError(error);
  }
}
