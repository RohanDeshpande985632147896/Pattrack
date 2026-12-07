const express = require('express');
const router = express.Router();
const { serveDocument } = require('../controllers/documentController');
const { authenticateToken } = require('../middlewares/authMiddleware');

router.use(authenticateToken);

// Authenticated retrieval (documentController enforces admin or owning driver only)
router.get('/:documentId', serveDocument);

module.exports = router;
