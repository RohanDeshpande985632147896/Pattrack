-- =============================================================
-- PATTRACK PHASE 3 — ADDITIVE RTO ACCOUNT RECOVERY MIGRATION
-- Target: pattrack_db (and pattrack_test_db)
-- Safe: adds password_reset_tokens table only; preserves all data.
-- =============================================================

USE `pattrack_db`;

CREATE TABLE IF NOT EXISTS `password_reset_tokens` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL,
  `token_hash` VARCHAR(128) NOT NULL UNIQUE,
  `otp_salt` VARCHAR(32) NULL,
  `otp_hash` VARCHAR(128) NULL,
  `failed_attempts` INT NOT NULL DEFAULT 0,
  `expires_at` TIMESTAMP NOT NULL,
  `used_at` TIMESTAMP NULL,
  `revoked_at` TIMESTAMP NULL,
  `request_ip` VARCHAR(64) NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_prt_user_active` (`user_id`, `used_at`, `revoked_at`, `expires_at`),
  INDEX `idx_prt_expires` (`expires_at`),
  CONSTRAINT `fk_prt_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

SELECT 'Phase 3 RTO recovery migration completed successfully.' AS migration_status;
