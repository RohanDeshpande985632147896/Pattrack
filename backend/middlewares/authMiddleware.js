const jwt = require('jsonwebtoken');
const { query } = require('../config/db');

const JWT_SECRET = process.env.JWT_SECRET || 'pattrack_super_secure_emergency_jwt_secret_key_2026';

const RTO_ROLES = ['rto_officer'];
const PLATFORM_ROLES = ['platform_admin'];
const MOBILE_ROLES = ['patient', 'driver'];

/**
 * Checks whether an issued JWT timestamp (seconds) was invalidated by a logout or password change.
 * Uses `<=` so same-second revocations immediately block previously issued tokens.
 */
function isTokenInvalidatedByTimestamp(tokenIatSeconds, tokenInvalidBefore) {
  if (!tokenInvalidBefore) return false;
  const cutoffMs = new Date(tokenInvalidBefore).getTime();
  if (Number.isNaN(cutoffMs)) return false;
  const cutoffSeconds = Math.floor(cutoffMs / 1000);
  if (!Number.isFinite(Number(tokenIatSeconds))) return true;
  return Number(tokenIatSeconds) <= cutoffSeconds;
}

/**
 * Resolves all currently active roles for a user from `user_roles`, falling back cleanly
 * to `users.role` if a legacy row has not yet been mirrored.
 */
async function fetchUserActiveRoles(queryFn, user) {
  const rows = await queryFn(
    'SELECT role FROM user_roles WHERE user_id = $1 AND is_active = TRUE',
    [user.id]
  );
  const roleSet = new Set(rows.map((r) => r.role).filter(Boolean));
  if (roleSet.size === 0 && user.role) {
    roleSet.add(user.role);
  }
  return Array.from(roleSet);
}

/**
 * Verifies the Bearer JWT, checks account/session revocation state, resolves multi-role claims,
 * and loads the role-specific profile identifiers onto `req.user`.
 */
async function authenticateToken(req, res, next) {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

  if (!token) {
    return res.status(401).json({
      success: false,
      message: 'Authentication required. Please log in.'
    });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const users = await query(
      'SELECT id, email, phone, role, is_active, token_invalid_before FROM users WHERE id = $1',
      [decoded.id]
    );

    if (users.length === 0 || !users[0].is_active) {
      return res.status(401).json({
        success: false,
        message: 'Invalid or inactive user account.'
      });
    }

    const user = users[0];

    if (isTokenInvalidatedByTimestamp(decoded.iat, user.token_invalid_before)) {
      return res.status(401).json({
        success: false,
        code: 'SESSION_REVOKED',
        message: 'Your session is no longer valid. Please sign in again.'
      });
    }

    const activeRoles = await fetchUserActiveRoles(query, user);
    const activeRole = decoded.activeRole || decoded.role || user.role;

    if (!activeRole || !activeRoles.includes(activeRole)) {
      return res.status(401).json({
        success: false,
        code: 'ROLE_INACTIVE',
        message: 'Requested account role is not active or has been suspended.'
      });
    }

    req.user = {
      id: user.id,
      email: user.email,
      phone: user.phone,
      role: activeRole,
      primaryRole: user.role,
      roles: activeRoles,
      tokenIat: Number(decoded.iat) || 0
    };

    if (activeRoles.includes('patient')) {
      const patients = await query(
        'SELECT id, full_name FROM patients WHERE user_id = $1 LIMIT 1',
        [user.id]
      );
      if (patients.length > 0) {
        req.user.patientId = patients[0].id;
        req.user.patientName = patients[0].full_name;
      } else if (activeRole === 'patient') {
        return res.status(401).json({
          success: false,
          message: 'Patient profile not found for this account.'
        });
      }
    }

    if (activeRoles.includes('driver')) {
      const drivers = await query(
        'SELECT id, full_name, verification_status, rto_office_id FROM drivers WHERE user_id = $1 LIMIT 1',
        [user.id]
      );
      if (drivers.length > 0) {
        req.user.driverId = drivers[0].id;
        req.user.driverName = drivers[0].full_name;
        req.user.verificationStatus = drivers[0].verification_status;
        req.user.rtoOfficeId = drivers[0].rto_office_id;
      } else if (activeRole === 'driver') {
        return res.status(401).json({
          success: false,
          message: 'Driver profile not found for this account.'
        });
      }
    }

    if (activeRole === 'rto_officer') {
      const rtoRows = await query(
        `SELECT ru.id AS rto_user_id, ru.rto_office_id, ru.role AS rto_role,
                ru.approval_status, ru.full_name, ru.designation,
                ro.rto_code, ro.office_name, ro.city AS rto_city, ro.district AS rto_district,
                ro.state AS rto_state, ro.latitude AS rto_latitude, ro.longitude AS rto_longitude,
                ro.is_active AS office_active, ro.is_verified AS office_verified
         FROM rto_users ru
         LEFT JOIN rto_offices ro ON ru.rto_office_id = ro.id
         WHERE ru.user_id = $1`,
        [user.id]
      );
      if (rtoRows.length > 0) {
        const rto = rtoRows[0];
        req.user.rtoUserId = rto.rto_user_id;
        req.user.rtoOfficeId = rto.rto_office_id;
        req.user.rtoRole = rto.rto_role;
        req.user.rtoApprovalStatus = rto.approval_status;
        req.user.rtoFullName = rto.full_name;
        req.user.rtoDesignation = rto.designation;
        req.user.rtoCode = rto.rto_code;
        req.user.rtoOfficeName = rto.office_name;
        req.user.rtoOfficeActive = Boolean(rto.office_active);
        req.user.rtoOfficeVerified = Boolean(rto.office_verified);
        req.user.rtoProfile = rto;
      }
    }

    if (activeRole === 'platform_admin') {
      const padmins = await query(
        'SELECT id, full_name, title, is_active FROM platform_admins WHERE user_id = $1 LIMIT 1',
        [user.id]
      );
      if (padmins.length === 0 || !padmins[0].is_active) {
        return res.status(403).json({
          success: false,
          message: 'Platform Administrator access is disabled or unauthorized.'
        });
      }
      req.user.platformAdminId = padmins[0].id;
      req.user.platformAdminName = padmins[0].full_name;
      req.user.platformAdminTitle = padmins[0].title;
    }

    return next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({
        success: false,
        code: 'TOKEN_EXPIRED',
        message: 'Session expired. Please log in again.'
      });
    }
    return res.status(401).json({
      success: false,
      message: 'Invalid authentication token.'
    });
  }
}

/**
 * Enforces that the active authenticated role belongs to the allowed roles list.
 */
function requireRole(allowedRoles) {
  return (req, res, next) => {
    if (!req.user || !allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. You do not have permission for this action.'
      });
    }
    return next();
  };
}

function requireVerifiedDriver(req, res, next) {
  if (!req.user || req.user.role !== 'driver') {
    return res.status(403).json({
      success: false,
      message: 'Driver access required.'
    });
  }
  if (req.user.verificationStatus !== 'verified') {
    return res.status(403).json({
      success: false,
      verificationStatus: req.user.verificationStatus,
      message: 'Your driver account is not verified yet. Verified RTO approval is required before going online or accepting emergencies.'
    });
  }
  return next();
}

async function requireApprovedRto(req, res, next) {
  if (!req.user || !RTO_ROLES.includes(req.user.role)) {
    return res.status(403).json({
      success: false,
      message: 'RTO Officer access required.'
    });
  }

  if (!req.user.rtoUserId) {
    return res.status(403).json({
      success: false,
      message: 'RTO Officer profile record missing.'
    });
  }

  if (req.user.rtoApprovalStatus !== 'approved') {
    return res.status(403).json({
      success: false,
      approvalStatus: req.user.rtoApprovalStatus,
      message: 'Your RTO Officer account is not approved. Only approved officers can access the RTO portal.'
    });
  }

  if (!req.user.rtoOfficeId) {
    return res.status(403).json({
      success: false,
      message: 'This RTO Officer account is not assigned to any RTO office.'
    });
  }

  if (!req.user.rtoOfficeActive || !req.user.rtoOfficeVerified) {
    return res.status(403).json({
      success: false,
      message: 'Assigned RTO office is currently inactive or unverified.'
    });
  }

  return next();
}

function requirePlatformAdmin(req, res, next) {
  if (!req.user || !PLATFORM_ROLES.includes(req.user.role) || !req.user.platformAdminId) {
    return res.status(403).json({
      success: false,
      message: 'Pattrack Platform Administrator access required.'
    });
  }
  return next();
}

module.exports = {
  RTO_ROLES,
  PLATFORM_ROLES,
  MOBILE_ROLES,
  JWT_SECRET,
  isTokenInvalidatedByTimestamp,
  fetchUserActiveRoles,
  authenticateToken,
  requireRole,
  requireVerifiedDriver,
  requireApprovedRto,
  requirePlatformAdmin
};
