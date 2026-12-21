'use server';

/**
 * @file actions/banner.actions.ts
 * @description Server actions for promotional hero banners and announcement strips.
 * Strict TypeScript: ZERO `any`.
 */

import { canUseMockDatabase, connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { Banner } from '@/models/Banner';
import { successResponse, errorResponse, type ActionResult } from '@/lib/response';
import { handleActionError } from '@/lib/error-handler';
import { BannerPosition, type IBanner } from '@/types';
import { MockDb } from '@/lib/db/mock-store';
import { Types } from 'mongoose';
import { revalidatePath } from 'next/cache';
import { z } from 'zod';
import { verifyElevatedAdminAuth } from '@/lib/auth-guard';
import { sanitizeSafeLinkUrl, stripHtml } from '@/lib/sanitize';

const bannerPayloadSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  image: z.string().trim().max(1000).optional(),
  mobileImage: z.string().trim().max(1000).optional(),
  link: z.string().trim().max(500).optional(),
  position: z.nativeEnum(BannerPosition).optional(),
  order: z.number().int().min(0).max(10000).optional(),
  isActive: z.boolean().optional(),
  startsAt: z.union([z.date(), z.string()]).optional(),
  expiresAt: z.union([z.date(), z.string()]).optional(),
});

/**
 * Private helper to verify that the caller has elevated administrative clearance (SUPER_ADMIN or ADMIN).
 * Verifies caller against live database user status (checking isDeleted / account deactivation).
 * MANAGER, RIDER, CUSTOMER, and unauthenticated callers are strictly denied.
 */
async function verifyBannerAdminAuth(): Promise<boolean> {
  try {
    const auth = await verifyElevatedAdminAuth();
    return auth.authorized;
  } catch {
    return false;
  }
}

const DEFAULT_BANNERS: IBanner[] = [
  {
    _id: new Types.ObjectId(),
    title: 'Grand Eid Footwear Collection — Up to 30% Off',
    image: 'https://images.unsplash.com/photo-1549298916-b41d501d3772?auto=format&fit=crop&w=1600&q=80',
    mobileImage: 'https://images.unsplash.com/photo-1549298916-b41d501d3772?auto=format&fit=crop&w=800&q=80',
    link: '/shop?category=Men',
    position: BannerPosition.HERO,
    order: 1,
    isActive: true,
    startsAt: new Date(),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    createdAt: new Date(),
    updatedAt: new Date(),
  },
  {
    _id: new Types.ObjectId(),
    title: 'FREE EXPRESS SHIPPING ON ALL ORDERS OVER PKR 3,500 ACROSS PAKISTAN',
    image: '',
    link: '/shop',
    position: BannerPosition.TOP_STRIP,
    order: 1,
    isActive: true,
    startsAt: new Date(),
    expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    createdAt: new Date(),
    updatedAt: new Date(),
  },
];

export async function getBanners(position?: BannerPosition): Promise<ActionResult<IBanner[]>> {
  try {
    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable: Unable to retrieve banners.');
      }
      const filtered = position ? DEFAULT_BANNERS.filter((b) => b.position === position) : DEFAULT_BANNERS;
      return successResponse(filtered);
    }

    const query: Record<string, unknown> = { isActive: true };
    if (position) query.position = position;

    const banners = await Banner.find(query).sort({ order: 1 }).lean();
    return successResponse(JSON.parse(JSON.stringify(banners || [])));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function getAllAdminBanners(): Promise<ActionResult<IBanner[]>> {
  try {
    if (!(await verifyBannerAdminAuth())) {
      return errorResponse('Unauthorized: Administrative clearance required.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable: Unable to retrieve banners.');
      }
      return successResponse(MockDb.getAllBanners());
    }

    const banners = await Banner.find().sort({ order: 1, createdAt: -1 }).lean();
    return successResponse(JSON.parse(JSON.stringify(banners || [])));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function createBanner(payload: Partial<IBanner>): Promise<ActionResult<IBanner>> {
  try {
    if (!(await verifyBannerAdminAuth())) {
      return errorResponse('Unauthorized: Administrative clearance required to create banners.');
    }

    const parsed = bannerPayloadSchema.safeParse(payload);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || 'Invalid banner details.');
    }
    const data = parsed.data;

    const linkCheck = sanitizeSafeLinkUrl(data.link ?? '/shop', { allowExternalHttps: true });
    if (!linkCheck.valid) {
      return errorResponse(linkCheck.error || 'Invalid banner link URL.');
    }
    const imgCheck = sanitizeSafeLinkUrl(data.image ?? '', { allowExternalHttps: true });
    if (!imgCheck.valid) {
      return errorResponse(imgCheck.error || 'Invalid banner image URL.');
    }
    const mobileImgCheck = sanitizeSafeLinkUrl(data.mobileImage ?? data.image ?? '', {
      allowExternalHttps: true,
    });
    if (!mobileImgCheck.valid) {
      return errorResponse(mobileImgCheck.error || 'Invalid banner mobile image URL.');
    }

    const safePayload: Partial<IBanner> = {
      title: stripHtml(data.title || 'Special Promotion — OX Shoes'),
      image: imgCheck.sanitized || '',
      mobileImage: mobileImgCheck.sanitized || imgCheck.sanitized || '',
      link: linkCheck.sanitized || '/shop',
      position: data.position || BannerPosition.HERO,
      order: data.order ?? 1,
      isActive: data.isActive !== undefined ? data.isActive : true,
      startsAt: (data.startsAt as Date) || new Date(),
      expiresAt: (data.expiresAt as Date) || new Date(Date.now() + 60 * 24 * 60 * 60 * 1000),
    };

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable: Unable to create banner.');
      }
      const created = MockDb.addBanner(safePayload);
      revalidatePath('/admin');
      revalidatePath('/');
      return successResponse(created);
    }

    const doc = await Banner.create(safePayload);

    revalidatePath('/admin');
    revalidatePath('/');
    return successResponse(JSON.parse(JSON.stringify(doc)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function updateBanner(
  bannerId: string,
  updates: Partial<IBanner>
): Promise<ActionResult<IBanner>> {
  try {
    if (!(await verifyBannerAdminAuth())) {
      return errorResponse('Unauthorized: Administrative clearance required to update banners.');
    }

    const parsed = bannerPayloadSchema.safeParse(updates);
    if (!parsed.success) {
      return errorResponse(parsed.error.issues[0]?.message || 'Invalid banner updates.');
    }
    const data = parsed.data;
    const safeUpdates: Record<string, unknown> = {};
    if (data.title !== undefined) safeUpdates.title = stripHtml(data.title);
    if (data.position !== undefined) safeUpdates.position = data.position;
    if (data.order !== undefined) safeUpdates.order = data.order;
    if (data.isActive !== undefined) safeUpdates.isActive = data.isActive;
    if (data.startsAt !== undefined) safeUpdates.startsAt = data.startsAt;
    if (data.expiresAt !== undefined) safeUpdates.expiresAt = data.expiresAt;
    if (data.link !== undefined) {
      const check = sanitizeSafeLinkUrl(data.link, { allowExternalHttps: true });
      if (!check.valid) return errorResponse(check.error || 'Invalid banner link.');
      safeUpdates.link = check.sanitized || '/shop';
    }
    if (data.image !== undefined) {
      const check = sanitizeSafeLinkUrl(data.image, { allowExternalHttps: true });
      if (!check.valid) return errorResponse(check.error || 'Invalid banner image URL.');
      safeUpdates.image = check.sanitized || '';
    }
    if (data.mobileImage !== undefined) {
      const check = sanitizeSafeLinkUrl(data.mobileImage, { allowExternalHttps: true });
      if (!check.valid) return errorResponse(check.error || 'Invalid banner mobile image URL.');
      safeUpdates.mobileImage = check.sanitized || '';
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable: Unable to update banner.');
      }
      const updated = MockDb.updateBanner(bannerId, safeUpdates as Partial<IBanner>);
      if (!updated) return errorResponse('Banner not found.');
      revalidatePath('/admin');
      revalidatePath('/');
      return successResponse(updated);
    }

    if (!Types.ObjectId.isValid(bannerId)) {
      return errorResponse('Invalid banner ID.');
    }

    const doc = await Banner.findByIdAndUpdate(bannerId, { $set: safeUpdates }, { new: true }).lean();
    if (!doc) {
      return errorResponse('Banner not found.');
    }

    revalidatePath('/admin');
    revalidatePath('/');
    return successResponse(JSON.parse(JSON.stringify(doc)));
  } catch (error: unknown) {
    return handleActionError(error);
  }
}

export async function deleteBanner(bannerId: string): Promise<ActionResult<{ deleted: boolean }>> {
  try {
    if (!(await verifyBannerAdminAuth())) {
      return errorResponse('Unauthorized: Administrative clearance required to delete banners.');
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      if (process.env.NODE_ENV === 'production' || !canUseMockDatabase()) {
        return errorResponse('Database connection unavailable: Unable to delete banner.');
      }
      const ok = MockDb.deleteBanner(bannerId);
      revalidatePath('/admin');
      revalidatePath('/');
      return successResponse({ deleted: ok });
    }

    if (!Types.ObjectId.isValid(bannerId)) {
      return errorResponse('Invalid banner ID.');
    }

    await Banner.findByIdAndDelete(bannerId);
    revalidatePath('/admin');
    revalidatePath('/');

    return successResponse({ deleted: true });
  } catch (error: unknown) {
    return handleActionError(error);
  }
}
