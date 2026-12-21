/**
 * @file app/api/auth/verify-email/route.ts
 * @description Single-use email verification endpoint consuming VerificationToken
 * and marking User.isEmailVerified = true.
 * Strict TypeScript: ZERO `any`.
 */

import { NextResponse, type NextRequest } from 'next/server';
import {
  canUseMockDatabase,
  connectToDatabase,
  isDatabaseConfigured,
  isDatabaseConnected,
} from '@/lib/db/connect';
import { extractClientIp, rateLimit } from '@/lib/rate-limit';
import { consumeVerificationToken } from '@/lib/verification-tokens';
import { MockDb } from '@/lib/db/mock-store';
import { User } from '@/models/User';

export async function POST(req: NextRequest) {
  try {
    const ip = extractClientIp(req.headers);
    const limitCheck = await rateLimit(`verify-email-confirm:ip:${ip}`, 15, 15 * 60 * 1000);
    if (!limitCheck.success) {
      if (limitCheck.unavailable) {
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

    const body = (await req.json().catch(() => ({}))) as { token?: unknown };
    const token = typeof body.token === 'string' ? body.token.trim() : '';

    if (!token || token.length < 32) {
      return NextResponse.json(
        { success: false, error: 'Invalid or expired verification link.' },
        { status: 400 }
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

    const consumed = await consumeVerificationToken({
      rawToken: token,
      purpose: 'email_verification',
    });

    if (!consumed.valid || !consumed.userId || !consumed.email) {
      return NextResponse.json(
        { success: false, error: consumed.error || 'Invalid or expired verification link.' },
        { status: 400 }
      );
    }

    if (dbConnected) {
      const updated = await User.findOneAndUpdate(
        {
          _id: consumed.userId,
          email: consumed.email.toLowerCase().trim(),
          isDeleted: { $ne: true },
          isActive: { $ne: false },
        },
        { $set: { isEmailVerified: true } },
        { new: true }
      ).lean();

      if (!updated) {
        return NextResponse.json(
          { success: false, error: 'Invalid or expired verification link.' },
          { status: 400 }
        );
      }

      return NextResponse.json({
        success: true,
        verified: true,
        message: 'Email address verified successfully.',
      });
    }

    const mockUser = MockDb.getUserById(consumed.userId);
    if (
      !mockUser ||
      !mockUser.email ||
      mockUser.isDeleted ||
      mockUser.isActive === false ||
      mockUser.email.toLowerCase().trim() !== consumed.email.toLowerCase().trim()
    ) {
      return NextResponse.json(
        { success: false, error: 'Invalid or expired verification link.' },
        { status: 400 }
      );
    }

    (mockUser as { isEmailVerified?: boolean }).isEmailVerified = true;

    return NextResponse.json({
      success: true,
      verified: true,
      message: 'Email address verified successfully.',
    });
  } catch {
    return NextResponse.json(
      { success: false, error: 'Unable to verify email address right now.' },
      { status: 500 }
    );
  }
}
