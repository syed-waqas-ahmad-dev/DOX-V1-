'use server';

/**
 * @file app/admin/fleet/actions.ts
 * @description Foodpanda-style fleet logistics server actions for OX Shoes.
 * Handles order assignment to riders, rider creation, and OTP-verified delivery completion.
 * Strict TypeScript: ZERO `any` types. Strictly NO wallet bonus.
 */

import { Types } from 'mongoose';
import { connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Order } from '@/models/Order';
import { DeliveryPartner } from '@/models/DeliveryPartner';
import { DeliveryPartnerStatus, UserRole } from '@/types';
import { verifySuperAdminAuth, verifyDeliveryAdminAuth } from '@/lib/auth-guard';
import { validateRiderPassword } from '@/lib/rider-auth';
import { handleActionError } from '@/lib/error-handler';
import {
  createDeliveryPartnerWithLedger,
  isPhoneDuplicateKeyError,
  normalizeRiderPhone,
} from '@/lib/services/rider-registration.service';

import { assignOrderToPartner } from '@/actions/delivery.actions';

/**
 * @deprecated Q15: Retired legacy direct-Order assignment path.
 * Delegates atomically to `assignOrderToPartner` so DeliveryAssignment records,
 * snapshots, active uniqueness, and Order version CAS stay consistent.
 */
export async function assignOrderToRider(
  orderId: string,
  riderId: string
): Promise<{ success: boolean; error?: string }> {
  try {
    const auth = await verifyDeliveryAdminAuth('delivery:dispatch');
    if (!auth.authorized) {
      return { success: false, error: 'Unauthorized: Delivery dispatch clearance required.' };
    }

    if (!orderId || !riderId) {
      return { success: false, error: 'Order ID and Rider ID are required' };
    }

    const cleanOrderId = orderId.trim();
    const cleanRiderId = riderId.trim();
    if (!Types.ObjectId.isValid(cleanOrderId) || !Types.ObjectId.isValid(cleanRiderId)) {
      return { success: false, error: 'Invalid Order ID or Rider ID format.' };
    }

    await connectToDatabase();

    const order = await Order.findById(cleanOrderId).select('version shippingAddress.city').lean();
    if (!order) {
      return { success: false, error: 'Order not found' };
    }

    const rider = await DeliveryPartner.findOne({
      _id: cleanRiderId,
      isDeleted: false,
      status: DeliveryPartnerStatus.ACTIVE,
    })
      .select('city')
      .lean();
    if (!rider) {
      return { success: false, error: 'Active rider not found' };
    }

    const orderCity = order.shippingAddress?.city?.trim().toLowerCase();
    const riderCity = rider.city?.trim().toLowerCase();

    if (!orderCity || !riderCity || orderCity !== riderCity) {
      return { success: false, error: 'City mismatch' };
    }

    const res = await assignOrderToPartner({
      orderId: cleanOrderId,
      partnerId: cleanRiderId,
      expectedVersion: order.version ?? 0,
    });

    if (!res.success) {
      return { success: false, error: res.error || 'Failed to assign order to rider.' };
    }

    return { success: true };
  } catch (error: unknown) {
    const handled = handleActionError(error);
    return {
      success: false,
      error: handled.success ? 'An unexpected error occurred. Please try again.' : handled.error,
    };
  }
}

/**
 * Registers a new delivery rider in the fleet with unique phone check and bcrypt hashing.
 * Strictly gated behind Super Admin clearance.
 */
export async function createRiderBySuperAdmin(data: {
  name: string;
  phone: string;
  password: string;
  city: string;
}): Promise<{ success: boolean; error?: string }> {
  try {
    const auth = await verifySuperAdminAuth();
    if (!auth.authorized || !auth.userId || auth.role !== UserRole.SUPER_ADMIN) {
      return { success: false, error: auth.error || 'Unauthorized' };
    }

    if (!data.name?.trim() || !data.phone?.trim() || !data.password || !data.city?.trim()) {
      return { success: false, error: 'All fields (name, phone, password, city) are required' };
    }

    const passwordCheck = validateRiderPassword(data.password);
    if (!passwordCheck.valid) {
      return { success: false, error: passwordCheck.error };
    }

    const cleanPhone = normalizeRiderPhone(data.phone);
    if (!cleanPhone || cleanPhone.length < 10) {
      return { success: false, error: 'Please provide a valid phone number.' };
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      return {
        success: false,
        error: 'Database connection unavailable. Cannot register delivery partner.',
      };
    }

    // Soft-deleted phone numbers remain reserved under the global unique phone index.
    const existing = await DeliveryPartner.findOne({ phone: cleanPhone });
    if (existing) {
      return { success: false, error: 'Phone number already registered (active or deactivated).' };
    }

    await createDeliveryPartnerWithLedger({
      partnerData: {
        name: data.name.trim(),
        phone: cleanPhone,
        password: passwordCheck.trimmed,
        city: data.city.trim(),
        cnic: '00000-0000000-0',
        bikeNumber: 'N/A',
        area: data.city.trim(),
        role: 'rider',
        currentLoad: 0,
        totalDeliveries: 0,
      },
      actorContext: {
        userId: auth.userId,
        role: auth.role,
      },
    });

    return { success: true };
  } catch (error: unknown) {
    if (isPhoneDuplicateKeyError(error)) {
      return {
        success: false,
        error: 'Phone number already registered (active or deactivated).',
      };
    }
    const handled = handleActionError(error);
    return {
      success: false,
      error: handled.success ? 'An unexpected error occurred. Please try again.' : handled.error,
    };
  }
}
