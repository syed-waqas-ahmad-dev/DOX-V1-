/**
 * @file models/DeliveryAssignment.ts
 * @description Mongoose schema & model for delivery order dispatch assignments.
 * Tracks assignment lifecycle: assigned -> picked -> out_for_delivery -> delivered / failed.
 * Strict TypeScript: ZERO `any`.
 */

import { Schema, model, models, type Model, type HydratedDocument } from 'mongoose';
import {
  CodCollectionStatus,
  DeliveryAssignmentEndReason,
  DeliveryAssignmentStatus,
  OrderStatus,
  type IDeliveryAssignment,
} from '@/types';

export interface IDeliveryAssignmentDocument extends Omit<IDeliveryAssignment, '_id'> {}

export type DeliveryAssignmentModelType = Model<IDeliveryAssignmentDocument>;

const deliveryAssignmentSchema = new Schema<IDeliveryAssignmentDocument, DeliveryAssignmentModelType>(
  {
    orderId: {
      type: Schema.Types.ObjectId,
      ref: 'Order',
      required: [true, 'Order reference is required'],
      index: true,
    },
    orderNumber: {
      type: String,
      required: true,
      index: true,
    },
    partnerId: {
      type: Schema.Types.ObjectId,
      ref: 'DeliveryPartner',
      required: [true, 'Partner reference is required'],
      index: true,
    },
    partnerName: {
      type: String,
      required: true,
    },
    partnerPhone: {
      type: String,
      required: true,
    },
    status: {
      type: String,
      enum: Object.values(DeliveryAssignmentStatus),
      default: DeliveryAssignmentStatus.ASSIGNED,
      index: true,
    },
    codAmount: {
      type: Number,
      required: true,
      default: 0,
      min: 0,
    },
    codCollected: {
      type: Boolean,
      default: false,
      index: true,
    },
    codCollectionStatus: {
      type: String,
      enum: Object.values(CodCollectionStatus),
      default: CodCollectionStatus.PENDING,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    previousOrderStatus: {
      type: String,
      enum: Object.values(OrderStatus),
    },
    previousCourier: {
      type: String,
      trim: true,
    },
    endedAt: {
      type: Date,
    },
    endedBy: {
      type: String,
      trim: true,
    },
    endReason: {
      type: String,
      enum: Object.values(DeliveryAssignmentEndReason),
    },
    deliveryAddress: {
      type: String,
      required: true,
    },
    villageAddress: {
      type: String,
      trim: true,
    },
    postalCode: {
      type: String,
      trim: true,
    },
    deliveryCoordinates: {
      type: new Schema(
        {
          lat: { type: Number, required: true, min: -90, max: 90 },
          lng: { type: Number, required: true, min: -180, max: 180 },
          source: { type: String, enum: ['manual_pin'], default: 'manual_pin' },
        },
        { _id: false }
      ),
      required: false,
    },
    city: {
      type: String,
      required: true,
      index: true,
    },
    customerName: {
      type: String,
      required: true,
    },
    customerPhone: {
      type: String,
      required: true,
    },
    assignedAt: {
      type: Date,
      default: Date.now,
    },
    assignedByAdmin: {
      type: String,
      default: 'Super Admin',
    },
    pickedAt: {
      type: Date,
    },
    outForDeliveryAt: {
      type: Date,
    },
    deliveredAt: {
      type: Date,
    },
    failedAt: {
      type: Date,
    },
    failureReason: {
      type: String,
    },
    proofPhotoUrl: {
      type: String,
    },
    deliveryNotes: {
      type: String,
    },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

deliveryAssignmentSchema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: { isActive: true },
    name: 'orderId_active_unique',
  }
);
deliveryAssignmentSchema.index({ orderId: 1, isActive: 1 }, { name: 'orderId_1_isActive_1' });

export const DeliveryAssignment: DeliveryAssignmentModelType =
  (models.DeliveryAssignment as DeliveryAssignmentModelType) ||
  model<IDeliveryAssignmentDocument, DeliveryAssignmentModelType>(
    'DeliveryAssignment',
    deliveryAssignmentSchema
  );

export default DeliveryAssignment;
