const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { query, getTransactionConnection } = require('../config/db');
const {
  RTO_ROLES,
  PLATFORM_ROLES,
  JWT_SECRET,
  fetchUserActiveRoles,
  isTokenInvalidatedByTimestamp
} = require('../middlewares/authMiddleware');
const { resolveOrProvisionSelectedRto } = require('../services/rtoDirectoryService');

// ─── Token Config ────────────────────────────────────────────────
const ACCESS_TOKEN_EXPIRY = process.env.ACCESS_TOKEN_EXPIRY || '15m';
const REFRESH_TOKEN_EXPIRY_DAYS = parseInt(process.env.REFRESH_TOKEN_EXPIRY_DAYS || '30', 10);

/** Converts JWT duration strings (e.g. '15m', '1h', '7d') to integer seconds. */
function parseExpiryToSeconds(expirySpec) {
  if (typeof expirySpec === 'number' && Number.isFinite(expirySpec)) {
    return Math.max(60, Math.floor(expirySpec));
  }
  const str = String(expirySpec || '15m').trim();
  const match = str.match(/^(\d+)\s*([smhd])?$/i);
  if (!match) return 900;
  const val = parseInt(match[1], 10);
  const unit = (match[2] || 's').toLowerCase();
  if (unit === 'd') return val * 86400;
  if (unit === 'h') return val * 3600;
  if (unit === 'm') return val * 60;
  return Math.max(60, val);
}

/**
 * Computes `iat` strictly past `token_invalid_before` so an immediate re-login
 * after logout or password change never races with same-second PostgreSQL TIMESTAMPTZs.
 */
function computeIssuedAtSeconds(tokenInvalidBefore) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (!tokenInvalidBefore) return nowSec;
  const cutoffMs = new Date(tokenInvalidBefore).getTime();
  if (Number.isNaN(cutoffMs)) return nowSec;
  const cutoffSec = Math.floor(cutoffMs / 1000);
  return nowSec <= cutoffSec ? cutoffSec + 1 : nowSec;
}

/** Build standardized 403 payload when an RTO Officer account is pending/rejected/suspended/resubmission. */
function buildRtoGateResponse(rtoMeta) {
  const st = rtoMeta?.approval_status || 'pending';
  if (st === 'suspended') {
    return {
      success: false,
      code: 'RTO_ACCOUNT_SUSPENDED',
      approvalStatus: 'suspended',
      suspensionReason: rtoMeta?.suspension_reason || null,
      message: rtoMeta?.suspension_reason
        ? `RTO Officer account is suspended: ${rtoMeta.suspension_reason}`
        : 'RTO Officer account is suspended. Contact Pattrack Admin.'
    };
  }
  if (st === 'rejected') {
    return {
      success: false,
      code: 'RTO_ACCOUNT_REJECTED',
      approvalStatus: 'rejected',
      rejectionReason: rtoMeta?.rejection_reason || null,
      message: `RTO Officer registration was rejected: ${rtoMeta?.rejection_reason || 'Contact Pattrack Admin.'}`
    };
  }
  if (st === 'resubmission_requested') {
    return {
      success: false,
      code: 'RTO_DOCUMENT_RESUBMISSION_REQUIRED',
      approvalStatus: 'resubmission_requested',
      applicationRef: rtoMeta?.application_ref || null,
      officeCode: rtoMeta?.rto_code || null,
      officeName: rtoMeta?.rto_office_name || null,
      resubmissionReason: rtoMeta?.resubmission_reason || rtoMeta?.review_notes || null,
      message: `Document resubmission requested${rtoMeta?.resubmission_reason ? `: ${rtoMeta.resubmission_reason}` : ''}. Open Status / Resubmit Documents to upload corrected documents.`
    };
  }
  const officeLabel = rtoMeta?.rto_code ? `${rtoMeta.rto_code} — ${rtoMeta.rto_office_name}` : 'your RTO office';
  return {
    success: false,
    code: 'RTO_ACCOUNT_PENDING',
    approvalStatus: 'pending',
    applicationRef: rtoMeta?.application_ref || null,
    officeCode: rtoMeta?.rto_code || null,
    officeName: rtoMeta?.rto_office_name || null,
    message: `Account pending Admin approval for ${officeLabel}. Your submitted documents must be verified and approved by Pattrack Admin before you can sign in.`
  };
}

/** Generate a short-lived multi-role-aware access JWT */
function generateAccessToken(user, activeRole = null, availableRoles = null) {
  const resolvedRole = activeRole || user.role;
  const resolvedRoles = Array.isArray(availableRoles) && availableRoles.length > 0
    ? availableRoles
    : (Array.isArray(user.roles) && user.roles.length > 0 ? user.roles : [resolvedRole]);
  const iat = computeIssuedAtSeconds(user.token_invalid_before);
  const ttlSec = parseExpiryToSeconds(ACCESS_TOKEN_EXPIRY);

  return jwt.sign(
    {
      id: user.id,
      email: user.email,
      role: resolvedRole,
      activeRole: resolvedRole,
      roles: resolvedRoles,
      iat,
      exp: iat + ttlSec
    },
    JWT_SECRET
  );
}

/** Generate a secure opaque refresh token and store its hash in the DB */
async function generateAndStoreRefreshToken(userId, familyId = null) {
  const rawToken = crypto.randomBytes(48).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const family = familyId || crypto.randomBytes(16).toString('hex');

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + REFRESH_TOKEN_EXPIRY_DAYS);

  await query(
    'INSERT INTO refresh_tokens (user_id, token_hash, family_id, expires_at) VALUES ($1, $2, $3, $4)',
    [userId, tokenHash, family, expiresAt]
  );

  return { rawToken, family };
}

/** Revoke all refresh tokens in a family (suspicious reuse detection or logout) */
async function revokeTokenFamily(familyId, reason = 'suspicious_reuse') {
  await query(
    'UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW(), revoke_reason = $1 WHERE family_id = $2',
    [reason, familyId]
  );
}

function normalizeDobInput(dobString) {
  const raw = String(dobString || '').trim();
  if (!raw) return null;

  let iso = raw;
  const dmy = raw.match(/^(\d{2})[\/\-](\d{2})[\/\-](\d{4})$/);
  if (dmy) {
    iso = `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    return null;
  }

  const parsed = new Date(`${iso}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== iso) {
    return null;
  }
  return iso;
}

function calculateAge(dobString) {
  const birthDate = new Date(`${dobString}T00:00:00.000Z`);
  if (Number.isNaN(birthDate.getTime())) return null;
  const diff = Date.now() - birthDate.getTime();
  if (diff < 0) return null;
  const ageDate = new Date(diff);
  const age = ageDate.getUTCFullYear() - 1970;
  return age >= 0 && age <= 150 ? age : null;
}

/**
 * Resolves an optional authenticated user id and token `iat` from Bearer token (if valid and unrevoked).
 * Never trusts unsigned request body flags; ignores invalid tokens.
 */
async function tryResolveBearerIdentity(req, queryFn = query) {
  const authHeader = req.headers?.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) return null;
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const rows = await queryFn('SELECT id, is_active, token_invalid_before FROM users WHERE id = $1', [decoded.id]);
    if (rows.length === 0 || !rows[0].is_active) return null;
    if (isTokenInvalidatedByTimestamp(decoded.iat, rows[0].token_invalid_before)) return null;
    return { userId: rows[0].id, tokenIat: Number(decoded.iat) || 0 };
  } catch (_) {
    return null;
  }
}

async function tryResolveBearerUserId(req, queryFn = query) {
  const identity = await tryResolveBearerIdentity(req, queryFn);
  return identity ? identity.userId : null;
}

/**
 * Shared identity resolver for Patient and Driver registration.
 * Creates a fresh `users` + `user_roles` row for new users, OR securely attaches a second
 * mobile role onto an existing `users.id` after proving identity via active Bearer JWT
 * or verified existing password. Rejects silent takeover or cross-user account collisions.
 */
async function resolveOrAttachMobileUser(conn, { req, email, phone, password, existingPassword, targetRole }) {
  const normEmail = String(email || '').trim().toLowerCase();
  const normPhone = String(phone || '').trim();
  const connQuery = conn.query.bind(conn);
  const authUserId = await tryResolveBearerUserId(req, connQuery);

  // Serialize concurrent registration attempts for the same email/phone inside this transaction
  // (email lock first, then phone lock) so duplicate submits wait briefly under lock_timeout rather
  // than colliding blindly inside users_email_key / users_phone_key for 2 minutes.
  if (normEmail) {
    await conn.query("SELECT pg_advisory_xact_lock(hashtext('pattrack_reg_email:' || $1))", [normEmail]);
  }
  if (normPhone) {
    await conn.query("SELECT pg_advisory_xact_lock(hashtext('pattrack_reg_phone:' || $1))", [normPhone]);
  }

  const matchingUsers = await conn.query(
    'SELECT id, email, phone, password_hash, role, is_active, token_invalid_before FROM users WHERE LOWER(email) = $1 OR phone = $2',
    [normEmail, normPhone]
  );

  if (matchingUsers.length === 0) {
    if (!password || String(password).length < 6) {
      return {
        errorStatus: 400,
        errorBody: { success: false, message: 'Password must be at least 6 characters long.' }
      };
    }
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);

    const userRes = await conn.query(
      'INSERT INTO users (email, phone, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id',
      [normEmail, normPhone, passwordHash, targetRole]
    );
    const userId = userRes[0]?.id;

    await conn.query(
      'INSERT INTO user_roles (user_id, role, is_active) VALUES ($1, $2, TRUE)',
      [userId, targetRole]
    );

    return {
      userId,
      email: normEmail,
      phone: normPhone,
      primaryRole: targetRole,
      roles: [targetRole],
      tokenInvalidBefore: null,
      addedRoleToExistingAccount: false
    };
  }

  if (matchingUsers.length > 1) {
    return {
      errorStatus: 409,
      errorBody: {
        success: false,
        code: 'ACCOUNT_CONFLICT',
        message: 'Email and phone number belong to different existing accounts.'
      }
    };
  }

  const existingUser = matchingUsers[0];
  const credentialCandidate = existingPassword || password || '';
  const hasMatchingJwt = authUserId && Number(authUserId) === Number(existingUser.id);
  const passwordMatches = credentialCandidate
    ? await bcrypt.compare(credentialCandidate, existingUser.password_hash)
    : false;

  if (!hasMatchingJwt && !passwordMatches) {
    return {
      errorStatus: 409,
      errorBody: {
        success: false,
        code: 'EXISTING_ACCOUNT_VERIFICATION_REQUIRED',
        message: 'An account with this email or phone already exists. To add this role to your existing account, enter your existing account password or sign in first.'
      }
    };
  }

  if (!existingUser.is_active) {
    return {
      errorStatus: 403,
      errorBody: { success: false, code: 'ACCOUNT_INACTIVE', message: 'Existing account is inactive. Contact support.' }
    };
  }

  if (existingUser.role === 'platform_admin' || (existingUser.role === 'rto_officer' && targetRole === 'driver')) {
    return {
      errorStatus: 403,
      errorBody: {
        success: false,
        code: 'ROLE_COMBINATION_RESTRICTED',
        message: 'Administrative RTO or Platform accounts cannot register as Ambulance Drivers on the same account.'
      }
    };
  }

  const profileTable = targetRole === 'patient' ? 'patients' : 'drivers';
  const existingProfile = await conn.query(
    `SELECT id FROM ${profileTable} WHERE user_id = $1 LIMIT 1`,
    [existingUser.id]
  );

  if (existingProfile.length > 0) {
    const label = targetRole === 'patient' ? 'Patient' : 'Driver';
    return {
      errorStatus: 409,
      errorBody: {
        success: false,
        code: 'ROLE_ALREADY_EXISTS',
        message: `Your account already has a ${label} profile. Please sign in on the ${label} Sign In screen.`
      }
    };
  }

  await conn.query(
    `INSERT INTO user_roles (user_id, role, is_active, granted_by_user_id)
     VALUES ($1, $2, TRUE, $3)
     ON CONFLICT (user_id, role) DO UPDATE SET
       is_active = TRUE,
       granted_by_user_id = EXCLUDED.granted_by_user_id`,
    [existingUser.id, targetRole, existingUser.id]
  );

  const roles = await fetchUserActiveRoles(
    conn.query.bind(conn),
    existingUser
  );
  if (!roles.includes(targetRole)) roles.push(targetRole);

  return {
    userId: existingUser.id,
    email: existingUser.email,
    phone: existingUser.phone,
    primaryRole: existingUser.role,
    roles,
    tokenInvalidBefore: existingUser.token_invalid_before,
    addedRoleToExistingAccount: true
  };
}

/** Loads detailed role-specific profile plus cross-role summary metadata. */
async function loadProfileForRole(queryFn, userId, activeRole) {
  if (activeRole === 'patient') {
    const patients = await queryFn(
      `SELECT p.*, a.house_flat, a.street, a.city, a.pincode, a.latitude, a.longitude,
              a.coordinates_consent, a.coordinates_source
       FROM patients p
       LEFT JOIN patient_addresses a ON p.id = a.patient_id AND a.is_permanent = TRUE
       WHERE p.user_id = $1`,
      [userId]
    );
    return patients.length > 0 ? patients[0] : null;
  }

  if (activeRole === 'driver') {
    const drivers = await queryFn(
      `SELECT d.*, a.registration_number, a.ambulance_type, a.identification_details, a.equipment_details,
              dl.latitude, dl.longitude,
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
       WHERE d.user_id = $1`,
      [userId]
    );
    return drivers.length > 0 ? drivers[0] : null;
  }

  if (RTO_ROLES.includes(activeRole)) {
    const rtoRows = await queryFn(
      `SELECT ru.*, ro.rto_code, ro.office_name AS rto_office_name, ro.city AS rto_city,
              ro.district AS rto_district, ro.state AS rto_state, ro.is_verified AS rto_office_verified
       FROM rto_users ru
       JOIN rto_offices ro ON ru.rto_office_id = ro.id
       WHERE ru.user_id = $1 LIMIT 1`,
      [userId]
    );
    return rtoRows.length > 0 ? rtoRows[0] : null;
  }

  if (PLATFORM_ROLES.includes(activeRole)) {
    const padmins = await queryFn(
      'SELECT id, user_id, full_name, title, is_active, created_source, created_at FROM platform_admins WHERE user_id = $1 LIMIT 1',
      [userId]
    );
    return padmins.length > 0 ? padmins[0] : null;
  }

  return null;
}

async function loadMobileRoleSummaries(queryFn, userId) {
  const [pRows, dRows] = await Promise.all([
    queryFn('SELECT id, full_name FROM patients WHERE user_id = $1 LIMIT 1', [userId]),
    queryFn('SELECT id, full_name, verification_status, is_online FROM drivers WHERE user_id = $1 LIMIT 1', [userId])
  ]);
  return {
    hasPatientProfile: pRows.length > 0,
    patientId: pRows[0]?.id || null,
    hasDriverProfile: dRows.length > 0,
    driverId: dRows[0]?.id || null,
    driverVerificationStatus: dRows[0]?.verification_status || null
  };
}

function hasForbiddenMobilePrivilegeField(body, allowedRole) {
  if (!body || typeof body !== 'object') return false;
  if (body.role !== undefined && String(body.role).trim() !== '' && String(body.role).trim() !== allowedRole) {
    return true;
  }
  if (body.targetRole !== undefined && String(body.targetRole).trim() !== '' && String(body.targetRole).trim() !== allowedRole) {
    return true;
  }
  const blockedKeys = ['roles', 'grantedRole', 'granted_role', 'platformAdminId', 'isOfficeAdmin', 'is_office_admin', 'isActive', 'is_active', 'verificationStatus', 'verification_status', 'verifiedByUserId', 'verified_by_user_id'];
  return blockedKeys.some((k) => body[k] !== undefined && body[k] !== null && String(body[k]).trim() !== '');
}

/**
 * Register Patient (new user OR credential-verified addition of Patient role to existing Driver/User)
 */
async function registerPatient(req, res) {
  if (hasForbiddenMobilePrivilegeField(req.body, 'patient')) {
    return res.status(403).json({
      success: false,
      code: 'PUBLIC_PRIVILEGE_ESCALATION_BLOCKED',
      message: 'Forbidden: Account roles or verification privileges cannot be set during patient registration.'
    });
  }
  const conn = await getTransactionConnection();
  try {
    const {
      email, phone, password, existingPassword, fullName, dob, gender, bloodGroup, profilePhoto,
      emergencyContacts, medicalInfo, address
    } = req.body;

    if (!email || !phone || (!password && !existingPassword && !req.headers.authorization) || !fullName || !dob || !gender || !bloodGroup) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Please provide all mandatory personal details.' });
    }
    if (!emergencyContacts || !Array.isArray(emergencyContacts) || emergencyContacts.length === 0) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'At least one emergency contact is required.' });
    }
    if (!address || !address.houseFlat || !address.street || !address.city || !address.pincode) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Permanent address details are required.' });
    }

    const normalizedDob = normalizeDobInput(dob);
    const age = normalizedDob ? calculateAge(normalizedDob) : null;
    if (!normalizedDob || age === null) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid Date of Birth in YYYY-MM-DD format.'
      });
    }

    const identity = await resolveOrAttachMobileUser(conn, {
      req,
      email,
      phone,
      password,
      existingPassword,
      targetRole: 'patient'
    });

    if (identity.errorStatus) {
      await conn.rollback();
      return res.status(identity.errorStatus).json(identity.errorBody);
    }

    const userId = identity.userId;
    const patientRes = await conn.query(
      'INSERT INTO patients (user_id, full_name, dob, age, gender, blood_group, profile_photo) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id',
      [userId, fullName.trim(), normalizedDob, age, gender, bloodGroup.trim(), profilePhoto || null]
    );
    const patientId = patientRes[0]?.id;

    for (const c of emergencyContacts) {
      await conn.query(
        'INSERT INTO emergency_contacts (patient_id, full_name, relationship, phone_number, alt_phone_number, email, is_primary) VALUES ($1, $2, $3, $4, $5, $6, $7)',
        [patientId, c.fullName, c.relationship, c.phoneNumber, c.altPhoneNumber || null, c.email || null, Boolean(c.isPrimary)]
      );
    }

    const med = medicalInfo || {};
    await conn.query(
      'INSERT INTO medical_records (patient_id, blood_group, allergies, existing_conditions, current_medications, previous_surgeries, important_history, special_instructions) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [patientId, bloodGroup.trim(), med.allergies || null, med.existingConditions || null, med.currentMedications || null, med.previousSurgeries || null, med.importantHistory || null, med.specialInstructions || null]
    );

    await conn.query(
      'INSERT INTO patient_addresses (patient_id, house_flat, street, area, city, state, pincode, landmark, latitude, longitude, coordinates_consent, coordinates_source, is_permanent) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, TRUE)',
      [
        patientId,
        address.houseFlat,
        address.street,
        address.area || '',
        address.city,
        address.state || '',
        address.pincode,
        address.landmark || null,
        address.coordinatesConsent && address.latitude != null ? address.latitude : address.latitude || null,
        address.coordinatesConsent && address.longitude != null ? address.longitude : address.longitude || null,
        Boolean(address.coordinatesConsent),
        address.coordinatesSource || null
      ]
    );

    await conn.commit();
    conn.release();

    const tokenUser = {
      id: userId,
      email: identity.email,
      phone: identity.phone,
      role: 'patient',
      roles: identity.roles,
      token_invalid_before: identity.tokenInvalidBefore
    };
    const accessToken = generateAccessToken(tokenUser, 'patient', identity.roles);
    const { rawToken: refreshTokenRaw } = await generateAndStoreRefreshToken(userId);
    const summary = await loadMobileRoleSummaries(query, userId);

    return res.status(201).json({
      success: true,
      message: identity.addedRoleToExistingAccount
        ? 'Patient profile added to your existing Pattrack account.'
        : 'Patient registered successfully.',
      addedRoleToExistingAccount: identity.addedRoleToExistingAccount,
      roleAttached: Boolean(identity.addedRoleToExistingAccount),
      token: accessToken,
      accessToken,
      refreshToken: refreshTokenRaw,
      tokenExpiry: ACCESS_TOKEN_EXPIRY,
      user: {
        id: userId,
        email: identity.email,
        phone: identity.phone,
        role: 'patient',
        activeRole: 'patient',
        roles: identity.roles,
        patientId,
        fullName: fullName.trim(),
        bloodGroup: bloodGroup.trim(),
        ...summary
      }
    });
  } catch (err) {
    await conn.rollback();
    if (err.code === '55P03' || err.code === '57014') {
      return res.status(409).json({
        success: false,
        code: 'REGISTRATION_LOCK_TIMEOUT',
        message: 'A concurrent registration with these details took too long. Please wait a moment and try again.'
      });
    }
    if (err.code === '23505') {
      const msg =
        err.constraint === 'users_phone_key'
          ? 'An account with this phone number already exists.'
          : 'An account with this email or phone already exists.';
      return res.status(409).json({ success: false, code: 'DUPLICATE_REGISTRATION', message: msg });
    }
    console.error('Register patient error:', err);
    return res.status(500).json({ success: false, message: 'Server error registering patient: ' + err.message });
  } finally {
    conn.release();
  }
}

/**
 * Register Ambulance Driver (new user OR credential-verified addition of Driver role to existing Patient/User)
 */
async function registerDriver(req, res) {
  if (hasForbiddenMobilePrivilegeField(req.body, 'driver')) {
    return res.status(403).json({
      success: false,
      code: 'PUBLIC_PRIVILEGE_ESCALATION_BLOCKED',
      message: 'Forbidden: Account roles or verification privileges cannot be set during driver registration.'
    });
  }
  const conn = await getTransactionConnection();
  try {
    const {
      email, phone, password, existingPassword, fullName, drivingLicenseNo, serviceArea,
      address, city, pincode, emergencyContactName, emergencyContactPhone, emergencyContactRelation,
      stateCode, rtoOfficeId, rtoCode,
      ambulanceRegistrationNumber, ambulanceType, identificationDetails, equipmentDetails
    } = req.body;

    if (!email || !phone || (!password && !existingPassword && !req.headers.authorization) || !fullName || !drivingLicenseNo || !ambulanceRegistrationNumber) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Please provide all mandatory driver and ambulance fields.' });
    }

    if (!rtoOfficeId && !rtoCode) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        code: 'RTO_REQUIRED',
        message: 'Selecting your State/UT and Regional Transport Office (RTO) is mandatory during driver registration.'
      });
    }

    const rtoResolved = await resolveOrProvisionSelectedRto(conn, {
      stateCode,
      rtoCode,
      rtoOfficeId
    });

    if (rtoResolved.errorStatus) {
      await conn.rollback();
      return res.status(rtoResolved.errorStatus).json(rtoResolved.errorBody);
    }
    const assignedRto = rtoResolved.office;

    const identity = await resolveOrAttachMobileUser(conn, {
      req,
      email,
      phone,
      password,
      existingPassword,
      targetRole: 'driver'
    });

    if (identity.errorStatus) {
      await conn.rollback();
      return res.status(identity.errorStatus).json(identity.errorBody);
    }

    const userId = identity.userId;

    const driverRes = await conn.query(
      `INSERT INTO drivers (
         user_id, full_name, phone_number, email, driving_license_no, service_area,
         address, city, pincode, emergency_contact_name, emergency_contact_phone, emergency_contact_relation,
         rto_office_id, selected_state_code, selected_state_name, selected_rto_code, selected_rto_name,
         verification_status, is_online
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, 'pending', FALSE)
       RETURNING id`,
      [
        userId,
        fullName.trim(),
        String(phone).trim(),
        identity.email,
        drivingLicenseNo.trim(),
        serviceArea || assignedRto.city || rtoResolved.stateName || 'Local Jurisdiction',
        address || null,
        city || null,
        pincode || null,
        emergencyContactName || null,
        emergencyContactPhone || null,
        emergencyContactRelation || null,
        assignedRto.id,
        rtoResolved.stateCode,
        rtoResolved.stateName,
        rtoResolved.rtoCode,
        rtoResolved.rtoName
      ]
    );
    const driverId = driverRes[0]?.id;

    await conn.query(
      `INSERT INTO driver_rto_assignments
         (driver_id, rto_office_id, is_active, notes, state_code, state_name, rto_code, rto_office_name, directory_source)
       VALUES ($1, $2, TRUE, $3, $4, $5, $6, $7, $8)`,
      [
        driverId,
        assignedRto.id,
        `Driver registered under ${assignedRto.rto_code} (${assignedRto.office_name}, ${rtoResolved.stateName})`,
        rtoResolved.stateCode,
        rtoResolved.stateName,
        rtoResolved.rtoCode,
        rtoResolved.rtoName,
        rtoResolved.directorySource
      ]
    );

    await conn.query(
      'INSERT INTO ambulances (driver_id, registration_number, ambulance_type, identification_details, equipment_details) VALUES ($1, $2, $3, $4, $5)',
      [driverId, ambulanceRegistrationNumber.trim(), ambulanceType || 'Basic Life Support (BLS)', identificationDetails || `Ambulance ${ambulanceRegistrationNumber.trim()}`, equipmentDetails || 'Oxygen, Stretcher, First Aid Kit']
    );

    await conn.query(
      'INSERT INTO driver_locations (driver_id, latitude, longitude) VALUES ($1, 19.0760, 72.8777)',
      [driverId]
    );

    await conn.commit();
    conn.release();

    const tokenUser = {
      id: userId,
      email: identity.email,
      phone: identity.phone,
      role: 'driver',
      roles: identity.roles,
      token_invalid_before: identity.tokenInvalidBefore
    };
    const accessToken = generateAccessToken(tokenUser, 'driver', identity.roles);
    const { rawToken: refreshTokenRaw } = await generateAndStoreRefreshToken(userId);
    const summary = await loadMobileRoleSummaries(query, userId);

    return res.status(201).json({
      success: true,
      message: identity.addedRoleToExistingAccount
        ? 'Driver profile added to your existing account. RTO verification is required before going online.'
        : 'Driver registered. Documents are pending verification before you can receive dispatch.',
      addedRoleToExistingAccount: identity.addedRoleToExistingAccount,
      roleAttached: Boolean(identity.addedRoleToExistingAccount),
      token: accessToken,
      accessToken,
      refreshToken: refreshTokenRaw,
      tokenExpiry: ACCESS_TOKEN_EXPIRY,
      user: {
        id: userId,
        email: identity.email,
        phone: identity.phone,
        role: 'driver',
        activeRole: 'driver',
        roles: identity.roles,
        driverId,
        fullName: fullName.trim(),
        isOnline: false,
        verificationStatus: 'pending',
        rtoOfficeId: assignedRto.id,
        rtoOffice: assignedRto,
        ...summary
      }
    });
  } catch (err) {
    await conn.rollback();
    if (err.code === '55P03' || err.code === '57014') {
      return res.status(409).json({
        success: false,
        code: 'REGISTRATION_LOCK_TIMEOUT',
        message: 'A concurrent registration with these details took too long. Please wait a moment and try again.'
      });
    }
    if (err.code === '23505') {
      const msg =
        err.constraint === 'users_email_key'
          ? 'An account with this email already exists.'
          : err.constraint === 'users_phone_key'
            ? 'An account with this phone number already exists.'
            : 'An ambulance or account with these registration details is already registered.';
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_REGISTRATION',
        message: msg
      });
    }
    console.error('Register driver error:', err);
    return res.status(500).json({ success: false, message: 'Server error registering driver: ' + err.message });
  } finally {
    conn.release();
  }
}

/**
 * Login User (Patient, Driver, RTO Officer, Platform Admin — strict role-verified multi-role auth)
 */
async function login(req, res) {
  try {
    const { loginId, identifier, email, phone, password, targetRole } = req.body;
    const rawIdentifier = String(loginId || identifier || email || phone || '').trim();
    if (!rawIdentifier || !password) {
      return res.status(400).json({ success: false, message: 'Email/Phone and password are required.' });
    }

    const users = await query(
      'SELECT * FROM users WHERE LOWER(email) = LOWER($1) OR phone = $2 LIMIT 1',
      [rawIdentifier, rawIdentifier]
    );
    if (users.length === 0) {
      return res.status(401).json({ success: false, message: 'Invalid credentials. User not found.' });
    }

    const user = users[0];
    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      return res.status(401).json({ success: false, message: 'Invalid credentials.' });
    }

    const activeRoles = await fetchUserActiveRoles(query, user);

    if (!user.is_active) {
      if (PLATFORM_ROLES.includes(targetRole) && !activeRoles.includes('platform_admin')) {
        return res.status(403).json({
          success: false,
          code: 'ROLE_NOT_AUTHORIZED',
          message: 'This account does not have Pattrack Admin access.'
        });
      }
      if (RTO_ROLES.includes(user.role) && (!targetRole || RTO_ROLES.includes(targetRole))) {
        const rtoMeta = await loadProfileForRole(query, user.id, 'rto_officer');
        return res.status(403).json(buildRtoGateResponse(rtoMeta));
      }
      return res.status(403).json({ success: false, code: 'ACCOUNT_INACTIVE', message: 'Account is inactive. Contact support.' });
    }

    let chosenRole = targetRole || null;
    if (chosenRole) {
      if (PLATFORM_ROLES.includes(chosenRole)) {
        if (!activeRoles.includes('platform_admin')) {
          return res.status(403).json({
            success: false,
            code: 'ROLE_NOT_AUTHORIZED',
            message: 'This account does not have Pattrack Platform Administrator access.'
          });
        }
      } else if (RTO_ROLES.includes(chosenRole)) {
        const rtoMeta = await loadProfileForRole(query, user.id, 'rto_officer');
        if (!rtoMeta) {
          return res.status(403).json({ success: false, message: 'RTO Officer profile not found for this account.' });
        }
        if (rtoMeta.approval_status !== 'approved') {
          return res.status(403).json(buildRtoGateResponse(rtoMeta));
        }
      } else if (chosenRole === 'patient' || chosenRole === 'driver') {
        const expectedTable = chosenRole === 'patient' ? 'patients' : 'drivers';
        const profRows = await query(`SELECT id FROM ${expectedTable} WHERE user_id = $1 LIMIT 1`, [user.id]);
        if (!activeRoles.includes(chosenRole) || profRows.length === 0) {
          const label = chosenRole === 'patient' ? 'Patient' : 'Driver';
          return res.status(403).json({
            success: false,
            code: 'ROLE_NOT_REGISTERED',
            availableRoles: activeRoles.filter((r) => r === 'patient' || r === 'driver'),
            message: `No ${label} profile is linked to this account yet. Register or add the ${label} role first.`
          });
        }
      } else if (!activeRoles.includes(chosenRole)) {
        return res.status(403).json({ success: false, code: 'ROLE_NOT_REGISTERED', message: 'Requested role is not active on this account.' });
      }
    } else {
      chosenRole = activeRoles.includes(user.role)
        ? user.role
        : (activeRoles.find((r) => ['patient', 'driver', 'rto_officer', 'platform_admin', 'admin'].includes(r)) || user.role);
    }

    if (RTO_ROLES.includes(chosenRole)) {
      const rtoMeta = await loadProfileForRole(query, user.id, 'rto_officer');
      if (!rtoMeta) {
        return res.status(403).json({ success: false, message: 'RTO Officer profile not configured.' });
      }
      if (rtoMeta.approval_status !== 'approved') {
        return res.status(403).json(buildRtoGateResponse(rtoMeta));
      }
    }

    if (PLATFORM_ROLES.includes(chosenRole)) {
      const padmin = await loadProfileForRole(query, user.id, 'platform_admin');
      if (!padmin || !padmin.is_active) {
        return res.status(403).json({ success: false, message: 'Platform Administrator profile is inactive or missing.' });
      }
    }

    const profile = await loadProfileForRole(query, user.id, chosenRole);
    if ((chosenRole === 'patient' || chosenRole === 'driver') && !profile) {
      return res.status(403).json({ success: false, message: `${chosenRole} profile not found for this account.` });
    }

    const summary = await loadMobileRoleSummaries(query, user.id);
    const accessToken = generateAccessToken(user, chosenRole, activeRoles);
    const { rawToken: refreshTokenRaw, family } = await generateAndStoreRefreshToken(user.id);

    if (typeof req._beforeLoginResponse === 'function') {
      await req._beforeLoginResponse({ user, chosenRole, profile, refreshFamily: family });
    }

    return res.json({
      success: true,
      message: 'Login successful',
      token: accessToken,
      accessToken,
      refreshToken: refreshTokenRaw,
      tokenExpiry: ACCESS_TOKEN_EXPIRY,
      user: {
        id: user.id,
        email: user.email,
        phone: user.phone,
        role: chosenRole,
        activeRole: chosenRole,
        roles: activeRoles,
        patientId: summary.patientId,
        driverId: summary.driverId,
        hasPatientProfile: summary.hasPatientProfile,
        hasDriverProfile: summary.hasDriverProfile,
        driverVerificationStatus: summary.driverVerificationStatus,
        rtoOfficeId: profile?.rto_office_id || null,
        rtoUserId: profile && RTO_ROLES.includes(chosenRole) ? profile.id : null,
        platformAdminId: profile && PLATFORM_ROLES.includes(chosenRole) ? profile.id : null,
        profile
      }
    });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ success: false, message: 'Server error logging in' });
  }
}

/**
 * Refresh Token (preserves activeRole safely across dual-role sessions)
 */
async function refreshToken(req, res) {
  const conn = await getTransactionConnection();
  try {
    const { refreshToken: rawToken, activeRole: requestedActiveRole } = req.body;
    if (!rawToken) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Refresh token is required.' });
    }

    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    const rows = await conn.query(
      'SELECT * FROM refresh_tokens WHERE token_hash = $1 LIMIT 1 FOR UPDATE',
      [tokenHash]
    );

    if (rows.length === 0) {
      await conn.rollback();
      return res.status(401).json({ success: false, message: 'Invalid refresh token.' });
    }

    const storedToken = rows[0];

    if (storedToken.is_revoked) {
      console.warn(`[Security] Refresh token reuse detected! Family: ${storedToken.family_id} User: ${storedToken.user_id}`);
      await conn.query(
        'UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW(), revoke_reason = $1 WHERE family_id = $2',
        ['detected_reuse', storedToken.family_id]
      );
      await conn.commit();
      return res.status(401).json({
        success: false,
        code: 'TOKEN_REUSE_DETECTED',
        message: 'Refresh token reuse detected. Please log in again.'
      });
    }

    if (new Date(storedToken.expires_at) < new Date()) {
      await conn.query(
        "UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW(), revoke_reason = 'expired' WHERE id = $1",
        [storedToken.id]
      );
      await conn.commit();
      return res.status(401).json({
        success: false,
        code: 'REFRESH_TOKEN_EXPIRED',
        message: 'Refresh token expired. Please log in again.'
      });
    }

    const users = await conn.query('SELECT * FROM users WHERE id = $1 AND is_active = TRUE', [storedToken.user_id]);
    if (users.length === 0) {
      await conn.rollback();
      return res.status(401).json({ success: false, message: 'User not found or inactive.' });
    }

    const user = users[0];
    const activeRoles = await fetchUserActiveRoles(
      conn.query.bind(conn),
      user
    );

    const chosenRole = requestedActiveRole && activeRoles.includes(requestedActiveRole)
      ? requestedActiveRole
      : (activeRoles.includes(user.role) ? user.role : activeRoles[0]);

    if (RTO_ROLES.includes(chosenRole)) {
      const rtoCheck = await conn.query('SELECT approval_status FROM rto_users WHERE user_id = $1 LIMIT 1', [user.id]);
      if (rtoCheck.length === 0 || rtoCheck[0].approval_status !== 'approved') {
        await conn.query(
          'UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW(), revoke_reason = $1 WHERE family_id = $2',
          ['rto_not_approved', storedToken.family_id]
        );
        await conn.commit();
        return res.status(403).json({ success: false, message: 'RTO account is no longer approved.' });
      }
    }

    await conn.query(
      "UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW(), revoke_reason = 'rotated' WHERE id = $1",
      [storedToken.id]
    );

    const newRawToken = crypto.randomBytes(48).toString('hex');
    const newTokenHash = crypto.createHash('sha256').update(newRawToken).digest('hex');
    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + REFRESH_TOKEN_EXPIRY_DAYS);

    await conn.query(
      'INSERT INTO refresh_tokens (user_id, token_hash, family_id, expires_at) VALUES ($1, $2, $3, $4)',
      [storedToken.user_id, newTokenHash, storedToken.family_id, expiresAt]
    );

    await conn.commit();

    const newAccessToken = generateAccessToken(user, chosenRole, activeRoles);

    return res.json({
      success: true,
      message: 'Token refreshed successfully.',
      token: newAccessToken,
      accessToken: newAccessToken,
      refreshToken: newRawToken,
      activeRole: chosenRole,
      roles: activeRoles,
      tokenExpiry: ACCESS_TOKEN_EXPIRY
    });
  } catch (err) {
    await conn.rollback();
    console.error('Refresh token error:', err);
    return res.status(500).json({ success: false, message: 'Server error refreshing token.' });
  } finally {
    conn.release();
  }
}

/** Upgrade Session to Refresh Token Rotation (preserving activeRole) */
async function upgradeSession(req, res) {
  try {
    const user = req.user;
    const rows = await query('SELECT id, email, phone, role, token_invalid_before FROM users WHERE id = $1', [user.id]);
    const dbUser = rows[0] || user;
    const activeRoles = user.roles || [user.role];
    const accessToken = generateAccessToken(dbUser, user.role, activeRoles);
    const { rawToken: refreshTokenRaw } = await generateAndStoreRefreshToken(user.id);

    return res.json({
      success: true,
      message: 'Session upgraded to refresh-token rotation.',
      token: accessToken,
      accessToken,
      refreshToken: refreshTokenRaw,
      activeRole: user.role,
      roles: activeRoles,
      tokenExpiry: ACCESS_TOKEN_EXPIRY
    });
  } catch (err) {
    console.error('Upgrade session error:', err);
    return res.status(500).json({ success: false, message: 'Server error upgrading session.' });
  }
}

/**
 * Switch Active Mobile Role for a Dual-Role User (e.g. Patient <-> Driver)
 * Re-validates DB role ownership before issuing a newly scoped JWT.
 */
async function switchRole(req, res) {
  try {
    const { targetRole } = req.body;
    if (!targetRole || !['patient', 'driver'].includes(targetRole)) {
      return res.status(400).json({ success: false, message: 'targetRole must be patient or driver.' });
    }

    const users = await query('SELECT * FROM users WHERE id = $1 AND is_active = TRUE LIMIT 1', [req.user.id]);
    if (users.length === 0) {
      return res.status(401).json({ success: false, message: 'Account not found or inactive.' });
    }
    const user = users[0];
    const activeRoles = await fetchUserActiveRoles(query, user);

    const profile = await loadProfileForRole(query, user.id, targetRole);
    if (!activeRoles.includes(targetRole) || !profile) {
      return res.status(403).json({
        success: false,
        code: 'ROLE_NOT_REGISTERED',
        message: `You do not have an active ${targetRole} profile on this account yet.`
      });
    }

    const summary = await loadMobileRoleSummaries(query, user.id);
    const accessToken = generateAccessToken(user, targetRole, activeRoles);
    const { rawToken: refreshTokenRaw } = await generateAndStoreRefreshToken(user.id);

    return res.json({
      success: true,
      message: `Switched active workspace to ${targetRole === 'patient' ? 'Patient' : 'Ambulance Driver'}.`,
      token: accessToken,
      accessToken,
      refreshToken: refreshTokenRaw,
      tokenExpiry: ACCESS_TOKEN_EXPIRY,
      user: {
        id: user.id,
        email: user.email,
        phone: user.phone,
        role: targetRole,
        activeRole: targetRole,
        roles: activeRoles,
        patientId: summary.patientId,
        driverId: summary.driverId,
        hasPatientProfile: summary.hasPatientProfile,
        hasDriverProfile: summary.hasDriverProfile,
        driverVerificationStatus: summary.driverVerificationStatus,
        rtoOfficeId: profile?.rto_office_id || null,
        profile
      }
    });
  } catch (err) {
    console.error('Switch role error:', err);
    return res.status(500).json({ success: false, message: 'Server error switching account role.' });
  }
}

/**
 * Authenticated Password Change — revokes prior tokens via token_invalid_before + refresh token table
 * and returns fresh tokens for the current active role.
 */
async function changePassword(req, res) {
  const conn = await getTransactionConnection();
  try {
    const { currentPassword, newPassword } = req.body;
    if (!currentPassword || !newPassword) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Current password and new password are required.' });
    }
    if (String(newPassword).length < 8) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'New password must be at least 8 characters long.' });
    }
    if (currentPassword === newPassword) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'New password must be different from your current password.' });
    }

    const users = await conn.query('SELECT * FROM users WHERE id = $1 FOR UPDATE', [req.user.id]);
    if (users.length === 0 || !users[0].is_active) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Account not found or inactive.' });
    }

    const user = users[0];
    const matches = await bcrypt.compare(currentPassword, user.password_hash);
    if (!matches) {
      await conn.rollback();
      return res.status(401).json({ success: false, message: 'Current password is incorrect.' });
    }

    const salt = await bcrypt.genSalt(12);
    const nextHash = await bcrypt.hash(newPassword, salt);

    await conn.query(
      `UPDATE users
       SET password_hash = $1,
           token_invalid_before = GREATEST(
             NOW(),
             to_timestamp(COALESCE($2::double precision, 0)),
             COALESCE(token_invalid_before + INTERVAL '1 second', NOW())
           ),
           updated_at = NOW()
       WHERE id = $3`,
      [nextHash, Number(req.user.tokenIat) || 0, user.id]
    );
    await conn.query(
      'UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW(), revoke_reason = $1 WHERE user_id = $2 AND is_revoked = FALSE',
      ['password_changed', user.id]
    );
    await conn.commit();

    const updatedRows = await query('SELECT id, email, phone, role, token_invalid_before FROM users WHERE id = $1', [user.id]);
    const updatedUser = updatedRows[0] || { ...user, token_invalid_before: new Date() };
    const activeRoles = req.user.roles || [req.user.role];
    const accessToken = generateAccessToken(updatedUser, req.user.role, activeRoles);
    const { rawToken: refreshTokenRaw } = await generateAndStoreRefreshToken(user.id);

    return res.json({
      success: true,
      message: 'Password updated successfully. Other active sessions have been signed out.',
      token: accessToken,
      accessToken,
      refreshToken: refreshTokenRaw,
      tokenExpiry: ACCESS_TOKEN_EXPIRY
    });
  } catch (err) {
    await conn.rollback();
    console.error('Change password error:', err);
    return res.status(500).json({ success: false, message: 'Server error changing password.' });
  } finally {
    conn.release();
  }
}

/**
 * Logout — revokes refresh tokens AND sets users.token_invalid_before = NOW() so access tokens
 * stop authenticating immediately while preserving all user/profile/emergency data intact.
 */
async function logout(req, res) {
  try {
    const { refreshToken: rawToken, allDevices = true } = req.body || {};
    const bearerIdentity = await tryResolveBearerIdentity(req);
    let resolvedUserId = bearerIdentity ? bearerIdentity.userId : null;
    const callerIat = bearerIdentity ? bearerIdentity.tokenIat : 0;

    if (rawToken) {
      const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      const rows = await query('SELECT user_id, family_id FROM refresh_tokens WHERE token_hash = $1 LIMIT 1', [tokenHash]);
      if (rows.length > 0) {
        if (!resolvedUserId) resolvedUserId = rows[0].user_id;
        await revokeTokenFamily(rows[0].family_id, 'logout');
      }
    }

    if (resolvedUserId) {
      if (allDevices) {
        await query(
          'UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW(), revoke_reason = $1 WHERE user_id = $2 AND is_revoked = FALSE',
          ['logout', resolvedUserId]
        );
      }
      await query(
        `UPDATE users
         SET token_invalid_before = GREATEST(
               NOW(),
               to_timestamp(COALESCE($1::double precision, 0)),
               COALESCE(token_invalid_before + INTERVAL '1 second', NOW())
             ),
             fcm_token = NULL,
             updated_at = NOW()
         WHERE id = $2`,
        [callerIat, resolvedUserId]
      );
      try {
        const socketService = require('../services/socketService');
        if (typeof socketService.revokeUserSockets === 'function') {
          await socketService.revokeUserSockets(resolvedUserId, 'USER_LOGOUT');
        }
      } catch (_) {}
    }

    return res.json({ success: true, message: 'Logged out successfully.' });
  } catch (err) {
    console.error('Logout error:', err);
    return res.status(500).json({ success: false, message: 'Server error during logout.' });
  }
}

/**
 * Get Current User Profile (Persistent Session Check)
 */
async function getMe(req, res) {
  try {
    const user = req.user;
    let fullProfile = null;

    if (user.role === 'patient') {
      const patients = await query('SELECT * FROM patients WHERE user_id = $1', [user.id]);
      if (patients.length > 0) {
        const patient = patients[0];
        const contacts = await query('SELECT * FROM emergency_contacts WHERE patient_id = $1 ORDER BY is_primary DESC, id ASC', [patient.id]);
        const medical = await query('SELECT * FROM medical_records WHERE patient_id = $1', [patient.id]);
        const addresses = await query('SELECT * FROM patient_addresses WHERE patient_id = $1', [patient.id]);
        fullProfile = { ...patient, contacts, medical: medical.length > 0 ? medical[0] : null, address: addresses.length > 0 ? addresses[0] : null };
      }
    } else if (user.role === 'driver') {
      fullProfile = await loadProfileForRole(query, user.id, 'driver');
    } else if (RTO_ROLES.includes(user.role)) {
      if (user.rtoApprovalStatus !== 'approved') {
        return res.status(403).json({
          success: false,
          code: `RTO_ACCOUNT_${String(user.rtoApprovalStatus || 'pending').toUpperCase()}`,
          approvalStatus: user.rtoApprovalStatus || 'pending',
          message: 'RTO Officer account is not approved.'
        });
      }
      fullProfile = await loadProfileForRole(query, user.id, 'rto_officer');
    } else if (PLATFORM_ROLES.includes(user.role)) {
      fullProfile = await loadProfileForRole(query, user.id, 'platform_admin');
    }

    const summary = await loadMobileRoleSummaries(query, user.id);

    return res.json({
      success: true,
      user: {
        id: user.id,
        email: user.email,
        phone: user.phone,
        role: user.role,
        activeRole: user.role,
        roles: user.roles || [user.role],
        patientId: summary.patientId,
        driverId: summary.driverId,
        hasPatientProfile: summary.hasPatientProfile,
        hasDriverProfile: summary.hasDriverProfile,
        driverVerificationStatus: summary.driverVerificationStatus,
        rtoOfficeId: user.rtoOfficeId || fullProfile?.rto_office_id || null,
        rtoUserId: user.rtoUserId || null,
        platformAdminId: user.platformAdminId || null,
        profile: fullProfile
      }
    });
  } catch (err) {
    console.error('Get me error:', err);
    return res.status(500).json({ success: false, message: 'Server error fetching profile' });
  }
}

/**
 * Verified RTO master registry list for driver registration & portal login/signup
 */
async function listVerifiedRtoOffices(req, res) {
  try {
    const offices = await query(
      `SELECT id, rto_code, office_name, city, district, state, state_code,
              directory_source, directory_verification_status, address, latitude, longitude, is_verified
       FROM rto_offices
       WHERE is_active = TRUE AND is_verified = TRUE
       ORDER BY state ASC, rto_code ASC`
    );
    return res.json({ success: true, count: offices.length, offices });
  } catch (err) {
    console.error('List RTO offices error:', err);
    return res.status(500).json({ success: false, message: 'Server error retrieving RTO master list.' });
  }
}

/** Save / clear Expo or FCM push token */
async function updatePushToken(req, res) {
  try {
    const pushToken = (req.body.pushToken || req.body.fcmToken || '').trim();
    if (!pushToken) {
      return res.status(400).json({ success: false, message: 'pushToken is required.' });
    }
    await query('UPDATE users SET fcm_token = $1, updated_at = NOW() WHERE id = $2', [pushToken.slice(0, 255), req.user.id]);
    return res.json({ success: true, message: 'Push token registered successfully.' });
  } catch (err) {
    console.error('Update push token error:', err);
    return res.status(500).json({ success: false, message: 'Server error registering push token.' });
  }
}

module.exports = {
  ACCESS_TOKEN_EXPIRY,
  buildRtoGateResponse,
  generateAccessToken,
  generateAndStoreRefreshToken,
  revokeTokenFamily,
  calculateAge,
  registerPatient,
  registerDriver,
  login,
  refreshToken,
  upgradeSession,
  switchRole,
  changePassword,
  logout,
  getMe,
  listVerifiedRtoOffices,
  updatePushToken
};
