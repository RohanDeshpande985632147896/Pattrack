const { query } = require('../config/db');
const {
  discoverHospitalsProgressive,
  getRecommendedHospitals
} = require('../services/hospitalService');
const { computeRoute, getProviderCapabilities } = require('../services/mappingProvider');

async function listHospitals(req, res) {
  try {
    const { latitude, longitude, cardiac, burn, pediatric } = req.query;

    if (latitude != null && longitude != null) {
      const lat = parseFloat(latitude);
      const lon = parseFloat(longitude);
      if (isNaN(lat) || isNaN(lon)) {
        return res.status(400).json({ success: false, message: 'Valid latitude and longitude are required.' });
      }
      const recommended = await getRecommendedHospitals(lat, lon, {
        cardiac: cardiac === 'true',
        burn: burn === 'true',
        pediatric: pediatric === 'true'
      });
      return res.json({ success: true, count: recommended.length, hospitals: recommended });
    }

    const rows = await query(
      'SELECT * FROM hospitals WHERE is_active = TRUE ORDER BY is_verified DESC, trauma_level ASC, name ASC'
    );
    return res.json({ success: true, count: rows.length, hospitals: rows });
  } catch (err) {
    console.error('List Hospitals Error:', err);
    return res.status(500).json({ success: false, message: 'Server error retrieving hospitals' });
  }
}

/**
 * Progressive Dynamic Hospital Discovery Endpoint
 * Origin is always the PATIENT pickup location (either looked up via emergencyRequestId or supplied coordinates).
 */
async function discoverHospitals(req, res) {
  try {
    const {
      emergencyRequestId,
      latitude,
      longitude,
      startTierIndex,
      targetRadiusKm,
      expandUntilFirstResult,
      includeExternal,
      cardiac,
      burn,
      pediatric
    } = req.query;

    let originLat = latitude != null ? parseFloat(latitude) : null;
    let originLng = longitude != null ? parseFloat(longitude) : null;
    let originSource = 'query_coordinates';

    if (emergencyRequestId) {
      const reqRows = await query(
        'SELECT id, pickup_latitude, pickup_longitude FROM emergency_requests WHERE id = $1 LIMIT 1',
        [emergencyRequestId]
      );
      if (reqRows.length === 0) {
        return res.status(404).json({ success: false, message: 'Emergency request not found.' });
      }
      originLat = parseFloat(reqRows[0].pickup_latitude);
      originLng = parseFloat(reqRows[0].pickup_longitude);
      originSource = 'patient_pickup_coordinates';
    }

    if (
      originLat == null ||
      originLng == null ||
      isNaN(originLat) ||
      isNaN(originLng) ||
      (Math.abs(originLat) < 0.0001 && Math.abs(originLng) < 0.0001) ||
      originLat < -90 ||
      originLat > 90 ||
      originLng < -180 ||
      originLng > 180
    ) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_PICKUP_COORDINATES',
        message: 'Valid patient pickup GPS coordinates or emergencyRequestId are required before searching nearby hospitals.'
      });
    }

    const discovery = await discoverHospitalsProgressive({
      latitude: originLat,
      longitude: originLng,
      startTierIndex: startTierIndex ? parseInt(startTierIndex, 10) : 0,
      targetRadiusKm: targetRadiusKm ? parseFloat(targetRadiusKm) : null,
      expandUntilFirstResult: expandUntilFirstResult !== 'false',
      includeExternal: includeExternal !== 'false',
      requiredFacilities: {
        cardiac: cardiac === 'true',
        burn: burn === 'true',
        pediatric: pediatric === 'true'
      }
    });

    return res.json({
      success: true,
      originSource,
      count: discovery.hospitals.length,
      ...discovery
    });
  } catch (err) {
    console.error('Discover Hospitals Error:', err);
    return res.status(500).json({ success: false, message: 'Server error discovering hospitals' });
  }
}

/**
 * Preview pickup -> candidate hospital route cleanly before confirming DONE
 */
async function previewHospitalRoute(req, res) {
  try {
    const { hospitalId, emergencyRequestId, originLat, originLng } = req.query;
    if (!hospitalId) {
      return res.status(400).json({ success: false, message: 'hospitalId is required.' });
    }

    const hRows = await query('SELECT id, name, latitude, longitude, is_verified FROM hospitals WHERE id = $1 LIMIT 1', [
      hospitalId
    ]);
    if (hRows.length === 0) {
      return res.status(404).json({ success: false, message: 'Hospital not found.' });
    }

    let lat = originLat != null ? parseFloat(originLat) : null;
    let lng = originLng != null ? parseFloat(originLng) : null;
    if (emergencyRequestId) {
      const emRows = await query('SELECT pickup_latitude, pickup_longitude FROM emergency_requests WHERE id = $1 LIMIT 1', [
        emergencyRequestId
      ]);
      if (emRows.length > 0) {
        lat = parseFloat(emRows[0].pickup_latitude);
        lng = parseFloat(emRows[0].pickup_longitude);
      }
    }

    if (lat == null || lng == null || isNaN(lat) || isNaN(lng)) {
      return res.status(400).json({ success: false, message: 'Valid origin coordinates or emergencyRequestId required.' });
    }

    const route = await computeRoute(lat, lng, hRows[0].latitude, hRows[0].longitude);
    return res.json({
      success: true,
      hospital: hRows[0],
      route,
      providerCapabilities: getProviderCapabilities().missingCredentials
    });
  } catch (err) {
    console.error('Preview Route Error:', err);
    return res.status(500).json({ success: false, message: 'Server error computing hospital route' });
  }
}

async function getHospitalById(req, res) {
  try {
    const { id } = req.params;
    const rows = await query('SELECT * FROM hospitals WHERE id = $1', [id]);
    if (rows.length === 0) {
      return res.status(404).json({ success: false, message: 'Hospital not found' });
    }
    return res.json({ success: true, hospital: rows[0] });
  } catch (err) {
    console.error('Get Hospital Error:', err);
    return res.status(500).json({ success: false, message: 'Server error retrieving hospital details' });
  }
}

module.exports = {
  listHospitals,
  discoverHospitals,
  previewHospitalRoute,
  getHospitalById
};
