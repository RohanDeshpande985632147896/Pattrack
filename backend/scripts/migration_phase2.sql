-- =============================================================
-- PATTRACK PHASE 2 — ADDITIVE END-TO-END DATABASE MIGRATION
-- Target: pattrack_db (retargeted cleanly for pattrack_test_db)
-- Safe: strictly additive tables/columns/indexes/master seeds.
-- =============================================================

USE `pattrack_db`;

-- ---------------------------------------------------------------
-- 1. Expand users.role to support RTO portal hierarchy
-- ---------------------------------------------------------------
ALTER TABLE `users`
  MODIFY COLUMN `role`
    ENUM('patient', 'driver', 'admin', 'rto_super_admin', 'rto_admin', 'rto_staff')
    NOT NULL DEFAULT 'patient';

-- ---------------------------------------------------------------
-- 2. Consent metadata for saved patient fallback address coords
-- ---------------------------------------------------------------
ALTER TABLE `patient_addresses`
  ADD COLUMN IF NOT EXISTS `coordinates_consent` TINYINT(1) NOT NULL DEFAULT 0 AFTER `longitude`,
  ADD COLUMN IF NOT EXISTS `coordinates_source` VARCHAR(40) NULL AFTER `coordinates_consent`;

-- ---------------------------------------------------------------
-- 3. Verified RTO Master Registry
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `rto_offices` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `rto_code` VARCHAR(20) NOT NULL UNIQUE,
  `office_name` VARCHAR(150) NOT NULL,
  `city` VARCHAR(100) NOT NULL,
  `district` VARCHAR(100) NULL,
  `state` VARCHAR(100) NOT NULL DEFAULT 'Maharashtra',
  `address` VARCHAR(255) NOT NULL,
  `contact_phone` VARCHAR(30) NULL,
  `official_email` VARCHAR(150) NULL,
  `latitude` DECIMAL(10, 8) NULL,
  `longitude` DECIMAL(11, 8) NULL,
  `is_verified` TINYINT(1) NOT NULL DEFAULT 1,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_rto_active` (`is_active`, `is_verified`)
) ENGINE=InnoDB;

INSERT IGNORE INTO `rto_offices`
  (`rto_code`, `office_name`, `city`, `district`, `state`, `address`, `latitude`, `longitude`, `is_verified`, `is_active`)
VALUES
  ('MH-01', 'Mumbai South (Tardeo) RTO', 'Mumbai', 'Mumbai City', 'Maharashtra', 'Regional Transport Office, Tardeo, Mumbai, Maharashtra', 18.9690, 72.8140, 1, 1),
  ('MH-02', 'Mumbai West (Andheri) RTO', 'Mumbai', 'Mumbai Suburban', 'Maharashtra', 'Regional Transport Office, Andheri West, Mumbai, Maharashtra', 19.1363, 72.8277, 1, 1),
  ('MH-03', 'Mumbai East (Wadala) RTO', 'Mumbai', 'Mumbai Suburban', 'Maharashtra', 'Regional Transport Office, Wadala Truck Terminal, Mumbai, Maharashtra', 19.0176, 72.8740, 1, 1),
  ('MH-04', 'Thane RTO', 'Thane', 'Thane', 'Maharashtra', 'Regional Transport Office, Kopri, Thane East, Maharashtra', 19.1905, 72.9781, 1, 1),
  ('MH-05', 'Kalyan RTO', 'Kalyan', 'Thane', 'Maharashtra', 'Regional Transport Office, Kalyan West, Thane District, Maharashtra', 19.2403, 73.1305, 1, 1),
  ('MH-43', 'Vashi (Navi Mumbai) RTO', 'Navi Mumbai', 'Thane', 'Maharashtra', 'Regional Transport Office, Sector 19B, APMC Market, Vashi, Navi Mumbai', 19.0748, 73.0054, 1, 1),
  ('MH-46', 'Panvel (Raigad) RTO', 'Panvel', 'Raigad', 'Maharashtra', 'Regional Transport Office, Panvel, Navi Mumbai, Maharashtra', 18.9894, 73.1175, 1, 1),
  ('MH-47', 'Mumbai North (Borivali) RTO', 'Mumbai', 'Mumbai Suburban', 'Maharashtra', 'Regional Transport Office, Dahisar/Borivali West, Mumbai, Maharashtra', 19.2437, 72.8558, 1, 1),
  ('MH-48', 'Vasai-Virar RTO', 'Virar', 'Palghar', 'Maharashtra', 'Regional Transport Office, Vasai-Virar, Palghar, Maharashtra', 19.4564, 72.7925, 1, 1);

-- ---------------------------------------------------------------
-- 4. RTO Portal User Accounts & Approval Workflow
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `rto_users` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL UNIQUE,
  `rto_office_id` INT NULL,
  `full_name` VARCHAR(120) NOT NULL,
  `designation` VARCHAR(100) NOT NULL DEFAULT 'RTO Duty Officer',
  `badge_number` VARCHAR(60) NULL,
  `role` ENUM('rto_super_admin', 'rto_admin', 'rto_staff') NOT NULL DEFAULT 'rto_staff',
  `approval_status` ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'pending',
  `approved_by_user_id` INT NULL,
  `approved_at` TIMESTAMP NULL,
  `rejection_reason` VARCHAR(255) NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_rto_users_office_status` (`rto_office_id`, `approval_status`),
  CONSTRAINT `fk_rto_users_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_rto_users_office` FOREIGN KEY (`rto_office_id`) REFERENCES `rto_offices` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB;

-- ---------------------------------------------------------------
-- 5. Driver -> RTO Linkage & Assignment History
-- ---------------------------------------------------------------
ALTER TABLE `drivers`
  ADD COLUMN IF NOT EXISTS `rto_office_id` INT NULL AFTER `service_area`,
  ADD INDEX IF NOT EXISTS `idx_drivers_rto` (`rto_office_id`);

CREATE TABLE IF NOT EXISTS `driver_rto_assignments` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `driver_id` INT NOT NULL,
  `rto_office_id` INT NOT NULL,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `assigned_by_user_id` INT NULL,
  `notes` VARCHAR(255) NULL,
  `assigned_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_dra_driver_active` (`driver_id`, `is_active`),
  INDEX `idx_dra_rto_active` (`rto_office_id`, `is_active`),
  CONSTRAINT `fk_dra_driver` FOREIGN KEY (`driver_id`) REFERENCES `drivers` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_dra_office` FOREIGN KEY (`rto_office_id`) REFERENCES `rto_offices` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB;

-- Backfill rto_office_id for any pre-existing drivers based on vehicle registration prefix (safe, non-destructive)
UPDATE `drivers` d
LEFT JOIN `ambulances` a ON d.id = a.driver_id
LEFT JOIN `rto_offices` r_match ON r_match.rto_code = UPPER(SUBSTRING_INDEX(a.registration_number, '-', 2))
LEFT JOIN `rto_offices` r_default ON r_default.rto_code = 'MH-01'
SET d.rto_office_id = COALESCE(r_match.id, r_default.id)
WHERE d.rto_office_id IS NULL;

INSERT INTO `driver_rto_assignments` (`driver_id`, `rto_office_id`, `is_active`, `notes`)
SELECT d.id, d.rto_office_id, 1, 'Backfilled from registration prefix during Phase 2 migration'
FROM `drivers` d
WHERE d.rto_office_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM `driver_rto_assignments` dra WHERE dra.driver_id = d.id AND dra.is_active = 1
  );

-- ---------------------------------------------------------------
-- 6. Hospitals Verification & External Provider Metadata
-- ---------------------------------------------------------------
ALTER TABLE `hospitals`
  ADD COLUMN IF NOT EXISTS `is_verified` TINYINT(1) NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS `facilities_verified` TINYINT(1) NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS `data_source` ENUM('verified_registry', 'openstreetmap', 'google_places', 'manual') NOT NULL DEFAULT 'verified_registry',
  ADD COLUMN IF NOT EXISTS `external_place_id` VARCHAR(191) NULL,
  ADD COLUMN IF NOT EXISTS `city` VARCHAR(100) NULL,
  ADD UNIQUE INDEX IF NOT EXISTS `idx_hospitals_ext_place` (`external_place_id`),
  ADD INDEX IF NOT EXISTS `idx_hospitals_location` (`is_active`, `latitude`, `longitude`);

-- ---------------------------------------------------------------
-- 7. Emergency Requests Hospital & RTO Linkage
-- ---------------------------------------------------------------
ALTER TABLE `emergency_requests`
  ADD COLUMN IF NOT EXISTS `selected_hospital_id` INT NULL AFTER `assigned_driver_id`,
  ADD COLUMN IF NOT EXISTS `assigned_rto_office_id` INT NULL AFTER `selected_hospital_id`,
  ADD COLUMN IF NOT EXISTS `hospital_selected_at` TIMESTAMP NULL AFTER `picked_up_at`,
  ADD INDEX IF NOT EXISTS `idx_requests_rto_status` (`assigned_rto_office_id`, `status`);

-- ---------------------------------------------------------------
-- 8. Persisted Emergency Routes (Pickup -> Hospital)
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `emergency_routes` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `emergency_request_id` INT NOT NULL UNIQUE,
  `hospital_id` INT NULL,
  `origin_latitude` DECIMAL(10, 8) NOT NULL,
  `origin_longitude` DECIMAL(11, 8) NOT NULL,
  `destination_latitude` DECIMAL(10, 8) NOT NULL,
  `destination_longitude` DECIMAL(11, 8) NOT NULL,
  `route_provider` VARCHAR(50) NOT NULL,
  `route_geometry` LONGTEXT NULL,
  `route_summary` VARCHAR(255) NULL,
  `distance_km` DECIMAL(8, 2) NULL,
  `duration_seconds` INT NULL,
  `is_road_route` TINYINT(1) NOT NULL DEFAULT 0,
  `is_traffic_aware` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `fk_routes_emergency` FOREIGN KEY (`emergency_request_id`) REFERENCES `emergency_requests` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_routes_hospital` FOREIGN KEY (`hospital_id`) REFERENCES `hospitals` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB;

-- ---------------------------------------------------------------
-- 9. Auditable Road Clearance Requests (Strict Single-RTO Scope)
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `road_clearance_requests` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `emergency_request_id` INT NOT NULL,
  `rto_office_id` INT NOT NULL,
  `driver_id` INT NOT NULL,
  `hospital_id` INT NOT NULL,
  `idempotency_key` VARCHAR(100) NOT NULL UNIQUE,
  `pickup_latitude` DECIMAL(10, 8) NOT NULL,
  `pickup_longitude` DECIMAL(11, 8) NOT NULL,
  `hospital_latitude` DECIMAL(10, 8) NOT NULL,
  `hospital_longitude` DECIMAL(11, 8) NOT NULL,
  `ambulance_latitude` DECIMAL(10, 8) NULL,
  `ambulance_longitude` DECIMAL(11, 8) NULL,
  `route_distance_km` DECIMAL(8, 2) NULL,
  `route_eta_seconds` INT NULL,
  `emergency_status` VARCHAR(50) NOT NULL,
  `clearance_status` ENUM('received', 'acknowledged', 'in_progress', 'action_reported', 'closed') NOT NULL DEFAULT 'received',
  `acknowledged_by_rto_user_id` INT NULL,
  `acknowledged_at` TIMESTAMP NULL,
  `action_notes` TEXT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE INDEX `idx_clearance_em_rto` (`emergency_request_id`, `rto_office_id`),
  INDEX `idx_clearance_rto_status` (`rto_office_id`, `clearance_status`, `updated_at`),
  CONSTRAINT `fk_clearance_emergency` FOREIGN KEY (`emergency_request_id`) REFERENCES `emergency_requests` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_clearance_rto` FOREIGN KEY (`rto_office_id`) REFERENCES `rto_offices` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_clearance_driver` FOREIGN KEY (`driver_id`) REFERENCES `drivers` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_clearance_hospital` FOREIGN KEY (`hospital_id`) REFERENCES `hospitals` (`id`) ON DELETE RESTRICT
) ENGINE=InnoDB;

-- ---------------------------------------------------------------
-- 10. Reliable RTO Notification Outbox (Persisted + Retried)
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `rto_notifications` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `road_clearance_request_id` INT NOT NULL,
  `emergency_request_id` INT NOT NULL,
  `rto_office_id` INT NOT NULL,
  `idempotency_key` VARCHAR(100) NOT NULL UNIQUE,
  `event_type` VARCHAR(60) NOT NULL DEFAULT 'emergency_route_dispatch',
  `payload` JSON NOT NULL,
  `delivery_status` ENUM('pending', 'delivered', 'acknowledged', 'failed') NOT NULL DEFAULT 'pending',
  `retry_count` INT NOT NULL DEFAULT 0,
  `last_error` VARCHAR(255) NULL,
  `next_retry_at` TIMESTAMP NULL,
  `delivered_at` TIMESTAMP NULL,
  `acknowledged_at` TIMESTAMP NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_rto_notif_retry` (`delivery_status`, `next_retry_at`),
  INDEX `idx_rto_notif_office` (`rto_office_id`, `created_at`),
  CONSTRAINT `fk_rtonotif_clearance` FOREIGN KEY (`road_clearance_request_id`) REFERENCES `road_clearance_requests` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_rtonotif_emergency` FOREIGN KEY (`emergency_request_id`) REFERENCES `emergency_requests` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_rtonotif_office` FOREIGN KEY (`rto_office_id`) REFERENCES `rto_offices` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ---------------------------------------------------------------
-- 11. RTO Access & Audit Logs
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `rto_access_logs` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `rto_office_id` INT NULL,
  `rto_user_id` INT NULL,
  `user_id` INT NULL,
  `action` VARCHAR(100) NOT NULL,
  `target_type` VARCHAR(50) NULL,
  `target_id` INT NULL,
  `authorized` TINYINT(1) NOT NULL DEFAULT 1,
  `details` TEXT NULL,
  `ip_address` VARCHAR(64) NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_rto_logs_office_time` (`rto_office_id`, `created_at`),
  INDEX `idx_rto_logs_auth` (`authorized`, `created_at`)
) ENGINE=InnoDB;

-- ---------------------------------------------------------------
-- 12. Live Ambulance Telemetry Snapshots
-- ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS `ambulance_live_tracking` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `emergency_request_id` INT NOT NULL UNIQUE,
  `driver_id` INT NOT NULL,
  `latitude` DECIMAL(10, 8) NOT NULL,
  `longitude` DECIMAL(11, 8) NOT NULL,
  `heading` DECIMAL(6, 2) NOT NULL DEFAULT 0.0,
  `speed` DECIMAL(6, 2) NOT NULL DEFAULT 0.0,
  `accuracy_meters` DECIMAL(8, 2) NOT NULL DEFAULT 0.0,
  `connection_state` ENUM('live', 'stale', 'disconnected') NOT NULL DEFAULT 'live',
  `captured_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_alt_driver` (`driver_id`),
  CONSTRAINT `fk_alt_emergency` FOREIGN KEY (`emergency_request_id`) REFERENCES `emergency_requests` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_alt_driver` FOREIGN KEY (`driver_id`) REFERENCES `drivers` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

SELECT 'Phase 2 migration completed successfully.' AS migration_status;
