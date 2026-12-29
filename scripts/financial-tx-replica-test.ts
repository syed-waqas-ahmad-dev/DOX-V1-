/**
 * @file scripts/financial-tx-replica-test.ts
 * @description Standalone isolated real MongoDB replica-set integration test suite for
 * Bajaur OX Shoes financial transaction flows:
 *   A. Wallet transactions (rollback, concurrency, unique index, mismatch & E11000 behavior)
 *   B. Rider Ledger (opening balance, reconciliation, lifecycle, all 5 unique indexes, concurrency)
 *   C. COD Settlement (concurrent partial settlements, soft-deleted rider behavior)
 *   D. Delivery Completion (concurrent DELIVERED, missing opening balance rollback, DeliveryLog failure rollback)
 *   E. Unknown Commit Outcome (controlled session commit wrapper on real RS — NOT a real network drop)
 *
 * SAFETY:
 * - Strictly isolated: NEVER reads or uses MONGODB_URI.
 * - Rejects mongodb+srv:, *.mongodb.net, authenticated URIs, and non-local ISOLATED_TEST_MONGODB_URI.
 * - Prefers ephemeral local MongoMemoryReplSet (WiredTiger).
 * - Uses dedicated temporary database name `ox_shoes_fin_tx_isolated_test`.
 * - Drops the isolated database, disconnects Mongoose, and stops MongoMemoryReplSet in `finally`.
 * - Zero `any`.
 */

import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';
import mongoose, { Types } from 'mongoose';
import {
  CodCollectionStatus,
  DeliveryAssignmentStatus,
  DeliveryPartnerStatus,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  RiderLedgerActorType,
  RiderLedgerBucket,
  RiderLedgerDirection,
  RiderLedgerEntryType,
  UserRole,
} from '../types';
import { DeliveryAssignment } from '../models/DeliveryAssignment';
import { DeliveryLog } from '../models/DeliveryLog';
import { DeliveryPartner } from '../models/DeliveryPartner';
import { Order } from '../models/Order';
import { RiderLedgerEntry } from '../models/RiderLedgerEntry';
import { User } from '../models/User';
import { WalletTransaction } from '../models/WalletTransaction';

const ISOLATED_DB_NAME = 'ox_shoes_fin_tx_isolated_test';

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

interface HelloResultLike {
  setName?: string;
  isWritablePrimary?: boolean;
  ismaster?: boolean;
  hosts?: string[];
  me?: string;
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

interface MockAuthSession {
  user: {
    id: string;
    role: string;
    name: string;
    email: string;
    isEmailVerified: boolean;
  };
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
    throw new Error('BLOCKED: Empty isolated MongoDB URI.');
  }
  if (/mongodb\+srv:/i.test(trimmed) || /mongodb\.net/i.test(trimmed)) {
    throw new Error('BLOCKED: Refusing SRV or Atlas (*.mongodb.net) URI for isolated testing.');
  }
  if (!/^mongodb:\/\/(?:127\.0\.0\.1|localhost):\d+(?:\/|$|\?)/i.test(trimmed)) {
    throw new Error(
      'BLOCKED: Isolated MongoDB URI must target localhost or 127.0.0.1 on an explicit port.'
    );
  }
  if (trimmed.includes('@')) {
    throw new Error(
      'BLOCKED: Authenticated remote-style URIs are not accepted for isolated local RS tests.'
    );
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
    const uri = validateIsolatedLocalReplicaUri(replSet.getUri());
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
  storageEngine: string;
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
  let storageEngine = 'unknown';
  try {
    const serverStatus = (await admin.command({ serverStatus: 1 })) as {
      storageEngine?: { name?: string };
    };
    storageEngine = serverStatus.storageEngine?.name ?? 'unknown';
  } catch {
    storageEngine = 'unknown';
  }
  return {
    version: buildInfo.version ?? 'unknown',
    topology: `ReplicaSet(${hello.setName})`,
    setName: hello.setName,
    storageEngine,
  };
}

function makeLabeledError(message: string, labels: string[]): Error {
  return Object.assign(new Error(message), {
    errorLabels: labels,
    hasErrorLabel: (label: string) => labels.includes(label),
  });
}

let passed = 0;
let failed = 0;
let skipped = 0;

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
  console.log('=== Isolated Financial Transaction Real MongoDB Replica-Set Tests ===\n');

  let envHandle: Awaited<ReturnType<typeof acquireIsolatedReplicaSet>>;
  try {
    envHandle = await acquireIsolatedReplicaSet();
  } catch (err: unknown) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 2;
    return;
  }

  let currentMockSession: MockAuthSession | null = null;
  let testSeq = 0;
  const nextSeq = () => ++testSeq;

  // Shim Next.js/server-only modules and isolate lib/db/connect so MONGODB_URI is never read.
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
        headers: async () => ({ get: () => null }),
      };
    }
    if (request === 'next/cache') {
      return { revalidatePath: () => undefined, revalidateTag: () => undefined };
    }
    if (request === '@/lib/db/connect' || request.endsWith('/lib/db/connect')) {
      return {
        connectToDatabase: async () => mongoose,
        isDatabaseConnected: () => mongoose.connection.readyState === 1,
        isDatabaseConfigured: () => true,
        canUseMockDatabase: () => false,
        isApprovedMockEnvironment: () => false,
        sanitizeMongoLogMessage: (m: string) => m,
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };

  const savedNodeEnv = process.env.NODE_ENV;
  const savedNextAuthSecret = process.env.NEXTAUTH_SECRET;
  const mutableEnv = process.env as Record<string, string | undefined>;
  mutableEnv.NODE_ENV = 'test';
  mutableEnv.NEXTAUTH_SECRET = 'isolated-fin-tx-replset-test-secret-32b';

  let connected = false;
  try {
    const walletService = await import('../lib/services/wallet.service');
    const riderLedgerService = await import('../lib/services/rider-ledger.service');
    const riderLedgerActions = await import('../actions/rider-ledger.actions');
    const deliveryActions = await import('../actions/delivery.actions');

    const {
      addCreditInternal,
      deductCreditInternal,
      executeWithOptionalTransaction,
      resetTransactionTopologyCache,
    } = walletService;
    const {
      adjustRiderWallet,
      recordDeliveryCompletionEntries,
      recordOpeningBalance,
      reverseRiderLedgerEntry,
      settleRiderCod,
    } = riderLedgerService;
    const {
      adjustRiderWalletAction,
      reconcileRiderLedgerAction,
      reverseRiderLedgerEntryAction,
      settleRiderCodAction,
    } = riderLedgerActions;
    const { updateRiderAssignmentStatus } = deliveryActions;

    resetTransactionTopologyCache();
    await mongoose.connect(envHandle.uri, {
      dbName: ISOLATED_DB_NAME,
      maxPoolSize: 20,
      serverSelectionTimeoutMS: 5000,
    });
    connected = true;

    const clusterMeta = await verifyConnectedReplicaSetIsIsolated();
    console.log(
      `Connected isolated MongoDB: db=${ISOLATED_DB_NAME}, version=${clusterMeta.version}, topology=${clusterMeta.topology}, engine=${clusterMeta.storageEngine}, source=${envHandle.source}\n`
    );

    // Create only the indexes required for these tests.
    await Promise.all([
      User.createIndexes(),
      WalletTransaction.createIndexes(),
      DeliveryPartner.createIndexes(),
      RiderLedgerEntry.createIndexes(),
      Order.createIndexes(),
      DeliveryAssignment.createIndexes(),
      DeliveryLog.createIndexes(),
    ]);

    // Seed a live verified ADMIN user in the isolated DB for action auth checks.
    const adminUser = await User.create({
      name: 'Isolated Test Admin',
      email: 'admin.fintx@isolated.local',
      role: UserRole.ADMIN,
      isActive: true,
      isDeleted: false,
      isEmailVerified: true,
    });
    const adminActor = {
      actorType: RiderLedgerActorType.ADMIN,
      actorId: adminUser._id.toHexString(),
      actorName: 'Admin',
    };
    const setAdminSession = () => {
      currentMockSession = {
        user: {
          id: adminUser._id.toHexString(),
          role: UserRole.ADMIN,
          name: 'Isolated Test Admin',
          email: 'admin.fintx@isolated.local',
          isEmailVerified: true,
        },
      };
    };
    setAdminSession();

    const seedCustomer = async (walletBalance: number) => {
      const n = nextSeq();
      return User.create({
        name: `Test Customer ${n}`,
        email: `cust.${n}@isolated.local`,
        role: UserRole.CUSTOMER,
        walletBalance,
        isActive: true,
        isDeleted: false,
        isEmailVerified: true,
      });
    };

    const seedPartner = async (opts?: {
      walletBalance?: number;
      codCollectedBalance?: number;
      totalDeliveries?: number;
      isDeleted?: boolean;
      initWalletOpening?: boolean;
      initCodOpening?: boolean;
    }) => {
      const n = nextSeq();
      const phone = `+92300${String(1000000 + n).slice(-7)}`;
      const partner = await DeliveryPartner.create({
        name: `Test Rider ${n}`,
        phone,
        cnic: `17301-100000${n % 10}-1`,
        bikeNumber: `TEST-${n}`,
        password: 'TestPassword123!',
        area: 'Test Area',
        city: 'Peshawar',
        status: DeliveryPartnerStatus.ACTIVE,
        walletBalance: opts?.walletBalance ?? 0,
        codCollectedBalance: opts?.codCollectedBalance ?? 0,
        totalDeliveries: opts?.totalDeliveries ?? 0,
        isDeleted: opts?.isDeleted ?? false,
      });

      const batchId = `cutover-${n}`;
      if (opts?.initWalletOpening) {
        const res = await recordOpeningBalance({
          partnerId: partner._id.toHexString(),
          bucket: RiderLedgerBucket.WALLET,
          cutoverBatchId: batchId,
          actor: adminActor,
        });
        assert.equal(res.success, true, `Failed to init WALLET opening: ${!res.success ? res.error : ''}`);
      }
      if (opts?.initCodOpening) {
        const res = await recordOpeningBalance({
          partnerId: partner._id.toHexString(),
          bucket: RiderLedgerBucket.COD,
          cutoverBatchId: batchId,
          actor: adminActor,
        });
        assert.equal(res.success, true, `Failed to init COD opening: ${!res.success ? res.error : ''}`);
      }
      return partner;
    };

    const seedOrderAndAssignment = async (opts: {
      partnerId: Types.ObjectId;
      partnerName: string;
      partnerPhone: string;
      totalAmount: number;
      codAmount: number;
      paymentStatus?: PaymentStatus;
      orderStatus?: OrderStatus;
      assignmentStatus?: DeliveryAssignmentStatus;
    }) => {
      const n = nextSeq();
      const orderNumber = `OX-FTX-${n}`;
      const order = await Order.create({
        orderNumber,
        userId: null,
        guestEmail: `guest.${n}@isolated.local`,
        guestPhone: `+92301${String(1000000 + n).slice(-7)}`,
        orderItems: [
          {
            productId: new Types.ObjectId(),
            name: 'Isolated Test Shoe',
            image: 'https://example.com/shoe.jpg',
            size: '42',
            color: 'Black',
            quantity: 1,
            price: opts.totalAmount,
            sku: `OX-FTX-SKU-${n}`,
          },
        ],
        subtotal: opts.totalAmount,
        discountAmount: 0,
        taxAmount: 0,
        shippingCharges: 0,
        totalAmount: opts.totalAmount,
        shippingAddress: {
          fullName: `Test Guest ${n}`,
          phone: `+92301${String(1000000 + n).slice(-7)}`,
          city: 'Peshawar',
          address: 'Test Street 1',
        },
        status: opts.orderStatus ?? OrderStatus.OUT_FOR_DELIVERY,
        paymentMethod: PaymentMethod.COD,
        paymentStatus: opts.paymentStatus ?? PaymentStatus.PENDING,
      });

      const assignment = await DeliveryAssignment.create({
        orderId: order._id,
        orderNumber,
        partnerId: opts.partnerId,
        partnerName: opts.partnerName,
        partnerPhone: opts.partnerPhone,
        status: opts.assignmentStatus ?? DeliveryAssignmentStatus.OUT_FOR_DELIVERY,
        codAmount: opts.codAmount,
        codCollected: false,
        codCollectionStatus: CodCollectionStatus.PENDING,
        isActive: true,
        deliveryAddress: 'Test Street 1',
        city: 'Peshawar',
        customerName: `Test Guest ${n}`,
        customerPhone: `+92301${String(1000000 + n).slice(-7)}`,
      });

      return { order, assignment };
    };

    // -----------------------------------------------------------------------
    // A. WALLET TRANSACTIONS
    // -----------------------------------------------------------------------
    console.log('[A. Wallet Transactions]');

    await runTest(
      'A1 [Real RS + Model Fault Injection]: WalletTransaction.create failure rolls back User.walletBalance on credit and debit',
      async () => {
        const cust = await seedCustomer(1000);
        const origCreate = WalletTransaction.create.bind(WalletTransaction);
        WalletTransaction.create = (async () => {
          throw new Error('Injected WalletTransaction insert failure');
        }) as unknown as typeof WalletTransaction.create;

        try {
          const creditRes = await addCreditInternal(
            cust._id.toHexString(),
            500,
            'Rollback credit test',
            `RBK-CR-${nextSeq()}`
          );
          assert.equal(creditRes.success, false, 'Credit should fail on WalletTransaction insert failure');

          const debitRes = await deductCreditInternal(
            cust._id.toHexString(),
            400,
            'Rollback debit test',
            `RBK-DB-${nextSeq()}`
          );
          assert.equal(debitRes.success, false, 'Debit should fail on WalletTransaction insert failure');
        } finally {
          WalletTransaction.create = origCreate;
        }

        const afterUser = await User.findById(cust._id).select('walletBalance').lean();
        assert.equal(afterUser?.walletBalance, 1000, 'Balance must be fully rolled back to 1000');
        const txCount = await WalletTransaction.countDocuments({ userId: cust._id });
        assert.equal(txCount, 0, 'No WalletTransaction rows should persist after aborted transactions');
      }
    );

    await runTest(
      'A2 [Real RS]: Concurrent debit protection via atomic $gte balance guard prevents overdraft',
      async () => {
        const cust = await seedCustomer(1000);
        const results = await Promise.all(
          Array.from({ length: 5 }, (_, i) =>
            deductCreditInternal(
              cust._id.toHexString(),
              400,
              `Concurrent debit ${i}`,
              `CONC-DB-${nextSeq()}`
            )
          )
        );
        const succeeded = results.filter((r) => r.success).length;
        const failedCount = results.filter((r) => !r.success).length;
        const afterUser = await User.findById(cust._id).select('walletBalance').lean();
        const debitDocs = await WalletTransaction.find({ userId: cust._id, type: 'debit' }).lean();

        assert.equal(afterUser?.walletBalance, 1000 - succeeded * 400);
        assert.ok((afterUser?.walletBalance ?? -1) >= 0, 'Wallet balance must never go negative');
        assert.ok(succeeded >= 1 && succeeded <= 2, `Expected 1..2 successful debits, got ${succeeded}`);
        assert.equal(debitDocs.length, succeeded, 'Debit ledger count must match successful debits');
        console.log(
          `        Note (A2): ${succeeded} succeeded, ${failedCount} failed (400 PKR each on 1000 PKR balance; final=${afterUser?.walletBalance})`
        );

        // Clean 2-way race: 700 each on 1000 balance
        const cust2 = await seedCustomer(1000);
        const r2 = await Promise.all([
          deductCreditInternal(cust2._id.toHexString(), 700, 'Race 1', `CONC2-A-${nextSeq()}`),
          deductCreditInternal(cust2._id.toHexString(), 700, 'Race 2', `CONC2-B-${nextSeq()}`),
        ]);
        const s2 = r2.filter((r) => r.success).length;
        const afterUser2 = await User.findById(cust2._id).select('walletBalance').lean();
        assert.equal(s2, 1, 'Exactly 1 of 2 concurrent 700-PKR debits on 1000 PKR should succeed');
        assert.equal(afterUser2?.walletBalance, 300);
      }
    );

    await runTest(
      'A3 [Real RS]: WalletTransaction unique partial index rejects duplicate (userId, referenceId, type) with E11000',
      async () => {
        const indexes = (await WalletTransaction.collection.indexes()) as MongoIndexInfoLike[];
        const uniqueRefIdx = indexes.find(
          (i) =>
            i.unique === true &&
            i.key?.userId === 1 &&
            i.key?.referenceId === 1 &&
            i.key?.type === 1
        );
        assert.ok(uniqueRefIdx, 'WalletTransaction unique partial index must exist');

        const cust = await seedCustomer(0);
        const refId = `UNIQ-WT-${nextSeq()}`;
        const outcomes = await Promise.allSettled(
          Array.from({ length: 5 }, (_, i) =>
            WalletTransaction.collection.insertOne({
              userId: cust._id,
              amount: 100,
              type: 'credit',
              description: `Concurrent raw insert ${i}`,
              referenceId: refId,
              balanceAfter: 100,
              status: 'completed',
              createdAt: new Date(),
              updatedAt: new Date(),
            })
          )
        );
        const inserted = outcomes.filter((o) => o.status === 'fulfilled').length;
        const dupRejected = outcomes.filter(
          (o) => o.status === 'rejected' && getMongoErrorCode(o.reason) === 11000
        ).length;
        assert.equal(inserted, 1, 'Exactly 1 raw insert must succeed');
        assert.equal(dupRejected, 4, 'All 4 competing raw inserts must fail with E11000');

        // Documents without referenceId must NOT collide with each other
        await WalletTransaction.collection.insertMany([
          {
            userId: cust._id,
            amount: 50,
            type: 'credit',
            description: 'No ref 1',
            balanceAfter: 150,
            status: 'completed',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          {
            userId: cust._id,
            amount: 50,
            type: 'credit',
            description: 'No ref 2',
            balanceAfter: 200,
            status: 'completed',
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ]);
      }
    );

    await runTest(
      'A4 [Real RS]: Document current behavior — same referenceId with DIFFERENT amount returns existing tx without error',
      async () => {
        const cust = await seedCustomer(1000);
        const creditRef = `DIFF-AMT-CR-${nextSeq()}`;
        const c1 = await addCreditInternal(cust._id.toHexString(), 500, 'First credit', creditRef);
        const c2 = await addCreditInternal(cust._id.toHexString(), 999, 'Mismatched credit', creditRef);
        assert.equal(c1.success, true);
        assert.equal(c2.success, true, 'Current behavior: wallet.service pre-check does NOT verify amount match');
        assert.equal(c2.data?.balance, 1500, 'Balance must reflect only the first credit (500)');
        assert.equal(c2.data?.transaction.amount, 500, 'Returned transaction is the original 500-PKR record');

        const debitRef = `DIFF-AMT-DB-${nextSeq()}`;
        const d1 = await deductCreditInternal(cust._id.toHexString(), 200, 'First debit', debitRef);
        const d2 = await deductCreditInternal(cust._id.toHexString(), 777, 'Mismatched debit', debitRef);
        assert.equal(d1.success, true);
        assert.equal(d2.success, true, 'Current behavior: deductCreditInternal pre-check does NOT verify amount match');
        assert.equal(d2.data?.balance, 1300, 'Balance must reflect only the first debit (200)');
        assert.equal(d2.data?.transaction.amount, 200, 'Returned transaction is the original 200-PKR record');

        const totalTxs = await WalletTransaction.countDocuments({ userId: cust._id });
        assert.equal(totalTxs, 2, 'Only 2 ledger entries should exist (1 credit, 1 debit)');
        console.log(
          '        Observed (A4): Both addCreditInternal and deductCreditInternal replay the existing tx when (userId, referenceId, type) matches even if amount differs.'
        );
      }
    );

    await runTest(
      'A5 [Real RS + Controlled Pre-Check Miss]: Document current E11000 behavior — aborts tx & returns error (NOT idempotent replay)',
      async () => {
        const cust = await seedCustomer(500);
        const refId = `E11000-WT-${nextSeq()}`;
        const first = await addCreditInternal(cust._id.toHexString(), 200, 'Initial credit', refId);
        assert.equal(first.success, true);
        assert.equal(first.data?.balance, 700);

        // Force the idempotency pre-check findOne to miss ONCE so the real MongoDB unique index throws E11000.
        const origFindOne = WalletTransaction.findOne.bind(WalletTransaction);
        let skippedOnce = false;
        WalletTransaction.findOne = ((filter: unknown) => {
          if (!skippedOnce) {
            skippedOnce = true;
            return {
              session: () => Promise.resolve(null),
            };
          }
          return origFindOne(filter as Record<string, unknown>);
        }) as unknown as typeof WalletTransaction.findOne;

        let second;
        try {
          second = await addCreditInternal(cust._id.toHexString(), 200, 'Competing credit', refId);
        } finally {
          WalletTransaction.findOne = origFindOne;
        }

        const afterUser = await User.findById(cust._id).select('walletBalance').lean();
        const txCount = await WalletTransaction.countDocuments({ userId: cust._id, referenceId: refId });
        assert.equal(second.success, false, 'Current behavior: real E11000 returns error instead of idempotent replay');
        assert.equal(afterUser?.walletBalance, 700, 'Real RS rollback must leave walletBalance at 700');
        assert.equal(txCount, 1, 'Only 1 WalletTransaction doc must exist');
        console.log(`        Observed (A5): Real E11000 inside addCreditInternal returned error="${second.error}"`);
      }
    );

    // -----------------------------------------------------------------------
    // B. RIDER LEDGER
    // -----------------------------------------------------------------------
    console.log('\n[B. Rider Ledger]');

    await runTest(
      'B1 [Real RS]: Opening balance cutover, negative-balance skip, and snapshot reconciliation PASS',
      async () => {
        const partner = await seedPartner({
          walletBalance: 500,
          codCollectedBalance: 1200,
          initWalletOpening: true,
          initCodOpening: true,
        });
        setAdminSession();
        const rec = await reconcileRiderLedgerAction(partner._id.toHexString());
        assert.equal(rec.success, true);
        assert.equal(rec.data?.wallet.status, 'PASS');
        assert.equal(rec.data?.wallet.drift, 0);
        assert.equal(rec.data?.wallet.openingBalance, 500);
        assert.equal(rec.data?.cod.status, 'PASS');
        assert.equal(rec.data?.cod.drift, 0);
        assert.equal(rec.data?.cod.openingBalance, 1200);

        const negPartner = await seedPartner({ walletBalance: -150, codCollectedBalance: 0 });
        const negCutover = await recordOpeningBalance({
          partnerId: negPartner._id.toHexString(),
          bucket: RiderLedgerBucket.WALLET,
          cutoverBatchId: `neg-${nextSeq()}`,
          actor: adminActor,
        });
        assert.equal(negCutover.success, true);
        assert.equal(negCutover.data?.status, 'skipped_negative');
        const reloadedNeg = await DeliveryPartner.findById(negPartner._id).lean();
        assert.equal(reloadedNeg?.walletBalance, -150, 'Negative legacy balance must not be modified');
      }
    );

    await runTest(
      'B2 [Real RS]: Wallet credit/debit, COD settlement, reversal lifecycle, cross-rider block & append-only hook',
      async () => {
        const partner = await seedPartner({
          walletBalance: 1000,
          codCollectedBalance: 800,
          initWalletOpening: true,
          initCodOpening: true,
        });
        const otherPartner = await seedPartner({
          walletBalance: 100,
          codCollectedBalance: 0,
          initWalletOpening: true,
          initCodOpening: true,
        });
        setAdminSession();

        const cr = await adjustRiderWalletAction({
          partnerId: partner._id.toHexString(),
          direction: 'credit',
          amount: '300.50',
          idempotencyKey: `b2-cr-${nextSeq()}`,
          note: 'Bonus credit test',
        });
        assert.equal(cr.success, true);
        assert.equal(cr.data?.balanceAfter, 1300.5);

        const db = await adjustRiderWalletAction({
          partnerId: partner._id.toHexString(),
          direction: 'debit',
          amount: '100.25',
          idempotencyKey: `b2-db-${nextSeq()}`,
          note: 'Penalty debit test',
        });
        assert.equal(db.success, true);
        assert.equal(db.data?.balanceAfter, 1200.25);

        const stl = await settleRiderCodAction({
          partnerId: partner._id.toHexString(),
          amountReceived: '200.00',
          idempotencyKey: `b2-stl-${nextSeq()}`,
          note: 'Office cash deposit',
        });
        assert.equal(stl.success, true);
        assert.equal(stl.data?.balanceAfter, 600);

        // Cross-rider reversal must fail closed inside tx
        const crossRev = await reverseRiderLedgerEntryAction({
          expectedPartnerId: otherPartner._id.toHexString(),
          originalEntryId: cr.data!.entry._id.toString(),
          idempotencyKey: `b2-xrev-${nextSeq()}`,
          note: 'Cross rider attempt',
        });
        assert.equal(crossRev.success, false);

        // Reverse credit, debit, and COD settlement
        const revCr = await reverseRiderLedgerEntryAction({
          expectedPartnerId: partner._id.toHexString(),
          originalEntryId: cr.data!.entry._id.toString(),
          idempotencyKey: `b2-rev-cr-${nextSeq()}`,
          note: 'Reverse bonus credit',
        });
        assert.equal(revCr.success, true);
        assert.equal(revCr.data?.balanceAfter, 899.75);

        const revDb = await reverseRiderLedgerEntryAction({
          expectedPartnerId: partner._id.toHexString(),
          originalEntryId: db.data!.entry._id.toString(),
          idempotencyKey: `b2-rev-db-${nextSeq()}`,
          note: 'Reverse penalty debit',
        });
        assert.equal(revDb.success, true);
        assert.equal(revDb.data?.balanceAfter, 1000);

        const revStl = await reverseRiderLedgerEntryAction({
          expectedPartnerId: partner._id.toHexString(),
          originalEntryId: stl.data!.entry._id.toString(),
          idempotencyKey: `b2-rev-stl-${nextSeq()}`,
          note: 'Reverse COD settlement',
        });
        assert.equal(revStl.success, true);
        assert.equal(revStl.data?.balanceAfter, 800);

        // Reversing a reversal must fail closed
        const revOfRev = await reverseRiderLedgerEntryAction({
          expectedPartnerId: partner._id.toHexString(),
          originalEntryId: revCr.data!.entry._id.toString(),
          idempotencyKey: `b2-rev-rev-${nextSeq()}`,
          note: 'Double reversal attempt',
        });
        assert.equal(revOfRev.success, false);

        // Reversing opening balance must fail closed
        const openingDoc = await RiderLedgerEntry.findOne({
          partnerId: partner._id,
          bucket: RiderLedgerBucket.WALLET,
          entryType: RiderLedgerEntryType.OPENING_BALANCE,
        }).lean();
        const revOpening = await reverseRiderLedgerEntryAction({
          expectedPartnerId: partner._id.toHexString(),
          originalEntryId: openingDoc!._id.toString(),
          idempotencyKey: `b2-rev-open-${nextSeq()}`,
          note: 'Opening reversal attempt',
        });
        assert.equal(revOpening.success, false);

        // Mongoose append-only defense hook blocks updateOne/deleteOne
        await assert.rejects(() =>
          RiderLedgerEntry.updateOne({ _id: cr.data!.entry._id }, { $set: { amount: 1 } })
        );
        await assert.rejects(() =>
          RiderLedgerEntry.deleteOne({ _id: cr.data!.entry._id })
        );

        const rec = await reconcileRiderLedgerAction(partner._id.toHexString());
        assert.equal(rec.success, true);
        assert.equal(rec.data?.wallet.status, 'PASS');
        assert.equal(rec.data?.wallet.liveBalance, 1000);
        assert.equal(rec.data?.cod.status, 'PASS');
        assert.equal(rec.data?.cod.liveBalance, 800);
      }
    );

    await runTest(
      'B3 [Real RS]: All 5 RiderLedgerEntry unique partial indexes enforce E11000 at MongoDB layer',
      async () => {
        const indexes = (await RiderLedgerEntry.collection.indexes()) as MongoIndexInfoLike[];
        const indexNames = indexes.map((i) => i.name);
        const expected = [
          'partner_idempotency_unique',
          'assignment_delivery_commission_unique',
          'assignment_cod_collected_unique',
          'reverses_entry_unique',
          'partner_bucket_opening_unique',
        ];
        for (const name of expected) {
          const found = indexes.find((i) => i.name === name);
          assert.ok(found && found.unique === true, `Expected unique index ${name} in ${JSON.stringify(indexNames)}`);
        }

        const partnerId = new Types.ObjectId();
        const assignmentId = new Types.ObjectId();
        const orderId = new Types.ObjectId();
        const reversesId = new Types.ObjectId();

        const expectDup = async (label: string, doc: Record<string, unknown>) => {
          try {
            await RiderLedgerEntry.collection.insertOne(doc);
            assert.fail(`Expected E11000 for ${label}`);
          } catch (err: unknown) {
            assert.equal(getMongoErrorCode(err), 11000, `Expected E11000 for ${label}`);
          }
        };

        const base = {
          partnerId,
          actorType: RiderLedgerActorType.ADMIN,
          actorId: adminUser._id.toHexString(),
          createdAt: new Date(),
        };

        // 1. partner_idempotency_unique
        const key1 = `idx-idem-${nextSeq()}`;
        await RiderLedgerEntry.collection.insertOne({
          ...base,
          bucket: RiderLedgerBucket.WALLET,
          entryType: RiderLedgerEntryType.ADMIN_ADJUSTMENT_CREDIT,
          direction: RiderLedgerDirection.CREDIT,
          amount: 100,
          signedDelta: 100,
          balanceBefore: 0,
          balanceAfter: 100,
          idempotencyKey: key1,
        });
        await expectDup('partner_idempotency_unique', {
          ...base,
          bucket: RiderLedgerBucket.WALLET,
          entryType: RiderLedgerEntryType.ADMIN_ADJUSTMENT_CREDIT,
          direction: RiderLedgerDirection.CREDIT,
          amount: 100,
          signedDelta: 100,
          balanceBefore: 100,
          balanceAfter: 200,
          idempotencyKey: key1,
        });

        // 2. assignment_delivery_commission_unique
        await RiderLedgerEntry.collection.insertOne({
          ...base,
          bucket: RiderLedgerBucket.WALLET,
          entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
          direction: RiderLedgerDirection.CREDIT,
          amount: 150,
          signedDelta: 150,
          balanceBefore: 100,
          balanceAfter: 250,
          assignmentId,
          orderId,
          orderNumber: 'OX-IDX-1',
          idempotencyKey: `idx-comm-a-${nextSeq()}`,
        });
        await expectDup('assignment_delivery_commission_unique', {
          ...base,
          bucket: RiderLedgerBucket.WALLET,
          entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
          direction: RiderLedgerDirection.CREDIT,
          amount: 150,
          signedDelta: 150,
          balanceBefore: 250,
          balanceAfter: 400,
          assignmentId,
          orderId,
          orderNumber: 'OX-IDX-1',
          idempotencyKey: `idx-comm-b-${nextSeq()}`,
        });

        // 3. assignment_cod_collected_unique
        await RiderLedgerEntry.collection.insertOne({
          ...base,
          bucket: RiderLedgerBucket.COD,
          entryType: RiderLedgerEntryType.COD_COLLECTED,
          direction: RiderLedgerDirection.INCREASE,
          amount: 1000,
          signedDelta: 1000,
          balanceBefore: 0,
          balanceAfter: 1000,
          assignmentId,
          orderId,
          orderNumber: 'OX-IDX-1',
          idempotencyKey: `idx-cod-a-${nextSeq()}`,
        });
        await expectDup('assignment_cod_collected_unique', {
          ...base,
          bucket: RiderLedgerBucket.COD,
          entryType: RiderLedgerEntryType.COD_COLLECTED,
          direction: RiderLedgerDirection.INCREASE,
          amount: 1000,
          signedDelta: 1000,
          balanceBefore: 1000,
          balanceAfter: 2000,
          assignmentId,
          orderId,
          orderNumber: 'OX-IDX-1',
          idempotencyKey: `idx-cod-b-${nextSeq()}`,
        });

        // 4. reverses_entry_unique
        await RiderLedgerEntry.collection.insertOne({
          ...base,
          bucket: RiderLedgerBucket.WALLET,
          entryType: RiderLedgerEntryType.REVERSAL,
          direction: RiderLedgerDirection.DEBIT,
          amount: 100,
          signedDelta: -100,
          balanceBefore: 250,
          balanceAfter: 150,
          reversesEntryId: reversesId,
          idempotencyKey: `idx-rev-a-${nextSeq()}`,
        });
        await expectDup('reverses_entry_unique', {
          ...base,
          bucket: RiderLedgerBucket.WALLET,
          entryType: RiderLedgerEntryType.REVERSAL,
          direction: RiderLedgerDirection.DEBIT,
          amount: 100,
          signedDelta: -100,
          balanceBefore: 150,
          balanceAfter: 50,
          reversesEntryId: reversesId,
          idempotencyKey: `idx-rev-b-${nextSeq()}`,
        });

        // 5. partner_bucket_opening_unique
        await RiderLedgerEntry.collection.insertOne({
          ...base,
          bucket: RiderLedgerBucket.WALLET,
          entryType: RiderLedgerEntryType.OPENING_BALANCE,
          direction: RiderLedgerDirection.OPENING,
          amount: 0,
          signedDelta: 0,
          balanceBefore: 0,
          balanceAfter: 0,
          idempotencyKey: `idx-open-a-${nextSeq()}`,
        });
        await expectDup('partner_bucket_opening_unique', {
          ...base,
          bucket: RiderLedgerBucket.WALLET,
          entryType: RiderLedgerEntryType.OPENING_BALANCE,
          direction: RiderLedgerDirection.OPENING,
          amount: 0,
          signedDelta: 0,
          balanceBefore: 0,
          balanceAfter: 0,
          idempotencyKey: `idx-open-b-${nextSeq()}`,
        });
      }
    );

    await runTest(
      'B4 [Real RS]: Concurrent duplicate adjustRiderWallet, reverseRiderLedgerEntry, recordOpeningBalance & recordDeliveryCompletionEntries stay consistent',
      async () => {
        const partner = await seedPartner({
          walletBalance: 500,
          codCollectedBalance: 0,
          initWalletOpening: true,
          initCodOpening: true,
        });

        // 1) Concurrent adjustRiderWallet with same idempotencyKey
        const sharedKey = `b4-adj-${nextSeq()}`;
        const adjResults = await Promise.all(
          Array.from({ length: 5 }, () =>
            adjustRiderWallet({
              partnerId: partner._id.toHexString(),
              delta: 200,
              idempotencyKey: sharedKey,
              actor: adminActor,
            })
          )
        );
        const adjEntryCount = await RiderLedgerEntry.countDocuments({
          partnerId: partner._id,
          idempotencyKey: sharedKey,
        });
        assert.equal(adjEntryCount, 1, 'Exactly 1 adjustment entry should exist');
        const firstAdjSuccess = adjResults.find(
          (r): r is Extract<typeof r, { success: true }> => r.success && Boolean(r.data)
        );
        const createdAdj = firstAdjSuccess?.data?.entry;
        assert.ok(createdAdj, 'At least one adjustRiderWallet call must succeed');

        // 2) Concurrent reverseRiderLedgerEntry with distinct keys for same original entry
        const revResults = await Promise.all(
          Array.from({ length: 5 }, (_, i) =>
            reverseRiderLedgerEntry({
              originalEntryId: createdAdj!._id.toString(),
              idempotencyKey: `b4-rev-${nextSeq()}-${i}`,
              actor: adminActor,
            })
          )
        );
        const revOk = revResults.filter((r) => r.success).length;
        const revCount = await RiderLedgerEntry.countDocuments({
          reversesEntryId: new Types.ObjectId(createdAdj!._id.toString()),
        });
        assert.equal(revOk, 1, `Exactly 1 reversal must succeed, got ${revOk}`);
        assert.equal(revCount, 1, 'Exactly 1 reversal entry must exist');

        // 3) Concurrent recordOpeningBalance with distinct cutoverBatchIds on fresh rider
        const fresh = await seedPartner({ walletBalance: 300, codCollectedBalance: 0 });
        const openResults = await Promise.all(
          Array.from({ length: 4 }, (_, i) =>
            recordOpeningBalance({
              partnerId: fresh._id.toHexString(),
              bucket: RiderLedgerBucket.WALLET,
              cutoverBatchId: `b4-batch-${nextSeq()}-${i}`,
              actor: adminActor,
            })
          )
        );
        const openDocCount = await RiderLedgerEntry.countDocuments({
          partnerId: fresh._id,
          bucket: RiderLedgerBucket.WALLET,
          entryType: RiderLedgerEntryType.OPENING_BALANCE,
        });
        assert.equal(openDocCount, 1, 'Exactly 1 opening balance doc may exist');
        assert.ok(
          openResults.some((r) => r.success && r.data?.status === 'created'),
          'Exactly one call should create the opening balance'
        );

        // 4) Concurrent recordDeliveryCompletionEntries for same assignmentId
        const assignId = new Types.ObjectId();
        const ordId = new Types.ObjectId();
        const compResults = await Promise.all(
          Array.from({ length: 3 }, () =>
            recordDeliveryCompletionEntries({
              partnerId: partner._id.toHexString(),
              assignmentId: assignId.toHexString(),
              orderId: ordId.toHexString(),
              orderNumber: `OX-B4-${nextSeq()}`,
              commissionAmount: 150,
              codAmount: 600,
              actor: adminActor,
            })
          )
        );
        const compOk = compResults.filter((r) => r.success).length;
        assert.equal(compOk, 1, `Exactly 1 completion entry batch must succeed, got ${compOk}`);

        setAdminSession();
        const rec = await reconcileRiderLedgerAction(partner._id.toHexString());
        assert.equal(rec.success, true);
        assert.equal(rec.data?.wallet.status, 'PASS');
        assert.equal(rec.data?.wallet.liveBalance, 650);
        assert.equal(rec.data?.cod.status, 'PASS');
        assert.equal(rec.data?.cod.liveBalance, 600);
      }
    );

    await runTest(
      'B5 [Real RS + Model Fault Injection]: Failed rider ledger insert rolls back DeliveryPartner balance & keeps reconciliation PASS',
      async () => {
        const partner = await seedPartner({
          walletBalance: 400,
          codCollectedBalance: 500,
          initWalletOpening: true,
          initCodOpening: true,
        });

        const origCreate = RiderLedgerEntry.create.bind(RiderLedgerEntry);
        RiderLedgerEntry.create = (async () => {
          throw new Error('Injected RiderLedgerEntry insert failure');
        }) as unknown as typeof RiderLedgerEntry.create;

        try {
          const adjFail = await adjustRiderWallet({
            partnerId: partner._id.toHexString(),
            delta: 250,
            idempotencyKey: `b5-adj-fail-${nextSeq()}`,
            actor: adminActor,
          });
          assert.equal(adjFail.success, false);

          const codFail = await settleRiderCod({
            partnerId: partner._id.toHexString(),
            amountReceived: 200,
            idempotencyKey: `b5-cod-fail-${nextSeq()}`,
            actor: adminActor,
          });
          assert.equal(codFail.success, false);
        } finally {
          RiderLedgerEntry.create = origCreate;
        }

        // Overdraft debit without fault injection
        const overdraft = await adjustRiderWallet({
          partnerId: partner._id.toHexString(),
          delta: -9999,
          idempotencyKey: `b5-overdraft-${nextSeq()}`,
          actor: adminActor,
        });
        assert.equal(overdraft.success, false);

        const after = await DeliveryPartner.findById(partner._id).lean();
        assert.equal(after?.walletBalance, 400);
        assert.equal(after?.codCollectedBalance, 500);
        setAdminSession();
        const rec = await reconcileRiderLedgerAction(partner._id.toHexString());
        assert.equal(rec.success, true);
        assert.equal(rec.data?.wallet.status, 'PASS');
        assert.equal(rec.data?.cod.status, 'PASS');
      }
    );

    // -----------------------------------------------------------------------
    // C. COD SETTLEMENT
    // -----------------------------------------------------------------------
    console.log('\n[C. COD Settlement]');

    await runTest(
      'C1 [Real RS]: Concurrent partial COD settlements exceeding balance never over-settle & reconcile PASS',
      async () => {
        const partner = await seedPartner({
          walletBalance: 250,
          codCollectedBalance: 1000,
          initWalletOpening: true,
          initCodOpening: true,
        });
        setAdminSession();

        const results = await Promise.all(
          Array.from({ length: 5 }, (_, i) =>
            settleRiderCodAction({
              partnerId: partner._id.toHexString(),
              amountReceived: 400,
              idempotencyKey: `c1-settle-${nextSeq()}-${i}`,
              note: 'Concurrent partial settlement',
            })
          )
        );
        const succeeded = results.filter((r) => r.success).length;
        const after = await DeliveryPartner.findById(partner._id).lean();
        const settlementCount = await RiderLedgerEntry.countDocuments({
          partnerId: partner._id,
          entryType: RiderLedgerEntryType.COD_OFFICE_SETTLEMENT,
        });

        assert.ok(succeeded >= 1 && succeeded <= 2, `Expected 1..2 settlements to succeed, got ${succeeded}`);
        assert.equal(settlementCount, succeeded);
        assert.equal(after?.codCollectedBalance, 1000 - succeeded * 400);
        assert.equal(after?.walletBalance, 250, 'Wallet balance must be untouched by COD settlement');

        const rec = await reconcileRiderLedgerAction(partner._id.toHexString());
        assert.equal(rec.success, true);
        assert.equal(rec.data?.cod.status, 'PASS');
        assert.equal(rec.data?.wallet.status, 'PASS');
        console.log(
          `        Note (C1): ${succeeded}/5 succeeded (400 PKR each on 1000 PKR COD; remaining=${after?.codCollectedBalance})`
        );

        // 2-way race of 700 on 1000
        const partner2 = await seedPartner({
          walletBalance: 100,
          codCollectedBalance: 1000,
          initWalletOpening: true,
          initCodOpening: true,
        });
        const r2 = await Promise.all([
          settleRiderCodAction({
            partnerId: partner2._id.toHexString(),
            amountReceived: 700,
            idempotencyKey: `c1-2w-a-${nextSeq()}`,
            note: 'Two-way settle A',
          }),
          settleRiderCodAction({
            partnerId: partner2._id.toHexString(),
            amountReceived: 700,
            idempotencyKey: `c1-2w-b-${nextSeq()}`,
            note: 'Two-way settle B',
          }),
        ]);
        const s2 = r2.filter((r) => r.success).length;
        const after2 = await DeliveryPartner.findById(partner2._id).lean();
        assert.equal(s2, 1, 'Exactly 1 of 2 concurrent 700-PKR COD settlements on 1000 PKR must succeed');
        assert.equal(after2?.codCollectedBalance, 300);
        assert.equal(after2?.walletBalance, 100);
      }
    );

    await runTest(
      'C2 [Real RS]: Soft-deleted rider COD settlement succeeds without altering walletBalance or isDeleted; wallet adjust blocked',
      async () => {
        const partner = await seedPartner({
          walletBalance: 600,
          codCollectedBalance: 900,
          isDeleted: true,
          initWalletOpening: true,
          initCodOpening: true,
        });
        setAdminSession();

        const settleRes = await settleRiderCodAction({
          partnerId: partner._id.toHexString(),
          amountReceived: 400,
          idempotencyKey: `c2-del-cod-${nextSeq()}`,
          note: 'Post-offboarding COD recovery',
        });
        assert.equal(settleRes.success, true);
        assert.equal(settleRes.data?.balanceAfter, 500);

        const walletAdjRes = await adjustRiderWalletAction({
          partnerId: partner._id.toHexString(),
          direction: 'credit',
          amount: 100,
          idempotencyKey: `c2-del-wal-${nextSeq()}`,
          note: 'Should be blocked',
        });
        assert.equal(walletAdjRes.success, false);
        assert.match(walletAdjRes.error ?? '', /soft-deleted/i);

        const after = await DeliveryPartner.findById(partner._id).lean();
        assert.equal(after?.isDeleted, true, 'isDeleted must remain true');
        assert.equal(after?.walletBalance, 600, 'walletBalance must remain untouched');
        assert.equal(after?.codCollectedBalance, 500);

        const rec = await reconcileRiderLedgerAction(partner._id.toHexString());
        assert.equal(rec.success, true);
        assert.equal(rec.data?.wallet.status, 'PASS');
        assert.equal(rec.data?.cod.status, 'PASS');
      }
    );

    // -----------------------------------------------------------------------
    // D. DELIVERY COMPLETION
    // -----------------------------------------------------------------------
    console.log('\n[D. Delivery Completion]');

    await runTest(
      'D1 [Real RS]: Concurrent duplicate DELIVERED attempts credit commission/COD/totalDeliveries exactly once',
      async () => {
        const partner = await seedPartner({
          walletBalance: 0,
          codCollectedBalance: 0,
          totalDeliveries: 0,
          initWalletOpening: true,
          initCodOpening: true,
        });
        const { order, assignment } = await seedOrderAndAssignment({
          partnerId: partner._id,
          partnerName: partner.name,
          partnerPhone: partner.phone,
          totalAmount: 3500,
          codAmount: 3500,
        });
        setAdminSession();

        const results = await Promise.all(
          Array.from({ length: 4 }, () =>
            updateRiderAssignmentStatus({
              assignmentId: assignment._id.toHexString(),
              partnerId: partner._id.toHexString(),
              status: DeliveryAssignmentStatus.DELIVERED,
            })
          )
        );
        const succeeded = results.filter((r) => r.success).length;
        assert.equal(succeeded, 1, `Exactly 1 concurrent DELIVERED completion must succeed, got ${succeeded}`);

        const afterOrder = await Order.findById(order._id).lean();
        const afterAssignment = await DeliveryAssignment.findById(assignment._id).lean();
        const afterPartner = await DeliveryPartner.findById(partner._id).lean();
        const commCount = await RiderLedgerEntry.countDocuments({
          assignmentId: assignment._id,
          entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
        });
        const codCount = await RiderLedgerEntry.countDocuments({
          assignmentId: assignment._id,
          entryType: RiderLedgerEntryType.COD_COLLECTED,
        });
        const logCount = await DeliveryLog.countDocuments({ assignmentId: assignment._id });

        assert.equal(afterOrder?.status, OrderStatus.DELIVERED);
        assert.equal(afterOrder?.paymentStatus, PaymentStatus.PAID);
        assert.equal(afterAssignment?.status, DeliveryAssignmentStatus.DELIVERED);
        assert.equal(afterAssignment?.codCollected, true);
        assert.equal(afterAssignment?.isActive, false);
        assert.equal(afterPartner?.walletBalance, 150);
        assert.equal(afterPartner?.codCollectedBalance, 3500);
        assert.equal(afterPartner?.totalDeliveries, 1);
        assert.equal(commCount, 1);
        assert.equal(codCount, 1);
        assert.equal(logCount, 1);

        const rec = await reconcileRiderLedgerAction(partner._id.toHexString());
        assert.equal(rec.success, true);
        assert.equal(rec.data?.wallet.status, 'PASS');
        assert.equal(rec.data?.cod.status, 'PASS');
      }
    );

    await runTest(
      'D2 [Real RS]: Missing required opening balance rolls back entire DELIVERED transaction across all collections',
      async () => {
        // Subcase 1: COD order with WALLET opening present but COD opening missing
        const p1 = await seedPartner({
          walletBalance: 0,
          codCollectedBalance: 0,
          initWalletOpening: true,
          initCodOpening: false,
        });
        const s1 = await seedOrderAndAssignment({
          partnerId: p1._id,
          partnerName: p1.name,
          partnerPhone: p1.phone,
          totalAmount: 2500,
          codAmount: 2500,
        });
        setAdminSession();
        const r1 = await updateRiderAssignmentStatus({
          assignmentId: s1.assignment._id.toHexString(),
          partnerId: p1._id.toHexString(),
          status: DeliveryAssignmentStatus.DELIVERED,
        });
        assert.equal(r1.success, false);
        assert.match(r1.error ?? '', /opening balance/i);

        const o1 = await Order.findById(s1.order._id).lean();
        const a1 = await DeliveryAssignment.findById(s1.assignment._id).lean();
        const partner1 = await DeliveryPartner.findById(p1._id).lean();
        assert.equal(o1?.status, OrderStatus.OUT_FOR_DELIVERY);
        assert.equal(o1?.paymentStatus, PaymentStatus.PENDING);
        assert.equal(a1?.status, DeliveryAssignmentStatus.OUT_FOR_DELIVERY);
        assert.equal(a1?.codCollected, false);
        assert.equal(a1?.isActive, true);
        assert.equal(partner1?.walletBalance, 0);
        assert.equal(partner1?.codCollectedBalance, 0);
        assert.equal(partner1?.totalDeliveries, 0);
        assert.equal(await RiderLedgerEntry.countDocuments({ assignmentId: s1.assignment._id }), 0);
        assert.equal(await DeliveryLog.countDocuments({ assignmentId: s1.assignment._id }), 0);

        // Subcase 2: Prepaid zero-COD order with WALLET opening missing
        const p2 = await seedPartner({
          walletBalance: 0,
          codCollectedBalance: 0,
          initWalletOpening: false,
          initCodOpening: false,
        });
        const s2 = await seedOrderAndAssignment({
          partnerId: p2._id,
          partnerName: p2.name,
          partnerPhone: p2.phone,
          totalAmount: 1800,
          codAmount: 0,
          paymentStatus: PaymentStatus.PAID,
        });
        const r2 = await updateRiderAssignmentStatus({
          assignmentId: s2.assignment._id.toHexString(),
          partnerId: p2._id.toHexString(),
          status: DeliveryAssignmentStatus.DELIVERED,
        });
        assert.equal(r2.success, false);
        const o2 = await Order.findById(s2.order._id).lean();
        const a2 = await DeliveryAssignment.findById(s2.assignment._id).lean();
        const partner2 = await DeliveryPartner.findById(p2._id).lean();
        assert.equal(o2?.status, OrderStatus.OUT_FOR_DELIVERY);
        assert.equal(a2?.status, DeliveryAssignmentStatus.OUT_FOR_DELIVERY);
        assert.equal(partner2?.walletBalance, 0);
        assert.equal(partner2?.totalDeliveries, 0);
        assert.equal(await RiderLedgerEntry.countDocuments({ assignmentId: s2.assignment._id }), 0);
        assert.equal(await DeliveryLog.countDocuments({ assignmentId: s2.assignment._id }), 0);
      }
    );

    await runTest(
      'D3 [Real RS + Model Fault Injection]: DeliveryLog.create failure rolls back Order, Assignment, Partner & Ledger',
      async () => {
        const partner = await seedPartner({
          walletBalance: 100,
          codCollectedBalance: 200,
          totalDeliveries: 3,
          initWalletOpening: true,
          initCodOpening: true,
        });
        const { order, assignment } = await seedOrderAndAssignment({
          partnerId: partner._id,
          partnerName: partner.name,
          partnerPhone: partner.phone,
          totalAmount: 4200,
          codAmount: 4200,
        });
        setAdminSession();

        const origLogCreate = DeliveryLog.create.bind(DeliveryLog);
        DeliveryLog.create = (async () => {
          throw new Error('Injected DeliveryLog insert failure');
        }) as unknown as typeof DeliveryLog.create;

        let res;
        try {
          res = await updateRiderAssignmentStatus({
            assignmentId: assignment._id.toHexString(),
            partnerId: partner._id.toHexString(),
            status: DeliveryAssignmentStatus.DELIVERED,
          });
        } finally {
          DeliveryLog.create = origLogCreate;
        }

        assert.equal(res.success, false);
        const afterOrder = await Order.findById(order._id).lean();
        const afterAssignment = await DeliveryAssignment.findById(assignment._id).lean();
        const afterPartner = await DeliveryPartner.findById(partner._id).lean();

        assert.equal(afterOrder?.status, OrderStatus.OUT_FOR_DELIVERY);
        assert.equal(afterOrder?.paymentStatus, PaymentStatus.PENDING);
        assert.equal(afterOrder?.deliveredAt, undefined);
        assert.equal(afterAssignment?.status, DeliveryAssignmentStatus.OUT_FOR_DELIVERY);
        assert.equal(afterAssignment?.codCollected, false);
        assert.equal(afterAssignment?.isActive, true);
        assert.equal(afterPartner?.walletBalance, 100);
        assert.equal(afterPartner?.codCollectedBalance, 200);
        assert.equal(afterPartner?.totalDeliveries, 3);
        assert.equal(await RiderLedgerEntry.countDocuments({ assignmentId: assignment._id }), 0);
        assert.equal(await DeliveryLog.countDocuments({ assignmentId: assignment._id }), 0);

        const rec = await reconcileRiderLedgerAction(partner._id.toHexString());
        assert.equal(rec.success, true);
        assert.equal(rec.data?.wallet.status, 'PASS');
        assert.equal(rec.data?.cod.status, 'PASS');
      }
    );

    // -----------------------------------------------------------------------
    // E. UNKNOWN COMMIT OUTCOME (Controlled Session Commit Wrapper — NOT network drop)
    // -----------------------------------------------------------------------
    console.log('\n[E. Unknown Commit Outcome (Controlled Session Commit Wrapper)]');

    await runTest(
      'E1 [Real RS + Session Commit Wrapper]: Single UnknownTransactionCommitResult retries commit on same session without body replay',
      async () => {
        const partner = await seedPartner({
          walletBalance: 0,
          codCollectedBalance: 1000,
          initWalletOpening: true,
          initCodOpening: true,
        });

        const origStartSession = mongoose.startSession.bind(mongoose);
        let commitCalls = 0;
        let abortCalls = 0;
        let bodyCalls = 0;

        mongoose.startSession = (async () => {
          const realSession = await origStartSession();
          const origCommit = realSession.commitTransaction.bind(realSession);
          const origAbort = realSession.abortTransaction.bind(realSession);
          realSession.commitTransaction = async () => {
            commitCalls++;
            if (commitCalls === 1) {
              throw makeLabeledError('Wrapped UnknownTransactionCommitResult #1', [
                'UnknownTransactionCommitResult',
              ]);
            }
            return origCommit();
          };
          realSession.abortTransaction = async () => {
            abortCalls++;
            return origAbort();
          };
          return realSession;
        }) as unknown as typeof mongoose.startSession;

        const key = `e1-unk-once-${nextSeq()}`;
        try {
          const out = await executeWithOptionalTransaction(
            async (session) => {
              bodyCalls++;
              const res = await settleRiderCod(
                {
                  partnerId: partner._id.toHexString(),
                  amountReceived: 300,
                  idempotencyKey: key,
                  actor: adminActor,
                },
                { session }
              );
              return res;
            },
            { maxRetries: 3, maxCommitRetries: 4, retryBaseDelayMs: 5, retryMaxDelayMs: 15, maxRetryTimeMs: 500 }
          );
          assert.equal(out.success, true);
          assert.equal(out.data?.balanceAfter, 700);
        } finally {
          mongoose.startSession = origStartSession;
        }

        assert.equal(bodyCalls, 1, 'Transaction body must NEVER be replayed on UnknownTransactionCommitResult');
        assert.equal(commitCalls, 2, 'Commit must retry once on the same real session');
        assert.equal(abortCalls, 0, 'abortTransaction must NOT be called on uncertain commit');

        setAdminSession();
        const rec = await reconcileRiderLedgerAction(partner._id.toHexString());
        assert.equal(rec.success, true);
        assert.equal(rec.data?.cod.status, 'PASS');
        assert.equal(rec.data?.cod.liveBalance, 700);
      }
    );

    await runTest(
      'E2 [Real RS + Session Commit Wrapper]: Exhausted UnknownTransactionCommitResult (uncommitted) returns uncertain error without claiming rollback or replaying body',
      async () => {
        const partner = await seedPartner({
          walletBalance: 0,
          codCollectedBalance: 1000,
          initWalletOpening: true,
          initCodOpening: true,
        });

        const origStartSession = mongoose.startSession.bind(mongoose);
        let commitCalls = 0;
        let explicitAbortCalls = 0;
        let endSessionAbortCalls = 0;
        let insideEndSession = false;
        let bodyCalls = 0;

        mongoose.startSession = (async () => {
          const realSession = await origStartSession();
          const origAbort = realSession.abortTransaction.bind(realSession);
          const origEndSession = realSession.endSession.bind(realSession);
          realSession.commitTransaction = async () => {
            commitCalls++;
            throw makeLabeledError('Wrapped persistent UnknownTransactionCommitResult', [
              'UnknownTransactionCommitResult',
              'TransientTransactionError',
            ]);
          };
          realSession.abortTransaction = async () => {
            if (insideEndSession) {
              endSessionAbortCalls++;
            } else {
              explicitAbortCalls++;
            }
            return origAbort();
          };
          realSession.endSession = async (...args: Parameters<typeof origEndSession>) => {
            insideEndSession = true;
            try {
              return await origEndSession(...args);
            } finally {
              insideEndSession = false;
            }
          };
          return realSession;
        }) as unknown as typeof mongoose.startSession;

        const key = `e2-unk-exh-${nextSeq()}`;
        let caughtErr: unknown;
        try {
          await executeWithOptionalTransaction(
            async (session) => {
              bodyCalls++;
              return settleRiderCod(
                {
                  partnerId: partner._id.toHexString(),
                  amountReceived: 300,
                  idempotencyKey: key,
                  actor: adminActor,
                },
                { session }
              );
            },
            { maxRetries: 4, maxCommitRetries: 3, retryBaseDelayMs: 5, retryMaxDelayMs: 10, maxRetryTimeMs: 500 }
          );
        } catch (err: unknown) {
          caughtErr = err;
        } finally {
          mongoose.startSession = origStartSession;
        }

        const { handleActionError } = await import('../lib/error-handler');
        const mapped = handleActionError(caughtErr);
        assert.equal(mapped.success, false);
        assert.match(mapped.error ?? '', /may have been applied/i);
        assert.ok(!/no changes were applied|rolled back/i.test(mapped.error ?? ''), 'Must NOT falsely claim rollback');
        assert.equal(bodyCalls, 1, 'Transaction body must NEVER be replayed');
        assert.equal(commitCalls, 3, 'Should retry commit up to maxCommitRetries');
        assert.equal(
          explicitAbortCalls,
          0,
          'executeWithOptionalTransaction must NOT explicitly call abortTransaction on uncertain commit'
        );
        console.log(
          `        Note (E2): explicitAbortCalls=${explicitAbortCalls}, driverEndSessionAbortCalls=${endSessionAbortCalls}`
        );

        const after = await DeliveryPartner.findById(partner._id).lean();
        assert.equal(after?.codCollectedBalance, 1000, 'Real server did not commit in E2 wrapper');
      }
    );

    await runTest(
      'E3 [Real RS + Session Commit Wrapper]: Commit ACTUALLY succeeded on server before wrapper threw UnknownTransactionCommitResult — idempotent retry converges cleanly',
      async () => {
        const partner = await seedPartner({
          walletBalance: 0,
          codCollectedBalance: 1000,
          initWalletOpening: true,
          initCodOpening: true,
        });

        const origStartSession = mongoose.startSession.bind(mongoose);
        let didRealCommit = false;
        let commitCalls = 0;
        let abortCalls = 0;
        let startSessionCalls = 0;

        mongoose.startSession = (async () => {
          startSessionCalls++;
          const realSession = await origStartSession();
          const origCommit = realSession.commitTransaction.bind(realSession);
          const origAbort = realSession.abortTransaction.bind(realSession);
          realSession.commitTransaction = async () => {
            commitCalls++;
            if (!didRealCommit) {
              didRealCommit = true;
              await origCommit();
            }
            throw makeLabeledError('Wrapped UnknownTransactionCommitResult after real commit', [
              'UnknownTransactionCommitResult',
            ]);
          };
          realSession.abortTransaction = async () => {
            abortCalls++;
            return origAbort();
          };
          return realSession;
        }) as unknown as typeof mongoose.startSession;

        const key = `e3-unk-postcommit-${nextSeq()}`;
        let res;
        try {
          res = await settleRiderCod({
            partnerId: partner._id.toHexString(),
            amountReceived: 350,
            idempotencyKey: key,
            actor: adminActor,
          });
        } finally {
          mongoose.startSession = origStartSession;
        }

        assert.equal(res.success, false, 'Caller must receive uncertain-outcome error');
        assert.match(res.error ?? '', /may have been applied/i);
        assert.ok(!/no changes were applied|rolled back/i.test(res.error ?? ''), 'Must NOT falsely claim rollback');
        assert.equal(startSessionCalls, 1, 'Must NOT open a retry session / replay body on uncertain commit');
        assert.equal(abortCalls, 0, 'Must NOT abort on uncertain commit');
        assert.ok(commitCalls >= 1, 'Commit should have been attempted');

        const postCommitPartner = await DeliveryPartner.findById(partner._id).lean();
        assert.equal(postCommitPartner?.codCollectedBalance, 650, 'Server DID commit the settlement');

        // Safe retry with SAME idempotencyKey converges cleanly via idempotentReplay
        const replay = await settleRiderCod({
          partnerId: partner._id.toHexString(),
          amountReceived: 350,
          idempotencyKey: key,
          actor: adminActor,
        });
        assert.equal(replay.success, true);
        assert.equal(replay.data?.idempotentReplay, true);
        assert.equal(replay.data?.balanceAfter, 650);

        const settlementEntries = await RiderLedgerEntry.countDocuments({
          partnerId: partner._id,
          idempotencyKey: key,
        });
        assert.equal(settlementEntries, 1, 'Retry with same idempotencyKey must not duplicate ledger entry');

        setAdminSession();
        const rec = await reconcileRiderLedgerAction(partner._id.toHexString());
        assert.equal(rec.success, true);
        assert.equal(rec.data?.cod.status, 'PASS');
        assert.equal(rec.data?.cod.liveBalance, 650);
      }
    );

    console.log(
      `\nFinancial Tx Real RS Summary: ${passed} passed, ${failed} failed, ${skipped} skipped.`
    );
    if (failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    moduleRuntime._load = origLoad;
    if (savedNodeEnv === undefined) delete mutableEnv.NODE_ENV;
    else mutableEnv.NODE_ENV = savedNodeEnv;
    if (savedNextAuthSecret === undefined) delete mutableEnv.NEXTAUTH_SECRET;
    else mutableEnv.NEXTAUTH_SECRET = savedNextAuthSecret;

    if (connected && mongoose.connection.readyState === 1) {
      await mongoose.connection.db?.dropDatabase().catch(() => null);
    }
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
    try {
      const { resetTransactionTopologyCache } = await import('../lib/services/wallet.service');
      resetTransactionTopologyCache();
    } catch {
      // Ignore cleanup reset failure
    }
    await envHandle.cleanup();
  }
}

main().catch((err: unknown) => {
  console.error('Unhandled financial-tx replica-set test runner error:', err);
  process.exit(1);
});
