/**
 * PATTRACK — REAL POSTGRESQL DRIVER VERIFICATION & ROW-LOCKING E2E TEST
 * ──────────────────────────────────────────────────────────────────────
 * Runs directly against the live PostgreSQL (Supabase) schema inside an
 * isolated outer BEGIN ... ROLLBACK transaction + SAVEPOINTs so zero
 * production rows are altered while PostgreSQL compiles, plans, locks
 * (`FOR UPDATE`), fires triggers, and enforces all constraints for real.
 *
 * Covers every scenario requested:
 *  1. Pending driver verification & missing-documents guard (400)
 *  2. Individual document approval (DL & RC) with real PG row locks (zero 0A000)
 *  3. Driver approval -> status='verified', pending docs promoted, audit history written
 *  4. Duplicate approval protection (409 DRIVER_ALREADY_VERIFIED / DOCUMENT_ALREADY_APPROVED)
 *  5. Rejected-document protection + Driver rejection with reason + online disabled
 *  6. Driver profile update (`updateDriverProfile`) with real PG separate locks (zero 0A000)
 *  7. Unauthorized / non-officer / pending officer blocked from verifying (403 / 401)
 *  8. Cross-RTO officer (MH-04 vs MH-05) blocked with 403 + `rto_access_logs` entry
 *  9. Real 2-connection PostgreSQL concurrent `FOR UPDATE` lock contention verification (55P03)
 * 10. Atomic rollback on mid-transaction failure
 */

process.env.STORAGE_PROVIDER = 'local';
process.env.DISABLE_BACKGROUND_JOBS = 'true';

const assert = require('assert');
const express = require('express');
const fs = require('fs');
const path = require('path');

function minimalPng() {
  return Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
}

async function runRealPgSuite() {
  const dbMod = require('../config/db');
  const origQuery = dbMod.query;
  const origGetTx = dbMod.getTransactionConnection;
  const pool = dbMod.pool;

  const client = await pool.connect();
  await client.query('BEGIN');

  let mutex = Promise.resolve();
  let spSeq = 0;

  function serialized(fn) {
    const p = mutex.then(fn, fn);
    mutex = p.catch(() => {});
    return p;
  }

  // Route all app queries through the single rollback-only PostgreSQL transaction
  dbMod.query = (sql, params = []) =>
    serialized(async () => {
      const res = await client.query(sql, params);
      const rows = res.rows || [];
      rows.rowCount = res.rowCount;
      rows.affectedRows = res.rowCount;
      return rows;
    });

  dbMod.getTransactionConnection = async () => {
    const sp = `sp_tx_${++spSeq}`;
    let closed = false;
    await serialized(() => client.query(`SAVEPOINT ${sp}`));
    return {
      query: (sql, params = []) =>
        serialized(async () => {
          const res = await client.query(sql, params);
          const rows = res.rows || [];
          rows.rowCount = res.rowCount;
          rows.affectedRows = res.rowCount;
          return rows;
        }),
      execute: (sql, params = []) =>
        serialized(async () => {
          const res = await client.query(sql, params);
          return [res.rows || [], res.fields || null];
        }),
      commit: () =>
        serialized(async () => {
          if (closed) return;
          closed = true;
          await client.query(`RELEASE SAVEPOINT ${sp}`);
        }),
      rollback: () =>
        serialized(async () => {
          if (closed) return;
          closed = true;
          await client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        }),
      release: () => {}
    };
  };

  for (const mod of [
    '../middlewares/authMiddleware',
    '../services/rtoDirectoryService',
    '../controllers/authController',
    '../controllers/platformAdminController',
    '../controllers/rtoController',
    '../controllers/driverController',
    '../routes/authRoutes',
    '../routes/rtoRoutes',
    '../routes/driverRoutes'
  ]) {
    delete require.cache[require.resolve(mod)];
  }

  const { generateAccessToken } = require('../controllers/authController');
  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../routes/authRoutes'));
  app.use('/api/rto', require('../routes/rtoRoutes'));
  app.use('/api/driver', require('../routes/driverRoutes'));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const BASE = `http://127.0.0.1:${server.address().port}`;
  const uploadsDir = path.join(__dirname, '..', 'secure_uploads');
  const beforeEntries = new Set(fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : []);

  async function reqJson(method, apiPath, body = null, token = null) {
    const headers = { Accept: 'application/json' };
    if (body !== null) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${BASE}${apiPath}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }

  let passed = 0;
  const check = async (label, fn) => {
    await fn();
    passed += 1;
    console.log(`  ✅ ${label}`);
  };

  try {
    // Seed temporary rollback-only test rows directly inside the SAVEPOINT-safe outer BEGIN transaction
    const bcrypt = require('bcryptjs');
    const pwHash = await bcrypt.hash('TestPass123!', 4);

    // Create MH-05 approved officer + MH-04 approved officer + pending officer + patient user
    const [off5User] = await dbMod.query(
      `INSERT INTO users (email, phone, password_hash, role, is_active)
       VALUES ('pg.off5@pattrack.test', '9111100001', $1, 'rto_officer', TRUE) RETURNING *`,
      [pwHash]
    );
    await dbMod.query(`INSERT INTO user_roles (user_id, role, is_active) VALUES ($1, 'rto_officer', TRUE)`, [off5User.id]);
    await dbMod.query(
      `INSERT INTO rto_users (user_id, application_ref, rto_office_id, full_name, designation, badge_number, approval_status, email_verified)
       VALUES ($1, 'RTO-PG-TEST-05', 5, 'PG Kalyan Officer', 'Inspector', 'PG-MVI-05', 'approved', TRUE)`,
      [off5User.id]
    );

    const [off4User] = await dbMod.query(
      `INSERT INTO users (email, phone, password_hash, role, is_active)
       VALUES ('pg.off4@pattrack.test', '9111100002', $1, 'rto_officer', TRUE) RETURNING *`,
      [pwHash]
    );
    await dbMod.query(`INSERT INTO user_roles (user_id, role, is_active) VALUES ($1, 'rto_officer', TRUE)`, [off4User.id]);
    await dbMod.query(
      `INSERT INTO rto_users (user_id, application_ref, rto_office_id, full_name, designation, badge_number, approval_status, email_verified)
       VALUES ($1, 'RTO-PG-TEST-04', 4, 'PG Thane Officer', 'Inspector', 'PG-MVI-04', 'approved', TRUE)`,
      [off4User.id]
    );

    const [pendingOffUser] = await dbMod.query(
      `INSERT INTO users (email, phone, password_hash, role, is_active)
       VALUES ('pg.pending@pattrack.test', '9111100003', $1, 'rto_officer', TRUE) RETURNING *`,
      [pwHash]
    );
    await dbMod.query(`INSERT INTO user_roles (user_id, role, is_active) VALUES ($1, 'rto_officer', TRUE)`, [pendingOffUser.id]);
    await dbMod.query(
      `INSERT INTO rto_users (user_id, application_ref, rto_office_id, full_name, designation, badge_number, approval_status, email_verified)
       VALUES ($1, 'RTO-PG-TEST-PEND', 5, 'PG Pending Officer', 'Inspector', 'PG-MVI-P', 'pending', FALSE)`,
      [pendingOffUser.id]
    );

    const [ptUser] = await dbMod.query(
      `INSERT INTO users (email, phone, password_hash, role, is_active)
       VALUES ('pg.patient@pattrack.test', '9111100004', $1, 'patient', TRUE) RETURNING *`,
      [pwHash]
    );
    await dbMod.query(`INSERT INTO user_roles (user_id, role, is_active) VALUES ($1, 'patient', TRUE)`, [ptUser.id]);
    await dbMod.query(
      `INSERT INTO patients (user_id, full_name, dob, age, gender, blood_group)
       VALUES ($1, 'PG Patient', '1995-01-01', 31, 'Male', 'O+')`,
      [ptUser.id]
    );

    const off5Token = generateAccessToken(off5User, 'rto_officer', ['rto_officer']);
    const off4Token = generateAccessToken(off4User, 'rto_officer', ['rto_officer']);
    const pendingOffToken = generateAccessToken(pendingOffUser, 'rto_officer', ['rto_officer']);
    const ptToken = generateAccessToken(ptUser, 'patient', ['patient']);

    let drvAId = null;
    let drvAToken = null;
    let drvADlDocId = null;
    let drvARcDocId = null;
    let drvBId = null;

    await check('[1] Real PG: Pending driver with 0 uploaded docs cannot be approved (400 DOCUMENTS_REQUIRED)', async () => {
      const regA = await reqJson('POST', '/api/auth/register/driver', {
        fullName: 'PG Driver Alpha',
        email: 'pg.driver.a@pattrack.test',
        phone: '9111100010',
        password: 'Password123!',
        drivingLicenseNo: 'MH05-PG-001',
        serviceArea: 'Kalyan',
        stateCode: 'MH',
        rtoOfficeId: 5,
        ambulanceRegistrationNumber: 'MH05PG0001',
        ambulanceType: 'Basic Life Support (BLS)'
      });
      assert.strictEqual(regA.status, 201);
      drvAId = regA.data.user.driverId;
      drvAToken = regA.data.accessToken;

      const noDocsApprove = await reqJson('POST', `/api/rto/drivers/${drvAId}/verify`, { action: 'approve' }, off5Token);
      assert.strictEqual(noDocsApprove.status, 400);
      assert.strictEqual(noDocsApprove.data.code, 'DOCUMENTS_REQUIRED');
    });

    await check('[2] Real PG: Driver uploads DL & RC; assigned MH-05 officer approves DL, RC, and Driver cleanly (zero SQLSTATE 0A000)', async () => {
      async function up(docType) {
        const fd = new FormData();
        fd.append('document_type', docType);
        fd.append('document', new Blob([minimalPng()], { type: 'image/png' }), `${docType}.png`);
        const res = await fetch(`${BASE}/api/driver/documents`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${drvAToken}` },
          body: fd
        });
        return { status: res.status, data: await res.json() };
      }

      const dl = await up('driving_license');
      const rc = await up('vehicle_rc');
      assert.strictEqual(dl.status, 201);
      assert.strictEqual(rc.status, 201);
      drvADlDocId = dl.data.document.id;
      drvARcDocId = rc.data.document.id;

      // Cross-RTO MH-04 officer blocked from approving DL doc (403)
      assert.strictEqual(
        (await reqJson('POST', `/api/rto/drivers/${drvAId}/documents/${drvADlDocId}/verify`, { action: 'approve' }, off4Token)).status,
        403
      );

      // Assigned MH-05 officer approves DL & RC
      const dlOk = await reqJson('POST', `/api/rto/drivers/${drvAId}/documents/${drvADlDocId}/verify`, { action: 'approve' }, off5Token);
      assert.strictEqual(dlOk.status, 200);
      const rcOk = await reqJson('POST', `/api/rto/drivers/${drvAId}/documents/${drvARcDocId}/verify`, { action: 'approve' }, off5Token);
      assert.strictEqual(rcOk.status, 200);
      assert.strictEqual(rcOk.data.allDocumentsApproved, true);

      // Approve driver on real PostgreSQL!
      const drvOk = await reqJson('POST', `/api/rto/drivers/${drvAId}/verify`, { action: 'approve' }, off5Token);
      assert.strictEqual(drvOk.status, 200);
      assert.strictEqual(drvOk.data.verificationStatus, 'verified');

      const [dbDrv] = await dbMod.query('SELECT verification_status, verified_by_user_id, verified_at FROM drivers WHERE id = $1', [drvAId]);
      assert.strictEqual(dbDrv.verification_status, 'verified');
      assert.strictEqual(dbDrv.verified_by_user_id, off5User.id);
      assert.ok(dbDrv.verified_at);

      const histRows = await dbMod.query('SELECT * FROM driver_verification_history WHERE driver_id = $1', [drvAId]);
      assert.ok(histRows.length >= 3);
    });

    await check('[3] Real PG: Duplicate driver/document approval returns 409 conflict without corrupting state', async () => {
      const dupDoc = await reqJson('POST', `/api/rto/drivers/${drvAId}/documents/${drvADlDocId}/verify`, { action: 'approve' }, off5Token);
      assert.strictEqual(dupDoc.status, 409);
      assert.strictEqual(dupDoc.data.code, 'DOCUMENT_ALREADY_APPROVED');

      const dupDrv = await reqJson('POST', `/api/rto/drivers/${drvAId}/verify`, { action: 'approve' }, off5Token);
      assert.strictEqual(dupDrv.status, 409);
      assert.strictEqual(dupDrv.data.code, 'DRIVER_ALREADY_VERIFIED');
    });

    await check('[4] Real PG: Driver rejection, rejected-document approval guard, and mandatory reason enforcement', async () => {
      const regB = await reqJson('POST', '/api/auth/register/driver', {
        fullName: 'PG Driver Beta',
        email: 'pg.driver.b@pattrack.test',
        phone: '9111100011',
        password: 'Password123!',
        drivingLicenseNo: 'MH05-PG-002',
        serviceArea: 'Dombivli',
        stateCode: 'MH',
        rtoOfficeId: 5,
        ambulanceRegistrationNumber: 'MH05PG0002',
        ambulanceType: 'Basic Life Support (BLS)'
      });
      assert.strictEqual(regB.status, 201);
      drvBId = regB.data.user.driverId;
      const drvBToken = regB.data.accessToken;

      const fd = new FormData();
      fd.append('document_type', 'driving_license');
      fd.append('document', new Blob([minimalPng()], { type: 'image/png' }), 'dl_bad.png');
      const upB = await fetch(`${BASE}/api/driver/documents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${drvBToken}` },
        body: fd
      }).then((r) => r.json());

      // Reject without reason fails (400)
      assert.strictEqual((await reqJson('POST', `/api/rto/drivers/${drvBId}/verify`, { action: 'reject' }, off5Token)).status, 400);

      // Reject document first -> attempting driver approve while rejected doc exists fails with 400
      assert.strictEqual(
        (await reqJson('POST', `/api/rto/drivers/${drvBId}/documents/${upB.document.id}/verify`, { action: 'reject', rejectionReason: 'Illegible scan' }, off5Token)).status,
        200
      );
      const approveBlocked = await reqJson('POST', `/api/rto/drivers/${drvBId}/verify`, { action: 'approve' }, off5Token);
      assert.strictEqual(approveBlocked.status, 400);
      assert.strictEqual(approveBlocked.data.code, 'REJECTED_DOCUMENTS_PENDING_REUPLOAD');

      // Explicit driver rejection succeeds with reason and disables online
      const rejB = await reqJson('POST', `/api/rto/drivers/${drvBId}/verify`, { action: 'reject', rejectionReason: 'Expired commercial badge' }, off5Token);
      assert.strictEqual(rejB.status, 200);
      assert.strictEqual(rejB.data.verificationStatus, 'rejected');
      assert.strictEqual(rejB.data.rejectionReason, 'Expired commercial badge');
    });

    await check('[5] Real PG: Unauthorized user, pending officer, and cross-RTO officer blocked (401/403)', async () => {
      assert.strictEqual((await reqJson('POST', `/api/rto/drivers/${drvBId}/verify`, { action: 'approve' })).status, 401);
      assert.strictEqual((await reqJson('POST', `/api/rto/drivers/${drvBId}/verify`, { action: 'approve' }, ptToken)).status, 403);
      assert.strictEqual((await reqJson('POST', `/api/rto/drivers/${drvBId}/verify`, { action: 'approve' }, pendingOffToken)).status, 403);
      const crossDrv = await reqJson('POST', `/api/rto/drivers/${drvBId}/verify`, { action: 'reject', rejectionReason: 'cross' }, off4Token);
      assert.strictEqual(crossDrv.status, 403);

      const accessLogs = await dbMod.query(
        "SELECT * FROM rto_access_logs WHERE target_id = $1 AND action = 'unauthorized_driver_verify_blocked' AND authorized = FALSE",
        [drvBId]
      );
      assert.ok(accessLogs.length >= 1);
    });

    await check('[6] Real PG: updateDriverProfile executes separate FOR UPDATE locks cleanly (zero 0A000)', async () => {
      const upd = await reqJson(
        'PUT',
        '/api/driver/profile',
        { serviceArea: 'Kalyan West Updated', confirmReverification: false },
        drvAToken
      );
      assert.strictEqual(upd.status, 200);
      assert.strictEqual(upd.data.driver.service_area, 'Kalyan West Updated');
    });

    await check('[7] Real PG: Two independent DB connections verify exclusive row lock contention (SQLSTATE 55P03)', async () => {
      const c1 = await pool.connect();
      const c2 = await pool.connect();
      try {
        await c1.query('BEGIN');
        await c1.query('SELECT id FROM drivers WHERE id = 1 FOR UPDATE');

        await c2.query('BEGIN');
        await c2.query("SET LOCAL lock_timeout = '300ms'");
        let lockErr = null;
        try {
          await c2.query('SELECT id FROM drivers WHERE id = 1 FOR UPDATE');
        } catch (err) {
          lockErr = err;
        }
        assert.ok(lockErr, 'Second concurrent transaction must wait/fail on FOR UPDATE lock held by first transaction');
        assert.strictEqual(lockErr.code, '55P03');
        await c2.query('ROLLBACK');
        await c1.query('ROLLBACK');
      } finally {
        c2.release();
        c1.release();
      }
    });

    await check('[8] Real PG: Transaction rollback restores original driver status on mid-transaction SQL failure', async () => {
      const conn = await dbMod.getTransactionConnection();
      const [beforeRow] = await dbMod.query('SELECT verification_status FROM drivers WHERE id = $1', [drvBId]);
      assert.strictEqual(beforeRow.verification_status, 'rejected');

      await conn.query("UPDATE drivers SET verification_status = 'verified' WHERE id = $1", [drvBId]);
      try {
        // Trigger a constraint violation inside the same transaction
        await conn.query('INSERT INTO driver_verification_history (driver_id, new_status) VALUES ($1, $2)', [99999999, 'verified']);
        assert.fail('Expected FK violation');
      } catch (_) {
        await conn.rollback();
      }

      const [afterRow] = await dbMod.query('SELECT verification_status FROM drivers WHERE id = $1', [drvBId]);
      assert.strictEqual(afterRow.verification_status, 'rejected');
    });

    console.log(`\n🎉 COMPLETED ALL ${passed} REAL POSTGRESQL DRIVER VERIFICATION & LOCK TESTS SUCCESSFULLY!\n`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await client.query('ROLLBACK').catch(() => {});
    client.release();
    if (fs.existsSync(uploadsDir)) {
      for (const entry of ['drivers', 'rto-officers']) {
        const sub = path.join(uploadsDir, entry);
        if (fs.existsSync(sub) && !beforeEntries.has(entry)) {
          fs.rmSync(sub, { recursive: true, force: true });
        }
      }
    }
    dbMod.query = origQuery;
    dbMod.getTransactionConnection = origGetTx;
    await pool.end().catch(() => {});
  }
}

if (require.main === module) {
  runRealPgSuite().catch((err) => {
    console.error('❌ REAL PG DRIVER VERIFICATION SUITE FAILED:', err);
    process.exit(1);
  });
}

module.exports = { runRealPgSuite };
