/**
 * PATTRACK — SINGLE-RTO NOTIFICATION & ROAD-CLEARANCE OUTBOX SERVICE
 * ─────────────────────────────────────────────────────────────────────
 * Guarantees:
 * - Immediate real-time SOS dispatch alert to resolved jurisdiction `rto_${rtoOfficeId}`
 *   when SOS is created (`emergency_sos_alert`).
 * - Idempotent `road_clearance_requests` + route persistence when driver confirms hospital (`emergency_route_dispatch`).
 * - Durable `rto_notifications` outbox with exponential retry if no officer socket is connected.
 * - Strict single-office room isolation (`rto_${rtoOfficeId}`) — zero cross-RTO leakage.
 */

const { query } = require('../config/db');
const { computeRoute } = require('./mappingProvider');

let retryTimer = null;

async function emitNotificationToAssignedRtoRoom(notifRow) {
  const { getIO } = require('./socketService');
  const io = getIO();
  const payload = typeof notifRow.payload === 'string' ? JSON.parse(notifRow.payload) : notifRow.payload;
  const targetRoom = `rto_${notifRow.rto_office_id}`;

  if (!io) {
    return { delivered: false, reason: 'socket_io_not_initialized' };
  }

  try {
    const connectedSockets = await io.in(targetRoom).fetchSockets();
    if (!connectedSockets || connectedSockets.length === 0) {
      return { delivered: false, reason: 'no_authorized_rto_clients_online' };
    }

    const eventName =
      notifRow.event_type === 'emergency_status_update' ? 'rto:emergency_status' : 'rto:emergency_alert';

    io.to(targetRoom).emit(eventName, {
      notificationId: notifRow.id,
      idempotencyKey: notifRow.idempotency_key,
      eventType: notifRow.event_type,
      ...payload
    });

    return { delivered: true, recipientsCount: connectedSockets.length };
  } catch (err) {
    return { delivered: false, reason: err.message };
  }
}

async function dispatchRtoNotificationById(notificationId) {
  const rows = await query('SELECT * FROM rto_notifications WHERE id = $1 LIMIT 1', [notificationId]);
  if (rows.length === 0) return { delivered: false, reason: 'not_found' };

  const notif = rows[0];
  if (notif.delivery_status === 'delivered' || notif.delivery_status === 'acknowledged') {
    return {
      delivered: true,
      alreadyDelivered: true,
      alreadyAcknowledged: notif.delivery_status === 'acknowledged'
    };
  }

  const outcome = await emitNotificationToAssignedRtoRoom(notif);
  if (outcome.delivered) {
    await query(
      `UPDATE rto_notifications
       SET delivery_status = 'delivered',
           delivered_at = COALESCE(delivered_at, NOW()),
           last_error = NULL,
           next_retry_at = NULL,
           updated_at = NOW()
       WHERE id = $1 AND delivery_status != 'acknowledged'`,
      [notif.id]
    );
    return outcome;
  }

  const nextRetryCount = (notif.retry_count || 0) + 1;
  const backoffSec = Math.min(60, Math.pow(2, Math.min(nextRetryCount, 5)) * 2);
  await query(
    `UPDATE rto_notifications
     SET delivery_status = 'pending',
         retry_count = $1,
         last_error = $2,
         next_retry_at = NOW() + ($3 * INTERVAL '1 second'),
         updated_at = NOW()
     WHERE id = $4 AND delivery_status = 'pending'`,
    [nextRetryCount, outcome.reason || 'delivery_deferred', backoffSec, notif.id]
  );
  return outcome;
}

async function flushPendingRtoNotificationsForOffice(rtoOfficeId) {
  if (!rtoOfficeId) return;
  try {
    const pending = await query(
      `SELECT id FROM rto_notifications
       WHERE rto_office_id = $1 AND delivery_status = 'pending'
       ORDER BY id ASC`,
      [rtoOfficeId]
    );
    for (const row of pending) {
      await dispatchRtoNotificationById(row.id);
    }
  } catch (err) {
    console.warn(`[RTO Outbox] Flush error for RTO ${rtoOfficeId}:`, err.message);
  }
}

async function sweepPendingRtoNotifications() {
  try {
    const due = await query(
      `SELECT id FROM rto_notifications
       WHERE delivery_status = 'pending'
         AND (next_retry_at IS NULL OR next_retry_at <= NOW())
       ORDER BY id ASC
       LIMIT 50`
    );
    for (const row of due) {
      await dispatchRtoNotificationById(row.id);
    }
  } catch (err) {
    console.warn('[RTO Outbox] Sweep error:', err.message);
  }
}

function startRtoRetryScheduler(intervalMs = 5000) {
  stopRtoRetryScheduler();
  retryTimer = setInterval(sweepPendingRtoNotifications, intervalMs);
  if (typeof retryTimer.unref === 'function') {
    retryTimer.unref();
  }
}

function stopRtoRetryScheduler() {
  if (retryTimer) {
    clearInterval(retryTimer);
    retryTimer = null;
  }
}

/**
 * Queue immediate SOS jurisdiction alert right at SOS creation (`createSOS`).
 */
async function persistSosRtoAlert({
  conn,
  emergencyRow,
  patientInfo,
  jurisdiction,
  actorUserId
}) {
  if (!jurisdiction?.resolved || !jurisdiction.rtoOfficeId) {
    return null;
  }

  const notifIdemKey = `rto-sos-${emergencyRow.id}-${jurisdiction.rtoOfficeId}`;
  const payload = {
    emergencyRequestId: emergencyRow.id,
    requestCode: emergencyRow.request_code,
    emergencyStatus: emergencyRow.status || 'searching',
    jurisdictionStatus: 'resolved',
    jurisdictionMatchedLocality: jurisdiction.matchedLocality || null,
    jurisdictionMethod: jurisdiction.method || null,
    rtoOffice: {
      id: jurisdiction.rtoOfficeId,
      rtoCode: jurisdiction.rtoCode,
      officeName: jurisdiction.rtoOfficeName
    },
    patient: {
      id: emergencyRow.patient_id,
      fullName: patientInfo?.full_name || 'Emergency Patient',
      bloodGroup: patientInfo?.blood_group || null,
      phoneNumber: patientInfo?.phone_number || null
    },
    pickup: {
      latitude: parseFloat(emergencyRow.pickup_latitude),
      longitude: parseFloat(emergencyRow.pickup_longitude),
      address: emergencyRow.pickup_address || 'Current Real-Time GPS Location'
    },
    dispatchedAt: new Date().toISOString()
  };

  await conn.query(
    `INSERT INTO rto_notifications
       (road_clearance_request_id, emergency_request_id, rto_office_id, idempotency_key, event_type, payload, delivery_status)
     VALUES (NULL, $1, $2, $3, 'emergency_sos_alert', $4::jsonb, 'pending')
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [emergencyRow.id, jurisdiction.rtoOfficeId, notifIdemKey, JSON.stringify(payload)]
  );

  const notifRows = await conn.query(
    'SELECT id FROM rto_notifications WHERE idempotency_key = $1 LIMIT 1',
    [notifIdemKey]
  );

  await conn.query(
    `INSERT INTO rto_access_logs (rto_office_id, user_id, action, target_type, target_id, authorized, details)
     VALUES ($1, $2, 'rto_sos_assigned', 'emergency_request', $3, TRUE, $4)`,
    [
      jurisdiction.rtoOfficeId,
      actorUserId || null,
      emergencyRow.id,
      `SOS ${emergencyRow.request_code} assigned to ${jurisdiction.rtoCode} (${jurisdiction.rtoOfficeName}) via ${jurisdiction.method}`
    ]
  );

  return {
    notificationId: notifRows[0]?.id || null,
    rtoOfficeId: jurisdiction.rtoOfficeId,
    rtoCode: jurisdiction.rtoCode,
    rtoOfficeName: jurisdiction.rtoOfficeName,
    payload
  };
}

/**
 * Persist route + road_clearance_requests + rto_notifications atomically on hospital selection.
 * Keeps the already-resolved pickup RTO jurisdiction if present; otherwise falls back to assigned driver's RTO.
 */
async function persistHospitalRouteAndRtoClearance({
  conn,
  emergencyRow,
  hospitalRow,
  actorUserId,
  precomputedRoute = null
}) {
  const driverId = emergencyRow.assigned_driver_id;
  if (!driverId) {
    throw new Error('Emergency request does not have an assigned driver.');
  }

  const driverRows = await conn.query(
    `SELECT d.id, d.full_name, d.phone_number, d.driving_license_no,
            COALESCE(dra.rto_office_id, d.rto_office_id) AS driver_rto_office_id,
            a.registration_number AS ambulance_registration, a.ambulance_type,
            COALESCE(dl.latitude, d.current_latitude) AS ambulance_latitude,
            COALESCE(dl.longitude, d.current_longitude) AS ambulance_longitude,
            dl.updated_at AS ambulance_location_updated_at
     FROM drivers d
     LEFT JOIN driver_rto_assignments dra ON d.id = dra.driver_id AND dra.is_active = TRUE
     LEFT JOIN ambulances a ON d.id = a.driver_id
     LEFT JOIN driver_locations dl ON d.id = dl.driver_id
     WHERE d.id = $1
     LIMIT 1`,
    [driverId]
  );

  if (driverRows.length === 0) {
    throw new Error('Assigned driver record not found.');
  }
  const drv = driverRows[0];

  // Respect verified pickup jurisdiction if already resolved; otherwise assign driver's verified RTO
  const targetRtoOfficeId = emergencyRow.assigned_rto_office_id || drv.driver_rto_office_id;
  if (!targetRtoOfficeId) {
    throw new Error('Neither emergency jurisdiction nor assigned driver is linked to an active RTO office.');
  }

  const rtoRows = await conn.query(
    'SELECT id, rto_code, office_name, city, state_code FROM rto_offices WHERE id = $1 LIMIT 1',
    [targetRtoOfficeId]
  );
  if (rtoRows.length === 0) {
    throw new Error('Target RTO office not found.');
  }
  const targetOffice = rtoRows[0];

  const ptRows = await conn.query(
    `SELECT p.id, p.full_name, p.blood_group, u.phone AS phone_number
     FROM patients p
     JOIN users u ON p.user_id = u.id
     WHERE p.id = $1
     LIMIT 1`,
    [emergencyRow.patient_id]
  );
  const patient = ptRows[0] || {};

  const route =
    precomputedRoute ||
    (await computeRoute(
      emergencyRow.pickup_latitude,
      emergencyRow.pickup_longitude,
      hospitalRow.latitude,
      hospitalRow.longitude
    ));

  const geometryStr = JSON.stringify({
    coordinates: route.coordinates || [],
    encodedPolyline: route.encodedPolyline || null
  });

  await conn.query(
    `INSERT INTO emergency_routes
       (emergency_request_id, hospital_id, origin_latitude, origin_longitude,
        destination_latitude, destination_longitude, route_provider, route_geometry,
        route_summary, distance_km, duration_seconds, is_road_route, is_traffic_aware)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13)
     ON CONFLICT (emergency_request_id) DO UPDATE SET
       hospital_id = EXCLUDED.hospital_id,
       origin_latitude = EXCLUDED.origin_latitude,
       origin_longitude = EXCLUDED.origin_longitude,
       destination_latitude = EXCLUDED.destination_latitude,
       destination_longitude = EXCLUDED.destination_longitude,
       route_provider = EXCLUDED.route_provider,
       route_geometry = EXCLUDED.route_geometry,
       route_summary = EXCLUDED.route_summary,
       distance_km = EXCLUDED.distance_km,
       duration_seconds = EXCLUDED.duration_seconds,
       is_road_route = EXCLUDED.is_road_route,
       is_traffic_aware = EXCLUDED.is_traffic_aware,
       updated_at = NOW()`,
    [
      emergencyRow.id,
      hospitalRow.id,
      emergencyRow.pickup_latitude,
      emergencyRow.pickup_longitude,
      hospitalRow.latitude,
      hospitalRow.longitude,
      route.routeProvider,
      geometryStr,
      route.routeSummary,
      route.distanceKm,
      route.durationSeconds,
      Boolean(route.isRoadRoute),
      Boolean(route.isTrafficAware)
    ]
  );

  await conn.query(
    `UPDATE emergency_requests
     SET status = 'hospital_selected',
         selected_hospital_id = $1,
         assigned_rto_office_id = COALESCE(assigned_rto_office_id, $2),
         assigned_state_code = COALESCE(assigned_state_code, $4),
         assigned_rto_code = COALESCE(assigned_rto_code, $5),
         assigned_rto_name = COALESCE(assigned_rto_name, $6),
         jurisdiction_status = 'resolved',
         jurisdiction_resolution_method = COALESCE(jurisdiction_resolution_method, 'driver_office_fallback'),
         hospital_selected_at = COALESCE(hospital_selected_at, NOW()),
         next_expansion_at = NULL,
         updated_at = NOW()
     WHERE id = $3`,
    [
      hospitalRow.id,
      targetOffice.id,
      emergencyRow.id,
      targetOffice.state_code || null,
      targetOffice.rto_code || null,
      targetOffice.office_name ? String(targetOffice.office_name).slice(0, 180) : null
    ]
  );

  const clearanceIdemKey = `rto-clr-${emergencyRow.id}-${targetOffice.id}`;
  await conn.query(
    `INSERT INTO road_clearance_requests
       (emergency_request_id, rto_office_id, driver_id, hospital_id, idempotency_key,
        pickup_latitude, pickup_longitude, hospital_latitude, hospital_longitude,
        ambulance_latitude, ambulance_longitude, route_distance_km, route_eta_seconds,
        emergency_status, clearance_status)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'hospital_selected', 'received')
     ON CONFLICT (emergency_request_id, rto_office_id) DO UPDATE SET
       hospital_id = EXCLUDED.hospital_id,
       hospital_latitude = EXCLUDED.hospital_latitude,
       hospital_longitude = EXCLUDED.hospital_longitude,
       ambulance_latitude = EXCLUDED.ambulance_latitude,
       ambulance_longitude = EXCLUDED.ambulance_longitude,
       route_distance_km = EXCLUDED.route_distance_km,
       route_eta_seconds = EXCLUDED.route_eta_seconds,
       emergency_status = 'hospital_selected',
       updated_at = NOW()`,
    [
      emergencyRow.id,
      targetOffice.id,
      driverId,
      hospitalRow.id,
      clearanceIdemKey,
      emergencyRow.pickup_latitude,
      emergencyRow.pickup_longitude,
      hospitalRow.latitude,
      hospitalRow.longitude,
      drv.ambulance_latitude || null,
      drv.ambulance_longitude || null,
      route.distanceKm,
      route.durationSeconds
    ]
  );

  const clrRows = await conn.query(
    'SELECT id, clearance_status, created_at FROM road_clearance_requests WHERE idempotency_key = $1 LIMIT 1',
    [clearanceIdemKey]
  );
  const clearance = clrRows[0];

  const payload = {
    emergencyRequestId: emergencyRow.id,
    requestCode: emergencyRow.request_code,
    emergencyStatus: 'hospital_selected',
    roadClearanceRequestId: clearance.id,
    clearanceStatus: clearance.clearance_status,
    rtoOffice: {
      id: targetOffice.id,
      rtoCode: targetOffice.rto_code,
      officeName: targetOffice.office_name,
      city: targetOffice.city
    },
    driver: {
      id: drv.id,
      fullName: drv.full_name,
      phoneNumber: drv.phone_number,
      drivingLicenseNo: drv.driving_license_no,
      ambulanceRegistration: drv.ambulance_registration,
      ambulanceType: drv.ambulance_type
    },
    patient: {
      id: emergencyRow.patient_id,
      fullName: patient.full_name || 'Emergency Patient',
      bloodGroup: patient.blood_group || null,
      phoneNumber: patient.phone_number || null
    },
    pickup: {
      latitude: parseFloat(emergencyRow.pickup_latitude),
      longitude: parseFloat(emergencyRow.pickup_longitude),
      address: emergencyRow.pickup_address
    },
    hospital: {
      id: hospitalRow.id,
      name: hospitalRow.name,
      address: hospitalRow.address,
      latitude: parseFloat(hospitalRow.latitude),
      longitude: parseFloat(hospitalRow.longitude),
      contactNumber: hospitalRow.contact_number,
      emergencyHelpline: hospitalRow.emergency_helpline,
      isVerified: hospitalRow.is_verified === 1 || hospitalRow.is_verified === true
    },
    ambulanceLocation:
      drv.ambulance_latitude != null && drv.ambulance_longitude != null
        ? {
            latitude: parseFloat(drv.ambulance_latitude),
            longitude: parseFloat(drv.ambulance_longitude),
            updatedAt: drv.ambulance_location_updated_at
          }
        : null,
    route: {
      provider: route.routeProvider,
      distanceKm: route.distanceKm,
      durationSeconds: route.durationSeconds,
      etaMinutes: route.etaMinutes,
      isRoadRoute: route.isRoadRoute,
      isTrafficAware: route.isTrafficAware,
      routeSummary: route.routeSummary,
      coordinates: route.coordinates,
      encodedPolyline: route.encodedPolyline,
      missingCredentials: route.missingCredentials
    },
    dispatchedAt: new Date().toISOString()
  };

  const notifIdemKey = `rto-notif-${emergencyRow.id}-${targetOffice.id}-${hospitalRow.id}`;
  await conn.query(
    `INSERT INTO rto_notifications
       (road_clearance_request_id, emergency_request_id, rto_office_id, idempotency_key, event_type, payload, delivery_status)
     VALUES ($1, $2, $3, $4, 'emergency_route_dispatch', $5::jsonb, 'pending')
     ON CONFLICT (idempotency_key) DO NOTHING`,
    [clearance.id, emergencyRow.id, targetOffice.id, notifIdemKey, JSON.stringify(payload)]
  );

  const notifRows = await conn.query(
    'SELECT id FROM rto_notifications WHERE idempotency_key = $1 LIMIT 1',
    [notifIdemKey]
  );

  await conn.query(
    `INSERT INTO rto_access_logs (rto_office_id, user_id, action, target_type, target_id, authorized, details)
     VALUES ($1, $2, 'rto_emergency_dispatched', 'emergency_request', $3, TRUE, $4)`,
    [
      targetOffice.id,
      actorUserId || null,
      emergencyRow.id,
      `Dispatched ${emergencyRow.request_code} to ${targetOffice.rto_code} (${targetOffice.office_name}) -> ${hospitalRow.name}`
    ]
  );

  return {
    notificationId: notifRows[0]?.id || null,
    clearanceId: clearance.id,
    rtoOfficeId: targetOffice.id,
    rtoCode: targetOffice.rto_code,
    rtoOfficeName: targetOffice.office_name,
    route,
    payload
  };
}

module.exports = {
  dispatchRtoNotificationById,
  flushPendingRtoNotificationsForOffice,
  sweepPendingRtoNotifications,
  startRtoRetryScheduler,
  stopRtoRetryScheduler,
  persistSosRtoAlert,
  persistHospitalRouteAndRtoClearance
};
