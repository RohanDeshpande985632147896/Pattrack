/**
 * PATTRACK — PRIVATE STORAGE SERVICE (SUPABASE STORAGE + SAFE LOCAL TEST FALLBACK)
 * ──────────────────────────────────────────────────────────────────────────────
 * Security Guarantees:
 * - Uses SUPABASE_SERVICE_ROLE_KEY strictly on the backend (never in mobile/rto-portal).
 * - Stores files ONLY inside private Supabase Storage buckets:
 *     - patient-documents
 *     - driver-documents
 *     - rto-documents
 *     - platform-admin-records
 * - Verifies magic bytes, MIME allowlist, size limit (<= 10 MB), and SHA-256 checksum.
 * - Never exposes public bucket URLs; downloads via authenticated backend proxy or
 *   time-limited signed URLs (default 120 seconds).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const {
  UPLOAD_DIR,
  ALLOWED_MIMES,
  ALLOWED_EXTS,
  MAX_FILE_SIZE_BYTES
} = require('../middlewares/uploadMiddleware');

const PRIVATE_BUCKETS = {
  PATIENT_DOCS: process.env.SUPABASE_BUCKET_PATIENT_DOCS || 'patient-documents',
  DRIVER_DOCS: process.env.SUPABASE_BUCKET_DRIVER_DOCS || 'driver-documents',
  RTO_DOCS: process.env.SUPABASE_BUCKET_RTO_DOCS || 'rto-documents',
  PLATFORM_ADMIN: process.env.SUPABASE_BUCKET_PLATFORM_ADMIN || 'platform-admin-records'
};

let cachedClient = null;
let cachedConfigKey = null;

function isConfiguredValue(val) {
  const s = String(val || '').trim();
  return Boolean(
    s &&
    !s.includes('[PROJECT-REF]') &&
    !s.includes('REPLACE_WITH') &&
    !s.includes('[YOUR-')
  );
}

function getStorageProviderMode() {
  const forced = String(process.env.STORAGE_PROVIDER || '').trim().toLowerCase();
  if (forced === 'local') return 'local';

  const hasSupabase =
    isConfiguredValue(process.env.SUPABASE_URL) &&
    isConfiguredValue(process.env.SUPABASE_SERVICE_ROLE_KEY);

  if (forced === 'supabase') return 'supabase';
  return hasSupabase ? 'supabase' : 'local';
}

function getSupabaseAdminClient() {
  const url = String(process.env.SUPABASE_URL || '').trim();
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (!isConfiguredValue(url) || !isConfiguredValue(serviceKey)) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be configured for Supabase Storage.');
  }

  const keyFingerprint = `${url}:${serviceKey.slice(0, 16)}`;
  if (!cachedClient || cachedConfigKey !== keyFingerprint) {
    cachedClient = createClient(url, serviceKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false
      }
    });
    cachedConfigKey = keyFingerprint;
  }

  return cachedClient;
}

function verifyMagicBytesBuffer(buf, mimetype) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return false;

  if (mimetype === 'image/jpeg') {
    return buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mimetype === 'image/png') {
    return (
      buf.length >= 8 &&
      buf[0] === 0x89 &&
      buf[1] === 0x50 &&
      buf[2] === 0x4e &&
      buf[3] === 0x47 &&
      buf[4] === 0x0d &&
      buf[5] === 0x0a &&
      buf[6] === 0x1a &&
      buf[7] === 0x0a
    );
  }
  if (mimetype === 'image/webp') {
    return (
      buf.length >= 12 &&
      buf.toString('ascii', 0, 4) === 'RIFF' &&
      buf.toString('ascii', 8, 12) === 'WEBP'
    );
  }
  if (mimetype === 'application/pdf') {
    return buf.length >= 5 && buf.toString('ascii', 0, 5) === '%PDF-';
  }
  return false;
}

function verifyFileMagicBytes(filePathOrBuffer, mimetype) {
  if (Buffer.isBuffer(filePathOrBuffer)) {
    return verifyMagicBytesBuffer(filePathOrBuffer, mimetype);
  }
  try {
    const fd = fs.openSync(filePathOrBuffer, 'r');
    const buf = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    return verifyMagicBytesBuffer(buf.subarray(0, bytesRead), mimetype);
  } catch (_) {
    return false;
  }
}

function getFileBuffer(file) {
  if (!file) return null;
  if (Buffer.isBuffer(file.buffer)) return file.buffer;
  if (file.path && fs.existsSync(file.path)) {
    return fs.readFileSync(file.path);
  }
  return null;
}

function computeSha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sanitizeFilename(originalName, fallback = 'document') {
  return path.basename(originalName || fallback).replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 255) || fallback;
}

function resolveExtension(originalName, mimetype) {
  const ext = path.extname(originalName || '').toLowerCase();
  if (ALLOWED_EXTS.includes(ext)) return ext;
  if (mimetype === 'image/jpeg') return '.jpg';
  if (mimetype === 'image/png') return '.png';
  if (mimetype === 'image/webp') return '.webp';
  if (mimetype === 'application/pdf') return '.pdf';
  return '';
}

function validateUploadFile(file) {
  if (!file) {
    const err = new Error('No file uploaded.');
    err.status = 400;
    throw err;
  }
  const mimetype = String(file.mimetype || '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_MIMES.includes(mimetype)) {
    const err = new Error(`Invalid MIME type (${mimetype}). Allowed: JPEG, PNG, WebP, PDF.`);
    err.status = 400;
    throw err;
  }
  const ext = path.extname(file.originalname || '').toLowerCase();
  if (!ALLOWED_EXTS.includes(ext)) {
    const err = new Error(`Invalid file extension (${ext}). Allowed: ${ALLOWED_EXTS.join(', ')}`);
    err.status = 400;
    throw err;
  }
  const buffer = getFileBuffer(file);
  const size = buffer ? buffer.length : Number(file.size || 0);
  if (!buffer || size <= 0 || size > MAX_FILE_SIZE_BYTES) {
    const err = new Error(size <= 0 ? 'Uploaded file is empty.' : 'File exceeds maximum size of 10 MB.');
    err.status = 400;
    throw err;
  }
  if (!verifyMagicBytesBuffer(buffer, mimetype)) {
    const err = new Error(`File "${file.originalname || 'document'}" content does not match declared MIME type (${mimetype}).`);
    err.status = 400;
    throw err;
  }
  return { buffer, mimetype, size, ext };
}

function buildSafeLocalPath(fileName) {
  const resolvedRoot = path.resolve(UPLOAD_DIR);
  const safeName = path.basename(String(fileName || ''));
  if (!safeName || safeName === '.' || safeName === '..') {
    return null;
  }
  const resolved = path.resolve(resolvedRoot, safeName);
  if (!resolved.startsWith(resolvedRoot + path.sep)) {
    return null;
  }
  return resolved;
}

/**
 * Upload validated file into a private Supabase Storage bucket (or safe local vault in local test mode).
 */
async function uploadPrivateFile({ bucket, prefixPath, file }) {
  const { buffer, mimetype, size, ext } = validateUploadFile(file);
  const sha256 = computeSha256(buffer);
  const cleanOriginal = sanitizeFilename(file.originalname, `doc${ext}`);
  const storedName = `${crypto.randomUUID()}${ext}`;
  const cleanPrefix = String(prefixPath || 'uploads').replace(/^\/+|\/+$/g, '').replace(/\.\./g, '');
  const storagePath = `${cleanPrefix}/${storedName}`;

  const mode = getStorageProviderMode();
  if (mode === 'supabase') {
    const supabase = getSupabaseAdminClient();
    const { error } = await supabase.storage.from(bucket).upload(storagePath, buffer, {
      contentType: mimetype,
      upsert: false
    });
    if (error) {
      throw new Error(`Private Supabase Storage upload failed (${bucket}/${storagePath}): ${error.message}`);
    }
    return {
      provider: 'supabase',
      bucket,
      storagePath,
      storedName,
      originalName: cleanOriginal,
      mimeType: mimetype,
      sizeBytes: size,
      sha256Checksum: sha256
    };
  }

  // Safe local fallback ONLY when running without Supabase Storage credentials (e.g. isolated offline tests)
  if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  }
  const localPath = buildSafeLocalPath(storedName);
  if (!localPath) {
    throw new Error('Invalid local storage path.');
  }
  fs.writeFileSync(localPath, buffer);

  return {
    provider: 'local',
    bucket,
    storagePath: storedName,
    storedName,
    originalName: cleanOriginal,
    mimeType: mimetype,
    sizeBytes: size,
    sha256Checksum: sha256
  };
}

/**
 * Download validated private object bytes from Supabase Storage or safe local test vault.
 */
async function downloadPrivateFile({ bucket, storagePath, fallbackUrl, expectedSha256 = null }) {
  const mode = getStorageProviderMode();

  if (mode === 'supabase' && bucket && storagePath && storagePath.includes('/')) {
    const supabase = getSupabaseAdminClient();
    const { data, error } = await supabase.storage.from(bucket).download(storagePath);
    if (error || !data) {
      return null;
    }
    const arrayBuffer = await data.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);
    if (expectedSha256 && computeSha256(buffer) !== expectedSha256) {
      throw new Error('Stored document checksum verification failed.');
    }
    return { buffer, provider: 'supabase' };
  }

  const candidateName = path.basename(String(storagePath || fallbackUrl || ''));
  const localPath = buildSafeLocalPath(candidateName);
  if (localPath && fs.existsSync(localPath)) {
    const buffer = fs.readFileSync(localPath);
    if (expectedSha256 && computeSha256(buffer) !== expectedSha256) {
      throw new Error('Stored document checksum verification failed.');
    }
    return { buffer, provider: 'local' };
  }

  return null;
}

/**
 * Generate a short-lived signed URL for private Supabase Storage objects.
 */
async function createSignedAccessUrl({ bucket, storagePath, ttlSeconds = null }) {
  const configuredTtl = parseInt(process.env.STORAGE_SIGNED_URL_TTL_SEC || '120', 10);
  const effectiveTtl = Math.max(30, Math.min(300, Number(ttlSeconds || configuredTtl || 120)));

  if (getStorageProviderMode() !== 'supabase' || !bucket || !storagePath || !storagePath.includes('/')) {
    return null;
  }

  const supabase = getSupabaseAdminClient();
  const { data, error } = await supabase.storage.from(bucket).createSignedUrl(storagePath, effectiveTtl);
  if (error || !data?.signedUrl) {
    throw new Error(`Unable to generate signed storage URL: ${error?.message || 'unknown error'}`);
  }

  return {
    signedUrl: data.signedUrl,
    expiresInSeconds: effectiveTtl
  };
}

async function deletePrivateFile({ bucket, storagePath, fallbackUrl }) {
  try {
    if (getStorageProviderMode() === 'supabase' && bucket && storagePath && storagePath.includes('/')) {
      const supabase = getSupabaseAdminClient();
      await supabase.storage.from(bucket).remove([storagePath]).catch(() => {});
    }
  } catch (_) {}

  try {
    const candidateName = path.basename(String(storagePath || fallbackUrl || ''));
    const localPath = buildSafeLocalPath(candidateName);
    if (localPath && fs.existsSync(localPath)) {
      fs.unlinkSync(localPath);
    }
  } catch (_) {}
}

async function deleteUploadedDescriptors(descriptors = []) {
  for (const item of descriptors) {
    await deletePrivateFile({
      bucket: item.bucket,
      storagePath: item.storagePath,
      fallbackUrl: item.storedName
    });
  }
}

module.exports = {
  PRIVATE_BUCKETS,
  getStorageProviderMode,
  getSupabaseAdminClient,
  verifyMagicBytesBuffer,
  verifyFileMagicBytes,
  computeSha256,
  sanitizeFilename,
  resolveExtension,
  validateUploadFile,
  buildSafeLocalPath,
  uploadPrivateFile,
  downloadPrivateFile,
  createSignedAccessUrl,
  deletePrivateFile,
  deleteUploadedDescriptors
};
