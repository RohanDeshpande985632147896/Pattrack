/**
 * PATTRACK — REPEATABLE POSTGRESQL & SUPABASE INITIALIZATION / RESET RUNNER
 * ───────────────────────────────────────────────────────────────────────────
 * Executes:
 *   1. 01_schema_pattrack_pg.sql   (Extensions, 17 ENUMs, 43 tables, triggers, GiST)
 *   2. 02_reference_seeds_pg.sql   (9 RTO offices, 37 jurisdictions, 13 verified hospitals)
 *   3. 03_storage_and_rls_pg.sql   (4 private buckets + RLS across all 43 tables)
 *   4. verifyPgSchema.js           (Independent catalog, constraint, RLS & seed check)
 *
 * Usage:
 *   node scripts/postgres/initPgDb.js --apply
 *   node scripts/postgres/initPgDb.js --verify
 *   node scripts/postgres/initPgDb.js --reset-test   (strictly isolated test DB only)
 */

const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
const { verifyPostgreSqlCatalog } = require('./verifyPgSchema');

const SQL_DIR = __dirname;
const ALLOWED_TEST_DB = 'pattrack_pg_test';

function parseArgs(argv) {
  const args = new Set(argv);
  return {
    apply: args.has('--apply'),
    verify: args.has('--verify'),
    resetTest: args.has('--reset-test'),
    skipStorage: args.has('--skip-storage')
  };
}

function resolveConnectionString(isTest = false) {
  if (isTest) {
    const testUrl = (process.env.TEST_DATABASE_URL || '').trim();
    if (!testUrl) {
      throw new Error('Set TEST_DATABASE_URL pointing strictly to an isolated test DB (e.g. pattrack_pg_test).');
    }
    const dbName = testUrl.split('?')[0].split('/').pop();
    if (dbName !== ALLOWED_TEST_DB && !/test/i.test(dbName || '')) {
      throw new Error(`SAFETY ABORT: Refusing reset-test against non-test database "${dbName}".`);
    }
    return testUrl;
  }
  const url = (process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL || '').trim();
  if (!url) {
    throw new Error('Missing DIRECT_DATABASE_URL or DATABASE_URL in backend/.env.');
  }
  return url;
}

function createClient(connectionString) {
  const needsSsl = !/localhost|127\.0\.0\.1/i.test(connectionString);
  return new Client({
    connectionString,
    ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {})
  });
}

async function applySqlFiles(connectionString, { skipStorage = false, isIsolatedTest = false } = {}) {
  const client = createClient(connectionString);
  await client.connect();
  try {
    if (isIsolatedTest) {
      // Provision compatible Supabase `storage` & role stubs inside isolated local Postgres tests
      // so `03_storage_and_rls_pg.sql` runs verbatim without relaxing Supabase security.
      await client.query(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        END $$;
        CREATE SCHEMA IF NOT EXISTS extensions;
        CREATE SCHEMA IF NOT EXISTS storage;
        CREATE TABLE IF NOT EXISTS storage.buckets (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          public BOOLEAN NOT NULL DEFAULT FALSE,
          file_size_limit BIGINT,
          allowed_mime_types TEXT[]
        );
        CREATE TABLE IF NOT EXISTS storage.objects (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          bucket_id TEXT REFERENCES storage.buckets(id),
          name TEXT NOT NULL,
          owner UUID,
          created_at TIMESTAMPTZ DEFAULT NOW()
        );
        ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
      `);
    }

    const files = ['01_schema_pattrack_pg.sql', '02_reference_seeds_pg.sql'];
    if (!skipStorage) files.push('03_storage_and_rls_pg.sql');

    for (const fileName of files) {
      const fullPath = path.join(SQL_DIR, fileName);
      const sql = fs.readFileSync(fullPath, 'utf8');
      console.log(`[PG Init] Executing ${fileName}...`);
      await client.query(sql);
    }
  } finally {
    await client.end();
  }
}

async function resetIsolatedTestDatabase() {
  const testConnStr = resolveConnectionString(true);
  const client = createClient(testConnStr);
  await client.connect();
  try {
    console.log('[PG Test] Resetting isolated test schemas...');
    await client.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
    await client.query('GRANT ALL ON SCHEMA public TO CURRENT_USER;');
  } finally {
    await client.end();
  }
  await applySqlFiles(testConnStr, { isIsolatedTest: true });
  return verifyPostgreSqlCatalog(testConnStr);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.resetTest) {
    const verification = await resetIsolatedTestDatabase();
    console.log(JSON.stringify(verification, null, 2));
    if (!verification.ok) process.exit(1);
    return;
  }

  const connStr = resolveConnectionString(false);
  if (opts.apply) {
    await applySqlFiles(connStr, { skipStorage: opts.skipStorage, isIsolatedTest: false });
  }
  const verification = await verifyPostgreSqlCatalog(connStr);
  console.log(JSON.stringify(verification, null, 2));
  if (!verification.ok) process.exit(1);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('❌ PostgreSQL init error:', err.message);
    process.exit(1);
  });
}

module.exports = {
  applySqlFiles,
  resetIsolatedTestDatabase
};
