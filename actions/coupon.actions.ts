'use server';

/**
 * @file actions/coupon.actions.ts
 * @description Server action for validating promotional coupons at checkout.
 * Strict TypeScript: ZERO `any`.
 */

import { z } from 'zod';
import { Types } from 'mongoose';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import { verifyElevatedAdminAuth } from '@/lib/auth-guard';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Coupon } from '@/models/Coupon';
import { Product } from '@/models/Product';
import { validateCouponRules } from '@/lib/coupon-validator';
import { successResponse, errorResponse, type ActionResult } from '@/lib/response';
import { handleActionError } from '@/lib/error-handler';
import { MockDb } from '@/lib/db/mock-store';
import { CouponType, ProductBrand, ProductCategory, type ICoupon } from '@/types';
import { revalidatePath } from 'next/cache';

const couponInputSchema = z.object({
  code: z.string().trim().min(2).max(50),
  type: z.nativeEnum(CouponType).optional(),
  value: z.number().finite().min(0).max(1000000).optional(),
  minOrderAmount: z.number().finite().min(0).optional(),
  maxDiscountAmount: z.number().finite().min(0).nullable().optional(),
  usageLimit: z.number().int().min(0).optional(),
  perUserLimit: z.number().int().min(1).optional(),
  applicableCategories: z.array(z.nativeEnum(ProductCategory)).optional(),
  applicableBrands: z.array(z.nativeEnum(ProductBrand)).optional(),
  isFirstOrderOnly: z.boolean().optional(),
  startsAt: z.union([z.date(), z.string()]).optional(),
  expiresAt: z.union([z.date(), z.string()]).optional(),
  isActive: z.boolean().optional(),
});

// Helper for coupon management auth with live DB check (SUPER_ADMIN / ADMIN only)
async function checkCouponAdminAuth() {
  const auth = await verifyElevatedAdminAuth();
  return auth.authorized;
}

export async function validateCouponAction(
  code: string,
  subtotal: number,
  cartItems: Array<{ productId?: string }> = []
): Promise<
  ActionResult<{
    code: string;
    discountAmount: number;
    value: number;
    minOrderAmount: number;
    maxDiscountAmount: number | null;
    type: string;
    message: string;
  }>
> {
  try {
    if (typeof code !== 'string' || code.trim().length === 0) {
      return errorResponse('Please provide a coupon code.');
    }
    if (typeof subtotal !== 'number' || !Number.isFinite(subtotal) || subtotal < 0) {
      return errorResponse('Invalid order subtotal.');
    }

    const rawProductIds = Array.isArray(cartItems)
      ? Array.from(
          new Set(
            cartItems
              .map((item) => (item && typeof item.productId === 'string' ? item.productId.trim() : ''))
              .filter(Boolean)
          )
        )
      : [];

    const session = await getServerSession(authOptions).catch(() => null);
    const sessionUser = session?.user as { id?: string; revoked?: boolean } | undefined;
    const currentUserId = sessionUser && !sessionUser.revoked ? sessionUser.id || null : null;

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Please try again later.');
      }
      const mockCoupon = MockDb.getCoupon(code);
      if (!mockCoupon) {
        return errorResponse('Invalid coupon code. Please check and try again.');
      }
      const resolvedItems = rawProductIds
        .map((id) => MockDb.getProductById(id))
        .filter((p): p is NonNullable<typeof p> => Boolean(p && !p.isDeleted && p.isActive !== false))
        .map((p) => ({ category: p.category, brand: p.brand }));
      const result = validateCouponRules(mockCoupon, subtotal, resolvedItems, false, currentUserId);
      if (!result.valid) {
        return errorResponse(result.message || 'Coupon is not eligible for this order.');
      }
      return successResponse({
        code: mockCoupon.code,
        discountAmount: result.discountAmount,
        value: mockCoupon.value,
        minOrderAmount: mockCoupon.minOrderAmount || 0,
        maxDiscountAmount: mockCoupon.maxDiscountAmount ?? null,
        type: mockCoupon.type,
        message: result.message || 'Coupon applied!',
      });
    }

    const coupon = await Coupon.findOne({
      code: code.trim().toUpperCase(),
      isActive: true,
    }).lean();

    if (!coupon) {
      return errorResponse('Invalid coupon code. Please check and try again.');
    }

    const validProductObjectIds = rawProductIds.filter((id) => Types.ObjectId.isValid(id));
    const cartProducts =
      validProductObjectIds.length > 0
        ? await Product.find({
            _id: { $in: validProductObjectIds },
            isActive: true,
            isDeleted: { $ne: true },
          })
            .select('category brand')
            .lean()
        : [];
    const resolvedItems = cartProducts.map((p) => ({
      category: p.category,
      brand: p.brand,
    }));

    const result = validateCouponRules(coupon, subtotal, resolvedItems, false, currentUserId);
    if (!result.valid) {
      return errorResponse(result.message || 'Coupon is not eligible for this order.');
    }

    return successResponse({
      code: coupon.code,
      discountAmount: result.discountAmount,
      value: coupon.value,
      minOrderAmount: coupon.minOrderAmount || 0,
      maxDiscountAmount: coupon.maxDiscountAmount ?? null,
      type: coupon.type,
      message: result.message || 'Coupon applied!',
    });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function getAllCoupons(): Promise<ActionResult<ICoupon[]>> {
  try {
    if (!(await checkCouponAdminAuth())) return errorResponse('Unauthorized.');
    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      return successResponse(MockDb.getAllCoupons());
    }

    const coupons = await Coupon.find().sort({ createdAt: -1 }).lean();
    return successResponse(JSON.parse(JSON.stringify(coupons)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function createCoupon(payload: Partial<ICoupon>): Promise<ActionResult<ICoupon>> {
  try {
    if (!(await checkCouponAdminAuth())) return errorResponse('Unauthorized.');
    await connectToDatabase();

    const parsed = couponInputSchema.safeParse({
      ...payload,
      code: (payload.code || 'COUPON').trim().toUpperCase(),
      value: payload.value !== undefined ? Number(payload.value) : 10,
      minOrderAmount: payload.minOrderAmount !== undefined ? Number(payload.minOrderAmount) : 0,
      maxDiscountAmount:
        payload.maxDiscountAmount !== undefined && payload.maxDiscountAmount !== null
          ? Number(payload.maxDiscountAmount)
          : undefined,
      usageLimit: payload.usageLimit !== undefined ? Number(payload.usageLimit) : 100,
      perUserLimit: payload.perUserLimit !== undefined ? Number(payload.perUserLimit) : 1,
    });
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || 'Invalid coupon payload.');
    }
    const data = parsed.data;
    const normalizedCode = data.code.toUpperCase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const created = MockDb.addCoupon({ ...data, code: normalizedCode } as Partial<ICoupon>);
      revalidatePath('/admin');
      return successResponse(created);
    }

    const doc = await Coupon.create({
      code: normalizedCode,
      type: data.type || CouponType.PERCENTAGE,
      value: data.value ?? 10,
      minOrderAmount: data.minOrderAmount ?? 0,
      maxDiscountAmount: data.maxDiscountAmount ?? undefined,
      usageLimit: data.usageLimit ?? 100,
      usedCount: 0,
      perUserLimit: data.perUserLimit ?? 1,
      applicableCategories: data.applicableCategories ?? [],
      applicableBrands: data.applicableBrands ?? [],
      isFirstOrderOnly: Boolean(data.isFirstOrderOnly),
      startsAt: data.startsAt || new Date(),
      expiresAt: data.expiresAt || new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
      isActive: data.isActive !== undefined ? data.isActive : true,
    });

    revalidatePath('/admin');
    return successResponse(JSON.parse(JSON.stringify(doc)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function updateCoupon(
  couponId: string,
  updates: Partial<ICoupon>
): Promise<ActionResult<ICoupon>> {
  try {
    if (!(await checkCouponAdminAuth())) return errorResponse('Unauthorized.');
    await connectToDatabase();

    const updateSchema = couponInputSchema.partial();
    const parsed = updateSchema.safeParse(updates);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || 'Invalid coupon updates.');
    }
    const safeUpdates: Record<string, unknown> = { ...parsed.data };
    if (typeof safeUpdates.code === 'string') {
      safeUpdates.code = safeUpdates.code.trim().toUpperCase();
    }

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const updated = MockDb.updateCoupon(couponId, safeUpdates as Partial<ICoupon>);
      if (!updated) return errorResponse('Coupon not found.');
      revalidatePath('/admin');
      return successResponse(updated);
    }

    if (!Types.ObjectId.isValid(couponId)) {
      return errorResponse('Invalid coupon ID.');
    }

    const doc = await Coupon.findByIdAndUpdate(
      couponId,
      { $set: safeUpdates },
      { new: true, runValidators: true }
    ).lean();
    if (!doc) {
      return errorResponse('Coupon not found.');
    }

    revalidatePath('/admin');
    return successResponse(JSON.parse(JSON.stringify(doc)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function deleteCoupon(couponId: string): Promise<ActionResult<{ deleted: boolean }>> {
  try {
    if (!(await checkCouponAdminAuth())) return errorResponse('Unauthorized.');
    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const ok = MockDb.deleteCoupon(couponId);
      revalidatePath('/admin');
      return successResponse({ deleted: ok });
    }

    if (!Types.ObjectId.isValid(couponId)) {
      return errorResponse('Invalid coupon ID.');
    }

    const deleted = await Coupon.findByIdAndDelete(couponId);
    if (!deleted) {
      return errorResponse('Coupon not found.');
    }
    revalidatePath('/admin');

    return successResponse({ deleted: true });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}
