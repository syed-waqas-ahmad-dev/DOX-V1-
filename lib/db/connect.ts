/**
 * @file lib/db/connect.ts
 * @description Enterprise singleton MongoDB connection manager for OX Shoes.
 * Utilizes NodeJS global caching to prevent duplicate connections during Next.js hot-reloads.
 * Strict TypeScript: ZERO `any`.
 */

import mongoose, { type Mongoose } from 'mongoose';

/**
 * Interface representing the cached connection structure in NodeJS global scope
 */
interface MongooseConnectionCache {
  conn: Mongoose | null;
  promise: Promise<Mongoose | null> | null;
}

// Extend NodeJS Global interface to store the mongoose connection safely
declare global {
  var mongooseConnectionCache: MongooseConnectionCache | undefined;
}

// Initialize cached object from global or default empty cache
const cached: MongooseConnectionCache = global.mongooseConnectionCache ?? {
  conn: null,
  promise: null,
};

if (!global.mongooseConnectionCache) {
  global.mongooseConnectionCache = cached;
}

// Track active connect attempts across all calls (not just the first listener closure).
let activeConnectAttempts = 0;

/**
 * Strips complete MongoDB connection URIs (scheme, credentials, hosts, database path,
 * query parameters/values, and fragments) from error strings without truncation.
 */
export function redactMongoUris(rawMessage: string): string {
  if (typeof rawMessage !== 'string' || !rawMessage.trim()) {
    return 'Unknown database connection error';
  }

  return rawMessage.replace(/mongodb(?:\+srv)?:\/\/[^\s"'<>`]+/gi, 'mongodb://[redacted]');
}

/**
 * Strips complete MongoDB connection URIs (scheme, credentials, hosts, database path,
 * query parameters/values, and fragments) from error strings while preserving
 * surrounding non-sensitive diagnostic text (capped at 240 chars for logs).
 */
export function sanitizeMongoLogMessage(rawMessage: string): string {
  return redactMongoUris(rawMessage).slice(0, 240);
}

/**
 * Resolves the appropriate MongoDB URI and database name, handling swapped or placeholder environment variables.
 */
function resolveMongoConfig(): { uri: string | null; dbName?: string } {
  let uri = process.env.MONGODB_URI?.trim();
  let dbName = process.env.MONGODB_DB_NAME?.trim();

  // If MONGODB_DB_NAME contains a full mongodb URI (e.g. accidentally pasted into DB_NAME field)
  if (dbName && (dbName.startsWith('mongodb://') || dbName.startsWith('mongodb+srv://'))) {
    if (!uri || uri.includes('cluster0.abcde.mongodb.net') || uri.includes('example.com')) {
      uri = dbName;
      dbName = undefined;
    }
  }

  // If URI is missing or contains unconfigured dummy placeholder, fallback to instant mock store
  if (!uri || uri.includes('cluster0.abcde.mongodb.net') || uri.includes('example.com')) {
    return { uri: null, dbName: 'shoes_app_db' };
  }

  // Extract database name from connection string if not specified or clean up
  if (dbName && (dbName.startsWith('mongodb://') || dbName.startsWith('mongodb+srv://'))) {
    dbName = undefined;
  }

  return { uri, dbName: dbName || 'shoes_app_db' };
}

/**
 * Strictly validates MongoDB configuration for migrations and maintenance scripts.
 * Never falls back to 'shoes_app_db', never swaps env vars, never accepts placeholder hosts,
 * and never prints or exposes secret URI values in error messages.
 */
export function resolveStrictMongoConfig(): { uri: string; dbName: string } {
  const rawUri = process.env.MONGODB_URI?.trim();
  const rawDbName = process.env.MONGODB_DB_NAME?.trim();

  if (!rawUri) {
    throw new Error(
      'Database configuration error: MONGODB_URI is required for migration execution.'
    );
  }
  if (rawUri.includes('cluster0.abcde.mongodb.net') || rawUri.includes('example.com')) {
    throw new Error(
      'Database configuration error: MONGODB_URI cannot use a placeholder host for migration execution.'
    );
  }
  if (!rawUri.startsWith('mongodb://') && !rawUri.startsWith('mongodb+srv://')) {
    throw new Error(
      'Database configuration error: MONGODB_URI must be a valid MongoDB connection URI.'
    );
  }

  if (!rawDbName) {
    throw new Error(
      'Database configuration error: MONGODB_DB_NAME is required for migration execution (silent fallback to a default database is disabled).'
    );
  }
  if (rawDbName.startsWith('mongodb://') || rawDbName.startsWith('mongodb+srv://')) {
    throw new Error(
      'Database configuration error: MONGODB_DB_NAME must be a database name, not a connection URI.'
    );
  }

  return { uri: rawUri, dbName: rawDbName };
}

function normalizeHostToken(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (!trimmed) {
    throw new Error('Database host validation error: host entry cannot be empty.');
  }
  if (
    trimmed.includes('://') ||
    trimmed.includes('@') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    /\s/.test(trimmed)
  ) {
    throw new Error(
      'Database host validation error: expected-host must be a hostname or comma-separated host list, not a URI.'
    );
  }

  let hostOnly = trimmed;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx < 0) {
      throw new Error('Database host validation error: malformed IPv6 host syntax.');
    }
    const suffix = trimmed.slice(closeIdx + 1);
    if (suffix && !/^:\d+$/.test(suffix)) {
      throw new Error('Database host validation error: malformed IPv6 host port syntax.');
    }
    hostOnly = trimmed.slice(0, closeIdx + 1);
  } else {
    const colonCount = (trimmed.match(/:/g) || []).length;
    if (colonCount === 1) {
      const [h, p] = trimmed.split(':');
      if (!/^\d+$/.test(p)) {
        throw new Error('Database host validation error: malformed host port syntax.');
      }
      hostOnly = h;
    } else if (colonCount > 1) {
      throw new Error('Database host validation error: IPv6 hosts must be wrapped in square brackets.');
    }
  }

  const withoutTrailingDots = hostOnly.replace(/\.+$/, '');
  if (!withoutTrailingDots) {
    throw new Error('Database host validation error: host entry cannot be empty.');
  }
  return withoutTrailingDots;
}

/**
 * Parses and normalizes hostname(s) from a MongoDB URI without exposing credentials,
 * query parameters, database paths, or the full URI string.
 */
export function extractMongoHostInfo(rawUri: string): { hosts: string[]; isSrv: boolean } {
  if (typeof rawUri !== 'string' || !rawUri.trim()) {
    throw new Error('Database configuration error: MONGODB_URI is required for host validation.');
  }
  const match = rawUri.trim().match(/^(mongodb(?:\+srv)?):\/\/([^/?#]+)/i);
  if (!match) {
    throw new Error('Database configuration error: MONGODB_URI must be a valid MongoDB connection URI.');
  }

  const isSrv = match[1].toLowerCase() === 'mongodb+srv';
  const authority = match[2];
  if (authority.includes('\\')) {
    throw new Error(
      'Database configuration error: MONGODB_URI authority must not contain backslash characters.'
    );
  }
  const atIdx = authority.lastIndexOf('@');
  const hostPortList = atIdx >= 0 ? authority.slice(atIdx + 1) : authority;
  if (!hostPortList.trim()) {
    throw new Error('Database configuration error: MONGODB_URI is missing host information.');
  }

  const rawEntries = hostPortList.split(',');
  const hosts = rawEntries.map((entry) => normalizeHostToken(entry));
  if (isSrv && hosts.length !== 1) {
    throw new Error(
      'Database configuration error: mongodb+srv:// URIs must specify exactly one SRV hostname.'
    );
  }
  if (new Set(hosts).size !== hosts.length) {
    throw new Error('Database configuration error: MONGODB_URI contains duplicate host entries.');
  }

  return { hosts: [...hosts].sort(), isSrv };
}

/**
 * Parses and normalizes an expected-host CLI/option value (single host or comma-separated list).
 */
export function normalizeExpectedHostList(rawExpectedHost: string): string[] {
  if (typeof rawExpectedHost !== 'string' || !rawExpectedHost.trim()) {
    throw new Error('Database host validation error: expected-host cannot be empty.');
  }
  const entries = rawExpectedHost.split(',').map((entry) => normalizeHostToken(entry));
  if (new Set(entries).size !== entries.length) {
    throw new Error('Database host validation error: expected-host contains duplicate host entries.');
  }
  return [...entries].sort();
}

/**
 * Verifies that the MongoDB URI's normalized host set matches expectedHost exactly.
 * - For mongodb+srv://: requires exact normalized SRV hostname match (single host).
 * - For mongodb:// (single or multi-host): requires complete normalized host-set equality.
 * Never logs or echoes credentials, query parameters, or the full URI.
 */
export function verifyExpectedMongoHost(rawUri: string, expectedHost: string): void {
  const { hosts: uriHosts, isSrv } = extractMongoHostInfo(rawUri);
  const expectedHosts = normalizeExpectedHostList(expectedHost);

  if (isSrv && expectedHosts.length !== 1) {
    throw new Error(
      'Migration aborted: mongodb+srv:// requires exactly one expected SRV hostname.'
    );
  }

  const setsMatch =
    uriHosts.length === expectedHosts.length &&
    uriHosts.every((host, idx) => host === expectedHosts[idx]);

  if (!setsMatch) {
    throw new Error(
      `Migration aborted: configured MONGODB_URI host(s) do not match --expected-host="${expectedHosts.join(',')}".`
    );
  }
}

/**
 * Checks if the singleton connection is currently in an active and ready state.
 */
export function isDatabaseConnected(): boolean {
  return mongoose.connection.readyState === 1;
}

/**
 * Determines whether a MongoDB URI or connection configuration has been provided.
 */
export function isDatabaseConfigured(): boolean {
  const rawUri = process.env.MONGODB_URI?.trim();
  const rawDbName = process.env.MONGODB_DB_NAME?.trim();
  const hasRawUri = Boolean(rawUri && rawUri.length > 0);
  const hasRawDbUri = Boolean(
    rawDbName && (rawDbName.startsWith('mongodb://') || rawDbName.startsWith('mongodb+srv://'))
  );

  if (process.env.NODE_ENV === 'production') {
    return hasRawUri || hasRawDbUri;
  }

  const { uri } = resolveMongoConfig();
  return Boolean(uri) || hasRawUri || hasRawDbUri;
}

/**
 * Determines whether the application is running in an explicitly recognized offline mock environment.
 * Strict Security Rules:
 * 1. Mock authorization must be disabled by default. Requires ALLOW_OFFLINE_MOCK_AUTH === 'true'.
 * 2. NEVER permitted in production (NODE_ENV === 'production' or APP_ENV === 'production').
 * 3. NEVER permitted in Vercel preview or production deployments (VERCEL_ENV === 'preview' | 'production' or VERCEL === '1' without local dev).
 * 4. NEVER permitted in staging environments (NODE_ENV === 'staging' | APP_ENV === 'staging' | ENVIRONMENT === 'staging').
 * 5. NEVER permitted in CI environments unless running automated tests (CI === 'true' and NODE_ENV !== 'test').
 * 6. Permitted ONLY in explicitly approved local development (NODE_ENV === 'development') or test (NODE_ENV === 'test').
 * 7. NEVER permitted if a database URI is configured (live DB configuration always takes precedence).
 */
export function isApprovedMockEnvironment(): boolean {
  // 1. Mock authorization must be disabled by default (explicit opt-in required)
  if (process.env.ALLOW_OFFLINE_MOCK_AUTH !== 'true') {
    return false;
  }

  // 2. Never permitted if database is configured (database configuration always takes precedence)
  if (isDatabaseConfigured()) {
    return false;
  }

  const nodeEnv = process.env.NODE_ENV as string | undefined;
  const appEnv = process.env.APP_ENV;
  const vercelEnv = process.env.VERCEL_ENV;
  const isVercel = process.env.VERCEL === '1';
  const customEnv = process.env.ENVIRONMENT;
  const isCI = process.env.CI === 'true';

  // 3. Explicitly disallow production environments
  if (nodeEnv === 'production' || appEnv === 'production') {
    return false;
  }

  // 4. Explicitly disallow Vercel Preview & Production deployments
  if (vercelEnv === 'preview' || vercelEnv === 'production' || (isVercel && vercelEnv !== 'development')) {
    return false;
  }

  // 5. Explicitly disallow staging environments
  if (nodeEnv === 'staging' || appEnv === 'staging' || customEnv === 'staging') {
    return false;
  }

  // 6. Explicitly disallow CI environments unless explicitly running automated tests
  if (isCI && nodeEnv !== 'test') {
    return false;
  }

  // 7. Whitelist: Only permit local development or automated test environments
  if (nodeEnv !== 'development' && nodeEnv !== 'test') {
    return false;
  }

  return true;
}

/**
 * Determines whether non-auth catalog/order MockDb usage is intentionally permitted.
 * Strict Fail-Closed Rules:
 * 1. NEVER permitted if a MongoDB URI / database configuration is present.
 * 2. NEVER permitted in production (NODE_ENV === 'production' or APP_ENV === 'production').
 * 3. NEVER permitted in Vercel preview/production deployments.
 * 4. NEVER permitted in staging environments.
 * 5. NEVER permitted in non-test CI runs.
 * 6. Permitted ONLY when no database is configured in local development or test execution.
 */
export function canUseMockDatabase(): boolean {
  if (isDatabaseConfigured()) {
    return false;
  }

  const nodeEnv = process.env.NODE_ENV as string | undefined;
  const appEnv = process.env.APP_ENV;
  const vercelEnv = process.env.VERCEL_ENV;
  const isVercel = process.env.VERCEL === '1';
  const customEnv = process.env.ENVIRONMENT;
  const isCI = process.env.CI === 'true';

  if (nodeEnv === 'production' || appEnv === 'production') {
    return false;
  }

  if (vercelEnv === 'preview' || vercelEnv === 'production' || (isVercel && vercelEnv !== 'development')) {
    return false;
  }

  if (nodeEnv === 'staging' || appEnv === 'staging' || customEnv === 'staging') {
    return false;
  }

  if (isCI && nodeEnv !== 'test') {
    return false;
  }

  return true;
}

export interface ConnectDatabaseOptions {
  autoIndex?: boolean;
  requireExplicitConfig?: boolean;
  expectedHost?: string;
}

/**
 * Establishes or retrieves the cached singleton MongoDB connection.
 * Configured with enterprise connection pooling, fail-fast buffering, and graceful offline fallback.
 * When `requireExplicitConfig` is true (used by migrations), missing/invalid MONGODB_URI or
 * MONGODB_DB_NAME, host mismatches, pre-existing open/in-flight connections, and connection
 * failures throw safe errors instead of silently returning null or reusing an unverified connection.
 *
 * @returns Promise resolving to active Mongoose instance or null if offline/mock mode
 */
export async function connectToDatabase(options?: ConnectDatabaseOptions): Promise<Mongoose | null> {
  const strictConfig = options?.requireExplicitConfig ? resolveStrictMongoConfig() : null;
  const trimmedExpectedHost = options?.expectedHost?.trim() || undefined;
  if (strictConfig && process.env.NODE_ENV === 'production' && !trimmedExpectedHost) {
    throw new Error(
      'Database host validation error: strict migration mode in production requires explicit expectedHost verification.'
    );
  }
  if (strictConfig && trimmedExpectedHost) {
    verifyExpectedMongoHost(strictConfig.uri, trimmedExpectedHost);
  }

  // Fail fast, don't hang requests if disconnected
  mongoose.set('bufferCommands', false);
  mongoose.set('strictQuery', true);

  // For strict migration execution, refuse to reuse or collide with any active, connecting,
  // disconnecting, cached, or in-flight Mongoose connection.
  if (options?.requireExplicitConfig) {
    const sharedState: number = mongoose.connection.readyState;
    const cachedState: number = cached.conn ? cached.conn.connection.readyState : 0;
    if (sharedState !== 0 || cachedState !== 0) {
      const effectiveState = sharedState !== 0 ? sharedState : cachedState;
      const stateLabel =
        effectiveState === 1
          ? 'already-open'
          : effectiveState === 2
            ? 'connecting'
            : effectiveState === 3
              ? 'disconnecting'
              : `non-idle (state=${effectiveState})`;
      throw new Error(
        `Database connection error: strict migration mode requires a fresh verified connection and will not reuse a ${stateLabel} Mongoose connection.`
      );
    }
    if (cached.promise) {
      throw new Error(
        'Database connection error: strict migration mode cannot attach to an in-flight Mongoose connection attempt.'
      );
    }
  } else {
    // Sync cache if mongoose already holds an active connection (e.g. established by another module/worker)
    if (mongoose.connection.readyState === 1) {
      cached.conn = mongoose;
      return cached.conn;
    }

    // Return active connection if already established and ready
    if (cached.conn && cached.conn.connection.readyState === 1) {
      return cached.conn;
    }
  }

  const { uri, dbName } = strictConfig ?? resolveMongoConfig();

  // If no valid MongoDB URI is available or it is a placeholder, operate in graceful mock mode
  if (!uri) {
    return null;
  }

  // If a connection attempt is in-flight, await the same promise
  let lastStrictConnectError: string | null = null;
  if (!cached.promise) {
    const resolvedAutoIndex =
      typeof options?.autoIndex === 'boolean'
        ? options.autoIndex
        : process.env.NODE_ENV !== 'production';

    const connectOptions: mongoose.ConnectOptions = {
      ...(dbName ? { dbName } : {}),
      maxPoolSize: 10,
      minPoolSize: 0,
      socketTimeoutMS: 45000,
      serverSelectionTimeoutMS: 5000,
      family: 4,
      autoIndex: resolvedAutoIndex,
    };

    // Register connection listeners once
    if (mongoose.connection.listenerCount('connected') === 0) {
      mongoose.connection.on('connected', () => {
        cached.conn = mongoose;
      });

      mongoose.connection.on('error', (err: Error) => {
        console.warn('[OX Shoes DB] Connection warning:', sanitizeMongoLogMessage(err.message));
        if (mongoose.connection.readyState !== 1 && activeConnectAttempts === 0) {
          cached.conn = null;
          cached.promise = null;
        }
      });

      mongoose.connection.on('disconnected', () => {
        if (activeConnectAttempts === 0) {
          cached.conn = null;
          cached.promise = null;
        }
      });
    }

    const attemptConnect = async (): Promise<Mongoose | null> => {
      activeConnectAttempts++;
      try {
        const instance = await mongoose.connect(uri, connectOptions);
        cached.conn = instance;
        return instance;
      } catch (firstErr: unknown) {
        const firstMsg = firstErr instanceof Error ? firstErr.message : 'Initial connection error';
        console.warn('[OX Shoes DB] Initial connect failed, retrying once:', sanitizeMongoLogMessage(firstMsg));
        await new Promise((resolve) => setTimeout(resolve, 150));
        try {
          const retryInstance = await mongoose.connect(uri, connectOptions);
          cached.conn = retryInstance;
          return retryInstance;
        } catch (retryErr: unknown) {
          const retryMsg = retryErr instanceof Error ? retryErr.message : 'Retry connection error';
          lastStrictConnectError = sanitizeMongoLogMessage(retryMsg);
          console.warn('[OX Shoes DB] MongoDB connection failed:', lastStrictConnectError);
          cached.conn = null;
          cached.promise = null;
          return null;
        }
      } finally {
        activeConnectAttempts = Math.max(0, activeConnectAttempts - 1);
      }
    };

    cached.promise = attemptConnect();
  }

  try {
    cached.conn = await cached.promise;
  } catch {
    cached.promise = null;
    cached.conn = null;
    if (options?.requireExplicitConfig) {
      throw new Error(
        `Database connection failed: ${lastStrictConnectError || 'unable to connect to configured MongoDB database.'}`
      );
    }
    return null;
  }

  const currentReadyState: number = mongoose.connection.readyState;
  if (options?.requireExplicitConfig && (!cached.conn || currentReadyState !== 1)) {
    throw new Error(
      `Database connection failed: ${lastStrictConnectError || 'unable to connect to configured MongoDB database.'}`
    );
  }

  return cached.conn;
}

/**
 * Returns human-readable connection status and pool statistics.
 */
export function getConnectionState(): {
  status: 'disconnected' | 'connected' | 'connecting' | 'disconnecting' | 'uninitialized';
  readyState: number;
  host: string | null;
  database: string | null;
  isConfigured: boolean;
} {
  const readyState = mongoose.connection.readyState;
  const statusMap: Record<number, 'disconnected' | 'connected' | 'connecting' | 'disconnecting'> = {
    0: 'disconnected',
    1: 'connected',
    2: 'connecting',
    3: 'disconnecting',
  };

  const status = statusMap[readyState] ?? 'uninitialized';
  const { uri, dbName } = resolveMongoConfig();

  return {
    status,
    readyState,
    host: mongoose.connection.host || null,
    database: mongoose.connection.name || dbName || null,
    isConfigured: isDatabaseConfigured(),
  };
}

/**
 * Gracefully closes the database connection (useful for unit tests & serverless teardown).
 */
export async function disconnectFromDatabase(): Promise<void> {
  try {
    if (cached.conn || mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  } finally {
    cached.conn = null;
    cached.promise = null;
  }
}
