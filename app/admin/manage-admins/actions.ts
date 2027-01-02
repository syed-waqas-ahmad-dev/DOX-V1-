'use server';

/**
 * @file app/admin/manage-admins/actions.ts
 * @description Server Actions for RBAC Admin Management in OX Shoes.
 * Strictly uses string literals for roles ('super_admin' and 'admin') without UserRole enum.
 * Hashes passwords with bcrypt before saving to MongoDB and outputs required Audit logs.
 * Strict TypeScript: ZERO `any`.
 */

import mongoose, { Types } from 'mongoose';
import { verifySuperAdminAuth } from '@/lib/auth-guard';
import { connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { User } from '@/models/User';
import { AuditLog } from '@/models/AuditLog';
import bcrypt from 'bcryptjs';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { CreateAdminSchema, type CreateAdminInput } from '@/lib/validators/manage-admins';
import { UserRole } from '@/types';
import { AppError, handleActionError } from '@/lib/error-handler';

export type { CreateAdminInput } from '@/lib/validators/manage-admins';

const DeleteAdminSchema = z.string().trim().min(1, 'Admin ID is required');
const MANAGEABLE_ADMIN_ROLES: readonly [UserRole.ADMIN, UserRole.MANAGER] = [
  UserRole.ADMIN,
  UserRole.MANAGER,
];

interface MongoTopologyDescriptionLike {
  type?: string;
  logicalSessionTimeoutMinutes?: number | null;
}

interface MongoClientLike {
  topology?: {
    description?: MongoTopologyDescriptionLike;
  };
}

interface HelloCommandResponse {
  setName?: string;
  msg?: string;
  isWritablePrimary?: boolean;
  ismaster?: boolean;
  logicalSessionTimeoutMinutes?: number | null;
}

async function supportsAdminTransactions(): Promise<boolean> {
  if (!mongoose.connection || mongoose.connection.readyState !== 1) {
    return false;
  }

  const client =
    typeof mongoose.connection.getClient === 'function'
      ? (mongoose.connection.getClient() as unknown as MongoClientLike)
      : null;

  const description = client?.topology?.description;
  const rawType = description?.type;

  const hasValidLogicalSessionTimeout = (timeout: unknown): boolean =>
    typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0;

  if (
    rawType === 'ReplicaSetWithPrimary' ||
    rawType === 'Sharded' ||
    rawType === 'LoadBalanced'
  ) {
    return hasValidLogicalSessionTimeout(description?.logicalSessionTimeoutMinutes);
  }

  if (rawType === 'ReplicaSetNoPrimary') {
    return false;
  }

  try {
    const admin = mongoose.connection.db?.admin?.();
    if (!admin || typeof admin.command !== 'function') {
      return false;
    }
    const hello = (await admin.command({ hello: 1 })) as HelloCommandResponse;
    const isReplOrMongos = Boolean(hello?.setName || hello?.msg === 'isdbgrid');
    const hasLogicalSessions = hasValidLogicalSessionTimeout(
      hello?.logicalSessionTimeoutMinutes
    );
    const isWritable =
      hello?.isWritablePrimary === true ||
      hello?.ismaster === true ||
      hello?.msg === 'isdbgrid';

    return isReplOrMongos && hasLogicalSessions && isWritable;
  } catch {
    return false;
  }
}

async function runInAdminAuditTransaction<T extends { success: boolean; error?: string }>(
  operation: (session: mongoose.ClientSession) => Promise<T>
): Promise<T> {
  const txSupported = await supportsAdminTransactions();
  if (!txSupported) {
    throw new AppError(
      'Database transaction support is required for administrator account changes. No changes were applied.'
    );
  }

  const session = await mongoose.startSession();
  try {
    session.startTransaction();
    const result = await operation(session);
    if (!result.success) {
      if (session.inTransaction()) {
        await session.abortTransaction().catch(() => null);
      }
      return result;
    }
    await session.commitTransaction();
    return result;
  } catch (err: unknown) {
    if (session.inTransaction()) {
      await session.abortTransaction().catch(() => null);
    }
    throw err;
  } finally {
    await session.endSession().catch(() => null);
  }
}

export interface AdminUserItem {
  _id: string;
  name: string;
  email: string;
  role: string;
  department?: string | null;
  permissions?: string[];
  createdAt?: string;
}

/**
 * Server Action: Retrieves the list of administrators.
 * Access restricted strictly to live DB-verified super_admin.
 */
export async function getAdminsList(): Promise<{
  success: boolean;
  data?: AdminUserItem[];
  error?: string;
}> {
  try {
    const auth = await verifySuperAdminAuth();
    if (!auth.authorized) {
      return {
        success: false,
        error: auth.error || 'Access Denied: Only super_admin can view the admins list.',
      };
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      return {
        success: false,
        error: 'Database connection is currently unavailable.',
      };
    }

    // Query active admin, super_admin, and manager accounts
    const adminRoles = [UserRole.ADMIN, UserRole.SUPER_ADMIN, UserRole.MANAGER];
    const admins = await User.find({
      role: { $in: adminRoles },
      isDeleted: { $ne: true },
    })
      .select('name email role department permissions createdAt')
      .sort({ createdAt: -1 })
      .lean();

    const sanitizedList: AdminUserItem[] = (
      admins as Array<{
        _id: unknown;
        name?: string;
        email?: string;
        role?: string;
        department?: string | null;
        permissions?: string[];
        createdAt?: Date;
      }>
    ).map((u) => ({
      _id: String(u._id),
      name: u.name || 'Admin User',
      email: u.email || '',
      role: u.role || 'admin',
      department: u.department || null,
      permissions: Array.isArray(u.permissions) ? u.permissions : [],
      createdAt: u.createdAt ? new Date(u.createdAt).toISOString() : undefined,
    }));

    return {
      success: true,
      data: sanitizedList,
    };
  } catch (err: unknown) {
    const handled = handleActionError(err);
    return {
      success: false,
      error: handled.success ? 'An unexpected error occurred. Please try again.' : handled.error,
    };
  }
}

/**
 * Server Action: Creates a new administrator (ADMIN or MANAGER) account with granular permissions.
 * Persists account creation and durable AuditLog record atomically in a MongoDB transaction.
 */
export async function createAdmin(
  data: Omit<CreateAdminInput, 'role'> & { role?: UserRole }
): Promise<{ success: boolean; error?: string }> {
  try {
    // 1. Access Control: Live check for super_admin clearance
    const auth = await verifySuperAdminAuth();
    if (!auth.authorized) {
      return {
        success: false,
        error: auth.error || 'Unauthorized: Only super_admin can create admin accounts.',
      };
    }
    if (!auth.userId || !Types.ObjectId.isValid(auth.userId)) {
      return {
        success: false,
        error: 'Unauthorized: Valid administrator identifier required for audit logging.',
      };
    }
    const actorObjectId = new Types.ObjectId(auth.userId);

    // 2. Validate input schema with Zod (strictly allows ADMIN and MANAGER only)
    const parsedResult = CreateAdminSchema.safeParse(data);
    if (!parsedResult.success) {
      const firstIssue = parsedResult.error.issues[0];
      return {
        success: false,
        error: firstIssue ? firstIssue.message : 'Invalid admin account details.',
      };
    }
    const { name, email, password, role, department, permissions } = parsedResult.data;

    // 2.5 Server-side role defense-in-depth
    if (role === (UserRole.SUPER_ADMIN as string)) {
      return {
        success: false,
        error: 'Unauthorized: Cannot create additional super_admin accounts via this interface.',
      };
    }
    if (role !== UserRole.ADMIN && role !== UserRole.MANAGER) {
      return {
        success: false,
        error: 'Only admin and manager accounts can be created via this interface.',
      };
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      return {
        success: false,
        error: 'Database connection is currently unavailable. Please try again.',
      };
    }

    // 3. Validation: If email already exists, return error: 'Admin already exists'
    const normalizedEmail = email.toLowerCase().trim();
    const existing = await User.findOne({ email: normalizedEmail })
      .select('_id email')
      .lean();

    if (existing) {
      return {
        success: false,
        error: 'Admin already exists',
      };
    }

    // 4. Hash password with bcrypt before saving to DB
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);
    const trimmedName = name.trim();
    const resolvedDepartment = role === UserRole.MANAGER ? department : null;

    // 5. Create admin account and durable AuditLog record atomically
    const txResult = await runInAdminAuditTransaction(async (session) => {
      const createdDocs = await User.create(
        [
          {
            name: trimmedName,
            email: normalizedEmail,
            password: hashedPassword,
            role,
            department: resolvedDepartment,
            permissions,
            isActive: true,
            isDeleted: false,
            deletedAt: null,
            tokenVersion: 0,
          },
        ],
        { session }
      );
      const newAdmin = createdDocs[0];
      if (!newAdmin || !newAdmin._id) {
        throw new Error('Failed to create administrator account.');
      }

      const auditDocs = await AuditLog.create(
        [
          {
            adminId: actorObjectId,
            action: 'CREATE_ADMIN',
            entity: 'User',
            entityId: new Types.ObjectId(String(newAdmin._id)),
            changes: {
              before: {},
              after: {
                name: trimmedName,
                email: normalizedEmail,
                role: newAdmin.role || role,
                department: resolvedDepartment,
                permissions,
                isActive: true,
                isDeleted: false,
              },
            },
          },
        ],
        { session }
      );
      if (!auditDocs || auditDocs.length === 0) {
        throw new Error('Failed to persist administrator creation audit log.');
      }

      return { success: true };
    });

    if (!txResult.success) {
      return txResult;
    }

    // 6. Revalidate admin management route
    revalidatePath('/admin/manage-admins');

    return {
      success: true,
    };
  } catch (err: unknown) {
    // Handle MongoDB duplicate key error (code 11000)
    if (
      err &&
      typeof err === 'object' &&
      'code' in err &&
      (err as { code: number }).code === 11000
    ) {
      return {
        success: false,
        error: 'Admin already exists',
      };
    }

    const handled = handleActionError(err);
    return {
      success: false,
      error: handled.success ? 'An unexpected error occurred. Please try again.' : handled.error,
    };
  }
}

/**
 * Server Action: Safely soft-deletes an administrator (ADMIN or MANAGER) account.
 * Never hard-deletes accounts. Revokes active sessions by setting isActive=false,
 * isDeleted=true, deletedAt=now, and incrementing tokenVersion atomically together
 * with a durable AuditLog record inside a MongoDB transaction.
 */
export async function deleteAdmin(
  adminId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    // 1. Access Control: Live check for super_admin clearance
    const auth = await verifySuperAdminAuth();
    if (!auth.authorized) {
      return {
        success: false,
        error: auth.error || 'Unauthorized: Only super_admin can delete administrator accounts.',
      };
    }
    if (!auth.userId || !Types.ObjectId.isValid(auth.userId)) {
      return {
        success: false,
        error: 'Unauthorized: Valid administrator identifier required for audit logging.',
      };
    }
    const sessionUserId = auth.userId;
    const actorObjectId = new Types.ObjectId(sessionUserId);

    // 2. Validate adminId using Zod
    const parsedResult = DeleteAdminSchema.safeParse(adminId);
    if (!parsedResult.success) {
      const issue = parsedResult.error.issues[0];
      return {
        success: false,
        error: issue ? issue.message : 'Invalid administrator ID provided.',
      };
    }
    const validAdminId = parsedResult.data;

    // Reject demo accounts or malformed ObjectIds
    if (validAdminId.startsWith('mock-')) {
      return {
        success: false,
        error: 'Demo administrator accounts cannot be deleted.',
      };
    }

    if (!Types.ObjectId.isValid(validAdminId)) {
      return {
        success: false,
        error: 'Invalid administrator ID format.',
      };
    }

    // Prevent administrators from deleting their own account
    if (sessionUserId === validAdminId) {
      return {
        success: false,
        error: 'Administrators cannot delete their own account.',
      };
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      return {
        success: false,
        error: 'Database connection is currently unavailable. Please try again.',
      };
    }

    // 3. Initial existence & role validation for clear error messages
    const targetUser = await User.findById(validAdminId)
      .select('_id email role name department permissions isActive isDeleted tokenVersion')
      .lean();
    if (!targetUser || targetUser.isDeleted) {
      return {
        success: false,
        error: 'Administrator not found.',
      };
    }

    // Role-based protection: Super Admin accounts can NEVER be deleted
    if (targetUser.role === UserRole.SUPER_ADMIN) {
      return {
        success: false,
        error: 'Super Admin accounts are permanently protected and cannot be deleted.',
      };
    }

    // Only ADMIN and MANAGER targets may be soft-deleted
    if (targetUser.role !== UserRole.ADMIN && targetUser.role !== UserRole.MANAGER) {
      return {
        success: false,
        error: 'Only admin and manager accounts can be deleted via this interface.',
      };
    }

    const targetObjectId = new Types.ObjectId(validAdminId);
    const deletedAt = new Date();

    // 4. Atomic conditional soft-delete and durable AuditLog record inside a transaction
    const txResult = await runInAdminAuditTransaction(async (session) => {
      const prevUser = await User.findOneAndUpdate(
        {
          $and: [{ _id: targetObjectId }, { _id: { $ne: actorObjectId } }],
          role: { $in: [...MANAGEABLE_ADMIN_ROLES] },
          isDeleted: { $ne: true },
        },
        {
          $set: {
            isDeleted: true,
            deletedAt,
            isActive: false,
          },
          $inc: {
            tokenVersion: 1,
          },
        },
        {
          returnDocument: 'before',
          session,
        }
      ).lean();

      if (!prevUser) {
        return {
          success: false,
          error:
            'Administrator could not be deleted because the account no longer exists or is no longer eligible.',
        };
      }

      const prevTokenVersion =
        typeof prevUser.tokenVersion === 'number' ? prevUser.tokenVersion : 0;
      const prevPermissions = Array.isArray(prevUser.permissions)
        ? prevUser.permissions
        : [];
      const prevDepartment = prevUser.department ?? null;

      const auditDocs = await AuditLog.create(
        [
          {
            adminId: actorObjectId,
            action: 'DELETE_ADMIN',
            entity: 'User',
            entityId: targetObjectId,
            changes: {
              before: {
                name: prevUser.name,
                email: prevUser.email,
                role: prevUser.role,
                department: prevDepartment,
                permissions: prevPermissions,
                isActive: prevUser.isActive !== false,
                isDeleted: Boolean(prevUser.isDeleted),
                tokenVersion: prevTokenVersion,
              },
              after: {
                name: prevUser.name,
                email: prevUser.email,
                role: prevUser.role,
                department: prevDepartment,
                permissions: prevPermissions,
                isActive: false,
                isDeleted: true,
                deletedAt: deletedAt.toISOString(),
                tokenVersion: prevTokenVersion + 1,
              },
            },
          },
        ],
        { session }
      );
      if (!auditDocs || auditDocs.length === 0) {
        throw new Error('Failed to persist administrator deletion audit log.');
      }

      return { success: true };
    });

    if (!txResult.success) {
      return txResult;
    }

    // 5. Call revalidatePath to refresh the UI
    revalidatePath('/admin/manage-admins');

    return {
      success: true,
    };
  } catch (err: unknown) {
    // Handle MongoDB CastError gracefully
    if (
      err &&
      typeof err === 'object' &&
      'name' in err &&
      (err as { name: string }).name === 'CastError'
    ) {
      return {
        success: false,
        error: 'Invalid administrator ID format.',
      };
    }

    const handled = handleActionError(err);
    return {
      success: false,
      error: handled.success ? 'An unexpected error occurred. Please try again.' : handled.error,
    };
  }
}

