/**
 * DISPATCH EXPANSION SERVICE
 * ─────────────────────────────────────────────────────────────────
 * Implements automatic search-radius expansion for emergency requests.
 *
 * DESIGN GUARANTEES (Phase 1 Feature B):
 * 1. Database-backed: expansion stage, notified driver IDs, and next_expansion_at
 *    are persisted in PostgreSQL and polled/recovered cleanly across server restarts.
 * 2. Atomic expansion lock: each expansion checks & claims the stage inside a
 *    PostgreSQL SELECT ... FOR UPDATE transaction so timers and poller never duplicate alerts.
 * 3. No duplicate driver notifications: tracks dispatched_driver_ids per emergency.
 * 4. Stops immediately when accepted, cancelled, or completed.
 * 5. Progressive expansion: e.g. 5 -> 10 -> 15 km (env configurable).
 */

const { query, getTransactionConnection } = require('../config/db');
const { findNearbyOnlineDrivers } = require('./locationService');
const {
  notifyNearbyDrivers,
  notifyRadiusExpanded,
  notifyNoDriversFound
} = require('./socketService');

function getConfig() {
  return {
    initialRadius: parseFloat(process.env.INITIAL_DISPATCH_RADIUS_KM || '5.0'),
    maxRadius: parseFloat(process.env.MAX_DISPATCH_RADIUS_KM || '15.0'),
    stepKm: parseFloat(process.env.RADIUS_EXPANSION_STEP_KM || '5.0'),
    timeoutMs: Math.max(200, Math.round(parseFloat(process.env.RADIUS_EXPANSION_TIMEOUT_SEC || '30') * 1000))
  };
}

// Parse JSONB column whether PostgreSQL returned an Array or a JSON string
function parseDriverIdArray(rawVal) {
  if (Array.isArray(rawVal)) return rawVal.map(Number);
  if (typeof rawVal === 'string' && rawVal.trim()) {
    try {
      const parsed = JSON.parse(rawVal);
      return Array.isArray(parsed) ? parsed.map(Number) : [];
    } catch (_) {
      return [];
    }
  }
  return [];
}

// In-process timers keyed by emergencyRequestId for responsive scheduling
const activeTimers = new Map();
let schedulerInterval = null;

/**
 * Start the dispatch cycle for a newly created emergency (Stage 1 = initial radius).
 */
async function startDispatchCycle(emergencyRequestId, dispatchPayload, initialDrivers) {
  const { timeoutMs } = getConfig();
  const notifiedIds = (initialDrivers || []).map((d) => Number(d.driver_id));
  const nextExpansionDate = new Date(Date.now() + timeoutMs);

  try {
    await query(
      `UPDATE emergency_requests
       SET dispatch_stage = 1,
           dispatched_driver_ids = $1::jsonb,
           next_expansion_at = $2
       WHERE id = $3 AND status IN ('searching', 'pending')`,
      [JSON.stringify(notifiedIds), nextExpansionDate, emergencyRequestId]
    );
  } catch (e) {
    console.error('[Dispatch] Failed to record initial dispatch state:', e.message);
  }

  scheduleTimer(emergencyRequestId, timeoutMs);
}

function scheduleTimer(emergencyRequestId, delayMs) {
  if (activeTimers.has(emergencyRequestId)) {
    clearTimeout(activeTimers.get(emergencyRequestId));
  }

  const timer = setTimeout(async () => {
    activeTimers.delete(emergencyRequestId);
    await expandEmergencyById(emergencyRequestId);
  }, Math.max(50, delayMs));

  if (typeof timer.unref === 'function') {
    timer.unref();
  }
  activeTimers.set(emergencyRequestId, timer);
}

/**
 * Atomically run the next expansion step for a single emergency if overdue and still searching.
 */
async function expandEmergencyById(emergencyRequestId) {
  const { initialRadius, maxRadius, stepKm, timeoutMs } = getConfig();
  const conn = await getTransactionConnection();

  let driversToNotify = [];
  let dispatchPayload = null;
  let patientNotifyEvent = null;
  let nextStageDelayMs = null;

  try {
    // Lock row to guarantee neither concurrent timer nor DB poller double-expands the same stage
    const rows = await conn.query(
      `SELECT id, request_code, patient_id, status, pickup_latitude, pickup_longitude,
              pickup_address, accuracy_meters, timestamp_captured, is_offline_queued, offline_queued_at,
              dispatch_stage, search_radius_km, dispatched_driver_ids, next_expansion_at
       FROM emergency_requests
       WHERE id = $1 FOR UPDATE`,
      [emergencyRequestId]
    );

    if (rows.length === 0) {
      await conn.rollback();
      return;
    }

    const em = rows[0];

    // Stop immediately if emergency is no longer active/searching
    if (em.status !== 'searching' && em.status !== 'pending') {
      if (em.next_expansion_at !== null) {
        await conn.query('UPDATE emergency_requests SET next_expansion_at = NULL WHERE id = $1', [emergencyRequestId]);
        await conn.commit();
      } else {
        await conn.rollback();
      }
      return;
    }

    // Ensure it hasn't already been handled ahead of schedule
    if (!em.next_expansion_at) {
      await conn.rollback();
      return;
    }
    const nextAtMs = new Date(em.next_expansion_at).getTime();
    if (nextAtMs - Date.now() > 150) {
      await conn.rollback();
      // Ensure timer is scheduled for the remaining delay
      scheduleTimer(emergencyRequestId, nextAtMs - Date.now());
      return;
    }

    const currentStage = em.dispatch_stage || 1;
    const nextStage = currentStage + 1;
    const nextRadius = parseFloat((initialRadius + (nextStage - 1) * stepKm).toFixed(2));

    // If we already finished max radius wait window and no driver accepted
    if (nextRadius > maxRadius) {
      await conn.query(
        'UPDATE emergency_requests SET next_expansion_at = NULL, updated_at = NOW() WHERE id = $1',
        [emergencyRequestId]
      );
      await conn.commit();
      console.log(`[Dispatch] Emergency ${emergencyRequestId}: max radius (${maxRadius}km) timed out with no driver acceptance.`);

      notifyNoDriversFound(em.patient_id, {
        requestId: emergencyRequestId,
        requestCode: em.request_code,
        maxRadiusKm: maxRadius,
        message: 'No ambulance has accepted within maximum search radius yet. Please call 108 or 112 immediately.',
        timestamp: new Date().toISOString()
      });
      return;
    }

    // Parse already-notified driver IDs safely
    const alreadyNotified = parseDriverIdArray(em.dispatched_driver_ids);
    const alreadySet = new Set(alreadyNotified);

    const lat = parseFloat(em.pickup_latitude);
    const lon = parseFloat(em.pickup_longitude);

    // Find all eligible verified online drivers within the expanded radius
    const allEligible = await findNearbyOnlineDrivers(lat, lon, nextRadius);
    driversToNotify = allEligible.filter((d) => !alreadySet.has(Number(d.driver_id)));

    const updatedNotified = [...alreadyNotified, ...driversToNotify.map((d) => Number(d.driver_id))];
    const nextExpansionDate = new Date(Date.now() + timeoutMs);

    // Build patient summary for newly notified drivers
    const ptRows = await conn.query(
      `SELECT p.full_name, p.age, p.gender, p.blood_group,
              m.allergies, m.existing_conditions, m.special_instructions
       FROM patients p
       LEFT JOIN medical_records m ON p.id = m.patient_id
       WHERE p.id = $1`,
      [em.patient_id]
    );
    const patientInfo = ptRows.length > 0 ? ptRows[0] : {};

    dispatchPayload = {
      id: em.id,
      requestCode: em.request_code,
      patientId: em.patient_id,
      patientName: patientInfo.full_name || 'Emergency Patient',
      patientAge: patientInfo.age,
      patientGender: patientInfo.gender,
      bloodGroup: patientInfo.blood_group,
      allergies: patientInfo.allergies,
      existingConditions: patientInfo.existing_conditions,
      specialInstructions: patientInfo.special_instructions,
      pickupLatitude: lat,
      pickupLongitude: lon,
      pickupAddress: em.pickup_address || 'Current GPS Location',
      isOfflineQueued: !!em.is_offline_queued,
      offlineQueuedAt: em.offline_queued_at || null,
      searchRadiusKm: nextRadius,
      dispatchStage: nextStage,
      timestamp: new Date().toISOString()
    };

    // Persist expanded stage + driver IDs + next timeout
    await conn.query(
      `UPDATE emergency_requests
       SET dispatch_stage = $1,
           search_radius_km = $2,
           dispatched_driver_ids = $3::jsonb,
           next_expansion_at = $4,
           updated_at = NOW()
       WHERE id = $5 AND status IN ('searching', 'pending')`,
      [nextStage, nextRadius, JSON.stringify(updatedNotified), nextExpansionDate, emergencyRequestId]
    );

    await conn.query(
      `INSERT INTO request_status_history (emergency_request_id, old_status, new_status, changed_by_user_id, notes)
       VALUES ($1, $2, $3, NULL, $4)`,
      [
        emergencyRequestId,
        em.status,
        em.status,
        `Search radius expanded to ${nextRadius} km (stage ${nextStage}); alerted ${driversToNotify.length} new driver(s)`
      ]
    );

    await conn.commit();

    console.log(
      `[Dispatch] Emergency ${emergencyRequestId}: expanded to ${nextRadius}km (stage ${nextStage}), alerting ${driversToNotify.length} new driver(s)`
    );

    patientNotifyEvent = {
      requestId: emergencyRequestId,
      requestCode: em.request_code,
      searchRadiusKm: nextRadius,
      dispatchStage: nextStage,
      newlyAlertedCount: driversToNotify.length,
      timestamp: new Date().toISOString()
    };
    nextStageDelayMs = timeoutMs;
  } catch (err) {
    await conn.rollback();
    console.error(`[Dispatch] Expansion error for emergency ${emergencyRequestId}:`, err.message);
    return;
  } finally {
    conn.release();
  }

  // Emit socket events ONLY after DB transaction commits
  if (driversToNotify.length > 0 && dispatchPayload) {
    notifyNearbyDrivers(driversToNotify, dispatchPayload);
  }
  if (patientNotifyEvent && dispatchPayload) {
    notifyRadiusExpanded(dispatchPayload.patientId, patientNotifyEvent);
  }
  if (nextStageDelayMs != null) {
    scheduleTimer(emergencyRequestId, nextStageDelayMs);
  }
}

/**
 * Stop expansion for an emergency (called on accept/cancel/complete).
 */
function stopDispatchCycle(emergencyRequestId) {
  if (activeTimers.has(emergencyRequestId)) {
    clearTimeout(activeTimers.get(emergencyRequestId));
    activeTimers.delete(emergencyRequestId);
    console.log(`[Dispatch] Stopped expansion timer for emergency ${emergencyRequestId}`);
  }
}

/**
 * RESTART RECOVERY
 * On server startup, re-schedules any 'searching' emergencies persisted in DB.
 */
async function recoverPendingDispatches() {
  try {
    const rows = await query(
      `SELECT id, next_expansion_at
       FROM emergency_requests
       WHERE status IN ('searching', 'pending')
         AND next_expansion_at IS NOT NULL
       ORDER BY id ASC`
    );

    if (rows.length === 0) {
      console.log('[Dispatch] No pending emergency dispatches to recover.');
      return;
    }

    console.log(`[Dispatch] Recovering ${rows.length} pending dispatch(es) after restart...`);

    for (const em of rows) {
      const remainingMs = new Date(em.next_expansion_at).getTime() - Date.now();
      if (remainingMs <= 150) {
        console.log(`[Dispatch] Emergency ${em.id}: expansion overdue by ${Math.max(0, -remainingMs)}ms, expanding immediately.`);
        await expandEmergencyById(em.id);
      } else {
        console.log(`[Dispatch] Emergency ${em.id}: scheduling recovery check in ${Math.round(remainingMs / 1000)}s`);
        scheduleTimer(em.id, remainingMs);
      }
    }
  } catch (err) {
    console.error('[Dispatch] Error recovering pending dispatches:', err.message);
  }
}

/**
 * Periodic DB-backed sweep that acts as a safety net for overdue expansions.
 */
async function sweepDueExpansions() {
  try {
    const dueRows = await query(
      `SELECT id FROM emergency_requests
       WHERE status IN ('searching', 'pending')
         AND next_expansion_at IS NOT NULL
         AND next_expansion_at <= NOW()
       ORDER BY next_expansion_at ASC`
    );
    for (const row of dueRows) {
      await expandEmergencyById(row.id);
    }
  } catch (err) {
    console.error('[Dispatch] Scheduler sweep error:', err.message);
  }
}

function startDispatchScheduler(pollIntervalMs = 3000) {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
  }
  schedulerInterval = setInterval(sweepDueExpansions, pollIntervalMs);
  if (typeof schedulerInterval.unref === 'function') {
    schedulerInterval.unref();
  }
  console.log(`[Dispatch] DB-backed dispatch scheduler started (poll every ${pollIntervalMs}ms).`);
}

function stopDispatchScheduler() {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
  }
  for (const timer of activeTimers.values()) {
    clearTimeout(timer);
  }
  activeTimers.clear();
}

module.exports = {
  startDispatchCycle,
  stopDispatchCycle,
  recoverPendingDispatches,
  startDispatchScheduler,
  stopDispatchScheduler,
  expandEmergencyById
};
