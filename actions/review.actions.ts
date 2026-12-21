'use server';

/**
 * @file actions/review.actions.ts
 * @description Server actions for product ratings and verified reviews.
 * Verifies genuine delivered purchases before publishing reviews and enforces
 * authenticated single-vote helpfulness tracking.
 * Strict TypeScript: ZERO `any`.
 */

import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Review } from '@/models/Review';
import { Order } from '@/models/Order';
import { createReviewSchema, type CreateReviewInput } from '@/lib/validators';
import { sanitizeUserComment, stripHtml } from '@/lib/sanitize';
import { successResponse, errorResponse, type ActionResult } from '@/lib/response';
import { handleActionError } from '@/lib/error-handler';
import { Types } from 'mongoose';
import { MockDb } from '@/lib/db/mock-store';
import { OrderStatus, type IReview } from '@/types';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';

function sanitizeImageUrls(images: string[] | undefined): { valid: boolean; urls: string[]; error?: string } {
  if (!Array.isArray(images)) return { valid: true, urls: [] };
  if (images.length > 6) {
    return { valid: false, urls: [], error: 'Maximum 6 images are allowed.' };
  }
  const clean: string[] = [];
  for (const raw of images) {
    if (typeof raw !== 'string') {
      return { valid: false, urls: [], error: 'Invalid image URL format.' };
    }
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol !== 'https:') {
        return { valid: false, urls: [], error: 'Only secure HTTPS image URLs are allowed.' };
      }
      clean.push(parsed.toString());
    } catch {
      return { valid: false, urls: [], error: 'Invalid image URL provided.' };
    }
  }
  return { valid: true, urls: clean };
}

export async function createReviewAction(
  userId: string,
  input: CreateReviewInput
): Promise<ActionResult<IReview>> {
  try {
    let session = null;
    try {
      session = await getServerSession(authOptions);
    } catch {
      session = null;
    }

    if (!session?.user?.id || session.user.revoked) {
      return errorResponse('Unauthenticated: Please sign in to submit a review.');
    }

    if (userId !== session.user.id) {
      return errorResponse('Unauthorized: Session user mismatch.');
    }

    const validated = createReviewSchema.parse(input);
    const cleanTitle = validated.title ? stripHtml(validated.title).slice(0, 100) : undefined;
    const cleanComment = sanitizeUserComment(validated.comment);
    if (cleanComment.length < 5) {
      return errorResponse('Comment must contain at least 5 readable characters.');
    }

    const imgCheck = sanitizeImageUrls(validated.images);
    if (!imgCheck.valid) {
      return errorResponse(imgCheck.error || 'Invalid review image URLs.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Please try again later.');
      }
      const newRev = MockDb.addReview({
        userId: new Types.ObjectId('660e1234567890abcdef1000'),
        productId: new Types.ObjectId(validated.productId.length === 24 ? validated.productId : undefined),
        orderId: new Types.ObjectId(validated.orderId.length === 24 ? validated.orderId : undefined),
        rating: validated.rating,
        title: cleanTitle,
        comment: cleanComment,
        images: imgCheck.urls,
        isVerifiedPurchase: true,
        isApproved: true,
      });
      return successResponse(newRev as unknown as IReview, 'Thank you! Your review has been published.');
    }

    if (
      !Types.ObjectId.isValid(userId) ||
      !Types.ObjectId.isValid(validated.productId) ||
      !Types.ObjectId.isValid(validated.orderId)
    ) {
      return errorResponse('Invalid identifier format for product, order, or user.');
    }

    const userObjId = new Types.ObjectId(userId);
    const productObjId = new Types.ObjectId(validated.productId);
    const orderObjId = new Types.ObjectId(validated.orderId);

    // Verify genuine delivered purchase for this user and product
    const deliveredOrder = await Order.findOne({
      _id: orderObjId,
      userId: userObjId,
      status: OrderStatus.DELIVERED,
      'orderItems.productId': productObjId,
    })
      .select('_id')
      .lean();

    if (!deliveredOrder) {
      return errorResponse('Only verified buyers whose order has been delivered can review this product.');
    }

    // Check if user already reviewed this order item
    const existing = await Review.findOne({
      userId: userObjId,
      productId: productObjId,
      orderId: orderObjId,
    });

    if (existing) {
      return errorResponse('You have already submitted a review for this purchase.');
    }

    const newReview = await Review.create({
      userId: userObjId,
      productId: productObjId,
      orderId: orderObjId,
      rating: validated.rating,
      title: cleanTitle,
      comment: cleanComment,
      images: imgCheck.urls,
      isVerifiedPurchase: true,
      isApproved: true,
    });

    return successResponse(JSON.parse(JSON.stringify(newReview)), 'Thank you! Your review has been published.');
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function getProductReviews(productId: string): Promise<ActionResult<IReview[]>> {
  try {
    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Please try again later.');
      }
      return successResponse(MockDb.getReviews(productId));
    }

    if (!Types.ObjectId.isValid(productId)) {
      return errorResponse('Invalid product identifier.');
    }

    const reviews = await Review.find({
      productId: new Types.ObjectId(productId),
      isApproved: true,
    })
      .sort({ createdAt: -1 })
      .populate('userId', 'name image')
      .lean();

    return successResponse(JSON.parse(JSON.stringify(reviews)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function markReviewHelpful(reviewId: string): Promise<ActionResult<{ helpfulCount: number }>> {
  try {
    let session = null;
    try {
      session = await getServerSession(authOptions);
    } catch {
      session = null;
    }

    if (!session?.user?.id || session.user.revoked) {
      return errorResponse('Unauthenticated: Please sign in to vote on reviews.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Please try again later.');
      }
      return successResponse({ helpfulCount: 1 });
    }

    if (!Types.ObjectId.isValid(reviewId) || !Types.ObjectId.isValid(session.user.id)) {
      return errorResponse('Invalid review or user identifier.');
    }

    const voterId = new Types.ObjectId(session.user.id);
    const updated = await Review.findOneAndUpdate(
      {
        _id: new Types.ObjectId(reviewId),
        helpfulVoters: { $ne: voterId },
      },
      {
        $addToSet: { helpfulVoters: voterId },
        $inc: { helpfulCount: 1 },
      },
      { new: true }
    );

    if (!updated) {
      const exists = await Review.findById(reviewId).select('helpfulCount').lean();
      if (!exists) {
        return errorResponse('Review not found.');
      }
      return errorResponse('You have already marked this review as helpful.');
    }

    return successResponse({ helpfulCount: updated.helpfulCount || 0 });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}
