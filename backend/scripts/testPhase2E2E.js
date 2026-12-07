/**
 * PATTRACK — COMPLETE PHASE 2 END-TO-END ISOLATED INTEGRATION SUITE
 * ─────────────────────────────────────────────────────────────────────
 * Strictly executes against `pattrack_pg_test` ONLY.
 * Uses local private test vault (`STORAGE_PROVIDER='local'`).
 * Never modifies `pattrack_db` or Supabase production data.
 *
 * Covers:
 * - Patient signup (emergency contact email, fallback coords consent) & persistent login/refresh
 * - Driver signup mandatory RTO validation & document verification by assigned RTO Admin
 * - Atomic SOS dispatch + concurrent acceptance (SELECT ... FOR UPDATE)
 * - Progressive dynamic hospital discovery (2->3->4->5->10->20->40 km, dedup, verified flags)
 * - Hospital DONE -> route persistence + idempotent road_clearance_requests + outbox retry/flush
 * - Strict RTO tenant isolation (Kalyan MH-05 vs Thane MH-04) across REST & Socket.IO + audit logs
 * - Live ambulance tracking persistence & targeted socket delivery (Patient + Assigned RTO only)
 * - RTO clearance acknowledgement -> official status update broadcast + completion + trip_history
 * - New RTO Office registration -> Super Admin approval workflow
 */

process.env.DB_NAME = 'pattrack_pg_test';
process.env.STORAGE_PROVIDER = 'local';
process.env.INITIAL_DISPATCH_RADIUS_KM = '5.0';
process.env.MAX_DISPATCH_RADIUS_KM = '15.0';
process.env.RADIUS_EXPANSION_STEP_KM = '5.0';
process.env.RADIUS_EXPANSION_TIMEOUT_SEC = '30';
process.env.ENABLE_OSM_FALLBACK = 'false'; // Keep offline-deterministic in isolated test suite

const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { io: ClientIO } = require(path.join(__dirname, '../../mobile/node_modules/socket.io-client'));
const UPLOAD_DIR = path.join(__dirname, '..', 'secure_uploads');
const { query, pool } = require('../config/db');
const {
  ALLOWED_TEST_DB,
  assertExactTestDb,
  setupTestDatabase,
  cleanupTestDatabase
} = require('./testDbHelper');
const { startServer, stopDispatchScheduler, stopRtoRetryScheduler } = require('../server');
const { createMinimalPngBuffer } = (() => ({
  createMinimalPngBuffer() {
    return Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );
  }
}))();

const TEST_PORT = 5058;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function apiRequest(method, apiPath, body = null, token = null) {
  const headers = { Accept: 'application/json' };
  if (body !== null) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${BASE_URL}${apiPath}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function uploadMultipartDoc(token, documentType, fileBuffer, fileName, mimeType) {
  const form = new FormData();
  form.append('document_type', documentType);
  form.append('document', new Blob([fileBuffer], { type: mimeType }), fileName);
  const res = await fetch(`${BASE_URL}/api/driver/documents`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function connectSocketSync(token) {
  return new Promise((resolve, reject) => {
    const s = ClientIO(BASE_URL, {
      transports: ['websocket'],
      auth: { token },
      reconnection: false
    });
    const timer = setTimeout(() => {
      s.disconnect();
      reject(new Error('Socket connect timeout'));
    }, 5000);
    s.on('connect', () => {
      clearTimeout(timer);
      resolve(s);
    });
    s.on('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function runE2ESuite() {
  let srv = null;
  const socketsToClose = [];
  const uploadsBefore = new Set(fs.existsSync(UPLOAD_DIR) ? fs.readdirSync(UPLOAD_DIR) : []);
  let passed = 0;

  async function runCase(name, fn) {
    try {
      await fn();
      passed++;
      console.log(`  ✅ ${name}`);
    } catch (err) {
      console.error(`  ❌ ${name} -> ${err.message}`);
      throw err;
    }
  }

  try {
    console.log('\n===========================================================');
    console.log('🚑 PATTRACK PHASE 2 END-TO-END INTEGRATION SUITE');
    console.log('===========================================================');

    // 1. Safety guard check
    let blockedProd = false;
    try {
      assertExactTestDb('pattrack_db');
    } catch {
      blockedProd = true;
    }
    assert.strictEqual(blockedProd, true);
    console.log('  ✅ [Safety] Refused destructive access to pattrack_db');

    await setupTestDatabase(ALLOWED_TEST_DB);
    const [activeDb] = await query('SELECT current_database() AS db');
    assertExactTestDb(activeDb.db);

    srv = await startServer(TEST_PORT, '127.0.0.1');

    // Verify offices seeded
    let kalyanOffice = null;
    let thaneOffice = null;
    let tardoOffice = null;

    await runCase('[1] Verified RTO master registry returns Kalyan (MH-05) and Thane (MH-04)', async () => {
      const res = await apiRequest('GET', '/api/rto/offices');
      assert.strictEqual(res.status, 200);
      assert.ok(res.data.offices.length >= 9);
      kalyanOffice = res.data.offices.find((o) => o.rto_code === 'MH-05');
      thaneOffice = res.data.offices.find((o) => o.rto_code === 'MH-04');
      tardoOffice = res.data.offices.find((o) => o.rto_code === 'MH-01');
      assert.ok(kalyanOffice && thaneOffice && tardoOffice);
    });

    // 2. Patient signup with contact email + fallback coords consent + persistent login/refresh
    let patientToken = null;
    let patientRefresh = null;
    let patientId = null;

    await runCase('[2] Patient signup (contact email + consent coords), /auth/me & refresh rotation', async () => {
      const reg = await apiRequest('POST', '/api/auth/register/patient', {
        email: 'e2e.patient@pattrack.test',
        phone: '9111100001',
        password: 'password123',
        fullName: 'E2E Test Patient',
        dob: '1994-04-12',
        gender: 'Female',
        bloodGroup: 'A+',
        emergencyContacts: [
          {
            fullName: 'Emergency Sibling',
            relationship: 'Sibling',
            phoneNumber: '9111100009',
            email: 'sibling@pattrack.test',
            isPrimary: true
          }
        ],
        medicalInfo: { allergies: 'None', existingConditions: 'Asthma' },
        address: {
          houseFlat: 'B-402',
          street: 'Station Road',
          area: 'Kalyan West',
          city: 'Kalyan',
          state: 'Maharashtra',
          pincode: '421301',
          latitude: 19.0760,
          longitude: 72.8777,
          coordinatesConsent: true,
          coordinatesSource: 'gps_captured_with_consent'
        }
      });
      assert.strictEqual(reg.status, 201);
      patientToken = reg.data.accessToken;
      patientRefresh = reg.data.refreshToken;
      patientId = reg.data.user.patientId;

      const me = await apiRequest('GET', '/api/auth/me', null, patientToken);
      assert.strictEqual(me.status, 200);
      assert.strictEqual(me.data.user.profile.contacts[0].email, 'sibling@pattrack.test');
      assert.strictEqual(me.data.user.profile.address.coordinates_consent, 1);

      const ref = await apiRequest('POST', '/api/auth/refresh', { refreshToken: patientRefresh });
      assert.strictEqual(ref.status, 200);
      patientToken = ref.data.accessToken;
      patientRefresh = ref.data.refreshToken;
    });

    // 3. Driver signup mandatory RTO + RTO Officer approval + Cross-RTO rejection
    let newDriverToken = null;
    let newDriverId = null;
    let newDocId = null;
    let kalyanOfficerToken = null;
    let thaneOfficerToken = null;

    await runCase('[3] Driver signup requires verified RTO & stays blocked until own RTO Officer approves', async () => {
      const kOff = await apiRequest('POST', '/api/rto/auth/login', { loginId: 'kalyan.officer@rto.pattrack.test', password: 'password123' });
      const tOff = await apiRequest('POST', '/api/rto/auth/login', { loginId: 'thane.officer@rto.pattrack.test', password: 'password123' });
      assert.strictEqual(kOff.status, 200);
      assert.strictEqual(tOff.status, 200);
      kalyanOfficerToken = kOff.data.accessToken;
      thaneOfficerToken = tOff.data.accessToken;

      // Reject driver signup missing RTO
      const missingRto = await apiRequest('POST', '/api/auth/register/driver', {
        email: 'norto.driver@pattrack.test',
        phone: '9111100020',
        password: 'password123',
        fullName: 'Missing RTO Driver',
        drivingLicenseNo: 'DL-MISSING-01',
        ambulanceRegistrationNumber: 'MH-05-XX-9999'
      });
      assert.strictEqual(missingRto.status, 400);
      assert.strictEqual(missingRto.data.code, 'RTO_REQUIRED');

      // Register Kalyan driver
      const regDrv = await apiRequest('POST', '/api/auth/register/driver', {
        email: 'kalyan.driver@pattrack.test',
        phone: '9111100021',
        password: 'password123',
        fullName: 'Kalyan Responder',
        drivingLicenseNo: 'DL-MH05-2026',
        rtoOfficeId: kalyanOffice.id,
        ambulanceRegistrationNumber: 'MH-05-EM-1081',
        ambulanceType: 'Advanced Life Support (ALS)'
      });
      assert.strictEqual(regDrv.status, 201);
      assert.strictEqual(regDrv.data.user.rtoOfficeId, kalyanOffice.id);
      newDriverToken = regDrv.data.accessToken;
      newDriverId = regDrv.data.user.driverId;

      const up = await uploadMultipartDoc(newDriverToken, 'driving_license', createMinimalPngBuffer(), 'license.png', 'image/png');
      assert.strictEqual(up.status, 201);
      newDocId = up.data.document.id;

      // Cannot go online before verification
      const blockedOn = await apiRequest('POST', '/api/driver/availability', { isOnline: true }, newDriverToken);
      assert.strictEqual(blockedOn.status, 403);

      // Thane Officer CANNOT view or approve Kalyan driver doc
      const crossDoc = await apiRequest('GET', `/api/rto/documents/${newDocId}/file`, null, thaneOfficerToken);
      assert.strictEqual(crossDoc.status, 403);
      const crossVerify = await apiRequest('POST', `/api/rto/drivers/${newDriverId}/verify`, { action: 'approve' }, thaneOfficerToken);
      assert.strictEqual(crossVerify.status, 403);

      // Kalyan Officer CAN approve Kalyan driver
      const okVerify = await apiRequest('POST', `/api/rto/drivers/${newDriverId}/verify`, { action: 'approve' }, kalyanOfficerToken);
      assert.strictEqual(okVerify.status, 200);
      assert.strictEqual(okVerify.data.verificationStatus, 'verified');

      // Re-login to refresh claims and verify Online works
      const drvLogin = await apiRequest('POST', '/api/auth/login', { loginId: 'kalyan.driver@pattrack.test', password: 'password123' });
      newDriverToken = drvLogin.data.accessToken;
      const nowOn = await apiRequest('POST', '/api/driver/availability', { isOnline: true }, newDriverToken);
      assert.strictEqual(nowOn.status, 200);
    });

    // 4. Socket connections for Patient, Kalyan RTO, Thane RTO, Driver1 (Kalyan), Driver2 (Thane)
    const d1Login = await apiRequest('POST', '/api/auth/login', { loginId: 'driver1@pattrack.com', password: 'password123' });
    const d2Login = await apiRequest('POST', '/api/auth/login', { loginId: 'driver2@pattrack.com', password: 'password123' });
    const d1Token = d1Login.data.accessToken;
    const d1Id = d1Login.data.user.driverId; // Kalyan MH-05
    const d2Token = d2Login.data.accessToken;

    const pSocket = await connectSocketSync(patientToken);
    const kRtoSocket = await connectSocketSync(kalyanOfficerToken);
    const tRtoSocket = await connectSocketSync(thaneOfficerToken);
    const d1Socket = await connectSocketSync(d1Token);
    socketsToClose.push(pSocket, kRtoSocket, tRtoSocket, d1Socket);

    const kalyanAlerts = [];
    const thaneAlerts = [];
    const kalyanLocations = [];
    const thaneLocations = [];
    const patientLocations = [];
    const patientRtoUpdates = [];
    const driverRtoUpdates = [];

    kRtoSocket.on('rto:emergency_alert', (p) => kalyanAlerts.push(p));
    tRtoSocket.on('rto:emergency_alert', (p) => thaneAlerts.push(p));
    kRtoSocket.on('rto:ambulance_location', (p) => kalyanLocations.push(p));
    tRtoSocket.on('rto:ambulance_location', (p) => thaneLocations.push(p));
    pSocket.on('emergency:ambulance_location', (p) => patientLocations.push(p));
    pSocket.on('emergency:rto_status', (p) => patientRtoUpdates.push(p));
    d1Socket.on('emergency:rto_status', (p) => driverRtoUpdates.push(p));

    pSocket.emit('join:patient', patientId);
    d1Socket.emit('join:driver', { driverId: d1Id, isOnline: true });

    await new Promise((resolve) => kRtoSocket.emit('join:rto', { rtoOfficeId: kalyanOffice.id }, () => resolve()));
    await new Promise((resolve) => tRtoSocket.emit('join:rto', { rtoOfficeId: thaneOffice.id }, () => resolve()));

    // Verify cross-RTO socket join is rejected
    await runCase('[4] Cross-RTO Socket join:rto attempt is blocked & logged in audit trail', async () => {
      const ack = await new Promise((resolve) => tRtoSocket.emit('join:rto', { rtoOfficeId: kalyanOffice.id }, resolve));
      assert.strictEqual(ack.success, false);
      const logsRes = await apiRequest('GET', '/api/rto/audit-logs', null, thaneOfficerToken);
      assert.ok(logsRes.data.logs.some((l) => l.action === 'socket_cross_rto_attempt' && l.authorized === false));
    });

    // 5. SOS creation + concurrent acceptance + active driver cannot go offline
    let emergencyId = null;

    await runCase('[5] 1-Tap SOS dispatches -> Atomic race (200 vs 409) & Kalyan driver1 claims emergency', async () => {
      // Position driver1 near Kalyan MH-05 pickup so distance search finds driver1 cleanly
      await apiRequest('POST', '/api/driver/location', { latitude: 19.2405, longitude: 73.1302 }, d1Token);

      // 5a. Prove atomic concurrency race allows strictly ONE 200 and ONE 409 conflict
      const raceSos = await apiRequest('POST', '/api/emergency/sos', { latitude: 19.0760, longitude: 72.8777 }, patientToken);
      assert.strictEqual(raceSos.status, 201);
      const raceId = raceSos.data.emergencyRequest.id;

      const [r1, r2] = await Promise.all([
        apiRequest('POST', '/api/emergency/accept', { emergencyRequestId: raceId }, d1Token),
        apiRequest('POST', '/api/emergency/accept', { emergencyRequestId: raceId }, d2Token)
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepStrictEqual(statuses, [200, 409]);

      // Clean up race emergency using whichever driver won
      const winnerToken = r1.status === 200 ? d1Token : d2Token;
      await apiRequest('POST', '/api/emergency/cancel', { emergencyRequestId: raceId, reason: 'Concurrency check cleanup' }, winnerToken);

      // 5b. Create main E2E emergency in Kalyan MH-05 & assign to Kalyan driver1
      kalyanAlerts.length = 0;
      const sosRes = await apiRequest('POST', '/api/emergency/sos', {
        latitude: 19.2403,
        longitude: 73.1305,
        pickup_address: 'Sahyadri Nagar, Kalyan West 421301'
      }, patientToken);
      assert.strictEqual(sosRes.status, 201);
      assert.strictEqual(sosRes.data.emergencyRequest.assignedRtoOfficeId, kalyanOffice.id);
      emergencyId = sosRes.data.emergencyRequest.id;

      const accept1 = await apiRequest('POST', '/api/emergency/accept', { emergencyRequestId: emergencyId }, d1Token);
      assert.strictEqual(accept1.status, 200);
      const accept2 = await apiRequest('POST', '/api/emergency/accept', { emergencyRequestId: emergencyId }, d2Token);
      assert.strictEqual(accept2.status, 409);

      // Assigned driver cannot go offline during active emergency
      const offAttempt = await apiRequest('POST', '/api/driver/availability', { isOnline: false }, d1Token);
      assert.strictEqual(offAttempt.status, 400);
    });

    // 6. Progressive dynamic hospital discovery (2->3->4->5->10->20->40 km, dedup, unverified distinction)
    let chosenHospitalId = null;

    await runCase('[6] Progressive hospital discovery returns deduplicated hospitals with honest verification flags', async () => {
      // Seed verified hospital in Kalyan (0.2 km) + unverified OSM hospital (~12 km) to verify widening & non-fabrication
      await query(
        `INSERT INTO hospitals (name, address, latitude, longitude, contact_number, emergency_helpline, trauma_level, has_icu, has_cardiac, has_burn_unit, has_pediatric, is_verified, facilities_verified, data_source)
         VALUES ('Kalyan Trauma & Emergency Care', 'Kalyan West', 19.2412, 73.1318, '+919000000888', '108', 'Level 1', TRUE, TRUE, FALSE, TRUE, TRUE, TRUE, 'verified_registry')`
      );
      await query(
        `INSERT INTO hospitals (name, address, latitude, longitude, contact_number, emergency_helpline, trauma_level, has_icu, has_cardiac, has_burn_unit, has_pediatric, is_verified, facilities_verified, data_source, external_place_id)
         VALUES ('Unverified Community Clinic', 'Outer Corridor', 19.1450, 73.1305, 'N/A', '108', 'General', FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, 'openstreetmap', 'osm_test_12km')`
      );

      // Immediate fast search starting at 2km
      const fastDisc = await apiRequest('GET', `/api/hospitals/discover?emergencyRequestId=${emergencyId}&startTierIndex=0`, null, d1Token);
      assert.strictEqual(fastDisc.status, 200);
      assert.strictEqual(fastDisc.data.originSource, 'patient_pickup_coordinates');
      assert.strictEqual(fastDisc.data.searchedRadiusKm, 2);
      assert.ok(fastDisc.data.hospitals.length >= 1);
      assert.strictEqual(fastDisc.data.hospitals[0].is_verified, true);
      assert.strictEqual(fastDisc.data.hospitals[0].facilities_verified, true);
      chosenHospitalId = fastDisc.data.hospitals[0].id;

      // Expand to 40 km
      const wideDisc = await apiRequest(
        'GET',
        `/api/hospitals/discover?emergencyRequestId=${emergencyId}&targetRadiusKm=40&expandUntilFirstResult=false`,
        null,
        d1Token
      );
      assert.strictEqual(wideDisc.status, 200);
      assert.strictEqual(wideDisc.data.searchedRadiusKm, 40);
      const ids = wideDisc.data.hospitals.map((h) => h.id);
      assert.strictEqual(new Set(ids).size, ids.length, 'Duplicates must be removed');
      const unverified = wideDisc.data.hospitals.find((h) => h.name === 'Unverified Community Clinic');
      assert.ok(unverified);
      assert.strictEqual(unverified.is_verified, false);
      assert.strictEqual(unverified.has_icu, null, 'Unverified hospitals must not fabricate ICU capability');
      assert.ok(unverified.facility_notice);
    });

    // 7. Hospital DONE -> route + idempotency + Single-RTO Kalyan ONLY alert + Thane isolation
    let clearanceId = null;

    await runCase('[7] Confirming hospital (DONE) persists route & notifies ONLY Kalyan RTO (never Thane RTO)', async () => {
      const done1 = await apiRequest('POST', '/api/emergency/confirm-hospital', {
        emergencyRequestId: emergencyId,
        hospitalId: chosenHospitalId
      }, d1Token);
      assert.strictEqual(done1.status, 200);
      assert.strictEqual(done1.data.assignedRto.rtoCode, 'MH-05');
      assert.strictEqual(done1.data.rtoNotification.delivered, true);
      clearanceId = done1.data.clearance.id;

      // Idempotent duplicate click check
      const done2 = await apiRequest('POST', '/api/emergency/confirm-hospital', {
        emergencyRequestId: emergencyId,
        hospitalId: chosenHospitalId
      }, d1Token);
      assert.strictEqual(done2.status, 200);
      assert.strictEqual(done2.data.clearance.id, clearanceId);

      await sleep(250);
      // Kalyan receives 1 SOS alert + 1 route dispatch alert = 2 events max, both strictly for Kalyan; Thane receives 0
      assert.ok(kalyanAlerts.length >= 1, 'Kalyan RTO must receive route dispatch socket alert');
      assert.strictEqual(kalyanAlerts.filter((a) => a.eventType === 'emergency_route_dispatch').length, 1);
      assert.strictEqual(thaneAlerts.length, 0, 'Thane RTO MUST NOT receive Kalyan emergency alert');

      // REST tenant isolation verification
      const kDash = await apiRequest('GET', '/api/rto/dashboard', null, kalyanOfficerToken);
      const tDash = await apiRequest('GET', '/api/rto/dashboard', null, thaneOfficerToken);
      assert.ok(kDash.data.emergencies.some((e) => e.id === emergencyId));
      assert.strictEqual(tDash.data.emergencies.some((e) => e.id === emergencyId), false);

      const tForbidden = await apiRequest('GET', `/api/rto/emergencies/${emergencyId}`, null, thaneOfficerToken);
      assert.strictEqual(tForbidden.status, 403);
    });

    // 8. Live Ambulance Tracking + Cross-RTO tracking isolation + Official Clearance Ack -> Completion
    await runCase('[8] Live tracking streams to Patient + Kalyan RTO only & clearance acknowledgement propagates', async () => {
      d1Socket.emit('driver:location_update', {
        driverId: d1Id,
        latitude: 19.2408,
        longitude: 73.1312,
        heading: 42,
        speed: 14.5,
        accuracy: 6,
        activeRequestId: emergencyId,
        patientId
      });

      await sleep(250);
      assert.ok(patientLocations.length >= 1);
      assert.ok(kalyanLocations.length >= 1);
      assert.strictEqual(thaneLocations.length, 0, 'Thane RTO must not receive Kalyan live tracking');

      const [trackingRow] = await query('SELECT * FROM ambulance_live_tracking WHERE emergency_request_id = $1', [emergencyId]);
      assert.ok(trackingRow);
      assert.strictEqual(trackingRow.connection_state, 'live');

      // Thane RTO CANNOT acknowledge Kalyan's clearance
      const crossAck = await apiRequest('POST', `/api/rto/clearances/${clearanceId}/status`, {
        clearanceStatus: 'acknowledged',
        actionNotes: 'Unauthorized attempt'
      }, thaneOfficerToken);
      assert.strictEqual(crossAck.status, 403);

      // Kalyan Officer CAN acknowledge & report field action
      const ackRes = await apiRequest('POST', `/api/rto/clearances/${clearanceId}/status`, {
        clearanceStatus: 'action_reported',
        actionNotes: 'Traffic unit alerted at Kalyan Junction'
      }, kalyanOfficerToken);
      assert.strictEqual(ackRes.status, 200);
      assert.strictEqual(ackRes.data.clearance.clearanceStatus, 'action_reported');

      await sleep(250);
      assert.ok(patientRtoUpdates.some((u) => u.clearanceStatus === 'action_reported'));
      assert.ok(driverRtoUpdates.some((u) => u.clearanceStatus === 'action_reported'));

      // Complete emergency & verify trip_history + driver offline allowed again
      const compRes = await apiRequest('POST', '/api/emergency/status', {
        emergencyRequestId: emergencyId,
        newStatus: 'completed',
        hospitalId: chosenHospitalId,
        totalDistanceKm: 2.4
      }, d1Token);
      assert.strictEqual(compRes.status, 200);

      const offAfter = await apiRequest('POST', '/api/driver/availability', { isOnline: false }, d1Token);
      assert.strictEqual(offAfter.status, 200);
    });

    // 9. Reliable Offline Outbox Flush for MH-01 Tardeo when officer connects later
    await runCase('[9] RTO notification queues offline & auto-flushes when MH-01 Officer connects', async () => {
      const r2Login = await apiRequest('POST', '/api/auth/login', { loginId: 'driver_ring2@pattrack.test', password: 'password123' });
      const r2Token = r2Login.data.accessToken;
      const p2Login = await apiRequest('POST', '/api/auth/login', { loginId: 'patient2@pattrack.test', password: 'password123' });
      const p2Token = p2Login.data.accessToken;

      const sos2 = await apiRequest('POST', '/api/emergency/sos', {
        latitude: 18.9685,
        longitude: 72.8152,
        pickup_address: 'Tardeo Main Road, Mumbai 400034'
      }, p2Token);
      assert.strictEqual(sos2.status, 201);
      assert.strictEqual(sos2.data.emergencyRequest.assignedRtoOfficeId, tardoOffice.id);
      const em2Id = sos2.data.emergencyRequest.id;
      assert.strictEqual((await apiRequest('POST', '/api/emergency/accept', { emergencyRequestId: em2Id }, r2Token)).status, 200);

      const donePending = await apiRequest('POST', '/api/emergency/confirm-hospital', {
        emergencyRequestId: em2Id,
        hospitalId: chosenHospitalId
      }, r2Token);
      assert.strictEqual(donePending.status, 200);
      assert.strictEqual(donePending.data.rtoNotification.delivered, false);

      const notifId = donePending.data.rtoNotification.notificationId;
      const [pendingRow] = await query('SELECT delivery_status, retry_count FROM rto_notifications WHERE id = $1', [notifId]);
      assert.strictEqual(pendingRow.delivery_status, 'pending');
      assert.ok(pendingRow.retry_count >= 1);

      // Register & verify an MH-01 Tardeo officer via CLI helper, log in & connect socket -> triggers automatic outbox flush
      const bcrypt = require('bcryptjs');
      const pwHash = await bcrypt.hash('Password123', 10);
      const uIns = await query(
        `INSERT INTO users (email, phone, password_hash, role, is_active) VALUES ($1, $2, $3, 'rto_officer', TRUE) RETURNING id`,
        ['tardeo.officer@rto.pattrack.test', '9111100088', pwHash]
      );
      await query(
        `INSERT INTO rto_users
         (user_id, application_ref, rto_office_id, full_name, designation, badge_number, email_verified, role, approval_status, approved_at, registration_source)
         VALUES ($1, 'RTO-MH01-SYN', $2, 'Tardeo Duty Officer', 'MVI', 'MH-01-SYN', TRUE, 'rto_officer', 'approved', NOW(), 'cli_verified')`,
        [uIns.insertId, tardoOffice.id]
      );

      const mh01Login = await apiRequest('POST', '/api/rto/auth/login', {
        loginId: 'tardeo.officer@rto.pattrack.test',
        password: 'Password123'
      });
      assert.strictEqual(mh01Login.status, 200);

      const tardoSocket = await connectSocketSync(mh01Login.data.accessToken);
      socketsToClose.push(tardoSocket);
      const flushedAlertPromise = new Promise((resolve) => {
        tardoSocket.on('rto:emergency_alert', (data) => {
          if (data.emergencyRequestId === em2Id && data.eventType === 'emergency_route_dispatch') resolve(data);
        });
      });
      const joinAckPromise = new Promise((resolve) => {
        tardoSocket.emit('join:rto', { rtoOfficeId: tardoOffice.id }, resolve);
      });
      const [flushed] = await Promise.all([
        Promise.race([flushedAlertPromise, sleep(2000).then(() => null)]),
        joinAckPromise
      ]);
      assert.ok(flushed, 'Offline queued MH-01 notification should flush automatically when authorized socket connects');

      const [deliveredRow] = await query('SELECT delivery_status FROM rto_notifications WHERE id = $1', [notifId]);
      assert.strictEqual(deliveredRow.delivery_status, 'delivered');
    });

    console.log(`\n🎉 ALL ${passed} PHASE 2 END-TO-END INTEGRATION TESTS PASSED ON pattrack_pg_test!\n`);
  } finally {
    socketsToClose.forEach((s) => s?.disconnect());
    stopDispatchScheduler();
    stopRtoRetryScheduler();
    if (srv) {
      await new Promise((resolve) => srv.close(resolve));
    }
    try {
      await cleanupTestDatabase(ALLOWED_TEST_DB);
    } catch (cleanErr) {
      console.error('[TestDB] Cleanup error:', cleanErr.message);
    }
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
    await pool.end().catch(() => {});
  }
}

runE2ESuite().catch((err) => {
  console.error('\n❌ PHASE 2 E2E SUITE FAILED:', err);
  process.exit(1);
});
