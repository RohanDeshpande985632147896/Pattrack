/**
 * PATTRACK — IDEMPOTENT POSTGRESQL / SUPABASE MIGRATION RUNNER
 * ───────────────────────────────────────────────────────────────────────────
 * Replaces legacy MySQL `migration_*.sql` runner. Re-applies idempotent
 * PostgreSQL + PostGIS DDL, genuine reference seeds, and private storage / RLS
 * statements, then verifies the live catalog.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { applySqlFiles } = require('./postgres/initPgDb');
const { verifyPostgreSqlCatalog } = require('./postgres/verifyPgSchema');

async function runMigrations(targetConnectionString = null) {
  const connStr = (
    targetConnectionString ||
    process.env.DIRECT_DATABASE_URL ||
    process.env.DATABASE_URL ||
    ''
  ).trim();
  if (!connStr) {
    throw new Error('Set DIRECT_DATABASE_URL or DATABASE_URL in backend/.env before running migrations.');
  }

  const isLocal = /localhost|127\.0\.0\.1/i.test(connStr);
  console.log('[PG Migrate] Applying idempotent PostgreSQL + PostGIS schema, seeds, and RLS...');
  await applySqlFiles(connStr, { skipStorage: false, isIsolatedTest: isLocal });

  const verification = await verifyPostgreSqlCatalog(connStr);
  if (!verification.ok) {
    throw new Error(`Migration verification failed: ${verification.failures.join('; ')}`);
  }
  console.log('✅ PostgreSQL migrations and catalog checks passed.');
  return verification;
}

if (require.main === module) {
  runMigrations().catch((err) => {
    console.error('❌ PostgreSQL migration failed:', err.message);
    process.exit(1);
  });
}

module.exports = { runMigrations };
