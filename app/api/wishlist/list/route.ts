import { NextRequest, NextResponse } from 'next/server';
import { apiErrorResponse } from '@/lib/api-error';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Wishlist } from '@/models/Wishlist';
import { Product } from '@/models/Product';

async function handleGetWishlist() {
  let session = null;
  try {
    session = await getServerSession(authOptions);
  } catch {
    session = null;
  }

  if (!session?.user?.id || session.user.revoked) {
    return NextResponse.json(
      { success: false, error: 'Unauthorized: Authentication required to view wishlist.' },
      { status: 401 }
    );
  }

  const userId = session.user.id;

  await connectToDatabase();
  if (!isDatabaseConnected()) {
    if (!canUseMockDatabase()) {
      return NextResponse.json(
        { success: false, items: [], error: 'Database connection unavailable.' },
        { status: 503 }
      );
    }
    return NextResponse.json({ success: true, items: [] });
  }

  if (!Product) {
    // Ensure Product model is registered for populate
  }

  const items = await Wishlist.find({ userId })
    .populate('productId')
    .sort({ createdAt: -1 })
    .lean();

  return NextResponse.json({
    success: true,
    items,
  });
}

export async function GET(req: NextRequest) {
  try {
    return await handleGetWishlist();
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'GET /api/wishlist/list',
      publicMessage: 'Failed to list wishlist items.',
    });
  }
}

export async function POST(req: NextRequest) {
  try {
    return await handleGetWishlist();
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'POST /api/wishlist/list',
      publicMessage: 'Failed to list wishlist items.',
    });
  }
}
