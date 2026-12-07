-- ============================================================================
-- PATTRACK — SUPABASE PRIVATE STORAGE BUCKETS & ROW LEVEL SECURITY (RLS)
-- ============================================================================
-- Guarantees:
--   - Private storage buckets ONLY (no public read exposure for PII / IDs).
--   - All upload/read/signed-URL access goes through backend service_role.
--   - Enables PostgreSQL RLS across application tables so accidental anon/client
--     PostgREST calls cannot read or mutate user, medical, driver, or RTO data.
-- ============================================================================

-- 1. Create Private Supabase Storage Buckets (safe on re-run)
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES
  ('patient-documents', 'patient-documents', FALSE, 10485760, ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf']),
  ('driver-documents', 'driver-documents', FALSE, 10485760, ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf']),
  ('rto-documents', 'rto-documents', FALSE, 10485760, ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf']),
  ('platform-admin-records', 'platform-admin-records', FALSE, 10485760, ARRAY['image/jpeg', 'image/png', 'image/webp', 'application/pdf'])
ON CONFLICT (id) DO UPDATE SET
  public = FALSE,
  file_size_limit = EXCLUDED.file_size_limit,
  allowed_mime_types = EXCLUDED.allowed_mime_types;

-- Restrict storage.objects against anon/public direct reads & writes
-- (Backend accesses Storage strictly with server-side SUPABASE_SERVICE_ROLE_KEY)
DROP POLICY IF EXISTS "Deny anon read pattrack private buckets" ON storage.objects;
CREATE POLICY "Deny anon read pattrack private buckets"
  ON storage.objects
  FOR ALL
  TO anon
  USING (FALSE)
  WITH CHECK (FALSE);

DROP POLICY IF EXISTS "Deny authenticated direct bucket mutation" ON storage.objects;
CREATE POLICY "Deny authenticated direct bucket mutation"
  ON storage.objects
  FOR ALL
  TO authenticated
  USING (FALSE)
  WITH CHECK (FALSE);

-- 2. Enable Row Level Security on all public operational & audit tables
-- Backend connects via direct Postgres / service_role which bypasses RLS after
-- enforcing strict JWT, role, ownership, and RTO jurisdiction authorization.
ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.refresh_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.password_reset_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.auth_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.patients ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.medical_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.emergency_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.patient_addresses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.patient_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.consent_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.patient_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rto_offices ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rto_jurisdictions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rto_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rto_email_verification_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rto_verification_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rto_approval_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rto_access_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_admin_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.platform_admin_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.drivers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ambulances ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.driver_rto_assignments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.driver_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.driver_verification_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.driver_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hospitals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.hospital_verification_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.emergency_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.emergency_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.emergency_routes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.road_clearance_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rto_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ambulance_live_tracking ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.location_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.request_status_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.emergency_cancellations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.trip_history ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.secure_file_registry ENABLE ROW LEVEL SECURITY;

-- Explicit deny-all policies for anon & authenticated client roles across all private tables
DO $$
DECLARE
  priv_tbl TEXT;
  private_tables TEXT[] := ARRAY[
    'users', 'user_roles', 'refresh_tokens', 'user_sessions', 'password_reset_tokens', 'auth_audit_logs',
    'patients', 'medical_records', 'emergency_contacts', 'patient_addresses', 'patient_preferences',
    'consent_records', 'patient_documents',
    'rto_jurisdictions', 'rto_users', 'rto_email_verification_tokens', 'rto_verification_documents',
    'rto_approval_history', 'rto_access_logs',
    'platform_admins', 'platform_admin_sessions', 'platform_admin_audit_logs',
    'drivers', 'ambulances', 'driver_rto_assignments', 'driver_documents', 'driver_verification_history',
    'driver_locations', 'hospitals', 'hospital_verification_records',
    'emergency_requests', 'emergency_dispatches', 'emergency_routes', 'road_clearance_requests',
    'rto_notifications', 'ambulance_live_tracking', 'location_history', 'request_status_history',
    'emergency_cancellations', 'trip_history', 'notifications', 'secure_file_registry'
  ];
BEGIN
  FOREACH priv_tbl IN ARRAY private_tables LOOP
    EXECUTE format('DROP POLICY IF EXISTS "Deny direct client access" ON public.%I', priv_tbl);
    EXECUTE format(
      'CREATE POLICY "Deny direct client access" ON public.%I FOR ALL TO anon, authenticated USING (FALSE) WITH CHECK (FALSE)',
      priv_tbl
    );
  END LOOP;
END $$;

-- Public read-only reference exception ONLY if client queries PostgREST anonymously
DROP POLICY IF EXISTS "Public reference rto offices" ON public.rto_offices;
CREATE POLICY "Public reference rto offices"
  ON public.rto_offices FOR SELECT TO anon, authenticated
  USING (is_active = TRUE AND is_verified = TRUE);
