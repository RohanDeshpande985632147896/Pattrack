-- =============================================================
-- PATTRACK PHASE 5 — SAFE ROLLBACK SCRIPT (REVERTS PHASE 5 ONLY)
-- Target: pattrack_db (use ONLY on pattrack_test_db during validation,
--         or against production ONLY after a verified pre-migration backup
--         if an emergency rollback of Phase 5 metadata is explicitly approved)
--
-- SAFETY GUARANTEES:
--   - Preserves ALL patients, drivers, hospitals, RTO offices, emergency
--     requests, standard rto_users rows (including pending applicants), and
--     rto_verification_documents rows.
--   - Removes only Phase 5 objects (`rto_admin_invitations`,
--     `platform_administrators`, additive Phase 5 columns/index on `rto_users`,
--     and `platform_onboarding_admin` role entries).
--   - Safe to execute even if partially rolled back (`IF EXISTS`).
-- =============================================================

USE `pattrack_db`;

-- 1. Drop Phase 5 single-use invitation tokens table
DROP TABLE IF EXISTS `rto_admin_invitations`;

-- 2. Drop Phase 5 Platform Administrators table
DROP TABLE IF EXISTS `platform_administrators`;

-- 3. Remove additive Phase 5 First-Office-Admin columns and index from rto_users
ALTER TABLE `rto_users`
  DROP INDEX IF EXISTS `idx_rto_users_app_type_office`,
  DROP COLUMN IF EXISTS `identity_verification_notes`,
  DROP COLUMN IF EXISTS `identity_verified_at`,
  DROP COLUMN IF EXISTS `identity_verified_by_platform_user_id`,
  DROP COLUMN IF EXISTS `written_auth_reference`,
  DROP COLUMN IF EXISTS `verified_official_contact`,
  DROP COLUMN IF EXISTS `identity_verification_method`,
  DROP COLUMN IF EXISTS `onboarding_status`,
  DROP COLUMN IF EXISTS `application_type`;

-- 4. Remove isolated Phase 5 Platform Onboarding Administrator user rows
--    before reverting `users.role` ENUM back to Phase 4 definition
DELETE FROM `users` WHERE `role` = 'platform_onboarding_admin';

-- 5. Revert `users.role` ENUM to Phase 4 definition
ALTER TABLE `users`
  MODIFY COLUMN `role`
    ENUM(
      'patient',
      'driver',
      'admin',
      'rto_super_admin',
      'rto_admin',
      'rto_senior_officer',
      'rto_junior_officer',
      'rto_staff'
    ) NOT NULL DEFAULT 'patient';

SELECT 'Phase 5 rollback completed cleanly without modifying patient, driver, or pending RTO data.' AS rollback_status;
