/**
 * PATTRACK — POSTGRESQL DATABASE INITIALIZATION ENTRYPOINT
 * ───────────────────────────────────────────────────────────────────────────
 * Delegates schema, PostGIS extensions, genuine Maharashtra RTO/hospital seeds,
 * and private Storage + RLS policy initialization to `scripts/postgres/initPgDb.js`
 * and verifies the live catalog via `scripts/postgres/verifyPgSchema.js`.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { applySqlFiles } = require('./postgres/initPgDb');
const { verifyPostgreSqlCatalog } = require('./postgres/verifyPgSchema');

async function initDatabase() {
  const connStr = (process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL || '').trim();
  if (!connStr) {
    throw new Error('Set DIRECT_DATABASE_URL or DATABASE_URL in backend/.env before running initDatabase.js.');
  }
  const isLocal = /localhost|127\.0\.0\.1/i.test(connStr);

  console.log('[DB Init] Applying authoritative PostgreSQL + PostGIS schema, genuine reference seeds, and RLS...');
  await applySqlFiles(connStr, { skipStorage: false, isIsolatedTest: isLocal });

  const verification = await verifyPostgreSqlCatalog(connStr);
  console.log(JSON.stringify(verification, null, 2));
  if (!verification.ok) {
    throw new Error(`PostgreSQL schema verification failed: ${verification.failures.join('; ')}`);
  }
  console.log('✅ PostgreSQL database initialized and verified successfully.');
}

if (require.main === module) {
  initDatabase().catch((err) => {
    console.error('❌ Database initialization error:', err.message);
    process.exit(1);
  });
}

module.exports = { initDatabase };
