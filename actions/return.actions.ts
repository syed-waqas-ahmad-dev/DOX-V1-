'use server';

/**
 * @file actions/return.actions.ts
 * @description Server actions for 7-Day Size Exchange and Return Merchandise Authorizations (RMA).
 * Enforces delivered-order eligibility, 7-day return window, duplicate return blocking,
 * and verified email ownership for guest orders.
 * Strict TypeScript: ZERO `any`.
 */

import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { ReturnRequest } from '@/models/ReturnRequest';
import { Order } from '@/models/Order';
import { successResponse, errorResponse, type ActionResult } from '@/lib/response';
import { handleActionError } from '@/lib/error-handler';
import { sanitizeUserComment } from '@/lib/sanitize';
import {
  ReturnReason,
  ReturnStatus,
  PaymentMethod,
  OrderStatus,
  Department,
  UserRole,
  type IReturnRequest,
  type CreateReturnInput,
} from '@/types';
import crypto from 'node:crypto';
import { Types } from 'mongoose';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { verifyDepartmentAuth, verifyElevatedAdminAuth } from '@/lib/auth-guard';

const RETURN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

declare global {
  var __oxMockReturns: IReturnRequest[] | undefined;
}

const mockReturns: IReturnRequest[] = global.__oxMockReturns ?? [
  {
    _id: new Types.ObjectId(),
    orderId: new Types.ObjectId('660e1234567890abcdef1234'),
    userId: new Types.ObjectId('660e1234567890abcdef1000'),
    orderItemId: new Types.ObjectId('660e1234567890abcdef0001'),
    reason: ReturnReason.SIZE_ISSUE,
    description: 'Need 1 size larger (43)',
    images: [],
    status: ReturnStatus.APPROVED,
    refundAmount: 0,
    refundMethod: PaymentMethod.COD,
    adminNotes: 'Free doorstep pickup arranged via TCS Express (RMA-2026-8812)',
    createdAt: new Date(),
    updatedAt: new Date(),
  },
];

if (!global.__oxMockReturns) {
  global.__oxMockReturns = mockReturns;
}

function validateReturnImageUrls(images?: string[]): { valid: boolean; urls: string[]; error?: string } {
  if (!Array.isArray(images)) return { valid: true, urls: [] };
  if (images.length > 6) {
    return { valid: false, urls: [], error: 'Maximum 6 evidence images are allowed.' };
  }
  const clean: string[] = [];
  for (const raw of images) {
    if (typeof raw !== 'string') {
      return { valid: false, urls: [], error: 'Invalid return image URL.' };
    }
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== 'https:') {
        return { valid: false, urls: [], error: 'Only secure HTTPS image URLs are allowed.' };
      }
      clean.push(parsed.toString());
    } catch {
      return { valid: false, urls: [], error: 'Invalid return image URL.' };
    }
  }
  return { valid: true, urls: clean };
}

export async function createReturnRequest(
  input: CreateReturnInput
): Promise<ActionResult<{ rmaNumber: string; status: string }>> {
  try {
    let session = null;
    try {
      session = await getServerSession(authOptions);
    } catch {
      session = null;
    }

    const sessionUser = session?.user as
      | { id?: string; email?: string; role?: string; isEmailVerified?: boolean; revoked?: boolean }
      | undefined;

    const cleanSessionUserId = typeof sessionUser?.id === 'string' ? sessionUser.id.trim() : '';
    if (!sessionUser || sessionUser.revoked || !cleanSessionUserId || !Types.ObjectId.isValid(cleanSessionUserId)) {
      return errorResponse('Unauthenticated: Please sign in to submit a return request.');
    }

    const imgCheck = validateReturnImageUrls(input.images);
    if (!imgCheck.valid) {
      return errorResponse(imgCheck.error || 'Invalid return image URLs.');
    }

    const cleanDescription = sanitizeUserComment(
      input.detailedReason || input.comments || 'Customer return request'
    );

    await connectToDatabase();

    const randomCode = crypto.randomBytes(4).toString('hex').toUpperCase();
    const rmaNumber = `RMA-${new Date().getFullYear()}-${randomCode}`;

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot submit return request.');
      }
      const newReturn: IReturnRequest = {
        _id: new Types.ObjectId(),
        orderId: new Types.ObjectId(),
        userId: new Types.ObjectId(cleanSessionUserId),
        orderItemId: new Types.ObjectId(),
        reason: input.reason,
        description: cleanDescription || 'Size exchange request',
        images: imgCheck.urls,
        status: ReturnStatus.APPROVED,
        refundAmount: 0,
        refundMethod: PaymentMethod.COD,
        adminNotes: `Pre-approved 7-day hassle-free size exchange (${rmaNumber})`,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      mockReturns.unshift(newReturn);

      return successResponse({
        rmaNumber,
        status: 'Approved',
      });
    }

    const order = await Order.findOne({ orderNumber: input.orderNumber.trim().toUpperCase() });
    if (!order) {
      return errorResponse(`Order "${input.orderNumber}" not found. Please verify your invoice receipt.`);
    }

    // Verify ownership or live-verified elevated admin clearance
    const orderUserId = order.userId?.toString();
    const orderGuestEmail = order.guestEmail?.toLowerCase().trim();
    const sessionEmail = sessionUser?.email?.toLowerCase().trim();

    const ownsRegisteredOrder = Boolean(orderUserId && orderUserId === cleanSessionUserId);
    const ownsGuestOrder = Boolean(
      !orderUserId &&
        orderGuestEmail &&
        sessionUser.isEmailVerified &&
        sessionEmail === orderGuestEmail
    );

    if (!ownsRegisteredOrder && !ownsGuestOrder) {
      const elevatedAuth = await verifyElevatedAdminAuth();
      if (!elevatedAuth.authorized) {
        return errorResponse('Unauthorized: You do not have permission to request a return for this order.');
      }
    }

    // Enforce delivered status and 7-day return window
    if (order.status !== OrderStatus.DELIVERED) {
      return errorResponse('Returns and exchanges can only be requested after the order has been delivered.');
    }

    const deliveryAnchor = order.deliveredAt ? new Date(order.deliveredAt) : new Date(order.updatedAt);
    if (Date.now() - deliveryAnchor.getTime() > RETURN_WINDOW_MS) {
      return errorResponse('The 7-day return and exchange window for this order has expired.');
    }

    // Prevent duplicate active/processed returns on the same order
    const duplicateReturn = await ReturnRequest.findOne({
      orderId: order._id,
      status: { $ne: ReturnStatus.REJECTED },
    })
      .select('_id')
      .lean();

    if (duplicateReturn) {
      return errorResponse('A return or exchange request has already been submitted for this order.');
    }

    const firstItem = order.orderItems[0];
    const returnOwnerUserId =
      order.userId || (ownsGuestOrder ? new Types.ObjectId(cleanSessionUserId) : null);
    const created = await ReturnRequest.create({
      orderId: order._id,
      userId: returnOwnerUserId,
      orderItemId: firstItem ? firstItem._id : new Types.ObjectId(),
      reason: input.reason,
      description: cleanDescription || 'Customer return request',
      images: imgCheck.urls,
      status: ReturnStatus.PENDING,
      refundAmount: order.totalAmount,
      refundMethod: order.paymentMethod,
      adminNotes: `RMA: ${rmaNumber}`,
    });

    return successResponse({
      rmaNumber,
      status: created.status,
    });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function getUserReturns(): Promise<ActionResult<IReturnRequest[]>> {
  try {
    const auth = await verifyDepartmentAuth({
      requiredDepartment: Department.RETURNS,
      requiredPermission: 'returns:read',
    });

    // Path A: Authorized Admin or Returns Manager (Full View)
    if (auth.authorized) {
      await connectToDatabase();
      if (!isDatabaseConnected()) {
        if (!canUseMockDatabase()) {
          return errorResponse('Database connection unavailable.');
        }
        return successResponse(mockReturns);
      }
      const returns = await ReturnRequest.find({}).sort({ createdAt: -1 }).lean();
      return successResponse(JSON.parse(JSON.stringify(returns)));
    }

    // Path B: Authenticated Non-Returns Account (Self View Only — own purchases)
    if (auth.role && auth.role !== UserRole.RIDER && auth.userId) {
      await connectToDatabase();
      if (!isDatabaseConnected()) {
        if (!canUseMockDatabase()) {
          return errorResponse('Database connection unavailable.');
        }
        return successResponse(mockReturns.filter((r) => r.userId?.toString() === auth.userId));
      }
      if (!Types.ObjectId.isValid(auth.userId)) {
        return errorResponse('Invalid user identifier.');
      }
      const returns = await ReturnRequest.find({ userId: new Types.ObjectId(auth.userId) })
        .sort({ createdAt: -1 })
        .lean();
      return successResponse(JSON.parse(JSON.stringify(returns)));
    }

    // Path C: Deny (Unauthenticated or Riders)
    return errorResponse(auth.error || 'Unauthorized: You do not have permission to view return requests.');
  } catch (error: unknown) {
    return handleActionError(error);
  }
}
