-- ============================================================================
-- PATTRACK — POSTGRESQL CLEAN REFERENCE SEEDS ONLY
-- ============================================================================
-- STRICT RULES:
--   - Seeds ONLY genuine reference data:
--       1. Verified Maharashtra MVD RTO Offices (9 offices)
--       2. Verified Maharashtra MVD + India Post RTO Jurisdictions (37 areas)
--       3. Verified Badlapur / Ulhasnagar / Kalyan Hospital Directory (13 real
--          Nominatim GIS-verified hospitals with facilities_verified = FALSE)
--   - Contains ZERO patient, driver, RTO officer, Platform Admin, medical,
--     or emergency user records.
-- ============================================================================

SET search_path TO public, extensions;

-- ----------------------------------------------------------------------------
-- 1. Verified Maharashtra MVD RTO Offices
-- ----------------------------------------------------------------------------
INSERT INTO rto_offices
  (rto_code, office_name, city, district, state, address, latitude, longitude, is_verified, is_active)
VALUES
  ('MH-01', 'Mumbai South (Tardeo) RTO', 'Mumbai', 'Mumbai City', 'Maharashtra', 'Regional Transport Office, Tardeo, Mumbai, Maharashtra', 18.9690, 72.8140, TRUE, TRUE),
  ('MH-02', 'Mumbai West (Andheri) RTO', 'Mumbai', 'Mumbai Suburban', 'Maharashtra', 'Regional Transport Office, Andheri West, Mumbai, Maharashtra', 19.1363, 72.8277, TRUE, TRUE),
  ('MH-03', 'Mumbai East (Wadala) RTO', 'Mumbai', 'Mumbai Suburban', 'Maharashtra', 'Regional Transport Office, Wadala Truck Terminal, Mumbai, Maharashtra', 19.0176, 72.8740, TRUE, TRUE),
  ('MH-04', 'Thane RTO', 'Thane', 'Thane', 'Maharashtra', 'Regional Transport Office, Kopri, Thane East, Maharashtra', 19.1905, 72.9781, TRUE, TRUE),
  ('MH-05', 'Kalyan RTO', 'Kalyan', 'Thane', 'Maharashtra', 'Regional Transport Office, Kalyan West, Thane District, Maharashtra', 19.2403, 73.1305, TRUE, TRUE),
  ('MH-43', 'Vashi (Navi Mumbai) RTO', 'Navi Mumbai', 'Thane', 'Maharashtra', 'Regional Transport Office, Sector 19B, APMC Market, Vashi, Navi Mumbai', 19.0748, 73.0054, TRUE, TRUE),
  ('MH-46', 'Panvel (Raigad) RTO', 'Panvel', 'Raigad', 'Maharashtra', 'Regional Transport Office, Panvel, Navi Mumbai, Maharashtra', 18.9894, 73.1175, TRUE, TRUE),
  ('MH-47', 'Mumbai North (Borivali) RTO', 'Mumbai', 'Mumbai Suburban', 'Maharashtra', 'Regional Transport Office, Dahisar/Borivali West, Mumbai, Maharashtra', 19.2437, 72.8558, TRUE, TRUE),
  ('MH-48', 'Vasai-Virar RTO', 'Virar', 'Palghar', 'Maharashtra', 'Regional Transport Office, Vasai-Virar, Palghar, Maharashtra', 19.4564, 72.7925, TRUE, TRUE)
ON CONFLICT (rto_code) DO UPDATE SET
  office_name = EXCLUDED.office_name,
  city = EXCLUDED.city,
  district = EXCLUDED.district,
  state = EXCLUDED.state,
  address = EXCLUDED.address,
  latitude = EXCLUDED.latitude,
  longitude = EXCLUDED.longitude,
  is_verified = EXCLUDED.is_verified,
  is_active = EXCLUDED.is_active;

-- ----------------------------------------------------------------------------
-- 2. Authoritative Maharashtra MVD + India Post RTO Jurisdictions (37 zones)
-- ----------------------------------------------------------------------------
INSERT INTO rto_jurisdictions
  (rto_office_id, locality_name, taluka_or_zone, district, primary_pincode, pincodes, center_latitude, center_longitude, coverage_radius_km, priority_order, source_reference)
SELECT
  ro.id,
  seed.locality_name,
  seed.taluka_or_zone,
  seed.district,
  seed.primary_pincode,
  seed.pincodes,
  seed.center_latitude,
  seed.center_longitude,
  seed.coverage_radius_km,
  seed.priority_order,
  seed.source_reference
FROM (
  VALUES
    -- MH-01
    ('MH-01', 'Tardeo', 'South Mumbai', 'Mumbai City', '400034', '400007,400026,400034', 18.96850000::numeric, 72.81520000::numeric, 4.00::numeric, 10, 'Maharashtra MVD MH-01 & India Post PIN registry'),
    ('MH-01', 'Colaba', 'South Mumbai', 'Mumbai City', '400005', '400001,400002,400003,400004,400005,400020,400021', 18.91000000, 72.81000000, 6.00, 10, 'Maharashtra MVD MH-01 & India Post PIN registry'),
    ('MH-01', 'Worli', 'South Mumbai', 'Mumbai City', '400018', '400011,400018,400030', 19.01660000, 72.81660000, 4.00, 10, 'Maharashtra MVD MH-01 & India Post PIN registry'),
    ('MH-01', 'Dadar', 'Central-South Mumbai', 'Mumbai City', '400014', '400014,400016,400025,400028', 19.02100000, 72.84100000, 3.00, 20, 'Maharashtra MVD MH-01 & India Post PIN registry'),
    -- MH-02
    ('MH-02', 'Bandra Kurla Complex', 'Western Suburbs (Bandra East)', 'Mumbai Suburban', '400051', '400051', 19.05950000, 72.86300000, 3.00, 5, 'Maharashtra MVD MH-02 & India Post PIN 400051'),
    ('MH-02', 'Bandra West', 'Western Suburbs', 'Mumbai Suburban', '400050', '400050,400052', 19.05960000, 72.82950000, 3.50, 10, 'Maharashtra MVD MH-02 & India Post PIN 400050'),
    ('MH-02', 'Andheri', 'Western Suburbs', 'Mumbai Suburban', '400053', '400053,400054,400056,400058,400059,400069,400093,400096', 19.11360000, 72.86970000, 6.50, 10, 'Maharashtra MVD MH-02 & India Post PIN registry'),
    -- MH-03
    ('MH-03', 'Wadala', 'Eastern Suburbs', 'Mumbai City', '400037', '400031,400037', 19.02070000, 72.85520000, 3.50, 10, 'Maharashtra MVD MH-03 & India Post PIN registry'),
    ('MH-03', 'Chembur', 'Eastern Suburbs', 'Mumbai Suburban', '400071', '400043,400071,400074,400085,400088,400089,400094', 19.05100000, 72.89400000, 4.50, 10, 'Maharashtra MVD MH-03 & India Post PIN registry'),
    ('MH-03', 'Ghatkopar', 'Eastern Suburbs', 'Mumbai Suburban', '400077', '400070,400075,400077,400086', 19.08000000, 72.91000000, 4.20, 10, 'Maharashtra MVD MH-03 & India Post PIN registry'),
    ('MH-03', 'Mulund', 'Eastern Suburbs', 'Mumbai Suburban', '400080', '400078,400080,400081,400082', 19.17160000, 72.95600000, 4.00, 10, 'Maharashtra MVD MH-03 & India Post PIN registry'),
    -- MH-04
    ('MH-04', 'Thane', 'Thane Taluka', 'Thane', '400601', '400601,400602,400604,400606,400607,400608,400610,400615', 19.21830000, 72.97810000, 6.50, 10, 'Maharashtra MVD MH-04 Thane official jurisdiction'),
    ('MH-04', 'Kalwa', 'Thane Taluka', 'Thane', '400605', '400605', 19.19700000, 72.99850000, 3.50, 10, 'Maharashtra MVD MH-04 & India Post PIN 400605'),
    ('MH-04', 'Mumbra', 'Thane Taluka', 'Thane', '400612', '400612', 19.17660000, 73.02220000, 4.00, 10, 'Maharashtra MVD MH-04 & India Post PIN 400612'),
    ('MH-04', 'Bhiwandi', 'Bhiwandi Taluka', 'Thane', '421302', '421302,421305,421308', 19.29380000, 73.06580000, 8.00, 10, 'Maharashtra MVD MH-04 Thane & India Post Bhiwandi PINs'),
    ('MH-04', 'Shahapur', 'Shahapur Taluka', 'Thane', '421601', '421601', 19.45660000, 73.31710000, 10.00, 10, 'Maharashtra MVD MH-04 Thane & India Post PIN 421601'),
    -- MH-05
    ('MH-05', 'Kalyan', 'Kalyan Taluka', 'Thane', '421301', '421301,421306,421311', 19.24030000, 73.13050000, 5.00, 10, 'Maharashtra MVD MH-05 Kalyan official jurisdiction'),
    ('MH-05', 'Dombivli', 'Kalyan Taluka', 'Thane', '421201', '421201,421202,421203,421204', 19.21840000, 73.08670000, 4.50, 10, 'Maharashtra MVD MH-05 & India Post Dombivli PINs'),
    ('MH-05', 'Ulhasnagar', 'Ulhasnagar Taluka', 'Thane', '421001', '421001,421002,421003,421004,421005', 19.21580000, 73.15460000, 3.50, 10, 'Maharashtra MVD MH-05 & India Post Ulhasnagar PINs'),
    ('MH-05', 'Ambernath', 'Ambernath Taluka', 'Thane', '421501', '421501,421502,421506', 19.19230000, 73.20470000, 4.50, 10, 'Maharashtra MVD MH-05 & India Post Ambernath PINs'),
    ('MH-05', 'Badlapur', 'Ambernath Taluka', 'Thane', '421503', '421503,421504', 19.15520000, 73.26550000, 6.50, 10, 'Maharashtra MVD MH-05 & India Post Badlapur PINs'),
    ('MH-05', 'Murbad', 'Murbad Taluka', 'Thane', '421401', '421401', 19.25810000, 73.39170000, 9.00, 10, 'Maharashtra MVD MH-05 & India Post PIN 421401'),
    ('MH-05', 'Titwala', 'Kalyan Taluka', 'Thane', '421605', '421605', 19.29540000, 73.20770000, 5.00, 10, 'Maharashtra MVD MH-05 & India Post PIN 421605'),
    ('MH-05', 'Ambivli', 'Kalyan Taluka', 'Thane', '421102', '421102', 19.26740000, 73.17340000, 3.50, 10, 'Maharashtra MVD MH-05 & India Post PIN 421102'),
    ('MH-05', 'Shahad', 'Kalyan Taluka', 'Thane', '421103', '421103', 19.24390000, 73.16640000, 3.00, 10, 'Maharashtra MVD MH-05 & India Post PIN 421103'),
    -- MH-43
    ('MH-43', 'Vashi', 'Navi Mumbai', 'Thane', '400703', '400703,400705,400709', 19.07710000, 73.00060000, 4.50, 10, 'Maharashtra MVD MH-43 Vashi official jurisdiction'),
    ('MH-43', 'Airoli', 'Navi Mumbai', 'Thane', '400708', '400708', 19.15000000, 73.01000000, 4.00, 10, 'Maharashtra MVD MH-43 & India Post PIN 400708'),
    ('MH-43', 'Nerul', 'Navi Mumbai', 'Thane', '400706', '400706', 19.03300000, 73.02970000, 4.00, 10, 'Maharashtra MVD MH-43 & India Post PIN 400706'),
    ('MH-43', 'CBD Belapur', 'Navi Mumbai', 'Thane', '400614', '400614', 19.02000000, 73.04000000, 3.80, 10, 'Maharashtra MVD MH-43 & India Post PIN 400614'),
    -- MH-46
    ('MH-46', 'Panvel', 'Panvel Taluka', 'Raigad', '410206', '410202,410206,410218,410221', 18.98940000, 73.11750000, 8.00, 10, 'Maharashtra MVD MH-46 Panvel official jurisdiction'),
    ('MH-46', 'Kharghar', 'Panvel Taluka', 'Raigad', '410210', '410210', 19.03610000, 73.06170000, 4.20, 10, 'Maharashtra MVD MH-46 Panvel & India Post PIN 410210'),
    -- MH-47
    ('MH-47', 'Borivali', 'North Mumbai Suburbs', 'Mumbai Suburban', '400092', '400066,400091,400092', 19.23070000, 72.85670000, 4.50, 10, 'Maharashtra MVD MH-47 Borivali official jurisdiction'),
    ('MH-47', 'Dahisar', 'North Mumbai Suburbs', 'Mumbai Suburban', '400068', '400068', 19.25020000, 72.85950000, 3.50, 10, 'Maharashtra MVD MH-47 & India Post PIN 400068'),
    ('MH-47', 'Kandivali', 'North Mumbai Suburbs', 'Mumbai Suburban', '400067', '400067,400101', 19.20450000, 72.83760000, 3.50, 10, 'Maharashtra MVD MH-47 & India Post Kandivali PINs'),
    ('MH-47', 'Malad', 'North Mumbai Suburbs', 'Mumbai Suburban', '400064', '400064,400095,400097', 19.18610000, 72.84860000, 3.50, 10, 'Maharashtra MVD MH-47 & India Post Malad PINs'),
    -- MH-48
    ('MH-48', 'Vasai', 'Vasai Taluka', 'Palghar', '401202', '401201,401202,401203,401209', 19.45110000, 72.68020000, 7.50, 10, 'Maharashtra MVD MH-48 Vasai-Virar official jurisdiction'),
    ('MH-48', 'Virar', 'Vasai Taluka', 'Palghar', '401303', '401301,401303,401305', 19.47000000, 72.80000000, 7.50, 10, 'Maharashtra MVD MH-48 & India Post Virar PINs')
) AS seed (
  rto_code, locality_name, taluka_or_zone, district, primary_pincode, pincodes,
  center_latitude, center_longitude, coverage_radius_km, priority_order, source_reference
)
JOIN rto_offices ro ON ro.rto_code = seed.rto_code
ON CONFLICT (rto_office_id, locality_name) DO UPDATE SET
  taluka_or_zone = EXCLUDED.taluka_or_zone,
  district = EXCLUDED.district,
  primary_pincode = EXCLUDED.primary_pincode,
  pincodes = EXCLUDED.pincodes,
  center_latitude = EXCLUDED.center_latitude,
  center_longitude = EXCLUDED.center_longitude,
  coverage_radius_km = EXCLUDED.coverage_radius_km,
  priority_order = EXCLUDED.priority_order,
  source_reference = EXCLUDED.source_reference;

-- ----------------------------------------------------------------------------
-- 3. Genuine Verified Regional Hospital Directory (Real Coordinates, Honest Capabilities)
-- ----------------------------------------------------------------------------
INSERT INTO hospitals
  (name, address, city, latitude, longitude, contact_number, emergency_helpline,
   trauma_level, has_icu, has_cardiac, has_burn_unit, has_pediatric,
   is_verified, facilities_verified, data_source, external_place_id, is_active)
VALUES
  ('Doddu Sheena Shetty Memorial Central Hospital', 'Poddar Evergreens, Karjat Road, Juveli, Badlapur East, Maharashtra 421503', 'Badlapur', 19.1397469, 73.2523942, 'Verify at desk', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_badlapur_central_juveli', TRUE),
  ('Kimaya Hospital - Maternity and Surgical', 'Crystal Heights, Karjat Road, Station Pada, Badlapur East, Maharashtra 421503', 'Badlapur', 19.1631899, 73.2430983, 'Verify at desk', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_badlapur_kimaya', TRUE),
  ('Bhagwati Healthcare Pvt. Ltd. (Bhagwati Hospital)', 'Plot No. 2, Rameshwadi, Barrage Road, Badlapur West, Maharashtra 421503', 'Badlapur', 19.1651661, 73.2471196, '+917559445555', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_badlapur_bhagwati', TRUE),
  ('Dhanvantari Hospitals Pvt. Ltd.', 'Survey No. 31, Surya Nagar, Karjat Highway, Katrap, Badlapur East, Maharashtra 421503', 'Badlapur', 19.1645468, 73.2393372, '+912512690413', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_badlapur_dhanvantari', TRUE),
  ('Sfurti Multispeciality Hospital', 'Karjat Road / MIDC Road, Badlapur East, Maharashtra 421503', 'Badlapur', 19.1645335, 73.2381192, '+917507280717', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_badlapur_sfurti', TRUE),
  ('Seven Palms Hospital', 'Mohan Palms Road, Kulgaon-Badlapur, Maharashtra 421503', 'Badlapur', 19.1596911, 73.2280257, 'Verify at desk', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_badlapur_seven_palms', TRUE),
  ('Spandan Soham Hospital', 'Rajlaxmi Apartment, New D.P. Road, Katrap, Badlapur East, Maharashtra 421503', 'Badlapur', 19.1681069, 73.2320295, '+912512695465', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_badlapur_spandan', TRUE),
  ('Newlife Hospital & Maternity Home', 'Barrage Road, Kulgaon-Badlapur, Maharashtra 421503', 'Badlapur', 19.1745390, 73.2383740, 'Verify at desk', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_badlapur_newlife', TRUE),
  ('Rural Hospital Badlapur', 'Pipeline Road, Badlapur, Thane District, Maharashtra 421503', 'Badlapur', 19.1808118, 73.2203705, '108', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_badlapur_rural_govt', TRUE),
  ('Central Hospital Ulhasnagar', 'Central Hospital Road, Vitthalwadi, Ulhasnagar, Thane, Maharashtra 421005', 'Ulhasnagar', 19.2300465, 73.1657328, '108', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_ulhasnagar_central', TRUE),
  ('Meera Hospital Kalyan', 'Murbad Road, Kalyan West, Thane, Maharashtra 421301', 'Kalyan', 19.2357759, 73.1267624, 'Verify at desk', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_kalyan_meera', TRUE),
  ('Shree Devi Hospital Kalyan', 'Murbad Road, Kalyan West, Thane, Maharashtra 421301', 'Kalyan', 19.2360703, 73.1273427, 'Verify at desk', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_kalyan_shree_devi', TRUE),
  ('Fortis Hospitals Ltd. Kalyan', '1191, Valipeer Road, Kalyan West, Thane, Maharashtra 421301', 'Kalyan', 19.2374533, 73.1234671, 'Verify at desk', '108', 'General', FALSE, FALSE, FALSE, FALSE, TRUE, FALSE, 'verified_registry', 'pattrack_verified_kalyan_fortis', TRUE)
ON CONFLICT (external_place_id) DO UPDATE SET
  name = EXCLUDED.name,
  address = EXCLUDED.address,
  city = EXCLUDED.city,
  latitude = EXCLUDED.latitude,
  longitude = EXCLUDED.longitude,
  contact_number = EXCLUDED.contact_number,
  emergency_helpline = EXCLUDED.emergency_helpline,
  is_verified = TRUE,
  is_active = TRUE;
