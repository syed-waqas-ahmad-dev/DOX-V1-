/**
 * @file lib/db/migrate.ts
 * @description Enterprise MongoDB schema migration runner for OX Shoes.
 * Tracks applied migrations, guarantees idempotency, supports up/down rollbacks,
 * and maintains audit integrity.
 * Strict TypeScript: ZERO `any`.
 */

import mongoose, { Schema, model, models, type Model, type PipelineStage } from 'mongoose';
import {
  connectToDatabase,
  disconnectFromDatabase,
  normalizeExpectedHostList,
  redactMongoUris,
  resolveStrictMongoConfig,
  verifyExpectedMongoHost,
} from './connect';
import { randomUUID } from 'node:crypto';

/**
 * Migration ledger document interface
 */
export interface IMigrationRecord {
  name: string;
  appliedAt: Date;
  batch: number;
  durationMs: number;
}

const migrationSchema = new Schema<IMigrationRecord>(
  {
    name: { type: String, required: true, unique: true },
    appliedAt: { type: Date, default: Date.now },
    batch: { type: Number, required: true },
    durationMs: { type: Number, required: true },
  },
  { collection: '__migrations' }
);

export const MigrationRecord: Model<IMigrationRecord> =
  (models.MigrationRecord as Model<IMigrationRecord>) ||
  model<IMigrationRecord>('MigrationRecord', migrationSchema);

/**
 * Migration Lock schema for distributed concurrency control
 */
interface IMigrationLock {
  _id: string;
  isLocked: boolean;
  lockedAt: Date;
  ownerId: string;
}

const lockSchema = new Schema<IMigrationLock>(
  {
    _id: { type: String, default: 'migration_lock' },
    isLocked: { type: Boolean, required: true },
    lockedAt: { type: Date, required: true },
    ownerId: { type: String, required: true },
  },
  { collection: '__migration_lock' }
);

const MigrationLock: Model<IMigrationLock> =
  (models.MigrationLock as Model<IMigrationLock>) ||
  model<IMigrationLock>('MigrationLock', lockSchema);

/**
 * Internal migration definition contract (never exported with executable handlers).
 */
interface InternalMigrationStep {
  name: string;
  description: string;
  up: () => Promise<void>;
  dryRun?: () => Promise<void>;
  down?: () => Promise<void>;
}

/**
 * Public immutable metadata describing a registered migration step.
 * Exposes zero executable handlers so callers cannot bypass runMigrations().
 */
export interface MigrationStepMetadata {
  readonly name: string;
  readonly description: string;
  readonly hasDryRun: boolean;
  readonly hasDown: boolean;
}

interface RawMongoIndexInfo {
  name?: string;
  key?: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  expireAfterSeconds?: number;
  partialFilterExpression?: Record<string, unknown>;
  collation?: Record<string, unknown>;
}

interface SecurityIndexTarget {
  collectionName: string;
  uniqueField: string;
  model: {
    collection: {
      collectionName?: string;
      indexes: () => Promise<unknown[]>;
    };
    schema: {
      indexes: () => Array<[Record<string, unknown>, Record<string, unknown>]>;
    };
    aggregate: (pipeline: PipelineStage[]) => Promise<Array<{ _id: unknown; count: number }>>;
    createIndexes: () => Promise<unknown>;
  };
}

function stableSortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableSortValue);
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = stableSortValue((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(stableSortValue(value ?? null));
}

function indexKeysEqual(a: Record<string, unknown> | undefined, b: Record<string, unknown>): boolean {
  if (!a || typeof a !== 'object') return false;
  const aEntries = Object.entries(a);
  const bEntries = Object.entries(b);
  if (aEntries.length !== bEntries.length) return false;
  return aEntries.every(([k, v], i) => k === bEntries[i][0] && v === bEntries[i][1]);
}

function buildDefaultIndexName(keys: Record<string, unknown>): string {
  return Object.entries(keys)
    .map(([k, v]) => `${k}_${String(v)}`)
    .join('_');
}

function extractMongoErrorDetails(err: unknown): { code?: number; codeName?: string; message: string } {
  if (err && typeof err === 'object') {
    const rec = err as { code?: unknown; codeName?: unknown; message?: unknown };
    return {
      code: typeof rec.code === 'number' ? rec.code : undefined,
      codeName: typeof rec.codeName === 'string' ? rec.codeName : undefined,
      message: typeof rec.message === 'string' ? rec.message : String(err),
    };
  }
  return { message: String(err) };
}

async function runStep006ForTarget(target: SecurityIndexTarget, dryRun: boolean): Promise<void> {
  const { collectionName, uniqueField, model: targetModel } = target;

  // 1. Inspect existing indexes (treat non-existent collection / NamespaceNotFound code 26 as empty)
  let existingIndexes: RawMongoIndexInfo[] = [];
  try {
    existingIndexes = (await targetModel.collection.indexes()) as RawMongoIndexInfo[];
  } catch (err: unknown) {
    const details = extractMongoErrorDetails(err);
    const isNamespaceMissing =
      details.code === 26 ||
      details.codeName === 'NamespaceNotFound' ||
      details.message.includes('ns does not exist');
    if (!isNamespaceMissing) {
      throw new Error(
        `[${collectionName}] Failed to inspect existing indexes: ${details.message}`
      );
    }
    existingIndexes = [];
  }

  // 2. Compare existing indexes against expected schema indexes for key/option conflicts
  const expectedSpecs = targetModel.schema.indexes();
  for (const [expectedKey, expectedOpts] of expectedSpecs) {
    const expectedName =
      typeof expectedOpts.name === 'string' && expectedOpts.name.trim()
        ? expectedOpts.name
        : buildDefaultIndexName(expectedKey);

    for (const existing of existingIndexes) {
      if (existing.name === '_id_') continue;

      const sameKeys = indexKeysEqual(existing.key, expectedKey);
      const sameName = existing.name === expectedName;

      if (sameKeys) {
        const mismatchReasons: string[] = [];
        if (Boolean(existing.unique) !== Boolean(expectedOpts.unique)) {
          mismatchReasons.push(
            `unique (existing=${Boolean(existing.unique)}, expected=${Boolean(expectedOpts.unique)})`
          );
        }
        if (Boolean(existing.sparse) !== Boolean(expectedOpts.sparse)) {
          mismatchReasons.push(
            `sparse (existing=${Boolean(existing.sparse)}, expected=${Boolean(expectedOpts.sparse)})`
          );
        }
        const existingExpire =
          typeof existing.expireAfterSeconds === 'number' ? existing.expireAfterSeconds : undefined;
        const expectedExpire =
          typeof expectedOpts.expireAfterSeconds === 'number'
            ? expectedOpts.expireAfterSeconds
            : undefined;
        if (existingExpire !== expectedExpire) {
          mismatchReasons.push(
            `expireAfterSeconds (existing=${String(existingExpire)}, expected=${String(expectedExpire)})`
          );
        }
        if (
          stableJson(existing.partialFilterExpression ?? null) !==
          stableJson(expectedOpts.partialFilterExpression ?? null)
        ) {
          mismatchReasons.push('partialFilterExpression differs');
        }
        if (
          typeof expectedOpts.name === 'string' &&
          expectedOpts.name.trim() &&
          existing.name !== expectedOpts.name
        ) {
          mismatchReasons.push(
            `name (existing=${String(existing.name)}, expected=${expectedOpts.name})`
          );
        }

        if (mismatchReasons.length > 0) {
          throw new Error(
            `[IndexOptionsConflict] Collection "${collectionName}" index "${String(existing.name || expectedName)}" on ${JSON.stringify(expectedKey)} conflicts with expected schema options: ${mismatchReasons.join('; ')}. Inspect and resolve manually without data loss before retrying.`
          );
        }
      } else if (sameName) {
        throw new Error(
          `[IndexKeySpecsConflict] Collection "${collectionName}" already has index named "${expectedName}" on ${JSON.stringify(existing.key)} instead of expected ${JSON.stringify(expectedKey)}. Inspect and resolve manually before retrying.`
        );
      }
    }
  }

  // 3. Read-only duplicate pre-check on the unique key field (never deletes documents)
  const duplicates = await targetModel.aggregate([
    { $group: { _id: `$${uniqueField}`, count: { $sum: 1 } } },
    { $match: { count: { $gt: 1 } } },
    { $limit: 5 },
  ]);

  if (duplicates.length > 0) {
    throw new Error(
      `Cannot create unique index on ${collectionName}.${uniqueField}: found ${duplicates.length}+ duplicate group(s) (sample key=${String(duplicates[0]?._id)}). Resolve duplicates manually before retrying; no documents were deleted.`
    );
  }

  if (dryRun) {
    const missingNames = expectedSpecs
      .map(([k, o]) =>
        typeof o.name === 'string' && o.name.trim() ? o.name : buildDefaultIndexName(k)
      )
      .filter((expectedName, idx) => {
        const [expectedKey] = expectedSpecs[idx];
        return !existingIndexes.some(
          (ex) => ex.name === expectedName || indexKeysEqual(ex.key, expectedKey)
        );
      });
    console.log(
      `[dry-run][006] ${collectionName}: existing=${existingIndexes.length}, duplicates(${uniqueField})=0, pendingCreate=${missingNames.length > 0 ? missingNames.join(', ') : 'none'}`
    );
    return;
  }

  // 4. Create indexes sequentially using standard Atlas free-tier createIndexes()
  try {
    await targetModel.createIndexes();
  } catch (err: unknown) {
    const details = extractMongoErrorDetails(err);
    if (details.code === 11000 || details.message.includes('E11000')) {
      throw new Error(
        `Duplicate key error (E11000) creating unique index on ${collectionName}.${uniqueField}: ${details.message}. Resolve duplicate documents manually; no documents were deleted.`
      );
    }
    if (
      details.code === 85 ||
      details.code === 86 ||
      details.codeName === 'IndexOptionsConflict' ||
      details.codeName === 'IndexKeySpecsConflict' ||
      details.message.includes('IndexOptionsConflict') ||
      details.message.includes('IndexKeySpecsConflict')
    ) {
      throw new Error(
        `Index conflict (${details.codeName || details.code || 'IndexOptionsConflict'}) on ${collectionName}: ${details.message}. Inspect db.${collectionName}.getIndexes() before retrying.`
      );
    }
    throw new Error(`[${collectionName}] createIndexes() failed: ${details.message}`);
  }
}

async function executeStep006(dryRun: boolean): Promise<void> {
  const [{ VerificationToken }, { OtpVerification }, { ConsumedToken }, { RateLimit }] =
    await Promise.all([
      import('@/models/VerificationToken'),
      import('@/models/OtpVerification'),
      import('@/models/ConsumedToken'),
      import('@/models/RateLimit'),
    ]);

  const targets: SecurityIndexTarget[] = [
    {
      collectionName: 'verificationtokens',
      uniqueField: 'tokenHash',
      model: VerificationToken as unknown as SecurityIndexTarget['model'],
    },
    {
      collectionName: 'otpverifications',
      uniqueField: 'phone',
      model: OtpVerification as unknown as SecurityIndexTarget['model'],
    },
    {
      collectionName: 'consumedtokens',
      uniqueField: 'jti',
      model: ConsumedToken as unknown as SecurityIndexTarget['model'],
    },
    {
      collectionName: 'ratelimits',
      uniqueField: 'key',
      model: RateLimit as unknown as SecurityIndexTarget['model'],
    },
  ];

  for (const target of targets) {
    await runStep006ForTarget(target, dryRun);
  }
}

/**
 * Internal built-in migrations registry (private — executable handlers must run via runMigrations()).
 */
const internalMigrationRegistry: InternalMigrationStep[] = [
  {
    name: '001_create_compound_indexes',
    description: 'Ensure all compound and text indexes across Product, Order, and Review collections',
    up: async () => {
      const { Product, Order, Review, User, Coupon } = await import('@/models');
      await Promise.all([
        Product.createIndexes(),
        Order.createIndexes(),
        Review.createIndexes(),
        User.createIndexes(),
        Coupon.createIndexes(),
      ]);
    },
  },
  {
    name: '002_normalize_pakistani_phone_numbers',
    description: 'Format all customer phone numbers to international Pakistani standard (+923XXXXXXXXX)',
    up: async () => {
      const { User } = await import('@/models');
      const users = await User.find({ phone: { $regex: /^03/ } });
      for (const u of users) {
        if (u.phone.startsWith('03')) {
          u.phone = `+92${u.phone.slice(1)}`;
          await u.save();
        }
      }
    },
  },
  {
    name: '003_recalculate_product_stocks',
    description: 'Safely audit and reconcile variant stock consistency without overwriting authoritative inventory',
    up: async () => {
      const { Product } = await import('@/models');
      const products = await Product.find({ 'variants.0': { $exists: true } });
      for (const p of products) {
        const variantSum = p.variants.reduce((sum, v) => sum + (v.stock || 0), 0);
        // SAFETY GUARD: NEVER overwrite authoritative Product.stock with stale higher variant sums!
        // 1. If product is completely sold out from customer orders (stock === 0), ensure variants reflect 0:
        if (p.stock === 0 && variantSum > 0) {
          for (const v of p.variants) {
            v.stock = 0;
          }
          await p.save();
        }
        // 2. If parent stock was decremented by orders (p.stock < variantSum), preserve p.stock as truth.
        // Do NOT overwrite p.stock with stale variantSum, and do NOT invent historical size distributions.
      }
    },
  },
  {
    name: '004_create_tracking_ttl_index',
    description: 'Ensure TTL and compound indexes for TrackingAttempt collection',
    up: async () => {
      const { TrackingAttempt } = await import('@/models/TrackingAttempt');
      await TrackingAttempt.createIndexes();
    },
  },
  {
    name: '005_create_order_idempotency_index',
    description:
      'Verify and create Q7 unique partial index on Order.idempotencyKey ({ $type: "string" }) with read-only duplicate/empty/non-string preflight (never drops existing conflicting index)',
    up: async () => {
      await executeOrderStringPartialUniqueStep('idempotencyKey', 'idempotencyKey_1', '005', false);
    },
    dryRun: async () => {
      await executeOrderStringPartialUniqueStep('idempotencyKey', 'idempotencyKey_1', '005', true);
    },
  },
  /* ==========================================================================
     Step 006 README — Security Token & Rate-Limit Unique / TTL Indexes
     ==========================================================================
     (a) Exact commands to run safely (without running unrecorded steps 001-005):
         1. Dry-run (read-only conflict & duplicate checks; writes no lock/ledger):
            npx tsx scripts/run-migrations.ts --step=006_create_security_token_and_rate_limit_indexes --dry-run --expected-db=<dbName> --expected-host=<host>
         2. Apply Step 006 only:
            npx tsx scripts/run-migrations.ts --step=006_create_security_token_and_rate_limit_indexes --confirm-production --expected-db=<dbName> --expected-host=<host>

     (b) Dev/Staging Cleanup Note (DO NOT automate in Step 006):
         Databases previously created with Mongoose `autoIndex: true` may already
         contain redundant single-field indexes on `verificationtokens`:
           - `userId_1`   (covered by `userId_1_purpose_1_usedAt_1`)
           - `email_1`    (covered by `email_1_purpose_1_createdAt_-1`)
           - `purpose_1`  (low-cardinality, unused standalone)
         They are harmless for correctness and are NOT dropped by Step 006.
         If you want to reduce write overhead on dev/staging, drop them manually
         in mongosh (OPTIONAL):
           db.verificationtokens.dropIndex('userId_1')
           db.verificationtokens.dropIndex('email_1')
           db.verificationtokens.dropIndex('purpose_1')
     ========================================================================== */
  {
    name: '006_create_security_token_and_rate_limit_indexes',
    description:
      'Sequentially verify and create unique, TTL, and compound indexes for verificationtokens, otpverifications, consumedtokens, and ratelimits',
    up: async () => {
      await executeStep006(false);
    },
    dryRun: async () => {
      await executeStep006(true);
    },
  },
  /* ==========================================================================
     Step 007 README — Rider Ledger Unique, Partial & Reporting Indexes
     ==========================================================================
     Additive only: never drops/renames indexes and never deletes/alters records.
     No destructive down() handler is registered.

     Always pass NODE_ENV=production so lib/db/connect.ts keeps autoIndex: false
     during dry-runs and explicit migrations:
       1. Dry-run (read-only conflict & compound duplicate checks; no writes):
          NODE_ENV=production npx tsx scripts/run-migrations.ts --step=007_create_rider_ledger_indexes --dry-run --expected-db=<dbName> --expected-host=<host>
       2. Apply Step 007 only:
          NODE_ENV=production npx tsx scripts/run-migrations.ts --step=007_create_rider_ledger_indexes --confirm-production --expected-db=<dbName> --expected-host=<host>
     ========================================================================== */
  {
    name: '007_create_rider_ledger_indexes',
    description:
      'Verify and create unique, partial, and reporting indexes for rider_ledger_entries (additive only; no drops or data mutations)',
    up: async () => {
      await executeStep007(false);
    },
    dryRun: async () => {
      await executeStep007(true);
    },
  },
  /* ==========================================================================
     Step 008 — Order verificationToken Q7 Unique Partial Index
     ==========================================================================
     Additive only: never drops/renames conflicting indexes and never modifies docs.
     Rejects duplicate string values, empty/whitespace strings, and non-strings.
     ========================================================================== */
  {
    name: '008_create_order_verification_token_partial_index',
    description:
      'Verify and create Q7 unique partial index on Order.verificationToken ({ $type: "string" }) with read-only duplicate/empty/non-string preflight (never drops existing conflicting index)',
    up: async () => {
      await executeOrderStringPartialUniqueStep(
        'verificationToken',
        'verificationToken_1',
        '008',
        false
      );
    },
    dryRun: async () => {
      await executeOrderStringPartialUniqueStep(
        'verificationToken',
        'verificationToken_1',
        '008',
        true
      );
    },
  },
  /* ==========================================================================
     Step 009 — DeliveryAssignment Active Unique Partial Index
     ==========================================================================
     Additive only: enforces at most one active assignment per orderId via
     { orderId: 1 } unique partial index where { isActive: true }, plus
     supporting { orderId: 1, isActive: 1 } lookup index.
     Read-only preflight checks duplicate active orderIds (including legacy
     records with unset isActive), non-boolean isActive values, and orphan
     orderId/partnerId references. Never drops indexes or modifies documents.
     ========================================================================== */
  {
    name: '009_create_delivery_assignment_active_unique_index',
    description:
      'Additively verify and create orderId_active_unique partial index (isActive: true) and orderId_1_isActive_1 index on deliveryassignments with read-only orphan and duplicate preflight',
    up: async () => {
      await executeStep009(false);
    },
    dryRun: async () => {
      await executeStep009(true);
    },
  },
  /* ==========================================================================
     Step 010 — CouponUsage usageSlot Partial Unique Indexes
     ==========================================================================
     Additive only: creates ONLY the three partial unique usageSlot indexes on
     couponusages matching models/CouponUsage.ts. Never calls createIndexes(),
     never drops/renames/rebuilds existing indexes, and never prints PII.
     Run only via explicit step selection:
       1. Dry-run:
          NODE_ENV=production npx tsx scripts/run-migrations.ts --step=010_create_coupon_usage_slot_indexes --dry-run --expected-db=<dbName> --expected-host=<host>
       2. Apply:
          NODE_ENV=production npx tsx scripts/run-migrations.ts --step=010_create_coupon_usage_slot_indexes --confirm-production --expected-db=<dbName> --expected-host=<host>
     ========================================================================== */
  {
    name: '010_create_coupon_usage_slot_indexes',
    description:
      'Additively verify and create the three partial unique usageSlot indexes on couponusages (userId, guestEmail, guestPhone) with read-only duplicate and null/empty identity preflight',
    up: async () => {
      await executeStep010(false);
    },
    dryRun: async () => {
      await executeStep010(true);
    },
  },
];

/**
 * Public immutable, non-executable migration registry metadata.
 * All execution must go through runMigrations() so targeting, confirmation,
 * locking, heartbeat, and ledger protections cannot be bypassed.
 */
export const migrationRegistry: readonly MigrationStepMetadata[] = Object.freeze(
  internalMigrationRegistry.map((step) =>
    Object.freeze({
      name: step.name,
      description: step.description,
      hasDryRun: typeof step.dryRun === 'function',
      hasDown: typeof step.down === 'function',
    })
  )
);

function normalizeCollationSpec(collation: unknown): string {
  if (!collation || typeof collation !== 'object' || Array.isArray(collation)) {
    return stableJson({ locale: 'simple' });
  }
  const normalized: Record<string, unknown> = { ...(collation as Record<string, unknown>) };
  delete normalized.version;
  const keys = Object.keys(normalized);
  if (keys.length === 0 || (keys.length === 1 && normalized.locale === 'simple')) {
    return stableJson({ locale: 'simple' });
  }
  return stableJson(normalized);
}

function checkIndexSpecConflicts(
  collectionName: string,
  existingIndexes: RawMongoIndexInfo[],
  expectedSpecs: Array<[Record<string, unknown>, Record<string, unknown>]>
): void {
  for (const [expectedKey, expectedOpts] of expectedSpecs) {
    const expectedName =
      typeof expectedOpts.name === 'string' && expectedOpts.name.trim()
        ? expectedOpts.name
        : buildDefaultIndexName(expectedKey);

    for (const existing of existingIndexes) {
      if (existing.name === '_id_') continue;

      const sameKeys = indexKeysEqual(existing.key, expectedKey);
      const sameName = existing.name === expectedName;

      if (sameKeys) {
        const mismatchReasons: string[] = [];
        if (Boolean(existing.unique) !== Boolean(expectedOpts.unique)) {
          mismatchReasons.push(
            `unique (existing=${Boolean(existing.unique)}, expected=${Boolean(expectedOpts.unique)})`
          );
        }
        if (Boolean(existing.sparse) !== Boolean(expectedOpts.sparse)) {
          mismatchReasons.push(
            `sparse (existing=${Boolean(existing.sparse)}, expected=${Boolean(expectedOpts.sparse)})`
          );
        }
        const existingExpire =
          typeof existing.expireAfterSeconds === 'number' ? existing.expireAfterSeconds : undefined;
        const expectedExpire =
          typeof expectedOpts.expireAfterSeconds === 'number'
            ? expectedOpts.expireAfterSeconds
            : undefined;
        if (existingExpire !== expectedExpire) {
          mismatchReasons.push(
            `expireAfterSeconds (existing=${String(existingExpire)}, expected=${String(expectedExpire)})`
          );
        }
        if (
          stableJson(existing.partialFilterExpression ?? null) !==
          stableJson(expectedOpts.partialFilterExpression ?? null)
        ) {
          mismatchReasons.push('partialFilterExpression differs');
        }
        const existingCollation = normalizeCollationSpec(existing.collation);
        const expectedCollation = normalizeCollationSpec(expectedOpts.collation);
        if (existingCollation !== expectedCollation) {
          mismatchReasons.push(
            `collation (existing=${existingCollation}, expected=${expectedCollation})`
          );
        }
        if (
          typeof expectedOpts.name === 'string' &&
          expectedOpts.name.trim() &&
          existing.name !== expectedOpts.name
        ) {
          mismatchReasons.push(
            `name (existing=${String(existing.name)}, expected=${expectedOpts.name})`
          );
        }

        if (mismatchReasons.length > 0) {
          throw new Error(
            `[IndexOptionsConflict] Collection "${collectionName}" index "${String(existing.name || expectedName)}" on ${JSON.stringify(expectedKey)} conflicts with expected schema options: ${mismatchReasons.join('; ')}. Existing index was NOT dropped; inspect and resolve manually before retrying.`
          );
        }
      } else if (sameName) {
        throw new Error(
          `[IndexKeySpecsConflict] Collection "${collectionName}" already has index named "${expectedName}" on ${JSON.stringify(existing.key)} instead of expected ${JSON.stringify(expectedKey)}. Existing index was NOT dropped; inspect and resolve manually before retrying.`
        );
      }
    }
  }
}

async function listExistingIndexesSafe(
  collectionName: string,
  collection: { indexes: () => Promise<unknown[]> }
): Promise<RawMongoIndexInfo[]> {
  try {
    return (await collection.indexes()) as RawMongoIndexInfo[];
  } catch (err: unknown) {
    const details = extractMongoErrorDetails(err);
    const isNamespaceMissing =
      details.code === 26 ||
      details.codeName === 'NamespaceNotFound' ||
      details.message.includes('ns does not exist');
    if (!isNamespaceMissing) {
      throw new Error(
        `[${collectionName}] Failed to inspect existing indexes: ${sanitizeMigrationErrorMessage(details.message)}`
      );
    }
    return [];
  }
}

async function checkCollectionDefaultCollation(
  collectionName: string,
  collection: {
    db?: {
      listCollections?: (
        filter?: Record<string, unknown>,
        options?: Record<string, unknown>
      ) => { toArray: () => Promise<Array<{ options?: { collation?: unknown } }>> };
    };
    conn?: {
      db?: {
        listCollections?: (
          filter?: Record<string, unknown>,
          options?: Record<string, unknown>
        ) => { toArray: () => Promise<Array<{ options?: { collation?: unknown } }>> };
      };
    };
  }
): Promise<void> {
  const dbHandle =
    typeof collection.db?.listCollections === 'function'
      ? collection.db
      : typeof collection.conn?.db?.listCollections === 'function'
        ? collection.conn.db
        : undefined;
  const listCollections = dbHandle?.listCollections;
  if (!dbHandle || typeof listCollections !== 'function') {
    throw new Error(
      `[010] [${collectionName}] Failed to inspect collection metadata for default collation (db.listCollections unavailable). No documents or indexes were modified.`
    );
  }

  let collectionInfos: Array<{ options?: { collation?: unknown } }> = [];
  try {
    collectionInfos = await listCollections
      .call(dbHandle, { name: collectionName }, { nameOnly: false })
      .toArray();
  } catch (err: unknown) {
    const details = extractMongoErrorDetails(err);
    const isNamespaceMissing =
      details.code === 26 ||
      details.codeName === 'NamespaceNotFound' ||
      details.message.includes('ns does not exist');
    if (!isNamespaceMissing) {
      throw new Error(
        `[010] [${collectionName}] Failed to inspect collection default collation: ${sanitizeMigrationErrorMessage(details.message)}`
      );
    }
    collectionInfos = [];
  }

  if (collectionInfos.length === 0) {
    return;
  }

  const rawOptions = collectionInfos[0]?.options;
  if (
    rawOptions !== undefined &&
    (rawOptions === null || typeof rawOptions !== 'object' || Array.isArray(rawOptions))
  ) {
    throw new Error(
      `[IndexOptionsConflict] [010] Collection "${collectionName}" returned malformed options metadata while checking default collation. Existing collection and indexes were NOT modified or dropped.`
    );
  }
  const defaultCollation = normalizeCollationSpec(rawOptions?.collation);
  const simpleCollation = stableJson({ locale: 'simple' });
  if (defaultCollation !== simpleCollation) {
    throw new Error(
      `[IndexOptionsConflict] [010] Collection "${collectionName}" has non-simple default collation ${defaultCollation} (expected ${simpleCollation}). Step 010 will not create usageSlot indexes under non-simple string collation semantics. Existing collection and indexes were NOT modified or dropped.`
    );
  }
}

async function executeOrderStringPartialUniqueStep(
  fieldName: 'idempotencyKey' | 'verificationToken',
  indexName: string,
  stepTag: string,
  dryRun: boolean
): Promise<void> {
  const { Order } = await import('@/models/Order');
  const collectionName = Order.collection.collectionName || 'orders';

  const expectedKey: Record<string, unknown> = { [fieldName]: 1 };
  const expectedOpts: Record<string, unknown> = {
    unique: true,
    partialFilterExpression: { [fieldName]: { $type: 'string' } },
    name: indexName,
  };

  // 1. Inspect existing indexes and fail closed on conflicts (never drop existing index)
  const existingIndexes = await listExistingIndexesSafe(collectionName, Order.collection);
  checkIndexSpecConflicts(collectionName, existingIndexes, [[expectedKey, expectedOpts]]);

  const alreadyExists = existingIndexes.some(
    (ex) => ex.name === indexName && indexKeysEqual(ex.key, expectedKey)
  );

  // 2. Read-only preflight audit (missing/null, empty/whitespace, non-strings, duplicate strings)
  const [missingOrNullCount, emptyOrWhitespaceCount, nonStringCount, duplicates] =
    await Promise.all([
      Order.countDocuments({
        $or: [{ [fieldName]: { $exists: false } }, { [fieldName]: null }],
      }),
      Order.countDocuments({
        [fieldName]: { $type: 'string', $regex: /^\s*$/ },
      }),
      Order.countDocuments({
        [fieldName]: { $exists: true, $ne: null, $not: { $type: 'string' } },
      }),
      Order.aggregate<{ _id: string; count: number }>([
        { $match: { [fieldName]: { $type: 'string' } } },
        { $group: { _id: `$${fieldName}`, count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 5 },
      ]),
    ]);

  if (emptyOrWhitespaceCount > 0) {
    throw new Error(
      `[${stepTag}] Cannot ensure Q7 unique partial index "${indexName}" on ${collectionName}.${fieldName}: found ${emptyOrWhitespaceCount} empty or whitespace-only string value(s). Clean up manually before retrying; no documents were modified.`
    );
  }
  if (nonStringCount > 0) {
    throw new Error(
      `[${stepTag}] Cannot ensure Q7 unique partial index "${indexName}" on ${collectionName}.${fieldName}: found ${nonStringCount} non-string non-null value(s). Clean up manually before retrying; no documents were modified.`
    );
  }
  if (duplicates.length > 0) {
    throw new Error(
      `[${stepTag}] Cannot ensure Q7 unique partial index "${indexName}" on ${collectionName}.${fieldName}: found ${duplicates.length}+ duplicate string group(s) (sample count=${duplicates[0]?.count ?? 0}). Resolve duplicates manually before retrying; no documents were deleted or modified.`
    );
  }

  if (dryRun) {
    console.log(
      `[dry-run][${stepTag}] ${collectionName}.${fieldName}: existing=${existingIndexes.length}, missingOrNull=${missingOrNullCount}, emptyOrWhitespace=0, nonString=0, duplicateGroups=0, pendingCreate=${alreadyExists ? 'none' : indexName}`
    );
    return;
  }

  if (alreadyExists) {
    return;
  }

  try {
    await Order.collection.createIndex(
      { [fieldName]: 1 },
      {
        unique: true,
        partialFilterExpression: { [fieldName]: { $type: 'string' } },
        name: indexName,
      }
    );
  } catch (err: unknown) {
    const details = extractMongoErrorDetails(err);
    if (details.code === 11000 || details.message.includes('E11000')) {
      throw new Error(
        `[${stepTag}] Duplicate key error (E11000) creating "${indexName}" on ${collectionName}.${fieldName}: ${details.message}. Resolve duplicate documents manually; no documents were deleted.`
      );
    }
    if (
      details.code === 85 ||
      details.code === 86 ||
      details.codeName === 'IndexOptionsConflict' ||
      details.codeName === 'IndexKeySpecsConflict' ||
      details.message.includes('IndexOptionsConflict') ||
      details.message.includes('IndexKeySpecsConflict')
    ) {
      throw new Error(
        `[${stepTag}] Index conflict (${details.codeName || details.code || 'IndexOptionsConflict'}) on ${collectionName}.${fieldName}: ${details.message}. Inspect db.${collectionName}.getIndexes() before retrying.`
      );
    }
    throw new Error(`[${stepTag}][${collectionName}] createIndex("${indexName}") failed: ${details.message}`);
  }
}

async function executeStep009(dryRun: boolean): Promise<void> {
  const [{ DeliveryAssignment }, { Order }, { DeliveryPartner }] = await Promise.all([
    import('@/models/DeliveryAssignment'),
    import('@/models/Order'),
    import('@/models/DeliveryPartner'),
  ]);

  const collectionName = DeliveryAssignment.collection.collectionName || 'deliveryassignments';
  const ordersCollectionName = Order.collection.collectionName || 'orders';
  const partnersCollectionName = DeliveryPartner.collection.collectionName || 'deliverypartners';

  const expectedSpecs: Array<[Record<string, unknown>, Record<string, unknown>]> = [
    [
      { orderId: 1 },
      {
        unique: true,
        partialFilterExpression: { isActive: true },
        name: 'orderId_active_unique',
      },
    ],
    [
      { orderId: 1, isActive: 1 },
      {
        name: 'orderId_1_isActive_1',
      },
    ],
  ];

  // 1. Inspect existing indexes and fail closed on conflicts (never drop existing index)
  const existingIndexes = await listExistingIndexesSafe(
    collectionName,
    DeliveryAssignment.collection
  );
  checkIndexSpecConflicts(collectionName, existingIndexes, expectedSpecs);

  // 2. Read-only lifecycle & integrity preflight checks
  const [
    totalCount,
    activeTrueCount,
    legacyUnsetCount,
    inactiveFalseCount,
    nonBooleanIsActiveCount,
    duplicateActiveOrders,
    orphanOrderRefs,
    orphanPartnerRefs,
  ] = await Promise.all([
    DeliveryAssignment.countDocuments({}),
    DeliveryAssignment.countDocuments({ isActive: true }),
    DeliveryAssignment.countDocuments({ isActive: { $exists: false } }),
    DeliveryAssignment.countDocuments({ isActive: false }),
    DeliveryAssignment.countDocuments({ isActive: { $exists: true, $not: { $type: 'bool' } } }),
    DeliveryAssignment.aggregate<{ _id: unknown; count: number }>([
      { $match: { isActive: { $ne: false } } },
      { $group: { _id: '$orderId', count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 5 },
    ]),
    DeliveryAssignment.aggregate<{ _id: unknown; orderId: unknown }>([
      {
        $lookup: {
          from: ordersCollectionName,
          localField: 'orderId',
          foreignField: '_id',
          as: '_orderRef',
        },
      },
      { $match: { _orderRef: { $size: 0 } } },
      { $project: { _id: 1, orderId: 1 } },
      { $limit: 5 },
    ]),
    DeliveryAssignment.aggregate<{ _id: unknown; partnerId: unknown }>([
      {
        $lookup: {
          from: partnersCollectionName,
          localField: 'partnerId',
          foreignField: '_id',
          as: '_partnerRef',
        },
      },
      { $match: { _partnerRef: { $size: 0 } } },
      { $project: { _id: 1, partnerId: 1 } },
      { $limit: 5 },
    ]),
  ]);

  if (nonBooleanIsActiveCount > 0) {
    throw new Error(
      `[009] Cannot create active unique index on ${collectionName}: found ${nonBooleanIsActiveCount} document(s) with non-boolean isActive values. Inspect and clean up manually before retrying; no documents were modified.`
    );
  }
  if (duplicateActiveOrders.length > 0) {
    throw new Error(
      `[009] Cannot create "orderId_active_unique" on ${collectionName}: found ${duplicateActiveOrders.length}+ orderId group(s) with multiple active/legacy assignments (sample orderId=${String(duplicateActiveOrders[0]?._id)}, count=${duplicateActiveOrders[0]?.count ?? 0}). Resolve duplicate active assignments manually before retrying; no documents were modified.`
    );
  }
  if (orphanOrderRefs.length > 0) {
    throw new Error(
      `[009] Preflight failed for ${collectionName}: found ${orphanOrderRefs.length}+ assignment(s) referencing missing orderId in ${ordersCollectionName} (sample assignmentId=${String(orphanOrderRefs[0]?._id)}). Inspect manually before retrying; no documents were deleted or modified.`
    );
  }
  if (orphanPartnerRefs.length > 0) {
    throw new Error(
      `[009] Preflight failed for ${collectionName}: found ${orphanPartnerRefs.length}+ assignment(s) referencing missing partnerId in ${partnersCollectionName} (sample assignmentId=${String(orphanPartnerRefs[0]?._id)}). Inspect manually before retrying; no documents were deleted or modified.`
    );
  }

  const missingSpecs = expectedSpecs.filter(([expectedKey, expectedOpts]) => {
    const expectedName = String(expectedOpts.name);
    return !existingIndexes.some(
      (ex) => ex.name === expectedName && indexKeysEqual(ex.key, expectedKey)
    );
  });

  if (dryRun) {
    const pendingNames = missingSpecs.map(([, opts]) => String(opts.name));
    console.log(
      `[dry-run][009] ${collectionName}: total=${totalCount}, activeTrue=${activeTrueCount}, legacyUnset=${legacyUnsetCount}, inactiveFalse=${inactiveFalseCount}, nonBooleanIsActive=0, duplicateActiveOrderGroups=0, orphanOrders=0, orphanPartners=0, pendingCreate=${pendingNames.length > 0 ? pendingNames.join(', ') : 'none'}`
    );
    return;
  }

  for (const [key, opts] of missingSpecs) {
    const indexName = String(opts.name);
    try {
      await DeliveryAssignment.collection.createIndex(
        key as Record<string, 1 | -1>,
        opts as Parameters<typeof DeliveryAssignment.collection.createIndex>[1]
      );
    } catch (err: unknown) {
      const details = extractMongoErrorDetails(err);
      if (details.code === 11000 || details.message.includes('E11000')) {
        throw new Error(
          `[009] Duplicate key error (E11000) creating "${indexName}" on ${collectionName}: ${details.message}. Resolve duplicate active assignments manually; no documents were modified.`
        );
      }
      if (
        details.code === 85 ||
        details.code === 86 ||
        details.codeName === 'IndexOptionsConflict' ||
        details.codeName === 'IndexKeySpecsConflict' ||
        details.message.includes('IndexOptionsConflict') ||
        details.message.includes('IndexKeySpecsConflict')
      ) {
        throw new Error(
          `[009] Index conflict (${details.codeName || details.code || 'IndexOptionsConflict'}) on ${collectionName}: ${details.message}. Inspect db.${collectionName}.getIndexes() before retrying.`
        );
      }
      throw new Error(`[009][${collectionName}] createIndex("${indexName}") failed: ${details.message}`);
    }
  }
}

function redactMongoDuplicateKeyValue(rawMessage: string): string {
  // MongoDB emits `dup key: { ... }` at the end of E11000 errors.
  // Redact to end-of-message so nested braces, literal '}', or truncated payloads cannot leak PII.
  return rawMessage.replace(/dup key:\s*\{[\s\S]*$/i, 'dup key: [redacted]');
}

function sanitizeMigrationErrorMessage(rawMessage: string): string {
  return redactMongoUris(redactMongoDuplicateKeyValue(rawMessage));
}

function formatSafeObjectIdForLog(value: unknown): string {
  if (
    value &&
    typeof value === 'object' &&
    '_bsontype' in value &&
    (value as { _bsontype?: unknown })._bsontype === 'ObjectId'
  ) {
    return String(value);
  }
  if (typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value)) {
    return value;
  }
  return '(non-ObjectId)';
}

async function executeStep010(dryRun: boolean): Promise<void> {
  const { CouponUsage } = await import('@/models/CouponUsage');
  const collectionName = CouponUsage.collection.collectionName || 'couponusages';

  const targetSpecs: Array<{
    identityField: 'userId' | 'guestEmail' | 'guestPhone';
    name: string;
    key: Record<string, 1>;
    partialFilterExpression: Record<string, unknown>;
  }> = [
    {
      identityField: 'userId',
      name: 'couponId_1_userId_1_usageSlot_1',
      key: { couponId: 1, userId: 1, usageSlot: 1 },
      partialFilterExpression: {
        userId: { $exists: true },
        usageSlot: { $type: 'number' },
      },
    },
    {
      identityField: 'guestEmail',
      name: 'couponId_1_guestEmail_1_usageSlot_1',
      key: { couponId: 1, guestEmail: 1, usageSlot: 1 },
      partialFilterExpression: {
        guestEmail: { $exists: true },
        usageSlot: { $type: 'number' },
      },
    },
    {
      identityField: 'guestPhone',
      name: 'couponId_1_guestPhone_1_usageSlot_1',
      key: { couponId: 1, guestPhone: 1, usageSlot: 1 },
      partialFilterExpression: {
        guestPhone: { $exists: true },
        usageSlot: { $type: 'number' },
      },
    },
  ];

  // Omit explicit name in conflict spec so a semantically identical index under a custom
  // name is treated as already satisfied, while name collisions on different keys fail closed.
  const conflictCheckSpecs: Array<[Record<string, unknown>, Record<string, unknown>]> =
    targetSpecs.map((spec) => [
      spec.key,
      {
        unique: true,
        partialFilterExpression: spec.partialFilterExpression,
      },
    ]);

  // 1. Inspect collection default collation and existing indexes (never drop/rename)
  await checkCollectionDefaultCollation(collectionName, CouponUsage.collection);
  const existingIndexes = await listExistingIndexesSafe(collectionName, CouponUsage.collection);
  checkIndexSpecConflicts(collectionName, existingIndexes, conflictCheckSpecs);

  // 2. Read-only legacy & integrity counts (never prints emails, phones, or raw identity/key values)
  type CouponUsageCountFilter = Parameters<typeof CouponUsage.countDocuments>[0];
  const numericUsageSlotCondition = { $type: 'number' };
  let totalCount = 0;
  let legacyWithoutSlotCount = 0;
  let invalidCouponIdWithSlotCount = 0;
  let invalidOrderIdCount = 0;
  let nullUserIdWithSlotCount = 0;
  let nullOrEmptyEmailWithSlotCount = 0;
  let nullOrEmptyPhoneWithSlotCount = 0;
  let invalidNumericUsageSlotCount = 0;
  let missingAllIdentitiesWithSlotCount = 0;

  try {
    [
      totalCount,
      legacyWithoutSlotCount,
      invalidCouponIdWithSlotCount,
      invalidOrderIdCount,
      nullUserIdWithSlotCount,
      nullOrEmptyEmailWithSlotCount,
      nullOrEmptyPhoneWithSlotCount,
      invalidNumericUsageSlotCount,
      missingAllIdentitiesWithSlotCount,
    ] = await Promise.all([
      CouponUsage.countDocuments({}),
      CouponUsage.countDocuments({
        $or: [
          { usageSlot: { $exists: false } },
          { usageSlot: null },
          { usageSlot: { $not: numericUsageSlotCondition } },
        ],
      } as unknown as CouponUsageCountFilter),
      CouponUsage.countDocuments({
        usageSlot: numericUsageSlotCondition,
        $or: [
          { couponId: { $exists: false } },
          { $expr: { $ne: [{ $type: '$couponId' }, 'objectId'] } },
        ],
      } as unknown as CouponUsageCountFilter),
      CouponUsage.countDocuments({
        $or: [
          { orderId: { $exists: false } },
          { $expr: { $ne: [{ $type: '$orderId' }, 'objectId'] } },
        ],
      } as unknown as CouponUsageCountFilter),
      CouponUsage.countDocuments({
        usageSlot: numericUsageSlotCondition,
        userId: { $exists: true },
        $expr: { $ne: [{ $type: '$userId' }, 'objectId'] },
      } as unknown as CouponUsageCountFilter),
      CouponUsage.countDocuments({
        usageSlot: numericUsageSlotCondition,
        guestEmail: { $exists: true },
        $expr: {
          $cond: {
            if: { $eq: [{ $type: '$guestEmail' }, 'string'] },
            then: { $regexMatch: { input: '$guestEmail', regex: /^\s*$/ } },
            else: true,
          },
        },
      } as unknown as CouponUsageCountFilter),
      CouponUsage.countDocuments({
        usageSlot: numericUsageSlotCondition,
        guestPhone: { $exists: true },
        $expr: {
          $cond: {
            if: { $eq: [{ $type: '$guestPhone' }, 'string'] },
            then: { $regexMatch: { input: '$guestPhone', regex: /^\s*$/ } },
            else: true,
          },
        },
      } as unknown as CouponUsageCountFilter),
      CouponUsage.countDocuments({
        usageSlot: numericUsageSlotCondition,
        $expr: {
          $cond: {
            if: { $isNumber: '$usageSlot' },
            then: {
              $not: {
                $and: [
                  { $gte: ['$usageSlot', 1] },
                  { $lt: ['$usageSlot', Infinity] },
                  { $eq: [{ $trunc: ['$usageSlot', 0] }, '$usageSlot'] },
                ],
              },
            },
            else: true,
          },
        },
      } as unknown as CouponUsageCountFilter),
      CouponUsage.countDocuments({
        usageSlot: numericUsageSlotCondition,
        userId: { $exists: false },
        guestEmail: { $exists: false },
        guestPhone: { $exists: false },
      } as unknown as CouponUsageCountFilter),
    ]);
  } catch (err: unknown) {
    const details = extractMongoErrorDetails(err);
    throw new Error(
      `[010] [${collectionName}] Preflight integrity count failed: ${sanitizeMigrationErrorMessage(details.message)}`
    );
  }

  if (invalidCouponIdWithSlotCount > 0) {
    throw new Error(
      `[010] Cannot create usageSlot partial unique indexes on ${collectionName}: found ${invalidCouponIdWithSlotCount} record(s) with missing/null/non-ObjectId/array couponId and numeric usageSlot. Clean up manually before retrying; no documents or indexes were modified.`
    );
  }
  if (nullUserIdWithSlotCount > 0) {
    throw new Error(
      `[010] Cannot create usageSlot partial unique indexes on ${collectionName}: found ${nullUserIdWithSlotCount} record(s) with non-scalar/null/non-ObjectId userId and numeric usageSlot. Clean up manually before retrying; no documents or indexes were modified.`
    );
  }
  if (nullOrEmptyEmailWithSlotCount > 0) {
    throw new Error(
      `[010] Cannot create usageSlot partial unique indexes on ${collectionName}: found ${nullOrEmptyEmailWithSlotCount} record(s) with null/empty/non-string/array guestEmail and numeric usageSlot. Clean up manually before retrying; no documents or indexes were modified.`
    );
  }
  if (nullOrEmptyPhoneWithSlotCount > 0) {
    throw new Error(
      `[010] Cannot create usageSlot partial unique indexes on ${collectionName}: found ${nullOrEmptyPhoneWithSlotCount} record(s) with null/empty/non-string/array guestPhone and numeric usageSlot. Clean up manually before retrying; no documents or indexes were modified.`
    );
  }
  if (invalidNumericUsageSlotCount > 0) {
    throw new Error(
      `[010] Cannot create usageSlot partial unique indexes on ${collectionName}: found ${invalidNumericUsageSlotCount} record(s) with invalid numeric usageSlot (must be a scalar finite integer >= 1). Clean up manually before retrying; no documents or indexes were modified.`
    );
  }
  if (missingAllIdentitiesWithSlotCount > 0) {
    throw new Error(
      `[010] Cannot create usageSlot partial unique indexes on ${collectionName}: found ${missingAllIdentitiesWithSlotCount} record(s) with numeric usageSlot and no valid identity (at least one of scalar userId, guestEmail, or guestPhone is required). Clean up manually before retrying; no documents or indexes were modified.`
    );
  }

  // 3. Read-only duplicate preflight matching exact partialFilterExpression per index
  for (const spec of targetSpecs) {
    let duplicates: Array<{
      _id: { couponId?: unknown; usageSlot?: unknown };
      count: number;
    }> = [];
    try {
      duplicates = await CouponUsage.aggregate<{
        _id: { couponId?: unknown; usageSlot?: unknown };
        count: number;
      }>([
        { $match: spec.partialFilterExpression },
        {
          $group: {
            _id: {
              couponId: '$couponId',
              identity: `$${spec.identityField}`,
              usageSlot: '$usageSlot',
            },
            count: { $sum: 1 },
          },
        },
        { $match: { count: { $gt: 1 } } },
        {
          $project: {
            _id: {
              couponId: '$_id.couponId',
              usageSlot: '$_id.usageSlot',
            },
            count: 1,
          },
        },
        { $limit: 5 },
      ]);
    } catch (err: unknown) {
      const details = extractMongoErrorDetails(err);
      throw new Error(
        `[010] [${collectionName}] Preflight duplicate check failed for "${spec.name}": ${sanitizeMigrationErrorMessage(details.message)}`
      );
    }

    if (duplicates.length > 0) {
      const sample = duplicates[0];
      const safeCouponId = formatSafeObjectIdForLog(sample?._id?.couponId);
      throw new Error(
        `[010] Cannot create "${spec.name}" on ${collectionName}: found ${duplicates.length}+ duplicate (${spec.identityField}) group(s) matching the partial filter (sample couponId=${safeCouponId}, usageSlot=${String(sample?._id?.usageSlot ?? 'unknown')}, count=${sample?.count ?? 0}). Resolve duplicates manually before retrying; no documents or indexes were modified.`
      );
    }
  }

  if (invalidOrderIdCount > 0 && !dryRun) {
    console.warn(
      `[010][warning] ${collectionName}: found ${invalidOrderIdCount} record(s) with missing/null/non-ObjectId/array orderId (schema-integrity warning only; does not block usageSlot indexes).`
    );
  }

  const existingTargetNames: string[] = [];
  const missingSpecs: typeof targetSpecs = [];
  for (const spec of targetSpecs) {
    const matchingExisting = existingIndexes.find((ex) => indexKeysEqual(ex.key, spec.key));
    if (matchingExisting) {
      existingTargetNames.push(matchingExisting.name || spec.name);
    } else {
      missingSpecs.push(spec);
    }
  }

  if (dryRun) {
    const pendingNames = missingSpecs.map((s) => s.name);
    console.log(
      `[dry-run][010] ${collectionName}: total=${totalCount}, legacyWithoutNumericSlot=${legacyWithoutSlotCount}, duplicates=0, invalidCouponIdWithSlot=0, invalidOrderIdCount=${invalidOrderIdCount}, nullOrEmptyIdentityAnomalies=0, invalidNumericSlots=0, missingIdentityWithSlot=0, existingTargetIndexes=${existingTargetNames.length > 0 ? existingTargetNames.join(', ') : 'none'}, pendingCreate=${pendingNames.length > 0 ? pendingNames.join(', ') : 'none'}`
    );
    return;
  }

  if (missingSpecs.length === 0) {
    return;
  }

  // 4. Create ONLY the missing usageSlot indexes sequentially (never call CouponUsage.createIndexes())
  for (const spec of missingSpecs) {
    try {
      await CouponUsage.collection.createIndex(spec.key, {
        unique: true,
        partialFilterExpression: spec.partialFilterExpression,
        name: spec.name,
      });
    } catch (err: unknown) {
      const details = extractMongoErrorDetails(err);
      const safeMessage = sanitizeMigrationErrorMessage(details.message);
      if (details.code === 11000 || details.message.includes('E11000')) {
        throw new Error(
          `[010] Duplicate key error (E11000) creating "${spec.name}" on ${collectionName}: ${safeMessage}. Resolve duplicate documents manually before retrying; no documents were deleted.`
        );
      }
      if (
        details.code === 85 ||
        details.code === 86 ||
        details.codeName === 'IndexOptionsConflict' ||
        details.codeName === 'IndexKeySpecsConflict' ||
        details.message.includes('IndexOptionsConflict') ||
        details.message.includes('IndexKeySpecsConflict')
      ) {
        throw new Error(
          `[010] Index conflict (${details.codeName || details.code || 'IndexOptionsConflict'}) creating "${spec.name}" on ${collectionName}: ${safeMessage}. Inspect db.${collectionName}.getIndexes() before retrying.`
        );
      }
      throw new Error(`[010][${collectionName}] createIndex("${spec.name}") failed: ${safeMessage}`);
    }
  }
}

interface CompoundUniqueCheckSpec {
  indexName: string;
  match?: Record<string, unknown>;
  groupId: Record<string, string>;
}

async function executeStep007(dryRun: boolean): Promise<void> {
  const collectionName = 'rider_ledger_entries';
  const { RiderLedgerEntry } = await import('@/models/RiderLedgerEntry');

  // 1. Inspect existing indexes (treat non-existent collection / NamespaceNotFound code 26 as empty)
  let existingIndexes: RawMongoIndexInfo[] = [];
  try {
    existingIndexes = (await RiderLedgerEntry.collection.indexes()) as RawMongoIndexInfo[];
  } catch (err: unknown) {
    const details = extractMongoErrorDetails(err);
    const isNamespaceMissing =
      details.code === 26 ||
      details.codeName === 'NamespaceNotFound' ||
      details.message.includes('ns does not exist');
    if (!isNamespaceMissing) {
      throw new Error(
        `[${collectionName}] Failed to inspect existing indexes: ${details.message}`
      );
    }
    existingIndexes = [];
  }

  // 2. Compare existing indexes against expected schema indexes for key/option conflicts
  const expectedSpecs = RiderLedgerEntry.schema.indexes();
  for (const [expectedKey, expectedOpts] of expectedSpecs) {
    const expectedName =
      typeof expectedOpts.name === 'string' && expectedOpts.name.trim()
        ? expectedOpts.name
        : buildDefaultIndexName(expectedKey);

    for (const existing of existingIndexes) {
      if (existing.name === '_id_') continue;

      const sameKeys = indexKeysEqual(existing.key, expectedKey);
      const sameName = existing.name === expectedName;

      if (sameKeys) {
        const mismatchReasons: string[] = [];
        if (Boolean(existing.unique) !== Boolean(expectedOpts.unique)) {
          mismatchReasons.push(
            `unique (existing=${Boolean(existing.unique)}, expected=${Boolean(expectedOpts.unique)})`
          );
        }
        if (Boolean(existing.sparse) !== Boolean(expectedOpts.sparse)) {
          mismatchReasons.push(
            `sparse (existing=${Boolean(existing.sparse)}, expected=${Boolean(expectedOpts.sparse)})`
          );
        }
        const existingExpire =
          typeof existing.expireAfterSeconds === 'number' ? existing.expireAfterSeconds : undefined;
        const expectedExpire =
          typeof expectedOpts.expireAfterSeconds === 'number'
            ? expectedOpts.expireAfterSeconds
            : undefined;
        if (existingExpire !== expectedExpire) {
          mismatchReasons.push(
            `expireAfterSeconds (existing=${String(existingExpire)}, expected=${String(expectedExpire)})`
          );
        }
        if (
          stableJson(existing.partialFilterExpression ?? null) !==
          stableJson(expectedOpts.partialFilterExpression ?? null)
        ) {
          mismatchReasons.push('partialFilterExpression differs');
        }
        if (
          typeof expectedOpts.name === 'string' &&
          expectedOpts.name.trim() &&
          existing.name !== expectedOpts.name
        ) {
          mismatchReasons.push(
            `name (existing=${String(existing.name)}, expected=${expectedOpts.name})`
          );
        }

        if (mismatchReasons.length > 0) {
          throw new Error(
            `[IndexOptionsConflict] Collection "${collectionName}" index "${String(existing.name || expectedName)}" on ${JSON.stringify(expectedKey)} conflicts with expected schema options: ${mismatchReasons.join('; ')}. Inspect and resolve manually without data loss before retrying.`
          );
        }
      } else if (sameName) {
        throw new Error(
          `[IndexKeySpecsConflict] Collection "${collectionName}" already has index named "${expectedName}" on ${JSON.stringify(existing.key)} instead of expected ${JSON.stringify(expectedKey)}. Inspect and resolve manually before retrying.`
        );
      }
    }
  }

  // 3. Read-only compound duplicate pre-checks matching each unique index's exact partial filter
  const uniqueChecks: CompoundUniqueCheckSpec[] = [
    {
      indexName: 'partner_idempotency_unique',
      groupId: { partnerId: '$partnerId', idempotencyKey: '$idempotencyKey' },
    },
    {
      indexName: 'assignment_delivery_commission_unique',
      match: {
        assignmentId: { $type: 'objectId' },
        entryType: 'delivery_commission',
      },
      groupId: { assignmentId: '$assignmentId', entryType: '$entryType' },
    },
    {
      indexName: 'assignment_cod_collected_unique',
      match: {
        assignmentId: { $type: 'objectId' },
        entryType: 'cod_collected',
      },
      groupId: { entryType: '$entryType', assignmentId: '$assignmentId' },
    },
    {
      indexName: 'reverses_entry_unique',
      match: {
        reversesEntryId: { $type: 'objectId' },
        entryType: 'reversal',
      },
      groupId: { reversesEntryId: '$reversesEntryId' },
    },
    {
      indexName: 'partner_bucket_opening_unique',
      match: {
        entryType: 'opening_balance',
      },
      groupId: { partnerId: '$partnerId', bucket: '$bucket' },
    },
  ];

  for (const check of uniqueChecks) {
    const pipeline: PipelineStage[] = [
      ...(check.match ? [{ $match: check.match }] : []),
      { $group: { _id: check.groupId, count: { $sum: 1 } } },
      { $match: { count: { $gt: 1 } } },
      { $limit: 5 },
    ];

    const duplicates = await RiderLedgerEntry.aggregate<{ _id: unknown; count: number }>(pipeline);
    if (duplicates.length > 0) {
      throw new Error(
        `Cannot create unique index "${check.indexName}" on ${collectionName}: found ${duplicates.length}+ duplicate group(s) (sample key=${JSON.stringify(duplicates[0]?._id)}). Resolve duplicates manually before retrying; no documents were deleted or modified.`
      );
    }
  }

  if (dryRun) {
    const missingNames = expectedSpecs
      .map(([k, o]) =>
        typeof o.name === 'string' && o.name.trim() ? o.name : buildDefaultIndexName(k)
      )
      .filter((expectedName, idx) => {
        const [expectedKey] = expectedSpecs[idx];
        return !existingIndexes.some(
          (ex) => ex.name === expectedName || indexKeysEqual(ex.key, expectedKey)
        );
      });
    console.log(
      `[dry-run][007] ${collectionName}: existing=${existingIndexes.length}, duplicateGroups=0, pendingCreate=${missingNames.length > 0 ? missingNames.join(', ') : 'none'}`
    );
    return;
  }

  // 4. Create indexes additively using standard createIndexes() (no drops, no renames)
  try {
    await RiderLedgerEntry.createIndexes();
  } catch (err: unknown) {
    const details = extractMongoErrorDetails(err);
    if (details.code === 11000 || details.message.includes('E11000')) {
      throw new Error(
        `Duplicate key error (E11000) creating unique index on ${collectionName}: ${details.message}. Resolve duplicate documents manually; no documents were deleted.`
      );
    }
    if (
      details.code === 85 ||
      details.code === 86 ||
      details.codeName === 'IndexOptionsConflict' ||
      details.codeName === 'IndexKeySpecsConflict' ||
      details.message.includes('IndexOptionsConflict') ||
      details.message.includes('IndexKeySpecsConflict')
    ) {
      throw new Error(
        `Index conflict (${details.codeName || details.code || 'IndexOptionsConflict'}) on ${collectionName}: ${details.message}. Inspect db.${collectionName}.getIndexes() before retrying.`
      );
    }
    throw new Error(`[${collectionName}] createIndexes() failed: ${details.message}`);
  }
}

/**
 * Migration execution options
 */
export interface RunMigrationsOptions {
  onlyStep?: string;
  runAll?: boolean;
  dryRun?: boolean;
  confirmProduction?: boolean;
  expectedDb?: string;
  expectedHost?: string;
}

/**
 * Migration execution result summary
 */
export interface MigrationReport {
  totalRegistered: number;
  alreadyApplied: number;
  newlyApplied: string[];
  currentBatch: number;
  success: boolean;
  errors?: string[];
  dryRun?: boolean;
  onlyStep?: string;
  pendingSteps?: string[];
}

/**
 * Supervised Heartbeat for distributed lock lease renewal.
 * Tracks in-flight operations, prevents overlapping, and ensures safe teardown.
 */
export class HeartbeatSupervisor {
  private inFlightRenewal: Promise<void> | null = null;
  private isStopping = false;
  private failure: Error | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly ownerId: string,
    private readonly lockModel: Model<IMigrationLock>,
    private readonly intervalMs: number
  ) {}

  start() {
    this.timer = setInterval(() => {
      // Trigger renewal only if no renewal is in flight and we aren't stopping
      if (!this.inFlightRenewal && !this.isStopping) {
        this.inFlightRenewal = this.renew().finally(() => {
          this.inFlightRenewal = null;
        });
      }
    }, this.intervalMs);
  }

  async stop() {
    this.isStopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    // Await any renewal already in progress to prevent racing with lock release
    if (this.inFlightRenewal) {
      await this.inFlightRenewal;
    }
  }

  get health() {
    return {
      ok: !this.failure,
      error: this.failure,
    };
  }

  private async renew() {
    try {
      const renewal = await this.lockModel.findOneAndUpdate(
        { _id: 'migration_lock', ownerId: this.ownerId, isLocked: true },
        { $set: { lockedAt: new Date() } },
        { new: true }
      );
      if (!renewal) {
        throw new Error('Lock lease renewal failed: Ownership lost or lock released externally.');
      }
    } catch (err: unknown) {
      const safeMsg = sanitizeMigrationErrorMessage(
        err instanceof Error ? err.message : String(err)
      );
      this.failure = new Error(safeMsg);
      if (this.timer) {
        clearInterval(this.timer);
        this.timer = null;
      }
    }
  }
}

/**
 * Internal runner that performs the migrations.
 * Must be wrapped in a lock by the caller.
 */
async function runMigrationsInternal(
  ownerId: string,
  supervisor: HeartbeatSupervisor,
  onlyStep?: string
): Promise<MigrationReport> {
  let executed: IMigrationRecord[];
  try {
    executed = await MigrationRecord.find().sort({ appliedAt: 1 }).lean();
  } catch (err: unknown) {
    const safeMsg = sanitizeMigrationErrorMessage(err instanceof Error ? err.message : String(err));
    throw new Error(`Failed to read migration ledger: ${safeMsg}`);
  }
  const executedNames = new Set(executed.map((m) => m.name));

  const maxBatch = executed.reduce((max, m) => Math.max(max, m.batch), 0);
  const nextBatch = maxBatch + 1;

  const newlyApplied: string[] = [];
  const errors: string[] = [];

  for (const step of internalMigrationRegistry) {
    if (onlyStep && step.name !== onlyStep) {
      continue;
    }

    if (!executedNames.has(step.name)) {
      // 1. Verify health and ownership before starting step
      const status = supervisor.health;
      if (!status.ok) {
        const safeErr = sanitizeMigrationErrorMessage(status.error?.message ?? 'unknown heartbeat error');
        throw new Error(`Migration heartbeat failed before ${step.name}: ${safeErr}`);
      }

      let currentLock: IMigrationLock | null;
      try {
        currentLock = await MigrationLock.findOne({ _id: 'migration_lock', ownerId });
      } catch (err: unknown) {
        const safeMsg = sanitizeMigrationErrorMessage(err instanceof Error ? err.message : String(err));
        throw new Error(`Failed to verify migration lock before ${step.name}: ${safeMsg}`);
      }
      if (!currentLock || !currentLock.isLocked) {
        throw new Error(`Migration ownership lost for ${ownerId} before ${step.name}. Aborting.`);
      }

      const startTime = Date.now();
      try {
        // NOTE: If step.up() performs a long-running DB operation (e.g. createIndexes), 
        // it cannot be cancelled mid-flight. We rely on the post-execution guard to halt.
        await step.up();
        
        // 2. Re-verify health and ownership after execution but before ledger commit
        const postStatus = supervisor.health;
        if (!postStatus.ok) {
          throw new Error(`Heartbeat failure during ${step.name}. Halting to prevent integrity risk.`);
        }

        let finalCheck: IMigrationLock | null;
        try {
          finalCheck = await MigrationLock.findOne({ _id: 'migration_lock', ownerId });
        } catch (err: unknown) {
          const safeMsg = sanitizeMigrationErrorMessage(
            err instanceof Error ? err.message : String(err)
          );
          throw new Error(`Failed to verify migration lock after ${step.name}: ${safeMsg}`);
        }
        if (!finalCheck || !finalCheck.isLocked) {
          throw new Error(`Lock lost during ${step.name}. Migration record for this step will not be written.`);
        }

        const durationMs = Date.now() - startTime;
        await MigrationRecord.create({
          name: step.name,
          batch: nextBatch,
          durationMs,
        });
        newlyApplied.push(step.name);
      } catch (err: unknown) {
        const msg = sanitizeMigrationErrorMessage(
          err instanceof Error ? err.message : String(err)
        );
        errors.push(`Failed in ${step.name}: ${msg}`);
        break; // Stop running further migrations on failure
      }
    }
  }

  return {
    totalRegistered: internalMigrationRegistry.length,
    alreadyApplied: executed.length,
    newlyApplied,
    currentBatch: newlyApplied.length > 0 ? nextBatch : maxBatch,
    success: errors.length === 0,
    errors: errors.length > 0 ? errors : undefined,
    ...(onlyStep ? { onlyStep } : {}),
  };
}

/**
 * Executes pending database migrations sequentially with a distributed lock and supervised heartbeat.
 * Supports optional `onlyStep` (runs only that registered step) and `dryRun` (read-only: writes no lock or ledger).
 */
export function validateMigrationOptions(options?: RunMigrationsOptions): {
  onlyStep?: string;
  runAll: boolean;
  dryRun: boolean;
  confirmProduction: boolean;
  expectedDb?: string;
  expectedHost?: string;
} {
  const onlyStep = options?.onlyStep?.trim() || undefined;
  const runAll = Boolean(options?.runAll);
  const dryRun = Boolean(options?.dryRun);
  const confirmProduction = options?.confirmProduction === true;
  const expectedDb = options?.expectedDb?.trim() || undefined;
  const expectedHost = options?.expectedHost?.trim() || undefined;

  if (!onlyStep && !runAll) {
    throw new Error(
      'Explicit migration selection required: pass --step=<name> or --all (bare invocations fail closed).'
    );
  }
  if (onlyStep && runAll) {
    throw new Error('Cannot combine --step=<name> and --all in the same invocation.');
  }
  if (onlyStep && !internalMigrationRegistry.some((step) => step.name === onlyStep)) {
    throw new Error(`Unknown migration step "${onlyStep}".`);
  }
  if (expectedHost) {
    normalizeExpectedHostList(expectedHost);
  }

  if (!expectedDb || !expectedHost) {
    throw new Error(
      'Strict migration execution blocked (fail-closed): both --expected-db=<dbName> and --expected-host=<host> are required regardless of NODE_ENV.'
    );
  }

  if (!dryRun && !confirmProduction) {
    throw new Error(
      'Migration apply blocked (fail-closed): non-dry-run migration execution requires --confirm-production (confirmProduction: true) regardless of NODE_ENV, in addition to --expected-db=<dbName> and --expected-host=<host>.'
    );
  }

  return { onlyStep, runAll, dryRun, confirmProduction, expectedDb, expectedHost };
}

/**
 * Executes pending database migrations sequentially with a distributed lock and supervised heartbeat.
 * Requires explicit `onlyStep` or `runAll: true`. Always connects with `autoIndex: false`.
 * Enforces fail-closed guard (`expectedDb` + `expectedHost`, plus `confirmProduction` for all non-dry-run applies) regardless of NODE_ENV.
 */
export async function runMigrations(options?: RunMigrationsOptions): Promise<MigrationReport> {
  const { onlyStep, dryRun, expectedDb, expectedHost } = validateMigrationOptions(options);

  // Require explicit MONGODB_URI and MONGODB_DB_NAME (never fall back to shoes_app_db)
  // before attempting any connection, lock acquisition, ledger access, or index operation.
  const { uri: configuredUri, dbName: configuredDbName } = resolveStrictMongoConfig();

  // If --expected-db is provided (including during --dry-run), verify it matches the
  // configured database name before opening any database connection.
  if (expectedDb && expectedDb !== configuredDbName) {
    throw new Error(
      `Migration aborted: configured MONGODB_DB_NAME "${configuredDbName}" does not match --expected-db="${expectedDb}".`
    );
  }

  // If --expected-host is provided (always required in production dry-run and apply),
  // verify complete normalized host-set equality before opening any database connection.
  if (expectedHost) {
    verifyExpectedMongoHost(configuredUri, expectedHost);
  }

  const conn = await connectToDatabase({
    autoIndex: false,
    requireExplicitConfig: true,
    expectedHost,
  });
  if (!conn || mongoose.connection.readyState !== 1) {
    throw new Error(
      'Migration aborted: database connection could not be established (fail-closed).'
    );
  }

  // Verify the connected database name matches MONGODB_DB_NAME (and --expected-db when set)
  // in both dry-run and apply modes.
  const connectedDbName = mongoose.connection.name;
  if (expectedDb && (!connectedDbName || connectedDbName !== expectedDb)) {
    await disconnectFromDatabase().catch(() => undefined);
    throw new Error(
      `Migration aborted: connected database "${connectedDbName || '(unknown)'}" does not match --expected-db="${expectedDb}".`
    );
  }
  if (!connectedDbName || connectedDbName !== configuredDbName) {
    await disconnectFromDatabase().catch(() => undefined);
    throw new Error(
      `Migration aborted: connected database "${connectedDbName || '(unknown)'}" does not match configured MONGODB_DB_NAME "${configuredDbName}".`
    );
  }

  if (dryRun) {
    let executed: IMigrationRecord[];
    try {
      executed = await MigrationRecord.find().sort({ appliedAt: 1 }).lean();
    } catch (err: unknown) {
      const safeMsg = sanitizeMigrationErrorMessage(err instanceof Error ? err.message : String(err));
      throw new Error(`Failed to read migration ledger during dry-run: ${safeMsg}`);
    }
    const executedNames = new Set(executed.map((m) => m.name));
    const maxBatch = executed.reduce((max, m) => Math.max(max, m.batch), 0);

    const pendingSteps: string[] = [];
    const errors: string[] = [];

    for (const step of internalMigrationRegistry) {
      if (onlyStep && step.name !== onlyStep) {
        continue;
      }
      if (executedNames.has(step.name)) {
        continue;
      }
      pendingSteps.push(step.name);
      if (step.dryRun) {
        try {
          await step.dryRun();
        } catch (err: unknown) {
          const msg = sanitizeMigrationErrorMessage(
            err instanceof Error ? err.message : String(err)
          );
          errors.push(`Dry-run failed in ${step.name}: ${msg}`);
          break;
        }
      }
    }

    return {
      totalRegistered: internalMigrationRegistry.length,
      alreadyApplied: executed.length,
      newlyApplied: [],
      pendingSteps,
      currentBatch: maxBatch,
      success: errors.length === 0,
      errors: errors.length > 0 ? errors : undefined,
      dryRun: true,
      ...(onlyStep ? { onlyStep } : {}),
    };
  }

  const ownerId = randomUUID();
  const lockTimeout = 10 * 60 * 1000; // 10 minutes (lease duration)
  const heartbeatInterval = 2 * 60 * 1000; // 2 minutes (renewal frequency)

  // Attempt to acquire lock
  let lock: IMigrationLock | null;
  try {
    lock = await MigrationLock.findOneAndUpdate(
      {
        _id: 'migration_lock',
        $or: [
          { isLocked: false },
          { lockedAt: { $lt: new Date(Date.now() - lockTimeout) } }
        ]
      },
      {
        $set: {
          isLocked: true,
          lockedAt: new Date(),
          ownerId
        }
      },
      { upsert: true, new: true }
    );
  } catch (err: unknown) {
    const safeMsg = sanitizeMigrationErrorMessage(err instanceof Error ? err.message : String(err));
    throw new Error(`Failed to acquire migration lock: ${safeMsg}`);
  }

  if (!lock || lock.ownerId !== ownerId) {
    throw new Error('Migration in progress by another instance or lock could not be acquired.');
  }

  const supervisor = new HeartbeatSupervisor(ownerId, MigrationLock, heartbeatInterval);
  supervisor.start();

  try {
    return await runMigrationsInternal(ownerId, supervisor, onlyStep);
  } finally {
    // 1. Stop scheduling and await in-flight heartbeat renewals
    await supervisor.stop();
    
    // 2. Release lock only if we still own it (prevents release-race)
    try {
      await MigrationLock.updateOne(
        { _id: 'migration_lock', ownerId },
        { $set: { isLocked: false } }
      );
    } catch (err: unknown) {
      const safeMsg = sanitizeMigrationErrorMessage(err instanceof Error ? err.message : String(err));
      throw new Error(`Failed to release migration lock: ${safeMsg}`);
    }
  }
}
