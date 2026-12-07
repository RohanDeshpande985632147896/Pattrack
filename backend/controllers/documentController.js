/**
 * DRIVER DOCUMENT UPLOAD & ADMIN / RTO VERIFICATION
 * ─────────────────────────────────────────────────────────────────
 * Security:
 * - Files stored in Private Supabase Storage bucket (`driver-documents`)
 *   with safe local vault fallback during offline isolated test runs.
 * - Documents served ONLY through authenticated, authorized endpoints
 *   or short-lived signed URLs (never public bucket URLs).
 * - File type validation (MIME + extension + magic bytes signature + SHA-256).
 * - File size capped at 10 MB per document; rejects empty files.
 */

const path = require('path');
const fs = require('fs');
const { query, getTransactionConnection } = require('../config/db');
const {
  PRIVATE_BUCKETS,
  verifyFileMagicBytes,
  uploadPrivateFile,
  downloadPrivateFile,
  createSignedAccessUrl,
  deletePrivateFile
} = require('../services/storageService');

function removeFileSafe(filePath) {
  if (filePath && fs.existsSync(filePath)) {
    try {
      fs.unlinkSync(filePath);
    } catch (_) {}
  }
}

/**
 * Upload a driver document.
 * Expects multipart/form-data with fields: document_type, document (file)
 */
async function uploadDocument(req, res) {
  const conn = await getTransactionConnection();
  let uploadedObject = null;
  try {
    const driverId = req.user.driverId;
    if (!driverId) {
      await conn.rollback();
      removeFileSafe(req.file?.path);
      return res.status(400).json({ success: false, message: 'Driver profile required.' });
    }

    if (!req.file) {
      await conn.rollback();
      return res.status(400).json({
        success: false,
        message: 'No file uploaded. Send document as multipart/form-data field "document".'
      });
    }

    const { document_type } = req.body;
    if (!document_type || !document_type.trim()) {
      await conn.rollback();
      removeFileSafe(req.file.path);
      return res.status(400).json({
        success: false,
        message: 'document_type is required (e.g. "driving_license", "vehicle_rc", "insurance").'
      });
    }

    uploadedObject = await uploadPrivateFile({
      bucket: PRIVATE_BUCKETS.DRIVER_DOCS,
      prefixPath: `drivers/${driverId}`,
      file: req.file
    });

    const cleanDocType = document_type.trim().slice(0, 80);

    const docRes = await conn.query(
      `INSERT INTO driver_documents
       (driver_id, document_type, storage_bucket, storage_path, sha256_checksum,
        document_url, verification_status, file_name, file_size_bytes, mime_type, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, $8, $9, NOW())
       RETURNING id`,
      [
        driverId,
        cleanDocType,
        uploadedObject.bucket,
        uploadedObject.storagePath,
        uploadedObject.sha256Checksum,
        uploadedObject.storedName,
        uploadedObject.originalName,
        uploadedObject.sizeBytes,
        uploadedObject.mimeType
      ]
    );

    await conn.query(
      `INSERT INTO secure_file_registry
       (original_name, stored_name, storage_bucket, storage_path, sha256_checksum, mime_type, size_bytes, uploader_user_id, purpose)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'driver_document')`,
      [
        uploadedObject.originalName,
        uploadedObject.storedName,
        uploadedObject.bucket,
        uploadedObject.storagePath,
        uploadedObject.sha256Checksum,
        uploadedObject.mimeType,
        uploadedObject.sizeBytes,
        req.user.id
      ]
    );

    await conn.query(
      `UPDATE drivers SET verification_status = 'pending', is_online = FALSE, updated_at = NOW()
       WHERE id = $1 AND verification_status = 'rejected'`,
      [driverId]
    );

    await conn.commit();

    return res.status(201).json({
      success: true,
      message: 'Document uploaded. Pending admin verification.',
      document: {
        id: docRes[0]?.id,
        documentType: cleanDocType,
        fileName: uploadedObject.originalName,
        fileSizeBytes: uploadedObject.sizeBytes,
        mimeType: uploadedObject.mimeType,
        storageProvider: uploadedObject.provider,
        sha256Checksum: uploadedObject.sha256Checksum,
        verificationStatus: 'pending',
        uploadedAt: new Date().toISOString()
      }
    });
  } catch (err) {
    await conn.rollback();
    if (uploadedObject) {
      await deletePrivateFile(uploadedObject);
    }
    removeFileSafe(req.file?.path);
    console.error('Document upload error:', err);
    return res.status(err.status || 500).json({
      success: false,
      message: err.status ? err.message : 'Server error uploading document: ' + err.message
    });
  } finally {
    conn.release();
  }
}

/**
 * Serve a document securely (assigned RTO officer, admin, or owning driver only).
 * Supports `?mode=signed-url` JSON response or binary proxy stream.
 * Documents are NEVER publicly accessible.
 */
async function serveDocument(req, res) {
  try {
    const { documentId } = req.params;
    const user = req.user;

    const rows = await query(
      `SELECT dd.*, d.user_id AS driver_user_id,
              COALESCE(dra.rto_office_id, d.rto_office_id) AS driver_rto_office_id
       FROM driver_documents dd
       JOIN drivers d ON dd.driver_id = d.id
       LEFT JOIN driver_rto_assignments dra ON d.id = dra.driver_id AND dra.is_active = TRUE
       WHERE dd.id = $1 LIMIT 1`,
      [documentId]
    );

    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Document not found.' });
    }

    const doc = rows[0];

    const isOwner = Number(doc.driver_user_id) === Number(user.id);
    const isAdmin = user.role === 'admin';
    const isAssignedRtoOfficer =
      user.role === 'rto_officer' &&
      user.rtoApprovalStatus === 'approved' &&
      Number(user.rtoOfficeId) === Number(doc.driver_rto_office_id);

    if (!isAdmin && !isOwner && !isAssignedRtoOfficer) {
      return res.status(403).json({ success: false, message: 'Access denied.' });
    }

    if (req.query.mode === 'signed-url') {
      const signed = await createSignedAccessUrl({
        bucket: doc.storage_bucket || PRIVATE_BUCKETS.DRIVER_DOCS,
        storagePath: doc.storage_path
      });
      if (signed) {
        return res.json({
          success: true,
          documentId: doc.id,
          ...signed
        });
      }
    }

    const downloaded = await downloadPrivateFile({
      bucket: doc.storage_bucket || PRIVATE_BUCKETS.DRIVER_DOCS,
      storagePath: doc.storage_path,
      fallbackUrl: doc.document_url,
      expectedSha256: doc.sha256_checksum || null
    });

    if (!downloaded) {
      return res.status(404).json({ success: false, message: 'Document file not found in private storage.' });
    }

    const downloadName = path.basename(doc.file_name || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
    res.set('Content-Type', doc.mime_type || 'application/octet-stream');
    res.set('Content-Disposition', `attachment; filename="${downloadName}"`);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'no-store');
    return res.send(downloaded.buffer);
  } catch (err) {
    console.error('Serve document error:', err);
    return res.status(500).json({ success: false, message: 'Server error retrieving document.' });
  }
}

async function listMyDocuments(req, res) {
  try {
    const driverId = req.user.driverId;
    if (!driverId) {
      return res.status(400).json({ success: false, message: 'Driver profile required.' });
    }

    const docs = await query(
      `SELECT id, document_type, file_name, file_size_bytes, mime_type,
              verification_status, rejection_reason, verified_at, created_at
       FROM driver_documents WHERE driver_id = $1 ORDER BY created_at DESC, id DESC`,
      [driverId]
    );

    return res.json({ success: true, documents: docs });
  } catch (err) {
    console.error('List documents error:', err);
    return res.status(500).json({ success: false, message: 'Server error listing documents.' });
  }
}

// ─── ADMIN ENDPOINTS ────────────────────────────────────────────

async function adminListPendingDocuments(req, res) {
  try {
    const docs = await query(
      `SELECT dd.id, dd.driver_id, dd.document_type, dd.file_name, dd.file_size_bytes,
              dd.mime_type, dd.verification_status, dd.created_at,
              d.full_name AS driver_name, d.email, d.driving_license_no
       FROM driver_documents dd
       JOIN drivers d ON dd.driver_id = d.id
       WHERE dd.verification_status = 'pending'
       ORDER BY dd.created_at ASC`
    );
    return res.json({ success: true, documents: docs });
  } catch (err) {
    console.error('Admin list pending docs error:', err);
    return res.status(500).json({ success: false, message: 'Server error.' });
  }
}

async function adminListDriverDocuments(req, res) {
  try {
    const { driverId } = req.params;
    const docs = await query(
      `SELECT dd.id, dd.driver_id, dd.document_type, dd.file_name, dd.file_size_bytes,
              dd.mime_type, dd.verification_status, dd.rejection_reason,
              dd.verified_by_user_id, dd.verified_at, dd.created_at
       FROM driver_documents dd
       WHERE dd.driver_id = $1
       ORDER BY dd.created_at DESC, dd.id DESC`,
      [driverId]
    );
    return res.json({ success: true, documents: docs });
  } catch (err) {
    console.error('Admin list driver docs error:', err);
    return res.status(500).json({ success: false, message: 'Server error.' });
  }
}

async function adminVerifyDocument(req, res) {
  const conn = await getTransactionConnection();
  try {
    const { documentId } = req.params;
    const { action, rejection_reason } = req.body;

    if (!['approve', 'reject'].includes(action)) {
      await conn.rollback();
      return res.status(400).json({ success: false, message: 'action must be "approve" or "reject".' });
    }

    const docs = await conn.query(
      'SELECT dd.*, d.id AS drv_id FROM driver_documents dd JOIN drivers d ON dd.driver_id = d.id WHERE dd.id = $1 FOR UPDATE',
      [documentId]
    );

    if (docs.length === 0) {
      await conn.rollback();
      return res.status(404).json({ success: false, message: 'Document not found.' });
    }

    const doc = docs[0];
    const newStatus = action === 'approve' ? 'approved' : 'rejected';

    await conn.query(
      `UPDATE driver_documents
       SET verification_status = $1, verified_at = NOW(), verified_by_user_id = $2, rejection_reason = $3, updated_at = NOW()
       WHERE id = $4`,
      [newStatus, req.user.id, action === 'reject' ? (rejection_reason || 'Document rejected by admin') : null, documentId]
    );

    const allDocs = await conn.query(
      'SELECT id, document_type, verification_status FROM driver_documents WHERE driver_id = $1 ORDER BY id DESC',
      [doc.drv_id]
    );

    const latestByType = new Map();
    for (const d of allDocs) {
      if (!latestByType.has(d.document_type)) {
        latestByType.set(d.document_type, d.verification_status);
      }
    }

    const latestStatuses = Array.from(latestByType.values());
    let driverStatus = 'pending';
    if (latestStatuses.some((s) => s === 'rejected')) {
      driverStatus = 'rejected';
    } else if (latestStatuses.length > 0 && latestStatuses.every((s) => s === 'approved')) {
      driverStatus = 'verified';
    }

    await conn.query(
      `UPDATE drivers
       SET verification_status = $1,
           verified_by_user_id = $2,
           verified_at = NOW(),
           is_online = CASE WHEN $1 <> 'verified' THEN FALSE ELSE is_online END,
           updated_at = NOW()
       WHERE id = $3`,
      [driverStatus, req.user.id, doc.drv_id]
    );

    await conn.commit();

    return res.json({
      success: true,
      message: `Document ${newStatus}. Driver verification status: ${driverStatus}.`,
      documentId: parseInt(documentId, 10),
      documentStatus: newStatus,
      driverVerificationStatus: driverStatus,
      verifiedBy: req.user.id,
      verifiedAt: new Date().toISOString()
    });
  } catch (err) {
    await conn.rollback();
    console.error('Admin verify document error:', err);
    return res.status(500).json({ success: false, message: 'Server error verifying document.' });
  } finally {
    conn.release();
  }
}

async function adminListDriverVerifications(req, res) {
  try {
    const drivers = await query(
      `SELECT d.id, d.full_name, d.email, d.driving_license_no, d.service_area,
              d.verification_status, d.verified_by_user_id, d.verified_at, d.created_at,
              COUNT(dd.id)::int AS total_documents,
              SUM(CASE WHEN dd.verification_status = 'approved' THEN 1 ELSE 0 END)::int AS approved_docs,
              SUM(CASE WHEN dd.verification_status = 'pending' THEN 1 ELSE 0 END)::int AS pending_docs,
              SUM(CASE WHEN dd.verification_status = 'rejected' THEN 1 ELSE 0 END)::int AS rejected_docs
       FROM drivers d
       LEFT JOIN driver_documents dd ON d.id = dd.driver_id
       GROUP BY d.id
       ORDER BY d.created_at DESC`
    );
    return res.json({ success: true, drivers });
  } catch (err) {
    console.error('Admin list driver verifications error:', err);
    return res.status(500).json({ success: false, message: 'Server error.' });
  }
}

module.exports = {
  verifyFileMagicBytes,
  removeFileSafe,
  uploadDocument,
  serveDocument,
  listMyDocuments,
  adminListPendingDocuments,
  adminListDriverDocuments,
  adminVerifyDocument,
  adminListDriverVerifications
};
