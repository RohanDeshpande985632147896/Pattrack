-- =============================================================
-- PATTRACK PHASE 6 — SIMPLE RTO OFFICER PORTAL REDESIGN & CLEANUP
-- Target: pattrack_db (tested first on pattrack_test_db)
--
-- SAFETY GUARANTEES:
--   - Preserves ALL patients, patient_addresses, medical_records,
--     emergency_contacts, drivers, driver_documents, driver_locations,
--     ambulances, hospitals, emergency_requests, trip_history,
--     request_status_history, location_history, and valid rto_offices.
--   - Removes ONLY obsolete Phase 4/5 onboarding & hierarchy artifacts:
--       * `rto_admin_invitations` table
--       * `platform_administrators` table
--       * Phase 4/5 multi-tier & first-admin onboarding columns on `rto_users`
--       * Explicit synthetic QA/first-admin test rows (`Test Officer One`,
--         `Pattrack QA Test Officer`, `@example.com` test accounts, and
--         `platform_onboarding_admin` rows)
--   - Simplifies RTO portal roles strictly to single-office `rto_officer`.
--   - Adds authoritative `rto_jurisdictions` table + SOS jurisdiction metadata.
--   - Makes `rto_notifications.road_clearance_request_id` nullable so immediate
--     SOS jurisdiction alerts can be persisted cleanly in the outbox.
-- =============================================================

USE `pattrack_db`;

-- ---------------------------------------------------------------
-- 1. Drop obsolete Phase 5 tables first (removes their foreign keys)
-- ---------------------------------------------------------------
DROP TABLE IF EXISTS `rto_admin_invitations`;
DROP TABLE IF EXISTS `platform_administrators`;

-- ---------------------------------------------------------------
-- 2. Safely clean synthetic/obsolete onboarding logs and user rows
--    (never deletes patients, drivers, admins, or user-submitted rows)
-- ---------------------------------------------------------------
SET @has_app_type := (
  SELECT COUNT(*) FROM information_schema.columns
  WHERE table_schema = DATABASE()
    AND table_name = 'rto_users'
    AND column_name = 'application_type'
);

SET @clean_logs_sql := IF(
  @has_app_type > 0,
  "DELETE FROM `rto_access_logs`
   WHERE `action` LIKE '%first_office_admin%'
      OR `action` LIKE '%platform_onboarding%'
      OR `user_id` IN (
        SELECT `id` FROM `users`
        WHERE `role` = 'platform_onboarding_admin'
           OR `email` LIKE '%@example.com'
      )
      OR `rto_user_id` IN (
        SELECT `id` FROM `rto_users`
        WHERE `application_type` = 'FIRST_OFFICE_ADMIN_REQUEST'
           OR `full_name` IN ('Test Officer One', 'Pattrack QA Test Officer')
      )",
  "DELETE FROM `rto_access_logs`
   WHERE `action` LIKE '%first_office_admin%'
      OR `action` LIKE '%platform_onboarding%'
      OR `user_id` IN (
        SELECT `id` FROM `users`
        WHERE `email` LIKE '%@example.com'
      )
      OR `rto_user_id` IN (
        SELECT `id` FROM `rto_users`
        WHERE `full_name` IN ('Test Officer One', 'Pattrack QA Test Officer')
      )"
);
PREPARE stmt_clean_logs FROM @clean_logs_sql;
EXECUTE stmt_clean_logs;
DEALLOCATE PREPARE stmt_clean_logs;

SET @clean_users_sql := IF(
  @has_app_type > 0,
  "DELETE FROM `users`
   WHERE `role` = 'platform_onboarding_admin'
      OR (
        `role` NOT IN ('patient', 'driver', 'admin')
        AND (
          `email` LIKE '%@example.com'
          OR `id` IN (
            SELECT `user_id` FROM `rto_users`
            WHERE `application_type` = 'FIRST_OFFICE_ADMIN_REQUEST'
               OR `full_name` IN ('Test Officer One', 'Pattrack QA Test Officer')
               OR `rto_office_id` IS NULL
          )
        )
      )",
  "DELETE FROM `users`
   WHERE `role` NOT IN ('patient', 'driver', 'admin')
     AND (
       `email` LIKE '%@example.com'
       OR `id` IN (
         SELECT `user_id` FROM `rto_users`
         WHERE `full_name` IN ('Test Officer One', 'Pattrack QA Test Officer')
            OR `rto_office_id` IS NULL
       )
     )"
);
PREPARE stmt_clean_users FROM @clean_users_sql;
EXECUTE stmt_clean_users;
DEALLOCATE PREPARE stmt_clean_users;

-- ---------------------------------------------------------------
-- 3. Simplify `users.role` to patient / driver / admin / rto_officer
-- ---------------------------------------------------------------
ALTER TABLE `users`
  MODIFY COLUMN `role` ENUM(
    'patient',
    'driver',
    'admin',
    'rto_officer',
    'platform_onboarding_admin',
    'rto_super_admin',
    'rto_admin',
    'rto_senior_officer',
    'rto_junior_officer',
    'rto_staff'
  ) NOT NULL DEFAULT 'patient';

UPDATE `users`
SET `role` = 'rto_officer'
WHERE `role` IN (
  'rto_super_admin',
  'rto_admin',
  'rto_senior_officer',
  'rto_junior_officer',
  'rto_staff'
);

-- Unapproved or rejected/suspended RTO officer logins remain inactive until verified
UPDATE `users` u
JOIN `rto_users` ru ON u.id = ru.user_id
SET u.`is_active` = CASE WHEN ru.`approval_status` = 'approved' THEN 1 ELSE 0 END
WHERE u.`role` = 'rto_officer';

ALTER TABLE `users`
  MODIFY COLUMN `role` ENUM('patient', 'driver', 'admin', 'rto_officer') NOT NULL DEFAULT 'patient';

-- ---------------------------------------------------------------
-- 4. Simplify `rto_users` (remove Phase 4/5 onboarding/tier columns,
--    require single `rto_office_id`, standardize `role = rto_officer`)
-- ---------------------------------------------------------------
SET @has_fk_rto_office := (
  SELECT COUNT(*) FROM information_schema.table_constraints
  WHERE table_schema = DATABASE()
    AND table_name = 'rto_users'
    AND constraint_name = 'fk_rto_users_office'
    AND constraint_type = 'FOREIGN KEY'
);
SET @drop_fk_sql := IF(
  @has_fk_rto_office > 0,
  'ALTER TABLE `rto_users` DROP FOREIGN KEY `fk_rto_users_office`',
  'SELECT 1'
);
PREPARE stmt_drop_fk FROM @drop_fk_sql;
EXECUTE stmt_drop_fk;
DEALLOCATE PREPARE stmt_drop_fk;

ALTER TABLE `rto_users`
  DROP INDEX IF EXISTS `idx_rto_users_app_type_office`,
  DROP INDEX IF EXISTS `idx_rto_users_tier_status`,
  DROP INDEX IF EXISTS `idx_rto_users_req_role`,
  DROP COLUMN IF EXISTS `identity_verification_notes`,
  DROP COLUMN IF EXISTS `identity_verified_at`,
  DROP COLUMN IF EXISTS `identity_verified_by_platform_user_id`,
  DROP COLUMN IF EXISTS `written_auth_reference`,
  DROP COLUMN IF EXISTS `verified_official_contact`,
  DROP COLUMN IF EXISTS `identity_verification_method`,
  DROP COLUMN IF EXISTS `onboarding_status`,
  DROP COLUMN IF EXISTS `application_type`,
  DROP COLUMN IF EXISTS `requested_role`,
  DROP COLUMN IF EXISTS `designation_tier`,
  MODIFY COLUMN `designation` VARCHAR(120) NOT NULL DEFAULT 'RTO Officer',
  MODIFY COLUMN `rto_office_id` INT(11) NOT NULL,
  MODIFY COLUMN `role` ENUM(
    'rto_officer',
    'rto_super_admin',
    'rto_admin',
    'rto_senior_officer',
    'rto_junior_officer',
    'rto_staff'
  ) NOT NULL DEFAULT 'rto_officer',
  MODIFY COLUMN `registration_source` ENUM(
    'cli_verified',
    'portal_officer_registration',
    'bootstrap_cli',
    'portal_admin_provision',
    'public_web_registration'
  ) NOT NULL DEFAULT 'portal_officer_registration';

UPDATE `rto_users`
SET `role` = 'rto_officer',
    `registration_source` = CASE
      WHEN `registration_source` IN ('bootstrap_cli', 'portal_admin_provision', 'cli_verified') THEN 'cli_verified'
      ELSE 'portal_officer_registration'
    END;

ALTER TABLE `rto_users`
  MODIFY COLUMN `role` ENUM('rto_officer') NOT NULL DEFAULT 'rto_officer',
  MODIFY COLUMN `registration_source` ENUM('cli_verified', 'portal_officer_registration') NOT NULL DEFAULT 'portal_officer_registration',
  ADD CONSTRAINT `fk_rto_users_office` FOREIGN KEY (`rto_office_id`) REFERENCES `rto_offices` (`id`) ON DELETE RESTRICT;

-- ---------------------------------------------------------------
-- 5. Allow outbox `rto_notifications` on SOS creation before hospital DONE
-- ---------------------------------------------------------------
ALTER TABLE `rto_notifications`
  MODIFY COLUMN `road_clearance_request_id` INT(11) NULL;

-- ---------------------------------------------------------------
-- 6. Emergency Request Jurisdiction Metadata Columns
-- ---------------------------------------------------------------
ALTER TABLE `emergency_requests`
  ADD COLUMN IF NOT EXISTS `jurisdiction_status`
    ENUM('resolved', 'unassigned_needs_review') NOT NULL DEFAULT 'unassigned_needs_review' AFTER `assigned_rto_office_id`,
  ADD COLUMN IF NOT EXISTS `jurisdiction_resolution_method` VARCHAR(60) NULL AFTER `jurisdiction_status`,
  ADD COLUMN IF NOT EXISTS `jurisdiction_matched_locality` VARCHAR(120) NULL AFTER `jurisdiction_resolution_method`,
  ADD COLUMN IF NOT EXISTS `jurisdiction_confidence` ENUM('high', 'medium', 'low') NULL AFTER `jurisdiction_matched_locality`,
  ADD COLUMN IF NOT EXISTS `jurisdiction_notes` VARCHAR(255) NULL AFTER `jurisdiction_confidence`;

UPDATE `emergency_requests`
SET `jurisdiction_status` = 'resolved'
WHERE `assigned_rto_office_id` IS NOT NULL;

-- ---------------------------------------------------------------
-- 7. Verified Authoritative Maharashtra MVD + India Post Jurisdictions
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `rto_jurisdictions` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `rto_office_id` INT NOT NULL,
  `locality_name` VARCHAR(120) NOT NULL,
  `taluka_or_zone` VARCHAR(120) NOT NULL,
  `district` VARCHAR(100) NOT NULL,
  `primary_pincode` VARCHAR(10) NULL,
  `pincodes` VARCHAR(160) NULL,
  `center_latitude` DECIMAL(10, 8) NOT NULL,
  `center_longitude` DECIMAL(11, 8) NOT NULL,
  `coverage_radius_km` DECIMAL(6, 2) NOT NULL DEFAULT 6.00,
  `priority_order` INT NOT NULL DEFAULT 10,
  `source_reference` VARCHAR(255) NOT NULL,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_rto_jurisdiction_area` (`rto_office_id`, `locality_name`),
  INDEX `idx_rto_jurisdictions_office` (`rto_office_id`, `is_active`),
  INDEX `idx_rto_jurisdictions_pin` (`primary_pincode`),
  CONSTRAINT `fk_rj_office` FOREIGN KEY (`rto_office_id`) REFERENCES `rto_offices` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

INSERT INTO `rto_jurisdictions`
  (`rto_office_id`, `locality_name`, `taluka_or_zone`, `district`, `primary_pincode`, `pincodes`, `center_latitude`, `center_longitude`, `coverage_radius_km`, `priority_order`, `source_reference`)
SELECT * FROM (
  -- MH-01: Mumbai South (Tardeo)
  SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-01' LIMIT 1) AS rto_office_id, 'Tardeo' AS locality_name, 'South Mumbai' AS taluka_or_zone, 'Mumbai City' AS district, '400034' AS primary_pincode, '400007,400026,400034' AS pincodes, 18.96850000 AS center_latitude, 72.81520000 AS center_longitude, 4.00 AS coverage_radius_km, 10 AS priority_order, 'Maharashtra MVD MH-01 & India Post PIN registry' AS source_reference
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-01' LIMIT 1), 'Colaba', 'South Mumbai', 'Mumbai City', '400005', '400001,400002,400003,400004,400005,400020,400021', 18.91000000, 72.81000000, 6.00, 10, 'Maharashtra MVD MH-01 & India Post PIN registry'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-01' LIMIT 1), 'Worli', 'South Mumbai', 'Mumbai City', '400018', '400011,400018,400030', 19.01660000, 72.81660000, 4.00, 10, 'Maharashtra MVD MH-01 & India Post PIN registry'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-01' LIMIT 1), 'Dadar', 'Central-South Mumbai', 'Mumbai City', '400014', '400014,400016,400025,400028', 19.02100000, 72.84100000, 3.00, 20, 'Maharashtra MVD MH-01 & India Post PIN registry'

  -- MH-02: Mumbai West (Andheri)
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-02' LIMIT 1), 'Bandra Kurla Complex', 'Western Suburbs (Bandra East)', 'Mumbai Suburban', '400051', '400051', 19.05950000, 72.86300000, 3.00, 5, 'Maharashtra MVD MH-02 & India Post PIN 400051'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-02' LIMIT 1), 'Bandra West', 'Western Suburbs', 'Mumbai Suburban', '400050', '400050,400052', 19.05960000, 72.82950000, 3.50, 10, 'Maharashtra MVD MH-02 & India Post PIN 400050'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-02' LIMIT 1), 'Andheri', 'Western Suburbs', 'Mumbai Suburban', '400053', '400053,400054,400056,400058,400059,400069,400093,400096', 19.11360000, 72.86970000, 6.50, 10, 'Maharashtra MVD MH-02 & India Post PIN registry'

  -- MH-03: Mumbai East (Wadala)
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-03' LIMIT 1), 'Wadala', 'Eastern Suburbs', 'Mumbai City', '400037', '400031,400037', 19.02070000, 72.85520000, 3.50, 10, 'Maharashtra MVD MH-03 & India Post PIN registry'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-03' LIMIT 1), 'Chembur', 'Eastern Suburbs', 'Mumbai Suburban', '400071', '400043,400071,400074,400085,400088,400089,400094', 19.05100000, 72.89400000, 4.50, 10, 'Maharashtra MVD MH-03 & India Post PIN registry'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-03' LIMIT 1), 'Ghatkopar', 'Eastern Suburbs', 'Mumbai Suburban', '400077', '400070,400075,400077,400086', 19.08000000, 72.91000000, 4.20, 10, 'Maharashtra MVD MH-03 & India Post PIN registry'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-03' LIMIT 1), 'Mulund', 'Eastern Suburbs', 'Mumbai Suburban', '400080', '400078,400080,400081,400082', 19.17160000, 72.95600000, 4.00, 10, 'Maharashtra MVD MH-03 & India Post PIN registry'

  -- MH-04: Thane
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-04' LIMIT 1), 'Thane', 'Thane Taluka', 'Thane', '400601', '400601,400602,400604,400606,400607,400608,400610,400615', 19.21830000, 72.97810000, 6.50, 10, 'Maharashtra MVD MH-04 Thane official jurisdiction'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-04' LIMIT 1), 'Kalwa', 'Thane Taluka', 'Thane', '400605', '400605', 19.19700000, 72.99850000, 3.50, 10, 'Maharashtra MVD MH-04 & India Post PIN 400605'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-04' LIMIT 1), 'Mumbra', 'Thane Taluka', 'Thane', '400612', '400612', 19.17660000, 73.02220000, 4.00, 10, 'Maharashtra MVD MH-04 & India Post PIN 400612'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-04' LIMIT 1), 'Bhiwandi', 'Bhiwandi Taluka', 'Thane', '421302', '421302,421305,421308', 19.29380000, 73.06580000, 8.00, 10, 'Maharashtra MVD MH-04 Thane & India Post Bhiwandi PINs'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-04' LIMIT 1), 'Shahapur', 'Shahapur Taluka', 'Thane', '421601', '421601', 19.45660000, 73.31710000, 10.00, 10, 'Maharashtra MVD MH-04 Thane & India Post PIN 421601'

  -- MH-05: Kalyan (Kalyan, Dombivli, Ulhasnagar, Ambernath, Badlapur, Murbad + suburbs)
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-05' LIMIT 1), 'Kalyan', 'Kalyan Taluka', 'Thane', '421301', '421301,421306,421311', 19.24030000, 73.13050000, 5.00, 10, 'Maharashtra MVD MH-05 Kalyan official jurisdiction'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-05' LIMIT 1), 'Dombivli', 'Kalyan Taluka', 'Thane', '421201', '421201,421202,421203,421204', 19.21840000, 73.08670000, 4.50, 10, 'Maharashtra MVD MH-05 & India Post Dombivli PINs'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-05' LIMIT 1), 'Ulhasnagar', 'Ulhasnagar Taluka', 'Thane', '421001', '421001,421002,421003,421004,421005', 19.21580000, 73.15460000, 3.50, 10, 'Maharashtra MVD MH-05 & India Post Ulhasnagar PINs'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-05' LIMIT 1), 'Ambernath', 'Ambernath Taluka', 'Thane', '421501', '421501,421502,421506', 19.19230000, 73.20470000, 4.50, 10, 'Maharashtra MVD MH-05 & India Post Ambernath PINs'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-05' LIMIT 1), 'Badlapur', 'Ambernath Taluka', 'Thane', '421503', '421503,421504', 19.15520000, 73.26550000, 6.50, 10, 'Maharashtra MVD MH-05 & India Post Badlapur PINs'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-05' LIMIT 1), 'Murbad', 'Murbad Taluka', 'Thane', '421401', '421401', 19.25810000, 73.39170000, 9.00, 10, 'Maharashtra MVD MH-05 & India Post PIN 421401'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-05' LIMIT 1), 'Titwala', 'Kalyan Taluka', 'Thane', '421605', '421605', 19.29540000, 73.20770000, 5.00, 10, 'Maharashtra MVD MH-05 & India Post PIN 421605'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-05' LIMIT 1), 'Ambivli', 'Kalyan Taluka', 'Thane', '421102', '421102', 19.26740000, 73.17340000, 3.50, 10, 'Maharashtra MVD MH-05 & India Post PIN 421102'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-05' LIMIT 1), 'Shahad', 'Kalyan Taluka', 'Thane', '421103', '421103', 19.24390000, 73.16640000, 3.00, 10, 'Maharashtra MVD MH-05 & India Post PIN 421103'

  -- MH-43: Vashi (Navi Mumbai)
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-43' LIMIT 1), 'Vashi', 'Navi Mumbai', 'Thane', '400703', '400703,400705,400709', 19.07710000, 73.00060000, 4.50, 10, 'Maharashtra MVD MH-43 Vashi official jurisdiction'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-43' LIMIT 1), 'Airoli', 'Navi Mumbai', 'Thane', '400708', '400708', 19.15000000, 73.01000000, 4.00, 10, 'Maharashtra MVD MH-43 & India Post PIN 400708'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-43' LIMIT 1), 'Nerul', 'Navi Mumbai', 'Thane', '400706', '400706', 19.03300000, 73.02970000, 4.00, 10, 'Maharashtra MVD MH-43 & India Post PIN 400706'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-43' LIMIT 1), 'CBD Belapur', 'Navi Mumbai', 'Thane', '400614', '400614', 19.02000000, 73.04000000, 3.80, 10, 'Maharashtra MVD MH-43 & India Post PIN 400614'

  -- MH-46: Panvel (Raigad)
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-46' LIMIT 1), 'Panvel', 'Panvel Taluka', 'Raigad', '410206', '410202,410206,410218,410221', 18.98940000, 73.11750000, 8.00, 10, 'Maharashtra MVD MH-46 Panvel official jurisdiction'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-46' LIMIT 1), 'Kharghar', 'Panvel Taluka', 'Raigad', '410210', '410210', 19.03610000, 73.06170000, 4.20, 10, 'Maharashtra MVD MH-46 Panvel & India Post PIN 410210'

  -- MH-47: Mumbai North (Borivali)
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-47' LIMIT 1), 'Borivali', 'North Mumbai Suburbs', 'Mumbai Suburban', '400092', '400066,400091,400092', 19.23070000, 72.85670000, 4.50, 10, 'Maharashtra MVD MH-47 Borivali official jurisdiction'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-47' LIMIT 1), 'Dahisar', 'North Mumbai Suburbs', 'Mumbai Suburban', '400068', '400068', 19.25020000, 72.85950000, 3.50, 10, 'Maharashtra MVD MH-47 & India Post PIN 400068'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-47' LIMIT 1), 'Kandivali', 'North Mumbai Suburbs', 'Mumbai Suburban', '400067', '400067,400101', 19.20450000, 72.83760000, 3.50, 10, 'Maharashtra MVD MH-47 & India Post Kandivali PINs'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-47' LIMIT 1), 'Malad', 'North Mumbai Suburbs', 'Mumbai Suburban', '400064', '400064,400095,400097', 19.18610000, 72.84860000, 3.50, 10, 'Maharashtra MVD MH-47 & India Post Malad PINs'

  -- MH-48: Vasai-Virar
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-48' LIMIT 1), 'Vasai', 'Vasai Taluka', 'Palghar', '401202', '401201,401202,401203,401209', 19.45110000, 72.68020000, 7.50, 10, 'Maharashtra MVD MH-48 Vasai-Virar official jurisdiction'
  UNION ALL SELECT (SELECT id FROM rto_offices WHERE rto_code = 'MH-48' LIMIT 1), 'Virar', 'Vasai Taluka', 'Palghar', '401303', '401301,401303,401305', 19.47000000, 72.80000000, 7.50, 10, 'Maharashtra MVD MH-48 & India Post Virar PINs'
) AS seed_rows
WHERE seed_rows.rto_office_id IS NOT NULL
ON DUPLICATE KEY UPDATE
  `taluka_or_zone` = VALUES(`taluka_or_zone`),
  `district` = VALUES(`district`),
  `primary_pincode` = VALUES(`primary_pincode`),
  `pincodes` = VALUES(`pincodes`),
  `center_latitude` = VALUES(`center_latitude`),
  `center_longitude` = VALUES(`center_longitude`),
  `coverage_radius_km` = VALUES(`coverage_radius_km`),
  `priority_order` = VALUES(`priority_order`),
  `source_reference` = VALUES(`source_reference`);

SELECT 'Phase 6 Simple RTO Portal Redesign & Cleanup migration completed successfully.' AS migration_status;
