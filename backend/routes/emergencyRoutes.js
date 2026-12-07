const express = require('express');
const router = express.Router();
const {
  createSOS,
  acceptEmergency,
  confirmHospitalSelectionCore,
  updateEmergencyStatus,
  getActiveEmergency,
  getEmergencyStatusById,
  cancelEmergency
} = require('../controllers/emergencyController');
const { authenticateToken, requireRole, requireVerifiedDriver } = require('../middlewares/authMiddleware');

router.use(authenticateToken);

// 1-Tap SOS creation by patient
router.post('/sos', requireRole(['patient']), createSOS);

// Atomic acceptance by verified driver
router.post('/accept', requireRole(['driver']), requireVerifiedDriver, acceptEmergency);

// Driver hospital selection DONE -> route + single-RTO road-clearance notification
router.post('/confirm-hospital', requireRole(['driver', 'admin']), confirmHospitalSelectionCore);

// Status updates (arrived, picked_up, hospital_selected, completed)
router.post('/status', updateEmergencyStatus);

// Active emergency lookup (patient or driver)
router.get('/active', getActiveEmergency);

// Authoritative single-emergency status lookup for missed-socket/background resync
router.get('/:emergencyRequestId/status', getEmergencyStatusById);

// Cancel emergency
router.post('/cancel', cancelEmergency);

module.exports = router;
