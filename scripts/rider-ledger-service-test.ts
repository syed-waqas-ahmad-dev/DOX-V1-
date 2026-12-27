/**
 * @file scripts/rider-ledger-service-test.ts
 * @description Strictly OFFLINE unit + mocked-transaction test suite for F-05 Phase 2B
 * (`lib/services/rider-ledger.service.ts` and `lib/error-handler.ts`).
 *
 * IMPORTANT:
 * - Never connects to MongoDB or MongoDB Atlas.
 * - Uses in-memory transactional snapshots and mocked Mongoose model/session hooks.
 * - Every assertion is labeled [UNIT / MOCKED-TX]. Real MongoDB replica-set ACID transactions
 *   and database-enforced partial unique index behavior are NOT tested by this script.
 */

// 0. Shim server-only for standalone tsx Node execution (matches scripts/verify-security-fixes.ts)
try {
  const nodeModule = require('node:module') as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  const origLoad = nodeModule._load;
  nodeModule._load = function patchedRiderLedgerLoad(
    request: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (request === 'server-only') {
      return {};
    }
    return origLoad.call(this, request, parent, isMain);
  };
} catch {
  // Ignore if node:module hook is unavailable
}

import assert from 'node:assert/strict';
import mongoose, { Types } from 'mongoose';
import { AppError, handleActionError } from '../lib/error-handler';
import {
  resetTransactionTopologyCache,
  TransactionUnavailableError,
} from '../lib/services/wallet.service';
import { DeliveryPartner } from '../models/DeliveryPartner';
import { RiderLedgerEntry } from '../models/RiderLedgerEntry';
import {
  RiderLedgerActorType,
  RiderLedgerBucket,
  RiderLedgerDirection,
  RiderLedgerEntryType,
  type IRiderLedgerEntry,
  type ReverseRiderLedgerEntryInput,
} from '../types';

interface MockPartnerDoc {
  _id: Types.ObjectId;
  walletBalance: unknown;
  codCollectedBalance: unknown;
  totalDeliveries: number;
  isDeleted: boolean;
}

interface MockLedgerDoc {
  _id: Types.ObjectId;
  partnerId: Types.ObjectId;
  bucket: RiderLedgerBucket;
  entryType: RiderLedgerEntryType;
  direction: RiderLedgerDirection;
  amount: number;
  signedDelta: number;
  balanceBefore: number;
  balanceAfter: number;
  assignmentId?: Types.ObjectId;
  orderId?: Types.ObjectId;
  orderNumber?: string;
  actorType: RiderLedgerActorType;
  actorId: string;
  actorName?: string;
  note?: string;
  idempotencyKey: string;
  reversesEntryId?: Types.ObjectId;
  metadata?: {
    expectedBalance?: number;
    cutoverBatchId?: string;
  };
  createdAt: Date;
}

interface MockSessionState {
  id: number;
  active: boolean;
  ended: boolean;
  aborted: boolean;
  committed: boolean;
  partnerSnapshot: Map<string, MockPartnerDoc>;
  ledgerSnapshot: MockLedgerDoc[];
}

interface MockQuery<T> {
  select: (fields: string) => MockQuery<T>;
  sort: (spec: Record<string, 1 | -1>) => MockQuery<T>;
  skip: (count: number) => MockQuery<T>;
  limit: (count: number) => MockQuery<T>;
  session: (s: unknown) => MockQuery<T>;
  lean: () => Promise<T>;
}

interface DuplicateErrorStub extends Error {
  code: number;
  keyPattern?: Record<string, number>;
}

interface TransientErrorStub extends Error {
  errorLabels: string[];
  hasErrorLabel: (label: string) => boolean;
}

interface HarnessConfig {
  topology: 'replica' | 'standalone';
  failNextLedgerCreateError?: Error | null;
  failNextLedgerCreateOnCall?: number | null;
  failNextPartnerUpdateError?: Error | null;
  injectTransientOnAttempt?: number | null;
  overrideLedgerCreateFn?: ((docs: Array<Partial<MockLedgerDoc>>, s: MockSessionState | null) => Promise<void>) | null;
}

class OfflineLedgerHarness {
  public partners = new Map<string, MockPartnerDoc>();
  public ledger: MockLedgerDoc[] = [];
  public seenSessions: Array<{ op: string; hasSession: boolean; sessionId: number | null }> = [];
  public sessionEvents: Array<{ sessionId: number; event: 'start' | 'commit' | 'abort' | 'end' }> = [];
  public config: HarnessConfig = { topology: 'replica' };
  public ledgerCreateCallCount = 0;
  public startSessionCount = 0;
  public partnerUpdateCount = 0;

  private activeSession: MockSessionState | null = null;
  private origReadyStateDesc: PropertyDescriptor | undefined;
  private origGetClient: unknown;
  private origDbDesc: PropertyDescriptor | undefined;
  private origStartSession: unknown;
  private origPartnerFindOneAndUpdate: unknown;
  private origPartnerFindById: unknown;
  private origLedgerFindOne: unknown;
  private origLedgerFindById: unknown;
  private origLedgerFind: unknown;
  private origLedgerCreate: unknown;
  private nextSessionId = 1;

  public clonePartners(): Map<string, MockPartnerDoc> {
    const out = new Map<string, MockPartnerDoc>();
    for (const [k, v] of this.partners.entries()) {
      out.set(k, { ...v });
    }
    return out;
  }

  public cloneLedger(): MockLedgerDoc[] {
    return this.ledger.map((d) => ({
      ...d,
      ...(d.metadata ? { metadata: { ...d.metadata } } : {}),
    }));
  }

  public resetData(): void {
    this.partners.clear();
    this.ledger = [];
    this.seenSessions = [];
    this.sessionEvents = [];
    this.ledgerCreateCallCount = 0;
    this.startSessionCount = 0;
    this.partnerUpdateCount = 0;
    this.activeSession = null;
    this.nextSessionId = 1;
    this.config = { topology: 'replica' };
    resetTransactionTopologyCache();
  }

  public seedPartner(partial: Partial<MockPartnerDoc> & { _id?: Types.ObjectId }): MockPartnerDoc {
    const doc: MockPartnerDoc = {
      _id: partial._id ?? new Types.ObjectId(),
      walletBalance: 'walletBalance' in partial ? partial.walletBalance : 0,
      codCollectedBalance: 'codCollectedBalance' in partial ? partial.codCollectedBalance : 0,
      totalDeliveries: partial.totalDeliveries ?? 0,
      isDeleted: partial.isDeleted ?? false,
    };
    this.partners.set(doc._id.toHexString(), doc);
    return doc;
  }

  public seedLedger(partial: Partial<MockLedgerDoc>): MockLedgerDoc {
    const doc: MockLedgerDoc = {
      _id: partial._id ?? new Types.ObjectId(),
      partnerId: partial.partnerId ?? new Types.ObjectId(),
      bucket: partial.bucket ?? RiderLedgerBucket.WALLET,
      entryType: partial.entryType ?? RiderLedgerEntryType.DELIVERY_COMMISSION,
      direction: partial.direction ?? RiderLedgerDirection.CREDIT,
      amount: partial.amount ?? 100,
      signedDelta: 'signedDelta' in partial ? (partial.signedDelta as number) : 100,
      balanceBefore: 'balanceBefore' in partial ? (partial.balanceBefore as number) : 0,
      balanceAfter: 'balanceAfter' in partial ? (partial.balanceAfter as number) : 100,
      assignmentId: partial.assignmentId,
      orderId: partial.orderId,
      orderNumber: partial.orderNumber,
      actorType: partial.actorType ?? RiderLedgerActorType.ADMIN,
      actorId: partial.actorId ?? 'admin-1',
      actorName: partial.actorName,
      note: partial.note,
      idempotencyKey: partial.idempotencyKey ?? `seed:${new Types.ObjectId().toHexString()}`,
      reversesEntryId: partial.reversesEntryId,
      metadata: partial.metadata,
      createdAt: partial.createdAt ?? new Date(),
    };
    this.ledger.push(doc);
    return doc;
  }

  public seedOpening(
    partnerId: Types.ObjectId,
    bucket: RiderLedgerBucket,
    balance = 0
  ): MockLedgerDoc {
    return this.seedLedger({
      partnerId,
      bucket,
      entryType: RiderLedgerEntryType.OPENING_BALANCE,
      direction: RiderLedgerDirection.OPENING,
      amount: Math.abs(balance),
      signedDelta: 0,
      balanceBefore: balance,
      balanceAfter: balance,
      idempotencyKey: `opening_balance:test-seed:${bucket}`,
      metadata: {
        expectedBalance: balance,
        cutoverBatchId: 'test-seed',
      },
    });
  }

  private recordSessionOp(op: string, sessionArg: unknown): MockSessionState | null {
    const mockState =
      sessionArg && typeof sessionArg === 'object' && '__mockState' in sessionArg
        ? ((sessionArg as { __mockState: MockSessionState }).__mockState)
        : null;
    this.seenSessions.push({
      op,
      hasSession: Boolean(sessionArg),
      sessionId: mockState ? mockState.id : null,
    });
    return mockState;
  }

  private matchesFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
    for (const [key, cond] of Object.entries(filter)) {
      const value = doc[key];
      if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId)) {
        if ('$gte' in cond) {
          const minVal = (cond as { $gte: number }).$gte;
          if (typeof value !== 'number' || !Number.isFinite(value) || value < minVal) {
            return false;
          }
          continue;
        }
        if ('$ne' in cond) {
          const excluded = (cond as { $ne: unknown }).$ne;
          if (value === excluded) {
            return false;
          }
          continue;
        }
      }
      if (value instanceof Types.ObjectId && cond instanceof Types.ObjectId) {
        if (!value.equals(cond)) return false;
        continue;
      }
      if (value instanceof Types.ObjectId && typeof cond === 'string') {
        if (value.toHexString() !== cond) return false;
        continue;
      }
      if (cond instanceof Types.ObjectId && typeof value === 'string') {
        if (cond.toHexString() !== value) return false;
        continue;
      }
      if (value !== cond) return false;
    }
    return true;
  }

  private wrapQuery<T>(op: string, execute: () => Promise<T>, initialSession: unknown = null): MockQuery<T> {
    let capturedSession: unknown = initialSession;
    let skipCount = 0;
    let limitCount: number | null = null;
    const query: MockQuery<T> = {
      select: () => query,
      sort: () => query,
      skip: (n: number) => {
        skipCount = n;
        return query;
      },
      limit: (n: number) => {
        limitCount = n;
        return query;
      },
      session: (s: unknown) => {
        capturedSession = s;
        return query;
      },
      lean: async () => {
        this.recordSessionOp(op, capturedSession);
        const result = await execute();
        if (Array.isArray(result)) {
          const sliced =
            limitCount !== null
              ? result.slice(skipCount, skipCount + limitCount)
              : result.slice(skipCount);
          return sliced as unknown as T;
        }
        return result;
      },
    };
    return query;
  }

  public install(): void {
    const conn = mongoose.connection as unknown as Record<string, unknown>;
    this.origReadyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    this.origGetClient = conn.getClient;
    this.origDbDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'db');
    this.origStartSession = mongoose.startSession;
    this.origPartnerFindOneAndUpdate = DeliveryPartner.findOneAndUpdate;
    this.origPartnerFindById = DeliveryPartner.findById;
    this.origLedgerFindOne = RiderLedgerEntry.findOne;
    this.origLedgerFindById = RiderLedgerEntry.findById;
    this.origLedgerFind = RiderLedgerEntry.find;
    this.origLedgerCreate = RiderLedgerEntry.create;

    Object.defineProperty(mongoose.connection, 'readyState', {
      value: 1,
      configurable: true,
    });

    const self = this;

    conn.getClient = () => ({
      topology: {
        description:
          self.config.topology === 'replica'
            ? { type: 'ReplicaSetWithPrimary', logicalSessionTimeoutMinutes: 30 }
            : { type: 'Single', logicalSessionTimeoutMinutes: null },
      },
    });

    Object.defineProperty(mongoose.connection, 'db', {
      value: {
        admin: () => ({
          command: async () =>
            self.config.topology === 'replica'
              ? { setName: 'rs0', isWritablePrimary: true, logicalSessionTimeoutMinutes: 30 }
              : { isWritablePrimary: true, logicalSessionTimeoutMinutes: 30 },
        }),
      },
      configurable: true,
    });

    (mongoose as unknown as { startSession: () => Promise<unknown> }).startSession = async () => {
      self.startSessionCount += 1;
      const attempt = self.startSessionCount;
      const state: MockSessionState = {
        id: self.nextSessionId++,
        active: false,
        ended: false,
        aborted: false,
        committed: false,
        partnerSnapshot: self.clonePartners(),
        ledgerSnapshot: self.cloneLedger(),
      };
      self.activeSession = state;

      const sessionObj = {
        __mockState: state,
        startTransaction: () => {
          state.active = true;
          state.partnerSnapshot = self.clonePartners();
          state.ledgerSnapshot = self.cloneLedger();
          self.sessionEvents.push({ sessionId: state.id, event: 'start' });
        },
        inTransaction: () => state.active,
        commitTransaction: async () => {
          if (self.config.injectTransientOnAttempt === attempt) {
            throw makeTransientError('Simulated TransientTransactionError at commit');
          }
          state.active = false;
          state.committed = true;
          self.sessionEvents.push({ sessionId: state.id, event: 'commit' });
        },
        abortTransaction: async () => {
          if (state.active) {
            self.partners = state.partnerSnapshot;
            self.ledger = state.ledgerSnapshot;
            state.active = false;
            state.aborted = true;
            self.sessionEvents.push({ sessionId: state.id, event: 'abort' });
          }
        },
        endSession: async () => {
          state.ended = true;
          if (self.activeSession?.id === state.id) {
            self.activeSession = null;
          }
          self.sessionEvents.push({ sessionId: state.id, event: 'end' });
        },
      };
      return sessionObj;
    };

    (DeliveryPartner as unknown as Record<string, unknown>).findOneAndUpdate = (
      filter: Record<string, unknown>,
      update: { $inc?: Record<string, number> },
      options: { returnDocument?: string; session?: unknown }
    ) => {
      return self.wrapQuery(
        'DeliveryPartner.findOneAndUpdate',
        async () => {
          self.recordSessionOp('DeliveryPartner.findOneAndUpdate.arg', options?.session);
          self.partnerUpdateCount += 1;
          if (self.config.failNextPartnerUpdateError) {
            const err = self.config.failNextPartnerUpdateError;
            self.config.failNextPartnerUpdateError = null;
            throw err;
          }
          for (const doc of self.partners.values()) {
            if (self.matchesFilter(doc as unknown as Record<string, unknown>, filter)) {
              const before = { ...doc };
              if (update.$inc) {
                for (const [k, delta] of Object.entries(update.$inc)) {
                  const record = doc as unknown as Record<string, unknown>;
                  const current = typeof record[k] === 'number' ? (record[k] as number) : 0;
                  record[k] = current + delta;
                }
              }
              return options?.returnDocument === 'before' ? before : { ...doc };
            }
          }
          return null;
        },
        options?.session ?? null
      );
    };

    (DeliveryPartner as unknown as Record<string, unknown>).findById = (id: Types.ObjectId | string) => {
      return self.wrapQuery('DeliveryPartner.findById', async () => {
        const key = id instanceof Types.ObjectId ? id.toHexString() : String(id);
        const doc = self.partners.get(key);
        return doc ? { ...doc } : null;
      });
    };

    (RiderLedgerEntry as unknown as Record<string, unknown>).findOne = (filter: Record<string, unknown>) => {
      return self.wrapQuery('RiderLedgerEntry.findOne', async () => {
        const match = self.ledger.find((d) =>
          self.matchesFilter(d as unknown as Record<string, unknown>, filter)
        );
        return match ? { ...match } : null;
      });
    };

    (RiderLedgerEntry as unknown as Record<string, unknown>).findById = (id: Types.ObjectId | string) => {
      return self.wrapQuery('RiderLedgerEntry.findById', async () => {
        const key = id instanceof Types.ObjectId ? id.toHexString() : String(id);
        const match = self.ledger.find((d) => d._id.toHexString() === key);
        return match ? { ...match } : null;
      });
    };

    (RiderLedgerEntry as unknown as Record<string, unknown>).find = (filter: Record<string, unknown>) => {
      return self.wrapQuery('RiderLedgerEntry.find', async () => {
        const matches = self.ledger.filter((d) =>
          self.matchesFilter(d as unknown as Record<string, unknown>, filter)
        );
        matches.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        return matches.map((m) => ({ ...m }));
      });
    };

    (RiderLedgerEntry as unknown as Record<string, unknown>).create = async (
      docs: Array<Partial<MockLedgerDoc>>,
      options?: { session?: unknown }
    ) => {
      const mockState = self.recordSessionOp('RiderLedgerEntry.create', options?.session);
      self.ledgerCreateCallCount += 1;

      if (self.config.overrideLedgerCreateFn) {
        await self.config.overrideLedgerCreateFn(docs, mockState);
      }

      if (
        self.config.failNextLedgerCreateError &&
        (self.config.failNextLedgerCreateOnCall === undefined ||
          self.config.failNextLedgerCreateOnCall === null ||
          self.config.failNextLedgerCreateOnCall === self.ledgerCreateCallCount)
      ) {
        const err = self.config.failNextLedgerCreateError;
        self.config.failNextLedgerCreateError = null;
        self.config.failNextLedgerCreateOnCall = null;
        throw err;
      }

      const createdDocs: MockLedgerDoc[] = [];
      for (const raw of docs) {
        if (
          self.ledger.some(
            (e) =>
              raw.partnerId &&
              e.partnerId.equals(raw.partnerId) &&
              e.idempotencyKey === raw.idempotencyKey
          )
        ) {
          throw makeDuplicateError('partner_idempotency_unique', { idempotencyKey: 1 });
        }
        if (
          raw.entryType === RiderLedgerEntryType.REVERSAL &&
          raw.reversesEntryId &&
          self.ledger.some(
            (e) =>
              e.entryType === RiderLedgerEntryType.REVERSAL &&
              e.reversesEntryId &&
              e.reversesEntryId.equals(raw.reversesEntryId as Types.ObjectId)
          )
        ) {
          throw makeDuplicateError('reverses_entry_unique', { reversesEntryId: 1 });
        }
        if (
          raw.entryType === RiderLedgerEntryType.OPENING_BALANCE &&
          raw.partnerId &&
          raw.bucket &&
          self.ledger.some(
            (e) =>
              e.entryType === RiderLedgerEntryType.OPENING_BALANCE &&
              e.partnerId.equals(raw.partnerId as Types.ObjectId) &&
              e.bucket === raw.bucket
          )
        ) {
          throw makeDuplicateError('partner_bucket_opening_unique', {
            partnerId: 1,
            bucket: 1,
          });
        }

        const doc: MockLedgerDoc = {
          _id: raw._id ?? new Types.ObjectId(),
          partnerId: raw.partnerId ?? new Types.ObjectId(),
          bucket: raw.bucket as RiderLedgerBucket,
          entryType: raw.entryType as RiderLedgerEntryType,
          direction: raw.direction as RiderLedgerDirection,
          amount: raw.amount as number,
          signedDelta: raw.signedDelta as number,
          balanceBefore: raw.balanceBefore as number,
          balanceAfter: raw.balanceAfter as number,
          ...(raw.assignmentId ? { assignmentId: raw.assignmentId } : {}),
          ...(raw.orderId ? { orderId: raw.orderId } : {}),
          ...(raw.orderNumber ? { orderNumber: raw.orderNumber } : {}),
          actorType: raw.actorType as RiderLedgerActorType,
          actorId: raw.actorId as string,
          ...(raw.actorName ? { actorName: raw.actorName } : {}),
          ...(raw.note ? { note: raw.note } : {}),
          idempotencyKey: raw.idempotencyKey as string,
          ...(raw.reversesEntryId ? { reversesEntryId: raw.reversesEntryId } : {}),
          ...(raw.metadata ? { metadata: { ...raw.metadata } } : {}),
          createdAt: new Date(),
        };
        self.ledger.push(doc);
        createdDocs.push(doc);
      }

      return createdDocs.map((doc) => ({
        ...doc,
        toObject: () => ({ ...doc }),
      }));
    };
  }

  public restore(): void {
    const conn = mongoose.connection as unknown as Record<string, unknown>;
    if (this.origReadyStateDesc) {
      Object.defineProperty(mongoose.connection, 'readyState', this.origReadyStateDesc);
    }
    conn.getClient = this.origGetClient;
    if (this.origDbDesc) {
      Object.defineProperty(mongoose.connection, 'db', this.origDbDesc);
    }
    (mongoose as unknown as { startSession: unknown }).startSession = this.origStartSession;
    (DeliveryPartner as unknown as Record<string, unknown>).findOneAndUpdate =
      this.origPartnerFindOneAndUpdate;
    (DeliveryPartner as unknown as Record<string, unknown>).findById = this.origPartnerFindById;
    (RiderLedgerEntry as unknown as Record<string, unknown>).findOne = this.origLedgerFindOne;
    (RiderLedgerEntry as unknown as Record<string, unknown>).findById = this.origLedgerFindById;
    (RiderLedgerEntry as unknown as Record<string, unknown>).find = this.origLedgerFind;
    (RiderLedgerEntry as unknown as Record<string, unknown>).create = this.origLedgerCreate;
    resetTransactionTopologyCache();
  }
}

function makeDuplicateError(
  indexName: string,
  keyPattern: Record<string, number>
): DuplicateErrorStub {
  const err = new Error(
    `E11000 duplicate key error collection: shoes_app_db.riderledgerentries index: ${indexName} dup key: {}`
  ) as DuplicateErrorStub;
  err.code = 11000;
  err.keyPattern = keyPattern;
  return err;
}

function makeTransientError(message: string): TransientErrorStub {
  const err = new Error(message) as TransientErrorStub;
  err.errorLabels = ['TransientTransactionError'];
  err.hasErrorLabel = (label: string) => err.errorLabels.includes(label);
  return err;
}

const ADMIN_ACTOR = {
  actorType: RiderLedgerActorType.ADMIN,
  actorId: 'admin-super-1',
  actorName: 'Super Admin',
};

const MANAGER_ACTOR = {
  actorType: RiderLedgerActorType.MANAGER,
  actorId: 'mgr-1',
  actorName: 'Operations Manager',
};

const RIDER_ACTOR = {
  actorType: RiderLedgerActorType.RIDER,
  actorId: 'rider-1',
  actorName: 'Rider One',
};

const SYSTEM_ACTOR = {
  actorType: RiderLedgerActorType.SYSTEM,
  actorId: 'cutover-system',
  actorName: 'System Cutover',
};

async function runTests(): Promise<void> {
  const {
    adjustRiderWallet,
    getRiderLedgerEntries,
    reconcileRiderLedger,
    recordDeliveryCompletionEntries,
    recordOpeningBalance,
    reverseRiderLedgerEntry,
    settleRiderCod,
  } = await import('../lib/services/rider-ledger.service');

  const harness = new OfflineLedgerHarness();
  harness.install();

  let passed = 0;
  const failures: string[] = [];

  async function test(name: string, fn: () => Promise<void>): Promise<void> {
    harness.resetData();
    try {
      await fn();
      passed += 1;
      console.log(`PASS [UNIT / MOCKED-TX] ${name}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      failures.push(`${name}: ${msg}`);
      console.error(`FAIL [UNIT / MOCKED-TX] ${name} -> ${msg}`);
    }
  }

  try {
    console.log('=== F-05 Phase 2B Offline Unit & Mocked-Transaction Tests ===');
    console.log(
      'NOTE: Real MongoDB replica-set ACID transactions & partial unique index enforcement are NOT tested here.\n'
    );

    // -----------------------------------------------------------------------
    // 1. REVERSAL VALIDATION (11+ cases)
    // -----------------------------------------------------------------------
    await test('R01: reversal rejects missing original entry', async () => {
      const res = await reverseRiderLedgerEntry({
        originalEntryId: new Types.ObjectId().toHexString(),
        idempotencyKey: 'rev:missing',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.match(res.error, /not found/i);
      assert.equal(harness.ledger.length, 0);
      assert.ok(harness.sessionEvents.some((e) => e.event === 'abort'));
    });

    await test('R02: reversal rejects original entry of type opening_balance', async () => {
      const p = harness.seedPartner({ walletBalance: 500 });
      const orig = harness.seedLedger({
        partnerId: p._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.OPENING_BALANCE,
        direction: RiderLedgerDirection.OPENING,
        amount: 500,
        signedDelta: 0,
        balanceBefore: 500,
        balanceAfter: 500,
      });
      const res = await reverseRiderLedgerEntry({
        originalEntryId: orig._id.toHexString(),
        idempotencyKey: 'rev:opening',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.match(res.error, /opening balance/i);
      assert.equal(harness.ledger.length, 1);
      assert.equal(p.walletBalance, 500);
    });

    await test('R03: reversal rejects original entry of type reversal', async () => {
      const p = harness.seedPartner({ walletBalance: 200 });
      const orig = harness.seedLedger({
        partnerId: p._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.REVERSAL,
        direction: RiderLedgerDirection.DEBIT,
        amount: 100,
        signedDelta: -100,
        balanceBefore: 300,
        balanceAfter: 200,
        reversesEntryId: new Types.ObjectId(),
      });
      const res = await reverseRiderLedgerEntry({
        originalEntryId: orig._id.toHexString(),
        idempotencyKey: 'rev:double',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.match(res.error, /reversal entries cannot themselves be reversed/i);
      assert.equal(harness.ledger.length, 1);
    });

    await test('R04: reversal preserves partnerId, bucket, and exact amount from original even if extra fields injected', async () => {
      const realPartner = harness.seedPartner({ walletBalance: 1000 });
      const decoyPartner = harness.seedPartner({ walletBalance: 9999 });
      harness.seedOpening(realPartner._id, RiderLedgerBucket.WALLET, 750);
      const orig = harness.seedLedger({
        partnerId: realPartner._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
        direction: RiderLedgerDirection.CREDIT,
        amount: 250,
        signedDelta: 250,
        balanceBefore: 750,
        balanceAfter: 1000,
      });
      const injected = {
        originalEntryId: orig._id.toHexString(),
        idempotencyKey: 'rev:tamper',
        actor: ADMIN_ACTOR,
        partnerId: decoyPartner._id.toHexString(),
        bucket: RiderLedgerBucket.COD,
        amount: 1,
        direction: RiderLedgerDirection.CREDIT,
      } as ReverseRiderLedgerEntryInput;

      const res = await reverseRiderLedgerEntry(injected);
      assert.equal(res.success, true);
      if (res.success) {
        assert.equal(String(res.data.entry.partnerId), realPartner._id.toHexString());
        assert.equal(res.data.entry.bucket, RiderLedgerBucket.WALLET);
        assert.equal(res.data.entry.amount, 250);
        assert.equal(res.data.entry.direction, RiderLedgerDirection.DEBIT);
        assert.equal(res.data.entry.signedDelta, -250);
        assert.equal(res.data.balanceBefore, 1000);
        assert.equal(res.data.balanceAfter, 750);
      }
      assert.equal(harness.partners.get(decoyPartner._id.toHexString())?.walletBalance, 9999);
      assert.equal(harness.partners.get(realPartner._id.toHexString())?.walletBalance, 750);
    });

    await test('R05: reversal inverts all four valid bucket/direction pairs and rejects incompatible combo', async () => {
      const p = harness.seedPartner({ walletBalance: 1000, codCollectedBalance: 1000 });
      harness.seedOpening(p._id, RiderLedgerBucket.WALLET, 1000);
      harness.seedOpening(p._id, RiderLedgerBucket.COD, 1000);

      const walletDebit = harness.seedLedger({
        partnerId: p._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.ADMIN_ADJUSTMENT_DEBIT,
        direction: RiderLedgerDirection.DEBIT,
        amount: 100,
        signedDelta: -100,
      });
      const r1 = await reverseRiderLedgerEntry({
        originalEntryId: walletDebit._id.toHexString(),
        idempotencyKey: 'rev:w-debit',
        actor: ADMIN_ACTOR,
      });
      assert.equal(r1.success, true);
      if (r1.success) {
        assert.equal(r1.data.entry.direction, RiderLedgerDirection.CREDIT);
        assert.equal(r1.data.entry.signedDelta, 100);
      }

      const codCollected = harness.seedLedger({
        partnerId: p._id,
        bucket: RiderLedgerBucket.COD,
        entryType: RiderLedgerEntryType.COD_COLLECTED,
        direction: RiderLedgerDirection.INCREASE,
        amount: 300,
        signedDelta: 300,
      });
      const r2 = await reverseRiderLedgerEntry({
        originalEntryId: codCollected._id.toHexString(),
        idempotencyKey: 'rev:c-inc',
        actor: ADMIN_ACTOR,
      });
      assert.equal(r2.success, true);
      if (r2.success) {
        assert.equal(r2.data.entry.direction, RiderLedgerDirection.DECREASE);
        assert.equal(r2.data.entry.signedDelta, -300);
      }

      const badCombo = harness.seedLedger({
        partnerId: p._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.ADMIN_ADJUSTMENT_CREDIT,
        direction: RiderLedgerDirection.INCREASE, // invalid for WALLET
        amount: 50,
        signedDelta: 50,
      });
      const r3 = await reverseRiderLedgerEntry({
        originalEntryId: badCombo._id.toHexString(),
        idempotencyKey: 'rev:bad',
        actor: ADMIN_ACTOR,
      });
      assert.equal(r3.success, false);
      assert.match(r3.error, /incompatible bucket\/direction/i);
    });

    await test('R06: valid COD reversal (COD_OFFICE_SETTLEMENT decrease -> increase) restores COD balance', async () => {
      const p = harness.seedPartner({ codCollectedBalance: 200 });
      harness.seedOpening(p._id, RiderLedgerBucket.COD, 1000);
      const settlement = harness.seedLedger({
        partnerId: p._id,
        bucket: RiderLedgerBucket.COD,
        entryType: RiderLedgerEntryType.COD_OFFICE_SETTLEMENT,
        direction: RiderLedgerDirection.DECREASE,
        amount: 800,
        signedDelta: -800,
        balanceBefore: 1000,
        balanceAfter: 200,
      });
      const res = await reverseRiderLedgerEntry({
        originalEntryId: settlement._id.toHexString(),
        idempotencyKey: 'rev:cod-settle-1',
        note: 'Cash count correction',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, true);
      if (res.success) {
        assert.equal(res.data.entry.bucket, RiderLedgerBucket.COD);
        assert.equal(res.data.entry.direction, RiderLedgerDirection.INCREASE);
        assert.equal(res.data.balanceBefore, 200);
        assert.equal(res.data.balanceAfter, 1000);
        assert.equal(String(res.data.entry.reversesEntryId), settlement._id.toHexString());
      }
      assert.equal(harness.partners.get(p._id.toHexString())?.codCollectedBalance, 1000);
    });

    await test('R07: wallet reversal debit exceeding available balance fails without negative balance', async () => {
      const p = harness.seedPartner({ walletBalance: 50 });
      harness.seedOpening(p._id, RiderLedgerBucket.WALLET, 50);
      const orig = harness.seedLedger({
        partnerId: p._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
        direction: RiderLedgerDirection.CREDIT,
        amount: 200,
        signedDelta: 200,
      });
      const res = await reverseRiderLedgerEntry({
        originalEntryId: orig._id.toHexString(),
        idempotencyKey: 'rev:insuff',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.match(res.error, /insufficient/i);
      assert.equal(harness.partners.get(p._id.toHexString())?.walletBalance, 50);
      assert.equal(harness.ledger.length, 2);
    });

    await test('R08: duplicate reversal attempt blocked by pre-check and same-key replays idempotently', async () => {
      const p = harness.seedPartner({ walletBalance: 500 });
      harness.seedOpening(p._id, RiderLedgerBucket.WALLET, 400);
      const orig = harness.seedLedger({
        partnerId: p._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
        direction: RiderLedgerDirection.CREDIT,
        amount: 100,
        signedDelta: 100,
      });
      const first = await reverseRiderLedgerEntry({
        originalEntryId: orig._id.toHexString(),
        idempotencyKey: 'rev:key-1',
        actor: ADMIN_ACTOR,
      });
      assert.equal(first.success, true);

      const replay = await reverseRiderLedgerEntry({
        originalEntryId: orig._id.toHexString(),
        idempotencyKey: 'rev:key-1',
        actor: ADMIN_ACTOR,
      });
      assert.equal(replay.success, true);
      if (replay.success) {
        assert.equal(replay.data.idempotentReplay, true);
      }

      const duplicate = await reverseRiderLedgerEntry({
        originalEntryId: orig._id.toHexString(),
        idempotencyKey: 'rev:key-2',
        actor: ADMIN_ACTOR,
      });
      assert.equal(duplicate.success, false);
      assert.match(duplicate.error, /already been reversed/i);
      assert.equal(harness.partners.get(p._id.toHexString())?.walletBalance, 400);
      assert.equal(harness.ledger.length, 3);
    });

    await test('R09: concurrent reversal race (simulated E11000 on reverses_entry_unique) aborts cleanly without balance corruption', async () => {
      const p = harness.seedPartner({ walletBalance: 500 });
      harness.seedOpening(p._id, RiderLedgerBucket.WALLET, 400);
      const orig = harness.seedLedger({
        partnerId: p._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
        direction: RiderLedgerDirection.CREDIT,
        amount: 100,
        signedDelta: 100,
      });
      harness.config.failNextLedgerCreateError = makeDuplicateError('reverses_entry_unique', {
        reversesEntryId: 1,
      });
      const res = await reverseRiderLedgerEntry({
        originalEntryId: orig._id.toHexString(),
        idempotencyKey: 'rev:race-2',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.equal(res.error, 'This ledger entry has already been reversed.');
      assert.equal(harness.partners.get(p._id.toHexString())?.walletBalance, 500);
      assert.equal(harness.ledger.length, 2);
      assert.ok(harness.sessionEvents.some((e) => e.event === 'abort'));
    });

    // -----------------------------------------------------------------------
    // 2. TRANSACTION BEHAVIOR (7 cases)
    // -----------------------------------------------------------------------
    await test('T01: ledger insertion failure aborts transaction and rolls back balance', async () => {
      const p = harness.seedPartner({ codCollectedBalance: 1000 });
      harness.seedOpening(p._id, RiderLedgerBucket.COD, 1000);
      harness.config.failNextLedgerCreateError = new Error('Simulated ledger write failure');
      const res = await settleRiderCod({
        partnerId: p._id.toHexString(),
        amountReceived: 400,
        idempotencyKey: 'settle:fail-ledger',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.equal(harness.partners.get(p._id.toHexString())?.codCollectedBalance, 1000);
      assert.equal(harness.ledger.length, 1);
      assert.ok(harness.sessionEvents.some((e) => e.event === 'abort'));
      assert.ok(harness.sessionEvents.some((e) => e.event === 'end'));
    });

    await test('T02: balance update failure aborts transaction and creates no ledger entry', async () => {
      const p = harness.seedPartner({ walletBalance: 500 });
      harness.seedOpening(p._id, RiderLedgerBucket.WALLET, 500);
      harness.config.failNextPartnerUpdateError = new Error('Simulated DB write conflict');
      const res = await adjustRiderWallet({
        partnerId: p._id.toHexString(),
        delta: 150,
        idempotencyKey: 'adj:fail-bal',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.equal(harness.partners.get(p._id.toHexString())?.walletBalance, 500);
      assert.equal(harness.ledger.length, 1);
      assert.ok(harness.sessionEvents.some((e) => e.event === 'abort'));
    });

    await test('T03: returned ActionResult error aborts transaction cleanly', async () => {
      const p = harness.seedPartner({ codCollectedBalance: 100 });
      harness.seedOpening(p._id, RiderLedgerBucket.COD, 100);
      const res = await settleRiderCod({
        partnerId: p._id.toHexString(),
        amountReceived: 500,
        idempotencyKey: 'settle:over',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.ok(harness.sessionEvents.some((e) => e.event === 'abort'));
      assert.equal(harness.sessionEvents.some((e) => e.event === 'commit'), false);
    });

    await test('T04: commit succeeds and session is ended cleanly on valid mutation', async () => {
      const p = harness.seedPartner({ codCollectedBalance: 1000 });
      harness.seedOpening(p._id, RiderLedgerBucket.COD, 1000);
      const res = await settleRiderCod({
        partnerId: p._id.toHexString(),
        amountReceived: 350,
        idempotencyKey: 'settle:ok',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, true);
      assert.equal(harness.partners.get(p._id.toHexString())?.codCollectedBalance, 650);
      assert.equal(harness.ledger.length, 2);
      assert.ok(harness.sessionEvents.some((e) => e.event === 'commit'));
      assert.ok(harness.sessionEvents.some((e) => e.event === 'end'));
    });

    await test('T05: standalone topology fails closed with TransactionUnavailableError and safe message', async () => {
      harness.config.topology = 'standalone';
      const p = harness.seedPartner({ codCollectedBalance: 1000 });
      harness.seedOpening(p._id, RiderLedgerBucket.COD, 1000);
      const res = await settleRiderCod({
        partnerId: p._id.toHexString(),
        amountReceived: 200,
        idempotencyKey: 'settle:standalone',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.match(res.error, /Transaction service unavailable/i);
      assert.equal(harness.partners.get(p._id.toHexString())?.codCollectedBalance, 1000);
      assert.equal(harness.ledger.length, 1);
      assert.equal(harness.startSessionCount, 0);
    });

    await test('T06: session object is propagated to every participating DB operation', async () => {
      const p = harness.seedPartner({ codCollectedBalance: 1000 });
      harness.seedOpening(p._id, RiderLedgerBucket.COD, 1000);
      const res = await settleRiderCod({
        partnerId: p._id.toHexString(),
        amountReceived: 250,
        idempotencyKey: 'settle:session-prop',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, true);
      assert.ok(harness.seenSessions.length >= 4);
      for (const rec of harness.seenSessions) {
        assert.equal(rec.hasSession, true, `Operation ${rec.op} missing session`);
        assert.equal(rec.sessionId, 1, `Operation ${rec.op} used unexpected sessionId`);
      }
    });

    await test('T07: TransientTransactionError retries cleanly without duplicate entries or double balance deduction', async () => {
      const p = harness.seedPartner({ codCollectedBalance: 1000 });
      harness.seedOpening(p._id, RiderLedgerBucket.COD, 1000);
      harness.config.injectTransientOnAttempt = 1;
      const res = await settleRiderCod({
        partnerId: p._id.toHexString(),
        amountReceived: 300,
        idempotencyKey: 'settle:transient',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, true);
      assert.equal(harness.startSessionCount, 2);
      assert.equal(harness.partners.get(p._id.toHexString())?.codCollectedBalance, 700);
      assert.equal(harness.ledger.length, 2);
      assert.ok(harness.sessionEvents.some((e) => e.sessionId === 1 && e.event === 'abort'));
      assert.ok(harness.sessionEvents.some((e) => e.sessionId === 2 && e.event === 'commit'));
    });

    // -----------------------------------------------------------------------
    // 3. OPENING BALANCE (6 cases)
    // -----------------------------------------------------------------------
    await test('O01: positive legacy balance creates opening_balance with signedDelta 0 and leaves partner untouched', async () => {
      const p = harness.seedPartner({ walletBalance: 1250 });
      const res = await recordOpeningBalance({
        partnerId: p._id.toHexString(),
        bucket: RiderLedgerBucket.WALLET,
        cutoverBatchId: 'batch-2026-01',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, true);
      if (res.success) {
        assert.equal(res.data.status, 'created');
        assert.equal(res.data.actualBalance, 1250);
        assert.equal(res.data.entry?.direction, RiderLedgerDirection.OPENING);
        assert.equal(res.data.entry?.amount, 1250);
        assert.equal(res.data.entry?.signedDelta, 0);
        assert.equal(res.data.entry?.balanceBefore, 1250);
        assert.equal(res.data.entry?.balanceAfter, 1250);
        assert.equal(res.data.entry?.idempotencyKey, 'opening_balance:batch-2026-01:wallet');
        assert.equal(res.data.entry?.metadata?.expectedBalance, 1250);
        assert.equal(res.data.entry?.metadata?.cutoverBatchId, 'batch-2026-01');
      }
      assert.equal(harness.partnerUpdateCount, 0);
      assert.equal(harness.partners.get(p._id.toHexString())?.walletBalance, 1250);
    });

    await test('O02: zero legacy balance creates opening_balance with amount 0', async () => {
      const p = harness.seedPartner({ codCollectedBalance: 0 });
      const res = await recordOpeningBalance({
        partnerId: p._id.toHexString(),
        bucket: RiderLedgerBucket.COD,
        cutoverBatchId: 'batch-zero',
        actor: SYSTEM_ACTOR,
      });
      assert.equal(res.success, true);
      if (res.success) {
        assert.equal(res.data.status, 'created');
        assert.equal(res.data.entry?.amount, 0);
        assert.equal(res.data.entry?.signedDelta, 0);
        assert.equal(res.data.entry?.balanceBefore, 0);
        assert.equal(res.data.entry?.balanceAfter, 0);
      }
    });

    await test('O03: negative legacy balance is skipped without ledger insert or partner modification', async () => {
      const p = harness.seedPartner({ walletBalance: -150 });
      const res = await recordOpeningBalance({
        partnerId: p._id.toHexString(),
        bucket: RiderLedgerBucket.WALLET,
        cutoverBatchId: 'batch-neg',
        actor: SYSTEM_ACTOR,
      });
      assert.equal(res.success, true);
      if (res.success) {
        assert.equal(res.data.status, 'skipped_negative');
        assert.equal(res.data.actualBalance, -150);
        assert.equal(res.data.entry, undefined);
        assert.match(res.data.manualReviewReason ?? '', /manual review/i);
      }
      assert.equal(harness.ledger.length, 0);
      assert.equal(harness.partnerUpdateCount, 0);
      assert.equal(harness.partners.get(p._id.toHexString())?.walletBalance, -150);
    });

    await test('O04: repeated cutover attempt returns already_exists without creating duplicate', async () => {
      const p = harness.seedPartner({ walletBalance: 800 });
      const first = await recordOpeningBalance({
        partnerId: p._id.toHexString(),
        bucket: RiderLedgerBucket.WALLET,
        cutoverBatchId: 'batch-1',
        actor: ADMIN_ACTOR,
      });
      assert.equal(first.success, true);

      const second = await recordOpeningBalance({
        partnerId: p._id.toHexString(),
        bucket: RiderLedgerBucket.WALLET,
        cutoverBatchId: 'batch-2',
        actor: ADMIN_ACTOR,
      });
      assert.equal(second.success, true);
      if (second.success) {
        assert.equal(second.data.status, 'already_exists');
      }
      assert.equal(harness.ledger.length, 1);
    });

    await test('O05: concurrent cutover attempt (simulated E11000 on partner_idempotency_unique) aborts cleanly', async () => {
      const p = harness.seedPartner({ walletBalance: 800 });
      harness.config.failNextLedgerCreateError = makeDuplicateError('partner_idempotency_unique', {
        partnerId: 1,
        idempotencyKey: 1,
      });
      const res = await recordOpeningBalance({
        partnerId: p._id.toHexString(),
        bucket: RiderLedgerBucket.WALLET,
        cutoverBatchId: 'batch-race',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.match(res.error, /idempotency key has already been processed/i);
      assert.equal(harness.ledger.length, 0);
      assert.ok(harness.sessionEvents.some((e) => e.event === 'abort'));
    });

    await test('O06: missing rider or invalid/non-finite balance rejected for manual review', async () => {
      const missingRes = await recordOpeningBalance({
        partnerId: new Types.ObjectId().toHexString(),
        bucket: RiderLedgerBucket.WALLET,
        cutoverBatchId: 'batch-missing',
        actor: ADMIN_ACTOR,
      });
      assert.equal(missingRes.success, false);
      assert.match(missingRes.error, /not found/i);

      const pNaN = harness.seedPartner({ walletBalance: Number.NaN });
      const nanRes = await recordOpeningBalance({
        partnerId: pNaN._id.toHexString(),
        bucket: RiderLedgerBucket.WALLET,
        cutoverBatchId: 'batch-nan',
        actor: ADMIN_ACTOR,
      });
      assert.equal(nanRes.success, false);
      assert.match(nanRes.error, /manual review/i);

      const pNull = harness.seedPartner({ codCollectedBalance: null });
      const nullRes = await recordOpeningBalance({
        partnerId: pNull._id.toHexString(),
        bucket: RiderLedgerBucket.COD,
        cutoverBatchId: 'batch-null',
        actor: ADMIN_ACTOR,
      });
      assert.equal(nullRes.success, false);
      assert.match(nullRes.error, /manual review/i);
      assert.equal(harness.ledger.length, 0);
    });

    await test('O07: recordOpeningBalance refuses creation when non-opening entries already exist for (partnerId, bucket)', async () => {
      const p = harness.seedPartner({ walletBalance: 500 });
      harness.seedLedger({
        partnerId: p._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
        direction: RiderLedgerDirection.CREDIT,
        amount: 150,
        signedDelta: 150,
      });
      const res = await recordOpeningBalance({
        partnerId: p._id.toHexString(),
        bucket: RiderLedgerBucket.WALLET,
        cutoverBatchId: 'batch-pre-exist',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.match(res.error, /non-opening ledger entries already exist/i);
      assert.equal(harness.ledger.length, 1);
      assert.ok(harness.sessionEvents.some((e) => e.event === 'abort'));
    });

    await test('O08: concurrent cross-batch cutover (simulated E11000 on partner_bucket_opening_unique) aborts cleanly', async () => {
      const p = harness.seedPartner({ walletBalance: 800 });
      harness.config.failNextLedgerCreateError = makeDuplicateError(
        'partner_bucket_opening_unique',
        { partnerId: 1, bucket: 1 }
      );
      const res = await recordOpeningBalance({
        partnerId: p._id.toHexString(),
        bucket: RiderLedgerBucket.WALLET,
        cutoverBatchId: 'batch-B',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.equal(res.error, 'An opening balance entry already exists for this rider and bucket.');
      assert.equal(harness.ledger.length, 0);
      assert.ok(harness.sessionEvents.some((e) => e.event === 'abort'));
    });

    await test('W01: write-gate blocks settleRiderCod when COD opening balance is missing', async () => {
      const p = harness.seedPartner({ codCollectedBalance: 1000 });
      const res = await settleRiderCod({
        partnerId: p._id.toHexString(),
        amountReceived: 200,
        idempotencyKey: 'settle:no-opening',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.match(res.error, /opening balance has not been initialized/i);
      assert.equal(harness.partnerUpdateCount, 0);
      assert.equal(harness.partners.get(p._id.toHexString())?.codCollectedBalance, 1000);
      assert.ok(harness.sessionEvents.some((e) => e.event === 'abort'));
    });

    await test('W02: write-gate blocks adjustRiderWallet when wallet opening balance is missing', async () => {
      const p = harness.seedPartner({ walletBalance: 500 });
      const res = await adjustRiderWallet({
        partnerId: p._id.toHexString(),
        delta: 100,
        idempotencyKey: 'adj:no-opening',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.match(res.error, /opening balance has not been initialized/i);
      assert.equal(harness.partnerUpdateCount, 0);
      assert.equal(harness.partners.get(p._id.toHexString())?.walletBalance, 500);
    });

    await test('W03: write-gate checks every affected bucket in recordDeliveryCompletionEntries', async () => {
      const p = harness.seedPartner({ walletBalance: 100, codCollectedBalance: 500 });
      const missingBoth = await recordDeliveryCompletionEntries({
        partnerId: p._id.toHexString(),
        assignmentId: new Types.ObjectId().toHexString(),
        orderId: new Types.ObjectId().toHexString(),
        orderNumber: 'ORD-GATE-1',
        commissionAmount: 150,
        codAmount: 1000,
        actor: RIDER_ACTOR,
      });
      assert.equal(missingBoth.success, false);
      assert.match(missingBoth.error, /wallet bucket/i);
      assert.equal(harness.partnerUpdateCount, 0);

      harness.seedOpening(p._id, RiderLedgerBucket.WALLET, 100);
      const missingCod = await recordDeliveryCompletionEntries({
        partnerId: p._id.toHexString(),
        assignmentId: new Types.ObjectId().toHexString(),
        orderId: new Types.ObjectId().toHexString(),
        orderNumber: 'ORD-GATE-2',
        commissionAmount: 150,
        codAmount: 1000,
        actor: RIDER_ACTOR,
      });
      assert.equal(missingCod.success, false);
      assert.match(missingCod.error, /cod bucket/i);
      assert.equal(harness.partnerUpdateCount, 0);

      const zeroCodAllowed = await recordDeliveryCompletionEntries({
        partnerId: p._id.toHexString(),
        assignmentId: new Types.ObjectId().toHexString(),
        orderId: new Types.ObjectId().toHexString(),
        orderNumber: 'ORD-GATE-3',
        commissionAmount: 150,
        codAmount: 0,
        actor: RIDER_ACTOR,
      });
      assert.equal(zeroCodAllowed.success, true);
    });

    await test('W04: write-gate blocks reverseRiderLedgerEntry when bucket opening balance is missing', async () => {
      const p = harness.seedPartner({ walletBalance: 500 });
      const orig = harness.seedLedger({
        partnerId: p._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
        direction: RiderLedgerDirection.CREDIT,
        amount: 100,
        signedDelta: 100,
      });
      const res = await reverseRiderLedgerEntry({
        originalEntryId: orig._id.toHexString(),
        idempotencyKey: 'rev:no-opening',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, false);
      assert.match(res.error, /opening balance has not been initialized/i);
      assert.equal(harness.partnerUpdateCount, 0);
      assert.equal(harness.partners.get(p._id.toHexString())?.walletBalance, 500);
    });

    // -----------------------------------------------------------------------
    // 4. SECURITY, SOFT-DELETE, COMPLETION, RECONCILIATION, ERROR MAPPING
    // -----------------------------------------------------------------------
    await test('S01: MANAGER and RIDER denied financial mutations and reconciliation', async () => {
      const pid = new Types.ObjectId().toHexString();
      for (const badActor of [MANAGER_ACTOR, RIDER_ACTOR]) {
        assert.equal(
          (
            await settleRiderCod({
              partnerId: pid,
              amountReceived: 100,
              idempotencyKey: 'k1',
              actor: badActor,
            })
          ).success,
          false
        );
        assert.equal(
          (
            await adjustRiderWallet({
              partnerId: pid,
              delta: 100,
              idempotencyKey: 'k2',
              actor: badActor,
            })
          ).success,
          false
        );
        assert.equal(
          (
            await reverseRiderLedgerEntry({
              originalEntryId: new Types.ObjectId().toHexString(),
              idempotencyKey: 'k3',
              actor: badActor,
            })
          ).success,
          false
        );
        assert.equal(
          (
            await recordOpeningBalance({
              partnerId: pid,
              bucket: RiderLedgerBucket.WALLET,
              cutoverBatchId: 'b1',
              actor: badActor,
            })
          ).success,
          false
        );
        assert.equal((await reconcileRiderLedger(pid, badActor)).success, false);
      }
      assert.equal(harness.startSessionCount, 0);
    });

    await test('S02: getRiderLedgerEntries enforces ownership (RIDER own only, MANAGER denied, ADMIN all)', async () => {
      const p1 = harness.seedPartner({});
      const p2 = harness.seedPartner({});
      harness.seedLedger({ partnerId: p1._id, idempotencyKey: 'e1' });
      harness.seedLedger({ partnerId: p1._id, idempotencyKey: 'e2' });
      harness.seedLedger({ partnerId: p2._id, idempotencyKey: 'e3' });

      const riderOwn = await getRiderLedgerEntries(
        { partnerId: p1._id.toHexString(), limit: 500 },
        { actorType: RiderLedgerActorType.RIDER, actorId: 'u1', partnerId: p1._id.toHexString() }
      );
      assert.equal(riderOwn.success, true);
      if (riderOwn.success) assert.equal(riderOwn.data.length, 2);

      const riderOther = await getRiderLedgerEntries(
        { partnerId: p2._id.toHexString() },
        { actorType: RiderLedgerActorType.RIDER, actorId: 'u1', partnerId: p1._id.toHexString() }
      );
      assert.equal(riderOther.success, false);
      assert.match(riderOther.error, /own ledger/i);

      const managerRead = await getRiderLedgerEntries(
        { partnerId: p1._id.toHexString() },
        { actorType: RiderLedgerActorType.MANAGER, actorId: 'm1' }
      );
      assert.equal(managerRead.success, false);

      const adminRead = await getRiderLedgerEntries(
        { partnerId: p2._id.toHexString() },
        { actorType: RiderLedgerActorType.ADMIN, actorId: 'a1' }
      );
      assert.equal(adminRead.success, true);
      if (adminRead.success) assert.equal(adminRead.data.length, 1);
    });

    await test('S03: soft-deleted rider COD remains settleable and idempotency mismatch rejected', async () => {
      const p = harness.seedPartner({ codCollectedBalance: 1500, isDeleted: true });
      harness.seedOpening(p._id, RiderLedgerBucket.COD, 1500);
      const res = await settleRiderCod({
        partnerId: p._id.toHexString(),
        amountReceived: 500,
        idempotencyKey: 'settle:softdel',
        actor: ADMIN_ACTOR,
      });
      assert.equal(res.success, true);
      assert.equal(harness.partners.get(p._id.toHexString())?.codCollectedBalance, 1000);

      const mismatch = await settleRiderCod({
        partnerId: p._id.toHexString(),
        amountReceived: 600,
        idempotencyKey: 'settle:softdel',
        actor: ADMIN_ACTOR,
      });
      assert.equal(mismatch.success, false);
      assert.match(mismatch.error, /different rider ledger operation/i);
    });

    await test('S04: adjustRiderWallet rejects overdraft without clamping and flags negative legacy balance', async () => {
      const p1 = harness.seedPartner({ walletBalance: 100 });
      harness.seedOpening(p1._id, RiderLedgerBucket.WALLET, 100);
      const overdraft = await adjustRiderWallet({
        partnerId: p1._id.toHexString(),
        delta: -250,
        idempotencyKey: 'adj:over',
        actor: ADMIN_ACTOR,
      });
      assert.equal(overdraft.success, false);
      assert.equal(harness.partners.get(p1._id.toHexString())?.walletBalance, 100);

      const pNeg = harness.seedPartner({ walletBalance: -20 });
      harness.seedOpening(pNeg._id, RiderLedgerBucket.WALLET, 0);
      const negRes = await adjustRiderWallet({
        partnerId: pNeg._id.toHexString(),
        delta: -10,
        idempotencyKey: 'adj:neg',
        actor: ADMIN_ACTOR,
      });
      assert.equal(negRes.success, false);
      assert.match(negRes.error, /negative.*manual review/i);
      assert.equal(harness.partners.get(pNeg._id.toHexString())?.walletBalance, -20);
    });

    await test('S05: recordDeliveryCompletionEntries creates commission+COD, skips COD=0, and aborts on duplicate COD', async () => {
      const p = harness.seedPartner({ walletBalance: 100, codCollectedBalance: 200 });
      harness.seedOpening(p._id, RiderLedgerBucket.WALLET, 100);
      harness.seedOpening(p._id, RiderLedgerBucket.COD, 200);
      const res1 = await recordDeliveryCompletionEntries({
        partnerId: p._id.toHexString(),
        assignmentId: new Types.ObjectId().toHexString(),
        orderId: new Types.ObjectId().toHexString(),
        orderNumber: 'ORD-1001',
        commissionAmount: 150,
        codAmount: 2500,
        actor: RIDER_ACTOR,
      });
      assert.equal(res1.success, true);
      if (res1.success) {
        assert.ok(res1.data.codEntry !== null);
        assert.equal(res1.data.walletAfter, 250);
        assert.equal(res1.data.codAfter, 2700);
      }

      const res2 = await recordDeliveryCompletionEntries({
        partnerId: p._id.toHexString(),
        assignmentId: new Types.ObjectId().toHexString(),
        orderId: new Types.ObjectId().toHexString(),
        orderNumber: 'ORD-1002',
        commissionAmount: 150,
        codAmount: 0,
        actor: RIDER_ACTOR,
      });
      assert.equal(res2.success, true);
      if (res2.success) {
        assert.equal(res2.data.codEntry, null);
      }

      const ledgerBeforeDup = harness.ledger.length;
      const walletBeforeDup = harness.partners.get(p._id.toHexString())?.walletBalance;
      harness.config.failNextLedgerCreateError = makeDuplicateError(
        'assignment_cod_collected_unique',
        { assignmentId: 1 }
      );
      harness.config.failNextLedgerCreateOnCall = harness.ledgerCreateCallCount + 2;

      const res3 = await recordDeliveryCompletionEntries({
        partnerId: p._id.toHexString(),
        assignmentId: new Types.ObjectId().toHexString(),
        orderId: new Types.ObjectId().toHexString(),
        orderNumber: 'ORD-1003',
        commissionAmount: 150,
        codAmount: 1000,
        actor: RIDER_ACTOR,
      });
      assert.equal(res3.success, false);
      assert.match(res3.error, /already been recorded for this assignment/i);
      assert.equal(harness.ledger.length, ledgerBeforeDup);
      assert.equal(harness.partners.get(p._id.toHexString())?.walletBalance, walletBeforeDup);
    });

    await test('S06: reconcileRiderLedger reports PASS and FAIL (drift) accurately', async () => {
      const p = harness.seedPartner({ walletBalance: 650, codCollectedBalance: 1000 });
      harness.seedOpening(p._id, RiderLedgerBucket.WALLET, 500);
      harness.seedLedger({
        partnerId: p._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
        direction: RiderLedgerDirection.CREDIT,
        amount: 150,
        signedDelta: 150,
      });
      harness.seedOpening(p._id, RiderLedgerBucket.COD, 1200);

      const rec = await reconcileRiderLedger(p._id.toHexString(), ADMIN_ACTOR);
      assert.equal(rec.success, true);
      if (rec.success) {
        assert.equal(rec.data.wallet.status, 'PASS');
        assert.equal(rec.data.wallet.balanced, true);
        assert.equal(rec.data.wallet.drift, 0);
        assert.equal(rec.data.wallet.openingEntryCount, 1);
        assert.equal(rec.data.cod.status, 'FAIL');
        assert.equal(rec.data.cod.reason, 'BALANCE_DRIFT');
        assert.equal(rec.data.cod.balanced, false);
        assert.equal(rec.data.cod.drift, -200);
        assert.equal(rec.data.cod.openingEntryCount, 1);
      }
    });

    await test('S07: handleActionError safely maps TransactionUnavailableError and E11000 without leaking DB internals', async () => {
      const txRes = handleActionError(
        new TransactionUnavailableError('raw internal host:27017', 'Single', 'STANDALONE')
      );
      assert.equal(txRes.success, false);
      assert.doesNotMatch(txRes.error, /27017/);
      assert.match(txRes.error, /Transaction service unavailable/i);

      const dupOpen = handleActionError(
        makeDuplicateError('partner_bucket_opening_unique', { partnerId: 1, bucket: 1 })
      );
      assert.equal(dupOpen.success, false);
      assert.equal(
        dupOpen.error,
        'An opening balance entry already exists for this rider and bucket.'
      );
      assert.doesNotMatch(dupOpen.error, /E11000|shoes_app_db/);

      const dupRev = handleActionError(
        makeDuplicateError('reverses_entry_unique', { reversesEntryId: 1 })
      );
      assert.equal(dupRev.success, false);
      assert.equal(dupRev.error, 'This ledger entry has already been reversed.');
      assert.doesNotMatch(dupRev.error, /E11000|shoes_app_db/);

      const dupKey = handleActionError(
        makeDuplicateError('partner_idempotency_unique', { idempotencyKey: 1 })
      );
      assert.equal(dupKey.success, false);
      assert.match(dupKey.error, /idempotency key/i);
      assert.doesNotMatch(dupKey.error, /E11000|shoes_app_db/);

      const dupAssign = handleActionError(
        makeDuplicateError('assignment_delivery_commission_unique', { assignmentId: 1 })
      );
      assert.equal(dupAssign.success, false);
      assert.match(dupAssign.error, /already been recorded/i);
      assert.doesNotMatch(dupAssign.error, /E11000|shoes_app_db/);

      const dupGeneric = handleActionError(makeDuplicateError('some_other_index', {}));
      assert.equal(dupGeneric.success, false);
      assert.doesNotMatch(dupGeneric.error, /E11000|shoes_app_db/);

      const appErr = handleActionError(new AppError('Controlled message'));
      assert.equal(appErr.success, false);
      assert.equal(appErr.error, 'Controlled message');
    });

    await test('S08: reconcileRiderLedger reports UNINITIALIZED, DUPLICATE_OPENING_BALANCE, INVALID_LIVE_BALANCE, NEGATIVE_LEGACY, and NEGATIVE_LIVE_BALANCE', async () => {
      const pUninit = harness.seedPartner({ walletBalance: 0, codCollectedBalance: -150 });
      const recUninit = await reconcileRiderLedger(pUninit._id.toHexString(), ADMIN_ACTOR);
      assert.equal(recUninit.success, true);
      if (recUninit.success) {
        assert.equal(recUninit.data.wallet.status, 'UNINITIALIZED');
        assert.equal(recUninit.data.wallet.reason, 'MISSING_OPENING_BALANCE');
        assert.equal(recUninit.data.wallet.balanced, false);
        assert.equal(recUninit.data.cod.status, 'FAIL');
        assert.equal(recUninit.data.cod.reason, 'NEGATIVE_LEGACY_BALANCE_MANUAL_REVIEW');
        assert.equal(recUninit.data.cod.balanced, false);
      }

      const pDup = harness.seedPartner({ walletBalance: 500, codCollectedBalance: Number.NaN });
      harness.seedOpening(pDup._id, RiderLedgerBucket.WALLET, 500);
      harness.seedOpening(pDup._id, RiderLedgerBucket.WALLET, 500);
      const recDup = await reconcileRiderLedger(pDup._id.toHexString(), ADMIN_ACTOR);
      assert.equal(recDup.success, true);
      if (recDup.success) {
        assert.equal(recDup.data.wallet.status, 'FAIL');
        assert.equal(recDup.data.wallet.reason, 'DUPLICATE_OPENING_BALANCE');
        assert.equal(recDup.data.wallet.openingEntryCount, 2);
        assert.equal(recDup.data.wallet.balanced, false);
        assert.equal(recDup.data.cod.status, 'FAIL');
        assert.equal(recDup.data.cod.reason, 'INVALID_LIVE_BALANCE');
        assert.equal(recDup.data.cod.balanced, false);
      }

      const pNegLive = harness.seedPartner({ walletBalance: -100, codCollectedBalance: 0 });
      harness.seedOpening(pNegLive._id, RiderLedgerBucket.WALLET, 0);
      harness.seedLedger({
        partnerId: pNegLive._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.ADMIN_ADJUSTMENT_DEBIT,
        direction: RiderLedgerDirection.DEBIT,
        amount: 100,
        signedDelta: -100,
      });
      harness.seedOpening(pNegLive._id, RiderLedgerBucket.COD, 0);
      const recNegLive = await reconcileRiderLedger(pNegLive._id.toHexString(), ADMIN_ACTOR);
      assert.equal(recNegLive.success, true);
      if (recNegLive.success) {
        assert.equal(recNegLive.data.wallet.status, 'FAIL');
        assert.equal(recNegLive.data.wallet.reason, 'NEGATIVE_LIVE_BALANCE');
        assert.equal(recNegLive.data.wallet.balanced, false);
        assert.equal(recNegLive.data.cod.status, 'PASS');
        assert.equal(recNegLive.data.cod.balanced, true);
      }
    });

    await test('S09: reconcileRiderLedger fails closed with INVALID_LEDGER_ENTRY on non-finite, null, missing, string, and overflowing values while valid entries PASS', async () => {
      const assertAllNumericFieldsFinite = (
        bucket: {
          liveBalance: number;
          ledgerBalance: number;
          openingBalance: number;
          signedDeltaSum: number;
          drift: number;
          entryCount: number;
          openingEntryCount: number;
        },
        label: string
      ) => {
        const numericKeys = [
          'liveBalance',
          'ledgerBalance',
          'openingBalance',
          'signedDeltaSum',
          'drift',
          'entryCount',
          'openingEntryCount',
        ] as const;
        for (const k of numericKeys) {
          const v = bucket[k];
          assert.equal(
            typeof v === 'number' && Number.isFinite(v),
            true,
            `${label}: field ${k} must be a finite number, got ${String(v)}`
          );
        }
      };

      const assertInvalidLedgerEntry = (
        bucket: {
          status: string;
          reason?: string;
          balanced: boolean;
          liveBalance: number;
          ledgerBalance: number;
          openingBalance: number;
          signedDeltaSum: number;
          drift: number;
          entryCount: number;
          openingEntryCount: number;
        },
        label: string
      ) => {
        assert.equal(bucket.status, 'FAIL', `${label}: status`);
        assert.equal(bucket.reason, 'INVALID_LEDGER_ENTRY', `${label}: reason`);
        assert.equal(bucket.balanced, false, `${label}: balanced`);
        assertAllNumericFieldsFinite(bucket, label);
      };

      const badValues: Array<{ label: string; value: unknown; deleteField?: boolean }> = [
        { label: 'NaN', value: Number.NaN },
        { label: '+Infinity', value: Number.POSITIVE_INFINITY },
        { label: '-Infinity', value: Number.NEGATIVE_INFINITY },
        { label: 'null', value: null },
        { label: 'undefined', value: undefined },
        { label: 'missing', value: undefined, deleteField: true },
        { label: 'string-numeric', value: '500' },
        { label: 'string-zero', value: '0' },
        { label: 'string-empty', value: '' },
      ];

      // 1. Malformed opening balanceAfter (with matching liveBalance 0/500 to catch JS coercion)
      for (const bad of badValues) {
        const liveBalance = bad.label === 'string-numeric' ? 500 : 0;
        const p = harness.seedPartner({ walletBalance: liveBalance, codCollectedBalance: 0 });
        const opening = harness.seedOpening(p._id, RiderLedgerBucket.WALLET, liveBalance);
        if (bad.deleteField) {
          delete (opening as unknown as Record<string, unknown>).balanceAfter;
          assert.equal('balanceAfter' in opening, false);
        } else {
          (opening as unknown as Record<string, unknown>).balanceAfter = bad.value;
          assert.equal(Object.is(opening.balanceAfter, bad.value), true);
        }
        harness.seedOpening(p._id, RiderLedgerBucket.COD, 0);

        const rec = await reconcileRiderLedger(p._id.toHexString(), ADMIN_ACTOR);
        assert.equal(rec.success, true);
        if (rec.success) {
          assertInvalidLedgerEntry(rec.data.wallet, `opening.balanceAfter=${bad.label}`);
          assert.equal(rec.data.cod.status, 'PASS');
        }
      }

      // 2. Malformed non-opening signedDelta (with openingBalance === liveBalance so NaN/null/string coercion would otherwise PASS)
      for (const bad of badValues) {
        const liveBalance = bad.label === 'string-numeric' ? 500 : 0;
        const p = harness.seedPartner({ walletBalance: liveBalance, codCollectedBalance: 0 });
        harness.seedOpening(p._id, RiderLedgerBucket.WALLET, 0);
        const entry = harness.seedLedger({
          partnerId: p._id,
          bucket: RiderLedgerBucket.WALLET,
          entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
          direction: RiderLedgerDirection.CREDIT,
          amount: 100,
          signedDelta: bad.deleteField ? 0 : (bad.value as number),
        });
        if (bad.deleteField) {
          delete (entry as unknown as Record<string, unknown>).signedDelta;
          assert.equal('signedDelta' in entry, false);
        } else {
          assert.equal(Object.is(entry.signedDelta, bad.value), true);
        }
        harness.seedOpening(p._id, RiderLedgerBucket.COD, 0);

        const rec = await reconcileRiderLedger(p._id.toHexString(), ADMIN_ACTOR);
        assert.equal(rec.success, true);
        if (rec.success) {
          assertInvalidLedgerEntry(rec.data.wallet, `entry.signedDelta=${bad.label}`);
          assert.equal(rec.data.cod.status, 'PASS');
        }
      }

      // 3. Cancelling +Infinity opening and -Infinity signedDelta (produces NaN sum/drift)
      const pInfCancel = harness.seedPartner({ walletBalance: 0, codCollectedBalance: 0 });
      harness.seedOpening(pInfCancel._id, RiderLedgerBucket.WALLET, Number.POSITIVE_INFINITY);
      harness.seedLedger({
        partnerId: pInfCancel._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.ADMIN_ADJUSTMENT_DEBIT,
        direction: RiderLedgerDirection.DEBIT,
        amount: 0,
        signedDelta: Number.NEGATIVE_INFINITY,
      });
      harness.seedOpening(pInfCancel._id, RiderLedgerBucket.COD, 0);
      const recInfCancel = await reconcileRiderLedger(pInfCancel._id.toHexString(), ADMIN_ACTOR);
      assert.equal(recInfCancel.success, true);
      if (recInfCancel.success) {
        assertInvalidLedgerEntry(recInfCancel.data.wallet, 'opening=+Inf,delta=-Inf');
      }

      // 4. Finite running-sum overflow (1e308 + 1e308 -> Infinity)
      const pRunOverflow = harness.seedPartner({ walletBalance: 0, codCollectedBalance: 0 });
      harness.seedOpening(pRunOverflow._id, RiderLedgerBucket.WALLET, 0);
      harness.seedLedger({
        partnerId: pRunOverflow._id,
        bucket: RiderLedgerBucket.WALLET,
        signedDelta: 1e308,
      });
      harness.seedLedger({
        partnerId: pRunOverflow._id,
        bucket: RiderLedgerBucket.WALLET,
        signedDelta: 1e308,
      });
      harness.seedOpening(pRunOverflow._id, RiderLedgerBucket.COD, 0);
      const recRunOverflow = await reconcileRiderLedger(pRunOverflow._id.toHexString(), ADMIN_ACTOR);
      assert.equal(recRunOverflow.success, true);
      if (recRunOverflow.success) {
        assertInvalidLedgerEntry(recRunOverflow.data.wallet, 'running-sum overflow');
      }

      // 5. Finite opening + signedDelta overflow into ledgerBalance (1e308 + 1e308 -> Infinity)
      const pLedgerOverflow = harness.seedPartner({ walletBalance: 0, codCollectedBalance: 0 });
      harness.seedOpening(pLedgerOverflow._id, RiderLedgerBucket.WALLET, 1e308);
      harness.seedLedger({
        partnerId: pLedgerOverflow._id,
        bucket: RiderLedgerBucket.WALLET,
        signedDelta: 1e308,
      });
      harness.seedOpening(pLedgerOverflow._id, RiderLedgerBucket.COD, 0);
      const recLedgerOverflow = await reconcileRiderLedger(
        pLedgerOverflow._id.toHexString(),
        ADMIN_ACTOR
      );
      assert.equal(recLedgerOverflow.success, true);
      if (recLedgerOverflow.success) {
        assertInvalidLedgerEntry(recLedgerOverflow.data.wallet, 'ledgerBalance overflow');
      }

      // 6. Finite liveBalance - ledgerBalance overflow into drift (openingEntryCount 0 and 1)
      const pDriftOverflow = harness.seedPartner({
        walletBalance: 1e308,
        codCollectedBalance: 1e308,
      });
      harness.seedOpening(pDriftOverflow._id, RiderLedgerBucket.WALLET, -1e308);
      harness.seedLedger({
        partnerId: pDriftOverflow._id,
        bucket: RiderLedgerBucket.COD,
        signedDelta: -1e308,
      });
      const recDriftOverflow = await reconcileRiderLedger(
        pDriftOverflow._id.toHexString(),
        ADMIN_ACTOR
      );
      assert.equal(recDriftOverflow.success, true);
      if (recDriftOverflow.success) {
        assertInvalidLedgerEntry(recDriftOverflow.data.wallet, 'drift overflow opening=1');
        assertInvalidLedgerEntry(recDriftOverflow.data.cod, 'drift overflow opening=0');
      }

      // 7. Missing opening balance with corrupted signedDelta fails closed (never UNINITIALIZED)
      const pNoOpeningBad = harness.seedPartner({ walletBalance: 0, codCollectedBalance: 0 });
      harness.seedLedger({
        partnerId: pNoOpeningBad._id,
        bucket: RiderLedgerBucket.WALLET,
        signedDelta: Number.NaN,
      });
      const badNullCod = harness.seedLedger({
        partnerId: pNoOpeningBad._id,
        bucket: RiderLedgerBucket.COD,
        signedDelta: null as unknown as number,
      });
      assert.equal(badNullCod.signedDelta, null);
      const recNoOpeningBad = await reconcileRiderLedger(
        pNoOpeningBad._id.toHexString(),
        ADMIN_ACTOR
      );
      assert.equal(recNoOpeningBad.success, true);
      if (recNoOpeningBad.success) {
        assertInvalidLedgerEntry(recNoOpeningBad.data.wallet, 'opening=0,delta=NaN');
        assertInvalidLedgerEntry(recNoOpeningBad.data.cod, 'opening=0,delta=null');
      }

      // 8. Valid positive, zero, and decimal cases still return PASS
      const pValid = harness.seedPartner({ walletBalance: 0.3, codCollectedBalance: 0 });
      harness.seedOpening(pValid._id, RiderLedgerBucket.WALLET, 0.1);
      harness.seedLedger({
        partnerId: pValid._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
        direction: RiderLedgerDirection.CREDIT,
        amount: 0.2,
        signedDelta: 0.2,
      });
      harness.seedOpening(pValid._id, RiderLedgerBucket.COD, 0);
      const recValid = await reconcileRiderLedger(pValid._id.toHexString(), ADMIN_ACTOR);
      assert.equal(recValid.success, true);
      if (recValid.success) {
        assert.equal(recValid.data.wallet.status, 'PASS');
        assert.equal(recValid.data.wallet.balanced, true);
        assert.equal(recValid.data.cod.status, 'PASS');
        assert.equal(recValid.data.cod.balanced, true);
        assertAllNumericFieldsFinite(recValid.data.wallet, 'valid decimal wallet');
        assertAllNumericFieldsFinite(recValid.data.cod, 'valid zero cod');
      }

      const pValidPos = harness.seedPartner({ walletBalance: 1250.5, codCollectedBalance: 3000 });
      harness.seedOpening(pValidPos._id, RiderLedgerBucket.WALLET, 1000);
      harness.seedLedger({
        partnerId: pValidPos._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
        direction: RiderLedgerDirection.CREDIT,
        amount: 250.5,
        signedDelta: 250.5,
      });
      harness.seedOpening(pValidPos._id, RiderLedgerBucket.COD, 3500);
      harness.seedLedger({
        partnerId: pValidPos._id,
        bucket: RiderLedgerBucket.COD,
        entryType: RiderLedgerEntryType.COD_OFFICE_SETTLEMENT,
        direction: RiderLedgerDirection.DECREASE,
        amount: 500,
        signedDelta: -500,
      });
      const recValidPos = await reconcileRiderLedger(pValidPos._id.toHexString(), ADMIN_ACTOR);
      assert.equal(recValidPos.success, true);
      if (recValidPos.success) {
        assert.equal(recValidPos.data.wallet.status, 'PASS');
        assert.equal(recValidPos.data.wallet.balanced, true);
        assert.equal(recValidPos.data.cod.status, 'PASS');
        assert.equal(recValidPos.data.cod.balanced, true);
      }
    });

    // Keep TS import assertion clear for IRiderLedgerEntry type usage
    const _typeCheck: IRiderLedgerEntry[] = [];
    assert.equal(_typeCheck.length, 0);
  } finally {
    harness.restore();
  }

  console.log(`\nSummary: ${passed} passed, ${failures.length} failed.`);
  if (failures.length > 0) {
    process.exitCode = 1;
  }
}

runTests().catch((err: unknown) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
