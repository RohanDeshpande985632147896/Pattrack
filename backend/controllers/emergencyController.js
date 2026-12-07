const crypto = require('crypto');
const { query, getTransactionConnection } = require('../config/db');
const { findNearbyOnlineDrivers } = require('../services/locationService');
const { notifyNearbyDrivers, notifyEmergencyAccepted, notifyEmergencyStatusChange } = require('../services/socketService');
const { startDispatchCycle, stopDispatchCycle } = require('../services/dispatchService');
const { computeRoute } = require('../services/mappingProvider');
const { resolveEmergencyJurisdiction } = require('../services/jurisdictionService');
const {
  persistSosRtoAlert,
  persistHospitalRouteAndRtoClearance,
  dispatchRtoNotificationById
} = require('../services/rtoNotificationService');
const { notifyUser } = require('../services/pushNotificationService');

async function loadAcceptanceDetails(conn, driverId, patientId) {
  const driverDetails = await conn.query(
    `SELECT d.id, d.user_id, d.full_name, d.phone_number, d.profile_photo,
            a.registration_number, a.ambulance_type, a.equipment_details,
            dl.latitude AS current_latitude, dl.longitude AS current_longitude
     FROM drivers d
     LEFT JOIN ambulances a ON d.id = a.driver_id
     LEFT JOIN driver_locations dl ON d.id = dl.driver_id
     WHERE d.id = $1`,
    [driverId]
  );

  const patientDetails = await conn.query(
    `SELECT p.full_name, p.age, p.gender, p.blood_group, u.phone AS patient_phone,
            m.allergies, m.existing_conditions, m.special_instructions
     FROM patients p
     JOIN users u ON p.user_id = u.id
     LEFT JOIN medical_records m ON p.id = m.patient_id
     WHERE p.id = $1
     LIMIT 1`,
    [patientId]
  );

  return {
    assignedDriverInfo: driverDetails[0] || null,
    pt: patientDetails[0] || {}
  };
}

function buildAcceptedEmergencyPayload(request, pt) {
  return {
    id: request.id,
    requestCode: request.request_code,
    status: request.status || 'accepted',
    patientId: request.patient_id,
    patientName: pt.full_name || null,
    patient_name: pt.full_name || null,
    patientPhone: pt.patient_phone || null,
    patient_phone: pt.patient_phone || null,
    patientAge: pt.age || null,
    patient_age: pt.age || null,
    bloodGroup: pt.blood_group || null,
    blood_group: pt.blood_group || null,
    allergies: pt.allergies || null,
    existing_conditions: pt.existing_conditions || null,
    special_instructions: pt.special_instructions || null,
    pickupLatitude: request.pickup_latitude,
    pickupLongitude: request.pickup_longitude,
    pickupAddress: request.pickup_address
  };
}

function generateRequestCode() {
  return 'SOS-' + crypto.randomBytes(3).toString('hex').toUpperCase();
}

/**
 * 1-TAP SOS CREATION
 * Core requirement: The patient enters ZERO information during emergency.
 * Automatic GPS coordinates are accepted, with saved address fallback if GPS unavailable.
 *
 * Feature A (Offline SOS): Accepts idempotency_key to prevent duplicate creation
 * and enforces stale/expiry policy for delayed offline-queued requests.
 */
async function createSOS(req, res) {
  const conn = await getTransactionConnection();
  try {
    const patientId = req.user.patientId;
    if (!patientId) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Valid patient profile required for SOS.' });
    }

    let {
      latitude,
      longitude,
      accuracy_meters,
      pickup_address,
      timestamp_captured,
      idempotency_key,
      is_offline_queued,
      offline_queued_at,
      confirm_stale
    } = req.body;

    // --- 1. Idempotency check (Feature A: prevents duplicate SOS on retry) ---
    if (idempotency_key) {
      const idem = await conn.query(
        'SELECT * FROM emergency_requests WHERE idempotency_key = $1 LIMIT 1',
        [idempotency_key]
      );
      if (idem.length > 0) {
        await conn.rollback();
        return res.status(200).json({
          success: true,
          message: 'SOS already registered (idempotent)',
          isDuplicate: true,
          emergencyRequest: {
            id: idem[0].id,
            requestCode: idem[0].request_code,
            status: idem[0].status,
            pickupLatitude: idem[0].pickup_latitude,
            pickupLongitude: idem[0].pickup_longitude,
            searchRadiusKm: idem[0].search_radius_km,
            isOfflineQueued: !!idem[0].is_offline_queued,
            offlineQueuedAt: idem[0].offline_queued_at
          }
        });
      }
    }

    // --- 2. Check if patient already has an active emergency ---
    const existing = await conn.query(
      `SELECT * FROM emergency_requests
       WHERE patient_id = $1 AND status IN ('pending', 'searching', 'accepted', 'arrived', 'picked_up', 'hospital_selected')
       ORDER BY id DESC LIMIT 1`,
      [patientId]
    );

    if (existing.length > 0) {
      await conn.rollback();
      return res.status(200).json({
        success: true,
        message: 'Active emergency already in progress',
        isExisting: true,
        emergencyRequest: {
          ...existing[0],
          requestCode: existing[0].request_code,
          pickupLatitude: existing[0].pickup_latitude,
          pickupLongitude: existing[0].pickup_longitude,
          searchRadiusKm: existing[0].search_radius_km
        }
      });
    }

    // --- 3. Stale offline SOS safety policy ---
    const isOffline = !!is_offline_queued;
    const freshMaxAgeMin = parseFloat(process.env.OFFLINE_SOS_FRESH_MAX_AGE_MIN || '5');
    const expireMaxAgeMin = parseFloat(process.env.OFFLINE_SOS_EXPIRE_MAX_AGE_MIN || '30');

    let offlineQueuedDate = null;
    if (isOffline) {
      const refTimeStr = offline_queued_at || timestamp_captured;
      if (refTimeStr) {
        offlineQueuedDate = new Date(refTimeStr);
        if (!isNaN(offlineQueuedDate.getTime())) {
          const ageMinutes = (Date.now() - offlineQueuedDate.getTime()) / 60000;
          if (ageMinutes > expireMaxAgeMin && !confirm_stale) {
            await conn.rollback();
            return res.status(409).json({
              success: false,
              code: 'OFFLINE_SOS_EXPIRED',
              ageMinutes: Math.round(ageMinutes),
              message: `Offline SOS from ${Math.round(ageMinutes)} minutes ago has expired for safety. Press SOS again to capture your current location.`
            });
          }
          if (ageMinutes > freshMaxAgeMin && !confirm_stale) {
            await conn.rollback();
            return res.status(409).json({
              success: false,
              code: 'STALE_OFFLINE_SOS',
              ageMinutes: Math.round(ageMinutes),
              message: `Offline SOS location is ${Math.round(ageMinutes)} minutes old. Explicit confirmation is required before dispatching.`
            });
          }
        } else {
          offlineQueuedDate = new Date();
        }
      } else {
        offlineQueuedDate = new Date();
      }
    }

    // --- 4. Fallback to permanent address coordinates if GPS not provided or invalid ---
    let usedSavedAddressFallback = false;
    let savedFallbackPincode = null;
    if (latitude == null || longitude == null || isNaN(latitude) || isNaN(longitude)) {
      const addressRows = await conn.query(
        'SELECT house_flat, street, area, city, pincode, latitude, longitude FROM patient_addresses WHERE patient_id = $1 AND is_permanent = TRUE LIMIT 1',
        [patientId]
      );
      if (addressRows.length > 0 && addressRows[0].latitude && addressRows[0].longitude) {
        latitude = parseFloat(addressRows[0].latitude);
        longitude = parseFloat(addressRows[0].longitude);
        pickup_address = `${addressRows[0].house_flat}, ${addressRows[0].street}, ${addressRows[0].city} ${addressRows[0].pincode || ''} (Saved Address Fallback)`.trim();
        accuracy_meters = 50.0;
        usedSavedAddressFallback = true;
        savedFallbackPincode = addressRows[0].pincode || null;
      } else {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          message: 'Unable to capture current GPS coordinates and no saved fallback address available. Please call 108 directly.'
        });
      }
    }

    const requestCode = generateRequestCode();
    const searchRadiusKm = parseFloat(process.env.INITIAL_DISPATCH_RADIUS_KM || '5.0');
    const timeoutMs = Math.max(200, Math.round(parseFloat(process.env.RADIUS_EXPANSION_TIMEOUT_SEC || '30') * 1000));
    const nextExpansionDate = new Date(Date.now() + timeoutMs);

    // Preserve location timestamp & clearly mark offline queued requests
    const capturedDate = timestamp_captured ? new Date(timestamp_captured) : new Date();
    let finalPickupAddress = pickup_address || 'Current Real-Time GPS Location';
    if (isOffline && offlineQueuedDate) {
      const queuedMinutes = Math.max(0, Math.round((Date.now() - offlineQueuedDate.getTime()) / 60000));
      finalPickupAddress = `${finalPickupAddress} [OFFLINE SOS — captured ${queuedMinutes} min ago]`.slice(0, 255);
    }

    // --- 5a. Resolve authoritative RTO jurisdiction from pickup GPS / address ---
    const jurisdiction = await resolveEmergencyJurisdiction({
      conn,
      latitude,
      longitude,
      pickupAddress: finalPickupAddress,
      fallbackPincode: usedSavedAddressFallback ? savedFallbackPincode : null
    });

    // --- 5b. Insert Emergency Request ---
    const resolvedStateCode = jurisdiction.rtoCode ? String(jurisdiction.rtoCode).split('-')[0].toUpperCase() : null;
    const insertResult = await conn.query(
      `INSERT INTO emergency_requests
       (request_code, patient_id, assigned_rto_office_id, assigned_state_code, assigned_rto_code, assigned_rto_name,
        jurisdiction_status, jurisdiction_resolution_method, jurisdiction_matched_locality, jurisdiction_confidence, jurisdiction_notes,
        status, pickup_latitude, pickup_longitude, pickup_address,
        accuracy_meters, timestamp_captured, search_radius_km, idempotency_key,
        is_offline_queued, offline_queued_at, dispatch_stage, next_expansion_at)
       VALUES ($1, $2, $3, $19, $20, $21, $4, $5, $6, $7, $8, 'searching', $9, $10, $11, $12, $13, $14, $15, $16, $17, 1, $18)
       RETURNING id`,
      [
        requestCode,
        patientId,
        jurisdiction.rtoOfficeId || null,
        jurisdiction.jurisdictionStatus || 'unassigned_needs_review',
        jurisdiction.method || null,
        jurisdiction.matchedLocality ? String(jurisdiction.matchedLocality).slice(0, 120) : null,
        jurisdiction.confidence || null,
        jurisdiction.notes ? String(jurisdiction.notes).slice(0, 255) : null,
        latitude,
        longitude,
        finalPickupAddress,
        accuracy_meters || 10.0,
        isNaN(capturedDate.getTime()) ? new Date() : capturedDate,
        searchRadiusKm,
        idempotency_key || null,
        Boolean(isOffline),
        offlineQueuedDate,
        nextExpansionDate,
        resolvedStateCode,
        jurisdiction.rtoCode || null,
        jurisdiction.rtoOfficeName ? String(jurisdiction.rtoOfficeName).slice(0, 180) : null
      ]
    );

    const emergencyRequestId = insertResult[0]?.id;

    // --- 6. Insert into Request Status History ---
    await conn.query(
      `INSERT INTO request_status_history (emergency_request_id, old_status, new_status, changed_by_user_id, notes)
       VALUES ($1, NULL, 'searching', $2, $3)`,
      [
        emergencyRequestId,
        req.user.id,
        isOffline ? 'SOS synchronized from offline queue' : 'SOS triggered via 1-tap emergency button'
      ]
    );

    // --- 7. Retrieve patient medical summary & queue jurisdiction RTO alert ---
    const ptRows = await conn.query(
      `SELECT p.full_name, p.age, p.gender, p.blood_group, u.phone AS phone_number,
              m.allergies, m.existing_conditions, m.special_instructions
       FROM patients p
       JOIN users u ON p.user_id = u.id
       LEFT JOIN medical_records m ON p.id = m.patient_id
       WHERE p.id = $1`,
      [patientId]
    );
    const patientInfo = ptRows.length > 0 ? ptRows[0] : {};

    const sosRtoAlert = jurisdiction.resolved
      ? await persistSosRtoAlert({
          conn,
          emergencyRow: {
            id: emergencyRequestId,
            request_code: requestCode,
            patient_id: patientId,
            status: 'searching',
            pickup_latitude: latitude,
            pickup_longitude: longitude,
            pickup_address: finalPickupAddress
          },
          patientInfo,
          jurisdiction,
          actorUserId: req.user.id
        })
      : null;

    await conn.commit();

    // Dispatch real-time SOS alert strictly to the assigned RTO office room
    let rtoAlertOutcome = null;
    if (sosRtoAlert?.notificationId) {
      rtoAlertOutcome = await dispatchRtoNotificationById(sosRtoAlert.notificationId);
    }

    // --- 8. Find nearby verified & online ambulance drivers within initial radius ---
    const nearbyDrivers = await findNearbyOnlineDrivers(latitude, longitude, searchRadiusKm);

    const dispatchPayload = {
      id: emergencyRequestId,
      requestCode,
      patientId,
      patientName: patientInfo.full_name || 'Emergency Patient',
      patientAge: patientInfo.age,
      patientGender: patientInfo.gender,
      bloodGroup: patientInfo.blood_group,
      allergies: patientInfo.allergies,
      existingConditions: patientInfo.existing_conditions,
      specialInstructions: patientInfo.special_instructions,
      pickupLatitude: latitude,
      pickupLongitude: longitude,
      pickupAddress: finalPickupAddress,
      assignedRtoOfficeId: jurisdiction.rtoOfficeId || null,
      assignedRtoCode: jurisdiction.rtoCode || null,
      jurisdictionStatus: jurisdiction.jurisdictionStatus,
      isOfflineQueued: isOffline,
      offlineQueuedAt: offlineQueuedDate ? offlineQueuedDate.toISOString() : null,
      timestampCaptured: isNaN(capturedDate.getTime()) ? new Date().toISOString() : capturedDate.toISOString(),
      searchRadiusKm,
      timestamp: new Date().toISOString()
    };

    if (nearbyDrivers.length > 0) {
      notifyNearbyDrivers(nearbyDrivers, dispatchPayload);
    }

    // --- 9. Start automatic radius expansion cycle (Feature B) ---
    await startDispatchCycle(emergencyRequestId, dispatchPayload, nearbyDrivers);

    return res.status(201).json({
      success: true,
      message: isOffline
        ? 'Offline-queued SOS successfully synchronized and dispatched.'
        : 'SOS emergency request dispatched successfully.',
      emergencyRequest: {
        id: emergencyRequestId,
        requestCode,
        status: 'searching',
        pickupLatitude: latitude,
        pickupLongitude: longitude,
        pickupAddress: finalPickupAddress,
        searchRadiusKm,
        assignedRtoOfficeId: jurisdiction.rtoOfficeId || null,
        assignedRto: jurisdiction.resolved
          ? {
              id: jurisdiction.rtoOfficeId,
              rtoCode: jurisdiction.rtoCode,
              officeName: jurisdiction.rtoOfficeName,
              matchedLocality: jurisdiction.matchedLocality,
              resolutionMethod: jurisdiction.method
            }
          : null,
        jurisdictionStatus: jurisdiction.jurisdictionStatus,
        rtoAlertDispatched: Boolean(rtoAlertOutcome?.delivered),
        isOfflineQueued: isOffline,
        offlineQueuedAt: offlineQueuedDate ? offlineQueuedDate.toISOString() : null,
        timestampCaptured: dispatchPayload.timestampCaptured,
        eligibleDriversCount: nearbyDrivers.length
      }
    });
  } catch (err) {
    await conn.rollback();
    console.error('SOS Creation Error:', err);
    return res.status(500).json({ success: false, message: 'Server error creating SOS request: ' + err.message });
  } finally {
    conn.release();
  }
}

/**
 * ATOMIC REQUEST ACCEPTANCE
 * Concurrency Safety: Prevents multiple drivers from accepting the same request simultaneously.
 * Uses SELECT ... FOR UPDATE within a transaction and enforces verified driver status.
 */
async function acceptEmergency(req, res) {
  const conn = await getTransactionConnection();
  try {
    const driverId = req.user.driverId;
    const { emergencyRequestId } = req.body;

    if (!driverId || !emergencyRequestId) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Driver ID and Emergency Request ID are required.' });
    }

    // Enforce verified driver check inside transaction as well
    const drvCheck = await conn.query(
      'SELECT verification_status FROM drivers WHERE id = $1 LIMIT 1',
      [driverId]
    );
    if (drvCheck.length === 0 || drvCheck[0].verification_status !== 'verified') {
      await conn.rollback();
      return res.status(403).json({
        success: false,
        message: 'Only verified drivers can accept emergency requests.'
      });
    }

    // 1. Lock the emergency request row FOR UPDATE
    const requestRows = await conn.query(
      'SELECT * FROM emergency_requests WHERE id = $1 FOR UPDATE',
      [emergencyRequestId]
    );

    if (requestRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Emergency request not found.' });
    }

    const request = requestRows[0];

    if (request.status !== 'searching' && request.status !== 'pending') {
      if (
        ['accepted', 'arrived', 'picked_up', 'hospital_selected'].includes(request.status) &&
        Number(request.assigned_driver_id) === Number(driverId)
      ) {
        const { pt } = await loadAcceptanceDetails(conn, driverId, request.patient_id);
        await conn.commit();
        stopDispatchCycle(emergencyRequestId);
        return res.status(200).json({
          success: true,
          alreadyAcceptedByYou: true,
          message: 'Emergency accepted successfully.',
          emergencyRequest: buildAcceptedEmergencyPayload(request, pt)
        });
      }

      await conn.rollback();
      return res.status(409).json({
        success: false,
        code: 'EMERGENCY_ALREADY_ACCEPTED',
        message: 'This emergency has already been accepted by another driver.',
        assignedDriverId: request.assigned_driver_id,
        currentStatus: request.status
      });
    }

    // 2. Check if this driver already has another unfinished active assignment
    const driverActive = await conn.query(
      `SELECT id FROM emergency_requests
       WHERE assigned_driver_id = $1 AND status IN ('accepted', 'arrived', 'picked_up', 'hospital_selected')`,
      [driverId]
    );

    if (driverActive.length > 0) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'You already have an active emergency trip in progress.'
      });
    }

    // 3. Atomically assign driver to request and stop future scheduled expansion
    await conn.query(
      `UPDATE emergency_requests
       SET assigned_driver_id = $1, status = 'accepted', accepted_at = NOW(), next_expansion_at = NULL, updated_at = NOW()
       WHERE id = $2`,
      [driverId, emergencyRequestId]
    );

    // 4. Record in status history
    await conn.query(
      `INSERT INTO request_status_history (emergency_request_id, old_status, new_status, changed_by_user_id, notes)
       VALUES ($1, $2, 'accepted', $3, 'Driver accepted emergency dispatch')`,
      [emergencyRequestId, request.status, req.user.id]
    );

    // 5. Retrieve assigned driver & patient details to return immediately to driver & patient
    const { assignedDriverInfo, pt } = await loadAcceptanceDetails(conn, driverId, request.patient_id);

    await conn.commit();

    // 6. Stop expansion timer — emergency has been accepted
    stopDispatchCycle(emergencyRequestId);

    // 7. Notify Patient & assigned RTO office via Socket.IO (+ push prep)
    const acceptedIso = new Date().toISOString();
    notifyEmergencyAccepted(
      request.patient_id,
      { ...(assignedDriverInfo || {}), id: driverId, userId: assignedDriverInfo?.user_id || req.user.id },
      { ...request, status: 'accepted' }
    );
    notifyEmergencyStatusChange(request.patient_id, {
      requestId: Number(emergencyRequestId),
      emergencyRequestId: Number(emergencyRequestId),
      requestCode: request.request_code,
      oldStatus: request.status,
      newStatus: 'accepted',
      status: 'accepted',
      assignedDriverId: driverId,
      driverId,
      assignedRtoOfficeId: request.assigned_rto_office_id || null,
      driver: assignedDriverInfo,
      updatedAt: acceptedIso,
      timestamp: acceptedIso
    });
    const ptUserRows = await query('SELECT user_id FROM patients WHERE id = $1 LIMIT 1', [request.patient_id]).catch(() => []);
    if (ptUserRows[0]?.user_id) {
      notifyUser(ptUserRows[0].user_id, {
        title: 'Ambulance Driver Assigned',
        body: `${assignedDriverInfo.full_name} (${assignedDriverInfo.registration_number || 'Ambulance'}) accepted your SOS.`,
        type: 'emergency_accepted',
        data: {
          emergencyRequestId: Number(emergencyRequestId),
          requestCode: request.request_code,
          status: 'accepted',
          updatedAt: acceptedIso
        }
      }).catch(() => {});
    }

    return res.status(200).json({
      success: true,
      message: 'Emergency accepted successfully.',
      emergencyRequest: buildAcceptedEmergencyPayload({ ...request, status: 'accepted' }, pt)
    });
  } catch (err) {
    await conn.rollback();
    console.error('Accept Emergency Error:', err);
    return res.status(500).json({ success: false, message: 'Server error accepting emergency: ' + err.message });
  } finally {
    conn.release();
  }
}

/**
 * Driver selects hospital & presses DONE (or status='hospital_selected'):
 * 1. Computes pickup -> hospital road route outside lock
 * 2. Atomically saves selected hospital, route geometry, road_clearance_requests & rto_notifications
 * 3. Notifies ONLY the driver's assigned RTO + updates the patient with hospital, route & ETA
 */
async function confirmHospitalSelectionCore(req, res) {
  const { emergencyRequestId, hospitalId, notes } = req.body;
  const userId = req.user.id;

  if (!emergencyRequestId || !hospitalId) {
    return res.status(400).json({ success: false, message: 'emergencyRequestId and hospitalId are required.' });
  }

  // Pre-read coordinates outside DB lock so external routing call never holds a FOR UPDATE lock
  const [preEmRows, preHospRows] = await Promise.all([
    query('SELECT id, pickup_latitude, pickup_longitude FROM emergency_requests WHERE id = $1 LIMIT 1', [emergencyRequestId]),
    query('SELECT * FROM hospitals WHERE id = $1 AND is_active = TRUE LIMIT 1', [hospitalId])
  ]);

  if (preEmRows.length === 0) {
    return res.status(404).json({ success: false, message: 'Emergency request not found.' });
  }
  if (preHospRows.length === 0) {
    return res.status(404).json({ success: false, message: 'Selected hospital not found.' });
  }

  const precomputedRoute = await computeRoute(
    preEmRows[0].pickup_latitude,
    preEmRows[0].pickup_longitude,
    preHospRows[0].latitude,
    preHospRows[0].longitude
  );

  const conn = await getTransactionConnection();
  try {
    const requests = await conn.query('SELECT * FROM emergency_requests WHERE id = $1 FOR UPDATE', [emergencyRequestId]);
    if (requests.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Emergency request not found.' });
    }
    const currentReq = requests[0];
    const oldStatus = currentReq.status;

    const isAssignedDriver = req.user.role === 'driver' && Number(currentReq.assigned_driver_id) === Number(req.user.driverId);
    const isAdmin = req.user.role === 'admin';
    if (!isAssignedDriver && !isAdmin) {
      await conn.rollback();
      return res.status(403).json({ success: false, message: 'Only the assigned driver can confirm hospital selection.' });
    }

    if (['completed', 'cancelled'].includes(oldStatus)) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: `Emergency is already ${oldStatus}.` });
    }

    const hospRows = await conn.query('SELECT * FROM hospitals WHERE id = $1 LIMIT 1', [hospitalId]);
    if (hospRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Selected hospital not found.' });
    }
    const hospitalRow = hospRows[0];

    const isAlreadySameHospital =
      oldStatus === 'hospital_selected' && Number(currentReq.selected_hospital_id) === Number(hospitalId);

    const rtoDispatch = await persistHospitalRouteAndRtoClearance({
      conn,
      emergencyRow: currentReq,
      hospitalRow,
      actorUserId: userId,
      precomputedRoute
    });

    if (!isAlreadySameHospital) {
      await conn.query(
        `INSERT INTO request_status_history (emergency_request_id, old_status, new_status, changed_by_user_id, notes)
         VALUES ($1, $2, 'hospital_selected', $3, $4)`,
        [
          emergencyRequestId,
          oldStatus,
          userId,
          notes || `Hospital selected: ${hospitalRow.name}; notified ${rtoDispatch.rtoCode} (${rtoDispatch.rtoOfficeName})`
        ]
      );
    }

    const ptUserRows = await conn.query('SELECT user_id FROM patients WHERE id = $1 LIMIT 1', [currentReq.patient_id]);
    const patientUserId = ptUserRows[0]?.user_id || null;

    await conn.commit();

    // Stop radius expansion scheduler if somehow active
    stopDispatchCycle(emergencyRequestId);

    // Emit isolated real-time alert ONLY to the assigned RTO room + track delivery status
    let rtoDeliveryOutcome = { delivered: false };
    if (rtoDispatch.notificationId) {
      rtoDeliveryOutcome = await dispatchRtoNotificationById(rtoDispatch.notificationId);
    }

    const effectiveClearanceStatus = rtoDispatch.payload?.clearanceStatus || 'received';

    if (!isAlreadySameHospital) {
      const hospIso = new Date().toISOString();
      // Notify patient with selected hospital, route & assigned RTO summary
      notifyEmergencyStatusChange(currentReq.patient_id, {
        requestId: Number(emergencyRequestId),
        emergencyRequestId: Number(emergencyRequestId),
        requestCode: currentReq.request_code,
        oldStatus,
        newStatus: 'hospital_selected',
        status: 'hospital_selected',
        driverId: currentReq.assigned_driver_id || null,
        hospital: hospitalRow,
        route: rtoDispatch.payload.route,
        assignedRto: rtoDispatch.payload.rtoOffice,
        clearance: {
          id: rtoDispatch.clearanceId,
          status: effectiveClearanceStatus
        },
        assignedRtoOfficeId: rtoDispatch.rtoOfficeId,
        updatedAt: hospIso,
        timestamp: hospIso
      });

      if (patientUserId) {
        notifyUser(patientUserId, {
          title: `Heading to ${hospitalRow.name}`,
          body: `Route confirmed (${rtoDispatch.payload.route.distanceKm ?? 'N/A'} km) and ${rtoDispatch.rtoOfficeName} notified.`,
          type: 'hospital_selected',
          data: {
            emergencyRequestId: Number(emergencyRequestId),
            requestCode: currentReq.request_code,
            status: 'hospital_selected',
            hospitalId: hospitalRow.id,
            rtoOfficeId: rtoDispatch.rtoOfficeId,
            updatedAt: hospIso
          }
        }).catch(() => {});
      }
    }

    return res.json({
      success: true,
      alreadyConfirmed: isAlreadySameHospital,
      message: isAlreadySameHospital
        ? `Hospital already confirmed and ${rtoDispatch.rtoCode} (${rtoDispatch.rtoOfficeName}) notified.`
        : `Hospital confirmed and ${rtoDispatch.rtoCode} (${rtoDispatch.rtoOfficeName}) notified.`,
      requestId: Number(emergencyRequestId),
      status: 'hospital_selected',
      hospital: hospitalRow,
      route: rtoDispatch.payload.route,
      assignedRto: rtoDispatch.payload.rtoOffice,
      clearance: {
        id: rtoDispatch.clearanceId,
        rtoOfficeId: rtoDispatch.rtoOfficeId,
        status: effectiveClearanceStatus
      },
      rtoNotification: {
        notificationId: rtoDispatch.notificationId,
        ...rtoDeliveryOutcome
      }
    });
  } catch (err) {
    await conn.rollback();
    console.error('Confirm Hospital & Notify RTO Error:', err);
    return res.status(500).json({ success: false, message: 'Server error confirming hospital & notifying RTO: ' + err.message });
  } finally {
    conn.release();
  }
}

const PATIENT_STATUS_PUSH_TEMPLATES = {
  arrived: {
    title: 'Ambulance Reached Pickup',
    body: 'Your ambulance driver has arrived at the pickup location.',
    type: 'driver_arrived'
  },
  picked_up: {
    title: 'Journey Started',
    body: 'Patient onboard. Ambulance is heading to the hospital.',
    type: 'journey_started'
  },
  completed: {
    title: 'Emergency Trip Completed',
    body: 'You have reached the destination hospital safely. Trip marked COMPLETED.',
    type: 'emergency_completed'
  },
  cancelled: {
    title: 'Emergency Request Cancelled',
    body: 'This emergency SOS request has been cancelled.',
    type: 'emergency_cancelled'
  }
};

function parseParsedRouteGeometry(row) {
  if (row && row.route_geometry && typeof row.route_geometry === 'string') {
    try {
      row.parsed_route_geometry = JSON.parse(row.route_geometry);
    } catch (_) {}
  }
  return row;
}

async function fetchPatientEmergencyRecord(whereClause, params) {
  const sql = `
    SELECT 
      er.*,
      d.full_name AS driver_name,
      d.phone_number AS driver_phone,
      d.profile_photo AS driver_photo,
      a.registration_number AS ambulance_registration,
      a.ambulance_type,
      COALESCE(alt.latitude, dl.latitude) AS driver_latitude,
      COALESCE(alt.longitude, dl.longitude) AS driver_longitude,
      COALESCE(alt.heading, dl.heading) AS driver_heading,
      COALESCE(alt.speed, dl.speed) AS driver_speed,
      COALESCE(alt.captured_at, dl.updated_at) AS driver_location_updated_at,
      alt.connection_state AS telemetry_connection_state,
      h.name AS hospital_name,
      h.address AS hospital_address,
      h.latitude AS hospital_latitude,
      h.longitude AS hospital_longitude,
      h.contact_number AS hospital_contact_number,
      h.emergency_helpline AS hospital_helpline,
      h.trauma_level AS hospital_trauma_level,
      h.has_icu AS hospital_has_icu,
      h.has_cardiac AS hospital_has_cardiac,
      h.is_verified AS hospital_is_verified,
      rt.route_provider,
      rt.route_geometry,
      rt.route_summary,
      rt.distance_km AS route_distance_km,
      rt.duration_seconds AS route_duration_seconds,
      rt.is_road_route,
      rt.is_traffic_aware,
      ro.rto_code AS assigned_rto_code,
      ro.office_name AS assigned_rto_name,
      rcr.id AS clearance_id,
      rcr.clearance_status,
      rcr.acknowledged_at AS clearance_acknowledged_at,
      rcr.action_notes AS clearance_notes
    FROM emergency_requests er
    LEFT JOIN drivers d ON er.assigned_driver_id = d.id
    LEFT JOIN ambulances a ON d.id = a.driver_id
    LEFT JOIN driver_locations dl ON d.id = dl.driver_id
    LEFT JOIN ambulance_live_tracking alt ON er.id = alt.emergency_request_id
    LEFT JOIN hospitals h ON er.selected_hospital_id = h.id
    LEFT JOIN emergency_routes rt ON er.id = rt.emergency_request_id
    LEFT JOIN rto_offices ro ON er.assigned_rto_office_id = ro.id
    LEFT JOIN road_clearance_requests rcr ON er.id = rcr.emergency_request_id
    ${whereClause}
  `;
  const rows = await query(sql, params);
  return rows.length > 0 ? parseParsedRouteGeometry(rows[0]) : null;
}

/**
 * Driver updates trip status: arrived -> picked_up -> hospital_selected -> completed
 */
async function updateEmergencyStatus(req, res) {
  const { newStatus, hospitalId } = req.body;
  if (newStatus === 'hospital_selected') {
    return confirmHospitalSelectionCore(req, res);
  }

  const conn = await getTransactionConnection();
  try {
    const { emergencyRequestId, notes, totalDistanceKm } = req.body;
    const userId = req.user.id;

    const validStatuses = ['arrived', 'picked_up', 'hospital_selected', 'completed', 'cancelled'];
    if (!validStatuses.includes(newStatus)) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: `Invalid status. Must be one of: ${validStatuses.join(', ')}` });
    }

    const requests = await conn.query('SELECT * FROM emergency_requests WHERE id = $1 FOR UPDATE', [emergencyRequestId]);
    if (requests.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Emergency request not found.' });
    }

    const currentReq = requests[0];
    const oldStatus = currentReq.status;

    // Authorization check
    const isAssignedDriver = req.user.role === 'driver' && currentReq.assigned_driver_id === req.user.driverId;
    const isOwningPatient = req.user.role === 'patient' && currentReq.patient_id === req.user.patientId;
    const isAdmin = req.user.role === 'admin';

    if (newStatus === 'cancelled') {
      if (!isAssignedDriver && !isOwningPatient && !isAdmin) {
        await conn.rollback();
        return res.status(403).json({ success: false, message: 'Not authorized to cancel this emergency.' });
      }
    } else if (!isAssignedDriver && !isAdmin) {
      await conn.rollback();
      return res.status(403).json({ success: false, message: 'Only the assigned driver can update trip milestones.' });
    }

    if (['completed', 'cancelled'].includes(oldStatus)) {
      // Idempotent duplicate completion retry returns 200 without modifying DB state
      if (oldStatus === 'completed' && newStatus === 'completed') {
        const effectiveHospId = hospitalId || currentReq.selected_hospital_id || null;
        let dupHospitalInfo = null;
        if (effectiveHospId) {
          const hRows = await conn.query('SELECT * FROM hospitals WHERE id = $1', [effectiveHospId]);
          if (hRows.length > 0) dupHospitalInfo = hRows[0];
        }
        await conn.rollback();
        stopDispatchCycle(emergencyRequestId);
        const dupIso = (currentReq.completed_at ? new Date(currentReq.completed_at) : new Date()).toISOString();
        notifyEmergencyStatusChange(currentReq.patient_id, {
          requestId: Number(emergencyRequestId),
          emergencyRequestId: Number(emergencyRequestId),
          requestCode: currentReq.request_code,
          oldStatus: 'completed',
          newStatus: 'completed',
          status: 'completed',
          hospital: dupHospitalInfo,
          driverId: currentReq.assigned_driver_id || null,
          assignedRtoOfficeId: currentReq.assigned_rto_office_id || null,
          completedAt: dupIso,
          updatedAt: dupIso,
          timestamp: dupIso
        });
        return res.status(200).json({
          success: true,
          alreadyCompleted: true,
          message: 'Emergency transport already completed.',
          requestId: Number(emergencyRequestId),
          emergencyRequestId: Number(emergencyRequestId),
          status: 'completed',
          completedAt: dupIso,
          hospital: dupHospitalInfo
        });
      }

      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: `Cannot update emergency that is already ${oldStatus}.`
      });
    }

    if (newStatus === 'completed' && !currentReq.assigned_driver_id) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Cannot mark emergency completed before a driver is assigned.'
      });
    }

    let updateSql = 'UPDATE emergency_requests SET status = $1, updated_at = NOW()';
    const params = [newStatus];

    if (newStatus === 'arrived') {
      updateSql += ', arrived_at = NOW()';
    } else if (newStatus === 'picked_up') {
      updateSql += ', picked_up_at = NOW()';
    } else if (newStatus === 'completed') {
      updateSql += ', completed_at = NOW(), next_expansion_at = NULL';
    } else if (newStatus === 'cancelled') {
      params.push(notes || 'Cancelled by user');
      updateSql += `, cancellation_reason = $${params.length}, next_expansion_at = NULL`;
    }

    params.push(emergencyRequestId);
    updateSql += ` WHERE id = $${params.length} RETURNING updated_at, completed_at`;

    const updatedRows = await conn.query(updateSql, params);
    const persistedUpdatedAt = updatedRows[0]?.updated_at ? new Date(updatedRows[0].updated_at).toISOString() : new Date().toISOString();
    const persistedCompletedAt = updatedRows[0]?.completed_at ? new Date(updatedRows[0].completed_at).toISOString() : null;

    await conn.query(
      `INSERT INTO request_status_history (emergency_request_id, old_status, new_status, changed_by_user_id, notes)
       VALUES ($1, $2, $3, $4, $5)`,
      [emergencyRequestId, oldStatus, newStatus, userId, notes || `Status changed to ${newStatus}`]
    );

    const effectiveHospitalId = hospitalId || currentReq.selected_hospital_id || null;

    if (newStatus === 'completed') {
      if (effectiveHospitalId && !currentReq.selected_hospital_id) {
        await conn.query(
          'UPDATE emergency_requests SET selected_hospital_id = $1 WHERE id = $2',
          [effectiveHospitalId, emergencyRequestId]
        );
      }
      await conn.query(
        `INSERT INTO trip_history
         (emergency_request_id, patient_id, driver_id, hospital_id, pickup_time, arrival_time, destination_arrival_time, total_distance_km, status, notes)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), $7, 'completed', $8)
         ON CONFLICT (emergency_request_id) DO UPDATE SET
           destination_arrival_time = NOW(),
           status = 'completed'`,
        [
          emergencyRequestId,
          currentReq.patient_id,
          currentReq.assigned_driver_id,
          effectiveHospitalId,
          currentReq.picked_up_at,
          currentReq.arrived_at,
          totalDistanceKm || 0.0,
          notes || 'Emergency transport successfully completed.'
        ]
      );
    }

    if (currentReq.assigned_rto_office_id) {
      await conn.query(
        `UPDATE road_clearance_requests
         SET emergency_status = $1, updated_at = NOW()
         WHERE emergency_request_id = $2 AND rto_office_id = $3`,
        [newStatus, emergencyRequestId, currentReq.assigned_rto_office_id]
      );
    }

    let hospitalInfo = null;
    if (effectiveHospitalId) {
      const hRows = await conn.query('SELECT * FROM hospitals WHERE id = $1', [effectiveHospitalId]);
      if (hRows.length > 0) hospitalInfo = hRows[0];
    }

    const ptUserRows = await conn.query('SELECT user_id FROM patients WHERE id = $1 LIMIT 1', [currentReq.patient_id]);
    const patientUserId = ptUserRows[0]?.user_id || null;

    await conn.commit();

    if (['cancelled', 'completed'].includes(newStatus)) {
      stopDispatchCycle(emergencyRequestId);
    }

    notifyEmergencyStatusChange(currentReq.patient_id, {
      requestId: Number(emergencyRequestId),
      emergencyRequestId: Number(emergencyRequestId),
      requestCode: currentReq.request_code,
      oldStatus,
      newStatus,
      status: newStatus,
      hospital: hospitalInfo,
      driverId: currentReq.assigned_driver_id || null,
      assignedRtoOfficeId: currentReq.assigned_rto_office_id || null,
      completedAt: persistedCompletedAt,
      updatedAt: persistedUpdatedAt,
      timestamp: persistedUpdatedAt
    });

    const pushTemplate = PATIENT_STATUS_PUSH_TEMPLATES[newStatus];
    if (patientUserId && pushTemplate) {
      notifyUser(patientUserId, {
        title: pushTemplate.title,
        body:
          newStatus === 'completed' && hospitalInfo?.name
            ? `Arrived safely at ${hospitalInfo.name}. Trip marked COMPLETED.`
            : pushTemplate.body,
        type: pushTemplate.type,
        data: {
          emergencyRequestId: Number(emergencyRequestId),
          requestCode: currentReq.request_code,
          status: newStatus,
          hospitalId: hospitalInfo?.id || effectiveHospitalId || null,
          updatedAt: persistedUpdatedAt
        }
      }).catch(() => {});
    }

    return res.json({
      success: true,
      message: `Emergency status updated to ${newStatus}`,
      requestId: Number(emergencyRequestId),
      emergencyRequestId: Number(emergencyRequestId),
      status: newStatus,
      completedAt: persistedCompletedAt,
      updatedAt: persistedUpdatedAt,
      hospital: hospitalInfo
    });
  } catch (err) {
    await conn.rollback();
    console.error('Update Emergency Status Error:', err);
    return res.status(500).json({ success: false, message: 'Server error updating status: ' + err.message });
  } finally {
    conn.release();
  }
}

/**
 * Get active emergency for logged-in patient or driver
 */
async function getActiveEmergency(req, res) {
  try {
    const user = req.user;

    if (user.role === 'patient') {
      const activeEmergency = await fetchPatientEmergencyRecord(
        `WHERE er.patient_id = $1
           AND er.status IN ('searching', 'accepted', 'arrived', 'picked_up', 'hospital_selected')
         ORDER BY er.id DESC LIMIT 1`,
        [user.patientId]
      );
      const latestEmergency =
        activeEmergency ||
        (await fetchPatientEmergencyRecord(
          `WHERE er.patient_id = $1
           ORDER BY er.id DESC LIMIT 1`,
          [user.patientId]
        ));

      return res.json({
        success: true,
        hasActiveEmergency: !!activeEmergency,
        emergency: activeEmergency,
        latestEmergency: latestEmergency || null
      });
    } else if (user.role === 'driver') {
      const sql = `
        SELECT 
          er.*,
          p.full_name AS patient_name,
          p.age AS patient_age,
          p.gender AS patient_gender,
          p.blood_group,
          u.phone AS patient_phone,
          m.allergies,
          m.existing_conditions,
          m.special_instructions,
          h.name AS hospital_name,
          h.address AS hospital_address,
          h.latitude AS hospital_latitude,
          h.longitude AS hospital_longitude,
          h.contact_number AS hospital_contact_number,
          h.emergency_helpline AS hospital_helpline,
          h.trauma_level AS hospital_trauma_level,
          h.has_icu AS hospital_has_icu,
          h.has_cardiac AS hospital_has_cardiac,
          h.is_verified AS hospital_is_verified,
          rt.route_provider,
          rt.route_geometry,
          rt.route_summary,
          rt.distance_km AS route_distance_km,
          rt.duration_seconds AS route_duration_seconds,
          rt.is_road_route,
          ro.rto_code AS assigned_rto_code,
          ro.office_name AS assigned_rto_name,
          rcr.id AS clearance_id,
          rcr.clearance_status,
          rcr.action_notes AS clearance_notes
        FROM emergency_requests er
        JOIN patients p ON er.patient_id = p.id
        JOIN users u ON p.user_id = u.id
        LEFT JOIN medical_records m ON p.id = m.patient_id
        LEFT JOIN hospitals h ON er.selected_hospital_id = h.id
        LEFT JOIN emergency_routes rt ON er.id = rt.emergency_request_id
        LEFT JOIN rto_offices ro ON er.assigned_rto_office_id = ro.id
        LEFT JOIN road_clearance_requests rcr ON er.id = rcr.emergency_request_id
        WHERE er.assigned_driver_id = $1
          AND er.status IN ('accepted', 'arrived', 'picked_up', 'hospital_selected')
        ORDER BY er.id DESC LIMIT 1
      `;
      const rows = await query(sql, [user.driverId]);
      const emergency = rows.length > 0 ? parseParsedRouteGeometry(rows[0]) : null;
      return res.json({
        success: true,
        hasActiveEmergency: !!emergency,
        emergency
      });
    }

    return res.json({ success: true, hasActiveEmergency: false, emergency: null });
  } catch (err) {
    console.error('Get Active Emergency Error:', err);
    return res.status(500).json({ success: false, message: 'Server error fetching active emergency' });
  }
}

/**
 * Authoritative single-emergency status lookup for owning patient, assigned driver, or admin.
 * Ensures missed Socket.IO updates or background wakeups reconcile directly with PostgreSQL.
 */
async function getEmergencyStatusById(req, res) {
  try {
    const emergencyRequestId = Number(req.params.emergencyRequestId);
    if (!Number.isInteger(emergencyRequestId) || emergencyRequestId <= 0) {
      return res.status(400).json({ success: false, message: 'Invalid emergencyRequestId.' });
    }

    const record = await fetchPatientEmergencyRecord('WHERE er.id = $1 LIMIT 1', [emergencyRequestId]);
    if (!record) {
      return res.status(404).json({ success: false, message: 'Emergency request not found.' });
    }

    const isOwningPatient = req.user.role === 'patient' && Number(record.patient_id) === Number(req.user.patientId);
    const isAssignedDriver = req.user.role === 'driver' && Number(record.assigned_driver_id) === Number(req.user.driverId);
    const isAdmin = req.user.role === 'admin';
    if (!isOwningPatient && !isAssignedDriver && !isAdmin) {
      return res.status(403).json({ success: false, message: 'Not authorized to inspect this emergency.' });
    }

    return res.json({
      success: true,
      emergency: record
    });
  } catch (err) {
    console.error('Get Emergency Status Error:', err);
    return res.status(500).json({ success: false, message: 'Server error fetching emergency status' });
  }
}

/**
 * Cancel Emergency
 */
async function cancelEmergency(req, res) {
  try {
    const { emergencyRequestId, reason } = req.body;
    const rows = await query('SELECT * FROM emergency_requests WHERE id = $1', [emergencyRequestId]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Emergency request not found' });
    }

    const reqData = rows[0];

    // Verify ownership
    const isOwningPatient = req.user.role === 'patient' && reqData.patient_id === req.user.patientId;
    const isAssignedDriver = req.user.role === 'driver' && reqData.assigned_driver_id === req.user.driverId;
    const isAdmin = req.user.role === 'admin';
    if (!isOwningPatient && !isAssignedDriver && !isAdmin) {
      return res.status(403).json({ success: false, message: 'Not authorized to cancel this emergency.' });
    }

    if (reqData.status === 'completed' || reqData.status === 'cancelled') {
      return res.status(400).json({
        success: false,
        message: `Cannot cancel an emergency that is already ${reqData.status}.`
      });
    }

    await query(
      "UPDATE emergency_requests SET status = 'cancelled', cancellation_reason = $1, next_expansion_at = NULL, updated_at = NOW() WHERE id = $2",
      [reason || 'Cancelled by user', emergencyRequestId]
    );

    await query(
      "INSERT INTO request_status_history (emergency_request_id, old_status, new_status, changed_by_user_id, notes) VALUES ($1, $2, 'cancelled', $3, $4)",
      [emergencyRequestId, reqData.status, req.user.id, reason || 'Emergency cancelled']
    );

    if (reqData.assigned_rto_office_id) {
      await query(
        "UPDATE road_clearance_requests SET emergency_status = 'cancelled', updated_at = NOW() WHERE emergency_request_id = $1 AND rto_office_id = $2",
        [emergencyRequestId, reqData.assigned_rto_office_id]
      ).catch(() => {});
    }

    stopDispatchCycle(emergencyRequestId);

    const cancelIso = new Date().toISOString();
    notifyEmergencyStatusChange(reqData.patient_id, {
      requestId: Number(emergencyRequestId),
      emergencyRequestId: Number(emergencyRequestId),
      requestCode: reqData.request_code,
      oldStatus: reqData.status,
      newStatus: 'cancelled',
      status: 'cancelled',
      reason,
      assignedRtoOfficeId: reqData.assigned_rto_office_id || null,
      updatedAt: cancelIso,
      timestamp: cancelIso
    });

    return res.json({ success: true, message: 'Emergency request cancelled successfully' });
  } catch (err) {
    console.error('Cancel Emergency Error:', err);
    return res.status(500).json({ success: false, message: 'Server error cancelling emergency' });
  }
}

module.exports = {
  createSOS,
  acceptEmergency,
  confirmHospitalSelectionCore,
  updateEmergencyStatus,
  getActiveEmergency,
  getEmergencyStatusById,
  cancelEmergency
};
