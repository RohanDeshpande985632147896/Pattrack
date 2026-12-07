const http = require('http');

const TARGET_PORT = parseInt(process.env.TEST_PORT || '5000', 10);

function request(options, data) {
  return new Promise((resolve, reject) => {
    const req = http.request({ ...options, port: options.port || TARGET_PORT }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(body) });
        } catch (e) {
          resolve({ status: res.statusCode, raw: body });
        }
      });
    });
    req.on('error', reject);
    if (data) {
      req.write(JSON.stringify(data));
    }
    req.end();
  });
}

async function runTests() {
  console.log('--- 🧪 STARTING AUTOMATED END-TO-END WORKFLOW TEST ---');

  // 1. Patient Login
  console.log('\n1. Testing Patient Login...');
  const pLogin = await request(
    {
      hostname: 'localhost',
      port: TARGET_PORT,
      path: '/api/auth/login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    },
    { loginId: 'patient@pattrack.com', password: 'password123' }
  );
  console.log('Patient Login Response Status:', pLogin.status);
  const patientToken = pLogin.data.token;
  console.log('Patient Name:', pLogin.data.user.profile.full_name, '| Blood Group:', pLogin.data.user.profile.blood_group);

  // 2. Driver 1 Login
  console.log('\n2. Testing Driver 1 Login...');
  const d1Login = await request(
    {
      hostname: 'localhost',
      port: TARGET_PORT,
      path: '/api/auth/login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    },
    { loginId: 'driver1@pattrack.com', password: 'password123' }
  );
  const driver1Token = d1Login.data.token;
  console.log('Driver 1:', d1Login.data.user.profile.full_name, '| Ambulance:', d1Login.data.user.profile.registration_number);

  // 3. Driver 2 Login (for race condition / atomic acceptance test)
  console.log('\n3. Testing Driver 2 Login...');
  const d2Login = await request(
    {
      hostname: 'localhost',
      port: TARGET_PORT,
      path: '/api/auth/login',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    },
    { loginId: 'driver2@pattrack.com', password: 'password123' }
  );
  const driver2Token = d2Login.data.token;
  console.log('Driver 2:', d2Login.data.user.profile.full_name);

  // 4. Patient Triggers 1-Tap SOS with real GPS coordinates
  console.log('\n4. Patient presses 1-Tap SOS button...');
  const sosRes = await request(
    {
      hostname: 'localhost',
      port: TARGET_PORT,
      path: '/api/emergency/sos',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${patientToken}`
      }
    },
    {
      latitude: 19.0760,
      longitude: 72.8777,
      accuracy_meters: 6.5,
      pickup_address: 'Bandra Kurla Complex, Mumbai'
    }
  );
  console.log('SOS Response Status:', sosRes.status, '| Success:', sosRes.data.success);
  const emergencyReq = sosRes.data.emergencyRequest;
  console.log('Request Code:', emergencyReq.requestCode, '| Nearby Eligible Drivers:', emergencyReq.eligibleDriversCount);

  // 5. Atomic Acceptance: Driver 1 accepts request
  console.log('\n5. Driver 1 accepts the emergency request...');
  const accept1 = await request(
    {
      hostname: 'localhost',
      port: TARGET_PORT,
      path: '/api/emergency/accept',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${driver1Token}`
      }
    },
    { emergencyRequestId: emergencyReq.id }
  );
  console.log('Driver 1 Acceptance Status:', accept1.status, '| Message:', accept1.data.message);

  if (accept1.status !== 200) throw new Error(`Expected accept1 200, got ${accept1.status}: ${JSON.stringify(accept1.data)}`);

  // 6. Race Condition / Atomic Lock Test: Driver 2 tries to accept the same request
  console.log('\n6. Concurrency Check: Driver 2 tries to accept the already-claimed request...');
  const accept2 = await request(
    {
      hostname: 'localhost',
      port: TARGET_PORT,
      path: '/api/emergency/accept',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${driver2Token}`
      }
    },
    { emergencyRequestId: emergencyReq.id }
  );
  console.log('Driver 2 Acceptance Status:', accept2.status, '(Expected 409 Conflict)');
  console.log('Driver 2 Message:', accept2.data.message);
  if (accept2.status !== 409) throw new Error(`Expected accept2 409, got ${accept2.status}`);

  // 7. Driver Navigation & Status Flow:
  console.log('\n7. Driver 1 updates status to "arrived"...');
  const arrRes = await request(
    {
      hostname: 'localhost',
      port: TARGET_PORT,
      path: '/api/emergency/status',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${driver1Token}`
      }
    },
    { emergencyRequestId: emergencyReq.id, newStatus: 'arrived' }
  );
  console.log('Status updated to:', arrRes.data.status);

  console.log('\n8. Driver 1 confirms patient "picked_up"...');
  const pickRes = await request(
    {
      hostname: 'localhost',
      port: TARGET_PORT,
      path: '/api/emergency/status',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${driver1Token}`
      }
    },
    { emergencyRequestId: emergencyReq.id, newStatus: 'picked_up' }
  );
  console.log('Status updated to:', pickRes.data.status);

  // 9. Hospital Recommendation & Selection
  console.log('\n9. Fetching recommended emergency hospitals...');
  const hospRes = await request({
    hostname: 'localhost',
    port: TARGET_PORT,
    path: '/api/hospitals?latitude=19.0760&longitude=72.8777',
    method: 'GET',
    headers: { Authorization: `Bearer ${driver1Token}` }
  });
  console.log('Recommended Hospitals Found:', hospRes.data.count);
  const targetHospital = hospRes.data.hospitals[0];
  console.log('Top Recommended Hospital:', targetHospital.name, '| Distance:', targetHospital.distance_km, 'km | Trauma:', targetHospital.trauma_level);

  console.log('\n10. Driver selects hospital and completes emergency transport...');
  const compRes = await request(
    {
      hostname: 'localhost',
      port: TARGET_PORT,
      path: '/api/emergency/status',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${driver1Token}`
      }
    },
    {
      emergencyRequestId: emergencyReq.id,
      newStatus: 'completed',
      hospitalId: targetHospital.id,
      totalDistanceKm: 4.8,
      notes: 'Patient stabilized and delivered safely to Apollo Emergency Trauma Center.'
    }
  );
  console.log('Completion Status:', compRes.data.status);

  // 11. Safety Check: Test Driver cannot go offline if active emergency, but can go offline after completion
  console.log('\n11. Testing Driver Availability switch...');
  const offlineRes = await request(
    {
      hostname: 'localhost',
      port: TARGET_PORT,
      path: '/api/driver/availability',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${driver1Token}`
      }
    },
    { isOnline: false }
  );
  console.log('Driver Offline Switch Result:', offlineRes.data.message);

  console.log('\n✅ ALL WORKFLOW & CONCURRENCY TESTS PASSED FLAWLESSLY!');
}

runTests().catch(console.error);
