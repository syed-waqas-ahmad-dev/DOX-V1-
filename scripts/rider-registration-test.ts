/**
 * @file scripts/rider-registration-test.ts
 * @description Comprehensive isolated offline test suite for F-05 Phase 2C-B
 * atomic rider registration across all three entry points:
 *   1. actions/delivery.actions.ts -> createDeliveryPartner
 *   2. app/api/admin/delivery-partners/route.ts -> POST
 *   3. app/admin/fleet/actions.ts -> createRiderBySuperAdmin
 *   4. lib/services/rider-registration.service.ts -> direct service checks
 *
 * NOTE: Runs strictly with in-memory transactional mocks and ZERO real MongoDB,
 * Atlas, or Cloudinary network calls. Offline tests verify orchestration, RBAC,
 * rollback hooks, and error mapping — they do NOT replace real replica-set tests.
 *
 * Strict TypeScript: ZERO `any`.
 */

import Module from 'node:module';
import { Writable } from 'node:stream';
import { NextRequest } from 'next/server';
import mongoose, { Types } from 'mongoose';
import bcrypt from 'bcryptjs';
import {
  DeliveryPartnerStatus,
  Department,
  RiderLedgerActorType,
  RiderLedgerBucket,
  RiderLedgerDirection,
  RiderLedgerEntryType,
  UserRole,
} from '../types';

// Isolated offline environment BEFORE importing app modules
delete process.env.MONGODB_URI;
delete process.env.MONGODB_DB_NAME;
(process.env as Record<string, string | undefined>).NODE_ENV = 'test';
process.env.ALLOW_OFFLINE_MOCK_AUTH = 'true';
process.env.CLOUDINARY_CLOUD_NAME = 'offline-test-cloud';
process.env.CLOUDINARY_API_KEY = 'offline-test-key';
process.env.CLOUDINARY_API_SECRET = 'offline-test-secret-do-not-leak';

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
let mockCloudinaryUploadCount = 0;
let mockCloudinaryDestroyedIds: string[] = [];

const moduleRuntime = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const origModuleLoad = moduleRuntime._load;
moduleRuntime._load = function patchedRegistrationTestLoad(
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
        get: () => undefined,
        getAll: () => [],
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
  if (request === 'cloudinary') {
    return {
      v2: {
        config: () => undefined,
        uploader: {
          upload_stream: (
            _opts: Record<string, unknown>,
            cb: (err: Error | null, result?: Record<string, unknown>) => void
          ) => {
            mockCloudinaryUploadCount++;
            const stream = new Writable({
              write(_chunk, _enc, done) {
                done();
              },
            });
            stream.on('finish', () => {
              cb(null, {
                secure_url: `https://res.cloudinary.com/offline-test-cloud/image/upload/v1/riders/mock_${mockCloudinaryUploadCount}.png`,
                public_id: `ox-shoes/delivery-partners/mock_${mockCloudinaryUploadCount}`,
                bytes: 68,
                format: 'png',
              });
            });
            return stream;
          },
          destroy: async (publicId: string) => {
            mockCloudinaryDestroyedIds.push(publicId);
            return { result: 'ok' };
          },
        },
      },
    };
  }
  return origModuleLoad.call(this, request, parent, isMain);
};

// Minimal valid 1x1 PNG buffer
const TINY_PNG_BYTES = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);

interface MockPartnerRecord {
  _id: Types.ObjectId;
  phone: string;
  password: string;
  walletBalance: number;
  codCollectedBalance: number;
  isDeleted: boolean;
  status: DeliveryPartnerStatus;
  createdByAdminId: string;
  [key: string]: unknown;
}

interface MockLedgerRecord {
  _id: Types.ObjectId;
  partnerId: Types.ObjectId;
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
  metadata?: { expectedBalance?: number; cutoverBatchId?: string };
  createdAt: Date;
}

interface MockUserRecord {
  _id: Types.ObjectId;
  role: UserRole;
  department: Department | null;
  permissions: string[];
  isActive: boolean;
  isDeleted: boolean;
  tokenVersion: number;
}

function makeChainQuery<T>(value: T) {
  const query = {
    select: () => query,
    sort: () => query,
    limit: () => query,
    skip: () => query,
    session: () => query,
    lean: async () => value,
    then: (onFulfilled: (v: T) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(value).then(onFulfilled, onRejected),
  };
  return query;
}

function makeMongoError(message: string, opts: { code?: number; keyPattern?: Record<string, unknown>; labels?: string[] }): Error {
  const err = new Error(message) as Error & {
    code?: number;
    keyPattern?: Record<string, unknown>;
    errorLabels?: string[];
    hasErrorLabel?: (label: string) => boolean;
  };
  if (opts.code !== undefined) err.code = opts.code;
  if (opts.keyPattern !== undefined) err.keyPattern = opts.keyPattern;
  if (opts.labels !== undefined) {
    err.errorLabels = opts.labels;
    err.hasErrorLabel = (label: string) => opts.labels!.includes(label);
  }
  return err;
}

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(condition: boolean, name: string, detail?: string): void {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  PASS [${totalTests}]: ${name}`);
  } else {
    failedTests++;
    console.error(`  FAIL [${totalTests}]: ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

function buildPostFormData(overrides: Record<string, string | Blob> = {}): FormData {
  const fd = new FormData();
  const base: Record<string, string | Blob> = {
    name: 'Test Rider',
    phone: '03001112233',
    password: 'StrongPassword1',
    cnic: '17301-0000000-1',
    bikeNumber: 'KPK-1001',
    area: 'University Town',
    city: 'Peshawar',
  };
  for (const [k, v] of Object.entries({ ...base, ...overrides })) {
    fd.append(k, v);
  }
  return fd;
}

async function runTests(): Promise<void> {
  console.log('\n========================================================================');
  console.log('F-05 PHASE 2C-B — ATOMIC RIDER REGISTRATION OFFLINE TEST SUITE');
  console.log('(Mocked in-memory transactions; NOT real MongoDB replica-set tests)');
  console.log('========================================================================\n');

  const { createDeliveryPartner } = await import('../actions/delivery.actions');
  const { POST: postDeliveryPartner } = await import('../app/api/admin/delivery-partners/route');
  const { createRiderBySuperAdmin } = await import('../app/admin/fleet/actions');
  const {
    createDeliveryPartnerWithLedger,
    normalizeRiderPhone,
    resolveRegistrationActor,
    SYSTEM_RIDER_REGISTRATION_ACTOR,
  } = await import('../lib/services/rider-registration.service');
  const { resetTransactionTopologyCache } = await import('../lib/services/wallet.service');
  const { User } = await import('../models/User');
  const { DeliveryPartner } = await import('../models/DeliveryPartner');
  const { RiderLedgerEntry } = await import('../models/RiderLedgerEntry');
  const { MockDb } = await import('../lib/db/mock-store');

  const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origDbDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'db');
  const origStartSession = mongoose.startSession;
  const origUserFindById = User.findById;
  const origPartnerFindOne = DeliveryPartner.findOne;
  const origPartnerFindById = DeliveryPartner.findById;
  const origPartnerCreate = DeliveryPartner.create;
  const origLedgerFindOne = RiderLedgerEntry.findOne;
  const origLedgerCreate = RiderLedgerEntry.create;

  const IDS = {
    superAdmin: new Types.ObjectId('64f000000000000000000001'),
    admin: new Types.ObjectId('64f000000000000000000002'),
    deliveryManager: new Types.ObjectId('64f000000000000000000003'),
    deliveryManagerNoPerm: new Types.ObjectId('64f000000000000000000004'),
    ordersManager: new Types.ObjectId('64f000000000000000000005'),
    customer: new Types.ObjectId('64f000000000000000000006'),
  };

  const mockUsers = new Map<string, MockUserRecord>([
    [
      IDS.superAdmin.toString(),
      {
        _id: IDS.superAdmin,
        role: UserRole.SUPER_ADMIN,
        department: null,
        permissions: [],
        isActive: true,
        isDeleted: false,
        tokenVersion: 0,
      },
    ],
    [
      IDS.admin.toString(),
      {
        _id: IDS.admin,
        role: UserRole.ADMIN,
        department: null,
        permissions: [],
        isActive: true,
        isDeleted: false,
        tokenVersion: 0,
      },
    ],
    [
      IDS.deliveryManager.toString(),
      {
        _id: IDS.deliveryManager,
        role: UserRole.MANAGER,
        department: Department.DELIVERY,
        permissions: ['delivery:view', 'delivery:partners'],
        isActive: true,
        isDeleted: false,
        tokenVersion: 0,
      },
    ],
    [
      IDS.deliveryManagerNoPerm.toString(),
      {
        _id: IDS.deliveryManagerNoPerm,
        role: UserRole.MANAGER,
        department: Department.DELIVERY,
        permissions: ['delivery:view'],
        isActive: true,
        isDeleted: false,
        tokenVersion: 0,
      },
    ],
    [
      IDS.ordersManager.toString(),
      {
        _id: IDS.ordersManager,
        role: UserRole.MANAGER,
        department: Department.ORDERS,
        permissions: ['delivery:partners'],
        isActive: true,
        isDeleted: false,
        tokenVersion: 0,
      },
    ],
    [
      IDS.customer.toString(),
      {
        _id: IDS.customer,
        role: UserRole.CUSTOMER,
        department: null,
        permissions: [],
        isActive: true,
        isDeleted: false,
        tokenVersion: 0,
      },
    ],
  ]);

  // Committed state & tx simulation controls
  let simulatedReadyState = 1;
  let simulatedTopology: 'REPLICA_SET' | 'STANDALONE' = 'REPLICA_SET';
  let committedPartners: MockPartnerRecord[] = [];
  let committedLedger: MockLedgerRecord[] = [];
  let activeSessionsCount = 0;
  let txStartCount = 0;
  let txCommitCount = 0;
  let txAbortCount = 0;
  let txCommitAttempts = 0;
  let failUnknownCommitTimes = 0;
  let lastSessionUsedForPartner: unknown = null;
  let lastSessionsUsedForLedger: unknown[] = [];
  let passedRawPasswordSeen: string | null = null;
  let injectWalletFailure: Error | null = null;
  let injectCodFailure: Error | null = null;
  let injectDuplicatePhoneError = false;
  let injectNegativeBalanceOnCreate = false;
  let injectPreExistingOpeningBucket: RiderLedgerBucket | null = null;
  let injectDelayBeforePartnerCreateMs = 0;

  // Per-session pending writes for faithful transactional commit/abort semantics
  interface SessionBuffer {
    partners: MockPartnerRecord[];
    ledger: MockLedgerRecord[];
    inTx: boolean;
  }
  const sessionBuffers = new WeakMap<object, SessionBuffer>();
  const getBuffer = (session: unknown): SessionBuffer | null =>
    session && typeof session === 'object' ? sessionBuffers.get(session) ?? null : null;

  const resetDbState = () => {
    simulatedReadyState = 1;
    simulatedTopology = 'REPLICA_SET';
    committedPartners = [];
    committedLedger = [];
    activeSessionsCount = 0;
    txStartCount = 0;
    txCommitCount = 0;
    txAbortCount = 0;
    txCommitAttempts = 0;
    failUnknownCommitTimes = 0;
    lastSessionUsedForPartner = null;
    lastSessionsUsedForLedger = [];
    passedRawPasswordSeen = null;
    injectWalletFailure = null;
    injectCodFailure = null;
    injectDuplicatePhoneError = false;
    injectNegativeBalanceOnCreate = false;
    injectPreExistingOpeningBucket = null;
    injectDelayBeforePartnerCreateMs = 0;
    mockCloudinaryUploadCount = 0;
    mockCloudinaryDestroyedIds = [];
    resetTransactionTopologyCache();
  };

  try {
    process.env.MONGODB_URI = 'mongodb://offline-test.invalid:27017/bajaur_test';

    Object.defineProperty(mongoose.connection, 'readyState', {
      get: () => simulatedReadyState,
      configurable: true,
    });
    Object.defineProperty(mongoose.connection, 'db', {
      get: () => ({
        admin: () => ({
          command: async () =>
            simulatedTopology === 'REPLICA_SET'
              ? { setName: 'rs0', logicalSessionTimeoutMinutes: 30, isWritablePrimary: true }
              : { isWritablePrimary: true },
        }),
      }),
      configurable: true,
    });

    mongoose.startSession = (async () => {
      activeSessionsCount++;
      const buffer: SessionBuffer = { partners: [], ledger: [], inTx: false };
      const sessionObj = {
        inTransaction: () => buffer.inTx,
        startTransaction: () => {
          txStartCount++;
          buffer.partners = [];
          buffer.ledger = [];
          buffer.inTx = true;
        },
        commitTransaction: async () => {
          txCommitAttempts++;
          if (failUnknownCommitTimes > 0) {
            failUnknownCommitTimes--;
            throw makeMongoError('Simulated unknown commit result', {
              labels: ['UnknownTransactionCommitResult'],
            });
          }
          // Enforce unique phone on commit across committedPartners + buffer
          for (const p of buffer.partners) {
            if (committedPartners.some((existing) => existing.phone === p.phone)) {
              throw makeMongoError(`E11000 duplicate key error collection: deliverypartners index: phone_1 dup key: { phone: "${p.phone}" }`, {
                code: 11000,
                keyPattern: { phone: 1 },
              });
            }
          }
          committedPartners.push(...buffer.partners);
          committedLedger.push(...buffer.ledger);
          buffer.partners = [];
          buffer.ledger = [];
          buffer.inTx = false;
          txCommitCount++;
        },
        abortTransaction: async () => {
          txAbortCount++;
          buffer.partners = [];
          buffer.ledger = [];
          buffer.inTx = false;
        },
        endSession: async () => {
          buffer.inTx = false;
        },
      };
      sessionBuffers.set(sessionObj, buffer);
      return sessionObj as unknown as mongoose.ClientSession;
    }) as unknown as typeof mongoose.startSession;

    (User as unknown as Record<string, unknown>).findById = (id: string) =>
      makeChainQuery(mockUsers.get(String(id)) ?? null);

    (DeliveryPartner as unknown as Record<string, unknown>).findOne = (
      filter: Record<string, unknown> = {}
    ) => {
      const found = committedPartners.find((p) => {
        if (filter.phone !== undefined && p.phone !== String(filter.phone)) return false;
        if (filter.isDeleted !== undefined && p.isDeleted !== Boolean(filter.isDeleted)) return false;
        return true;
      });
      return makeChainQuery(found ?? null);
    };

    (DeliveryPartner as unknown as Record<string, unknown>).findById = (id: string) => {
      const idStr = String(id);
      const query = {
        _buf: null as SessionBuffer | null,
        select: () => query,
        session: (sess: unknown) => {
          query._buf = getBuffer(sess);
          return query;
        },
        lean: async () => {
          const all = query._buf ? [...committedPartners, ...query._buf.partners] : committedPartners;
          return all.find((p) => p._id.toString() === idStr) ?? null;
        },
      };
      return query;
    };

    (DeliveryPartner as unknown as Record<string, unknown>).create = async (
      input: Record<string, unknown> | Array<Record<string, unknown>>,
      options?: { session?: unknown }
    ) => {
      if (injectDelayBeforePartnerCreateMs > 0) {
        await new Promise((r) => setTimeout(r, injectDelayBeforePartnerCreateMs));
      }
      if (injectDuplicatePhoneError) {
        throw makeMongoError(
          'E11000 duplicate key error collection: deliverypartners index: phone_1 dup key: { phone: "duplicate" }',
          { code: 11000, keyPattern: { phone: 1 } }
        );
      }
      const docs = Array.isArray(input) ? input : [input];
      const buf = getBuffer(options?.session);
      lastSessionUsedForPartner = options?.session ?? null;

      const createdList: Array<MockPartnerRecord & { toObject: () => Record<string, unknown> }> = [];
      for (const raw of docs) {
        const rawPwd = String(raw.password ?? '');
        passedRawPasswordSeen = rawPwd;
        // Simulate DeliveryPartner pre('save') bcrypt hash ONCE
        const hashedPassword = await bcrypt.hash(rawPwd, 4);
        const rec: MockPartnerRecord = {
          _id: new Types.ObjectId(),
          name: String(raw.name ?? ''),
          phone: String(raw.phone ?? ''),
          cnic: String(raw.cnic ?? ''),
          bikeNumber: String(raw.bikeNumber ?? ''),
          password: hashedPassword,
          area: String(raw.area ?? ''),
          city: String(raw.city ?? ''),
          photo: typeof raw.photo === 'string' ? raw.photo : undefined,
          role: typeof raw.role === 'string' ? raw.role : 'rider',
          status: (raw.status as DeliveryPartnerStatus) ?? DeliveryPartnerStatus.ACTIVE,
          walletBalance: injectNegativeBalanceOnCreate
            ? -250
            : typeof raw.walletBalance === 'number'
              ? raw.walletBalance
              : 0,
          codCollectedBalance:
            typeof raw.codCollectedBalance === 'number' ? raw.codCollectedBalance : 0,
          isDeleted: Boolean(raw.isDeleted ?? false),
          createdByAdminId: String(raw.createdByAdminId ?? ''),
        };

        if (buf) {
          buf.partners.push(rec);
        } else {
          committedPartners.push(rec);
        }
        createdList.push({
          ...rec,
          toObject: () => ({ ...rec }),
        });
      }
      return Array.isArray(input) ? createdList : createdList[0];
    };

    (RiderLedgerEntry as unknown as Record<string, unknown>).findOne = (
      filter: Record<string, unknown> = {}
    ) => {
      const query = {
        _buf: null as SessionBuffer | null,
        select: () => query,
        session: (sess: unknown) => {
          query._buf = getBuffer(sess);
          return query;
        },
        lean: async () => {
          if (
            injectPreExistingOpeningBucket &&
            filter.bucket === injectPreExistingOpeningBucket &&
            filter.entryType === RiderLedgerEntryType.OPENING_BALANCE
          ) {
            return {
              _id: new Types.ObjectId(),
              partnerId: new Types.ObjectId(String(filter.partnerId)),
              bucket: injectPreExistingOpeningBucket,
              entryType: RiderLedgerEntryType.OPENING_BALANCE,
              direction: RiderLedgerDirection.OPENING,
              amount: 0,
              signedDelta: 0,
              balanceBefore: 0,
              balanceAfter: 0,
              actorType: RiderLedgerActorType.SYSTEM,
              actorId: 'system:existing',
              idempotencyKey: `existing:${String(filter.partnerId)}:${injectPreExistingOpeningBucket}`,
              createdAt: new Date(),
            };
          }
          const all = query._buf ? [...committedLedger, ...query._buf.ledger] : committedLedger;
          return (
            all.find((entry) => {
              if (filter.partnerId !== undefined && entry.partnerId.toString() !== String(filter.partnerId)) {
                return false;
              }
              if (filter.bucket !== undefined && entry.bucket !== filter.bucket) return false;
              const et = filter.entryType;
              if (et && typeof et === 'object' && '$ne' in (et as Record<string, unknown>)) {
                if (entry.entryType === (et as Record<string, unknown>).$ne) return false;
              } else if (et !== undefined && entry.entryType !== et) {
                return false;
              }
              return true;
            }) ?? null
          );
        },
      };
      return query;
    };

    (RiderLedgerEntry as unknown as Record<string, unknown>).create = async (
      input: Record<string, unknown> | Array<Record<string, unknown>>,
      options?: { session?: unknown }
    ) => {
      const docs = Array.isArray(input) ? input : [input];
      const buf = getBuffer(options?.session);
      lastSessionsUsedForLedger.push(options?.session ?? null);

      const created: Array<MockLedgerRecord & { toObject: () => Record<string, unknown> }> = [];
      for (const raw of docs) {
        if (raw.bucket === RiderLedgerBucket.WALLET && injectWalletFailure) {
          throw injectWalletFailure;
        }
        if (raw.bucket === RiderLedgerBucket.COD && injectCodFailure) {
          throw injectCodFailure;
        }
        const rec: MockLedgerRecord = {
          _id: new Types.ObjectId(),
          partnerId: new Types.ObjectId(String(raw.partnerId)),
          bucket: raw.bucket as RiderLedgerBucket,
          entryType: raw.entryType as RiderLedgerEntryType,
          direction: raw.direction as RiderLedgerDirection,
          amount: Number(raw.amount),
          signedDelta: Number(raw.signedDelta),
          balanceBefore: Number(raw.balanceBefore),
          balanceAfter: Number(raw.balanceAfter),
          actorType: raw.actorType as RiderLedgerActorType,
          actorId: String(raw.actorId),
          ...(typeof raw.actorName === 'string' ? { actorName: raw.actorName } : {}),
          ...(typeof raw.note === 'string' ? { note: raw.note } : {}),
          idempotencyKey: String(raw.idempotencyKey),
          metadata: raw.metadata as { expectedBalance?: number; cutoverBatchId?: string } | undefined,
          createdAt: new Date(),
        };
        if (buf) {
          buf.ledger.push(rec);
        } else {
          committedLedger.push(rec);
        }
        created.push({
          ...rec,
          toObject: () => ({ ...rec }),
        });
      }
      return Array.isArray(input) ? created : created[0];
    };

    // ------------------------------------------------------------------
    // 1. ADMIN registration via createDeliveryPartner
    // ------------------------------------------------------------------
    resetDbState();
    mockSession = { user: { id: IDS.admin.toString(), role: UserRole.ADMIN, name: 'Ops Admin' } };
    const adminRes = await createDeliveryPartner({
      name: 'Admin Created Rider',
      phone: '+923001112201',
      cnic: '17301-0000000-1',
      bikeNumber: 'kpk-101',
      password: 'ValidPassword1',
      area: 'Hayatabad',
      city: 'Peshawar',
      adminId: 'spoofed-client-admin-id',
    });
    assert(
      adminRes.success === true &&
        committedPartners.length === 1 &&
        committedLedger.length === 2 &&
        committedPartners[0].phone === '03001112201' &&
        committedPartners[0].walletBalance === 0 &&
        committedPartners[0].codCollectedBalance === 0 &&
        committedPartners[0].createdByAdminId === IDS.admin.toString() &&
        !('password' in adminRes.data) &&
        txStartCount === 1 &&
        txCommitCount === 1 &&
        txAbortCount === 0 &&
        lastSessionUsedForPartner !== null &&
        lastSessionsUsedForLedger.length === 2 &&
        lastSessionsUsedForLedger[0] === lastSessionUsedForPartner &&
        lastSessionsUsedForLedger[1] === lastSessionUsedForPartner,
      'ADMIN createDeliveryPartner creates 1 rider + 2 zero opening entries in ONE shared session and ignores client adminId'
    );
    const walletEntry1 = committedLedger.find((e) => e.bucket === RiderLedgerBucket.WALLET);
    const codEntry1 = committedLedger.find((e) => e.bucket === RiderLedgerBucket.COD);
    const expectedBatch1 = `registration:${committedPartners[0]._id.toString()}`;
    assert(
      Boolean(walletEntry1 && codEntry1) &&
        walletEntry1?.actorType === RiderLedgerActorType.ADMIN &&
        walletEntry1?.actorId === IDS.admin.toString() &&
        walletEntry1?.amount === 0 &&
        walletEntry1?.signedDelta === 0 &&
        walletEntry1?.balanceBefore === 0 &&
        walletEntry1?.balanceAfter === 0 &&
        walletEntry1?.direction === RiderLedgerDirection.OPENING &&
        walletEntry1?.metadata?.cutoverBatchId === expectedBatch1 &&
        walletEntry1?.idempotencyKey === `opening_balance:${expectedBatch1}:wallet` &&
        codEntry1?.actorType === RiderLedgerActorType.ADMIN &&
        codEntry1?.actorId === IDS.admin.toString() &&
        codEntry1?.amount === 0 &&
        codEntry1?.signedDelta === 0 &&
        codEntry1?.metadata?.cutoverBatchId === expectedBatch1 &&
        codEntry1?.idempotencyKey === `opening_balance:${expectedBatch1}:cod`,
      'ADMIN opening entries match exact zero-value OPENING_BALANCE contract and deterministic keys'
    );

    // ------------------------------------------------------------------
    // 2. SUPER_ADMIN registration via createRiderBySuperAdmin + single hash
    // ------------------------------------------------------------------
    resetDbState();
    mockSession = { user: { id: IDS.superAdmin.toString(), role: UserRole.SUPER_ADMIN } };
    const saFleetRes = await createRiderBySuperAdmin({
      name: 'Fleet Super Rider',
      phone: '+92 300 2223302',
      password: '  RiderPass9  ',
      city: 'Bajaur',
    });
    const storedHashMatches =
      committedPartners.length === 1 &&
      (await bcrypt.compare('RiderPass9', committedPartners[0].password));
    assert(
      saFleetRes.success === true &&
        committedPartners.length === 1 &&
        committedPartners[0].phone === '03002223302' &&
        committedPartners[0].createdByAdminId === IDS.superAdmin.toString() &&
        passedRawPasswordSeen === 'RiderPass9' &&
        storedHashMatches &&
        committedLedger.length === 2 &&
        committedLedger.every(
          (e) =>
            e.actorType === RiderLedgerActorType.ADMIN &&
            e.actorId === IDS.superAdmin.toString()
        ),
      'SUPER_ADMIN createRiderBySuperAdmin normalizes phone, single-hashes plaintext password, and creates 2 ADMIN opening entries'
    );

    // ------------------------------------------------------------------
    // 3. MANAGER registration uses SYSTEM actor + preserves manager in createdByAdminId
    // ------------------------------------------------------------------
    resetDbState();
    mockSession = {
      user: {
        id: IDS.deliveryManager.toString(),
        role: UserRole.MANAGER,
        department: Department.DELIVERY,
        name: 'Delivery Lead',
      },
    };
    const mgrRes = await createDeliveryPartner({
      name: 'Manager Created Rider',
      phone: '03003334403',
      cnic: '17301-0000000-3',
      bikeNumber: 'KPK-303',
      password: 'ValidPassword3',
      area: 'Saddar',
      city: 'Peshawar',
      adminId: IDS.superAdmin.toString(), // Attempted spoof
    });
    assert(
      mgrRes.success === true &&
        committedPartners.length === 1 &&
        committedPartners[0].createdByAdminId === IDS.deliveryManager.toString() &&
        committedLedger.length === 2 &&
        committedLedger.every(
          (e) =>
            e.actorType === SYSTEM_RIDER_REGISTRATION_ACTOR.actorType &&
            e.actorId === 'system:rider-registration' &&
            e.actorName === 'Rider Registration System' &&
            typeof e.note === 'string' &&
            e.note.includes(IDS.deliveryManager.toString())
        ),
      'MANAGER registration writes SYSTEM actor opening entries and preserves real manager ID in createdByAdminId and note'
    );

    // ------------------------------------------------------------------
    // 4. POST /api/admin/delivery-partners live role attribution & photo upload
    // ------------------------------------------------------------------
    resetDbState();
    // Spoof session role as SUPER_ADMIN while live DB user is MANAGER
    mockSession = {
      user: {
        id: IDS.deliveryManager.toString(),
        role: UserRole.SUPER_ADMIN,
        name: 'Spoofed Name',
      },
    };
    const pngFile = new File([TINY_PNG_BYTES], 'rider.png', { type: 'image/png' });
    const postMgrRes = await postDeliveryPartner(
      new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
        method: 'POST',
        body: buildPostFormData({ phone: '03004445504', photo: pngFile }),
      })
    );
    const postMgrJson = (await postMgrRes.json()) as { success?: boolean; data?: Record<string, unknown> };
    assert(
      postMgrRes.status === 201 &&
        postMgrJson.success === true &&
        postMgrJson.data !== undefined &&
        !('password' in postMgrJson.data) &&
        mockCloudinaryUploadCount === 1 &&
        mockCloudinaryDestroyedIds.length === 0 &&
        committedPartners[0]?.createdByAdminId === IDS.deliveryManager.toString() &&
        committedLedger.length === 2 &&
        committedLedger.every((e) => e.actorType === RiderLedgerActorType.SYSTEM),
      'POST /api/admin/delivery-partners uses live DB MANAGER role (ignoring spoofed session role), returns 201 without password, keeps uploaded photo'
    );

    resetDbState();
    mockSession = {
      user: {
        id: IDS.admin.toString(),
        role: UserRole.ADMIN,
        name: 'Verified Ops Admin',
      },
    };
    const postAdminRes = await postDeliveryPartner(
      new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
        method: 'POST',
        body: buildPostFormData({ phone: '03004445505' }),
      })
    );
    assert(
      postAdminRes.status === 201 &&
        committedLedger.length === 2 &&
        committedLedger.every(
          (e) =>
            e.actorType === RiderLedgerActorType.ADMIN &&
            e.actorId === IDS.admin.toString() &&
            e.actorName === 'Verified Ops Admin'
        ),
      'POST /api/admin/delivery-partners records ADMIN actor with trusted displayName from session'
    );

    // ------------------------------------------------------------------
    // 5. resolveRegistrationActor rejects unauthorized roles & bad userIds
    // ------------------------------------------------------------------
    let rejectedCustomer = false;
    try {
      resolveRegistrationActor({ userId: IDS.customer.toString(), role: UserRole.CUSTOMER });
    } catch {
      rejectedCustomer = true;
    }
    let rejectedBlank = false;
    try {
      resolveRegistrationActor({ userId: '   ', role: UserRole.ADMIN });
    } catch {
      rejectedBlank = true;
    }
    assert(
      rejectedCustomer && rejectedBlank && normalizeRiderPhone('+923009998877') === '03009998877',
      'resolveRegistrationActor rejects USER/blank userId and normalizeRiderPhone normalizes +92 numbers'
    );

    // ------------------------------------------------------------------
    // 6. Unauthorized callers rejected across all 3 paths
    // ------------------------------------------------------------------
    resetDbState();
    mockSession = null;
    const unauthAction = await createDeliveryPartner({
      name: 'Unauth',
      phone: '03005556601',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-1',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    const unauthPost = await postDeliveryPartner(
      new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
        method: 'POST',
        body: buildPostFormData({ phone: '03005556602' }),
      })
    );
    mockSession = { user: { id: IDS.deliveryManagerNoPerm.toString(), role: UserRole.MANAGER } };
    const noPermAction = await createDeliveryPartner({
      name: 'NoPerm',
      phone: '03005556603',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-1',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    mockSession = { user: { id: IDS.ordersManager.toString(), role: UserRole.MANAGER } };
    const wrongDeptPost = await postDeliveryPartner(
      new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
        method: 'POST',
        body: buildPostFormData({ phone: '03005556604' }),
      })
    );
    mockSession = { user: { id: IDS.admin.toString(), role: UserRole.ADMIN } };
    const adminFleetRes = await createRiderBySuperAdmin({
      name: 'AdminNotSA',
      phone: '03005556605',
      password: 'ValidPassword1',
      city: 'Peshawar',
    });
    assert(
      !unauthAction.success &&
        unauthPost.status === 401 &&
        !noPermAction.success &&
        wrongDeptPost.status === 403 &&
        !adminFleetRes.success &&
        committedPartners.length === 0 &&
        committedLedger.length === 0,
      'Unauthorized callers (unauth, missing delivery:partners, wrong dept, non-SUPER_ADMIN fleet action) are rejected with zero writes'
    );

    // ------------------------------------------------------------------
    // 7. WALLET opening failure aborts entire transaction
    // ------------------------------------------------------------------
    resetDbState();
    injectWalletFailure = new Error('Simulated WALLET insert failure');
    mockSession = { user: { id: IDS.admin.toString(), role: UserRole.ADMIN } };
    const walletFailRes = await createDeliveryPartner({
      name: 'Wallet Fail Rider',
      phone: '03006667701',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-601',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    assert(
      !walletFailRes.success &&
        committedPartners.length === 0 &&
        committedLedger.length === 0 &&
        txAbortCount === 1 &&
        txCommitCount === 0,
      'WALLET opening entry failure aborts tx — zero rider and zero ledger rows committed'
    );

    // ------------------------------------------------------------------
    // 8. COD opening failure aborts rider AND WALLET opening entry
    // ------------------------------------------------------------------
    resetDbState();
    injectCodFailure = new Error('Simulated COD insert failure');
    mockSession = { user: { id: IDS.admin.toString(), role: UserRole.ADMIN } };
    const codFailRes = await createDeliveryPartner({
      name: 'COD Fail Rider',
      phone: '03006667702',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-602',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    assert(
      !codFailRes.success &&
        committedPartners.length === 0 &&
        committedLedger.length === 0 &&
        txAbortCount === 1 &&
        txCommitCount === 0,
      'COD opening entry failure aborts tx — rider and WALLET opening entry both rolled back'
    );

    // ------------------------------------------------------------------
    // 9. already_exists status aborts registration cleanly
    // ------------------------------------------------------------------
    resetDbState();
    injectPreExistingOpeningBucket = RiderLedgerBucket.WALLET;
    mockSession = { user: { id: IDS.admin.toString(), role: UserRole.ADMIN } };
    const alreadyExistsRes = await createDeliveryPartner({
      name: 'Already Exists Rider',
      phone: '03006667703',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-603',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    assert(
      !alreadyExistsRes.success &&
        alreadyExistsRes.error.includes('already_exists') &&
        committedPartners.length === 0 &&
        committedLedger.length === 0 &&
        txAbortCount === 1,
      'already_exists from recordOpeningBalance aborts registration transaction'
    );

    // ------------------------------------------------------------------
    // 10. skipped_negative aborts registration cleanly
    // ------------------------------------------------------------------
    resetDbState();
    injectNegativeBalanceOnCreate = true;
    mockSession = { user: { id: IDS.admin.toString(), role: UserRole.ADMIN } };
    const negBalRes = await createDeliveryPartner({
      name: 'Negative Bal Rider',
      phone: '03006667704',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-604',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    assert(
      !negBalRes.success &&
        negBalRes.error.includes('skipped_negative') &&
        committedPartners.length === 0 &&
        committedLedger.length === 0 &&
        txAbortCount === 1,
      'skipped_negative from recordOpeningBalance aborts registration transaction'
    );

    // ------------------------------------------------------------------
    // 11 & 12. Duplicate active AND soft-deleted phones rejected on all 3 paths
    // ------------------------------------------------------------------
    resetDbState();
    const activeId = new Types.ObjectId();
    const softDeletedId = new Types.ObjectId();
    committedPartners.push(
      {
        _id: activeId,
        phone: '03007778801',
        password: 'hash',
        walletBalance: 0,
        codCollectedBalance: 0,
        isDeleted: false,
        status: DeliveryPartnerStatus.ACTIVE,
        createdByAdminId: IDS.admin.toString(),
      },
      {
        _id: softDeletedId,
        phone: '03007778802',
        password: 'hash',
        walletBalance: 0,
        codCollectedBalance: 0,
        isDeleted: true,
        status: DeliveryPartnerStatus.INACTIVE,
        createdByAdminId: IDS.admin.toString(),
      }
    );
    mockSession = { user: { id: IDS.superAdmin.toString(), role: UserRole.SUPER_ADMIN } };
    const dupActiveAction = await createDeliveryPartner({
      name: 'Dup Active',
      phone: '+923007778801',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-701',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    const dupDeletedAction = await createDeliveryPartner({
      name: 'Dup Deleted',
      phone: '+923007778802',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-702',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    const dupDeletedPost = await postDeliveryPartner(
      new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
        method: 'POST',
        body: buildPostFormData({
          phone: '03007778802',
          photo: new File([TINY_PNG_BYTES], 'dup.png', { type: 'image/png' }),
        }),
      })
    );
    const dupDeletedFleet = await createRiderBySuperAdmin({
      name: 'Dup Deleted Fleet',
      phone: '+923007778802',
      password: 'ValidPassword1',
      city: 'Peshawar',
    });
    assert(
      !dupActiveAction.success &&
        !dupDeletedAction.success &&
        dupDeletedPost.status === 409 &&
        mockCloudinaryUploadCount === 0 &&
        !dupDeletedFleet.success &&
        committedPartners.length === 2 &&
        committedPartners[1].isDeleted === true &&
        committedLedger.length === 0,
      'Duplicate active and soft-deleted phones rejected across all 3 paths (409 on POST before Cloudinary upload, soft-deleted rider untouched)'
    );

    // ------------------------------------------------------------------
    // 13. Concurrent duplicate registration allows at most 1 success
    // ------------------------------------------------------------------
    resetDbState();
    injectDelayBeforePartnerCreateMs = 20;
    mockSession = { user: { id: IDS.admin.toString(), role: UserRole.ADMIN } };
    const [raceA, raceB] = await Promise.all([
      createDeliveryPartner({
        name: 'Race A',
        phone: '03008889901',
        cnic: '17301-0000000-1',
        bikeNumber: 'KPK-801',
        password: 'ValidPassword1',
        area: 'City',
        city: 'Peshawar',
      }),
      createDeliveryPartner({
        name: 'Race B',
        phone: '03008889901',
        cnic: '17301-0000000-2',
        bikeNumber: 'KPK-802',
        password: 'ValidPassword1',
        area: 'City',
        city: 'Peshawar',
      }),
    ]);
    const raceSuccessCount = [raceA.success, raceB.success].filter(Boolean).length;
    assert(
      raceSuccessCount === 1 &&
        committedPartners.length === 1 &&
        committedLedger.length === 2,
      'Concurrent duplicate registrations allow exactly 1 success with 2 ledger entries and clean rejection for loser'
    );

    // ------------------------------------------------------------------
    // 14. E11000 phone duplicate mapped cleanly across all 3 paths
    // ------------------------------------------------------------------
    resetDbState();
    injectDuplicatePhoneError = true;
    mockSession = { user: { id: IDS.superAdmin.toString(), role: UserRole.SUPER_ADMIN } };
    const e11000Action = await createDeliveryPartner({
      name: 'E11000 Action',
      phone: '03008889902',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-803',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    const e11000Post = await postDeliveryPartner(
      new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
        method: 'POST',
        body: buildPostFormData({
          phone: '03008889903',
          photo: new File([TINY_PNG_BYTES], 'e11000.png', { type: 'image/png' }),
        }),
      })
    );
    const e11000Fleet = await createRiderBySuperAdmin({
      name: 'E11000 Fleet',
      phone: '03008889904',
      password: 'ValidPassword1',
      city: 'Peshawar',
    });
    assert(
      !e11000Action.success &&
        e11000Action.error.toLowerCase().includes('already exists') &&
        e11000Post.status === 409 &&
        mockCloudinaryDestroyedIds.length === 1 &&
        !e11000Fleet.success &&
        e11000Fleet.error?.toLowerCase().includes('already registered') === true,
      'E11000 duplicate phone conflict mapped cleanly across all 3 paths (409 + orphan cleanup on POST)'
    );

    // ------------------------------------------------------------------
    // 15. Standalone topology fails closed on all 3 paths + orphan cleanup on POST
    // ------------------------------------------------------------------
    resetDbState();
    simulatedTopology = 'STANDALONE';
    mockSession = { user: { id: IDS.superAdmin.toString(), role: UserRole.SUPER_ADMIN } };
    const saAction = await createDeliveryPartner({
      name: 'Standalone Action',
      phone: '03009990001',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-901',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    const saPost = await postDeliveryPartner(
      new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
        method: 'POST',
        body: buildPostFormData({
          phone: '03009990002',
          photo: new File([TINY_PNG_BYTES], 'sa.png', { type: 'image/png' }),
        }),
      })
    );
    const saFleet = await createRiderBySuperAdmin({
      name: 'Standalone Fleet',
      phone: '03009990003',
      password: 'ValidPassword1',
      city: 'Peshawar',
    });
    assert(
      !saAction.success &&
        saAction.error.toLowerCase().includes('transaction service unavailable') &&
        saPost.status === 503 &&
        mockCloudinaryDestroyedIds.length === 1 &&
        !saFleet.success &&
        saFleet.error?.toLowerCase().includes('transaction service unavailable') === true &&
        committedPartners.length === 0 &&
        committedLedger.length === 0,
      'Standalone topology fails closed across all 3 paths (503 + orphan Cloudinary cleanup on POST, zero writes)'
    );

    // ------------------------------------------------------------------
    // 16. Disconnected DB fails closed (no MockDb in production; fleet always fails closed)
    // ------------------------------------------------------------------
    resetDbState();
    simulatedReadyState = 0;
    delete process.env.MONGODB_URI;
    const prevNodeEnv = process.env.NODE_ENV;
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    mockSession = { user: { id: IDS.superAdmin.toString(), role: UserRole.SUPER_ADMIN } };
    const prodDisconnAction = await createDeliveryPartner({
      name: 'Disconn Prod',
      phone: '03009990010',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-910',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    const prodDisconnPost = await postDeliveryPartner(
      new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
        method: 'POST',
        body: buildPostFormData({ phone: '03009990011' }),
      })
    );
    const disconnFleet = await createRiderBySuperAdmin({
      name: 'Disconn Fleet',
      phone: '03009990012',
      password: 'ValidPassword1',
      city: 'Peshawar',
    });
    let disconnDirectFailed = false;
    try {
      await createDeliveryPartnerWithLedger({
        partnerData: {
          name: 'Direct Disconn',
          phone: '03009990013',
          cnic: '17301-0000000-1',
          bikeNumber: 'KPK-913',
          password: 'ValidPassword1',
          area: 'City',
          city: 'Peshawar',
        },
        actorContext: { userId: IDS.superAdmin.toString(), role: UserRole.SUPER_ADMIN },
      });
    } catch {
      disconnDirectFailed = true;
    }
    (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
    assert(
      !prodDisconnAction.success &&
        (prodDisconnPost.status === 403 || prodDisconnPost.status === 503) &&
        !disconnFleet.success &&
        disconnDirectFailed,
      'Disconnected DB fails closed in production and on direct service / fleet action'
    );

    // ------------------------------------------------------------------
    // 17. Offline MockDb mode explicitly states no ledger entries created & ignores input.adminId
    // ------------------------------------------------------------------
    resetDbState();
    simulatedReadyState = 0;
    delete process.env.MONGODB_URI;
    MockDb.addUser({
      _id: IDS.admin.toString(),
      name: 'Offline Mock Admin',
      email: 'mock-admin@oxshoes.pk',
      role: UserRole.ADMIN,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: false,
      isEmailVerified: true,
      tokenVersion: 0,
    });
    mockSession = { user: { id: IDS.admin.toString(), role: UserRole.ADMIN } };
    const mockRes = await createDeliveryPartner({
      name: 'Offline Mock Rider',
      phone: '03009990020',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-920',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
      adminId: 'spoofed-mock-admin',
    });
    const storedMock = MockDb.getDeliveryPartnerByPhone('03009990020');
    assert(
      mockRes.success === true &&
        (mockRes.message ?? '').toLowerCase().includes('no ledger entries') &&
        storedMock?.createdByAdminId === IDS.admin.toString() &&
        committedLedger.length === 0,
      'Non-production offline MockDb mode explicitly declares no ledger entries created and ignores client adminId'
    );
    process.env.MONGODB_URI = 'mongodb://offline-test.invalid:27017/bajaur_test';

    // ------------------------------------------------------------------
    // 18. TransientTransactionError inside recordOpeningBalance aborts WITHOUT auto-retry
    // ------------------------------------------------------------------
    resetDbState();
    injectWalletFailure = makeMongoError('Simulated transient write conflict', {
      labels: ['TransientTransactionError'],
    });
    mockSession = { user: { id: IDS.admin.toString(), role: UserRole.ADMIN } };
    const transientRes = await createDeliveryPartner({
      name: 'Transient Fail Rider',
      phone: '03009990030',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-930',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    assert(
      !transientRes.success &&
        txStartCount === 1 &&
        txAbortCount === 1 &&
        txCommitCount === 0 &&
        committedPartners.length === 0 &&
        committedLedger.length === 0,
      'TransientTransactionError swallowed by recordOpeningBalance aborts cleanly in 1 attempt (no false success, no silent retry)'
    );

    // ------------------------------------------------------------------
    // 19. UnknownTransactionCommitResult on outer commit retries commit on same session
    // ------------------------------------------------------------------
    resetDbState();
    failUnknownCommitTimes = 1;
    mockSession = { user: { id: IDS.admin.toString(), role: UserRole.ADMIN } };
    const unknownCommitRes = await createDeliveryPartner({
      name: 'Commit Retry Rider',
      phone: '03009990040',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-940',
      password: 'ValidPassword1',
      area: 'City',
      city: 'Peshawar',
    });
    assert(
      unknownCommitRes.success === true &&
        activeSessionsCount === 1 &&
        txStartCount === 1 &&
        txCommitAttempts === 2 &&
        txCommitCount === 1 &&
        committedPartners.length === 1 &&
        committedLedger.length === 2,
      'UnknownTransactionCommitResult on outer commit retries commit on the same session and succeeds'
    );

    // ------------------------------------------------------------------
    // 20. POST Cloudinary orphan cleanup when opening balance fails
    // ------------------------------------------------------------------
    resetDbState();
    injectCodFailure = new Error('Simulated COD failure on POST');
    mockSession = { user: { id: IDS.admin.toString(), role: UserRole.ADMIN } };
    const postCodFailRes = await postDeliveryPartner(
      new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
        method: 'POST',
        body: buildPostFormData({
          phone: '03009990050',
          photo: new File([TINY_PNG_BYTES], 'orphan.png', { type: 'image/png' }),
        }),
      })
    );
    assert(
      postCodFailRes.status === 400 &&
        mockCloudinaryUploadCount === 1 &&
        mockCloudinaryDestroyedIds.length === 1 &&
        committedPartners.length === 0 &&
        committedLedger.length === 0 &&
        txAbortCount === 1,
      'POST cleans up orphaned Cloudinary upload when registration transaction aborts on COD opening failure'
    );
  } finally {
    delete process.env.MONGODB_URI;
    if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
    if (origDbDesc) Object.defineProperty(mongoose.connection, 'db', origDbDesc);
    mongoose.startSession = origStartSession;
    (User as unknown as Record<string, unknown>).findById = origUserFindById;
    (DeliveryPartner as unknown as Record<string, unknown>).findOne = origPartnerFindOne;
    (DeliveryPartner as unknown as Record<string, unknown>).findById = origPartnerFindById;
    (DeliveryPartner as unknown as Record<string, unknown>).create = origPartnerCreate;
    (RiderLedgerEntry as unknown as Record<string, unknown>).findOne = origLedgerFindOne;
    (RiderLedgerEntry as unknown as Record<string, unknown>).create = origLedgerCreate;
    moduleRuntime._load = origModuleLoad;
  }

  console.log('\n========================================================================');
  console.log(`RIDER REGISTRATION TEST RESULTS: TOTAL=${totalTests} | PASSED=${passedTests} | FAILED=${failedTests}`);
  console.log('========================================================================\n');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Fatal rider registration test error:', err);
  process.exit(1);
});
