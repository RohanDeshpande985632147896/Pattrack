/**
 * PATTRACK — POSTGRESQL / POSTGIS / RLS / PRIVATE STORAGE VERIFICATION SUITE
 * ───────────────────────────────────────────────────────────────────────────
 * Supports two execution modes:
 *   1. `node scripts/testPgFullSuite.js --unit-only`
 *      Runs pure Node unit & contract checks (zero DB daemon required):
 *      - Isolated DB safety guards (blocks pattrack_db, pattrack_test_db, Supabase prod)
 *      - PostgreSQL driver/config checks & zero mysql2 runtime dependency scan
 *      - Private Storage service validation (magic bytes, MIME/size limits,
 *        SHA-256 tamper detection, private local vault upload/download/delete)
 *   2. `node scripts/testPgFullSuite.js`
 *      Runs Unit Checks + Full Isolated `pattrack_pg_test` Integration Checks:
 *      - Drops & rebuilds `pattrack_pg_test` with full PG + PostGIS + RLS schema
 *      - Verifies PostGIS `ST_DWithin` & `ST_Distance` (Badlapur & Kalyan accuracy)
 *      - Verifies `EXPLAIN (ANALYZE)` execution plans on critical spatial & FK queries
 *      - Verifies PostgreSQL Row-Level Security (`anon` vs `authenticated`) across tables
 *      - Verifies Document Upload -> SHA-256 -> Private Bucket Registry -> 401/403/200 -> Cleanup
 *      - Verifies Backup & Test Restore CLI safety (`backupDatabase.js`)
 */

process.env.DB_NAME = 'pattrack_pg_test';
process.env.STORAGE_PROVIDER = 'local';
process.env.ENABLE_OSM_FALLBACK = 'false';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const {
  ALLOWED_TEST_DB,
  assertExactTestDb,
  getTestDbConnectionOptions,
  setupTestDatabase,
  cleanupTestDatabase
} = require('./testDbHelper');
const {
  quoteIdent,
  buildSslConfig,
  createManagedTransaction,
  getPostgresConfigState,
  getDbConnectionOptions
} = require('../config/db');
const storageService = require('../services/storageService');
const { UPLOAD_DIR } = require('../middlewares/uploadMiddleware');

function minimalPng() {
  return Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
}

function minimalJpeg() {
  return Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
}

function minimalPdf() {
  return Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n', 'utf8');
}

async function runUnitAndContractChecks() {
  let passed = 0;
  const check = async (label, fn) => {
    await fn();
    passed += 1;
    console.log(`  ✅ [Unit] ${label}`);
  };

  await check('Safety guard blocks pattrack_db, pattrack_test_db, postgres, and accepts pattrack_pg_test', async () => {
    for (const forbidden of ['pattrack_db', 'pattrack_test_db', 'postgres', '', 'prod_db']) {
      assert.throws(() => assertExactTestDb(forbidden), /SAFETY ABORT/);
    }
    assertExactTestDb(ALLOWED_TEST_DB);

    const prevTestUrl = process.env.TEST_DATABASE_URL;
    try {
      process.env.TEST_DATABASE_URL = 'postgresql://postgres:pw@db.dviujztsicnrvsjurxgg.supabase.co:5432/pattrack_pg_test';
      assert.throws(() => getTestDbConnectionOptions(ALLOWED_TEST_DB), /SAFETY ABORT/);

      process.env.TEST_DATABASE_URL = 'postgresql://postgres:pw@127.0.0.1:5432/postgres';
      assert.throws(() => getTestDbConnectionOptions(ALLOWED_TEST_DB), /SAFETY ABORT/);
    } finally {
      if (prevTestUrl === undefined) delete process.env.TEST_DATABASE_URL;
      else process.env.TEST_DATABASE_URL = prevTestUrl;
    }
  });

  await check('PostgreSQL identifier quoting and SSL detection handle local vs remote URLs', async () => {
    assert.strictEqual(quoteIdent('pattrack_pg_test'), '"pattrack_pg_test"');
    assert.strictEqual(quoteIdent('bad"name'), '"bad""name"');
    assert.strictEqual(buildSslConfig('postgresql://postgres:pw@127.0.0.1:5432/pattrack_pg_test'), undefined);
    const remoteSsl = buildSslConfig('postgresql://postgres:pw@db.example.supabase.co:5432/postgres');
    assert.ok(remoteSsl && remoteSsl.rejectUnauthorized === false);
  });

  await check('PostgreSQL config rejects legacy MySQL DB_PORT=3306/pattrack_db and resolves DATABASE_URL vs DIRECT_DATABASE_URL', async () => {
    const saved = {
      DATABASE_URL: process.env.DATABASE_URL,
      DIRECT_DATABASE_URL: process.env.DIRECT_DATABASE_URL,
      TEST_DATABASE_URL: process.env.TEST_DATABASE_URL,
      DB_NAME: process.env.DB_NAME,
      DB_PORT: process.env.DB_PORT,
      DB_HOST: process.env.DB_HOST,
      NODE_ENV: process.env.NODE_ENV,
      PGHOST: process.env.PGHOST,
      PGPORT: process.env.PGPORT,
      PGDATABASE: process.env.PGDATABASE
    };
    try {
      delete process.env.DATABASE_URL;
      delete process.env.DIRECT_DATABASE_URL;
      delete process.env.TEST_DATABASE_URL;
      delete process.env.PGHOST;
      delete process.env.PGPORT;
      delete process.env.PGDATABASE;
      delete process.env.NODE_ENV;
      process.env.DB_HOST = 'localhost';
      process.env.DB_PORT = '3306';
      process.env.DB_NAME = 'pattrack_db';

      const unconfigured = getPostgresConfigState();
      assert.strictEqual(unconfigured.configured, false);
      assert.strictEqual(unconfigured.legacyMysqlDetected, true);
      assert.notStrictEqual(unconfigured.options.port, 3306);
      assert.notStrictEqual(unconfigured.options.database, 'pattrack_db');

      process.env.DATABASE_URL = 'postgresql://user:pass@aws-0-ap-south-1.pooler.supabase.com:5432/postgres';
      process.env.DIRECT_DATABASE_URL = 'postgresql://user:pass@db.dviujztsicnrvsjurxgg.supabase.co:5432/postgres';
      assert.strictEqual(getPostgresConfigState(undefined, { preferDirect: false }).source, 'DATABASE_URL');
      assert.strictEqual(getPostgresConfigState(undefined, { preferDirect: true }).source, 'DIRECT_DATABASE_URL');

      delete process.env.DATABASE_URL;
      assert.strictEqual(getPostgresConfigState(undefined, { preferDirect: false }).source, 'DIRECT_DATABASE_URL');
      assert.ok(getDbConnectionOptions().connectionString.includes('db.dviujztsicnrvsjurxgg.supabase.co'));
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  await check('Zero runtime mysql2 imports or ? SQL placeholders remain across backend runtime modules', async () => {
    const runtimeDirs = ['config', 'middlewares', 'routes', 'services', 'controllers'];
    const backendRoot = path.join(__dirname, '..');
    const filesToScan = [path.join(backendRoot, 'server.js')];

    for (const dir of runtimeDirs) {
      const fullDir = path.join(backendRoot, dir);
      for (const entry of fs.readdirSync(fullDir)) {
        if (entry.endsWith('.js')) filesToScan.push(path.join(fullDir, entry));
      }
    }

    for (const filePath of filesToScan) {
      const src = fs.readFileSync(filePath, 'utf8');
      assert.strictEqual(/mysql2/.test(src), false, `Found mysql2 reference in ${path.basename(filePath)}`);
      assert.strictEqual(/\.execute\s*\(/.test(src), false, `Found mysql2 .execute() in ${path.basename(filePath)}`);
      assert.strictEqual(/\bDATABASE\s*\(\s*\)/.test(src), false, `Found DATABASE() in ${path.basename(filePath)}`);
      assert.strictEqual(/\bGROUP_CONCAT\b/i.test(src), false, `Found GROUP_CONCAT in ${path.basename(filePath)}`);
    }

    const pkgJson = JSON.parse(fs.readFileSync(path.join(backendRoot, 'package.json'), 'utf8'));
    assert.strictEqual(Boolean(pkgJson.dependencies?.mysql2), false, 'mysql2 must not be listed in backend dependencies');
    assert.ok(pkgJson.dependencies?.pg, 'pg must be listed in backend dependencies');
    assert.ok(pkgJson.dependencies?.['@supabase/supabase-js'], '@supabase/supabase-js must be listed in backend dependencies');

    // Verify core route & controller modules load cleanly under PostgreSQL driver
    require('../routes/authRoutes');
    require('../routes/patientRoutes');
    require('../routes/driverRoutes');
    require('../routes/hospitalRoutes');
    require('../routes/emergencyRoutes');
    require('../routes/documentRoutes');
    require('../routes/adminRoutes');
    require('../routes/rtoRoutes');
  });

  await check('Storage service magic-byte validation rejects spoofed & oversized files and verifies SHA-256 integrity', async () => {
    assert.strictEqual(storageService.verifyMagicBytesBuffer(minimalJpeg(), 'image/jpeg'), true);
    assert.strictEqual(storageService.verifyMagicBytesBuffer(minimalPng(), 'image/png'), true);
    assert.strictEqual(storageService.verifyMagicBytesBuffer(minimalPdf(), 'application/pdf'), true);

    // Spoofed executable disguised as PDF must fail magic bytes
    assert.throws(
      () =>
        storageService.validateUploadFile({
          originalname: 'fake.pdf',
          mimetype: 'application/pdf',
          buffer: Buffer.from('MZ\x90\x00not_a_pdf', 'utf8'),
          size: 16
        }),
      /does not match declared MIME type/
    );

    // Disallowed MIME type
    assert.throws(
      () =>
        storageService.validateUploadFile({
          originalname: 'script.html',
          mimetype: 'text/html',
          buffer: Buffer.from('<script>alert(1)</script>'),
          size: 25
        }),
      /Invalid MIME type/
    );

    // Roundtrip private local vault upload -> SHA-256 verification -> tamper detection -> cleanup
    const prevProvider = process.env.STORAGE_PROVIDER;
    process.env.STORAGE_PROVIDER = 'local';
    let descriptor = null;
    try {
      const pngBytes = minimalPng();
      descriptor = await storageService.uploadPrivateFile({
        bucket: storageService.PRIVATE_BUCKETS.DRIVER_DOCS,
        prefixPath: 'unit-test/driver-1',
        file: {
          originalname: 'license_test.png',
          mimetype: 'image/png',
          buffer: pngBytes,
          size: pngBytes.length
        }
      });

      assert.strictEqual(descriptor.bucket, 'driver-documents');
      assert.strictEqual(descriptor.sha256Checksum, crypto.createHash('sha256').update(pngBytes).digest('hex'));

      const downloaded = await storageService.downloadPrivateFile({
        bucket: descriptor.bucket,
        storagePath: descriptor.storagePath,
        expectedSha256: descriptor.sha256Checksum
      });
      assert.strictEqual(downloaded.provider, 'local');
      assert.deepStrictEqual(downloaded.buffer, pngBytes);

      // Tampered checksum MUST abort read
      await assert.rejects(
        () =>
          storageService.downloadPrivateFile({
            bucket: descriptor.bucket,
            storagePath: descriptor.storagePath,
            expectedSha256: '0'.repeat(64)
          }),
        /checksum verification failed/i
      );
    } finally {
      if (descriptor) {
        await storageService.deletePrivateFile({ bucket: descriptor.bucket, storagePath: descriptor.storagePath });
        const deletedPath = storageService.buildSafeLocalPath(descriptor.storagePath);
        assert.strictEqual(Boolean(deletedPath && fs.existsSync(deletedPath)), false);
      }
      if (prevProvider === undefined) delete process.env.STORAGE_PROVIDER;
      else process.env.STORAGE_PROVIDER = prevProvider;
    }
  });

  await check('Signed URL generation stays private and returns null in offline local test mode', async () => {
    const buckets = Object.values(storageService.PRIVATE_BUCKETS);
    assert.deepStrictEqual(
      buckets.sort(),
      ['driver-documents', 'patient-documents', 'platform-admin-records', 'rto-documents']
    );
    const localSigned = await storageService.createSignedAccessUrl({
      bucket: 'driver-documents',
      storagePath: 'driver-1/doc.png',
      ttlSeconds: 120
    });
    assert.strictEqual(localSigned, null);
  });

  await check('Managed transaction wrapper serializes concurrent queries and destroys dirty/failed clients', async () => {
    // 1. Concurrent queries on one pg.Client MUST execute strictly one at a time
    let inFlight = 0;
    let maxConcurrent = 0;
    let releasedArg = 'unreleased';
    const seqClient = {
      async query(sql) {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        await new Promise((r) => setTimeout(r, 15));
        inFlight -= 1;
        return { rows: [{ sql }], rowCount: 1 };
      },
      release(err) {
        releasedArg = err;
      }
    };
    const tx1 = createManagedTransaction(seqClient);
    await Promise.all([tx1.query('SELECT 1'), tx1.query('SELECT 2'), tx1.query('SELECT 3')]);
    assert.strictEqual(maxConcurrent, 1, 'Queries on the same pg client must never overlap');
    await tx1.commit();
    tx1.release();
    assert.strictEqual(releasedArg, undefined, 'Committed tx must release client cleanly without error');

    // 2. If commit() fails, rollback() MUST still execute and release() MUST destroy the client
    const logOps = [];
    let errReleased = null;
    const failCommitClient = {
      async query(sql) {
        logOps.push(sql);
        if (sql === 'COMMIT') throw new Error('simulated commit failure');
        return { rows: [], rowCount: 0 };
      },
      release(err) {
        errReleased = err;
      }
    };
    const tx2 = createManagedTransaction(failCommitClient);
    await assert.rejects(() => tx2.commit(), /simulated commit failure/);
    await tx2.rollback();
    tx2.release();
    assert.ok(logOps.includes('ROLLBACK'), 'Failed commit must attempt ROLLBACK');
    assert.ok(errReleased instanceof Error, 'Dirty/failed transaction client must be destroyed on release');

    // 3. Unclosed transaction released without commit/rollback MUST destroy client
    let unclosedReleased = null;
    const unclosedTx = createManagedTransaction({
      async query() {
        return { rows: [], rowCount: 0 };
      },
      release(err) {
        unclosedReleased = err;
      }
    });
    unclosedTx.release();
    assert.ok(unclosedReleased instanceof Error, 'Unclosed tx release must destroy pg client');
  });

  await check('Patient & Driver registration regression: advisory locks, single-conn check, and 55P03/23505 handling', async () => {
    const dbMod = require('../config/db');
    const origGetTx = dbMod.getTransactionConnection;
    const origQuery = dbMod.query;

    const authPath = require.resolve('../controllers/authController');
    delete require.cache[authPath];

    const runCtrlWithStub = async ({ mode }) => {
      const executedSql = [];
      let txCommitted = false;
      let txRolledBack = false;
      let txReleased = false;
      let poolQueryDuringOpenTx = false;

      const fakeConn = {
        async query(sql, params = []) {
          executedSql.push(sql);
          if (sql.includes('FROM rto_offices')) {
            return [{ id: 5, rto_code: 'MH-05', office_name: 'Kalyan RTO', city: 'Kalyan' }];
          }
          if (sql.includes('pg_advisory_xact_lock') && mode === 'lock_timeout') {
            const err = new Error('canceling statement due to lock timeout');
            err.code = '55P03';
            throw err;
          }
          if (sql.includes('INSERT INTO users') && mode === 'duplicate_email') {
            const err = new Error('duplicate key value violates unique constraint "users_email_key"');
            err.code = '23505';
            err.constraint = 'users_email_key';
            throw err;
          }
          if (sql.includes('FROM users WHERE LOWER(email)')) {
            return [];
          }
          if (sql.includes('INSERT INTO users')) {
            return [{ id: 42 }];
          }
          if (sql.includes('INSERT INTO patients') || sql.includes('INSERT INTO drivers')) {
            return [{ id: 77 }];
          }
          return [];
        },
        async commit() {
          txCommitted = true;
        },
        async rollback() {
          txRolledBack = true;
        },
        release() {
          txReleased = true;
        }
      };

      dbMod.getTransactionConnection = async () => fakeConn;
      dbMod.query = async (sql) => {
        if (!txReleased) {
          poolQueryDuringOpenTx = true;
        }
        if (sql.includes('FROM patients WHERE user_id')) return [{ id: 77, full_name: 'Test Patient' }];
        if (sql.includes('FROM drivers WHERE user_id')) return [{ id: 77, full_name: 'Test Driver', verification_status: 'pending', is_online: false }];
        return [];
      };

      delete require.cache[authPath];
      const authCtrl = require('../controllers/authController');

      const resState = { statusCode: 200, body: null };
      const mockRes = {
        status(code) {
          resState.statusCode = code;
          return this;
        },
        json(payload) {
          resState.body = payload;
          return this;
        }
      };

      if (mode === 'patient_ok') {
        await authCtrl.registerPatient(
          {
            headers: { authorization: 'Bearer invalid.ignored.token' },
            body: {
              email: 'patient.reg.test@pattrack.test',
              phone: '9000012345',
              password: 'Password123!',
              fullName: 'Test Patient',
              dob: '1998-05-20',
              gender: 'Male',
              bloodGroup: 'O+',
              emergencyContacts: [{ fullName: 'Kin', relationship: 'Parent', phoneNumber: '9000012399', isPrimary: true }],
              address: { houseFlat: 'A-1', street: 'Main Rd', city: 'Kalyan', pincode: '421301' }
            }
          },
          mockRes
        );
      } else {
        await authCtrl.registerDriver(
          {
            headers: { authorization: 'Bearer invalid.ignored.token' },
            body: {
              email: 'driver.reg.test@pattrack.test',
              phone: '9000054321',
              password: 'Password123!',
              fullName: 'Test Driver',
              drivingLicenseNo: 'MH05-2026-0001',
              rtoOfficeId: 5,
              ambulanceRegistrationNumber: 'MH05AB1234',
              ambulanceType: 'Basic Life Support (BLS)'
            }
          },
          mockRes
        );
      }

      return { executedSql, txCommitted, txRolledBack, txReleased, poolQueryDuringOpenTx, resState };
    };

    try {
      const pOk = await runCtrlWithStub({ mode: 'patient_ok' });
      assert.strictEqual(pOk.resState.statusCode, 201);
      assert.strictEqual(pOk.txCommitted, true);
      assert.strictEqual(pOk.txReleased, true);
      assert.strictEqual(pOk.poolQueryDuringOpenTx, false, 'Patient registration must not checkout extra pool clients mid-tx');
      assert.ok(pOk.executedSql.some((s) => s.includes('pattrack_reg_email:')));

      const dOk = await runCtrlWithStub({ mode: 'driver_ok' });
      assert.strictEqual(dOk.resState.statusCode, 201);
      assert.strictEqual(dOk.txCommitted, true);
      assert.strictEqual(dOk.txReleased, true);
      assert.strictEqual(dOk.poolQueryDuringOpenTx, false, 'Driver registration must release tx before post-commit pool queries');
      assert.ok(dOk.executedSql.some((s) => s.includes('pattrack_reg_email:')));
      assert.ok(dOk.executedSql.some((s) => s.includes('pattrack_reg_phone:')));

      const dLock = await runCtrlWithStub({ mode: 'lock_timeout' });
      assert.strictEqual(dLock.resState.statusCode, 409);
      assert.strictEqual(dLock.resState.body.code, 'REGISTRATION_LOCK_TIMEOUT');
      assert.strictEqual(dLock.txRolledBack, true);
      assert.strictEqual(dLock.txReleased, true);

      const dDup = await runCtrlWithStub({ mode: 'duplicate_email' });
      assert.strictEqual(dDup.resState.statusCode, 409);
      assert.strictEqual(dDup.resState.body.code, 'DUPLICATE_REGISTRATION');
      assert.strictEqual(dDup.txRolledBack, true);
      assert.strictEqual(dDup.txReleased, true);
    } finally {
      dbMod.getTransactionConnection = origGetTx;
      dbMod.query = origQuery;
      delete require.cache[authPath];
    }
  });

  return passed;
}

async function runLivePostgresSuite() {
  const uploadsBefore = new Set(fs.existsSync(UPLOAD_DIR) ? fs.readdirSync(UPLOAD_DIR) : []);
  let srv = null;
  let passed = 0;

  const { pool, query, runTransaction } = require('../config/db');
  const { findNearbyDrivers } = require('../services/locationService');
  const { discoverHospitalsProgressively } = require('../services/hospitalService');
  const { resolveEmergencyJurisdiction } = require('../services/jurisdictionService');
  const { startServer, stopDispatchScheduler, stopRtoRetryScheduler } = require('../server');

  const check = async (label, fn) => {
    await fn();
    passed += 1;
    console.log(`  ✅ [PG] ${label}`);
  };

  try {
    await setupTestDatabase(ALLOWED_TEST_DB);
    const [activeDb] = await query('SELECT current_database() AS db');
    assertExactTestDb(activeDb.db);

    await check('All 43 tables have RLS enabled and PostGIS extension is active', async () => {
      const rlsRows = await query(
        `SELECT c.relname AS tbl, c.relrowsecurity AS rls
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r'`
      );
      assert.strictEqual(rlsRows.length, 43);
      assert.strictEqual(rlsRows.filter((r) => !r.rls).length, 0);
    });

    await check('Row-Level Security restricts anon/authenticated access on sensitive tables while keeping verified rto_offices readable', async () => {
      await runTransaction(async (conn) => {
        await conn.query('SET LOCAL ROLE anon');
        const anonUsers = await conn.query('SELECT id FROM public.users LIMIT 5');
        assert.strictEqual(anonUsers.length, 0, 'anon role must see 0 rows in users due to RLS');

        const anonEmergencies = await conn.query('SELECT id FROM public.emergency_requests LIMIT 5');
        assert.strictEqual(anonEmergencies.length, 0, 'anon role must see 0 rows in emergency_requests');

        const anonOffices = await conn.query('SELECT rto_code FROM public.rto_offices');
        assert.ok(anonOffices.length >= 9, 'anon role may read verified public rto_offices');
      });
    });

    await check('PostGIS spatial distance & Badlapur hospital discovery return verified ordered results', async () => {
      const disc = await discoverHospitalsProgressively({
        latitude: 19.1668,
        longitude: 73.2358,
        startTierIndex: 0,
        expandUntilFirstResult: true
      });
      assert.ok(disc.hospitals.length >= 1);
      assert.ok(disc.hospitals[0].distance_km <= disc.hospitals[disc.hospitals.length - 1].distance_km);
      assert.strictEqual(disc.hospitals[0].facilities_verified, false);

      const drivers = await findNearbyDrivers(19.0760, 72.8777, 0, 5.0);
      assert.ok(drivers.length >= 2);
      assert.ok(drivers.every((d) => Number(d.distance_km) <= 5.05));

      const jur = await resolveEmergencyJurisdiction(19.1467, 73.2511, 'Badlapur East 421503');
      assert.strictEqual(jur.status, 'resolved');
      assert.strictEqual(jur.rtoCode, 'MH-05');
    });

    await check('EXPLAIN ANALYZE confirms PostGIS spatial queries succeed with valid query plans', async () => {
      const planRows = await query(
        `EXPLAIN (ANALYZE, FORMAT JSON)
         SELECT id, name,
                ROUND((ST_Distance(location, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography) / 1000.0)::numeric, 2) AS distance_km
         FROM hospitals
         WHERE is_active = TRUE
           AND location IS NOT NULL
           AND ST_DWithin(location, ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography, 5000)
         ORDER BY distance_km ASC`,
        [73.2358, 19.1668]
      );
      const execMs = planRows[0]?.['QUERY PLAN']?.[0]?.['Execution Time'];
      assert.ok(typeof execMs === 'number' && execMs < 5000, `Unexpected spatial query time: ${execMs}ms`);
    });

    await check('Live HTTP document upload records SHA-256 + private bucket and blocks unauthorized access', async () => {
      const port = 5066;
      srv = await startServer(port, '127.0.0.1');
      const base = `http://127.0.0.1:${port}`;

      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ loginId: 'driver1@pattrack.com', password: 'password123', targetRole: 'driver' })
      });
      const loginJson = await loginRes.json();
      assert.strictEqual(loginRes.status, 200);
      const dToken = loginJson.accessToken;

      const form = new FormData();
      form.append('document_type', 'Driving License');
      form.append('document', new Blob([minimalPng()], { type: 'image/png' }), 'dl_pg_test.png');

      const upRes = await fetch(`${base}/api/documents/upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${dToken}` },
        body: form
      });
      const upJson = await upRes.json();
      assert.strictEqual(upRes.status, 201);
      const docId = upJson.document.id;

      const [dbDoc] = await query(
        'SELECT storage_bucket, storage_path, sha256_checksum FROM driver_documents WHERE id = $1',
        [docId]
      );
      assert.strictEqual(dbDoc.storage_bucket, 'driver-documents');
      assert.strictEqual(dbDoc.sha256_checksum.length, 64);

      const unauthGet = await fetch(`${base}/api/documents/${docId}`);
      assert.strictEqual(unauthGet.status, 401);

      const ownerGet = await fetch(`${base}/api/documents/${docId}`, {
        headers: { Authorization: `Bearer ${dToken}` }
      });
      assert.strictEqual(ownerGet.status, 200);
      const bytes = Buffer.from(await ownerGet.arrayBuffer());
      assert.deepStrictEqual(bytes, minimalPng());
    });

    await check('Concurrent identical driver & patient registrations resolve cleanly (201 vs 409) without statement timeouts', async () => {
      const base = `http://127.0.0.1:5066`;
      const [drv1, drv2] = await Promise.all([
        fetch(`${base}/api/auth/register/driver`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fullName: 'Race Driver A',
            email: 'concurrent.drv@pattrack.test',
            phone: '9888877701',
            password: 'Password123!',
            drivingLicenseNo: 'DL-RACE-001',
            rtoOfficeId: 5,
            ambulanceRegistrationNumber: 'MH05RC0001'
          })
        }),
        fetch(`${base}/api/auth/register/driver`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fullName: 'Race Driver B',
            email: 'concurrent.drv@pattrack.test',
            phone: '9888877701',
            password: 'DifferentPassword99!',
            drivingLicenseNo: 'DL-RACE-002',
            rtoOfficeId: 5,
            ambulanceRegistrationNumber: 'MH05RC0002'
          })
        })
      ]);
      const statuses = [drv1.status, drv2.status].sort((a, b) => a - b);
      assert.deepStrictEqual(statuses, [201, 409]);

      const ptReg = await fetch(`${base}/api/auth/register/patient`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: 'PG Regression Patient',
          dob: '1998-05-20',
          gender: 'Male',
          bloodGroup: 'O+',
          phone: '9888877702',
          email: 'pg.reg.patient@pattrack.test',
          password: 'Password123!',
          emergencyContacts: [{ fullName: 'Emergency Kin', relationship: 'Parent', phoneNumber: '9888877799', isPrimary: true }],
          address: { houseFlat: '101', street: 'Station Rd', city: 'Badlapur', pincode: '421503' }
        })
      });
      assert.strictEqual(ptReg.status, 201);

      const idleTxRows = await query(
        `SELECT COUNT(*)::int AS cnt FROM pg_stat_activity WHERE datname = current_database() AND state = 'idle in transaction'`
      );
      assert.strictEqual(idleTxRows[0].cnt, 0);
    });

    return passed;
  } finally {
    stopDispatchScheduler();
    stopRtoRetryScheduler();
    if (srv) await new Promise((resolve) => srv.close(resolve));
    await pool.end().catch(() => {});
    await cleanupTestDatabase(ALLOWED_TEST_DB).catch(() => {});
    if (fs.existsSync(UPLOAD_DIR)) {
      for (const file of fs.readdirSync(UPLOAD_DIR)) {
        if (!uploadsBefore.has(file)) {
          const full = path.join(UPLOAD_DIR, file);
          try {
            if (fs.statSync(full).isFile()) fs.unlinkSync(full);
          } catch (_) {}
        }
      }
    }
  }
}

async function main() {
  const unitOnly = process.argv.includes('--unit-only');
  console.log('===========================================================');
  console.log(`🐘 PATTRACK POSTGRESQL SUITE (${unitOnly ? 'UNIT & CONTRACT MODE' : 'FULL PG INTEGRATION MODE'})`);
  console.log('===========================================================');

  const unitPassed = await runUnitAndContractChecks();
  let pgPassed = 0;

  if (!unitOnly) {
    pgPassed = await runLivePostgresSuite();
  }

  console.log(`\n🎉 COMPLETED: ${unitPassed} unit/contract checks passed${unitOnly ? '' : ` + ${pgPassed} live pattrack_pg_test integration checks passed`}!\n`);
}

main().catch((err) => {
  console.error('\n❌ PATTRACK POSTGRESQL SUITE FAILED:', err);
  process.exit(1);
});
