-- =============================================================
-- PATTRACK PHASE 7 — PLATFORM ADMIN, MULTI-ROLE IDENTITY & PROFILES
-- Target: pattrack_db (tested first on pattrack_test_db)
--
-- SAFETY GUARANTEES:
--   - Strictly additive & non-destructive.
--   - Preserves ALL user IDs, passwords, patients, drivers,
--     documents, RTO offices, pending/approved RTO users, hospitals,
--     and emergency/trip history records.
--   - Reversibility tested via rollback_phase7_master_fixes.sql.
-- =============================================================

USE `pattrack_db`;

-- ---------------------------------------------------------------
-- 1. Expand `users.role` cleanly and add session invalidation cutoff
-- ---------------------------------------------------------------
ALTER TABLE `users`
  MODIFY COLUMN `role`
    ENUM('patient', 'driver', 'admin', 'rto_officer', 'platform_admin')
    NOT NULL DEFAULT 'patient',
  ADD COLUMN IF NOT EXISTS `token_invalid_before` TIMESTAMP NULL DEFAULT NULL AFTER `is_active`;

-- ---------------------------------------------------------------
-- 2. Multi-role relationship table (`user_roles`) — single user ID
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `user_roles` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL,
  `role` ENUM('patient', 'driver', 'admin', 'rto_officer', 'platform_admin') NOT NULL,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `granted_by_user_id` INT NULL,
  `granted_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY `uq_user_role` (`user_id`, `role`),
  INDEX `idx_user_roles_role` (`role`, `is_active`),
  CONSTRAINT `fk_ur_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- Backfill existing single-role identities and profiles idempotently
INSERT IGNORE INTO `user_roles` (`user_id`, `role`, `is_active`)
SELECT `id`, `role`, `is_active` FROM `users`;

INSERT IGNORE INTO `user_roles` (`user_id`, `role`, `is_active`)
SELECT p.`user_id`, 'patient', u.`is_active`
FROM `patients` p
JOIN `users` u ON p.`user_id` = u.`id`;

INSERT IGNORE INTO `user_roles` (`user_id`, `role`, `is_active`)
SELECT d.`user_id`, 'driver', u.`is_active`
FROM `drivers` d
JOIN `users` u ON d.`user_id` = u.`id`;

INSERT IGNORE INTO `user_roles` (`user_id`, `role`, `is_active`)
SELECT ru.`user_id`, 'rto_officer', CASE WHEN ru.`approval_status` = 'approved' AND u.`is_active` = 1 THEN 1 ELSE 0 END
FROM `rto_users` ru
JOIN `users` u ON ru.`user_id` = u.`id`;

-- ---------------------------------------------------------------
-- 3. Dedicated Pattrack Platform Administrators table
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `platform_admins` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL UNIQUE,
  `full_name` VARCHAR(120) NOT NULL,
  `title` VARCHAR(120) NOT NULL DEFAULT 'Pattrack Platform Administrator',
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_source` ENUM('bootstrap_cli') NOT NULL DEFAULT 'bootstrap_cli',
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_padmin_active` (`is_active`),
  CONSTRAINT `fk_padmin_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ---------------------------------------------------------------
-- 4. RTO Office Verification Admin & Document Resubmission Workflow
-- ---------------------------------------------------------------
ALTER TABLE `rto_users`
  MODIFY COLUMN `approval_status`
    ENUM('pending', 'approved', 'rejected', 'suspended', 'resubmission_requested')
    NOT NULL DEFAULT 'pending',
  MODIFY COLUMN `registration_source`
    ENUM('cli_verified', 'platform_admin_verified', 'office_admin_verified', 'portal_officer_registration')
    NOT NULL DEFAULT 'portal_officer_registration',
  ADD COLUMN IF NOT EXISTS `is_office_admin` TINYINT(1) NOT NULL DEFAULT 0 AFTER `role`,
  ADD COLUMN IF NOT EXISTS `resubmission_reason` VARCHAR(255) NULL AFTER `rejection_reason`,
  ADD COLUMN IF NOT EXISTS `resubmission_requested_at` TIMESTAMP NULL AFTER `resubmission_reason`,
  ADD COLUMN IF NOT EXISTS `reviewed_by_platform_user_id` INT NULL AFTER `approved_by_user_id`;

-- Promote existing earliest approved officer per office as Office Verification Admin if none assigned yet
UPDATE `rto_users` ru
JOIN (
  SELECT MIN(id) AS first_id, `rto_office_id`
  FROM `rto_users`
  WHERE `approval_status` = 'approved'
  GROUP BY `rto_office_id`
) first_approved ON ru.id = first_approved.first_id
LEFT JOIN (
  SELECT `rto_office_id`, COUNT(*) AS admin_cnt
  FROM `rto_users`
  WHERE `approval_status` = 'approved' AND `is_office_admin` = 1
  GROUP BY `rto_office_id`
) existing_admins ON ru.`rto_office_id` = existing_admins.`rto_office_id`
SET ru.`is_office_admin` = 1
WHERE COALESCE(existing_admins.admin_cnt, 0) = 0;

ALTER TABLE `rto_verification_documents`
  MODIFY COLUMN `verification_status`
    ENUM('pending', 'verified', 'rejected', 'resubmission_requested')
    NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS `review_notes` VARCHAR(255) NULL AFTER `rejection_reason`;

-- ---------------------------------------------------------------
-- 5. Extended Driver Profile Contact / Address Fields (Issue 3)
-- ---------------------------------------------------------------
ALTER TABLE `drivers`
  ADD COLUMN IF NOT EXISTS `address` VARCHAR(255) NULL AFTER `service_area`,
  ADD COLUMN IF NOT EXISTS `city` VARCHAR(100) NULL AFTER `address`,
  ADD COLUMN IF NOT EXISTS `pincode` VARCHAR(20) NULL AFTER `city`,
  ADD COLUMN IF NOT EXISTS `emergency_contact_name` VARCHAR(120) NULL AFTER `pincode`,
  ADD COLUMN IF NOT EXISTS `emergency_contact_phone` VARCHAR(20) NULL AFTER `emergency_contact_name`,
  ADD COLUMN IF NOT EXISTS `emergency_contact_relation` VARCHAR(60) NULL AFTER `emergency_contact_phone`;

SELECT 'Phase 7 Platform Admin, Multi-Role & Profile migration completed safely.' AS migration_status;
