/**
 * ISOLATED POSTGRESQL TEST DATABASE SETUP & CLEANUP HELPER
 * ───────────────────────────────────────────────────────────────────────────
 * STRICT SAFETY GUARD:
 * - Only operates on `pattrack_pg_test`.
 * - Aborts immediately if target database name !== 'pattrack_pg_test'.
 * - Refuses any Supabase production host/project ref (`dviujztsicnrvsjurxgg`,
 *   `ryjhtvjzpcckggvkeqke`, `.supabase.co`, `pooler.supabase.com`) and legacy
 *   MySQL names (`pattrack_db`, `pattrack_test_db`).
 * - Uses purely synthetic records for integration tests.
 */

const { Client } = require('pg');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { getDbConnectionOptions, quoteIdent } = require('../config/db');
const { applySqlFiles } = require('./postgres/initPgDb');
const { seedVerifiedRegionalHospitals } = require('./seedVerifiedBadlapurHospitals');

const ALLOWED_TEST_DB = 'pattrack_pg_test';
const FORBIDDEN_HOST_FRAGMENTS = [
  'supabase.co',
  'supabase.com',
  'dviujztsicnrvsjurxgg',
  'ryjhtvjzpcckggvkeqke'
];

function extractDbNameFromUrl(urlString) {
  if (!urlString) return '';
  try {
    const parsed = new URL(urlString);
    return decodeURIComponent(parsed.pathname.replace(/^\//, ''));
  } catch {
    return String(urlString).split('?')[0].split('/').pop() || '';
  }
}

function assertSafeIsolatedTarget(dbName, connectionUrl = '') {
  if (dbName !== ALLOWED_TEST_DB) {
    throw new Error(
      `SAFETY ABORT: Refusing destructive operation on "${dbName}". Target database MUST be exactly "${ALLOWED_TEST_DB}".`
    );
  }
  const haystack = `${dbName} ${connectionUrl}`.toLowerCase();
  for (const forbidden of FORBIDDEN_HOST_FRAGMENTS) {
    if (haystack.includes(forbidden)) {
      throw new Error(
        `SAFETY ABORT: Refusing test database operation targeting forbidden host/project fragment "${forbidden}".`
      );
    }
  }
}

function assertExactTestDb(dbName) {
  assertSafeIsolatedTarget(dbName, process.env.TEST_DATABASE_URL || '');
}

function getTestDbConnectionOptions(overrideDbName = ALLOWED_TEST_DB) {
  assertExactTestDb(overrideDbName);
  const testUrl = (process.env.TEST_DATABASE_URL || '').trim();
  if (testUrl) {
    const urlDb = extractDbNameFromUrl(testUrl);
    assertSafeIsolatedTarget(urlDb, testUrl);
    return { connectionString: testUrl };
  }
  const opts = getDbConnectionOptions(ALLOWED_TEST_DB, { forTest: true });
  const fallbackStr = opts.connectionString || `${opts.host || 'localhost'}/${opts.database || ALLOWED_TEST_DB}`;
  assertSafeIsolatedTarget(ALLOWED_TEST_DB, fallbackStr);
  return opts;
}

function buildMaintenanceOptions() {
  const testOpts = getTestDbConnectionOptions(ALLOWED_TEST_DB);
  if (testOpts.connectionString) {
    const parsed = new URL(testOpts.connectionString);
    parsed.pathname = '/postgres';
    return { connectionString: parsed.toString() };
  }
  return {
    ...testOpts,
    database: 'postgres'
  };
}

function resolveTestConnectionString() {
  const opts = getTestDbConnectionOptions(ALLOWED_TEST_DB);
  if (opts.connectionString) return opts.connectionString;
  const user = encodeURIComponent(opts.user || 'postgres');
  const pwd = opts.password !== undefined ? `:${encodeURIComponent(opts.password)}` : '';
  const host = opts.host || 'localhost';
  const port = opts.port || 5432;
  return `postgresql://${user}${pwd}@${host}:${port}/${ALLOWED_TEST_DB}`;
}

function cleanupLocalTestVault(customRoot = null) {
  const targetDir = customRoot || process.env.SECURE_UPLOAD_ROOT || '';
  if (!targetDir) return;
  const resolved = path.resolve(targetDir);
  if (!/test|vault/i.test(resolved)) return;
  if (fs.existsSync(resolved)) {
    fs.rmSync(resolved, { recursive: true, force: true });
  }
}

async function setupTestDatabase(targetDb = ALLOWED_TEST_DB) {
  assertExactTestDb(targetDb);

  const maintenanceOpts = buildMaintenanceOptions();
  let canRecreateDatabase = false;
  const adminClient = new Client(maintenanceOpts);
  try {
    await adminClient.connect();
    console.log(`[TestDB] Verified target database === '${targetDb}'. Recreating isolated PostgreSQL database...`);
    await adminClient.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [ALLOWED_TEST_DB]
    );
    await adminClient.query(`DROP DATABASE IF EXISTS ${quoteIdent(ALLOWED_TEST_DB)}`);
    await adminClient.query(`CREATE DATABASE ${quoteIdent(ALLOWED_TEST_DB)}`);
    canRecreateDatabase = true;
  } catch (err) {
    // Some managed/role-restricted PostgreSQL setups grant access only to pattrack_pg_test directly.
    if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.code === 'ETIMEDOUT') {
      throw err;
    }
    console.warn(`[TestDB] Maintenance DB recreate skipped (${err.message}); resetting schema inside '${ALLOWED_TEST_DB}'.`);
  } finally {
    await adminClient.end().catch(() => {});
  }

  const testConnStr = resolveTestConnectionString();
  if (!canRecreateDatabase) {
    const resetClient = new Client({ connectionString: testConnStr });
    await resetClient.connect();
    try {
      const dbRes = await resetClient.query('SELECT current_database() AS active_db');
      assertExactTestDb(dbRes.rows[0]?.active_db);
      await resetClient.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
      await resetClient.query('GRANT ALL ON SCHEMA public TO CURRENT_USER;');
    } finally {
      await resetClient.end();
    }
  }

  // Apply authoritative PostgreSQL schema, genuine reference seeds, and RLS/storage policies
  await applySqlFiles(testConnStr, { isIsolatedTest: true });

  const client = new Client({ connectionString: testConnStr });
  await client.connect();
  try {
    const dbCheck = await client.query('SELECT current_database() AS active_db');
    assertExactTestDb(dbCheck.rows[0]?.active_db);
    await client.query('SET search_path TO public, extensions');

    await seedSyntheticData(client);
    console.log(`[TestDB] '${ALLOWED_TEST_DB}' initialized and seeded with synthetic PostgreSQL records.`);
  } finally {
    await client.end();
  }
}

async function seedSyntheticData(client) {
  const salt = await bcrypt.genSalt(10);
  const passwordHash = await bcrypt.hash('password123', salt);

  // 1. Synthetic Hospitals around (19.0760, 72.8777)
  const hospitals = [
    ['Apollo Emergency & Trauma Hospital', 'Sector 23, Synthetic City', 19.0760, 72.8777, '+919000000101', '1066', 'Level 1', true, true, true, true],
    ['Fortis Multi-Speciality Care', 'Plot 45, Synthetic North', 19.0880, 72.8850, '+919000000102', '1050', 'Level 1', true, true, false, true],
    ['City General Government Hospital', 'Civil Lines, Synthetic', 19.0650, 72.8650, '+919000000103', '108', 'Level 2', true, false, true, true],
    ['Metro Cardiac & Emergency Center', 'Eastern Exp, Synthetic', 19.0920, 72.8590, '+919000000104', '102', 'Level 2', true, true, false, false]
  ];

  for (const h of hospitals) {
    await client.query(
      `INSERT INTO hospitals
         (name, address, latitude, longitude, contact_number, emergency_helpline,
          trauma_level, has_icu, has_cardiac, has_burn_unit, has_pediatric, data_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7::trauma_level_enum, $8, $9, $10, $11, 'verified_registry')`,
      h
    );
  }

  // 2. Synthetic Admin User
  await client.query(
    `INSERT INTO users (email, phone, password_hash, role) VALUES ($1, $2, $3, 'admin')`,
    ['admin@pattrack.test', '9000000999', passwordHash]
  );

  // 3. Synthetic Drivers across distance rings relative to (19.0760, 72.8777):
  //    - driver1 & driver2: ~0.7-0.8 km (Ring 1: <= 5 km)
  //    - driver_ring2: ~7.8 km (Ring 2: 5-10 km)
  //    - driver_ring3: ~12.5 km (Ring 3: 10-15 km)
  //    - driver_pending & driver_rejected: ~0.5 km (unverified — must NOT get dispatches)
  const syntheticDrivers = [
    {
      email: 'driver1@pattrack.com',
      phone: '9000000001',
      fullName: 'Vikram Singh',
      license: 'DL-SYN-0001',
      serviceArea: 'Zone 1',
      ambReg: 'SYN-01-AB-1001',
      ambType: 'Advanced Life Support (ALS)',
      verif: 'verified',
      online: true,
      lat: 19.0725,
      lng: 72.8710
    },
    {
      email: 'driver2@pattrack.com',
      phone: '9000000002',
      fullName: 'Rajesh Kumar',
      license: 'DL-SYN-0002',
      serviceArea: 'Zone 1',
      ambReg: 'SYN-01-CD-1002',
      ambType: 'Basic Life Support (BLS)',
      verif: 'verified',
      online: true,
      lat: 19.0810,
      lng: 72.8820
    },
    {
      email: 'driver_ring2@pattrack.test',
      phone: '9000000003',
      fullName: 'Ring2 Driver',
      license: 'DL-SYN-0003',
      serviceArea: 'Zone 2',
      ambReg: 'SYN-02-EF-2003',
      ambType: 'Basic Life Support (BLS)',
      verif: 'verified',
      online: true,
      lat: 19.1460,
      lng: 72.8777
    },
    {
      email: 'driver_ring3@pattrack.test',
      phone: '9000000004',
      fullName: 'Ring3 Driver',
      license: 'DL-SYN-0004',
      serviceArea: 'Zone 3',
      ambReg: 'SYN-03-GH-3004',
      ambType: 'Advanced Life Support (ALS)',
      verif: 'verified',
      online: true,
      lat: 19.1880,
      lng: 72.8777
    },
    {
      email: 'driver_pending@pattrack.test',
      phone: '9000000005',
      fullName: 'Pending Driver',
      license: 'DL-SYN-0005',
      serviceArea: 'Zone 1',
      ambReg: 'SYN-01-PN-5005',
      ambType: 'Basic Life Support (BLS)',
      verif: 'pending',
      online: false,
      lat: 19.0755,
      lng: 72.8775
    },
    {
      email: 'driver_rejected@pattrack.test',
      phone: '9000000006',
      fullName: 'Rejected Driver',
      license: 'DL-SYN-0006',
      serviceArea: 'Zone 1',
      ambReg: 'SYN-01-RJ-6006',
      ambType: 'Basic Life Support (BLS)',
      verif: 'rejected',
      online: false,
      lat: 19.0758,
      lng: 72.8776
    }
  ];

  for (const d of syntheticDrivers) {
    const uRes = await client.query(
      `INSERT INTO users (email, phone, password_hash, role) VALUES ($1, $2, $3, 'driver') RETURNING id`,
      [d.email, d.phone, passwordHash]
    );
    const userId = uRes.rows[0].id;

    const dRes = await client.query(
      `INSERT INTO drivers
         (user_id, full_name, phone_number, email, driving_license_no, service_area,
          verification_status, is_online, current_latitude, current_longitude, last_location_update)
       VALUES ($1, $2, $3, $4, $5, $6, $7::driver_verification_status, $8, $9, $10, NOW())
       RETURNING id`,
      [userId, d.fullName, d.phone, d.email, d.license, d.serviceArea, d.verif, d.online, d.lat, d.lng]
    );
    const driverId = dRes.rows[0].id;

    await client.query(
      `INSERT INTO ambulances (driver_id, registration_number, ambulance_type, identification_details, equipment_details)
       VALUES ($1, $2, $3::ambulance_type_enum, $4, $5)`,
      [driverId, d.ambReg, d.ambType, `Synthetic Unit ${driverId}`, 'Oxygen, Stretcher']
    );

    await client.query(
      `INSERT INTO driver_locations (driver_id, latitude, longitude, heading, speed, accuracy)
       VALUES ($1, $2, $3, 0, 0, 10)`,
      [driverId, d.lat, d.lng]
    );

    const targetRtoCode =
      d.email === 'driver1@pattrack.com'
        ? 'MH-05'
        : d.email === 'driver2@pattrack.com'
        ? 'MH-04'
        : 'MH-01';
    const rtoRes = await client.query('SELECT id FROM rto_offices WHERE rto_code = $1 LIMIT 1', [targetRtoCode]);
    if (rtoRes.rows.length > 0) {
      await client.query('UPDATE drivers SET rto_office_id = $1 WHERE id = $2', [rtoRes.rows[0].id, driverId]);
      await client.query(
        'INSERT INTO driver_rto_assignments (driver_id, rto_office_id, is_active, notes) VALUES ($1, $2, TRUE, $3)',
        [driverId, rtoRes.rows[0].id, `Synthetic test assignment (${targetRtoCode})`]
      );
    }
  }

  // 3b. Synthetic Single-Office RTO Officers (Kalyan MH-05 & Thane MH-04)
  const kalyanRes = await client.query(`SELECT id FROM rto_offices WHERE rto_code = 'MH-05' LIMIT 1`);
  const thaneRes = await client.query(`SELECT id FROM rto_offices WHERE rto_code = 'MH-04' LIMIT 1`);
  const kalyanId = kalyanRes.rows[0]?.id || 5;
  const thaneId = thaneRes.rows[0]?.id || 4;

  const rtoAccounts = [
    {
      email: 'kalyan.officer@rto.pattrack.test',
      phone: '9000000702',
      rtoId: kalyanId,
      name: 'Kalyan RTO Officer',
      designation: 'Motor Vehicle Inspector (MVI)',
      department: 'Traffic Coordination Desk',
      badge: 'MH-05-SYN-01',
      status: 'approved',
      isActive: true,
      source: 'cli_verified'
    },
    {
      email: 'thane.officer@rto.pattrack.test',
      phone: '9000000704',
      rtoId: thaneId,
      name: 'Thane RTO Officer',
      designation: 'Motor Vehicle Inspector (MVI)',
      department: 'Traffic Coordination Desk',
      badge: 'MH-04-SYN-01',
      status: 'approved',
      isActive: true,
      source: 'cli_verified'
    }
  ];

  for (const r of rtoAccounts) {
    const uRes = await client.query(
      `INSERT INTO users (email, phone, password_hash, role, is_active) VALUES ($1, $2, $3, 'rto_officer', $4) RETURNING id`,
      [r.email, r.phone, passwordHash, r.isActive]
    );
    const rtoUserId = uRes.rows[0].id;
    await client.query(
      `INSERT INTO rto_users
       (user_id, application_ref, rto_office_id, full_name, designation, department, badge_number,
        email_verified, email_verified_at, role, is_office_admin, approval_status, approved_by_user_id, approved_at, registration_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, NOW(), 'rto_officer', TRUE, $8::rto_approval_status, $9, NOW(), $10::rto_registration_source)`,
      [
        rtoUserId,
        `RTO-SYN-${rtoUserId}`,
        r.rtoId,
        r.name,
        r.designation,
        r.department,
        r.badge,
        r.status,
        rtoUserId,
        r.source
      ]
    );
  }

  // 4. Synthetic Patients
  const syntheticPatients = [
    {
      email: 'patient@pattrack.com',
      phone: '9000000010',
      fullName: 'Rohan Sharma',
      dob: '1995-06-15',
      age: 31,
      gender: 'Male',
      blood: 'O+',
      lat: 19.0596,
      lng: 72.8295
    },
    {
      email: 'patient2@pattrack.test',
      phone: '9000000011',
      fullName: 'Synthetic Patient Two',
      dob: '1992-03-10',
      age: 34,
      gender: 'Female',
      blood: 'A+',
      lat: 19.0760,
      lng: 72.8777
    },
    {
      email: 'patient3@pattrack.test',
      phone: '9000000012',
      fullName: 'Synthetic Patient Three',
      dob: '1988-09-22',
      age: 38,
      gender: 'Male',
      blood: 'B+',
      lat: 19.0760,
      lng: 72.8777
    }
  ];

  for (const p of syntheticPatients) {
    const uRes = await client.query(
      `INSERT INTO users (email, phone, password_hash, role) VALUES ($1, $2, $3, 'patient') RETURNING id`,
      [p.email, p.phone, passwordHash]
    );
    const patientUserId = uRes.rows[0].id;

    const ptRes = await client.query(
      `INSERT INTO patients (user_id, full_name, dob, age, gender, blood_group)
       VALUES ($1, $2, $3::date, $4, $5::gender_type, $6) RETURNING id`,
      [patientUserId, p.fullName, p.dob, p.age, p.gender, p.blood]
    );
    const patientId = ptRes.rows[0].id;

    await client.query(
      `INSERT INTO medical_records (patient_id, blood_group, allergies, existing_conditions, special_instructions)
       VALUES ($1, $2, 'None (Synthetic)', 'None (Synthetic)', 'Synthetic test profile')`,
      [patientId, p.blood]
    );
    await client.query(
      `INSERT INTO emergency_contacts (patient_id, full_name, relationship, phone_number, is_primary)
       VALUES ($1, 'Synthetic Contact', 'Sibling', '9000000099', TRUE)`,
      [patientId]
    );
    await client.query(
      `INSERT INTO patient_addresses (patient_id, house_flat, street, area, city, state, pincode, latitude, longitude, is_permanent)
       VALUES ($1, 'Flat 101', 'Synthetic Street', 'Test Area', 'Test City', 'Test State', '400001', $2, $3, TRUE)`,
      [patientId, p.lat, p.lng]
    );
  }

  // 5. Synthetic Platform Admin (isolated test DB ONLY; never seeded in Supabase production)
  const paUserRes = await client.query(
    `INSERT INTO users (email, phone, password_hash, role, is_active)
     VALUES ($1, $2, $3, 'platform_admin', TRUE) RETURNING id`,
    ['platform.admin@pattrack.test', '9000000800', passwordHash]
  );
  await client.query(
    `INSERT INTO platform_admins (user_id, full_name, title, is_active, created_source)
     VALUES ($1, 'Synthetic Platform Admin', 'Pattrack Platform Administrator', TRUE, 'bootstrap_cli')`,
    [paUserRes.rows[0].id]
  );

  // 6. Synchronize multi-role `user_roles` for all synthetic accounts
  await client.query(
    `INSERT INTO user_roles (user_id, role, is_active)
     SELECT id, role, is_active FROM users
     ON CONFLICT (user_id, role) DO NOTHING`
  );

  // 7. Ensure verified regional hospitals are present
  await seedVerifiedRegionalHospitals(client);
}

async function cleanupTestDatabase(targetDb = ALLOWED_TEST_DB) {
  assertExactTestDb(targetDb);
  const maintenanceOpts = buildMaintenanceOptions();
  const adminClient = new Client(maintenanceOpts);
  try {
    await adminClient.connect();
    console.log(`[TestDB] Dropping isolated test database '${ALLOWED_TEST_DB}'...`);
    await adminClient.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [ALLOWED_TEST_DB]
    );
    await adminClient.query(`DROP DATABASE IF EXISTS ${quoteIdent(ALLOWED_TEST_DB)}`);
    console.log('[TestDB] Cleanup complete.');
  } catch (err) {
    if (err.code === 'ECONNREFUSED' || err.code === 'ENOTFOUND' || err.code === 'ETIMEDOUT') {
      throw err;
    }
    const client = new Client({ connectionString: resolveTestConnectionString() });
    await client.connect();
    try {
      await client.query('DROP SCHEMA IF EXISTS public CASCADE; CREATE SCHEMA public;');
      console.log(`[TestDB] Cleared schema inside '${ALLOWED_TEST_DB}'.`);
    } finally {
      await client.end();
    }
  } finally {
    await adminClient.end().catch(() => {});
  }
  cleanupLocalTestVault();
}

if (require.main === module) {
  const action = process.argv[2] || 'setup';
  const dbArg = process.argv[3] || ALLOWED_TEST_DB;
  if (action === 'setup') {
    setupTestDatabase(dbArg).catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
  } else if (action === 'cleanup') {
    cleanupTestDatabase(dbArg).catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
  } else {
    console.error('Usage: node scripts/testDbHelper.js [setup|cleanup]');
    process.exit(1);
  }
}

module.exports = {
  ALLOWED_TEST_DB,
  assertExactTestDb,
  getTestDbConnectionOptions,
  resolveTestConnectionString,
  cleanupLocalTestVault,
  setupTestDatabase,
  cleanupTestDatabase
};
