/**
 * @file app/api/auth/reset-password/route.ts
 * @description Single-use password reset completion endpoint.
 * Atomically consumes the expiring VerificationToken, hashes the new password,
 * and increments User.tokenVersion to revoke all prior JWT sessions.
 * Strict TypeScript: ZERO `any`.
 */

import bcrypt from 'bcryptjs';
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
    const limitCheck = await rateLimit(`reset-pwd:ip:${ip}`, 10, 15 * 60 * 1000);
    if (!limitCheck.success) {
      if (limitCheck.unavailable) {
        return NextResponse.json(
          { success: false, error: 'Password reset service is temporarily unavailable.' },
          { status: 503 }
        );
      }
      return NextResponse.json(
        { success: false, error: 'Too many reset attempts. Please wait and try again.' },
        { status: 429 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as {
      token?: unknown;
      password?: unknown;
    };

    const token = typeof body.token === 'string' ? body.token.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!token || token.length < 32) {
      return NextResponse.json(
        { success: false, error: 'Invalid or expired password reset link.' },
        { status: 400 }
      );
    }

    if (password.length < 8 || password.length > 128) {
      return NextResponse.json(
        { success: false, error: 'Password must be between 8 and 128 characters.' },
        { status: 400 }
      );
    }

    await connectToDatabase();
    const dbConnected = isDatabaseConnected();
    if ((!dbConnected && !canUseMockDatabase()) || (isDatabaseConfigured() && !dbConnected)) {
      return NextResponse.json(
        { success: false, error: 'Password reset service is temporarily unavailable.' },
        { status: 503 }
      );
    }

    const consumed = await consumeVerificationToken({
      rawToken: token,
      purpose: 'password_reset',
    });

    if (!consumed.valid || !consumed.userId || !consumed.email) {
      return NextResponse.json(
        { success: false, error: consumed.error || 'Invalid or expired password reset link.' },
        { status: 400 }
      );
    }

    if (dbConnected) {
      const user = await User.findById(consumed.userId).select(
        '+password +email +isActive +isDeleted +tokenVersion'
      );
      if (
        !user ||
        user.isDeleted ||
        user.isActive === false ||
        user.email.toLowerCase().trim() !== consumed.email.toLowerCase().trim()
      ) {
        return NextResponse.json(
          { success: false, error: 'Invalid or expired password reset link.' },
          { status: 400 }
        );
      }

      user.password = password;
      user.tokenVersion = (user.tokenVersion ?? 0) + 1;
      await user.save();

      return NextResponse.json({
        success: true,
        message: 'Your password has been reset successfully. Please sign in.',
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
        { success: false, error: 'Invalid or expired password reset link.' },
        { status: 400 }
      );
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    (mockUser as { password?: string }).password = hashedPassword;
    (mockUser as { tokenVersion?: number }).tokenVersion =
      ((mockUser as { tokenVersion?: number }).tokenVersion ?? 0) + 1;

    return NextResponse.json({
      success: true,
      message: 'Your password has been reset successfully. Please sign in.',
    });
  } catch {
    return NextResponse.json(
      { success: false, error: 'Unable to reset password right now.' },
      { status: 500 }
    );
  }
}
