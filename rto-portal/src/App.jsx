import React, { useCallback, useEffect, useRef, useState } from 'react';
import AuthPortal from './components/AuthPortal';
import RouteMap from './components/RouteMap';
import DriverDocumentReviewPanel from './components/DriverDocumentReviewPanel';
import PlatformAdminDashboard from './components/PlatformAdminDashboard';
import {
  apiRequest,
  clearAuth,
  getStoredAuth,
  saveAuth
} from './services/api';
import { connectRtoSocket, disconnectRtoSocket } from './services/socket';

function formatTelemetry(ts) {
  if (!ts) return { label: 'No GPS Fix Yet', badge: 'amber' };
  const ageSec = Math.max(0, Math.round((Date.now() - new Date(ts).getTime()) / 1000));
  if (ageSec <= 25) return { label: `LIVE (${ageSec}s ago)`, badge: 'green' };
  if (ageSec <= 90) return { label: `STALE (${ageSec}s ago)`, badge: 'amber' };
  return { label: `OLD (${Math.round(ageSec / 60)}m ago)`, badge: 'red' };
}

function emergencyStatusBadge(status) {
  if (status === 'completed') return 'green';
  if (status === 'cancelled') return 'red';
  if (status === 'searching') return 'red';
  return 'blue';
}

export default function App() {
  const stored = getStoredAuth();
  const [user, setUser] = useState(stored.user);
  const [sessionVerifying, setSessionVerifying] = useState(Boolean(stored.accessToken));

  const [tab, setTab] = useState('dashboard'); // dashboard | alerts | drivers | documents | tracking | history
  const [socketConnected, setSocketConnected] = useState(false);
  const [liveBanner, setLiveBanner] = useState(null);

  const [office, setOffice] = useState(null);
  const [jurisdictions, setJurisdictions] = useState([]);
  const [capabilities, setCapabilities] = useState({ googleMapsServerConfigured: false, routingProvider: 'auto' });
  const [stats, setStats] = useState({});
  const [emergencies, setEmergencies] = useState([]);
  const [historyList, setHistoryList] = useState([]);
  const [drivers, setDrivers] = useState([]);
  const [auditLogs, setAuditLogs] = useState([]);
  const [reports, setReports] = useState(null);

  const [selectedId, setSelectedId] = useState(null);
  const [selectedDetail, setSelectedDetail] = useState(null);
  const [detailRefreshKey, setDetailRefreshKey] = useState(0);
  const [selectedDriverId, setSelectedDriverId] = useState(null);
  const [driverFilter, setDriverFilter] = useState('all');
  const [historyFilter, setHistoryFilter] = useState('all');
  const [historySearch, setHistorySearch] = useState('');
  const [actionNotes, setActionNotes] = useState('');
  const [busyAction, setBusyAction] = useState(false);
  const [driverBanner, setDriverBanner] = useState(null);

  // Shared native accessible rejection dialog
  const rejectDialogRef = useRef(null);
  const [rejectModal, setRejectModal] = useState(null); // { title, subtitle, onConfirm }
  const [rejectReason, setRejectReason] = useState('');
  const [rejectError, setRejectError] = useState('');
  const [rejectBusy, setRejectBusy] = useState(false);

  const handleForceRevoke = useCallback((reasonMessage) => {
    disconnectRtoSocket();
    clearAuth();
    setUser(null);
    setLiveBanner(reasonMessage || 'Your RTO session was revoked.');
  }, []);

  useEffect(() => {
    const auth = getStoredAuth();
    if (!auth.accessToken) {
      setSessionVerifying(false);
      return;
    }
    apiRequest('/auth/me')
      .then((res) => {
        if (res.success && res.user && (res.user.role === 'rto_officer' || res.user.role === 'platform_admin')) {
          saveAuth({ user: res.user });
          setUser(res.user);
        } else {
          clearAuth();
          setUser(null);
        }
      })
      .catch(() => {
        clearAuth();
        setUser(null);
      })
      .finally(() => setSessionVerifying(false));
  }, []);

  const loadAllOfficeData = useCallback(async () => {
    if (!user || user.role !== 'rto_officer') return;
    try {
      const [dashRes, drvRes, histRes] = await Promise.all([
        apiRequest('/rto/dashboard'),
        apiRequest('/rto/drivers'),
        apiRequest('/rto/emergencies/history')
      ]);

      setOffice(dashRes.office || null);
      setJurisdictions(dashRes.jurisdictions || []);
      setCapabilities(dashRes.capabilities || { googleMapsServerConfigured: false, routingProvider: 'auto' });
      setStats(dashRes.stats || {});
      const activeList = dashRes.emergencies || [];
      setEmergencies(activeList);
      setHistoryList(histRes.emergencies || []);
      setDrivers(drvRes.drivers || []);

      if (activeList.length > 0) {
        setSelectedId((prev) =>
          prev && activeList.some((e) => Number(e.id) === Number(prev)) ? prev : activeList[0].id
        );
      } else {
        setSelectedId(null);
      }
      setDetailRefreshKey((k) => k + 1);
    } catch (err) {
      if (err.status === 401 || err.status === 403) {
        handleForceRevoke(err.message);
      }
    }
  }, [user, handleForceRevoke]);

  const loadHistoryAux = useCallback(async () => {
    if (!user || user.role !== 'rto_officer') return;
    try {
      const [logRes, repRes] = await Promise.all([
        apiRequest('/rto/audit-logs'),
        apiRequest('/rto/reports/summary')
      ]);
      setAuditLogs(logRes.logs || []);
      setReports(repRes.summary || null);
    } catch (_) {}
  }, [user]);

  useEffect(() => {
    loadAllOfficeData();
  }, [loadAllOfficeData]);

  useEffect(() => {
    if (tab === 'history') {
      loadHistoryAux();
    }
  }, [tab, loadHistoryAux]);

  // Fetch detailed breadcrumbs & timeline when inspecting an emergency in alerts/tracking/history
  useEffect(() => {
    if (!selectedId || !user) {
      setSelectedDetail(null);
      return;
    }
    apiRequest(`/rto/emergencies/${selectedId}`)
      .then((res) => setSelectedDetail(res))
      .catch(() => setSelectedDetail(null));
  }, [selectedId, user, detailRefreshKey]);

  // Real-time Socket.IO subscription scoped strictly to officer's single RTO office
  useEffect(() => {
    if (!user || !user.rtoOfficeId || user.role !== 'rto_officer') return undefined;
    const sock = connectRtoSocket({
      rtoOfficeId: user.rtoOfficeId,
      onConnectionChange: (ok) => setSocketConnected(ok),
      onAuthRevoked: (payload) => handleForceRevoke(payload?.message),
      onEmergencyAlert: (payload) => {
        setLiveBanner(
          `NEW SOS ALERT ${payload.requestCode}: ${payload.pickup?.address || 'Jurisdiction SOS'}${payload.hospital?.name ? ` -> ${payload.hospital.name}` : ''}`
        );
        if (payload.emergencyRequestId) setSelectedId(payload.emergencyRequestId);
        loadAllOfficeData();
      },
      onAmbulanceLocation: (telemetry) => {
        setEmergencies((prev) =>
          prev.map((em) =>
            Number(em.id) === Number(telemetry.requestId)
              ? {
                  ...em,
                  ambulance_latitude: telemetry.latitude,
                  ambulance_longitude: telemetry.longitude,
                  ambulance_speed: telemetry.speed,
                  ambulance_heading: telemetry.heading,
                  ambulance_location_updated_at: telemetry.timestamp,
                  telemetry_state: 'live'
                }
              : em
          )
        );
        setSelectedDetail((prev) =>
          prev && Number(prev.emergency?.id) === Number(telemetry.requestId)
            ? {
                ...prev,
                emergency: {
                  ...prev.emergency,
                  ambulance_latitude: telemetry.latitude,
                  ambulance_longitude: telemetry.longitude,
                  ambulance_speed: telemetry.speed,
                  ambulance_heading: telemetry.heading,
                  ambulance_location_updated_at: telemetry.timestamp,
                  telemetry_state: 'live'
                },
                breadcrumbs: [{ latitude: telemetry.latitude, longitude: telemetry.longitude, timestamp: telemetry.timestamp }, ...(prev.breadcrumbs || [])].slice(0, 100)
              }
            : prev
        );
      },
      onClearanceUpdated: (clr) => {
        setEmergencies((prev) =>
          prev.map((em) =>
            Number(em.road_clearance_request_id) === Number(clr.roadClearanceRequestId)
              ? { ...em, clearance_status: clr.clearanceStatus, action_notes: clr.actionNotes }
              : em
          )
        );
        setSelectedDetail((prev) =>
          prev && Number(prev.emergency?.road_clearance_request_id) === Number(clr.roadClearanceRequestId)
            ? {
                ...prev,
                emergency: {
                  ...prev.emergency,
                  clearance_status: clr.clearanceStatus,
                  action_notes: clr.actionNotes
                }
              }
            : prev
        );
      },
      onStatusUpdate: () => {
        loadAllOfficeData();
      }
    });
    return () => {
      if (sock) disconnectRtoSocket();
    };
  }, [user, loadAllOfficeData, handleForceRevoke]);

  const openRejectDialog = ({ title, subtitle, onConfirm }) => {
    setRejectReason('');
    setRejectError('');
    setRejectModal({ title, subtitle, onConfirm });
    setTimeout(() => rejectDialogRef.current?.showModal(), 0);
  };

  const closeRejectDialog = () => {
    rejectDialogRef.current?.close();
    setRejectModal(null);
  };

  const submitRejectDialog = async (e) => {
    e.preventDefault();
    const clean = rejectReason.trim();
    if (!clean) {
      setRejectError('Please provide an official rejection reason.');
      return;
    }
    setRejectBusy(true);
    setRejectError('');
    try {
      await rejectModal.onConfirm(clean);
      closeRejectDialog();
    } catch (err) {
      setRejectError(err.message);
    } finally {
      setRejectBusy(false);
    }
  };

  if (sessionVerifying) {
    return (
      <div className="auth-wrapper">
        <div className="auth-card">
          <h2 style={{ marginTop: 0 }}>Verifying Officer Session...</h2>
          <p className="field-hint">Checking office jurisdiction authorization.</p>
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <AuthPortal
        onAuthenticated={(u) => {
          setUser(u);
        }}
      />
    );
  }

  const handleLogout = async (forcedBanner = null) => {
    const { refreshToken } = getStoredAuth();
    await apiRequest('/auth/logout', { method: 'POST', body: { refreshToken } }).catch(() => {});
    disconnectRtoSocket();
    clearAuth();
    setUser(null);
    if (forcedBanner) {
      setLiveBanner(forcedBanner);
    }
  };

  if (user.role === 'platform_admin') {
    return <PlatformAdminDashboard user={user} onLogout={handleLogout} />;
  }

  const selectedEmergency =
    selectedDetail?.emergency ||
    emergencies.find((e) => Number(e.id) === Number(selectedId)) ||
    emergencies[0] ||
    null;

  const telemetry = formatTelemetry(selectedEmergency?.ambulance_location_updated_at);
  const browserGoogleKeySet = Boolean((import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '').trim());

  const handleUpdateClearance = async (clearanceStatus) => {
    if (!selectedEmergency?.road_clearance_request_id) return;
    setBusyAction(true);
    try {
      await apiRequest(`/rto/clearances/${selectedEmergency.road_clearance_request_id}/status`, {
        method: 'POST',
        body: { clearanceStatus, actionNotes: actionNotes.trim() || undefined }
      });
      setActionNotes('');
      await loadAllOfficeData();
    } catch (err) {
      alert(err.message);
    } finally {
      setBusyAction(false);
    }
  };

  const handleQuickApprove = async (endpoint) => {
    setBusyAction(true);
    setDriverBanner(null);
    try {
      const res = await apiRequest(endpoint, { method: 'POST', body: { action: 'approve' } });
      setDriverBanner({ type: 'green', text: res.message || 'Verification updated.' });
      await loadAllOfficeData();
    } catch (err) {
      setDriverBanner({ type: 'red', text: err.message || 'Verification failed.' });
    } finally {
      setBusyAction(false);
    }
  };

  const filteredDrivers = drivers.filter((d) =>
    driverFilter === 'all' ? true : d.verification_status === driverFilter
  );

  const filteredHistory = historyList.filter((h) => {
    if (historyFilter !== 'all' && h.status !== historyFilter) return false;
    if (!historySearch.trim()) return true;
    const q = historySearch.trim().toLowerCase();
    return (
      String(h.request_code || '').toLowerCase().includes(q) ||
      String(h.patient_name || '').toLowerCase().includes(q) ||
      String(h.driver_name || '').toLowerCase().includes(q) ||
      String(h.pickup_address || '').toLowerCase().includes(q) ||
      String(h.hospital_name || '').toLowerCase().includes(q)
    );
  });

  return (
    <div className="portal-layout">
      <aside className="sidebar" aria-label="RTO Operations Navigation">
        <div className="sidebar-brand">
          <span className="brand-badge">PATTRACK RTO PORTAL</span>
          <h1>{office?.rtoCode || user.profile?.rto_code || 'RTO'}</h1>
          <p>{office?.officeName || user.profile?.rto_office_name || 'Operations Center'}</p>
        </div>

        <nav className="sidebar-nav">
          <button type="button" className={`side-btn ${tab === 'dashboard' ? 'active' : ''}`} onClick={() => setTab('dashboard')}>
            RTO Dashboard
          </button>
          <button type="button" className={`side-btn ${tab === 'alerts' ? 'active' : ''}`} onClick={() => setTab('alerts')}>
            Incoming Emergency Alerts
            <span className="nav-count">{emergencies.length}</span>
          </button>
          <button type="button" className={`side-btn ${tab === 'drivers' ? 'active' : ''}`} onClick={() => setTab('drivers')}>
            Driver Applications
            <span className="nav-count">{stats.pendingDrivers || 0}</span>
          </button>
          <button type="button" className={`side-btn ${tab === 'documents' ? 'active' : ''}`} onClick={() => setTab('documents')}>
            Driver Document Review
          </button>
          <button type="button" className={`side-btn ${tab === 'tracking' ? 'active' : ''}`} onClick={() => setTab('tracking')}>
            Live Ambulance Tracking
          </button>
          <button type="button" className={`side-btn ${tab === 'history' ? 'active' : ''}`} onClick={() => setTab('history')}>
            Emergency History
            <span className="nav-count">{historyList.length}</span>
          </button>
        </nav>

        <div className="sidebar-footer">
          <div style={{ fontSize: 12, color: '#cbd5e1', fontWeight: 600 }}>
            {user.profile?.full_name || user.email}
          </div>
          <div style={{ fontSize: 11, color: '#94a3b8', marginBottom: 10 }}>
            {user.profile?.designation || 'RTO Officer'} • {office?.rtoCode || user.profile?.rto_code || 'Assigned Office'}
          </div>
          <button type="button" className="btn red" style={{ width: '100%' }} onClick={() => handleLogout()}>
            Sign Out
          </button>
        </div>
      </aside>

      <div className="main-column">
        <header className="topbar">
          <div>
            <strong>
              {office?.rtoCode || user.profile?.rto_code} — {office?.officeName || user.profile?.rto_office_name}
            </strong>
            <div style={{ fontSize: 12, color: '#94a3b8' }}>
              Jurisdiction District: {office?.district || 'N/A'}, {office?.state || user.profile?.rto_state || 'India'}
            </div>
          </div>
          <div className="topbar-meta">
            <span className={`pill ${socketConnected ? 'live' : 'offline'}`}>
              {socketConnected ? '● REAL-TIME SOCKET CONNECTED' : '○ RECONNECTING'}
            </span>
            <span className={`pill ${browserGoogleKeySet || capabilities.googleMapsServerConfigured ? 'office' : ''}`}>
              {browserGoogleKeySet
                ? 'Google Maps JS: Configured'
                : capabilities.googleMapsServerConfigured
                ? 'Routing: Google Server Key'
                : 'Map Mode: OpenStreetMap + Google Links'}
            </span>
            <button type="button" className="btn secondary" onClick={loadAllOfficeData}>
              Refresh
            </button>
          </div>
        </header>

        <main className="content">
          {liveBanner && (
            <div className="alert-banner red row-between" role="status" style={{ marginBottom: 14 }}>
              <strong>{liveBanner}</strong>
              <button type="button" className="btn secondary" onClick={() => setLiveBanner(null)}>
                Dismiss
              </button>
            </div>
          )}

          {tab === 'dashboard' && (
            <div>
              <section className="stats-grid" aria-label="Jurisdiction Summary Metrics">
                <div className="stat-card">
                  <div className="label">Active Jurisdiction Alerts</div>
                  <div className="value">{stats.activeAlerts ?? emergencies.length}</div>
                </div>
                <div className="stat-card">
                  <div className="label">Pending Driver Applications</div>
                  <div className="value">{stats.pendingDrivers || 0}</div>
                </div>
                <div className="stat-card">
                  <div className="label">Verified &amp; Online Fleet</div>
                  <div className="value">{stats.onlineDrivers || 0} / {stats.verifiedDrivers || 0}</div>
                </div>
                <div className="stat-card">
                  <div className="label">Completed / Closed Alerts</div>
                  <div className="value">{historyList.length}</div>
                </div>
              </section>

              <div className="split-equal">
                <section className="panel">
                  <div className="row-between" style={{ marginBottom: 10 }}>
                    <h2 className="section-title" style={{ margin: 0 }}>Active Jurisdiction Emergencies</h2>
                    <button type="button" className="btn secondary" onClick={() => setTab('alerts')}>
                      View All Alerts
                    </button>
                  </div>
                  {emergencies.length === 0 ? (
                    <p className="field-hint">No active emergencies in {office?.rtoCode || 'this'} jurisdiction right now.</p>
                  ) : (
                    <div className="alert-list">
                      {emergencies.slice(0, 6).map((em) => (
                        <div key={em.id} className="emergency-card">
                          <div className="row-between">
                            <strong>{em.request_code}</strong>
                            <span className={`badge ${emergencyStatusBadge(em.status)}`}>{em.status}</span>
                          </div>
                          <div style={{ fontSize: 13, marginTop: 6 }}>
                            <b>Patient:</b> {em.patient_name} ({em.blood_group})<br />
                            <b>Location:</b> {em.pickup_address}<br />
                            {em.hospital_name && <><b>Hospital:</b> {em.hospital_name}<br /></>}
                            {em.jurisdiction_matched_locality && (
                              <span className="field-hint">Matched Jurisdiction: {em.jurisdiction_matched_locality}</span>
                            )}
                          </div>
                          <div style={{ marginTop: 8 }}>
                            <button
                              type="button"
                              className="btn"
                              onClick={() => {
                                setSelectedId(em.id);
                                setTab('tracking');
                              }}
                            >
                              Track Live
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                <section className="panel">
                  <h2 className="section-title">Covered Jurisdiction Zones ({jurisdictions.length})</h2>
                  <p className="field-hint" style={{ marginBottom: 10 }}>
                    Patient SOS coordinates and PIN codes matching these areas are automatically routed to {office?.rtoCode || 'your office'}.
                  </p>
                  <div className="jurisdiction-chips">
                    {jurisdictions.map((j) => (
                      <div key={j.id} className="jurisdiction-card">
                        <strong>{j.locality_name}</strong>
                        <span>{j.taluka_or_zone}</span>
                        <code>PINs: {j.pincodes || j.primary_pincode}</code>
                      </div>
                    ))}
                  </div>
                </section>
              </div>
            </div>
          )}

          {tab === 'alerts' && (
            <section className="panel" aria-labelledby="alerts-heading">
              <div className="row-between" style={{ marginBottom: 12 }}>
                <h2 id="alerts-heading" className="section-title" style={{ margin: 0 }}>
                  Incoming Emergency Alerts — {office?.rtoCode} Jurisdiction
                </h2>
                <span className="field-hint">{emergencies.length} active alert(s)</span>
              </div>
              <div tabIndex={0} role="region" aria-labelledby="alerts-heading" className="table-wrapper">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Code &amp; Stage</th>
                      <th scope="col">Patient &amp; Pickup</th>
                      <th scope="col">Jurisdiction Match</th>
                      <th scope="col">Driver &amp; Ambulance</th>
                      <th scope="col">Destination Hospital &amp; Route</th>
                      <th scope="col">Clearance / Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {emergencies.length === 0 ? (
                      <tr>
                        <td colSpan={6} style={{ color: '#94a3b8' }}>No active incoming SOS alerts in this jurisdiction.</td>
                      </tr>
                    ) : (
                      emergencies.map((em) => (
                        <tr key={em.id}>
                          <th>
                            <strong>{em.request_code}</strong><br />
                            <span className={`badge ${emergencyStatusBadge(em.status)}`}>{em.status}</span>
                          </th>
                          <td>
                            <b>{em.patient_name}</b> ({em.blood_group})<br />
                            <span>{em.pickup_address}</span><br />
                            <span className="field-hint">
                              {Number(em.pickup_latitude).toFixed(5)}, {Number(em.pickup_longitude).toFixed(5)}
                            </span>
                          </td>
                          <td>
                            {em.jurisdiction_matched_locality || 'Assigned'}<br />
                            <span className="field-hint">{em.jurisdiction_resolution_method || 'verified'}</span>
                          </td>
                          <td>
                            {em.driver_name ? (
                              <>
                                <b>{em.driver_name}</b><br />
                                <span>{em.ambulance_registration} ({em.driver_phone})</span>
                              </>
                            ) : (
                              <span className="field-hint">Searching nearby driver...</span>
                            )}
                          </td>
                          <td>
                            {em.hospital_name ? (
                              <>
                                <b>{em.hospital_name}</b><br />
                                <span className="field-hint">
                                  {em.route_distance_km ? `${em.route_distance_km} km` : 'Distance N/A'}
                                  {em.route_eta_seconds ? ` (~${Math.max(1, Math.round(em.route_eta_seconds / 60))} mins)` : ''}
                                </span>
                              </>
                            ) : (
                              <span className="field-hint">Pending hospital selection</span>
                            )}
                          </td>
                          <td>
                            {em.clearance_status && (
                              <div style={{ marginBottom: 6 }}>
                                <span className="badge blue">{em.clearance_status}</span>
                              </div>
                            )}
                            <button
                              type="button"
                              className="btn"
                              onClick={() => {
                                setSelectedId(em.id);
                                setTab('tracking');
                              }}
                            >
                              Live Map &amp; Clearance
                            </button>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {tab === 'drivers' && (
            <section className="panel" aria-labelledby="drivers-heading">
              <div className="row-between" style={{ flexWrap: 'wrap', marginBottom: 12 }}>
                <h2 id="drivers-heading" className="section-title" style={{ margin: 0 }}>
                  Driver Applications &amp; Registered Ambulances ({office?.rtoCode})
                </h2>
                <div style={{ display: 'flex', gap: 8 }}>
                  {['all', 'pending', 'verified', 'rejected'].map((st) => (
                    <button
                      key={st}
                      type="button"
                      className={`tab-btn ${driverFilter === st ? 'active' : ''}`}
                      onClick={() => setDriverFilter(st)}
                    >
                      {st.toUpperCase()}
                    </button>
                  ))}
                </div>
              </div>

              {driverBanner && (
                <div className={`alert-banner ${driverBanner.type} row-between`} role="status" style={{ marginBottom: 12 }}>
                  <span>{driverBanner.text}</span>
                  <button type="button" className="btn secondary" onClick={() => setDriverBanner(null)}>
                    Dismiss
                  </button>
                </div>
              )}

              <div tabIndex={0} role="region" aria-labelledby="drivers-heading" className="table-wrapper">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">Driver</th>
                      <th scope="col">License &amp; Area</th>
                      <th scope="col">Ambulance Unit</th>
                      <th scope="col">Status</th>
                      <th scope="col">Docs</th>
                      <th scope="col">Review Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredDrivers.map((d) => (
                      <tr key={d.id}>
                        <th>
                          <b>{d.full_name}</b><br />
                          <span className="field-hint">{d.phone_number} • {d.email}</span>
                        </th>
                        <td>
                          {d.driving_license_no}<br />
                          <span className="field-hint">{d.service_area}</span>
                        </td>
                        <td>
                          {d.registration_number}<br />
                          <span className="field-hint">{d.ambulance_type}</span>
                        </td>
                        <td>
                          <span className={`badge ${d.verification_status === 'verified' ? 'green' : d.verification_status === 'rejected' ? 'red' : 'amber'}`}>
                            {d.verification_status}
                          </span>
                          {d.rejection_reason && (
                            <div style={{ fontSize: 12, color: '#fca5a5', marginTop: 4 }}>
                              Reason: {d.rejection_reason}
                            </div>
                          )}
                          {d.verified_at && (
                            <div className="field-hint">
                              {new Date(d.verified_at).toLocaleDateString()}
                              {d.verified_by_email ? ` (${d.verified_by_email})` : ''}
                            </div>
                          )}
                        </td>
                        <td>
                          {(d.documents || []).length === 0 ? (
                            <span className="field-hint">0 files</span>
                          ) : (
                            d.documents.map((doc) => (
                              <div key={doc.id} style={{ fontSize: 12 }}>
                                <code>{doc.document_type}</code>: {doc.verification_status}
                              </div>
                            ))
                          )}
                        </td>
                        <td>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            <button
                              type="button"
                              className="btn secondary"
                              onClick={() => {
                                setSelectedDriverId(d.id);
                                setTab('documents');
                              }}
                            >
                              Review Docs
                            </button>
                            <button
                              type="button"
                              className="btn green"
                              disabled={busyAction || d.verification_status === 'verified'}
                              onClick={() => handleQuickApprove(`/rto/drivers/${d.id}/verify`)}
                            >
                              {d.verification_status === 'verified' ? 'Verified' : 'Approve'}
                            </button>
                            <button
                              type="button"
                              className="btn red"
                              onClick={() =>
                                openRejectDialog({
                                  title: `Reject Driver: ${d.full_name}`,
                                  subtitle: 'Driver will be blocked from going online until valid documents are uploaded.',
                                  onConfirm: async (reason) => {
                                    await apiRequest(`/rto/drivers/${d.id}/verify`, {
                                      method: 'POST',
                                      body: { action: 'reject', rejectionReason: reason }
                                    });
                                    loadAllOfficeData();
                                  }
                                })
                              }
                            >
                              Reject
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {tab === 'documents' && (
            <DriverDocumentReviewPanel
              drivers={drivers}
              selectedDriverId={selectedDriverId}
              onSelectDriver={setSelectedDriverId}
              onOpenRejectDialog={openRejectDialog}
              onRefresh={loadAllOfficeData}
            />
          )}

          {tab === 'tracking' && (
            <section className="split-grid" aria-labelledby="tracking-title">
              <div className="panel">
                <h2 id="tracking-title" className="section-title">Active Dispatches ({emergencies.length})</h2>
                <div className="alert-list">
                  {emergencies.length === 0 ? (
                    <p className="field-hint">No active dispatches in this office jurisdiction right now.</p>
                  ) : (
                    emergencies.map((em) => (
                      <button
                        key={em.id}
                        type="button"
                        className={`emergency-card card-btn ${Number(selectedEmergency?.id) === Number(em.id) ? 'selected' : ''}`}
                        onClick={() => setSelectedId(em.id)}
                      >
                        <div className="row-between">
                          <strong>{em.request_code}</strong>
                          <span className={`badge ${emergencyStatusBadge(em.status)}`}>{em.status}</span>
                        </div>
                        <div style={{ fontSize: 12, marginTop: 4, textAlign: 'left', color: '#cbd5e1' }}>
                          <div>{em.hospital_name || 'Awaiting hospital confirmation'}</div>
                          <div style={{ color: '#94a3b8' }}>
                            {em.ambulance_registration ? `${em.ambulance_registration} (${em.driver_name})` : 'Driver searching'}
                          </div>
                        </div>
                      </button>
                    ))
                  )}
                </div>
              </div>

              <div className="panel">
                {!selectedEmergency ? (
                  <p className="field-hint">Select an active emergency on the left or wait for a real-time SOS in this jurisdiction.</p>
                ) : (
                  <div>
                    <div className="row-between" style={{ flexWrap: 'wrap', marginBottom: 8 }}>
                      <div>
                        <h2 className="section-title" style={{ margin: 0 }}>
                          {selectedEmergency.request_code} — {selectedEmergency.hospital_name || selectedEmergency.pickup_address}
                        </h2>
                        <div style={{ fontSize: 13, color: '#94a3b8' }}>
                          Emergency: <b>{selectedEmergency.status}</b> • Clearance: <b>{selectedEmergency.clearance_status || 'pending_hospital'}</b>
                        </div>
                      </div>
                      <span className={`badge ${telemetry.badge}`}>GPS: {telemetry.label}</span>
                    </div>

                    <RouteMap
                      pickup={{
                        latitude: selectedEmergency.pickup_latitude,
                        longitude: selectedEmergency.pickup_longitude,
                        address: selectedEmergency.pickup_address
                      }}
                      hospital={
                        selectedEmergency.hospital_latitude
                          ? {
                              latitude: selectedEmergency.hospital_latitude,
                              longitude: selectedEmergency.hospital_longitude,
                              name: selectedEmergency.hospital_name
                            }
                          : null
                      }
                      ambulance={
                        selectedEmergency.ambulance_latitude != null && selectedEmergency.ambulance_longitude != null
                          ? {
                              latitude: selectedEmergency.ambulance_latitude,
                              longitude: selectedEmergency.ambulance_longitude
                            }
                          : null
                      }
                      routeGeometry={selectedEmergency.route_geometry}
                      breadcrumbs={selectedDetail?.breadcrumbs || []}
                      officeCenter={office}
                    />

                    <div className="stats-grid" style={{ marginTop: 12 }}>
                      <div className="stat-card">
                        <div className="label">Patient &amp; Pickup GPS</div>
                        <div style={{ fontSize: 13, marginTop: 6 }}>
                          <b>{selectedEmergency.patient_name}</b> ({selectedEmergency.blood_group})<br />
                          {selectedEmergency.pickup_address}<br />
                          {Number(selectedEmergency.pickup_latitude).toFixed(5)}, {Number(selectedEmergency.pickup_longitude).toFixed(5)}
                        </div>
                      </div>
                      <div className="stat-card">
                        <div className="label">Ambulance Live Telemetry</div>
                        <div style={{ fontSize: 13, marginTop: 6 }}>
                          <b>{selectedEmergency.driver_name || 'Pending Driver'}</b><br />
                          {selectedEmergency.ambulance_registration || 'N/A'} {selectedEmergency.driver_phone ? `• ${selectedEmergency.driver_phone}` : ''}<br />
                          {selectedEmergency.ambulance_latitude != null
                            ? `${Number(selectedEmergency.ambulance_latitude).toFixed(5)}, ${Number(selectedEmergency.ambulance_longitude).toFixed(5)}`
                            : 'No live GPS frame yet'}
                        </div>
                      </div>
                      <div className="stat-card">
                        <div className="label">Hospital &amp; Route ETA</div>
                        <div style={{ fontSize: 13, marginTop: 6 }}>
                          <b>{selectedEmergency.hospital_name || 'Pending Hospital'}</b><br />
                          Distance: <b>{selectedEmergency.route_distance_km || 'N/A'} km</b><br />
                          ETA: <b>{selectedEmergency.route_eta_seconds ? `${Math.max(1, Math.round(selectedEmergency.route_eta_seconds / 60))} mins` : 'Unavailable'}</b>
                        </div>
                      </div>
                    </div>

                    {selectedEmergency.road_clearance_request_id && (
                      <div style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--border)' }}>
                        <h3 className="section-title" style={{ marginBottom: 6 }}>Road Clearance Coordination</h3>
                        <label htmlFor="clr-notes">Officer Action Notes (Optional)</label>
                        <textarea
                          id="clr-notes"
                          rows={2}
                          placeholder="e.g. Traffic patrol alerted along station corridor..."
                          value={actionNotes}
                          onChange={(e) => setActionNotes(e.target.value)}
                        />
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                          <button type="button" className="btn" disabled={busyAction} onClick={() => handleUpdateClearance('acknowledged')}>
                            Acknowledge
                          </button>
                          <button type="button" className="btn amber" disabled={busyAction} onClick={() => handleUpdateClearance('in_progress')}>
                            Coordination In Progress
                          </button>
                          <button type="button" className="btn green" disabled={busyAction} onClick={() => handleUpdateClearance('action_reported')}>
                            Action Reported
                          </button>
                          <button type="button" className="btn secondary" disabled={busyAction} onClick={() => handleUpdateClearance('closed')}>
                            Close Clearance
                          </button>
                        </div>
                        {selectedEmergency.action_notes && (
                          <p className="field-hint" style={{ marginTop: 8 }}>
                            Latest Officer Note: {selectedEmergency.action_notes}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}

          {tab === 'history' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              <section className="panel" aria-labelledby="history-heading">
                <div className="row-between" style={{ flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
                  <h2 id="history-heading" className="section-title" style={{ margin: 0 }}>
                    Emergency History ({office?.rtoCode})
                  </h2>
                  <search>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                      <label htmlFor="hist-search" className="visually-hidden">Search emergency history</label>
                      <input
                        id="hist-search"
                        type="search"
                        className="input"
                        style={{ width: 260, margin: 0 }}
                        placeholder="Search code, patient, driver, hospital..."
                        value={historySearch}
                        onChange={(e) => setHistorySearch(e.target.value)}
                      />
                      {['all', 'completed', 'cancelled'].map((f) => (
                        <button
                          key={f}
                          type="button"
                          className={`tab-btn ${historyFilter === f ? 'active' : ''}`}
                          onClick={() => setHistoryFilter(f)}
                        >
                          {f.toUpperCase()}
                        </button>
                      ))}
                    </div>
                  </search>
                </div>

                <div tabIndex={0} role="region" aria-labelledby="history-heading" className="table-wrapper">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Code &amp; Outcome</th>
                        <th scope="col">Patient</th>
                        <th scope="col">Pickup Location</th>
                        <th scope="col">Driver &amp; Unit</th>
                        <th scope="col">Hospital &amp; Clearance</th>
                        <th scope="col">Timestamp</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredHistory.length === 0 ? (
                        <tr>
                          <td colSpan={6} style={{ color: '#94a3b8' }}>No completed or cancelled emergencies recorded for this office.</td>
                        </tr>
                      ) : (
                        filteredHistory.map((h) => (
                          <tr key={h.id}>
                            <th>
                              <strong>{h.request_code}</strong><br />
                              <span className={`badge ${emergencyStatusBadge(h.status)}`}>{h.status}</span>
                            </th>
                            <td>{h.patient_name} ({h.blood_group})</td>
                            <td>
                              {h.pickup_address}<br />
                              <span className="field-hint">{h.jurisdiction_matched_locality || ''}</span>
                            </td>
                            <td>{h.driver_name || 'None'} ({h.ambulance_registration || 'N/A'})</td>
                            <td>
                              {h.hospital_name || 'N/A'}<br />
                              <span className="field-hint">Clearance: {h.clearance_status || 'none'}</span>
                            </td>
                            <td style={{ fontSize: 12, color: '#94a3b8' }}>
                              {new Date(h.updated_at || h.created_at).toLocaleString()}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="panel" aria-labelledby="audit-heading">
                <h2 id="audit-heading" className="section-title">Office Security &amp; Coordination Audit Trail</h2>
                {reports && (
                  <div className="stats-grid" style={{ marginBottom: 12 }}>
                    {(reports.byEmergencyStatus || []).map((s) => (
                      <div key={s.status} className="stat-card">
                        <div className="label">Emergency: {s.status}</div>
                        <div className="value">{s.count}</div>
                      </div>
                    ))}
                    {(reports.byClearanceStatus || []).map((c) => (
                      <div key={c.clearance_status} className="stat-card">
                        <div className="label">Clearance: {c.clearance_status}</div>
                        <div className="value">{c.count}</div>
                      </div>
                    ))}
                  </div>
                )}
                <div tabIndex={0} role="region" aria-labelledby="audit-heading" className="table-wrapper">
                  <table>
                    <thead>
                      <tr>
                        <th scope="col">Time</th>
                        <th scope="col">Action</th>
                        <th scope="col">Authorized</th>
                        <th scope="col">Details</th>
                      </tr>
                    </thead>
                    <tbody>
                      {auditLogs.slice(0, 25).map((l) => (
                        <tr key={l.id}>
                          <td style={{ fontSize: 12, color: '#94a3b8' }}>{new Date(l.created_at).toLocaleString()}</td>
                          <th><code>{l.action}</code></th>
                          <td>
                            <span className={`badge ${l.authorized ? 'green' : 'red'}`}>
                              {l.authorized ? 'Allowed' : 'Blocked'}
                            </span>
                          </td>
                          <td>{l.details}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}
        </main>
      </div>

      {/* Native accessible modal dialog for mandatory rejection reasons */}
      <dialog ref={rejectDialogRef} aria-labelledby="reject-dialog-title" onClose={() => setRejectModal(null)}>
        {rejectModal && (
          <form onSubmit={submitRejectDialog}>
            <h1 id="reject-dialog-title" style={{ marginTop: 0, fontSize: 18 }}>{rejectModal.title}</h1>
            <p className="field-hint" style={{ marginBottom: 12 }}>{rejectModal.subtitle}</p>
            {rejectError && <div className="alert-banner red" role="alert">{rejectError}</div>}
            <label htmlFor="reject-reason-input">Mandatory Reason <span aria-hidden="true">*</span></label>
            <textarea
              id="reject-reason-input"
              rows={3}
              autoFocus
              required
              placeholder="Enter clear reason for audit log and applicant visibility..."
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
            />
            <div style={{ display: 'flex', gap: 10, justifyContent: 'flex-end', marginTop: 10 }}>
              <button type="button" className="btn secondary" onClick={closeRejectDialog}>
                Cancel
              </button>
              <button type="submit" className="btn red" disabled={rejectBusy}>
                {rejectBusy ? 'Submitting...' : 'Confirm Rejection'}
              </button>
            </div>
          </form>
        )}
      </dialog>
    </div>
  );
}
