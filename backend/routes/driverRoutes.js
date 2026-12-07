const express = require('express');
const router = express.Router();
const {
  getDriverDashboard,
  getDriverProfile,
  updateDriverProfile,
  toggleOnlineStatus,
  updateLocation,
  getDriverTrips
} = require('../controllers/driverController');
const {
  uploadDocument,
  listMyDocuments,
  serveDocument
} = require('../controllers/documentController');
const { handleDocumentUpload } = require('../middlewares/uploadMiddleware');
const { authenticateToken, requireRole } = require('../middlewares/authMiddleware');

router.use(authenticateToken);
router.use(requireRole(['driver']));

router.get('/dashboard', getDriverDashboard);
router.get('/profile', getDriverProfile);
router.put('/profile', updateDriverProfile);
router.post('/availability', toggleOnlineStatus);
router.post('/location', updateLocation);
router.get('/trips', getDriverTrips);

// Driver document upload & retrieval routes
router.post('/documents', handleDocumentUpload, uploadDocument);
router.get('/documents', listMyDocuments);
router.get('/documents/:documentId', serveDocument);

module.exports = router;
