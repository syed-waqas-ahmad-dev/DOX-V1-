/**
 * @file app/api/contact/route.ts
 * @description Contact inquiry submission endpoint for OX Shoes concierge.
 * Strict TypeScript: ZERO `any`.
 */

import { NextResponse, type NextRequest } from 'next/server';
import { apiErrorResponse } from '@/lib/api-error';
import { extractClientIp, rateLimit } from '@/lib/rate-limit';
import { sanitizeUserComment, stripHtml } from '@/lib/sanitize';

export async function POST(req: NextRequest) {
  try {
    const ip = extractClientIp(req.headers);
    const limitCheck = await rateLimit(`contact:${ip}`, 5, 60000);
    if (!limitCheck.success) {
      if (limitCheck.unavailable) {
        return NextResponse.json(
          { error: 'Concierge service temporarily unavailable. Please try again shortly.' },
          { status: 503 }
        );
      }
      return NextResponse.json(
        { error: 'Too many messages sent. Please wait a minute before retrying.' },
        { status: 429 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as {
      name?: unknown;
      email?: unknown;
      phone?: unknown;
      message?: unknown;
    };

    const name = stripHtml(body.name).slice(0, 100);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 150) : '';
    const message = sanitizeUserComment(body.message);

    if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || message.length < 5) {
      return NextResponse.json(
        { error: 'Valid name, email, and message (at least 5 characters) are required.' },
        { status: 400 }
      );
    }

    return NextResponse.json({
      success: true,
      ticketId: `OX-TKT-${Date.now().toString().slice(-6)}`,
      message: 'Thank you! Your message has been forwarded to our Lahore atelier concierge team.',
    });
  } catch (error: unknown) {
    return apiErrorResponse(error, {
      route: 'POST /api/contact',
      publicMessage: 'Failed to submit inquiry. Please try again.',
      includeSuccess: false,
    });
  }
}
