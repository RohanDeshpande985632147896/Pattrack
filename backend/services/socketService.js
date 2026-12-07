const jwt = require('jsonwebtoken');
const { query } = require('../config/db');
const { flushPendingRtoNotificationsForOffice } = require('./rtoNotificationService');

const {
  RTO_ROLES,
  JWT_SECRET,
  fetchUserActiveRoles,
  isTokenInvalidatedByTimestamp
} = require('../middlewares/authMiddleware');

let ioInstance = null;

/**
 * Shared socket identity resolver validating active user state, token revocation cutoff,
 * multi-role active claim (`activeRole`), and domain profile ownership.
 */
async function resolveSocketUserIdentity(userId, preferredRole, tokenIatSeconds) {
  const users = await query(
    'SELECT id, email, phone, role, is_active, token_invalid_before FROM users WHERE id = $1 LIMIT 1',
    [userId]
  );
  if (users.length === 0 || !users[0].is_active) {
    return { errorCode: 'account_inactive', errorMessage: 'AUTH_ERROR: Account inactive or not found.' };
  }

  const user = users[0];
  if (isTokenInvalidatedByTimestamp(tokenIatSeconds, user.token_invalid_before)) {
    return { errorCode: 'session_revoked', errorMessage: 'AUTH_ERROR: Session logged out or invalidated.' };
  }

  const activeRoles = await fetchUserActiveRoles(query, user);
  const chosenRole = preferredRole || user.role;
  if (!chosenRole || !activeRoles.includes(chosenRole)) {
    return { errorCode: 'role_inactive', errorMessage: 'AUTH_ERROR: Requested session role is inactive.' };
  }

  const resolved = {
    id: user.id,
    email: user.email,
    phone: user.phone,
    role: chosenRole,
    roles: activeRoles,
    iat: tokenIatSeconds
  };

  if (chosenRole === 'patient') {
    const patients = await query('SELECT id FROM patients WHERE user_id = $1 LIMIT 1', [user.id]);
    if (patients.length === 0) {
      return { errorCode: 'profile_missing', errorMessage: 'AUTH_ERROR: Patient profile not found.' };
    }
    resolved.patientId = patients[0].id;
  } else if (chosenRole === 'driver') {
    const drivers = await query(
      'SELECT id, verification_status, is_online FROM drivers WHERE user_id = $1 LIMIT 1',
      [user.id]
    );
    if (drivers.length === 0) {
      return { errorCode: 'profile_missing', errorMessage: 'AUTH_ERROR: Driver profile not found.' };
    }
    resolved.driverId = drivers[0].id;
    resolved.verificationStatus = drivers[0].verification_status;
    resolved.isOnline = drivers[0].is_online;
  } else if (RTO_ROLES.includes(chosenRole)) {
    const rtoUsers = await query(
      `SELECT ru.id, ru.rto_office_id, ru.approval_status, ro.is_active AS office_is_active, ro.is_verified AS office_is_verified
       FROM rto_users ru
       JOIN rto_offices ro ON ru.rto_office_id = ro.id
       WHERE ru.user_id = $1 LIMIT 1`,
      [user.id]
    );
    if (
      rtoUsers.length === 0 ||
      rtoUsers[0].approval_status !== 'approved' ||
      !rtoUsers[0].rto_office_id ||
      !rtoUsers[0].office_is_active ||
      !rtoUsers[0].office_is_verified
    ) {
      return {
        errorCode: 'rto_access_revoked',
        errorMessage: 'AUTH_ERROR: RTO Officer account is pending, rejected, suspended, or its RTO office is inactive.'
      };
    }
    resolved.rtoUserId = rtoUsers[0].id;
    resolved.rtoOfficeId = rtoUsers[0].rto_office_id;
    resolved.rtoApprovalStatus = rtoUsers[0].approval_status;
  }

  return { user: resolved };
}

function initializeSocket(io) {
  ioInstance = io;

  // Authenticate every Socket.IO handshake using JWT
  io.use(async (socket, next) => {
    try {
      const authHeader = socket.handshake.headers?.authorization;
      const bearerToken =
        authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;
      const token = socket.handshake.auth?.token || bearerToken;

      if (!token) {
        return next(new Error('AUTH_ERROR: Authentication token required.'));
      }

      const decoded = jwt.verify(token, JWT_SECRET);
      if (decoded.type && decoded.type !== 'access') {
        return next(new Error('AUTH_ERROR: Invalid token type.'));
      }

      const requestedRole = decoded.activeRole || decoded.role;
      const result = await resolveSocketUserIdentity(decoded.id, requestedRole, decoded.iat);
      if (result.errorCode) {
        return next(new Error(result.errorMessage));
      }

      socket.user = result.user;
      return next();
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return next(new Error('TOKEN_EXPIRED: Access token expired.'));
      }
      return next(new Error('AUTH_ERROR: Invalid authentication token.'));
    }
  });

  function leaveAllDomainRooms(socket) {
    for (const room of Array.from(socket.rooms)) {
      if (room !== socket.id) {
        socket.leave(room);
      }
    }
  }

  function finalizeSocketRevocation(socket, reason, message, { deferDisconnect = false } = {}) {
    leaveAllDomainRooms(socket);
    socket.emit('auth:revoked', { reason, message });
    if (deferDisconnect) {
      setTimeout(() => socket.disconnect(true), 25);
    } else {
      socket.disconnect(true);
    }
    return null;
  }

  async function revalidateSocketUser(socket, options = {}) {
    if (!socket?.user?.id) {
      leaveAllDomainRooms(socket);
      socket.disconnect(true);
      return null;
    }

    const result = await resolveSocketUserIdentity(socket.user.id, socket.user.role, socket.user.iat);
    if (result.errorCode) {
      return finalizeSocketRevocation(
        socket,
        result.errorCode,
        result.errorMessage,
        options
      );
    }

    const liveUser = result.user;
    if (liveUser.role === 'patient') {
      for (const room of Array.from(socket.rooms)) {
        if (room.startsWith('rto_') || room === 'drivers_available' || room.startsWith('driver_')) {
          socket.leave(room);
        }
      }
    } else if (liveUser.role === 'driver') {
      if (liveUser.verificationStatus !== 'verified') {
        socket.leave('drivers_available');
      }
      for (const room of Array.from(socket.rooms)) {
        if (room.startsWith('rto_') || room.startsWith('patient_')) {
          socket.leave(room);
        }
      }
    } else if (RTO_ROLES.includes(liveUser.role)) {
      const expectedRoom = `rto_${liveUser.rtoOfficeId}`;
      for (const room of Array.from(socket.rooms)) {
        if (room.startsWith('rto_') && room !== expectedRoom) {
          socket.leave(room);
        }
      }
    }

    socket.user = liveUser;
    return liveUser;
  }

  io.on('connection', (socket) => {
    socket.join(`user_${socket.user.id}`);
    // Auto-join the authenticated user's primary domain room immediately on connection
    // to eliminate async join races during rapid SOS/status transitions.
    if (socket.user.role === 'patient' && socket.user.patientId) {
      socket.join(`patient_${socket.user.patientId}`);
      socket.patientId = Number(socket.user.patientId);
    } else if (socket.user.role === 'driver' && socket.user.driverId) {
      socket.join(`driver_${socket.user.driverId}`);
      socket.driverId = Number(socket.user.driverId);
    }
    console.log(`[Socket] Authenticated connection established: ${socket.id} (${socket.user.role}:${socket.user.id})`);

    // Join patient room (ownership enforced)
    socket.on('join:patient', async (patientId) => {
      if (!patientId) return;
      const liveUser = await revalidateSocketUser(socket).catch(() => null);
      if (!liveUser) return;
      if (liveUser.role !== 'patient' || Number(liveUser.patientId) !== Number(patientId)) {
        console.warn(`[Socket] Unauthorized join:patient attempt by user ${liveUser.id} for patient ${patientId}`);
        return;
      }
      const room = `patient_${patientId}`;
      if (!socket.rooms.has(room)) {
        socket.join(room);
      }
      socket.patientId = Number(patientId);
      console.log(`[Socket] Patient ${patientId} joined room ${room}`);
    });

    // Join driver room and available pool (ownership + DB verification enforced)
    socket.on('join:driver', async ({ driverId, isOnline } = {}) => {
      if (!driverId) return;
      const liveUser = await revalidateSocketUser(socket).catch(() => null);
      if (!liveUser) return;
      if (liveUser.role !== 'driver' || Number(liveUser.driverId) !== Number(driverId)) {
        console.warn(`[Socket] Unauthorized join:driver attempt by user ${liveUser.id} for driver ${driverId}`);
        return;
      }
      const room = `driver_${driverId}`;
      if (!socket.rooms.has(room)) {
        socket.join(room);
      }
      socket.driverId = Number(driverId);

      try {
        const rows = await query('SELECT verification_status, is_online FROM drivers WHERE id = $1 LIMIT 1', [driverId]);
        if (rows.length > 0 && rows[0].verification_status === 'verified' && (isOnline || rows[0].is_online)) {
          socket.join('drivers_available');
        } else {
          socket.leave('drivers_available');
        }
        console.log(`[Socket] Driver ${driverId} joined ${room} (Verified: ${rows[0]?.verification_status}, Online: ${!!rows[0]?.is_online})`);
      } catch (err) {
        console.error('[Socket] join:driver DB verification error:', err.message);
      }
    });

    // Join strictly tenant-isolated single-RTO office room
    socket.on('join:rto', async ({ rtoOfficeId } = {}, callback) => {
      const liveUser = await revalidateSocketUser(socket, { deferDisconnect: typeof callback === 'function' }).catch(() => null);
      if (!liveUser) {
        if (callback) callback({ success: false, code: 'AUTH_REVOKED', message: 'Access revoked.' });
        return;
      }

      if (!RTO_ROLES.includes(liveUser.role) || liveUser.rtoApprovalStatus !== 'approved') {
        await query(
          `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, authorized, details)
           VALUES ($1, $2, $3, 'socket_join_rto', FALSE, 'Unapproved or non-RTO user attempted join:rto')`,
          [rtoOfficeId || null, liveUser.rtoUserId || null, liveUser.id]
        ).catch(() => {});
        if (callback) callback({ success: false, message: 'RTO Officer approval required for real-time feed.' });
        return;
      }

      const assignedId = Number(liveUser.rtoOfficeId);
      if (!assignedId) {
        if (callback) callback({ success: false, message: 'No assigned RTO office.' });
        return;
      }

      if (rtoOfficeId && Number(rtoOfficeId) !== assignedId) {
        await query(
          `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, target_type, target_id, authorized, details)
           VALUES ($1, $2, $3, 'socket_cross_rto_attempt', 'rto_office', $4, FALSE, $5)`,
          [assignedId, liveUser.rtoUserId || null, liveUser.id, Number(rtoOfficeId), `Blocked cross-RTO join attempt by user ${liveUser.id}`]
        ).catch(() => {});
        if (callback) callback({ success: false, message: 'Forbidden: Cannot subscribe to another RTO office.' });
        return;
      }

      const room = `rto_${assignedId}`;
      if (!socket.rooms.has(room)) {
        socket.join(room);
      }
      console.log(`[Socket] Approved RTO Officer ${liveUser.id} joined isolated room ${room}`);
      await flushPendingRtoNotificationsForOffice(assignedId);
      if (callback) callback({ success: true, room, rtoOfficeId: assignedId });
    });

    // Driver toggles online/offline (enforces ownership, live user check, verification & active trip rules)
    socket.on('driver:toggle_availability', async ({ driverId, isOnline } = {}, callback) => {
      try {
        const liveUser = await revalidateSocketUser(socket, { deferDisconnect: typeof callback === 'function' }).catch(() => null);
        if (!liveUser) {
          if (callback) callback({ success: false, code: 'AUTH_REVOKED', message: 'Access revoked.' });
          return;
        }
        if (liveUser.role !== 'driver' || Number(liveUser.driverId) !== Number(driverId)) {
          if (callback) callback({ success: false, message: 'Unauthorized driver availability action.' });
          return;
        }

        const drvRows = await query('SELECT verification_status FROM drivers WHERE id = $1 LIMIT 1', [driverId]);
        if (drvRows.length === 0) {
          if (callback) callback({ success: false, message: 'Driver profile not found.' });
          return;
        }

        if (isOnline && drvRows[0].verification_status !== 'verified') {
          if (callback) {
            callback({
              success: false,
              message: `Account status is "${drvRows[0].verification_status}". Only verified drivers can go online.`
            });
          }
          return;
        }

        // Prevent going offline if currently assigned to an active emergency
        if (!isOnline) {
          const activeTrip = await query(
            `SELECT id FROM emergency_requests
             WHERE assigned_driver_id = $1 AND status IN ('accepted', 'arrived', 'picked_up', 'hospital_selected')`,
            [driverId]
          );
          if (activeTrip.length > 0) {
            if (callback) callback({ success: false, message: 'Cannot go offline during an active emergency assignment.' });
            return;
          }
        }

        await query('UPDATE drivers SET is_online = $1, last_location_update = NOW() WHERE id = $2', [Boolean(isOnline), driverId]);

        if (isOnline) {
          socket.join('drivers_available');
        } else {
          socket.leave('drivers_available');
        }

        if (callback) callback({ success: true, isOnline: !!isOnline });
        io.emit('driver:availability_changed', { driverId, isOnline: !!isOnline });
      } catch (err) {
        console.error('[Socket] Error updating driver availability:', err);
        if (callback) callback({ success: false, message: 'Server error updating availability' });
      }
    });

    // Real-time Driver GPS update (ownership + live DB status enforced; targeted only to patient + assigned RTO)
    socket.on('driver:location_update', async ({ driverId, latitude, longitude, heading, speed, accuracy, activeRequestId, patientId } = {}) => {
      try {
        if (!driverId || latitude == null || longitude == null) return;
        const liveUser = await revalidateSocketUser(socket).catch(() => null);
        if (!liveUser) return;
        if (liveUser.role !== 'driver' || Number(liveUser.driverId) !== Number(driverId)) {
          return;
        }

        const latNum = parseFloat(latitude);
        const lngNum = parseFloat(longitude);
        const headNum = parseFloat(heading) || 0;
        const spdNum = parseFloat(speed) || 0;
        const accNum = parseFloat(accuracy) || 0;
        if (isNaN(latNum) || isNaN(lngNum)) return;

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
          [driverId, latNum, lngNum, headNum, spdNum, accNum]
        );

        await query(
          'UPDATE drivers SET current_latitude = $1, current_longitude = $2, last_location_update = NOW() WHERE id = $3',
          [latNum, lngNum, driverId]
        );

        // Look up active assignment on server (do not trust client-supplied patientId alone)
        let activeRows = [];
        if (activeRequestId) {
          activeRows = await query(
            `SELECT id, patient_id, assigned_rto_office_id, status
             FROM emergency_requests
             WHERE id = $1 AND assigned_driver_id = $2 AND status IN ('accepted', 'arrived', 'picked_up', 'hospital_selected')
             LIMIT 1`,
            [activeRequestId, driverId]
          );
        } else {
          activeRows = await query(
            `SELECT id, patient_id, assigned_rto_office_id, status
             FROM emergency_requests
             WHERE assigned_driver_id = $1 AND status IN ('accepted', 'arrived', 'picked_up', 'hospital_selected')
             ORDER BY id DESC LIMIT 1`,
            [driverId]
          );
        }

        if (activeRows.length === 0) return;
        const activeEm = activeRows[0];
        if (patientId && Number(patientId) !== Number(activeEm.patient_id)) return;

        await query(
          'INSERT INTO location_history (emergency_request_id, driver_id, latitude, longitude, timestamp) VALUES ($1, $2, $3, $4, NOW())',
          [activeEm.id, driverId, latNum, lngNum]
        );

        await query(
          `INSERT INTO ambulance_live_tracking
             (emergency_request_id, driver_id, latitude, longitude, heading, speed, accuracy_meters, connection_state, captured_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'live', NOW())
           ON CONFLICT (emergency_request_id) DO UPDATE SET
             latitude = EXCLUDED.latitude,
             longitude = EXCLUDED.longitude,
             heading = EXCLUDED.heading,
             speed = EXCLUDED.speed,
             accuracy_meters = EXCLUDED.accuracy_meters,
             connection_state = 'live',
             captured_at = NOW(),
             updated_at = NOW()`,
          [activeEm.id, driverId, latNum, lngNum, headNum, spdNum, accNum]
        );

        const telemetryPayload = {
          requestId: activeEm.id,
          driverId,
          latitude: latNum,
          longitude: lngNum,
          heading: headNum,
          speed: spdNum,
          accuracy: accNum,
          connectionState: 'live',
          timestamp: new Date().toISOString()
        };

        // Emit ONLY to assigned patient
        io.to(`patient_${activeEm.patient_id}`).emit('emergency:ambulance_location', telemetryPayload);

        // Emit ONLY to the single authorized RTO office assigned to this emergency
        if (activeEm.assigned_rto_office_id) {
          await query(
            `UPDATE road_clearance_requests
             SET ambulance_latitude = $1, ambulance_longitude = $2, updated_at = NOW()
             WHERE emergency_request_id = $3 AND rto_office_id = $4`,
            [latNum, lngNum, activeEm.id, activeEm.assigned_rto_office_id]
          ).catch(() => {});

          io.to(`rto_${activeEm.assigned_rto_office_id}`).emit('rto:ambulance_location', telemetryPayload);
        }
      } catch (err) {
        console.error('[Socket] Error handling driver location update:', err);
      }
    });

    socket.on('disconnect', () => {
      console.log(`[Socket] Disconnected: ${socket.id}`);
    });
  });

  return io;
}

function getIO() {
  return ioInstance;
}

function notifyNearbyDrivers(drivers, emergencyRequest) {
  if (!ioInstance) return;

  drivers.forEach((driver) => {
    ioInstance.to(`driver_${driver.driver_id}`).emit('emergency:incoming_request', {
      ...emergencyRequest,
      driverDistanceKm: driver.distance_km
    });
  });
}

function notifyEmergencyAccepted(patientId, assignedDriver, emergencyRequest) {
  if (!ioInstance) return;
  const nowIso = new Date().toISOString();

  ioInstance.to(`patient_${patientId}`).emit('emergency:accepted', {
    requestId: emergencyRequest.id,
    emergencyRequestId: emergencyRequest.id,
    requestCode: emergencyRequest.request_code,
    status: 'accepted',
    newStatus: 'accepted',
    assignedDriverId: assignedDriver.id,
    message: 'Your ambulance request has been accepted.',
    driver: assignedDriver,
    updatedAt: nowIso,
    timestamp: nowIso
  });

  // Explicit confirmation strictly to winning driver room (never send request_claimed back to winner)
  ioInstance.to(`driver_${assignedDriver.id}`).emit('emergency:accepted_confirm', {
    requestId: emergencyRequest.id,
    requestCode: emergencyRequest.request_code,
    status: 'accepted',
    assignedDriverId: assignedDriver.id,
    message: 'Emergency accepted successfully.',
    timestamp: new Date().toISOString()
  });

  // Broadcast claim ONLY to other available drivers (exclude winner driver and user rooms)
  let broadcast = ioInstance.to('drivers_available').except(`driver_${assignedDriver.id}`);
  if (assignedDriver.userId) {
    broadcast = broadcast.except(`user_${assignedDriver.userId}`);
  }
  broadcast.emit('emergency:request_claimed', {
    requestId: emergencyRequest.id,
    assignedDriverId: assignedDriver.id
  });
}

function notifyEmergencyStatusChange(patientId, statusData) {
  if (!ioInstance) return;

  ioInstance.to(`patient_${patientId}`).emit('emergency:status_update', statusData);
  if (statusData?.assignedRtoOfficeId) {
    ioInstance.to(`rto_${statusData.assignedRtoOfficeId}`).emit('rto:emergency_status', statusData);
  }
}

function notifyClearanceUpdated({ patientId, driverId, rtoOfficeId, clearance }) {
  if (!ioInstance) return;
  if (rtoOfficeId) {
    ioInstance.to(`rto_${rtoOfficeId}`).emit('rto:clearance_updated', clearance);
  }
  if (patientId) {
    ioInstance.to(`patient_${patientId}`).emit('emergency:rto_status', clearance);
  }
  if (driverId) {
    ioInstance.to(`driver_${driverId}`).emit('emergency:rto_status', clearance);
  }
}

function notifyRadiusExpanded(patientId, data) {
  if (!ioInstance) return;

  ioInstance.to(`patient_${patientId}`).emit('emergency:radius_expanded', data);
}

function notifyNoDriversFound(patientId, data) {
  if (!ioInstance) return;

  ioInstance.to(`patient_${patientId}`).emit('emergency:no_driver_yet', data);
}

/**
 * Immediately revokes all active Socket.IO connections for a user:
 * removes them from all domain/tenant rooms, emits `auth:revoked`, and disconnects.
 */
async function revokeUserSockets(userId, reason = 'access_revoked') {
  if (!ioInstance || !userId) return 0;
  const targetUserId = Number(userId);
  let disconnectedCount = 0;

  for (const sock of ioInstance.sockets.sockets.values()) {
    if (Number(sock.user?.id) === targetUserId) {
      for (const room of Array.from(sock.rooms)) {
        if (room !== sock.id) {
          sock.leave(room);
        }
      }
      sock.emit('auth:revoked', {
        reason,
        message: 'Your real-time session was revoked immediately due to an account or role update.'
      });
      sock.disconnect(true);
      disconnectedCount += 1;
    }
  }

  return disconnectedCount;
}

/**
 * Immediately revokes all active Socket.IO connections bound to an RTO office
 * (and ejects any super-admin sockets watching that specific deactivated room).
 */
async function revokeOfficeRtoSockets(officeId, reason = 'office_deactivated') {
  if (!ioInstance || !officeId) return 0;
  const targetOfficeId = Number(officeId);
  const officeRoom = `rto_${targetOfficeId}`;
  let disconnectedCount = 0;

  for (const sock of ioInstance.sockets.sockets.values()) {
    if (!sock.user) continue;
    if (RTO_ROLES.includes(sock.user.role) && Number(sock.user.rtoOfficeId) === targetOfficeId) {
      for (const room of Array.from(sock.rooms)) {
        if (room !== sock.id) {
          sock.leave(room);
        }
      }
      sock.emit('auth:revoked', {
        reason,
        message: 'Your real-time session was revoked because this RTO office is no longer active.'
      });
      sock.disconnect(true);
      disconnectedCount += 1;
    }
  }

  return disconnectedCount;
}

module.exports = {
  initializeSocket,
  getIO,
  notifyNearbyDrivers,
  notifyEmergencyAccepted,
  notifyEmergencyStatusChange,
  notifyClearanceUpdated,
  notifyRadiusExpanded,
  notifyNoDriversFound,
  revokeUserSockets,
  revokeOfficeRtoSockets
};
