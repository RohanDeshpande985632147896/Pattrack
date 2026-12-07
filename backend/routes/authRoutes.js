const express = require('express');
const router = express.Router();
const { authenticateToken } = require('../middlewares/authMiddleware');
const {
  registerPatient,
  registerDriver,
  login,
  refreshToken,
  upgradeSession,
  switchRole,
  changePassword,
  logout,
  getMe,
  listVerifiedRtoOffices,
  updatePushToken
} = require('../controllers/authController');

router.get('/rto-offices', listVerifiedRtoOffices);
router.post('/register/patient', registerPatient);
router.post('/register/driver', registerDriver);
router.post('/add-role/patient', authenticateToken, registerPatient);
router.post('/add-role/driver', authenticateToken, registerDriver);
router.post('/login', login);
router.post('/refresh', refreshToken);
router.post('/upgrade-session', authenticateToken, upgradeSession);
router.post('/switch-role', authenticateToken, switchRole);
router.post('/change-password', authenticateToken, changePassword);
router.post('/logout', logout);
router.get('/me', authenticateToken, getMe);
router.post('/push-token', authenticateToken, updatePushToken);

module.exports = router;
