/**
 * @file scripts/rbac-matrix-test.ts
 * @description Offline Role x Endpoint RBAC Security Verification Matrix for OX Shoes Pakistan.
 *
 * Strictly offline:
 *  - Clears MONGODB_URI / MONGODB_DB_NAME and patches Module._load BEFORE dynamically importing application code.
 *  - Prevents real mongoose.connect() calls (throws if attempted).
 *  - Exercises real guards, Server Actions, API routes, Server Component pages,
 *    internal server-to-server helpers, production MockDb fail-closed guarantees,
 *    and static repository assertions.
 */

import fs from 'node:fs';
import path from 'node:path';
import Module from 'node:module';
import { NextRequest } from 'next/server';
import mongoose, { Types } from 'mongoose';
import {
  UserRole,
  Department,
  DeliveryAssignmentStatus,
  DeliveryPartnerStatus,
  OrderStatus,
  PaymentStatus,
  Courier,
  ProductCategory,
  ProductSubCategory,
  ProductBrand,
  CouponType,
  BannerPosition,
  ReferralStatus,
  ReturnReason,
} from '../types';

// Force completely offline test state before loading app modules
delete process.env.MONGODB_URI;
delete process.env.MONGODB_DB_NAME;
(process.env as Record<string, string | undefined>).NODE_ENV = 'test';
process.env.ALLOW_OFFLINE_MOCK_AUTH = 'true';

class RedirectSignal extends Error {
  public readonly location: string;
  constructor(location: string) {
    super(`NEXT_REDIRECT:${location}`);
    this.name = 'RedirectSignal';
    this.location = location;
  }
}

interface MockSessionShape {
  user?: {
    id?: string;
    name?: string;
    email?: string;
    role?: string;
    department?: string | null;
    isEmailVerified?: boolean;
    revoked?: boolean;
  };
}

let currentSession: MockSessionShape | null = null;
let mockCookies: Record<string, string> = {};
let mockHeaders = new Headers();
let onBcryptCompare: ((s: string, hash: string) => void) | null = null;

const moduleRuntime = Module as unknown as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const originalLoad = moduleRuntime._load;

moduleRuntime._load = function patchedModuleLoad(
  request: string,
  parent: unknown,
  isMain: boolean
): unknown {
  if (request === 'next-auth' || request === 'next-auth/next') {
    const actual = originalLoad.call(this, request, parent, isMain) as Record<string, unknown>;
    return {
      ...actual,
      getServerSession: async () => currentSession,
    };
  }
  if (request === 'next/cache') {
    const actual = originalLoad.call(this, request, parent, isMain) as Record<string, unknown>;
    return {
      ...actual,
      revalidatePath: () => undefined,
      revalidateTag: () => undefined,
    };
  }
  if (request === 'next/headers') {
    return {
      cookies: async () => ({
        get: (name: string) =>
          Object.prototype.hasOwnProperty.call(mockCookies, name)
            ? { name, value: mockCookies[name] }
            : undefined,
        getAll: () => Object.entries(mockCookies).map(([name, value]) => ({ name, value })),
        set: (name: string, value: string) => {
          mockCookies[name] = value;
        },
        delete: (name: string) => {
          delete mockCookies[name];
        },
      }),
      headers: async () => mockHeaders,
    };
  }
  if (request === 'next/navigation') {
    return {
      redirect: (url: string) => {
        throw new RedirectSignal(url);
      },
      notFound: () => {
        throw new Error('NEXT_NOT_FOUND');
      },
    };
  }
  if (request === 'server-only') {
    return {};
  }
  if (request === 'bcryptjs') {
    const actual = originalLoad.call(this, request, parent, isMain) as {
      compare: (s: string, hash: string) => Promise<boolean>;
      [key: string]: unknown;
    };
    return {
      ...actual,
      compare: async (s: string, hash: string) => {
        if (onBcryptCompare) onBcryptCompare(s, hash);
        return actual.compare(s, hash);
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

// Block any accidental real MongoDB network dial
mongoose.connect = (async () => {
  throw new Error('FORBIDDEN: Offline RBAC matrix test must never call mongoose.connect()');
}) as unknown as typeof mongoose.connect;

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(condition: boolean, name: string, detail?: string): void {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  ✓ [${totalTests}] ${name}`);
  } else {
    failedTests++;
    console.error(`  ✗ [${totalTests}] FAIL: ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

interface SyntheticUser {
  _id: string;
  name: string;
  email: string;
  phone?: string;
  password?: string;
  googleId?: string;
  role: UserRole;
  department: Department | null;
  permissions: string[];
  isActive: boolean;
  isDeleted: boolean;
  walletBalance: number;
  tokenVersion: number;
  referralCode?: string;
  referredBy?: string;
  addresses?: Array<Record<string, unknown>>;
  createdAt?: string;
  updatedAt?: string;
}

const IDS = {
  superAdmin: '670000000000000000000001',
  secondSuperAdmin: '670000000000000000000002',
  admin: '670000000000000000000003',
  mgrInventory: '670000000000000000000004',
  mgrOrders: '670000000000000000000005',
  mgrReturns: '670000000000000000000006',
  mgrDeliveryView: '670000000000000000000007',
  mgrDeliveryDispatch: '670000000000000000000008',
  mgrUnassigned: '670000000000000000000009',
  rider: '670000000000000000000010',
  customer: '670000000000000000000011',
  otherCustomer: '670000000000000000000012',
  inactiveAdmin: '670000000000000000000013',
  deletedSuperAdmin: '670000000000000000000014',
  orderId: '671000000000000000000001',
  customerOrderId: '671000000000000000000002',
  couponId: '672000000000000000000001',
  partnerId: '673000000000000000000001',
  assignmentId: '674000000000000000000001',
  referralId: '675000000000000000000001',
};

const syntheticUsers = new Map<string, SyntheticUser>([
  [
    IDS.superAdmin,
    {
      _id: IDS.superAdmin,
      name: 'Root Super Admin',
      email: 'super@oxshoes.pk',
      role: UserRole.SUPER_ADMIN,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      tokenVersion: 1,
    },
  ],
  [
    IDS.secondSuperAdmin,
    {
      _id: IDS.secondSuperAdmin,
      name: 'Backup Super Admin',
      email: 'super2@oxshoes.pk',
      role: UserRole.SUPER_ADMIN,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      tokenVersion: 1,
    },
  ],
  [
    IDS.admin,
    {
      _id: IDS.admin,
      name: 'Store Admin',
      email: 'admin@oxshoes.pk',
      role: UserRole.ADMIN,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      tokenVersion: 1,
    },
  ],
  [
    IDS.mgrInventory,
    {
      _id: IDS.mgrInventory,
      name: 'Inventory Manager',
      email: 'inv@oxshoes.pk',
      role: UserRole.MANAGER,
      department: Department.INVENTORY,
      permissions: ['products:read', 'products:write'],
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      tokenVersion: 1,
    },
  ],
  [
    IDS.mgrOrders,
    {
      _id: IDS.mgrOrders,
      name: 'Orders Manager',
      email: 'orders@oxshoes.pk',
      role: UserRole.MANAGER,
      department: Department.ORDERS,
      permissions: ['orders:read', 'orders:update_status'],
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      tokenVersion: 1,
    },
  ],
  [
    IDS.mgrReturns,
    {
      _id: IDS.mgrReturns,
      name: 'Returns Manager',
      email: 'returns@oxshoes.pk',
      role: UserRole.MANAGER,
      department: Department.RETURNS,
      permissions: ['returns:read'],
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      tokenVersion: 1,
    },
  ],
  [
    IDS.mgrDeliveryView,
    {
      _id: IDS.mgrDeliveryView,
      name: 'Delivery Viewer Manager',
      email: 'delview@oxshoes.pk',
      role: UserRole.MANAGER,
      department: Department.DELIVERY,
      permissions: ['delivery:view'],
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      tokenVersion: 1,
    },
  ],
  [
    IDS.mgrDeliveryDispatch,
    {
      _id: IDS.mgrDeliveryDispatch,
      name: 'Delivery Dispatch Manager',
      email: 'deldispatch@oxshoes.pk',
      role: UserRole.MANAGER,
      department: Department.DELIVERY,
      permissions: ['delivery:view', 'delivery:partners', 'delivery:dispatch'],
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      tokenVersion: 1,
    },
  ],
  [
    IDS.mgrUnassigned,
    {
      _id: IDS.mgrUnassigned,
      name: 'Unassigned Manager',
      email: 'unassigned@oxshoes.pk',
      role: UserRole.MANAGER,
      department: null,
      permissions: ['orders:read', 'products:read'],
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      tokenVersion: 1,
    },
  ],
  [
    IDS.rider,
    {
      _id: IDS.rider,
      name: 'City Rider',
      email: 'rider@oxshoes.pk',
      role: UserRole.RIDER,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      tokenVersion: 1,
    },
  ],
  [
    IDS.customer,
    {
      _id: IDS.customer,
      name: 'Customer One',
      email: 'customer@oxshoes.pk',
      phone: '+923001111111',
      password: '$2b$10$SyntheticPasswordHashShouldNeverLeak',
      googleId: 'google-oauth-cust-1',
      role: UserRole.CUSTOMER,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: false,
      walletBalance: 500,
      tokenVersion: 1,
      referralCode: 'CUST01',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
  ],
  [
    IDS.otherCustomer,
    {
      _id: IDS.otherCustomer,
      name: 'Customer Two',
      email: 'other@oxshoes.pk',
      phone: '+923002222222',
      password: '$2b$10$SyntheticOtherHashShouldNeverLeak',
      googleId: 'google-oauth-cust-2',
      role: UserRole.CUSTOMER,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: false,
      walletBalance: 800,
      tokenVersion: 1,
      referralCode: 'CUST02',
      referredBy: IDS.customer,
      addresses: [{ label: 'Office', city: 'Peshawar' }],
      createdAt: '2026-01-02T00:00:00.000Z',
    },
  ],
  [
    IDS.inactiveAdmin,
    {
      _id: IDS.inactiveAdmin,
      name: 'Deactivated Admin',
      email: 'inactive@oxshoes.pk',
      role: UserRole.ADMIN,
      department: null,
      permissions: [],
      isActive: false,
      isDeleted: false,
      walletBalance: 0,
      tokenVersion: 1,
    },
  ],
  [
    IDS.deletedSuperAdmin,
    {
      _id: IDS.deletedSuperAdmin,
      name: 'Deleted Super Admin',
      email: 'deleted@oxshoes.pk',
      role: UserRole.SUPER_ADMIN,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: true,
      walletBalance: 0,
      tokenVersion: 1,
    },
  ],
]);

function makeChainQuery<T>(value: T) {
  const q = {
    select: () => q,
    sort: () => q,
    limit: () => q,
    skip: () => q,
    populate: () => q,
    session: () => q,
    lean: async () => value,
    then: (onFulfilled: (v: T) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(value).then(onFulfilled, onRejected),
  };
  return q;
}

interface ActorProfile {
  label: string;
  session: MockSessionShape | null;
  isElevated: boolean;
  isConsoleAllowed: boolean;
}

const ACTORS: ActorProfile[] = [
  { label: 'unauthenticated', session: null, isElevated: false, isConsoleAllowed: false },
  {
    label: 'revoked_super_admin',
    session: { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN, revoked: true, email: 'super@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: false,
  },
  {
    label: 'inactive_admin',
    session: { user: { id: IDS.inactiveAdmin, role: UserRole.ADMIN, email: 'inactive@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: false,
  },
  {
    label: 'deleted_super_admin',
    session: { user: { id: IDS.deletedSuperAdmin, role: UserRole.SUPER_ADMIN, email: 'deleted@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: false,
  },
  {
    label: 'customer',
    session: { user: { id: IDS.customer, role: UserRole.CUSTOMER, email: 'customer@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: false,
  },
  {
    label: 'rider',
    session: { user: { id: IDS.rider, role: UserRole.RIDER, email: 'rider@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: false,
  },
  {
    label: 'manager_inventory',
    session: { user: { id: IDS.mgrInventory, role: UserRole.MANAGER, department: Department.INVENTORY, email: 'inv@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: true,
  },
  {
    label: 'manager_orders',
    session: { user: { id: IDS.mgrOrders, role: UserRole.MANAGER, department: Department.ORDERS, email: 'orders@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: true,
  },
  {
    label: 'manager_returns',
    session: { user: { id: IDS.mgrReturns, role: UserRole.MANAGER, department: Department.RETURNS, email: 'returns@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: true,
  },
  {
    label: 'manager_delivery_view',
    session: { user: { id: IDS.mgrDeliveryView, role: UserRole.MANAGER, department: Department.DELIVERY, email: 'delview@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: true,
  },
  {
    label: 'manager_delivery_dispatch',
    session: { user: { id: IDS.mgrDeliveryDispatch, role: UserRole.MANAGER, department: Department.DELIVERY, email: 'deldispatch@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: true,
  },
  {
    label: 'manager_unassigned',
    session: { user: { id: IDS.mgrUnassigned, role: UserRole.MANAGER, department: null, email: 'unassigned@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: false,
  },
  {
    label: 'stale_claim_admin_for_customer',
    session: { user: { id: IDS.customer, role: UserRole.ADMIN, email: 'customer@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: false,
  },
  {
    label: 'stale_claim_superadmin_for_manager',
    session: { user: { id: IDS.mgrOrders, role: UserRole.SUPER_ADMIN, email: 'orders@oxshoes.pk' } },
    isElevated: false,
    isConsoleAllowed: true,
  },
  {
    label: 'admin',
    session: { user: { id: IDS.admin, role: UserRole.ADMIN, email: 'admin@oxshoes.pk' } },
    isElevated: true,
    isConsoleAllowed: true,
  },
  {
    label: 'super_admin',
    session: { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN, email: 'super@oxshoes.pk' } },
    isElevated: true,
    isConsoleAllowed: true,
  },
];

async function runPageRedirectCheck(fn: () => Promise<unknown>): Promise<{ rendered: boolean; redirectTo: string | null }> {
  try {
    await fn();
    return { rendered: true, redirectTo: null };
  } catch (err) {
    if (err instanceof RedirectSignal) {
      return { rendered: false, redirectTo: err.location };
    }
    throw err;
  }
}

async function runStaticSecurityAssertions() {
  console.log('\n--- Suite 7: Static Repository Security Assertions ---');

  const root = path.resolve(__dirname, '..');
  const scanDirs = ['actions', 'app', 'lib'];
  const collectedFiles: string[] = [];

  function walk(dir: string) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.next') continue;
        walk(full);
      } else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) {
        collectedFiles.push(full);
      }
    }
  }
  for (const d of scanDirs) walk(path.join(root, d));

  const missingDeptOrPermCalls: string[] = [];
  const consoleAuthLocations: string[] = [];
  const offlineBypassOccurrences: string[] = [];

  for (const file of collectedFiles) {
    const rel = path.relative(root, file).replace(/\\/g, '/');
    const content = fs.readFileSync(file, 'utf8');

    const callRegex = /verifyDepartmentAuth\s*\(([\s\S]*?)\)/g;
    let m: RegExpExecArray | null;
    while ((m = callRegex.exec(content)) !== null) {
      if (rel === 'lib/auth-guard.ts') continue;
      const arg = m[1] || '';
      if (!arg.includes('requiredDepartment') || !arg.includes('requiredPermission')) {
        const line = content.slice(0, m.index).split('\n').length;
        missingDeptOrPermCalls.push(`${rel}:${line}`);
      }
    }

    if (content.includes('verifyAdminConsoleAuth')) {
      consoleAuthLocations.push(rel);
    }

    if (content.includes('isOfflineTestSession')) {
      offlineBypassOccurrences.push(rel);
    }
  }

  assert(
    missingDeptOrPermCalls.length === 0,
    'Static Check: ZERO verifyDepartmentAuth() calls omit requiredDepartment or requiredPermission',
    missingDeptOrPermCalls.join(', ')
  );

  const allowedConsoleFiles = new Set([
    'lib/auth-guard.ts',
    'app/admin/layout.tsx',
    'app/admin/page.tsx',
  ]);
  const unexpectedConsoleFiles = consoleAuthLocations.filter((f) => !allowedConsoleFiles.has(f));
  assert(
    unexpectedConsoleFiles.length === 0 &&
      consoleAuthLocations.includes('app/admin/layout.tsx') &&
      consoleAuthLocations.includes('app/admin/page.tsx'),
    'Static Check: verifyAdminConsoleAuth used ONLY in app/admin/layout.tsx and app/admin/page.tsx',
    unexpectedConsoleFiles.join(', ')
  );

  assert(
    offlineBypassOccurrences.length === 0,
    'Static Check: Zero isOfflineTestSession bypasses remain in actions/app/lib',
    offlineBypassOccurrences.join(', ')
  );

  const catchAuditFiles = [
    'actions/wallet.actions.ts',
    'actions/referral.actions.ts',
    'actions/coupon.actions.ts',
    'actions/banner.actions.ts',
    'actions/dashboard.actions.ts',
    'actions/order.actions.ts',
  ];
  const catchWithMockDb: string[] = [];
  for (const rel of catchAuditFiles) {
    const content = fs.readFileSync(path.join(root, rel), 'utf8');
    const catchMatches = content.match(/catch\s*(?:\([^)]*\))?\s*\{[\s\S]{0,400}?\}/g) || [];
    for (const block of catchMatches) {
      if (block.includes('MockDb')) {
        catchWithMockDb.push(rel);
      }
    }
  }
  assert(
    catchWithMockDb.length === 0,
    'Static Check: Zero catch blocks fall back to MockDb in hardened action files',
    catchWithMockDb.join(', ')
  );
}

async function runMatrix() {
  console.log('\n======================================================================');
  console.log('🛡️  BAJAUR OX SHOES — OFFLINE ROLE × ENDPOINT RBAC SECURITY MATRIX');
  console.log('======================================================================\n');

  // Dynamic imports AFTER Module._load patch so next-auth/next-headers/next-navigation are intercepted
  const {
    verifyElevatedAdminAuth,
    verifyAdminConsoleAuth,
    verifyDepartmentAuth,
    verifySuperAdminAuth,
  } = await import('../lib/auth-guard');
  const {
    isApprovedMockEnvironment,
  } = await import('../lib/db/connect');
  const {
    resetTransactionTopologyCache,
    addCreditInternal,
    deductCreditInternal,
  } = await import('../lib/services/wallet.service');
  const {
    completeReferralInternal,
    cancelReferralInternal,
  } = await import('../lib/services/referral.service');
  const walletActionsModule = await import('../actions/wallet.actions');
  const {
    adminAdjustWallet,
    getAllWalletOverviewAdmin,
    getWalletBalance,
    getWalletTransactions,
  } = walletActionsModule;
  const {
    completeReferral,
    getAllReferralsAdmin,
    approveReferral,
    cancelReferral,
    generateMyReferralLink,
    getMyReferrals,
    getMyWallet,
  } = await import('../actions/referral.actions');
  const { verifyReferralsAuthorization } = await import('../lib/auth-guard');
  const { createReturnRequest } = await import('../actions/return.actions');
  const { getAllCoupons } = await import('../actions/coupon.actions');
  const { getAllAdminBanners } = await import('../actions/banner.actions');
  const { getAdminMetrics } = await import('../actions/dashboard.actions');
  const { archiveOrder, unarchiveOrder, getOrderById, getUserOrders, updateOrderStatus, createOrder } = await import(
    '../actions/order.actions'
  );
  const { registerUser } = await import('../actions/auth.actions');
  const { createProduct, updateProduct } = await import('../actions/product.actions');
  const { getUserProfile, addAddress, deleteAddress } = await import('../actions/user.actions');
  const {
    ADMIN_WALLET_ADJUSTMENT_MAX_PKR,
    ADMIN_WALLET_SUPER_ADMIN_ONLY_ABOVE_PKR,
  } = await import('../lib/constants');
  const { verifyDeliveryAdminAuth } = await import('../lib/auth-guard');
  const {
    riderLogin,
    createDeliveryPartner,
    updateDeliveryPartner,
    deleteDeliveryPartner,
    getCurrentRiderProfile,
    getRiderAssignments,
    updateRiderAssignmentStatus,
    updateRiderLocation,
  } = await import('../actions/delivery.actions');
  const { createRiderBySuperAdmin } = await import('../app/admin/fleet/actions');
  const { RIDER_COOKIE_NAME, signRiderPayload, verifyRiderToken } = await import('../lib/rider-auth');
  const savedNextAuthSecret = process.env.NEXTAUTH_SECRET;
  const {
    POST: deliveryPartnersPostRoute,
    PATCH: deliveryPartnersPatchRoute,
  } = await import('../app/api/admin/delivery-partners/route');
  const { GET: usersGetRoute, PATCH: usersPatchRoute } = await import('../app/api/admin/users/route');
  const { GET: couponGetRoute, DELETE: couponDeleteRoute } = await import('../app/api/coupons/[id]/route');
  const { POST: notificationsSendRoute } = await import('../app/api/notifications/send/route');
  const { POST: dbQueryPostRoute } = await import('../app/api/db/query/route');
  const { POST: archiveOrderRoute } = await import('../app/api/admin/orders/archive/route');
  const { POST: unarchiveOrderRoute } = await import('../app/api/admin/orders/unarchive/route');
  const { POST: otpVerifyRoute } = await import('../app/api/otp/verify/route');
  const { POST: otpSendRoute } = await import('../app/api/otp/send/route');
  const AdminLayout = (await import('../app/admin/layout')).default;
  const AdminDashboardPage = (await import('../app/admin/page')).default;
  const AdminCustomersPage = (await import('../app/admin/customers/page')).default;
  const AdminNotificationsPage = (await import('../app/admin/notifications/page')).default;
  const DeliveryPartnersPage = (await import('../app/admin/delivery-partners/page')).default;
  const ArchivedOrdersPage = (await import('../app/admin/archived-orders/page')).default;
  const OxShoesAdminPage = (await import('../app/admin/ox-shoes/page')).default;
  const AdminOrderDetailPage = (await import('../app/admin/orders/[id]/page')).default;
  const { User } = await import('../models/User');
  const { AuditLog } = await import('../models/AuditLog');
  const { WalletTransaction } = await import('../models/WalletTransaction');
  const ReactMod = await import('react');
  (globalThis as unknown as { React?: unknown }).React = ReactMod.default ?? ReactMod;
  const { Order } = await import('../models/Order');
  const { Coupon } = await import('../models/Coupon');
  const { Banner } = await import('../models/Banner');
  const { Referral } = await import('../models/Referral');
  const { Notification } = await import('../models/Notification');
  const { DeliveryAssignment } = await import('../models/DeliveryAssignment');
  const { DeliveryPartner } = await import('../models/DeliveryPartner');
  const { DeliveryLog } = await import('../models/DeliveryLog');
  const { RiderLedgerEntry } = await import('../models/RiderLedgerEntry');
  const { Product } = await import('../models/Product');
  const { Category } = await import('../models/Category');
  const { ReturnRequest } = await import('../models/ReturnRequest');
  const { RateLimit } = await import('../models/RateLimit');
  const { MockDb } = await import('../lib/db/mock-store');

  for (const u of syntheticUsers.values()) {
    MockDb.addUser({
      _id: u._id,
      name: u.name,
      email: u.email,
      role: u.role,
      department: u.department,
      permissions: u.permissions,
      isActive: u.isActive,
      isDeleted: u.isDeleted,
      isEmailVerified: true,
      tokenVersion: u.tokenVersion,
    });
  }

  let simulatedReadyState = 1;
  let simulatedTopologyType: 'REPLICA_SET' | 'STANDALONE' = 'REPLICA_SET';
  let txAbortCount = 0;
  let failAuditLogCreate = false;
  let simulateConcurrentRoleConflict = false;
  let simulateUserFindError = false;
  let activeTxUserSnapshot: Map<string, SyntheticUser> | null = null;
  const auditLogsRecorded: Array<Record<string, unknown>> = [];
  const auditLogCreateOptions: Array<Record<string, unknown> | undefined> = [];
  const walletTxRecorded: Array<Record<string, unknown>> = [];
  const userUpdateCalls: Array<{ id: string; update: Record<string, unknown> }> = [];

  function cloneUsersSnapshot(): Map<string, SyntheticUser> {
    const copy = new Map<string, SyntheticUser>();
    for (const [k, v] of syntheticUsers.entries()) {
      copy.set(k, {
        ...v,
        permissions: [...v.permissions],
        addresses: v.addresses ? v.addresses.map((a) => ({ ...a })) : undefined,
      });
    }
    return copy;
  }

  function restoreUsersSnapshot(snap: Map<string, SyntheticUser>): void {
    syntheticUsers.clear();
    for (const [k, v] of snap.entries()) {
      syntheticUsers.set(k, {
        ...v,
        permissions: [...v.permissions],
        addresses: v.addresses ? v.addresses.map((a) => ({ ...a })) : undefined,
      });
    }
  }

  const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
  const origDbDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'db');
  const origStartSession = mongoose.startSession;
  const origUserFindById = User.findById;
  const origUserFindOne = User.findOne;
  const origUserFind = User.find;
  const origUserCount = User.countDocuments;
  const origUserUpdate = User.findByIdAndUpdate;
  const origUserFindOneAndUpdate = User.findOneAndUpdate;
  const origAuditCreate = AuditLog.create;
  const origTxFindOne = WalletTransaction.findOne;
  const origTxFind = WalletTransaction.find;
  const origTxFindOneAndUpdate = WalletTransaction.findOneAndUpdate;
  const origTxCreate = WalletTransaction.create;
  const origOrderFindById = Order.findById;
  const origOrderFindOne = Order.findOne;
  const origOrderFind = Order.find;
  const origOrderCount = Order.countDocuments;
  const origOrderUpdate = Order.findByIdAndUpdate;
  const origOrderFindOneAndUpdate = Order.findOneAndUpdate;
  const origCouponFind = Coupon.find;
  const origCouponFindById = Coupon.findById;
  const origCouponCreate = Coupon.create;
  const origCouponDelete = Coupon.findByIdAndDelete;
  const origBannerFind = Banner.find;
  const origReferralFind = Referral.find;
  const origReferralFindOne = Referral.findOne;
  const origReferralFindOneAndUpdate = Referral.findOneAndUpdate;
  const origReferralCreate = Referral.create;
  const origNotifCreate = Notification.create;
  const origNotifInsertMany = Notification.insertMany;
  const origPartnerFindById = DeliveryPartner.findById;
  const origPartnerFindOne = DeliveryPartner.findOne;
  const origPartnerCreate = DeliveryPartner.create;
  const origPartnerUpdate = DeliveryPartner.findByIdAndUpdate;
  const origAssignFind = DeliveryAssignment.find;
  const origAssignFindById = DeliveryAssignment.findById;
  const origAssignFindOneAndUpdate = DeliveryAssignment.findOneAndUpdate;
  const origLogCreate = DeliveryLog.create;
  const origLedgerFindOne = RiderLedgerEntry.findOne;
  const origLedgerCreate = RiderLedgerEntry.create;
  const origProdCount = Product.countDocuments;
  const origCatCount = Category.countDocuments;
  const origReturnFindOne = ReturnRequest.findOne;
  const origReturnCreate = ReturnRequest.create;
  const origRateLimitFindOneAndUpdate = RateLimit.findOneAndUpdate;

  try {
    process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017/test';
    resetTransactionTopologyCache();

    Object.defineProperty(mongoose.connection, 'readyState', {
      get: () => simulatedReadyState,
      configurable: true,
    });
    Object.defineProperty(mongoose.connection, 'db', {
      get: () => ({
        admin: () => ({
          command: async () =>
            simulatedTopologyType === 'REPLICA_SET'
              ? {
                  setName: 'rs0',
                  logicalSessionTimeoutMinutes: 30,
                  isWritablePrimary: true,
                }
              : {
                  isWritablePrimary: true,
                },
        }),
      }),
      configurable: true,
    });
    mongoose.startSession = (async () => ({
      inTransaction: () => true,
      startTransaction: () => {
        activeTxUserSnapshot = cloneUsersSnapshot();
      },
      commitTransaction: async () => {
        activeTxUserSnapshot = null;
      },
      abortTransaction: async () => {
        txAbortCount++;
        if (activeTxUserSnapshot) {
          restoreUsersSnapshot(activeTxUserSnapshot);
          activeTxUserSnapshot = null;
        }
      },
      endSession: async () => undefined,
    })) as unknown as typeof mongoose.startSession;

    (User as unknown as Record<string, unknown>).findById = (id: string) => {
      const found = syntheticUsers.get(String(id)) || null;
      if (!found) return makeChainQuery(null);
      const doc = {
        ...found,
        addresses: (found.addresses || []).map((addr) => ({ ...addr })),
        save: async function saveSyntheticUser() {
          const target = syntheticUsers.get(found._id);
          if (target) {
            target.addresses = (this.addresses || []).map((addr: Record<string, unknown>) => ({
              _id: addr._id || new Types.ObjectId(),
              ...addr,
            }));
            this.addresses = target.addresses.map((addr) => ({ ...addr }));
          }
          return this;
        },
      };
      return makeChainQuery(doc);
    };
    (User as unknown as Record<string, unknown>).findOne = (filter: Record<string, unknown>) => {
      const target = Array.from(syntheticUsers.values()).find((u) => {
        if (filter._id && String(filter._id) !== u._id) return false;
        if (filter.email && String(filter.email).toLowerCase() !== u.email.toLowerCase()) return false;
        if (filter.isDeleted && typeof filter.isDeleted === 'object' && '$ne' in filter.isDeleted) {
          if (u.isDeleted) return false;
        }
        return true;
      });
      return makeChainQuery(target ? { ...target } : null);
    };
    (User as unknown as Record<string, unknown>).find = (filter: Record<string, unknown> = {}) => {
      if (simulateUserFindError) {
        return {
          select: () => ({
            sort: () => ({
              lean: async () => {
                throw new Error('Internal MongoDB topology failure secret-host-123');
              },
            }),
          }),
        };
      }
      const list = Array.from(syntheticUsers.values()).filter((u) => {
        if (u.isDeleted) return false;
        if (
          filter.role &&
          typeof filter.role === 'object' &&
          '$ne' in (filter.role as Record<string, unknown>) &&
          u.role === (filter.role as { $ne: string }).$ne
        ) {
          return false;
        }
        return true;
      });
      return makeChainQuery(list);
    };
    (User as unknown as Record<string, unknown>).countDocuments = async (filter: Record<string, unknown> = {}) => {
      return Array.from(syntheticUsers.values()).filter((u) => {
        if (filter.role && u.role !== filter.role) return false;
        if (!u.isDeleted && u.isActive) return true;
        return false;
      }).length;
    };
    (User as unknown as Record<string, unknown>).findByIdAndUpdate = (
      id: string,
      update: Record<string, unknown>
    ) => {
      userUpdateCalls.push({ id: String(id), update });
      const u = syntheticUsers.get(String(id));
      if (!u) return makeChainQuery(null);
      const setObj = (update.$set as Record<string, unknown> | undefined) || {};
      const incObj = (update.$inc as Record<string, number> | undefined) || {};
      if ('role' in setObj && setObj.role) u.role = setObj.role as UserRole;
      if ('department' in setObj) u.department = (setObj.department as Department | null) ?? null;
      if ('permissions' in setObj && Array.isArray(setObj.permissions)) {
        u.permissions = [...(setObj.permissions as string[])];
      }
      if (typeof setObj.isActive === 'boolean') u.isActive = setObj.isActive;
      u.tokenVersion += incObj.tokenVersion || 0;
      u.walletBalance = Math.max(0, u.walletBalance + (incObj.walletBalance || 0));
      return makeChainQuery({ ...u });
    };
    (User as unknown as Record<string, unknown>).findOneAndUpdate = (
      filter: Record<string, unknown>,
      update: Record<string, unknown>,
      options?: { returnDocument?: 'before' | 'after' }
    ) => {
      if (simulateConcurrentRoleConflict) {
        return makeChainQuery(null);
      }
      const idStr = String(filter._id || '');
      const u = syntheticUsers.get(idStr);
      if (!u) return makeChainQuery(null);
      if (filter.role !== undefined && u.role !== filter.role) {
        return makeChainQuery(null);
      }
      if (
        filter.isDeleted &&
        typeof filter.isDeleted === 'object' &&
        '$ne' in (filter.isDeleted as Record<string, unknown>) &&
        u.isDeleted === (filter.isDeleted as { $ne: boolean }).$ne
      ) {
        return makeChainQuery(null);
      }
      if (
        filter.walletBalance &&
        typeof filter.walletBalance === 'object' &&
        '$gte' in (filter.walletBalance as Record<string, number>)
      ) {
        const minReq = (filter.walletBalance as { $gte: number }).$gte;
        if (u.walletBalance < minReq) return makeChainQuery(null);
      }
      const beforeDoc: SyntheticUser = {
        ...u,
        permissions: [...u.permissions],
        addresses: u.addresses ? u.addresses.map((a) => ({ ...a })) : undefined,
      };
      userUpdateCalls.push({ id: idStr, update });
      const setObj = (update.$set as Record<string, unknown> | undefined) || {};
      const incObj = (update.$inc as Record<string, number> | undefined) || {};
      if ('role' in setObj && setObj.role) u.role = setObj.role as UserRole;
      if ('department' in setObj) u.department = (setObj.department as Department | null) ?? null;
      if ('permissions' in setObj && Array.isArray(setObj.permissions)) {
        u.permissions = [...(setObj.permissions as string[])];
      }
      if (typeof setObj.isActive === 'boolean') u.isActive = setObj.isActive;
      u.tokenVersion += incObj.tokenVersion || 0;
      u.walletBalance = Math.max(0, u.walletBalance + (incObj.walletBalance || 0));
      u.updatedAt = new Date().toISOString();
      if (options?.returnDocument === 'before') {
        return makeChainQuery(beforeDoc);
      }
      return makeChainQuery({ ...u });
    };

    (AuditLog as unknown as Record<string, unknown>).create = async (
      docs: Array<Record<string, unknown>> | Record<string, unknown>,
      options?: Record<string, unknown>
    ) => {
      if (failAuditLogCreate) {
        throw new Error('Simulated AuditLog write failure');
      }
      const firstDoc = Array.isArray(docs) ? (docs[0] || {}) : docs;
      const item = { _id: new Types.ObjectId(), ...firstDoc };
      auditLogsRecorded.push(firstDoc);
      auditLogCreateOptions.push(options);
      return Array.isArray(docs) ? [item] : item;
    };

    (WalletTransaction as unknown as Record<string, unknown>).findOne = () => makeChainQuery(null);
    (WalletTransaction as unknown as Record<string, unknown>).find = () => makeChainQuery([]);
    (WalletTransaction as unknown as Record<string, unknown>).findOneAndUpdate = () => makeChainQuery(null);
    (WalletTransaction as unknown as Record<string, unknown>).create = async (
      docs: Array<Record<string, unknown>> | Record<string, unknown>
    ) => {
      const firstDoc = Array.isArray(docs) ? (docs[0] || {}) : docs;
      const item = { _id: new Types.ObjectId(), ...firstDoc };
      walletTxRecorded.push(item);
      return Array.isArray(docs) ? [item] : item;
    };

    const mockOrderObj = {
      _id: new Types.ObjectId(IDS.orderId),
      orderNumber: 'OX-2026-0001',
      userId: new Types.ObjectId(IDS.otherCustomer),
      totalAmount: 4500,
      status: OrderStatus.PROCESSING,
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      archived: false,
      shippingAddress: { fullName: 'Customer Two', city: 'Lahore' },
      createdAt: new Date(),
    };
    const mockCustomerOrderObj = {
      _id: new Types.ObjectId(IDS.customerOrderId),
      orderNumber: 'OX-2026-0002',
      userId: new Types.ObjectId(IDS.customer),
      totalAmount: 3200,
      status: OrderStatus.CONFIRMED,
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      archived: false,
      shippingAddress: { fullName: 'Customer One', city: 'Peshawar' },
      createdAt: new Date(),
    };
    const mockDeliveredCustOrderObj = {
      _id: new Types.ObjectId(),
      orderNumber: 'OX-2026-0003',
      userId: new Types.ObjectId(IDS.customer),
      totalAmount: 3200,
      status: OrderStatus.DELIVERED,
      deliveredAt: new Date(),
      updatedAt: new Date(),
      paymentMethod: 'cod',
      paymentStatus: 'paid',
      orderItems: [{ _id: new Types.ObjectId() }],
    };
    const mockDeliveredOtherOrderObj = {
      _id: new Types.ObjectId(),
      orderNumber: 'OX-2026-0004',
      userId: new Types.ObjectId(IDS.otherCustomer),
      totalAmount: 4500,
      status: OrderStatus.DELIVERED,
      deliveredAt: new Date(),
      updatedAt: new Date(),
      paymentMethod: 'cod',
      paymentStatus: 'paid',
      orderItems: [{ _id: new Types.ObjectId() }],
    };
    const mockDeliveredGuestOrderObj = {
      _id: new Types.ObjectId(),
      orderNumber: 'OX-2026-0005',
      userId: null,
      guestEmail: 'guest-verified@oxshoes.pk',
      totalAmount: 3800,
      status: OrderStatus.DELIVERED,
      deliveredAt: new Date(),
      updatedAt: new Date(),
      paymentMethod: 'cod',
      paymentStatus: 'paid',
      orderItems: [{ _id: new Types.ObjectId() }],
    };
    (Order as unknown as Record<string, unknown>).findById = (id: string) => {
      if (String(id) === IDS.orderId) return makeChainQuery({ ...mockOrderObj });
      if (String(id) === IDS.customerOrderId) return makeChainQuery({ ...mockCustomerOrderObj });
      return makeChainQuery(null);
    };
    (Order as unknown as Record<string, unknown>).findOne = (filter: Record<string, unknown> = {}) => {
      if (filter.orderNumber === 'OX-2026-0003') return makeChainQuery({ ...mockDeliveredCustOrderObj });
      if (filter.orderNumber === 'OX-2026-0004') return makeChainQuery({ ...mockDeliveredOtherOrderObj });
      if (filter.orderNumber === 'OX-2026-0005') return makeChainQuery({ ...mockDeliveredGuestOrderObj });
      return makeChainQuery({ ...mockOrderObj });
    };
    const createdReturnPayloads: Array<Record<string, unknown>> = [];
    (ReturnRequest as unknown as Record<string, unknown>).findOne = () => makeChainQuery(null);
    (ReturnRequest as unknown as Record<string, unknown>).create = async (doc: Record<string, unknown>) => {
      createdReturnPayloads.push(doc);
      return {
        _id: new Types.ObjectId(),
        ...doc,
      };
    };
    (Order as unknown as Record<string, unknown>).find = (filter: Record<string, unknown> = {}) => {
      const allOrders = [mockOrderObj, mockCustomerOrderObj];
      if (filter.userId) {
        return makeChainQuery(allOrders.filter((o) => String(o.userId) === String(filter.userId)));
      }
      return makeChainQuery(allOrders);
    };
    (Order as unknown as Record<string, unknown>).countDocuments = async () => 2;
    (Order as unknown as Record<string, unknown>).findByIdAndUpdate = (id: string) =>
      makeChainQuery(String(id) === IDS.orderId ? { ...mockOrderObj } : null);
    (Order as unknown as Record<string, unknown>).findOneAndUpdate = (
      filter: Record<string, unknown> = {}
    ) => makeChainQuery(String(filter._id) === IDS.orderId ? { ...mockOrderObj } : null);

    (Coupon as unknown as Record<string, unknown>).find = () => makeChainQuery([]);
    (Coupon as unknown as Record<string, unknown>).findById = (id: string) =>
      makeChainQuery(String(id) === IDS.couponId ? { _id: IDS.couponId, code: 'EID10' } : null);
    (Coupon as unknown as Record<string, unknown>).create = async (
      docs: Array<Record<string, unknown>> | Record<string, unknown>
    ) => {
      const firstDoc = Array.isArray(docs) ? (docs[0] || {}) : docs;
      const item = { _id: new Types.ObjectId(), ...firstDoc };
      return Array.isArray(docs) ? [item] : item;
    };
    (Coupon as unknown as Record<string, unknown>).findByIdAndDelete = (id: string) =>
      makeChainQuery(String(id) === IDS.couponId ? { _id: IDS.couponId, code: 'EID10' } : null);
    (Banner as unknown as Record<string, unknown>).find = () => makeChainQuery([]);

    const mockReferralDoc = {
      _id: new Types.ObjectId(IDS.referralId),
      referrerId: new Types.ObjectId(IDS.customer),
      refereeId: new Types.ObjectId(IDS.otherCustomer),
      orderId: new Types.ObjectId(IDS.orderId),
      rewardAmount: 200,
      status: ReferralStatus.PENDING,
      save: async function saveRefMock() {
        return this;
      },
    };
    (Referral as unknown as Record<string, unknown>).find = () => makeChainQuery([]);
    (Referral as unknown as Record<string, unknown>).findOne = (filter: Record<string, unknown> = {}) => {
      if (filter.status === ReferralStatus.APPROVED) return makeChainQuery(null);
      if (filter.orderId) return makeChainQuery({ ...mockReferralDoc });
      return makeChainQuery(null);
    };
    (Referral as unknown as Record<string, unknown>).findOneAndUpdate = () =>
      makeChainQuery({ ...mockReferralDoc, status: ReferralStatus.APPROVED });
    (Referral as unknown as Record<string, unknown>).create = async (
      docs: Array<Record<string, unknown>> | Record<string, unknown>
    ) => {
      const firstDoc = Array.isArray(docs) ? (docs[0] || {}) : docs;
      const item = { _id: new Types.ObjectId(), ...firstDoc };
      return Array.isArray(docs) ? [item] : item;
    };

    (Notification as unknown as Record<string, unknown>).create = async (doc: Record<string, unknown>) => ({
      _id: new Types.ObjectId(),
      ...doc,
    });
    (Notification as unknown as Record<string, unknown>).insertMany = async (docs: Array<Record<string, unknown>>) => docs;

    const mockRateLimits = new Map<string, { count: number; resetAt: Date; expiresAt: Date }>();
    let simulateRateLimitUnavailable = false;
    (RateLimit as unknown as Record<string, unknown>).findOneAndUpdate = (
      filter: Record<string, unknown> = {},
      update: Record<string, unknown> = {}
    ) => {
      if (simulateRateLimitUnavailable) {
        throw new Error('Simulated RateLimit collection unavailable');
      }
      const key = String(filter.key || '');
      const existing = mockRateLimits.get(key);
      const now = new Date();
      if (filter.resetAt && typeof filter.resetAt === 'object' && '$gt' in (filter.resetAt as Record<string, unknown>)) {
        if (existing && existing.resetAt.getTime() > now.getTime()) {
          const incVal = ((update.$inc as Record<string, number> | undefined)?.count) || 0;
          existing.count += incVal;
          return makeChainQuery({ key, count: existing.count, resetAt: existing.resetAt });
        }
        return makeChainQuery(null);
      }
      if (Array.isArray(filter.$or)) {
        if (!existing || existing.resetAt.getTime() <= now.getTime()) {
          const setObj = (update.$set as Record<string, unknown>) || {};
          const next = {
            count: Number(setObj.count ?? 1),
            resetAt: (setObj.resetAt as Date) || new Date(Date.now() + 900000),
            expiresAt: (setObj.expiresAt as Date) || new Date(Date.now() + 900000),
          };
          mockRateLimits.set(key, next);
          return makeChainQuery({ key, ...next });
        }
        return makeChainQuery(null);
      }
      return makeChainQuery(null);
    };

    const mockPartnerState = {
      name: 'Active Fleet Rider',
      phone: '03001234567',
      cnic: '17301-0000000-1',
      bikeNumber: 'KPK-1234',
      area: 'City Center',
      city: 'Peshawar',
      photo: '',
      password: 'InitialRiderPass1',
      status: DeliveryPartnerStatus.ACTIVE as DeliveryPartnerStatus,
      isDeleted: false,
      tokenVersion: 0,
    };
    const buildPartnerDoc = () => {
      const doc: Record<string, unknown> = {
        _id: new Types.ObjectId(IDS.partnerId),
        ...mockPartnerState,
        comparePassword: async (cand: string) => cand === mockPartnerState.password,
        toObject: () => ({
          _id: new Types.ObjectId(IDS.partnerId),
          ...mockPartnerState,
        }),
        save: async () => {
          mockPartnerState.name = String(doc.name ?? mockPartnerState.name);
          mockPartnerState.phone = String(doc.phone ?? mockPartnerState.phone);
          mockPartnerState.cnic = String(doc.cnic ?? mockPartnerState.cnic);
          mockPartnerState.bikeNumber = String(doc.bikeNumber ?? mockPartnerState.bikeNumber);
          mockPartnerState.area = String(doc.area ?? mockPartnerState.area);
          mockPartnerState.city = String(doc.city ?? mockPartnerState.city);
          mockPartnerState.photo = String(doc.photo ?? mockPartnerState.photo);
          mockPartnerState.password = String(doc.password ?? mockPartnerState.password);
          mockPartnerState.status = doc.status as DeliveryPartnerStatus;
          mockPartnerState.isDeleted = Boolean(doc.isDeleted);
          mockPartnerState.tokenVersion =
            typeof doc.tokenVersion === 'number' ? doc.tokenVersion : mockPartnerState.tokenVersion;
          return doc;
        },
      };
      return doc;
    };

    const syntheticCreatedPartners = new Map<string, Record<string, unknown>>();
    const syntheticLedgerEntries: Array<Record<string, unknown>> = [];

    (DeliveryPartner as unknown as Record<string, unknown>).findById = (id: string) => {
      const idStr = String(id);
      if (idStr === IDS.partnerId) return makeChainQuery(buildPartnerDoc());
      return makeChainQuery(syntheticCreatedPartners.get(idStr) ?? null);
    };
    (DeliveryPartner as unknown as Record<string, unknown>).findOne = (filter: Record<string, unknown> = {}) => {
      const idFilter = filter._id;
      const matchesId =
        idFilter && typeof idFilter === 'object' && '$ne' in (idFilter as Record<string, unknown>)
          ? String((idFilter as Record<string, unknown>).$ne) !== IDS.partnerId
          : idFilter !== undefined
            ? String(idFilter) === IDS.partnerId
            : true;
      const matchesPhone = filter.phone !== undefined ? String(filter.phone) === mockPartnerState.phone : true;
      const matchesDeleted =
        filter.isDeleted === undefined ? !mockPartnerState.isDeleted : filter.isDeleted === false && !mockPartnerState.isDeleted;
      if (matchesId && matchesPhone && matchesDeleted) {
        return makeChainQuery(buildPartnerDoc());
      }
      return makeChainQuery(null);
    };
    (DeliveryPartner as unknown as Record<string, unknown>).create = async (
      input: Record<string, unknown> | Array<Record<string, unknown>>
    ) => {
      const wrapOne = (doc: Record<string, unknown>) => {
        const createdId = new Types.ObjectId();
        const created: Record<string, unknown> = {
          _id: createdId,
          walletBalance: 0,
          codCollectedBalance: 0,
          tokenVersion: 0,
          isDeleted: false,
          ...doc,
        };
        const wrapped = {
          ...created,
          toObject: () => ({ ...created }),
        };
        syntheticCreatedPartners.set(createdId.toString(), wrapped);
        return wrapped;
      };
      return Array.isArray(input) ? input.map((d) => wrapOne(d)) : wrapOne(input);
    };
    (DeliveryPartner as unknown as Record<string, unknown>).findByIdAndUpdate = async () => ({ _id: IDS.partnerId });

    (RiderLedgerEntry as unknown as Record<string, unknown>).findOne = (
      filter: Record<string, unknown> = {}
    ) => {
      const found = syntheticLedgerEntries.find((entry) => {
        if (filter.partnerId !== undefined && String(entry.partnerId) !== String(filter.partnerId)) return false;
        if (filter.bucket !== undefined && entry.bucket !== filter.bucket) return false;
        const entryTypeFilter = filter.entryType;
        if (entryTypeFilter && typeof entryTypeFilter === 'object' && '$ne' in (entryTypeFilter as Record<string, unknown>)) {
          if (entry.entryType === (entryTypeFilter as Record<string, unknown>).$ne) return false;
        } else if (entryTypeFilter !== undefined && entry.entryType !== entryTypeFilter) {
          return false;
        }
        return true;
      });
      return makeChainQuery(found ?? null);
    };
    (RiderLedgerEntry as unknown as Record<string, unknown>).create = async (
      input: Record<string, unknown> | Array<Record<string, unknown>>
    ) => {
      const wrapLedger = (doc: Record<string, unknown>) => {
        const created: Record<string, unknown> = {
          _id: new Types.ObjectId(),
          createdAt: new Date(),
          ...doc,
        };
        syntheticLedgerEntries.push(created);
        return {
          ...created,
          toObject: () => ({ ...created }),
        };
      };
      return Array.isArray(input) ? input.map((d) => wrapLedger(d)) : wrapLedger(input);
    };

    const mockAssignmentDoc = {
      _id: new Types.ObjectId(IDS.assignmentId),
      orderId: new Types.ObjectId(IDS.orderId),
      partnerId: new Types.ObjectId(IDS.partnerId),
      status: DeliveryAssignmentStatus.ASSIGNED,
      codCollected: false,
      save: async function saveMock() {
        return this;
      },
      toObject: function toObjMock() {
        return {
          _id: this._id,
          orderId: this.orderId,
          partnerId: this.partnerId,
          status: this.status,
        };
      },
    };
    (DeliveryAssignment as unknown as Record<string, unknown>).find = () => makeChainQuery([mockAssignmentDoc]);
    (DeliveryAssignment as unknown as Record<string, unknown>).findById = (id: string) =>
      makeChainQuery(String(id) === IDS.assignmentId ? { ...mockAssignmentDoc } : null);
    (DeliveryAssignment as unknown as Record<string, unknown>).findOneAndUpdate = (
      filter: Record<string, unknown> = {},
      update: Record<string, unknown> = {}
    ) => {
      if (filter._id !== undefined && String(filter._id) !== IDS.assignmentId) {
        return makeChainQuery(null);
      }
      if (filter.partnerId !== undefined && String(filter.partnerId) !== IDS.partnerId) {
        return makeChainQuery(null);
      }
      const setPayload =
        update && typeof update.$set === 'object' && update.$set !== null
          ? (update.$set as Record<string, unknown>)
          : {};
      const updatedDoc = {
        ...mockAssignmentDoc,
        ...setPayload,
        toObject: function toObjUpdatedMock() {
          return {
            _id: this._id,
            orderId: this.orderId,
            partnerId: this.partnerId,
            status: this.status,
          };
        },
      };
      return makeChainQuery(updatedDoc);
    };
    (DeliveryLog as unknown as Record<string, unknown>).create = async (d: Record<string, unknown>) => d;

    (Product as unknown as Record<string, unknown>).countDocuments = async () => 22;
    (Category as unknown as Record<string, unknown>).countDocuments = async () => 5;

    /* ------------------------------------------------------------------------
       SUITE 1: CENTRALIZED GUARDS (LIVE DB ROLE & FAIL-CLOSED)
       ------------------------------------------------------------------------ */
    console.log('--- Suite 1: Centralized Guards (16 Actor States + Missing Scope Fail-Closed) ---');
    currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
    assert(!(await verifyDepartmentAuth({})).authorized, 'verifyDepartmentAuth({}) fails closed');
    assert(
      !(await verifyDepartmentAuth({ allowElevatedAdmin: true })).authorized,
      'verifyDepartmentAuth({ allowElevatedAdmin: true }) fails closed without department/permission'
    );
    assert(
      !(await verifyDepartmentAuth({ requiredDepartment: Department.ORDERS })).authorized,
      'verifyDepartmentAuth missing requiredPermission fails closed'
    );
    assert(
      !(await verifyDepartmentAuth({ requiredPermission: 'orders:read' })).authorized,
      'verifyDepartmentAuth missing requiredDepartment fails closed'
    );

    for (const actor of ACTORS) {
      currentSession = actor.session;
      const elev = await verifyElevatedAdminAuth();
      const cons = await verifyAdminConsoleAuth();
      const superRes = await verifySuperAdminAuth();
      const deptRes = await verifyDepartmentAuth({
        requiredDepartment: Department.ORDERS,
        requiredPermission: 'orders:read',
      });

      assert(
        elev.authorized === actor.isElevated,
        `verifyElevatedAdminAuth [${actor.label}] -> ${actor.isElevated}`,
        `got ${elev.authorized} (${elev.error || 'ok'})`
      );
      assert(
        cons.authorized === actor.isConsoleAllowed,
        `verifyAdminConsoleAuth [${actor.label}] -> ${actor.isConsoleAllowed}`,
        `got ${cons.authorized} (${cons.error || 'ok'})`
      );

      const expectedSuper = actor.label === 'super_admin';
      assert(
        superRes.authorized === expectedSuper,
        `verifySuperAdminAuth [${actor.label}] -> ${expectedSuper}`
      );

      const expectedOrdersRead =
        actor.isElevated || actor.label === 'manager_orders' || actor.label === 'stale_claim_superadmin_for_manager';
      assert(
        deptRes.authorized === expectedOrdersRead,
        `verifyDepartmentAuth(ORDERS, orders:read) [${actor.label}] -> ${expectedOrdersRead}`
      );
    }

    /* ------------------------------------------------------------------------
       SUITE 2: WALLET & REFERRAL RBAC + AUDIT LOG + INTERNAL CALLERS
       ------------------------------------------------------------------------ */
    console.log('\n--- Suite 2: Wallet & Referral Server Actions Matrix + AuditLog + Internal Callers ---');
    assert(
      !('addCredit' in walletActionsModule) && !('deductCredit' in walletActionsModule),
      'addCredit and deductCredit are removed from actions/wallet.actions.ts (all admin mutations go through adminAdjustWallet)'
    );

    for (const actor of ACTORS) {
      currentSession = actor.session;
      const adjRes = await adminAdjustWallet(IDS.customer, 150, 'credit', 'Support goodwill credit');
      const overviewRes = await getAllWalletOverviewAdmin();
      const crossBalRes = await getWalletBalance(IDS.otherCustomer);
      const crossTxRes = await getWalletTransactions(IDS.otherCustomer);

      const compRefRes = await completeReferral(IDS.otherCustomer, IDS.orderId);
      const allRefRes = await getAllReferralsAdmin();
      const appRefRes = await approveReferral(IDS.orderId);
      const canRefRes = await cancelReferral(IDS.orderId);
      const crossLinkRes = await generateMyReferralLink(IDS.otherCustomer);
      const crossMyRefRes = await getMyReferrals(IDS.otherCustomer);
      const crossWalletRes = await getMyWallet(IDS.otherCustomer);

      assert(
        adjRes.success === actor.isElevated &&
          overviewRes.success === actor.isElevated &&
          crossBalRes.success === actor.isElevated &&
          crossTxRes.success === actor.isElevated,
        `Wallet actions [${actor.label}] -> elevated=${actor.isElevated}`
      );

      assert(
        compRefRes.success === actor.isElevated &&
          allRefRes.success === actor.isElevated &&
          (actor.isElevated ? true : !appRefRes.success && (appRefRes.error || '').includes('Unauthorized')) &&
          canRefRes.success === actor.isElevated &&
          crossLinkRes.success === actor.isElevated &&
          crossMyRefRes.success === actor.isElevated &&
          crossWalletRes.success === actor.isElevated,
        `Referral actions [${actor.label}] -> elevated=${actor.isElevated}`
      );
    }

    currentSession = { user: { id: IDS.customer, role: UserRole.CUSTOMER } };
    const selfWalletBal = await getWalletBalance();
    const selfWalletTxs = await getWalletTransactions();
    const selfReferrals = await getMyReferrals();
    const selfReferralLink = await generateMyReferralLink();
    const selfWalletFull = await getMyWallet();
    assert(
      selfWalletBal.success &&
        selfWalletTxs.success &&
        selfReferrals.success &&
        selfReferralLink.success &&
        (selfReferralLink.data?.code || '') === 'CUST01' &&
        selfWalletFull.success,
      'Customer can read own wallet balance, transactions, referrals, referral link, and full wallet summary'
    );

    const lastAudit = auditLogsRecorded[auditLogsRecorded.length - 1];
    const lastAuditOpts = auditLogCreateOptions[auditLogCreateOptions.length - 1];
    assert(
      auditLogsRecorded.length >= 2 &&
        lastAudit?.action === 'ADMIN_WALLET_CREDIT' &&
        lastAudit?.entity === 'User' &&
        String(lastAudit?.entityId) === IDS.customer &&
        String(lastAudit?.adminId) === IDS.superAdmin &&
        Boolean(lastAuditOpts?.session) &&
        typeof (lastAudit?.changes as { after?: { reason?: string } })?.after?.reason === 'string',
      'adminAdjustWallet wrote AuditLog entry with before/after snapshot, adminId, and active session'
    );

    // Verify adminAdjustWallet fails closed when AuditLog write fails (both Replica Set abort & Standalone rollback)
    currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
    const abortsBeforeAuditFail = txAbortCount;
    failAuditLogCreate = true;
    const txAuditFailRes = await adminAdjustWallet(IDS.customer, 250, 'credit', 'Audit failure tx test');
    failAuditLogCreate = false;
    assert(
      txAuditFailRes.success === false && txAbortCount > abortsBeforeAuditFail,
      'adminAdjustWallet fails closed & aborts transaction when AuditLog.create rejects'
    );

    // Standalone fallback compensating rollback test (non-production)
    simulatedTopologyType = 'STANDALONE';
    resetTransactionTopologyCache();
    const custBalBeforeStandalone = syntheticUsers.get(IDS.customer)!.walletBalance;
    failAuditLogCreate = true;
    const standaloneAuditFailRes = await adminAdjustWallet(
      IDS.customer,
      300,
      'credit',
      'Audit failure standalone test'
    );
    failAuditLogCreate = false;
    const custBalAfterStandalone = syntheticUsers.get(IDS.customer)!.walletBalance;
    simulatedTopologyType = 'REPLICA_SET';
    resetTransactionTopologyCache();
    assert(
      standaloneAuditFailRes.success === false && custBalAfterStandalone === custBalBeforeStandalone,
      'adminAdjustWallet standalone fallback compensates wallet balance & fails closed on AuditLog failure'
    );

    // Production standalone mode MUST fail closed (no standalone fallback or rollback path allowed)
    assert(
      ADMIN_WALLET_ADJUSTMENT_MAX_PKR === 100_000 &&
        ADMIN_WALLET_SUPER_ADMIN_ONLY_ABOVE_PKR === ADMIN_WALLET_ADJUSTMENT_MAX_PKR,
      'Named wallet adjustment cap and SUPER_ADMIN-only threshold constants default to PKR 100,000'
    );
    const custBalBeforeProdStandalone = syntheticUsers.get(IDS.customer)!.walletBalance;
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    simulatedTopologyType = 'STANDALONE';
    resetTransactionTopologyCache();
    currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
    const prodStandaloneWalletRes = await adminAdjustWallet(
      IDS.customer,
      200,
      'credit',
      'Production standalone fail closed check'
    );
    (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
    simulatedTopologyType = 'REPLICA_SET';
    resetTransactionTopologyCache();
    const custBalAfterProdStandalone = syntheticUsers.get(IDS.customer)!.walletBalance;
    assert(
      prodStandaloneWalletRes.success === false &&
        prodStandaloneWalletRes.error ===
          'Transaction service unavailable. Financial operation was not applied; please retry when the database replica set is available.' &&
        !/SINGLE|STANDALONE|27017|mongodb|10\.|127\./i.test(prodStandaloneWalletRes.error) &&
        custBalAfterProdStandalone === custBalBeforeProdStandalone,
      'adminAdjustWallet refuses standalone fallback in NODE_ENV=production without modifying wallet balance or leaking internal transaction errors'
    );

    currentSession = null;
    const intCredit = await addCreditInternal(IDS.customer, 75, 'Internal refund', 'INT-REF-1');
    const intDeduct = await deductCreditInternal(IDS.customer, 25, 'Internal checkout', 'INT-DED-1');
    const intComplete = await completeReferralInternal(IDS.otherCustomer, IDS.orderId);
    const intCancel = await cancelReferralInternal(IDS.orderId);
    assert(
      intCredit.success &&
        typeof intCredit.data?.balanceBefore === 'number' &&
        intDeduct.success &&
        typeof intDeduct.data?.balanceBefore === 'number' &&
        typeof intComplete.success === 'boolean' &&
        intCancel.success,
      'Internal wallet/referral helpers operate cleanly without NextAuth session and return real balanceBefore'
    );

    // adminAdjustWallet hardening: self-adjustment, min 1 PKR, <=2 decimals, reason max 200, UUID ref, real balanceBefore, overdraft block
    currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
    const selfAdjustRes = await adminAdjustWallet(IDS.superAdmin, 100, 'credit', 'Self credit');
    const belowMinRes = await adminAdjustWallet(IDS.customer, 0.5, 'credit', 'Too small');
    const threeDecimalRes = await adminAdjustWallet(IDS.customer, 10.123, 'credit', 'Too many decimals');
    const longReasonRes = await adminAdjustWallet(IDS.customer, 50, 'credit', 'x'.repeat(201));
    assert(
      !selfAdjustRes.success &&
        (selfAdjustRes.error || '').includes('own wallet') &&
        !belowMinRes.success &&
        !threeDecimalRes.success &&
        !longReasonRes.success,
      'adminAdjustWallet rejects self-adjustment, amounts < PKR 1, >2 decimal places, and reasons > 200 chars'
    );

    const balBeforeDecimalCredit = syntheticUsers.get(IDS.customer)!.walletBalance;
    const decimalCreditRes = await adminAdjustWallet(IDS.customer, 10.25, 'credit', 'x'.repeat(200));
    const decimalAudit = auditLogsRecorded[auditLogsRecorded.length - 1];
    const decimalAuditAfter = decimalAudit?.changes as
      | { before?: { walletBalance?: number }; after?: { walletBalance?: number; referenceId?: string } }
      | undefined;
    const balAfterCredit = syntheticUsers.get(IDS.customer)!.walletBalance;

    const debitAuditRes = await adminAdjustWallet(IDS.customer, 10.25, 'debit', 'Exact debit check');
    const debitAudit = auditLogsRecorded[auditLogsRecorded.length - 1];
    const debitAuditChanges = debitAudit?.changes as
      | { before?: { walletBalance?: number }; after?: { walletBalance?: number; referenceId?: string } }
      | undefined;

    const uuidRefRegex = /^ADJ-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    assert(
      decimalCreditRes.success &&
        decimalAuditAfter?.before?.walletBalance === balBeforeDecimalCredit &&
        decimalAuditAfter?.after?.walletBalance === balBeforeDecimalCredit + 10.25 &&
        uuidRefRegex.test(decimalAuditAfter?.after?.referenceId || '') &&
        debitAuditRes.success &&
        debitAuditChanges?.before?.walletBalance === balAfterCredit &&
        debitAuditChanges?.after?.walletBalance === balAfterCredit - 10.25 &&
        uuidRefRegex.test(debitAuditChanges?.after?.referenceId || ''),
      'adminAdjustWallet accepts 2-decimal amounts & 200-char reasons, uses UUID referenceId, and records exact real balanceBefore in AuditLog'
    );

    const balBeforeOverdraft = syntheticUsers.get(IDS.customer)!.walletBalance;
    const overdraftRes = await deductCreditInternal(
      IDS.customer,
      balBeforeOverdraft + 1000,
      'Overdraft test',
      'INT-OVERDRAFT-1'
    );
    assert(
      !overdraftRes.success &&
        (overdraftRes.error || '').includes('Insufficient wallet balance') &&
        syntheticUsers.get(IDS.customer)!.walletBalance === balBeforeOverdraft,
      'deductCreditInternal rejects debits above wallet balance without mutating balance'
    );

    // Task 1: Wallet adjustment target-role & account availability rules (DB transaction + MockDb)
    const tempSecondAdminId = '670000000000000000000099';
    const tempInactiveCustId = '670000000000000000000098';
    const tempDeletedCustId = '670000000000000000000097';
    const missingTargetId = '670000000000000000000096';
    const savedWalletSnapshots = new Map<string, number>([
      [IDS.customer, syntheticUsers.get(IDS.customer)!.walletBalance],
      [IDS.secondSuperAdmin, syntheticUsers.get(IDS.secondSuperAdmin)!.walletBalance],
      [IDS.mgrOrders, syntheticUsers.get(IDS.mgrOrders)!.walletBalance],
      [IDS.rider, syntheticUsers.get(IDS.rider)!.walletBalance],
    ]);
    syntheticUsers.set(tempSecondAdminId, {
      _id: tempSecondAdminId,
      name: 'Second Admin',
      email: 'admin2@oxshoes.pk',
      role: UserRole.ADMIN,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: false,
      walletBalance: 0,
      tokenVersion: 1,
    });
    syntheticUsers.set(tempInactiveCustId, {
      _id: tempInactiveCustId,
      name: 'Inactive Customer',
      email: 'inactive-cust@oxshoes.pk',
      role: UserRole.CUSTOMER,
      department: null,
      permissions: [],
      isActive: false,
      isDeleted: false,
      walletBalance: 100,
      tokenVersion: 1,
    });
    syntheticUsers.set(tempDeletedCustId, {
      _id: tempDeletedCustId,
      name: 'Deleted Customer',
      email: 'deleted-cust@oxshoes.pk',
      role: UserRole.CUSTOMER,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: true,
      walletBalance: 100,
      tokenVersion: 1,
    });
    MockDb.addUser({
      _id: tempSecondAdminId,
      name: 'Second Admin',
      email: 'admin2@oxshoes.pk',
      role: UserRole.ADMIN,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: false,
      isEmailVerified: true,
      tokenVersion: 1,
    });
    MockDb.addUser({
      _id: tempInactiveCustId,
      name: 'Inactive Customer',
      email: 'inactive-cust@oxshoes.pk',
      role: UserRole.CUSTOMER,
      department: null,
      permissions: [],
      isActive: false,
      isDeleted: false,
      isEmailVerified: true,
      tokenVersion: 1,
    });
    MockDb.addUser({
      _id: tempDeletedCustId,
      name: 'Deleted Customer',
      email: 'deleted-cust@oxshoes.pk',
      role: UserRole.CUSTOMER,
      department: null,
      permissions: [],
      isActive: true,
      isDeleted: true,
      isEmailVerified: true,
      tokenVersion: 1,
    });

    const savedMongoUriForWalletMock = process.env.MONGODB_URI;
    try {
      // DB transaction mode: ADMIN may adjust active CUSTOMER only
      currentSession = { user: { id: IDS.admin, role: UserRole.ADMIN } };
      const adminToCustomerRes = await adminAdjustWallet(IDS.customer, 50, 'credit', 'Admin to customer test');
      const auditsAfterAdminSuccess = auditLogsRecorded.length;

      const adminToSecondAdminRes = await adminAdjustWallet(tempSecondAdminId, 50, 'credit', 'Admin to admin');
      const adminToSuperAdminRes = await adminAdjustWallet(IDS.superAdmin, 50, 'credit', 'Admin to super admin');
      const adminToManagerRes = await adminAdjustWallet(IDS.mgrOrders, 50, 'credit', 'Admin to manager');
      const adminToRiderRes = await adminAdjustWallet(IDS.rider, 50, 'credit', 'Admin to rider');

      assert(
        adminToCustomerRes.success &&
          !adminToSecondAdminRes.success &&
          adminToSecondAdminRes.error === 'Unauthorized: Administrators may only adjust customer wallets.' &&
          !adminToSuperAdminRes.success &&
          adminToSuperAdminRes.error === 'Unauthorized: Administrators may only adjust customer wallets.' &&
          !adminToManagerRes.success &&
          adminToManagerRes.error === 'Unauthorized: Administrators may only adjust customer wallets.' &&
          !adminToRiderRes.success &&
          adminToRiderRes.error === 'Unauthorized: Administrators may only adjust customer wallets.' &&
          auditLogsRecorded.length === auditsAfterAdminSuccess,
        'DB mode: ADMIN may adjust CUSTOMER wallets only and is blocked from ADMIN/SUPER_ADMIN/MANAGER/RIDER wallets'
      );

      // DB transaction mode: SUPER_ADMIN may adjust any active non-deleted user except self
      currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
      const superToCustomerRes = await adminAdjustWallet(IDS.customer, 25, 'credit', 'Super to customer');
      const superToAdminRes = await adminAdjustWallet(tempSecondAdminId, 25, 'credit', 'Super to admin');
      const superToManagerRes = await adminAdjustWallet(IDS.mgrOrders, 25, 'credit', 'Super to manager');
      const superToRiderRes = await adminAdjustWallet(IDS.rider, 25, 'credit', 'Super to rider');
      const superToOtherSuperRes = await adminAdjustWallet(IDS.secondSuperAdmin, 25, 'credit', 'Super to super');
      const superToSelfRes = await adminAdjustWallet(IDS.superAdmin, 25, 'credit', 'Super to self');

      assert(
        superToCustomerRes.success &&
          superToAdminRes.success &&
          superToManagerRes.success &&
          superToRiderRes.success &&
          superToOtherSuperRes.success &&
          !superToSelfRes.success,
        'DB mode: SUPER_ADMIN may adjust any active non-deleted user (CUSTOMER/ADMIN/MANAGER/RIDER/other SUPER_ADMIN) except self'
      );

      // DB transaction mode: missing, deleted, or inactive targets rejected with identical generic message
      const auditsBeforeUnavailable = auditLogsRecorded.length;
      const superMissingRes = await adminAdjustWallet(missingTargetId, 25, 'credit', 'Missing target');
      const superDeletedAdminRes = await adminAdjustWallet(IDS.deletedSuperAdmin, 25, 'credit', 'Deleted target');
      const superDeletedCustRes = await adminAdjustWallet(tempDeletedCustId, 25, 'credit', 'Deleted cust');
      const superInactiveAdminRes = await adminAdjustWallet(IDS.inactiveAdmin, 25, 'credit', 'Inactive admin');
      const superInactiveCustRes = await adminAdjustWallet(tempInactiveCustId, 25, 'credit', 'Inactive cust');

      currentSession = { user: { id: IDS.admin, role: UserRole.ADMIN } };
      const adminMissingRes = await adminAdjustWallet(missingTargetId, 25, 'credit', 'Admin missing target');
      const adminDeletedCustRes = await adminAdjustWallet(tempDeletedCustId, 25, 'credit', 'Admin deleted cust');
      const adminInactiveCustRes = await adminAdjustWallet(tempInactiveCustId, 25, 'credit', 'Admin inactive cust');

      assert(
        !superMissingRes.success &&
          superMissingRes.error === 'Target user account is unavailable.' &&
          !superDeletedAdminRes.success &&
          superDeletedAdminRes.error === 'Target user account is unavailable.' &&
          !superDeletedCustRes.success &&
          superDeletedCustRes.error === 'Target user account is unavailable.' &&
          !superInactiveAdminRes.success &&
          superInactiveAdminRes.error === 'Target user account is unavailable.' &&
          !superInactiveCustRes.success &&
          superInactiveCustRes.error === 'Target user account is unavailable.' &&
          !adminMissingRes.success &&
          adminMissingRes.error === 'Target user account is unavailable.' &&
          !adminDeletedCustRes.success &&
          adminDeletedCustRes.error === 'Target user account is unavailable.' &&
          !adminInactiveCustRes.success &&
          adminInactiveCustRes.error === 'Target user account is unavailable.' &&
          auditLogsRecorded.length === auditsBeforeUnavailable,
        'DB mode: missing, deleted, and inactive targets all fail inside transaction with identical generic message'
      );

      // MockDb mode: enforce same target-role and availability rules
      simulatedReadyState = 0;
      delete process.env.MONGODB_URI;
      resetTransactionTopologyCache();

      currentSession = { user: { id: IDS.admin, role: UserRole.ADMIN } };
      const mockAdminToCustRes = await adminAdjustWallet(IDS.customer, 30, 'credit', 'MockDb admin to cust');
      const mockAdminToAdminRes = await adminAdjustWallet(tempSecondAdminId, 30, 'credit', 'MockDb admin to admin');
      const mockAdminToManagerRes = await adminAdjustWallet(IDS.mgrOrders, 30, 'credit', 'MockDb admin to mgr');
      const mockAdminMissingRes = await adminAdjustWallet(missingTargetId, 30, 'credit', 'MockDb admin missing');
      const mockAdminInactiveRes = await adminAdjustWallet(tempInactiveCustId, 30, 'credit', 'MockDb admin inactive');
      const mockAdminDeletedRes = await adminAdjustWallet(tempDeletedCustId, 30, 'credit', 'MockDb admin deleted');

      currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
      const mockSuperToAdminRes = await adminAdjustWallet(tempSecondAdminId, 30, 'credit', 'MockDb super to admin');
      const mockSuperInactiveRes = await adminAdjustWallet(IDS.inactiveAdmin, 30, 'credit', 'MockDb super inactive');
      const mockSuperDeletedRes = await adminAdjustWallet(IDS.deletedSuperAdmin, 30, 'credit', 'MockDb super deleted');

      assert(
        mockAdminToCustRes.success &&
          !mockAdminToAdminRes.success &&
          mockAdminToAdminRes.error === 'Unauthorized: Administrators may only adjust customer wallets.' &&
          !mockAdminToManagerRes.success &&
          mockAdminToManagerRes.error === 'Unauthorized: Administrators may only adjust customer wallets.' &&
          !mockAdminMissingRes.success &&
          mockAdminMissingRes.error === 'Target user account is unavailable.' &&
          !mockAdminInactiveRes.success &&
          mockAdminInactiveRes.error === 'Target user account is unavailable.' &&
          !mockAdminDeletedRes.success &&
          mockAdminDeletedRes.error === 'Target user account is unavailable.' &&
          mockSuperToAdminRes.success &&
          !mockSuperInactiveRes.success &&
          mockSuperInactiveRes.error === 'Target user account is unavailable.' &&
          !mockSuperDeletedRes.success &&
          mockSuperDeletedRes.error === 'Target user account is unavailable.',
        'MockDb mode: ADMIN limited to active CUSTOMER wallets, SUPER_ADMIN allowed active non-CUSTOMER, unavailable targets return generic message'
      );
    } finally {
      simulatedReadyState = 1;
      if (savedMongoUriForWalletMock !== undefined) {
        process.env.MONGODB_URI = savedMongoUriForWalletMock;
      } else {
        delete process.env.MONGODB_URI;
      }
      resetTransactionTopologyCache();
      currentSession = null;
      syntheticUsers.delete(tempSecondAdminId);
      syntheticUsers.delete(tempInactiveCustId);
      syntheticUsers.delete(tempDeletedCustId);
      for (const [uid, bal] of savedWalletSnapshots.entries()) {
        const u = syntheticUsers.get(uid);
        if (u) u.walletBalance = bal;
      }
    }

    /* ------------------------------------------------------------------------
       SUITE 3: ADMIN API ROUTES MATRIX & USERS POLICY
       ------------------------------------------------------------------------ */
    console.log('\n--- Suite 3: Admin API Routes Matrix & /api/admin/users Policy ---');
    for (const actor of ACTORS) {
      currentSession = actor.session;
      const expectedStatus = actor.isElevated
        ? 200
        : actor.session?.user?.id && !actor.session.user.revoked
          ? 403
          : 401;

      const uRes = await usersGetRoute(new NextRequest('http://localhost/api/admin/users'));
      assert(uRes.status === expectedStatus, `GET /api/admin/users [${actor.label}] -> ${expectedStatus} (got ${uRes.status})`);

      const cRes = await couponGetRoute(new NextRequest(`http://localhost/api/coupons/${IDS.couponId}`), {
        params: Promise.resolve({ id: IDS.couponId }),
      });
      assert(cRes.status === expectedStatus, `GET /api/coupons/[id] [${actor.label}] -> ${expectedStatus} (got ${cRes.status})`);

      const nRes = await notificationsSendRoute(
        new NextRequest('http://localhost/api/notifications/send', {
          method: 'POST',
          body: JSON.stringify({ target: 'all', title: 'Eid Sale', message: 'Flat 20% off', link: '/shop' }),
        })
      );
      assert(nRes.status === expectedStatus, `POST /api/notifications/send [${actor.label}] -> ${expectedStatus} (got ${nRes.status})`);

      const qRes = await dbQueryPostRoute(
        new NextRequest('http://localhost/api/db/query', {
          method: 'POST',
          body: JSON.stringify({ action: 'count_all' }),
        })
      );
      assert(qRes.status === expectedStatus, `POST /api/db/query [${actor.label}] -> ${expectedStatus} (got ${qRes.status})`);

      const archRes = await archiveOrderRoute(
        new NextRequest('http://localhost/api/admin/orders/archive', {
          method: 'POST',
          body: JSON.stringify({ orderId: IDS.orderId }),
        })
      );
      assert(archRes.status === expectedStatus, `POST /api/admin/orders/archive [${actor.label}] -> ${expectedStatus} (got ${archRes.status})`);

      const unarchRes = await unarchiveOrderRoute(
        new NextRequest('http://localhost/api/admin/orders/unarchive', {
          method: 'POST',
          body: JSON.stringify({ orderId: IDS.orderId }),
        })
      );
      assert(unarchRes.status === expectedStatus, `POST /api/admin/orders/unarchive [${actor.label}] -> ${expectedStatus} (got ${unarchRes.status})`);
    }

    const usersSnapshotBeforePatch = cloneUsersSnapshot();

    currentSession = { user: { id: IDS.admin, role: UserRole.ADMIN } };
    const usersGetRes = await usersGetRoute(new NextRequest('http://localhost/api/admin/users'));
    const usersGetJson = (await usersGetRes.json()) as {
      success?: boolean;
      data?: Array<Record<string, unknown>>;
    };
    const allowedGetKeys = new Set([
      '_id',
      'name',
      'email',
      'phone',
      'role',
      'department',
      'permissions',
      'isActive',
      'createdAt',
    ]);
    const getHasOnlyWhitelistedKeys =
      usersGetRes.status === 200 &&
      Array.isArray(usersGetJson.data) &&
      usersGetJson.data.length > 0 &&
      usersGetJson.data.every(
        (row) =>
          Object.keys(row).every((k) => allowedGetKeys.has(k)) &&
          !('password' in row) &&
          !('googleId' in row) &&
          !('addresses' in row) &&
          !('walletBalance' in row) &&
          !('tokenVersion' in row)
      );
    simulateUserFindError = true;
    const usersGetErrRes = await usersGetRoute(new NextRequest('http://localhost/api/admin/users'));
    const usersGetErrJson = (await usersGetErrRes.json()) as { error?: string };
    simulateUserFindError = false;
    assert(
      getHasOnlyWhitelistedKeys &&
        usersGetErrRes.status === 500 &&
        usersGetErrJson.error === 'Failed to fetch users.' &&
        !(usersGetErrJson.error || '').includes('secret-host-123'),
      'GET /api/admin/users returns strictly whitelisted fields and generic 500 error without internal details'
    );

    const adminModCust = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.customer, isActive: false }),
      })
    );
    const adminModCustJson = (await adminModCust.json()) as {
      success?: boolean;
      data?: Record<string, unknown>;
    };
    const allowedPatchKeys = new Set([...allowedGetKeys, 'updatedAt']);
    const patchHasOnlyWhitelistedKeys =
      adminModCustJson.data !== undefined &&
      Object.keys(adminModCustJson.data).every((k) => allowedPatchKeys.has(k)) &&
      !('password' in adminModCustJson.data) &&
      !('googleId' in adminModCustJson.data) &&
      !('addresses' in adminModCustJson.data) &&
      !('walletBalance' in adminModCustJson.data) &&
      !('tokenVersion' in adminModCustJson.data);

    const adminModMgr = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.mgrOrders, isActive: false }),
      })
    );
    const adminModRider = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.rider, isActive: false }),
      })
    );
    const adminModAdmin = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.inactiveAdmin, isActive: true }),
      })
    );
    const adminModSuper = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.superAdmin, isActive: false }),
      })
    );
    const adminChangeRole = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.customer, role: UserRole.MANAGER }),
      })
    );
    assert(
      adminModCust.status === 200 &&
        patchHasOnlyWhitelistedKeys &&
        adminModMgr.status === 200 &&
        adminModRider.status === 200 &&
        adminModAdmin.status === 403 &&
        adminModSuper.status === 403 &&
        adminChangeRole.status === 403,
      'PATCH /api/admin/users ADMIN policy: whitelisted response, allows CUSTOMER/MANAGER/RIDER isActive; blocks ADMIN/SUPER_ADMIN & role edits'
    );

    const lastUserUpdate = userUpdateCalls[userUpdateCalls.length - 1];
    currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
    const reactivateAdmin = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.inactiveAdmin, isActive: true }),
      })
    );
    const reactivateUpdate = userUpdateCalls[userUpdateCalls.length - 1];
    assert(
      (lastUserUpdate?.update?.$inc as { tokenVersion?: number } | undefined)?.tokenVersion === 1 &&
        reactivateAdmin.status === 200 &&
        (reactivateUpdate?.update?.$inc as { tokenVersion?: number } | undefined)?.tokenVersion === 1,
      'PATCH /api/admin/users increments tokenVersion by 1 on both isActive=false and isActive=true updates'
    );

    currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
    const nonHexUserIdRes = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: 'abcdefghijkl', isActive: false }),
      })
    );
    const selfPatch = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.superAdmin, isActive: false }),
      })
    );
    const unknownFieldPatch = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.customer, walletBalance: 99999 }),
      })
    );
    const promoteToSuper = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.admin, role: UserRole.SUPER_ADMIN }),
      })
    );
    const deactivateLastSuper = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.secondSuperAdmin, isActive: false }),
      })
    );
    const deactivateLastSuperJson = (await deactivateLastSuper.json()) as { error?: string };

    assert(
      nonHexUserIdRes.status === 400 &&
        selfPatch.status === 403 &&
        unknownFieldPatch.status === 400 &&
        promoteToSuper.status === 403 &&
        deactivateLastSuper.status === 403 &&
        (deactivateLastSuperJson.error || '').includes('Super Admin accounts cannot be demoted or deactivated'),
      'PATCH /api/admin/users SUPER_ADMIN safeguards: strict 24-hex ID (400), blocks self-edit, extra keys, SUPER_ADMIN promotion, and single 403 for SUPER_ADMIN deactivation'
    );

    // MANAGER demotion clears department + permissions and records AuditLog in same tx
    restoreUsersSnapshot(usersSnapshotBeforePatch);
    const auditCountBeforeDemote = auditLogsRecorded.length;
    const demoteMgrRes = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.mgrOrders, role: UserRole.CUSTOMER }),
      })
    );
    const demoteMgrJson = (await demoteMgrRes.json()) as {
      data?: { role?: string; department?: unknown; permissions?: unknown[] };
    };
    const demoteAudit = auditLogsRecorded[auditLogsRecorded.length - 1];
    const demoteAuditOpts = auditLogCreateOptions[auditLogCreateOptions.length - 1];
    const demoteChanges = demoteAudit?.changes as
      | {
          before?: { role?: string; department?: unknown; permissions?: unknown[] };
          after?: { role?: string; department?: unknown; permissions?: unknown[] };
        }
      | undefined;
    assert(
      demoteMgrRes.status === 200 &&
        demoteMgrJson.data?.role === UserRole.CUSTOMER &&
        demoteMgrJson.data?.department === null &&
        Array.isArray(demoteMgrJson.data?.permissions) &&
        demoteMgrJson.data.permissions.length === 0 &&
        auditLogsRecorded.length === auditCountBeforeDemote + 1 &&
        Boolean(demoteAuditOpts?.session) &&
        demoteChanges?.before?.role === UserRole.MANAGER &&
        demoteChanges?.before?.department === Department.ORDERS &&
        demoteChanges?.after?.role === UserRole.CUSTOMER &&
        demoteChanges?.after?.department === null &&
        Array.isArray(demoteChanges?.after?.permissions) &&
        demoteChanges.after.permissions.length === 0,
      'PATCH /api/admin/users clears MANAGER department & permissions on demotion and writes transactional AuditLog'
    );

    // Concurrent role/isDeleted state conflict -> 409
    restoreUsersSnapshot(usersSnapshotBeforePatch);
    simulateConcurrentRoleConflict = true;
    const conflictPatchRes = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.customer, isActive: false }),
      })
    );
    simulateConcurrentRoleConflict = false;
    assert(
      conflictPatchRes.status === 409,
      'PATCH /api/admin/users returns 409 Conflict when findOneAndUpdate role/isDeleted precondition fails concurrently'
    );

    // AuditLog failure in Replica Set aborts tx, does NOT persist change, and returns generic 500
    restoreUsersSnapshot(usersSnapshotBeforePatch);
    const abortsBeforeUserPatchFail = txAbortCount;
    failAuditLogCreate = true;
    const txPatchAuditFailRes = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.mgrOrders, role: UserRole.CUSTOMER }),
      })
    );
    failAuditLogCreate = false;
    const txPatchAuditFailJson = (await txPatchAuditFailRes.json()) as { error?: string };
    assert(
      txPatchAuditFailRes.status === 500 &&
        txPatchAuditFailJson.error === 'Failed to update user.' &&
        !(txPatchAuditFailJson.error || '').includes('Simulated AuditLog') &&
        txAbortCount > abortsBeforeUserPatchFail &&
        syntheticUsers.get(IDS.mgrOrders)?.role === UserRole.MANAGER &&
        syntheticUsers.get(IDS.mgrOrders)?.department === Department.ORDERS,
      'PATCH /api/admin/users Replica Set AuditLog failure aborts transaction, keeps user unchanged, and returns generic 500'
    );

    // Non-prod Standalone AuditLog failure rolls back user update & returns generic 500; Prod Standalone fails closed
    simulatedTopologyType = 'STANDALONE';
    resetTransactionTopologyCache();
    failAuditLogCreate = true;
    const standalonePatchFailRes = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.mgrOrders, role: UserRole.CUSTOMER }),
      })
    );
    failAuditLogCreate = false;
    const standalonePatchFailJson = (await standalonePatchFailRes.json()) as { error?: string };
    assert(
      standalonePatchFailRes.status === 500 &&
        standalonePatchFailJson.error === 'Failed to update user.' &&
        syntheticUsers.get(IDS.mgrOrders)?.role === UserRole.MANAGER &&
        syntheticUsers.get(IDS.mgrOrders)?.department === Department.ORDERS,
      'PATCH /api/admin/users Standalone AuditLog failure rolls back user change and returns generic 500'
    );

    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    const prodStandalonePatchRes = await usersPatchRoute(
      new NextRequest('http://localhost/api/admin/users', {
        method: 'PATCH',
        body: JSON.stringify({ userId: IDS.customer, isActive: false }),
      })
    );
    (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
    simulatedTopologyType = 'REPLICA_SET';
    resetTransactionTopologyCache();
    const prodStandalonePatchJson = (await prodStandalonePatchRes.json()) as { error?: string };
    assert(
      prodStandalonePatchRes.status === 500 &&
        prodStandalonePatchJson.error === 'Failed to update user.' &&
        syntheticUsers.get(IDS.customer)?.isActive === true,
      'PATCH /api/admin/users refuses non-transactional standalone execution in production without persisting changes'
    );

    restoreUsersSnapshot(usersSnapshotBeforePatch);

    /* ------------------------------------------------------------------------
       SUITE 4: COUPON, BANNER, DASHBOARD, ORDER, DELIVERY SERVER ACTIONS
       ------------------------------------------------------------------------ */
    console.log('\n--- Suite 4: Coupon, Banner, Dashboard, Order & Delivery Server Actions ---');
    for (const actor of ACTORS) {
      currentSession = actor.session;
      const coupRes = await getAllCoupons();
      const banRes = await getAllAdminBanners();
      const dashRes = await getAdminMetrics();
      const archActRes = await archiveOrder(IDS.orderId);
      const unarchActRes = await unarchiveOrder(IDS.orderId);

      assert(
        coupRes.success === actor.isElevated &&
          banRes.success === actor.isElevated &&
          dashRes.success === actor.isElevated &&
          archActRes.success === actor.isElevated &&
          unarchActRes.success === actor.isElevated,
        `Elevated Server Actions [${actor.label}] -> ${actor.isElevated}`
      );
    }

    currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
    assert(!(await verifyDeliveryAdminAuth('')).authorized, 'verifyDeliveryAdminAuth("") fails closed');
    assert(!(await verifyDeliveryAdminAuth('   ')).authorized, 'verifyDeliveryAdminAuth("   ") fails closed');

    currentSession = { user: { id: IDS.mgrDeliveryView, role: UserRole.MANAGER, department: Department.DELIVERY } };
    const viewAssignRes = await getRiderAssignments(IDS.partnerId);
    const viewMutateStatusRes = await updateRiderAssignmentStatus({
      assignmentId: IDS.assignmentId,
      partnerId: IDS.partnerId,
      status: DeliveryAssignmentStatus.PICKED,
    });
    const viewMutateLocRes = await updateRiderLocation(IDS.partnerId, 31.5204, 74.3587);
    assert(
      viewAssignRes.success && !viewMutateStatusRes.success && !viewMutateLocRes.success,
      'Delivery Manager (delivery:view only) can read assignments but is DENIED dispatch/location mutations'
    );

    currentSession = { user: { id: IDS.mgrDeliveryDispatch, role: UserRole.MANAGER, department: Department.DELIVERY } };
    const dispMutateStatusRes = await updateRiderAssignmentStatus({
      assignmentId: IDS.assignmentId,
      partnerId: IDS.partnerId,
      status: DeliveryAssignmentStatus.PICKED,
    });
    const dispMutateLocRes = await updateRiderLocation(IDS.partnerId, 31.5204, 74.3587);
    assert(
      dispMutateStatusRes.success && dispMutateLocRes.success,
      'Delivery Manager (delivery:dispatch) can update assignment status and rider location'
    );

    // (e) View-only DELIVERY manager still cannot call updateRiderAssignmentStatus or updateRiderLocation
    assert(
      viewAssignRes.success && !viewMutateStatusRes.success && !viewMutateLocRes.success,
      'View-only DELIVERY manager reads assignments but is DENIED updateRiderAssignmentStatus & updateRiderLocation'
    );

    // Cookie-authenticated Rider tests + NextAuth-rider isolation regressions (a)-(e)
    try {
      process.env.NEXTAUTH_SECRET = savedNextAuthSecret || 'rbac-matrix-rider-cookie-test-secret';
      const validRiderCookie = signRiderPayload({
        partnerId: IDS.partnerId,
        phone: '03001234567',
        role: 'rider',
        iat: Date.now(),
        exp: Date.now() + 60 * 60 * 1000,
      });

      // Active Rider via signed cookie (no NextAuth session) updates OWN assignment & location; (d) cross-partner denied
      currentSession = null;
      mockCookies = { [RIDER_COOKIE_NAME]: validRiderCookie };
      const riderOwnProfileRes = await getCurrentRiderProfile();
      const riderOwnAssignRes = await getRiderAssignments(IDS.partnerId);
      const riderOwnStatusRes = await updateRiderAssignmentStatus({
        assignmentId: IDS.assignmentId,
        partnerId: IDS.partnerId,
        status: DeliveryAssignmentStatus.PICKED,
      });
      const riderOwnLocRes = await updateRiderLocation(IDS.partnerId, 31.5204, 74.3587);
      const riderCrossAssignRes = await getRiderAssignments(IDS.secondSuperAdmin);
      const riderCrossStatusRes = await updateRiderAssignmentStatus({
        assignmentId: IDS.assignmentId,
        partnerId: IDS.secondSuperAdmin,
        status: DeliveryAssignmentStatus.PICKED,
      });
      const riderCrossLocRes = await updateRiderLocation(IDS.secondSuperAdmin, 31.5204, 74.3587);
      assert(
        riderOwnProfileRes.success &&
          riderOwnAssignRes.success &&
          riderOwnStatusRes.success &&
          riderOwnLocRes.success,
        'Active Rider via signed ox_rider_session cookie can read profile/assignments and update own assignment & location'
      );
      assert(
        !riderCrossAssignRes.success && !riderCrossStatusRes.success && !riderCrossLocRes.success,
        '(d) Cookie Rider is DENIED targeting another partnerId across getRiderAssignments, updateRiderAssignmentStatus & updateRiderLocation'
      );

      // (a) Valid cookie rider succeeds even when a NextAuth session with role 'rider' also exists
      currentSession = { user: { id: IDS.rider, role: UserRole.RIDER, email: 'rider@oxshoes.pk' } };
      mockCookies = { [RIDER_COOKIE_NAME]: validRiderCookie };
      const dualProfileRes = await getCurrentRiderProfile();
      const dualAssignRes = await getRiderAssignments(IDS.partnerId);
      const dualStatusRes = await updateRiderAssignmentStatus({
        assignmentId: IDS.assignmentId,
        partnerId: IDS.partnerId,
        status: DeliveryAssignmentStatus.PICKED,
      });
      const dualLocRes = await updateRiderLocation(IDS.partnerId, 31.5204, 74.3587);
      assert(
        dualProfileRes.success && dualAssignRes.success && dualStatusRes.success && dualLocRes.success,
        '(a) Valid ox_rider_session cookie rider succeeds even when a NextAuth role="rider" session also exists'
      );

      // (b) NextAuth role='rider' session alone (even with id === IDS.partnerId, no cookie) is DENIED
      mockCookies = {};
      currentSession = { user: { id: IDS.partnerId, role: UserRole.RIDER, email: 'rider@oxshoes.pk' } };
      const nextAuthOnlyProfileRes = await getCurrentRiderProfile();
      const nextAuthOnlyAssignRes = await getRiderAssignments(IDS.partnerId);
      const nextAuthOnlyStatusRes = await updateRiderAssignmentStatus({
        assignmentId: IDS.assignmentId,
        partnerId: IDS.partnerId,
        status: DeliveryAssignmentStatus.PICKED,
      });
      const nextAuthOnlyLocRes = await updateRiderLocation(IDS.partnerId, 31.5204, 74.3587);
      assert(
        !nextAuthOnlyProfileRes.success &&
          !nextAuthOnlyAssignRes.success &&
          !nextAuthOnlyStatusRes.success &&
          !nextAuthOnlyLocRes.success,
        '(b) NextAuth role="rider" session alone (no ox_rider_session cookie) is DENIED on all rider actions'
      );

      // (c) Deactivated or soft-deleted DeliveryPartner is DENIED even with valid signed cookie
      currentSession = null;
      mockCookies = { [RIDER_COOKIE_NAME]: validRiderCookie };
      mockPartnerState.status = DeliveryPartnerStatus.INACTIVE;
      const inactiveProfileRes = await getCurrentRiderProfile();
      const inactiveAssignRes = await getRiderAssignments(IDS.partnerId);
      const inactiveStatusRes = await updateRiderAssignmentStatus({
        assignmentId: IDS.assignmentId,
        partnerId: IDS.partnerId,
        status: DeliveryAssignmentStatus.PICKED,
      });
      const inactiveLocRes = await updateRiderLocation(IDS.partnerId, 31.5204, 74.3587);
      assert(
        !inactiveProfileRes.success &&
          !inactiveAssignRes.success &&
          !inactiveStatusRes.success &&
          !inactiveLocRes.success,
        '(c) Deactivated (INACTIVE) DeliveryPartner is DENIED even with valid ox_rider_session cookie'
      );

      mockPartnerState.status = DeliveryPartnerStatus.ACTIVE;
      mockPartnerState.isDeleted = true;
      const deletedProfileRes = await getCurrentRiderProfile();
      const deletedAssignRes = await getRiderAssignments(IDS.partnerId);
      const deletedStatusRes = await updateRiderAssignmentStatus({
        assignmentId: IDS.assignmentId,
        partnerId: IDS.partnerId,
        status: DeliveryAssignmentStatus.PICKED,
      });
      const deletedLocRes = await updateRiderLocation(IDS.partnerId, 31.5204, 74.3587);
      assert(
        !deletedProfileRes.success &&
          !deletedAssignRes.success &&
          !deletedStatusRes.success &&
          !deletedLocRes.success,
        '(c) Soft-deleted DeliveryPartner is DENIED even with valid ox_rider_session cookie'
      );

      // Phase 2B: tokenVersion cookie invalidation tests
      mockPartnerState.status = DeliveryPartnerStatus.ACTIVE;
      mockPartnerState.isDeleted = false;
      mockPartnerState.tokenVersion = 0;

      // Legacy cookie (no tokenVersion claim) remains valid when partner tokenVersion === 0
      mockCookies = { [RIDER_COOKIE_NAME]: validRiderCookie };
      const legacyProfileRes = await getCurrentRiderProfile();
      assert(
        legacyProfileRes.success,
        'Legacy ox_rider_session cookie without tokenVersion remains valid (?? 0 === 0)'
      );

      // GPS ping & delivery update do NOT invalidate the existing cookie
      const pingRes = await updateRiderLocation(IDS.partnerId, 31.5204, 74.3587);
      const deliverStepRes = await updateRiderAssignmentStatus({
        assignmentId: IDS.assignmentId,
        partnerId: IDS.partnerId,
        status: DeliveryAssignmentStatus.PICKED,
      });
      const postPingProfileRes = await getCurrentRiderProfile();
      assert(
        pingRes.success && deliverStepRes.success && postPingProfileRes.success && mockPartnerState.tokenVersion === 0,
        'GPS ping and delivery status update do NOT increment tokenVersion or invalidate rider cookie'
      );

      // Updating non-password field via updateDeliveryPartner keeps existing cookie valid
      currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
      const nonPassUpdateRes = await updateDeliveryPartner({
        id: IDS.partnerId,
        area: 'Gulberg III',
      });
      currentSession = null;
      const postNonPassProfileRes = await getCurrentRiderProfile();
      assert(
        nonPassUpdateRes.success && mockPartnerState.tokenVersion === 0 && postNonPassProfileRes.success,
        'Updating non-password DeliveryPartner fields preserves tokenVersion and keeps existing cookie valid'
      );

      // Password change via updateDeliveryPartner increments tokenVersion & invalidates existing cookie
      currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
      const passUpdateRes = await updateDeliveryPartner({
        id: IDS.partnerId,
        password: 'UpdatedRiderPass#2',
      });
      currentSession = null;
      const staleAfterActionProfile = await getCurrentRiderProfile();
      const staleAfterActionAssign = await getRiderAssignments(IDS.partnerId);
      const staleAfterActionStatus = await updateRiderAssignmentStatus({
        assignmentId: IDS.assignmentId,
        partnerId: IDS.partnerId,
        status: DeliveryAssignmentStatus.PICKED,
      });
      const staleAfterActionLoc = await updateRiderLocation(IDS.partnerId, 31.5204, 74.3587);
      assert(
        passUpdateRes.success &&
          mockPartnerState.tokenVersion === 1 &&
          !staleAfterActionProfile.success &&
          !staleAfterActionAssign.success &&
          !staleAfterActionStatus.success &&
          !staleAfterActionLoc.success,
        'Password change via updateDeliveryPartner increments tokenVersion and invalidates old rider cookie across all actions'
      );

      // Re-authenticating with riderLogin issues a new cookie at tokenVersion 1
      mockRateLimits.clear();
      mockHeaders = new Headers({ 'x-forwarded-for': '198.51.100.10' });
      mockCookies = {};
      const reloginRes = await riderLogin('03001234567', 'UpdatedRiderPass#2');
      const mintedPayload = mockCookies[RIDER_COOKIE_NAME]
        ? verifyRiderToken(mockCookies[RIDER_COOKIE_NAME])
        : null;
      const refreshedProfileRes = await getCurrentRiderProfile();
      assert(
        reloginRes.success &&
          mintedPayload?.tokenVersion === 1 &&
          refreshedProfileRes.success,
        'riderLogin within limits succeeds, sets cookie with current tokenVersion=1, and restores access'
      );

      // Password change via PATCH /api/admin/delivery-partners also increments tokenVersion & invalidates v1 cookie
      const prevV1Cookie = mockCookies[RIDER_COOKIE_NAME];
      const patchFd = new FormData();
      patchFd.append('id', IDS.partnerId);
      patchFd.append('password', 'UpdatedRiderPass#3');
      currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
      const patchPassRes = await deliveryPartnersPatchRoute(
        new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
          method: 'PATCH',
          body: patchFd,
        })
      );
      currentSession = null;
      mockCookies = { [RIDER_COOKIE_NAME]: prevV1Cookie };
      const staleAfterPatchProfile = await getCurrentRiderProfile();
      assert(
        patchPassRes.status === 200 &&
          mockPartnerState.tokenVersion === 2 &&
          !staleAfterPatchProfile.success,
        'Password change via PATCH /api/admin/delivery-partners increments tokenVersion and invalidates existing cookie'
      );

      // MockDb create/updateDeliveryPartner mirrors tokenVersion increment on password change only
      const mockCreatedPartner = MockDb.createDeliveryPartner({
        name: 'Mock Token Rider',
        phone: '03001112233',
        password: 'MockPassword1',
      });
      MockDb.updateDeliveryPartner(mockCreatedPartner._id.toString(), { area: 'Updated Area' });
      const afterMockArea = MockDb.getDeliveryPartnerById(mockCreatedPartner._id.toString());
      MockDb.updateDeliveryPartner(mockCreatedPartner._id.toString(), { password: 'MockPassword2' });
      const afterMockPass = MockDb.getDeliveryPartnerById(mockCreatedPartner._id.toString());
      assert(
        (mockCreatedPartner.tokenVersion ?? 0) === 0 &&
          (afterMockArea?.tokenVersion ?? 0) === 0 &&
          (afterMockPass?.tokenVersion ?? 0) === 1,
        'MockDb DeliveryPartner defaults tokenVersion=0, preserves on non-password update, and increments on password change'
      );

      // Phase 2A: riderLogin rate limiting tests (IP=30/900s, phone=8/900s, prod closed, non-prod allow)
      mockRateLimits.clear();
      mockCookies = {};
      mockHeaders = new Headers({ 'x-forwarded-for': '203.0.113.42' });
      let ipBlockedBefore30 = false;
      for (let i = 1; i <= 30; i++) {
        const res = await riderLogin(`0300990${String(i).padStart(4, '0')}`, 'WrongPass123');
        if (!res.success && res.error === 'Too many login attempts. Please wait and try again.') {
          ipBlockedBefore30 = true;
        }
      }
      const ip31Res = await riderLogin('03009909999', 'WrongPass123');
      assert(
        !ipBlockedBefore30 &&
          !ip31Res.success &&
          ip31Res.error === 'Too many login attempts. Please wait and try again.',
        'riderLogin allows up to 30 IP attempts in 900s and blocks the 31st across different phones'
      );

      mockRateLimits.clear();
      let phoneBlockedBefore8 = false;
      for (let i = 1; i <= 8; i++) {
        mockHeaders = new Headers({ 'x-forwarded-for': `198.51.100.${i + 20}` });
        const res = await riderLogin('03001234567', 'WrongPass123');
        if (!res.success && res.error === 'Too many login attempts. Please wait and try again.') {
          phoneBlockedBefore8 = true;
        }
      }
      mockHeaders = new Headers({ 'x-forwarded-for': '198.51.100.99' });
      const phone9Res = await riderLogin('03001234567', 'UpdatedRiderPass#3');
      assert(
        !phoneBlockedBefore8 &&
          !phone9Res.success &&
          phone9Res.error === 'Too many login attempts. Please wait and try again.',
        'riderLogin allows up to 8 attempts per phone in 900s across IPs and blocks the 9th (even with right password)'
      );

      // ratelimits unavailable in production -> fail closed
      simulateRateLimitUnavailable = true;
      mockHeaders = new Headers({ 'x-forwarded-for': '203.0.113.77' });
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      const unavailProdRes = await riderLogin('03001234567', 'UpdatedRiderPass#3');
      // ratelimits unavailable in non-production -> warn and allow legitimate login
      (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
      const unavailDevRes = await riderLogin('03001234567', 'UpdatedRiderPass#3');
      simulateRateLimitUnavailable = false;
      assert(
        !unavailProdRes.success &&
          unavailProdRes.error === 'Login service is temporarily unavailable. Please try again shortly.' &&
          unavailDevRes.success,
        'riderLogin fails closed when ratelimits is unavailable in production, and warns-and-continues in non-production'
      );

      // Phase 3.1: Rider password policy (min 8 trimmed across all 5 paths, no character-class rules, short legacy login preserved)
      currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };

      const shortCreateActionRes = await createDeliveryPartner({
        name: 'Policy Rider',
        phone: '03007778881',
        password: '  1234567  ',
        cnic: '17301-0000000-1',
        bikeNumber: 'KPK-5551',
        area: 'University Town',
        city: 'Peshawar',
      });
      const exactCreateActionRes = await createDeliveryPartner({
        name: 'Policy Rider',
        phone: '03007778882',
        password: 'abcdefgh',
        cnic: '17301-0000000-2',
        bikeNumber: 'KPK-5552',
        area: 'University Town',
        city: 'Peshawar',
      });

      const shortUpdateActionRes = await updateDeliveryPartner({
        id: IDS.partnerId,
        password: '1234567',
      });
      const exactUpdateActionRes = await updateDeliveryPartner({
        id: IDS.partnerId,
        password: '  12345678  ',
      });

      const makePostFd = (phone: string, password: string) => {
        const fd = new FormData();
        fd.append('name', 'Route Policy Rider');
        fd.append('phone', phone);
        fd.append('password', password);
        fd.append('cnic', '17301-0000000-1');
        fd.append('bikeNumber', 'KPK-5555');
        fd.append('area', 'University Town');
        fd.append('city', 'Peshawar');
        return fd;
      };
      const shortPostRouteRes = await deliveryPartnersPostRoute(
        new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
          method: 'POST',
          body: makePostFd('03007778883', '  1234567 '),
        })
      );
      const shortPostRouteJson = (await shortPostRouteRes.json()) as { success?: boolean; error?: string };
      const exactPostRouteRes = await deliveryPartnersPostRoute(
        new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
          method: 'POST',
          body: makePostFd('03007778884', '12345678'),
        })
      );

      const shortPatchFd = new FormData();
      shortPatchFd.append('id', IDS.partnerId);
      shortPatchFd.append('password', '1234567');
      const shortPatchRouteRes = await deliveryPartnersPatchRoute(
        new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
          method: 'PATCH',
          body: shortPatchFd,
        })
      );
      const shortPatchRouteJson = (await shortPatchRouteRes.json()) as { success?: boolean; error?: string };
      const exactPatchFd = new FormData();
      exactPatchFd.append('id', IDS.partnerId);
      exactPatchFd.append('password', 'abcdefgh');
      const exactPatchRouteRes = await deliveryPartnersPatchRoute(
        new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
          method: 'PATCH',
          body: exactPatchFd,
        })
      );

      const shortFleetRes = await createRiderBySuperAdmin({
        name: 'Fleet Rider',
        phone: '03007778885',
        password: '123456',
        city: 'Peshawar',
      });
      const exactFleetRes = await createRiderBySuperAdmin({
        name: 'Fleet Rider',
        phone: '03007778886',
        password: '12345678',
        city: 'Peshawar',
      });

      assert(
        !shortCreateActionRes.success &&
          shortCreateActionRes.error === 'Password must be at least 8 characters long.' &&
          exactCreateActionRes.success &&
          !shortUpdateActionRes.success &&
          shortUpdateActionRes.error === 'Password must be at least 8 characters long.' &&
          exactUpdateActionRes.success,
        'createDeliveryPartner & updateDeliveryPartner reject <8 trimmed passwords and accept exact 8 chars (no class rules)'
      );
      assert(
        shortPostRouteRes.status === 400 &&
          shortPostRouteJson.error === 'Password must be at least 8 characters long.' &&
          exactPostRouteRes.status === 201 &&
          shortPatchRouteRes.status === 400 &&
          shortPatchRouteJson.error === 'Password must be at least 8 characters long.' &&
          exactPatchRouteRes.status === 200,
        'POST & PATCH /api/admin/delivery-partners reject <8 trimmed passwords with 400 and accept exact 8 chars'
      );
      assert(
        !shortFleetRes.success &&
          shortFleetRes.error === 'Password must be at least 8 characters long.' &&
          exactFleetRes.success,
        'createRiderBySuperAdmin rejects <8 passwords (including former 6-char passwords) and accepts exact 8 chars'
      );

      // Task 4a: Rider created through createRiderBySuperAdmin is single-hashed by pre('save') and can log in via riderLogin
      const bcryptRuntime = (await import('bcryptjs')) as unknown as {
        hash?: (s: string, rounds: number) => Promise<string>;
        compare?: (s: string, h: string) => Promise<boolean>;
        default?: {
          hash: (s: string, rounds: number) => Promise<string>;
          compare: (s: string, h: string) => Promise<boolean>;
        };
      };
      const bcryptHashFn = bcryptRuntime.hash || bcryptRuntime.default!.hash;
      const bcryptCompareFn = bcryptRuntime.compare || bcryptRuntime.default!.compare;
      const prevFleetCreate = (DeliveryPartner as unknown as Record<string, unknown>).create;
      const prevFleetFindOne = (DeliveryPartner as unknown as Record<string, unknown>).findOne;
      let passedRawPassword = '';
      let createdPartnerId = '';
      let storedFleetPartner: Record<string, unknown> | null = null;
      try {
        (DeliveryPartner as unknown as Record<string, unknown>).create = async (
          input: Record<string, unknown> | Array<Record<string, unknown>>
        ) => {
          const wrapFleetDoc = async (doc: Record<string, unknown>) => {
            passedRawPassword = String(doc.password || '');
            // Simulate models/DeliveryPartner.ts pre('save') single bcrypt hash
            const hashed = await bcryptHashFn(passedRawPassword, 10);
            const newId = new Types.ObjectId();
            createdPartnerId = newId.toString();
            const createdDoc: Record<string, unknown> = {
              _id: newId,
              walletBalance: 0,
              codCollectedBalance: 0,
              ...doc,
              password: hashed,
              tokenVersion: 0,
              status: DeliveryPartnerStatus.ACTIVE,
              isDeleted: false,
              comparePassword: async (cand: string) => bcryptCompareFn(cand, hashed),
              toObject: () => ({ ...createdDoc }),
            };
            storedFleetPartner = createdDoc;
            syntheticCreatedPartners.set(createdPartnerId, createdDoc);
            return createdDoc;
          };
          if (Array.isArray(input)) {
            const results: Array<Record<string, unknown>> = [];
            for (const item of input) {
              results.push(await wrapFleetDoc(item));
            }
            return results;
          }
          return wrapFleetDoc(input);
        };
        (DeliveryPartner as unknown as Record<string, unknown>).findOne = (
          filter: Record<string, unknown> = {}
        ) => {
          if (
            filter.phone === '03007778899' &&
            storedFleetPartner &&
            (!filter.isDeleted || !storedFleetPartner.isDeleted)
          ) {
            return makeChainQuery(storedFleetPartner);
          }
          return makeChainQuery(null);
        };

        currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
        const fleetCreateLoginRes = await createRiderBySuperAdmin({
          name: 'Fleet Login Rider',
          phone: '03007778899',
          password: '  RiderPass8  ',
          city: 'Peshawar',
        });
        currentSession = null;
        mockRateLimits.clear();
        mockCookies = {};
        mockHeaders = new Headers({ 'x-forwarded-for': '198.51.100.54' });

        const fleetWrongPwRes = await riderLogin('03007778899', 'WrongPass8');
        const fleetGoodPwRes = await riderLogin('03007778899', 'RiderPass8');
        const fleetSessionPayload = mockCookies[RIDER_COOKIE_NAME]
          ? verifyRiderToken(mockCookies[RIDER_COOKIE_NAME])
          : null;

        assert(
          fleetCreateLoginRes.success &&
            passedRawPassword === 'RiderPass8' &&
            !/^\$2[aby]?\$\d{2}\$/.test(passedRawPassword) &&
            !fleetWrongPwRes.success &&
            fleetGoodPwRes.success &&
            Boolean(createdPartnerId) &&
            fleetSessionPayload?.partnerId === createdPartnerId,
          'createRiderBySuperAdmin passes plaintext to pre-save hook (single hash) so rider can log in via riderLogin'
        );
      } finally {
        (DeliveryPartner as unknown as Record<string, unknown>).create = prevFleetCreate;
        (DeliveryPartner as unknown as Record<string, unknown>).findOne = prevFleetFindOne;
        mockRateLimits.clear();
        mockCookies = {};
        currentSession = null;
      }

      // Existing rider with short stored password (<8 chars) can still log in and receive non-password updates
      currentSession = null;
      mockRateLimits.clear();
      mockCookies = {};
      mockHeaders = new Headers({ 'x-forwarded-for': '198.51.100.55' });
      mockPartnerState.password = 'old6pw';
      const legacyShortLoginRes = await riderLogin('03001234567', 'old6pw');
      currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
      const legacyNonPassUpdateRes = await updateDeliveryPartner({ id: IDS.partnerId, area: 'Hayatabad' });
      currentSession = null;
      assert(
        legacyShortLoginRes.success && legacyNonPassUpdateRes.success,
        'Existing rider with short stored password (<8 chars) can still log in and receive non-password updates'
      );

      // Phase 3.2: riderLogin anti-enumeration (unknown phone, wrong password, deactivated) + dummy bcrypt compare + rate limiter (Mongo + MockDb)
      let bcryptCompareCalls = 0;
      onBcryptCompare = () => {
        bcryptCompareCalls++;
      };
      const savedMongoUriForMockTest = process.env.MONGODB_URI;
      try {
        mockRateLimits.clear();
        mockCookies = {};
        mockHeaders = new Headers({ 'x-forwarded-for': '198.51.100.60' });
        mockPartnerState.status = DeliveryPartnerStatus.ACTIVE;
        mockPartnerState.password = 'ValidRiderPass8';

        bcryptCompareCalls = 0;
        const unknownPhoneRes = await riderLogin('03009998877', 'AnyPassword1');
        const unknownPhoneBcryptCalls = bcryptCompareCalls;
        const wrongPassRes = await riderLogin('03001234567', 'WrongPassword1');
        mockPartnerState.status = DeliveryPartnerStatus.INACTIVE;
        const inactiveRightPassRes = await riderLogin('03001234567', 'ValidRiderPass8');
        const inactiveWrongPassRes = await riderLogin('03001234567', 'WrongPassword1');
        mockPartnerState.status = DeliveryPartnerStatus.ACTIVE;

        const unknownPhoneRateCount = mockRateLimits.get('rider-login:phone:03009998877')?.count || 0;
        const knownPhoneRateCount = mockRateLimits.get('rider-login:phone:03001234567')?.count || 0;

        // Verify unknown phone also gets rate-limited after 8 attempts
        for (let i = 2; i <= 8; i++) {
          mockHeaders = new Headers({ 'x-forwarded-for': `198.51.100.${70 + i}` });
          await riderLogin('03009998877', 'AnyPassword1');
        }
        mockHeaders = new Headers({ 'x-forwarded-for': '198.51.100.88' });
        const unknownPhone9thRes = await riderLogin('03009998877', 'AnyPassword1');

        assert(
          !unknownPhoneRes.success &&
            !wrongPassRes.success &&
            !inactiveRightPassRes.success &&
            !inactiveWrongPassRes.success &&
            unknownPhoneRes.error === 'Incorrect phone number or password.' &&
            wrongPassRes.error === unknownPhoneRes.error &&
            inactiveRightPassRes.error === unknownPhoneRes.error &&
            inactiveWrongPassRes.error === unknownPhoneRes.error &&
            unknownPhoneBcryptCalls === 1 &&
            unknownPhoneRateCount === 1 &&
            knownPhoneRateCount === 3 &&
            !unknownPhone9thRes.success &&
            unknownPhone9thRes.error === 'Too many login attempts. Please wait and try again.',
          'Mongo riderLogin returns identical generic error for unknown phone, wrong password, and deactivated rider, runs dummy bcrypt compare, and rate-limits all paths'
        );

        // MockDb branch: anti-enumeration, dummy bcrypt compare, short legacy login, and rate limiting
        simulatedReadyState = 0;
        delete process.env.MONGODB_URI;
        mockRateLimits.clear();
        mockHeaders = new Headers({ 'x-forwarded-for': '198.51.100.90' });
        const mockShortPartner = MockDb.createDeliveryPartner({
          name: 'Mock Legacy Rider',
          phone: '03006665544',
          password: 'short6',
          status: DeliveryPartnerStatus.ACTIVE,
        });
        const mockInactivePartner = MockDb.createDeliveryPartner({
          name: 'Mock Inactive Rider',
          phone: '03006665545',
          password: 'ValidRiderPass8',
          status: DeliveryPartnerStatus.INACTIVE,
        });
        assert(Boolean(mockShortPartner._id && mockInactivePartner._id), 'MockDb seeded legacy short-password and inactive riders');

        const mockLegacyLoginRes = await riderLogin('03006665544', 'short6');
        bcryptCompareCalls = 0;
        const mockUnknownRes = await riderLogin('03006669999', 'AnyPassword1');
        const mockUnknownBcryptCalls = bcryptCompareCalls;
        const mockWrongPassRes = await riderLogin('03006665544', 'wrongpass');
        const mockInactiveRes = await riderLogin('03006665545', 'ValidRiderPass8');
        for (let i = 2; i <= 8; i++) {
          mockHeaders = new Headers({ 'x-forwarded-for': `198.51.100.${100 + i}` });
          await riderLogin('03006669999', 'AnyPassword1');
        }
        mockHeaders = new Headers({ 'x-forwarded-for': '198.51.100.199' });
        const mockUnknown9thRes = await riderLogin('03006669999', 'AnyPassword1');

        assert(
          mockLegacyLoginRes.success &&
            !mockUnknownRes.success &&
            !mockWrongPassRes.success &&
            !mockInactiveRes.success &&
            mockUnknownRes.error === 'Incorrect phone number or password.' &&
            mockWrongPassRes.error === mockUnknownRes.error &&
            mockInactiveRes.error === mockUnknownRes.error &&
            mockUnknownBcryptCalls === 1 &&
            !mockUnknown9thRes.success &&
            mockUnknown9thRes.error === 'Too many login attempts. Please wait and try again.',
          'MockDb riderLogin allows existing short stored password, returns generic error for unknown/wrong/deactivated, runs dummy bcrypt compare, and rate-limits attempts'
        );
      } finally {
        simulatedReadyState = 1;
        onBcryptCompare = null;
        if (savedMongoUriForMockTest !== undefined) {
          process.env.MONGODB_URI = savedMongoUriForMockTest;
        } else {
          delete process.env.MONGODB_URI;
        }
      }
    } finally {
      simulateRateLimitUnavailable = false;
      mockRateLimits.clear();
      mockHeaders = new Headers();
      (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
      mockPartnerState.status = DeliveryPartnerStatus.ACTIVE;
      mockPartnerState.isDeleted = false;
      mockPartnerState.tokenVersion = 0;
      mockPartnerState.password = 'InitialRiderPass1';
      mockCookies = {};
      currentSession = null;
      if (savedNextAuthSecret !== undefined) {
        process.env.NEXTAUTH_SECRET = savedNextAuthSecret;
      } else {
        delete process.env.NEXTAUTH_SECRET;
      }
    }

    /* ------------------------------------------------------------------------
       SUITE 4C: CREDENTIALS AUTHORIZE RATE LIMITING & ANTI-ENUMERATION
       ------------------------------------------------------------------------ */
    console.log('\n--- Suite 4C: Credentials Login Rate Limiting & Anti-Enumeration ---');
    const { authOptions } = await import('../lib/auth');
    const credProvider = authOptions.providers.find((p) => p.id === 'credentials') as unknown as {
      options: {
        authorize: (
          credentials: { email?: string; password?: string } | undefined,
          req: { headers?: Record<string, string>; method?: string; query?: Record<string, string>; body?: Record<string, string> }
        ) => Promise<Record<string, unknown> | null>;
      };
    };
    const credentialsAuthorize = credProvider.options.authorize;
    const bcryptCredMod = (await import('bcryptjs')) as unknown as {
      hash?: (s: string, r: number) => Promise<string>;
      default?: { hash: (s: string, r: number) => Promise<string> };
    };
    const credHashFn = bcryptCredMod.hash || bcryptCredMod.default!.hash;
    const validUserPw = 'CustomerSecret#8';
    const validUserPwHash = await credHashFn(validUserPw, 10);

    const origCustPw = syntheticUsers.get(IDS.customer)!.password;
    const origInactivePw = syntheticUsers.get(IDS.inactiveAdmin)!.password;
    const origDeletedPw = syntheticUsers.get(IDS.deletedSuperAdmin)!.password;

    try {
      syntheticUsers.get(IDS.customer)!.password = validUserPwHash;
      syntheticUsers.get(IDS.inactiveAdmin)!.password = validUserPwHash;
      syntheticUsers.get(IDS.deletedSuperAdmin)!.password = validUserPwHash;

      // 1. Correct login within limits works
      mockRateLimits.clear();
      const okUser = await credentialsAuthorize(
        { email: '  CUSTOMER@oxshoes.pk  ', password: validUserPw },
        { headers: { 'x-forwarded-for': '203.0.113.10' } }
      );
      assert(
        Boolean(
          okUser &&
            okUser.id === IDS.customer &&
            okUser.email === 'customer@oxshoes.pk' &&
            okUser.role === UserRole.CUSTOMER
        ),
        'Credentials authorize succeeds for active non-deleted user within rate limits'
      );

      // 2. Unknown email, wrong password, inactive, and deleted accounts return identical null & dummy bcrypt compare runs
      let credBcryptCalls = 0;
      let lastComparedHash = '';
      onBcryptCompare = (_s, hash) => {
        credBcryptCalls++;
        lastComparedHash = hash;
      };
      mockRateLimits.clear();
      credBcryptCalls = 0;
      const unknownCredRes = await credentialsAuthorize(
        { email: 'nobody@oxshoes.pk', password: 'AnyPassword1' },
        { headers: { 'x-forwarded-for': '203.0.113.11' } }
      );
      const unknownBcryptCount = credBcryptCalls;
      const unknownHashUsed = lastComparedHash;

      const wrongPwCredRes = await credentialsAuthorize(
        { email: 'customer@oxshoes.pk', password: 'WrongPassword1' },
        { headers: { 'x-forwarded-for': '203.0.113.12' } }
      );
      const inactiveCredRes = await credentialsAuthorize(
        { email: 'inactive@oxshoes.pk', password: validUserPw },
        { headers: { 'x-forwarded-for': '203.0.113.13' } }
      );
      const deletedCredRes = await credentialsAuthorize(
        { email: 'deleted@oxshoes.pk', password: validUserPw },
        { headers: { 'x-forwarded-for': '203.0.113.14' } }
      );
      assert(
        unknownCredRes === null &&
          wrongPwCredRes === null &&
          inactiveCredRes === null &&
          deletedCredRes === null &&
          unknownCredRes === wrongPwCredRes &&
          unknownBcryptCount === 1 &&
          unknownHashUsed.startsWith('$2b$10$'),
        'Credentials authorize returns identical null failure for unknown, wrong password, inactive, and deleted accounts, and runs cost-10 dummy bcrypt compare on unknown email'
      );

      // 3. Email limit exceeded (8 attempts per 900s across IPs)
      mockRateLimits.clear();
      let unexpectedSuccess = false;
      for (let i = 1; i <= 8; i++) {
        const res = await credentialsAuthorize(
          { email: 'customer@oxshoes.pk', password: 'WrongPassword1' },
          { headers: { 'x-forwarded-for': `198.51.100.${i}` } }
        );
        if (res !== null) unexpectedSuccess = true;
      }
      credBcryptCalls = 0;
      const email9thRes = await credentialsAuthorize(
        { email: '  CUSTOMER@oxshoes.pk ', password: validUserPw },
        { headers: { 'x-forwarded-for': '198.51.100.99' } }
      );
      assert(
        !unexpectedSuccess &&
          (mockRateLimits.get('credentials-login:email:customer@oxshoes.pk')?.count || 0) === 9 &&
          email9thRes === null &&
          credBcryptCalls === 0,
        'Credentials authorize allows 8 attempts per normalized email in 900s across IPs and blocks the 9th before bcrypt comparison'
      );

      // 4. IP limit exceeded (30 attempts per 900s across emails)
      mockRateLimits.clear();
      for (let i = 1; i <= 30; i++) {
        await credentialsAuthorize(
          { email: `unknown-${i}@oxshoes.pk`, password: 'WrongPassword1' },
          { headers: { 'x-forwarded-for': '203.0.113.55' } }
        );
      }
      const ipCountAt30 = mockRateLimits.get('credentials-login:ip:203.0.113.55')?.count || 0;
      credBcryptCalls = 0;
      const ip31Res = await credentialsAuthorize(
        { email: 'customer@oxshoes.pk', password: validUserPw },
        { headers: { 'x-forwarded-for': '203.0.113.55' } }
      );
      assert(
        ipCountAt30 === 30 &&
          (mockRateLimits.get('credentials-login:ip:203.0.113.55')?.count || 0) === 31 &&
          ip31Res === null &&
          credBcryptCalls === 0,
        'Credentials authorize allows 30 attempts per IP in 900s across emails and blocks the 31st before bcrypt comparison'
      );

      // 5. Limiter store unavailable: fail closed in production, warn-and-continue in non-production
      mockRateLimits.clear();
      simulateRateLimitUnavailable = true;
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      credBcryptCalls = 0;
      const credUnavailProdRes = await credentialsAuthorize(
        { email: 'customer@oxshoes.pk', password: validUserPw },
        { headers: { 'x-forwarded-for': '203.0.113.66' } }
      );
      const credUnavailProdBcrypt = credBcryptCalls;

      (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
      const credUnavailDevRes = await credentialsAuthorize(
        { email: 'customer@oxshoes.pk', password: validUserPw },
        { headers: { 'x-forwarded-for': '203.0.113.66' } }
      );
      simulateRateLimitUnavailable = false;
      assert(
        credUnavailProdRes === null &&
          credUnavailProdBcrypt === 0 &&
          Boolean(credUnavailDevRes && credUnavailDevRes.id === IDS.customer),
        'Credentials authorize fails closed before password check when limiter store is unavailable in production, and warns-and-continues in non-production'
      );
    } finally {
      simulateRateLimitUnavailable = false;
      onBcryptCompare = null;
      mockRateLimits.clear();
      (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
      syntheticUsers.get(IDS.customer)!.password = origCustPw;
      syntheticUsers.get(IDS.inactiveAdmin)!.password = origInactivePw;
      syntheticUsers.get(IDS.deletedSuperAdmin)!.password = origDeletedPw;
    }

    /* ------------------------------------------------------------------------
       SUITE 4B: USER PROFILE, ADDRESS, AND ORDER OWNERSHIP VS LIVE ELEVATED ADMIN
       ------------------------------------------------------------------------ */
    console.log('\n--- Suite 4B: User Profile, Address & Order Cross-Customer / Own-Data Access ---');
    const validTestAddress = {
      label: 'Home',
      fullName: 'Test Customer',
      phone: '+923001234567',
      street: 'Inayat Killi Bazar',
      villageAddress: '',
      city: 'Bajaur',
      postalCode: '18500',
      isDefault: true,
    };

    for (const actor of ACTORS) {
      currentSession = actor.session;
      const crossOrders = await getUserOrders(IDS.otherCustomer);
      const crossProfile = await getUserProfile(IDS.otherCustomer);
      const crossAddAddr = await addAddress(IDS.otherCustomer, validTestAddress);
      const crossDelAddr = await deleteAddress(IDS.otherCustomer, '679000000000000000000001');

      assert(
        crossOrders.success === actor.isElevated &&
          crossProfile.success === actor.isElevated &&
          crossAddAddr.success === actor.isElevated &&
          crossDelAddr.success === actor.isElevated,
        `Cross-customer user/order actions [${actor.label}] -> elevated=${actor.isElevated}`
      );
    }

    // Live role check: ADMIN cannot inspect/modify another SUPER_ADMIN; SUPER_ADMIN can
    currentSession = { user: { id: IDS.admin, role: UserRole.ADMIN } };
    const adminReadSuperProfile = await getUserProfile(IDS.superAdmin);
    const adminAddSuperAddr = await addAddress(IDS.superAdmin, validTestAddress);
    const adminDelSuperAddr = await deleteAddress(IDS.superAdmin, '679000000000000000000001');
    assert(
      !adminReadSuperProfile.success && !adminAddSuperAddr.success && !adminDelSuperAddr.success,
      'ADMIN cannot view or modify a SUPER_ADMIN profile/addresses'
    );

    currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
    const superReadSuperProfile = await getUserProfile(IDS.secondSuperAdmin);
    assert(superReadSuperProfile.success, 'Live SUPER_ADMIN can inspect another SUPER_ADMIN profile');

    // Customer own-data access continues working (and stale session admin claim is still blocked on others)
    currentSession = { user: { id: IDS.customer, role: UserRole.CUSTOMER } };
    const custSelfProfileNoArg = await getUserProfile();
    const custSelfProfileWithId = await getUserProfile(IDS.customer);
    const custSelfAddAddr = await addAddress(IDS.customer, validTestAddress);
    const createdAddrId = custSelfAddAddr.success ? (custSelfAddAddr.data?.[0]?._id?.toString() || '') : '';
    const custSelfDelAddr = await deleteAddress(IDS.customer, createdAddrId);
    const custSelfOrders = await getUserOrders(IDS.customer);
    const custOwnOrderById = await getOrderById(IDS.customerOrderId);
    const custOtherOrderById = await getOrderById(IDS.orderId);

    assert(
      custSelfProfileNoArg.success &&
        custSelfProfileWithId.success &&
        custSelfAddAddr.success &&
        Boolean(createdAddrId) &&
        custSelfDelAddr.success &&
        (custSelfDelAddr.data?.length ?? -1) === 0 &&
        custSelfOrders.success &&
        (custSelfOrders.data?.length ?? 0) === 1 &&
        custOwnOrderById.success &&
        !custOtherOrderById.success,
      'Customer own-data access (profile, add/delete address, getUserOrders, own getOrderById) works while other customer order fails'
    );

    // Non-elevated manager own-data profile/address access keeps working
    currentSession = { user: { id: IDS.mgrOrders, role: UserRole.MANAGER, department: Department.ORDERS } };
    const mgrSelfProfile = await getUserProfile(IDS.mgrOrders);
    const mgrSelfAddAddr = await addAddress(IDS.mgrOrders, validTestAddress);
    const mgrAddrId = mgrSelfAddAddr.success ? (mgrSelfAddAddr.data?.[0]?._id?.toString() || '') : '';
    const mgrSelfDelAddr = await deleteAddress(IDS.mgrOrders, mgrAddrId);
    assert(
      mgrSelfProfile.success && mgrSelfAddAddr.success && Boolean(mgrAddrId) && mgrSelfDelAddr.success,
      'Non-elevated manager own-data profile and address management keeps working'
    );

    // Stale session role claim on customer cannot read another customer's order via getOrderById
    currentSession = { user: { id: IDS.customer, role: UserRole.SUPER_ADMIN } };
    const staleClaimOrderRead = await getOrderById(IDS.orderId);
    assert(
      !staleClaimOrderRead.success,
      'Stale session SUPER_ADMIN claim on DB CUSTOMER cannot read another customer order via getOrderById'
    );

    // verifyReferralsAuthorization: own-data works; stale session role claim is denied on cross-customer; live ADMIN/SUPER_ADMIN allowed
    currentSession = { user: { id: IDS.customer, role: UserRole.SUPER_ADMIN } };
    const refAuthOwn = await verifyReferralsAuthorization({ id: IDS.customer, role: UserRole.CUSTOMER });
    const refAuthStaleCross = await verifyReferralsAuthorization(
      { id: IDS.customer, role: UserRole.SUPER_ADMIN },
      IDS.otherCustomer
    );
    currentSession = { user: { id: IDS.admin, role: UserRole.ADMIN } };
    const refAuthLiveAdminCross = await verifyReferralsAuthorization(
      { id: IDS.admin, role: UserRole.ADMIN },
      IDS.otherCustomer
    );
    const refAuthMismatchArg = await verifyReferralsAuthorization(
      { id: IDS.customer, role: UserRole.ADMIN },
      IDS.otherCustomer
    );
    assert(
      refAuthOwn.success &&
        refAuthOwn.data?.targetUserId === IDS.customer &&
        !refAuthStaleCross.success &&
        refAuthLiveAdminCross.success &&
        refAuthLiveAdminCross.data?.targetUserId === IDS.otherCustomer &&
        !refAuthMismatchArg.success,
      'verifyReferralsAuthorization allows own-data, blocks stale session claim cross-customer, and allows live DB elevated admin'
    );

    // createReturnRequest: immediate generic 401 without valid session; uniform ownership failure message across registered & guest orders; crypto hex RMA format
    const expectedUnauthReturnErr = 'Unauthenticated: Please sign in to submit a return request.';
    currentSession = null;
    const unauthReturn = await createReturnRequest({
      orderNumber: 'OX-2026-0003',
      phone: '+923001111111',
      reason: ReturnReason.SIZE_ISSUE,
      detailedReason: 'Unauthenticated attempt',
    });
    assert(
      !unauthReturn.success && unauthReturn.error === expectedUnauthReturnErr,
      'createReturnRequest rejects missing session immediately with generic 401 message'
    );

    currentSession = { user: { id: IDS.customer, role: UserRole.CUSTOMER, revoked: true } };
    const revokedReturn = await createReturnRequest({
      orderNumber: 'OX-2026-0003',
      phone: '+923001111111',
      reason: ReturnReason.SIZE_ISSUE,
      detailedReason: 'Revoked session attempt',
    });
    assert(
      !revokedReturn.success && revokedReturn.error === expectedUnauthReturnErr,
      'createReturnRequest rejects revoked session immediately with identical generic 401 message'
    );

    currentSession = { user: { id: 'not-a-valid-id', role: UserRole.CUSTOMER } };
    const invalidIdSessionReturn = await createReturnRequest({
      orderNumber: 'OX-2026-0003',
      phone: '+923001111111',
      reason: ReturnReason.SIZE_ISSUE,
      detailedReason: 'Invalid session id attempt',
    });
    assert(
      !invalidIdSessionReturn.success && invalidIdSessionReturn.error === expectedUnauthReturnErr,
      'createReturnRequest rejects invalid session user ID immediately with identical generic 401 message'
    );

    const expectedOwnershipErr = 'Unauthorized: You do not have permission to request a return for this order.';

    currentSession = { user: { id: IDS.customer, role: UserRole.CUSTOMER } };
    const custOwnReturn = await createReturnRequest({
      orderNumber: 'OX-2026-0003',
      phone: '+923001111111',
      reason: ReturnReason.SIZE_ISSUE,
      detailedReason: 'Need one size bigger',
    });
    assert(
      custOwnReturn.success && /^RMA-\d{4}-[0-9A-F]{8}$/.test(custOwnReturn.data?.rmaNumber || ''),
      'createReturnRequest allows customer on own delivered order and generates crypto hex RMA'
    );

    currentSession = { user: { id: IDS.customer, role: UserRole.SUPER_ADMIN } };
    const staleClaimCrossReturn = await createReturnRequest({
      orderNumber: 'OX-2026-0004',
      phone: '+923002222222',
      reason: ReturnReason.SIZE_ISSUE,
      detailedReason: 'Forged cross-customer return',
    });
    assert(
      !staleClaimCrossReturn.success && staleClaimCrossReturn.error === expectedOwnershipErr,
      'createReturnRequest rejects stale SUPER_ADMIN session claim on cross-customer order with generic ownership error'
    );

    currentSession = { user: { id: IDS.mgrOrders, role: UserRole.MANAGER, department: Department.ORDERS } };
    const mgrCrossReturn = await createReturnRequest({
      orderNumber: 'OX-2026-0004',
      phone: '+923002222222',
      reason: ReturnReason.SIZE_ISSUE,
      detailedReason: 'Manager cross-customer return',
    });
    assert(
      !mgrCrossReturn.success && mgrCrossReturn.error === expectedOwnershipErr,
      'createReturnRequest rejects non-elevated ORDERS MANAGER on cross-customer order with generic ownership error'
    );

    currentSession = {
      user: { id: IDS.customer, email: 'customer@oxshoes.pk', role: UserRole.CUSTOMER, isEmailVerified: true },
    };
    const guestEmailMismatchReturn = await createReturnRequest({
      orderNumber: 'OX-2026-0005',
      phone: '+923003333333',
      reason: ReturnReason.SIZE_ISSUE,
      detailedReason: 'Wrong email on guest order',
    });
    assert(
      !guestEmailMismatchReturn.success && guestEmailMismatchReturn.error === expectedOwnershipErr,
      'createReturnRequest rejects mismatched email on guest order with identical generic ownership error'
    );

    currentSession = {
      user: { id: IDS.customer, email: 'guest-verified@oxshoes.pk', role: UserRole.CUSTOMER, isEmailVerified: false },
    };
    const guestUnverifiedReturn = await createReturnRequest({
      orderNumber: 'OX-2026-0005',
      phone: '+923003333333',
      reason: ReturnReason.SIZE_ISSUE,
      detailedReason: 'Unverified matching email on guest order',
    });
    assert(
      !guestUnverifiedReturn.success && guestUnverifiedReturn.error === expectedOwnershipErr,
      'createReturnRequest rejects unverified matching email on guest order with identical generic ownership error'
    );

    currentSession = {
      user: { id: IDS.customer, email: 'guest-verified@oxshoes.pk', role: UserRole.CUSTOMER, isEmailVerified: true },
    };
    const guestPayloadsBefore = createdReturnPayloads.length;
    const guestVerifiedReturn = await createReturnRequest({
      orderNumber: 'OX-2026-0005',
      phone: '+923003333333',
      reason: ReturnReason.SIZE_ISSUE,
      detailedReason: 'Verified email on guest order',
    });
    const guestCreatedDoc = createdReturnPayloads[guestPayloadsBefore];
    assert(
      guestVerifiedReturn.success &&
        /^RMA-\d{4}-[0-9A-F]{8}$/.test(guestVerifiedReturn.data?.rmaNumber || '') &&
        String(guestCreatedDoc?.userId || '') === IDS.customer,
      'createReturnRequest allows verified matching guest email, generates crypto hex RMA, and binds session userId'
    );

    currentSession = { user: { id: IDS.admin, role: UserRole.ADMIN } };
    const adminGuestPayloadsBefore = createdReturnPayloads.length;
    const adminGuestReturn = await createReturnRequest({
      orderNumber: 'OX-2026-0005',
      phone: '+923003333333',
      reason: ReturnReason.SIZE_ISSUE,
      detailedReason: 'Admin guest order return',
    });
    const adminGuestCreatedDoc = createdReturnPayloads[adminGuestPayloadsBefore];
    const liveAdminCrossReturn = await createReturnRequest({
      orderNumber: 'OX-2026-0004',
      phone: '+923002222222',
      reason: ReturnReason.SIZE_ISSUE,
      detailedReason: 'Support return creation for customer',
    });
    assert(
      liveAdminCrossReturn.success &&
        /^RMA-\d{4}-[0-9A-F]{8}$/.test(liveAdminCrossReturn.data?.rmaNumber || '') &&
        adminGuestReturn.success &&
        (adminGuestCreatedDoc?.userId ?? null) === null,
      'createReturnRequest permits live DB-verified ADMIN on cross-customer order without claiming guest userId'
    );

    /* ------------------------------------------------------------------------
       SUITE 5: ADMIN SHELL & 4 HARDENED ADMIN PAGES
       ------------------------------------------------------------------------ */
    console.log('\n--- Suite 5: Admin Shell & Hardened Admin Pages ---');
    for (const actor of ACTORS) {
      currentSession = actor.session;
      const layoutCheck = await runPageRedirectCheck(() => AdminLayout({ children: null }));
      const expectedLayoutRedirect =
        !actor.session?.user?.id || actor.session.user.revoked
          ? '/login'
          : actor.isConsoleAllowed
            ? null
            : '/my-account';
      assert(
        layoutCheck.redirectTo === expectedLayoutRedirect,
        `app/admin/layout.tsx [${actor.label}] -> ${expectedLayoutRedirect || 'render'}`
      );

      const dashPageCheck = await runPageRedirectCheck(() => AdminDashboardPage());
      assert(
        dashPageCheck.redirectTo === expectedLayoutRedirect,
        `app/admin/page.tsx [${actor.label}] -> ${expectedLayoutRedirect || 'render'}`
      );

      if (actor.session?.user?.id && !actor.session.user.revoked) {
        const custPage = await runPageRedirectCheck(() => AdminCustomersPage());
        const notifPage = await runPageRedirectCheck(() => AdminNotificationsPage());
        assert(
          (actor.isElevated ? custPage.rendered : custPage.redirectTo === '/admin?error=unauthorized') &&
            (actor.isElevated ? notifPage.rendered : notifPage.redirectTo === '/admin?error=unauthorized'),
          `app/admin/{customers,notifications}/page.tsx [${actor.label}] -> ${actor.isElevated ? 'render' : 'redirect'}`
        );

        const delPartnersPage = await runPageRedirectCheck(() => DeliveryPartnersPage());
        const expectDelPartners = actor.isElevated || actor.label === 'manager_delivery_dispatch';
        assert(
          expectDelPartners ? delPartnersPage.rendered : delPartnersPage.redirectTo === '/admin?error=unauthorized',
          `app/admin/delivery-partners/page.tsx [${actor.label}] -> ${expectDelPartners ? 'render' : 'redirect'}`
        );

        const archOrdersPage = await runPageRedirectCheck(() => ArchivedOrdersPage());
        const expectOrdersRead =
          actor.isElevated || actor.label === 'manager_orders' || actor.label === 'stale_claim_superadmin_for_manager';
        assert(
          expectOrdersRead ? archOrdersPage.rendered : archOrdersPage.redirectTo === '/admin?error=unauthorized',
          `app/admin/archived-orders/page.tsx [${actor.label}] -> ${expectOrdersRead ? 'render' : 'redirect'}`
        );

        const oxShoesPage = await runPageRedirectCheck(() => OxShoesAdminPage());
        const expectInvRead = actor.isElevated || actor.label === 'manager_inventory';
        assert(
          expectInvRead ? oxShoesPage.rendered : oxShoesPage.redirectTo === '/admin?error=unauthorized',
          `app/admin/ox-shoes/page.tsx [${actor.label}] -> ${expectInvRead ? 'render' : 'redirect'}`
        );

        const orderDetailPage = await runPageRedirectCheck(() =>
          AdminOrderDetailPage({ params: Promise.resolve({ id: IDS.orderId }) })
        );
        const expectOrderDetail =
          expectOrdersRead || actor.label === 'manager_delivery_view' || actor.label === 'manager_delivery_dispatch';
        assert(
          expectOrderDetail ? orderDetailPage.rendered : orderDetailPage.redirectTo === '/admin?error=unauthorized',
          `app/admin/orders/[id]/page.tsx [${actor.label}] -> ${expectOrderDetail ? 'render' : 'redirect'}`
        );
      }
    }

    /* ------------------------------------------------------------------------
       SUITE 6: PRODUCTION MOCKDB UNREACHABILITY (FAIL-CLOSED)
       ------------------------------------------------------------------------ */
    console.log('\n--- Suite 6: Production MockDb Unreachability (Fail-Closed) ---');
    simulatedReadyState = 0;
    delete process.env.MONGODB_URI;
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    process.env.ALLOW_OFFLINE_MOCK_AUTH = 'true';
    currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };

    assert(
      isApprovedMockEnvironment() === false,
      'isApprovedMockEnvironment() strictly returns false when NODE_ENV === "production" even if ALLOW_OFFLINE_MOCK_AUTH="true"'
    );

    const prodGuard = await verifyElevatedAdminAuth();
    assert(!prodGuard.authorized, 'Production + disconnected DB fails closed in verifyElevatedAdminAuth');

    const prodDbQuery = await dbQueryPostRoute(
      new NextRequest('http://localhost/api/db/query', {
        method: 'POST',
        body: JSON.stringify({ action: 'count_all' }),
      })
    );
    assert(prodDbQuery.status === 403, 'POST /api/db/query returns 403 in production');

    const prodCoupons = await getAllCoupons();
    const prodBanners = await getAllAdminBanners();
    const prodDash = await getAdminMetrics();
    const prodWallet = await getAllWalletOverviewAdmin();
    const prodRefs = await getAllReferralsAdmin();
    const prodArch = await archiveOrder(IDS.orderId);
    const prodCoupDel = await couponDeleteRoute(
      new NextRequest(`http://localhost/api/coupons/${IDS.couponId}`, { method: 'DELETE' }),
      { params: Promise.resolve({ id: IDS.couponId }) }
    );
    const prodNotif = await notificationsSendRoute(
      new NextRequest('http://localhost/api/notifications/send', {
        method: 'POST',
        body: JSON.stringify({ target: 'all', title: 'Test', message: 'Test' }),
      })
    );

    const prodOrderById = await getOrderById(IDS.orderId);

    assert(
      !prodCoupons.success &&
        !prodBanners.success &&
        !prodDash.success &&
        !prodWallet.success &&
        !prodRefs.success &&
        !prodArch.success &&
        !prodOrderById.success &&
        prodCoupDel.status !== 200 &&
        prodNotif.status !== 200,
      'Production mode fails closed across all hardened actions (including getOrderById) & routes with zero MockDb fallback'
    );

    // Outside production, mock fallback in getOrderById MUST remain unreachable unless ALLOW_OFFLINE_MOCK_AUTH === 'true'
    (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
    delete process.env.ALLOW_OFFLINE_MOCK_AUTH;
    currentSession = { user: { id: IDS.customer, role: UserRole.SUPER_ADMIN } };
    const unapprovedMockOrderRead = await getOrderById('660e1234567890abcdef1234');
    process.env.ALLOW_OFFLINE_MOCK_AUTH = 'true';
    assert(
      !unapprovedMockOrderRead.success,
      'getOrderById mock admin fallback is unreachable in test/dev when ALLOW_OFFLINE_MOCK_AUTH is not enabled'
    );

    void CouponType.PERCENTAGE;
    void BannerPosition.HERO;
    void ReferralStatus.PENDING;

    const { AppError, handleActionError } = await import('../lib/error-handler');
    const appErrResult = handleActionError(new AppError('Promotional coupon usage limit has been reached.', { coupon: ['Limit reached'] }));
    const rawDupErrResult = handleActionError(new Error('MongoServerError: E11000 internal replica host 10.0.0.5 detail'));
    const rawGenericErrResult = handleActionError(new Error('Internal replica host 10.0.0.5 connection reset detail'));
    assert(
      appErrResult.success === false &&
        appErrResult.error === 'Promotional coupon usage limit has been reached.' &&
        appErrResult.fieldErrors?.coupon?.[0] === 'Limit reached' &&
        rawDupErrResult.success === false &&
        rawDupErrResult.error === 'Duplicate record conflict. Operation was safely rejected.' &&
        !/E11000|10\.0\.0\.5|MongoServerError|internal replica host/i.test(rawDupErrResult.error) &&
        rawGenericErrResult.success === false &&
        rawGenericErrResult.error === 'An unexpected error occurred. Please try again.' &&
        !/10\.0\.0\.5|internal replica host/i.test(rawGenericErrResult.error),
      'handleActionError exposes only AppError/ZodError details, returns sanitized conflict message for E11000, and sanitizes generic internal Error messages'
    );

    const throwingHeaders = {
      get: () => {
        throw new Error('Internal Redis cluster 10.2.3.4 secret error');
      },
    } as unknown as Headers;
    const otpVerify500Res = await otpVerifyRoute({
      headers: throwingHeaders,
      json: async () => ({ phone: '+923001234567', otp: '123456' }),
    } as unknown as NextRequest);
    const otpSend500Res = await otpSendRoute({
      headers: throwingHeaders,
      json: async () => ({ phone: '+923001234567' }),
    } as unknown as NextRequest);
    const otpVerify500Body = (await otpVerify500Res.json()) as { error?: string };
    const otpSend500Body = (await otpSend500Res.json()) as { error?: string };
    assert(
      otpVerify500Res.status === 500 &&
        otpVerify500Body.error === 'Verification failed. Please try again.' &&
        !otpVerify500Body.error.includes('10.2.3.4') &&
        otpSend500Res.status === 500 &&
        otpSend500Body.error === 'Failed to process verification request. Please try again.' &&
        !otpSend500Body.error.includes('10.2.3.4'),
      'POST /api/otp/verify and /api/otp/send return generic 500 messages without internal details'
    );

    const { apiErrorResponse } = await import('../lib/api-error');
    const apiAppErr = apiErrorResponse(new AppError('Explicit validation error.'), {
      route: 'TEST /api/app-err',
      status: 400,
    });
    const apiAppErrBody = (await apiAppErr.json()) as { success?: boolean; error?: string };
    const apiRawErr = apiErrorResponse(new Error('mongodb+srv://user:secret@cluster0.internal/db'), {
      route: 'TEST /api/raw-err',
      publicMessage: 'Service failed.',
      status: 502,
    });
    const apiRawErrBody = (await apiRawErr.json()) as { success?: boolean; error?: string };
    const { POST: contactPostRoute } = await import('../app/api/contact/route');
    const contact500Res = await contactPostRoute({
      headers: throwingHeaders,
      json: async () => ({ name: 'A', email: 'a@b.com', message: 'Hello world' }),
    } as unknown as NextRequest);
    const contact500Body = (await contact500Res.json()) as Record<string, unknown>;
    assert(
      apiAppErr.status === 400 &&
        apiAppErrBody.success === false &&
        apiAppErrBody.error === 'Explicit validation error.' &&
        apiRawErr.status === 502 &&
        apiRawErrBody.success === false &&
        apiRawErrBody.error === 'Service failed.' &&
        contact500Res.status === 500 &&
        !('success' in contact500Body) &&
        contact500Body.error === 'Failed to submit inquiry. Please try again.',
      'apiErrorResponse passes through AppError, sanitizes internal Errors, and preserves { error } shape for contact/newsletter/cron'
    );

    await runStaticSecurityAssertions();

    /* ------------------------------------------------------------------------
       SUITE 8: MIGRATION 006 & SECURITY TOKEN / RATELIMIT INDEX INTEGRITY
       ------------------------------------------------------------------------ */
    console.log('\n--- Suite 8: Migration 006 & Security Token / RateLimit Schema Index Integrity ---');
    const { VerificationToken } = await import('../models/VerificationToken');
    const { OtpVerification } = await import('../models/OtpVerification');
    const { ConsumedToken } = await import('../models/ConsumedToken');
    const {
      migrationRegistry,
      MigrationRecord,
      runMigrations,
    } = await import('../lib/db/migrate');

    // 1. Assert NO unique + index:true duplicate declarations on any path of the 4 models,
    //    and NO redundant index:true on VerificationToken.userId/email/purpose/tokenHash
    const m006Models = [
      { model: VerificationToken, name: 'VerificationToken' },
      { model: OtpVerification, name: 'OtpVerification' },
      { model: ConsumedToken, name: 'ConsumedToken' },
      { model: RateLimit, name: 'RateLimit' },
    ];
    const duplicateUniqueIndexPaths: string[] = [];
    for (const entry of m006Models) {
      for (const [pathName, schemaType] of Object.entries(entry.model.schema.paths)) {
        const opts = (schemaType as { options?: { unique?: unknown; index?: unknown } }).options;
        if (opts?.unique === true && opts?.index === true) {
          duplicateUniqueIndexPaths.push(`${entry.name}.${pathName}`);
        }
      }
    }
    const vtPaths = VerificationToken.schema.paths as Record<
      string,
      { options?: { index?: unknown; unique?: unknown } }
    >;
    assert(
      duplicateUniqueIndexPaths.length === 0 &&
        vtPaths.userId?.options?.index !== true &&
        vtPaths.email?.options?.index !== true &&
        vtPaths.purpose?.options?.index !== true &&
        vtPaths.tokenHash?.options?.index !== true,
      'Zero unique+index:true duplicates across the 4 models and redundant index:true removed from VerificationToken (including purpose)'
    );

    // 2. Assert exact schema.indexes() list per model (no purpose_1, exact TTL & unique options)
    const serializeSchemaIndexes = (
      indexes: Array<[Record<string, unknown>, Record<string, unknown>]>
    ) =>
      indexes
        .map(([keys, opts]) => ({
          keys,
          unique: Boolean(opts.unique),
          expireAfterSeconds:
            typeof opts.expireAfterSeconds === 'number' ? opts.expireAfterSeconds : null,
        }))
        .sort((a, b) => JSON.stringify(a.keys).localeCompare(JSON.stringify(b.keys)));

    const expectedVtIndexes = serializeSchemaIndexes([
      [{ tokenHash: 1 }, { unique: true }],
      [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
      [{ email: 1, purpose: 1, createdAt: -1 }, {}],
      [{ userId: 1, purpose: 1, usedAt: 1 }, {}],
    ]);
    const expectedOtpIndexes = serializeSchemaIndexes([
      [{ phone: 1 }, { unique: true }],
      [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
    ]);
    const expectedConsumedIndexes = serializeSchemaIndexes([
      [{ jti: 1 }, { unique: true }],
      [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
    ]);
    const expectedRlIndexes = serializeSchemaIndexes([
      [{ key: 1 }, { unique: true }],
      [{ expiresAt: 1 }, { expireAfterSeconds: 0 }],
    ]);

    assert(
      JSON.stringify(serializeSchemaIndexes(VerificationToken.schema.indexes())) ===
        JSON.stringify(expectedVtIndexes) &&
        JSON.stringify(serializeSchemaIndexes(OtpVerification.schema.indexes())) ===
          JSON.stringify(expectedOtpIndexes) &&
        JSON.stringify(serializeSchemaIndexes(ConsumedToken.schema.indexes())) ===
          JSON.stringify(expectedConsumedIndexes) &&
        JSON.stringify(serializeSchemaIndexes(RateLimit.schema.indexes())) ===
          JSON.stringify(expectedRlIndexes),
      'schema.indexes() matches exact target index list per model (without purpose_1)'
    );

    // 3. Migration 006 offline execution tests (sequential order, --step, --dry-run, duplicates, conflicts, E11000)
    const step006Name = '006_create_security_token_and_rate_limit_indexes';
    const has006Step = migrationRegistry.some((s) => s.name === step006Name);
    assert(has006Step, 'migrationRegistry registers 006_create_security_token_and_rate_limit_indexes');

    const MigrationLockModel = mongoose.models.MigrationLock as unknown as Record<string, unknown>;
    const origMigFind = (MigrationRecord as unknown as Record<string, unknown>).find;
    const origMigCreate = (MigrationRecord as unknown as Record<string, unknown>).create;
    const origLockFindOneAndUpdate = MigrationLockModel.findOneAndUpdate;
    const origLockFindOne = MigrationLockModel.findOne;
    const origLockUpdateOne = MigrationLockModel.updateOne;

    const origVtIndexes = VerificationToken.collection.indexes.bind(VerificationToken.collection);
    const origOtpIndexes = OtpVerification.collection.indexes.bind(OtpVerification.collection);
    const origCtIndexes = ConsumedToken.collection.indexes.bind(ConsumedToken.collection);
    const origRlIndexes = RateLimit.collection.indexes.bind(RateLimit.collection);

    const origVtAgg = VerificationToken.aggregate.bind(VerificationToken);
    const origOtpAgg = OtpVerification.aggregate.bind(OtpVerification);
    const origCtAgg = ConsumedToken.aggregate.bind(ConsumedToken);
    const origRlAgg = RateLimit.aggregate.bind(RateLimit);

    const origVtCreateIdx = VerificationToken.createIndexes.bind(VerificationToken);
    const origOtpCreateIdx = OtpVerification.createIndexes.bind(OtpVerification);
    const origCtCreateIdx = ConsumedToken.createIndexes.bind(ConsumedToken);
    const origRlCreateIdx = RateLimit.createIndexes.bind(RateLimit);

    const { TrackingAttempt } = await import('../models/TrackingAttempt');
    const origPriorSpies = [
      { target: Product as unknown as Record<string, unknown>, key: 'createIndexes', orig: Product.createIndexes },
      { target: Order as unknown as Record<string, unknown>, key: 'createIndexes', orig: Order.createIndexes },
      { target: User as unknown as Record<string, unknown>, key: 'find', orig: User.find },
      { target: Product as unknown as Record<string, unknown>, key: 'find', orig: Product.find },
      {
        target: TrackingAttempt as unknown as Record<string, unknown>,
        key: 'createIndexes',
        orig: TrackingAttempt.createIndexes,
      },
      {
        target: Order.collection as unknown as Record<string, unknown>,
        key: 'createIndex',
        orig: Order.collection.createIndex,
      },
    ];

    const origSuite8ReadyState = simulatedReadyState;
    const origSuite8Uri = process.env.MONGODB_URI;
    const origSuite8DbName = process.env.MONGODB_DB_NAME;
    const origConnNameDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'name');
    const origSuite8Connect = mongoose.connect;

    const resetSuite8FreshConnection = () => {
      simulatedReadyState = 0;
      const cache = (global as { mongooseConnectionCache?: { conn: unknown; promise: unknown } })
        .mongooseConnectionCache;
      if (cache) {
        cache.conn = null;
        cache.promise = null;
      }
    };

    try {
      (mongoose as unknown as { connect: unknown }).connect = async () => {
        simulatedReadyState = 1;
        return mongoose;
      };
      resetSuite8FreshConnection();
      process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017/oxshoes_suite8_test';
      process.env.MONGODB_DB_NAME = 'oxshoes_suite8_test';
      Object.defineProperty(mongoose.connection, 'name', {
        get: () => 'oxshoes_suite8_test',
        configurable: true,
      });
      let priorStepsCalled = 0;
      for (const spy of origPriorSpies) {
        spy.target[spy.key] = async () => {
          priorStepsCalled++;
          throw new Error(`Unexpected prior-step call: ${spy.key}`);
        };
      }

      let lockMutations = 0;
      let ledgerCreates: Array<Record<string, unknown>> = [];
      MigrationLockModel.findOneAndUpdate = (
        _q: unknown,
        update: { $set?: { ownerId?: string } }
      ) =>
        makeChainQuery({
          _id: 'migration_lock',
          isLocked: true,
          ownerId: update?.$set?.ownerId,
        });
      const wrapLockMutation = () => {
        const origFn = MigrationLockModel.findOneAndUpdate as (...args: unknown[]) => unknown;
        MigrationLockModel.findOneAndUpdate = (...args: unknown[]) => {
          lockMutations++;
          return origFn(...args);
        };
      };
      wrapLockMutation();
      MigrationLockModel.findOne = (q: { ownerId?: string }) =>
        makeChainQuery({ _id: 'migration_lock', isLocked: true, ownerId: q?.ownerId });
      MigrationLockModel.updateOne = async () => {
        lockMutations++;
        return { modifiedCount: 1 };
      };
      (MigrationRecord as unknown as Record<string, unknown>).find = () => makeChainQuery([]);
      (MigrationRecord as unknown as Record<string, unknown>).create = async (
        doc: Record<string, unknown>
      ) => {
        ledgerCreates.push(doc);
        return doc;
      };

      const callTrace: string[] = [];
      let inFlight = 0;
      let maxConcurrent = 0;
      const trackAsync = async <T>(label: string, fn: () => Promise<T>): Promise<T> => {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        callTrace.push(label);
        try {
          return await Promise.resolve().then(fn);
        } finally {
          inFlight--;
        }
      };

      let duplicateTarget: string | null = null;
      let conflictTarget: string | null = null;
      let createErrorTarget: { target: string; error: Record<string, unknown> } | null = null;

      const makeIndexesMock = (name: string) =>
        (async () =>
          trackAsync(`indexes:${name}`, async () => {
            if (conflictTarget === name) {
              return [{ name: 'key_1', key: { key: 1 }, unique: false }];
            }
            return [{ name: '_id_', key: { _id: 1 } }];
          })) as unknown as typeof VerificationToken.collection.indexes;
      const makeAggMock = (name: string) =>
        (async () =>
          trackAsync(`aggregate:${name}`, async () =>
            duplicateTarget === name ? [{ _id: 'dup-val', count: 2 }] : []
          )) as unknown as typeof VerificationToken.aggregate;
      const makeCreateIdxMock = (name: string) => async (): Promise<void> =>
        trackAsync(`createIndexes:${name}`, async () => {
          if (createErrorTarget && createErrorTarget.target === name) {
            throw createErrorTarget.error;
          }
        });

      VerificationToken.collection.indexes = makeIndexesMock('verificationtokens');
      OtpVerification.collection.indexes = makeIndexesMock('otpverifications');
      ConsumedToken.collection.indexes = makeIndexesMock('consumedtokens');
      RateLimit.collection.indexes = makeIndexesMock('ratelimits');

      VerificationToken.aggregate = makeAggMock('verificationtokens');
      OtpVerification.aggregate = makeAggMock('otpverifications');
      ConsumedToken.aggregate = makeAggMock('consumedtokens');
      RateLimit.aggregate = makeAggMock('ratelimits');

      VerificationToken.createIndexes = makeCreateIdxMock('verificationtokens');
      OtpVerification.createIndexes = makeCreateIdxMock('otpverifications');
      ConsumedToken.createIndexes = makeCreateIdxMock('consumedtokens');
      RateLimit.createIndexes = makeCreateIdxMock('ratelimits');

      // 3a. Dry-run skips 001-005, writes no lock or ledger, runs no createIndexes()
      resetSuite8FreshConnection();
      const dryRunReport = await runMigrations({
        onlyStep: step006Name,
        dryRun: true,
        expectedDb: 'oxshoes_suite8_test',
        expectedHost: 'offline-stub.invalid',
      });
      assert(
        dryRunReport.success &&
          dryRunReport.dryRun === true &&
          priorStepsCalled === 0 &&
          lockMutations === 0 &&
          ledgerCreates.length === 0 &&
          callTrace.filter((c) => c.startsWith('createIndexes:')).length === 0 &&
          JSON.stringify(callTrace) ===
            JSON.stringify([
              'indexes:verificationtokens',
              'aggregate:verificationtokens',
              'indexes:otpverifications',
              'aggregate:otpverifications',
              'indexes:consumedtokens',
              'aggregate:consumedtokens',
              'indexes:ratelimits',
              'aggregate:ratelimits',
            ]),
        'runMigrations(--step=006 --dry-run) skips 001-005, writes no lock/ledger, and performs sequential read-only checks'
      );

      // 3b. --step=006 runs sequentially without running 001-005 and records only 006
      callTrace.length = 0;
      lockMutations = 0;
      ledgerCreates = [];
      maxConcurrent = 0;
      resetSuite8FreshConnection();
      const applyReport = await runMigrations({
        onlyStep: step006Name,
        confirmProduction: true,
        expectedDb: 'oxshoes_suite8_test',
        expectedHost: 'offline-stub.invalid',
      });
      assert(
        applyReport.success &&
          priorStepsCalled === 0 &&
          maxConcurrent === 1 &&
          lockMutations >= 2 &&
          ledgerCreates.length === 1 &&
          ledgerCreates[0]?.name === step006Name &&
          JSON.stringify(callTrace) ===
            JSON.stringify([
              'indexes:verificationtokens',
              'aggregate:verificationtokens',
              'createIndexes:verificationtokens',
              'indexes:otpverifications',
              'aggregate:otpverifications',
              'createIndexes:otpverifications',
              'indexes:consumedtokens',
              'aggregate:consumedtokens',
              'createIndexes:consumedtokens',
              'indexes:ratelimits',
              'aggregate:ratelimits',
              'createIndexes:ratelimits',
            ]),
        'runMigrations(--step=006) runs sequentially across 4 collections, skips 001-005, and records only step 006'
      );

      // 3c. Duplicate pre-check aborts before createIndexes() without deleting documents
      callTrace.length = 0;
      ledgerCreates = [];
      duplicateTarget = 'consumedtokens';
      resetSuite8FreshConnection();
      const dupReport = await runMigrations({
        onlyStep: step006Name,
        confirmProduction: true,
        expectedDb: 'oxshoes_suite8_test',
        expectedHost: 'offline-stub.invalid',
      });
      duplicateTarget = null;
      assert(
        !dupReport.success &&
          (dupReport.errors?.[0] || '').includes('consumedtokens.jti') &&
          (dupReport.errors?.[0] || '').includes('no documents were deleted') &&
          !callTrace.includes('createIndexes:consumedtokens') &&
          !callTrace.includes('indexes:ratelimits') &&
          ledgerCreates.length === 0,
        'Step 006 aborts cleanly on duplicate unique field without calling createIndexes() or deleting documents'
      );

      // 3d. Conflict inspection catches IndexOptionsConflict before createIndexes()
      callTrace.length = 0;
      conflictTarget = 'ratelimits';
      resetSuite8FreshConnection();
      const conflictReport = await runMigrations({
        onlyStep: step006Name,
        confirmProduction: true,
        expectedDb: 'oxshoes_suite8_test',
        expectedHost: 'offline-stub.invalid',
      });
      conflictTarget = null;
      assert(
        !conflictReport.success &&
          (conflictReport.errors?.[0] || '').includes('IndexOptionsConflict') &&
          (conflictReport.errors?.[0] || '').includes('ratelimits') &&
          !callTrace.includes('createIndexes:ratelimits'),
        'Step 006 detects existing index option conflicts before createIndexes()'
      );

      // 3e. E11000 & Mongo IndexOptionsConflict from createIndexes() produce clear errors
      createErrorTarget = {
        target: 'otpverifications',
        error: { code: 11000, message: 'E11000 duplicate key error collection: otpverifications' },
      };
      resetSuite8FreshConnection();
      const e11000Report = await runMigrations({
        onlyStep: step006Name,
        confirmProduction: true,
        expectedDb: 'oxshoes_suite8_test',
        expectedHost: 'offline-stub.invalid',
      });
      createErrorTarget = {
        target: 'verificationtokens',
        error: {
          code: 85,
          codeName: 'IndexOptionsConflict',
          message: 'Index already exists with different options',
        },
      };
      resetSuite8FreshConnection();
      const mongoConflictReport = await runMigrations({
        onlyStep: step006Name,
        confirmProduction: true,
        expectedDb: 'oxshoes_suite8_test',
        expectedHost: 'offline-stub.invalid',
      });
      createErrorTarget = null;

      let unknownStepRejected = false;
      try {
        await runMigrations({ onlyStep: '006_unknown_step' });
      } catch {
        unknownStepRejected = true;
      }

      assert(
        !e11000Report.success &&
          (e11000Report.errors?.[0] || '').includes('E11000') &&
          (e11000Report.errors?.[0] || '').includes('otpverifications.phone') &&
          !mongoConflictReport.success &&
          (mongoConflictReport.errors?.[0] || '').includes('IndexOptionsConflict') &&
          (mongoConflictReport.errors?.[0] || '').includes('verificationtokens') &&
          unknownStepRejected,
        'Step 006 surfaces clear E11000 and IndexOptionsConflict messages and rejects unknown --step names'
      );
    } finally {
      for (const spy of origPriorSpies) {
        spy.target[spy.key] = spy.orig;
      }
      VerificationToken.collection.indexes = origVtIndexes;
      OtpVerification.collection.indexes = origOtpIndexes;
      ConsumedToken.collection.indexes = origCtIndexes;
      RateLimit.collection.indexes = origRlIndexes;
      VerificationToken.aggregate = origVtAgg;
      OtpVerification.aggregate = origOtpAgg;
      ConsumedToken.aggregate = origCtAgg;
      RateLimit.aggregate = origRlAgg;
      VerificationToken.createIndexes = origVtCreateIdx;
      OtpVerification.createIndexes = origOtpCreateIdx;
      ConsumedToken.createIndexes = origCtCreateIdx;
      RateLimit.createIndexes = origRlCreateIdx;
      (MigrationRecord as unknown as Record<string, unknown>).find = origMigFind;
      (MigrationRecord as unknown as Record<string, unknown>).create = origMigCreate;
      MigrationLockModel.findOneAndUpdate = origLockFindOneAndUpdate;
      MigrationLockModel.findOne = origLockFindOne;
      MigrationLockModel.updateOne = origLockUpdateOne;
      (mongoose as unknown as { connect: unknown }).connect = origSuite8Connect;
      resetSuite8FreshConnection();
      simulatedReadyState = origSuite8ReadyState;
      if (origSuite8Uri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = origSuite8Uri;
      if (origSuite8DbName === undefined) delete process.env.MONGODB_DB_NAME;
      else process.env.MONGODB_DB_NAME = origSuite8DbName;
      if (origConnNameDesc) Object.defineProperty(mongoose.connection, 'name', origConnNameDesc);
      else delete (mongoose.connection as unknown as Record<string, unknown>).name;
    }

    console.log('\n--- Suite 9: Product & Order Write Allowlists + Exact UI Payloads ---');
    const origProdCreate = Product.create;
    const origProdFindById = Product.findById;
    const origProdFindByIdAndUpdate = Product.findByIdAndUpdate;
    try {
      simulatedReadyState = 1;
      simulatedTopologyType = 'REPLICA_SET';
      process.env.MONGODB_URI = 'mongodb://offline-mock-matrix.local/ox_shoes';
      process.env.MONGODB_DB_NAME = 'ox_shoes';
      currentSession = { user: { id: IDS.admin, role: UserRole.ADMIN } };
      let capturedCreateArg: Record<string, unknown> | null = null;
      const sampleProdId = new Types.ObjectId().toString();
      (Product as unknown as Record<string, unknown>).create = async (doc: Record<string, unknown>) => {
        capturedCreateArg = doc;
        return { toObject: () => ({ _id: sampleProdId, ...doc }) };
      };
      (Product as unknown as Record<string, unknown>).findById = (id: string) =>
        makeChainQuery(
          id === sampleProdId
            ? {
                _id: sampleProdId,
                name: 'UI Test Shoe',
                variants: [{ _id: new Types.ObjectId().toString(), size: '41', color: 'Black', sku: 'OX-41-BLK', stock: 5 }],
              }
            : null
        );
      (Product as unknown as Record<string, unknown>).findByIdAndUpdate = (
        id: string,
        updateDoc: Record<string, unknown>
      ) =>
        makeChainQuery({
          _id: id,
          ...(updateDoc.$set as Record<string, unknown>),
        });

      // Exact AdminDashboardClient createProduct payload
      const dashCreateRes = await createProduct({
        name: 'Peshawar Heritage Chappal',
        nameUr: 'پشاور چپل',
        category: ProductCategory.MEN,
        subCategory: ProductSubCategory.PESHAWARI_CHAPPAL,
        brand: ProductBrand.LOCAL,
        price: 3950,
        originalPrice: 4950,
        stock: 25,
        weight: 850,
        sku: 'OX-KAP-009',
        images: ['https://images.unsplash.com/photo-1549298916-b41d501d3772'],
        description: 'Authentic handcrafted Pakistani leather footwear.',
        isFeatured: true,
        isActive: true,
        sizes: ['39', '40', '41'],
        colors: [{ name: 'Mustard Brown', hex: '#8B4513' }],
      });

      // Exact CreateProductModal payload (with UI-only `image` key)
      capturedCreateArg = null;
      const modalCreateRes = await createProduct({
        name: 'Modal Kaptaan Chappal',
        nameUr: 'کپتان چپل',
        category: ProductCategory.MEN,
        subCategory: ProductSubCategory.PESHAWARI_CHAPPAL,
        brand: ProductBrand.LOCAL,
        price: 3950,
        originalPrice: 4950,
        stock: 25,
        weight: 850,
        sku: 'OX-MOD-010',
        image: 'https://images.unsplash.com/photo-1549298916-b41d501d3772',
        images: ['https://images.unsplash.com/photo-1549298916-b41d501d3772'],
        description: 'Handcrafted leather footwear',
        shortDescription: 'Handcrafted leather footwear',
        isFeatured: true,
        isActive: true,
        sizes: ['39', '40'],
        colors: [{ name: 'Mustard Brown', hex: '#8B4513' }],
      } as never);
      const strippedUiImage = capturedCreateArg !== null && !('image' in capturedCreateArg);

      const unknownCreateKeyRes = await createProduct({
        name: 'Bad Key Shoe',
        price: 2000,
        rating: 5,
      } as never);
      const opCreateRes = await createProduct({
        name: { $ne: '' },
        price: 2000,
      } as never);

      assert(
        dashCreateRes.success &&
          modalCreateRes.success &&
          strippedUiImage &&
          !unknownCreateKeyRes.success &&
          !opCreateRes.success,
        'createProduct accepts exact AdminDashboardClient & CreateProductModal payloads (stripping image) and rejects unknown/operator keys'
      );

      // Exact EditProductModal / AdminDashboardClient updateProduct payloads
      const variantUpdateRes = await updateProduct(sampleProdId, {
        price: 4200,
        variants: [{ _id: new Types.ObjectId().toString(), size: '41', color: 'Black', sku: 'OX-41-BLK', stock: 7 }] as never,
        sizes: ['41'],
        colors: [{ name: 'Black', hex: '#333333' }],
        isFeatured: true,
        images: ['https://images.unsplash.com/photo-1549298916-b41d501d3772'],
      });
      (Product as unknown as Record<string, unknown>).findById = (id: string) =>
        makeChainQuery(id === sampleProdId ? { _id: sampleProdId, name: 'Simple Shoe', variants: [] } : null);
      const simpleUpdateRes = await updateProduct(sampleProdId, {
        price: 4100,
        stock: 15,
        isFeatured: false,
        images: ['https://images.unsplash.com/photo-1549298916-b41d501d3772'],
      });
      const unknownUpdateKeyRes = await updateProduct(sampleProdId, {
        price: 4100,
        isDeleted: true,
      } as never);
      const opUpdateRes = await updateProduct(sampleProdId, {
        price: { $set: 1 },
      } as never);

      assert(
        variantUpdateRes.success &&
          simpleUpdateRes.success &&
          !unknownUpdateKeyRes.success &&
          !opUpdateRes.success,
        'updateProduct accepts exact UI variant/simple payloads and rejects unknown/operator keys'
      );

      // Exact AdminDashboardClient / AdminOrderDetailClient updateOrderStatus payload + allowlist checks
      const uiOrderStatusRes = await updateOrderStatus(IDS.orderId, { status: OrderStatus.PROCESSING });
      const fullOrderStatusRes = await updateOrderStatus(IDS.orderId, {
        status: OrderStatus.SHIPPED,
        paymentStatus: PaymentStatus.PENDING,
        trackingNumber: 'TCS-12345678',
        courier: Courier.TCS,
      });
      const unknownOrderKeyRes = await updateOrderStatus(IDS.orderId, {
        status: OrderStatus.PROCESSING,
        totalAmount: 1,
      } as never);
      const badOrderEnumRes = await updateOrderStatus(IDS.orderId, {
        courier: 'UnapprovedCourier',
      } as never);
      const opOrderStatusRes = await updateOrderStatus(IDS.orderId, {
        status: { $ne: 'x' },
      } as never);

      assert(
        uiOrderStatusRes.success &&
          fullOrderStatusRes.success &&
          !unknownOrderKeyRes.success &&
          !badOrderEnumRes.success &&
          !opOrderStatusRes.success,
        'updateOrderStatus accepts exact UI/enum payloads and rejects unknown keys, invalid enums, and operator objects'
      );
    } finally {
      Product.create = origProdCreate;
      Product.findById = origProdFindById;
      Product.findByIdAndUpdate = origProdFindByIdAndUpdate;
    }

    console.log('\n--- Suite 10: Checkout & Signup Rate Limits + MockDb Order Identity ---');
    try {
      // 10a. Unauthenticated MockDb createOrder ignores spoofed payload.userId and stores null
      simulatedReadyState = 0;
      delete process.env.MONGODB_URI;
      delete process.env.MONGODB_DB_NAME;
      (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
      process.env.ALLOW_OFFLINE_MOCK_AUTH = 'true';
      currentSession = null;
      mockHeaders = new Headers({ 'x-forwarded-for': '203.0.113.51' });

      const sampleMockProd = MockDb.getProducts({ limit: 1 }).products[0];
      const spoofMockOrderRes = await createOrder({
        userId: IDS.customer,
        items: [
          {
            productId: sampleMockProd._id.toString(),
            variantId: sampleMockProd.variants?.[0]?._id?.toString(),
            variantSku: sampleMockProd.variants?.[0]?.sku,
            size: sampleMockProd.variants?.[0]?.size || '41',
            color: sampleMockProd.variants?.[0]?.color || 'Black',
            quantity: 1,
          },
        ],
        checkoutData: {
          shippingAddress: {
            fullName: 'Guest Spoof Check',
            phone: '+923009911001',
            address: 'Street 1, Lahore',
            street: 'Street 1',
            city: 'Lahore',
          },
          paymentMethod: 'COD' as never,
        },
      });
      assert(
        spoofMockOrderRes.success && spoofMockOrderRes.data.order.userId === null,
        'createOrder MockDb path ignores unauthenticated payload.userId and stores null'
      );

      // 10b. Phone rate limit blocks 6th order attempt within 15 minutes
      mockHeaders = new Headers({ 'x-forwarded-for': '203.0.113.52' });
      let phoneBlocked = false;
      for (let i = 1; i <= 6; i++) {
        const res = await createOrder({
          items: [],
          checkoutData: {
            shippingAddress: {
              fullName: 'Rate Test',
              phone: '+923009911002',
              address: 'Street 2, Lahore',
              street: 'Street 2',
              city: 'Lahore',
            },
            paymentMethod: 'COD' as never,
          },
        });
        if (i === 6 && !res.success && (res.error || '').toLowerCase().includes('too many')) {
          phoneBlocked = true;
        }
      }
      assert(phoneBlocked, 'createOrder enforces ORDER_RATE_LIMIT_PHONE_MAX = 5');

      // 10c. IP rate limit blocks 11th order attempt within 15 minutes (even with different phones)
      mockHeaders = new Headers({ 'x-forwarded-for': '203.0.113.53' });
      let orderIpBlocked = false;
      for (let i = 1; i <= 11; i++) {
        const res = await createOrder({
          items: [],
          checkoutData: {
            shippingAddress: {
              fullName: 'IP Rate Test',
              phone: `+923009911${String(100 + i)}`,
              address: 'Street 3, Lahore',
              street: 'Street 3',
              city: 'Lahore',
            },
            paymentMethod: 'COD' as never,
          },
        });
        if (i === 11 && !res.success && (res.error || '').toLowerCase().includes('too many')) {
          orderIpBlocked = true;
        }
      }
      assert(orderIpBlocked, 'createOrder enforces ORDER_RATE_LIMIT_IP_MAX = 10');

      // 10d. registerUser IP rate limit blocks 11th attempt within 1 hour
      mockHeaders = new Headers({ 'x-forwarded-for': '203.0.113.54' });
      let registerIpBlocked = false;
      for (let i = 1; i <= 11; i++) {
        const res = await registerUser({
          name: 'Test User',
          email: `ratelimit-${i}@oxshoes.pk`,
          phone: `+923009922${String(100 + i)}`,
          password: 'Password123',
        });
        if (i === 11 && !res.success && (res.error || '').toLowerCase().includes('too many')) {
          registerIpBlocked = true;
        }
      }
      assert(registerIpBlocked, 'registerUser enforces REGISTER_RATE_LIMIT_IP_MAX = 10');

      // 10e. Production fails closed when limiter store is unavailable
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
      process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017/test';
      simulatedReadyState = 1;
      simulateRateLimitUnavailable = true;
      const [prodOrderRlFail, prodRegRlFail] = await Promise.all([
        createOrder({
          items: [],
          checkoutData: {
            shippingAddress: {
              fullName: 'Prod RL',
              phone: '+923009911999',
              address: 'Street 4, Lahore',
              street: 'Street 4',
              city: 'Lahore',
            },
            paymentMethod: 'COD' as never,
          },
        }),
        registerUser({
          name: 'Prod RL',
          email: 'prod-rl@oxshoes.pk',
          phone: '+923009911999',
          password: 'Password123',
        }),
      ]);
      assert(
        !prodOrderRlFail.success &&
          (prodOrderRlFail.error || '').includes('unavailable') &&
          !prodRegRlFail.success &&
          (prodRegRlFail.error || '').includes('unavailable'),
        'createOrder & registerUser fail closed in production when rate-limit store is unavailable'
      );
    } finally {
      simulateRateLimitUnavailable = false;
      simulatedReadyState = 0;
      (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
      process.env.ALLOW_OFFLINE_MOCK_AUTH = 'true';
      mockHeaders = new Headers();
    }

    // -------------------------------------------------------------------------
    // SUITE 11: Fleet & Manage-Admins Internal Error Sanitization
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 11: Fleet & Manage-Admins Error Sanitization ---');
    const { assignOrderToRider } = await import('../app/admin/fleet/actions');
    const {
      getAdminsList,
      createAdmin,
      deleteAdmin,
    } = await import('../app/admin/manage-admins/actions');

    const prevOrderFindByIdForErr = (Order as unknown as Record<string, unknown>).findById;
    const prevUserFindForErr = (User as unknown as Record<string, unknown>).find;
    const prevUserFindOneForErr = (User as unknown as Record<string, unknown>).findOne;
    const prevUserFindByIdForErr = (User as unknown as Record<string, unknown>).findById;
    const prevDpFindOneForErr = (DeliveryPartner as unknown as Record<string, unknown>).findOne;

    try {
      simulatedReadyState = 1;
      process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017/test';
      currentSession = {
        user: {
          id: IDS.superAdmin,
          role: UserRole.SUPER_ADMIN,
          email: 'super@oxshoes.pk',
        },
      };

      (Order as unknown as Record<string, unknown>).findById = () => {
        throw new Error('MongoNetworkError: internal replica 10.9.8.7:27017 detail');
      };
      (DeliveryPartner as unknown as Record<string, unknown>).findOne = () => {
        throw new Error('MongoNetworkError: secret-dp-host 10.9.8.8 detail');
      };
      (User as unknown as Record<string, unknown>).find = () => {
        throw new Error('MongoNetworkError: secret-user-find 10.9.8.9 detail');
      };
      (User as unknown as Record<string, unknown>).findOne = () => {
        throw new Error('MongoNetworkError: secret-user-findone 10.9.8.10 detail');
      };
      (User as unknown as Record<string, unknown>).findById = (id: unknown, ...rest: unknown[]) => {
        if (String(id) === IDS.admin) {
          throw new Error('MongoNetworkError: secret-user-findbyid 10.9.8.11 detail');
        }
        return (prevUserFindByIdForErr as (i: unknown, ...r: unknown[]) => unknown).call(
          User,
          id,
          ...rest
        );
      };

      const [assignErrRes, createRiderErrRes, listErrRes, createAdminErrRes, deleteAdminErrRes] =
        await Promise.all([
          assignOrderToRider(IDS.customerOrderId, IDS.rider),
          createRiderBySuperAdmin({
            name: 'Error Test Rider',
            phone: '+923001119999',
            password: 'ValidPassword123',
            city: 'Peshawar',
          }),
          getAdminsList(),
          createAdmin({
            name: 'Test Admin',
            email: 'new-admin-err@oxshoes.pk',
            password: 'ValidPassword123',
            role: UserRole.ADMIN,
            department: null,
            permissions: ['orders:read'],
          }),
          deleteAdmin(IDS.admin),
        ]);

      assert(
        !assignErrRes.success &&
          assignErrRes.error === 'An unexpected error occurred. Please try again.' &&
          !createRiderErrRes.success &&
          createRiderErrRes.error === 'An unexpected error occurred. Please try again.' &&
          !listErrRes.success &&
          listErrRes.error === 'An unexpected error occurred. Please try again.' &&
          !createAdminErrRes.success &&
          createAdminErrRes.error === 'An unexpected error occurred. Please try again.' &&
          !deleteAdminErrRes.success &&
          deleteAdminErrRes.error === 'An unexpected error occurred. Please try again.',
        'Fleet and Manage-Admins server actions sanitize internal DB errors via handleActionError'
      );
    } finally {
      (Order as unknown as Record<string, unknown>).findById = prevOrderFindByIdForErr;
      (User as unknown as Record<string, unknown>).find = prevUserFindForErr;
      (User as unknown as Record<string, unknown>).findOne = prevUserFindOneForErr;
      (User as unknown as Record<string, unknown>).findById = prevUserFindByIdForErr;
      (DeliveryPartner as unknown as Record<string, unknown>).findOne = prevDpFindOneForErr;
      simulatedReadyState = 0;
      delete process.env.MONGODB_URI;
      currentSession = null;
    }

    // -------------------------------------------------------------------------
    // SUITE 12: Cryptographic ID Formats & Bounded Collision Retry
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 12: Crypto ID Formats & Collision Retry ---');
    const prevUserFindOneForCrypto = (User as unknown as Record<string, unknown>).findOne;
    const prevUserCreateForCrypto = (User as unknown as Record<string, unknown>).create;
    try {
      // 12a. MockDb createOrder generates OX-YYYY-XXXX and TCS-XXXXXXXX
      simulatedReadyState = 0;
      delete process.env.MONGODB_URI;
      (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
      process.env.ALLOW_OFFLINE_MOCK_AUTH = 'true';
      mockHeaders = new Headers({ 'x-forwarded-for': '203.0.113.71' });
      currentSession = null;
      const sampleProd = MockDb.getProducts({ limit: 1 }).products[0];
      const cryptoOrderRes = await createOrder({
        items: [
          {
            productId: sampleProd._id.toString(),
            variantId: sampleProd.variants?.[0]?._id?.toString(),
            variantSku: sampleProd.variants?.[0]?.sku,
            size: sampleProd.variants?.[0]?.size || '41',
            color: sampleProd.variants?.[0]?.color || 'Black',
            quantity: 1,
          },
        ],
        checkoutData: {
          shippingAddress: {
            fullName: 'Crypto ID Customer',
            phone: '+923009977001',
            address: 'Khar Bazar',
            city: 'Lahore',
          },
          paymentMethod: 'COD' as never,
        },
      });
      assert(
        cryptoOrderRes.success &&
          /^OX-\d{4}-\d{4}$/.test(cryptoOrderRes.data.order.orderNumber) &&
          /^TCS-\d{8}$/.test(cryptoOrderRes.data.order.trackingNumber || ''),
        'createOrder preserves OX-YYYY-XXXX and TCS-XXXXXXXX formats via crypto RNG'
      );

      // 12b. registerUser retries on referralCode E11000 collision and preserves USR-XXXX format
      simulatedReadyState = 1;
      process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017/test';
      mockHeaders = new Headers({ 'x-forwarded-for': '203.0.113.72' });
      const seenReferralCodes: string[] = [];
      let userCreateCalls = 0;
      (User as unknown as Record<string, unknown>).findOne = () => makeChainQuery(null);
      (User as unknown as Record<string, unknown>).create = async (doc: Record<string, unknown>) => {
        userCreateCalls++;
        seenReferralCodes.push(String(doc.referralCode || ''));
        if (userCreateCalls === 1) {
          throw Object.assign(new Error('E11000 duplicate key error index: referralCode_1'), {
            code: 11000,
            keyPattern: { referralCode: 1 },
          });
        }
        return {
          _id: new Types.ObjectId(),
          name: doc.name,
          email: doc.email,
          role: doc.role,
          referralCode: doc.referralCode,
        };
      };
      const regRetryRes = await registerUser({
        name: 'Crypto Ref User',
        email: 'crypto-ref@oxshoes.pk',
        phone: '+923009977002',
        password: 'Password123',
      });
      assert(
        regRetryRes.success &&
          userCreateCalls === 2 &&
          seenReferralCodes.length === 2 &&
          seenReferralCodes[0] !== seenReferralCodes[1] &&
          /^USR-[0-9A-Z]{4}$/.test(seenReferralCodes[1]),
        'registerUser uses USR-XXXX crypto code and retries on referralCode E11000 collision'
      );
    } finally {
      (User as unknown as Record<string, unknown>).findOne = prevUserFindOneForCrypto;
      (User as unknown as Record<string, unknown>).create = prevUserCreateForCrypto;
      simulatedReadyState = 0;
      delete process.env.MONGODB_URI;
      mockHeaders = new Headers();
    }

    // -------------------------------------------------------------------------
    // SUITE 13: Customer Signup & Reset-Password Minimum Length (8)
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 13: Customer Signup & Reset-Password Min Length 8 ---');
    const { signupSchema } = await import('../lib/validators');
    const { POST: resetPasswordPost } = await import('../app/api/auth/reset-password/route');
    const bcrypt = (await import('bcryptjs')).default;
    const prevUserFindOneForPwd = (User as unknown as Record<string, unknown>).findOne;
    const prevUserCreateForPwd = (User as unknown as Record<string, unknown>).create;
    const prevCustomerPassword = syntheticUsers.get(IDS.customer)!.password;
    try {
      const shortSignupParsed = signupSchema.safeParse({
        name: 'Short Pass',
        email: 'short@oxshoes.pk',
        phone: '+923001112233',
        password: '1234567',
      });
      const exactSignupParsed = signupSchema.safeParse({
        name: 'Exact Pass',
        email: 'exact@oxshoes.pk',
        phone: '+923001112233',
        password: '12345678',
      });

      mockHeaders = new Headers({ 'x-forwarded-for': '203.0.113.81' });
      simulatedReadyState = 1;
      process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017/test';
      (User as unknown as Record<string, unknown>).findOne = () => makeChainQuery(null);
      (User as unknown as Record<string, unknown>).create = async (doc: Record<string, unknown>) => ({
        _id: new Types.ObjectId(),
        name: doc.name,
        email: doc.email,
        role: doc.role,
      });

      const shortRegRes = await registerUser({
        name: 'Short Pass',
        email: 'short-reg@oxshoes.pk',
        phone: '+923001112234',
        password: '1234567',
      });
      const exactRegRes = await registerUser({
        name: 'Exact Pass',
        email: 'exact-reg@oxshoes.pk',
        phone: '+923001112235',
        password: '12345678',
      });

      const shortResetRes = await resetPasswordPost(
        new NextRequest('http://localhost:3000/api/auth/reset-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-real-ip': '203.0.113.82' },
          body: JSON.stringify({ token: 'a'.repeat(64), password: '1234567' }),
        })
      );
      const shortResetJson = (await shortResetRes.json()) as { success?: boolean; error?: string };

      // Legacy 6-char stored customer password must still pass credentials login
      (User as unknown as Record<string, unknown>).findOne = prevUserFindOneForPwd;
      const legacyCustomerHash = await bcrypt.hash('123456', 4);
      syntheticUsers.get(IDS.customer)!.password = legacyCustomerHash;
      const legacyCredLogin = await credentialsAuthorize(
        { email: 'customer@oxshoes.pk', password: '123456' },
        { headers: { 'x-forwarded-for': '203.0.113.83' } }
      );

      assert(
        !shortSignupParsed.success &&
          exactSignupParsed.success &&
          !shortRegRes.success &&
          exactRegRes.success &&
          shortResetRes.status === 400 &&
          (shortResetJson.error || '').includes('8') &&
          Boolean(legacyCredLogin && legacyCredLogin.id === IDS.customer),
        'signup & reset-password require min 8 characters while legacy stored <8 customer passwords still log in'
      );
    } finally {
      syntheticUsers.get(IDS.customer)!.password = prevCustomerPassword;
      (User as unknown as Record<string, unknown>).findOne = prevUserFindOneForPwd;
      (User as unknown as Record<string, unknown>).create = prevUserCreateForPwd;
      simulatedReadyState = 0;
      delete process.env.MONGODB_URI;
      mockHeaders = new Headers();
    }

    // Suite 14: DeliveryPartner Photo Validation & Soft-Delete Token Invalidation
    console.log('\n--- Suite 14: DeliveryPartner Photo Validation & Soft-Delete Token Invalidation ---');
    process.env.NEXTAUTH_SECRET = savedNextAuthSecret || 'rbac-matrix-rider-cookie-test-secret';
    currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
    try {
      // 1. Photo validation on createDeliveryPartner
      const badPhotoCreate = await createDeliveryPartner({
        name: 'Bad Photo Rider',
        phone: '03009999001',
        password: 'ValidPassword1',
        cnic: '17301-0000000-8',
        bikeNumber: 'KPK-9998',
        area: 'University Town',
        city: 'Peshawar',
        photo: 'javascript:alert(1)',
      });
      const httpPhotoCreate = await createDeliveryPartner({
        name: 'Insecure Photo Rider',
        phone: '03009999002',
        password: 'ValidPassword1',
        cnic: '17301-0000000-8',
        bikeNumber: 'KPK-9998',
        area: 'University Town',
        city: 'Peshawar',
        photo: 'http://insecure.example.com/photo.jpg',
      });
      const validPhotoCreate = await createDeliveryPartner({
        name: 'Valid Photo Rider',
        phone: '03009999003',
        password: 'ValidPassword1',
        cnic: '17301-0000000-8',
        bikeNumber: 'KPK-9998',
        area: 'University Town',
        city: 'Peshawar',
        photo: 'https://images.example.com/rider.jpg',
      });

      // 2. Photo validation on updateDeliveryPartner
      const testRiderId = validPhotoCreate.success ? (validPhotoCreate.data?._id?.toString() || '') : '';
      const badPhotoUpdate = await updateDeliveryPartner({
        id: testRiderId,
        photo: 'javascript:void(0)',
      });
      const validPhotoUpdate = await updateDeliveryPartner({
        id: testRiderId,
        photo: 'https://images.example.com/rider-updated.jpg',
      });

      // 3. deleteDeliveryPartner soft-delete & tokenVersion bump invalidating active rider session
      const riderToken = signRiderPayload({
        partnerId: testRiderId,
        phone: '03009999003',
        role: 'rider',
        tokenVersion: 0,
        iat: Date.now(),
        exp: Date.now() + 86400000,
      });
      mockCookies[RIDER_COOKIE_NAME] = riderToken;
      currentSession = null;
      const preDeleteProfile = await getCurrentRiderProfile();

      // SuperAdmin deactivates/deletes delivery partner
      currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
      const deleteRes = await deleteDeliveryPartner(testRiderId);
      currentSession = null;

      // Old session token should now be rejected
      const postDeleteProfile = await getCurrentRiderProfile();

      // 4. In simulated Mongoose mode: verify findByIdAndUpdate receives $inc: { tokenVersion: 1 }
      let updateArgs: Record<string, unknown> | null = null;
      (DeliveryPartner as unknown as Record<string, unknown>).findByIdAndUpdate = async (_id: unknown, update: unknown) => {
        updateArgs = update as Record<string, unknown>;
        return { _id };
      };
      simulatedReadyState = 1;
      process.env.MONGODB_URI = 'mongodb://localhost:27017/test';
      currentSession = { user: { id: IDS.superAdmin, role: UserRole.SUPER_ADMIN } };
      const mongoDeleteRes = await deleteDeliveryPartner(IDS.partnerId);

      assert(
        !badPhotoCreate.success &&
          !httpPhotoCreate.success &&
          validPhotoCreate.success &&
          validPhotoCreate.data?.photo === 'https://images.example.com/rider.jpg' &&
          !badPhotoUpdate.success &&
          validPhotoUpdate.success &&
          validPhotoUpdate.data?.photo === 'https://images.example.com/rider-updated.jpg' &&
          preDeleteProfile.success &&
          deleteRes.success &&
          !postDeleteProfile.success &&
          mongoDeleteRes.success &&
          (updateArgs as unknown as { $inc?: { tokenVersion?: number } })?.$inc?.tokenVersion === 1,
        'createDeliveryPartner & updateDeliveryPartner enforce HTTPS photo validation; deleteDeliveryPartner invalidates active rider session'
      );
    } finally {
      (DeliveryPartner as unknown as Record<string, unknown>).findByIdAndUpdate = origPartnerUpdate;
      simulatedReadyState = 0;
      delete process.env.MONGODB_URI;
      currentSession = null;
      mockCookies = {};
      if (savedNextAuthSecret !== undefined) {
        process.env.NEXTAUTH_SECRET = savedNextAuthSecret;
      } else {
        delete process.env.NEXTAUTH_SECRET;
      }
    }

    // -------------------------------------------------------------------------
    // SUITE 15: Admin Account Integrity (Role Allowlist, Soft Delete & Durable AuditLog)
    // -------------------------------------------------------------------------
    console.log('\n--- Suite 15: Admin Account Integrity ---');
    const { CreateAdminSchema } = await import('../lib/validators/manage-admins');
    const prevUserCreate15 = (User as unknown as Record<string, unknown>).create;
    const prevUserFindOne15 = (User as unknown as Record<string, unknown>).findOne;
    const prevUserFindById15 = (User as unknown as Record<string, unknown>).findById;
    const prevUserFindOneAndUpdate15 = (User as unknown as Record<string, unknown>).findOneAndUpdate;
    const prevUserFindByIdAndDelete15 = (User as unknown as Record<string, unknown>).findByIdAndDelete;
    const prevAuditCreate15 = (AuditLog as unknown as Record<string, unknown>).create;
    const prevTopo15 = simulatedTopologyType;

    try {
      simulatedReadyState = 1;
      simulatedTopologyType = 'REPLICA_SET';
      process.env.MONGODB_URI = 'mongodb://offline-stub.invalid:27017/test';
      currentSession = {
        user: {
          id: IDS.superAdmin,
          role: UserRole.SUPER_ADMIN,
          email: 'super@oxshoes.pk',
        },
      };

      const capturedCreatedUsers: Array<Record<string, unknown>> = [];
      const capturedAudits: Array<Record<string, unknown>> = [];
      let hardDeleteCalls = 0;
      let lastSoftDeleteFilter: Record<string, unknown> | null = null;
      let lastSoftDeleteUpdate: Record<string, unknown> | null = null;
      let simulateRoleEscalationBeforeUpdate = false;
      let filterBlockedEscalatedTarget = false;
      let suite15FailAudit = false;
      let suite15AuditAttempts = 0;

      const s15AdminId = new Types.ObjectId().toHexString();
      const s15ManagerId = new Types.ObjectId().toHexString();
      const s15CustomerId = new Types.ObjectId().toHexString();
      const s15RiderId = new Types.ObjectId().toHexString();

      const seedS15Target = (id: string, role: UserRole, email: string, dept: Department | null = null) => {
        syntheticUsers.set(id, {
          _id: id,
          name: `Target ${role}`,
          email,
          role,
          department: dept,
          permissions: role === UserRole.MANAGER ? ['orders:read'] : ['orders:read', 'products:read'],
          walletBalance: 0,
          isActive: true,
          isDeleted: false,
          tokenVersion: 2,
          addresses: [],
        });
      };
      seedS15Target(s15AdminId, UserRole.ADMIN, 's15-admin@oxshoes.pk', null);
      seedS15Target(s15ManagerId, UserRole.MANAGER, 's15-manager@oxshoes.pk', Department.ORDERS);
      seedS15Target(s15CustomerId, UserRole.CUSTOMER, 's15-customer@oxshoes.pk', null);
      seedS15Target(s15RiderId, UserRole.RIDER, 's15-rider@oxshoes.pk', null);

      (User as unknown as Record<string, unknown>).findByIdAndDelete = async () => {
        hardDeleteCalls++;
        throw new Error('User.findByIdAndDelete MUST NEVER be called by deleteAdmin');
      };

      (User as unknown as Record<string, unknown>).findOne = (filter: Record<string, unknown>) => {
        const email = String(filter?.email || '');
        const existing = Array.from(syntheticUsers.values()).find(
          (u) => u.email === email && !u.isDeleted
        );
        return makeChainQuery(existing || null);
      };

      (User as unknown as Record<string, unknown>).findById = (id: unknown) => {
        const found = syntheticUsers.get(String(id)) || null;
        return makeChainQuery(found && !found.isDeleted ? found : null);
      };

      (User as unknown as Record<string, unknown>).create = async (
        docs: Record<string, unknown> | Array<Record<string, unknown>>,
        opts?: { session?: unknown }
      ) => {
        assert(Boolean(opts?.session), 'User.create in createAdmin must run inside a DB session');
        const list = Array.isArray(docs) ? docs : [docs];
        const created = list.map((d) => {
          const id = new Types.ObjectId().toHexString();
          const rec = {
            _id: id,
            name: String(d.name || ''),
            email: String(d.email || ''),
            role: d.role as UserRole,
            department: (d.department as Department | null) ?? null,
            permissions: Array.isArray(d.permissions) ? (d.permissions as string[]) : [],
            walletBalance: 0,
            isActive: d.isActive !== false,
            isDeleted: Boolean(d.isDeleted),
            tokenVersion: typeof d.tokenVersion === 'number' ? d.tokenVersion : 0,
            addresses: [],
          };
          syntheticUsers.set(id, rec);
          capturedCreatedUsers.push(rec);
          return rec;
        });
        return Array.isArray(docs) ? created : created[0];
      };

      (User as unknown as Record<string, unknown>).findOneAndUpdate = (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        opts?: { returnDocument?: string; session?: unknown }
      ) => {
        assert(Boolean(opts?.session), 'User.findOneAndUpdate in deleteAdmin must run inside a DB session');
        lastSoftDeleteFilter = filter;
        lastSoftDeleteUpdate = update;

        const andClause = Array.isArray(filter.$and)
          ? (filter.$and as Array<Record<string, unknown>>)
          : [];
        const targetIdClause = andClause.find(
          (c) =>
            c._id !== undefined &&
            (typeof c._id !== 'object' || c._id instanceof Types.ObjectId)
        );
        const neActorClause = andClause.find(
          (c) =>
            c._id !== null &&
            typeof c._id === 'object' &&
            !(c._id instanceof Types.ObjectId) &&
            '$ne' in (c._id as Record<string, unknown>)
        );
        const targetId = targetIdClause ? String(targetIdClause._id) : '';
        const excludedActorId = neActorClause
          ? String((neActorClause._id as Record<string, unknown>).$ne)
          : '';
        const allowedRoles =
          filter.role && typeof filter.role === 'object' && Array.isArray((filter.role as Record<string, unknown>).$in)
            ? ((filter.role as Record<string, unknown>).$in as string[])
            : [];

        const rec = syntheticUsers.get(targetId);
        if (!rec) return makeChainQuery(null);

        if (simulateRoleEscalationBeforeUpdate) {
          rec.role = UserRole.SUPER_ADMIN;
        }

        if (
          targetId === excludedActorId ||
          !allowedRoles.includes(rec.role) ||
          rec.isDeleted
        ) {
          if (simulateRoleEscalationBeforeUpdate && rec.role === UserRole.SUPER_ADMIN) {
            filterBlockedEscalatedTarget = true;
          }
          return makeChainQuery(null);
        }

        const beforeCopy = { ...rec };
        const setFields = (update.$set || {}) as Record<string, unknown>;
        const incFields = (update.$inc || {}) as Record<string, unknown>;
        if ('isDeleted' in setFields) rec.isDeleted = Boolean(setFields.isDeleted);
        if ('isActive' in setFields) rec.isActive = Boolean(setFields.isActive);
        if ('deletedAt' in setFields) {
          (rec as unknown as { deletedAt?: unknown }).deletedAt = setFields.deletedAt;
        }
        if (typeof incFields.tokenVersion === 'number') {
          rec.tokenVersion = (typeof rec.tokenVersion === 'number' ? rec.tokenVersion : 0) + incFields.tokenVersion;
        }
        return makeChainQuery(opts?.returnDocument === 'before' ? beforeCopy : rec);
      };

      (AuditLog as unknown as Record<string, unknown>).create = async (
        docs: Record<string, unknown> | Array<Record<string, unknown>>,
        opts?: { session?: unknown }
      ) => {
        suite15AuditAttempts++;
        assert(Boolean(opts?.session), 'AuditLog.create must run inside the same DB session');
        if (suite15FailAudit) {
          throw new Error('Simulated Suite 15 AuditLog write failure');
        }
        const list = Array.isArray(docs) ? docs : [docs];
        for (const d of list) {
          capturedAudits.push(d);
        }
        return list.map((d) => ({ _id: new Types.ObjectId(), ...d }));
      };

      // 15.1: Zod & createAdmin allow ADMIN and MANAGER; reject CUSTOMER, RIDER, SUPER_ADMIN
      const badCustSchema = CreateAdminSchema.safeParse({
        name: 'Bad Cust',
        email: 'badcust@oxshoes.pk',
        password: 'ValidPassword123',
        role: UserRole.CUSTOMER,
        department: null,
        permissions: [],
      });
      const badRiderSchema = CreateAdminSchema.safeParse({
        name: 'Bad Rider',
        email: 'badrider@oxshoes.pk',
        password: 'ValidPassword123',
        role: UserRole.RIDER,
        department: null,
        permissions: [],
      });
      const badSuperSchema = CreateAdminSchema.safeParse({
        name: 'Bad Super',
        email: 'badsuper@oxshoes.pk',
        password: 'ValidPassword123',
        role: UserRole.SUPER_ADMIN,
        department: null,
        permissions: [],
      });

      const createCustRes = await createAdmin({
        name: 'Bad Cust',
        email: 'badcust@oxshoes.pk',
        password: 'ValidPassword123',
        role: UserRole.CUSTOMER as unknown as UserRole.ADMIN,
        department: null,
        permissions: [],
      });
      const createRiderRes = await createAdmin({
        name: 'Bad Rider',
        email: 'badrider@oxshoes.pk',
        password: 'ValidPassword123',
        role: UserRole.RIDER as unknown as UserRole.ADMIN,
        department: null,
        permissions: [],
      });
      const createSuperRes = await createAdmin({
        name: 'Bad Super',
        email: 'badsuper@oxshoes.pk',
        password: 'ValidPassword123',
        role: UserRole.SUPER_ADMIN as unknown as UserRole.ADMIN,
        department: null,
        permissions: [],
      });

      assert(
        !badCustSchema.success &&
          !badRiderSchema.success &&
          !badSuperSchema.success &&
          !createCustRes.success &&
          !createRiderRes.success &&
          !createSuperRes.success &&
          capturedCreatedUsers.length === 0 &&
          capturedAudits.length === 0,
        'CreateAdminSchema and createAdmin reject CUSTOMER, RIDER, and SUPER_ADMIN roles'
      );

      // 15.2: ADMIN and MANAGER creation succeed with durable AuditLog (no password stored)
      const createAdminOk = await createAdmin({
        name: 'New Ops Admin',
        email: 'new-ops-admin@oxshoes.pk',
        password: 'ValidPassword123',
        role: UserRole.ADMIN,
        department: null,
        permissions: ['orders:read'],
      });
      const adminAudit = capturedAudits[capturedAudits.length - 1];
      const adminAuditAfter = ((adminAudit?.changes as Record<string, unknown>)?.after || {}) as Record<string, unknown>;

      const createMgrOk = await createAdmin({
        name: 'New Orders Mgr',
        email: 'new-orders-mgr@oxshoes.pk',
        password: 'ValidPassword123',
        role: UserRole.MANAGER,
        department: Department.ORDERS,
        permissions: ['orders:read', 'orders:update_status'],
      });
      const mgrAudit = capturedAudits[capturedAudits.length - 1];
      const mgrAuditAfter = ((mgrAudit?.changes as Record<string, unknown>)?.after || {}) as Record<string, unknown>;

      assert(
        createAdminOk.success &&
          adminAudit?.action === 'CREATE_ADMIN' &&
          adminAudit?.entity === 'User' &&
          String(adminAudit?.adminId) === IDS.superAdmin &&
          adminAuditAfter.role === UserRole.ADMIN &&
          adminAuditAfter.email === 'new-ops-admin@oxshoes.pk' &&
          !('password' in adminAuditAfter) &&
          createMgrOk.success &&
          mgrAudit?.action === 'CREATE_ADMIN' &&
          mgrAuditAfter.role === UserRole.MANAGER &&
          mgrAuditAfter.department === Department.ORDERS &&
          !('password' in mgrAuditAfter),
        'createAdmin allows ADMIN and MANAGER and writes durable AuditLog records without password'
      );

      // 15.3: AuditLog failure aborts createAdmin transaction (no orphaned admin)
      suite15FailAudit = true;
      const auditsBeforeFailCreate = capturedAudits.length;
      const createAuditFailRes = await createAdmin({
        name: 'Rollback Admin',
        email: 'rollback-admin@oxshoes.pk',
        password: 'ValidPassword123',
        role: UserRole.ADMIN,
        department: null,
        permissions: ['orders:read'],
      });
      suite15FailAudit = false;
      const rollbackAdminPersisted = Array.from(syntheticUsers.values()).some(
        (u) => u.email === 'rollback-admin@oxshoes.pk'
      );
      assert(
        !createAuditFailRes.success &&
          !rollbackAdminPersisted &&
          capturedAudits.length === auditsBeforeFailCreate,
        'createAdmin aborts transaction when AuditLog creation fails without leaving admin persisted'
      );

      // 15.4: deleteAdmin blocks self-delete, SUPER_ADMIN, CUSTOMER, and RIDER
      const selfDelRes = await deleteAdmin(IDS.superAdmin);
      const superDelRes = await deleteAdmin(IDS.secondSuperAdmin);
      const custDelRes = await deleteAdmin(s15CustomerId);
      const riderDelRes = await deleteAdmin(s15RiderId);
      assert(
        !selfDelRes.success &&
          !superDelRes.success &&
          !custDelRes.success &&
          !riderDelRes.success &&
          !syntheticUsers.get(IDS.superAdmin)?.isDeleted &&
          !syntheticUsers.get(IDS.secondSuperAdmin)?.isDeleted &&
          !syntheticUsers.get(s15CustomerId)?.isDeleted &&
          !syntheticUsers.get(s15RiderId)?.isDeleted &&
          hardDeleteCalls === 0,
        'deleteAdmin blocks self-deletion, SUPER_ADMIN, CUSTOMER, and RIDER targets'
      );

      // 15.5: deleteAdmin soft-deletes ADMIN & MANAGER atomically with tokenVersion++ and AuditLog
      const auditsBeforeDel = capturedAudits.length;
      const delAdminRes = await deleteAdmin(s15AdminId);
      const delAdminRec = syntheticUsers.get(s15AdminId) as Record<string, unknown> | undefined;
      const delAdminAudit = capturedAudits[capturedAudits.length - 1];
      const delAdminBefore = ((delAdminAudit?.changes as Record<string, unknown>)?.before || {}) as Record<string, unknown>;
      const delAdminAfter = ((delAdminAudit?.changes as Record<string, unknown>)?.after || {}) as Record<string, unknown>;
      const capturedFilter = lastSoftDeleteFilter as Record<string, unknown> | null;
      const capturedUpdate = lastSoftDeleteUpdate as Record<string, unknown> | null;
      const delSet = (capturedUpdate?.$set || {}) as Record<string, unknown>;
      const delInc = (capturedUpdate?.$inc || {}) as Record<string, unknown>;

      const delMgrRes = await deleteAdmin(s15ManagerId);
      const delMgrRec = syntheticUsers.get(s15ManagerId) as Record<string, unknown> | undefined;

      assert(
        delAdminRes.success &&
          delMgrRes.success &&
          hardDeleteCalls === 0 &&
          delAdminRec?.isDeleted === true &&
          delAdminRec?.isActive === false &&
          delAdminRec?.deletedAt instanceof Date &&
          delAdminRec?.tokenVersion === 3 &&
          delMgrRec?.isDeleted === true &&
          delMgrRec?.isActive === false &&
          delMgrRec?.tokenVersion === 3 &&
          delSet.isDeleted === true &&
          delSet.isActive === false &&
          delSet.deletedAt instanceof Date &&
          delInc.tokenVersion === 1 &&
          Array.isArray(capturedFilter?.$and) &&
          capturedAudits.length === auditsBeforeDel + 2 &&
          delAdminAudit?.action === 'DELETE_ADMIN' &&
          delAdminAudit?.entity === 'User' &&
          String(delAdminAudit?.adminId) === IDS.superAdmin &&
          delAdminBefore.email === 's15-admin@oxshoes.pk' &&
          delAdminBefore.role === UserRole.ADMIN &&
          delAdminBefore.tokenVersion === 2 &&
          delAdminAfter.isDeleted === true &&
          delAdminAfter.isActive === false &&
          delAdminAfter.tokenVersion === 3,
        'deleteAdmin performs atomic soft deletion with tokenVersion increment and durable AuditLog without findByIdAndDelete'
      );

      // 15.6: AuditLog failure aborts deleteAdmin transaction (target remains active)
      const s15AuditFailId = new Types.ObjectId().toHexString();
      seedS15Target(s15AuditFailId, UserRole.ADMIN, 's15-audit-fail@oxshoes.pk', null);
      suite15FailAudit = true;
      const auditsBeforeFailDel = capturedAudits.length;
      const attemptsBeforeFailDel = suite15AuditAttempts;
      const delAuditFailRes = await deleteAdmin(s15AuditFailId);
      suite15FailAudit = false;
      const afterFailDelRec = syntheticUsers.get(s15AuditFailId);
      assert(
        !delAuditFailRes.success &&
          suite15AuditAttempts === attemptsBeforeFailDel + 1 &&
          afterFailDelRec?.isDeleted === false &&
          afterFailDelRec?.isActive === true &&
          afterFailDelRec?.tokenVersion === 2 &&
          capturedAudits.length === auditsBeforeFailDel,
        'deleteAdmin aborts transaction when AuditLog creation fails leaving target admin active'
      );

      // 15.7: Atomic filter blocks deletion if target role changes to SUPER_ADMIN mid-operation
      const s15RaceId = new Types.ObjectId().toHexString();
      seedS15Target(s15RaceId, UserRole.ADMIN, 's15-race@oxshoes.pk', null);
      simulateRoleEscalationBeforeUpdate = true;
      filterBlockedEscalatedTarget = false;
      const auditsBeforeRace = capturedAudits.length;
      const raceDelRes = await deleteAdmin(s15RaceId);
      simulateRoleEscalationBeforeUpdate = false;
      const afterRaceRec = syntheticUsers.get(s15RaceId);
      assert(
        !raceDelRes.success &&
          filterBlockedEscalatedTarget &&
          afterRaceRec?.isDeleted === false &&
          afterRaceRec?.isActive === true &&
          afterRaceRec?.tokenVersion === 2 &&
          capturedAudits.length === auditsBeforeRace,
        'Atomic deleteAdmin filter prevents deletion when target role escalates to SUPER_ADMIN concurrently'
      );

      // 15.8: Fails safely without standalone non-atomic writes when transactions unavailable
      const s15StandaloneId = new Types.ObjectId().toHexString();
      seedS15Target(s15StandaloneId, UserRole.ADMIN, 's15-standalone@oxshoes.pk', null);
      simulatedTopologyType = 'STANDALONE';
      const auditsBeforeStandalone = capturedAudits.length;
      const standaloneCreateRes = await createAdmin({
        name: 'Standalone Admin',
        email: 'standalone-admin@oxshoes.pk',
        password: 'ValidPassword123',
        role: UserRole.ADMIN,
        department: null,
        permissions: ['orders:read'],
      });
      const standaloneDelRes = await deleteAdmin(s15StandaloneId);
      simulatedTopologyType = 'REPLICA_SET';
      assert(
        !standaloneCreateRes.success &&
          /transaction support is required/i.test(standaloneCreateRes.error || '') &&
          !standaloneDelRes.success &&
          /transaction support is required/i.test(standaloneDelRes.error || '') &&
          !syntheticUsers.get(s15StandaloneId)?.isDeleted &&
          capturedAudits.length === auditsBeforeStandalone,
        'createAdmin and deleteAdmin fail safely when MongoDB transaction support is unavailable'
      );

      // 15.9: Static check — no findByIdAndDelete, no console AUDIT, no wallet.service import
      const manageAdminsSrc = fs.readFileSync(
        path.join(process.cwd(), 'app/admin/manage-admins/actions.ts'),
        'utf8'
      );
      assert(
        !manageAdminsSrc.includes('findByIdAndDelete') &&
          !manageAdminsSrc.includes("console.log('AUDIT:") &&
          !manageAdminsSrc.includes('wallet.service'),
        'manage-admins actions contain no findByIdAndDelete, no console-only AUDIT logs, and no wallet.service import'
      );
    } finally {
      simulatedTopologyType = prevTopo15;
      (User as unknown as Record<string, unknown>).create = prevUserCreate15;
      (User as unknown as Record<string, unknown>).findOne = prevUserFindOne15;
      (User as unknown as Record<string, unknown>).findById = prevUserFindById15;
      (User as unknown as Record<string, unknown>).findOneAndUpdate = prevUserFindOneAndUpdate15;
      (User as unknown as Record<string, unknown>).findByIdAndDelete = prevUserFindByIdAndDelete15;
      (AuditLog as unknown as Record<string, unknown>).create = prevAuditCreate15;
      simulatedReadyState = 0;
      delete process.env.MONGODB_URI;
      currentSession = null;
    }
  } finally {
    (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
    delete process.env.MONGODB_URI;
    delete process.env.MONGODB_DB_NAME;
    currentSession = null;
    mockCookies = {};
    mockHeaders = new Headers();
    if (savedNextAuthSecret !== undefined) {
      process.env.NEXTAUTH_SECRET = savedNextAuthSecret;
    } else {
      delete process.env.NEXTAUTH_SECRET;
    }
    if (origReadyDesc) Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
    if (origDbDesc) Object.defineProperty(mongoose.connection, 'db', origDbDesc);
    mongoose.startSession = origStartSession;
    (User as unknown as Record<string, unknown>).findById = origUserFindById;
    (User as unknown as Record<string, unknown>).findOne = origUserFindOne;
    (User as unknown as Record<string, unknown>).find = origUserFind;
    (User as unknown as Record<string, unknown>).countDocuments = origUserCount;
    (User as unknown as Record<string, unknown>).findByIdAndUpdate = origUserUpdate;
    (User as unknown as Record<string, unknown>).findOneAndUpdate = origUserFindOneAndUpdate;
    (AuditLog as unknown as Record<string, unknown>).create = origAuditCreate;
    (WalletTransaction as unknown as Record<string, unknown>).findOne = origTxFindOne;
    (WalletTransaction as unknown as Record<string, unknown>).find = origTxFind;
    (WalletTransaction as unknown as Record<string, unknown>).findOneAndUpdate = origTxFindOneAndUpdate;
    (WalletTransaction as unknown as Record<string, unknown>).create = origTxCreate;
    (Order as unknown as Record<string, unknown>).findById = origOrderFindById;
    (Order as unknown as Record<string, unknown>).findOne = origOrderFindOne;
    (Order as unknown as Record<string, unknown>).find = origOrderFind;
    (Order as unknown as Record<string, unknown>).countDocuments = origOrderCount;
    (Order as unknown as Record<string, unknown>).findByIdAndUpdate = origOrderUpdate;
    (Order as unknown as Record<string, unknown>).findOneAndUpdate = origOrderFindOneAndUpdate;
    (Coupon as unknown as Record<string, unknown>).find = origCouponFind;
    (Coupon as unknown as Record<string, unknown>).findById = origCouponFindById;
    (Coupon as unknown as Record<string, unknown>).create = origCouponCreate;
    (Coupon as unknown as Record<string, unknown>).findByIdAndDelete = origCouponDelete;
    (Banner as unknown as Record<string, unknown>).find = origBannerFind;
    (Referral as unknown as Record<string, unknown>).find = origReferralFind;
    (Referral as unknown as Record<string, unknown>).findOne = origReferralFindOne;
    (Referral as unknown as Record<string, unknown>).findOneAndUpdate = origReferralFindOneAndUpdate;
    (Referral as unknown as Record<string, unknown>).create = origReferralCreate;
    (Notification as unknown as Record<string, unknown>).create = origNotifCreate;
    (Notification as unknown as Record<string, unknown>).insertMany = origNotifInsertMany;
    (DeliveryPartner as unknown as Record<string, unknown>).findById = origPartnerFindById;
    (DeliveryPartner as unknown as Record<string, unknown>).findOne = origPartnerFindOne;
    (DeliveryPartner as unknown as Record<string, unknown>).create = origPartnerCreate;
    (DeliveryPartner as unknown as Record<string, unknown>).findByIdAndUpdate = origPartnerUpdate;
    (DeliveryAssignment as unknown as Record<string, unknown>).find = origAssignFind;
    (DeliveryAssignment as unknown as Record<string, unknown>).findById = origAssignFindById;
    (DeliveryAssignment as unknown as Record<string, unknown>).findOneAndUpdate = origAssignFindOneAndUpdate;
    (DeliveryLog as unknown as Record<string, unknown>).create = origLogCreate;
    (RiderLedgerEntry as unknown as Record<string, unknown>).findOne = origLedgerFindOne;
    (RiderLedgerEntry as unknown as Record<string, unknown>).create = origLedgerCreate;
    (Product as unknown as Record<string, unknown>).countDocuments = origProdCount;
    (Category as unknown as Record<string, unknown>).countDocuments = origCatCount;
    (ReturnRequest as unknown as Record<string, unknown>).findOne = origReturnFindOne;
    (ReturnRequest as unknown as Record<string, unknown>).create = origReturnCreate;
    (RateLimit as unknown as Record<string, unknown>).findOneAndUpdate = origRateLimitFindOneAndUpdate;
    moduleRuntime._load = originalLoad;
  }

  console.log('\n======================================================================');
  console.log(`RBAC MATRIX RESULTS: TOTAL=${totalTests} | PASSED=${passedTests} | FAILED=${failedTests}`);
  console.log('======================================================================\n');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runMatrix().catch((err) => {
  console.error('Fatal matrix test failure:', err);
  process.exit(1);
});
