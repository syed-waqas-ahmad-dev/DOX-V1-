/**
 * @file app/api/db/health/route.ts
 * @description API endpoint to report MongoDB Atlas connection status.
 * Public and non-Super-Admin callers receive only passive liveness status from
 * existing Mongoose connection state without initiating new database connections.
 * Full pool, host, collection, and schema diagnostics require both a pre-filtered
 * Super Admin JWT and live database Super Admin verification.
 * Strict TypeScript: ZERO `any`.
 */

import { NextResponse, type NextRequest } from 'next/server';
import { getToken, type JWT } from 'next-auth/jwt';
import mongoose from 'mongoose';
import { verifySuperAdminAuth } from '@/lib/auth-guard';
import {
  connectToDatabase,
  getConnectionState,
  isDatabaseConfigured,
  isDatabaseConnected,
  sanitizeMongoLogMessage,
} from '@/lib/db/connect';
import { extractClientIp } from '@/lib/rate-limit';
import { UserRole } from '@/types';

export const dynamic = 'force-dynamic';

/**
 * Process-local fixed-window pre-auth rate limiter settings.
 * IMPORTANT LIMITATION: Because entries are stored in a module-scoped Map, this
 * rate limit is strictly per-instance / per-worker and is NOT a globally shared
 * security boundary across horizontal replicas or serverless cold starts.
 */
const HEALTH_RATE_LIMIT_WINDOW_MS = 60_000;
const HEALTH_RATE_LIMIT_MAX_REQUESTS = 30;
const HEALTH_RATE_LIMIT_MAX_MAP_SIZE = 1000;

interface HealthRateLimitEntry {
  count: number;
  resetAt: number;
}

const healthRateLimitStore = new Map<string, HealthRateLimitEntry>();

type HealthJwtToken = (JWT & { id?: unknown; role?: unknown; revoked?: unknown }) | null;

function pruneExpiredRateLimitEntries(nowMs: number): void {
  for (const [key, entry] of healthRateLimitStore.entries()) {
    if (nowMs > entry.resetAt) {
      healthRateLimitStore.delete(key);
    }
  }
}

/**
 * Enforces the bounded, process-local fixed-window rate limit for incoming requests.
 * When active tracked keys reach `HEALTH_RATE_LIMIT_MAX_MAP_SIZE`, expired entries
 * are pruned first and the oldest entry is evicted deterministically (LRU) to bound memory.
 */
function checkLocalHealthRateLimit(req: NextRequest): boolean {
  if (!req?.headers) {
    return false;
  }

  const clientIp = extractClientIp(req.headers);
  const nowMs = Date.now();

  pruneExpiredRateLimitEntries(nowMs);

  const existing = healthRateLimitStore.get(clientIp);
  if (existing) {
    // Refresh insertion order so active keys are retained ahead of idle entries.
    healthRateLimitStore.delete(clientIp);
    existing.count += 1;
    healthRateLimitStore.set(clientIp, existing);
    return existing.count <= HEALTH_RATE_LIMIT_MAX_REQUESTS;
  }

  if (healthRateLimitStore.size >= HEALTH_RATE_LIMIT_MAX_MAP_SIZE) {
    const oldestKey = healthRateLimitStore.keys().next().value;
    if (oldestKey !== undefined) {
      healthRateLimitStore.delete(oldestKey);
    }
  }

  healthRateLimitStore.set(clientIp, {
    count: 1,
    resetAt: nowMs + HEALTH_RATE_LIMIT_WINDOW_MS,
  });
  return true;
}

/**
 * Zero-database cryptographic pre-filter using `next-auth/jwt` `getToken()`.
 * Requires an explicit `NEXTAUTH_SECRET` (never uses a dev fallback secret).
 * Does NOT grant privileged access on its own — only determines whether to
 * run the live-DB `verifySuperAdminAuth()` gate.
 */
async function hasCandidateSuperAdminToken(req: NextRequest): Promise<boolean> {
  if (!req) {
    return false;
  }

  const secret = process.env.NEXTAUTH_SECRET?.trim();
  if (!secret) {
    return false;
  }

  const isHttps =
    req.nextUrl.protocol === 'https:' || req.headers.get('x-forwarded-proto') === 'https';

  let token: HealthJwtToken = null;
  try {
    token = (await getToken({
      req,
      secret,
      secureCookie: isHttps,
    })) as HealthJwtToken;

    if (!token && req.cookies.get('__Secure-next-auth.session-token')?.value) {
      token = (await getToken({
        req,
        secret,
        cookieName: '__Secure-next-auth.session-token',
      })) as HealthJwtToken;
    }

    if (!token && req.cookies.get('next-auth.session-token')?.value) {
      token = (await getToken({
        req,
        secret,
        cookieName: 'next-auth.session-token',
      })) as HealthJwtToken;
    }
  } catch {
    return false;
  }

  if (!token || token.revoked === true) {
    return false;
  }

  if (typeof token.id !== 'string' || token.id.trim().length === 0) {
    return false;
  }

  if (token.role !== UserRole.SUPER_ADMIN) {
    return false;
  }

  return true;
}

const NO_STORE_DIAGNOSTIC_HEADERS = {
  'Cache-Control': 'no-store, private',
} as const;

interface HelloDiagnosticResponse {
  setName: string | null;
  isWritablePrimary: boolean | null;
  secondary: boolean | null;
  logicalSessionTimeoutMinutes: number | null;
  maxWireVersion: number | null;
  hostsCount: number | null;
  hasMe: boolean;
}

function sanitizeHelloResponse(raw: unknown): HelloDiagnosticResponse {
  const doc =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  const rawSetName = doc.setName;
  const rawIsWritablePrimary = doc.isWritablePrimary;
  const rawSecondary = doc.secondary;
  const rawLogicalSessionTimeout = doc.logicalSessionTimeoutMinutes;
  const rawMaxWireVersion = doc.maxWireVersion;
  const rawHosts = doc.hosts;
  const rawMe = doc.me;

  return {
    setName:
      typeof rawSetName === 'string' && rawSetName.trim().length > 0
        ? rawSetName.trim()
        : null,
    isWritablePrimary:
      typeof rawIsWritablePrimary === 'boolean' ? rawIsWritablePrimary : null,
    secondary: typeof rawSecondary === 'boolean' ? rawSecondary : null,
    logicalSessionTimeoutMinutes:
      typeof rawLogicalSessionTimeout === 'number' &&
      Number.isFinite(rawLogicalSessionTimeout) &&
      rawLogicalSessionTimeout >= 0
        ? rawLogicalSessionTimeout
        : null,
    maxWireVersion:
      typeof rawMaxWireVersion === 'number' &&
      Number.isInteger(rawMaxWireVersion) &&
      rawMaxWireVersion >= 0
        ? rawMaxWireVersion
        : null,
    hostsCount: Array.isArray(rawHosts) ? rawHosts.length : null,
    hasMe: typeof rawMe === 'string' && rawMe.trim().length > 0,
  };
}

function buildPassivePublicResponse(noStore = false) {
  const connected = isDatabaseConnected();
  const state = getConnectionState();

  return NextResponse.json(
    {
      status: connected ? 'connected' : state.status,
      connectionError: connected ? null : 'Database connection unavailable',
      timestamp: new Date().toISOString(),
    },
    noStore ? { headers: NO_STORE_DIAGNOSTIC_HEADERS } : undefined
  );
}

export async function GET(req: NextRequest) {
  const isHelloDiagnostic = req.nextUrl.searchParams.get('hello') === '1';

  try {
    if (!checkLocalHealthRateLimit(req)) {
      return NextResponse.json(
        {
          status: 'rate_limited',
          connectionError: 'Too many requests',
          timestamp: new Date().toISOString(),
        },
        {
          status: 429,
          ...(isHelloDiagnostic ? { headers: NO_STORE_DIAGNOSTIC_HEADERS } : {}),
        }
      );
    }

    const isCandidateSuperAdmin = await hasCandidateSuperAdminToken(req);
    if (!isCandidateSuperAdmin) {
      return buildPassivePublicResponse(isHelloDiagnostic);
    }

    if (isHelloDiagnostic) {
      // Cold connections must fail closed passively without invoking verifySuperAdminAuth()
      // or initiating any new MongoDB connection.
      if (!isDatabaseConnected() || !mongoose.connection.db) {
        return buildPassivePublicResponse(true);
      }

      const superAdmin = await verifySuperAdminAuth().catch(() => ({
        authorized: false,
        userId: null,
        role: null,
      }));

      if (!superAdmin.authorized) {
        return buildPassivePublicResponse(true);
      }

      if (!isDatabaseConnected() || !mongoose.connection.db) {
        return buildPassivePublicResponse(true);
      }

      try {
        const admin = mongoose.connection.db.admin?.();
        if (!admin || typeof admin.command !== 'function') {
          return NextResponse.json(
            {
              status: 'error',
              connectionError: 'Database topology check unavailable',
              timestamp: new Date().toISOString(),
            },
            { status: 503, headers: NO_STORE_DIAGNOSTIC_HEADERS }
          );
        }

        const rawHello = await admin.command({ hello: 1 });
        const safeHello = sanitizeHelloResponse(rawHello);

        return NextResponse.json(safeHello, {
          headers: NO_STORE_DIAGNOSTIC_HEADERS,
        });
      } catch {
        console.error('[DB Health API] Topology diagnostic command failed');
        return NextResponse.json(
          {
            status: 'error',
            connectionError: 'Database topology check failed',
            timestamp: new Date().toISOString(),
          },
          { status: 500, headers: NO_STORE_DIAGNOSTIC_HEADERS }
        );
      }
    }

    const superAdmin = await verifySuperAdminAuth().catch(() => ({
      authorized: false,
      userId: null,
      role: null,
    }));

    if (!superAdmin.authorized) {
      return buildPassivePublicResponse();
    }

    let canConnect = false;
    let latencyMs = 0;
    let activeCollections: string[] = [];
    let connectionError: string | null = null;

    if (isDatabaseConfigured()) {
      const start = Date.now();
      try {
        const conn = await connectToDatabase();
        latencyMs = Date.now() - start;
        canConnect = Boolean(conn && isDatabaseConnected());
        if (canConnect && mongoose.connection.db) {
          const collections = await mongoose.connection.db.listCollections().toArray();
          activeCollections = collections.map((c) => c.name);
        } else if (!canConnect) {
          connectionError = 'Database connection unavailable';
        }
      } catch (err: unknown) {
        connectionError =
          err instanceof Error
            ? sanitizeMongoLogMessage(err.message)
            : 'Database connection unavailable';
      }
    } else {
      canConnect = isDatabaseConnected();
    }

    const updatedState = getConnectionState();

    return NextResponse.json({
      status: canConnect ? 'connected' : updatedState.status,
      readyState: updatedState.readyState,
      database: updatedState.database,
      host: updatedState.host,
      isConfigured: updatedState.isConfigured,
      latencyMs,
      activeCollections,
      registeredModels: Object.keys(mongoose.models),
      connectionError,
      timestamp: new Date().toISOString(),
    });
  } catch (err: unknown) {
    const safeMsg =
      err instanceof Error ? sanitizeMongoLogMessage(err.message) : 'Unknown health check error';
    console.error('[DB Health API] Unexpected failure:', safeMsg);
    return NextResponse.json(
      {
        status: 'disconnected',
        connectionError: 'Database connection unavailable',
        timestamp: new Date().toISOString(),
      },
      {
        status: 500,
        ...(isHelloDiagnostic ? { headers: NO_STORE_DIAGNOSTIC_HEADERS } : {}),
      }
    );
  }
}
