/**
 * PATTRACK — PAN-INDIA DYNAMIC STATE & RTO DIRECTORY E2E SUITE
 * ──────────────────────────────────────────────────────────────
 * Verifies all 12 requirements from the Pan-India RTO specification:
 *  1. All 36 States & UTs returned from /api/rto-directory/states
 *  2. Dynamic Maharashtra (MH) RTO results (preserving 9 seeded verified offices)
 *  3. Dynamic Karnataka (KA) RTO results (strictly Karnataka only)
 *  4. Dynamic Delhi (DL) & Andaman & Nicobar (AN) RTO results
 *  5. Verification of client state-reset & shared directory contract across mobile & portal
 *  6. Search by RTO code and by office name/locality
 *  7. Strict rejection of invalid/mismatched State + RTO combinations (400)
 *  8. External provider failure -> graceful stale cache fallback + explicit warning
 *  9. Non-Maharashtra (Karnataka KA-05) Officer signup -> Admin review & approval (single-row lazy provision)
 * 10. Approved KA-05 Officer isolated from MH-05; Driver KA-05 verification -> Online flow
 * 11. Live Supabase PostgreSQL rollback-only verification (non-destructive)
 * 12. Verify 9 seeded offices and live production counts remain untouched
 */

process.env.DB_NAME = 'pattrack_pg_test';
process.env.STORAGE_PROVIDER = 'local';
process.env.DISABLE_BACKGROUND_JOBS = 'true';
process.env.JWT_SECRET = 'pattrack_test_jwt_secret_panindia_rto_2026';

const assert = require('assert');
const express = require('express');
const fs = require('fs');
const os = require('os');
const path = require('path');

function minimalPng() {
  return Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
}

function createInMemoryStateWithSeededOffices() {
  const { createInMemoryQueryRunner, createInMemoryPostgresState } = (() => {
    // Re-use lightweight in-memory SQL store tailored for nationwide provisioning + existing 9 MH offices
    function initState() {
      return {
        seq: {
          users: 100,
          user_roles: 100,
          platform_admins: 1,
          platform_admin_sessions: 1,
          platform_admin_audit_logs: 1,
          refresh_tokens: 1,
          rto_offices: 9,
          rto_users: 1,
          rto_verification_documents: 1,
          rto_approval_history: 1,
          rto_access_logs: 1,
          drivers: 1,
          ambulances: 1,
          driver_rto_assignments: 1,
          driver_documents: 1,
          driver_verification_history: 1,
          driver_locations: 1,
          secure_file_registry: 1
        },
        users: [],
        user_roles: [],
        platform_admins: [],
        platform_admin_sessions: [],
        platform_admin_audit_logs: [],
        refresh_tokens: [],
        rto_offices: [
          { id: 1, rto_code: 'MH-01', office_name: 'Mumbai South (Tardeo) RTO', city: 'Mumbai', district: 'Mumbai City', state: 'Maharashtra', state_code: 'MH', directory_source: 'pattrack_seeded_verified', directory_verification_status: 'verified_in_pattrack', is_verified: true, is_active: true },
          { id: 2, rto_code: 'MH-02', office_name: 'Mumbai West (Andheri) RTO', city: 'Mumbai', district: 'Mumbai Suburban', state: 'Maharashtra', state_code: 'MH', directory_source: 'pattrack_seeded_verified', directory_verification_status: 'verified_in_pattrack', is_verified: true, is_active: true },
          { id: 3, rto_code: 'MH-03', office_name: 'Mumbai East (Wadala) RTO', city: 'Mumbai', district: 'Mumbai Suburban', state: 'Maharashtra', state_code: 'MH', directory_source: 'pattrack_seeded_verified', directory_verification_status: 'verified_in_pattrack', is_verified: true, is_active: true },
          { id: 4, rto_code: 'MH-04', office_name: 'Thane RTO', city: 'Thane', district: 'Thane', state: 'Maharashtra', state_code: 'MH', directory_source: 'pattrack_seeded_verified', directory_verification_status: 'verified_in_pattrack', is_verified: true, is_active: true },
          { id: 5, rto_code: 'MH-05', office_name: 'Kalyan RTO', city: 'Kalyan', district: 'Thane', state: 'Maharashtra', state_code: 'MH', directory_source: 'pattrack_seeded_verified', directory_verification_status: 'verified_in_pattrack', is_verified: true, is_active: true },
          { id: 6, rto_code: 'MH-43', office_name: 'Vashi (Navi Mumbai) RTO', city: 'Navi Mumbai', district: 'Thane', state: 'Maharashtra', state_code: 'MH', directory_source: 'pattrack_seeded_verified', directory_verification_status: 'verified_in_pattrack', is_verified: true, is_active: true },
          { id: 7, rto_code: 'MH-46', office_name: 'Panvel (Raigad) RTO', city: 'Panvel', district: 'Raigad', state: 'Maharashtra', state_code: 'MH', directory_source: 'pattrack_seeded_verified', directory_verification_status: 'verified_in_pattrack', is_verified: true, is_active: true },
          { id: 8, rto_code: 'MH-47', office_name: 'Mumbai North (Borivali) RTO', city: 'Mumbai', district: 'Mumbai Suburban', state: 'Maharashtra', state_code: 'MH', directory_source: 'pattrack_seeded_verified', directory_verification_status: 'verified_in_pattrack', is_verified: true, is_active: true },
          { id: 9, rto_code: 'MH-48', office_name: 'Vasai-Virar RTO', city: 'Virar', district: 'Palghar', state: 'Maharashtra', state_code: 'MH', directory_source: 'pattrack_seeded_verified', directory_verification_status: 'verified_in_pattrack', is_verified: true, is_active: true }
        ],
        rto_users: [],
        rto_verification_documents: [],
        rto_approval_history: [],
        rto_access_logs: [],
        drivers: [],
        ambulances: [],
        driver_rto_assignments: [],
        driver_documents: [],
        driver_verification_history: [],
        driver_locations: [],
        secure_file_registry: [],
        emergency_requests: []
      };
    }

    function runner(state) {
      function attachMeta(rows, rc = null) {
        const out = Array.isArray(rows) ? [...rows] : [];
        out.rowCount = rc !== null ? rc : out.length;
        out.affectedRows = out.rowCount;
        if (out.length > 0 && out[0]?.id !== undefined) out.insertId = out[0].id;
        return out;
      }

      return async function runSql(rawSql, params = []) {
        const sql = String(rawSql).replace(/\s+/g, ' ').trim();
        const low = sql.toLowerCase();

        if (low.startsWith('select pg_advisory_xact_lock') || low === 'select 1 as healthy' || low.startsWith('begin') || low === 'commit' || low === 'rollback') {
          return attachMeta([]);
        }
        if (low.includes('from platform_admins') && low.includes('user_admin_count')) {
          return attachMeta([{ pa_count: state.platform_admins.length, user_admin_count: state.users.filter((u) => u.role === 'platform_admin').length }]);
        }
        if (low === 'select id from platform_admins limit 1 for update') {
          return attachMeta(state.platform_admins.slice(0, 1).map((p) => ({ id: p.id })));
        }
        if (low === "select id from users where role = 'platform_admin' limit 1 for update") {
          return attachMeta(state.users.filter((u) => u.role === 'platform_admin').slice(0, 1).map((u) => ({ id: u.id })));
        }
        if (low.includes('select id, user_id, full_name, title, is_active, created_source, created_at from platform_admins where user_id')) {
          return attachMeta(state.platform_admins.filter((p) => Number(p.user_id) === Number(params[0])).slice(0, 1));
        }
        if (low.includes('select id, full_name, title, is_active from platform_admins where user_id')) {
          return attachMeta(state.platform_admins.filter((p) => Number(p.user_id) === Number(params[0])).slice(0, 1));
        }
        if (low.startsWith('select id, role from users where lower(email) = $1 or phone = $2')) {
          return attachMeta(state.users.filter((u) => u.email.toLowerCase() === String(params[0]).toLowerCase() || u.phone === params[1]).slice(0, 1));
        }
        if (low.startsWith('select id from users where lower(email) = $1 or phone = $2')) {
          return attachMeta(state.users.filter((u) => u.email.toLowerCase() === String(params[0]).toLowerCase() || u.phone === params[1]).slice(0, 1));
        }
        if (low.startsWith('select id, email, phone, password_hash, role, is_active, token_invalid_before from users where lower(email) = $1 or phone = $2')) {
          return attachMeta(state.users.filter((u) => u.email.toLowerCase() === String(params[0]).toLowerCase() || u.phone === params[1]));
        }
        if (low.startsWith('select * from users where lower(email) = lower($1) or phone = $2')) {
          return attachMeta(state.users.filter((u) => u.email.toLowerCase() === String(params[0]).toLowerCase() || u.phone === params[1]).slice(0, 1));
        }
        if (low.startsWith('select id, email, phone, role, is_active, token_invalid_before from users where id = $1')) {
          return attachMeta(state.users.filter((u) => Number(u.id) === Number(params[0])));
        }
        if (low.startsWith('select id, is_active, token_invalid_before from users where id = $1')) {
          return attachMeta(state.users.filter((u) => Number(u.id) === Number(params[0])));
        }
        if (low.startsWith('select role from user_roles where user_id = $1 and is_active = true')) {
          return attachMeta(state.user_roles.filter((ur) => Number(ur.user_id) === Number(params[0]) && ur.is_active));
        }
        if (low.startsWith('insert into users')) {
          const id = ++state.seq.users;
          const row = {
            id,
            email: params[0],
            phone: params[1],
            password_hash: params[2],
            role: low.includes("'platform_admin'") ? 'platform_admin' : low.includes("'rto_officer'") ? 'rto_officer' : params[3],
            is_active: low.includes("'rto_officer', false") ? false : true,
            token_invalid_before: null,
            created_at: new Date(),
            updated_at: new Date()
          };
          state.users.push(row);
          return attachMeta([row], 1);
        }
        if (low.startsWith('update users set is_active = $1')) {
          const u = state.users.find((x) => Number(x.id) === Number(params[2]));
          if (u) u.is_active = Boolean(params[0]);
          return attachMeta([], u ? 1 : 0);
        }
        if (low.startsWith('update users set last_login_at')) return attachMeta([], 1);
        if (low.startsWith('insert into user_roles')) {
          const userId = Number(params[0]);
          const role = low.includes("'platform_admin'") ? 'platform_admin' : low.includes("'rto_officer'") ? 'rto_officer' : params[1];
          const isActive = low.includes(', true') ? true : low.includes(', false') ? false : Boolean(params[1]);
          const ex = state.user_roles.find((ur) => Number(ur.user_id) === userId && ur.role === role);
          if (ex) {
            if (!low.includes('do nothing')) ex.is_active = isActive;
          } else {
            state.user_roles.push({ id: ++state.seq.user_roles, user_id: userId, role, is_active: isActive });
          }
          return attachMeta([], 1);
        }
        if (low.startsWith('insert into platform_admins')) {
          const row = { id: ++state.seq.platform_admins, user_id: Number(params[0]), full_name: params[1], title: 'Pattrack Super Administrator', is_active: true, created_source: 'portal_initial_setup', created_at: new Date() };
          state.platform_admins.push(row);
          return attachMeta([row], 1);
        }
        if (low.startsWith('insert into platform_admin_sessions') || low.startsWith('insert into platform_admin_audit_logs') || low.startsWith('insert into refresh_tokens') || low.startsWith('update refresh_tokens') || low.startsWith('insert into rto_access_logs') || low.startsWith('insert into secure_file_registry')) {
          return attachMeta([], 1);
        }

        // RTO Offices dynamic directory overlay & lazy provisioning
        if (low.includes('from rto_offices') && low.includes('upper(coalesce(state_code')) {
          const stCode = String(params[0]).toUpperCase();
          const stName = String(params[1]).toLowerCase();
          const prefixes = params[2] || [];
          return attachMeta(
            state.rto_offices.filter(
              (o) =>
                o.is_active &&
                (String(o.state_code || '').toUpperCase() === stCode ||
                  String(o.state || '').toLowerCase() === stName ||
                  prefixes.includes(String(o.rto_code || '').split('-')[0].toUpperCase()))
            )
          );
        }
        if (low.includes('from rto_offices') && low.includes('rto_users ru')) {
          return attachMeta(
            state.rto_offices.map((ro) => ({
              ...ro,
              approved_officer_count: state.rto_users.filter((ru) => ru.rto_office_id === ro.id && ru.approval_status === 'approved').length,
              pending_application_count: state.rto_users.filter((ru) => ru.rto_office_id === ro.id && ru.approval_status === 'pending').length,
              rejected_application_count: state.rto_users.filter((ru) => ru.rto_office_id === ro.id && ru.approval_status === 'rejected').length,
              resubmission_count: 0
            }))
          );
        }
        if (low.startsWith('select * from rto_offices where id = $1')) {
          return attachMeta(state.rto_offices.filter((o) => Number(o.id) === Number(params[0]) && o.is_active).slice(0, 1));
        }
        if (low.startsWith('select * from rto_offices where upper(rto_code) = $1')) {
          return attachMeta(state.rto_offices.filter((o) => o.rto_code.toUpperCase() === String(params[0]).toUpperCase()).slice(0, 1));
        }
        if (low.startsWith('insert into rto_offices')) {
          const existing = state.rto_offices.find((o) => o.rto_code.toUpperCase() === String(params[0]).toUpperCase());
          if (existing) return attachMeta([existing], 1);
          const id = ++state.seq.rto_offices;
          const row = {
            id,
            rto_code: params[0],
            office_name: params[1],
            city: params[2],
            district: params[3],
            state: params[4],
            state_code: params[5],
            directory_source: params[6],
            directory_source_url: params[7],
            directory_verification_status: params[8],
            directory_last_checked_at: params[9],
            address: params[10],
            is_verified: Boolean(params[11]),
            is_active: true
          };
          state.rto_offices.push(row);
          return attachMeta([row], 1);
        }
        if (low.startsWith('update rto_offices set is_verified = true')) {
          const o = state.rto_offices.find((x) => Number(x.id) === Number(params[0]));
          if (o) {
            o.is_verified = true;
            o.is_active = true;
            o.directory_verification_status = 'verified_in_pattrack';
          }
          return attachMeta([], o ? 1 : 0);
        }
        if (low.startsWith('update rto_offices set state_code')) return attachMeta([], 1);

        // RTO Users
        if (low.includes('from rto_users') && low.includes('badge_number = $2')) {
          return attachMeta(state.rto_users.filter((ru) => Number(ru.rto_office_id) === Number(params[0]) && ru.badge_number === params[1] && ru.approval_status !== 'rejected'));
        }
        if (low.startsWith('insert into rto_users')) {
          const id = ++state.seq.rto_users;
          const row = {
            id,
            user_id: Number(params[0]),
            application_ref: params[1],
            rto_office_id: Number(params[2]),
            full_name: params[3],
            designation: params[4],
            department: params[5],
            badge_number: params[6],
            verification_notes: params[7],
            selected_state_code: params[8],
            selected_state_name: params[9],
            selected_rto_code: params[10],
            selected_rto_name: params[11],
            selected_rto_source: params[12],
            role: 'rto_officer',
            is_office_admin: false,
            approval_status: 'pending',
            registration_source: 'portal_officer_registration',
            created_at: new Date(),
            updated_at: new Date()
          };
          state.rto_users.push(row);
          return attachMeta([{ id }], 1);
        }
        if (low.startsWith('insert into rto_verification_documents')) {
          const id = ++state.seq.rto_verification_documents;
          state.rto_verification_documents.push({ id, rto_user_id: Number(params[0]), rto_office_id: Number(params[1]), document_type: params[2], verification_status: 'pending' });
          return attachMeta([{ id }], 1);
        }
        if (low.includes('from rto_verification_documents where rto_user_id = any')) {
          const idSet = new Set((params[0] || []).map(Number));
          return attachMeta(state.rto_verification_documents.filter((d) => idSet.has(Number(d.rto_user_id))));
        }
        if (low.includes('from rto_users ru left join rto_offices ro')) {
          return attachMeta(
            state.rto_users
              .filter((ru) => Number(ru.user_id) === Number(params[0]))
              .map((ru) => {
                const ro = state.rto_offices.find((o) => o.id === ru.rto_office_id) || {};
                return { rto_user_id: ru.id, rto_office_id: ru.rto_office_id, rto_role: 'rto_officer', approval_status: ru.approval_status, full_name: ru.full_name, designation: ru.designation, rto_code: ro.rto_code, office_name: ro.office_name, rto_city: ro.city, rto_district: ro.district, rto_state: ro.state, office_active: ro.is_active, office_verified: ro.is_verified };
              })
          );
        }
        if (low.includes('from rto_users ru join rto_offices ro') && low.includes('where ru.user_id = $1')) {
          return attachMeta(
            state.rto_users
              .filter((ru) => Number(ru.user_id) === Number(params[0]))
              .map((ru) => {
                const ro = state.rto_offices.find((o) => o.id === ru.rto_office_id) || {};
                return { ...ru, rto_code: ro.rto_code, rto_office_name: ro.office_name, rto_city: ro.city, rto_state: ro.state, rto_office_verified: ro.is_verified };
              })
              .slice(0, 1)
          );
        }
        if (low.includes('from rto_users ru join users u') && low.includes('where ru.id = $1 for update')) {
          return attachMeta(
            state.rto_users
              .filter((ru) => Number(ru.id) === Number(params[0]))
              .map((ru) => {
                const u = state.users.find((x) => x.id === ru.user_id) || {};
                const ro = state.rto_offices.find((o) => o.id === ru.rto_office_id) || {};
                return { ...ru, email: u.email, rto_code: ro.rto_code, rto_office_name: ro.office_name, rto_state: ro.state, rto_state_code: ro.state_code };
              })
              .slice(0, 1)
          );
        }
        if (low.includes('from rto_users ru join users u on ru.user_id = u.id join rto_offices ro')) {
          return attachMeta(
            state.rto_users.map((ru) => {
              const u = state.users.find((x) => x.id === ru.user_id) || {};
              const ro = state.rto_offices.find((o) => o.id === ru.rto_office_id) || {};
              return { ...ru, email: u.email, phone: u.phone, is_active: u.is_active, rto_code: ro.rto_code, rto_office_name: ro.office_name, rto_city: ro.city, rto_state: ro.state, rto_state_code: ro.state_code, rto_office_verified: ro.is_verified, rto_directory_source: ro.directory_source };
            })
          );
        }
        if (low.startsWith('update rto_users set approval_status = $1')) {
          const ru = state.rto_users.find((r) => Number(r.id) === Number(params[14]));
          if (ru) ru.approval_status = params[0];
          return attachMeta([], ru ? 1 : 0);
        }
        if (low.startsWith('update rto_verification_documents') || low.startsWith('insert into rto_approval_history')) {
          return attachMeta([], 1);
        }

        // Drivers & Documents
        if (low.includes('select id, full_name, verification_status, rto_office_id from drivers where user_id')) {
          return attachMeta(state.drivers.filter((d) => Number(d.user_id) === Number(params[0])).slice(0, 1));
        }
        if (low.includes('select id, full_name, verification_status, is_online from drivers where user_id')) {
          return attachMeta(state.drivers.filter((d) => Number(d.user_id) === Number(params[0])).slice(0, 1));
        }
        if (low.startsWith('select id from drivers where user_id = $1')) {
          return attachMeta(state.drivers.filter((d) => Number(d.user_id) === Number(params[0])).slice(0, 1));
        }
        if (low.startsWith('select id, full_name from patients where user_id = $1')) return attachMeta([]);
        if (low.startsWith('insert into drivers')) {
          const id = ++state.seq.drivers;
          state.drivers.push({
            id,
            user_id: Number(params[0]),
            full_name: params[1],
            phone_number: params[2],
            email: params[3],
            driving_license_no: params[4],
            service_area: params[5],
            rto_office_id: Number(params[12]),
            selected_state_code: params[13],
            selected_state_name: params[14],
            selected_rto_code: params[15],
            selected_rto_name: params[16],
            verification_status: 'pending',
            is_online: false
          });
          return attachMeta([{ id }], 1);
        }
        if (low.startsWith('insert into driver_rto_assignments')) {
          const id = ++state.seq.driver_rto_assignments;
          state.driver_rto_assignments.push({ id, driver_id: Number(params[0]), rto_office_id: Number(params[1]), is_active: true });
          return attachMeta([{ id }], 1);
        }
        if (low.startsWith('insert into ambulances')) {
          const id = ++state.seq.ambulances;
          state.ambulances.push({ id, driver_id: Number(params[0]), registration_number: params[1], ambulance_type: params[2] });
          return attachMeta([{ id }], 1);
        }
        if (low.startsWith('insert into driver_locations')) return attachMeta([], 1);
        if (low.startsWith('insert into driver_documents')) {
          const id = ++state.seq.driver_documents;
          state.driver_documents.push({ id, driver_id: Number(params[0]), document_type: params[1], verification_status: 'pending', storage_path: params[3], file_name: params[6], mime_type: params[8], document_url: params[5] });
          return attachMeta([{ id }], 1);
        }
        if (low.includes('from drivers d left join ambulances a on d.id = a.driver_id left join driver_locations') && low.includes('where d.user_id = $1')) {
          return attachMeta(
            state.drivers
              .filter((d) => Number(d.user_id) === Number(params[0]))
              .map((d) => {
                const a = state.ambulances.find((x) => x.driver_id === d.id) || {};
                const ro = state.rto_offices.find((o) => o.id === d.rto_office_id) || {};
                return { ...d, registration_number: a.registration_number, ambulance_type: a.ambulance_type, rto_code: ro.rto_code, rto_office_name: ro.office_name, rto_state: ro.state, rto_state_code: ro.state_code };
              })
          );
        }
        if (low.includes('from drivers d left join driver_rto_assignments dra') && low.includes('order by case d.verification_status')) {
          const officeId = Number(params[0]);
          return attachMeta(
            state.drivers
              .filter((d) => Number(d.rto_office_id) === officeId)
              .map((d) => {
                const ro = state.rto_offices.find((o) => o.id === d.rto_office_id) || {};
                const a = state.ambulances.find((x) => x.driver_id === d.id) || {};
                return { ...d, rto_code: ro.rto_code, rto_office_name: ro.office_name, rto_state: ro.state, registration_number: a.registration_number, ambulance_type: a.ambulance_type };
              })
          );
        }
        if (low.includes('from driver_documents where driver_id = any')) {
          const set = new Set((params[0] || []).map(Number));
          return attachMeta(state.driver_documents.filter((dd) => set.has(Number(dd.driver_id))));
        }
        if (low.includes('from driver_documents where driver_id = $1')) {
          return attachMeta(state.driver_documents.filter((dd) => Number(dd.driver_id) === Number(params[0])));
        }
        if (low === 'select id, full_name, rto_office_id from drivers where id = $1 for update') {
          const drv = state.drivers.find((d) => Number(d.id) === Number(params[0]));
          return attachMeta(drv ? [{ id: drv.id, full_name: drv.full_name, rto_office_id: drv.rto_office_id }] : []);
        }
        if (low === 'select * from drivers where id = $1 for update') {
          const drv = state.drivers.find((d) => Number(d.id) === Number(params[0]));
          return attachMeta(drv ? [{ ...drv }] : []);
        }
        if (low.includes('from ambulances') && low.includes('where driver_id = $1')) {
          const amb = state.ambulances.find((a) => Number(a.driver_id) === Number(params[0]));
          return attachMeta(amb ? [{ ambulance_id: amb.id, ...amb }] : []);
        }
        if (low.includes('from driver_rto_assignments') && low.includes('where driver_id = $1 and is_active = true')) {
          const dra = state.driver_rto_assignments.find((x) => Number(x.driver_id) === Number(params[0]) && x.is_active);
          return attachMeta(dra ? [{ rto_office_id: dra.rto_office_id }] : []);
        }
        if (low === 'select * from driver_documents where id = $1 and driver_id = $2 for update') {
          return attachMeta(state.driver_documents.filter((dd) => Number(dd.id) === Number(params[0]) && Number(dd.driver_id) === Number(params[1])).slice(0, 1));
        }
        if (low.startsWith('select id, full_name, verification_status as previous_status, rto_office_id from drivers where id = $1 for update')) {
          const drv = state.drivers.find((d) => Number(d.id) === Number(params[0]));
          return attachMeta(drv ? [{ id: drv.id, full_name: drv.full_name, previous_status: drv.verification_status, rto_office_id: drv.rto_office_id }] : []);
        }
        if (low.startsWith("update driver_documents set verification_status = 'approved'")) {
          state.driver_documents
            .filter((dd) => Number(dd.driver_id) === Number(params[1]) && dd.verification_status === 'pending')
            .forEach((dd) => {
              dd.verification_status = 'approved';
              dd.verified_by_user_id = params[0];
              dd.verified_at = new Date();
            });
          return attachMeta([], 1);
        }
        if (low.startsWith('update driver_documents set verification_status = $1') && low.includes('where id = $4')) {
          const d = state.driver_documents.find((dd) => Number(dd.id) === Number(params[3]));
          if (d) d.verification_status = params[0];
          return attachMeta([], 1);
        }
        if (low.startsWith('update driver_documents set verification_status = $1') && low.includes('where driver_id = $4')) {
          state.driver_documents.filter((dd) => Number(dd.driver_id) === Number(params[3])).forEach((dd) => (dd.verification_status = params[0]));
          return attachMeta([], 1);
        }
        if (low.startsWith('update drivers set verification_status = $1')) {
          const d = state.drivers.find((x) => Number(x.id) === Number(params[3]));
          if (d) d.verification_status = params[0];
          return attachMeta([], 1);
        }
        if (low.startsWith('update drivers set is_online = $1')) {
          const d = state.drivers.find((x) => Number(x.id) === Number(params[1]));
          if (d) d.is_online = Boolean(params[0]);
          return attachMeta([], 1);
        }
        if (low.startsWith('insert into driver_verification_history')) {
          state.driver_verification_history.push({ id: ++state.seq.driver_verification_history, driver_id: params[0], new_status: params[3] || params[4] });
          return attachMeta([], 1);
        }
        if (low.includes('from drivers d left join ambulances a on d.id = a.driver_id') && low.includes('where d.id = $1')) {
          const d = state.drivers.find((x) => Number(x.id) === Number(params[0]));
          const ro = d ? state.rto_offices.find((o) => o.id === d.rto_office_id) || {} : {};
          return attachMeta(d ? [{ ...d, rto_code: ro.rto_code, rto_office_name: ro.office_name, rto_state: ro.state, rto_state_code: ro.state_code }] : []);
        }
        if (low.startsWith('update drivers set')) {
          const d = state.drivers.find((x) => Number(x.id) === Number(params[15]));
          if (d) {
            d.rto_office_id = Number(params[10]);
            d.selected_state_code = params[16] || d.selected_state_code;
            d.selected_state_name = params[17] || d.selected_state_name;
            d.selected_rto_code = params[18] || d.selected_rto_code;
            d.selected_rto_name = params[19] || d.selected_rto_name;
          }
          return attachMeta([], 1);
        }
        if (low.startsWith('update driver_rto_assignments set is_active = false')) return attachMeta([], 1);

        throw new Error(`Unhandled SQL in Pan-India suite: ${sql}`);
      };
    }

    return { createInMemoryQueryRunner: runner, createInMemoryPostgresState: initState };
  })();

  return { state: createInMemoryPostgresState(), runner: createInMemoryQueryRunner };
}

async function runSuite() {
  const tempCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pattrack-rto-test-cache-'));
  process.env.RTO_DIRECTORY_CACHE_DIR = tempCacheDir;

  const dbMod = require('../config/db');
  const realQuery = dbMod.query;
  const realGetTx = dbMod.getTransactionConnection;
  const realPool = dbMod.pool;

  const { state, runner } = createInMemoryStateWithSeededOffices();
  const runSql = runner(state);
  dbMod.query = runSql;
  dbMod.getTransactionConnection = async () => ({
    query: runSql,
    execute: async (sql, params) => [await runSql(sql, params), null],
    async commit() {},
    async rollback() {},
    release() {}
  });

  for (const mod of [
    '../services/rtoDirectoryService',
    '../middlewares/authMiddleware',
    '../controllers/rtoDirectoryController',
    '../controllers/authController',
    '../controllers/platformAdminController',
    '../controllers/rtoController',
    '../controllers/driverController',
    '../routes/rtoDirectoryRoutes',
    '../routes/authRoutes',
    '../routes/rtoRoutes',
    '../routes/driverRoutes'
  ]) {
    delete require.cache[require.resolve(mod)];
  }

  const rtoDirService = require('../services/rtoDirectoryService');
  rtoDirService.clearDirectoryCache({ includeDisk: true });

  const app = express();
  app.use(express.json());
  app.use('/api/rto-directory', require('../routes/rtoDirectoryRoutes'));
  app.use('/api/auth', require('../routes/authRoutes'));
  app.use('/api/rto', require('../routes/rtoRoutes'));
  app.use('/api/driver', require('../routes/driverRoutes'));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const BASE = `http://127.0.0.1:${server.address().port}`;

  async function reqJson(method, apiPath, body = null, token = null) {
    const headers = { Accept: 'application/json' };
    if (body !== null) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${BASE}${apiPath}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }

  const uploadsDir = path.join(__dirname, '..', 'secure_uploads');
  const beforeFiles = new Set(fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : []);

  let passed = 0;
  const check = async (label, fn) => {
    await fn();
    passed += 1;
    console.log(`  ✅ ${label}`);
  };

  try {
    let adminToken = null;
    let kaOfficerToken = null;
    let kaDriverToken = null;
    let kaDriverId = null;

    await check('[1] Load all 36 Indian States & Union Territories (28 States + 8 UTs)', async () => {
      const res = await reqJson('GET', '/api/rto-directory/states');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.data.count, 36);
      assert.strictEqual(res.data.totalStates, 28);
      assert.strictEqual(res.data.totalUnionTerritories, 8);
      assert.ok(res.data.states.some((s) => s.stateCode === 'MH' && s.stateName === 'Maharashtra'));
      assert.ok(res.data.states.some((s) => s.stateCode === 'KA' && s.stateName === 'Karnataka'));
      assert.ok(res.data.states.some((s) => s.stateCode === 'DL' && s.stateName === 'Delhi'));
      assert.ok(res.data.states.some((s) => s.stateCode === 'AN' && s.stateName === 'Andaman and Nicobar Islands'));
      assert.ok(res.data.states.some((s) => s.stateCode === 'LA' && s.stateName === 'Ladakh'));

      const searchKa = await reqJson('GET', '/api/rto-directory/states?q=Karnataka');
      assert.strictEqual(searchKa.data.count, 1);
      assert.strictEqual(searchKa.data.states[0].stateCode, 'KA');
    });

    await check('[2] Maharashtra (MH) fetches Maharashtra RTOs only & distinguishes verified vs directory records', async () => {
      const mh = await reqJson('GET', '/api/rto-directory/offices?stateCode=MH');
      assert.strictEqual(mh.status, 200);
      assert.strictEqual(mh.data.state.stateCode, 'MH');
      assert.ok(mh.data.offices.length >= 50);
      assert.ok(mh.data.offices.every((o) => o.stateCode === 'MH' && o.rtoCode.startsWith('MH-')));
      const mh05 = mh.data.offices.find((o) => o.rtoCode === 'MH-05');
      assert.strictEqual(mh05.pattrackOfficeId, 5);
      assert.strictEqual(mh05.isVerified, true);
      assert.strictEqual(mh05.verificationStatus, 'verified_in_pattrack');
      assert.ok(mh.data.offices.some((o) => o.rtoCode === 'MH-12' && o.verificationStatus === 'directory_unverified'));
      assert.ok(mh.data.source.sourceUrl && mh.data.source.lastCheckedAt);
      assert.strictEqual(mh.data.source.isOfficialSource, false);
    });

    await check('[3] Karnataka (KA) fetches Karnataka RTOs only (no Maharashtra offices)', async () => {
      const ka = await reqJson('GET', '/api/rto-directory/offices?stateCode=KA');
      assert.strictEqual(ka.status, 200);
      assert.strictEqual(ka.data.state.stateCode, 'KA');
      assert.ok(ka.data.offices.length >= 60);
      assert.ok(ka.data.offices.every((o) => o.stateCode === 'KA' && o.rtoCode.startsWith('KA-')));
      assert.ok(ka.data.offices.some((o) => o.rtoCode === 'KA-01'));
      assert.ok(ka.data.offices.some((o) => o.rtoCode === 'KA-05'));
      assert.strictEqual(ka.data.offices.some((o) => o.rtoCode.startsWith('MH-')), false);
    });

    await check('[4] Delhi (DL) & Andaman & Nicobar Islands (AN) return valid state-scoped RTOs', async () => {
      const dl = await reqJson('GET', '/api/rto-directory/offices?stateCode=DL');
      assert.strictEqual(dl.status, 200);
      assert.ok(dl.data.offices.length >= 10);
      assert.ok(dl.data.offices.every((o) => o.rtoCode.startsWith('DL-')));
      assert.ok(dl.data.offices.some((o) => o.rtoCode === 'DL-01'));

      const an = await reqJson('GET', '/api/rto-directory/offices?stateCode=AN');
      assert.strictEqual(an.status, 200);
      assert.ok(an.data.offices.length >= 1);
      assert.ok(an.data.offices.some((o) => o.rtoCode === 'AN-01'));
    });

    await check('[5] Mobile & RTO Portal dependent State/RTO UIs share /rto-directory endpoints and clear RTO on state change', async () => {
      const webSel = fs.readFileSync(path.join(__dirname, '..', '..', 'rto-portal', 'src', 'components', 'StateRtoSelector.jsx'), 'utf8');
      const mobSel = fs.readFileSync(path.join(__dirname, '..', '..', 'mobile', 'src', 'components', 'StateRtoPickerModal.js'), 'utf8');
      const drvReg = fs.readFileSync(path.join(__dirname, '..', '..', 'mobile', 'src', 'screens', 'auth', 'DriverRegisterScreen.js'), 'utf8');
      const drvProf = fs.readFileSync(path.join(__dirname, '..', '..', 'mobile', 'src', 'screens', 'common', 'AccountProfileScreen.js'), 'utf8');
      const portalAuth = fs.readFileSync(path.join(__dirname, '..', '..', 'rto-portal', 'src', 'components', 'AuthPortal.jsx'), 'utf8');

      assert.ok(webSel.includes('/rto-directory/states') && webSel.includes('/rto-directory/offices?stateCode='));
      assert.ok(mobSel.includes('/rto-directory/states') && mobSel.includes('/rto-directory/offices?stateCode='));
      assert.ok(webSel.includes("rtoCode: ''") && webSel.includes('rtoOfficeId: null'));
      assert.ok(mobSel.includes("rtoCode: ''") && mobSel.includes('rtoOfficeId: null'));
      assert.ok(drvReg.includes('StateRtoPickerModal') && !drvReg.includes('/auth/rto-offices'));
      assert.ok(drvProf.includes('StateRtoPickerModal') && !drvProf.includes('/auth/rto-offices'));
      assert.ok(portalAuth.includes('StateRtoSelector') && !portalAuth.includes('/rto/offices'));
    });

    await check('[6] Search RTOs by code (with/without hyphen) and by office name', async () => {
      const byCode = await reqJson('GET', '/api/rto-directory/offices?stateCode=MH&q=MH05');
      assert.strictEqual(byCode.status, 200);
      assert.strictEqual(byCode.data.offices.length, 1);
      assert.strictEqual(byCode.data.offices[0].rtoCode, 'MH-05');

      const byName = await reqJson('GET', '/api/rto-directory/offices?stateCode=MH&q=Kalyan');
      assert.strictEqual(byName.status, 200);
      assert.ok(byName.data.offices.some((o) => o.rtoCode === 'MH-05'));

      const byKaName = await reqJson('GET', '/api/rto-directory/offices?stateCode=KA&q=Jayanagar');
      assert.strictEqual(byKaName.status, 200);
      assert.ok(byKaName.data.offices.some((o) => o.rtoCode === 'KA-05'));
    });

    await check('[7] Invalid State/RTO combinations and fabricated RTO codes are rejected with 400', async () => {
      assert.strictEqual((await reqJson('GET', '/api/rto-directory/offices?stateCode=ZZ')).status, 400);
      assert.strictEqual((await reqJson('GET', '/api/rto-directory/offices')).status, 400);

      const badComboDriver = await reqJson('POST', '/api/auth/register/driver', {
        fullName: 'Bad Combo',
        email: 'badcombo@pattrack.test',
        phone: '9888800001',
        password: 'Password123!',
        drivingLicenseNo: 'DL-BAD',
        stateCode: 'MH',
        rtoCode: 'KA-05',
        ambulanceRegistrationNumber: 'MH05XX0001',
        ambulanceType: 'Basic Life Support (BLS)'
      });
      assert.strictEqual(badComboDriver.status, 400);
      assert.strictEqual(badComboDriver.data.code, 'INVALID_STATE_RTO_COMBINATION');

      const badIdCombo = await reqJson('POST', '/api/auth/register/driver', {
        fullName: 'Bad ID Combo',
        email: 'badid@pattrack.test',
        phone: '9888800002',
        password: 'Password123!',
        drivingLicenseNo: 'DL-BAD2',
        stateCode: 'KA',
        rtoOfficeId: 5, // id=5 belongs to MH-05
        ambulanceRegistrationNumber: 'KA05XX0002',
        ambulanceType: 'Basic Life Support (BLS)'
      });
      assert.strictEqual(badIdCombo.status, 400);
      assert.strictEqual(badIdCombo.data.code, 'INVALID_STATE_RTO_COMBINATION');

      const fakeCodeDriver = await reqJson('POST', '/api/auth/register/driver', {
        fullName: 'Fake Code',
        email: 'fake@pattrack.test',
        phone: '9888800003',
        password: 'Password123!',
        drivingLicenseNo: 'DL-FAKE',
        stateCode: 'KA',
        rtoCode: 'KA-999',
        ambulanceRegistrationNumber: 'KA99XX0003',
        ambulanceType: 'Basic Life Support (BLS)'
      });
      assert.strictEqual(fakeCodeDriver.status, 400);
      assert.strictEqual(fakeCodeDriver.data.code, 'INVALID_STATE_RTO_COMBINATION');
    });

    await check('[8] External provider failure serves previously cached Karnataka data with isCachedFallback notice', async () => {
      rtoDirService.setHttpFetchImplementation(async () => {
        throw new Error('Simulated upstream outage');
      });
      try {
        const cachedKa = await reqJson('GET', '/api/rto-directory/offices?stateCode=KA&refresh=true');
        assert.strictEqual(cachedKa.status, 200);
        assert.strictEqual(cachedKa.data.source.cacheStatus, 'stale_fallback');
        assert.strictEqual(cachedKa.data.source.isCachedFallback, true);
        assert.ok(cachedKa.data.source.warning.toLowerCase().includes('cached'));
        assert.ok(cachedKa.data.offices.some((o) => o.rtoCode === 'KA-05'));

        // Uncached cold state without seeded DB records returns clean 503 error
        const coldState = await reqJson('GET', '/api/rto-directory/offices?stateCode=GA');
        assert.strictEqual(coldState.status, 503);
        assert.strictEqual(coldState.data.code, 'RTO_DIRECTORY_UNAVAILABLE');
      } finally {
        rtoDirService.setHttpFetchImplementation(null);
      }
    });

    await check('[9] & [10] Non-Maharashtra (KA-05) Officer -> Admin Approval (lazy single-row provision) -> KA-05 Driver flow', async () => {
      // Admin one-time setup
      const adminRes = await reqJson('POST', '/api/rto/platform/auth/register', {
        fullName: 'Pan-India Super Admin',
        email: 'panindia.admin@pattrack.test',
        phone: '9999911111',
        password: 'AdminPass123!'
      });
      assert.strictEqual(adminRes.status, 201);
      adminToken = adminRes.data.accessToken;

      const beforeCount = state.rto_offices.length; // 9 seeded MH offices
      assert.strictEqual(beforeCount, 9);

      // Register KA-05 officer (Jayanagar, Bengaluru South) via stateCode + rtoCode only (no pattrackOfficeId yet)
      const fd = new FormData();
      fd.append('fullName', 'Bengaluru Officer KA05');
      fd.append('email', 'officer.ka05@pattrack.test');
      fd.append('phone', '9888822201');
      fd.append('stateCode', 'KA');
      fd.append('rtoCode', 'KA-05');
      fd.append('designation', 'RTO Inspector');
      fd.append('badgeNumber', 'KA05-MVI-901');
      fd.append('password', 'OfficerPass123');
      fd.append('governmentIdDocument', new Blob([minimalPng()], { type: 'image/png' }), 'gov.png');

      const offRes = await fetch(`${BASE}/api/rto/auth/register`, { method: 'POST', body: fd });
      const offJson = await offRes.json();
      assert.strictEqual(offRes.status, 201);
      assert.strictEqual(offJson.office.rto_code, 'KA-05');
      assert.strictEqual(offJson.office.state_code, 'KA');

      // Lazy provisioning: ONLY 1 row inserted (now 10 total, NOT 67 Karnataka rows)
      assert.strictEqual(state.rto_offices.length, 10);

      // Pending officer cannot log in before Admin approves
      const pendingLogin = await reqJson('POST', '/api/rto/auth/login', { loginId: 'officer.ka05@pattrack.test', password: 'OfficerPass123' });
      assert.strictEqual(pendingLogin.status, 403);

      // Admin sees correct State & RTO details in Officer Applications
      const apps = await reqJson('GET', '/api/rto/platform/applications?status=all', null, adminToken);
      assert.strictEqual(apps.status, 200);
      const kaApp = apps.data.applications.find((a) => a.rto_code === 'KA-05');
      assert.ok(kaApp);
      assert.strictEqual(kaApp.rto_state, 'Karnataka');
      assert.strictEqual(kaApp.rto_state_code, 'KA');

      // Admin approves KA-05 officer
      const dec = await reqJson('POST', `/api/rto/platform/applications/${kaApp.id}/decision`, { action: 'approve' }, adminToken);
      assert.strictEqual(dec.status, 200);

      // Approved KA-05 officer logs in directly
      const loginKa = await reqJson('POST', '/api/rto/auth/login', { loginId: 'officer.ka05@pattrack.test', password: 'OfficerPass123' });
      assert.strictEqual(loginKa.status, 200);
      kaOfficerToken = loginKa.data.accessToken;

      // Cross-RTO check: KA-05 officer blocked from MH-05 dashboard (403)
      const crossDash = await reqJson('GET', '/api/rto/dashboard?rtoOfficeId=5', null, kaOfficerToken);
      assert.strictEqual(crossDash.status, 403);

      // Register Driver selecting Karnataka KA-05 dynamically
      const drvRes = await reqJson('POST', '/api/auth/register/driver', {
        fullName: 'Bengaluru Driver KA05',
        email: 'driver.ka05@pattrack.test',
        phone: '9777722201',
        password: 'Password123!',
        drivingLicenseNo: 'KA05-DL-2026',
        serviceArea: 'Jayanagar',
        stateCode: 'KA',
        rtoCode: 'KA-05',
        ambulanceRegistrationNumber: 'KA05AM9901',
        ambulanceType: 'Advanced Life Support (ALS)'
      });
      assert.strictEqual(drvRes.status, 201);
      kaDriverToken = drvRes.data.accessToken;
      kaDriverId = drvRes.data.user.driverId;

      // Pending driver cannot go online (even after picking dynamic RTO)
      const blk = await reqJson('POST', '/api/driver/availability', { isOnline: true }, kaDriverToken);
      assert.strictEqual(blk.status, 403);

      // KA-05 driver uploads DL
      const upFd = new FormData();
      upFd.append('document_type', 'driving_license');
      upFd.append('document', new Blob([minimalPng()], { type: 'image/png' }), 'dl.png');
      const upRes = await fetch(`${BASE}/api/driver/documents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${kaDriverToken}` },
        body: upFd
      });
      const upData = await upRes.json();
      assert.strictEqual(upRes.status, 201);

      // KA-05 officer lists drivers & approves doc + driver
      const listDrv = await reqJson('GET', '/api/rto/drivers', null, kaOfficerToken);
      assert.strictEqual(listDrv.status, 200);
      assert.ok(listDrv.data.drivers.some((d) => d.id === kaDriverId && d.rto_code === 'KA-05'));

      assert.strictEqual(
        (await reqJson('POST', `/api/rto/drivers/${kaDriverId}/documents/${upData.document.id}/verify`, { action: 'approve' }, kaOfficerToken)).status,
        200
      );
      assert.strictEqual(
        (await reqJson('POST', `/api/rto/drivers/${kaDriverId}/verify`, { action: 'approve' }, kaOfficerToken)).status,
        200
      );

      // Now driver logs in & toggles Online -> 200
      const drvLogin = await reqJson('POST', '/api/auth/login', {
        loginId: 'driver.ka05@pattrack.test',
        password: 'Password123!',
        targetRole: 'driver'
      });
      assert.strictEqual(drvLogin.status, 200);
      assert.strictEqual(drvLogin.data.user.driverVerificationStatus, 'verified');
      const onRes = await reqJson('POST', '/api/driver/availability', { isOnline: true }, drvLogin.data.accessToken);
      assert.strictEqual(onRes.status, 200);
      assert.strictEqual(onRes.data.isOnline, true);

      // Still only 10 rows in rto_offices (9 MH seeded + 1 KA-05 selected)
      assert.strictEqual(state.rto_offices.length, 10);
    });

    await check('[11] & [12] Live Supabase PostgreSQL rollback-only verification preserves existing RTO offices', async () => {
      dbMod.query = realQuery;
      dbMod.getTransactionConnection = realGetTx;
      const client = await realPool.connect();
      try {
        const beforeRows = await client.query('SELECT id, rto_code, state_code, is_verified FROM rto_offices ORDER BY id');
        const beforeCount = beforeRows.rows.length;
        assert.ok(beforeCount >= 9);
        assert.ok(!beforeRows.rows.some((r) => r.rto_code === 'KA-05'));

        await client.query('BEGIN');
        const txConn = {
          query: async (text, p) => (await client.query(text, p)).rows
        };
        const res = await rtoDirService.resolveOrProvisionSelectedRto(txConn, {
          stateCode: 'KA',
          rtoCode: 'KA-05'
        });
        assert.strictEqual(res.rtoCode, 'KA-05');
        assert.strictEqual(res.stateCode, 'KA');
        assert.strictEqual(res.office.rto_code, 'KA-05');

        const midCount = await client.query('SELECT COUNT(*)::int AS cnt FROM rto_offices');
        assert.strictEqual(midCount.rows[0].cnt, beforeCount + 1);
        await client.query('ROLLBACK');

        const afterCount = await client.query('SELECT COUNT(*)::int AS cnt FROM rto_offices');
        assert.strictEqual(afterCount.rows[0].cnt, beforeCount);
      } finally {
        client.release();
        dbMod.query = runSql;
        dbMod.getTransactionConnection = async () => ({
          query: runSql,
          execute: async (sql, params) => [await runSql(sql, params), null],
          async commit() {},
          async rollback() {},
          release() {}
        });
      }
    });

    console.log(`\n🎉 COMPLETED ALL ${passed} PAN-INDIA DYNAMIC STATE & RTO TEST GROUPS SUCCESSFULLY!\n`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rtoDirService.setHttpFetchImplementation(null);
    if (fs.existsSync(uploadsDir)) {
      for (const entry of ['rto-officers', 'drivers']) {
        const sub = path.join(uploadsDir, entry);
        if (fs.existsSync(sub) && !beforeFiles.has(entry)) {
          fs.rmSync(sub, { recursive: true, force: true });
        }
      }
    }
    try {
      fs.rmSync(tempCacheDir, { recursive: true, force: true });
    } catch (_) {}
    dbMod.query = realQuery;
    dbMod.getTransactionConnection = realGetTx;
    await realPool.end().catch(() => {});
  }
}

if (require.main === module) {
  runSuite().catch((err) => {
    console.error('❌ PAN-INDIA RTO SUITE FAILED:', err);
    process.exit(1);
  });
}

module.exports = { runSuite };
