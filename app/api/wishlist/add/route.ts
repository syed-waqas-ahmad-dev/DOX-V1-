import { NextRequest, NextResponse } from 'next/server';
import { apiErrorResponse } from '@/lib/api-error';
import { Types } from 'mongoose';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Product } from '@/models/Product';
import { Wishlist } from '@/models/Wishlist';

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
        { success: false, error: 'Unauthorized: Authentication required to manage wishlist.' },
        { status: 401 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as { productId?: unknown };
    const productId = typeof body.productId === 'string' ? body.productId.trim() : '';
    const userId = session.user.id;

    if (!productId) {
      return NextResponse.json(
        { success: false, error: 'Product ID is required' },
        { status: 400 }
      );
    }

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
        message: 'Saved to wishlist (mock mode)',
        item: { userId, productId, createdAt: new Date() },
      });
    }

    if (!Types.ObjectId.isValid(productId)) {
      return NextResponse.json(
        { success: false, error: 'Invalid product ID format.' },
        { status: 400 }
      );
    }

    const productExists = await Product.findOne({
      _id: productId,
      isDeleted: { $ne: true },
      isActive: true,
    })
      .select('_id')
      .lean();

    if (!productExists) {
      return NextResponse.json(
        { success: false, error: 'Product not found or currently unavailable.' },
        { status: 404 }
      );
    }

    const item = await Wishlist.findOneAndUpdate(
      { userId, productId },
      { userId, productId, createdAt: new Date() },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    return NextResponse.json({
      success: true,
      message: 'Item added to wishlist successfully',
      item,
    });
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'POST /api/wishlist/add',
      publicMessage: 'Failed to add item to wishlist.',
    });
  }
}
