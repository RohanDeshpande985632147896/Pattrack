-- =============================================================
-- PATTRACK PHASE 4 — REAL-WORLD RTO SELF-REGISTRATION & HIERARCHY
-- Target: pattrack_db (and pattrack_test_db)
-- Safe: strictly additive columns/enums/tables; preserves all data.
-- =============================================================

USE `pattrack_db`;

-- ---------------------------------------------------------------
-- 1. Expand users.role ENUM with senior/junior RTO officer roles
--    (preserves all existing patient, driver, admin, RTO rows)
-- ---------------------------------------------------------------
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

-- ---------------------------------------------------------------
-- 2. Separate Official Designation & Hierarchy Metadata from App Role
-- ---------------------------------------------------------------
ALTER TABLE `rto_users`
  MODIFY COLUMN `designation` VARCHAR(120) NOT NULL DEFAULT 'RTO Duty Officer',
  MODIFY COLUMN `role`
    ENUM(
      'rto_super_admin',
      'rto_admin',
      'rto_senior_officer',
      'rto_junior_officer',
      'rto_staff'
    ) NOT NULL DEFAULT 'rto_staff',
  MODIFY COLUMN `approval_status`
    ENUM('pending', 'approved', 'rejected', 'suspended')
    NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS `application_ref` VARCHAR(48) NULL AFTER `user_id`,
  ADD COLUMN IF NOT EXISTS `department` VARCHAR(120) NULL AFTER `designation`,
  ADD COLUMN IF NOT EXISTS `designation_tier`
    ENUM('state_super_admin', 'rto_admin', 'senior_officer', 'junior_officer', 'rto_staff')
    NOT NULL DEFAULT 'rto_staff' AFTER `department`,
  ADD COLUMN IF NOT EXISTS `requested_role`
    ENUM(
      'rto_super_admin',
      'rto_admin',
      'rto_senior_officer',
      'rto_junior_officer',
      'rto_staff'
    ) NOT NULL DEFAULT 'rto_staff' AFTER `designation_tier`,
  ADD COLUMN IF NOT EXISTS `email_verified` TINYINT(1) NOT NULL DEFAULT 0 AFTER `badge_number`,
  ADD COLUMN IF NOT EXISTS `email_verified_at` TIMESTAMP NULL AFTER `email_verified`,
  ADD COLUMN IF NOT EXISTS `verification_notes` TEXT NULL AFTER `email_verified_at`,
  ADD COLUMN IF NOT EXISTS `review_notes` TEXT NULL AFTER `rejection_reason`,
  ADD COLUMN IF NOT EXISTS `suspended_by_user_id` INT NULL AFTER `approved_at`,
  ADD COLUMN IF NOT EXISTS `suspended_at` TIMESTAMP NULL AFTER `suspended_by_user_id`,
  ADD COLUMN IF NOT EXISTS `suspension_reason` VARCHAR(255) NULL AFTER `suspended_at`,
  ADD COLUMN IF NOT EXISTS `registration_source`
    ENUM('bootstrap_cli', 'portal_admin_provision', 'public_web_registration')
    NOT NULL DEFAULT 'public_web_registration' AFTER `suspension_reason`,
  ADD UNIQUE INDEX IF NOT EXISTS `idx_rto_users_app_ref` (`application_ref`),
  ADD INDEX IF NOT EXISTS `idx_rto_users_tier_status` (`designation_tier`, `approval_status`),
  ADD INDEX IF NOT EXISTS `idx_rto_users_req_role` (`requested_role`, `approval_status`);

-- Synchronize requested_role & designation_tier for previously approved accounts only (preserves granted role)
UPDATE `rto_users`
SET `requested_role` = `role`,
    `designation_tier` = CASE
      WHEN `role` = 'rto_super_admin' THEN 'state_super_admin'
      WHEN `role` = 'rto_admin' THEN 'rto_admin'
      WHEN `role` = 'rto_senior_officer' THEN 'senior_officer'
      WHEN `role` = 'rto_junior_officer' THEN 'junior_officer'
      ELSE 'rto_staff'
    END
WHERE `approval_status` = 'approved'
  AND `requested_role` = 'rto_staff'
  AND `role` != 'rto_staff';

-- ---------------------------------------------------------------
-- 3. RTO Registration Email Verification Tokens (Single-Use OTP/Link)
--    NOTE: Proves email control only; NEVER grants official approval.
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `rto_email_verification_tokens` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL,
  `rto_user_id` INT NOT NULL,
  `token_hash` VARCHAR(128) NOT NULL UNIQUE,
  `otp_salt` VARCHAR(32) NOT NULL,
  `otp_hash` VARCHAR(128) NOT NULL,
  `failed_attempts` INT NOT NULL DEFAULT 0,
  `expires_at` TIMESTAMP NOT NULL,
  `verified_at` TIMESTAMP NULL,
  `revoked_at` TIMESTAMP NULL,
  `request_ip` VARCHAR(64) NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_revt_user_active` (`user_id`, `verified_at`, `revoked_at`, `expires_at`),
  CONSTRAINT `fk_revt_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_revt_rto_user` FOREIGN KEY (`rto_user_id`) REFERENCES `rto_users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ---------------------------------------------------------------
-- 4. Protected Official Verification Documents for RTO Applicants
--    Stored in secure_uploads/; never exposed publicly.
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `rto_verification_documents` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `rto_user_id` INT NOT NULL,
  `rto_office_id` INT NULL,
  `document_type` VARCHAR(80) NOT NULL DEFAULT 'official_id_card',
  `document_url` VARCHAR(500) NOT NULL,
  `file_name` VARCHAR(255) NOT NULL,
  `file_size_bytes` INT NOT NULL,
  `mime_type` VARCHAR(100) NOT NULL,
  `verification_status` ENUM('pending', 'verified', 'rejected') NOT NULL DEFAULT 'pending',
  `rejection_reason` VARCHAR(255) NULL,
  `reviewed_by_user_id` INT NULL,
  `reviewed_at` TIMESTAMP NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_rvd_rto_user` (`rto_user_id`, `verification_status`),
  INDEX `idx_rvd_office` (`rto_office_id`),
  CONSTRAINT `fk_rvd_rto_user` FOREIGN KEY (`rto_user_id`) REFERENCES `rto_users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_rvd_office` FOREIGN KEY (`rto_office_id`) REFERENCES `rto_offices` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB;

SELECT 'Phase 4 RTO self-registration migration completed successfully.' AS migration_status;
