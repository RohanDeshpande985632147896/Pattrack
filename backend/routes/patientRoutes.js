const express = require('express');
const router = express.Router();
const {
  getPatientProfile,
  updatePatientProfile,
  updateMedicalRecords,
  addEmergencyContact,
  updateEmergencyContact,
  deleteEmergencyContact
} = require('../controllers/patientController');
const { authenticateToken, requireRole } = require('../middlewares/authMiddleware');

router.use(authenticateToken);
router.use(requireRole(['patient']));

router.get('/profile', getPatientProfile);
router.put('/profile', updatePatientProfile);
router.put('/medical-records', updateMedicalRecords);
router.post('/contacts', addEmergencyContact);
router.put('/contacts/:contactId', updateEmergencyContact);
router.delete('/contacts/:contactId', deleteEmergencyContact);

module.exports = router;
