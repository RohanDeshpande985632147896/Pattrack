-- =============================================================
-- PATTRACK PHASE 5 — FIRST RTO OFFICE ADMIN ONBOARDING WORKFLOW
-- Target: pattrack_db (and pattrack_test_db)
-- Safe: strictly additive columns, ENUM expansion, and new tables.
--       Preserves all existing patients, drivers, hospitals, RTO offices,
--       pending RTO applications, and uploaded verification documents.
-- =============================================================

USE `pattrack_db`;

-- ---------------------------------------------------------------
-- 1. Add separate non-RTO platform onboarding administrator role
--    (keeps Pattrack onboarding operators isolated from government RTO roles)
-- ---------------------------------------------------------------
ALTER TABLE `users`
  MODIFY COLUMN `role`
    ENUM(
      'patient',
      'driver',
      'admin',
      'platform_onboarding_admin',
      'rto_super_admin',
      'rto_admin',
      'rto_senior_officer',
      'rto_junior_officer',
      'rto_staff'
    ) NOT NULL DEFAULT 'patient';

-- ---------------------------------------------------------------
-- 2. Dedicated Pattrack Platform Administrators table
--    (strictly separate from rto_users and rto_offices)
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `platform_administrators` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL UNIQUE,
  `full_name` VARCHAR(120) NOT NULL,
  `org_title` VARCHAR(120) NOT NULL DEFAULT 'Pattrack Platform Onboarding Administrator',
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `registration_source` ENUM('bootstrap_cli', 'platform_admin_provision') NOT NULL DEFAULT 'bootstrap_cli',
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_pa_active` (`is_active`),
  CONSTRAINT `fk_pa_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ---------------------------------------------------------------
-- 3. Additive First-Office-Admin Onboarding Metadata on rto_users
--    All existing rows default cleanly to STANDARD_APPLICATION / not_applicable
-- ---------------------------------------------------------------
ALTER TABLE `rto_users`
  ADD COLUMN IF NOT EXISTS `application_type`
    ENUM('STANDARD_APPLICATION', 'FIRST_OFFICE_ADMIN_REQUEST')
    NOT NULL DEFAULT 'STANDARD_APPLICATION' AFTER `application_ref`,
  ADD COLUMN IF NOT EXISTS `onboarding_status`
    ENUM(
      'not_applicable',
      'pending_identity_verification',
      'identity_verified',
      'invitation_issued',
      'activated',
      'rejected'
    ) NOT NULL DEFAULT 'not_applicable' AFTER `application_type`,
  ADD COLUMN IF NOT EXISTS `identity_verification_method`
    ENUM(
      'verified_official_rto_phone',
      'verified_official_rto_email',
      'written_authorization_letter',
      'in_person_official_verification'
    ) NULL AFTER `onboarding_status`,
  ADD COLUMN IF NOT EXISTS `verified_official_contact` VARCHAR(255) NULL AFTER `identity_verification_method`,
  ADD COLUMN IF NOT EXISTS `written_auth_reference` VARCHAR(160) NULL AFTER `verified_official_contact`,
  ADD COLUMN IF NOT EXISTS `identity_verified_by_platform_user_id` INT NULL AFTER `written_auth_reference`,
  ADD COLUMN IF NOT EXISTS `identity_verified_at` TIMESTAMP NULL AFTER `identity_verified_by_platform_user_id`,
  ADD COLUMN IF NOT EXISTS `identity_verification_notes` TEXT NULL AFTER `identity_verified_at`,
  ADD INDEX IF NOT EXISTS `idx_rto_users_app_type_office` (`rto_office_id`, `application_type`, `approval_status`);

-- ---------------------------------------------------------------
-- 4. Single-Use, Expiring, SHA-256-Hashed First-Office-Admin Activation Invitations
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `rto_admin_invitations` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `rto_user_id` INT NOT NULL,
  `rto_office_id` INT NOT NULL,
  `target_email` VARCHAR(150) NOT NULL,
  `token_hash` VARCHAR(128) NOT NULL UNIQUE,
  `issued_by_platform_user_id` INT NOT NULL,
  `verification_method` VARCHAR(80) NOT NULL,
  `verified_official_contact` VARCHAR(255) NOT NULL,
  `expires_at` TIMESTAMP NOT NULL,
  `used_at` TIMESTAMP NULL,
  `revoked_at` TIMESTAMP NULL,
  `revoke_reason` VARCHAR(255) NULL,
  `activated_ip` VARCHAR(64) NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_rai_office_active` (`rto_office_id`, `used_at`, `revoked_at`, `expires_at`),
  INDEX `idx_rai_rto_user` (`rto_user_id`, `used_at`, `revoked_at`),
  CONSTRAINT `fk_rai_rto_user` FOREIGN KEY (`rto_user_id`) REFERENCES `rto_users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_rai_office` FOREIGN KEY (`rto_office_id`) REFERENCES `rto_offices` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_rai_issuer` FOREIGN KEY (`issued_by_platform_user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB;

SELECT 'Phase 5 First RTO Office Admin Onboarding migration completed successfully.' AS migration_status;
