/**
 * @file lib/rate-limit.ts
 * @description MongoDB-backed persistent fixed-window rate limiter with trusted IP extraction
 * and offline in-memory fallback strictly for unconfigured local/test environments.
 * Strict TypeScript: ZERO `any`.
 */

import {
  canUseMockDatabase,
  connectToDatabase,
  isDatabaseConfigured,
  isDatabaseConnected,
} from '@/lib/db/connect';
import { RateLimit } from '@/models/RateLimit';

interface RateLimitRecord {
  count: number;
  resetAt: number;
}

const memoryStore = new Map<string, RateLimitRecord>();

/**
 * Extracts a normalized client IP address from trusted proxy headers first.
 */
export function extractClientIp(reqHeaders: Headers): string {
  const candidates = [
    reqHeaders.get('x-vercel-forwarded-for'),
    reqHeaders.get('cf-connecting-ip'),
    reqHeaders.get('x-real-ip'),
    reqHeaders.get('x-forwarded-for'),
  ];

  for (const raw of candidates) {
    if (!raw || typeof raw !== 'string') continue;
    const firstHop = raw.split(',')[0]?.trim() || '';
    const sanitized = firstHop.replace(/[^a-fA-F0-9.:]/g, '').slice(0, 64);
    if (sanitized) return sanitized;
  }

  return 'unknown';
}

export async function rateLimit(
  identifier: string,
  limit = 10,
  windowMs = 60000
): Promise<{ success: boolean; remaining: number; resetAt: number; unavailable?: boolean }> {
  const cleanKey = String(identifier || 'anonymous').trim().slice(0, 200);
  const nowMs = Date.now();

  if (isDatabaseConfigured()) {
    try {
      await connectToDatabase();
      if (isDatabaseConnected()) {
        const now = new Date(nowMs);
        const nextReset = new Date(nowMs + windowMs);

        // 1. Increment if inside an active window
        const active = await RateLimit.findOneAndUpdate(
          { key: cleanKey, resetAt: { $gt: now } },
          { $inc: { count: 1 } },
          { new: true }
        ).lean();

        if (active) {
          return {
            success: active.count <= limit,
            remaining: Math.max(0, limit - active.count),
            resetAt: new Date(active.resetAt).getTime(),
          };
        }

        // 2. Initialize or reset expired window atomically
        try {
          const resetDoc = await RateLimit.findOneAndUpdate(
            { key: cleanKey, $or: [{ resetAt: { $lte: now } }, { resetAt: { $exists: false } }] },
            { $set: { count: 1, resetAt: nextReset, expiresAt: nextReset } },
            { upsert: true, new: true }
          ).lean();

          if (resetDoc) {
            return {
              success: resetDoc.count <= limit,
              remaining: Math.max(0, limit - resetDoc.count),
              resetAt: new Date(resetDoc.resetAt).getTime(),
            };
          }
        } catch {
          // Concurrent upsert race: retry increment on active window
          const retry = await RateLimit.findOneAndUpdate(
            { key: cleanKey, resetAt: { $gt: now } },
            { $inc: { count: 1 } },
            { new: true }
          ).lean();
          if (retry) {
            return {
              success: retry.count <= limit,
              remaining: Math.max(0, limit - retry.count),
              resetAt: new Date(retry.resetAt).getTime(),
            };
          }
        }
      }
    } catch {
      // Fall through to fail-closed or offline fallback
    }

    if (!canUseMockDatabase()) {
      return {
        success: false,
        remaining: 0,
        resetAt: nowMs + windowMs,
        unavailable: true,
      };
    }
  }

  // Offline / unconfigured local dev or test fallback
  const record = memoryStore.get(cleanKey);

  if (!record || nowMs > record.resetAt) {
    const newRecord: RateLimitRecord = {
      count: 1,
      resetAt: nowMs + windowMs,
    };
    memoryStore.set(cleanKey, newRecord);
    return {
      success: true,
      remaining: Math.max(0, limit - 1),
      resetAt: newRecord.resetAt,
    };
  }

  if (record.count >= limit) {
    return {
      success: false,
      remaining: 0,
      resetAt: record.resetAt,
    };
  }

  record.count += 1;
  return {
    success: true,
    remaining: Math.max(0, limit - record.count),
    resetAt: record.resetAt,
  };
}
