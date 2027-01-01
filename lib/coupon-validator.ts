/**
 * @file lib/coupon-validator.ts
 * @description Validates promotional coupons against active cart contents and restrictions.
 * Strict TypeScript: ZERO `any`.
 */

import type { ICoupon } from '@/types';
import { CouponType } from '@/types';
import { calculateCouponDiscount } from './pricing';

export interface CouponValidationResult {
  valid: boolean;
  message?: string;
  discountAmount: number;
}

export function validateCouponRules(
  coupon: ICoupon,
  subtotal: number,
  items: Array<{ category?: string; brand?: string }> = [],
  isFirstOrder = false,
  userId?: string | null
): CouponValidationResult {
  const now = new Date();

  if (!coupon.isActive) {
    return { valid: false, message: 'This coupon code is currently disabled.', discountAmount: 0 };
  }

  if (coupon.assignedUserId) {
    const cleanUserId = userId ? userId.toString().trim() : '';
    if (!cleanUserId || coupon.assignedUserId.toString() !== cleanUserId) {
      return {
        valid: false,
        message: 'This promotional coupon is bound to another customer account.',
        discountAmount: 0,
      };
    }
  }

  if (coupon.startsAt && new Date(coupon.startsAt) > now) {
    return { valid: false, message: 'This coupon has not started yet.', discountAmount: 0 };
  }

  if (coupon.expiresAt && new Date(coupon.expiresAt) < now) {
    return { valid: false, message: 'This coupon code has expired.', discountAmount: 0 };
  }

  if (coupon.usageLimit > 0 && coupon.usedCount >= coupon.usageLimit) {
    return { valid: false, message: 'Coupon usage limit has been reached.', discountAmount: 0 };
  }

  if (coupon.minOrderAmount > 0 && subtotal < coupon.minOrderAmount) {
    return {
      valid: false,
      message: `Minimum order amount of PKR ${coupon.minOrderAmount.toLocaleString()} required.`,
      discountAmount: 0,
    };
  }

  if (coupon.isFirstOrderOnly && !isFirstOrder) {
    return {
      valid: false,
      message: 'This coupon is valid only on your first order.',
      discountAmount: 0,
    };
  }

  // Category & Brand Restrictions
  if (coupon.applicableCategories && coupon.applicableCategories.length > 0) {
    const hasCategoryMatch = items.some(
      (item) => item.category && coupon.applicableCategories.includes(item.category as (typeof coupon.applicableCategories)[number])
    );
    if (!hasCategoryMatch) {
      return {
        valid: false,
        message: 'This coupon is not applicable to the shoe categories in your cart.',
        discountAmount: 0,
      };
    }
  }

  if (coupon.applicableBrands && coupon.applicableBrands.length > 0) {
    const hasBrandMatch = items.some(
      (item) =>
        item.brand &&
        coupon.applicableBrands.includes(item.brand as (typeof coupon.applicableBrands)[number])
    );
    if (!hasBrandMatch) {
      return {
        valid: false,
        message: 'This coupon is not applicable to the brands in your cart.',
        discountAmount: 0,
      };
    }
  }

  // Reject invalid percentage coupon configurations (below 0, above 100, or non-finite)
  if (coupon.type === CouponType.PERCENTAGE) {
    if (
      typeof coupon.value !== 'number' ||
      !Number.isFinite(coupon.value) ||
      coupon.value < 0 ||
      coupon.value > 100
    ) {
      return {
        valid: false,
        message: 'Invalid coupon configuration: percentage discount must be between 0 and 100.',
        discountAmount: 0,
      };
    }
  }

  // Compute discount using shared pricing calculation (guaranteed 0 <= discount <= subtotal)
  const discountAmount = calculateCouponDiscount(subtotal, coupon);

  return {
    valid: true,
    discountAmount,
    message: `Coupon ${coupon.code} applied successfully!`,
  };
}
