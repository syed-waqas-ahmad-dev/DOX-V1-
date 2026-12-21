import { NextRequest, NextResponse } from 'next/server';
import { apiErrorResponse } from '@/lib/api-error';
import { Types } from 'mongoose';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Cart } from '@/models/Cart';
import { resolveCartIdentity, attachGuestCartCookie } from '@/lib/cart-session';

const MAX_CART_ITEM_QTY = 50;

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      userId?: unknown;
      productId?: unknown;
      size?: unknown;
      quantity?: unknown;
    };
    const providedUserId = typeof body.userId === 'string' ? body.userId : null;
    const productId = typeof body.productId === 'string' ? body.productId.trim() : '';
    const size = typeof body.size === 'string' && body.size.trim() ? body.size.trim().slice(0, 30) : undefined;
    const qty = Number(body.quantity);

    if (!productId) {
      return NextResponse.json(
        { success: false, error: 'Product ID is required' },
        { status: 400 }
      );
    }

    if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty < 0 || qty > MAX_CART_ITEM_QTY) {
      return NextResponse.json(
        { success: false, error: `Quantity must be a whole number between 0 and ${MAX_CART_ITEM_QTY}.` },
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
        message: 'Cart quantity updated (mock mode)',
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

    if (qty <= 0) {
      await Cart.deleteMany(filter);
      const res = NextResponse.json({
        success: true,
        message: 'Item removed from cart',
      });
      return attachGuestCartCookie(res, newGuestCookieId);
    }

    const updated = await Cart.findOneAndUpdate(
      filter,
      { $set: { quantity: qty } },
      { new: true }
    );

    const res = NextResponse.json({
      success: true,
      message: 'Cart quantity updated successfully',
      item: updated,
    });
    return attachGuestCartCookie(res, newGuestCookieId);
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'POST /api/cart/update',
      publicMessage: 'Failed to update cart quantity.',
    });
  }
}
