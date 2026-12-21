/**
 * @file models/VerificationToken.ts
 * @description Persistent MongoDB verification token store for Resend-backed email workflows
 * (password reset & account email verification). Stores only HMAC-SHA256 token digests
 * with automatic TTL cleanup and single-use consumption tracking.
 * Strict TypeScript: ZERO `any`.
 */

import { Schema, model, models, type Model, type HydratedDocument, type Types } from 'mongoose';

export type VerificationTokenPurpose = 'password_reset' | 'email_verification';

export interface IVerificationToken {
  userId: Types.ObjectId;
  email: string;
  purpose: VerificationTokenPurpose;
  tokenHash: string;
  expiresAt: Date;
  lastSentAt: Date;
  usedAt?: Date | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export type VerificationTokenDocument = HydratedDocument<IVerificationToken>;
export type VerificationTokenModelType = Model<IVerificationToken>;

const verificationTokenSchema = new Schema<IVerificationToken, VerificationTokenModelType>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
    },
    purpose: {
      type: String,
      required: true,
      enum: ['password_reset', 'email_verification'],
    },
    tokenHash: {
      type: String,
      required: true,
      unique: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      expires: 0,
    },
    lastSentAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
    usedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

verificationTokenSchema.index({ email: 1, purpose: 1, createdAt: -1 });
verificationTokenSchema.index({ userId: 1, purpose: 1, usedAt: 1 });

export const VerificationToken: VerificationTokenModelType =
  (models.VerificationToken as VerificationTokenModelType) ||
  model<IVerificationToken, VerificationTokenModelType>('VerificationToken', verificationTokenSchema);

export default VerificationToken;
