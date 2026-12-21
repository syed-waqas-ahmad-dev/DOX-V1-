/**
 * @file app/api/auth/forgot-password/route.ts
 * @description Password recovery initiation endpoint using Resend exclusively.
 * Enforces IP/email rate limiting, fail-closed Resend config checks, anti-enumeration
 * responses, 60s resend cooldowns, hashed single-use 15-min tokens, and honest failure reporting.
 * Strict TypeScript: ZERO `any`.
 */

import { NextResponse, type NextRequest } from 'next/server';
import {
  canUseMockDatabase,
  connectToDatabase,
  isDatabaseConfigured,
  isDatabaseConnected,
} from '@/lib/db/connect';
import { isResendConfigured, sendPasswordResetEmail } from '@/lib/email';
import { extractClientIp, rateLimit } from '@/lib/rate-limit';
import {
  checkVerificationCooldown,
  createVerificationToken,
  getCanonicalAppUrl,
  revokeVerificationTokenByHash,
} from '@/lib/verification-tokens';
import { MockDb } from '@/lib/db/mock-store';
import { User } from '@/models/User';

const GENERIC_ACCEPTED_MESSAGE =
  'If an account exists for that email address, password recovery instructions have been submitted for delivery. Please check your inbox shortly.';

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
      rateLimit(`forgot-pwd:ip:${ip}`, 10, 15 * 60 * 1000),
      rateLimit(`forgot-pwd:email:${email}`, 5, 15 * 60 * 1000),
    ]);

    if (!ipLimit.success || !emailLimit.success) {
      if (ipLimit.unavailable || emailLimit.unavailable) {
        return NextResponse.json(
          { success: false, error: 'Password recovery service is temporarily unavailable.' },
          { status: 503 }
        );
      }
      return NextResponse.json(
        { success: false, error: 'Too many password recovery requests. Please try again later.' },
        { status: 429 }
      );
    }

    // Fail closed if Resend credentials / verified sender are not configured
    if (!isResendConfigured()) {
      return NextResponse.json(
        {
          success: false,
          error: 'Password recovery email delivery is not configured right now. Please contact support.',
        },
        { status: 503 }
      );
    }

    await connectToDatabase();
    const dbConnected = isDatabaseConnected();
    if (!dbConnected && !canUseMockDatabase()) {
      return NextResponse.json(
        { success: false, error: 'Password recovery service is temporarily unavailable.' },
        { status: 503 }
      );
    }

    if (isDatabaseConfigured() && !dbConnected) {
      return NextResponse.json(
        { success: false, error: 'Password recovery service is temporarily unavailable.' },
        { status: 503 }
      );
    }

    let userRecord: { id: string; name?: string; email: string } | null = null;

    if (dbConnected) {
      const dbUser = await User.findOne({ email })
        .select('_id name email isActive isDeleted')
        .lean();
      if (dbUser && !dbUser.isDeleted && dbUser.isActive !== false) {
        userRecord = {
          id: dbUser._id.toString(),
          name: dbUser.name,
          email: dbUser.email,
        };
      }
    } else if (canUseMockDatabase()) {
      const mockUser = MockDb.getAllUsers().find(
        (u) => u.email?.toLowerCase() === email && !u.isDeleted && u.isActive !== false
      );
      if (mockUser && mockUser.email) {
        userRecord = {
          id: mockUser._id.toString(),
          name: mockUser.name,
          email: mockUser.email,
        };
      }
    }

    // Prevent account enumeration: identical 200 response for missing/inactive accounts
    if (!userRecord) {
      return NextResponse.json({
        success: true,
        message: GENERIC_ACCEPTED_MESSAGE,
      });
    }

    const cooldown = await checkVerificationCooldown(email, 'password_reset');
    if (!cooldown.allowed) {
      if (!cooldown.retryAfterSeconds) {
        return NextResponse.json(
          { success: false, error: cooldown.error || 'Verification service unavailable.' },
          { status: 503 }
        );
      }
      // Return generic success on active cooldown to avoid disclosing account existence
      return NextResponse.json({
        success: true,
        message: GENERIC_ACCEPTED_MESSAGE,
      });
    }

    const issued = await createVerificationToken({
      userId: userRecord.id,
      email: userRecord.email,
      purpose: 'password_reset',
    });

    if (!issued.success || !issued.rawToken || !issued.tokenHash) {
      return NextResponse.json(
        { success: false, error: issued.error || 'Unable to initialize password recovery.' },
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

    const resetUrl = `${appUrl}/reset-password?token=${encodeURIComponent(issued.rawToken)}`;
    const delivery = await sendPasswordResetEmail({
      to: userRecord.email,
      name: userRecord.name,
      resetUrl,
      expiresMinutes: 15,
    });

    if (!delivery.accepted) {
      await revokeVerificationTokenByHash(issued.tokenHash);
      return NextResponse.json(
        {
          success: false,
          error: delivery.error || 'Unable to submit password recovery email right now.',
        },
        { status: delivery.configured ? 502 : 503 }
      );
    }

    return NextResponse.json({
      success: true,
      message: GENERIC_ACCEPTED_MESSAGE,
    });
  } catch {
    return NextResponse.json(
      { success: false, error: 'Unable to process password recovery request.' },
      { status: 500 }
    );
  }
}
