import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Alert,
  ActivityIndicator,
  Animated
} from 'react-native';
import { useAuth } from '../../context/AuthContext';
import { useEmergency } from '../../context/EmergencyContext';
import locationService from '../../services/locationService';
import callService from '../../services/callService';
import localDb from '../../database/sqlite';
import { getPatientSosButtonPresentation, isActiveServerEmergencyStatus } from '../../utils/sosStatus';

export default function PatientDashboardScreen({
  onNavigateActiveEmergency,
  onNavigateMedicalProfile,
  onNavigateAccount
}) {
  const { user } = useAuth();
  const {
    emergencyStatus,
    activeEmergency,
    assignedDriver,
    ambulanceLocation,
    selectedHospital,
    triggerSOS,
    acknowledgeCompletedEmergency,
    checkActiveEmergency,
    retrySyncPendingSOS,
    confirmStaleQueuedSOS,
    dismissStaleQueuedSOS,
    isSubmittingSOS,
    queuedSOSItem,
    staleQueueItem,
    lastSyncError,
    staleNotice,
    clearStaleNotice,
    isNetworkConnected,
    radiusInfo,
    noDriverYetNotice
  } = useEmergency();

  const [currentCoords, setCurrentCoords] = useState(null);
  const [gpsLoading, setGpsLoading] = useState(false);
  const [cachedProfile, setCachedProfile] = useState(null);
  const [pulseAnim] = useState(new Animated.Value(1));

  useEffect(() => {
    checkActiveEmergency();
  }, [checkActiveEmergency]);

  useEffect(() => {
    const anim = Animated.loop(
      Animated.sequence([
        Animated.timing(pulseAnim, {
          toValue: 1.05,
          duration: 1000,
          useNativeDriver: true
        }),
        Animated.timing(pulseAnim, {
          toValue: 1,
          duration: 1000,
          useNativeDriver: true
        })
      ])
    );
    anim.start();
    return () => anim.stop();
  }, [pulseAnim]);

  useEffect(() => {
    refreshGps();
    localDb.getCachedPatientProfile().then((cached) => {
      if (cached) setCachedProfile(cached);
    });
  }, []);

  const refreshGps = async () => {
    setGpsLoading(true);
    try {
      const loc = await locationService.getCurrentLocation();
      setCurrentCoords(loc);
    } catch (e) {
      console.log('GPS status check:', e.message);
    } finally {
      setGpsLoading(false);
    }
  };

  const hospitalDisplayName = selectedHospital?.name || activeEmergency?.hospital_name || null;
  const sosPresentation = getPatientSosButtonPresentation({
    emergencyStatus,
    isSubmittingSOS,
    hasLiveTelemetry: !!(ambulanceLocation?.latitude && ambulanceLocation?.longitude),
    radiusInfo,
    hospitalName: hospitalDisplayName,
    noDriverYetNotice
  });

  const handleSOSPress = () => {
    if (sosPresentation.action === 'completed_options') {
      Alert.alert(
        'Emergency Trip Completed',
        `Your trip${hospitalDisplayName ? ` to ${hospitalDisplayName}` : ''} is marked COMPLETED.\n\nWould you like to reset the SOS button to ready or send a new emergency request?`,
        [
          { text: 'Keep Completed', style: 'cancel' },
          {
            text: 'Reset to SOS Ready',
            onPress: () => {
              acknowledgeCompletedEmergency({ startNewSos: false });
            }
          },
          {
            text: 'Send New SOS',
            style: 'destructive',
            onPress: () => {
              acknowledgeCompletedEmergency({ startNewSos: true });
            }
          }
        ]
      );
      return;
    }

    Alert.alert(
      '🚨 CONFIRM EMERGENCY SOS',
      'An ambulance will be dispatched to your current location immediately.\n\nAre you in an emergency?',
      [
        { text: 'CANCEL', style: 'cancel' },
        {
          text: 'DISPATCH AMBULANCE',
          style: 'destructive',
          onPress: () => {
            triggerSOS();
          }
        }
      ]
    );
  };

  const profile = user?.profile || {};
  const displayName = profile.full_name || cachedProfile?.full_name || user?.email || 'Patient';
  const bloodGroup = profile.blood_group || cachedProfile?.blood_group || 'Not set';
  const age = profile.age || cachedProfile?.age;
  const gender = profile.gender || cachedProfile?.gender || '';
  const allergies = profile.medical?.allergies || cachedProfile?.medical_allergies || 'None recorded';
  const contacts = profile?.emergencyContacts || profile?.contacts || cachedProfile?.emergencyContacts || [];

  const isButtonInteractive = !isSubmittingSOS && !sosPresentation.disabled;
  const toneStyleMap = {
    red: styles.sosButtonRed,
    red_completed: styles.sosButtonCompleted,
    grey: styles.sosButtonDisabled,
    assigned: styles.sosButtonAssigned,
    en_route: styles.sosButtonEnRoute,
    arrived: styles.sosButtonArrived,
    journey_started: styles.sosButtonJourney
  };
  const activeToneStyle = toneStyleMap[sosPresentation.tone] || styles.sosButtonDisabled;
  const labelFontSize =
    sosPresentation.label === 'SOS'
      ? 48
      : sosPresentation.label === 'COMPLETED'
      ? 24
      : sosPresentation.label.length > 12
      ? 18
      : 21;

  return (
    <View style={styles.container}>
      {/* Top App Bar */}
      <View style={styles.topBar}>
        <View>
          <Text style={styles.welcomeText}>Emergency Patient Module</Text>
          <Text style={styles.patientName}>{displayName}</Text>
        </View>

        <View style={styles.topBarActions}>
          <TouchableOpacity style={styles.profileBtn} onPress={onNavigateMedicalProfile}>
            <Text style={styles.profileBtnText}>📋 Medical Card</Text>
          </TouchableOpacity>

          <TouchableOpacity style={styles.logoutBtn} onPress={onNavigateAccount}>
            <Text style={styles.logoutBtnText}>👤 Account</Text>
          </TouchableOpacity>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        {/* Network & GPS Status Banner */}
        <View style={styles.gpsBanner}>
          <View style={styles.gpsInfo}>
            <View style={[styles.gpsDot, currentCoords && styles.gpsDotActive]} />
            <Text style={styles.gpsText}>
              {currentCoords
                ? `GPS Active: ${currentCoords.latitude.toFixed(4)}, ${currentCoords.longitude.toFixed(4)} (±${Math.round(currentCoords.accuracy || 10)}m)`
                : 'Acquiring high-accuracy GPS... (Saved address ready as fallback)'}
            </Text>
          </View>
          <View style={styles.netRow}>
            <Text style={[styles.netBadge, !isNetworkConnected && styles.netBadgeOffline]}>
              {isNetworkConnected ? 'ONLINE' : 'OFFLINE'}
            </Text>
            <TouchableOpacity onPress={refreshGps} disabled={gpsLoading}>
              <Text style={styles.gpsRefresh}>{gpsLoading ? '...' : '↻'}</Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* Expired Stale Offline Notice */}
        {staleNotice && (
          <View style={styles.noticeBanner}>
            <Text style={styles.noticeText}>ℹ️ {staleNotice}</Text>
            <TouchableOpacity onPress={clearStaleNotice}>
              <Text style={styles.noticeDismiss}>Dismiss</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* QUEUED OFFLINE STATUS BANNER (Never falsely claims SOS was sent) */}
        {emergencyStatus === 'queued_offline' && (
          <View style={styles.offlineQueueBanner}>
            <Text style={styles.offlineQueueTitle}>⏳ SAVED ON THIS DEVICE — WAITING FOR INTERNET</Text>
            <Text style={styles.offlineQueueSub}>
              Not yet sent to ambulance dispatch server. Will transmit automatically as soon as internet returns.
              {queuedSOSItem?.original_created_at
                ? `\nCaptured at: ${new Date(queuedSOSItem.original_created_at).toLocaleTimeString()}`
                : ''}
            </Text>
            <View style={styles.offlineActionRow}>
              <TouchableOpacity style={styles.callNowSmallBtn} onPress={() => callService.dialAmbulance108()}>
                <Text style={styles.callNowSmallText}>📞 Call 108 Now</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.retrySyncBtn} onPress={retrySyncPendingSOS}>
                <Text style={styles.retrySyncText}>↻ Retry Sync</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* FAILED SYNCHRONIZATION BANNER */}
        {emergencyStatus === 'sync_failed' && (
          <View style={styles.syncFailedBanner}>
            <Text style={styles.syncFailedTitle}>⚠️ FAILED TO SYNCHRONIZE — CALL 108 OR 112</Text>
            <Text style={styles.syncFailedSub}>
              Could not confirm delivery with the server{lastSyncError ? ` (${lastSyncError})` : ''}. Your request remains saved locally.
            </Text>
            <View style={styles.offlineActionRow}>
              <TouchableOpacity style={styles.callNowSmallBtn} onPress={() => callService.dialAmbulance108()}>
                <Text style={styles.callNowSmallText}>📞 Call 108</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.callNowSmallBtn, { backgroundColor: '#2563EB' }]} onPress={() => callService.dialNational112()}>
                <Text style={styles.callNowSmallText}>📞 Call 112</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.retrySyncBtn} onPress={retrySyncPendingSOS}>
                <Text style={styles.retrySyncText}>↻ Retry</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* STALE OFFLINE SOS CONFIRMATION POLICY PROMPT */}
        {emergencyStatus === 'stale_confirmation' && staleQueueItem && (
          <View style={styles.staleConfirmBanner}>
            <Text style={styles.staleConfirmTitle}>⚠️ STALE OFFLINE SOS DETECTED</Text>
            <Text style={styles.staleConfirmSub}>
              An offline SOS saved at{' '}
              {new Date(staleQueueItem.original_created_at || staleQueueItem.created_at).toLocaleTimeString()}{' '}
              was not dispatched yet because the location may now be outdated.
            </Text>
            <View style={styles.staleBtnStack}>
              <TouchableOpacity
                style={styles.staleFreshBtn}
                onPress={() => confirmStaleQueuedSOS(true)}
              >
                <Text style={styles.staleBtnText}>📍 Send SOS with Current GPS Instead</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.staleOldBtn}
                onPress={() => confirmStaleQueuedSOS(false)}
              >
                <Text style={styles.staleBtnText}>Send Queued Offline Location Anyway</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.staleDismissBtn} onPress={dismissStaleQueuedSOS}>
                <Text style={styles.staleDismissText}>Cancel / Dismiss Old Request</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* TERMINAL COMPLETED SUMMARY BANNER */}
        {emergencyStatus === 'completed' && (
          <View style={styles.completedBanner}>
            <View style={styles.activeEmergencyHeader}>
              <View style={styles.completedBeacon}>
                <Text style={{ fontSize: 16 }}>✅</Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.completedBannerTitle}>EMERGENCY TRIP COMPLETED</Text>
                <Text style={styles.completedBannerSub}>
                  {hospitalDisplayName
                    ? `Arrived safely at ${hospitalDisplayName}.`
                    : 'Driver confirmed arrival at destination hospital.'}
                  {assignedDriver?.fullName ? ` Driver: ${assignedDriver.fullName}.` : ''}
                </Text>
              </View>
              <TouchableOpacity
                style={styles.resetCompletedBtn}
                onPress={() => acknowledgeCompletedEmergency({ startNewSos: false })}
              >
                <Text style={styles.resetCompletedBtnText}>Reset SOS</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* ACTIVE CONFIRMED SERVER EMERGENCY TRACKER */}
        {isActiveServerEmergencyStatus(emergencyStatus) && (
          <TouchableOpacity
            style={styles.activeEmergencyBanner}
            onPress={onNavigateActiveEmergency}
          >
            <View style={styles.activeEmergencyHeader}>
              <View style={styles.blinkingBeacon}>
                <Text style={{ fontSize: 16 }}>🚨</Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.activeEmergencyTitle}>ACTIVE EMERGENCY DISPATCH</Text>
                <Text style={styles.activeEmergencySub}>
                  <Text style={styles.statusHighlight}>{sosPresentation.statusCaption}</Text>
                </Text>
                {noDriverYetNotice && (
                  <Text style={styles.noDriverNoticeText}>{noDriverYetNotice}</Text>
                )}
              </View>
              <Text style={styles.openTrackerArrow}>View →</Text>
            </View>
          </TouchableOpacity>
        )}

        {/* 1-TAP SOS BUTTON WITH SYNCHRONIZED LIFECYCLE STATUS */}
        <View style={styles.sosContainer}>
          <Text
            style={[
              styles.sosInstruction,
              !sosPresentation.isRed && styles.sosInstructionMuted
            ]}
          >
            {sosPresentation.instruction}
          </Text>

          <Animated.View style={{ transform: [{ scale: emergencyStatus === 'idle' ? pulseAnim : 1 }] }}>
            <TouchableOpacity
              style={[styles.sosButton, activeToneStyle]}
              onPress={handleSOSPress}
              disabled={!isButtonInteractive}
              activeOpacity={0.8}
              accessibilityLabel={`SOS status: ${sosPresentation.label}`}
            >
              {isSubmittingSOS ? (
                <View style={styles.sosButtonInner}>
                  <ActivityIndicator size="large" color="#FFFFFF" />
                  <Text style={[styles.sosButtonText, { fontSize: 20, letterSpacing: 1, marginTop: 8 }]}>
                    {sosPresentation.label}
                  </Text>
                  <Text style={styles.sosSubtext}>{sosPresentation.sublabel}</Text>
                </View>
              ) : (
                <View style={styles.sosButtonInner}>
                  <Text style={styles.sosIcon}>{sosPresentation.icon}</Text>
                  <Text
                    style={[
                      styles.sosButtonText,
                      {
                        fontSize: labelFontSize,
                        letterSpacing: sosPresentation.label === 'SOS' ? 4 : 1.2
                      }
                    ]}
                  >
                    {sosPresentation.label}
                  </Text>
                  <Text style={styles.sosSubtext}>{sosPresentation.sublabel}</Text>
                </View>
              )}
            </TouchableOpacity>
          </Animated.View>

          <Text style={styles.zeroInputNote}>{sosPresentation.statusCaption}</Text>
        </View>

        {/* Direct Emergency Telephone Helplines */}
        <View style={styles.helplineSection}>
          <Text style={styles.sectionTitle}>DIRECT EMERGENCY HOTLINES</Text>
          <View style={styles.helplineRow}>
            <TouchableOpacity
              style={[styles.helplineBtn, { backgroundColor: '#DC2626' }]}
              onPress={() => callService.dialAmbulance108()}
            >
              <Text style={styles.helplineIcon}>🚑</Text>
              <Text style={styles.helplineNumber}>108</Text>
              <Text style={styles.helplineLabel}>Ambulance</Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[styles.helplineBtn, { backgroundColor: '#2563EB' }]}
              onPress={() => callService.dialNational112()}
            >
              <Text style={styles.helplineIcon}>🛡️</Text>
              <Text style={styles.helplineNumber}>112</Text>
              <Text style={styles.helplineLabel}>National SOS</Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* Emergency Medical Summary & Contacts Card */}
        <View style={styles.infoCard}>
          <View style={styles.cardHeaderRow}>
            <Text style={styles.cardHeading}>Patient Emergency Information</Text>
            <View style={styles.bloodTag}>
              <Text style={styles.bloodTagText}>Blood: {bloodGroup}</Text>
            </View>
          </View>

          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Age & Gender:</Text>
            <Text style={styles.infoValue}>
              {age ? `${age} yrs` : 'N/A'}{gender ? `, ${gender}` : ''}
            </Text>
          </View>

          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Allergies:</Text>
            <Text style={[styles.infoValue, { color: '#F87171' }]}>
              {allergies}
            </Text>
          </View>

          <View style={styles.infoRow}>
            <Text style={styles.infoLabel}>Saved Address:</Text>
            <Text style={styles.infoValue}>
              {profile.address
                ? [profile.address.house_flat, profile.address.street, profile.address.city].filter(Boolean).join(', ')
                : [profile.house_flat, profile.street, profile.city].filter(Boolean).join(', ') ||
                  cachedProfile?.permanent_address ||
                  'No saved address on file'}
            </Text>
          </View>

          <View style={styles.contactsSubSection}>
            <Text style={styles.subHeading}>Emergency Contacts</Text>
            {contacts.length > 0 ? (
              contacts.map((c, i) => (
                <View key={i} style={styles.contactItem}>
                  <View>
                    <Text style={styles.contactName}>{c.full_name} ({c.relationship})</Text>
                    <Text style={styles.contactPhone}>{c.phone_number}</Text>
                  </View>
                  <TouchableOpacity
                    style={styles.callContactBtn}
                    onPress={() => callService.dial(c.phone_number)}
                  >
                    <Text style={styles.callContactBtnText}>📞 Call</Text>
                  </TouchableOpacity>
                </View>
              ))
            ) : (
              <Text style={{ color: '#94A3B8', fontSize: 12 }}>No emergency contacts loaded.</Text>
            )}
          </View>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0A0F1D' },
  topBar: {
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
  welcomeText: { color: '#9CA3AF', fontSize: 11, fontWeight: '700', letterSpacing: 1 },
  patientName: { color: '#F9FAFB', fontSize: 18, fontWeight: '800' },
  topBarActions: { flexDirection: 'row', gap: 8 },
  profileBtn: { backgroundColor: '#1F2937', paddingVertical: 6, paddingHorizontal: 10, borderRadius: 8 },
  profileBtnText: { color: '#38BDF8', fontSize: 12, fontWeight: '700' },
  logoutBtn: { backgroundColor: '#374151', paddingVertical: 6, paddingHorizontal: 10, borderRadius: 8 },
  logoutBtnText: { color: '#E5E7EB', fontSize: 12, fontWeight: '600' },
  scrollContent: { padding: 20, paddingBottom: 40 },
  gpsBanner: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#131D31',
    borderWidth: 1,
    borderColor: '#1E293B',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8,
    marginBottom: 14
  },
  gpsInfo: { flexDirection: 'row', alignItems: 'center', flex: 1 },
  gpsDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#EAB308', marginRight: 8 },
  gpsDotActive: { backgroundColor: '#22C55E' },
  gpsText: { color: '#94A3B8', fontSize: 11, fontWeight: '600', flex: 1 },
  netRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginLeft: 8 },
  netBadge: {
    color: '#34D399',
    fontSize: 9,
    fontWeight: '900',
    backgroundColor: '#064E3B',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4
  },
  netBadgeOffline: { color: '#FDE047', backgroundColor: '#78350F' },
  gpsRefresh: { color: '#38BDF8', fontSize: 14, fontWeight: '700' },
  noticeBanner: {
    backgroundColor: '#1E293B',
    borderWidth: 1,
    borderColor: '#38BDF8',
    borderRadius: 10,
    padding: 12,
    marginBottom: 14,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center'
  },
  noticeText: { color: '#E2E8F0', fontSize: 12, flex: 1, marginRight: 8 },
  noticeDismiss: { color: '#38BDF8', fontWeight: '800', fontSize: 12 },
  offlineQueueBanner: {
    backgroundColor: '#78350F',
    borderWidth: 1.5,
    borderColor: '#F59E0B',
    borderRadius: 12,
    padding: 14,
    marginBottom: 18
  },
  offlineQueueTitle: { color: '#FEF3C7', fontSize: 12, fontWeight: '900', letterSpacing: 0.5 },
  offlineQueueSub: { color: '#FDE68A', fontSize: 12, marginTop: 4, lineHeight: 17 },
  syncFailedBanner: {
    backgroundColor: '#7F1D1D',
    borderWidth: 1.5,
    borderColor: '#EF4444',
    borderRadius: 12,
    padding: 14,
    marginBottom: 18
  },
  syncFailedTitle: { color: '#FEE2E2', fontSize: 12, fontWeight: '900', letterSpacing: 0.5 },
  syncFailedSub: { color: '#FECACA', fontSize: 12, marginTop: 4, lineHeight: 17 },
  offlineActionRow: { flexDirection: 'row', gap: 8, marginTop: 10 },
  callNowSmallBtn: { backgroundColor: '#DC2626', paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8 },
  callNowSmallText: { color: '#FFFFFF', fontSize: 12, fontWeight: '800' },
  retrySyncBtn: { backgroundColor: '#1E293B', paddingVertical: 8, paddingHorizontal: 12, borderRadius: 8 },
  retrySyncText: { color: '#38BDF8', fontSize: 12, fontWeight: '800' },
  staleConfirmBanner: {
    backgroundColor: '#312E81',
    borderWidth: 1.5,
    borderColor: '#818CF8',
    borderRadius: 12,
    padding: 14,
    marginBottom: 18
  },
  staleConfirmTitle: { color: '#E0E7FF', fontSize: 13, fontWeight: '900' },
  staleConfirmSub: { color: '#C7D2FE', fontSize: 12, marginTop: 4, lineHeight: 17 },
  staleBtnStack: { marginTop: 12, gap: 8 },
  staleFreshBtn: { backgroundColor: '#059669', paddingVertical: 10, borderRadius: 8, alignItems: 'center' },
  staleOldBtn: { backgroundColor: '#D97706', paddingVertical: 10, borderRadius: 8, alignItems: 'center' },
  staleBtnText: { color: '#FFFFFF', fontSize: 12, fontWeight: '800' },
  staleDismissBtn: { paddingVertical: 6, alignItems: 'center' },
  staleDismissText: { color: '#CBD5E1', fontSize: 12, fontWeight: '700' },
  activeEmergencyBanner: {
    backgroundColor: '#7F1D1D',
    borderWidth: 2,
    borderColor: '#EF4444',
    borderRadius: 12,
    padding: 14,
    marginBottom: 20
  },
  completedBanner: {
    backgroundColor: '#064E3B',
    borderWidth: 2,
    borderColor: '#10B981',
    borderRadius: 12,
    padding: 14,
    marginBottom: 20
  },
  completedBeacon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#059669',
    alignItems: 'center',
    justifyContent: 'center'
  },
  completedBannerTitle: { color: '#ECFDF5', fontSize: 12, fontWeight: '900', letterSpacing: 1 },
  completedBannerSub: { color: '#D1FAE5', fontSize: 12, marginTop: 2 },
  resetCompletedBtn: {
    backgroundColor: '#1E293B',
    paddingVertical: 7,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#34D399'
  },
  resetCompletedBtnText: { color: '#34D399', fontSize: 11, fontWeight: '800' },
  activeEmergencyHeader: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  blinkingBeacon: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: '#991B1B',
    alignItems: 'center',
    justifyContent: 'center'
  },
  activeEmergencyTitle: { color: '#FEE2E2', fontSize: 12, fontWeight: '900', letterSpacing: 1 },
  activeEmergencySub: { color: '#FFFFFF', fontSize: 13, marginTop: 2 },
  statusHighlight: { color: '#FDE047', fontWeight: '800' },
  noDriverNoticeText: { color: '#FECACA', fontSize: 11, marginTop: 4 },
  openTrackerArrow: { color: '#FFFFFF', fontWeight: '800', fontSize: 14 },
  sosContainer: { alignItems: 'center', marginVertical: 15 },
  sosInstruction: { color: '#EF4444', fontWeight: '900', fontSize: 13, letterSpacing: 1.5, marginBottom: 16, textAlign: 'center' },
  sosInstructionMuted: { color: '#94A3B8' },
  sosButton: {
    width: 220,
    height: 220,
    borderRadius: 110,
    backgroundColor: '#DC2626',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 8,
    borderColor: '#991B1B',
    paddingHorizontal: 12,
    shadowColor: '#DC2626',
    shadowOffset: { width: 0, height: 10 },
    shadowOpacity: 0.6,
    shadowRadius: 20,
    elevation: 16
  },
  sosButtonRed: { backgroundColor: '#DC2626', borderColor: '#991B1B', shadowColor: '#DC2626', shadowOpacity: 0.6 },
  sosButtonCompleted: { backgroundColor: '#DC2626', borderColor: '#FCA5A5', shadowColor: '#DC2626', shadowOpacity: 0.7 },
  sosButtonDisabled: { backgroundColor: '#4B5563', borderColor: '#374151', shadowOpacity: 0, elevation: 4 },
  sosButtonAssigned: { backgroundColor: '#1E3A8A', borderColor: '#3B82F6', shadowColor: '#2563EB', shadowOpacity: 0.3, elevation: 8 },
  sosButtonEnRoute: { backgroundColor: '#0369A1', borderColor: '#38BDF8', shadowColor: '#0284C7', shadowOpacity: 0.35, elevation: 8 },
  sosButtonArrived: { backgroundColor: '#B45309', borderColor: '#F59E0B', shadowColor: '#D97706', shadowOpacity: 0.35, elevation: 8 },
  sosButtonJourney: { backgroundColor: '#047857', borderColor: '#10B981', shadowColor: '#059669', shadowOpacity: 0.35, elevation: 8 },
  sosButtonInner: { alignItems: 'center', paddingHorizontal: 8 },
  sosIcon: { fontSize: 32, marginBottom: 4 },
  sosButtonText: { color: '#FFFFFF', fontSize: 48, fontWeight: '900', letterSpacing: 4, textAlign: 'center' },
  sosSubtext: { color: '#FEE2E2', fontSize: 11, fontWeight: '800', letterSpacing: 0.6, marginTop: 4, textAlign: 'center' },
  zeroInputNote: { color: '#CBD5E1', fontSize: 12, fontWeight: '600', marginTop: 18, textAlign: 'center', paddingHorizontal: 12 },
  helplineSection: { marginTop: 15, marginBottom: 20 },
  sectionTitle: { color: '#94A3B8', fontSize: 11, fontWeight: '800', letterSpacing: 1, marginBottom: 10 },
  helplineRow: { flexDirection: 'row', gap: 12 },
  helplineBtn: { flex: 1, borderRadius: 12, paddingVertical: 14, alignItems: 'center', justifyContent: 'center' },
  helplineIcon: { fontSize: 22, marginBottom: 2 },
  helplineNumber: { color: '#FFFFFF', fontSize: 24, fontWeight: '900', letterSpacing: 1 },
  helplineLabel: { color: '#FFFFFF', fontSize: 11, fontWeight: '700', opacity: 0.9 },
  infoCard: { backgroundColor: '#1E293B', borderRadius: 16, padding: 18, borderWidth: 1, borderColor: '#334155' },
  cardHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  cardHeading: { color: '#F8FAFC', fontSize: 15, fontWeight: '700' },
  bloodTag: { backgroundColor: '#DC2626', paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6 },
  bloodTagText: { color: '#FFFFFF', fontSize: 12, fontWeight: '800' },
  infoRow: { flexDirection: 'row', marginBottom: 6 },
  infoLabel: { color: '#94A3B8', fontSize: 13, width: 105, fontWeight: '600' },
  infoValue: { color: '#E2E8F0', fontSize: 13, flex: 1, fontWeight: '600' },
  contactsSubSection: { marginTop: 14, borderTopWidth: 1, borderTopColor: '#334155', paddingTop: 12 },
  subHeading: { color: '#94A3B8', fontSize: 12, fontWeight: '700', marginBottom: 8 },
  contactItem: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#0F172A',
    padding: 10,
    borderRadius: 8,
    marginBottom: 6
  },
  contactName: { color: '#F8FAFC', fontSize: 13, fontWeight: '700' },
  contactPhone: { color: '#94A3B8', fontSize: 12 },
  callContactBtn: { backgroundColor: '#059669', paddingVertical: 6, paddingHorizontal: 12, borderRadius: 6 },
  callContactBtnText: { color: '#FFFFFF', fontWeight: '700', fontSize: 12 }
});
