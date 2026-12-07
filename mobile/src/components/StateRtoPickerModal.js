import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Modal,
  SafeAreaView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View
} from 'react-native';
import api from '../services/api';

/**
 * Searchable two-step dependent State/UT -> RTO Office selector for React Native.
 * Uses backend `/api/rto-directory/states` and `/api/rto-directory/offices?stateCode=...`.
 */
export default function StateRtoPickerModal({
  value,
  onChange,
  stateLabel = 'State / Union Territory *',
  rtoLabel = 'Assigned RTO Office (Mandatory) *'
}) {
  const [states, setStates] = useState([]);
  const [statesLoading, setStatesLoading] = useState(true);
  const [statesError, setStatesError] = useState('');

  const [offices, setOffices] = useState([]);
  const [officesSource, setOfficesSource] = useState(null);
  const [officesLoading, setOfficesLoading] = useState(false);
  const [officesError, setOfficesError] = useState('');

  const [modalKind, setModalKind] = useState(null); // 'state' | 'rto' | null
  const [searchText, setSearchText] = useState('');

  const selectedStateCode = value?.stateCode || '';
  const selectedStateName = value?.stateName || '';
  const selectedRtoCode = value?.rtoCode || '';
  const selectedRtoName = value?.rtoName || '';

  const loadStates = useCallback(async () => {
    setStatesLoading(true);
    setStatesError('');
    try {
      const res = await api.get('/rto-directory/states');
      if (res.success && Array.isArray(res.states)) {
        setStates(res.states);
      } else {
        setStatesError('Unable to load States & Union Territories.');
      }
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
      setOfficesSource(null);
      setOfficesError('');
      setOfficesLoading(false);
      return;
    }
    setOfficesLoading(true);
    setOfficesError('');
    try {
      const res = await api.get(`/rto-directory/offices?stateCode=${encodeURIComponent(code)}`);
      if (res.success && Array.isArray(res.offices)) {
        setOffices(res.offices);
        setOfficesSource(res.source || null);
      } else {
        setOffices([]);
        setOfficesError(res.message || 'Unable to load RTO offices for selected state.');
      }
    } catch (err) {
      setOffices([]);
      setOfficesSource(null);
      setOfficesError(err.message || `Could not fetch RTO offices for ${code}.`);
    } finally {
      setOfficesLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOfficesForState(selectedStateCode);
  }, [selectedStateCode, loadOfficesForState]);

  const activeStateObj = useMemo(
    () => states.find((s) => s.stateCode === selectedStateCode) || null,
    [states, selectedStateCode]
  );

  const filteredItems = useMemo(() => {
    const q = searchText.trim().toLowerCase();
    if (modalKind === 'state') {
      if (!q) return states;
      return states.filter(
        (s) =>
          s.stateName.toLowerCase().includes(q) ||
          s.stateCode.toLowerCase().includes(q) ||
          (s.type === 'union_territory' && 'union territory ut'.includes(q))
      );
    }
    if (modalKind === 'rto') {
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
    }
    return [];
  }, [modalKind, searchText, states, offices]);

  const handleSelectState = (item) => {
    setModalKind(null);
    setSearchText('');
    onChange({
      stateCode: item.stateCode,
      stateName: item.stateName,
      rtoCode: '',
      rtoName: '',
      rtoOfficeId: null
    });
  };

  const handleSelectRto = (item) => {
    setModalKind(null);
    setSearchText('');
    onChange({
      stateCode: activeStateObj?.stateCode || item.stateCode || selectedStateCode,
      stateName: activeStateObj?.stateName || item.stateName || selectedStateName,
      rtoCode: item.rtoCode,
      rtoName: item.officeName,
      rtoOfficeId: item.pattrackOfficeId || null
    });
  };

  return (
    <View>
      <View style={styles.headerRow}>
        <Text style={styles.label}>{stateLabel}</Text>
        {statesError ? (
          <TouchableOpacity onPress={loadStates}>
            <Text style={styles.retryLink}>↻ Retry States</Text>
          </TouchableOpacity>
        ) : null}
      </View>

      <TouchableOpacity
        style={styles.selectorBtn}
        onPress={() => {
          setSearchText('');
          setModalKind('state');
        }}
        disabled={statesLoading}
      >
        <Text style={[styles.selectorText, !selectedStateCode && styles.placeholderText]} numberOfLines={1}>
          {statesLoading
            ? 'Loading Indian States & UTs...'
            : activeStateObj
            ? `${activeStateObj.stateName} (${activeStateObj.stateCode})`
            : selectedStateName
            ? `${selectedStateName} (${selectedStateCode})`
            : 'Search and select state / UT'}
        </Text>
        <Text style={styles.chevron}>▼</Text>
      </TouchableOpacity>
      {statesError ? <Text style={styles.errorText}>{statesError}</Text> : null}

      <View style={styles.headerRow}>
        <Text style={styles.label}>{rtoLabel}</Text>
        {selectedStateCode ? (
          <TouchableOpacity onPress={() => loadOfficesForState(selectedStateCode)}>
            <Text style={styles.retryLink}>↻ Refresh RTOs</Text>
          </TouchableOpacity>
        ) : null}
      </View>

      <TouchableOpacity
        style={[styles.selectorBtn, (!selectedStateCode || officesLoading) && styles.selectorDisabled]}
        disabled={!selectedStateCode || officesLoading}
        onPress={() => {
          setSearchText('');
          setModalKind('rto');
        }}
      >
        <Text style={[styles.selectorText, !selectedRtoCode && styles.placeholderText]} numberOfLines={1}>
          {!selectedStateCode
            ? 'Select State / UT first...'
            : officesLoading
            ? `Fetching ${activeStateObj?.stateName || selectedStateCode} RTOs...`
            : selectedRtoCode
            ? `${selectedRtoCode} — ${selectedRtoName}`
            : 'Search and select RTO office'}
        </Text>
        {officesLoading ? <ActivityIndicator size="small" color="#38BDF8" /> : <Text style={styles.chevron}>▼</Text>}
      </TouchableOpacity>

      {officesError ? <Text style={styles.errorText}>{officesError}</Text> : null}

      {officesSource?.isCachedFallback ? (
        <Text style={styles.cacheWarnText}>
          {officesSource.warning || 'Using cached RTO directory results because upstream provider is unreachable.'}
        </Text>
      ) : null}

      {officesSource && !officesLoading && !officesError && selectedStateCode ? (
        <Text style={styles.metaText}>
          {offices.length} RTO offices for {activeStateObj?.stateName || selectedStateCode} • Source:{' '}
          {officesSource.isOfficialSource ? 'Official API' : officesSource.sourceName}
        </Text>
      ) : null}

      <Modal
        visible={modalKind !== null}
        animationType="slide"
        transparent
        onRequestClose={() => setModalKind(null)}
      >
        <SafeAreaView style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeader}>
              <Text style={styles.modalTitle}>
                {modalKind === 'state'
                  ? 'Select State / Union Territory (36)'
                  : `Select RTO — ${activeStateObj?.stateName || selectedStateCode}`}
              </Text>
              <TouchableOpacity
                onPress={() => {
                  setModalKind(null);
                  setSearchText('');
                }}
              >
                <Text style={styles.closeBtn}>✕ Close</Text>
              </TouchableOpacity>
            </View>

            <TextInput
              style={styles.searchInput}
              placeholder={
                modalKind === 'state'
                  ? 'Search state name or code (e.g. Maharashtra, Karnataka, DL)...'
                  : 'Search RTO by code or office name (e.g. MH-05, Kalyan, Koramangala)...'
              }
              placeholderTextColor="#94A3B8"
              value={searchText}
              onChangeText={setSearchText}
              autoCapitalize="none"
              autoCorrect={false}
            />

            <FlatList
              data={filteredItems}
              keyExtractor={(item) => (modalKind === 'state' ? item.stateCode : item.rtoCode)}
              keyboardShouldPersistTaps="handled"
              ListEmptyComponent={
                <Text style={styles.emptyText}>
                  {modalKind === 'state'
                    ? `No Indian State or UT matches "${searchText}".`
                    : `No RTO office matches "${searchText}" in ${activeStateObj?.stateName || selectedStateCode}.`}
                </Text>
              }
              renderItem={({ item }) => {
                if (modalKind === 'state') {
                  const isActive = item.stateCode === selectedStateCode;
                  return (
                    <TouchableOpacity
                      style={[styles.optionRow, isActive && styles.optionRowActive]}
                      onPress={() => handleSelectState(item)}
                    >
                      <View style={{ flex: 1 }}>
                        <Text style={[styles.optionTitle, isActive && styles.optionTitleActive]}>
                          {item.stateName}
                        </Text>
                        <Text style={styles.optionSub}>
                          {item.type === 'union_territory' ? 'Union Territory' : 'State'} • Code: {item.stateCode}
                        </Text>
                      </View>
                      <Text style={styles.codePill}>{item.stateCode}</Text>
                    </TouchableOpacity>
                  );
                }

                const isActive = item.rtoCode === selectedRtoCode;
                return (
                  <TouchableOpacity
                    style={[styles.optionRow, isActive && styles.optionRowActive]}
                    onPress={() => handleSelectRto(item)}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={[styles.optionTitle, isActive && styles.optionTitleActive]}>
                        {item.rtoCode} — {item.officeName}
                      </Text>
                      <Text style={styles.optionSub}>
                        {[item.city, item.district].filter(Boolean).join(' • ') || item.stateName}
                      </Text>
                    </View>
                    <Text style={[styles.badgePill, item.isVerified ? styles.badgeVerified : styles.badgeUnverified]}>
                      {item.isVerified ? 'Verified' : 'Directory'}
                    </Text>
                  </TouchableOpacity>
                );
              }}
            />
          </View>
        </SafeAreaView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  headerRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 10,
    marginBottom: 4
  },
  label: {
    color: '#CBD5E1',
    fontSize: 12,
    fontWeight: '600'
  },
  retryLink: {
    color: '#38BDF8',
    fontSize: 12,
    fontWeight: '700'
  },
  selectorBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#0F172A',
    borderColor: '#334155',
    borderWidth: 1,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 12
  },
  selectorDisabled: {
    opacity: 0.55
  },
  selectorText: {
    color: '#F8FAFC',
    fontSize: 14,
    flex: 1,
    marginRight: 8
  },
  placeholderText: {
    color: '#8E8E93'
  },
  chevron: {
    color: '#94A3B8',
    fontSize: 12
  },
  errorText: {
    color: '#FCA5A5',
    fontSize: 11,
    marginTop: 4
  },
  cacheWarnText: {
    color: '#FDE68A',
    fontSize: 11,
    marginTop: 4
  },
  metaText: {
    color: '#94A3B8',
    fontSize: 11,
    marginTop: 4
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(2, 6, 23, 0.88)',
    justifyContent: 'flex-end'
  },
  modalCard: {
    backgroundColor: '#1E293B',
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    borderWidth: 1,
    borderColor: '#334155',
    maxHeight: '85%',
    padding: 16
  },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 12
  },
  modalTitle: {
    color: '#F8FAFC',
    fontSize: 15,
    fontWeight: '700',
    flex: 1,
    marginRight: 8
  },
  closeBtn: {
    color: '#38BDF8',
    fontSize: 14,
    fontWeight: '700'
  },
  searchInput: {
    backgroundColor: '#0F172A',
    borderColor: '#38BDF8',
    borderWidth: 1,
    borderRadius: 8,
    color: '#F8FAFC',
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    marginBottom: 10
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 12,
    paddingHorizontal: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#334155',
    gap: 8
  },
  optionRowActive: {
    backgroundColor: 'rgba(14, 165, 233, 0.16)',
    borderRadius: 8
  },
  optionTitle: {
    color: '#F8FAFC',
    fontSize: 14,
    fontWeight: '600'
  },
  optionTitleActive: {
    color: '#7DD3FC'
  },
  optionSub: {
    color: '#94A3B8',
    fontSize: 11,
    marginTop: 2
  },
  codePill: {
    color: '#38BDF8',
    fontSize: 12,
    fontWeight: '800',
    backgroundColor: 'rgba(56, 189, 248, 0.14)',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6
  },
  badgePill: {
    fontSize: 10,
    fontWeight: '800',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    overflow: 'hidden'
  },
  badgeVerified: {
    backgroundColor: 'rgba(34, 197, 94, 0.18)',
    color: '#86EFAC'
  },
  badgeUnverified: {
    backgroundColor: 'rgba(245, 158, 11, 0.18)',
    color: '#FDE68A'
  },
  emptyText: {
    color: '#94A3B8',
    fontSize: 13,
    textAlign: 'center',
    paddingVertical: 24
  }
});
