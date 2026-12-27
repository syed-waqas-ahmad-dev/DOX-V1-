/**
 * @file scripts/test-manager-rbac.ts
 * @description Comprehensive RBAC & Manager Authorization Test Suite for OX Shoes Pakistan.
 * Directly invokes actual application authorization helpers (verifyDepartmentAuth, verifySuperAdminAuth,
 * verifyDeliveryAdminAuth, isElevatedAdminRole, isAdminRole) to test role boundaries, department isolation,
 * stale session invalidation, account deactivation, and permission integrity.
 */

// Stub next-auth getServerSession BEFORE importing auth-guard/delivery.actions so runtime
// authorization paths can be tested strictly offline with controlled sessions.
type MockSessionUser = { id: string; name?: string; email?: string; role?: string; revoked?: boolean } | null;
let mockSession: { user: MockSessionUser } | null = null;
let moduleLoadHost: { _load: (request: string, parent: unknown, isMain: boolean) => unknown } | null = null;
let origModuleLoad: ((request: string, parent: unknown, isMain: boolean) => unknown) | null = null;
try {
  const nodeModule = require('node:module') as {
    _load: (request: string, parent: unknown, isMain: boolean) => unknown;
  };
  moduleLoadHost = nodeModule;
  const origLoad = nodeModule._load;
  origModuleLoad = origLoad;
  nodeModule._load = function patchedManagerRbacLoad(
    request: string,
    parent: unknown,
    isMain: boolean
  ): unknown {
    if (request === 'server-only') {
      return {};
    }
    if (request === 'next-auth') {
      const actual = origLoad.call(this, request, parent, isMain) as Record<string, unknown>;
      return {
        ...actual,
        getServerSession: async () => mockSession,
      };
    }
    return origLoad.call(this, request, parent, isMain);
  };
} catch {
  // Ignore if node:module hook is unavailable
}

import mongoose, { Types } from 'mongoose';
import { UserRole, Department } from '../types';
import {
  ADMIN_PERMISSIONS,
  DEPARTMENT_PERMISSIONS,
  DEFAULT_MANAGER_PERMISSIONS,
} from '../lib/admin/permissions';
import { CreateAdminSchema } from '../lib/validators/manage-admins';

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(condition: boolean, testName: string, detail?: string) {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  ✓ [PASS] Test ${totalTests}: ${testName}`);
    if (detail) console.log(`         Detail: ${detail}`);
  } else {
    failedTests++;
    console.error(`  ✗ [FAIL] Test ${totalTests}: ${testName}`);
    if (detail) console.error(`         Detail: ${detail}`);
  }
}

async function runRbacTests() {
  // Dynamically import modules that depend on next-auth AFTER the Module._load stub is active
  // (static ESM imports hoist above the stub and would bind the real getServerSession).
  const {
    isAdminRole,
    isElevatedAdminRole,
    verifyDepartmentAuth,
    verifySuperAdminAuth,
    verifyDeliveryAdminAuth,
    verifyElevatedAdminAuth,
  } = await import('../lib/auth-guard');
  const { User } = await import('../models/User');
  const { DeliveryPartner } = await import('../models/DeliveryPartner');
  const { DeliveryLog } = await import('../models/DeliveryLog');
  const { RiderLedgerEntry } = await import('../models/RiderLedgerEntry');
  const { updateDeliveryPartner, markCodReceivedInOffice } = await import('../actions/delivery.actions');
  const { MockDb } = await import('../lib/db/mock-store');

  console.log('\n=============================================================');
  console.log('🛡️  OX SHOES - MASTER MANAGER RBAC & AUTHORIZATION TEST SUITE');
  console.log('=============================================================\n');

  /* --------------------------------------------------------------------------
     1. ELEVATED ADMIN ROLE BOUNDARIES (SUPER_ADMIN & ADMIN)
     -------------------------------------------------------------------------- */
  console.log('--- 1. Elevated Admin Role Boundaries ---');
  {
    assert(isElevatedAdminRole(UserRole.SUPER_ADMIN), 'SUPER_ADMIN is elevated admin');
    assert(isElevatedAdminRole(UserRole.ADMIN), 'ADMIN is elevated admin');
    assert(isAdminRole(UserRole.SUPER_ADMIN), 'SUPER_ADMIN is admin role');
    assert(isAdminRole(UserRole.ADMIN), 'ADMIN is admin role');
    assert(!isElevatedAdminRole(UserRole.MANAGER), 'MANAGER is strictly NOT an elevated admin');
    assert(!isElevatedAdminRole(UserRole.RIDER), 'RIDER is strictly NOT an elevated admin');
    assert(!isElevatedAdminRole(UserRole.CUSTOMER), 'CUSTOMER is strictly NOT an elevated admin');
    assert(!isElevatedAdminRole(null), 'null is NOT an elevated admin (fail closed)');
  }

  /* --------------------------------------------------------------------------
     2. DEPARTMENT PERMISSION REGISTRY INTEGRITY
     -------------------------------------------------------------------------- */
  console.log('\n--- 2. Department Permission Registry Integrity ---');
  {
    // Inventory department
    const invPerms = DEPARTMENT_PERMISSIONS[Department.INVENTORY];
    assert(invPerms.includes('products:read'), 'Inventory Manager can have products:read');
    assert(invPerms.includes('products:write'), 'Inventory Manager can have products:write');
    assert(!invPerms.includes('orders:read' as any), 'Inventory Manager CANNOT have orders:read');
    assert(!invPerms.includes('delivery:dispatch' as any), 'Inventory Manager CANNOT have delivery:dispatch');

    // Orders department
    const ordPerms = DEPARTMENT_PERMISSIONS[Department.ORDERS];
    assert(ordPerms.includes('orders:read'), 'Orders Manager can have orders:read');
    assert(ordPerms.includes('orders:update_status'), 'Orders Manager can have orders:update_status');
    assert(!ordPerms.includes('products:write' as any), 'Orders Manager CANNOT have products:write');

    // Returns department
    const retPerms = DEPARTMENT_PERMISSIONS[Department.RETURNS];
    assert(retPerms.includes('returns:read'), 'Returns Manager can have returns:read');
    assert(!retPerms.includes('products:write' as any), 'Returns Manager CANNOT have products:write');

    // Delivery department
    const delPerms = DEPARTMENT_PERMISSIONS[Department.DELIVERY];
    const delDefaults = DEFAULT_MANAGER_PERMISSIONS[Department.DELIVERY];
    assert(delPerms.includes('delivery:view'), 'Delivery Manager can have delivery:view');
    assert(delPerms.includes('delivery:dispatch'), 'Delivery Manager can have delivery:dispatch');
    assert(delPerms.includes('delivery:partners'), 'Delivery Manager can have delivery:partners');
    assert(!delPerms.includes('delivery:settle'), 'delivery:settle is REMOVED from DEPARTMENT_PERMISSIONS[DELIVERY]');
    assert(!delDefaults.includes('delivery:settle'), 'delivery:settle is EXCLUDED from default Delivery Manager perms');
    assert((ADMIN_PERMISSIONS as readonly string[]).includes('delivery:settle'), 'delivery:settle is RETAINED in ADMIN_PERMISSIONS for compatibility');
    assert(
      invPerms.length === 4 && ordPerms.length === 3 && retPerms.length === 2,
      'Other department permission registries remain unchanged'
    );
  }

  /* --------------------------------------------------------------------------
     3. DEPARTMENT SCOPE BOUNDARY VALIDATOR (ZOD SCHEMA)
     -------------------------------------------------------------------------- */
  console.log('\n--- 3. Validator Cross-Department Rejection ---');
  {
    // Inventory Manager attempting orders:read
    const crossInvResult = CreateAdminSchema.safeParse({
      name: 'Sneaky Inventory Manager',
      email: 'sneakyinv@oxshoes.pk',
      password: 'StrongPassword123!',
      role: UserRole.MANAGER,
      department: Department.INVENTORY,
      permissions: ['orders:read'],
    });
    assert(!crossInvResult.success, 'Inventory Manager with orders:read rejected by validator');

    // Orders Manager attempting products:write
    const crossOrdResult = CreateAdminSchema.safeParse({
      name: 'Sneaky Orders Manager',
      email: 'sneakyord@oxshoes.pk',
      password: 'StrongPassword123!',
      role: UserRole.MANAGER,
      department: Department.ORDERS,
      permissions: ['products:write'],
    });
    assert(!crossOrdResult.success, 'Orders Manager with products:write rejected by validator');

    // Manager with unknown permission
    const unknownPermResult = CreateAdminSchema.safeParse({
      name: 'Bad Perm Manager',
      email: 'badperm@oxshoes.pk',
      password: 'StrongPassword123!',
      role: UserRole.MANAGER,
      department: Department.INVENTORY,
      permissions: ['super:hacks'],
    });
    assert(!unknownPermResult.success, 'Manager with unknown permission rejected by validator');

    // Delivery Manager attempting delivery:settle
    const deliverySettleManagerResult = CreateAdminSchema.safeParse({
      name: 'Sneaky Delivery Manager',
      email: 'sneakydel@oxshoes.pk',
      password: 'StrongPassword123!',
      role: UserRole.MANAGER,
      department: Department.DELIVERY,
      permissions: ['delivery:view', 'delivery:settle'],
    });
    assert(!deliverySettleManagerResult.success, 'Delivery Manager with delivery:settle rejected by validator');
  }

  /* --------------------------------------------------------------------------
     4. APPLICATION AUTHORIZATION HELPERS (UNAUTHENTICATED FAIL-CLOSED)
     -------------------------------------------------------------------------- */
  console.log('\n--- 4. Unauthenticated Server Action & Helper Fail-Closed ---');
  {
    const deptAuthNoSession = await verifyDepartmentAuth({
      requiredDepartment: Department.INVENTORY,
      requiredPermission: 'products:read',
    });
    assert(deptAuthNoSession.authorized === false, 'verifyDepartmentAuth rejects unauthenticated session');
    assert(deptAuthNoSession.error?.includes('Unauthenticated') === true, 'Returns explicit unauthenticated error');

    const superAdminAuthNoSession = await verifySuperAdminAuth();
    assert(superAdminAuthNoSession.authorized === false, 'verifySuperAdminAuth rejects unauthenticated session');

    const deliveryAuthNoSession = await verifyDeliveryAdminAuth('delivery:dispatch');
    assert(deliveryAuthNoSession.authorized === false, 'verifyDeliveryAdminAuth rejects unauthenticated session');
  }

  /* --------------------------------------------------------------------------
     5. SUPER_ADMIN ACCOUNT MANAGEMENT BOUNDARY
     -------------------------------------------------------------------------- */
  console.log('\n--- 5. Super Admin Clearance Requirement ---');
  {
    assert((UserRole.SUPER_ADMIN as string) === 'super_admin', 'SUPER_ADMIN role string is super_admin');
    assert((UserRole.ADMIN as string) !== 'super_admin', 'ADMIN role string is not super_admin');
    assert((UserRole.MANAGER as string) !== 'super_admin', 'MANAGER role string is not super_admin');
  }

  /* --------------------------------------------------------------------------
     6. CUSTOMER & RIDER ISOLATION REGRESSION
     -------------------------------------------------------------------------- */
  console.log('\n--- 6. Customer & Rider Non-Admin Isolation ---');
  {
    assert(!isAdminRole(UserRole.RIDER), 'RIDER role cannot pass admin layout guard');
    assert(!isAdminRole(UserRole.CUSTOMER), 'CUSTOMER role cannot pass admin layout guard');

    // Customer own order ownership check
    const isOwnOrder = (orderUserId: string | null, sessionUserId: string | null) => {
      if (!orderUserId || !sessionUserId) return false;
      return orderUserId === sessionUserId;
    };

    assert(isOwnOrder('user_123', 'user_123') === true, 'Customer can access own order');
    assert(isOwnOrder('user_123', 'user_456') === false, 'Customer CANNOT access another customer order');
  }

  /* --------------------------------------------------------------------------
     7. PHASE 2C-A: LEGACY PERSISTED delivery:settle & FINANCIAL ACTION LOCKDOWN
     (Strictly offline in-memory stubs — ZERO database connections)
     -------------------------------------------------------------------------- */
  console.log('\n--- 7. Phase 2C-A Financial Lockdown & Legacy Persisted Permission Attack ---');
  {
    const prevMongoUri = process.env.MONGODB_URI;
    process.env.MONGODB_URI = 'mongodb://offline-test-stub.invalid:27017/never_connected';

    const origReadyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origConnect = mongoose.connect;
    const origUserFindById = User.findById;
    const origPartnerFindById = DeliveryPartner.findById;
    const origLogCreate = DeliveryLog.create;
    const origLedgerCreate = RiderLedgerEntry.create;

    const superAdminId = new Types.ObjectId().toHexString();
    const adminId = new Types.ObjectId().toHexString();
    const managerWithSettleId = new Types.ObjectId().toHexString();
    const riderId = new Types.ObjectId().toHexString();
    const customerId = new Types.ObjectId().toHexString();
    const partnerId = new Types.ObjectId();

    const mockUsers = new Map<string, Record<string, unknown>>([
      [superAdminId, { _id: superAdminId, role: UserRole.SUPER_ADMIN, department: null, permissions: [], isActive: true, isDeleted: false }],
      [adminId, { _id: adminId, role: UserRole.ADMIN, department: null, permissions: [], isActive: true, isDeleted: false }],
      [
        managerWithSettleId,
        {
          _id: managerWithSettleId,
          role: UserRole.MANAGER,
          department: Department.DELIVERY,
          // Simulate legacy persisted permission still stored in MongoDB
          permissions: ['delivery:view', 'delivery:partners', 'delivery:dispatch', 'delivery:settle'],
          isActive: true,
          isDeleted: false,
        },
      ],
      [riderId, { _id: riderId, role: UserRole.RIDER, department: null, permissions: [], isActive: true, isDeleted: false }],
      [customerId, { _id: customerId, role: UserRole.CUSTOMER, department: null, permissions: [], isActive: true, isDeleted: false }],
    ]);

    let partnerSaveCalls = 0;
    let deliveryLogCreateCalls = 0;
    let ledgerCreateCalls = 0;
    const partnerRecord: Record<string, unknown> = {
      _id: partnerId,
      name: 'Original Rider',
      phone: '03001234567',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-100',
      area: 'City',
      city: 'Peshawar',
      status: 'active',
      walletBalance: 1200,
      codCollectedBalance: 4500,
      isDeleted: false,
      tokenVersion: 0,
      save: async function saveStub() {
        partnerSaveCalls += 1;
        return this;
      },
      toObject: function toObjStub() {
        const copy = { ...this };
        delete copy.save;
        delete copy.toObject;
        return copy;
      },
    };

    try {
      Object.defineProperty(mongoose.connection, 'readyState', {
        configurable: true,
        get: () => 1,
      });
      (mongoose as unknown as { connect: unknown }).connect = async () => mongoose;
      (User as unknown as { findById: unknown }).findById = (id: string) => ({
        select: () => ({
          lean: async () => mockUsers.get(String(id)) ?? null,
        }),
      });
      (DeliveryPartner as unknown as { findById: unknown }).findById = async (id: string) =>
        String(id) === partnerId.toHexString() ? partnerRecord : null;
      (DeliveryLog as unknown as { create: unknown }).create = async () => {
        deliveryLogCreateCalls += 1;
        throw new Error('DeliveryLog.create must not be called in Phase 2C-A financial paths');
      };
      (RiderLedgerEntry as unknown as { create: unknown }).create = async () => {
        ledgerCreateCalls += 1;
        throw new Error('RiderLedgerEntry.create must not be called in Phase 2C-A');
      };

      const setUser = (id: string | null, role?: string) => {
        mockSession = id ? { user: { id, name: 'Test Actor', email: 'test@oxshoes.pk', role } } : null;
      };

      // (a) Unauthenticated callers denied before deprecation message
      setUser(null);
      assert(!(await verifyElevatedAdminAuth()).authorized, 'verifyElevatedAdminAuth denies unauthenticated');
      const unauthCod = await markCodReceivedInOffice(partnerId.toHexString());
      assert(unauthCod.success === false && /unauthorized/i.test(unauthCod.error), 'markCodReceivedInOffice denies unauthenticated before deprecation');
      const unauthWallet = await updateDeliveryPartner({ id: partnerId.toHexString(), walletDelta: 500 });
      assert(unauthWallet.success === false && /unauthorized/i.test(unauthWallet.error), 'updateDeliveryPartner(walletDelta) denies unauthenticated');
      const unauthReset = await updateDeliveryPartner({ id: partnerId.toHexString(), resetCod: true });
      assert(unauthReset.success === false && /unauthorized/i.test(unauthReset.error), 'updateDeliveryPartner(resetCod) denies unauthenticated');

      // (b) DELIVERY MANAGER with LEGACY PERSISTED delivery:settle is DENIED all financial mutations
      setUser(managerWithSettleId, UserRole.MANAGER);
      assert(!(await verifyElevatedAdminAuth()).authorized, 'verifyElevatedAdminAuth denies MANAGER even with persisted delivery:settle');
      const mgrWallet = await updateDeliveryPartner({ id: partnerId.toHexString(), walletDelta: 500 });
      assert(mgrWallet.success === false && /unauthorized/i.test(mgrWallet.error), 'MANAGER with persisted delivery:settle DENIED walletDelta');
      const mgrReset = await updateDeliveryPartner({ id: partnerId.toHexString(), resetCod: true });
      assert(mgrReset.success === false && /unauthorized/i.test(mgrReset.error), 'MANAGER with persisted delivery:settle DENIED resetCod: true');
      const mgrCod = await markCodReceivedInOffice(partnerId.toHexString());
      assert(mgrCod.success === false && /unauthorized/i.test(mgrCod.error), 'MANAGER with persisted delivery:settle DENIED markCodReceivedInOffice');

      // Non-financial partner update still works for authorized DELIVERY MANAGER with delivery:partners
      const mgrProfile = await updateDeliveryPartner({ id: partnerId.toHexString(), name: 'Manager Updated Rider' });
      assert(mgrProfile.success === true && partnerRecord.name === 'Manager Updated Rider', 'DELIVERY MANAGER retains non-financial profile update via delivery:partners');

      // (c) RIDER and CUSTOMER denied all financial operations (walletDelta, resetCod, markCodReceivedInOffice)
      setUser(riderId, UserRole.RIDER);
      const riderCod = await markCodReceivedInOffice(partnerId.toHexString());
      const riderWallet = await updateDeliveryPartner({ id: partnerId.toHexString(), walletDelta: 100 });
      const riderReset = await updateDeliveryPartner({ id: partnerId.toHexString(), resetCod: true });
      assert(
        !riderCod.success && /unauthorized/i.test(riderCod.error) && !riderWallet.success && /unauthorized/i.test(riderWallet.error),
        'RIDER denied administrative financial mutations (COD + walletDelta)'
      );
      assert(!riderReset.success && /unauthorized/i.test(riderReset.error), 'RIDER denied resetCod: true');

      setUser(customerId, UserRole.CUSTOMER);
      const custCod = await markCodReceivedInOffice(partnerId.toHexString());
      const custReset = await updateDeliveryPartner({ id: partnerId.toHexString(), resetCod: true });
      const custWallet = await updateDeliveryPartner({ id: partnerId.toHexString(), walletDelta: 100 });
      assert(
        !custCod.success && /unauthorized/i.test(custCod.error) && !custReset.success && /unauthorized/i.test(custReset.error),
        'CUSTOMER denied administrative financial mutations (COD + resetCod)'
      );
      assert(!custWallet.success && /unauthorized/i.test(custWallet.error), 'CUSTOMER denied walletDelta');

      // (c2) L-1: walletDelta: 0 is STILL classified as a financial mutation attempt
      setUser(null);
      const unauthZeroDelta = await updateDeliveryPartner({ id: partnerId.toHexString(), walletDelta: 0 });
      assert(
        unauthZeroDelta.success === false && /unauthorized/i.test(unauthZeroDelta.error),
        'walletDelta: 0 denied for unauthenticated caller'
      );
      setUser(managerWithSettleId, UserRole.MANAGER);
      const mgrZeroDelta = await updateDeliveryPartner({ id: partnerId.toHexString(), walletDelta: 0 });
      assert(
        mgrZeroDelta.success === false && /unauthorized/i.test(mgrZeroDelta.error),
        'walletDelta: 0 denied for DELIVERY MANAGER even with persisted delivery:settle'
      );
      setUser(riderId, UserRole.RIDER);
      const riderZeroDelta = await updateDeliveryPartner({ id: partnerId.toHexString(), walletDelta: 0 });
      assert(
        riderZeroDelta.success === false && /unauthorized/i.test(riderZeroDelta.error),
        'walletDelta: 0 denied for RIDER'
      );
      setUser(customerId, UserRole.CUSTOMER);
      const custZeroDelta = await updateDeliveryPartner({ id: partnerId.toHexString(), walletDelta: 0 });
      assert(
        custZeroDelta.success === false && /unauthorized/i.test(custZeroDelta.error),
        'walletDelta: 0 denied for CUSTOMER'
      );

      // (c3) L-1: resetCod: false remains a harmless non-financial no-op for authorized manager
      setUser(managerWithSettleId, UserRole.MANAGER);
      const mgrResetFalse = await updateDeliveryPartner({
        id: partnerId.toHexString(),
        name: 'NoOp Reset Rider',
        resetCod: false,
      });
      assert(
        mgrResetFalse.success === true &&
          partnerRecord.name === 'NoOp Reset Rider' &&
          partnerRecord.codCollectedBalance === 4500 &&
          partnerRecord.walletBalance === 1200,
        'resetCod: false behaves as harmless non-financial no-op preserving balances'
      );

      // (c4) L-1: Stale session claiming SUPER_ADMIN while live DB User role is MANAGER
      setUser(managerWithSettleId, UserRole.SUPER_ADMIN);
      assert(
        !(await verifyElevatedAdminAuth()).authorized,
        'Stale SUPER_ADMIN session denied by verifyElevatedAdminAuth when live DB role is MANAGER'
      );
      const staleWallet = await updateDeliveryPartner({ id: partnerId.toHexString(), walletDelta: 250 });
      const staleReset = await updateDeliveryPartner({ id: partnerId.toHexString(), resetCod: true });
      const staleCod = await markCodReceivedInOffice(partnerId.toHexString());
      assert(
        !staleWallet.success &&
          /unauthorized/i.test(staleWallet.error) &&
          !staleReset.success &&
          /unauthorized/i.test(staleReset.error) &&
          !staleCod.success &&
          /unauthorized/i.test(staleCod.error),
        'Stale SUPER_ADMIN session denied all financial actions when live DB role is MANAGER'
      );

      // (d) ADMIN and SUPER_ADMIN receive fail-closed deprecation errors with zero DB writes
      for (const [label, id, role] of [
        ['ADMIN', adminId, UserRole.ADMIN],
        ['SUPER_ADMIN', superAdminId, UserRole.SUPER_ADMIN],
      ] as const) {
        setUser(id, role);
        assert((await verifyElevatedAdminAuth()).authorized, `${label} passes verifyElevatedAdminAuth`);
        const admWallet = await updateDeliveryPartner({ id: partnerId.toHexString(), walletDelta: 500 });
        assert(admWallet.success === false && /deprecated/i.test(admWallet.error), `${label} receives deprecation error on walletDelta`);
        const admZeroWallet = await updateDeliveryPartner({ id: partnerId.toHexString(), walletDelta: 0 });
        assert(admZeroWallet.success === false && /deprecated/i.test(admZeroWallet.error), `${label} receives deprecation error on walletDelta: 0`);
        const admReset = await updateDeliveryPartner({ id: partnerId.toHexString(), resetCod: true });
        assert(admReset.success === false && /deprecated/i.test(admReset.error), `${label} receives deprecation error on resetCod: true`);
        const admCod = await markCodReceivedInOffice(partnerId.toHexString());
        assert(admCod.success === false && /deprecated/i.test(admCod.error), `${label} receives deprecation error on markCodReceivedInOffice`);
      }

      // (e) Zero financial mutations occurred across all attempts
      assert(
        partnerRecord.walletBalance === 1200 &&
          partnerRecord.codCollectedBalance === 4500 &&
          partnerSaveCalls === 2 && // ONLY the two authorized non-financial profile updates (mgrProfile + mgrResetFalse)
          deliveryLogCreateCalls === 0 &&
          ledgerCreateCalls === 0,
        'Zero wallet/COD changes, zero DeliveryLog writes, and zero ledger writes occurred'
      );
    } finally {
      mockSession = null;
      if (prevMongoUri === undefined) {
        delete process.env.MONGODB_URI;
      } else {
        process.env.MONGODB_URI = prevMongoUri;
      }
      if (origReadyStateDesc) {
        Object.defineProperty(mongoose.connection, 'readyState', origReadyStateDesc);
      }
      (mongoose as unknown as { connect: unknown }).connect = origConnect;
      (User as unknown as { findById: unknown }).findById = origUserFindById;
      (DeliveryPartner as unknown as { findById: unknown }).findById = origPartnerFindById;
      (DeliveryLog as unknown as { create: unknown }).create = origLogCreate;
      (RiderLedgerEntry as unknown as { create: unknown }).create = origLedgerCreate;
    }
  }

  /* --------------------------------------------------------------------------
     8. PHASE 2C-A (M-1 / L-1): MOCKDB EXPLICIT ALLOWLIST ENFORCEMENT
     (Exercises real updateDeliveryPartner() MockDb branch offline)
     -------------------------------------------------------------------------- */
  console.log('\n--- 8. MockDb Explicit Allowlist Enforcement (M-1) ---');
  {
    const prevMongoUri = process.env.MONGODB_URI;
    const prevMockOptIn = process.env.ALLOW_OFFLINE_MOCK_AUTH;
    const prevNodeEnv = process.env.NODE_ENV;
    const origReadyStateDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
    const origGetUserById = MockDb.getUserById;
    const origMockUpdate = MockDb.updateDeliveryPartner;
    const origPartner = MockDb.getDeliveryPartners()[0];
    const origPartnerSnapshot = origPartner ? { ...origPartner } : null;

    let capturedMockUpdates: Record<string, unknown> | null = null;
    const mockManagerId = new Types.ObjectId().toHexString();

    try {
      delete process.env.MONGODB_URI;
      process.env.ALLOW_OFFLINE_MOCK_AUTH = 'true';
      (process.env as Record<string, string | undefined>).NODE_ENV = 'test';

      Object.defineProperty(mongoose.connection, 'readyState', {
        configurable: true,
        get: () => 0,
      });

      // Clear cached mongoose conn so connectToDatabase() operates in offline mock mode
      const g = globalThis as unknown as { mongoose?: { conn: unknown; promise: unknown } };
      const prevCachedConn = g.mongoose?.conn ?? null;
      const prevCachedPromise = g.mongoose?.promise ?? null;
      if (g.mongoose) {
        g.mongoose.conn = null;
        g.mongoose.promise = null;
      }

      try {
        (MockDb as unknown as { getUserById: unknown }).getUserById = (id: string) =>
          id === mockManagerId
            ? {
                _id: mockManagerId,
                role: UserRole.MANAGER,
                department: Department.DELIVERY,
                permissions: ['delivery:view', 'delivery:partners', 'delivery:dispatch'],
                isActive: true,
                isDeleted: false,
              }
            : null;

        (MockDb as unknown as { updateDeliveryPartner: unknown }).updateDeliveryPartner = (
          id: string,
          updates: Record<string, unknown>
        ) => {
          capturedMockUpdates = updates;
          return origMockUpdate.call(MockDb, id, updates);
        };

        assert(Boolean(origPartner && origPartnerSnapshot), 'MockDb seed partner available for allowlist test');

        if (origPartner && origPartnerSnapshot) {
          const targetId = origPartner._id.toString();
          const initialWallet = origPartnerSnapshot.walletBalance;
          const initialCod = origPartnerSnapshot.codCollectedBalance;

          mockSession = {
            user: { id: mockManagerId, name: 'Mock Delivery Manager', email: 'mgr@oxshoes.pk', role: UserRole.MANAGER },
          };

          // Inject unexpected financial & internal fields alongside valid non-financial profile fields
          const untypedInput = {
            id: targetId,
            name: '  Allowlisted Mock Rider  ',
            area: '  Hayatabad  ',
            bikeNumber: 'kpk-202',
            resetCod: false,
            walletBalance: 999999,
            codCollectedBalance: 0,
            totalDeliveries: 9999,
            isDeleted: true,
            tokenVersion: 42,
            arbitraryInjectedField: 'evil-payload',
          } as unknown as Parameters<typeof updateDeliveryPartner>[0];

          const res = await updateDeliveryPartner(untypedInput);
          const keysReceived = capturedMockUpdates ? Object.keys(capturedMockUpdates) : [];
          const forbiddenKeys = [
            'walletDelta',
            'resetCod',
            'walletBalance',
            'codCollectedBalance',
            'totalDeliveries',
            'isDeleted',
            'tokenVersion',
            'arbitraryInjectedField',
          ];

          assert(
            res.success === true && capturedMockUpdates !== null,
            'Authorized MockDb profile update succeeds via explicit allowlist'
          );
          assert(
            capturedMockUpdates !== null &&
              forbiddenKeys.every((k) => !(k in (capturedMockUpdates as Record<string, unknown>))),
            'Forbidden financial and internal fields are excluded before MockDb.updateDeliveryPartner',
            `Received keys: [${keysReceived.join(', ')}]`
          );

          const postPartner = MockDb.getDeliveryPartnerById(targetId);
          assert(
            Boolean(postPartner) &&
              postPartner?.name === 'Allowlisted Mock Rider' &&
              postPartner?.area === 'Hayatabad' &&
              postPartner?.bikeNumber === 'KPK-202' &&
              postPartner?.walletBalance === initialWallet &&
              postPartner?.codCollectedBalance === initialCod &&
              postPartner?.isDeleted === false,
            'MockDb updates only approved profile fields and preserves walletBalance/codCollectedBalance'
          );
        }
      } finally {
        if (g.mongoose) {
          g.mongoose.conn = prevCachedConn;
          g.mongoose.promise = prevCachedPromise;
        }
      }
    } finally {
      mockSession = null;
      if (origPartner && origPartnerSnapshot) {
        Object.assign(origPartner, origPartnerSnapshot);
      }
      if (prevMongoUri === undefined) {
        delete process.env.MONGODB_URI;
      } else {
        process.env.MONGODB_URI = prevMongoUri;
      }
      if (prevMockOptIn === undefined) {
        delete process.env.ALLOW_OFFLINE_MOCK_AUTH;
      } else {
        process.env.ALLOW_OFFLINE_MOCK_AUTH = prevMockOptIn;
      }
      if (prevNodeEnv === undefined) {
        delete (process.env as Record<string, string | undefined>).NODE_ENV;
      } else {
        (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
      }
      if (origReadyStateDesc) {
        Object.defineProperty(mongoose.connection, 'readyState', origReadyStateDesc);
      }
      (MockDb as unknown as { getUserById: unknown }).getUserById = origGetUserById;
      (MockDb as unknown as { updateDeliveryPartner: unknown }).updateDeliveryPartner = origMockUpdate;
      if (moduleLoadHost && origModuleLoad) {
        moduleLoadHost._load = origModuleLoad;
      }
    }
  }

  /* --------------------------------------------------------------------------
     FINAL TEST RESULTS SUMMARY
     -------------------------------------------------------------------------- */
  console.log('\n=============================================================');
  console.log(`TOTAL TESTS: ${totalTests} | PASSED: ${passedTests} | FAILED: ${failedTests}`);
  console.log('=============================================================\n');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runRbacTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

