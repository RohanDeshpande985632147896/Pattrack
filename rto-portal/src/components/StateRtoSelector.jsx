import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { apiRequest } from '../services/api';

/**
 * Searchable two-step Indian State/UT -> RTO Office dependent selector.
 * Loads states once from `/api/rto-directory/states` and fetches RTO offices
 * dynamically per state via `/api/rto-directory/offices?stateCode=...`.
 */
export default function StateRtoSelector({
  value,
  onChange,
  required = true,
  stateLabel = 'State / Union Territory',
  rtoLabel = 'RTO Office'
}) {
  const baseId = useId();
  const stateTriggerId = `${baseId}-state`;
  const rtoTriggerId = `${baseId}-rto`;
  const stateListId = `${baseId}-state-list`;
  const rtoListId = `${baseId}-rto-list`;

  const containerRef = useRef(null);
  const stateSearchRef = useRef(null);
  const rtoSearchRef = useRef(null);

  const [states, setStates] = useState([]);
  const [statesLoading, setStatesLoading] = useState(true);
  const [statesError, setStatesError] = useState('');

  const [offices, setOffices] = useState([]);
  const [officesMeta, setOfficesMeta] = useState(null);
  const [officesLoading, setOfficesLoading] = useState(false);
  const [officesError, setOfficesError] = useState('');

  const [openDropdown, setOpenDropdown] = useState(null); // 'state' | 'rto' | null
  const [stateSearch, setStateSearch] = useState('');
  const [rtoSearch, setRtoSearch] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const selectedStateCode = value?.stateCode || '';
  const selectedRtoCode = value?.rtoCode || '';

  const loadStates = useCallback(async () => {
    setStatesLoading(true);
    setStatesError('');
    try {
      const res = await apiRequest('/rto-directory/states');
      setStates(res.states || []);
    } catch (err) {
      setStatesError(err.message || 'Could not load Indian States & UTs.');
    } finally {
      setStatesLoading(false);
    }
  }, []);

  useEffect(() => {
    loadStates();
  }, [loadStates]);

  const loadOfficesForState = useCallback(async (code) => {
    if (!code) {
      setOffices([]);
      setOfficesMeta(null);
      setOfficesError('');
      setOfficesLoading(false);
      return;
    }
    setOfficesLoading(true);
    setOfficesError('');
    try {
      const res = await apiRequest(`/rto-directory/offices?stateCode=${encodeURIComponent(code)}`);
      setOffices(res.offices || []);
      setOfficesMeta({
        source: res.source || null,
        summary: res.summary || null
      });
    } catch (err) {
      setOffices([]);
      setOfficesMeta(null);
      setOfficesError(err.message || `Could not load RTO offices for ${code}.`);
    } finally {
      setOfficesLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOfficesForState(selectedStateCode);
  }, [selectedStateCode, loadOfficesForState]);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpenDropdown(null);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  useEffect(() => {
    if (openDropdown === 'state') {
      setActiveIndex(0);
      setTimeout(() => stateSearchRef.current?.focus(), 0);
    } else if (openDropdown === 'rto') {
      setActiveIndex(0);
      setTimeout(() => rtoSearchRef.current?.focus(), 0);
    }
  }, [openDropdown]);

  const selectedStateObj = useMemo(
    () => states.find((s) => s.stateCode === selectedStateCode) || null,
    [states, selectedStateCode]
  );

  const selectedRtoObj = useMemo(
    () => offices.find((o) => o.rtoCode === selectedRtoCode) || null,
    [offices, selectedRtoCode]
  );

  const filteredStates = useMemo(() => {
    const q = stateSearch.trim().toLowerCase();
    if (!q) return states;
    return states.filter(
      (s) =>
        s.stateName.toLowerCase().includes(q) ||
        s.stateCode.toLowerCase().includes(q) ||
        (s.type === 'union_territory' && 'union territory ut'.includes(q))
    );
  }, [states, stateSearch]);

  const filteredOffices = useMemo(() => {
    const q = rtoSearch.trim().toLowerCase();
    if (!q) return offices;
    const qCompact = q.replace(/[-\s]+/g, '');
    return offices.filter((o) => {
      const code = String(o.rtoCode || '').toLowerCase();
      const codeCompact = code.replace(/[-\s]+/g, '');
      const hay = [code, codeCompact, o.officeName, o.city, o.district, o.jurisdictionArea]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q) || codeCompact.includes(qCompact);
    });
  }, [offices, rtoSearch]);

  const handleSelectState = (stateItem) => {
    setOpenDropdown(null);
    setStateSearch('');
    setRtoSearch('');
    // Selecting or changing a state always clears previously selected RTO office
    onChange({
      stateCode: stateItem.stateCode,
      stateName: stateItem.stateName,
      rtoCode: '',
      rtoName: '',
      rtoOfficeId: null,
      office: null
    });
  };

  const handleSelectRto = (rtoItem) => {
    setOpenDropdown(null);
    setRtoSearch('');
    onChange({
      stateCode: selectedStateObj?.stateCode || rtoItem.stateCode || selectedStateCode,
      stateName: selectedStateObj?.stateName || rtoItem.stateName || '',
      rtoCode: rtoItem.rtoCode,
      rtoName: rtoItem.officeName,
      rtoOfficeId: rtoItem.pattrackOfficeId || null,
      office: rtoItem
    });
  };

  const handleStateKeyDown = (e) => {
    if (e.key === 'Escape') {
      setOpenDropdown(null);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => Math.min(filteredStates.length - 1, prev + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => Math.max(0, prev - 1));
    } else if (e.key === 'Enter' && !e.isComposing && filteredStates[activeIndex]) {
      e.preventDefault();
      handleSelectState(filteredStates[activeIndex]);
    }
  };

  const handleRtoKeyDown = (e) => {
    if (e.key === 'Escape') {
      setOpenDropdown(null);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => Math.min(filteredOffices.length - 1, prev + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => Math.max(0, prev - 1));
    } else if (e.key === 'Enter' && !e.isComposing && filteredOffices[activeIndex]) {
      e.preventDefault();
      handleSelectRto(filteredOffices[activeIndex]);
    }
  };

  return (
    <div ref={containerRef} className="form-grid-2">
      <div className="form-group combobox-wrap">
        <label htmlFor={stateTriggerId}>
          {stateLabel} {required && <span aria-hidden="true">*</span>}
        </label>
        <button
          id={stateTriggerId}
          type="button"
          className="combobox-trigger"
          aria-haspopup="listbox"
          aria-expanded={openDropdown === 'state'}
          aria-controls={stateListId}
          disabled={statesLoading}
          onClick={() => setOpenDropdown((cur) => (cur === 'state' ? null : 'state'))}
        >
          <span>
            {statesLoading
              ? 'Loading States & UTs...'
              : selectedStateObj
              ? `${selectedStateObj.stateName} (${selectedStateObj.stateCode})`
              : 'Search and select state...'}
          </span>
          <span aria-hidden="true">▼</span>
        </button>

        {statesError && (
          <div className="field-hint" style={{ color: '#fca5a5' }}>
            {statesError}{' '}
            <button type="button" className="btn-link" onClick={loadStates}>
              Retry
            </button>
          </div>
        )}

        {openDropdown === 'state' && (
          <div className="combobox-menu">
            <div className="combobox-search-bar">
              <input
                ref={stateSearchRef}
                type="search"
                className="combobox-search-input"
                placeholder="Search all 36 States & UTs (e.g. Maharashtra, KA, Delhi)..."
                aria-label="Filter States and Union Territories"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={stateSearch}
                onChange={(e) => {
                  setStateSearch(e.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={handleStateKeyDown}
              />
            </div>
            <ul id={stateListId} role="listbox" className="combobox-list" aria-label="States and Union Territories">
              {filteredStates.length === 0 ? (
                <li className="field-hint" style={{ padding: '10px' }}>
                  No Indian State or Union Territory matches "{stateSearch}".
                </li>
              ) : (
                filteredStates.map((s, idx) => (
                  <li key={s.stateCode} role="option" aria-selected={selectedStateCode === s.stateCode}>
                    <button
                      type="button"
                      className={`combobox-option ${idx === activeIndex ? 'active' : ''}`}
                      onClick={() => handleSelectState(s)}
                    >
                      <span className="combobox-option-top">
                        <span>{s.stateName}</span>
                        <span className={`badge ${s.type === 'union_territory' ? 'amber' : 'blue'}`}>
                          {s.stateCode} • {s.type === 'union_territory' ? 'UT' : 'State'}
                        </span>
                      </span>
                    </button>
                  </li>
                ))
              )}
            </ul>
          </div>
        )}
      </div>

      <div className="form-group combobox-wrap">
        <label htmlFor={rtoTriggerId}>
          {rtoLabel} {required && <span aria-hidden="true">*</span>}
        </label>
        <button
          id={rtoTriggerId}
          type="button"
          className="combobox-trigger"
          aria-haspopup="listbox"
          aria-expanded={openDropdown === 'rto'}
          aria-controls={rtoListId}
          disabled={!selectedStateCode || officesLoading}
          onClick={() => {
            if (!selectedStateCode) return;
            setOpenDropdown((cur) => (cur === 'rto' ? null : 'rto'));
          }}
        >
          <span>
            {!selectedStateCode
              ? 'Select a State / UT first...'
              : officesLoading
              ? `Fetching RTOs for ${selectedStateObj?.stateName || selectedStateCode}...`
              : selectedRtoObj
              ? `${selectedRtoObj.rtoCode} — ${selectedRtoObj.officeName}`
              : value?.rtoCode
              ? `${value.rtoCode} — ${value.rtoName || ''}`
              : 'Search and select RTO...'}
          </span>
          <span aria-hidden="true">▼</span>
        </button>

        {officesError && (
          <div className="field-hint" style={{ color: '#fca5a5' }}>
            {officesError}{' '}
            <button type="button" className="btn-link" onClick={() => loadOfficesForState(selectedStateCode)}>
              Retry
            </button>
          </div>
        )}

        {officesMeta?.source?.isCachedFallback && (
          <div className="field-hint" style={{ color: '#fde68a' }}>
            {officesMeta.source.warning || 'Showing cached RTO directory records.'}
          </div>
        )}

        {officesMeta?.source && !officesLoading && !officesError && (
          <div className="field-hint">
            {officesMeta.summary?.totalCount || offices.length} RTOs loaded from {officesMeta.source.sourceName}
            {officesMeta.source.isOfficialSource ? ' (Official API)' : ' (Public Reference)'}
            {officesMeta.source.lastCheckedAt
              ? ` • Checked ${new Date(officesMeta.source.lastCheckedAt).toLocaleDateString()}`
              : ''}
          </div>
        )}

        {openDropdown === 'rto' && selectedStateCode && (
          <div className="combobox-menu">
            <div className="combobox-search-bar">
              <input
                ref={rtoSearchRef}
                type="search"
                className="combobox-search-input"
                placeholder={`Search ${selectedStateObj?.stateCode || selectedStateCode} RTO by code or office name...`}
                aria-label="Filter RTO Offices"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={rtoSearch}
                onChange={(e) => {
                  setRtoSearch(e.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={handleRtoKeyDown}
              />
            </div>
            <ul id={rtoListId} role="listbox" className="combobox-list" aria-label="RTO Offices">
              {officesLoading ? (
                <li className="field-hint" style={{ padding: '10px' }}>
                  Loading RTO offices...
                </li>
              ) : filteredOffices.length === 0 ? (
                <li className="field-hint" style={{ padding: '10px' }}>
                  {rtoSearch.trim()
                    ? `No RTO offices match "${rtoSearch}" in ${selectedStateObj?.stateName || selectedStateCode}.`
                    : `No RTO offices available for ${selectedStateObj?.stateName || selectedStateCode}.`}
                </li>
              ) : (
                filteredOffices.map((o, idx) => (
                  <li key={o.rtoCode} role="option" aria-selected={selectedRtoCode === o.rtoCode}>
                    <button
                      type="button"
                      className={`combobox-option ${idx === activeIndex ? 'active' : ''}`}
                      onClick={() => handleSelectRto(o)}
                    >
                      <span className="combobox-option-top">
                        <span>
                          <b>{o.rtoCode}</b> — {o.officeName}
                        </span>
                        <span className={`badge ${o.isVerified ? 'green' : 'amber'}`}>
                          {o.isVerified ? 'Verified' : 'Directory Ref'}
                        </span>
                      </span>
                      {(o.city || o.district) && (
                        <span className="combobox-option-sub">
                          {[o.city, o.district].filter(Boolean).join(' • ')}
                        </span>
                      )}
                    </button>
                  </li>
                ))
              )}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
}
