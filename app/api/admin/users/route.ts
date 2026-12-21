import { NextRequest, NextResponse } from 'next/server';
import { Types } from 'mongoose';
import { verifyElevatedAdminAuth, verifySuperAdminAuth } from '@/lib/auth-guard';
import { connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { escapeRegex } from '@/lib/sanitize';
import { executeWithOptionalTransaction } from '@/lib/services/wallet.service';
import { AuditLog } from '@/models/AuditLog';
import { User } from '@/models/User';
import { UserRole } from '@/types';

export const dynamic = 'force-dynamic';

const HEX_24_OBJECT_ID_REGEX = /^[a-fA-F0-9]{24}$/;
const ADMIN_USER_PUBLIC_SELECT =
  '_id name email phone role department permissions isActive createdAt';
const ADMIN_USER_PATCH_SELECT =
  '_id name email phone role department permissions isActive createdAt updatedAt';

function toWhitelistedUser(u: Record<string, unknown>, includeUpdatedAt = false) {
  const base = {
    _id: u._id,
    name: typeof u.name === 'string' ? u.name : '',
    email: typeof u.email === 'string' ? u.email : '',
    phone: typeof u.phone === 'string' ? u.phone : '',
    role: u.role,
    department: u.department ?? null,
    permissions: Array.isArray(u.permissions) ? u.permissions : [],
    isActive: u.isActive !== false,
    createdAt: u.createdAt,
  };
  return includeUpdatedAt ? { ...base, updatedAt: u.updatedAt } : base;
}

export async function GET(req: NextRequest) {
  try {
    const auth = await verifyElevatedAdminAuth();

    if (!auth.authorized) {
      return NextResponse.json(
        { success: false, error: auth.error || 'Access Denied: Administrative privileges required.' },
        { status: auth.userId ? 403 : 401 }
      );
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      return NextResponse.json(
        { success: false, error: 'Database service is currently unavailable.' },
        { status: 503 }
      );
    }

    const filter: Record<string, unknown> = { isDeleted: { $ne: true } };
    if (auth.role !== UserRole.SUPER_ADMIN) {
      filter.role = { $ne: UserRole.SUPER_ADMIN };
    }

    const rawSearch = req.nextUrl.searchParams.get('q');
    const escapedSearch = escapeRegex(rawSearch, 80);
    if (escapedSearch) {
      const regex = new RegExp(escapedSearch, 'i');
      filter.$or = [{ name: regex }, { email: regex }, { phone: regex }];
    }

    const users = await User.find(filter)
      .select(ADMIN_USER_PUBLIC_SELECT)
      .sort({ createdAt: -1 })
      .lean();

    const safeUsers = (users as unknown as Array<Record<string, unknown>>).map((u) =>
      toWhitelistedUser(u, false)
    );

    return NextResponse.json({
      success: true,
      data: safeUsers,
    });
  } catch (error: unknown) {
    console.error('[GET /api/admin/users] Error:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to fetch users.' },
      { status: 500 }
    );
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const auth = await verifyElevatedAdminAuth();

    if (!auth.authorized) {
      return NextResponse.json(
        { success: false, error: auth.error || 'Unauthorized: Administrative access required.' },
        { status: auth.userId ? 403 : 401 }
      );
    }

    const actorId = auth.userId ? String(auth.userId).trim() : '';
    if (!HEX_24_OBJECT_ID_REGEX.test(actorId) || !Types.ObjectId.isValid(actorId)) {
      return NextResponse.json(
        { success: false, error: 'Forbidden: Valid administrator identifier required.' },
        { status: 403 }
      );
    }

    const rawBody = await req.json().catch(() => null);
    if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
      return NextResponse.json(
        { success: false, error: 'Invalid request payload.' },
        { status: 400 }
      );
    }

    const body = rawBody as Record<string, unknown>;
    const allowedKeys = new Set(['userId', 'role', 'isActive']);
    const unexpectedKeys = Object.keys(body).filter((key) => !allowedKeys.has(key));
    if (unexpectedKeys.length > 0) {
      return NextResponse.json(
        { success: false, error: `Unsupported update field(s): ${unexpectedKeys.join(', ')}` },
        { status: 400 }
      );
    }

    const rawUserId = typeof body.userId === 'string' ? body.userId.trim() : '';
    const role = typeof body.role === 'string' ? (body.role.trim() as UserRole) : undefined;
    const hasRoleField = body.role !== undefined;
    const isActive = body.isActive;

    if (!HEX_24_OBJECT_ID_REGEX.test(rawUserId) || !Types.ObjectId.isValid(rawUserId)) {
      return NextResponse.json(
        { success: false, error: 'A valid user ID is required.' },
        { status: 400 }
      );
    }

    if (actorId === rawUserId) {
      return NextResponse.json(
        { success: false, error: 'Forbidden: You cannot modify your own administrative role or active status.' },
        { status: 403 }
      );
    }

    // Role elevation / modification is strictly restricted to SUPER_ADMIN (live check)
    if (hasRoleField) {
      const superAdminAuth = await verifySuperAdminAuth();
      if (!superAdminAuth.authorized) {
        return NextResponse.json(
          { success: false, error: 'Forbidden: Only Super Administrators can modify user roles.' },
          { status: 403 }
        );
      }

      if (!role || !Object.values(UserRole).includes(role)) {
        return NextResponse.json(
          { success: false, error: 'Invalid user role requested.' },
          { status: 400 }
        );
      }

      if (role === UserRole.SUPER_ADMIN) {
        return NextResponse.json(
          { success: false, error: 'Forbidden: Super Admin role cannot be assigned via this endpoint.' },
          { status: 403 }
        );
      }
    }

    if (isActive !== undefined && typeof isActive !== 'boolean') {
      return NextResponse.json(
        { success: false, error: 'Invalid active status flag.' },
        { status: 400 }
      );
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      return NextResponse.json(
        { success: false, error: 'Database connection is unavailable.' },
        { status: 503 }
      );
    }

    const targetUser = await User.findById(rawUserId)
      .select('_id role department permissions isActive isDeleted')
      .lean();
    if (!targetUser || targetUser.isDeleted) {
      return NextResponse.json(
        { success: false, error: 'Target user not found.' },
        { status: 404 }
      );
    }

    // Regular ADMIN may manage CUSTOMER, MANAGER, RIDER only; ADMIN and SUPER_ADMIN targets require SUPER_ADMIN
    if (
      (targetUser.role === UserRole.SUPER_ADMIN || targetUser.role === UserRole.ADMIN) &&
      auth.role !== UserRole.SUPER_ADMIN
    ) {
      return NextResponse.json(
        { success: false, error: 'Forbidden: Only Super Administrators can modify Admin or Super Admin accounts.' },
        { status: 403 }
      );
    }

    const allowedAdminTargets = new Set<string>([
      UserRole.CUSTOMER,
      UserRole.MANAGER,
      UserRole.RIDER,
    ]);
    if (auth.role !== UserRole.SUPER_ADMIN && !allowedAdminTargets.has(targetUser.role)) {
      return NextResponse.json(
        { success: false, error: 'Forbidden: Insufficient privileges to modify this account.' },
        { status: 403 }
      );
    }

    // Protect Super Admin accounts from being demoted or deactivated
    if (
      targetUser.role === UserRole.SUPER_ADMIN &&
      ((role && role !== UserRole.SUPER_ADMIN) || isActive === false)
    ) {
      return NextResponse.json(
        { success: false, error: 'Super Admin accounts cannot be demoted or deactivated via this endpoint.' },
        { status: 403 }
      );
    }

    const setData: Record<string, unknown> = {};
    if (role) {
      setData.role = role;
      if (targetUser.role === UserRole.MANAGER && role !== UserRole.MANAGER) {
        setData.department = null;
        setData.permissions = [];
      }
    }
    if (typeof isActive === 'boolean') setData.isActive = isActive;

    if (Object.keys(setData).length === 0) {
      return NextResponse.json(
        { success: false, error: 'No valid update fields supplied.' },
        { status: 400 }
      );
    }

    const isProduction = process.env.NODE_ENV === 'production';
    const adminObjectId = new Types.ObjectId(actorId);
    const targetObjectId = new Types.ObjectId(rawUserId);

    const beforeSnapshot = {
      role: targetUser.role,
      department: targetUser.department ?? null,
      permissions: Array.isArray(targetUser.permissions) ? [...targetUser.permissions] : [],
      isActive: targetUser.isActive !== false,
    };

    const txResult = await executeWithOptionalTransaction(
      async (activeSession) => {
        if (isProduction && !activeSession) {
          throw new Error('MongoDB ACID transaction session is required for user updates in production.');
        }

        const updated = await User.findOneAndUpdate(
          {
            _id: targetObjectId,
            role: targetUser.role,
            isDeleted: { $ne: true },
          },
          {
            $set: setData,
            $inc: { tokenVersion: 1 },
          },
          {
            returnDocument: 'after',
            session: activeSession || undefined,
          }
        )
          .select(ADMIN_USER_PATCH_SELECT)
          .lean();

        if (!updated) {
          return {
            success: false as const,
            status: 409 as const,
            error: 'Target user state changed concurrently. Please refresh and try again.',
          };
        }

        const afterSnapshot = {
          role: updated.role,
          department: updated.department ?? null,
          permissions: Array.isArray(updated.permissions) ? [...updated.permissions] : [],
          isActive: updated.isActive !== false,
          tokenVersionBumped: true,
        };

        const actionName =
          role && typeof isActive === 'boolean'
            ? 'ADMIN_USER_ROLE_AND_STATUS_UPDATE'
            : role
              ? 'ADMIN_USER_ROLE_UPDATE'
              : 'ADMIN_USER_STATUS_UPDATE';

        try {
          const auditDocs = await AuditLog.create(
            [
              {
                adminId: adminObjectId,
                action: actionName,
                entity: 'User',
                entityId: targetObjectId,
                changes: {
                  before: beforeSnapshot,
                  after: afterSnapshot,
                },
              },
            ],
            activeSession ? { session: activeSession } : {}
          );

          if (!auditDocs || auditDocs.length === 0) {
            throw new Error('Failed to persist user update audit log.');
          }
        } catch (auditErr) {
          // Non-production standalone fallback: revert user mutation so changes never persist without audit log
          if (!activeSession) {
            try {
              await User.findByIdAndUpdate(targetObjectId, {
                $set: beforeSnapshot,
                $inc: { tokenVersion: 1 },
              });
            } catch {
              // Ignore rollback failure and propagate audit error
            }
          }
          throw auditErr;
        }

        return {
          success: true as const,
          status: 200 as const,
          data: toWhitelistedUser(updated as unknown as Record<string, unknown>, true),
        };
      },
      { allowStandaloneFallback: !isProduction }
    );

    if (!txResult.success) {
      return NextResponse.json(
        { success: false, error: txResult.error },
        { status: txResult.status }
      );
    }

    return NextResponse.json({ success: true, data: txResult.data });
  } catch (error: unknown) {
    console.error('[PATCH /api/admin/users] Error:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to update user.' },
      { status: 500 }
    );
  }
}
