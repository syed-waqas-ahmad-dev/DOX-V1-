/**
 * @file models/Coupon.ts
 * @description Mongoose schema & model for promotional discounts, Eid offers,
 * and first-order vouchers in OX Shoes Pakistan.
 * Strict TypeScript: ZERO `any`.
 */

import { Schema, model, models, type Model, type HydratedDocument } from 'mongoose';
import { CouponType, ProductCategory, ProductBrand, type ICoupon } from '@/types';

export type CouponDocument = HydratedDocument<ICoupon>;
export type CouponModelType = Model<ICoupon>;

function isValidPercentageValue(v: unknown): boolean {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 100;
}

const couponSchema = new Schema<ICoupon, CouponModelType>(
  {
    code: {
      type: String,
      required: [true, 'Coupon code is required'],
      unique: true,
      uppercase: true,
      trim: true,
      minlength: [3, 'Code must be at least 3 characters'],
      maxlength: [30, 'Code cannot exceed 30 characters'],
      index: true,
    },
    type: {
      type: String,
      enum: {
        values: Object.values(CouponType),
        message: '{VALUE} is not a valid coupon type',
      },
      required: [true, 'Coupon discount type is required'],
    },
    value: {
      type: Number,
      required: [true, 'Discount value is required (percentage or PKR amount)'],
      min: [0, 'Discount value cannot be negative'],
      validate: {
        validator: function (this: Partial<ICoupon> | { getUpdate?: () => unknown }, v: number) {
          if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
            return false;
          }
          let resolvedType: string | undefined;
          if (typeof (this as { getUpdate?: () => unknown }).getUpdate === 'function') {
            const rawUpdate = (this as { getUpdate: () => Record<string, unknown> | null }).getUpdate();
            const setFields = rawUpdate?.$set as Record<string, unknown> | undefined;
            resolvedType = (
              setFields && typeof setFields === 'object' && 'type' in setFields
                ? setFields.type
                : rawUpdate?.type
            ) as string | undefined;
          } else {
            resolvedType = (this as Partial<ICoupon>).type;
          }
          if (resolvedType === CouponType.PERCENTAGE) {
            return v <= 100;
          }
          return true;
        },
        message: 'Percentage coupon value must be a finite number between 0 and 100.',
      },
    },
    minOrderAmount: {
      type: Number,
      default: 0,
      min: [0, 'Minimum order amount cannot be negative'],
    },
    maxDiscountAmount: {
      type: Number,
      default: null,
      min: [0, 'Maximum discount cap cannot be negative'],
    },
    usageLimit: {
      type: Number,
      default: 1000,
      min: [0, 'Usage limit cannot be negative'],
    },
    usedCount: {
      type: Number,
      default: 0,
      min: [0, 'Used count cannot be negative'],
    },
    perUserLimit: {
      type: Number,
      default: 1,
      min: [1, 'Per-user limit must be at least 1'],
    },
    applicableCategories: {
      type: [String],
      enum: Object.values(ProductCategory),
      default: [],
    },
    applicableBrands: {
      type: [String],
      enum: Object.values(ProductBrand),
      default: [],
    },
    isFirstOrderOnly: {
      type: Boolean,
      default: false,
    },
    isReferralReward: {
      type: Boolean,
      default: false,
    },
    assignedUserId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      default: null,
      index: true,
    },
    startsAt: {
      type: Date,
      required: [true, 'Start date is required'],
      default: Date.now,
    },
    expiresAt: {
      type: Date,
      required: [true, 'Expiration date is required'],
      index: true,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
  },
  {
    timestamps: true,
  }
);

// Compound Index for fast checkout validation
couponSchema.index({ code: 1, isActive: 1, expiresAt: 1 });
// Stage B: Enforce at most one referral reward coupon per assigned customer account
couponSchema.index(
  { assignedUserId: 1, isReferralReward: 1 },
  {
    unique: true,
    name: 'assignedUserId_referral_reward_unique',
    partialFilterExpression: {
      isReferralReward: true,
      assignedUserId: { $type: 'objectId' },
    },
  }
);

/**
 * Pre-save middleware: Force code uppercase
 */
couponSchema.pre('save', function () {
  if (this.code) {
    this.code = this.code.trim().toUpperCase();
  }
});

const UNSAFE_UPDATE_OPERATORS = [
  '$inc',
  '$mul',
  '$min',
  '$max',
  '$unset',
  '$setOnInsert',
] as const;
const PROTECTED_COUPON_FIELDS = ['type', 'value'] as const;

function findUnsafeOperatorTarget(rawUpdate: Record<string, unknown>): string | null {
  for (const op of UNSAFE_UPDATE_OPERATORS) {
    const opValue = rawUpdate[op];
    if (opValue && typeof opValue === 'object' && !Array.isArray(opValue)) {
      const target = opValue as Record<string, unknown>;
      for (const field of PROTECTED_COUPON_FIELDS) {
        if (field in target) {
          return `${op} on '${field}'`;
        }
      }
    }
  }
  const renameObj = rawUpdate.$rename;
  if (renameObj && typeof renameObj === 'object' && !Array.isArray(renameObj)) {
    const target = renameObj as Record<string, unknown>;
    for (const [src, dst] of Object.entries(target)) {
      if (
        (PROTECTED_COUPON_FIELDS as readonly string[]).includes(src) ||
        (typeof dst === 'string' && (PROTECTED_COUPON_FIELDS as readonly string[]).includes(dst))
      ) {
        return `$rename involving '${src}' -> '${String(dst)}'`;
      }
    }
  }
  return null;
}

/**
 * Pre-update guard: enforce percentage coupon bounds (0..100, finite) on partial and
 * multi-document updates, block aggregation-pipeline updates and unsafe operators targeting
 * `type`/`value`, and narrow partial-update filters atomically to prevent writing invalid
 * percentage state under concurrent updates — while adding zero DB overhead for unrelated
 * updates such as checkout `{ $inc: { usedCount: 1 } }`.
 *
 * Note: For `updateMany`, pre-checking with `exists()` + narrowing the filter guarantees no
 * PERCENTAGE document receives an invalid value even under a race, though a concurrent flip
 * outside a multi-document transaction can still result in a partial batch update (flipped
 * document skipped, remaining valid documents updated).
 */
couponSchema.pre(['findOneAndUpdate', 'updateOne', 'updateMany'], async function () {
  const rawUpdate = this.getUpdate() as Record<string, unknown> | unknown[] | null | undefined;
  if (!rawUpdate) return;
  if (Array.isArray(rawUpdate)) {
    throw new Error('Aggregation-pipeline updates are not permitted on Coupon documents.');
  }

  const unsafeTarget = findUnsafeOperatorTarget(rawUpdate);
  if (unsafeTarget) {
    throw new Error(`Unsupported coupon update operator: ${unsafeTarget} is not permitted.`);
  }

  const setObj =
    rawUpdate.$set && typeof rawUpdate.$set === 'object' && !Array.isArray(rawUpdate.$set)
      ? (rawUpdate.$set as Record<string, unknown>)
      : {};
  const hasType = 'type' in setObj || 'type' in rawUpdate;
  const hasValue = 'value' in setObj || 'value' in rawUpdate;
  if (!hasType && !hasValue) return;

  const nextType = 'type' in setObj ? setObj.type : rawUpdate.type;
  const nextValue = 'value' in setObj ? setObj.value : rawUpdate.value;

  if (hasValue && (typeof nextValue !== 'number' || !Number.isFinite(nextValue) || nextValue < 0)) {
    throw new Error('Discount value must be a finite non-negative number.');
  }

  if (hasType && hasValue) {
    if (nextType === CouponType.PERCENTAGE && !isValidPercentageValue(nextValue)) {
      throw new Error('Percentage coupon value must be a finite number between 0 and 100.');
    }
    return;
  }

  if (hasValue && !hasType) {
    if (isValidPercentageValue(nextValue)) return;
    const query = this.getQuery();
    const session = this.getOptions().session || null;
    const hasPercentageDoc = await this.model
      .exists({ $and: [query, { type: CouponType.PERCENTAGE }] })
      .session(session);
    if (hasPercentageDoc) {
      throw new Error('Percentage coupon value must be a finite number between 0 and 100.');
    }
    // Atomically exclude any document concurrently flipped to PERCENTAGE before write executes.
    this.setQuery({
      $and: [query, { type: { $ne: CouponType.PERCENTAGE } }],
    });
    return;
  }

  if (hasType && !hasValue) {
    if (nextType !== CouponType.PERCENTAGE) return;
    const query = this.getQuery();
    const session = this.getOptions().session || null;
    const validPercentageValueFilter = { value: { $type: 'number', $gte: 0, $lte: 100 } };
    const hasInvalidDoc = await this.model
      .exists({
        $and: [query, { $nor: [validPercentageValueFilter] }],
      })
      .session(session);
    if (hasInvalidDoc) {
      throw new Error('Percentage coupon value must be a finite number between 0 and 100.');
    }
    // Atomically require a valid finite 0..100 numeric value at write time under concurrent edits.
    this.setQuery({
      $and: [query, validPercentageValueFilter],
    });
  }
});

export const Coupon: CouponModelType =
  (models.Coupon as CouponModelType) || model<ICoupon, CouponModelType>('Coupon', couponSchema);

export default Coupon;
