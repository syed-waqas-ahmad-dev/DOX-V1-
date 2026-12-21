import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { apiErrorResponse } from '@/lib/api-error';
import { connectToDatabase, isDatabaseConnected } from '@/lib/db/connect';
import { extractClientIp, rateLimit } from '@/lib/rate-limit';
import { User } from '@/models/User';
import { UserRole } from '@/types';
import bcrypt from 'bcryptjs';

export const dynamic = 'force-dynamic';

function timingSafeSecretEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export async function POST(req: NextRequest) {
  try {
    const ip = extractClientIp(req.headers);
    const limitResult = await rateLimit(`admin-setup:${ip}`, 5, 15 * 60 * 1000);
    if (!limitResult.success) {
      return NextResponse.json(
        { success: false, error: 'Too many setup attempts. Please try again later.' },
        { status: 429 }
      );
    }

    const requiredAccessKey = process.env.ADMIN_ACCESS_KEY?.trim();
    if (!requiredAccessKey) {
      return NextResponse.json(
        { success: false, error: 'Server configuration error: ADMIN_ACCESS_KEY is not configured.' },
        { status: 500 }
      );
    }

    // Authenticate setup request via header or body key
    const headerKey = req.headers.get('x-admin-access-key')?.trim();
    let body: Record<string, unknown> = {};
    try {
      body = await req.json();
    } catch {
      // Body may be empty if configuring purely via environment variables
    }

    const providedKey = headerKey || (typeof body.setupKey === 'string' ? body.setupKey.trim() : '');

    if (!timingSafeSecretEqual(providedKey, requiredAccessKey)) {
      return NextResponse.json(
        { success: false, error: 'Unauthorized: Invalid setup access key provided.' },
        { status: 401 }
      );
    }

    await connectToDatabase();

    if (!isDatabaseConnected()) {
      return NextResponse.json(
        { success: false, error: 'Database service is currently unavailable.' },
        { status: 503 }
      );
    }

    // Ensure schema indexes (including unique super_admin index) are initialized safely.
    // If initialization fails, halt setup to prevent proceeding without uniqueness guarantees.
    try {
      await User.init();
    } catch (indexError: unknown) {
      return apiErrorResponse(indexError, {
        route: 'POST /api/admin/setup:init',
        publicMessage: 'Database index initialization failed. Setup halted to prevent unconstrained account provisioning.',
        status: 500,
      });
    }

    // Idempotency check: Ensure only one active Super Admin can ever be provisioned
    const existingSuperAdmin = await User.findOne({ role: UserRole.SUPER_ADMIN, isDeleted: { $ne: true } });
    if (existingSuperAdmin) {
      return NextResponse.json(
        {
          success: false,
          error: 'Super Admin is already provisioned. Subsequent setup attempts are rejected for security.',
        },
        { status: 409 }
      );
    }

    // Read credentials from validated environment variables or validated payload
    const emailCandidate = (
      (typeof body.email === 'string' ? body.email : '') ||
      process.env.SUPER_ADMIN_EMAIL ||
      ''
    ).toLowerCase().trim();

    const passwordCandidate = (
      (typeof body.password === 'string' ? body.password : '') ||
      process.env.SUPER_ADMIN_PASSWORD ||
      ''
    ).trim();

    const nameCandidate = (
      (typeof body.name === 'string' ? body.name : '') ||
      process.env.SUPER_ADMIN_NAME ||
      'Primary Super Administrator'
    ).trim();

    if (!emailCandidate || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailCandidate)) {
      return NextResponse.json(
        { success: false, error: 'A valid email address is required for Super Admin provisioning.' },
        { status: 400 }
      );
    }

    if (!passwordCandidate || passwordCandidate.length < 10) {
      return NextResponse.json(
        { success: false, error: 'A strong password with at least 10 characters is required for Super Admin provisioning.' },
        { status: 400 }
      );
    }

    // Never overwrite or hijack an existing user account during initial Super Admin setup
    const existingUser = await User.findOne({ email: emailCandidate }).select('_id').lean();
    if (existingUser) {
      return NextResponse.json(
        {
          success: false,
          error: 'An account with this email already exists. Setup cannot overwrite existing accounts.',
        },
        { status: 409 }
      );
    }

    const salt = await bcrypt.genSalt(12);
    const hashedPassword = await bcrypt.hash(passwordCandidate, salt);

    await User.create({
      name: nameCandidate,
      email: emailCandidate,
      password: hashedPassword,
      role: UserRole.SUPER_ADMIN,
      isActive: true,
      tokenVersion: 0,
      isEmailVerified: true,
      isPhoneVerified: true,
      isDeleted: false,
      referralCode: 'OX-SUPERADMIN',
    });

    return NextResponse.json({
      success: true,
      message: 'Super Administrator successfully provisioned.',
    });
  } catch (error: unknown) {
    // Handle concurrent duplicate key violations at database level (unique index on role: super_admin or email)
    if (
      error &&
      typeof error === 'object' &&
      ('code' in error || 'codeName' in error) &&
      ((error as { code?: number }).code === 11000 || (error as { codeName?: string }).codeName === 'DuplicateKey')
    ) {
      return NextResponse.json(
        {
          success: false,
          error: 'Super Admin is already provisioned or email already exists in system.',
        },
        { status: 409 }
      );
    }
    return apiErrorResponse(error, {
      route: 'POST /api/admin/setup',
      publicMessage: 'Unknown error during Super Admin provisioning.',
    });
  }
}

export async function GET() {
  return NextResponse.json(
    { success: false, error: 'Method Not Allowed. Super Admin provisioning must be performed via POST with authorization.' },
    { status: 405 }
  );
}
