/**
 * @file lib/otp-store.ts
 * @description Centralized OTP verification store with MongoDB persistence, HMAC-SHA256 hashing,
 * CSPRNG generation, constant-time verification, 10-minute TTL expiration, resend cooldown,
 * and max attempt lockout. Uses in-memory store ONLY in unconfigured offline mock environments.
 * Strict TypeScript: ZERO `any`.
 */

import crypto from 'crypto';
import {
  canUseMockDatabase,
  connectToDatabase,
  isDatabaseConfigured,
  isDatabaseConnected,
} from '@/lib/db/connect';
import { OtpVerification } from '@/models/OtpVerification';

interface OtpRecord {
  otpHash: string;
  expiresAt: number;
  attempts: number;
  lastSentAt: number;
}

declare global {
  var __oxOtpStore: Map<string, OtpRecord> | undefined;
  var __oxOtpDevSecret: string | undefined;
}

const otpStoreMap = global.__oxOtpStore ?? new Map<string, OtpRecord>();
if (!global.__oxOtpStore) {
  global.__oxOtpStore = otpStoreMap;
}

export const MAX_OTP_ATTEMPTS = 3;
export const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds

function getOtpHashSecret(): string {
  const secret = process.env.NEXTAUTH_SECRET?.trim();
  if (secret) return secret;
  if (canUseMockDatabase()) {
    return 'ox_shoes_offline_otp_hmac_secret_32bytes';
  }
  if (!global.__oxOtpDevSecret) {
    global.__oxOtpDevSecret = crypto.randomBytes(32).toString('hex');
  }
  return global.__oxOtpDevSecret;
}

export function generateSecureOtpCode(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

export function hashOtpCode(phone: string, code: string): string {
  const secret = getOtpHashSecret();
  return crypto
    .createHmac('sha256', secret)
    .update(`${phone.trim()}:${code.trim()}`)
    .digest('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

/**
 * Stores a hashed OTP in the in-memory store (used directly in offline unit tests).
 */
export function setOtp(phone: string, code: string): void {
  const cleanPhone = phone.trim();
  otpStoreMap.set(cleanPhone, {
    otpHash: hashOtpCode(cleanPhone, code),
    expiresAt: Date.now() + OTP_TTL_MS,
    attempts: 0,
    lastSentAt: Date.now(),
  });
}

/**
 * Verifies an OTP code synchronously against the in-memory store (offline unit tests).
 */
export function verifyOtp(phone: string, inputCode: string): { success: boolean; error?: string } {
  const cleanPhone = phone.trim();
  const record = otpStoreMap.get(cleanPhone);

  if (!record) {
    return { success: false, error: 'Invalid or expired OTP code.' };
  }

  if (Date.now() > record.expiresAt) {
    otpStoreMap.delete(cleanPhone);
    return { success: false, error: 'OTP code has expired. Please request a new OTP.' };
  }

  if (record.attempts >= MAX_OTP_ATTEMPTS) {
    otpStoreMap.delete(cleanPhone);
    return { success: false, error: 'Maximum verification attempts exceeded. Please request a new OTP.' };
  }

  record.attempts += 1;

  const candidateHash = hashOtpCode(cleanPhone, inputCode);
  if (!timingSafeHexEqual(record.otpHash, candidateHash)) {
    if (record.attempts >= MAX_OTP_ATTEMPTS) {
      otpStoreMap.delete(cleanPhone);
      return { success: false, error: 'Maximum verification attempts exceeded. Please request a new OTP.' };
    }
    return { success: false, error: 'Invalid OTP code.' };
  }

  otpStoreMap.delete(cleanPhone);
  return { success: true };
}

/**
 * Checks resend cooldown before dispatching SMS so SMS credits cannot be abused.
 */
export async function checkOtpCooldownPersistent(
  phone: string
): Promise<{ allowed: boolean; retryAfterSeconds?: number; error?: string }> {
  const cleanPhone = phone.trim();
  const now = Date.now();

  if (isDatabaseConfigured()) {
    await connectToDatabase();
    if (!isDatabaseConnected()) {
      return { allowed: false, error: 'Verification service is temporarily unavailable.' };
    }

    const existing = await OtpVerification.findOne({ phone: cleanPhone }).lean();
    if (existing && existing.lastSentAt) {
      const elapsed = now - new Date(existing.lastSentAt).getTime();
      if (elapsed < OTP_RESEND_COOLDOWN_MS && existing.expiresAt && new Date(existing.expiresAt).getTime() > now) {
        const retryAfterSeconds = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
        return {
          allowed: false,
          retryAfterSeconds,
          error: `Please wait ${retryAfterSeconds} seconds before requesting another verification code.`,
        };
      }
    }
    return { allowed: true };
  }

  if (!canUseMockDatabase()) {
    return { allowed: false, error: 'Verification service is not configured.' };
  }

  const existing = otpStoreMap.get(cleanPhone);
  if (existing && now <= existing.expiresAt) {
    const elapsed = now - existing.lastSentAt;
    if (elapsed < OTP_RESEND_COOLDOWN_MS) {
      const retryAfterSeconds = Math.ceil((OTP_RESEND_COOLDOWN_MS - elapsed) / 1000);
      return {
        allowed: false,
        retryAfterSeconds,
        error: `Please wait ${retryAfterSeconds} seconds before requesting another verification code.`,
      };
    }
  }
  return { allowed: true };
}

/**
 * Persists a newly issued OTP hash in MongoDB (or RAM strictly in offline mock mode).
 */
export async function setOtpPersistent(
  phone: string,
  code: string
): Promise<{ success: boolean; error?: string }> {
  const cleanPhone = phone.trim();
  const otpHash = hashOtpCode(cleanPhone, code);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + OTP_TTL_MS);

  if (isDatabaseConfigured()) {
    await connectToDatabase();
    if (!isDatabaseConnected()) {
      return { success: false, error: 'Database unavailable. Cannot save verification session.' };
    }

    await OtpVerification.findOneAndUpdate(
      { phone: cleanPhone },
      {
        $set: {
          otpHash,
          expiresAt,
          attempts: 0,
          lastSentAt: now,
        },
      },
      { upsert: true, new: true }
    );
    return { success: true };
  }

  if (!canUseMockDatabase()) {
    return { success: false, error: 'Database is not configured.' };
  }

  setOtp(cleanPhone, code);
  return { success: true };
}

/**
 * Verifies an OTP code persistently against MongoDB (or RAM strictly in offline mock mode).
 */
export async function verifyOtpPersistent(
  phone: string,
  inputCode: string
): Promise<{ success: boolean; error?: string }> {
  const cleanPhone = phone.trim();

  if (isDatabaseConfigured()) {
    await connectToDatabase();
    if (!isDatabaseConnected()) {
      return { success: false, error: 'Verification service is temporarily unavailable.' };
    }

    const record = await OtpVerification.findOne({ phone: cleanPhone });
    if (!record) {
      return { success: false, error: 'Invalid or expired OTP code.' };
    }

    if (Date.now() > new Date(record.expiresAt).getTime()) {
      await OtpVerification.deleteOne({ _id: record._id });
      return { success: false, error: 'OTP code has expired. Please request a new OTP.' };
    }

    if (record.attempts >= MAX_OTP_ATTEMPTS) {
      await OtpVerification.deleteOne({ _id: record._id });
      return { success: false, error: 'Maximum verification attempts exceeded. Please request a new OTP.' };
    }

    const nextAttempts = record.attempts + 1;
    const candidateHash = hashOtpCode(cleanPhone, inputCode);

    if (!timingSafeHexEqual(record.otpHash, candidateHash)) {
      if (nextAttempts >= MAX_OTP_ATTEMPTS) {
        await OtpVerification.deleteOne({ _id: record._id });
        return { success: false, error: 'Maximum verification attempts exceeded. Please request a new OTP.' };
      }
      await OtpVerification.updateOne({ _id: record._id }, { $set: { attempts: nextAttempts } });
      return { success: false, error: 'Invalid OTP code.' };
    }

    // Atomic single-use delete check so two concurrent verify requests cannot both succeed
    const deleted = await OtpVerification.findOneAndDelete({
      _id: record._id,
      attempts: record.attempts,
    });
    if (!deleted) {
      return { success: false, error: 'Invalid or expired OTP code.' };
    }

    return { success: true };
  }

  if (!canUseMockDatabase()) {
    return { success: false, error: 'Verification service is not configured.' };
  }

  return verifyOtp(cleanPhone, inputCode);
}

/**
 * Resets the in-memory OTP store (primarily for test execution).
 */
export function clearOtpStore(): void {
  otpStoreMap.clear();
}
