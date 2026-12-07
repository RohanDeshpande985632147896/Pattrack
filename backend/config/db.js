const fs = require('fs');
const path = require('path');
const { Pool, types } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

// Parse PostgreSQL INT8/BIGINT (e.g. COUNT(*)) safely to JS numbers when within safe range
types.setTypeParser(20, (val) => {
  if (val === null || val === undefined) return null;
  const num = Number(val);
  return Number.isSafeInteger(num) ? num : val;
});

// Keep PostgreSQL DATE columns (e.g. patients.dob) as ISO YYYY-MM-DD strings without local TZ shifts
types.setTypeParser(1082, (val) => val);

function quoteIdent(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}

function buildSslConfig(connectionString = '') {
  const pgHost = (process.env.PGHOST || '').trim();
  const isSupabaseTarget =
    /supabase\.(co|com)/i.test(connectionString) ||
    /supabase\.(co|com)/i.test(pgHost) ||
    /sslmode=(require|verify-ca|verify-full)/i.test(connectionString);

  const sslExplicit = (process.env.DB_SSL || '').trim().toLowerCase();
  const sslEnabled =
    sslExplicit === 'true' ||
    (sslExplicit !== 'false' && isSupabaseTarget);

  if (!sslEnabled) return undefined;

  const caBase64 = (process.env.DB_SSL_CA_BASE64 || '').trim();
  const caPath = (process.env.DB_SSL_CA_PATH || '').trim();
  const caInline = (process.env.DB_SSL_CA || '').trim();

  let ca;
  if (caBase64) {
    ca = Buffer.from(caBase64, 'base64').toString('utf8');
  } else if (caPath && fs.existsSync(path.resolve(caPath))) {
    ca = fs.readFileSync(path.resolve(caPath), 'utf8');
  } else if (caInline) {
    ca = caInline.replace(/\\n/g, '\n');
  }

  const rejectExplicit = (process.env.DB_SSL_REJECT_UNAUTHORIZED || '').trim().toLowerCase();
  const rejectUnauthorized =
    rejectExplicit !== ''
      ? rejectExplicit !== 'false'
      : Boolean(ca);

  return {
    rejectUnauthorized,
    ...(ca ? { ca } : {})
  };
}

function overrideUrlDatabase(rawUrl, overrideDbName) {
  if (!overrideDbName) return rawUrl;
  const parsed = new URL(rawUrl);
  parsed.pathname = `/${overrideDbName}`;
  return parsed.toString();
}

function isPlaceholderUrl(val) {
  return (
    !val ||
    val.includes('[PROJECT-REF]') ||
    val.includes('[YOUR-DB-PASSWORD]') ||
    val.includes('REPLACE_WITH')
  );
}

/**
 * Inspects PostgreSQL configuration without reading legacy MySQL DB_* variables
 * (specifically refusing legacy MySQL DB_PORT=3306 / DB_NAME=pattrack_db).
 */
function getPostgresConfigState(
  overrideDbName = undefined,
  { preferDirect = false, forTest = false } = {}
) {
  const isTestTarget =
    Boolean(forTest) ||
    overrideDbName === 'pattrack_pg_test' ||
    process.env.DB_NAME === 'pattrack_pg_test' ||
    process.env.NODE_ENV === 'test';

  const testUrl = (process.env.TEST_DATABASE_URL || '').trim();
  const directUrl = (process.env.DIRECT_DATABASE_URL || '').trim();
  const runtimeUrl = (process.env.DATABASE_URL || '').trim();

  const max = parseInt(process.env.DB_CONNECTION_LIMIT || '10', 10);
  const idleTimeoutMillis = parseInt(process.env.DB_IDLE_TIMEOUT_MS || '30000', 10);
  const connectionTimeoutMillis = parseInt(process.env.DB_CONNECT_TIMEOUT_MS || '10000', 10);

  let selectedUrl = '';
  let source = '';
  if (isTestTarget && !isPlaceholderUrl(testUrl)) {
    selectedUrl = overrideUrlDatabase(testUrl, overrideDbName);
    source = 'TEST_DATABASE_URL';
  } else if (preferDirect && !isPlaceholderUrl(directUrl)) {
    selectedUrl = overrideUrlDatabase(directUrl, overrideDbName);
    source = 'DIRECT_DATABASE_URL';
  } else if (!isPlaceholderUrl(runtimeUrl)) {
    selectedUrl = overrideUrlDatabase(runtimeUrl, overrideDbName);
    source = 'DATABASE_URL';
  } else if (!isPlaceholderUrl(directUrl)) {
    selectedUrl = overrideUrlDatabase(directUrl, overrideDbName);
    source = 'DIRECT_DATABASE_URL';
  }

  if (selectedUrl) {
    const ssl = buildSslConfig(selectedUrl);
    return {
      configured: true,
      source,
      missingEnv: [],
      legacyMysqlDetected: false,
      message: null,
      options: {
        connectionString: selectedUrl,
        ...(ssl ? { ssl } : {}),
        max,
        idleTimeoutMillis,
        connectionTimeoutMillis
      }
    };
  }

  const pgHost = (process.env.PGHOST || '').trim();
  const pgPortRaw = (process.env.PGPORT || '').trim();
  const pgUser = (process.env.PGUSER || '').trim();
  const pgDatabase = (process.env.PGDATABASE || '').trim();
  const hasExplicitPgVars = Boolean(pgHost || pgDatabase || pgPortRaw);

  if (isTestTarget || hasExplicitPgVars) {
    const resolvedPort = parseInt(pgPortRaw || '5432', 10);
    const resolvedDb =
      overrideDbName !== undefined
        ? overrideDbName
        : pgDatabase || (isTestTarget ? 'pattrack_pg_test' : 'postgres');

    if (resolvedPort === 3306 || resolvedDb === 'pattrack_db') {
      return {
        configured: false,
        source: null,
        missingEnv: ['DATABASE_URL', 'DIRECT_DATABASE_URL'],
        legacyMysqlDetected: true,
        message:
          'Refusing PostgreSQL connection with MySQL port 3306 or legacy database "pattrack_db". Configure DATABASE_URL / DIRECT_DATABASE_URL (or PGPORT=5432 for local Postgres).',
        options: { host: '127.0.0.1', port: 5432, database: 'pattrack_pg_test', max, idleTimeoutMillis, connectionTimeoutMillis }
      };
    }

    const ssl = buildSslConfig('');
    return {
      configured: true,
      source: isTestTarget ? 'PG_LOCAL_TEST' : 'PG_ENV',
      missingEnv: [],
      legacyMysqlDetected: false,
      message: null,
      options: {
        host: pgHost || '127.0.0.1',
        port: resolvedPort,
        user: pgUser || 'postgres',
        password: process.env.PGPASSWORD !== undefined ? process.env.PGPASSWORD : 'postgres',
        database: resolvedDb,
        ...(ssl ? { ssl } : {}),
        max,
        idleTimeoutMillis,
        connectionTimeoutMillis
      }
    };
  }

  const legacyMysqlDetected = Boolean(
    process.env.DB_HOST || process.env.DB_PORT === '3306' || process.env.DB_NAME === 'pattrack_db'
  );

  return {
    configured: false,
    source: null,
    missingEnv: ['DATABASE_URL', 'DIRECT_DATABASE_URL'],
    legacyMysqlDetected,
    message: legacyMysqlDetected
      ? 'PostgreSQL is not configured in backend/.env. Found legacy MySQL settings (DB_HOST/DB_PORT/DB_NAME), which are ignored to prevent connecting pg to MySQL port 3306. Configure DATABASE_URL and DIRECT_DATABASE_URL from Supabase.'
      : 'PostgreSQL is not configured in backend/.env. Set DATABASE_URL (and DIRECT_DATABASE_URL for migrations/backups).',
    options: {
      host: '127.0.0.1',
      port: 5432,
      user: 'postgres',
      database: 'postgres',
      max,
      idleTimeoutMillis,
      connectionTimeoutMillis
    }
  };
}

function getDbConnectionOptions(overrideDbName = undefined, opts = {}) {
  return getPostgresConfigState(overrideDbName, opts).options;
}

function getPostgresConfigDiagnostic() {
  const state = getPostgresConfigState();
  return {
    configured: state.configured,
    source: state.source,
    missingEnv: state.missingEnv,
    legacyMysqlDetected: state.legacyMysqlDetected,
    message: state.message
  };
}

function buildMissingConfigError(diagnostic) {
  const err = new Error(diagnostic.message);
  err.code = 'E_POSTGRES_NOT_CONFIGURED';
  return err;
}

function attachResultMetadata(result) {
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  const rowCount = Number(result?.rowCount || 0);
  rows.rowCount = rowCount;
  rows.affectedRows = rowCount;
  if (rows.length > 0 && rows[0] && rows[0].id !== undefined) {
    rows.insertId = rows[0].id;
  }
  return rows;
}

const initialPgState = getPostgresConfigState();
const pool = new Pool(initialPgState.options);
const rawPoolQuery = pool.query.bind(pool);
const rawPoolConnect = pool.connect.bind(pool);

pool.on('error', (err) => {
  console.error('[PG Pool] Unexpected idle client error:', err.message);
});

// Intercept queries if backend/.env only holds legacy MySQL variables rather than PostgreSQL config
pool.query = async (...args) => {
  const diag = getPostgresConfigState();
  if (!diag.configured) {
    throw buildMissingConfigError(diag);
  }
  return rawPoolQuery(...args);
};

pool.connect = async (...args) => {
  const diag = getPostgresConfigState();
  if (!diag.configured) {
    throw buildMissingConfigError(diag);
  }
  return rawPoolConnect(...args);
};

async function query(sql, params = []) {
  const result = await pool.query(sql, params);
  return attachResultMetadata(result);
}

/**
 * Wraps a checked-out `pg.Client` inside an explicit transaction with:
 * - sequential query serialization (never overlapping queries on one `pg.Client`)
 * - bounded `lock_timeout` (5s) and `idle_in_transaction_session_timeout` (30s)
 * - safe dirty-client destruction (`client.release(err)`) if commit/rollback fails or tx is unclosed
 */
function createManagedTransaction(client) {
  let released = false;
  let txState = 'active';
  let destroyReason = null;
  let opQueue = Promise.resolve();

  const enqueue = (fn) => {
    const next = opQueue.then(fn, fn);
    opQueue = next.catch(() => {});
    return next;
  };

  return {
    get state() {
      return txState;
    },
    async query(sql, params = []) {
      return enqueue(async () => {
        const result = await client.query(sql, params);
        return attachResultMetadata(result);
      });
    },
    async execute(sql, params = []) {
      return enqueue(async () => {
        const result = await client.query(sql, params);
        const rows = attachResultMetadata(result);
        return [rows, result];
      });
    },
    async commit() {
      return enqueue(async () => {
        if (txState === 'committed') return;
        if (txState !== 'active') {
          throw new Error(`Cannot commit transaction in state "${txState}".`);
        }
        try {
          await client.query('COMMIT');
          txState = 'committed';
        } catch (err) {
          txState = 'failed';
          destroyReason = err;
          await client.query('ROLLBACK').catch(() => {});
          throw err;
        }
      });
    },
    async rollback() {
      return enqueue(async () => {
        if (txState === 'committed' || txState === 'rolled_back') return;
        try {
          await client.query('ROLLBACK');
          txState = 'rolled_back';
        } catch (err) {
          txState = 'failed';
          destroyReason = err;
        }
      });
    },
    release() {
      if (released) return;
      released = true;
      if (destroyReason || (txState !== 'committed' && txState !== 'rolled_back')) {
        const err =
          destroyReason ||
          new Error(`Destroying pg client released in unfinished transaction state "${txState}".`);
        client.release(err);
        return;
      }
      client.release();
    }
  };
}

async function getTransactionConnection() {
  const client = await pool.connect();
  try {
    if (!client.__pattrackSearchPathReady) {
      await client.query('SET search_path TO public, extensions');
      client.__pattrackSearchPathReady = true;
    }
    const lockTimeout = (process.env.PG_TX_LOCK_TIMEOUT || '5000ms').replace(/[^a-zA-Z0-9]/g, '') || '5000ms';
    const idleTxTimeout = (process.env.PG_IDLE_IN_TX_TIMEOUT || '30000ms').replace(/[^a-zA-Z0-9]/g, '') || '30000ms';
    await client.query(
      `BEGIN; SET LOCAL lock_timeout = '${lockTimeout}'; SET LOCAL idle_in_transaction_session_timeout = '${idleTxTimeout}'`
    );
  } catch (err) {
    client.release(err);
    throw err;
  }

  return createManagedTransaction(client);
}

async function runTransaction(fn) {
  const tx = await getTransactionConnection();
  try {
    const result = await fn(tx);
    await tx.commit();
    return result;
  } catch (err) {
    await tx.rollback();
    throw err;
  } finally {
    tx.release();
  }
}

module.exports = {
  Pool,
  pool,
  query,
  createManagedTransaction,
  getTransactionConnection,
  runTransaction,
  buildSslConfig,
  getPostgresConfigState,
  getPostgresConfigDiagnostic,
  getDbConnectionOptions,
  quoteIdent
};
