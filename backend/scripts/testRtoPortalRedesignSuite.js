/**
 * PATTRACK — RTO OFFICER PORTAL REDESIGN ISOLATED INTEGRATION SUITE
 * ─────────────────────────────────────────────────────────────────────
 * Runs strictly against isolated `pattrack_pg_test` ONLY.
 * Uses local private test vault (`STORAGE_PROVIDER='local'`).
 * Never modifies `pattrack_db` or Supabase production data.
 */

process.env.DB_NAME = 'pattrack_pg_test';
process.env.STORAGE_PROVIDER = 'local';
process.env.ENABLE_OSM_FALLBACK = 'false';

const path = require('path');
const fs = require('fs');
const assert = require('assert');
const { execFileSync } = require('child_process');
const { io: ClientIO } = require(path.join(__dirname, '../../mobile/node_modules/socket.io-client'));
const UPLOAD_DIR = path.join(__dirname, '..', 'secure_uploads');
const { query, pool } = require('../config/db');
const {
  ALLOWED_TEST_DB,
  assertExactTestDb,
  setupTestDatabase,
  cleanupTestDatabase
} = require('./testDbHelper');
const { resolveEmergencyJurisdiction } = require('../services/jurisdictionService');
const { startServer, stopDispatchScheduler, stopRtoRetryScheduler } = require('../server');

function minimalPng() {
  return Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
}

const TEST_PORT = 5059;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runVerifyCli(cliArgs) {
  return execFileSync(process.execPath, [path.join(__dirname, 'verifyRtoOfficer.js'), ...cliArgs], {
    env: { ...process.env, DB_NAME: ALLOWED_TEST_DB },
    encoding: 'utf8',
    stdio: 'pipe'
  });
}

async function apiReq(method, apiPath, body = null, token = null) {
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

async function fetchBinaryDoc(apiPath, token) {
  const res = await fetch(`${BASE_URL}${apiPath}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` }
  });
  const buf = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    contentType: res.headers.get('content-type') || '',
    buf
  };
}

async function registerOfficerMultipart(fields, token = null) {
  const form = new FormData();
  Object.entries(fields).forEach(([k, v]) => {
    if (v !== undefined && v !== null) form.append(k, String(v));
  });
  form.append('verificationDocument', new Blob([minimalPng()], { type: 'image/png' }), 'officer_id.png');
  const headers = token ? { Authorization: `Bearer ${token}` } : {};
  const res = await fetch(`${BASE_URL}/api/rto/auth/register`, {
    method: 'POST',
    headers,
    body: form
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function uploadDriverDoc(token, docType) {
  const form = new FormData();
  form.append('document_type', docType);
  form.append('document', new Blob([minimalPng()], { type: 'image/png' }), `${docType}.png`);
  const res = await fetch(`${BASE_URL}/api/driver/documents`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function connectSocket(token) {
  return new Promise((resolve, reject) => {
    const sock = ClientIO(BASE_URL, { auth: { token }, transports: ['websocket'], forceNew: true });
    const t = setTimeout(() => {
      sock.disconnect();
      reject(new Error('Socket timeout'));
    }, 5000);
    sock.on('connect', () => {
      clearTimeout(t);
      resolve(sock);
    });
    sock.on('connect_error', (err) => {
      clearTimeout(t);
      reject(err);
    });
  });
}

async function runSuite() {
  assertExactTestDb(ALLOWED_TEST_DB);
  assertExactTestDb(process.env.DB_NAME);

  const uploadsBefore = new Set(fs.existsSync(UPLOAD_DIR) ? fs.readdirSync(UPLOAD_DIR) : []);
  const socketsToClose = [];
  let srv = null;
  let passed = 0;

  const runCase = async (name, fn) => {
    process.stdout.write(`  -> ${name} ... `);
    await fn();
    passed += 1;
    console.log('PASS');
  };

  try {
    await setupTestDatabase(ALLOWED_TEST_DB);
    srv = await startServer(TEST_PORT, '127.0.0.1');

    const officesRes = await apiReq('GET', '/api/rto/offices');
    assert.strictEqual(officesRes.status, 200);
    const offices = officesRes.data.offices;
    const kalyan = offices.find((o) => o.rto_code === 'MH-05');
    const thane = offices.find((o) => o.rto_code === 'MH-04');
    assert.ok(kalyan && thane);

    // 1. Old removed endpoints must not exist (404 on removed mount / 401 before protected RTO middleware)
    await runCase('[1] Obsolete platform onboarding & invitation endpoints are completely removed', async () => {
      assert.strictEqual((await apiReq('POST', '/api/platform/auth/login', {})).status, 404);
      assert.strictEqual((await apiReq('POST', '/api/rto/onboarding/first-admin/register', {})).status, 401);
      assert.strictEqual((await apiReq('POST', '/api/rto/onboarding/first-admin/activate', {})).status, 401);
      assert.strictEqual((await apiReq('POST', '/api/rto/offices/register', {})).status, 401);
    });

    // 2. Authoritative Maharashtra RTO Jurisdiction Mapping
    await runCase('[2] Authoritative jurisdiction resolution handles Badlapur/Kalyan vs Thane/Bhiwandi vs unassigned', async () => {
      const checks = [
        { lat: 19.1467109, lng: 73.251106, addr: 'Current Real-Time GPS Location', expectCode: 'MH-05', label: 'Badlapur GPS' },
        { lat: 19.2403, lng: 73.1305, addr: 'Sahyadri Nagar, Kalyan 421301', expectCode: 'MH-05', label: 'Kalyan PIN' },
        { lat: 19.2184, lng: 73.0867, addr: 'Phadke Road, Dombivli East 421201', expectCode: 'MH-05', label: 'Dombivli' },
        { lat: 19.2158, lng: 73.1546, addr: 'Ulhasnagar Camp 3, 421003', expectCode: 'MH-05', label: 'Ulhasnagar' },
        { lat: 19.1923, lng: 73.2047, addr: 'Ambernath West 421501', expectCode: 'MH-05', label: 'Ambernath' },
        { lat: 19.2581, lng: 73.3917, addr: 'Murbad Taluka 421401', expectCode: 'MH-05', label: 'Murbad' },
        { lat: 19.2938, lng: 73.0658, addr: 'Bhiwandi Bypass 421302', expectCode: 'MH-04', label: 'Bhiwandi -> Thane MH-04' },
        { lat: 19.4566, lng: 73.3171, addr: 'Shahapur Highway 421601', expectCode: 'MH-04', label: 'Shahapur -> Thane MH-04' },
        { lat: 19.0771, lng: 73.0006, addr: 'Sector 17, Vashi 400703', expectCode: 'MH-43', label: 'Vashi' },
        { lat: 19.0361, lng: 73.0617, addr: 'Sector 12, Kharghar 410210', expectCode: 'MH-46', label: 'Kharghar -> Panvel MH-46' },
        { lat: 19.2307, lng: 72.8567, addr: 'Borivali West 400092', expectCode: 'MH-47', label: 'Borivali' },
        { lat: 19.4700, lng: 72.8000, addr: 'Virar West 401303', expectCode: 'MH-48', label: 'Virar' }
      ];
      for (const c of checks) {
        const res = await resolveEmergencyJurisdiction({ latitude: c.lat, longitude: c.lng, pickupAddress: c.addr });
        assert.strictEqual(res.resolved, true, `${c.label} should resolve`);
        assert.strictEqual(res.rtoCode, c.expectCode, `${c.label} expected ${c.expectCode}, got ${res.rtoCode}`);
      }

      // Out-of-coverage location must become unassigned_needs_review (never fabricate)
      const outside = await resolveEmergencyJurisdiction({
        latitude: 18.5204,
        longitude: 73.8567,
        pickupAddress: 'Shivajinagar, Pune 411005'
      });
      assert.strictEqual(outside.resolved, false);
      assert.strictEqual(outside.rtoOfficeId, null);
      assert.strictEqual(outside.jurisdictionStatus, 'unassigned_needs_review');
    });

    // 3. Officer registration -> ID proof -> blocked until Admin approves -> approved login -> cross-office isolation
    let platformToken = null;
    let kalyanToken = null;
    let thaneToken = null;
    let newOfficerId = null;

    await runCase('[3] Officer registration stays pending until Admin approves; obsolete peer routes removed & single login works', async () => {
      const paLogin = await apiReq('POST', '/api/rto/platform/auth/login', {
        loginId: 'platform.admin@pattrack.test',
        password: 'password123'
      });
      assert.strictEqual(paLogin.status, 200);
      platformToken = paLogin.data.accessToken;

      kalyanToken = (await apiReq('POST', '/api/rto/auth/login', { loginId: 'kalyan.officer@rto.pattrack.test', password: 'password123' })).data.accessToken;
      thaneToken = (await apiReq('POST', '/api/rto/auth/login', { loginId: 'thane.officer@rto.pattrack.test', password: 'password123' })).data.accessToken;
      assert.ok(kalyanToken && thaneToken);

      // Obsolete peer-officer approval route must not exist for officers
      assert.strictEqual((await apiReq('GET', '/api/rto/officers', null, kalyanToken)).status, 404);

      // Block privilege injection
      const priv = await registerOfficerMultipart({
        fullName: 'Malicious',
        email: 'bad.officer@rto.pattrack.test',
        phone: '9222200001',
        rtoOfficeId: kalyan.id,
        designation: 'Inspector',
        badgeNumber: 'BAD-001',
        password: 'Password123',
        role: 'rto_officer',
        approvalStatus: 'approved'
      });
      assert.strictEqual(priv.status, 403);

      // Valid Kalyan officer registration
      const reg = await registerOfficerMultipart({
        fullName: 'Kalyan New Officer',
        email: 'kalyan.new@rto.pattrack.test',
        phone: '9222200002',
        rtoOfficeId: kalyan.id,
        designation: 'Assistant Motor Vehicle Inspector',
        badgeNumber: 'MH-05-NEW-09',
        password: 'Password123'
      });
      assert.strictEqual(reg.status, 201);
      assert.strictEqual(reg.data.approvalStatus, 'pending');

      // Pending login blocked
      const pendingLogin = await apiReq('POST', '/api/rto/auth/login', {
        loginId: 'kalyan.new@rto.pattrack.test',
        password: 'Password123'
      });
      assert.strictEqual(pendingLogin.status, 403);
      assert.strictEqual(pendingLogin.data.code, 'RTO_ACCOUNT_PENDING');

      // Password-verified status lookup works
      const st = await apiReq('POST', '/api/rto/applications/status', {
        email: 'kalyan.new@rto.pattrack.test',
        password: 'Password123',
        applicationRef: reg.data.applicationRef
      });
      assert.strictEqual(st.status, 200);
      assert.strictEqual(st.data.application.approvalStatus, 'pending');
      assert.strictEqual('applicationType' in st.data.application, false);

      // Admin sees pending officer application and approves after checking document
      const listRes = await apiReq('GET', `/api/rto/platform/applications?rtoOfficeId=${kalyan.id}`, null, platformToken);
      const pendingRow = listRes.data.applications.find((o) => o.email === 'kalyan.new@rto.pattrack.test');
      assert.ok(pendingRow);
      newOfficerId = pendingRow.id;

      // Cross-office Thane officer CANNOT view Admin documents, approve officers, or view Kalyan dashboard
      assert.strictEqual((await apiReq('GET', `/api/rto/platform/documents/${pendingRow.documents[0].id}/file`, null, thaneToken)).status, 403);
      assert.strictEqual((await apiReq('POST', `/api/rto/platform/applications/${newOfficerId}/decision`, { action: 'approve' }, thaneToken)).status, 403);
      assert.strictEqual((await apiReq('GET', `/api/rto/dashboard?rtoOfficeId=${kalyan.id}`, null, thaneToken)).status, 403);

      // Admin inspects doc & approves officer
      assert.strictEqual((await apiReq('GET', `/api/rto/platform/documents/${pendingRow.documents[0].id}/file`, null, platformToken)).status, 200);
      const appRes = await apiReq('POST', `/api/rto/platform/applications/${newOfficerId}/decision`, { action: 'approve' }, platformToken);
      assert.strictEqual(appRes.status, 200);

      // Newly approved officer can now log in via main Officer Login page & inspect dashboard/capabilities
      const nowLogin = await apiReq('POST', '/api/rto/auth/login', {
        loginId: 'kalyan.new@rto.pattrack.test',
        password: 'Password123'
      });
      assert.strictEqual(nowLogin.status, 200);
      assert.ok(nowLogin.data.accessToken);

      const dashRes = await apiReq('GET', '/api/rto/dashboard', null, nowLogin.data.accessToken);
      assert.strictEqual(dashRes.status, 200);
      assert.strictEqual(dashRes.data.office.rtoCode, 'MH-05');
      assert.strictEqual(dashRes.data.jurisdictions.length, 9);
      assert.strictEqual(dashRes.data.capabilities.googleMapsServerConfigured, false);

      // Forgot password fails cleanly with SMTP_NOT_CONFIGURED when SMTP env vars are unset
      const fp = await apiReq('POST', '/api/rto/auth/forgot-password', { email: 'kalyan.new@rto.pattrack.test' });
      assert.strictEqual(fp.status, 503);
      assert.strictEqual(fp.data.code, 'SMTP_NOT_CONFIGURED');

      // CLI verification utility approves a pending officer strictly inside pattrack_pg_test
      const cliReg = await registerOfficerMultipart({
        fullName: 'Kalyan CLI Officer',
        email: 'kalyan.cli@rto.pattrack.test',
        phone: '9222200003',
        rtoOfficeId: kalyan.id,
        designation: 'Motor Vehicle Inspector',
        badgeNumber: 'MH-05-CLI-10',
        password: 'Password123'
      });
      assert.strictEqual(cliReg.status, 201);
      runVerifyCli([
        '--approve',
        '--rto-code',
        'MH-05',
        '--email',
        'kalyan.cli@rto.pattrack.test',
        '--notes',
        'CLI test verification'
      ]);
      const cliLogin = await apiReq('POST', '/api/rto/auth/login', {
        loginId: 'kalyan.cli@rto.pattrack.test',
        password: 'Password123'
      });
      assert.strictEqual(cliLogin.status, 200);
    });

    // 4. Granular Driver & Document Review (License + Vehicle RC)
    await runCase('[4] Granular Driver Document Review & Driver Approval strictly scoped to Kalyan RTO', async () => {
      const drvReg = await apiReq('POST', '/api/auth/register/driver', {
        email: 'badlapur.driver@pattrack.test',
        phone: '9222200010',
        password: 'password123',
        fullName: 'Badlapur Ambulance Driver',
        drivingLicenseNo: 'MH05-DL-8811',
        serviceArea: 'Badlapur & Ambernath',
        rtoOfficeId: kalyan.id,
        ambulanceRegistrationNumber: 'MH-05-AB-8811',
        ambulanceType: 'Basic Life Support (BLS)'
      });
      assert.strictEqual(drvReg.status, 201);
      const drvTok = drvReg.data.accessToken;
      const drvId = drvReg.data.user.driverId;

      const dlDoc = (await uploadDriverDoc(drvTok, 'driving_license')).data.document;
      const rcDoc = (await uploadDriverDoc(drvTok, 'vehicle_rc')).data.document;

      // Rejecting without reason fails with 400
      const noReason = await apiReq('POST', `/api/rto/drivers/${drvId}/documents/${rcDoc.id}/verify`, { action: 'reject' }, kalyanToken);
      assert.strictEqual(noReason.status, 400);

      // Cross-office Thane officer CANNOT inspect binary DL/RC files or verify Kalyan driver/docs
      assert.strictEqual((await fetchBinaryDoc(`/api/rto/documents/${dlDoc.id}/file`, thaneToken)).status, 403);
      assert.strictEqual((await fetchBinaryDoc(`/api/rto/documents/${rcDoc.id}/file`, thaneToken)).status, 403);
      assert.strictEqual((await apiReq('POST', `/api/rto/drivers/${drvId}/documents/${dlDoc.id}/verify`, { action: 'approve' }, thaneToken)).status, 403);

      // Kalyan officer previews valid PNG DL & RC files, approves DL & RC, then approves driver
      const dlFile = await fetchBinaryDoc(`/api/rto/documents/${dlDoc.id}/file`, kalyanToken);
      const rcFile = await fetchBinaryDoc(`/api/rto/documents/${rcDoc.id}/file`, kalyanToken);
      assert.strictEqual(dlFile.status, 200);
      assert.strictEqual(rcFile.status, 200);
      assert.ok(dlFile.contentType.includes('image/png'));
      assert.ok(rcFile.contentType.includes('image/png'));
      assert.strictEqual(dlFile.buf.subarray(0, 4).toString('hex'), '89504e47');
      assert.strictEqual(rcFile.buf.subarray(0, 4).toString('hex'), '89504e47');

      assert.strictEqual((await apiReq('POST', `/api/rto/drivers/${drvId}/documents/${dlDoc.id}/verify`, { action: 'approve' }, kalyanToken)).status, 200);
      assert.strictEqual((await apiReq('POST', `/api/rto/drivers/${drvId}/documents/${rcDoc.id}/verify`, { action: 'approve' }, kalyanToken)).status, 200);
      const drvApprove = await apiReq('POST', `/api/rto/drivers/${drvId}/verify`, { action: 'approve' }, kalyanToken);
      assert.strictEqual(drvApprove.status, 200);
      assert.strictEqual(drvApprove.data.verificationStatus, 'verified');
    });

    // 5. Real-time SOS -> Immediate Jurisdiction Alert to MH-05 ONLY -> Accept -> Telemetry -> Hospital -> History
    await runCase('[5] Real-time SOS at Badlapur alerts Kalyan RTO immediately (Thane receives 0) & tracks full lifecycle', async () => {
      const ptLogin = await apiReq('POST', '/api/auth/login', { loginId: 'patient@pattrack.com', password: 'password123' });
      const d1Login = await apiReq('POST', '/api/auth/login', { loginId: 'driver1@pattrack.com', password: 'password123' });
      const ptToken = ptLogin.data.accessToken;
      const d1Token = d1Login.data.accessToken;
      const d1Id = d1Login.data.user.driverId;

      // Move driver1 near Badlapur for this test SOS
      await apiReq('POST', '/api/driver/location', { latitude: 19.1500, longitude: 73.2550 }, d1Token);

      const kSocket = await connectSocket(kalyanToken);
      const tSocket = await connectSocket(thaneToken);
      const dSocket = await connectSocket(d1Token);
      socketsToClose.push(kSocket, tSocket, dSocket);

      const kAlerts = [];
      const tAlerts = [];
      const kStatusUpdates = [];
      const kLocations = [];
      const tLocations = [];

      kSocket.on('rto:emergency_alert', (p) => kAlerts.push(p));
      tSocket.on('rto:emergency_alert', (p) => tAlerts.push(p));
      kSocket.on('rto:emergency_status', (p) => kStatusUpdates.push(p));
      kSocket.on('rto:ambulance_location', (p) => kLocations.push(p));
      tSocket.on('rto:ambulance_location', (p) => tLocations.push(p));

      await new Promise((r) => kSocket.emit('join:rto', { rtoOfficeId: kalyan.id }, r));
      await new Promise((r) => tSocket.emit('join:rto', { rtoOfficeId: thane.id }, r));
      dSocket.emit('join:driver', { driverId: d1Id, isOnline: true });
      await sleep(100);

      // Patient triggers SOS at Badlapur coordinates
      const sos = await apiReq('POST', '/api/emergency/sos', {
        latitude: 19.1467,
        longitude: 73.2511,
        pickup_address: 'Katrap, Badlapur East 421503'
      }, ptToken);
      assert.strictEqual(sos.status, 201);
      assert.strictEqual(sos.data.emergencyRequest.assignedRtoOfficeId, kalyan.id);
      assert.strictEqual(sos.data.emergencyRequest.jurisdictionStatus, 'resolved');
      const emId = sos.data.emergencyRequest.id;

      await sleep(200);
      assert.strictEqual(kAlerts.length, 1, 'Kalyan RTO must receive immediate SOS alert');
      assert.strictEqual(kAlerts[0].emergencyRequestId, emId);
      assert.strictEqual(kAlerts[0].emergencyStatus, 'searching');
      assert.strictEqual(kAlerts[0].rtoOffice.rtoCode, 'MH-05');
      assert.strictEqual(tAlerts.length, 0, 'Thane RTO must NEVER receive Badlapur SOS');

      // Also verify authenticated caller gets 404 on old removed RTO routes
      assert.strictEqual((await apiReq('POST', '/api/rto/offices/register', {}, kalyanToken)).status, 404);
      assert.strictEqual((await apiReq('POST', '/api/rto/onboarding/first-admin/register', {}, kalyanToken)).status, 404);

      // Driver accepts & streams live GPS -> Kalyan receives live status + telemetry even before hospital selection
      assert.strictEqual((await apiReq('POST', '/api/emergency/accept', { emergencyRequestId: emId }, d1Token)).status, 200);
      await sleep(150);
      assert.ok(kStatusUpdates.some((s) => s.newStatus === 'accepted'));

      dSocket.emit('driver:location_update', {
        driverId: d1Id,
        latitude: 19.1490,
        longitude: 73.2540,
        heading: 120,
        speed: 45,
        accuracy: 5,
        activeRequestId: emId
      });
      await sleep(150);
      assert.ok(kLocations.length >= 1, 'Kalyan RTO must receive live ambulance telemetry');
      assert.strictEqual(tLocations.length, 0, 'Thane RTO must receive 0 telemetry');

      // Driver arrives at patient, picks up, previews hospital route, and confirms hospital -> RTO road clearance
      assert.strictEqual((await apiReq('POST', '/api/emergency/status', { emergencyRequestId: emId, newStatus: 'arrived' }, d1Token)).status, 200);
      assert.strictEqual((await apiReq('POST', '/api/emergency/status', { emergencyRequestId: emId, newStatus: 'picked_up' }, d1Token)).status, 200);

      const discRes = await apiReq('GET', '/api/hospitals/discover?latitude=19.1467&longitude=73.2511', null, d1Token);
      assert.strictEqual(discRes.status, 200);
      assert.ok(discRes.data.hospitals && discRes.data.hospitals.length > 0);
      const hospId = discRes.data.hospitals[0].id;

      const prevRes = await apiReq('GET', `/api/hospitals/route-preview?hospitalId=${hospId}&emergencyRequestId=${emId}`, null, d1Token);
      assert.strictEqual(prevRes.status, 200);
      assert.strictEqual(prevRes.data.hospital.id, hospId);
      assert.ok(Array.isArray(prevRes.data.providerCapabilities) && prevRes.data.providerCapabilities.some((c) => c.envVar === 'GOOGLE_MAPS_API_KEY'));

      const hospConfirm = await apiReq('POST', '/api/emergency/confirm-hospital', { emergencyRequestId: emId, hospitalId: hospId }, d1Token);
      assert.strictEqual(hospConfirm.status, 200);

      // Kalyan inspects detail & updates clearance; Thane gets 403
      assert.strictEqual((await apiReq('GET', `/api/rto/emergencies/${emId}`, null, thaneToken)).status, 403);
      const detRes = await apiReq('GET', `/api/rto/emergencies/${emId}`, null, kalyanToken);
      assert.strictEqual(detRes.status, 200);
      const clearanceId = detRes.data.emergency.road_clearance_request_id;
      assert.ok(clearanceId, 'Hospital confirmation must link a Kalyan road clearance request');
      assert.strictEqual((await apiReq('POST', `/api/rto/clearances/${clearanceId}/status`, { clearanceStatus: 'action_reported' }, thaneToken)).status, 403);
      assert.strictEqual((await apiReq('POST', `/api/rto/clearances/${clearanceId}/status`, { clearanceStatus: 'action_reported', actionNotes: 'Badlapur flyover cleared' }, kalyanToken)).status, 200);

      // Complete & verify Emergency History, Audit Logs & Reports Summary
      assert.strictEqual((await apiReq('POST', '/api/emergency/status', {
        emergencyRequestId: emId,
        newStatus: 'completed',
        totalDistanceKm: 4.1
      }, d1Token)).status, 200);

      const histRes = await apiReq('GET', '/api/rto/emergencies/history', null, kalyanToken);
      assert.strictEqual(histRes.status, 200);
      assert.ok(histRes.data.emergencies.some((e) => e.id === emId && e.status === 'completed' && e.clearance_status === 'action_reported'));

      const thHist = await apiReq('GET', '/api/rto/emergencies/history', null, thaneToken);
      assert.strictEqual(thHist.data.emergencies.some((e) => e.id === emId), false);

      const auditRes = await apiReq('GET', '/api/rto/audit-logs', null, kalyanToken);
      assert.strictEqual(auditRes.status, 200);
      assert.ok(auditRes.data.logs.length > 0);
      const repRes = await apiReq('GET', '/api/rto/reports/summary', null, kalyanToken);
      assert.strictEqual(repRes.status, 200);
      assert.ok(repRes.data.summary);
    });

    // 6. Complete multi-office onboarding via Admin + driver review & cross-office denial
    await runCase('[6] Admin onboarding across two new offices with driver review & cross-office denial', async () => {
      const preOffices = (await apiReq('GET', '/api/rto/offices')).data.offices;
      const vashi = preOffices.find((o) => o.rto_code === 'MH-43');
      assert.ok(vashi);

      // Register first officer for Vashi
      const v1Reg = await registerOfficerMultipart({
        fullName: 'Vashi Officer One',
        email: 'vashi.first@rto.pattrack.test',
        phone: '9222200031',
        rtoOfficeId: vashi.id,
        designation: 'Regional Transport Officer',
        badgeNumber: 'MH-43-RTO-01',
        password: 'Password123'
      });
      assert.strictEqual(v1Reg.status, 201);

      // Pending applicant cannot sign in without Admin approval
      const v1Pending = await apiReq('POST', '/api/rto/auth/login', {
        loginId: 'vashi.first@rto.pattrack.test',
        password: 'Password123'
      });
      assert.strictEqual(v1Pending.status, 403);
      assert.strictEqual(v1Pending.data.code, 'RTO_ACCOUNT_PENDING');

      // Status endpoint confirms pending status
      const v1St = await apiReq('POST', '/api/rto/applications/status', {
        email: 'vashi.first@rto.pattrack.test',
        password: 'Password123',
        applicationRef: v1Reg.data.applicationRef
      });
      assert.strictEqual(v1St.status, 200);
      assert.strictEqual(v1St.data.application.canLogin, false);

      // Admin inspects ID file & approves Vashi officer
      const vApps = await apiReq('GET', `/api/rto/platform/applications?rtoOfficeId=${vashi.id}`, null, platformToken);
      const v1App = vApps.data.applications.find((a) => a.email === 'vashi.first@rto.pattrack.test');
      assert.ok(v1App && v1App.documents.length > 0);
      assert.strictEqual((await fetchBinaryDoc(`/api/rto/platform/documents/${v1App.documents[0].id}/file`, platformToken)).status, 200);
      assert.strictEqual((await apiReq('POST', `/api/rto/platform/applications/${v1App.id}/decision`, { action: 'approve', reviewNotes: 'Verified Vashi MH-43 ID card' }, platformToken)).status, 200);

      // Approved officer signs in via standard Officer Login page
      const v1Login = await apiReq('POST', '/api/rto/auth/login', {
        loginId: 'vashi.first@rto.pattrack.test',
        password: 'Password123'
      });
      assert.strictEqual(v1Login.status, 200);
      const v1Token = v1Login.data.accessToken;
      const v1RtoUserId = v1Login.data.user.rtoUserId;
      assert.ok(v1Token && v1RtoUserId);

      // Obsolete peer-officer endpoint is removed (404)
      assert.strictEqual((await apiReq('POST', `/api/rto/officers/${v1RtoUserId}/verify`, { action: 'reject', rejectionReason: 'obsolete' }, v1Token)).status, 404);

      // Activated Vashi officer reviews DL/RC docs & approves Vashi driver
      const vDrvReg = await apiReq('POST', '/api/auth/register/driver', {
        email: 'vashi.driver@pattrack.test',
        phone: '9222200033',
        password: 'password123',
        fullName: 'Vashi Ambulance Driver',
        drivingLicenseNo: 'MH43-DL-9911',
        serviceArea: 'Vashi & Airoli',
        rtoOfficeId: vashi.id,
        ambulanceRegistrationNumber: 'MH-43-AB-9911',
        ambulanceType: 'Basic Life Support (BLS)'
      });
      assert.strictEqual(vDrvReg.status, 201);
      const vDl = (await uploadDriverDoc(vDrvReg.data.accessToken, 'driving_license')).data.document;
      const vRc = (await uploadDriverDoc(vDrvReg.data.accessToken, 'vehicle_rc')).data.document;
      assert.strictEqual((await fetchBinaryDoc(`/api/rto/documents/${vDl.id}/file`, v1Token)).status, 200);
      assert.strictEqual((await apiReq('POST', `/api/rto/drivers/${vDrvReg.data.user.driverId}/documents/${vDl.id}/verify`, { action: 'approve' }, v1Token)).status, 200);
      assert.strictEqual((await apiReq('POST', `/api/rto/drivers/${vDrvReg.data.user.driverId}/documents/${vRc.id}/verify`, { action: 'approve' }, v1Token)).status, 200);
      assert.strictEqual((await apiReq('POST', `/api/rto/drivers/${vDrvReg.data.user.driverId}/verify`, { action: 'approve' }, v1Token)).status, 200);

      // Onboard a brand-new second customer RTO office (MH-12 Pune) via Admin & verify strict cross-office isolation
      const puneAdd = await apiReq(
        'POST',
        '/api/rto/platform/offices',
        {
          rtoCode: 'MH-12',
          officeName: 'Pune RTO',
          city: 'Pune',
          district: 'Pune',
          state: 'Maharashtra',
          address: 'Sangamwadi, Pune 411001'
        },
        platformToken
      );
      assert.strictEqual(puneAdd.status, 201);
      const pune = puneAdd.data.office;

      const p1Reg = await registerOfficerMultipart({
        fullName: 'Pune First Officer',
        email: 'pune.first@rto.pattrack.test',
        phone: '9222200034',
        rtoOfficeId: pune.id,
        designation: 'Regional Transport Officer',
        badgeNumber: 'MH-12-RTO-01',
        password: 'Password123'
      });
      assert.strictEqual(p1Reg.status, 201);

      const pApps = await apiReq('GET', `/api/rto/platform/applications?rtoOfficeId=${pune.id}`, null, platformToken);
      const p1App = pApps.data.applications.find((a) => a.email === 'pune.first@rto.pattrack.test');
      assert.strictEqual((await apiReq('POST', `/api/rto/platform/applications/${p1App.id}/decision`, { action: 'approve' }, platformToken)).status, 200);

      const p1Login = await apiReq('POST', '/api/rto/auth/login', {
        loginId: 'pune.first@rto.pattrack.test',
        password: 'Password123'
      });
      assert.strictEqual(p1Login.status, 200);
      const p1Token = p1Login.data.accessToken;

      // Cross-office isolation between Pune MH-12 and Vashi MH-43
      assert.strictEqual((await apiReq('GET', `/api/rto/dashboard?rtoOfficeId=${vashi.id}`, null, p1Token)).status, 403);
      assert.strictEqual((await apiReq('GET', `/api/rto/dashboard?rtoOfficeId=${pune.id}`, null, v1Token)).status, 403);
      assert.strictEqual((await fetchBinaryDoc(`/api/rto/documents/${vDl.id}/file`, p1Token)).status, 403);
      assert.strictEqual((await apiReq('POST', `/api/rto/drivers/${vDrvReg.data.user.driverId}/verify`, { action: 'reject', rejectionReason: 'cross office' }, p1Token)).status, 403);
    });

    console.log(`\n🎉 ALL ${passed} RTO REDESIGN INTEGRATION TESTS PASSED ON pattrack_pg_test!\n`);
  } finally {
    socketsToClose.forEach((s) => s?.disconnect());
    stopDispatchScheduler();
    stopRtoRetryScheduler();
    if (srv) await new Promise((resolve) => srv.close(resolve));
    await cleanupTestDatabase(ALLOWED_TEST_DB).catch((e) => console.error(e.message));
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

runSuite().catch((err) => {
  console.error('\n❌ RTO REDESIGN TEST SUITE FAILED:', err);
  process.exit(1);
});
