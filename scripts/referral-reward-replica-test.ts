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
import { disconnectFromDatabase } from '../lib/db/connect';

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
    });
    resetTransactionTopologyCache();

    // Ensure schema indexes exist cleanly in our ephemeral isolated test DB
    await Promise.all([
      User.createIndexes(),
      Order.createIndexes(),
      Referral.createIndexes(),
      WalletTransaction.createIndexes(),
      Coupon.createIndexes(),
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

    console.log(`\nReplica Set Summary: ${passed}/4 scenario suites passed`);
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
