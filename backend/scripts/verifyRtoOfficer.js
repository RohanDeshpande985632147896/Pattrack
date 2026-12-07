/**
 * PATTRACK — OPERATOR INITIAL OFFICER ACTIVATION & VERIFICATION CLI (POSTGRESQL)
 * ──────────────────────────────────────────────────────────────────────────────
 * Security & Onboarding Model:
 * - Zero hardcoded accounts, passwords, or self-approval backdoors.
 * - Initial officer activation for ANY new or zero-officer RTO office is
 *   executed offline by the Pattrack owner/operator AFTER inspecting the
 *   applicant's uploaded official ID proof in private Supabase Storage (or local vault).
 * - Requires explicit `--rto-code <CODE>` on `--approve` so an operator can
 *   never accidentally approve an officer into the wrong RTO office.
 * - Verifies uploaded ID proof existence, magic-byte integrity & SHA-256
 *   before activating any account.
 *
 * Usage:
 *   node scripts/verifyRtoOfficer.js --help
 *   node scripts/verifyRtoOfficer.js --offices
 *   node scripts/verifyRtoOfficer.js --list [--rto-code MH-05] [--status pending]
 *   node scripts/verifyRtoOfficer.js --inspect --email <email> | --application-ref <ref> | --id <rtoUserId>
 *   node scripts/verifyRtoOfficer.js --approve --rto-code <CODE> (--email <email> | --application-ref <ref> | --id <id>) [--notes "..."] [--reopen]
 *   node scripts/verifyRtoOfficer.js --reject (--email <email> | --application-ref <ref> | --id <id>) [--rto-code <CODE>] --reason "..."
 *   node scripts/verifyRtoOfficer.js --add-office --rto-code <CODE> --office-name "<Name>" --city "<City>" --address "<Address>" [--district "<District>"] [--state "Maharashtra"]
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { getDbConnectionOptions, pool } = require('../config/db');
const {
  PRIVATE_BUCKETS,
  verifyMagicBytesBuffer,
  downloadPrivateFile
} = require('../services/storageService');
const { sendRtoApplicationDecisionEmail } = require('../services/emailService');

function printHelp() {
  console.log(`
Pattrack Operator RTO Officer Verification & First-Officer Activation CLI (PostgreSQL)

Commands:
  --offices
      List every registered RTO office, active approved officer count, pending count,
      and whether initial Pattrack operator activation is required.

  --list [--rto-code <CODE>] [--status <pending|approved|rejected|suspended>]
      List RTO officer registration applications (default command).

  --inspect (--email <email> | --application-ref <ref> | --id <rtoUserId>) [--rto-code <CODE>]
      Inspect officer identity details, office bootstrap status, and uploaded ID proof
      integrity in private storage.

  --approve --rto-code <CODE> (--email <email> | --application-ref <ref> | --id <id>) [--notes "..."] [--reopen]
      Verify uploaded document integrity and activate the RTO officer strictly
      for the specified --rto-code office (works for the first officer of any office).

  --reject (--email <email> | --application-ref <ref> | --id <id>) [--rto-code <CODE>] --reason "<reason>"
      Reject a pending officer application with an audited reason.

  --add-office --rto-code <CODE> --office-name "<Name>" --city "<City>" --address "<Address>" [--district "<Dist>"] [--state "Maharashtra"] [--phone "<Phone>"] [--official-email "<Email>"] [--lat <LAT> --lng <LNG>]
      Onboard and verify a brand-new RTO customer office so its first officer can register.
`);
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h') {
      args.help = true;
      continue;
    }
    if (!token.startsWith('--')) continue;
    const eqIdx = token.indexOf('=');
    if (eqIdx > 2) {
      args[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      args[key] = true;
    } else {
      args[key] = next;
      i += 1;
    }
  }
  return args;
}

async function inspectUploadedDoc(doc) {
  try {
    const downloaded = await downloadPrivateFile({
      bucket: doc.storage_bucket || PRIVATE_BUCKETS.RTO_DOCS,
      storagePath: doc.storage_path,
      fallbackUrl: doc.document_url,
      expectedSha256: doc.sha256_checksum || null
    });
    if (!downloaded || !Buffer.isBuffer(downloaded.buffer)) {
      return {
        storageProvider: doc.storage_path?.includes('/') ? 'supabase' : 'local',
        existsInStorage: false,
        actualBytes: 0,
        magicBytesValid: false,
        sha256: null
      };
    }

    const sha256 = crypto.createHash('sha256').update(downloaded.buffer).digest('hex');
    const magicBytesValid = downloaded.buffer.length > 0 && verifyMagicBytesBuffer(downloaded.buffer, doc.mime_type);
    return {
      storageProvider: downloaded.provider,
      storageBucket: doc.storage_bucket || PRIVATE_BUCKETS.RTO_DOCS,
      storagePath: doc.storage_path || doc.document_url,
      existsInStorage: true,
      actualBytes: downloaded.buffer.length,
      magicBytesValid,
      sha256
    };
  } catch (err) {
    return {
      storageProvider: doc.storage_path?.includes('/') ? 'supabase' : 'local',
      existsInStorage: false,
      actualBytes: 0,
      magicBytesValid: false,
      sha256: null,
      error: err.message
    };
  }
}

function buildTargetWhere(args) {
  const email = typeof args.email === 'string' ? args.email.trim().toLowerCase() : null;
  const appRef = typeof args['application-ref'] === 'string' ? args['application-ref'].trim().toUpperCase() : null;
  const id = args.id !== undefined && args.id !== true ? parseInt(args.id, 10) : null;

  if (!email && !appRef && (!Number.isInteger(id) || id <= 0)) {
    throw new Error('Specify a target officer with --email <email>, --application-ref <ref>, or --id <rtoUserId>.');
  }
  if (Number.isInteger(id) && id > 0) return { where: 'ru.id = $1', param: id };
  if (appRef) return { where: 'UPPER(ru.application_ref) = $1', param: appRef };
  return { where: 'LOWER(u.email) = $1', param: email };
}

async function fetchTargetOfficer(client, args, lockRow = false) {
  const { where, param } = buildTargetWhere(args);
  const { rows } = await client.query(
    `SELECT ru.*, u.email, u.phone, u.role AS user_role, u.is_active AS user_is_active,
            ro.rto_code, ro.office_name, ro.city AS office_city,
            ro.is_active AS office_is_active, ro.is_verified AS office_is_verified
     FROM rto_users ru
     JOIN users u ON ru.user_id = u.id
     JOIN rto_offices ro ON ru.rto_office_id = ro.id
     WHERE ${where}
     LIMIT 1 ${lockRow ? 'FOR UPDATE OF ru' : ''}`,
    [param]
  );
  if (rows.length === 0) {
    throw new Error('Matching RTO Officer registration was not found.');
  }
  const target = rows[0];
  if (target.user_role !== 'rto_officer') {
    throw new Error(`Refusing action: user role is "${target.user_role}", expected "rto_officer".`);
  }
  const requestedRtoCode = typeof args['rto-code'] === 'string' ? args['rto-code'].trim().toUpperCase() : null;
  if (requestedRtoCode && String(target.rto_code).toUpperCase() !== requestedRtoCode) {
    throw new Error(
      `RTO office mismatch: applicant belongs to "${target.rto_code}" (${target.office_name}), not "${requestedRtoCode}".`
    );
  }
  return target;
}

async function handleListOffices(client) {
  const { rows } = await client.query(
    `SELECT ro.id, ro.rto_code, ro.office_name, ro.city, ro.is_verified, ro.is_active,
            COUNT(DISTINCT CASE WHEN ru.approval_status = 'approved' AND u.is_active = TRUE THEN ru.id END)::int AS approved_officers,
            COUNT(DISTINCT CASE WHEN ru.approval_status = 'pending' THEN ru.id END)::int AS pending_officers,
            CASE
              WHEN COUNT(DISTINCT CASE WHEN ru.approval_status = 'approved' AND u.is_active = TRUE THEN ru.id END) = 0
              THEN 'NEEDS_FIRST_OFFICER_CLI'
              ELSE 'ACTIVE_PEER_VERIFICATION'
            END AS bootstrap_status
     FROM rto_offices ro
     LEFT JOIN rto_users ru ON ro.id = ru.rto_office_id
     LEFT JOIN users u ON ru.user_id = u.id
     GROUP BY ro.id
     ORDER BY ro.rto_code ASC`
  );
  console.table(rows);
}

async function handleListOfficers(client, args) {
  const filters = [];
  const params = [];
  if (typeof args['rto-code'] === 'string' && args['rto-code'].trim()) {
    params.push(args['rto-code'].trim().toUpperCase());
    filters.push(`UPPER(ro.rto_code) = $${params.length}`);
  }
  if (typeof args.status === 'string' && args.status.trim()) {
    params.push(args.status.trim().toLowerCase());
    filters.push(`ru.approval_status = $${params.length}`);
  }
  const whereSql = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';

  const { rows } = await client.query(
    `SELECT ru.id, ru.application_ref, ru.full_name, u.email, u.phone, u.is_active,
            ro.rto_code, ro.office_name, ru.designation, ru.badge_number, ru.approval_status,
            COUNT(rvd.id)::int AS doc_count,
            (SELECT COUNT(*)::int
             FROM rto_users ru2
             JOIN users u2 ON ru2.user_id = u2.id
             WHERE ru2.rto_office_id = ru.rto_office_id AND ru2.approval_status = 'approved' AND u2.is_active = TRUE) AS office_approved_officers
     FROM rto_users ru
     JOIN users u ON ru.user_id = u.id
     JOIN rto_offices ro ON ru.rto_office_id = ro.id
     LEFT JOIN rto_verification_documents rvd ON ru.id = rvd.rto_user_id
     ${whereSql}
     GROUP BY ru.id, u.email, u.phone, u.is_active, ro.rto_code, ro.office_name
     ORDER BY CASE ru.approval_status
       WHEN 'pending' THEN 1
       WHEN 'approved' THEN 2
       WHEN 'rejected' THEN 3
       WHEN 'suspended' THEN 4
       ELSE 5
     END, ru.id DESC`,
    params
  );
  console.table(rows);
}

async function handleInspectOfficer(client, args) {
  const target = await fetchTargetOfficer(client, args, false);
  const { rows: countRows } = await client.query(
    `SELECT COUNT(*)::int AS cnt
     FROM rto_users ru
     JOIN users u ON ru.user_id = u.id
     WHERE ru.rto_office_id = $1 AND ru.approval_status = 'approved' AND u.is_active = TRUE AND ru.id != $2`,
    [target.rto_office_id, target.id]
  );
  const approvedOthers = Number(countRows[0]?.cnt || 0);

  const { rows: docs } = await client.query(
    `SELECT id, document_type, storage_bucket, storage_path, sha256_checksum, document_url,
            file_name, file_size_bytes, mime_type, verification_status, rejection_reason, created_at
     FROM rto_verification_documents
     WHERE rto_user_id = $1
     ORDER BY id DESC`,
    [target.id]
  );

  const inspectedDocs = [];
  for (const d of docs) {
    inspectedDocs.push({
      docId: d.id,
      documentType: d.document_type,
      fileName: d.file_name,
      mimeType: d.mime_type,
      declaredBytes: d.file_size_bytes,
      verificationStatus: d.verification_status,
      ...(await inspectUploadedDoc(d))
    });
  }

  console.log('\n=== RTO OFFICER APPLICATION INSPECTION ===');
  console.log(
    JSON.stringify(
      {
        rtoUserId: target.id,
        applicationRef: target.application_ref,
        fullName: target.full_name,
        email: target.email,
        phone: target.phone,
        office: `${target.rto_code} — ${target.office_name} (${target.office_city})`,
        designation: target.designation,
        department: target.department || null,
        badgeNumber: target.badge_number,
        verificationNotes: target.verification_notes || null,
        approvalStatus: target.approval_status,
        userIsActive: Boolean(target.user_is_active),
        otherApprovedOfficersInOffice: approvedOthers,
        initialOfficeActivationRequired: approvedOthers === 0,
        submittedAt: target.created_at,
        documents: inspectedDocs
      },
      null,
      2
    )
  );
}

async function handleAddOffice(client, args) {
  const rtoCode = typeof args['rto-code'] === 'string' ? args['rto-code'].trim().toUpperCase() : '';
  const officeName = typeof args['office-name'] === 'string' ? args['office-name'].trim() : '';
  const city = typeof args.city === 'string' ? args.city.trim() : '';
  const address = typeof args.address === 'string' ? args.address.trim() : '';
  const district = typeof args.district === 'string' ? args.district.trim() : city;
  const state = typeof args.state === 'string' ? args.state.trim() : 'Maharashtra';
  const contactPhone = typeof args.phone === 'string' ? args.phone.trim() : null;
  const officialEmail = typeof args['official-email'] === 'string' ? args['official-email'].trim().toLowerCase() : null;
  const lat = args.lat !== undefined ? parseFloat(args.lat) : null;
  const lng = args.lng !== undefined ? parseFloat(args.lng) : null;

  if (!rtoCode || !officeName || !city || !address) {
    throw new Error('--add-office requires --rto-code, --office-name, --city, and --address.');
  }

  await client.query('BEGIN');
  const { rows: existing } = await client.query(
    'SELECT id, rto_code, office_name FROM rto_offices WHERE UPPER(rto_code) = $1 LIMIT 1 FOR UPDATE',
    [rtoCode]
  );
  if (existing.length > 0) {
    throw new Error(`RTO office "${rtoCode}" already exists (id=${existing[0].id}: ${existing[0].office_name}).`);
  }

  const { rows: insRes } = await client.query(
    `INSERT INTO rto_offices
       (rto_code, office_name, city, district, state, address, contact_phone, official_email, latitude, longitude, is_verified, is_active)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, TRUE, TRUE)
     RETURNING id`,
    [
      rtoCode,
      officeName,
      city,
      district,
      state,
      address,
      contactPhone,
      officialEmail,
      Number.isFinite(lat) ? lat : null,
      Number.isFinite(lng) ? lng : null
    ]
  );
  const newOfficeId = insRes[0].id;

  await client.query(
    `INSERT INTO rto_access_logs (rto_office_id, action, target_type, target_id, authorized, details)
     VALUES ($1, 'rto_office_registered_cli', 'rto_office', $2, TRUE, $3)`,
    [newOfficeId, newOfficeId, `Operator added verified RTO office ${rtoCode} — ${officeName} (${city})`]
  );
  await client.query('COMMIT');
  console.log(`Registered and verified RTO Office "${rtoCode} — ${officeName}" (id=${newOfficeId}).`);
}

async function handleApproveOfficer(client, args) {
  const requestedRtoCode = typeof args['rto-code'] === 'string' ? args['rto-code'].trim().toUpperCase() : '';
  if (!requestedRtoCode) {
    throw new Error(
      '--rto-code <CODE> (e.g. --rto-code MH-05) is required when approving an officer to prevent accidental cross-office activation.'
    );
  }

  await client.query('BEGIN');
  const target = await fetchTargetOfficer(client, args, true);

  if (!target.office_is_active || !target.office_is_verified) {
    throw new Error(`Target RTO office ${target.rto_code} is inactive or unverified.`);
  }
  if (target.approval_status === 'approved' && target.user_is_active) {
    throw new Error(`RTO Officer "${target.full_name}" (${target.rto_code}) is already approved and active.`);
  }
  if ((target.approval_status === 'rejected' || target.approval_status === 'suspended') && !args.reopen) {
    throw new Error(
      `Officer application is currently "${target.approval_status}". Pass --reopen only after offline re-verification.`
    );
  }

  const { rows: docs } = await client.query(
    `SELECT id, document_type, storage_bucket, storage_path, sha256_checksum, document_url, file_name, mime_type
     FROM rto_verification_documents WHERE rto_user_id = $1`,
    [target.id]
  );
  if (docs.length === 0) {
    throw new Error('Cannot activate officer: zero official verification documents found for this registration.');
  }

  const verifiedDocs = await Promise.all(
    docs.map(async (d) => ({ doc: d, stored: await inspectUploadedDoc(d) }))
  );
  const allDocsValid = verifiedDocs.every((item) => item.stored.existsInStorage && item.stored.magicBytesValid);
  if (!allDocsValid) {
    throw new Error(
      'Cannot activate officer: uploaded verification document is missing in storage or failed magic-byte/checksum integrity check.'
    );
  }

  const { rows: approvedCountRows } = await client.query(
    `SELECT COUNT(*)::int AS cnt
     FROM rto_users ru
     JOIN users u ON ru.user_id = u.id
     WHERE ru.rto_office_id = $1 AND ru.approval_status = 'approved' AND u.is_active = TRUE AND ru.id != $2`,
    [target.rto_office_id, target.id]
  );
  const isFirstOfficer = Number(approvedCountRows[0]?.cnt || 0) === 0;

  const notes =
    typeof args.notes === 'string' && args.notes.trim()
      ? args.notes.trim()
      : isFirstOfficer
      ? 'Initial first-officer office activation by Pattrack operator after offline ID verification'
      : 'Verified via Pattrack operator CLI';

  await client.query('UPDATE users SET is_active = TRUE, updated_at = NOW() WHERE id = $1', [target.user_id]);
  await client.query(
    `INSERT INTO user_roles (user_id, role, is_active) VALUES ($1, 'rto_officer', TRUE)
     ON CONFLICT (user_id, role) DO UPDATE SET is_active = TRUE`,
    [target.user_id]
  );
  const { rows: adminCntRows } = await client.query(
    `SELECT COUNT(*)::int AS cnt FROM rto_users ru JOIN users u ON ru.user_id = u.id
     WHERE ru.rto_office_id = $1 AND ru.id != $2 AND ru.approval_status = 'approved' AND ru.is_office_admin = TRUE AND u.is_active = TRUE`,
    [target.rto_office_id, target.id]
  );
  const becomeOfficeAdmin = Number(adminCntRows[0]?.cnt || 0) === 0 ? true : Boolean(target.is_office_admin);
  await client.query(
    `UPDATE rto_users
     SET approval_status = 'approved', is_office_admin = $1, approved_by_user_id = NULL, approved_at = NOW(),
         rejection_reason = NULL, suspension_reason = NULL, review_notes = $2,
         registration_source = 'cli_verified', updated_at = NOW()
     WHERE id = $3`,
    [becomeOfficeAdmin, notes, target.id]
  );
  await client.query(
    `UPDATE rto_verification_documents
     SET verification_status = 'verified', reviewed_at = NOW(), rejection_reason = NULL
     WHERE rto_user_id = $1`,
    [target.id]
  );

  const auditAction = isFirstOfficer ? 'first_officer_activated_cli' : 'officer_approved_cli';
  const auditPrefix = isFirstOfficer ? '[INITIAL OFFICE ACTIVATION]' : '[OPERATOR CLI APPROVAL]';
  await client.query(
    `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, target_type, target_id, authorized, details)
     VALUES ($1, $2, $3, $4, 'rto_user', $5, TRUE, $6)`,
    [
      target.rto_office_id,
      target.id,
      target.user_id,
      auditAction,
      target.id,
      `${auditPrefix} Approved ${target.full_name} (${target.rto_code} / ${target.application_ref || target.id}): ${notes}`
    ]
  );

  await client.query('COMMIT');

  sendRtoApplicationDecisionEmail({
    toEmail: target.email,
    recipientName: target.full_name,
    officeLabel: `${target.rto_code} — ${target.office_name}`,
    applicationRef: target.application_ref,
    decision: 'approved',
    assignedRoleLabel: 'RTO Officer',
    notes
  }).catch(() => {});

  const stageLabel = isFirstOfficer ? 'FIRST OFFICER ACTIVATED' : 'Approved RTO Officer';
  console.log(`${stageLabel}: "${target.full_name}" (${target.rto_code} — ${target.office_name}) [${target.email}].`);
}

async function handleRejectOfficer(client, args) {
  const reason = typeof args.reason === 'string' ? args.reason.trim() : '';
  if (!reason) {
    throw new Error('--reason "<rejection reason>" is required when rejecting an officer application.');
  }

  await client.query('BEGIN');
  const target = await fetchTargetOfficer(client, args, true);

  await client.query('UPDATE users SET is_active = FALSE, token_invalid_before = NOW(), updated_at = NOW() WHERE id = $1', [target.user_id]);
  await client.query(
    `INSERT INTO user_roles (user_id, role, is_active) VALUES ($1, 'rto_officer', FALSE)
     ON CONFLICT (user_id, role) DO UPDATE SET is_active = FALSE`,
    [target.user_id]
  );
  await client.query(
    `UPDATE rto_users
     SET approval_status = 'rejected', is_office_admin = FALSE, rejection_reason = $1, updated_at = NOW()
     WHERE id = $2`,
    [reason, target.id]
  );
  await client.query(
    `UPDATE rto_verification_documents
     SET verification_status = 'rejected', reviewed_at = NOW(), rejection_reason = $1
     WHERE rto_user_id = $2`,
    [reason, target.id]
  );
  await client.query(
    `INSERT INTO rto_access_logs (rto_office_id, rto_user_id, user_id, action, target_type, target_id, authorized, details)
     VALUES ($1, $2, $3, 'officer_rejected_cli', 'rto_user', $4, TRUE, $5)`,
    [target.rto_office_id, target.id, target.user_id, target.id, `Rejected ${target.full_name} (${target.rto_code}): ${reason}`]
  );
  await client.query('COMMIT');

  sendRtoApplicationDecisionEmail({
    toEmail: target.email,
    recipientName: target.full_name,
    officeLabel: `${target.rto_code} — ${target.office_name}`,
    applicationRef: target.application_ref,
    decision: 'rejected',
    assignedRoleLabel: 'RTO Officer',
    notes: reason
  }).catch(() => {});

  console.log(`Rejected RTO Officer "${target.full_name}" (${target.rto_code}): ${reason}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return;
  }

  const dbName = process.env.DB_NAME || undefined;
  const client = new Client(getDbConnectionOptions(dbName, { preferDirect: true }));
  await client.connect();

  try {
    await client.query('SET search_path TO public, extensions');
    if (args.offices) {
      await handleListOffices(client);
      return;
    }
    if (args.inspect) {
      await handleInspectOfficer(client, args);
      return;
    }
    if (args['add-office']) {
      await handleAddOffice(client, args);
      return;
    }
    if (args.approve && args.reject) {
      throw new Error('Specify either --approve or --reject, not both.');
    }
    if (args.approve) {
      await handleApproveOfficer(client, args);
      return;
    }
    if (args.reject) {
      await handleRejectOfficer(client, args);
      return;
    }

    await handleListOfficers(client, args);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Error:', err.message);
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
    await pool.end().catch(() => {});
  }
}

if (require.main === module) {
  main();
}

module.exports = { main, parseArgs, inspectUploadedDoc };
