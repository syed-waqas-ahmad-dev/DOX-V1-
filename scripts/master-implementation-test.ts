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
  migrationRegistry,
  validateMigrationOptions,
  type RunMigrationsOptions,
} from '../lib/db/migrate';
import { parseMigrationCliArgs } from './run-migrations';
import {
  executeWithOptionalTransaction,
  resetTransactionTopologyCache,
  TransactionUnavailableError,
  isTransientTransactionError,
  isUnknownCommitResultError,
  addCreditInternal,
  deductCreditInternal,
} from '../lib/services/wallet.service';
import Module from 'node:module';
import {
  buildOrderSnapshotRestoreUpdate,
  canAssignOrderStatus,
  canReassignAssignment,
  canUnassignAssignment,
  evaluateDeliveryCompletionCod,
  isCityCompatible,
  isOrderBlockedFromDispatchQueue,
} from '../lib/delivery-lifecycle';
import { matchesIdempotencyRequestIntent } from '../lib/order-idempotency';
import { checkoutOrderSchema } from '../lib/validators';
import {
  CodCollectionStatus,
  DeliveryAssignmentEndReason,
  DeliveryAssignmentStatus,
  DeliveryPartnerStatus,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  UserRole,
} from '../types';
import { User } from '../models/User';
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

  await test('A4: Migration registry includes steps 005, 007, 008, 009 with dryRun handlers', () => {
    for (const name of [
      '005_create_order_idempotency_index',
      '007_create_rider_ledger_indexes',
      '008_create_order_verification_token_partial_index',
      '009_create_delivery_assignment_active_unique_index',
    ]) {
      const step = migrationRegistry.find((s) => s.name === name);
      assert.ok(step, `Missing migration step ${name}`);
      assert.equal(typeof step.dryRun, 'function', `Step ${name} must define dryRun`);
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
    ]);
    assert.equal(parsedStep.onlyStep, '008_create_order_verification_token_partial_index');
    assert.equal(parsedStep.dryRun, true);
  });

  await test('A6: Production migration without --confirm-production and --expected-db fails closed', () => {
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
        /Production migration blocked/i
      );
      assert.doesNotThrow(() =>
        validateMigrationOptions({
          onlyStep: '009_create_delivery_assignment_active_unique_index',
          dryRun: true,
        })
      );
      assert.doesNotThrow(() =>
        validateMigrationOptions({
          onlyStep: '009_create_delivery_assignment_active_unique_index',
          dryRun: false,
          confirmProduction: true,
          expectedDb: 'oxshoes_prod',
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
    const step005 = migrationRegistry.find((s) => s.name === '005_create_order_idempotency_index')!;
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
      await assert.rejects(() => step005.dryRun!(), /IndexOptionsConflict/i);
      assert.equal(dropped, false, 'Must NEVER drop existing conflicting index');
    } finally {
      Order.collection.indexes = origIndexes;
      Order.collection.dropIndex = origDrop;
    }
  });

  await test('A8: Step 009 fails closed on duplicate active/legacy orderId assignments', async () => {
    const step009 = migrationRegistry.find(
      (s) => s.name === '009_create_delivery_assignment_active_unique_index'
    )!;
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
      await assert.rejects(() => step009.dryRun!(), /multiple active\/legacy assignments/i);
    } finally {
      DeliveryAssignment.collection.indexes = origIndexes;
      DeliveryAssignment.countDocuments = origCount;
      DeliveryAssignment.aggregate = origAgg;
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
