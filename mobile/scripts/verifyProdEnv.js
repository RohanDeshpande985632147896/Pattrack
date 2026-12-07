/**
 * PATTRACK MOBILE & PORTAL — PRE-BUILD PRODUCTION VERIFICATION SCRIPT
 * ───────────────────────────────────────────────────────────────────────────
 * Usage:
 *   node scripts/verifyProdEnv.js --source-only
 *   EXPO_PUBLIC_API_URL=https://api.yourdomain.com/api node scripts/verifyProdEnv.js
 *
 * Verifies:
 * 1. Zero secret leaks (Supabase service_role, DB URLs, passwords, JWT secrets,
 *    Google server keys) anywhere in `mobile/src` or `rto-portal/src`.
 * 2. When not `--source-only`, EXPO_PUBLIC_API_URL uses HTTPS (never local Wi-Fi
 *    IP / emulator / placeholder) and `/api/health` reports PostgreSQL connected.
 */

const fs = require('fs');
const path = require('path');

const DISALLOWED = [
  'your-pattrack-domain.com',
  '192.168.10.9',
  '192.168.10.9',
  '10.68.114.82',
  '10.48.140.82',
  '10.50.143.82',
  '10.0.2.2',
  'localhost',
  '127.0.0.1'
];

const FORBIDDEN_PATTERNS = [
  /(?<!VITE_)GOOGLE_MAPS_API_KEY/,
  /JWT_SECRET/,
  /REFRESH_SECRET/,
  /DB_PASSWORD/,
  /PGPASSWORD/,
  /DIRECT_DATABASE_URL/,
  /DATABASE_URL/,
  /SUPABASE_SERVICE_ROLE_KEY/,
  /sb_secret_[A-Za-z0-9_\-]+/,
  /abc786/,
  /pattrack_super_secure/,
  /AIza[0-9A-Za-z\-_]{35}/
];

function walkJsFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) results.push(...walkJsFiles(full));
    else if (/\.(js|jsx|ts|tsx)$/.test(entry.name)) results.push(full);
  }
  return results;
}

async function main() {
  const sourceOnly = process.argv.includes('--source-only');

  const mobileFiles = walkJsFiles(path.join(__dirname, '..', 'src'));
  const portalFiles = walkJsFiles(path.join(__dirname, '..', '..', 'rto-portal', 'src'));
  const allFiles = [...mobileFiles, ...portalFiles];

  for (const file of allFiles) {
    const content = fs.readFileSync(file, 'utf8');
    for (const pat of FORBIDDEN_PATTERNS) {
      if (pat.test(content)) {
        throw new Error(`Security check failed: secret pattern ${pat} found in ${file}`);
      }
    }
  }
  console.log(
    `✅ Client source hygiene passed (${mobileFiles.length} mobile files + ${portalFiles.length} portal files scanned, zero backend/Supabase secrets).`
  );

  if (sourceOnly) {
    return;
  }

  const apiUrl = (process.env.EXPO_PUBLIC_API_URL || '').trim().replace(/\/+$/, '');
  if (!apiUrl) {
    throw new Error('Missing EXPO_PUBLIC_API_URL. Set it to your live HTTPS backend URL before building.');
  }
  if (!apiUrl.startsWith('https://')) {
    throw new Error(`EXPO_PUBLIC_API_URL must use https:// in production builds. Got: ${apiUrl}`);
  }
  if (DISALLOWED.some((d) => apiUrl.toLowerCase().includes(d))) {
    throw new Error(`EXPO_PUBLIC_API_URL must not reference local/placeholder host: ${apiUrl}`);
  }

  const healthUrl = (apiUrl.endsWith('/api') ? apiUrl : `${apiUrl}/api`) + '/health';
  console.log(`Checking hosted health endpoint: ${healthUrl} ...`);
  const res = await fetch(healthUrl, { signal: AbortSignal.timeout(8000) });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.status !== 'healthy' || body.database !== 'connected') {
    throw new Error(`Hosted health check failed (${res.status}): ${JSON.stringify(body)}`);
  }
  console.log(
    `✅ Hosted backend & PostgreSQL database verified healthy over HTTPS (engine=${body.databaseEngine || 'postgresql'}).`
  );
}

main().catch((err) => {
  console.error('❌ Production Pre-Build Check Failed:', err.message);
  process.exit(1);
});
