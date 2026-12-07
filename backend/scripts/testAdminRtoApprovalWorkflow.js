/**
 * PATTRACK — COMPLETE 12-STEP ADMIN & RTO OFFICER APPROVAL WORKFLOW E2E TEST
 * ──────────────────────────────────────────────────────────────────────────
 * Exercises real Express routers, real auth/RBAC middleware, real JWT + bcrypt,
 * real Multer multipart uploads + magic-byte/SHA-256 private vault storage, and
 * real controllers across all 12 required workflow scenarios without mutating
 * Supabase production data or legacy MySQL `pattrack_db`.
 */

process.env.DB_NAME = 'pattrack_pg_test';
process.env.STORAGE_PROVIDER = 'local';
process.env.DISABLE_BACKGROUND_JOBS = 'true';
process.env.JWT_SECRET = 'pattrack_test_jwt_secret_key_for_workflow_suite_2026';

const assert = require('assert');
const express = require('express');
const fs = require('fs');
const path = require('path');

function minimalPng() {
  return Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex'
  );
}

function createInMemoryPostgresState() {
  const seq = {
    users: 100,
    user_roles: 100,
    platform_admins: 1,
    platform_admin_sessions: 1,
    platform_admin_audit_logs: 1,
    refresh_tokens: 1,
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
    secure_file_registry: 1,
    rto_offices: 10
  };

  return {
    seq,
    users: [],
    user_roles: [],
    platform_admins: [],
    platform_admin_sessions: [],
    platform_admin_audit_logs: [],
    refresh_tokens: [],
    rto_offices: [
      {
        id: 5,
        rto_code: 'MH-05',
        office_name: 'Kalyan RTO',
        city: 'Kalyan',
        district: 'Thane',
        state: 'Maharashtra',
        address: 'Kalyan West, Thane',
        contact_phone: '02512200005',
        official_email: 'mh05@rto.gov.in',
        latitude: '19.2403',
        longitude: '73.1305',
        state_code: 'MH',
        directory_source: 'pattrack_seeded_verified',
        directory_verification_status: 'verified_in_pattrack',
        is_verified: true,
        is_active: true
      },
      {
        id: 4,
        rto_code: 'MH-04',
        office_name: 'Thane RTO',
        city: 'Thane',
        district: 'Thane',
        state: 'Maharashtra',
        state_code: 'MH',
        directory_source: 'pattrack_seeded_verified',
        directory_verification_status: 'verified_in_pattrack',
        address: 'Thane West',
        contact_phone: '02225340004',
        official_email: 'mh04@rto.gov.in',
        latitude: '19.2183',
        longitude: '72.9781',
        is_verified: true,
        is_active: true
      }
    ],
    rto_jurisdictions: [
      { id: 1, rto_office_id: 5, locality_name: 'Kalyan', taluka_or_zone: 'Kalyan', primary_pincode: '421301', pincodes: '421301', priority_order: 1, is_active: true },
      { id: 2, rto_office_id: 5, locality_name: 'Badlapur', taluka_or_zone: 'Ambernath', primary_pincode: '421503', pincodes: '421503', priority_order: 2, is_active: true },
      { id: 3, rto_office_id: 4, locality_name: 'Thane City', taluka_or_zone: 'Thane', primary_pincode: '400601', pincodes: '400601', priority_order: 1, is_active: true }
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
    emergency_requests: [
      {
        id: 501,
        request_code: 'EMG-MH05-001',
        status: 'searching',
        pickup_latitude: '19.1467',
        pickup_longitude: '73.2511',
        pickup_address: 'Katrap, Badlapur',
        assigned_rto_office_id: 5,
        jurisdiction_status: 'resolved',
        jurisdiction_resolution_method: 'pincode_exact',
        jurisdiction_matched_locality: 'Badlapur',
        created_at: new Date(),
        updated_at: new Date()
      },
      {
        id: 401,
        request_code: 'EMG-MH04-001',
        status: 'searching',
        pickup_latitude: '19.2183',
        pickup_longitude: '72.9781',
        pickup_address: 'Gokhale Road, Thane',
        assigned_rto_office_id: 4,
        jurisdiction_status: 'resolved',
        jurisdiction_resolution_method: 'pincode_exact',
        jurisdiction_matched_locality: 'Thane City',
        created_at: new Date(),
        updated_at: new Date()
      }
    ]
  };
}

function createInMemoryQueryRunner(state) {
  function attachMeta(rows, rowCountOverride = null) {
    const out = Array.isArray(rows) ? [...rows] : [];
    out.rowCount = rowCountOverride !== null ? rowCountOverride : out.length;
    out.affectedRows = out.rowCount;
    if (out.length > 0 && out[0]?.id !== undefined) out.insertId = out[0].id;
    return out;
  }

  return async function runSql(rawSql, params = []) {
    const sql = String(rawSql).replace(/\s+/g, ' ').trim();
    const low = sql.toLowerCase();

    if (
      low.startsWith('select pg_advisory_xact_lock') ||
      low === 'select 1 as healthy' ||
      low.startsWith('begin') ||
      low === 'commit' ||
      low === 'rollback'
    ) {
      return attachMeta([]);
    }

    // ─── Platform setup & auth checks ─────────────────────────────
    if (low.includes('from platform_admins') && low.includes('user_admin_count')) {
      return attachMeta([
        {
          pa_count: state.platform_admins.length,
          user_admin_count: state.users.filter((u) => u.role === 'platform_admin').length
        }
      ]);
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

    // ─── Users & Roles queries ────────────────────────────────────
    if (low.startsWith('select id, role from users where lower(email) = $1 or phone = $2')) {
      const m = state.users.filter((u) => u.email.toLowerCase() === String(params[0]).toLowerCase() || u.phone === params[1]);
      return attachMeta(m.slice(0, 1).map((u) => ({ id: u.id, role: u.role })));
    }
    if (low.startsWith('select id from users where lower(email) = $1 or phone = $2')) {
      const m = state.users.filter((u) => u.email.toLowerCase() === String(params[0]).toLowerCase() || u.phone === params[1]);
      return attachMeta(m.slice(0, 1).map((u) => ({ id: u.id })));
    }
    if (low.startsWith('select id, email, phone, password_hash, role, is_active, token_invalid_before from users where lower(email) = $1 or phone = $2')) {
      const m = state.users.filter((u) => u.email.toLowerCase() === String(params[0]).toLowerCase() || u.phone === params[1]);
      return attachMeta(m);
    }
    if (low.startsWith('select * from users where lower(email) = lower($1) or phone = $2')) {
      const m = state.users.filter((u) => u.email.toLowerCase() === String(params[0]).toLowerCase() || u.phone === params[1]);
      return attachMeta(m.slice(0, 1));
    }
    if (low.startsWith('select role, password_hash from users where lower(email) = lower($1) or phone = $2')) {
      const m = state.users.filter((u) => u.email.toLowerCase() === String(params[0]).toLowerCase() || u.phone === params[1]);
      return attachMeta(m.slice(0, 1).map((u) => ({ role: u.role, password_hash: u.password_hash })));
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

    // ─── Inserts & Updates for Users / Admins / Sessions / Tokens ─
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
      const userId = Number(params[2]);
      const u = state.users.find((x) => Number(x.id) === userId);
      if (u) {
        u.is_active = Boolean(params[0]);
        if (params[1] === false) u.token_invalid_before = new Date();
        u.updated_at = new Date();
      }
      return attachMeta([], u ? 1 : 0);
    }
    if (low.startsWith('update users set last_login_at')) {
      const u = state.users.find((x) => Number(x.id) === Number(params[0]));
      if (u) u.last_login_at = new Date();
      return attachMeta([], u ? 1 : 0);
    }
    if (low.startsWith('insert into user_roles')) {
      const userId = Number(params[0]);
      const role = low.includes("'platform_admin'") ? 'platform_admin' : low.includes("'rto_officer'") ? 'rto_officer' : params[1];
      const isActive = low.includes(', true') ? true : low.includes(', false') ? false : Boolean(params[1]);
      const existing = state.user_roles.find((ur) => Number(ur.user_id) === userId && ur.role === role);
      if (existing) {
        if (!low.includes('do nothing')) existing.is_active = isActive;
      } else {
        state.user_roles.push({ id: ++state.seq.user_roles, user_id: userId, role, is_active: isActive });
      }
      return attachMeta([], 1);
    }
    if (low.startsWith('insert into platform_admins')) {
      const id = ++state.seq.platform_admins;
      const row = {
        id,
        user_id: Number(params[0]),
        full_name: params[1],
        title: 'Pattrack Super Administrator',
        is_active: true,
        created_source: 'portal_initial_setup',
        created_at: new Date()
      };
      state.platform_admins.push(row);
      return attachMeta([row], 1);
    }
    if (low.startsWith('insert into platform_admin_sessions')) {
      state.platform_admin_sessions.push({
        id: ++state.seq.platform_admin_sessions,
        platform_admin_id: params[0],
        user_id: params[1],
        refresh_family_id: params[2],
        is_active: true,
        created_at: new Date()
      });
      return attachMeta([], 1);
    }
    if (low.startsWith('insert into platform_admin_audit_logs')) {
      state.platform_admin_audit_logs.push({
        id: ++state.seq.platform_admin_audit_logs,
        platform_admin_id: params[0],
        actor_user_id: params[1],
        action: params[2],
        target_type: params[3] || null,
        target_id: params[4] || null,
        details: params.find((p) => typeof p === 'string' && p.length > 20) || null,
        created_at: new Date()
      });
      return attachMeta([], 1);
    }
    if (low.startsWith('insert into refresh_tokens')) {
      state.refresh_tokens.push({
        id: ++state.seq.refresh_tokens,
        user_id: params[0],
        token_hash: params[1],
        family_id: params[2],
        expires_at: params[3],
        is_revoked: false
      });
      return attachMeta([], 1);
    }
    if (low.startsWith('update refresh_tokens')) {
      return attachMeta([], 1);
    }

    // ─── RTO Offices & Jurisdictions ──────────────────────────────
    if (low.includes('from rto_offices') && low.includes('rto_users ru')) {
      const rows = state.rto_offices.map((ro) => ({
        ...ro,
        approved_officer_count: state.rto_users.filter((ru) => ru.rto_office_id === ro.id && ru.approval_status === 'approved').length,
        pending_application_count: state.rto_users.filter((ru) => ru.rto_office_id === ro.id && ru.approval_status === 'pending').length,
        rejected_application_count: state.rto_users.filter((ru) => ru.rto_office_id === ro.id && ru.approval_status === 'rejected').length,
        resubmission_count: 0
      }));
      return attachMeta(rows);
    }
    if (low.includes('from rto_offices') && (low.includes('where id = $1') || low.includes('where upper(rto_code) = $1') || low.includes('where is_active = true'))) {
      if (low.includes('id = $1')) {
        return attachMeta(state.rto_offices.filter((o) => Number(o.id) === Number(params[0]) && o.is_active).slice(0, 1));
      }
      if (low.includes('rto_code = $1')) {
        return attachMeta(state.rto_offices.filter((o) => o.rto_code === String(params[0]).toUpperCase()).slice(0, 1));
      }
      return attachMeta(state.rto_offices);
    }
    if (low.startsWith('update rto_offices set')) {
      const targetId = Number(params[0]);
      const o = state.rto_offices.find((x) => Number(x.id) === targetId);
      if (o && low.includes('is_verified = true')) {
        o.is_verified = true;
        o.is_active = true;
        o.directory_verification_status = 'verified_in_pattrack';
      }
      return attachMeta([], o ? 1 : 0);
    }
    if (low.includes('from rto_jurisdictions') && params[0]) {
      return attachMeta(state.rto_jurisdictions.filter((j) => Number(j.rto_office_id) === Number(params[0]) && j.is_active));
    }

    // ─── RTO Users, Verification Docs & History ───────────────────
    if (low.includes('from rto_users') && low.includes('badge_number = $2')) {
      return attachMeta(
        state.rto_users.filter(
          (ru) => Number(ru.rto_office_id) === Number(params[0]) && ru.badge_number === params[1] && ru.approval_status !== 'rejected'
        )
      );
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
        role: 'rto_officer',
        is_office_admin: false,
        approval_status: 'pending',
        registration_source: 'portal_officer_registration',
        rejection_reason: null,
        resubmission_reason: null,
        review_notes: null,
        approved_by_user_id: null,
        reviewed_by_platform_user_id: null,
        approved_at: null,
        created_at: new Date(),
        updated_at: new Date()
      };
      state.rto_users.push(row);
      return attachMeta([{ id }], 1);
    }
    if (low.startsWith('insert into rto_verification_documents')) {
      const id = ++state.seq.rto_verification_documents;
      const row = {
        id,
        rto_user_id: Number(params[0]),
        rto_office_id: Number(params[1]),
        document_type: params[2],
        storage_bucket: params[3],
        storage_path: params[4],
        sha256_checksum: params[5],
        document_url: params[6],
        file_name: params[7],
        file_size_bytes: params[8],
        mime_type: params[9],
        verification_status: 'pending',
        rejection_reason: null,
        review_notes: null,
        reviewed_by_user_id: null,
        reviewed_at: null,
        created_at: new Date()
      };
      state.rto_verification_documents.push(row);
      return attachMeta([{ id }], 1);
    }
    if (low.startsWith('select id, rto_user_id, rto_office_id, document_type from rto_verification_documents where id = $1')) {
      return attachMeta(state.rto_verification_documents.filter((d) => Number(d.id) === Number(params[0])).slice(0, 1));
    }
    if (low.startsWith('update rto_verification_documents set verification_status = $1, rejection_reason = $2')) {
      const d = state.rto_verification_documents.find((x) => Number(x.id) === Number(params[4]));
      if (d) {
        d.verification_status = params[0];
        d.rejection_reason = params[1];
        d.review_notes = params[2];
        d.reviewed_by_user_id = params[3];
        d.reviewed_at = new Date();
      }
      return attachMeta([], d ? 1 : 0);
    }
    if (low.startsWith('update rto_verification_documents')) {
      const targetRtoUserId = Number(params[params.length - 1]);
      state.rto_verification_documents
        .filter((d) => Number(d.rto_user_id) === targetRtoUserId)
        .forEach((d) => {
          d.verification_status = low.includes("= 'verified'") ? 'verified' : params[0];
          d.reviewed_by_user_id = params[low.includes("= 'verified'") ? 0 : 1];
          d.reviewed_at = new Date();
          d.rejection_reason = low.includes("= 'verified'") ? null : params[2];
        });
      return attachMeta([], 1);
    }
    if (low.includes('from rto_verification_documents rvd join rto_users ru')) {
      const rows = state.rto_verification_documents
        .filter((d) => Number(d.id) === Number(params[0]))
        .map((d) => {
          const ru = state.rto_users.find((r) => r.id === d.rto_user_id) || {};
          return { ...d, user_id: ru.user_id, rto_office_id: ru.rto_office_id, application_ref: ru.application_ref };
        });
      return attachMeta(rows.slice(0, 1));
    }
    if (low.includes('from rto_verification_documents where rto_user_id = any')) {
      const idSet = new Set((params[0] || []).map(Number));
      return attachMeta(state.rto_verification_documents.filter((d) => idSet.has(Number(d.rto_user_id))).reverse());
    }
    if (low.includes('from rto_verification_documents where rto_user_id = $1')) {
      return attachMeta(state.rto_verification_documents.filter((d) => Number(d.rto_user_id) === Number(params[0])).reverse());
    }
    if (low.includes('from rto_users ru left join rto_offices ro')) {
      const rows = state.rto_users
        .filter((ru) => Number(ru.user_id) === Number(params[0]))
        .map((ru) => {
          const ro = state.rto_offices.find((o) => o.id === ru.rto_office_id) || {};
          return {
            rto_user_id: ru.id,
            rto_office_id: ru.rto_office_id,
            rto_role: ru.role,
            approval_status: ru.approval_status,
            full_name: ru.full_name,
            designation: ru.designation,
            rto_code: ro.rto_code,
            office_name: ro.office_name,
            rto_city: ro.city,
            rto_district: ro.district,
            rto_state: ro.state,
            rto_latitude: ro.latitude,
            rto_longitude: ro.longitude,
            office_active: ro.is_active,
            office_verified: ro.is_verified
          };
        });
      return attachMeta(rows);
    }
    if (low.includes('from rto_users ru join rto_offices ro') && low.includes('where ru.user_id = $1')) {
      const rows = state.rto_users
        .filter((ru) => Number(ru.user_id) === Number(params[0]))
        .map((ru) => {
          const ro = state.rto_offices.find((o) => o.id === ru.rto_office_id) || {};
          return {
            ...ru,
            rto_code: ro.rto_code,
            rto_office_name: ro.office_name,
            rto_city: ro.city,
            rto_district: ro.district,
            rto_state: ro.state,
            rto_office_verified: ro.is_verified
          };
        });
      return attachMeta(rows.slice(0, 1));
    }
    if (low.includes('from rto_users ru join users u') && low.includes('where ru.id = $1 for update')) {
      const rows = state.rto_users
        .filter((ru) => Number(ru.id) === Number(params[0]))
        .map((ru) => {
          const u = state.users.find((x) => x.id === ru.user_id) || {};
          const ro = state.rto_offices.find((o) => o.id === ru.rto_office_id) || {};
          return { ...ru, email: u.email, rto_code: ro.rto_code, rto_office_name: ro.office_name };
        });
      return attachMeta(rows.slice(0, 1));
    }
    if (low.includes('from rto_users ru join users u on ru.user_id = u.id join rto_offices ro')) {
      let rows = state.rto_users.map((ru) => {
        const u = state.users.find((x) => x.id === ru.user_id) || {};
        const ro = state.rto_offices.find((o) => o.id === ru.rto_office_id) || {};
        const approver = state.users.find((x) => x.id === ru.approved_by_user_id) || {};
        const reviewer = state.users.find((x) => x.id === ru.reviewed_by_platform_user_id) || {};
        return {
          ...ru,
          email: u.email,
          phone: u.phone,
          is_active: u.is_active,
          rto_code: ro.rto_code,
          rto_office_name: ro.office_name,
          rto_city: ro.city,
          rto_state: ro.state,
          approved_by_email: approver.email || null,
          reviewed_by_platform_email: reviewer.email || null
        };
      });
      const hasStatusFilter = low.includes('where ru.approval_status =') || low.includes('and ru.approval_status =');
      const hasOfficeFilter = low.includes('where ru.rto_office_id =') || low.includes('and ru.rto_office_id =');
      if (hasStatusFilter) {
        rows = rows.filter((r) => r.approval_status === params[0]);
      }
      if (hasOfficeFilter) {
        const idx = hasStatusFilter ? 1 : 0;
        rows = rows.filter((r) => Number(r.rto_office_id) === Number(params[idx]));
      }
      return attachMeta(rows);
    }
    if (low.includes('from users u join rto_users ru on u.id = ru.user_id')) {
      const rows = state.users
        .filter((u) => u.email.toLowerCase() === String(params[0]).toLowerCase() && u.role === 'rto_officer')
        .map((u) => {
          const ru = state.rto_users.find((r) => r.user_id === u.id);
          const ro = state.rto_offices.find((o) => o.id === ru?.rto_office_id) || {};
          return ru
            ? {
                user_id: u.id,
                email: u.email,
                phone: u.phone,
                password_hash: u.password_hash,
                role: u.role,
                is_active: u.is_active,
                rto_user_id: ru.id,
                rto_office_id: ru.rto_office_id,
                application_ref: ru.application_ref,
                full_name: ru.full_name,
                designation: ru.designation,
                badge_number: ru.badge_number,
                approval_status: ru.approval_status,
                rejection_reason: ru.rejection_reason,
                resubmission_reason: ru.resubmission_reason,
                resubmission_requested_at: ru.resubmission_requested_at,
                review_notes: ru.review_notes,
                created_at: ru.created_at,
                rto_code: ro.rto_code,
                rto_office_name: ro.office_name
              }
            : null;
        })
        .filter(Boolean);
      return attachMeta(rows.slice(0, 1));
    }
    if (low.startsWith('update rto_users set approval_status = $1')) {
      const targetId = Number(params[14]);
      const ru = state.rto_users.find((r) => Number(r.id) === targetId);
      if (ru) {
        ru.approval_status = params[0];
        ru.is_office_admin = false;
        ru.approved_by_user_id = params[1];
        if (params[2]) ru.approved_at = new Date();
        ru.reviewed_by_platform_user_id = params[3];
        ru.rejection_reason = params[4];
        ru.resubmission_reason = params[5];
        ru.suspended_by_user_id = params[7];
        ru.suspension_reason = params[9];
        if (params[10]) ru.review_notes = params[10];
        ru.registration_source = params[13];
        ru.updated_at = new Date();
      }
      return attachMeta([], ru ? 1 : 0);
    }
    if (low.startsWith('insert into rto_approval_history')) {
      const isDecision = low.includes('previous_status, new_status') && !low.includes("'pending', 'officer_application_submitted'");
      state.rto_approval_history.push({
        id: ++state.seq.rto_approval_history,
        rto_user_id: params[0],
        rto_office_id: params[1],
        previous_status: isDecision ? params[2] : null,
        new_status: isDecision ? params[3] : 'pending',
        action: isDecision ? params[4] : 'officer_application_submitted',
        reason: isDecision ? params[6] : null,
        created_at: new Date()
      });
      return attachMeta([], 1);
    }
    if (low.startsWith('insert into rto_access_logs')) {
      state.rto_access_logs.push({
        id: ++state.seq.rto_access_logs,
        rto_office_id: params[0],
        action: low.includes('public_privilege') ? 'public_privilege_escalation_blocked' : params[low.includes('current') ? 0 : 2],
        authorized: low.includes('false') ? false : true,
        raw_params: params,
        created_at: new Date()
      });
      return attachMeta([], 1);
    }

    // ─── Drivers, Ambulances & Documents ──────────────────────────
    if (low.includes('select id, full_name, verification_status, rto_office_id from drivers where user_id')) {
      return attachMeta(state.drivers.filter((d) => Number(d.user_id) === Number(params[0])).slice(0, 1));
    }
    if (low.includes('select id, full_name, verification_status, is_online from drivers where user_id')) {
      return attachMeta(state.drivers.filter((d) => Number(d.user_id) === Number(params[0])).slice(0, 1));
    }
    if (low.startsWith('select id from drivers where user_id = $1')) {
      return attachMeta(state.drivers.filter((d) => Number(d.user_id) === Number(params[0])).slice(0, 1));
    }
    if (low.startsWith('select id, full_name from patients where user_id = $1')) {
      return attachMeta([]);
    }
    if (low.startsWith('insert into drivers')) {
      const id = ++state.seq.drivers;
      const row = {
        id,
        user_id: Number(params[0]),
        full_name: params[1],
        phone_number: params[2],
        email: params[3],
        driving_license_no: params[4],
        service_area: params[5],
        address: params[6],
        city: params[7],
        pincode: params[8],
        emergency_contact_name: params[9],
        emergency_contact_phone: params[10],
        emergency_contact_relation: params[11],
        rto_office_id: Number(params[12]),
        verification_status: 'pending',
        verified_by_user_id: null,
        verified_at: null,
        is_online: false,
        current_latitude: null,
        current_longitude: null,
        created_at: new Date(),
        updated_at: new Date()
      };
      state.drivers.push(row);
      return attachMeta([{ id }], 1);
    }
    if (low.startsWith('insert into ambulances')) {
      const id = ++state.seq.ambulances;
      state.ambulances.push({
        id,
        driver_id: Number(params[0]),
        registration_number: params[1],
        ambulance_type: params[2],
        identification_details: params[3],
        equipment_details: params[4]
      });
      return attachMeta([{ id }], 1);
    }
    if (low.startsWith('insert into driver_rto_assignments')) {
      const id = ++state.seq.driver_rto_assignments;
      state.driver_rto_assignments.push({
        id,
        driver_id: Number(params[0]),
        rto_office_id: Number(params[1]),
        is_active: true,
        notes: params[2]
      });
      return attachMeta([{ id }], 1);
    }
    if (low.startsWith('insert into driver_locations')) {
      state.driver_locations.push({
        id: ++state.seq.driver_locations,
        driver_id: Number(params[0]),
        latitude: params[1] || 19.076,
        longitude: params[2] || 72.8777
      });
      return attachMeta([], 1);
    }
    if (low.startsWith('insert into secure_file_registry')) {
      state.secure_file_registry.push({ id: ++state.seq.secure_file_registry, original_name: params[0] });
      return attachMeta([], 1);
    }
    if (low.startsWith('insert into driver_documents')) {
      const id = ++state.seq.driver_documents;
      const row = {
        id,
        driver_id: Number(params[0]),
        document_type: params[1],
        storage_bucket: params[2],
        storage_path: params[3],
        sha256_checksum: params[4],
        document_url: params[5],
        verification_status: 'pending',
        rejection_reason: null,
        verified_by_user_id: null,
        verified_at: null,
        file_name: params[6],
        file_size_bytes: params[7],
        mime_type: params[8],
        created_at: new Date()
      };
      state.driver_documents.push(row);
      return attachMeta([{ id }], 1);
    }
    if (low.includes('from drivers d left join ambulances a on d.id = a.driver_id left join driver_locations') && low.includes('where d.user_id = $1')) {
      const rows = state.drivers
        .filter((d) => Number(d.user_id) === Number(params[0]))
        .map((d) => {
          const a = state.ambulances.find((x) => x.driver_id === d.id) || {};
          const ro = state.rto_offices.find((o) => o.id === d.rto_office_id) || {};
          const hist = state.driver_verification_history.filter((h) => h.driver_id === d.id && h.new_status === 'rejected').slice(-1)[0];
          return {
            ...d,
            registration_number: a.registration_number,
            ambulance_type: a.ambulance_type,
            rto_code: ro.rto_code,
            rto_office_name: ro.office_name,
            rto_city: ro.city,
            rejection_reason: hist?.reason || null
          };
        });
      return attachMeta(rows);
    }
    if (low.includes('from drivers d left join ambulances a on d.id = a.driver_id') && low.includes('where d.id = $1')) {
      const rows = state.drivers
        .filter((d) => Number(d.id) === Number(params[0]))
        .map((d) => {
          const a = state.ambulances.find((x) => x.driver_id === d.id) || {};
          const ro = state.rto_offices.find((o) => o.id === d.rto_office_id) || {};
          const hist = state.driver_verification_history.filter((h) => h.driver_id === d.id && h.new_status === 'rejected').slice(-1)[0];
          return {
            ...d,
            registration_number: a.registration_number,
            ambulance_type: a.ambulance_type,
            rto_code: ro.rto_code,
            rto_office_name: ro.office_name,
            rejection_reason: hist?.reason || null
          };
        });
      return attachMeta(rows);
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
    if (low.includes('from driver_documents dd join drivers d') && low.includes('where dd.id = $1 limit 1')) {
      const dDoc = state.driver_documents.find((dd) => Number(dd.id) === Number(params[0]));
      if (!dDoc) return attachMeta([]);
      const drv = state.drivers.find((d) => d.id === dDoc.driver_id);
      return attachMeta([{ ...dDoc, driver_user_id: drv.user_id, driver_rto_office_id: drv.rto_office_id }]);
    }
    if (low.includes('from driver_documents where driver_id = any')) {
      const idSet = new Set((params[0] || []).map(Number));
      return attachMeta(state.driver_documents.filter((dd) => idSet.has(Number(dd.driver_id))).reverse());
    }
    if (low.includes('from driver_documents where driver_id = $1 order by created_at desc')) {
      return attachMeta(state.driver_documents.filter((dd) => Number(dd.driver_id) === Number(params[0])).reverse());
    }
    if (low.includes('from driver_documents where driver_id = $1 order by id desc')) {
      return attachMeta(state.driver_documents.filter((dd) => Number(dd.driver_id) === Number(params[0])).reverse());
    }
    if (low.startsWith('select id, full_name, verification_status as previous_status, rto_office_id from drivers where id = $1 for update')) {
      const drv = state.drivers.find((d) => Number(d.id) === Number(params[0]));
      return attachMeta(drv ? [{ id: drv.id, full_name: drv.full_name, previous_status: drv.verification_status, rto_office_id: drv.rto_office_id }] : []);
    }
    if (low.includes('from drivers d left join driver_rto_assignments dra') && low.includes('order by case d.verification_status')) {
      const officeId = Number(params[0]);
      const statusFilter = params[1] || null;
      let rows = state.drivers
        .filter((d) => Number(d.rto_office_id) === officeId)
        .map((d) => {
          const a = state.ambulances.find((x) => x.driver_id === d.id) || {};
          const ro = state.rto_offices.find((o) => o.id === d.rto_office_id) || {};
          const verifier = state.users.find((u) => u.id === d.verified_by_user_id);
          const hist = state.driver_verification_history.filter((h) => h.driver_id === d.id && h.new_status === 'rejected').slice(-1)[0];
          const rejDoc = state.driver_documents.find((dd) => dd.driver_id === d.id && dd.verification_status === 'rejected');
          return {
            ...d,
            rto_code: ro.rto_code,
            rto_office_name: ro.office_name,
            registration_number: a.registration_number,
            ambulance_type: a.ambulance_type,
            identification_details: a.identification_details,
            equipment_details: a.equipment_details,
            verified_by_email: verifier?.email || null,
            rejection_reason: hist?.reason || rejDoc?.rejection_reason || null
          };
        });
      if (statusFilter) rows = rows.filter((d) => d.verification_status === statusFilter);
      return attachMeta(rows);
    }
    if (low.startsWith('update driver_documents set verification_status = $1, verified_by_user_id = $2, verified_at = now(), rejection_reason = $3 where id = $4')) {
      const doc = state.driver_documents.find((dd) => Number(dd.id) === Number(params[3]));
      if (doc) {
        doc.verification_status = params[0];
        doc.verified_by_user_id = params[1];
        doc.verified_at = new Date();
        doc.rejection_reason = params[2];
      }
      return attachMeta([], doc ? 1 : 0);
    }
    if (low.startsWith("update driver_documents set verification_status = 'approved'")) {
      state.driver_documents
        .filter((dd) => Number(dd.driver_id) === Number(params[1]) && dd.verification_status === 'pending')
        .forEach((dd) => {
          dd.verification_status = 'approved';
          dd.verified_by_user_id = params[0];
          dd.verified_at = new Date();
          dd.rejection_reason = null;
        });
      return attachMeta([], 1);
    }
    if (low.startsWith('update driver_documents set verification_status = $1, verified_by_user_id = $2, verified_at = now(), rejection_reason = $3 where driver_id = $4')) {
      state.driver_documents
        .filter((dd) => Number(dd.driver_id) === Number(params[3]))
        .forEach((dd) => {
          dd.verification_status = params[0];
          dd.verified_by_user_id = params[1];
          dd.verified_at = new Date();
          dd.rejection_reason = params[2];
        });
      return attachMeta([], 1);
    }
    if (low.startsWith("update drivers set verification_status = 'rejected'")) {
      const d = state.drivers.find((x) => Number(x.id) === Number(params[1]));
      if (d) {
        d.verification_status = 'rejected';
        d.verified_by_user_id = params[0];
        d.verified_at = new Date();
        d.is_online = false;
      }
      return attachMeta([], d ? 1 : 0);
    }
    if (low.startsWith("update drivers set verification_status = 'pending'")) {
      const d = state.drivers.find((x) => Number(x.id) === Number(params[0]) && x.verification_status === 'rejected');
      if (d) {
        d.verification_status = 'pending';
        d.is_online = false;
        d.updated_at = new Date();
      }
      return attachMeta([], d ? 1 : 0);
    }
    if (low.startsWith('update drivers set verification_status = $1')) {
      const d = state.drivers.find((x) => Number(x.id) === Number(params[3]));
      if (d) {
        d.verification_status = params[0];
        d.verified_by_user_id = params[1];
        d.verified_at = new Date();
        if (!params[2]) d.is_online = false;
      }
      return attachMeta([], d ? 1 : 0);
    }
    if (low.startsWith('update drivers set is_online = $1')) {
      const d = state.drivers.find((x) => Number(x.id) === Number(params[1]));
      if (d) d.is_online = Boolean(params[0]);
      return attachMeta([], d ? 1 : 0);
    }
    if (low.startsWith('insert into driver_verification_history')) {
      const hasDocId = low.includes('driver_document_id');
      state.driver_verification_history.push({
        id: ++state.seq.driver_verification_history,
        driver_id: params[0],
        driver_document_id: hasDocId ? params[1] : null,
        rto_office_id: hasDocId ? params[2] : params[1],
        previous_status: hasDocId ? params[3] : params[2],
        new_status: hasDocId ? params[4] : params[3],
        actor_user_id: hasDocId ? params[5] : params[4],
        reason: hasDocId ? params[6] : params[5],
        created_at: new Date()
      });
      return attachMeta([], 1);
    }

    // ─── Dashboards, Emergencies, Stats, Audit Logs ────────────────
    if (low.includes('sum(case when d.verification_status')) {
      const officeId = Number(params[0]);
      const officeDrivers = state.drivers.filter((d) => Number(d.rto_office_id) === officeId);
      return attachMeta([
        {
          total_drivers: officeDrivers.length,
          verified_drivers: officeDrivers.filter((d) => d.verification_status === 'verified').length,
          pending_drivers: officeDrivers.filter((d) => d.verification_status === 'pending').length,
          rejected_drivers: officeDrivers.filter((d) => d.verification_status === 'rejected').length,
          online_drivers: officeDrivers.filter((d) => d.is_online).length
        }
      ]);
    }
    if (low.includes('from emergency_requests er') && low.includes('where er.assigned_rto_office_id = $1')) {
      const officeId = Number(params[0]);
      const isHist = low.includes("in ('completed', 'cancelled')");
      const rows = state.emergency_requests.filter((er) => {
        if (Number(er.assigned_rto_office_id) !== officeId) return false;
        return isHist ? ['completed', 'cancelled'].includes(er.status) : !['completed', 'cancelled'].includes(er.status);
      });
      return attachMeta(rows);
    }
    if (low.includes('from emergency_requests') && low.includes('assigned_driver_id = $1')) {
      return attachMeta([]);
    }
    if (low.includes('from trip_history th')) {
      return attachMeta([]);
    }
    if (low.includes('from rto_users') && low.includes('verified_drivers')) {
      return attachMeta([
        {
          total_officers: state.rto_users.length,
          pending_officers: state.rto_users.filter((r) => r.approval_status === 'pending').length,
          resubmission_officers: state.rto_users.filter((r) => r.approval_status === 'resubmission_requested').length,
          approved_officers: state.rto_users.filter((r) => r.approval_status === 'approved').length,
          rejected_officers: state.rto_users.filter((r) => r.approval_status === 'rejected').length,
          suspended_officers: state.rto_users.filter((r) => r.approval_status === 'suspended').length,
          verified_drivers: state.drivers.filter((d) => d.verification_status === 'verified').length,
          pending_drivers: state.drivers.filter((d) => d.verification_status === 'pending').length,
          active_emergencies: state.emergency_requests.filter((e) => !['completed', 'cancelled'].includes(e.status)).length
        }
      ]);
    }
    if (low.includes('from platform_admin_audit_logs')) {
      return attachMeta(
        state.platform_admin_audit_logs.map((l) => ({
          id: l.id,
          created_at: l.created_at,
          rto_code: 'Platform',
          actor_email: 'admin',
          action: l.action,
          details: l.details,
          authorized: true,
          source: 'platform_admin_audit_logs'
        }))
      );
    }

    throw new Error(`Unhandled SQL in workflow test harness: ${sql}`);
  };
}

async function runWorkflowSuite() {
  const dbMod = require('../config/db');
  const origQuery = dbMod.query;
  const origGetTx = dbMod.getTransactionConnection;

  const state = createInMemoryPostgresState();
  const runSql = createInMemoryQueryRunner(state);

  dbMod.query = runSql;
  dbMod.getTransactionConnection = async () => ({
    query: runSql,
    execute: async (sql, params) => [await runSql(sql, params), null],
    async commit() {},
    async rollback() {},
    release() {}
  });

  // Clear cached controllers so they bind to test query handlers cleanly
  for (const mod of [
    '../middlewares/authMiddleware',
    '../services/rtoDirectoryService',
    '../controllers/authController',
    '../controllers/platformAdminController',
    '../controllers/rtoController',
    '../controllers/driverController',
    '../controllers/documentController',
    '../routes/authRoutes',
    '../routes/rtoRoutes',
    '../routes/driverRoutes',
    '../routes/documentRoutes'
  ]) {
    delete require.cache[require.resolve(mod)];
  }

  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../routes/authRoutes'));
  app.use('/api/rto', require('../routes/rtoRoutes'));
  app.use('/api/driver', require('../routes/driverRoutes'));
  app.use('/api/documents', require('../routes/documentRoutes'));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;
  const BASE = `http://127.0.0.1:${port}`;
  const uploadsDir = path.join(__dirname, '..', 'secure_uploads');
  const beforeFiles = new Set(fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : []);

  async function reqJson(method, apiPath, body = null, token = null) {
    const headers = { Accept: 'application/json' };
    if (body !== null) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${BASE}${apiPath}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }

  async function reqBinary(apiPath, token = null) {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const res = await fetch(`${BASE}${apiPath}`, { headers });
    const buf = Buffer.from(await res.arrayBuffer());
    return { status: res.status, contentType: res.headers.get('content-type') || '', buf };
  }

  let passed = 0;
  const step = async (label, fn) => {
    await fn();
    passed += 1;
    console.log(`  ✅ ${label}`);
  };

  try {
    let adminToken = null;
    let officerMh05Token = null;
    let officerMh04Token = null;
    let driverMh05Token = null;
    let driverMh04Token = null;
    let driverMh05Id = null;
    let driverRejectId = null;
    let mh05DlDocId = null;
    let mh05RcDocId = null;
    let rtoMh05AppId = null;
    let rtoMh04AppId = null;
    let rtoRejectAppId = null;

    await step('[1] Initial Super Admin setup succeeds once (no extra approval) and locks public admin signup permanently', async () => {
      const pre = await reqJson('GET', '/api/rto/platform/auth/setup-status');
      assert.strictEqual(pre.status, 200);
      assert.strictEqual(pre.data.adminExists, false);
      assert.strictEqual(pre.data.allowInitialSetup, true);

      const badField = await reqJson('POST', '/api/rto/platform/auth/register', {
        fullName: 'Tamper',
        email: 'tamper@pattrack.test',
        phone: '9999900000',
        password: 'Password123',
        role: 'platform_admin'
      });
      assert.strictEqual(badField.status, 403);

      const created = await reqJson('POST', '/api/rto/platform/auth/register', {
        fullName: 'Pattrack Super Admin',
        email: 'superadmin@pattrack.test',
        phone: '9999900001',
        password: 'AdminPass123!'
      });
      assert.strictEqual(created.status, 201);
      assert.strictEqual(created.data.user.role, 'platform_admin');
      assert.ok(created.data.accessToken);
      assert.strictEqual(state.platform_admins.length, 1);

      const post = await reqJson('GET', '/api/rto/platform/auth/setup-status');
      assert.strictEqual(post.status, 200);
      assert.strictEqual(post.data.adminExists, true);
      assert.strictEqual(post.data.allowInitialSetup, false);

      const secondSignup = await reqJson('POST', '/api/rto/platform/auth/register', {
        fullName: 'Second Admin',
        email: 'second.admin@pattrack.test',
        phone: '9999900002',
        password: 'AdminPass123!'
      });
      assert.strictEqual(secondSignup.status, 403);
      assert.strictEqual(secondSignup.data.code, 'INITIAL_ADMIN_ALREADY_EXISTS');
    });

    await step('[2] Admin logs in directly without waiting for any extra approval', async () => {
      const login = await reqJson('POST', '/api/rto/platform/auth/login', {
        loginId: 'superadmin@pattrack.test',
        password: 'AdminPass123!'
      });
      assert.strictEqual(login.status, 200);
      assert.strictEqual(login.data.user.role, 'platform_admin');
      adminToken = login.data.accessToken;
      assert.ok(state.platform_admin_sessions.length >= 2);
      assert.ok(state.platform_admin_audit_logs.some((l) => l.action === 'platform_admin_login'));
    });

    await step('[3] RTO Officer signup uploads official documents and remains pending before Admin approval', async () => {
      async function signupOfficer(fields) {
        const fd = new FormData();
        Object.entries(fields).forEach(([k, v]) => fd.append(k, String(v)));
        fd.append('governmentIdDocument', new Blob([minimalPng()], { type: 'image/png' }), 'gov_id.png');
        fd.append('appointmentOrderDocument', new Blob([minimalPng()], { type: 'image/png' }), 'appointment.png');
        const res = await fetch(`${BASE}/api/rto/auth/register`, { method: 'POST', body: fd });
        return { status: res.status, data: await res.json() };
      }

      const off1 = await signupOfficer({
        fullName: 'Kalyan Officer One',
        email: 'officer.mh05@pattrack.test',
        phone: '9888811101',
        rtoOfficeId: 5,
        designation: 'Motor Vehicle Inspector',
        badgeNumber: 'MH05-MVI-101',
        password: 'OfficerPass123'
      });
      assert.strictEqual(off1.status, 201);
      assert.strictEqual(off1.data.approvalStatus, 'pending');

      const off2 = await signupOfficer({
        fullName: 'Thane Officer Two',
        email: 'officer.mh04@pattrack.test',
        phone: '9888811102',
        rtoOfficeId: 4,
        designation: 'Regional Transport Officer',
        badgeNumber: 'MH04-RTO-102',
        password: 'OfficerPass123'
      });
      assert.strictEqual(off2.status, 201);

      const off3 = await signupOfficer({
        fullName: 'Invalid Applicant Three',
        email: 'officer.reject@pattrack.test',
        phone: '9888811103',
        rtoOfficeId: 5,
        designation: 'Inspector',
        badgeNumber: 'MH05-REJ-103',
        password: 'OfficerPass123'
      });
      assert.strictEqual(off3.status, 201);

      const pendingLogin = await reqJson('POST', '/api/rto/auth/login', {
        loginId: 'officer.mh05@pattrack.test',
        password: 'OfficerPass123'
      });
      assert.strictEqual(pendingLogin.status, 403);
      assert.strictEqual(pendingLogin.data.code, 'RTO_ACCOUNT_PENDING');
    });

    await step('[4] Admin views all RTO Officer applications, inspects private docs & verifies document', async () => {
      const unauthApps = await reqJson('GET', '/api/rto/platform/applications');
      assert.strictEqual(unauthApps.status, 401);

      const listRes = await reqJson('GET', '/api/rto/platform/applications?status=all', null, adminToken);
      assert.strictEqual(listRes.status, 200);
      assert.strictEqual(listRes.data.applications.length, 3);

      const app1 = listRes.data.applications.find((a) => a.email === 'officer.mh05@pattrack.test');
      const app2 = listRes.data.applications.find((a) => a.email === 'officer.mh04@pattrack.test');
      const app3 = listRes.data.applications.find((a) => a.email === 'officer.reject@pattrack.test');
      assert.ok(app1 && app2 && app3);
      assert.strictEqual(app1.rto_code, 'MH-05');
      assert.strictEqual(app1.documents.length, 2);

      rtoMh05AppId = app1.id;
      rtoMh04AppId = app2.id;
      rtoRejectAppId = app3.id;

      // Protected document must require auth (401 without token) and stream valid PNG to Admin
      assert.strictEqual((await reqBinary(`/api/rto/platform/documents/${app1.documents[0].id}/file`)).status, 401);
      const docFile = await reqBinary(`/api/rto/platform/documents/${app1.documents[0].id}/file`, adminToken);
      assert.strictEqual(docFile.status, 200);
      assert.deepStrictEqual(docFile.buf, minimalPng());

      const verifyDoc = await reqJson(
        'POST',
        `/api/rto/platform/documents/${app1.documents[0].id}/review`,
        { status: 'verified' },
        adminToken
      );
      assert.strictEqual(verifyDoc.status, 200);
    });

    await step('[5] Admin approves MH-05 & MH-04 officers and rejects invalid applicant with mandatory reason', async () => {
      const badReject = await reqJson('POST', `/api/rto/platform/applications/${rtoRejectAppId}/decision`, { action: 'reject' }, adminToken);
      assert.strictEqual(badReject.status, 400);

      const rejRes = await reqJson(
        'POST',
        `/api/rto/platform/applications/${rtoRejectAppId}/decision`,
        { action: 'reject', reason: 'Unverified employee badge ID' },
        adminToken
      );
      assert.strictEqual(rejRes.status, 200);
      assert.strictEqual(rejRes.data.approvalStatus, 'rejected');

      const appRes1 = await reqJson('POST', `/api/rto/platform/applications/${rtoMh05AppId}/decision`, { action: 'approve' }, adminToken);
      assert.strictEqual(appRes1.status, 200);
      assert.strictEqual(appRes1.data.approvalStatus, 'approved');

      const appRes2 = await reqJson('POST', `/api/rto/platform/applications/${rtoMh04AppId}/decision`, { action: 'approve' }, adminToken);
      assert.strictEqual(appRes2.status, 200);

      // Pending, approved, and rejected views all reflect processed officers + audit logs
      const approvedList = await reqJson('GET', '/api/rto/platform/applications?status=approved', null, adminToken);
      assert.strictEqual(approvedList.data.applications.length, 2);
      const rejectedList = await reqJson('GET', '/api/rto/platform/applications?status=rejected', null, adminToken);
      assert.strictEqual(rejectedList.data.applications.length, 1);
      assert.strictEqual(rejectedList.data.applications[0].rejection_reason, 'Unverified employee badge ID');
      assert.ok(state.rto_approval_history.some((h) => h.rto_user_id === rtoMh05AppId && h.new_status === 'approved'));
    });

    await step('[6] & [7] Approved Officers log in directly and see ONLY their assigned RTO office & alerts', async () => {
      const rejectedLogin = await reqJson('POST', '/api/rto/auth/login', {
        loginId: 'officer.reject@pattrack.test',
        password: 'OfficerPass123'
      });
      assert.strictEqual(rejectedLogin.status, 403);
      assert.strictEqual(rejectedLogin.data.code, 'RTO_ACCOUNT_REJECTED');

      const login05 = await reqJson('POST', '/api/rto/auth/login', {
        loginId: 'officer.mh05@pattrack.test',
        password: 'OfficerPass123'
      });
      assert.strictEqual(login05.status, 200);
      assert.strictEqual(login05.data.user.rtoOfficeId, 5);
      officerMh05Token = login05.data.accessToken;

      const login04 = await reqJson('POST', '/api/rto/auth/login', {
        loginId: 'officer.mh04@pattrack.test',
        password: 'OfficerPass123'
      });
      assert.strictEqual(login04.status, 200);
      assert.strictEqual(login04.data.user.rtoOfficeId, 4);
      officerMh04Token = login04.data.accessToken;

      const dash05 = await reqJson('GET', '/api/rto/dashboard', null, officerMh05Token);
      assert.strictEqual(dash05.status, 200);
      assert.strictEqual(dash05.data.office.rtoCode, 'MH-05');
      assert.ok(dash05.data.emergencies.every((e) => Number(e.assigned_rto_office_id) === 5));

      // Obsolete peer-officer approval APIs must be removed (404)
      assert.strictEqual((await reqJson('GET', '/api/rto/officers', null, officerMh05Token)).status, 404);
      assert.strictEqual((await reqJson('POST', `/api/rto/officers/${rtoMh05AppId}/verify`, { action: 'approve' }, officerMh05Token)).status, 404);
    });

    await step('[8] Drivers register as Pending, stay blocked from Online, and upload DL & RC documents', async () => {
      // Block role escalation via driver registration
      const privEsc = await reqJson('POST', '/api/auth/register/driver', {
        fullName: 'Hacker Driver',
        email: 'hacker.drv@pattrack.test',
        phone: '9777711100',
        password: 'Password123!',
        drivingLicenseNo: 'DL-HACK',
        rtoOfficeId: 5,
        ambulanceRegistrationNumber: 'MH05HK0001',
        role: 'platform_admin'
      });
      assert.strictEqual(privEsc.status, 403);

      const drv05 = await reqJson('POST', '/api/auth/register/driver', {
        fullName: 'Kalyan Driver One',
        email: 'driver.mh05@pattrack.test',
        phone: '9777711101',
        password: 'Password123!',
        drivingLicenseNo: 'MH05-DL-2026-01',
        serviceArea: 'Badlapur - Kalyan',
        rtoOfficeId: 5,
        ambulanceRegistrationNumber: 'MH05AM0001',
        ambulanceType: 'Basic Life Support (BLS)'
      });
      assert.strictEqual(drv05.status, 201);
      assert.strictEqual(drv05.data.user.driverVerificationStatus, 'pending');
      driverMh05Token = drv05.data.accessToken;
      driverMh05Id = drv05.data.user.driverId;

      // Pending driver cannot go online!
      const blockedOnline = await reqJson('POST', '/api/driver/availability', { isOnline: true }, driverMh05Token);
      assert.strictEqual(blockedOnline.status, 403);
      assert.strictEqual(blockedOnline.data.code, 'DRIVER_NOT_VERIFIED');

      // Upload DL & RC
      async function uploadDoc(token, docType) {
        const fd = new FormData();
        fd.append('document_type', docType);
        fd.append('document', new Blob([minimalPng()], { type: 'image/png' }), `${docType}.png`);
        const res = await fetch(`${BASE}/api/driver/documents`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          body: fd
        });
        return { status: res.status, data: await res.json() };
      }

      const dlUp = await uploadDoc(driverMh05Token, 'driving_license');
      const rcUp = await uploadDoc(driverMh05Token, 'vehicle_rc');
      assert.strictEqual(dlUp.status, 201);
      assert.strictEqual(rcUp.status, 201);
      mh05DlDocId = dlUp.data.document.id;
      mh05RcDocId = rcUp.data.document.id;

      // Driver in MH-04
      const drv04 = await reqJson('POST', '/api/auth/register/driver', {
        fullName: 'Thane Driver Two',
        email: 'driver.mh04@pattrack.test',
        phone: '9777711102',
        password: 'Password123!',
        drivingLicenseNo: 'MH04-DL-2026-02',
        serviceArea: 'Thane West',
        rtoOfficeId: 4,
        ambulanceRegistrationNumber: 'MH04AM0002',
        ambulanceType: 'Advanced Life Support (ALS)'
      });
      assert.strictEqual(drv04.status, 201);
      driverMh04Token = drv04.data.accessToken;

      // Additional driver in MH-05 to verify officer rejection reason flow
      const drvRej = await reqJson('POST', '/api/auth/register/driver', {
        fullName: 'Kalyan Rejected Driver',
        email: 'driver.reject.mh05@pattrack.test',
        phone: '9777711103',
        password: 'Password123!',
        drivingLicenseNo: 'MH05-DL-2026-03',
        serviceArea: 'Ambernath',
        rtoOfficeId: 5,
        ambulanceRegistrationNumber: 'MH05AM0003',
        ambulanceType: 'Basic Life Support (BLS)'
      });
      assert.strictEqual(drvRej.status, 201);
      driverRejectId = drvRej.data.user.driverId;
    });

    await step('[9] Driver application & DL/RC documents appear ONLY to assigned RTO Officer', async () => {
      const list05 = await reqJson('GET', '/api/rto/drivers', null, officerMh05Token);
      assert.strictEqual(list05.status, 200);
      assert.ok(list05.data.drivers.some((d) => d.id === driverMh05Id));
      assert.strictEqual(list05.data.drivers.some((d) => d.email === 'driver.mh04@pattrack.test'), false);

      const drv05Entry = list05.data.drivers.find((d) => d.id === driverMh05Id);
      assert.strictEqual(drv05Entry.documents.length, 2);

      const list04 = await reqJson('GET', '/api/rto/drivers', null, officerMh04Token);
      assert.strictEqual(list04.status, 200);
      assert.ok(list04.data.drivers.some((d) => d.email === 'driver.mh04@pattrack.test'));
      assert.strictEqual(list04.data.drivers.some((d) => d.id === driverMh05Id), false);

      const dlStream = await reqBinary(`/api/rto/documents/${mh05DlDocId}/file`, officerMh05Token);
      assert.strictEqual(dlStream.status, 200);
      assert.deepStrictEqual(dlStream.buf, minimalPng());
    });

    await step('[10] & [11] Assigned Officer approves DL, RC, and driver -> driver becomes verified and goes Online', async () => {
      assert.strictEqual(
        (await reqJson('POST', `/api/rto/drivers/${driverMh05Id}/documents/${mh05DlDocId}/verify`, { action: 'approve' }, officerMh05Token)).status,
        200
      );
      assert.strictEqual(
        (await reqJson('POST', `/api/rto/drivers/${driverMh05Id}/documents/${mh05RcDocId}/verify`, { action: 'approve' }, officerMh05Token)).status,
        200
      );

      // Driver rejection requires reason
      assert.strictEqual((await reqJson('POST', `/api/rto/drivers/${driverRejectId}/verify`, { action: 'reject' }, officerMh05Token)).status, 400);
      const rejDrv = await reqJson(
        'POST',
        `/api/rto/drivers/${driverRejectId}/verify`,
        { action: 'reject', rejectionReason: 'Blurry Vehicle RC scan' },
        officerMh05Token
      );
      assert.strictEqual(rejDrv.status, 200);
      assert.strictEqual(rejDrv.data.verificationStatus, 'rejected');

      // Approve Driver MH-05
      const appDrv = await reqJson('POST', `/api/rto/drivers/${driverMh05Id}/verify`, { action: 'approve' }, officerMh05Token);
      assert.strictEqual(appDrv.status, 200);
      assert.strictEqual(appDrv.data.verificationStatus, 'verified');
      assert.ok(state.driver_verification_history.some((h) => h.driver_id === driverMh05Id && h.new_status === 'verified'));

      // Driver logs in fresh -> verificationStatus is verified -> toggles Online -> 200!
      const drvLogin = await reqJson('POST', '/api/auth/login', {
        loginId: 'driver.mh05@pattrack.test',
        password: 'Password123!',
        targetRole: 'driver'
      });
      assert.strictEqual(drvLogin.status, 200);
      assert.strictEqual(drvLogin.data.user.driverVerificationStatus, 'verified');

      const goOnline = await reqJson('POST', '/api/driver/availability', { isOnline: true }, drvLogin.data.accessToken);
      assert.strictEqual(goOnline.status, 200);
      assert.strictEqual(goOnline.data.isOnline, true);

      // Rejected driver appears in processed filter with reason
      const processedRej = await reqJson('GET', '/api/rto/drivers?status=rejected', null, officerMh05Token);
      assert.strictEqual(processedRej.status, 200);
      assert.strictEqual(processedRej.data.drivers[0].rejection_reason, 'Blurry Vehicle RC scan');
    });

    await step('[12] Unauthorized access, role escalation, and cross-RTO access (MH-05 vs MH-04) are rejected', async () => {
      // Cross-RTO MH-04 officer blocked from MH-05 dashboard, driver list, doc preview, and driver verification
      assert.strictEqual((await reqJson('GET', '/api/rto/dashboard?rtoOfficeId=5', null, officerMh04Token)).status, 403);
      assert.strictEqual((await reqJson('GET', '/api/rto/drivers?rtoOfficeId=5', null, officerMh04Token)).status, 403);
      assert.strictEqual((await reqBinary(`/api/rto/documents/${mh05DlDocId}/file`, officerMh04Token)).status, 403);
      assert.strictEqual((await reqJson('POST', `/api/rto/drivers/${driverMh05Id}/verify`, { action: 'reject', rejectionReason: 'attack' }, officerMh04Token)).status, 403);

      // Ordinary RTO officers & Drivers blocked from Admin portal & Admin login
      assert.strictEqual((await reqJson('GET', '/api/rto/platform/applications', null, officerMh05Token)).status, 403);
      assert.strictEqual((await reqJson('GET', '/api/rto/platform/applications', null, driverMh04Token)).status, 403);
      assert.strictEqual((await reqJson('POST', '/api/rto/platform/auth/login', { loginId: 'officer.mh05@pattrack.test', password: 'OfficerPass123' })).status, 403);
      assert.strictEqual((await reqJson('POST', '/api/rto/platform/auth/login', { loginId: 'driver.mh05@pattrack.test', password: 'Password123!' })).status, 403);

      // Drivers blocked from RTO routes; unauthenticated users blocked from private docs
      assert.strictEqual((await reqJson('GET', '/api/rto/drivers', null, driverMh05Token)).status, 403);
      assert.strictEqual((await reqBinary(`/api/rto/documents/${mh05RcDocId}/file`)).status, 401);
    });

    console.log(`\n🎉 COMPLETED ALL ${passed} END-TO-END WORKFLOW GROUPS (STEPS 1–12) SUCCESSFULLY!\n`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (fs.existsSync(uploadsDir)) {
      for (const f of fs.readdirSync(uploadsDir)) {
        if (!beforeFiles.has(f)) {
          const full = path.join(uploadsDir, f);
          try {
            if (fs.statSync(full).isFile()) fs.unlinkSync(full);
          } catch (_) {}
        }
      }
      // Remove any nested test folders created inside secure_uploads during this run
      for (const entry of ['rto-officers', 'drivers']) {
        const sub = path.join(uploadsDir, entry);
        if (fs.existsSync(sub) && !beforeFiles.has(entry)) {
          fs.rmSync(sub, { recursive: true, force: true });
        }
      }
    }
    dbMod.query = origQuery;
    dbMod.getTransactionConnection = origGetTx;
  }
}

if (require.main === module) {
  runWorkflowSuite().catch((err) => {
    console.error('❌ 12-STEP WORKFLOW SUITE FAILED:', err);
    process.exit(1);
  });
}

module.exports = { runWorkflowSuite };
