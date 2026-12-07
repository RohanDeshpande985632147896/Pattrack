import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Alert,
  ActivityIndicator
} from 'react-native';
import api from '../../services/api';
import navigationService from '../../services/navigationService';
import callService from '../../services/callService';
import driverTelemetryService from '../../services/driverTelemetryService';
import EmergencyMapView from '../../components/EmergencyMapView';
import { useEmergency } from '../../context/EmergencyContext';

export default function HospitalSelectionScreen({
  activeTrip,
  onTripCompleted,
  onBackToNavigation
}) {
  const { rtoClearance } = useEmergency();

  const [hospitals, setHospitals] = useState([]);
  const [loading, setLoading] = useState(true);
  const [expandingMore, setExpandingMore] = useState(false);
  const [discoveryError, setDiscoveryError] = useState(null);
  const [discoveryMeta, setDiscoveryMeta] = useState({
    searchedRadiusKm: 2,
    nextTierIndex: 1,
    nextRadiusKm: 3,
    hasMoreRadii: true,
    expandedPathKm: [],
    externalProvider: null
  });

  // Never auto-select a hospital — driver chooses deliberately
  const [selectedHospital, setSelectedHospital] = useState(null);
  const [previewRoute, setPreviewRoute] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);

  const [confirmedHospitalId, setConfirmedHospitalId] = useState(
    activeTrip?.selected_hospital_id ? Number(activeTrip.selected_hospital_id) : null
  );
  const [confirmingRto, setConfirmingRto] = useState(false);
  const [confirmedRtoInfo, setConfirmedRtoInfo] = useState(
    activeTrip?.assigned_rto_code
      ? {
          rtoCode: activeTrip.assigned_rto_code,
          officeName: activeTrip.assigned_rto_name,
          clearanceStatus: activeTrip.clearance_status || 'received'
        }
      : null
  );
  const [tripStatus, setTripStatus] = useState(activeTrip?.status || 'accepted');
  const [updatingTripStatus, setUpdatingTripStatus] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [ambulanceCoords, setAmbulanceCoords] = useState(driverTelemetryService.lastCoords);

  const rawPickupLat = activeTrip?.pickup_latitude ?? activeTrip?.pickupLatitude;
  const rawPickupLng = activeTrip?.pickup_longitude ?? activeTrip?.pickupLongitude;
  const pickupLat =
    rawPickupLat != null && rawPickupLat !== '' && !Number.isNaN(Number(rawPickupLat))
      ? Number(rawPickupLat)
      : null;
  const pickupLng =
    rawPickupLng != null && rawPickupLng !== '' && !Number.isNaN(Number(rawPickupLng))
      ? Number(rawPickupLng)
      : null;

  useEffect(() => {
    const unsub = driverTelemetryService.subscribe((state) => {
      if (state.lastCoords) setAmbulanceCoords(state.lastCoords);
    });
    if (activeTrip?.id) {
      driverTelemetryService.setActiveTrip(activeTrip.id, activeTrip.patient_id || activeTrip.patientId);
    }
    return unsub;
  }, [activeTrip]);

  const discoverTier = useCallback(
    async (startTierIdx = 0, append = false, stopOnFirst = true) => {
      const hasValidPickupCoords =
        pickupLat != null &&
        pickupLng != null &&
        !(Math.abs(pickupLat) < 0.0001 && Math.abs(pickupLng) < 0.0001);

      if (!hasValidPickupCoords) {
        setLoading(false);
        setExpandingMore(false);
        if (!append) setHospitals([]);
        setDiscoveryError(
          'Patient pickup GPS coordinates are missing or invalid (0, 0). Confirm patient pickup location or tap Retry.'
        );
        return;
      }

      setDiscoveryError(null);
      if (append) {
        setExpandingMore(true);
      } else {
        setLoading(true);
      }
      try {
        const qs =
          `emergencyRequestId=${encodeURIComponent(activeTrip?.id || '')}` +
          `&latitude=${pickupLat}&longitude=${pickupLng}` +
          `&startTierIndex=${startTierIdx}` +
          `&expandUntilFirstResult=${stopOnFirst ? 'true' : 'false'}`;

        const res = await api.get(`/hospitals/discover?${qs}`, { timeoutMs: 25000 });
        if (res.success && Array.isArray(res.hospitals)) {
          setHospitals((prev) => {
            if (!append) return res.hospitals;
            const seen = new Set(prev.map((p) => p.id));
            const merged = [...prev];
            res.hospitals.forEach((h) => {
              if (!seen.has(h.id)) {
                seen.add(h.id);
                merged.push(h);
              }
            });
            return merged.sort((a, b) => (a.distance_km ?? 9999) - (b.distance_km ?? 9999));
          });
          if (!append && activeTrip?.selected_hospital_id) {
            const existingSelected = res.hospitals.find(
              (h) => Number(h.id) === Number(activeTrip.selected_hospital_id)
            );
            if (existingSelected) {
              setSelectedHospital((curr) => curr || existingSelected);
            }
          }
          setDiscoveryMeta({
            searchedRadiusKm: res.searchedRadiusKm,
            nextTierIndex: res.nextTierIndex,
            nextRadiusKm: res.nextRadiusKm,
            hasMoreRadii: !!res.hasMoreRadii,
            expandedPathKm: res.expandedPathKm || [],
            externalProvider: res.externalProvider
          });
        } else {
          setDiscoveryError(res.message || 'Hospital service returned an empty response.');
        }
      } catch (err) {
        console.warn('Discover hospitals error:', err.message);
        setDiscoveryError(err.message || 'Could not retrieve hospitals near patient pickup.');
      } finally {
        setLoading(false);
        setExpandingMore(false);
      }
    },
    [activeTrip?.id, pickupLat, pickupLng]
  );

  useEffect(() => {
    discoverTier(0, false, true);
  }, [discoverTier]);

  const handleSelectHospitalCard = async (hospital) => {
    setSelectedHospital(hospital);
    setLoadingPreview(true);
    try {
      const res = await api.get(
        `/hospitals/route-preview?hospitalId=${hospital.id}&emergencyRequestId=${activeTrip?.id || ''}` +
          (pickupLat != null && pickupLng != null ? `&originLat=${pickupLat}&originLng=${pickupLng}` : ''),
        { timeoutMs: 8000 }
      );
      if (res.success && res.route) {
        setPreviewRoute(res.route);
      }
    } catch (_) {
      setPreviewRoute(null);
    } finally {
      setLoadingPreview(false);
    }
  };

  /**
   * CORE WORKFLOW STEP: Driver presses DONE ->
   * Saves hospital, persists pickup->hospital route, notifies ONLY assigned RTO
   */
  const handleConfirmDoneNotifyRto = async () => {
    if (!selectedHospital) {
      Alert.alert('Select a Hospital', 'Tap a hospital card first, then press DONE.');
      return;
    }
    setConfirmingRto(true);
    try {
      const res = await api.post('/emergency/confirm-hospital', {
        emergencyRequestId: activeTrip.id,
        hospitalId: selectedHospital.id,
        notes: `Driver confirmed destination hospital: ${selectedHospital.name}`
      });

      if (res.success) {
        setTripStatus('hospital_selected');
        setConfirmedHospitalId(Number(selectedHospital.id));
        if (res.route) setPreviewRoute(res.route);
        setConfirmedRtoInfo({
          rtoCode: res.assignedRto?.rtoCode,
          officeName: res.assignedRto?.officeName,
          clearanceId: res.clearance?.id,
          clearanceStatus: res.clearance?.status || 'received',
          deliveredRealtime: !!res.rtoNotification?.delivered
        });

        Alert.alert(
          res.alreadyConfirmed ? 'Already Confirmed & RTO Notified' : 'DONE — Assigned RTO Notified',
          `${res.assignedRto?.rtoCode || ''} ${res.assignedRto?.officeName || 'Assigned RTO'} has been sent the pickup coordinates, ${selectedHospital.name} destination, route geometry, and live tracking.`
        );
      }
    } catch (err) {
      Alert.alert('Hospital Confirmation Failed', err.message || 'Could not notify RTO.');
    } finally {
      setConfirmingRto(false);
    }
  };

  const handleMilestoneUpdate = async (newStatus) => {
    setUpdatingTripStatus(true);
    try {
      const res = await api.post('/emergency/status', {
        emergencyRequestId: activeTrip.id,
        newStatus
      });
      if (res.success) {
        setTripStatus(newStatus);
      }
    } catch (err) {
      Alert.alert('Status Error', err.message || 'Could not update milestone');
    } finally {
      setUpdatingTripStatus(false);
    }
  };

  const handleCompleteTrip = () => {
    if (!selectedHospital) {
      Alert.alert('Select Hospital', 'Confirm destination hospital before completing.');
      return;
    }

    Alert.alert(
      'Confirm Trip Completion',
      `Have you arrived safely with the patient at ${selectedHospital.name}?`,
      [
        { text: 'NO, STILL EN ROUTE', style: 'cancel' },
        {
          text: 'YES, ARRIVED & COMPLETED',
          style: 'default',
          onPress: async () => {
            setCompleting(true);
            try {
              const dist = previewRoute?.distanceKm || selectedHospital.distance_km || 0;
              const res = await api.post('/emergency/status', {
                emergencyRequestId: activeTrip.id,
                newStatus: 'completed',
                hospitalId: selectedHospital.id,
                totalDistanceKm: dist,
                notes: `Emergency delivery completed at ${selectedHospital.name}.`
              });
              if (res.success) {
                driverTelemetryService.setActiveTrip(null, null);
                Alert.alert('Emergency Completed', 'Trip saved to history. You remain available for dispatches.');
                onTripCompleted();
              }
            } catch (err) {
              Alert.alert('Completion Error', err.message || 'Could not conclude trip');
            } finally {
              setCompleting(false);
            }
          }
        }
      ]
    );
  };

  const liveClearanceStatus = rtoClearance?.clearanceStatus || confirmedRtoInfo?.clearanceStatus;

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.backBtn} onPress={onBackToNavigation}>
          <Text style={styles.backBtnText}>🗺️ Pickup Nav</Text>
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Hospital Selection</Text>
        <View style={styles.radiusPill}>
          <Text style={styles.radiusPillText}>{discoveryMeta.searchedRadiusKm} km</Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        {/* Pickup Origin & Interactive Map */}
        <View style={styles.originBanner}>
          <Text style={styles.originTitle}>
            {pickupLat != null && pickupLng != null
              ? `ORIGIN: PATIENT PICKUP (${pickupLat.toFixed(4)}, ${pickupLng.toFixed(4)})`
              : 'ORIGIN: PATIENT PICKUP (COORDINATES UNAVAILABLE)'}
          </Text>
          <Text style={styles.originSub}>
            Progressive radii checked: {discoveryMeta.expandedPathKm.join(' → ')} km (max 40 km)
          </Text>
        </View>

        <EmergencyMapView
          pickup={pickupLat != null && pickupLng != null ? { latitude: pickupLat, longitude: pickupLng } : null}
          ambulance={ambulanceCoords}
          hospital={selectedHospital}
          route={previewRoute}
          height={200}
        />

        {loadingPreview && (
          <Text style={{ color: '#38BDF8', fontSize: 12, marginTop: 6 }}>Calculating road corridor & ETA...</Text>
        )}

        {previewRoute && selectedHospital && (
          <View style={styles.routeSummaryBar}>
            <Text style={styles.routeSummaryText}>
              {previewRoute.isRoadRoute ? '🛣️ Road Distance' : '📐 Straight-line Ref'}: {previewRoute.distanceKm ?? 'N/A'} km
              {previewRoute.etaMinutes ? `  •  ETA ~${previewRoute.etaMinutes} mins` : '  •  Live ETA unavailable'}
              {previewRoute.isTrafficAware ? ' (Traffic-aware)' : ''}
            </Text>
          </View>
        )}

        {/* Confirmed RTO Alert Banner */}
        {confirmedRtoInfo && (
          <View style={styles.rtoConfirmedCard}>
            <Text style={styles.rtoConfirmedTitle}>
              🚦 ASSIGNED RTO NOTIFIED: {confirmedRtoInfo.rtoCode} — {confirmedRtoInfo.officeName}
            </Text>
            <Text style={styles.rtoConfirmedSub}>
              Road Clearance Status: <Text style={{ color: '#FDE047', fontWeight: '800' }}>{String(liveClearanceStatus || 'received').toUpperCase()}</Text>
              {rtoClearance?.actionNotes ? `\nOfficer Note: ${rtoClearance.actionNotes}` : ''}
            </Text>
          </View>
        )}

        {/* Quick Patient Pickup Actions */}
        <View style={styles.quickActionRow}>
          <TouchableOpacity
            style={styles.quickPickupNavBtn}
            onPress={() => {
              if (pickupLat == null || pickupLng == null) {
                Alert.alert('Coordinates Unavailable', 'Patient pickup coordinates are not available.');
                return;
              }
              navigationService.openNavigation(pickupLat, pickupLng, 'Patient Pickup');
            }}
          >
            <Text style={styles.quickBtnText}>🧭 Nav to Pickup</Text>
          </TouchableOpacity>
          {tripStatus === 'accepted' && (
            <TouchableOpacity
              style={styles.quickArrivedBtn}
              disabled={updatingTripStatus}
              onPress={() => handleMilestoneUpdate('arrived')}
            >
              <Text style={styles.quickBtnText}>✓ Mark Arrived</Text>
            </TouchableOpacity>
          )}
          {['accepted', 'arrived'].includes(tripStatus) && (
            <TouchableOpacity
              style={styles.quickPickedBtn}
              disabled={updatingTripStatus}
              onPress={() => handleMilestoneUpdate('picked_up')}
            >
              <Text style={styles.quickBtnText}>🚑 Patient Onboard</Text>
            </TouchableOpacity>
          )}
        </View>

        <View style={styles.sectionHeaderRow}>
          <Text style={styles.sectionHeader}>SELECT DESTINATION HOSPITAL ({hospitals.length} FOUND)</Text>
          <TouchableOpacity
            style={styles.retryPillBtn}
            disabled={loading || expandingMore}
            onPress={() => discoverTier(0, false, true)}
          >
            <Text style={styles.retryPillText}>🔄 Retry</Text>
          </TouchableOpacity>
        </View>
        <Text style={styles.sectionSub}>
          Tap a hospital below, review verified capabilities & distance, then press DONE to notify your assigned RTO.
        </Text>

        {discoveryError && (
          <View style={styles.discoveryErrorBanner}>
            <Text style={styles.discoveryErrorText}>⚠️ {discoveryError}</Text>
            <TouchableOpacity
              style={styles.discoveryRetryBtn}
              disabled={loading}
              onPress={() => discoverTier(0, false, true)}
            >
              <Text style={styles.discoveryRetryBtnText}>Retry Search</Text>
            </TouchableOpacity>
          </View>
        )}

        {loading ? (
          <ActivityIndicator size="large" color="#38BDF8" style={{ marginVertical: 24 }} />
        ) : hospitals.length === 0 ? (
          <View style={styles.emptyBox}>
            <Text style={{ color: '#FCA5A5', fontWeight: '700', marginBottom: 10 }}>
              {discoveryError || `No hospitals found within ${discoveryMeta.searchedRadiusKm} km yet.`}
            </Text>
            <View style={{ flexDirection: 'row', gap: 10, flexWrap: 'wrap' }}>
              <TouchableOpacity
                style={styles.discoveryRetryBtn}
                onPress={() => discoverTier(0, false, true)}
              >
                <Text style={styles.discoveryRetryBtnText}>🔄 Retry Lookup</Text>
              </TouchableOpacity>
              {discoveryMeta.hasMoreRadii && (
                <TouchableOpacity
                  style={styles.discoveryRetryBtn}
                  disabled={expandingMore}
                  onPress={() => discoverTier(discoveryMeta.nextTierIndex, true, false)}
                >
                  <Text style={styles.discoveryRetryBtnText}>
                    🔎 Expand to {discoveryMeta.nextRadiusKm} km
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          </View>
        ) : (
          hospitals.map((h) => {
            const isSelected = selectedHospital?.id === h.id;
            const latNum = h.latitude != null ? Number(h.latitude) : null;
            const lngNum = h.longitude != null ? Number(h.longitude) : null;
            return (
              <TouchableOpacity
                key={h.id}
                style={[styles.hospitalCard, isSelected && styles.hospitalCardSelected]}
                onPress={() => handleSelectHospitalCard(h)}
              >
                <View style={styles.cardTopRow}>
                  <View style={{ flex: 1, paddingRight: 8 }}>
                    <Text style={styles.hospName}>{h.name}</Text>
                    <Text style={styles.hospAddress}>{h.address}</Text>
                    {latNum != null && lngNum != null && !Number.isNaN(latNum) && !Number.isNaN(lngNum) && (
                      <Text style={{ color: '#93C5FD', fontSize: 11, marginTop: 2 }}>
                        📍 GPS: {latNum.toFixed(4)}, {lngNum.toFixed(4)}
                      </Text>
                    )}
                    <Text style={{ color: h.is_verified ? '#34D399' : '#FCD34D', fontSize: 11, fontWeight: '700', marginTop: 3 }}>
                      {h.is_verified ? '✓ Verified Emergency Registry' : `⚠ Unverified Listing (${h.data_source})`}
                    </Text>
                  </View>

                  <View style={styles.distanceBadge}>
                    <Text style={styles.distanceText}>
                      {h.distance_km != null ? `${h.distance_km} km` : 'Dist N/A'}
                    </Text>
                    <Text style={styles.distanceTypeText}>
                      {h.is_road_distance ? 'Road Dist' : 'Direct Est'}
                    </Text>
                    <Text style={styles.etaText}>
                      {h.eta_minutes != null ? `~${h.eta_minutes} mins` : 'ETA N/A'}
                    </Text>
                  </View>
                </View>

                {h.facilities_verified ? (
                  <View style={styles.tagsRow}>
                    {h.trauma_level && (
                      <View style={[styles.tag, styles.traumaTag]}>
                        <Text style={styles.tagText}>{h.trauma_level}</Text>
                      </View>
                    )}
                    {h.has_icu && (
                      <View style={[styles.tag, styles.icuTag]}>
                        <Text style={styles.tagText}>ICU Confirmed</Text>
                      </View>
                    )}
                    {h.has_cardiac && (
                      <View style={[styles.tag, styles.cardiacTag]}>
                        <Text style={styles.tagText}>Cardiac</Text>
                      </View>
                    )}
                    {h.has_burn_unit && (
                      <View style={[styles.tag, styles.burnTag]}>
                        <Text style={styles.tagText}>Burn Unit</Text>
                      </View>
                    )}
                  </View>
                ) : (
                  <Text style={{ color: '#FDE68A', fontSize: 11, marginTop: 8 }}>
                    {h.facility_notice || 'Capabilities & bed availability not verified.'}
                  </Text>
                )}

                <View style={styles.cardActionsRow}>
                  <TouchableOpacity
                    style={styles.callHospBtn}
                    onPress={() => callService.dial(h.contact_number || h.emergency_helpline || '108')}
                  >
                    <Text style={styles.callHospBtnText}>
                      📞 {h.contact_number || h.emergency_helpline || '108'}
                    </Text>
                  </TouchableOpacity>
                  <View style={[styles.selectIndicator, isSelected && styles.selectIndicatorActive]}>
                    <Text style={styles.selectIndicatorText}>
                      {isSelected ? '✓ Selected' : 'Tap to Choose'}
                    </Text>
                  </View>
                </View>
              </TouchableOpacity>
            );
          })
        )}

        {discoveryMeta.hasMoreRadii && (
          <TouchableOpacity
            style={styles.expandMoreBtn}
            disabled={expandingMore}
            onPress={() => discoverTier(discoveryMeta.nextTierIndex, true, false)}
          >
            {expandingMore ? (
              <ActivityIndicator color="#38BDF8" />
            ) : (
              <Text style={styles.expandMoreText}>
                🔎 Search Wider Radius (Expand to {discoveryMeta.nextRadiusKm} km)
              </Text>
            )}
          </TouchableOpacity>
        )}

        <View style={styles.bottomActionsBox}>
          {(() => {
            const isSameConfirmed =
              tripStatus === 'hospital_selected' &&
              selectedHospital &&
              confirmedHospitalId === Number(selectedHospital.id);
            return (
              <TouchableOpacity
                style={[styles.doneNotifyBtn, (!selectedHospital || isSameConfirmed) && styles.disabledBtn]}
                onPress={handleConfirmDoneNotifyRto}
                disabled={!selectedHospital || confirmingRto || isSameConfirmed}
              >
                {confirmingRto ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.doneNotifyBtnText}>
                    {isSameConfirmed
                      ? '✓ ASSIGNED RTO NOTIFIED (HOSPITAL CONFIRMED)'
                      : '✓ DONE — CONFIRM HOSPITAL & NOTIFY ASSIGNED RTO'}
                  </Text>
                )}
              </TouchableOpacity>
            );
          })()}

          {selectedHospital && (
            <>
              <TouchableOpacity
                style={styles.navHospitalBtn}
                onPress={() =>
                  navigationService.openNavigation(
                    selectedHospital.latitude,
                    selectedHospital.longitude,
                    selectedHospital.name
                  )
                }
              >
                <Text style={styles.navHospitalBtnText}>
                  🗺️ NAVIGATE TO {selectedHospital.name.toUpperCase()}
                </Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.completeTripBtn}
                onPress={handleCompleteTrip}
                disabled={completing}
              >
                {completing ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.completeTripBtnText}>
                    🏁 ARRIVED AT HOSPITAL — COMPLETE TRIP
                  </Text>
                )}
              </TouchableOpacity>
            </>
          )}
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0A0F1D' },
  header: {
    paddingTop: 45,
    paddingHorizontal: 16,
    paddingBottom: 14,
    backgroundColor: '#111827',
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: '#1F2937'
  },
  backBtn: { paddingVertical: 6, paddingHorizontal: 10, backgroundColor: '#1F2937', borderRadius: 8 },
  backBtnText: { color: '#38BDF8', fontSize: 12, fontWeight: '700' },
  headerTitle: { color: '#F9FAFB', fontSize: 16, fontWeight: '800' },
  radiusPill: { backgroundColor: '#0C4A6E', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999 },
  radiusPillText: { color: '#7DD3FC', fontSize: 11, fontWeight: '800' },
  scrollContent: { padding: 16, paddingBottom: 40 },
  originBanner: {
    backgroundColor: '#111827',
    borderRadius: 10,
    padding: 10,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#1F2937'
  },
  originTitle: { color: '#38BDF8', fontSize: 11, fontWeight: '800' },
  originSub: { color: '#94A3B8', fontSize: 11, marginTop: 2 },
  routeSummaryBar: {
    marginTop: 8,
    backgroundColor: '#0F172A',
    borderRadius: 8,
    padding: 10,
    borderWidth: 1,
    borderColor: '#1E40AF'
  },
  routeSummaryText: { color: '#E0F2FE', fontSize: 12, fontWeight: '700' },
  rtoConfirmedCard: {
    marginTop: 10,
    backgroundColor: '#064E3B',
    borderWidth: 1.5,
    borderColor: '#10B981',
    borderRadius: 10,
    padding: 12
  },
  rtoConfirmedTitle: { color: '#ECFDF5', fontSize: 12, fontWeight: '900' },
  rtoConfirmedSub: { color: '#D1FAE5', fontSize: 12, marginTop: 4 },
  quickActionRow: { flexDirection: 'row', gap: 8, marginTop: 12, flexWrap: 'wrap' },
  quickPickupNavBtn: { backgroundColor: '#0284C7', paddingVertical: 9, paddingHorizontal: 12, borderRadius: 8 },
  quickArrivedBtn: { backgroundColor: '#2563EB', paddingVertical: 9, paddingHorizontal: 12, borderRadius: 8 },
  quickPickedBtn: { backgroundColor: '#059669', paddingVertical: 9, paddingHorizontal: 12, borderRadius: 8 },
  quickBtnText: { color: '#fff', fontSize: 12, fontWeight: '800' },
  sectionHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 16
  },
  sectionHeader: { color: '#94A3B8', fontSize: 11, fontWeight: '800', letterSpacing: 1 },
  retryPillBtn: {
    backgroundColor: '#1E293B',
    borderWidth: 1,
    borderColor: '#38BDF8',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 4
  },
  retryPillText: { color: '#38BDF8', fontSize: 11, fontWeight: '800' },
  discoveryErrorBanner: {
    backgroundColor: '#450A0A',
    borderWidth: 1,
    borderColor: '#EF4444',
    borderRadius: 10,
    padding: 12,
    marginBottom: 12
  },
  discoveryErrorText: { color: '#FECACA', fontSize: 12, fontWeight: '600', marginBottom: 8 },
  discoveryRetryBtn: {
    alignSelf: 'flex-start',
    backgroundColor: '#0284C7',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8
  },
  discoveryRetryBtnText: { color: '#FFFFFF', fontSize: 12, fontWeight: '800' },
  sectionSub: { color: '#64748B', fontSize: 12, marginTop: 3, marginBottom: 12 },
  emptyBox: { padding: 16, backgroundColor: '#1E293B', borderRadius: 10 },
  hospitalCard: {
    backgroundColor: '#1E293B',
    borderRadius: 14,
    padding: 14,
    marginBottom: 12,
    borderWidth: 1.5,
    borderColor: '#334155'
  },
  hospitalCardSelected: { borderColor: '#38BDF8', backgroundColor: '#16263F' },
  cardTopRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  hospName: { color: '#FFFFFF', fontSize: 15, fontWeight: '800' },
  hospAddress: { color: '#94A3B8', fontSize: 12, marginTop: 2 },
  distanceBadge: { backgroundColor: '#0F172A', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, alignItems: 'center' },
  distanceText: { color: '#38BDF8', fontSize: 14, fontWeight: '800' },
  distanceTypeText: { color: '#64748B', fontSize: 9, fontWeight: '700' },
  etaText: { color: '#34D399', fontSize: 11, fontWeight: '700', marginTop: 2 },
  tagsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 10 },
  tag: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  traumaTag: { backgroundColor: '#4C1D95' },
  icuTag: { backgroundColor: '#065F46' },
  cardiacTag: { backgroundColor: '#7F1D1D' },
  burnTag: { backgroundColor: '#92400E' },
  tagText: { color: '#F8FAFC', fontSize: 10, fontWeight: '700' },
  cardActionsRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 12,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: '#334155'
  },
  callHospBtn: { backgroundColor: '#0F172A', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6 },
  callHospBtnText: { color: '#CBD5E1', fontSize: 11, fontWeight: '700' },
  selectIndicator: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 8, backgroundColor: '#334155' },
  selectIndicatorActive: { backgroundColor: '#0284C7' },
  selectIndicatorText: { color: '#FFFFFF', fontSize: 11, fontWeight: '800' },
  expandMoreBtn: {
    borderWidth: 1,
    borderColor: '#38BDF8',
    borderRadius: 10,
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: 4
  },
  expandMoreText: { color: '#38BDF8', fontSize: 13, fontWeight: '800' },
  bottomActionsBox: { marginTop: 16, gap: 12 },
  doneNotifyBtn: {
    backgroundColor: '#16A34A',
    borderRadius: 12,
    paddingVertical: 15,
    alignItems: 'center',
    paddingHorizontal: 12
  },
  disabledBtn: { opacity: 0.45 },
  doneNotifyBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '900', textAlign: 'center' },
  navHospitalBtn: { backgroundColor: '#0284C7', borderRadius: 12, paddingVertical: 14, alignItems: 'center' },
  navHospitalBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },
  completeTripBtn: { backgroundColor: '#059669', borderRadius: 12, paddingVertical: 15, alignItems: 'center' },
  completeTripBtnText: { color: '#FFFFFF', fontSize: 13, fontWeight: '900' }
});
