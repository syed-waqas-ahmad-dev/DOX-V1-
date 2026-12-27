import { getServerSession } from 'next-auth';
import { Types } from 'mongoose';
import { authOptions } from '@/lib/auth';
import {
  connectToDatabase,
  isDatabaseConnected,
  isDatabaseConfigured,
  isApprovedMockEnvironment,
} from '@/lib/db/connect';
import { User } from '@/models/User';
import { MockDb } from '@/lib/db/mock-store';
import { UserRole, Department } from '@/types';
import { successResponse, errorResponse, type ActionResult } from '@/lib/response';

export interface AuthSessionUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  isEmailVerified: boolean;
}

export interface DepartmentAuthResult {
  authorized: boolean;
  userId: string | null;
  role: UserRole | null;
  department: Department | null;
  error?: string;
}

export interface DepartmentAuthOptions {
  requiredDepartment?: Department;
  requiredPermission?: string;
  allowElevatedAdmin?: boolean; // Default true (SUPER_ADMIN and ADMIN bypass department restrictions)
}

export interface SuperAdminAuthResult {
  authorized: boolean;
  userId: string | null;
  role: UserRole | null;
  error?: string;
}

export function hasRequiredRole(userRole: UserRole, allowedRoles: UserRole[]): boolean {
  if (userRole === UserRole.SUPER_ADMIN) {
    return true; // Super admin has full clearance
  }
  return allowedRoles.includes(userRole);
}

export function isAdminRole(role: UserRole): boolean {
  return role === UserRole.SUPER_ADMIN || role === UserRole.ADMIN || role === UserRole.MANAGER;
}

/**
 * Strict elevated admin role predicate for cross-customer administrative operations
 * and financial ledger adjustments. Strictly excludes MANAGER, RIDER, and CUSTOMER.
 */
export function isElevatedAdminRole(role?: string | UserRole | null): boolean {
  if (!role) return false;
  const normalized = (role as string).trim().toLowerCase();
  return (
    normalized === UserRole.SUPER_ADMIN ||
    normalized === UserRole.ADMIN ||
    normalized === 'super_admin' ||
    normalized === 'admin'
  );
}

interface LoadedAuthUser {
  ok: boolean;
  userId: string | null;
  role: UserRole | null;
  department: Department | null;
  permissions: string[];
  error?: string;
}

/**
 * Resolves the current NextAuth session and validates the user's live DB status
 * (or approved offline mock record when explicitly enabled outside production).
 * Fails closed on missing/revoked session, DB unavailability, missing user, or inactive/deleted user.
 */
async function loadVerifiedSessionUser(): Promise<LoadedAuthUser> {
  let session = null;
  try {
    session = await getServerSession(authOptions);
  } catch {
    session = null;
  }

  if (!session?.user?.id || session.user.revoked) {
    return {
      ok: false,
      userId: null,
      role: null,
      department: null,
      permissions: [],
      error: 'Unauthenticated: Valid session required',
    };
  }

  const userId = session.user.id;
  const dbConfigured = isDatabaseConfigured();

  let liveRole: UserRole | null = null;
  let liveDept: Department | null = null;
  let livePermissions: string[] = [];
  let isDeleted = false;
  let isInactive = false;

  if (dbConfigured) {
    try {
      await connectToDatabase();
    } catch {
      return {
        ok: false,
        userId,
        role: null,
        department: null,
        permissions: [],
        error: 'Database error: Fail closed on connection failure',
      };
    }

    if (!isDatabaseConnected()) {
      return {
        ok: false,
        userId,
        role: null,
        department: null,
        permissions: [],
        error: 'Database unavailable: Connection is not active',
      };
    }

    if (!Types.ObjectId.isValid(userId)) {
      return {
        ok: false,
        userId,
        role: null,
        department: null,
        permissions: [],
        error: 'Unauthorized: Invalid user account identifier',
      };
    }

    try {
      const userDoc = await User.findById(userId)
        .select('role department permissions isDeleted isActive')
        .lean();
      if (!userDoc) {
        return {
          ok: false,
          userId,
          role: null,
          department: null,
          permissions: [],
          error: 'Unauthorized: User account not found in database',
        };
      }
      isDeleted = Boolean(userDoc.isDeleted);
      isInactive = userDoc.isActive === false;
      liveRole = userDoc.role as UserRole;
      liveDept = (userDoc.department as Department) || null;
      livePermissions = Array.isArray(userDoc.permissions) ? userDoc.permissions : [];
    } catch {
      return {
        ok: false,
        userId,
        role: null,
        department: null,
        permissions: [],
        error: 'Database error: Failed to retrieve user authorization profile',
      };
    }
  } else if (process.env.NODE_ENV !== 'production' && isApprovedMockEnvironment()) {
    // Explicit offline mock mode permitted ONLY when ALLOW_OFFLINE_MOCK_AUTH=true in approved local dev/test with unconfigured database
    const mockUser = MockDb.getUserById(userId);
    if (!mockUser) {
      return {
        ok: false,
        userId,
        role: null,
        department: null,
        permissions: [],
        error: 'Unauthorized: User account not found in mock store',
      };
    }
    isDeleted = Boolean(mockUser.isDeleted);
    isInactive = mockUser.isActive === false;
    liveRole = mockUser.role as UserRole;
    liveDept = (mockUser.department as Department) || null;
    livePermissions = mockUser.permissions || [];
  } else {
    // Database unconfigured in unapproved environment (e.g. production, staging, CI, or missing ALLOW_OFFLINE_MOCK_AUTH opt-in)
    return {
      ok: false,
      userId,
      role: null,
      department: null,
      permissions: [],
      error: 'Database error: Database is not configured',
    };
  }

  if (isDeleted || isInactive) {
    return {
      ok: false,
      userId,
      role: liveRole,
      department: liveDept,
      permissions: [],
      error: 'Unauthorized: User account has been deactivated',
    };
  }

  return {
    ok: true,
    userId,
    role: liveRole,
    department: liveDept,
    permissions: livePermissions,
  };
}

/**
 * Centralized, DB-verified server-side authorization helper for Elevated Admin Operations.
 * Strictly requires live DB role SUPER_ADMIN or ADMIN (never session claim alone),
 * active non-deleted account, and non-revoked session. Rejects MANAGER, RIDER, CUSTOMER.
 */
export async function verifyElevatedAdminAuth(): Promise<DepartmentAuthResult> {
  const loaded = await loadVerifiedSessionUser();
  if (!loaded.ok) {
    return {
      authorized: false,
      userId: loaded.userId,
      role: loaded.role,
      department: loaded.department,
      error: loaded.error,
    };
  }

  if (!isElevatedAdminRole(loaded.role)) {
    return {
      authorized: false,
      userId: loaded.userId,
      role: loaded.role,
      department: loaded.department,
      error: 'Unauthorized: Elevated administrator clearance required',
    };
  }

  return {
    authorized: true,
    userId: loaded.userId,
    role: loaded.role,
    department: loaded.department,
  };
}

/**
 * Dedicated console-entry authorization guard for the /admin shell ONLY
 * (app/admin/layout.tsx and app/admin/page.tsx).
 * Admits live DB-verified SUPER_ADMIN, ADMIN, or MANAGER with an assigned department.
 * Never use this helper for API routes or Server Actions.
 */
export async function verifyAdminConsoleAuth(): Promise<DepartmentAuthResult> {
  const loaded = await loadVerifiedSessionUser();
  if (!loaded.ok) {
    return {
      authorized: false,
      userId: loaded.userId,
      role: loaded.role,
      department: loaded.department,
      error: loaded.error,
    };
  }

  if (isElevatedAdminRole(loaded.role)) {
    return {
      authorized: true,
      userId: loaded.userId,
      role: loaded.role,
      department: loaded.department,
    };
  }

  if (loaded.role === UserRole.MANAGER && loaded.department) {
    return {
      authorized: true,
      userId: loaded.userId,
      role: loaded.role,
      department: loaded.department,
    };
  }

  return {
    authorized: false,
    userId: loaded.userId,
    role: loaded.role,
    department: loaded.department,
    error: 'Unauthorized: Admin console access requires elevated admin or assigned department manager clearance',
  };
}

/**
 * Centralized, DB-verified server-side authorization helper for Department-Based Manager Access.
 * 1. Fails closed unless BOTH requiredDepartment AND requiredPermission are non-empty.
 * 2. Obtains session server-side via getServerSession(authOptions) and rejects revoked sessions.
 * 3. Queries MongoDB (or MockDb in explicit non-production offline mode) for live role, department, permissions, isDeleted & isActive.
 * 4. Fails closed on database errors, missing accounts, or deactivated users.
 * 5. Rejects MANAGER accounts with missing or null department.
 * 6. Requires BOTH requiredDepartment AND requiredPermission for Manager authorization.
 */
export async function verifyDepartmentAuth(
  options: DepartmentAuthOptions = {}
): Promise<DepartmentAuthResult> {
  const requiredDepartment =
    typeof options.requiredDepartment === 'string' ? options.requiredDepartment.trim() : '';
  const requiredPermission =
    typeof options.requiredPermission === 'string' ? options.requiredPermission.trim() : '';

  if (!requiredDepartment || !requiredPermission) {
    return {
      authorized: false,
      userId: null,
      role: null,
      department: null,
      error: 'Unauthorized: Department and permission scope must be explicitly specified',
    };
  }

  const loaded = await loadVerifiedSessionUser();
  if (!loaded.ok) {
    return {
      authorized: false,
      userId: loaded.userId,
      role: loaded.role,
      department: loaded.department,
      error: loaded.error,
    };
  }

  const { userId, role: liveRole, department: liveDept, permissions: livePermissions } = loaded;

  // 1. Super Admin & Admin operational clearance
  if (options.allowElevatedAdmin !== false && isElevatedAdminRole(liveRole)) {
    return {
      authorized: true,
      userId,
      role: liveRole,
      department: liveDept,
    };
  }

  // 2. Reject elevated admin if bypass is explicitly disabled
  if (options.allowElevatedAdmin === false && isElevatedAdminRole(liveRole)) {
    return {
      authorized: false,
      userId,
      role: liveRole,
      department: liveDept,
      error: 'Unauthorized: Elevated admin clearance disabled for this action',
    };
  }

  // 3. Reject non-manager roles attempting department actions
  if (liveRole !== UserRole.MANAGER) {
    return {
      authorized: false,
      userId,
      role: liveRole,
      department: liveDept,
      error: 'Unauthorized: Role does not possess department clearance',
    };
  }

  // 4. Reject unassigned managers (missing or null department)
  if (!liveDept) {
    return {
      authorized: false,
      userId,
      role: liveRole,
      department: null,
      error: 'Unauthorized: Manager account has no assigned department',
    };
  }

  // 5. Verify department match
  if (liveDept !== requiredDepartment) {
    return {
      authorized: false,
      userId,
      role: liveRole,
      department: liveDept,
      error: `Unauthorized: Manager department mismatch (Requires: ${requiredDepartment}, Found: ${liveDept})`,
    };
  }

  // 6. Verify required permission match
  if (!livePermissions.includes(requiredPermission)) {
    return {
      authorized: false,
      userId,
      role: liveRole,
      department: liveDept,
      error: `Unauthorized: Missing required permission [${requiredPermission}]`,
    };
  }

  return {
    authorized: true,
    userId,
    role: liveRole,
    department: liveDept,
  };
}

/**
 * Separate explicit Super Admin-only authorization check for administrator-account management and platform setup.
 */
export async function verifySuperAdminAuth(): Promise<SuperAdminAuthResult> {
  let session = null;
  try {
    session = await getServerSession(authOptions);
  } catch {
    session = null;
  }

  if (!session?.user?.id || session.user.revoked) {
    return {
      authorized: false,
      userId: null,
      role: null,
      error: 'Unauthenticated: Valid session required',
    };
  }

  const userId = session.user.id;

  const dbConfigured = isDatabaseConfigured();

  let liveRole: UserRole | null = null;
  let isDeleted = false;
  let isInactive = false;

  if (dbConfigured) {
    try {
      await connectToDatabase();
    } catch {
      return {
        authorized: false,
        userId,
        role: null,
        error: 'Database error: Fail closed on connection failure',
      };
    }

    if (!isDatabaseConnected()) {
      return {
        authorized: false,
        userId,
        role: null,
        error: 'Database unavailable: Connection is not active',
      };
    }

    if (!Types.ObjectId.isValid(userId)) {
      return {
        authorized: false,
        userId,
        role: null,
        error: 'Unauthorized: Invalid account identifier',
      };
    }

    try {
      const userDoc = await User.findById(userId).select('role isDeleted isActive').lean();
      if (!userDoc) {
        return {
          authorized: false,
          userId,
          role: null,
          error: 'Unauthorized: Account not found',
        };
      }
      isDeleted = Boolean(userDoc.isDeleted);
      isInactive = userDoc.isActive === false;
      liveRole = userDoc.role as UserRole;
    } catch {
      return {
        authorized: false,
        userId,
        role: null,
        error: 'Database error: Failed to retrieve user authorization profile',
      };
    }
  } else if (isApprovedMockEnvironment()) {
    // Explicit offline mock mode permitted ONLY when ALLOW_OFFLINE_MOCK_AUTH=true in approved local dev/test with unconfigured database
    const mockUser = MockDb.getUserById(userId);
    if (!mockUser) {
      return {
        authorized: false,
        userId,
        role: null,
        error: 'Unauthorized: Account not found',
      };
    }
    isDeleted = Boolean(mockUser.isDeleted);
    isInactive = mockUser.isActive === false;
    liveRole = mockUser.role as UserRole;
  } else {
    // Database unconfigured in unapproved environment (e.g. production, staging, CI, or missing ALLOW_OFFLINE_MOCK_AUTH opt-in)
    return {
      authorized: false,
      userId,
      role: null,
      error: 'Database error: Database is not configured',
    };
  }

  if (isDeleted || isInactive) {
    return {
      authorized: false,
      userId,
      role: liveRole,
      error: 'Unauthorized: Account has been deactivated',
    };
  }

  if (liveRole !== UserRole.SUPER_ADMIN) {
    return {
      authorized: false,
      userId,
      role: liveRole,
      error: 'Unauthorized: Super Admin clearance required',
    };
  }

  return {
    authorized: true,
    userId,
    role: UserRole.SUPER_ADMIN,
  };
}

/**
 * Authorization policy evaluator for getMyReferrals.
 * Non-elevated roles (CUSTOMER, MANAGER) are strictly restricted to their own referrals.
 * Only SUPER_ADMIN and ADMIN are permitted cross-customer access.
 */
export async function verifyReferralsAuthorization(
  sessionUser: { id?: string; email?: string; role?: string; revoked?: boolean } | undefined,
  userId?: string
): Promise<ActionResult<{ targetUserId: string }>> {
  if (!sessionUser || sessionUser.revoked) {
    return errorResponse('Unauthenticated: Please sign in to view referrals.');
  }

  // Reject session if ID is missing (never substitute email as a MongoDB user ID)
  const rawSessionId = typeof sessionUser.id === 'string' ? sessionUser.id.trim() : '';
  if (!rawSessionId) {
    return errorResponse('Invalid session: Missing user identifier.');
  }

  // Validate that the session ID is a valid MongoDB ObjectId before querying
  if (!Types.ObjectId.isValid(rawSessionId)) {
    return errorResponse('Invalid request: Target user identifier must be a valid MongoDB ID.');
  }

  const cleanRequestedId = typeof userId === 'string' ? userId.trim() : '';

  // Own-data access works for any authenticated user without requiring elevated privileges
  if (!cleanRequestedId || cleanRequestedId === rawSessionId) {
    return successResponse({ targetUserId: rawSessionId });
  }

  // Validate requested target ID before querying live DB authorization
  if (!Types.ObjectId.isValid(cleanRequestedId)) {
    return errorResponse('Invalid request: Target user identifier must be a valid MongoDB ID.');
  }

  // Cross-customer access: require live DB verification of active SUPER_ADMIN/ADMIN matching sessionUser.id
  const elevatedAuth = await verifyElevatedAdminAuth();
  if (!elevatedAuth.authorized || elevatedAuth.userId !== rawSessionId) {
    return errorResponse("Unauthorized: Cannot access another customer's referrals.");
  }

  return successResponse({ targetUserId: cleanRequestedId });
}

/**
 * Helper to verify administrative clearance for delivery operations.
 * Allows:
 *   1. Elevated Admin (SUPER_ADMIN or ADMIN).
 *   2. MANAGER assigned to the DELIVERY department with required permission.
 * Strictly denies: unauthenticated callers, customers, riders, or managers from other departments.
 */
export async function verifyDeliveryAdminAuth(requiredPermission: string): Promise<{
  authorized: boolean;
  adminId: string | null;
  adminName: string | null;
  role: UserRole | null;
}> {
  try {
    const cleanPermission = typeof requiredPermission === 'string' ? requiredPermission.trim() : '';
    if (!cleanPermission) {
      return { authorized: false, adminId: null, adminName: null, role: null };
    }

    const auth = await verifyDepartmentAuth({
      requiredDepartment: Department.DELIVERY,
      requiredPermission: cleanPermission,
    });

    if (!auth.authorized) {
      return { authorized: false, adminId: null, adminName: null, role: null };
    }

    const session = await getServerSession(authOptions);
    const adminName =
      session?.user?.name ||
      session?.user?.email ||
      (auth.role === 'super_admin' ? 'Super Admin' : 'Admin');

    return {
      authorized: true,
      adminId: auth.userId,
      adminName,
      role: auth.role,
    };
  } catch {
    return { authorized: false, adminId: null, adminName: null, role: null };
  }
}


