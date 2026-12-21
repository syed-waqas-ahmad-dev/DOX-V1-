/**
 * @file scripts/run-migrations.ts
 * @description Standalone entry point for database migrations.
 */
import { runMigrations, type RunMigrationsOptions } from '../lib/db/migrate';
import { disconnectFromDatabase } from '../lib/db/connect';

function parseMigrationCliArgs(argv: string[]): RunMigrationsOptions {
  const options: RunMigrationsOptions = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg.startsWith('--step=')) {
      const value = arg.slice('--step='.length).trim();
      if (!value) {
        throw new Error('Missing value for --step=<name>.');
      }
      options.onlyStep = value;
    } else if (arg === '--step') {
      const next = argv[i + 1]?.trim();
      if (!next || next.startsWith('--')) {
        throw new Error('Missing step name after --step.');
      }
      options.onlyStep = next;
      i++;
    } else {
      throw new Error(
        `Unknown CLI argument "${arg}". Supported flags: --step=<name>, --dry-run`
      );
    }
  }

  return options;
}

async function main() {
  console.log('🚀 Starting OX Shoes Pakistan Database Migrations...');

  try {
    const cliOptions = parseMigrationCliArgs(process.argv.slice(2));
    const hasCustomOptions = Boolean(cliOptions.onlyStep || cliOptions.dryRun);
    if (cliOptions.onlyStep) {
      console.log(`Target Step: ${cliOptions.onlyStep}`);
    }
    if (cliOptions.dryRun) {
      console.log('Mode: DRY RUN (read-only; no lock or ledger writes)');
    }

    const report = hasCustomOptions ? await runMigrations(cliOptions) : await runMigrations();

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
      report.errors?.forEach((err) => console.error(` - ${err}`));
      process.exitCode = 1;
    }
  } catch (error: unknown) {
    console.error('\n💥 Critical Migration Failure:');
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  } finally {
    try {
      console.log('🔌 Closing database connections...');
      await disconnectFromDatabase();
      console.log('👋 Teardown complete.');
    } catch (cleanupErr) {
      console.warn('⚠️  Cleanup error during teardown:', cleanupErr);
    }
  }
}

main().catch((err) => {
  console.error('Unhandled process error:', err);
  process.exit(1);
});
