-- =============================================================
-- ROLLBACK FOR PATTRACK PHASE 7 MIGRATION
-- Safely reverts Phase 7 structural additions while preserving
-- pre-existing patients, drivers, RTO accounts, and emergencies.
-- =============================================================

USE `pattrack_db`;

DROP TABLE IF EXISTS `platform_admins`;
DROP TABLE IF EXISTS `user_roles`;

ALTER TABLE `drivers`
  DROP COLUMN IF EXISTS `emergency_contact_relation`,
  DROP COLUMN IF EXISTS `emergency_contact_phone`,
  DROP COLUMN IF EXISTS `emergency_contact_name`,
  DROP COLUMN IF EXISTS `pincode`,
  DROP COLUMN IF EXISTS `city`,
  DROP COLUMN IF EXISTS `address`;

UPDATE `rto_verification_documents`
SET `verification_status` = 'pending'
WHERE `verification_status` = 'resubmission_requested';

ALTER TABLE `rto_verification_documents`
  DROP COLUMN IF EXISTS `review_notes`,
  MODIFY COLUMN `verification_status`
    ENUM('pending', 'verified', 'rejected')
    NOT NULL DEFAULT 'pending';

UPDATE `rto_users`
SET `approval_status` = 'pending'
WHERE `approval_status` = 'resubmission_requested';

UPDATE `rto_users`
SET `registration_source` = CASE
  WHEN `registration_source` IN ('cli_verified', 'platform_admin_verified', 'office_admin_verified') THEN 'cli_verified'
  ELSE 'portal_officer_registration'
END;

ALTER TABLE `rto_users`
  DROP COLUMN IF EXISTS `reviewed_by_platform_user_id`,
  DROP COLUMN IF EXISTS `resubmission_requested_at`,
  DROP COLUMN IF EXISTS `resubmission_reason`,
  DROP COLUMN IF EXISTS `is_office_admin`,
  MODIFY COLUMN `approval_status`
    ENUM('pending', 'approved', 'rejected', 'suspended')
    NOT NULL DEFAULT 'pending',
  MODIFY COLUMN `registration_source`
    ENUM('cli_verified', 'portal_officer_registration')
    NOT NULL DEFAULT 'portal_officer_registration';

DELETE FROM `users` WHERE `role` = 'platform_admin';

ALTER TABLE `users`
  DROP COLUMN IF EXISTS `token_invalid_before`,
  MODIFY COLUMN `role`
    ENUM('patient', 'driver', 'admin', 'rto_officer')
    NOT NULL DEFAULT 'patient';

SELECT 'Phase 7 rollback completed safely.' AS rollback_status;
