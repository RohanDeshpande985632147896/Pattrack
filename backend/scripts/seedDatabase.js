/**
 * PATTRACK — ISOLATED DEMO / SYNTHETIC DATABASE SEED SCRIPT (POSTGRESQL)
 * ───────────────────────────────────────────────────────────────────────────
 * SAFETY POLICY:
 * - Refuses to seed synthetic patients/drivers into Supabase production hosts.
 * - Intended strictly for local development or isolated PostgreSQL databases
 *   (`pattrack_pg_test` or localhost) when `--confirm-demo-seed` is provided.
 * - For production reference hospitals, use `npm run hospitals:seed:badlapur`.
 */

const bcrypt = require('bcryptjs');
const { Client } = require('pg');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const { getDbConnectionOptions } = require('../config/db');
const { seedVerifiedRegionalHospitals } = require('./seedVerifiedBadlapurHospitals');

function assertNotProductionSupabase(connOptions) {
  const haystack = JSON.stringify(connOptions).toLowerCase();
  if (
    haystack.includes('supabase.co') ||
    haystack.includes('supabase.com') ||
    haystack.includes('dviujztsicnrvsjurxgg') ||
    haystack.includes('ryjhtvjzpcckggvkeqke')
  ) {
    throw new Error(
      'SAFETY ABORT: Demo synthetic user seeding is strictly forbidden on Supabase production databases. Seed only verified reference data there.'
    );
  }
}

async function seed() {
  const targetDb = process.env.TEST_DATABASE_URL
    ? undefined
    : process.env.DB_NAME || 'pattrack_pg_test';
  const connOptions = getDbConnectionOptions(targetDb, { forTest: Boolean(process.env.TEST_DATABASE_URL) });
  assertNotProductionSupabase(connOptions);

  if (!process.argv.includes('--confirm-demo-seed') && !process.env.TEST_DATABASE_URL) {
    throw new Error(
      'Pass --confirm-demo-seed or set TEST_DATABASE_URL (local/test PostgreSQL only) before running seedDatabase.js.'
    );
  }

  const client = new Client(connOptions);
  await client.connect();

  try {
    await client.query('SET search_path TO public, extensions');
    console.log('Seeding local/test PostgreSQL database for Pattrack...');
    const salt = await bcrypt.genSalt(10);
    const passwordHash = await bcrypt.hash('password123', salt);

    const hospitals = [
      {
        name: 'Apollo Emergency & Trauma Hospital',
        address: 'Sector 23, Central Avenue, City Center',
        latitude: 19.0760,
        longitude: 72.8777,
        contact_number: '+919876543210',
        emergency_helpline: '1066',
        trauma_level: 'Level 1',
        has_icu: true,
        has_cardiac: true,
        has_burn_unit: true,
        has_pediatric: true,
        external_place_id: 'demo_apollo_sector23'
      },
      {
        name: 'Fortis Multi-Speciality Care',
        address: 'Plot 45, Ring Road, North Zone',
        latitude: 19.0880,
        longitude: 72.8850,
        contact_number: '+919876543211',
        emergency_helpline: '1050',
        trauma_level: 'Level 1',
        has_icu: true,
        has_cardiac: true,
        has_burn_unit: false,
        has_pediatric: true,
        external_place_id: 'demo_fortis_ringroad'
      },
      {
        name: 'City General Government Hospital',
        address: 'Hospital Square, Civil Lines',
        latitude: 19.0650,
        longitude: 72.8650,
        contact_number: '+919876543212',
        emergency_helpline: '108',
        trauma_level: 'Level 2',
        has_icu: true,
        has_cardiac: false,
        has_burn_unit: true,
        has_pediatric: true,
        external_place_id: 'demo_city_general'
      },
      {
        name: 'Metro Cardiac & Emergency Center',
        address: '88 Eastern Expressway, South Zone',
        latitude: 19.0920,
        longitude: 72.8590,
        contact_number: '+919876543213',
        emergency_helpline: '102',
        trauma_level: 'Level 2',
        has_icu: true,
        has_cardiac: true,
        has_burn_unit: false,
        has_pediatric: false,
        external_place_id: 'demo_metro_cardiac'
      }
    ];

    for (const h of hospitals) {
      await client.query(
        `INSERT INTO hospitals
         (name, address, latitude, longitude, contact_number, emergency_helpline,
          trauma_level, has_icu, has_cardiac, has_burn_unit, has_pediatric, data_source, external_place_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7::trauma_level_enum, $8, $9, $10, $11, 'verified_registry', $12)
         ON CONFLICT (external_place_id) DO NOTHING`,
        [
          h.name,
          h.address,
          h.latitude,
          h.longitude,
          h.contact_number,
          h.emergency_helpline,
          h.trauma_level,
          h.has_icu,
          h.has_cardiac,
          h.has_burn_unit,
          h.has_pediatric,
          h.external_place_id
        ]
      );
    }

    const driverData = [
      {
        email: 'driver1@pattrack.com',
        phone: '9876500001',
        fullName: 'Vikram Singh',
        license: 'DL-0420180012345',
        serviceArea: 'Central Mumbai & Suburbs',
        ambReg: 'MH-01-AB-1008',
        ambType: 'Advanced Life Support (ALS)',
        lat: 19.0725,
        lng: 72.8710
      },
      {
        email: 'driver2@pattrack.com',
        phone: '9876500002',
        fullName: 'Rajesh Kumar',
        license: 'DL-0420190054321',
        serviceArea: 'North Zone & Highway',
        ambReg: 'MH-02-CD-2009',
        ambType: 'Basic Life Support (BLS)',
        lat: 19.0810,
        lng: 72.8820
      },
      {
        email: 'driver3@pattrack.com',
        phone: '9876500003',
        fullName: 'Amit Shinde',
        license: 'DL-0420200099887',
        serviceArea: 'West Zone',
        ambReg: 'MH-03-EF-3010',
        ambType: 'Neonatal Intensive Care',
        lat: 19.0690,
        lng: 72.8620
      }
    ];

    for (const d of driverData) {
      const uCheck = await client.query('SELECT id FROM users WHERE email = $1', [d.email]);
      let userId;
      if (uCheck.rows.length === 0) {
        const uRes = await client.query(
          `INSERT INTO users (email, phone, password_hash, role) VALUES ($1, $2, $3, 'driver') RETURNING id`,
          [d.email, d.phone, passwordHash]
        );
        userId = uRes.rows[0].id;
      } else {
        userId = uCheck.rows[0].id;
      }

      const dCheck = await client.query('SELECT id FROM drivers WHERE user_id = $1', [userId]);
      if (dCheck.rows.length === 0) {
        const dRes = await client.query(
          `INSERT INTO drivers
           (user_id, full_name, phone_number, email, driving_license_no, service_area,
            verification_status, is_online, current_latitude, current_longitude, last_location_update)
           VALUES ($1, $2, $3, $4, $5, $6, 'verified', TRUE, $7, $8, NOW())
           RETURNING id`,
          [userId, d.fullName, d.phone, d.email, d.license, d.serviceArea, d.lat, d.lng]
        );
        const driverId = dRes.rows[0].id;

        await client.query(
          `INSERT INTO ambulances
           (driver_id, registration_number, ambulance_type, identification_details, equipment_details)
           VALUES ($1, $2, $3::ambulance_type_enum, $4, $5)`,
          [driverId, d.ambReg, d.ambType, `Ambulance Unit #${driverId}`, 'Defibrillator, Oxygen Cylinder, Monitor, Suction Machine, Stretcher']
        );

        await client.query(
          `INSERT INTO driver_locations (driver_id, latitude, longitude, heading, speed, accuracy)
           VALUES ($1, $2, $3, 0.0, 0.0, 10.0)
           ON CONFLICT (driver_id) DO UPDATE SET latitude = EXCLUDED.latitude, longitude = EXCLUDED.longitude`,
          [driverId, d.lat, d.lng]
        );
      }
    }

    const patientEmail = 'patient@pattrack.com';
    const patientPhone = '9876500000';
    const pCheck = await client.query('SELECT id FROM users WHERE email = $1', [patientEmail]);
    let patientUserId;
    if (pCheck.rows.length === 0) {
      const uRes = await client.query(
        `INSERT INTO users (email, phone, password_hash, role) VALUES ($1, $2, $3, 'patient') RETURNING id`,
        [patientEmail, patientPhone, passwordHash]
      );
      patientUserId = uRes.rows[0].id;
    } else {
      patientUserId = pCheck.rows[0].id;
    }

    const ptCheck = await client.query('SELECT id FROM patients WHERE user_id = $1', [patientUserId]);
    if (ptCheck.rows.length === 0) {
      const ptRes = await client.query(
        `INSERT INTO patients (user_id, full_name, dob, age, gender, blood_group)
         VALUES ($1, 'Rohan Sharma', '1995-06-15', 31, 'Male', 'O+') RETURNING id`,
        [patientUserId]
      );
      const patientId = ptRes.rows[0].id;

      await client.query(
        `INSERT INTO medical_records
         (patient_id, blood_group, allergies, existing_conditions, current_medications, previous_surgeries, important_history, special_instructions)
         VALUES ($1, 'O+', 'Penicillin, Dust', 'Mild Asthma, Hypertension', 'Amlodipine 5mg, Inhaler as needed', 'Appendectomy (2018)', 'Family history of cardiac disease', 'Carry bronchodilator if asthmatic episode')`,
        [patientId]
      );

      await client.query(
        `INSERT INTO emergency_contacts
         (patient_id, full_name, relationship, phone_number, alt_phone_number, email, is_primary)
         VALUES
         ($1, 'Pooja Sharma', 'Spouse', '9876511111', '9876511112', 'pooja@gmail.com', TRUE),
         ($2, 'Dr. Ramesh Sharma', 'Father', '9876522222', NULL, 'ramesh@gmail.com', FALSE)`,
        [patientId, patientId]
      );

      await client.query(
        `INSERT INTO patient_addresses
         (patient_id, house_flat, street, area, city, state, pincode, landmark, latitude, longitude, is_permanent)
         VALUES ($1, 'A-402, Sunshine Heights', 'MG Road', 'Bandra West', 'Mumbai', 'Maharashtra', '400050', 'Near Bandra Lake', 19.0596, 72.8295, TRUE)`,
        [patientId]
      );
    }

    await client.query(
      `INSERT INTO user_roles (user_id, role, is_active)
       SELECT id, role, is_active FROM users
       ON CONFLICT (user_id, role) DO NOTHING`
    );

    await seedVerifiedRegionalHospitals(client);
    console.log('✅ PostgreSQL demo database seeded successfully.');
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  seed().catch((err) => {
    console.error('❌ Seeding error:', err.message);
    process.exit(1);
  });
}

module.exports = { seed };
