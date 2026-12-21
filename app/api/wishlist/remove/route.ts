import { NextRequest, NextResponse } from 'next/server';
import { apiErrorResponse } from '@/lib/api-error';
import { Types } from 'mongoose';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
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
        message: 'Removed from wishlist (mock mode)',
      });
    }

    if (!Types.ObjectId.isValid(productId)) {
      return NextResponse.json(
        { success: false, error: 'Invalid product ID format.' },
        { status: 400 }
      );
    }

    await Wishlist.deleteOne({ userId, productId });

    return NextResponse.json({
      success: true,
      message: 'Item removed from wishlist successfully',
    });
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'POST /api/wishlist/remove',
      publicMessage: 'Failed to remove item from wishlist.',
    });
  }
}
