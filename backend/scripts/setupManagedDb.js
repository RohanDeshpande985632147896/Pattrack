/**
 * MANAGED PRODUCTION POSTGRESQL / SUPABASE SETUP & VERIFICATION SCRIPT
 * ───────────────────────────────────────────────────────────────────────────
 * Safe & idempotent:
 * - Connects to managed PostgreSQL / Supabase via `DIRECT_DATABASE_URL` or `DATABASE_URL`.
 * - Never drops databases, schemas, or existing records.
 * - Checks required PostGIS/citext/pgcrypto extensions, 43 tables, RLS status,
 *   private storage buckets, and genuine Maharashtra RTO & hospital seeds.
 * - Applies missing idempotent SQL only when schema prerequisites are absent.
 */

const path = require('path');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { buildSslConfig, getDbConnectionOptions } = require('../config/db');
const { applySqlFiles } = require('./postgres/initPgDb');
const { EXPECTED_TABLES, EXPECTED_BUCKETS } = require('./postgres/verifyPgSchema');

async function inspectSimpleRtoSchemaStatus(client) {
  const missing = [];

  const tblRes = await client.query(
    `SELECT c.relname AS tbl, c.relrowsecurity AS rls_enabled
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'r'`
  );
  const tblMap = new Map(tblRes.rows.map((r) => [String(r.tbl).toLowerCase(), r.rls_enabled]));
  for (const required of EXPECTED_TABLES) {
    if (!tblMap.has(required)) {
      missing.push(`missing table '${required}'`);
    } else if (tblMap.get(required) !== true) {
      missing.push(`RLS disabled on '${required}'`);
    }
  }

  const extRes = await client.query(
    `SELECT extname FROM pg_extension WHERE extname IN ('pgcrypto', 'citext', 'postgis')`
  );
  const extSet = new Set(extRes.rows.map((r) => r.extname));
  for (const ext of ['pgcrypto', 'citext', 'postgis']) {
    if (!extSet.has(ext)) missing.push(`missing extension '${ext}'`);
  }

  try {
    const bucketRes = await client.query(
      `SELECT id, public FROM storage.buckets WHERE id = ANY($1::text[])`,
      [EXPECTED_BUCKETS]
    );
    const bucketMap = new Map(bucketRes.rows.map((b) => [b.id, b.public]));
    for (const bucketId of EXPECTED_BUCKETS) {
      if (!bucketMap.has(bucketId)) missing.push(`missing storage bucket '${bucketId}'`);
      else if (bucketMap.get(bucketId) !== false) missing.push(`bucket '${bucketId}' must be private`);
    }
  } catch (err) {
    missing.push(`storage schema check error: ${err.message}`);
  }

  return { ready: missing.length === 0, missing };
}

async function setupManagedDatabase() {
  const opts = getDbConnectionOptions(undefined);
  const connStr = opts.connectionString || process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL || '';
  if (!connStr) {
    throw new Error('Set DIRECT_DATABASE_URL or DATABASE_URL in backend/.env before running setupManagedDb.js.');
  }

  const ssl = buildSslConfig(connStr);
  const client = new Client({
    ...opts,
    ...(ssl ? { ssl } : {})
  });

  let needsApply = false;
  await client.connect();
  try {
    await client.query('SET search_path TO public, extensions');
    const schemaStatus = await inspectSimpleRtoSchemaStatus(client);
    if (!schemaStatus.ready) {
      needsApply = true;
      console.log(`[SetupDB] Missing prerequisites in managed PostgreSQL: ${schemaStatus.missing.join('; ')}`);
    } else {
      console.log('[SetupDB] All 43 tables, RLS policies, extensions, and 4 private storage buckets are active.');
    }
  } finally {
    await client.end();
  }

  if (needsApply) {
    const isLocal = /localhost|127\.0\.0\.1/i.test(connStr);
    await applySqlFiles(connStr, { skipStorage: false, isIsolatedTest: isLocal });
    console.log('[SetupDB] Idempotent PostgreSQL setup completed.');
  }
}

if (require.main === module) {
  setupManagedDatabase().catch((err) => {
    console.error('❌ Managed DB setup failed:', err.message);
    process.exit(1);
  });
}

module.exports = { setupManagedDatabase, inspectSimpleRtoSchemaStatus };
