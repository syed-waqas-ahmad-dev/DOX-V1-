/**
 * @file models/RiderLedgerEntry.ts
 * @description Mongoose schema & model for append-only delivery rider financial ledger entries.
 * Tracks separate `wallet` (earnings/adjustments) and `cod` (collected cash/office settlements)
 * buckets in the dedicated `rider_ledger_entries` collection.
 *
 * IMPORTANT — APPEND-ONLY ENFORCEMENT LIMITATION:
 * The Mongoose `pre()` hooks below provide application-layer defense-in-depth for standard
 * Mongoose document saves and query update/delete operations. They do NOT provide database-level
 * immutability and can be bypassed by:
 *   - raw MongoDB driver calls (`RiderLedgerEntry.collection.updateOne/deleteOne/bulkWrite/...`),
 *   - `RiderLedgerEntry.bulkWrite(...)`, or
 *   - direct MongoDB / Atlas / mongosh writes outside Mongoose.
 * Strict TypeScript: ZERO `any`.
 */

import { Schema, model, models, type Model } from 'mongoose';
import {
  RiderLedgerActorType,
  RiderLedgerBucket,
  RiderLedgerDirection,
  RiderLedgerEntryType,
  type IRiderLedgerEntry,
  type IRiderLedgerMetadata,
} from '@/types';

export interface IRiderLedgerEntryDocument extends Omit<IRiderLedgerEntry, '_id'> {}

export type RiderLedgerEntryModelType = Model<IRiderLedgerEntryDocument>;

const APPEND_ONLY_ERROR_MESSAGE =
  'RiderLedgerEntry is append-only and immutable; use a compensating reversal entry instead.';

const ARITHMETIC_EPSILON = 1e-6;

const isFiniteNumber = (value: number): boolean =>
  typeof value === 'number' && Number.isFinite(value);

const isOptionalFiniteNumber = (value: number | undefined): boolean =>
  value === undefined || isFiniteNumber(value);

const riderLedgerMetadataSchema = new Schema<IRiderLedgerMetadata>(
  {
    expectedBalance: {
      type: Number,
      validate: {
        validator: isOptionalFiniteNumber,
        message: 'Expected balance must be a finite number',
      },
    },
    cutoverBatchId: {
      type: String,
      trim: true,
      maxlength: [120, 'Cutover batch ID cannot exceed 120 characters'],
    },
  },
  { _id: false }
);

const riderLedgerEntrySchema = new Schema<IRiderLedgerEntryDocument, RiderLedgerEntryModelType>(
  {
    partnerId: {
      type: Schema.Types.ObjectId,
      ref: 'DeliveryPartner',
      required: [true, 'Partner reference is required'],
      immutable: true,
    },
    bucket: {
      type: String,
      enum: {
        values: Object.values(RiderLedgerBucket),
        message: '{VALUE} is not a valid rider ledger bucket',
      },
      required: [true, 'Ledger bucket is required'],
      immutable: true,
    },
    entryType: {
      type: String,
      enum: {
        values: Object.values(RiderLedgerEntryType),
        message: '{VALUE} is not a valid rider ledger entry type',
      },
      required: [true, 'Ledger entry type is required'],
      immutable: true,
    },
    direction: {
      type: String,
      enum: {
        values: Object.values(RiderLedgerDirection),
        message: '{VALUE} is not a valid rider ledger direction',
      },
      required: [true, 'Ledger direction is required'],
      immutable: true,
    },
    amount: {
      type: Number,
      required: [true, 'Ledger amount is required'],
      min: [0, 'Ledger amount cannot be negative'],
      validate: {
        validator: isFiniteNumber,
        message: 'Ledger amount must be a finite number',
      },
      immutable: true,
    },
    signedDelta: {
      type: Number,
      required: [true, 'Signed delta is required'],
      validate: {
        validator: isFiniteNumber,
        message: 'Signed delta must be a finite number',
      },
      immutable: true,
    },
    balanceBefore: {
      type: Number,
      required: [true, 'Balance before transaction is required'],
      validate: {
        validator: isFiniteNumber,
        message: 'Balance before transaction must be a finite number',
      },
      immutable: true,
    },
    balanceAfter: {
      type: Number,
      required: [true, 'Balance after transaction is required'],
      validate: {
        validator: isFiniteNumber,
        message: 'Balance after transaction must be a finite number',
      },
      immutable: true,
    },
    assignmentId: {
      type: Schema.Types.ObjectId,
      ref: 'DeliveryAssignment',
      default: undefined,
      immutable: true,
    },
    orderId: {
      type: Schema.Types.ObjectId,
      ref: 'Order',
      default: undefined,
      immutable: true,
    },
    orderNumber: {
      type: String,
      trim: true,
      maxlength: [64, 'Order number cannot exceed 64 characters'],
      default: undefined,
      immutable: true,
    },
    actorType: {
      type: String,
      enum: {
        values: Object.values(RiderLedgerActorType),
        message: '{VALUE} is not a valid ledger actor type',
      },
      required: [true, 'Actor type is required'],
      immutable: true,
    },
    actorId: {
      type: String,
      required: [true, 'Actor identifier is required'],
      trim: true,
      minlength: [1, 'Actor identifier cannot be empty'],
      maxlength: [128, 'Actor identifier cannot exceed 128 characters'],
      immutable: true,
    },
    actorName: {
      type: String,
      trim: true,
      maxlength: [120, 'Actor name cannot exceed 120 characters'],
      default: undefined,
      immutable: true,
    },
    note: {
      type: String,
      trim: true,
      maxlength: [500, 'Note cannot exceed 500 characters'],
      default: undefined,
      immutable: true,
    },
    idempotencyKey: {
      type: String,
      required: [true, 'Idempotency key is required'],
      trim: true,
      minlength: [1, 'Idempotency key cannot be empty'],
      maxlength: [160, 'Idempotency key cannot exceed 160 characters'],
      immutable: true,
    },
    reversesEntryId: {
      type: Schema.Types.ObjectId,
      ref: 'RiderLedgerEntry',
      default: undefined,
      immutable: true,
    },
    metadata: {
      type: riderLedgerMetadataSchema,
      default: undefined,
      immutable: true,
    },
  },
  {
    timestamps: { createdAt: true, updatedAt: false },
    versionKey: false,
    collection: 'rider_ledger_entries',
  }
);

// Idempotency uniqueness per partner (prevents duplicate commissions, COD collections, and retries)
riderLedgerEntrySchema.index(
  { partnerId: 1, idempotencyKey: 1 },
  { unique: true, name: 'partner_idempotency_unique' }
);

// Assignment-scoped uniqueness guards (uses literal equality + $type; no $in in partialFilterExpression).
// Distinct ordered key specs are required because MongoDB rejects two indexes with identical keys
// even when their partialFilterExpression differs.
riderLedgerEntrySchema.index(
  { assignmentId: 1, entryType: 1 },
  {
    unique: true,
    partialFilterExpression: {
      assignmentId: { $type: 'objectId' },
      entryType: RiderLedgerEntryType.DELIVERY_COMMISSION,
    },
    name: 'assignment_delivery_commission_unique',
  }
);

riderLedgerEntrySchema.index(
  { entryType: 1, assignmentId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      assignmentId: { $type: 'objectId' },
      entryType: RiderLedgerEntryType.COD_COLLECTED,
    },
    name: 'assignment_cod_collected_unique',
  }
);

// Reversal uniqueness guard: an original ledger entry can be reversed at most once.
// Cross-document reversal rules (original exists, not opening_balance/reversal, same partner/bucket,
// opposite direction, exact original amount) must be enforced transactionally by the Phase 2B service.
riderLedgerEntrySchema.index(
  { reversesEntryId: 1 },
  {
    unique: true,
    partialFilterExpression: {
      reversesEntryId: { $type: 'objectId' },
      entryType: RiderLedgerEntryType.REVERSAL,
    },
    name: 'reverses_entry_unique',
  }
);

// Opening balance uniqueness guard: at most one opening_balance entry per (partnerId, bucket).
riderLedgerEntrySchema.index(
  { partnerId: 1, bucket: 1 },
  {
    unique: true,
    partialFilterExpression: {
      entryType: RiderLedgerEntryType.OPENING_BALANCE,
    },
    name: 'partner_bucket_opening_unique',
  }
);

// Statement and reporting indexes (no TTL indexes — financial records are never auto-purged)
riderLedgerEntrySchema.index(
  { partnerId: 1, bucket: 1, createdAt: -1 },
  { name: 'partner_bucket_createdAt_idx' }
);

riderLedgerEntrySchema.index(
  { bucket: 1, entryType: 1, createdAt: -1 },
  { name: 'bucket_entryType_createdAt_idx' }
);

riderLedgerEntrySchema.index(
  { orderId: 1 },
  {
    partialFilterExpression: { orderId: { $type: 'objectId' } },
    name: 'orderId_partial_idx',
  }
);

// Domain invariants on new entries
riderLedgerEntrySchema.pre('validate', function () {
  if (!this.isNew) {
    return;
  }

  const {
    entryType,
    bucket,
    direction,
    amount,
    signedDelta,
    balanceBefore,
    balanceAfter,
    reversesEntryId,
  } = this;

  if (
    !isFiniteNumber(amount) ||
    !isFiniteNumber(signedDelta) ||
    !isFiniteNumber(balanceBefore) ||
    !isFiniteNumber(balanceAfter)
  ) {
    return;
  }

  if (entryType === RiderLedgerEntryType.OPENING_BALANCE) {
    if (direction !== RiderLedgerDirection.OPENING) {
      this.invalidate('direction', 'Opening balance entries must use direction "opening".');
    }
    if (signedDelta !== 0) {
      this.invalidate('signedDelta', 'Opening balance entries must have signedDelta equal to 0.');
    }
    if (balanceBefore < 0) {
      this.invalidate(
        'balanceBefore',
        'Opening balance entries cannot have negative balanceBefore; skip negative legacy balances and flag for manual review.'
      );
    }
    if (balanceAfter < 0) {
      this.invalidate(
        'balanceAfter',
        'Opening balance entries cannot have negative balanceAfter; skip negative legacy balances and flag for manual review.'
      );
    }
    if (Math.abs(balanceAfter - balanceBefore) > ARITHMETIC_EPSILON) {
      this.invalidate(
        'balanceAfter',
        'Opening balance entries must have balanceAfter equal to balanceBefore.'
      );
    }
    if (Math.abs(amount - Math.abs(balanceAfter)) > ARITHMETIC_EPSILON) {
      this.invalidate(
        'amount',
        'Opening balance entries must have amount equal to Math.abs(balanceAfter).'
      );
    }
    if (reversesEntryId !== undefined && reversesEntryId !== null) {
      this.invalidate('reversesEntryId', 'Only reversal entries may specify reversesEntryId.');
    }
    return;
  }

  if (amount <= 0) {
    this.invalidate('amount', 'Non-opening ledger entries must have amount greater than 0.');
  }

  if (
    entryType !== RiderLedgerEntryType.REVERSAL &&
    reversesEntryId !== undefined &&
    reversesEntryId !== null
  ) {
    this.invalidate('reversesEntryId', 'Only reversal entries may specify reversesEntryId.');
  }

  if (entryType === RiderLedgerEntryType.REVERSAL) {
    if (!reversesEntryId) {
      this.invalidate(
        'reversesEntryId',
        'Reversal entries must reference the original entry via reversesEntryId.'
      );
    } else if (this._id && String(reversesEntryId) === String(this._id)) {
      this.invalidate('reversesEntryId', 'A reversal entry cannot reference itself.');
    }

    if (bucket === RiderLedgerBucket.WALLET) {
      if (
        direction !== RiderLedgerDirection.CREDIT &&
        direction !== RiderLedgerDirection.DEBIT
      ) {
        this.invalidate(
          'direction',
          'Wallet reversal entries must use direction "credit" or "debit".'
        );
      }
    } else if (bucket === RiderLedgerBucket.COD) {
      if (
        direction !== RiderLedgerDirection.INCREASE &&
        direction !== RiderLedgerDirection.DECREASE
      ) {
        this.invalidate(
          'direction',
          'COD reversal entries must use direction "increase" or "decrease".'
        );
      }
    }
  }

  const expectedBucketByType: Partial<Record<RiderLedgerEntryType, RiderLedgerBucket>> = {
    [RiderLedgerEntryType.DELIVERY_COMMISSION]: RiderLedgerBucket.WALLET,
    [RiderLedgerEntryType.ADMIN_ADJUSTMENT_CREDIT]: RiderLedgerBucket.WALLET,
    [RiderLedgerEntryType.ADMIN_ADJUSTMENT_DEBIT]: RiderLedgerBucket.WALLET,
    [RiderLedgerEntryType.COD_COLLECTED]: RiderLedgerBucket.COD,
    [RiderLedgerEntryType.COD_OFFICE_SETTLEMENT]: RiderLedgerBucket.COD,
  };
  const expectedBucket = expectedBucketByType[entryType];
  if (expectedBucket && bucket !== expectedBucket) {
    this.invalidate('bucket', `Entry type "${entryType}" must use bucket "${expectedBucket}".`);
  }

  const expectedDirectionByType: Partial<Record<RiderLedgerEntryType, RiderLedgerDirection>> = {
    [RiderLedgerEntryType.DELIVERY_COMMISSION]: RiderLedgerDirection.CREDIT,
    [RiderLedgerEntryType.ADMIN_ADJUSTMENT_CREDIT]: RiderLedgerDirection.CREDIT,
    [RiderLedgerEntryType.ADMIN_ADJUSTMENT_DEBIT]: RiderLedgerDirection.DEBIT,
    [RiderLedgerEntryType.COD_COLLECTED]: RiderLedgerDirection.INCREASE,
    [RiderLedgerEntryType.COD_OFFICE_SETTLEMENT]: RiderLedgerDirection.DECREASE,
  };
  const expectedDirection = expectedDirectionByType[entryType];
  if (expectedDirection && direction !== expectedDirection) {
    this.invalidate(
      'direction',
      `Entry type "${entryType}" must use direction "${expectedDirection}".`
    );
  }

  if (direction === RiderLedgerDirection.OPENING) {
    this.invalidate('direction', 'Direction "opening" is reserved for opening_balance entries.');
    return;
  }

  const expectedSignedDelta =
    direction === RiderLedgerDirection.CREDIT || direction === RiderLedgerDirection.INCREASE
      ? amount
      : -amount;

  if (Math.abs(signedDelta - expectedSignedDelta) > ARITHMETIC_EPSILON) {
    this.invalidate(
      'signedDelta',
      `signedDelta must equal ${expectedSignedDelta} for direction "${direction}".`
    );
  }

  if (Math.abs(balanceBefore + signedDelta - balanceAfter) > ARITHMETIC_EPSILON) {
    this.invalidate(
      'balanceAfter',
      'balanceAfter must equal balanceBefore + signedDelta.'
    );
  }
});

// Append-only defense-in-depth hooks (cannot block raw MongoDB driver calls or bulkWrite)
const blockLedgerMutation = (): never => {
  throw new Error(APPEND_ONLY_ERROR_MESSAGE);
};

riderLedgerEntrySchema.pre('save', function () {
  if (!this.isNew) {
    blockLedgerMutation();
  }
});

riderLedgerEntrySchema.pre('updateOne', { query: true, document: true }, blockLedgerMutation);
riderLedgerEntrySchema.pre('updateMany', blockLedgerMutation);
riderLedgerEntrySchema.pre('findOneAndUpdate', blockLedgerMutation);
riderLedgerEntrySchema.pre('replaceOne', blockLedgerMutation);
riderLedgerEntrySchema.pre('findOneAndReplace', blockLedgerMutation);
riderLedgerEntrySchema.pre('deleteOne', { query: true, document: true }, blockLedgerMutation);
riderLedgerEntrySchema.pre('deleteMany', blockLedgerMutation);
riderLedgerEntrySchema.pre('findOneAndDelete', blockLedgerMutation);

export const RiderLedgerEntry: RiderLedgerEntryModelType =
  (models.RiderLedgerEntry as RiderLedgerEntryModelType) ||
  model<IRiderLedgerEntryDocument, RiderLedgerEntryModelType>(
    'RiderLedgerEntry',
    riderLedgerEntrySchema
  );

export default RiderLedgerEntry;
