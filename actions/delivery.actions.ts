'use server';

/**
 * @file actions/delivery.actions.ts
 * @description Enterprise Delivery Partner and Fleet Dispatch Server Actions for OX Shoes.
 * Supports private courier fleet with 100% Free stack (MongoDB, Haversine, Leaflet).
 * Strict TypeScript: ZERO `any`.
 */

import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { DeliveryPartner } from '@/models/DeliveryPartner';
import { DeliveryAssignment } from '@/models/DeliveryAssignment';
import { DeliveryLog } from '@/models/DeliveryLog';
import { Order } from '@/models/Order';
import { MockDb } from '@/lib/db/mock-store';
import {
  DeliveryPartnerStatus,
  DeliveryAssignmentStatus,
  OrderStatus,
  PaymentStatus,
  type IDeliveryPartner,
  type IDeliveryAssignment,
  type IDeliveryLog,
  type IDeliveryCoordinates,
  type CreateDeliveryPartnerInput,
  type UpdateDeliveryPartnerInput,
  type AssignOrderInput,
  type UpdateAssignmentStatusInput,
} from '@/types';
import {
  resolveCityCoordinates,
  isValidCoordinatePair,
  calculateHaversineDistance,
  validateGpsCoordinates,
} from '@/lib/cities';
import { successResponse, errorResponse, type ActionResult } from '@/lib/response';
import { AppError, handleActionError } from '@/lib/error-handler';
import mongoose, { Types } from 'mongoose';
import bcrypt from 'bcryptjs';
import { cookies, headers } from 'next/headers';
import { verifyDepartmentAuth, verifyDeliveryAdminAuth } from '@/lib/auth-guard';
import { Department } from '@/types';
import { escapeRegex, sanitizeSafeLinkUrl } from '@/lib/sanitize';
import { completeReferralInternal } from '@/lib/services/referral.service';
import { extractClientIp, rateLimit } from '@/lib/rate-limit';

declare module '@/types' {
  interface IOrder {
    lastUpdatedBy?: string;
  }
}

import {
  RIDER_COOKIE_NAME,
  RIDER_SESSION_TTL_MS,
  type RiderSessionPayload,
  signRiderPayload,
  validateRiderPassword,
  verifyRiderToken,
} from '@/lib/rider-auth';

const RIDER_LOGIN_IP_MAX_ATTEMPTS = 30;
const RIDER_LOGIN_IP_WINDOW_MS = 900000;
const RIDER_LOGIN_PHONE_MAX_ATTEMPTS = 8;
const RIDER_LOGIN_PHONE_WINDOW_MS = 900000;
const RIDER_LOGIN_INVALID_CREDENTIALS_MSG = 'Incorrect phone number or password.';
const RIDER_LOGIN_DUMMY_BCRYPT_HASH = '$2b$10$/WyelRwOIk0w0/TLd2DiaOLBWXi.Jrk.KWhPTij0nwtFmZoulYbDi';

/* ==========================================================================
   INTERNAL AUTHORIZATION GATEKEEPERS (FAIL-CLOSED)
   ========================================================================== */

/**
 * Private helper to authenticate rider operations.
 * Allows:
 *   1. Elevated Admin (super_admin or admin) or Delivery Manager holding requiredAdminPermission.
 *   2. Authenticated Rider possessing a valid signed session cookie matching target partnerId.
 * Strictly denies: unauthenticated callers, customers, NextAuth user sessions, managers lacking permission, or riders targeting another rider's ID.
 */
async function verifyRiderOrAdminAuth(
  targetPartnerId?: string,
  requiredAdminPermission: 'delivery:view' | 'delivery:dispatch' = 'delivery:dispatch'
): Promise<{
  authorized: boolean;
  isAdmin: boolean;
  actorId: string | null;
  partnerId: string | null;
  tokenVersion?: number;
}> {
  try {
    // 1. Check if caller is elevated admin or delivery manager with the required permission
    const adminAuth = await verifyDeliveryAdminAuth(requiredAdminPermission);
    if (adminAuth.authorized) {
      return {
        authorized: true,
        isAdmin: true,
        actorId: adminAuth.adminId,
        partnerId: targetPartnerId || null,
      };
    }

    // 2. Check secure HTTP-only rider session cookie
    let resolvedRiderId: string | null = null;
    let resolvedTokenVersion = 0;
    let token: string | undefined;
    try {
      const cookieStore = await cookies();
      token = cookieStore.get(RIDER_COOKIE_NAME)?.value;
    } catch {
      token = undefined;
    }

    if (token) {
      const payload = verifyRiderToken(token);
      if (payload && payload.partnerId && payload.role === 'rider') {
        resolvedRiderId = payload.partnerId;
        resolvedTokenVersion = typeof payload.tokenVersion === 'number' ? payload.tokenVersion : 0;
      }
    }

    if (!resolvedRiderId) {
      return { authorized: false, isAdmin: false, actorId: null, partnerId: null };
    }

    // If caller targeted a specific partnerId, ensure caller owns that ID
    if (targetPartnerId && targetPartnerId.trim() !== resolvedRiderId) {
      return { authorized: false, isAdmin: false, actorId: null, partnerId: null };
    }

    // 4. Verify current DeliveryPartner DB or mock record active, non-deleted, and matching tokenVersion
    await connectToDatabase();
    if (isDatabaseConnected()) {
      if (!Types.ObjectId.isValid(resolvedRiderId)) {
        return { authorized: false, isAdmin: false, actorId: null, partnerId: null };
      }
      const partnerDoc = await DeliveryPartner.findOne({
        _id: resolvedRiderId,
        isDeleted: false,
      }).lean();
      if (
        !partnerDoc ||
        partnerDoc.status !== DeliveryPartnerStatus.ACTIVE ||
        (partnerDoc.tokenVersion ?? 0) !== resolvedTokenVersion
      ) {
        return { authorized: false, isAdmin: false, actorId: null, partnerId: null };
      }
    } else {
      if (!canUseMockDatabase()) {
        return { authorized: false, isAdmin: false, actorId: null, partnerId: null };
      }
      const mockPartner = MockDb.getDeliveryPartnerById(resolvedRiderId);
      if (
        !mockPartner ||
        mockPartner.isDeleted ||
        mockPartner.status !== DeliveryPartnerStatus.ACTIVE ||
        (mockPartner.tokenVersion ?? 0) !== resolvedTokenVersion
      ) {
        return { authorized: false, isAdmin: false, actorId: null, partnerId: null };
      }
    }

    return {
      authorized: true,
      isAdmin: false,
      actorId: resolvedRiderId,
      partnerId: resolvedRiderId,
      tokenVersion: resolvedTokenVersion,
    };
  } catch {
    return { authorized: false, isAdmin: false, actorId: null, partnerId: null };
  }
}

function formatAssignmentDeliveryAddress(
  shipAddr: Record<string, unknown> | undefined,
  fallbackCity: string
): {
  deliveryAddress: string;
  villageAddress: string;
  postalCode: string;
  city: string;
  deliveryCoordinates?: IDeliveryCoordinates;
} {
  const street = typeof shipAddr?.street === 'string' ? shipAddr.street.trim() : '';
  const address = typeof shipAddr?.address === 'string' ? shipAddr.address.trim() : '';
  const primaryStreet = street || address;
  const villageAddress = typeof shipAddr?.villageAddress === 'string' ? shipAddr.villageAddress.trim() : '';
  const city = (typeof shipAddr?.city === 'string' ? shipAddr.city.trim() : '') || fallbackCity;
  const postalCode = typeof shipAddr?.postalCode === 'string' ? shipAddr.postalCode.trim() : '';

  const parts: string[] = [];
  for (const part of [primaryStreet, villageAddress, city, postalCode]) {
    if (part && !parts.some((p) => p.toLowerCase() === part.toLowerCase())) {
      parts.push(part);
    }
  }

  const rawCoords = shipAddr?.coordinates as { lat?: unknown; lng?: unknown; source?: unknown } | undefined;
  const deliveryCoordinates =
    rawCoords && isValidCoordinatePair(rawCoords.lat, rawCoords.lng)
      ? {
          lat: rawCoords.lat as number,
          lng: rawCoords.lng as number,
          source: 'manual_pin' as const,
        }
      : undefined;

  return {
    deliveryAddress: parts.join(', '),
    villageAddress,
    postalCode,
    city,
    deliveryCoordinates,
  };
}

/**
 * Normalize Pakistani phone numbers: 03001234567 or +923001234567
 */
function normalizePhone(p: string): string {
  const digits = p.replace(/\D/g, '');
  if (digits.startsWith('923')) {
    return '0' + digits.slice(2);
  }
  if (digits.startsWith('3') && digits.length === 10) {
    return '0' + digits;
  }
  return digits;
}

/* ==========================================================================
   PARTNER CRUD (ADMIN ONLY - ELEVATED ROLES REQUIRED)
   ========================================================================== */

export async function getAllDeliveryPartners(filters?: {
  city?: string;
  status?: string;
  search?: string;
}): Promise<ActionResult<IDeliveryPartner[]>> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:view');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance with view permission required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const mockPartners = MockDb.getDeliveryPartners(filters);
      return successResponse(mockPartners, 'Delivery partners fetched from store.');
    }

    const query: Record<string, unknown> = { isDeleted: false };
    if (filters?.city && filters.city !== 'all') {
      query.city = filters.city;
    }
    if (filters?.status && filters.status !== 'all') {
      query.status = filters.status;
    }
    if (filters?.search) {
      const escapedSearch = escapeRegex(filters.search);
      if (escapedSearch) {
        const regex = new RegExp(escapedSearch, 'i');
        query.$or = [{ name: regex }, { phone: regex }, { bikeNumber: regex }, { area: regex }];
      }
    }

    const partners = await DeliveryPartner.find(query).sort({ createdAt: -1 }).lean();
    return successResponse(JSON.parse(JSON.stringify(partners)), 'Delivery partners retrieved.');
  } catch (error) {
    return handleActionError(error);
  }
}

export async function getDeliveryPartnerById(id: string): Promise<ActionResult<IDeliveryPartner | null>> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:view');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance with view permission required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const partner = MockDb.getDeliveryPartnerById(id);
      return successResponse(partner, 'Delivery partner retrieved.');
    }

    if (!Types.ObjectId.isValid(id)) {
      return errorResponse('Invalid delivery partner ID.');
    }

    const partner = await DeliveryPartner.findOne({ _id: id, isDeleted: false }).lean();
    return successResponse(partner as unknown as IDeliveryPartner | null, 'Delivery partner retrieved.');
  } catch (error) {
    return handleActionError(error);
  }
}

export async function createDeliveryPartner(
  input: CreateDeliveryPartnerInput
): Promise<ActionResult<IDeliveryPartner>> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:partners');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance with partner management permission required.');
    }

    if (!input.name?.trim() || !input.phone?.trim() || !input.password?.trim()) {
      return errorResponse('Name, Phone number, and Password are required.');
    }

    const passwordCheck = validateRiderPassword(input.password);
    if (!passwordCheck.valid) {
      return errorResponse(passwordCheck.error!);
    }

    let safePhoto: string | undefined;
    if (typeof input.photo === 'string' && input.photo.trim().length > 0) {
      const photoCheck = sanitizeSafeLinkUrl(input.photo, { allowExternalHttps: true });
      if (!photoCheck.valid) {
        return errorResponse(photoCheck.error || 'Invalid photo URL.');
      }
      safePhoto = photoCheck.sanitized;
    }

    const cleanPhone = normalizePhone(input.phone);
    const coords = resolveCityCoordinates(input.city);

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot create delivery partner.');
      }
      const existing = MockDb.getDeliveryPartnerByPhone(cleanPhone);
      if (existing) {
        return errorResponse(`A delivery partner with phone ${cleanPhone} already exists.`);
      }

      const newMock = MockDb.createDeliveryPartner({
        name: input.name.trim(),
        phone: cleanPhone,
        cnic: input.cnic?.trim() || '17301-0000000-1',
        bikeNumber: input.bikeNumber?.trim().toUpperCase() || 'KPK-1234',
        password: passwordCheck.trimmed,
        area: input.area?.trim() || 'City Center',
        city: input.city || 'Peshawar',
        photo: safePhoto || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=400&q=80',
        ...(coords
          ? {
              currentLat: coords[0] + (Math.random() - 0.5) * 0.05,
              currentLng: coords[1] + (Math.random() - 0.5) * 0.05,
            }
          : {}),
        createdByAdminId: adminAuth.adminId || input.adminId || 'super-admin',
      });

      return successResponse(newMock, `Delivery Partner ${newMock.name} created successfully.`);
    }

    const existing = await DeliveryPartner.findOne({ phone: cleanPhone, isDeleted: false });
    if (existing) {
      return errorResponse(`A delivery partner with phone ${cleanPhone} already exists.`);
    }

    const partner = await DeliveryPartner.create({
      name: input.name.trim(),
      phone: cleanPhone,
      cnic: input.cnic?.trim() || '17301-0000000-1',
      bikeNumber: input.bikeNumber?.trim().toUpperCase() || 'KPK-1234',
      password: passwordCheck.trimmed,
      area: input.area?.trim() || 'City Center',
      city: input.city || 'Peshawar',
      photo: safePhoto || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?auto=format&fit=crop&w=400&q=80',
      ...(coords
        ? {
            currentLat: coords[0] + (Math.random() - 0.5) * 0.05,
            currentLng: coords[1] + (Math.random() - 0.5) * 0.05,
            lastLocationUpdate: new Date(),
          }
        : {}),
      status: DeliveryPartnerStatus.ACTIVE,
      createdByAdminId: adminAuth.adminId || input.adminId || 'super-admin',
    });

    const partnerObj = partner.toObject();
    delete partnerObj.password;
    return successResponse(partnerObj as unknown as IDeliveryPartner, `Delivery partner ${partner.name} registered.`);
  } catch (error) {
    return handleActionError(error);
  }
}

export async function updateDeliveryPartner(
  input: UpdateDeliveryPartnerInput
): Promise<ActionResult<IDeliveryPartner>> {
  try {
    const hasWalletDelta = input.walletDelta !== undefined && input.walletDelta !== null;
    const hasResetCod = input.resetCod !== undefined && input.resetCod !== null;

    if (hasWalletDelta) {
      if (typeof input.walletDelta !== 'number' || !Number.isFinite(input.walletDelta)) {
        return errorResponse('Invalid wallet adjustment amount: Must be a finite number.');
      }
    }

    if (hasResetCod && typeof input.resetCod !== 'boolean') {
      return errorResponse('Invalid reset COD request: Must be a boolean value.');
    }

    // Financial & COD adjustments require explicit settlement permission for managers; general updates require delivery:partners
    const requiresSettle = hasWalletDelta || (hasResetCod && input.resetCod === true);
    const adminAuth = await verifyDeliveryAdminAuth(requiresSettle ? 'delivery:settle' : 'delivery:partners');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance' + (requiresSettle ? ' with settlement permission' : ' with partner management permission') + ' required.');
    }

    let trimmedNewPassword: string | undefined;
    if (typeof input.password === 'string' && input.password.trim().length > 0) {
      const passwordCheck = validateRiderPassword(input.password);
      if (!passwordCheck.valid) {
        return errorResponse(passwordCheck.error!);
      }
      trimmedNewPassword = passwordCheck.trimmed;
    }

    let safeUpdatePhoto: string | undefined;
    if (input.photo !== undefined && input.photo !== null) {
      const trimmedPhoto = typeof input.photo === 'string' ? input.photo.trim() : '';
      if (trimmedPhoto.length > 0) {
        const photoCheck = sanitizeSafeLinkUrl(trimmedPhoto, { allowExternalHttps: true });
        if (!photoCheck.valid) {
          return errorResponse(photoCheck.error || 'Invalid photo URL.');
        }
        safeUpdatePhoto = photoCheck.sanitized;
      } else {
        safeUpdatePhoto = '';
      }
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot update delivery partner.');
      }
      const mockInput = {
        ...input,
        ...(trimmedNewPassword !== undefined ? { password: trimmedNewPassword } : {}),
        ...(safeUpdatePhoto !== undefined ? { photo: safeUpdatePhoto } : {}),
      };
      const updated = MockDb.updateDeliveryPartner(input.id, mockInput);
      if (!updated) return errorResponse('Delivery partner not found.');
      return successResponse(updated, 'Delivery partner updated successfully.');
    }

    if (!Types.ObjectId.isValid(input.id)) {
      return errorResponse('Invalid delivery partner ID.');
    }

    const partner = await DeliveryPartner.findById(input.id);
    if (!partner || partner.isDeleted) {
      return errorResponse('Delivery partner not found.');
    }

    if (input.name) partner.name = input.name.trim();
    if (input.phone) partner.phone = normalizePhone(input.phone);
    if (input.cnic) partner.cnic = input.cnic.trim();
    if (input.bikeNumber) partner.bikeNumber = input.bikeNumber.trim().toUpperCase();
    if (input.area) partner.area = input.area.trim();
    if (input.city) partner.city = input.city.trim();
    if (input.status) partner.status = input.status;
    if (safeUpdatePhoto !== undefined) partner.photo = safeUpdatePhoto;
    if (trimmedNewPassword !== undefined) {
      partner.password = trimmedNewPassword;
      partner.tokenVersion = (partner.tokenVersion ?? 0) + 1;
    }

    // Financial & COD adjustments (strictly gated behind admin verification)
    if (hasWalletDelta && typeof input.walletDelta === 'number' && Number.isFinite(input.walletDelta)) {
      partner.walletBalance = Math.max(0, (partner.walletBalance || 0) + input.walletDelta);
      await DeliveryLog.create({
        partnerId: partner._id,
        status: 'Wallet Adjusted',
        note: `Wallet adjusted by PKR ${input.walletDelta} by admin ${adminAuth.adminId}`,
      });
    }

    if (hasResetCod && input.resetCod === true) {
      const cleared = partner.codCollectedBalance || 0;
      partner.codCollectedBalance = 0;
      await DeliveryLog.create({
        partnerId: partner._id,
        status: 'COD Reset',
        note: `COD balance of PKR ${cleared.toLocaleString()} reset by admin ${adminAuth.adminId}`,
      });
    }

    await partner.save();
    const partnerObj = partner.toObject();
    delete partnerObj.password;
    return successResponse(partnerObj as unknown as IDeliveryPartner, 'Delivery partner updated.');
  } catch (error) {
    return handleActionError(error);
  }
}

export async function deleteDeliveryPartner(id: string): Promise<ActionResult<{ success: boolean }>> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:partners');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance with partner management permission required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot delete delivery partner.');
      }
      const ok = MockDb.deleteDeliveryPartner(id);
      return ok ? successResponse({ success: true }, 'Partner deactivated.') : errorResponse('Partner not found.');
    }

    if (!Types.ObjectId.isValid(id)) {
      return errorResponse('Invalid delivery partner ID.');
    }

    await DeliveryPartner.findByIdAndUpdate(id, {
      isDeleted: true,
      status: DeliveryPartnerStatus.INACTIVE,
      $inc: { tokenVersion: 1 },
    });
    return successResponse({ success: true }, 'Delivery partner deactivated (soft delete).');
  } catch (error) {
    return handleActionError(error);
  }
}

export async function markCodReceivedInOffice(partnerId: string): Promise<ActionResult<{ amountCleared: number }>> {
  try {
    // Financial settlement requires explicit permission for managers
    const adminAuth = await verifyDeliveryAdminAuth('delivery:settle');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance with settlement permission required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot settle COD balance.');
      }
      const partner = MockDb.getDeliveryPartnerById(partnerId);
      if (!partner) return errorResponse('Partner not found.');
      const amount = partner.codCollectedBalance || 0;
      MockDb.updateDeliveryPartner(partnerId, { resetCod: true });
      return successResponse({ amountCleared: amount }, `PKR ${amount.toLocaleString()} marked as received in office.`);
    }

    if (!Types.ObjectId.isValid(partnerId)) {
      return errorResponse('Invalid delivery partner ID.');
    }

    const partner = await DeliveryPartner.findById(partnerId);
    if (!partner) return errorResponse('Partner not found.');
    const amount = partner.codCollectedBalance || 0;
    partner.codCollectedBalance = 0;
    await partner.save();

    await DeliveryLog.create({
      partnerId: partner._id,
      status: 'COD Received in Office',
      note: `PKR ${amount.toLocaleString()} received and settled in office by admin ${adminAuth.adminId}`,
    });

    return successResponse({ amountCleared: amount }, `PKR ${amount.toLocaleString()} marked as received in office.`);
  } catch (error) {
    return handleActionError(error);
  }
}

/* ==========================================================================
   ORDER ASSIGNMENT SYSTEM (ADMIN & DISPATCH ONLY)
   ========================================================================== */

export async function getActiveRidersForCity(
  city: string,
  orderCoordinates?: IDeliveryCoordinates | null
): Promise<ActionResult<Array<IDeliveryPartner & { distanceKm?: number }>>> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:dispatch');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance with dispatch permission required.');
    }

    await connectToDatabase();
    const hasOrderCoords = Boolean(
      orderCoordinates && isValidCoordinatePair(orderCoordinates.lat, orderCoordinates.lng)
    );
    const targetCoords: [number, number] | null =
      hasOrderCoords && orderCoordinates
        ? [orderCoordinates.lat, orderCoordinates.lng]
        : resolveCityCoordinates(city);

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const riders = MockDb.getDeliveryPartners({ city, status: DeliveryPartnerStatus.ACTIVE });
      const enriched = await Promise.all(
        riders.map(async (r) => {
          const riderLat = typeof r.currentLat === 'number' ? r.currentLat : null;
          const riderLng = typeof r.currentLng === 'number' ? r.currentLng : null;
          const fallbackRiderCoords = resolveCityCoordinates(r.city);
          const effectiveRiderCoords: [number, number] | null =
            riderLat !== null && riderLng !== null && isValidCoordinatePair(riderLat, riderLng)
              ? [riderLat, riderLng]
              : fallbackRiderCoords;

          const distanceKm =
            targetCoords && effectiveRiderCoords
              ? await calculateHaversineDistance(
                  targetCoords[0],
                  targetCoords[1],
                  effectiveRiderCoords[0],
                  effectiveRiderCoords[1]
                )
              : undefined;
          return { ...r, distanceKm };
        })
      );
      enriched.sort((a, b) => (a.distanceKm ?? Number.MAX_SAFE_INTEGER) - (b.distanceKm ?? Number.MAX_SAFE_INTEGER));
      return successResponse(enriched, 'Active riders retrieved.');
    }

    const riders = await DeliveryPartner.find({
      city,
      status: DeliveryPartnerStatus.ACTIVE,
      isDeleted: false,
    }).lean();

    const enriched = await Promise.all(
      riders.map(async (r) => {
        const riderLat = typeof r.currentLat === 'number' ? r.currentLat : null;
        const riderLng = typeof r.currentLng === 'number' ? r.currentLng : null;
        const fallbackRiderCoords = resolveCityCoordinates(r.city);
        const effectiveRiderCoords: [number, number] | null =
          riderLat !== null && riderLng !== null && isValidCoordinatePair(riderLat, riderLng)
            ? [riderLat, riderLng]
            : fallbackRiderCoords;

        const distanceKm =
          targetCoords && effectiveRiderCoords
            ? await calculateHaversineDistance(
                targetCoords[0],
                targetCoords[1],
                effectiveRiderCoords[0],
                effectiveRiderCoords[1]
              )
            : undefined;
        return { ...(r as unknown as IDeliveryPartner), distanceKm };
      })
    );
    enriched.sort((a, b) => (a.distanceKm ?? Number.MAX_SAFE_INTEGER) - (b.distanceKm ?? Number.MAX_SAFE_INTEGER));
    return successResponse(enriched, 'Active riders in city retrieved.');
  } catch (error) {
    return handleActionError(error);
  }
}

export async function assignOrderToPartner(
  input: AssignOrderInput
): Promise<ActionResult<IDeliveryAssignment>> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:dispatch');
    if (!adminAuth.authorized || !adminAuth.adminId) {
      return errorResponse('Unauthorized: Administrative clearance with dispatch permission required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot assign order.');
      }
      const order = MockDb.getOrderById(input.orderId);
      const partner = MockDb.getDeliveryPartnerById(input.partnerId);

      if (!order) return errorResponse('Order not found.');
      if (!partner) return errorResponse('Delivery partner not found.');
      if ((order.version ?? 0) !== input.expectedVersion) return errorResponse('This was updated by someone else, please refresh');

      const shipAddr = order.shippingAddress as unknown as Record<string, unknown> | undefined;
      const formattedAddr = formatAssignmentDeliveryAddress(shipAddr, partner.city);
      const assignment = MockDb.createDeliveryAssignment({
        orderId: order._id.toString(),
        orderNumber: order.orderNumber,
        partnerId: partner._id.toString(),
        partnerName: partner.name,
        partnerPhone: partner.phone,
        status: DeliveryAssignmentStatus.ASSIGNED,
        codAmount: order.paymentStatus === PaymentStatus.PAID ? 0 : order.totalAmount || 0,
        codCollected: false,
        deliveryAddress: formattedAddr.deliveryAddress,
        villageAddress: formattedAddr.villageAddress,
        postalCode: formattedAddr.postalCode,
        ...(formattedAddr.deliveryCoordinates
          ? { deliveryCoordinates: formattedAddr.deliveryCoordinates }
          : {}),
        city: formattedAddr.city,
        customerName: (typeof shipAddr?.fullName === 'string' ? shipAddr.fullName : '') || 'Customer',
        customerPhone: (typeof shipAddr?.phone === 'string' ? shipAddr.phone : '') || '',
        assignedAt: new Date().toISOString(),
        assignedByAdmin: adminAuth.adminName || 'Super Admin',
      });

      // Update order status in mock store
      MockDb.updateOrderStatus(order._id.toString(), {
        status: OrderStatus.SHIPPED,
        trackingNumber: `OX-RIDER-${partner.phone.slice(-4)}-${order.orderNumber.replace(/\D/g, '').slice(-4)}`,
        version: (order.version ?? 0) + 1,
      });

      return successResponse(assignment, `Order ${order.orderNumber} assigned to ${partner.name}.`);
    }

    if (!Types.ObjectId.isValid(input.orderId) || !Types.ObjectId.isValid(input.partnerId)) {
      return errorResponse('Invalid Order ID or Delivery Partner ID.');
    }

    const [order, partner] = await Promise.all([
      Order.findById(input.orderId),
      DeliveryPartner.findById(input.partnerId),
    ]);

    if (!order) return errorResponse('Order not found.');
    if (!partner || partner.isDeleted || partner.status !== DeliveryPartnerStatus.ACTIVE) {
      return errorResponse('Active delivery partner not found.');
    }
    if ((order.version ?? 0) !== input.expectedVersion) return errorResponse('This was updated by someone else, please refresh');

    const shipAddr = order.shippingAddress as unknown as Record<string, unknown> | undefined;
    const formattedAddr = formatAssignmentDeliveryAddress(shipAddr, partner.city);

    // Check if assignment already exists
    let assignment = await DeliveryAssignment.findOne({ orderId: order._id });
    if (assignment) {
      assignment.partnerId = partner._id;
      assignment.partnerName = partner.name;
      assignment.partnerPhone = partner.phone;
      assignment.status = DeliveryAssignmentStatus.ASSIGNED;
      assignment.deliveryAddress = formattedAddr.deliveryAddress;
      assignment.villageAddress = formattedAddr.villageAddress;
      assignment.postalCode = formattedAddr.postalCode;
      assignment.deliveryCoordinates = formattedAddr.deliveryCoordinates;
      assignment.city = formattedAddr.city;
      assignment.assignedAt = new Date();
      assignment.assignedByAdmin = adminAuth.adminName || 'Super Admin';
      await assignment.save();
    } else {
      assignment = await DeliveryAssignment.create({
        orderId: order._id,
        orderNumber: order.orderNumber,
        partnerId: partner._id,
        partnerName: partner.name,
        partnerPhone: partner.phone,
        status: DeliveryAssignmentStatus.ASSIGNED,
        codAmount: order.paymentStatus === PaymentStatus.PAID ? 0 : order.totalAmount || 0,
        codCollected: false,
        deliveryAddress: formattedAddr.deliveryAddress,
        villageAddress: formattedAddr.villageAddress,
        postalCode: formattedAddr.postalCode,
        ...(formattedAddr.deliveryCoordinates
          ? { deliveryCoordinates: formattedAddr.deliveryCoordinates }
          : {}),
        city: formattedAddr.city,
        customerName: (typeof shipAddr?.fullName === 'string' ? shipAddr.fullName : '') || 'Customer',
        customerPhone: (typeof shipAddr?.phone === 'string' ? shipAddr.phone : '') || '',
        assignedAt: new Date(),
        assignedByAdmin: adminAuth.adminName || 'Super Admin',
      });
    }

    // Update order status & courier info with authenticated admin attribution
    order.status = OrderStatus.SHIPPED;
    order.courier = `OX Express Rider (${partner.name})`;
    order.trackingNumber = `OX-RIDER-${partner.phone.slice(-4)}-${order.orderNumber.replace(/\D/g, '').slice(-4)}`;
    order.version = (order.version ?? 0) + 1;
    order.lastUpdatedBy = adminAuth.adminId;
    await order.save();

    // Create log entry
    await DeliveryLog.create({
      assignmentId: assignment._id,
      partnerId: partner._id,
      status: 'Assigned to Rider',
      note: `Assigned to ${partner.name} by ${adminAuth.adminName || 'Admin'}`,
    });

    return successResponse(
      assignment.toObject() as unknown as IDeliveryAssignment,
      `Order ${order.orderNumber} assigned to ${partner.name}.`
    );
  } catch (error) {
    return handleActionError(error);
  }
}

export async function reassignOrder(
  assignmentId: string,
  newPartnerId: string,
  expectedVersion: number,
  adminId?: string
): Promise<ActionResult<IDeliveryAssignment>> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:dispatch');
    if (!adminAuth.authorized || !adminAuth.adminId) {
      return errorResponse('Unauthorized: Administrative clearance with dispatch permission required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot reassign order.');
      }
      const assignment = MockDb.getDeliveryAssignmentById(assignmentId);
      const order = assignment ? MockDb.getOrderById(assignment.orderId.toString()) : null;
      if (!order) return errorResponse('Order not found');
      if ((order.version ?? 0) !== expectedVersion) return errorResponse('This was updated by someone else, please refresh');

      const updated = MockDb.reassignDeliveryAssignment(assignmentId, newPartnerId);
      if (!updated) return errorResponse('Assignment not found.');
      return successResponse(updated, 'Order reassigned to new partner.');
    }

    if (!Types.ObjectId.isValid(assignmentId) || !Types.ObjectId.isValid(newPartnerId)) {
      return errorResponse('Invalid Assignment ID or Partner ID.');
    }

    const [assignment, newPartner] = await Promise.all([
      DeliveryAssignment.findById(assignmentId),
      DeliveryPartner.findById(newPartnerId),
    ]);

    if (!assignment) return errorResponse('Assignment record not found.');
    if (!newPartner || newPartner.isDeleted || newPartner.status !== DeliveryPartnerStatus.ACTIVE) {
      return errorResponse('Active new partner not found.');
    }

    const order = await Order.findById(assignment.orderId);
    if (!order) return errorResponse('Order not found.');
    if ((order.version ?? 0) !== expectedVersion) return errorResponse('This was updated by someone else, please refresh');

    const oldPartnerName = assignment.partnerName;
    assignment.partnerId = newPartner._id;
    assignment.partnerName = newPartner.name;
    assignment.partnerPhone = newPartner.phone;
    assignment.status = DeliveryAssignmentStatus.ASSIGNED;
    assignment.assignedAt = new Date();
    assignment.assignedByAdmin = adminAuth.adminName || adminId || 'Super Admin';
    order.version = (order.version ?? 0) + 1;
    order.lastUpdatedBy = adminAuth.adminId;
    await order.save();
    await assignment.save();

    await DeliveryLog.create({
      assignmentId: assignment._id,
      partnerId: newPartner._id,
      status: 'Reassigned',
      note: `Reassigned from ${oldPartnerName} to ${newPartner.name} by admin ${adminAuth.adminId}`,
    });

    return successResponse(
      assignment.toObject() as unknown as IDeliveryAssignment,
      `Order reassigned to ${newPartner.name}.`
    );
  } catch (error) {
    return handleActionError(error);
  }
}

export async function unassignOrder(assignmentId: string, expectedVersion: number): Promise<ActionResult<{ success: boolean }>> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:dispatch');
    if (!adminAuth.authorized || !adminAuth.adminId) {
      return errorResponse('Unauthorized: Administrative clearance with dispatch permission required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot unassign order.');
      }
      const assignment = MockDb.getDeliveryAssignmentById(assignmentId);
      const order = assignment ? MockDb.getOrderById(assignment.orderId.toString()) : null;
      if (!order) return errorResponse('Order not found');
      if ((order.version ?? 0) !== expectedVersion) return errorResponse('This was updated by someone else, please refresh');

      MockDb.deleteDeliveryAssignment(assignmentId);
      return successResponse({ success: true }, 'Order unassigned successfully.');
    }

    if (!Types.ObjectId.isValid(assignmentId)) {
      return errorResponse('Invalid Assignment ID.');
    }

    const assignment = await DeliveryAssignment.findById(assignmentId);
    if (!assignment) return errorResponse('Assignment not found.');

    const order = await Order.findById(assignment.orderId);
    if (!order) return errorResponse('Order not found.');
    if ((order.version ?? 0) !== expectedVersion) return errorResponse('This was updated by someone else, please refresh');

    // Revert order status if found with verified actor attribution
    order.version = (order.version ?? 0) + 1;
    order.lastUpdatedBy = adminAuth.adminId;
    await order.save();
    await Order.findByIdAndUpdate(assignment.orderId, {
      status: OrderStatus.PROCESSING,
      courier: 'TCS',
    });

    await DeliveryAssignment.findByIdAndDelete(assignmentId);
    return successResponse({ success: true }, 'Order unassigned.');
  } catch (error) {
    return handleActionError(error);
  }
}

export async function getAllDeliveryAssignments(filters?: {
  status?: string;
  partnerId?: string;
  city?: string;
  search?: string;
}): Promise<ActionResult<IDeliveryAssignment[]>> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:view');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance with view permission required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const assignments = MockDb.getDeliveryAssignments(filters);
      return successResponse(assignments, 'Delivery assignments retrieved.');
    }

    const query: Record<string, unknown> = {};
    if (filters?.status && filters.status !== 'all') {
      query.status = filters.status;
    }
    if (filters?.partnerId && filters.partnerId !== 'all') {
      query.partnerId = filters.partnerId;
    }
    if (filters?.city && filters.city !== 'all') {
      query.city = filters.city;
    }
    if (filters?.search) {
      const escapedSearch = escapeRegex(filters.search);
      if (escapedSearch) {
        const regex = new RegExp(escapedSearch, 'i');
        query.$or = [
          { orderNumber: regex },
          { customerName: regex },
          { customerPhone: regex },
          { partnerName: regex },
          { deliveryAddress: regex },
        ];
      }
    }

    const list = await DeliveryAssignment.find(query).sort({ assignedAt: -1 }).lean();
    return successResponse(JSON.parse(JSON.stringify(list)), 'Delivery assignments retrieved.');
  } catch (error) {
    return handleActionError(error);
  }
}

export async function getDeliveryDashboardMetrics(): Promise<
  ActionResult<{
    totalPartners: number;
    activePartners: number;
    totalAssignments: number;
    deliveredCount: number;
    outForDeliveryCount: number;
    failedCount: number;
    totalCodInTransit: number;
  }>
> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:view');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance with view permission required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const partners = MockDb.getDeliveryPartners({});
      const assignments = MockDb.getDeliveryAssignments({});
      const activePartners = partners.filter((p) => p.status === DeliveryPartnerStatus.ACTIVE).length;
      const deliveredCount = assignments.filter((a) => a.status === DeliveryAssignmentStatus.DELIVERED).length;
      const outForDeliveryCount = assignments.filter((a) => a.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY).length;
      const failedCount = assignments.filter((a) => a.status === DeliveryAssignmentStatus.FAILED).length;
      const totalCodInTransit = partners.reduce((sum, p) => sum + (p.codCollectedBalance || 0), 0);

      return successResponse(
        {
          totalPartners: partners.length,
          activePartners,
          totalAssignments: assignments.length,
          deliveredCount,
          outForDeliveryCount,
          failedCount,
          totalCodInTransit,
        },
        'Delivery metrics retrieved.'
      );
    }

    const [totalPartners, activePartners, assignments, partners] = await Promise.all([
      DeliveryPartner.countDocuments({ isDeleted: false }),
      DeliveryPartner.countDocuments({ status: DeliveryPartnerStatus.ACTIVE, isDeleted: false }),
      DeliveryAssignment.find({}).lean(),
      DeliveryPartner.find({ isDeleted: false }, { codCollectedBalance: 1 }).lean(),
    ]);

    const deliveredCount = assignments.filter((a) => a.status === DeliveryAssignmentStatus.DELIVERED).length;
    const outForDeliveryCount = assignments.filter((a) => a.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY).length;
    const failedCount = assignments.filter((a) => a.status === DeliveryAssignmentStatus.FAILED).length;
    const totalCodInTransit = partners.reduce((sum, p) => sum + (p.codCollectedBalance || 0), 0);

    return successResponse(
      {
        totalPartners,
        activePartners,
        totalAssignments: assignments.length,
        deliveredCount,
        outForDeliveryCount,
        failedCount,
        totalCodInTransit,
      },
      'Delivery metrics retrieved.'
    );
  } catch (error) {
    return handleActionError(error);
  }
}

/* ==========================================================================
   RIDER PORTAL & MOBILE ACTIONS (/delivery)
   AUTHENTICATED VIA CRYPTOGRAPHIC RIDER SESSION OR ELEVATED ADMIN
   ========================================================================== */

/**
 * Rider Login: verifies phone & password, creates cryptographically signed HTTP-only cookie session.
 */
export async function riderLogin(phone: string, password: string): Promise<ActionResult<IDeliveryPartner>> {
  try {
    if (!phone?.trim() || !password?.trim()) {
      return errorResponse('Mobile phone and password are required.');
    }

    const cleanPhone = normalizePhone(phone);

    let clientIp = '127.0.0.1';
    try {
      const headerList = await headers();
      clientIp = extractClientIp(headerList);
    } catch {
      clientIp = '127.0.0.1';
    }

    const [ipLimit, phoneLimit] = await Promise.all([
      rateLimit(
        `rider-login:ip:${clientIp}`,
        RIDER_LOGIN_IP_MAX_ATTEMPTS,
        RIDER_LOGIN_IP_WINDOW_MS
      ),
      rateLimit(
        `rider-login:phone:${cleanPhone}`,
        RIDER_LOGIN_PHONE_MAX_ATTEMPTS,
        RIDER_LOGIN_PHONE_WINDOW_MS
      ),
    ]);

    const isIpExceeded = !ipLimit.success && !ipLimit.unavailable;
    const isPhoneExceeded = !phoneLimit.success && !phoneLimit.unavailable;
    if (isIpExceeded || isPhoneExceeded) {
      return errorResponse('Too many login attempts. Please wait and try again.');
    }
    if (ipLimit.unavailable || phoneLimit.unavailable) {
      if (process.env.NODE_ENV === 'production') {
        return errorResponse('Login service is temporarily unavailable. Please try again shortly.');
      }
      console.warn('[riderLogin] Rate limit store unavailable in non-production; continuing login.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Rider authentication offline.');
      }
      const mockPartner = MockDb.getDeliveryPartnerByPhone(cleanPhone);
      if (!mockPartner || !mockPartner.password) {
        await bcrypt.compare(password, RIDER_LOGIN_DUMMY_BCRYPT_HASH);
        return errorResponse(RIDER_LOGIN_INVALID_CREDENTIALS_MSG);
      }

      const isBcryptHash =
        mockPartner.password.startsWith('$2a$') ||
        mockPartner.password.startsWith('$2b$') ||
        mockPartner.password.startsWith('$2y$');
      let isMockMatch = false;
      if (isBcryptHash) {
        isMockMatch = await bcrypt.compare(password, mockPartner.password);
      } else {
        await bcrypt.compare(password, RIDER_LOGIN_DUMMY_BCRYPT_HASH);
        isMockMatch = mockPartner.password === password;
      }

      if (!isMockMatch || mockPartner.status !== DeliveryPartnerStatus.ACTIVE) {
        return errorResponse(RIDER_LOGIN_INVALID_CREDENTIALS_MSG);
      }

      const token = signRiderPayload({
        partnerId: mockPartner._id.toString(),
        phone: mockPartner.phone,
        role: 'rider',
        tokenVersion: mockPartner.tokenVersion ?? 0,
        iat: Date.now(),
        exp: Date.now() + RIDER_SESSION_TTL_MS,
      });

      try {
        const cookieStore = await cookies();
        cookieStore.set(RIDER_COOKIE_NAME, token, {
          httpOnly: true,
          secure: process.env.NODE_ENV === 'production',
          sameSite: 'lax',
          path: '/',
          maxAge: Math.floor(RIDER_SESSION_TTL_MS / 1000),
        });
      } catch {
        // Non-HTTP/testing contexts
      }

      const safeMock = { ...mockPartner };
      delete safeMock.password;
      return successResponse(safeMock, `Welcome, ${mockPartner.name}!`);
    }

    const partner = await DeliveryPartner.findOne({ phone: cleanPhone, isDeleted: false }).select('+password');
    if (!partner || !partner.password) {
      await bcrypt.compare(password, RIDER_LOGIN_DUMMY_BCRYPT_HASH);
      return errorResponse(RIDER_LOGIN_INVALID_CREDENTIALS_MSG);
    }

    const isMatch = await partner.comparePassword(password);
    if (!isMatch || partner.status !== DeliveryPartnerStatus.ACTIVE) {
      return errorResponse(RIDER_LOGIN_INVALID_CREDENTIALS_MSG);
    }

    const token = signRiderPayload({
      partnerId: partner._id.toString(),
      phone: partner.phone,
      role: 'rider',
      tokenVersion: partner.tokenVersion ?? 0,
      iat: Date.now(),
      exp: Date.now() + RIDER_SESSION_TTL_MS,
    });

    try {
      const cookieStore = await cookies();
      cookieStore.set(RIDER_COOKIE_NAME, token, {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax',
        path: '/',
        maxAge: Math.floor(RIDER_SESSION_TTL_MS / 1000),
      });
    } catch {
      // Non-HTTP/testing contexts
    }

    const safePartner = partner.toObject();
    delete safePartner.password;
    return successResponse(safePartner as unknown as IDeliveryPartner, `Welcome, ${partner.name}!`);
  } catch (error) {
    return handleActionError(error);
  }
}

/**
 * Rider Logout: clears the HTTP-only session cookie.
 */
export async function riderLogout(): Promise<ActionResult<{ success: boolean }>> {
  try {
    try {
      const cookieStore = await cookies();
      cookieStore.delete(RIDER_COOKIE_NAME);
    } catch {
      // Non-HTTP/testing contexts
    }
    return successResponse({ success: true }, 'Logged out of rider terminal.');
  } catch (error) {
    return handleActionError(error);
  }
}

/**
 * Validates and retrieves the currently authenticated rider's profile from server-side session.
 */
export async function getCurrentRiderProfile(): Promise<ActionResult<IDeliveryPartner>> {
  try {
    const auth = await verifyRiderOrAdminAuth(undefined, 'delivery:view');
    if (!auth.authorized || !auth.partnerId) {
      return errorResponse('Unauthorized: Active rider session required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const partner = MockDb.getDeliveryPartnerById(auth.partnerId);
      if (!partner || partner.status !== DeliveryPartnerStatus.ACTIVE) {
        return errorResponse('Delivery partner account not found or deactivated.');
      }
      if (!auth.isAdmin && (partner.tokenVersion ?? 0) !== (auth.tokenVersion ?? 0)) {
        return errorResponse('Unauthorized: Active rider session required.');
      }
      return successResponse(partner);
    }

    const partner = await DeliveryPartner.findOne({ _id: auth.partnerId, isDeleted: false }).lean();
    if (!partner || partner.status !== DeliveryPartnerStatus.ACTIVE) {
      return errorResponse('Delivery partner account not found or deactivated.');
    }
    if (!auth.isAdmin && (partner.tokenVersion ?? 0) !== (auth.tokenVersion ?? 0)) {
      return errorResponse('Unauthorized: Active rider session required.');
    }

    const safePartner = { ...partner } as Record<string, unknown>;
    delete safePartner.password;
    return successResponse(safePartner as unknown as IDeliveryPartner);
  } catch (error) {
    return handleActionError(error);
  }
}

/**
 * Retrieves delivery assignments belonging exclusively to the authenticated rider.
 */
export async function getRiderAssignments(partnerId?: string): Promise<ActionResult<IDeliveryAssignment[]>> {
  try {
    const auth = await verifyRiderOrAdminAuth(partnerId, 'delivery:view');
    if (!auth.authorized) {
      return errorResponse('Unauthorized: Rider session required.');
    }

    const resolvedPartnerId = auth.isAdmin ? (partnerId || auth.partnerId) : auth.partnerId;
    if (!resolvedPartnerId) {
      return errorResponse('Missing target partner ID.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const assignments = MockDb.getDeliveryAssignments({ partnerId: resolvedPartnerId });
      return successResponse(assignments, 'Rider assignments retrieved.');
    }

    const assignments = await DeliveryAssignment.find({ partnerId: resolvedPartnerId }).sort({ assignedAt: -1 }).lean();
    return successResponse(assignments as unknown as IDeliveryAssignment[], 'Rider assignments retrieved.');
  } catch (error) {
    return handleActionError(error);
  }
}

/**
 * Updates status of a delivery assignment with strict ownership, valid state transitions,
 * and duplicate commission credit protection.
 */
export async function updateRiderAssignmentStatus(
  input: UpdateAssignmentStatusInput
): Promise<ActionResult<IDeliveryAssignment>> {
  try {
    const auth = await verifyRiderOrAdminAuth(input.partnerId, 'delivery:dispatch');
    if (!auth.authorized) {
      return errorResponse('Unauthorized: Rider session required.');
    }

    // Fail-closed validation for optional GPS telemetry before database writes or transaction mutations
    const hasLat = input.lat !== undefined && input.lat !== null;
    const hasLng = input.lng !== undefined && input.lng !== null;
    if (hasLat || hasLng) {
      if (!hasLat || !hasLng) {
        return errorResponse('Both latitude and longitude must be provided for GPS telemetry.');
      }
      const coordValidation = await validateGpsCoordinates(input.lat, input.lng);
      if (!coordValidation.valid) {
        return errorResponse(coordValidation.error || 'Invalid GPS coordinates provided.');
      }
    }

    // Validate optional proofPhotoUrl
    let safePhotoUrl: string | undefined = undefined;
    if (input.photoUrl) {
      const linkCheck = sanitizeSafeLinkUrl(input.photoUrl, { allowExternalHttps: true });
      if (!linkCheck.valid) {
        return errorResponse(linkCheck.error || 'Invalid proof photo URL.');
      }
      safePhotoUrl = linkCheck.sanitized;
    }

    const ALLOWED_DELIVERY_TRANSITIONS: Record<
      DeliveryAssignmentStatus,
      DeliveryAssignmentStatus[]
    > = {
      [DeliveryAssignmentStatus.ASSIGNED]: [
        DeliveryAssignmentStatus.PICKED,
        DeliveryAssignmentStatus.OUT_FOR_DELIVERY,
        DeliveryAssignmentStatus.DELIVERED,
        DeliveryAssignmentStatus.FAILED,
      ],
      [DeliveryAssignmentStatus.PICKED]: [
        DeliveryAssignmentStatus.OUT_FOR_DELIVERY,
        DeliveryAssignmentStatus.DELIVERED,
        DeliveryAssignmentStatus.FAILED,
      ],
      [DeliveryAssignmentStatus.OUT_FOR_DELIVERY]: [
        DeliveryAssignmentStatus.DELIVERED,
        DeliveryAssignmentStatus.FAILED,
      ],
      [DeliveryAssignmentStatus.DELIVERED]: [],
      [DeliveryAssignmentStatus.FAILED]: [],
      [DeliveryAssignmentStatus.RETURNED]: [],
    };

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const assignment = MockDb.getDeliveryAssignmentById(input.assignmentId);
      if (!assignment) return errorResponse('Assignment not found.');

      // Strict assignment ownership check
      if (!auth.isAdmin && assignment.partnerId.toString() !== auth.partnerId) {
        return errorResponse('Unauthorized: You can only update your own assignments.');
      }

      // Prevent duplicate delivery processing / commission credit
      if (input.status === DeliveryAssignmentStatus.DELIVERED) {
        if (assignment.status === DeliveryAssignmentStatus.DELIVERED || assignment.codCollected) {
          return errorResponse('Assignment is already marked as delivered.');
        }
      }

      // Enforce state transition map
      const allowedNext = ALLOWED_DELIVERY_TRANSITIONS[assignment.status] || [];
      if (!allowedNext.includes(input.status)) {
        return errorResponse(
          `Invalid delivery status transition from ${assignment.status} to ${input.status}.`
        );
      }

      const updated = MockDb.updateDeliveryAssignmentStatus(input.assignmentId, {
        ...input,
        photoUrl: safePhotoUrl,
      });
      if (!updated) return errorResponse('Assignment not found.');

      if (input.status === DeliveryAssignmentStatus.DELIVERED) {
        const updatedMockOrder = MockDb.updateOrderStatus(assignment.orderId.toString(), {
          status: OrderStatus.DELIVERED,
          paymentStatus: PaymentStatus.PAID,
        });
        const partner = MockDb.getDeliveryPartnerById(assignment.partnerId.toString());
        if (partner) {
          MockDb.updateDeliveryPartner(assignment.partnerId.toString(), {
            walletDelta: 150,
          });
          partner.codCollectedBalance = (partner.codCollectedBalance || 0) + (assignment.codAmount || 0);
          partner.totalDeliveries = (partner.totalDeliveries || 0) + 1;
        }
        if (updatedMockOrder?.userId) {
          await completeReferralInternal(
            updatedMockOrder.userId.toString(),
            updatedMockOrder._id.toString()
          ).catch(() => null);
        }
      } else if (input.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY) {
        MockDb.updateOrderStatus(assignment.orderId.toString(), {
          status: OrderStatus.OUT_FOR_DELIVERY,
        });
      }

      return successResponse(updated, `Assignment status updated to ${input.status}.`);
    }

    if (!Types.ObjectId.isValid(input.assignmentId)) {
      return errorResponse('Invalid delivery assignment ID.');
    }

    const assignment = await DeliveryAssignment.findById(input.assignmentId);
    if (!assignment) return errorResponse('Assignment not found.');

    // Strict assignment ownership check
    if (!auth.isAdmin && assignment.partnerId.toString() !== auth.partnerId) {
      return errorResponse('Unauthorized: You can only update your own assignments.');
    }

    // Enforce state transition map
    const allowedNext =
      ALLOWED_DELIVERY_TRANSITIONS[assignment.status as DeliveryAssignmentStatus] || [];
    if (!allowedNext.includes(input.status)) {
      return errorResponse(
        `Invalid delivery status transition from ${assignment.status} to ${input.status}.`
      );
    }

    // Concurrency-Safe Delivery Completion & Commission Credit via Mandatory ACID Transaction
    if (input.status === DeliveryAssignmentStatus.DELIVERED) {
      // Early check: if already delivered, reject immediately
      if (assignment.status === DeliveryAssignmentStatus.DELIVERED || assignment.codCollected) {
        return errorResponse('Assignment is already marked as delivered.');
      }

      let session: mongoose.ClientSession | null = null;

      try {
        const mongooseConn = await connectToDatabase();
        if (!mongooseConn || mongooseConn.connection.readyState !== 1) {
          return errorResponse('Database connection unavailable. Cannot process delivery completion.');
        }

        try {
          session = await mongooseConn.startSession();
          session.startTransaction();
        } catch (sessionErr) {
          console.error('[OX Shoes] Transaction session startup failed:', sessionErr);
          return errorResponse('Transaction service unavailable. Please retry in a few moments.');
        }

        // ATOMIC CONDITIONAL UPDATE: Lock delivery transition at MongoDB layer.
        // Include partnerId in filter to enforce assignment ownership directly in DB query.
        const updatedAssignment = await DeliveryAssignment.findOneAndUpdate(
          {
            _id: input.assignmentId,
            partnerId: auth.isAdmin ? assignment.partnerId : auth.partnerId,
            status: { $ne: DeliveryAssignmentStatus.DELIVERED },
            codCollected: { $ne: true },
          },
          {
            $set: {
              status: DeliveryAssignmentStatus.DELIVERED,
              deliveredAt: new Date(),
              codCollected: true,
              ...(input.photoUrl ? { proofPhotoUrl: input.photoUrl } : {}),
              ...(input.note ? { deliveryNotes: input.note } : {}),
            },
          },
          { new: true, session }
        );

        // If atomic update returned null, a competing concurrent request claimed the delivery transition
        if (!updatedAssignment) {
          if (session.inTransaction()) {
            await session.abortTransaction();
          }
          return errorResponse('Assignment is already marked as delivered.');
        }

        // Downstream updates within the transaction session - STRICT VALIDATION REQUIRED
        const updatedOrder = await Order.findByIdAndUpdate(
          updatedAssignment.orderId,
          {
            status: OrderStatus.DELIVERED,
            paymentStatus: PaymentStatus.PAID,
          },
          { session, new: true }
        );

        if (!updatedOrder) {
          throw new AppError('Order record not found.');
        }

        const updatedPartner = await DeliveryPartner.findByIdAndUpdate(
          updatedAssignment.partnerId,
          {
            $inc: {
              totalDeliveries: 1,
              walletBalance: 150, // PKR 150 delivery commission
              codCollectedBalance: updatedAssignment.codAmount || 0,
            },
          },
          { session, new: true }
        );

        if (!updatedPartner) {
          throw new AppError('Delivery partner record not found.');
        }

        const logPayload = {
          assignmentId: updatedAssignment._id,
          partnerId: updatedAssignment.partnerId,
          status: input.status,
          lat: input.lat,
          lng: input.lng,
          note: input.note || input.failureReason,
          photoUrl: input.photoUrl,
        };

        // Pass payload as array to .create() when using sessions
        const logs = await DeliveryLog.create([logPayload], { session });
        if (!logs || logs.length === 0) {
          throw new Error('Audit log creation failed during transaction.');
        }

        await session.commitTransaction();

        if (updatedOrder.userId) {
          try {
            await completeReferralInternal(
              updatedOrder.userId.toString(),
              updatedOrder._id.toString()
            );
          } catch (refErr) {
            console.warn('[Delivery Referral] Auto-complete error on delivery:', refErr);
          }
        }

        return successResponse(
          updatedAssignment.toObject() as unknown as IDeliveryAssignment,
          `Order status updated to ${input.status}.`
        );
      } catch (downstreamErr) {
        if (session && session.inTransaction()) {
          try {
            await session.abortTransaction();
          } catch (abortErr) {
            console.error('[OX Shoes] Transaction abort failed:', abortErr);
          }
        }
        throw downstreamErr;
      } finally {
        if (session) {
          try {
            await session.endSession();
          } catch (endErr) {
            console.error('[OX Shoes] Session termination failed:', endErr);
          }
        }
      }
    }

    // Non-delivered state transitions (PICKED, OUT_FOR_DELIVERY, FAILED)
    assignment.status = input.status;

    if (input.status === DeliveryAssignmentStatus.PICKED) {
      assignment.pickedAt = new Date();
    } else if (input.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY) {
      assignment.outForDeliveryAt = new Date();
      await Order.findByIdAndUpdate(assignment.orderId, { status: OrderStatus.OUT_FOR_DELIVERY });
    } else if (input.status === DeliveryAssignmentStatus.FAILED) {
      assignment.failedAt = new Date();
      assignment.failureReason = input.failureReason || 'Customer unavailable';
      if (input.note) assignment.deliveryNotes = input.note;
    }

    await assignment.save();

    // Log the event with verified actor attribution
    await DeliveryLog.create({
      assignmentId: assignment._id,
      partnerId: assignment.partnerId,
      status: input.status,
      lat: input.lat,
      lng: input.lng,
      note: input.note || input.failureReason,
      photoUrl: input.photoUrl,
    });

    return successResponse(
      assignment.toObject() as unknown as IDeliveryAssignment,
      `Order status updated to ${input.status}.`
    );
  } catch (error) {
    return handleActionError(error);
  }
}

/**
 * Updates live GPS coordinates for the authenticated rider.
 */
export async function updateRiderLocation(
  partnerId: string,
  lat: number,
  lng: number
): Promise<ActionResult<{ success: boolean }>> {
  try {
    const auth = await verifyRiderOrAdminAuth(partnerId, 'delivery:dispatch');
    if (!auth.authorized) {
      return errorResponse('Unauthorized: Rider session required.');
    }

    const targetPartnerId = auth.isAdmin ? partnerId : auth.partnerId;
    if (!targetPartnerId) {
      return errorResponse('Missing partner ID.');
    }

    const coordValidation = await validateGpsCoordinates(lat, lng);
    if (!coordValidation.valid) {
      return errorResponse(coordValidation.error || 'Invalid coordinates provided.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      MockDb.updateDeliveryPartner(targetPartnerId, {
        currentLat: lat,
        currentLng: lng,
        lastLocationUpdate: new Date().toISOString(),
      });
      return successResponse({ success: true }, 'Location updated.');
    }

    await DeliveryPartner.findByIdAndUpdate(targetPartnerId, {
      currentLat: lat,
      currentLng: lng,
      lastLocationUpdate: new Date(),
    });

    return successResponse({ success: true }, 'Rider location updated.');
  } catch (error) {
    return handleActionError(error);
  }
}
