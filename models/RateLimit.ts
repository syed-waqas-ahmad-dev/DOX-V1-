/**
 * @file models/RateLimit.ts
 * @description Persistent MongoDB rate-limit counter store with automatic TTL expiration
 * for serverless consistency across Vercel instances.
 * Strict TypeScript: ZERO `any`.
 */

import { Schema, model, models, type Model, type HydratedDocument } from 'mongoose';

export interface IRateLimit {
  key: string;
  count: number;
  resetAt: Date;
  expiresAt: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

export type RateLimitDocument = HydratedDocument<IRateLimit>;
export type RateLimitModelType = Model<IRateLimit>;

const rateLimitSchema = new Schema<IRateLimit, RateLimitModelType>(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    count: {
      type: Number,
      required: true,
      default: 1,
      min: 0,
    },
    resetAt: {
      type: Date,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      expires: 0,
    },
  },
  {
    timestamps: true,
  }
);

export const RateLimit: RateLimitModelType =
  (models.RateLimit as RateLimitModelType) ||
  model<IRateLimit, RateLimitModelType>('RateLimit', rateLimitSchema);

export default RateLimit;
