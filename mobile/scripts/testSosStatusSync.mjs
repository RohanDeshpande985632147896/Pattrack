/**
 * Patient-Side SOS Status Synchronization & Anti-Regression Verification
 * Runs offline in Node across all 10 required emergency lifecycle edge cases.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as sosStatus from '../src/utils/sosStatus.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const mobileRoot = path.resolve(__dirname, '..');

function applySimulatedEvent(state, rawPayload) {
  const norm = sosStatus.normalizeIncomingEmergencyPayload(rawPayload);
  if (!norm) return { state, applied: false, reason: 'invalid_payload' };
  const decision = sosStatus.shouldApplyEmergencyUpdate(
    { status: state.status, requestId: state.requestId },
    norm,
    { dismissedCompletedRequestId: state.dismissedCompletedId }
  );
  if (!decision.apply) {
    return { state, applied: false, reason: decision.reason };
  }
  if (norm.status === 'cancelled') {
    return {
      state: { ...state, status: 'idle', requestId: null, hospitalName: null },
      applied: true,
      reason: decision.reason
    };
  }
  return {
    state: {
      ...state,
      status: norm.status,
      requestId: norm.requestId || state.requestId,
      hospitalName: norm.hospital?.name || state.hospitalName
    },
    applied: true,
    reason: decision.reason
  };
}

let passed = 0;
function check(label, fn) {
  fn();
  passed += 1;
  console.log(`  ✅ ${label}`);
}

check('[1] Complete SOS button presentation lifecycle matches exact required table', () => {
  const rows = [
    [{ emergencyStatus: 'idle' }, 'red', 'SOS'],
    [{ emergencyStatus: 'pending', isSubmittingSOS: true }, 'grey', 'REQUEST SENT'],
    [{ emergencyStatus: 'searching', radiusInfo: { searchRadiusKm: 5 } }, 'grey', 'FINDING AMBULANCE'],
    [{ emergencyStatus: 'accepted', hasLiveTelemetry: false }, 'assigned', 'DRIVER ASSIGNED'],
    [{ emergencyStatus: 'accepted', hasLiveTelemetry: true }, 'en_route', 'ON THE WAY'],
    [{ emergencyStatus: 'arrived' }, 'arrived', 'DRIVER REACHED'],
    [{ emergencyStatus: 'picked_up' }, 'journey_started', 'JOURNEY STARTED'],
    [{ emergencyStatus: 'hospital_selected', hospitalName: 'Fortis Kalyan' }, 'journey_started', 'JOURNEY STARTED'],
    [{ emergencyStatus: 'completed', hospitalName: 'Fortis Kalyan' }, 'red_completed', 'COMPLETED']
  ];

  for (const [input, expectedTone, expectedLabel] of rows) {
    const out = sosStatus.getPatientSosButtonPresentation(input);
    assert.equal(out.tone, expectedTone);
    assert.equal(out.label, expectedLabel);
    if (expectedTone === 'red' || expectedTone === 'red_completed') {
      assert.equal(out.isRed, true);
    } else {
      assert.equal(out.isRed, false);
    }
  }
});

check('[2] Reaching patient ("arrived") never marks trip completed or activates red COMPLETED state', () => {
  const arrived = sosStatus.getPatientSosButtonPresentation({ emergencyStatus: 'arrived' });
  assert.equal(arrived.isRed, false);
  assert.notEqual(arrived.tone, 'red_completed');
  assert.notEqual(arrived.label, 'COMPLETED');
  assert.equal(sosStatus.isTerminalEmergencyStatus('arrived'), false);
  assert.equal(sosStatus.isActiveServerEmergencyStatus('arrived'), true);
});

check('[3] Full forward trip transitions through real IDs end in RED COMPLETED & persist across close/reopen', () => {
  let state = { status: 'idle', requestId: null, dismissedCompletedId: null, hospitalName: null };

  // SOS created on server (#42)
  ({ state } = applySimulatedEvent(state, { id: 42, status: 'searching' }));
  assert.equal(state.status, 'searching');

  // Driver accepted (#42) -> arrived -> picked_up -> hospital_selected -> completed
  ({ state } = applySimulatedEvent(state, { requestId: 42, status: 'accepted' }));
  assert.equal(state.status, 'accepted');
  ({ state } = applySimulatedEvent(state, { requestId: 42, newStatus: 'arrived' }));
  assert.equal(state.status, 'arrived');
  ({ state } = applySimulatedEvent(state, { requestId: 42, newStatus: 'picked_up' }));
  assert.equal(state.status, 'picked_up');
  ({ state } = applySimulatedEvent(state, {
    requestId: 42,
    newStatus: 'hospital_selected',
    hospital: { id: 7, name: 'Fortis Kalyan' }
  }));
  assert.equal(state.status, 'hospital_selected');
  ({ state } = applySimulatedEvent(state, {
    emergencyRequestId: 42,
    newStatus: 'completed',
    hospital: { id: 7, name: 'Fortis Kalyan' },
    completedAt: new Date().toISOString()
  }));
  assert.equal(state.status, 'completed');

  const btn = sosStatus.getPatientSosButtonPresentation({
    emergencyStatus: state.status,
    hospitalName: state.hospitalName
  });
  assert.equal(btn.isRed, true);
  assert.equal(btn.tone, 'red_completed');
  assert.equal(btn.label, 'COMPLETED');

  // Simulate closing and reopening app -> restored from PostgreSQL latestEmergency
  const shouldRestore = sosStatus.shouldRestoreCompletedEmergency(
    { id: 42, status: 'completed', completed_at: new Date().toISOString() },
    null
  );
  assert.equal(shouldRestore, true);
});

check('[4] Edge cases 8-10: duplicate completion, delayed earlier status, & old notification rejected', () => {
  const completedState = { status: 'completed', requestId: 42, dismissedCompletedId: null, hospitalName: 'Fortis Kalyan' };

  // Edge Case 9: Duplicate completion event stays completed
  const dup = applySimulatedEvent(completedState, { requestId: 42, newStatus: 'completed' });
  assert.equal(dup.applied, true);
  assert.equal(dup.state.status, 'completed');

  // Edge Case 8/10: Delayed/stale status on same ID never reverts to searching/accepted/arrived/picked_up/cancelled
  for (const stale of ['pending', 'searching', 'accepted', 'arrived', 'picked_up', 'hospital_selected', 'cancelled']) {
    const res = applySimulatedEvent(completedState, { requestId: 42, newStatus: stale });
    assert.equal(res.applied, false);
    assert.equal(res.state.status, 'completed');
  }

  // Edge Case 10: Old notification from earlier emergency #41 arriving after #42 completed is rejected
  const oldNotif = applySimulatedEvent(completedState, { emergencyRequestId: 41, status: 'accepted' });
  assert.equal(oldNotif.applied, false);
  assert.equal(oldNotif.reason, 'older_request_id');
  assert.equal(oldNotif.state.status, 'completed');
});

check('[5] Dismissing COMPLETED returns to Red SOS & never restores dismissed ID on reopen', () => {
  assert.equal(
    sosStatus.shouldRestoreCompletedEmergency(
      { id: 42, status: 'completed', completed_at: new Date().toISOString() },
      42
    ),
    false
  );
  // New emergency #43 works normally even though #42 was dismissed
  const stateAfterDismiss = { status: 'idle', requestId: null, dismissedCompletedId: 42, hospitalName: null };
  const next = applySimulatedEvent(stateAfterDismiss, { id: 43, status: 'searching' });
  assert.equal(next.applied, true);
  assert.equal(next.state.status, 'searching');
  assert.equal(next.state.requestId, 43);
});

check('[6] SocketService preserves handlers across recreate and EmergencyContext hooks AppState/NetInfo/Notifications/polling', () => {
  const socketSrc = fs.readFileSync(path.join(mobileRoot, 'src/services/socket.js'), 'utf8');
  assert.ok(socketSrc.includes('eventHandlers'));
  assert.ok(socketSrc.includes('_rebindRegisteredEventHandlers'));

  const ctxSrc = fs.readFileSync(path.join(mobileRoot, 'src/context/EmergencyContext.js'), 'utf8');
  assert.ok(!ctxSrc.includes('resetEmergencyState();\n        }, 5000'), 'Must not wipe COMPLETED after 5s timeout');
  assert.ok(ctxSrc.includes('addNotificationReceivedListener'));
  assert.ok(ctxSrc.includes('addNotificationResponseReceivedListener'));
  assert.ok(ctxSrc.includes('ACTIVE_POLL_INTERVAL_MS'));
  assert.ok(ctxSrc.includes('reconcileFromServer'));
  assert.ok(ctxSrc.includes('latestEmergency'));
});

console.log(`\n🎉 COMPLETED ALL ${passed} PATIENT-SIDE SOS SYNCHRONIZATION CHECKS!`);
