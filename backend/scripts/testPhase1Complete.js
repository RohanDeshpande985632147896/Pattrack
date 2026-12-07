/**
 * PATTRACK PHASE 1 — COMPLETE ISOLATED AUTOMATED TEST SUITE
 * ─────────────────────────────────────────────────────────────────
 * STRICT SAFETY:
 * - Runs EXCLUSIVELY against `pattrack_pg_test` on isolated port 5055.
 * - Verifies DB_NAME === 'pattrack_pg_test' before touching anything.
 * - Uses local private test vault (`STORAGE_PROVIDER='local'`).
 * - Never modifies `pattrack_db` or Supabase production data.
 * - Cleans up uploaded test files in secure_uploads/ after running.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');
const assert = require('assert');
const jwt = require('jsonwebtoken');
const { io: ioClient } = require(path.join(__dirname, '../../mobile/node_modules/socket.io-client'));

// Force isolated PostgreSQL test DB & local private test vault BEFORE loading backend modules
process.env.DB_NAME = 'pattrack_pg_test';
process.env.STORAGE_PROVIDER = 'local';
process.env.RADIUS_EXPANSION_TIMEOUT_SEC = '1.2';
process.env.INITIAL_DISPATCH_RADIUS_KM = '5.0';
process.env.MAX_DISPATCH_RADIUS_KM = '15.0';
process.env.RADIUS_EXPANSION_STEP_KM = '5.0';

const {
  ALLOWED_TEST_DB,
  assertExactTestDb,
  setupTestDatabase,
  cleanupTestDatabase
} = require('./testDbHelper');

const TEST_PORT = 5055;
const UPLOAD_DIR = path.join(__dirname, '..', 'secure_uploads');

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function apiRequest(method, urlPath, body = null, token = null) {
  return new Promise((resolve, reject) => {
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    let payload = null;
    if (body !== null) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }

    const req = http.request(
      { hostname: '127.0.0.1', port: TEST_PORT, path: urlPath, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {}
          resolve({ status: res.statusCode, headers: res.headers, data: json, rawBuffer: buf, text });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function uploadMultipart(urlPath, fields, fileField, fileName, mimeType, fileBuffer, token) {
  return new Promise((resolve, reject) => {
    const boundary = '----PattrackBoundary' + crypto.randomBytes(8).toString('hex');
    const parts = [];

    for (const [key, val] of Object.entries(fields)) {
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`
        )
      );
    }

    if (fileBuffer !== null) {
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${fileName}"\r\nContent-Type: ${mimeType}\r\n\r\n`
        )
      );
      parts.push(fileBuffer);
      parts.push(Buffer.from('\r\n'));
    }
    parts.push(Buffer.from(`--${boundary}--\r\n`));

    const bodyBuf = Buffer.concat(parts);
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: TEST_PORT,
        path: urlPath,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': bodyBuf.length
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {}
          resolve({ status: res.statusCode, data: json, text });
        });
      }
    );
    req.on('error', reject);
    req.write(bodyBuf);
    req.end();
  });
}

function connectSocket(token) {
  return new Promise((resolve, reject) => {
    const client = ioClient(`http://127.0.0.1:${TEST_PORT}`, {
      transports: ['websocket'],
      auth: token ? { token } : undefined,
      reconnection: false,
      timeout: 5000
    });
    client.on('connect', () => resolve(client));
    client.on('connect_error', (err) => reject(err));
  });
}

const results = [];
function recordResult(group, name, fn) {
  return fn()
    .then(() => {
      console.log(`  ✅ [${group}] ${name}`);
      results.push({ group, name, passed: true });
    })
    .catch((err) => {
      console.error(`  ❌ [${group}] ${name}: ${err.message}`);
      results.push({ group, name, passed: false, error: err.message });
      throw err;
    });
}

async function runAllTests() {
  console.log('===========================================================');
  console.log('🧪 PATTRACK PHASE 1 COMPLETE ISOLATED TEST SUITE');
  console.log('===========================================================');

  assertExactTestDb(process.env.DB_NAME);

  // Snapshot existing secure_uploads so we only clean test artifacts
  const initialUploads = new Set(fs.existsSync(UPLOAD_DIR) ? fs.readdirSync(UPLOAD_DIR) : []);

  // Verify safety abort refuses pattrack_db
  let safetyAborted = false;
  try {
    assertExactTestDb('pattrack_db');
  } catch (e) {
    safetyAborted = e.message.includes('SAFETY ABORT');
  }
  assert.strictEqual(safetyAborted, true, 'Safety guard must refuse pattrack_db');
  console.log('  ✅ [Safety] Refused destructive access to pattrack_db');

  await setupTestDatabase(ALLOWED_TEST_DB);

  const { pool, query } = require('../config/db');
  const { startServer, stopDispatchScheduler } = require('../server');
  const { recoverPendingDispatches, startDispatchScheduler } = require('../services/dispatchService');

  // Double-check live PostgreSQL pool is strictly connected to pattrack_pg_test
  const activeDbResult = await pool.query('SELECT current_database() AS db');
  assertExactTestDb(activeDbResult.rows[0].db);
  console.log(`  ✅ [Safety] Active pool connected strictly to '${activeDbResult.rows[0].db}'`);

  const server = await startServer(TEST_PORT, '127.0.0.1');

  const socketsToClose = [];
  try {
    // Shared logins for synthetic accounts
    const p2Login = await apiRequest('POST', '/api/auth/login', {
      loginId: 'patient2@pattrack.test',
      password: 'password123'
    });
    assert.strictEqual(p2Login.status, 200);
    const p2Token = p2Login.data.accessToken;

    const p3Login = await apiRequest('POST', '/api/auth/login', {
      loginId: 'patient3@pattrack.test',
      password: 'password123'
    });
    assert.strictEqual(p3Login.status, 200);
    const p3Token = p3Login.data.accessToken;
    const p3Id = p3Login.data.user.patientId;

    const adminLogin = await apiRequest('POST', '/api/auth/login', {
      loginId: 'admin@pattrack.test',
      password: 'password123'
    });
    assert.strictEqual(adminLogin.status, 200);
    const adminToken = adminLogin.data.accessToken;

    const d1Login = await apiRequest('POST', '/api/auth/login', { loginId: 'driver1@pattrack.com', password: 'password123' });
    const d2Login = await apiRequest('POST', '/api/auth/login', { loginId: 'driver2@pattrack.com', password: 'password123' });
    const dRing2Login = await apiRequest('POST', '/api/auth/login', { loginId: 'driver_ring2@pattrack.test', password: 'password123' });
    const dRing3Login = await apiRequest('POST', '/api/auth/login', { loginId: 'driver_ring3@pattrack.test', password: 'password123' });
    const dPendingLogin = await apiRequest('POST', '/api/auth/login', { loginId: 'driver_pending@pattrack.test', password: 'password123' });
    const dRejectedLogin = await apiRequest('POST', '/api/auth/login', { loginId: 'driver_rejected@pattrack.test', password: 'password123' });

    // ─────────────────────────────────────────────────────────────────
    // GROUP A: OFFLINE SOS SYNC, IDEMPOTENCY, STALE & EXPIRY
    // ─────────────────────────────────────────────────────────────────
    console.log('\n--- GROUP A: Offline SOS, Idempotency & Stale Policy ---');

    await recordResult('A', 'Live SOS is NOT blocked by offline stale policy', async () => {
      const res = await apiRequest(
        'POST',
        '/api/emergency/sos',
        {
          latitude: 19.0760,
          longitude: 72.8777,
          accuracy_meters: 8,
          is_offline_queued: false,
          timestamp_captured: new Date(Date.now() - 20 * 60000).toISOString()
        },
        p2Token
      );
      assert.strictEqual(res.status, 201);
      assert.strictEqual(res.data.success, true);
      assert.strictEqual(res.data.emergencyRequest.status, 'searching');
      const cancelRes = await apiRequest(
        'POST',
        '/api/emergency/cancel',
        { emergencyRequestId: res.data.emergencyRequest.id, reason: 'Test cleanup' },
        p2Token
      );
      assert.strictEqual(cancelRes.status, 200);
    });

    await recordResult('A', 'Offline queue sync preserves timestamps & prevents duplicate via idempotency_key', async () => {
      const queuedAt = new Date(Date.now() - 60 * 1000).toISOString();
      const locAt = new Date(Date.now() - 65 * 1000).toISOString();
      const idemKey = 'idem-offline-fresh-001';

      const first = await apiRequest(
        'POST',
        '/api/emergency/sos',
        {
          latitude: 19.0760,
          longitude: 72.8777,
          accuracy_meters: 12,
          timestamp_captured: locAt,
          idempotency_key: idemKey,
          is_offline_queued: true,
          offline_queued_at: queuedAt
        },
        p2Token
      );
      assert.strictEqual(first.status, 201);
      assert.strictEqual(first.data.emergencyRequest.isOfflineQueued, true);
      assert.ok(first.data.emergencyRequest.pickupAddress.includes('OFFLINE SOS'));

      // Retry with same idempotency_key must NOT create a second row
      const retry = await apiRequest(
        'POST',
        '/api/emergency/sos',
        {
          latitude: 19.0760,
          longitude: 72.8777,
          accuracy_meters: 12,
          timestamp_captured: locAt,
          idempotency_key: idemKey,
          is_offline_queued: true,
          offline_queued_at: queuedAt
        },
        p2Token
      );
      assert.strictEqual(retry.status, 200);
      assert.strictEqual(retry.data.isDuplicate, true);
      assert.strictEqual(retry.data.emergencyRequest.id, first.data.emergencyRequest.id);

      const dbRows = await query('SELECT COUNT(*) AS cnt FROM emergency_requests WHERE idempotency_key = $1', [idemKey]);
      assert.strictEqual(Number(dbRows[0].cnt), 1);

      // Existing active emergency must not be duplicated when a different key arrives
      const secondTap = await apiRequest(
        'POST',
        '/api/emergency/sos',
        { latitude: 19.0760, longitude: 72.8777, idempotency_key: 'idem-other-while-active' },
        p2Token
      );
      assert.strictEqual(secondTap.status, 200);
      assert.strictEqual(secondTap.data.isExisting, true);
      assert.strictEqual(secondTap.data.emergencyRequest.id, first.data.emergencyRequest.id);

      await apiRequest(
        'POST',
        '/api/emergency/cancel',
        { emergencyRequestId: first.data.emergencyRequest.id, reason: 'Cleanup' },
        p2Token
      );
    });

    await recordResult('A', 'Stale offline SOS (>5 min) requires confirmation & confirms cleanly', async () => {
      const staleTime = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const idemKey = 'idem-offline-stale-002';

      const rejected = await apiRequest(
        'POST',
        '/api/emergency/sos',
        {
          latitude: 19.0760,
          longitude: 72.8777,
          timestamp_captured: staleTime,
          idempotency_key: idemKey,
          is_offline_queued: true,
          offline_queued_at: staleTime,
          confirm_stale: false
        },
        p2Token
      );
      assert.strictEqual(rejected.status, 409);
      assert.strictEqual(rejected.data.code, 'STALE_OFFLINE_SOS');

      // Now patient confirms dispatching stale location
      const confirmed = await apiRequest(
        'POST',
        '/api/emergency/sos',
        {
          latitude: 19.0760,
          longitude: 72.8777,
          timestamp_captured: staleTime,
          idempotency_key: idemKey,
          is_offline_queued: true,
          offline_queued_at: staleTime,
          confirm_stale: true
        },
        p2Token
      );
      assert.strictEqual(confirmed.status, 201);
      assert.ok(confirmed.data.emergencyRequest.pickupAddress.includes('OFFLINE SOS'));

      await apiRequest(
        'POST',
        '/api/emergency/cancel',
        { emergencyRequestId: confirmed.data.emergencyRequest.id, reason: 'Cleanup' },
        p2Token
      );
    });

    await recordResult('A', 'Expired offline SOS (>30 min) is rejected without confirmation', async () => {
      const expiredTime = new Date(Date.now() - 45 * 60 * 1000).toISOString();
      const res = await apiRequest(
        'POST',
        '/api/emergency/sos',
        {
          latitude: 19.0760,
          longitude: 72.8777,
          timestamp_captured: expiredTime,
          idempotency_key: 'idem-offline-expired-003',
          is_offline_queued: true,
          offline_queued_at: expiredTime
        },
        p2Token
      );
      assert.strictEqual(res.status, 409);
      assert.strictEqual(res.data.code, 'OFFLINE_SOS_EXPIRED');
    });

    // ─────────────────────────────────────────────────────────────────
    // GROUP B: RADIUS EXPANSION, NO DUPLICATES, RESTART RECOVERY, CONCURRENCY
    // ─────────────────────────────────────────────────────────────────
    console.log('\n--- GROUP B: Radius Expansion, Restart Recovery & Concurrency ---');

    const p3Sock = await connectSocket(p3Token);
    const d1Sock = await connectSocket(d1Login.data.accessToken);
    const d2Sock = await connectSocket(d2Login.data.accessToken);
    const dRing2Sock = await connectSocket(dRing2Login.data.accessToken);
    const dRing3Sock = await connectSocket(dRing3Login.data.accessToken);
    const dPendingSock = await connectSocket(dPendingLogin.data.accessToken);
    socketsToClose.push(p3Sock, d1Sock, d2Sock, dRing2Sock, dRing3Sock, dPendingSock);

    const received = { d1: [], d2: [], ring2: [], ring3: [], pending: [], p3Expanded: [], p3NoDriver: [] };
    d1Sock.on('emergency:incoming_request', (d) => received.d1.push(d));
    d2Sock.on('emergency:incoming_request', (d) => received.d2.push(d));
    dRing2Sock.on('emergency:incoming_request', (d) => received.ring2.push(d));
    dRing3Sock.on('emergency:incoming_request', (d) => received.ring3.push(d));
    dPendingSock.on('emergency:incoming_request', (d) => received.pending.push(d));
    p3Sock.on('emergency:radius_expanded', (d) => received.p3Expanded.push(d));
    p3Sock.on('emergency:no_driver_yet', (d) => received.p3NoDriver.push(d));

    p3Sock.emit('join:patient', p3Id);
    d1Sock.emit('join:driver', { driverId: d1Login.data.user.driverId, isOnline: true });
    d2Sock.emit('join:driver', { driverId: d2Login.data.user.driverId, isOnline: true });
    dRing2Sock.emit('join:driver', { driverId: dRing2Login.data.user.driverId, isOnline: true });
    dRing3Sock.emit('join:driver', { driverId: dRing3Login.data.user.driverId, isOnline: true });
    dPendingSock.emit('join:driver', { driverId: dPendingLogin.data.user.driverId, isOnline: true });
    await sleep(300);

    await recordResult('B', 'Progressive 5->10->15km expansion with no duplicate alerts & max-radius stop', async () => {
      const sos = await apiRequest(
        'POST',
        '/api/emergency/sos',
        { latitude: 19.0760, longitude: 72.8777, pickup_address: 'Expansion Test Point' },
        p3Token
      );
      assert.strictEqual(sos.status, 201);
      const reqId = sos.data.emergencyRequest.id;
      assert.strictEqual(sos.data.emergencyRequest.eligibleDriversCount, 2); // d1 & d2 only

      await sleep(300);
      assert.strictEqual(received.d1.filter((x) => x.id === reqId).length, 1);
      assert.strictEqual(received.ring2.filter((x) => x.id === reqId).length, 0);
      assert.strictEqual(received.ring3.filter((x) => x.id === reqId).length, 0);
      assert.strictEqual(received.pending.filter((x) => x.id === reqId).length, 0);

      // Wait for stage 2 (10 km)
      await sleep(1300);
      const [row2] = await query('SELECT dispatch_stage, search_radius_km FROM emergency_requests WHERE id = $1', [reqId]);
      assert.strictEqual(row2.dispatch_stage, 2);
      assert.strictEqual(parseFloat(row2.search_radius_km), 10);
      assert.strictEqual(received.ring2.filter((x) => x.id === reqId).length, 1);
      assert.strictEqual(received.d1.filter((x) => x.id === reqId).length, 1); // NO duplicate

      // Wait for stage 3 (15 km)
      await sleep(1300);
      const [row3] = await query('SELECT dispatch_stage, search_radius_km FROM emergency_requests WHERE id = $1', [reqId]);
      assert.strictEqual(row3.dispatch_stage, 3);
      assert.strictEqual(parseFloat(row3.search_radius_km), 15);
      assert.strictEqual(received.ring3.filter((x) => x.id === reqId).length, 1);
      assert.strictEqual(received.d1.filter((x) => x.id === reqId).length, 1); // NO duplicate
      assert.strictEqual(received.ring2.filter((x) => x.id === reqId).length, 1); // NO duplicate

      // Wait for max radius timeout
      await sleep(1300);
      const [row4] = await query('SELECT next_expansion_at FROM emergency_requests WHERE id = $1', [reqId]);
      assert.strictEqual(row4.next_expansion_at, null);
      assert.ok(received.p3NoDriver.some((x) => x.requestId === reqId));

      await apiRequest('POST', '/api/emergency/cancel', { emergencyRequestId: reqId, reason: 'Cleanup' }, p3Token);
    });

    await recordResult('B', 'Cancellation stops radius expansion immediately', async () => {
      const sos = await apiRequest(
        'POST',
        '/api/emergency/sos',
        { latitude: 19.0760, longitude: 72.8777 },
        p3Token
      );
      const reqId = sos.data.emergencyRequest.id;
      await sleep(200);
      const cancelRes = await apiRequest('POST', '/api/emergency/cancel', { emergencyRequestId: reqId, reason: 'User cancel' }, p3Token);
      assert.strictEqual(cancelRes.status, 200);

      await sleep(1500);
      const [row] = await query('SELECT status, dispatch_stage, next_expansion_at FROM emergency_requests WHERE id = $1', [reqId]);
      assert.strictEqual(row.status, 'cancelled');
      assert.strictEqual(row.dispatch_stage, 1);
      assert.strictEqual(row.next_expansion_at, null);
      assert.strictEqual(received.ring2.filter((x) => x.id === reqId).length, 0);
    });

    await recordResult('B', 'Concurrent acceptance allows ONLY one driver & stops expansion', async () => {
      const sos = await apiRequest(
        'POST',
        '/api/emergency/sos',
        { latitude: 19.0760, longitude: 72.8777 },
        p3Token
      );
      const reqId = sos.data.emergencyRequest.id;

      // Fire two drivers simultaneously
      const [acc1, acc2] = await Promise.all([
        apiRequest('POST', '/api/emergency/accept', { emergencyRequestId: reqId }, d1Login.data.accessToken),
        apiRequest('POST', '/api/emergency/accept', { emergencyRequestId: reqId }, d2Login.data.accessToken)
      ]);
      const statuses = [acc1.status, acc2.status].sort();
      assert.deepStrictEqual(statuses, [200, 409]);

      const winnerToken = acc1.status === 200 ? d1Login.data.accessToken : d2Login.data.accessToken;
      await sleep(1500);
      const [row] = await query('SELECT status, dispatch_stage, next_expansion_at FROM emergency_requests WHERE id = $1', [reqId]);
      assert.strictEqual(row.status, 'accepted');
      assert.strictEqual(row.dispatch_stage, 1);
      assert.strictEqual(row.next_expansion_at, null);
      assert.strictEqual(received.ring2.filter((x) => x.id === reqId).length, 0);

      // Complete emergency so winning driver is free for Part 1 regression
      const comp = await apiRequest(
        'POST',
        '/api/emergency/status',
        { emergencyRequestId: reqId, newStatus: 'completed', hospitalId: 1, totalDistanceKm: 2.5 },
        winnerToken
      );
      assert.strictEqual(comp.status, 200);
    });

    await recordResult('B', 'Scheduler recovers pending dispatch after simulated server restart', async () => {
      const sos = await apiRequest(
        'POST',
        '/api/emergency/sos',
        { latitude: 19.0760, longitude: 72.8777 },
        p3Token
      );
      const reqId = sos.data.emergencyRequest.id;

      // Simulate server shutdown before timer fires
      stopDispatchScheduler();
      await sleep(1500); // Timer would have fired while server was down

      // Simulate server boot recovery
      await recoverPendingDispatches();
      startDispatchScheduler();
      await sleep(600);

      const [row] = await query('SELECT dispatch_stage, search_radius_km FROM emergency_requests WHERE id = $1', [reqId]);
      assert.ok(row.dispatch_stage >= 2, `Expected recovered dispatch_stage >= 2, got ${row.dispatch_stage}`);
      assert.ok(received.ring2.filter((x) => x.id === reqId).length >= 1);

      await apiRequest('POST', '/api/emergency/cancel', { emergencyRequestId: reqId, reason: 'Cleanup' }, p3Token);
    });

    // ─────────────────────────────────────────────────────────────────
    // GROUP C: DRIVER DOCUMENT VERIFICATION & SECURITY
    // ─────────────────────────────────────────────────────────────────
    console.log('\n--- GROUP C: Driver Document Verification & Security ---');

    // Register a new synthetic driver (defaults to pending)
    const regNewDriver = await apiRequest('POST', '/api/auth/register/driver', {
      email: 'newdocdriver@pattrack.test',
      phone: '9000000888',
      password: 'password123',
      fullName: 'Doc Test Driver',
      drivingLicenseNo: 'DL-DOC-8888',
      serviceArea: 'Zone 1',
      rtoCode: 'MH-05',
      ambulanceRegistrationNumber: 'SYN-88-DOC-8888',
      ambulanceType: 'Basic Life Support (BLS)'
    });
    assert.strictEqual(regNewDriver.status, 201);
    assert.strictEqual(regNewDriver.data.user.verificationStatus, 'pending');
    const newDrvToken = regNewDriver.data.accessToken;
    const newDrvId = regNewDriver.data.user.driverId;

    const validJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
    const validPdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n', 'utf8');

    let uploadedDoc1Id = null;
    let uploadedDoc2Id = null;

    await recordResult('C', 'Invalid MIME, extension, magic bytes & >10MB file uploads are rejected', async () => {
      // 1. Invalid MIME
      const badMime = await uploadMultipart('/api/driver/documents', { document_type: 'driving_license' }, 'document', 'test.txt', 'text/plain', Buffer.from('hello'), newDrvToken);
      assert.strictEqual(badMime.status, 400);

      // 2. Invalid extension with JPEG MIME
      const badExt = await uploadMultipart('/api/driver/documents', { document_type: 'driving_license' }, 'document', 'malware.exe', 'image/jpeg', validJpeg, newDrvToken);
      assert.strictEqual(badExt.status, 400);

      // 3. Spoofed magic bytes (text inside .jpg)
      const badMagic = await uploadMultipart('/api/driver/documents', { document_type: 'driving_license' }, 'document', 'fake.jpg', 'image/jpeg', Buffer.from('THIS IS NOT A JPEG'), newDrvToken);
      assert.strictEqual(badMagic.status, 400);

      // 4. Oversized (> 10 MB)
      const bigBuf = Buffer.alloc(10 * 1024 * 1024 + 512, 0xff);
      bigBuf[0] = 0xff; bigBuf[1] = 0xd8; bigBuf[2] = 0xff;
      const tooBig = await uploadMultipart('/api/driver/documents', { document_type: 'driving_license' }, 'document', 'huge.jpg', 'image/jpeg', bigBuf, newDrvToken);
      assert.strictEqual(tooBig.status, 400);
    });

    await recordResult('C', 'Valid JPEG & PDF uploads succeed & secure retrieval enforces ownership', async () => {
      const up1 = await uploadMultipart('/api/driver/documents', { document_type: 'driving_license' }, 'document', 'license.jpg', 'image/jpeg', validJpeg, newDrvToken);
      assert.strictEqual(up1.status, 201);
      uploadedDoc1Id = up1.data.document.id;

      const up2 = await uploadMultipart('/api/driver/documents', { document_type: 'vehicle_rc' }, 'document', 'rc.pdf', 'application/pdf', validPdf, newDrvToken);
      assert.strictEqual(up2.status, 201);
      uploadedDoc2Id = up2.data.document.id;

      // Unauthenticated access rejected
      const unauthGet = await apiRequest('GET', `/api/documents/${uploadedDoc1Id}`);
      assert.strictEqual(unauthGet.status, 401);

      // Other driver / patient access rejected
      const otherDrvGet = await apiRequest('GET', `/api/documents/${uploadedDoc1Id}`, null, d1Login.data.accessToken);
      assert.strictEqual(otherDrvGet.status, 403);
      const patientGet = await apiRequest('GET', `/api/documents/${uploadedDoc1Id}`, null, p2Token);
      assert.strictEqual(patientGet.status, 403);

      // Static public path must NOT expose file
      const [dbDoc] = await query('SELECT document_url FROM driver_documents WHERE id = $1', [uploadedDoc1Id]);
      const publicStatic = await apiRequest('GET', `/secure_uploads/${dbDoc.document_url}`);
      assert.strictEqual(publicStatic.status, 404);

      // Owning driver & admin can download
      const ownerGet = await apiRequest('GET', `/api/documents/${uploadedDoc1Id}`, null, newDrvToken);
      assert.strictEqual(ownerGet.status, 200);
      assert.deepStrictEqual(ownerGet.rawBuffer, validJpeg);

      const adminGet = await apiRequest('GET', `/api/documents/${uploadedDoc2Id}`, null, adminToken);
      assert.strictEqual(adminGet.status, 200);
      assert.deepStrictEqual(adminGet.rawBuffer, validPdf);
    });

    await recordResult('C', 'Pending & Rejected drivers cannot go online or accept emergencies; Admin approve unlocks driver', async () => {
      // Pending driver cannot go online or accept
      const pendingOnline = await apiRequest('POST', '/api/driver/availability', { isOnline: true }, newDrvToken);
      assert.strictEqual(pendingOnline.status, 403);
      assert.strictEqual(pendingOnline.data.code, 'DRIVER_NOT_VERIFIED');

      const pendingAccept = await apiRequest('POST', '/api/emergency/accept', { emergencyRequestId: 1 }, dPendingLogin.data.accessToken);
      assert.strictEqual(pendingAccept.status, 403);

      // Non-admin cannot verify
      const nonAdminVerify = await apiRequest('POST', `/api/admin/documents/${uploadedDoc1Id}/verify`, { action: 'approve' }, newDrvToken);
      assert.strictEqual(nonAdminVerify.status, 403);

      // Admin rejects driving_license -> driver status becomes 'rejected'
      const rejectRes = await apiRequest(
        'POST',
        `/api/admin/documents/${uploadedDoc1Id}/verify`,
        { action: 'reject', rejection_reason: 'Blurry photo' },
        adminToken
      );
      assert.strictEqual(rejectRes.status, 200);
      assert.strictEqual(rejectRes.data.driverVerificationStatus, 'rejected');

      const rejectedOnline = await apiRequest('POST', '/api/driver/availability', { isOnline: true }, newDrvToken);
      assert.strictEqual(rejectedOnline.status, 403);
      const rejectedAccept = await apiRequest('POST', '/api/emergency/accept', { emergencyRequestId: 1 }, dRejectedLogin.data.accessToken);
      assert.strictEqual(rejectedAccept.status, 403);

      // Driver replaces rejected driving_license -> returns to 'pending'
      const upReplace = await uploadMultipart('/api/driver/documents', { document_type: 'driving_license' }, 'document', 'license_clear.jpg', 'image/jpeg', validJpeg, newDrvToken);
      assert.strictEqual(upReplace.status, 201);
      const replacementId = upReplace.data.document.id;

      // Admin approves replacement license + vehicle RC -> driver becomes 'verified'
      const app1 = await apiRequest('POST', `/api/admin/documents/${replacementId}/verify`, { action: 'approve' }, adminToken);
      assert.strictEqual(app1.status, 200);
      assert.strictEqual(app1.data.driverVerificationStatus, 'pending'); // RC still pending

      const app2 = await apiRequest('POST', `/api/admin/documents/${uploadedDoc2Id}/verify`, { action: 'approve' }, adminToken);
      assert.strictEqual(app2.status, 200);
      assert.strictEqual(app2.data.driverVerificationStatus, 'verified');

      const [drvRow] = await query('SELECT verification_status, verified_by_user_id, verified_at FROM drivers WHERE id = $1', [newDrvId]);
      assert.strictEqual(drvRow.verification_status, 'verified');
      assert.strictEqual(drvRow.verified_by_user_id, adminLogin.data.user.id);
      assert.ok(drvRow.verified_at);

      // Verified driver can now go online
      const okOnline = await apiRequest('POST', '/api/driver/availability', { isOnline: true }, newDrvToken);
      assert.strictEqual(okOnline.status, 200);
      assert.strictEqual(okOnline.data.isOnline, true);

      // Clean offline after verification test
      await apiRequest('POST', '/api/driver/availability', { isOnline: false }, newDrvToken);
    });

    // ─────────────────────────────────────────────────────────────────
    // GROUP D: AUTHENTICATION, TOKEN REFRESH, ROTATION, REUSE & REVOCATION
    // ─────────────────────────────────────────────────────────────────
    console.log('\n--- GROUP D: Auth Token Refresh, Rotation & Security ---');

    await recordResult('D', 'Login, access expiry, refresh rotation, reuse family revocation, logout & legacy upgrade', async () => {
      const loginRes = await apiRequest('POST', '/api/auth/login', { loginId: 'patient2@pattrack.test', password: 'password123' });
      assert.strictEqual(loginRes.status, 200);
      const { accessToken: at1, refreshToken: rt1, user: loggedUser } = loginRes.data;
      assert.ok(at1 && rt1);

      // 1. Access /auth/me with accessToken
      const me1 = await apiRequest('GET', '/api/auth/me', null, at1);
      assert.strictEqual(me1.status, 200);

      // 2. Expired access token returns 401 TOKEN_EXPIRED
      const jwtSecret = process.env.JWT_SECRET || 'pattrack_super_secure_emergency_jwt_secret_key_2026';
      const expiredAccess = jwt.sign({ id: loggedUser.id, email: loggedUser.email, role: 'patient', type: 'access' }, jwtSecret, { expiresIn: '-5s' });
      const expRes = await apiRequest('GET', '/api/auth/me', null, expiredAccess);
      assert.strictEqual(expRes.status, 401);
      assert.strictEqual(expRes.data.code, 'TOKEN_EXPIRED');

      // 3. Refresh token rotation
      const ref1 = await apiRequest('POST', '/api/auth/refresh', { refreshToken: rt1 });
      assert.strictEqual(ref1.status, 200);
      const { accessToken: at2, refreshToken: rt2 } = ref1.data;
      assert.ok(at2 && rt2 && rt2 !== rt1);

      const me2 = await apiRequest('GET', '/api/auth/me', null, at2);
      assert.strictEqual(me2.status, 200);

      // 4. Reuse detection: reusing rt1 rejects and revokes entire family (including rt2!)
      const reuse = await apiRequest('POST', '/api/auth/refresh', { refreshToken: rt1 });
      assert.strictEqual(reuse.status, 401);
      assert.strictEqual(reuse.data.code, 'TOKEN_REUSE_DETECTED');

      const postReuseRt2 = await apiRequest('POST', '/api/auth/refresh', { refreshToken: rt2 });
      assert.strictEqual(postReuseRt2.status, 401);
      assert.strictEqual(postReuseRt2.data.code, 'TOKEN_REUSE_DETECTED');

      // 5. Expired refresh token rejected
      const expiredRaw = crypto.randomBytes(48).toString('hex');
      const expiredHash = crypto.createHash('sha256').update(expiredRaw).digest('hex');
      await query(
        `INSERT INTO refresh_tokens (user_id, token_hash, family_id, expires_at) VALUES ($1, $2, 'exp_fam', NOW() - INTERVAL '1 day')`,
        [loggedUser.id, expiredHash]
      );
      const expRefRes = await apiRequest('POST', '/api/auth/refresh', { refreshToken: expiredRaw });
      assert.strictEqual(expRefRes.status, 401);
      assert.strictEqual(expRefRes.data.code, 'REFRESH_TOKEN_EXPIRED');

      // 6. Logout revokes active refresh token
      const login2 = await apiRequest('POST', '/api/auth/login', { loginId: 'patient2@pattrack.test', password: 'password123' });
      const rt3 = login2.data.refreshToken;
      const logoutRes = await apiRequest('POST', '/api/auth/logout', { refreshToken: rt3 });
      assert.strictEqual(logoutRes.status, 200);
      const afterLogoutRef = await apiRequest('POST', '/api/auth/refresh', { refreshToken: rt3 });
      assert.strictEqual(afterLogoutRef.status, 401);

      // 7. Legacy 30-day JWT (without type field) upgrades safely via /api/auth/upgrade-session
      const legacyJwt = jwt.sign({ id: loggedUser.id, email: loggedUser.email, role: 'patient' }, jwtSecret, { expiresIn: '30d' });
      const legacyMe = await apiRequest('GET', '/api/auth/me', null, legacyJwt);
      assert.strictEqual(legacyMe.status, 200);
      const upgradeRes = await apiRequest('POST', '/api/auth/upgrade-session', {}, legacyJwt);
      assert.strictEqual(upgradeRes.status, 200);
      assert.ok(upgradeRes.data.accessToken && upgradeRes.data.refreshToken);

      // 8. Role & Socket unauthorized checks
      const patientToDriver = await apiRequest('GET', '/api/driver/dashboard', null, at2);
      assert.strictEqual(patientToDriver.status, 403);

      let unauthSockRejected = false;
      try {
        await connectSocket(null);
      } catch (e) {
        unauthSockRejected = true;
      }
      assert.strictEqual(unauthSockRejected, true);
    });

    // ─────────────────────────────────────────────────────────────────
    // GROUP E: EXISTING PART 1 WORKFLOW REGRESSION (testEmergencyWorkflow.js)
    // ─────────────────────────────────────────────────────────────────
    console.log('\n--- GROUP E: Existing Part 1 Workflow Regression ---');

    await recordResult('E', 'Existing testEmergencyWorkflow.js passes against pattrack_pg_test', async () => {
      // Ensure driver1 & driver2 are online for Part 1 test
      await apiRequest('POST', '/api/driver/availability', { isOnline: true }, d1Login.data.accessToken);
      await apiRequest('POST', '/api/driver/availability', { isOnline: true }, d2Login.data.accessToken);

      await new Promise((resolve, reject) => {
        execFile(
          process.execPath,
          [path.join(__dirname, 'testEmergencyWorkflow.js')],
          { env: { ...process.env, TEST_PORT: String(TEST_PORT) } },
          (err, stdout, stderr) => {
            console.log(stdout);
            if (stderr) console.error(stderr);
            if (err) return reject(err);
            assert.ok(stdout.includes('ALL WORKFLOW & CONCURRENCY TESTS PASSED FLAWLESSLY!'));
            resolve();
          }
        );
      });
    });

    console.log('\n===========================================================');
    console.log(`🎉 ALL ${results.length} AUTOMATED PHASE 1 & REGRESSION TESTS PASSED!`);
    console.log('===========================================================');
  } finally {
    socketsToClose.forEach((s) => {
      try { s.disconnect(); } catch (_) {}
    });
    stopDispatchScheduler();
    await new Promise((resolve) => server.close(resolve));
    await pool.end();

    // Remove ONLY test-uploaded files added during this suite
    if (fs.existsSync(UPLOAD_DIR)) {
      for (const file of fs.readdirSync(UPLOAD_DIR)) {
        if (!initialUploads.has(file)) {
          const full = path.join(UPLOAD_DIR, file);
          try {
            if (fs.statSync(full).isFile()) fs.unlinkSync(full);
          } catch (_) {}
        }
      }
    }

    await cleanupTestDatabase(ALLOWED_TEST_DB);
  }
}

runAllTests().catch((err) => {
  console.error('\n❌ TEST SUITE FAILED:', err);
  process.exit(1);
});
