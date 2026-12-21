/**
 * @file app/api/newsletter/route.ts
 * @description Captures customer emails for new drops, Eid deals, and discount vouchers.
 * Strict TypeScript: ZERO `any`.
 */

import { NextResponse, type NextRequest } from 'next/server';
import { apiErrorResponse } from '@/lib/api-error';
import { connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { extractClientIp, rateLimit } from '@/lib/rate-limit';
import { Newsletter } from '@/models/Newsletter';

export async function POST(req: NextRequest) {
  try {
    const ip = extractClientIp(req.headers);
    const limitCheck = await rateLimit(`newsletter:${ip}`, 5, 60_000);
    if (!limitCheck.success) {
      if (limitCheck.unavailable) {
        return NextResponse.json(
          { error: 'Subscription service temporarily unavailable.' },
          { status: 503 }
        );
      }
      return NextResponse.json(
        { error: 'Too many subscription attempts. Please wait a minute and try again.' },
        { status: 429 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as { email?: unknown };
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 150) : '';

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json(
        { error: 'Please enter a valid email address.' },
        { status: 400 }
      );
    }

    await connectToDatabase();
    if (!isDatabaseConnected()) {
      return NextResponse.json(
        { error: 'Subscription service temporarily unavailable.' },
        { status: 503 }
      );
    }

    const existing = await Newsletter.findOne({ email }).select('_id').lean();
    if (!existing) {
      await Newsletter.create({ email, isActive: true, source: 'storefront_footer' });
    }

    return NextResponse.json({
      success: true,
      message: 'Thank you! You have subscribed to OX Shoes exclusive drops & Eid vouchers.',
    });
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'POST /api/newsletter',
      publicMessage: 'Subscription failed. Please try again.',
      includeSuccess: false,
    });
  }
}
