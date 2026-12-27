/**
 * @file scripts/rider-ledger-actions-test.ts
 * @description Strictly OFFLINE unit + mocked-transaction + RBAC + static UI verification suite
 * for Phase 2C-D (`actions/rider-ledger.actions.ts`, `app/admin/rider-ledger/*`,
 * `app/admin/delivery-partners/DeliveryPartnersClient.tsx`, and `app/admin/AdminDashboardClient.tsx`).
 *
 * IMPORTANT:
 * - Never connects to MongoDB or MongoDB Atlas.
 * - Shims `server-only`, `next-auth`, and `@/lib/db/connect` in-memory.
 * - Exercises the real `verifyElevatedAdminAuth()`, real `actions/rider-ledger.actions.ts`,
 *   real `lib/services/rider-ledger.service.ts`, and real `executeWithOptionalTransaction()`
 *   against an in-memory per-session transactional snapshot mock.
 * - Real MongoDB replica-set ACID transactions, readConcern snapshot semantics, and partial
 *   unique indexes are NOT tested by this script.
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import Module from 'node:module';

// Mutable test-hook state for shimmed modules
let mockSession: {
  user?: {
    id?: string;
    role?: string;
    revoked?: boolean;
  };
} | null = null;
let mockDbConfigured = true;
let mockDbConnected = true;

const moduleRuntime = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalLoad = moduleRuntime._load;
moduleRuntime._load = function patchedPhase2cdLoad(
  request: string,
  parent: unknown,
  isMain: boolean
): unknown {
  if (request === 'server-only') {
    return {};
  }
  if (request === 'next-auth') {
    return {
      getServerSession: async () => mockSession,
    };
  }
  if (request === '@/lib/db/connect' || request.endsWith('/lib/db/connect')) {
    return {
      connectToDatabase: async () => (mockDbConnected ? {} : null),
      isDatabaseConnected: () => mockDbConnected,
      isDatabaseConfigured: () => mockDbConfigured,
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

import type { Types as TypesNS } from 'mongoose';
import type { ActionResult } from '../lib/response';
import type {
  DeliveryPartnerStatus as DeliveryPartnerStatusType,
  Department as DepartmentType,
  RiderLedgerActorType as RiderLedgerActorTypeType,
  RiderLedgerBucket as RiderLedgerBucketType,
  RiderLedgerDirection as RiderLedgerDirectionType,
  RiderLedgerEntryType as RiderLedgerEntryTypeType,
  UserRole as UserRoleType,
} from '../types';

const mongoose = require('mongoose') as typeof import('mongoose');
const { Types } = mongoose;
const {
  adjustRiderWalletAction,
  getRiderLedgerStatementAction,
  getRidersForLedgerAction,
  reconcileRiderLedgerAction,
  reverseRiderLedgerEntryAction,
  settleRiderCodAction,
} = require('../actions/rider-ledger.actions') as typeof import('../actions/rider-ledger.actions');
const { resetTransactionTopologyCache } = require('../lib/services/wallet.service') as typeof import('../lib/services/wallet.service');
const { DeliveryPartner } = require('../models/DeliveryPartner') as typeof import('../models/DeliveryPartner');
const { RiderLedgerEntry } = require('../models/RiderLedgerEntry') as typeof import('../models/RiderLedgerEntry');
const { User } = require('../models/User') as typeof import('../models/User');
const {
  DeliveryPartnerStatus,
  Department,
  RiderLedgerActorType,
  RiderLedgerBucket,
  RiderLedgerDirection,
  RiderLedgerEntryType,
  UserRole,
} = require('../types') as typeof import('../types');

type ObjectId = TypesNS.ObjectId;
type DeliveryPartnerStatus = DeliveryPartnerStatusType;
type Department = DepartmentType;
type RiderLedgerActorType = RiderLedgerActorTypeType;
type RiderLedgerBucket = RiderLedgerBucketType;
type RiderLedgerDirection = RiderLedgerDirectionType;
type RiderLedgerEntryType = RiderLedgerEntryTypeType;
type UserRole = UserRoleType;

interface MockUserDoc {
  _id: ObjectId;
  role: UserRole;
  department?: Department | null;
  permissions: string[];
  isDeleted: boolean;
  isActive: boolean;
}

interface MockPartnerDoc {
  _id: ObjectId;
  name: string;
  phone: string;
  city: string;
  status: DeliveryPartnerStatus;
  walletBalance: unknown;
  codCollectedBalance: unknown;
  totalDeliveries: number;
  isDeleted: boolean;
  password?: string;
  tokenVersion?: number;
}

interface MockLedgerDoc {
  _id: ObjectId;
  partnerId: ObjectId;
  bucket: RiderLedgerBucket;
  entryType: RiderLedgerEntryType;
  direction: RiderLedgerDirection;
  amount: number;
  signedDelta: number;
  balanceBefore: number;
  balanceAfter: number;
  actorType: RiderLedgerActorType;
  actorId: string;
  actorName?: string;
  note?: string;
  idempotencyKey: string;
  reversesEntryId?: ObjectId;
  assignmentId?: ObjectId;
  orderId?: ObjectId;
  orderNumber?: string;
  metadata?: { expectedBalance?: number; cutoverBatchId?: string };
  createdAt: Date;
}

interface MockSessionObj {
  __id: number;
  active: boolean;
  aborted: boolean;
  committed: boolean;
  ended: boolean;
  startTransaction: () => void;
  commitTransaction: () => Promise<void>;
  abortTransaction: () => Promise<void>;
  endSession: () => Promise<void>;
  inTransaction: () => boolean;
}

interface MockTxSnapshot {
  partners: Map<string, MockPartnerDoc>;
  ledger: MockLedgerDoc[];
}

let usersDb = new Map<string, MockUserDoc>();
let partnersDb = new Map<string, MockPartnerDoc>();
let ledgerDb: MockLedgerDoc[] = [];
let txSnapshots = new Map<number, MockTxSnapshot>();
let sessionSeq = 0;
let ledgerCreateCount = 0;
let ledgerWriteCount = 0;
let partnerUpdateCount = 0;
let recordedSessionIds: Array<{ op: string; sessionId: number | null }> = [];
let failNextLedgerCreateError: Error | null = null;
let mockTopology: 'replica' | 'standalone' = 'replica';

function clonePartner(doc: MockPartnerDoc): MockPartnerDoc {
  return { ...doc };
}

function cloneLedger(doc: MockLedgerDoc): MockLedgerDoc {
  return {
    ...doc,
    createdAt: new Date(doc.createdAt.getTime()),
    metadata: doc.metadata ? { ...doc.metadata } : undefined,
  };
}

function getPartnerStore(session: unknown): Map<string, MockPartnerDoc> {
  const s = session as MockSessionObj | null | undefined;
  if (s && s.active && txSnapshots.has(s.__id)) {
    return txSnapshots.get(s.__id)!.partners;
  }
  return partnersDb;
}

function getLedgerStore(session: unknown): MockLedgerDoc[] {
  const s = session as MockSessionObj | null | undefined;
  if (s && s.active && txSnapshots.has(s.__id)) {
    return txSnapshots.get(s.__id)!.ledger;
  }
  return ledgerDb;
}

function extractSessionId(session: unknown): number | null {
  const s = session as MockSessionObj | null | undefined;
  return s && typeof s.__id === 'number' ? s.__id : null;
}

function matchesRegex(val: unknown, regex: RegExp): boolean {
  return typeof val === 'string' && regex.test(val);
}

function matchesQuery(doc: Record<string, unknown>, query: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(query)) {
    if (key === '$or' && Array.isArray(cond)) {
      if (!cond.some((branch) => matchesQuery(doc, branch as Record<string, unknown>))) {
        return false;
      }
      continue;
    }
    const value = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !(cond instanceof RegExp)) {
      const ops = cond as Record<string, unknown>;
      if ('$in' in ops && Array.isArray(ops.$in)) {
        if (!ops.$in.some((item) => String(item) === String(value))) return false;
      }
      if ('$gte' in ops && typeof ops.$gte === 'number') {
        if (typeof value !== 'number' || value < ops.$gte) return false;
      }
      if ('$gt' in ops && typeof ops.$gt === 'number') {
        if (typeof value !== 'number' || value <= ops.$gt) return false;
      }
      if ('$ne' in ops) {
        if (String(value) === String(ops.$ne)) return false;
      }
      continue;
    }
    if (cond instanceof RegExp) {
      if (!matchesRegex(value, cond)) return false;
      continue;
    }
    if (cond instanceof Types.ObjectId) {
      if (String(value) !== String(cond)) return false;
      continue;
    }
    if (value !== cond) {
      return false;
    }
  }
  return true;
}

function applySelect(doc: Record<string, unknown> | null, fields?: string): Record<string, unknown> | null {
  if (!doc || !fields) return doc;
  const parts = fields.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return doc;
  const isExclusion = parts.every((p) => p.startsWith('-'));
  if (isExclusion) {
    const out: Record<string, unknown> = { ...doc };
    for (const p of parts) delete out[p.slice(1)];
    return out;
  }
  const out: Record<string, unknown> = { _id: doc._id };
  for (const p of parts) {
    if (!p.startsWith('-') && p in doc) out[p] = doc[p];
  }
  return out;
}

function makeChainQuery<T>(resolver: (state: {
  session: unknown;
  fields?: string;
  sortSpec?: Record<string, 1 | -1>;
  skipCount?: number;
  limitCount?: number;
}) => T) {
  const state: {
    session: unknown;
    fields?: string;
    sortSpec?: Record<string, 1 | -1>;
    skipCount?: number;
    limitCount?: number;
  } = { session: null };

  const query = {
    select(fields: string) {
      state.fields = fields;
      return query;
    },
    sort(spec: Record<string, 1 | -1>) {
      state.sortSpec = spec;
      return query;
    },
    skip(count: number) {
      state.skipCount = count;
      return query;
    },
    limit(count: number) {
      state.limitCount = count;
      return query;
    },
    session(s: unknown) {
      state.session = s;
      return query;
    },
    async lean() {
      return resolver(state);
    },
    then(onFulfilled?: (v: T) => unknown, onRejected?: (e: unknown) => unknown) {
      return Promise.resolve()
        .then(() => resolver(state))
        .then(onFulfilled, onRejected);
    },
  };
  return query;
}

function sortDocs<T extends Record<string, unknown>>(docs: T[], sortSpec?: Record<string, 1 | -1>): T[] {
  if (!sortSpec) return docs;
  const entries = Object.entries(sortSpec);
  return [...docs].sort((a, b) => {
    for (const [field, dir] of entries) {
      const av = a[field];
      const bv = b[field];
      if (av instanceof Date && bv instanceof Date) {
        const diff = av.getTime() - bv.getTime();
        if (diff !== 0) return diff * dir;
        continue;
      }
      if (typeof av === 'boolean' && typeof bv === 'boolean') {
        const diff = Number(av) - Number(bv);
        if (diff !== 0) return diff * dir;
        continue;
      }
      if (typeof av === 'number' && typeof bv === 'number') {
        const diff = av - bv;
        if (diff !== 0) return diff * dir;
        continue;
      }
      const as = String(av ?? '');
      const bs = String(bv ?? '');
      if (as !== bs) return as < bs ? -dir : dir;
    }
    return 0;
  });
}

function installMocks() {
  resetTransactionTopologyCache();

  // Mock mongoose.connection for topology check
  Object.defineProperty(mongoose, 'connection', {
    configurable: true,
    value: {
      readyState: 1,
      getClient: () => ({
        topology: {
          description: {
            type: mockTopology === 'replica' ? 'ReplicaSetWithPrimary' : 'Single',
          },
        },
        db: () => ({
          admin: () => ({
            command: async () =>
              mockTopology === 'replica'
                ? { setName: 'atlas-rs', isWritablePrimary: true }
                : { isWritablePrimary: true },
          }),
        }),
      }),
      db: {
        admin: () => ({
          command: async () =>
            mockTopology === 'replica'
              ? { setName: 'atlas-rs', isWritablePrimary: true }
              : { isWritablePrimary: true },
        }),
      },
    },
  });

  // Mock mongoose.startSession with per-session snapshot isolation
  (mongoose as unknown as { startSession: () => Promise<MockSessionObj> }).startSession =
    async () => {
      const id = ++sessionSeq;
      const session: MockSessionObj = {
        __id: id,
        active: false,
        aborted: false,
        committed: false,
        ended: false,
        startTransaction() {
          session.active = true;
          session.aborted = false;
          session.committed = false;
          const pSnap = new Map<string, MockPartnerDoc>();
          for (const [k, v] of partnersDb.entries()) pSnap.set(k, clonePartner(v));
          txSnapshots.set(id, {
            partners: pSnap,
            ledger: ledgerDb.map(cloneLedger),
          });
        },
        async commitTransaction() {
          const snap = txSnapshots.get(id);
          if (snap) {
            partnersDb = snap.partners;
            ledgerDb = snap.ledger;
            txSnapshots.delete(id);
          }
          session.active = false;
          session.committed = true;
        },
        async abortTransaction() {
          txSnapshots.delete(id);
          session.active = false;
          session.aborted = true;
        },
        async endSession() {
          txSnapshots.delete(id);
          session.active = false;
          session.ended = true;
        },
        inTransaction() {
          return session.active;
        },
      };
      return session;
    };

  // Mock User.findById (used by real verifyElevatedAdminAuth)
  (User as unknown as { findById: (id: unknown) => unknown }).findById = (id: unknown) =>
    makeChainQuery((state) => {
      const doc = usersDb.get(String(id));
      if (!doc) return null;
      return applySelect(doc as unknown as Record<string, unknown>, state.fields);
    });

  // Mock DeliveryPartner methods
  (DeliveryPartner as unknown as { findById: (id: unknown) => unknown }).findById = (id: unknown) =>
    makeChainQuery((state) => {
      recordedSessionIds.push({ op: 'partner.findById', sessionId: extractSessionId(state.session) });
      const store = getPartnerStore(state.session);
      const doc = store.get(String(id));
      if (!doc) return null;
      return applySelect(clonePartner(doc) as unknown as Record<string, unknown>, state.fields);
    });

  (DeliveryPartner as unknown as { find: (q?: Record<string, unknown>) => unknown }).find = (
    q: Record<string, unknown> = {}
  ) =>
    makeChainQuery((state) => {
      const store = getPartnerStore(state.session);
      let rows = Array.from(store.values())
        .filter((d) => matchesQuery(d as unknown as Record<string, unknown>, q))
        .map((d) => clonePartner(d) as unknown as Record<string, unknown>);
      rows = sortDocs(rows, state.sortSpec);
      if (state.skipCount) rows = rows.slice(state.skipCount);
      if (state.limitCount !== undefined) rows = rows.slice(0, state.limitCount);
      return rows.map((r) => applySelect(r, state.fields));
    });

  (
    DeliveryPartner as unknown as {
      findOneAndUpdate: (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        options?: { session?: unknown; new?: boolean; returnDocument?: 'before' | 'after' }
      ) => unknown;
    }
  ).findOneAndUpdate = (filter, update, options) => {
    const exec = () => {
      partnerUpdateCount++;
      recordedSessionIds.push({
        op: 'partner.findOneAndUpdate',
        sessionId: extractSessionId(options?.session),
      });
      const store = getPartnerStore(options?.session);
      const id = filter._id ? String(filter._id) : null;
      if (!id) return null;
      const doc = store.get(id);
      if (!doc) return null;
      if (!matchesQuery(doc as unknown as Record<string, unknown>, filter)) return null;

      const before = clonePartner(doc);
      const updated = clonePartner(doc);
      if (update.$inc && typeof update.$inc === 'object') {
        for (const [k, v] of Object.entries(update.$inc as Record<string, number>)) {
          const cur = Number((updated as unknown as Record<string, unknown>)[k] ?? 0);
          (updated as unknown as Record<string, unknown>)[k] = Number((cur + v).toFixed(10));
        }
      }
      if (update.$set && typeof update.$set === 'object') {
        for (const [k, v] of Object.entries(update.$set as Record<string, unknown>)) {
          (updated as unknown as Record<string, unknown>)[k] = v;
        }
      }
      store.set(id, updated);
      const returnBefore = options?.returnDocument === 'before' || options?.new === false;
      return (returnBefore ? before : clonePartner(updated)) as unknown as Record<string, unknown>;
    };
    return {
      session(s: unknown) {
        options = { ...options, session: s };
        return this;
      },
      async lean() {
        return exec();
      },
      then(onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) {
        return Promise.resolve().then(exec).then(onFulfilled, onRejected);
      },
    };
  };

  // Mock RiderLedgerEntry methods
  (RiderLedgerEntry as unknown as { findById: (id: unknown) => unknown }).findById = (id: unknown) =>
    makeChainQuery((state) => {
      recordedSessionIds.push({ op: 'ledger.findById', sessionId: extractSessionId(state.session) });
      const store = getLedgerStore(state.session);
      const doc = store.find((d) => String(d._id) === String(id));
      if (!doc) return null;
      return applySelect(cloneLedger(doc) as unknown as Record<string, unknown>, state.fields);
    });

  (RiderLedgerEntry as unknown as { findOne: (q: Record<string, unknown>) => unknown }).findOne = (
    q: Record<string, unknown>
  ) =>
    makeChainQuery((state) => {
      recordedSessionIds.push({ op: 'ledger.findOne', sessionId: extractSessionId(state.session) });
      const store = getLedgerStore(state.session);
      const doc = store.find((d) => matchesQuery(d as unknown as Record<string, unknown>, q));
      if (!doc) return null;
      return applySelect(cloneLedger(doc) as unknown as Record<string, unknown>, state.fields);
    });

  (RiderLedgerEntry as unknown as { find: (q?: Record<string, unknown>) => unknown }).find = (
    q: Record<string, unknown> = {}
  ) =>
    makeChainQuery((state) => {
      recordedSessionIds.push({ op: 'ledger.find', sessionId: extractSessionId(state.session) });
      const store = getLedgerStore(state.session);
      let rows = store
        .filter((d) => matchesQuery(d as unknown as Record<string, unknown>, q))
        .map((d) => cloneLedger(d) as unknown as Record<string, unknown>);
      rows = sortDocs(rows, state.sortSpec);
      if (state.skipCount) rows = rows.slice(state.skipCount);
      if (state.limitCount !== undefined) rows = rows.slice(0, state.limitCount);
      return rows.map((r) => applySelect(r, state.fields));
    });

  (
    RiderLedgerEntry as unknown as {
      create: (
        docs: Array<Partial<MockLedgerDoc>>,
        options?: { session?: unknown }
      ) => Promise<MockLedgerDoc[]>;
    }
  ).create = async (docs, options) => {
    ledgerCreateCount++;
    ledgerWriteCount++;
    recordedSessionIds.push({ op: 'ledger.create', sessionId: extractSessionId(options?.session) });
    if (failNextLedgerCreateError) {
      const err = failNextLedgerCreateError;
      failNextLedgerCreateError = null;
      throw err;
    }
    const store = getLedgerStore(options?.session);
    const created: MockLedgerDoc[] = [];
    for (const raw of docs) {
      // Simulate unique idempotencyKey index
      if (store.some((d) => d.idempotencyKey === raw.idempotencyKey)) {
        const dup = new Error('E11000 duplicate key error: idempotencyKey') as Error & {
          code: number;
          keyPattern: Record<string, number>;
        };
        dup.code = 11000;
        dup.keyPattern = { idempotencyKey: 1 };
        throw dup;
      }
      // Simulate unique reversesEntryId index
      if (
        raw.reversesEntryId &&
        store.some(
          (d) => d.reversesEntryId && String(d.reversesEntryId) === String(raw.reversesEntryId)
        )
      ) {
        const dup = new Error('E11000 duplicate key error: reversesEntryId') as Error & {
          code: number;
          keyPattern: Record<string, number>;
        };
        dup.code = 11000;
        dup.keyPattern = { reversesEntryId: 1 };
        throw dup;
      }
      const doc: MockLedgerDoc = {
        _id: raw._id ?? new Types.ObjectId(),
        partnerId: raw.partnerId as ObjectId,
        bucket: raw.bucket as RiderLedgerBucket,
        entryType: raw.entryType as RiderLedgerEntryType,
        direction: raw.direction as RiderLedgerDirection,
        amount: raw.amount as number,
        signedDelta: raw.signedDelta as number,
        balanceBefore: raw.balanceBefore as number,
        balanceAfter: raw.balanceAfter as number,
        actorType: raw.actorType as RiderLedgerActorType,
        actorId: raw.actorId as string,
        actorName: raw.actorName,
        note: raw.note,
        idempotencyKey: raw.idempotencyKey as string,
        reversesEntryId: raw.reversesEntryId,
        assignmentId: raw.assignmentId,
        orderId: raw.orderId,
        orderNumber: raw.orderNumber,
        metadata: raw.metadata,
        createdAt: raw.createdAt ?? new Date(),
      };
      store.push(doc);
      created.push(cloneLedger(doc));
    }
    return created;
  };
}

let totalTests = 0;
let passedTests = 0;

async function test(name: string, fn: () => Promise<void> | void) {
  totalTests++;
  try {
    await fn();
    passedTests++;
    console.log(`  PASS [${totalTests}] ${name}`);
  } catch (err) {
    console.error(`  FAIL [${totalTests}] ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

function resetFixtureState() {
  usersDb = new Map();
  partnersDb = new Map();
  ledgerDb = [];
  txSnapshots = new Map();
  ledgerCreateCount = 0;
  ledgerWriteCount = 0;
  partnerUpdateCount = 0;
  recordedSessionIds = [];
  failNextLedgerCreateError = null;
  mockDbConfigured = true;
  mockDbConnected = true;
  mockTopology = 'replica';
  resetTransactionTopologyCache();
}

function seedUser(
  role: UserRole,
  opts: { permissions?: string[]; isActive?: boolean; isDeleted?: boolean; department?: Department } = {}
): MockUserDoc {
  const user: MockUserDoc = {
    _id: new Types.ObjectId(),
    role,
    department: opts.department ?? (role === UserRole.MANAGER ? Department.DELIVERY : null),
    permissions: opts.permissions ?? [],
    isActive: opts.isActive ?? true,
    isDeleted: opts.isDeleted ?? false,
  };
  usersDb.set(String(user._id), user);
  return user;
}

function seedPartner(opts: {
  name?: string;
  phone?: string;
  city?: string;
  walletBalance?: unknown;
  codCollectedBalance?: unknown;
  isDeleted?: boolean;
  status?: DeliveryPartnerStatus;
  withOpening?: boolean;
  withWalletOpening?: boolean;
  withCodOpening?: boolean;
}): MockPartnerDoc {
  const wallet = opts.walletBalance ?? 1000;
  const cod = opts.codCollectedBalance ?? 2500;
  const partner: MockPartnerDoc = {
    _id: new Types.ObjectId(),
    name: opts.name ?? 'Test Rider',
    phone: opts.phone ?? '03001234567',
    city: opts.city ?? 'Peshawar',
    status: opts.status ?? DeliveryPartnerStatus.ACTIVE,
    walletBalance: wallet,
    codCollectedBalance: cod,
    totalDeliveries: 12,
    isDeleted: opts.isDeleted ?? false,
    password: 'hashed-secret-value',
    tokenVersion: 7,
  };
  partnersDb.set(String(partner._id), partner);

  const openWallet = opts.withWalletOpening ?? opts.withOpening ?? true;
  const openCod = opts.withCodOpening ?? opts.withOpening ?? true;

  if (openWallet && typeof wallet === 'number' && Number.isFinite(wallet) && wallet >= 0) {
    ledgerDb.push({
      _id: new Types.ObjectId(),
      partnerId: partner._id,
      bucket: RiderLedgerBucket.WALLET,
      entryType: RiderLedgerEntryType.OPENING_BALANCE,
      direction: RiderLedgerDirection.CREDIT,
      amount: wallet,
      signedDelta: 0,
      balanceBefore: wallet,
      balanceAfter: wallet,
      actorType: RiderLedgerActorType.SYSTEM,
      actorId: 'migration',
      note: 'Opening wallet balance',
      idempotencyKey: `opening:wallet:${String(partner._id)}`,
      createdAt: new Date(Date.now() - 60_000),
    });
  }

  if (openCod && typeof cod === 'number' && Number.isFinite(cod) && cod >= 0) {
    ledgerDb.push({
      _id: new Types.ObjectId(),
      partnerId: partner._id,
      bucket: RiderLedgerBucket.COD,
      entryType: RiderLedgerEntryType.OPENING_BALANCE,
      direction: RiderLedgerDirection.CREDIT,
      amount: cod,
      signedDelta: 0,
      balanceBefore: cod,
      balanceAfter: cod,
      actorType: RiderLedgerActorType.SYSTEM,
      actorId: 'migration',
      note: 'Opening COD balance',
      idempotencyKey: `opening:cod:${String(partner._id)}`,
      createdAt: new Date(Date.now() - 60_000),
    });
  }

  return partner;
}

function asUser(user: MockUserDoc, claimRole?: UserRole, revoked = false) {
  mockSession = {
    user: {
      id: String(user._id),
      role: claimRole ?? user.role,
      revoked,
    },
  };
}

function errorOf(res: { success: boolean; error?: string }): string {
  assert.equal(res.success, false, 'Expected action to fail');
  return res.error ?? '';
}

function okData<T>(res: ActionResult<T>): T {
  assert.equal(res.success, true, `Expected action to succeed: ${res.success ? '' : res.error}`);
  return (res as { success: true; data: T }).data;
}

async function main() {
  installMocks();

  console.log('\n=== Section A: RBAC & Server-Derived Actor Enforcement ===');

  await test('A1: GUEST (no session) denied on all 6 actions', async () => {
    resetFixtureState();
    const rider = seedPartner({});
    const entryId = String(ledgerDb[0]._id);
    mockSession = null;

    const results = [
      await settleRiderCodAction({ partnerId: String(rider._id), amountReceived: 100, idempotencyKey: 'g1', note: 'Guest attempt' }),
      await adjustRiderWalletAction({ partnerId: String(rider._id), direction: 'credit', amount: 100, idempotencyKey: 'g2', note: 'Guest attempt' }),
      await reverseRiderLedgerEntryAction({ expectedPartnerId: String(rider._id), originalEntryId: entryId, idempotencyKey: 'g3', note: 'Guest attempt' }),
      await reconcileRiderLedgerAction(String(rider._id)),
      await getRiderLedgerStatementAction({ partnerId: String(rider._id) }),
      await getRidersForLedgerAction({}),
    ];
    for (const r of results) {
      assert.match(errorOf(r), /Unauthorized/i);
    }
    assert.equal(ledgerWriteCount, 0);
  });

  for (const deniedRole of [UserRole.CUSTOMER, UserRole.RIDER, UserRole.MANAGER]) {
    await test(`A2: ${deniedRole} denied on all 6 actions`, async () => {
      resetFixtureState();
      const actor = seedUser(deniedRole);
      const rider = seedPartner({});
      const entryId = String(ledgerDb[0]._id);
      asUser(actor);

      const results = [
        await settleRiderCodAction({ partnerId: String(rider._id), amountReceived: 100, idempotencyKey: 'd1', note: 'Denied attempt' }),
        await adjustRiderWalletAction({ partnerId: String(rider._id), direction: 'credit', amount: 100, idempotencyKey: 'd2', note: 'Denied attempt' }),
        await reverseRiderLedgerEntryAction({ expectedPartnerId: String(rider._id), originalEntryId: entryId, idempotencyKey: 'd3', note: 'Denied attempt' }),
        await reconcileRiderLedgerAction(String(rider._id)),
        await getRiderLedgerStatementAction({ partnerId: String(rider._id) }),
        await getRidersForLedgerAction({}),
      ];
      for (const r of results) assert.match(errorOf(r), /Unauthorized/i);
      assert.equal(ledgerWriteCount, 0);
    });
  }

  await test('A3: MANAGER with legacy delivery:settle permission denied on all 6 actions', async () => {
    resetFixtureState();
    const mgr = seedUser(UserRole.MANAGER, { permissions: ['delivery:settle', 'delivery:manage'] });
    const rider = seedPartner({});
    const entryId = String(ledgerDb[0]._id);
    asUser(mgr);

    const results = [
      await settleRiderCodAction({ partnerId: String(rider._id), amountReceived: 100, idempotencyKey: 'm1', note: 'Legacy perm' }),
      await adjustRiderWalletAction({ partnerId: String(rider._id), direction: 'credit', amount: 100, idempotencyKey: 'm2', note: 'Legacy perm' }),
      await reverseRiderLedgerEntryAction({ expectedPartnerId: String(rider._id), originalEntryId: entryId, idempotencyKey: 'm3', note: 'Legacy perm' }),
      await reconcileRiderLedgerAction(String(rider._id)),
      await getRiderLedgerStatementAction({ partnerId: String(rider._id) }),
      await getRidersForLedgerAction({}),
    ];
    for (const r of results) assert.match(errorOf(r), /Unauthorized/i);
    assert.equal(ledgerWriteCount, 0);
  });

  await test('A4: Stale elevated JWT after live downgrade to MANAGER denied', async () => {
    resetFixtureState();
    const downgraded = seedUser(UserRole.MANAGER);
    const rider = seedPartner({});
    asUser(downgraded, UserRole.SUPER_ADMIN);
    const res = await settleRiderCodAction({
      partnerId: String(rider._id),
      amountReceived: 50,
      idempotencyKey: 'stale-jwt-1',
      note: 'Stale claim test',
    });
    assert.match(errorOf(res), /Unauthorized/i);
    assert.equal(ledgerWriteCount, 0);
  });

  await test('A5: Revoked session, inactive ADMIN, and soft-deleted ADMIN denied', async () => {
    resetFixtureState();
    const rider = seedPartner({});
    const activeAdmin = seedUser(UserRole.ADMIN);
    const inactiveAdmin = seedUser(UserRole.ADMIN, { isActive: false });
    const deletedAdmin = seedUser(UserRole.ADMIN, { isDeleted: true });

    asUser(activeAdmin, UserRole.ADMIN, true);
    assert.match(errorOf(await getRidersForLedgerAction()), /Unauthorized/i);

    asUser(inactiveAdmin);
    assert.match(errorOf(await getRidersForLedgerAction()), /Unauthorized/i);

    asUser(deletedAdmin);
    assert.match(errorOf(await getRidersForLedgerAction()), /Unauthorized/i);

    assert.equal(ledgerWriteCount, 0);
    assert.ok(rider);
  });

  await test('A6: ADMIN and SUPER_ADMIN record server-derived actorName ("Admin" / "Super Admin")', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const superAdmin = seedUser(UserRole.SUPER_ADMIN);
    const rider = seedPartner({ walletBalance: 500, codCollectedBalance: 1000 });

    asUser(admin);
    const r1 = await settleRiderCodAction({
      partnerId: String(rider._id),
      amountReceived: 100,
      idempotencyKey: 'actor-admin',
      note: 'Admin settlement',
    });
    assert.equal(r1.success, true);
    const e1 = ledgerDb.find((d) => d.idempotencyKey === 'actor-admin');
    assert.equal(e1?.actorType, RiderLedgerActorType.ADMIN);
    assert.equal(e1?.actorId, String(admin._id));
    assert.equal(e1?.actorName, 'Admin');

    asUser(superAdmin);
    const r2 = await adjustRiderWalletAction({
      partnerId: String(rider._id),
      direction: 'credit',
      amount: 250,
      idempotencyKey: 'actor-super',
      note: 'Super admin bonus',
    });
    assert.equal(r2.success, true);
    const e2 = ledgerDb.find((d) => d.idempotencyKey === 'actor-super');
    assert.equal(e2?.actorType, RiderLedgerActorType.ADMIN);
    assert.equal(e2?.actorId, String(superAdmin._id));
    assert.equal(e2?.actorName, 'Super Admin');
  });

  await test('A7: Strict Zod schema rejects spoofed actor/delta fields', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({});
    asUser(admin);

    const spoofSettle = await settleRiderCodAction({
      partnerId: String(rider._id),
      amountReceived: 100,
      idempotencyKey: 'spoof-1',
      note: 'Spoof attempt',
      actor: { actorType: 'system', actorId: 'evil' },
    } as unknown as Parameters<typeof settleRiderCodAction>[0]);
    assert.equal(spoofSettle.success, false);

    const spoofAdjust = await adjustRiderWalletAction({
      partnerId: String(rider._id),
      direction: 'credit',
      amount: 100,
      idempotencyKey: 'spoof-2',
      note: 'Spoof attempt',
      delta: 999999,
      signedDelta: 999999,
      actorId: 'evil',
    } as unknown as Parameters<typeof adjustRiderWalletAction>[0]);
    assert.equal(spoofAdjust.success, false);

    const spoofReverse = await reverseRiderLedgerEntryAction({
      expectedPartnerId: String(rider._id),
      originalEntryId: String(ledgerDb[0]._id),
      idempotencyKey: 'spoof-3',
      note: 'Spoof attempt',
      actorName: 'Root',
    } as unknown as Parameters<typeof reverseRiderLedgerEntryAction>[0]);
    assert.equal(spoofReverse.success, false);
    assert.equal(ledgerWriteCount, 0);
  });

  await test('A8: Database disconnected fails closed (zero MockDb fallback)', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({});
    asUser(admin);
    mockDbConnected = false;

    const r = await settleRiderCodAction({
      partnerId: String(rider._id),
      amountReceived: 50,
      idempotencyKey: 'db-down',
      note: 'Should fail closed',
    });
    // verifyElevatedAdminAuth() itself queries live DB and fails closed before ledger code runs
    assert.match(errorOf(r), /Unauthorized|Database/i);
    assert.equal(ledgerWriteCount, 0);
  });

  console.log('\n=== Section B: COD Settlement (settleRiderCodAction) ===');

  await test('B1: Valid partial COD settlement (string & number, 2 decimals)', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({ codCollectedBalance: 2500.75 });
    asUser(admin);

    const r1 = await settleRiderCodAction({
      partnerId: String(rider._id),
      amountReceived: '1234.55',
      idempotencyKey: 'cod-part-1',
      note: 'Partial office cash handover',
    });
    assert.equal(r1.success, true);
    assert.equal(partnersDb.get(String(rider._id))?.codCollectedBalance, 1266.2);

    const r2 = await settleRiderCodAction({
      partnerId: String(rider._id),
      amountReceived: 266.2,
      idempotencyKey: 'cod-part-2',
      note: 'Second partial handover',
    });
    assert.equal(r2.success, true);
    assert.equal(partnersDb.get(String(rider._id))?.codCollectedBalance, 1000);
  });

  await test('B2: Invalid PKR amounts & invalid notes rejected', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({ codCollectedBalance: 500 });
    asUser(admin);

    const badAmounts: unknown[] = [
      0, -0, -50, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY,
      10.123, 0.0001, '10.123', '0', '-5', '100abc', '1e2', ' 100 ', '', '.', '100.',
    ];
    for (const amountReceived of badAmounts) {
      const res = await settleRiderCodAction({
        partnerId: String(rider._id),
        amountReceived: amountReceived as number | string,
        idempotencyKey: `bad-amt-${String(amountReceived)}`,
        note: 'Valid note text',
      });
      assert.equal(res.success, false, `Expected rejection for amount=${String(amountReceived)}`);
    }

    const badNotes = ['', '    ', 'ok', '1234', 'x'.repeat(501)];
    for (const note of badNotes) {
      const res = await settleRiderCodAction({
        partnerId: String(rider._id),
        amountReceived: 50,
        idempotencyKey: `bad-note-${note.length}`,
        note,
      });
      assert.equal(res.success, false, `Expected rejection for note length=${note.length}`);
    }
    assert.equal(ledgerWriteCount, 0);
  });

  await test('B3: Soft-deleted rider COD settlement allowed without auto-restore', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({
      codCollectedBalance: 800,
      isDeleted: true,
      status: DeliveryPartnerStatus.INACTIVE,
    });
    asUser(admin);

    const res = await settleRiderCodAction({
      partnerId: String(rider._id),
      amountReceived: 300,
      idempotencyKey: 'cod-soft-del',
      note: 'Final settlement from departed rider',
    });
    assert.equal(res.success, true);
    const after = partnersDb.get(String(rider._id))!;
    assert.equal(after.codCollectedBalance, 500);
    assert.equal(after.isDeleted, true);
    assert.equal(after.status, DeliveryPartnerStatus.INACTIVE);
  });

  await test('B4: Missing opening COD entry & insufficient balance fail closed', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const noOpen = seedPartner({ codCollectedBalance: 500, withCodOpening: false });
    const lowBal = seedPartner({ codCollectedBalance: 100 });
    asUser(admin);

    const r1 = await settleRiderCodAction({
      partnerId: String(noOpen._id),
      amountReceived: 100,
      idempotencyKey: 'cod-no-open',
      note: 'Should fail missing opening',
    });
    assert.equal(r1.success, false);
    assert.equal(partnersDb.get(String(noOpen._id))?.codCollectedBalance, 500);

    const r2 = await settleRiderCodAction({
      partnerId: String(lowBal._id),
      amountReceived: 250,
      idempotencyKey: 'cod-overdraw',
      note: 'Exceeds COD cash in hand',
    });
    assert.equal(r2.success, false);
    assert.equal(partnersDb.get(String(lowBal._id))?.codCollectedBalance, 100);
  });

  await test('B5: Idempotent replay succeeds without duplicate; payload mismatch fails', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({ codCollectedBalance: 1000 });
    asUser(admin);

    const r1 = await settleRiderCodAction({
      partnerId: String(rider._id),
      amountReceived: 200,
      idempotencyKey: 'cod-idem-key',
      note: 'Office settlement handover',
    });
    assert.equal(r1.success, true);
    const countAfterFirst = ledgerDb.length;

    const r2 = await settleRiderCodAction({
      partnerId: String(rider._id),
      amountReceived: 200,
      idempotencyKey: 'cod-idem-key',
      note: 'Office settlement handover',
    });
    assert.equal(r2.success, true);
    assert.equal(ledgerDb.length, countAfterFirst);
    assert.equal(partnersDb.get(String(rider._id))?.codCollectedBalance, 800);

    const r3 = await settleRiderCodAction({
      partnerId: String(rider._id),
      amountReceived: 250,
      idempotencyKey: 'cod-idem-key',
      note: 'Office settlement handover',
    });
    assert.equal(r3.success, false);
    assert.equal(partnersDb.get(String(rider._id))?.codCollectedBalance, 800);
  });

  console.log('\n=== Section C: Wallet Adjustment (adjustRiderWalletAction) ===');

  await test('C1: Valid credit & debit with 2-decimal precision', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({ walletBalance: 500 });
    asUser(admin);

    const c = await adjustRiderWalletAction({
      partnerId: String(rider._id),
      direction: 'credit',
      amount: '150.75',
      idempotencyKey: 'wal-credit-1',
      note: 'Fuel allowance credit',
    });
    assert.equal(c.success, true);
    assert.equal(partnersDb.get(String(rider._id))?.walletBalance, 650.75);

    const d = await adjustRiderWalletAction({
      partnerId: String(rider._id),
      direction: 'debit',
      amount: 50.25,
      idempotencyKey: 'wal-debit-1',
      note: 'Equipment deduction',
    });
    assert.equal(d.success, true);
    assert.equal(partnersDb.get(String(rider._id))?.walletBalance, 600.5);
  });

  await test('C2: Insufficient debit, invalid direction/amount/note, missing opening fail closed', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({ walletBalance: 100 });
    const noOpen = seedPartner({ walletBalance: 500, withWalletOpening: false });
    asUser(admin);

    assert.equal(
      (await adjustRiderWalletAction({
        partnerId: String(rider._id),
        direction: 'debit',
        amount: 200,
        idempotencyKey: 'wal-insuf',
        note: 'Over wallet balance',
      })).success,
      false
    );
    assert.equal(
      (await adjustRiderWalletAction({
        partnerId: String(rider._id),
        direction: 'sideways' as 'credit',
        amount: 10,
        idempotencyKey: 'wal-dir',
        note: 'Invalid direction',
      })).success,
      false
    );
    assert.equal(
      (await adjustRiderWalletAction({
        partnerId: String(rider._id),
        direction: 'credit',
        amount: 1e-3,
        idempotencyKey: 'wal-sci',
        note: 'Scientific tiny decimal',
      })).success,
      false
    );
    assert.equal(
      (await adjustRiderWalletAction({
        partnerId: String(rider._id),
        direction: 'credit',
        amount: 10,
        idempotencyKey: 'wal-note',
        note: 'no',
      })).success,
      false
    );
    assert.equal(
      (await adjustRiderWalletAction({
        partnerId: String(noOpen._id),
        direction: 'credit',
        amount: 50,
        idempotencyKey: 'wal-no-open',
        note: 'Missing wallet opening',
      })).success,
      false
    );
    assert.equal(partnersDb.get(String(rider._id))?.walletBalance, 100);
    assert.equal(partnersDb.get(String(noOpen._id))?.walletBalance, 500);
  });

  await test('C3: Soft-deleted rider wallet adjustment blocked inside same transaction session', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({ walletBalance: 500, isDeleted: true });
    asUser(admin);

    const res = await adjustRiderWalletAction({
      partnerId: String(rider._id),
      direction: 'credit',
      amount: 100,
      idempotencyKey: 'wal-soft-del',
      note: 'Should be blocked',
    });
    assert.match(errorOf(res), /soft-deleted/i);
    assert.equal(ledgerWriteCount, 0);
    assert.equal(partnerUpdateCount, 0);
    assert.ok(recordedSessionIds.length > 0);
    const guardCall = recordedSessionIds.find((r) => r.op === 'partner.findById');
    assert.ok(guardCall && guardCall.sessionId !== null, 'isDeleted check must run inside transaction session');
  });

  await test('C4: Same session propagates through guard & service; failure rolls back cleanly', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({ walletBalance: 500 });
    asUser(admin);

    recordedSessionIds = [];
    failNextLedgerCreateError = new Error('Simulated ledger write failure');
    const failed = await adjustRiderWalletAction({
      partnerId: String(rider._id),
      direction: 'credit',
      amount: 120,
      idempotencyKey: 'wal-rollback',
      note: 'Should roll back cleanly',
    });
    assert.equal(failed.success, false);
    assert.equal(partnersDb.get(String(rider._id))?.walletBalance, 500);
    assert.equal(ledgerDb.filter((d) => d.idempotencyKey === 'wal-rollback').length, 0);
    const nonNullIds = recordedSessionIds.map((r) => r.sessionId).filter((id): id is number => id !== null);
    assert.ok(nonNullIds.length >= 3, 'Expected guard + service calls inside session');
    assert.equal(new Set(nonNullIds).size, 1, 'All guard and service calls must share the exact same session');
  });

  console.log('\n=== Section D: Verified Reversal (reverseRiderLedgerEntryAction) ===');

  await test('D1: Valid reversal shares same transaction session for ownership check & service', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({ walletBalance: 500, codCollectedBalance: 1000 });
    asUser(admin);

    const adj = await adjustRiderWalletAction({
      partnerId: String(rider._id),
      direction: 'credit',
      amount: 200,
      idempotencyKey: 'rev-orig-wal',
      note: 'Original wallet credit',
    });
    assert.equal(adj.success, true);
    const origId = String(ledgerDb.find((d) => d.idempotencyKey === 'rev-orig-wal')!._id);

    recordedSessionIds = [];
    const rev = await reverseRiderLedgerEntryAction({
      expectedPartnerId: String(rider._id),
      originalEntryId: origId,
      idempotencyKey: 'rev-do-wal',
      note: 'Reversing erroneous credit',
    });
    assert.equal(rev.success, true);
    assert.equal(partnersDb.get(String(rider._id))?.walletBalance, 500);
    const sIds = recordedSessionIds.map((r) => r.sessionId).filter((id): id is number => id !== null);
    assert.ok(sIds.length >= 3);
    assert.equal(new Set(sIds).size, 1, 'Ownership check & reversal service must share exact same session');
  });

  await test('D2: Cross-rider reversal rejected in same session with zero writes', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const riderA = seedPartner({ walletBalance: 500 });
    const riderB = seedPartner({ walletBalance: 500 });
    asUser(admin);

    await adjustRiderWalletAction({
      partnerId: String(riderA._id),
      direction: 'credit',
      amount: 100,
      idempotencyKey: 'cross-orig-a',
      note: 'Rider A credit',
    });
    const entryAId = String(ledgerDb.find((d) => d.idempotencyKey === 'cross-orig-a')!._id);
    const writesBefore = ledgerWriteCount;
    recordedSessionIds = [];

    const res = await reverseRiderLedgerEntryAction({
      expectedPartnerId: String(riderB._id),
      originalEntryId: entryAId,
      idempotencyKey: 'cross-attempt-b',
      note: 'Cross rider reversal attempt',
    });
    assert.match(errorOf(res), /Cross-rider/i);
    assert.equal(ledgerWriteCount, writesBefore);
    const guard = recordedSessionIds.find((r) => r.op === 'ledger.findById');
    assert.ok(guard && guard.sessionId !== null);
  });

  await test('D3: Duplicate reversal, missing entry, opening entry, reversal-of-reversal, bad note rejected', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({ walletBalance: 500 });
    asUser(admin);

    const openingId = String(ledgerDb.find((d) => d.bucket === RiderLedgerBucket.WALLET)!._id);
    assert.equal(
      (await reverseRiderLedgerEntryAction({
        expectedPartnerId: String(rider._id),
        originalEntryId: openingId,
        idempotencyKey: 'rev-open',
        note: 'Cannot reverse opening',
      })).success,
      false
    );

    assert.equal(
      (await reverseRiderLedgerEntryAction({
        expectedPartnerId: String(rider._id),
        originalEntryId: String(new Types.ObjectId()),
        idempotencyKey: 'rev-missing',
        note: 'Missing entry test',
      })).success,
      false
    );

    await adjustRiderWalletAction({
      partnerId: String(rider._id),
      direction: 'credit',
      amount: 75,
      idempotencyKey: 'rev-src',
      note: 'Source adjustment',
    });
    const srcId = String(ledgerDb.find((d) => d.idempotencyKey === 'rev-src')!._id);

    assert.equal(
      (await reverseRiderLedgerEntryAction({
        expectedPartnerId: String(rider._id),
        originalEntryId: srcId,
        idempotencyKey: 'rev-bad-note',
        note: 'no',
      })).success,
      false
    );

    assert.equal(
      (await reverseRiderLedgerEntryAction({
        expectedPartnerId: String(rider._id),
        originalEntryId: srcId,
        idempotencyKey: 'rev-first',
        note: 'Valid first reversal',
      })).success,
      true
    );
    const revEntryId = String(ledgerDb.find((d) => d.idempotencyKey === 'rev-first')!._id);

    // Duplicate reversal
    assert.equal(
      (await reverseRiderLedgerEntryAction({
        expectedPartnerId: String(rider._id),
        originalEntryId: srcId,
        idempotencyKey: 'rev-dup',
        note: 'Duplicate reversal attempt',
      })).success,
      false
    );

    // Reversal of reversal
    assert.equal(
      (await reverseRiderLedgerEntryAction({
        expectedPartnerId: String(rider._id),
        originalEntryId: revEntryId,
        idempotencyKey: 'rev-of-rev',
        note: 'Reversal of reversal attempt',
      })).success,
      false
    );
  });

  await test('D4: Reversal allowed on soft-deleted rider when ownership matches; rollback works', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({ codCollectedBalance: 1000, isDeleted: true });
    asUser(admin);

    await settleRiderCodAction({
      partnerId: String(rider._id),
      amountReceived: 400,
      idempotencyKey: 'soft-cod-settle',
      note: 'Settlement before reversal',
    });
    const origId = String(ledgerDb.find((d) => d.idempotencyKey === 'soft-cod-settle')!._id);

    failNextLedgerCreateError = new Error('Simulated reversal failure');
    const failed = await reverseRiderLedgerEntryAction({
      expectedPartnerId: String(rider._id),
      originalEntryId: origId,
      idempotencyKey: 'soft-cod-rev-fail',
      note: 'Should roll back cleanly',
    });
    assert.equal(failed.success, false);
    assert.equal(partnersDb.get(String(rider._id))?.codCollectedBalance, 600);

    const ok = await reverseRiderLedgerEntryAction({
      expectedPartnerId: String(rider._id),
      originalEntryId: origId,
      idempotencyKey: 'soft-cod-rev-ok',
      note: 'Correcting mistaken COD entry',
    });
    assert.equal(ok.success, true);
    assert.equal(partnersDb.get(String(rider._id))?.codCollectedBalance, 1000);
    assert.equal(partnersDb.get(String(rider._id))?.isDeleted, true);
  });

  console.log('\n=== Section E: Reconciliation, Statement & Roster ===');

  await test('E1: reconcileRiderLedgerAction reports all 8 status/reason outcomes with zero writes', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    asUser(admin);

    // 1. PASS (soft-deleted rider also allowed)
    const pPass = seedPartner({ walletBalance: 500, codCollectedBalance: 300, isDeleted: true });
    const rPass = okData(await reconcileRiderLedgerAction(String(pPass._id)));
    assert.equal(rPass.wallet.status, 'PASS');
    assert.equal(rPass.cod.status, 'PASS');

    // 2. UNINITIALIZED / MISSING_OPENING_BALANCE
    const pUninit = seedPartner({ walletBalance: 200, codCollectedBalance: 0, withOpening: false });
    const rUninit = okData(await reconcileRiderLedgerAction(String(pUninit._id)));
    assert.equal(rUninit.wallet.status, 'UNINITIALIZED');
    assert.equal(rUninit.wallet.reason, 'MISSING_OPENING_BALANCE');

    // 3. FAIL / INVALID_LIVE_BALANCE
    const pInvalidBal = seedPartner({ walletBalance: Number.NaN, codCollectedBalance: 0, withOpening: false });
    const rInvalidBal = okData(await reconcileRiderLedgerAction(String(pInvalidBal._id)));
    assert.equal(rInvalidBal.wallet.status, 'FAIL');
    assert.equal(rInvalidBal.wallet.reason, 'INVALID_LIVE_BALANCE');

    // 4. FAIL / DUPLICATE_OPENING_BALANCE
    const pDupOpen = seedPartner({ walletBalance: 100, codCollectedBalance: 0 });
    ledgerDb.push({
      _id: new Types.ObjectId(),
      partnerId: pDupOpen._id,
      bucket: RiderLedgerBucket.WALLET,
      entryType: RiderLedgerEntryType.OPENING_BALANCE,
      direction: RiderLedgerDirection.CREDIT,
      amount: 100,
      signedDelta: 0,
      balanceBefore: 100,
      balanceAfter: 100,
      actorType: RiderLedgerActorType.SYSTEM,
      actorId: 'migration',
      idempotencyKey: `dup-open:${String(pDupOpen._id)}`,
      createdAt: new Date(),
    });
    const rDupOpen = okData(await reconcileRiderLedgerAction(String(pDupOpen._id)));
    assert.equal(rDupOpen.wallet.status, 'FAIL');
    assert.equal(rDupOpen.wallet.reason, 'DUPLICATE_OPENING_BALANCE');

    // 5. FAIL / INVALID_LEDGER_ENTRY
    const pBadEntry = seedPartner({ walletBalance: 100, codCollectedBalance: 0 });
    ledgerDb.push({
      _id: new Types.ObjectId(),
      partnerId: pBadEntry._id,
      bucket: RiderLedgerBucket.WALLET,
      entryType: RiderLedgerEntryType.ADMIN_ADJUSTMENT_CREDIT,
      direction: RiderLedgerDirection.CREDIT,
      amount: 50,
      signedDelta: Number.NaN,
      balanceBefore: 100,
      balanceAfter: 150,
      actorType: RiderLedgerActorType.ADMIN,
      actorId: String(admin._id),
      idempotencyKey: `bad-entry:${String(pBadEntry._id)}`,
      createdAt: new Date(),
    });
    const rBadEntry = okData(await reconcileRiderLedgerAction(String(pBadEntry._id)));
    assert.equal(rBadEntry.wallet.status, 'FAIL');
    assert.equal(rBadEntry.wallet.reason, 'INVALID_LEDGER_ENTRY');

    // 6. FAIL / NEGATIVE_LEGACY_BALANCE_MANUAL_REVIEW
    const pNegLegacy = seedPartner({ walletBalance: -50, codCollectedBalance: 0, withOpening: false });
    const rNegLegacy = okData(await reconcileRiderLedgerAction(String(pNegLegacy._id)));
    assert.equal(rNegLegacy.wallet.status, 'FAIL');
    assert.equal(rNegLegacy.wallet.reason, 'NEGATIVE_LEGACY_BALANCE_MANUAL_REVIEW');

    // 7. FAIL / BALANCE_DRIFT
    const pDrift = seedPartner({ walletBalance: 500, codCollectedBalance: 0 });
    partnersDb.get(String(pDrift._id))!.walletBalance = 750;
    const rDrift = okData(await reconcileRiderLedgerAction(String(pDrift._id)));
    assert.equal(rDrift.wallet.status, 'FAIL');
    assert.equal(rDrift.wallet.reason, 'BALANCE_DRIFT');

    // 8. FAIL / NEGATIVE_LIVE_BALANCE
    const pNegLive = seedPartner({ walletBalance: 100, codCollectedBalance: 0 });
    ledgerDb.push({
      _id: new Types.ObjectId(),
      partnerId: pNegLive._id,
      bucket: RiderLedgerBucket.WALLET,
      entryType: RiderLedgerEntryType.ADMIN_ADJUSTMENT_DEBIT,
      direction: RiderLedgerDirection.DEBIT,
      amount: 150,
      signedDelta: -150,
      balanceBefore: 100,
      balanceAfter: -50,
      actorType: RiderLedgerActorType.ADMIN,
      actorId: String(admin._id),
      idempotencyKey: `neg-live:${String(pNegLive._id)}`,
      createdAt: new Date(),
    });
    partnersDb.get(String(pNegLive._id))!.walletBalance = -50;
    const rNegLive = okData(await reconcileRiderLedgerAction(String(pNegLive._id)));
    assert.equal(rNegLive.wallet.status, 'FAIL');
    assert.equal(rNegLive.wallet.reason, 'NEGATIVE_LIVE_BALANCE');

    assert.equal(ledgerWriteCount, 0);
    assert.equal(partnerUpdateCount, 0);
  });

  await test('E2: Reconciliation fails closed on standalone topology', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({});
    asUser(admin);
    mockTopology = 'standalone';
    resetTransactionTopologyCache();

    const r = await reconcileRiderLedgerAction(String(rider._id));
    assert.equal(r.success, false);
  });

  await test('E3: Statement pagination limits enforced (max 100) & soft-deleted riders allowed', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    const rider = seedPartner({ isDeleted: true });
    asUser(admin);

    const tooHigh = await getRiderLedgerStatementAction({ partnerId: String(rider._id), limit: 101 });
    assert.equal(tooHigh.success, false);

    const negOff = await getRiderLedgerStatementAction({ partnerId: String(rider._id), offset: -1 });
    assert.equal(negOff.success, false);

    const ok = await getRiderLedgerStatementAction({
      partnerId: String(rider._id),
      bucket: RiderLedgerBucket.COD,
      limit: 50,
      offset: 0,
    });
    assert.equal(ok.success, true);
    assert.equal(ok.data?.length, 1);
    assert.equal(ok.data?.[0].bucket, RiderLedgerBucket.COD);
  });

  await test('E4: Roster filters, escaped regex search, COD totals, no secret fields', async () => {
    resetFixtureState();
    const admin = seedUser(UserRole.ADMIN);
    seedPartner({ name: 'Active Rider', codCollectedBalance: 1200, isDeleted: false });
    seedPartner({ name: 'Departed Rider', codCollectedBalance: 800, isDeleted: true });
    seedPartner({ name: 'Clear Rider', codCollectedBalance: 0, isDeleted: false });
    asUser(admin);

    const allRes = okData(await getRidersForLedgerAction({ filter: 'all' }));
    assert.equal(allRes.totalCount, 3);
    assert.equal(allRes.activeCount, 2);
    assert.equal(allRes.softDeletedCount, 1);
    assert.equal(allRes.totalOutstandingCod, 2000);
    assert.equal(allRes.softDeletedOutstandingCod, 800);
    for (const r of allRes.riders) {
      assert.equal('password' in r, false);
      assert.equal('tokenVersion' in r, false);
    }

    assert.equal(okData(await getRidersForLedgerAction({ filter: 'active' })).riders.length, 2);
    assert.equal(okData(await getRidersForLedgerAction({ filter: 'soft_deleted' })).riders.length, 1);
    assert.equal(okData(await getRidersForLedgerAction({ filter: 'outstanding_cod' })).riders.length, 2);

    // Escaped regex special chars must not crash
    const regexSafe = okData(await getRidersForLedgerAction({ search: '[invalid(regex*' }));
    assert.equal(regexSafe.riders.length, 0);
  });

  console.log('\n=== Section F: Static Source & Manager UI Restriction Checks ===');

  await test('F1: app/admin/rider-ledger/page.tsx gates with verifyElevatedAdminAuth', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'app/admin/rider-ledger/page.tsx'), 'utf8');
    assert.match(src, /verifyElevatedAdminAuth\s*\(/);
    assert.match(src, /isElevatedAdminRole\s*\(/);
  });

  await test('F2: RiderLedgerClient.tsx does not import lossy formatPKR', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'app/admin/rider-ledger/RiderLedgerClient.tsx'),
      'utf8'
    );
    assert.doesNotMatch(src, /from\s+['"]@\/lib\/formatters\/currency['"]/);
  });

  await test('F3: DeliveryPartnersClient.tsx removes deprecated financial UI/balances & keeps dispatch', () => {
    const src = fs.readFileSync(
      path.join(process.cwd(), 'app/admin/delivery-partners/DeliveryPartnersClient.tsx'),
      'utf8'
    );
    const forbidden = [
      'markCodReceivedInOffice',
      'updateDeliveryPartner',
      'walletDelta',
      'handleCollectCod',
      'handleAdjustWallet',
      'Wallet Balance',
      'COD Cash in Hand',
      'COD in Transit',
      'COD in Hand',
      'COD Office Settlement',
      'Wallet ±',
      'Settle COD',
      'totalCodInTransit',
      'codCollectedBalance',
      'walletBalance',
    ];
    for (const token of forbidden) {
      assert.equal(src.includes(token), false, `Forbidden financial token remains: ${token}`);
    }
    const preserved = [
      'handleCreatePartner',
      'handleUpdatePartner',
      'handleDeletePartner',
      'assignOrderToPartner',
      'reassignOrder',
      'unassignOrder',
    ];
    for (const token of preserved) {
      assert.equal(src.includes(token), true, `Required non-financial feature missing: ${token}`);
    }
  });

  await test('F4: AdminDashboardClient.tsx gates /admin/rider-ledger strictly inside isElevatedAdmin', () => {
    const src = fs.readFileSync(path.join(process.cwd(), 'app/admin/AdminDashboardClient.tsx'), 'utf8');
    const idx = src.indexOf('href="/admin/rider-ledger"');
    assert.ok(idx !== -1, 'Expected /admin/rider-ledger link');
    const context = src.slice(Math.max(0, idx - 140), idx + 80);
    assert.match(context, /isElevatedAdmin\s*&&/);
  });

  console.log(`\nSummary: ${passedTests}/${totalTests} offline Phase 2C-D tests passed.`);
  if (passedTests !== totalTests) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
