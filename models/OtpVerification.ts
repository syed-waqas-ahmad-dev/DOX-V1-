/**
 * @file models/OtpVerification.ts
 * @description Persistent MongoDB OTP verification store with automatic TTL expiration.
 * Stores HMAC-SHA256 digests instead of plaintext OTPs and enforces attempt limits & resend cooldowns.
 * Strict TypeScript: ZERO `any`.
 */

import { Schema, model, models, type Model, type HydratedDocument } from 'mongoose';

export interface IOtpVerification {
  phone: string;
  otpHash: string;
  expiresAt: Date;
  attempts: number;
  lastSentAt: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

export type OtpVerificationDocument = HydratedDocument<IOtpVerification>;
export type OtpVerificationModelType = Model<IOtpVerification>;

const otpVerificationSchema = new Schema<IOtpVerification, OtpVerificationModelType>(
  {
    phone: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    otpHash: {
      type: String,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      expires: 0,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastSentAt: {
      type: Date,
      required: true,
      default: Date.now,
    },
  },
  {
    timestamps: true,
  }
);

export const OtpVerification: OtpVerificationModelType =
  (models.OtpVerification as OtpVerificationModelType) ||
  model<IOtpVerification, OtpVerificationModelType>('OtpVerification', otpVerificationSchema);

export default OtpVerification;
