/**
 * @file scripts/delivery-completion-test.ts
 * @description Isolated offline test suite for F-05 Phase 2C-C delivery completion
 * (`actions/delivery.actions.ts -> updateRiderAssignmentStatus`).
 *
 * NOTE: Runs strictly with in-memory transactional snapshot/rollback mocks and ZERO
 * real MongoDB or Atlas connections. Clearly distinguishes unit assertions from
 * mocked transaction simulations. Does NOT prove real MongoDB replica-set ACID
 * isolation or live production index behavior.
 *
 * Strict TypeScript: ZERO `any`.
 */

import Module from 'node:module';
import mongoose, { Types } from 'mongoose';
import {
  DeliveryAssignmentStatus,
  DeliveryPartnerStatus,
  Department,
  OrderStatus,
  PaymentStatus,
  RiderLedgerActorType,
  RiderLedgerBucket,
  RiderLedgerDirection,
  RiderLedgerEntryType,
  UserRole,
  type IDeliveryAssignment,
} from '../types';

// Snapshot environment for clean teardown
const savedEnv = {
  MONGODB_URI: process.env.MONGODB_URI,
  MONGODB_DB_NAME: process.env.MONGODB_DB_NAME,
  NODE_ENV: process.env.NODE_ENV,
  NEXTAUTH_SECRET: process.env.NEXTAUTH_SECRET,
  ALLOW_OFFLINE_MOCK_AUTH: process.env.ALLOW_OFFLINE_MOCK_AUTH,
};

// Configure isolated offline environment BEFORE importing app modules
process.env.MONGODB_URI = 'mongodb://offline-unit-test.invalid/oxshoes';
process.env.MONGODB_DB_NAME = 'oxshoes_offline_test';
(process.env as Record<string, string | undefined>).NODE_ENV = 'test';
process.env.NEXTAUTH_SECRET = 'phase-2cc-offline-test-secret-key';
process.env.ALLOW_OFFLINE_MOCK_AUTH = 'false';

interface MockSessionShape {
  user?: {
    id?: string;
    name?: string;
    email?: string;
    role?: string;
    department?: string | null;
    revoked?: boolean;
  };
}

let mockSession: MockSessionShape | null = null;
let mockCookieMap: Record<string, string> = {};

const moduleRuntime = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const origModuleLoad = moduleRuntime._load;
moduleRuntime._load = function patchedDeliveryCompletionLoad(
  request: string,
  parent: unknown,
  isMain: boolean
): unknown {
  if (request === 'server-only') {
    return {};
  }
  if (request === 'next-auth' || request === 'next-auth/next') {
    const actual = origModuleLoad.call(this, request, parent, isMain) as Record<string, unknown>;
    return {
      ...actual,
      getServerSession: async () => mockSession,
    };
  }
  if (request === 'next/headers') {
    return {
      cookies: async () => ({
        get: (name: string) => {
          const val = mockCookieMap[name];
          return val !== undefined ? { name, value: val } : undefined;
        },
        getAll: () =>
          Object.entries(mockCookieMap).map(([name, value]) => ({ name, value })),
      }),
      headers: async () => new Headers(),
    };
  }
  if (request === 'next/cache') {
    const actual = origModuleLoad.call(this, request, parent, isMain) as Record<string, unknown>;
    return {
      ...actual,
      revalidatePath: () => undefined,
      revalidateTag: () => undefined,
    };
  }
  return origModuleLoad.call(this, request, parent, isMain);
};

interface MockUserDoc {
  _id: Types.ObjectId;
  name: string;
  email: string;
  role: UserRole;
  department: Department | null;
  permissions: string[];
  isActive: boolean;
  isDeleted: boolean;
}

interface MockPartnerDoc {
  _id: Types.ObjectId;
  name: string;
  phone: string;
  status: DeliveryPartnerStatus;
  isDeleted: boolean;
  tokenVersion: number;
  walletBalance: number;
  codCollectedBalance: number;
  totalDeliveries: number;
}

interface MockOrderDoc {
  _id: Types.ObjectId;
  orderNumber: string;
  userId: Types.ObjectId | null;
  status: OrderStatus;
  paymentStatus: PaymentStatus;
  deliveredAt?: Date;
}

interface MockAssignmentDoc {
  _id: Types.ObjectId;
  orderId: Types.ObjectId;
  orderNumber: string;
  partnerId: Types.ObjectId;
  partnerName: string;
  partnerPhone: string;
  status: DeliveryAssignmentStatus;
  codAmount: number;
  codCollected: boolean;
  deliveredAt?: Date;
  pickedAt?: Date;
  outForDeliveryAt?: Date;
  failedAt?: Date;
  failureReason?: string;
  proofPhotoUrl?: string;
  deliveryNotes?: string;
  hasOwnProofPhotoKey?: boolean;
}

interface MockDeliveryLogDoc {
  _id: Types.ObjectId;
  assignmentId: Types.ObjectId;
  partnerId: Types.ObjectId;
  status: string;
  lat?: number;
  lng?: number;
  note?: string;
  photoUrl?: string;
  createdAt: Date;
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
  createdAt: Date;
}

interface TxSnapshot {
  partners: Map<string, MockPartnerDoc>;
  orders: Map<string, MockOrderDoc>;
  assignments: Map<string, MockAssignmentDoc>;
  logs: MockDeliveryLogDoc[];
  ledger: MockLedgerDoc[];
}

interface SessionWriteBuffer {
  partners: Map<string, MockPartnerDoc>;
  orders: Map<string, MockOrderDoc>;
  assignments: Map<string, MockAssignmentDoc>;
  logs: MockDeliveryLogDoc[];
  ledger: MockLedgerDoc[];
}

interface VersionSnapshot {
  partners: Map<string, number>;
  orders: Map<string, number>;
  assignments: Map<string, number>;
}

interface MockSessionInternal {
  id: string;
  inTransaction: () => boolean;
  startTransaction: () => void;
  commitTransaction: () => Promise<void>;
  abortTransaction: () => Promise<void>;
  endSession: () => Promise<void>;
  getBaseSnapshot: () => TxSnapshot | null;
  getBaseVersions: () => VersionSnapshot | null;
  getBuffer: () => SessionWriteBuffer | null;
}

interface RecordedTxOp {
  op: string;
  session: unknown;
}

function deepClone<T>(val: T): T {
  if (val instanceof Types.ObjectId) {
    return new Types.ObjectId(val.toHexString()) as unknown as T;
  }
  if (val instanceof Date) {
    return new Date(val.getTime()) as unknown as T;
  }
  if (val instanceof Map) {
    const m = new Map<unknown, unknown>();
    for (const [k, v] of val.entries()) {
      m.set(k, deepClone(v));
    }
    return m as unknown as T;
  }
  if (Array.isArray(val)) {
    return val.map((item) => deepClone(item)) as unknown as T;
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = deepClone(v);
    }
    return out as T;
  }
  return val;
}

function idStr(val: unknown): string {
  if (val instanceof Types.ObjectId) return val.toHexString();
  return String(val ?? '');
}

function matchesFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(filter)) {
    const docVal = doc[key];
    if (cond && typeof cond === 'object' && !(cond instanceof Types.ObjectId) && !(cond instanceof Date)) {
      const op = cond as Record<string, unknown>;
      if ('$ne' in op) {
        if (idStr(docVal) === idStr(op.$ne) || docVal === op.$ne) return false;
      }
      if ('$in' in op && Array.isArray(op.$in)) {
        if (!op.$in.some((candidate) => candidate === docVal || idStr(candidate) === idStr(docVal))) {
          return false;
        }
      }
      if ('$gte' in op) {
        if (typeof docVal !== 'number' || typeof op.$gte !== 'number' || docVal < op.$gte) {
          return false;
        }
      }
    } else if (cond instanceof Types.ObjectId || docVal instanceof Types.ObjectId) {
      if (idStr(docVal) !== idStr(cond)) return false;
    } else {
      if (docVal !== cond) return false;
    }
  }
  return true;
}

function makeQuery<T>(executor: (session?: unknown) => T | null, initialSession?: unknown) {
  let boundSession: unknown = initialSession;
  const query = {
    select: () => query,
    session: (s: unknown) => {
      boundSession = s;
      return query;
    },
    lean: async () => {
      const res = executor(boundSession);
      return res ? deepClone(res) : null;
    },
    then: (
      onFulfilled?: ((value: T | null) => unknown) | null,
      onRejected?: ((reason: unknown) => unknown) | null
    ) => Promise.resolve(executor(boundSession)).then(onFulfilled ?? undefined, onRejected ?? undefined),
  };
  return query;
}

function makeDupError(message: string): Error & { code: number } {
  const err = new Error(message) as Error & { code: number };
  err.code = 11000;
  return err;
}

function makeWritableAssignmentDoc(raw: MockAssignmentDoc, store: Map<string, MockAssignmentDoc>) {
  const copy = deepClone(raw);
  return Object.assign(copy, {
    toObject: () => deepClone(copy),
    save: async () => {
      store.set(copy._id.toHexString(), deepClone(copy));
      return copy;
    },
  });
}

function makeWritableOrderDoc(raw: MockOrderDoc) {
  const copy = deepClone(raw);
  return Object.assign(copy, {
    toObject: () => deepClone(copy),
  });
}

function makeWritableLedgerDoc(raw: MockLedgerDoc) {
  const copy = deepClone(raw);
  return Object.assign(copy, {
    toObject: () => deepClone(copy),
  });
}

async function run(): Promise<void> {
  const dbConnectMod = await import('../lib/db/connect');
  const walletMod = await import('../lib/services/wallet.service');
  const { User } = await import('../models/User');
  const { DeliveryPartner } = await import('../models/DeliveryPartner');
  const { DeliveryAssignment } = await import('../models/DeliveryAssignment');
  const { DeliveryLog } = await import('../models/DeliveryLog');
  const { Order } = await import('../models/Order');
  const { RiderLedgerEntry } = await import('../models/RiderLedgerEntry');
  const { RIDER_COOKIE_NAME, signRiderPayload } = await import('../lib/rider-auth');
  const { updateRiderAssignmentStatus } = await import('../actions/delivery.actions');

  // Committed in-memory store state + per-document versions for optimistic commit checks
  const users = new Map<string, MockUserDoc>();
  const partners = new Map<string, MockPartnerDoc>();
  const orders = new Map<string, MockOrderDoc>();
  const assignments = new Map<string, MockAssignmentDoc>();
  let logs: MockDeliveryLogDoc[] = [];
  let ledger: MockLedgerDoc[] = [];
  const docVersions: VersionSnapshot = {
    partners: new Map<string, number>(),
    orders: new Map<string, number>(),
    assignments: new Map<string, number>(),
  };

  // Transaction & fault-injection controls
  let topologyType = 'ReplicaSetWithPrimary';
  let mockDbConnected = true;
  let commitCount = 0;
  let abortCount = 0;
  let sessionStartCount = 0;
  let partnerFindByIdAndUpdateCalls = 0;
  let partnerFindOneAndUpdateCalls = 0;
  let failOnLedgerCreateCount = 0;
  let failOnLogCreate = false;
  let asyncBeforeLedgerHook: (() => Promise<void>) | null = null;
  let createdSessions: MockSessionInternal[] = [];
  let recordedTxOps: RecordedTxOp[] = [];

  function takeSnapshot(): TxSnapshot {
    return {
      partners: deepClone(partners),
      orders: deepClone(orders),
      assignments: deepClone(assignments),
      logs: deepClone(logs),
      ledger: deepClone(ledger),
    };
  }

  function snapshotVersions(): VersionSnapshot {
    return {
      partners: new Map(docVersions.partners),
      orders: new Map(docVersions.orders),
      assignments: new Map(docVersions.assignments),
    };
  }

  function getActiveSession(session: unknown): MockSessionInternal | null {
    if (!session || typeof session !== 'object') return null;
    const candidate = session as Partial<MockSessionInternal>;
    if (typeof candidate.inTransaction === 'function' && candidate.inTransaction()) {
      return candidate as MockSessionInternal;
    }
    return null;
  }

  function recordTxOp(op: string, session: unknown): void {
    if (session !== undefined) {
      recordedTxOps.push({ op, session });
    }
  }

  function checkLedgerUniqueConstraints(existing: MockLedgerDoc[], item: MockLedgerDoc): void {
    if (
      existing.some(
        (e) => idStr(e.partnerId) === idStr(item.partnerId) && e.idempotencyKey === item.idempotencyKey
      )
    ) {
      throw makeDupError('E11000 duplicate key error index: partner_idempotency_unique');
    }
    if (
      item.entryType === RiderLedgerEntryType.OPENING_BALANCE &&
      existing.some(
        (e) =>
          idStr(e.partnerId) === idStr(item.partnerId) &&
          e.bucket === item.bucket &&
          e.entryType === RiderLedgerEntryType.OPENING_BALANCE
      )
    ) {
      throw makeDupError('E11000 duplicate key error index: partner_bucket_opening_unique');
    }
    if (
      item.assignmentId &&
      item.entryType === RiderLedgerEntryType.DELIVERY_COMMISSION &&
      existing.some(
        (e) =>
          idStr(e.assignmentId) === idStr(item.assignmentId) &&
          e.entryType === RiderLedgerEntryType.DELIVERY_COMMISSION
      )
    ) {
      throw makeDupError('E11000 duplicate key error index: assignment_delivery_commission_unique');
    }
    if (
      item.assignmentId &&
      item.entryType === RiderLedgerEntryType.COD_COLLECTED &&
      existing.some(
        (e) =>
          idStr(e.assignmentId) === idStr(item.assignmentId) &&
          e.entryType === RiderLedgerEntryType.COD_COLLECTED
      )
    ) {
      throw makeDupError('E11000 duplicate key error index: assignment_cod_collected_unique');
    }
  }

  function createEmptyBuffer(): SessionWriteBuffer {
    return {
      partners: new Map<string, MockPartnerDoc>(),
      orders: new Map<string, MockOrderDoc>(),
      assignments: new Map<string, MockAssignmentDoc>(),
      logs: [],
      ledger: [],
    };
  }

  function getPartnerView(session: unknown): Map<string, MockPartnerDoc> {
    const active = getActiveSession(session);
    const base = active?.getBaseSnapshot();
    const buf = active?.getBuffer();
    if (!base || !buf) return partners;
    const merged = new Map<string, MockPartnerDoc>();
    for (const [k, v] of base.partners.entries()) merged.set(k, v);
    for (const [k, v] of buf.partners.entries()) merged.set(k, v);
    return merged;
  }

  function getOrderView(session: unknown): Map<string, MockOrderDoc> {
    const active = getActiveSession(session);
    const base = active?.getBaseSnapshot();
    const buf = active?.getBuffer();
    if (!base || !buf) return orders;
    const merged = new Map<string, MockOrderDoc>();
    for (const [k, v] of base.orders.entries()) merged.set(k, v);
    for (const [k, v] of buf.orders.entries()) merged.set(k, v);
    return merged;
  }

  function getAssignmentView(session: unknown): Map<string, MockAssignmentDoc> {
    const active = getActiveSession(session);
    const base = active?.getBaseSnapshot();
    const buf = active?.getBuffer();
    if (!base || !buf) return assignments;
    const merged = new Map<string, MockAssignmentDoc>();
    for (const [k, v] of base.assignments.entries()) merged.set(k, v);
    for (const [k, v] of buf.assignments.entries()) merged.set(k, v);
    return merged;
  }

  function getLedgerView(session: unknown): MockLedgerDoc[] {
    const active = getActiveSession(session);
    const base = active?.getBaseSnapshot();
    const buf = active?.getBuffer();
    if (!base || !buf) return ledger;
    return [...base.ledger, ...buf.ledger];
  }

  // Save original methods/descriptors for teardown
  const origConnectToDatabase = dbConnectMod.connectToDatabase;
  const origIsDatabaseConnected = dbConnectMod.isDatabaseConnected;
  const origIsDatabaseConfigured = dbConnectMod.isDatabaseConfigured;
  const origStartSession = mongoose.startSession;
  const origReadyStateDesc = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(mongoose.connection),
    'readyState'
  );
  const origGetClient = mongoose.connection.getClient;
  const origDbGetter = Object.getOwnPropertyDescriptor(
    Object.getPrototypeOf(mongoose.connection),
    'db'
  );
  const origUserFindById = User.findById;
  const origPartnerFindOne = DeliveryPartner.findOne;
  const origPartnerFindById = DeliveryPartner.findById;
  const origPartnerFindOneAndUpdate = DeliveryPartner.findOneAndUpdate;
  const origPartnerFindByIdAndUpdate = DeliveryPartner.findByIdAndUpdate;
  const origOrderFindById = Order.findById;
  const origOrderFindOneAndUpdate = Order.findOneAndUpdate;
  const origAssignFindById = DeliveryAssignment.findById;
  const origAssignFindOneAndUpdate = DeliveryAssignment.findOneAndUpdate;
  const origLogCreate = DeliveryLog.create;
  const origLedgerFindOne = RiderLedgerEntry.findOne;
  const origLedgerCreate = RiderLedgerEntry.create;

  // Patch DB connection & topology
  Object.defineProperty(mongoose.connection, 'readyState', {
    configurable: true,
    get: () => (mockDbConnected ? 1 : 0),
  });
  Object.defineProperty(mongoose.connection, 'db', {
    configurable: true,
    get: () => ({
      admin: () => ({
        command: async () =>
          topologyType === 'Single'
            ? { isWritablePrimary: true, logicalSessionTimeoutMinutes: 30 }
            : { setName: 'rs0', isWritablePrimary: true, logicalSessionTimeoutMinutes: 30 },
      }),
    }),
  });
  (mongoose.connection as unknown as { getClient: () => unknown }).getClient = () => ({
    topology: {
      description: {
        type: topologyType,
        logicalSessionTimeoutMinutes: 30,
      },
    },
  });

  // Override exported connection helpers via dynamic property descriptors if writable
  const patchExport = <K extends keyof typeof dbConnectMod>(
    obj: Record<string, unknown>,
    key: K,
    value: unknown
  ) => {
    try {
      Object.defineProperty(obj, key, {
        configurable: true,
        writable: true,
        value,
      });
    } catch {
      // Fallback handled by mongoose readyState mock below
    }
  };
  patchExport(dbConnectMod as unknown as Record<string, unknown>, 'connectToDatabase', async () => mongoose);
  patchExport(dbConnectMod as unknown as Record<string, unknown>, 'isDatabaseConnected', () => mockDbConnected);
  patchExport(dbConnectMod as unknown as Record<string, unknown>, 'isDatabaseConfigured', () => true);

  // Patch mongoose.startSession with isolated per-session write buffers and atomic commit
  (mongoose as unknown as { startSession: () => Promise<unknown> }).startSession = async () => {
    sessionStartCount++;
    let sessionActive = false;
    let baseSnapshot: TxSnapshot | null = null;
    let baseVersions: VersionSnapshot | null = null;
    let writeBuffer: SessionWriteBuffer | null = null;
    const mockSessionObj: MockSessionInternal = {
      id: `mock-session-${sessionStartCount}`,
      inTransaction: () => sessionActive,
      getBaseSnapshot: () => baseSnapshot,
      getBaseVersions: () => baseVersions,
      getBuffer: () => writeBuffer,
      startTransaction: () => {
        if (sessionActive) throw new Error('Nested transaction is not allowed.');
        sessionActive = true;
        baseSnapshot = takeSnapshot();
        baseVersions = snapshotVersions();
        writeBuffer = createEmptyBuffer();
      },
      commitTransaction: async () => {
        if (!sessionActive || !baseVersions || !writeBuffer) {
          throw new Error('No active transaction to commit.');
        }
        // Atomic validation against committed store before applying ANY write
        for (const key of writeBuffer.assignments.keys()) {
          const curVer = docVersions.assignments.get(key) ?? 0;
          const startVer = baseVersions.assignments.get(key) ?? 0;
          if (curVer !== startVer) {
            throw new Error('Write conflict: assignment modified by a concurrent committed transaction.');
          }
        }
        for (const key of writeBuffer.orders.keys()) {
          const curVer = docVersions.orders.get(key) ?? 0;
          const startVer = baseVersions.orders.get(key) ?? 0;
          if (curVer !== startVer) {
            throw new Error('Write conflict: order modified by a concurrent committed transaction.');
          }
        }
        for (const key of writeBuffer.partners.keys()) {
          const curVer = docVersions.partners.get(key) ?? 0;
          const startVer = baseVersions.partners.get(key) ?? 0;
          if (curVer !== startVer) {
            throw new Error('Write conflict: partner modified by a concurrent committed transaction.');
          }
        }
        // Re-check ledger unique indexes against committed ledger + staged writes
        const combinedLedger = [...ledger];
        for (const entry of writeBuffer.ledger) {
          checkLedgerUniqueConstraints(combinedLedger, entry);
          combinedLedger.push(entry);
        }

        // Apply all staged writes atomically into the committed store
        for (const [key, doc] of writeBuffer.assignments.entries()) {
          assignments.set(key, deepClone(doc));
          docVersions.assignments.set(key, (docVersions.assignments.get(key) ?? 0) + 1);
        }
        for (const [key, doc] of writeBuffer.orders.entries()) {
          orders.set(key, deepClone(doc));
          docVersions.orders.set(key, (docVersions.orders.get(key) ?? 0) + 1);
        }
        for (const [key, doc] of writeBuffer.partners.entries()) {
          partners.set(key, deepClone(doc));
          docVersions.partners.set(key, (docVersions.partners.get(key) ?? 0) + 1);
        }
        for (const entry of writeBuffer.ledger) {
          ledger.push(deepClone(entry));
        }
        for (const log of writeBuffer.logs) {
          logs.push(deepClone(log));
        }

        commitCount++;
        sessionActive = false;
        baseSnapshot = null;
        baseVersions = null;
        writeBuffer = null;
      },
      abortTransaction: async () => {
        if (!sessionActive) return;
        abortCount++;
        // Discard isolated session write buffer; NEVER touch committed global store
        sessionActive = false;
        baseSnapshot = null;
        baseVersions = null;
        writeBuffer = null;
      },
      endSession: async () => {
        // Discard uncommitted session write buffer without mutating committed global store
        sessionActive = false;
        baseSnapshot = null;
        baseVersions = null;
        writeBuffer = null;
      },
    };
    createdSessions.push(mockSessionObj);
    return mockSessionObj;
  };

  // Patch Mongoose Models
  (User as unknown as { findById: (id: unknown) => unknown }).findById = (id: unknown) =>
    makeQuery((session) => {
      recordTxOp('User.findById', session);
      return users.get(idStr(id)) ?? null;
    });

  (DeliveryPartner as unknown as { findOne: (filter: Record<string, unknown>) => unknown }).findOne = (
    filter: Record<string, unknown>
  ) =>
    makeQuery((session) => {
      recordTxOp('DeliveryPartner.findOne', session);
      for (const p of getPartnerView(session).values()) {
        if (matchesFilter(p as unknown as Record<string, unknown>, filter)) return p;
      }
      return null;
    });

  (DeliveryPartner as unknown as { findById: (id: unknown) => unknown }).findById = (id: unknown) =>
    makeQuery((session) => {
      recordTxOp('DeliveryPartner.findById', session);
      return getPartnerView(session).get(idStr(id)) ?? null;
    });

  (
    DeliveryPartner as unknown as {
      findOneAndUpdate: (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        opts?: { returnDocument?: string; new?: boolean; session?: unknown }
      ) => unknown;
    }
  ).findOneAndUpdate = (filter, update, opts) =>
    makeQuery((session) => {
      partnerFindOneAndUpdateCalls++;
      recordTxOp('DeliveryPartner.findOneAndUpdate', session);
      const active = getActiveSession(session);
      const buf = active?.getBuffer() ?? null;
      const view = getPartnerView(session);
      for (const [k, existing] of view.entries()) {
        if (matchesFilter(existing as unknown as Record<string, unknown>, filter)) {
          const before = deepClone(existing);
          const next = deepClone(existing);
          const inc = (update.$inc as Record<string, number> | undefined) ?? {};
          for (const [field, delta] of Object.entries(inc)) {
            const current = (next as unknown as Record<string, unknown>)[field];
            (next as unknown as Record<string, unknown>)[field] =
              (typeof current === 'number' ? current : 0) + delta;
          }
          if (buf) {
            buf.partners.set(k, next);
          } else {
            partners.set(k, next);
            docVersions.partners.set(k, (docVersions.partners.get(k) ?? 0) + 1);
          }
          const returnBefore = opts?.returnDocument === 'before';
          return returnBefore ? before : deepClone(next);
        }
      }
      return null;
    }, opts?.session);

  (
    DeliveryPartner as unknown as {
      findByIdAndUpdate: (id: unknown, update: Record<string, unknown>) => unknown;
    }
  ).findByIdAndUpdate = () =>
    makeQuery(() => {
      partnerFindByIdAndUpdateCalls++;
      throw new Error('Legacy DeliveryPartner.findByIdAndUpdate must not be called in Phase 2C-C.');
    });

  (Order as unknown as { findById: (id: unknown) => unknown }).findById = (id: unknown) =>
    makeQuery((session) => {
      recordTxOp('Order.findById', session);
      return getOrderView(session).get(idStr(id)) ?? null;
    });

  (
    Order as unknown as {
      findOneAndUpdate: (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        opts?: { new?: boolean; session?: unknown }
      ) => unknown;
    }
  ).findOneAndUpdate = (filter, update, opts) =>
    makeQuery((session) => {
      recordTxOp('Order.findOneAndUpdate', session);
      const active = getActiveSession(session);
      const buf = active?.getBuffer() ?? null;
      const view = getOrderView(session);
      for (const [k, existing] of view.entries()) {
        if (matchesFilter(existing as unknown as Record<string, unknown>, filter)) {
          const next = deepClone(existing);
          const set = (update.$set as Record<string, unknown> | undefined) ?? {};
          for (const [field, value] of Object.entries(set)) {
            (next as unknown as Record<string, unknown>)[field] = deepClone(value);
          }
          if (buf) {
            buf.orders.set(k, next);
          } else {
            orders.set(k, next);
            docVersions.orders.set(k, (docVersions.orders.get(k) ?? 0) + 1);
          }
          return makeWritableOrderDoc(next);
        }
      }
      return null;
    }, opts?.session);

  (DeliveryAssignment as unknown as { findById: (id: unknown) => unknown }).findById = (id: unknown) =>
    makeQuery((session) => {
      recordTxOp('DeliveryAssignment.findById', session);
      const a = getAssignmentView(session).get(idStr(id));
      return a ? makeWritableAssignmentDoc(a, assignments) : null;
    });

  (
    DeliveryAssignment as unknown as {
      findOneAndUpdate: (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        opts?: { new?: boolean; session?: unknown }
      ) => unknown;
    }
  ).findOneAndUpdate = (filter, update, opts) =>
    makeQuery((session) => {
      recordTxOp('DeliveryAssignment.findOneAndUpdate', session);
      const active = getActiveSession(session);
      const buf = active?.getBuffer() ?? null;
      const view = getAssignmentView(session);
      for (const [k, existing] of view.entries()) {
        if (matchesFilter(existing as unknown as Record<string, unknown>, filter)) {
          const next = deepClone(existing);
          const set = (update.$set as Record<string, unknown> | undefined) ?? {};
          for (const [field, value] of Object.entries(set)) {
            (next as unknown as Record<string, unknown>)[field] = deepClone(value);
          }
          if ('proofPhotoUrl' in set) {
            next.hasOwnProofPhotoKey = true;
          }
          if (buf) {
            buf.assignments.set(k, next);
          } else {
            assignments.set(k, next);
            docVersions.assignments.set(k, (docVersions.assignments.get(k) ?? 0) + 1);
          }
          return makeWritableAssignmentDoc(next, buf ? buf.assignments : assignments);
        }
      }
      return null;
    }, opts?.session);

  (
    DeliveryLog as unknown as {
      create: (
        input: Array<Record<string, unknown>> | Record<string, unknown>,
        opts?: { session?: unknown }
      ) => Promise<MockDeliveryLogDoc[] | MockDeliveryLogDoc>;
    }
  ).create = async (input, opts) => {
    recordTxOp('DeliveryLog.create', opts?.session);
    if (failOnLogCreate) {
      throw new Error('Injected DeliveryLog failure');
    }
    const active = getActiveSession(opts?.session);
    const buf = active?.getBuffer() ?? null;
    const targetLogs = buf ? buf.logs : logs;
    const items = Array.isArray(input) ? input : [input];
    const created: MockDeliveryLogDoc[] = [];
    for (const item of items) {
      const doc: MockDeliveryLogDoc = {
        _id: new Types.ObjectId(),
        assignmentId: item.assignmentId as Types.ObjectId,
        partnerId: item.partnerId as Types.ObjectId,
        status: String(item.status),
        ...(item.lat !== undefined ? { lat: item.lat as number } : {}),
        ...(item.lng !== undefined ? { lng: item.lng as number } : {}),
        ...(item.note !== undefined ? { note: item.note as string } : {}),
        ...(Object.prototype.hasOwnProperty.call(item, 'photoUrl')
          ? { photoUrl: item.photoUrl as string | undefined }
          : {}),
        createdAt: new Date(),
      };
      targetLogs.push(doc);
      created.push(deepClone(doc));
    }
    return Array.isArray(input) ? created : created[0];
  };

  (RiderLedgerEntry as unknown as { findOne: (filter: Record<string, unknown>) => unknown }).findOne = (
    filter: Record<string, unknown>
  ) =>
    makeQuery((session) => {
      recordTxOp('RiderLedgerEntry.findOne', session);
      for (const entry of getLedgerView(session)) {
        if (matchesFilter(entry as unknown as Record<string, unknown>, filter)) {
          return entry;
        }
      }
      return null;
    });

  (
    RiderLedgerEntry as unknown as {
      create: (input: Array<Record<string, unknown>>, opts?: { session?: unknown }) => Promise<unknown[]>;
    }
  ).create = async (input, opts) => {
    recordTxOp('RiderLedgerEntry.create', opts?.session);
    if (asyncBeforeLedgerHook) {
      const hook = asyncBeforeLedgerHook;
      asyncBeforeLedgerHook = null;
      await hook();
    }
    if (failOnLedgerCreateCount > 0) {
      failOnLedgerCreateCount--;
      throw new Error('Injected ledger write failure');
    }
    const active = getActiveSession(opts?.session);
    const buf = active?.getBuffer() ?? null;
    const viewLedger = getLedgerView(opts?.session);
    const stagedTarget = buf ? buf.ledger : ledger;
    const created: unknown[] = [];
    for (const item of input) {
      const assignmentId = item.assignmentId as Types.ObjectId | undefined;
      const doc: MockLedgerDoc = {
        _id: new Types.ObjectId(),
        partnerId: item.partnerId as Types.ObjectId,
        bucket: item.bucket as RiderLedgerBucket,
        entryType: item.entryType as RiderLedgerEntryType,
        direction: item.direction as RiderLedgerDirection,
        amount: item.amount as number,
        signedDelta: item.signedDelta as number,
        balanceBefore: item.balanceBefore as number,
        balanceAfter: item.balanceAfter as number,
        ...(assignmentId ? { assignmentId } : {}),
        ...(item.orderId ? { orderId: item.orderId as Types.ObjectId } : {}),
        ...(item.orderNumber ? { orderNumber: String(item.orderNumber) } : {}),
        actorType: item.actorType as RiderLedgerActorType,
        actorId: String(item.actorId),
        ...(item.actorName ? { actorName: String(item.actorName) } : {}),
        ...(item.note ? { note: String(item.note) } : {}),
        idempotencyKey: String(item.idempotencyKey),
        createdAt: new Date(),
      };
      // Enforce unique indexes matching Step 007 within session view
      checkLedgerUniqueConstraints(viewLedger, doc);
      viewLedger.push(doc);
      stagedTarget.push(doc);
      created.push(makeWritableLedgerDoc(doc));
    }
    return created;
  };

  // Seed helper builders
  const IDS = {
    superAdmin: new Types.ObjectId(),
    admin: new Types.ObjectId(),
    manager: new Types.ObjectId(),
    customer: new Types.ObjectId(),
  };

  function seedActors() {
    users.clear();
    users.set(IDS.superAdmin.toHexString(), {
      _id: IDS.superAdmin,
      name: 'Super Admin',
      email: 'super@oxshoes.pk',
      role: UserRole.SUPER_ADMIN,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: false,
    });
    users.set(IDS.admin.toHexString(), {
      _id: IDS.admin,
      name: 'Admin User',
      email: 'admin@oxshoes.pk',
      role: UserRole.ADMIN,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: false,
    });
    users.set(IDS.manager.toHexString(), {
      _id: IDS.manager,
      name: 'Delivery Manager',
      email: 'manager@oxshoes.pk',
      role: UserRole.MANAGER,
      department: Department.DELIVERY,
      permissions: ['delivery:view', 'delivery:dispatch', 'delivery:partners', 'delivery:settle'],
      isActive: true,
      isDeleted: false,
    });
    users.set(IDS.customer.toHexString(), {
      _id: IDS.customer,
      name: 'Customer User',
      email: 'customer@oxshoes.pk',
      role: UserRole.CUSTOMER,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: false,
    });
  }

  function makeRiderCookie(partner: MockPartnerDoc): string {
    return signRiderPayload({
      partnerId: partner._id.toHexString(),
      phone: partner.phone,
      role: 'rider',
      tokenVersion: partner.tokenVersion,
      iat: Date.now(),
      exp: Date.now() + 60 * 60 * 1000,
    });
  }

  function seedScenario(opts: {
    codAmount?: number;
    orderStatus?: OrderStatus;
    paymentStatus?: PaymentStatus;
    assignmentStatus?: DeliveryAssignmentStatus;
    codCollected?: boolean;
    walletOpening?: boolean;
    codOpening?: boolean;
    walletBalance?: number;
    codBalance?: number;
    totalDeliveries?: number;
  } = {}) {
    const partner: MockPartnerDoc = {
      _id: new Types.ObjectId(),
      name: 'Tariq Rider',
      phone: '03001112233',
      status: DeliveryPartnerStatus.ACTIVE,
      isDeleted: false,
      tokenVersion: 0,
      walletBalance: opts.walletBalance ?? 0,
      codCollectedBalance: opts.codBalance ?? 0,
      totalDeliveries: opts.totalDeliveries ?? 0,
    };
    partners.set(partner._id.toHexString(), partner);

    if (opts.walletOpening !== false) {
      ledger.push({
        _id: new Types.ObjectId(),
        partnerId: partner._id,
        bucket: RiderLedgerBucket.WALLET,
        entryType: RiderLedgerEntryType.OPENING_BALANCE,
        direction: RiderLedgerDirection.OPENING,
        amount: partner.walletBalance,
        signedDelta: 0,
        balanceBefore: partner.walletBalance,
        balanceAfter: partner.walletBalance,
        actorType: RiderLedgerActorType.SYSTEM,
        actorId: 'system:rider-registration',
        idempotencyKey: `opening_balance:reg_${partner._id.toHexString()}:wallet`,
        createdAt: new Date(),
      });
    }
    if (opts.codOpening !== false) {
      ledger.push({
        _id: new Types.ObjectId(),
        partnerId: partner._id,
        bucket: RiderLedgerBucket.COD,
        entryType: RiderLedgerEntryType.OPENING_BALANCE,
        direction: RiderLedgerDirection.OPENING,
        amount: partner.codCollectedBalance,
        signedDelta: 0,
        balanceBefore: partner.codCollectedBalance,
        balanceAfter: partner.codCollectedBalance,
        actorType: RiderLedgerActorType.SYSTEM,
        actorId: 'system:rider-registration',
        idempotencyKey: `opening_balance:reg_${partner._id.toHexString()}:cod`,
        createdAt: new Date(),
      });
    }

    const order: MockOrderDoc = {
      _id: new Types.ObjectId(),
      orderNumber: `OX-2026-${Math.floor(1000 + Math.random() * 9000)}`,
      userId: null,
      status: opts.orderStatus ?? OrderStatus.OUT_FOR_DELIVERY,
      paymentStatus: opts.paymentStatus ?? PaymentStatus.PENDING,
    };
    orders.set(order._id.toHexString(), order);

    const assignment: MockAssignmentDoc = {
      _id: new Types.ObjectId(),
      orderId: order._id,
      orderNumber: order.orderNumber,
      partnerId: partner._id,
      partnerName: partner.name,
      partnerPhone: partner.phone,
      status: opts.assignmentStatus ?? DeliveryAssignmentStatus.OUT_FOR_DELIVERY,
      codAmount: opts.codAmount ?? 2500,
      codCollected: opts.codCollected ?? false,
    };
    assignments.set(assignment._id.toHexString(), assignment);

    return { partner, order, assignment };
  }

  function resetAll() {
    seedActors();
    partners.clear();
    orders.clear();
    assignments.clear();
    logs = [];
    ledger = [];
    docVersions.partners.clear();
    docVersions.orders.clear();
    docVersions.assignments.clear();
    mockSession = null;
    mockCookieMap = {};
    topologyType = 'ReplicaSetWithPrimary';
    mockDbConnected = true;
    commitCount = 0;
    abortCount = 0;
    sessionStartCount = 0;
    partnerFindByIdAndUpdateCalls = 0;
    partnerFindOneAndUpdateCalls = 0;
    failOnLedgerCreateCount = 0;
    failOnLogCreate = false;
    asyncBeforeLedgerHook = null;
    createdSessions = [];
    recordedTxOps = [];
    walletMod.resetTransactionTopologyCache();
  }

  let passed = 0;
  let failed = 0;

  async function test(name: string, fn: () => Promise<void>) {
    resetAll();
    try {
      await fn();
      passed++;
      console.log(`PASS: ${name}`);
    } catch (err) {
      failed++;
      console.error(`FAIL: ${name} -> ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  function expect(cond: unknown, message: string): asserts cond {
    if (!cond) throw new Error(message);
  }

  try {
    console.log('=== F-05 Phase 2C-C Delivery Completion Offline Test Suite ===\n');

    await test('01. [Mocked Tx] RIDER completion with COD credits PKR 150 commission + COD once, increments totalDeliveries once, preserves PENDING, sets deliveredAt', async () => {
      const { partner, order, assignment } = seedScenario({
        codAmount: 3200,
        paymentStatus: PaymentStatus.PENDING,
        walletBalance: 100,
        codBalance: 500,
        totalDeliveries: 2,
      });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(res.success && res.data, `Expected success, got: ${res.success ? 'no data' : res.error}`);
      const data: IDeliveryAssignment = res.data;
      expect(data.status === DeliveryAssignmentStatus.DELIVERED, 'Returned assignment status must be DELIVERED');
      expect(data.codCollected === true, 'Returned codCollected must be true');

      const updatedPartner = partners.get(partner._id.toHexString())!;
      expect(updatedPartner.walletBalance === 250, `Expected wallet 250, got ${updatedPartner.walletBalance}`);
      expect(updatedPartner.codCollectedBalance === 3700, `Expected COD 3700, got ${updatedPartner.codCollectedBalance}`);
      expect(updatedPartner.totalDeliveries === 3, `Expected totalDeliveries 3, got ${updatedPartner.totalDeliveries}`);
      expect(partnerFindByIdAndUpdateCalls === 0, 'Legacy DeliveryPartner.findByIdAndUpdate must NOT be called');
      expect(partnerFindOneAndUpdateCalls === 1, `Expected exactly 1 partner update via ledger service, got ${partnerFindOneAndUpdateCalls}`);

      const updatedOrder = orders.get(order._id.toHexString())!;
      expect(updatedOrder.status === OrderStatus.DELIVERED, 'Order status must be DELIVERED');
      expect(updatedOrder.paymentStatus === PaymentStatus.PENDING, 'PENDING paymentStatus must be preserved');
      expect(updatedOrder.deliveredAt instanceof Date, 'Order.deliveredAt must be set');

      const commEntries = ledger.filter((e) => e.entryType === RiderLedgerEntryType.DELIVERY_COMMISSION);
      const codEntries = ledger.filter((e) => e.entryType === RiderLedgerEntryType.COD_COLLECTED);
      expect(commEntries.length === 1, `Expected 1 commission entry, got ${commEntries.length}`);
      expect(commEntries[0].amount === 150, 'Commission entry must be 150');
      expect(commEntries[0].actorType === RiderLedgerActorType.RIDER, 'Actor type must be RIDER');
      expect(commEntries[0].actorId === partner._id.toHexString(), 'Actor ID must be rider ID');
      expect(
        commEntries[0].idempotencyKey === `delivery_commission:${assignment._id.toHexString()}`,
        'Commission idempotency key mismatch'
      );
      expect(codEntries.length === 1, `Expected 1 COD entry, got ${codEntries.length}`);
      expect(codEntries[0].amount === 3200, 'COD entry must be 3200');
      expect(
        codEntries[0].idempotencyKey === `cod_collected:${assignment._id.toHexString()}`,
        'COD idempotency key mismatch'
      );
      expect(commitCount === 1 && abortCount === 0, 'Expected exactly 1 commit and 0 aborts');
      expect(logs.length === 1, 'Expected exactly 1 DeliveryLog');
    });

    await test('02. [Mocked Tx] RIDER completion with zero COD creates commission only and skips COD entry', async () => {
      const { partner, assignment } = seedScenario({ codAmount: 0, codOpening: false });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(res.success, `Expected success, got ${res.success ? '' : res.error}`);
      const updatedPartner = partners.get(partner._id.toHexString())!;
      expect(updatedPartner.walletBalance === 150, `Expected wallet 150, got ${updatedPartner.walletBalance}`);
      expect(updatedPartner.codCollectedBalance === 0, 'COD balance must remain 0');
      expect(updatedPartner.totalDeliveries === 1, 'totalDeliveries must increment once');
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.DELIVERY_COMMISSION).length === 1, 'Commission entry required');
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.COD_COLLECTED).length === 0, 'COD entry must be skipped when codAmount === 0');
    });

    await test('03. [Mocked Tx] Duplicate completion is rejected safely with zero extra commission or COD', async () => {
      const { partner, assignment } = seedScenario({ codAmount: 1800 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const first = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });
      const second = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(first.success, 'First completion should succeed');
      expect(!second.success, 'Duplicate completion must fail');
      const p = partners.get(partner._id.toHexString())!;
      expect(p.walletBalance === 150, `Wallet must stay 150, got ${p.walletBalance}`);
      expect(p.codCollectedBalance === 1800, `COD must stay 1800, got ${p.codCollectedBalance}`);
      expect(p.totalDeliveries === 1, `totalDeliveries must stay 1, got ${p.totalDeliveries}`);
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.DELIVERY_COMMISSION).length === 1, 'Single commission entry');
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.COD_COLLECTED).length === 1, 'Single COD entry');
    });

    await test('04. [Mocked Tx] Concurrent duplicate completion cannot double-credit (isolated write buffers & atomic commit)', async () => {
      const { partner, order, assignment } = seedScenario({
        codAmount: 2000,
        paymentStatus: PaymentStatus.PENDING,
      });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const [r1, r2] = await Promise.all([
        updateRiderAssignmentStatus({
          assignmentId: assignment._id.toHexString(),
          partnerId: partner._id.toHexString(),
          status: DeliveryAssignmentStatus.DELIVERED,
        }),
        updateRiderAssignmentStatus({
          assignmentId: assignment._id.toHexString(),
          partnerId: partner._id.toHexString(),
          status: DeliveryAssignmentStatus.DELIVERED,
        }),
      ]);

      const successes = (r1.success ? 1 : 0) + (r2.success ? 1 : 0);
      expect(successes === 1, `Expected exactly 1 success in concurrent completion, got ${successes}`);
      expect(sessionStartCount === 2, `Expected 2 concurrent sessions started, got ${sessionStartCount}`);
      expect(
        commitCount === 1 && abortCount === 1,
        `Expected exactly 1 commit and 1 abort (got commit=${commitCount}, abort=${abortCount})`
      );

      const finalAssign = assignments.get(assignment._id.toHexString())!;
      expect(finalAssign.status === DeliveryAssignmentStatus.DELIVERED, 'Assignment status must be DELIVERED');
      expect(finalAssign.codCollected === true, 'Assignment codCollected must be true');
      expect(finalAssign.deliveredAt instanceof Date, 'Assignment deliveredAt must exist');

      const finalOrder = orders.get(order._id.toHexString())!;
      expect(finalOrder.status === OrderStatus.DELIVERED, 'Order status must be DELIVERED');
      expect(finalOrder.paymentStatus === PaymentStatus.PENDING, 'Order existing paymentStatus must be preserved');
      expect(finalOrder.deliveredAt instanceof Date, 'Order deliveredAt must exist');

      expect(logs.length === 1, `Expected exactly 1 DeliveryLog, got ${logs.length}`);

      const p = partners.get(partner._id.toHexString())!;
      expect(p.walletBalance === 150, `Wallet must be 150, got ${p.walletBalance}`);
      expect(p.codCollectedBalance === 2000, `COD must be 2000, got ${p.codCollectedBalance}`);
      expect(p.totalDeliveries === 1, `totalDeliveries must be 1, got ${p.totalDeliveries}`);
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.DELIVERY_COMMISSION).length === 1, 'Only 1 commission entry');
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.COD_COLLECTED).length === 1, 'Only 1 COD entry');
    });

    await test('05. [Mocked Tx] Ledger failure aborts entire transaction (no partial assignment/order/partner/log writes)', async () => {
      const { partner, order, assignment } = seedScenario({ codAmount: 1500 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };
      failOnLedgerCreateCount = 1;

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success, 'Must fail when ledger creation fails');
      expect(abortCount === 1 && commitCount === 0, `Expected 1 abort and 0 commits (got abort=${abortCount}, commit=${commitCount})`);
      expect(assignments.get(assignment._id.toHexString())!.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY, 'Assignment must roll back');
      expect(assignments.get(assignment._id.toHexString())!.codCollected === false, 'codCollected must roll back');
      expect(orders.get(order._id.toHexString())!.status === OrderStatus.OUT_FOR_DELIVERY, 'Order status must roll back');
      expect(orders.get(order._id.toHexString())!.deliveredAt === undefined, 'Order.deliveredAt must roll back');
      expect(partners.get(partner._id.toHexString())!.walletBalance === 0, 'Partner wallet must roll back');
      expect(partners.get(partner._id.toHexString())!.codCollectedBalance === 0, 'Partner COD must roll back');
      expect(partners.get(partner._id.toHexString())!.totalDeliveries === 0, 'totalDeliveries must roll back');
      expect(logs.length === 0, 'No DeliveryLog must be persisted');
    });

    await test('06. [Mocked Tx] Missing WALLET opening entry blocks completion and aborts transaction', async () => {
      const { partner, order, assignment } = seedScenario({ codAmount: 1500, walletOpening: false });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success && (res.error ?? '').toLowerCase().includes('opening balance'), `Expected opening balance error, got ${res.success ? 'success' : res.error}`);
      expect(abortCount === 1 && commitCount === 0, 'Transaction must abort');
      expect(assignments.get(assignment._id.toHexString())!.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY, 'Assignment rolled back');
      expect(orders.get(order._id.toHexString())!.status === OrderStatus.OUT_FOR_DELIVERY, 'Order rolled back');
      expect(partners.get(partner._id.toHexString())!.walletBalance === 0, 'No balance mutation');
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.OPENING_BALANCE && e.bucket === RiderLedgerBucket.WALLET).length === 0, 'No auto opening entry created');
    });

    await test('07. [Mocked Tx] Missing required COD opening entry blocks completion when codAmount > 0', async () => {
      const { partner, order, assignment } = seedScenario({ codAmount: 1500, codOpening: false });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success && (res.error ?? '').toLowerCase().includes('opening balance'), `Expected COD opening balance error, got ${res.success ? 'success' : res.error}`);
      expect(abortCount === 1 && commitCount === 0, 'Transaction must abort');
      expect(assignments.get(assignment._id.toHexString())!.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY, 'Assignment rolled back');
      expect(orders.get(order._id.toHexString())!.status === OrderStatus.OUT_FOR_DELIVERY, 'Order rolled back');
      expect(partners.get(partner._id.toHexString())!.totalDeliveries === 0, 'totalDeliveries unchanged');
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.DELIVERY_COMMISSION).length === 0, 'No commission entry persisted');
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.OPENING_BALANCE && e.bucket === RiderLedgerBucket.COD).length === 0, 'No auto COD opening entry created');
    });

    await test('08. [Mocked Tx] Standalone MongoDB topology fails closed (allowStandaloneFallback: false)', async () => {
      const { partner, assignment } = seedScenario({ codAmount: 1500 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };
      topologyType = 'Single';
      walletMod.resetTransactionTopologyCache();

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success && (res.error ?? '').includes('Transaction service unavailable'), `Expected transaction unavailable error, got ${res.success ? 'success' : res.error}`);
      expect(sessionStartCount === 0 && commitCount === 0, 'No session should start on standalone topology');
      expect(assignments.get(assignment._id.toHexString())!.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY, 'No mutation occurred');
      expect(logs.length === 0, 'No DeliveryLog written');
    });

    await test('09. [Unit/RBAC] Wrong RIDER ownership denied', async () => {
      const { partner, assignment } = seedScenario({ codAmount: 1500 });
      const otherRider: MockPartnerDoc = {
        _id: new Types.ObjectId(),
        name: 'Other Rider',
        phone: '03009998877',
        status: DeliveryPartnerStatus.ACTIVE,
        isDeleted: false,
        tokenVersion: 0,
        walletBalance: 0,
        codCollectedBalance: 0,
        totalDeliveries: 0,
      };
      partners.set(otherRider._id.toHexString(), otherRider);
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(otherRider) };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });
      const resSpoofedPartnerId = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: otherRider._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success && !resSpoofedPartnerId.success, 'Wrong rider must be denied in both cases');
      expect(commitCount === 0 && partnerFindOneAndUpdateCalls === 0, 'No mutations allowed');
    });

    await test('10. [Unit/RBAC] DELIVERY MANAGER (even with delivery:dispatch & delivery:settle) is explicitly denied DELIVERED', async () => {
      const { partner, assignment } = seedScenario({ codAmount: 1500 });
      mockSession = {
        user: {
          id: IDS.manager.toHexString(),
          name: 'Delivery Manager',
          email: 'manager@oxshoes.pk',
          role: UserRole.MANAGER,
          department: Department.DELIVERY,
        },
      };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success && (res.error ?? '').includes('Unauthorized'), `Expected manager denial, got ${res.success ? 'success' : res.error}`);
      expect(commitCount === 0 && partnerFindOneAndUpdateCalls === 0, 'Zero financial mutations');
    });

    await test('11. [Unit/RBAC] CUSTOMER and GUEST are denied DELIVERED', async () => {
      const { partner, assignment } = seedScenario({ codAmount: 1500 });
      mockSession = {
        user: {
          id: IDS.customer.toHexString(),
          name: 'Customer',
          email: 'customer@oxshoes.pk',
          role: UserRole.CUSTOMER,
        },
      };
      const custRes = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      mockSession = null;
      mockCookieMap = {};
      const guestRes = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!custRes.success && !guestRes.success, 'Customer and guest must both be denied');
      expect(commitCount === 0, 'Zero commits');
    });

    await test('12. [Mocked Tx/RBAC] ADMIN and SUPER_ADMIN are allowed DELIVERED with ADMIN ledger actor attribution', async () => {
      const s1 = seedScenario({ codAmount: 1000 });
      mockSession = {
        user: { id: IDS.admin.toHexString(), name: 'Admin User', role: UserRole.ADMIN },
      };
      const adminRes = await updateRiderAssignmentStatus({
        assignmentId: s1.assignment._id.toHexString(),
        partnerId: s1.partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });
      expect(adminRes.success, `Admin should succeed: ${adminRes.success ? '' : adminRes.error}`);
      const adminEntry = ledger.find(
        (e) =>
          idStr(e.assignmentId) === s1.assignment._id.toHexString() &&
          e.entryType === RiderLedgerEntryType.DELIVERY_COMMISSION
      );
      expect(adminEntry?.actorType === RiderLedgerActorType.ADMIN, 'Admin entry actorType must be ADMIN');
      expect(adminEntry?.actorId === IDS.admin.toHexString(), 'Admin entry actorId must match live admin ID');

      const s2 = seedScenario({ codAmount: 0 });
      mockSession = {
        user: { id: IDS.superAdmin.toHexString(), name: 'Super Admin', role: UserRole.SUPER_ADMIN },
      };
      const superRes = await updateRiderAssignmentStatus({
        assignmentId: s2.assignment._id.toHexString(),
        partnerId: s2.partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });
      expect(superRes.success, `Super Admin should succeed: ${superRes.success ? '' : superRes.error}`);
      const superEntry = ledger.find(
        (e) =>
          idStr(e.assignmentId) === s2.assignment._id.toHexString() &&
          e.entryType === RiderLedgerEntryType.DELIVERY_COMMISSION
      );
      expect(superEntry?.actorType === RiderLedgerActorType.ADMIN, 'Super Admin entry actorType must be ADMIN');
      expect(superEntry?.actorId === IDS.superAdmin.toHexString(), 'Super Admin entry actorId must match live user ID');
    });

    await test('13. [Mocked Tx] Existing PAID paymentStatus is preserved (never overwritten)', async () => {
      const { partner, order, assignment } = seedScenario({
        codAmount: 0,
        paymentStatus: PaymentStatus.PAID,
      });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(res.success, `Expected success, got ${res.success ? '' : res.error}`);
      expect(orders.get(order._id.toHexString())!.status === OrderStatus.DELIVERED, 'Order status DELIVERED');
      expect(orders.get(order._id.toHexString())!.paymentStatus === PaymentStatus.PAID, 'PAID status must be preserved');
    });

    await test('14. [Mocked Tx] REFUNDED, CANCELLED, and RETURNED orders are rejected and abort cleanly', async () => {
      const cases = [
        { label: 'REFUNDED', orderStatus: OrderStatus.OUT_FOR_DELIVERY, paymentStatus: PaymentStatus.REFUNDED },
        { label: 'CANCELLED', orderStatus: OrderStatus.CANCELLED, paymentStatus: PaymentStatus.PENDING },
        { label: 'RETURNED', orderStatus: OrderStatus.RETURNED, paymentStatus: PaymentStatus.PENDING },
      ];

      for (const c of cases) {
        const { partner, order, assignment } = seedScenario({
          codAmount: 2200,
          orderStatus: c.orderStatus,
          paymentStatus: c.paymentStatus,
        });
        mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };
        const res = await updateRiderAssignmentStatus({
          assignmentId: assignment._id.toHexString(),
          partnerId: partner._id.toHexString(),
          status: DeliveryAssignmentStatus.DELIVERED,
        });
        expect(!res.success, `${c.label} order must be rejected`);
        expect(assignments.get(assignment._id.toHexString())!.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY, `${c.label}: assignment must roll back`);
        expect(orders.get(order._id.toHexString())!.status === c.orderStatus, `${c.label}: order status unchanged`);
        expect(partners.get(partner._id.toHexString())!.walletBalance === 0, `${c.label}: wallet unchanged`);
        expect(partners.get(partner._id.toHexString())!.codCollectedBalance === 0, `${c.label}: COD unchanged`);
        expect(partners.get(partner._id.toHexString())!.totalDeliveries === 0, `${c.label}: totalDeliveries unchanged`);
      }
      expect(commitCount === 0 && abortCount === 3, `Expected 0 commits and 3 aborts, got commit=${commitCount}, abort=${abortCount}`);
      expect(logs.length === 0, 'No DeliveryLog entries created for rejected orders');
    });

    await test('15. [Unit] Unsafe photo URLs are rejected before any DB writes', async () => {
      const { partner, assignment } = seedScenario({ codAmount: 1500 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };
      const unsafeUrls = [
        'javascript:alert(1)',
        'data:text/html,<script>alert(1)</script>',
        'http://insecure.example.com/photo.jpg',
        '//protocol-relative.example.com/photo.jpg',
      ];
      for (const badUrl of unsafeUrls) {
        const res = await updateRiderAssignmentStatus({
          assignmentId: assignment._id.toHexString(),
          partnerId: partner._id.toHexString(),
          status: DeliveryAssignmentStatus.DELIVERED,
          photoUrl: badUrl,
        });
        expect(!res.success, `Unsafe URL "${badUrl}" must be rejected`);
      }
      expect(sessionStartCount === 0 && commitCount === 0 && logs.length === 0, 'Zero DB writes for unsafe photo URLs');
    });

    await test('16. [Mocked Tx] Whitespace-only photoUrl is never persisted on all three MongoDB writes', async () => {
      // Non-delivered write (PICKED)
      const s1 = seedScenario({ assignmentStatus: DeliveryAssignmentStatus.ASSIGNED });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(s1.partner) };
      const pickRes = await updateRiderAssignmentStatus({
        assignmentId: s1.assignment._id.toHexString(),
        partnerId: s1.partner._id.toHexString(),
        status: DeliveryAssignmentStatus.PICKED,
        photoUrl: '   ',
      });
      expect(pickRes.success, 'PICKED with whitespace photoUrl should succeed');
      expect(logs.length === 1 && logs[0].photoUrl === undefined, 'Non-delivered DeliveryLog must NOT persist whitespace photoUrl');

      // Delivered writes (DeliveryAssignment.proofPhotoUrl + DeliveryLog.photoUrl)
      const s2 = seedScenario({ codAmount: 1200 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(s2.partner) };
      const delRes = await updateRiderAssignmentStatus({
        assignmentId: s2.assignment._id.toHexString(),
        partnerId: s2.partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
        photoUrl: '   \t  ',
      });
      expect(delRes.success, 'DELIVERED with whitespace photoUrl should succeed');
      const savedAssign = assignments.get(s2.assignment._id.toHexString())!;
      expect(!savedAssign.hasOwnProofPhotoKey && savedAssign.proofPhotoUrl === undefined, 'DeliveryAssignment.proofPhotoUrl must NOT persist whitespace');
      const delLog = logs[logs.length - 1];
      expect(delLog.photoUrl === undefined, 'Delivered DeliveryLog.photoUrl must NOT persist whitespace');
    });

    await test('17. [Mocked Tx] Valid photo URLs persist sanitized values on all three MongoDB writes', async () => {
      // Non-delivered (PICKED)
      const s1 = seedScenario({ assignmentStatus: DeliveryAssignmentStatus.ASSIGNED });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(s1.partner) };
      const pickRes = await updateRiderAssignmentStatus({
        assignmentId: s1.assignment._id.toHexString(),
        partnerId: s1.partner._id.toHexString(),
        status: DeliveryAssignmentStatus.PICKED,
        photoUrl: '  https://res.cloudinary.com/demo/image/upload/v1/pick.jpg  ',
      });
      expect(pickRes.success, 'PICKED with valid photoUrl should succeed');
      expect(
        logs[0].photoUrl === 'https://res.cloudinary.com/demo/image/upload/v1/pick.jpg',
        `Expected sanitized non-delivered log photoUrl, got "${logs[0].photoUrl}"`
      );

      // Delivered (assignment + log)
      const s2 = seedScenario({ codAmount: 1000 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(s2.partner) };
      const delRes = await updateRiderAssignmentStatus({
        assignmentId: s2.assignment._id.toHexString(),
        partnerId: s2.partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
        photoUrl: '  https://res.cloudinary.com/demo/image/upload/v1/proof.jpg  ',
      });
      expect(delRes.success, 'DELIVERED with valid photoUrl should succeed');
      const savedAssign = assignments.get(s2.assignment._id.toHexString())!;
      expect(
        savedAssign.proofPhotoUrl === 'https://res.cloudinary.com/demo/image/upload/v1/proof.jpg',
        `Expected sanitized proofPhotoUrl, got "${savedAssign.proofPhotoUrl}"`
      );
      expect(
        logs[1].photoUrl === 'https://res.cloudinary.com/demo/image/upload/v1/proof.jpg',
        `Expected sanitized delivered log photoUrl, got "${logs[1].photoUrl}"`
      );
    });

    await test('18. [Mocked Tx] DeliveryLog failure after ledger posting aborts entire transaction (no partial commits)', async () => {
      const { partner, order, assignment } = seedScenario({ codAmount: 2700 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };
      failOnLogCreate = true;

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success, 'Must fail when DeliveryLog creation fails');
      expect(abortCount === 1 && commitCount === 0, 'Must abort transaction');
      expect(assignments.get(assignment._id.toHexString())!.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY, 'Assignment rolled back');
      expect(orders.get(order._id.toHexString())!.status === OrderStatus.OUT_FOR_DELIVERY, 'Order rolled back');
      expect(partners.get(partner._id.toHexString())!.walletBalance === 0, 'Wallet rolled back');
      expect(partners.get(partner._id.toHexString())!.codCollectedBalance === 0, 'COD rolled back');
      expect(partners.get(partner._id.toHexString())!.totalDeliveries === 0, 'totalDeliveries rolled back');
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.DELIVERY_COMMISSION).length === 0, 'Commission ledger entry rolled back');
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.COD_COLLECTED).length === 0, 'COD ledger entry rolled back');
    });

    await test('19. [Mocked Tx] Negative/invalid codAmount on assignment aborts transaction cleanly', async () => {
      const { partner, assignment } = seedScenario({ codAmount: -100 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success && (res.error ?? '').includes('Invalid COD amount'), `Expected invalid COD error, got ${res.success ? 'success' : res.error}`);
      expect(abortCount === 1 && commitCount === 0, 'Must abort transaction');
      expect(partners.get(partner._id.toHexString())!.totalDeliveries === 0, 'No partner mutation');
    });

    await test('20. [Mocked Tx] ActionResult<IDeliveryAssignment> response contract is preserved on success and failure', async () => {
      const { partner, assignment } = seedScenario({ codAmount: 900 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const okRes = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });
      expect(okRes.success === true, 'okRes.success must be true');
      expect(typeof okRes.message === 'string' && okRes.message.length > 0, 'okRes.message must be non-empty string');
      expect(okRes.data !== undefined && okRes.data._id !== undefined, 'okRes.data must contain assignment');

      const errRes = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });
      expect(errRes.success === false, 'errRes.success must be false');
      expect(typeof errRes.error === 'string' && errRes.error.length > 0, 'errRes.error must be non-empty string');
    });

    await test('21. [Unit/RBAC] MANAGER with valid ox_rider_session cookie is still denied DELIVERED', async () => {
      const { partner, assignment } = seedScenario({ codAmount: 1500 });
      mockSession = {
        user: {
          id: IDS.manager.toHexString(),
          name: 'Delivery Manager',
          email: 'manager@oxshoes.pk',
          role: UserRole.MANAGER,
          department: Department.DELIVERY,
        },
      };
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success && (res.error ?? '').includes('Unauthorized'), `Expected manager denial even with rider cookie, got ${res.success ? 'success' : res.error}`);
      expect(sessionStartCount === 0 && commitCount === 0 && partnerFindOneAndUpdateCalls === 0, 'Zero DB/financial mutations');
      expect(assignments.get(assignment._id.toHexString())!.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY, 'Assignment unchanged');
      expect(logs.length === 0, 'No DeliveryLog written');
    });

    await test('22. [Unit/RBAC] SUPER_ADMIN JWT downgraded to MANAGER in live DB is denied DELIVERED', async () => {
      const { partner, assignment } = seedScenario({ codAmount: 1500 });
      const liveSuperAdmin = users.get(IDS.superAdmin.toHexString())!;
      liveSuperAdmin.role = UserRole.MANAGER;
      liveSuperAdmin.department = Department.DELIVERY;
      mockSession = {
        user: {
          id: IDS.superAdmin.toHexString(),
          name: 'Downgraded Super Admin',
          email: 'super@oxshoes.pk',
          role: UserRole.SUPER_ADMIN,
        },
      };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success && (res.error ?? '').includes('Unauthorized'), `Expected downgraded SUPER_ADMIN denial, got ${res.success ? 'success' : res.error}`);
      expect(sessionStartCount === 0 && commitCount === 0 && partnerFindOneAndUpdateCalls === 0, 'Zero DB/financial mutations');
      expect(assignments.get(assignment._id.toHexString())!.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY, 'Assignment unchanged');
      expect(logs.length === 0, 'No DeliveryLog written');
    });

    await test('23. [Mocked Tx] Missing Order aborts delivery completion cleanly', async () => {
      const { partner, order, assignment } = seedScenario({ codAmount: 1600 });
      orders.delete(order._id.toHexString());
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success && (res.error ?? '').includes('Order record not found'), `Expected missing order error, got ${res.success ? 'success' : res.error}`);
      expect(abortCount === 1 && commitCount === 0, `Expected 1 abort and 0 commits (got abort=${abortCount}, commit=${commitCount})`);
      expect(assignments.get(assignment._id.toHexString())!.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY, 'Assignment rolled back');
      expect(assignments.get(assignment._id.toHexString())!.codCollected === false, 'codCollected rolled back');
      expect(partners.get(partner._id.toHexString())!.walletBalance === 0, 'Partner wallet unchanged');
      expect(partners.get(partner._id.toHexString())!.codCollectedBalance === 0, 'Partner COD unchanged');
      expect(partners.get(partner._id.toHexString())!.totalDeliveries === 0, 'totalDeliveries unchanged');
      expect(logs.length === 0, 'No DeliveryLog written');
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.DELIVERY_COMMISSION).length === 0, 'No commission entry written');
      expect(ledger.filter((e) => e.entryType === RiderLedgerEntryType.COD_COLLECTED).length === 0, 'No COD entry written');
    });

    await test('24. [Mocked Tx] FAILED payment status is rejected and aborts cleanly', async () => {
      const { partner, order, assignment } = seedScenario({
        codAmount: 1700,
        paymentStatus: PaymentStatus.FAILED,
      });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success, 'FAILED paymentStatus order must be rejected');
      expect(abortCount === 1 && commitCount === 0, 'Must abort transaction');
      expect(assignments.get(assignment._id.toHexString())!.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY, 'Assignment unchanged');
      expect(orders.get(order._id.toHexString())!.status === OrderStatus.OUT_FOR_DELIVERY, 'Order status unchanged');
      expect(orders.get(order._id.toHexString())!.paymentStatus === PaymentStatus.FAILED, 'FAILED paymentStatus unchanged');
      expect(partners.get(partner._id.toHexString())!.totalDeliveries === 0, 'totalDeliveries unchanged');
      expect(logs.length === 0, 'No DeliveryLog written');
    });

    await test('25. [Mocked Tx] PARTIALLY_REFUNDED payment status is rejected and aborts cleanly', async () => {
      const { partner, order, assignment } = seedScenario({
        codAmount: 1700,
        paymentStatus: PaymentStatus.PARTIALLY_REFUNDED,
      });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };

      const res = await updateRiderAssignmentStatus({
        assignmentId: assignment._id.toHexString(),
        partnerId: partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });

      expect(!res.success, 'PARTIALLY_REFUNDED paymentStatus order must be rejected');
      expect(abortCount === 1 && commitCount === 0, 'Must abort transaction');
      expect(assignments.get(assignment._id.toHexString())!.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY, 'Assignment unchanged');
      expect(orders.get(order._id.toHexString())!.status === OrderStatus.OUT_FOR_DELIVERY, 'Order status unchanged');
      expect(orders.get(order._id.toHexString())!.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED, 'PARTIALLY_REFUNDED unchanged');
      expect(partners.get(partner._id.toHexString())!.totalDeliveries === 0, 'totalDeliveries unchanged');
      expect(logs.length === 0, 'No DeliveryLog written');
    });

    await test('26. [Unit] Malformed photo URLs are rejected before any DB writes', async () => {
      const { partner, assignment } = seedScenario({ codAmount: 1500 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };
      const malformedUrls = [
        'https://[invalid',
        'https://',
        'https://bad:port:1/photo.jpg',
        'not-a-valid-url',
      ];
      for (const badUrl of malformedUrls) {
        const res = await updateRiderAssignmentStatus({
          assignmentId: assignment._id.toHexString(),
          partnerId: partner._id.toHexString(),
          status: DeliveryAssignmentStatus.DELIVERED,
          photoUrl: badUrl,
        });
        expect(!res.success, `Malformed URL "${badUrl}" must be rejected`);
      }
      expect(sessionStartCount === 0 && commitCount === 0 && logs.length === 0, 'Zero DB writes for malformed photo URLs');
    });

    await test('27. [Unit] Control characters and backslashes in photo URL are rejected before any DB writes', async () => {
      const { partner, assignment } = seedScenario({ codAmount: 1500 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(partner) };
      const controlCharUrls = [
        'https://res.cloudinary.com/demo/a\nb.jpg',
        'https://res.cloudinary.com/demo/a\rb.jpg',
        'https://res.cloudinary.com/demo/a\u0000b.jpg',
        'https://res.cloudinary.com/demo/a\u007Fb.jpg',
        'https://res.cloudinary.com/demo/a\\b.jpg',
      ];
      for (const badUrl of controlCharUrls) {
        const res = await updateRiderAssignmentStatus({
          assignmentId: assignment._id.toHexString(),
          partnerId: partner._id.toHexString(),
          status: DeliveryAssignmentStatus.DELIVERED,
          photoUrl: badUrl,
        });
        expect(!res.success, `Control-char URL ${JSON.stringify(badUrl)} must be rejected`);
      }
      expect(sessionStartCount === 0 && commitCount === 0 && logs.length === 0, 'Zero DB writes for control-char photo URLs');
    });

    await test('28. [Mocked Tx] Empty photoUrl string is omitted and never persisted on all three MongoDB writes', async () => {
      const s1 = seedScenario({ assignmentStatus: DeliveryAssignmentStatus.ASSIGNED });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(s1.partner) };
      const pickRes = await updateRiderAssignmentStatus({
        assignmentId: s1.assignment._id.toHexString(),
        partnerId: s1.partner._id.toHexString(),
        status: DeliveryAssignmentStatus.PICKED,
        photoUrl: '',
      });
      expect(pickRes.success, 'PICKED with empty photoUrl should succeed');
      expect(
        logs.length === 1 && !Object.prototype.hasOwnProperty.call(logs[0], 'photoUrl') && logs[0].photoUrl === undefined,
        'Non-delivered DeliveryLog must omit empty photoUrl key'
      );

      const s2 = seedScenario({ codAmount: 1200 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(s2.partner) };
      const delRes = await updateRiderAssignmentStatus({
        assignmentId: s2.assignment._id.toHexString(),
        partnerId: s2.partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
        photoUrl: '',
      });
      expect(delRes.success, 'DELIVERED with empty photoUrl should succeed');
      const savedAssign = assignments.get(s2.assignment._id.toHexString())!;
      expect(
        !savedAssign.hasOwnProofPhotoKey && savedAssign.proofPhotoUrl === undefined,
        'DeliveryAssignment must omit empty proofPhotoUrl'
      );
      const delLog = logs[logs.length - 1];
      expect(
        !Object.prototype.hasOwnProperty.call(delLog, 'photoUrl') && delLog.photoUrl === undefined,
        'Delivered DeliveryLog must omit empty photoUrl key'
      );
    });

    await test('29. [Mocked Tx] Exact same session object is propagated across all transaction DB operations', async () => {
      const s1 = seedScenario({ codAmount: 1400 });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(s1.partner) };

      const okRes = await updateRiderAssignmentStatus({
        assignmentId: s1.assignment._id.toHexString(),
        partnerId: s1.partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });
      expect(okRes.success, `Expected success, got ${okRes.success ? '' : okRes.error}`);
      const sessionCountAfterOk: number = createdSessions.length;
      expect(sessionCountAfterOk === 1, `Expected 1 session started, got ${sessionCountAfterOk}`);
      const okSession = createdSessions[0];
      const okOps = [...recordedTxOps];

      const requiredOps = [
        'DeliveryAssignment.findOneAndUpdate',
        'Order.findOneAndUpdate',
        'RiderLedgerEntry.findOne',
        'DeliveryPartner.findOneAndUpdate',
        'RiderLedgerEntry.create',
        'DeliveryLog.create',
      ];
      for (const opName of requiredOps) {
        const matches = okOps.filter((entry) => entry.op === opName);
        expect(matches.length >= 1, `Expected at least 1 ${opName} call inside transaction`);
        expect(
          matches.every((entry) => entry.session === okSession),
          `Every ${opName} call must receive the exact same session object reference`
        );
      }
      expect(
        okOps.filter((e) => e.op === 'RiderLedgerEntry.findOne').length >= 2,
        'Expected both WALLET and COD opening balance checks with session'
      );
      expect(
        okOps.filter((e) => e.op === 'RiderLedgerEntry.create').length >= 2,
        'Expected both commission and COD ledger creates with session'
      );

      // Verify fallback Order.findById also receives the exact same session reference
      recordedTxOps = [];
      const s2 = seedScenario({ codAmount: 1400, orderStatus: OrderStatus.CANCELLED });
      mockCookieMap = { [RIDER_COOKIE_NAME]: makeRiderCookie(s2.partner) };
      const cancelRes = await updateRiderAssignmentStatus({
        assignmentId: s2.assignment._id.toHexString(),
        partnerId: s2.partner._id.toHexString(),
        status: DeliveryAssignmentStatus.DELIVERED,
      });
      expect(!cancelRes.success, 'Cancelled order must fail');
      const sessionCountAfterFail: number = createdSessions.length;
      expect(sessionCountAfterFail === 2, `Expected 2nd session started, got ${sessionCountAfterFail}`);
      const failSession = createdSessions[1];
      const orderFindByIdOps = recordedTxOps.filter((e) => e.op === 'Order.findById');
      expect(orderFindByIdOps.length === 1, 'Expected Order.findById fallback lookup on rejected order update');
      expect(
        orderFindByIdOps[0].session === failSession,
        'Order.findById fallback must receive the exact same session object reference'
      );
    });

    console.log(`\nSummary: ${passed} passed, ${failed} failed (total ${passed + failed}).`);
    if (failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    // Restore patched models, connection helpers, module loader, and env
    if (origReadyStateDesc) {
      Object.defineProperty(mongoose.connection, 'readyState', origReadyStateDesc);
    }
    if (origDbGetter) {
      Object.defineProperty(mongoose.connection, 'db', origDbGetter);
    }
    (mongoose.connection as unknown as { getClient: unknown }).getClient = origGetClient;
    patchExport(dbConnectMod as unknown as Record<string, unknown>, 'connectToDatabase', origConnectToDatabase);
    patchExport(dbConnectMod as unknown as Record<string, unknown>, 'isDatabaseConnected', origIsDatabaseConnected);
    patchExport(dbConnectMod as unknown as Record<string, unknown>, 'isDatabaseConfigured', origIsDatabaseConfigured);
    (mongoose as unknown as { startSession: unknown }).startSession = origStartSession;
    (User as unknown as { findById: unknown }).findById = origUserFindById;
    (DeliveryPartner as unknown as { findOne: unknown }).findOne = origPartnerFindOne;
    (DeliveryPartner as unknown as { findById: unknown }).findById = origPartnerFindById;
    (DeliveryPartner as unknown as { findOneAndUpdate: unknown }).findOneAndUpdate = origPartnerFindOneAndUpdate;
    (DeliveryPartner as unknown as { findByIdAndUpdate: unknown }).findByIdAndUpdate = origPartnerFindByIdAndUpdate;
    (Order as unknown as { findById: unknown }).findById = origOrderFindById;
    (Order as unknown as { findOneAndUpdate: unknown }).findOneAndUpdate = origOrderFindOneAndUpdate;
    (DeliveryAssignment as unknown as { findById: unknown }).findById = origAssignFindById;
    (DeliveryAssignment as unknown as { findOneAndUpdate: unknown }).findOneAndUpdate = origAssignFindOneAndUpdate;
    (DeliveryLog as unknown as { create: unknown }).create = origLogCreate;
    (RiderLedgerEntry as unknown as { findOne: unknown }).findOne = origLedgerFindOne;
    (RiderLedgerEntry as unknown as { create: unknown }).create = origLedgerCreate;
    moduleRuntime._load = origModuleLoad;

    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

run().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
