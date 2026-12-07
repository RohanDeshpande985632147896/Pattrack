-- Database Schema for Emergency Ambulance & Patient Assistance System (Pattrack)
CREATE DATABASE IF NOT EXISTS `pattrack_db` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
USE `pattrack_db`;

-- 1. Users Table
CREATE TABLE IF NOT EXISTS `users` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `email` VARCHAR(150) NOT NULL UNIQUE,
  `phone` VARCHAR(20) NOT NULL UNIQUE,
  `password_hash` VARCHAR(255) NOT NULL,
  `role` ENUM('patient', 'driver', 'admin') NOT NULL DEFAULT 'patient',
  `fcm_token` VARCHAR(255) NULL,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_users_role` (`role`),
  INDEX `idx_users_phone` (`phone`)
) ENGINE=InnoDB;

-- 2. Patients Table
CREATE TABLE IF NOT EXISTS `patients` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL UNIQUE,
  `full_name` VARCHAR(120) NOT NULL,
  `dob` DATE NOT NULL,
  `age` INT NOT NULL,
  `gender` ENUM('Male', 'Female', 'Other') NOT NULL,
  `blood_group` VARCHAR(10) NOT NULL,
  `profile_photo` VARCHAR(500) NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `fk_patients_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- 3. Emergency Contacts Table
CREATE TABLE IF NOT EXISTS `emergency_contacts` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `patient_id` INT NOT NULL,
  `full_name` VARCHAR(120) NOT NULL,
  `relationship` VARCHAR(60) NOT NULL,
  `phone_number` VARCHAR(20) NOT NULL,
  `alt_phone_number` VARCHAR(20) NULL,
  `email` VARCHAR(150) NULL,
  `is_primary` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_contacts_patient` (`patient_id`),
  CONSTRAINT `fk_contacts_patient` FOREIGN KEY (`patient_id`) REFERENCES `patients` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- 4. Medical Records Table
CREATE TABLE IF NOT EXISTS `medical_records` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `patient_id` INT NOT NULL UNIQUE,
  `blood_group` VARCHAR(10) NOT NULL,
  `allergies` TEXT NULL,
  `existing_conditions` TEXT NULL,
  `current_medications` TEXT NULL,
  `previous_surgeries` TEXT NULL,
  `important_history` TEXT NULL,
  `special_instructions` TEXT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `fk_medical_patient` FOREIGN KEY (`patient_id`) REFERENCES `patients` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- 5. Patient Addresses Table (Permanent / Saved Fallback Address)
CREATE TABLE IF NOT EXISTS `patient_addresses` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `patient_id` INT NOT NULL,
  `house_flat` VARCHAR(100) NOT NULL,
  `street` VARCHAR(150) NOT NULL,
  `area` VARCHAR(150) NOT NULL,
  `city` VARCHAR(100) NOT NULL,
  `state` VARCHAR(100) NOT NULL,
  `pincode` VARCHAR(20) NOT NULL,
  `landmark` VARCHAR(150) NULL,
  `latitude` DECIMAL(10, 8) NULL,
  `longitude` DECIMAL(11, 8) NULL,
  `is_permanent` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_addresses_patient` (`patient_id`),
  CONSTRAINT `fk_addresses_patient` FOREIGN KEY (`patient_id`) REFERENCES `patients` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- 6. Drivers Table
CREATE TABLE IF NOT EXISTS `drivers` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL UNIQUE,
  `full_name` VARCHAR(120) NOT NULL,
  `phone_number` VARCHAR(20) NOT NULL,
  `email` VARCHAR(150) NOT NULL,
  `profile_photo` VARCHAR(500) NULL,
  `driving_license_no` VARCHAR(50) NOT NULL,
  `service_area` VARCHAR(120) NOT NULL,
  `verification_status` ENUM('pending', 'verified', 'rejected') NOT NULL DEFAULT 'verified',
  `is_online` TINYINT(1) NOT NULL DEFAULT 0,
  `current_latitude` DECIMAL(10, 8) NULL,
  `current_longitude` DECIMAL(11, 8) NULL,
  `last_location_update` TIMESTAMP NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_drivers_online_status` (`is_online`, `verification_status`),
  INDEX `idx_drivers_location` (`current_latitude`, `current_longitude`),
  CONSTRAINT `fk_drivers_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- 7. Ambulances Table
CREATE TABLE IF NOT EXISTS `ambulances` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `driver_id` INT NOT NULL UNIQUE,
  `registration_number` VARCHAR(50) NOT NULL UNIQUE,
  `ambulance_type` ENUM('Basic Life Support (BLS)', 'Advanced Life Support (ALS)', 'Patient Transport', 'Neonatal Intensive Care') NOT NULL DEFAULT 'Basic Life Support (BLS)',
  `identification_details` VARCHAR(255) NULL,
  `equipment_details` TEXT NULL,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `fk_ambulances_driver` FOREIGN KEY (`driver_id`) REFERENCES `drivers` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- 8. Driver Documents Table
CREATE TABLE IF NOT EXISTS `driver_documents` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `driver_id` INT NOT NULL,
  `document_type` VARCHAR(80) NOT NULL,
  `document_url` VARCHAR(500) NOT NULL,
  `verification_status` ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'approved',
  `verified_at` TIMESTAMP NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_docs_driver` (`driver_id`),
  CONSTRAINT `fk_docs_driver` FOREIGN KEY (`driver_id`) REFERENCES `drivers` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- 9. Emergency Requests Table
CREATE TABLE IF NOT EXISTS `emergency_requests` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `request_code` VARCHAR(32) NOT NULL UNIQUE,
  `patient_id` INT NOT NULL,
  `assigned_driver_id` INT NULL,
  `status` ENUM('pending', 'searching', 'accepted', 'arrived', 'picked_up', 'hospital_selected', 'completed', 'cancelled') NOT NULL DEFAULT 'searching',
  `pickup_latitude` DECIMAL(10, 8) NOT NULL,
  `pickup_longitude` DECIMAL(11, 8) NOT NULL,
  `pickup_address` VARCHAR(255) NULL,
  `accuracy_meters` DECIMAL(8, 2) NULL,
  `timestamp_captured` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `search_radius_km` DECIMAL(5, 2) NOT NULL DEFAULT 5.0,
  `accepted_at` TIMESTAMP NULL,
  `arrived_at` TIMESTAMP NULL,
  `picked_up_at` TIMESTAMP NULL,
  `completed_at` TIMESTAMP NULL,
  `cancellation_reason` VARCHAR(255) NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX `idx_requests_status` (`status`),
  INDEX `idx_requests_patient` (`patient_id`),
  INDEX `idx_requests_driver` (`assigned_driver_id`),
  CONSTRAINT `fk_requests_patient` FOREIGN KEY (`patient_id`) REFERENCES `patients` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_requests_driver` FOREIGN KEY (`assigned_driver_id`) REFERENCES `drivers` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB;

-- 10. Driver Current Locations Table
CREATE TABLE IF NOT EXISTS `driver_locations` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `driver_id` INT NOT NULL UNIQUE,
  `latitude` DECIMAL(10, 8) NOT NULL,
  `longitude` DECIMAL(11, 8) NOT NULL,
  `heading` DECIMAL(6, 2) DEFAULT 0.0,
  `speed` DECIMAL(6, 2) DEFAULT 0.0,
  `accuracy` DECIMAL(8, 2) DEFAULT 0.0,
  `updated_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT `fk_driverloc_driver` FOREIGN KEY (`driver_id`) REFERENCES `drivers` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- 11. Location History Table (Tracking breadcrumbs during emergency)
CREATE TABLE IF NOT EXISTS `location_history` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `emergency_request_id` INT NOT NULL,
  `driver_id` INT NOT NULL,
  `latitude` DECIMAL(10, 8) NOT NULL,
  `longitude` DECIMAL(11, 8) NOT NULL,
  `timestamp` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_history_request` (`emergency_request_id`),
  CONSTRAINT `fk_history_request` FOREIGN KEY (`emergency_request_id`) REFERENCES `emergency_requests` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_history_driver` FOREIGN KEY (`driver_id`) REFERENCES `drivers` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- 12. Hospitals Table
CREATE TABLE IF NOT EXISTS `hospitals` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `name` VARCHAR(150) NOT NULL,
  `address` VARCHAR(255) NOT NULL,
  `latitude` DECIMAL(10, 8) NOT NULL,
  `longitude` DECIMAL(11, 8) NOT NULL,
  `contact_number` VARCHAR(20) NOT NULL,
  `emergency_helpline` VARCHAR(20) NOT NULL,
  `trauma_level` ENUM('Level 1', 'Level 2', 'Level 3', 'General') NOT NULL DEFAULT 'Level 1',
  `has_icu` TINYINT(1) NOT NULL DEFAULT 1,
  `has_cardiac` TINYINT(1) NOT NULL DEFAULT 1,
  `has_burn_unit` TINYINT(1) NOT NULL DEFAULT 0,
  `has_pediatric` TINYINT(1) NOT NULL DEFAULT 1,
  `is_active` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- 13. Trip History Table
CREATE TABLE IF NOT EXISTS `trip_history` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `emergency_request_id` INT NOT NULL UNIQUE,
  `patient_id` INT NOT NULL,
  `driver_id` INT NOT NULL,
  `hospital_id` INT NULL,
  `pickup_time` TIMESTAMP NULL,
  `arrival_time` TIMESTAMP NULL,
  `destination_arrival_time` TIMESTAMP NULL,
  `total_distance_km` DECIMAL(8, 2) DEFAULT 0.0,
  `status` VARCHAR(50) NOT NULL DEFAULT 'completed',
  `notes` TEXT NULL,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT `fk_triphistory_request` FOREIGN KEY (`emergency_request_id`) REFERENCES `emergency_requests` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_triphistory_patient` FOREIGN KEY (`patient_id`) REFERENCES `patients` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_triphistory_driver` FOREIGN KEY (`driver_id`) REFERENCES `drivers` (`id`) ON DELETE RESTRICT,
  CONSTRAINT `fk_triphistory_hospital` FOREIGN KEY (`hospital_id`) REFERENCES `hospitals` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB;

-- 14. Notifications Table
CREATE TABLE IF NOT EXISTS `notifications` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `user_id` INT NOT NULL,
  `title` VARCHAR(150) NOT NULL,
  `body` TEXT NOT NULL,
  `notification_type` VARCHAR(50) NOT NULL,
  `data_payload` JSON NULL,
  `is_read` TINYINT(1) NOT NULL DEFAULT 0,
  `created_at` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_notifications_user` (`user_id`, `is_read`),
  CONSTRAINT `fk_notifications_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB;

-- 15. Request Status History Table
CREATE TABLE IF NOT EXISTS `request_status_history` (
  `id` INT AUTO_INCREMENT PRIMARY KEY,
  `emergency_request_id` INT NOT NULL,
  `old_status` VARCHAR(50) NULL,
  `new_status` VARCHAR(50) NOT NULL,
  `changed_by_user_id` INT NULL,
  `notes` VARCHAR(255) NULL,
  `timestamp` TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX `idx_statushistory_request` (`emergency_request_id`),
  CONSTRAINT `fk_statushistory_request` FOREIGN KEY (`emergency_request_id`) REFERENCES `emergency_requests` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_statushistory_user` FOREIGN KEY (`changed_by_user_id`) REFERENCES `users` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB;
