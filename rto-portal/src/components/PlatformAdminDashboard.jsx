import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  apiRequest,
  fetchProtectedBlob,
  openProtectedPlatformVerificationDocument
} from '../services/api';

const DOC_TYPE_LABELS = {
  government_id: 'Government ID / Official ID',
  official_id_card: 'Official ID Card',
  appointment_order: 'Employment / Appointment Order',
  posting_transfer_order: 'Posting / Transfer Order',
  supporting_authorization: 'Supporting Authorization'
};

function statusBadgeClass(status) {
  if (status === 'approved' || status === 'verified') return 'green';
  if (status === 'rejected' || status === 'suspended') return 'red';
  return 'amber';
}

function docLabel(type) {
  return DOC_TYPE_LABELS[type] || String(type || 'Document').replace(/_/g, ' ');
}

export default function PlatformAdminDashboard({ user, onLogout }) {
  const [tab, setTab] = useState('applications'); // applications | approvedOfficers | offices | audit
  const [statusFilter, setStatusFilter] = useState('all');
  const [stateFilter, setStateFilter] = useState('all');
  const [officeFilter, setOfficeFilter] = useState('all');

  const [overview, setOverview] = useState(null);
  const [applications, setApplications] = useState([]);
  const [allStates, setAllStates] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);

  const [reviewNotesMap, setReviewNotesMap] = useState({});
  const [busyId, setBusyId] = useState(null);
  const [banner, setBanner] = useState(null);

  // Inline protected preview state (never exposes public URLs)
  const [previewDocId, setPreviewDocId] = useState(null);
  const [previewState, setPreviewState] = useState({ loading: false, url: null, mimeType: '', error: '' });

  // Add new RTO Office form
  const [newCode, setNewCode] = useState('');
  const [newName, setNewName] = useState('');
  const [newCity, setNewCity] = useState('');
  const [newDistrict, setNewDistrict] = useState('');
  const [newStateCode, setNewStateCode] = useState('');
  const [newAddress, setNewAddress] = useState('');
  const [newPhone, setNewPhone] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [creatingOffice, setCreatingOffice] = useState(false);

  // Reason dialog for reject / request_resubmission / suspend
  const reasonDialogRef = useRef(null);
  const [dialogState, setDialogState] = useState(null);
  const [dialogReason, setDialogReason] = useState('');
  const [dialogError, setDialogError] = useState('');
  const [dialogBusy, setDialogBusy] = useState(false);

  const loadData = useCallback(async () => {
    try {
      const [ovRes, appRes, stRes] = await Promise.all([
        apiRequest('/rto/platform/overview'),
        apiRequest('/rto/platform/applications?status=all'),
        apiRequest('/rto-directory/states').catch(() => ({ states: [] }))
      ]);
      setOverview(ovRes);
      setApplications(appRes.applications || []);
      if (Array.isArray(stRes?.states)) setAllStates(stRes.states);
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        onLogout(err.message);
        return;
      }
      setBanner({ type: 'red', text: err.message });
    }
  }, [onLogout]);

  const loadLogs = useCallback(async () => {
    try {
      const res = await apiRequest('/rto/platform/audit-logs');
      setAuditLogs(res.logs || []);
    } catch (_) {}
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  useEffect(() => {
    if (tab === 'audit') loadLogs();
  }, [tab, loadLogs]);

  useEffect(() => {
    return () => {
      if (previewState.url) URL.revokeObjectURL(previewState.url);
    };
  }, [previewState.url]);

  const openReasonDialog = ({ title, subtitle, confirmLabel, onConfirm }) => {
    setDialogReason('');
    setDialogError('');
    setDialogState({ title, subtitle, confirmLabel, onConfirm });
    setTimeout(() => reasonDialogRef.current?.showModal(), 0);
  };

  const closeReasonDialog = () => {
    reasonDialogRef.current?.close();
    setDialogState(null);
  };

  const submitReasonDialog = async (e) => {
    e.preventDefault();
    const clean = dialogReason.trim();
    if (!clean) {
      setDialogError('A reason or instruction note is required.');
      return;
    }
    setDialogBusy(true);
    setDialogError('');
    try {
      await dialogState.onConfirm(clean);
      closeReasonDialog();
    } catch (err) {
      setDialogError(err.message);
    } finally {
      setDialogBusy(false);
    }
  };

  const handlePreviewDoc = async (doc) => {
    if (previewDocId === doc.id && previewState.url) {
      URL.revokeObjectURL(previewState.url);
      setPreviewDocId(null);
      setPreviewState({ loading: false, url: null, mimeType: '', error: '' });
      return;
    }
    setPreviewDocId(doc.id);
    setPreviewState((prev) => {
      if (prev.url) URL.revokeObjectURL(prev.url);
      return { loading: true, url: null, mimeType: doc.mime_type || '', error: '' };
    });
    try {
      const { objectUrl, mimeType } = await fetchProtectedBlob(
        `/rto/platform/documents/${doc.id}/file`,
        'Unable to preview official verification document'
      );
      setPreviewState({ loading: false, url: objectUrl, mimeType, error: '' });
    } catch (err) {
      setPreviewState({ loading: false, url: null, mimeType: '', error: err.message });
    }
  };

  const handleDecision = async (app, action, extra = {}) => {
    setBusyId(`app-${app.id}`);
    setBanner(null);
    try {
      const res = await apiRequest(`/rto/platform/applications/${app.id}/decision`, {
        method: 'POST',
        body: {
          action,
          reviewNotes: (reviewNotesMap[app.id] || '').trim() || undefined,
          ...extra
        }
      });
      setBanner({ type: 'green', text: res.message });
      await loadData();
    } catch (err) {
      setBanner({ type: 'red', text: err.message });
      throw err;
    } finally {
      setBusyId(null);
    }
  };

  const handleDocReview = async (doc, status, reason = null) => {
    setBusyId(`doc-${doc.id}`);
    setBanner(null);
    try {
      const res = await apiRequest(`/rto/platform/documents/${doc.id}/review`, {
        method: 'POST',
        body: { status, reason }
      });
      setBanner({ type: 'green', text: res.message });
      await loadData();
    } catch (err) {
      setBanner({ type: 'red', text: err.message });
      throw err;
    } finally {
      setBusyId(null);
    }
  };

  const handleCreateOffice = async (e) => {
    e.preventDefault();
    const chosenState = allStates.find((s) => s.stateCode === newStateCode);
    if (!chosenState) {
      setBanner({ type: 'red', text: 'Please select an Indian State / Union Territory for the new RTO office.' });
      return;
    }
    setCreatingOffice(true);
    setBanner(null);
    try {
      const res = await apiRequest('/rto/platform/offices', {
        method: 'POST',
        body: {
          rtoCode: newCode.trim().toUpperCase(),
          officeName: newName.trim(),
          city: newCity.trim(),
          district: newDistrict.trim() || newCity.trim(),
          stateCode: chosenState.stateCode,
          state: chosenState.stateName,
          address: newAddress.trim(),
          contactPhone: newPhone.trim() || undefined,
          officialEmail: newEmail.trim() || undefined
        }
      });
      setBanner({ type: 'green', text: res.message });
      setNewCode('');
      setNewName('');
      setNewCity('');
      setNewDistrict('');
      setNewStateCode('');
      setNewAddress('');
      setNewPhone('');
      setNewEmail('');
      await loadData();
    } catch (err) {
      setBanner({ type: 'red', text: err.message });
    } finally {
      setCreatingOffice(false);
    }
  };

  const summary = overview?.summary || {};
  const offices = overview?.offices || [];
  const approvedOfficers = applications.filter((a) => a.approval_status === 'approved');

  const officesForFilter = offices.filter((o) => {
    if (stateFilter === 'all') return true;
    return String(o.state_code || String(o.rto_code || '').split('-')[0]).toUpperCase() === stateFilter;
  });

  const filteredApplications = applications.filter((a) => {
    if (statusFilter !== 'all' && a.approval_status !== statusFilter) return false;
    if (stateFilter !== 'all') {
      const appSt = String(a.rto_state_code || a.selected_state_code || String(a.rto_code || '').split('-')[0]).toUpperCase();
      if (appSt !== stateFilter) return false;
    }
    if (officeFilter !== 'all' && String(a.rto_office_id) !== String(officeFilter)) return false;
    return true;
  });

  return (
    <div className="portal-layout">
      <aside className="sidebar" aria-label="Pattrack Admin Navigation">
        <div className="sidebar-brand">
          <span className="brand-badge">PATTRACK SUPER ADMIN</span>
          <h1>Admin Console</h1>
          <p>RTO Officer Approvals &amp; Jurisdiction Control</p>
        </div>

        <nav className="sidebar-nav">
          <button
            type="button"
            className={`side-btn ${tab === 'applications' ? 'active' : ''}`}
            onClick={() => setTab('applications')}
          >
            RTO Officer Applications
            <span className="nav-count">{summary.pending_officers ?? 0}</span>
          </button>
          <button
            type="button"
            className={`side-btn ${tab === 'approvedOfficers' ? 'active' : ''}`}
            onClick={() => setTab('approvedOfficers')}
          >
            Approved Officers
            <span className="nav-count">{approvedOfficers.length}</span>
          </button>
          <button
            type="button"
            className={`side-btn ${tab === 'offices' ? 'active' : ''}`}
            onClick={() => setTab('offices')}
          >
            RTO Offices
            <span className="nav-count">{summary.totalOffices || offices.length}</span>
          </button>
          <button
            type="button"
            className={`side-btn ${tab === 'audit' ? 'active' : ''}`}
            onClick={() => setTab('audit')}
          >
            Audit Logs
          </button>
        </nav>

        <div className="sidebar-footer">
          <div style={{ fontSize: 12, color: '#cbd5e1', fontWeight: 600 }}>
            {overview?.platformAdmin?.fullName || user.profile?.full_name || user.email}
          </div>
          <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 10 }}>
            {overview?.platformAdmin?.title || 'Pattrack Super Administrator'}
          </div>
          <button type="button" className="btn red" style={{ width: '100%' }} onClick={() => onLogout()}>
            Sign Out
          </button>
        </div>
      </aside>

      <div className="main-column">
        <header className="topbar">
          <div>
            <strong>Pattrack Admin — RTO Officer Verification &amp; Governance</strong>
            <div style={{ fontSize: 12, color: '#94a3b8' }}>
              Review official officer documents, approve or reject office access, and audit actions
            </div>
          </div>
          <div className="topbar-meta">
            <span className="pill live">SUPER ADMIN ACTIVE</span>
            <button type="button" className="btn secondary" onClick={loadData}>
              Refresh
            </button>
          </div>
        </header>

        <main className="content">
          {banner && (
            <div className={`alert-banner ${banner.type} row-between`} role="status" style={{ marginBottom: 14 }}>
              <strong>{banner.text}</strong>
              <button type="button" className="btn secondary" onClick={() => setBanner(null)}>
                Dismiss
              </button>
            </div>
          )}

          <section className="stats-grid" aria-label="Admin Overview Summary">
            <div className="stat-card">
              <div className="label">Pending Officer Requests</div>
              <div className="value">{summary.pending_officers ?? 0}</div>
            </div>
            <div className="stat-card">
              <div className="label">Approved RTO Officers</div>
              <div className="value">{summary.approved_officers ?? 0}</div>
            </div>
            <div className="stat-card">
              <div className="label">Rejected Applications</div>
              <div className="value">{summary.rejected_officers ?? 0}</div>
            </div>
            <div className="stat-card">
              <div className="label">Verified RTO Offices</div>
              <div className="value">{summary.totalOffices ?? offices.length}</div>
            </div>
          </section>

          {tab === 'applications' && (
            <section className="panel" aria-labelledby="plat-apps-heading">
              <div className="row-between" style={{ flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
                <h2 id="plat-apps-heading" className="section-title" style={{ margin: 0 }}>
                  RTO Officer Registration Requests ({filteredApplications.length})
                </h2>
                <search>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    <label htmlFor="admin-state-filter" className="visually-hidden">Filter by State / UT</label>
                    <select
                      id="admin-state-filter"
                      className="input"
                      style={{ width: 200, margin: 0 }}
                      value={stateFilter}
                      onChange={(e) => {
                        setStateFilter(e.target.value);
                        setOfficeFilter('all');
                      }}
                    >
                      <option value="all">All States &amp; UTs</option>
                      {allStates.map((s) => (
                        <option key={s.stateCode} value={s.stateCode}>
                          {s.stateName} ({s.stateCode})
                        </option>
                      ))}
                    </select>
                    <label htmlFor="admin-office-filter" className="visually-hidden">Filter by RTO office</label>
                    <select
                      id="admin-office-filter"
                      className="input"
                      style={{ width: 220, margin: 0 }}
                      value={officeFilter}
                      onChange={(e) => setOfficeFilter(e.target.value)}
                    >
                      <option value="all">All RTO Offices</option>
                      {officesForFilter.map((o) => (
                        <option key={o.id} value={String(o.id)}>
                          {o.rto_code} — {o.office_name}
                        </option>
                      ))}
                    </select>
                    {['all', 'pending', 'approved', 'rejected', 'resubmission_requested', 'suspended'].map((st) => (
                      <button
                        key={st}
                        type="button"
                        className={`tab-btn ${statusFilter === st ? 'active' : ''}`}
                        onClick={() => setStatusFilter(st)}
                      >
                        {st.replace(/_/g, ' ').toUpperCase()}
                      </button>
                    ))}
                  </div>
                </search>
              </div>

              {filteredApplications.length === 0 ? (
                <p className="field-hint">No RTO officer applications match this filter right now.</p>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  {filteredApplications.map((app) => (
                    <article key={app.id} className="emergency-card">
                      <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                        <div>
                          <strong style={{ fontSize: 16 }}>
                            {app.full_name} — <code>{app.application_ref || `RTO-${app.id}`}</code>
                          </strong>
                          <div style={{ fontSize: 13, color: '#cbd5e1', marginTop: 4 }}>
                            State: <b>{app.rto_state || app.selected_state_name || 'N/A'}</b>{' '}
                            {(app.rto_state_code || app.selected_state_code) ? `(${app.rto_state_code || app.selected_state_code})` : ''} •{' '}
                            Requested Office: <b>{app.rto_code} — {app.rto_office_name}</b>
                            {app.rto_city ? ` (${app.rto_city})` : ''}
                            {' '}•{' '}
                            <span className={`badge ${app.rto_office_verified ? 'green' : 'amber'}`}>
                              {app.rto_office_verified ? 'Office Verified' : `Directory (${app.rto_directory_source || app.selected_rto_source || 'External Ref'})`}
                            </span>
                          </div>
                        </div>
                        <span className={`badge ${statusBadgeClass(app.approval_status)}`}>
                          {app.approval_status.replace(/_/g, ' ').toUpperCase()}
                        </span>
                      </div>

                      <div
                        style={{
                          fontSize: 13,
                          color: '#cbd5e1',
                          marginTop: 8,
                          display: 'grid',
                          gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                          gap: 8
                        }}
                      >
                        <div><b>Email:</b> {app.email}</div>
                        <div><b>Phone:</b> {app.phone}</div>
                        <div><b>Designation:</b> {app.designation}</div>
                        <div><b>Department:</b> {app.department || 'Motor Vehicles / Traffic Coordination'}</div>
                        <div><b>Badge / Employee ID:</b> {app.badge_number || 'N/A'}</div>
                        <div><b>Submitted:</b> {new Date(app.created_at).toLocaleString()}</div>
                        {app.approved_at && (
                          <div><b>Approved At:</b> {new Date(app.approved_at).toLocaleString()}</div>
                        )}
                        {app.approved_by_email && (
                          <div><b>Approved By:</b> {app.approved_by_email}</div>
                        )}
                      </div>

                      {app.verification_notes && (
                        <p className="field-hint" style={{ marginTop: 6 }}>
                          <b>Applicant Remarks:</b> {app.verification_notes}
                        </p>
                      )}
                      {app.rejection_reason && (
                        <p style={{ fontSize: 13, color: '#fca5a5', margin: '4px 0' }}>
                          <b>Rejection Reason:</b> {app.rejection_reason}
                        </p>
                      )}
                      {app.resubmission_reason && (
                        <p style={{ fontSize: 13, color: '#fde68a', margin: '4px 0' }}>
                          <b>Resubmission Requested:</b> {app.resubmission_reason}
                        </p>
                      )}
                      {app.suspension_reason && (
                        <p style={{ fontSize: 13, color: '#fca5a5', margin: '4px 0' }}>
                          <b>Suspension Reason:</b> {app.suspension_reason}
                        </p>
                      )}
                      {app.review_notes && (
                        <p className="field-hint" style={{ marginTop: 4 }}>
                          <b>Admin Review Note:</b> {app.review_notes}
                          {app.reviewed_by_platform_email ? ` (${app.reviewed_by_platform_email})` : ''}
                        </p>
                      )}

                      <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                        <div style={{ fontSize: 12, fontWeight: 700, color: '#94a3b8', marginBottom: 6 }}>
                          Submitted Identity &amp; Employment Documents ({(app.documents || []).length})
                        </div>
                        {(app.documents || []).length === 0 ? (
                          <p className="field-hint">No official verification files attached.</p>
                        ) : (
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                            {app.documents.map((doc) => (
                              <div
                                key={doc.id}
                                style={{
                                  background: 'rgba(15,23,42,0.55)',
                                  padding: '8px 10px',
                                  borderRadius: 8
                                }}
                              >
                                <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                                  <div style={{ fontSize: 13 }}>
                                    <b>{docLabel(doc.document_type)}</b>: {doc.file_name}{' '}
                                    <span className={`badge ${statusBadgeClass(doc.verification_status)}`}>
                                      {doc.verification_status}
                                    </span>
                                    {doc.rejection_reason && (
                                      <span style={{ color: '#fca5a5', marginLeft: 8 }}>({doc.rejection_reason})</span>
                                    )}
                                  </div>
                                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                    <button
                                      type="button"
                                      className="btn secondary"
                                      onClick={() => handlePreviewDoc(doc)}
                                    >
                                      {previewDocId === doc.id && previewState.url ? 'Hide Preview' : 'Preview Doc'}
                                    </button>
                                    <button
                                      type="button"
                                      className="btn secondary"
                                      onClick={() =>
                                        openProtectedPlatformVerificationDocument(doc.id).catch((e) =>
                                          setBanner({ type: 'red', text: e.message })
                                        )
                                      }
                                    >
                                      Open in New Tab
                                    </button>
                                    {doc.verification_status !== 'verified' && (
                                      <button
                                        type="button"
                                        className="btn green"
                                        disabled={busyId === `doc-${doc.id}`}
                                        onClick={() => handleDocReview(doc, 'verified')}
                                      >
                                        Verify Doc
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="btn red"
                                      disabled={busyId === `doc-${doc.id}`}
                                      onClick={() =>
                                        openReasonDialog({
                                          title: `Reject Document: ${docLabel(doc.document_type)}`,
                                          subtitle: 'Specify why this submitted document was rejected.',
                                          confirmLabel: 'Reject Document',
                                          onConfirm: async (reason) => handleDocReview(doc, 'rejected', reason)
                                        })
                                      }
                                    >
                                      Reject Doc
                                    </button>
                                    <button
                                      type="button"
                                      className="btn amber"
                                      disabled={busyId === `doc-${doc.id}`}
                                      onClick={() =>
                                        openReasonDialog({
                                          title: `Request Document Resubmission: ${docLabel(doc.document_type)}`,
                                          subtitle: 'Specify clearly why this file must be re-uploaded.',
                                          confirmLabel: 'Flag Resubmission',
                                          onConfirm: async (reason) =>
                                            handleDocReview(doc, 'resubmission_requested', reason)
                                        })
                                      }
                                    >
                                      Request Resubmission
                                    </button>
                                  </div>
                                </div>

                                {previewDocId === doc.id && (
                                  <div className="doc-preview-box">
                                    {previewState.loading && <p className="field-hint">Loading protected file...</p>}
                                    {previewState.error && (
                                      <p style={{ color: '#fca5a5', fontSize: 12 }}>{previewState.error}</p>
                                    )}
                                    {previewState.url && previewState.mimeType.startsWith('image/') && (
                                      <img
                                        src={previewState.url}
                                        alt={`${docLabel(doc.document_type)} preview`}
                                        className="doc-preview-img"
                                      />
                                    )}
                                    {previewState.url && previewState.mimeType === 'application/pdf' && (
                                      <iframe title={doc.file_name} src={previewState.url} className="doc-preview-frame" />
                                    )}
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--border)' }}>
                        <label htmlFor={`notes-${app.id}`}>Admin Review Notes (Optional)</label>
                        <input
                          id={`notes-${app.id}`}
                          type="text"
                          className="input"
                          placeholder="Record verification remarks, badge check, or office assignment note..."
                          value={reviewNotesMap[app.id] || ''}
                          onChange={(e) => setReviewNotesMap((m) => ({ ...m, [app.id]: e.target.value }))}
                        />

                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                          {app.approval_status !== 'approved' && app.approval_status !== 'suspended' && (
                            <button
                              type="button"
                              className="btn green"
                              disabled={busyId === `app-${app.id}`}
                              onClick={() => handleDecision(app, 'approve')}
                            >
                              {busyId === `app-${app.id}` ? 'Processing...' : 'Approve Application'}
                            </button>
                          )}
                          {(app.approval_status === 'pending' || app.approval_status === 'resubmission_requested') && (
                            <button
                              type="button"
                              className="btn amber"
                              disabled={busyId === `app-${app.id}`}
                              onClick={() =>
                                openReasonDialog({
                                  title: `Request Document Resubmission: ${app.full_name}`,
                                  subtitle: 'Officer remains locked until replacement official documents are uploaded.',
                                  confirmLabel: 'Send Resubmission Request',
                                  onConfirm: async (reason) => handleDecision(app, 'request_resubmission', { reason })
                                })
                              }
                            >
                              Request Resubmission
                            </button>
                          )}
                          {app.approval_status !== 'rejected' && app.approval_status !== 'suspended' && (
                            <button
                              type="button"
                              className="btn red"
                              disabled={busyId === `app-${app.id}`}
                              onClick={() =>
                                openReasonDialog({
                                  title: `Reject Officer Application: ${app.full_name}`,
                                  subtitle: 'Account remains inactive and rejection reason is recorded in audit logs.',
                                  confirmLabel: 'Confirm Rejection',
                                  onConfirm: async (reason) => handleDecision(app, 'reject', { reason })
                                })
                              }
                            >
                              Reject Application
                            </button>
                          )}
                          {app.approval_status === 'approved' && (
                            <button
                              type="button"
                              className="btn red"
                              disabled={busyId === `app-${app.id}`}
                              onClick={() =>
                                openReasonDialog({
                                  title: `Suspend Officer Access: ${app.full_name}`,
                                  subtitle: 'Immediately revokes active sessions and blocks RTO login.',
                                  confirmLabel: 'Suspend Officer',
                                  onConfirm: async (reason) => handleDecision(app, 'suspend', { reason })
                                })
                              }
                            >
                              Suspend Officer
                            </button>
                          )}
                          {app.approval_status === 'suspended' && (
                            <button
                              type="button"
                              className="btn green"
                              disabled={busyId === `app-${app.id}`}
                              onClick={() => handleDecision(app, 'reactivate')}
                            >
                              Reactivate Officer
                            </button>
                          )}
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          )}

          {tab === 'approvedOfficers' && (
            <section className="panel" aria-labelledby="approved-officers-heading">
              <div className="row-between" style={{ flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
                <h2 id="approved-officers-heading" className="section-title" style={{ margin: 0 }}>
                  Previously Approved RTO Officers ({approvedOfficers.length})
                </h2>
                <button
                  type="button"
                  className="btn secondary"
                  onClick={() => {
                    setStatusFilter('approved');
                    setTab('applications');
                  }}
                >
                  Inspect Documents in Queue View
                </button>
              </div>
              {approvedOfficers.length === 0 ? (
                <p className="field-hint">No RTO officers have been approved yet.</p>
              ) : (
                <div className="table-wrapper" tabIndex={0} role="region" aria-labelledby="approved-officers-heading">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Officer Name &amp; Ref</th>
                        <th scope="col">Contact</th>
                        <th scope="col">Assigned RTO Office</th>
                        <th scope="col">Designation &amp; Badge</th>
                        <th scope="col">Approved By &amp; Date</th>
                        <th scope="col">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {approvedOfficers.map((o) => (
                        <tr key={o.id}>
                          <th>
                            <b>{o.full_name}</b><br />
                            <code>{o.application_ref || `RTO-${o.id}`}</code>
                          </th>
                          <td>
                            {o.email}<br />
                            <span className="field-hint">{o.phone}</span>
                          </td>
                          <td>
                            <b>{o.rto_code}</b> — {o.rto_office_name}<br />
                            <span className="field-hint">{o.rto_city}, {o.rto_state}</span>
                          </td>
                          <td>
                            {o.designation}<br />
                            <span className="field-hint">{o.badge_number}</span>
                          </td>
                          <td>
                            {o.approved_by_email || o.reviewed_by_platform_email || 'Admin'}<br />
                            <span className="field-hint">
                              {o.approved_at ? new Date(o.approved_at).toLocaleString() : 'N/A'}
                            </span>
                          </td>
                          <td>
                            <button
                              type="button"
                              className="btn red"
                              disabled={busyId === `app-${o.id}`}
                              onClick={() =>
                                openReasonDialog({
                                  title: `Suspend Officer Access: ${o.full_name}`,
                                  subtitle: 'Immediately revokes active sessions and blocks RTO portal access.',
                                  confirmLabel: 'Suspend Officer',
                                  onConfirm: async (reason) => handleDecision(o, 'suspend', { reason })
                                })
                              }
                            >
                              Suspend
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {tab === 'offices' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <section className="panel" aria-labelledby="offices-list-heading">
                <h2 id="offices-list-heading" className="section-title">
                  Registered RTO Offices ({offices.length})
                </h2>
                <div className="table-wrapper" tabIndex={0} role="region" aria-labelledby="offices-list-heading">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Code &amp; Office</th>
                        <th scope="col">Location</th>
                        <th scope="col">Approved Officers</th>
                        <th scope="col">Pending Requests</th>
                        <th scope="col">Queue Shortcut</th>
                      </tr>
                    </thead>
                    <tbody>
                      {offices.map((o) => (
                        <tr key={o.id}>
                          <th>
                            <b>{o.rto_code}</b><br />
                            <span>{o.office_name}</span>
                          </th>
                          <td>
                            {o.city}, {o.state} {o.state_code ? `(${o.state_code})` : ''}
                            <br />
                            <span className="field-hint">
                              {o.is_verified ? 'Verified in Pattrack' : `Provisioned (${o.directory_source || 'Directory'})`}
                            </span>
                          </td>
                          <td>
                            <span className={`badge ${Number(o.approved_officer_count || 0) > 0 ? 'green' : 'amber'}`}>
                              {o.approved_officer_count} Approved
                            </span>
                          </td>
                          <td>{o.pending_application_count} Pending</td>
                          <td>
                            <button
                              type="button"
                              className="btn secondary"
                              onClick={() => {
                                setOfficeFilter(String(o.id));
                                setStatusFilter('all');
                                setTab('applications');
                              }}
                            >
                              View Applications
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="panel" aria-labelledby="add-office-heading">
                <h2 id="add-office-heading" className="section-title">Register New Verified RTO Office</h2>
                <form onSubmit={handleCreateOffice}>
                  <div className="form-grid-2">
                    <div className="form-group">
                      <label htmlFor="new-rto-code">RTO Code *</label>
                      <input id="new-rto-code" className="input" placeholder="e.g. MH-06" value={newCode} onChange={(e) => setNewCode(e.target.value)} required />
                    </div>
                    <div className="form-group">
                      <label htmlFor="new-rto-name">Office Name *</label>
                      <input id="new-rto-name" className="input" placeholder="e.g. Pen Raigad RTO" value={newName} onChange={(e) => setNewName(e.target.value)} required />
                    </div>
                  </div>
                  <div className="form-grid-2">
                    <div className="form-group">
                      <label htmlFor="new-rto-city">City *</label>
                      <input id="new-rto-city" className="input" value={newCity} onChange={(e) => setNewCity(e.target.value)} required />
                    </div>
                    <div className="form-group">
                      <label htmlFor="new-rto-state">State / Union Territory *</label>
                      <select
                        id="new-rto-state"
                        className="input"
                        value={newStateCode}
                        onChange={(e) => setNewStateCode(e.target.value)}
                        required
                      >
                        <option value="" disabled>Select State / Union Territory...</option>
                        {allStates.map((s) => (
                          <option key={s.stateCode} value={s.stateCode}>
                            {s.stateName} ({s.stateCode})
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <div className="form-group">
                    <label htmlFor="new-rto-addr">Full Official Address *</label>
                    <input id="new-rto-addr" className="input" value={newAddress} onChange={(e) => setNewAddress(e.target.value)} required />
                  </div>
                  <div className="form-grid-2">
                    <div className="form-group">
                      <label htmlFor="new-rto-phone">Official Phone (Optional)</label>
                      <input id="new-rto-phone" className="input" value={newPhone} onChange={(e) => setNewPhone(e.target.value)} />
                    </div>
                    <div className="form-group">
                      <label htmlFor="new-rto-email">Official Email (Optional)</label>
                      <input id="new-rto-email" type="email" className="input" value={newEmail} onChange={(e) => setNewEmail(e.target.value)} />
                    </div>
                  </div>
                  <button type="submit" className="btn" disabled={creatingOffice}>
                    {creatingOffice ? 'Saving RTO Office...' : 'Register Verified RTO Office'}
                  </button>
                </form>
              </section>
            </div>
          )}

          {tab === 'audit' && (
            <section className="panel" aria-labelledby="plat-audit-heading">
              <h2 id="plat-audit-heading" className="section-title">
                Admin &amp; RTO Approval Audit Logs
              </h2>
              <div className="table-wrapper" tabIndex={0} role="region" aria-labelledby="plat-audit-heading">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Time</th>
                      <th scope="col">RTO Office</th>
                      <th scope="col">Actor</th>
                      <th scope="col">Action</th>
                      <th scope="col">Details</th>
                    </tr>
                  </thead>
                  <tbody>
                    {auditLogs.map((l) => (
                      <tr key={l.id}>
                        <td style={{ fontSize: 12, color: '#94a3b8' }}>{new Date(l.created_at).toLocaleString()}</td>
                        <td>{l.rto_code || 'Platform'}</td>
                        <td>{l.actor_email || 'System'}</td>
                        <th><code>{l.action}</code></th>
                        <td>{l.details}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </main>
      </div>

      <dialog ref={reasonDialogRef} aria-labelledby="plat-dialog-title" onClose={() => setDialogState(null)}>
        {dialogState && (
          <form onSubmit={submitReasonDialog}>
            <h1 id="plat-dialog-title" style={{ marginTop: 0, fontSize: 18 }}>{dialogState.title}</h1>
            <p className="field-hint" style={{ marginBottom: 12 }}>{dialogState.subtitle}</p>
            {dialogError && <div className="alert-banner red" role="alert">{dialogError}</div>}
            <label htmlFor="plat-dialog-reason">Mandatory Reason *</label>
            <textarea
              id="plat-dialog-reason"
              rows={3}
              autoFocus
              required
              placeholder="Enter clear verification reason..."
              value={dialogReason}
              onChange={(e) => setDialogReason(e.target.value)}
            />
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 10 }}>
              <button type="button" className="btn secondary" onClick={closeReasonDialog}>Cancel</button>
              <button type="submit" className="btn red" disabled={dialogBusy}>
                {dialogBusy ? 'Submitting...' : dialogState.confirmLabel}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </div>
  );
}
