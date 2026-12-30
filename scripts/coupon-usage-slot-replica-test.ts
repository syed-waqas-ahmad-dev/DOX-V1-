/**
 * @file scripts/coupon-usage-slot-replica-test.ts
 * @description Step 1 isolated real MongoDB replica-set integration test suite for
 * Coupon usageSlot indexes, concurrency control, Option A guest identity, legacy
 * compatibility, transaction rollback atomicity, and duplicate-key handling.
 *
 * SAFETY:
 * - Strictly isolated: NEVER reads MONGODB_URI and NEVER connects to Atlas or remote hosts.
 * - Fails closed before connecting unless mongodb-memory-server (MongoMemoryReplSet)
 *   or an explicitly proven localhost replica-set URI (ISOLATED_TEST_MONGODB_URI) is available.
 * - Zero `any`.
 */

import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import mongoose, { Types } from 'mongoose';
import {
  CouponType,
  PaymentMethod,
  ProductBrand,
  ProductCategory,
  ProductSubCategory,
  UserRole,
} from '../types';
import { Coupon } from '../models/Coupon';
import { CouponUsage } from '../models/CouponUsage';
import { Order } from '../models/Order';
import { Product } from '../models/Product';
import { RateLimit } from '../models/RateLimit';
import { User } from '../models/User';
import { resetTransactionTopologyCache } from '../lib/services/wallet.service';
import { MigrationRecord, migrationRegistry, runMigrations } from '../lib/db/migrate';
import { disconnectFromDatabase, extractMongoHostInfo } from '../lib/db/connect';

interface MongoMemoryReplSetLike {
  getUri(): string;
  stop(): Promise<boolean | void>;
}

interface MongoMemoryReplSetConstructorLike {
  create(opts?: { replSet?: { count?: number; storageEngine?: 'wiredTiger' | 'ephemeralForTest' } }): Promise<MongoMemoryReplSetLike>;
}

interface MongoMemoryServerModuleLike {
  MongoMemoryReplSet?: MongoMemoryReplSetConstructorLike;
}

interface HelloResultLike {
  setName?: string;
  isWritablePrimary?: boolean;
  ismaster?: boolean;
  hosts?: string[];
  me?: string;
  msg?: string;
}

interface BuildInfoResultLike {
  version?: string;
}

interface MongoIndexInfoLike {
  name?: string;
  key?: Record<string, unknown>;
  unique?: boolean;
  partialFilterExpression?: Record<string, unknown>;
}

function getMongoErrorCode(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const candidate = err as { code?: unknown; cause?: { code?: unknown } };
  if (typeof candidate.code === 'number') return candidate.code;
  if (candidate.cause && typeof candidate.cause.code === 'number') return candidate.cause.code;
  return undefined;
}

function isLocalHostAddress(hostPort: string): boolean {
  const host = hostPort.split(':')[0]?.toLowerCase() ?? '';
  return host === '127.0.0.1' || host === 'localhost';
}

function validateIsolatedLocalReplicaUri(rawUri: string): string {
  const trimmed = rawUri.trim();
  if (!trimmed) {
    throw new Error('BLOCKED: Empty ISOLATED_TEST_MONGODB_URI.');
  }
  if (/mongodb\+srv:/i.test(trimmed) || /mongodb\.net/i.test(trimmed)) {
    throw new Error('BLOCKED: Refusing SRV or Atlas (*.mongodb.net) URI for isolated testing.');
  }
  if (!/^mongodb:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/|$|\?)/i.test(trimmed)) {
    throw new Error(
      'BLOCKED: ISOLATED_TEST_MONGODB_URI must target localhost or 127.0.0.1 on an explicit port.'
    );
  }
  if (trimmed.includes('@')) {
    throw new Error('BLOCKED: Authenticated remote-style URIs are not accepted for isolated local RS tests.');
  }
  return trimmed;
}

async function acquireIsolatedReplicaSet(): Promise<{
  uri: string;
  source: 'mongodb-memory-server' | 'isolated-local-env';
  cleanup: () => Promise<void>;
}> {
  const localRequire = createRequire(import.meta.url);
  let loadedMms: MongoMemoryServerModuleLike | null = null;
  try {
    loadedMms = localRequire('mongodb-memory-server') as MongoMemoryServerModuleLike;
  } catch {
    loadedMms = null;
  }

  if (loadedMms?.MongoMemoryReplSet) {
    const replSet = await loadedMms.MongoMemoryReplSet.create({
      replSet: { count: 1, storageEngine: 'wiredTiger' },
    });
    const uri = replSet.getUri();
    return {
      uri,
      source: 'mongodb-memory-server',
      cleanup: async () => {
        await replSet.stop();
      },
    };
  }

  const explicitLocalUri = process.env.ISOLATED_TEST_MONGODB_URI;
  if (explicitLocalUri) {
    const validated = validateIsolatedLocalReplicaUri(explicitLocalUri);
    return {
      uri: validated,
      source: 'isolated-local-env',
      cleanup: async () => undefined,
    };
  }

  throw new Error(
    'BLOCKED: No isolated ephemeral MongoDB replica set available. ' +
      '`mongodb-memory-server` is not installed and no validated localhost `ISOLATED_TEST_MONGODB_URI` is present. ' +
      'Refusing to connect to any non-isolated or production database.'
  );
}

async function verifyConnectedReplicaSetIsIsolated(): Promise<{
  version: string;
  topology: string;
  setName: string;
}> {
  const admin = mongoose.connection.db?.admin();
  if (!admin) {
    throw new Error('BLOCKED: Mongoose admin interface unavailable after connect.');
  }
  const hello = (await admin.command({ hello: 1 })) as HelloResultLike;
  if (!hello.setName || (!hello.isWritablePrimary && !hello.ismaster)) {
    throw new Error(
      `BLOCKED: Connected MongoDB is not an active replica-set primary (setName=${String(hello.setName)}).`
    );
  }
  const hosts = hello.hosts ?? (hello.me ? [hello.me] : []);
  if (hosts.length === 0 || hosts.some((h) => !isLocalHostAddress(h))) {
    throw new Error(
      `BLOCKED: Replica-set members include non-localhost host(s): ${JSON.stringify(hosts)}.`
    );
  }
  const buildInfo = (await admin.command({ buildInfo: 1 })) as BuildInfoResultLike;
  return {
    version: buildInfo.version ?? 'unknown',
    topology: `ReplicaSet(${hello.setName})`,
    setName: hello.setName,
  };
}

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err: unknown) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err instanceof Error ? err.stack || err.message : String(err)}`);
  }
}

async function main(): Promise<void> {
  console.log('=== Step 1: Coupon usageSlot Real MongoDB Replica-Set Integration Tests ===\n');

  let envHandle: Awaited<ReturnType<typeof acquireIsolatedReplicaSet>>;
  try {
    envHandle = await acquireIsolatedReplicaSet();
  } catch (err: unknown) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
    return;
  }

  let currentMockSession: {
    user: { id: string; role: string; name: string; email: string; isEmailVerified: boolean };
  } | null = null;
  let requestCounter = 0;

  const moduleRuntime = Module as unknown as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = moduleRuntime._load;
  moduleRuntime._load = function patchedLoad(
    request: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (request === 'server-only') {
      return {};
    }
    if (request === 'next-auth') {
      const actual = origLoad.call(this, request, parent, isMain) as Record<string, unknown>;
      return { ...actual, getServerSession: async () => currentMockSession };
    }
    if (request === 'next/headers') {
      return {
        cookies: async () => ({ get: () => undefined }),
        headers: async () => {
          requestCounter += 1;
          const octet = (requestCounter % 200) + 10;
          return {
            get: (key: string) => (key.toLowerCase() === 'x-forwarded-for' ? `10.10.0.${octet}` : null),
          };
        },
      };
    }
    if (request === 'next/cache') {
      return { revalidatePath: () => undefined, revalidateTag: () => undefined };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  const savedNodeEnv = process.env.NODE_ENV;
  const savedNextAuthSecret = process.env.NEXTAUTH_SECRET;
  const mutableEnv = process.env as Record<string, string | undefined>;
  mutableEnv.NODE_ENV = 'test';
  mutableEnv.NEXTAUTH_SECRET = 'isolated-replset-test-secret-key-32-bytes';

  try {
    resetTransactionTopologyCache();
    await mongoose.connect(envHandle.uri, {
      dbName: 'ox_shoes_isolated_test',
      maxPoolSize: 20,
      serverSelectionTimeoutMS: 5000,
    });

    const clusterMeta = await verifyConnectedReplicaSetIsIsolated();
    console.log(
      `Connected isolated MongoDB: version=${clusterMeta.version}, topology=${clusterMeta.topology}, source=${envHandle.source}\n`
    );

    await Promise.all([
      Coupon.createIndexes(),
      CouponUsage.createIndexes(),
      Product.createIndexes(),
      Order.createIndexes(),
      User.createIndexes(),
      RateLimit.createIndexes(),
    ]);

    const orderActions = await import('../actions/order.actions');

    const seedProduct = async (opts: { stock: number; skuSuffix: string; price?: number }) => {
      return Product.create({
        name: `OX Peshawari Test ${opts.skuSuffix}`,
        nameUr: `ٹیسٹ چپل ${opts.skuSuffix}`,
        slug: `ox-peshawari-test-${opts.skuSuffix.toLowerCase()}-${Date.now()}`,
        sku: `OX-RS-${opts.skuSuffix}-${Date.now()}`,
        price: opts.price ?? 4000,
        originalPrice: 5000,
        discount: 20,
        category: ProductCategory.MEN,
        subCategory: ProductSubCategory.PESHAWARI_CHAPPAL,
        brand: ProductBrand.LOCAL,
        sizes: ['42'],
        colors: [{ name: 'Black', hex: '#000000' }],
        variants: [],
        stock: opts.stock,
        reservedStock: 0,
        lowStockThreshold: 2,
        images: ['https://example.com/ox-test.jpg'],
        description: 'Isolated replica-set integration test footwear.',
        weight: 700,
        isActive: true,
        isDeleted: false,
      });
    };

    const seedCoupon = async (opts: {
      codePrefix: string;
      usageLimit: number;
      perUserLimit: number;
    }) => {
      return Coupon.create({
        code: `${opts.codePrefix}${Date.now().toString().slice(-6)}`.toUpperCase(),
        type: CouponType.FIXED,
        value: 500,
        minOrderAmount: 1000,
        maxDiscountAmount: 500,
        usageLimit: opts.usageLimit,
        usedCount: 0,
        perUserLimit: opts.perUserLimit,
        applicableCategories: [],
        applicableBrands: [],
        isFirstOrderOnly: false,
        startsAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() + 86_400_000),
        isActive: true,
      });
    };

    const makeOrderInput = (params: {
      productId: string;
      couponCode?: string;
      userId?: string;
      guestEmail?: string;
      guestPhone?: string;
      shippingPhone: string;
      idempotencyKey?: string;
      extraItems?: Array<{ productId: string; quantity: number }>;
    }) => ({
      ...(params.userId ? { userId: params.userId } : {}),
      items: [
        { productId: params.productId, quantity: 1, size: 'Standard', color: 'Standard' },
        ...(params.extraItems ?? []).map((item) => ({
          productId: item.productId,
          quantity: item.quantity,
          size: 'Standard',
          color: 'Standard',
        })),
      ],
      checkoutData: {
        paymentMethod: PaymentMethod.COD,
        ...(params.couponCode ? { couponCode: params.couponCode } : {}),
        ...(params.guestEmail ? { guestEmail: params.guestEmail } : {}),
        ...(params.guestPhone ? { guestPhone: params.guestPhone } : {}),
        ...(params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : {}),
        shippingAddress: {
          fullName: 'Replica Test Buyer',
          phone: params.shippingPhone,
          address: 'Khar Main Bazaar',
          street: 'Khar Main Bazaar',
          city: 'Bajaur',
          postalCode: '18500',
        },
      },
    });

    // -----------------------------------------------------------------------
    // B. Three partial unique usageSlot indexes
    // -----------------------------------------------------------------------
    await runTest('B1: Real MongoDB creates all 3 usageSlot partial unique indexes on CouponUsage', async () => {
      const indexes = (await CouponUsage.collection.indexes()) as MongoIndexInfoLike[];
      const findSlotIdx = (field: 'userId' | 'guestEmail' | 'guestPhone') =>
        indexes.find(
          (idx) =>
            idx.unique === true &&
            idx.key?.couponId === 1 &&
            idx.key?.[field] === 1 &&
            idx.key?.usageSlot === 1
        );

      const userIdx = findSlotIdx('userId');
      const emailIdx = findSlotIdx('guestEmail');
      const phoneIdx = findSlotIdx('guestPhone');

      assert.ok(userIdx, 'Missing DB index { couponId: 1, userId: 1, usageSlot: 1 }');
      assert.deepEqual(userIdx.partialFilterExpression, {
        userId: { $exists: true },
        usageSlot: { $type: 'number' },
      });

      assert.ok(emailIdx, 'Missing DB index { couponId: 1, guestEmail: 1, usageSlot: 1 }');
      assert.deepEqual(emailIdx.partialFilterExpression, {
        guestEmail: { $exists: true },
        usageSlot: { $type: 'number' },
      });

      assert.ok(phoneIdx, 'Missing DB index { couponId: 1, guestPhone: 1, usageSlot: 1 }');
      assert.deepEqual(phoneIdx.partialFilterExpression, {
        guestPhone: { $exists: true },
        usageSlot: { $type: 'number' },
      });
    });

    await runTest('B2: Duplicate usageSlot fails with E11000 across userId, guestEmail, and guestPhone while distinct slots succeed', async () => {
      const couponId = new Types.ObjectId();
      const userId = new Types.ObjectId();
      const email = `slot-idx-${Date.now()}@ox.test`;
      const phone = `+92300${String(Date.now()).slice(-7)}`;

      await CouponUsage.create({
        couponId,
        userId,
        orderId: new Types.ObjectId(),
        usageSlot: 1,
        discountApplied: 500,
      });
      await assert.rejects(
        () =>
          CouponUsage.create({
            couponId,
            userId,
            orderId: new Types.ObjectId(),
            usageSlot: 1,
            discountApplied: 500,
          }),
        (err: unknown) => getMongoErrorCode(err) === 11000
      );
      await CouponUsage.create({
        couponId,
        userId,
        orderId: new Types.ObjectId(),
        usageSlot: 2,
        discountApplied: 500,
      });

      await CouponUsage.create({
        couponId,
        guestEmail: email,
        orderId: new Types.ObjectId(),
        usageSlot: 1,
        discountApplied: 500,
      });
      await assert.rejects(
        () =>
          CouponUsage.create({
            couponId,
            guestEmail: email,
            orderId: new Types.ObjectId(),
            usageSlot: 1,
            discountApplied: 500,
          }),
        (err: unknown) => getMongoErrorCode(err) === 11000
      );

      await CouponUsage.create({
        couponId,
        guestPhone: phone,
        orderId: new Types.ObjectId(),
        usageSlot: 1,
        discountApplied: 500,
      });
      await assert.rejects(
        () =>
          CouponUsage.create({
            couponId,
            guestPhone: phone,
            orderId: new Types.ObjectId(),
            usageSlot: 1,
            discountApplied: 500,
          }),
        (err: unknown) => getMongoErrorCode(err) === 11000
      );
    });

    // -----------------------------------------------------------------------
    // A. Concurrent coupon usage
    // -----------------------------------------------------------------------
    await runTest('A1: 5 concurrent checkouts for same registered user with perUserLimit=1 allow only 1 order & slot=1', async () => {
      const product = await seedProduct({ stock: 20, skuSuffix: 'A1' });
      const coupon = await seedCoupon({ codePrefix: 'RSA1', usageLimit: 20, perUserLimit: 1 });
      const userId = new Types.ObjectId().toHexString();
      currentMockSession = {
        user: { id: userId, role: UserRole.CUSTOMER, name: 'RS User A1', email: 'rsa1@ox.test', isEmailVerified: true },
      };

      try {
        const results = await Promise.all(
          Array.from({ length: 5 }, (_, idx) =>
            orderActions.createOrder(
              makeOrderInput({
                productId: product._id.toHexString(),
                couponCode: coupon.code,
                userId,
                shippingPhone: '+923001110101',
                idempotencyKey: `rs-a1-${Date.now()}-${idx}`,
              })
            )
          )
        );
        const successes = results.filter((r) => r.success);
        const failures = results.filter((r) => !r.success);
        assert.equal(successes.length, 1);
        assert.equal(failures.length, 4);

        const refreshedCoupon = await Coupon.findById(coupon._id).lean();
        const usages = await CouponUsage.find({ couponId: coupon._id }).lean();
        const orders = await Order.find({ couponCode: coupon.code }).lean();
        const refreshedProduct = await Product.findById(product._id).lean();

        assert.equal(refreshedCoupon?.usedCount, 1);
        assert.equal(usages.length, 1);
        assert.equal(usages[0]?.usageSlot, 1);
        assert.equal(orders.length, 1);
        assert.equal(refreshedProduct?.stock, 19);
      } finally {
        currentMockSession = null;
      }
    });

    await runTest('A2: 5 concurrent checkouts for same registered user with perUserLimit=2 allow exactly 2 orders (slots 1,2)', async () => {
      const product = await seedProduct({ stock: 20, skuSuffix: 'A2' });
      const coupon = await seedCoupon({ codePrefix: 'RSA2', usageLimit: 20, perUserLimit: 2 });
      const userId = new Types.ObjectId().toHexString();
      currentMockSession = {
        user: { id: userId, role: UserRole.CUSTOMER, name: 'RS User A2', email: 'rsa2@ox.test', isEmailVerified: true },
      };

      try {
        const results = await Promise.all(
          Array.from({ length: 5 }, (_, idx) =>
            orderActions.createOrder(
              makeOrderInput({
                productId: product._id.toHexString(),
                couponCode: coupon.code,
                userId,
                shippingPhone: '+923001110201',
                idempotencyKey: `rs-a2-${Date.now()}-${idx}`,
              })
            )
          )
        );
        assert.equal(results.filter((r) => r.success).length, 2);
        assert.equal(results.filter((r) => !r.success).length, 3);

        const usages = await CouponUsage.find({ couponId: coupon._id }).lean();
        assert.equal(usages.length, 2);
        assert.deepEqual(
          usages.map((u) => u.usageSlot).sort((a, b) => Number(a) - Number(b)),
          [1, 2]
        );
        const refreshedCoupon = await Coupon.findById(coupon._id).lean();
        assert.equal(refreshedCoupon?.usedCount, 2);
      } finally {
        currentMockSession = null;
      }
    });

    await runTest('A3: Concurrent guest checkouts with overlapping Option A email/phone graph enforce perUserLimit=1', async () => {
      await RateLimit.deleteMany({});
      const product = await seedProduct({ stock: 20, skuSuffix: 'A3' });
      const coupon = await seedCoupon({ codePrefix: 'RSA3', usageLimit: 20, perUserLimit: 1 });
      currentMockSession = null;

      const results = await Promise.all([
        orderActions.createOrder(
          makeOrderInput({
            productId: product._id.toHexString(),
            couponCode: coupon.code,
            guestEmail: 'graph-a@ox.test',
            guestPhone: '+923007770001',
            shippingPhone: '+923007770001',
            idempotencyKey: `rs-a3-1-${Date.now()}`,
          })
        ),
        orderActions.createOrder(
          makeOrderInput({
            productId: product._id.toHexString(),
            couponCode: coupon.code,
            guestEmail: 'graph-a@ox.test',
            guestPhone: '+923007770002',
            shippingPhone: '+923007770002',
            idempotencyKey: `rs-a3-2-${Date.now()}`,
          })
        ),
        orderActions.createOrder(
          makeOrderInput({
            productId: product._id.toHexString(),
            couponCode: coupon.code,
            guestEmail: 'graph-b@ox.test',
            guestPhone: '0300-7770001',
            shippingPhone: '+923007770001',
            idempotencyKey: `rs-a3-3-${Date.now()}`,
          })
        ),
      ]);

      assert.equal(results.filter((r) => r.success).length, 1);
      const usages = await CouponUsage.find({ couponId: coupon._id }).lean();
      assert.equal(usages.length, 1);
      const refreshedCoupon = await Coupon.findById(coupon._id).lean();
      assert.equal(refreshedCoupon?.usedCount, 1);
    });

    await runTest('A4: 6 concurrent checkouts across distinct guests enforce tight global usageLimit=2', async () => {
      await RateLimit.deleteMany({});
      const product = await seedProduct({ stock: 20, skuSuffix: 'A4' });
      const coupon = await seedCoupon({ codePrefix: 'RSA4', usageLimit: 2, perUserLimit: 1 });
      currentMockSession = null;

      const results = await Promise.all(
        Array.from({ length: 6 }, (_, idx) =>
          orderActions.createOrder(
            makeOrderInput({
              productId: product._id.toHexString(),
              couponCode: coupon.code,
              guestEmail: `distinct-${idx}-${Date.now()}@ox.test`,
              guestPhone: `+92301555010${idx}`,
              shippingPhone: `+92301555010${idx}`,
              idempotencyKey: `rs-a4-${Date.now()}-${idx}`,
            })
          )
        )
      );

      assert.equal(results.filter((r) => r.success).length, 2);
      assert.equal(results.filter((r) => !r.success).length, 4);
      const refreshedCoupon = await Coupon.findById(coupon._id).lean();
      assert.equal(refreshedCoupon?.usedCount, 2);
      const usages = await CouponUsage.find({ couponId: coupon._id }).lean();
      assert.equal(usages.length, 2);
    });

    // -----------------------------------------------------------------------
    // C. Legacy compatibility
    // -----------------------------------------------------------------------
    await runTest('C1: Legacy CouponUsage docs without usageSlot coexist safely and count toward perUserLimit + transitive Option A', async () => {
      await RateLimit.deleteMany({});
      const product = await seedProduct({ stock: 20, skuSuffix: 'C1' });
      const coupon = await seedCoupon({ codePrefix: 'RSC1', usageLimit: 20, perUserLimit: 2 });

      const userId = new Types.ObjectId();
      await CouponUsage.create({
        couponId: coupon._id,
        userId,
        orderId: new Types.ObjectId(),
        discountApplied: 500,
      });
      await CouponUsage.create({
        couponId: coupon._id,
        userId,
        orderId: new Types.ObjectId(),
        discountApplied: 500,
      });

      const legacyCount = await CouponUsage.countDocuments({ couponId: coupon._id, userId });
      assert.equal(legacyCount, 2, 'Multiple legacy docs without usageSlot must coexist without E11000');

      const regUser = new Types.ObjectId();
      await CouponUsage.create({
        couponId: coupon._id,
        userId: regUser,
        orderId: new Types.ObjectId(),
        discountApplied: 500,
      });

      currentMockSession = {
        user: {
          id: regUser.toHexString(),
          role: UserRole.CUSTOMER,
          name: 'Legacy Reg User',
          email: 'legacy-reg@ox.test',
          isEmailVerified: true,
        },
      };

      const secondReg = await orderActions.createOrder(
        makeOrderInput({
          productId: product._id.toHexString(),
          couponCode: coupon.code,
          userId: regUser.toHexString(),
          shippingPhone: '+923009990001',
          idempotencyKey: `rs-c1-reg-2-${Date.now()}`,
        })
      );
      assert.equal(secondReg.success, true);

      const thirdReg = await orderActions.createOrder(
        makeOrderInput({
          productId: product._id.toHexString(),
          couponCode: coupon.code,
          userId: regUser.toHexString(),
          shippingPhone: '+923009990001',
          idempotencyKey: `rs-c1-reg-3-${Date.now()}`,
        })
      );
      assert.equal(thirdReg.success, false);

      currentMockSession = null;

      await CouponUsage.create({
        couponId: coupon._id,
        guestEmail: 'legacy-guest@ox.test',
        guestPhone: '03008887766',
        orderId: new Types.ObjectId(),
        discountApplied: 500,
      });

      const guestUse2 = await orderActions.createOrder(
        makeOrderInput({
          productId: product._id.toHexString(),
          couponCode: coupon.code,
          guestEmail: 'legacy-guest@ox.test',
          guestPhone: '+923008887799',
          shippingPhone: '+923008887799',
          idempotencyKey: `rs-c1-guest-2-${Date.now()}`,
        })
      );
      assert.equal(guestUse2.success, true);

      const guestUse3 = await orderActions.createOrder(
        makeOrderInput({
          productId: product._id.toHexString(),
          couponCode: coupon.code,
          guestEmail: 'rotated-guest@ox.test',
          guestPhone: '+923008887766',
          shippingPhone: '+923008887766',
          idempotencyKey: `rs-c1-guest-3-${Date.now()}`,
        })
      );
      assert.equal(guestUse3.success, false);
    });

    // -----------------------------------------------------------------------
    // D. Transaction rollback
    // -----------------------------------------------------------------------
    await runTest('D1: Mid-transaction failure rolls back Coupon.usedCount, first product stock, Order, and CouponUsage atomically', async () => {
      await RateLimit.deleteMany({});
      const inStockProduct = await seedProduct({ stock: 5, skuSuffix: 'D1OK' });
      const zeroStockProduct = await seedProduct({ stock: 0, skuSuffix: 'D1OOS' });
      const coupon = await seedCoupon({ codePrefix: 'RSD1', usageLimit: 5, perUserLimit: 1 });
      const userId = new Types.ObjectId().toHexString();
      currentMockSession = {
        user: { id: userId, role: UserRole.CUSTOMER, name: 'RS User D1', email: 'rsd1@ox.test', isEmailVerified: true },
      };

      try {
        const failedRes = await orderActions.createOrder(
          makeOrderInput({
            productId: inStockProduct._id.toHexString(),
            extraItems: [{ productId: zeroStockProduct._id.toHexString(), quantity: 1 }],
            couponCode: coupon.code,
            userId,
            shippingPhone: '+923006660001',
            idempotencyKey: `rs-d1-fail-${Date.now()}`,
          })
        );
        assert.equal(failedRes.success, false);

        const couponAfterFail = await Coupon.findById(coupon._id).lean();
        const productAfterFail = await Product.findById(inStockProduct._id).lean();
        const ordersAfterFail = await Order.find({ couponCode: coupon.code }).lean();
        const usagesAfterFail = await CouponUsage.find({ couponId: coupon._id }).lean();

        assert.equal(couponAfterFail?.usedCount, 0);
        assert.equal(productAfterFail?.stock, 5);
        assert.equal(ordersAfterFail.length, 0);
        assert.equal(usagesAfterFail.length, 0);

        const successRes = await orderActions.createOrder(
          makeOrderInput({
            productId: inStockProduct._id.toHexString(),
            couponCode: coupon.code,
            userId,
            shippingPhone: '+923006660001',
            idempotencyKey: `rs-d1-ok-${Date.now()}`,
          })
        );
        assert.equal(successRes.success, true);

        const couponAfterOk = await Coupon.findById(coupon._id).lean();
        const productAfterOk = await Product.findById(inStockProduct._id).lean();
        const usagesAfterOk = await CouponUsage.find({ couponId: coupon._id }).lean();
        assert.equal(couponAfterOk?.usedCount, 1);
        assert.equal(productAfterOk?.stock, 4);
        assert.equal(usagesAfterOk.length, 1);
      } finally {
        currentMockSession = null;
      }
    });

    // -----------------------------------------------------------------------
    // E. Duplicate-key concurrency
    // -----------------------------------------------------------------------
    await runTest('E1: Simultaneous duplicate-click checkout with shared idempotencyKey converges cleanly to 1 Order & 1 CouponUsage', async () => {
      await RateLimit.deleteMany({});
      const product = await seedProduct({ stock: 10, skuSuffix: 'E1' });
      const coupon = await seedCoupon({ codePrefix: 'RSE1', usageLimit: 10, perUserLimit: 1 });
      const userId = new Types.ObjectId().toHexString();
      currentMockSession = {
        user: { id: userId, role: UserRole.CUSTOMER, name: 'RS User E1', email: 'rse1@ox.test', isEmailVerified: true },
      };

      try {
        const sharedKey = `rs-e1-idem-${Date.now()}`;
        const results = await Promise.all([
          orderActions.createOrder(
            makeOrderInput({
              productId: product._id.toHexString(),
              couponCode: coupon.code,
              userId,
              shippingPhone: '+923005551101',
              idempotencyKey: sharedKey,
            })
          ),
          orderActions.createOrder(
            makeOrderInput({
              productId: product._id.toHexString(),
              couponCode: coupon.code,
              userId,
              shippingPhone: '+923005551101',
              idempotencyKey: sharedKey,
            })
          ),
        ]);

        assert.equal(results[0].success, true);
        assert.equal(results[1].success, true);
        if (results[0].success && results[1].success) {
          assert.equal(String(results[0].data.order._id), String(results[1].data.order._id));
        }
        const orders = await Order.find({ idempotencyKey: sharedKey }).lean();
        const usages = await CouponUsage.find({ couponId: coupon._id }).lean();
        const refreshedCoupon = await Coupon.findById(coupon._id).lean();
        assert.equal(orders.length, 1);
        assert.equal(usages.length, 1);
        assert.equal(refreshedCoupon?.usedCount, 1);
      } finally {
        currentMockSession = null;
      }
    });

    await runTest('E2: Concurrent raw inserts for same (couponId, userId, usageSlot=1) allow exactly 1 insert and reject others with E11000', async () => {
      const couponId = new Types.ObjectId();
      const userId = new Types.ObjectId();

      const writes = await Promise.allSettled(
        Array.from({ length: 4 }, () =>
          CouponUsage.create({
            couponId,
            userId,
            orderId: new Types.ObjectId(),
            usageSlot: 1,
            discountApplied: 500,
          })
        )
      );

      const fulfilled = writes.filter((w) => w.status === 'fulfilled');
      const rejected = writes.filter(
        (w): w is PromiseRejectedResult => w.status === 'rejected'
      );
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 3);
      for (const r of rejected) {
        assert.equal(getMongoErrorCode(r.reason), 11000);
      }
    });

    // -----------------------------------------------------------------------
    // F. Step 010 Real MongoDB Preflight Identity & Legacy Safety Tests
    // -----------------------------------------------------------------------
    const step010 = migrationRegistry.find((s) => s.name === '010_create_coupon_usage_slot_indexes');
    assert.ok(step010, 'Missing step 010_create_coupon_usage_slot_indexes');
    assert.equal(step010.hasDryRun, true);
    assert.equal('up' in step010, false);
    assert.equal('dryRun' in step010, false);

    const isolatedHostInfo = extractMongoHostInfo(envHandle.uri);
    assert.ok(
      isolatedHostInfo.hosts.length > 0 && isolatedHostInfo.hosts.every((h) => isLocalHostAddress(h)),
      `Isolated replica-set host check failed: ${JSON.stringify(isolatedHostInfo.hosts)}`
    );
    const isolatedExpectedHost = isolatedHostInfo.hosts.join(',');

    const runStep010Protected = async (dryRun: boolean): Promise<void> => {
      await disconnectFromDatabase();
      const prevUri = process.env.MONGODB_URI;
      const prevDbName = process.env.MONGODB_DB_NAME;
      process.env.MONGODB_URI = envHandle.uri;
      process.env.MONGODB_DB_NAME = 'ox_shoes_isolated_test';
      try {
        const report = await runMigrations({
          onlyStep: '010_create_coupon_usage_slot_indexes',
          dryRun,
          ...(dryRun ? {} : { confirmProduction: true }),
          expectedDb: 'ox_shoes_isolated_test',
          expectedHost: isolatedExpectedHost,
        });
        if (!report.success) {
          throw new Error(report.errors?.join('\n') || 'Step 010 migration failed');
        }
      } finally {
        if (prevUri === undefined) delete process.env.MONGODB_URI;
        else process.env.MONGODB_URI = prevUri;
        if (prevDbName === undefined) delete process.env.MONGODB_DB_NAME;
        else process.env.MONGODB_DB_NAME = prevDbName;
      }
    };

    const resetRawCouponUsageCollection = async (docs: Array<Record<string, unknown>>) => {
      if (mongoose.connection.readyState === 0) {
        await mongoose.connect(envHandle.uri, {
          dbName: 'ox_shoes_isolated_test',
          maxPoolSize: 20,
          serverSelectionTimeoutMS: 5000,
        });
      }
      await MigrationRecord.deleteMany({ name: '010_create_coupon_usage_slot_indexes' }).catch(() => {});
      await mongoose.connection.db!.collection('__migration_lock').deleteMany({}).catch(() => {});
      const col = CouponUsage.collection;
      await col.drop().catch(() => {});
      await mongoose.connection.db!.createCollection(col.collectionName);
      if (docs.length > 0) {
        await col.insertMany(docs);
      }
    };

    const assertStep010FailsClosedBeforeIndexCreation = async (
      docs: Array<Record<string, unknown>>,
      expectedErrPattern: RegExp,
      forbiddenPii: string[] = []
    ) => {
      await resetRawCouponUsageCollection(docs);
      assert.equal((await CouponUsage.collection.indexes()).length, 1, 'Expected only _id_ before preflight');

      for (const exec of [
        () => runStep010Protected(true),
        () => runStep010Protected(false),
      ]) {
        await assert.rejects(exec, (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, expectedErrPattern);
          for (const pii of forbiddenPii) {
            assert.equal(err.message.includes(pii), false, `Error leaked PII: ${pii}`);
          }
          return true;
        });
        assert.equal(
          (await CouponUsage.collection.indexes()).length,
          1,
          'No indexes may be created after preflight failure'
        );
      }
    };

    await runTest('F1: Real MongoDB Step 010 rejects array, mixed-type array, and invalid scalar userId before createIndex', async () => {
      const couponId = new Types.ObjectId();
      const validUserId = new Types.ObjectId();

      // Array-valued & mixed-type userId
      await assertStep010FailsClosedBeforeIndexCreation(
        [
          { couponId, orderId: new Types.ObjectId(), userId: [validUserId], usageSlot: 1, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), userId: [validUserId, null], usageSlot: 2, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), userId: [validUserId, 'bad'], usageSlot: 3, discountApplied: 100 },
        ],
        /found 3 record\(s\) with non-scalar\/null\/non-ObjectId userId/i
      );

      // Invalid scalar userId (null, string, number, object)
      await assertStep010FailsClosedBeforeIndexCreation(
        [
          { couponId, orderId: new Types.ObjectId(), userId: null, usageSlot: 1, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), userId: validUserId.toHexString(), usageSlot: 2, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), userId: 12345, usageSlot: 3, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), userId: { nested: true }, usageSlot: 4, discountApplied: 100 },
        ],
        /found 4 record\(s\) with non-scalar\/null\/non-ObjectId userId/i
      );
    });

    await runTest('F2: Real MongoDB Step 010 rejects array, mixed-type, null, non-string, empty, and whitespace guestEmail/guestPhone without PII leaks', async () => {
      const couponId = new Types.ObjectId();
      const secretEmail = 'rs-hidden-email@ox.test';
      const secretPhone = '+923007778899';

      await assertStep010FailsClosedBeforeIndexCreation(
        [
          { couponId, orderId: new Types.ObjectId(), guestEmail: [secretEmail], usageSlot: 1, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), guestEmail: [secretEmail, null], usageSlot: 2, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), guestEmail: null, usageSlot: 3, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), guestEmail: 999, usageSlot: 4, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), guestEmail: '', usageSlot: 5, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), guestEmail: '   \t\n ', usageSlot: 6, discountApplied: 100 },
        ],
        /found 6 record\(s\) with null\/empty\/non-string\/array guestEmail/i,
        [secretEmail]
      );

      await assertStep010FailsClosedBeforeIndexCreation(
        [
          { couponId, orderId: new Types.ObjectId(), guestPhone: [secretPhone], usageSlot: 1, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), guestPhone: [secretPhone, 123], usageSlot: 2, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), guestPhone: null, usageSlot: 3, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), guestPhone: false, usageSlot: 4, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), guestPhone: '', usageSlot: 5, discountApplied: 100 },
          { couponId, orderId: new Types.ObjectId(), guestPhone: '  \t ', usageSlot: 6, discountApplied: 100 },
        ],
        /found 6 record\(s\) with null\/empty\/non-string\/array guestPhone/i,
        [secretPhone]
      );

      // All three identities missing on numeric usageSlot record
      await assertStep010FailsClosedBeforeIndexCreation(
        [{ couponId, orderId: new Types.ObjectId(), usageSlot: 1, discountApplied: 100 }],
        /found 1 record\(s\) with numeric usageSlot and no valid identity/i
      );
    });

    await runTest('F3: Real MongoDB Step 010 accepts valid user/email/phone identities and legacy non-numeric docs and creates exact 3 indexes', async () => {
      const couponId = new Types.ObjectId();
      await resetRawCouponUsageCollection([
        // Valid positive integer usageSlots with valid scalar identities
        { couponId, orderId: new Types.ObjectId(), userId: new Types.ObjectId(), usageSlot: 1, discountApplied: 100 },
        { couponId, orderId: new Types.ObjectId(), guestEmail: 'rs-valid-guest@ox.test', usageSlot: 1, discountApplied: 100 },
        { couponId, orderId: new Types.ObjectId(), guestPhone: '+923001112233', usageSlot: 2, discountApplied: 100 },
        // Historical records without numeric usageSlot (preserved even when identities are missing/null/empty)
        { couponId, orderId: new Types.ObjectId(), discountApplied: 100 },
        { couponId, orderId: new Types.ObjectId(), usageSlot: null, guestEmail: null, discountApplied: 100 },
        { couponId, orderId: new Types.ObjectId(), usageSlot: 'legacy-slot', guestPhone: '', discountApplied: 100 },
      ]);

      await runStep010Protected(true);
      assert.equal((await CouponUsage.collection.indexes()).length, 1, 'dryRun must create zero indexes');

      await runStep010Protected(false);
      const indexes = (await CouponUsage.collection.indexes()) as MongoIndexInfoLike[];
      assert.equal(indexes.length, 4, 'up() must create only the 3 usageSlot partial unique indexes');
      const createdNames = indexes.map((i) => i.name).filter((n) => n !== '_id_').sort();
      assert.deepEqual(createdNames, [
        'couponId_1_guestEmail_1_usageSlot_1',
        'couponId_1_guestPhone_1_usageSlot_1',
        'couponId_1_userId_1_usageSlot_1',
      ]);
    });

    await runTest('F4: Real MongoDB Step 010 rejects missing/null/wrong-type/array couponId before createIndex and preserves legacy non-numeric usageSlot docs', async () => {
      const validOid = new Types.ObjectId();
      const otherOid = new Types.ObjectId();
      const secretCouponVal = 'secret-coupon-id-leak@ox.test';

      await assertStep010FailsClosedBeforeIndexCreation(
        [
          { orderId: new Types.ObjectId(), userId: new Types.ObjectId(), usageSlot: 1, discountApplied: 100 },
          { couponId: null, orderId: new Types.ObjectId(), userId: new Types.ObjectId(), usageSlot: 1, discountApplied: 100 },
          { couponId: secretCouponVal, orderId: new Types.ObjectId(), userId: new Types.ObjectId(), usageSlot: 1, discountApplied: 100 },
          { couponId: 12345, orderId: new Types.ObjectId(), userId: new Types.ObjectId(), usageSlot: 1, discountApplied: 100 },
          { couponId: { bad: true }, orderId: new Types.ObjectId(), userId: new Types.ObjectId(), usageSlot: 1, discountApplied: 100 },
          { couponId: [validOid, otherOid], orderId: new Types.ObjectId(), userId: new Types.ObjectId(), usageSlot: 1, discountApplied: 100 },
        ],
        /found 6 record\(s\) with missing\/null\/non-ObjectId\/array couponId/i,
        [secretCouponVal]
      );

      // Legacy non-numeric usageSlot with missing couponId stays unaffected
      await resetRawCouponUsageCollection([
        { couponId: validOid, orderId: new Types.ObjectId(), userId: new Types.ObjectId(), usageSlot: 1, discountApplied: 100 },
        { orderId: new Types.ObjectId(), discountApplied: 100 },
      ]);
      await runStep010Protected(true);
      assert.equal((await CouponUsage.collection.indexes()).length, 1);
      await runStep010Protected(false);
      assert.equal((await CouponUsage.collection.indexes()).length, 4);
    });

    await runTest('F5: Real MongoDB Step 010 treats invalid orderId as warning-only without blocking index creation', async () => {
      const couponId = new Types.ObjectId();
      await resetRawCouponUsageCollection([
        { couponId, orderId: 'invalid-order-ref', userId: new Types.ObjectId(), usageSlot: 1, discountApplied: 100 },
        { couponId, orderId: null, guestEmail: 'rs-order-warn@ox.test', usageSlot: 1, discountApplied: 100 },
      ]);
      const origLog = console.log;
      const origWarn = console.warn;
      const logs: string[] = [];
      const warns: string[] = [];
      console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
      console.warn = (...args: unknown[]) => warns.push(args.map(String).join(' '));
      try {
        await runStep010Protected(true);
        assert.equal((await CouponUsage.collection.indexes()).length, 1);
        assert.ok(logs.some((l) => l.includes('invalidOrderIdCount=2')));
        assert.equal(logs.join('\n').includes('invalid-order-ref'), false);
        await runStep010Protected(false);
        assert.equal((await CouponUsage.collection.indexes()).length, 4);
        assert.ok(warns.some((w) => w.includes('found 2 record(s)') && w.includes('warning only')));
        assert.equal(warns.join('\n').includes('invalid-order-ref'), false);
      } finally {
        console.log = origLog;
        console.warn = origWarn;
      }
    });

    await runTest('F6: Real MongoDB Step 010 fails closed on custom-collated existing index and non-simple collection default collation without dropping indexes', async () => {
      const col = CouponUsage.collection;
      await resetRawCouponUsageCollection([]);
      await col.createIndex(
        { couponId: 1, guestEmail: 1, usageSlot: 1 },
        {
          name: 'couponId_1_guestEmail_1_usageSlot_1',
          unique: true,
          partialFilterExpression: { guestEmail: { $exists: true }, usageSlot: { $type: 'number' } },
          collation: { locale: 'en', strength: 2 },
        }
      );

      for (const exec of [
        () => runStep010Protected(true),
        () => runStep010Protected(false),
      ]) {
        await assert.rejects(exec, /IndexOptionsConflict[\s\S]*collation/i);
        const idxs = (await col.indexes()) as MongoIndexInfoLike[];
        assert.equal(idxs.length, 2, 'Custom-collated existing index must never be dropped or replaced');
        assert.ok(idxs.some((i) => i.name === 'couponId_1_guestEmail_1_usageSlot_1'));
      }

      // Recreate collection with non-simple default collation
      await col.drop().catch(() => {});
      await mongoose.connection.db!.createCollection(col.collectionName, {
        collation: { locale: 'en', strength: 2 },
      });
      for (const exec of [
        () => runStep010Protected(true),
        () => runStep010Protected(false),
      ]) {
        await assert.rejects(exec, /IndexOptionsConflict[\s\S]*default collation/i);
        assert.equal((await col.indexes()).length, 1, 'No index may be created under non-simple default collation');
      }
    });

    console.log(`\nReal RS Summary: ${passed} passed, ${failed} failed.`);
    if (failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    moduleRuntime._load = origLoad;
    if (savedNodeEnv === undefined) delete mutableEnv.NODE_ENV;
    else mutableEnv.NODE_ENV = savedNodeEnv;
    if (savedNextAuthSecret === undefined) delete mutableEnv.NEXTAUTH_SECRET;
    else mutableEnv.NEXTAUTH_SECRET = savedNextAuthSecret;

    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    resetTransactionTopologyCache();
    await envHandle.cleanup();
  }
}

main().catch((err: unknown) => {
  console.error('Unhandled replica-set test runner error:', err);
  process.exit(1);
});
