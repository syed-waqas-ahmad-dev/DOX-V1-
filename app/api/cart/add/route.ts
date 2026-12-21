import { NextRequest, NextResponse } from 'next/server';
import { apiErrorResponse } from '@/lib/api-error';
import { Types } from 'mongoose';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Cart } from '@/models/Cart';
import { Product } from '@/models/Product';
import { resolveCartIdentity, attachGuestCartCookie } from '@/lib/cart-session';

const MAX_CART_ITEM_QTY = 50;

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as {
      userId?: unknown;
      productId?: unknown;
      quantity?: unknown;
      size?: unknown;
      color?: unknown;
    };

    const providedUserId = typeof body.userId === 'string' ? body.userId : null;
    const productId = typeof body.productId === 'string' ? body.productId.trim() : '';
    const size = typeof body.size === 'string' && body.size.trim() ? body.size.trim().slice(0, 30) : '41';
    const color = typeof body.color === 'string' && body.color.trim() ? body.color.trim().slice(0, 40) : 'Standard';
    const rawQty = body.quantity === undefined ? 1 : Number(body.quantity);

    if (!productId) {
      return NextResponse.json(
        { success: false, error: 'Product ID is required' },
        { status: 400 }
      );
    }

    if (!Number.isFinite(rawQty) || !Number.isInteger(rawQty) || rawQty < 1 || rawQty > MAX_CART_ITEM_QTY) {
      return NextResponse.json(
        { success: false, error: `Quantity must be a whole number between 1 and ${MAX_CART_ITEM_QTY}.` },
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
        message: 'Added to cart (mock mode)',
        item: { userId, productId, quantity: rawQty, size, color, createdAt: new Date() },
      });
      return attachGuestCartCookie(res, newGuestCookieId);
    }

    if (!Types.ObjectId.isValid(productId)) {
      return NextResponse.json(
        { success: false, error: 'Invalid product ID format.' },
        { status: 400 }
      );
    }

    const activeProduct = await Product.findOne({
      _id: productId,
      isDeleted: { $ne: true },
      isActive: true,
    })
      .select('_id')
      .lean();

    if (!activeProduct) {
      return NextResponse.json(
        { success: false, error: 'Product not found or currently unavailable.' },
        { status: 404 }
      );
    }

    const existing = await Cart.findOne({ userId, productId, size });
    let item;
    if (existing) {
      const nextQty = Math.min(MAX_CART_ITEM_QTY, Number(existing.quantity || 0) + rawQty);
      existing.quantity = nextQty;
      item = await existing.save();
    } else {
      item = await Cart.create({
        userId,
        productId,
        quantity: rawQty,
        size,
        color,
        createdAt: new Date(),
      });
    }

    const res = NextResponse.json({
      success: true,
      message: 'Item added to cart successfully',
      item,
    });
    return attachGuestCartCookie(res, newGuestCookieId);
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'POST /api/cart/add',
      publicMessage: 'Failed to add item to cart.',
    });
  }
}
