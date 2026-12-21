import 'server-only';

/**
 * @file lib/verification-tokens.ts
 * @description Cryptographically secure, single-use, expiring verification token manager
 * for password recovery and account email verification via Resend.
 * Stores HMAC-SHA256 token digests in MongoDB (`VerificationToken`) with atomic single-use
 * consumption, resend cooldowns, and offline mock support strictly for local/test runs.
 * Strict TypeScript: ZERO `any`.
 */

import crypto from 'crypto';
import { Types } from 'mongoose';
import {
  canUseMockDatabase,
  connectToDatabase,
  isDatabaseConfigured,
  isDatabaseConnected,
} from '@/lib/db/connect';
import {
  VerificationToken,
  type VerificationTokenPurpose,
} from '@/models/VerificationToken';

export const PASSWORD_RESET_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const EMAIL_VERIFICATION_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const VERIFICATION_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds

interface MockTokenRecord {
  userId: string;
  email: string;
  purpose: VerificationTokenPurpose;
  tokenHash: string;
  expiresAt: number;
  lastSentAt: number;
  usedAt: number | null;
}

declare global {
  var __oxVerificationTokenStore: Map<string, MockTokenRecord> | undefined;
}

const mockTokenStore = global.__oxVerificationTokenStore ?? new Map<string, MockTokenRecord>();
if (!global.__oxVerificationTokenStore) {
  global.__oxVerificationTokenStore = mockTokenStore;
}

function getVerificationHmacSecret(): string {
  const secret = process.env.NEXTAUTH_SECRET?.trim();
  if (secret) return secret;
  if (canUseMockDatabase()) {
    return 'ox_shoes_offline_verification_token_secret_32bytes';
  }
  throw new Error('Server configuration error: NEXTAUTH_SECRET is required for verification tokens.');
}

export function getCanonicalAppUrl(): string {
  const candidates = [
    process.env.NEXT_PUBLIC_APP_URL,
    process.env.APP_URL,
    process.env.NEXTAUTH_URL,
  ];
  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    try {
      const parsed = new URL(raw.trim());
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
      }
    } catch {
      // Try next candidate
    }
  }
  if (canUseMockDatabase()) {
    return 'http://localhost:3000';
  }
  throw new Error('Server configuration error: NEXT_PUBLIC_APP_URL must be configured.');
}

export function hashVerificationToken(rawToken: string, purpose: VerificationTokenPurpose): string {
  const secret = getVerificationHmacSecret();
  return crypto
    .createHmac('sha256', secret)
    .update(`${purpose}:${rawToken.trim()}`)
    .digest('hex');
}

export function generateVerificationTokenSecret(): string {
  return crypto.randomBytes(32).toString('hex');
}

export function clearVerificationTokenStore(): void {
  mockTokenStore.clear();
}

export async function checkVerificationCooldown(
  email: string,
  purpose: VerificationTokenPurpose
): Promise<{ allowed: boolean; retryAfterSeconds?: number; error?: string }> {
  const cleanEmail = email.trim().toLowerCase();
  const now = Date.now();

  if (isDatabaseConfigured()) {
    await connectToDatabase();
    if (!isDatabaseConnected()) {
      return { allowed: false, error: 'Verification service temporarily unavailable.' };
    }

    const latest = await VerificationToken.findOne({
      email: cleanEmail,
      purpose,
      usedAt: null,
      expiresAt: { $gt: new Date(now) },
    })
      .sort({ lastSentAt: -1 })
      .lean();

    if (latest?.lastSentAt) {
      const elapsed = now - new Date(latest.lastSentAt).getTime();
      if (elapsed < VERIFICATION_RESEND_COOLDOWN_MS) {
        const retryAfterSeconds = Math.ceil((VERIFICATION_RESEND_COOLDOWN_MS - elapsed) / 1000);
        return {
          allowed: false,
          retryAfterSeconds,
          error: `Please wait ${retryAfterSeconds} seconds before requesting another email.`,
        };
      }
    }
    return { allowed: true };
  }

  if (!canUseMockDatabase()) {
    return { allowed: false, error: 'Database is not configured.' };
  }

  for (const rec of mockTokenStore.values()) {
    if (
      rec.email === cleanEmail &&
      rec.purpose === purpose &&
      rec.usedAt === null &&
      rec.expiresAt > now
    ) {
      const elapsed = now - rec.lastSentAt;
      if (elapsed < VERIFICATION_RESEND_COOLDOWN_MS) {
        const retryAfterSeconds = Math.ceil((VERIFICATION_RESEND_COOLDOWN_MS - elapsed) / 1000);
        return {
          allowed: false,
          retryAfterSeconds,
          error: `Please wait ${retryAfterSeconds} seconds before requesting another email.`,
        };
      }
    }
  }
  return { allowed: true };
}

export async function createVerificationToken(params: {
  userId: string;
  email: string;
  purpose: VerificationTokenPurpose;
  ttlMs?: number;
}): Promise<{
  success: boolean;
  rawToken?: string;
  tokenHash?: string;
  expiresAt?: Date;
  error?: string;
}> {
  const cleanEmail = params.email.trim().toLowerCase();
  const ttlMs =
    params.ttlMs ??
    (params.purpose === 'password_reset' ? PASSWORD_RESET_TTL_MS : EMAIL_VERIFICATION_TTL_MS);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMs);
  const rawToken = generateVerificationTokenSecret();
  const tokenHash = hashVerificationToken(rawToken, params.purpose);

  if (isDatabaseConfigured()) {
    await connectToDatabase();
    if (!isDatabaseConnected()) {
      return { success: false, error: 'Database connection unavailable.' };
    }

    if (!Types.ObjectId.isValid(params.userId)) {
      return { success: false, error: 'Invalid user identifier.' };
    }

    const userObjectId = new Types.ObjectId(params.userId);

    // Invalidate any prior unused tokens for same user + purpose
    await VerificationToken.updateMany(
      { userId: userObjectId, purpose: params.purpose, usedAt: null },
      { $set: { usedAt: now } }
    );

    await VerificationToken.create({
      userId: userObjectId,
      email: cleanEmail,
      purpose: params.purpose,
      tokenHash,
      expiresAt,
      lastSentAt: now,
      usedAt: null,
    });

    return { success: true, rawToken, tokenHash, expiresAt };
  }

  if (!canUseMockDatabase()) {
    return { success: false, error: 'Database is not configured.' };
  }

  for (const [k, rec] of mockTokenStore.entries()) {
    if (rec.userId === params.userId && rec.purpose === params.purpose && rec.usedAt === null) {
      mockTokenStore.set(k, { ...rec, usedAt: now.getTime() });
    }
  }

  mockTokenStore.set(tokenHash, {
    userId: params.userId,
    email: cleanEmail,
    purpose: params.purpose,
    tokenHash,
    expiresAt: expiresAt.getTime(),
    lastSentAt: now.getTime(),
    usedAt: null,
  });

  return { success: true, rawToken, tokenHash, expiresAt };
}

export async function revokeVerificationTokenByHash(tokenHash: string): Promise<void> {
  if (!tokenHash) return;
  mockTokenStore.delete(tokenHash);
  if (isDatabaseConfigured()) {
    try {
      await connectToDatabase();
      if (isDatabaseConnected()) {
        await VerificationToken.deleteOne({ tokenHash });
      }
    } catch {
      // Best-effort cleanup if email dispatch failed
    }
  }
}

export async function consumeVerificationToken(params: {
  rawToken: string;
  purpose: VerificationTokenPurpose;
}): Promise<{
  valid: boolean;
  userId?: string;
  email?: string;
  error?: string;
}> {
  const cleanToken = typeof params.rawToken === 'string' ? params.rawToken.trim() : '';
  if (!cleanToken || cleanToken.length < 32 || !/^[a-fA-F0-9]+$/.test(cleanToken)) {
    return { valid: false, error: 'Invalid or expired verification link.' };
  }

  const tokenHash = hashVerificationToken(cleanToken, params.purpose);
  const now = new Date();

  if (isDatabaseConfigured()) {
    await connectToDatabase();
    if (!isDatabaseConnected()) {
      return { valid: false, error: 'Verification service temporarily unavailable.' };
    }

    const consumed = await VerificationToken.findOneAndUpdate(
      {
        tokenHash,
        purpose: params.purpose,
        usedAt: null,
        expiresAt: { $gt: now },
      },
      {
        $set: { usedAt: now },
      },
      { new: true }
    ).lean();

    if (!consumed) {
      return { valid: false, error: 'Invalid or expired verification link.' };
    }

    return {
      valid: true,
      userId: consumed.userId.toString(),
      email: consumed.email,
    };
  }

  if (!canUseMockDatabase()) {
    return { valid: false, error: 'Verification service is not configured.' };
  }

  const record = mockTokenStore.get(tokenHash);
  if (!record || record.purpose !== params.purpose || record.usedAt !== null) {
    return { valid: false, error: 'Invalid or expired verification link.' };
  }

  if (Date.now() > record.expiresAt) {
    mockTokenStore.delete(tokenHash);
    return { valid: false, error: 'Invalid or expired verification link.' };
  }

  mockTokenStore.set(tokenHash, { ...record, usedAt: Date.now() });
  return {
    valid: true,
    userId: record.userId,
    email: record.email,
  };
}
