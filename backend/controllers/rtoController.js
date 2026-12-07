/**
 * PATTRACK — RTO OFFICER PORTAL CONTROLLER (STRICT SINGLE-OFFICE ISOLATION)
 * ─────────────────────────────────────────────────────────────────────
 * Simplified, authoritative single-tier RTO Officer operational portal.
 *
 * Security & Jurisdiction Isolation:
 * - Every officer account has role `'rto_officer'` tied to ONE verified `rto_office_id`.
 * - Every dashboard, alert, history, driver, document, officer-verification, clearance,
 *   report, and audit-log query filters strictly by `req.user.rtoOfficeId`.
 * - Cross-RTO access attempts are denied with HTTP 403 and recorded in `rto_access_logs`.
 * - Self-registration creates a PENDING inactive officer (`users.is_active = FALSE`) that
 *   cannot log in until officially verified.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { query, getTransactionConnection } = require('../config/db');
const { notifyClearanceUpdated, revokeUserSockets } = require('../services/socketService');
const { login: coreLogin } = require('./authController');
const {
  isSmtpConfigured,
  sendRtoPasswordResetEmail,
  sendRtoApplicationDecisionEmail
} = require('../services/emailService');
const { RTO_ROLES } = require('../middlewares/authMiddleware');
const { listJurisdictionsByOffice } = require('../services/jurisdictionService');
const { resolveOrProvisionSelectedRto } = require('../services/rtoDirectoryService');
const { getProviderCapabilities } = require('../services/mappingProvider');
const {
  PRIVATE_BUCKETS,
  verifyFileMagicBytes,
  validateUploadFile,
  uploadPrivateFile,
  downloadPrivateFile,
  createSignedAccessUrl,
  deleteUploadedDescriptors
} = require('../services/storageService');
const { removeFileSafe } = require('./documentController');

const VALID_CLEARANCE_STATUSES = ['received', 'acknowledged', 'in_progress', 'action_reported', 'closed'];
const RESET_GENERIC_MESSAGE =
  'If an active approved RTO Officer account is registered with that email address, password reset instructions have been sent.';
const RESET_TOKEN_EXPIRY_MINUTES = 15;
const MAX_OTP_ATTEMPTS = 5;

const FORBIDDEN_PUBLIC_FIELDS = [
  'role',
  'roles',
  'targetRole',
  'grantedRole',
  'granted_role',
  'assignedRole',
  'assigned_role',
  'platformAdmin',
  'platform_admin',
  'platformAdminId',
  'isOfficeAdmin',
  'is_office_admin',
  'createdSource',
  'created_source',
  'approvalStatus',
  'approval_status',
  'approvedByUserId',
  'approved_by_user_id',
  'emailVerified',
  'email_verified',
  'isActive',
  'is_active',
  'isVerified',
  'is_verified',
  'verificationStatus',
  'verification_status'
];

const DOC_FIELD_TYPE_MAP = {
  governmentIdDocument: 'government_id',
  appointmentOrderDocument: 'appointment_order',
  postingOrderDocument: 'posting_transfer_order',
  secondaryDocument: 'supporting_authorization'
};

function resolveRtoDocType(field, explicitDocType) {
  if (DOC_FIELD_TYPE_MAP[field]) return DOC_FIELD_TYPE_MAP[field];
  return String(explicitDocType || 'official_id_card').trim().slice(0, 80);
}

function assertUploadedFilesValid(uploadedFiles) {
  for (const { file } of uploadedFiles) {
    validateUploadFile(file);
  }
}

function collectUploadedFiles(req) {
  const list = [];
  if (req.file) list.push({ field: req.file.fieldname, file: req.file });
  if (req.files && typeof req.files === 'object') {
    for (const [field, arr] of Object.entries(req.files)) {
      (arr || []).forEach((file) => list.push({ field, file }));
    }
  }
  return list;
}

function cleanupRequestFiles(req) {
  collectUploadedFiles(req).forEach(({ file }) => removeFileSafe(file?.path));
}

function generateApplicationRef(rtoCode = null) {
  const codePart = rtoCode ? String(rtoCode).replace(/[^A-Za-z0-9]/g, '').toUpperCase() : 'RTO';
  const year = new Date().getFullYear();
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `RTO-${codePart}-${year}-${suffix}`;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function timingSafeHexEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function validateStrongPassword(password) {
  const pw = String(password || '');
  if (pw.length < 8 || !/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) {
    return 'Password must be at least 8 characters long and include at least one letter and one number.';
  }
  return null;
}

function getSafePortalBaseUrl() {
  const configured = (process.env.RTO_PORTAL_URL || 'http://localhost:5173').trim().replace(/\/+$/, '');
  return configured || 'http://localhost:5173';
}

async function writeRtoAuditLog({
  rtoOfficeId = null,
  rtoUserId = null,
  userId = null,
  action,
  targetType = null,
  targetId = null,
  authorized = true,
  details = null,
  ip = null
}) {
  try {
    await query(
      `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, target_type, target_id, authorized, details, ip_address)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        rtoOfficeId,
        rtoUserId,
        userId,
        action,
        targetType,
        targetId,
        Boolean(authorized),
        details,
        ip ? String(ip).slice(0, 64) : null
      ]
    );
  } catch (err) {
    console.warn('[RTO Audit] Log write failed:', err.message);
  }
}

async function assertSingleOfficeScope(req, requestedOfficeId = null) {
  const officeId = Number(req.user?.rtoOfficeId);
  if (!officeId) {
    return { allowed: false, status: 403, message: 'Forbidden: Officer is not assigned to an RTO office.' };
  }
  if (requestedOfficeId != null && String(requestedOfficeId).trim() !== '' && Number(requestedOfficeId) !== officeId) {
    await writeRtoAuditLog({
      rtoOfficeId: officeId,
      rtoUserId: req.user.rtoUserId,
      userId: req.user.id,
      action: 'cross_rto_query_blocked',
      targetType: 'rto_office',
      targetId: Number(requestedOfficeId) || null,
      authorized: false,
      details: `Blocked attempt by RTO ${officeId} officer to query RTO ${requestedOfficeId}`,
      ip: req.ip
    });
    return { allowed: false, status: 403, message: 'Forbidden: Cross-RTO office access is prohibited.' };
  }
  return { allowed: true, officeId };
}

async function sendVerificationFileResponse(res, doc, req = null) {
  try {
    if (req?.query?.mode === 'signed-url') {
      const signed = await createSignedAccessUrl({
        bucket: doc.storage_bucket || PRIVATE_BUCKETS.RTO_DOCS,
        storagePath: doc.storage_path
      });
      if (signed) {
        return res.json({ success: true, docId: doc.id, ...signed });
      }
    }

    const downloaded = await downloadPrivateFile({
      bucket: doc.storage_bucket || PRIVATE_BUCKETS.RTO_DOCS,
      storagePath: doc.storage_path,
      fallbackUrl: doc.document_url,
      expectedSha256: doc.sha256_checksum || null
    });

    if (!downloaded) {
      return res.status(404).json({ success: false, message: 'Verification file missing in private storage.' });
    }

    const downloadName = path.basename(doc.file_name || 'verification_document').replace(/[^a-zA-Z0-9._-]/g, '_');
    res.set('Content-Type', doc.mime_type || 'application/octet-stream');
    res.set('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'no-store');
    return res.send(downloaded.buffer);
  } catch (err) {
    console.error('Send Verification File Error:', err);
    return res.status(500).json({ success: false, message: 'Server error retrieving verification document.' });
  }
}

// ─── PUBLIC / AUTHENTICATION / VERIFICATION ENDPOINTS ────────────

async function listRtoOffices(req, res) {
  try {
    const offices = await query(
      `SELECT ro.id, ro.rto_code, ro.office_name, ro.city, ro.district, ro.state, ro.state_code, ro.address,
              ro.latitude, ro.longitude, ro.is_verified, ro.directory_source, ro.directory_verification_status,
              (SELECT STRING_AGG(sub.locality_name, ', ' ORDER BY sub.priority_order ASC, sub.locality_name ASC)
               FROM (
                 SELECT DISTINCT rj2.locality_name, rj2.priority_order
                 FROM rto_jurisdictions rj2
                 WHERE rj2.rto_office_id = ro.id AND rj2.is_active = TRUE
               ) sub) AS coverage_areas
       FROM rto_offices ro
       WHERE ro.is_active = TRUE AND ro.is_verified = TRUE
       ORDER BY ro.state ASC, ro.rto_code ASC`
    );
    return res.json({ success: true, count: offices.length, offices });
  } catch (err) {
    console.error('List RTO Offices Error:', err);
    return res.status(500).json({ success: false, message: 'Server error retrieving RTO offices.' });
  }
}

async function listPublicJurisdictions(req, res) {
  try {
    const rtoOfficeId = req.query.rtoOfficeId ? parseInt(req.query.rtoOfficeId, 10) : null;
    const jurisdictions = await listJurisdictionsByOffice(rtoOfficeId);
    return res.json({ success: true, count: jurisdictions.length, jurisdictions });
  } catch (err) {
    console.error('List Jurisdictions Error:', err);
    return res.status(500).json({ success: false, message: 'Server error loading RTO jurisdiction coverage.' });
  }
}

/**
 * Controlled Officer Registration & Official ID Proof Verification Request.
 * Always creates an inactive pending account (`approval_status='pending'`, `is_active=0`).
 * Never auto-approves or logs user in before authorized verification.
 */
async function registerRtoOfficer(req, res) {
  const uploadedFiles = collectUploadedFiles(req);
  const uploadedDescriptors = [];
  const conn = await getTransactionConnection();
  try {
    const body = req.body || {};

    const tamperedKeys = FORBIDDEN_PUBLIC_FIELDS.filter(
      (k) => body[k] !== undefined && body[k] !== null && String(body[k]).trim() !== ''
    );
    if (tamperedKeys.length > 0) {
      await conn.rollback();
      cleanupRequestFiles(req);
      await writeRtoAuditLog({
        rtoOfficeId: body.rtoOfficeId ? Number(body.rtoOfficeId) : null,
        action: 'public_privilege_escalation_blocked',
        authorized: false,
        details: `Blocked public registration field injection: ${tamperedKeys.join(', ')}`,
        ip: req.ip
      });
      return res.status(403).json({
        success: false,
        code: 'PUBLIC_PRIVILEGE_ESCALATION_BLOCKED',
        message: 'Forbidden: Officer role or approval status cannot be set during registration.'
      });
    }

    const {
      fullName,
      email,
      phone,
      stateCode,
      rtoOfficeId,
      rtoCode,
      designation,
      department,
      badgeNumber,
      password,
      documentType,
      verificationNotes
    } = body;

    if (!fullName || !email || !phone || !password || !designation || !badgeNumber || (!rtoOfficeId && !rtoCode)) {
      await conn.rollback();
      cleanupRequestFiles(req);
      return res.status(400).json({
        success: false,
        message: 'Full name, official email, phone, State/UT, RTO office, designation, badge/employee ID, and password are required.'
      });
    }

    const cleanEmail = String(email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      await conn.rollback();
      cleanupRequestFiles(req);
      return res.status(400).json({ success: false, message: 'Please provide a valid official email address.' });
    }

    const cleanPhone = String(phone).trim();
    const cleanName = String(fullName).trim();
    const cleanDesignation = String(designation).trim();
    const cleanDepartment = department ? String(department).trim() : null;
    const cleanBadge = String(badgeNumber).trim();

    if (uploadedFiles.length === 0) {
      await conn.rollback();
      cleanupRequestFiles(req);
      return res.status(400).json({
        success: false,
        code: 'ID_PROOF_REQUIRED',
        message: 'Official ID proof upload (JPEG, PNG, WebP, or PDF) is required for verification.'
      });
    }

    const pwError = validateStrongPassword(password);
    if (pwError) {
      await conn.rollback();
      cleanupRequestFiles(req);
      return res.status(400).json({ success: false, message: pwError });
    }

    const rtoResolved = await resolveOrProvisionSelectedRto(conn, {
      stateCode,
      rtoCode,
      rtoOfficeId
    });
    if (rtoResolved.errorStatus) {
      await conn.rollback();
      cleanupRequestFiles(req);
      return res.status(rtoResolved.errorStatus).json(rtoResolved.errorBody);
    }
    const targetOffice = rtoResolved.office;

    const existingUsers = await conn.query(
      'SELECT id FROM users WHERE LOWER(email) = $1 OR phone = $2 LIMIT 1',
      [cleanEmail, cleanPhone]
    );
    if (existingUsers.length > 0) {
      await conn.rollback();
      cleanupRequestFiles(req);
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_ACCOUNT',
        message: 'An account with this email or phone number is already registered.'
      });
    }

    const dupBadge = await conn.query(
      `SELECT id FROM rto_users WHERE rto_office_id = $1 AND badge_number = $2 AND approval_status != 'rejected' LIMIT 1`,
      [targetOffice.id, cleanBadge]
    );
    if (dupBadge.length > 0) {
      await conn.rollback();
      cleanupRequestFiles(req);
      return res.status(409).json({
        success: false,
        code: 'DUPLICATE_BADGE_NUMBER',
        message: `Badge / Employee ID ${cleanBadge} already has an active or pending registration under ${targetOffice.rto_code}.`
      });
    }

    assertUploadedFilesValid(uploadedFiles);

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(password, salt);
    const applicationRef = generateApplicationRef(targetOffice.rto_code);

    const uRes = await conn.query(
      `INSERT INTO users (email, phone, password_hash, role, is_active) VALUES ($1, $2, $3, 'rto_officer', FALSE) RETURNING id`,
      [cleanEmail, cleanPhone, passwordHash]
    );
    const userId = uRes[0]?.id;

    await conn.query(
      `INSERT INTO user_roles (user_id, role, is_active) VALUES ($1, 'rto_officer', FALSE)
       ON CONFLICT (user_id, role) DO NOTHING`,
      [userId]
    );

    const ruRes = await conn.query(
      `INSERT INTO rto_users
         (user_id, application_ref, rto_office_id, full_name, designation, department, badge_number,
          email_verified, verification_notes, selected_state_code, selected_state_name, selected_rto_code, selected_rto_name, selected_rto_source,
          role, is_office_admin, approval_status, registration_source)
       VALUES ($1, $2, $3, $4, $5, $6, $7, FALSE, $8, $9, $10, $11, $12, $13, 'rto_officer', FALSE, 'pending', 'portal_officer_registration')
       RETURNING id`,
      [
        userId,
        applicationRef,
        targetOffice.id,
        cleanName,
        cleanDesignation,
        cleanDepartment,
        cleanBadge,
        verificationNotes ? String(verificationNotes).trim() : null,
        rtoResolved.stateCode,
        rtoResolved.stateName,
        rtoResolved.rtoCode,
        rtoResolved.rtoName,
        rtoResolved.directorySource
      ]
    );
    const rtoUserId = ruRes[0]?.id;

    const savedDocs = [];
    for (const { field, file } of uploadedFiles) {
      const docType = resolveRtoDocType(field, documentType);
      const uploaded = await uploadPrivateFile({
        bucket: PRIVATE_BUCKETS.RTO_DOCS,
        prefixPath: `rto-officers/${targetOffice.rto_code}/${rtoUserId}`,
        file
      });
      uploadedDescriptors.push(uploaded);

      const docRes = await conn.query(
        `INSERT INTO rto_verification_documents
           (rto_user_id, rto_office_id, document_type, storage_bucket, storage_path, sha256_checksum,
            document_url, file_name, file_size_bytes, mime_type, verification_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending')
         RETURNING id`,
        [
          rtoUserId,
          targetOffice.id,
          docType,
          uploaded.bucket,
          uploaded.storagePath,
          uploaded.sha256Checksum,
          uploaded.storedName,
          uploaded.originalName,
          uploaded.sizeBytes,
          uploaded.mimeType
        ]
      );

      await conn.query(
        `INSERT INTO secure_file_registry
         (original_name, stored_name, storage_bucket, storage_path, sha256_checksum, mime_type, size_bytes, uploader_user_id, purpose)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'rto_verification_document')`,
        [
          uploaded.originalName,
          uploaded.storedName,
          uploaded.bucket,
          uploaded.storagePath,
          uploaded.sha256Checksum,
          uploaded.mimeType,
          uploaded.sizeBytes,
          userId
        ]
      );

      savedDocs.push({
        id: docRes[0]?.id,
        documentType: docType,
        fileName: uploaded.originalName,
        storageProvider: uploaded.provider,
        verificationStatus: 'pending'
      });
    }

    await conn.query(
      `INSERT INTO rto_approval_history
         (rto_user_id, rto_office_id, previous_status, new_status, action, is_office_admin_granted, actor_user_id, actor_role, notes,
          state_code, rto_code, rto_office_name)
       VALUES ($1, $2, NULL, 'pending', 'officer_application_submitted', FALSE, $3, 'rto_officer', $4, $5, $6, $7)`,
      [
        rtoUserId,
        targetOffice.id,
        userId,
        `Application ${applicationRef} submitted for ${targetOffice.rto_code} (${rtoResolved.stateName}, ${cleanBadge})`,
        rtoResolved.stateCode,
        rtoResolved.rtoCode,
        rtoResolved.rtoName
      ]
    );

    await conn.query(
      `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, target_type, target_id, authorized, details, ip_address)
       VALUES ($1, $2, $3, 'rto_officer_registration_submitted', 'rto_user', $4, TRUE, $5, $6)`,
      [
        targetOffice.id,
        rtoUserId,
        userId,
        rtoUserId,
        `Officer registration submitted (${applicationRef}) for ${cleanName} under ${targetOffice.rto_code} (${cleanBadge})`,
        req.ip ? String(req.ip).slice(0, 64) : null
      ]
    );

    await conn.commit();

    return res.status(201).json({
      success: true,
      message: `Application submitted (${applicationRef}). Your account stays pending until Pattrack Admin verifies your official documents and approves your access.`,
      applicationRef,
      approvalStatus: 'pending',
      office: targetOffice,
      documents: savedDocs
    });
  } catch (err) {
    await conn.rollback();
    await deleteUploadedDescriptors(uploadedDescriptors);
    cleanupRequestFiles(req);
    console.error('Register RTO Officer Error:', err);
    return res.status(err.status || 500).json({
      success: false,
      message: err.status ? err.message : 'Server error submitting officer registration.'
    });
  } finally {
    conn.release();
  }
}

/**
 * Authenticated (password-verified) registration status check for pending/rejected officers.
 */
async function checkRtoApplicationStatus(req, res) {
  try {
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const applicationRef = req.body.applicationRef ? String(req.body.applicationRef).trim().toUpperCase() : null;

    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Official email and password are required to view verification status.' });
    }

    const rows = await query(
      `SELECT u.id AS user_id, u.email, u.phone, u.password_hash, u.role, u.is_active,
              ru.id AS rto_user_id, ru.rto_office_id, ru.application_ref, ru.full_name, ru.designation,
              ru.badge_number, ru.approval_status, ru.rejection_reason,
              ru.resubmission_reason, ru.resubmission_requested_at, ru.review_notes, ru.created_at,
              COALESCE(ro.rto_code, ru.selected_rto_code) AS rto_code,
              COALESCE(ro.office_name, ru.selected_rto_name) AS rto_office_name,
              COALESCE(ro.state, ru.selected_state_name) AS rto_state,
              COALESCE(ro.state_code, ru.selected_state_code) AS rto_state_code
       FROM users u
       JOIN rto_users ru ON u.id = ru.user_id
       JOIN rto_offices ro ON ru.rto_office_id = ro.id
       WHERE LOWER(u.email) = $1 AND u.role = 'rto_officer'
       LIMIT 1`,
      [email]
    );

    if (rows.length === 0) {
      return res.status(401).json({ success: false, message: 'Invalid official credentials.' });
    }
    const row = rows[0];
    const ok = await bcrypt.compare(password, row.password_hash);
    if (!ok) {
      return res.status(401).json({ success: false, message: 'Invalid official credentials.' });
    }
    if (applicationRef && row.application_ref && row.application_ref.toUpperCase() !== applicationRef) {
      return res.status(401).json({ success: false, message: 'Application reference does not match.' });
    }

    const docs = await query(
      `SELECT id, document_type, file_name, verification_status, rejection_reason, review_notes, created_at
       FROM rto_verification_documents WHERE rto_user_id = $1 ORDER BY id DESC`,
      [row.rto_user_id]
    );

    return res.json({
      success: true,
      application: {
        applicationRef: row.application_ref,
        fullName: row.full_name,
        email: row.email,
        phone: row.phone,
        designation: row.designation,
        badgeNumber: row.badge_number,
        rtoCode: row.rto_code,
        state: row.rto_state || null,
        stateCode: row.rto_state_code || null,
        office: `${row.rto_code} — ${row.rto_office_name}`,
        approvalStatus: row.approval_status,
        canLogin: row.approval_status === 'approved' && !!row.is_active,
        canResubmitDocuments: row.approval_status === 'resubmission_requested',
        rejectionReason: row.rejection_reason || null,
        resubmissionReason: row.resubmission_reason || null,
        resubmissionRequestedAt: row.resubmission_requested_at || null,
        reviewNotes: row.review_notes || null,
        submittedAt: row.created_at,
        documents: docs
      }
    });
  } catch (err) {
    console.error('Check Application Status Error:', err);
    return res.status(500).json({ success: false, message: 'Server error checking verification status.' });
  }
}

/**
 * Allows a candidate whose application is marked `resubmission_requested` to upload corrected
 * official verification documents after proving identity with official email + password.
 */
async function resubmitRtoApplicationDocuments(req, res) {
  const uploadedFiles = collectUploadedFiles(req);
  const uploadedDescriptors = [];
  const conn = await getTransactionConnection();
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const password = String(req.body?.password || '');
    const applicationRef = req.body?.applicationRef ? String(req.body.applicationRef).trim().toUpperCase() : null;
    const applicantNotes = req.body?.verificationNotes ? String(req.body.verificationNotes).trim() : null;

    if (!email || !password) {
      await conn.rollback();
      cleanupRequestFiles(req);
      return res.status(400).json({ success: false, message: 'Official email and password are required to resubmit documents.' });
    }
    if (uploadedFiles.length === 0) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Please attach at least one updated verification document.' });
    }

    assertUploadedFilesValid(uploadedFiles);

    const rows = await conn.query(
      `SELECT u.id AS user_id, u.email, u.password_hash,
              ru.id AS rto_user_id, ru.rto_office_id, ru.application_ref, ru.full_name, ru.approval_status,
              ro.rto_code, ro.office_name AS rto_office_name
       FROM users u
       JOIN rto_users ru ON u.id = ru.user_id
       JOIN rto_offices ro ON ru.rto_office_id = ro.id
       WHERE LOWER(u.email) = $1 AND u.role = 'rto_officer'
       FOR UPDATE`,
      [email]
    );

    if (rows.length === 0 || !(await bcrypt.compare(password, rows[0].password_hash))) {
      await conn.rollback();
      cleanupRequestFiles(req);
      return res.status(401).json({ success: false, message: 'Invalid official credentials.' });
    }
    const row = rows[0];
    if (applicationRef && row.application_ref && row.application_ref.toUpperCase() !== applicationRef) {
      await conn.rollback();
      cleanupRequestFiles(req);
      return res.status(401).json({ success: false, message: 'Application reference does not match.' });
    }
    if (row.approval_status !== 'resubmission_requested') {
      await conn.rollback();
      cleanupRequestFiles(req);
      return res.status(400).json({
        success: false,
        message: `Document resubmission is only permitted when status is "resubmission_requested" (current status: ${row.approval_status}).`
      });
    }

    const savedDocs = [];
    for (const { field, file } of uploadedFiles) {
      const docType = resolveRtoDocType(field, req.body?.documentType);
      const uploaded = await uploadPrivateFile({
        bucket: PRIVATE_BUCKETS.RTO_DOCS,
        prefixPath: `rto-officers/${row.rto_code}/${row.rto_user_id}`,
        file
      });
      uploadedDescriptors.push(uploaded);

      const docRes = await conn.query(
        `INSERT INTO rto_verification_documents
           (rto_user_id, rto_office_id, document_type, storage_bucket, storage_path, sha256_checksum,
            document_url, file_name, file_size_bytes, mime_type, verification_status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending')
         RETURNING id`,
        [
          row.rto_user_id,
          row.rto_office_id,
          docType,
          uploaded.bucket,
          uploaded.storagePath,
          uploaded.sha256Checksum,
          uploaded.storedName,
          uploaded.originalName,
          uploaded.sizeBytes,
          uploaded.mimeType
        ]
      );

      await conn.query(
        `INSERT INTO secure_file_registry
         (original_name, stored_name, storage_bucket, storage_path, sha256_checksum, mime_type, size_bytes, uploader_user_id, purpose)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'rto_verification_document')`,
        [
          uploaded.originalName,
          uploaded.storedName,
          uploaded.bucket,
          uploaded.storagePath,
          uploaded.sha256Checksum,
          uploaded.mimeType,
          uploaded.sizeBytes,
          row.user_id
        ]
      );

      savedDocs.push({
        id: docRes[0]?.id,
        document_type: docType,
        file_name: uploaded.originalName,
        verification_status: 'pending'
      });
    }

    await conn.query(
      `UPDATE rto_users
       SET approval_status = 'pending',
           resubmission_reason = NULL,
           resubmission_requested_at = NULL,
           verification_notes = COALESCE($1, verification_notes),
           updated_at = NOW()
       WHERE id = $2`,
      [applicantNotes, row.rto_user_id]
    );

    await conn.query(
      `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, target_type, target_id, authorized, details, ip_address)
       VALUES ($1, $2, $3, 'rto_officer_documents_resubmitted', 'rto_user', $4, TRUE, $5, $6)`,
      [
        row.rto_office_id,
        row.rto_user_id,
        row.user_id,
        row.rto_user_id,
        `Applicant resubmitted ${savedDocs.length} verification document(s) for ${row.application_ref}`,
        req.ip ? String(req.ip).slice(0, 64) : null
      ]
    );

    await conn.commit();

    return res.json({
      success: true,
      message: `Uploaded ${savedDocs.length} replacement document(s). Application ${row.application_ref} returned to pending verification.`,
      approvalStatus: 'pending',
      documents: savedDocs
    });
  } catch (err) {
    await conn.rollback();
    await deleteUploadedDescriptors(uploadedDescriptors);
    cleanupRequestFiles(req);
    console.error('Resubmit Officer Docs Error:', err);
    return res.status(err.status || 500).json({ success: false, message: err.message || 'Server error resubmitting documents.' });
  } finally {
    conn.release();
  }
}

async function loginRtoPortal(req, res) {
  const rawLoginId = String(req.body.loginId || '').trim();
  const rawPassword = String(req.body.password || '');
  if (rawLoginId && rawPassword) {
    const uRows = await query(
      'SELECT role, password_hash FROM users WHERE LOWER(email) = LOWER($1) OR phone = $2 LIMIT 1',
      [rawLoginId, rawLoginId]
    ).catch(() => []);
    if (uRows.length > 0 && !RTO_ROLES.includes(uRows[0].role)) {
      const isMatch = await bcrypt.compare(rawPassword, uRows[0].password_hash);
      if (!isMatch) {
        return res.status(401).json({ success: false, message: 'Invalid credentials.' });
      }
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Only authorized RTO Officer accounts can sign in to this portal.'
      });
    }
  }
  req.body = { ...(req.body || {}), targetRole: 'rto_officer' };
  return coreLogin(req, res);
}

async function forgotPasswordRto(req, res) {
  try {
    const rawEmail = String(req.body.email || '').trim().toLowerCase();
    if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
      return res.status(400).json({ success: false, message: 'Please enter a valid official email address.' });
    }

    if (!isSmtpConfigured()) {
      return res.status(503).json({
        success: false,
        code: 'SMTP_NOT_CONFIGURED',
        message:
          'Password reset email delivery is not configured on this server (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM required).'
      });
    }

    const rows = await query(
      `SELECT u.id AS user_id, u.email, ru.id AS rto_user_id, ru.rto_office_id, ru.full_name,
              ro.rto_code, ro.office_name AS rto_office_name
       FROM users u
       JOIN rto_users ru ON u.id = ru.user_id
       JOIN rto_offices ro ON ru.rto_office_id = ro.id
       WHERE LOWER(u.email) = $1
         AND u.is_active = TRUE
         AND u.role = 'rto_officer'
         AND ru.approval_status = 'approved'
       LIMIT 1`,
      [rawEmail]
    );

    if (rows.length === 0) {
      return res.json({ success: true, message: RESET_GENERIC_MESSAGE });
    }

    const target = rows[0];
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = sha256Hex(rawToken);
    const otpCode = String(crypto.randomInt(100000, 1000000));
    const otpSalt = crypto.randomBytes(16).toString('hex');
    const otpHash = sha256Hex(`${otpSalt}:${target.user_id}:${otpCode}`);
    const reqIp = req.ip ? String(req.ip).slice(0, 64) : null;

    const conn = await getTransactionConnection();
    let insertedTokenId;
    try {
      await conn.query(
        `UPDATE password_reset_tokens SET revoked_at = NOW() WHERE user_id = $1 AND used_at IS NULL AND revoked_at IS NULL`,
        [target.user_id]
      );
      const insRes = await conn.query(
        `INSERT INTO password_reset_tokens (user_id, token_hash, otp_salt, otp_hash, expires_at, request_ip)
         VALUES ($1, $2, $3, $4, NOW() + ($5 * INTERVAL '1 minute'), $6)
         RETURNING id`,
        [target.user_id, tokenHash, otpSalt, otpHash, RESET_TOKEN_EXPIRY_MINUTES, reqIp]
      );
      insertedTokenId = insRes[0]?.id;
      await conn.commit();
    } catch (txErr) {
      await conn.rollback();
      throw txErr;
    } finally {
      conn.release();
    }

    const officeLabel = `${target.rto_code} — ${target.rto_office_name}`;
    const resetUrl = `${getSafePortalBaseUrl()}/?resetToken=${rawToken}`;

    try {
      await sendRtoPasswordResetEmail({
        toEmail: target.email,
        recipientName: target.full_name,
        officeLabel,
        resetUrl,
        otpCode,
        expiresMinutes: RESET_TOKEN_EXPIRY_MINUTES
      });
    } catch (mailErr) {
      await query('UPDATE password_reset_tokens SET revoked_at = NOW() WHERE id = $1', [insertedTokenId]).catch(() => {});
      return res.status(502).json({
        success: false,
        code: 'EMAIL_SEND_FAILED',
        message: 'Failed to dispatch password reset email via configured SMTP server.'
      });
    }

    await writeRtoAuditLog({
      rtoOfficeId: target.rto_office_id,
      rtoUserId: target.rto_user_id,
      userId: target.user_id,
      action: 'rto_password_reset_requested',
      targetType: 'user',
      targetId: target.user_id,
      authorized: 1,
      details: `Issued single-use recovery code for ${target.rto_code}`,
      ip: req.ip
    });

    return res.json({ success: true, message: RESET_GENERIC_MESSAGE });
  } catch (err) {
    console.error('Forgot Password RTO Error:', err);
    return res.status(500).json({ success: false, message: 'Server error requesting password reset.' });
  }
}

async function resetPasswordRto(req, res) {
  const conn = await getTransactionConnection();
  try {
    const rawToken = String(req.body.token || '').trim();
    const rawEmail = String(req.body.email || '').trim().toLowerCase();
    const rawOtp = String(req.body.otp || '').trim();
    const newPassword = req.body.newPassword;

    const pwError = validateStrongPassword(newPassword);
    if (pwError) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: pwError });
    }

    if (!rawToken && (!rawEmail || !rawOtp)) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        code: 'RESET_CREDENTIALS_REQUIRED',
        message: 'Provide a reset link token or your registered email with the 6-digit reset OTP.'
      });
    }

    let rows;
    if (rawToken) {
      rows = await conn.query(
        `SELECT prt.*, (prt.expires_at <= NOW()) AS is_expired,
                u.email AS user_email, u.role AS user_role, u.is_active AS user_active,
                ru.id AS rto_user_id, ru.rto_office_id, ru.approval_status
         FROM password_reset_tokens prt
         JOIN users u ON prt.user_id = u.id
         JOIN rto_users ru ON u.id = ru.user_id
         WHERE prt.token_hash = $1 LIMIT 1 FOR UPDATE`,
        [sha256Hex(rawToken)]
      );
    } else {
      rows = await conn.query(
        `SELECT prt.*, (prt.expires_at <= NOW()) AS is_expired,
                u.email AS user_email, u.role AS user_role, u.is_active AS user_active,
                ru.id AS rto_user_id, ru.rto_office_id, ru.approval_status
         FROM password_reset_tokens prt
         JOIN users u ON prt.user_id = u.id
         JOIN rto_users ru ON u.id = ru.user_id
         WHERE LOWER(u.email) = $1 ORDER BY prt.id DESC LIMIT 1 FOR UPDATE`,
        [rawEmail]
      );
    }

    if (rows.length === 0) {
      await conn.rollback();
      return res.status(400).json({ success: false, code: 'RESET_TOKEN_INVALID', message: 'Invalid reset token or OTP.' });
    }

    const row = rows[0];
    if (
      !RTO_ROLES.includes(row.user_role) ||
      !row.user_active ||
      row.approval_status !== 'approved' ||
      (rawEmail && row.user_email.toLowerCase() !== rawEmail)
    ) {
      await conn.rollback();
      return res.status(403).json({ success: false, message: 'Account not authorized for RTO password reset.' });
    }

    if (row.used_at !== null || row.revoked_at !== null) {
      await conn.rollback();
      return res.status(400).json({ success: false, code: 'RESET_TOKEN_INVALID', message: 'Reset token has already been used or revoked.' });
    }

    if (row.is_expired) {
      await conn.query('UPDATE password_reset_tokens SET revoked_at = NOW() WHERE id = $1', [row.id]);
      await conn.commit();
      return res.status(400).json({ success: false, code: 'RESET_TOKEN_EXPIRED', message: 'Reset token or OTP expired. Please request a new reset.' });
    }

    if (!rawToken) {
      const candidateOtpHash = sha256Hex(`${row.otp_salt}:${row.user_id}:${rawOtp}`);
      if (!timingSafeHexEqual(candidateOtpHash, row.otp_hash)) {
        const nextAttempts = (row.failed_attempts || 0) + 1;
        await conn.query(
          `UPDATE password_reset_tokens
           SET failed_attempts = $1, revoked_at = CASE WHEN $2::int >= $3::int THEN NOW() ELSE revoked_at END
           WHERE id = $4`,
          [nextAttempts, nextAttempts, MAX_OTP_ATTEMPTS, row.id]
        );
        await conn.commit();
        return res.status(400).json({
          success: false,
          code: 'INVALID_OTP',
          message: nextAttempts >= MAX_OTP_ATTEMPTS ? 'Too many incorrect codes. Request a new reset.' : 'Invalid verification OTP.'
        });
      }
    }

    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash(newPassword, salt);

    await conn.query('UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2', [passwordHash, row.user_id]);
    await conn.query('UPDATE password_reset_tokens SET used_at = NOW() WHERE id = $1', [row.id]);
    await conn.query(
      `UPDATE password_reset_tokens SET revoked_at = NOW() WHERE user_id = $1 AND id != $2 AND used_at IS NULL AND revoked_at IS NULL`,
      [row.user_id, row.id]
    );
    await conn.query(
      `UPDATE refresh_tokens SET is_revoked = TRUE, revoked_at = NOW(), revoke_reason = 'password_reset'
       WHERE user_id = $1 AND is_revoked = FALSE`,
      [row.user_id]
    );
    await conn.query(
      `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, target_type, target_id, authorized, details, ip_address)
       VALUES ($1, $2, $3, 'rto_password_reset_completed', 'user', $4, TRUE, 'Password reset completed', $5)`,
      [row.rto_office_id, row.rto_user_id, row.user_id, row.user_id, req.ip ? String(req.ip).slice(0, 64) : null]
    );

    await conn.commit();
    await revokeUserSockets(row.user_id, 'password_reset').catch(() => {});
    return res.json({
      success: true,
      message: 'Password updated successfully. Sign in with your new password.'
    });
  } catch (err) {
    await conn.rollback();
    console.error('Reset Password RTO Error:', err);
    return res.status(500).json({ success: false, message: 'Server error resetting password.' });
  } finally {
    conn.release();
  }
}

// ─── STRICT SINGLE-OFFICE PROTECTED OPERATIONAL ENDPOINTS ────────

const EMERGENCY_SELECT_SQL = `
  SELECT er.id, er.request_code, er.status, er.pickup_latitude, er.pickup_longitude, er.pickup_address,
         er.assigned_rto_office_id, er.jurisdiction_status, er.jurisdiction_resolution_method,
         er.jurisdiction_matched_locality, er.jurisdiction_confidence, er.jurisdiction_notes,
         er.selected_hospital_id, er.accepted_at, er.arrived_at, er.picked_up_at,
         er.hospital_selected_at, er.completed_at, er.cancellation_reason, er.created_at, er.updated_at,
         ro.rto_code, ro.office_name AS rto_office_name,
         p.full_name AS patient_name, p.blood_group, p.age AS patient_age, u.phone AS patient_phone,
         d.id AS driver_id, d.full_name AS driver_name, d.phone_number AS driver_phone,
         a.registration_number AS ambulance_registration, a.ambulance_type,
         h.name AS hospital_name, h.address AS hospital_address, h.latitude AS hospital_latitude, h.longitude AS hospital_longitude,
         rt.route_provider, rt.route_geometry, rt.route_summary, rt.distance_km AS route_distance_km, rt.duration_seconds AS route_eta_seconds, rt.is_road_route,
         rcr.id AS road_clearance_request_id, rcr.clearance_status, rcr.acknowledged_at, rcr.action_notes,
         COALESCE(alt.latitude, dl.latitude, rcr.ambulance_latitude) AS ambulance_latitude,
         COALESCE(alt.longitude, dl.longitude, rcr.ambulance_longitude) AS ambulance_longitude,
         COALESCE(alt.heading, dl.heading, 0) AS ambulance_heading,
         COALESCE(alt.speed, dl.speed, 0) AS ambulance_speed,
         COALESCE(alt.captured_at, dl.updated_at) AS ambulance_location_updated_at,
         alt.connection_state AS telemetry_state
  FROM emergency_requests er
  JOIN rto_offices ro ON er.assigned_rto_office_id = ro.id
  JOIN patients p ON er.patient_id = p.id
  JOIN users u ON p.user_id = u.id
  LEFT JOIN drivers d ON er.assigned_driver_id = d.id
  LEFT JOIN ambulances a ON d.id = a.driver_id
  LEFT JOIN hospitals h ON er.selected_hospital_id = h.id
  LEFT JOIN emergency_routes rt ON er.id = rt.emergency_request_id
  LEFT JOIN road_clearance_requests rcr ON er.id = rcr.emergency_request_id AND rcr.rto_office_id = er.assigned_rto_office_id
  LEFT JOIN ambulance_live_tracking alt ON er.id = alt.emergency_request_id
  LEFT JOIN driver_locations dl ON d.id = dl.driver_id
`;

function parseEmergencyRow(row) {
  let parsedRoute = null;
  if (row.route_geometry) {
    try {
      parsedRoute = typeof row.route_geometry === 'string' ? JSON.parse(row.route_geometry) : row.route_geometry;
    } catch (_) {}
  }
  return { ...row, route_geometry: parsedRoute };
}

async function getRtoDashboard(req, res) {
  try {
    const scope = await assertSingleOfficeScope(req, req.query.rtoOfficeId);
    if (!scope.allowed) return res.status(scope.status).json({ success: false, message: scope.message });
    const officeId = scope.officeId;

    const [activeRows, historyRows, driverStatRows, jurisdictions] = await Promise.all([
      query(
        `${EMERGENCY_SELECT_SQL}
         WHERE er.assigned_rto_office_id = $1
           AND er.status IN ('pending', 'searching', 'accepted', 'arrived', 'picked_up', 'hospital_selected')
         ORDER BY CASE er.status
           WHEN 'searching' THEN 1
           WHEN 'hospital_selected' THEN 2
           WHEN 'picked_up' THEN 3
           WHEN 'arrived' THEN 4
           WHEN 'accepted' THEN 5
           WHEN 'pending' THEN 6
           ELSE 7
         END, er.created_at DESC
         LIMIT 50`,
        [officeId]
      ),
      query(
        `${EMERGENCY_SELECT_SQL}
         WHERE er.assigned_rto_office_id = $1
           AND er.status IN ('completed', 'cancelled')
         ORDER BY er.updated_at DESC
         LIMIT 15`,
        [officeId]
      ),
      query(
        `SELECT COUNT(*)::int AS total_drivers,
                SUM(CASE WHEN d.verification_status = 'verified' THEN 1 ELSE 0 END)::int AS verified_drivers,
                SUM(CASE WHEN d.verification_status = 'pending' THEN 1 ELSE 0 END)::int AS pending_drivers,
                SUM(CASE WHEN d.verification_status = 'rejected' THEN 1 ELSE 0 END)::int AS rejected_drivers,
                SUM(CASE WHEN d.is_online = TRUE THEN 1 ELSE 0 END)::int AS online_drivers
         FROM drivers d
         LEFT JOIN driver_rto_assignments dra ON d.id = dra.driver_id AND dra.is_active = TRUE
         WHERE COALESCE(dra.rto_office_id, d.rto_office_id) = $1`,
        [officeId]
      ),
      listJurisdictionsByOffice(officeId)
    ]);

    const providerCaps = getProviderCapabilities();

    return res.json({
      success: true,
      office: {
        id: officeId,
        rtoCode: req.user.rtoCode,
        officeName: req.user.rtoOfficeName,
        city: req.user.rtoProfile?.rto_city || null,
        district: req.user.rtoProfile?.rto_district || null,
        state: req.user.rtoProfile?.rto_state || 'Maharashtra',
        latitude: req.user.rtoProfile?.rto_latitude ? parseFloat(req.user.rtoProfile.rto_latitude) : null,
        longitude: req.user.rtoProfile?.rto_longitude ? parseFloat(req.user.rtoProfile.rto_longitude) : null
      },
      jurisdictions,
      capabilities: {
        googleMapsServerConfigured: providerCaps.googleConfigured,
        routingProvider: providerCaps.routingMode,
        enableOsmFallback: providerCaps.enableOsmFallback
      },
      stats: {
        activeAlerts: activeRows.length,
        recentHistoryCount: historyRows.length,
        totalDrivers: Number(driverStatRows[0]?.total_drivers || 0),
        verifiedDrivers: Number(driverStatRows[0]?.verified_drivers || 0),
        pendingDrivers: Number(driverStatRows[0]?.pending_drivers || 0),
        rejectedDrivers: Number(driverStatRows[0]?.rejected_drivers || 0),
        onlineDrivers: Number(driverStatRows[0]?.online_drivers || 0)
      },
      emergencies: activeRows.map(parseEmergencyRow),
      recentHistory: historyRows.map(parseEmergencyRow)
    });
  } catch (err) {
    console.error('Get RTO Dashboard Error:', err);
    return res.status(500).json({ success: false, message: 'Server error loading RTO dashboard.' });
  }
}

async function listRtoEmergencies(req, res) {
  try {
    const scope = await assertSingleOfficeScope(req, req.query.rtoOfficeId);
    if (!scope.allowed) return res.status(scope.status).json({ success: false, message: scope.message });

    const scopeType = String(req.query.scope || 'active').toLowerCase();
    const statusFilter = req.query.status ? String(req.query.status).trim() : null;
    const search = req.query.q ? String(req.query.q).trim() : null;

    const conditions = ['er.assigned_rto_office_id = $1'];
    const params = [scope.officeId];

    if (scopeType === 'active') {
      conditions.push("er.status IN ('pending', 'searching', 'accepted', 'arrived', 'picked_up', 'hospital_selected')");
    } else if (scopeType === 'history') {
      conditions.push("er.status IN ('completed', 'cancelled')");
    }

    if (statusFilter) {
      params.push(statusFilter);
      conditions.push(`er.status = $${params.length}`);
    }
    if (search) {
      params.push(`%${search}%`);
      const p = `$${params.length}`;
      conditions.push(`(er.request_code ILIKE ${p} OR p.full_name ILIKE ${p} OR er.pickup_address ILIKE ${p} OR h.name ILIKE ${p})`);
    }

    const rows = await query(
      `${EMERGENCY_SELECT_SQL}
       WHERE ${conditions.join(' AND ')}
       ORDER BY er.updated_at DESC, er.id DESC
       LIMIT 100`,
      params
    );

    return res.json({
      success: true,
      count: rows.length,
      emergencies: rows.map(parseEmergencyRow)
    });
  } catch (err) {
    console.error('List RTO Emergencies Error:', err);
    return res.status(500).json({ success: false, message: 'Server error loading emergencies.' });
  }
}

async function listRtoEmergencyHistory(req, res) {
  req.query.scope = 'history';
  return listRtoEmergencies(req, res);
}

async function getRtoEmergencyDetail(req, res) {
  try {
    const emergencyId = parseInt(req.params.emergencyId, 10);
    const rows = await query(`${EMERGENCY_SELECT_SQL} WHERE er.id = $1 LIMIT 1`, [emergencyId]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Emergency request not found.' });
    }

    const row = rows[0];
    if (Number(row.assigned_rto_office_id) !== Number(req.user.rtoOfficeId)) {
      await writeRtoAuditLog({
        rtoOfficeId: req.user.rtoOfficeId,
        rtoUserId: req.user.rtoUserId,
        userId: req.user.id,
        action: 'unauthorized_emergency_view_blocked',
        targetType: 'emergency_request',
        targetId: emergencyId,
        authorized: false,
        details: `Blocked RTO ${req.user.rtoOfficeId} officer from inspecting emergency ${emergencyId} (assigned to RTO ${row.assigned_rto_office_id})`,
        ip: req.ip
      });
      return res.status(403).json({ success: false, message: 'Forbidden: Emergency belongs to another RTO jurisdiction.' });
    }

    const [breadcrumbs, statusHistory] = await Promise.all([
      query(
        'SELECT latitude, longitude, timestamp FROM location_history WHERE emergency_request_id = $1 ORDER BY id DESC LIMIT 100',
        [emergencyId]
      ),
      query(
        'SELECT id, old_status, new_status, notes, timestamp FROM request_status_history WHERE emergency_request_id = $1 ORDER BY id ASC',
        [emergencyId]
      )
    ]);

    return res.json({
      success: true,
      emergency: parseEmergencyRow(row),
      breadcrumbs,
      statusHistory
    });
  } catch (err) {
    console.error('Get RTO Emergency Detail Error:', err);
    return res.status(500).json({ success: false, message: 'Server error retrieving emergency detail.' });
  }
}

async function updateClearanceStatus(req, res) {
  const conn = await getTransactionConnection();
  try {
    const clearanceId = parseInt(req.params.clearanceId, 10);
    const { clearanceStatus, actionNotes } = req.body;

    if (!VALID_CLEARANCE_STATUSES.includes(clearanceStatus)) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: `clearanceStatus must be one of: ${VALID_CLEARANCE_STATUSES.join(', ')}`
      });
    }

    const rows = await conn.query(
      `SELECT rcr.*, er.patient_id, er.request_code
       FROM road_clearance_requests rcr
       JOIN emergency_requests er ON rcr.emergency_request_id = er.id
       WHERE rcr.id = $1 FOR UPDATE`,
      [clearanceId]
    );
    if (rows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Road clearance request not found.' });
    }

    const clearance = rows[0];
    if (Number(clearance.rto_office_id) !== Number(req.user.rtoOfficeId)) {
      await conn.rollback();
      await writeRtoAuditLog({
        rtoOfficeId: req.user.rtoOfficeId,
        rtoUserId: req.user.rtoUserId,
        userId: req.user.id,
        action: 'unauthorized_clearance_update_blocked',
        targetType: 'road_clearance_request',
        targetId: clearanceId,
        authorized: false,
        details: `Blocked cross-RTO clearance update by RTO ${req.user.rtoOfficeId} on RTO ${clearance.rto_office_id}`,
        ip: req.ip
      });
      return res.status(403).json({
        success: false,
        message: 'Forbidden: Road clearance request belongs to another RTO jurisdiction.'
      });
    }

    await conn.query(
      `UPDATE road_clearance_requests
       SET clearance_status = $1,
           acknowledged_by_rto_user_id = COALESCE(acknowledged_by_rto_user_id, $2),
           acknowledged_at = COALESCE(acknowledged_at, NOW()),
           action_notes = COALESCE($3, action_notes),
           updated_at = NOW()
       WHERE id = $4`,
      [clearanceStatus, req.user.rtoUserId || null, actionNotes ? String(actionNotes).trim() : null, clearanceId]
    );

    await conn.query(
      `UPDATE rto_notifications
       SET delivery_status = 'acknowledged',
           acknowledged_at = COALESCE(acknowledged_at, NOW()),
           updated_at = NOW()
       WHERE road_clearance_request_id = $1`,
      [clearanceId]
    );

    await conn.query(
      `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, target_type, target_id, authorized, details, ip_address)
       VALUES ($1, $2, $3, $4, 'road_clearance_request', $5, TRUE, $6, $7)`,
      [
        clearance.rto_office_id,
        req.user.rtoUserId || null,
        req.user.id,
        `clearance_${clearanceStatus}`,
        clearanceId,
        `${req.user.rtoProfile?.full_name || req.user.email} updated ${clearance.request_code} -> ${clearanceStatus}${actionNotes ? `: ${actionNotes}` : ''}`,
        req.ip ? String(req.ip).slice(0, 64) : null
      ]
    );

    await conn.commit();

    const updatedPayload = {
      roadClearanceRequestId: clearanceId,
      emergencyRequestId: clearance.emergency_request_id,
      requestCode: clearance.request_code,
      rtoOfficeId: clearance.rto_office_id,
      clearanceStatus,
      actionNotes: actionNotes ? String(actionNotes).trim() : clearance.action_notes || null,
      acknowledgedBy: req.user.rtoProfile?.full_name || req.user.email,
      acknowledgedAt: new Date().toISOString()
    };

    notifyClearanceUpdated({
      patientId: clearance.patient_id,
      driverId: clearance.driver_id,
      rtoOfficeId: clearance.rto_office_id,
      clearance: updatedPayload
    });

    return res.json({
      success: true,
      message: `Road clearance status updated to "${clearanceStatus}".`,
      clearance: updatedPayload
    });
  } catch (err) {
    await conn.rollback();
    console.error('Update Clearance Status Error:', err);
    return res.status(500).json({ success: false, message: 'Server error updating road clearance status.' });
  } finally {
    conn.release();
  }
}

async function listRtoDrivers(req, res) {
  try {
    const scope = await assertSingleOfficeScope(req, req.query.rtoOfficeId);
    if (!scope.allowed) return res.status(scope.status).json({ success: false, message: scope.message });

    const statusFilter = req.query.status ? String(req.query.status).trim().toLowerCase() : null;
    const conditions = ['COALESCE(dra.rto_office_id, d.rto_office_id) = $1'];
    const params = [scope.officeId];
    if (statusFilter && ['pending', 'verified', 'rejected'].includes(statusFilter)) {
      params.push(statusFilter);
      conditions.push(`d.verification_status = $${params.length}`);
    }

    const drivers = await query(
      `SELECT d.id, d.full_name, d.phone_number, d.email, d.driving_license_no, d.service_area,
              d.address, d.city, d.pincode,
              d.verification_status, d.is_online, d.verified_at, d.created_at, d.updated_at,
              COALESCE(dra.rto_office_id, d.rto_office_id) AS rto_office_id,
              COALESCE(ro.rto_code, d.selected_rto_code) AS rto_code,
              COALESCE(ro.office_name, d.selected_rto_name) AS rto_office_name,
              COALESCE(ro.state, d.selected_state_name) AS rto_state,
              COALESCE(ro.state_code, d.selected_state_code) AS rto_state_code,
              a.registration_number, a.ambulance_type, a.identification_details, a.equipment_details,
              verifier.email AS verified_by_email,
              COALESCE(
                (SELECT dvh.reason FROM driver_verification_history dvh
                 WHERE dvh.driver_id = d.id AND dvh.new_status = 'rejected'
                 ORDER BY dvh.id DESC LIMIT 1),
                (SELECT dd.rejection_reason FROM driver_documents dd
                 WHERE dd.driver_id = d.id AND dd.verification_status = 'rejected'
                 ORDER BY dd.id DESC LIMIT 1)
              ) AS rejection_reason
       FROM drivers d
       LEFT JOIN driver_rto_assignments dra ON d.id = dra.driver_id AND dra.is_active = TRUE
       LEFT JOIN rto_offices ro ON COALESCE(dra.rto_office_id, d.rto_office_id) = ro.id
       LEFT JOIN ambulances a ON d.id = a.driver_id
       LEFT JOIN users verifier ON d.verified_by_user_id = verifier.id
       WHERE ${conditions.join(' AND ')}
       ORDER BY CASE d.verification_status
         WHEN 'pending' THEN 1
         WHEN 'rejected' THEN 2
         WHEN 'verified' THEN 3
         ELSE 4
       END, d.created_at DESC`,
      params
    );

    const driverIds = drivers.map((d) => d.id);
    const docsByDriver = {};
    if (driverIds.length > 0) {
      const docs = await query(
        `SELECT id, driver_id, document_type, file_name, file_size_bytes, mime_type,
                verification_status, rejection_reason, verified_at, created_at
         FROM driver_documents
         WHERE driver_id = ANY($1::int[])
         ORDER BY id DESC`,
        [driverIds]
      );
      docs.forEach((doc) => {
        if (!docsByDriver[doc.driver_id]) docsByDriver[doc.driver_id] = [];
        docsByDriver[doc.driver_id].push(doc);
      });
    }

    return res.json({
      success: true,
      count: drivers.length,
      drivers: drivers.map((d) => ({ ...d, documents: docsByDriver[d.id] || [] }))
    });
  } catch (err) {
    console.error('List RTO Drivers Error:', err);
    return res.status(500).json({ success: false, message: 'Server error listing RTO drivers.' });
  }
}

async function verifyRtoDriverDocument(req, res) {
  const conn = await getTransactionConnection();
  try {
    const driverId = parseInt(req.params.driverId, 10);
    const documentId = parseInt(req.params.documentId, 10);
    const { action, rejectionReason } = req.body;

    if (!['approve', 'reject'].includes(action)) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'action must be "approve" or "reject".' });
    }

    if (action === 'reject' && (!rejectionReason || !String(rejectionReason).trim())) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Rejection reason is required when rejecting a driver document.' });
    }

    // Lock base driver row first, then optional active assignment and target document separately
    // (PostgreSQL forbids FOR UPDATE on the nullable side of an outer join: SQLSTATE 0A000).
    const drvLockRows = await conn.query(
      'SELECT id, full_name, rto_office_id FROM drivers WHERE id = $1 FOR UPDATE',
      [driverId]
    );
    if (drvLockRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Driver not found.' });
    }
    const drvLock = drvLockRows[0];

    const assignRows = await conn.query(
      `SELECT rto_office_id
       FROM driver_rto_assignments
       WHERE driver_id = $1 AND is_active = TRUE
       ORDER BY id DESC
       LIMIT 1 FOR UPDATE`,
      [driverId]
    );
    const effectiveRtoOfficeId = assignRows[0]?.rto_office_id || drvLock.rto_office_id;

    const docRows = await conn.query(
      `SELECT *
       FROM driver_documents
       WHERE id = $1 AND driver_id = $2
       FOR UPDATE`,
      [documentId, driverId]
    );
    if (docRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Driver document not found.' });
    }

    const doc = {
      ...docRows[0],
      full_name: drvLock.full_name,
      driver_rto_office_id: effectiveRtoOfficeId
    };
    if (Number(doc.driver_rto_office_id) !== Number(req.user.rtoOfficeId)) {
      await conn.rollback();
      await writeRtoAuditLog({
        rtoOfficeId: req.user.rtoOfficeId,
        rtoUserId: req.user.rtoUserId,
        userId: req.user.id,
        action: 'unauthorized_driver_doc_verify_blocked',
        targetType: 'driver_document',
        targetId: documentId,
        authorized: false,
        details: `Blocked RTO ${req.user.rtoOfficeId} officer from verifying document ${documentId} belonging to RTO ${doc.driver_rto_office_id}`,
        ip: req.ip
      });
      return res.status(403).json({ success: false, message: 'Forbidden: Driver belongs to another RTO jurisdiction.' });
    }

    const previousDocStatus = doc.verification_status;
    if (action === 'approve' && previousDocStatus === 'approved') {
      await conn.rollback();
      return res.status(409).json({
        success: false,
        code: 'DOCUMENT_ALREADY_APPROVED',
        message: 'This driver document is already approved.'
      });
    }

    const newStatus = action === 'approve' ? 'approved' : 'rejected';
    const cleanReason = action === 'reject' ? String(rejectionReason).trim() : null;

    await conn.query(
      `UPDATE driver_documents
       SET verification_status = $1, verified_by_user_id = $2, verified_at = NOW(), rejection_reason = $3
       WHERE id = $4`,
      [newStatus, req.user.id, cleanReason, documentId]
    );

    if (action === 'reject') {
      await conn.query(
        `UPDATE drivers
         SET verification_status = 'rejected', verified_by_user_id = $1, verified_at = NOW(), is_online = FALSE
         WHERE id = $2`,
        [req.user.id, driverId]
      );
    }

    await conn.query(
      `INSERT INTO driver_verification_history
         (driver_id, driver_document_id, rto_office_id, previous_status, new_status, actor_user_id, reason, state_code, rto_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        driverId,
        documentId,
        doc.driver_rto_office_id,
        previousDocStatus,
        newStatus,
        req.user.id,
        cleanReason,
        req.user.rtoProfile?.rto_state_code || null,
        req.user.rtoCode || null
      ]
    );

    await conn.query(
      `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, target_type, target_id, authorized, details, ip_address)
       VALUES ($1, $2, $3, $4, 'driver_document', $5, TRUE, $6, $7)`,
      [
        doc.driver_rto_office_id,
        req.user.rtoUserId,
        req.user.id,
        `driver_document_${newStatus}`,
        documentId,
        `Document ${doc.document_type} for driver ${doc.full_name} marked ${newStatus}${cleanReason ? ` (${cleanReason})` : ''}`,
        req.ip ? String(req.ip).slice(0, 64) : null
      ]
    );

    const allDocs = await conn.query(
      'SELECT document_type, verification_status FROM driver_documents WHERE driver_id = $1 ORDER BY id DESC',
      [driverId]
    );
    const allApproved = allDocs.length > 0 && allDocs.every((d) => d.verification_status === 'approved');

    await conn.commit();
    return res.json({
      success: true,
      message: `Driver document marked ${newStatus}.`,
      documentId,
      driverId,
      verificationStatus: newStatus,
      allDocumentsApproved: allApproved
    });
  } catch (err) {
    await conn.rollback();
    console.error('Verify Driver Document Error:', err);
    return res.status(500).json({ success: false, message: 'Server error reviewing driver document.' });
  } finally {
    conn.release();
  }
}

async function verifyRtoDriver(req, res) {
  const conn = await getTransactionConnection();
  try {
    const driverId = parseInt(req.params.driverId, 10);
    const { action, rejectionReason, reason } = req.body;
    if (!['approve', 'reject'].includes(action)) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'action must be "approve" or "reject".' });
    }
    const cleanReasonText = String(rejectionReason || reason || '').trim();
    if (action === 'reject' && !cleanReasonText) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'Rejection reason is required when rejecting a driver.' });
    }

    // Lock base driver row and active assignment separately inside the same transaction
    // so PostgreSQL never hits SQLSTATE 0A000 (FOR UPDATE on nullable outer join side).
    const drvRows = await conn.query(
      `SELECT id, full_name, verification_status AS previous_status, rto_office_id
       FROM drivers
       WHERE id = $1
       FOR UPDATE`,
      [driverId]
    );
    if (drvRows.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Driver not found.' });
    }

    const assignRows = await conn.query(
      `SELECT rto_office_id
       FROM driver_rto_assignments
       WHERE driver_id = $1 AND is_active = TRUE
       ORDER BY id DESC
       LIMIT 1 FOR UPDATE`,
      [driverId]
    );

    const drv = {
      id: drvRows[0].id,
      full_name: drvRows[0].full_name,
      previous_status: drvRows[0].previous_status,
      rto_office_id: assignRows[0]?.rto_office_id || drvRows[0].rto_office_id
    };

    if (Number(drv.rto_office_id) !== Number(req.user.rtoOfficeId)) {
      await conn.rollback();
      await writeRtoAuditLog({
        rtoOfficeId: req.user.rtoOfficeId,
        rtoUserId: req.user.rtoUserId,
        userId: req.user.id,
        action: 'unauthorized_driver_verify_blocked',
        targetType: 'driver',
        targetId: driverId,
        authorized: false,
        details: `Blocked RTO ${req.user.rtoOfficeId} officer from verifying driver ${driverId} (RTO ${drv.rto_office_id})`,
        ip: req.ip
      });
      return res.status(403).json({ success: false, message: 'Forbidden: Driver belongs to another RTO jurisdiction.' });
    }

    if (action === 'approve' && drv.previous_status === 'verified') {
      await conn.rollback();
      return res.status(409).json({
        success: false,
        code: 'DRIVER_ALREADY_VERIFIED',
        message: 'Driver account is already verified. Duplicate approval blocked.'
      });
    }

    // Lock driver's uploaded documents inside the same transaction to validate completeness and avoid concurrent races
    const docRows = await conn.query(
      `SELECT id, document_type, verification_status
       FROM driver_documents
       WHERE driver_id = $1
       ORDER BY id DESC
       FOR UPDATE`,
      [driverId]
    );

    if (action === 'approve') {
      if (docRows.length === 0) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          code: 'DOCUMENTS_REQUIRED',
          message: 'Cannot approve driver before Driving License (DL) and Vehicle RC documents are uploaded.'
        });
      }

      const latestByType = new Map();
      for (const d of docRows) {
        if (!latestByType.has(d.document_type)) {
          latestByType.set(d.document_type, d);
        }
      }
      const rejectedLatest = Array.from(latestByType.values()).filter((d) => d.verification_status === 'rejected');
      if (rejectedLatest.length > 0) {
        await conn.rollback();
        return res.status(400).json({
          success: false,
          code: 'REJECTED_DOCUMENTS_PENDING_REUPLOAD',
          message: `Cannot approve driver while ${rejectedLatest.map((d) => d.document_type).join(', ')} remains rejected.`
        });
      }
    }

    const nextVerif = action === 'approve' ? 'verified' : 'rejected';
    const nextDocVerif = action === 'approve' ? 'approved' : 'rejected';
    const cleanReason = action === 'reject' ? cleanReasonText : null;

    await conn.query(
      `UPDATE drivers
       SET verification_status = $1, verified_by_user_id = $2, verified_at = NOW(),
           is_online = CASE WHEN $3::boolean THEN is_online ELSE FALSE END
       WHERE id = $4`,
      [nextVerif, req.user.id, nextVerif === 'verified', driverId]
    );

    if (action === 'approve') {
      await conn.query(
        `UPDATE driver_documents
         SET verification_status = 'approved', verified_by_user_id = $1, verified_at = NOW(), rejection_reason = NULL
         WHERE driver_id = $2 AND verification_status = 'pending'`,
        [req.user.id, driverId]
      );
    } else {
      await conn.query(
        `UPDATE driver_documents
         SET verification_status = $1, verified_by_user_id = $2, verified_at = NOW(), rejection_reason = $3
         WHERE driver_id = $4`,
        [nextDocVerif, req.user.id, cleanReason, driverId]
      );
    }

    await conn.query(
      `INSERT INTO driver_verification_history
         (driver_id, rto_office_id, previous_status, new_status, actor_user_id, reason, state_code, rto_code)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        driverId,
        drv.rto_office_id,
        drv.previous_status,
        nextVerif,
        req.user.id,
        cleanReason,
        req.user.rtoProfile?.rto_state_code || null,
        req.user.rtoCode || null
      ]
    );

    await conn.query(
      `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, target_type, target_id, authorized, details, ip_address)
       VALUES ($1, $2, $3, $4, 'driver', $5, TRUE, $6, $7)`,
      [
        drv.rto_office_id,
        req.user.rtoUserId,
        req.user.id,
        `driver_${nextVerif}`,
        driverId,
        `Driver ${drv.full_name} marked ${nextVerif}${cleanReason ? ` (${cleanReason})` : ''}`,
        req.ip ? String(req.ip).slice(0, 64) : null
      ]
    );

    await conn.commit();
    return res.json({
      success: true,
      message: `Driver verification updated to ${nextVerif}.`,
      driverId,
      verificationStatus: nextVerif,
      rejectionReason: cleanReason
    });
  } catch (err) {
    await conn.rollback();
    console.error('Verify RTO Driver Error:', err);
    return res.status(500).json({ success: false, message: 'Server error verifying driver.' });
  } finally {
    conn.release();
  }
}

async function getRtoAuditLogs(req, res) {
  try {
    const scope = await assertSingleOfficeScope(req, req.query.rtoOfficeId);
    if (!scope.allowed) return res.status(scope.status).json({ success: false, message: scope.message });

    const logs = await query(
      `SELECT ral.*, ro.rto_code, ro.office_name AS rto_office_name
       FROM rto_access_logs ral
       JOIN rto_offices ro ON ral.rto_office_id = ro.id
       WHERE ral.rto_office_id = $1
       ORDER BY ral.id DESC
       LIMIT 100`,
      [scope.officeId]
    );
    return res.json({ success: true, logs });
  } catch (err) {
    console.error('Get RTO Audit Logs Error:', err);
    return res.status(500).json({ success: false, message: 'Server error loading audit logs.' });
  }
}

async function getRtoReportsSummary(req, res) {
  try {
    const scope = await assertSingleOfficeScope(req, req.query.rtoOfficeId);
    if (!scope.allowed) return res.status(scope.status).json({ success: false, message: scope.message });

    const [byEmergencyStatus, byClearanceStatus, notificationHealth] = await Promise.all([
      query(
        `SELECT status, COUNT(*)::int AS count
         FROM emergency_requests WHERE assigned_rto_office_id = $1 GROUP BY status`,
        [scope.officeId]
      ),
      query(
        `SELECT clearance_status, COUNT(*)::int AS count
         FROM road_clearance_requests WHERE rto_office_id = $1 GROUP BY clearance_status`,
        [scope.officeId]
      ),
      query(
        `SELECT delivery_status, COUNT(*)::int AS count, MAX(retry_count)::int AS max_retries
         FROM rto_notifications WHERE rto_office_id = $1 GROUP BY delivery_status`,
        [scope.officeId]
      )
    ]);

    return res.json({
      success: true,
      summary: { byEmergencyStatus, byClearanceStatus, notificationHealth }
    });
  } catch (err) {
    console.error('Get RTO Reports Error:', err);
    return res.status(500).json({ success: false, message: 'Server error loading reports.' });
  }
}

module.exports = {
  listRtoOffices,
  listPublicJurisdictions,
  registerRtoOfficer,
  resubmitRtoApplicationDocuments,
  checkRtoApplicationStatus,
  loginRtoPortal,
  forgotPasswordRto,
  resetPasswordRto,
  getRtoDashboard,
  listRtoEmergencies,
  listRtoEmergencyHistory,
  getRtoEmergencyDetail,
  updateClearanceStatus,
  listRtoDrivers,
  verifyRtoDriverDocument,
  verifyRtoDriver,
  getRtoAuditLogs,
  getRtoReportsSummary,
  writeRtoAuditLog,
  sendVerificationFileResponse,
  validateStrongPassword
};
