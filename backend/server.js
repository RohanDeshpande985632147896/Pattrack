const http = require('http');
const os = require('os');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const { Server } = require('socket.io');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const { pool, getPostgresConfigDiagnostic } = require('./config/db');
const { initializeSocket } = require('./services/socketService');
const {
  recoverPendingDispatches,
  startDispatchScheduler,
  stopDispatchScheduler
} = require('./services/dispatchService');
const {
  startRtoRetryScheduler,
  stopRtoRetryScheduler
} = require('./services/rtoNotificationService');

// Route Imports
const authRoutes = require('./routes/authRoutes');
const patientRoutes = require('./routes/patientRoutes');
const driverRoutes = require('./routes/driverRoutes');
const emergencyRoutes = require('./routes/emergencyRoutes');
const hospitalRoutes = require('./routes/hospitalRoutes');
const adminRoutes = require('./routes/adminRoutes');
const documentRoutes = require('./routes/documentRoutes');
const rtoRoutes = require('./routes/rtoRoutes');
const rtoDirectoryRoutes = require('./routes/rtoDirectoryRoutes');

const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const DEV_DEFAULT_JWT = 'pattrack_super_secure_emergency_jwt_secret_key_2026';

function validateProductionEnvironment() {
  if (!IS_PRODUCTION) return;

  const errors = [];
  const jwtSecret = (process.env.JWT_SECRET || '').trim();
  const refreshSecret = (process.env.REFRESH_SECRET || '').trim();

  if (!jwtSecret || jwtSecret === DEV_DEFAULT_JWT || jwtSecret.includes('REPLACE_WITH') || jwtSecret.length < 32) {
    errors.push('JWT_SECRET must be set to a strong unique secret (>= 32 chars) in production.');
  }
  if (!refreshSecret || refreshSecret.includes('REPLACE_WITH') || refreshSecret.length < 32 || refreshSecret === jwtSecret) {
    errors.push('REFRESH_SECRET must be set to a strong secret (>= 32 chars) distinct from JWT_SECRET in production.');
  }

  const dbUrl = (process.env.DATABASE_URL || process.env.DIRECT_DATABASE_URL || '').trim();
  const hasRealDbUrl =
    dbUrl &&
    !dbUrl.includes('[PROJECT-REF]') &&
    !dbUrl.includes('[YOUR-DB-PASSWORD]') &&
    !dbUrl.includes('REPLACE_WITH');

  if (!hasRealDbUrl) {
    const dbHost = (process.env.PGHOST || process.env.DB_HOST || '').trim();
    const dbPass = (process.env.PGPASSWORD !== undefined ? process.env.PGPASSWORD : process.env.DB_PASSWORD) || '';
    if (!dbHost || (['localhost', '127.0.0.1'].includes(dbHost) && !process.env.ALLOW_LOCAL_DB_IN_PROD)) {
      console.warn('[Startup Warning] Database host points to localhost while NODE_ENV=production. Set DATABASE_URL to managed Supabase PostgreSQL in cloud.');
    }
    if (!dbPass || dbPass === 'abc786' || dbPass === 'postgres' || dbPass.includes('REPLACE_WITH')) {
      errors.push('DATABASE_URL or PGPASSWORD/DB_PASSWORD must be set to a real managed PostgreSQL credential in production.');
    }
  }

  const supabaseUrl = (process.env.SUPABASE_URL || '').trim();
  const supabaseServiceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!supabaseUrl || !supabaseServiceKey || supabaseServiceKey.includes('REPLACE_WITH')) {
    if ((process.env.REQUIRE_SUPABASE_STORAGE || '').toLowerCase() === 'true') {
      errors.push('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set when REQUIRE_SUPABASE_STORAGE=true.');
    } else {
      console.warn('[Startup Warning] SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY is unset; private uploads will not use remote Supabase Storage.');
    }
  }

  if (!(process.env.CORS_ALLOWED_ORIGINS || '').trim()) {
    console.warn('[Startup Warning] CORS_ALLOWED_ORIGINS is empty; restrict web origins in production.');
  }

  if (errors.length > 0) {
    console.error('[FATAL] Refusing to start Pattrack Backend in production with unsafe configuration:');
    errors.forEach((e) => console.error(' - ' + e));
    process.exit(1);
  }
}

const app = express();
const server = http.createServer(app);

// Trust reverse proxy headers (Nginx, Cloudflare, Render, Railway, AWS ALB) for accurate client IP & rate limiting
const trustProxyRaw = process.env.TRUST_PROXY;
if (trustProxyRaw !== undefined) {
  const num = parseInt(trustProxyRaw, 10);
  app.set('trust proxy', isNaN(num) ? trustProxyRaw === 'true' : num);
} else if (IS_PRODUCTION) {
  app.set('trust proxy', 1);
}

// Security headers & CORS allowlist (uses '*' fallback for local mobile/Expo dev if unset)
const rawCorsOrigins = (process.env.CORS_ALLOWED_ORIGINS || '').trim();
const allowedOrigins = rawCorsOrigins ? rawCorsOrigins.split(',').map((o) => o.trim()).filter(Boolean) : null;
const corsOriginOption = allowedOrigins && allowedOrigins.length > 0 ? allowedOrigins : '*';

app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (IS_PRODUCTION) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

app.use(
  cors({
    origin: corsOriginOption,
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization']
  })
);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Lightweight structured request logging (never logs headers/secrets/bodies)
app.use((req, res, next) => {
  const reqId = req.headers['x-request-id'] || crypto.randomBytes(6).toString('hex');
  const startedAt = Date.now();
  res.setHeader('X-Request-Id', reqId);

  if (IS_PRODUCTION || process.env.ENABLE_REQUEST_LOGS === 'true') {
    res.on('finish', () => {
      if (req.path === '/api/health' && res.statusCode === 200) return;
      console.log(
        JSON.stringify({
          ts: new Date().toISOString(),
          reqId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          durationMs: Date.now() - startedAt
        })
      );
    });
  }
  next();
});

// Rate limiting for general API & tighter auth limiter
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.RATE_LIMIT_MAX || '1200', 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many requests, please try again later.' }
});
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.AUTH_RATE_LIMIT_MAX || '150', 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many authentication attempts, please wait briefly.' }
});
const passwordResetLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: parseInt(process.env.PASSWORD_RESET_RATE_LIMIT_MAX || '10', 10),
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    code: 'RATE_LIMITED',
    message: 'Too many password reset attempts. Please wait 15 minutes before trying again.'
  }
});
app.use('/api/', apiLimiter);
app.use('/api/auth/login', authLimiter);
app.use('/api/rto/auth/login', authLimiter);
app.use('/api/rto/auth/register', authLimiter);
app.use('/api/rto/platform/auth/login', authLimiter);
app.use('/api/rto/platform/auth/register', authLimiter);
app.use('/api/rto/applications/status', authLimiter);
app.use('/api/rto/auth/forgot-password', passwordResetLimiter);
app.use('/api/rto/auth/reset-password', passwordResetLimiter);

// Socket.IO Setup (supports external HTTPS proxies + mobile cellular reconnects + polling fallback)
const io = new Server(server, {
  cors: {
    origin: corsOriginOption,
    methods: ['GET', 'POST']
  },
  transports: ['websocket', 'polling'],
  pingTimeout: 30000,
  pingInterval: 15000,
  maxHttpBufferSize: 1e6,
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
    skipMiddlewares: false
  }
});

initializeSocket(io);

let backgroundJobsEnabled = false;
let schedulerInitPromise = null;

async function checkPostgresConnectivity() {
  try {
    const { rows } = await pool.query('SELECT 1 AS healthy');
    return {
      connected: rows[0]?.healthy === 1,
      error: rows[0]?.healthy === 1 ? null : 'Unexpected health query result',
      code: null
    };
  } catch (err) {
    return {
      connected: false,
      error: err.message,
      code: err.code || null
    };
  }
}

async function verifyHealthAndEnableBackgroundJobs() {
  if (backgroundJobsEnabled) {
    return { connected: true, backgroundJobsEnabled: true, error: null };
  }
  if (schedulerInitPromise) {
    return schedulerInitPromise;
  }

  schedulerInitPromise = (async () => {
    const health = await checkPostgresConnectivity();
    if (!health.connected) {
      stopDispatchScheduler();
      stopRtoRetryScheduler();
      backgroundJobsEnabled = false;
      return {
        connected: false,
        backgroundJobsEnabled: false,
        error: health.error,
        code: health.code
      };
    }

    if (process.env.DISABLE_BACKGROUND_JOBS !== 'true') {
      await recoverPendingDispatches();
      startDispatchScheduler();
      startRtoRetryScheduler();
      backgroundJobsEnabled = true;
    }

    return {
      connected: true,
      backgroundJobsEnabled,
      error: null,
      code: null
    };
  })().finally(() => {
    schedulerInitPromise = null;
  });

  return schedulerInitPromise;
}

// Health & Readiness Checks
app.get('/api/health', async (req, res) => {
  const diag = getPostgresConfigDiagnostic();
  const health = await checkPostgresConnectivity();

  if (health.connected) {
    if (!backgroundJobsEnabled && process.env.DISABLE_BACKGROUND_JOBS !== 'true') {
      await verifyHealthAndEnableBackgroundJobs();
    }
    return res.json({
      status: 'healthy',
      service: 'Pattrack Emergency Ambulance API',
      databaseEngine: 'postgresql',
      connectionSource: diag.source,
      environment: process.env.NODE_ENV || 'development',
      uptimeSec: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      database: 'connected',
      backgroundJobsEnabled
    });
  }

  return res.status(503).json({
    status: 'unhealthy',
    databaseEngine: 'postgresql',
    database: 'disconnected',
    backgroundJobsEnabled: false,
    ...(diag.configured ? {} : { missingEnv: diag.missingEnv }),
    error: health.error
  });
});

app.get('/api/ready', async (req, res) => {
  try {
    await pool.query('SELECT id FROM rto_offices LIMIT 1');
    return res.json({ ready: true, timestamp: new Date().toISOString() });
  } catch (err) {
    return res.status(503).json({ ready: false, error: err.message });
  }
});

// API Routes
app.use('/api/auth', authRoutes);
app.use('/api/patient', patientRoutes);
app.use('/api/driver', driverRoutes);
app.use('/api/emergency', emergencyRoutes);
app.use('/api/hospitals', hospitalRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/documents', documentRoutes);
app.use('/api/rto', rtoRoutes);
app.use('/api/rto-directory', rtoDirectoryRoutes);

// 404 Handler
app.use((req, res) => {
  res.status(404).json({ success: false, message: `Cannot ${req.method} ${req.url}` });
});

// Global Error Handler
app.use((err, req, res, next) => {
  console.error('[Unhandled Server Error]:', err.message || err);
  if (err && (err.name === 'MulterError' || err.message?.startsWith('Invalid MIME') || err.message?.startsWith('Invalid file'))) {
    return res.status(400).json({ success: false, message: err.message });
  }
  res.status(500).json({
    success: false,
    message: 'An unexpected internal server error occurred.',
    error: !IS_PRODUCTION ? err.message : undefined
  });
});

function startServer(port = parseInt(process.env.PORT || '5000', 10), host = process.env.HOST || '0.0.0.0') {
  validateProductionEnvironment();
  return new Promise((resolve) => {
    server.listen(port, host, async () => {
      console.log(`=======================================================`);
      console.log(`🚑 PATTRACK EMERGENCY AMBULANCE BACKEND RUNNING`);
      console.log(`📡 Host: ${host} | Port: ${port} | Environment: ${process.env.NODE_ENV || 'development'}`);
      console.log(`🏥 Health Check: http://${host === '0.0.0.0' ? 'localhost' : host}:${port}/api/health`);
      if (!IS_PRODUCTION) {
        const nets = os.networkInterfaces();
        const lanIps = [];
        Object.values(nets).forEach((iface) => {
          (iface || []).forEach((info) => {
            if (info.family === 'IPv4' && !info.internal) lanIps.push(info.address);
          });
        });
        if (lanIps.length > 0) {
          console.log(`📱 LAN Health Check: http://${lanIps[0]}:${port}/api/health`);
        }
      }
      console.log(`⚡ Socket.IO Ready on ws://${host}:${port}`);
      console.log(`=======================================================`);

      // Verify PostgreSQL connectivity BEFORE enabling dispatch & RTO background jobs
      const startupHealth = await verifyHealthAndEnableBackgroundJobs();
      if (startupHealth.connected) {
        console.log('[Startup] PostgreSQL connectivity verified. Dispatch & RTO background jobs are active.');
      } else {
        console.warn(`[Startup] PostgreSQL check failed (${startupHealth.error}). Dispatch & RTO background jobs will stay disabled until GET /api/health succeeds.`);
      }
      resolve(server);
    });
  });
}

if (require.main === module) {
  startServer();
}

let isShuttingDown = false;
function shutdownGracefully(signal) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`${signal} received. Shutting down gracefully...`);
  stopDispatchScheduler();
  stopRtoRetryScheduler();
  server.close(() => {
    pool.end().then(() => {
      console.log('Server and DB pool closed.');
      process.exit(0);
    }).catch(() => process.exit(1));
  });
  setTimeout(() => process.exit(0), 10000).unref();
}

process.on('SIGTERM', () => shutdownGracefully('SIGTERM'));
process.on('SIGINT', () => shutdownGracefully('SIGINT'));

module.exports = {
  app,
  server,
  io,
  startServer,
  stopDispatchScheduler,
  stopRtoRetryScheduler,
  validateProductionEnvironment,
  checkPostgresConnectivity,
  verifyHealthAndEnableBackgroundJobs
};
