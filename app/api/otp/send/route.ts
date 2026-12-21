/**
 * @file app/api/otp/send/route.ts
 * @description Generates and dispatches a 6-digit SMS verification code
 * for COD and phone validation across Pakistani telecom networks (+923XXXXXXXXX).
 * Enforces IP & phone rate limiting, resend cooldown, CSPRNG generation,
 * fail-closed SMS delivery, and MongoDB-backed hashed OTP persistence.
 * Strict TypeScript: ZERO `any`.
 */

import { NextResponse, type NextRequest } from 'next/server';
import { canUseMockDatabase } from '@/lib/db/connect';
import {
  checkOtpCooldownPersistent,
  generateSecureOtpCode,
  setOtpPersistent,
} from '@/lib/otp-store';
import { extractClientIp, rateLimit } from '@/lib/rate-limit';

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as { phone?: unknown };
    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';

    if (!phone || !/^\+923\d{9}$/.test(phone)) {
      return NextResponse.json(
        { error: 'Valid Pakistani mobile number (+923XXXXXXXXX) is required.' },
        { status: 400 }
      );
    }

    const ip = extractClientIp(req.headers);
    const [ipLimit, phoneLimit] = await Promise.all([
      rateLimit(`otp-send:ip:${ip}`, 10, 15 * 60 * 1000),
      rateLimit(`otp-send:phone:${phone}`, 5, 15 * 60 * 1000),
    ]);

    if (!ipLimit.success || !phoneLimit.success) {
      if (ipLimit.unavailable || phoneLimit.unavailable) {
        return NextResponse.json(
          { error: 'Verification service temporarily unavailable. Please try again shortly.' },
          { status: 503 }
        );
      }
      return NextResponse.json(
        { error: 'Too many verification code requests. Please try again later.' },
        { status: 429 }
      );
    }

    const cooldown = await checkOtpCooldownPersistent(phone);
    if (!cooldown.allowed) {
      return NextResponse.json(
        { error: cooldown.error || 'Please wait before requesting another verification code.' },
        { status: cooldown.retryAfterSeconds ? 429 : 503 }
      );
    }

    // Resend supports transactional email only (not mobile SMS).
    // Fail closed outside approved offline mock test environments until an authorized SMS channel exists.
    if (!canUseMockDatabase()) {
      return NextResponse.json(
        {
          error:
            'Mobile SMS verification is currently unavailable because no SMS delivery provider is configured. Orders above PKR 10,000 require mobile verification before dispatch.',
        },
        { status: 503 }
      );
    }

    const code = generateSecureOtpCode();
    const stored = await setOtpPersistent(phone, code);
    if (!stored.success) {
      return NextResponse.json(
        { error: stored.error || 'Unable to initialize verification session.' },
        { status: 503 }
      );
    }

    return NextResponse.json({
      success: true,
      message: `Verification code prepared for ${phone}. Valid for 10 minutes.`,
    });
  } catch (error: unknown) {
    console.error('[OTP Send API] Unexpected error:', error);
    return NextResponse.json(
      { error: 'Failed to process verification request. Please try again.' },
      { status: 500 }
    );
  }
}
