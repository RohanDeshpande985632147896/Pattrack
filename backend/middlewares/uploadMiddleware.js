/**
 * Multer file upload middleware for private Supabase Storage / secure vault uploads.
 * Validates MIME type, extension, and file size in memory so no orphan temp files
 * remain on disk if validation or DB persistence fails.
 */

const multer = require('multer');
const path = require('path');

const UPLOAD_DIR = process.env.SECURE_UPLOAD_DIR
  ? path.resolve(process.env.SECURE_UPLOAD_DIR)
  : path.join(__dirname, '..', 'secure_uploads');

const ALLOWED_MIMES = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
const MIME_ALIASES = {
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/x-png': 'image/png'
};
const ALLOWED_EXTS = ['.jpg', '.jpeg', '.png', '.webp', '.pdf'];
const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB per file

const fileFilter = (req, file, cb) => {
  const rawMime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();
  const canonicalMime = MIME_ALIASES[rawMime] || rawMime;
  file.mimetype = canonicalMime;

  const ext = path.extname(file.originalname || '').toLowerCase();
  if (!ALLOWED_MIMES.includes(canonicalMime)) {
    return cb(new Error(`Invalid MIME type: ${file.mimetype}. Allowed: JPEG, PNG, WebP, PDF.`), false);
  }
  if (!ALLOWED_EXTS.includes(ext)) {
    return cb(new Error(`Invalid file extension: ${ext}. Allowed: ${ALLOWED_EXTS.join(', ')}`), false);
  }
  cb(null, true);
};

const uploadMiddleware = multer({
  storage: multer.memoryStorage(),
  fileFilter,
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: 5
  }
});

function handleDocumentUpload(req, res, next) {
  uploadMiddleware.single('document')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ success: false, message: 'File exceeds maximum size of 10 MB.' });
      }
      return res.status(400).json({ success: false, message: `Upload error: ${err.message}` });
    }
    return res.status(400).json({ success: false, message: err.message || 'Invalid file upload.' });
  });
}

function handleRtoVerificationUpload(req, res, next) {
  if (!req.is('multipart/form-data')) {
    return next();
  }
  const uploader = uploadMiddleware.fields([
    { name: 'governmentIdDocument', maxCount: 1 },
    { name: 'appointmentOrderDocument', maxCount: 1 },
    { name: 'postingOrderDocument', maxCount: 1 },
    { name: 'verificationDocument', maxCount: 1 },
    { name: 'secondaryDocument', maxCount: 1 },
    { name: 'document', maxCount: 1 }
  ]);
  uploader(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ success: false, message: 'Verification file exceeds maximum size of 10 MB.' });
      }
      return res.status(400).json({ success: false, message: `Verification upload error: ${err.message}` });
    }
    return res.status(400).json({ success: false, message: err.message || 'Invalid verification file upload.' });
  });
}

module.exports = uploadMiddleware;
module.exports.handleDocumentUpload = handleDocumentUpload;
module.exports.handleRtoVerificationUpload = handleRtoVerificationUpload;
module.exports.UPLOAD_DIR = UPLOAD_DIR;
module.exports.ALLOWED_MIMES = ALLOWED_MIMES;
module.exports.ALLOWED_EXTS = ALLOWED_EXTS;
module.exports.MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_BYTES;
