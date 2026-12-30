import { NextRequest, NextResponse } from 'next/server';
import { Types } from 'mongoose';
import { getServerSession } from 'next-auth';
import { authOptions } from '@/lib/auth';
import {
  isElevatedAdminRole,
  verifyDeliveryAdminAuth,
  verifyElevatedAdminAuth,
} from '@/lib/auth-guard';
import { apiErrorResponse } from '@/lib/api-error';
import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { DeliveryPartner } from '@/models/DeliveryPartner';
import { MockDb } from '@/lib/db/mock-store';
import { resolveCityCoordinates } from '@/lib/cities';
import { DeliveryPartnerStatus } from '@/types';
import {
  DEFAULT_DELIVERY_PARTNER_PHOTO,
  DELIVERY_PARTNER_PHOTO_MAX_SIZE_BYTES,
  DELIVERY_PARTNER_PHOTO_MAX_SIZE_LABEL,
  validateRiderPhotoBuffer,
} from '@/lib/delivery-partner-photo-validation';
import {
  type CloudinaryRiderPhotoResult,
  destroyRiderPhotoFromCloudinary,
  extractDeliveryPartnerPublicIdFromUrl,
  uploadRiderPhotoBufferToCloudinary,
} from '@/lib/delivery-partner-upload.server';
import { validateRiderPassword } from '@/lib/rider-auth';
import {
  createDeliveryPartnerWithLedger,
  isPhoneDuplicateKeyError,
  isTransactionUnavailableError,
  normalizeRiderPhone,
} from '@/lib/services/rider-registration.service';

/**
 * @file app/api/admin/delivery-partners/route.ts
 * @description Authenticated multipart/form-data endpoints for registering and updating
 * Delivery Partners with server-validated Cloudinary rider photo uploads.
 * Strict TypeScript: ZERO `any`.
 */

export const runtime = 'nodejs';

function normalizePhone(phone: string): string {
  const digits = phone.replace(/\D/g, '');
  if (digits.startsWith('923')) {
    return '0' + digits.slice(2);
  }
  if (digits.startsWith('3') && digits.length === 10) {
    return '0' + digits;
  }
  return digits;
}

function getStringField(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

function toPlainIsoValue(value: unknown): string | undefined {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    return value;
  }
  return undefined;
}

function serializeDeliveryPartnerApiResponse(
  rawInput: unknown,
  includeFinancials: boolean
): Record<string, unknown> {
  const raw = (rawInput && typeof rawInput === 'object' ? rawInput : {}) as Record<string, unknown>;
  const rawId = raw._id;
  const serializedId =
    rawId != null && typeof (rawId as { toString?: () => string }).toString === 'function'
      ? (rawId as { toString: () => string }).toString()
      : String(rawId ?? '');

  const dto: Record<string, unknown> = {
    _id: serializedId,
    name: typeof raw.name === 'string' ? raw.name : '',
    phone: typeof raw.phone === 'string' ? raw.phone : '',
    cnic: typeof raw.cnic === 'string' ? raw.cnic : '',
    bikeNumber: typeof raw.bikeNumber === 'string' ? raw.bikeNumber : '',
    area: typeof raw.area === 'string' ? raw.area : '',
    city: typeof raw.city === 'string' ? raw.city : '',
    status: raw.status,
    totalDeliveries: typeof raw.totalDeliveries === 'number' ? raw.totalDeliveries : 0,
    rating: typeof raw.rating === 'number' ? raw.rating : 5.0,
    photo: typeof raw.photo === 'string' ? raw.photo : '',
    isDeleted: Boolean(raw.isDeleted),
    createdAt: toPlainIsoValue(raw.createdAt) ?? '',
    updatedAt: toPlainIsoValue(raw.updatedAt) ?? '',
  };

  if (typeof raw.role === 'string') dto.role = raw.role;
  if (typeof raw.currentLoad === 'number') dto.currentLoad = raw.currentLoad;
  if (typeof raw.currentLat === 'number') dto.currentLat = raw.currentLat;
  if (typeof raw.currentLng === 'number') dto.currentLng = raw.currentLng;
  const lastLocationUpdate = toPlainIsoValue(raw.lastLocationUpdate);
  if (lastLocationUpdate !== undefined) dto.lastLocationUpdate = lastLocationUpdate;
  if (typeof raw.createdByAdminId === 'string') dto.createdByAdminId = raw.createdByAdminId;

  if (includeFinancials) {
    dto.walletBalance =
      typeof raw.walletBalance === 'number' && Number.isFinite(raw.walletBalance)
        ? raw.walletBalance
        : 0;
    dto.codCollectedBalance =
      typeof raw.codCollectedBalance === 'number' && Number.isFinite(raw.codCollectedBalance)
        ? raw.codCollectedBalance
        : 0;
  }

  return dto;
}

function isReadableFileEntry(
  value: unknown
): value is Blob & { size: number; type: string; name?: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'arrayBuffer' in value &&
    typeof (value as { arrayBuffer?: unknown }).arrayBuffer === 'function' &&
    'size' in value &&
    typeof (value as { size?: unknown }).size === 'number' &&
    'type' in value &&
    typeof (value as { type?: unknown }).type === 'string' &&
    (!('name' in value) ||
      (value as { name?: unknown }).name === undefined ||
      typeof (value as { name?: unknown }).name === 'string')
  );
}

function getPhotoConstructorName(value: unknown): string | null {
  if (value == null || typeof value !== 'object') return null;
  const proto = Object.getPrototypeOf(value) as { constructor?: { name?: unknown } } | null;
  return typeof proto?.constructor?.name === 'string' ? proto.constructor.name : null;
}

type PhotoExtractionResult =
  | { ok: true; buffer: Buffer | null; photoSubmitted: boolean }
  | { ok: false; response: NextResponse };

async function extractAndValidateSubmittedPhoto(
  rawPhotoEntry: FormDataEntryValue | null,
  rawPhotoUrlEntry: FormDataEntryValue | null,
  method: string,
  partnerId?: string
): Promise<PhotoExtractionResult> {
  // Never trust client-provided photo URL strings as proof of upload
  if (
    rawPhotoUrlEntry !== null &&
    (typeof rawPhotoUrlEntry !== 'string' || rawPhotoUrlEntry.trim().length > 0)
  ) {
    console.warn(
      JSON.stringify({
        tag: 'rider_photo_upload',
        method,
        partnerId: partnerId ?? null,
        photoSubmitted: true,
        validationOutcome: 'rejected_photo_url_field',
        errorCategory: 'validation_error',
      })
    );
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error: 'Client-provided photo URLs are not permitted. Please upload an image file.',
        },
        { status: 400 }
      ),
    };
  }

  // Case 1: Photo field genuinely absent
  if (rawPhotoEntry === null) {
    return { ok: true, buffer: null, photoSubmitted: false };
  }

  // Case 2: String submitted instead of a binary file
  if (typeof rawPhotoEntry === 'string') {
    if (rawPhotoEntry.trim().length === 0) {
      // Empty string treated identically to an omitted file upload
      return { ok: true, buffer: null, photoSubmitted: false };
    }
    console.warn(
      JSON.stringify({
        tag: 'rider_photo_upload',
        method,
        partnerId: partnerId ?? null,
        photoSubmitted: true,
        photoEntryType: 'string',
        validationOutcome: 'string_rejected',
        errorCategory: 'validation_error',
      })
    );
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error: 'Client-provided photo URLs are not permitted. Please upload an image file.',
        },
        { status: 400 }
      ),
    };
  }

  // Case 3: Non-empty but unreadable / malformed object (fail closed, never silent fallback)
  if (!isReadableFileEntry(rawPhotoEntry)) {
    console.warn(
      JSON.stringify({
        tag: 'rider_photo_upload',
        method,
        partnerId: partnerId ?? null,
        photoSubmitted: true,
        photoEntryType: typeof rawPhotoEntry,
        photoEntryConstructor: getPhotoConstructorName(rawPhotoEntry),
        isReadableFile: false,
        validationOutcome: 'unreadable',
        errorCategory: 'photo_upload_unreadable',
      })
    );
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error: 'photo_upload_unreadable',
          message: 'Photo file could not be read. Please re-upload the image.',
        },
        { status: 400 }
      ),
    };
  }

  // Case 4: Zero-byte file entry
  if (rawPhotoEntry.size <= 0) {
    const hasFileName = typeof rawPhotoEntry.name === 'string' && rawPhotoEntry.name.trim().length > 0;
    if (!hasFileName) {
      // Standard empty browser <input type="file"> placeholder with no file selected
      return { ok: true, buffer: null, photoSubmitted: false };
    }
    console.warn(
      JSON.stringify({
        tag: 'rider_photo_upload',
        method,
        partnerId: partnerId ?? null,
        photoSubmitted: true,
        photoSize: rawPhotoEntry.size,
        photoMime: rawPhotoEntry.type || null,
        isReadableFile: true,
        validationOutcome: 'empty_named_file',
        errorCategory: 'validation_error',
      })
    );
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: 'Selected photo file is empty or invalid.' },
        { status: 400 }
      ),
    };
  }

  // Case 5: Oversized uploaded photo (> 4MB) -> return HTTP 413 before buffering into memory
  if (rawPhotoEntry.size > DELIVERY_PARTNER_PHOTO_MAX_SIZE_BYTES) {
    const sizeMb = (rawPhotoEntry.size / (1024 * 1024)).toFixed(1);
    console.warn(
      JSON.stringify({
        tag: 'rider_photo_upload',
        method,
        partnerId: partnerId ?? null,
        photoSubmitted: true,
        photoSize: rawPhotoEntry.size,
        photoMime: rawPhotoEntry.type || null,
        isReadableFile: true,
        validationOutcome: 'oversized',
        errorCategory: 'payload_too_large',
      })
    );
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error: `Rider photo is ${sizeMb}MB. Maximum allowed file size is ${DELIVERY_PARTNER_PHOTO_MAX_SIZE_LABEL}.`,
        },
        { status: 413 }
      ),
    };
  }

  // Case 6: Read binary buffer safely and run magic-byte + metadata validation
  let buffer: Buffer;
  try {
    const arrayBuffer = await rawPhotoEntry.arrayBuffer();
    buffer = Buffer.from(arrayBuffer);
  } catch {
    console.warn(
      JSON.stringify({
        tag: 'rider_photo_upload',
        method,
        partnerId: partnerId ?? null,
        photoSubmitted: true,
        photoSize: rawPhotoEntry.size,
        photoMime: rawPhotoEntry.type || null,
        isReadableFile: true,
        validationOutcome: 'stream_read_failed',
        errorCategory: 'photo_upload_unreadable',
      })
    );
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error: 'photo_upload_unreadable',
          message: 'Photo file could not be read. Please re-upload the image.',
        },
        { status: 400 }
      ),
    };
  }

  if (buffer.length > DELIVERY_PARTNER_PHOTO_MAX_SIZE_BYTES) {
    const sizeMb = (buffer.length / (1024 * 1024)).toFixed(1);
    console.warn(
      JSON.stringify({
        tag: 'rider_photo_upload',
        method,
        partnerId: partnerId ?? null,
        photoSubmitted: true,
        photoSize: buffer.length,
        photoMime: rawPhotoEntry.type || null,
        isReadableFile: true,
        validationOutcome: 'oversized',
        errorCategory: 'payload_too_large',
      })
    );
    return {
      ok: false,
      response: NextResponse.json(
        {
          success: false,
          error: `Rider photo is ${sizeMb}MB. Maximum allowed file size is ${DELIVERY_PARTNER_PHOTO_MAX_SIZE_LABEL}.`,
        },
        { status: 413 }
      ),
    };
  }

  const validation = validateRiderPhotoBuffer(
    {
      name: rawPhotoEntry.name,
      type: rawPhotoEntry.type,
      size: buffer.length,
    },
    buffer
  );

  if (!validation.valid) {
    console.warn(
      JSON.stringify({
        tag: 'rider_photo_upload',
        method,
        partnerId: partnerId ?? null,
        photoSubmitted: true,
        photoSize: buffer.length,
        photoMime: rawPhotoEntry.type || null,
        isReadableFile: true,
        validationOutcome: 'invalid_format',
        errorCategory: 'validation_error',
      })
    );
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, error: validation.error || 'Invalid rider photo upload.' },
        { status: 400 }
      ),
    };
  }

  console.log(
    JSON.stringify({
      tag: 'rider_photo_upload',
      method,
      partnerId: partnerId ?? null,
      photoSubmitted: true,
      photoSize: buffer.length,
      photoMime: validation.normalizedMimeType || rawPhotoEntry.type || null,
      isReadableFile: true,
      validationOutcome: 'valid',
    })
  );

  return { ok: true, buffer, photoSubmitted: true };
}

function isDuplicateKeyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: number; message?: string };
  return (
    candidate.code === 11000 ||
    (typeof candidate.message === 'string' && candidate.message.includes('E11000'))
  );
}

/**
 * POST /api/admin/delivery-partners
 * Registers a new Delivery Partner from multipart/form-data.
 * Independently authenticates session, enforces delivery:partners RBAC,
 * validates the optional rider photo, uploads to Cloudinary, and persists in MongoDB Atlas.
 */
export async function POST(req: NextRequest) {
  let uploadedAsset: CloudinaryRiderPhotoResult | null = null;

  try {
    // 1. Authenticate caller
    const session = await getServerSession(authOptions);
    if (!session?.user?.id || session.user.revoked) {
      return NextResponse.json(
        { success: false, error: 'Authentication required. Please sign in.' },
        { status: 401 }
      );
    }

    // 2. Enforce elevated admin RBAC (SUPER_ADMIN / ADMIN) for initial-password account creation
    const adminAuth = await verifyElevatedAdminAuth();
    if (!adminAuth.authorized || !adminAuth.userId || !adminAuth.role) {
      return NextResponse.json(
        {
          success: false,
          error:
            'Unauthorized: Elevated administrator clearance required to create delivery partner accounts with an initial password.',
        },
        { status: 403 }
      );
    }

    // 3. Parse multipart/form-data
    const contentType = req.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      return NextResponse.json(
        { success: false, error: 'Request must use multipart/form-data.' },
        { status: 400 }
      );
    }

    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Unable to parse multipart form payload.' },
        { status: 400 }
      );
    }

    const rawPhotoEntry = formData.get('photo');
    const rawPhotoUrlEntry = formData.get('photoUrl');

    // 4. Validate required partner fields
    const name = getStringField(formData, 'name');
    const rawPhone = getStringField(formData, 'phone');
    const password = getStringField(formData, 'password');
    const cnic = getStringField(formData, 'cnic');
    const bikeNumber = getStringField(formData, 'bikeNumber');
    const area = getStringField(formData, 'area');
    const city = getStringField(formData, 'city') || 'Peshawar';

    if (!name || !rawPhone || !password) {
      return NextResponse.json(
        { success: false, error: 'Name, Phone number, and Password are required.' },
        { status: 400 }
      );
    }

    const passwordCheck = validateRiderPassword(password);
    if (!passwordCheck.valid) {
      return NextResponse.json(
        { success: false, error: passwordCheck.error },
        { status: 400 }
      );
    }

    if (name.length < 2 || name.length > 100) {
      return NextResponse.json(
        { success: false, error: 'Partner full name must be between 2 and 100 characters.' },
        { status: 400 }
      );
    }

    const cleanPhone = normalizeRiderPhone(rawPhone);
    if (!cleanPhone || cleanPhone.length < 10) {
      return NextResponse.json(
        { success: false, error: 'Please provide a valid phone number.' },
        { status: 400 }
      );
    }

    if (!cnic || !bikeNumber || !area || !city) {
      return NextResponse.json(
        { success: false, error: 'CNIC, Bike Registration No, City, and Assigned Area are required.' },
        { status: 400 }
      );
    }

    // 5. Independently validate optional rider photo on server BEFORE DB checks or Cloudinary upload
    const photoResult = await extractAndValidateSubmittedPhoto(
      rawPhotoEntry,
      rawPhotoUrlEntry,
      'POST'
    );
    if (!photoResult.ok) {
      return photoResult.response;
    }
    const validatedPhotoBuffer = photoResult.buffer;

    // 6. Verify database readiness (fail closed outside approved offline mock mode)
    await connectToDatabase();
    const dbReady = isDatabaseConnected();

    if (!dbReady && !canUseMockDatabase()) {
      return NextResponse.json(
        { success: false, error: 'Database connection unavailable. Cannot create delivery partner.' },
        { status: 503 }
      );
    }

    // Check duplicate phone BEFORE uploading to Cloudinary to avoid unnecessary uploads
    if (dbReady) {
      // Soft-deleted phone numbers remain reserved under the global unique phone index.
      const existing = await DeliveryPartner.findOne({ phone: cleanPhone }).lean();
      if (existing) {
        return NextResponse.json(
          {
            success: false,
            error: `A delivery partner with phone ${cleanPhone} already exists (active or deactivated).`,
          },
          { status: 409 }
        );
      }
    } else {
      const existingMock = MockDb.getDeliveryPartnerByPhone(cleanPhone);
      if (existingMock) {
        return NextResponse.json(
          { success: false, error: `A delivery partner with phone ${cleanPhone} already exists.` },
          { status: 409 }
        );
      }
    }

    // 7. Upload photo to Cloudinary if provided (fail closed on upload failure)
    if (validatedPhotoBuffer) {
      try {
        uploadedAsset = await uploadRiderPhotoBufferToCloudinary(validatedPhotoBuffer);
        console.log(
          JSON.stringify({
            tag: 'cloudinary_upload_success',
            method: 'POST',
            publicId: uploadedAsset.publicId,
            bytes: uploadedAsset.bytes ?? validatedPhotoBuffer.length,
            format: uploadedAsset.format ?? null,
          })
        );
      } catch (uploadErr: unknown) {
        const message =
          uploadErr instanceof Error ? uploadErr.message : 'Failed to upload rider photo to Cloudinary.';
        console.error(
          JSON.stringify({
            tag: 'cloudinary_upload_failed',
            method: 'POST',
            errorCategory: 'cloudinary_upload_error',
            message,
          })
        );
        return apiErrorResponse(uploadErr, {
          route: 'POST /api/admin/delivery-partners:cloudinary',
          publicMessage: 'Failed to upload rider photo. Please verify the image and try again.',
          status: 502,
        });
      }
    }

    // 8. Persist Delivery Partner record in MongoDB Atlas (or MockDb in approved dev/test)
    const coords = resolveCityCoordinates(city);
    const photoUrlToSave = uploadedAsset ? uploadedAsset.secureUrl : DEFAULT_DELIVERY_PARTNER_PHOTO;

    if (!dbReady) {
      const newMock = MockDb.createDeliveryPartner({
        name,
        phone: cleanPhone,
        cnic,
        bikeNumber: bikeNumber.toUpperCase(),
        password,
        area,
        city,
        photo: photoUrlToSave,
        ...(coords
          ? {
              currentLat: coords[0] + (Math.random() - 0.5) * 0.05,
              currentLng: coords[1] + (Math.random() - 0.5) * 0.05,
            }
          : {}),
        createdByAdminId: adminAuth.userId,
      });

      if (uploadedAsset) {
        console.log(
          JSON.stringify({
            tag: 'rider_db_saved',
            method: 'POST',
            riderId: newMock._id.toString(),
            photoIsCloudinary:
              typeof newMock.photo === 'string' &&
              newMock.photo.startsWith('https://res.cloudinary.com/'),
          })
        );
      }

      const includeFinancials = isElevatedAdminRole(adminAuth.role);
      return NextResponse.json(
        {
          success: true,
          data: serializeDeliveryPartnerApiResponse(newMock, includeFinancials),
          message: `Delivery Partner ${newMock.name} created in offline mock mode (no ledger entries created).`,
        },
        { status: 201 }
      );
    }

    const trustedDisplayName =
      typeof session.user.name === 'string' && session.user.name.trim()
        ? session.user.name
        : typeof session.user.email === 'string'
          ? session.user.email
          : null;

    const { partner } = await createDeliveryPartnerWithLedger({
      partnerData: {
        name,
        phone: cleanPhone,
        cnic,
        bikeNumber: bikeNumber.toUpperCase(),
        password: passwordCheck.trimmed,
        area,
        city,
        photo: photoUrlToSave,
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
        displayName: trustedDisplayName,
      },
    });

    if (uploadedAsset) {
      console.log(
        JSON.stringify({
          tag: 'rider_db_saved',
          method: 'POST',
          riderId: partner._id.toString(),
          photoIsCloudinary:
            typeof partner.photo === 'string' &&
            partner.photo.startsWith('https://res.cloudinary.com/'),
        })
      );
    }

    const includeFinancials = isElevatedAdminRole(adminAuth.role);
    const partnerObj = partner.toObject();

    return NextResponse.json(
      {
        success: true,
        data: serializeDeliveryPartnerApiResponse(partnerObj, includeFinancials),
        message: `Delivery partner ${partner.name} registered.`,
      },
      { status: 201 }
    );
  } catch (error: unknown) {
    // Clean up orphaned Cloudinary asset if DB persistence failed after upload
    if (uploadedAsset?.publicId) {
      await destroyRiderPhotoFromCloudinary(uploadedAsset.publicId);
    }

    const message = error instanceof Error ? error.message : 'Failed to register delivery partner.';
    console.error(
      JSON.stringify({
        tag: 'rider_db_save_failed',
        method: 'POST',
        cleanedOrphanPublicId: uploadedAsset?.publicId ?? null,
        errorCategory: isDuplicateKeyError(error) ? 'duplicate_key' : 'database_error',
        message,
      })
    );

    if (isPhoneDuplicateKeyError(error) || isDuplicateKeyError(error)) {
      return NextResponse.json(
        {
          success: false,
          error: 'A delivery partner with this phone number already exists (active or deactivated).',
        },
        { status: 409 }
      );
    }

    if (isTransactionUnavailableError(error)) {
      return NextResponse.json(
        {
          success: false,
          error:
            'Transaction service unavailable. Delivery partner was not registered; please retry when the database replica set is available.',
        },
        { status: 503 }
      );
    }

    return apiErrorResponse(error, {
      route: 'POST /api/admin/delivery-partners',
      publicMessage: 'Failed to register delivery partner.',
    });
  }
}

/**
 * PATCH /api/admin/delivery-partners
 * Updates an existing Delivery Partner from multipart/form-data.
 * Preserves the previous photo when no replacement is uploaded and removePhoto is not 'true'.
 * Does not delete any previous Cloudinary asset until replacement upload AND database update succeed.
 */
export async function PATCH(req: NextRequest) {
  let uploadedAsset: CloudinaryRiderPhotoResult | null = null;

  try {
    // 1. Authenticate caller
    const session = await getServerSession(authOptions);
    if (!session?.user?.id || session.user.revoked) {
      return NextResponse.json(
        { success: false, error: 'Authentication required. Please sign in.' },
        { status: 401 }
      );
    }

    // 2. Enforce existing delivery partner management RBAC
    const adminAuth = await verifyDeliveryAdminAuth('delivery:partners');
    if (!adminAuth.authorized) {
      return NextResponse.json(
        {
          success: false,
          error: 'Unauthorized: Administrative clearance with partner management permission required.',
        },
        { status: 403 }
      );
    }
    const includeFinancials = isElevatedAdminRole(adminAuth.role);

    // 3. Parse multipart/form-data
    const contentType = req.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      return NextResponse.json(
        { success: false, error: 'Request must use multipart/form-data.' },
        { status: 400 }
      );
    }

    let formData: FormData;
    try {
      formData = await req.formData();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Unable to parse multipart form payload.' },
        { status: 400 }
      );
    }

    const rawPhotoEntry = formData.get('photo');
    const rawPhotoUrlEntry = formData.get('photoUrl');

    const id = getStringField(formData, 'id');
    if (!id) {
      return NextResponse.json({ success: false, error: 'Partner ID is required.' }, { status: 400 });
    }

    const name = getStringField(formData, 'name');
    const rawPhone = getStringField(formData, 'phone');
    const cnic = getStringField(formData, 'cnic');
    const bikeNumber = getStringField(formData, 'bikeNumber');
    const area = getStringField(formData, 'area');
    const city = getStringField(formData, 'city');
    const status = getStringField(formData, 'status');
    const rawPasswordEntry = formData.get('password');
    const attemptsPasswordChange =
      rawPasswordEntry !== null &&
      (typeof rawPasswordEntry !== 'string' || rawPasswordEntry.length > 0);
    if (attemptsPasswordChange) {
      const elevatedAuth = await verifyElevatedAdminAuth();
      if (!elevatedAuth.authorized) {
        return NextResponse.json(
          {
            success: false,
            error: 'Unauthorized: Elevated administrator clearance required to reset a rider password.',
          },
          { status: 403 }
        );
      }
    }

    const password = getStringField(formData, 'password');
    const removePhoto = getStringField(formData, 'removePhoto') === 'true';

    if (
      status &&
      status !== DeliveryPartnerStatus.ACTIVE &&
      status !== DeliveryPartnerStatus.INACTIVE
    ) {
      return NextResponse.json({ success: false, error: 'Invalid partner status.' }, { status: 400 });
    }

    let trimmedNewPassword: string | undefined;
    if (password) {
      const passwordCheck = validateRiderPassword(password);
      if (!passwordCheck.valid) {
        return NextResponse.json(
          { success: false, error: passwordCheck.error },
          { status: 400 }
        );
      }
      trimmedNewPassword = passwordCheck.trimmed;
    }

    // 4. Validate optional replacement photo independently on server
    const photoResult = await extractAndValidateSubmittedPhoto(
      rawPhotoEntry,
      rawPhotoUrlEntry,
      'PATCH',
      id
    );
    if (!photoResult.ok) {
      return photoResult.response;
    }
    const validatedPhotoBuffer = photoResult.buffer;

    // 5. Connect to DB (fail closed outside approved mock env)
    await connectToDatabase();
    const dbReady = isDatabaseConnected();

    if (!dbReady && !canUseMockDatabase()) {
      return NextResponse.json(
        { success: false, error: 'Database connection unavailable. Cannot update delivery partner.' },
        { status: 503 }
      );
    }

    if (!dbReady) {
      const existingMock = MockDb.getDeliveryPartnerById(id);
      if (!existingMock) {
        return NextResponse.json({ success: false, error: 'Delivery partner not found.' }, { status: 404 });
      }

      const previousPhotoUrl = existingMock.photo;

      if (validatedPhotoBuffer) {
        try {
          uploadedAsset = await uploadRiderPhotoBufferToCloudinary(validatedPhotoBuffer);
          console.log(
            JSON.stringify({
              tag: 'cloudinary_upload_success',
              method: 'PATCH',
              partnerId: id,
              publicId: uploadedAsset.publicId,
              bytes: uploadedAsset.bytes ?? validatedPhotoBuffer.length,
              format: uploadedAsset.format ?? null,
            })
          );
        } catch (uploadErr: unknown) {
          const message =
            uploadErr instanceof Error ? uploadErr.message : 'Failed to upload replacement rider photo.';
          console.error(
            JSON.stringify({
              tag: 'cloudinary_upload_failed',
              method: 'PATCH',
              partnerId: id,
              errorCategory: 'cloudinary_upload_error',
              message,
            })
          );
          return apiErrorResponse(uploadErr, {
            route: 'PATCH /api/admin/delivery-partners:cloudinary-mock',
            publicMessage: 'Failed to upload replacement rider photo. Please verify the image and try again.',
            status: 502,
          });
        }
      }

      const updates: Record<string, unknown> = {};
      if (name) updates.name = name;
      if (rawPhone) updates.phone = normalizePhone(rawPhone);
      if (cnic) updates.cnic = cnic;
      if (bikeNumber) updates.bikeNumber = bikeNumber.toUpperCase();
      if (area) updates.area = area;
      if (city) updates.city = city;
      if (status) updates.status = status;
      if (trimmedNewPassword !== undefined) updates.password = trimmedNewPassword;
      if (uploadedAsset) {
        updates.photo = uploadedAsset.secureUrl;
      } else if (removePhoto) {
        updates.photo = '';
      }

      const updatedMock = MockDb.updateDeliveryPartner(id, updates);
      if (!updatedMock) {
        if (uploadedAsset?.publicId) {
          await destroyRiderPhotoFromCloudinary(uploadedAsset.publicId);
        }
        return NextResponse.json({ success: false, error: 'Delivery partner not found.' }, { status: 404 });
      }

      if (uploadedAsset || removePhoto) {
        console.log(
          JSON.stringify({
            tag: 'rider_db_saved',
            method: 'PATCH',
            riderId: id,
            photoIsCloudinary:
              typeof updatedMock.photo === 'string' &&
              updatedMock.photo.startsWith('https://res.cloudinary.com/'),
            photoRemoved: removePhoto && !uploadedAsset,
          })
        );
        const oldPublicId = extractDeliveryPartnerPublicIdFromUrl(previousPhotoUrl);
        if (oldPublicId && oldPublicId !== uploadedAsset?.publicId) {
          await destroyRiderPhotoFromCloudinary(oldPublicId);
        }
      }

      return NextResponse.json({
        success: true,
        data: serializeDeliveryPartnerApiResponse(updatedMock, includeFinancials),
        message: 'Delivery partner updated successfully.',
      });
    }

    if (!Types.ObjectId.isValid(id)) {
      return NextResponse.json({ success: false, error: 'Invalid delivery partner ID.' }, { status: 400 });
    }

    const partner = await DeliveryPartner.findById(id);
    if (!partner || partner.isDeleted) {
      return NextResponse.json({ success: false, error: 'Delivery partner not found.' }, { status: 404 });
    }

    const previousPhotoUrl = partner.photo;

    if (rawPhone) {
      const cleanPhone = normalizePhone(rawPhone);
      const conflict = await DeliveryPartner.findOne({
        _id: { $ne: partner._id },
        phone: cleanPhone,
        isDeleted: false,
      }).lean();
      if (conflict) {
        return NextResponse.json(
          { success: false, error: `Another delivery partner already uses phone ${cleanPhone}.` },
          { status: 409 }
        );
      }
      partner.phone = cleanPhone;
    }

    // Upload replacement photo AFTER validation & partner verification, BEFORE mutating partner.photo
    if (validatedPhotoBuffer) {
      try {
        uploadedAsset = await uploadRiderPhotoBufferToCloudinary(validatedPhotoBuffer);
        console.log(
          JSON.stringify({
            tag: 'cloudinary_upload_success',
            method: 'PATCH',
            partnerId: id,
            publicId: uploadedAsset.publicId,
            bytes: uploadedAsset.bytes ?? validatedPhotoBuffer.length,
            format: uploadedAsset.format ?? null,
          })
        );
      } catch (uploadErr: unknown) {
        const message =
          uploadErr instanceof Error ? uploadErr.message : 'Failed to upload replacement rider photo.';
        console.error(
          JSON.stringify({
            tag: 'cloudinary_upload_failed',
            method: 'PATCH',
            partnerId: id,
            errorCategory: 'cloudinary_upload_error',
            message,
          })
        );
        return apiErrorResponse(uploadErr, {
          route: 'PATCH /api/admin/delivery-partners:cloudinary',
          publicMessage: 'Failed to upload replacement rider photo. Please verify the image and try again.',
          status: 502,
        });
      }
    }

    if (name) partner.name = name;
    if (cnic) partner.cnic = cnic;
    if (bikeNumber) partner.bikeNumber = bikeNumber.toUpperCase();
    if (area) partner.area = area;
    if (city) partner.city = city;
    if (status) partner.status = status as DeliveryPartnerStatus;
    if (trimmedNewPassword !== undefined) {
      partner.password = trimmedNewPassword;
      partner.tokenVersion = (partner.tokenVersion ?? 0) + 1;
    }

    if (uploadedAsset) {
      partner.photo = uploadedAsset.secureUrl;
    } else if (removePhoto) {
      partner.photo = '';
    }
    // Otherwise existing partner.photo is preserved automatically

    await partner.save();

    // Only delete replaced/removed Cloudinary photo AFTER DB update succeeds
    if (uploadedAsset || removePhoto) {
      console.log(
        JSON.stringify({
          tag: 'rider_db_saved',
          method: 'PATCH',
          riderId: partner._id.toString(),
          photoIsCloudinary:
            typeof partner.photo === 'string' &&
            partner.photo.startsWith('https://res.cloudinary.com/'),
          photoRemoved: removePhoto && !uploadedAsset,
        })
      );
      const oldPublicId = extractDeliveryPartnerPublicIdFromUrl(previousPhotoUrl);
      if (oldPublicId && oldPublicId !== uploadedAsset?.publicId) {
        await destroyRiderPhotoFromCloudinary(oldPublicId);
      }
    }

    const partnerObj = partner.toObject();

    return NextResponse.json({
      success: true,
      data: serializeDeliveryPartnerApiResponse(partnerObj, includeFinancials),
      message: 'Delivery partner updated.',
    });
  } catch (error: unknown) {
    // Clean up orphaned new upload if DB update failed
    if (uploadedAsset?.publicId) {
      await destroyRiderPhotoFromCloudinary(uploadedAsset.publicId);
    }

    const message = error instanceof Error ? error.message : 'Failed to update delivery partner.';
    console.error(
      JSON.stringify({
        tag: 'rider_db_save_failed',
        method: 'PATCH',
        cleanedOrphanPublicId: uploadedAsset?.publicId ?? null,
        errorCategory: isDuplicateKeyError(error) ? 'duplicate_key' : 'database_error',
        message,
      })
    );

    if (isDuplicateKeyError(error)) {
      return NextResponse.json(
        { success: false, error: 'A delivery partner with this phone number already exists.' },
        { status: 409 }
      );
    }

    return apiErrorResponse(error, {
      route: 'PATCH /api/admin/delivery-partners',
      publicMessage: 'Failed to update delivery partner.',
    });
  }
}
