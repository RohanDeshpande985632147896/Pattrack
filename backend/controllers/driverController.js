const { query, getTransactionConnection } = require('../config/db');
const { resolveOrProvisionSelectedRto } = require('../services/rtoDirectoryService');

async function getDriverDashboard(req, res) {
  try {
    const driverId = req.user.driverId;
    if (!driverId) {
      return res.status(404).json({ success: false, message: 'Driver profile not found' });
    }

    // Driver + Ambulance + Assigned RTO + Rejection details
    const drivers = await query(
      `SELECT d.*, a.registration_number, a.ambulance_type, a.identification_details, a.equipment_details,
              dl.latitude, dl.longitude, dl.updated_at AS location_updated_at,
              COALESCE(dra.rto_office_id, d.rto_office_id) AS rto_office_id,
              COALESCE(ro.rto_code, d.selected_rto_code) AS rto_code,
              COALESCE(ro.office_name, d.selected_rto_name) AS rto_office_name,
              ro.city AS rto_city,
              COALESCE(ro.state, d.selected_state_name) AS rto_state,
              COALESCE(ro.state_code, d.selected_state_code) AS rto_state_code,
              COALESCE(
                (SELECT dvh.reason FROM driver_verification_history dvh
                 WHERE dvh.driver_id = d.id AND dvh.new_status = 'rejected'
                 ORDER BY dvh.id DESC LIMIT 1),
                (SELECT dd.rejection_reason FROM driver_documents dd
                 WHERE dd.driver_id = d.id AND dd.verification_status = 'rejected'
                 ORDER BY dd.id DESC LIMIT 1)
              ) AS rejection_reason
       FROM drivers d
       LEFT JOIN ambulances a ON d.id = a.driver_id
       LEFT JOIN driver_locations dl ON d.id = dl.driver_id
       LEFT JOIN driver_rto_assignments dra ON d.id = dra.driver_id AND dra.is_active = TRUE
       LEFT JOIN rto_offices ro ON COALESCE(dra.rto_office_id, d.rto_office_id) = ro.id
       WHERE d.id = $1`,
      [driverId]
    );

    if (drivers.length === 0) {
      return res.status(404).json({ success: false, message: 'Driver not found' });
    }

    const driver = drivers[0];

    // Check active trip
    const activeTrips = await query(
      `SELECT er.*, p.full_name AS patient_name, p.age AS patient_age, p.blood_group,
              m.allergies, m.existing_conditions, m.special_instructions
       FROM emergency_requests er
       JOIN patients p ON er.patient_id = p.id
       LEFT JOIN medical_records m ON p.id = m.patient_id
       WHERE er.assigned_driver_id = $1
         AND er.status IN ('accepted', 'arrived', 'picked_up', 'hospital_selected')
       LIMIT 1`,
      [driverId]
    );

    // Recent completed trips
    const trips = await query(
      `SELECT th.*, h.name AS hospital_name, p.full_name AS patient_name
       FROM trip_history th
       JOIN patients p ON th.patient_id = p.id
       LEFT JOIN hospitals h ON th.hospital_id = h.id
       WHERE th.driver_id = $1
       ORDER BY th.id DESC LIMIT 5`,
      [driverId]
    );

    return res.json({
      success: true,
      driver,
      hasActiveTrip: activeTrips.length > 0,
      activeTrip: activeTrips.length > 0 ? activeTrips[0] : null,
      recentTrips: trips
    });
  } catch (err) {
    console.error('Driver Dashboard Error:', err);
    return res.status(500).json({ success: false, message: 'Server error retrieving driver dashboard' });
  }
}

async function toggleOnlineStatus(req, res) {
  try {
    const driverId = req.user.driverId;
    const { isOnline } = req.body;

    if (isOnline && req.user.verificationStatus !== 'verified') {
      return res.status(403).json({
        success: false,
        code: 'DRIVER_NOT_VERIFIED',
        verificationStatus: req.user.verificationStatus,
        message: `Your account verification status is "${req.user.verificationStatus}". Only verified drivers can go online and receive emergency dispatches.`
      });
    }

    // Safety rule from Master Prompt: Do not allow an active emergency to be abandoned simply by switching offline
    if (!isOnline) {
      const activeTrips = await query(
        `SELECT id FROM emergency_requests
         WHERE assigned_driver_id = $1 AND status IN ('accepted', 'arrived', 'picked_up', 'hospital_selected')`,
        [driverId]
      );

      if (activeTrips.length > 0) {
        return res.status(400).json({
          success: false,
          message: 'Safety restriction: Cannot switch offline while an emergency request is actively assigned to you. You must complete or hand over the emergency.'
        });
      }
    }

    await query('UPDATE drivers SET is_online = $1, last_location_update = NOW() WHERE id = $2', [Boolean(isOnline), driverId]);

    return res.json({
      success: true,
      message: `Driver status switched to ${isOnline ? 'ONLINE (Available for nearby SOS)' : 'OFFLINE'}`,
      isOnline: !!isOnline
    });
  } catch (err) {
    console.error('Toggle Online Error:', err);
    return res.status(500).json({ success: false, message: 'Server error changing online status' });
  }
}

async function updateLocation(req, res) {
  try {
    const driverId = req.user.driverId;
    const { latitude, longitude, heading, speed, accuracy } = req.body;

    if (latitude == null || longitude == null) {
      return res.status(400).json({ success: false, message: 'Latitude and longitude are required' });
    }

    await query(
      `INSERT INTO driver_locations (driver_id, latitude, longitude, heading, speed, accuracy, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (driver_id) DO UPDATE SET
        latitude = EXCLUDED.latitude,
        longitude = EXCLUDED.longitude,
        heading = EXCLUDED.heading,
        speed = EXCLUDED.speed,
        accuracy = EXCLUDED.accuracy,
        updated_at = NOW()`,
      [driverId, latitude, longitude, heading || 0.0, speed || 0.0, accuracy || 0.0]
    );

    await query('UPDATE drivers SET current_latitude = $1, current_longitude = $2, last_location_update = NOW() WHERE id = $3', [
      latitude,
      longitude,
      driverId
    ]);

    return res.json({ success: true, message: 'Location updated successfully' });
  } catch (err) {
    console.error('Update Driver Location Error:', err);
    return res.status(500).json({ success: false, message: 'Server error updating location' });
  }
}

async function getDriverTrips(req, res) {
  try {
    const driverId = req.user.driverId;
    const trips = await query(
      `SELECT th.*, h.name AS hospital_name, h.address AS hospital_address, p.full_name AS patient_name, er.pickup_address
       FROM trip_history th
       JOIN emergency_requests er ON th.emergency_request_id = er.id
       JOIN patients p ON th.patient_id = p.id
       LEFT JOIN hospitals h ON th.hospital_id = h.id
       WHERE th.driver_id = $1
       ORDER BY th.id DESC`,
      [driverId]
    );

    return res.json({ success: true, trips });
  } catch (err) {
    console.error('Get Driver Trips Error:', err);
    return res.status(500).json({ success: false, message: 'Server error fetching trip history' });
  }
}

const VALID_AMBULANCE_TYPES = [
  'Basic Life Support (BLS)',
  'Advanced Life Support (ALS)',
  'Patient Transport',
  'Neonatal Intensive Care'
];

const PROTECTED_DRIVER_PRIVILEGE_FIELDS = [
  'id',
  'userId',
  'user_id',
  'role',
  'roles',
  'verificationStatus',
  'verification_status',
  'verifiedByUserId',
  'verified_by_user_id',
  'isActive',
  'is_active'
];

async function getDriverProfile(req, res) {
  try {
    const driverId = req.user.driverId;
    if (!driverId) {
      return res.status(404).json({ success: false, message: 'Driver profile not found.' });
    }

    const drivers = await query(
      `SELECT d.*, u.email AS account_email, u.phone AS account_phone,
              a.id AS ambulance_id, a.registration_number, a.ambulance_type,
              a.identification_details, a.equipment_details,
              COALESCE(dra.rto_office_id, d.rto_office_id) AS assigned_rto_office_id,
              COALESCE(ro.rto_code, d.selected_rto_code) AS rto_code,
              COALESCE(ro.office_name, d.selected_rto_name) AS rto_office_name,
              ro.city AS rto_city,
              COALESCE(ro.state, d.selected_state_name) AS rto_state,
              COALESCE(ro.state_code, d.selected_state_code) AS rto_state_code,
              COALESCE(
                (SELECT dvh.reason FROM driver_verification_history dvh
                 WHERE dvh.driver_id = d.id AND dvh.new_status = 'rejected'
                 ORDER BY dvh.id DESC LIMIT 1),
                (SELECT dd.rejection_reason FROM driver_documents dd
                 WHERE dd.driver_id = d.id AND dd.verification_status = 'rejected'
                 ORDER BY dd.id DESC LIMIT 1)
              ) AS rejection_reason
       FROM drivers d
       JOIN users u ON d.user_id = u.id
       LEFT JOIN ambulances a ON d.id = a.driver_id
       LEFT JOIN driver_rto_assignments dra ON d.id = dra.driver_id AND dra.is_active = TRUE
       LEFT JOIN rto_offices ro ON COALESCE(dra.rto_office_id, d.rto_office_id) = ro.id
       WHERE d.id = $1
       LIMIT 1`,
      [driverId]
    );

    if (drivers.length === 0) {
      return res.status(404).json({ success: false, message: 'Driver not found.' });
    }

    const docs = await query(
      `SELECT id, document_type, file_name, mime_type, file_size_bytes, verification_status,
              rejection_reason, verified_at, created_at
       FROM driver_documents
       WHERE driver_id = $1
       ORDER BY created_at DESC`,
      [driverId]
    );

    return res.json({
      success: true,
      account: {
        id: req.user.id,
        email: drivers[0].account_email,
        phone: drivers[0].account_phone,
        role: req.user.role,
        activeRole: req.user.role,
        roles: req.user.roles || [req.user.role]
      },
      driver: drivers[0],
      documents: docs
    });
  } catch (err) {
    console.error('Get Driver Profile Error:', err);
    return res.status(500).json({ success: false, message: 'Server error retrieving driver profile.' });
  }
}

async function updateDriverProfile(req, res) {
  for (const blocked of PROTECTED_DRIVER_PRIVILEGE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(req.body || {}, blocked)) {
      return res.status(403).json({
        success: false,
        message: `Protected field "${blocked}" cannot be modified from driver profile settings.`
      });
    }
  }

  const conn = await getTransactionConnection();
  try {
    const driverId = req.user.driverId;
    if (!driverId) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Driver profile not found.' });
    }

    const drvRows = await conn.query(
      'SELECT * FROM drivers WHERE id = $1 FOR UPDATE',
      [driverId]
    );
    if (drvRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Driver record not found.' });
    }
    const ambRows = await conn.query(
      `SELECT id AS ambulance_id, registration_number, ambulance_type,
              identification_details, equipment_details
       FROM ambulances
       WHERE driver_id = $1
       LIMIT 1 FOR UPDATE`,
      [driverId]
    );
    const existing = {
      ...drvRows[0],
      ...(ambRows[0] || {})
    };

    const {
      fullName,
      phoneNumber,
      serviceArea,
      address,
      city,
      pincode,
      emergencyContactName,
      emergencyContactPhone,
      emergencyContactRelation,
      drivingLicenseNo,
      ambulanceRegistrationNumber,
      ambulanceType,
      identificationDetails,
      equipmentDetails,
      stateCode,
      rtoCode,
      rtoOfficeId,
      confirmReverification
    } = req.body;

    if (ambulanceType !== undefined && !VALID_AMBULANCE_TYPES.includes(ambulanceType)) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Invalid ambulance type selected.' });
    }

    const rtoInputProvided =
      (rtoOfficeId !== undefined && rtoOfficeId !== null && rtoOfficeId !== '') ||
      (rtoCode !== undefined && rtoCode !== null && String(rtoCode).trim() !== '') ||
      (stateCode !== undefined && stateCode !== null && String(stateCode).trim() !== '');

    let validatedRtoSelection = null;
    if (rtoInputProvided) {
      validatedRtoSelection = await resolveOrProvisionSelectedRto(conn, {
        stateCode: stateCode || existing.selected_state_code,
        rtoCode: rtoCode || (!rtoOfficeId ? existing.selected_rto_code : null),
        rtoOfficeId
      });
      if (validatedRtoSelection.errorStatus) {
        await conn.rollback();
        return res.status(validatedRtoSelection.errorStatus).json(validatedRtoSelection.errorBody);
      }
    }

    const changedSensitiveFields = [];
    const nextLicense = drivingLicenseNo !== undefined ? String(drivingLicenseNo).trim() : existing.driving_license_no;
    const nextRegNo = ambulanceRegistrationNumber !== undefined
      ? String(ambulanceRegistrationNumber).trim()
      : existing.registration_number;
    const nextAmbType = ambulanceType !== undefined ? ambulanceType : existing.ambulance_type;
    const nextRtoId = validatedRtoSelection ? validatedRtoSelection.office.id : existing.rto_office_id;

    if (nextLicense !== existing.driving_license_no) changedSensitiveFields.push('drivingLicenseNo');
    if (nextRegNo !== existing.registration_number) changedSensitiveFields.push('ambulanceRegistrationNumber');
    if (nextAmbType !== existing.ambulance_type) changedSensitiveFields.push('ambulanceType');
    if (Number(nextRtoId || 0) !== Number(existing.rto_office_id || 0)) changedSensitiveFields.push('rtoOfficeId');

    if (changedSensitiveFields.length > 0 && (!nextLicense || !nextRegNo)) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Driving licence number and ambulance registration number cannot be empty.'
      });
    }

    const validatedRto = validatedRtoSelection ? validatedRtoSelection.office : null;

    const willTriggerReverification = existing.verification_status === 'verified' && changedSensitiveFields.length > 0;
    if (willTriggerReverification && confirmReverification !== true) {
      await conn.rollback();
      return res.status(409).json({
        success: false,
        code: 'REVERIFICATION_CONFIRMATION_REQUIRED',
        changedSensitiveFields,
        message: 'Changing verified licence, vehicle registration, ambulance type, or RTO office resets your verification status to Pending until an RTO Officer re-verifies your credentials.'
      });
    }

    if (phoneNumber !== undefined) {
      const cleanPhone = String(phoneNumber || '').trim();
      if (!cleanPhone) {
        await conn.rollback();
        return res.status(400).json({ success: false, message: 'Contact phone number cannot be empty.' });
      }
      const conflict = await conn.query(
        'SELECT id FROM users WHERE phone = $1 AND id != $2 LIMIT 1',
        [cleanPhone, req.user.id]
      );
      if (conflict.length > 0) {
        await conn.rollback();
        return res.status(409).json({ success: false, message: 'Phone number is already used by another account.' });
      }
      await conn.query('UPDATE users SET phone = $1, updated_at = NOW() WHERE id = $2', [cleanPhone, req.user.id]);
    }

    const nextFullName = fullName !== undefined ? String(fullName).trim() : existing.full_name;
    const nextPhone = phoneNumber !== undefined ? String(phoneNumber).trim() : existing.phone_number;
    if (!nextFullName) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Driver full name is required.' });
    }

    const nextVerificationStatus = willTriggerReverification ? 'pending' : existing.verification_status;
    const nextVerifiedBy = willTriggerReverification ? null : existing.verified_by_user_id;
    const nextVerifiedAt = willTriggerReverification ? null : existing.verified_at;
    const nextIsOnline = willTriggerReverification ? false : Boolean(existing.is_online);

    await conn.query(
      `UPDATE drivers
       SET full_name = $1, phone_number = $2, service_area = $3,
           address = $4, city = $5, pincode = $6,
           emergency_contact_name = $7, emergency_contact_phone = $8, emergency_contact_relation = $9,
           driving_license_no = $10, rto_office_id = $11,
           selected_state_code = COALESCE($17, selected_state_code),
           selected_state_name = COALESCE($18, selected_state_name),
           selected_rto_code = COALESCE($19, selected_rto_code),
           selected_rto_name = COALESCE($20, selected_rto_name),
           verification_status = $12, verified_by_user_id = $13, verified_at = $14, is_online = $15,
           updated_at = NOW()
       WHERE id = $16`,
      [
        nextFullName,
        nextPhone,
        serviceArea !== undefined ? String(serviceArea).trim() : existing.service_area,
        address !== undefined ? (address || null) : existing.address,
        city !== undefined ? (city || null) : existing.city,
        pincode !== undefined ? (pincode || null) : existing.pincode,
        emergencyContactName !== undefined ? (emergencyContactName || null) : existing.emergency_contact_name,
        emergencyContactPhone !== undefined ? (emergencyContactPhone || null) : existing.emergency_contact_phone,
        emergencyContactRelation !== undefined ? (emergencyContactRelation || null) : existing.emergency_contact_relation,
        nextLicense,
        nextRtoId,
        nextVerificationStatus,
        nextVerifiedBy,
        nextVerifiedAt,
        nextIsOnline,
        driverId,
        validatedRtoSelection?.stateCode || null,
        validatedRtoSelection?.stateName || null,
        validatedRtoSelection?.rtoCode || null,
        validatedRtoSelection?.rtoName || null
      ]
    );

    if (existing.ambulance_id) {
      await conn.query(
        `UPDATE ambulances
         SET registration_number = $1, ambulance_type = $2, identification_details = $3, equipment_details = $4, updated_at = NOW()
         WHERE id = $5`,
        [
          nextRegNo,
          nextAmbType,
          identificationDetails !== undefined ? identificationDetails : existing.identification_details,
          equipmentDetails !== undefined ? equipmentDetails : existing.equipment_details,
          existing.ambulance_id
        ]
      );
    }

    if (changedSensitiveFields.includes('rtoOfficeId') && validatedRto) {
      await conn.query('UPDATE driver_rto_assignments SET is_active = FALSE WHERE driver_id = $1', [driverId]);
      await conn.query(
        `INSERT INTO driver_rto_assignments
           (driver_id, rto_office_id, is_active, notes, state_code, state_name, rto_code, rto_office_name, directory_source)
         VALUES ($1, $2, TRUE, $3, $4, $5, $6, $7, $8)`,
        [
          driverId,
          validatedRto.id,
          `Driver requested RTO transfer to ${validatedRto.rto_code} (${validatedRtoSelection?.stateName || validatedRto.state || ''})`,
          validatedRtoSelection?.stateCode || null,
          validatedRtoSelection?.stateName || null,
          validatedRtoSelection?.rtoCode || validatedRto.rto_code,
          validatedRtoSelection?.rtoName || validatedRto.office_name,
          validatedRtoSelection?.directorySource || null
        ]
      );
    }

    if (willTriggerReverification) {
      await conn.query(
        `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, target_type, target_id, authorized, details)
         VALUES ($1, NULL, $2, 'driver_sensitive_profile_reverification_triggered', 'driver', $3, TRUE, $4)`,
        [
          nextRtoId,
          req.user.id,
          driverId,
          `Driver updated verified field(s): ${changedSensitiveFields.join(', ')}. Status reset to pending.`
        ]
      );
    }

    await conn.commit();

    return getDriverProfile(req, res);
  } catch (err) {
    await conn.rollback();
    console.error('Update Driver Profile Error:', err);
    return res.status(500).json({ success: false, message: 'Server error updating driver profile.' });
  } finally {
    conn.release();
  }
}

module.exports = {
  getDriverDashboard,
  getDriverProfile,
  updateDriverProfile,
  toggleOnlineStatus,
  updateLocation,
  getDriverTrips
};
