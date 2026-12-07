/**
 * PATTRACK — AUTHORITATIVE RTO JURISDICTION RESOLUTION SERVICE
 * ─────────────────────────────────────────────────────────────────────
 * Resolves patient emergency SOS coordinates & pickup address against
 * verified `rto_jurisdictions` + `rto_offices` records in PostgreSQL.
 *
 * Guarantees:
 * - Zero guessed/fabricated jurisdictions.
 * - Priority:
 *     1. Explicit 6-digit postal PIN code in pickup address (or fallback saved address when GPS fallback was used)
 *     2. Explicit verified locality/taluka name in pickup address
 *     3. Genuine GPS coordinate distance within mapped verified corridor radii
 * - If GPS/address is ambiguous at a boundary or outside verified coverage,
 *   explicitly returns `unassigned_needs_review` (`rtoOfficeId: null`) instead of misrouting.
 */

const { query } = require('../config/db');
const { calculateDistanceKm } = require('./locationService');

const MAX_PIN_LOCALITY_MISMATCH_KM = 30.0;
const AMBIGUOUS_DISTANCE_RATIO = 1.35;

function parsePinList(row) {
  const pins = new Set();
  if (row.primary_pincode) pins.add(String(row.primary_pincode).trim());
  if (row.pincodes) {
    String(row.pincodes)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((p) => pins.add(p));
  }
  return pins;
}

function extractIndianPincodes(text) {
  if (!text) return [];
  const matches = String(text).match(/\b[1-9][0-9]{5}\b/g);
  return matches ? Array.from(new Set(matches)) : [];
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function fetchActiveJurisdictions(execFn) {
  const res = await execFn(
    `SELECT rj.*, ro.rto_code, ro.office_name AS rto_office_name, ro.city AS rto_city, ro.district AS rto_district
     FROM rto_jurisdictions rj
     JOIN rto_offices ro ON rj.rto_office_id = ro.id
     WHERE rj.is_active = TRUE AND ro.is_active = TRUE AND ro.is_verified = TRUE
     ORDER BY rj.priority_order ASC, rj.id ASC`
  );
  return Array.isArray(res) && Array.isArray(res[0]) ? res[0] : res;
}

/**
 * Resolve patient SOS pickup point to a verified RTO office or `unassigned_needs_review`.
 */
async function resolveEmergencyJurisdiction({
  conn = null,
  latitude,
  longitude,
  pickupAddress = '',
  fallbackPincode = null
}) {
  const execFn = conn ? conn.query.bind(conn) : query;
  const rows = await fetchActiveJurisdictions(execFn);

  if (!rows || rows.length === 0) {
    return {
      resolved: false,
      rtoOfficeId: null,
      rtoCode: null,
      rtoOfficeName: null,
      jurisdictionStatus: 'unassigned_needs_review',
      method: 'no_jurisdiction_registry',
      matchedLocality: null,
      confidence: 'low',
      notes: 'No active verified RTO jurisdiction definitions loaded; flagged for manual review.'
    };
  }

  const hasCoords = latitude != null && longitude != null && !isNaN(parseFloat(latitude)) && !isNaN(parseFloat(longitude));
  const latNum = hasCoords ? parseFloat(latitude) : null;
  const lngNum = hasCoords ? parseFloat(longitude) : null;
  const cleanAddress = String(pickupAddress || '').trim();

  // 1. Postal PIN code match (from pickup address, plus saved fallback PIN only if explicitly passed)
  const candidatePins = [
    ...extractIndianPincodes(cleanAddress),
    ...(fallbackPincode && /^\d{6}$/.test(String(fallbackPincode).trim()) ? [String(fallbackPincode).trim()] : [])
  ];
  const uniquePins = Array.from(new Set(candidatePins));

  for (const pin of uniquePins) {
    const matched = rows.filter((r) => parsePinList(r).has(pin));
    if (matched.length > 0) {
      const distinctOffices = new Map();
      matched.forEach((m) => {
        if (!distinctOffices.has(m.rto_office_id)) distinctOffices.set(m.rto_office_id, m);
      });
      if (distinctOffices.size === 1) {
        const match = matched[0];
        const distKm = hasCoords
          ? calculateDistanceKm(latNum, lngNum, parseFloat(match.center_latitude), parseFloat(match.center_longitude))
          : 0;
        if (!hasCoords || distKm <= MAX_PIN_LOCALITY_MISMATCH_KM) {
          return {
            resolved: true,
            rtoOfficeId: match.rto_office_id,
            rtoCode: match.rto_code,
            rtoOfficeName: match.rto_office_name,
            jurisdictionStatus: 'resolved',
            method: 'postal_pin_match',
            matchedLocality: `${match.locality_name} (${pin})`,
            confidence: 'high',
            notes: `Matched PIN ${pin} to verified ${match.rto_code} (${match.rto_office_name}) — ${match.locality_name}`
          };
        }
      }
    }
  }

  // 2. Explicit verified locality / city name match in pickup address (skip generic placeholder text)
  const isGenericGpsLabel =
    !cleanAddress ||
    /^current real-time gps location/i.test(cleanAddress) ||
    cleanAddress.length < 3;

  if (!isGenericGpsLabel) {
    const sortedBySpecificity = [...rows].sort((a, b) => b.locality_name.length - a.locality_name.length);
    const nameMatches = sortedBySpecificity.filter((r) => {
      const rx = new RegExp(`\\b${escapeRegExp(r.locality_name)}\\b`, 'i');
      return rx.test(cleanAddress);
    });

    if (nameMatches.length > 0) {
      const distinctOffices = new Map();
      nameMatches.forEach((m) => {
        if (!distinctOffices.has(m.rto_office_id)) distinctOffices.set(m.rto_office_id, m);
      });
      if (distinctOffices.size === 1) {
        const match = nameMatches[0];
        const distKm = hasCoords
          ? calculateDistanceKm(latNum, lngNum, parseFloat(match.center_latitude), parseFloat(match.center_longitude))
          : 0;
        if (!hasCoords || distKm <= MAX_PIN_LOCALITY_MISMATCH_KM) {
          return {
            resolved: true,
            rtoOfficeId: match.rto_office_id,
            rtoCode: match.rto_code,
            rtoOfficeName: match.rto_office_name,
            jurisdictionStatus: 'resolved',
            method: 'locality_name_match',
            matchedLocality: match.locality_name,
            confidence: 'high',
            notes: `Matched locality "${match.locality_name}" to verified ${match.rto_code} (${match.rto_office_name})`
          };
        }
      }
    }
  }

  // 3. Genuine GPS coordinate resolution against verified jurisdiction zones
  if (hasCoords) {
    const covered = rows
      .map((r) => {
        const dKm = calculateDistanceKm(latNum, lngNum, parseFloat(r.center_latitude), parseFloat(r.center_longitude));
        return { ...r, distanceKm: dKm, radiusKm: parseFloat(r.coverage_radius_km || 6) };
      })
      .filter((r) => r.distanceKm <= r.radiusKm);

    if (covered.length > 0) {
      const byOffice = new Map();
      for (const z of covered) {
        const existing = byOffice.get(z.rto_office_id);
        if (!existing || z.distanceKm < existing.distanceKm) {
          byOffice.set(z.rto_office_id, z);
        }
      }

      const officeCandidates = Array.from(byOffice.values()).sort((a, b) => a.distanceKm - b.distanceKm);

      if (officeCandidates.length === 1) {
        const chosen = officeCandidates[0];
        return {
          resolved: true,
          rtoOfficeId: chosen.rto_office_id,
          rtoCode: chosen.rto_code,
          rtoOfficeName: chosen.rto_office_name,
          jurisdictionStatus: 'resolved',
          method: 'gps_jurisdiction_radius',
          matchedLocality: chosen.locality_name,
          confidence: 'high',
          notes: `GPS within ${chosen.distanceKm.toFixed(2)} km of verified ${chosen.locality_name} zone (${chosen.rto_code})`
        };
      }

      const best = officeCandidates[0];
      const second = officeCandidates[1];
      if (best.distanceKm <= 3.5 && second.distanceKm / Math.max(0.1, best.distanceKm) >= AMBIGUOUS_DISTANCE_RATIO) {
        return {
          resolved: true,
          rtoOfficeId: best.rto_office_id,
          rtoCode: best.rto_code,
          rtoOfficeName: best.rto_office_name,
          jurisdictionStatus: 'resolved',
          method: 'gps_jurisdiction_radius',
          matchedLocality: best.locality_name,
          confidence: 'medium',
          notes: `GPS closest to ${best.locality_name} (${best.distanceKm.toFixed(2)} km, ${best.rto_code}); adjacent to ${second.rto_code}`
        };
      }

      return {
        resolved: false,
        rtoOfficeId: null,
        rtoCode: null,
        rtoOfficeName: null,
        jurisdictionStatus: 'unassigned_needs_review',
        method: 'ambiguous_boundary_review',
        matchedLocality: `${best.locality_name} / ${second.locality_name}`,
        confidence: 'low',
        notes: `Ambiguous border between ${best.rto_code} (${best.locality_name}, ${best.distanceKm.toFixed(1)} km) and ${second.rto_code} (${second.locality_name}, ${second.distanceKm.toFixed(1)} km); requires manual assignment`
      };
    }
  }

  return {
    resolved: false,
    rtoOfficeId: null,
    rtoCode: null,
    rtoOfficeName: null,
    jurisdictionStatus: 'unassigned_needs_review',
    method: 'out_of_coverage_manual_review',
    matchedLocality: null,
    confidence: 'low',
    notes: 'SOS coordinates fall outside mapped active RTO jurisdiction zones; flagged as unassigned for review.'
  };
}

async function listJurisdictionsByOffice(rtoOfficeId = null) {
  const where = rtoOfficeId ? 'WHERE rj.is_active = TRUE AND rj.rto_office_id = $1' : 'WHERE rj.is_active = TRUE';
  const params = rtoOfficeId ? [Number(rtoOfficeId)] : [];
  return query(
    `SELECT rj.id, rj.rto_office_id, ro.rto_code, ro.office_name AS rto_office_name,
            rj.locality_name, rj.taluka_or_zone, rj.district, rj.primary_pincode, rj.pincodes,
            rj.center_latitude, rj.center_longitude, rj.coverage_radius_km, rj.source_reference
     FROM rto_jurisdictions rj
     JOIN rto_offices ro ON rj.rto_office_id = ro.id
     ${where}
     ORDER BY ro.rto_code ASC, rj.priority_order ASC, rj.locality_name ASC`,
    params
  );
}

module.exports = {
  resolveEmergencyJurisdiction,
  listJurisdictionsByOffice,
  extractIndianPincodes
};
