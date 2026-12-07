import React, { useEffect, useState } from 'react';
import { apiRequest, fetchProtectedBlob, openProtectedDocument } from '../services/api';

function docStatusBadge(status) {
  if (status === 'approved') return 'green';
  if (status === 'rejected') return 'red';
  return 'amber';
}

function formatDocTypeLabel(type) {
  const key = String(type || '').toLowerCase();
  if (key === 'driving_license') return 'DRIVING LICENSE (DL)';
  if (key === 'vehicle_rc') return 'VEHICLE RC CERTIFICATE';
  return String(type || 'DOCUMENT').replace(/_/g, ' ').toUpperCase();
}

export default function DriverDocumentReviewPanel({
  drivers,
  selectedDriverId,
  onSelectDriver,
  onOpenRejectDialog,
  onRefresh
}) {
  const [listFilter, setListFilter] = useState('all'); // all | pending | verified | rejected
  const filteredDrivers = drivers.filter((d) =>
    listFilter === 'all' ? true : d.verification_status === listFilter
  );

  const activeDriver =
    filteredDrivers.find((d) => Number(d.id) === Number(selectedDriverId)) ||
    drivers.find((d) => Number(d.id) === Number(selectedDriverId)) ||
    filteredDrivers.find((d) => d.verification_status === 'pending') ||
    filteredDrivers[0] ||
    null;

  const [previewDocId, setPreviewDocId] = useState(null);
  const [previewState, setPreviewState] = useState({ loading: false, url: null, mimeType: '', error: '' });
  const [busyDocId, setBusyDocId] = useState(null);
  const [actionFeedback, setActionFeedback] = useState(null);

  useEffect(() => {
    setPreviewDocId(null);
    setActionFeedback(null);
    setPreviewState((prev) => {
      if (prev.url) URL.revokeObjectURL(prev.url);
      return { loading: false, url: null, mimeType: '', error: '' };
    });
  }, [activeDriver?.id]);

  useEffect(() => {
    return () => {
      if (previewState.url) URL.revokeObjectURL(previewState.url);
    };
  }, [previewState.url]);

  const handleLoadPreview = async (doc) => {
    setPreviewDocId(doc.id);
    setPreviewState((prev) => {
      if (prev.url) URL.revokeObjectURL(prev.url);
      return { loading: true, url: null, mimeType: doc.mime_type || '', error: '' };
    });
    try {
      const { objectUrl, mimeType } = await fetchProtectedBlob(
        `/rto/documents/${doc.id}/file`,
        'Unable to load document preview'
      );
      setPreviewState({ loading: false, url: objectUrl, mimeType, error: '' });
    } catch (err) {
      setPreviewState({ loading: false, url: null, mimeType: '', error: err.message });
    }
  };

  const handleApproveDoc = async (driverId, docId) => {
    setBusyDocId(docId);
    setActionFeedback(null);
    try {
      const res = await apiRequest(`/rto/drivers/${driverId}/documents/${docId}/verify`, {
        method: 'POST',
        body: { action: 'approve' }
      });
      setActionFeedback({ type: 'green', text: res.message || 'Driver document approved.' });
      await onRefresh();
    } catch (err) {
      setActionFeedback({ type: 'red', text: err.message || 'Unable to verify driver document.' });
    } finally {
      setBusyDocId(null);
    }
  };

  const handleApproveDriver = async (driverId) => {
    setBusyDocId(`drv-${driverId}`);
    setActionFeedback(null);
    try {
      const res = await apiRequest(`/rto/drivers/${driverId}/verify`, {
        method: 'POST',
        body: { action: 'approve' }
      });
      setActionFeedback({ type: 'green', text: res.message || 'Driver verification updated to verified.' });
      await onRefresh();
    } catch (err) {
      setActionFeedback({ type: 'red', text: err.message || 'Unable to verify driver.' });
    } finally {
      setBusyDocId(null);
    }
  };

  return (
    <section className="split-grid" aria-labelledby="doc-review-title">
      <div className="panel">
        <h2 id="doc-review-title" className="section-title">Office Driver Queue ({filteredDrivers.length})</h2>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 10 }}>
          {['all', 'pending', 'verified', 'rejected'].map((st) => (
            <button
              key={st}
              type="button"
              className={`tab-btn ${listFilter === st ? 'active' : ''}`}
              onClick={() => setListFilter(st)}
            >
              {st.toUpperCase()}
            </button>
          ))}
        </div>
        <div className="alert-list">
          {filteredDrivers.length === 0 ? (
            <p className="field-hint">No drivers match this status in your RTO office.</p>
          ) : (
            filteredDrivers.map((d) => (
              <button
                key={d.id}
                type="button"
                className={`emergency-card card-btn ${Number(activeDriver?.id) === Number(d.id) ? 'selected' : ''}`}
                onClick={() => onSelectDriver(d.id)}
              >
                <div className="row-between">
                  <strong>{d.full_name}</strong>
                  <span className={`badge ${d.verification_status === 'verified' ? 'green' : d.verification_status === 'rejected' ? 'red' : 'amber'}`}>
                    {d.verification_status}
                  </span>
                </div>
                <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 4, textAlign: 'left' }}>
                  DL: {d.driving_license_no} • RC Reg: {d.registration_number || 'N/A'}<br />
                  Uploaded docs: {(d.documents || []).length}
                </div>
              </button>
            ))
          )}
        </div>
      </div>

      <div className="panel">
        {!activeDriver ? (
          <p className="field-hint">Select a driver on the left to inspect uploaded driving licence (DL) &amp; vehicle RC documents.</p>
        ) : (
          <div>
            <div className="row-between" style={{ flexWrap: 'wrap', marginBottom: 14 }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <h2 className="section-title" style={{ marginBottom: 0 }}>{activeDriver.full_name}</h2>
                  <span className={`badge ${activeDriver.verification_status === 'verified' ? 'green' : activeDriver.verification_status === 'rejected' ? 'red' : 'amber'}`}>
                    {activeDriver.verification_status}
                  </span>
                </div>
                <div style={{ fontSize: 13, color: '#cbd5e1', marginTop: 6 }}>
                  Phone: {activeDriver.phone_number} • Email: {activeDriver.email}<br />
                  DL Number: <b>{activeDriver.driving_license_no}</b> • Vehicle RC: <b>{activeDriver.registration_number}</b> ({activeDriver.ambulance_type})<br />
                  Service Area: {activeDriver.service_area || 'N/A'} • Assigned Office: <b>{activeDriver.rto_code} — {activeDriver.rto_office_name}</b>
                </div>
                {activeDriver.rejection_reason && (
                  <div style={{ fontSize: 13, color: '#fca5a5', marginTop: 6 }}>
                    <b>Rejection Reason:</b> {activeDriver.rejection_reason}
                  </div>
                )}
                {activeDriver.verified_at && (
                  <div className="field-hint" style={{ marginTop: 4 }}>
                    Last processed: {new Date(activeDriver.verified_at).toLocaleString()}
                    {activeDriver.verified_by_email ? ` by ${activeDriver.verified_by_email}` : ''}
                  </div>
                )}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn green"
                  disabled={busyDocId === `drv-${activeDriver.id}` || activeDriver.verification_status === 'verified'}
                  onClick={() => handleApproveDriver(activeDriver.id)}
                >
                  {activeDriver.verification_status === 'verified' ? 'Already Verified' : 'Approve Driver Account'}
                </button>
                <button
                  type="button"
                  className="btn red"
                  onClick={() =>
                    onOpenRejectDialog({
                      title: `Reject Driver: ${activeDriver.full_name}`,
                      subtitle: 'Rejecting marks the driver offline and unable to accept SOS dispatches.',
                      onConfirm: async (reason) => {
                        await apiRequest(`/rto/drivers/${activeDriver.id}/verify`, {
                          method: 'POST',
                          body: { action: 'reject', rejectionReason: reason }
                        });
                        await onRefresh();
                      }
                    })
                  }
                >
                  Reject Driver Account
                </button>
              </div>
            </div>

            {actionFeedback && (
              <div className={`alert-banner ${actionFeedback.type}`} role="status" style={{ marginBottom: 12 }}>
                {actionFeedback.text}
              </div>
            )}

            {(activeDriver.documents || []).length === 0 ? (
              <div className="alert-banner amber">
                No DL or Vehicle RC documents have been uploaded by this driver yet.
              </div>
            ) : (
              <div className="doc-grid">
                {activeDriver.documents.map((doc) => (
                  <article key={doc.id} className="doc-card">
                    <div className="row-between">
                      <strong>{formatDocTypeLabel(doc.document_type)}</strong>
                      <span className={`badge ${docStatusBadge(doc.verification_status)}`}>{doc.verification_status}</span>
                    </div>
                    <div style={{ fontSize: 12, color: '#94a3b8', marginTop: 6 }}>
                      File: {doc.file_name} • {doc.mime_type}
                      {doc.file_size_bytes ? ` (${Math.max(1, Math.round(doc.file_size_bytes / 1024))} KB)` : ''}
                    </div>
                    {doc.rejection_reason && (
                      <div style={{ fontSize: 12, color: '#fca5a5', marginTop: 6 }}>
                        Rejection Reason: {doc.rejection_reason}
                      </div>
                    )}
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 10 }}>
                      <button type="button" className="btn secondary" onClick={() => handleLoadPreview(doc)}>
                        Preview Inline
                      </button>
                      <button
                        type="button"
                        className="btn secondary"
                        onClick={() => openProtectedDocument(doc.id).catch((e) => alert(e.message))}
                      >
                        Open in New Tab
                      </button>
                      <button
                        type="button"
                        className="btn green"
                        disabled={busyDocId === doc.id}
                        onClick={() => handleApproveDoc(activeDriver.id, doc.id)}
                      >
                        Approve Doc
                      </button>
                      <button
                        type="button"
                        className="btn red"
                        onClick={() =>
                          onOpenRejectDialog({
                            title: `Reject Document (${formatDocTypeLabel(doc.document_type)})`,
                            subtitle: `Rejecting "${doc.file_name}" will require the driver to re-upload a valid copy.`,
                            onConfirm: async (reason) => {
                              await apiRequest(`/rto/drivers/${activeDriver.id}/documents/${doc.id}/verify`, {
                                method: 'POST',
                                body: { action: 'reject', rejectionReason: reason }
                              });
                              await onRefresh();
                            }
                          })
                        }
                      >
                        Reject Doc
                      </button>
                    </div>

                    {previewDocId === doc.id && (
                      <div className="doc-preview-box">
                        {previewState.loading && <p className="field-hint">Loading protected file...</p>}
                        {previewState.error && <p style={{ color: '#fca5a5', fontSize: 12 }}>{previewState.error}</p>}
                        {previewState.url && previewState.mimeType.startsWith('image/') && (
                          <img src={previewState.url} alt={`${doc.document_type} preview`} className="doc-preview-img" />
                        )}
                        {previewState.url && previewState.mimeType === 'application/pdf' && (
                          <iframe title={doc.file_name} src={previewState.url} className="doc-preview-frame" />
                        )}
                      </div>
                    )}
                  </article>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
