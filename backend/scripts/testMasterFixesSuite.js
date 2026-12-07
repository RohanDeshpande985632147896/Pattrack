/**
 * PATTRACK — MASTER IMPLEMENTATION VERIFICATION SUITE (ISSUES 1–4)
 * ───────────────────────────────────────────────────────────────────
 * Strictly executes against isolated `pattrack_pg_test` ONLY.
 * Uses local private test vault (`STORAGE_PROVIDER='local'`).
 * Never alters `pattrack_db` or Supabase production data.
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
const { startServer, stopDispatchScheduler, stopRtoRetryScheduler } = require('../server');

const TEST_PORT = 5063;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function minimalPng() {
  return Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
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

async function registerOfficerMultipart(fields, includeStructuredDocs = true) {
  const form = new FormData();
  Object.entries(fields).forEach(([k, v]) => {
    if (v !== undefined && v !== null) form.append(k, String(v));
  });
  form.append('verificationDocument', new Blob([minimalPng()], { type: 'image/png' }), 'gov_id.png');
  if (includeStructuredDocs) {
    form.append('governmentIdDocument', new Blob([minimalPng()], { type: 'image/png' }), 'gov_id_official.png');
    form.append('appointmentOrderDocument', new Blob([minimalPng()], { type: 'image/png' }), 'appointment_order.png');
    form.append('postingOrderDocument', new Blob([minimalPng()], { type: 'image/png' }), 'posting_order.png');
  }
  const res = await fetch(`${BASE_URL}/api/rto/auth/register`, {
    method: 'POST',
    body: form
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function resubmitOfficerDocs(email, password, docTypeField = 'appointmentOrderDocument') {
  const form = new FormData();
  form.append('email', email);
  form.append('password', password);
  form.append(docTypeField, new Blob([minimalPng()], { type: 'image/png' }), 'corrected_order.png');
  const res = await fetch(`${BASE_URL}/api/rto/applications/resubmit`, {
    method: 'POST',
    body: form
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

function connectSocket(token) {
  return new Promise((resolve, reject) => {
    const client = ClientIO(BASE_URL, {
      auth: { token },
      transports: ['websocket']
    });
    const timer = setTimeout(() => {
      client.disconnect();
      reject(new Error('Socket connection timed out'));
    }, 6000);
    client.on('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.on('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function runSuite() {
  let serverInstance = null;
  const sockets = [];
  const uploadsBefore = new Set(fs.existsSync(UPLOAD_DIR) ? fs.readdirSync(UPLOAD_DIR) : []);

  try {
    await setupTestDatabase(ALLOWED_TEST_DB);

    const [activeDb] = await query('SELECT current_database() AS db');
    assertExactTestDb(activeDb?.db);

    serverInstance = await startServer(TEST_PORT);
    console.log(`\n🧪 [MasterSuite] Server started on ${BASE_URL} (DB=${activeDb.db})\n`);

    // ═════════════════════════════════════════════════════════════════
    // A. ISSUE 1: PLATFORM ADMIN BOOTSTRAP, DOC REVIEW & OFFICE ADMIN
    // ═════════════════════════════════════════════════════════════════
    console.log('▶ A. Testing Platform Admin bootstrap, cross-office verification & resubmission...');

    // 1. CLI bootstrap: refuses duplicate one-time bootstrap AND patient promotion, allows clean bootstrap
    let cliRejectedDup = false;
    try {
      execFileSync(
        process.execPath,
        [path.join(__dirname, 'bootstrapPlatformAdmin.js'), '--email', 'second@pattrack.test', '--password', 'StrongPass123!'],
        { env: { ...process.env, DB_NAME: ALLOWED_TEST_DB }, encoding: 'utf8', stdio: 'pipe' }
      );
    } catch (_) {
      cliRejectedDup = true;
    }
    assert.strictEqual(cliRejectedDup, true, 'Duplicate Platform Admin without --allow-additional must fail');

    // Refuses promoting existing patient even with --allow-additional
    let cliRejectedPatientPromo = false;
    try {
      execFileSync(
        process.execPath,
        [
          path.join(__dirname, 'bootstrapPlatformAdmin.js'),
          '--email',
          'patient@pattrack.com',
          '--password',
          'StrongPass123!',
          '--allow-additional'
        ],
        { env: { ...process.env, DB_NAME: ALLOWED_TEST_DB }, encoding: 'utf8', stdio: 'pipe' }
      );
    } catch (_) {
      cliRejectedPatientPromo = true;
    }
    assert.strictEqual(cliRejectedPatientPromo, true, 'CLI must refuse promoting existing patient account');

    // Clear synthetic admin and test fresh one-time portal registration + CLI fallback + lockouts
    await query("DELETE FROM platform_admins");
    await query("DELETE FROM users WHERE role = 'platform_admin'");

    const setupBefore = await apiReq('GET', '/api/rto/platform/auth/setup-status');
    assert.strictEqual(setupBefore.status, 200);
    assert.strictEqual(setupBefore.data.allowInitialSetup, true);

    const paSignup = await apiReq('POST', '/api/rto/platform/auth/register', {
      fullName: 'Portal Super Admin',
      email: 'cli.owner@pattrack.test',
      phone: '9999911111',
      password: 'PlatformOwner#99!'
    });
    assert.strictEqual(paSignup.status, 201, 'One-time initial Super Admin setup must succeed without extra approval');
    assert.strictEqual(paSignup.data.user.role, 'platform_admin');

    const setupAfter = await apiReq('GET', '/api/rto/platform/auth/setup-status');
    assert.strictEqual(setupAfter.status, 200);
    assert.strictEqual(setupAfter.data.allowInitialSetup, false);

    const dupSignup = await apiReq('POST', '/api/rto/platform/auth/register', {
      fullName: 'Second Hacker Admin',
      email: 'hacker.admin@pattrack.test',
      phone: '9999922222',
      password: 'PlatformOwner#99!'
    });
    assert.strictEqual(dupSignup.status, 403);
    assert.strictEqual(dupSignup.data.code, 'INITIAL_ADMIN_ALREADY_EXISTS');

    // Public portal/patient/driver must NOT be able to access platform endpoints
    const badPlatformLogin = await apiReq('POST', '/api/rto/platform/auth/login', {
      loginId: 'patient@pattrack.com',
      password: 'password123'
    });
    assert.strictEqual(badPlatformLogin.status, 403, 'Patient must not authenticate into Platform Admin portal');

    // Platform Admin login
    const paLogin = await apiReq('POST', '/api/rto/platform/auth/login', {
      loginId: 'cli.owner@pattrack.test',
      password: 'PlatformOwner#99!'
    });
    assert.strictEqual(paLogin.status, 200, 'Platform Admin CLI login must succeed');
    assert.strictEqual(paLogin.data.user.role, 'platform_admin');
    const platformToken = paLogin.data.accessToken;

    // Patient cannot hit Platform endpoints directly
    const ptLogin0 = await apiReq('POST', '/api/auth/login', {
      loginId: 'patient@pattrack.com',
      password: 'password123',
      targetRole: 'patient'
    });
    assert.strictEqual(ptLogin0.status, 200);
    const forbiddenApps = await apiReq('GET', '/api/rto/platform/applications', null, ptLogin0.data.accessToken);
    assert.strictEqual(forbiddenApps.status, 403, 'Patient JWT must receive 403 on Platform Admin endpoints');

    // Create a brand-new empty RTO Office (MH-49) via Platform Admin
    const createOfficeRes = await apiReq(
      'POST',
      '/api/rto/platform/offices',
      {
        rtoCode: 'MH-49',
        officeName: 'Nagpur East Test RTO',
        city: 'Nagpur',
        district: 'Nagpur',
        state: 'Maharashtra',
        address: 'Civil Lines Test Campus, Nagpur',
        contactPhone: '07122550001',
        officialEmail: 'mh49.test@rto.pattrack.test',
        latitude: 21.1458,
        longitude: 79.0882
      },
      platformToken
    );
    assert.strictEqual(createOfficeRes.status, 201, 'Platform Admin can create new verified RTO office');
    const emptyOfficeId = createOfficeRes.data.office.id;

    // Two new officers apply to MH-49 with 3 structured verification docs
    const regA = await registerOfficerMultipart({
      fullName: 'First Officer Alpha',
      email: 'alpha.mh49@rto.pattrack.test',
      phone: '9111100001',
      password: 'OfficerPass#91!',
      rtoOfficeId: emptyOfficeId,
      designation: 'Regional Transport Officer',
      department: 'Licensing & Emergency Enforcement',
      badgeNumber: 'MH49-BADGE-01'
    });
    assert.strictEqual(regA.status, 201, `Officer A registration failed: ${JSON.stringify(regA.data)}`);

    const regB = await registerOfficerMultipart({
      fullName: 'Second Officer Beta',
      email: 'beta.mh49@rto.pattrack.test',
      phone: '9111100002',
      password: 'OfficerPass#91!',
      rtoOfficeId: emptyOfficeId,
      designation: 'Assistant Motor Vehicle Inspector',
      department: 'Traffic Corridor Desk',
      badgeNumber: 'MH49-BADGE-02'
    });
    assert.strictEqual(regB.status, 201, `Officer B registration failed: ${JSON.stringify(regB.data)}`);

    // Pending officers cannot log in
    const pendingLoginA = await apiReq('POST', '/api/rto/auth/login', {
      email: 'alpha.mh49@rto.pattrack.test',
      password: 'OfficerPass#91!'
    });
    assert.strictEqual(pendingLoginA.status, 403);
    assert.strictEqual(pendingLoginA.data.code, 'RTO_ACCOUNT_PENDING');

    // Platform Admin inspects Officer A application & docs
    const queueRes = await apiReq('GET', `/api/rto/platform/applications?rtoOfficeId=${emptyOfficeId}`, null, platformToken);
    assert.strictEqual(queueRes.status, 200);
    const appA = queueRes.data.applications.find((a) => a.email === 'alpha.mh49@rto.pattrack.test');
    const appB = queueRes.data.applications.find((a) => a.email === 'beta.mh49@rto.pattrack.test');
    assert(appA && appA.documents.length >= 3, 'Structured docs must be attached to Officer A application');

    const docBinary = await fetchBinaryDoc(`/api/rto/platform/documents/${appA.documents[0].id}/file`, platformToken);
    assert.strictEqual(docBinary.status, 200);
    assert.strictEqual(docBinary.buf.slice(0, 4).toString('hex'), '89504e47', 'Platform Admin can inspect valid PNG document');

    const docReviewRes = await apiReq(
      'POST',
      `/api/rto/platform/documents/${appA.documents[0].id}/review`,
      { status: 'verified', reviewNotes: 'Govt ID verified' },
      platformToken
    );
    assert.strictEqual(docReviewRes.status, 200);

    // Approve Officer A directly as Platform Admin (single-tier rto_officer scoped strictly to MH-49)
    const approveARes = await apiReq(
      'POST',
      `/api/rto/platform/applications/${appA.id}/decision`,
      { action: 'approve', reviewNotes: 'Verified first officer for MH-49' },
      platformToken
    );
    assert.strictEqual(approveARes.status, 200);
    assert.strictEqual(approveARes.data.approvalStatus, 'approved');

    // Officer A signs in cleanly
    const officerALogin = await apiReq('POST', '/api/rto/auth/login', {
      email: 'alpha.mh49@rto.pattrack.test',
      password: 'OfficerPass#91!'
    });
    assert.strictEqual(officerALogin.status, 200);
    const officerAToken = officerALogin.data.accessToken;

    // Platform Admin requests resubmission from Officer B -> blocked at login with resubmission code
    const reqResubB = await apiReq(
      'POST',
      `/api/rto/platform/applications/${appB.id}/decision`,
      { action: 'request_resubmission', reason: 'Appointment order stamp unclear' },
      platformToken
    );
    assert.strictEqual(reqResubB.status, 200);

    const betaLoginBlocked = await apiReq('POST', '/api/rto/auth/login', {
      email: 'beta.mh49@rto.pattrack.test',
      password: 'OfficerPass#91!'
    });
    assert.strictEqual(betaLoginBlocked.status, 403);
    assert.strictEqual(betaLoginBlocked.data.code, 'RTO_DOCUMENT_RESUBMISSION_REQUIRED');

    const betaStatus = await apiReq('POST', '/api/rto/applications/status', {
      email: 'beta.mh49@rto.pattrack.test',
      password: 'OfficerPass#91!'
    });
    assert.strictEqual(betaStatus.status, 200);
    assert.strictEqual(betaStatus.data.application.approvalStatus, 'resubmission_requested');

    // Officer B resubmits replacement document -> returns to pending
    const resubUpload = await resubmitOfficerDocs('beta.mh49@rto.pattrack.test', 'OfficerPass#91!');
    assert.strictEqual(resubUpload.status, 200);
    assert.strictEqual(resubUpload.data.approvalStatus, 'pending');

    // Cross-office & peer-approval guard: Officer A (MH-49) receives 404 on removed peer route and 403 on Admin routes
    const [kalyanOffRows] = await query(
      "SELECT ru.id FROM rto_users ru JOIN rto_offices ro ON ru.rto_office_id = ro.id WHERE ro.rto_code = 'MH-05' LIMIT 1"
    );
    assert.strictEqual(
      (await apiReq('POST', `/api/rto/officers/${kalyanOffRows.id}/verify`, { action: 'reject', reason: 'Obsolete route' }, officerAToken)).status,
      404
    );
    assert.strictEqual(
      (await apiReq('POST', `/api/rto/platform/applications/${appB.id}/decision`, { action: 'approve' }, officerAToken)).status,
      403,
      'RTO Officer must NEVER perform Admin approvals'
    );

    // Platform Admin approves Officer B cleanly
    const verifyBByAdmin = await apiReq(
      'POST',
      `/api/rto/platform/applications/${appB.id}/decision`,
      { action: 'approve', reviewNotes: 'Approved by Admin for MH-49' },
      platformToken
    );
    assert.strictEqual(verifyBByAdmin.status, 200);

    // Officer B logs in directly without peer admin complexity
    const officerBLogin = await apiReq('POST', '/api/rto/auth/login', {
      email: 'beta.mh49@rto.pattrack.test',
      password: 'OfficerPass#91!'
    });
    assert.strictEqual(officerBLogin.status, 200);
    const officerBToken = officerBLogin.data.accessToken;

    // Ordinary officer cannot access Admin portal login or Platform APIs
    const officerAsAdmin = await apiReq('POST', '/api/rto/platform/auth/login', {
      loginId: 'beta.mh49@rto.pattrack.test',
      password: 'OfficerPass#91!'
    });
    assert.strictEqual(officerAsAdmin.status, 403);

    // Platform Admin suspends Officer B -> existing JWT immediately revoked!
    const suspendB = await apiReq(
      'POST',
      `/api/rto/platform/applications/${appB.id}/decision`,
      { action: 'suspend', reason: 'Routine audit hold' },
      platformToken
    );
    assert.strictEqual(suspendB.status, 200);
    const revokedDash = await apiReq('GET', '/api/rto/dashboard', null, officerBToken);
    assert([401, 403].includes(revokedDash.status), 'Suspended officer JWT must immediately stop working');

    console.log('   ✔ Passed Test A (One-Time Admin Setup, Officer Approval, Document Review, Resubmission & Isolation)');

    // ═════════════════════════════════════════════════════════════════
    // B. ISSUE 2a: BADLAPUR HOSPITAL DISCOVERY & INVALID GPS GUARD
    // ═════════════════════════════════════════════════════════════════
    console.log('▶ B. Testing Badlapur regional hospital discovery & invalid GPS guard...');

    const d1LoginPre = await apiReq('POST', '/api/auth/login', {
      loginId: 'driver1@pattrack.com',
      password: 'password123',
      targetRole: 'driver'
    });
    assert.strictEqual(d1LoginPre.status, 200);
    const driver1TokenPre = d1LoginPre.data.accessToken;

    // 0,0 and missing coords must fail explicitly with 400 INVALID_PICKUP_COORDINATES
    const zeroGpsRes = await apiReq('GET', '/api/hospitals/discover?latitude=0&longitude=0', null, driver1TokenPre);
    assert.strictEqual(zeroGpsRes.status, 400);
    assert.strictEqual(zeroGpsRes.data.code, 'INVALID_PICKUP_COORDINATES');

    // Badlapur Katrap / East coordinates must find verified seeded Badlapur hospitals fast (< 10 km)
    const badlapurRes = await apiReq(
      'GET',
      '/api/hospitals/discover?latitude=19.1467009&longitude=73.2510915&startTierIndex=0&expandUntilFirstResult=true',
      null,
      driver1TokenPre
    );
    assert.strictEqual(badlapurRes.status, 200);
    assert(Array.isArray(badlapurRes.data.hospitals) && badlapurRes.data.hospitals.length >= 2, 'Must find real seeded Badlapur hospitals');
    assert(badlapurRes.data.searchedRadiusKm <= 10, `Badlapur hospitals expected within 10km, got ${badlapurRes.data.searchedRadiusKm}km`);
    assert(
      badlapurRes.data.hospitals.some((h) => String(h.name).toLowerCase().includes('badlapur') || String(h.address).toLowerCase().includes('badlapur')),
      'Results must include Badlapur hospitals'
    );

    console.log(`   ✔ Passed Test B (${badlapurRes.data.hospitals.length} Badlapur hospitals found within ${badlapurRes.data.searchedRadiusKm} km)`);

    // ═════════════════════════════════════════════════════════════════
    // C. ISSUE 2b: COMPETING DRIVER ACCEPT & SOCKET EXCLUSION
    // ═════════════════════════════════════════════════════════════════
    console.log('▶ C. Testing atomic driver acceptance race & winner Socket exclusion...');

    const d2Login = await apiReq('POST', '/api/auth/login', {
      loginId: 'driver2@pattrack.com',
      password: 'password123',
      targetRole: 'driver'
    });
    assert.strictEqual(d2Login.status, 200);
    const driver2Token = d2Login.data.accessToken;

    const ptSock = await connectSocket(ptLogin0.data.accessToken);
    const d1Sock = await connectSocket(driver1TokenPre);
    const d2Sock = await connectSocket(driver2Token);
    sockets.push(ptSock, d1Sock, d2Sock);

    ptSock.emit('join:patient', ptLogin0.data.user.patientId);
    d1Sock.emit('join:driver', { driverId: d1LoginPre.data.user.driverId, isOnline: true });
    d2Sock.emit('join:driver', { driverId: d2Login.data.user.driverId, isOnline: true });
    await sleep(300);

    const d1Events = { claimed: [], confirmed: [] };
    const d2Events = { claimed: [], confirmed: [] };
    const ptEvents = { accepted: [] };

    d1Sock.on('emergency:request_claimed', (e) => d1Events.claimed.push(e));
    d1Sock.on('emergency:accepted_confirm', (e) => d1Events.confirmed.push(e));
    d2Sock.on('emergency:request_claimed', (e) => d2Events.claimed.push(e));
    d2Sock.on('emergency:accepted_confirm', (e) => d2Events.confirmed.push(e));
    ptSock.on('emergency:accepted', (e) => ptEvents.accepted.push(e));

    const sosRes = await apiReq(
      'POST',
      '/api/emergency/sos',
      {
        pickupLatitude: 19.076,
        pickupLongitude: 72.8777,
        pickupAddress: 'Race Test Junction',
        locationSource: 'gps',
        severityLevel: 'critical'
      },
      ptLogin0.data.accessToken
    );
    assert.strictEqual(sosRes.status, 201);
    const emId = sosRes.data.emergencyRequest.id;

    // Concurrent race between Driver 1 & Driver 2
    const [r1, r2] = await Promise.all([
      apiReq('POST', '/api/emergency/accept', { emergencyRequestId: emId }, driver1TokenPre),
      apiReq('POST', '/api/emergency/accept', { emergencyRequestId: emId }, driver2Token)
    ]);
    await sleep(450);

    const winners = [
      { idx: 1, res: r1, events: d1Events, token: driver1TokenPre },
      { idx: 2, res: r2, events: d2Events, token: driver2Token }
    ];
    const okList = winners.filter((w) => w.res.status === 200);
    const conflictList = winners.filter((w) => w.res.status === 409);

    assert.strictEqual(okList.length, 1, 'Exactly one driver must win atomic accept');
    assert.strictEqual(conflictList.length, 1, 'Exactly one driver must receive 409');
    assert.strictEqual(conflictList[0].res.data.code, 'EMERGENCY_ALREADY_ACCEPTED');

    const winner = okList[0];
    const loser = conflictList[0];

    // Winner MUST NOT receive emergency:request_claimed; loser MUST receive it
    assert.strictEqual(
      winner.events.claimed.filter((e) => Number(e.requestId) === Number(emId)).length,
      0,
      'Winning driver must NEVER receive emergency:request_claimed alert'
    );
    assert(
      winner.events.confirmed.some((e) => Number(e.requestId) === Number(emId)),
      'Winning driver should receive emergency:accepted_confirm'
    );
    assert(
      loser.events.claimed.some((e) => Number(e.requestId) === Number(emId)),
      'Competing non-winning driver must receive emergency:request_claimed'
    );
    assert(
      ptEvents.accepted.some((e) => Number(e.requestId) === Number(emId)),
      'Patient must receive emergency:accepted notification'
    );

    // Idempotent retry by winning driver -> 200 alreadyAcceptedByYou: true
    const idemAccept = await apiReq('POST', '/api/emergency/accept', { emergencyRequestId: emId }, winner.token);
    assert.strictEqual(idemAccept.status, 200);
    assert.strictEqual(idemAccept.data.alreadyAcceptedByYou, true);

    // Conclude emergency cleanly before profile tests
    await apiReq('POST', '/api/emergency/status', { emergencyRequestId: emId, newStatus: 'completed' }, winner.token);

    console.log(`   ✔ Passed Test C (Driver ${winner.idx} won cleanly with zero false claimed alert & idempotent retry passed)`);

    // ═════════════════════════════════════════════════════════════════
    // D. ISSUE 3: PATIENT & DRIVER PROFILE EDITS, REVERIF, LOGOUT
    // ═════════════════════════════════════════════════════════════════
    console.log('▶ D. Testing Profile edits, mass-assignment blocks, re-verification & logout preservation...');

    const pProfGet = await apiReq('GET', '/api/patient/profile', null, ptLogin0.data.accessToken);
    assert.strictEqual(pProfGet.status, 200);
    const preEmCountRows = await query('SELECT COUNT(*) AS cnt FROM emergency_requests WHERE patient_id = $1', [
      ptLogin0.data.user.patientId
    ]);
    const preEmCount = Number(preEmCountRows[0].cnt);

    // Patient mass-assignment protection
    const ptMassAssign = await apiReq(
      'PUT',
      '/api/patient/profile',
      { fullName: 'Hacker Name', role: 'admin' },
      ptLogin0.data.accessToken
    );
    assert.strictEqual(ptMassAssign.status, 403);

    // Patient update + Contact CRUD
    const ptUpdate = await apiReq(
      'PUT',
      '/api/patient/profile',
      {
        fullName: 'Rohan Sharma Updated',
        bloodGroup: 'A+',
        permanentAddress: {
          houseFlat: 'Flat 99B',
          street: 'Katrap Road',
          area: 'Badlapur East',
          city: 'Badlapur',
          state: 'Maharashtra',
          pincode: '421503'
        }
      },
      ptLogin0.data.accessToken
    );
    assert.strictEqual(ptUpdate.status, 200);

    const contactAdd = await apiReq(
      'POST',
      '/api/patient/contacts',
      { fullName: 'Second Kin', relationship: 'Brother', phoneNumber: '9888877777', isPrimary: false },
      ptLogin0.data.accessToken
    );
    assert.strictEqual(contactAdd.status, 201);
    const contactUpdate = await apiReq(
      'PUT',
      `/api/patient/contacts/${contactAdd.data.contactId}`,
      { fullName: 'Second Kin Updated', relationship: 'Brother', phoneNumber: '9888866666', isPrimary: false },
      ptLogin0.data.accessToken
    );
    assert.strictEqual(contactUpdate.status, 200);
    const contactDel = await apiReq(
      'DELETE',
      `/api/patient/contacts/${contactAdd.data.contactId}`,
      null,
      ptLogin0.data.accessToken
    );
    assert.strictEqual(contactDel.status, 200);

    // Driver profile & verified credential re-verification trigger
    const dMassAssign = await apiReq(
      'PUT',
      '/api/driver/profile',
      { fullName: 'Driver Hack', verificationStatus: 'verified' },
      driver1TokenPre
    );
    assert.strictEqual(dMassAssign.status, 403);

    const safeDriverEdit = await apiReq(
      'PUT',
      '/api/driver/profile',
      { serviceArea: 'Badlapur - Kalyan Highway' },
      driver1TokenPre
    );
    assert.strictEqual(safeDriverEdit.status, 200);
    assert.strictEqual(safeDriverEdit.data.driver.verification_status, 'verified', 'Non-sensitive edit must preserve verified status');

    const sensitiveNoConfirm = await apiReq(
      'PUT',
      '/api/driver/profile',
      { drivingLicenseNo: 'DL-CHANGED-9999' },
      driver1TokenPre
    );
    assert.strictEqual(sensitiveNoConfirm.status, 409);
    assert.strictEqual(sensitiveNoConfirm.data.code, 'REVERIFICATION_CONFIRMATION_REQUIRED');

    const sensitiveConfirmed = await apiReq(
      'PUT',
      '/api/driver/profile',
      { drivingLicenseNo: 'DL-CHANGED-9999', confirmReverification: true },
      driver1TokenPre
    );
    assert.strictEqual(sensitiveConfirmed.status, 200);
    assert.strictEqual(sensitiveConfirmed.data.driver.verification_status, 'pending');
    assert.strictEqual(sensitiveConfirmed.data.driver.is_online, false);
    const revLogs = await query(
      "SELECT id FROM rto_access_logs WHERE action = 'driver_sensitive_profile_reverification_triggered' AND target_id = $1",
      [sensitiveConfirmed.data.driver.id]
    );
    assert(revLogs.length >= 1, 'Sensitive credential edit must write RTO re-verification audit log');

    // Change password invalidates prior access tokens immediately
    const oldPtToken = ptLogin0.data.accessToken;
    const chPass = await apiReq(
      'POST',
      '/api/auth/change-password',
      { currentPassword: 'password123', newPassword: 'newPassword#456' },
      oldPtToken
    );
    assert.strictEqual(chPass.status, 200);
    const staleAfterPw = await apiReq('GET', '/api/patient/profile', null, oldPtToken);
    assert.strictEqual(staleAfterPw.status, 401);

    // Logout revokes tokens but preserves all patient & emergency records
    const newPtToken = chPass.data.accessToken;
    const logoutRes = await apiReq(
      'POST',
      '/api/auth/logout',
      { refreshToken: chPass.data.refreshToken, allDevices: true },
      newPtToken
    );
    assert.strictEqual(logoutRes.status, 200);
    const staleAfterLogout = await apiReq('GET', '/api/patient/profile', null, newPtToken);
    assert.strictEqual(staleAfterLogout.status, 401);

    const postEmCountRows = await query('SELECT COUNT(*) AS cnt FROM emergency_requests WHERE patient_id = $1', [
      ptLogin0.data.user.patientId
    ]);
    assert.strictEqual(Number(postEmCountRows[0].cnt), preEmCount, 'Logout must never delete emergency records');

    console.log('   ✔ Passed Test D (Profile edits, contact CRUD, driver re-verification, password/logout revocation)');

    // ═════════════════════════════════════════════════════════════════
    // E. ISSUE 4: SEPARATE SIGN-IN & MULTI-ROLE ON SINGLE `users.id`
    // ═════════════════════════════════════════════════════════════════
    console.log('▶ E. Testing role-separated sign-in & Patient <-> Driver single-account multi-role...');

    // Patient tries signing into Driver tab -> rejected cleanly with ROLE_NOT_REGISTERED
    const wrongRoleLogin = await apiReq('POST', '/api/auth/login', {
      loginId: 'patient2@pattrack.test',
      password: 'password123',
      targetRole: 'driver'
    });
    assert.strictEqual(wrongRoleLogin.status, 403);
    assert.strictEqual(wrongRoleLogin.data.code, 'ROLE_NOT_REGISTERED');
    assert.deepStrictEqual(wrongRoleLogin.data.availableRoles, ['patient']);

    const p2UserRows = await query("SELECT id FROM users WHERE email = 'patient2@pattrack.test' LIMIT 1");
    const p2UserId = p2UserRows[0].id;
    const [mh05Rows] = await query("SELECT id, rto_code FROM rto_offices WHERE rto_code = 'MH-05' LIMIT 1");

    // Attempt attaching Driver role with WRONG password -> rejected (no silent account hijacking)
    const hijackAttempt = await apiReq('POST', '/api/auth/register/driver', {
      fullName: 'Attacker Name',
      email: 'patient2@pattrack.test',
      phone: '9000000011',
      password: 'wrongPassword999',
      drivingLicenseNo: 'DL-DUAL-0001',
      rtoOfficeId: mh05Rows.id,
      rtoCode: mh05Rows.rto_code,
      ambulanceRegistrationNumber: 'MH-05-DU-0001',
      ambulanceType: 'Basic Life Support (BLS)'
    });
    assert.strictEqual(hijackAttempt.status, 409);
    assert.strictEqual(hijackAttempt.data.code, 'EXISTING_ACCOUNT_VERIFICATION_REQUIRED');

    // Attach Driver role properly with existing password -> attaches to the SAME users.id
    const attachDriverRes = await apiReq('POST', '/api/auth/register/driver', {
      fullName: 'Synthetic Patient Two',
      email: 'patient2@pattrack.test',
      phone: '9000000011',
      password: 'password123',
      drivingLicenseNo: 'DL-DUAL-0001',
      rtoOfficeId: mh05Rows.id,
      rtoCode: mh05Rows.rto_code,
      ambulanceRegistrationNumber: 'MH-05-DU-0001',
      ambulanceType: 'Basic Life Support (BLS)'
    });
    assert.strictEqual(attachDriverRes.status, 201);
    assert.strictEqual(attachDriverRes.data.roleAttached, true);
    assert.strictEqual(Number(attachDriverRes.data.user.id), Number(p2UserId), 'Must keep single users.id across Patient & Driver roles');

    // Dual-role user signs into Patient portal -> gets patient dashboard even while Driver is pending verification
    const dualPatientLogin = await apiReq('POST', '/api/auth/login', {
      loginId: 'patient2@pattrack.test',
      password: 'password123',
      targetRole: 'patient'
    });
    assert.strictEqual(dualPatientLogin.status, 200);
    assert.strictEqual(dualPatientLogin.data.user.role, 'patient');
    assert(dualPatientLogin.data.user.roles.includes('patient') && dualPatientLogin.data.user.roles.includes('driver'));

    // Patient-active token cannot hit driver endpoints
    const blockedDriverAccess = await apiReq('GET', '/api/driver/profile', null, dualPatientLogin.data.accessToken);
    assert.strictEqual(blockedDriverAccess.status, 403, 'Patient-active JWT must not access Driver profile before switching role');

    // Switch role to Driver -> gets driver-scoped JWT + refresh rotation preserves 'driver' activeRole
    const switchRes = await apiReq(
      'POST',
      '/api/auth/switch-role',
      { targetRole: 'driver' },
      dualPatientLogin.data.accessToken
    );
    assert.strictEqual(switchRes.status, 200);
    assert.strictEqual(switchRes.data.user.role, 'driver');

    const refreshDriverRes = await apiReq('POST', '/api/auth/refresh', {
      refreshToken: switchRes.data.refreshToken,
      activeRole: 'driver'
    });
    assert.strictEqual(refreshDriverRes.status, 200);
    assert.strictEqual(refreshDriverRes.data.activeRole, 'driver');

    const allowedDriverProfile = await apiReq('GET', '/api/driver/profile', null, refreshDriverRes.data.accessToken);
    assert.strictEqual(allowedDriverProfile.status, 200);
    assert.strictEqual(allowedDriverProfile.data.driver.verification_status, 'pending');

    // RTO officer cannot attach Driver role onto same users.id
    const rtoDriverBlock = await apiReq('POST', '/api/auth/register/driver', {
      fullName: 'Kalyan Officer',
      email: 'kalyan.officer@rto.pattrack.test',
      phone: '9000000702',
      password: 'password123',
      drivingLicenseNo: 'DL-RTO-BLK',
      rtoOfficeId: mh05Rows.id,
      rtoCode: mh05Rows.rto_code,
      ambulanceRegistrationNumber: 'MH-05-BLK-1',
      ambulanceType: 'Basic Life Support (BLS)'
    });
    assert.strictEqual(rtoDriverBlock.status, 403);
    assert.strictEqual(rtoDriverBlock.data.code, 'ROLE_COMBINATION_RESTRICTED');

    console.log('   ✔ Passed Test E (Role-separated login, single users.id multi-role attach, switch & token refresh isolation)\n');
    console.log('🎉 ALL MASTER IMPLEMENTATION VERIFICATION TESTS (A–E) PASSED ON ISOLATED pattrack_pg_test!');
  } finally {
    sockets.forEach((s) => {
      try {
        s.disconnect();
      } catch (_) {}
    });
    stopDispatchScheduler();
    stopRtoRetryScheduler();
    if (serverInstance && typeof serverInstance.close === 'function') {
      await new Promise((resolve) => serverInstance.close(resolve));
    }
    await pool.end().catch(() => {});
    await cleanupTestDatabase(ALLOWED_TEST_DB);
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

runSuite().catch((err) => {
  console.error('❌ MASTER TEST SUITE FAILED:', err);
  process.exit(1);
});
