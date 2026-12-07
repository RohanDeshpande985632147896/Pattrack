const express = require('express');
const router = express.Router();
const {
  listHospitals,
  discoverHospitals,
  previewHospitalRoute,
  getHospitalById
} = require('../controllers/hospitalController');
const { authenticateToken } = require('../middlewares/authMiddleware');

router.use(authenticateToken);

router.get('/', listHospitals);
router.get('/discover', discoverHospitals);
router.get('/route-preview', previewHospitalRoute);
router.get('/:id', getHospitalById);

module.exports = router;
