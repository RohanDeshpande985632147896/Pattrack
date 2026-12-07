/**
 * PATTRACK — REAL POSTGRESQL & PATIENT SOS SYNCHRONIZATION TEST SUITE
 * ───────────────────────────────────────────────────────────────────
 * Tests complete emergency SOS lifecycle against live Supabase PostgreSQL
 * inside a rollback-only BEGIN ... SAVEPOINT ... ROLLBACK transaction,
 * verifying:
 *  - SOS creation ('searching') -> accept ('accepted') -> 'arrived' ->
 *    'picked_up' -> 'hospital_selected' -> 'completed'
 *  - Authoritative Socket.IO emission on completion + earlier transitions
 *    (even when assigned_rto_office_id is NULL)
 *  - PostgreSQL persistence in emergency_requests, request_status_history,
 *    trip_history, and notifications
 *  - App restart / background / reconnect resync via GET /api/emergency/active
 *    (latestEmergency) & GET /api/emergency/:id/status
 *  - Duplicate completion idempotency & regression blocking
 *  - All Patient SOS button states & anti-regression guards in sosStatus.js
 */

process.env.STORAGE_PROVIDER = 'local';
process.env.DISABLE_BACKGROUND_JOBS = 'true';
process.env.ENABLE_EXPO_PUSH = 'false';

const assert = require('assert');
const http = require('http');
const path = require('path');
const { pathToFileURL } = require('url');
const express = require('express');
const { Server } = require('socket.io');
const { io: createClientSocket } = require(path.join(__dirname, '../../mobile/node_modules/socket.io-client'));

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function runSuite() {
  const dbMod = require('../config/db');
  const pool = dbMod.pool;
  const origQuery = dbMod.query;
  const origGetTx = dbMod.getTransactionConnection;

  const client = await pool.connect();
  await client.query('BEGIN');

  let mutex = Promise.resolve();
  let spSeq = 0;

  function serialized(fn) {
    const p = mutex.then(fn, fn);
    mutex = p.catch(() => {});
    return p;
  }

  async function safeSingleQuery(sql, params = []) {
    return serialized(async () => {
      const sp = `sp_sos_${++spSeq}`;
      await client.query(`SAVEPOINT ${sp}`);
      try {
        const res = await client.query(sql, params);
        await client.query(`RELEASE SAVEPOINT ${sp}`);
        const rows = res.rows || [];
        rows.rowCount = res.rowCount;
        rows.affectedRows = res.rowCount;
        return rows;
      } catch (err) {
        await client.query(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
        throw err;
      }
    });
  }

  dbMod.query = (sql, params = []) => safeSingleQuery(sql, params);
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
    '../services/socketService',
    '../services/pushNotificationService',
    '../services/dispatchService',
    '../controllers/authController',
    '../controllers/emergencyController',
    '../routes/emergencyRoutes',
    '../routes/driverRoutes'
  ]) {
    delete require.cache[require.resolve(mod)];
  }

  const bcrypt = require('bcryptjs');
  const { generateAccessToken } = require('../controllers/authController');
  const { initializeSocket } = require('../services/socketService');
  const emergencyRoutes = require('../routes/emergencyRoutes');
  const driverRoutes = require('../routes/driverRoutes');
  const sosStatusUrl = pathToFileURL(path.resolve(__dirname, '../../mobile/src/utils/sosStatus.js')).href;
  const sosStatus = await import(sosStatusUrl);

  const app = express();
  const httpServer = http.createServer(app);
  const io = new Server(httpServer, { cors: { origin: '*' }, transports: ['websocket', 'polling'] });
  initializeSocket(io);

  app.use(express.json());
  app.use('/api/emergency', emergencyRoutes);
  app.use('/api/driver', driverRoutes);

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const BASE = `http://127.0.0.1:${httpServer.address().port}`;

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

  let ptSock = null;
  let otherPtSock = null;
  const check = async (label, fn) => {
    await fn();
    console.log(`  ✅ ${label}`);
  };

  try {
    const pwHash = await bcrypt.hash('TestPass123!', 4);

    // Seed rollback-only patient, secondary patient (unauthorized check), verified driver, and hospital
    const [ptUser] = await dbMod.query(
      `INSERT INTO users (email, phone, password_hash, role, is_active)
       VALUES ('sos.pt@pattrack.test', '9222200001', $1, 'patient', TRUE) RETURNING *`,
      [pwHash]
    );
    await dbMod.query(`INSERT INTO user_roles (user_id, role, is_active) VALUES ($1, 'patient', TRUE)`, [ptUser.id]);
    const [ptRow] = await dbMod.query(
      `INSERT INTO patients (user_id, full_name, dob, age, gender, blood_group)
       VALUES ($1, 'SOS Sync Patient', '1994-05-10', 32, 'Male', 'O+') RETURNING *`,
      [ptUser.id]
    );

    const [otherPtUser] = await dbMod.query(
      `INSERT INTO users (email, phone, password_hash, role, is_active)
       VALUES ('sos.other@pattrack.test', '9222200002', $1, 'patient', TRUE) RETURNING *`,
      [pwHash]
    );
    await dbMod.query(`INSERT INTO user_roles (user_id, role, is_active) VALUES ($1, 'patient', TRUE)`, [otherPtUser.id]);
    await dbMod.query(
      `INSERT INTO patients (user_id, full_name, dob, age, gender, blood_group)
       VALUES ($1, 'Other Patient', '1992-01-01', 34, 'Female', 'A+')`,
      [otherPtUser.id]
    );

    const [drvUser] = await dbMod.query(
      `INSERT INTO users (email, phone, password_hash, role, is_active)
       VALUES ('sos.drv@pattrack.test', '9222200003', $1, 'driver', TRUE) RETURNING *`,
      [pwHash]
    );
    await dbMod.query(`INSERT INTO user_roles (user_id, role, is_active) VALUES ($1, 'driver', TRUE)`, [drvUser.id]);
    const [drvRow] = await dbMod.query(
      `INSERT INTO drivers (user_id, full_name, phone_number, email, driving_license_no, service_area, rto_office_id, verification_status, is_online)
       VALUES ($1, 'SOS Test Driver', '9222200003', 'sos.drv@pattrack.test', 'MH05-SOS-777', 'Kalyan', 5, 'verified', TRUE) RETURNING *`,
      [drvUser.id]
    );
    await dbMod.query(
      `INSERT INTO driver_rto_assignments (driver_id, rto_office_id, is_active) VALUES ($1, 5, TRUE)`,
      [drvRow.id]
    );
    await dbMod.query(
      `INSERT INTO ambulances (driver_id, registration_number, ambulance_type)
       VALUES ($1, 'MH05SOS7777', 'Advanced Life Support (ALS)')`,
      [drvRow.id]
    );
    await dbMod.query(
      `INSERT INTO driver_locations (driver_id, latitude, longitude, updated_at)
       VALUES ($1, 19.2403, 73.1305, NOW())`,
      [drvRow.id]
    );

    const [hospRow] = await dbMod.query(
      `INSERT INTO hospitals (name, address, latitude, longitude, contact_number, emergency_helpline, trauma_level, is_verified, is_active)
       VALUES ('Apex Trauma Center Kalyan', 'Agra Rd, Kalyan West', 19.2450, 73.1350, '02512200000', '02512200001', 'Level 1', TRUE, TRUE)
       RETURNING *`
    );

    const ptToken = generateAccessToken(ptUser, 'patient', ['patient']);
    const otherPtToken = generateAccessToken(otherPtUser, 'patient', ['patient']);
    const drvToken = generateAccessToken(drvUser, 'driver', ['driver']);

    const receivedAccepted = [];
    const receivedStatuses = [];

    ptSock = createClientSocket(BASE, {
      auth: { token: ptToken },
      transports: ['websocket']
    });
    await new Promise((resolve, reject) => {
      ptSock.once('connect', resolve);
      ptSock.once('connect_error', reject);
    });
    ptSock.emit('join:patient', ptRow.id);
    ptSock.on('emergency:accepted', (p) => receivedAccepted.push(p));
    ptSock.on('emergency:status_update', (p) => receivedStatuses.push(p));
    await sleep(100);

    let olderEmId = null;
    let activeEmId = null;

    await check('[1] Patient SOS button mapping covers every lifecycle state including Red SOS & RED COMPLETED', () => {
      const idleBtn = sosStatus.getPatientSosButtonPresentation({ emergencyStatus: 'idle' });
      assert.strictEqual(idleBtn.isRed, true);
      assert.strictEqual(idleBtn.label, 'SOS');

      const submittedBtn = sosStatus.getPatientSosButtonPresentation({ emergencyStatus: 'pending', isSubmittingSOS: true });
      assert.strictEqual(submittedBtn.isGrey, true);
      assert.strictEqual(submittedBtn.label, 'REQUEST SENT');

      const searchBtn = sosStatus.getPatientSosButtonPresentation({ emergencyStatus: 'searching', radiusInfo: { searchRadiusKm: 10 } });
      assert.strictEqual(searchBtn.isGrey, true);
      assert.strictEqual(searchBtn.label, 'FINDING AMBULANCE');

      const assignedBtn = sosStatus.getPatientSosButtonPresentation({ emergencyStatus: 'accepted', hasLiveTelemetry: false });
      assert.strictEqual(assignedBtn.isRed, false);
      assert.strictEqual(assignedBtn.label, 'DRIVER ASSIGNED');

      const onWayBtn = sosStatus.getPatientSosButtonPresentation({ emergencyStatus: 'accepted', hasLiveTelemetry: true });
      assert.strictEqual(onWayBtn.isRed, false);
      assert.strictEqual(onWayBtn.label, 'ON THE WAY');

      const arrivedBtn = sosStatus.getPatientSosButtonPresentation({ emergencyStatus: 'arrived' });
      assert.strictEqual(arrivedBtn.isRed, false);
      assert.strictEqual(arrivedBtn.label, 'DRIVER REACHED');
      assert.notStrictEqual(arrivedBtn.label, 'COMPLETED');

      const journeyBtn = sosStatus.getPatientSosButtonPresentation({ emergencyStatus: 'picked_up' });
      assert.strictEqual(journeyBtn.isRed, false);
      assert.strictEqual(journeyBtn.label, 'JOURNEY STARTED');

      const hospBtn = sosStatus.getPatientSosButtonPresentation({
        emergencyStatus: 'hospital_selected',
        hospitalName: 'Apex Trauma Center Kalyan'
      });
      assert.strictEqual(hospBtn.isRed, false);
      assert.strictEqual(hospBtn.label, 'JOURNEY STARTED');

      const completedBtn = sosStatus.getPatientSosButtonPresentation({
        emergencyStatus: 'completed',
        hospitalName: 'Apex Trauma Center Kalyan'
      });
      assert.strictEqual(completedBtn.isRed, true);
      assert.strictEqual(completedBtn.tone, 'red_completed');
      assert.strictEqual(completedBtn.label, 'COMPLETED');
    });

    await check('[2] SOS creation -> accept -> arrived -> picked_up -> hospital_selected emits Socket.IO & persists PostgreSQL', async () => {
      // First create & cancel an older emergency so we can later verify old notification rejection
      const oldSos = await reqJson('POST', '/api/emergency/sos', {
        latitude: 19.2400,
        longitude: 73.1300,
        pickup_address: 'Old Kalyan Pin'
      }, ptToken);
      assert.strictEqual(oldSos.status, 201);
      olderEmId = oldSos.data.emergencyRequest.id;
      await reqJson('POST', '/api/emergency/cancel', { emergencyRequestId: olderEmId, reason: 'Old test cancel' }, ptToken);

      // Now create the active emergency
      receivedAccepted.length = 0;
      receivedStatuses.length = 0;

      const sos = await reqJson('POST', '/api/emergency/sos', {
        latitude: 19.2403,
        longitude: 73.1305,
        pickup_address: 'Shivaji Chowk, Kalyan West'
      }, ptToken);
      assert.strictEqual(sos.status, 201);
      activeEmId = sos.data.emergencyRequest.id;
      assert.strictEqual(sos.data.emergencyRequest.status, 'searching');

      // Active lookup while searching
      const active1 = await reqJson('GET', '/api/emergency/active', null, ptToken);
      assert.strictEqual(active1.status, 200);
      assert.strictEqual(active1.data.hasActiveEmergency, true);
      assert.strictEqual(active1.data.emergency.status, 'searching');

      // Driver accepts -> must emit both emergency:accepted AND emergency:status_update (accepted)
      const acc = await reqJson('POST', '/api/emergency/accept', { emergencyRequestId: activeEmId }, drvToken);
      assert.strictEqual(acc.status, 200);
      await sleep(120);
      assert.ok(receivedAccepted.some((e) => Number(e.requestId) === activeEmId && e.status === 'accepted'));
      assert.ok(receivedStatuses.some((e) => Number(e.requestId) === activeEmId && e.newStatus === 'accepted'));

      // Driver arrives at pickup -> arrived (must NOT be completed)
      const arr = await reqJson('POST', '/api/emergency/status', { emergencyRequestId: activeEmId, newStatus: 'arrived' }, drvToken);
      assert.strictEqual(arr.status, 200);
      assert.strictEqual(arr.data.status, 'arrived');

      // Driver picks up -> picked_up
      const pick = await reqJson('POST', '/api/emergency/status', { emergencyRequestId: activeEmId, newStatus: 'picked_up' }, drvToken);
      assert.strictEqual(pick.status, 200);
      assert.strictEqual(pick.data.status, 'picked_up');

      // Driver selects hospital -> hospital_selected
      const hosp = await reqJson('POST', '/api/emergency/confirm-hospital', {
        emergencyRequestId: activeEmId,
        hospitalId: hospRow.id
      }, drvToken);
      assert.strictEqual(hosp.status, 200);
      assert.strictEqual(hosp.data.status, 'hospital_selected');

      await sleep(150);
      assert.ok(receivedStatuses.some((e) => Number(e.requestId) === activeEmId && e.newStatus === 'arrived'));
      assert.ok(receivedStatuses.some((e) => Number(e.requestId) === activeEmId && e.newStatus === 'picked_up'));
      assert.ok(receivedStatuses.some((e) => Number(e.requestId) === activeEmId && e.newStatus === 'hospital_selected'));
    });

    await check('[3] Final trip completion persists PostgreSQL status/history/trip/notification & emits Socket.IO COMPLETED', async () => {
      receivedStatuses.length = 0;

      const comp = await reqJson('POST', '/api/emergency/status', {
        emergencyRequestId: activeEmId,
        newStatus: 'completed',
        hospitalId: hospRow.id,
        totalDistanceKm: 3.6,
        notes: 'Delivered safely to Apex Trauma Center Kalyan'
      }, drvToken);

      assert.strictEqual(comp.status, 200);
      assert.strictEqual(comp.data.status, 'completed');
      assert.strictEqual(Number(comp.data.requestId), activeEmId);

      await sleep(150);
      const completedEvt = receivedStatuses.find(
        (e) => Number(e.requestId) === activeEmId && e.newStatus === 'completed'
      );
      assert.ok(completedEvt, 'Expected Socket.IO emergency:status_update with newStatus="completed"');
      assert.strictEqual(completedEvt.status, 'completed');
      assert.strictEqual(Number(completedEvt.emergencyRequestId), activeEmId);
      assert.strictEqual(completedEvt.hospital.name, 'Apex Trauma Center Kalyan');

      // Verify PostgreSQL tables updated atomically
      const [dbEm] = await dbMod.query('SELECT status, completed_at, selected_hospital_id FROM emergency_requests WHERE id = $1', [activeEmId]);
      assert.strictEqual(dbEm.status, 'completed');
      assert.ok(dbEm.completed_at);
      assert.strictEqual(dbEm.selected_hospital_id, hospRow.id);

      const [dbTrip] = await dbMod.query('SELECT status, hospital_id FROM trip_history WHERE emergency_request_id = $1', [activeEmId]);
      assert.strictEqual(dbTrip.status, 'completed');
      assert.strictEqual(dbTrip.hospital_id, hospRow.id);

      const notifRows = await dbMod.query(
        'SELECT notification_type, data_payload FROM notifications WHERE user_id = $1 ORDER BY id ASC',
        [ptUser.id]
      );
      const types = notifRows.map((n) => n.notification_type);
      assert.ok(types.includes('driver_arrived'));
      assert.ok(types.includes('journey_started'));
      assert.ok(types.includes('emergency_completed'));
    });

    await check('[4] Background / close-reopen / disconnect recovery via /active (latestEmergency) & /:id/status', async () => {
      // Simulate app restart or foreground wakeup after completion:
      // /api/emergency/active keeps hasActiveEmergency=false for compatibility, AND provides latestEmergency='completed'
      const activeAfter = await reqJson('GET', '/api/emergency/active', null, ptToken);
      assert.strictEqual(activeAfter.status, 200);
      assert.strictEqual(activeAfter.data.hasActiveEmergency, false);
      assert.strictEqual(activeAfter.data.emergency, null);
      assert.ok(activeAfter.data.latestEmergency);
      assert.strictEqual(Number(activeAfter.data.latestEmergency.id), activeEmId);
      assert.strictEqual(activeAfter.data.latestEmergency.status, 'completed');
      assert.strictEqual(activeAfter.data.latestEmergency.hospital_name, 'Apex Trauma Center Kalyan');
      assert.strictEqual(sosStatus.shouldRestoreCompletedEmergency(activeAfter.data.latestEmergency, null), true);

      // Direct status sync endpoint
      const byId = await reqJson('GET', `/api/emergency/${activeEmId}/status`, null, ptToken);
      assert.strictEqual(byId.status, 200);
      assert.strictEqual(byId.data.emergency.status, 'completed');

      // Other patient must be forbidden (403)
      const forbidden = await reqJson('GET', `/api/emergency/${activeEmId}/status`, null, otherPtToken);
      assert.strictEqual(forbidden.status, 403);
    });

    await check('[5] Duplicate completion idempotency & stale/old-notification anti-regression guards', async () => {
      receivedStatuses.length = 0;

      // Duplicate completion API call returns 200 idempotently
      const dupComp = await reqJson('POST', '/api/emergency/status', {
        emergencyRequestId: activeEmId,
        newStatus: 'completed',
        hospitalId: hospRow.id
      }, drvToken);
      assert.strictEqual(dupComp.status, 200);
      assert.strictEqual(dupComp.data.alreadyCompleted, true);
      assert.strictEqual(dupComp.data.status, 'completed');

      // Attempting to regress or cancel completed trip returns 400
      const regApi = await reqJson('POST', '/api/emergency/status', {
        emergencyRequestId: activeEmId,
        newStatus: 'arrived'
      }, drvToken);
      assert.strictEqual(regApi.status, 400);

      // Client-side anti-regression state machine checks (Edge Cases 9 & 10)
      const completedState = { status: 'completed', requestId: activeEmId };

      // 1) Duplicate completed event allowed idempotently
      const dupClient = sosStatus.shouldApplyEmergencyUpdate(
        completedState,
        sosStatus.normalizeIncomingEmergencyPayload({ emergencyRequestId: activeEmId, newStatus: 'completed' })
      );
      assert.strictEqual(dupClient.apply, true);

      // 2) Stale earlier milestone on SAME requestId blocked (e.g. delayed 'arrived', 'searching', 'accepted')
      for (const staleStatus of ['pending', 'searching', 'accepted', 'arrived', 'picked_up', 'hospital_selected', 'cancelled']) {
        const dec = sosStatus.shouldApplyEmergencyUpdate(
          completedState,
          sosStatus.normalizeIncomingEmergencyPayload({ emergencyRequestId: activeEmId, newStatus: staleStatus })
        );
        assert.strictEqual(dec.apply, false, `Expected completed state to reject regression to "${staleStatus}"`);
      }

      // 3) Delayed notification from OLDER requestId blocked
      const oldNotif = sosStatus.shouldApplyEmergencyUpdate(
        completedState,
        sosStatus.normalizeIncomingEmergencyPayload({ emergencyRequestId: olderEmId, newStatus: 'searching' })
      );
      assert.strictEqual(oldNotif.apply, false);
      assert.strictEqual(oldNotif.reason, 'older_request_id');

      // 4) Cancelled older/same trip NEVER passes shouldRestoreCompletedEmergency
      assert.strictEqual(sosStatus.shouldRestoreCompletedEmergency({ id: olderEmId, status: 'cancelled' }), false);

      // 5) Dismissed completed ID is suppressed until a newer requestId arrives
      assert.strictEqual(sosStatus.shouldRestoreCompletedEmergency({ id: activeEmId, status: 'completed' }, activeEmId), false);
      const newerReq = sosStatus.shouldApplyEmergencyUpdate(
        completedState,
        sosStatus.normalizeIncomingEmergencyPayload({ emergencyRequestId: activeEmId + 1, newStatus: 'searching' }),
        { dismissedCompletedRequestId: activeEmId }
      );
      assert.strictEqual(newerReq.apply, true);
    });

    console.log('\n🎉 COMPLETED ALL 5 REAL POSTGRESQL + MOBILE SOS SYNCHRONIZATION TEST GROUPS!');
  } finally {
    if (ptSock) ptSock.disconnect();
    if (otherPtSock) otherPtSock.disconnect();
    io.close();
    httpServer.close();
    await serialized(() => client.query('ROLLBACK')).catch(() => {});
    client.release();
    dbMod.query = origQuery;
    dbMod.getTransactionConnection = origGetTx;
    await pool.end();
  }
}

runSuite().catch((err) => {
  console.error('❌ EMERGENCY SOS SYNC TEST FAILED:', err);
  process.exit(1);
});
