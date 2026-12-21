/**
 * @file models/ConsumedToken.ts
 * @description Persistent MongoDB nonce/JTI replay-prevention store with automatic TTL cleanup.
 * Prevents single-use COD OTP tokens from being replayed across serverless instances.
 * Strict TypeScript: ZERO `any`.
 */

import { Schema, model, models, type Model, type HydratedDocument } from 'mongoose';

export interface IConsumedToken {
  jti: string;
  purpose: string;
  expiresAt: Date;
  createdAt?: Date;
  updatedAt?: Date;
}

export type ConsumedTokenDocument = HydratedDocument<IConsumedToken>;
export type ConsumedTokenModelType = Model<IConsumedToken>;

const consumedTokenSchema = new Schema<IConsumedToken, ConsumedTokenModelType>(
  {
    jti: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    purpose: {
      type: String,
      required: true,
      default: 'cod_otp',
      trim: true,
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

export const ConsumedToken: ConsumedTokenModelType =
  (models.ConsumedToken as ConsumedTokenModelType) ||
  model<IConsumedToken, ConsumedTokenModelType>('ConsumedToken', consumedTokenSchema);

export default ConsumedToken;
