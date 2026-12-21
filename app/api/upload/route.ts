import { NextRequest, NextResponse } from 'next/server';
import { cloudinary, isCloudinaryConfigured } from '@/lib/cloudinary';
import { verifyDepartmentAuth } from '@/lib/auth-guard';
import { apiErrorResponse } from '@/lib/api-error';
import { isReadableFileEntry, validateUploadedImageBuffer } from '@/lib/image-validation';
import { Department } from '@/types';

/**
 * @file app/api/upload/route.ts
 * @description Secure server-side image upload handler using Cloudinary Signed Uploads.
 * Enforces strict authorization, folder sanitization, and binary magic-byte file integrity checks.
 * Strict TypeScript: ZERO `any`.
 */

export const runtime = 'nodejs';

const MAX_UPLOAD_SIZE_BYTES = 10 * 1024 * 1024; // 10MB

function sanitizeCloudinaryFolder(rawFolder: unknown): string {
  if (typeof rawFolder !== 'string') return 'ox_products';
  const cleaned = rawFolder
    .replace(/\.\./g, '')
    .replace(/[^a-zA-Z0-9_\-\/]/g, '')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .slice(0, 100);
  return cleaned || 'ox_products';
}

export async function POST(req: NextRequest) {
  try {
    // 1. Authorization Check
    // Managers in INVENTORY department with 'products:write' or SUPER_ADMIN/ADMIN are allowed.
    const auth = await verifyDepartmentAuth({
      requiredDepartment: Department.INVENTORY,
      requiredPermission: 'products:write',
    });

    if (!auth.authorized) {
      return NextResponse.json(
        { error: auth.error || 'Unauthorized: Product write clearance required.' },
        { status: auth.userId ? 403 : 401 }
      );
    }

    // 2. Validate Server Configuration
    if (!isCloudinaryConfigured()) {
      console.error('[CLOUDINARY CONFIG ERROR] Server environment variables are incomplete.');
      return NextResponse.json(
        {
          error:
            'Cloudinary server configuration incomplete. Please verify CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET on hosting environment.',
        },
        { status: 500 }
      );
    }

    // 3. Parse FormData
    const formData = await req.formData();
    const rawFile = formData.get('file');
    const folder = sanitizeCloudinaryFolder(formData.get('folder'));

    if (!isReadableFileEntry(rawFile)) {
      return NextResponse.json({ error: 'No valid image file provided.' }, { status: 400 });
    }

    if (rawFile.size > MAX_UPLOAD_SIZE_BYTES) {
      return NextResponse.json(
        { error: 'File size exceeds 10MB limit.' },
        { status: 413 }
      );
    }

    // 4. Convert File to Buffer and validate magic bytes (blocks SVG/HTML/JS polyglots)
    const arrayBuffer = await rawFile.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const validation = validateUploadedImageBuffer(
      { name: rawFile.name, type: rawFile.type, size: buffer.length },
      buffer,
      MAX_UPLOAD_SIZE_BYTES
    );

    if (!validation.valid) {
      return NextResponse.json(
        { error: validation.error || 'Invalid image file. Only JPG, PNG, WebP, and AVIF images are allowed.' },
        { status: 400 }
      );
    }

    // 5. Secure Signed Upload via SDK (strictly resource_type: 'image')
    return new Promise<NextResponse>((resolve) => {
      const uploadStream = cloudinary.uploader.upload_stream(
        {
          folder,
          resource_type: 'image',
        },
        (error, result) => {
          if (error) {
            const errObj = (error || {}) as Record<string, unknown>;
            const httpCode = typeof errObj.http_code === 'number' ? errObj.http_code : undefined;
            const rawMessage = error?.message || 'Empty response received from Cloudinary API';
            const errorName = error?.name || 'CloudinaryError';

            const headers = (errObj.headers || {}) as Record<string, unknown>;
            const xCldError =
              (typeof errObj.x_cld_error === 'string' ? errObj.x_cld_error : undefined) ||
              (typeof headers['x-cld-error'] === 'string' ? headers['x-cld-error'] : undefined);

            console.error('[CLOUDINARY UPLOAD ERROR]', {
              message: rawMessage,
              http_code: httpCode,
              name: errorName,
              x_cld_error: xCldError,
              folder,
            });

            return resolve(
              apiErrorResponse(error, {
                route: 'POST /api/upload:cloudinary',
                publicMessage: 'Image upload failed. Please try again.',
                status: httpCode || 500,
                includeSuccess: false,
              })
            );
          }

          resolve(
            NextResponse.json({
              success: true,
              secure_url: result?.secure_url,
              public_id: result?.public_id,
            })
          );
        }
      );

      uploadStream.end(buffer);
    });
  } catch (error: unknown) {
    console.error('[UPLOAD ROUTE ERROR]', error);
    return NextResponse.json(
      { error: 'Internal server error during image upload.' },
      { status: 500 }
    );
  }
}
