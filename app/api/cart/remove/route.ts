import { NextRequest, NextResponse } from 'next/server';
import { apiErrorResponse } from '@/lib/api-error';
import { Types } from 'mongoose';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Cart } from '@/models/Cart';
import { resolveCartIdentity, attachGuestCartCookie } from '@/lib/cart-session';

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      userId?: unknown;
      productId?: unknown;
      size?: unknown;
    };
    const providedUserId = typeof body.userId === 'string' ? body.userId : null;
    const productId = typeof body.productId === 'string' ? body.productId.trim() : '';
    const size = typeof body.size === 'string' && body.size.trim() ? body.size.trim().slice(0, 30) : undefined;

    if (!productId) {
      return NextResponse.json(
        { success: false, error: 'Product ID is required' },
        { status: 400 }
      );
    }

    const { userId, newGuestCookieId, unauthorizedResponse } = await resolveCartIdentity(req, providedUserId);
    if (unauthorizedResponse) return unauthorizedResponse;

    await connectToDatabase();
    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return NextResponse.json(
          { success: false, error: 'Database connection unavailable.' },
          { status: 503 }
        );
      }
      const res = NextResponse.json({
        success: true,
        message: 'Removed from cart (mock mode)',
      });
      return attachGuestCartCookie(res, newGuestCookieId);
    }

    if (!Types.ObjectId.isValid(productId)) {
      return NextResponse.json(
        { success: false, error: 'Invalid product ID format.' },
        { status: 400 }
      );
    }

    const filter: Record<string, unknown> = { userId, productId };
    if (size) {
      filter.size = size;
    }

    await Cart.deleteMany(filter);

    const res = NextResponse.json({
      success: true,
      message: 'Item removed from cart successfully',
    });
    return attachGuestCartCookie(res, newGuestCookieId);
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'POST /api/cart/remove',
      publicMessage: 'Failed to remove item from cart.',
    });
  }
}
