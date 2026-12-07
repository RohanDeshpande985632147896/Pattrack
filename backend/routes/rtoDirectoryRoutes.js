const express = require('express');
const router = express.Router();
const { listDirectoryStates, listDirectoryOfficesByState } = require('../controllers/rtoDirectoryController');

// Public read endpoints for dynamic, state-dependent India RTO selection
router.get('/states', listDirectoryStates);
router.get('/offices', listDirectoryOfficesByState);

module.exports = router;
