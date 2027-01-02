/**
 * @file scripts/referral-reward-engine-test.ts
 * @description Focused offline regression suite for Step 1 Referral Reward Engine:
 * - DELIVERED + PAID + referee ownership gating
 * - Single reward per eligible referee (across orders & referrers)
 * - Canonical wallet ledger referenceId `REF-${referral._id}`
 * - Missing-ledger historical APPROVED fail-closed manual review (no auto-credit)
 * - Concurrent & repeated completion idempotency & transaction rollback
 * - approveReferral() & completeReferral() RBAC + authoritative delegation
 * - MockDb parity
 *
 * Strictly offline (no real MongoDB network calls, no package/migration changes).
 */

import Module from 'node:module';
import mongoose, { Types } from 'mongoose';
import {
  UserRole,
  OrderStatus,
  PaymentStatus,
  ReferralStatus,
  TransactionStatus,
  CouponType,
} from '../types';

delete process.env.MONGODB_URI;
delete process.env.MONGODB_DB_NAME;
(process.env as Record<string, string | undefined>).NODE_ENV = 'test';
process.env.ALLOW_OFFLINE_MOCK_AUTH = 'true';

interface MockSessionUser {
  id: string;
  role: UserRole;
  email?: string;
}

let activeSessionUser: { user: MockSessionUser } | null = null;

const moduleRuntime = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalLoad = moduleRuntime._load;

moduleRuntime._load = function patchedLoad(
  request: string,
  parent: unknown,
  isMain: boolean
): unknown {
  if (request === 'next-auth' || request === 'next-auth/next') {
    const actual = originalLoad.call(this, request, parent, isMain) as Record<string, unknown>;
    return {
      ...actual,
      getServerSession: async () => activeSessionUser,
    };
  }
  if (request === 'next/cache') {
    const actual = originalLoad.call(this, request, parent, isMain) as Record<string, unknown>;
    return {
      ...actual,
      revalidatePath: () => undefined,
      revalidateTag: () => undefined,
    };
  }
  if (request === 'server-only') {
    return {};
  }
  return originalLoad.call(this, request, parent, isMain);
};

mongoose.connect = (async () => {
  throw new Error('Blocked real mongoose.connect in offline referral-reward-engine-test');
}) as typeof mongoose.connect;

interface SyntheticUserRec {
  _id: Types.ObjectId;
  name: string;
  email: string;
  role: UserRole;
  isActive: boolean;
  isDeleted: boolean;
  walletBalance: number;
  phone?: string;
  isEmailVerified?: boolean;
  addresses?: Array<{ phone?: string }>;
  referralCode?: string;
  referredBy?: Types.ObjectId | null;
  referralLockVersion?: number;
  __v?: number;
}

interface SyntheticOrderRec {
  _id: Types.ObjectId;
  orderNumber: string;
  userId: Types.ObjectId | null;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  totalAmount: number;
  shippingAddress?: { phone?: string };
}

interface SyntheticReferralRec {
  _id: Types.ObjectId;
  referrerId: Types.ObjectId;
  refereeId: Types.ObjectId | null;
  orderId: Types.ObjectId | null;
  referredEmail: string | null;
  referredName?: string;
  code: string;
  rewardAmount: number;
  status: ReferralStatus;
  completedAt: Date | null;
}

interface SyntheticWalletTxRec {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  amount: number;
  type: 'credit' | 'debit';
  description: string;
  referenceId?: string;
  balanceAfter: number;
  status: TransactionStatus;
}

interface SyntheticCouponRec {
  _id: Types.ObjectId;
  code: string;
  type: CouponType;
  value: number;
  isReferralReward: boolean;
  assignedUserId: Types.ObjectId | null;
  isActive?: boolean;
}

interface StoreSnapshot {
  users: Map<string, SyntheticUserRec>;
  orders: Map<string, SyntheticOrderRec>;
  referrals: SyntheticReferralRec[];
  walletTxs: SyntheticWalletTxRec[];
  coupons: SyntheticCouponRec[];
}

function makeChain<T>(val: T) {
  const obj = {
    select: () => obj,
    sort: () => obj,
    limit: () => obj,
    populate: () => obj,
    session: () => obj,
    lean: async () => val,
    then: <R1 = T, R2 = never>(
      onFulfilled?: ((v: T) => R1 | PromiseLike<R1>) | null,
      onRejected?: ((e: unknown) => R2 | PromiseLike<R2>) | null
    ) => Promise.resolve(val).then(onFulfilled, onRejected),
  };
  return obj;
}

function makeDuplicateKeyError(message: string, keyPattern: Record<string, number>): Error {
  const err = new Error(`E11000 duplicate key error: ${message}`) as Error & {
    code: number;
    keyPattern: Record<string, number>;
  };
  err.code = 11000;
  err.keyPattern = keyPattern;
  return err;
}

function matchesCondition(doc: Record<string, unknown>, cond: Record<string, unknown>): boolean {
  for (const [k, expected] of Object.entries(cond)) {
    if (k === '$or' && Array.isArray(expected)) {
      const anyMatch = expected.some((sub) =>
        matchesCondition(doc, sub as Record<string, unknown>)
      );
      if (!anyMatch) return false;
      continue;
    }
    const actual = doc[k];
    if (expected && typeof expected === 'object' && !Array.isArray(expected) && !(expected instanceof Types.ObjectId)) {
      const opObj = expected as Record<string, unknown>;
      if ('$in' in opObj && Array.isArray(opObj.$in)) {
        if (!opObj.$in.some((item) => String(item) === String(actual))) return false;
        continue;
      }
      if ('$ne' in opObj) {
        if (String(actual) === String(opObj.$ne)) return false;
        continue;
      }
      if ('$gte' in opObj) {
        if (typeof actual !== 'number' || actual < Number(opObj.$gte)) return false;
        continue;
      }
      if ('$exists' in opObj) {
        const exists = actual !== undefined;
        if (Boolean(opObj.$exists) !== exists) return false;
        continue;
      }
    }
    if (actual === undefined || actual === null) {
      if (expected !== null && expected !== undefined) return false;
    } else if (String(actual) !== String(expected)) {
      return false;
    }
  }
  return true;
}

let passed = 0;
let failed = 0;

function assert(condition: boolean, label: string, details?: string): void {
  if (condition) {
    passed++;
    console.log(`PASS: ${label}`);
  } else {
    failed++;
    console.error(`FAIL: ${label}${details ? ` — ${details}` : ''}`);
  }
}

async function run(): Promise<void> {
  const { User } = await import('../models/User');
  const { Order } = await import('../models/Order');
  const { Referral } = await import('../models/Referral');
  const { WalletTransaction } = await import('../models/WalletTransaction');
  const { Coupon } = await import('../models/Coupon');
  const { resetTransactionTopologyCache } = await import('../lib/services/wallet.service');
  const { completeReferralInternal, cancelReferralInternal } = await import(
    '../lib/services/referral.service'
  );
  const { approveReferral, completeReferral, cancelReferral } = await import(
    '../actions/referral.actions'
  );
  const { registerUser } = await import('../actions/auth.actions');
  const { MockDb } = await import('../lib/db/mock-store');

  // Stateful in-memory DB backing Mongoose models
  let users = new Map<string, SyntheticUserRec>();
  let orders = new Map<string, SyntheticOrderRec>();
  let referrals: SyntheticReferralRec[] = [];
  let walletTxs: SyntheticWalletTxRec[] = [];
  let coupons: SyntheticCouponRec[] = [];
  const snapshotStack: StoreSnapshot[] = [];
  let forceWalletTxCreateFailure = false;
  let restoreSnapshotOnAbort = false;
  let delayBeforeWalletCreditMs = 0;

  const cloneSnapshot = (): StoreSnapshot => ({
    users: new Map(
      Array.from(users.entries()).map(([k, v]) => [k, { ...v }])
    ),
    orders: new Map(
      Array.from(orders.entries()).map(([k, v]) => [k, { ...v }])
    ),
    referrals: referrals.map((r) => ({ ...r })),
    walletTxs: walletTxs.map((t) => ({ ...t })),
    coupons: coupons.map((c) => ({ ...c })),
  });

  const restoreSnapshot = (snap: StoreSnapshot): void => {
    users = snap.users;
    orders = snap.orders;
    referrals = snap.referrals;
    walletTxs = snap.walletTxs;
    coupons = snap.coupons;
  };

  const resetDb = (): void => {
    users = new Map();
    orders = new Map();
    referrals = [];
    walletTxs = [];
    coupons = [];
    snapshotStack.length = 0;
    forceWalletTxCreateFailure = false;
    restoreSnapshotOnAbort = false;
    delayBeforeWalletCreditMs = 0;
  };

  // Wire readyState = 1 + replica set topology
  Object.defineProperty(mongoose.connection, 'readyState', {
    configurable: true,
    get: () => 1,
  });
  Object.defineProperty(mongoose.connection, 'getClient', {
    configurable: true,
    value: () => ({
      topology: {
        description: {
          type: 'ReplicaSetWithPrimary',
          logicalSessionTimeoutMinutes: 30,
        },
      },
    }),
  });
  mongoose.startSession = (async () => {
    let mySnap: StoreSnapshot | null = null;
    return {
      inTransaction: () => true,
      startTransaction: () => {
        mySnap = cloneSnapshot();
        snapshotStack.push(mySnap);
      },
      commitTransaction: async () => {
        mySnap = null;
      },
      abortTransaction: async () => {
        if (mySnap && (forceWalletTxCreateFailure || restoreSnapshotOnAbort)) {
          restoreSnapshot(mySnap);
        }
        mySnap = null;
      },
      endSession: async () => undefined,
    };
  }) as unknown as typeof mongoose.startSession;

  const UserModel = User as unknown as Record<string, unknown>;
  UserModel.findById = (id: string) => {
    const found = users.get(String(id)) || null;
    return makeChain(found ? { ...found } : null);
  };
  UserModel.findOne = (filter: Record<string, unknown>) => {
    const found = Array.from(users.values()).find((u) =>
      matchesCondition(u as unknown as Record<string, unknown>, filter)
    );
    return makeChain(found ? { ...found } : null);
  };
  UserModel.findOneAndUpdate = (
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { returnDocument?: 'before' | 'after' }
  ) => {
    const id = String(filter._id || '');
    const target = users.get(id);
    if (!target || !matchesCondition(target as unknown as Record<string, unknown>, filter)) {
      return makeChain(null);
    }
    const before = { ...target };
    const inc = (update.$inc as Record<string, number> | undefined) || {};
    target.walletBalance += inc.walletBalance || 0;
    if (typeof inc.referralLockVersion === 'number') {
      target.referralLockVersion = (target.referralLockVersion || 0) + inc.referralLockVersion;
    }
    if (typeof inc.__v === 'number') {
      target.__v = (target.__v || 0) + inc.__v;
    }
    return makeChain(options?.returnDocument === 'before' ? before : { ...target });
  };
  UserModel.create = async (doc: Partial<SyntheticUserRec>) => {
    const email = typeof doc.email === 'string' ? doc.email.toLowerCase().trim() : '';
    const dupEmail = Array.from(users.values()).some((u) => u.email.toLowerCase().trim() === email);
    if (dupEmail) {
      throw makeDuplicateKeyError('users index: email_1', { email: 1 });
    }
    if (doc.referralCode) {
      const dupCode = Array.from(users.values()).some((u) => u.referralCode === doc.referralCode);
      if (dupCode) {
        throw makeDuplicateKeyError('users index: referralCode_1', { referralCode: 1 });
      }
    }
    const created: SyntheticUserRec = {
      _id: doc._id instanceof Types.ObjectId ? doc._id : new Types.ObjectId(),
      name: doc.name || '',
      email,
      phone: doc.phone,
      role: doc.role || UserRole.CUSTOMER,
      isActive: doc.isActive !== false,
      isDeleted: Boolean(doc.isDeleted),
      isEmailVerified: Boolean(doc.isEmailVerified),
      walletBalance: doc.walletBalance ?? 0,
      referralCode: doc.referralCode,
      referredBy: doc.referredBy ?? null,
      addresses: doc.addresses || [],
    };
    users.set(created._id.toString(), created);
    return { ...created };
  };

  const OrderModel = Order as unknown as Record<string, unknown>;
  OrderModel.findById = (id: string) => {
    const found = orders.get(String(id)) || null;
    return makeChain(found ? { ...found } : null);
  };
  OrderModel.findOne = (filter: Record<string, unknown>) => {
    const found = Array.from(orders.values()).find((o) =>
      matchesCondition(o as unknown as Record<string, unknown>, filter)
    );
    return makeChain(found ? { ...found } : null);
  };
  OrderModel.find = (filter: Record<string, unknown> = {}) => {
    const matched = Array.from(orders.values())
      .filter((o) => matchesCondition(o as unknown as Record<string, unknown>, filter))
      .map((o) => ({ ...o }));
    return makeChain(matched);
  };

  const ReferralModel = Referral as unknown as Record<string, unknown>;
  ReferralModel.find = (filter: Record<string, unknown> = {}) => {
    const matched = referrals
      .filter((r) => matchesCondition(r as unknown as Record<string, unknown>, filter))
      .map((r) => ({ ...r }));
    return makeChain(matched);
  };
  ReferralModel.findOne = (filter: Record<string, unknown> = {}) => {
    const idx = referrals.findIndex((r) =>
      matchesCondition(r as unknown as Record<string, unknown>, filter)
    );
    if (idx === -1) return makeChain(null);
    const doc = {
      ...referrals[idx],
      save: async function (this: SyntheticReferralRec) {
        const currentIdx = referrals.findIndex((r) => String(r._id) === String(this._id));
        if (currentIdx !== -1) {
          const { save: _ignore, ...persisted } = this as SyntheticReferralRec & {
            save?: unknown;
          };
          void _ignore;
          referrals[currentIdx] = { ...persisted };
        }
        return this;
      },
    };
    return makeChain(doc);
  };
  const assertStageBReferralPartialUniques = (
    candidate: {
      _id?: unknown;
      status?: unknown;
      refereeId?: unknown;
      referredEmail?: unknown;
      orderId?: unknown;
    }
  ): void => {
    if (candidate.status !== ReferralStatus.APPROVED) return;
    if (candidate.refereeId && candidate.refereeId instanceof Types.ObjectId) {
      const dupApprovedReferee = referrals.some(
        (r) =>
          String(r._id) !== String(candidate._id ?? '') &&
          r.status === ReferralStatus.APPROVED &&
          r.refereeId &&
          String(r.refereeId) === String(candidate.refereeId)
      );
      if (dupApprovedReferee) {
        throw makeDuplicateKeyError('referrals index: refereeId_approved_unique', {
          refereeId: 1,
        });
      }
    }
    if (typeof candidate.referredEmail === 'string') {
      const dupApprovedEmail = referrals.some(
        (r) =>
          String(r._id) !== String(candidate._id ?? '') &&
          r.status === ReferralStatus.APPROVED &&
          typeof r.referredEmail === 'string' &&
          r.referredEmail === candidate.referredEmail
      );
      if (dupApprovedEmail) {
        throw makeDuplicateKeyError('referrals index: referredEmail_approved_unique', {
          referredEmail: 1,
        });
      }
    }
    if (candidate.orderId && candidate.orderId instanceof Types.ObjectId) {
      const dupApprovedOrder = referrals.some(
        (r) =>
          String(r._id) !== String(candidate._id ?? '') &&
          r.status === ReferralStatus.APPROVED &&
          r.orderId &&
          String(r.orderId) === String(candidate.orderId)
      );
      if (dupApprovedOrder) {
        throw makeDuplicateKeyError('referrals index: orderId_approved_unique', {
          orderId: 1,
        });
      }
    }
  };

  ReferralModel.findOneAndUpdate = (
    filter: Record<string, unknown>,
    update: Record<string, unknown>
  ) => {
    const idx = referrals.findIndex((r) =>
      matchesCondition(r as unknown as Record<string, unknown>, filter)
    );
    if (idx === -1) return makeChain(null);
    const setObj = (update.$set as Record<string, unknown> | undefined) || {};
    const merged = { ...referrals[idx], ...setObj };
    assertStageBReferralPartialUniques(merged);
    referrals[idx] = merged;
    return makeChain({ ...referrals[idx] });
  };
  ReferralModel.create = async (
    docs: Array<Partial<SyntheticReferralRec>> | Partial<SyntheticReferralRec>
  ) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const created: SyntheticReferralRec[] = [];
    for (const d of arr) {
      const dupReferee =
        d.refereeId &&
        referrals.some(
          (r) =>
            String(r.referrerId) === String(d.referrerId) &&
            r.refereeId &&
            String(r.refereeId) === String(d.refereeId)
        );
      if (dupReferee) {
        throw makeDuplicateKeyError('referrals index: referrerId_1_refereeId_1', {
          referrerId: 1,
          refereeId: 1,
        });
      }
      const dupEmail =
        typeof d.referredEmail === 'string' &&
        d.referredEmail.length > 0 &&
        referrals.some(
          (r) =>
            String(r.referrerId) === String(d.referrerId) &&
            r.referredEmail === d.referredEmail
        );
      if (dupEmail) {
        throw makeDuplicateKeyError('referrals index: referrerId_1_referredEmail_1', {
          referrerId: 1,
          referredEmail: 1,
        });
      }
      const rec: SyntheticReferralRec = {
        _id: new Types.ObjectId(),
        referrerId: d.referrerId as Types.ObjectId,
        refereeId: (d.refereeId as Types.ObjectId) || null,
        orderId: (d.orderId as Types.ObjectId) || null,
        referredEmail: d.referredEmail ?? null,
        referredName: d.referredName || '',
        code: d.code || 'REF',
        rewardAmount: d.rewardAmount ?? 200,
        status: d.status || ReferralStatus.PENDING,
        completedAt: d.completedAt ?? null,
      };
      assertStageBReferralPartialUniques(rec);
      referrals.push(rec);
      created.push({ ...rec });
    }
    return Array.isArray(docs) ? created : created[0];
  };

  const WalletTxModel = WalletTransaction as unknown as Record<string, unknown>;
  WalletTxModel.findOne = (filter: Record<string, unknown> = {}) => {
    const found = walletTxs.find((t) =>
      matchesCondition(t as unknown as Record<string, unknown>, filter)
    );
    return makeChain(found ? { ...found } : null);
  };
  WalletTxModel.create = async (
    docs: Array<Partial<SyntheticWalletTxRec>> | Partial<SyntheticWalletTxRec>
  ) => {
    if (delayBeforeWalletCreditMs > 0) {
      await new Promise((r) => setTimeout(r, delayBeforeWalletCreditMs));
    }
    if (forceWalletTxCreateFailure) {
      throw new Error('Simulated WalletTransaction ledger write error');
    }
    const arr = Array.isArray(docs) ? docs : [docs];
    const created: SyntheticWalletTxRec[] = [];
    for (const d of arr) {
      if (
        typeof d.referenceId === 'string' &&
        walletTxs.some(
          (t) =>
            String(t.userId) === String(d.userId) &&
            t.referenceId === d.referenceId &&
            t.type === d.type
        )
      ) {
        throw makeDuplicateKeyError(
          'wallet_transactions index: userId_1_referenceId_1_type_1',
          { userId: 1, referenceId: 1, type: 1 }
        );
      }
      const tx: SyntheticWalletTxRec = {
        _id: new Types.ObjectId(),
        userId: d.userId as Types.ObjectId,
        amount: Number(d.amount || 0),
        type: (d.type as 'credit' | 'debit') || 'credit',
        description: d.description || '',
        referenceId: d.referenceId,
        balanceAfter: Number(d.balanceAfter || 0),
        status: d.status || TransactionStatus.COMPLETED,
      };
      walletTxs.push(tx);
      created.push({ ...tx });
    }
    return Array.isArray(docs) ? created : created[0];
  };
  WalletTxModel.findOneAndUpdate = (
    filter: Record<string, unknown>,
    update: Record<string, unknown>
  ) => {
    const idx = walletTxs.findIndex((t) =>
      matchesCondition(t as unknown as Record<string, unknown>, filter)
    );
    if (idx === -1) return makeChain(null);
    const patch = (update.$set as Record<string, unknown> | undefined) || update;
    walletTxs[idx] = { ...walletTxs[idx], ...patch };
    return makeChain({ ...walletTxs[idx] });
  };

  const CouponModel = Coupon as unknown as Record<string, unknown>;
  CouponModel.find = (filter: Record<string, unknown> = {}) => {
    const matched = coupons
      .filter((c) => matchesCondition(c as unknown as Record<string, unknown>, filter))
      .map((c) => ({ ...c }));
    return makeChain(matched);
  };
  const defaultCouponCreateImpl = async (
    docs: Array<Partial<SyntheticCouponRec>> | Partial<SyntheticCouponRec>
  ) => {
    const arr = Array.isArray(docs) ? docs : [docs];
    const created: SyntheticCouponRec[] = [];
    for (const d of arr) {
      if (coupons.some((c) => c.code === d.code)) {
        throw makeDuplicateKeyError('coupons index: code_1', { code: 1 });
      }
      if (
        d.isReferralReward === true &&
        d.assignedUserId instanceof Types.ObjectId &&
        coupons.some(
          (c) =>
            c.isReferralReward === true &&
            c.assignedUserId &&
            String(c.assignedUserId) === String(d.assignedUserId)
        )
      ) {
        throw makeDuplicateKeyError('coupons index: assignedUserId_referral_reward_unique', {
          assignedUserId: 1,
          isReferralReward: 1,
        });
      }
      const rec: SyntheticCouponRec = {
        _id: new Types.ObjectId(),
        code: String(d.code),
        type: d.type || CouponType.PERCENTAGE,
        value: Number(d.value ?? 10),
        isReferralReward: Boolean(d.isReferralReward),
        assignedUserId: (d.assignedUserId as Types.ObjectId) || null,
        isActive: d.isActive !== undefined ? Boolean(d.isActive) : true,
      };
      coupons.push(rec);
      created.push({ ...rec });
    }
    return Array.isArray(docs) ? created : created[0];
  };
  CouponModel.create = defaultCouponCreateImpl;
  CouponModel.updateMany = (
    filter: Record<string, unknown>,
    update: Record<string, unknown>
  ) => {
    const setObj = (update.$set as Record<string, unknown> | undefined) || {};
    let modifiedCount = 0;
    for (let i = 0; i < coupons.length; i++) {
      if (matchesCondition(coupons[i] as unknown as Record<string, unknown>, filter)) {
        coupons[i] = { ...coupons[i], ...setObj };
        modifiedCount++;
      }
    }
    return makeChain({ acknowledged: true, matchedCount: modifiedCount, modifiedCount });
  };

  resetTransactionTopologyCache();

  // Helper to seed standard users
  const seedPair = () => {
    const referrerId = new Types.ObjectId();
    const refereeId = new Types.ObjectId();
    const otherUserId = new Types.ObjectId();
    const adminId = new Types.ObjectId();

    users.set(referrerId.toString(), {
      _id: referrerId,
      name: 'Referrer Khan',
      email: 'referrer@oxshoes.pk',
      phone: '+923001111111',
      role: UserRole.CUSTOMER,
      isActive: true,
      isDeleted: false,
      isEmailVerified: true,
      walletBalance: 0,
      referralCode: 'KHAN200',
    });
    users.set(refereeId.toString(), {
      _id: refereeId,
      name: 'Referee Ali',
      email: 'referee@oxshoes.pk',
      phone: '+923002222222',
      role: UserRole.CUSTOMER,
      isActive: true,
      isDeleted: false,
      isEmailVerified: true,
      walletBalance: 0,
      referredBy: referrerId,
    });
    users.set(otherUserId.toString(), {
      _id: otherUserId,
      name: 'Other Buyer',
      email: 'other@oxshoes.pk',
      role: UserRole.CUSTOMER,
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
    });
    users.set(adminId.toString(), {
      _id: adminId,
      name: 'Super Admin',
      email: 'superadmin@oxshoes.pk',
      role: UserRole.SUPER_ADMIN,
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
    });
    MockDb.addUser({
      _id: refereeId.toString(),
      name: 'Referee Ali',
      email: 'referee@oxshoes.pk',
      role: UserRole.CUSTOMER,
      isActive: true,
      isDeleted: false,
    });
    MockDb.addUser({
      _id: adminId.toString(),
      name: 'Super Admin',
      email: 'superadmin@oxshoes.pk',
      role: UserRole.SUPER_ADMIN,
      isActive: true,
      isDeleted: false,
    });
    return { referrerId, refereeId, otherUserId, adminId };
  };

  // =========================================================================
  // TEST 1: Order validation gates (missing, wrong owner, guest, non-DELIVERED, non-PAID)
  // =========================================================================
  {
    resetDb();
    const { referrerId, refereeId, otherUserId } = seedPair();
    const refDoc: SyntheticReferralRec = {
      _id: new Types.ObjectId(),
      referrerId,
      refereeId,
      orderId: null,
      referredEmail: 'referee@oxshoes.pk',
      code: 'KHAN200',
      rewardAmount: 200,
      status: ReferralStatus.PENDING,
      completedAt: null,
    };
    referrals.push(refDoc);

    const processingOrder = new Types.ObjectId();
    const deliveredUnpaidOrder = new Types.ObjectId();
    const cancelledPaidOrder = new Types.ObjectId();
    const deliveredOtherUserOrder = new Types.ObjectId();
    const deliveredGuestOrder = new Types.ObjectId();

    orders.set(processingOrder.toString(), {
      _id: processingOrder,
      orderNumber: 'OX-T1-1',
      userId: refereeId,
      status: OrderStatus.PROCESSING,
      paymentStatus: PaymentStatus.PENDING,
      totalAmount: 4500,
    });
    orders.set(deliveredUnpaidOrder.toString(), {
      _id: deliveredUnpaidOrder,
      orderNumber: 'OX-T1-2',
      userId: refereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PENDING,
      totalAmount: 4500,
    });
    orders.set(cancelledPaidOrder.toString(), {
      _id: cancelledPaidOrder,
      orderNumber: 'OX-T1-3',
      userId: refereeId,
      status: OrderStatus.CANCELLED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 4500,
    });
    orders.set(deliveredOtherUserOrder.toString(), {
      _id: deliveredOtherUserOrder,
      orderNumber: 'OX-T1-4',
      userId: otherUserId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 4500,
    });
    orders.set(deliveredGuestOrder.toString(), {
      _id: deliveredGuestOrder,
      orderNumber: 'OX-T1-5',
      userId: null,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 4500,
    });

    const rNoOrder = await completeReferralInternal(refereeId.toString());
    const rMissing = await completeReferralInternal(refereeId.toString(), new Types.ObjectId().toString());
    const rProc = await completeReferralInternal(refereeId.toString(), processingOrder.toString());
    const rUnpaid = await completeReferralInternal(refereeId.toString(), deliveredUnpaidOrder.toString());
    const rCancel = await completeReferralInternal(refereeId.toString(), cancelledPaidOrder.toString());
    const rWrongUser = await completeReferralInternal(refereeId.toString(), deliveredOtherUserOrder.toString());
    const rGuest = await completeReferralInternal(refereeId.toString(), deliveredGuestOrder.toString());

    assert(
      !rNoOrder.success &&
        !rMissing.success &&
        !rProc.success &&
        !rUnpaid.success &&
        !rCancel.success &&
        !rWrongUser.success &&
        !rGuest.success &&
        referrals[0].status === ReferralStatus.PENDING &&
        users.get(referrerId.toString())!.walletBalance === 0 &&
        walletTxs.length === 0 &&
        coupons.length === 0,
      'Rejects missing, non-DELIVERED, unpaid, cancelled, wrong-customer, and guest orders with zero side effects'
    );
  }

  // =========================================================================
  // TEST 2: Eligible DELIVERED + PAID order awards once with canonical REF-${referral._id}
  // =========================================================================
  {
    resetDb();
    const { referrerId, refereeId } = seedPair();
    const refId = new Types.ObjectId();
    referrals.push({
      _id: refId,
      referrerId,
      refereeId,
      orderId: null,
      referredEmail: 'referee@oxshoes.pk',
      code: 'KHAN200',
      rewardAmount: 200,
      status: ReferralStatus.PENDING,
      completedAt: null,
    });

    const validOrderId = new Types.ObjectId();
    orders.set(validOrderId.toString(), {
      _id: validOrderId,
      orderNumber: 'OX-T2-1',
      userId: refereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 5000,
    });

    const res = await completeReferralInternal(refereeId.toString(), validOrderId.toString());
    assert(
      res.success &&
        res.rewardAmount === 200 &&
        res.referrerId === referrerId.toString() &&
        Boolean(res.couponCode?.startsWith('FRIEND10-')) &&
        referrals[0].status === ReferralStatus.APPROVED &&
        referrals[0].orderId?.toString() === validOrderId.toString() &&
        users.get(referrerId.toString())!.walletBalance === 200 &&
        walletTxs.length === 1 &&
        walletTxs[0].referenceId === `REF-${refId.toString()}` &&
        coupons.length === 1,
      'Eligible DELIVERED+PAID order approves referral, credits PKR 200 with canonical REF-${id}, and issues 1 coupon'
    );

    // Repeat call for same order: idempotent replay
    const replay = await completeReferralInternal(refereeId.toString(), validOrderId.toString());
    assert(
      replay.success &&
        replay.alreadyRewarded === true &&
        replay.couponCode === res.couponCode &&
        users.get(referrerId.toString())!.walletBalance === 200 &&
        walletTxs.length === 1 &&
        coupons.length === 1,
      'Repeated call on same DELIVERED+PAID order is idempotent with no duplicate credit or coupon'
    );

    // Second DELIVERED+PAID order by same referee: strictly blocked
    const secondOrderId = new Types.ObjectId();
    orders.set(secondOrderId.toString(), {
      _id: secondOrderId,
      orderNumber: 'OX-T2-2',
      userId: refereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 6500,
    });
    const secondOrderRes = await completeReferralInternal(
      refereeId.toString(),
      secondOrderId.toString()
    );
    assert(
      !secondOrderRes.success &&
        secondOrderRes.alreadyRewarded === true &&
        users.get(referrerId.toString())!.walletBalance === 200 &&
        walletTxs.length === 1 &&
        coupons.length === 1,
      'Second DELIVERED+PAID order by already-rewarded referee is rejected with zero extra rewards'
    );
  }

  // =========================================================================
  // TEST 3: Unlinked referee.referredBy + email PENDING referral (unified Branch A)
  // =========================================================================
  {
    resetDb();
    const { referrerId, refereeId } = seedPair();
    users.get(refereeId.toString())!.referredBy = null;
    const refId = new Types.ObjectId();
    referrals.push({
      _id: refId,
      referrerId,
      refereeId: null,
      orderId: null,
      referredEmail: 'referee@oxshoes.pk',
      code: 'KHAN200',
      rewardAmount: 200,
      status: ReferralStatus.PENDING,
      completedAt: null,
    });
    const orderId = new Types.ObjectId();
    orders.set(orderId.toString(), {
      _id: orderId,
      orderNumber: 'OX-T3-1',
      userId: refereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 4200,
    });

    const res = await completeReferralInternal(refereeId.toString(), orderId.toString());
    assert(
      res.success &&
        referrals[0].status === ReferralStatus.APPROVED &&
        referrals[0].refereeId?.toString() === refereeId.toString() &&
        walletTxs.length === 1 &&
        walletTxs[0].referenceId === `REF-${refId.toString()}` &&
        coupons.length === 1 &&
        Boolean(res.couponCode?.startsWith('FRIEND10-')),
      'Email-only PENDING referral with null User.referredBy enforces canonical credit + single coupon'
    );
  }

  // =========================================================================
  // TEST 4: Cross-referrer one-reward-per-referee enforcement
  // =========================================================================
  {
    resetDb();
    const { referrerId, refereeId } = seedPair();
    const referrer2Id = new Types.ObjectId();
    users.set(referrer2Id.toString(), {
      _id: referrer2Id,
      name: 'Referrer Two',
      email: 'ref2@oxshoes.pk',
      role: UserRole.CUSTOMER,
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      referralCode: 'REF200',
    });

    const firstApprovedId = new Types.ObjectId();
    const firstOrderId = new Types.ObjectId();
    referrals.push({
      _id: firstApprovedId,
      referrerId,
      refereeId,
      orderId: firstOrderId,
      referredEmail: 'referee@oxshoes.pk',
      code: 'KHAN200',
      rewardAmount: 200,
      status: ReferralStatus.APPROVED,
      completedAt: new Date(),
    });
    walletTxs.push({
      _id: new Types.ObjectId(),
      userId: referrerId,
      amount: 200,
      type: 'credit',
      description: 'First reward',
      referenceId: `REF-${firstApprovedId.toString()}`,
      balanceAfter: 200,
      status: TransactionStatus.COMPLETED,
    });
    users.get(referrerId.toString())!.walletBalance = 200;

    // Attacker tries attributing referee to referrer2 for a new order
    users.get(refereeId.toString())!.referredBy = referrer2Id;
    referrals.push({
      _id: new Types.ObjectId(),
      referrerId: referrer2Id,
      refereeId,
      orderId: null,
      referredEmail: 'referee@oxshoes.pk',
      code: 'REF200',
      rewardAmount: 200,
      status: ReferralStatus.PENDING,
      completedAt: null,
    });
    const newOrderId = new Types.ObjectId();
    orders.set(newOrderId.toString(), {
      _id: newOrderId,
      orderNumber: 'OX-T4-2',
      userId: refereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 4800,
    });

    const crossRes = await completeReferralInternal(refereeId.toString(), newOrderId.toString());
    assert(
      !crossRes.success &&
        crossRes.alreadyRewarded === true &&
        users.get(referrer2Id.toString())!.walletBalance === 0 &&
        users.get(referrerId.toString())!.walletBalance === 200 &&
        walletTxs.length === 1 &&
        coupons.length === 0,
      'Blocks second reward even if referee.referredBy points to a different referrer'
    );

    // Dual-pending cross-referrer claims against two orders with concurrent Promise.all
    resetDb();
    const pair2 = seedPair();
    const secondReferrerId = new Types.ObjectId();
    users.set(secondReferrerId.toString(), {
      _id: secondReferrerId,
      name: 'Second Referrer',
      email: 'ref-b@oxshoes.pk',
      role: UserRole.CUSTOMER,
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      referralCode: 'REFB200',
    });
    const refereeObj = users.get(pair2.refereeId.toString())!;
    refereeObj.referredBy = null;
    refereeObj.__v = 0;
    refereeObj.referralLockVersion = 0;

    referrals.push(
      {
        _id: new Types.ObjectId(),
        referrerId: pair2.referrerId,
        refereeId: pair2.refereeId,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      },
      {
        _id: new Types.ObjectId(),
        referrerId: secondReferrerId,
        refereeId: null,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'REFB200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      }
    );
    const oA = new Types.ObjectId();
    const oB = new Types.ObjectId();
    orders.set(oA.toString(), {
      _id: oA,
      orderNumber: 'OX-CR-A',
      userId: pair2.refereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 4200,
    });
    orders.set(oB.toString(), {
      _id: oB,
      orderNumber: 'OX-CR-B',
      userId: pair2.refereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 4300,
    });
    const [resA, resB] = await Promise.all([
      completeReferralInternal(pair2.refereeId.toString(), oA.toString()),
      completeReferralInternal(pair2.refereeId.toString(), oB.toString()),
    ]);
    const totalWalletAwarded =
      users.get(pair2.referrerId.toString())!.walletBalance +
      users.get(secondReferrerId.toString())!.walletBalance;
    const approvedCount = referrals.filter((r) => r.status === ReferralStatus.APPROVED).length;
    assert(
      [resA.success, resB.success].filter(Boolean).length === 1 &&
        totalWalletAwarded === 200 &&
        approvedCount === 1 &&
        walletTxs.length === 1 &&
        coupons.length === 1 &&
        (refereeObj.__v ?? 0) === 0 &&
        (refereeObj.referralLockVersion ?? 0) >= 1,
      'Concurrent dual-pending cross-referrer claims award exactly once and serialize via referralLockVersion without mutating __v'
    );
  }

  // =========================================================================
  // TEST 5: Critical Requirement 6 — Missing ledger on historical APPROVED referral
  //         MUST NOT auto-credit; keeps record unchanged & reports manualReviewRequired
  // =========================================================================
  {
    resetDb();
    const { referrerId, refereeId } = seedPair();
    const historicalId = new Types.ObjectId();
    const orderId = new Types.ObjectId();
    orders.set(orderId.toString(), {
      _id: orderId,
      orderNumber: 'OX-T5-1',
      userId: refereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 5500,
    });
    referrals.push({
      _id: historicalId,
      referrerId,
      refereeId,
      orderId,
      referredEmail: 'referee@oxshoes.pk',
      code: 'KHAN200',
      rewardAmount: 200,
      status: ReferralStatus.APPROVED,
      completedAt: new Date('2026-01-01T00:00:00Z'),
    });
    // Seed a non-canonical bare referralId tx to verify it is treated as missing canonical evidence
    walletTxs.push({
      _id: new Types.ObjectId(),
      userId: referrerId,
      amount: 200,
      type: 'credit',
      description: 'Legacy pending',
      referenceId: historicalId.toString(),
      balanceAfter: 0,
      status: TransactionStatus.PENDING,
    });

    const res = await completeReferralInternal(refereeId.toString(), orderId.toString());
    assert(
      !res.success &&
        res.manualReviewRequired === true &&
        users.get(referrerId.toString())!.walletBalance === 0 &&
        walletTxs.length === 1 &&
        referrals[0].status === ReferralStatus.APPROVED &&
        coupons.length === 0,
      'Historical APPROVED referral without canonical REF-${id} ledger is NOT auto-credited and flags manualReviewRequired'
    );
  }

  // =========================================================================
  // TEST 6: Concurrent Promise.all invocations (no duplicate credits or coupons)
  // =========================================================================
  {
    resetDb();
    const { referrerId, refereeId } = seedPair();
    const orderId = new Types.ObjectId();
    orders.set(orderId.toString(), {
      _id: orderId,
      orderNumber: 'OX-T6-1',
      userId: refereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 7000,
    });
    // Simulate race right before Referral.create + WalletTransaction.create
    delayBeforeWalletCreditMs = 15;

    const results = await Promise.all([
      completeReferralInternal(refereeId.toString(), orderId.toString()),
      completeReferralInternal(refereeId.toString(), orderId.toString()),
      completeReferralInternal(refereeId.toString(), orderId.toString()),
    ]);

    assert(
      results.every((r) => r.success) &&
        users.get(referrerId.toString())!.walletBalance === 200 &&
        walletTxs.length === 1 &&
        referrals.length === 1 &&
        coupons.length === 1,
      'Concurrent completion calls issue exactly one PKR 200 credit, one Referral, and one Coupon'
    );
  }

  // =========================================================================
  // TEST 7: Transaction rollback on ledger write failure + Self-referral block
  // =========================================================================
  {
    resetDb();
    const { referrerId, refereeId } = seedPair();
    const refId = new Types.ObjectId();
    referrals.push({
      _id: refId,
      referrerId,
      refereeId,
      orderId: null,
      referredEmail: 'referee@oxshoes.pk',
      code: 'KHAN200',
      rewardAmount: 200,
      status: ReferralStatus.PENDING,
      completedAt: null,
    });
    const orderId = new Types.ObjectId();
    orders.set(orderId.toString(), {
      _id: orderId,
      orderNumber: 'OX-T7-1',
      userId: refereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 3600,
    });

    forceWalletTxCreateFailure = true;
    const failRes = await completeReferralInternal(refereeId.toString(), orderId.toString());
    forceWalletTxCreateFailure = false;

    assert(
      !failRes.success &&
        users.get(referrerId.toString())!.walletBalance === 0 &&
        referrals[0].status === ReferralStatus.PENDING &&
        coupons.length === 0,
      'Aborts transaction cleanly and rolls back Referral status & wallet balance when ledger write fails'
    );

    // Self-referral check
    users.get(refereeId.toString())!.referredBy = refereeId;
    referrals = [];
    const selfRes = await completeReferralInternal(refereeId.toString(), orderId.toString());
    assert(
      !selfRes.success &&
        users.get(refereeId.toString())!.walletBalance === 0 &&
        coupons.length === 0,
      'Blocks self-referral rewards cleanly'
    );
  }

  // =========================================================================
  // TEST 8: approveReferral() & completeReferral() Server Actions
  // =========================================================================
  {
    resetDb();
    const { referrerId, refereeId, adminId } = seedPair();
    const pendingRefId = new Types.ObjectId();
    const procOrderId = new Types.ObjectId();
    const delivOrderId = new Types.ObjectId();

    orders.set(procOrderId.toString(), {
      _id: procOrderId,
      orderNumber: 'OX-PROC-1',
      userId: refereeId,
      status: OrderStatus.PROCESSING,
      paymentStatus: PaymentStatus.PENDING,
      totalAmount: 3500,
    });
    orders.set(delivOrderId.toString(), {
      _id: delivOrderId,
      orderNumber: 'OX-DELIV-1',
      userId: refereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 5500,
    });
    referrals.push({
      _id: pendingRefId,
      referrerId,
      refereeId,
      orderId: procOrderId,
      referredEmail: 'referee@oxshoes.pk',
      code: 'KHAN200',
      rewardAmount: 200,
      status: ReferralStatus.PENDING,
      completedAt: null,
    });

    // Unauthenticated & Customer blocked
    activeSessionUser = null;
    const unauthApp = await approveReferral(delivOrderId.toString());
    activeSessionUser = { user: { id: refereeId.toString(), role: UserRole.CUSTOMER } };
    const custApp = await approveReferral(delivOrderId.toString());

    // Elevated Admin on Processing order: rejected cleanly without mutating status!
    activeSessionUser = { user: { id: adminId.toString(), role: UserRole.SUPER_ADMIN } };
    const procApp = await approveReferral('OX-PROC-1');
    const procComp = await completeReferral(refereeId.toString(), procOrderId.toString());

    assert(
      !unauthApp.success &&
        !custApp.success &&
        !procApp.success &&
        procComp.success &&
        procComp.data?.completed === false &&
        referrals[0].status === ReferralStatus.PENDING &&
        users.get(referrerId.toString())!.walletBalance === 0,
      'approveReferral enforces RBAC and delegates validation (rejecting non-delivered/unpaid orders without mutating Referral)'
    );

    // Elevated Admin on DELIVERED + PAID orderNumber: approves via authoritative engine
    const delivApp = await approveReferral('OX-DELIV-1');
    assert(
      delivApp.success &&
        delivApp.data?.approved === true &&
        referrals[0].status === ReferralStatus.APPROVED &&
        users.get(referrerId.toString())!.walletBalance === 200 &&
        walletTxs.length === 1 &&
        walletTxs[0].referenceId === `REF-${pendingRefId.toString()}` &&
        coupons.length === 1,
      'approveReferral completes eligible DELIVERED+PAID order with canonical REF-${id} wallet credit and coupon'
    );

    // Missing-ledger historical APPROVED referral via approveReferral: rejected with no auto-credit
    const histId = new Types.ObjectId();
    const histRefId = new Types.ObjectId();
    const histOrderId = new Types.ObjectId();
    const histRefereeId = new Types.ObjectId();
    users.set(histRefereeId.toString(), {
      _id: histRefereeId,
      name: 'Historical Referee',
      email: 'hist@oxshoes.pk',
      role: UserRole.CUSTOMER,
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      referredBy: referrerId,
    });
    orders.set(histOrderId.toString(), {
      _id: histOrderId,
      orderNumber: 'OX-HIST-1',
      userId: histRefereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 4100,
    });
    referrals.push({
      _id: histRefId,
      referrerId,
      refereeId: histRefereeId,
      orderId: histOrderId,
      referredEmail: 'hist@oxshoes.pk',
      code: 'KHAN200',
      rewardAmount: 200,
      status: ReferralStatus.APPROVED,
      completedAt: new Date(),
    });
    void histId;
    const histApp = await approveReferral(histOrderId.toString());
    assert(
      !histApp.success &&
        users.get(referrerId.toString())!.walletBalance === 200 &&
        walletTxs.length === 1,
      'approveReferral blocks historical APPROVED referral with missing canonical ledger credit'
    );

    activeSessionUser = null;
  }

  // =========================================================================
  // TEST 8B: Stage B — Orphan coupon protection, E11000 classification & recovery
  // =========================================================================
  {
    // 8B.1: Pre-existing orphan referral reward coupon fails closed (completeReferralInternal + approveReferral)
    resetDb();
    {
      const { referrerId, refereeId, adminId } = seedPair();
      const pendingRefId = new Types.ObjectId();
      const orderId = new Types.ObjectId();
      orders.set(orderId.toString(), {
        _id: orderId,
        orderNumber: 'OX-STAGEB-ORPHAN-1',
        userId: refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 4800,
      });
      referrals.push({
        _id: pendingRefId,
        referrerId,
        refereeId,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      });
      coupons.push({
        _id: new Types.ObjectId(),
        code: 'FRIEND10-ORPHAN1',
        type: CouponType.PERCENTAGE,
        value: 10,
        isReferralReward: true,
        assignedUserId: refereeId,
      });

      const orphanRes = await completeReferralInternal(refereeId.toString(), orderId.toString());
      activeSessionUser = { user: { id: adminId.toString(), role: UserRole.SUPER_ADMIN } };
      const orphanApproveRes = await approveReferral(orderId.toString());
      activeSessionUser = null;

      assert(
        !orphanRes.success &&
          orphanRes.manualReviewRequired === true &&
          !orphanApproveRes.success &&
          referrals[0].status === ReferralStatus.PENDING &&
          users.get(referrerId.toString())!.walletBalance === 0 &&
          walletTxs.length === 0 &&
          coupons.length === 1 &&
          coupons[0].code === 'FRIEND10-ORPHAN1',
        'Stage B: Orphan referral reward coupon triggers manualReviewRequired without approving referral, crediting PKR 200, or modifying/duplicating coupon'
      );
    }

    // 8B.2: code_1 collision retries up to 5 attempts and succeeds
    resetDb();
    {
      const { referrerId, refereeId } = seedPair();
      const orderId = new Types.ObjectId();
      orders.set(orderId.toString(), {
        _id: orderId,
        orderNumber: 'OX-STAGEB-CODE-RETRY',
        userId: refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 5000,
      });
      let codeCalls = 0;
      CouponModel.create = async (
        docs: Array<Partial<SyntheticCouponRec>> | Partial<SyntheticCouponRec>
      ) => {
        codeCalls++;
        if (codeCalls <= 2) {
          throw makeDuplicateKeyError('coupons index: code_1 dup key: { code: "FRIEND10-DUP" }', {
            code: 1,
          });
        }
        return defaultCouponCreateImpl(docs);
      };
      try {
        const retryRes = await completeReferralInternal(refereeId.toString(), orderId.toString());
        assert(
          retryRes.success &&
            codeCalls === 3 &&
            users.get(referrerId.toString())!.walletBalance === 200 &&
            walletTxs.length === 1 &&
            coupons.length === 1,
          'Stage B: code_1 collision retries coupon code generation and succeeds on 3rd attempt'
        );
      } finally {
        CouponModel.create = defaultCouponCreateImpl;
      }
    }

    // 8B.3: code_1 5x exhaustion aborts TX cleanly without retrying runOnce()
    resetDb();
    {
      const { referrerId, refereeId } = seedPair();
      const pendingId = new Types.ObjectId();
      const orderId = new Types.ObjectId();
      orders.set(orderId.toString(), {
        _id: orderId,
        orderNumber: 'OX-STAGEB-CODE-EXHAUST',
        userId: refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 5000,
      });
      referrals.push({
        _id: pendingId,
        referrerId,
        refereeId,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      });

      const origFindOneAndUpdate = UserModel.findOneAndUpdate;
      let lockAcquireCount = 0;
      UserModel.findOneAndUpdate = (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        options?: { returnDocument?: 'before' | 'after' }
      ) => {
        if ((update.$inc as Record<string, unknown> | undefined)?.referralLockVersion !== undefined) {
          lockAcquireCount++;
        }
        return (origFindOneAndUpdate as (
          f: Record<string, unknown>,
          u: Record<string, unknown>,
          o?: { returnDocument?: 'before' | 'after' }
        ) => unknown)(filter, update, options);
      };

      let createAttempts = 0;
      CouponModel.create = async () => {
        createAttempts++;
        throw makeDuplicateKeyError('coupons index: code_1 dup key: { code: "FRIEND10-COL" }', {
          code: 1,
        });
      };

      restoreSnapshotOnAbort = true;
      try {
        const exhaustRes = await completeReferralInternal(
          refereeId.toString(),
          orderId.toString()
        );
        assert(
          !exhaustRes.success &&
            createAttempts === 5 &&
            lockAcquireCount === 1 &&
            referrals[0].status === ReferralStatus.PENDING &&
            users.get(referrerId.toString())!.walletBalance === 0 &&
            walletTxs.length === 0 &&
            coupons.length === 0,
          'Stage B: code_1 exhaustion stops after 5 attempts, never retries runOnce(), and rolls back TX completely'
        );
      } finally {
        restoreSnapshotOnAbort = false;
        UserModel.findOneAndUpdate = origFindOneAndUpdate;
        CouponModel.create = defaultCouponCreateImpl;
      }
    }

    // 8B.4: assignedUserId_referral_reward_unique never retries random code generation;
    //       aborts TX and resolves read-only (manualReviewRequired if orphan, replay if valid APPROVED+ledger)
    resetDb();
    {
      const { referrerId, refereeId } = seedPair();
      const pendingId = new Types.ObjectId();
      const orderId = new Types.ObjectId();
      orders.set(orderId.toString(), {
        _id: orderId,
        orderNumber: 'OX-STAGEB-COUPON-UNIQUE-1',
        userId: refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 5200,
      });
      referrals.push({
        _id: pendingId,
        referrerId,
        refereeId,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      });

      let couponCreateCalls = 0;
      CouponModel.create = async () => {
        couponCreateCalls++;
        throw makeDuplicateKeyError(
          'coupons index: assignedUserId_referral_reward_unique',
          { assignedUserId: 1, isReferralReward: 1 }
        );
      };
      restoreSnapshotOnAbort = true;
      try {
        const conflictOrphanRes = await completeReferralInternal(
          refereeId.toString(),
          orderId.toString()
        );
        assert(
          !conflictOrphanRes.success &&
            conflictOrphanRes.manualReviewRequired === true &&
            couponCreateCalls === 1 &&
            referrals[0].status === ReferralStatus.PENDING &&
            users.get(referrerId.toString())!.walletBalance === 0 &&
            walletTxs.length === 0,
          'Stage B: assignedUserId_referral_reward_unique does NOT retry code gen, rolls back TX, and flags manualReviewRequired when no APPROVED+ledger exists'
        );
      } finally {
        restoreSnapshotOnAbort = false;
        CouponModel.create = defaultCouponCreateImpl;
      }

      // 8B.4b: When conflict occurred because another TX committed APPROVED+ledger+coupon, post-abort read returns replay
      resetDb();
      const pair2 = seedPair();
      const o2 = new Types.ObjectId();
      const ref2Id = new Types.ObjectId();
      orders.set(o2.toString(), {
        _id: o2,
        orderNumber: 'OX-STAGEB-COUPON-UNIQUE-2',
        userId: pair2.refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 5400,
      });
      referrals.push({
        _id: ref2Id,
        referrerId: pair2.referrerId,
        refereeId: pair2.refereeId,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      });

      let simulatedWinnerInjected = false;
      CouponModel.create = async () => {
        if (!simulatedWinnerInjected) {
          simulatedWinnerInjected = true;
          throw makeDuplicateKeyError(
            'coupons index: assignedUserId_referral_reward_unique',
            { assignedUserId: 1, isReferralReward: 1 }
          );
        }
        return defaultCouponCreateImpl([]);
      };
      // Restore snapshot on abort, then simulate that concurrent winner committed before post-abort read
      const origStartSession = mongoose.startSession;
      mongoose.startSession = (async () => {
        let mySnap: StoreSnapshot | null = null;
        return {
          inTransaction: () => true,
          startTransaction: () => {
            mySnap = cloneSnapshot();
          },
          commitTransaction: async () => {
            mySnap = null;
          },
          abortTransaction: async () => {
            if (mySnap) {
              restoreSnapshot(mySnap);
              // Simulate concurrent winner already committed before post-abort check
              referrals[0].status = ReferralStatus.APPROVED;
              referrals[0].orderId = o2;
              walletTxs.push({
                _id: new Types.ObjectId(),
                userId: pair2.referrerId,
                amount: 200,
                type: 'credit',
                description: 'Winner credit',
                referenceId: `REF-${ref2Id.toString()}`,
                balanceAfter: 200,
                status: TransactionStatus.COMPLETED,
              });
              users.get(pair2.referrerId.toString())!.walletBalance = 200;
              coupons.push({
                _id: new Types.ObjectId(),
                code: 'FRIEND10-WINNER',
                type: CouponType.PERCENTAGE,
                value: 10,
                isReferralReward: true,
                assignedUserId: pair2.refereeId,
              });
            }
            mySnap = null;
          },
          endSession: async () => undefined,
        };
      }) as unknown as typeof mongoose.startSession;

      try {
        const conflictReplayRes = await completeReferralInternal(
          pair2.refereeId.toString(),
          o2.toString()
        );
        assert(
          conflictReplayRes.success &&
            conflictReplayRes.alreadyRewarded === true &&
            conflictReplayRes.couponCode === 'FRIEND10-WINNER' &&
            users.get(pair2.referrerId.toString())!.walletBalance === 200 &&
            walletTxs.length === 1 &&
            coupons.length === 1,
          'Stage B: assignedUserId_referral_reward_unique recovers cleanly via replay when winner committed APPROVED + canonical ledger'
        );
      } finally {
        mongoose.startSession = origStartSession;
        CouponModel.create = defaultCouponCreateImpl;
      }
    }

    // 8B.5: Referral identity E11000 (refereeId_approved_unique) triggers bounded retry and resolves idempotently
    resetDb();
    {
      const { referrerId, refereeId } = seedPair();
      const refId = new Types.ObjectId();
      const orderId = new Types.ObjectId();
      orders.set(orderId.toString(), {
        _id: orderId,
        orderNumber: 'OX-STAGEB-REF-DUP',
        userId: refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 5500,
      });
      referrals.push({
        _id: refId,
        referrerId,
        refereeId,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      });

      const origRefFindOneAndUpdate = ReferralModel.findOneAndUpdate;
      let simulatedRace = false;
      ReferralModel.findOneAndUpdate = (
        filter: Record<string, unknown>,
        update: Record<string, unknown>
      ) => {
        if (!simulatedRace) {
          simulatedRace = true;
          // Winner commits before our write completes
          referrals[0].status = ReferralStatus.APPROVED;
          referrals[0].orderId = orderId;
          walletTxs.push({
            _id: new Types.ObjectId(),
            userId: referrerId,
            amount: 200,
            type: 'credit',
            description: 'Winner credit',
            referenceId: `REF-${refId.toString()}`,
            balanceAfter: 200,
            status: TransactionStatus.COMPLETED,
          });
          users.get(referrerId.toString())!.walletBalance = 200;
          coupons.push({
            _id: new Types.ObjectId(),
            code: 'FRIEND10-REFWIN',
            type: CouponType.PERCENTAGE,
            value: 10,
            isReferralReward: true,
            assignedUserId: refereeId,
          });
          return makeChain(
            Promise.reject(
              makeDuplicateKeyError('referrals index: refereeId_approved_unique', {
                refereeId: 1,
              })
            )
          );
        }
        return (origRefFindOneAndUpdate as (
          f: Record<string, unknown>,
          u: Record<string, unknown>
        ) => unknown)(filter, update);
      };

      try {
        const dupRes = await completeReferralInternal(refereeId.toString(), orderId.toString());
        assert(
          dupRes.success &&
            dupRes.alreadyRewarded === true &&
            dupRes.couponCode === 'FRIEND10-REFWIN' &&
            users.get(referrerId.toString())!.walletBalance === 200 &&
            walletTxs.length === 1 &&
            coupons.length === 1,
          'Stage B: refereeId_approved_unique E11000 triggers bounded runOnce() retry and resolves to idempotent replay'
        );
      } finally {
        ReferralModel.findOneAndUpdate = origRefFindOneAndUpdate;
      }
    }
  }

  // =========================================================================
  // TEST 8C: Canonical wallet credit exact reward-amount verification
  // =========================================================================
  {
    const runReplayCase = async (opts: {
      referralRewardAmount?: number;
      creditAmount: unknown;
      creditStatus?: TransactionStatus;
      orderIdSame?: boolean;
      label: string;
    }) => {
      resetDb();
      const { referrerId, refereeId, adminId } = seedPair();
      const refId = new Types.ObjectId();
      const approvedOrderId = new Types.ObjectId();
      const callOrderId = opts.orderIdSame === false ? new Types.ObjectId() : approvedOrderId;
      orders.set(approvedOrderId.toString(), {
        _id: approvedOrderId,
        orderNumber: 'OX-AMT-APP',
        userId: refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 4900,
      });
      if (callOrderId.toString() !== approvedOrderId.toString()) {
        orders.set(callOrderId.toString(), {
          _id: callOrderId,
          orderNumber: 'OX-AMT-CALL',
          userId: refereeId,
          status: OrderStatus.DELIVERED,
          paymentStatus: PaymentStatus.PAID,
          totalAmount: 5200,
        });
      }
      referrals.push({
        _id: refId,
        referrerId,
        refereeId,
        orderId: approvedOrderId,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: opts.referralRewardAmount as number,
        status: ReferralStatus.APPROVED,
        completedAt: new Date(),
      });
      walletTxs.push({
        _id: new Types.ObjectId(),
        userId: referrerId,
        amount: opts.creditAmount as number,
        type: 'credit',
        description: 'Canonical credit test',
        referenceId: `REF-${refId.toString()}`,
        balanceAfter: typeof opts.creditAmount === 'number' ? opts.creditAmount : 0,
        status: opts.creditStatus ?? TransactionStatus.COMPLETED,
      });
      users.get(referrerId.toString())!.walletBalance =
        typeof opts.creditAmount === 'number' ? opts.creditAmount : 0;
      coupons.push({
        _id: new Types.ObjectId(),
        code: 'FRIEND10-AMT',
        type: CouponType.PERCENTAGE,
        value: 10,
        isReferralReward: true,
        assignedUserId: refereeId,
      });

      const balBefore = users.get(referrerId.toString())!.walletBalance;
      const res = await completeReferralInternal(refereeId.toString(), callOrderId.toString());
      activeSessionUser = { user: { id: adminId.toString(), role: UserRole.SUPER_ADMIN } };
      const actionRes = await approveReferral(callOrderId.toString());
      activeSessionUser = null;
      const balAfter = users.get(referrerId.toString())!.walletBalance;
      return { res, actionRes, balBefore, balAfter, txCount: walletTxs.length, couponCount: coupons.length };
    };

    // 1. Exact amount (200 === 200), default undefined/0 -> 200, and custom 350 === 350
    const exactDefault = await runReplayCase({
      referralRewardAmount: 200,
      creditAmount: 200,
      label: 'exact 200',
    });
    assert(
      exactDefault.res.success &&
        exactDefault.res.alreadyRewarded === true &&
        exactDefault.res.rewardAmount === 200 &&
        exactDefault.actionRes.success &&
        exactDefault.balBefore === exactDefault.balAfter &&
        exactDefault.txCount === 1 &&
        exactDefault.couponCount === 1,
      'Amount check: exact canonical credit (200) replays cleanly with zero duplicate credits'
    );

    const exactOmitted = await runReplayCase({
      referralRewardAmount: undefined,
      creditAmount: 200,
      label: 'default 200',
    });
    assert(
      exactOmitted.res.success &&
        exactOmitted.res.alreadyRewarded === true &&
        exactOmitted.res.rewardAmount === 200 &&
        exactOmitted.txCount === 1,
      'Amount check: missing rewardAmount defaults to PKR 200 and replays when credit is 200'
    );

    const exactCustom = await runReplayCase({
      referralRewardAmount: 350,
      creditAmount: 350,
      label: 'custom 350',
    });
    assert(
      exactCustom.res.success &&
        exactCustom.res.alreadyRewarded === true &&
        exactCustom.res.rewardAmount === 350 &&
        exactCustom.txCount === 1,
      'Amount check: custom rewardAmount (350) replays cleanly when canonical credit is 350'
    );

    // 2. Lower amount (150 and 199.99 vs expected 200) -> manualReviewRequired
    const lowerInt = await runReplayCase({
      referralRewardAmount: 200,
      creditAmount: 150,
      label: 'lower 150',
    });
    const lowerFrac = await runReplayCase({
      referralRewardAmount: 200,
      creditAmount: 199.99,
      label: 'lower 199.99',
    });
    const lowerPriorOrder = await runReplayCase({
      referralRewardAmount: 200,
      creditAmount: 150,
      orderIdSame: false,
      label: 'lower prior order',
    });
    assert(
      !lowerInt.res.success &&
        lowerInt.res.manualReviewRequired === true &&
        !lowerInt.res.alreadyRewarded &&
        !lowerInt.actionRes.success &&
        lowerInt.balBefore === lowerInt.balAfter &&
        lowerInt.txCount === 1 &&
        !lowerFrac.res.success &&
        lowerFrac.res.manualReviewRequired === true &&
        !lowerPriorOrder.res.success &&
        lowerPriorOrder.res.manualReviewRequired === true &&
        !lowerPriorOrder.res.alreadyRewarded,
      'Amount check: lower canonical credit (150, 199.99, and prior-order mismatch) flags manualReviewRequired with zero extra credit'
    );

    // 3. Higher amount (250 and 200.01 vs expected 200, and 200 vs custom 350) -> manualReviewRequired
    const higherInt = await runReplayCase({
      referralRewardAmount: 200,
      creditAmount: 250,
      label: 'higher 250',
    });
    const higherFrac = await runReplayCase({
      referralRewardAmount: 200,
      creditAmount: 200.01,
      label: 'higher 200.01',
    });
    const customMismatch = await runReplayCase({
      referralRewardAmount: 350,
      creditAmount: 200,
      label: 'custom mismatch',
    });
    const nonNumericCredit = await runReplayCase({
      referralRewardAmount: 200,
      creditAmount: '200',
      label: 'string credit amount',
    });
    assert(
      !higherInt.res.success &&
        higherInt.res.manualReviewRequired === true &&
        !higherInt.res.alreadyRewarded &&
        !higherInt.actionRes.success &&
        higherInt.balBefore === higherInt.balAfter &&
        higherInt.txCount === 1 &&
        !higherFrac.res.success &&
        higherFrac.res.manualReviewRequired === true &&
        !customMismatch.res.success &&
        customMismatch.res.manualReviewRequired === true &&
        !nonNumericCredit.res.success &&
        nonNumericCredit.res.manualReviewRequired === true,
      'Amount check: higher, custom-mismatched, and non-numeric canonical credits flag manualReviewRequired with zero extra credit'
    );

    // 4. resolvePostCouponConflictReadOnly() with wrong amount (150 & 250) -> manualReviewRequired, zero extra credit
    const runCouponConflictAmountCase = async (committedAmount: number) => {
      resetDb();
      const pair = seedPair();
      const o = new Types.ObjectId();
      const refId = new Types.ObjectId();
      orders.set(o.toString(), {
        _id: o,
        orderNumber: `OX-CONF-AMT-${committedAmount}`,
        userId: pair.refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 5400,
      });
      referrals.push({
        _id: refId,
        referrerId: pair.referrerId,
        refereeId: pair.refereeId,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      });
      CouponModel.create = async () => {
        throw makeDuplicateKeyError(
          'coupons index: assignedUserId_referral_reward_unique',
          { assignedUserId: 1, isReferralReward: 1 }
        );
      };
      const origStartSession = mongoose.startSession;
      mongoose.startSession = (async () => {
        let mySnap: StoreSnapshot | null = null;
        return {
          inTransaction: () => true,
          startTransaction: () => {
            mySnap = cloneSnapshot();
          },
          commitTransaction: async () => {
            mySnap = null;
          },
          abortTransaction: async () => {
            if (mySnap) {
              restoreSnapshot(mySnap);
              referrals[0].status = ReferralStatus.APPROVED;
              referrals[0].orderId = o;
              walletTxs.push({
                _id: new Types.ObjectId(),
                userId: pair.referrerId,
                amount: committedAmount,
                type: 'credit',
                description: 'Committed credit',
                referenceId: `REF-${refId.toString()}`,
                balanceAfter: committedAmount,
                status: TransactionStatus.COMPLETED,
              });
              users.get(pair.referrerId.toString())!.walletBalance = committedAmount;
              coupons.push({
                _id: new Types.ObjectId(),
                code: `FRIEND10-C${committedAmount}`,
                type: CouponType.PERCENTAGE,
                value: 10,
                isReferralReward: true,
                assignedUserId: pair.refereeId,
              });
            }
            mySnap = null;
          },
          endSession: async () => undefined,
        };
      }) as unknown as typeof mongoose.startSession;

      try {
        const res = await completeReferralInternal(pair.refereeId.toString(), o.toString());
        return {
          res,
          balance: users.get(pair.referrerId.toString())!.walletBalance,
          txCount: walletTxs.length,
        };
      } finally {
        mongoose.startSession = origStartSession;
        CouponModel.create = defaultCouponCreateImpl;
      }
    };

    const conflictLow = await runCouponConflictAmountCase(150);
    const conflictHigh = await runCouponConflictAmountCase(250);
    const conflictExact = await runCouponConflictAmountCase(200);
    assert(
      !conflictLow.res.success &&
        conflictLow.res.manualReviewRequired === true &&
        !conflictLow.res.alreadyRewarded &&
        conflictLow.balance === 150 &&
        conflictLow.txCount === 1 &&
        !conflictHigh.res.success &&
        conflictHigh.res.manualReviewRequired === true &&
        !conflictHigh.res.alreadyRewarded &&
        conflictHigh.balance === 250 &&
        conflictHigh.txCount === 1 &&
        conflictExact.res.success &&
        conflictExact.res.alreadyRewarded === true &&
        conflictExact.res.rewardAmount === 200 &&
        conflictExact.balance === 200 &&
        conflictExact.txCount === 1,
      'Amount check: resolvePostCouponConflictReadOnly enforces exact canonical credit amount (blocks 150/250, replays 200) with zero duplicate credits'
    );
  }

  // =========================================================================
  // TEST 9: MockDb consistency (offline non-connected mode)
  // =========================================================================
  {
    Object.defineProperty(mongoose.connection, 'readyState', {
      configurable: true,
      get: () => 0,
    });

    const mockReferrerId = `mock-referrer-${Date.now()}`;
    const mockRefereeId = `mock-referee-${Date.now()}`;
    const mockAdminId = `mock-admin-${Date.now()}`;

    MockDb.addUser({
      _id: mockAdminId,
      name: 'Mock Admin',
      email: 'mock-admin@oxshoes.pk',
      role: UserRole.SUPER_ADMIN,
      isActive: true,
      isDeleted: false,
    });
    MockDb.addUser({
      _id: mockReferrerId,
      name: 'Mock Referrer',
      email: 'mock-ref@oxshoes.pk',
      role: UserRole.CUSTOMER,
      isActive: true,
      isDeleted: false,
      referralCode: 'MOCK200',
    });
    MockDb.addUser({
      _id: mockRefereeId,
      name: 'Mock Referee',
      email: 'mock-friend@oxshoes.pk',
      role: UserRole.CUSTOMER,
      isActive: true,
      isDeleted: false,
      referredBy: mockReferrerId,
    });

    const mockPendingRef = MockDb.addReferral({
      referrerId: mockReferrerId,
      refereeId: mockRefereeId,
      referredEmail: 'mock-friend@oxshoes.pk',
      code: 'MOCK200',
      rewardAmount: 200,
      status: ReferralStatus.PENDING,
    });

    const mockProcOrder = MockDb.createOrder({
      orderNumber: `OX-MOCK-P-${Date.now()}`,
      userId: mockRefereeId,
      status: OrderStatus.PROCESSING,
      paymentStatus: PaymentStatus.PENDING,
      totalAmount: 4000,
      orderItems: [],
    });
    const mockDelivOrder = MockDb.createOrder({
      orderNumber: `OX-MOCK-D-${Date.now()}`,
      userId: mockRefereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 4000,
      orderItems: [],
    });
    const mockSecondOrder = MockDb.createOrder({
      orderNumber: `OX-MOCK-D2-${Date.now()}`,
      userId: mockRefereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 4500,
      orderItems: [],
    });

    const balStart = MockDb.getWalletBalance(mockReferrerId);

    // Non-delivered rejected
    const mockProcRes = await completeReferralInternal(
      mockRefereeId,
      mockProcOrder._id.toString()
    );
    assert(
      !mockProcRes.success && MockDb.getWalletBalance(mockReferrerId) === balStart,
      'MockDb blocks non-delivered/unpaid order before referral credit'
    );

    // Eligible order approved once with canonical REF-${id}
    activeSessionUser = { user: { id: mockAdminId, role: UserRole.SUPER_ADMIN } };
    const mockAppRes = await approveReferral(mockDelivOrder._id.toString());
    const txsAfter = MockDb.getWalletTransactions(mockReferrerId).filter(
      (t) => t.referenceId === `REF-${mockPendingRef._id}`
    );
    assert(
      mockAppRes.success &&
        MockDb.getWalletBalance(mockReferrerId) === balStart + 200 &&
        txsAfter.length === 1 &&
        mockPendingRef.status === ReferralStatus.APPROVED,
      'MockDb approveReferral delegates and credits canonical REF-${id} once'
    );

    // Second order blocked
    const mockSecondRes = await completeReferralInternal(
      mockRefereeId,
      mockSecondOrder._id.toString()
    );
    assert(
      !mockSecondRes.success &&
        mockSecondRes.alreadyRewarded === true &&
        MockDb.getWalletBalance(mockReferrerId) === balStart + 200,
      'MockDb enforces one referral reward per eligible referee across orders'
    );

    // Missing-ledger historical APPROVED referral in MockDb
    const mockMissingLedgerReferee = `mock-hist-ref-${Date.now()}`;
    MockDb.addUser({
      _id: mockMissingLedgerReferee,
      name: 'Mock Historical Referee',
      email: 'mock-hist@oxshoes.pk',
      role: UserRole.CUSTOMER,
      isActive: true,
      isDeleted: false,
    });
    const mockHistOrder = MockDb.createOrder({
      orderNumber: `OX-MOCK-H-${Date.now()}`,
      userId: mockMissingLedgerReferee,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 5000,
      orderItems: [],
    });
    MockDb.addReferral({
      referrerId: mockReferrerId,
      refereeId: mockMissingLedgerReferee,
      orderId: mockHistOrder._id.toString(),
      referredEmail: 'mock-hist@oxshoes.pk',
      code: 'MOCK200',
      rewardAmount: 200,
      status: ReferralStatus.APPROVED,
    });
    const mockHistRes = await completeReferralInternal(
      mockMissingLedgerReferee,
      mockHistOrder._id.toString()
    );
    assert(
      !mockHistRes.success &&
        mockHistRes.manualReviewRequired === true &&
        MockDb.getWalletBalance(mockReferrerId) === balStart + 200,
      'MockDb refuses to auto-credit historical APPROVED referral without canonical REF-${id} ledger'
    );

    // Stage B MockDb orphan referral reward coupon protection
    const mockOrphanReferee = `mock-orphan-ref-${Date.now()}`;
    MockDb.addUser({
      _id: mockOrphanReferee,
      name: 'Mock Orphan Referee',
      email: 'mock-orphan@oxshoes.pk',
      role: UserRole.CUSTOMER,
      isActive: true,
      isDeleted: false,
      referredBy: mockReferrerId,
    });
    const mockOrphanPending = MockDb.addReferral({
      referrerId: mockReferrerId,
      refereeId: mockOrphanReferee,
      referredEmail: 'mock-orphan@oxshoes.pk',
      code: 'MOCK200',
      rewardAmount: 200,
      status: ReferralStatus.PENDING,
    });
    const mockOrphanOrder = MockDb.createOrder({
      orderNumber: `OX-MOCK-ORPH-${Date.now()}`,
      userId: mockOrphanReferee,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 5200,
      orderItems: [],
    });
    MockDb.addCoupon({
      code: `FRIEND10-MOCKORPH-${Date.now()}`,
      type: CouponType.PERCENTAGE,
      value: 10,
      isReferralReward: true,
      assignedUserId: mockOrphanReferee,
    });
    const couponsBeforeOrphan = MockDb.getAllCoupons().filter(
      (c) => c.isReferralReward === true && String(c.assignedUserId) === mockOrphanReferee
    ).length;
    const mockOrphanRes = await completeReferralInternal(
      mockOrphanReferee,
      mockOrphanOrder._id.toString()
    );
    const couponsAfterOrphan = MockDb.getAllCoupons().filter(
      (c) => c.isReferralReward === true && String(c.assignedUserId) === mockOrphanReferee
    ).length;
    assert(
      !mockOrphanRes.success &&
        mockOrphanRes.manualReviewRequired === true &&
        mockOrphanPending.status === ReferralStatus.PENDING &&
        MockDb.getWalletBalance(mockReferrerId) === balStart + 200 &&
        couponsBeforeOrphan === 1 &&
        couponsAfterOrphan === 1,
      'MockDb blocks referral completion and flags manualReviewRequired when orphan referral reward coupon exists'
    );

    // MockDb exact canonical wallet credit amount validation (exact replays, lower/higher flag manualReviewRequired)
    const runMockAmountCase = async (
      suffix: string,
      rewardAmount: number | undefined,
      creditedAmount: number
    ) => {
      const mReferee = `mock-amt-ref-${suffix}-${Date.now()}`;
      MockDb.addUser({
        _id: mReferee,
        name: `Mock Amt ${suffix}`,
        email: `mock-amt-${suffix}@oxshoes.pk`,
        role: UserRole.CUSTOMER,
        isActive: true,
        isDeleted: false,
      });
      const mOrder = MockDb.createOrder({
        orderNumber: `OX-MOCK-AMT-${suffix}-${Date.now()}`,
        userId: mReferee,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 5100,
        orderItems: [],
      });
      const mRef = MockDb.addReferral({
        referrerId: mockReferrerId,
        refereeId: mReferee,
        orderId: mOrder._id.toString(),
        referredEmail: `mock-amt-${suffix}@oxshoes.pk`,
        code: 'MOCK200',
        rewardAmount,
        status: ReferralStatus.APPROVED,
      });
      const balBefore = MockDb.getWalletBalance(mockReferrerId);
      MockDb.adjustWallet(
        mockReferrerId,
        creditedAmount,
        'credit',
        `Mock amount test ${suffix}`,
        `REF-${mRef._id}`
      );
      const balSeeded = MockDb.getWalletBalance(mockReferrerId);
      const txCountBefore = MockDb.getWalletTransactions(mockReferrerId).filter(
        (t) => t.referenceId === `REF-${mRef._id}`
      ).length;
      const res = await completeReferralInternal(mReferee, mOrder._id.toString());
      const txCountAfter = MockDb.getWalletTransactions(mockReferrerId).filter(
        (t) => t.referenceId === `REF-${mRef._id}`
      ).length;
      const balAfter = MockDb.getWalletBalance(mockReferrerId);
      void balBefore;
      return { res, balSeeded, balAfter, txCountBefore, txCountAfter };
    };

    const mExact = await runMockAmountCase('exact', undefined, 200);
    const mLow = await runMockAmountCase('low', 200, 150);
    const mHigh = await runMockAmountCase('high', 200, 250);
    assert(
      mExact.res.success &&
        mExact.res.alreadyRewarded === true &&
        mExact.res.rewardAmount === 200 &&
        mExact.balSeeded === mExact.balAfter &&
        mExact.txCountBefore === 1 &&
        mExact.txCountAfter === 1 &&
        !mLow.res.success &&
        mLow.res.manualReviewRequired === true &&
        !mLow.res.alreadyRewarded &&
        mLow.balSeeded === mLow.balAfter &&
        mLow.txCountAfter === 1 &&
        !mHigh.res.success &&
        mHigh.res.manualReviewRequired === true &&
        !mHigh.res.alreadyRewarded &&
        mHigh.balSeeded === mHigh.balAfter &&
        mHigh.txCountAfter === 1,
      'MockDb enforces exact canonical credit amount (default 200 replays, 150/250 flag manualReviewRequired) with zero duplicate credits'
    );

    activeSessionUser = null;
  }

  // =========================================================================
  // TEST 8D: cancelReferral & cancelReferralInternal — coupon deactivation,
  //          canonical REF- pending tx cancellation, and actorId propagation
  // =========================================================================
  {
    Object.defineProperty(mongoose.connection, 'readyState', {
      configurable: true,
      get: () => 1,
    });
    resetDb();
    const { referrerId, refereeId, adminId } = seedPair();
    const otherUserId = new Types.ObjectId();
    const orderId = new Types.ObjectId();
    orders.set(orderId.toString(), {
      _id: orderId,
      orderNumber: 'OX-CANCEL-TEST-1',
      userId: refereeId,
      status: OrderStatus.DELIVERED,
      paymentStatus: PaymentStatus.PAID,
      totalAmount: 4500,
    });
    const compRes = await completeReferralInternal(refereeId.toString(), orderId.toString());
    assert(
      compRes.success &&
        users.get(referrerId.toString())!.walletBalance === 200 &&
        coupons.length === 1 &&
        coupons[0].isActive === true,
      'Cancel test setup: referral approved, PKR 200 credited, active reward coupon issued'
    );

    // Seed an unrelated active reward coupon for another user (must stay active)
    coupons.push({
      _id: new Types.ObjectId(),
      code: 'FRIEND10-OTHER',
      type: CouponType.PERCENTAGE,
      value: 10,
      isReferralReward: true,
      assignedUserId: otherUserId,
      isActive: true,
    });

    // Call public cancelReferral Server Action as authenticated SUPER_ADMIN
    activeSessionUser = { user: { id: adminId.toString(), role: UserRole.SUPER_ADMIN } };
    const cancelRes = await cancelReferral(orderId.toString());
    activeSessionUser = null;

    const refereeCoupon = coupons.find((c) => String(c.assignedUserId) === refereeId.toString());
    const otherCoupon = coupons.find((c) => String(c.assignedUserId) === otherUserId.toString());
    const clawbackTx = walletTxs.find((t) => t.type === 'debit');

    assert(
      cancelRes.success &&
        cancelRes.data?.cancelled === true &&
        referrals[0].status === ReferralStatus.CANCELLED &&
        users.get(referrerId.toString())!.walletBalance === 0 &&
        refereeCoupon?.isActive === false &&
        otherCoupon?.isActive === true &&
        Boolean(clawbackTx?.description.includes(`(Actor: ${adminId.toString()})`)),
      'cancelReferral claws back PKR 200, deactivates referee referral coupon only, and records authenticated actorId'
    );

    // Idempotent retry does not double-clawback
    const retryRes = await cancelReferralInternal(orderId.toString(), undefined, adminId.toString());
    assert(
      retryRes.success &&
        retryRes.alreadyCancelled === true &&
        users.get(referrerId.toString())!.walletBalance === 0 &&
        walletTxs.filter((t) => t.type === 'debit').length === 1,
      'cancelReferralInternal retry is idempotent with zero duplicate clawbacks'
    );
  }

  // Canonical REF- pending wallet transaction cancellation (and raw/wrong-user non-match)
  {
    resetDb();
    const { referrerId, refereeId } = seedPair();
    const orderId = new Types.ObjectId();
    const refId = new Types.ObjectId();
    const otherUserId = new Types.ObjectId();
    orders.set(orderId.toString(), {
      _id: orderId,
      orderNumber: 'OX-CANCEL-PENDING-1',
      userId: refereeId,
      status: OrderStatus.CANCELLED,
      paymentStatus: PaymentStatus.PENDING,
      totalAmount: 3000,
    });
    referrals.push({
      _id: refId,
      referrerId,
      refereeId,
      orderId,
      referredEmail: 'referee@oxshoes.pk',
      code: 'KHAN200',
      rewardAmount: 200,
      status: ReferralStatus.PENDING,
      completedAt: null,
    });
    // Canonical pending credit -> MUST become CANCELLED
    walletTxs.push({
      _id: new Types.ObjectId(),
      userId: referrerId,
      amount: 200,
      type: 'credit',
      description: 'Pending canonical credit',
      referenceId: `REF-${refId.toString()}`,
      balanceAfter: 200,
      status: TransactionStatus.PENDING,
    });
    // Non-canonical raw refId -> MUST remain PENDING
    walletTxs.push({
      _id: new Types.ObjectId(),
      userId: referrerId,
      amount: 200,
      type: 'credit',
      description: 'Non-canonical raw reference',
      referenceId: refId.toString(),
      balanceAfter: 200,
      status: TransactionStatus.PENDING,
    });
    // Canonical refId but wrong userId -> MUST remain PENDING
    walletTxs.push({
      _id: new Types.ObjectId(),
      userId: otherUserId,
      amount: 200,
      type: 'credit',
      description: 'Wrong user canonical ref',
      referenceId: `REF-${refId.toString()}`,
      balanceAfter: 200,
      status: TransactionStatus.PENDING,
    });

    const res = await cancelReferralInternal(orderId.toString());
    assert(
      res.success &&
        referrals[0].status === ReferralStatus.CANCELLED &&
        walletTxs[0].status === TransactionStatus.CANCELLED &&
        walletTxs[1].status === TransactionStatus.PENDING &&
        walletTxs[2].status === TransactionStatus.PENDING,
      'cancelReferralInternal cancels only pending wallet credit matching referrer userId + canonical REF-${id} + type credit'
    );
  }

  // =========================================================================
  // TEST 10: Referral Eligibility & Self-Referral Protection
  // =========================================================================
  {
    Object.defineProperty(mongoose.connection, 'readyState', {
      configurable: true,
      get: () => 1,
    });

    // 10A: Unverified referee email -> NO reward
    resetDb();
    {
      const { referrerId, refereeId } = seedPair();
      users.get(refereeId.toString())!.isEmailVerified = false;
      const orderId = new Types.ObjectId();
      orders.set(orderId.toString(), {
        _id: orderId,
        orderNumber: 'OX-UNVER-01',
        userId: refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 5000,
        shippingAddress: { phone: '+923009998888' },
      });
      referrals.push({
        _id: new Types.ObjectId(),
        referrerId,
        refereeId,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      });

      const res = await completeReferralInternal(refereeId.toString(), orderId.toString());
      assert(
        !res.success &&
          /verified/i.test(res.reason || '') &&
          users.get(referrerId.toString())!.walletBalance === 0 &&
          referrals[0].status === ReferralStatus.PENDING &&
          walletTxs.length === 0 &&
          coupons.length === 0,
        'Blocks referral payout when referee isEmailVerified is false'
      );
    }

    // 10B: Same normalized phone -> NO reward (fail safe, stays PENDING)
    resetDb();
    {
      const { referrerId, refereeId } = seedPair();
      users.get(refereeId.toString())!.phone = '+923001111111';
      const orderId = new Types.ObjectId();
      orders.set(orderId.toString(), {
        _id: orderId,
        orderNumber: 'OX-SAMEPH-01',
        userId: refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 5000,
        shippingAddress: { phone: '+923008887777' },
      });
      referrals.push({
        _id: new Types.ObjectId(),
        referrerId,
        refereeId,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      });

      const res = await completeReferralInternal(refereeId.toString(), orderId.toString());
      assert(
        !res.success &&
          users.get(referrerId.toString())!.walletBalance === 0 &&
          referrals[0].status === ReferralStatus.PENDING &&
          walletTxs.length === 0 &&
          coupons.length === 0,
        'Blocks referral payout when referrer and referee share the same normalized phone'
      );
    }

    // 10C: Different phone formatting resolving to the same number (completion + email-only + signup)
    resetDb();
    {
      const { referrerId, refereeId } = seedPair();
      users.get(referrerId.toString())!.phone = '0300-1111111';
      users.get(refereeId.toString())!.phone = '+92 300 1111111';
      const orderId = new Types.ObjectId();
      orders.set(orderId.toString(), {
        _id: orderId,
        orderNumber: 'OX-FMTPH-01',
        userId: refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 5000,
        shippingAddress: { phone: '+923007776666' },
      });
      referrals.push({
        _id: new Types.ObjectId(),
        referrerId,
        refereeId,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      });

      const compRes = await completeReferralInternal(refereeId.toString(), orderId.toString());
      assert(
        !compRes.success &&
          users.get(referrerId.toString())!.walletBalance === 0 &&
          referrals[0].status === ReferralStatus.PENDING &&
          coupons.length === 0,
        'Blocks referral payout when differently formatted phones normalize to the same number'
      );

      // Email-only pending referral branch (referredBy = null)
      users.get(refereeId.toString())!.referredBy = null;
      const emailOnlyRes = await completeReferralInternal(refereeId.toString(), orderId.toString());
      assert(
        !emailOnlyRes.success &&
          users.get(referrerId.toString())!.walletBalance === 0 &&
          referrals[0].status === ReferralStatus.PENDING &&
          coupons.length === 0,
        'Blocks email-only pending referral payout when differently formatted phones match'
      );

      // Signup-time check via registerUser against legacy-formatted referrer phone
      const signupRes = await registerUser({
        name: 'Alt Format User',
        email: 'altformat@oxshoes.pk',
        phone: '+923001111111',
        password: 'StrongPassword123!',
        referralCode: 'KHAN200',
      });
      const createdAlt = Array.from(users.values()).find((u) => u.email === 'altformat@oxshoes.pk');
      const altRefRows = referrals.filter((r) => r.referredEmail === 'altformat@oxshoes.pk');
      assert(
        signupRes.success &&
          Boolean(createdAlt) &&
          !createdAlt?.referredBy &&
          altRefRows.length === 0,
        'registerUser blocks self-referral attribution when differently formatted phones normalize equally'
      );
    }

    // 10D: Google OAuth referrer with missing User.phone and matching order shipping phone
    resetDb();
    {
      const { referrerId, refereeId } = seedPair();
      // Simulate Google OAuth referrer with no User.phone and one prior order carrying shippingAddress.phone
      users.get(referrerId.toString())!.phone = undefined;
      users.get(referrerId.toString())!.addresses = [];
      const priorReferrerOrderId = new Types.ObjectId();
      orders.set(priorReferrerOrderId.toString(), {
        _id: priorReferrerOrderId,
        orderNumber: 'OX-OAUTH-PREV',
        userId: referrerId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 4500,
        shippingAddress: { phone: '0321-5556666' },
      });
      const refereeOrderId = new Types.ObjectId();
      orders.set(refereeOrderId.toString(), {
        _id: refereeOrderId,
        orderNumber: 'OX-OAUTH-REF',
        userId: refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 5500,
        shippingAddress: { phone: '+923215556666' },
      });
      referrals.push({
        _id: new Types.ObjectId(),
        referrerId,
        refereeId,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      });

      const res = await completeReferralInternal(refereeId.toString(), refereeOrderId.toString());
      assert(
        !res.success &&
          users.get(referrerId.toString())!.walletBalance === 0 &&
          referrals[0].status === ReferralStatus.PENDING &&
          walletTxs.length === 0 &&
          coupons.length === 0,
        'Blocks reward when Google OAuth referrer lacks User.phone but prior order shipping phone matches referee order shipping phone'
      );

      // Missing phone on referrer with no addresses and no prior orders -> handles safely without blocking legitimate referral
      orders.delete(priorReferrerOrderId.toString());
      const safeRes = await completeReferralInternal(refereeId.toString(), refereeOrderId.toString());
      assert(
        safeRes.success &&
          users.get(referrerId.toString())!.walletBalance === 200 &&
          referrals[0].status === ReferralStatus.APPROVED &&
          coupons.length === 1,
        'Allows legitimate verified referral when Google OAuth referrer has no phone on file anywhere'
      );
    }

    // 10E: Inactive referrer code rejected at signup
    resetDb();
    {
      const { referrerId } = seedPair();
      users.get(referrerId.toString())!.isActive = false;

      const res = await registerUser({
        name: 'Blocked Signup',
        email: 'blockedref@oxshoes.pk',
        phone: '+923003334444',
        password: 'StrongPassword123!',
        referralCode: 'KHAN200',
      });
      const created = Array.from(users.values()).find((u) => u.email === 'blockedref@oxshoes.pk');
      assert(
        !res.success &&
          /active/i.test(res.error || '') &&
          !created &&
          referrals.length === 0,
        'registerUser rejects referral codes belonging to inactive referrers'
      );
    }

    // 10F: Duplicate pending Referral (E11000) handled safely during registration
    resetDb();
    {
      const { referrerId } = seedPair();
      const existingPendingId = new Types.ObjectId();
      referrals.push({
        _id: existingPendingId,
        referrerId,
        refereeId: null,
        orderId: null,
        referredEmail: 'dupnew@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      });

      const res = await registerUser({
        name: 'Duplicate Pending Referee',
        email: 'dupnew@oxshoes.pk',
        phone: '+923004445555',
        password: 'StrongPassword123!',
        referralCode: 'KHAN200',
      });
      const created = Array.from(users.values()).find((u) => u.email === 'dupnew@oxshoes.pk');
      const matchingRefs = referrals.filter((r) => r.referredEmail === 'dupnew@oxshoes.pk');
      assert(
        res.success &&
          Boolean(created) &&
          matchingRefs.length === 1 &&
          matchingRefs[0]._id.toString() === existingPendingId.toString() &&
          matchingRefs[0].refereeId?.toString() === created?._id.toString(),
        'registerUser handles duplicate pending Referral E11000 safely and backfills refereeId'
      );
    }

    // 10G: Legitimate verified referral with distinct phones succeeds normally
    resetDb();
    {
      const { referrerId, refereeId } = seedPair();
      const orderId = new Types.ObjectId();
      orders.set(orderId.toString(), {
        _id: orderId,
        orderNumber: 'OX-LEGIT-10G',
        userId: refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        totalAmount: 5000,
        shippingAddress: { phone: '+923006665555' },
      });
      referrals.push({
        _id: new Types.ObjectId(),
        referrerId,
        refereeId,
        orderId: null,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
        completedAt: null,
      });

      const res = await completeReferralInternal(refereeId.toString(), orderId.toString());
      assert(
        res.success &&
          res.rewardAmount === 200 &&
          users.get(referrerId.toString())!.walletBalance === 200 &&
          referrals[0].status === ReferralStatus.APPROVED &&
          coupons.length === 1 &&
          coupons[0].assignedUserId?.toString() === refereeId.toString(),
        'Legitimate verified referral with distinct phones still credits PKR 200 and issues single coupon'
      );
    }
  }

  // =========================================================================
  // TEST 11: Referral Clawback Financial Integrity (cancelReferralInternal)
  // =========================================================================
  {
    Object.defineProperty(mongoose.connection, 'readyState', {
      configurable: true,
      get: () => 1,
    });

    const seedApprovedCancellationCase = (referrerBalance: number | undefined | null) => {
      resetDb();
      const { referrerId, refereeId, adminId } = seedPair();
      const orderId = new Types.ObjectId();
      const refId = new Types.ObjectId();
      const couponId = new Types.ObjectId();

      const referrerRec = users.get(referrerId.toString())!;
      (referrerRec as unknown as { walletBalance: unknown }).walletBalance = referrerBalance;

      orders.set(orderId.toString(), {
        _id: orderId,
        orderNumber: 'OX-CLAWBACK-TEST',
        userId: refereeId,
        status: OrderStatus.CANCELLED,
        paymentStatus: PaymentStatus.REFUNDED,
        totalAmount: 4500,
      });
      referrals.push({
        _id: refId,
        referrerId,
        refereeId,
        orderId,
        referredEmail: 'referee@oxshoes.pk',
        code: 'KHAN200',
        rewardAmount: 200,
        status: ReferralStatus.APPROVED,
        completedAt: new Date(),
      });
      coupons.push({
        _id: couponId,
        code: 'FRIEND10-CLAW',
        type: CouponType.PERCENTAGE,
        value: 10,
        isReferralReward: true,
        assignedUserId: refereeId,
        isActive: true,
      });

      return { referrerId, refereeId, adminId, orderId, refId, couponId };
    };

    // 11.1: Partial balance (wallet PKR 50, reward PKR 200)
    {
      const { referrerId, orderId, refId, adminId } = seedApprovedCancellationCase(50);
      const res = await cancelReferralInternal(orderId.toString(), undefined, adminId.toString());
      const debits = walletTxs.filter((t) => t.type === 'debit');
      assert(
        res.success &&
          users.get(referrerId.toString())!.walletBalance === 0 &&
          referrals[0].status === ReferralStatus.CANCELLED &&
          coupons[0].isActive === false &&
          debits.length === 1 &&
          debits[0].referenceId === `REF-CANCEL-${refId.toString()}` &&
          debits[0].amount === 50 &&
          debits[0].balanceAfter === 0 &&
          debits[0].description.includes('Uncollected spent reward deficit: PKR 150'),
        'Clawback partial balance (PKR 50 of 200) deducts 50, leaves balance 0, records PKR 150 deficit note, deactivates coupon, and cancels referral'
      );
    }

    // 11.2: Zero balance (wallet PKR 0, reward PKR 200)
    {
      const { referrerId, orderId, refId, adminId } = seedApprovedCancellationCase(0);
      const res = await cancelReferralInternal(orderId.toString(), undefined, adminId.toString());
      const debits = walletTxs.filter((t) => t.type === 'debit');
      assert(
        res.success &&
          users.get(referrerId.toString())!.walletBalance === 0 &&
          referrals[0].status === ReferralStatus.CANCELLED &&
          coupons[0].isActive === false &&
          debits.length === 1 &&
          debits[0].referenceId === `REF-CANCEL-${refId.toString()}` &&
          debits[0].amount === 0 &&
          debits[0].balanceAfter === 0 &&
          debits[0].description.includes('PKR 200 uncollected deficit'),
        'Clawback zero balance (PKR 0 of 200) records zero-amount deficit audit tx, deactivates coupon, and cancels referral'
      );
    }

    // 11.3: Forced zero-amount audit WalletTransaction.create() failure aborts TX and keeps referral APPROVED
    {
      const { referrerId, orderId, adminId } = seedApprovedCancellationCase(0);
      forceWalletTxCreateFailure = true;
      restoreSnapshotOnAbort = true;
      const res = await cancelReferralInternal(orderId.toString(), undefined, adminId.toString());
      assert(
        !res.success &&
          users.get(referrerId.toString())!.walletBalance === 0 &&
          referrals[0].status === ReferralStatus.APPROVED &&
          coupons[0].isActive === true &&
          walletTxs.filter((t) => t.type === 'debit').length === 0,
        'Forced zero-amount audit WalletTransaction.create failure aborts cancellation and leaves referral APPROVED'
      );

      // Also verify parent-session caller receives thrown error so outer transaction aborts
      let parentThrew = false;
      const fakeParentSession = {
        inTransaction: () => true,
      } as unknown as mongoose.ClientSession;
      try {
        await cancelReferralInternal(orderId.toString(), fakeParentSession, adminId.toString());
      } catch {
        parentThrew = true;
      }
      assert(
        parentThrew && referrals[0].status === ReferralStatus.APPROVED && coupons[0].isActive === true,
        'Forced zero-amount audit failure rethrows to parent session so outer transaction aborts'
      );
      forceWalletTxCreateFailure = false;
      restoreSnapshotOnAbort = false;
    }

    // 11.4: Existing REF-CANCEL debit followed by increased wallet balance (partial and zero-amount)
    for (const priorAmount of [50, 0]) {
      const { referrerId, orderId, refId, adminId } = seedApprovedCancellationCase(200);
      walletTxs.push({
        _id: new Types.ObjectId(),
        userId: referrerId,
        amount: priorAmount,
        type: 'debit',
        description: `Prior clawback attempt amount ${priorAmount}`,
        referenceId: `REF-CANCEL-${refId.toString()}`,
        balanceAfter: 0,
        status: TransactionStatus.COMPLETED,
      });

      const res = await cancelReferralInternal(orderId.toString(), undefined, adminId.toString());
      const debits = walletTxs.filter((t) => t.type === 'debit');
      assert(
        res.success &&
          users.get(referrerId.toString())!.walletBalance === 200 &&
          referrals[0].status === ReferralStatus.CANCELLED &&
          coupons[0].isActive === false &&
          debits.length === 1 &&
          debits[0].amount === priorAmount,
        `Retry with existing REF-CANCEL debit (amount ${priorAmount}) after balance rose to PKR 200 skips second deduction and finishes cancelling cleanly`
      );
    }

    // 11.4b: Existing REF-CANCEL debit with non-COMPLETED status fails closed
    const invalidClawbackStatuses: Array<{
      label: string;
      status: TransactionStatus | string | undefined;
    }> = [
      { label: 'PENDING', status: TransactionStatus.PENDING },
      { label: 'CANCELLED', status: TransactionStatus.CANCELLED },
      { label: "unexpected ('failed')", status: 'failed' },
      { label: 'missing (undefined)', status: undefined },
    ];
    for (const invalid of invalidClawbackStatuses) {
      const { referrerId, orderId, refId, adminId } = seedApprovedCancellationCase(200);
      walletTxs.push({
        _id: new Types.ObjectId(),
        userId: referrerId,
        amount: 200,
        type: 'debit',
        description: `Non-completed prior clawback (${invalid.label})`,
        referenceId: `REF-CANCEL-${refId.toString()}`,
        balanceAfter: 0,
        status: invalid.status as TransactionStatus,
      });

      const res = await cancelReferralInternal(orderId.toString(), undefined, adminId.toString());
      const debits = walletTxs.filter((t) => t.type === 'debit');
      assert(
        !res.success &&
          users.get(referrerId.toString())!.walletBalance === 200 &&
          referrals[0].status === ReferralStatus.APPROVED &&
          coupons[0].isActive === true &&
          debits.length === 1 &&
          debits[0].status === invalid.status,
        `Existing REF-CANCEL debit with ${invalid.label} status fails closed without cancelling referral, deactivating coupon, changing balance, or adding debits`
      );

      let parentErr: unknown = null;
      const fakeParentSession = {
        inTransaction: () => true,
      } as unknown as mongoose.ClientSession;
      try {
        await cancelReferralInternal(orderId.toString(), fakeParentSession, adminId.toString());
      } catch (err) {
        parentErr = err;
      }
      const debitsAfterParent = walletTxs.filter((t) => t.type === 'debit');
      assert(
        parentErr instanceof Error &&
          parentErr.message.includes('manual reconciliation required') &&
          users.get(referrerId.toString())!.walletBalance === 200 &&
          referrals[0].status === ReferralStatus.APPROVED &&
          coupons[0].isActive === true &&
          debitsAfterParent.length === 1 &&
          debitsAfterParent[0].status === invalid.status,
        `Existing REF-CANCEL debit with ${invalid.label} status propagates reconciliation error to parent session`
      );
    }

    // 11.5: Missing referrer user fails explicitly without cancelling referral
    {
      const { referrerId, orderId, adminId } = seedApprovedCancellationCase(200);
      users.delete(referrerId.toString());
      const res = await cancelReferralInternal(orderId.toString(), undefined, adminId.toString());
      assert(
        !res.success &&
          referrals[0].status === ReferralStatus.APPROVED &&
          coupons[0].isActive === true &&
          walletTxs.filter((t) => t.type === 'debit').length === 0,
        'Missing referrer user aborts cancellation and leaves referral APPROVED'
      );
    }

    // 11.6: Negative, NaN, Infinity, and missing (undefined) legacy walletBalance fail explicitly
    const invalidBalances: Array<{ label: string; value: number | undefined }> = [
      { label: 'negative (-25)', value: -25 },
      { label: 'NaN', value: Number.NaN },
      { label: 'Infinity', value: Number.POSITIVE_INFINITY },
      { label: 'undefined', value: undefined },
    ];
    for (const invalid of invalidBalances) {
      const { referrerId, orderId, adminId } = seedApprovedCancellationCase(invalid.value);
      const res = await cancelReferralInternal(orderId.toString(), undefined, adminId.toString());
      const persistedBalance = users.get(referrerId.toString())!.walletBalance;
      const balanceUnchanged =
        typeof invalid.value === 'number' && Number.isNaN(invalid.value)
          ? Number.isNaN(persistedBalance)
          : persistedBalance === invalid.value;
      assert(
        !res.success &&
          balanceUnchanged &&
          referrals[0].status === ReferralStatus.APPROVED &&
          coupons[0].isActive === true &&
          walletTxs.filter((t) => t.type === 'debit').length === 0,
        `Invalid referrer walletBalance (${invalid.label}) aborts cancellation without coercing to zero`
      );
    }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Unhandled error in referral-reward-engine-test:', err);
  process.exit(1);
});
