-- ============================================================================
-- PATTRACK — FRESH POSTGRESQL + POSTGIS SCHEMA (SUPABASE AUTHORITATIVE DB)
-- ============================================================================
-- Target Platform : Supabase PostgreSQL 15+ with PostGIS & CITEXT
-- Migration Scope : Clean structural rebuild (NO old MySQL user data import)
-- Coverage        : All 31 MySQL functional equivalents + expanded Phase 2
--                   auth audit, consent, verification history, dispatch log,
--                   and Supabase private storage metadata tables.
-- Note            : Keep legacy MySQL `pattrack_db` completely untouched.
-- ============================================================================

CREATE SCHEMA IF NOT EXISTS extensions;
SET search_path TO public, extensions;

CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS postgis WITH SCHEMA extensions;

-- ----------------------------------------------------------------------------
-- 1. Idempotent PostgreSQL Enum Types
-- ----------------------------------------------------------------------------
DO $$ BEGIN
  CREATE TYPE app_role AS ENUM ('patient', 'driver', 'admin', 'rto_officer', 'platform_admin');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE gender_type AS ENUM ('Male', 'Female', 'Other');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE ambulance_type_enum AS ENUM (
    'Basic Life Support (BLS)',
    'Advanced Life Support (ALS)',
    'Patient Transport',
    'Neonatal Intensive Care'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE driver_verification_status AS ENUM ('pending', 'verified', 'rejected');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE driver_document_status AS ENUM ('pending', 'approved', 'rejected');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE rto_approval_status AS ENUM (
    'pending',
    'approved',
    'rejected',
    'suspended',
    'resubmission_requested'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE rto_registration_source AS ENUM (
    'cli_verified',
    'platform_admin_verified',
    'office_admin_verified',
    'portal_officer_registration'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE rto_document_verification_status AS ENUM (
    'pending',
    'verified',
    'rejected',
    'resubmission_requested'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE platform_admin_source AS ENUM ('bootstrap_cli', 'portal_initial_setup');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE trauma_level_enum AS ENUM ('Level 1', 'Level 2', 'Level 3', 'General');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE hospital_data_source AS ENUM ('verified_registry', 'openstreetmap', 'google_places', 'manual');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE emergency_status_enum AS ENUM (
    'pending',
    'searching',
    'accepted',
    'arrived',
    'picked_up',
    'hospital_selected',
    'completed',
    'cancelled'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE jurisdiction_status_enum AS ENUM ('resolved', 'unassigned_needs_review');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE jurisdiction_confidence_enum AS ENUM ('high', 'medium', 'low');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE live_connection_state AS ENUM ('live', 'stale', 'disconnected');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE road_clearance_status_enum AS ENUM (
    'received',
    'acknowledged',
    'in_progress',
    'action_reported',
    'closed'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE rto_notification_delivery_status AS ENUM ('pending', 'delivered', 'acknowledged', 'failed');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ----------------------------------------------------------------------------
-- 2. Shared Trigger Functions (updated_at & PostGIS Geography Sync)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION fn_set_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, extensions, pg_catalog
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fn_sync_location_point()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, extensions, pg_catalog
AS $$
BEGIN
  IF NEW.latitude IS NOT NULL AND NEW.longitude IS NOT NULL THEN
    NEW.location = ST_SetSRID(ST_MakePoint(NEW.longitude::double precision, NEW.latitude::double precision), 4326)::geography;
  ELSE
    NEW.location = NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fn_sync_driver_current_point()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, extensions, pg_catalog
AS $$
BEGIN
  IF NEW.current_latitude IS NOT NULL AND NEW.current_longitude IS NOT NULL THEN
    NEW.location = ST_SetSRID(ST_MakePoint(NEW.current_longitude::double precision, NEW.current_latitude::double precision), 4326)::geography;
  ELSE
    NEW.location = NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fn_sync_center_point()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, extensions, pg_catalog
AS $$
BEGIN
  IF NEW.center_latitude IS NOT NULL AND NEW.center_longitude IS NOT NULL THEN
    NEW.center_location = ST_SetSRID(ST_MakePoint(NEW.center_longitude::double precision, NEW.center_latitude::double precision), 4326)::geography;
  ELSE
    NEW.center_location = NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION fn_sync_pickup_point()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public, extensions, pg_catalog
AS $$
BEGIN
  IF NEW.pickup_latitude IS NOT NULL AND NEW.pickup_longitude IS NOT NULL THEN
    NEW.pickup_location = ST_SetSRID(ST_MakePoint(NEW.pickup_longitude::double precision, NEW.pickup_latitude::double precision), 4326)::geography;
  ELSE
    NEW.pickup_location = NULL;
  END IF;
  RETURN NEW;
END;
$$;

-- ============================================================================
-- A. USER & AUTHENTICATION DOMAIN
-- ============================================================================
CREATE TABLE IF NOT EXISTS users (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  email CITEXT NOT NULL UNIQUE,
  phone VARCHAR(20) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role app_role NOT NULL DEFAULT 'patient',
  fcm_token VARCHAR(255),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  token_invalid_before TIMESTAMPTZ,
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);
DROP TRIGGER IF EXISTS trg_users_updated_at ON users;
CREATE TRIGGER trg_users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS user_roles (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role app_role NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  granted_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_role UNIQUE (user_id, role)
);
CREATE INDEX IF NOT EXISTS idx_user_roles_role ON user_roles (role, is_active);
DROP TRIGGER IF EXISTS trg_user_roles_updated_at ON user_roles;
CREATE TRIGGER trg_user_roles_updated_at BEFORE UPDATE ON user_roles FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

-- Note: Explicitly avoids MySQL's ON UPDATE CURRENT_TIMESTAMP hazard on expires_at
CREATE TABLE IF NOT EXISTS refresh_tokens (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash VARCHAR(255) NOT NULL UNIQUE,
  family_id VARCHAR(64) NOT NULL,
  is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoke_reason VARCHAR(100)
);
CREATE INDEX IF NOT EXISTS idx_refresh_user ON refresh_tokens (user_id);
CREATE INDEX IF NOT EXISTS idx_refresh_family ON refresh_tokens (family_id);

CREATE TABLE IF NOT EXISTS user_sessions (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  active_role app_role NOT NULL,
  refresh_family_id VARCHAR(64),
  device_platform VARCHAR(40),
  device_label VARCHAR(120),
  ip_address VARCHAR(64),
  is_revoked BOOLEAN NOT NULL DEFAULT FALSE,
  revoked_at TIMESTAMPTZ,
  revoke_reason VARCHAR(100),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id, is_revoked);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash VARCHAR(128) NOT NULL UNIQUE,
  otp_salt VARCHAR(32),
  otp_hash VARCHAR(128),
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  request_ip VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_prt_expires ON password_reset_tokens (expires_at);
CREATE INDEX IF NOT EXISTS idx_prt_user_active ON password_reset_tokens (user_id, used_at, revoked_at, expires_at);

CREATE TABLE IF NOT EXISTS auth_audit_logs (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  event_type VARCHAR(80) NOT NULL,
  target_role app_role,
  success BOOLEAN NOT NULL DEFAULT TRUE,
  ip_address VARCHAR(64),
  user_agent VARCHAR(255),
  details JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_auth_audit_user_time ON auth_audit_logs (user_id, created_at DESC);

-- ============================================================================
-- B. PATIENT DOMAIN
-- ============================================================================
CREATE TABLE IF NOT EXISTS patients (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  full_name VARCHAR(120) NOT NULL,
  dob DATE NOT NULL,
  age INTEGER NOT NULL CHECK (age >= 0 AND age <= 150),
  gender gender_type NOT NULL DEFAULT 'Other',
  blood_group VARCHAR(10) NOT NULL,
  profile_photo VARCHAR(500),
  photo_storage_bucket VARCHAR(100),
  photo_storage_path VARCHAR(500),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS trg_patients_updated_at ON patients;
CREATE TRIGGER trg_patients_updated_at BEFORE UPDATE ON patients FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS medical_records (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  patient_id INTEGER NOT NULL UNIQUE REFERENCES patients(id) ON DELETE CASCADE,
  blood_group VARCHAR(10) NOT NULL,
  allergies TEXT,
  existing_conditions TEXT,
  current_medications TEXT,
  previous_surgeries TEXT,
  important_history TEXT,
  special_instructions TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS trg_medical_records_updated_at ON medical_records;
CREATE TRIGGER trg_medical_records_updated_at BEFORE UPDATE ON medical_records FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS emergency_contacts (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  full_name VARCHAR(120) NOT NULL,
  relationship VARCHAR(60) NOT NULL,
  phone_number VARCHAR(20) NOT NULL,
  alt_phone_number VARCHAR(20),
  email VARCHAR(150),
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_contacts_patient ON emergency_contacts (patient_id);
DROP TRIGGER IF EXISTS trg_emergency_contacts_updated_at ON emergency_contacts;
CREATE TRIGGER trg_emergency_contacts_updated_at BEFORE UPDATE ON emergency_contacts FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS patient_addresses (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  label VARCHAR(60) DEFAULT 'Permanent Address',
  house_flat VARCHAR(100) NOT NULL,
  street VARCHAR(150) NOT NULL,
  area VARCHAR(150) NOT NULL DEFAULT '',
  city VARCHAR(100) NOT NULL,
  state VARCHAR(100) NOT NULL DEFAULT '',
  pincode VARCHAR(20) NOT NULL,
  landmark VARCHAR(150),
  latitude NUMERIC(10, 8),
  longitude NUMERIC(11, 8),
  location GEOGRAPHY(Point, 4326),
  coordinates_consent BOOLEAN NOT NULL DEFAULT FALSE,
  coordinates_source VARCHAR(40),
  is_permanent BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_addresses_patient ON patient_addresses (patient_id);
CREATE INDEX IF NOT EXISTS idx_addresses_location_gist ON patient_addresses USING GIST (location);
DROP TRIGGER IF EXISTS trg_patient_addresses_updated_at ON patient_addresses;
CREATE TRIGGER trg_patient_addresses_updated_at BEFORE UPDATE ON patient_addresses FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();
DROP TRIGGER IF EXISTS trg_patient_addresses_loc ON patient_addresses;
CREATE TRIGGER trg_patient_addresses_loc BEFORE INSERT OR UPDATE OF latitude, longitude ON patient_addresses FOR EACH ROW EXECUTE FUNCTION fn_sync_location_point();

CREATE TABLE IF NOT EXISTS patient_preferences (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  patient_id INTEGER NOT NULL UNIQUE REFERENCES patients(id) ON DELETE CASCADE,
  preferred_language VARCHAR(20) NOT NULL DEFAULT 'en',
  share_medical_card_on_sos BOOLEAN NOT NULL DEFAULT TRUE,
  notify_emergency_contacts_on_sos BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS trg_patient_preferences_updated_at ON patient_preferences;
CREATE TRIGGER trg_patient_preferences_updated_at BEFORE UPDATE ON patient_preferences FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS consent_records (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  patient_id INTEGER REFERENCES patients(id) ON DELETE CASCADE,
  consent_type VARCHAR(80) NOT NULL,
  granted BOOLEAN NOT NULL,
  policy_version VARCHAR(40) NOT NULL DEFAULT '1.0',
  ip_address VARCHAR(64),
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_consent_user ON consent_records (user_id, consent_type, granted_at DESC);

CREATE TABLE IF NOT EXISTS patient_documents (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE CASCADE,
  document_type VARCHAR(80) NOT NULL DEFAULT 'medical_record',
  storage_bucket VARCHAR(100) NOT NULL DEFAULT 'patient-documents',
  storage_path VARCHAR(500) NOT NULL,
  sha256_checksum VARCHAR(64),
  file_name VARCHAR(255) NOT NULL,
  file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes > 0),
  mime_type VARCHAR(100) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_patient_docs_patient ON patient_documents (patient_id, created_at DESC);
DROP TRIGGER IF EXISTS trg_patient_docs_updated_at ON patient_documents;
CREATE TRIGGER trg_patient_docs_updated_at BEFORE UPDATE ON patient_documents FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

-- ============================================================================
-- C. RTO OFFICES, JURISDICTIONS & GOVERNANCE DOMAIN
-- ============================================================================
CREATE TABLE IF NOT EXISTS rto_offices (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  rto_code VARCHAR(20) NOT NULL UNIQUE,
  office_name VARCHAR(150) NOT NULL,
  city VARCHAR(100) NOT NULL,
  district VARCHAR(100),
  state VARCHAR(100) NOT NULL DEFAULT 'Maharashtra',
  state_code VARCHAR(8),
  directory_source VARCHAR(120),
  directory_source_url VARCHAR(500),
  directory_verification_status VARCHAR(40),
  directory_last_checked_at TIMESTAMPTZ,
  address VARCHAR(255) NOT NULL,
  contact_phone VARCHAR(30),
  official_email VARCHAR(150),
  latitude NUMERIC(10, 8),
  longitude NUMERIC(11, 8),
  location GEOGRAPHY(Point, 4326),
  is_verified BOOLEAN NOT NULL DEFAULT TRUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rto_active ON rto_offices (is_active, is_verified);
CREATE INDEX IF NOT EXISTS idx_rto_offices_state_code ON rto_offices (state_code) WHERE is_active = TRUE;
CREATE INDEX IF NOT EXISTS idx_rto_offices_location_gist ON rto_offices USING GIST (location);
DROP TRIGGER IF EXISTS trg_rto_offices_updated_at ON rto_offices;
CREATE TRIGGER trg_rto_offices_updated_at BEFORE UPDATE ON rto_offices FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();
DROP TRIGGER IF EXISTS trg_rto_offices_loc ON rto_offices;
CREATE TRIGGER trg_rto_offices_loc BEFORE INSERT OR UPDATE OF latitude, longitude ON rto_offices FOR EACH ROW EXECUTE FUNCTION fn_sync_location_point();

CREATE TABLE IF NOT EXISTS rto_jurisdictions (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  rto_office_id INTEGER NOT NULL REFERENCES rto_offices(id) ON DELETE CASCADE,
  locality_name VARCHAR(120) NOT NULL,
  taluka_or_zone VARCHAR(120) NOT NULL,
  district VARCHAR(100) NOT NULL,
  primary_pincode VARCHAR(10),
  pincodes VARCHAR(160),
  center_latitude NUMERIC(10, 8) NOT NULL,
  center_longitude NUMERIC(11, 8) NOT NULL,
  center_location GEOGRAPHY(Point, 4326),
  coverage_radius_km NUMERIC(6, 2) NOT NULL DEFAULT 6.00,
  priority_order INTEGER NOT NULL DEFAULT 10,
  source_reference VARCHAR(255) NOT NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_rto_jurisdiction_area UNIQUE (rto_office_id, locality_name)
);
CREATE INDEX IF NOT EXISTS idx_rto_jurisdictions_office ON rto_jurisdictions (rto_office_id, is_active);
CREATE INDEX IF NOT EXISTS idx_rto_jurisdictions_pin ON rto_jurisdictions (primary_pincode);
CREATE INDEX IF NOT EXISTS idx_rto_jurisdictions_loc_gist ON rto_jurisdictions USING GIST (center_location);
DROP TRIGGER IF EXISTS trg_rto_jurisdictions_loc ON rto_jurisdictions;
CREATE TRIGGER trg_rto_jurisdictions_loc BEFORE INSERT OR UPDATE OF center_latitude, center_longitude ON rto_jurisdictions FOR EACH ROW EXECUTE FUNCTION fn_sync_center_point();

CREATE TABLE IF NOT EXISTS rto_users (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  application_ref VARCHAR(48) UNIQUE,
  rto_office_id INTEGER NOT NULL REFERENCES rto_offices(id) ON DELETE RESTRICT,
  full_name VARCHAR(120) NOT NULL,
  designation VARCHAR(120) NOT NULL DEFAULT 'RTO Officer',
  department VARCHAR(120),
  badge_number VARCHAR(60),
  email_verified BOOLEAN NOT NULL DEFAULT FALSE,
  email_verified_at TIMESTAMPTZ,
  verification_notes TEXT,
  role VARCHAR(30) NOT NULL DEFAULT 'rto_officer' CHECK (role = 'rto_officer'),
  is_office_admin BOOLEAN NOT NULL DEFAULT FALSE,
  approval_status rto_approval_status NOT NULL DEFAULT 'pending',
  approved_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reviewed_by_platform_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_at TIMESTAMPTZ,
  suspended_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  suspended_at TIMESTAMPTZ,
  suspension_reason VARCHAR(255),
  registration_source rto_registration_source NOT NULL DEFAULT 'portal_officer_registration',
  rejection_reason VARCHAR(255),
  resubmission_reason VARCHAR(255),
  resubmission_requested_at TIMESTAMPTZ,
  review_notes TEXT,
  selected_state_code VARCHAR(8),
  selected_state_name VARCHAR(100),
  selected_rto_code VARCHAR(20),
  selected_rto_name VARCHAR(180),
  selected_rto_source VARCHAR(120),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rto_users_office_status ON rto_users (rto_office_id, approval_status);
CREATE INDEX IF NOT EXISTS idx_rto_users_office_admin ON rto_users (rto_office_id, is_office_admin, approval_status);
DROP TRIGGER IF EXISTS trg_rto_users_updated_at ON rto_users;
CREATE TRIGGER trg_rto_users_updated_at BEFORE UPDATE ON rto_users FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS rto_email_verification_tokens (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rto_user_id INTEGER NOT NULL REFERENCES rto_users(id) ON DELETE CASCADE,
  token_hash VARCHAR(128) NOT NULL UNIQUE,
  otp_salt VARCHAR(32) NOT NULL,
  otp_hash VARCHAR(128) NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  verified_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  request_ip VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_revt_user_active ON rto_email_verification_tokens (user_id, verified_at, revoked_at, expires_at);

CREATE TABLE IF NOT EXISTS rto_verification_documents (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  rto_user_id INTEGER NOT NULL REFERENCES rto_users(id) ON DELETE CASCADE,
  rto_office_id INTEGER REFERENCES rto_offices(id) ON DELETE SET NULL,
  document_type VARCHAR(80) NOT NULL DEFAULT 'government_id',
  storage_bucket VARCHAR(100) NOT NULL DEFAULT 'rto-documents',
  storage_path VARCHAR(500),
  sha256_checksum VARCHAR(64),
  document_url VARCHAR(500) NOT NULL,
  file_name VARCHAR(255) NOT NULL,
  file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes > 0),
  mime_type VARCHAR(100) NOT NULL,
  verification_status rto_document_verification_status NOT NULL DEFAULT 'pending',
  rejection_reason VARCHAR(255),
  review_notes VARCHAR(255),
  reviewed_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rvd_rto_user ON rto_verification_documents (rto_user_id, verification_status);
CREATE INDEX IF NOT EXISTS idx_rvd_office ON rto_verification_documents (rto_office_id);

CREATE TABLE IF NOT EXISTS rto_approval_history (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  rto_user_id INTEGER NOT NULL REFERENCES rto_users(id) ON DELETE CASCADE,
  rto_office_id INTEGER NOT NULL REFERENCES rto_offices(id) ON DELETE RESTRICT,
  previous_status rto_approval_status,
  new_status rto_approval_status NOT NULL,
  action VARCHAR(60) NOT NULL,
  is_office_admin_granted BOOLEAN NOT NULL DEFAULT FALSE,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_role app_role,
  reason TEXT,
  notes TEXT,
  state_code VARCHAR(8),
  rto_code VARCHAR(20),
  rto_office_name VARCHAR(180),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rto_approval_hist_target ON rto_approval_history (rto_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS rto_access_logs (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  rto_office_id INTEGER REFERENCES rto_offices(id) ON DELETE SET NULL,
  rto_user_id INTEGER REFERENCES rto_users(id) ON DELETE SET NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action VARCHAR(100) NOT NULL,
  target_type VARCHAR(50),
  target_id INTEGER,
  authorized BOOLEAN NOT NULL DEFAULT TRUE,
  details TEXT,
  ip_address VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rto_logs_office_time ON rto_access_logs (rto_office_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rto_logs_auth ON rto_access_logs (authorized, created_at DESC);

-- ============================================================================
-- D. PATTRACK PLATFORM ADMIN DOMAIN (NO PUBLIC REGISTRATION!)
-- ============================================================================
CREATE TABLE IF NOT EXISTS platform_admins (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  full_name VARCHAR(120) NOT NULL,
  title VARCHAR(120) NOT NULL DEFAULT 'Pattrack Platform Administrator',
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_source platform_admin_source NOT NULL DEFAULT 'bootstrap_cli',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_padmin_active ON platform_admins (is_active);
DROP TRIGGER IF EXISTS trg_platform_admins_updated_at ON platform_admins;
CREATE TRIGGER trg_platform_admins_updated_at BEFORE UPDATE ON platform_admins FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS platform_admin_sessions (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  platform_admin_id INTEGER NOT NULL REFERENCES platform_admins(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_family_id VARCHAR(64),
  ip_address VARCHAR(64),
  user_agent VARCHAR(255),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pa_sessions_admin ON platform_admin_sessions (platform_admin_id, is_active);

CREATE TABLE IF NOT EXISTS platform_admin_audit_logs (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  platform_admin_id INTEGER REFERENCES platform_admins(id) ON DELETE SET NULL,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action VARCHAR(100) NOT NULL,
  target_type VARCHAR(60),
  target_id INTEGER,
  rto_office_id INTEGER REFERENCES rto_offices(id) ON DELETE SET NULL,
  details TEXT,
  metadata JSONB,
  ip_address VARCHAR(64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pa_audit_time ON platform_admin_audit_logs (created_at DESC);

-- ============================================================================
-- E. DRIVER & AMBULANCE DOMAIN
-- ============================================================================
CREATE TABLE IF NOT EXISTS drivers (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  full_name VARCHAR(120) NOT NULL,
  phone_number VARCHAR(20) NOT NULL,
  email VARCHAR(150) NOT NULL,
  profile_photo VARCHAR(500),
  photo_storage_bucket VARCHAR(100),
  photo_storage_path VARCHAR(500),
  driving_license_no VARCHAR(50) NOT NULL,
  service_area VARCHAR(120) NOT NULL,
  address VARCHAR(255),
  city VARCHAR(100),
  pincode VARCHAR(20),
  emergency_contact_name VARCHAR(120),
  emergency_contact_phone VARCHAR(20),
  emergency_contact_relation VARCHAR(60),
  rto_office_id INTEGER REFERENCES rto_offices(id) ON DELETE SET NULL,
  verification_status driver_verification_status NOT NULL DEFAULT 'pending',
  verified_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  verified_at TIMESTAMPTZ,
  is_online BOOLEAN NOT NULL DEFAULT FALSE,
  current_latitude NUMERIC(10, 8),
  current_longitude NUMERIC(11, 8),
  location GEOGRAPHY(Point, 4326),
  last_location_update TIMESTAMPTZ,
  selected_state_code VARCHAR(8),
  selected_state_name VARCHAR(100),
  selected_rto_code VARCHAR(20),
  selected_rto_name VARCHAR(180),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_drivers_rto ON drivers (rto_office_id);
CREATE INDEX IF NOT EXISTS idx_drivers_online_status ON drivers (is_online, verification_status);
CREATE INDEX IF NOT EXISTS idx_drivers_location_gist ON drivers USING GIST (location);
DROP TRIGGER IF EXISTS trg_drivers_updated_at ON drivers;
CREATE TRIGGER trg_drivers_updated_at BEFORE UPDATE ON drivers FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();
DROP TRIGGER IF EXISTS trg_drivers_loc ON drivers;
CREATE TRIGGER trg_drivers_loc BEFORE INSERT OR UPDATE OF current_latitude, current_longitude ON drivers FOR EACH ROW EXECUTE FUNCTION fn_sync_driver_current_point();

CREATE TABLE IF NOT EXISTS ambulances (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  driver_id INTEGER NOT NULL UNIQUE REFERENCES drivers(id) ON DELETE CASCADE,
  registration_number VARCHAR(50) NOT NULL UNIQUE,
  ambulance_type ambulance_type_enum NOT NULL DEFAULT 'Basic Life Support (BLS)',
  identification_details VARCHAR(255),
  equipment_details TEXT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS trg_ambulances_updated_at ON ambulances;
CREATE TRIGGER trg_ambulances_updated_at BEFORE UPDATE ON ambulances FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS driver_rto_assignments (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  rto_office_id INTEGER NOT NULL REFERENCES rto_offices(id) ON DELETE RESTRICT,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  assigned_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  notes VARCHAR(255),
  state_code VARCHAR(8),
  state_name VARCHAR(100),
  rto_code VARCHAR(20),
  rto_office_name VARCHAR(180),
  directory_source VARCHAR(120),
  assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_dra_driver_active ON driver_rto_assignments (driver_id, is_active);
CREATE INDEX IF NOT EXISTS idx_dra_rto_active ON driver_rto_assignments (rto_office_id, is_active);
DROP TRIGGER IF EXISTS trg_dra_updated_at ON driver_rto_assignments;
CREATE TRIGGER trg_dra_updated_at BEFORE UPDATE ON driver_rto_assignments FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS driver_documents (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  document_type VARCHAR(80) NOT NULL,
  storage_bucket VARCHAR(100) NOT NULL DEFAULT 'driver-documents',
  storage_path VARCHAR(500),
  sha256_checksum VARCHAR(64),
  document_url VARCHAR(500) NOT NULL,
  verification_status driver_document_status NOT NULL DEFAULT 'pending',
  verified_at TIMESTAMPTZ,
  verified_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  rejection_reason VARCHAR(255),
  file_name VARCHAR(255),
  file_size_bytes INTEGER,
  mime_type VARCHAR(100),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_docs_driver ON driver_documents (driver_id);
DROP TRIGGER IF EXISTS trg_driver_documents_updated_at ON driver_documents;
CREATE TRIGGER trg_driver_documents_updated_at BEFORE UPDATE ON driver_documents FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS driver_verification_history (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  driver_document_id INTEGER REFERENCES driver_documents(id) ON DELETE SET NULL,
  rto_office_id INTEGER REFERENCES rto_offices(id) ON DELETE SET NULL,
  previous_status VARCHAR(40),
  new_status VARCHAR(40) NOT NULL,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT,
  state_code VARCHAR(8),
  rto_code VARCHAR(20),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_driver_verif_hist_driver ON driver_verification_history (driver_id, created_at DESC);

CREATE TABLE IF NOT EXISTS driver_locations (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  driver_id INTEGER NOT NULL UNIQUE REFERENCES drivers(id) ON DELETE CASCADE,
  latitude NUMERIC(10, 8) NOT NULL,
  longitude NUMERIC(11, 8) NOT NULL,
  location GEOGRAPHY(Point, 4326),
  heading NUMERIC(6, 2) DEFAULT 0,
  speed NUMERIC(6, 2) DEFAULT 0,
  accuracy NUMERIC(8, 2) DEFAULT 10,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_driver_locations_gist ON driver_locations USING GIST (location);
DROP TRIGGER IF EXISTS trg_driver_locations_updated_at ON driver_locations;
CREATE TRIGGER trg_driver_locations_updated_at BEFORE UPDATE ON driver_locations FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();
DROP TRIGGER IF EXISTS trg_driver_locations_loc ON driver_locations;
CREATE TRIGGER trg_driver_locations_loc BEFORE INSERT OR UPDATE OF latitude, longitude ON driver_locations FOR EACH ROW EXECUTE FUNCTION fn_sync_location_point();

-- ============================================================================
-- F. HOSPITALS & GEOGRAPHIC REGISTRY DOMAIN
-- ============================================================================
CREATE TABLE IF NOT EXISTS hospitals (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  address VARCHAR(255) NOT NULL,
  city VARCHAR(100),
  latitude NUMERIC(10, 8) NOT NULL,
  longitude NUMERIC(11, 8) NOT NULL,
  location GEOGRAPHY(Point, 4326),
  contact_number VARCHAR(20) NOT NULL,
  emergency_helpline VARCHAR(20) NOT NULL,
  trauma_level trauma_level_enum NOT NULL DEFAULT 'General',
  has_icu BOOLEAN NOT NULL DEFAULT FALSE,
  has_cardiac BOOLEAN NOT NULL DEFAULT FALSE,
  has_burn_unit BOOLEAN NOT NULL DEFAULT FALSE,
  has_pediatric BOOLEAN NOT NULL DEFAULT FALSE,
  is_verified BOOLEAN NOT NULL DEFAULT TRUE,
  facilities_verified BOOLEAN NOT NULL DEFAULT FALSE,
  data_source hospital_data_source NOT NULL DEFAULT 'verified_registry',
  external_place_id VARCHAR(191) UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hospitals_active ON hospitals (is_active);
CREATE INDEX IF NOT EXISTS idx_hospitals_location_gist ON hospitals USING GIST (location) WHERE is_active = TRUE;
DROP TRIGGER IF EXISTS trg_hospitals_loc ON hospitals;
CREATE TRIGGER trg_hospitals_loc BEFORE INSERT OR UPDATE OF latitude, longitude ON hospitals FOR EACH ROW EXECUTE FUNCTION fn_sync_location_point();

CREATE TABLE IF NOT EXISTS hospital_verification_records (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  hospital_id INTEGER NOT NULL REFERENCES hospitals(id) ON DELETE CASCADE,
  verified_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  verification_source VARCHAR(100) NOT NULL,
  coordinates_verified BOOLEAN NOT NULL DEFAULT TRUE,
  facilities_verified BOOLEAN NOT NULL DEFAULT FALSE,
  notes TEXT,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_hvr_hospital ON hospital_verification_records (hospital_id, verified_at DESC);

-- ============================================================================
-- G. EMERGENCY, DISPATCH, TRACKING & RTO COORDINATION DOMAIN
-- ============================================================================
CREATE TABLE IF NOT EXISTS emergency_requests (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  request_code VARCHAR(32) NOT NULL UNIQUE,
  idempotency_key VARCHAR(64) UNIQUE,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  assigned_driver_id INTEGER REFERENCES drivers(id) ON DELETE SET NULL,
  selected_hospital_id INTEGER REFERENCES hospitals(id) ON DELETE SET NULL,
  assigned_rto_office_id INTEGER REFERENCES rto_offices(id) ON DELETE SET NULL,
  assigned_state_code VARCHAR(8),
  assigned_rto_code VARCHAR(20),
  assigned_rto_name VARCHAR(180),
  jurisdiction_status jurisdiction_status_enum NOT NULL DEFAULT 'unassigned_needs_review',
  jurisdiction_resolution_method VARCHAR(60),
  jurisdiction_matched_locality VARCHAR(120),
  jurisdiction_confidence jurisdiction_confidence_enum,
  jurisdiction_notes VARCHAR(255),
  status emergency_status_enum NOT NULL DEFAULT 'searching',
  pickup_latitude NUMERIC(10, 8) NOT NULL,
  pickup_longitude NUMERIC(11, 8) NOT NULL,
  pickup_location GEOGRAPHY(Point, 4326),
  pickup_address VARCHAR(255),
  accuracy_meters NUMERIC(8, 2),
  timestamp_captured TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  search_radius_km NUMERIC(5, 2) NOT NULL DEFAULT 5.00,
  is_offline_queued BOOLEAN NOT NULL DEFAULT FALSE,
  offline_queued_at TIMESTAMPTZ,
  dispatch_stage SMALLINT NOT NULL DEFAULT 1,
  next_expansion_at TIMESTAMPTZ,
  dispatched_driver_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  accepted_at TIMESTAMPTZ,
  arrived_at TIMESTAMPTZ,
  picked_up_at TIMESTAMPTZ,
  hospital_selected_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  cancellation_reason VARCHAR(255),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_requests_patient ON emergency_requests (patient_id);
CREATE INDEX IF NOT EXISTS idx_requests_driver ON emergency_requests (assigned_driver_id);
CREATE INDEX IF NOT EXISTS idx_requests_status ON emergency_requests (status);
CREATE INDEX IF NOT EXISTS idx_requests_rto_status ON emergency_requests (assigned_rto_office_id, status);
CREATE INDEX IF NOT EXISTS idx_emergency_dispatch ON emergency_requests (status, next_expansion_at) WHERE status IN ('pending', 'searching');
CREATE INDEX IF NOT EXISTS idx_emergency_pickup_gist ON emergency_requests USING GIST (pickup_location);
DROP TRIGGER IF EXISTS trg_emergency_requests_updated_at ON emergency_requests;
CREATE TRIGGER trg_emergency_requests_updated_at BEFORE UPDATE ON emergency_requests FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();
DROP TRIGGER IF EXISTS trg_emergency_requests_pickup_loc ON emergency_requests;
CREATE TRIGGER trg_emergency_requests_pickup_loc BEFORE INSERT OR UPDATE OF pickup_latitude, pickup_longitude ON emergency_requests FOR EACH ROW EXECUTE FUNCTION fn_sync_pickup_point();

CREATE TABLE IF NOT EXISTS emergency_dispatches (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  emergency_request_id INTEGER NOT NULL REFERENCES emergency_requests(id) ON DELETE CASCADE,
  dispatch_stage SMALLINT NOT NULL,
  search_radius_km NUMERIC(5, 2) NOT NULL,
  candidate_driver_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  notified_driver_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  dispatched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_em_dispatches_req ON emergency_dispatches (emergency_request_id, dispatch_stage);

CREATE TABLE IF NOT EXISTS emergency_routes (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  emergency_request_id INTEGER NOT NULL UNIQUE REFERENCES emergency_requests(id) ON DELETE CASCADE,
  hospital_id INTEGER REFERENCES hospitals(id) ON DELETE SET NULL,
  origin_latitude NUMERIC(10, 8) NOT NULL,
  origin_longitude NUMERIC(11, 8) NOT NULL,
  destination_latitude NUMERIC(10, 8) NOT NULL,
  destination_longitude NUMERIC(11, 8) NOT NULL,
  route_provider VARCHAR(50) NOT NULL,
  route_geometry JSONB,
  route_summary VARCHAR(255),
  distance_km NUMERIC(8, 2),
  duration_seconds INTEGER,
  is_road_route BOOLEAN NOT NULL DEFAULT FALSE,
  is_traffic_aware BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
DROP TRIGGER IF EXISTS trg_emergency_routes_updated_at ON emergency_routes;
CREATE TRIGGER trg_emergency_routes_updated_at BEFORE UPDATE ON emergency_routes FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS road_clearance_requests (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  emergency_request_id INTEGER NOT NULL REFERENCES emergency_requests(id) ON DELETE CASCADE,
  rto_office_id INTEGER NOT NULL REFERENCES rto_offices(id) ON DELETE RESTRICT,
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE RESTRICT,
  hospital_id INTEGER NOT NULL REFERENCES hospitals(id) ON DELETE RESTRICT,
  idempotency_key VARCHAR(100) NOT NULL UNIQUE,
  pickup_latitude NUMERIC(10, 8) NOT NULL,
  pickup_longitude NUMERIC(11, 8) NOT NULL,
  hospital_latitude NUMERIC(10, 8) NOT NULL,
  hospital_longitude NUMERIC(11, 8) NOT NULL,
  ambulance_latitude NUMERIC(10, 8),
  ambulance_longitude NUMERIC(11, 8),
  route_distance_km NUMERIC(8, 2),
  route_eta_seconds INTEGER,
  emergency_status VARCHAR(50) NOT NULL,
  clearance_status road_clearance_status_enum NOT NULL DEFAULT 'received',
  acknowledged_by_rto_user_id INTEGER REFERENCES rto_users(id) ON DELETE SET NULL,
  acknowledged_at TIMESTAMPTZ,
  action_notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT idx_clearance_em_rto UNIQUE (emergency_request_id, rto_office_id)
);
CREATE INDEX IF NOT EXISTS idx_clearance_rto_status ON road_clearance_requests (rto_office_id, clearance_status, updated_at DESC);
DROP TRIGGER IF EXISTS trg_clearance_updated_at ON road_clearance_requests;
CREATE TRIGGER trg_clearance_updated_at BEFORE UPDATE ON road_clearance_requests FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS rto_notifications (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  road_clearance_request_id INTEGER REFERENCES road_clearance_requests(id) ON DELETE CASCADE,
  emergency_request_id INTEGER NOT NULL REFERENCES emergency_requests(id) ON DELETE CASCADE,
  rto_office_id INTEGER NOT NULL REFERENCES rto_offices(id) ON DELETE CASCADE,
  idempotency_key VARCHAR(100) NOT NULL UNIQUE,
  event_type VARCHAR(60) NOT NULL DEFAULT 'emergency_route_dispatch',
  payload JSONB NOT NULL,
  delivery_status rto_notification_delivery_status NOT NULL DEFAULT 'pending',
  retry_count INTEGER NOT NULL DEFAULT 0,
  last_error VARCHAR(255),
  next_retry_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rto_notif_office ON rto_notifications (rto_office_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_rto_notif_retry ON rto_notifications (delivery_status, next_retry_at) WHERE delivery_status = 'pending';
DROP TRIGGER IF EXISTS trg_rto_notifications_updated_at ON rto_notifications;
CREATE TRIGGER trg_rto_notifications_updated_at BEFORE UPDATE ON rto_notifications FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();

CREATE TABLE IF NOT EXISTS ambulance_live_tracking (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  emergency_request_id INTEGER NOT NULL UNIQUE REFERENCES emergency_requests(id) ON DELETE CASCADE,
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  latitude NUMERIC(10, 8) NOT NULL,
  longitude NUMERIC(11, 8) NOT NULL,
  location GEOGRAPHY(Point, 4326),
  heading NUMERIC(6, 2) NOT NULL DEFAULT 0,
  speed NUMERIC(6, 2) NOT NULL DEFAULT 0,
  accuracy_meters NUMERIC(8, 2) NOT NULL DEFAULT 10,
  connection_state live_connection_state NOT NULL DEFAULT 'live',
  captured_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_alt_driver ON ambulance_live_tracking (driver_id);
CREATE INDEX IF NOT EXISTS idx_alt_location_gist ON ambulance_live_tracking USING GIST (location);
DROP TRIGGER IF EXISTS trg_alt_updated_at ON ambulance_live_tracking;
CREATE TRIGGER trg_alt_updated_at BEFORE UPDATE ON ambulance_live_tracking FOR EACH ROW EXECUTE FUNCTION fn_set_updated_at();
DROP TRIGGER IF EXISTS trg_alt_loc ON ambulance_live_tracking;
CREATE TRIGGER trg_alt_loc BEFORE INSERT OR UPDATE OF latitude, longitude ON ambulance_live_tracking FOR EACH ROW EXECUTE FUNCTION fn_sync_location_point();

-- High-frequency GPS breadcrumbs separated from emergency_requests (monthly-partition-ready BRIN + B-Tree)
CREATE TABLE IF NOT EXISTS location_history (
  id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  emergency_request_id INTEGER NOT NULL REFERENCES emergency_requests(id) ON DELETE CASCADE,
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE CASCADE,
  latitude NUMERIC(10, 8) NOT NULL,
  longitude NUMERIC(11, 8) NOT NULL,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_history_request_time ON location_history (emergency_request_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_history_driver_time ON location_history (driver_id, timestamp DESC);

CREATE TABLE IF NOT EXISTS request_status_history (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  emergency_request_id INTEGER NOT NULL REFERENCES emergency_requests(id) ON DELETE CASCADE,
  old_status VARCHAR(50),
  new_status VARCHAR(50) NOT NULL,
  changed_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  notes VARCHAR(255),
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_statushistory_request ON request_status_history (emergency_request_id, timestamp ASC);

CREATE TABLE IF NOT EXISTS emergency_cancellations (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  emergency_request_id INTEGER NOT NULL REFERENCES emergency_requests(id) ON DELETE CASCADE,
  cancelled_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  cancelled_by_role app_role,
  reason VARCHAR(255),
  previous_status emergency_status_enum,
  reassignment_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_em_cancel_req ON emergency_cancellations (emergency_request_id);

CREATE TABLE IF NOT EXISTS trip_history (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  emergency_request_id INTEGER NOT NULL UNIQUE REFERENCES emergency_requests(id) ON DELETE CASCADE,
  patient_id INTEGER NOT NULL REFERENCES patients(id) ON DELETE RESTRICT,
  driver_id INTEGER NOT NULL REFERENCES drivers(id) ON DELETE RESTRICT,
  hospital_id INTEGER REFERENCES hospitals(id) ON DELETE SET NULL,
  pickup_time TIMESTAMPTZ,
  arrival_time TIMESTAMPTZ,
  destination_arrival_time TIMESTAMPTZ,
  total_distance_km NUMERIC(8, 2),
  status VARCHAR(50) NOT NULL,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_trip_history_patient ON trip_history (patient_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_trip_history_driver ON trip_history (driver_id, created_at DESC);

-- ============================================================================
-- H. NOTIFICATIONS & SECURE FILE REGISTRY DOMAIN
-- ============================================================================
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title VARCHAR(150) NOT NULL,
  body TEXT NOT NULL,
  notification_type VARCHAR(50) NOT NULL DEFAULT 'emergency',
  data_payload JSONB,
  is_read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (user_id, is_read, created_at DESC);

CREATE TABLE IF NOT EXISTS secure_file_registry (
  id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
  original_name VARCHAR(255) NOT NULL,
  stored_name VARCHAR(255) NOT NULL UNIQUE,
  storage_bucket VARCHAR(100),
  storage_path VARCHAR(500),
  sha256_checksum VARCHAR(64),
  mime_type VARCHAR(100) NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
  uploader_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose VARCHAR(80) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_secfile_uploader ON secure_file_registry (uploader_user_id, created_at DESC);

-- Covering indexes for remaining foreign key columns (recommended for cascade deletes & joins)
CREATE INDEX IF NOT EXISTS idx_consent_patient ON consent_records (patient_id);
CREATE INDEX IF NOT EXISTS idx_driver_docs_verified_by ON driver_documents (verified_by_user_id);
CREATE INDEX IF NOT EXISTS idx_dra_assigned_by ON driver_rto_assignments (assigned_by_user_id);
CREATE INDEX IF NOT EXISTS idx_dvh_actor ON driver_verification_history (actor_user_id);
CREATE INDEX IF NOT EXISTS idx_dvh_doc ON driver_verification_history (driver_document_id);
CREATE INDEX IF NOT EXISTS idx_dvh_office ON driver_verification_history (rto_office_id);
CREATE INDEX IF NOT EXISTS idx_drivers_verified_by ON drivers (verified_by_user_id);
CREATE INDEX IF NOT EXISTS idx_em_cancel_user ON emergency_cancellations (cancelled_by_user_id);
CREATE INDEX IF NOT EXISTS idx_requests_hospital ON emergency_requests (selected_hospital_id);
CREATE INDEX IF NOT EXISTS idx_em_routes_hospital ON emergency_routes (hospital_id);
CREATE INDEX IF NOT EXISTS idx_hvr_verified_by ON hospital_verification_records (verified_by_user_id);
CREATE INDEX IF NOT EXISTS idx_pa_audit_actor ON platform_admin_audit_logs (actor_user_id);
CREATE INDEX IF NOT EXISTS idx_pa_audit_admin ON platform_admin_audit_logs (platform_admin_id);
CREATE INDEX IF NOT EXISTS idx_pa_audit_office ON platform_admin_audit_logs (rto_office_id);
CREATE INDEX IF NOT EXISTS idx_pa_sessions_user ON platform_admin_sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_rsh_changed_by ON request_status_history (changed_by_user_id);
CREATE INDEX IF NOT EXISTS idx_rcr_ack_by ON road_clearance_requests (acknowledged_by_rto_user_id);
CREATE INDEX IF NOT EXISTS idx_rcr_driver ON road_clearance_requests (driver_id);
CREATE INDEX IF NOT EXISTS idx_rcr_hospital ON road_clearance_requests (hospital_id);
CREATE INDEX IF NOT EXISTS idx_rto_logs_rto_user ON rto_access_logs (rto_user_id);
CREATE INDEX IF NOT EXISTS idx_rto_logs_user ON rto_access_logs (user_id);
CREATE INDEX IF NOT EXISTS idx_rah_actor ON rto_approval_history (actor_user_id);
CREATE INDEX IF NOT EXISTS idx_rah_office ON rto_approval_history (rto_office_id);
CREATE INDEX IF NOT EXISTS idx_revt_rto_user ON rto_email_verification_tokens (rto_user_id);
CREATE INDEX IF NOT EXISTS idx_rto_notif_em_req ON rto_notifications (emergency_request_id);
CREATE INDEX IF NOT EXISTS idx_rto_notif_rcr ON rto_notifications (road_clearance_request_id);
CREATE INDEX IF NOT EXISTS idx_rto_users_approved_by ON rto_users (approved_by_user_id);
CREATE INDEX IF NOT EXISTS idx_rto_users_platform_reviewer ON rto_users (reviewed_by_platform_user_id);
CREATE INDEX IF NOT EXISTS idx_rto_users_suspended_by ON rto_users (suspended_by_user_id);
CREATE INDEX IF NOT EXISTS idx_rvd_reviewed_by ON rto_verification_documents (reviewed_by_user_id);
CREATE INDEX IF NOT EXISTS idx_trip_history_hospital ON trip_history (hospital_id);
CREATE INDEX IF NOT EXISTS idx_user_roles_granted_by ON user_roles (granted_by_user_id);
