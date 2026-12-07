const { getAllStatesAndUTs, normalizeStateCode, getOfficesByState } = require('../services/rtoDirectoryService');

async function listDirectoryStates(req, res) {
  const q = String(req.query.q || '').trim().toLowerCase();
  const allStates = getAllStatesAndUTs();
  const filtered = q
    ? allStates.filter(
        (s) =>
          s.stateName.toLowerCase().includes(q) ||
          s.stateCode.toLowerCase().includes(q)
      )
    : allStates;

  return res.json({
    success: true,
    count: filtered.length,
    totalStates: allStates.filter((s) => s.type === 'state').length,
    totalUnionTerritories: allStates.filter((s) => s.type === 'union_territory').length,
    states: filtered
  });
}

async function listDirectoryOfficesByState(req, res) {
  try {
    const stateCodeInput = req.query.stateCode || req.query.state || '';
    if (!String(stateCodeInput).trim()) {
      return res.status(400).json({
        success: false,
        code: 'STATE_CODE_REQUIRED',
        message: 'stateCode query parameter is required to fetch RTO offices dynamically.'
      });
    }

    const stateMeta = normalizeStateCode(stateCodeInput);
    if (!stateMeta) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_STATE_CODE',
        message: 'Unsupported state or union territory identifier.'
      });
    }

    const q = String(req.query.q || '').trim();
    const forceRefresh = req.query.refresh === 'true';
    const result = await getOfficesByState(stateMeta.stateCode, {
      search: q,
      forceRefresh
    });

    return res.json({
      success: true,
      ...result
    });
  } catch (err) {
    console.error('List Directory Offices Error:', err);
    return res.status(err.statusCode || 500).json({
      success: false,
      code: err.code || 'RTO_DIRECTORY_ERROR',
      message: err.message || 'Unable to load RTO offices for the selected state.'
    });
  }
}

module.exports = {
  listDirectoryStates,
  listDirectoryOfficesByState
};
