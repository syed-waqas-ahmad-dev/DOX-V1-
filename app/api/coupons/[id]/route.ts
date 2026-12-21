import { NextRequest, NextResponse } from 'next/server';
import { Types } from 'mongoose';
import { verifyElevatedAdminAuth } from '@/lib/auth-guard';
import { apiErrorResponse } from '@/lib/api-error';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Coupon } from '@/models/Coupon';
import { MockDb } from '@/lib/db/mock-store';
import { revalidatePath } from 'next/cache';

export const dynamic = 'force-dynamic';

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await verifyElevatedAdminAuth();
    if (!auth.authorized) {
      return NextResponse.json(
        { success: false, error: auth.error || 'Unauthorized: Administrative clearance required to delete coupons.' },
        { status: auth.userId ? 403 : 401 }
      );
    }

    const { id } = await params;

    if (!id) {
      return NextResponse.json({ success: false, error: 'Coupon ID is required' }, { status: 400 });
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return NextResponse.json(
          { success: false, error: 'Database connection unavailable.' },
          { status: 503 }
        );
      }
      const ok = MockDb.deleteCoupon(id);
      revalidatePath('/admin');
      return NextResponse.json({ success: true, message: 'Coupon deleted successfully', deleted: ok });
    }

    if (!Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, error: 'Invalid coupon ID format' }, { status: 400 });
    }

    const deleted = await Coupon.findByIdAndDelete(id);
    if (!deleted) {
      return NextResponse.json({ success: false, error: 'Coupon not found' }, { status: 404 });
    }

    revalidatePath('/admin');

    return NextResponse.json({ success: true, message: 'Coupon deleted successfully' });
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'DELETE /api/coupons/[id]',
      publicMessage: 'Failed to delete coupon.',
    });
  }
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const auth = await verifyElevatedAdminAuth();
    if (!auth.authorized) {
      return NextResponse.json(
        { success: false, error: auth.error || 'Unauthorized: Administrative clearance required to inspect coupons.' },
        { status: auth.userId ? 403 : 401 }
      );
    }

    const { id } = await params;
    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return NextResponse.json(
          { success: false, error: 'Database connection unavailable.' },
          { status: 503 }
        );
      }
      const coupon = MockDb.getAllCoupons().find((c) => c._id?.toString() === id);
      return NextResponse.json({ success: true, data: coupon });
    }

    if (!Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, error: 'Invalid coupon ID format' }, { status: 400 });
    }

    const coupon = await Coupon.findById(id).lean();
    if (!coupon) {
      return NextResponse.json({ success: false, error: 'Coupon not found' }, { status: 404 });
    }

    return NextResponse.json({ success: true, data: coupon });
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'GET /api/coupons/[id]',
      publicMessage: 'Failed to retrieve coupon.',
    });
  }
}
