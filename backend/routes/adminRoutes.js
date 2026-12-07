const express = require('express');
const router = express.Router();
const {
  adminListPendingDocuments,
  adminListDriverDocuments,
  adminVerifyDocument,
  adminListDriverVerifications,
  serveDocument
} = require('../controllers/documentController');
const { authenticateToken, requireRole } = require('../middlewares/authMiddleware');

router.use(authenticateToken);
router.use(requireRole(['admin']));

router.get('/documents/pending', adminListPendingDocuments);
router.get('/documents/:documentId/file', serveDocument);
router.post('/documents/:documentId/verify', adminVerifyDocument);
router.get('/drivers/verifications', adminListDriverVerifications);
router.get('/drivers/:driverId/documents', adminListDriverDocuments);

module.exports = router;
