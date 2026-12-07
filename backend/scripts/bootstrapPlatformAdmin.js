/**
 * PATTRACK — ONE-TIME SECURE PLATFORM ADMIN BOOTSTRAP CLI (POSTGRESQL)
 * ─────────────────────────────────────────────────────────────────────
 * Creates the initial `platform_admin` account used inside the existing
 * RTO Portal for reviewing & approving first RTO Officers per office.
 *
 * Security Guarantees:
 * - Zero hardcoded public credentials in codebase or frontend.
 * - Cannot be called publicly via HTTP (CLI/operator-only).
 * - Refuses to promote existing patient/driver/rto_officer users.
 * - Enforces one-time creation via DB transaction lock (unless `--allow-additional`).
 * - Generates a strong random password automatically if none is provided
 *   via PLATFORM_ADMIN_PASSWORD / --password.
 *
 * Usage:
 *   PLATFORM_ADMIN_EMAIL="admin@pattrack.local" PLATFORM_ADMIN_PASSWORD="..." node scripts/bootstrapPlatformAdmin.js
 *   node scripts/bootstrapPlatformAdmin.js --email "owner@pattrack.local" --name "Pattrack Owner"
 */

const path = require('path');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { getDbConnectionOptions, pool } = require('../config/db');
const { parseArgs } = require('./verifyRtoOfficer');

function generateStrongPassword() {
  return `Pt#${crypto.randomBytes(12).toString('base64url')}9!`;
}

async function assertPrerequisites(client) {
  const { rows: tblRows } = await client.query(
    `SELECT table_name AS tbl
     FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name IN ('users', 'user_roles', 'platform_admins')`
  );
  const found = new Set(tblRows.map((r) => String(r.tbl).toLowerCase()));
  for (const reqTbl of ['users', 'user_roles', 'platform_admins']) {
    if (!found.has(reqTbl)) {
      throw new Error(`Missing table "${reqTbl}" in PostgreSQL schema "public". Apply 01_schema_pattrack_pg.sql first.`);
    }
  }
}

async function bootstrapPlatformAdmin(options = {}) {
  const dbName = options.dbName || process.env.DB_NAME || undefined;
  const email = String(options.email || process.env.PLATFORM_ADMIN_EMAIL || '').trim().toLowerCase();
  const fullName = String(options.name || process.env.PLATFORM_ADMIN_NAME || 'Pattrack Platform Administrator').trim();
  const phone = String(options.phone || process.env.PLATFORM_ADMIN_PHONE || `99999${crypto.randomInt(10000, 99999)}`).trim();
  const allowAdditional = Boolean(options.allowAdditional);

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error('Provide a valid operator email via PLATFORM_ADMIN_EMAIL or --email "<email>".');
  }

  let rawPassword = options.password || process.env.PLATFORM_ADMIN_PASSWORD || '';
  let generated = false;
  if (!rawPassword) {
    rawPassword = generateStrongPassword();
    generated = true;
  } else if (rawPassword.length < 10) {
    throw new Error('Platform Admin password must be at least 10 characters long.');
  }

  const client = new Client(getDbConnectionOptions(dbName, { preferDirect: true }));
  await client.connect();
  try {
    await client.query('SET search_path TO public, extensions');
    await assertPrerequisites(client);
    await client.query('BEGIN');

    const { rows: existingAdmins } = await client.query('SELECT id, user_id FROM platform_admins FOR UPDATE');
    if (existingAdmins.length > 0 && !allowAdditional) {
      throw new Error(
        `A Platform Admin already exists (id=${existingAdmins[0].id}). One-time bootstrap refused.`
      );
    }

    const { rows: dupUsers } = await client.query(
      'SELECT id, role FROM users WHERE LOWER(email) = $1 OR phone = $2 LIMIT 1',
      [email, phone]
    );
    if (dupUsers.length > 0) {
      throw new Error(
        `Refusing bootstrap: email or phone belongs to existing user id=${dupUsers[0].id} (role=${dupUsers[0].role}). Never promote patients/drivers.`
      );
    }

    const salt = await bcrypt.genSalt(12);
    const passwordHash = await bcrypt.hash(rawPassword, salt);

    const { rows: uRes } = await client.query(
      `INSERT INTO users (email, phone, password_hash, role, is_active)
       VALUES ($1, $2, $3, 'platform_admin', TRUE)
       RETURNING id`,
      [email, phone, passwordHash]
    );
    const userId = uRes[0].id;

    await client.query(
      `INSERT INTO user_roles (user_id, role, is_active, granted_by_user_id)
       VALUES ($1, 'platform_admin', TRUE, $2)`,
      [userId, userId]
    );

    const { rows: paRes } = await client.query(
      `INSERT INTO platform_admins (user_id, full_name, title, is_active, created_source)
       VALUES ($1, $2, 'Pattrack Platform Administrator', TRUE, 'bootstrap_cli')
       RETURNING id`,
      [userId, fullName]
    );
    const platformAdminId = paRes[0].id;

    await client.query(
      `INSERT INTO rto_access_logs (user_id, action, target_type, target_id, authorized, details)
       VALUES ($1, 'platform_admin_bootstrapped', 'platform_admin', $2, TRUE, $3)`,
      [userId, platformAdminId, `Initial Pattrack Platform Admin provisioned (${email})`]
    );

    await client.query('COMMIT');
    return {
      userId,
      platformAdminId,
      email,
      fullName,
      generatedPassword: generated ? rawPassword : null
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

if (require.main === module) {
  const args = parseArgs(process.argv.slice(2));
  bootstrapPlatformAdmin({
    email: typeof args.email === 'string' ? args.email : undefined,
    password: typeof args.password === 'string' ? args.password : undefined,
    name: typeof args.name === 'string' ? args.name : undefined,
    phone: typeof args.phone === 'string' ? args.phone : undefined,
    allowAdditional: Boolean(args['allow-additional'])
  })
    .then((res) => {
      console.log(`✅ Pattrack Platform Admin provisioned cleanly:`);
      console.log(`   Email: ${res.email} (userId=${res.userId})`);
      if (res.generatedPassword) {
        console.log(`   Generated One-Time Password (store securely now): ${res.generatedPassword}`);
      } else {
        console.log('   Password: (configured from operator input — not echoed)');
      }
      return pool.end().catch(() => {});
    })
    .catch(async (err) => {
      console.error('❌ Platform Admin bootstrap failed:', err.message);
      await pool.end().catch(() => {});
      process.exit(1);
    });
}

module.exports = { bootstrapPlatformAdmin };
