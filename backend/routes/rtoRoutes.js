const express = require('express');
const router = express.Router();
const {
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
  getRtoReportsSummary
} = require('../controllers/rtoController');
const {
  getPlatformSetupStatus,
  registerInitialPlatformAdmin,
  loginPlatformAdmin,
  getPlatformOverview,
  createOrVerifyRtoOffice,
  listOfficerApplications,
  servePlatformVerificationDocument,
  reviewSingleVerificationDocument,
  decideOfficerApplication,
  listPlatformAuditLogs
} = require('../controllers/platformAdminController');
const { serveDocument } = require('../controllers/documentController');
const {
  authenticateToken,
  requireApprovedRto,
  requirePlatformAdmin
} = require('../middlewares/authMiddleware');
const { handleRtoVerificationUpload } = require('../middlewares/uploadMiddleware');

// ─── Public RTO Officer Endpoints ────────────────────────────────────────
router.get('/offices', listRtoOffices);
router.get('/jurisdictions', listPublicJurisdictions);
router.post('/auth/login', loginRtoPortal);
router.post('/auth/register', handleRtoVerificationUpload, registerRtoOfficer);
router.post('/applications/status', checkRtoApplicationStatus);
router.post('/applications/resubmit', handleRtoVerificationUpload, resubmitRtoApplicationDocuments);
router.post('/auth/forgot-password', forgotPasswordRto);
router.post('/auth/reset-password', resetPasswordRto);

// ─── Pattrack Super Admin Portal (one-time initial setup + direct login) ─
router.get('/platform/auth/setup-status', getPlatformSetupStatus);
router.post('/platform/auth/register', registerInitialPlatformAdmin);
router.post('/platform/auth/login', loginPlatformAdmin);
router.get('/platform/overview', authenticateToken, requirePlatformAdmin, getPlatformOverview);
router.post('/platform/offices', authenticateToken, requirePlatformAdmin, createOrVerifyRtoOffice);
router.get('/platform/applications', authenticateToken, requirePlatformAdmin, listOfficerApplications);
router.get('/platform/documents/:docId/file', authenticateToken, requirePlatformAdmin, servePlatformVerificationDocument);
router.post('/platform/documents/:docId/review', authenticateToken, requirePlatformAdmin, reviewSingleVerificationDocument);
router.post('/platform/applications/:rtoUserId/decision', authenticateToken, requirePlatformAdmin, decideOfficerApplication);
router.get('/platform/audit-logs', authenticateToken, requirePlatformAdmin, listPlatformAuditLogs);

// ─── Approved Single-Office RTO Officer Routes ──────────────────────────
router.use(authenticateToken);
router.use(requireApprovedRto);

router.get('/dashboard', getRtoDashboard);
router.get('/emergencies', listRtoEmergencies);
router.get('/emergencies/history', listRtoEmergencyHistory);
router.get('/emergencies/:emergencyId', getRtoEmergencyDetail);
router.post('/clearances/:clearanceId/status', updateClearanceStatus);

router.get('/drivers', listRtoDrivers);
router.post('/drivers/:driverId/verify', verifyRtoDriver);
router.post('/drivers/:driverId/documents/:documentId/verify', verifyRtoDriverDocument);
router.get('/documents/:documentId/file', serveDocument);

router.get('/audit-logs', getRtoAuditLogs);
router.get('/reports/summary', getRtoReportsSummary);

module.exports = router;
