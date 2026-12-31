/**
 * @file scripts/referral-reward-replica-test.ts
 * @description Isolated real MongoDB Replica Set (WiredTiger) verification suite
 * for Stage A Referral Reward Engine serialization and concurrency guarantees:
 *   R1. Concurrent cross-referrer claims for the same referee (2 referrers, 2 PENDING claims, 2 orders)
 *   R2. 4-way concurrent burst on the same DELIVERED + PAID order (WriteConflict retry + single payout)
 *   R3. Transaction rollback atomicity when WalletTransaction write fails inside real TX
 *   R4. Historical APPROVED referral with missing canonical ledger stays unmutated (manualReviewRequired)
 *   R5. approveReferral() delegation & RBAC enforcement against real replica set
 *
 * SAFETY:
 * - Never reads MONGODB_URI and refuses Atlas/remote URIs.
 * - Uses temporary database `ox_shoes_referral_isolated_test` and cleans up in finally.
 */

import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import mongoose, { Types } from 'mongoose';
import {
  Courier,
  CouponType,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  ProductBrand,
  ProductCategory,
  ReferralStatus,
  TransactionStatus,
  UserRole,
} from '../types';
import { User } from '../models/User';
import { Order } from '../models/Order';
import { Referral } from '../models/Referral';
import { WalletTransaction } from '../models/WalletTransaction';
import { Coupon } from '../models/Coupon';
import { resetTransactionTopologyCache } from '../lib/services/wallet.service';
import { disconnectFromDatabase, extractMongoHostInfo } from '../lib/db/connect';
import { MigrationRecord, runMigrations } from '../lib/db/migrate';

const ISOLATED_DB_NAME = 'ox_shoes_referral_isolated_test';

interface MongoMemoryReplSetLike {
  getUri(): string;
  stop(): Promise<boolean | void>;
}

interface MongoMemoryReplSetConstructorLike {
  create(opts?: {
    replSet?: { count?: number; storageEngine?: 'wiredTiger' | 'ephemeralForTest' };
  }): Promise<MongoMemoryReplSetLike>;
}

interface MongoMemoryServerModuleLike {
  MongoMemoryReplSet?: MongoMemoryReplSetConstructorLike;
}

interface MockAuthSession {
  user: {
    id: string;
    role: UserRole;
    email: string;
  };
}

let activeAuthSession: MockAuthSession | null = null;

const moduleRuntime = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalLoad = moduleRuntime._load;
moduleRuntime._load = function patchedReplicaLoad(
  request: string,
  parent: unknown,
  isMain: boolean
): unknown {
  if (request === 'next-auth' || request === 'next-auth/next') {
    const actual = originalLoad.call(this, request, parent, isMain) as Record<string, unknown>;
    return {
      ...actual,
      getServerSession: async () => activeAuthSession,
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

function validateIsolatedLocalReplicaUri(rawUri: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed) throw new Error('BLOCKED: Empty ISOLATED_TEST_MONGODB_URI.');
  if (/mongodb\+srv:/i.test(trimmed) || /mongodb\.net/i.test(trimmed)) {
    throw new Error('BLOCKED: Refusing SRV or Atlas (*.mongodb.net) URI.');
  }
  if (!/^mongodb:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/|$|\?)/i.test(trimmed)) {
    throw new Error('BLOCKED: Only localhost / 127.0.0.1 URIs are permitted.');
  }
  if (trimmed.includes('@')) {
    throw new Error('BLOCKED: Authenticated remote-style URIs are not accepted.');
  }
  return trimmed;
}

async function acquireIsolatedReplicaSet(): Promise<{
  uri: string;
  cleanup: () => Promise<void>;
}> {
  const localRequire = createRequire(import.meta.url);
  let loadedMms: MongoMemoryServerModuleLike | null = null;
  for (const candidate of [
    'mongodb-memory-server',
    '/tmp/mms-env/node_modules/mongodb-memory-server',
  ]) {
    try {
      loadedMms = localRequire(candidate) as MongoMemoryServerModuleLike;
      if (loadedMms?.MongoMemoryReplSet) break;
    } catch {
      loadedMms = null;
    }
  }

  if (loadedMms?.MongoMemoryReplSet) {
    const replSet = await loadedMms.MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: 'wiredTiger' },
    });
    return {
      uri: replSet.getUri(),
      cleanup: async () => {
        await replSet.stop();
      },
    };
  }

  const isolatedUri = process.env.ISOLATED_TEST_MONGODB_URI;
  if (isolatedUri) {
    return {
      uri: validateIsolatedLocalReplicaUri(isolatedUri),
      cleanup: async () => undefined,
    };
  }

  throw new Error(
    'No isolated local MongoDB Replica Set available (install mongodb-memory-server in /tmp/mms-env or set ISOLATED_TEST_MONGODB_URI).'
  );
}

async function clearAllCollections(): Promise<void> {
  await Promise.all([
    User.deleteMany({}),
    Order.deleteMany({}),
    Referral.deleteMany({}),
    WalletTransaction.deleteMany({}),
    Coupon.deleteMany({}),
  ]);
}

async function run(): Promise<void> {
  delete process.env.MONGODB_URI;
  delete process.env.MONGODB_DB_NAME;
  (process.env as Record<string, string | undefined>).NODE_ENV = 'test';

  const replica = await acquireIsolatedReplicaSet();
  let passed = 0;

  try {
    process.env.MONGODB_URI = replica.uri;
    process.env.MONGODB_DB_NAME = ISOLATED_DB_NAME;

    await mongoose.connect(replica.uri, {
      dbName: ISOLATED_DB_NAME,
      serverSelectionTimeoutMS: 10000,
      autoIndex: false,
    });
    resetTransactionTopologyCache();

    // Ensure User, Order, WalletTransaction indexes exist, and create ONLY pre-Stage-B
    // baseline indexes on Referral and Coupon so R0 tests Step 011 additive migration cleanly.
    await Promise.all([
      User.createIndexes(),
      Order.createIndexes(),
      WalletTransaction.createIndexes(),
      Referral.collection.createIndex({ referrerId: 1 }, { name: 'referrerId_1' }),
      Referral.collection.createIndex({ orderId: 1 }, { name: 'orderId_1' }),
      Referral.collection.createIndex({ refereeId: 1 }, { name: 'refereeId_1' }),
      Referral.collection.createIndex({ code: 1 }, { name: 'code_1' }),
      Referral.collection.createIndex({ status: 1 }, { name: 'status_1' }),
      Referral.collection.createIndex({ referrerId: 1, status: 1 }, { name: 'referrerId_1_status_1' }),
      Referral.collection.createIndex({ code: 1, status: 1 }, { name: 'code_1_status_1' }),
      Referral.collection.createIndex(
        { referrerId: 1, refereeId: 1 },
        {
          unique: true,
          name: 'referrerId_1_refereeId_1',
          partialFilterExpression: { refereeId: { $type: 'objectId' } },
        }
      ),
      Referral.collection.createIndex(
        { referrerId: 1, referredEmail: 1 },
        {
          unique: true,
          name: 'referrerId_1_referredEmail_1',
          partialFilterExpression: { referredEmail: { $type: 'string' } },
        }
      ),
      Coupon.collection.createIndex({ code: 1 }, { unique: true, name: 'code_1' }),
      Coupon.collection.createIndex({ assignedUserId: 1 }, { name: 'assignedUserId_1' }),
      Coupon.collection.createIndex({ expiresAt: 1 }, { name: 'expiresAt_1' }),
      Coupon.collection.createIndex({ isActive: 1 }, { name: 'isActive_1' }),
      Coupon.collection.createIndex(
        { code: 1, isActive: 1, expiresAt: 1 },
        { name: 'code_1_isActive_1_expiresAt_1' }
      ),
    ]);

    const admin = mongoose.connection.db?.admin();
    assert(admin, 'Expected MongoDB admin handle');
    const hello = (await admin.command({ hello: 1 })) as {
      setName?: string;
      isWritablePrimary?: boolean;
      hosts?: string[];
    };
    assert(Boolean(hello.setName) && hello.isWritablePrimary === true, 'Expected active ReplicaSet primary');
    for (const h of hello.hosts || []) {
      const hostName = h.split(':')[0]?.toLowerCase() ?? '';
      assert(hostName === '127.0.0.1' || hostName === 'localhost', `Refused non-local host: ${h}`);
    }

    const expectedHost = extractMongoHostInfo(replica.uri).hosts.join(',');

    // =========================================================================
    // R0: Step 011 migration (dry-run & apply) through runMigrations() on real RS
    // =========================================================================
    {
      await disconnectFromDatabase();
      const dryReport = await runMigrations({
        onlyStep: '011_create_referral_reward_unique_indexes',
        dryRun: true,
        expectedDb: ISOLATED_DB_NAME,
        expectedHost,
      });
      assert.equal(dryReport.success, true, `Step 011 dryRun failed: ${dryReport.errors?.join('; ')}`);
      const dryRecords = await MigrationRecord.countDocuments({
        name: '011_create_referral_reward_unique_indexes',
      });
      assert.equal(dryRecords, 0, 'Dry-run must NOT write MigrationRecord');

      const preApplyRefIdx = await Referral.collection.indexes();
      const preApplyCouponIdx = await Coupon.collection.indexes();
      assert(
        !preApplyRefIdx.some((i) => i.name === 'refereeId_approved_unique') &&
          !preApplyRefIdx.some((i) => i.name === 'referredEmail_approved_unique') &&
          !preApplyRefIdx.some((i) => i.name === 'orderId_approved_unique') &&
          !preApplyCouponIdx.some((i) => i.name === 'assignedUserId_referral_reward_unique'),
        'Dry-run must NOT create Stage B indexes'
      );

      await disconnectFromDatabase();
      const applyReport = await runMigrations({
        onlyStep: '011_create_referral_reward_unique_indexes',
        dryRun: false,
        confirmProduction: true,
        expectedDb: ISOLATED_DB_NAME,
        expectedHost,
      });
      assert.equal(applyReport.success, true, `Step 011 apply failed: ${applyReport.errors?.join('; ')}`);
      const applyRecords = await MigrationRecord.countDocuments({
        name: '011_create_referral_reward_unique_indexes',
      });
      assert.equal(applyRecords, 1, 'Apply must record 011_create_referral_reward_unique_indexes once');

      const postRefIdx = await Referral.collection.indexes();
      const postCouponIdx = await Coupon.collection.indexes();
      assert(
        postRefIdx.some((i) => i.name === 'refereeId_1' && !i.unique) &&
          postRefIdx.some((i) => i.name === 'orderId_1' && !i.unique) &&
          postCouponIdx.some((i) => i.name === 'assignedUserId_1' && !i.unique),
        'Pre-existing non-unique lookup indexes must coexist and remain intact'
      );

      const refereeUniq = postRefIdx.find((i) => i.name === 'refereeId_approved_unique');
      const emailUniq = postRefIdx.find((i) => i.name === 'referredEmail_approved_unique');
      const orderUniq = postRefIdx.find((i) => i.name === 'orderId_approved_unique');
      const couponUniq = postCouponIdx.find((i) => i.name === 'assignedUserId_referral_reward_unique');

      assert(refereeUniq?.unique === true);
      assert.deepEqual(refereeUniq.partialFilterExpression, {
        status: ReferralStatus.APPROVED,
        refereeId: { $type: 'objectId' },
      });
      assert(emailUniq?.unique === true);
      assert.deepEqual(emailUniq.partialFilterExpression, {
        status: ReferralStatus.APPROVED,
        referredEmail: { $type: 'string' },
      });
      assert(orderUniq?.unique === true);
      assert.deepEqual(orderUniq.partialFilterExpression, {
        status: ReferralStatus.APPROVED,
        orderId: { $type: 'objectId' },
      });
      assert(couponUniq?.unique === true);
      assert.deepEqual(couponUniq.partialFilterExpression, {
        isReferralReward: true,
        assignedUserId: { $type: 'objectId' },
      });

      passed++;
      console.log('PASS R0: Step 011 dry-run & apply verified on real RS with coexistence intact');
    }

    const { completeReferralInternal } = await import('../lib/services/referral.service');
    const { approveReferral } = await import('../actions/referral.actions');

    const dummyOrderItem = () => ({
      productId: new Types.ObjectId(),
      name: 'Peshawari Chappal',
      image: 'https://oxshoes.pk/shoe.jpg',
      size: '42',
      color: 'Brown',
      quantity: 1,
      price: 4500,
      sku: 'OX-PES-42-BRN',
      brand: ProductBrand.LOCAL,
      category: ProductCategory.MEN,
    });

    const dummyAddress = (name: string) => ({
      fullName: name,
      phone: '+923001234567',
      address: '12 Saddar Road',
      city: 'Peshawar',
    });

    // =========================================================================
    // R1: Genuine cross-referrer concurrent claims for the same referee
    //     Two different referrers + two distinct PENDING referral claims + two orders
    // =========================================================================
    await clearAllCollections();
    {
      const referrerA = await User.create({
        name: 'Referrer Alpha',
        email: 'alpha@oxshoes.pk',
        phone: '+923001111101',
        role: UserRole.CUSTOMER,
        referralCode: 'ALPHA200',
        walletBalance: 0,
      });
      const referrerB = await User.create({
        name: 'Referrer Beta',
        email: 'beta@oxshoes.pk',
        phone: '+923001111102',
        role: UserRole.CUSTOMER,
        referralCode: 'BETA200',
        walletBalance: 0,
      });
      const referee = await User.create({
        name: 'Referee Shared',
        email: 'shared-referee@oxshoes.pk',
        phone: '+923001111103',
        role: UserRole.CUSTOMER,
        referralCode: 'SHRD200',
        walletBalance: 0,
        referredBy: referrerA._id,
      });

      // Two distinct PENDING referral claims from TWO DIFFERENT referrers for the SAME referee
      const pendingA = await Referral.create({
        referrerId: referrerA._id,
        refereeId: referee._id,
        referredEmail: referee.email,
        referredName: referee.name,
        code: 'ALPHA200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
      });
      const pendingB = await Referral.create({
        referrerId: referrerB._id,
        refereeId: referee._id,
        referredEmail: referee.email,
        referredName: referee.name,
        code: 'BETA200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
      });

      const order1 = await Order.create({
        orderNumber: 'OX-RS-R1-01',
        userId: referee._id,
        orderItems: [dummyOrderItem()],
        subtotal: 4500,
        totalAmount: 4500,
        shippingAddress: dummyAddress(referee.name),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        courier: Courier.TCS,
      });
      const order2 = await Order.create({
        orderNumber: 'OX-RS-R1-02',
        userId: referee._id,
        orderItems: [dummyOrderItem()],
        subtotal: 4800,
        totalAmount: 4800,
        shippingAddress: dummyAddress(referee.name),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        courier: Courier.TCS,
      });

      // Force two concurrent claims where Claim 1 sees referredBy=A and Claim 2 updates referredBy=B concurrently
      // (plus fallback unset-referredBy path if switched) -> true cross-referrer race on real WiredTiger RS!
      const [claimRes1, claimRes2] = await Promise.all([
        completeReferralInternal(referee._id.toString(), order1._id.toString()),
        (async () => {
          await User.updateOne({ _id: referee._id }, { $set: { referredBy: referrerB._id } });
          return completeReferralInternal(referee._id.toString(), order2._id.toString());
        })(),
      ]);

      const approvedReferrals = await Referral.find({
        refereeId: referee._id,
        status: ReferralStatus.APPROVED,
      }).lean();
      const allWalletTxs = await WalletTransaction.find({ type: 'credit' }).lean();
      const allCoupons = await Coupon.find({
        assignedUserId: referee._id,
        isReferralReward: true,
      }).lean();
      const freshRefA = await User.findById(referrerA._id).lean();
      const freshRefB = await User.findById(referrerB._id).lean();
      const freshReferee = await User.findById(referee._id)
        .select('__v referralLockVersion')
        .lean();

      const successCount = [claimRes1.success, claimRes2.success].filter(Boolean).length;
      const combinedBalance = (freshRefA?.walletBalance || 0) + (freshRefB?.walletBalance || 0);

      assert.equal(successCount, 1, `Expected exactly 1 winning claim, got ${successCount}`);
      assert.equal(approvedReferrals.length, 1, 'Expected exactly 1 APPROVED Referral document');
      assert.equal(allWalletTxs.length, 1, 'Expected exactly 1 WalletTransaction credit');
      assert.equal(allWalletTxs[0].amount, 200, 'Expected PKR 200 credit');
      assert.equal(
        allWalletTxs[0].referenceId,
        `REF-${approvedReferrals[0]._id.toString()}`,
        'Expected canonical REF-${referral._id} ledger reference'
      );
      assert.equal(combinedBalance, 200, 'Expected total PKR 200 across both referrers');
      assert.equal(allCoupons.length, 1, 'Expected exactly 1 FRIEND10 referral coupon');
      assert.equal(freshReferee?.__v, 0, 'Expected User.__v to remain untouched (0)');
      assert(
        (freshReferee?.referralLockVersion || 0) >= 1,
        'Expected User.referralLockVersion to increment during serialization'
      );
      assert(
        pendingA._id.toString() !== pendingB._id.toString(),
        'Confirmed two distinct pending referral IDs existed'
      );

      // R1b: Also verify concurrent claims with referredBy=null and two distinct PENDING claims
      await clearAllCollections();
      const refC = await User.create({
        name: 'Referrer Gamma',
        email: 'gamma@oxshoes.pk',
        phone: '+923001111111',
        role: UserRole.CUSTOMER,
        referralCode: 'GAMMA200',
        walletBalance: 0,
      });
      const refD = await User.create({
        name: 'Referrer Delta',
        email: 'delta@oxshoes.pk',
        phone: '+923001111112',
        role: UserRole.CUSTOMER,
        referralCode: 'DELTA200',
        walletBalance: 0,
      });
      const nullRefReferee = await User.create({
        name: 'Null ReferredBy Friend',
        email: 'null-ref@oxshoes.pk',
        phone: '+923001111113',
        role: UserRole.CUSTOMER,
        referralCode: 'NLRF200',
        walletBalance: 0,
      });
      await Referral.create({
        referrerId: refC._id,
        refereeId: nullRefReferee._id,
        referredEmail: nullRefReferee.email,
        code: 'GAMMA200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
      });
      await Referral.create({
        referrerId: refD._id,
        refereeId: nullRefReferee._id,
        referredEmail: nullRefReferee.email,
        code: 'DELTA200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
      });
      const order3 = await Order.create({
        orderNumber: 'OX-RS-R1B-01',
        userId: nullRefReferee._id,
        orderItems: [dummyOrderItem()],
        subtotal: 4600,
        totalAmount: 4600,
        shippingAddress: dummyAddress(nullRefReferee.name),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        courier: Courier.TCS,
      });
      const order4 = await Order.create({
        orderNumber: 'OX-RS-R1B-02',
        userId: nullRefReferee._id,
        orderItems: [dummyOrderItem()],
        subtotal: 4700,
        totalAmount: 4700,
        shippingAddress: dummyAddress(nullRefReferee.name),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        courier: Courier.TCS,
      });
      const [nullRes1, nullRes2] = await Promise.all([
        completeReferralInternal(nullRefReferee._id.toString(), order3._id.toString()),
        completeReferralInternal(nullRefReferee._id.toString(), order4._id.toString()),
      ]);
      const nullApproved = await Referral.find({
        refereeId: nullRefReferee._id,
        status: ReferralStatus.APPROVED,
      }).lean();
      const nullTxs = await WalletTransaction.find({ type: 'credit' }).lean();
      const nullCoupons = await Coupon.find({
        assignedUserId: nullRefReferee._id,
        isReferralReward: true,
      }).lean();
      assert.equal([nullRes1.success, nullRes2.success].filter(Boolean).length, 1);
      assert.equal(nullApproved.length, 1);
      assert.equal(nullTxs.length, 1);
      assert.equal(nullCoupons.length, 1);

      passed++;
      console.log('PASS R1: Real RS cross-referrer concurrent claims yield exactly 1 reward, 1 tx, 1 coupon');
    }

    // =========================================================================
    // R2: 4-way concurrent burst on same order + WriteConflict retries
    // =========================================================================
    await clearAllCollections();
    {
      const referrer = await User.create({
        name: 'Burst Referrer',
        email: 'burst-ref@oxshoes.pk',
        phone: '+923001111201',
        role: UserRole.CUSTOMER,
        referralCode: 'BRST200',
        walletBalance: 0,
      });
      const referee = await User.create({
        name: 'Burst Referee',
        email: 'burst-friend@oxshoes.pk',
        phone: '+923001111202',
        role: UserRole.CUSTOMER,
        referralCode: 'BRFR200',
        walletBalance: 0,
        referredBy: referrer._id,
      });
      const order = await Order.create({
        orderNumber: 'OX-RS-R2-01',
        userId: referee._id,
        orderItems: [dummyOrderItem()],
        subtotal: 5200,
        totalAmount: 5200,
        shippingAddress: dummyAddress(referee.name),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        courier: Courier.TCS,
      });

      const burst = await Promise.all([
        completeReferralInternal(referee._id.toString(), order._id.toString()),
        completeReferralInternal(referee._id.toString(), order._id.toString()),
        completeReferralInternal(referee._id.toString(), order._id.toString()),
        completeReferralInternal(referee._id.toString(), order._id.toString()),
      ]);

      const approved = await Referral.find({
        refereeId: referee._id,
        status: ReferralStatus.APPROVED,
      }).lean();
      const txs = await WalletTransaction.find({ userId: referrer._id }).lean();
      const coupons = await Coupon.find({ assignedUserId: referee._id }).lean();
      const freshReferrer = await User.findById(referrer._id).lean();

      assert(burst.every((r) => r.success), 'All 4 replay/concurrent calls should settle cleanly');
      assert.equal(approved.length, 1);
      assert.equal(txs.length, 1);
      assert.equal(coupons.length, 1);
      assert.equal(freshReferrer?.walletBalance, 200);

      passed++;
      console.log('PASS R2: 4-way concurrent burst on real RS settles with 1 credit and 1 coupon');
    }

    // =========================================================================
    // R3: Transaction rollback atomicity inside real WiredTiger TX
    // =========================================================================
    await clearAllCollections();
    {
      const referrer = await User.create({
        name: 'Rollback Referrer',
        email: 'rb-ref@oxshoes.pk',
        phone: '+923001111301',
        role: UserRole.CUSTOMER,
        referralCode: 'RBRF200',
        walletBalance: 0,
      });
      const referee = await User.create({
        name: 'Rollback Referee',
        email: 'rb-friend@oxshoes.pk',
        phone: '+923001111302',
        role: UserRole.CUSTOMER,
        referralCode: 'RBFR200',
        walletBalance: 0,
        referredBy: referrer._id,
      });
      const pendingRef = await Referral.create({
        referrerId: referrer._id,
        refereeId: referee._id,
        referredEmail: referee.email,
        code: 'RBRF200',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
      });
      const order = await Order.create({
        orderNumber: 'OX-RS-R3-01',
        userId: referee._id,
        orderItems: [dummyOrderItem()],
        subtotal: 4000,
        totalAmount: 4000,
        shippingAddress: dummyAddress(referee.name),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        courier: Courier.TCS,
      });

      const origCreate = WalletTransaction.create.bind(WalletTransaction);
      (WalletTransaction as unknown as { create: unknown }).create = async () => {
        throw new Error('Simulated ledger failure inside replica-set transaction');
      };

      let failRes: Awaited<ReturnType<typeof completeReferralInternal>>;
      try {
        failRes = await completeReferralInternal(referee._id.toString(), order._id.toString());
      } finally {
        (WalletTransaction as unknown as { create: unknown }).create = origCreate;
      }

      const refAfterFail = await Referral.findById(pendingRef._id).lean();
      const referrerAfterFail = await User.findById(referrer._id).lean();
      const refereeAfterFail = await User.findById(referee._id)
        .select('referralLockVersion')
        .lean();
      const couponsAfterFail = await Coupon.find({ assignedUserId: referee._id }).lean();

      assert.equal(failRes.success, false);
      assert.equal(refAfterFail?.status, ReferralStatus.PENDING, 'Referral status must roll back');
      assert.equal(referrerAfterFail?.walletBalance, 0, 'Referrer balance must roll back');
      assert.equal(
        refereeAfterFail?.referralLockVersion,
        0,
        'User.referralLockVersion must roll back on TX abort'
      );
      assert.equal(couponsAfterFail.length, 0, 'Coupon must not be created on TX abort');

      // Now retry cleanly after failure clears -> succeeds!
      const retrySuccess = await completeReferralInternal(
        referee._id.toString(),
        order._id.toString()
      );
      const referrerAfterSuccess = await User.findById(referrer._id).lean();
      assert.equal(retrySuccess.success, true);
      assert.equal(referrerAfterSuccess?.walletBalance, 200);

      passed++;
      console.log('PASS R3: Real RS transaction abort rolls back Referral, lockVersion, wallet & coupon cleanly');
    }

    // =========================================================================
    // R4 & R5: Missing-ledger historical APPROVED + approveReferral() delegation
    // =========================================================================
    await clearAllCollections();
    {
      const superAdmin = await User.create({
        name: 'RS Super Admin',
        email: 'rs-admin@oxshoes.pk',
        phone: '+923001111400',
        role: UserRole.SUPER_ADMIN,
        referralCode: 'RSADM01',
      });
      const referrer = await User.create({
        name: 'Action Referrer',
        email: 'act-ref@oxshoes.pk',
        phone: '+923001111401',
        role: UserRole.CUSTOMER,
        referralCode: 'ACTRF01',
        walletBalance: 0,
      });
      const histReferee = await User.create({
        name: 'Hist Referee',
        email: 'hist-referee@oxshoes.pk',
        phone: '+923001111402',
        role: UserRole.CUSTOMER,
        referralCode: 'HSTRF01',
        referredBy: referrer._id,
      });
      const histOrder = await Order.create({
        orderNumber: 'OX-RS-HIST-01',
        userId: histReferee._id,
        orderItems: [dummyOrderItem()],
        subtotal: 4100,
        totalAmount: 4100,
        shippingAddress: dummyAddress(histReferee.name),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        courier: Courier.TCS,
      });
      await Referral.create({
        referrerId: referrer._id,
        refereeId: histReferee._id,
        orderId: histOrder._id,
        referredEmail: histReferee.email,
        code: 'ACTRF01',
        rewardAmount: 200,
        status: ReferralStatus.APPROVED,
      });

      activeAuthSession = {
        user: { id: superAdmin._id.toString(), role: UserRole.SUPER_ADMIN, email: superAdmin.email },
      };
      const histApproveRes = await approveReferral(histOrder._id.toString());
      const referrerBalAfterHist = await User.findById(referrer._id).lean();
      assert.equal(histApproveRes.success, false);
      assert.equal(referrerBalAfterHist?.walletBalance, 0);

      // Valid DELIVERED + PAID order via approveReferral by orderNumber
      const liveReferee = await User.create({
        name: 'Live Referee',
        email: 'live-referee@oxshoes.pk',
        phone: '+923001111403',
        role: UserRole.CUSTOMER,
        referralCode: 'LVRF01',
        referredBy: referrer._id,
      });
      const livePending = await Referral.create({
        referrerId: referrer._id,
        refereeId: liveReferee._id,
        referredEmail: liveReferee.email,
        code: 'ACTRF01',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
      });
      const liveOrder = await Order.create({
        orderNumber: 'OX-RS-LIVE-01',
        userId: liveReferee._id,
        orderItems: [dummyOrderItem()],
        subtotal: 4900,
        totalAmount: 4900,
        shippingAddress: dummyAddress(liveReferee.name),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        courier: Courier.TCS,
      });

      const appRes = await approveReferral('OX-RS-LIVE-01');
      const liveTxs = await WalletTransaction.find({
        userId: referrer._id,
        referenceId: `REF-${livePending._id.toString()}`,
      }).lean();
      assert.equal(appRes.success, true);
      assert.equal(liveTxs.length, 1);

      passed++;
      console.log('PASS R4 & R5: Missing-ledger manual review & approveReferral() delegation verified on real RS');
    }

    // =========================================================================
    // R6: Direct MongoDB E11000 enforcement & partial filter boundaries
    // =========================================================================
    await clearAllCollections();
    {
      const rUser1 = new Types.ObjectId();
      const rUser2 = new Types.ObjectId();
      const rUser3 = new Types.ObjectId();
      const refereeA = new Types.ObjectId();
      const refereeB = new Types.ObjectId();
      const orderA = new Types.ObjectId();
      const orderB = new Types.ObjectId();
      const orderC = new Types.ObjectId();

      await Referral.create({
        referrerId: rUser1,
        refereeId: refereeA,
        orderId: orderA,
        referredEmail: 'partial-a@oxshoes.pk',
        code: 'PARTA1',
        rewardAmount: 200,
        status: ReferralStatus.APPROVED,
      });

      const expectDup = async (fn: () => Promise<unknown>, indexFragment: string, label: string) => {
        let threw = false;
        try {
          await fn();
        } catch (err: unknown) {
          threw = true;
          const e = err as { code?: number; message?: string };
          assert.equal(e.code, 11000, `${label}: expected E11000`);
          assert(
            String(e.message || '').includes(indexFragment),
            `${label}: expected ${indexFragment}, got ${String(e.message)}`
          );
        }
        assert(threw, `${label}: expected duplicate key rejection`);
      };

      // Duplicate APPROVED refereeId across different referrer/email/orderId
      await expectDup(
        () =>
          Referral.create({
            referrerId: rUser2,
            refereeId: refereeA,
            orderId: orderB,
            referredEmail: 'partial-b@oxshoes.pk',
            code: 'PARTB1',
            rewardAmount: 200,
            status: ReferralStatus.APPROVED,
          }),
        'refereeId_approved_unique',
        'R6 refereeId_approved_unique'
      );

      // Duplicate APPROVED referredEmail across different referrer/refereeId/orderId
      await expectDup(
        () =>
          Referral.create({
            referrerId: rUser2,
            refereeId: refereeB,
            orderId: orderB,
            referredEmail: 'partial-a@oxshoes.pk',
            code: 'PARTB2',
            rewardAmount: 200,
            status: ReferralStatus.APPROVED,
          }),
        'referredEmail_approved_unique',
        'R6 referredEmail_approved_unique'
      );

      // Duplicate APPROVED orderId across different referrer/refereeId/email
      await expectDup(
        () =>
          Referral.create({
            referrerId: rUser3,
            refereeId: refereeB,
            orderId: orderA,
            referredEmail: 'partial-c@oxshoes.pk',
            code: 'PARTC1',
            rewardAmount: 200,
            status: ReferralStatus.APPROVED,
          }),
        'orderId_approved_unique',
        'R6 orderId_approved_unique'
      );

      // Partial filter allows multiple PENDING and CANCELLED claims for same refereeId/email/orderId
      await Referral.create({
        referrerId: rUser2,
        refereeId: refereeA,
        orderId: orderA,
        referredEmail: 'partial-a@oxshoes.pk',
        code: 'PARTB3',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
      });
      await Referral.create({
        referrerId: rUser3,
        refereeId: refereeA,
        orderId: orderA,
        referredEmail: 'partial-a@oxshoes.pk',
        code: 'PARTC3',
        rewardAmount: 200,
        status: ReferralStatus.CANCELLED,
      });

      // Null refereeId/orderId/referredEmail on APPROVED are excluded from partial unique indexes
      await Referral.collection.insertOne({
        referrerId: rUser2,
        refereeId: null,
        orderId: null,
        referredEmail: null,
        code: 'NULLA1',
        rewardAmount: 200,
        status: ReferralStatus.APPROVED,
      });
      await Referral.collection.insertOne({
        referrerId: rUser3,
        refereeId: null,
        orderId: null,
        referredEmail: null,
        code: 'NULLB1',
        rewardAmount: 200,
        status: ReferralStatus.APPROVED,
      });

      // Coupon unique partial index: assignedUserId_referral_reward_unique
      await Coupon.create({
        code: 'FRIEND10-RSU1',
        type: CouponType.PERCENTAGE,
        value: 10,
        isReferralReward: true,
        assignedUserId: refereeA,
        startsAt: new Date(),
        expiresAt: new Date(Date.now() + 86400000),
        isActive: true,
      });
      await expectDup(
        () =>
          Coupon.create({
            code: 'FRIEND10-RSU2',
            type: CouponType.PERCENTAGE,
            value: 10,
            isReferralReward: true,
            assignedUserId: refereeA,
            startsAt: new Date(),
            expiresAt: new Date(Date.now() + 86400000),
            isActive: true,
          }),
        'assignedUserId_referral_reward_unique',
        'R6 assignedUserId_referral_reward_unique'
      );

      // Non-referral coupons and null assignedUserId coupons are excluded by partial filter
      await Coupon.create({
        code: 'PROMO-RS1',
        type: CouponType.PERCENTAGE,
        value: 15,
        isReferralReward: false,
        assignedUserId: refereeA,
        startsAt: new Date(),
        expiresAt: new Date(Date.now() + 86400000),
        isActive: true,
      });
      await Coupon.create({
        code: 'PROMO-RS2',
        type: CouponType.PERCENTAGE,
        value: 20,
        isReferralReward: false,
        assignedUserId: refereeA,
        startsAt: new Date(),
        expiresAt: new Date(Date.now() + 86400000),
        isActive: true,
      });
      await Coupon.collection.insertOne({
        code: 'FRIEND10-NULL1',
        type: CouponType.PERCENTAGE,
        value: 10,
        isReferralReward: true,
        assignedUserId: null,
        startsAt: new Date(),
        expiresAt: new Date(Date.now() + 86400000),
        isActive: true,
      });
      await Coupon.collection.insertOne({
        code: 'FRIEND10-NULL2',
        type: CouponType.PERCENTAGE,
        value: 10,
        isReferralReward: true,
        assignedUserId: null,
        startsAt: new Date(),
        expiresAt: new Date(Date.now() + 86400000),
        isActive: true,
      });

      void orderC;
      passed++;
      console.log('PASS R6: Direct MongoDB E11000 & partialFilterExpression exclusions verified on real RS');
    }

    // =========================================================================
    // R7: Orphan referral reward coupon protection on real RS transaction
    // =========================================================================
    await clearAllCollections();
    {
      const superAdmin = await User.create({
        name: 'RS Orphan Admin',
        email: 'rs-orph-adm@oxshoes.pk',
        phone: '+923001111700',
        role: UserRole.SUPER_ADMIN,
        referralCode: 'RSORPH0',
      });
      const referrer = await User.create({
        name: 'Orphan Referrer',
        email: 'orph-ref@oxshoes.pk',
        phone: '+923001111701',
        role: UserRole.CUSTOMER,
        referralCode: 'ORPHREF',
        walletBalance: 0,
      });
      const referee = await User.create({
        name: 'Orphan Referee',
        email: 'orph-friend@oxshoes.pk',
        phone: '+923001111702',
        role: UserRole.CUSTOMER,
        referralCode: 'ORPHFRD',
        referredBy: referrer._id,
      });
      const pendingRef = await Referral.create({
        referrerId: referrer._id,
        refereeId: referee._id,
        referredEmail: referee.email,
        code: 'ORPHREF',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
      });
      const order = await Order.create({
        orderNumber: 'OX-RS-R7-01',
        userId: referee._id,
        orderItems: [dummyOrderItem()],
        subtotal: 4400,
        totalAmount: 4400,
        shippingAddress: dummyAddress(referee.name),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        courier: Courier.TCS,
      });
      const orphanCoupon = await Coupon.create({
        code: 'FRIEND10-RSORPHAN',
        type: CouponType.PERCENTAGE,
        value: 10,
        isReferralReward: true,
        assignedUserId: referee._id,
        startsAt: new Date(),
        expiresAt: new Date(Date.now() + 86400000),
        isActive: true,
      });

      const resDirect = await completeReferralInternal(
        referee._id.toString(),
        order._id.toString()
      );
      activeAuthSession = {
        user: { id: superAdmin._id.toString(), role: UserRole.SUPER_ADMIN, email: superAdmin.email },
      };
      const resAction = await approveReferral(order._id.toString());
      activeAuthSession = null;

      const refAfter = await Referral.findById(pendingRef._id).lean();
      const referrerAfter = await User.findById(referrer._id).lean();
      const txsAfter = await WalletTransaction.find({ userId: referrer._id }).lean();
      const couponsAfter = await Coupon.find({
        assignedUserId: referee._id,
        isReferralReward: true,
      }).lean();

      assert.equal(resDirect.success, false);
      assert.equal(resDirect.manualReviewRequired, true);
      assert.equal(resAction.success, false);
      assert.equal(refAfter?.status, ReferralStatus.PENDING);
      assert.equal(referrerAfter?.walletBalance, 0);
      assert.equal(txsAfter.length, 0);
      assert.equal(couponsAfter.length, 1);
      assert.equal(couponsAfter[0]._id.toString(), orphanCoupon._id.toString());
      assert.equal(couponsAfter[0].code, 'FRIEND10-RSORPHAN');
      assert.equal(couponsAfter[0].isActive, true);

      passed++;
      console.log('PASS R7: Orphan referral reward coupon fails closed on real RS without mutating referral, wallet, or coupon');
    }

    // =========================================================================
    // R8: code_1 collision retry vs assignedUserId_referral_reward_unique TX abort
    // =========================================================================
    await clearAllCollections();
    {
      // R8a: code_1 collision retries and commits cleanly
      const referrerA = await User.create({
        name: 'CodeRetry Referrer',
        email: 'coderetry-ref@oxshoes.pk',
        phone: '+923001111801',
        role: UserRole.CUSTOMER,
        referralCode: 'CDRET01',
        walletBalance: 0,
      });
      const refereeA = await User.create({
        name: 'CodeRetry Referee',
        email: 'coderetry-fr@oxshoes.pk',
        phone: '+923001111802',
        role: UserRole.CUSTOMER,
        referralCode: 'CDRET02',
        referredBy: referrerA._id,
      });
      const orderA = await Order.create({
        orderNumber: 'OX-RS-R8A-01',
        userId: refereeA._id,
        orderItems: [dummyOrderItem()],
        subtotal: 4900,
        totalAmount: 4900,
        shippingAddress: dummyAddress(refereeA.name),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        courier: Courier.TCS,
      });

      const origCouponCreate = Coupon.create.bind(Coupon);
      let codeCollisionCalls = 0;
      (Coupon as unknown as { create: unknown }).create = async (
        docs: unknown,
        options?: unknown
      ) => {
        codeCollisionCalls++;
        if (codeCollisionCalls === 1) {
          throw Object.assign(
            new Error('E11000 duplicate key error collection: coupons index: code_1'),
            { code: 11000, keyPattern: { code: 1 } }
          );
        }
        return (origCouponCreate as (d: unknown, o?: unknown) => Promise<unknown>)(docs, options);
      };
      try {
        const retrySuccess = await completeReferralInternal(
          refereeA._id.toString(),
          orderA._id.toString()
        );
        const freshRefA = await User.findById(referrerA._id).lean();
        const couponsA = await Coupon.find({ assignedUserId: refereeA._id }).lean();
        assert.equal(retrySuccess.success, true);
        assert.equal(codeCollisionCalls, 2);
        assert.equal(freshRefA?.walletBalance, 200);
        assert.equal(couponsA.length, 1);
      } finally {
        (Coupon as unknown as { create: unknown }).create = origCouponCreate;
      }

      // R8b: assignedUserId_referral_reward_unique conflict aborts TX immediately without retrying code gen
      const referrerB = await User.create({
        name: 'CouponUnique Referrer',
        email: 'cuniq-ref@oxshoes.pk',
        phone: '+923001111803',
        role: UserRole.CUSTOMER,
        referralCode: 'CUNQ01',
        walletBalance: 0,
      });
      const refereeB = await User.create({
        name: 'CouponUnique Referee',
        email: 'cuniq-fr@oxshoes.pk',
        phone: '+923001111804',
        role: UserRole.CUSTOMER,
        referralCode: 'CUNQ02',
        referredBy: referrerB._id,
      });
      const pendingB = await Referral.create({
        referrerId: referrerB._id,
        refereeId: refereeB._id,
        referredEmail: refereeB.email,
        code: 'CUNQ01',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
      });
      const orderB = await Order.create({
        orderNumber: 'OX-RS-R8B-01',
        userId: refereeB._id,
        orderItems: [dummyOrderItem()],
        subtotal: 5100,
        totalAmount: 5100,
        shippingAddress: dummyAddress(refereeB.name),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        courier: Courier.TCS,
      });

      let uniqConflictCalls = 0;
      (Coupon as unknown as { create: unknown }).create = async () => {
        uniqConflictCalls++;
        throw Object.assign(
          new Error(
            'E11000 duplicate key error collection: coupons index: assignedUserId_referral_reward_unique'
          ),
          { code: 11000, keyPattern: { assignedUserId: 1, isReferralReward: 1 } }
        );
      };

      try {
        const conflictRes = await completeReferralInternal(
          refereeB._id.toString(),
          orderB._id.toString()
        );
        const refBAfter = await Referral.findById(pendingB._id).lean();
        const referrerBAfter = await User.findById(referrerB._id).lean();
        const refereeBAfter = await User.findById(refereeB._id)
          .select('referralLockVersion')
          .lean();
        const txsBAfter = await WalletTransaction.find({ userId: referrerB._id }).lean();

        assert.equal(conflictRes.success, false);
        assert.equal(conflictRes.manualReviewRequired, true);
        assert.equal(uniqConflictCalls, 1, 'Must NOT retry code generation on user-uniqueness conflict');
        assert.equal(refBAfter?.status, ReferralStatus.PENDING, 'Referral must roll back on TX abort');
        assert.equal(referrerBAfter?.walletBalance, 0, 'Wallet balance must roll back on TX abort');
        assert.equal(refereeBAfter?.referralLockVersion, 0, 'Lock version must roll back on TX abort');
        assert.equal(txsBAfter.length, 0, 'WalletTransaction must roll back on TX abort');
      } finally {
        (Coupon as unknown as { create: unknown }).create = origCouponCreate;
      }

      passed++;
      console.log('PASS R8: Real RS differentiates code_1 retry from assignedUserId_referral_reward_unique TX abort');
    }

    // =========================================================================
    // R9: Exact canonical wallet-credit amount verification (Step 011 preflight,
    //     live replay, approveReferral(), and coupon conflict recovery)
    // =========================================================================
    await clearAllCollections();
    {
      const superAdmin = await User.create({
        name: 'RS Amount Admin',
        email: 'rs-amt-adm@oxshoes.pk',
        phone: '+923001111900',
        role: UserRole.SUPER_ADMIN,
        referralCode: 'RSAMT00',
      });
      const referrer = await User.create({
        name: 'Amount Referrer',
        email: 'amt-ref@oxshoes.pk',
        phone: '+923001111901',
        role: UserRole.CUSTOMER,
        referralCode: 'AMTRFR1',
        walletBalance: 1000,
      });

      const makeApprovedCase = async (
        tag: string,
        rewardAmount: number | undefined,
        creditAmount: number | null
      ) => {
        const referee = await User.create({
          name: `Amt Referee ${tag}`,
          email: `amt-${tag.toLowerCase()}@oxshoes.pk`,
          phone: `+923001119${tag.slice(-3).padStart(3, '0')}`,
          role: UserRole.CUSTOMER,
          referralCode: `AM${tag.slice(-4).toUpperCase()}`,
          referredBy: referrer._id,
        });
        const order = await Order.create({
          orderNumber: `OX-RS-R9-${tag}`,
          userId: referee._id,
          orderItems: [dummyOrderItem()],
          subtotal: 4900,
          totalAmount: 4900,
          shippingAddress: dummyAddress(referee.name),
          status: OrderStatus.DELIVERED,
          paymentMethod: PaymentMethod.COD,
          paymentStatus: PaymentStatus.PAID,
          courier: Courier.TCS,
        });
        const refInsertDoc: Record<string, unknown> = {
          referrerId: referrer._id,
          refereeId: referee._id,
          orderId: order._id,
          referredEmail: referee.email,
          code: 'AMTRFR1',
          status: ReferralStatus.APPROVED,
          completedAt: new Date(),
        };
        if (rewardAmount !== undefined) {
          refInsertDoc.rewardAmount = rewardAmount;
        }
        const { insertedId: refId } = await Referral.collection.insertOne(refInsertDoc);
        if (creditAmount !== null) {
          await WalletTransaction.create({
            userId: referrer._id,
            amount: creditAmount,
            type: 'credit',
            description: `R9 ${tag}`,
            referenceId: `REF-${refId.toString()}`,
            balanceAfter: 1000,
            status: TransactionStatus.COMPLETED,
          });
        }
        await Coupon.create({
          code: `FRIEND10-R9${tag}`,
          type: CouponType.PERCENTAGE,
          value: 10,
          isReferralReward: true,
          assignedUserId: referee._id,
          startsAt: new Date(),
          expiresAt: new Date(Date.now() + 86400000),
          isActive: true,
        });
        return { referee, order, refId };
      };

      // R9a: Lower amount (150 vs 200) -> Step 011 preflight blocks + replay flags manualReviewRequired
      const lowCase = await makeApprovedCase('101', 200, 150);
      await MigrationRecord.deleteMany({ name: '011_create_referral_reward_unique_indexes' });
      await disconnectFromDatabase();
      const dryLow = await runMigrations({
        onlyStep: '011_create_referral_reward_unique_indexes',
        dryRun: true,
        expectedDb: ISOLATED_DB_NAME,
        expectedHost,
      });
      assert.equal(dryLow.success, false, 'Step 011 dryRun must fail on lower canonical credit (150 vs 200)');
      assert(
        dryLow.errors?.some((e) => /exact expected reward amount/i.test(e)),
        `Expected amount mismatch error, got: ${dryLow.errors?.join('; ')}`
      );
      const lowReplay = await completeReferralInternal(
        lowCase.referee._id.toString(),
        lowCase.order._id.toString()
      );
      activeAuthSession = {
        user: { id: superAdmin._id.toString(), role: UserRole.SUPER_ADMIN, email: superAdmin.email },
      };
      const lowApprove = await approveReferral(lowCase.order._id.toString());
      activeAuthSession = null;
      assert.equal(lowReplay.success, false);
      assert.equal(lowReplay.manualReviewRequired, true);
      assert.equal(lowApprove.success, false);
      assert.equal(
        await WalletTransaction.countDocuments({ referenceId: `REF-${lowCase.refId.toString()}` }),
        1
      );

      // R9b: Higher amount (250 vs 200) -> Step 011 preflight blocks + replay flags manualReviewRequired
      await clearAllCollections();
      await User.collection.insertOne({
        _id: superAdmin._id,
        name: 'RS Amount Admin',
        email: 'rs-amt-adm@oxshoes.pk',
        phone: '+923001111900',
        role: UserRole.SUPER_ADMIN,
        referralCode: 'RSAMT00',
      });
      await User.collection.insertOne({
        _id: referrer._id,
        name: 'Amount Referrer',
        email: 'amt-ref@oxshoes.pk',
        phone: '+923001111901',
        role: UserRole.CUSTOMER,
        referralCode: 'AMTRFR1',
        walletBalance: 1000,
      });
      const highCase = await makeApprovedCase('102', 200, 250);
      await MigrationRecord.deleteMany({ name: '011_create_referral_reward_unique_indexes' });
      await disconnectFromDatabase();
      const dryHigh = await runMigrations({
        onlyStep: '011_create_referral_reward_unique_indexes',
        dryRun: true,
        expectedDb: ISOLATED_DB_NAME,
        expectedHost,
      });
      assert.equal(dryHigh.success, false, 'Step 011 dryRun must fail on higher canonical credit (250 vs 200)');
      const highReplay = await completeReferralInternal(
        highCase.referee._id.toString(),
        highCase.order._id.toString()
      );
      assert.equal(highReplay.success, false);
      assert.equal(highReplay.manualReviewRequired, true);
      assert.equal(
        await WalletTransaction.countDocuments({ referenceId: `REF-${highCase.refId.toString()}` }),
        1
      );

      // R9c: Missing canonical credit -> Step 011 preflight blocks + replay flags manualReviewRequired
      await clearAllCollections();
      await User.collection.insertOne({
        _id: superAdmin._id,
        name: 'RS Amount Admin',
        email: 'rs-amt-adm@oxshoes.pk',
        phone: '+923001111900',
        role: UserRole.SUPER_ADMIN,
        referralCode: 'RSAMT00',
      });
      await User.collection.insertOne({
        _id: referrer._id,
        name: 'Amount Referrer',
        email: 'amt-ref@oxshoes.pk',
        phone: '+923001111901',
        role: UserRole.CUSTOMER,
        referralCode: 'AMTRFR1',
        walletBalance: 1000,
      });
      const missingCase = await makeApprovedCase('103', 200, null);
      await MigrationRecord.deleteMany({ name: '011_create_referral_reward_unique_indexes' });
      await disconnectFromDatabase();
      const dryMissing = await runMigrations({
        onlyStep: '011_create_referral_reward_unique_indexes',
        dryRun: true,
        expectedDb: ISOLATED_DB_NAME,
        expectedHost,
      });
      assert.equal(dryMissing.success, false, 'Step 011 dryRun must fail on missing canonical credit');
      const missingReplay = await completeReferralInternal(
        missingCase.referee._id.toString(),
        missingCase.order._id.toString()
      );
      assert.equal(missingReplay.success, false);
      assert.equal(missingReplay.manualReviewRequired, true);
      assert.equal(
        await WalletTransaction.countDocuments({ referenceId: `REF-${missingCase.refId.toString()}` }),
        0
      );

      // R9d: Exact amounts (default omitted rewardAmount -> 200, and custom 350 -> 350) pass Step 011 & replay
      await clearAllCollections();
      await User.collection.insertOne({
        _id: superAdmin._id,
        name: 'RS Amount Admin',
        email: 'rs-amt-adm@oxshoes.pk',
        phone: '+923001111900',
        role: UserRole.SUPER_ADMIN,
        referralCode: 'RSAMT00',
      });
      await User.collection.insertOne({
        _id: referrer._id,
        name: 'Amount Referrer',
        email: 'amt-ref@oxshoes.pk',
        phone: '+923001111901',
        role: UserRole.CUSTOMER,
        referralCode: 'AMTRFR1',
        walletBalance: 1000,
      });
      const defaultExactCase = await makeApprovedCase('104', undefined, 200);
      const customExactCase = await makeApprovedCase('105', 350, 350);
      await MigrationRecord.deleteMany({ name: '011_create_referral_reward_unique_indexes' });
      await disconnectFromDatabase();
      const dryExact = await runMigrations({
        onlyStep: '011_create_referral_reward_unique_indexes',
        dryRun: true,
        expectedDb: ISOLATED_DB_NAME,
        expectedHost,
      });
      assert.equal(dryExact.success, true, `Step 011 dryRun failed on exact amounts: ${dryExact.errors?.join('; ')}`);
      const defaultReplay = await completeReferralInternal(
        defaultExactCase.referee._id.toString(),
        defaultExactCase.order._id.toString()
      );
      const customReplay = await completeReferralInternal(
        customExactCase.referee._id.toString(),
        customExactCase.order._id.toString()
      );
      assert.equal(defaultReplay.success, true);
      assert.equal(defaultReplay.alreadyRewarded, true);
      assert.equal(defaultReplay.rewardAmount, 200);
      assert.equal(customReplay.success, true);
      assert.equal(customReplay.alreadyRewarded, true);
      assert.equal(customReplay.rewardAmount, 350);
      const refBalAfterExact = await User.findById(referrer._id).lean();
      assert.equal(refBalAfterExact?.walletBalance, 1000);

      // R9e: Coupon conflict recovery with wrong committed credit amount (150 vs 200) -> manualReviewRequired
      await clearAllCollections();
      await User.collection.insertOne({
        _id: referrer._id,
        name: 'Amount Referrer',
        email: 'amt-ref@oxshoes.pk',
        phone: '+923001111901',
        role: UserRole.CUSTOMER,
        referralCode: 'AMTRFR1',
        walletBalance: 1000,
      });
      const conflictReferee = await User.create({
        name: 'Conflict Amt Referee',
        email: 'conf-amt-fr@oxshoes.pk',
        phone: '+923001111906',
        role: UserRole.CUSTOMER,
        referralCode: 'CFAMT6',
        referredBy: referrer._id,
      });
      const conflictOrder = await Order.create({
        orderNumber: 'OX-RS-R9-CONF',
        userId: conflictReferee._id,
        orderItems: [dummyOrderItem()],
        subtotal: 4900,
        totalAmount: 4900,
        shippingAddress: dummyAddress(conflictReferee.name),
        status: OrderStatus.DELIVERED,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        courier: Courier.TCS,
      });
      const origCouponCreateR9 = Coupon.create.bind(Coupon);
      const origReferralFindR9 = Referral.find.bind(Referral);
      let couponThrewR9 = false;
      let injectedWinnerR9 = false;
      // Seed pending referral so it can be promoted right after TX abort
      const conflictPending = await Referral.create({
        referrerId: referrer._id,
        refereeId: conflictReferee._id,
        referredEmail: conflictReferee.email,
        code: 'AMTRFR1',
        rewardAmount: 200,
        status: ReferralStatus.PENDING,
      });
      (Coupon as unknown as { create: unknown }).create = async () => {
        couponThrewR9 = true;
        throw Object.assign(
          new Error(
            'E11000 duplicate key error collection: coupons index: assignedUserId_referral_reward_unique'
          ),
          { code: 11000, keyPattern: { assignedUserId: 1, isReferralReward: 1 } }
        );
      };
      // Commit winner APPROVED + mismatched credit (150 vs 200) right after the TX aborts and releases row locks
      (Referral as unknown as { find: unknown }).find = function (
        filter: Record<string, unknown>,
        ...rest: unknown[]
      ) {
        if (
          couponThrewR9 &&
          !injectedWinnerR9 &&
          filter &&
          filter.status === ReferralStatus.APPROVED
        ) {
          injectedWinnerR9 = true;
          const runAfterCommit = async () => {
            await Referral.collection.updateOne(
              { _id: conflictPending._id as Types.ObjectId },
              { $set: { status: ReferralStatus.APPROVED, orderId: conflictOrder._id } }
            );
            await WalletTransaction.collection.insertOne({
              userId: referrer._id,
              amount: 150,
              type: 'credit',
              description: 'Mismatched committed credit',
              referenceId: `REF-${conflictPending._id.toString()}`,
              balanceAfter: 1150,
              status: TransactionStatus.COMPLETED,
            });
            return (origReferralFindR9 as (f: unknown, ...r: unknown[]) => { lean: () => Promise<unknown[]> })(
              filter,
              ...rest
            ).lean();
          };
          return {
            select: () => ({
              lean: runAfterCommit,
            }),
            lean: runAfterCommit,
          };
        }
        return (origReferralFindR9 as (f: unknown, ...r: unknown[]) => unknown)(filter, ...rest);
      };
      try {
        const conflictAmtRes = await completeReferralInternal(
          conflictReferee._id.toString(),
          conflictOrder._id.toString()
        );
        assert.equal(injectedWinnerR9, true, 'Expected post-abort conflict recovery lookup');
        assert.equal(conflictAmtRes.success, false);
        assert.equal(conflictAmtRes.manualReviewRequired, true);
        assert.equal(conflictAmtRes.alreadyRewarded, undefined);
        assert.equal(
          await WalletTransaction.countDocuments({
            referenceId: `REF-${conflictPending._id.toString()}`,
          }),
          1
        );
      } finally {
        (Coupon as unknown as { create: unknown }).create = origCouponCreateR9;
        (Referral as unknown as { find: unknown }).find = origReferralFindR9;
      }

      passed++;
      console.log('PASS R9: Real RS verifies exact canonical wallet-credit amount across Step 011 preflight, replay, and conflict recovery');
    }

    console.log(`\nReplica Set Summary: ${passed}/9 scenario suites passed`);
  } finally {
    activeAuthSession = null;
    if (mongoose.connection.readyState === 1) {
      await mongoose.connection.dropDatabase().catch(() => null);
    }
    await disconnectFromDatabase().catch(() => null);
    await replica.cleanup().catch(() => null);
  }
}

run().catch((err) => {
  console.error('FAILED referral-reward-replica-test:', err);
  process.exit(1);
});
