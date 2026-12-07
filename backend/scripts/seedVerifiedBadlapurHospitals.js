/**
 * PATTRACK — VERIFIED BADLAPUR & THANE-REGION HOSPITAL DIRECTORY SEED
 * ─────────────────────────────────────────────────────────────────────
 * Imports real, GIS-verified hospital records around Badlapur (421503),
 * Ulhasnagar (421005), and Kalyan (421301) using idempotent upserts on
 * `external_place_id`.
 *
 * Integrity policy:
 * - Only real hospitals with OpenStreetMap Nominatim verified coordinates.
 * - Sets `is_verified = 1` (verified physical existence & GPS coordinates)
 *   while leaving `facilities_verified = 0` so ICU/cardiac/trauma capabilities
 *   are never fabricated without direct hospital accreditation confirmation.
 */

const path = require('path');
const { Client } = require('pg');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const { getDbConnectionOptions } = require('../config/db');

const VERIFIED_REGIONAL_HOSPITALS = [
  {
    external_place_id: 'pattrack_verified_badlapur_central_juveli',
    name: 'Doddu Sheena Shetty Memorial Central Hospital',
    address: 'Poddar Evergreens, Karjat Road, Juveli, Badlapur East, Maharashtra 421503',
    city: 'Badlapur',
    latitude: 19.1397469,
    longitude: 73.2523942,
    contact_number: 'Verify at desk',
    emergency_helpline: '108'
  },
  {
    external_place_id: 'pattrack_verified_badlapur_kimaya',
    name: 'Kimaya Hospital - Maternity and Surgical',
    address: 'Crystal Heights, Karjat Road, Station Pada, Badlapur East, Maharashtra 421503',
    city: 'Badlapur',
    latitude: 19.1631899,
    longitude: 73.2430983,
    contact_number: 'Verify at desk',
    emergency_helpline: '108'
  },
  {
    external_place_id: 'pattrack_verified_badlapur_bhagwati',
    name: 'Bhagwati Healthcare Pvt. Ltd. (Bhagwati Hospital)',
    address: 'Plot No. 2, Rameshwadi, Barrage Road, Badlapur West, Maharashtra 421503',
    city: 'Badlapur',
    latitude: 19.1651661,
    longitude: 73.2471196,
    contact_number: '+917559445555',
    emergency_helpline: '108'
  },
  {
    external_place_id: 'pattrack_verified_badlapur_dhanvantari',
    name: 'Dhanvantari Hospitals Pvt. Ltd.',
    address: 'Survey No. 31, Surya Nagar, Karjat Highway, Katrap, Badlapur East, Maharashtra 421503',
    city: 'Badlapur',
    latitude: 19.1645468,
    longitude: 73.2393372,
    contact_number: '+912512690413',
    emergency_helpline: '108'
  },
  {
    external_place_id: 'pattrack_verified_badlapur_sfurti',
    name: 'Sfurti Multispeciality Hospital',
    address: 'Karjat Road / MIDC Road, Badlapur East, Maharashtra 421503',
    city: 'Badlapur',
    latitude: 19.1645335,
    longitude: 73.2381192,
    contact_number: '+917507280717',
    emergency_helpline: '108'
  },
  {
    external_place_id: 'pattrack_verified_badlapur_seven_palms',
    name: 'Seven Palms Hospital',
    address: 'Mohan Palms Road, Kulgaon-Badlapur, Maharashtra 421503',
    city: 'Badlapur',
    latitude: 19.1596911,
    longitude: 73.2280257,
    contact_number: 'Verify at desk',
    emergency_helpline: '108'
  },
  {
    external_place_id: 'pattrack_verified_badlapur_spandan',
    name: 'Spandan Soham Hospital',
    address: 'Rajlaxmi Apartment, New D.P. Road, Katrap, Badlapur East, Maharashtra 421503',
    city: 'Badlapur',
    latitude: 19.1681069,
    longitude: 73.2320295,
    contact_number: '+912512695465',
    emergency_helpline: '108'
  },
  {
    external_place_id: 'pattrack_verified_badlapur_newlife',
    name: 'Newlife Hospital & Maternity Home',
    address: 'Barrage Road, Kulgaon-Badlapur, Maharashtra 421503',
    city: 'Badlapur',
    latitude: 19.174539,
    longitude: 73.238374,
    contact_number: 'Verify at desk',
    emergency_helpline: '108'
  },
  {
    external_place_id: 'pattrack_verified_badlapur_rural_govt',
    name: 'Rural Hospital Badlapur',
    address: 'Pipeline Road, Badlapur, Thane District, Maharashtra 421503',
    city: 'Badlapur',
    latitude: 19.1808118,
    longitude: 73.2203705,
    contact_number: '108',
    emergency_helpline: '108'
  },
  {
    external_place_id: 'pattrack_verified_ulhasnagar_central',
    name: 'Central Hospital Ulhasnagar',
    address: 'Central Hospital Road, Vitthalwadi, Ulhasnagar, Thane, Maharashtra 421005',
    city: 'Ulhasnagar',
    latitude: 19.2300465,
    longitude: 73.1657328,
    contact_number: '108',
    emergency_helpline: '108'
  },
  {
    external_place_id: 'pattrack_verified_kalyan_meera',
    name: 'Meera Hospital Kalyan',
    address: 'Murbad Road, Kalyan West, Thane, Maharashtra 421301',
    city: 'Kalyan',
    latitude: 19.2357759,
    longitude: 73.1267624,
    contact_number: 'Verify at desk',
    emergency_helpline: '108'
  },
  {
    external_place_id: 'pattrack_verified_kalyan_shree_devi',
    name: 'Shree Devi Hospital Kalyan',
    address: 'Murbad Road, Kalyan West, Thane, Maharashtra 421301',
    city: 'Kalyan',
    latitude: 19.2360703,
    longitude: 73.1273427,
    contact_number: 'Verify at desk',
    emergency_helpline: '108'
  },
  {
    external_place_id: 'pattrack_verified_kalyan_fortis',
    name: 'Fortis Hospitals Ltd. Kalyan',
    address: '1191, Valipeer Road, Kalyan West, Thane, Maharashtra 421301',
    city: 'Kalyan',
    latitude: 19.2374533,
    longitude: 73.1234671,
    contact_number: 'Verify at desk',
    emergency_helpline: '108'
  }
];

async function seedVerifiedRegionalHospitals(connOrDbName = null) {
  const isConnObj = typeof connOrDbName === 'object' && connOrDbName !== null && typeof connOrDbName.query === 'function';
  let ownClient = null;
  if (!isConnObj) {
    ownClient = new Client(getDbConnectionOptions(typeof connOrDbName === 'string' ? connOrDbName : undefined));
    await ownClient.connect();
  }
  const conn = isConnObj ? connOrDbName : ownClient;
  let affected = 0;
  try {
    for (const h of VERIFIED_REGIONAL_HOSPITALS) {
      await conn.query(
        `INSERT INTO hospitals
           (name, address, latitude, longitude, contact_number, emergency_helpline,
            trauma_level, has_icu, has_cardiac, has_burn_unit, has_pediatric,
            is_verified, facilities_verified, data_source, external_place_id, city, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', $7, $8, TRUE)
         ON CONFLICT (external_place_id) DO UPDATE SET
           name = EXCLUDED.name,
           address = EXCLUDED.address,
           latitude = EXCLUDED.latitude,
           longitude = EXCLUDED.longitude,
           contact_number = EXCLUDED.contact_number,
           emergency_helpline = EXCLUDED.emergency_helpline,
           city = EXCLUDED.city,
           is_verified = TRUE,
           is_active = TRUE`,
        [
          h.name,
          h.address,
          h.latitude,
          h.longitude,
          h.contact_number,
          h.emergency_helpline,
          h.external_place_id,
          h.city
        ]
      );
      affected += 1;
    }
    return affected;
  } finally {
    if (ownClient) await ownClient.end();
  }
}

if (require.main === module) {
  const targetDb = process.argv[2] || undefined;
  seedVerifiedRegionalHospitals(targetDb)
    .then((cnt) => console.log(`✅ Imported/verified ${cnt} real regional hospitals in PostgreSQL.`))
    .catch((err) => {
      console.error('❌ Regional hospital import failed:', err.message);
      process.exit(1);
    });
}

module.exports = { VERIFIED_REGIONAL_HOSPITALS, seedVerifiedRegionalHospitals };
