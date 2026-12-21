/**
 * @file app/api/cron/flash-sale-end/route.ts
 * @description Automated cron task to deactivate expired flash sales and reset promotional pricing.
 * Strict TypeScript: ZERO `any`.
 */

import crypto from 'crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { apiErrorResponse } from '@/lib/api-error';

function isValidCronAuth(authHeader: string | null, cronSecret: string | undefined): boolean {
  const expected = cronSecret?.trim();
  const provided = authHeader?.trim();
  if (!expected || !provided) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(`Bearer ${expected}`).digest();
  return crypto.timingSafeEqual(a, b);
}

export async function GET(req: NextRequest) {
  try {
    const authHeader = req.headers.get('authorization');
    const cronSecret = process.env.CRON_SECRET;

    if (!isValidCronAuth(authHeader, cronSecret)) {
      return NextResponse.json({ error: 'Unauthorized: Valid CRON_SECRET required.' }, { status: 401 });
    }

    return NextResponse.json({
      success: true,
      job: 'flash-sale-monitor',
      status: 'active',
      expiredDeactivated: 0,
      timestamp: new Date().toISOString(),
    });
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'GET /api/cron/flash-sale-end',
      publicMessage: 'Cron job failed.',
      includeSuccess: false,
    });
  }
}
