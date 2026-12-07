-- =============================================================
-- PATTRACK PHASE 1 (v2) — ADDITIVE DATABASE MIGRATION
-- Safe: adds columns and indexes only. Preserves all existing data.
-- =============================================================

USE `pattrack_db`;

-- 1. Preserve client offline creation timestamp separately from server receipt time
ALTER TABLE `emergency_requests`
  ADD COLUMN IF NOT EXISTS `offline_queued_at` TIMESTAMP NULL AFTER `is_offline_queued`;

-- 2. Index for database-backed radius expansion scheduler
ALTER TABLE `emergency_requests`
  ADD INDEX IF NOT EXISTS `idx_emergency_dispatch` (`status`, `next_expansion_at`);

-- 3. Ensure new driver_documents rows default to 'pending' (does not alter existing rows)
ALTER TABLE `driver_documents`
  MODIFY COLUMN `verification_status`
    ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'pending';

-- 4. Track who last modified driver verification status for auditability
ALTER TABLE `drivers`
  ADD COLUMN IF NOT EXISTS `verified_by_user_id` INT NULL AFTER `verification_status`,
  ADD COLUMN IF NOT EXISTS `verified_at` TIMESTAMP NULL AFTER `verified_by_user_id`;

SELECT 'Phase 1 v2 migration completed successfully.' AS migration_status;
