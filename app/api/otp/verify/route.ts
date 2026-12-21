/**
 * @file app/api/otp/verify/route.ts
 * @description Verifies customer OTP code before dispatching COD orders.
 * Strict TypeScript: ZERO `any`.
 */

import { NextResponse, type NextRequest } from 'next/server';
import { verifyOtpPersistent } from '@/lib/otp-store';
import { signCodOtpToken } from '@/lib/guest-order-token';
import { extractClientIp, rateLimit } from '@/lib/rate-limit';

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as { phone?: unknown; otp?: unknown };
    const phone = typeof body.phone === 'string' ? body.phone.trim() : '';
    const otp = typeof body.otp === 'string' ? body.otp.trim() : '';

    if (!phone || !otp) {
      return NextResponse.json(
        { error: 'Phone number and 6-digit OTP code are required.' },
        { status: 400 }
      );
    }

    const ip = extractClientIp(req.headers);
    const [ipLimit, phoneLimit] = await Promise.all([
      rateLimit(`otp-verify:ip:${ip}`, 20, 15 * 60 * 1000),
      rateLimit(`otp-verify:phone:${phone}`, 10, 15 * 60 * 1000),
    ]);

    if (!ipLimit.success || !phoneLimit.success) {
      if (ipLimit.unavailable || phoneLimit.unavailable) {
        return NextResponse.json(
          { error: 'Verification service temporarily unavailable. Please try again shortly.' },
          { status: 503 }
        );
      }
      return NextResponse.json(
        { error: 'Too many verification attempts. Please wait and try again.' },
        { status: 429 }
      );
    }

    const verification = await verifyOtpPersistent(phone, otp);

    if (!verification.success) {
      return NextResponse.json(
        { error: verification.error || 'Invalid or expired OTP code.' },
        { status: 400 }
      );
    }

    const codOtpToken = signCodOtpToken(phone);

    return NextResponse.json({
      success: true,
      verified: true,
      codOtpToken,
      message: 'Phone number verified successfully.',
    });
  } catch (error: unknown) {
    console.error('[OTP Verify API] Unexpected error:', error);
    return NextResponse.json(
      { error: 'Verification failed. Please try again.' },
      { status: 500 }
    );
  }
}
