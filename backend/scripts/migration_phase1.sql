-- =============================================================
-- PATTRACK PHASE 1 — ADDITIVE DATABASE MIGRATION
-- Run against: pattrack_db
-- Safe: adds columns and tables only. Does NOT drop anything.
-- =============================================================

USE `pattrack_db`;

-- ---------------------------------------------------------------
-- A. Add idempotency_key to emergency_requests
--    Used to prevent duplicate SOS creation from offline queue.
-- ---------------------------------------------------------------
ALTER TABLE `emergency_requests`
  ADD COLUMN IF NOT EXISTS `idempotency_key` VARCHAR(64) NULL,
  ADD COLUMN IF NOT EXISTS `is_offline_queued` TINYINT(1) NOT NULL DEFAULT 0,
  ADD UNIQUE INDEX IF NOT EXISTS `idx_emergency_idempotency` (`idempotency_key`);

-- ---------------------------------------------------------------
-- B. Add dispatch_stage tracking to emergency_requests
--    Persists radius expansion state across server restarts.
-- ---------------------------------------------------------------
ALTER TABLE `emergency_requests`
  ADD COLUMN IF NOT EXISTS `dispatch_stage` TINYINT(1) NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS `next_expansion_at` TIMESTAMP NULL,
  ADD COLUMN IF NOT EXISTS `dispatched_driver_ids` JSON NULL;

-- ---------------------------------------------------------------
-- C. Upgrade driver_documents table with:
--    - verified_by (who approved/rejected)
--    - rejection_reason
--    - file_name and file_size for metadata
-- ---------------------------------------------------------------
ALTER TABLE `driver_documents`
  ADD COLUMN IF NOT EXISTS `verified_by_user_id` INT NULL,
  ADD COLUMN IF NOT EXISTS `rejection_reason` VARCHAR(255) NULL,
  ADD COLUMN IF NOT EXISTS `file_name` VARCHAR(255) NULL,
  ADD COLUMN IF NOT EXISTS `file_size_bytes` INT NULL,
  ADD COLUMN IF NOT EXISTS `mime_type` VARCHAR(100) NULL,
  ADD COLUMN IF NOT EXISTS `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP;

-- Add FK for verified_by if users table exists (safe to fail on old schemas)
-- ALTER TABLE `driver_documents`
--   ADD CONSTRAINT `fk_docs_verifier` FOREIGN KEY (`verified_by_user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL;

-- ---------------------------------------------------------------
-- D. Add refresh_tokens table for Feature D (Secure Token Refresh)
--    Short-lived access tokens + rotating refresh tokens.
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `refresh_tokens` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL,
  `token_hash` VARCHAR(255) NOT NULL UNIQUE,
  `family_id` VARCHAR(64) NOT NULL,
  `is_revoked` TINYINT(1) NOT NULL DEFAULT 0,
  `expires_at` TIMESTAMP NOT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `revoked_at` TIMESTAMP NULL,
  `revoke_reason` VARCHAR(100) NULL,
  INDEX `idx_refresh_user` (`user_id`),
  INDEX `idx_refresh_family` (`family_id`),
  CONSTRAINT `fk_refresh_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ---------------------------------------------------------------
-- E. Update drivers table: change default verification_status
--    New drivers default to 'pending' — existing 'verified' rows
--    are not changed (additive only).
-- ---------------------------------------------------------------
-- NOTE: We only modify the column DEFAULT, not existing data.
ALTER TABLE `drivers`
  MODIFY COLUMN `verification_status`
    ENUM('pending', 'verified', 'rejected') NOT NULL DEFAULT 'pending';

-- ---------------------------------------------------------------
-- F. Create secure_uploads directory reference table
--    Tracks upload file paths without exposing them publicly.
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `secure_file_registry` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `original_name` VARCHAR(255) NOT NULL,
  `stored_name` VARCHAR(255) NOT NULL UNIQUE,
  `mime_type` VARCHAR(100) NOT NULL,
  `size_bytes` INT NOT NULL,
  `uploader_user_id` INT NOT NULL,
  `purpose` VARCHAR(80) NOT NULL DEFAULT 'driver_document',
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT `fk_secfile_user` FOREIGN KEY (`uploader_user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

SELECT 'Phase 1 migration completed successfully.' AS migration_status;
