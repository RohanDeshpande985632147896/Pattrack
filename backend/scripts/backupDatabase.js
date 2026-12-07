/**
 * PATTRACK POSTGRESQL / SUPABASE DATABASE BACKUP & RESTORE UTILITY
 * ─────────────────────────────────────────────────────────────────────
 * Executes `pg_dump` cleanly without passing passwords on CLI argv (uses PGPASSWORD env)
 * and optionally prunes backups older than RETENTION_DAYS (default 14).
 *
 * Also supports `--restore <file.sql>` against isolated `pattrack_pg_test` ONLY.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const { getDbConnectionOptions } = require('../config/db');

function findPostgresBinary(binName) {
  const exe = process.platform === 'win32' ? `${binName}.exe` : binName;
  const envKey = binName.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_PATH';
  if (process.env[envKey] && fs.existsSync(process.env[envKey])) {
    return process.env[envKey];
  }
  if (process.platform === 'win32') {
    for (const ver of ['18', '17', '16', '15']) {
      const candidate = `C:\\Program Files\\PostgreSQL\\${ver}\\bin\\${exe}`;
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return binName;
}

function buildPgConnParams(overrideDbName = undefined) {
  const opts = getDbConnectionOptions(overrideDbName, { preferDirect: true });
  if (opts.connectionString) {
    const u = new URL(opts.connectionString);
    return {
      host: u.hostname,
      port: String(u.port || '5432'),
      user: decodeURIComponent(u.username || 'postgres'),
      password: decodeURIComponent(u.password || ''),
      database: u.pathname.replace(/^\//, '') || 'postgres',
      sslMode: opts.ssl ? 'require' : 'prefer'
    };
  }
  return {
    host: opts.host || '127.0.0.1',
    port: String(opts.port || '5432'),
    user: opts.user || 'postgres',
    password: opts.password || 'postgres',
    database: opts.database || 'pattrack_pg_test',
    sslMode: opts.ssl ? 'require' : 'prefer'
  };
}

function runBackup({ dbName = undefined, outPath = undefined } = {}) {
  const conn = buildPgConnParams(dbName);
  const backupDir = path.resolve(process.env.BACKUP_DIR || path.join(__dirname, '..', '..', 'backups'));
  const retentionDays = parseInt(process.env.BACKUP_RETENTION_DAYS || '14', 10);

  if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const outFile = outPath ? path.resolve(outPath) : path.join(backupDir, `pg_${conn.database}_${stamp}.sql`);
  const bin = findPostgresBinary('pg_dump');

  const args = [
    '-h', conn.host,
    '-p', conn.port,
    '-U', conn.user,
    '-d', conn.database,
    '--no-owner',
    '--no-privileges',
    '--schema=public',
    '-f', outFile
  ];

  execFileSync(bin, args, {
    env: {
      ...process.env,
      PGPASSWORD: conn.password,
      PGSSLMODE: conn.sslMode
    },
    stdio: 'pipe'
  });

  const stat = fs.statSync(outFile);
  if (!stat.isFile() || stat.size < 200) {
    throw new Error('Generated PostgreSQL backup looks empty or incomplete.');
  }
  console.log(`✅ PostgreSQL backup created: ${outFile} (${stat.size} bytes)`);

  const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
  for (const name of fs.readdirSync(backupDir)) {
    if (!name.startsWith(`pg_${conn.database}_`) || !name.endsWith('.sql')) continue;
    const full = path.join(backupDir, name);
    if (fs.statSync(full).mtimeMs < cutoffMs) {
      fs.unlinkSync(full);
      console.log(`🗑️ Pruned expired backup: ${name}`);
    }
  }

  return outFile;
}

function runRestoreToTestDb(dumpFilePath, targetDb = 'pattrack_pg_test') {
  if (targetDb !== 'pattrack_pg_test') {
    throw new Error(`SAFETY ABORT: Backup restore helper ONLY allows restoring into 'pattrack_pg_test', got '${targetDb}'.`);
  }
  const resolvedDump = path.resolve(dumpFilePath);
  if (!fs.existsSync(resolvedDump)) {
    throw new Error(`Backup file not found: ${resolvedDump}`);
  }

  const conn = buildPgConnParams(targetDb);
  const psqlBin = findPostgresBinary('psql');
  execFileSync(psqlBin, ['-h', conn.host, '-p', conn.port, '-U', conn.user, '-d', conn.database, '-v', 'ON_ERROR_STOP=1', '-f', resolvedDump], {
    env: { ...process.env, PGPASSWORD: conn.password, PGSSLMODE: conn.sslMode },
    stdio: 'pipe'
  });
  console.log(`✅ Verified backup restore into '${targetDb}' from ${resolvedDump}`);
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === '--restore' && args[1]) {
      runRestoreToTestDb(args[1], args[2] || 'pattrack_pg_test');
    } else {
      runBackup();
    }
  } catch (err) {
    console.error('❌ Database backup/restore operation failed:', err.message);
    process.exit(1);
  }
}

module.exports = { runBackup, runRestoreToTestDb, buildPgConnParams, findPostgresBinary };
