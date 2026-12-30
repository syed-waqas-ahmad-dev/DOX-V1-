/**
 * @file scripts/rbac-security-fixes-test.ts
 * @description Focused offline verification suite for the two approved RBAC security fixes:
 *  1. Rider Password Security (actions/delivery.actions.ts & app/api/admin/delivery-partners/route.ts)
 *  2. Payment Refund Authorization (actions/order.actions.ts updateOrderStatus)
 *
 * Runs strictly offline against MockDb and stubbed Mongoose calls.
 * Never reads or uses MONGODB_URI, never connects to MongoDB Atlas, and never mutates production data.
 */

import { NextRequest } from 'next/server';

type MockSessionUser = {
  id: string;
  name?: string;
  email?: string;
  role?: string;
  revoked?: boolean;
} | null;

let mockSession: { user: MockSessionUser } | null = null;
let uploadPhotoCallCount = 0;

const nodeModule = require('node:module') as {
  _load: (request: string, parent: unknown, isMain: boolean) => unknown;
};
const origLoad = nodeModule._load;
nodeModule._load = function patchedRbacFixesLoad(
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
  if (request === 'next/headers') {
    return {
      cookies: async () => ({
        get: () => undefined,
        set: () => undefined,
        delete: () => undefined,
      }),
      headers: async () => new Headers(),
    };
  }
  if (request === 'next/cache') {
    return {
      revalidatePath: () => undefined,
      revalidateTag: () => undefined,
    };
  }
  if (request === '@/lib/delivery-partner-upload.server' || request.endsWith('delivery-partner-upload.server')) {
    return {
      uploadRiderPhotoBufferToCloudinary: async () => {
        uploadPhotoCallCount++;
        throw new Error('Cloudinary upload must not be called in offline security test');
      },
      destroyRiderPhotoFromCloudinary: async () => undefined,
      extractDeliveryPartnerPublicIdFromUrl: () => null,
    };
  }
  return origLoad.call(this, request, parent, isMain);
};

import mongoose, { Types } from 'mongoose';
import {
  Courier,
  Department,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
  UserRole,
} from '../types';

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(condition: boolean, name: string, detail?: string) {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  ✓ [PASS] ${totalTests}. ${name}`);
  } else {
    failedTests++;
    console.error(`  ✗ [FAIL] ${totalTests}. ${name}`);
    if (detail) console.error(`         Detail: ${detail}`);
  }
}

async function run() {
  const prevMongoUri = process.env.MONGODB_URI;
  const prevMockOptIn = process.env.ALLOW_OFFLINE_MOCK_AUTH;
  const prevNodeEnv = process.env.NODE_ENV;

  delete process.env.MONGODB_URI;
  process.env.ALLOW_OFFLINE_MOCK_AUTH = 'true';
  (process.env as Record<string, string | undefined>).NODE_ENV = 'test';

  const { createDeliveryPartner, updateDeliveryPartner } = await import('../actions/delivery.actions');
  const { POST: postPartnerRoute, PATCH: patchPartnerRoute } = await import(
    '../app/api/admin/delivery-partners/route'
  );
  const { updateOrderStatus } = await import('../actions/order.actions');
  const { MockDb } = await import('../lib/db/mock-store');
  const { User } = await import('../models/User');
  const { DeliveryPartner } = await import('../models/DeliveryPartner');

  const deliveryManagerId = new Types.ObjectId().toHexString();
  const ordersManagerId = new Types.ObjectId().toHexString();
  const adminId = new Types.ObjectId().toHexString();
  const superAdminId = new Types.ObjectId().toHexString();

  const users = new Map<string, Record<string, unknown>>([
    [
      deliveryManagerId,
      {
        _id: deliveryManagerId,
        role: UserRole.MANAGER,
        department: Department.DELIVERY,
        permissions: ['delivery:view', 'delivery:partners', 'delivery:dispatch'],
        isActive: true,
        isDeleted: false,
      },
    ],
    [
      ordersManagerId,
      {
        _id: ordersManagerId,
        role: UserRole.MANAGER,
        department: Department.ORDERS,
        permissions: ['orders:view', 'orders:update_status'],
        isActive: true,
        isDeleted: false,
      },
    ],
    [
      adminId,
      {
        _id: adminId,
        role: UserRole.ADMIN,
        department: null,
        permissions: [],
        isActive: true,
        isDeleted: false,
      },
    ],
    [
      superAdminId,
      {
        _id: superAdminId,
        role: UserRole.SUPER_ADMIN,
        department: null,
        permissions: [],
        isActive: true,
        isDeleted: false,
      },
    ],
  ]);

  const origGetUserById = MockDb.getUserById;
  (MockDb as unknown as { getUserById: unknown }).getUserById = (id: string) =>
    users.get(id) ?? origGetUserById.call(MockDb, id);

  const setUser = (id: string | null, role?: UserRole) => {
    mockSession = id
      ? { user: { id, name: 'Test User', email: 'test@oxshoes.pk', role } }
      : null;
  };

  console.log('\n=============================================================');
  console.log('RBAC SECURITY FIXES VERIFICATION SUITE (OFFLINE)');
  console.log('=============================================================\n');

  try {
    /* ------------------------------------------------------------------------
       1. RIDER PASSWORD SECURITY — actions/delivery.actions.ts
       ------------------------------------------------------------------------ */
    console.log('--- 1. actions/delivery.actions.ts ---');

    const basePartner = MockDb.createDeliveryPartner({
      name: 'Original Rider Name',
      phone: '03001110001',
      password: 'OriginalPassword1',
      cnic: '17301-1110001-1',
      bikeNumber: 'KPK-1001',
      area: 'Saddar',
      city: 'Peshawar',
    });
    const basePartnerId = basePartner._id.toString();

    const makePartnerInput = (phone: string, password: string) => ({
      name: 'New Test Rider',
      phone,
      password,
      cnic: '17301-1110002-1',
      bikeNumber: 'KPK-1002',
      area: 'Hayatabad',
      city: 'Peshawar',
    });

    // Unauthenticated
    setUser(null);
    const unauthCreate = await createDeliveryPartner(makePartnerInput('03001110010', 'ValidPass123'));
    const unauthUpdate = await updateDeliveryPartner({
      id: basePartnerId,
      name: 'Hacked',
      password: 'NewPassword123',
    });
    assert(
      !unauthCreate.success && /unauthorized/i.test(unauthCreate.error),
      'Unauthenticated caller denied createDeliveryPartner'
    );
    assert(
      !unauthUpdate.success && /unauthorized/i.test(unauthUpdate.error),
      'Unauthenticated caller denied updateDeliveryPartner with password'
    );

    // Delivery Manager cannot create rider with initial password
    setUser(deliveryManagerId, UserRole.MANAGER);
    const mgrCreate = await createDeliveryPartner(makePartnerInput('03001110011', 'ValidPass123'));
    assert(
      !mgrCreate.success &&
        /unauthorized/i.test(mgrCreate.error) &&
        !MockDb.getDeliveryPartnerByPhone('03001110011'),
      'MANAGER (delivery:partners) denied createDeliveryPartner with zero partner created'
    );

    // Delivery Manager cannot reset password (and zero partial mutation)
    const mgrResetPwd = await updateDeliveryPartner({
      id: basePartnerId,
      name: 'Should Not Change',
      password: 'ManagerControlledPassword1',
    });
    let snapshot = MockDb.getDeliveryPartnerById(basePartnerId);
    assert(
      !mgrResetPwd.success &&
        /unauthorized/i.test(mgrResetPwd.error) &&
        snapshot?.name === 'Original Rider Name' &&
        snapshot?.password === 'OriginalPassword1' &&
        snapshot?.tokenVersion === 0,
      'MANAGER denied password reset with zero partial mutation (name, password, tokenVersion intact)'
    );

    // Delivery Manager denied whitespace-only password & non-string password
    const mgrWsPwd = await updateDeliveryPartner({
      id: basePartnerId,
      name: 'Whitespace Hack',
      password: '   ',
    });
    const mgrNonStrPwd = await updateDeliveryPartner({
      id: basePartnerId,
      name: 'NonString Hack',
      password: { $ne: '' } as unknown as string,
    });
    snapshot = MockDb.getDeliveryPartnerById(basePartnerId);
    assert(
      !mgrWsPwd.success &&
        /unauthorized/i.test(mgrWsPwd.error) &&
        !mgrNonStrPwd.success &&
        /unauthorized/i.test(mgrNonStrPwd.error) &&
        snapshot?.name === 'Original Rider Name' &&
        snapshot?.password === 'OriginalPassword1' &&
        snapshot?.tokenVersion === 0,
      'MANAGER denied whitespace-only and non-string password fields with zero partial mutation'
    );

    // Stale SUPER_ADMIN session whose live role is MANAGER
    setUser(deliveryManagerId, UserRole.SUPER_ADMIN);
    const staleCreate = await createDeliveryPartner(makePartnerInput('03001110012', 'ValidPass123'));
    const staleReset = await updateDeliveryPartner({
      id: basePartnerId,
      name: 'Stale Hack',
      password: 'StalePassword123',
    });
    snapshot = MockDb.getDeliveryPartnerById(basePartnerId);
    assert(
      !staleCreate.success &&
        !staleReset.success &&
        snapshot?.name === 'Original Rider Name' &&
        snapshot?.password === 'OriginalPassword1',
      'Stale SUPER_ADMIN session (live DB role MANAGER) denied create & password reset'
    );

    // Delivery Manager retains non-password profile update (omitted password and empty string '')
    setUser(deliveryManagerId, UserRole.MANAGER);
    const mgrProfileOmit = await updateDeliveryPartner({
      id: basePartnerId,
      name: 'Manager Edited Rider',
    });
    const mgrProfileEmptyPwd = await updateDeliveryPartner({
      id: basePartnerId,
      area: 'University Town',
      password: '',
    });
    snapshot = MockDb.getDeliveryPartnerById(basePartnerId);
    assert(
      mgrProfileOmit.success &&
        mgrProfileEmptyPwd.success &&
        snapshot?.name === 'Manager Edited Rider' &&
        snapshot?.area === 'University Town' &&
        snapshot?.password === 'OriginalPassword1' &&
        snapshot?.tokenVersion === 0,
      'MANAGER retains non-password profile update (omitted or empty string password)'
    );

    // Elevated ADMIN & SUPER_ADMIN can create riders and reset passwords (bumping tokenVersion)
    setUser(adminId, UserRole.ADMIN);
    const adminCreate = await createDeliveryPartner(makePartnerInput('03001110013', 'AdminInitPass1'));
    const adminReset = await updateDeliveryPartner({
      id: basePartnerId,
      password: '  AdminResetPass1  ',
    });
    snapshot = MockDb.getDeliveryPartnerById(basePartnerId);
    assert(
      adminCreate.success &&
        adminReset.success &&
        snapshot?.password === 'AdminResetPass1' &&
        snapshot?.tokenVersion === 1,
      'ADMIN can create rider and reset password (trimmed) with tokenVersion incremented to 1'
    );

    setUser(superAdminId, UserRole.SUPER_ADMIN);
    const superCreate = await createDeliveryPartner(makePartnerInput('03001110014', 'SuperInitPass1'));
    const superReset = await updateDeliveryPartner({
      id: basePartnerId,
      password: 'SuperResetPass1',
    });
    snapshot = MockDb.getDeliveryPartnerById(basePartnerId);
    assert(
      superCreate.success &&
        superReset.success &&
        snapshot?.password === 'SuperResetPass1' &&
        snapshot?.tokenVersion === 2,
      'SUPER_ADMIN can create rider and reset password with tokenVersion incremented to 2'
    );

    // Simulated Mongoose live DB check: MANAGER password reset makes zero DeliveryPartner.findById calls;
    // ADMIN password reset updates trimmed password AND increments tokenVersion.
    {
      const origReadyDesc = Object.getOwnPropertyDescriptor(mongoose.connection, 'readyState');
      const origConnect = mongoose.connect;
      const origUserFindById = User.findById;
      const origPartnerFindById = DeliveryPartner.findById;
      let findPartnerCalls = 0;
      let savedDoc: { password: string; tokenVersion: number; saveCalled: boolean } = {
        password: 'OldDbPassword1',
        tokenVersion: 3,
        saveCalled: false,
      };
      const g = globalThis as unknown as { mongoose?: { conn: unknown; promise: unknown } };
      const prevCachedConn = g.mongoose?.conn ?? null;
      const prevCachedPromise = g.mongoose?.promise ?? null;
      try {
        process.env.MONGODB_URI = 'mongodb://localhost:27017/offline-rbac-test';
        Object.defineProperty(mongoose.connection, 'readyState', {
          configurable: true,
          get: () => 1,
        });
        (mongoose as unknown as { connect: unknown }).connect = async () => mongoose;
        (User as unknown as { findById: unknown }).findById = (id: string) => ({
          select: () => ({
            lean: async () => users.get(id) ?? null,
          }),
        });
        (DeliveryPartner as unknown as { findById: unknown }).findById = async () => {
          findPartnerCalls++;
          return {
            _id: new Types.ObjectId(basePartnerId),
            isDeleted: false,
            password: savedDoc.password,
            tokenVersion: savedDoc.tokenVersion,
            async save() {
              savedDoc.saveCalled = true;
              savedDoc.password = this.password;
              savedDoc.tokenVersion = this.tokenVersion;
            },
            toObject() {
              return {
                _id: this._id,
                name: 'DB Rider',
                phone: '03001110099',
                cnic: '17301-1110099-1',
                bikeNumber: 'KPK-1099',
                area: 'Saddar',
                city: 'Peshawar',
                status: 'Active',
                tokenVersion: this.tokenVersion,
              };
            },
          };
        };

        setUser(deliveryManagerId, UserRole.MANAGER);
        const dbMgrDenied = await updateDeliveryPartner({
          id: basePartnerId,
          name: 'Should Not Touch DB',
          password: 'MgrDbPassword1',
        });
        assert(
          !dbMgrDenied.success &&
            /unauthorized/i.test(dbMgrDenied.error) &&
            findPartnerCalls === 0 &&
            !savedDoc.saveCalled,
          'Simulated DB: MANAGER password reset rejected before DeliveryPartner.findById or save'
        );

        setUser(adminId, UserRole.ADMIN);
        const dbAdminReset = await updateDeliveryPartner({
          id: basePartnerId,
          password: '  DbAdminPass99  ',
        });
        assert(
          dbAdminReset.success &&
            savedDoc.saveCalled &&
            savedDoc.password === 'DbAdminPass99' &&
            savedDoc.tokenVersion === 4,
          'Simulated DB: ADMIN password reset trims password and increments tokenVersion (3 -> 4)'
        );
      } finally {
        if (g.mongoose) {
          g.mongoose.conn = prevCachedConn;
          g.mongoose.promise = prevCachedPromise;
        }
        delete process.env.MONGODB_URI;
        if (origReadyDesc) {
          Object.defineProperty(mongoose.connection, 'readyState', origReadyDesc);
        } else {
          delete (mongoose.connection as unknown as Record<string, unknown>).readyState;
        }
        (mongoose as unknown as { connect: unknown }).connect = origConnect;
        (User as unknown as { findById: unknown }).findById = origUserFindById;
        (DeliveryPartner as unknown as { findById: unknown }).findById = origPartnerFindById;
      }
    }

    /* ------------------------------------------------------------------------
       2. RIDER PASSWORD SECURITY — app/api/admin/delivery-partners/route.ts
       ------------------------------------------------------------------------ */
    console.log('\n--- 2. app/api/admin/delivery-partners/route.ts ---');

    const makePostRequest = (phone: string, password: string) => {
      const fd = new FormData();
      fd.append('name', 'Route Rider');
      fd.append('phone', phone);
      fd.append('password', password);
      fd.append('cnic', '17301-2220001-1');
      fd.append('bikeNumber', 'KPK-2001');
      fd.append('area', 'Saddar');
      fd.append('city', 'Peshawar');
      return new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
        method: 'POST',
        body: fd,
      });
    };

    const makePatchRequest = (fields: Record<string, string | Blob>) => {
      const fd = new FormData();
      for (const [k, v] of Object.entries(fields)) {
        fd.append(k, v);
      }
      return new NextRequest('http://localhost:3000/api/admin/delivery-partners', {
        method: 'PATCH',
        body: fd,
      });
    };

    uploadPhotoCallCount = 0;

    // Unauthenticated
    setUser(null);
    const unauthPostRoute = await postPartnerRoute(makePostRequest('03002220001', 'RoutePass123'));
    const unauthPatchRoute = await patchPartnerRoute(
      makePatchRequest({ id: basePartnerId, password: 'RoutePass123' })
    );
    assert(
      unauthPostRoute.status === 401 && unauthPatchRoute.status === 401,
      'POST and PATCH return 401 for unauthenticated caller'
    );

    // MANAGER denied POST (initial password)
    setUser(deliveryManagerId, UserRole.MANAGER);
    const mgrPostRoute = await postPartnerRoute(makePostRequest('03002220002', 'RoutePass123'));
    assert(
      mgrPostRoute.status === 403 &&
        !MockDb.getDeliveryPartnerByPhone('03002220002') &&
        uploadPhotoCallCount === 0,
      'MANAGER denied POST /api/admin/delivery-partners (403) with zero DB write or photo upload'
    );

    // MANAGER denied PATCH with password + name + invalid photo (must return 403 BEFORE photo check / upload / write)
    const preRouteSnapshot = { ...MockDb.getDeliveryPartnerById(basePartnerId)! };
    const mgrPatchPwdAndPhoto = await patchPartnerRoute(
      makePatchRequest({
        id: basePartnerId,
        name: 'Tampered Route Name',
        password: 'RouteManagerPassword1',
        photoUrl: 'javascript:alert(1)',
      })
    );
    const mgrPatchWs = await patchPartnerRoute(
      makePatchRequest({
        id: basePartnerId,
        name: 'Tampered WS Name',
        password: '   ',
      })
    );
    const mgrPatchBlob = await patchPartnerRoute(
      makePatchRequest({
        id: basePartnerId,
        name: 'Tampered Blob Name',
        password: new Blob(['secret'], { type: 'text/plain' }),
      })
    );
    snapshot = MockDb.getDeliveryPartnerById(basePartnerId);
    assert(
      mgrPatchPwdAndPhoto.status === 403 &&
        mgrPatchWs.status === 403 &&
        mgrPatchBlob.status === 403 &&
        uploadPhotoCallCount === 0 &&
        snapshot?.name === preRouteSnapshot.name &&
        snapshot?.password === preRouteSnapshot.password &&
        snapshot?.tokenVersion === preRouteSnapshot.tokenVersion,
      'MANAGER denied PATCH with password/whitespace/blob (403) BEFORE photo validation, upload, or partial write'
    );

    // MANAGER retains PATCH profile update without password (or empty string '')
    const mgrPatchOk = await patchPartnerRoute(
      makePatchRequest({
        id: basePartnerId,
        name: 'Route Manager Updated Name',
        password: '',
      })
    );
    snapshot = MockDb.getDeliveryPartnerById(basePartnerId);
    assert(
      mgrPatchOk.status === 200 &&
        snapshot?.name === 'Route Manager Updated Name' &&
        snapshot?.password === preRouteSnapshot.password &&
        snapshot?.tokenVersion === preRouteSnapshot.tokenVersion,
      'MANAGER retains PATCH profile update (200) when password is empty string'
    );

    // ADMIN and SUPER_ADMIN allowed POST and PATCH password reset
    setUser(adminId, UserRole.ADMIN);
    const adminPostRoute = await postPartnerRoute(makePostRequest('03002220003', 'AdminRoutePass1'));
    const adminPatchRoute = await patchPartnerRoute(
      makePatchRequest({ id: basePartnerId, password: '  AdminRouteReset1  ' })
    );
    snapshot = MockDb.getDeliveryPartnerById(basePartnerId);
    assert(
      adminPostRoute.status === 201 &&
        adminPatchRoute.status === 200 &&
        snapshot?.password === 'AdminRouteReset1' &&
        snapshot?.tokenVersion === (preRouteSnapshot.tokenVersion ?? 0) + 1,
      'ADMIN allowed POST (201) and PATCH password reset (200, trimmed, tokenVersion incremented)'
    );

    setUser(superAdminId, UserRole.SUPER_ADMIN);
    const superPostRoute = await postPartnerRoute(makePostRequest('03002220004', 'SuperRoutePass1'));
    const superPatchRoute = await patchPartnerRoute(
      makePatchRequest({ id: basePartnerId, password: 'SuperRouteReset1' })
    );
    snapshot = MockDb.getDeliveryPartnerById(basePartnerId);
    assert(
      superPostRoute.status === 201 &&
        superPatchRoute.status === 200 &&
        snapshot?.password === 'SuperRouteReset1' &&
        snapshot?.tokenVersion === (preRouteSnapshot.tokenVersion ?? 0) + 2,
      'SUPER_ADMIN allowed POST (201) and PATCH password reset (200, tokenVersion incremented)'
    );

    /* ------------------------------------------------------------------------
       3. PAYMENT REFUND AUTHORIZATION — actions/order.actions.ts
       ------------------------------------------------------------------------ */
    console.log('\n--- 3. actions/order.actions.ts (updateOrderStatus) ---');

    const codOrder = MockDb.createOrder({
      customerId: new Types.ObjectId().toHexString(),
      orderItems: [],
      shippingInfo: {
        fullName: 'Test Customer',
        phone: '03005550001',
        address: 'House 1',
        city: 'Peshawar',
        postalCode: '25000',
      },
      paymentMethod: PaymentMethod.COD,
      paymentStatus: PaymentStatus.PENDING,
      status: OrderStatus.CONFIRMED,
      subtotal: 5000,
      tax: 0,
      shippingCost: 250,
      discount: 0,
      totalPrice: 5250,
    });
    const paidOrder = MockDb.createOrder({
      customerId: new Types.ObjectId().toHexString(),
      orderItems: [],
      shippingInfo: {
        fullName: 'Paid Customer',
        phone: '03005550002',
        address: 'House 2',
        city: 'Lahore',
        postalCode: '54000',
      },
      paymentMethod: PaymentMethod.COD,
      paymentStatus: PaymentStatus.PAID,
      status: OrderStatus.DELIVERED,
      subtotal: 8000,
      tax: 0,
      shippingCost: 0,
      discount: 0,
      totalPrice: 8000,
    });

    const codOrderId = codOrder._id.toString();
    const paidOrderId = paidOrder._id.toString();

    // Create an active delivery assignment on codOrder to prove combined cancel+refund does NOT close it
    const activeAssignment = MockDb.createDeliveryAssignment({
      orderId: codOrderId,
      partnerId: basePartnerId,
      assignedByAdminId: superAdminId,
    });

    // ORDERS Manager denied REFUNDED
    setUser(ordersManagerId, UserRole.MANAGER);
    const mgrRefund = await updateOrderStatus(paidOrderId, {
      paymentStatus: PaymentStatus.REFUNDED,
    });
    assert(
      !mgrRefund.success &&
        /unauthorized/i.test(mgrRefund.error) &&
        MockDb.getOrderById(paidOrderId)?.paymentStatus === PaymentStatus.PAID,
      'MANAGER (orders:update_status) denied PaymentStatus.REFUNDED'
    );

    // ORDERS Manager denied PARTIALLY_REFUNDED
    const mgrPartialRefund = await updateOrderStatus(paidOrderId, {
      paymentStatus: PaymentStatus.PARTIALLY_REFUNDED,
    });
    assert(
      !mgrPartialRefund.success &&
        /unauthorized/i.test(mgrPartialRefund.error) &&
        MockDb.getOrderById(paidOrderId)?.paymentStatus === PaymentStatus.PAID,
      'MANAGER (orders:update_status) denied PaymentStatus.PARTIALLY_REFUNDED'
    );

    // ORDERS Manager denied combined status + REFUNDED (zero partial mutation, assignment still active)
    const mgrCombo = await updateOrderStatus(codOrderId, {
      status: OrderStatus.CANCELLED,
      paymentStatus: PaymentStatus.REFUNDED,
    });
    const afterComboOrder = MockDb.getOrderById(codOrderId);
    const afterComboAssign = MockDb.getDeliveryAssignments().find(
      (a) => a._id.toString() === activeAssignment._id.toString()
    );
    assert(
      !mgrCombo.success &&
        /unauthorized/i.test(mgrCombo.error) &&
        afterComboOrder?.status === OrderStatus.CONFIRMED &&
        afterComboOrder?.paymentStatus === PaymentStatus.PENDING &&
        afterComboAssign?.isActive !== false,
      'MANAGER denied combined CANCELLED + REFUNDED with zero partial mutation'
    );

    // Stale SUPER_ADMIN session (live DB role MANAGER) denied REFUNDED & PARTIALLY_REFUNDED
    setUser(ordersManagerId, UserRole.SUPER_ADMIN);
    const staleRefund = await updateOrderStatus(paidOrderId, {
      paymentStatus: PaymentStatus.REFUNDED,
    });
    const stalePartial = await updateOrderStatus(paidOrderId, {
      paymentStatus: PaymentStatus.PARTIALLY_REFUNDED,
    });
    assert(
      !staleRefund.success &&
        !stalePartial.success &&
        MockDb.getOrderById(paidOrderId)?.paymentStatus === PaymentStatus.PAID,
      'Stale SUPER_ADMIN session (live role MANAGER) denied REFUNDED and PARTIALLY_REFUNDED'
    );

    // ORDERS Manager retains legitimate operational updates & existing PAID/DELIVERED blocks remain enforced
    setUser(ordersManagerId, UserRole.MANAGER);
    const mgrProcessing = await updateOrderStatus(codOrderId, {
      status: OrderStatus.PROCESSING,
      trackingNumber: 'TCS-998877',
      courier: Courier.TCS,
    });
    const mgrMarkPaid = await updateOrderStatus(codOrderId, {
      paymentStatus: PaymentStatus.PAID,
    });
    const mgrMarkDelivered = await updateOrderStatus(codOrderId, {
      status: OrderStatus.DELIVERED,
    });
    const afterLegit = MockDb.getOrderById(codOrderId);
    assert(
      mgrProcessing.success &&
        afterLegit?.status === OrderStatus.PROCESSING &&
        afterLegit?.trackingNumber === 'TCS-998877' &&
        afterLegit?.paymentStatus === PaymentStatus.PENDING &&
        !mgrMarkPaid.success &&
        !mgrMarkDelivered.success,
      'MANAGER retains legitimate order status/tracking updates; PAID & DELIVERED blocks unchanged'
    );

    // Elevated ADMIN & SUPER_ADMIN authorized for REFUNDED & PARTIALLY_REFUNDED
    setUser(adminId, UserRole.ADMIN);
    const adminPartialRefund = await updateOrderStatus(paidOrderId, {
      paymentStatus: PaymentStatus.PARTIALLY_REFUNDED,
    });
    assert(
      adminPartialRefund.success &&
        MockDb.getOrderById(paidOrderId)?.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED,
      'ADMIN allowed PaymentStatus.PARTIALLY_REFUNDED'
    );

    setUser(superAdminId, UserRole.SUPER_ADMIN);
    const superFullRefund = await updateOrderStatus(paidOrderId, {
      paymentStatus: PaymentStatus.REFUNDED,
    });
    assert(
      superFullRefund.success &&
        MockDb.getOrderById(paidOrderId)?.paymentStatus === PaymentStatus.REFUNDED &&
        MockDb.getOrderById(paidOrderId)?.paymentMethod === PaymentMethod.COD,
      'SUPER_ADMIN allowed PaymentStatus.REFUNDED with COD paymentMethod preserved'
    );

    // Existing COD non-refund order cancellation behavior remains working for ORDERS Manager
    setUser(ordersManagerId, UserRole.MANAGER);
    const mgrCancel = await updateOrderStatus(codOrderId, {
      status: OrderStatus.CANCELLED,
    });
    assert(
      mgrCancel.success &&
        MockDb.getOrderById(codOrderId)?.status === OrderStatus.CANCELLED &&
        MockDb.getOrderById(codOrderId)?.paymentMethod === PaymentMethod.COD &&
        MockDb.getOrderById(codOrderId)?.paymentStatus === PaymentStatus.PENDING,
      'MANAGER retains non-refund order cancellation with COD behavior unchanged'
    );
  } finally {
    mockSession = null;
    (MockDb as unknown as { getUserById: unknown }).getUserById = origGetUserById;
    nodeModule._load = origLoad;
    if (prevMongoUri === undefined) delete process.env.MONGODB_URI;
    else process.env.MONGODB_URI = prevMongoUri;
    if (prevMockOptIn === undefined) delete process.env.ALLOW_OFFLINE_MOCK_AUTH;
    else process.env.ALLOW_OFFLINE_MOCK_AUTH = prevMockOptIn;
    if (prevNodeEnv === undefined) delete (process.env as Record<string, string | undefined>).NODE_ENV;
    else (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
  }

  console.log('\n=============================================================');
  console.log(`TOTAL TESTS: ${totalTests} | PASSED: ${passedTests} | FAILED: ${failedTests}`);
  console.log('=============================================================\n');

  if (failedTests > 0) {
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
