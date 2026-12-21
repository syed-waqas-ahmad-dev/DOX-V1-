import { NextRequest, NextResponse } from 'next/server';
import { apiErrorResponse } from '@/lib/api-error';
import { Types } from 'mongoose';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Notification } from '@/models/Notification';

export async function POST(req: NextRequest) {
  try {
    let session = null;
    try {
      session = await getServerSession(authOptions);
    } catch {
      session = null;
    }

    if (!session?.user?.id || session.user.revoked) {
      return NextResponse.json(
        { success: false, error: 'Unauthorized: Authentication required to mark notifications as read.' },
        { status: 401 }
      );
    }

    const userId = session.user.id;
    const body = (await req.json().catch(() => ({}))) as {
      notificationId?: unknown;
      all?: unknown;
    };
    const notificationId = typeof body.notificationId === 'string' ? body.notificationId.trim() : '';
    const all = body.all === true;

    await connectToDatabase();
    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return NextResponse.json(
          { success: false, error: 'Database connection unavailable.' },
          { status: 503 }
        );
      }
      return NextResponse.json({
        success: true,
        message: 'Marked read (mock mode)',
      });
    }

    if (all) {
      await Notification.updateMany({ userId }, { $set: { isRead: true } });
      await Notification.updateMany({ userId: 'all' }, { $addToSet: { readBy: userId } });
      return NextResponse.json({
        success: true,
        message: 'All notifications marked as read',
      });
    }

    if (notificationId) {
      if (!Types.ObjectId.isValid(notificationId)) {
        return NextResponse.json(
          { success: false, error: 'Invalid notification ID format.' },
          { status: 400 }
        );
      }

      const target = await Notification.findOne({
        _id: notificationId,
        $or: [{ userId }, { userId: 'all' }],
      });

      if (!target) {
        return NextResponse.json(
          { success: false, error: 'Notification not found or access denied.' },
          { status: 404 }
        );
      }

      if (target.userId === 'all') {
        await Notification.updateOne(
          { _id: notificationId },
          { $addToSet: { readBy: userId } }
        );
      } else {
        await Notification.updateOne(
          { _id: notificationId, userId },
          { $set: { isRead: true } }
        );
      }

      return NextResponse.json({
        success: true,
        message: 'Notification marked as read',
      });
    }

    return NextResponse.json(
      { success: false, error: 'Provide notificationId or all: true' },
      { status: 400 }
    );
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'POST /api/notifications/mark-read',
      publicMessage: 'Failed to mark notification as read.',
    });
  }
}
