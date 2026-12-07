const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { query, getTransactionConnection } = require('../config/db');
const {
  login: coreLogin,
  generateAccessToken,
  generateAndStoreRefreshToken,
  ACCESS_TOKEN_EXPIRY
} = require('./authController');
const { writeRtoAuditLog, sendVerificationFileResponse, validateStrongPassword } = require('./rtoController');
const { revokeUserSockets } = require('../services/socketService');
const { sendRtoApplicationDecisionEmail } = require('../services/emailService');
const {
  normalizeStateCode,
  normalizeRtoCode,
  extractRtoCodePrefix
} = require('../services/rtoDirectoryService');

const VALID_PLATFORM_DECISIONS = ['approve', 'reject', 'request_resubmission', 'suspend', 'reactivate'];
const VALID_DOC_REVIEW_STATUSES = ['verified', 'rejected', 'resubmission_requested'];

const FORBIDDEN_ADMIN_REGISTER_FIELDS = [
  'role',
  'roles',
  'targetRole',
  'grantedRole',
  'granted_role',
  'assignedRole',
  'assigned_role',
  'isActive',
  'is_active',
  'isOfficeAdmin',
  'is_office_admin',
  'createdSource',
  'created_source',
  'platformAdminId',
  'approvedByUserId',
  'approved_by_user_id'
];

async function writePlatformAuditLog({
  platformAdminId = null,
  actorUserId = null,
  action,
  targetType = null,
  targetId = null,
  rtoOfficeId = null,
  details = null,
  metadata = null,
  ip = null
}) {
  try {
    await query(
      `INSERT INTO platform_admin_audit_logs
         (platform_admin_id, actor_user_id, action, target_type, target_id, rto_office_id, details, metadata, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      [
        platformAdminId,
        actorUserId,
        action,
        targetType,
        targetId,
        rtoOfficeId,
        details,
        metadata ? JSON.stringify(metadata) : null,
        ip ? String(ip).slice(0, 64) : null
      ]
    );
  } catch (err) {
    console.warn('[Platform Audit] Log write failed:', err.message);
  }
}

async function recordPlatformSession(queryFn, { platformAdminId, userId, refreshFamilyId = null, req }) {
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 30);
  await queryFn(
    `INSERT INTO platform_admin_sessions
       (platform_admin_id, user_id, refresh_family_id, ip_address, user_agent, is_active, expires_at)
     VALUES ($1, $2, $3, $4, $5, TRUE, $6)`,
    [
      platformAdminId,
      userId,
      refreshFamilyId,
      req?.ip ? String(req.ip).slice(0, 64) : null,
      req?.headers?.['user-agent'] ? String(req.headers['user-agent']).slice(0, 250) : null,
      expiresAt
    ]
  );
}

/**
 * Reports only whether an initial Super Admin already exists.
 * Never exposes admin identity, count, or emails to unauthenticated callers.
 */
async function getPlatformSetupStatus(req, res) {
  try {
    const rows = await query(
      `SELECT
         (SELECT COUNT(*)::int FROM platform_admins) AS pa_count,
         (SELECT COUNT(*)::int FROM users WHERE role = 'platform_admin') AS user_admin_count`
    );
    const adminExists =
      Number(rows[0]?.pa_count || 0) > 0 || Number(rows[0]?.user_admin_count || 0) > 0;
    return res.json({
      success: true,
      adminExists,
      allowInitialSetup: !adminExists
    });
  } catch (err) {
    console.error('Platform Setup Status Error:', err);
    return res.status(500).json({ success: false, message: 'Server error checking admin setup status.' });
  }
}

/**
 * One-time secure Initial Super Admin registration.
 * Allowed ONLY when zero Platform Admins exist in the system; permanently locked afterward.
 * Never permits ordinary RTO Officers, Drivers, or Patients to become Admins.
 */
async function registerInitialPlatformAdmin(req, res) {
  const body = req.body || {};

  const tamperedFields = FORBIDDEN_ADMIN_REGISTER_FIELDS.filter(
    (field) => body[field] !== undefined && body[field] !== null && String(body[field]).trim() !== ''
  );
  if (tamperedFields.length > 0) {
    return res.status(403).json({
      success: false,
      code: 'PUBLIC_PRIVILEGE_ESCALATION_BLOCKED',
      message: 'Forbidden: Role or privilege attributes cannot be supplied in Admin registration.'
    });
  }

  const fullName = String(body.fullName || '').trim();
  const email = String(body.email || '').trim().toLowerCase();
  const phone = String(body.phone || '').trim();
  const password = String(body.password || '');

  if (!fullName || !email || !phone || !password) {
    return res.status(400).json({
      success: false,
      message: 'Full name, official email, phone number, and password are required.'
    });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ success: false, message: 'Please provide a valid administrator email address.' });
  }
  if (!/^[+\d][\d\s-]{6,18}$/.test(phone)) {
    return res.status(400).json({ success: false, message: 'Please provide a valid phone number.' });
  }
  const pwError = validateStrongPassword(password);
  if (pwError) {
    return res.status(400).json({ success: false, message: pwError });
  }

  const conn = await getTransactionConnection();
  try {
    await conn.query("SELECT pg_advisory_xact_lock(hashtext('pattrack_initial_platform_admin_setup'))");

    const existingAdmins = await conn.query('SELECT id FROM platform_admins LIMIT 1 FOR UPDATE');
    const existingAdminUsers = await conn.query("SELECT id FROM users WHERE role = 'platform_admin' LIMIT 1 FOR UPDATE");
    if (existingAdmins.length > 0 || existingAdminUsers.length > 0) {
      await conn.rollback();
      return res.status(403).json({
        success: false,
        code: 'INITIAL_ADMIN_ALREADY_EXISTS',
        message: 'Initial Super Admin is already configured. Unrestricted public admin registration is disabled.'
      });
    }

    const dupUsers = await conn.query(
      'SELECT id, role FROM users WHERE LOWER(email) = $1 OR phone = $2 LIMIT 1',
      [email, phone]
    );
    if (dupUsers.length > 0) {
      await conn.rollback();
      return res.status(403).json({
        success: false,
        code: 'ROLE_ESCALATION_FORBIDDEN',
        message: 'Existing Driver, Patient, or RTO Officer accounts cannot register as Pattrack Admin.'
      });
    }

    const salt = await bcrypt.genSalt(12);
    const passwordHash = await bcrypt.hash(password, salt);

    const uRes = await conn.query(
      `INSERT INTO users (email, phone, password_hash, role, is_active, last_login_at)
       VALUES ($1, $2, $3, 'platform_admin', TRUE, NOW())
       RETURNING id, email, phone, role, token_invalid_before`,
      [email, phone, passwordHash]
    );
    const createdUser = uRes[0];

    await conn.query(
      `INSERT INTO user_roles (user_id, role, is_active, granted_by_user_id)
       VALUES ($1, 'platform_admin', TRUE, $2)`,
      [createdUser.id, createdUser.id]
    );

    const paRes = await conn.query(
      `INSERT INTO platform_admins (user_id, full_name, title, is_active, created_source)
       VALUES ($1, $2, 'Pattrack Super Administrator', TRUE, 'portal_initial_setup')
       RETURNING id, user_id, full_name, title, is_active, created_source, created_at`,
      [createdUser.id, fullName]
    );
    const platformAdmin = paRes[0];

    const ipAddr = req.ip ? String(req.ip).slice(0, 64) : null;
    await conn.query(
      `INSERT INTO platform_admin_audit_logs
         (platform_admin_id, actor_user_id, action, target_type, target_id, details, ip_address)
       VALUES ($1, $2, 'initial_super_admin_registered', 'platform_admin', $3, $4, $5)`,
      [
        platformAdmin.id,
        createdUser.id,
        platformAdmin.id,
        `One-time Initial Super Admin created via portal setup (${email})`,
        ipAddr
      ]
    );

    await conn.query(
      `INSERT INTO rto_access_logs (user_id, action, target_type, target_id, authorized, details, ip_address)
       VALUES ($1, 'initial_super_admin_registered', 'platform_admin', $2, TRUE, $3, $4)`,
      [
        createdUser.id,
        platformAdmin.id,
        `One-time Initial Super Admin registered directly (${email})`,
        ipAddr
      ]
    );

    await conn.commit();
    conn.release();

    const accessToken = generateAccessToken(createdUser, 'platform_admin', ['platform_admin']);
    const { rawToken: refreshTokenRaw, family } = await generateAndStoreRefreshToken(createdUser.id);
    await recordPlatformSession(query, {
      platformAdminId: platformAdmin.id,
      userId: createdUser.id,
      refreshFamilyId: family,
      req
    }).catch(() => {});

    return res.status(201).json({
      success: true,
      message: 'Initial Super Admin created. Signed in directly.',
      token: accessToken,
      accessToken,
      refreshToken: refreshTokenRaw,
      tokenExpiry: ACCESS_TOKEN_EXPIRY || '15m',
      user: {
        id: createdUser.id,
        email: createdUser.email,
        phone: createdUser.phone,
        role: 'platform_admin',
        activeRole: 'platform_admin',
        roles: ['platform_admin'],
        platformAdminId: platformAdmin.id,
        profile: platformAdmin
      }
    });
  } catch (err) {
    await conn.rollback();
    if (err.code === '23505') {
      return res.status(403).json({
        success: false,
        code: 'INITIAL_ADMIN_ALREADY_EXISTS',
        message: 'Admin account or contact details already registered.'
      });
    }
    console.error('Register Initial Platform Admin Error:', err);
    return res.status(500).json({ success: false, message: 'Server error creating initial Super Admin.' });
  } finally {
    conn.release();
  }
}

/** Direct Platform Admin login — rejects non-platform_admin accounts with 403 and records session audit. */
async function loginPlatformAdmin(req, res) {
  req.body = { ...(req.body || {}), targetRole: 'platform_admin' };
  req._beforeLoginResponse = async ({ user, profile, refreshFamily }) => {
    await query('UPDATE users SET last_login_at = NOW() WHERE id = $1', [user.id]).catch(() => {});
    if (profile?.id) {
      await recordPlatformSession(query, {
        platformAdminId: profile.id,
        userId: user.id,
        refreshFamilyId: refreshFamily || null,
        req
      }).catch(() => {});
      await writePlatformAuditLog({
        platformAdminId: profile.id,
        actorUserId: user.id,
        action: 'platform_admin_login',
        targetType: 'platform_admin',
        targetId: profile.id,
        details: `Super Admin ${user.email} signed in directly`,
        ip: req.ip
      });
    }
  };
  return coreLogin(req, res);
}

/** Platform-wide overview: RTO offices, officer application queue stats, and operational counts. */
async function getPlatformOverview(req, res) {
  try {
    const offices = await query(
      `SELECT ro.id, ro.rto_code, ro.office_name, ro.city, ro.district, ro.state, ro.state_code, ro.address,
              ro.contact_phone, ro.official_email, ro.latitude, ro.longitude, ro.is_active, ro.is_verified,
              ro.directory_source, ro.directory_verification_status, ro.directory_last_checked_at,
              COUNT(DISTINCT CASE WHEN ru.approval_status = 'approved' AND u.is_active = TRUE THEN ru.id END)::int AS approved_officer_count,
              COUNT(DISTINCT CASE WHEN ru.approval_status = 'pending' THEN ru.id END)::int AS pending_application_count,
              COUNT(DISTINCT CASE WHEN ru.approval_status = 'rejected' THEN ru.id END)::int AS rejected_application_count,
              COUNT(DISTINCT CASE WHEN ru.approval_status = 'resubmission_requested' THEN ru.id END)::int AS resubmission_count
       FROM rto_offices ro
       LEFT JOIN rto_users ru ON ro.id = ru.rto_office_id
       LEFT JOIN users u ON ru.user_id = u.id
       GROUP BY ro.id
       ORDER BY ro.rto_code ASC`
    );

    const statsRows = await query(
      `SELECT
         (SELECT COUNT(*)::int FROM rto_users) AS total_officers,
         (SELECT COUNT(*)::int FROM rto_users WHERE approval_status = 'pending') AS pending_officers,
         (SELECT COUNT(*)::int FROM rto_users WHERE approval_status = 'resubmission_requested') AS resubmission_officers,
         (SELECT COUNT(*)::int FROM rto_users WHERE approval_status = 'approved') AS approved_officers,
         (SELECT COUNT(*)::int FROM rto_users WHERE approval_status = 'rejected') AS rejected_officers,
         (SELECT COUNT(*)::int FROM rto_users WHERE approval_status = 'suspended') AS suspended_officers,
         (SELECT COUNT(*)::int FROM drivers WHERE verification_status = 'verified') AS verified_drivers,
         (SELECT COUNT(*)::int FROM drivers WHERE verification_status = 'pending') AS pending_drivers,
         (SELECT COUNT(*)::int FROM emergency_requests WHERE status IN ('pending','searching','accepted','arrived','picked_up','hospital_selected')) AS active_emergencies`
    );

    return res.json({
      success: true,
      platformAdmin: {
        id: req.user.platformAdminId,
        userId: req.user.id,
        fullName: req.user.platformAdminName,
        title: req.user.platformAdminTitle,
        email: req.user.email
      },
      summary: {
        totalOffices: offices.length,
        ...(statsRows[0] || {})
      },
      offices
    });
  } catch (err) {
    console.error('Platform Overview Error:', err);
    return res.status(500).json({ success: false, message: 'Server error loading platform overview.' });
  }
}

/** Add a verified RTO Office so Super Admin can onboard new districts cleanly. */
async function createOrVerifyRtoOffice(req, res) {
  try {
    const {
      rtoCode,
      officeName,
      city,
      district,
      state,
      stateCode,
      address,
      contactPhone,
      officialEmail,
      latitude,
      longitude
    } = req.body || {};

    const cleanCode = normalizeRtoCode(rtoCode);
    const cleanName = String(officeName || '').trim();
    const cleanCity = String(city || '').trim();
    const cleanAddress = String(address || '').trim();
    const stateMeta = normalizeStateCode(stateCode || state || extractRtoCodePrefix(cleanCode));

    if (!cleanCode || !cleanName || !cleanCity || !stateMeta || !cleanAddress) {
      return res.status(400).json({
        success: false,
        message: 'rtoCode, officeName, city, valid State/UT, and address are required.'
      });
    }

    const prefix = extractRtoCodePrefix(cleanCode);
    if (!prefix || !stateMeta.acceptedPrefixes.includes(prefix)) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_STATE_RTO_COMBINATION',
        message: `RTO code "${cleanCode}" does not match selected state ${stateMeta.stateName} (${stateMeta.stateCode}).`
      });
    }

    const existing = await query('SELECT id FROM rto_offices WHERE UPPER(rto_code) = $1 LIMIT 1', [cleanCode]);
    if (existing.length > 0) {
      return res.status(409).json({
        success: false,
        message: `RTO office with code "${cleanCode}" already exists.`
      });
    }

    const resInsert = await query(
      `INSERT INTO rto_offices
         (rto_code, office_name, city, district, state, state_code,
          directory_source, directory_verification_status, directory_last_checked_at,
          address, contact_phone, official_email, latitude, longitude, is_verified, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, 'platform_admin_manual', 'verified_in_pattrack', NOW(), $7, $8, $9, $10, $11, TRUE, TRUE)
       RETURNING id`,
      [
        cleanCode,
        cleanName,
        cleanCity,
        district ? String(district).trim() : cleanCity,
        stateMeta.stateName,
        stateMeta.stateCode,
        cleanAddress,
        contactPhone ? String(contactPhone).trim() : null,
        officialEmail ? String(officialEmail).trim().toLowerCase() : null,
        latitude != null && latitude !== '' ? Number(latitude) : null,
        longitude != null && longitude !== '' ? Number(longitude) : null
      ]
    );

    const officeId = resInsert[0]?.id;
    const details = `Admin created RTO Office ${cleanCode} — ${cleanName}`;
    await Promise.all([
      writePlatformAuditLog({
        platformAdminId: req.user.platformAdminId,
        actorUserId: req.user.id,
        action: 'platform_rto_office_created',
        targetType: 'rto_office',
        targetId: officeId,
        rtoOfficeId: officeId,
        details,
        ip: req.ip
      }),
      writeRtoAuditLog({
        rtoOfficeId: officeId,
        rtoUserId: null,
        userId: req.user.id,
        action: 'platform_rto_office_created',
        targetType: 'rto_office',
        targetId: officeId,
        authorized: 1,
        details,
        ip: req.ip
      })
    ]);

    const rows = await query('SELECT * FROM rto_offices WHERE id = $1 LIMIT 1', [officeId]);
    return res.status(201).json({
      success: true,
      message: `RTO office ${cleanCode} registered and verified.`,
      office: rows[0]
    });
  } catch (err) {
    console.error('Create RTO Office Error:', err);
    return res.status(500).json({ success: false, message: 'Server error creating RTO office.' });
  }
}

/** Lists all RTO officer registration requests and previously processed officers across all RTO offices. */
async function listOfficerApplications(req, res) {
  try {
    const statusFilter = String(req.query.status || 'all').trim();
    const officeFilter = req.query.rtoOfficeId ? parseInt(req.query.rtoOfficeId, 10) : null;
    const stateFilterRaw = String(req.query.stateCode || '').trim();
    const stateFilterMeta = stateFilterRaw && stateFilterRaw !== 'all' ? normalizeStateCode(stateFilterRaw) : null;

    const whereClauses = [];
    const params = [];

    if (statusFilter && statusFilter !== 'all') {
      params.push(statusFilter);
      whereClauses.push(`ru.approval_status = $${params.length}`);
    }
    if (officeFilter && Number.isFinite(officeFilter)) {
      params.push(officeFilter);
      whereClauses.push(`ru.rto_office_id = $${params.length}`);
    }
    if (stateFilterMeta) {
      params.push(stateFilterMeta.stateCode);
      whereClauses.push(`UPPER(COALESCE(ro.state_code, ru.selected_state_code, '')) = $${params.length}`);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const applications = await query(
      `SELECT ru.id, ru.user_id, ru.application_ref, ru.rto_office_id, ru.full_name,
              ru.designation, ru.department, ru.badge_number,
              ru.approval_status, ru.registration_source, ru.rejection_reason,
              ru.resubmission_reason, ru.resubmission_requested_at, ru.suspension_reason,
              ru.review_notes, ru.verification_notes, ru.approved_at, ru.suspended_at,
              ru.selected_state_code, ru.selected_state_name, ru.selected_rto_code, ru.selected_rto_name, ru.selected_rto_source,
              ru.created_at, ru.updated_at,
              u.email, u.phone, u.is_active,
              COALESCE(ro.rto_code, ru.selected_rto_code) AS rto_code,
              COALESCE(ro.office_name, ru.selected_rto_name) AS rto_office_name,
              ro.city AS rto_city,
              COALESCE(ro.state, ru.selected_state_name) AS rto_state,
              COALESCE(ro.state_code, ru.selected_state_code) AS rto_state_code,
              ro.is_verified AS rto_office_verified,
              ro.directory_source AS rto_directory_source,
              ro.directory_source_url AS rto_directory_source_url,
              ro.directory_verification_status AS rto_directory_verification_status,
              approver.email AS approved_by_email,
              reviewer.email AS reviewed_by_platform_email
       FROM rto_users ru
       JOIN users u ON ru.user_id = u.id
       JOIN rto_offices ro ON ru.rto_office_id = ro.id
       LEFT JOIN users approver ON ru.approved_by_user_id = approver.id
       LEFT JOIN users reviewer ON ru.reviewed_by_platform_user_id = reviewer.id
       ${whereSql}
       ORDER BY CASE ru.approval_status
         WHEN 'pending' THEN 1
         WHEN 'resubmission_requested' THEN 2
         WHEN 'approved' THEN 3
         WHEN 'rejected' THEN 4
         WHEN 'suspended' THEN 5
         ELSE 6
       END, ru.id DESC`,
      params
    );

    const rtoUserIds = applications.map((a) => a.id);
    const docsByOfficer = {};
    if (rtoUserIds.length > 0) {
      const docs = await query(
        `SELECT id, rto_user_id, rto_office_id, document_type, file_name, file_size_bytes, mime_type,
                verification_status, rejection_reason, review_notes, reviewed_at, created_at
         FROM rto_verification_documents
         WHERE rto_user_id = ANY($1::int[])
         ORDER BY id DESC`,
        [rtoUserIds]
      );
      docs.forEach((doc) => {
        if (!docsByOfficer[doc.rto_user_id]) docsByOfficer[doc.rto_user_id] = [];
        docsByOfficer[doc.rto_user_id].push(doc);
      });
    }

    return res.json({
      success: true,
      count: applications.length,
      applications: applications.map((a) => ({
        ...a,
        documents: docsByOfficer[a.id] || []
      }))
    });
  } catch (err) {
    console.error('Platform List Applications Error:', err);
    return res.status(500).json({ success: false, message: 'Server error loading RTO officer applications.' });
  }
}

/** Securely serves any uploaded officer credential document for Admin inspection. */
async function servePlatformVerificationDocument(req, res) {
  try {
    const docId = parseInt(req.params.docId, 10);
    const rows = await query(
      `SELECT rvd.*, ru.user_id, ru.rto_office_id, ru.application_ref
       FROM rto_verification_documents rvd
       JOIN rto_users ru ON rvd.rto_user_id = ru.id
       WHERE rvd.id = $1 LIMIT 1`,
      [docId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Verification document not found.' });
    }
    const doc = rows[0];
    const details = `Admin inspected officer document #${docId} (${doc.document_type})`;

    await Promise.all([
      writePlatformAuditLog({
        platformAdminId: req.user.platformAdminId,
        actorUserId: req.user.id,
        action: 'platform_officer_doc_viewed',
        targetType: 'rto_verification_document',
        targetId: docId,
        rtoOfficeId: doc.rto_office_id,
        details,
        ip: req.ip
      }),
      writeRtoAuditLog({
        rtoOfficeId: doc.rto_office_id,
        rtoUserId: doc.rto_user_id,
        userId: req.user.id,
        action: 'platform_officer_doc_viewed',
        targetType: 'rto_verification_document',
        targetId: docId,
        authorized: 1,
        details,
        ip: req.ip
      })
    ]);

    return sendVerificationFileResponse(res, doc, req);
  } catch (err) {
    console.error('Platform Serve Doc Error:', err);
    return res.status(500).json({ success: false, message: 'Server error serving officer verification document.' });
  }
}

/** Allows Admin to mark an individual uploaded officer document verified, rejected, or needing resubmission. */
async function reviewSingleVerificationDocument(req, res) {
  try {
    const docId = parseInt(req.params.docId, 10);
    const { status, reason, reviewNotes } = req.body || {};

    if (!VALID_DOC_REVIEW_STATUSES.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `status must be one of: ${VALID_DOC_REVIEW_STATUSES.join(', ')}`
      });
    }

    const cleanReason = reason ? String(reason).trim() : null;
    const cleanNotes = reviewNotes ? String(reviewNotes).trim() : null;
    if ((status === 'rejected' || status === 'resubmission_requested') && !cleanReason) {
      return res.status(400).json({
        success: false,
        message: 'A reason is required when marking a document rejected or requesting resubmission.'
      });
    }

    const docs = await query(
      'SELECT id, rto_user_id, rto_office_id, document_type FROM rto_verification_documents WHERE id = $1 LIMIT 1',
      [docId]
    );
    if (docs.length === 0) {
      return res.status(404).json({ success: false, message: 'Document not found.' });
    }
    const doc = docs[0];

    await query(
      `UPDATE rto_verification_documents
       SET verification_status = $1, rejection_reason = $2, review_notes = $3,
           reviewed_by_user_id = $4, reviewed_at = NOW()
       WHERE id = $5`,
      [status, cleanReason, cleanNotes, req.user.id, docId]
    );

    const details = `Document #${docId} (${doc.document_type}) marked ${status}${cleanReason ? `: ${cleanReason}` : ''}`;
    await Promise.all([
      writePlatformAuditLog({
        platformAdminId: req.user.platformAdminId,
        actorUserId: req.user.id,
        action: `platform_officer_doc_${status}`,
        targetType: 'rto_verification_document',
        targetId: docId,
        rtoOfficeId: doc.rto_office_id,
        details,
        ip: req.ip
      }),
      writeRtoAuditLog({
        rtoOfficeId: doc.rto_office_id,
        rtoUserId: doc.rto_user_id,
        userId: req.user.id,
        action: `platform_officer_doc_${status}`,
        targetType: 'rto_verification_document',
        targetId: docId,
        authorized: 1,
        details,
        ip: req.ip
      })
    ]);

    return res.json({
      success: true,
      message: `Document #${docId} updated to "${status}".`,
      docId,
      verificationStatus: status
    });
  } catch (err) {
    console.error('Review Verification Doc Error:', err);
    return res.status(500).json({ success: false, message: 'Server error reviewing officer document.' });
  }
}

/**
 * Decides an RTO Officer application (`approve`, `reject`, `request_resubmission`, `suspend`, `reactivate`).
 * Approved officers get immediate login access scoped strictly to their single assigned `rto_office_id`.
 * Records every action in `rto_approval_history`, `platform_admin_audit_logs`, and `rto_access_logs`.
 */
async function decideOfficerApplication(req, res) {
  const conn = await getTransactionConnection();
  try {
    const targetRtoUserId = parseInt(req.params.rtoUserId, 10);
    const {
      action,
      reason,
      rejectionReason,
      reviewNotes,
      documentIds
    } = req.body || {};

    if (!VALID_PLATFORM_DECISIONS.includes(action)) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: `action must be one of: ${VALID_PLATFORM_DECISIONS.join(', ')}`
      });
    }

    const cleanReason = String(reason || rejectionReason || '').trim() || null;
    const cleanNotes = reviewNotes ? String(reviewNotes).trim() : null;

    if (['reject', 'request_resubmission', 'suspend'].includes(action) && !cleanReason) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'A clear reason is required for rejection, resubmission requests, or suspension.'
      });
    }

    const rows = await conn.query(
      `SELECT ru.*, u.email, ro.rto_code, ro.office_name AS rto_office_name,
              ro.state AS rto_state, ro.state_code AS rto_state_code
       FROM rto_users ru
       JOIN users u ON ru.user_id = u.id
       JOIN rto_offices ro ON ru.rto_office_id = ro.id
       WHERE ru.id = $1 FOR UPDATE`,
      [targetRtoUserId]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'RTO officer application not found.' });
    }
    const target = rows[0];
    const previousStatus = target.approval_status;

    let nextApproval = 'pending';
    let nextActive = false;

    if (action === 'approve' || action === 'reactivate') {
      nextApproval = 'approved';
      nextActive = true;
    } else if (action === 'reject') {
      nextApproval = 'rejected';
      nextActive = false;
    } else if (action === 'request_resubmission') {
      nextApproval = 'resubmission_requested';
      nextActive = false;
    } else if (action === 'suspend') {
      nextApproval = 'suspended';
      nextActive = false;
    }

    await conn.query(
      `UPDATE users
       SET is_active = $1,
           token_invalid_before = CASE WHEN $2::boolean = FALSE THEN NOW() ELSE token_invalid_before END,
           updated_at = NOW()
       WHERE id = $3`,
      [nextActive, nextActive, target.user_id]
    );

    await conn.query(
      `INSERT INTO user_roles (user_id, role, is_active, granted_by_user_id)
       VALUES ($1, 'rto_officer', $2, $3)
       ON CONFLICT (user_id, role) DO UPDATE SET
         is_active = EXCLUDED.is_active,
         granted_by_user_id = EXCLUDED.granted_by_user_id`,
      [target.user_id, nextActive, req.user.id]
    );

    const isApproveOrReactivate = action === 'approve' || action === 'reactivate';
    const nextRegSource =
      isApproveOrReactivate && target.registration_source === 'portal_officer_registration'
        ? 'platform_admin_verified'
        : target.registration_source;

    await conn.query(
      `UPDATE rto_users
       SET approval_status = $1,
           is_office_admin = FALSE,
           approved_by_user_id = $2,
           approved_at = CASE WHEN $3::boolean THEN NOW() ELSE approved_at END,
           reviewed_by_platform_user_id = $4,
           rejection_reason = $5,
           resubmission_reason = $6,
           resubmission_requested_at = CASE WHEN $7::boolean THEN NOW() ELSE NULL END,
           suspended_by_user_id = $8,
           suspended_at = CASE WHEN $9::boolean THEN NOW() ELSE NULL END,
           suspension_reason = $10,
           review_notes = COALESCE($11, review_notes),
           email_verified = CASE WHEN $12::boolean THEN TRUE ELSE email_verified END,
           email_verified_at = CASE WHEN $13::boolean THEN COALESCE(email_verified_at, NOW()) ELSE email_verified_at END,
           registration_source = $14,
           updated_at = NOW()
       WHERE id = $15`,
      [
        nextApproval,
        isApproveOrReactivate ? req.user.id : target.approved_by_user_id,
        isApproveOrReactivate,
        req.user.id,
        action === 'reject' ? cleanReason : null,
        action === 'request_resubmission' ? cleanReason : null,
        action === 'request_resubmission',
        action === 'suspend' ? req.user.id : target.suspended_by_user_id,
        action === 'suspend',
        action === 'suspend' ? cleanReason : null,
        cleanNotes,
        isApproveOrReactivate,
        isApproveOrReactivate,
        nextRegSource,
        targetRtoUserId
      ]
    );

    if (isApproveOrReactivate) {
      await conn.query(
        `UPDATE rto_offices
         SET is_verified = TRUE,
             is_active = TRUE,
             directory_verification_status = 'verified_in_pattrack',
             updated_at = NOW()
         WHERE id = $1 AND (is_verified = FALSE OR directory_verification_status IS DISTINCT FROM 'verified_in_pattrack')`,
        [target.rto_office_id]
      );
      await conn.query(
        `UPDATE rto_verification_documents
         SET verification_status = 'verified',
             reviewed_by_user_id = $1,
             reviewed_at = NOW(),
             rejection_reason = NULL,
             review_notes = COALESCE($2, review_notes)
         WHERE rto_user_id = $3 AND verification_status IN ('pending', 'resubmission_requested')`,
        [req.user.id, cleanNotes, targetRtoUserId]
      );
    } else if (action === 'reject' || action === 'request_resubmission') {
      const targetDocStatus = action === 'reject' ? 'rejected' : 'resubmission_requested';
      const hasDocFilter = Array.isArray(documentIds) && documentIds.length > 0;
      if (hasDocFilter) {
        const cleanIds = documentIds.map((d) => parseInt(d, 10)).filter((n) => Number.isFinite(n));
        if (cleanIds.length > 0) {
          await conn.query(
            `UPDATE rto_verification_documents
             SET verification_status = $1, reviewed_by_user_id = $2, reviewed_at = NOW(),
                 rejection_reason = $3, review_notes = COALESCE($4, review_notes)
             WHERE rto_user_id = $5 AND id = ANY($6::int[])`,
            [targetDocStatus, req.user.id, cleanReason, cleanNotes, targetRtoUserId, cleanIds]
          );
        }
      } else {
        await conn.query(
          `UPDATE rto_verification_documents
           SET verification_status = $1, reviewed_by_user_id = $2, reviewed_at = NOW(),
               rejection_reason = $3, review_notes = COALESCE($4, review_notes)
           WHERE rto_user_id = $5`,
          [targetDocStatus, req.user.id, cleanReason, cleanNotes, targetRtoUserId]
        );
      }
    }

    if (!nextActive) {
      await conn.query(
        `UPDATE refresh_tokens
         SET is_revoked = TRUE, revoked_at = NOW(), revoke_reason = $1
         WHERE user_id = $2 AND is_revoked = FALSE`,
        [`platform_${nextApproval}`, target.user_id]
      );
    }

    const detailsText = `Admin marked ${target.full_name} (${target.rto_code} / ${target.application_ref || target.id}) ${nextApproval}${cleanReason ? ` — ${cleanReason}` : ''}`;
    const ipAddr = req.ip ? String(req.ip).slice(0, 64) : null;

    await conn.query(
      `INSERT INTO rto_approval_history
         (rto_user_id, rto_office_id, previous_status, new_status, action, is_office_admin_granted, actor_user_id, actor_role, reason, notes,
          state_code, rto_code, rto_office_name)
       VALUES ($1, $2, $3::rto_approval_status, $4::rto_approval_status, $5, FALSE, $6, 'platform_admin', $7, $8, $9, $10, $11)`,
      [
        target.id,
        target.rto_office_id,
        previousStatus,
        nextApproval,
        `platform_${action}`,
        req.user.id,
        cleanReason,
        cleanNotes,
        target.selected_state_code || target.rto_state_code || null,
        target.selected_rto_code || target.rto_code || null,
        target.selected_rto_name || target.rto_office_name || null
      ]
    );

    await conn.query(
      `INSERT INTO platform_admin_audit_logs
         (platform_admin_id, actor_user_id, action, target_type, target_id, rto_office_id, details, metadata, ip_address)
       VALUES ($1, $2, $3, 'rto_user', $4, $5, $6, $7::jsonb, $8)`,
      [
        req.user.platformAdminId,
        req.user.id,
        `platform_officer_${nextApproval}`,
        targetRtoUserId,
        target.rto_office_id,
        detailsText,
        JSON.stringify({ previousStatus, nextApproval, reason: cleanReason, notes: cleanNotes }),
        ipAddr
      ]
    );

    await conn.query(
      `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, target_type, target_id, authorized, details, ip_address)
       VALUES ($1, $2, $3, $4, 'rto_user', $5, TRUE, $6, $7)`,
      [
        target.rto_office_id,
        target.id,
        req.user.id,
        `platform_officer_${nextApproval}`,
        targetRtoUserId,
        detailsText,
        ipAddr
      ]
    );

    await conn.commit();
    conn.release();

    if (!nextActive) {
      await revokeUserSockets(target.user_id, `platform_${nextApproval}`).catch(() => {});
    }

    sendRtoApplicationDecisionEmail({
      toEmail: target.email,
      recipientName: target.full_name,
      officeLabel: `${target.rto_code} — ${target.rto_office_name}`,
      applicationRef: target.application_ref,
      decision: nextApproval,
      assignedRoleLabel: 'RTO Officer',
      notes: cleanReason || cleanNotes
    }).catch(() => {});

    return res.json({
      success: true,
      message: `Officer ${target.full_name} updated to "${nextApproval}".`,
      rtoUserId: targetRtoUserId,
      approvalStatus: nextApproval
    });
  } catch (err) {
    await conn.rollback();
    console.error('Platform Decide Officer Error:', err);
    return res.status(500).json({ success: false, message: 'Server error processing officer verification decision.' });
  } finally {
    conn.release();
  }
}

/** Platform-wide governance & RTO access audit log stream. */
async function listPlatformAuditLogs(req, res) {
  try {
    const logs = await query(
      `SELECT id, created_at, rto_code, actor_email, action, details, authorized, source
       FROM (
         SELECT (ral.id * 2) AS id, ral.created_at, ro.rto_code, u.email AS actor_email,
                ral.action, ral.details, ral.authorized, 'rto_access_logs' AS source
         FROM rto_access_logs ral
         LEFT JOIN rto_offices ro ON ral.rto_office_id = ro.id
         LEFT JOIN users u ON ral.user_id = u.id
         UNION ALL
         SELECT (pal.id * 2 + 1) AS id, pal.created_at, ro.rto_code, u.email AS actor_email,
                pal.action, pal.details, TRUE AS authorized, 'platform_admin_audit_logs' AS source
         FROM platform_admin_audit_logs pal
         LEFT JOIN rto_offices ro ON pal.rto_office_id = ro.id
         LEFT JOIN users u ON pal.actor_user_id = u.id
       ) combined
       ORDER BY created_at DESC, id DESC
       LIMIT 200`
    );
    return res.json({ success: true, logs });
  } catch (err) {
    console.error('Platform Audit Logs Error:', err);
    return res.status(500).json({ success: false, message: 'Server error loading platform audit logs.' });
  }
}

module.exports = {
  getPlatformSetupStatus,
  registerInitialPlatformAdmin,
  loginPlatformAdmin,
  getPlatformOverview,
  createOrVerifyRtoOffice,
  listOfficerApplications,
  servePlatformVerificationDocument,
  reviewSingleVerificationDocument,
  decideOfficerApplication,
  listPlatformAuditLogs
};
