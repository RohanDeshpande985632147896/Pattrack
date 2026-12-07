import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  Switch,
  ScrollView,
  Alert,
  Modal,
  ActivityIndicator
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import { useAuth } from '../../context/AuthContext';
import api from '../../services/api';
import socket from '../../services/socket';
import driverTelemetryService from '../../services/driverTelemetryService';
import { buildDriverDocumentFormData } from '../../utils/documentUpload';

const REQUIRED_DOC_SLOTS = [
  { key: 'driving_license', label: 'Driving License' },
  { key: 'vehicle_rc', label: 'Vehicle RC Certificate' }
];

export default function DriverDashboardScreen({
  onNavigateNavigation,
  onNavigateHospitalSelection,
  onNavigateTripHistory,
  onNavigateAccount
}) {
  const { user, setUser } = useAuth();
  const [isOnline, setIsOnline] = useState(false);
  const [loadingToggle, setLoadingToggle] = useState(false);
  const [activeTrip, setActiveTrip] = useState(null);
  const [incomingRequest, setIncomingRequest] = useState(null);
  const [accepting, setAccepting] = useState(false);
  const acceptingRequestIdRef = useRef(null);
  const [recentTrips, setRecentTrips] = useState([]);
  const [currentCoords, setCurrentCoords] = useState(null);

  // Driver verification & documents state
  const [verificationStatus, setVerificationStatus] = useState(
    user?.profile?.verification_status || user?.verificationStatus || 'pending'
  );
  const [documents, setDocuments] = useState([]);
  const [uploadingType, setUploadingType] = useState(null);
  const [refreshingVerification, setRefreshingVerification] = useState(false);

  const driverId = user?.driverId || user?.profile?.id;
  const isVerified = verificationStatus === 'verified';

  const fetchDocuments = useCallback(async () => {
    try {
      const res = await api.get('/driver/documents');
      if (res.success && Array.isArray(res.documents)) {
        setDocuments(res.documents);
      }
    } catch (err) {
      console.warn('Fetch driver documents error:', err.message);
    }
  }, []);

  const fetchDashboardData = useCallback(async () => {
    setRefreshingVerification(true);
    try {
      const res = await api.get('/driver/dashboard');
      if (res.success && res.driver) {
        const nextStatus = res.driver.verification_status || 'pending';
        setVerificationStatus(nextStatus);
        setIsOnline(nextStatus === 'verified' ? !!res.driver.is_online : false);
        setActiveTrip(res.activeTrip || null);
        setRecentTrips(res.recentTrips || []);

        if (res.driver.current_latitude && res.driver.current_longitude) {
          setCurrentCoords({
            latitude: parseFloat(res.driver.current_latitude),
            longitude: parseFloat(res.driver.current_longitude)
          });
        }

        // Sync socket room with true DB status
        if (driverId) {
          socket.joinDriverRoom(driverId, nextStatus === 'verified' && !!res.driver.is_online);
        }

        // Keep user profile updated in context
        if (setUser) {
          setUser((prev) => (prev ? { ...prev, profile: res.driver, verificationStatus: nextStatus } : prev));
        }
      }
      await fetchDocuments();
    } catch (err) {
      console.warn('Fetch driver dashboard error:', err.message);
    } finally {
      setRefreshingVerification(false);
    }
  }, [driverId, fetchDocuments, setUser]);

  // Load driver dashboard & documents on mount
  useEffect(() => {
    fetchDashboardData();
  }, [fetchDashboardData]);

  // Listen to Socket.IO incoming dispatch requests & claims
  useEffect(() => {
    if (!driverId) return;

    const handleIncomingRequest = (requestData) => {
      if (!isVerified) {
        console.warn('[DriverDashboard] Blocked incoming SOS alert for unverified driver');
        return;
      }
      console.log('[DriverDashboard] Incoming Emergency Request:', requestData);
      setIncomingRequest(requestData);
    };

    const handleRequestClaimed = (claimedData) => {
      if (!claimedData) return;
      if (
        Number(claimedData.assignedDriverId) === Number(driverId) ||
        Number(acceptingRequestIdRef.current) === Number(claimedData.requestId)
      ) {
        return;
      }

      setIncomingRequest((curr) => {
        if (curr && Number(curr.id) === Number(claimedData.requestId)) {
          Alert.alert('Request Claimed', 'This emergency has already been accepted by another driver.');
          return null;
        }
        return curr;
      });
    };

    const handleAcceptedConfirm = (confirmData) => {
      setIncomingRequest((curr) =>
        curr && Number(curr.id) === Number(confirmData?.requestId) ? null : curr
      );
    };

    socket.on('emergency:incoming_request', handleIncomingRequest);
    socket.on('emergency:request_claimed', handleRequestClaimed);
    socket.on('emergency:accepted_confirm', handleAcceptedConfirm);

    return () => {
      socket.off('emergency:incoming_request', handleIncomingRequest);
      socket.off('emergency:request_claimed', handleRequestClaimed);
      socket.off('emergency:accepted_confirm', handleAcceptedConfirm);
    };
  }, [driverId, isVerified]);

  // Keep persistent telemetry streaming alive across Dashboard -> Hospital -> Navigation screens
  useEffect(() => {
    const unsubscribe = driverTelemetryService.subscribe((telemetryState) => {
      if (telemetryState.lastCoords) {
        setCurrentCoords(telemetryState.lastCoords);
      }
    });

    if (isVerified && isOnline && driverId) {
      driverTelemetryService.start({
        driverId,
        activeRequestId: activeTrip?.id || null,
        patientId: activeTrip?.patient_id || null
      });
    } else if (driverTelemetryService.isStreaming) {
      driverTelemetryService.stop();
    }

    return () => {
      unsubscribe();
    };
  }, [isVerified, isOnline, driverId, activeTrip]);

  const handleToggleOnline = async (value) => {
    if (value && !isVerified) {
      Alert.alert(
        'Verification Required',
        verificationStatus === 'rejected'
          ? `Your driver verification was rejected by your RTO Officer${profile.rejection_reason ? ` (${profile.rejection_reason})` : ''}. Please review the reason and upload corrected documents before going online.`
          : 'Your account is pending RTO Officer verification. You cannot go online or receive emergency dispatches until your Driving License and Vehicle RC are approved.'
      );
      return;
    }

    setLoadingToggle(true);
    try {
      const res = await api.post('/driver/availability', { isOnline: value });
      if (res.success) {
        setIsOnline(value);
        socket.toggleDriverAvailability(driverId, value);
        if (!value) {
          driverTelemetryService.stop();
        }
      } else {
        Alert.alert('Status Change Refused', res.message);
      }
    } catch (err) {
      Alert.alert('Availability Blocked', err.message || 'Could not change availability.');
    } finally {
      setLoadingToggle(false);
    }
  };

  const handleUploadDocument = async (docType, docLabel) => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'],
        copyToCacheDirectory: true,
        multiple: false
      });

      if (result.canceled || !result.assets || result.assets.length === 0) {
        return;
      }

      const asset = result.assets[0];
      if (asset.size && asset.size > 10 * 1024 * 1024) {
        Alert.alert('File Too Large', `${docLabel} exceeds the 10 MB limit.`);
        return;
      }

      setUploadingType(docType);
      const formData = buildDriverDocumentFormData(docType, asset, docType);

      const res = await api.postMultipart('/driver/documents', formData);
      if (res.success) {
        Alert.alert('Document Uploaded', `${docLabel} uploaded successfully and sent for admin review.`);
        await fetchDashboardData();
      }
    } catch (err) {
      Alert.alert('Upload Failed', err.message || `Could not upload ${docLabel}.`);
    } finally {
      setUploadingType(null);
    }
  };

  // Atomic Acceptance of Incoming Emergency Request
  const handleAcceptRequest = async () => {
    if (!incomingRequest || accepting) return;
    if (!isVerified) {
      setIncomingRequest(null);
      Alert.alert('Verification Required', 'Only verified drivers can accept emergency requests.');
      return;
    }

    const requestToAccept = incomingRequest;
    acceptingRequestIdRef.current = requestToAccept.id;
    setAccepting(true);
    try {
      const res = await api.post('/emergency/accept', {
        emergencyRequestId: requestToAccept.id
      });

      if (res.success && res.emergencyRequest) {
        setIncomingRequest(null);
        setActiveTrip(res.emergencyRequest);
        driverTelemetryService.setActiveTrip(res.emergencyRequest.id, res.emergencyRequest.patientId);
        // Open Pickup Navigation so driver can drive to patient, confirm arrival/pickup, and open Hospital Selection
        onNavigateNavigation(res.emergencyRequest);
      } else {
        setIncomingRequest(null);
        Alert.alert(
          'Unable to Accept',
          res.message || 'Could not accept this emergency request.'
        );
      }
    } catch (err) {
      setIncomingRequest(null);
      if (err.code === 'EMERGENCY_ALREADY_ACCEPTED' || err.status === 409) {
        Alert.alert(
          'Request Claimed',
          'This emergency has already been accepted by another driver.'
        );
      } else {
        Alert.alert('Acceptance Error', err.message || 'Could not accept request.');
      }
    } finally {
      acceptingRequestIdRef.current = null;
      setAccepting(false);
    }
  };

  const handleRejectRequest = () => {
    setIncomingRequest(null);
  };

  const getLatestDocForType = (typeKey) => {
    return documents.find((d) => d.document_type === typeKey) || null;
  };

  const profile = user?.profile || {};

  return (
    <View style={styles.container}>
      {/* Top Header */}
      <View style={styles.header}>
        <View>
          <Text style={styles.headerSubtitle}>Ambulance Driver Portal</Text>
          <Text style={styles.driverName}>{profile.full_name || 'Ambulance Driver'}</Text>
          <Text style={styles.ambPlate}>
            Unit: {profile.registration_number || 'N/A'} ({profile.ambulance_type || 'BLS'})
          </Text>
          {profile.rto_code && (
            <Text style={{ color: '#7DD3FC', fontSize: 11, fontWeight: '700', marginTop: 2 }}>
              RTO Jurisdiction: {profile.rto_code} — {profile.rto_office_name}
              {profile.rto_state ? ` (${profile.rto_state})` : ''}
            </Text>
          )}
        </View>

        <TouchableOpacity style={styles.logoutBtn} onPress={onNavigateAccount}>
          <Text style={styles.logoutBtnText}>👤 Account</Text>
        </TouchableOpacity>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        {/* Verification Status Banner */}
        <View
          style={[
            styles.verificationBanner,
            verificationStatus === 'verified'
              ? styles.verifBannerVerified
              : verificationStatus === 'rejected'
              ? styles.verifBannerRejected
              : styles.verifBannerPending
          ]}
        >
          <View style={styles.verifHeaderRow}>
            <Text style={styles.verifTitle}>
              {verificationStatus === 'verified'
                ? '✓ VERIFIED AMBULANCE DRIVER'
                : verificationStatus === 'rejected'
                ? '⛔ VERIFICATION REJECTED'
                : '⏳ VERIFICATION PENDING'}
            </Text>
            <TouchableOpacity onPress={fetchDashboardData} disabled={refreshingVerification}>
              <Text style={styles.refreshStatusLink}>
                {refreshingVerification ? 'Checking...' : '↻ Refresh Status'}
              </Text>
            </TouchableOpacity>
          </View>

          <Text style={styles.verifSubtitle}>
            {verificationStatus === 'verified'
              ? 'Your credentials are approved. You may switch Online to receive nearby SOS dispatches.'
              : verificationStatus === 'rejected'
              ? `Verification rejected by RTO Officer${profile.rejection_reason ? `: ${profile.rejection_reason}` : '.'} Upload corrected documents below to re-apply.`
              : 'You cannot go online or receive emergencies until your assigned RTO Officer reviews and approves your Driving License and Vehicle RC.'}
          </Text>
        </View>

        {/* Availability Switch Card */}
        <TouchableOpacity
          activeOpacity={isVerified ? 1 : 0.7}
          onPress={() => {
            if (!isVerified) handleToggleOnline(true);
          }}
          style={[
            styles.availabilityCard,
            isOnline ? styles.onlineCard : styles.offlineCard,
            !isVerified && styles.lockedCard
          ]}
        >
          <View style={styles.switchInfo}>
            <View style={[styles.statusDot, isOnline ? styles.statusDotOnline : styles.statusDotOffline]} />
            <View style={{ flex: 1 }}>
              <Text style={styles.switchTitle}>
                {!isVerified
                  ? 'ONLINE DISPATCH LOCKED (Unverified)'
                  : isOnline
                  ? 'DRIVER ONLINE (Available for SOS)'
                  : 'DRIVER OFFLINE (Unavailable)'}
              </Text>
              <Text style={styles.switchSub}>
                {!isVerified
                  ? 'Complete document verification below to unlock online emergency dispatches.'
                  : isOnline
                  ? 'Sharing high-precision GPS • Receiving nearby emergency dispatches'
                  : 'Switch online to receive nearby patient requests'}
              </Text>
            </View>
          </View>

          {loadingToggle ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Switch
              value={isOnline}
              onValueChange={handleToggleOnline}
              disabled={!isVerified}
              trackColor={{ false: '#475569', true: '#059669' }}
              thumbColor={isOnline ? '#34D399' : '#94A3B8'}
            />
          )}
        </TouchableOpacity>

        {/* GPS Telemetry Indicator */}
        <View style={styles.telemetryBar}>
          <Text style={styles.telemetryText}>
            📡 Telemetry:{' '}
            {currentCoords
              ? `${currentCoords.latitude.toFixed(4)}, ${currentCoords.longitude.toFixed(4)}`
              : 'Acquiring GPS location...'}
          </Text>
          <View style={styles.telemetryLiveBadge}>
            <Text style={styles.telemetryLiveBadgeText}>{isOnline ? 'STREAMING' : 'IDLE'}</Text>
          </View>
        </View>

        {/* Document Verification & Upload Card */}
        <View style={styles.docsCard}>
          <View style={styles.historyCardHeader}>
            <Text style={styles.historyTitle}>Driver Verification Documents</Text>
            <Text style={styles.docsLimitNote}>JPEG / PNG / WebP / PDF (Max 10 MB)</Text>
          </View>

          {REQUIRED_DOC_SLOTS.map((slot) => {
            const doc = getLatestDocForType(slot.key);
            const docStatus = doc?.verification_status || 'not_uploaded';
            const isUploadingThis = uploadingType === slot.key;

            return (
              <View key={slot.key} style={styles.docSlotBox}>
                <View style={styles.docSlotTop}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.docSlotLabel}>{slot.label}</Text>
                    <Text style={styles.docSlotMeta}>
                      {doc
                        ? `${doc.file_name} (${Math.max(1, Math.round((doc.file_size_bytes || 1024) / 1024))} KB)`
                        : 'No document uploaded yet'}
                    </Text>
                  </View>

                  <View
                    style={[
                      styles.docStatusPill,
                      docStatus === 'approved'
                        ? styles.docPillApproved
                        : docStatus === 'rejected'
                        ? styles.docPillRejected
                        : docStatus === 'pending'
                        ? styles.docPillPending
                        : styles.docPillMissing
                    ]}
                  >
                    <Text style={styles.docStatusPillText}>{docStatus.toUpperCase()}</Text>
                  </View>
                </View>

                {docStatus === 'rejected' && doc?.rejection_reason && (
                  <View style={styles.rejectionBox}>
                    <Text style={styles.rejectionText}>Reason: {doc.rejection_reason}</Text>
                  </View>
                )}

                <TouchableOpacity
                  style={[
                    styles.docUploadBtn,
                    docStatus === 'approved' && styles.docReuploadBtn
                  ]}
                  onPress={() => handleUploadDocument(slot.key, slot.label)}
                  disabled={!!uploadingType}
                >
                  {isUploadingThis ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Text style={styles.docUploadBtnText}>
                      {doc
                        ? docStatus === 'rejected'
                          ? `Replace Rejected ${slot.label}`
                          : `Upload Replacement ${slot.label}`
                        : `Upload ${slot.label}`}
                    </Text>
                  )}
                </TouchableOpacity>
              </View>
            );
          })}
        </View>

        {/* ACTIVE EMERGENCY TRIP BANNER (If assigned) */}
        {activeTrip && (
          <View style={styles.activeTripBanner}>
            <View style={styles.activeTripHeader}>
              <Text style={styles.activeTripTitle}>🚨 ACTIVE EMERGENCY ASSIGNMENT</Text>
              <Text style={styles.activeTripStatus}>Status: {activeTrip.status?.toUpperCase()}</Text>
            </View>

            <Text style={styles.activeTripPatient}>
              Patient: {activeTrip.patient_name || activeTrip.patientName || 'Emergency Patient'} ({activeTrip.blood_group || activeTrip.bloodGroup || 'Unknown'})
            </Text>
            <Text style={styles.activeTripAddress}>
              Pickup: {activeTrip.pickup_address || `${activeTrip.pickup_latitude}, ${activeTrip.pickup_longitude}`}
            </Text>

            <View style={styles.activeTripBtnRow}>
              <TouchableOpacity
                style={styles.openNavBtn}
                onPress={() => onNavigateNavigation(activeTrip)}
              >
                <Text style={styles.openNavBtnText}>🗺️ Open Pickup Navigation</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.hospitalNavBtn}
                onPress={() => onNavigateHospitalSelection(activeTrip)}
              >
                <Text style={styles.hospitalNavBtnText}>🏥 Hospital Routing</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* Previous Emergency History Preview */}
        <View style={styles.historyCard}>
          <View style={styles.historyCardHeader}>
            <Text style={styles.historyTitle}>Recent Emergency Dispatches</Text>
            <TouchableOpacity onPress={onNavigateTripHistory}>
              <Text style={styles.viewAllText}>View All →</Text>
            </TouchableOpacity>
          </View>

          {recentTrips.length > 0 ? (
            recentTrips.map((trip, idx) => (
              <View key={idx} style={styles.tripRow}>
                <View>
                  <Text style={styles.tripPatient}>{trip.patient_name || 'Emergency Transport'}</Text>
                  <Text style={styles.tripHospital}>To: {trip.hospital_name || 'Hospital not recorded'}</Text>
                  <Text style={styles.tripTime}>
                    {new Date(trip.created_at).toLocaleDateString()} at{' '}
                    {new Date(trip.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </Text>
                </View>
                <View style={styles.tripDistanceTag}>
                  <Text style={styles.tripDistanceText}>
                    {trip.total_distance_km != null ? `${Number(trip.total_distance_km).toFixed(1)} km` : '—'}
                  </Text>
                </View>
              </View>
            ))
          ) : (
            <Text style={styles.noTripsText}>No completed trips today. Stay online to respond to SOS calls.</Text>
          )}
        </View>
      </ScrollView>

      {/* RAPIDO-STYLE REAL-TIME INCOMING EMERGENCY MODAL */}
      <Modal
        visible={!!incomingRequest}
        transparent
        animationType="slide"
        onRequestClose={handleRejectRequest}
      >
        <View style={styles.modalOverlay}>
          <View style={styles.requestAlertBox}>
            <View style={styles.alertHeader}>
              <View style={styles.emergencyPill}>
                <Text style={styles.emergencyPillText}>🚨 INCOMING EMERGENCY SOS</Text>
              </View>
              <Text style={styles.alertDistance}>
                📍 {(incomingRequest?.driverDistanceKm ?? incomingRequest?.driver_distance_km) != null
                  ? `${incomingRequest.driverDistanceKm ?? incomingRequest.driver_distance_km} km away`
                  : 'Distance pending'}
              </Text>
            </View>

            {incomingRequest?.isOfflineQueued && (
              <View style={styles.offlineAlertWarning}>
                <Text style={styles.offlineAlertWarningText}>
                  ⏳ OFFLINE-QUEUED SOS — Location captured earlier
                </Text>
              </View>
            )}

            <Text style={styles.alertPatientName}>
              {incomingRequest?.patientName || 'Emergency Patient'}
            </Text>
            <Text style={styles.alertMeta}>
              Blood Group: <Text style={{ color: '#EF4444', fontWeight: '900' }}>{incomingRequest?.bloodGroup || 'Unknown'}</Text> • Age: {incomingRequest?.patientAge || 'N/A'}
            </Text>

            <View style={styles.alertPickupBox}>
              <Text style={styles.alertPickupLabel}>PICKUP LOCATION</Text>
              <Text style={styles.alertPickupAddress}>
                {incomingRequest?.pickupAddress || `${incomingRequest?.pickupLatitude}, ${incomingRequest?.pickupLongitude}`}
              </Text>
            </View>

            {incomingRequest?.allergies && (
              <View style={styles.alertAllergyBox}>
                <Text style={styles.alertAllergyText}>⚠️ Allergies: {incomingRequest.allergies}</Text>
              </View>
            )}

            <View style={styles.actionRow}>
              <TouchableOpacity
                style={styles.rejectBtn}
                onPress={handleRejectRequest}
                disabled={accepting}
              >
                <Text style={styles.rejectBtnText}>Pass / Reject</Text>
              </TouchableOpacity>

              <TouchableOpacity
                style={styles.acceptBtn}
                onPress={handleAcceptRequest}
                disabled={accepting}
              >
                {accepting ? (
                  <ActivityIndicator color="#FFFFFF" />
                ) : (
                  <Text style={styles.acceptBtnText}>ACCEPT EMERGENCY</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0A0F1D' },
  header: {
    paddingTop: 45,
    paddingHorizontal: 20,
    paddingBottom: 15,
    backgroundColor: '#111827',
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderBottomWidth: 1,
    borderBottomColor: '#1F2937'
  },
  headerSubtitle: { color: '#10B981', fontSize: 11, fontWeight: '800', letterSpacing: 1 },
  driverName: { color: '#F9FAFB', fontSize: 18, fontWeight: '800' },
  ambPlate: { color: '#9CA3AF', fontSize: 12, marginTop: 2 },
  logoutBtn: { backgroundColor: '#374151', paddingVertical: 6, paddingHorizontal: 12, borderRadius: 8 },
  logoutBtnText: { color: '#E5E7EB', fontSize: 12, fontWeight: '600' },
  scrollContent: { padding: 20, paddingBottom: 40 },
  verificationBanner: {
    borderRadius: 12,
    padding: 14,
    marginBottom: 14,
    borderWidth: 1.5
  },
  verifBannerVerified: { backgroundColor: '#064E3B', borderColor: '#10B981' },
  verifBannerPending: { backgroundColor: '#78350F', borderColor: '#F59E0B' },
  verifBannerRejected: { backgroundColor: '#7F1D1D', borderColor: '#EF4444' },
  verifHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 },
  verifTitle: { color: '#FFFFFF', fontSize: 12, fontWeight: '900', letterSpacing: 0.5 },
  refreshStatusLink: { color: '#38BDF8', fontSize: 11, fontWeight: '800' },
  verifSubtitle: { color: '#E2E8F0', fontSize: 12, lineHeight: 17 },
  availabilityCard: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 18,
    borderRadius: 14,
    borderWidth: 2,
    marginBottom: 12
  },
  onlineCard: { backgroundColor: '#064E3B', borderColor: '#10B981' },
  offlineCard: { backgroundColor: '#1E293B', borderColor: '#334155' },
  lockedCard: { opacity: 0.75, borderColor: '#64748B' },
  switchInfo: { flexDirection: 'row', alignItems: 'center', flex: 1, marginRight: 10 },
  statusDot: { width: 12, height: 12, borderRadius: 6, marginRight: 12 },
  statusDotOnline: { backgroundColor: '#34D399' },
  statusDotOffline: { backgroundColor: '#94A3B8' },
  switchTitle: { color: '#FFFFFF', fontSize: 13, fontWeight: '800' },
  switchSub: { color: '#CBD5E1', fontSize: 11, marginTop: 2 },
  telemetryBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#131D31',
    padding: 10,
    borderRadius: 8,
    marginBottom: 16
  },
  telemetryText: { color: '#94A3B8', fontSize: 11, fontWeight: '600' },
  telemetryLiveBadge: { backgroundColor: '#1E293B', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 },
  telemetryLiveBadgeText: { color: '#38BDF8', fontSize: 9, fontWeight: '800' },
  docsCard: {
    backgroundColor: '#1E293B',
    borderRadius: 14,
    padding: 16,
    borderWidth: 1,
    borderColor: '#334155',
    marginBottom: 16
  },
  docsLimitNote: { color: '#64748B', fontSize: 10, fontWeight: '700' },
  docSlotBox: {
    backgroundColor: '#0F172A',
    borderRadius: 10,
    padding: 12,
    borderWidth: 1,
    borderColor: '#334155',
    marginBottom: 10
  },
  docSlotTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 },
  docSlotLabel: { color: '#F8FAFC', fontSize: 14, fontWeight: '700' },
  docSlotMeta: { color: '#94A3B8', fontSize: 11, marginTop: 2 },
  docStatusPill: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 },
  docPillApproved: { backgroundColor: '#065F46' },
  docPillPending: { backgroundColor: '#92400E' },
  docPillRejected: { backgroundColor: '#991B1B' },
  docPillMissing: { backgroundColor: '#334155' },
  docStatusPillText: { color: '#FFFFFF', fontSize: 10, fontWeight: '800' },
  rejectionBox: { backgroundColor: '#7F1D1D', borderRadius: 6, padding: 8, marginTop: 8 },
  rejectionText: { color: '#FEE2E2', fontSize: 11, fontWeight: '700' },
  docUploadBtn: {
    backgroundColor: '#0284C7',
    borderRadius: 8,
    paddingVertical: 10,
    alignItems: 'center',
    marginTop: 10
  },
  docReuploadBtn: { backgroundColor: '#334155' },
  docUploadBtnText: { color: '#FFFFFF', fontSize: 12, fontWeight: '800' },
  activeTripBanner: {
    backgroundColor: '#7F1D1D',
    borderWidth: 2,
    borderColor: '#EF4444',
    borderRadius: 14,
    padding: 16,
    marginBottom: 20
  },
  activeTripHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  activeTripTitle: { color: '#FEE2E2', fontSize: 12, fontWeight: '900', letterSpacing: 1 },
  activeTripStatus: { color: '#FDE047', fontSize: 12, fontWeight: '800' },
  activeTripPatient: { color: '#FFFFFF', fontSize: 16, fontWeight: '800' },
  activeTripAddress: { color: '#FCA5A5', fontSize: 12, marginTop: 2 },
  activeTripBtnRow: { flexDirection: 'row', gap: 10, marginTop: 14 },
  openNavBtn: { flex: 1, backgroundColor: '#0284C7', paddingVertical: 12, borderRadius: 8, alignItems: 'center' },
  openNavBtnText: { color: '#FFFFFF', fontWeight: '700', fontSize: 12 },
  hospitalNavBtn: { flex: 1, backgroundColor: '#059669', paddingVertical: 12, borderRadius: 8, alignItems: 'center' },
  hospitalNavBtnText: { color: '#FFFFFF', fontWeight: '700', fontSize: 12 },
  historyCard: { backgroundColor: '#1E293B', borderRadius: 14, padding: 18, borderWidth: 1, borderColor: '#334155' },
  historyCardHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 },
  historyTitle: { color: '#F8FAFC', fontSize: 15, fontWeight: '700' },
  viewAllText: { color: '#38BDF8', fontSize: 12, fontWeight: '700' },
  tripRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#0F172A',
    padding: 12,
    borderRadius: 10,
    marginBottom: 8
  },
  tripPatient: { color: '#FFFFFF', fontSize: 14, fontWeight: '700' },
  tripHospital: { color: '#94A3B8', fontSize: 12 },
  tripTime: { color: '#64748B', fontSize: 11, marginTop: 2 },
  tripDistanceTag: { backgroundColor: '#1E293B', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  tripDistanceText: { color: '#34D399', fontSize: 12, fontWeight: '800' },
  noTripsText: { color: '#64748B', fontSize: 12, textAlign: 'center', paddingVertical: 12 },
  modalOverlay: { flex: 1, backgroundColor: 'rgba(0,0,0,0.85)', justifyContent: 'flex-end', padding: 20 },
  requestAlertBox: { backgroundColor: '#1E293B', borderRadius: 20, padding: 24, borderWidth: 2, borderColor: '#EF4444' },
  alertHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  emergencyPill: { backgroundColor: '#DC2626', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 6 },
  emergencyPillText: { color: '#FFFFFF', fontSize: 12, fontWeight: '900' },
  alertDistance: { color: '#38BDF8', fontSize: 14, fontWeight: '800' },
  offlineAlertWarning: { backgroundColor: '#78350F', borderRadius: 8, padding: 8, marginBottom: 10 },
  offlineAlertWarningText: { color: '#FEF3C7', fontSize: 11, fontWeight: '800' },
  alertPatientName: { color: '#FFFFFF', fontSize: 22, fontWeight: '900' },
  alertMeta: { color: '#94A3B8', fontSize: 14, marginTop: 4 },
  alertPickupBox: {
    backgroundColor: '#0F172A',
    borderRadius: 10,
    padding: 12,
    marginTop: 14,
    borderWidth: 1,
    borderColor: '#334155'
  },
  alertPickupLabel: { color: '#64748B', fontSize: 10, fontWeight: '800', letterSpacing: 1 },
  alertPickupAddress: { color: '#E2E8F0', fontSize: 13, fontWeight: '600', marginTop: 2 },
  alertAllergyBox: { backgroundColor: '#7F1D1D', borderRadius: 8, padding: 8, marginTop: 10 },
  alertAllergyText: { color: '#FEE2E2', fontSize: 12, fontWeight: '700' },
  actionRow: { flexDirection: 'row', gap: 12, marginTop: 20 },
  rejectBtn: { flex: 1, backgroundColor: '#334155', paddingVertical: 14, borderRadius: 10, alignItems: 'center' },
  rejectBtnText: { color: '#94A3B8', fontSize: 14, fontWeight: '700' },
  acceptBtn: {
    flex: 2,
    backgroundColor: '#059669',
    paddingVertical: 14,
    borderRadius: 10,
    alignItems: 'center',
    shadowColor: '#059669',
    shadowOpacity: 0.5,
    shadowRadius: 10,
    elevation: 8
  },
  acceptBtnText: { color: '#FFFFFF', fontSize: 15, fontWeight: '900', letterSpacing: 0.5 }
});
