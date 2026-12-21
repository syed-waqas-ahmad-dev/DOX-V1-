import { NextRequest, NextResponse } from 'next/server';
import { apiErrorResponse } from '@/lib/api-error';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Notification } from '@/models/Notification';

async function loadNotificationsForCaller() {
  let session = null;
  try {
    session = await getServerSession(authOptions);
  } catch {
    session = null;
  }

  const authenticatedUserId =
    session?.user?.id && !session.user.revoked ? session.user.id : null;

  await connectToDatabase();
  if (!isDatabaseConnected()) {
    if (!canUseMockDatabase()) {
      return NextResponse.json(
        { success: false, notifications: [], unreadCount: 0, error: 'Database connection unavailable.' },
        { status: 503 }
      );
    }

    return NextResponse.json({
      success: true,
      notifications: [
        {
          _id: 'mock-notif-1',
          userId: authenticatedUserId || 'all',
          title: 'Welcome to OX Shoes Pakistan 🎉',
          message: 'Nationwide Cash on Delivery with open-box delivery inspection available on all orders.',
          type: 'promotion',
          isRead: false,
          createdAt: new Date(),
        },
      ],
      unreadCount: 1,
    });
  }

  const filter: Record<string, unknown> = authenticatedUserId
    ? { $or: [{ userId: authenticatedUserId }, { userId: 'all' }] }
    : { userId: 'all' };

  const rawNotifications = await Notification.find(filter)
    .sort({ createdAt: -1 })
    .limit(50)
    .lean();

  const notifications = rawNotifications.map((n) => {
    const isReadForUser =
      n.userId === 'all'
        ? Boolean(
            authenticatedUserId &&
              Array.isArray(n.readBy) &&
              n.readBy.some((id) => String(id) === String(authenticatedUserId))
          )
        : Boolean(n.isRead);
    return {
      ...n,
      isRead: isReadForUser,
    };
  });

  const unreadCount = notifications.filter((n) => !n.isRead).length;

  return NextResponse.json({
    success: true,
    notifications,
    unreadCount,
  });
}

export async function GET(_req: NextRequest) {
  try {
    return await loadNotificationsForCaller();
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'GET /api/notifications/list',
      publicMessage: 'Failed to retrieve notifications.',
    });
  }
}

export async function POST(_req: NextRequest) {
  try {
    return await loadNotificationsForCaller();
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'POST /api/notifications/list',
      publicMessage: 'Failed to retrieve notifications.',
    });
  }
}
