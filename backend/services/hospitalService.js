/**
 * PATTRACK — PROGRESSIVE DYNAMIC HOSPITAL DISCOVERY SERVICE
 * ─────────────────────────────────────────────────────────────────────
 * Origin: Patient pickup GPS coordinates.
 * Progressive radii tiers: 2 km -> 3 km -> 4 km -> 5 km -> 10 km -> 20 km -> 40 km
 *
 * Rules:
 * - Return initial valid results immediately without waiting for 40km scan.
 * - Deduplicate by hospital ID, external_place_id, and normalized name + proximity.
 * - Sort by genuine road distance when routing data is available; fallback honestly to Haversine.
 * - Clearly flag verified vs unverified hospital records; never fabricate facilities or availability.
 */

const { query } = require('../config/db');
const { calculateDistanceKm } = require('./locationService');
const {
  discoverExternalHospitals,
  computeRoadMatrix,
  getProviderCapabilities
} = require('./mappingProvider');

const PROGRESSIVE_RADII_KM = [2, 3, 4, 5, 10, 20, 40];

function normalizeName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

async function queryLocalHospitalsWithinRadius(latitude, longitude, radiusKm) {
  const radiusMeters = Math.max(100, parseFloat(radiusKm) * 1000.0);

  const rows = await query(
    `SELECT
       id, name, address, latitude, longitude, contact_number, emergency_helpline,
       trauma_level, has_icu, has_cardiac, has_burn_unit, has_pediatric,
       is_verified, facilities_verified, data_source, external_place_id, city,
       ROUND(
         (
           ST_Distance(
             COALESCE(
               location,
               ST_SetSRID(ST_MakePoint(longitude::double precision, latitude::double precision), 4326)::geography
             ),
             ST_SetSRID(ST_MakePoint($1::double precision, $2::double precision), 4326)::geography
           ) / 1000.0
         )::numeric,
         2
       ) AS straight_line_km
     FROM hospitals
     WHERE is_active = TRUE
       AND ST_DWithin(
         COALESCE(
           location,
           ST_SetSRID(ST_MakePoint(longitude::double precision, latitude::double precision), 4326)::geography
         ),
         ST_SetSRID(ST_MakePoint($1::double precision, $2::double precision), 4326)::geography,
         $3::double precision
       )
     ORDER BY straight_line_km ASC, is_verified DESC, id ASC`,
    [parseFloat(longitude), parseFloat(latitude), radiusMeters]
  );

  return rows.map((h) => ({
    ...h,
    latitude: parseFloat(h.latitude),
    longitude: parseFloat(h.longitude),
    straight_line_km: parseFloat(h.straight_line_km)
  }));
}

/**
 * Persist newly discovered external (Google Places / OpenStreetMap) hospitals with unverified flags
 * so drivers can select them cleanly without fabricating capabilities.
 */
async function upsertUnverifiedExternalHospitals(externalList) {
  const persisted = [];
  for (const ext of externalList) {
    if (!ext.external_place_id) continue;
    try {
      const existing = await query(
        'SELECT * FROM hospitals WHERE external_place_id = $1 LIMIT 1',
        [ext.external_place_id]
      );
      if (existing.length > 0) {
        persisted.push({
          ...existing[0],
          latitude: parseFloat(existing[0].latitude),
          longitude: parseFloat(existing[0].longitude)
        });
        continue;
      }

      const inserted = await query(
        `INSERT INTO hospitals
         (name, address, latitude, longitude, contact_number, emergency_helpline,
          trauma_level, has_icu, has_cardiac, has_burn_unit, has_pediatric,
          is_verified, facilities_verified, data_source, external_place_id, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, 'General', FALSE, FALSE, FALSE, FALSE, FALSE, FALSE, $7, $8, TRUE)
         ON CONFLICT (external_place_id) DO NOTHING
         RETURNING *`,
        [
          String(ext.name).slice(0, 150),
          String(ext.address || 'External Map Listing').slice(0, 255),
          ext.latitude,
          ext.longitude,
          String(ext.contact_number || 'Unverified').slice(0, 20),
          String(ext.emergency_helpline || '108').slice(0, 20),
          ext.data_source === 'google_places' ? 'google_places' : 'openstreetmap',
          ext.external_place_id
        ]
      );
      const created =
        inserted.length > 0
          ? inserted
          : await query('SELECT * FROM hospitals WHERE external_place_id = $1 LIMIT 1', [ext.external_place_id]);
      if (created.length > 0) {
        persisted.push({
          ...created[0],
          latitude: parseFloat(created[0].latitude),
          longitude: parseFloat(created[0].longitude)
        });
      }
    } catch (_) {
      // Ignore duplicate race under concurrent requests
    }
  }
  return persisted;
}

function deduplicateHospitals(list) {
  const seenIds = new Set();
  const seenExt = new Set();
  const kept = [];

  for (const h of list) {
    if (h.id && seenIds.has(Number(h.id))) continue;
    if (h.external_place_id && seenExt.has(h.external_place_id)) continue;

    const norm = normalizeName(h.name);
    const duplicateByLocation = kept.some((existing) => {
      if (norm && normalizeName(existing.name) === norm) {
        return calculateDistanceKm(existing.latitude, existing.longitude, h.latitude, h.longitude) < 0.2;
      }
      return false;
    });
    if (duplicateByLocation) continue;

    if (h.id) seenIds.add(Number(h.id));
    if (h.external_place_id) seenExt.add(h.external_place_id);
    kept.push(h);
  }
  return kept;
}

async function discoverHospitalsProgressive({
  latitude,
  longitude,
  startTierIndex = 0,
  targetRadiusKm = null,
  expandUntilFirstResult = true,
  includeExternal = true,
  requiredFacilities = {}
}) {
  const lat = parseFloat(latitude);
  const lng = parseFloat(longitude);
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    (Math.abs(lat) < 0.0001 && Math.abs(lng) < 0.0001) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    const err = new Error('Invalid or missing patient pickup GPS coordinates.');
    err.status = 400;
    throw err;
  }

  const safeStartIdx = Math.max(0, Math.min(PROGRESSIVE_RADII_KM.length - 1, parseInt(startTierIndex || '0', 10)));

  let targetIdx = safeStartIdx;
  if (targetRadiusKm != null) {
    const foundIdx = PROGRESSIVE_RADII_KM.findIndex((r) => r >= parseFloat(targetRadiusKm));
    targetIdx = foundIdx >= 0 ? foundIdx : PROGRESSIVE_RADII_KM.length - 1;
  }

  let collected = [];
  const expandedPath = [];
  let lastTierIdx = safeStartIdx;
  let externalMeta = { provider: 'not_queried', missingCredentials: getProviderCapabilities().missingCredentials };
  let externalUnavailableForThisCall = false;

  for (let i = safeStartIdx; i < PROGRESSIVE_RADII_KM.length; i++) {
    const radiusKm = PROGRESSIVE_RADII_KM[i];
    expandedPath.push(radiusKm);
    lastTierIdx = i;

    const localHits = await queryLocalHospitalsWithinRadius(lat, lng, radiusKm);
    collected.push(...localHits);

    // Query external provider only once if it errors/times out so remaining local tiers finish in milliseconds
    if (includeExternal && !externalUnavailableForThisCall && localHits.length < 3) {
      const extRes = await discoverExternalHospitals(lat, lng, radiusKm);
      externalMeta = {
        provider: extRes.provider,
        unavailable: Boolean(extRes.unavailable),
        error: extRes.error || null,
        missingCredentials: extRes.missingCredentials
      };
      if (extRes.unavailable || extRes.provider === 'external_unavailable' || extRes.provider === 'local_only_fallback') {
        externalUnavailableForThisCall = true;
      }
      if (extRes.hospitals.length > 0) {
        const savedExt = await upsertUnverifiedExternalHospitals(extRes.hospitals);
        savedExt.forEach((h) => {
          const dist = calculateDistanceKm(lat, lng, h.latitude, h.longitude);
          if (dist <= radiusKm) {
            collected.push({
              ...h,
              straight_line_km: parseFloat(dist.toFixed(2))
            });
          }
        });
      }
    }

    collected = deduplicateHospitals(collected);

    // Return as soon as we have multiple choices (>=2), or >=1 once radius reaches 5km
    if (
      expandUntilFirstResult &&
      i >= targetIdx &&
      (collected.length >= 2 || (collected.length >= 1 && radiusKm >= 5))
    ) {
      break;
    }
    if (!expandUntilFirstResult && i >= targetIdx) {
      break;
    }
  }

  // Enrich closest candidates with real road distances & ETAs (never fabricated)
  collected.sort((a, b) => (a.straight_line_km ?? 9999) - (b.straight_line_km ?? 9999));
  const matrix = await computeRoadMatrix(lat, lng, collected);

  const enriched = collected.map((h, idx) => {
    const road = matrix.get(idx);
    const verified = h.is_verified === 1 || h.is_verified === true;
    const facilitiesVerified = h.facilities_verified === 1 || h.facilities_verified === true;

    const straightKm = h.straight_line_km ?? parseFloat(calculateDistanceKm(lat, lng, h.latitude, h.longitude).toFixed(2));
    const roadDistKm = road ? road.distanceKm : null;
    const distanceKm = roadDistKm != null ? roadDistKm : straightKm;

    return {
      id: h.id,
      name: h.name,
      address: h.address,
      latitude: h.latitude,
      longitude: h.longitude,
      contact_number: h.contact_number,
      emergency_helpline: h.emergency_helpline,
      is_verified: verified,
      facilities_verified: facilitiesVerified,
      data_source: h.data_source || (verified ? 'verified_registry' : 'openstreetmap'),
      trauma_level: facilitiesVerified ? h.trauma_level : null,
      has_icu: facilitiesVerified ? !!h.has_icu : null,
      has_cardiac: facilitiesVerified ? !!h.has_cardiac : null,
      has_burn_unit: facilitiesVerified ? !!h.has_burn_unit : null,
      has_pediatric: facilitiesVerified ? !!h.has_pediatric : null,
      facility_notice: facilitiesVerified
        ? null
        : 'Unverified directory entry — trauma level and bed/ICU availability are not confirmed.',
      distance_km: distanceKm,
      road_distance_km: roadDistKm,
      straight_line_km: straightKm,
      distance_source: road ? road.provider : 'straight_line_haversine',
      is_road_distance: !!road,
      is_traffic_aware: !!(road && road.isTrafficAware),
      eta_minutes: road ? road.etaMinutes : null,
      eta_seconds: road ? road.durationSeconds : null,
      // Keep suitability match flag without fabricating readiness scores on unverified data
      matches_requested_care: facilitiesVerified
        ? (!requiredFacilities.cardiac || !!h.has_cardiac) &&
          (!requiredFacilities.burn || !!h.has_burn_unit) &&
          (!requiredFacilities.pediatric || !!h.has_pediatric)
        : false
    };
  });

  // Sort strictly by genuine road distance where available (verified ties broken cleanly)
  enriched.sort((a, b) => {
    if (a.is_road_distance && !b.is_road_distance) return -1;
    if (!a.is_road_distance && b.is_road_distance) return 1;
    if (a.distance_km !== b.distance_km) return a.distance_km - b.distance_km;
    return (b.is_verified ? 1 : 0) - (a.is_verified ? 1 : 0);
  });

  const searchedRadiusKm = PROGRESSIVE_RADII_KM[lastTierIdx];
  const hasMoreRadii = lastTierIdx < PROGRESSIVE_RADII_KM.length - 1;

  return {
    hospitals: enriched,
    origin: { latitude: lat, longitude: lng },
    searchedRadiusKm,
    tierIndex: lastTierIdx,
    nextTierIndex: hasMoreRadii ? lastTierIdx + 1 : null,
    nextRadiusKm: hasMoreRadii ? PROGRESSIVE_RADII_KM[lastTierIdx + 1] : null,
    hasMoreRadii,
    radiiSequenceKm: PROGRESSIVE_RADII_KM,
    expandedPathKm: expandedPath,
    externalProvider: externalMeta.provider,
    missingCredentials: externalMeta.missingCredentials
  };
}

/**
 * Backward-compatible helper used by GET /api/hospitals?latitude=...&longitude=...
 */
async function getRecommendedHospitals(latitude, longitude, requiredFacilities = {}) {
  const result = await discoverHospitalsProgressive({
    latitude,
    longitude,
    startTierIndex: 0,
    expandUntilFirstResult: true,
    includeExternal: false,
    requiredFacilities
  });
  return result.hospitals;
}

module.exports = {
  PROGRESSIVE_RADII_KM,
  discoverHospitalsProgressive,
  getRecommendedHospitals
};
