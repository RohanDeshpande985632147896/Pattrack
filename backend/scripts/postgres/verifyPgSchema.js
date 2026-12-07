/**
 * PATTRACK — INDEPENDENT POSTGRESQL / SUPABASE SCHEMA & STORAGE VERIFIER
 * ───────────────────────────────────────────────────────────────────────────
 * Queries `information_schema`, `pg_catalog`, PostGIS, and `storage.buckets`
 * directly against a target PostgreSQL / Supabase database (`DATABASE_URL` or
 * `DIRECT_DATABASE_URL`) and asserts all Phase A/B/C invariants.
 *
 * Read-only inspection ONLY — never mutates production records.
 */

const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });

const EXPECTED_TABLES = [
  'users', 'user_roles', 'refresh_tokens', 'user_sessions', 'password_reset_tokens', 'auth_audit_logs',
  'patients', 'medical_records', 'emergency_contacts', 'patient_addresses', 'patient_preferences',
  'consent_records', 'patient_documents',
  'rto_offices', 'rto_jurisdictions', 'rto_users', 'rto_email_verification_tokens',
  'rto_verification_documents', 'rto_approval_history', 'rto_access_logs',
  'platform_admins', 'platform_admin_sessions', 'platform_admin_audit_logs',
  'drivers', 'ambulances', 'driver_rto_assignments', 'driver_documents',
  'driver_verification_history', 'driver_locations',
  'hospitals', 'hospital_verification_records',
  'emergency_requests', 'emergency_dispatches', 'emergency_routes', 'road_clearance_requests',
  'rto_notifications', 'ambulance_live_tracking', 'location_history', 'request_status_history',
  'emergency_cancellations', 'trip_history',
  'notifications', 'secure_file_registry'
];

const EXPECTED_ENUMS = [
  'app_role', 'gender_type', 'ambulance_type_enum', 'driver_verification_status',
  'driver_document_status', 'rto_approval_status', 'rto_registration_source',
  'rto_document_verification_status', 'platform_admin_source', 'trauma_level_enum',
  'hospital_data_source', 'emergency_status_enum', 'jurisdiction_status_enum',
  'jurisdiction_confidence_enum', 'live_connection_state', 'road_clearance_status_enum',
  'rto_notification_delivery_status'
];

const EXPECTED_BUCKETS = [
  'patient-documents',
  'driver-documents',
  'rto-documents',
  'platform-admin-records'
];

async function verifyPostgreSqlCatalog(connectionString) {
  let Client;
  try {
    ({ Client } = require('pg'));
  } catch (err) {
    throw new Error(
      'Node package "pg" is not installed yet in backend/node_modules. Install it in Phase E before running verifyPgSchema.js.'
    );
  }

  const connStr = connectionString || process.env.DIRECT_DATABASE_URL || process.env.DATABASE_URL;
  if (!connStr) {
    throw new Error('Set DIRECT_DATABASE_URL or DATABASE_URL before running verifyPgSchema.js.');
  }

  const needsSsl = !/localhost|127\.0\.0\.1/i.test(connStr);
  const client = new Client({
    connectionString: connStr,
    ...(needsSsl ? { ssl: { rejectUnauthorized: false } } : {})
  });

  await client.connect();
  try {
    const extRes = await client.query(
      `SELECT extname, extversion FROM pg_extension WHERE extname IN ('pgcrypto', 'citext', 'postgis') ORDER BY extname`
    );
    const tblRes = await client.query(
      `SELECT c.relname AS table_name, c.relrowsecurity AS rls_enabled
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r'
       ORDER BY c.relname`
    );
    const enumRes = await client.query(
      `SELECT t.typname
       FROM pg_type t
       JOIN pg_namespace n ON n.oid = t.typnamespace
       WHERE t.typtype = 'e' AND n.nspname IN ('public', 'extensions')
       ORDER BY t.typname`
    );
    const fkRes = await client.query(
      `SELECT COUNT(*)::int AS fk_count
       FROM information_schema.table_constraints
       WHERE constraint_schema = 'public' AND constraint_type = 'FOREIGN KEY'`
    );
    const idxRes = await client.query(
      `SELECT COUNT(*)::int AS total_indexes,
              COUNT(*) FILTER (WHERE indexdef ILIKE '%USING gist%')::int AS gist_indexes
       FROM pg_indexes
       WHERE schemaname = 'public'`
    );
    const trgRes = await client.query(
      `SELECT COUNT(*)::int AS trigger_count
       FROM information_schema.triggers
       WHERE trigger_schema = 'public'`
    );
    const countsRes = await client.query(`
      SELECT
        (SELECT COUNT(*)::int FROM public.rto_offices WHERE is_active = TRUE AND is_verified = TRUE) AS rto_offices,
        (SELECT COUNT(*)::int FROM public.rto_jurisdictions WHERE is_active = TRUE) AS rto_jurisdictions,
        (SELECT COUNT(*)::int FROM public.hospitals WHERE is_active = TRUE AND is_verified = TRUE) AS verified_hospitals,
        (SELECT COUNT(*)::int FROM public.hospitals WHERE facilities_verified = TRUE) AS hospitals_with_verified_facilities,
        (SELECT COUNT(*)::int FROM public.users) AS users,
        (SELECT COUNT(*)::int FROM public.patients) AS patients,
        (SELECT COUNT(*)::int FROM public.drivers) AS drivers,
        (SELECT COUNT(*)::int FROM public.rto_users) AS rto_users,
        (SELECT COUNT(*)::int FROM public.platform_admins) AS platform_admins,
        (SELECT COUNT(*)::int FROM public.emergency_requests) AS emergency_requests
    `);

    const bucketRes = await client.query(
      `SELECT id, public, file_size_limit, allowed_mime_types
       FROM storage.buckets
       WHERE id = ANY($1::text[])
       ORDER BY id`,
      [EXPECTED_BUCKETS]
    );

    const liveTableMap = new Map(tblRes.rows.map((r) => [r.table_name, r.rls_enabled]));
    const missingTables = EXPECTED_TABLES.filter((t) => !liveTableMap.has(t));
    const tablesWithoutRls = EXPECTED_TABLES.filter((t) => liveTableMap.get(t) !== true);
    const liveEnums = new Set(enumRes.rows.map((r) => r.typname));
    const missingEnums = EXPECTED_ENUMS.filter((e) => !liveEnums.has(e));
    const bucketMap = new Map(bucketRes.rows.map((b) => [b.id, b]));
    const missingBuckets = EXPECTED_BUCKETS.filter((b) => !bucketMap.has(b));
    const publicBuckets = bucketRes.rows.filter((b) => b.public !== false).map((b) => b.id);

    const summary = {
      extensions: extRes.rows,
      expectedTableCount: EXPECTED_TABLES.length,
      foundTableCount: tblRes.rows.length,
      missingTables,
      tablesWithoutRls,
      expectedEnumCount: EXPECTED_ENUMS.length,
      foundEnumCount: enumRes.rows.length,
      missingEnums,
      foreignKeyCount: fkRes.rows[0].fk_count,
      indexSummary: idxRes.rows[0],
      triggerCount: trgRes.rows[0].trigger_count,
      seedAndUserCounts: countsRes.rows[0],
      buckets: bucketRes.rows,
      missingBuckets,
      publicBuckets
    };

    const failures = [];
    if (extRes.rows.length < 3) failures.push('Missing required extensions (pgcrypto, citext, postgis)');
    if (missingTables.length > 0) failures.push(`Missing tables: ${missingTables.join(', ')}`);
    if (tablesWithoutRls.length > 0) failures.push(`Tables without RLS: ${tablesWithoutRls.join(', ')}`);
    if (missingEnums.length > 0) failures.push(`Missing ENUMs: ${missingEnums.join(', ')}`);
    if (missingBuckets.length > 0) failures.push(`Missing private buckets: ${missingBuckets.join(', ')}`);
    if (publicBuckets.length > 0) failures.push(`Buckets must not be public: ${publicBuckets.join(', ')}`);
    if (countsRes.rows[0].rto_offices !== 9) failures.push(`Expected 9 rto_offices, found ${countsRes.rows[0].rto_offices}`);
    if (countsRes.rows[0].rto_jurisdictions !== 37) failures.push(`Expected 37 rto_jurisdictions, found ${countsRes.rows[0].rto_jurisdictions}`);
    if (countsRes.rows[0].verified_hospitals !== 13) failures.push(`Expected 13 verified hospitals, found ${countsRes.rows[0].verified_hospitals}`);
    if (countsRes.rows[0].hospitals_with_verified_facilities !== 0) failures.push('Facilities must remain unverified initially');
    if (countsRes.rows[0].users !== 0 || countsRes.rows[0].patients !== 0 || countsRes.rows[0].drivers !== 0 || countsRes.rows[0].rto_users !== 0 || countsRes.rows[0].platform_admins !== 0 || countsRes.rows[0].emergency_requests !== 0) {
      failures.push('Clean DB rule violated: unexpected user/operational rows exist');
    }

    return { ok: failures.length === 0, failures, summary };
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  verifyPostgreSqlCatalog()
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exit(1);
    })
    .catch((err) => {
      console.error('❌ Schema verification failed:', err.message);
      process.exit(1);
    });
}

module.exports = {
  EXPECTED_TABLES,
  EXPECTED_ENUMS,
  EXPECTED_BUCKETS,
  verifyPostgreSqlCatalog
};
