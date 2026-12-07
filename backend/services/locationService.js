const { query } = require('../config/db');

/**
 * Calculate Haversine distance in kilometers between two GPS coordinates
 */
function calculateDistanceKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * Find verified and online drivers within radiusKm of (latitude, longitude) using PostGIS.
 */
async function findNearbyOnlineDrivers(latitude, longitude, radiusKm = 5.0) {
  const latNum = parseFloat(latitude);
  const lonNum = parseFloat(longitude);
  const radiusMeters = Math.max(100, parseFloat(radiusKm) * 1000.0);

  const sql = `
    SELECT
      d.id AS driver_id,
      d.user_id,
      d.full_name,
      d.phone_number,
      d.driving_license_no,
      d.service_area,
      d.is_online,
      d.verification_status,
      COALESCE(dl.latitude, d.current_latitude) AS current_latitude,
      COALESCE(dl.longitude, d.current_longitude) AS current_longitude,
      COALESCE(dl.heading, 0) AS heading,
      COALESCE(dl.speed, 0) AS speed,
      a.registration_number,
      a.ambulance_type,
      a.equipment_details,
      ROUND(
        (
          ST_Distance(
            COALESCE(
              dl.location,
              d.location,
              ST_SetSRID(
                ST_MakePoint(
                  COALESCE(dl.longitude, d.current_longitude)::double precision,
                  COALESCE(dl.latitude, d.current_latitude)::double precision
                ),
                4326
              )::geography
            ),
            ST_SetSRID(ST_MakePoint($1::double precision, $2::double precision), 4326)::geography
          ) / 1000.0
        )::numeric,
        2
      ) AS distance_km
    FROM drivers d
    LEFT JOIN driver_locations dl ON d.id = dl.driver_id
    LEFT JOIN ambulances a ON d.id = a.driver_id
    WHERE d.is_online = TRUE
      AND d.verification_status = 'verified'
      AND COALESCE(dl.latitude, d.current_latitude) IS NOT NULL
      AND COALESCE(dl.longitude, d.current_longitude) IS NOT NULL
      AND ST_DWithin(
        COALESCE(
          dl.location,
          d.location,
          ST_SetSRID(
            ST_MakePoint(
              COALESCE(dl.longitude, d.current_longitude)::double precision,
              COALESCE(dl.latitude, d.current_latitude)::double precision
            ),
            4326
          )::geography
        ),
        ST_SetSRID(ST_MakePoint($1::double precision, $2::double precision), 4326)::geography,
        $3::double precision
      )
    ORDER BY distance_km ASC, d.id ASC
  `;

  const rows = await query(sql, [lonNum, latNum, radiusMeters]);
  return rows.map((driver) => ({
    ...driver,
    distance_km: parseFloat(driver.distance_km)
  }));
}

module.exports = {
  calculateDistanceKm,
  findNearbyOnlineDrivers
};
