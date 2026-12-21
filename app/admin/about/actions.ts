'use server';

/**
 * @file app/admin/about/actions.ts
 * @description Server actions for About Us content and Gallery management with Cloudinary buffer streaming.
 * Strict RBAC: only super_admin can mutate data.
 * Zero filesystem writes (no public/ or /tmp usage).
 * Strict TypeScript: ZERO `any`.
 */

import { cloudinary, isCloudinaryConfigured } from '@/lib/cloudinary';
import { verifySuperAdminAuth } from '@/lib/auth-guard';
import { connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { AboutPage, type IAboutPage, type IAboutHeroImage, type IAboutTeamCategory } from '@/models/AboutPage';
import { GalleryItem, type IGalleryItem, type GalleryMediaType } from '@/models/GalleryItem';
import {
  isReadableFileEntry,
  validateUploadedImageBuffer,
  validateUploadedVideoBuffer,
} from '@/lib/image-validation';
import { stripHtml } from '@/lib/sanitize';
import { AppError, handleActionError } from '@/lib/error-handler';
import { revalidatePath } from 'next/cache';
import { Types } from 'mongoose';

const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024; // 10MB
const MAX_VIDEO_SIZE_BYTES = 100 * 1024 * 1024; // 100MB
const GALLERY_FOLDER = 'dawood-ox/gallery' as const;
const MAX_GALLERY_TITLE_LENGTH = 300;
const MAX_GALLERY_DESCRIPTION_LENGTH = 2000;

export interface GalleryVideoUploadSignature {
  cloudName: string;
  apiKey: string;
  signature: string;
  timestamp: number;
  folder: typeof GALLERY_FOLDER;
}

/**
 * Helper to validate if a string is a valid 24-char hex MongoDB ObjectId
 */
function isValidObjectId(id: string | null | undefined): boolean {
  if (!id || typeof id !== 'string') return false;
  return /^[0-9a-fA-F]{24}$/.test(id.trim());
}

/**
 * Helper to upload buffer directly to Cloudinary without disk persistence.
 * Strictly streams media to Cloudinary and returns hosted asset URLs.
 * Throws controlled errors with secure diagnostic server logging if Cloudinary API upload fails.
 */
async function uploadBufferToCloudinary(
  buffer: Buffer,
  folder: 'dawood-ox/about' | 'dawood-ox/gallery',
  resourceType: 'auto' | 'image' | 'video' = 'auto',
  mimeType: string = 'image/jpeg'
): Promise<{ secure_url: string; public_id: string }> {
  if (!isCloudinaryConfigured()) {
    console.error('[Cloudinary Config Error]: Missing CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, or CLOUDINARY_API_SECRET.');
    throw new AppError('Media upload service is not configured on the server.');
  }

  return new Promise<{ secure_url: string; public_id: string }>((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: resourceType,
      },
      (error, res) => {
        if (error || !res) {
          const errObj = (error || {}) as Record<string, unknown>;
          const httpCode = typeof errObj.http_code === 'number' ? errObj.http_code : undefined;
          const rawMessage = error?.message || 'Empty response received from Cloudinary API';
          const errorName = error?.name || 'CloudinaryError';
          
          // Safely extract Cloudinary's custom error response header if present
          const headers = (errObj.headers || {}) as Record<string, unknown>;
          const xCldError =
            (typeof errObj.x_cld_error === 'string' ? errObj.x_cld_error : undefined) ||
            (typeof headers['x-cld-error'] === 'string' ? headers['x-cld-error'] : undefined);

          // SECURE SERVER-SIDE DIAGNOSTIC LOGGING
          console.error('[Cloudinary SDK Error Diagnostic]:', {
            message: rawMessage,
            http_code: httpCode,
            name: errorName,
            x_cld_error: xCldError,
            folder,
            resourceType,
            mimeType,
            bufferSizeBytes: buffer.length,
          });

          reject(new AppError('Media upload to Cloudinary failed. Please try again.'));
          return;
        }

        resolve({
          secure_url: res.secure_url,
          public_id: res.public_id,
        });
      }
    );

    uploadStream.end(buffer);
  });
}

/**
 * Enforces strict live DB-verified super_admin session check.
 */
async function requireSuperAdminSession(): Promise<string> {
  const auth = await verifySuperAdminAuth();
  if (!auth.authorized) {
    throw new AppError(auth.error || 'Access denied. Only Super Admin can modify the About page and Gallery.');
  }
  return auth.userId || '';
}

/**
 * Isolated, read-only diagnostic action (Super Admin only).
 * Executes a 100% read-only Cloudinary Admin API ping (`cloudinary.api.ping()`).
 * Distinguishes general API authentication failure from upload-specific stream rejection.
 * Strictly sanitizes output; NEVER logs or returns keys, secrets, or headers.
 */
export async function diagnoseCloudinaryConnection(): Promise<{
  success: boolean;
  pingStatus?: string;
  httpCode?: number;
  error?: string;
}> {
  try {
    await requireSuperAdminSession();

    const pingResult = await cloudinary.api.ping();

    console.info('[Cloudinary Read-Only Diagnostic]: Ping succeeded.', {
      status: pingResult?.status,
    });

    return {
      success: true,
      pingStatus: pingResult?.status || 'ok',
    };
  } catch (err: unknown) {
    const errObj = (err || {}) as Record<string, unknown>;
    const httpCode = typeof errObj.http_code === 'number' ? errObj.http_code : undefined;
    const msg = err instanceof Error ? err.message : 'Cloudinary ping failed';

    console.error('[Cloudinary Read-Only Diagnostic Failed]:', {
      http_code: httpCode,
      message: msg,
    });

    if (err instanceof AppError) {
      return { success: false, error: err.message };
    }

    return {
      success: false,
      httpCode,
      error: 'Cloudinary read-only API ping failed.',
    };
  }
}

/**
 * Default About page seed data
 */
const DEFAULT_ABOUT_PAGE: Partial<IAboutPage> = {
  heroImages: [
    {
      url: 'https://images.unsplash.com/photo-1549298916-b41d501d3772?q=80&w=1400&auto=format&fit=crop',
      alt: 'OX Shoes Flagship Atelier Storefront',
    },
    {
      url: 'https://images.unsplash.com/photo-1449505278894-297fdb3edbc1?q=80&w=600&auto=format&fit=crop',
      alt: 'Artisan Workshop Interior',
    },
    {
      url: 'https://images.unsplash.com/photo-1560769629-975ec94e6a86?q=80&w=600&auto=format&fit=crop',
      alt: 'Handcrafted Bovine Leather Stitching',
    },
  ],
  manager: {
    name: 'Dawood Khan',
    description:
      'Master craftsman with over 20 years of bespoke handmade footwear excellence. Directing OX Shoes with unwavering devotion to pure Pakistani cobbler heritage.',
    phone: '+92-300-1234567',
    imageUrl: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
  },
  teamCategories: [
    { role: 'Super Admin', count: 1 },
    { role: 'Managers', count: 1 },
    { role: 'Master Craftsmen', count: 12 },
    { role: 'Delivery Partners', count: 5 },
  ],
};

/**
 * Default Gallery placeholder seed data
 */
const DEFAULT_GALLERY_ITEMS: Array<Partial<IGalleryItem>> = [
  {
    url: 'https://res.cloudinary.com/demo/image/upload/sample.jpg',
    type: 'image',
    title: 'Heritage Leatherwork',
    description: 'Precision cutting of full-grain cowhide leather.',
  },
  {
    url: 'https://images.unsplash.com/photo-1525966222134-fcfa99b8ae77?q=80&w=800&auto=format&fit=crop',
    type: 'image',
    title: 'Hand-Welted Soles',
    description: 'Reinforced tyre soles prepared for durable wear.',
  },
  {
    url: 'https://images.unsplash.com/photo-1608256246200-53e635b5b65f?q=80&w=800&auto=format&fit=crop',
    type: 'image',
    title: 'Waxed Thread Detailing',
    description: 'Traditional artisan cross-stitching on Peshawari chappals.',
  },
  {
    url: 'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4',
    type: 'video',
    title: 'Atelier Workshop Tour',
    description: 'A glimpse into our daily handcrafted shoemaking process.',
  },
];

/**
 * Fetch single AboutPage document (read-only; returns non-persisted defaults if none exists).
 * Publicly callable without authentication.
 */
export async function getAboutPageData(): Promise<{
  success: boolean;
  data?: IAboutPage;
  error?: string;
}> {
  try {
    await connectToDatabase();
    const about = isDatabaseConnected() ? await AboutPage.findOne().lean() : null;

    if (!about) {
      return {
        success: true,
        data: JSON.parse(JSON.stringify(DEFAULT_ABOUT_PAGE)) as IAboutPage,
      };
    }

    return {
      success: true,
      data: JSON.parse(JSON.stringify(about)),
    };
  } catch (error: unknown) {
    return handleActionError<IAboutPage>(error);
  }
}

async function cleanupCloudinaryAssets(
  assets: Array<{ publicId: string; resourceType: 'image' | 'video' }>
): Promise<void> {
  if (!isCloudinaryConfigured() || assets.length === 0) return;
  await Promise.all(
    assets.map(async ({ publicId, resourceType }) => {
      try {
        await cloudinary.uploader.destroy(publicId, { resource_type: resourceType });
      } catch (cleanupErr) {
        console.warn('[About/Gallery Cloudinary Cleanup Warning]:', cleanupErr);
      }
    })
  );
}

/**
 * Update About Page data (Super Admin only).
 * Handles manager text, manager photo upload to 'dawood-ox/about',
 * hero imagery uploads, and team counts.
 */
export async function updateAboutPage(formData: FormData): Promise<{
  success: boolean;
  data?: IAboutPage;
  error?: string;
}> {
  const uploadedAssets: Array<{ publicId: string; resourceType: 'image' | 'video' }> = [];

  try {
    const userId = await requireSuperAdminSession();
    await connectToDatabase();
    if (!isDatabaseConnected()) {
      throw new AppError('Database connection unavailable.');
    }

    const managerName = stripHtml(formData.get('managerName') as string).slice(0, 120) || 'Dawood Khan';
    const managerDescription = stripHtml(formData.get('managerDescription') as string).slice(0, 2000);
    const managerPhone = stripHtml(formData.get('managerPhone') as string).slice(0, 40) || '+92-300-1234567';

    // Parse and sanitize team categories JSON
    const teamCategoriesJson = formData.get('teamCategories') as string;
    let teamCategories: IAboutTeamCategory[] = DEFAULT_ABOUT_PAGE.teamCategories || [];
    if (teamCategoriesJson) {
      try {
        const parsed = JSON.parse(teamCategoriesJson);
        if (Array.isArray(parsed)) {
          const validCats = parsed
            .filter(
              (c): c is { role: string; count: number } =>
                Boolean(c) &&
                typeof c === 'object' &&
                typeof (c as { role?: unknown }).role === 'string' &&
                typeof (c as { count?: unknown }).count === 'number' &&
                Number.isFinite((c as { count: number }).count) &&
                (c as { count: number }).count >= 0
            )
            .slice(0, 20)
            .map((c) => ({
              role: stripHtml(c.role).slice(0, 100),
              count: Math.floor(c.count),
            }))
            .filter((c) => c.role.length > 0);
          if (validCats.length > 0) {
            teamCategories = validCats;
          }
        }
      } catch {
        // Fallback to default if invalid JSON
      }
    }

    // Existing about page doc
    let aboutDoc = await AboutPage.findOne();
    if (!aboutDoc) {
      aboutDoc = new AboutPage(DEFAULT_ABOUT_PAGE);
    }

    // Handle optional manager image upload with binary magic-byte validation
    const rawManagerImage = formData.get('managerImage');
    let managerImageUrl = aboutDoc.manager?.imageUrl || DEFAULT_ABOUT_PAGE.manager!.imageUrl;
    let managerPublicId = aboutDoc.manager?.publicId;

    if (isReadableFileEntry(rawManagerImage)) {
      const arrayBuf = await rawManagerImage.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      const validation = validateUploadedImageBuffer(
        { name: rawManagerImage.name, type: rawManagerImage.type, size: buffer.length },
        new Uint8Array(buffer),
        MAX_IMAGE_SIZE_BYTES
      );
      if (!validation.valid) {
        throw new AppError(validation.error || 'Invalid manager image file.');
      }

      const uploadResult = await uploadBufferToCloudinary(
        buffer,
        'dawood-ox/about',
        'image',
        validation.detectedMime || 'image/jpeg'
      );
      uploadedAssets.push({ publicId: uploadResult.public_id, resourceType: 'image' });
      managerImageUrl = uploadResult.secure_url;
      managerPublicId = uploadResult.public_id;
    }

    // Handle Hero images (primary background + 2 interior showcase images)
    const existingHeroImages = [...(aboutDoc.heroImages || [])];
    const heroImage0 = formData.get('heroImage0');
    const heroImage1 = formData.get('heroImage1');
    const heroImage2 = formData.get('heroImage2');

    const heroAlt0 = stripHtml(formData.get('heroAlt0') as string).slice(0, 200) || 'Storefront Exterior';
    const heroAlt1 = stripHtml(formData.get('heroAlt1') as string).slice(0, 200) || 'Artisan Workshop';
    const heroAlt2 = stripHtml(formData.get('heroAlt2') as string).slice(0, 200) || 'Handmade Detailing';

    const newHeroList: IAboutHeroImage[] = [
      existingHeroImages[0] || { url: DEFAULT_ABOUT_PAGE.heroImages![0].url, alt: heroAlt0 },
      existingHeroImages[1] || { url: DEFAULT_ABOUT_PAGE.heroImages![1].url, alt: heroAlt1 },
      existingHeroImages[2] || { url: DEFAULT_ABOUT_PAGE.heroImages![2].url, alt: heroAlt2 },
    ];

    newHeroList[0].alt = heroAlt0;
    newHeroList[1].alt = heroAlt1;
    newHeroList[2].alt = heroAlt2;

    const heroInputs: Array<{ entry: unknown; idx: number; alt: string }> = [
      { entry: heroImage0, idx: 0, alt: heroAlt0 },
      { entry: heroImage1, idx: 1, alt: heroAlt1 },
      { entry: heroImage2, idx: 2, alt: heroAlt2 },
    ];

    for (const heroInput of heroInputs) {
      if (isReadableFileEntry(heroInput.entry)) {
        const arrayBuf = await heroInput.entry.arrayBuffer();
        const buffer = Buffer.from(arrayBuf);
        const validation = validateUploadedImageBuffer(
          { name: heroInput.entry.name, type: heroInput.entry.type, size: buffer.length },
          new Uint8Array(buffer),
          MAX_IMAGE_SIZE_BYTES
        );
        if (!validation.valid) {
          throw new AppError(validation.error || `Invalid hero image ${heroInput.idx + 1}.`);
        }
        const res = await uploadBufferToCloudinary(
          buffer,
          'dawood-ox/about',
          'image',
          validation.detectedMime || 'image/jpeg'
        );
        uploadedAssets.push({ publicId: res.public_id, resourceType: 'image' });
        newHeroList[heroInput.idx] = { url: res.secure_url, alt: heroInput.alt, publicId: res.public_id };
      }
    }

    aboutDoc.manager = {
      name: managerName,
      description: managerDescription,
      phone: managerPhone,
      imageUrl: managerImageUrl,
      publicId: managerPublicId,
    };
    aboutDoc.heroImages = newHeroList;
    aboutDoc.teamCategories = teamCategories;
    if (isValidObjectId(userId)) {
      aboutDoc.lastUpdatedBy = userId as unknown as IAboutPage['lastUpdatedBy'];
    } else {
      aboutDoc.lastUpdatedBy = null;
    }

    await aboutDoc.save();

    revalidatePath('/about');
    revalidatePath('/admin/about');

    return {
      success: true,
      data: JSON.parse(JSON.stringify(aboutDoc.toObject())),
    };
  } catch (error: unknown) {
    await cleanupCloudinaryAssets(uploadedAssets);
    return handleActionError<IAboutPage>(error);
  }
}

/**
 * Fetch all GalleryItems sorted newest first (read-only; returns non-persisted defaults if empty).
 * Publicly callable without authentication.
 */
export async function getGalleryItems(): Promise<{
  success: boolean;
  data?: IGalleryItem[];
  error?: string;
}> {
  try {
    await connectToDatabase();
    const items = isDatabaseConnected() ? await GalleryItem.find().sort({ createdAt: -1 }).lean() : [];

    if (items.length === 0) {
      const defaults = DEFAULT_GALLERY_ITEMS.map((item, idx) => ({
        _id: `default-gallery-${idx + 1}`,
        ...item,
      }));
      return {
        success: true,
        data: JSON.parse(JSON.stringify(defaults)) as IGalleryItem[],
      };
    }

    return {
      success: true,
      data: JSON.parse(JSON.stringify(items)),
    };
  } catch (error: unknown) {
    return handleActionError<IGalleryItem[]>(error);
  }
}

/**
 * Upload and add a new Gallery item (Super Admin only).
 * Validates binary magic bytes and streams directly to Cloudinary 'dawood-ox/gallery'.
 */
export async function addGalleryItem(formData: FormData): Promise<{
  success: boolean;
  data?: IGalleryItem;
  error?: string;
}> {
  const uploadedAssets: Array<{ publicId: string; resourceType: 'image' | 'video' }> = [];

  try {
    const userId = await requireSuperAdminSession();
    await connectToDatabase();
    if (!isDatabaseConnected()) {
      throw new AppError('Database connection unavailable.');
    }

    const rawFile = formData.get('file');
    const title = stripHtml(formData.get('title') as string).slice(0, MAX_GALLERY_TITLE_LENGTH);
    const description = stripHtml(formData.get('description') as string).slice(
      0,
      MAX_GALLERY_DESCRIPTION_LENGTH
    );

    if (!isReadableFileEntry(rawFile)) {
      throw new AppError('Please select an image or video file to upload.');
    }

    const mime = (rawFile.type || '').trim().toLowerCase();
    let type: GalleryMediaType = 'image';
    if (mime.startsWith('video/')) {
      type = 'video';
    } else if (mime.startsWith('image/')) {
      type = 'image';
    } else {
      throw new AppError('Unsupported file type. Only images and videos are permitted.');
    }

    const buffer = Buffer.from(await rawFile.arrayBuffer());
    const fileMeta = { name: rawFile.name, type: rawFile.type, size: buffer.length };

    let verifiedMime: string;
    if (type === 'image') {
      const imgValidation = validateUploadedImageBuffer(fileMeta, new Uint8Array(buffer), MAX_IMAGE_SIZE_BYTES);
      if (!imgValidation.valid) {
        throw new AppError(imgValidation.error || 'Invalid image file.');
      }
      verifiedMime = imgValidation.detectedMime || 'image/jpeg';
    } else {
      const vidValidation = validateUploadedVideoBuffer(fileMeta, new Uint8Array(buffer), MAX_VIDEO_SIZE_BYTES);
      if (!vidValidation.valid) {
        throw new AppError(vidValidation.error || 'Invalid video file.');
      }
      verifiedMime = vidValidation.detectedMime || 'video/mp4';
    }

    const uploadResult = await uploadBufferToCloudinary(
      buffer,
      'dawood-ox/gallery',
      type === 'video' ? 'video' : 'image',
      verifiedMime
    );
    uploadedAssets.push({
      publicId: uploadResult.public_id,
      resourceType: type === 'video' ? 'video' : 'image',
    });

    const validUserId = isValidObjectId(userId) ? userId : null;

    const newItem = await GalleryItem.create({
      url: uploadResult.secure_url,
      type,
      title,
      description,
      publicId: uploadResult.public_id,
      createdBy: validUserId,
    });

    revalidatePath('/about');
    revalidatePath('/admin/about');

    return {
      success: true,
      data: JSON.parse(JSON.stringify(newItem.toObject())),
    };
  } catch (error: unknown) {
    await cleanupCloudinaryAssets(uploadedAssets);
    return handleActionError<IGalleryItem>(error);
  }
}

/**
 * Delete a Gallery item (Super Admin only).
 * Deletes from MongoDB and destroys from Cloudinary if publicId exists.
 */
export async function deleteGalleryItem(id: string): Promise<{
  success: boolean;
  error?: string;
}> {
  try {
    await requireSuperAdminSession();

    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!Types.ObjectId.isValid(cleanId)) {
      return { success: false, error: 'Invalid gallery item ID.' };
    }

    await connectToDatabase();

    const item = await GalleryItem.findById(cleanId);
    if (!item) {
      return { success: false, error: 'Gallery item not found.' };
    }

    if (item.publicId && isCloudinaryConfigured() && !item.publicId.startsWith('ox_')) {
      try {
        await cloudinary.uploader.destroy(item.publicId, {
          resource_type: item.type === 'video' ? 'video' : 'image',
        });
      } catch (cloudErr: unknown) {
        console.warn('Could not destroy Cloudinary resource:', cloudErr);
      }
    }

    await GalleryItem.findByIdAndDelete(cleanId);

    revalidatePath('/about');
    revalidatePath('/admin/about');

    return { success: true };
  } catch (error: unknown) {
    return handleActionError<never>(error);
  }
}

/**
 * Validate that a Cloudinary video URL uses HTTPS, res.cloudinary.com,
 * and belongs to the expected cloud name under /video/upload/.
 */
function assertValidCloudinaryVideoUrl(urlString: string, expectedCloudName: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new AppError('Invalid Cloudinary video URL.');
  }

  if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com') {
    throw new AppError('Video URL must use HTTPS on res.cloudinary.com.');
  }

  if (parsed.username || parsed.password || parsed.port) {
    throw new AppError('Video URL contains invalid credentials or port.');
  }

  const expectedPrefix = `/${expectedCloudName}/video/upload/`;
  if (!parsed.pathname.startsWith(expectedPrefix)) {
    throw new AppError('Video URL does not match the configured Cloudinary cloud or video upload path.');
  }

  return parsed;
}

/**
 * Safely extract HTTP status and message from a Cloudinary Admin API error
 * without logging or exposing raw request_options or credentials.
 */
function extractSanitizedCloudinaryAdminError(err: unknown): {
  httpCode?: number;
  message: string;
} {
  const errObj = (typeof err === 'object' && err !== null ? err : {}) as Record<string, unknown>;
  const nestedErr = (
    typeof errObj.error === 'object' && errObj.error !== null ? errObj.error : {}
  ) as Record<string, unknown>;

  const httpCode =
    typeof nestedErr.http_code === 'number'
      ? nestedErr.http_code
      : typeof errObj.http_code === 'number'
        ? errObj.http_code
        : undefined;

  const rawMessage =
    typeof nestedErr.message === 'string' && nestedErr.message.trim()
      ? nestedErr.message.trim()
      : typeof errObj.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : err instanceof Error
          ? err.message
          : 'Cloudinary verification failed';

  const sanitizedMessage = rawMessage
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9+/=._-]+/gi, '$1 [REDACTED]')
    .replace(/\b(api_key|api_secret|signature)=([^\s&,'"]+)/gi, '$1=[REDACTED]');

  return { httpCode, message: sanitizedMessage };
}

/**
 * Generate short-lived signed upload parameters for direct browser-to-Cloudinary
 * gallery video uploads (Super Admin only). Bypasses serverless payload limits
 * while preserving signed server-side authentication and keeping API secret on server.
 */
export async function createGalleryVideoUploadSignature(input: {
  fileSize: number;
  fileType: string;
}): Promise<{
  success: boolean;
  data?: GalleryVideoUploadSignature;
  error?: string;
}> {
  try {
    await requireSuperAdminSession();

    if (!isCloudinaryConfigured()) {
      console.error('[createGalleryVideoUploadSignature Config Error]: Missing Cloudinary env vars.');
      throw new AppError('Media upload service is not configured on the server.');
    }

    const fileType = typeof input?.fileType === 'string' ? input.fileType.trim().toLowerCase() : '';
    const fileSize = typeof input?.fileSize === 'number' ? input.fileSize : NaN;

    if (!fileType.startsWith('video/')) {
      throw new AppError('Unsupported file type. Only video/* files are permitted for video upload.');
    }

    if (!Number.isFinite(fileSize) || fileSize <= 0) {
      throw new AppError('Video file is empty or has an invalid size.');
    }

    if (fileSize > MAX_VIDEO_SIZE_BYTES) {
      throw new AppError('Video file exceeds the 100MB limit.');
    }

    const cfg = cloudinary.config();
    const cloudName = typeof cfg.cloud_name === 'string' ? cfg.cloud_name.trim() : '';
    const apiKey = typeof cfg.api_key === 'string' ? cfg.api_key.trim() : '';
    const apiSecret = typeof cfg.api_secret === 'string' ? cfg.api_secret.trim() : '';

    if (!cloudName || !apiKey || !apiSecret) {
      console.error('[createGalleryVideoUploadSignature Config Error]: Cloudinary server configuration incomplete.');
      throw new AppError('Media upload service is not configured on the server.');
    }

    const timestamp = Math.round(Date.now() / 1000);
    const paramsToSign = {
      folder: GALLERY_FOLDER,
      timestamp,
    };

    const signature = cloudinary.utils.api_sign_request(paramsToSign, apiSecret);

    return {
      success: true,
      data: {
        cloudName,
        apiKey,
        signature,
        timestamp,
        folder: GALLERY_FOLDER,
      },
    };
  } catch (error: unknown) {
    return handleActionError<GalleryVideoUploadSignature>(error);
  }
}

/**
 * Verify a direct-to-Cloudinary uploaded video via Cloudinary's authenticated Admin API
 * and persist the GalleryItem record in MongoDB (Super Admin only).
 */
export async function saveGalleryVideoItem(input: {
  publicId: string;
  secureUrl: string;
  title?: string;
  description?: string;
}): Promise<{
  success: boolean;
  data?: IGalleryItem;
  error?: string;
}> {
  try {
    const userId = await requireSuperAdminSession();

    if (!isCloudinaryConfigured()) {
      console.error('[saveGalleryVideoItem Config Error]: Missing Cloudinary env vars.');
      throw new AppError('Media upload service is not configured on the server.');
    }

    const cfg = cloudinary.config();
    const expectedCloudName = typeof cfg.cloud_name === 'string' ? cfg.cloud_name.trim() : '';
    if (!expectedCloudName) {
      console.error('[saveGalleryVideoItem Config Error]: Cloudinary cloud name is not configured.');
      throw new AppError('Media upload service is not configured on the server.');
    }

    const cleanPublicId = typeof input?.publicId === 'string' ? input.publicId.trim() : '';
    const cleanSecureUrl = typeof input?.secureUrl === 'string' ? input.secureUrl.trim() : '';

    if (!cleanPublicId || !cleanSecureUrl) {
      throw new AppError('Missing uploaded video identifier or URL.');
    }

    if (
      cleanPublicId.length > 255 ||
      cleanPublicId.startsWith('/') ||
      cleanPublicId.endsWith('/') ||
      cleanPublicId.includes('..') ||
      cleanPublicId.includes('//') ||
      !/^[a-zA-Z0-9_\-./]+$/.test(cleanPublicId)
    ) {
      throw new AppError('Invalid Cloudinary public_id format.');
    }

    if (input.title !== undefined && typeof input.title !== 'string') {
      throw new AppError('Invalid gallery title.');
    }
    if (input.description !== undefined && typeof input.description !== 'string') {
      throw new AppError('Invalid gallery description.');
    }

    const cleanTitle = (input.title ?? '').trim();
    const cleanDescription = (input.description ?? '').trim();

    if (cleanTitle.length > MAX_GALLERY_TITLE_LENGTH) {
      throw new AppError(`Title must be ${MAX_GALLERY_TITLE_LENGTH} characters or fewer.`);
    }
    if (cleanDescription.length > MAX_GALLERY_DESCRIPTION_LENGTH) {
      throw new AppError(`Description must be ${MAX_GALLERY_DESCRIPTION_LENGTH} characters or fewer.`);
    }

    // Validate client-supplied URL strictly uses HTTPS and expected Cloudinary cloud
    assertValidCloudinaryVideoUrl(cleanSecureUrl, expectedCloudName);

    // Verify the uploaded asset directly through Cloudinary's authenticated Admin API
    let assetRecord: Record<string, unknown>;
    try {
      assetRecord = (await cloudinary.api.resource(cleanPublicId, {
        resource_type: 'video',
        type: 'upload',
      })) as Record<string, unknown>;
    } catch (adminErr: unknown) {
      const firstErr = extractSanitizedCloudinaryAdminError(adminErr);
      if (firstErr.httpCode === 404) {
        // Brief single retry in case of immediate post-upload propagation lag
        await new Promise((resolve) => setTimeout(resolve, 400));
        try {
          assetRecord = (await cloudinary.api.resource(cleanPublicId, {
            resource_type: 'video',
            type: 'upload',
          })) as Record<string, unknown>;
        } catch (retryErr: unknown) {
          const retryInfo = extractSanitizedCloudinaryAdminError(retryErr);
          console.error('[saveGalleryVideoItem Admin Verification Error]:', retryInfo);
          throw new AppError('Could not verify uploaded video in Cloudinary. Please retry.');
        }
      } else {
        console.error('[saveGalleryVideoItem Admin Verification Error]:', firstErr);
        throw new AppError('Could not verify uploaded video in Cloudinary. Please retry.');
      }
    }

    const verifiedPublicId =
      typeof assetRecord.public_id === 'string' ? assetRecord.public_id.trim() : '';
    const verifiedSecureUrl =
      typeof assetRecord.secure_url === 'string' ? assetRecord.secure_url.trim() : '';
    const verifiedResourceType =
      typeof assetRecord.resource_type === 'string' ? assetRecord.resource_type.trim() : '';
    const verifiedAssetFolder =
      typeof assetRecord.asset_folder === 'string' ? assetRecord.asset_folder.trim() : '';
    const verifiedFolder =
      typeof assetRecord.folder === 'string' ? assetRecord.folder.trim() : '';
    const verifiedBytes =
      typeof assetRecord.bytes === 'number' ? assetRecord.bytes : undefined;

    if (!verifiedPublicId || verifiedPublicId !== cleanPublicId) {
      throw new AppError('Cloudinary asset public_id verification mismatch.');
    }

    if (verifiedResourceType !== 'video') {
      throw new AppError('Verified Cloudinary asset is not a video.');
    }

    const inExpectedFolder =
      verifiedPublicId.startsWith(`${GALLERY_FOLDER}/`) ||
      verifiedAssetFolder === GALLERY_FOLDER ||
      verifiedFolder === GALLERY_FOLDER;

    if (!inExpectedFolder) {
      throw new AppError('Uploaded video is not located in the authorized gallery folder.');
    }

    if (!verifiedSecureUrl) {
      throw new AppError('Cloudinary asset verification did not return a secure_url.');
    }

    const parsedVerifiedUrl = assertValidCloudinaryVideoUrl(verifiedSecureUrl, expectedCloudName);
    const parsedClientUrl = assertValidCloudinaryVideoUrl(cleanSecureUrl, expectedCloudName);

    if (parsedVerifiedUrl.pathname !== parsedClientUrl.pathname) {
      throw new AppError('Uploaded video URL does not match the verified Cloudinary asset.');
    }

    if (verifiedBytes !== undefined && (verifiedBytes <= 0 || verifiedBytes > MAX_VIDEO_SIZE_BYTES)) {
      throw new AppError('Uploaded video size is invalid or exceeds the 100MB limit.');
    }

    await connectToDatabase();

    const validUserId = isValidObjectId(userId) ? userId : null;

    const newItem = await GalleryItem.create({
      url: verifiedSecureUrl,
      type: 'video',
      title: cleanTitle,
      description: cleanDescription,
      publicId: verifiedPublicId,
      createdBy: validUserId,
    });

    revalidatePath('/about');
    revalidatePath('/admin/about');

    return {
      success: true,
      data: JSON.parse(JSON.stringify(newItem.toObject())),
    };
  } catch (error: unknown) {
    return handleActionError<IGalleryItem>(error);
  }
}
