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
  CodCollectionStatus,
  DeliveryAssignmentEndReason,
  DeliveryPartnerStatus,
  DeliveryAssignmentStatus,
  OrderStatus,
  PaymentStatus,
  RiderLedgerActorType,
  UserRole,
  type DeliveryPartnerOperationalDTO,
  type DeliveryPartnerElevatedDTO,
  type DeliveryPartnerClientRecord,
  type IDeliveryAssignment,
  type IDeliveryLog,
  type IDeliveryCoordinates,
  type CreateDeliveryPartnerInput,
  type UpdateDeliveryPartnerInput,
  type AssignOrderInput,
  type UpdateAssignmentStatusInput,
  type RiderLedgerActorInput,
} from '@/types';
import {
  resolveCityCoordinates,
  isValidCoordinatePair,
  calculateHaversineDistance,
  validateGpsCoordinates,
} from '@/lib/cities';
import { successResponse, errorResponse, type ActionResult } from '@/lib/response';
import { AppError, handleActionError } from '@/lib/error-handler';
import { Types } from 'mongoose';
import bcrypt from 'bcryptjs';
import { cookies, headers } from 'next/headers';
import {
  isElevatedAdminRole,
  verifyDepartmentAuth,
  verifyDeliveryAdminAuth,
  verifyElevatedAdminAuth,
} from '@/lib/auth-guard';
import { Department } from '@/types';
import { escapeRegex, sanitizeSafeLinkUrl } from '@/lib/sanitize';
import { completeReferralInternal } from '@/lib/services/referral.service';
import { extractClientIp, rateLimit } from '@/lib/rate-limit';
import {
  createDeliveryPartnerWithLedger,
  isPhoneDuplicateKeyError,
  normalizeRiderPhone,
} from '@/lib/services/rider-registration.service';
import { recordDeliveryCompletionEntries } from '@/lib/services/rider-ledger.service';
import { executeWithOptionalTransaction } from '@/lib/services/wallet.service';
import {
  buildOrderSnapshotRestoreUpdate,
  canAssignOrderStatus,
  canReassignAssignment,
  canUnassignAssignment,
  evaluateDeliveryCompletionCod,
  isAssignmentActive,
  isCityCompatible,
  isTerminalOrderStatus,
} from '@/lib/delivery-lifecycle';

function isMongoDuplicateKeyError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const candidate = err as { code?: unknown; message?: unknown };
  if (candidate.code === 11000) return true;
  return typeof candidate.message === 'string' && candidate.message.includes('E11000');
}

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

export type {
  DeliveryPartnerOperationalDTO,
  DeliveryPartnerElevatedDTO,
  DeliveryPartnerClientRecord,
} from '@/types';

const MANAGER_PARTNER_SELECT_PROJECTION =
  '-password -tokenVersion -walletBalance -codCollectedBalance';
const ADMIN_PARTNER_SELECT_PROJECTION = '-password -tokenVersion';

function toPlainIsoValue(value: unknown): string | undefined {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    return value;
  }
  return undefined;
}

function serializeDeliveryPartnerDto(
  rawInput: unknown,
  includeFinancials: true
): DeliveryPartnerElevatedDTO;
function serializeDeliveryPartnerDto(
  rawInput: unknown,
  includeFinancials: false
): DeliveryPartnerOperationalDTO;
function serializeDeliveryPartnerDto(
  rawInput: unknown,
  includeFinancials: boolean
): DeliveryPartnerClientRecord;
function serializeDeliveryPartnerDto(
  rawInput: unknown,
  includeFinancials: boolean
): DeliveryPartnerClientRecord {
  const raw = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as Record<string, unknown>;
  const rawId = raw._id;
  const serializedId =
    rawId != null && typeof (rawId as { toString?: () => string }).toString === 'function'
      ? (rawId as { toString: () => string }).toString()
      : String(rawId ?? '');

  const baseDto: DeliveryPartnerOperationalDTO = {
    _id: serializedId,
    name: typeof raw.name === 'string' ? raw.name : '',
    phone: typeof raw.phone === 'string' ? raw.phone : '',
    cnic: typeof raw.cnic === 'string' ? raw.cnic : '',
    bikeNumber: typeof raw.bikeNumber === 'string' ? raw.bikeNumber : '',
    area: typeof raw.area === 'string' ? raw.area : '',
    city: typeof raw.city === 'string' ? raw.city : '',
    status: raw.status as DeliveryPartnerStatus,
    totalDeliveries: typeof raw.totalDeliveries === 'number' ? raw.totalDeliveries : 0,
    rating: typeof raw.rating === 'number' ? raw.rating : 5.0,
    photo: typeof raw.photo === 'string' ? raw.photo : '',
    isDeleted: Boolean(raw.isDeleted),
    createdAt: toPlainIsoValue(raw.createdAt) ?? '',
    updatedAt: toPlainIsoValue(raw.updatedAt) ?? '',
  };

  if (typeof raw.role === 'string') baseDto.role = raw.role;
  if (typeof raw.currentLoad === 'number') baseDto.currentLoad = raw.currentLoad;
  if (typeof raw.currentLat === 'number') baseDto.currentLat = raw.currentLat;
  if (typeof raw.currentLng === 'number') baseDto.currentLng = raw.currentLng;
  const lastLocationUpdate = toPlainIsoValue(raw.lastLocationUpdate);
  if (lastLocationUpdate !== undefined) baseDto.lastLocationUpdate = lastLocationUpdate;
  if (typeof raw.createdByAdminId === 'string') baseDto.createdByAdminId = raw.createdByAdminId;

  if (includeFinancials) {
    const elevatedDto: DeliveryPartnerElevatedDTO = {
      ...baseDto,
      walletBalance:
        typeof raw.walletBalance === 'number' && Number.isFinite(raw.walletBalance)
          ? raw.walletBalance
          : 0,
      codCollectedBalance:
        typeof raw.codCollectedBalance === 'number' && Number.isFinite(raw.codCollectedBalance)
          ? raw.codCollectedBalance
          : 0,
    };
    return elevatedDto;
  }

  return baseDto;
}

export async function getAllDeliveryPartners(filters?: {
  city?: string;
  status?: string;
  search?: string;
}): Promise<ActionResult<DeliveryPartnerClientRecord[]>> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:view');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance with view permission required.');
    }
    const includeFinancials = isElevatedAdminRole(adminAuth.role);

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const mockPartners = MockDb.getDeliveryPartners(filters);
      return successResponse(
        mockPartners.map((partner) => serializeDeliveryPartnerDto(partner, includeFinancials)),
        'Delivery partners fetched from store.'
      );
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

    const partners = await DeliveryPartner.find(query)
      .select(includeFinancials ? ADMIN_PARTNER_SELECT_PROJECTION : MANAGER_PARTNER_SELECT_PROJECTION)
      .sort({ createdAt: -1 })
      .lean();
    return successResponse(
      partners.map((partner) => serializeDeliveryPartnerDto(partner, includeFinancials)),
      'Delivery partners retrieved.'
    );
  } catch (error) {
    return handleActionError(error);
  }
}

export async function getDeliveryPartnerById(id: string): Promise<ActionResult<DeliveryPartnerClientRecord | null>> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:view');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance with view permission required.');
    }
    const includeFinancials = isElevatedAdminRole(adminAuth.role);

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable.');
      }
      const partner = MockDb.getDeliveryPartnerById(id);
      return successResponse(
        partner ? serializeDeliveryPartnerDto(partner, includeFinancials) : null,
        'Delivery partner retrieved.'
      );
    }

    if (!Types.ObjectId.isValid(id)) {
      return errorResponse('Invalid delivery partner ID.');
    }

    const partner = await DeliveryPartner.findOne({ _id: id, isDeleted: false })
      .select(includeFinancials ? ADMIN_PARTNER_SELECT_PROJECTION : MANAGER_PARTNER_SELECT_PROJECTION)
      .lean();
    return successResponse(
      partner ? serializeDeliveryPartnerDto(partner, includeFinancials) : null,
      'Delivery partner retrieved.'
    );
  } catch (error) {
    return handleActionError(error);
  }
}

export async function createDeliveryPartner(
  input: CreateDeliveryPartnerInput
): Promise<ActionResult<DeliveryPartnerClientRecord>> {
  try {
    // Creating a rider account sets an initial password; restrict to elevated admins (SUPER_ADMIN / ADMIN).
    const adminAuth = await verifyElevatedAdminAuth();
    if (!adminAuth.authorized || !adminAuth.userId || !adminAuth.role) {
      return errorResponse(
        'Unauthorized: Elevated administrator clearance required to create delivery partner accounts with an initial password.'
      );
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

    const cleanPhone = normalizeRiderPhone(input.phone);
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
        createdByAdminId: adminAuth.userId,
      });

      const includeFinancials = isElevatedAdminRole(adminAuth.role);
      return successResponse(
        serializeDeliveryPartnerDto(newMock, includeFinancials),
        `Delivery Partner ${newMock.name} created in offline mock mode (no ledger entries created).`
      );
    }

    // Soft-deleted phone numbers remain reserved under the global unique phone index.
    const existing = await DeliveryPartner.findOne({ phone: cleanPhone });
    if (existing) {
      return errorResponse(
        `A delivery partner with phone ${cleanPhone} already exists (active or deactivated).`
      );
    }

    const { partner } = await createDeliveryPartnerWithLedger({
      partnerData: {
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
      },
      actorContext: {
        userId: adminAuth.userId,
        role: adminAuth.role,
      },
    });

    const includeFinancials = isElevatedAdminRole(adminAuth.role);
    const partnerObj = partner.toObject();
    return successResponse(
      serializeDeliveryPartnerDto(partnerObj, includeFinancials),
      `Delivery partner ${partner.name} registered.`
    );
  } catch (error) {
    if (isPhoneDuplicateKeyError(error)) {
      return errorResponse(
        'A delivery partner with this phone number already exists (active or deactivated).'
      );
    }
    return handleActionError(error);
  }
}

export async function updateDeliveryPartner(
  input: UpdateDeliveryPartnerInput
): Promise<ActionResult<DeliveryPartnerClientRecord>> {
  try {
    const hasWalletDelta = input.walletDelta !== undefined && input.walletDelta !== null;
    const hasResetCod = input.resetCod !== undefined && input.resetCod !== null;
    const attemptsFinancialMutation = hasWalletDelta || (hasResetCod && input.resetCod !== false);

    if (attemptsFinancialMutation) {
      // Elevated admin (SUPER_ADMIN / ADMIN) is mandatory even for deprecated financial inputs.
      // Persisted manager permissions such as delivery:settle are intentionally ignored.
      const elevatedAuth = await verifyElevatedAdminAuth();
      if (!elevatedAuth.authorized) {
        return errorResponse('Unauthorized: Elevated administrator clearance required for financial operations.');
      }
      if (hasWalletDelta) {
        return errorResponse(
          'Direct wallet adjustments are deprecated and disabled. Use the ledger adjustment workflow.'
        );
      }
      return errorResponse(
        'Direct COD balance resets are deprecated and disabled. Use partial COD settlement with an explicit amountReceived.'
      );
    }

    const attemptsPasswordChange =
      input.password !== undefined &&
      input.password !== null &&
      (typeof input.password !== 'string' || input.password.length > 0);

    // Setting/resetting a rider password requires elevated admin (SUPER_ADMIN / ADMIN).
    // Non-password partner profile updates retain delivery:partners authorization.
    const adminAuth = attemptsPasswordChange
      ? await verifyElevatedAdminAuth()
      : await verifyDeliveryAdminAuth('delivery:partners');
    if (!adminAuth.authorized) {
      return errorResponse(
        attemptsPasswordChange
          ? 'Unauthorized: Elevated administrator clearance required to reset a rider password.'
          : 'Unauthorized: Administrative clearance with partner management permission required.'
      );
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

    const includeFinancials = isElevatedAdminRole(adminAuth.role);

    if (!isDatabaseConnected()) {
      if (!canUseMockDatabase()) {
        return errorResponse('Database connection unavailable. Cannot update delivery partner.');
      }
      // Explicit allowlist matching UpdateDeliveryPartnerInput and the MongoDB branch.
      // Never forward arbitrary caller-supplied fields (including walletDelta, resetCod,
      // walletBalance, codCollectedBalance, or internal-only flags) to MockDb.
      const mockInput: Pick<
        UpdateDeliveryPartnerInput,
        'name' | 'phone' | 'cnic' | 'bikeNumber' | 'area' | 'city' | 'status' | 'photo' | 'password'
      > = {};
      if (input.name) mockInput.name = input.name.trim();
      if (input.phone) mockInput.phone = normalizePhone(input.phone);
      if (input.cnic) mockInput.cnic = input.cnic.trim();
      if (input.bikeNumber) mockInput.bikeNumber = input.bikeNumber.trim().toUpperCase();
      if (input.area) mockInput.area = input.area.trim();
      if (input.city) mockInput.city = input.city.trim();
      if (input.status) mockInput.status = input.status;
      if (safeUpdatePhoto !== undefined) mockInput.photo = safeUpdatePhoto;
      if (trimmedNewPassword !== undefined) mockInput.password = trimmedNewPassword;
      const updated = MockDb.updateDeliveryPartner(input.id, mockInput);
      if (!updated) return errorResponse('Delivery partner not found.');
      return successResponse(
        serializeDeliveryPartnerDto(updated, includeFinancials),
        'Delivery partner updated successfully.'
      );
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

    await partner.save();
    const partnerObj = partner.toObject();
    return successResponse(
      serializeDeliveryPartnerDto(partnerObj, includeFinancials),
      'Delivery partner updated.'
    );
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
  void partnerId;
  try {
    // Elevated admin (SUPER_ADMIN / ADMIN) is required before returning the deprecation response
    // to prevent unauthorized probing and ignore legacy persisted manager delivery:settle permissions.
    const elevatedAuth = await verifyElevatedAdminAuth();
    if (!elevatedAuth.authorized) {
      return errorResponse('Unauthorized: Elevated administrator clearance required.');
    }

    return errorResponse(
      'Direct full COD settlement is deprecated and disabled. Use partial COD settlement with an explicit amountReceived.'
    );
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
): Promise<ActionResult<Array<DeliveryPartnerClientRecord & { distanceKm?: number }>>> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:dispatch');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance with dispatch permission required.');
    }
    const includeFinancials = isElevatedAdminRole(adminAuth.role);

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
          const dto: DeliveryPartnerClientRecord & { distanceKm?: number } = {
            ...serializeDeliveryPartnerDto(r, includeFinancials),
            ...(distanceKm !== undefined ? { distanceKm } : {}),
          };
          return dto;
        })
      );
      enriched.sort((a, b) => (a.distanceKm ?? Number.MAX_SAFE_INTEGER) - (b.distanceKm ?? Number.MAX_SAFE_INTEGER));
      return successResponse(enriched, 'Active riders retrieved.');
    }

    const riders = await DeliveryPartner.find({
      city,
      status: DeliveryPartnerStatus.ACTIVE,
      isDeleted: false,
    })
      .select(includeFinancials ? ADMIN_PARTNER_SELECT_PROJECTION : MANAGER_PARTNER_SELECT_PROJECTION)
      .lean();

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
        const dto: DeliveryPartnerClientRecord & { distanceKm?: number } = {
          ...serializeDeliveryPartnerDto(r, includeFinancials),
          ...(distanceKm !== undefined ? { distanceKm } : {}),
        };
        return dto;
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
      if (!partner || partner.isDeleted || partner.status !== DeliveryPartnerStatus.ACTIVE) {
        return errorResponse('Active delivery partner not found.');
      }
      if (!canAssignOrderStatus(order.status)) {
        return errorResponse('Cannot assign a delivered, cancelled, or returned order.');
      }
      if (!isCityCompatible(order.shippingAddress?.city, partner.city)) {
        return errorResponse('City mismatch');
      }
      if ((order.version ?? 0) !== input.expectedVersion) {
        return errorResponse('This was updated by someone else, please refresh');
      }

      const existingActive = MockDb.getDeliveryAssignments().find(
        (a) => a.orderId.toString() === order._id.toString() && isAssignmentActive(a)
      );
      if (existingActive) {
        return errorResponse(
          'Order already has an active delivery assignment. Use reassign instead.'
        );
      }

      const rawTotal = order.totalAmount ?? 0;
      const isPrepaidOrZero = order.paymentStatus === PaymentStatus.PAID || rawTotal <= 0;
      const codAmount = isPrepaidOrZero ? 0 : rawTotal;
      const codCollectionStatus =
        codAmount > 0 ? CodCollectionStatus.PENDING : CodCollectionStatus.NOT_APPLICABLE;

      const shipAddr = order.shippingAddress as unknown as Record<string, unknown> | undefined;
      const formattedAddr = formatAssignmentDeliveryAddress(shipAddr, partner.city);
      const assignment = MockDb.createDeliveryAssignment({
        orderId: order._id.toString(),
        orderNumber: order.orderNumber,
        partnerId: partner._id.toString(),
        partnerName: partner.name,
        partnerPhone: partner.phone,
        status: DeliveryAssignmentStatus.ASSIGNED,
        isActive: true,
        previousOrderStatus: order.status,
        ...(order.courier ? { previousCourier: order.courier } : {}),
        codAmount,
        codCollected: false,
        codCollectionStatus,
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
        courier: `OX Express Rider (${partner.name})`,
        trackingNumber: `OX-RIDER-${partner.phone.slice(-4)}-${order.orderNumber.replace(/\D/g, '').slice(-4)}`,
        riderId: partner._id.toString(),
        riderStatus: 'assigned',
        version: (order.version ?? 0) + 1,
      });

      return successResponse(assignment, `Order ${order.orderNumber} assigned to ${partner.name}.`);
    }

    if (!Types.ObjectId.isValid(input.orderId) || !Types.ObjectId.isValid(input.partnerId)) {
      return errorResponse('Invalid Order ID or Delivery Partner ID.');
    }

    try {
      return await executeWithOptionalTransaction<ActionResult<IDeliveryAssignment>>(
        async (session) => {
          if (!session) {
            throw new AppError('Active MongoDB transaction session is required.');
          }

          const [order, partner] = await Promise.all([
            Order.findById(input.orderId).session(session),
            DeliveryPartner.findById(input.partnerId).session(session),
          ]);

          if (!order) return errorResponse('Order not found.');
          if (!partner || partner.isDeleted || partner.status !== DeliveryPartnerStatus.ACTIVE) {
            return errorResponse('Active delivery partner not found.');
          }
          if (!canAssignOrderStatus(order.status)) {
            return errorResponse('Cannot assign a delivered, cancelled, or returned order.');
          }
          if (!isCityCompatible(order.shippingAddress?.city, partner.city)) {
            return errorResponse('City mismatch');
          }
          if ((order.version ?? 0) !== input.expectedVersion) {
            return errorResponse('This was updated by someone else, please refresh');
          }

          const existingActive = await DeliveryAssignment.findOne({
            orderId: order._id,
            isActive: { $ne: false },
          })
            .select('_id')
            .session(session)
            .lean();
          if (existingActive) {
            return errorResponse(
              'Order already has an active delivery assignment. Use reassign instead.'
            );
          }

          const rawTotal = order.totalAmount ?? 0;
          const isPrepaidOrZero = order.paymentStatus === PaymentStatus.PAID || rawTotal <= 0;
          const codAmount = isPrepaidOrZero ? 0 : rawTotal;
          const codCollectionStatus =
            codAmount > 0 ? CodCollectionStatus.PENDING : CodCollectionStatus.NOT_APPLICABLE;

          const shipAddr = order.shippingAddress as unknown as Record<string, unknown> | undefined;
          const formattedAddr = formatAssignmentDeliveryAddress(shipAddr, partner.city);
          const now = new Date();
          const trackingNumber = `OX-RIDER-${partner.phone.slice(-4)}-${order.orderNumber.replace(/\D/g, '').slice(-4)}`;

          // Atomic version and status CAS on Order before creating assignment
          const updatedOrder = await Order.findOneAndUpdate(
            {
              _id: order._id,
              version: input.expectedVersion,
              status: {
                $nin: [
                  OrderStatus.DELIVERED,
                  OrderStatus.CANCELLED,
                  OrderStatus.RETURNED,
                ],
              },
            },
            {
              $set: {
                status: OrderStatus.SHIPPED,
                courier: `OX Express Rider (${partner.name})`,
                trackingNumber,
                riderId: partner._id,
                riderStatus: 'assigned',
                lastUpdatedBy: adminAuth.adminId,
              },
              $inc: { version: 1 },
            },
            { new: true, session }
          );

          if (!updatedOrder) {
            return errorResponse('This was updated by someone else, please refresh');
          }

          const createdDocs = await DeliveryAssignment.create(
            [
              {
                orderId: order._id,
                orderNumber: order.orderNumber,
                partnerId: partner._id,
                partnerName: partner.name,
                partnerPhone: partner.phone,
                status: DeliveryAssignmentStatus.ASSIGNED,
                isActive: true,
                previousOrderStatus: order.status,
                ...(order.courier ? { previousCourier: order.courier } : {}),
                codAmount,
                codCollected: false,
                codCollectionStatus,
                deliveryAddress: formattedAddr.deliveryAddress,
                villageAddress: formattedAddr.villageAddress,
                postalCode: formattedAddr.postalCode,
                ...(formattedAddr.deliveryCoordinates
                  ? { deliveryCoordinates: formattedAddr.deliveryCoordinates }
                  : {}),
                city: formattedAddr.city,
                customerName: (typeof shipAddr?.fullName === 'string' ? shipAddr.fullName : '') || 'Customer',
                customerPhone: (typeof shipAddr?.phone === 'string' ? shipAddr.phone : '') || '',
                assignedAt: now,
                assignedByAdmin: adminAuth.adminName || 'Super Admin',
              },
            ],
            { session }
          );
          const assignment = createdDocs[0];

          await DeliveryLog.create(
            [
              {
                assignmentId: assignment._id,
                partnerId: partner._id,
                status: 'Assigned to Rider',
                note: `Assigned to ${partner.name} by ${adminAuth.adminName || 'Admin'}`,
              },
            ],
            { session }
          );

          return successResponse(
            assignment.toObject() as unknown as IDeliveryAssignment,
            `Order ${order.orderNumber} assigned to ${partner.name}.`
          );
        },
        { allowStandaloneFallback: false }
      );
    } catch (txErr: unknown) {
      if (isMongoDuplicateKeyError(txErr)) {
        return errorResponse(
          'Order already has an active delivery assignment. Please refresh and use reassign.'
        );
      }
      throw txErr;
    }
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
      if (!assignment) return errorResponse('Assignment record not found.');
      if (!isAssignmentActive(assignment)) {
        return errorResponse('Cannot reassign a closed delivery assignment.');
      }
      if (!canReassignAssignment(assignment)) {
        return errorResponse(
          'Cannot reassign after pickup. Confirm physical handover or return before reassigning.'
        );
      }
      const order = MockDb.getOrderById(assignment.orderId.toString());
      if (!order) return errorResponse('Order not found');
      if ((order.version ?? 0) !== expectedVersion) {
        return errorResponse('This was updated by someone else, please refresh');
      }
      const newPartner = MockDb.getDeliveryPartnerById(newPartnerId);
      if (!newPartner || newPartner.isDeleted || newPartner.status !== DeliveryPartnerStatus.ACTIVE) {
        return errorResponse('Active new partner not found.');
      }
      if (!canAssignOrderStatus(order.status)) {
        return errorResponse('Cannot reassign a delivered, cancelled, or returned order.');
      }
      if (!isCityCompatible(order.shippingAddress?.city, newPartner.city)) {
        return errorResponse('City mismatch');
      }

      const updated = MockDb.reassignDeliveryAssignment(
        assignmentId,
        newPartnerId,
        adminAuth.adminId
      );
      if (!updated) return errorResponse('Assignment not found.');

      MockDb.updateOrderStatus(order._id.toString(), {
        courier: `OX Express Rider (${newPartner.name})`,
        trackingNumber: `OX-RIDER-${newPartner.phone.slice(-4)}-${order.orderNumber.replace(/\D/g, '').slice(-4)}`,
        riderId: newPartner._id.toString(),
        riderStatus: 'assigned',
        version: (order.version ?? 0) + 1,
      });

      return successResponse(updated, `Order reassigned to ${newPartner.name}.`);
    }

    if (!Types.ObjectId.isValid(assignmentId) || !Types.ObjectId.isValid(newPartnerId)) {
      return errorResponse('Invalid Assignment ID or Partner ID.');
    }

    try {
      return await executeWithOptionalTransaction<ActionResult<IDeliveryAssignment>>(
        async (session) => {
          if (!session) {
            throw new AppError('Active MongoDB transaction session is required.');
          }

          const [assignment, newPartner] = await Promise.all([
            DeliveryAssignment.findById(assignmentId).session(session),
            DeliveryPartner.findById(newPartnerId).session(session),
          ]);

          if (!assignment) return errorResponse('Assignment record not found.');
          if (!isAssignmentActive(assignment)) {
            return errorResponse('Cannot reassign a closed delivery assignment.');
          }
          if (!canReassignAssignment(assignment)) {
            return errorResponse(
              'Cannot reassign after pickup. Confirm physical handover or return before reassigning.'
            );
          }
          if (!newPartner || newPartner.isDeleted || newPartner.status !== DeliveryPartnerStatus.ACTIVE) {
            return errorResponse('Active new partner not found.');
          }

          const order = await Order.findById(assignment.orderId).session(session);
          if (!order) return errorResponse('Order not found.');
          if (!canAssignOrderStatus(order.status)) {
            return errorResponse('Cannot reassign a delivered, cancelled, or returned order.');
          }
          if (!isCityCompatible(order.shippingAddress?.city, newPartner.city)) {
            return errorResponse('City mismatch');
          }
          if ((order.version ?? 0) !== expectedVersion) {
            return errorResponse('This was updated by someone else, please refresh');
          }

          const now = new Date();
          const oldPartnerName = assignment.partnerName;

          // Q3/Q4: Soft-close old assignment while preserving operational status (`assigned`)
          const closedOld = await DeliveryAssignment.findOneAndUpdate(
            {
              _id: assignment._id,
              isActive: { $ne: false },
              status: DeliveryAssignmentStatus.ASSIGNED,
            },
            {
              $set: {
                isActive: false,
                endedAt: now,
                endedBy: adminAuth.adminId,
                endReason: DeliveryAssignmentEndReason.REASSIGNED,
              },
            },
            { new: true, session }
          );

          if (!closedOld) {
            return errorResponse(
              'Assignment is no longer in reassignable assigned state. Please refresh.'
            );
          }

          const trackingNumber = `OX-RIDER-${newPartner.phone.slice(-4)}-${order.orderNumber.replace(/\D/g, '').slice(-4)}`;

          // Atomic version and status CAS on Order
          const updatedOrder = await Order.findOneAndUpdate(
            {
              _id: order._id,
              version: expectedVersion,
              status: {
                $nin: [
                  OrderStatus.DELIVERED,
                  OrderStatus.CANCELLED,
                  OrderStatus.RETURNED,
                ],
              },
            },
            {
              $set: {
                courier: `OX Express Rider (${newPartner.name})`,
                trackingNumber,
                riderId: newPartner._id,
                riderStatus: 'assigned',
                lastUpdatedBy: adminAuth.adminId,
              },
              $inc: { version: 1 },
            },
            { new: true, session }
          );

          if (!updatedOrder) {
            return errorResponse('This was updated by someone else, please refresh');
          }

          // Create NEW assignment record (never overwrite history)
          const codAmount = assignment.codAmount ?? 0;
          const codCollectionStatus =
            codAmount > 0 ? CodCollectionStatus.PENDING : CodCollectionStatus.NOT_APPLICABLE;

          const newDocs = await DeliveryAssignment.create(
            [
              {
                orderId: assignment.orderId,
                orderNumber: assignment.orderNumber,
                partnerId: newPartner._id,
                partnerName: newPartner.name,
                partnerPhone: newPartner.phone,
                status: DeliveryAssignmentStatus.ASSIGNED,
                isActive: true,
                ...(assignment.previousOrderStatus
                  ? { previousOrderStatus: assignment.previousOrderStatus }
                  : {}),
                ...(assignment.previousCourier
                  ? { previousCourier: assignment.previousCourier }
                  : {}),
                codAmount,
                codCollected: false,
                codCollectionStatus,
                deliveryAddress: assignment.deliveryAddress,
                villageAddress: assignment.villageAddress,
                postalCode: assignment.postalCode,
                ...(assignment.deliveryCoordinates
                  ? { deliveryCoordinates: assignment.deliveryCoordinates }
                  : {}),
                city: assignment.city,
                customerName: assignment.customerName,
                customerPhone: assignment.customerPhone,
                assignedAt: now,
                assignedByAdmin: adminAuth.adminName || adminId || 'Super Admin',
              },
            ],
            { session }
          );
          const newAssignment = newDocs[0];

          await DeliveryLog.create(
            [
              {
                assignmentId: newAssignment._id,
                partnerId: newPartner._id,
                status: 'Reassigned',
                note: `Reassigned from ${oldPartnerName} to ${newPartner.name} by admin ${adminAuth.adminId}`,
              },
            ],
            { session }
          );

          return successResponse(
            newAssignment.toObject() as unknown as IDeliveryAssignment,
            `Order reassigned to ${newPartner.name}.`
          );
        },
        { allowStandaloneFallback: false }
      );
    } catch (txErr: unknown) {
      if (isMongoDuplicateKeyError(txErr)) {
        return errorResponse(
          'A concurrent assignment change occurred. Please refresh and try again.'
        );
      }
      throw txErr;
    }
  } catch (error) {
    return handleActionError(error);
  }
}

export async function unassignOrder(
  assignmentId: string,
  expectedVersion: number
): Promise<ActionResult<{ success: boolean }>> {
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
      if (!assignment) return errorResponse('Assignment not found.');
      if (!canUnassignAssignment(assignment)) {
        return errorResponse('Cannot unassign a closed or delivered assignment.');
      }
      const order = MockDb.getOrderById(assignment.orderId.toString());
      if (!order) return errorResponse('Order not found');
      if (isTerminalOrderStatus(order.status)) {
        return errorResponse('Cannot unassign a delivered, cancelled, or returned order.');
      }
      if ((order.version ?? 0) !== expectedVersion) {
        return errorResponse('This was updated by someone else, please refresh');
      }

      const restoreSpec = buildOrderSnapshotRestoreUpdate(order, assignment, {
        actorId: adminAuth.adminId,
        riderStatus: 'pending',
      });

      MockDb.closeDeliveryAssignment(
        assignmentId,
        DeliveryAssignmentEndReason.UNASSIGNED,
        adminAuth.adminId
      );
      MockDb.updateOrderStatus(order._id.toString(), {
        status: restoreSpec.$set.status,
        courier: restoreSpec.$set.courier,
        riderId: null,
        riderStatus: 'pending',
        ...(restoreSpec.$unset ? { trackingNumber: undefined } : {}),
        version: (order.version ?? 0) + 1,
      });

      return successResponse({ success: true }, 'Order unassigned successfully.');
    }

    if (!Types.ObjectId.isValid(assignmentId)) {
      return errorResponse('Invalid Assignment ID.');
    }

    const actorAdminId = adminAuth.adminId;

    return await executeWithOptionalTransaction<ActionResult<{ success: boolean }>>(
      async (session) => {
        if (!session) {
          throw new AppError('Active MongoDB transaction session is required.');
        }

        const assignment = await DeliveryAssignment.findById(assignmentId).session(session);
        if (!assignment) return errorResponse('Assignment not found.');
        if (!canUnassignAssignment(assignment)) {
          return errorResponse('Cannot unassign a closed or delivered assignment.');
        }

        const order = await Order.findById(assignment.orderId).session(session);
        if (!order) return errorResponse('Order not found.');
        if (isTerminalOrderStatus(order.status)) {
          return errorResponse('Cannot unassign a delivered, cancelled, or returned order.');
        }
        if ((order.version ?? 0) !== expectedVersion) {
          return errorResponse('This was updated by someone else, please refresh');
        }

        const now = new Date();

        // Soft-close assignment (NEVER delete historical records)
        const closed = await DeliveryAssignment.findOneAndUpdate(
          {
            _id: assignment._id,
            isActive: { $ne: false },
            status: { $ne: DeliveryAssignmentStatus.DELIVERED },
          },
          {
            $set: {
              isActive: false,
              endedAt: now,
              endedBy: actorAdminId,
              endReason: DeliveryAssignmentEndReason.UNASSIGNED,
            },
          },
          { new: true, session }
        );

        if (!closed) {
          return errorResponse('Assignment is already closed or delivered.');
        }

        const restoreUpdate = buildOrderSnapshotRestoreUpdate(order, assignment, {
          actorId: actorAdminId,
          riderStatus: 'pending',
        });

        // Atomic version and non-terminal status CAS restore on Order
        const restoredOrder = await Order.findOneAndUpdate(
          {
            _id: order._id,
            version: expectedVersion,
            status: {
              $nin: [OrderStatus.DELIVERED, OrderStatus.CANCELLED, OrderStatus.RETURNED],
            },
          },
          restoreUpdate,
          { new: true, session }
        );

        if (!restoredOrder) {
          return errorResponse('This was updated by someone else, please refresh');
        }

        await DeliveryLog.create(
          [
            {
              assignmentId: assignment._id,
              partnerId: assignment.partnerId,
              status: 'Unassigned',
              note: `Unassigned by admin ${adminAuth.adminId}; order restored to ${restoreUpdate.$set.status}`,
            },
          ],
          { session }
        );

        return successResponse({ success: true }, 'Order unassigned.');
      },
      { allowStandaloneFallback: false }
    );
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
    totalCodInTransit?: number;
  }>
> {
  try {
    const adminAuth = await verifyDeliveryAdminAuth('delivery:view');
    if (!adminAuth.authorized) {
      return errorResponse('Unauthorized: Administrative clearance with view permission required.');
    }
    const includeFinancials = isElevatedAdminRole(adminAuth.role);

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

      const baseMetrics = {
        totalPartners: partners.length,
        activePartners,
        totalAssignments: assignments.length,
        deliveredCount,
        outForDeliveryCount,
        failedCount,
      };

      if (includeFinancials) {
        const totalCodInTransit = partners.reduce((sum, p) => sum + (p.codCollectedBalance || 0), 0);
        return successResponse(
          {
            ...baseMetrics,
            totalCodInTransit,
          },
          'Delivery metrics retrieved.'
        );
      }

      return successResponse(baseMetrics, 'Delivery metrics retrieved.');
    }

    if (!includeFinancials) {
      const [totalPartners, activePartners, assignments] = await Promise.all([
        DeliveryPartner.countDocuments({ isDeleted: false }),
        DeliveryPartner.countDocuments({ status: DeliveryPartnerStatus.ACTIVE, isDeleted: false }),
        DeliveryAssignment.find({}).lean(),
      ]);

      const deliveredCount = assignments.filter((a) => a.status === DeliveryAssignmentStatus.DELIVERED).length;
      const outForDeliveryCount = assignments.filter((a) => a.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY).length;
      const failedCount = assignments.filter((a) => a.status === DeliveryAssignmentStatus.FAILED).length;

      return successResponse(
        {
          totalPartners,
          activePartners,
          totalAssignments: assignments.length,
          deliveredCount,
          outForDeliveryCount,
          failedCount,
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
export async function riderLogin(phone: string, password: string): Promise<ActionResult<DeliveryPartnerElevatedDTO>> {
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

      return successResponse(serializeDeliveryPartnerDto(mockPartner, true), `Welcome, ${mockPartner.name}!`);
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

    const partnerObj = partner.toObject();
    return successResponse(serializeDeliveryPartnerDto(partnerObj, true), `Welcome, ${partner.name}!`);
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
export async function getCurrentRiderProfile(): Promise<ActionResult<DeliveryPartnerElevatedDTO>> {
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
      return successResponse(serializeDeliveryPartnerDto(partner, true));
    }

    const partner = await DeliveryPartner.findOne({ _id: auth.partnerId, isDeleted: false }).lean();
    if (!partner || partner.status !== DeliveryPartnerStatus.ACTIVE) {
      return errorResponse('Delivery partner account not found or deactivated.');
    }
    if (!auth.isAdmin && (partner.tokenVersion ?? 0) !== (auth.tokenVersion ?? 0)) {
      return errorResponse('Unauthorized: Active rider session required.');
    }

    return successResponse(serializeDeliveryPartnerDto(partner, true));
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
    const isDeliveryCompletion = input.status === DeliveryAssignmentStatus.DELIVERED;
    const DELIVERY_COMMISSION_PKR = 150;
    const DELIVERABLE_ORDER_STATUSES: OrderStatus[] = [
      OrderStatus.PENDING,
      OrderStatus.CONFIRMED,
      OrderStatus.PROCESSING,
      OrderStatus.SHIPPED,
      OrderStatus.OUT_FOR_DELIVERY,
    ];
    const DELIVERABLE_PAYMENT_STATUSES: PaymentStatus[] = [
      PaymentStatus.PENDING,
      PaymentStatus.PAID,
    ];

    let isAdminCaller = false;
    let authorizedPartnerId: string | null = null;
    let completionActor: RiderLedgerActorInput | null = null;

    if (isDeliveryCompletion) {
      // Strict role-aware authorization for DELIVERED financial completion:
      // - SUPER_ADMIN / ADMIN (live DB verified): allowed.
      // - MANAGER: explicitly denied (never collapsed into elevated admin).
      // - RIDER (signed ox_rider_session cookie + active non-deleted DB record + matching tokenVersion): own assignments only.
      // - CUSTOMER / GUEST / NextAuth role='rider' without cookie: denied.
      const elevatedAuth = await verifyElevatedAdminAuth();
      if (elevatedAuth.authorized && elevatedAuth.userId && isElevatedAdminRole(elevatedAuth.role)) {
        const cleanAdminId = elevatedAuth.userId.trim();
        if (!cleanAdminId) {
          return errorResponse('Unauthorized: Valid administrator identifier required.');
        }
        isAdminCaller = true;
        completionActor = {
          actorType: RiderLedgerActorType.ADMIN,
          actorId: cleanAdminId,
          actorName: elevatedAuth.role === UserRole.SUPER_ADMIN ? 'Super Admin' : 'Admin',
        };
      } else if (elevatedAuth.role === UserRole.MANAGER) {
        return errorResponse('Unauthorized: Managers are not permitted to mark assignments as delivered.');
      } else {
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
          return errorResponse('Unauthorized: Active rider session or elevated administrator clearance required.');
        }

        if (input.partnerId && input.partnerId.trim() !== resolvedRiderId) {
          return errorResponse('Unauthorized: Rider session does not match target partner.');
        }

        await connectToDatabase();
        let verifiedRiderName: string | undefined;
        if (isDatabaseConnected()) {
          if (!Types.ObjectId.isValid(resolvedRiderId)) {
            return errorResponse('Unauthorized: Invalid rider identifier.');
          }
          const partnerDoc = await DeliveryPartner.findOne({
            _id: resolvedRiderId,
            isDeleted: false,
          })
            .select('name status tokenVersion')
            .lean();
          if (
            !partnerDoc ||
            partnerDoc.status !== DeliveryPartnerStatus.ACTIVE ||
            (partnerDoc.tokenVersion ?? 0) !== resolvedTokenVersion
          ) {
            return errorResponse('Unauthorized: Active rider session required.');
          }
          const trimmedName = typeof partnerDoc.name === 'string' ? partnerDoc.name.trim() : '';
          verifiedRiderName = trimmedName && trimmedName.length <= 120 ? trimmedName : undefined;
        } else {
          if (!canUseMockDatabase()) {
            return errorResponse('Database connection unavailable.');
          }
          const mockPartner = MockDb.getDeliveryPartnerById(resolvedRiderId);
          if (
            !mockPartner ||
            mockPartner.isDeleted ||
            mockPartner.status !== DeliveryPartnerStatus.ACTIVE ||
            (mockPartner.tokenVersion ?? 0) !== resolvedTokenVersion
          ) {
            return errorResponse('Unauthorized: Active rider session required.');
          }
          const trimmedName = typeof mockPartner.name === 'string' ? mockPartner.name.trim() : '';
          verifiedRiderName = trimmedName && trimmedName.length <= 120 ? trimmedName : undefined;
        }

        authorizedPartnerId = resolvedRiderId;
        completionActor = {
          actorType: RiderLedgerActorType.RIDER,
          actorId: resolvedRiderId,
          ...(verifiedRiderName ? { actorName: verifiedRiderName } : {}),
        };
      }
    } else {
      const auth = await verifyRiderOrAdminAuth(input.partnerId, 'delivery:dispatch');
      if (!auth.authorized) {
        return errorResponse('Unauthorized: Rider session required.');
      }
      isAdminCaller = auth.isAdmin;
      authorizedPartnerId = auth.partnerId;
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
    if (input.photoUrl !== undefined && input.photoUrl !== null && input.photoUrl !== '') {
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
      if (!isAdminCaller && assignment.partnerId.toString() !== authorizedPartnerId) {
        return errorResponse('Unauthorized: You can only update your own assignments.');
      }

      if (!isAssignmentActive(assignment)) {
        return errorResponse('Cannot update a closed delivery assignment.');
      }

      // Prevent duplicate delivery processing / commission credit
      if (isDeliveryCompletion) {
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

      let mockCodEval: ReturnType<typeof evaluateDeliveryCompletionCod> | null = null;
      if (isDeliveryCompletion) {
        const mockOrder = MockDb.getOrderById(assignment.orderId.toString());
        if (!mockOrder) {
          return errorResponse('Order record not found.');
        }
        if (mockOrder.status === OrderStatus.CANCELLED) {
          return errorResponse('Cancelled orders cannot be marked as delivered.');
        }
        if (mockOrder.status === OrderStatus.RETURNED) {
          return errorResponse('Returned orders cannot be marked as delivered.');
        }
        if (mockOrder.status === OrderStatus.DELIVERED) {
          return errorResponse('Order is already marked as delivered.');
        }
        if (!DELIVERABLE_ORDER_STATUSES.includes(mockOrder.status)) {
          return errorResponse('Order cannot be marked as delivered due to an invalid order status.');
        }
        if (mockOrder.paymentStatus === PaymentStatus.REFUNDED) {
          return errorResponse('Refunded orders cannot be marked as delivered.');
        }
        if (!DELIVERABLE_PAYMENT_STATUSES.includes(mockOrder.paymentStatus)) {
          return errorResponse('Order cannot be marked as delivered due to an invalid payment status.');
        }
        try {
          mockCodEval = evaluateDeliveryCompletionCod({
            assignmentCodAmount: assignment.codAmount,
            orderPaymentStatus: mockOrder.paymentStatus,
            orderTotalAmount: mockOrder.totalAmount,
          });
        } catch (evalErr) {
          return errorResponse(
            evalErr instanceof Error
              ? evalErr.message
              : 'Invalid COD amount on delivery assignment.'
          );
        }
      } else if (
        input.status === DeliveryAssignmentStatus.PICKED ||
        input.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY
      ) {
        const mockOrder = MockDb.getOrderById(assignment.orderId.toString());
        if (!mockOrder) {
          return errorResponse('Order record not found.');
        }
        if (!DELIVERABLE_ORDER_STATUSES.includes(mockOrder.status)) {
          return errorResponse(
            `Order cannot be marked as ${input.status} due to an invalid order status.`
          );
        }
      }

      const failureActor = authorizedPartnerId || 'admin';
      const updated = MockDb.updateDeliveryAssignmentStatus(input.assignmentId, {
        ...input,
        photoUrl: safePhotoUrl,
        ...(isDeliveryCompletion && mockCodEval
          ? {
              isActive: false,
              codCollected: mockCodEval.didCollectCod,
              codCollectionStatus: mockCodEval.codCollectionStatus,
            }
          : {}),
        ...(input.status === DeliveryAssignmentStatus.FAILED
          ? {
              isActive: false,
              endedBy: failureActor,
              endReason: DeliveryAssignmentEndReason.FAILED,
            }
          : {}),
      });
      if (!updated) return errorResponse('Assignment not found.');

      if (isDeliveryCompletion && mockCodEval) {
        const updatedMockOrder = MockDb.updateOrderStatus(assignment.orderId.toString(), {
          status: OrderStatus.DELIVERED,
          riderStatus: 'delivered',
          ...(mockCodEval.shouldMarkOrderPaid ? { paymentStatus: PaymentStatus.PAID } : {}),
        });
        const partner = MockDb.getDeliveryPartnerById(assignment.partnerId.toString());
        if (partner) {
          MockDb.updateDeliveryPartner(assignment.partnerId.toString(), {
            walletDelta: DELIVERY_COMMISSION_PKR,
          });
          if (mockCodEval.effectiveCodAmount > 0) {
            partner.codCollectedBalance =
              (partner.codCollectedBalance || 0) + mockCodEval.effectiveCodAmount;
          }
          partner.totalDeliveries = (partner.totalDeliveries || 0) + 1;
        }
        if (updatedMockOrder?.userId) {
          await completeReferralInternal(
            updatedMockOrder.userId.toString(),
            updatedMockOrder._id.toString()
          ).catch(() => null);
        }
      } else if (input.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY) {
        const mockOrder = MockDb.getOrderById(assignment.orderId.toString());
        MockDb.updateOrderStatus(assignment.orderId.toString(), {
          status: OrderStatus.OUT_FOR_DELIVERY,
          riderStatus: 'out_for_delivery',
          ...(mockOrder ? { version: (mockOrder.version ?? 0) + 1 } : {}),
        });
      } else if (input.status === DeliveryAssignmentStatus.FAILED) {
        // Q2/Q16b: Restore order snapshot ONLY if no replacement active assignment exists
        const hasReplacement = MockDb.getDeliveryAssignments().some(
          (a) =>
            a.orderId.toString() === assignment.orderId.toString() &&
            a._id.toString() !== assignment._id.toString() &&
            isAssignmentActive(a)
        );
        if (!hasReplacement) {
          const mockOrder = MockDb.getOrderById(assignment.orderId.toString());
          if (mockOrder && !isTerminalOrderStatus(mockOrder.status)) {
            const restoreSpec = buildOrderSnapshotRestoreUpdate(mockOrder, assignment, {
              actorId: failureActor,
              riderStatus: 'failed',
            });
            MockDb.updateOrderStatus(mockOrder._id.toString(), {
              status: restoreSpec.$set.status,
              courier: restoreSpec.$set.courier,
              riderId: null,
              riderStatus: 'failed',
              ...(restoreSpec.$unset ? { trackingNumber: undefined } : {}),
              version: (mockOrder.version ?? 0) + 1,
            });
          }
        }
      }

      return successResponse(updated, `Assignment status updated to ${input.status}.`);
    }

    if (!Types.ObjectId.isValid(input.assignmentId)) {
      return errorResponse('Invalid delivery assignment ID.');
    }

    const assignment = await DeliveryAssignment.findById(input.assignmentId);
    if (!assignment) return errorResponse('Assignment not found.');

    // Strict assignment ownership check
    if (!isAdminCaller && assignment.partnerId.toString() !== authorizedPartnerId) {
      return errorResponse('Unauthorized: You can only update your own assignments.');
    }

    if (!isAssignmentActive(assignment)) {
      return errorResponse('Cannot update a closed delivery assignment.');
    }

    // Enforce state transition map
    const allowedNext =
      ALLOWED_DELIVERY_TRANSITIONS[assignment.status as DeliveryAssignmentStatus] || [];
    if (!allowedNext.includes(input.status)) {
      return errorResponse(
        `Invalid delivery status transition from ${assignment.status} to ${input.status}.`
      );
    }

    // Concurrency-Safe Delivery Completion & Atomic Ledger Posting via Mandatory ACID Transaction
    if (isDeliveryCompletion) {
      if (!completionActor) {
        return errorResponse('Unauthorized: Verified actor identity is required.');
      }

      // Early check: if already delivered, reject immediately
      if (assignment.status === DeliveryAssignmentStatus.DELIVERED || assignment.codCollected) {
        return errorResponse('Assignment is already marked as delivered.');
      }

      const actorForLedger = completionActor;
      const deliveredAt = new Date();
      let postCommitOrderUserId: string | null = null;
      let postCommitOrderId: string | null = null;

      const txResult = await executeWithOptionalTransaction<ActionResult<IDeliveryAssignment>>(
        async (session) => {
          if (!session) {
            throw new AppError('Active MongoDB transaction session is required.');
          }

          // Read authoritative Order inside transaction first to evaluate Q5/Q12/Q13 COD rules
          const existingOrder = await Order.findById(assignment.orderId)
            .select('status paymentStatus totalAmount orderNumber userId')
            .session(session)
            .lean();
          if (!existingOrder) {
            throw new AppError('Order record not found.');
          }
          if (existingOrder.status === OrderStatus.CANCELLED) {
            throw new AppError('Cancelled orders cannot be marked as delivered.');
          }
          if (existingOrder.status === OrderStatus.RETURNED) {
            throw new AppError('Returned orders cannot be marked as delivered.');
          }
          if (existingOrder.status === OrderStatus.DELIVERED) {
            throw new AppError('Order is already marked as delivered.');
          }
          if (!DELIVERABLE_ORDER_STATUSES.includes(existingOrder.status)) {
            throw new AppError('Order cannot be marked as delivered due to an invalid order status.');
          }
          if (existingOrder.paymentStatus === PaymentStatus.REFUNDED) {
            throw new AppError('Refunded orders cannot be marked as delivered.');
          }
          if (!DELIVERABLE_PAYMENT_STATUSES.includes(existingOrder.paymentStatus)) {
            throw new AppError('Order cannot be marked as delivered due to an invalid payment status.');
          }

          let codEval: ReturnType<typeof evaluateDeliveryCompletionCod>;
          try {
            codEval = evaluateDeliveryCompletionCod({
              assignmentCodAmount: assignment.codAmount,
              orderPaymentStatus: existingOrder.paymentStatus,
              orderTotalAmount: existingOrder.totalAmount,
            });
          } catch (evalErr) {
            throw new AppError(
              evalErr instanceof Error ? evalErr.message : 'Invalid COD amount on delivery assignment.'
            );
          }

          // ATOMIC CONDITIONAL UPDATE: Lock delivery transition at MongoDB layer.
          const updatedAssignment = await DeliveryAssignment.findOneAndUpdate(
            {
              _id: input.assignmentId,
              partnerId: isAdminCaller ? assignment.partnerId : authorizedPartnerId,
              isActive: { $ne: false },
              status: {
                $in: [
                  DeliveryAssignmentStatus.ASSIGNED,
                  DeliveryAssignmentStatus.PICKED,
                  DeliveryAssignmentStatus.OUT_FOR_DELIVERY,
                ],
              },
              codCollected: { $ne: true },
            },
            {
              $set: {
                status: DeliveryAssignmentStatus.DELIVERED,
                deliveredAt,
                isActive: false,
                codCollected: codEval.didCollectCod,
                codCollectionStatus: codEval.codCollectionStatus,
                ...(safePhotoUrl ? { proofPhotoUrl: safePhotoUrl } : {}),
                ...(input.note ? { deliveryNotes: input.note } : {}),
              },
            },
            { new: true, session }
          );

          if (!updatedAssignment) {
            return errorResponse('Assignment is already marked as delivered.');
          }

          // Q12/Q13: Mark Order DELIVERED, riderStatus='delivered', and PAID when COD collected or zero-total
          const orderSetPayload: Record<string, unknown> = {
            status: OrderStatus.DELIVERED,
            deliveredAt,
            riderStatus: 'delivered',
            ...(codEval.shouldMarkOrderPaid ? { paymentStatus: PaymentStatus.PAID } : {}),
          };

          const updatedOrder = await Order.findOneAndUpdate(
            {
              _id: updatedAssignment.orderId,
              status: { $in: DELIVERABLE_ORDER_STATUSES },
              paymentStatus: { $in: DELIVERABLE_PAYMENT_STATUSES },
            },
            {
              $set: orderSetPayload,
              $inc: { version: 1 },
            },
            { session, new: true }
          );

          if (!updatedOrder) {
            throw new AppError('Order could not be transitioned to delivered due to a concurrent update.');
          }

          const validatedCodAmount = codEval.effectiveCodAmount;

          const authoritativeOrderNumber = (
            updatedOrder.orderNumber ||
            updatedAssignment.orderNumber ||
            ''
          ).trim();
          if (!authoritativeOrderNumber) {
            throw new AppError('Order number is missing for delivery ledger entry.');
          }

          // Q5/Q14: Always credit PKR 150 commission; record COD_COLLECTED & balance only when codAmount > 0
          const ledgerRes = await recordDeliveryCompletionEntries(
            {
              partnerId: updatedAssignment.partnerId.toString(),
              assignmentId: updatedAssignment._id.toString(),
              orderId: updatedOrder._id.toString(),
              orderNumber: authoritativeOrderNumber,
              commissionAmount: DELIVERY_COMMISSION_PKR,
              codAmount: validatedCodAmount,
              actor: actorForLedger,
            },
            { session }
          );

          if (
            !ledgerRes ||
            !ledgerRes.success ||
            !ledgerRes.data ||
            !ledgerRes.data.commissionEntry ||
            !ledgerRes.data.commissionEntry._id ||
            (validatedCodAmount > 0 && (!ledgerRes.data.codEntry || !ledgerRes.data.codEntry._id)) ||
            (validatedCodAmount === 0 && ledgerRes.data.codEntry !== null) ||
            !Number.isFinite(ledgerRes.data.walletAfter) ||
            !Number.isFinite(ledgerRes.data.codAfter)
          ) {
            const failureMessage =
              ledgerRes && !ledgerRes.success && ledgerRes.error
                ? ledgerRes.error
                : 'Delivery ledger recording failed; transaction aborted.';
            throw new AppError(failureMessage);
          }

          const logPayload = {
            assignmentId: updatedAssignment._id,
            partnerId: updatedAssignment.partnerId,
            status: input.status,
            lat: input.lat,
            lng: input.lng,
            note: input.note || input.failureReason,
            ...(safePhotoUrl ? { photoUrl: safePhotoUrl } : {}),
          };

          const logs = await DeliveryLog.create([logPayload], { session });
          if (!logs || logs.length === 0) {
            throw new AppError('Audit log creation failed during transaction.');
          }

          postCommitOrderUserId = updatedOrder.userId ? updatedOrder.userId.toString() : null;
          postCommitOrderId = updatedOrder._id ? updatedOrder._id.toString() : null;

          return successResponse(
            updatedAssignment.toObject() as unknown as IDeliveryAssignment,
            `Order status updated to ${input.status}.`
          );
        },
        { allowStandaloneFallback: false }
      );

      if (!txResult.success) {
        return txResult;
      }

      if (postCommitOrderUserId && postCommitOrderId) {
        try {
          await completeReferralInternal(postCommitOrderUserId, postCommitOrderId);
        } catch (refErr) {
          console.warn('[Delivery Referral] Auto-complete error on delivery:', refErr);
        }
      }

      return txResult;
    }

    // FAILED transition: atomic transaction with soft-close & Q2/Q16b/Q16c conditional Order restore
    if (input.status === DeliveryAssignmentStatus.FAILED) {
      const failureActorId = authorizedPartnerId || 'admin';
      const now = new Date();
      const failureReason = input.failureReason || 'Customer unavailable';

      return await executeWithOptionalTransaction<ActionResult<IDeliveryAssignment>>(
        async (session) => {
          if (!session) {
            throw new AppError('Active MongoDB transaction session is required.');
          }

          const updatedAssignment = await DeliveryAssignment.findOneAndUpdate(
            {
              _id: assignment._id,
              partnerId: isAdminCaller ? assignment.partnerId : authorizedPartnerId,
              isActive: { $ne: false },
              status: {
                $in: [
                  DeliveryAssignmentStatus.ASSIGNED,
                  DeliveryAssignmentStatus.PICKED,
                  DeliveryAssignmentStatus.OUT_FOR_DELIVERY,
                ],
              },
            },
            {
              $set: {
                status: DeliveryAssignmentStatus.FAILED,
                isActive: false,
                failedAt: now,
                failureReason,
                endedAt: now,
                endedBy: failureActorId,
                endReason: DeliveryAssignmentEndReason.FAILED,
                ...(input.note ? { deliveryNotes: input.note } : {}),
              },
            },
            { new: true, session }
          );

          if (!updatedAssignment) {
            return errorResponse('Assignment is already closed or updated. Please refresh.');
          }

          // Q2/Q16b: Restore previous Order status/courier ONLY if no replacement active assignment exists
          const replacementActive = await DeliveryAssignment.findOne({
            orderId: updatedAssignment.orderId,
            _id: { $ne: updatedAssignment._id },
            isActive: { $ne: false },
          })
            .select('_id')
            .session(session)
            .lean();

          if (!replacementActive) {
            const order = await Order.findById(updatedAssignment.orderId).session(session);
            if (order && !isTerminalOrderStatus(order.status)) {
              const restoreUpdate = buildOrderSnapshotRestoreUpdate(order, updatedAssignment, {
                riderStatus: 'failed',
              });
              await Order.findOneAndUpdate(
                {
                  _id: order._id,
                  status: {
                    $nin: [OrderStatus.DELIVERED, OrderStatus.CANCELLED, OrderStatus.RETURNED],
                  },
                },
                restoreUpdate,
                { session }
              );
            }
          }

          await DeliveryLog.create(
            [
              {
                assignmentId: updatedAssignment._id,
                partnerId: updatedAssignment.partnerId,
                status: input.status,
                lat: input.lat,
                lng: input.lng,
                note: input.note || failureReason,
                ...(safePhotoUrl ? { photoUrl: safePhotoUrl } : {}),
              },
            ],
            { session }
          );

          return successResponse(
            updatedAssignment.toObject() as unknown as IDeliveryAssignment,
            `Order status updated to ${input.status}.`
          );
        },
        { allowStandaloneFallback: false }
      );
    }

    // Intermediate state transitions (PICKED, OUT_FOR_DELIVERY):
    // Atomic CAS + mandatory transaction with Order status/version guard and transactional DeliveryLog.
    const now = new Date();
    const allowedSourceStatuses =
      input.status === DeliveryAssignmentStatus.PICKED
        ? [DeliveryAssignmentStatus.ASSIGNED]
        : [DeliveryAssignmentStatus.ASSIGNED, DeliveryAssignmentStatus.PICKED];

    return await executeWithOptionalTransaction<ActionResult<IDeliveryAssignment>>(
      async (session) => {
        if (!session) {
          throw new AppError('Active MongoDB transaction session is required.');
        }

        const assignmentSetPayload: Record<string, unknown> = {
          status: input.status,
          ...(input.status === DeliveryAssignmentStatus.PICKED
            ? { pickedAt: now }
            : { outForDeliveryAt: now }),
          ...(safePhotoUrl ? { proofPhotoUrl: safePhotoUrl } : {}),
          ...(input.note ? { deliveryNotes: input.note } : {}),
        };

        const updatedAssignment = await DeliveryAssignment.findOneAndUpdate(
          {
            _id: assignment._id,
            partnerId: isAdminCaller ? assignment.partnerId : authorizedPartnerId,
            isActive: { $ne: false },
            status: { $in: allowedSourceStatuses },
          },
          { $set: assignmentSetPayload },
          { new: true, session }
        );

        if (!updatedAssignment) {
          return errorResponse('Assignment is already closed or updated. Please refresh.');
        }

        if (input.status === DeliveryAssignmentStatus.OUT_FOR_DELIVERY) {
          const updatedOrder = await Order.findOneAndUpdate(
            {
              _id: updatedAssignment.orderId,
              status: { $in: DELIVERABLE_ORDER_STATUSES },
            },
            {
              $set: {
                status: OrderStatus.OUT_FOR_DELIVERY,
                riderStatus: 'out_for_delivery',
              },
              $inc: { version: 1 },
            },
            { new: true, session }
          );

          if (!updatedOrder) {
            throw new AppError(
              'Order cannot be marked out for delivery due to a concurrent or invalid status update.'
            );
          }
        } else {
          const orderExists = await Order.findOne({
            _id: updatedAssignment.orderId,
            status: { $in: DELIVERABLE_ORDER_STATUSES },
          })
            .select('_id')
            .session(session)
            .lean();

          if (!orderExists) {
            throw new AppError(
              'Order cannot be marked picked due to a concurrent or invalid status update.'
            );
          }
        }

        const logs = await DeliveryLog.create(
          [
            {
              assignmentId: updatedAssignment._id,
              partnerId: updatedAssignment.partnerId,
              status: input.status,
              lat: input.lat,
              lng: input.lng,
              note: input.note || input.failureReason,
              ...(safePhotoUrl ? { photoUrl: safePhotoUrl } : {}),
            },
          ],
          { session }
        );
        if (!logs || logs.length === 0) {
          throw new AppError('Audit log creation failed during transaction.');
        }

        return successResponse(
          updatedAssignment.toObject() as unknown as IDeliveryAssignment,
          `Order status updated to ${input.status}.`
        );
      },
      { allowStandaloneFallback: false }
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
