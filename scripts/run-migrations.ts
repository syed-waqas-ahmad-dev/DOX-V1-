/**
 * @file scripts/run-migrations.ts
 * @description Standalone entry point for database migrations.
 */
import { runMigrations, type RunMigrationsOptions } from '../lib/db/migrate';
import {
  disconnectFromDatabase,
  normalizeExpectedHostList,
  redactMongoUris,
} from '../lib/db/connect';

const USAGE_TEXT =
  'Usage: npx tsx scripts/run-migrations.ts (--step=<name> | --all) [--dry-run] [--confirm-production] [--expected-db=<dbName>] [--expected-host=<host>]';

export function parseMigrationCliArgs(argv: string[]): RunMigrationsOptions {
  const options: RunMigrationsOptions = {};
  const seenFlags = new Set<string>();
  const markFlag = (flagName: string) => {
    if (seenFlags.has(flagName)) {
      throw new Error(`Duplicate CLI flag "${flagName}" is not allowed. ${USAGE_TEXT}`);
    }
    seenFlags.add(flagName);
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      markFlag('--dry-run');
      options.dryRun = true;
    } else if (arg === '--all') {
      markFlag('--all');
      options.runAll = true;
    } else if (arg === '--confirm-production') {
      markFlag('--confirm-production');
      options.confirmProduction = true;
    } else if (arg.startsWith('--expected-db=')) {
      markFlag('--expected-db');
      const value = arg.slice('--expected-db='.length).trim();
      if (!value) {
        throw new Error(`Missing value for --expected-db=<name>. ${USAGE_TEXT}`);
      }
      options.expectedDb = value;
    } else if (arg === '--expected-db') {
      markFlag('--expected-db');
      const next = argv[i + 1]?.trim();
      if (!next || next.startsWith('--')) {
        throw new Error(`Missing database name after --expected-db. ${USAGE_TEXT}`);
      }
      options.expectedDb = next;
      i++;
    } else if (arg.startsWith('--expected-host=')) {
      markFlag('--expected-host');
      const value = arg.slice('--expected-host='.length).trim();
      if (!value) {
        throw new Error(`Missing value for --expected-host=<host>. ${USAGE_TEXT}`);
      }
      normalizeExpectedHostList(value);
      options.expectedHost = value;
    } else if (arg === '--expected-host') {
      markFlag('--expected-host');
      const next = argv[i + 1]?.trim();
      if (!next || next.startsWith('--')) {
        throw new Error(`Missing host name after --expected-host. ${USAGE_TEXT}`);
      }
      normalizeExpectedHostList(next);
      options.expectedHost = next;
      i++;
    } else if (arg.startsWith('--step=')) {
      markFlag('--step');
      const value = arg.slice('--step='.length).trim();
      if (!value) {
        throw new Error(`Missing value for --step=<name>. ${USAGE_TEXT}`);
      }
      options.onlyStep = value;
    } else if (arg === '--step') {
      markFlag('--step');
      const next = argv[i + 1]?.trim();
      if (!next || next.startsWith('--')) {
        throw new Error(`Missing step name after --step. ${USAGE_TEXT}`);
      }
      options.onlyStep = next;
      i++;
    } else {
      throw new Error(`Unknown CLI argument "${arg}". ${USAGE_TEXT}`);
    }
  }

  if (!options.onlyStep && !options.runAll) {
    throw new Error(
      `Refusing to run without explicit migration target (bare invocation disabled). ${USAGE_TEXT}`
    );
  }
  if (options.onlyStep && options.runAll) {
    throw new Error(`Cannot combine --step=<name> and --all. ${USAGE_TEXT}`);
  }
  if (process.env.NODE_ENV === 'production') {
    if (options.dryRun) {
      if (!options.expectedDb || !options.expectedHost) {
        throw new Error(
          `Refusing to run dry-run in production without --expected-db=<dbName> and --expected-host=<host>. ${USAGE_TEXT}`
        );
      }
    } else if (!options.confirmProduction || !options.expectedDb || !options.expectedHost) {
      throw new Error(
        `Refusing to apply migrations in production without --confirm-production, --expected-db=<dbName>, and --expected-host=<host>. ${USAGE_TEXT}`
      );
    }
  }

  return options;
}

async function main() {
  console.log('🚀 Starting OX Shoes Pakistan Database Migrations...');

  try {
    const cliOptions = parseMigrationCliArgs(process.argv.slice(2));
    if (cliOptions.onlyStep) {
      console.log(`Target Step: ${cliOptions.onlyStep}`);
    } else if (cliOptions.runAll) {
      console.log('Target: ALL pending registered migrations');
    }
    if (cliOptions.dryRun) {
      console.log('Mode: DRY RUN (read-only; autoIndex: false; no lock or ledger writes)');
    }

    const report = await runMigrations(cliOptions);

    console.log('\n--- Migration Report ---');
    console.log(`Total Registered: ${report.totalRegistered}`);
    console.log(`Already Applied:  ${report.alreadyApplied}`);
    console.log(`Newly Applied:    ${report.newlyApplied.length}`);
    if (report.dryRun && report.pendingSteps) {
      console.log(
        `Pending (Dry-Run): ${report.pendingSteps.length > 0 ? report.pendingSteps.join(', ') : 'none'}`
      );
    }

    if (report.newlyApplied.length > 0) {
      console.log('Applied Migrations:', report.newlyApplied.join(', '));
    }

    if (report.success) {
      console.log('\n✅ Migrations completed successfully.');
      process.exitCode = 0;
    } else {
      console.error('\n❌ Migrations failed with errors:');
      report.errors?.forEach((err) => console.error(` - ${redactMongoUris(err)}`));
      process.exitCode = 1;
    }
  } catch (error: unknown) {
    console.error('\n💥 Critical Migration Failure:');
    console.error(redactMongoUris(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  } finally {
    try {
      console.log('🔌 Closing database connections...');
      await disconnectFromDatabase();
      console.log('👋 Teardown complete.');
    } catch (cleanupErr: unknown) {
      console.warn(
        '⚠️  Cleanup error during teardown:',
        redactMongoUris(cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr))
      );
    }
  }
}

const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1]?.includes('run-migrations');

if (isDirectExecution) {
  main().catch((err: unknown) => {
    console.error(
      'Unhandled process error:',
      redactMongoUris(err instanceof Error ? err.message : String(err))
    );
    process.exit(1);
  });
}
