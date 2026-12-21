/**
 * @file app/api/auth/resend-verification/route.ts
 * @description Dispatches account email verification links exclusively through Resend.
 * Enforces IP/email rate limiting, resend cooldown, anti-enumeration responses,
 * and fail-closed delivery error handling.
 * Strict TypeScript: ZERO `any`.
 */

import { NextResponse, type NextRequest } from 'next/server';
import {
  canUseMockDatabase,
  connectToDatabase,
  isDatabaseConfigured,
  isDatabaseConnected,
} from '@/lib/db/connect';
import { isResendConfigured, sendEmailVerificationEmail } from '@/lib/email';
import { extractClientIp, rateLimit } from '@/lib/rate-limit';
import {
  checkVerificationCooldown,
  createVerificationToken,
  getCanonicalAppUrl,
  revokeVerificationTokenByHash,
} from '@/lib/verification-tokens';
import { MockDb } from '@/lib/db/mock-store';
import { User } from '@/models/User';

const GENERIC_VERIFICATION_MESSAGE =
  'If an unverified account exists for that email address, a verification email has been submitted for delivery.';

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as { email?: unknown };
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase().slice(0, 150) : '';

    if (!email || !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)) {
      return NextResponse.json(
        { success: false, error: 'Please enter a valid email address.' },
        { status: 400 }
      );
    }

    const ip = extractClientIp(req.headers);
    const [ipLimit, emailLimit] = await Promise.all([
      rateLimit(`verify-email-send:ip:${ip}`, 10, 15 * 60 * 1000),
      rateLimit(`verify-email-send:email:${email}`, 5, 15 * 60 * 1000),
    ]);

    if (!ipLimit.success || !emailLimit.success) {
      if (ipLimit.unavailable || emailLimit.unavailable) {
        return NextResponse.json(
          { success: false, error: 'Email verification service is temporarily unavailable.' },
          { status: 503 }
        );
      }
      return NextResponse.json(
        { success: false, error: 'Too many verification requests. Please try again later.' },
        { status: 429 }
      );
    }

    if (!isResendConfigured()) {
      return NextResponse.json(
        {
          success: false,
          error: 'Email verification delivery is not configured right now.',
        },
        { status: 503 }
      );
    }

    await connectToDatabase();
    const dbConnected = isDatabaseConnected();
    if ((!dbConnected && !canUseMockDatabase()) || (isDatabaseConfigured() && !dbConnected)) {
      return NextResponse.json(
        { success: false, error: 'Email verification service is temporarily unavailable.' },
        { status: 503 }
      );
    }

    let targetUser: { id: string; name?: string; email: string } | null = null;

    if (dbConnected) {
      const dbUser = await User.findOne({ email })
        .select('_id name email isEmailVerified isActive isDeleted')
        .lean();
      if (dbUser && !dbUser.isDeleted && dbUser.isActive !== false && !dbUser.isEmailVerified) {
        targetUser = {
          id: dbUser._id.toString(),
          name: dbUser.name,
          email: dbUser.email,
        };
      }
    } else if (canUseMockDatabase()) {
      const mockUser = MockDb.getAllUsers().find(
        (u) =>
          u.email?.toLowerCase() === email &&
          !u.isDeleted &&
          u.isActive !== false &&
          !u.isEmailVerified
      );
      if (mockUser && mockUser.email) {
        targetUser = {
          id: mockUser._id.toString(),
          name: mockUser.name,
          email: mockUser.email,
        };
      }
    }

    if (!targetUser) {
      return NextResponse.json({
        success: true,
        message: GENERIC_VERIFICATION_MESSAGE,
      });
    }

    const cooldown = await checkVerificationCooldown(email, 'email_verification');
    if (!cooldown.allowed) {
      if (!cooldown.retryAfterSeconds) {
        return NextResponse.json(
          { success: false, error: cooldown.error || 'Verification service unavailable.' },
          { status: 503 }
        );
      }
      return NextResponse.json({
        success: true,
        message: GENERIC_VERIFICATION_MESSAGE,
      });
    }

    const issued = await createVerificationToken({
      userId: targetUser.id,
      email: targetUser.email,
      purpose: 'email_verification',
    });

    if (!issued.success || !issued.rawToken || !issued.tokenHash) {
      return NextResponse.json(
        { success: false, error: issued.error || 'Unable to create verification token.' },
        { status: 503 }
      );
    }

    let appUrl: string;
    try {
      appUrl = getCanonicalAppUrl();
    } catch {
      await revokeVerificationTokenByHash(issued.tokenHash);
      return NextResponse.json(
        { success: false, error: 'Application URL configuration is missing on server.' },
        { status: 503 }
      );
    }

    const verifyUrl = `${appUrl}/verify-email?token=${encodeURIComponent(issued.rawToken)}`;
    const delivery = await sendEmailVerificationEmail({
      to: targetUser.email,
      name: targetUser.name,
      verifyUrl,
      expiresMinutes: 30,
    });

    if (!delivery.accepted) {
      await revokeVerificationTokenByHash(issued.tokenHash);
      return NextResponse.json(
        {
          success: false,
          error: delivery.error || 'Unable to submit verification email right now.',
        },
        { status: delivery.configured ? 502 : 503 }
      );
    }

    return NextResponse.json({
      success: true,
      message: GENERIC_VERIFICATION_MESSAGE,
    });
  } catch {
    return NextResponse.json(
      { success: false, error: 'Unable to send verification email.' },
      { status: 500 }
    );
  }
}
