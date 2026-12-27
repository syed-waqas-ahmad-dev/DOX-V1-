/**
 * @file scripts/delivery-manager-financial-isolation-test.ts
 * @description Strictly OFFLINE D-01 security regression test suite verifying complete
 * DELIVERY MANAGER financial data isolation across Server Actions, API routes, MockDb,
 * Mongoose projections, and Live Fleet Map UI without connecting to MongoDB or Atlas.
 * Strict TypeScript: ZERO `any`.
 */

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { NextRequest } from 'next/server';

delete process.env.MONGODB_URI;
delete process.env.MONGODB_DB_NAME;
(process.env as Record<string, string | undefined>).NODE_ENV = 'test';
process.env.ALLOW_OFFLINE_MOCK_AUTH = 'true';

let mockSession: {
  user?: {
    id?: string;
    name?: string;
    email?: string;
    role?: string;
    revoked?: boolean;
  };
} | null = null;

let mockDbConfigured = true;
let mockDbConnected = true;
let allowMockDb = true;

const moduleRuntime = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalModuleLoad = moduleRuntime._load;
moduleRuntime._load = function patchedIsolationLoad(
  request: string,
  parent: unknown,
  isMain: boolean
): unknown {
  if (request === 'server-only') {
    return {};
  }
  if (request === 'next-auth' || request === 'next-auth/next') {
    const actual = originalModuleLoad.call(this, request, parent, isMain) as Record<string, unknown>;
    return {
      ...actual,
      getServerSession: async () => mockSession,
    };
  }
  if (request === '@/lib/db/connect' || request.endsWith('/lib/db/connect')) {
    return {
      connectToDatabase: async () => (mockDbConnected ? {} : null),
      isDatabaseConnected: () => mockDbConnected,
      isDatabaseConfigured: () => mockDbConfigured,
      canUseMockDatabase: () => allowMockDb,
      isApprovedMockEnvironment: () => allowMockDb,
    };
  }
  if (request === 'next/headers') {
    const actual = originalModuleLoad.call(this, request, parent, isMain) as Record<string, unknown>;
    return {
      ...actual,
      headers: async () => new Map([['x-forwarded-for', '127.0.0.1']]),
      cookies: async () => ({
        get: () => undefined,
        getAll: () => [],
      }),
    };
  }
  return originalModuleLoad.call(this, request, parent, isMain);
};

import type { Types as TypesNS } from 'mongoose';
import type {
  DeliveryAssignmentStatus as DeliveryAssignmentStatusType,
  DeliveryPartnerStatus as DeliveryPartnerStatusType,
  Department as DepartmentType,
  UserRole as UserRoleType,
} from '../types';

const mongoose = require('mongoose') as typeof import('mongoose');
const { Types } = mongoose;
const {
  createDeliveryPartner,
  getActiveRidersForCity,
  getAllDeliveryPartners,
  getDeliveryDashboardMetrics,
  getDeliveryPartnerById,
  updateDeliveryPartner,
} = require('../actions/delivery.actions') as typeof import('../actions/delivery.actions');
const {
  adjustRiderWalletAction,
  getRiderLedgerStatementAction,
  getRidersForLedgerAction,
  reconcileRiderLedgerAction,
  reverseRiderLedgerEntryAction,
  settleRiderCodAction,
} = require('../actions/rider-ledger.actions') as typeof import('../actions/rider-ledger.actions');
const {
  POST: postDeliveryPartnerRoute,
  PATCH: patchDeliveryPartnerRoute,
} = require('../app/api/admin/delivery-partners/route') as typeof import('../app/api/admin/delivery-partners/route');
const { DeliveryPartner } = require('../models/DeliveryPartner') as typeof import('../models/DeliveryPartner');
const { DeliveryAssignment } = require('../models/DeliveryAssignment') as typeof import('../models/DeliveryAssignment');
const { DeliveryLog } = require('../models/DeliveryLog') as typeof import('../models/DeliveryLog');
const { RiderLedgerEntry } = require('../models/RiderLedgerEntry') as typeof import('../models/RiderLedgerEntry');
const { User } = require('../models/User') as typeof import('../models/User');
const { MockDb } = require('../lib/db/mock-store') as typeof import('../lib/db/mock-store');
const { resetTransactionTopologyCache } = require('../lib/services/wallet.service') as typeof import('../lib/services/wallet.service');
const {
  DeliveryAssignmentStatus,
  DeliveryPartnerStatus,
  Department,
  UserRole,
} = require('../types') as typeof import('../types');

type ObjectId = TypesNS.ObjectId;
type DeliveryPartnerStatus = DeliveryPartnerStatusType;
type DeliveryAssignmentStatus = DeliveryAssignmentStatusType;
type Department = DepartmentType;
type UserRole = UserRoleType;

interface MockUserRecord {
  _id: ObjectId;
  name: string;
  email: string;
  role: UserRole;
  department: Department | null;
  permissions: string[];
  isDeleted: boolean;
  isActive: boolean;
}

interface MockPartnerRecord {
  _id: ObjectId;
  name: string;
  phone: string;
  cnic: string;
  bikeNumber: string;
  password: string;
  area: string;
  city: string;
  status: DeliveryPartnerStatus;
  role: string;
  currentLoad: number;
  walletBalance: number;
  codCollectedBalance: number;
  totalDeliveries: number;
  rating: number;
  photo: string;
  currentLat: number;
  currentLng: number;
  lastLocationUpdate: Date;
  isDeleted: boolean;
  tokenVersion: number;
  createdByAdminId: string;
  createdAt: Date;
  updatedAt: Date;
}

interface MockAssignmentRecord {
  _id: ObjectId;
  orderId: ObjectId;
  status: DeliveryAssignmentStatus;
}

function makeChainableQuery<T>(value: T, onSelect?: (fields: string) => void) {
  const query = {
    select(fields: string) {
      if (onSelect) onSelect(fields);
      return query;
    },
    sort() {
      return query;
    },
    limit() {
      return query;
    },
    skip() {
      return query;
    },
    session() {
      return query;
    },
    lean: async () => value,
    then<TResult1 = T, TResult2 = never>(
      onfulfilled?: ((val: T) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
    ): Promise<TResult1 | TResult2> {
      return Promise.resolve(value).then(onfulfilled, onrejected);
    },
  };
  return query;
}

function assertManagerIsolatedPartner(obj: Record<string, unknown>, context: string): void {
  assert.equal('walletBalance' in obj, false, `${context}: walletBalance must not exist`);
  assert.equal(
    'codCollectedBalance' in obj,
    false,
    `${context}: codCollectedBalance must not exist`
  );
  assert.equal('tokenVersion' in obj, false, `${context}: tokenVersion must not exist`);
  assert.equal('password' in obj, false, `${context}: password must not exist`);
  assert.equal(typeof obj.name, 'string', `${context}: operational name must exist`);
  assert.equal(typeof obj.phone, 'string', `${context}: operational phone must exist`);
  assert.equal(typeof obj.bikeNumber, 'string', `${context}: operational bikeNumber must exist`);
  assert.equal(typeof obj.city, 'string', `${context}: operational city must exist`);
}

function assertElevatedAdminPartner(
  obj: Record<string, unknown>,
  expectedWallet: number,
  expectedCod: number,
  context: string
): void {
  assert.equal('walletBalance' in obj, true, `${context}: walletBalance must exist for admin`);
  assert.equal(
    'codCollectedBalance' in obj,
    true,
    `${context}: codCollectedBalance must exist for admin`
  );
  assert.equal(obj.walletBalance, expectedWallet, `${context}: expected walletBalance`);
  assert.equal(obj.codCollectedBalance, expectedCod, `${context}: expected codCollectedBalance`);
  assert.equal('tokenVersion' in obj, false, `${context}: tokenVersion must not leak`);
  assert.equal('password' in obj, false, `${context}: password must not leak`);
}

async function runTests(): Promise<void> {
  let passed = 0;
  let total = 0;

  async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
    total++;
    try {
      await fn();
      passed++;
      console.log(`  ✓ [${total}] ${name}`);
    } catch (err) {
      console.error(`  ✗ [${total}] ${name}`);
      throw err;
    }
  }

  const ids = {
    superAdmin: new Types.ObjectId(),
    admin: new Types.ObjectId(),
    deliveryManager: new Types.ObjectId(),
    legacySettleManager: new Types.ObjectId(),
    ordersManager: new Types.ObjectId(),
    unassignedManager: new Types.ObjectId(),
    permissionlessManager: new Types.ObjectId(),
    inactiveManager: new Types.ObjectId(),
    deletedManager: new Types.ObjectId(),
    riderUser: new Types.ObjectId(),
    customerUser: new Types.ObjectId(),
    partner1: new Types.ObjectId(),
    partner2: new Types.ObjectId(),
  };

  const userDb = new Map<string, MockUserRecord>([
    [
      ids.superAdmin.toString(),
      {
        _id: ids.superAdmin,
        name: 'Super Admin',
        email: 'super@ox.test',
        role: UserRole.SUPER_ADMIN,
        department: null,
        permissions: [],
        isDeleted: false,
        isActive: true,
      },
    ],
    [
      ids.admin.toString(),
      {
        _id: ids.admin,
        name: 'Admin User',
        email: 'admin@ox.test',
        role: UserRole.ADMIN,
        department: null,
        permissions: [],
        isDeleted: false,
        isActive: true,
      },
    ],
    [
      ids.deliveryManager.toString(),
      {
        _id: ids.deliveryManager,
        name: 'Delivery Manager',
        email: 'mgr-del@ox.test',
        role: UserRole.MANAGER,
        department: Department.DELIVERY,
        permissions: ['delivery:view', 'delivery:partners', 'delivery:dispatch'],
        isDeleted: false,
        isActive: true,
      },
    ],
    [
      ids.legacySettleManager.toString(),
      {
        _id: ids.legacySettleManager,
        name: 'Legacy Settle Manager',
        email: 'mgr-legacy@ox.test',
        role: UserRole.MANAGER,
        department: Department.DELIVERY,
        permissions: ['delivery:view', 'delivery:partners', 'delivery:dispatch', 'delivery:settle'],
        isDeleted: false,
        isActive: true,
      },
    ],
    [
      ids.ordersManager.toString(),
      {
        _id: ids.ordersManager,
        name: 'Orders Manager',
        email: 'mgr-ord@ox.test',
        role: UserRole.MANAGER,
        department: Department.ORDERS,
        permissions: ['orders:read', 'delivery:view'],
        isDeleted: false,
        isActive: true,
      },
    ],
    [
      ids.unassignedManager.toString(),
      {
        _id: ids.unassignedManager,
        name: 'Unassigned Manager',
        email: 'mgr-none@ox.test',
        role: UserRole.MANAGER,
        department: null,
        permissions: ['delivery:view', 'delivery:partners', 'delivery:dispatch'],
        isDeleted: false,
        isActive: true,
      },
    ],
    [
      ids.permissionlessManager.toString(),
      {
        _id: ids.permissionlessManager,
        name: 'Permissionless Delivery Manager',
        email: 'mgr-noperm@ox.test',
        role: UserRole.MANAGER,
        department: Department.DELIVERY,
        permissions: [],
        isDeleted: false,
        isActive: true,
      },
    ],
    [
      ids.inactiveManager.toString(),
      {
        _id: ids.inactiveManager,
        name: 'Inactive Manager',
        email: 'mgr-inact@ox.test',
        role: UserRole.MANAGER,
        department: Department.DELIVERY,
        permissions: ['delivery:view', 'delivery:partners'],
        isDeleted: false,
        isActive: false,
      },
    ],
    [
      ids.deletedManager.toString(),
      {
        _id: ids.deletedManager,
        name: 'Deleted Manager',
        email: 'mgr-deluser@ox.test',
        role: UserRole.MANAGER,
        department: Department.DELIVERY,
        permissions: ['delivery:view', 'delivery:partners'],
        isDeleted: true,
        isActive: true,
      },
    ],
    [
      ids.riderUser.toString(),
      {
        _id: ids.riderUser,
        name: 'Rider User',
        email: 'rider@ox.test',
        role: UserRole.RIDER,
        department: Department.DELIVERY,
        permissions: ['delivery:view'],
        isDeleted: false,
        isActive: true,
      },
    ],
    [
      ids.customerUser.toString(),
      {
        _id: ids.customerUser,
        name: 'Customer User',
        email: 'cust@ox.test',
        role: UserRole.CUSTOMER,
        department: null,
        permissions: [],
        isDeleted: false,
        isActive: true,
      },
    ],
  ]);

  let partnerDb: MockPartnerRecord[] = [];
  let assignmentDb: MockAssignmentRecord[] = [];
  let recordedFindCalls: Array<{ filter: unknown; projection: unknown; selectStr: string | null }> = [];
  let recordedCountCalls: unknown[] = [];

  function resetMongoState(): void {
    const now = new Date('2026-12-20T10:00:00.000Z');
    partnerDb = [
      {
        _id: ids.partner1,
        name: 'Imran Khan Afridi',
        phone: '03001112233',
        cnic: '17301-1112233-1',
        bikeNumber: 'PES-101',
        password: '$2b$10$secretBcryptHashShouldNeverLeak',
        area: 'Saddar',
        city: 'Peshawar',
        status: DeliveryPartnerStatus.ACTIVE,
        role: 'rider',
        currentLoad: 2,
        walletBalance: 14500,
        codCollectedBalance: 38250,
        totalDeliveries: 42,
        rating: 4.9,
        photo: 'https://res.cloudinary.com/demo/image/upload/v1/rider1.jpg',
        currentLat: 34.0151,
        currentLng: 71.5249,
        lastLocationUpdate: now,
        isDeleted: false,
        tokenVersion: 4,
        createdByAdminId: ids.superAdmin.toString(),
        createdAt: now,
        updatedAt: now,
      },
      {
        _id: ids.partner2,
        name: 'Bilal Ahmad',
        phone: '03004445566',
        cnic: '17301-4445566-3',
        bikeNumber: 'PES-202',
        password: '$2b$10$anotherSecretHashNeverLeak',
        area: 'Hayatabad',
        city: 'Peshawar',
        status: DeliveryPartnerStatus.ACTIVE,
        role: 'rider',
        currentLoad: 1,
        walletBalance: 9800,
        codCollectedBalance: 19000,
        totalDeliveries: 19,
        rating: 4.8,
        photo: 'https://res.cloudinary.com/demo/image/upload/v1/rider2.jpg',
        currentLat: 33.998,
        currentLng: 71.445,
        lastLocationUpdate: now,
        isDeleted: false,
        tokenVersion: 2,
        createdByAdminId: ids.admin.toString(),
        createdAt: now,
        updatedAt: now,
      },
    ];
    assignmentDb = [
      {
        _id: new Types.ObjectId(),
        orderId: new Types.ObjectId(),
        status: DeliveryAssignmentStatus.OUT_FOR_DELIVERY,
      },
      {
        _id: new Types.ObjectId(),
        orderId: new Types.ObjectId(),
        status: DeliveryAssignmentStatus.DELIVERED,
      },
      {
        _id: new Types.ObjectId(),
        orderId: new Types.ObjectId(),
        status: DeliveryAssignmentStatus.FAILED,
      },
    ];
    recordedFindCalls = [];
    recordedCountCalls = [];
  }

  // Save originals to restore cleanly at exit
  const origUserFindById = User.findById;
  const origDpFind = DeliveryPartner.find;
  const origDpFindOne = DeliveryPartner.findOne;
  const origDpFindById = DeliveryPartner.findById;
  const origDpCountDocuments = DeliveryPartner.countDocuments;
  const origDpCreate = DeliveryPartner.create;
  const origDaFind = DeliveryAssignment.find;
  const origDlCreate = DeliveryLog.create;
  const origLedgerInsertMany = RiderLedgerEntry.insertMany;
  const origLedgerAggregate = RiderLedgerEntry.aggregate;
  const origStartSession = mongoose.startSession;
  const origAdminDbDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'db');
  const origClientDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'client');
  const origReadyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');

  interface MockLedgerRecord {
    _id: ObjectId;
    partnerId: ObjectId;
    bucket: string;
    entryType: string;
    direction: string;
    amount: number;
    signedDelta: number;
    balanceBefore: number;
    balanceAfter: number;
    actorType: string;
    actorId: string;
    idempotencyKey: string;
    createdAt: Date;
  }
  let ledgerDb: MockLedgerRecord[] = [];
  const origLedgerFind = RiderLedgerEntry.find;
  const origLedgerFindOne = RiderLedgerEntry.findOne;
  const origLedgerCreate = RiderLedgerEntry.create;

  const origReset = resetMongoState;
  const resetAllMongoState = () => {
    origReset();
    const now = new Date('2026-12-20T10:00:00.000Z');
    ledgerDb = [
      {
        _id: new Types.ObjectId(),
        partnerId: ids.partner1,
        bucket: 'wallet',
        entryType: 'opening_balance',
        direction: 'credit',
        amount: 0,
        signedDelta: 0,
        balanceBefore: 0,
        balanceAfter: 0,
        actorType: 'system',
        actorId: 'system:rider-registration',
        idempotencyKey: `opening_balance:registration:${ids.partner1.toString()}:wallet`,
        createdAt: now,
      },
      {
        _id: new Types.ObjectId(),
        partnerId: ids.partner1,
        bucket: 'wallet',
        entryType: 'delivery_commission',
        direction: 'credit',
        amount: 14500,
        signedDelta: 14500,
        balanceBefore: 0,
        balanceAfter: 14500,
        actorType: 'rider',
        actorId: ids.partner1.toString(),
        idempotencyKey: `commission:seed:${ids.partner1.toString()}`,
        createdAt: now,
      },
      {
        _id: new Types.ObjectId(),
        partnerId: ids.partner1,
        bucket: 'cod',
        entryType: 'opening_balance',
        direction: 'increase',
        amount: 0,
        signedDelta: 0,
        balanceBefore: 0,
        balanceAfter: 0,
        actorType: 'system',
        actorId: 'system:rider-registration',
        idempotencyKey: `opening_balance:registration:${ids.partner1.toString()}:cod`,
        createdAt: now,
      },
      {
        _id: new Types.ObjectId(),
        partnerId: ids.partner1,
        bucket: 'cod',
        entryType: 'cod_collected',
        direction: 'increase',
        amount: 38250,
        signedDelta: 38250,
        balanceBefore: 0,
        balanceAfter: 38250,
        actorType: 'rider',
        actorId: ids.partner1.toString(),
        idempotencyKey: `cod:seed:${ids.partner1.toString()}`,
        createdAt: now,
      },
    ];
  };

  function makeMockMongoosePartner(record: MockPartnerRecord) {
    return {
      ...record,
      save: async function saveMockPartner() {
        const idx = partnerDb.findIndex((p) => p._id.toString() === record._id.toString());
        if (idx !== -1) {
          partnerDb[idx] = { ...record, updatedAt: new Date() };
        }
        return this;
      },
      toObject: function toObjectMockPartner() {
        return { ...record };
      },
    };
  }

  // Install offline Mongoose mocks (zero network/DB connections)
  Object.defineProperty(mongoose.connection, 'readyState', {
    configurable: true,
    get: () => (mockDbConnected ? 1 : 0),
  });
  Object.defineProperty(mongoose.connection, 'db', {
    configurable: true,
    get: () => ({
      admin: () => ({
        command: async () => ({
          setName: 'atlas-mock-rs',
          logicalSessionTimeoutMinutes: 30,
          isWritablePrimary: true,
        }),
      }),
    }),
  });
  Object.defineProperty(mongoose.connection, 'client', {
    configurable: true,
    get: () => ({
      topology: {
        description: {
          type: 'ReplicaSetWithPrimary',
          logicalSessionTimeoutMinutes: 30,
        },
      },
    }),
  });
  resetTransactionTopologyCache();

  (mongoose as unknown as { startSession: unknown }).startSession = async () => {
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
      withTransaction: async (fn: () => Promise<unknown>) => fn(),
      endSession: async () => {
        active = false;
      },
    };
  };

  (User as unknown as { findById: unknown }).findById = (id: string) =>
    makeChainableQuery(userDb.get(String(id)) ?? null);

  (DeliveryPartner as unknown as { find: unknown }).find = (
    filter: Record<string, unknown> = {},
    projection?: Record<string, unknown>
  ) => {
    const callEntry: { filter: unknown; projection: unknown; selectStr: string | null } = {
      filter,
      projection: projection ?? null,
      selectStr: null,
    };
    recordedFindCalls.push(callEntry);

    const matched = partnerDb.filter((p) => {
      if (filter.isDeleted !== undefined && p.isDeleted !== filter.isDeleted) return false;
      if (filter.city !== undefined && p.city !== filter.city) return false;
      if (filter.status !== undefined && p.status !== filter.status) return false;
      return true;
    });

    // Return RAW records with sensitive fields even if .select() is called,
    // so tests prove both `.select()` projection AND post-query DTO sanitization!
    const rawCopies = matched.map((p) => ({ ...p }));
    return makeChainableQuery(rawCopies, (fields) => {
      callEntry.selectStr = fields;
    });
  };

  (DeliveryPartner as unknown as { findOne: unknown }).findOne = (
    filter: Record<string, unknown> = {}
  ) => {
    const found = partnerDb.find((p) => {
      if (filter._id && p._id.toString() !== String(filter._id)) return false;
      if (filter._id && typeof filter._id === 'object' && '$ne' in (filter._id as object)) {
        const neId = (filter._id as { $ne: ObjectId }).$ne;
        if (p._id.toString() === neId.toString()) return false;
      }
      if (filter.phone && p.phone !== filter.phone) return false;
      if (filter.isDeleted !== undefined && p.isDeleted !== filter.isDeleted) return false;
      return true;
    });
    const callEntry: { filter: unknown; projection: unknown; selectStr: string | null } = {
      filter,
      projection: null,
      selectStr: null,
    };
    recordedFindCalls.push(callEntry);
    return makeChainableQuery(found ? { ...found } : null, (fields) => {
      callEntry.selectStr = fields;
    });
  };

  (DeliveryPartner as unknown as { findById: unknown }).findById = (id: string) => {
    const found = partnerDb.find((p) => p._id.toString() === String(id));
    const docVal = found ? makeMockMongoosePartner(found) : null;
    const leanVal = found ? { ...found } : null;
    const q = {
      select() {
        return q;
      },
      session() {
        return q;
      },
      lean: async () => leanVal,
      then<TResult1 = typeof docVal, TResult2 = never>(
        onfulfilled?: ((val: typeof docVal) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null
      ): Promise<TResult1 | TResult2> {
        return Promise.resolve(docVal).then(onfulfilled, onrejected);
      },
    };
    return q;
  };

  (DeliveryPartner as unknown as { countDocuments: unknown }).countDocuments = async (
    filter: Record<string, unknown> = {}
  ) => {
    recordedCountCalls.push(filter);
    return partnerDb.filter((p) => {
      if (filter.isDeleted !== undefined && p.isDeleted !== filter.isDeleted) return false;
      if (filter.status !== undefined && p.status !== filter.status) return false;
      return true;
    }).length;
  };

  (DeliveryPartner as unknown as { create: unknown }).create = async (
    docs: Array<Partial<MockPartnerRecord>>
  ) => {
    const input = docs[0] ?? {};
    const now = new Date();
    const created: MockPartnerRecord = {
      _id: new Types.ObjectId(),
      name: input.name || 'New Rider',
      phone: input.phone || '03009998877',
      cnic: input.cnic || '17301-9998877-1',
      bikeNumber: input.bikeNumber || 'KPK-999',
      password: '$2b$10$hashedMockPasswordSecret',
      area: input.area || 'City Center',
      city: input.city || 'Peshawar',
      status: DeliveryPartnerStatus.ACTIVE,
      role: 'rider',
      currentLoad: 0,
      walletBalance: 0,
      codCollectedBalance: 0,
      totalDeliveries: 0,
      rating: 5.0,
      photo: input.photo || 'https://res.cloudinary.com/demo/image/upload/v1/default.jpg',
      currentLat: input.currentLat ?? 34.0151,
      currentLng: input.currentLng ?? 71.5249,
      lastLocationUpdate: input.lastLocationUpdate ?? now,
      isDeleted: false,
      tokenVersion: 0,
      createdByAdminId: input.createdByAdminId || 'system',
      createdAt: now,
      updatedAt: now,
    };
    partnerDb.unshift(created);
    return [makeMockMongoosePartner(created)];
  };

  (DeliveryAssignment as unknown as { find: unknown }).find = () =>
    makeChainableQuery(assignmentDb.map((a) => ({ ...a })));

  (DeliveryLog as unknown as { create: unknown }).create = async () => [];
  (RiderLedgerEntry as unknown as { findOne: unknown }).findOne = (
    filter: Record<string, unknown> = {}
  ) => {
    const found = ledgerDb.find((e) => {
      if (filter.partnerId && e.partnerId.toString() !== String(filter.partnerId)) return false;
      if (filter.bucket && e.bucket !== filter.bucket) return false;
      if (filter.entryType && e.entryType !== filter.entryType) return false;
      if (filter.idempotencyKey && e.idempotencyKey !== filter.idempotencyKey) return false;
      return true;
    });
    return makeChainableQuery(found ? { ...found } : null);
  };
  (RiderLedgerEntry as unknown as { find: unknown }).find = (
    filter: Record<string, unknown> = {}
  ) => {
    const matched = ledgerDb.filter((e) => {
      if (filter.partnerId && e.partnerId.toString() !== String(filter.partnerId)) return false;
      if (filter.bucket && e.bucket !== filter.bucket) return false;
      return true;
    });
    return makeChainableQuery(matched.map((e) => ({ ...e })));
  };
  (RiderLedgerEntry as unknown as { create: unknown }).create = async (
    docs: Array<Partial<MockLedgerRecord>>
  ) => {
    const createdList = docs.map((d) => {
      const rec: MockLedgerRecord = {
        _id: new Types.ObjectId(),
        partnerId: (d.partnerId as ObjectId) ?? ids.partner1,
        bucket: String(d.bucket ?? 'wallet'),
        entryType: String(d.entryType ?? 'opening_balance'),
        direction: String(d.direction ?? 'credit'),
        amount: typeof d.amount === 'number' ? d.amount : 0,
        signedDelta: typeof d.signedDelta === 'number' ? d.signedDelta : 0,
        balanceBefore: typeof d.balanceBefore === 'number' ? d.balanceBefore : 0,
        balanceAfter: typeof d.balanceAfter === 'number' ? d.balanceAfter : 0,
        actorType: String(d.actorType ?? 'system'),
        actorId: String(d.actorId ?? 'system'),
        idempotencyKey: String(d.idempotencyKey ?? new Types.ObjectId().toString()),
        createdAt: new Date(),
      };
      ledgerDb.push(rec);
      return {
        ...rec,
        toObject: () => ({ ...rec }),
      };
    });
    return createdList;
  };
  (RiderLedgerEntry as unknown as { insertMany: unknown }).insertMany = async (docs: unknown[]) => docs;
  (RiderLedgerEntry as unknown as { aggregate: unknown }).aggregate = async () => [];

  try {
    console.log('\n=======================================================================');
    console.log('🔒  OX SHOES D-01 — MANAGER FINANCIAL DATA ISOLATION REGRESSION SUITE');
    console.log('=======================================================================\n');

    resetAllMongoState();

    await test('1. ADMIN receives intended operational + financial response (no password/tokenVersion)', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;
      mockSession = { user: { id: ids.admin.toString(), role: UserRole.ADMIN, name: 'Admin' } };

      const listRes = await getAllDeliveryPartners();
      assert.equal(listRes.success, true);
      assert.equal(listRes.data?.length, 2);
      assertElevatedAdminPartner(
        listRes.data![0] as unknown as Record<string, unknown>,
        14500,
        38250,
        'ADMIN getAllDeliveryPartners'
      );

      const byIdRes = await getDeliveryPartnerById(ids.partner1.toString());
      assert.equal(byIdRes.success, true);
      assertElevatedAdminPartner(
        byIdRes.data as unknown as Record<string, unknown>,
        14500,
        38250,
        'ADMIN getDeliveryPartnerById'
      );

      const metricsRes = await getDeliveryDashboardMetrics();
      assert.equal(metricsRes.success, true);
      assert.equal(metricsRes.data?.totalPartners, 2);
      assert.equal(metricsRes.data?.totalCodInTransit, 57250);
    });

    await test('2. SUPER_ADMIN receives intended operational + financial response (no password/tokenVersion)', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;
      mockSession = {
        user: { id: ids.superAdmin.toString(), role: UserRole.SUPER_ADMIN, name: 'Super' },
      };

      const listRes = await getAllDeliveryPartners();
      assert.equal(listRes.success, true);
      assertElevatedAdminPartner(
        listRes.data![1] as unknown as Record<string, unknown>,
        9800,
        19000,
        'SUPER_ADMIN getAllDeliveryPartners'
      );

      const metricsRes = await getDeliveryDashboardMetrics();
      assert.equal(metricsRes.success, true);
      assert.equal(metricsRes.data?.totalCodInTransit, 57250);
    });

    await test('3. DELIVERY MANAGER receives operational data ONLY and zero financial/auth fields', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;
      recordedFindCalls = [];
      mockSession = {
        user: { id: ids.deliveryManager.toString(), role: UserRole.MANAGER, name: 'Deliv Mgr' },
      };

      const listRes = await getAllDeliveryPartners();
      assert.equal(listRes.success, true);
      assert.equal(listRes.data?.length, 2);
      for (const partner of listRes.data!) {
        assertManagerIsolatedPartner(
          partner as unknown as Record<string, unknown>,
          'MANAGER getAllDeliveryPartners (Mongo)'
        );
      }

      // Prove Mongoose .select projection excluded financial & auth fields too
      assert.ok(recordedFindCalls.length >= 1);
      const sel = recordedFindCalls[0].selectStr ?? '';
      assert.ok(sel.includes('-walletBalance'));
      assert.ok(sel.includes('-codCollectedBalance'));
      assert.ok(sel.includes('-tokenVersion'));
      assert.ok(sel.includes('-password'));
    });

    await test('4. MANAGER with legacy delivery:settle + spoofed SUPER_ADMIN JWT still receives NO financial fields', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;
      mockSession = {
        user: {
          id: ids.legacySettleManager.toString(),
          role: UserRole.SUPER_ADMIN, // spoofed JWT claim must be overridden by live DB role
          name: 'Legacy Mgr',
        },
      };

      const listRes = await getAllDeliveryPartners();
      assert.equal(listRes.success, true);
      for (const partner of listRes.data!) {
        assertManagerIsolatedPartner(
          partner as unknown as Record<string, unknown>,
          'Legacy delivery:settle MANAGER getAllDeliveryPartners'
        );
      }

      const metricsRes = await getDeliveryDashboardMetrics();
      assert.equal(metricsRes.success, true);
      assert.equal('totalCodInTransit' in (metricsRes.data as object), false);
    });

    await test('5. MANAGER dashboard response omits totalCodInTransit while preserving operational counts', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;
      mockSession = {
        user: { id: ids.deliveryManager.toString(), role: UserRole.MANAGER },
      };

      const metricsRes = await getDeliveryDashboardMetrics();
      assert.equal(metricsRes.success, true);
      const data = metricsRes.data as Record<string, unknown>;
      assert.equal('totalCodInTransit' in data, false, 'totalCodInTransit key must be absent');
      assert.equal(data.totalPartners, 2);
      assert.equal(data.activePartners, 2);
      assert.equal(data.totalAssignments, 3);
      assert.equal(data.deliveredCount, 1);
      assert.equal(data.outForDeliveryCount, 1);
      assert.equal(data.failedCount, 1);
    });

    await test('6. MANAGER getDeliveryDashboardMetrics does NOT query codCollectedBalance in MongoDB', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;
      recordedFindCalls = [];
      recordedCountCalls = [];
      mockSession = {
        user: { id: ids.deliveryManager.toString(), role: UserRole.MANAGER },
      };

      const mgrMetrics = await getDeliveryDashboardMetrics();
      assert.equal(mgrMetrics.success, true);
      assert.equal(
        recordedFindCalls.length,
        0,
        'MANAGER getDeliveryDashboardMetrics must never execute DeliveryPartner.find(...codCollectedBalance)'
      );
      assert.equal(recordedCountCalls.length, 2, 'Operational countDocuments still run');

      // Contrast with ADMIN which still queries codCollectedBalance for totalCodInTransit
      recordedFindCalls = [];
      mockSession = { user: { id: ids.admin.toString(), role: UserRole.ADMIN } };
      const adminMetrics = await getDeliveryDashboardMetrics();
      assert.equal(adminMetrics.success, true);
      assert.equal(adminMetrics.data?.totalCodInTransit, 57250);
      assert.equal(recordedFindCalls.length, 1);
    });

    await test('7. MANAGER (even with delivery:settle) cannot access elevated Rider Ledger actions', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;
      for (const mgrId of [ids.deliveryManager, ids.legacySettleManager]) {
        mockSession = { user: { id: mgrId.toString(), role: UserRole.MANAGER } };
        const [r1, r2, r3, r4, r5, r6] = await Promise.all([
          getRidersForLedgerAction({ filter: 'all' }),
          getRiderLedgerStatementAction({ partnerId: ids.partner1.toString() }),
          settleRiderCodAction({
            partnerId: ids.partner1.toString(),
            amountReceived: 500,
            idempotencyKey: 'd01-test-settle',
            note: 'Unauthorized manager settle attempt',
          }),
          adjustRiderWalletAction({
            partnerId: ids.partner1.toString(),
            amount: 100,
            direction: 'CREDIT' as never,
            idempotencyKey: 'd01-test-adj',
            note: 'Unauthorized manager adjust attempt',
          }),
          reverseRiderLedgerEntryAction({
            expectedPartnerId: ids.partner1.toString(),
            originalEntryId: new Types.ObjectId().toString(),
            idempotencyKey: 'd01-test-rev',
            note: 'Unauthorized manager reverse attempt',
          }),
          reconcileRiderLedgerAction(ids.partner1.toString()),
        ]);

        for (const res of [r1, r2, r3, r4, r5, r6]) {
          assert.equal(res.success, false);
        }
      }
    });

    await test('8. RIDER is denied across all delivery admin/dispatch/API endpoints', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;
      mockSession = { user: { id: ids.riderUser.toString(), role: UserRole.RIDER } };

      const [a1, a2, a3, a4, a5, a6] = await Promise.all([
        getAllDeliveryPartners(),
        getDeliveryPartnerById(ids.partner1.toString()),
        getActiveRidersForCity('Peshawar'),
        getDeliveryDashboardMetrics(),
        createDeliveryPartner({
          name: 'Spoof',
          phone: '03001239988',
          password: 'Password123',
          cnic: '17301-1234567-1',
          bikeNumber: 'PES-888',
          area: 'Saddar',
          city: 'Peshawar',
        }),
        updateDeliveryPartner({ id: ids.partner1.toString(), name: 'Blocked' }),
      ]);
      for (const res of [a1, a2, a3, a4, a5, a6]) {
        assert.equal(res.success, false);
      }

      const postFd = new FormData();
      postFd.set('name', 'Test');
      const postRes = await postDeliveryPartnerRoute(
        new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
          method: 'POST',
          body: postFd,
        })
      );
      assert.equal(postRes.status, 403);
    });

    await test('9. CUSTOMER is denied across all delivery admin/dispatch/API endpoints', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;
      mockSession = { user: { id: ids.customerUser.toString(), role: UserRole.CUSTOMER } };

      const [a1, a2, a3, a4] = await Promise.all([
        getAllDeliveryPartners(),
        getDeliveryPartnerById(ids.partner1.toString()),
        getActiveRidersForCity('Peshawar'),
        getDeliveryDashboardMetrics(),
      ]);
      for (const res of [a1, a2, a3, a4]) {
        assert.equal(res.success, false);
      }

      const patchFd = new FormData();
      patchFd.set('id', ids.partner1.toString());
      const patchRes = await patchDeliveryPartnerRoute(
        new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
          method: 'PATCH',
          body: patchFd,
        })
      );
      assert.equal(patchRes.status, 403);
    });

    await test('10. GUEST / unauthenticated caller is denied across all actions and API routes', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;
      mockSession = null;

      const [a1, a2, a3, a4, a5, a6] = await Promise.all([
        getAllDeliveryPartners(),
        getDeliveryPartnerById(ids.partner1.toString()),
        getActiveRidersForCity('Peshawar'),
        getDeliveryDashboardMetrics(),
        createDeliveryPartner({
          name: 'Anon',
          phone: '03001239988',
          password: 'Password123',
          cnic: '17301-1234567-1',
          bikeNumber: 'PES-888',
          area: 'Saddar',
          city: 'Peshawar',
        }),
        updateDeliveryPartner({ id: ids.partner1.toString(), name: 'Anon' }),
      ]);
      for (const res of [a1, a2, a3, a4, a5, a6]) {
        assert.equal(res.success, false);
      }

      const fd = new FormData();
      const postRes = await postDeliveryPartnerRoute(
        new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
          method: 'POST',
          body: fd,
        })
      );
      const patchRes = await patchDeliveryPartnerRoute(
        new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
          method: 'PATCH',
          body: fd,
        })
      );
      assert.equal(postRes.status, 401);
      assert.equal(patchRes.status, 401);
    });

    await test('11. Inactive, soft-deleted, revoked, wrong-department, unassigned, and permissionless Managers are denied', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;

      const deniedSessions = [
        { user: { id: ids.inactiveManager.toString(), role: UserRole.MANAGER } },
        { user: { id: ids.deletedManager.toString(), role: UserRole.MANAGER } },
        { user: { id: ids.deliveryManager.toString(), role: UserRole.MANAGER, revoked: true } },
        { user: { id: ids.ordersManager.toString(), role: UserRole.MANAGER } },
        { user: { id: ids.unassignedManager.toString(), role: UserRole.MANAGER } },
        { user: { id: ids.permissionlessManager.toString(), role: UserRole.MANAGER } },
      ];

      for (const sess of deniedSessions) {
        mockSession = sess;
        const [pRes, mRes] = await Promise.all([
          getAllDeliveryPartners(),
          getDeliveryDashboardMetrics(),
        ]);
        assert.equal(pRes.success, false);
        assert.equal(mRes.success, false);
      }
    });

    await test('12. getDeliveryPartnerById() does not leak financial fields to MANAGER and preserves null on missing ID', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;
      mockSession = { user: { id: ids.deliveryManager.toString(), role: UserRole.MANAGER } };

      const foundRes = await getDeliveryPartnerById(ids.partner1.toString());
      assert.equal(foundRes.success, true);
      assert.ok(foundRes.data);
      assertManagerIsolatedPartner(
        foundRes.data as unknown as Record<string, unknown>,
        'MANAGER getDeliveryPartnerById (Mongo)'
      );

      const missingRes = await getDeliveryPartnerById(new Types.ObjectId().toString());
      assert.equal(missingRes.success, true);
      assert.equal(missingRes.data, null);
    });

    await test('13. getActiveRidersForCity() preserves Haversine distanceKm sorting without financial leakage', async () => {
      mockDbConfigured = true;
      mockDbConnected = true;
      mockSession = { user: { id: ids.deliveryManager.toString(), role: UserRole.MANAGER } };

      const ridersRes = await getActiveRidersForCity('Peshawar', {
        lat: 34.0151,
        lng: 71.5249,
        source: 'manual_pin',
      });
      assert.equal(ridersRes.success, true);
      assert.equal(ridersRes.data?.length, 2);
      assert.equal(typeof ridersRes.data![0].distanceKm, 'number');
      assert.ok((ridersRes.data![0].distanceKm ?? 99) <= (ridersRes.data![1].distanceKm ?? 0));

      for (const rider of ridersRes.data!) {
        assertManagerIsolatedPartner(
          rider as unknown as Record<string, unknown>,
          'MANAGER getActiveRidersForCity (Mongo)'
        );
      }
    });

    await test('14. MANAGER createDeliveryPartner() and updateDeliveryPartner() responses omit financial/auth fields', async () => {
      resetAllMongoState();
      mockDbConfigured = true;
      mockDbConnected = true;
      mockSession = { user: { id: ids.deliveryManager.toString(), role: UserRole.MANAGER } };

      const createRes = await createDeliveryPartner({
        name: 'Created By Manager',
        phone: '03007776655',
        password: 'ValidPassword9',
        cnic: '17301-7776655-1',
        bikeNumber: 'PES-777',
        area: 'University Road',
        city: 'Peshawar',
      });
      assert.equal(createRes.success, true);
      assertManagerIsolatedPartner(
        createRes.data as unknown as Record<string, unknown>,
        'MANAGER createDeliveryPartner (Mongo)'
      );

      const createdId = (createRes.data as unknown as { _id: string })._id;
      const updateRes = await updateDeliveryPartner({
        id: createdId,
        area: 'Board Bazar',
        password: 'NewPassword9',
      });
      assert.equal(updateRes.success, true);
      assertManagerIsolatedPartner(
        updateRes.data as unknown as Record<string, unknown>,
        'MANAGER updateDeliveryPartner (Mongo)'
      );
    });

    await test('15. POST and PATCH /api/admin/delivery-partners omit financial/auth fields for MANAGER and retain them for ADMIN', async () => {
      resetAllMongoState();
      mockDbConfigured = true;
      mockDbConnected = true;

      // MANAGER POST + PATCH (MongoDB branch)
      mockSession = { user: { id: ids.deliveryManager.toString(), role: UserRole.MANAGER } };
      const postFd = new FormData();
      postFd.set('name', 'API Manager Rider');
      postFd.set('phone', '03008889900');
      postFd.set('password', 'ApiPassword1');
      postFd.set('cnic', '17301-8889900-1');
      postFd.set('bikeNumber', 'PES-889');
      postFd.set('area', 'Saddar');
      postFd.set('city', 'Peshawar');

      const postMgrRes = await postDeliveryPartnerRoute(
        new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
          method: 'POST',
          body: postFd,
        })
      );
      assert.equal(postMgrRes.status, 201);
      const postMgrJson = (await postMgrRes.json()) as {
        success: boolean;
        data: Record<string, unknown>;
      };
      assert.equal(postMgrJson.success, true);
      assertManagerIsolatedPartner(postMgrJson.data, 'MANAGER POST /api/admin/delivery-partners (Mongo)');

      const patchFd = new FormData();
      patchFd.set('id', String(postMgrJson.data._id));
      patchFd.set('area', 'Updated Saddar');
      const patchMgrRes = await patchDeliveryPartnerRoute(
        new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
          method: 'PATCH',
          body: patchFd,
        })
      );
      assert.equal(patchMgrRes.status, 200);
      const patchMgrJson = (await patchMgrRes.json()) as {
        success: boolean;
        data: Record<string, unknown>;
      };
      assert.equal(patchMgrJson.success, true);
      assertManagerIsolatedPartner(patchMgrJson.data, 'MANAGER PATCH /api/admin/delivery-partners (Mongo)');

      // ADMIN PATCH receives financial balances (no password/tokenVersion)
      mockSession = { user: { id: ids.admin.toString(), role: UserRole.ADMIN } };
      const adminPatchFd = new FormData();
      adminPatchFd.set('id', ids.partner1.toString());
      adminPatchFd.set('area', 'Admin Verified Area');
      const patchAdminRes = await patchDeliveryPartnerRoute(
        new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
          method: 'PATCH',
          body: adminPatchFd,
        })
      );
      assert.equal(patchAdminRes.status, 200);
      const patchAdminJson = (await patchAdminRes.json()) as {
        success: boolean;
        data: Record<string, unknown>;
      };
      assert.equal(patchAdminJson.success, true);
      assertElevatedAdminPartner(
        patchAdminJson.data,
        14500,
        38250,
        'ADMIN PATCH /api/admin/delivery-partners (Mongo)'
      );
    });

    await test('16. MongoDB and MockDb sanitization parity across all endpoints and metrics', async () => {
      // Seed MockDb user and partner for offline MockDb branch
      const origGetUserById = MockDb.getUserById;
      mockDbConfigured = false;
      mockDbConnected = false;
      allowMockDb = true;

      const mockMgrId = 'mock-deliv-mgr-1';
      const mockAdminId = 'mock-admin-1';
      (MockDb as unknown as { getUserById: (id: string) => unknown }).getUserById = (id: string) => {
        if (id === mockMgrId) {
          return {
            _id: mockMgrId,
            role: UserRole.MANAGER,
            department: Department.DELIVERY,
            permissions: ['delivery:view', 'delivery:partners', 'delivery:dispatch', 'delivery:settle'],
            isDeleted: false,
            isActive: true,
          };
        }
        if (id === mockAdminId) {
          return {
            _id: mockAdminId,
            role: UserRole.ADMIN,
            department: null,
            permissions: [],
            isDeleted: false,
            isActive: true,
          };
        }
        return origGetUserById.call(MockDb, id);
      };

      try {
        const seededPartner = MockDb.createDeliveryPartner({
          name: 'MockDb Parity Rider',
          phone: '03005551122',
          cnic: '17301-5551122-1',
          bikeNumber: 'PES-555',
          password: 'MockSecretPassword1',
          area: 'Saddar',
          city: 'Peshawar',
          walletBalance: 7500,
          codCollectedBalance: 21000,
          tokenVersion: 3,
        });

        mockSession = { user: { id: mockMgrId, role: UserRole.MANAGER } };

        const [mList, mById, mCity, mMetrics, mUpd] = await Promise.all([
          getAllDeliveryPartners(),
          getDeliveryPartnerById(seededPartner._id.toString()),
          getActiveRidersForCity('Peshawar'),
          getDeliveryDashboardMetrics(),
          updateDeliveryPartner({
            id: seededPartner._id.toString(),
            area: 'Mock Updated Area',
            password: 'NewMockPassword2',
          }),
        ]);

        assert.equal(mList.success, true);
        for (const p of mList.data!) {
          assertManagerIsolatedPartner(p as unknown as Record<string, unknown>, 'MockDb getAllDeliveryPartners');
        }
        assert.equal(mById.success, true);
        assertManagerIsolatedPartner(
          mById.data as unknown as Record<string, unknown>,
          'MockDb getDeliveryPartnerById'
        );
        assert.equal(mCity.success, true);
        for (const r of mCity.data!) {
          assertManagerIsolatedPartner(r as unknown as Record<string, unknown>, 'MockDb getActiveRidersForCity');
        }
        assert.equal(mMetrics.success, true);
        assert.equal('totalCodInTransit' in (mMetrics.data as object), false);
        assert.equal(mUpd.success, true);
        assertManagerIsolatedPartner(
          mUpd.data as unknown as Record<string, unknown>,
          'MockDb updateDeliveryPartner'
        );

        // MockDb POST & PATCH API
        const mockPostFd = new FormData();
        mockPostFd.set('name', 'Mock API Rider');
        mockPostFd.set('phone', '03006667788');
        mockPostFd.set('password', 'MockApiPass1');
        mockPostFd.set('cnic', '17301-6667788-1');
        mockPostFd.set('bikeNumber', 'PES-666');
        mockPostFd.set('area', 'Cantt');
        mockPostFd.set('city', 'Peshawar');
        const mockPostRes = await postDeliveryPartnerRoute(
          new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
            method: 'POST',
            body: mockPostFd,
          })
        );
        assert.equal(mockPostRes.status, 201);
        const mockPostJson = (await mockPostRes.json()) as { data: Record<string, unknown> };
        assertManagerIsolatedPartner(mockPostJson.data, 'MockDb POST /api/admin/delivery-partners');

        const mockPatchFd = new FormData();
        mockPatchFd.set('id', String(mockPostJson.data._id));
        mockPatchFd.set('area', 'Mock Cantt Updated');
        const mockPatchRes = await patchDeliveryPartnerRoute(
          new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
            method: 'PATCH',
            body: mockPatchFd,
          })
        );
        assert.equal(mockPatchRes.status, 200);
        const mockPatchJson = (await mockPatchRes.json()) as { data: Record<string, unknown> };
        assertManagerIsolatedPartner(mockPatchJson.data, 'MockDb PATCH /api/admin/delivery-partners');

        // ADMIN in MockDb receives financial fields and no password/tokenVersion
        mockSession = { user: { id: mockAdminId, role: UserRole.ADMIN } };
        const adminMockById = await getDeliveryPartnerById(seededPartner._id.toString());
        assert.equal(adminMockById.success, true);
        assertElevatedAdminPartner(
          adminMockById.data as unknown as Record<string, unknown>,
          7500,
          21000,
          'MockDb ADMIN getDeliveryPartnerById'
        );
      } finally {
        (MockDb as unknown as { getUserById: unknown }).getUserById = origGetUserById;
      }
    });

    await test('17. Live Fleet Map popup removes COD in Hand and financial imports while preserving map UX', () => {
      const mapSrc = fs.readFileSync(
        path.join(process.cwd(), 'components/maps/DeliveryPartnersMapInner.tsx'),
        'utf8'
      );
      assert.equal(mapSrc.includes('COD in Hand'), false, 'COD in Hand label must be removed');
      assert.equal(
        mapSrc.includes('codCollectedBalance'),
        false,
        'codCollectedBalance must not be referenced in map popup'
      );
      assert.equal(mapSrc.includes('walletBalance'), false, 'walletBalance must not be referenced');
      assert.equal(mapSrc.includes('formatPKR'), false, 'Unused formatPKR import must be removed');
      assert.equal(mapSrc.includes('Wallet'), false, 'Unused Wallet import must be removed');

      // Preserved map functionality
      assert.equal(mapSrc.includes('partner.name'), true);
      assert.equal(mapSrc.includes('partner.bikeNumber'), true);
      assert.equal(mapSrc.includes('partner.city'), true);
      assert.equal(mapSrc.includes('partner.totalDeliveries'), true);
      assert.equal(mapSrc.includes('onSelectPartner'), true);
      assert.equal(mapSrc.includes('Call Rider'), true);
    });

    await test('18. Existing ADMIN and SUPER_ADMIN Rider Ledger workflow remains unaffected', async () => {
      resetAllMongoState();
      mockDbConfigured = true;
      mockDbConnected = true;

      for (const roleInfo of [
        { id: ids.admin.toString(), role: UserRole.ADMIN },
        { id: ids.superAdmin.toString(), role: UserRole.SUPER_ADMIN },
      ]) {
        mockSession = { user: { id: roleInfo.id, role: roleInfo.role } };
        const roster = await getRidersForLedgerAction({ filter: 'all' });
        assert.equal(roster.success, true);
        assert.equal(roster.data?.riders.length, 2);
        assert.equal(roster.data?.riders[0].walletBalance, 14500);
        assert.equal(roster.data?.riders[0].codCollectedBalance, 38250);
        assert.equal(roster.data?.totalOutstandingCod, 57250);

        const stmt = await getRiderLedgerStatementAction({ partnerId: ids.partner1.toString() });
        assert.equal(stmt.success, true);
        assert.equal(stmt.data?.length, 4);

        const recon = await reconcileRiderLedgerAction(ids.partner1.toString());
        assert.equal(recon.success, true);
        assert.equal(recon.data?.wallet.status, 'PASS');
        assert.equal(recon.data?.wallet.balanced, true);
        assert.equal(recon.data?.cod.status, 'PASS');
        assert.equal(recon.data?.cod.balanced, true);
      }
    });

    console.log(`\n=======================================================================`);
    console.log(`✅ D-01 OFFLINE SECURITY SUITE COMPLETE: ${passed}/${total} TESTS PASSED`);
    console.log(`=======================================================================\n`);
  } finally {
    // Restore patched Mongoose and module state cleanly
    (User as unknown as { findById: unknown }).findById = origUserFindById;
    (DeliveryPartner as unknown as { find: unknown }).find = origDpFind;
    (DeliveryPartner as unknown as { findOne: unknown }).findOne = origDpFindOne;
    (DeliveryPartner as unknown as { findById: unknown }).findById = origDpFindById;
    (DeliveryPartner as unknown as { countDocuments: unknown }).countDocuments = origDpCountDocuments;
    (DeliveryPartner as unknown as { create: unknown }).create = origDpCreate;
    (DeliveryAssignment as unknown as { find: unknown }).find = origDaFind;
    (DeliveryLog as unknown as { create: unknown }).create = origDlCreate;
    (RiderLedgerEntry as unknown as { find: unknown }).find = origLedgerFind;
    (RiderLedgerEntry as unknown as { findOne: unknown }).findOne = origLedgerFindOne;
    (RiderLedgerEntry as unknown as { create: unknown }).create = origLedgerCreate;
    (RiderLedgerEntry as unknown as { insertMany: unknown }).insertMany = origLedgerInsertMany;
    (RiderLedgerEntry as unknown as { aggregate: unknown }).aggregate = origLedgerAggregate;
    (mongoose as unknown as { startSession: unknown }).startSession = origStartSession;

    if (origReadyStateDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyStateDesc);
    if (origAdminDbDesc) Object.defineProperty(mongoose.connection, 'db', origAdminDbDesc);
    if (origClientDesc) Object.defineProperty(mongoose.connection, 'client', origClientDesc);

    moduleRuntime._load = originalModuleLoad;
  }
}

runTests().catch((err) => {
  console.error('❌ D-01 offline security regression test failed:', err);
  process.exit(1);
});
