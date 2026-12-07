/**
 * PATTRACK — INTERCHANGEABLE MAPPING, ROUTING & EXTERNAL PLACES ADAPTER
 * ─────────────────────────────────────────────────────────────────────
 * Supports:
 * 1. Google Maps Platform (Directions API, Distance Matrix API, Places Nearby API)
 *    when `GOOGLE_MAPS_API_KEY` is configured on the backend.
 * 2. OpenStreetMap ecosystem (OSRM road routing + Overpass hospital lookup)
 *    when enabled (`ENABLE_OSM_FALLBACK !== 'false'`).
 *
 * Strict integrity rules:
 * - Never fabricate road geometry, ETA, traffic, or API success.
 * - Never expose private API keys to the mobile bundle.
 * - Surface exact missing credentials cleanly when a configured provider is unavailable.
 */

const { calculateDistanceKm } = require('./locationService');

const EXTERNAL_HTTP_TIMEOUT_MS = parseInt(process.env.MAPPING_HTTP_TIMEOUT_MS || '3500', 10);

function getProviderCapabilities() {
  const googleKey = (process.env.GOOGLE_MAPS_API_KEY || '').trim();
  const routingMode = (process.env.ROUTING_PROVIDER || 'auto').toLowerCase();
  const hospitalMode = (process.env.HOSPITAL_PROVIDER || 'auto').toLowerCase();
  const enableOsmFallback = (process.env.ENABLE_OSM_FALLBACK || 'true').toLowerCase() !== 'false';
  const osrmBaseUrl = (process.env.OSRM_BASE_URL || 'https://router.project-osrm.org').replace(/\/+$/, '');
  const overpassUrl = process.env.OVERPASS_API_URL || 'https://overpass-api.de/api/interpreter';

  const missingCredentials = [];
  if (!googleKey) {
    missingCredentials.push({
      envVar: 'GOOGLE_MAPS_API_KEY',
      purpose: 'Traffic-aware Google Directions/Routes, Distance Matrix & Google Places Hospital Discovery'
    });
  }

  return {
    googleConfigured: !!googleKey,
    googleKey,
    routingMode,
    hospitalMode,
    enableOsmFallback,
    osrmBaseUrl,
    overpassUrl,
    missingCredentials
  };
}

/** Decode Google Maps encoded polyline into [[lat, lng], ...] pairs */
function decodePolyline(encoded) {
  if (!encoded || typeof encoded !== 'string') return [];
  const points = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let b;
    let shift = 0;
    let result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    const dlat = (result & 1) ? ~(result >> 1) : result >> 1;
    lat += dlat;

    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    const dlng = (result & 1) ? ~(result >> 1) : result >> 1;
    lng += dlng;

    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}

async function fetchJsonWithTimeout(url, options = {}, timeoutMs = EXTERNAL_HTTP_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Compute pickup -> destination road route using configured provider.
 * Returns honest fallback status if no external routing API succeeds.
 */
async function computeRoute(originLat, originLng, destLat, destLng) {
  const caps = getProviderCapabilities();
  const oLat = parseFloat(originLat);
  const oLng = parseFloat(originLng);
  const dLat = parseFloat(destLat);
  const dLng = parseFloat(destLng);

  const straightLineKm = parseFloat(calculateDistanceKm(oLat, oLng, dLat, dLng).toFixed(2));
  const errors = [];

  // 1. Google Directions API (traffic-aware via departure_time=now)
  if (caps.googleConfigured && (caps.routingMode === 'auto' || caps.routingMode === 'google')) {
    try {
      const url =
        `https://maps.googleapis.com/maps/api/directions/json` +
        `?origin=${oLat},${oLng}&destination=${dLat},${dLng}` +
        `&mode=driving&departure_time=now&key=${encodeURIComponent(caps.googleKey)}`;
      const data = await fetchJsonWithTimeout(url);
      if (data && data.status === 'OK' && Array.isArray(data.routes) && data.routes.length > 0) {
        const route = data.routes[0];
        const leg = route.legs?.[0];
        const distanceKm = leg?.distance?.value ? parseFloat((leg.distance.value / 1000).toFixed(2)) : straightLineKm;
        const durationSec = leg?.duration_in_traffic?.value || leg?.duration?.value || null;
        const coords = decodePolyline(route.overview_polyline?.points);
        return {
          success: true,
          isRoadRoute: true,
          isTrafficAware: !!leg?.duration_in_traffic?.value,
          routeProvider: 'google_directions',
          routeSummary: route.summary || `${leg?.start_address || 'Pickup'} -> ${leg?.end_address || 'Hospital'}`,
          distanceKm,
          durationSeconds: durationSec,
          etaMinutes: durationSec ? Math.max(1, Math.round(durationSec / 60)) : null,
          coordinates: coords,
          encodedPolyline: route.overview_polyline?.points || null,
          straightLineKm,
          missingCredentials: caps.missingCredentials
        };
      }
      errors.push(`google_directions:${data?.status || 'NO_ROUTE'}`);
    } catch (err) {
      errors.push(`google_directions:${err.message}`);
    }
  } else if (caps.routingMode === 'google' && !caps.googleConfigured) {
    errors.push('google_directions:MISSING_GOOGLE_MAPS_API_KEY');
  }

  // 2. OSRM OpenStreetMap Road Routing
  if (caps.enableOsmFallback && (caps.routingMode === 'auto' || caps.routingMode === 'osrm')) {
    try {
      const url = `${caps.osrmBaseUrl}/route/v1/driving/${oLng},${oLat};${dLng},${dLat}?overview=full&geometries=geojson`;
      const data = await fetchJsonWithTimeout(url);
      if (data && data.code === 'Ok' && Array.isArray(data.routes) && data.routes.length > 0) {
        const route = data.routes[0];
        const distanceKm = typeof route.distance === 'number' ? parseFloat((route.distance / 1000).toFixed(2)) : straightLineKm;
        const durationSec = typeof route.duration === 'number' ? Math.round(route.duration) : null;
        const coords = Array.isArray(route.geometry?.coordinates)
          ? route.geometry.coordinates.map(([lng, lat]) => [lat, lng])
          : [];
        return {
          success: true,
          isRoadRoute: true,
          isTrafficAware: false,
          routeProvider: 'osrm',
          routeSummary: 'Road corridor via OpenStreetMap OSRM',
          distanceKm,
          durationSeconds: durationSec,
          etaMinutes: durationSec ? Math.max(1, Math.round(durationSec / 60)) : null,
          coordinates: coords,
          encodedPolyline: null,
          straightLineKm,
          missingCredentials: caps.missingCredentials
        };
      }
      errors.push(`osrm:${data?.code || 'NO_ROUTE'}`);
    } catch (err) {
      errors.push(`osrm:${err.message}`);
    }
  }

  // 3. Honest unavailable response (no fabricated road geometry)
  return {
    success: false,
    isRoadRoute: false,
    isTrafficAware: false,
    routeProvider: 'road_routing_unavailable',
    routeSummary: 'Road routing service unavailable or offline (geodesic coordinates only)',
    distanceKm: straightLineKm,
    durationSeconds: null,
    etaMinutes: null,
    coordinates: [
      [oLat, oLng],
      [dLat, dLng]
    ],
    encodedPolyline: null,
    straightLineKm,
    providerErrors: errors,
    missingCredentials: caps.missingCredentials
  };
}

/**
 * Compute road distances & ETAs for a batch of destination coordinates using Google Distance Matrix or OSRM Table.
 * Returns Map<index, { distanceKm, durationSeconds, etaMinutes, isRoadDistance, isTrafficAware, provider }>
 */
async function computeRoadMatrix(originLat, originLng, targets) {
  const resultMap = new Map();
  if (!targets || targets.length === 0) return resultMap;

  const caps = getProviderCapabilities();
  const capped = targets.slice(0, 25);

  if (caps.googleConfigured && (caps.routingMode === 'auto' || caps.routingMode === 'google')) {
    try {
      const destStr = capped.map((t) => `${t.latitude},${t.longitude}`).join('|');
      const url =
        `https://maps.googleapis.com/maps/api/distancematrix/json` +
        `?origins=${originLat},${originLng}&destinations=${encodeURIComponent(destStr)}` +
        `&mode=driving&departure_time=now&key=${encodeURIComponent(caps.googleKey)}`;
      const data = await fetchJsonWithTimeout(url);
      const elements = data?.rows?.[0]?.elements;
      if (data?.status === 'OK' && Array.isArray(elements)) {
        elements.forEach((el, idx) => {
          if (el.status === 'OK') {
            const dKm = el.distance?.value ? parseFloat((el.distance.value / 1000).toFixed(2)) : null;
            const durSec = el.duration_in_traffic?.value || el.duration?.value || null;
            if (dKm !== null) {
              resultMap.set(idx, {
                distanceKm: dKm,
                durationSeconds: durSec,
                etaMinutes: durSec ? Math.max(1, Math.round(durSec / 60)) : null,
                isRoadDistance: true,
                isTrafficAware: !!el.duration_in_traffic?.value,
                provider: 'google_distance_matrix'
              });
            }
          }
        });
        if (resultMap.size > 0) return resultMap;
      }
    } catch (_) {}
  }

  if (caps.enableOsmFallback && (caps.routingMode === 'auto' || caps.routingMode === 'osrm')) {
    try {
      const coordsStr = [`${originLng},${originLat}`, ...capped.map((t) => `${t.longitude},${t.latitude}`)].join(';');
      const destIndices = capped.map((_, idx) => idx + 1).join(';');
      const url = `${caps.osrmBaseUrl}/table/v1/driving/${coordsStr}?sources=0&destinations=${destIndices}&annotations=distance,duration`;
      const data = await fetchJsonWithTimeout(url);
      if (data?.code === 'Ok' && Array.isArray(data.distances?.[0])) {
        data.distances[0].forEach((distMeters, idx) => {
          const durSec = data.durations?.[0]?.[idx];
          if (typeof distMeters === 'number') {
            resultMap.set(idx, {
              distanceKm: parseFloat((distMeters / 1000).toFixed(2)),
              durationSeconds: typeof durSec === 'number' ? Math.round(durSec) : null,
              etaMinutes: typeof durSec === 'number' ? Math.max(1, Math.round(durSec / 60)) : null,
              isRoadDistance: true,
              isTrafficAware: false,
              provider: 'osrm_table'
            });
          }
        });
      }
    } catch (_) {}
  }

  return resultMap;
}

/**
 * Search external hospital directory for a specific radius (Google Places / OSM Overpass).
 * Always returns results tagged unverified so real facilities are never fabricated.
 */
async function discoverExternalHospitals(latitude, longitude, radiusKm) {
  const caps = getProviderCapabilities();
  if (caps.hospitalMode === 'local') {
    return { hospitals: [], provider: 'local_only', missingCredentials: caps.missingCredentials };
  }

  const radiusMeters = Math.min(50000, Math.round(radiusKm * 1000));
  const externalErrors = [];

  if (caps.googleConfigured && (caps.hospitalMode === 'auto' || caps.hospitalMode === 'google')) {
    try {
      const url =
        `https://maps.googleapis.com/maps/api/place/nearbysearch/json` +
        `?location=${latitude},${longitude}&radius=${radiusMeters}&type=hospital` +
        `&key=${encodeURIComponent(caps.googleKey)}`;
      const data = await fetchJsonWithTimeout(url);
      if (data && (data.status === 'OK' || data.status === 'ZERO_RESULTS')) {
        const mapped = (data.results || [])
          .filter((r) => r.geometry?.location?.lat != null && r.geometry?.location?.lng != null)
          .map((r) => ({
            external_place_id: `gplaces_${r.place_id}`,
            name: r.name,
            address: r.vicinity || r.formatted_address || 'Address via Google Places',
            latitude: r.geometry.location.lat,
            longitude: r.geometry.location.lng,
            contact_number: 'Verify before arrival',
            emergency_helpline: '108',
            data_source: 'google_places',
            is_verified: 0,
            facilities_verified: 0
          }));
        return { hospitals: mapped, provider: 'google_places', unavailable: false, missingCredentials: caps.missingCredentials };
      }
      externalErrors.push(`google_places:${data?.status || 'UNKNOWN'}`);
    } catch (err) {
      externalErrors.push(`google_places:${err.message}`);
    }
  }

  if (caps.enableOsmFallback && (caps.hospitalMode === 'auto' || caps.hospitalMode === 'osm')) {
    try {
      const overpassQuery = `[out:json][timeout:4];(node["amenity"="hospital"](around:${radiusMeters},${latitude},${longitude});way["amenity"="hospital"](around:${radiusMeters},${latitude},${longitude}););out center 25;`;
      const data = await fetchJsonWithTimeout(
        caps.overpassUrl,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: `data=${encodeURIComponent(overpassQuery)}`
        },
        EXTERNAL_HTTP_TIMEOUT_MS
      );
      if (data && Array.isArray(data.elements)) {
        const mapped = data.elements
          .map((el) => {
            const lat = el.lat ?? el.center?.lat;
            const lng = el.lon ?? el.center?.lon;
            const name = el.tags?.name || el.tags?.['name:en'];
            if (!lat || !lng || !name) return null;
            const addrParts = [el.tags?.['addr:street'], el.tags?.['addr:suburb'], el.tags?.['addr:city']].filter(Boolean);
            return {
              external_place_id: `osm_${el.type}_${el.id}`,
              name,
              address: addrParts.length > 0 ? addrParts.join(', ') : (el.tags?.['addr:full'] || 'OpenStreetMap Listed Hospital'),
              latitude: lat,
              longitude: lng,
              contact_number: el.tags?.phone || el.tags?.['contact:phone'] || 'Verify before arrival',
              emergency_helpline: el.tags?.['emergency:phone'] || '108',
              data_source: 'openstreetmap',
              is_verified: 0,
              facilities_verified: 0
            };
          })
          .filter(Boolean);
        return { hospitals: mapped, provider: 'openstreetmap', unavailable: false, missingCredentials: caps.missingCredentials };
      }
      externalErrors.push('overpass:INVALID_RESPONSE');
    } catch (err) {
      externalErrors.push(`overpass:${err.name === 'AbortError' ? 'TIMEOUT' : err.message}`);
    }
  }

  return {
    hospitals: [],
    provider: externalErrors.length > 0 ? 'external_unavailable' : 'local_only_fallback',
    unavailable: externalErrors.length > 0,
    error: externalErrors.join('; ') || null,
    missingCredentials: caps.missingCredentials
  };
}

module.exports = {
  getProviderCapabilities,
  computeRoute,
  computeRoadMatrix,
  discoverExternalHospitals
};
