/**
 * @file scripts/master-implementation-test.ts
 * @description Offline verification suite covering Workstreams A–F of the Bajaur OX Shoes
 * Master Implementation Prompt. Zero real MongoDB connections or writes.
 * Strict TypeScript: ZERO `any`.
 */

import assert from 'node:assert/strict';
import mongoose, { Types } from 'mongoose';
import { Order } from '../models/Order';
import { DeliveryAssignment } from '../models/DeliveryAssignment';
import { RiderLedgerEntry } from '../models/RiderLedgerEntry';
import {
  MigrationRecord,
  migrationRegistry,
  runMigrations,
  validateMigrationOptions,
  type RunMigrationsOptions,
} from '../lib/db/migrate';
import {
  connectToDatabase,
  disconnectFromDatabase,
  extractMongoHostInfo,
  normalizeExpectedHostList,
  redactMongoUris,
  sanitizeMongoLogMessage,
  verifyExpectedMongoHost,
} from '../lib/db/connect';
import { parseMigrationCliArgs } from './run-migrations';
import {
  executeWithOptionalTransaction,
  resetTransactionTopologyCache,
  TransactionUnavailableError,
  TransactionCommitUncertainError,
  isTransientTransactionError,
  isUnknownCommitResultError,
  addCreditInternal,
  deductCreditInternal,
} from '../lib/services/wallet.service';
import { handleActionError } from '../lib/error-handler';
import Module from 'node:module';
import {
  buildOrderSnapshotRestoreUpdate,
  canAssignOrderStatus,
  canReassignAssignment,
  canTransitionOrderStatus,
  canUnassignAssignment,
  evaluateDeliveryCompletionCod,
  getSelectableOrderStatuses,
  isCityCompatible,
  isOrderBlockedFromDispatchQueue,
  isTerminalOrderStatus,
} from '../lib/delivery-lifecycle';
import { matchesIdempotencyRequestIntent } from '../lib/order-idempotency';
import { checkoutOrderSchema } from '../lib/validators';
import { calculateCouponDiscount, calculateOrderTotals } from '../lib/pricing';
import { validateCouponRules } from '../lib/coupon-validator';
import {
  CodCollectionStatus,
  CouponType,
  DeliveryAssignmentEndReason,
  DeliveryAssignmentStatus,
  DeliveryPartnerStatus,
  Department,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  ReferralStatus,
  TransactionStatus,
  UserRole,
  type ICoupon,
} from '../types';
import { User } from '../models/User';
import { Product } from '../models/Product';
import { Coupon } from '../models/Coupon';
import { CouponUsage } from '../models/CouponUsage';
import { Notification } from '../models/Notification';
import { WalletTransaction } from '../models/WalletTransaction';
import { DeliveryLog } from '../models/DeliveryLog';
import { DeliveryPartner } from '../models/DeliveryPartner';
import { Referral } from '../models/Referral';
import { MockDb } from '../lib/db/mock-store';
import { generateQ18ReconciliationReport } from './q18-reconciliation-report';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err: unknown) {
    failed++;
    console.error(`  FAIL  ${name}`);
    console.error(`        ${err instanceof Error ? err.message : String(err)}`);
  }
}

function makeLabeledError(message: string, labels: string[]): Error {
  const err = new Error(message) as Error & {
    errorLabels: string[];
    hasErrorLabel: (label: string) => boolean;
  };
  err.errorLabels = labels;
  err.hasErrorLabel = (label: string) => labels.includes(label);
  return err;
}

async function runStepViaProtectedRunner(
  onlyStep: string,
  dryRun: boolean
): Promise<void> {
  const origEnvUri = process.env.MONGODB_URI;
  const origEnvDbName = process.env.MONGODB_DB_NAME;
  const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origNameDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'name');
  const origConnect = mongoose.connect;
  const origRecordFind = MigrationRecord.find;
  const origRecordCreate = MigrationRecord.create;
  const MigrationLockModel = mongoose.models.MigrationLock as
    | {
        findOneAndUpdate: unknown;
        findOne: unknown;
        updateOne: unknown;
      }
    | undefined;
  const origLockFindOneAndUpdate = MigrationLockModel?.findOneAndUpdate;
  const origLockFindOne = MigrationLockModel?.findOne;
  const origLockUpdateOne = MigrationLockModel?.updateOne;
  const cache = (global as { mongooseConnectionCache?: { conn: unknown; promise: unknown } })
    .mongooseConnectionCache;
  const prevConn = cache?.conn;
  const prevPromise = cache?.promise;

  let simReady = 0;
  let heldOwnerId: string | null = null;

  try {
    if (cache) {
      cache.conn = null;
      cache.promise = null;
    }
    process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017/oxshoes_offline_test';
    process.env.MONGODB_DB_NAME = 'oxshoes_offline_test';
    Object.defineProperty(mongoose.connection, 'readyState', {
      get: () => simReady,
      configurable: true,
    });
    Object.defineProperty(mongoose.connection, 'name', {
      value: 'oxshoes_offline_test',
      configurable: true,
    });
    (mongoose as unknown as { connect: unknown }).connect = async () => {
      simReady = 1;
      return mongoose;
    };
    MigrationRecord.find = (() => ({
      sort: () => ({ lean: async () => [] }),
    })) as unknown as typeof MigrationRecord.find;
    MigrationRecord.create = (async () => []) as unknown as typeof MigrationRecord.create;
    if (MigrationLockModel) {
      MigrationLockModel.findOneAndUpdate = async (
        _filter: unknown,
        update: { $set?: { ownerId?: string } }
      ) => {
        heldOwnerId = update?.$set?.ownerId ?? null;
        return { _id: 'migration_lock', isLocked: true, ownerId: heldOwnerId };
      };
      MigrationLockModel.findOne = async (filter: { ownerId?: string }) =>
        heldOwnerId && filter?.ownerId === heldOwnerId
          ? { _id: 'migration_lock', isLocked: true, ownerId: heldOwnerId }
          : null;
      MigrationLockModel.updateOne = async () => ({ modifiedCount: 1 });
    }

    const report = await runMigrations({
      onlyStep,
      dryRun,
      ...(dryRun ? {} : { confirmProduction: true }),
      expectedDb: 'oxshoes_offline_test',
      expectedHost: 'offline-stub.invalid',
    });
    if (!report.success) {
      throw new Error(report.errors?.join('\n') || `Migration ${onlyStep} failed`);
    }
  } finally {
    (mongoose as unknown as { connect: unknown }).connect = origConnect;
    MigrationRecord.find = origRecordFind;
    MigrationRecord.create = origRecordCreate;
    if (MigrationLockModel) {
      MigrationLockModel.findOneAndUpdate = origLockFindOneAndUpdate;
      MigrationLockModel.findOne = origLockFindOne;
      MigrationLockModel.updateOne = origLockUpdateOne;
    }
    if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
    else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
    if (origNameDesc) Object.defineProperty(mongoose.connection, 'name', origNameDesc);
    else delete (mongoose.connection as unknown as Record<string, unknown>).name;
    if (origEnvUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = origEnvUri;
    if (origEnvDbName === undefined) delete process.env.MONGODB_DB_NAME;
    else process.env.MONGODB_DB_NAME = origEnvDbName;
    if (cache) {
      cache.conn = prevConn ?? null;
      cache.promise = prevPromise ?? null;
    }
  }
}

async function run(): Promise<void> {
  console.log('=== Bajaur OX Shoes Master Implementation Offline Verification ===\n');

  // -------------------------------------------------------------------------
  // WORKSTREAM A: Schema Indexes, Q7, Migration Runner Safety
  // -------------------------------------------------------------------------
  console.log('[Workstream A — Migrations & Indexes]');

  await test('A1: Order schema defines Q7 unique partial indexes for idempotencyKey and verificationToken', () => {
    const indexes = Order.schema.indexes();
    const idem = indexes.find(([, opts]) => opts.name === 'idempotencyKey_1');
    const ver = indexes.find(([, opts]) => opts.name === 'verificationToken_1');

    assert.ok(idem, 'idempotencyKey_1 index missing');
    assert.equal(idem[0].idempotencyKey, 1);
    assert.equal(idem[1].unique, true);
    assert.equal(Boolean(idem[1].sparse), false);
    assert.deepEqual(idem[1].partialFilterExpression, { idempotencyKey: { $type: 'string' } });

    assert.ok(ver, 'verificationToken_1 index missing');
    assert.equal(ver[0].verificationToken, 1);
    assert.equal(ver[1].unique, true);
    assert.equal(Boolean(ver[1].sparse), false);
    assert.deepEqual(ver[1].partialFilterExpression, { verificationToken: { $type: 'string' } });
  });

  await test('A2: Order schema rejects empty and whitespace-only idempotencyKey and verificationToken', () => {
    const emptyIdem = new Order({
      orderNumber: 'OX-2026-9001',
      orderItems: [],
      subtotal: 100,
      taxAmount: 17,
      shippingCharges: 0,
      totalAmount: 117,
      shippingAddress: { fullName: 'A', phone: '+923001234567', street: 'S', city: 'Lahore' },
      paymentMethod: PaymentMethod.COD,
      idempotencyKey: '   ',
      verificationToken: '',
    });
    const validationErr = emptyIdem.validateSync();
    assert.ok(validationErr?.errors?.idempotencyKey, 'Should reject whitespace idempotencyKey');
    assert.ok(validationErr?.errors?.verificationToken, 'Should reject empty verificationToken');
  });

  await test('A3: RiderLedgerEntry retains all 8 expected indexes (5 unique + 3 reporting)', () => {
    const indexes = RiderLedgerEntry.schema.indexes();
    assert.equal(indexes.length, 8);
    const uniqueCount = indexes.filter(([, opts]) => opts.unique === true).length;
    assert.equal(uniqueCount, 5);
  });

  await test('A4: Migration registry includes immutable metadata for steps 005, 007, 008, 009 with hasDryRun', () => {
    for (const name of [
      '005_create_order_idempotency_index',
      '007_create_rider_ledger_indexes',
      '008_create_order_verification_token_partial_index',
      '009_create_delivery_assignment_active_unique_index',
    ]) {
      const step = migrationRegistry.find((s) => s.name === name);
      assert.ok(step, `Missing migration step ${name}`);
      assert.equal(step.hasDryRun, true, `Step ${name} must report hasDryRun=true`);
      assert.equal('up' in step, false, `Step ${name} must not expose executable up()`);
      assert.equal('dryRun' in step, false, `Step ${name} must not expose executable dryRun()`);
      assert.equal('down' in step, false, `Step ${name} must not expose executable down()`);
    }
  });

  await test('A5: Bare migration CLI & validateMigrationOptions fail closed', () => {
    assert.throws(() => parseMigrationCliArgs([]), /bare invocation disabled/i);
    assert.throws(() => validateMigrationOptions({}), /Explicit migration selection required/i);
    assert.throws(
      () => parseMigrationCliArgs(['--step=005_create_order_idempotency_index', '--all']),
      /Cannot combine/i
    );
    const parsedStep = parseMigrationCliArgs([
      '--step=008_create_order_verification_token_partial_index',
      '--dry-run',
      '--expected-db=oxshoes_test',
      '--expected-host=offline-stub.invalid',
    ]);
    assert.equal(parsedStep.onlyStep, '008_create_order_verification_token_partial_index');
    assert.equal(parsedStep.dryRun, true);
    assert.equal(parsedStep.expectedDb, 'oxshoes_test');
    assert.equal(parsedStep.expectedHost, 'offline-stub.invalid');
  });

  await test('A6: Production migration without --confirm-production, --expected-db, and --expected-host fails closed', () => {
    const prevEnv = process.env.NODE_ENV;
    const mutableEnv = process.env as Record<string, string | undefined>;
    try {
      mutableEnv.NODE_ENV = 'production';
      assert.throws(
        () =>
          validateMigrationOptions({
            onlyStep: '009_create_delivery_assignment_active_unique_index',
            dryRun: false,
          } as RunMigrationsOptions),
        /expected-db=<dbName> and --expected-host=<host> are required regardless of NODE_ENV/i
      );
      assert.throws(
        () =>
          validateMigrationOptions({
            onlyStep: '009_create_delivery_assignment_active_unique_index',
            dryRun: false,
            confirmProduction: true,
            expectedDb: 'oxshoes_prod',
          }),
        /expected-db=<dbName> and --expected-host=<host> are required regardless of NODE_ENV/i
      );
      assert.throws(
        () =>
          validateMigrationOptions({
            onlyStep: '009_create_delivery_assignment_active_unique_index',
            dryRun: false,
            expectedDb: 'oxshoes_prod',
            expectedHost: 'cluster0.fake.mongodb.net',
          }),
        /Migration apply blocked.*--confirm-production.*regardless of NODE_ENV/i
      );
      assert.throws(
        () =>
          validateMigrationOptions({
            onlyStep: '009_create_delivery_assignment_active_unique_index',
            dryRun: true,
          }),
        /expected-db=<dbName> and --expected-host=<host> are required regardless of NODE_ENV/i
      );
      assert.throws(
        () =>
          validateMigrationOptions({
            onlyStep: '009_create_delivery_assignment_active_unique_index',
            dryRun: true,
            expectedDb: 'oxshoes_prod',
          }),
        /expected-db=<dbName> and --expected-host=<host> are required regardless of NODE_ENV/i
      );
      assert.doesNotThrow(() =>
        validateMigrationOptions({
          onlyStep: '009_create_delivery_assignment_active_unique_index',
          dryRun: true,
          expectedDb: 'oxshoes_prod',
          expectedHost: 'cluster0.fake.mongodb.net',
        })
      );
      assert.doesNotThrow(() =>
        validateMigrationOptions({
          onlyStep: '009_create_delivery_assignment_active_unique_index',
          dryRun: false,
          confirmProduction: true,
          expectedDb: 'oxshoes_prod',
          expectedHost: 'cluster0.fake.mongodb.net',
        })
      );
    } finally {
      mutableEnv.NODE_ENV = prevEnv;
    }
  });

  // -------------------------------------------------------------------------
  // WORKSTREAM A Step 005/008/009 dry-run preflight conflict/duplicate checks
  // -------------------------------------------------------------------------
  await test('A7: Step 005 fails closed on conflicting sparse index without dropping it', async () => {
    let dropped = false;
    const origIndexes = Order.collection.indexes;
    const origDrop = Order.collection.dropIndex;
    Order.collection.indexes = (async () => [
      { name: '_id_', key: { _id: 1 } },
      { name: 'idempotencyKey_1', key: { idempotencyKey: 1 }, unique: true, sparse: true },
    ]) as unknown as typeof Order.collection.indexes;
    Order.collection.dropIndex = (async () => {
      dropped = true;
      return {};
    }) as unknown as typeof Order.collection.dropIndex;

    try {
      await assert.rejects(
        () => runStepViaProtectedRunner('005_create_order_idempotency_index', true),
        /IndexOptionsConflict/i
      );
      assert.equal(dropped, false, 'Must NEVER drop existing conflicting index');
    } finally {
      Order.collection.indexes = origIndexes;
      Order.collection.dropIndex = origDrop;
    }
  });

  await test('A8: Step 009 fails closed on duplicate active/legacy orderId assignments', async () => {
    const origIndexes = DeliveryAssignment.collection.indexes;
    const origCount = DeliveryAssignment.countDocuments;
    const origAgg = DeliveryAssignment.aggregate;

    DeliveryAssignment.collection.indexes = (async () => [
      { name: '_id_', key: { _id: 1 } },
    ]) as unknown as typeof DeliveryAssignment.collection.indexes;
    DeliveryAssignment.countDocuments = (async () => 0) as unknown as typeof DeliveryAssignment.countDocuments;
    let aggCall = 0;
    DeliveryAssignment.aggregate = (async () => {
      aggCall++;
      if (aggCall === 1) {
        return [{ _id: new Types.ObjectId(), count: 2 }];
      }
      return [];
    }) as unknown as typeof DeliveryAssignment.aggregate;

    try {
      await assert.rejects(
        () => runStepViaProtectedRunner('009_create_delivery_assignment_active_unique_index', true),
        /multiple active\/legacy assignments/i
      );
    } finally {
      DeliveryAssignment.collection.indexes = origIndexes;
      DeliveryAssignment.countDocuments = origCount;
      DeliveryAssignment.aggregate = origAgg;
    }
  });

  await test('A9: Step 010 metadata exists in migrationRegistry (no down, no exposed handlers) and production guard', () => {
    const step010 = migrationRegistry.find((s) => s.name === '010_create_coupon_usage_slot_indexes');
    assert.ok(step010, 'Missing migration step 010_create_coupon_usage_slot_indexes');
    assert.equal(step010.hasDryRun, true);
    assert.equal(step010.hasDown, false, 'Additive Step 010 must not define destructive down()');
    assert.equal('up' in step010, false);
    assert.equal('dryRun' in step010, false);
    assert.equal('down' in step010, false);

    const prevEnv = process.env.NODE_ENV;
    const mutableEnv = process.env as Record<string, string | undefined>;
    try {
      mutableEnv.NODE_ENV = 'production';
      assert.throws(
        () =>
          validateMigrationOptions({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: false,
          }),
        /expected-db=<dbName> and --expected-host=<host> are required regardless of NODE_ENV/i
      );
      assert.throws(
        () =>
          validateMigrationOptions({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: true,
          }),
        /expected-db=<dbName> and --expected-host=<host> are required regardless of NODE_ENV/i
      );
      assert.doesNotThrow(() =>
        validateMigrationOptions({
          onlyStep: '010_create_coupon_usage_slot_indexes',
          dryRun: true,
          expectedDb: 'oxshoes_prod',
          expectedHost: 'cluster0.fake.mongodb.net',
        })
      );
      assert.doesNotThrow(() =>
        validateMigrationOptions({
          onlyStep: '010_create_coupon_usage_slot_indexes',
          dryRun: false,
          confirmProduction: true,
          expectedDb: 'oxshoes_prod',
          expectedHost: 'cluster0.fake.mongodb.net',
        })
      );
    } finally {
      mutableEnv.NODE_ENV = prevEnv;
    }
  });

  await test('A10: Step 010 creates only the 3 usageSlot indexes (never createIndexes/dropIndex) and dryRun makes zero writes', async () => {
    const origIndexes = CouponUsage.collection.indexes;
    const origCreateIndex = CouponUsage.collection.createIndex;
    const origCreateIndexes = CouponUsage.createIndexes;
    const origDropIndex = CouponUsage.collection.dropIndex;
    const origCountDocs = CouponUsage.countDocuments;
    const origAggregate = CouponUsage.aggregate;
    const origDbDesc = Object.getOwnPropertyDescriptor(CouponUsage.collection, 'db');
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origNameDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'name');
    const origConnect = mongoose.connect;
    const origEnvUri = process.env.MONGODB_URI;
    const origEnvDbName = process.env.MONGODB_DB_NAME;
    const origRecordFind = MigrationRecord.find;
    const origRecordCreate = MigrationRecord.create;
    const MigrationLockModel = mongoose.models.MigrationLock;
    const origLockFindOneAndUpdate = MigrationLockModel?.findOneAndUpdate;
    const origLockFindOne = MigrationLockModel?.findOne;
    const origLockUpdateOne = MigrationLockModel?.updateOne;

    const createdCalls: Array<{ key: Record<string, unknown>; opts: Record<string, unknown> }> = [];
    let bulkCreateIndexesCalled = false;
    let dropIndexCalled = false;
    let lockWrites = 0;
    let ledgerWrites = 0;
    let simReady = 0;

    process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017/oxshoes_offline_test';
    process.env.MONGODB_DB_NAME = 'oxshoes_offline_test';
    Object.defineProperty(mongoose.connection, 'readyState', {
      get: () => simReady,
      configurable: true,
    });
    Object.defineProperty(mongoose.connection, 'name', {
      value: 'oxshoes_offline_test',
      configurable: true,
    });
    (mongoose as unknown as { connect: unknown }).connect = async () => {
      simReady = 1;
      return mongoose;
    };
    Object.defineProperty(CouponUsage.collection, 'db', {
      value: {
        listCollections: () => ({ toArray: async () => [{ options: {} }] }),
      },
      configurable: true,
    });
    MigrationRecord.find = (() => ({
      sort: () => ({ lean: async () => [] }),
    })) as unknown as typeof MigrationRecord.find;
    MigrationRecord.create = (async () => {
      ledgerWrites++;
      return [];
    }) as unknown as typeof MigrationRecord.create;
    let heldOwnerId: string | null = null;
    if (MigrationLockModel) {
      MigrationLockModel.findOneAndUpdate = (async (
        _filter: unknown,
        update: { $set?: { ownerId?: string } }
      ) => {
        lockWrites++;
        heldOwnerId = update?.$set?.ownerId ?? null;
        return { _id: 'migration_lock', isLocked: true, ownerId: heldOwnerId };
      }) as unknown as typeof MigrationLockModel.findOneAndUpdate;
      MigrationLockModel.findOne = (async (filter: { ownerId?: string }) =>
        heldOwnerId && filter?.ownerId === heldOwnerId
          ? { _id: 'migration_lock', isLocked: true, ownerId: heldOwnerId }
          : null) as unknown as typeof MigrationLockModel.findOne;
      MigrationLockModel.updateOne = (async () => ({ modifiedCount: 1 })) as unknown as typeof MigrationLockModel.updateOne;
    }

    CouponUsage.collection.indexes = (async () => [
      { name: '_id_', key: { _id: 1 } },
      { name: 'couponId_1_userId_1_orderId_1', key: { couponId: 1, userId: 1, orderId: 1 }, unique: true, partialFilterExpression: { userId: { $exists: true } } },
    ]) as unknown as typeof CouponUsage.collection.indexes;
    CouponUsage.collection.createIndex = (async (
      key: Record<string, unknown>,
      opts: Record<string, unknown>
    ) => {
      createdCalls.push({ key, opts });
      return String(opts.name ?? 'created');
    }) as unknown as typeof CouponUsage.collection.createIndex;
    CouponUsage.createIndexes = (async () => {
      bulkCreateIndexesCalled = true;
      return [];
    }) as unknown as typeof CouponUsage.createIndexes;
    CouponUsage.collection.dropIndex = (async () => {
      dropIndexCalled = true;
      return {};
    }) as unknown as typeof CouponUsage.collection.dropIndex;
    CouponUsage.countDocuments = (async () => 0) as unknown as typeof CouponUsage.countDocuments;
    CouponUsage.aggregate = (async () => []) as unknown as typeof CouponUsage.aggregate;

    try {
      const dryReport = await runMigrations({
        onlyStep: '010_create_coupon_usage_slot_indexes',
        dryRun: true,
        expectedDb: 'oxshoes_offline_test',
        expectedHost: 'offline-stub.invalid',
      });
      assert.equal(dryReport.success, true);
      assert.deepEqual(dryReport.pendingSteps, ['010_create_coupon_usage_slot_indexes']);
      assert.equal(createdCalls.length, 0, 'Dry-run must not call createIndex');
      assert.equal(lockWrites, 0, 'Dry-run must not acquire migration lock');
      assert.equal(ledgerWrites, 0, 'Dry-run must not write migration ledger');

      simReady = 0;
      const cache = (global as { mongooseConnectionCache?: { conn: unknown; promise: unknown } })
        .mongooseConnectionCache;
      if (cache) {
        cache.conn = null;
        cache.promise = null;
      }
      const applyReport = await runMigrations({
        onlyStep: '010_create_coupon_usage_slot_indexes',
        dryRun: false,
        confirmProduction: true,
        expectedDb: 'oxshoes_offline_test',
        expectedHost: 'offline-stub.invalid',
      });
      assert.equal(applyReport.success, true);
      assert.deepEqual(applyReport.newlyApplied, ['010_create_coupon_usage_slot_indexes']);
      assert.equal(lockWrites, 1, 'Protected apply must acquire migration lock');
      assert.equal(ledgerWrites, 1, 'Protected apply must record migration ledger entry');
      assert.equal(bulkCreateIndexesCalled, false, 'Must NEVER call CouponUsage.createIndexes()');
      assert.equal(dropIndexCalled, false, 'Must NEVER drop existing indexes');
      assert.equal(createdCalls.length, 3);

      assert.deepEqual(createdCalls[0].key, { couponId: 1, userId: 1, usageSlot: 1 });
      assert.equal(createdCalls[0].opts.unique, true);
      assert.deepEqual(createdCalls[0].opts.partialFilterExpression, {
        userId: { $exists: true },
        usageSlot: { $type: 'number' },
      });

      assert.deepEqual(createdCalls[1].key, { couponId: 1, guestEmail: 1, usageSlot: 1 });
      assert.equal(createdCalls[1].opts.unique, true);
      assert.deepEqual(createdCalls[1].opts.partialFilterExpression, {
        guestEmail: { $exists: true },
        usageSlot: { $type: 'number' },
      });

      assert.deepEqual(createdCalls[2].key, { couponId: 1, guestPhone: 1, usageSlot: 1 });
      assert.equal(createdCalls[2].opts.unique, true);
      assert.deepEqual(createdCalls[2].opts.partialFilterExpression, {
        guestPhone: { $exists: true },
        usageSlot: { $type: 'number' },
      });
    } finally {
      (mongoose as unknown as { connect: unknown }).connect = origConnect;
      if (origDbDesc) Object.defineProperty(CouponUsage.collection, 'db', origDbDesc);
      else delete (CouponUsage.collection as unknown as Record<string, unknown>).db;
      CouponUsage.collection.indexes = origIndexes;
      CouponUsage.collection.createIndex = origCreateIndex;
      CouponUsage.createIndexes = origCreateIndexes;
      CouponUsage.collection.dropIndex = origDropIndex;
      CouponUsage.countDocuments = origCountDocs;
      CouponUsage.aggregate = origAggregate;
      MigrationRecord.find = origRecordFind;
      MigrationRecord.create = origRecordCreate;
      if (MigrationLockModel) {
        if (origLockFindOneAndUpdate) MigrationLockModel.findOneAndUpdate = origLockFindOneAndUpdate;
        if (origLockFindOne) MigrationLockModel.findOne = origLockFindOne;
        if (origLockUpdateOne) MigrationLockModel.updateOne = origLockUpdateOne;
      }
      if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
      if (origNameDesc) Object.defineProperty(mongoose.connection, 'name', origNameDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).name;
      if (origEnvUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = origEnvUri;
      if (origEnvDbName === undefined) delete process.env.MONGODB_DB_NAME;
      else process.env.MONGODB_DB_NAME = origEnvDbName;
      const cache = (global as { mongooseConnectionCache?: { conn: unknown; promise: unknown } })
        .mongooseConnectionCache;
      if (cache) {
        cache.conn = null;
        cache.promise = null;
      }
    }
  });

  await test('A10b: Step 010 dry-run and apply fail closed on missing URI, missing/swapped DB name, placeholder host, or mismatched --expected-db with zero writes', async () => {
    const origEnvUri = process.env.MONGODB_URI;
    const origEnvDbName = process.env.MONGODB_DB_NAME;
    const origNodeEnv = process.env.NODE_ENV;
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origNameDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'name');
    const origConnect = mongoose.connect;
    const origRecordFind = MigrationRecord.find;
    const origRecordCreate = MigrationRecord.create;
    const MigrationLockModel = mongoose.models.MigrationLock;
    const origLockFindOneAndUpdate = MigrationLockModel?.findOneAndUpdate;
    const origCreateIndex = CouponUsage.collection.createIndex;
    const origCreateIndexes = CouponUsage.createIndexes;
    const origCountDocs = CouponUsage.countDocuments;
    const origAgg = CouponUsage.aggregate;

    let connectCalls = 0;
    let recordReads = 0;
    let ledgerWrites = 0;
    let lockWrites = 0;
    let indexWrites = 0;
    let preflightCalls = 0;

    (mongoose as unknown as { connect: unknown }).connect = async () => {
      connectCalls++;
      throw new Error('mongoose.connect must not be called when strict config validation fails');
    };
    MigrationRecord.find = (() => {
      recordReads++;
      return { sort: () => ({ lean: async () => [] }) };
    }) as unknown as typeof MigrationRecord.find;
    MigrationRecord.create = (async () => {
      ledgerWrites++;
      return [];
    }) as unknown as typeof MigrationRecord.create;
    if (MigrationLockModel) {
      MigrationLockModel.findOneAndUpdate = (async () => {
        lockWrites++;
        return null;
      }) as unknown as typeof MigrationLockModel.findOneAndUpdate;
    }
    CouponUsage.collection.createIndex = (async () => {
      indexWrites++;
      return '';
    }) as unknown as typeof CouponUsage.collection.createIndex;
    CouponUsage.createIndexes = (async () => {
      indexWrites++;
      return [];
    }) as unknown as typeof CouponUsage.createIndexes;
    CouponUsage.countDocuments = (async () => {
      preflightCalls++;
      return 0;
    }) as unknown as typeof CouponUsage.countDocuments;
    CouponUsage.aggregate = (async () => {
      preflightCalls++;
      return [];
    }) as unknown as typeof CouponUsage.aggregate;

    const assertZeroSideEffects = (label: string) => {
      assert.equal(connectCalls, 0, `${label}: connect must not be called`);
      assert.equal(recordReads, 0, `${label}: ledger must not be read`);
      assert.equal(ledgerWrites, 0, `${label}: ledger must not be written`);
      assert.equal(lockWrites, 0, `${label}: lock must not be written`);
      assert.equal(indexWrites, 0, `${label}: no index may be created`);
      assert.equal(preflightCalls, 0, `${label}: preflight must not run`);
    };

    const origDbDesc = Object.getOwnPropertyDescriptor(CouponUsage.collection, 'db');
    const mutableEnv = process.env as Record<string, string | undefined>;
    try {
      const cache = (global as { mongooseConnectionCache?: { conn: unknown; promise: unknown } })
        .mongooseConnectionCache;
      if (cache) {
        cache.conn = null;
        cache.promise = null;
      }
      Object.defineProperty(mongoose.connection, 'readyState', { value: 0, configurable: true });
      Object.defineProperty(CouponUsage.collection, 'db', {
        value: {
          listCollections: () => ({ toArray: async () => [{ options: {} }] }),
        },
        configurable: true,
      });
      mutableEnv.NODE_ENV = 'production';

      // 1. Missing MONGODB_URI (dry-run)
      delete process.env.MONGODB_URI;
      process.env.MONGODB_DB_NAME = 'oxshoes_prod_check';
      await assert.rejects(
        () =>
          runMigrations({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: true,
            expectedDb: 'oxshoes_prod_check',
            expectedHost: 'offline-stub.invalid',
          }),
        /MONGODB_URI is required/i
      );
      assertZeroSideEffects('missing MONGODB_URI dry-run');

      // 2. Placeholder MONGODB_URI (dry-run) — must not echo URI secret
      process.env.MONGODB_URI = 'mongodb+srv://hidden-user:hidden-pass@cluster0.abcde.mongodb.net/oxshoes';
      process.env.MONGODB_DB_NAME = 'oxshoes_prod_check';
      await assert.rejects(
        () =>
          runMigrations({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: true,
            expectedDb: 'oxshoes_prod_check',
            expectedHost: 'cluster0.abcde.mongodb.net',
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /placeholder host/i);
          assert.equal(err.message.includes('hidden-user'), false);
          assert.equal(err.message.includes('hidden-pass'), false);
          return true;
        }
      );
      assertZeroSideEffects('placeholder MONGODB_URI');

      // 3. Missing MONGODB_DB_NAME (dry-run and apply) — must never fall back to shoes_app_db
      process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017';
      delete process.env.MONGODB_DB_NAME;
      await assert.rejects(
        () =>
          runMigrations({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: true,
            expectedDb: 'shoes_app_db',
            expectedHost: 'offline-stub.invalid',
          }),
        /MONGODB_DB_NAME is required/i
      );
      await assert.rejects(
        () =>
          runMigrations({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: false,
            confirmProduction: true,
            expectedDb: 'shoes_app_db',
            expectedHost: 'offline-stub.invalid',
          }),
        /MONGODB_DB_NAME is required/i
      );
      assertZeroSideEffects('missing MONGODB_DB_NAME');

      // 4. Connection URI accidentally placed in MONGODB_DB_NAME
      process.env.MONGODB_DB_NAME = 'mongodb://offline-stub.invalid:27017/secret';
      await assert.rejects(
        () =>
          runMigrations({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: true,
            expectedDb: 'actual_db',
            expectedHost: 'offline-stub.invalid',
          }),
        /must be a database name/i
      );
      assertZeroSideEffects('URI in MONGODB_DB_NAME');

      // 5. Dry-run with mismatched --expected-db (before connect)
      process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017/actual_db';
      process.env.MONGODB_DB_NAME = 'actual_db';
      await assert.rejects(
        () =>
          runMigrations({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: true,
            expectedDb: 'other_db',
            expectedHost: 'offline-stub.invalid',
          }),
        /does not match --expected-db/i
      );
      assertZeroSideEffects('mismatched --expected-db dry-run');

      // 6. Connected DB name mismatch during dry-run (fresh mock connect)
      let simReadyState = 0;
      Object.defineProperty(mongoose.connection, 'readyState', {
        get: () => simReadyState,
        configurable: true,
      });
      Object.defineProperty(mongoose.connection, 'name', {
        value: 'unexpected_connected_db',
        configurable: true,
      });
      (mongoose as unknown as { connect: unknown }).connect = async () => {
        simReadyState = 1;
        return mongoose;
      };
      await assert.rejects(
        () =>
          runMigrations({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: true,
            expectedDb: 'actual_db',
            expectedHost: 'offline-stub.invalid',
          }),
        /connected database.*does not match --expected-db/i
      );
      assert.equal(ledgerWrites, 0);
      assert.equal(lockWrites, 0);
      assert.equal(indexWrites, 0);

      // 7. Connected DB name matching configured MONGODB_DB_NAME, --expected-db, and --expected-host succeeds in dry-run
      simReadyState = 0;
      const cache7 = (global as { mongooseConnectionCache?: { conn: unknown; promise: unknown } })
        .mongooseConnectionCache;
      if (cache7) {
        cache7.conn = null;
        cache7.promise = null;
      }
      Object.defineProperty(mongoose.connection, 'name', {
        value: 'actual_db',
        configurable: true,
      });
      const origIndexes = CouponUsage.collection.indexes;
      CouponUsage.collection.indexes = (async () => [
        { name: '_id_', key: { _id: 1 } },
      ]) as unknown as typeof CouponUsage.collection.indexes;
      try {
        const okReport = await runMigrations({
          onlyStep: '010_create_coupon_usage_slot_indexes',
          dryRun: true,
          expectedDb: 'actual_db',
          expectedHost: 'offline-stub.invalid',
        });
        assert.equal(okReport.success, true);
        assert.equal(okReport.dryRun, true);
        assert.deepEqual(okReport.pendingSteps, ['010_create_coupon_usage_slot_indexes']);
        assert.equal(ledgerWrites, 0);
        assert.equal(lockWrites, 0);
        assert.equal(indexWrites, 0);
      } finally {
        CouponUsage.collection.indexes = origIndexes;
      }
    } finally {
      (mongoose as unknown as { connect: unknown }).connect = origConnect;
      if (origDbDesc) Object.defineProperty(CouponUsage.collection, 'db', origDbDesc);
      else delete (CouponUsage.collection as unknown as Record<string, unknown>).db;
      MigrationRecord.find = origRecordFind;
      MigrationRecord.create = origRecordCreate;
      if (MigrationLockModel && origLockFindOneAndUpdate) {
        MigrationLockModel.findOneAndUpdate = origLockFindOneAndUpdate;
      }
      CouponUsage.collection.createIndex = origCreateIndex;
      CouponUsage.createIndexes = origCreateIndexes;
      CouponUsage.countDocuments = origCountDocs;
      CouponUsage.aggregate = origAgg;
      if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
      if (origNameDesc) Object.defineProperty(mongoose.connection, 'name', origNameDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).name;
      if (origEnvUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = origEnvUri;
      if (origEnvDbName === undefined) delete process.env.MONGODB_DB_NAME;
      else process.env.MONGODB_DB_NAME = origEnvDbName;
      if (origNodeEnv === undefined) delete mutableEnv.NODE_ENV;
      else mutableEnv.NODE_ENV = origNodeEnv;
      const cacheEnd = (global as { mongooseConnectionCache?: { conn: unknown; promise: unknown } })
        .mongooseConnectionCache;
      if (cacheEnd) {
        cacheEnd.conn = null;
        cacheEnd.promise = null;
      }
    }
  });

  await test('A10c: sanitizeMongoLogMessage redacts full MongoDB URIs (credentials, host, path, query, fragment) and strict connect errors never leak secrets', async () => {
    // 1. mongodb:// URI with credentials, host, port, path, query params, and fragment
    const stdUriMsg =
      'Failed to open mongodb://fakeUser:fakePass123@db-host.invalid:27017/fake_prod_db?authSource=admin&tlsCertificateKeyFilePassword=fakeKeyPass#fragOne';
    const stdRedacted = sanitizeMongoLogMessage(stdUriMsg);
    assert.equal(stdRedacted, 'Failed to open mongodb://[redacted]');
    for (const secret of ['fakeUser', 'fakePass123', 'db-host.invalid', 'fake_prod_db', 'authSource', 'tlsCertificateKeyFilePassword', 'fakeKeyPass', 'fragOne']) {
      assert.equal(stdRedacted.includes(secret), false, `Standard URI leaked: ${secret}`);
    }

    // 2. mongodb+srv:// URI with credentials, host, path, query params, and fragment (including terminal '.')
    const srvUriMsg =
      'MongoServerSelectionError: mongodb+srv://srvUser:srv%21Secret@cluster0.fake.mongodb.net/ox_secret_db?retryWrites=true&w=majority&authMechanismProperties=AWS_SESSION_TOKEN:fakeAwsTok#section2.';
    const srvRedacted = sanitizeMongoLogMessage(srvUriMsg);
    assert.equal(srvRedacted, 'MongoServerSelectionError: mongodb://[redacted]');
    for (const secret of ['srvUser', 'srv%21Secret', 'cluster0.fake.mongodb.net', 'ox_secret_db', 'retryWrites', 'AWS_SESSION_TOKEN', 'fakeAwsTok', 'section2']) {
      assert.equal(srvRedacted.includes(secret), false, `SRV URI leaked: ${secret}`);
    }

    // 2b. mongodb:// URIs ending in secret values followed by '.', ',', ';', ')', ']', '}' must redact terminal chars completely
    for (const term of ['.', ',', ';', ')', ']', '}'] as const) {
      const termMsg = `Connect error mongodb://termUser:termPass@term-host.invalid/term_db?token=termSecret${term}`;
      const termRedacted = sanitizeMongoLogMessage(termMsg);
      assert.equal(termRedacted, 'Connect error mongodb://[redacted]', `Terminal '${term}' must be redacted`);
      assert.equal(
        termRedacted.endsWith(`[redacted]${term}`),
        false,
        `Terminal '${term}' must not survive redaction`
      );
      for (const secret of ['termUser', 'termPass', 'term-host.invalid', 'term_db', 'termSecret']) {
        assert.equal(termRedacted.includes(secret), false, `Terminal '${term}' URI leaked: ${secret}`);
      }
    }

    // 3. URI containing sensitive query parameters inside quotes/parens
    const sensitiveQueryMsg =
      'Driver error ("mongodb+srv://qUser:qPass@qhost.invalid/qdb?token=tok_secret_99&password=qp_secret&ssl_key=key_data#qfrag"), retrying';
    const sensitiveQueryRedacted = sanitizeMongoLogMessage(sensitiveQueryMsg);
    assert.equal(sensitiveQueryRedacted, 'Driver error ("mongodb://[redacted]"), retrying');
    for (const secret of ['qUser', 'qPass', 'qhost.invalid', 'qdb', 'tok_secret_99', 'qp_secret', 'key_data', 'qfrag']) {
      assert.equal(sensitiveQueryRedacted.includes(secret), false, `Sensitive query URI leaked: ${secret}`);
    }

    // 4. URI without credentials but with path, query parameters, and fragment
    const noCredUriMsg =
      'Timeout reaching mongodb+srv://nocred.fake.invalid/private_db?replicaSet=rs0&tlsCAFile=/etc/secret/ca.pem&appName=ox#frag3';
    const noCredRedacted = sanitizeMongoLogMessage(noCredUriMsg);
    assert.equal(noCredRedacted, 'Timeout reaching mongodb://[redacted]');
    for (const secret of ['nocred.fake.invalid', 'private_db', 'replicaSet', 'tlsCAFile', '/etc/secret/ca.pem', 'ox', 'frag3']) {
      assert.equal(noCredRedacted.includes(secret), false, `No-credential URI leaked: ${secret}`);
    }

    // 5. Multiple MongoDB URIs in one error message (attached closing brackets are redacted as part of each URI token)
    const multiUriMsg =
      'Primary (mongodb://u1:p1@h1.invalid:27017/db1?token=t1#f1) failed; fallback [mongodb+srv://u2:p2@h2.invalid/db2?secret=s2#f2] unreachable';
    const multiRedacted = sanitizeMongoLogMessage(multiUriMsg);
    assert.equal(
      multiRedacted,
      'Primary (mongodb://[redacted] failed; fallback [mongodb://[redacted] unreachable'
    );
    for (const secret of ['u1', 'p1', 'h1.invalid', 'db1', 't1', 'f1', 'u2', 'p2', 'h2.invalid', 'db2', 's2', 'f2']) {
      assert.equal(multiRedacted.includes(secret), false, `Multi-URI message leaked: ${secret}`);
    }

    // 6. Ordinary diagnostic message without MongoDB URIs is preserved unchanged
    const plainMsg = 'Server selection timed out after 5000 ms (ECONNREFUSED)';
    assert.equal(sanitizeMongoLogMessage(plainMsg), plainMsg);

    // 7. Empty / whitespace input returns safe default
    assert.equal(sanitizeMongoLogMessage(''), 'Unknown database connection error');
    assert.equal(sanitizeMongoLogMessage('   '), 'Unknown database connection error');

    // 8. IPv6 host URI is fully redacted without leaking host/path/query
    const ipv6Msg = 'Connect failed for mongodb://v6user:v6pass@[::1]:27017/v6db?token=v6tok#v6frag';
    const ipv6Redacted = sanitizeMongoLogMessage(ipv6Msg);
    assert.equal(ipv6Redacted, 'Connect failed for mongodb://[redacted]');
    for (const secret of ['v6user', 'v6pass', '::1', 'v6db', 'v6tok', 'v6frag']) {
      assert.equal(ipv6Redacted.includes(secret), false, `IPv6 URI leaked: ${secret}`);
    }

    // 9. Strict connectToDatabase() error and console.warn never leak full URI details
    const origEnvUri = process.env.MONGODB_URI;
    const origEnvDbName = process.env.MONGODB_DB_NAME;
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origConnect = mongoose.connect;
    const origWarn = console.warn;
    const warnOutputs: string[] = [];

    try {
      process.env.MONGODB_URI =
        'mongodb+srv://strictUser:strictPass@strict-host.invalid/strict_db?token=strictTok#strictFrag';
      process.env.MONGODB_DB_NAME = 'strict_db';
      Object.defineProperty(mongoose.connection, 'readyState', { value: 0, configurable: true });
      console.warn = (...args: unknown[]) => {
        warnOutputs.push(args.map((a) => String(a)).join(' '));
      };
      (mongoose as unknown as { connect: unknown }).connect = async () => {
        throw new Error(
          'Authentication failed for mongodb+srv://strictUser:strictPass@strict-host.invalid/strict_db?token=strictTok#strictFrag'
        );
      };

      await assert.rejects(
        () =>
          connectToDatabase({
            autoIndex: false,
            requireExplicitConfig: true,
            expectedHost: 'strict-host.invalid',
          }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Database connection failed: Authentication failed for mongodb:\/\/\[redacted\]/);
          for (const secret of ['strictUser', 'strictPass', 'strict-host.invalid', 'strict_db', 'strictTok', 'strictFrag']) {
            assert.equal(err.message.includes(secret), false, `Thrown strict error leaked: ${secret}`);
          }
          return true;
        }
      );

      assert.ok(warnOutputs.length >= 2, 'Expected initial and retry warning logs');
      const combinedLogs = warnOutputs.join('\n');
      for (const secret of ['strictUser', 'strictPass', 'strict-host.invalid', 'strict_db', 'strictTok', 'strictFrag']) {
        assert.equal(combinedLogs.includes(secret), false, `Warning log leaked: ${secret}`);
      }
    } finally {
      console.warn = origWarn;
      (mongoose as unknown as { connect: unknown }).connect = origConnect;
      if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
      if (origEnvUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = origEnvUri;
      if (origEnvDbName === undefined) delete process.env.MONGODB_DB_NAME;
      else process.env.MONGODB_DB_NAME = origEnvDbName;
    }
  });

  await test('A11: Step 010 fails closed on conflicting indexes, duplicate slots, and null/empty identity anomalies without leaking PII', async () => {
    const origIndexes = CouponUsage.collection.indexes;
    const origCreateIndex = CouponUsage.collection.createIndex;
    const origDropIndex = CouponUsage.collection.dropIndex;
    const origCountDocs = CouponUsage.countDocuments;
    const origAggregate = CouponUsage.aggregate;
    const origDbDesc = Object.getOwnPropertyDescriptor(CouponUsage.collection, 'db');

    let createCalled = false;
    let dropCalled = false;
    Object.defineProperty(CouponUsage.collection, 'db', {
      value: {
        listCollections: () => ({ toArray: async () => [{ options: {} }] }),
      },
      configurable: true,
    });
    CouponUsage.collection.createIndex = (async () => {
      createCalled = true;
      return '';
    }) as unknown as typeof CouponUsage.collection.createIndex;
    CouponUsage.collection.dropIndex = (async () => {
      dropCalled = true;
      return {};
    }) as unknown as typeof CouponUsage.collection.dropIndex;
    CouponUsage.countDocuments = (async () => 0) as unknown as typeof CouponUsage.countDocuments;
    CouponUsage.aggregate = (async () => []) as unknown as typeof CouponUsage.aggregate;

    try {
      // 1. Conflicting index (wrong unique/partialFilterExpression)
      CouponUsage.collection.indexes = (async () => [
        { name: '_id_', key: { _id: 1 } },
        {
          name: 'couponId_1_guestEmail_1_usageSlot_1',
          key: { couponId: 1, guestEmail: 1, usageSlot: 1 },
          unique: false,
          partialFilterExpression: { guestEmail: { $exists: true } },
        },
      ]) as unknown as typeof CouponUsage.collection.indexes;

      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        /IndexOptionsConflict/i
      );
      assert.equal(createCalled, false);
      assert.equal(dropCalled, false);

      // 2. Null/empty identity anomaly
      CouponUsage.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof CouponUsage.collection.indexes;
      CouponUsage.countDocuments = (async (filter?: unknown) => {
        const f = (filter ?? {}) as Record<string, unknown>;
        return 'guestEmail' in f && !('userId' in f) ? 2 : 0; // null/empty guestEmail with numeric usageSlot
      }) as unknown as typeof CouponUsage.countDocuments;
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        /null\/empty\/non-string\/array guestEmail/i
      );
      assert.equal(createCalled, false);

      // 3. Duplicate group preflight rejection (verify zero email/phone leaked)
      CouponUsage.countDocuments = (async () => 0) as unknown as typeof CouponUsage.countDocuments;
      let aggCall = 0;
      CouponUsage.aggregate = (async () => {
        aggCall++;
        if (aggCall === 2) {
          return [
            {
              _id: {
                couponId: '65f000000000000000000001',
                identity: 'secret-customer@example.com',
                usageSlot: 1,
              },
              count: 2,
            },
          ];
        }
        return [];
      }) as unknown as typeof CouponUsage.aggregate;

      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /duplicate \(guestEmail\) group/i);
          assert.equal(err.message.includes('secret-customer@example.com'), false, 'Must never leak PII');
          return true;
        }
      );
      assert.equal(createCalled, false);
    } finally {
      if (origDbDesc) Object.defineProperty(CouponUsage.collection, 'db', origDbDesc);
      else delete (CouponUsage.collection as unknown as Record<string, unknown>).db;
      CouponUsage.collection.indexes = origIndexes;
      CouponUsage.collection.createIndex = origCreateIndex;
      CouponUsage.collection.dropIndex = origDropIndex;
      CouponUsage.countDocuments = origCountDocs;
      CouponUsage.aggregate = origAggregate;
    }
  });

  await test('A12: Step 010 partial creation recovery creates only missing indexes and scrubs PII from E11000', async () => {
    const origIndexes = CouponUsage.collection.indexes;
    const origCreateIndex = CouponUsage.collection.createIndex;
    const origCountDocs = CouponUsage.countDocuments;
    const origAggregate = CouponUsage.aggregate;

    const existingInDb: Array<Record<string, unknown>> = [{ name: '_id_', key: { _id: 1 } }];
    const rerunCreatedNames: string[] = [];
    let attempt = 0;

    const origDbDesc = Object.getOwnPropertyDescriptor(CouponUsage.collection, 'db');
    Object.defineProperty(CouponUsage.collection, 'db', {
      value: {
        listCollections: () => ({ toArray: async () => [{ options: {} }] }),
      },
      configurable: true,
    });
    CouponUsage.collection.indexes = (async () => [...existingInDb]) as unknown as typeof CouponUsage.collection.indexes;
    CouponUsage.countDocuments = (async () => 0) as unknown as typeof CouponUsage.countDocuments;
    CouponUsage.aggregate = (async () => []) as unknown as typeof CouponUsage.aggregate;
    CouponUsage.collection.createIndex = (async (
      key: Record<string, unknown>,
      opts: Record<string, unknown>
    ) => {
      const idxName = String(opts.name ?? '');
      if (attempt === 0 && idxName === 'couponId_1_guestEmail_1_usageSlot_1') {
        throw Object.assign(
          new Error('E11000 duplicate key error dup key: { guestEmail: "pii@ox.test", usageSlot: 1 }'),
          { code: 11000 }
        );
      }
      existingInDb.push({
        name: idxName,
        key,
        unique: opts.unique,
        partialFilterExpression: opts.partialFilterExpression,
      });
      if (attempt > 0) {
        rerunCreatedNames.push(idxName);
      }
      return idxName;
    }) as unknown as typeof CouponUsage.collection.createIndex;

    try {
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /Duplicate key error/i);
          assert.equal(err.message.includes('pii@ox.test'), false, 'E11000 dup key PII must be redacted');
          return true;
        }
      );
      assert.equal(existingInDb.length, 2, 'First index remains created after partial failure');

      attempt = 1;
      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false);
      assert.deepEqual(rerunCreatedNames, [
        'couponId_1_guestEmail_1_usageSlot_1',
        'couponId_1_guestPhone_1_usageSlot_1',
      ]);

      // Third run: already satisfied -> zero calls
      rerunCreatedNames.length = 0;
      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false);
      assert.deepEqual(rerunCreatedNames, []);
    } finally {
      if (origDbDesc) Object.defineProperty(CouponUsage.collection, 'db', origDbDesc);
      else delete (CouponUsage.collection as unknown as Record<string, unknown>).db;
      CouponUsage.collection.indexes = origIndexes;
      CouponUsage.collection.createIndex = origCreateIndex;
      CouponUsage.countDocuments = origCountDocs;
      CouponUsage.aggregate = origAggregate;
    }
  });

  await test('A13: Step 010 preflight rejects zero, negative, fractional, and array-valued numeric usageSlot values before creating any index', async () => {
    const origIndexes = CouponUsage.collection.indexes;
    const origCreateIndex = CouponUsage.collection.createIndex;
    const origDropIndex = CouponUsage.collection.dropIndex;
    const origCountDocs = CouponUsage.countDocuments;
    const origAggregate = CouponUsage.aggregate;

    // Faithfully simulates MongoDB MQL $type: 'number' (matches scalar numbers AND arrays containing numbers)
    const matchesMqlTypeNumber = (value: unknown): boolean =>
      typeof value === 'number' || (Array.isArray(value) && value.some((item) => typeof item === 'number'));

    // Faithfully simulates $cond: { if: { $isNumber: '$usageSlot' }, then: !(finite integer >= 1), else: true }
    const evaluateInvalidNumericExpr = (value: unknown): boolean => {
      if (!matchesMqlTypeNumber(value)) return false;
      if (typeof value !== 'number') return true; // Non-scalar (e.g. [1], [1.5]) hits else: true without calling $trunc
      return !(Number.isFinite(value) && value >= 1 && Math.trunc(value) === value);
    };

    const matchesStep010CountFilter = (
      doc: Record<string, unknown>,
      filter: Record<string, unknown>
    ): boolean => {
      const slot = doc.usageSlot;
      const isMqlNumber = matchesMqlTypeNumber(slot);
      if (Object.keys(filter).length === 0) return true;
      if (Array.isArray(filter.$or) && !('usageSlot' in filter)) {
        const orText = JSON.stringify(filter.$or);
        if (orText.includes('$orderId')) return false; // orderId integrity warning handled separately in A16
        return !isMqlNumber; // legacyWithoutSlotCount
      }
      if (Array.isArray(filter.$or) && 'usageSlot' in filter) {
        return false; // couponId validity handled explicitly in A16
      }
      if ('userId' in filter && 'guestEmail' in filter && 'guestPhone' in filter) {
        return (
          isMqlNumber &&
          !('userId' in doc) &&
          !('guestEmail' in doc) &&
          !('guestPhone' in doc)
        );
      }
      if ('userId' in filter) {
        return isMqlNumber && 'userId' in doc && (Array.isArray(doc.userId) || !(doc.userId instanceof mongoose.Types.ObjectId));
      }
      if ('guestEmail' in filter) {
        return isMqlNumber && 'guestEmail' in doc && (typeof doc.guestEmail !== 'string' || doc.guestEmail.trim() === '');
      }
      if ('guestPhone' in filter) {
        return isMqlNumber && 'guestPhone' in doc && (typeof doc.guestPhone !== 'string' || doc.guestPhone.trim() === '');
      }
      if ('$expr' in filter) {
        return evaluateInvalidNumericExpr(slot);
      }
      return false;
    };

    let activeDocs: Array<Record<string, unknown>> = [];
    const observedFilters: Array<Record<string, unknown>> = [];
    let createCalls = 0;

    const origDbDesc = Object.getOwnPropertyDescriptor(CouponUsage.collection, 'db');
    Object.defineProperty(CouponUsage.collection, 'db', {
      value: {
        listCollections: () => ({ toArray: async () => [{ options: {} }] }),
      },
      configurable: true,
    });
    CouponUsage.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof CouponUsage.collection.indexes;
    CouponUsage.collection.createIndex = (async () => {
      createCalls++;
      return 'unexpected';
    }) as unknown as typeof CouponUsage.collection.createIndex;
    CouponUsage.collection.dropIndex = (async () => ({})) as unknown as typeof CouponUsage.collection.dropIndex;
    CouponUsage.aggregate = (async () => []) as unknown as typeof CouponUsage.aggregate;
    CouponUsage.countDocuments = (async (filter?: unknown) => {
      const filterObj = (filter ?? {}) as Record<string, unknown>;
      observedFilters.push(filterObj);
      return activeDocs.filter((doc) => matchesStep010CountFilter(doc, filterObj)).length;
    }) as unknown as typeof CouponUsage.countDocuments;

    try {
      const piiEmail = 'hidden-slot-user@ox.test';
      const piiPhone = '+923001112233';

      // Case 1: usageSlot = 0 -> rejected in both dryRun and up, before createIndex
      activeDocs = [{ guestEmail: piiEmail, guestPhone: piiPhone, usageSlot: 0 }];
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /invalid numeric usageSlot/i);
          assert.equal(err.message.includes(piiEmail), false, 'Error must never leak guestEmail');
          assert.equal(err.message.includes(piiPhone), false, 'Error must never leak guestPhone');
          return true;
        }
      );
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        /invalid numeric usageSlot/i
      );
      assert.equal(createCalls, 0, 'Must fail before creating any index for usageSlot = 0');

      // Case 2: negative usageSlot (-1, -5) -> rejected before createIndex
      activeDocs = [
        { guestEmail: piiEmail, usageSlot: -1 },
        { guestPhone: piiPhone, usageSlot: -5 },
      ];
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        /found 2 record\(s\) with invalid numeric usageSlot/i
      );
      assert.equal(createCalls, 0, 'Must fail before creating any index for negative usageSlot');

      // Case 3: fractional numeric usageSlot (1.5, 0.5) -> rejected before createIndex
      activeDocs = [
        { guestEmail: piiEmail, usageSlot: 1.5 },
        { guestPhone: piiPhone, usageSlot: 0.5 },
      ];
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        /found 2 record\(s\) with invalid numeric usageSlot/i
      );
      assert.equal(createCalls, 0, 'Must fail before creating any index for fractional usageSlot');

      // Case 4: array-valued usageSlot ([1], [1.5]) -> rejected in both dryRun and up without leaking PII
      activeDocs = [
        { guestEmail: piiEmail, usageSlot: [1] },
        { guestPhone: piiPhone, usageSlot: [1.5] },
      ];
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /found 2 record\(s\) with invalid numeric usageSlot/i);
          assert.equal(err.message.includes(piiEmail), false, 'Error must never leak guestEmail');
          assert.equal(err.message.includes(piiPhone), false, 'Error must never leak guestPhone');
          return true;
        }
      );
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        /found 2 record\(s\) with invalid numeric usageSlot/i
      );
      assert.equal(createCalls, 0, 'Must fail before creating any index for array usageSlot');

      // Verify exact AST shape sent to MongoDB countDocuments uses $cond + $isNumber guard
      const numericFilter = observedFilters.find(
        (f) => '$expr' in f && !('userId' in f) && !('guestEmail' in f) && !('guestPhone' in f)
      );
      assert.ok(numericFilter, 'Expected Step 010 preflight to issue $expr numeric usageSlot query');
      assert.deepEqual(numericFilter.usageSlot, { $type: 'number' });
      const expr = numericFilter.$expr as { $cond?: { if?: unknown; else?: unknown } };
      assert.deepEqual(expr.$cond?.if, { $isNumber: '$usageSlot' });
      assert.equal(expr.$cond?.else, true);
    } finally {
      if (origDbDesc) Object.defineProperty(CouponUsage.collection, 'db', origDbDesc);
      else delete (CouponUsage.collection as unknown as Record<string, unknown>).db;
      CouponUsage.collection.indexes = origIndexes;
      CouponUsage.collection.createIndex = origCreateIndex;
      CouponUsage.collection.dropIndex = origDropIndex;
      CouponUsage.countDocuments = origCountDocs;
      CouponUsage.aggregate = origAggregate;
    }
  });

  await test('A14: Step 010 accepts positive integer usageSlot and historical non-numeric records while preserving identity checks', async () => {
    const origIndexes = CouponUsage.collection.indexes;
    const origCreateIndex = CouponUsage.collection.createIndex;
    const origCountDocs = CouponUsage.countDocuments;
    const origAggregate = CouponUsage.aggregate;
    const origLog = console.log;

    const evaluateInvalidNumericExpr = (value: unknown): boolean => {
      if (typeof value !== 'number') return false;
      return !(Number.isFinite(value) && value >= 1 && Math.trunc(value) === value);
    };

    const docs: Array<Record<string, unknown>> = [
      // Valid positive integer usageSlots
      { guestEmail: 'a@ox.test', usageSlot: 1 },
      { guestPhone: '+923001234567', usageSlot: 2 },
      { guestEmail: 'b@ox.test', usageSlot: 1.0 },
      // Historical records without numeric usageSlot
      { guestEmail: 'legacy-missing@ox.test' },
      { guestEmail: 'legacy-null@ox.test', usageSlot: null },
      { guestPhone: '+923009876543', usageSlot: 'legacy-str' },
    ];

    const createdIndexNames: string[] = [];
    const loggedLines: string[] = [];

    const origDbDesc = Object.getOwnPropertyDescriptor(CouponUsage.collection, 'db');
    Object.defineProperty(CouponUsage.collection, 'db', {
      value: {
        listCollections: () => ({ toArray: async () => [{ options: {} }] }),
      },
      configurable: true,
    });
    CouponUsage.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof CouponUsage.collection.indexes;
    CouponUsage.collection.createIndex = (async (_key: Record<string, unknown>, opts: Record<string, unknown>) => {
      const name = String(opts.name ?? '');
      createdIndexNames.push(name);
      return name;
    }) as unknown as typeof CouponUsage.collection.createIndex;
    CouponUsage.aggregate = (async () => []) as unknown as typeof CouponUsage.aggregate;
    CouponUsage.countDocuments = (async (filter?: unknown) => {
      const f = (filter ?? {}) as Record<string, unknown>;
      if (Object.keys(f).length === 0) {
        return docs.length;
      }
      if (Array.isArray(f.$or) && !('usageSlot' in f)) {
        if (JSON.stringify(f.$or).includes('$orderId')) return 0;
        return docs.filter((d) => typeof d.usageSlot !== 'number').length;
      }
      if (Array.isArray(f.$or) && 'usageSlot' in f) {
        return 0;
      }
      if ('userId' in f || 'guestEmail' in f || 'guestPhone' in f) {
        return 0;
      }
      if ('$expr' in f) {
        return docs.filter((d) => evaluateInvalidNumericExpr(d.usageSlot)).length;
      }
      return docs.length;
    }) as unknown as typeof CouponUsage.countDocuments;
    console.log = (...args: unknown[]) => {
      loggedLines.push(args.map((a) => String(a)).join(' '));
    };

    try {
      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true);
      assert.equal(createdIndexNames.length, 0, 'dryRun must not create indexes');
      const dryRunLine = loggedLines.find((l) => l.includes('[dry-run][010]'));
      assert.ok(dryRunLine, 'Expected dry-run summary log');
      assert.match(dryRunLine, /total=6/);
      assert.match(dryRunLine, /legacyWithoutNumericSlot=3/);
      assert.match(dryRunLine, /invalidNumericSlots=0/);
      assert.equal(dryRunLine.includes('@ox.test'), false, 'Dry-run summary must never contain PII');
      assert.equal(dryRunLine.includes('+92300'), false, 'Dry-run summary must never contain PII');

      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false);
      assert.deepEqual(createdIndexNames, [
        'couponId_1_userId_1_usageSlot_1',
        'couponId_1_guestEmail_1_usageSlot_1',
        'couponId_1_guestPhone_1_usageSlot_1',
      ]);
    } finally {
      console.log = origLog;
      if (origDbDesc) Object.defineProperty(CouponUsage.collection, 'db', origDbDesc);
      else delete (CouponUsage.collection as unknown as Record<string, unknown>).db;
      CouponUsage.collection.indexes = origIndexes;
      CouponUsage.collection.createIndex = origCreateIndex;
      CouponUsage.countDocuments = origCountDocs;
      CouponUsage.aggregate = origAggregate;
    }
  });

  await test('A15: Step 010 preflight emits scalar-only $expr identity checks, rejects array/invalid/missing identities before createIndex, and preserves legacy docs', async () => {
    const origIndexes = CouponUsage.collection.indexes;
    const origCreateIndex = CouponUsage.collection.createIndex;
    const origDropIndex = CouponUsage.collection.dropIndex;
    const origCountDocs = CouponUsage.countDocuments;
    const origAggregate = CouponUsage.aggregate;

    const matchesMqlTypeNumber = (value: unknown): boolean =>
      typeof value === 'number' || (Array.isArray(value) && value.some((item) => typeof item === 'number'));

    const isScalarInvalidNumericSlot = (value: unknown): boolean => {
      if (!matchesMqlTypeNumber(value)) return false;
      if (typeof value !== 'number') return true;
      return !(Number.isFinite(value) && value >= 1 && Math.trunc(value) === value);
    };

    const isScalarObjectId = (value: unknown): boolean =>
      !Array.isArray(value) && value instanceof mongoose.Types.ObjectId;

    const isScalarInvalidGuestString = (value: unknown): boolean =>
      typeof value !== 'string' || /^\s*$/.test(value);

    const matchesCountFilter = (
      doc: Record<string, unknown>,
      filter: Record<string, unknown>
    ): boolean => {
      const slot = doc.usageSlot;
      const isMqlNumber = matchesMqlTypeNumber(slot);
      if (Object.keys(filter).length === 0) return true;
      if (Array.isArray(filter.$or) && !('usageSlot' in filter)) {
        if (JSON.stringify(filter.$or).includes('$orderId')) return false;
        return !isMqlNumber;
      }
      if (Array.isArray(filter.$or) && 'usageSlot' in filter) {
        return false;
      }
      if ('userId' in filter && 'guestEmail' in filter && 'guestPhone' in filter) {
        return (
          isMqlNumber &&
          !('userId' in doc) &&
          !('guestEmail' in doc) &&
          !('guestPhone' in doc)
        );
      }
      if ('userId' in filter) {
        return isMqlNumber && 'userId' in doc && !isScalarObjectId(doc.userId);
      }
      if ('guestEmail' in filter) {
        return isMqlNumber && 'guestEmail' in doc && isScalarInvalidGuestString(doc.guestEmail);
      }
      if ('guestPhone' in filter) {
        return isMqlNumber && 'guestPhone' in doc && isScalarInvalidGuestString(doc.guestPhone);
      }
      if ('$expr' in filter) {
        return isScalarInvalidNumericSlot(slot);
      }
      return false;
    };

    let activeDocs: Array<Record<string, unknown>> = [];
    const capturedFilters: Array<Record<string, unknown>> = [];
    let createCalls = 0;

    const origDbDesc = Object.getOwnPropertyDescriptor(CouponUsage.collection, 'db');
    Object.defineProperty(CouponUsage.collection, 'db', {
      value: {
        listCollections: () => ({ toArray: async () => [{ options: {} }] }),
      },
      configurable: true,
    });
    CouponUsage.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof CouponUsage.collection.indexes;
    CouponUsage.collection.createIndex = (async () => {
      createCalls++;
      return 'unexpected';
    }) as unknown as typeof CouponUsage.collection.createIndex;
    CouponUsage.collection.dropIndex = (async () => ({})) as unknown as typeof CouponUsage.collection.dropIndex;
    CouponUsage.aggregate = (async () => []) as unknown as typeof CouponUsage.aggregate;
    CouponUsage.countDocuments = (async (filter?: unknown) => {
      const f = (filter ?? {}) as Record<string, unknown>;
      capturedFilters.push(f);
      return activeDocs.filter((d) => matchesCountFilter(d, f)).length;
    }) as unknown as typeof CouponUsage.countDocuments;

    const assertRejectsDryAndUp = async (
      docs: Array<Record<string, unknown>>,
      pattern: RegExp,
      forbiddenPii: string[] = []
    ) => {
      activeDocs = docs;
      for (const fn of [
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
      ]) {
        await assert.rejects(fn, (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, pattern);
          for (const secret of forbiddenPii) {
            assert.equal(err.message.includes(secret), false, `Must never expose PII: ${secret}`);
          }
          return true;
        });
      }
      assert.equal(createCalls, 0, `Must fail before createIndex for ${pattern}`);
    };

    try {
      const validOid = new mongoose.Types.ObjectId();

      // 1-2. Array-valued & mixed-type userId
      await assertRejectsDryAndUp(
        [
          { usageSlot: 1, userId: [validOid] },
          { usageSlot: 1, userId: [validOid, null] },
          { usageSlot: 1, userId: [validOid, 'bad'] },
        ],
        /found 3 record\(s\) with non-scalar\/null\/non-ObjectId userId/i
      );

      // 3. Invalid scalar userId (null, string, number, object)
      await assertRejectsDryAndUp(
        [
          { usageSlot: 1, userId: null },
          { usageSlot: 1, userId: validOid.toHexString() },
          { usageSlot: 1, userId: 123 },
          { usageSlot: 1, userId: {} },
        ],
        /found 4 record\(s\) with non-scalar\/null\/non-ObjectId userId/i
      );

      // 1-2 & 4. Array-valued, mixed-type, null, non-string, empty, whitespace guestEmail
      const secretEmail = 'hidden-array@ox.test';
      await assertRejectsDryAndUp(
        [
          { usageSlot: 1, guestEmail: [secretEmail] },
          { usageSlot: 1, guestEmail: [secretEmail, null] },
          { usageSlot: 1, guestEmail: null },
          { usageSlot: 1, guestEmail: 42 },
          { usageSlot: 1, guestEmail: '' },
          { usageSlot: 1, guestEmail: '   \t ' },
        ],
        /found 6 record\(s\) with null\/empty\/non-string\/array guestEmail/i,
        [secretEmail]
      );

      // 1-2 & 4. Array-valued, mixed-type, null, non-string, empty, whitespace guestPhone
      const secretPhone = '+923009998877';
      await assertRejectsDryAndUp(
        [
          { usageSlot: 1, guestPhone: [secretPhone] },
          { usageSlot: 1, guestPhone: [secretPhone, 123] },
          { usageSlot: 1, guestPhone: null },
          { usageSlot: 1, guestPhone: true },
          { usageSlot: 1, guestPhone: '' },
          { usageSlot: 1, guestPhone: ' \n ' },
        ],
        /found 6 record\(s\) with null\/empty\/non-string\/array guestPhone/i,
        [secretPhone]
      );

      // 5. All three identity fields missing on numeric usageSlot record
      await assertRejectsDryAndUp(
        [{ usageSlot: 1 }],
        /found 1 record\(s\) with numeric usageSlot and no valid identity/i
      );

      // Verify exact ASTs sent for scalar-only checks & all-missing check
      const userIdFilter = capturedFilters.find((f) => 'userId' in f && '$expr' in f);
      assert.deepEqual(userIdFilter?.$expr, { $ne: [{ $type: '$userId' }, 'objectId'] });

      const emailFilter = capturedFilters.find((f) => 'guestEmail' in f && '$expr' in f);
      assert.deepEqual((emailFilter?.$expr as { $cond?: { if?: unknown; else?: unknown } })?.$cond?.if, {
        $eq: [{ $type: '$guestEmail' }, 'string'],
      });
      assert.equal((emailFilter?.$expr as { $cond?: { else?: unknown } })?.$cond?.else, true);

      const phoneFilter = capturedFilters.find((f) => 'guestPhone' in f && '$expr' in f);
      assert.deepEqual((phoneFilter?.$expr as { $cond?: { if?: unknown; else?: unknown } })?.$cond?.if, {
        $eq: [{ $type: '$guestPhone' }, 'string'],
      });

      const missingFilter = capturedFilters.find(
        (f) => 'userId' in f && 'guestEmail' in f && 'guestPhone' in f
      );
      assert.deepEqual(missingFilter, {
        usageSlot: { $type: 'number' },
        userId: { $exists: false },
        guestEmail: { $exists: false },
        guestPhone: { $exists: false },
      });

      // 6-9. Valid userId, guestEmail, guestPhone + historical non-numeric usageSlot (even without identities) pass!
      const created: string[] = [];
      CouponUsage.collection.createIndex = (async (_k: unknown, opts: Record<string, unknown>) => {
        created.push(String(opts.name ?? ''));
        return '';
      }) as unknown as typeof CouponUsage.collection.createIndex;
      activeDocs = [
        { usageSlot: 1, userId: validOid },
        { usageSlot: 1, guestEmail: 'ok@ox.test' },
        { usageSlot: 2, guestPhone: '+923001112233' },
        { guestEmail: null }, // legacy without usageSlot
        { usageSlot: null }, // legacy null usageSlot with all identities missing
        { usageSlot: 'legacy-str', guestPhone: '' }, // legacy non-numeric usageSlot
      ];
      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true);
      assert.equal(created.length, 0);
      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false);
      assert.equal(created.length, 3);
    } finally {
      if (origDbDesc) Object.defineProperty(CouponUsage.collection, 'db', origDbDesc);
      else delete (CouponUsage.collection as unknown as Record<string, unknown>).db;
      CouponUsage.collection.indexes = origIndexes;
      CouponUsage.collection.createIndex = origCreateIndex;
      CouponUsage.collection.dropIndex = origDropIndex;
      CouponUsage.countDocuments = origCountDocs;
      CouponUsage.aggregate = origAggregate;
    }
  });

  await test('A16 (G1): Step 010 blocks malformed couponId (missing/null/string/number/object/array), treats invalid orderId as warning-only, and hides malformed couponId in duplicate errors', async () => {
    const origIndexes = CouponUsage.collection.indexes;
    const origCreateIndex = CouponUsage.collection.createIndex;
    const origCountDocs = CouponUsage.countDocuments;
    const origAggregate = CouponUsage.aggregate;
    const origDbDesc = Object.getOwnPropertyDescriptor(CouponUsage.collection, 'db');
    const origLog = console.log;
    const origWarn = console.warn;

    const isScalarObjectId = (value: unknown): boolean =>
      !Array.isArray(value) && value instanceof mongoose.Types.ObjectId;
    const matchesMqlTypeNumber = (value: unknown): boolean =>
      typeof value === 'number' || (Array.isArray(value) && value.some((item) => typeof item === 'number'));

    let docs: Array<Record<string, unknown>> = [];
    const capturedFilters: Array<Record<string, unknown>> = [];
    let createCalls = 0;
    const logs: string[] = [];
    const warns: string[] = [];

    Object.defineProperty(CouponUsage.collection, 'db', {
      value: {
        listCollections: () => ({ toArray: async () => [{ options: {} }] }),
      },
      configurable: true,
    });
    CouponUsage.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof CouponUsage.collection.indexes;
    CouponUsage.collection.createIndex = (async (_k: unknown, opts: Record<string, unknown>) => {
      createCalls++;
      return String(opts.name ?? '');
    }) as unknown as typeof CouponUsage.collection.createIndex;
    CouponUsage.aggregate = (async () => []) as unknown as typeof CouponUsage.aggregate;
    CouponUsage.countDocuments = (async (filter?: unknown) => {
      const f = (filter ?? {}) as Record<string, unknown>;
      capturedFilters.push(f);
      if (Object.keys(f).length === 0) return docs.length;
      const text = JSON.stringify(f);
      if (Array.isArray(f.$or) && 'usageSlot' in f && text.includes('$couponId')) {
        return docs.filter((d) => matchesMqlTypeNumber(d.usageSlot) && (!('couponId' in d) || !isScalarObjectId(d.couponId))).length;
      }
      if (Array.isArray(f.$or) && !('usageSlot' in f) && text.includes('$orderId')) {
        return docs.filter((d) => !('orderId' in d) || !isScalarObjectId(d.orderId)).length;
      }
      return 0;
    }) as unknown as typeof CouponUsage.countDocuments;
    console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
    console.warn = (...args: unknown[]) => warns.push(args.map(String).join(' '));

    try {
      const oid = new mongoose.Types.ObjectId();
      const secretCouponStr = 'leaked-coupon-token@ox.test';

      // All malformed couponId variants rejected before createIndex
      docs = [
        { usageSlot: 1, userId: oid, orderId: oid }, // missing
        { usageSlot: 1, couponId: null, userId: oid, orderId: oid },
        { usageSlot: 1, couponId: secretCouponStr, userId: oid, orderId: oid },
        { usageSlot: 1, couponId: 12345, userId: oid, orderId: oid },
        { usageSlot: 1, couponId: { bad: true }, userId: oid, orderId: oid },
        { usageSlot: 1, couponId: [oid], userId: oid, orderId: oid },
        { usageSlot: 1, couponId: [oid, oid], userId: oid, orderId: oid },
      ];
      for (const exec of [
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
      ]) {
        await assert.rejects(exec, (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /found 7 record\(s\) with missing\/null\/non-ObjectId\/array couponId/i);
          assert.equal(err.message.includes(secretCouponStr), false, 'Malformed couponId must not leak');
          return true;
        });
      }
      assert.equal(createCalls, 0);

      // Assert exact emitted ASTs for couponId and orderId countDocuments queries
      const couponIdFilter = capturedFilters.find(
        (f) => Array.isArray(f.$or) && 'usageSlot' in f && JSON.stringify(f.$or).includes('$couponId')
      );
      assert.deepEqual(couponIdFilter, {
        usageSlot: { $type: 'number' },
        $or: [
          { couponId: { $exists: false } },
          { $expr: { $ne: [{ $type: '$couponId' }, 'objectId'] } },
        ],
      });
      const orderIdFilter = capturedFilters.find(
        (f) => Array.isArray(f.$or) && !('usageSlot' in f) && JSON.stringify(f.$or).includes('$orderId')
      );
      assert.deepEqual(orderIdFilter, {
        $or: [
          { orderId: { $exists: false } },
          { $expr: { $ne: [{ $type: '$orderId' }, 'objectId'] } },
        ],
      });

      // Invalid orderId is warning-only; legacy non-numeric usageSlot with missing couponId stays allowed
      docs = [
        { usageSlot: 1, couponId: oid, userId: oid, orderId: 'bad-order-id-secret' },
        { orderId: null }, // legacy doc without usageSlot and missing couponId
      ];
      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true);
      assert.ok(logs.some((l) => l.includes('invalidOrderIdCount=2')));
      assert.equal(logs.join('\n').includes('bad-order-id-secret'), false);
      assert.equal(createCalls, 0);

      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false);
      assert.equal(createCalls, 3);
      assert.ok(warns.some((w) => w.includes('found 2 record(s)') && w.includes('warning only')));
      assert.equal(warns.join('\n').includes('bad-order-id-secret'), false);

      // Duplicate error formats non-ObjectId couponId as '(non-ObjectId)' and performs zero createIndex calls
      docs = [];
      createCalls = 0;
      CouponUsage.aggregate = (async () => [
        { _id: { couponId: secretCouponStr, usageSlot: 1 }, count: 2 },
      ]) as unknown as typeof CouponUsage.aggregate;
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.match(err.message, /couponId=\(non-ObjectId\)/);
          assert.equal(err.message.includes(secretCouponStr), false);
          assert.match(err.message, /Resolve duplicates manually before retrying/i);
          return true;
        }
      );
      assert.equal(createCalls, 0, 'Must not call createIndex when duplicate check fails');
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      if (origDbDesc) Object.defineProperty(CouponUsage.collection, 'db', origDbDesc);
      else delete (CouponUsage.collection as unknown as Record<string, unknown>).db;
      CouponUsage.collection.indexes = origIndexes;
      CouponUsage.collection.createIndex = origCreateIndex;
      CouponUsage.countDocuments = origCountDocs;
      CouponUsage.aggregate = origAggregate;
    }
  });

  await test('A17 (G2): Expected-host parsing, multi-host exact-set equality, SRV exact match, production guards, and cached-connection rejection', async () => {
    // Host extraction & IPv6/multi-host/SRV normalization
    assert.deepEqual(
      extractMongoHostInfo('mongodb+srv://u:p%21@Cluster0.AbCdE.mongodb.net./ox?retryWrites=true#f'),
      { hosts: ['cluster0.abcde.mongodb.net'], isSrv: true }
    );
    assert.deepEqual(
      extractMongoHostInfo('mongodb://u:p@h2.internal:27017,H1.INTERNAL:27018/ox?replicaSet=rs0'),
      { hosts: ['h1.internal', 'h2.internal'], isSrv: false }
    );
    assert.deepEqual(
      extractMongoHostInfo('mongodb://[::1]:27017/ox'),
      { hosts: ['[::1]'], isSrv: false }
    );
    assert.deepEqual(normalizeExpectedHostList('H2.INTERNAL., h1.internal'), ['h1.internal', 'h2.internal']);
    assert.throws(() => extractMongoHostInfo('mongodb+srv://h1.net,h2.net/ox'), /exactly one SRV hostname/i);
    assert.throws(() => extractMongoHostInfo('mongodb://evil.com\\@expected.com/ox'), /backslash/i);
    assert.throws(() => normalizeExpectedHostList('expected\\host.invalid'), /not a URI/i);
    assert.throws(() => normalizeExpectedHostList('mongodb+srv://u:p@h.net/ox'), /not a URI/i);
    assert.throws(
      () => parseMigrationCliArgs(['--step=010_create_coupon_usage_slot_indexes', '--dry-run', '--expected-host=mongodb+srv://u:p@h.net/ox']),
      /not a URI/i
    );
    assert.throws(
      () => parseMigrationCliArgs(['--step=010_create_coupon_usage_slot_indexes', '--dry-run', '--expected-host=']),
      /Missing value/i
    );
    assert.throws(
      () =>
        parseMigrationCliArgs([
          '--step=010_create_coupon_usage_slot_indexes',
          '--expected-host=right.invalid',
          '--expected-host=wrong.invalid',
        ]),
      /Duplicate CLI flag "--expected-host"/i
    );
    assert.throws(
      () =>
        parseMigrationCliArgs([
          '--step=010_create_coupon_usage_slot_indexes',
          '--expected-db=ox_a',
          '--expected-db',
          'ox_b',
        ]),
      /Duplicate CLI flag "--expected-db"/i
    );
    assert.throws(
      () =>
        parseMigrationCliArgs([
          '--step=010_create_coupon_usage_slot_indexes',
          '--step=009_create_delivery_assignment_active_unique_index',
        ]),
      /Duplicate CLI flag "--step"/i
    );

    // Multi-host exact-set equality (partial match rejected; reordered full set accepted)
    const multiUri = 'mongodb://secUser:secPass@h1.example.net:27017,h2.example.net:27017/ox?token=secTok';
    verifyExpectedMongoHost(multiUri, 'h2.example.net.,H1.EXAMPLE.NET');
    assert.throws(
      () => verifyExpectedMongoHost(multiUri, 'h1.example.net'),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /do not match --expected-host/i);
        assert.equal(err.message.includes('secUser'), false);
        assert.equal(err.message.includes('secPass'), false);
        assert.equal(err.message.includes('secTok'), false);
        return true;
      }
    );

    // SRV exact hostname matching (shard host does not match SRV host)
    const srvUri = 'mongodb+srv://srvU:srvP@cluster0.real.mongodb.net/ox?authSource=admin';
    verifyExpectedMongoHost(srvUri, 'CLUSTER0.REAL.MONGODB.NET.');
    assert.throws(
      () => verifyExpectedMongoHost(srvUri, 'ac-1234-shard-00-00.real.mongodb.net'),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message.includes('srvU'), false);
        assert.equal(err.message.includes('srvP'), false);
        return true;
      }
    );

    // Production CLI requires --expected-db and --expected-host in both dry-run and apply
    const origNodeEnv = process.env.NODE_ENV;
    const origEnvUri = process.env.MONGODB_URI;
    const origEnvDbName = process.env.MONGODB_DB_NAME;
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origConnect = mongoose.connect;
    const origDisconnect = mongoose.disconnect;
    const mutableEnv = process.env as Record<string, string | undefined>;
    try {
      let connectCalls = 0;
      (mongoose as unknown as { connect: unknown }).connect = async () => {
        connectCalls++;
        return mongoose;
      };
      Object.defineProperty(mongoose.connection, 'readyState', { value: 0, configurable: true });
      process.env.MONGODB_DB_NAME = 'ox';

      // NODE_ENV-independent matrix: unset, development, and production
      for (const envMode of [undefined, 'development', 'production'] as const) {
        if (envMode === undefined) delete mutableEnv.NODE_ENV;
        else mutableEnv.NODE_ENV = envMode;
        const envLabel = envMode ?? 'unset';

        // 1. Missing expectedHost (CLI, validateMigrationOptions, runMigrations, connectToDatabase)
        assert.throws(
          () =>
            parseMigrationCliArgs([
              '--step=010_create_coupon_usage_slot_indexes',
              '--dry-run',
              '--expected-db=ox',
            ]),
          /required regardless of NODE_ENV/i,
          `${envLabel}: CLI dry-run must require --expected-host`
        );
        assert.throws(
          () =>
            parseMigrationCliArgs([
              '--step=010_create_coupon_usage_slot_indexes',
              '--confirm-production',
              '--expected-db=ox',
            ]),
          /required regardless of NODE_ENV/i,
          `${envLabel}: CLI apply must require --expected-host`
        );
        process.env.MONGODB_URI = 'mongodb+srv://u:p@right-cluster.invalid.mongodb.net/ox';
        await assert.rejects(
          () =>
            runMigrations({
              onlyStep: '010_create_coupon_usage_slot_indexes',
              dryRun: true,
              expectedDb: 'ox',
            }),
          /required regardless of NODE_ENV/i,
          `${envLabel}: runMigrations must require expectedHost`
        );
        await assert.rejects(
          () => connectToDatabase({ autoIndex: false, requireExplicitConfig: true }),
          /requires explicit expectedHost verification regardless of NODE_ENV/i,
          `${envLabel}: strict connectToDatabase must require expectedHost`
        );

        // 2. Missing expectedDb (CLI, runMigrations)
        assert.throws(
          () =>
            parseMigrationCliArgs([
              '--step=010_create_coupon_usage_slot_indexes',
              '--dry-run',
              '--expected-host=right-cluster.invalid.mongodb.net',
            ]),
          /required regardless of NODE_ENV/i,
          `${envLabel}: CLI dry-run must require --expected-db`
        );
        await assert.rejects(
          () =>
            runMigrations({
              onlyStep: '010_create_coupon_usage_slot_indexes',
              dryRun: true,
              expectedHost: 'right-cluster.invalid.mongodb.net',
            }),
          /required regardless of NODE_ENV/i,
          `${envLabel}: runMigrations must require expectedDb`
        );

        // 3. Wrong expectedHost rejected before connect
        process.env.MONGODB_URI = 'mongodb+srv://u:p@wrong-cluster.invalid.mongodb.net/ox';
        await assert.rejects(
          () =>
            runMigrations({
              onlyStep: '010_create_coupon_usage_slot_indexes',
              dryRun: true,
              expectedDb: 'ox',
              expectedHost: 'right-cluster.invalid.mongodb.net',
            }),
          /do not match --expected-host/i,
          `${envLabel}: wrong expectedHost must fail closed`
        );
        assert.equal(connectCalls, 0, `${envLabel}: connect must not be called on guard failure`);

        // 4. Valid expectedDb + expectedHost accepted by CLI and validateMigrationOptions
        const okDry = parseMigrationCliArgs([
          '--step=010_create_coupon_usage_slot_indexes',
          '--dry-run',
          '--expected-db=ox',
          '--expected-host=cluster0.real.mongodb.net',
        ]);
        assert.equal(okDry.expectedDb, 'ox');
        assert.equal(okDry.expectedHost, 'cluster0.real.mongodb.net');
        assert.equal(okDry.dryRun, true);
        assert.equal(okDry.confirmProduction, undefined);
        assert.doesNotThrow(() =>
          validateMigrationOptions({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: true,
            expectedDb: 'ox',
            expectedHost: 'cluster0.real.mongodb.net',
          })
        );

        // 5. Non-dry-run apply requires --confirm-production / confirmProduction: true regardless of NODE_ENV
        assert.throws(
          () =>
            parseMigrationCliArgs([
              '--step=010_create_coupon_usage_slot_indexes',
              '--expected-db=ox',
              '--expected-host=cluster0.real.mongodb.net',
            ]),
          /without --confirm-production.*regardless of NODE_ENV/i,
          `${envLabel}: CLI apply must require --confirm-production`
        );
        assert.throws(
          () =>
            validateMigrationOptions({
              onlyStep: '010_create_coupon_usage_slot_indexes',
              dryRun: false,
              expectedDb: 'ox',
              expectedHost: 'cluster0.real.mongodb.net',
            }),
          /Migration apply blocked.*--confirm-production.*regardless of NODE_ENV/i,
          `${envLabel}: validateMigrationOptions apply must require confirmProduction`
        );
        assert.throws(
          () =>
            validateMigrationOptions({
              onlyStep: '010_create_coupon_usage_slot_indexes',
              dryRun: false,
              confirmProduction: 'true' as unknown as boolean,
              expectedDb: 'ox',
              expectedHost: 'cluster0.real.mongodb.net',
            }),
          /Migration apply blocked.*--confirm-production.*regardless of NODE_ENV/i,
          `${envLabel}: validateMigrationOptions must require strict boolean confirmProduction === true`
        );
        process.env.MONGODB_URI = 'mongodb+srv://u:p@right-cluster.invalid.mongodb.net/ox';
        await assert.rejects(
          () =>
            runMigrations({
              onlyStep: '010_create_coupon_usage_slot_indexes',
              dryRun: false,
              expectedDb: 'ox',
              expectedHost: 'right-cluster.invalid.mongodb.net',
            }),
          /Migration apply blocked.*--confirm-production.*regardless of NODE_ENV/i,
          `${envLabel}: runMigrations apply must require confirmProduction before connect`
        );
        assert.equal(
          connectCalls,
          0,
          `${envLabel}: connect must not be called when confirmProduction is missing`
        );

        const okApply = parseMigrationCliArgs([
          '--step=010_create_coupon_usage_slot_indexes',
          '--confirm-production',
          '--expected-db=ox',
          '--expected-host=cluster0.real.mongodb.net',
        ]);
        assert.equal(okApply.confirmProduction, true);
        assert.doesNotThrow(() =>
          validateMigrationOptions({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: false,
            confirmProduction: true,
            expectedDb: 'ox',
            expectedHost: 'cluster0.real.mongodb.net',
          })
        );
      }

      process.env.MONGODB_URI = 'mongodb+srv://u:p@right-cluster.invalid.mongodb.net/ox';
      assert.equal(connectCalls, 0);

      // Reject open (1), connecting (2), disconnecting (3), and in-flight cached.promise
      for (const [state, pattern] of [
        [1, /already-open/i],
        [2, /connecting/i],
        [3, /disconnecting/i],
      ] as const) {
        Object.defineProperty(mongoose.connection, 'readyState', { value: state, configurable: true });
        await assert.rejects(
          () =>
            connectToDatabase({
              autoIndex: false,
              requireExplicitConfig: true,
              expectedHost: 'right-cluster.invalid.mongodb.net',
            }),
          pattern
        );
      }

      // In-flight cached.promise rejected even when readyState is 0
      Object.defineProperty(mongoose.connection, 'readyState', { value: 0, configurable: true });
      const cache = (global as { mongooseConnectionCache?: { conn: unknown; promise: unknown } })
        .mongooseConnectionCache;
      if (cache) {
        cache.conn = null;
        cache.promise = Promise.resolve(null);
      }
      await assert.rejects(
        () =>
          connectToDatabase({
            autoIndex: false,
            requireExplicitConfig: true,
            expectedHost: 'right-cluster.invalid.mongodb.net',
          }),
        /in-flight Mongoose connection attempt/i
      );
      if (cache) {
        cache.conn = null;
        cache.promise = null;
      }

      // disconnectFromDatabase() disconnects when cached.conn is null and readyState !== 0
      let disconnectCalls = 0;
      (mongoose as unknown as { disconnect: unknown }).disconnect = async () => {
        disconnectCalls++;
      };
      Object.defineProperty(mongoose.connection, 'readyState', { value: 2, configurable: true });
      await disconnectFromDatabase();
      assert.equal(disconnectCalls, 1, 'disconnectFromDatabase must disconnect when readyState !== 0 even if cached.conn is null');
    } finally {
      (mongoose as unknown as { connect: unknown }).connect = origConnect;
      (mongoose as unknown as { disconnect: unknown }).disconnect = origDisconnect;
      if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
      if (origNodeEnv === undefined) delete mutableEnv.NODE_ENV;
      else mutableEnv.NODE_ENV = origNodeEnv;
      if (origEnvUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = origEnvUri;
      if (origEnvDbName === undefined) delete process.env.MONGODB_DB_NAME;
      else process.env.MONGODB_DB_NAME = origEnvDbName;
      const cache = (global as { mongooseConnectionCache?: { conn: unknown; promise: unknown } })
        .mongooseConnectionCache;
      if (cache) {
        cache.conn = null;
        cache.promise = null;
      }
    }
  });

  await test('A18 (G3): Step 010 accepts default/simple collation, rejects non-simple index collation and non-simple collection default collation without dropping indexes', async () => {
    const origIndexes = CouponUsage.collection.indexes;
    const origCreateIndex = CouponUsage.collection.createIndex;
    const origDropIndex = CouponUsage.collection.dropIndex;
    const origCountDocs = CouponUsage.countDocuments;
    const origAggregate = CouponUsage.aggregate;
    const origDbDesc = Object.getOwnPropertyDescriptor(CouponUsage.collection, 'db');
    const origConnDesc = Object.getOwnPropertyDescriptor(CouponUsage.collection, 'conn');

    let createCalls = 0;
    let dropCalls = 0;
    const setCollectionCollation = (collation?: Record<string, unknown>) => {
      Object.defineProperty(CouponUsage.collection, 'db', {
        value: {
          listCollections: () => ({
            toArray: async () => [{ options: collation ? { collation } : {} }],
          }),
        },
        configurable: true,
      });
    };

    CouponUsage.collection.createIndex = (async () => {
      createCalls++;
      return '';
    }) as unknown as typeof CouponUsage.collection.createIndex;
    CouponUsage.collection.dropIndex = (async () => {
      dropCalls++;
      return {};
    }) as unknown as typeof CouponUsage.collection.dropIndex;
    CouponUsage.countDocuments = (async () => 0) as unknown as typeof CouponUsage.countDocuments;
    CouponUsage.aggregate = (async () => []) as unknown as typeof CouponUsage.aggregate;

    try {
      // 1. Default (undefined) and { locale: 'simple', version: 57.1 } accepted as equivalent
      setCollectionCollation({ locale: 'simple', version: 57.1 });
      CouponUsage.collection.indexes = (async () => [
        { name: '_id_', key: { _id: 1 } },
        {
          name: 'couponId_1_userId_1_usageSlot_1',
          key: { couponId: 1, userId: 1, usageSlot: 1 },
          unique: true,
          partialFilterExpression: { userId: { $exists: true }, usageSlot: { $type: 'number' } },
        },
        {
          name: 'couponId_1_guestEmail_1_usageSlot_1',
          key: { couponId: 1, guestEmail: 1, usageSlot: 1 },
          unique: true,
          partialFilterExpression: { guestEmail: { $exists: true }, usageSlot: { $type: 'number' } },
          collation: { locale: 'simple', version: 57.1 },
        },
        {
          name: 'couponId_1_guestPhone_1_usageSlot_1',
          key: { couponId: 1, guestPhone: 1, usageSlot: 1 },
          unique: true,
          partialFilterExpression: { guestPhone: { $exists: true }, usageSlot: { $type: 'number' } },
          collation: { locale: 'simple' },
        },
      ]) as unknown as typeof CouponUsage.collection.indexes;
      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true);
      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false);
      assert.equal(createCalls, 0);
      assert.equal(dropCalls, 0);

      // 2. Non-simple existing guestEmail index collation fails closed
      setCollectionCollation(undefined);
      CouponUsage.collection.indexes = (async () => [
        { name: '_id_', key: { _id: 1 } },
        {
          name: 'couponId_1_guestEmail_1_usageSlot_1',
          key: { couponId: 1, guestEmail: 1, usageSlot: 1 },
          unique: true,
          partialFilterExpression: { guestEmail: { $exists: true }, usageSlot: { $type: 'number' } },
          collation: { locale: 'en', strength: 2 },
        },
      ]) as unknown as typeof CouponUsage.collection.indexes;
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        /IndexOptionsConflict[\s\S]*collation/i
      );
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        /IndexOptionsConflict[\s\S]*collation/i
      );
      assert.equal(createCalls, 0);
      assert.equal(dropCalls, 0);

      // 3. Non-simple collection default collation fails closed before index creation
      setCollectionCollation({ locale: 'en', strength: 2 });
      CouponUsage.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof CouponUsage.collection.indexes;
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        /IndexOptionsConflict[\s\S]*default collation/i
      );
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        /IndexOptionsConflict[\s\S]*default collation/i
      );
      assert.equal(createCalls, 0);
      assert.equal(dropCalls, 0);

      // 4. { locale: 'simple', strength: 2 } must NOT silently collapse to simple
      setCollectionCollation({ locale: 'simple', strength: 2 });
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        /IndexOptionsConflict[\s\S]*strength/i
      );

      // 5. Missing db.listCollections on both collection.db and collection.conn?.db fails closed
      Object.defineProperty(CouponUsage.collection, 'db', { value: {}, configurable: true });
      Object.defineProperty(CouponUsage.collection, 'conn', { value: { db: {} }, configurable: true });
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        /listCollections unavailable/i
      );
      Object.defineProperty(CouponUsage.collection, 'db', { value: undefined, configurable: true });
      Object.defineProperty(CouponUsage.collection, 'conn', { value: undefined, configurable: true });
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        /listCollections unavailable/i
      );

      // 5b. Mongoose 9 shape: collection.db is undefined, resolved via collection.conn.db with correct `this` binding
      let connListThis: unknown = null;
      let connListArgs: unknown[] = [];
      const connDbSimple = {
        listCollections(this: unknown, ...args: unknown[]) {
          connListThis = this;
          connListArgs = args;
          return {
            toArray: async () => [{ options: { collation: { locale: 'simple' } } }],
          };
        },
      };
      Object.defineProperty(CouponUsage.collection, 'db', { value: undefined, configurable: true });
      Object.defineProperty(CouponUsage.collection, 'conn', {
        value: { db: connDbSimple },
        configurable: true,
      });
      CouponUsage.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof CouponUsage.collection.indexes;
      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true);
      assert.equal(connListThis, connDbSimple, 'listCollections must be bound to collection.conn.db');
      assert.deepEqual(connListArgs, [{ name: 'couponusages' }, { nameOnly: false }]);

      // 5c. Non-simple default collation via collection.conn.db still fails closed
      Object.defineProperty(CouponUsage.collection, 'conn', {
        value: {
          db: {
            listCollections: () => ({
              toArray: async () => [{ options: { collation: { locale: 'en', strength: 2 } } }],
            }),
          },
        },
        configurable: true,
      });
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        /IndexOptionsConflict[\s\S]*default collation/i
      );
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        /IndexOptionsConflict[\s\S]*default collation/i
      );
      assert.equal(createCalls, 0);
      assert.equal(dropCalls, 0);

      // 5d. listCollections error via collection.conn.db fails closed & redacts URI
      Object.defineProperty(CouponUsage.collection, 'conn', {
        value: {
          db: {
            listCollections: () => ({
              toArray: async () => {
                throw new Error('ConnMeta mongodb+srv://u:p@connmeta.invalid/db?tok=topsecret');
              },
            }),
          },
        },
        configurable: true,
      });
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.ok(err.message.includes('mongodb://[redacted]'));
          assert.equal(err.message.includes('connmeta.invalid'), false);
          assert.equal(err.message.includes('topsecret'), false);
          return true;
        }
      );

      // 5e. collection.db takes precedence over collection.conn.db when both expose listCollections()
      let preferredDbCalled = false;
      let fallbackDbCalled = false;
      let preferredDbThis: unknown = null;
      const preferredDb = {
        listCollections(this: unknown) {
          preferredDbCalled = true;
          preferredDbThis = this;
          return { toArray: async () => [{ options: {} }] };
        },
      };
      Object.defineProperty(CouponUsage.collection, 'db', { value: preferredDb, configurable: true });
      Object.defineProperty(CouponUsage.collection, 'conn', {
        value: {
          db: {
            listCollections: () => {
              fallbackDbCalled = true;
              return { toArray: async () => [{ options: {} }] };
            },
          },
        },
        configurable: true,
      });
      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true);
      assert.equal(preferredDbCalled, true);
      assert.equal(preferredDbThis, preferredDb);
      assert.equal(fallbackDbCalled, false);

      // 6. listCollections non-NamespaceNotFound error fails closed & redacts URI; exact args verified
      let capturedListArgs: unknown[] = [];
      Object.defineProperty(CouponUsage.collection, 'db', {
        value: {
          listCollections: (...args: unknown[]) => {
            capturedListArgs = args;
            return {
              toArray: async () => {
                throw new Error('Unauthorized mongodb+srv://u:p@meta.invalid/db?tok=secret');
              },
            };
          },
        },
        configurable: true,
      });
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.ok(err.message.includes('mongodb://[redacted]'));
          assert.equal(err.message.includes('meta.invalid'), false);
          assert.equal(err.message.includes('secret'), false);
          return true;
        }
      );
      assert.deepEqual(capturedListArgs, [{ name: 'couponusages' }, { nameOnly: false }]);

      // 7. NamespaceNotFound (code 26) from listCollections is allowed (new collection)
      Object.defineProperty(CouponUsage.collection, 'db', {
        value: {
          listCollections: () => ({
            toArray: async () => {
              throw Object.assign(new Error('ns does not exist'), { code: 26, codeName: 'NamespaceNotFound' });
            },
          }),
        },
        configurable: true,
      });
      await runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true);
      assert.equal(createCalls, 0);
      assert.equal(dropCalls, 0);
    } finally {
      if (origDbDesc) Object.defineProperty(CouponUsage.collection, 'db', origDbDesc);
      else delete (CouponUsage.collection as unknown as Record<string, unknown>).db;
      if (origConnDesc) Object.defineProperty(CouponUsage.collection, 'conn', origConnDesc);
      else delete (CouponUsage.collection as unknown as Record<string, unknown>).conn;
      CouponUsage.collection.indexes = origIndexes;
      CouponUsage.collection.createIndex = origCreateIndex;
      CouponUsage.collection.dropIndex = origDropIndex;
      CouponUsage.countDocuments = origCountDocs;
      CouponUsage.aggregate = origAggregate;
    }
  });

  await test('A19 (G4): Nested-brace & literal-} dup key redaction, non-E11000 URI redaction, and >240-char diagnostics preserved', async () => {
    const origIndexes = CouponUsage.collection.indexes;
    const origCreateIndex = CouponUsage.collection.createIndex;
    const origCountDocs = CouponUsage.countDocuments;
    const origAggregate = CouponUsage.aggregate;
    const origDbDesc = Object.getOwnPropertyDescriptor(CouponUsage.collection, 'db');

    const longSuffix = 'A'.repeat(280);
    const nonTruncated = redactMongoUris(`Error connecting to mongodb+srv://u:p@h.invalid/db?t=1 ${longSuffix}`);
    assert.ok(nonTruncated.length > 240, 'redactMongoUris must not truncate to 240 chars');
    assert.equal(nonTruncated.includes('p@h.invalid'), false);
    assert.ok(nonTruncated.includes(longSuffix));

    const capped = sanitizeMongoLogMessage(`Error connecting to mongodb+srv://u:p@h.invalid/db?t=1 ${longSuffix}`);
    assert.equal(capped.length, 240, 'sanitizeMongoLogMessage must keep 240-char cap');

    Object.defineProperty(CouponUsage.collection, 'db', {
      value: {
        listCollections: () => ({ toArray: async () => [{ options: {} }] }),
      },
      configurable: true,
    });
    CouponUsage.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof CouponUsage.collection.indexes;
    CouponUsage.countDocuments = (async () => 0) as unknown as typeof CouponUsage.countDocuments;
    CouponUsage.aggregate = (async () => []) as unknown as typeof CouponUsage.aggregate;

    try {
      // 1. Nested-brace dup key E11000 redaction
      CouponUsage.collection.createIndex = (async () => {
        throw Object.assign(
          new Error('E11000 duplicate key error dup key: { couponId: { inner: 1 }, guestEmail: "nested@ox.test", usageSlot: 1 }'),
          { code: 11000 }
        );
      }) as unknown as typeof CouponUsage.collection.createIndex;
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message.includes('nested@ox.test'), false);
          assert.equal(err.message.includes('inner'), false);
          assert.ok(err.message.includes('dup key: [redacted]'));
          return true;
        }
      );

      // 2. Literal '}' inside quoted dup key value
      CouponUsage.collection.createIndex = (async () => {
        throw Object.assign(
          new Error('E11000 duplicate key error dup key: { guestEmail: "a}b@ox.test", usageSlot: 1 }'),
          { code: 11000 }
        );
      }) as unknown as typeof CouponUsage.collection.createIndex;
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message.includes('a}b@ox.test'), false);
          assert.equal(err.message.includes('b@ox.test'), false);
          assert.ok(err.message.includes('dup key: [redacted]'));
          return true;
        }
      );

      // 3. Non-E11000 URI redaction from indexes(), countDocuments(), aggregate(), and createIndex() with >240-char guidance
      const leakedUri = 'mongodb+srv://badUser:badPass@secret-cluster.invalid/secret_db?token=badTok#badFrag';
      const checkUriScrubbed = (err: unknown) => {
        assert.ok(err instanceof Error);
        for (const s of ['badUser', 'badPass', 'secret-cluster.invalid', 'secret_db', 'badTok', 'badFrag']) {
          assert.equal(err.message.includes(s), false, `Error leaked ${s}`);
        }
        assert.ok(err.message.includes('mongodb://[redacted]'));
        return true;
      };

      CouponUsage.collection.indexes = (async () => {
        throw new Error(`Topology error ${leakedUri}`);
      }) as unknown as typeof CouponUsage.collection.indexes;
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        checkUriScrubbed
      );

      CouponUsage.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof CouponUsage.collection.indexes;
      CouponUsage.countDocuments = (async () => {
        throw new Error(`Count error ${leakedUri}`);
      }) as unknown as typeof CouponUsage.countDocuments;
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        checkUriScrubbed
      );

      CouponUsage.countDocuments = (async () => 0) as unknown as typeof CouponUsage.countDocuments;
      CouponUsage.aggregate = (async () => {
        throw new Error(`Aggregate error ${leakedUri}`);
      }) as unknown as typeof CouponUsage.aggregate;
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', true),
        checkUriScrubbed
      );

      CouponUsage.aggregate = (async () => []) as unknown as typeof CouponUsage.aggregate;
      CouponUsage.collection.createIndex = (async () => {
        throw new Error(`Create error ${leakedUri} ${longSuffix}`);
      }) as unknown as typeof CouponUsage.collection.createIndex;
      await assert.rejects(
        () => runStepViaProtectedRunner('010_create_coupon_usage_slot_indexes', false),
        (err: unknown) => {
          checkUriScrubbed(err);
          assert.ok((err as Error).message.length > 240, 'Useful migration error text >240 chars must be preserved');
          assert.ok((err as Error).message.includes(longSuffix));
          return true;
        }
      );

      // 4. MigrationRecord.find() and MigrationLock.findOneAndUpdate() redact URIs in programmatic callers
      const origEnvUri = process.env.MONGODB_URI;
      const origEnvDbName = process.env.MONGODB_DB_NAME;
      const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      const origNameDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'name');
      const origConnect = mongoose.connect;
      const origRecordFind = MigrationRecord.find;
      const MigrationLockModel = mongoose.models.MigrationLock;
      const origLockFindOneAndUpdate = MigrationLockModel?.findOneAndUpdate;
      let simReady = 0;
      try {
        process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017/redact_db';
        process.env.MONGODB_DB_NAME = 'redact_db';
        Object.defineProperty(mongoose.connection, 'readyState', { get: () => simReady, configurable: true });
        Object.defineProperty(mongoose.connection, 'name', { value: 'redact_db', configurable: true });
        (mongoose as unknown as { connect: unknown }).connect = async () => {
          simReady = 1;
          return mongoose;
        };
        MigrationRecord.find = (() => ({
          sort: () => ({
            lean: async () => {
              throw new Error(`Ledger error ${leakedUri}`);
            },
          }),
        })) as unknown as typeof MigrationRecord.find;
        await assert.rejects(
          () =>
            runMigrations({
              onlyStep: '010_create_coupon_usage_slot_indexes',
              dryRun: true,
              expectedDb: 'redact_db',
              expectedHost: 'offline-stub.invalid',
            }),
          checkUriScrubbed
        );

        simReady = 0;
        const c1 = (global as { mongooseConnectionCache?: { conn: unknown; promise: unknown } }).mongooseConnectionCache;
        if (c1) {
          c1.conn = null;
          c1.promise = null;
        }
        if (MigrationLockModel) {
          MigrationLockModel.findOneAndUpdate = (async () => {
            throw new Error(`Lock error ${leakedUri}`);
          }) as unknown as typeof MigrationLockModel.findOneAndUpdate;
          await assert.rejects(
            () =>
              runMigrations({
                onlyStep: '010_create_coupon_usage_slot_indexes',
                dryRun: false,
                confirmProduction: true,
                expectedDb: 'redact_db',
                expectedHost: 'offline-stub.invalid',
              }),
            checkUriScrubbed
          );
        }
      } finally {
        (mongoose as unknown as { connect: unknown }).connect = origConnect;
        MigrationRecord.find = origRecordFind;
        if (MigrationLockModel && origLockFindOneAndUpdate) {
          MigrationLockModel.findOneAndUpdate = origLockFindOneAndUpdate;
        }
        if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
        else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
        if (origNameDesc) Object.defineProperty(mongoose.connection, 'name', origNameDesc);
        else delete (mongoose.connection as unknown as Record<string, unknown>).name;
        if (origEnvUri === undefined) delete process.env.MONGODB_URI;
        else process.env.MONGODB_URI = origEnvUri;
        if (origEnvDbName === undefined) delete process.env.MONGODB_DB_NAME;
        else process.env.MONGODB_DB_NAME = origEnvDbName;
        const cEnd = (global as { mongooseConnectionCache?: { conn: unknown; promise: unknown } }).mongooseConnectionCache;
        if (cEnd) {
          cEnd.conn = null;
          cEnd.promise = null;
        }
      }
    } finally {
      if (origDbDesc) Object.defineProperty(CouponUsage.collection, 'db', origDbDesc);
      else delete (CouponUsage.collection as unknown as Record<string, unknown>).db;
      CouponUsage.collection.indexes = origIndexes;
      CouponUsage.collection.createIndex = origCreateIndex;
      CouponUsage.countDocuments = origCountDocs;
      CouponUsage.aggregate = origAggregate;
    }
  });

  await test('A20: Public migrationRegistry is immutable metadata-only and direct handler bypass is blocked', async () => {
    const migrateMod = (await import('../lib/db/migrate')) as Record<string, unknown>;
    for (const privateSymbol of [
      'internalMigrationRegistry',
      'runMigrationsInternal',
      'executeStep006',
      'executeStep007',
      'executeStep009',
      'executeStep010',
      'executeStep011',
      'executeOrderStringPartialUniqueStep',
    ]) {
      assert.equal(privateSymbol in migrateMod, false, `Must not export private symbol ${privateSymbol}`);
    }

    assert.equal(Object.isFrozen(migrationRegistry), true, 'migrationRegistry array must be frozen');
    assert.ok(migrationRegistry.length >= 11, 'Expected all registered migration metadata entries');
    const step011Meta = migrationRegistry.find(
      (entry) => entry.name === '011_create_referral_reward_unique_indexes'
    );
    assert.ok(step011Meta, 'Expected 011_create_referral_reward_unique_indexes metadata entry');
    assert.equal(step011Meta.hasDryRun, true);
    assert.equal(step011Meta.hasDown, false);
    assert.throws(() => {
      (migrationRegistry as unknown as Array<unknown>).push({ name: 'fake' });
    }, TypeError);

    for (const entry of migrationRegistry) {
      assert.equal(Object.isFrozen(entry), true, `Metadata entry ${entry.name} must be frozen`);
      const rec = entry as unknown as Record<string, unknown>;
      assert.deepEqual(
        Object.keys(rec).sort(),
        ['description', 'hasDown', 'hasDryRun', 'name'],
        `Unexpected properties on registry entry ${entry.name}`
      );
      assert.equal(typeof rec.up, 'undefined');
      assert.equal(typeof rec.dryRun, 'undefined');
      assert.equal(typeof rec.down, 'undefined');
      assert.throws(() => {
        rec.name = 'tampered';
      }, TypeError);
      assert.throws(() => {
        rec.up = async () => undefined;
      }, TypeError);
    }

    // Verify runMigrations() blocks missing expectedDb, expectedHost, and confirmProduction before connect/lock/ledger
    const origEnvUri = process.env.MONGODB_URI;
    const origEnvDbName = process.env.MONGODB_DB_NAME;
    const origConnect = mongoose.connect;
    const origRecordFind = MigrationRecord.find;
    const origRecordCreate = MigrationRecord.create;
    const MigrationLockModel = mongoose.models.MigrationLock as
      | { findOneAndUpdate: unknown; findOne: unknown; updateOne: unknown }
      | undefined;
    const origLockFindOneAndUpdate = MigrationLockModel?.findOneAndUpdate;
    const origLockFindOne = MigrationLockModel?.findOne;
    const origLockUpdateOne = MigrationLockModel?.updateOne;
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origNameDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'name');
    let connectCalls = 0;
    let lockCalls = 0;
    let ledgerReads = 0;
    let ledgerWrites = 0;
    let simReady = 0;

    try {
      process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017/guard_db';
      process.env.MONGODB_DB_NAME = 'guard_db';
      Object.defineProperty(mongoose.connection, 'readyState', {
        get: () => simReady,
        configurable: true,
      });
      Object.defineProperty(mongoose.connection, 'name', {
        value: 'guard_db',
        configurable: true,
      });
      (mongoose as unknown as { connect: unknown }).connect = async () => {
        connectCalls++;
        simReady = 1;
        return mongoose;
      };
      MigrationRecord.find = (() => {
        ledgerReads++;
        return { sort: () => ({ lean: async () => [] }) };
      }) as unknown as typeof MigrationRecord.find;
      MigrationRecord.create = (async () => {
        ledgerWrites++;
        return [];
      }) as unknown as typeof MigrationRecord.create;
      if (MigrationLockModel) {
        MigrationLockModel.findOneAndUpdate = async () => {
          lockCalls++;
          return null;
        };
      }

      await assert.rejects(
        () =>
          runMigrations({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: true,
            expectedHost: 'offline-stub.invalid',
          }),
        /expected-db=<dbName> and --expected-host=<host> are required/i
      );
      await assert.rejects(
        () =>
          runMigrations({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: true,
            expectedDb: 'guard_db',
          }),
        /expected-db=<dbName> and --expected-host=<host> are required/i
      );
      await assert.rejects(
        () =>
          runMigrations({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: false,
            expectedDb: 'guard_db',
            expectedHost: 'offline-stub.invalid',
          }),
        /Migration apply blocked.*--confirm-production/i
      );
      await assert.rejects(
        () =>
          runMigrations({
            onlyStep: '010_create_coupon_usage_slot_indexes',
            dryRun: false,
            confirmProduction: 1 as unknown as boolean,
            expectedDb: 'guard_db',
            expectedHost: 'offline-stub.invalid',
          }),
        /Migration apply blocked.*--confirm-production/i
      );
      assert.equal(connectCalls, 0);
      assert.equal(lockCalls, 0);
      assert.equal(ledgerReads, 0);
      assert.equal(ledgerWrites, 0);
    } finally {
      (mongoose as unknown as { connect: unknown }).connect = origConnect;
      MigrationRecord.find = origRecordFind;
      MigrationRecord.create = origRecordCreate;
      if (MigrationLockModel) {
        MigrationLockModel.findOneAndUpdate = origLockFindOneAndUpdate;
        MigrationLockModel.findOne = origLockFindOne;
        MigrationLockModel.updateOne = origLockUpdateOne;
      }
      if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
      if (origNameDesc) Object.defineProperty(mongoose.connection, 'name', origNameDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).name;
      if (origEnvUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = origEnvUri;
      if (origEnvDbName === undefined) delete process.env.MONGODB_DB_NAME;
      else process.env.MONGODB_DB_NAME = origEnvDbName;
      const cache = (global as { mongooseConnectionCache?: { conn: unknown; promise: unknown } })
        .mongooseConnectionCache;
      if (cache) {
        cache.conn = null;
        cache.promise = null;
      }
    }
  });

  await test('A21 (Stage B): Referral & Coupon schemas define all 4 partial unique indexes while preserving legacy lookup indexes', () => {
    const refIndexes = Referral.schema.indexes();
    const couponIndexes = Coupon.schema.indexes();

    const refIdUniq = refIndexes.find(([, opts]) => opts.name === 'refereeId_approved_unique');
    const emailUniq = refIndexes.find(([, opts]) => opts.name === 'referredEmail_approved_unique');
    const orderUniq = refIndexes.find(([, opts]) => opts.name === 'orderId_approved_unique');
    const couponUniq = couponIndexes.find(
      ([, opts]) => opts.name === 'assignedUserId_referral_reward_unique'
    );

    assert.ok(refIdUniq, 'Missing refereeId_approved_unique on Referral');
    assert.deepEqual(refIdUniq[0], { refereeId: 1 });
    assert.equal(refIdUniq[1].unique, true);
    assert.deepEqual(refIdUniq[1].partialFilterExpression, {
      status: ReferralStatus.APPROVED,
      refereeId: { $type: 'objectId' },
    });

    assert.ok(emailUniq, 'Missing referredEmail_approved_unique on Referral');
    assert.deepEqual(emailUniq[0], { referredEmail: 1 });
    assert.equal(emailUniq[1].unique, true);
    assert.deepEqual(emailUniq[1].partialFilterExpression, {
      status: ReferralStatus.APPROVED,
      referredEmail: { $type: 'string' },
    });

    assert.ok(orderUniq, 'Missing orderId_approved_unique on Referral');
    assert.deepEqual(orderUniq[0], { orderId: 1 });
    assert.equal(orderUniq[1].unique, true);
    assert.deepEqual(orderUniq[1].partialFilterExpression, {
      status: ReferralStatus.APPROVED,
      orderId: { $type: 'objectId' },
    });

    assert.ok(couponUniq, 'Missing assignedUserId_referral_reward_unique on Coupon');
    assert.deepEqual(couponUniq[0], { assignedUserId: 1, isReferralReward: 1 });
    assert.equal(couponUniq[1].unique, true);
    assert.deepEqual(couponUniq[1].partialFilterExpression, {
      isReferralReward: true,
      assignedUserId: { $type: 'objectId' },
    });

    // Legacy / coexisting indexes preserved
    assert.ok(
      refIndexes.some(([k, o]) => k.referrerId === 1 && k.refereeId === 1 && o.unique === true),
      'referrerId+refereeId unique index must remain intact'
    );
    assert.ok(
      refIndexes.some(([k, o]) => k.referrerId === 1 && k.referredEmail === 1 && o.unique === true),
      'referrerId+referredEmail unique index must remain intact'
    );
    assert.equal(Boolean(Referral.schema.path('refereeId')?.options?.index), true);
    assert.equal(Boolean(Referral.schema.path('orderId')?.options?.index), true);
    assert.equal(Boolean(Coupon.schema.path('assignedUserId')?.options?.index), true);
  });

  await test('A22 (Stage B): Step 011 coexists with refereeId_1/orderId_1/assignedUserId_1, respects dryRun, applies cleanly, and skips idempotently', async () => {
    const origRefIndexes = Referral.collection.indexes;
    const origRefCreateIndex = Referral.collection.createIndex;
    const origRefDropIndex = Referral.collection.dropIndex;
    const origRefCountDocs = Referral.countDocuments;
    const origRefAggregate = Referral.aggregate;
    const origRefDbDesc = Object.getOwnPropertyDescriptor(Referral.collection, 'db');

    const origCouponIndexes = Coupon.collection.indexes;
    const origCouponCreateIndex = Coupon.collection.createIndex;
    const origCouponDropIndex = Coupon.collection.dropIndex;
    const origCouponCountDocs = Coupon.countDocuments;
    const origCouponAggregate = Coupon.aggregate;
    const origCouponDbDesc = Object.getOwnPropertyDescriptor(Coupon.collection, 'db');

    const createdIndexes: Array<{ col: string; name?: string; key: Record<string, unknown> }> = [];
    let dropCalls = 0;

    try {
      const simpleListCollections = {
        listCollections: () => ({ toArray: async () => [{ options: {} }] }),
      };
      Object.defineProperty(Referral.collection, 'db', {
        value: simpleListCollections,
        configurable: true,
      });
      Object.defineProperty(Coupon.collection, 'db', {
        value: simpleListCollections,
        configurable: true,
      });

      const baseRefIndexes = [
        { name: '_id_', key: { _id: 1 } },
        { name: 'refereeId_1', key: { refereeId: 1 }, unique: false },
        { name: 'orderId_1', key: { orderId: 1 }, unique: false },
        {
          name: 'referrerId_1_refereeId_1',
          key: { referrerId: 1, refereeId: 1 },
          unique: true,
          partialFilterExpression: { refereeId: { $type: 'objectId' } },
        },
      ];
      const baseCouponIndexes = [
        { name: '_id_', key: { _id: 1 } },
        { name: 'code_1', key: { code: 1 }, unique: true },
        { name: 'assignedUserId_1', key: { assignedUserId: 1 }, unique: false },
      ];

      let currentRefIndexes = [...baseRefIndexes];
      let currentCouponIndexes = [...baseCouponIndexes];

      Referral.collection.indexes = (async () => currentRefIndexes) as unknown as typeof Referral.collection.indexes;
      Coupon.collection.indexes = (async () => currentCouponIndexes) as unknown as typeof Coupon.collection.indexes;
      Referral.collection.createIndex = (async (key: Record<string, unknown>, opts?: { name?: string }) => {
        createdIndexes.push({ col: 'referrals', name: opts?.name, key });
        return opts?.name || 'created';
      }) as unknown as typeof Referral.collection.createIndex;
      Coupon.collection.createIndex = (async (key: Record<string, unknown>, opts?: { name?: string }) => {
        createdIndexes.push({ col: 'coupons', name: opts?.name, key });
        return opts?.name || 'created';
      }) as unknown as typeof Coupon.collection.createIndex;
      Referral.collection.dropIndex = (async () => {
        dropCalls++;
        return undefined;
      }) as unknown as typeof Referral.collection.dropIndex;
      Coupon.collection.dropIndex = (async () => {
        dropCalls++;
        return undefined;
      }) as unknown as typeof Coupon.collection.dropIndex;

      Referral.countDocuments = (async () => 0) as unknown as typeof Referral.countDocuments;
      Coupon.countDocuments = (async () => 0) as unknown as typeof Coupon.countDocuments;
      Referral.aggregate = (async () => []) as unknown as typeof Referral.aggregate;
      Coupon.aggregate = (async () => []) as unknown as typeof Coupon.aggregate;

      // 1. Dry-run writes nothing
      await runStepViaProtectedRunner('011_create_referral_reward_unique_indexes', true);
      assert.equal(createdIndexes.length, 0);
      assert.equal(dropCalls, 0);

      // 2. Apply creates ONLY the 4 missing Stage B indexes
      await runStepViaProtectedRunner('011_create_referral_reward_unique_indexes', false);
      assert.deepEqual(
        createdIndexes.map((c) => `${c.col}:${c.name}`).sort(),
        [
          'coupons:assignedUserId_referral_reward_unique',
          'referrals:orderId_approved_unique',
          'referrals:refereeId_approved_unique',
          'referrals:referredEmail_approved_unique',
        ]
      );
      assert.equal(dropCalls, 0);

      // 3. Re-run when all 4 indexes exist -> 0 createIndex calls
      createdIndexes.length = 0;
      currentRefIndexes = [
        ...baseRefIndexes,
        {
          name: 'refereeId_approved_unique',
          key: { refereeId: 1 },
          unique: true,
          partialFilterExpression: { status: ReferralStatus.APPROVED, refereeId: { $type: 'objectId' } },
        } as unknown as (typeof baseRefIndexes)[0],
        {
          name: 'referredEmail_approved_unique',
          key: { referredEmail: 1 },
          unique: true,
          partialFilterExpression: { status: ReferralStatus.APPROVED, referredEmail: { $type: 'string' } },
        } as unknown as (typeof baseRefIndexes)[0],
        {
          name: 'orderId_approved_unique',
          key: { orderId: 1 },
          unique: true,
          partialFilterExpression: { status: ReferralStatus.APPROVED, orderId: { $type: 'objectId' } },
        } as unknown as (typeof baseRefIndexes)[0],
      ];
      currentCouponIndexes = [
        ...baseCouponIndexes,
        {
          name: 'assignedUserId_referral_reward_unique',
          key: { assignedUserId: 1, isReferralReward: 1 },
          unique: true,
          partialFilterExpression: { isReferralReward: true, assignedUserId: { $type: 'objectId' } },
        } as unknown as (typeof baseCouponIndexes)[0],
      ];
      await runStepViaProtectedRunner('011_create_referral_reward_unique_indexes', false);
      assert.equal(createdIndexes.length, 0);
      assert.equal(dropCalls, 0);
    } finally {
      if (origRefDbDesc) Object.defineProperty(Referral.collection, 'db', origRefDbDesc);
      else delete (Referral.collection as unknown as Record<string, unknown>).db;
      if (origCouponDbDesc) Object.defineProperty(Coupon.collection, 'db', origCouponDbDesc);
      else delete (Coupon.collection as unknown as Record<string, unknown>).db;
      Referral.collection.indexes = origRefIndexes;
      Referral.collection.createIndex = origRefCreateIndex;
      Referral.collection.dropIndex = origRefDropIndex;
      Referral.countDocuments = origRefCountDocs;
      Referral.aggregate = origRefAggregate;
      Coupon.collection.indexes = origCouponIndexes;
      Coupon.collection.createIndex = origCouponCreateIndex;
      Coupon.collection.dropIndex = origCouponDropIndex;
      Coupon.countDocuments = origCouponCountDocs;
      Coupon.aggregate = origCouponAggregate;
    }
  });

  await test('A23 (Stage B): Step 011 rejects non-simple collation and index conflicts fail-closed without createIndex/dropIndex', async () => {
    const origRefIndexes = Referral.collection.indexes;
    const origRefCreateIndex = Referral.collection.createIndex;
    const origRefDropIndex = Referral.collection.dropIndex;
    const origRefDbDesc = Object.getOwnPropertyDescriptor(Referral.collection, 'db');

    const origCouponIndexes = Coupon.collection.indexes;
    const origCouponCreateIndex = Coupon.collection.createIndex;
    const origCouponDropIndex = Coupon.collection.dropIndex;
    const origCouponDbDesc = Object.getOwnPropertyDescriptor(Coupon.collection, 'db');

    let createCalls = 0;
    let dropCalls = 0;

    try {
      Referral.collection.createIndex = (async () => {
        createCalls++;
        return 'created';
      }) as unknown as typeof Referral.collection.createIndex;
      Coupon.collection.createIndex = (async () => {
        createCalls++;
        return 'created';
      }) as unknown as typeof Coupon.collection.createIndex;
      Referral.collection.dropIndex = (async () => {
        dropCalls++;
        return undefined;
      }) as unknown as typeof Referral.collection.dropIndex;
      Coupon.collection.dropIndex = (async () => {
        dropCalls++;
        return undefined;
      }) as unknown as typeof Coupon.collection.dropIndex;

      // 1. Non-simple collection default collation on referrals fails closed
      Object.defineProperty(Referral.collection, 'db', {
        value: {
          listCollections: () => ({ toArray: async () => [{ options: { collation: { locale: 'en', strength: 2 } } }] }),
        },
        configurable: true,
      });
      Object.defineProperty(Coupon.collection, 'db', {
        value: {
          listCollections: () => ({ toArray: async () => [{ options: {} }] }),
        },
        configurable: true,
      });
      Referral.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof Referral.collection.indexes;
      Coupon.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof Coupon.collection.indexes;

      await assert.rejects(
        () => runStepViaProtectedRunner('011_create_referral_reward_unique_indexes', true),
        /IndexOptionsConflict[\s\S]*default collation/i
      );

      // 2. Conflicting unique index on same key (e.g., unique refereeId without approved partial filter)
      Object.defineProperty(Referral.collection, 'db', {
        value: { listCollections: () => ({ toArray: async () => [{ options: {} }] }) },
        configurable: true,
      });
      Referral.collection.indexes = (async () => [
        { name: '_id_', key: { _id: 1 } },
        { name: 'legacy_referee_unique', key: { refereeId: 1 }, unique: true },
      ]) as unknown as typeof Referral.collection.indexes;
      await assert.rejects(
        () => runStepViaProtectedRunner('011_create_referral_reward_unique_indexes', false),
        /IndexOptionsConflict[\s\S]*legacy_referee_unique/i
      );

      // 3. Target name bound to wrong keys (IndexKeySpecsConflict)
      Referral.collection.indexes = (async () => [
        { name: '_id_', key: { _id: 1 } },
        { name: 'refereeId_approved_unique', key: { referrerId: 1 }, unique: true },
      ]) as unknown as typeof Referral.collection.indexes;
      await assert.rejects(
        () => runStepViaProtectedRunner('011_create_referral_reward_unique_indexes', true),
        /IndexKeySpecsConflict[\s\S]*refereeId_approved_unique/i
      );

      assert.equal(createCalls, 0);
      assert.equal(dropCalls, 0);
    } finally {
      if (origRefDbDesc) Object.defineProperty(Referral.collection, 'db', origRefDbDesc);
      else delete (Referral.collection as unknown as Record<string, unknown>).db;
      if (origCouponDbDesc) Object.defineProperty(Coupon.collection, 'db', origCouponDbDesc);
      else delete (Coupon.collection as unknown as Record<string, unknown>).db;
      Referral.collection.indexes = origRefIndexes;
      Referral.collection.createIndex = origRefCreateIndex;
      Referral.collection.dropIndex = origRefDropIndex;
      Coupon.collection.indexes = origCouponIndexes;
      Coupon.collection.createIndex = origCouponCreateIndex;
      Coupon.collection.dropIndex = origCouponDropIndex;
    }
  });

  await test('A24 (Stage B): Step 011 preflight rejects duplicates, malformed/unnormalized emails, legacy Completed status, missing ledger & orphan coupons with zero PII leakage', async () => {
    const origRefIndexes = Referral.collection.indexes;
    const origRefCreateIndex = Referral.collection.createIndex;
    const origRefCountDocs = Referral.countDocuments;
    const origRefAggregate = Referral.aggregate;
    const origRefDbDesc = Object.getOwnPropertyDescriptor(Referral.collection, 'db');

    const origCouponIndexes = Coupon.collection.indexes;
    const origCouponCreateIndex = Coupon.collection.createIndex;
    const origCouponCountDocs = Coupon.countDocuments;
    const origCouponAggregate = Coupon.aggregate;
    const origCouponDbDesc = Object.getOwnPropertyDescriptor(Coupon.collection, 'db');

    let createCalls = 0;

    try {
      const simpleListCollections = {
        listCollections: () => ({ toArray: async () => [{ options: {} }] }),
      };
      Object.defineProperty(Referral.collection, 'db', {
        value: simpleListCollections,
        configurable: true,
      });
      Object.defineProperty(Coupon.collection, 'db', {
        value: simpleListCollections,
        configurable: true,
      });
      Referral.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof Referral.collection.indexes;
      Coupon.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof Coupon.collection.indexes;
      Referral.collection.createIndex = (async () => {
        createCalls++;
        return 'created';
      }) as unknown as typeof Referral.collection.createIndex;
      Coupon.collection.createIndex = (async () => {
        createCalls++;
        return 'created';
      }) as unknown as typeof Coupon.collection.createIndex;

      const setStubs = (opts: {
        refCounts?: number[];
        couponBadCount?: number;
        refAggs?: unknown[][];
        couponAggs?: unknown[][];
      }) => {
        let refCountCall = 0;
        const refCounts = opts.refCounts ?? new Array(11).fill(0);
        Referral.countDocuments = (async () => refCounts[refCountCall++] ?? 0) as unknown as typeof Referral.countDocuments;
        Coupon.countDocuments = (async () => opts.couponBadCount ?? 0) as unknown as typeof Coupon.countDocuments;

        let refAggCall = 0;
        const refAggs = opts.refAggs ?? [[], [], [], [], []];
        const capturedRefPipelines: unknown[] = [];
        Referral.aggregate = (async (pipeline: unknown) => {
          capturedRefPipelines.push(pipeline);
          return refAggs[refAggCall++] ?? [];
        }) as unknown as typeof Referral.aggregate;

        let couponAggCall = 0;
        const couponAggs = opts.couponAggs ?? [[], []];
        Coupon.aggregate = (async () => couponAggs[couponAggCall++] ?? []) as unknown as typeof Coupon.aggregate;
        return capturedRefPipelines;
      };

      // 1. Legacy 'Completed' status count > 0
      setStubs({ refCounts: [5, 2, 1, 0, 0, 0, 0, 0, 0, 0, 0] });
      await assert.rejects(
        () => runStepViaProtectedRunner('011_create_referral_reward_unique_indexes', true),
        /legacy referral record\(s\) with status="Completed"/i
      );

      // 2. Unnormalized / mixed-case approved referredEmail
      setStubs({ refCounts: [5, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1] });
      await assert.rejects(
        () => runStepViaProtectedRunner('011_create_referral_reward_unique_indexes', false),
        /untrimmedOrMixedCase=1/i
      );

      // 3. Duplicate normalized email aggregation fails closed with emails redacted (zero PII)
      setStubs({
        refAggs: [[], [], [{ count: 2 }], [], []],
      });
      await assert.rejects(
        () => runStepViaProtectedRunner('011_create_referral_reward_unique_indexes', true),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.ok(/duplicate approved referredEmail/i.test(err.message));
          assert.ok(/emails redacted/i.test(err.message));
          return true;
        }
      );

      // 4. Missing canonical wallet ledger (or amount mismatch) on approved referral fails closed
      const refPipelines = setStubs({
        refAggs: [[], [], [], [], [{ _id: new Types.ObjectId() }]],
      });
      await assert.rejects(
        () => runStepViaProtectedRunner('011_create_referral_reward_unique_indexes', true),
        /missing canonical completed wallet credit with exact expected reward amount/i
      );
      const ledgerPipelineJson = JSON.stringify(refPipelines[4] ?? []);
      assert.ok(ledgerPipelineJson.includes('_expectedRewardAmount'));
      assert.ok(ledgerPipelineJson.includes('"$amount","$$expAmt"'));
      assert.ok(ledgerPipelineJson.includes('"$isNumber":"$amount"'));
      assert.ok(ledgerPipelineJson.includes('"then":200'));

      // 5. Orphan referral reward coupon fails closed without touching records
      setStubs({
        couponAggs: [[], [{ _id: new Types.ObjectId(), assignedUserId: new Types.ObjectId() }]],
      });
      await assert.rejects(
        () => runStepViaProtectedRunner('011_create_referral_reward_unique_indexes', false),
        /orphan referral reward coupon\(s\)/i
      );

      assert.equal(createCalls, 0);
    } finally {
      if (origRefDbDesc) Object.defineProperty(Referral.collection, 'db', origRefDbDesc);
      else delete (Referral.collection as unknown as Record<string, unknown>).db;
      if (origCouponDbDesc) Object.defineProperty(Coupon.collection, 'db', origCouponDbDesc);
      else delete (Coupon.collection as unknown as Record<string, unknown>).db;
      Referral.collection.indexes = origRefIndexes;
      Referral.collection.createIndex = origRefCreateIndex;
      Referral.countDocuments = origRefCountDocs;
      Referral.aggregate = origRefAggregate;
      Coupon.collection.indexes = origCouponIndexes;
      Coupon.collection.createIndex = origCouponCreateIndex;
      Coupon.countDocuments = origCouponCountDocs;
      Coupon.aggregate = origCouponAggregate;
    }
  });

  await test('A25 (Stage B): Step 011 redacts PII in E11000 dup key messages and MongoDB URIs in createIndex errors', async () => {
    const origRefIndexes = Referral.collection.indexes;
    const origRefCreateIndex = Referral.collection.createIndex;
    const origRefCountDocs = Referral.countDocuments;
    const origRefAggregate = Referral.aggregate;
    const origRefDbDesc = Object.getOwnPropertyDescriptor(Referral.collection, 'db');

    const origCouponIndexes = Coupon.collection.indexes;
    const origCouponCountDocs = Coupon.countDocuments;
    const origCouponAggregate = Coupon.aggregate;
    const origCouponDbDesc = Object.getOwnPropertyDescriptor(Coupon.collection, 'db');

    try {
      const simpleListCollections = {
        listCollections: () => ({ toArray: async () => [{ options: {} }] }),
      };
      Object.defineProperty(Referral.collection, 'db', {
        value: simpleListCollections,
        configurable: true,
      });
      Object.defineProperty(Coupon.collection, 'db', {
        value: simpleListCollections,
        configurable: true,
      });
      Referral.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof Referral.collection.indexes;
      Coupon.collection.indexes = (async () => [{ name: '_id_', key: { _id: 1 } }]) as unknown as typeof Coupon.collection.indexes;
      Referral.countDocuments = (async () => 0) as unknown as typeof Referral.countDocuments;
      Coupon.countDocuments = (async () => 0) as unknown as typeof Coupon.countDocuments;
      Referral.aggregate = (async () => []) as unknown as typeof Referral.aggregate;
      Coupon.aggregate = (async () => []) as unknown as typeof Coupon.aggregate;

      Referral.collection.createIndex = (async () => {
        throw Object.assign(
          new Error(
            'E11000 duplicate key error collection: ox.referrals index: referredEmail_approved_unique dup key: { referredEmail: "victim-pii@ox.test" } via mongodb+srv://u:secretPass@cluster.invalid/db?auth=tok'
          ),
          { code: 11000 }
        );
      }) as unknown as typeof Referral.collection.createIndex;

      await assert.rejects(
        () => runStepViaProtectedRunner('011_create_referral_reward_unique_indexes', false),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message.includes('victim-pii@ox.test'), false);
          assert.equal(err.message.includes('secretPass'), false);
          assert.equal(err.message.includes('cluster.invalid'), false);
          assert.ok(err.message.includes('dup key: [redacted]'));
          return true;
        }
      );
    } finally {
      if (origRefDbDesc) Object.defineProperty(Referral.collection, 'db', origRefDbDesc);
      else delete (Referral.collection as unknown as Record<string, unknown>).db;
      if (origCouponDbDesc) Object.defineProperty(Coupon.collection, 'db', origCouponDbDesc);
      else delete (Coupon.collection as unknown as Record<string, unknown>).db;
      Referral.collection.indexes = origRefIndexes;
      Referral.collection.createIndex = origRefCreateIndex;
      Referral.countDocuments = origRefCountDocs;
      Referral.aggregate = origRefAggregate;
      Coupon.collection.indexes = origCouponIndexes;
      Coupon.countDocuments = origCouponCountDocs;
      Coupon.aggregate = origCouponAggregate;
    }
  });

  // -------------------------------------------------------------------------
  // WORKSTREAM B: Transaction Retry Semantics & Wallet Balance Fail-Closed
  // -------------------------------------------------------------------------
  console.log('\n[Workstream B — Financial Integrity & Transactions]');

  await test('B1: Standalone fallback is ALWAYS blocked in production even when allowStandaloneFallback=true', async () => {
    const prevEnv = process.env.NODE_ENV;
    const mutableEnv = process.env as Record<string, string | undefined>;
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origClientDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
    const origDbDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'db');

    try {
      mutableEnv.NODE_ENV = 'production';
      resetTransactionTopologyCache();
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        value: () => ({ topology: { description: { type: 'Single' } } }),
        configurable: true,
      });
      Object.defineProperty(mongoose.connection, 'db', {
        value: {
          admin: () => ({
            command: async () => ({ logicalSessionTimeoutMinutes: 30, isWritablePrimary: true }),
          }),
        },
        configurable: true,
      });

      await assert.rejects(
        () => executeWithOptionalTransaction(async () => 'should-not-run', { allowStandaloneFallback: true }),
        (err: unknown) => err instanceof TransactionUnavailableError
      );
    } finally {
      mutableEnv.NODE_ENV = prevEnv;
      resetTransactionTopologyCache();
      if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
      if (origClientDesc) Object.defineProperty(mongoose.connection, 'getClient', origClientDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
      if (origDbDesc) Object.defineProperty(mongoose.connection, 'db', origDbDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).db;
    }
  });

  await test('B2: Body retries on TransientTransactionError, commit retries ONLY commit on UnknownTransactionCommitResult', async () => {
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origClientDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
    const origStartSession = mongoose.startSession;

    try {
      resetTransactionTopologyCache();
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        value: () => ({
          topology: {
            description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
          },
        }),
        configurable: true,
      });

      let bodyCalls = 0;
      let commitCalls = 0;
      let capturedStartTxOpts: unknown = null;

      mongoose.startSession = (async () => ({
        startTransaction: (opts?: unknown) => {
          capturedStartTxOpts = opts;
        },
        inTransaction: () => true,
        abortTransaction: async () => undefined,
        endSession: async () => undefined,
        commitTransaction: async () => {
          commitCalls++;
          if (commitCalls === 1) {
            throw makeLabeledError('commit uncertain', [
              'UnknownTransactionCommitResult',
              'TransientTransactionError',
            ]);
          }
        },
      })) as unknown as typeof mongoose.startSession;

      const out = await executeWithOptionalTransaction(
        async () => {
          bodyCalls++;
          if (bodyCalls === 1) {
            throw makeLabeledError('write conflict', ['TransientTransactionError']);
          }
          return 'ok';
        },
        { readConcern: { level: 'snapshot' } }
      );

      assert.equal(out, 'ok');
      assert.equal(bodyCalls, 2, 'Body should retry once for TransientTransactionError, NOT after uncertain commit');
      assert.equal(commitCalls, 2, 'Commit should retry once on UnknownTransactionCommitResult');
      assert.deepEqual(capturedStartTxOpts, { readConcern: { level: 'snapshot' } });
    } finally {
      resetTransactionTopologyCache();
      mongoose.startSession = origStartSession;
      if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
      if (origClientDesc) Object.defineProperty(mongoose.connection, 'getClient', origClientDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
    }
  });

  await test('B4: Exhausted UnknownTransactionCommitResult throws TransactionCommitUncertainError without body replay, abort, or rollback claim', async () => {
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origClientDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
    const origStartSession = mongoose.startSession;

    try {
      resetTransactionTopologyCache();
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        value: () => ({
          topology: {
            description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
          },
        }),
        configurable: true,
      });

      let bodyCalls = 0;
      let commitCalls = 0;
      let abortCalls = 0;

      mongoose.startSession = (async () => ({
        startTransaction: () => undefined,
        inTransaction: () => true,
        abortTransaction: async () => {
          abortCalls++;
        },
        endSession: async () => undefined,
        commitTransaction: async () => {
          commitCalls++;
          throw makeLabeledError('commit uncertain', [
            'UnknownTransactionCommitResult',
            'TransientTransactionError',
          ]);
        },
      })) as unknown as typeof mongoose.startSession;

      let caught: unknown;
      try {
        await executeWithOptionalTransaction(
          async () => {
            bodyCalls++;
            return 'ok';
          },
          { maxRetries: 5, maxCommitRetries: 4, retryBaseDelayMs: 5, retryMaxDelayMs: 10, maxRetryTimeMs: 500 }
        );
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof TransactionCommitUncertainError, 'Expected TransactionCommitUncertainError');
      assert.equal(bodyCalls, 1, 'Transaction body must NEVER be replayed after UnknownTransactionCommitResult');
      assert.equal(commitCalls, 4, 'commitTransaction should retry up to maxCommitRetries within time budget');
      assert.equal(abortCalls, 0, 'abortTransaction must NOT be called when commit outcome is uncertain');

      const actionErr = handleActionError(caught);
      assert.equal(actionErr.success, false);
      assert.ok(!/no changes were applied|rolled back/i.test(actionErr.error || ''), 'Must NOT claim rollback');
      assert.match(actionErr.error || '', /may have been applied/i);
    } finally {
      resetTransactionTopologyCache();
      mongoose.startSession = origStartSession;
      if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
      if (origClientDesc) Object.defineProperty(mongoose.connection, 'getClient', origClientDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
    }
  });

  await test('B3: addCreditInternal/deductCreditInternal fail closed on negative legacy walletBalance and rethrow retryable tx labels when nested', async () => {
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origFindOneAndUpdate = User.findOneAndUpdate;
    const origCreate = WalletTransaction.create;
    const fakeSession = { inTransaction: () => true } as unknown as mongoose.ClientSession;
    const userId = new Types.ObjectId().toHexString();

    try {
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });

      // Negative persisted balance must fail closed instead of clamping to 0
      User.findOneAndUpdate = (async () => ({
        _id: userId,
        walletBalance: -50,
      })) as unknown as typeof User.findOneAndUpdate;

      const negRes = await addCreditInternal(userId, 100, 'test', undefined, undefined, fakeSession);
      assert.equal(negRes.success, false);
      assert.match(negRes.error || '', /Invalid persisted wallet balance/i);

      const negDeduct = await deductCreditInternal(userId, 10, 'test', undefined, fakeSession);
      assert.equal(negDeduct.success, false);
      assert.match(negDeduct.error || '', /Invalid persisted wallet balance/i);

      // Retryable error inside caller-managed session must propagate (not swallowed by handleActionError)
      User.findOneAndUpdate = (async () => ({
        _id: userId,
        walletBalance: 500,
      })) as unknown as typeof User.findOneAndUpdate;
      WalletTransaction.create = (async () => {
        throw makeLabeledError('transient', ['TransientTransactionError']);
      }) as unknown as typeof WalletTransaction.create;

      await assert.rejects(
        () => addCreditInternal(userId, 100, 'test', undefined, undefined, fakeSession),
        (err: unknown) => isTransientTransactionError(err)
      );
      assert.equal(
        isUnknownCommitResultError(makeLabeledError('u', ['UnknownTransactionCommitResult'])),
        true
      );
    } finally {
      User.findOneAndUpdate = origFindOneAndUpdate;
      WalletTransaction.create = origCreate;
      if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
    }
  });

  await test('B4: resolveWalletIdempotencyReplay enforces COMPLETED status on pre-check and E11000 recovery for both credit and debit', async () => {
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origClientDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
    const origStartSession = mongoose.startSession;
    const origTxFindOne = WalletTransaction.findOne;
    const origTxCreate = WalletTransaction.create;
    const origUserFindById = User.findById;
    const origUserFindOneAndUpdate = User.findOneAndUpdate;

    const userId = new Types.ObjectId().toHexString();
    const cases: Array<{
      label: string;
      status: TransactionStatus | string | undefined;
      shouldReplay: boolean;
    }> = [
      { label: 'COMPLETED', status: TransactionStatus.COMPLETED, shouldReplay: true },
      { label: 'PENDING', status: TransactionStatus.PENDING, shouldReplay: false },
      { label: 'CANCELLED', status: TransactionStatus.CANCELLED, shouldReplay: false },
      { label: "unexpected ('failed')", status: 'failed', shouldReplay: false },
      { label: 'missing (undefined)', status: undefined, shouldReplay: false },
    ];
    const ops: Array<{
      label: 'credit' | 'debit';
      amountArg: number;
      txAmount: number;
      balanceAfter: number;
      invoke: (refId: string, session?: mongoose.ClientSession) => ReturnType<typeof addCreditInternal>;
    }> = [
      {
        label: 'credit',
        amountArg: 150,
        txAmount: 150,
        balanceAfter: 650,
        invoke: (refId, session) =>
          addCreditInternal(userId, 150, 'Idempotency credit check', refId, TransactionStatus.COMPLETED, session),
      },
      {
        label: 'debit',
        amountArg: -120,
        txAmount: 120,
        balanceAfter: 380,
        invoke: (refId, session) =>
          deductCreditInternal(userId, 120, 'Idempotency debit check', refId, session),
      },
    ];

    try {
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        configurable: true,
        value: () => ({
          topology: {
            description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
          },
        }),
      });
      resetTransactionTopologyCache();

      for (const op of ops) {
        for (const statusCase of cases) {
          const refId = `B4-${op.label.toUpperCase()}-${statusCase.label.replace(/[^A-Z0-9]+/gi, '_')}`;
          const initialBalance = 500;
          let persistedBalance = initialBalance;
          let pendingDelta = 0;
          let ledgerDocs: Array<Record<string, unknown>> = [
            {
              _id: new Types.ObjectId(),
              userId: new Types.ObjectId(userId),
              type: op.label,
              amount: op.txAmount,
              description: 'Existing tx',
              referenceId: refId,
              balanceAfter: op.balanceAfter,
              status: statusCase.status,
            },
          ];

          let findOneCalls = 0;
          let userUpdateCalls = 0;
          let txCreateCalls = 0;
          let abortCalls = 0;
          let lastFilter: Record<string, unknown> | null = null;

          const mockSession = {
            inTransaction: () => true,
            startTransaction: () => undefined,
            commitTransaction: async () => {
              persistedBalance += pendingDelta;
              pendingDelta = 0;
            },
            abortTransaction: async () => {
              abortCalls++;
              pendingDelta = 0;
            },
            endSession: async () => undefined,
          } as unknown as mongoose.ClientSession;

          mongoose.startSession = (async () => mockSession) as unknown as typeof mongoose.startSession;

          User.findById = (() => ({
            select: () => ({
              session: () => ({
                lean: async () => ({ _id: userId, walletBalance: persistedBalance }),
              }),
            }),
          })) as unknown as typeof User.findById;

          User.findOneAndUpdate = (async () => {
            userUpdateCalls++;
            const before = persistedBalance;
            pendingDelta += op.amountArg;
            return { _id: userId, walletBalance: before };
          }) as unknown as typeof User.findOneAndUpdate;

          // --- Path 1: Initial pre-check lookup (caller-managed session) ---
          WalletTransaction.findOne = ((filter: Record<string, unknown>) => {
            lastFilter = filter;
            return {
              session: async () => ledgerDocs[0],
              lean: async () => ledgerDocs[0],
            };
          }) as unknown as typeof WalletTransaction.findOne;

          WalletTransaction.create = (async () => {
            txCreateCalls++;
            throw new Error('WalletTransaction.create must not be called on pre-check hit');
          }) as unknown as typeof WalletTransaction.create;

          const preRes = await op.invoke(refId, mockSession);
          assert.equal('status' in (lastFilter || {}), false, 'Lookup filter must NOT include status');
          assert.equal(userUpdateCalls, 0, `${op.label}/${statusCase.label} pre-check must not mutate balance`);
          assert.equal(txCreateCalls, 0, `${op.label}/${statusCase.label} pre-check must not insert duplicate ledger row`);
          assert.equal(ledgerDocs.length, 1);
          assert.equal(persistedBalance, initialBalance);

          if (statusCase.shouldReplay) {
            assert.equal(preRes.success, true, `${op.label}/COMPLETED pre-check must replay cleanly`);
            assert.equal(preRes.data?.balance, initialBalance);
            assert.equal(preRes.data?.transaction.referenceId, refId);
          } else {
            assert.equal(preRes.success, false, `${op.label}/${statusCase.label} pre-check must fail closed`);
            assert.match(preRes.error || '', /manual reconciliation required/i);
          }

          // --- Path 2: Duplicate-key E11000 post-abort recovery (owned call) ---
          findOneCalls = 0;
          userUpdateCalls = 0;
          txCreateCalls = 0;
          abortCalls = 0;
          pendingDelta = 0;
          persistedBalance = initialBalance;
          lastFilter = null;

          WalletTransaction.findOne = ((filter: Record<string, unknown>) => {
            lastFilter = filter;
            findOneCalls++;
            // Simulate concurrent race: initial pre-check misses; post-abort recovery finds existing row
            const found = findOneCalls === 1 ? null : ledgerDocs[0];
            return {
              session: async () => found,
              lean: async () => found,
            };
          }) as unknown as typeof WalletTransaction.findOne;

          WalletTransaction.create = (async () => {
            txCreateCalls++;
            const dupErr = Object.assign(
              new Error(
                'E11000 duplicate key error collection: db.wallet_transactions index: userId_1_referenceId_1_type_1'
              ),
              {
                code: 11000,
                keyPattern: { userId: 1, referenceId: 1, type: 1 },
                keyValue: { userId: new Types.ObjectId(userId), referenceId: refId, type: op.label },
              }
            );
            throw dupErr;
          }) as unknown as typeof WalletTransaction.create;

          const recRes = await op.invoke(refId, undefined);
          assert.equal('status' in (lastFilter || {}), false, 'Recovery lookup filter must NOT include status');
          assert.equal(findOneCalls, 2, `${op.label}/${statusCase.label} must execute pre-check and post-abort recovery lookup`);
          assert.equal(abortCalls, 1, `${op.label}/${statusCase.label} must abort transaction before E11000 recovery`);
          assert.equal(txCreateCalls, 1, `${op.label}/${statusCase.label} must not insert duplicate ledger row`);
          assert.equal(ledgerDocs.length, 1);
          assert.equal(persistedBalance, initialBalance, `${op.label}/${statusCase.label} recovery must leave persisted balance unchanged`);

          if (statusCase.shouldReplay) {
            assert.equal(recRes.success, true, `${op.label}/COMPLETED E11000 recovery must replay cleanly`);
            assert.equal(recRes.data?.balance, initialBalance);
            assert.equal(recRes.data?.transaction.referenceId, refId);
          } else {
            assert.equal(recRes.success, false, `${op.label}/${statusCase.label} E11000 recovery must fail closed`);
            assert.match(recRes.error || '', /manual reconciliation required/i);
          }
          ledgerDocs = [];
        }
      }
    } finally {
      resetTransactionTopologyCache();
      mongoose.startSession = origStartSession;
      WalletTransaction.findOne = origTxFindOne;
      WalletTransaction.create = origTxCreate;
      User.findById = origUserFindById;
      User.findOneAndUpdate = origUserFindOneAndUpdate;
      if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
      if (origClientDesc) Object.defineProperty(mongoose.connection, 'getClient', origClientDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
    }
  });

  await test('B5: resolveWalletIdempotencyReplay rejects missing/soft-deleted users and invalid walletBalance while preserving legacy undefined/null -> 0 policy', async () => {
    const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origClientDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
    const origStartSession = mongoose.startSession;
    const origTxFindOne = WalletTransaction.findOne;
    const origTxCreate = WalletTransaction.create;
    const origUserFindById = User.findById;
    const origUserFindOneAndUpdate = User.findOneAndUpdate;

    const userId = new Types.ObjectId().toHexString();
    const cases: Array<{
      label: string;
      userDoc: { _id: string; walletBalance?: unknown } | null;
      expectedSuccess: boolean;
      expectedBalance?: number;
      expectedError?: RegExp;
    }> = [
      {
        label: 'missing user (null)',
        userDoc: null,
        expectedSuccess: false,
        expectedError: /User account not found/i,
      },
      {
        label: 'soft-deleted user (pre-find returns null)',
        userDoc: null,
        expectedSuccess: false,
        expectedError: /User account not found/i,
      },
      {
        label: 'walletBalance NaN',
        userDoc: { _id: userId, walletBalance: Number.NaN },
        expectedSuccess: false,
        expectedError: /Invalid persisted wallet balance/i,
      },
      {
        label: 'walletBalance Infinity',
        userDoc: { _id: userId, walletBalance: Number.POSITIVE_INFINITY },
        expectedSuccess: false,
        expectedError: /Invalid persisted wallet balance/i,
      },
      {
        label: 'walletBalance -Infinity',
        userDoc: { _id: userId, walletBalance: Number.NEGATIVE_INFINITY },
        expectedSuccess: false,
        expectedError: /Invalid persisted wallet balance/i,
      },
      {
        label: 'negative walletBalance (-50)',
        userDoc: { _id: userId, walletBalance: -50 },
        expectedSuccess: false,
        expectedError: /Invalid persisted wallet balance/i,
      },
      {
        label: 'legacy undefined walletBalance',
        userDoc: { _id: userId, walletBalance: undefined },
        expectedSuccess: true,
        expectedBalance: 0,
      },
      {
        label: 'legacy null walletBalance',
        userDoc: { _id: userId, walletBalance: null },
        expectedSuccess: true,
        expectedBalance: 0,
      },
      {
        label: 'valid zero walletBalance (0)',
        userDoc: { _id: userId, walletBalance: 0 },
        expectedSuccess: true,
        expectedBalance: 0,
      },
      {
        label: 'valid positive walletBalance (500)',
        userDoc: { _id: userId, walletBalance: 500 },
        expectedSuccess: true,
        expectedBalance: 500,
      },
    ];
    const ops: Array<{
      label: 'credit' | 'debit';
      amountArg: number;
      txAmount: number;
      balanceAfter: number;
      invoke: (refId: string, session?: mongoose.ClientSession) => ReturnType<typeof addCreditInternal>;
    }> = [
      {
        label: 'credit',
        amountArg: 150,
        txAmount: 150,
        balanceAfter: 650,
        invoke: (refId, session) =>
          addCreditInternal(userId, 150, 'Replay balance credit check', refId, TransactionStatus.COMPLETED, session),
      },
      {
        label: 'debit',
        amountArg: -120,
        txAmount: 120,
        balanceAfter: 380,
        invoke: (refId, session) =>
          deductCreditInternal(userId, 120, 'Replay balance debit check', refId, session),
      },
    ];

    try {
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        configurable: true,
        value: () => ({
          topology: {
            description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
          },
        }),
      });
      resetTransactionTopologyCache();

      for (const op of ops) {
        for (const c of cases) {
          const refId = `B5-${op.label.toUpperCase()}-${c.label.replace(/[^A-Z0-9]+/gi, '_')}`;
          const existingTx = {
            _id: new Types.ObjectId(),
            userId: new Types.ObjectId(userId),
            type: op.label,
            amount: op.txAmount,
            description: 'Existing completed tx',
            referenceId: refId,
            balanceAfter: op.balanceAfter,
            status: TransactionStatus.COMPLETED,
          };
          const ledgerDocs = [existingTx];

          let persistedDelta = 0;
          let pendingDelta = 0;
          let userUpdateCalls = 0;
          let txCreateCalls = 0;
          let findOneCalls = 0;
          let abortCalls = 0;

          const mockSession = {
            inTransaction: () => true,
            startTransaction: () => undefined,
            commitTransaction: async () => {
              persistedDelta += pendingDelta;
              pendingDelta = 0;
            },
            abortTransaction: async () => {
              abortCalls++;
              pendingDelta = 0;
            },
            endSession: async () => undefined,
          } as unknown as mongoose.ClientSession;

          mongoose.startSession = (async () => mockSession) as unknown as typeof mongoose.startSession;

          User.findById = (() => ({
            select: () => ({
              session: () => ({
                lean: async () => c.userDoc,
              }),
            }),
          })) as unknown as typeof User.findById;

          User.findOneAndUpdate = (async () => {
            userUpdateCalls++;
            pendingDelta += op.amountArg;
            return { _id: userId, walletBalance: 500 };
          }) as unknown as typeof User.findOneAndUpdate;

          // --- Path 1: Initial / pre-check replay ---
          WalletTransaction.findOne = (() => ({
            session: async () => ledgerDocs[0],
            lean: async () => ledgerDocs[0],
          })) as unknown as typeof WalletTransaction.findOne;

          WalletTransaction.create = (async () => {
            txCreateCalls++;
            throw new Error('WalletTransaction.create must not run on pre-check replay');
          }) as unknown as typeof WalletTransaction.create;

          const preRes = await op.invoke(refId, mockSession);
          assert.equal(userUpdateCalls, 0, `${op.label}/${c.label} pre-check must not mutate balance`);
          assert.equal(txCreateCalls, 0, `${op.label}/${c.label} pre-check must not create duplicate ledger row`);
          assert.equal(ledgerDocs.length, 1);

          if (c.expectedSuccess) {
            assert.equal(preRes.success, true, `${op.label}/${c.label} pre-check should succeed`);
            assert.equal(preRes.data?.balance, c.expectedBalance);
          } else {
            assert.equal(preRes.success, false, `${op.label}/${c.label} pre-check must fail closed`);
            assert.match(preRes.error || '', c.expectedError!);
          }

          // --- Path 2: Post-abort E11000 recovery replay ---
          persistedDelta = 0;
          pendingDelta = 0;
          userUpdateCalls = 0;
          txCreateCalls = 0;
          findOneCalls = 0;
          abortCalls = 0;

          WalletTransaction.findOne = (() => {
            findOneCalls++;
            const found = findOneCalls === 1 ? null : ledgerDocs[0];
            return {
              session: async () => found,
              lean: async () => found,
            };
          }) as unknown as typeof WalletTransaction.findOne;

          WalletTransaction.create = (async () => {
            txCreateCalls++;
            throw Object.assign(
              new Error(
                'E11000 duplicate key error collection: db.wallet_transactions index: userId_1_referenceId_1_type_1'
              ),
              {
                code: 11000,
                keyPattern: { userId: 1, referenceId: 1, type: 1 },
                keyValue: { userId: new Types.ObjectId(userId), referenceId: refId, type: op.label },
              }
            );
          }) as unknown as typeof WalletTransaction.create;

          const recRes = await op.invoke(refId, undefined);
          assert.equal(findOneCalls, 2, `${op.label}/${c.label} must run pre-check and post-abort recovery lookup`);
          assert.equal(abortCalls, 1, `${op.label}/${c.label} must abort tx before E11000 recovery`);
          assert.equal(persistedDelta, 0, `${op.label}/${c.label} recovery must leave persisted balance unmutated`);
          assert.equal(txCreateCalls, 1, `${op.label}/${c.label} must not create duplicate ledger row`);
          assert.equal(ledgerDocs.length, 1);

          if (c.expectedSuccess) {
            assert.equal(recRes.success, true, `${op.label}/${c.label} E11000 recovery should succeed`);
            assert.equal(recRes.data?.balance, c.expectedBalance);
          } else {
            assert.equal(recRes.success, false, `${op.label}/${c.label} E11000 recovery must fail closed`);
            assert.match(recRes.error || '', c.expectedError!);
          }
        }
      }
    } finally {
      resetTransactionTopologyCache();
      mongoose.startSession = origStartSession;
      WalletTransaction.findOne = origTxFindOne;
      WalletTransaction.create = origTxCreate;
      User.findById = origUserFindById;
      User.findOneAndUpdate = origUserFindOneAndUpdate;
      if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
      if (origClientDesc) Object.defineProperty(mongoose.connection, 'getClient', origClientDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
    }
  });

  // -------------------------------------------------------------------------
  // WORKSTREAM C & D: Delivery Assignment Lifecycle & Q5/Q12/Q13/Q14 COD Rules
  // -------------------------------------------------------------------------
  console.log('\n[Workstream C & D — Delivery Lifecycle & COD Completion]');

  await test('C1: DeliveryAssignment schema has lifecycle fields & orderId_active_unique partial index', () => {
    const indexes = DeliveryAssignment.schema.indexes();
    const activeUnique = indexes.find(([, opts]) => opts.name === 'orderId_active_unique');
    assert.ok(activeUnique, 'orderId_active_unique index missing');
    assert.equal(activeUnique[0].orderId, 1);
    assert.equal(activeUnique[1].unique, true);
    assert.deepEqual(activeUnique[1].partialFilterExpression, { isActive: true });

    const paths = DeliveryAssignment.schema.paths;
    for (const field of [
      'isActive',
      'previousOrderStatus',
      'previousCourier',
      'endedAt',
      'endedBy',
      'endReason',
      'codCollectionStatus',
    ]) {
      assert.ok(paths[field], `DeliveryAssignment schema missing field "${field}"`);
    }
    assert.equal(DeliveryAssignmentEndReason.ORDER_CANCELLED, 'order_cancelled');
    assert.equal(DeliveryAssignmentEndReason.ORDER_RETURNED, 'order_returned');
  });

  await test('C2: Q16c snapshot restore unsets tracking ONLY for /^OX-RIDER-/ and falls back to PROCESSING/TCS', () => {
    const r1 = buildOrderSnapshotRestoreUpdate(
      { trackingNumber: 'OX-RIDER-1234-5678' },
      { previousOrderStatus: OrderStatus.CONFIRMED, previousCourier: 'Leopards' },
      { actorId: 'admin-1', riderStatus: 'pending' }
    );
    assert.equal(r1.$set.status, OrderStatus.CONFIRMED);
    assert.equal(r1.$set.courier, 'Leopards');
    assert.deepEqual(r1.$unset, { trackingNumber: '' });

    const r2 = buildOrderSnapshotRestoreUpdate(
      { trackingNumber: 'TCS-99887766' },
      { previousOrderStatus: undefined, previousCourier: undefined },
      { riderStatus: 'failed' }
    );
    assert.equal(r2.$set.status, OrderStatus.PROCESSING);
    assert.equal(r2.$set.courier, 'TCS');
    assert.equal(r2.$unset, undefined, 'External courier tracking number MUST be preserved');
  });

  await test('C3: Q3 reassignment allowed ONLY when active and ASSIGNED; closed assignments do not block dispatch queue', () => {
    assert.equal(canReassignAssignment({ isActive: true, status: DeliveryAssignmentStatus.ASSIGNED }), true);
    assert.equal(canReassignAssignment({ isActive: true, status: DeliveryAssignmentStatus.PICKED }), false);
    assert.equal(
      canReassignAssignment({ isActive: true, status: DeliveryAssignmentStatus.OUT_FOR_DELIVERY }),
      false
    );
    assert.equal(canReassignAssignment({ isActive: false, status: DeliveryAssignmentStatus.ASSIGNED }), false);

    assert.equal(canUnassignAssignment({ isActive: true, status: DeliveryAssignmentStatus.PICKED }), true);
    assert.equal(canUnassignAssignment({ isActive: true, status: DeliveryAssignmentStatus.DELIVERED }), false);
    assert.equal(canUnassignAssignment({ isActive: false, status: DeliveryAssignmentStatus.ASSIGNED }), false);

    const oid = new Types.ObjectId().toHexString();
    assert.equal(
      isOrderBlockedFromDispatchQueue(
        [{ orderId: oid, isActive: false, status: DeliveryAssignmentStatus.ASSIGNED }],
        oid
      ),
      false
    );
    assert.equal(
      isOrderBlockedFromDispatchQueue(
        [{ orderId: oid, isActive: true, status: DeliveryAssignmentStatus.PICKED }],
        oid
      ),
      true
    );
  });

  await test('D1: Q5/Q12/Q13 COD evaluation handles COD, prepaid, zero-total, and rejects invalid negative COD', () => {
    const cod = evaluateDeliveryCompletionCod({
      assignmentCodAmount: 4500,
      orderPaymentStatus: PaymentStatus.PENDING,
      orderTotalAmount: 4500,
    });
    assert.equal(cod.effectiveCodAmount, 4500);
    assert.equal(cod.didCollectCod, true);
    assert.equal(cod.codCollectionStatus, CodCollectionStatus.COLLECTED);
    assert.equal(cod.shouldMarkOrderPaid, true);

    const prepaid = evaluateDeliveryCompletionCod({
      assignmentCodAmount: 4500,
      orderPaymentStatus: PaymentStatus.PAID,
      orderTotalAmount: 4500,
    });
    assert.equal(prepaid.effectiveCodAmount, 0);
    assert.equal(prepaid.didCollectCod, false);
    assert.equal(prepaid.codCollectionStatus, CodCollectionStatus.NOT_APPLICABLE);

    const zero = evaluateDeliveryCompletionCod({
      assignmentCodAmount: 0,
      orderPaymentStatus: PaymentStatus.PENDING,
      orderTotalAmount: 0,
    });
    assert.equal(zero.effectiveCodAmount, 0);
    assert.equal(zero.didCollectCod, false);
    assert.equal(zero.codCollectionStatus, CodCollectionStatus.NOT_APPLICABLE);
    assert.equal(zero.shouldMarkOrderPaid, true);

    assert.throws(
      () =>
        evaluateDeliveryCompletionCod({
          assignmentCodAmount: -10,
          orderPaymentStatus: PaymentStatus.PENDING,
          orderTotalAmount: 500,
        }),
      /Invalid COD amount/i
    );
  });

  await test('D2: Q18 read-only reconciliation report performs only read queries (no writes)', async () => {
    const origCount = Order.countDocuments;
    const origAgg = Order.aggregate;
    const origFind = Order.find;
    let countCall = 0;

    Order.countDocuments = (async () => {
      countCall++;
      return countCall === 1 ? 3 : 1;
    }) as unknown as typeof Order.countDocuments;
    Order.aggregate = (async () => [{ _id: null, total: 14200 }]) as unknown as typeof Order.aggregate;
    Order.find = (() => ({
      select: () => ({
        sort: () => ({
          limit: () => ({
            lean: async () => [
              {
                _id: new Types.ObjectId(),
                orderNumber: 'OX-2026-1001',
                paymentMethod: 'COD',
                paymentStatus: 'Pending',
                totalAmount: 5000,
                deliveredAt: new Date('2026-12-01T10:00:00Z'),
              },
            ],
          }),
        }),
      }),
    })) as unknown as typeof Order.find;

    try {
      const report = await generateQ18ReconciliationReport();
      assert.equal(report.readOnly, true);
      assert.equal(report.deliveredCodUnpaidCount, 3);
      assert.equal(report.deliveredCodUnpaidTotalPkr, 14200);
      assert.equal(report.deliveredZeroTotalUnpaidCount, 1);
      assert.equal(report.sampleDeliveredCodUnpaid[0].orderNumber, 'OX-2026-1001');
    } finally {
      Order.countDocuments = origCount;
      Order.aggregate = origAgg;
      Order.find = origFind;
    }
  });

  // -------------------------------------------------------------------------
  // WORKSTREAM E: Checkout OTP Removal & Idempotency Intent Matching
  // -------------------------------------------------------------------------
  console.log('\n[Workstream E — Checkout & Idempotency]');

  await test('E1: Checkout validator rejects empty/short idempotencyKey and enforces COD-only', () => {
    const badKey = checkoutOrderSchema.safeParse({
      shippingAddress: {
        fullName: 'Ali Khan',
        phone: '+923001234567',
        address: 'Main Bazaar',
        city: 'Bajaur',
      },
      paymentMethod: PaymentMethod.COD,
      idempotencyKey: '   ',
    });
    assert.equal(badKey.success, false);

    const nonCod = checkoutOrderSchema.safeParse({
      shippingAddress: {
        fullName: 'Ali Khan',
        phone: '+923001234567',
        address: 'Main Bazaar',
        city: 'Bajaur',
      },
      paymentMethod: 'CARD',
    });
    assert.equal(nonCod.success, false);
  });

  await test('E2: Idempotency request-intent matches identical payload and rejects different cart/city/phone/coupon', () => {
    const existing = {
      paymentMethod: PaymentMethod.COD,
      couponCode: 'EID10',
      shippingAddress: { phone: '+923001234567', city: 'Lahore' },
      orderItems: [{ productId: 'prod-1', size: '42', color: 'Black', sku: 'OX-42-BLK', quantity: 2 }],
    };

    const same = matchesIdempotencyRequestIntent(existing, {
      paymentMethod: PaymentMethod.COD,
      couponCode: 'eid10',
      shippingPhone: '+923001234567',
      shippingCity: 'lahore',
      items: [{ productId: 'prod-1', size: '42', color: 'black', sku: 'ox-42-blk', quantity: 2 }],
    });
    assert.equal(same, true);

    const diffQty = matchesIdempotencyRequestIntent(existing, {
      paymentMethod: PaymentMethod.COD,
      couponCode: 'EID10',
      shippingPhone: '+923001234567',
      shippingCity: 'Lahore',
      items: [{ productId: 'prod-1', size: '42', color: 'Black', sku: 'OX-42-BLK', quantity: 3 }],
    });
    assert.equal(diffQty, false);

    const diffCity = matchesIdempotencyRequestIntent(existing, {
      paymentMethod: PaymentMethod.COD,
      couponCode: 'EID10',
      shippingPhone: '+923001234567',
      shippingCity: 'Karachi',
      items: [{ productId: 'prod-1', size: '42', color: 'Black', sku: 'OX-42-BLK', quantity: 2 }],
    });
    assert.equal(diffCity, false);

    const diffCoupon = matchesIdempotencyRequestIntent(existing, {
      paymentMethod: PaymentMethod.COD,
      couponCode: null,
      shippingPhone: '+923001234567',
      shippingCity: 'Lahore',
      items: [{ productId: 'prod-1', size: '42', color: 'Black', sku: 'OX-42-BLK', quantity: 2 }],
    });
    assert.equal(diffCoupon, false);
  });

  // -------------------------------------------------------------------------
  // WORKSTREAM F: Task 1 Gap Fixes (Offline MockDb & Mocked MongoDB TX)
  // -------------------------------------------------------------------------
  console.log('\n[Workstream F — Task 1 Gap Fixes]');

  await test('F1: isCityCompatible & canAssignOrderStatus enforce exact fleet rules', () => {
    assert.equal(isCityCompatible('Bajaur', '  bajaur '), true);
    assert.equal(isCityCompatible('Lahore', 'Karachi'), false);
    assert.equal(isCityCompatible('', 'Bajaur'), false);
    assert.equal(isCityCompatible('Bajaur', null), false);
    assert.equal(isCityCompatible(undefined, undefined), false);

    assert.equal(canAssignOrderStatus(OrderStatus.PENDING), true);
    assert.equal(canAssignOrderStatus(OrderStatus.CONFIRMED), true);
    assert.equal(canAssignOrderStatus(OrderStatus.PROCESSING), true);
    assert.equal(canAssignOrderStatus(OrderStatus.SHIPPED), true);
    assert.equal(canAssignOrderStatus(OrderStatus.OUT_FOR_DELIVERY), true);
    assert.equal(canAssignOrderStatus(OrderStatus.DELIVERED), false);
    assert.equal(canAssignOrderStatus(OrderStatus.CANCELLED), false);
    assert.equal(canAssignOrderStatus(OrderStatus.RETURNED), false);
  });

  await test('F2: evaluateDeliveryCompletionCod fails closed on unpaid positive-total order with zero COD', () => {
    assert.throws(
      () =>
        evaluateDeliveryCompletionCod({
          assignmentCodAmount: 0,
          orderPaymentStatus: PaymentStatus.PENDING,
          orderTotalAmount: 3500,
        }),
      /COD amount mismatch/i
    );
  });

  // Patch next-auth / next/headers / next/cache cleanly for server-action offline tests
  const savedAllowMockAuth = process.env.ALLOW_OFFLINE_MOCK_AUTH;
  const savedMongoUri = process.env.MONGODB_URI;
  const savedNodeEnv = process.env.NODE_ENV;
  process.env.ALLOW_OFFLINE_MOCK_AUTH = 'true';
  delete process.env.MONGODB_URI;
  (process.env as Record<string, string | undefined>).NODE_ENV = 'test';

  let mockNextAuthSession: {
    user: { id: string; role: string; name: string; email: string; isEmailVerified: boolean };
  } | null = {
    user: {
      id: 'super_admin_id',
      role: UserRole.SUPER_ADMIN,
      name: 'Super Admin',
      email: 'admin@oxshoes.test',
      isEmailVerified: true,
    },
  };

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
      return { ...actual, getServerSession: async () => mockNextAuthSession };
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
    return origLoad.call(this, request, parent, isMain);
  };

  try {
    const deliveryActions = await import('../actions/delivery.actions');
    const orderActions = await import('../actions/order.actions');

    const bajaurRider = MockDb.createDeliveryPartner({
      name: 'Bajaur Test Rider',
      phone: `0300${String(Date.now()).slice(-7)}`,
      city: 'Bajaur',
      area: 'Khar',
      status: DeliveryPartnerStatus.ACTIVE,
    });
    const lahoreRider = MockDb.createDeliveryPartner({
      name: 'Lahore Test Rider',
      phone: `0301${String(Date.now()).slice(-7)}`,
      city: 'Lahore',
      area: 'Gulberg',
      status: DeliveryPartnerStatus.ACTIVE,
    });

    const baseOrder = MockDb.createOrder({
      orderNumber: `OX-TEST-F-${Date.now()}`,
      orderItems: [],
      shippingAddress: {
        fullName: 'Test Buyer',
        phone: '+923001234567',
        street: 'Main Bazaar',
        city: 'Bajaur',
        postalCode: '18500',
        country: 'Pakistan',
      },
      paymentMethod: PaymentMethod.COD,
      paymentStatus: PaymentStatus.PENDING,
      status: OrderStatus.PROCESSING,
      itemsPrice: 2500,
      shippingPrice: 0,
      discountAmount: 0,
      totalAmount: 2500,
      version: 0,
    });

    await test('F3: assignOrderToPartner rejects city mismatch and terminal order statuses (MockDb)', async () => {
      const mismatchRes = await deliveryActions.assignOrderToPartner({
        orderId: baseOrder._id.toString(),
        partnerId: lahoreRider._id.toString(),
        expectedVersion: baseOrder.version ?? 0,
      });
      assert.equal(mismatchRes.success, false);
      if (!mismatchRes.success) {
        assert.match(mismatchRes.error, /City mismatch/i);
      }

      const deliveredOrder = MockDb.createOrder({
        orderNumber: `OX-TEST-DEL-${Date.now()}`,
        orderItems: [],
        shippingAddress: {
          fullName: 'Delivered Buyer',
          phone: '+923001234568',
          street: 'Khar Road',
          city: 'Bajaur',
          postalCode: '18500',
          country: 'Pakistan',
        },
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        status: OrderStatus.DELIVERED,
        itemsPrice: 2000,
        shippingPrice: 0,
        discountAmount: 0,
        totalAmount: 2000,
        version: 0,
      });

      const terminalRes = await deliveryActions.assignOrderToPartner({
        orderId: deliveredOrder._id.toString(),
        partnerId: bajaurRider._id.toString(),
        expectedVersion: deliveredOrder.version ?? 0,
      });
      assert.equal(terminalRes.success, false);
      if (!terminalRes.success) {
        assert.match(terminalRes.error, /delivered, cancelled, or returned/i);
      }
    });

    await test('F4: reassignOrder rejects city mismatch (MockDb)', async () => {
      const assignOk = await deliveryActions.assignOrderToPartner({
        orderId: baseOrder._id.toString(),
        partnerId: bajaurRider._id.toString(),
        expectedVersion: 0,
      });
      assert.equal(assignOk.success, true);
      if (!assignOk.success) return;

      const updatedOrder = MockDb.getOrderById(baseOrder._id.toString());
      const reassignRes = await deliveryActions.reassignOrder(
        assignOk.data._id.toString(),
        lahoreRider._id.toString(),
        updatedOrder?.version ?? 1
      );
      assert.equal(reassignRes.success, false);
      if (!reassignRes.success) {
        assert.match(reassignRes.error, /City mismatch/i);
      }
    });

    await test('F5: updateOrderStatus blocks CANCELLED and RETURNED on already-DELIVERED orders (MockDb)', async () => {
      const deliveredOrder = MockDb.createOrder({
        orderNumber: `OX-TEST-NODEL-${Date.now()}`,
        orderItems: [],
        shippingAddress: {
          fullName: 'Final Buyer',
          phone: '+923001234569',
          street: 'Khar',
          city: 'Bajaur',
          postalCode: '18500',
          country: 'Pakistan',
        },
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        status: OrderStatus.DELIVERED,
        itemsPrice: 3000,
        shippingPrice: 0,
        discountAmount: 0,
        totalAmount: 3000,
      });

      const cancelRes = await orderActions.updateOrderStatus(deliveredOrder._id.toString(), {
        status: OrderStatus.CANCELLED,
      });
      assert.equal(cancelRes.success, false);
      if (!cancelRes.success) {
        assert.match(cancelRes.error, /Delivered orders cannot be cancelled or returned/i);
      }

      const returnRes = await orderActions.updateOrderStatus(deliveredOrder._id.toString(), {
        status: OrderStatus.RETURNED,
      });
      assert.equal(returnRes.success, false);
      if (!returnRes.success) {
        assert.match(returnRes.error, /Delivered orders cannot be cancelled or returned/i);
      }

      assert.equal(MockDb.getOrderById(deliveredOrder._id.toString())?.status, OrderStatus.DELIVERED);
    });

    await test('F6: updateRiderAssignmentStatus blocks unpaid positive-total zero-COD delivery (MockDb)', async () => {
      const mismatchOrder = MockDb.createOrder({
        orderNumber: `OX-TEST-ZERO-${Date.now()}`,
        orderItems: [],
        shippingAddress: {
          fullName: 'Mismatch Buyer',
          phone: '+923001234570',
          street: 'Khar',
          city: 'Bajaur',
          postalCode: '18500',
          country: 'Pakistan',
        },
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PENDING,
        status: OrderStatus.SHIPPED,
        itemsPrice: 4000,
        shippingPrice: 0,
        discountAmount: 0,
        totalAmount: 4000,
      });
      const zeroCodAssignment = MockDb.createDeliveryAssignment({
        orderId: mismatchOrder._id.toString(),
        orderNumber: mismatchOrder.orderNumber,
        partnerId: bajaurRider._id.toString(),
        partnerName: bajaurRider.name,
        partnerPhone: bajaurRider.phone,
        status: DeliveryAssignmentStatus.OUT_FOR_DELIVERY,
        isActive: true,
        codAmount: 0,
        codCollected: false,
        codCollectionStatus: CodCollectionStatus.NOT_APPLICABLE,
        deliveryAddress: 'Khar, Bajaur',
        city: 'Bajaur',
        customerName: 'Mismatch Buyer',
        customerPhone: '+923001234570',
        assignedAt: new Date().toISOString(),
        assignedByAdmin: 'Super Admin',
      });

      const deliverRes = await deliveryActions.updateRiderAssignmentStatus({
        assignmentId: zeroCodAssignment._id.toString(),
        partnerId: bajaurRider._id.toString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });
      assert.equal(deliverRes.success, false);
      if (!deliverRes.success) {
        assert.match(deliverRes.error, /COD amount mismatch/i);
      }

      const persistedOrder = MockDb.getOrderById(mismatchOrder._id.toString());
      assert.equal(persistedOrder?.status, OrderStatus.SHIPPED);
      assert.equal(persistedOrder?.paymentStatus, PaymentStatus.PENDING);
    });

    await test('F7: updateOrderStatus blocks CANCELLED on DELIVERED order inside mocked MongoDB TX without closing assignments', async () => {
      const orderId = new Types.ObjectId();
      const adminId = new Types.ObjectId().toHexString();
      const origSession = mockNextAuthSession;
      mockNextAuthSession = {
        user: { id: adminId, role: UserRole.SUPER_ADMIN, name: 'SA', email: 'sa@ox.test', isEmailVerified: true },
      };

      const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      const origStartSession = mongoose.startSession;
      const origGetClient = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
      const origUserFindById = User.findById;
      const origOrderFindById = Order.findById;
      const origOrderFindOneAndUpdate = Order.findOneAndUpdate;
      const origAssignmentUpdateMany = DeliveryAssignment.updateMany;
      const origReferralFindOne = Referral.findOne;

      let assignmentClosed = false;
      let orderMutated = false;

      resetTransactionTopologyCache();
      process.env.MONGODB_URI = 'mongodb://offline-mock.invalid/test';
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        value: () => ({
          topology: {
            description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
          },
        }),
        configurable: true,
      });
      mongoose.startSession = (async () => {
        let active = false;
        return {
          inTransaction: () => active,
          startTransaction: () => {
            active = true;
          },
          commitTransaction: async () => {
            active = false;
          },
          abortTransaction: async () => {
            active = false;
          },
          endSession: async () => undefined,
        };
      }) as unknown as typeof mongoose.startSession;

      User.findById = (() => ({
        select: () => ({
          lean: async () => ({
            _id: new Types.ObjectId(adminId),
            role: UserRole.SUPER_ADMIN,
            isDeleted: false,
            isActive: true,
          }),
        }),
      })) as unknown as typeof User.findById;

      Order.findById = (() => ({
        session: () => ({
          lean: async () => ({
            _id: orderId,
            status: OrderStatus.DELIVERED,
            isRestocked: false,
            orderItems: [],
          }),
        }),
      })) as unknown as typeof Order.findById;

      Order.findOneAndUpdate = (() => {
        orderMutated = true;
        return { lean: async () => null };
      }) as unknown as typeof Order.findOneAndUpdate;

      DeliveryAssignment.updateMany = (async () => {
        assignmentClosed = true;
        return { modifiedCount: 1 };
      }) as unknown as typeof DeliveryAssignment.updateMany;

      Referral.findOne = (() => ({
        session: () => ({ lean: async () => null }),
      })) as unknown as typeof Referral.findOne;

      try {
        const res = await orderActions.updateOrderStatus(orderId.toHexString(), {
          status: OrderStatus.CANCELLED,
        });
        assert.equal(res.success, false);
        if (!res.success) {
          assert.match(res.error, /Delivered orders cannot be cancelled or returned/i);
        }
        assert.equal(orderMutated, false);
        assert.equal(assignmentClosed, false);
      } finally {
        mockNextAuthSession = origSession;
        delete process.env.MONGODB_URI;
        User.findById = origUserFindById;
        Order.findById = origOrderFindById;
        Order.findOneAndUpdate = origOrderFindOneAndUpdate;
        DeliveryAssignment.updateMany = origAssignmentUpdateMany;
        Referral.findOne = origReferralFindOne;
        mongoose.startSession = origStartSession;
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
        if (origGetClient) Object.defineProperty(mongoose.connection, 'getClient', origGetClient);
        else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
        resetTransactionTopologyCache();
      }
    });

    await test('F8: updateRiderAssignmentStatus OUT_FOR_DELIVERY uses mandatory TX, atomic CAS, Order version bump, and rolls back on invalid Order (mocked MongoDB)', async () => {
      const assignmentId = new Types.ObjectId();
      const orderId = new Types.ObjectId();
      const partnerId = new Types.ObjectId();
      const adminId = new Types.ObjectId().toHexString();
      const origSession = mockNextAuthSession;
      mockNextAuthSession = {
        user: { id: adminId, role: UserRole.SUPER_ADMIN, name: 'SA', email: 'sa@ox.test', isEmailVerified: true },
      };

      const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      const origGetClient = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
      const origStartSession = mongoose.startSession;
      const origUserFindById = User.findById;
      const origAssignmentFindById = DeliveryAssignment.findById;
      const origAssignmentFindOneAndUpdate = DeliveryAssignment.findOneAndUpdate;
      const origOrderFindOneAndUpdate = Order.findOneAndUpdate;
      const origLogCreate = DeliveryLog.create;

      let committedCount = 0;
      let abortedCount = 0;
      let orderUpdateFilter: Record<string, unknown> | null = null;
      let orderUpdateDoc: Record<string, unknown> | null = null;
      let logPassedSession = false;
      let allowOrderUpdate = true;

      resetTransactionTopologyCache();
      process.env.MONGODB_URI = 'mongodb://offline-mock.invalid/test';
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        value: () => ({
          topology: {
            description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
          },
        }),
        configurable: true,
      });
      mongoose.startSession = (async () => {
        let active = false;
        return {
          inTransaction: () => active,
          startTransaction: () => {
            active = true;
          },
          commitTransaction: async () => {
            active = false;
            committedCount++;
          },
          abortTransaction: async () => {
            active = false;
            abortedCount++;
          },
          endSession: async () => undefined,
        };
      }) as unknown as typeof mongoose.startSession;

      User.findById = (() => ({
        select: () => ({
          lean: async () => ({
            _id: new Types.ObjectId(adminId),
            role: UserRole.SUPER_ADMIN,
            isDeleted: false,
            isActive: true,
          }),
        }),
      })) as unknown as typeof User.findById;

      DeliveryAssignment.findById = (async () => ({
        _id: assignmentId,
        orderId,
        partnerId,
        status: DeliveryAssignmentStatus.PICKED,
        isActive: true,
      })) as unknown as typeof DeliveryAssignment.findById;

      DeliveryAssignment.findOneAndUpdate = (async (
        filter: Record<string, unknown>,
        _update: Record<string, unknown>,
        opts?: { session?: unknown }
      ) => {
        assert.ok(opts?.session, 'DeliveryAssignment.findOneAndUpdate must receive session');
        assert.deepEqual(filter.isActive, { $ne: false });
        return {
          _id: assignmentId,
          orderId,
          partnerId,
          status: DeliveryAssignmentStatus.OUT_FOR_DELIVERY,
          isActive: true,
          toObject: () => ({
            _id: assignmentId,
            orderId,
            partnerId,
            status: DeliveryAssignmentStatus.OUT_FOR_DELIVERY,
            isActive: true,
          }),
        };
      }) as unknown as typeof DeliveryAssignment.findOneAndUpdate;

      Order.findOneAndUpdate = (async (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        opts?: { session?: unknown }
      ) => {
        assert.ok(opts?.session, 'Order.findOneAndUpdate must receive session');
        orderUpdateFilter = filter;
        orderUpdateDoc = update;
        return allowOrderUpdate ? { _id: orderId, status: OrderStatus.OUT_FOR_DELIVERY } : null;
      }) as unknown as typeof Order.findOneAndUpdate;

      DeliveryLog.create = (async (_docs: unknown[], opts?: { session?: unknown }) => {
        logPassedSession = Boolean(opts?.session);
        return [{ _id: new Types.ObjectId() }];
      }) as unknown as typeof DeliveryLog.create;

      try {
        // Success path
        const okRes = await deliveryActions.updateRiderAssignmentStatus({
          assignmentId: assignmentId.toHexString(),
          partnerId: partnerId.toHexString(),
          status: DeliveryAssignmentStatus.OUT_FOR_DELIVERY,
        });
        assert.equal(okRes.success, true);
        assert.equal(committedCount, 1);
        assert.equal(abortedCount, 0);
        assert.equal(logPassedSession, true);
        assert.ok(orderUpdateFilter && 'status' in orderUpdateFilter);
        assert.ok(orderUpdateDoc !== null);
        assert.deepEqual(
          (orderUpdateDoc as unknown as { $inc?: unknown }).$inc,
          { version: 1 }
        );

        // Rollback path when Order status guard fails concurrently
        allowOrderUpdate = false;
        const failRes = await deliveryActions.updateRiderAssignmentStatus({
          assignmentId: assignmentId.toHexString(),
          partnerId: partnerId.toHexString(),
          status: DeliveryAssignmentStatus.OUT_FOR_DELIVERY,
        });
        assert.equal(failRes.success, false);
        assert.equal(abortedCount, 1);
      } finally {
        mockNextAuthSession = origSession;
        delete process.env.MONGODB_URI;
        User.findById = origUserFindById;
        DeliveryAssignment.findById = origAssignmentFindById;
        DeliveryAssignment.findOneAndUpdate = origAssignmentFindOneAndUpdate;
        Order.findOneAndUpdate = origOrderFindOneAndUpdate;
        DeliveryLog.create = origLogCreate;
        mongoose.startSession = origStartSession;
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
        if (origGetClient) Object.defineProperty(mongoose.connection, 'getClient', origGetClient);
        else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
        resetTransactionTopologyCache();
      }
    });

    // -----------------------------------------------------------------------
    // WORKSTREAM G: Post-Commit Review Fixes (COD/Delivery Bypass & Coupon Concurrency)
    // -----------------------------------------------------------------------
    console.log('\n[Workstream G — COD/Delivery Bypass & Coupon Per-User Concurrency]');

    await test('G1: updateOrderStatus blocks DELIVERED, PAID, DELIVERED->PROCESSING, and PAID->PENDING/FAILED across roles while allowing PROCESSING/SHIPPED (MockDb)', async () => {
      const ordersUserId = new Types.ObjectId().toHexString();
      const pendingCodOrder = MockDb.createOrder({
        orderNumber: `OX-TEST-G1A-${Date.now()}`,
        orderItems: [],
        shippingAddress: {
          fullName: 'G1 Buyer',
          phone: '+923001234580',
          street: 'Khar',
          city: 'Bajaur',
          postalCode: '18500',
          country: 'Pakistan',
        },
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PENDING,
        status: OrderStatus.CONFIRMED,
        itemsPrice: 3500,
        shippingPrice: 0,
        discountAmount: 0,
        totalAmount: 3500,
      });
      const paidDeliveredOrder = MockDb.createOrder({
        orderNumber: `OX-TEST-G1B-${Date.now()}`,
        orderItems: [],
        shippingAddress: {
          fullName: 'G1 Paid Buyer',
          phone: '+923001234581',
          street: 'Khar',
          city: 'Bajaur',
          postalCode: '18500',
          country: 'Pakistan',
        },
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        status: OrderStatus.DELIVERED,
        itemsPrice: 3500,
        shippingPrice: 0,
        discountAmount: 0,
        totalAmount: 3500,
      });
      const prepaidPendingShipOrder = MockDb.createOrder({
        orderNumber: `OX-TEST-G1C-${Date.now()}`,
        orderItems: [],
        shippingAddress: {
          fullName: 'G1 Prepaid Buyer',
          phone: '+923001234582',
          street: 'Khar',
          city: 'Bajaur',
          postalCode: '18500',
          country: 'Pakistan',
        },
        paymentMethod: PaymentMethod.COD,
        paymentStatus: PaymentStatus.PAID,
        status: OrderStatus.CONFIRMED,
        itemsPrice: 3500,
        shippingPrice: 0,
        discountAmount: 0,
        totalAmount: 3500,
      });

      const origSession = mockNextAuthSession;
      const origGetUserById = MockDb.getUserById;
      try {
        const callerRoles: Array<{
          id: string;
          role: UserRole;
          department?: Department;
          permissions?: string[];
        }> = [
          {
            id: `${ordersUserId}-mgr`,
            role: UserRole.MANAGER,
            department: Department.ORDERS,
            permissions: ['orders:update_status'],
          },
          { id: `${ordersUserId}-admin`, role: UserRole.ADMIN },
          { id: `${ordersUserId}-sa`, role: UserRole.SUPER_ADMIN },
        ];

        MockDb.getUserById = ((id: string) => {
          const found = callerRoles.find((c) => c.id === id);
          if (!found) return origGetUserById(id);
          return {
            _id: found.id,
            name: found.role,
            email: `${found.role}@ox.test`,
            role: found.role,
            department: found.department,
            permissions: found.permissions ?? [],
            isActive: true,
            isDeleted: false,
          };
        }) as unknown as typeof MockDb.getUserById;

        for (const caller of callerRoles) {
          mockNextAuthSession = {
            user: {
              id: caller.id,
              role: caller.role,
              name: caller.role,
              email: `${caller.role}@ox.test`,
              isEmailVerified: true,
            },
          };

          const delRes = await orderActions.updateOrderStatus(pendingCodOrder._id.toString(), {
            status: OrderStatus.DELIVERED,
          });
          assert.equal(delRes.success, false, `${caller.role} must not mark DELIVERED directly`);
          if (!delRes.success) {
            assert.match(delRes.error, /cannot be marked as DELIVERED/i);
          }

          const paidRes = await orderActions.updateOrderStatus(pendingCodOrder._id.toString(), {
            paymentStatus: PaymentStatus.PAID,
          });
          assert.equal(paidRes.success, false, `${caller.role} must not mark COD order PAID directly`);
          if (!paidRes.success) {
            assert.match(paidRes.error, /cannot be marked as PAID/i);
          }

          const combinedRes = await orderActions.updateOrderStatus(pendingCodOrder._id.toString(), {
            status: OrderStatus.DELIVERED,
            paymentStatus: PaymentStatus.PAID,
          });
          assert.equal(combinedRes.success, false, `${caller.role} must not bypass both via combined update`);
          if (!combinedRes.success) {
            assert.match(combinedRes.error, /cannot be marked as DELIVERED/i);
          }
        }

        // Verify order stayed untouched after blocked calls
        assert.equal(MockDb.getOrderById(pendingCodOrder._id.toString())?.status, OrderStatus.CONFIRMED);
        assert.equal(MockDb.getOrderById(pendingCodOrder._id.toString())?.paymentStatus, PaymentStatus.PENDING);

        // Two-step revert bypass (DELIVERED -> PROCESSING) must be blocked
        const revertRes = await orderActions.updateOrderStatus(paidDeliveredOrder._id.toString(), {
          status: OrderStatus.PROCESSING,
        });
        assert.equal(revertRes.success, false);
        if (!revertRes.success) {
          assert.match(revertRes.error, /cannot be changed to another status/i);
        }
        assert.equal(MockDb.getOrderById(paidDeliveredOrder._id.toString())?.status, OrderStatus.DELIVERED);

        // Paid -> Pending / Failed downgrade must be blocked
        const downgradePending = await orderActions.updateOrderStatus(prepaidPendingShipOrder._id.toString(), {
          paymentStatus: PaymentStatus.PENDING,
        });
        assert.equal(downgradePending.success, false);
        if (!downgradePending.success) {
          assert.match(downgradePending.error, /cannot be reverted/i);
        }
        const downgradeFailed = await orderActions.updateOrderStatus(prepaidPendingShipOrder._id.toString(), {
          paymentStatus: PaymentStatus.FAILED,
        });
        assert.equal(downgradeFailed.success, false);
        if (!downgradeFailed.success) {
          assert.match(downgradeFailed.error, /cannot be reverted/i);
        }
        assert.equal(MockDb.getOrderById(prepaidPendingShipOrder._id.toString())?.paymentStatus, PaymentStatus.PAID);

        // Legitimate PROCESSING and SHIPPED updates still work
        const procRes = await orderActions.updateOrderStatus(pendingCodOrder._id.toString(), {
          status: OrderStatus.PROCESSING,
        });
        assert.equal(procRes.success, true);
        const shipRes = await orderActions.updateOrderStatus(pendingCodOrder._id.toString(), {
          status: OrderStatus.SHIPPED,
        });
        assert.equal(shipRes.success, true);
        assert.equal(MockDb.getOrderById(pendingCodOrder._id.toString())?.status, OrderStatus.SHIPPED);
      } finally {
        MockDb.getUserById = origGetUserById;
        mockNextAuthSession = origSession;
      }
    });

    await test('G2: updateOrderStatus enforces DELIVERED/PAID/revert/downgrade blocks inside mocked MongoDB TX', async () => {
      const orderId = new Types.ObjectId();
      const adminId = new Types.ObjectId().toHexString();
      const origSession = mockNextAuthSession;
      mockNextAuthSession = {
        user: { id: adminId, role: UserRole.SUPER_ADMIN, name: 'SA', email: 'sa@ox.test', isEmailVerified: true },
      };

      const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      const origGetClient = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
      const origStartSession = mongoose.startSession;
      const origUserFindById = User.findById;
      const origOrderFindById = Order.findById;
      const origOrderFindOneAndUpdate = Order.findOneAndUpdate;
      const origNotifCreate = Notification.create;

      let dbOrder: Record<string, unknown> = {
        _id: orderId,
        orderNumber: 'OX-2026-G201',
        status: OrderStatus.CONFIRMED,
        paymentStatus: PaymentStatus.PENDING,
        isRestocked: false,
        orderItems: [],
        version: 0,
      };
      let updateCalls = 0;

      resetTransactionTopologyCache();
      process.env.MONGODB_URI = 'mongodb://offline-mock.invalid/test';
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        value: () => ({
          topology: {
            description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
          },
        }),
        configurable: true,
      });
      mongoose.startSession = (async () => {
        let active = false;
        return {
          inTransaction: () => active,
          startTransaction: () => {
            active = true;
          },
          commitTransaction: async () => {
            active = false;
          },
          abortTransaction: async () => {
            active = false;
          },
          endSession: async () => undefined,
        };
      }) as unknown as typeof mongoose.startSession;
      User.findById = (() => ({
        select: () => ({
          lean: async () => ({
            _id: new Types.ObjectId(adminId),
            role: UserRole.SUPER_ADMIN,
            isDeleted: false,
            isActive: true,
          }),
        }),
      })) as unknown as typeof User.findById;
      Order.findById = (() => ({
        session: () => ({ lean: async () => ({ ...dbOrder }) }),
      })) as unknown as typeof Order.findById;
      Order.findOneAndUpdate = ((
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown>; $inc?: { version?: number } }
      ) => {
        updateCalls++;
        const matches =
          String(filter._id) === orderId.toHexString() &&
          (filter.status === undefined || filter.status === dbOrder.status) &&
          (filter.paymentStatus === undefined || filter.paymentStatus === dbOrder.paymentStatus) &&
          (filter.version === undefined || filter.version === dbOrder.version);
        if (!matches) {
          return { lean: async () => null };
        }
        if (update.$set) dbOrder = { ...dbOrder, ...update.$set };
        if (update.$inc?.version) {
          dbOrder = { ...dbOrder, version: Number(dbOrder.version ?? 0) + update.$inc.version };
        }
        return { lean: async () => ({ ...dbOrder }) };
      }) as unknown as typeof Order.findOneAndUpdate;
      Notification.create = (async () => ({ _id: new Types.ObjectId() })) as unknown as typeof Notification.create;

      try {
        assert.equal((await orderActions.updateOrderStatus(orderId.toHexString(), { status: OrderStatus.DELIVERED })).success, false);
        assert.equal((await orderActions.updateOrderStatus(orderId.toHexString(), { paymentStatus: PaymentStatus.PAID })).success, false);
        assert.equal(updateCalls, 0);

        const procRes = await orderActions.updateOrderStatus(orderId.toHexString(), { status: OrderStatus.PROCESSING });
        assert.equal(procRes.success, true);
        assert.equal(dbOrder.version, 1);
        const shipRes = await orderActions.updateOrderStatus(orderId.toHexString(), {
          status: OrderStatus.SHIPPED,
          paymentStatus: PaymentStatus.PENDING,
        });
        assert.equal(shipRes.success, true);
        assert.equal(dbOrder.version, 2);
        assert.equal(updateCalls, 2);

        // Delivered order cannot be reverted to PROCESSING
        dbOrder = { ...dbOrder, status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PAID };
        assert.equal((await orderActions.updateOrderStatus(orderId.toHexString(), { status: OrderStatus.PROCESSING })).success, false);
        assert.equal((await orderActions.updateOrderStatus(orderId.toHexString(), { paymentStatus: PaymentStatus.PENDING })).success, false);
        assert.equal(updateCalls, 2);
      } finally {
        mockNextAuthSession = origSession;
        delete process.env.MONGODB_URI;
        User.findById = origUserFindById;
        Order.findById = origOrderFindById;
        Order.findOneAndUpdate = origOrderFindOneAndUpdate;
        Notification.create = origNotifCreate;
        mongoose.startSession = origStartSession;
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
        if (origGetClient) Object.defineProperty(mongoose.connection, 'getClient', origGetClient);
        else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
        resetTransactionTopologyCache();
      }
    });

    await test('G3: CouponUsage schema defines optional integer usageSlot and scoped partial unique indexes', () => {
      const usageSlotPath = CouponUsage.schema.path('usageSlot');
      assert.ok(usageSlotPath, 'CouponUsage.usageSlot path missing');

      const validLegacy = new CouponUsage({
        couponId: new Types.ObjectId(),
        userId: new Types.ObjectId(),
        orderId: new Types.ObjectId(),
        discountApplied: 200,
      });
      assert.equal(validLegacy.validateSync(), undefined, 'Legacy CouponUsage without usageSlot must remain valid');

      const invalidSlot = new CouponUsage({
        couponId: new Types.ObjectId(),
        userId: new Types.ObjectId(),
        orderId: new Types.ObjectId(),
        discountApplied: 200,
        usageSlot: 1.5,
      });
      assert.ok(invalidSlot.validateSync()?.errors.usageSlot, 'Fractional usageSlot must be rejected');

      const indexes = CouponUsage.schema.indexes();
      const userSlotIdx = indexes.find(
        ([keys]) => keys.couponId === 1 && keys.userId === 1 && keys.usageSlot === 1
      );
      const emailSlotIdx = indexes.find(
        ([keys]) => keys.couponId === 1 && keys.guestEmail === 1 && keys.usageSlot === 1
      );
      const phoneSlotIdx = indexes.find(
        ([keys]) => keys.couponId === 1 && keys.guestPhone === 1 && keys.usageSlot === 1
      );

      assert.ok(userSlotIdx && userSlotIdx[1].unique === true);
      assert.deepEqual(userSlotIdx[1].partialFilterExpression, {
        userId: { $exists: true },
        usageSlot: { $type: 'number' },
      });
      assert.ok(emailSlotIdx && emailSlotIdx[1].unique === true);
      assert.deepEqual(emailSlotIdx[1].partialFilterExpression, {
        guestEmail: { $exists: true },
        usageSlot: { $type: 'number' },
      });
      assert.ok(phoneSlotIdx && phoneSlotIdx[1].unique === true);
      assert.deepEqual(phoneSlotIdx[1].partialFilterExpression, {
        guestPhone: { $exists: true },
        usageSlot: { $type: 'number' },
      });

      // Ensure NO blanket unique index restricting customers to 1 lifetime usage exists
      const lifetimeBlockIdx = indexes.find(
        ([keys, opts]) =>
          keys.couponId === 1 &&
          keys.userId === 1 &&
          !('orderId' in keys) &&
          !('usageSlot' in keys) &&
          opts.unique === true
      );
      assert.equal(lifetimeBlockIdx, undefined, 'Must not add a 1-lifetime-usage unique index');
    });

    // Shared in-memory transactional MongoDB simulator for G4–G8
    function createCouponTxHarness(config: {
      perUserLimit: number;
      usageLimit: number;
      initialStock?: number;
      initialUsages?: Array<Record<string, unknown>>;
      throwSlotDuplicateOnCreate?: boolean;
    }) {
      const couponId = new Types.ObjectId();
      const productId = new Types.ObjectId();
      let committedCoupon = {
        _id: couponId,
        code: 'CONC10',
        type: CouponType.PERCENTAGE,
        value: 10,
        minOrderAmount: 500,
        maxDiscountAmount: 1000,
        usageLimit: config.usageLimit,
        usedCount: 0,
        perUserLimit: config.perUserLimit,
        applicableCategories: [] as string[],
        applicableBrands: [] as string[],
        isFirstOrderOnly: false,
        startsAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() + 86_400_000),
        isActive: true,
      };
      let committedStock = config.initialStock ?? 20;
      const committedOrders: Array<Record<string, unknown>> = [];
      const committedUsages: Array<Record<string, unknown>> = (config.initialUsages ?? []).map((u) => ({
        couponId,
        ...u,
      }));
      let couponLockOwner: object | null = null;

      const matchesStringOrIn = (actual: unknown, cond: unknown): boolean => {
        if (typeof cond === 'string') return actual === cond;
        if (cond && typeof cond === 'object' && '$in' in cond && Array.isArray((cond as { $in: unknown[] }).$in)) {
          return (cond as { $in: unknown[] }).$in.includes(actual);
        }
        return true;
      };

      const matchesUsageFilter = (doc: Record<string, unknown>, filter: Record<string, unknown>): boolean => {
        if (filter.couponId && String(doc.couponId) !== String(filter.couponId)) return false;
        if (filter.userId && String(doc.userId ?? '') !== String(filter.userId)) return false;
        if (filter.guestEmail !== undefined && !matchesStringOrIn(doc.guestEmail, filter.guestEmail)) return false;
        if (filter.guestPhone !== undefined && !matchesStringOrIn(doc.guestPhone, filter.guestPhone)) return false;
        if (Array.isArray(filter.$or)) {
          return filter.$or.some((clause) => matchesUsageFilter(doc, clause as Record<string, unknown>));
        }
        return true;
      };

      const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      const origGetClient = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
      const origStartSession = mongoose.startSession;
      const origProductFind = Product.find;
      const origProductFindOneAndUpdate = Product.findOneAndUpdate;
      const origCouponFindOne = Coupon.findOne;
      const origCouponFindOneAndUpdate = Coupon.findOneAndUpdate;
      const origUsageCountDocuments = CouponUsage.countDocuments;
      const origUsageFind = CouponUsage.find;
      const origUsageCreate = CouponUsage.create;
      const origOrderFindOne = Order.findOne;
      const origOrderCountDocuments = Order.countDocuments;
      const origOrderCreate = Order.create;

      type PendingTx = {
        active: boolean;
        couponDelta: number;
        stockDelta: number;
        orders: Array<Record<string, unknown>>;
        usages: Array<Record<string, unknown>>;
        holdsCouponLock: boolean;
      };
      const sessionState = new WeakMap<object, PendingTx>();
      const getTx = (s?: unknown): PendingTx | undefined =>
        s && typeof s === 'object' ? sessionState.get(s) : undefined;

      resetTransactionTopologyCache();
      process.env.MONGODB_URI = 'mongodb://offline-mock.invalid/test';
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        value: () => ({
          topology: {
            description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
          },
        }),
        configurable: true,
      });

      mongoose.startSession = (async () => {
        const token: PendingTx = {
          active: false,
          couponDelta: 0,
          stockDelta: 0,
          orders: [],
          usages: [],
          holdsCouponLock: false,
        };
        const sessionObj = {
          inTransaction: () => token.active,
          startTransaction: () => {
            token.active = true;
            token.couponDelta = 0;
            token.stockDelta = 0;
            token.orders = [];
            token.usages = [];
            token.holdsCouponLock = false;
          },
          commitTransaction: async () => {
            // Check order idempotency uniqueness
            for (const o of token.orders) {
              if (
                typeof o.idempotencyKey === 'string' &&
                committedOrders.some((existing) => existing.idempotencyKey === o.idempotencyKey)
              ) {
                const dupErr = Object.assign(new Error('E11000 duplicate key error index: idempotencyKey_1'), {
                  code: 11000,
                  keyPattern: { idempotencyKey: 1 },
                });
                throw dupErr;
              }
            }
            // Check slot uniqueness on commit
            for (const u of token.usages) {
              if (typeof u.usageSlot === 'number') {
                const collides = committedUsages.some((ex) => {
                  if (String(ex.couponId) !== String(u.couponId) || ex.usageSlot !== u.usageSlot) return false;
                  if (u.userId && ex.userId && String(u.userId) === String(ex.userId)) return true;
                  if (u.guestEmail && ex.guestEmail && u.guestEmail === ex.guestEmail) return true;
                  if (u.guestPhone && ex.guestPhone && u.guestPhone === ex.guestPhone) return true;
                  return false;
                });
                if (collides) {
                  const dupErr = Object.assign(new Error('E11000 duplicate key error index: usageSlot'), {
                    code: 11000,
                    keyPattern: { couponId: 1, usageSlot: 1 },
                  });
                  throw dupErr;
                }
              }
            }
            committedCoupon = { ...committedCoupon, usedCount: committedCoupon.usedCount + token.couponDelta };
            committedStock -= token.stockDelta;
            committedOrders.push(...token.orders);
            committedUsages.push(...token.usages);
            if (couponLockOwner === sessionObj) couponLockOwner = null;
            token.active = false;
          },
          abortTransaction: async () => {
            if (couponLockOwner === sessionObj) couponLockOwner = null;
            token.active = false;
          },
          endSession: async () => {
            if (couponLockOwner === sessionObj) couponLockOwner = null;
          },
        };
        sessionState.set(sessionObj, token);
        return sessionObj;
      }) as unknown as typeof mongoose.startSession;

      Product.find = (async () => [
        {
          _id: productId,
          name: 'OX Test Shoe',
          sku: 'OX-TEST-1',
          price: 2000,
          stock: committedStock,
          weight: 700,
          images: ['https://example.com/shoe.jpg'],
          variants: [],
          category: 'Men',
          brand: 'Local',
          isActive: true,
          isDeleted: false,
        },
      ]) as unknown as typeof Product.find;

      Product.findOneAndUpdate = (async (
        _filter: Record<string, unknown>,
        update: { $inc?: { stock?: number } },
        opts?: { session?: unknown }
      ) => {
        const tx = getTx(opts?.session);
        const qty = Math.abs(update.$inc?.stock ?? 0);
        if (committedStock - (tx?.stockDelta ?? 0) < qty) return null;
        if (tx) tx.stockDelta += qty;
        return { _id: productId, stock: committedStock - (tx?.stockDelta ?? 0) };
      }) as unknown as typeof Product.findOneAndUpdate;

      Coupon.findOne = (async (filter: Record<string, unknown>) => {
        if (String(filter.code || '').toUpperCase() === committedCoupon.code) {
          return { ...committedCoupon };
        }
        return null;
      }) as unknown as typeof Coupon.findOne;

      Coupon.findOneAndUpdate = (async (
        filter: Record<string, unknown>,
        _update: Record<string, unknown>,
        opts?: { session?: unknown }
      ) => {
        const tx = getTx(opts?.session);
        if (tx && opts?.session) {
          if (couponLockOwner && couponLockOwner !== opts.session) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            throw makeLabeledError('WriteConflict on Coupon document', ['TransientTransactionError']);
          }
          couponLockOwner = opts.session;
          tx.holdsCouponLock = true;
        }
        // Yield briefly to simulate real concurrent overlap across Promise.all requests
        await new Promise((resolve) => setTimeout(resolve, 15));
        if (
          filter.$expr &&
          committedCoupon.usedCount + (tx?.couponDelta ?? 0) >= committedCoupon.usageLimit
        ) {
          return null;
        }
        if (tx) tx.couponDelta += 1;
        return {
          ...committedCoupon,
          usedCount: committedCoupon.usedCount + (tx?.couponDelta ?? 0),
        };
      }) as unknown as typeof Coupon.findOneAndUpdate;

      CouponUsage.countDocuments = (async (filter: Record<string, unknown>) =>
        committedUsages.filter((u) => matchesUsageFilter(u, filter)).length) as unknown as typeof CouponUsage.countDocuments;

      CouponUsage.find = ((filter: Record<string, unknown>) => ({
        select: () => ({
          session: (s?: unknown) => ({
            lean: async () => {
              const tx = getTx(s);
              const all = [...committedUsages, ...(tx?.usages ?? [])];
              return all.filter((u) => matchesUsageFilter(u, filter));
            },
          }),
        }),
      })) as unknown as typeof CouponUsage.find;

      CouponUsage.create = (async (docs: Array<Record<string, unknown>>, opts?: { session?: unknown }) => {
        if (config.throwSlotDuplicateOnCreate) {
          throw Object.assign(new Error('E11000 duplicate key error collection: ox.couponusages index: couponId_1_userId_1_usageSlot_1'), {
            code: 11000,
            keyPattern: { couponId: 1, userId: 1, usageSlot: 1 },
          });
        }
        const tx = getTx(opts?.session);
        const created = docs.map((d) => ({ _id: new Types.ObjectId(), ...d }));
        if (tx) tx.usages.push(...created);
        else committedUsages.push(...created);
        return created;
      }) as unknown as typeof CouponUsage.create;

      Order.findOne = ((filter: Record<string, unknown>) => ({
        lean: async () => {
          if (typeof filter.idempotencyKey === 'string') {
            return committedOrders.find((o) => o.idempotencyKey === filter.idempotencyKey) ?? null;
          }
          return null;
        },
      })) as unknown as typeof Order.findOne;

      Order.countDocuments = (async () => 0) as unknown as typeof Order.countDocuments;

      Order.create = (async (docs: Array<Record<string, unknown>>, opts?: { session?: unknown }) => {
        const tx = getTx(opts?.session);
        const created = docs.map((d) => ({ _id: new Types.ObjectId(), ...d }));
        if (tx) tx.orders.push(...created);
        else committedOrders.push(...created);
        return created;
      }) as unknown as typeof Order.create;

      const makePayload = (opts: {
        userId?: string;
        guestEmail?: string;
        phone: string;
        idempotencyKey?: string;
      }) => ({
        ...(opts.userId ? { userId: opts.userId } : {}),
        items: [{ productId: productId.toHexString(), quantity: 1, size: 'Standard', color: 'Standard' }],
        checkoutData: {
          paymentMethod: PaymentMethod.COD,
          couponCode: 'CONC10',
          ...(opts.guestEmail ? { guestEmail: opts.guestEmail } : {}),
          guestPhone: opts.phone,
          ...(opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
          shippingAddress: {
            fullName: 'Test Buyer',
            phone: opts.phone,
            address: 'Khar Bazar',
            street: 'Khar Bazar',
            city: 'Bajaur',
            postalCode: '18500',
          },
        },
      });

      const origEnvMode = process.env.NODE_ENV;
      const origNextAuthSecret = process.env.NEXTAUTH_SECRET;
      (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
      process.env.NEXTAUTH_SECRET = 'offline-test-only-signing-key-32-bytes';

      const restore = () => {
        delete process.env.MONGODB_URI;
        if (origEnvMode === undefined) delete (process.env as Record<string, string | undefined>).NODE_ENV;
        else (process.env as Record<string, string | undefined>).NODE_ENV = origEnvMode;
        if (origNextAuthSecret === undefined) delete process.env.NEXTAUTH_SECRET;
        else process.env.NEXTAUTH_SECRET = origNextAuthSecret;
        Product.find = origProductFind;
        Product.findOneAndUpdate = origProductFindOneAndUpdate;
        Coupon.findOne = origCouponFindOne;
        Coupon.findOneAndUpdate = origCouponFindOneAndUpdate;
        CouponUsage.countDocuments = origUsageCountDocuments;
        CouponUsage.find = origUsageFind;
        CouponUsage.create = origUsageCreate;
        Order.findOne = origOrderFindOne;
        Order.countDocuments = origOrderCountDocuments;
        Order.create = origOrderCreate;
        mongoose.startSession = origStartSession;
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
        if (origGetClient) Object.defineProperty(mongoose.connection, 'getClient', origGetClient);
        else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
        resetTransactionTopologyCache();
      };

      return {
        makePayload,
        restore,
        getState: () => ({
          usedCount: committedCoupon.usedCount,
          stock: committedStock,
          orders: committedOrders,
          usages: committedUsages,
        }),
      };
    }

    await test('G4: Concurrent createOrder calls for same authenticated user with perUserLimit=1 allow only 1 usage and roll back loser', async () => {
      const userId = new Types.ObjectId().toHexString();
      const origSession = mockNextAuthSession;
      mockNextAuthSession = {
        user: { id: userId, role: UserRole.CUSTOMER, name: 'Test Customer', email: 'auth@ox.test', isEmailVerified: true },
      };
      const harness = createCouponTxHarness({ perUserLimit: 1, usageLimit: 10, initialStock: 10 });

      try {
        const [r1, r2] = await Promise.all([
          orderActions.createOrder(harness.makePayload({ userId, phone: '+923001110001' })),
          orderActions.createOrder(harness.makePayload({ userId, phone: '+923001110001' })),
        ]);
        const successes = [r1, r2].filter((r) => r.success);
        const failures = [r1, r2].filter((r) => !r.success);
        assert.equal(successes.length, 1);
        assert.equal(failures.length, 1);
        if (!failures[0].success) {
          assert.match(failures[0].error, /already used this coupon/i);
        }
        const state = harness.getState();
        assert.equal(state.usedCount, 1);
        assert.equal(state.stock, 9);
        assert.equal(state.orders.length, 1);
        assert.equal(state.usages.length, 1);
        assert.equal(state.usages[0].usageSlot, 1);
      } finally {
        harness.restore();
        mockNextAuthSession = origSession;
      }
    });

    await test('G5: perUserLimit=2 allows 2 uses (including legacy doc without usageSlot) and rejects 3rd', async () => {
      const userId = new Types.ObjectId();
      const origSession = mockNextAuthSession;
      mockNextAuthSession = {
        user: { id: userId.toHexString(), role: UserRole.CUSTOMER, name: 'Test Customer', email: 'multi@ox.test', isEmailVerified: true },
      };
      const harness = createCouponTxHarness({
        perUserLimit: 2,
        usageLimit: 10,
        initialStock: 10,
      });

      try {
        const [r1, r2] = await Promise.all([
          orderActions.createOrder(harness.makePayload({ userId: userId.toHexString(), phone: '+923001110002' })),
          orderActions.createOrder(harness.makePayload({ userId: userId.toHexString(), phone: '+923001110002' })),
        ]);
        assert.equal(r1.success, true);
        assert.equal(r2.success, true);
        const r3 = await orderActions.createOrder(
          harness.makePayload({ userId: userId.toHexString(), phone: '+923001110002' })
        );
        assert.equal(r3.success, false);
        const state = harness.getState();
        assert.equal(state.usedCount, 2);
        assert.deepEqual(
          state.usages.map((u) => u.usageSlot).sort(),
          [1, 2]
        );
      } finally {
        harness.restore();
        mockNextAuthSession = origSession;
      }

      // Historical doc without usageSlot still counts toward perUserLimit=2
      const legacyUserId = new Types.ObjectId();
      mockNextAuthSession = {
        user: { id: legacyUserId.toHexString(), role: UserRole.CUSTOMER, name: 'Test Customer', email: 'legacy@ox.test', isEmailVerified: true },
      };
      const legacyHarness = createCouponTxHarness({
        perUserLimit: 2,
        usageLimit: 10,
        initialStock: 10,
        initialUsages: [
          {
            userId: legacyUserId,
            orderId: new Types.ObjectId(),
            discountApplied: 200,
          },
        ],
      });
      try {
        const ok2 = await orderActions.createOrder(
          legacyHarness.makePayload({ userId: legacyUserId.toHexString(), phone: '+923001110003' })
        );
        assert.equal(ok2.success, true);
        const blocked3 = await orderActions.createOrder(
          legacyHarness.makePayload({ userId: legacyUserId.toHexString(), phone: '+923001110003' })
        );
        assert.equal(blocked3.success, false);
        assert.equal(legacyHarness.getState().usages.length, 2);
        assert.equal(legacyHarness.getState().usages[0].usageSlot, undefined);
        assert.equal(legacyHarness.getState().usages[1].usageSlot, 1);
      } finally {
        legacyHarness.restore();
        mockNextAuthSession = origSession;
      }
    });

    await test('G6: Concurrent guest checkouts sharing email OR phone cannot exceed perUserLimit=1', async () => {
      const origSession = mockNextAuthSession;
      mockNextAuthSession = null;
      const harness = createCouponTxHarness({ perUserLimit: 1, usageLimit: 10, initialStock: 10 });

      try {
        const [sameEmailA, sameEmailB] = await Promise.all([
          orderActions.createOrder(harness.makePayload({ guestEmail: 'dup@ox.test', phone: '+923002220001' })),
          orderActions.createOrder(harness.makePayload({ guestEmail: 'dup@ox.test', phone: '+923002220002' })),
        ]);
        assert.equal([sameEmailA, sameEmailB].filter((r) => r.success).length, 1);

        const samePhoneRes = await orderActions.createOrder(
          harness.makePayload({ guestEmail: 'other@ox.test', phone: sameEmailA.success ? '+923002220001' : '+923002220002' })
        );
        assert.equal(samePhoneRes.success, false);

        const distinctGuestRes = await orderActions.createOrder(
          harness.makePayload({ guestEmail: 'brandnew@ox.test', phone: '+923003330009' })
        );
        assert.equal(distinctGuestRes.success, true);
        assert.equal(harness.getState().usedCount, 2);
      } finally {
        harness.restore();
        mockNextAuthSession = origSession;
      }
    });

    await test('G7: Concurrent duplicate-click checkout with same idempotencyKey and perUserLimit=1 returns winning order', async () => {
      const userId = new Types.ObjectId().toHexString();
      const origSession = mockNextAuthSession;
      mockNextAuthSession = {
        user: { id: userId, role: UserRole.CUSTOMER, name: 'Test Customer', email: 'idem@ox.test', isEmailVerified: true },
      };
      const harness = createCouponTxHarness({ perUserLimit: 1, usageLimit: 10, initialStock: 10 });

      try {
        const idemKey = `idem-coupon-${Date.now()}`;
        const [r1, r2] = await Promise.all([
          orderActions.createOrder(harness.makePayload({ userId, phone: '+923004440001', idempotencyKey: idemKey })),
          orderActions.createOrder(harness.makePayload({ userId, phone: '+923004440001', idempotencyKey: idemKey })),
        ]);
        assert.equal(r1.success, true);
        assert.equal(r2.success, true);
        if (r1.success && r2.success) {
          assert.equal(String(r1.data.order._id), String(r2.data.order._id));
        }
        assert.equal(harness.getState().orders.length, 1);
        assert.equal(harness.getState().usedCount, 1);
      } finally {
        harness.restore();
        mockNextAuthSession = origSession;
      }
    });

    await test('G8: CouponUsage E11000 on usageSlot aborts cleanly with coupon-limit error (not idempotency collision)', async () => {
      const userId = new Types.ObjectId().toHexString();
      const origSession = mockNextAuthSession;
      mockNextAuthSession = {
        user: { id: userId, role: UserRole.CUSTOMER, name: 'Test Customer', email: 'dupidx@ox.test', isEmailVerified: true },
      };
      const harness = createCouponTxHarness({
        perUserLimit: 1,
        usageLimit: 10,
        initialStock: 10,
        throwSlotDuplicateOnCreate: true,
      });

      try {
        const res = await orderActions.createOrder(
          harness.makePayload({
            userId,
            phone: '+923005550001',
            idempotencyKey: `idem-dup-${Date.now()}`,
          })
        );
        assert.equal(res.success, false);
        if (!res.success) {
          assert.match(res.error, /already used this coupon/i);
        }
        assert.equal(harness.getState().orders.length, 0);
        assert.equal(harness.getState().usedCount, 0);
        assert.equal(harness.getState().stock, 10);
      } finally {
        harness.restore();
        mockNextAuthSession = origSession;
      }
    });

    await test('H1: updateOrderStatus & MockDb block terminal-state resurrection and cross-transitions while preserving idempotent retries & version bumps (MockDb)', async () => {
      const origSession = mockNextAuthSession;
      const origGetUserById = MockDb.getUserById;
      const saId = `${new Types.ObjectId().toHexString()}-h1sa`;
      MockDb.getUserById = ((id: string) => {
        if (id === saId) {
          return {
            _id: saId,
            name: 'H1 Super Admin',
            email: 'h1sa@ox.test',
            role: UserRole.SUPER_ADMIN,
            permissions: [],
            isActive: true,
            isDeleted: false,
          };
        }
        return origGetUserById(id);
      }) as unknown as typeof MockDb.getUserById;
      mockNextAuthSession = {
        user: { id: saId, role: UserRole.SUPER_ADMIN, name: 'H1 SA', email: 'h1sa@ox.test', isEmailVerified: true },
      };

      const activeStatuses: OrderStatus[] = [
        OrderStatus.PENDING,
        OrderStatus.CONFIRMED,
        OrderStatus.PROCESSING,
        OrderStatus.SHIPPED,
        OrderStatus.OUT_FOR_DELIVERY,
      ];

      const makeOrder = (suffix: string, status: OrderStatus, paymentStatus: PaymentStatus = PaymentStatus.PENDING) =>
        MockDb.createOrder({
          orderNumber: `OX-TEST-H1-${suffix}-${Date.now()}`,
          orderItems: [],
          shippingAddress: {
            fullName: 'H1 Buyer',
            phone: '+923001234591',
            street: 'Khar',
            city: 'Bajaur',
            postalCode: '18500',
            country: 'Pakistan',
          },
          paymentMethod: PaymentMethod.COD,
          paymentStatus,
          status,
          itemsPrice: 2500,
          shippingPrice: 0,
          discountAmount: 0,
          totalAmount: 2500,
        });

      try {
        const cancelledOrder = makeOrder('CAN', OrderStatus.CANCELLED);
        const returnedOrder = makeOrder('RET', OrderStatus.RETURNED);
        const deliveredOrder = makeOrder('DEL', OrderStatus.DELIVERED, PaymentStatus.PAID);

        // CANCELLED -> every active status & RETURNED rejected
        for (const target of [...activeStatuses, OrderStatus.RETURNED, OrderStatus.DELIVERED]) {
          const res = await orderActions.updateOrderStatus(cancelledOrder._id.toString(), { status: target });
          assert.equal(res.success, false, `CANCELLED -> ${target} must fail`);
          assert.equal(MockDb.getOrderById(cancelledOrder._id.toString())?.status, OrderStatus.CANCELLED);
          assert.equal(MockDb.updateOrderStatus(cancelledOrder._id.toString(), { status: target }), null);
        }

        // RETURNED -> every active status & CANCELLED rejected
        for (const target of [...activeStatuses, OrderStatus.CANCELLED, OrderStatus.DELIVERED]) {
          const res = await orderActions.updateOrderStatus(returnedOrder._id.toString(), { status: target });
          assert.equal(res.success, false, `RETURNED -> ${target} must fail`);
          assert.equal(MockDb.getOrderById(returnedOrder._id.toString())?.status, OrderStatus.RETURNED);
          assert.equal(MockDb.updateOrderStatus(returnedOrder._id.toString(), { status: target }), null);
        }

        // DELIVERED -> every other status rejected
        for (const target of [...activeStatuses, OrderStatus.CANCELLED, OrderStatus.RETURNED]) {
          const res = await orderActions.updateOrderStatus(deliveredOrder._id.toString(), { status: target });
          assert.equal(res.success, false, `DELIVERED -> ${target} must fail`);
          assert.equal(MockDb.getOrderById(deliveredOrder._id.toString())?.status, OrderStatus.DELIVERED);
          assert.equal(MockDb.updateOrderStatus(deliveredOrder._id.toString(), { status: target }), null);
        }

        // Idempotent same-status retry allowed on CANCELLED and RETURNED and increments version
        const beforeCanVer = MockDb.getOrderById(cancelledOrder._id.toString())?.version ?? 0;
        const canRetry = await orderActions.updateOrderStatus(cancelledOrder._id.toString(), {
          status: OrderStatus.CANCELLED,
        });
        assert.equal(canRetry.success, true);
        assert.equal(MockDb.getOrderById(cancelledOrder._id.toString())?.version, beforeCanVer + 1);

        const beforeRetVer = MockDb.getOrderById(returnedOrder._id.toString())?.version ?? 0;
        const retRetry = await orderActions.updateOrderStatus(returnedOrder._id.toString(), {
          status: OrderStatus.RETURNED,
        });
        assert.equal(retRetry.success, true);
        assert.equal(MockDb.getOrderById(returnedOrder._id.toString())?.version, beforeRetVer + 1);

        // Legitimate refund payment update on DELIVERED order remains permitted
        const refundRes = await orderActions.updateOrderStatus(deliveredOrder._id.toString(), {
          paymentStatus: PaymentStatus.REFUNDED,
        });
        assert.equal(refundRes.success, true);
        assert.equal(MockDb.getOrderById(deliveredOrder._id.toString())?.paymentStatus, PaymentStatus.REFUNDED);

        // Legitimate active order progression works & increments version
        const activeOrder = makeOrder('ACT', OrderStatus.CONFIRMED);
        const startVer = activeOrder.version ?? 0;
        assert.equal(
          (await orderActions.updateOrderStatus(activeOrder._id.toString(), { status: OrderStatus.PROCESSING })).success,
          true
        );
        assert.equal(MockDb.getOrderById(activeOrder._id.toString())?.version, startVer + 1);
        assert.equal(
          (await orderActions.updateOrderStatus(activeOrder._id.toString(), { status: OrderStatus.SHIPPED })).success,
          true
        );
        assert.equal(MockDb.getOrderById(activeOrder._id.toString())?.version, startVer + 2);
      } finally {
        mockNextAuthSession = origSession;
        MockDb.getUserById = origGetUserById;
      }
    });

    await test('H2: updateOrderStatus enforces identical terminal-state blocks & version increments inside mocked MongoDB TX', async () => {
      const orderId = new Types.ObjectId();
      const adminId = new Types.ObjectId().toHexString();
      const origSession = mockNextAuthSession;
      mockNextAuthSession = {
        user: { id: adminId, role: UserRole.SUPER_ADMIN, name: 'H2 SA', email: 'h2sa@ox.test', isEmailVerified: true },
      };

      const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      const origGetClient = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
      const origStartSession = mongoose.startSession;
      const origUserFindById = User.findById;
      const origOrderFindById = Order.findById;
      const origOrderFindOneAndUpdate = Order.findOneAndUpdate;
      const origReferralFindOne = Referral.findOne;
      const origAssignmentUpdateMany = DeliveryAssignment.updateMany;
      const origNotifCreate = Notification.create;

      let dbOrder: Record<string, unknown> = {
        _id: orderId,
        orderNumber: 'OX-2026-H201',
        status: OrderStatus.CANCELLED,
        paymentStatus: PaymentStatus.PENDING,
        isRestocked: true,
        orderItems: [],
        version: 2,
      };
      let writes = 0;
      let assignmentUpdates = 0;
      let referralReads = 0;

      resetTransactionTopologyCache();
      process.env.MONGODB_URI = 'mongodb://offline-mock.invalid/test';
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        value: () => ({
          topology: {
            description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
          },
        }),
        configurable: true,
      });
      mongoose.startSession = (async () => {
        let active = false;
        return {
          inTransaction: () => active,
          startTransaction: () => {
            active = true;
          },
          commitTransaction: async () => {
            active = false;
          },
          abortTransaction: async () => {
            active = false;
          },
          endSession: async () => undefined,
        };
      }) as unknown as typeof mongoose.startSession;
      User.findById = (() => ({
        select: () => ({
          lean: async () => ({
            _id: new Types.ObjectId(adminId),
            role: UserRole.SUPER_ADMIN,
            isDeleted: false,
            isActive: true,
          }),
        }),
      })) as unknown as typeof User.findById;
      Order.findById = (() => ({
        session: () => ({ lean: async () => ({ ...dbOrder }) }),
      })) as unknown as typeof Order.findById;
      Order.findOneAndUpdate = ((
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown>; $inc?: { version?: number } }
      ) => {
        writes++;
        if (filter.status !== dbOrder.status || filter.paymentStatus !== dbOrder.paymentStatus) {
          return { lean: async () => null };
        }
        if (filter.version !== undefined && filter.version !== dbOrder.version) {
          return { lean: async () => null };
        }
        if (update.$set) dbOrder = { ...dbOrder, ...update.$set };
        if (update.$inc?.version) {
          dbOrder = { ...dbOrder, version: Number(dbOrder.version ?? 0) + update.$inc.version };
        }
        return { lean: async () => ({ ...dbOrder }) };
      }) as unknown as typeof Order.findOneAndUpdate;
      Referral.findOne = (() => {
        referralReads++;
        const chain = {
          lean: async () => null,
          then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
            Promise.resolve(null).then(resolve, reject),
        };
        return { session: () => chain };
      }) as unknown as typeof Referral.findOne;
      DeliveryAssignment.updateMany = (async () => {
        assignmentUpdates++;
        return { modifiedCount: 0 };
      }) as unknown as typeof DeliveryAssignment.updateMany;
      Notification.create = (async () => ({ _id: new Types.ObjectId() })) as unknown as typeof Notification.create;

      const activeStatuses: OrderStatus[] = [
        OrderStatus.PENDING,
        OrderStatus.CONFIRMED,
        OrderStatus.PROCESSING,
        OrderStatus.SHIPPED,
        OrderStatus.OUT_FOR_DELIVERY,
      ];

      try {
        for (const target of [...activeStatuses, OrderStatus.RETURNED, OrderStatus.DELIVERED]) {
          const res = await orderActions.updateOrderStatus(orderId.toHexString(), { status: target });
          assert.equal(res.success, false, `TX CANCELLED -> ${target} must fail`);
        }

        dbOrder = { ...dbOrder, status: OrderStatus.RETURNED };
        for (const target of [...activeStatuses, OrderStatus.CANCELLED, OrderStatus.DELIVERED]) {
          const res = await orderActions.updateOrderStatus(orderId.toHexString(), { status: target });
          assert.equal(res.success, false, `TX RETURNED -> ${target} must fail`);
        }

        dbOrder = { ...dbOrder, status: OrderStatus.DELIVERED, paymentStatus: PaymentStatus.PAID };
        for (const target of [...activeStatuses, OrderStatus.CANCELLED, OrderStatus.RETURNED]) {
          const res = await orderActions.updateOrderStatus(orderId.toHexString(), { status: target });
          assert.equal(res.success, false, `TX DELIVERED -> ${target} must fail`);
        }

        assert.equal(writes, 0);
        assert.equal(assignmentUpdates, 0);
        assert.equal(referralReads, 0);

        // Refund payment update on DELIVERED still succeeds and increments version
        const refundRes = await orderActions.updateOrderStatus(orderId.toHexString(), {
          paymentStatus: PaymentStatus.REFUNDED,
        });
        assert.equal(refundRes.success, true);
        assert.equal(dbOrder.paymentStatus, PaymentStatus.REFUNDED);
        assert.equal(dbOrder.version, 3);
      } finally {
        mockNextAuthSession = origSession;
        delete process.env.MONGODB_URI;
        User.findById = origUserFindById;
        Order.findById = origOrderFindById;
        Order.findOneAndUpdate = origOrderFindOneAndUpdate;
        Referral.findOne = origReferralFindOne;
        DeliveryAssignment.updateMany = origAssignmentUpdateMany;
        Notification.create = origNotifCreate;
        mongoose.startSession = origStartSession;
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
        if (origGetClient) Object.defineProperty(mongoose.connection, 'getClient', origGetClient);
        else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
        resetTransactionTopologyCache();
      }
    });

    await test('H3: updateOrderStatus CAS rejects stale concurrent writes and supports legacy missing-version documents (mocked MongoDB TX)', async () => {
      const orderId = new Types.ObjectId();
      const adminId = new Types.ObjectId().toHexString();
      const origSession = mockNextAuthSession;
      mockNextAuthSession = {
        user: { id: adminId, role: UserRole.SUPER_ADMIN, name: 'H3 SA', email: 'h3sa@ox.test', isEmailVerified: true },
      };

      const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      const origGetClient = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
      const origStartSession = mongoose.startSession;
      const origUserFindById = User.findById;
      const origOrderFindById = Order.findById;
      const origOrderFindOneAndUpdate = Order.findOneAndUpdate;
      const origNotifCreate = Notification.create;

      let abortedCount = 0;
      let capturedFilters: Array<Record<string, unknown>> = [];
      let simulateConcurrentChange = true;
      let liveDbOrder: Record<string, unknown> = {
        _id: orderId,
        orderNumber: 'OX-2026-H301',
        status: OrderStatus.PROCESSING,
        paymentStatus: PaymentStatus.PENDING,
        isRestocked: false,
        orderItems: [],
        version: 1,
      };

      resetTransactionTopologyCache();
      process.env.MONGODB_URI = 'mongodb://offline-mock.invalid/test';
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        value: () => ({
          topology: {
            description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
          },
        }),
        configurable: true,
      });
      mongoose.startSession = (async () => {
        let active = false;
        return {
          inTransaction: () => active,
          startTransaction: () => {
            active = true;
          },
          commitTransaction: async () => {
            active = false;
          },
          abortTransaction: async () => {
            abortedCount++;
            active = false;
          },
          endSession: async () => undefined,
        };
      }) as unknown as typeof mongoose.startSession;
      User.findById = (() => ({
        select: () => ({
          lean: async () => ({
            _id: new Types.ObjectId(adminId),
            role: UserRole.SUPER_ADMIN,
            isDeleted: false,
            isActive: true,
          }),
        }),
      })) as unknown as typeof User.findById;
      Order.findById = (() => ({
        session: () => ({
          lean: async () => {
            const snapshot = { ...liveDbOrder };
            if (simulateConcurrentChange) {
              // Simulate another committed transaction advancing status & version after read
              liveDbOrder = {
                ...liveDbOrder,
                status: OrderStatus.DELIVERED,
                paymentStatus: PaymentStatus.PAID,
                version: Number(liveDbOrder.version ?? 0) + 1,
              };
            }
            return snapshot;
          },
        }),
      })) as unknown as typeof Order.findById;
      Order.findOneAndUpdate = ((
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown>; $inc?: { version?: number } }
      ) => {
        capturedFilters.push(filter);
        const matchesVersion =
          filter.version !== undefined
            ? filter.version === liveDbOrder.version
            : Array.isArray(filter.$or) &&
              (liveDbOrder.version === undefined || liveDbOrder.version === null || liveDbOrder.version === 0);
        if (
          filter.status !== liveDbOrder.status ||
          (filter.paymentStatus !== undefined && filter.paymentStatus !== liveDbOrder.paymentStatus) ||
          !matchesVersion
        ) {
          return { lean: async () => null };
        }
        if (update.$set) liveDbOrder = { ...liveDbOrder, ...update.$set };
        if (update.$inc?.version) {
          liveDbOrder = { ...liveDbOrder, version: Number(liveDbOrder.version ?? 0) + update.$inc.version };
        }
        return { lean: async () => ({ ...liveDbOrder }) };
      }) as unknown as typeof Order.findOneAndUpdate;
      Notification.create = (async () => ({ _id: new Types.ObjectId() })) as unknown as typeof Notification.create;

      try {
        // 1. Stale active update cannot overwrite concurrent DELIVERED state
        const staleShip = await orderActions.updateOrderStatus(orderId.toHexString(), {
          status: OrderStatus.SHIPPED,
        });
        assert.equal(staleShip.success, false);
        assert.equal(liveDbOrder.status, OrderStatus.DELIVERED);
        assert.equal(liveDbOrder.paymentStatus, PaymentStatus.PAID);
        assert.equal(liveDbOrder.version, 2);
        assert.ok(abortedCount >= 1);

        // 2. Stale cancel update cannot overwrite concurrent DELIVERED state
        liveDbOrder = {
          ...liveDbOrder,
          status: OrderStatus.PROCESSING,
          paymentStatus: PaymentStatus.PENDING,
          version: 3,
        };
        const staleCancel = await orderActions.updateOrderStatus(orderId.toHexString(), {
          status: OrderStatus.CANCELLED,
        });
        assert.equal(staleCancel.success, false);
        assert.equal(liveDbOrder.status, OrderStatus.DELIVERED);
        assert.equal(liveDbOrder.version, 4);

        // 3. Legacy document without version field matches $or filter and increments version to 1
        simulateConcurrentChange = false;
        capturedFilters = [];
        liveDbOrder = {
          _id: orderId,
          orderNumber: 'OX-2026-H301',
          status: OrderStatus.CONFIRMED,
          paymentStatus: PaymentStatus.PENDING,
          isRestocked: false,
          orderItems: [],
        };
        const legacyRes = await orderActions.updateOrderStatus(orderId.toHexString(), {
          status: OrderStatus.PROCESSING,
        });
        assert.equal(legacyRes.success, true);
        assert.equal(liveDbOrder.version, 1);
        assert.ok(Array.isArray(capturedFilters[0]?.$or));
      } finally {
        mockNextAuthSession = origSession;
        delete process.env.MONGODB_URI;
        User.findById = origUserFindById;
        Order.findById = origOrderFindById;
        Order.findOneAndUpdate = origOrderFindOneAndUpdate;
        Notification.create = origNotifCreate;
        mongoose.startSession = origStartSession;
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
        if (origGetClient) Object.defineProperty(mongoose.connection, 'getClient', origGetClient);
        else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
        resetTransactionTopologyCache();
      }
    });

    await test('H4: Delivery restoration guards prevent unassignOrder, FAILED restore, and snapshot builder from resurrecting terminal orders', async () => {
      const origSession = mockNextAuthSession;
      const origGetUserById = MockDb.getUserById;
      const saId = `${new Types.ObjectId().toHexString()}-h4sa`;
      MockDb.getUserById = ((id: string) => {
        if (id === saId) {
          return {
            _id: saId,
            name: 'H4 Super Admin',
            email: 'h4sa@ox.test',
            role: UserRole.SUPER_ADMIN,
            permissions: [],
            isActive: true,
            isDeleted: false,
          };
        }
        return origGetUserById(id);
      }) as unknown as typeof MockDb.getUserById;
      mockNextAuthSession = {
        user: { id: saId, role: UserRole.SUPER_ADMIN, name: 'H4 SA', email: 'h4sa@ox.test', isEmailVerified: true },
      };

      try {
        // buildOrderSnapshotRestoreUpdate never restores terminal previousOrderStatus
        for (const terminal of [OrderStatus.DELIVERED, OrderStatus.CANCELLED, OrderStatus.RETURNED]) {
          const spec = buildOrderSnapshotRestoreUpdate(
            { trackingNumber: 'OX-RIDER-1234-5678' },
            { previousOrderStatus: terminal, previousCourier: 'TCS' }
          );
          assert.equal(spec.$set.status, OrderStatus.PROCESSING);
        }

        // MockDb unassignOrder refuses terminal orders
        const partner = MockDb.createDeliveryPartner({
          name: 'H4 Rider',
          phone: '+923001234592',
          city: 'Bajaur',
          status: DeliveryPartnerStatus.ACTIVE,
        });
        for (const terminal of [OrderStatus.DELIVERED, OrderStatus.CANCELLED, OrderStatus.RETURNED]) {
          const ord = MockDb.createOrder({
            orderNumber: `OX-TEST-H4-${terminal}-${Date.now()}`,
            orderItems: [],
            shippingAddress: {
              fullName: 'H4 Buyer',
              phone: '+923001234593',
              street: 'Khar',
              city: 'Bajaur',
              postalCode: '18500',
              country: 'Pakistan',
            },
            paymentMethod: PaymentMethod.COD,
            paymentStatus: PaymentStatus.PENDING,
            status: terminal,
            itemsPrice: 2000,
            shippingPrice: 0,
            discountAmount: 0,
            totalAmount: 2000,
          });
          const assign = MockDb.createDeliveryAssignment({
            orderId: ord._id.toString(),
            partnerId: partner._id.toString(),
            assignedByAdminId: saId,
            previousOrderStatus: OrderStatus.PROCESSING,
            previousCourier: 'TCS',
          });
          const unassignRes = await deliveryActions.unassignOrder(assign._id.toString(), ord.version ?? 0);
          assert.equal(unassignRes.success, false, `unassignOrder must reject ${terminal}`);
          assert.equal(MockDb.getOrderById(ord._id.toString())?.status, terminal);

          const failRes = await deliveryActions.updateRiderAssignmentStatus({
            assignmentId: assign._id.toString(),
            partnerId: partner._id.toString(),
            status: DeliveryAssignmentStatus.FAILED,
            failureReason: 'Test failure on terminal order',
          });
          assert.equal(failRes.success, true);
          assert.equal(
            MockDb.getOrderById(ord._id.toString())?.status,
            terminal,
            `FAILED restore must not overwrite terminal ${terminal}`
          );
        }
      } finally {
        mockNextAuthSession = origSession;
        MockDb.getUserById = origGetUserById;
      }
    });

    await test('H5: Delivery restoration in mocked MongoDB TX rejects terminal orders before closing assignments', async () => {
      const orderId = new Types.ObjectId();
      const assignId = new Types.ObjectId();
      const adminId = new Types.ObjectId().toHexString();
      const origSession = mockNextAuthSession;
      mockNextAuthSession = {
        user: { id: adminId, role: UserRole.SUPER_ADMIN, name: 'H5 SA', email: 'h5sa@ox.test', isEmailVerified: true },
      };

      const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      const origGetClient = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
      const origStartSession = mongoose.startSession;
      const origUserFindById = User.findById;
      const origAssignFindById = DeliveryAssignment.findById;
      const origAssignFindOneAndUpdate = DeliveryAssignment.findOneAndUpdate;
      const origOrderFindById = Order.findById;
      const origOrderFindOneAndUpdate = Order.findOneAndUpdate;

      let closedAssignment = false;
      let mutatedOrder = false;

      resetTransactionTopologyCache();
      process.env.MONGODB_URI = 'mongodb://offline-mock.invalid/test';
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        value: () => ({
          topology: {
            description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
          },
        }),
        configurable: true,
      });
      mongoose.startSession = (async () => {
        let active = false;
        return {
          inTransaction: () => active,
          startTransaction: () => {
            active = true;
          },
          commitTransaction: async () => {
            active = false;
          },
          abortTransaction: async () => {
            active = false;
          },
          endSession: async () => undefined,
        };
      }) as unknown as typeof mongoose.startSession;
      User.findById = (() => ({
        select: () => ({
          lean: async () => ({
            _id: new Types.ObjectId(adminId),
            role: UserRole.SUPER_ADMIN,
            isDeleted: false,
            isActive: true,
          }),
        }),
      })) as unknown as typeof User.findById;
      DeliveryAssignment.findById = (() => ({
        session: async () => ({
          _id: assignId,
          orderId,
          isActive: true,
          status: DeliveryAssignmentStatus.ASSIGNED,
          previousOrderStatus: OrderStatus.PROCESSING,
          previousCourier: 'TCS',
        }),
      })) as unknown as typeof DeliveryAssignment.findById;
      DeliveryAssignment.findOneAndUpdate = (async () => {
        closedAssignment = true;
        return null;
      }) as unknown as typeof DeliveryAssignment.findOneAndUpdate;
      Order.findById = (() => ({
        session: async () => ({
          _id: orderId,
          status: OrderStatus.CANCELLED,
          version: 1,
        }),
      })) as unknown as typeof Order.findById;
      Order.findOneAndUpdate = (async () => {
        mutatedOrder = true;
        return null;
      }) as unknown as typeof Order.findOneAndUpdate;

      try {
        const res = await deliveryActions.unassignOrder(assignId.toHexString(), 1);
        assert.equal(res.success, false);
        assert.equal(closedAssignment, false);
        assert.equal(mutatedOrder, false);
      } finally {
        mockNextAuthSession = origSession;
        delete process.env.MONGODB_URI;
        User.findById = origUserFindById;
        DeliveryAssignment.findById = origAssignFindById;
        DeliveryAssignment.findOneAndUpdate = origAssignFindOneAndUpdate;
        Order.findById = origOrderFindById;
        Order.findOneAndUpdate = origOrderFindOneAndUpdate;
        mongoose.startSession = origStartSession;
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
        if (origGetClient) Object.defineProperty(mongoose.connection, 'getClient', origGetClient);
        else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
        resetTransactionTopologyCache();
      }
    });

    await test('H6: Terminal/UI order status helpers expose only valid selectable options', () => {
      assert.equal(isTerminalOrderStatus(OrderStatus.DELIVERED), true);
      assert.equal(isTerminalOrderStatus(OrderStatus.CANCELLED), true);
      assert.equal(isTerminalOrderStatus(OrderStatus.RETURNED), true);
      assert.equal(isTerminalOrderStatus(OrderStatus.PROCESSING), false);

      assert.equal(canTransitionOrderStatus(OrderStatus.CANCELLED, OrderStatus.PROCESSING), false);
      assert.equal(canTransitionOrderStatus(OrderStatus.RETURNED, OrderStatus.SHIPPED), false);
      assert.equal(canTransitionOrderStatus(OrderStatus.CANCELLED, OrderStatus.RETURNED), false);
      assert.equal(canTransitionOrderStatus(OrderStatus.RETURNED, OrderStatus.CANCELLED), false);
      assert.equal(canTransitionOrderStatus(OrderStatus.CANCELLED, OrderStatus.CANCELLED), true);
      assert.equal(canTransitionOrderStatus(OrderStatus.RETURNED, OrderStatus.RETURNED), true);

      assert.deepEqual(getSelectableOrderStatuses(OrderStatus.DELIVERED), [OrderStatus.DELIVERED]);
      assert.deepEqual(getSelectableOrderStatuses(OrderStatus.CANCELLED), [OrderStatus.CANCELLED]);
      assert.deepEqual(getSelectableOrderStatuses(OrderStatus.RETURNED), [OrderStatus.RETURNED]);
      assert.equal(getSelectableOrderStatuses(OrderStatus.CONFIRMED).includes(OrderStatus.DELIVERED), false);
      assert.equal(getSelectableOrderStatuses(OrderStatus.PENDING).includes(OrderStatus.PENDING), true);
      assert.equal(
        getSelectableOrderStatuses(OrderStatus.OUT_FOR_DELIVERY).includes(OrderStatus.OUT_FOR_DELIVERY),
        true
      );
    });

    await test('H7: Cancellation restock idempotency remains intact and prevents resurrection (MockDb)', async () => {
      const origSession = mockNextAuthSession;
      const origGetUserById = MockDb.getUserById;
      const saId = `${new Types.ObjectId().toHexString()}-h7sa`;
      MockDb.getUserById = ((id: string) => {
        if (id === saId) {
          return {
            _id: saId,
            name: 'H7 Super Admin',
            email: 'h7sa@ox.test',
            role: UserRole.SUPER_ADMIN,
            permissions: [],
            isActive: true,
            isDeleted: false,
          };
        }
        return origGetUserById(id);
      }) as unknown as typeof MockDb.getUserById;
      mockNextAuthSession = {
        user: { id: saId, role: UserRole.SUPER_ADMIN, name: 'H7 SA', email: 'h7sa@ox.test', isEmailVerified: true },
      };

      try {
        const prod = MockDb.addProduct({
          name: 'H7 Test Shoe',
          slug: `h7-shoe-${Date.now()}`,
          description: 'Test',
          category: 'test',
          price: 3000,
          stock: 10,
          images: [],
          sizes: ['41'],
          colors: ['Black'],
          sku: `H7-${Date.now()}`,
          variants: [{ size: '41', color: 'Black', sku: `H7-41-${Date.now()}`, stock: 10, price: 3000 }],
        });
        const ord = MockDb.createOrder({
          orderNumber: `OX-TEST-H7-${Date.now()}`,
          orderItems: [
            {
              productId: prod._id.toString(),
              name: prod.name,
              image: '',
              size: '41',
              color: 'Black',
              quantity: 2,
              price: 3000,
              sku: prod.variants[0].sku,
            },
          ],
          shippingAddress: {
            fullName: 'H7 Buyer',
            phone: '+923001234594',
            street: 'Khar',
            city: 'Bajaur',
            postalCode: '18500',
            country: 'Pakistan',
          },
          paymentMethod: PaymentMethod.COD,
          paymentStatus: PaymentStatus.PENDING,
          status: OrderStatus.PROCESSING,
          itemsPrice: 6000,
          shippingPrice: 0,
          discountAmount: 0,
          totalAmount: 6000,
        });

        const c1 = await orderActions.updateOrderStatus(ord._id.toString(), { status: OrderStatus.CANCELLED });
        const stockAfter1 = MockDb.getProductById(prod._id.toString())?.stock;
        const c2 = await orderActions.updateOrderStatus(ord._id.toString(), { status: OrderStatus.CANCELLED });
        const stockAfter2 = MockDb.getProductById(prod._id.toString())?.stock;
        const resurrect = await orderActions.updateOrderStatus(ord._id.toString(), { status: OrderStatus.PROCESSING });

        assert.equal(c1.success, true);
        assert.equal(c2.success, true);
        assert.equal(stockAfter1, 12);
        assert.equal(stockAfter2, 12);
        assert.equal(resurrect.success, false);
        assert.equal(MockDb.getOrderById(ord._id.toString())?.status, OrderStatus.CANCELLED);
      } finally {
        mockNextAuthSession = origSession;
        MockDb.getUserById = origGetUserById;
      }
    });

    const makeCouponFixture = (overrides: Partial<ICoupon> = {}): ICoupon =>
      ({
        _id: new Types.ObjectId(),
        code: 'TESTCOUPON',
        type: CouponType.PERCENTAGE,
        value: 10,
        minOrderAmount: 0,
        maxDiscountAmount: null,
        usageLimit: 100,
        usedCount: 0,
        perUserLimit: 1,
        applicableCategories: [],
        applicableBrands: [],
        isFirstOrderOnly: false,
        isReferralReward: false,
        assignedUserId: null,
        startsAt: new Date(Date.now() - 60_000),
        expiresAt: new Date(Date.now() + 86_400_000),
        isActive: true,
        ...overrides,
      }) as unknown as ICoupon;

    await test('I1: 100% percentage coupon is valid in schema, validator, and pricing (discount === subtotal, GST === 0)', async () => {
      const coupon = makeCouponFixture({ code: 'PCT100', type: CouponType.PERCENTAGE, value: 100 });
      await new Coupon(coupon).validate();

      const check = validateCouponRules(coupon, 3500);
      assert.equal(check.valid, true);
      assert.equal(check.discountAmount, 3500);

      const totals = calculateOrderTotals([{ price: 3500, quantity: 1 }], 'Lahore', 800, coupon);
      assert.equal(totals.subtotal, 3500);
      assert.equal(totals.discountAmount, 3500);
      assert.equal(totals.taxAmount, 0);
      assert.equal(totals.totalAmount, totals.shippingCharges);
    });

    await test('I2: 101% percentage coupon rejected by schema, validator, and yields 0 in pricing', async () => {
      const coupon = makeCouponFixture({ code: 'PCT101', type: CouponType.PERCENTAGE, value: 101 });
      await assert.rejects(() => new Coupon(coupon).validate(), /between 0 and 100|Percentage/i);

      const check = validateCouponRules(coupon, 3500);
      assert.equal(check.valid, false);
      assert.equal(check.discountAmount, 0);

      assert.equal(calculateCouponDiscount(3500, coupon), 0);
    });

    await test('I3: 150% percentage coupon rejected by schema, validator, and yields 0 in pricing', async () => {
      const coupon = makeCouponFixture({ code: 'PCT150', type: CouponType.PERCENTAGE, value: 150 });
      await assert.rejects(() => new Coupon(coupon).validate(), /between 0 and 100|Percentage/i);

      const check = validateCouponRules(coupon, 3500);
      assert.equal(check.valid, false);
      assert.equal(check.discountAmount, 0);

      assert.equal(calculateCouponDiscount(3500, coupon), 0);
    });

    await test('I4: Negative percentage coupon rejected by schema, validator, and yields 0 in pricing', async () => {
      const coupon = makeCouponFixture({ code: 'PCTNEG', type: CouponType.PERCENTAGE, value: -10 });
      await assert.rejects(() => new Coupon(coupon).validate());

      const check = validateCouponRules(coupon, 3500);
      assert.equal(check.valid, false);
      assert.equal(check.discountAmount, 0);

      assert.equal(calculateCouponDiscount(3500, coupon), 0);
    });

    await test('I5: Non-finite percentage coupons (NaN, Infinity, -Infinity) rejected by schema, validator, and yield 0 in pricing', async () => {
      for (const badVal of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const coupon = makeCouponFixture({ code: 'PCTNONFIN', type: CouponType.PERCENTAGE, value: badVal });
        await assert.rejects(() => new Coupon(coupon).validate());

        const check = validateCouponRules(coupon, 3500);
        assert.equal(check.valid, false, `Expected validator rejection for ${badVal}`);
        assert.equal(check.discountAmount, 0);

        assert.equal(calculateCouponDiscount(3500, coupon), 0);
      }
    });

    await test('I6: Maximum discount cap (maxDiscountAmount) enforced across validator and pricing', () => {
      const coupon = makeCouponFixture({
        code: 'PCTCAP',
        type: CouponType.PERCENTAGE,
        value: 50,
        maxDiscountAmount: 1000,
      });
      const check = validateCouponRules(coupon, 4000);
      assert.equal(check.valid, true);
      assert.equal(check.discountAmount, 1000);

      const totals = calculateOrderTotals([{ price: 4000, quantity: 1 }], 'Lahore', 800, coupon);
      assert.equal(totals.discountAmount, 1000);
      assert.equal(totals.taxAmount, Math.round(3000 * 0.17));
    });

    await test('I7: Percentage discount never exceeds eligible subtotal (including odd/boundary values)', () => {
      for (const subtotal of [0, 1, 99, 333, 1999, 5000]) {
        for (const pct of [0, 33.33, 50, 99.99, 100]) {
          const coupon = makeCouponFixture({ type: CouponType.PERCENTAGE, value: pct });
          const d = calculateCouponDiscount(subtotal, coupon);
          assert.ok(d >= 0 && d <= subtotal, `discount ${d} out of [0, ${subtotal}] for ${pct}%`);
          const v = validateCouponRules(coupon, subtotal);
          assert.equal(v.valid, true);
          assert.equal(v.discountAmount, d);
        }
      }
    });

    await test('I8: Fixed coupon exceeding subtotal is capped at subtotal and schema still allows FIXED > 100', async () => {
      const fixedCoupon = makeCouponFixture({ code: 'FIX5000', type: CouponType.FIXED, value: 5000 });
      await new Coupon(fixedCoupon).validate();

      const check = validateCouponRules(fixedCoupon, 3000);
      assert.equal(check.valid, true);
      assert.equal(check.discountAmount, 3000);

      const totals = calculateOrderTotals([{ price: 3000, quantity: 1 }], 'Lahore', 800, fixedCoupon);
      assert.equal(totals.discountAmount, 3000);
      assert.equal(totals.taxAmount, 0);
      assert.equal(totals.totalAmount, totals.shippingCharges);
    });

    await test('I9: Free-shipping coupon behavior remains unchanged (0 discount, 0 shipping when eligible)', async () => {
      const shipCoupon = makeCouponFixture({
        code: 'FREESHIP',
        type: CouponType.FREE_SHIPPING,
        value: 0,
        minOrderAmount: 1000,
      });
      await new Coupon(shipCoupon).validate();

      const check = validateCouponRules(shipCoupon, 3000);
      assert.equal(check.valid, true);
      assert.equal(check.discountAmount, 0);

      const withoutCoupon = calculateOrderTotals([{ price: 3000, quantity: 1 }], 'Bajaur', 800, null);
      const withCoupon = calculateOrderTotals([{ price: 3000, quantity: 1 }], 'Bajaur', 800, shipCoupon);
      assert.ok(withoutCoupon.shippingCharges > 0);
      assert.equal(withCoupon.shippingCharges, 0);
      assert.equal(withCoupon.discountAmount, 0);
    });

    await test('I10: MockDb and MongoDB checkout pricing & invalid-percentage rejection match, and Coupon pre-update rejects >100%', async () => {
      const origSession = mockNextAuthSession;
      const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      const origGetClient = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
      const origStartSession = mongoose.startSession;
      const origCouponFindOne = Coupon.findOne;
      const origCouponFindOneAndUpdate = Coupon.findOneAndUpdate;
      const origProductFind = Product.find;
      const origProductFindById = Product.findById;
      const origProductFindOneAndUpdate = Product.findOneAndUpdate;
      const origOrderFindOne = Order.findOne;
      const origOrderCount = Order.countDocuments;
      const origOrderCreate = Order.create;
      const origUsageCount = CouponUsage.countDocuments;
      const origUsageFind = CouponUsage.find;
      const origUsageCreate = CouponUsage.create;
      const origNextAuthSecret = process.env.NEXTAUTH_SECRET;
      process.env.NEXTAUTH_SECRET = 'offline-test-only-signing-key-32-bytes';

      try {
        // Test pre-update hook rejects invalid combined & partial percentage updates
        const origModelExists = Coupon.exists;
        await assert.rejects(
          () => Coupon.updateOne({ _id: new Types.ObjectId() }, { $set: { type: CouponType.PERCENTAGE, value: 150 } }),
          /between 0 and 100/i
        );
        Coupon.exists = (() => ({
          session: async () => ({ _id: new Types.ObjectId() }),
        })) as unknown as typeof Coupon.exists;
        await assert.rejects(
          () => Coupon.updateOne({ _id: new Types.ObjectId() }, { $set: { value: 120 } }),
          /between 0 and 100/i
        );
        await assert.rejects(
          () => Coupon.updateOne({ _id: new Types.ObjectId() }, { $set: { type: CouponType.PERCENTAGE } }),
          /between 0 and 100/i
        );
        Coupon.exists = origModelExists;

        // Compare MockDb checkout vs MongoDB checkout pricing & rejection
        const prodSku = `I10-SKU-${Date.now()}`;
        const mockProd = MockDb.addProduct({
          name: 'I10 Test Shoe',
          slug: `i10-shoe-${Date.now()}`,
          description: 'Test',
          category: 'men',
          brand: 'ox',
          price: 3500,
          stock: 20,
          weight: 800,
          images: [],
          sizes: ['41'],
          colors: ['Black'],
          sku: prodSku,
          variants: [{ size: '41', color: 'Black', sku: prodSku, stock: 20, price: 3500 }],
          isActive: true,
        });

        const scenarios: Array<{ code: string; type: CouponType; value: number; maxDiscountAmount?: number; expectOk: boolean }> = [
          { code: `I10P100`, type: CouponType.PERCENTAGE, value: 100, expectOk: true },
          { code: `I10PCAP`, type: CouponType.PERCENTAGE, value: 50, maxDiscountAmount: 1000, expectOk: true },
          { code: `I10FIX`, type: CouponType.FIXED, value: 5000, expectOk: true },
          { code: `I10SHIP`, type: CouponType.FREE_SHIPPING, value: 0, expectOk: true },
          { code: `I10BAD101`, type: CouponType.PERCENTAGE, value: 101, expectOk: false },
          { code: `I10BAD150`, type: CouponType.PERCENTAGE, value: 150, expectOk: false },
          { code: `I10BADNEG`, type: CouponType.PERCENTAGE, value: -5, expectOk: false },
          { code: `I10BADNAN`, type: CouponType.PERCENTAGE, value: Number.NaN, expectOk: false },
        ];

        for (const sc of scenarios) {
          MockDb.addCoupon({
            code: sc.code,
            type: sc.type,
            value: sc.value,
            minOrderAmount: 0,
            maxDiscountAmount: sc.maxDiscountAmount,
            usageLimit: 100,
            usedCount: 0,
            perUserLimit: 10,
            applicableCategories: [],
            applicableBrands: [],
            isFirstOrderOnly: false,
            startsAt: new Date(Date.now() - 60_000),
            expiresAt: new Date(Date.now() + 86_400_000),
            isActive: true,
          });
        }

        const expectedPricing = (sc: (typeof scenarios)[number]) =>
          calculateOrderTotals([{ price: 3500, quantity: 1 }], 'Bajaur', 800, {
            type: sc.type,
            value: sc.value,
            minOrderAmount: 0,
            maxDiscountAmount: sc.maxDiscountAmount,
          });

        const baseCheckout = (code: string, suffix: string) => ({
          items: [
            {
              productId: mockProd._id.toString(),
              variantSku: prodSku,
              size: '41',
              color: 'Black',
              quantity: 1,
            },
          ],
          checkoutData: {
            shippingAddress: {
              fullName: 'I10 Buyer',
              phone: '+923001234599',
              address: 'Khar',
              street: 'Khar',
              city: 'Bajaur',
              postalCode: '18500',
            },
            guestEmail: `i10-${suffix}@ox.test`,
            paymentMethod: PaymentMethod.COD,
            couponCode: code,
            idempotencyKey: `idem-i10-${suffix}-${Date.now()}`,
          },
        });

        // 1. MockDb checkout results
        mockNextAuthSession = null;
        delete process.env.MONGODB_URI;
        Object.defineProperty(mongoose.connection, 'readyState', { value: 0, configurable: true });

        const mockResults = new Map<string, { ok: boolean; discountAmount?: number; taxAmount?: number; shippingCharges?: number; totalAmount?: number }>();
        for (const sc of scenarios) {
          const res = await orderActions.createOrder(baseCheckout(sc.code, `mock-${sc.code}`));
          assert.equal(res.success, sc.expectOk, `MockDb ${sc.code} expected success=${sc.expectOk}`);
          if (res.success) {
            const ord = res.data.order;
            const exp = expectedPricing(sc);
            assert.equal(ord.discountAmount, exp.discountAmount);
            assert.equal(ord.taxAmount, exp.taxAmount);
            assert.equal(ord.shippingCharges, exp.shippingCharges);
            assert.equal(ord.totalAmount, exp.totalAmount);
            mockResults.set(sc.code, {
              ok: true,
              discountAmount: ord.discountAmount,
              taxAmount: ord.taxAmount,
              shippingCharges: ord.shippingCharges,
              totalAmount: ord.totalAmount,
            });
          } else {
            mockResults.set(sc.code, { ok: false });
          }
        }

        // 2. MongoDB checkout results (mocked transaction)
        resetTransactionTopologyCache();
        process.env.MONGODB_URI = 'mongodb://offline-mock.invalid/test';
        Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
        Object.defineProperty(mongoose.connection, 'getClient', {
          value: () => ({
            topology: {
              description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
            },
          }),
          configurable: true,
        });
        mongoose.startSession = (async () => {
          let active = false;
          return {
            inTransaction: () => active,
            startTransaction: () => {
              active = true;
            },
            commitTransaction: async () => {
              active = false;
            },
            abortTransaction: async () => {
              active = false;
            },
            endSession: async () => undefined,
          };
        }) as unknown as typeof mongoose.startSession;

        const dbProduct = {
          _id: mockProd._id,
          name: 'I10 Test Shoe',
          price: 3500,
          stock: 20,
          weight: 800,
          category: 'men',
          brand: 'ox',
          images: [],
          sku: prodSku,
          variants: [{ _id: new Types.ObjectId(), size: '41', color: 'Black', sku: prodSku, stock: 20 }],
          isActive: true,
        };
        Product.find = (async () => [dbProduct]) as unknown as typeof Product.find;
        Product.findById = (() => ({
          session: () => ({ lean: async () => dbProduct }),
          lean: async () => dbProduct,
        })) as unknown as typeof Product.findById;
        Product.findOneAndUpdate = (async () => ({ ...dbProduct })) as unknown as typeof Product.findOneAndUpdate;
        Order.findOne = (() => ({ lean: async () => null })) as unknown as typeof Order.findOne;
        Order.countDocuments = (async () => 0) as unknown as typeof Order.countDocuments;
        Order.create = (async (docs: Array<Record<string, unknown>>) => [
          { _id: new Types.ObjectId(), ...docs[0] },
        ]) as unknown as typeof Order.create;
        CouponUsage.countDocuments = (async () => 0) as unknown as typeof CouponUsage.countDocuments;
        CouponUsage.find = (() => ({
          select: () => ({
            session: () => ({ lean: async () => [] }),
          }),
        })) as unknown as typeof CouponUsage.find;
        CouponUsage.create = (async (docs: Array<Record<string, unknown>>) => [
          { _id: new Types.ObjectId(), ...docs[0] },
        ]) as unknown as typeof CouponUsage.create;

        for (const sc of scenarios) {
          const couponDoc = makeCouponFixture({
            code: sc.code,
            type: sc.type,
            value: sc.value,
            maxDiscountAmount: sc.maxDiscountAmount,
            perUserLimit: 10,
          });
          Coupon.findOne = (async () => couponDoc) as unknown as typeof Coupon.findOne;
          Coupon.findOneAndUpdate = (async () => couponDoc) as unknown as typeof Coupon.findOneAndUpdate;

          const res = await orderActions.createOrder(baseCheckout(sc.code, `db-${sc.code}`));
          assert.equal(res.success, sc.expectOk, `MongoDB ${sc.code} expected success=${sc.expectOk}`);
          const mockRes = mockResults.get(sc.code);
          assert.equal(res.success, mockRes?.ok);
          if (res.success && mockRes?.ok) {
            const ord = res.data.order;
            assert.equal(ord.discountAmount, mockRes.discountAmount, `discount mismatch for ${sc.code}`);
            assert.equal(ord.taxAmount, mockRes.taxAmount, `tax mismatch for ${sc.code}`);
            assert.equal(ord.shippingCharges, mockRes.shippingCharges, `shipping mismatch for ${sc.code}`);
            assert.equal(ord.totalAmount, mockRes.totalAmount, `total mismatch for ${sc.code}`);
          }
        }
      } finally {
        mockNextAuthSession = origSession;
        delete process.env.MONGODB_URI;
        if (origNextAuthSecret === undefined) delete process.env.NEXTAUTH_SECRET;
        else process.env.NEXTAUTH_SECRET = origNextAuthSecret;
        Coupon.findOne = origCouponFindOne;
        Coupon.findOneAndUpdate = origCouponFindOneAndUpdate;
        Product.find = origProductFind;
        Product.findById = origProductFindById;
        Product.findOneAndUpdate = origProductFindOneAndUpdate;
        Order.findOne = origOrderFindOne;
        Order.countDocuments = origOrderCount;
        Order.create = origOrderCreate;
        CouponUsage.countDocuments = origUsageCount;
        CouponUsage.find = origUsageFind;
        CouponUsage.create = origUsageCreate;
        mongoose.startSession = origStartSession;
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
        if (origGetClient) Object.defineProperty(mongoose.connection, 'getClient', origGetClient);
        else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
        resetTransactionTopologyCache();
      }
    });

    await test('I11: Coupon update-path integrity (FIXED/PERCENTAGE partial, direct, findByIdAndUpdate, runValidators, unsafe ops, pipeline, updateMany, usedCount $inc)', async () => {
      const origSession = mockNextAuthSession;
      const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      const origUserFindById = User.findById;
      const origCouponExists = Coupon.exists;
      const origCouponFindOne = Coupon.findOne;
      const origCouponFindByIdAndUpdate = Coupon.findByIdAndUpdate;
      const origColUpdateOne = Coupon.collection.updateOne;
      const origColUpdateMany = Coupon.collection.updateMany;
      const origColFindOneAndUpdate = Coupon.collection.findOneAndUpdate;

      const adminId = new Types.ObjectId().toHexString();
      const fixedId = new Types.ObjectId();
      const pctId = new Types.ObjectId();
      const badFixedId = new Types.ObjectId();
      const mixedDocs: Array<Record<string, unknown>> = [
        { _id: fixedId, code: 'FIX1', type: CouponType.FIXED, value: 300, isActive: true, usedCount: 0 },
        { _id: pctId, code: 'PCT1', type: CouponType.PERCENTAGE, value: 20, isActive: true, usedCount: 0 },
        { _id: badFixedId, code: 'FIX2', type: CouponType.FIXED, value: 500, isActive: true, usedCount: 0 },
      ];

      let existsCalls = 0;
      let findOneCalls = 0;
      let lastUpdateOneFilter: Record<string, unknown> | null = null;
      let lastUpdateManyFilter: Record<string, unknown> | null = null;
      let lastFindOneAndUpdateFilter: Record<string, unknown> | null = null;

      const matchesSimplePredicate = (doc: Record<string, unknown>, cond: Record<string, unknown>): boolean => {
        for (const [k, v] of Object.entries(cond)) {
          if (k === '$and' && Array.isArray(v)) {
            if (!v.every((sub) => matchesSimplePredicate(doc, sub as Record<string, unknown>))) return false;
            continue;
          }
          if (k === '$nor' && Array.isArray(v)) {
            if (v.some((sub) => matchesSimplePredicate(doc, sub as Record<string, unknown>))) return false;
            continue;
          }
          if (v && typeof v === 'object' && !(v instanceof Types.ObjectId)) {
            const ops = v as Record<string, unknown>;
            const dv = doc[k];
            if ('$in' in ops && Array.isArray(ops.$in) && !ops.$in.includes(dv)) return false;
            if ('$ne' in ops && dv === ops.$ne) return false;
            if ('$type' in ops && ops.$type === 'number' && typeof dv !== 'number') return false;
            if ('$gte' in ops && (typeof dv !== 'number' || !Number.isFinite(dv) || dv < (ops.$gte as number))) return false;
            if ('$lte' in ops && (typeof dv !== 'number' || !Number.isFinite(dv) || dv > (ops.$lte as number))) return false;
            continue;
          }
          if (v instanceof Types.ObjectId && doc[k] instanceof Types.ObjectId) {
            if (!(doc[k] as Types.ObjectId).equals(v)) return false;
            continue;
          }
          if (doc[k] !== v) return false;
        }
        return true;
      };

      try {
        process.env.MONGODB_URI = 'mongodb://offline-mock.invalid/test';
        Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });

        Coupon.exists = ((filter: Record<string, unknown>) => ({
          session: async () => {
            existsCalls++;
            const hit = mixedDocs.find((d) => matchesSimplePredicate(d, filter));
            return hit ? { _id: hit._id } : null;
          },
        })) as unknown as typeof Coupon.exists;
        Coupon.findOne = (() => {
          findOneCalls++;
          throw new Error('Coupon.findOne should not be called by pre-update hook');
        }) as unknown as typeof Coupon.findOne;

        Coupon.collection.updateOne = (async (filter: Record<string, unknown>) => {
          lastUpdateOneFilter = filter;
          return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
        }) as unknown as typeof Coupon.collection.updateOne;
        Coupon.collection.updateMany = (async (filter: Record<string, unknown>) => {
          lastUpdateManyFilter = filter;
          return { acknowledged: true, matchedCount: 1, modifiedCount: 1, upsertedCount: 0, upsertedId: null };
        }) as unknown as typeof Coupon.collection.updateMany;
        Coupon.collection.findOneAndUpdate = (async (filter: Record<string, unknown>) => {
          lastFindOneAndUpdateFilter = filter;
          return { _id: fixedId, type: CouponType.FIXED, value: 300, usedCount: 1 };
        }) as unknown as typeof Coupon.collection.findOneAndUpdate;

        // 1. Existing FIXED coupon: value-only update (> 100) allowed via $set & direct, with atomic $ne PERCENTAGE guard
        lastUpdateOneFilter = null;
        await Coupon.updateOne({ _id: fixedId }, { $set: { value: 750 } });
        assert.ok(lastUpdateOneFilter !== null);
        assert.ok('$and' in (lastUpdateOneFilter as Record<string, unknown>), 'Expected $and atomic guard on FIXED value-only $set update');
        assert.deepEqual(((lastUpdateOneFilter as Record<string, unknown>).$and as unknown[])[1], { type: { $ne: CouponType.PERCENTAGE } });

        lastUpdateOneFilter = null;
        await Coupon.updateOne({ _id: fixedId }, { value: 800 });
        assert.ok(lastUpdateOneFilter !== null && '$and' in (lastUpdateOneFilter as Record<string, unknown>));

        // 2. Existing PERCENTAGE coupon: value-only update to 101 rejected via $set, direct, and findByIdAndUpdate
        await assert.rejects(
          () => Coupon.updateOne({ _id: pctId }, { $set: { value: 101 } }),
          /between 0 and 100/i
        );
        await assert.rejects(
          () => Coupon.updateOne({ _id: pctId }, { value: 101 }),
          /between 0 and 100/i
        );
        await assert.rejects(
          () => Coupon.findByIdAndUpdate(pctId, { $set: { value: 101 } }, { new: true, runValidators: true }),
          /between 0 and 100/i
        );

        // 3. Existing PERCENTAGE coupon: change type to FIXED allowed via $set & direct with ZERO DB lookup
        const beforePctToFix = existsCalls;
        await Coupon.updateOne({ _id: pctId }, { $set: { type: CouponType.FIXED } });
        await Coupon.updateOne({ _id: pctId }, { type: CouponType.FIXED });
        assert.equal(existsCalls, beforePctToFix, 'PERCENTAGE -> FIXED must not trigger exists() lookup');

        // 4. FIXED -> FIXED with value > 100 allowed
        await Coupon.updateOne({ _id: fixedId }, { $set: { type: CouponType.FIXED, value: 900 } });

        // 5. Existing FIXED (value 500) -> PERCENTAGE rejected via $set & direct
        await assert.rejects(
          () => Coupon.updateOne({ _id: badFixedId }, { $set: { type: CouponType.PERCENTAGE } }),
          /between 0 and 100/i
        );
        await assert.rejects(
          () => Coupon.updateOne({ _id: badFixedId }, { type: CouponType.PERCENTAGE }),
          /between 0 and 100/i
        );

        // 6. Unsafe update operators targeting type or value rejected with ZERO DB reads
        const beforeUnsafe = existsCalls;
        const unsafeUpdates: Array<Record<string, unknown>> = [
          { $inc: { value: 200 } },
          { $mul: { value: 10 } },
          { $min: { value: 50 } },
          { $max: { value: 500 } },
          { $unset: { value: '' } },
          { $unset: { type: '' } },
          { $setOnInsert: { value: 150 } },
          { $setOnInsert: { type: CouponType.PERCENTAGE } },
          { $rename: { value: 'oldValue' } },
          { $rename: { otherField: 'value' } },
          { $rename: { type: 'oldType' } },
          { $rename: { otherField: 'type' } },
        ];
        for (const badUpdate of unsafeUpdates) {
          await assert.rejects(
            () => Coupon.updateOne({ _id: pctId }, badUpdate),
            /Unsupported coupon update operator/i,
            `Expected rejection for ${JSON.stringify(badUpdate)}`
          );
        }
        assert.equal(existsCalls, beforeUnsafe, 'Unsafe operators must be rejected without DB reads');

        // 7. Aggregation-pipeline updates rejected with ZERO DB reads
        const beforePipe = existsCalls;
        const pipelineUpdates: Array<Array<Record<string, unknown>>> = [
          [{ $set: { value: 150 } }],
          [{ $set: { type: CouponType.PERCENTAGE } }],
          [{ $set: { isActive: false } }],
        ];
        for (const pipe of pipelineUpdates) {
          assert.throws(
            () => Coupon.updateOne({ _id: pctId }, pipe),
            /updatePipeline/i
          );
          await assert.rejects(
            () => Coupon.updateOne({ _id: pctId }, pipe, { updatePipeline: true }),
            /Aggregation-pipeline updates are not permitted/i
          );
          await assert.rejects(
            () => Coupon.updateMany({ isActive: true }, pipe, { updatePipeline: true }),
            /Aggregation-pipeline updates are not permitted/i
          );
        }
        assert.equal(existsCalls, beforePipe, 'Pipeline updates must be rejected without DB reads');

        // 8. Mixed-document updateMany cannot bypass bounds (and preserves caller's type filter via $and)
        await assert.rejects(
          () => Coupon.updateMany({ isActive: true, type: { $in: [CouponType.FIXED, CouponType.PERCENTAGE] } }, { $set: { value: 150 } }),
          /between 0 and 100/i
        );
        await assert.rejects(
          () => Coupon.updateMany({ isActive: true }, { $set: { type: CouponType.PERCENTAGE } }),
          /between 0 and 100/i
        );

        // Single-valid updateMany (only FIXED docs) passes and applies $and atomic guard
        lastUpdateManyFilter = null;
        await Coupon.updateMany({ _id: fixedId }, { $set: { value: 450 } });
        assert.ok(lastUpdateManyFilter !== null && '$and' in (lastUpdateManyFilter as Record<string, unknown>));

        // 9. Checkout { $inc: { usedCount: 1 } } passes through unmocked pre-update hook with ZERO exists/findOne reads
        const beforeUsedCount = existsCalls;
        lastFindOneAndUpdateFilter = null;
        await Coupon.findOneAndUpdate(
          { _id: pctId, isActive: true },
          { $inc: { usedCount: 1 } },
          { returnDocument: 'after' }
        );
        assert.equal(existsCalls, beforeUsedCount, 'usedCount $inc must not trigger exists() lookup');
        assert.equal(findOneCalls, 0, 'usedCount $inc must not trigger findOne() lookup');
        assert.ok(lastFindOneAndUpdateFilter !== null && !('$and' in (lastFindOneAndUpdateFilter as Record<string, unknown>)));

        // 10. updateCoupon admin server action passes runValidators: true to Coupon.findByIdAndUpdate
        mockNextAuthSession = {
          user: { id: adminId, role: UserRole.SUPER_ADMIN, name: 'SA', email: 'sa@ox.test', isEmailVerified: true },
        };
        User.findById = (() => ({
          select: () => ({
            lean: async () => ({
              _id: new Types.ObjectId(adminId),
              role: UserRole.SUPER_ADMIN,
              isActive: true,
              isDeleted: false,
              tokenVersion: 0,
            }),
          }),
        })) as unknown as typeof User.findById;

        let capturedOptions: Record<string, unknown> | undefined;
        Coupon.findByIdAndUpdate = ((_id: unknown, _update: unknown, options: Record<string, unknown>) => {
          capturedOptions = options;
          return { lean: async () => ({ _id: fixedId, code: 'FIX1', type: CouponType.FIXED, value: 400 }) };
        }) as unknown as typeof Coupon.findByIdAndUpdate;

        const couponActions = await import('../actions/coupon.actions');
        const updateRes = await couponActions.updateCoupon(fixedId.toHexString(), { value: 400 });
        assert.equal(updateRes.success, true, 'updateCoupon should succeed for valid FIXED value update');
        assert.equal(capturedOptions?.runValidators, true, 'updateCoupon must pass runValidators: true');
      } finally {
        mockNextAuthSession = origSession;
        User.findById = origUserFindById;
        Coupon.exists = origCouponExists;
        Coupon.findOne = origCouponFindOne;
        Coupon.findByIdAndUpdate = origCouponFindByIdAndUpdate;
        Coupon.collection.updateOne = origColUpdateOne;
        Coupon.collection.updateMany = origColUpdateMany;
        Coupon.collection.findOneAndUpdate = origColFindOneAndUpdate;
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
        delete process.env.MONGODB_URI;
      }
    });

    await test('I12: Delivered-order full REFUNDED triggers referral clawback + coupon deactivation + actorId; PARTIALLY_REFUNDED does not', async () => {
      const orderId = new Types.ObjectId();
      const adminId = new Types.ObjectId().toHexString();
      const referrerId = new Types.ObjectId();
      const refereeId = new Types.ObjectId();
      const refId = new Types.ObjectId();

      const origSession = mockNextAuthSession;
      const origReadyState = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      const origGetClient = Object.getOwnPropertyDescriptor(mongoose.connection, 'getClient');
      const origStartSession = mongoose.startSession;
      const origUserFindById = User.findById;
      const origUserFindOneAndUpdate = User.findOneAndUpdate;
      const origOrderFindById = Order.findById;
      const origOrderFindOneAndUpdate = Order.findOneAndUpdate;
      const origReferralFindOne = Referral.findOne;
      const origWalletTxFindOne = WalletTransaction.findOne;
      const origWalletTxCreate = WalletTransaction.create;
      const origWalletTxFindOneAndUpdate = WalletTransaction.findOneAndUpdate;
      const origCouponUpdateMany = Coupon.updateMany;
      const origNotifCreate = Notification.create;

      let dbOrder: Record<string, unknown> = {
        _id: orderId,
        orderNumber: 'OX-2026-I1201',
        userId: refereeId,
        status: OrderStatus.DELIVERED,
        paymentStatus: PaymentStatus.PAID,
        isRestocked: false,
        orderItems: [],
        version: 1,
      };
      let referrerBalance = 200;
      let refStatus: ReferralStatus = ReferralStatus.APPROVED;
      let couponActive = true;
      let cancelReads = 0;
      let pendingCancelledFilter: Record<string, unknown> | null = null;
      let createdClawbackDesc = '';
      let couponUpdateFilter: Record<string, unknown> | null = null;
      let couponUpdatePayload: Record<string, unknown> | null = null;
      let walletTxCallCount = 0;

      const makeThenable = <T>(val: T) => ({
        select: () => makeThenable(val),
        session: () => makeThenable(val),
        lean: async () => val,
        then: <R1 = T, R2 = never>(
          onFulfilled?: ((v: T) => R1 | PromiseLike<R1>) | null,
          onRejected?: ((e: unknown) => R2 | PromiseLike<R2>) | null
        ) => Promise.resolve(val).then(onFulfilled, onRejected),
      });

      resetTransactionTopologyCache();
      process.env.MONGODB_URI = 'mongodb://offline-mock.invalid/test';
      mockNextAuthSession = {
        user: { id: adminId, role: UserRole.SUPER_ADMIN, name: 'I12 SA', email: 'i12sa@ox.test', isEmailVerified: true },
      };
      Object.defineProperty(mongoose.connection, 'readyState', { value: 1, configurable: true });
      Object.defineProperty(mongoose.connection, 'getClient', {
        value: () => ({
          topology: {
            description: { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 },
          },
        }),
        configurable: true,
      });
      mongoose.startSession = (async () => {
        let active = false;
        return {
          inTransaction: () => active,
          startTransaction: () => {
            active = true;
          },
          commitTransaction: async () => {
            active = false;
          },
          abortTransaction: async () => {
            active = false;
          },
          endSession: async () => undefined,
        };
      }) as unknown as typeof mongoose.startSession;

      User.findById = ((id: unknown) => {
        if (String(id) === adminId) {
          return makeThenable({
            _id: new Types.ObjectId(adminId),
            role: UserRole.SUPER_ADMIN,
            isDeleted: false,
            isActive: true,
          });
        }
        return makeThenable({ _id: referrerId, walletBalance: referrerBalance });
      }) as unknown as typeof User.findById;
      User.findOneAndUpdate = ((_filter: Record<string, unknown>, update: { $inc?: { walletBalance?: number } }) => {
        const before = referrerBalance;
        referrerBalance += Number(update.$inc?.walletBalance ?? 0);
        return makeThenable({ _id: referrerId, walletBalance: before });
      }) as unknown as typeof User.findOneAndUpdate;
      Order.findById = (() => makeThenable({ ...dbOrder })) as unknown as typeof Order.findById;
      Order.findOneAndUpdate = ((
        filter: Record<string, unknown>,
        update: { $set?: Record<string, unknown>; $inc?: { version?: number } }
      ) => {
        if (filter.status !== dbOrder.status || filter.paymentStatus !== dbOrder.paymentStatus) {
          return makeThenable(null);
        }
        if (update.$set) dbOrder = { ...dbOrder, ...update.$set };
        if (update.$inc?.version) dbOrder = { ...dbOrder, version: Number(dbOrder.version ?? 0) + update.$inc.version };
        return makeThenable({ ...dbOrder });
      }) as unknown as typeof Order.findOneAndUpdate;
      Referral.findOne = (() => {
        cancelReads++;
        const doc = {
          _id: refId,
          referrerId,
          refereeId,
          orderId,
          rewardAmount: 200,
          status: refStatus,
          save: async function (this: { status: ReferralStatus }) {
            refStatus = this.status;
            return this;
          },
        };
        return makeThenable(doc);
      }) as unknown as typeof Referral.findOne;
      WalletTransaction.findOne = (() => makeThenable(null)) as unknown as typeof WalletTransaction.findOne;
      WalletTransaction.create = (async (docs: Array<{ description?: string }>) => {
        walletTxCallCount++;
        createdClawbackDesc = String(docs[0]?.description || '');
        return [{ _id: new Types.ObjectId(), ...docs[0] }];
      }) as unknown as typeof WalletTransaction.create;
      WalletTransaction.findOneAndUpdate = ((filter: Record<string, unknown>) => {
        pendingCancelledFilter = filter;
        return makeThenable(null);
      }) as unknown as typeof WalletTransaction.findOneAndUpdate;
      Coupon.updateMany = ((filter: Record<string, unknown>, update: Record<string, unknown>) => {
        couponUpdateFilter = filter;
        couponUpdatePayload = update;
        couponActive = false;
        return makeThenable({ acknowledged: true, matchedCount: 1, modifiedCount: 1 });
      }) as unknown as typeof Coupon.updateMany;
      Notification.create = (async () => ({ _id: new Types.ObjectId() })) as unknown as typeof Notification.create;

      try {
        // 1. PARTIALLY_REFUNDED on DELIVERED must NOT trigger referral clawback
        const partialRes = await orderActions.updateOrderStatus(orderId.toHexString(), {
          paymentStatus: PaymentStatus.PARTIALLY_REFUNDED,
        });
        assert.equal(partialRes.success, true);
        assert.equal(cancelReads, 0, 'PARTIALLY_REFUNDED must not invoke cancelReferralInternal');
        assert.equal(refStatus, ReferralStatus.APPROVED);
        assert.equal(referrerBalance, 200);
        assert.equal(couponActive, true);
        assert.equal(walletTxCallCount, 0);

        // 2. Full REFUNDED on DELIVERED MUST claw back, deactivate coupon, use canonical REF-, and record actorId
        const fullRes = await orderActions.updateOrderStatus(orderId.toHexString(), {
          paymentStatus: PaymentStatus.REFUNDED,
        });
        assert.equal(fullRes.success, true);
        assert.equal(dbOrder.paymentStatus, PaymentStatus.REFUNDED);
        assert.equal(cancelReads, 1, 'Full REFUNDED on DELIVERED must invoke cancelReferralInternal once');
        assert.equal(refStatus, ReferralStatus.CANCELLED);
        assert.equal(referrerBalance, 0);
        assert.equal(couponActive, false);
        assert.equal(walletTxCallCount, 1);
        assert.ok(createdClawbackDesc.includes(`(Actor: ${adminId})`), 'Clawback description must include authenticated actorId');
        assert.deepEqual(couponUpdateFilter, {
          assignedUserId: refereeId,
          isReferralReward: true,
          isActive: true,
        });
        assert.deepEqual(couponUpdatePayload, { $set: { isActive: false } });
        assert.deepEqual(pendingCancelledFilter, {
          userId: referrerId,
          referenceId: `REF-${refId.toString()}`,
          type: 'credit',
          status: TransactionStatus.PENDING,
        });
      } finally {
        mockNextAuthSession = origSession;
        delete process.env.MONGODB_URI;
        User.findById = origUserFindById;
        User.findOneAndUpdate = origUserFindOneAndUpdate;
        Order.findById = origOrderFindById;
        Order.findOneAndUpdate = origOrderFindOneAndUpdate;
        Referral.findOne = origReferralFindOne;
        WalletTransaction.findOne = origWalletTxFindOne;
        WalletTransaction.create = origWalletTxCreate;
        WalletTransaction.findOneAndUpdate = origWalletTxFindOneAndUpdate;
        Coupon.updateMany = origCouponUpdateMany;
        Notification.create = origNotifCreate;
        mongoose.startSession = origStartSession;
        if (origReadyState) Object.defineProperty(mongoose.connection, 'readyState', origReadyState);
        else delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
        if (origGetClient) Object.defineProperty(mongoose.connection, 'getClient', origGetClient);
        else delete (mongoose.connection as unknown as Record<string, unknown>).getClient;
        resetTransactionTopologyCache();
      }
    });
  } finally {
    moduleRuntime._load = origLoad;
    if (savedAllowMockAuth === undefined) delete process.env.ALLOW_OFFLINE_MOCK_AUTH;
    else process.env.ALLOW_OFFLINE_MOCK_AUTH = savedAllowMockAuth;
    if (savedMongoUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = savedMongoUri;
    if (savedNodeEnv === undefined) delete (process.env as Record<string, string | undefined>).NODE_ENV;
    else (process.env as Record<string, string | undefined>).NODE_ENV = savedNodeEnv;
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error('Unhandled test error:', err);
  process.exit(1);
});
