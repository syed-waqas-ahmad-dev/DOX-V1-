/**
 * @file lib/services/referral.service.ts
 * @description Internal referral engine service for OX Shoes Pakistan.
 * Handles reward distribution, status transitions, and clawbacks.
 * This is a server-side ONLY service module. It is NOT a public Server Action endpoint.
 * Calling these functions requires the caller to have already performed authorization.
 */

import crypto from 'crypto';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { User } from '@/models/User';
import { Referral } from '@/models/Referral';
import { WalletTransaction } from '@/models/WalletTransaction';
import { Coupon } from '@/models/Coupon';
import { Order } from '@/models/Order';
import { addCreditInternal, executeWithOptionalTransaction } from './wallet.service';
import { MockDb } from '@/lib/db/mock-store';
import {
  TransactionStatus,
  ReferralStatus,
  CouponType,
  OrderStatus,
  PaymentStatus,
} from '@/types';
import mongoose, { Types } from 'mongoose';

export interface CompleteReferralResult {
  success: boolean;
  rewardAmount: number;
  referrerId?: string;
  couponCode?: string;
  alreadyRewarded?: boolean;
  manualReviewRequired?: boolean;
  reason?: string;
}

class RetryableReferralRaceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetryableReferralRaceError';
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    code?: number;
    message?: string;
    cause?: { code?: number; message?: string };
  };
  const code = typeof candidate.code === 'number' ? candidate.code : candidate.cause?.code;
  const msg =
    typeof candidate.message === 'string'
      ? candidate.message
      : typeof candidate.cause?.message === 'string'
        ? candidate.cause.message
        : '';
  return code === 11000 || msg.includes('E11000');
}

function buildCanonicalReferralReferenceId(referralId: string): string {
  return `REF-${referralId}`;
}

function isOrderEligibleForReferralReward(order: {
  userId?: unknown;
  status?: unknown;
  paymentStatus?: unknown;
}, refereeId: string): { eligible: boolean; reason?: string } {
  if (!order.userId || String(order.userId) !== refereeId) {
    return {
      eligible: false,
      reason: 'Order does not belong to the referred customer account.',
    };
  }
  if (order.status !== OrderStatus.DELIVERED || order.paymentStatus !== PaymentStatus.PAID) {
    return {
      eligible: false,
      reason: 'Order must be DELIVERED and PAID before awarding referral rewards.',
    };
  }
  return { eligible: true };
}

function completeReferralMockDb(
  cleanUserId: string,
  cleanOrderId: string
): CompleteReferralResult {
  const order = MockDb.getOrderById(cleanOrderId);
  if (!order) {
    return { success: false, rewardAmount: 0, reason: 'Order not found.' };
  }

  const eligibility = isOrderEligibleForReferralReward(order, cleanUserId);
  if (!eligibility.eligible) {
    return { success: false, rewardAmount: 0, reason: eligibility.reason };
  }

  const referee = MockDb.getUserById(cleanUserId) as {
    _id: string;
    name?: string;
    email?: string;
    referredBy?: string;
    referralCode?: string;
    isDeleted?: boolean;
    isActive?: boolean;
  } | null;

  if (referee && (referee.isDeleted || referee.isActive === false)) {
    return {
      success: false,
      rewardAmount: 0,
      reason: 'Referred customer account is inactive or deleted.',
    };
  }

  const cleanRefereeEmail = referee?.email ? referee.email.toLowerCase().trim() : '';
  const allReferrals = MockDb.getAllReferrals();

  const matchesRefereeOrOrder = (r: {
    refereeId?: unknown;
    referredEmail?: unknown;
    orderId?: unknown;
  }): boolean => {
    if (r.refereeId && String(r.refereeId) === cleanUserId) return true;
    if (
      cleanRefereeEmail &&
      typeof r.referredEmail === 'string' &&
      r.referredEmail.toLowerCase().trim() === cleanRefereeEmail
    ) {
      return true;
    }
    if (r.orderId && String(r.orderId) === cleanOrderId) return true;
    return false;
  };

  const approvedMatches = allReferrals.filter(
    (r) =>
      (r.status === ReferralStatus.APPROVED || r.status === 'Completed') &&
      matchesRefereeOrOrder(r)
  );

  if (approvedMatches.length > 1) {
    console.warn(
      '[Referral Service] Manual review required (MockDb): multiple APPROVED referrals found',
      {
        orderId: cleanOrderId,
        refereeId: cleanUserId,
        referralIds: approvedMatches.map((r) => String(r._id)),
      }
    );
    return {
      success: false,
      rewardAmount: 0,
      manualReviewRequired: true,
      reason:
        'Multiple approved referrals detected for this referee or order; manual review required.',
    };
  }

  if (approvedMatches.length === 1) {
    const existingApproved = approvedMatches[0];
    const approvedRefId = String(existingApproved._id);
    const approvedReferrerId = existingApproved.referrerId
      ? String(existingApproved.referrerId)
      : undefined;
    const canonicalRefId = buildCanonicalReferralReferenceId(approvedRefId);
    const txs = approvedReferrerId ? MockDb.getWalletTransactions(approvedReferrerId) : [];
    const ledgerCredit = txs.find(
      (t) =>
        t.type === 'credit' &&
        t.referenceId === canonicalRefId &&
        (t.status === undefined || t.status === TransactionStatus.COMPLETED)
    );

    if (!ledgerCredit) {
      console.warn(
        '[Referral Service] Manual review required (MockDb): APPROVED referral missing canonical wallet credit',
        {
          referralId: approvedRefId,
          referrerId: approvedReferrerId,
          refereeId: cleanUserId,
          orderId: cleanOrderId,
          expectedReferenceId: canonicalRefId,
        }
      );
      return {
        success: false,
        rewardAmount: 0,
        referrerId: approvedReferrerId,
        manualReviewRequired: true,
        reason:
          'Historical APPROVED referral is missing canonical wallet ledger credit; manual review required.',
      };
    }

    if (existingApproved.orderId && String(existingApproved.orderId) === cleanOrderId) {
      const existingCoupon = MockDb.getAllCoupons().find(
        (c) =>
          c.isReferralReward === true &&
          c.assignedUserId &&
          String(c.assignedUserId) === cleanUserId
      );
      return {
        success: true,
        rewardAmount: existingApproved.rewardAmount || 200,
        referrerId: approvedReferrerId,
        couponCode: existingCoupon?.code,
        alreadyRewarded: true,
      };
    }

    if (!existingApproved.orderId) {
      return {
        success: false,
        rewardAmount: 0,
        referrerId: approvedReferrerId,
        alreadyRewarded: true,
        manualReviewRequired: true,
        reason:
          'Approved referral is already credited without a linked orderId; manual review required.',
      };
    }

    return {
      success: false,
      rewardAmount: 0,
      referrerId: approvedReferrerId,
      alreadyRewarded: true,
      reason: 'Referee has already earned a referral reward on a prior order.',
    };
  }

  const cancelledForOrder = allReferrals.find(
    (r) =>
      r.status === ReferralStatus.CANCELLED &&
      r.orderId &&
      String(r.orderId) === cleanOrderId
  );
  if (cancelledForOrder) {
    return {
      success: false,
      rewardAmount: 0,
      reason: 'Referral for this order has been cancelled.',
    };
  }

  const referredBy = referee?.referredBy ? String(referee.referredBy) : undefined;
  let targetRef: {
    _id: unknown;
    referrerId: unknown;
    refereeId?: unknown;
    orderId?: unknown;
    referredEmail?: unknown;
    referredName?: unknown;
    rewardAmount?: number;
    status: string;
    completedAt?: string;
    updatedAt?: string;
  } | null = null;

  if (referredBy) {
    if (referredBy === cleanUserId) {
      return {
        success: false,
        rewardAmount: 0,
        reason: 'Self-referral is not eligible for rewards.',
      };
    }
    const referrerUser = MockDb.getUserById(referredBy);
    if (referrerUser && (referrerUser.isDeleted || referrerUser.isActive === false)) {
      return {
        success: false,
        rewardAmount: 0,
        reason: 'Referrer account is inactive or unavailable.',
      };
    }
    const cancelledForPair = allReferrals.find(
      (r) =>
        r.status === ReferralStatus.CANCELLED &&
        String(r.referrerId) === referredBy &&
        ((r.refereeId && String(r.refereeId) === cleanUserId) ||
          (cleanRefereeEmail &&
            typeof r.referredEmail === 'string' &&
            r.referredEmail.toLowerCase().trim() === cleanRefereeEmail))
    );
    if (cancelledForPair) {
      return {
        success: false,
        rewardAmount: 0,
        reason: 'Referral for this referee was previously cancelled.',
      };
    }

    targetRef =
      allReferrals.find(
        (r) =>
          r.status === ReferralStatus.PENDING &&
          String(r.referrerId) === referredBy &&
          ((r.refereeId && String(r.refereeId) === cleanUserId) ||
            (cleanRefereeEmail &&
              typeof r.referredEmail === 'string' &&
              r.referredEmail.toLowerCase().trim() === cleanRefereeEmail))
      ) || null;

    if (!targetRef) {
      targetRef = MockDb.addReferral({
        referrerId: referredBy,
        refereeId: cleanUserId,
        referredEmail: cleanRefereeEmail || undefined,
        referredName: referee?.name || '',
        code: (referrerUser as { referralCode?: string } | null)?.referralCode || 'REF-REWARD',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
      });
    }
  } else {
    targetRef =
      allReferrals.find(
        (r) =>
          r.status === ReferralStatus.PENDING &&
          ((r.refereeId && String(r.refereeId) === cleanUserId) ||
            (cleanRefereeEmail &&
              typeof r.referredEmail === 'string' &&
              r.referredEmail.toLowerCase().trim() === cleanRefereeEmail))
      ) || null;

    if (!targetRef) {
      return {
        success: false,
        rewardAmount: 0,
        reason: 'No eligible pending referral found for this customer.',
      };
    }
    if (String(targetRef.referrerId) === cleanUserId) {
      return {
        success: false,
        rewardAmount: 0,
        reason: 'Self-referral is not eligible for rewards.',
      };
    }
    const referrerUser = MockDb.getUserById(String(targetRef.referrerId));
    if (referrerUser && (referrerUser.isDeleted || referrerUser.isActive === false)) {
      return {
        success: false,
        rewardAmount: 0,
        reason: 'Referrer account is inactive or unavailable.',
      };
    }
  }

  if (!targetRef) {
    return {
      success: false,
      rewardAmount: 0,
      reason: 'No eligible referral record found.',
    };
  }

  const targetReferrerId = String(targetRef.referrerId);
  const canonicalRefId = buildCanonicalReferralReferenceId(String(targetRef._id));
  const rewardAmount = targetRef.rewardAmount || 200;

  const alreadyCredited = MockDb.getWalletTransactions(targetReferrerId).some(
    (t) =>
      t.type === 'credit' &&
      t.referenceId === canonicalRefId &&
      (t.status === undefined || t.status === TransactionStatus.COMPLETED)
  );
  if (!alreadyCredited) {
    MockDb.adjustWallet(
      targetReferrerId,
      rewardAmount,
      'credit',
      `Referral Reward: ${referee?.name || cleanRefereeEmail || 'Friend'} completed 1st order!`,
      canonicalRefId
    );
  }

  const now = new Date().toISOString();
  targetRef.status = ReferralStatus.APPROVED;
  targetRef.orderId = cleanOrderId;
  targetRef.refereeId = cleanUserId;
  targetRef.completedAt = now;
  targetRef.updatedAt = now;

  let couponCode: string | undefined;
  const existingCoupon = MockDb.getAllCoupons().find(
    (c) =>
      c.isReferralReward === true &&
      c.assignedUserId &&
      String(c.assignedUserId) === cleanUserId
  );
  if (existingCoupon) {
    couponCode = existingCoupon.code;
  } else {
    couponCode = `FRIEND10-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    MockDb.addCoupon({
      code: couponCode,
      type: CouponType.PERCENTAGE,
      value: 10,
      minOrderAmount: 1000,
      maxDiscountAmount: 1000,
      usageLimit: 1,
      usedCount: 0,
      perUserLimit: 1,
      applicableCategories: [],
      applicableBrands: [],
      isFirstOrderOnly: false,
      isReferralReward: true,
      assignedUserId: Types.ObjectId.isValid(cleanUserId)
        ? new Types.ObjectId(cleanUserId)
        : cleanUserId,
      startsAt: new Date(),
      expiresAt: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
      isActive: true,
    });
  }

  return {
    success: true,
    rewardAmount,
    referrerId: targetReferrerId,
    couponCode,
  };
}

/**
 * Internal: Complete referral on referee's first delivered & paid order.
 * This should be called from trusted server-side logic (e.g., delivery completion or admin approval).
 */
export async function completeReferralInternal(
  referredUserId: string,
  orderId?: string,
  session?: mongoose.ClientSession
): Promise<CompleteReferralResult> {
  try {
    if (!referredUserId || typeof referredUserId !== 'string' || !referredUserId.trim()) {
      return {
        success: false,
        rewardAmount: 0,
        reason: 'Referred user identifier is required.',
      };
    }
    if (!orderId || typeof orderId !== 'string' || !orderId.trim()) {
      return {
        success: false,
        rewardAmount: 0,
        reason: 'A valid order identifier is required to award referral rewards.',
      };
    }

    const cleanUserId = referredUserId.trim();
    const cleanOrderId = orderId.trim();

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return {
          success: false,
          rewardAmount: 0,
          reason: 'Database connection unavailable.',
        };
      }
      return completeReferralMockDb(cleanUserId, cleanOrderId);
    }

    if (!Types.ObjectId.isValid(cleanUserId) || !Types.ObjectId.isValid(cleanOrderId)) {
      return {
        success: false,
        rewardAmount: 0,
        reason: 'Invalid user or order identifier format.',
      };
    }

    const runOnce = async (): Promise<CompleteReferralResult> =>
      executeWithOptionalTransaction(
        async (activeSession) => {
          const currentSession = session || activeSession;

          // 1. Validate order exists, belongs to referee, and is strictly DELIVERED + PAID
          const order = await Order.findById(cleanOrderId)
            .select('_id userId status paymentStatus orderNumber')
            .session(currentSession || null)
            .lean();
          if (!order) {
            return { success: false, rewardAmount: 0, reason: 'Order not found.' };
          }

          const orderEligibility = isOrderEligibleForReferralReward(order, cleanUserId);
          if (!orderEligibility.eligible) {
            return {
              success: false,
              rewardAmount: 0,
              reason: orderEligibility.reason,
            };
          }

          // 2. Serialize all concurrent referral claims for this referee inside the TX
          // by acquiring a document write lock on the referee's User record (without touching __v)
          // BEFORE reading APPROVED/PENDING Referral records.
          const referee = await User.findOneAndUpdate(
            {
              _id: cleanUserId,
              isDeleted: { $ne: true },
              isActive: { $ne: false },
            },
            {
              $inc: { referralLockVersion: 1 },
            },
            {
              new: true,
              session: currentSession || undefined,
            }
          )
            .select('_id email name referredBy isDeleted isActive')
            .lean();

          if (!referee || referee.isDeleted || referee.isActive === false) {
            return {
              success: false,
              rewardAmount: 0,
              reason: 'Referred customer account was not found or is inactive.',
            };
          }

          const cleanRefereeEmail = referee.email ? referee.email.toLowerCase().trim() : '';

          // 3. Enforce one successful referral reward per referee & fail closed on ambiguous APPROVED records
          const approvedMatches = await Referral.find({
            $or: [
              { refereeId: referee._id },
              ...(cleanRefereeEmail ? [{ referredEmail: cleanRefereeEmail }] : []),
              { orderId: order._id },
            ],
            status: ReferralStatus.APPROVED,
          })
            .session(currentSession || null)
            .lean();

          if (approvedMatches.length > 1) {
            console.warn(
              '[Referral Service] Manual review required: multiple APPROVED referrals found',
              {
                orderId: cleanOrderId,
                refereeId: referee._id.toString(),
                referralIds: approvedMatches.map((r) => String(r._id)),
              }
            );
            return {
              success: false,
              rewardAmount: 0,
              manualReviewRequired: true,
              reason:
                'Multiple approved referrals detected for this referee or order; manual review required.',
            };
          }

          if (approvedMatches.length === 1) {
            const existingApproved = approvedMatches[0];
            const approvedReferralId = existingApproved._id.toString();
            const approvedReferrerId = existingApproved.referrerId.toString();
            const canonicalRefId = buildCanonicalReferralReferenceId(approvedReferralId);

            const ledgerCredit = await WalletTransaction.findOne({
              userId: existingApproved.referrerId,
              referenceId: canonicalRefId,
              type: 'credit',
              status: TransactionStatus.COMPLETED,
            })
              .session(currentSession || null)
              .lean();

            if (!ledgerCredit) {
              console.warn(
                '[Referral Service] Manual review required: APPROVED referral missing canonical wallet credit',
                {
                  referralId: approvedReferralId,
                  referrerId: approvedReferrerId,
                  refereeId: referee._id.toString(),
                  orderId: cleanOrderId,
                  expectedReferenceId: canonicalRefId,
                }
              );
              return {
                success: false,
                rewardAmount: 0,
                referrerId: approvedReferrerId,
                manualReviewRequired: true,
                reason:
                  'Historical APPROVED referral is missing canonical wallet ledger credit; manual review required.',
              };
            }

            if (
              existingApproved.orderId &&
              existingApproved.orderId.toString() === order._id.toString()
            ) {
              const existingCoupons = await Coupon.find({
                assignedUserId: referee._id,
                isReferralReward: true,
              })
                .select('code')
                .limit(1)
                .session(currentSession || null)
                .lean();
              return {
                success: true,
                rewardAmount: existingApproved.rewardAmount || 200,
                referrerId: approvedReferrerId,
                couponCode: existingCoupons?.[0]?.code,
                alreadyRewarded: true,
              };
            }

            if (!existingApproved.orderId) {
              console.warn(
                '[Referral Service] Manual review required: APPROVED referral credited without orderId',
                {
                  referralId: approvedReferralId,
                  referrerId: approvedReferrerId,
                  refereeId: referee._id.toString(),
                  orderId: cleanOrderId,
                }
              );
              return {
                success: false,
                rewardAmount: 0,
                referrerId: approvedReferrerId,
                alreadyRewarded: true,
                manualReviewRequired: true,
                reason:
                  'Approved referral is already credited without a linked orderId; manual review required.',
              };
            }

            return {
              success: false,
              rewardAmount: 0,
              referrerId: approvedReferrerId,
              alreadyRewarded: true,
              reason: 'Referee has already earned a referral reward on a prior order.',
            };
          }

          // 4. Reject if this order already had a cancelled referral
          const cancelledOrderMatches = await Referral.find({
            orderId: order._id,
            status: ReferralStatus.CANCELLED,
          })
            .select('_id')
            .limit(1)
            .session(currentSession || null)
            .lean();
          if (cancelledOrderMatches.length > 0) {
            return {
              success: false,
              rewardAmount: 0,
              reason: 'Referral for this order has been cancelled.',
            };
          }

          // 5. Claim an eligible PENDING referral (or create for active non-self referredBy)
          let referralRecord: {
            _id: string | Types.ObjectId;
            referrerId: string | Types.ObjectId;
            rewardAmount?: number;
          } | null = null;
          let targetReferrerId = '';

          if (referee.referredBy) {
            const referredById = referee.referredBy.toString();
            if (referredById === referee._id.toString()) {
              return {
                success: false,
                rewardAmount: 0,
                reason: 'Self-referral is not eligible for rewards.',
              };
            }

            const referrerUser = await User.findById(referee.referredBy)
              .select('_id referralCode isDeleted isActive')
              .session(currentSession || null)
              .lean();
            if (!referrerUser || referrerUser.isDeleted || referrerUser.isActive === false) {
              return {
                success: false,
                rewardAmount: 0,
                reason: 'Referrer account is inactive or unavailable.',
              };
            }

            const cancelledPairMatches = await Referral.find({
              referrerId: referrerUser._id,
              $or: [
                { refereeId: referee._id },
                ...(cleanRefereeEmail ? [{ referredEmail: cleanRefereeEmail }] : []),
              ],
              status: ReferralStatus.CANCELLED,
            })
              .select('_id')
              .limit(1)
              .session(currentSession || null)
              .lean();
            if (cancelledPairMatches.length > 0) {
              return {
                success: false,
                rewardAmount: 0,
                reason: 'Referral for this referee was previously cancelled.',
              };
            }

            targetReferrerId = referrerUser._id.toString();

            referralRecord = await Referral.findOneAndUpdate(
              {
                referrerId: referrerUser._id,
                $or: [
                  { refereeId: referee._id },
                  ...(cleanRefereeEmail ? [{ referredEmail: cleanRefereeEmail }] : []),
                ],
                status: ReferralStatus.PENDING,
              },
              {
                $set: {
                  status: ReferralStatus.APPROVED,
                  completedAt: new Date(),
                  orderId: order._id,
                  refereeId: referee._id,
                },
              },
              { new: true, session: currentSession || undefined }
            );

            if (!referralRecord) {
              const createdRefs = await Referral.create(
                [
                  {
                    referrerId: referrerUser._id,
                    refereeId: referee._id,
                    referredEmail: cleanRefereeEmail || undefined,
                    referredName: referee.name || '',
                    code: referrerUser.referralCode || 'REF-REWARD',
                    rewardAmount: 200,
                    status: ReferralStatus.APPROVED,
                    completedAt: new Date(),
                    orderId: order._id,
                  },
                ],
                currentSession ? { session: currentSession } : {}
              );
              referralRecord = createdRefs[0];
            }
          } else {
            const pendingOrConditions: Record<string, unknown>[] = [{ refereeId: referee._id }];
            if (cleanRefereeEmail) {
              pendingOrConditions.push({ referredEmail: cleanRefereeEmail });
            }

            const pendingByEmail = await Referral.findOne({
              $or: pendingOrConditions,
              status: ReferralStatus.PENDING,
            })
              .sort({ createdAt: 1 })
              .session(currentSession || null)
              .lean();

            if (!pendingByEmail) {
              return {
                success: false,
                rewardAmount: 0,
                reason: 'No eligible pending referral found for this customer.',
              };
            }

            if (pendingByEmail.referrerId.toString() === referee._id.toString()) {
              return {
                success: false,
                rewardAmount: 0,
                reason: 'Self-referral is not eligible for rewards.',
              };
            }

            const referrerUser = await User.findById(pendingByEmail.referrerId)
              .select('_id isDeleted isActive')
              .session(currentSession || null)
              .lean();
            if (!referrerUser || referrerUser.isDeleted || referrerUser.isActive === false) {
              return {
                success: false,
                rewardAmount: 0,
                reason: 'Referrer account is inactive or unavailable.',
              };
            }

            targetReferrerId = referrerUser._id.toString();

            referralRecord = await Referral.findOneAndUpdate(
              {
                _id: pendingByEmail._id,
                status: ReferralStatus.PENDING,
              },
              {
                $set: {
                  status: ReferralStatus.APPROVED,
                  completedAt: new Date(),
                  orderId: order._id,
                  refereeId: referee._id,
                },
              },
              { new: true, session: currentSession || undefined }
            );

            if (!referralRecord) {
              throw new RetryableReferralRaceError(
                'Concurrent referral status transition detected.'
              );
            }
          }

          if (!referralRecord) {
            return {
              success: false,
              rewardAmount: 0,
              reason: 'Failed to resolve referral record.',
            };
          }

          // 6. Credit referrer atomically inside transaction using canonical REF-${referral._id}
          const rewardAmount = referralRecord.rewardAmount || 200;
          const canonicalReferenceId = buildCanonicalReferralReferenceId(
            String(referralRecord._id)
          );

          const creditRes = await addCreditInternal(
            targetReferrerId,
            rewardAmount,
            `Referral Reward: ${referee.name || cleanRefereeEmail || 'Friend'} completed 1st order!`,
            canonicalReferenceId,
            TransactionStatus.COMPLETED,
            currentSession
          );
          if (!creditRes.success) {
            throw new Error(creditRes.error || 'Failed to credit referrer wallet.');
          }

          // 7. Issue at most ONE CSPRNG 10% reward coupon strictly bound to the referee account
          const existingCoupons = await Coupon.find({
            assignedUserId: referee._id,
            isReferralReward: true,
          })
            .select('code')
            .limit(1)
            .session(currentSession || null)
            .lean();

          let couponCode = existingCoupons?.[0]?.code;
          if (!couponCode) {
            for (let attempt = 0; attempt < 5; attempt++) {
              const candidateCode = `FRIEND10-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
              try {
                await Coupon.create(
                  [
                    {
                      code: candidateCode,
                      type: CouponType.PERCENTAGE,
                      value: 10,
                      minOrderAmount: 1000,
                      maxDiscountAmount: 1000,
                      usageLimit: 1,
                      usedCount: 0,
                      perUserLimit: 1,
                      isFirstOrderOnly: false,
                      isReferralReward: true,
                      assignedUserId: referee._id,
                      startsAt: new Date(),
                      expiresAt: new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
                      isActive: true,
                    },
                  ],
                  currentSession ? { session: currentSession } : {}
                );
                couponCode = candidateCode;
                break;
              } catch (couponErr) {
                if (!isDuplicateKeyError(couponErr) || attempt === 4) {
                  throw couponErr;
                }
              }
            }
          }

          return {
            success: true,
            rewardAmount,
            referrerId: targetReferrerId,
            couponCode,
          };
        },
        {
          existingSession: session,
          allowStandaloneFallback: process.env.NODE_ENV !== 'production',
          maxRetries: 6,
        }
      );

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await runOnce();
      } catch (err) {
        if (
          !session &&
          attempt < 2 &&
          (err instanceof RetryableReferralRaceError || isDuplicateKeyError(err))
        ) {
          await new Promise<void>((resolve) => setTimeout(resolve, 15 * (attempt + 1)));
          continue;
        }
        throw err;
      }
    }
    return {
      success: false,
      rewardAmount: 0,
      reason: 'Concurrent referral update conflict; please retry.',
    };
  } catch (error) {
    if (session) {
      throw error;
    }
    console.error('[Referral Service] completeReferralInternal error:', error);
    return {
      success: false,
      rewardAmount: 0,
      reason: 'Internal referral completion error.',
    };
  }
}

/**
 * Internal: Cancel referral - if order is cancelled/returned/refunded.
 * Follows "Financial-First, Status-Last" pattern for resilience in standalone MongoDB.
 */
export async function cancelReferralInternal(
  referredOrderId: string,
  session?: mongoose.ClientSession,
  actorId?: string
): Promise<{ success: boolean; alreadyCancelled?: boolean }> {
  try {
    if (!referredOrderId || typeof referredOrderId !== 'string' || !referredOrderId.trim()) {
      return { success: false };
    }

    const cleanId = referredOrderId.trim();
    const actorInfo = actorId ? ` (Actor: ${actorId})` : '';
    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return { success: false };
      }
      const mockOrder = MockDb.getOrderById(cleanId);
      if (!mockOrder) {
        return { success: false };
      }
      return { success: true };
    }

    return await executeWithOptionalTransaction(async (activeSession) => {
      const currentSession = session || activeSession;

      let orderDoc = null;
      if (Types.ObjectId.isValid(cleanId)) {
        orderDoc = await Order.findById(cleanId).session(currentSession || null).lean();
      }
      if (!orderDoc) {
        orderDoc = await Order.findOne({ orderNumber: cleanId.toUpperCase() }).session(currentSession || null).lean();
      }

      if (!orderDoc) {
        return { success: false };
      }

      // 1. Find the referral record first (without updating it yet)
      const referral = await Referral.findOne({ 
        orderId: (orderDoc as { _id: Types.ObjectId })._id 
      }).session(currentSession || null);

      if (!referral) {
        return { success: false };
      }

      // If already cancelled, return success (Idempotency)
      if (referral.status === ReferralStatus.CANCELLED) {
        return { success: true, alreadyCancelled: true };
      }

      const wasApproved = referral.status === ReferralStatus.APPROVED;
      const refCancelReferenceId = `REF-CANCEL-${referral._id.toString()}`;

      // 2. Perform clawback FIRST (Financial-First)
      // This ensures that if the wallet write succeeds but the status flip fails,
      // a subsequent retry will detect the existing wallet transaction and proceed to flip the status.
      if (wasApproved) {
        const referrerUser = await User.findById(referral.referrerId)
          .select('walletBalance')
          .session(currentSession || null)
          .lean();
        
        const currentBal = referrerUser?.walletBalance || 0;
        const targetReward = referral.rewardAmount || 200;
        const actualDeduction = Math.min(currentBal, targetReward);
        const uncollectedDeficit = targetReward - actualDeduction;

        if (actualDeduction > 0) {
          // addCreditInternal handles its own idempotency check via referenceId
          const creditRes = await addCreditInternal(
            referral.referrerId.toString(),
            -actualDeduction,
            `Referral Cancelled: Clawback PKR ${actualDeduction} for order ${cleanId}${actorInfo}${uncollectedDeficit > 0 ? ` (Uncollected spent reward deficit: PKR ${uncollectedDeficit})` : ''}`,
            refCancelReferenceId,
            TransactionStatus.COMPLETED,
            currentSession
          );
          if (!creditRes.success) {
            throw new Error(`Referral clawback failed: ${creditRes.error}`);
          }
        } else if (uncollectedDeficit > 0) {
          // Record audit ledger entry documenting uncollected spent reward deficit if not already done
          const existingAudit = await WalletTransaction.findOne({
            userId: referral.referrerId,
            referenceId: refCancelReferenceId,
            type: 'debit'
          }).session(currentSession || null);

          if (!existingAudit) {
            try {
              await WalletTransaction.create(
                [
                  {
                    userId: referral.referrerId,
                    amount: 0,
                    type: 'debit',
                    description: `Referral Cancelled for order ${cleanId}${actorInfo}: PKR ${uncollectedDeficit} uncollected deficit (reward already spent)`,
                    referenceId: refCancelReferenceId,
                    balanceAfter: currentBal,
                    status: TransactionStatus.COMPLETED,
                  },
                ],
                currentSession ? { session: currentSession } : {}
              );
            } catch (auditErr) {
              console.warn('[Referral Audit] Failed to record zero-amount uncollected deficit ledger entry:', auditErr);
            }
          }
        }
      }

      // 3. Cancel pending transaction if it exists (Idempotent)
      await WalletTransaction.findOneAndUpdate(
        { referenceId: referral._id.toString(), status: TransactionStatus.PENDING },
        { status: TransactionStatus.CANCELLED },
        { session: currentSession || undefined }
      );

      // 4. Finally, transition referral status to CANCELLED (Status-Last)
      referral.status = ReferralStatus.CANCELLED;
      await referral.save({ session: currentSession || undefined });

      return { success: true };
    }, { existingSession: session, allowStandaloneFallback: process.env.NODE_ENV !== 'production' });
  } catch (error) {
    if (session) {
      throw error;
    }
    console.error('[Referral Service] cancelReferralInternal error:', error);
    return { success: false };
  }
}
