/**
 * @file app/api/notifications/send/route.ts
 * @description API route for Admin to dispatch in-app notifications (Single Customer or All Customers).
 * Enforces live database-verified administrative clearance, safe link sanitization,
 * target validation, and fail-closed persistence.
 * Strict TypeScript: ZERO `any`.
 */

import { NextRequest, NextResponse } from 'next/server';
import { Types } from 'mongoose';
import { verifyElevatedAdminAuth } from '@/lib/auth-guard';
import { apiErrorResponse } from '@/lib/api-error';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { sanitizeSafeLinkUrl, stripHtml } from '@/lib/sanitize';
import { Notification } from '@/models/Notification';
import { User } from '@/models/User';
import { NotificationType } from '@/types';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const auth = await verifyElevatedAdminAuth();
    if (!auth.authorized) {
      return NextResponse.json(
        {
          success: false,
          error: auth.error || (auth.userId ? 'Forbidden: Administrative privileges required.' : 'Unauthorized: Authentication required.'),
        },
        { status: auth.userId ? 403 : 401 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as {
      target?: unknown;
      userId?: unknown;
      title?: unknown;
      message?: unknown;
      type?: unknown;
      link?: unknown;
    };

    const target = body.target === 'all' ? 'all' : 'single';
    const userId = typeof body.userId === 'string' ? body.userId.trim() : '';
    const title = stripHtml(body.title).slice(0, 150);
    const message = stripHtml(body.message).slice(0, 2000);
    const type = typeof body.type === 'string' ? body.type : 'promotion';

    if (!title || !message) {
      return NextResponse.json(
        { success: false, error: 'Both title and message are required' },
        { status: 400 }
      );
    }

    const linkCheck = sanitizeSafeLinkUrl(body.link);
    if (!linkCheck.valid) {
      return NextResponse.json(
        { success: false, error: linkCheck.error || 'Invalid notification link URL.' },
        { status: 400 }
      );
    }

    await connectToDatabase();
    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return NextResponse.json(
          { success: false, error: 'Database connection unavailable.' },
          { status: 503 }
        );
      }
      return NextResponse.json({
        success: true,
        message: 'Notification dispatched (mock mode)',
        count: target === 'all' ? 10 : 1,
      });
    }

    const notifType = Object.values(NotificationType).includes(type as NotificationType)
      ? (type as NotificationType)
      : NotificationType.PROMOTION;

    if (target === 'all') {
      const users = await User.find({ isActive: { $ne: false }, isDeleted: { $ne: true } })
        .select('_id')
        .lean();
      const targetLink = linkCheck.sanitized || '/shop';

      if (users.length > 0) {
        const docs = users.map((u) => ({
          userId: u._id.toString(),
          title,
          message,
          type: notifType,
          link: targetLink,
          isRead: false,
          createdAt: new Date(),
        }));
        docs.push({
          userId: 'all',
          title,
          message,
          type: notifType,
          link: targetLink,
          isRead: false,
          createdAt: new Date(),
        });
        await Notification.insertMany(docs);
        return NextResponse.json({
          success: true,
          message: `Dispatched to ${docs.length} recipients`,
          count: docs.length,
        });
      }

      const doc = await Notification.create({
        userId: 'all',
        title,
        message,
        type: notifType,
        link: targetLink,
        isRead: false,
        createdAt: new Date(),
      });
      return NextResponse.json({
        success: true,
        message: 'Broadcast notification created for all customers',
        notification: doc,
        count: 1,
      });
    }

    if (!userId || !Types.ObjectId.isValid(userId)) {
      return NextResponse.json(
        { success: false, error: 'A valid Customer / User ID is required for single target' },
        { status: 400 }
      );
    }

    const recipient = await User.findOne({
      _id: userId,
      isDeleted: { $ne: true },
      isActive: { $ne: false },
    })
      .select('_id')
      .lean();

    if (!recipient) {
      return NextResponse.json(
        { success: false, error: 'Target customer account not found or inactive.' },
        { status: 404 }
      );
    }

    const doc = await Notification.create({
      userId: recipient._id.toString(),
      title,
      message,
      type: notifType,
      link: linkCheck.sanitized || '/dashboard/orders',
      isRead: false,
      createdAt: new Date(),
    });

    return NextResponse.json({
      success: true,
      message: 'Notification sent successfully to customer',
      notification: doc,
      count: 1,
    });
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'POST /api/notifications/send',
      publicMessage: 'Failed to send notification.',
    });
  }
}
