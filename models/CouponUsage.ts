/**
 * @file models/CouponUsage.ts
 * @description Mongoose schema & model for audit tracking of applied vouchers.
 * Enforces strict per-user and per-order coupon uniqueness constraints.
 * Strict TypeScript: ZERO `any`.
 */

import { Schema, model, models, type Model, type HydratedDocument } from 'mongoose';
import { type ICouponUsage } from '@/types';

export type CouponUsageDocument = HydratedDocument<ICouponUsage>;
export type CouponUsageModelType = Model<ICouponUsage>;

const couponUsageSchema = new Schema<ICouponUsage, CouponUsageModelType>(
  {
    couponId: {
      type: Schema.Types.ObjectId,
      ref: 'Coupon',
      required: [true, 'Coupon reference is required'],
      index: true,
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      index: true,
    },
    guestEmail: {
      type: String,
      lowercase: true,
      trim: true,
      index: true,
    },
    guestPhone: {
      type: String,
      trim: true,
      index: true,
    },
    orderId: {
      type: Schema.Types.ObjectId,
      ref: 'Order',
      required: [true, 'Order reference is required'],
      index: true,
    },
    usageSlot: {
      type: Number,
      min: [1, 'Usage slot must be at least 1'],
      validate: {
        validator: (v: number | undefined) => v === undefined || Number.isInteger(v),
        message: 'Usage slot must be a positive integer',
      },
    },
    discountApplied: {
      type: Number,
      required: [true, 'Discount amount applied in PKR is required'],
      min: [0, 'Discount applied cannot be negative'],
    },
    usedAt: {
      type: Date,
      default: Date.now,
    },
  },
  {
    timestamps: true,
  }
);

// Compound Unique Index: Prevents duplicate coupon applications on the same order for authenticated/guest
couponUsageSchema.index({ couponId: 1, userId: 1, orderId: 1 }, { unique: true, partialFilterExpression: { userId: { $exists: true } } });
couponUsageSchema.index({ couponId: 1, guestEmail: 1, orderId: 1 }, { unique: true, partialFilterExpression: { guestEmail: { $exists: true } } });
couponUsageSchema.index({ couponId: 1, guestPhone: 1, orderId: 1 }, { unique: true, partialFilterExpression: { guestPhone: { $exists: true } } });
couponUsageSchema.index({ couponId: 1, userId: 1 });
couponUsageSchema.index({ couponId: 1, guestEmail: 1 });
couponUsageSchema.index({ couponId: 1, guestPhone: 1 });

// Concurrency-safe slot unique indexes for per-user and per-guest coupon limits.
// Scoped strictly to documents with numeric usageSlot so historical records without usageSlot
// remain untouched and coupons with perUserLimit > 1 continue to work.
couponUsageSchema.index(
  { couponId: 1, userId: 1, usageSlot: 1 },
  {
    unique: true,
    partialFilterExpression: {
      userId: { $exists: true },
      usageSlot: { $type: 'number' },
    },
  }
);
couponUsageSchema.index(
  { couponId: 1, guestEmail: 1, usageSlot: 1 },
  {
    unique: true,
    partialFilterExpression: {
      guestEmail: { $exists: true },
      usageSlot: { $type: 'number' },
    },
  }
);
couponUsageSchema.index(
  { couponId: 1, guestPhone: 1, usageSlot: 1 },
  {
    unique: true,
    partialFilterExpression: {
      guestPhone: { $exists: true },
      usageSlot: { $type: 'number' },
    },
  }
);

export const CouponUsage: CouponUsageModelType =
  (models.CouponUsage as CouponUsageModelType) ||
  model<ICouponUsage, CouponUsageModelType>('CouponUsage', couponUsageSchema);

export default CouponUsage;
