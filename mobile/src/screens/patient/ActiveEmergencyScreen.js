import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Alert
} from 'react-native';
import { useEmergency } from '../../context/EmergencyContext';
import callService from '../../services/callService';
import EmergencyMapView from '../../components/EmergencyMapView';

function getTelemetryStatus(timestamp, isNetworkConnected) {
  if (!isNetworkConnected) {
    return { label: 'Network Disconnected', color: '#F87171', isStale: true };
  }
  if (!timestamp) {
    return { label: 'Awaiting telemetry timestamp', color: '#FBBF24', isStale: true };
  }
  const ageSec = Math.max(0, Math.round((Date.now() - new Date(timestamp).getTime()) / 1000));
  if (ageSec <= 25) {
    return { label: `Live • Updated ${ageSec}s ago`, color: '#34D399', isStale: false };
  }
  if (ageSec <= 90) {
    return { label: `Stale telemetry • Last update ${ageSec}s ago`, color: '#FBBF24', isStale: true };
  }
  return { label: `Disconnected • Last update ${Math.round(ageSec / 60)}m ago`, color: '#F87171', isStale: true };
}

export default function ActiveEmergencyScreen({ onBackToDashboard }) {
  const {
    emergencyStatus,
    activeEmergency,
    assignedDriver,
    ambulanceLocation,
    selectedHospital,
    selectedRoute,
    assignedRto,
    rtoClearance,
    isNetworkConnected,
    radiusInfo,
    noDriverYetNotice,
    cancelSOS,
    checkActiveEmergency,
    acknowledgeCompletedEmergency
  } = useEmergency();

  const [, setTick] = useState(0);
  useEffect(() => {
    checkActiveEmergency();
    const id = setInterval(() => setTick((t) => t + 1), 5000);
    return () => clearInterval(id);
  }, [checkActiveEmergency]);

  const isCompleted = emergencyStatus === 'completed';
  const telemetryStatus = getTelemetryStatus(ambulanceLocation?.timestamp, isNetworkConnected);

  const handleCancel = () => {
    if (isCompleted) {
      acknowledgeCompletedEmergency({ startNewSos: false });
      onBackToDashboard();
      return;
    }
    Alert.alert(
      'Cancel Emergency Request?',
      'Are you sure you want to cancel the emergency ambulance request?',
      [
        { text: 'NO, KEEP AMBULANCE', style: 'cancel' },
        {
          text: 'YES, CANCEL',
          style: 'destructive',
          onPress: () => {
            cancelSOS();
            onBackToDashboard();
          }
        }
      ]
    );
  };

  // Status mapping
  const getStatusStep = () => {
    switch (emergencyStatus) {
      case 'searching':
        return 1;
      case 'accepted':
      case 'en_route':
        return 2;
      case 'arrived':
        return 3;
      case 'picked_up':
      case 'hospital_selected':
        return 4;
      case 'completed':
        return 5;
      default:
        return 1;
    }
  };

  const currentStep = getStatusStep();

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity style={styles.backBtn} onPress={onBackToDashboard}>
          <Text style={styles.backBtnText}>← Dashboard</Text>
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Live Ambulance Tracker</Text>
        <View style={[styles.liveTag, isCompleted && styles.completedTag]}>
          <View style={[styles.livePulse, isCompleted && styles.completedPulse]} />
          <Text style={[styles.liveTagText, isCompleted && styles.completedTagText]}>
            {isCompleted ? 'COMPLETED' : 'LIVE'}
          </Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        {/* Completed Terminal Banner */}
        {isCompleted && (
          <View style={styles.completedHeroCard}>
            <Text style={styles.completedHeroTitle}>✅ DESTINATION REACHED — TRIP COMPLETED</Text>
            <Text style={styles.completedHeroSub}>
              {selectedHospital?.name || activeEmergency?.hospital_name
                ? `Arrived safely at ${selectedHospital?.name || activeEmergency?.hospital_name}.`
                : 'Your emergency transport has been marked COMPLETED by the driver.'}
            </Text>
            <TouchableOpacity style={styles.completedBackBtn} onPress={onBackToDashboard}>
              <Text style={styles.completedBackBtnText}>View Completed Status on Dashboard →</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Request ID Banner */}
        <View style={styles.codeCard}>
          <Text style={styles.codeLabel}>EMERGENCY REQUEST ID</Text>
          <Text style={styles.codeText}>{activeEmergency?.requestCode || activeEmergency?.request_code || 'SOS-ACTIVE'}</Text>
          <Text style={styles.codeTime}>
            Initiated: {new Date(activeEmergency?.created_at || Date.now()).toLocaleTimeString()}
          </Text>
        </View>

        {/* Dynamic Progress Timeline */}
        <View style={styles.timelineCard}>
          <Text style={styles.timelineTitle}>DISPATCH TIMELINE</Text>
          <View style={styles.stepContainer}>
            <View style={styles.stepItem}>
              <View style={[styles.stepCircle, currentStep >= 1 && styles.stepCircleActive]}>
                <Text style={styles.stepNumber}>1</Text>
              </View>
              <Text style={[styles.stepLabel, currentStep >= 1 && styles.stepLabelActive]}>
                SOS Dispatched
              </Text>
            </View>

            <View style={[styles.stepLine, currentStep >= 2 && styles.stepLineActive]} />

            <View style={styles.stepItem}>
              <View style={[styles.stepCircle, currentStep >= 2 && styles.stepCircleActive]}>
                <Text style={styles.stepNumber}>2</Text>
              </View>
              <Text style={[styles.stepLabel, currentStep >= 2 && styles.stepLabelActive]}>
                Driver En Route
              </Text>
            </View>

            <View style={[styles.stepLine, currentStep >= 3 && styles.stepLineActive]} />

            <View style={styles.stepItem}>
              <View style={[styles.stepCircle, currentStep >= 3 && styles.stepCircleActive]}>
                <Text style={styles.stepNumber}>3</Text>
              </View>
              <Text style={[styles.stepLabel, currentStep >= 3 && styles.stepLabelActive]}>
                Ambulance Arrived
              </Text>
            </View>

            <View style={[styles.stepLine, currentStep >= 4 && styles.stepLineActive]} />

            <View style={styles.stepItem}>
              <View style={[styles.stepCircle, currentStep >= 4 && styles.stepCircleActive]}>
                <Text style={styles.stepNumber}>4</Text>
              </View>
              <Text style={[styles.stepLabel, currentStep >= 4 && styles.stepLabelActive]}>
                {currentStep >= 5 ? 'Completed' : 'Journey Started'}
              </Text>
            </View>
          </View>
        </View>

        {/* Assigned Ambulance Driver Card */}
        {assignedDriver ? (
          <View style={styles.driverCard}>
            <View style={styles.driverCardHeader}>
              <View style={styles.driverAvatar}>
                <Text style={{ fontSize: 24 }}>🚑</Text>
              </View>
              <View style={{ flex: 1, marginLeft: 12 }}>
                <Text style={styles.driverTitle}>ASSIGNED EMERGENCY UNIT</Text>
                <Text style={styles.driverName}>{assignedDriver.fullName || assignedDriver.full_name || 'Assigned Driver'}</Text>
                <Text style={styles.ambReg}>
                  {assignedDriver.registrationNumber || assignedDriver.registration_number || 'Registration pending'}
                </Text>
                <Text style={styles.ambType}>
                  Type: {assignedDriver.ambulanceType || assignedDriver.ambulance_type || 'Standard Ambulance'}
                </Text>
              </View>
            </View>

            {/* Direct Call Driver Button */}
            {(assignedDriver.phoneNumber || assignedDriver.phone_number) ? (
              <TouchableOpacity
                style={styles.callDriverBtn}
                onPress={() => callService.dial(assignedDriver.phoneNumber || assignedDriver.phone_number)}
              >
                <Text style={styles.callDriverBtnText}>
                  📞 CALL DRIVER ({assignedDriver.phoneNumber || assignedDriver.phone_number})
                </Text>
              </TouchableOpacity>
            ) : (
              <Text style={[styles.ambType, { marginTop: 10, textAlign: 'center' }]}>
                Driver phone number not available
              </Text>
            )}
          </View>
        ) : (
          <View style={styles.searchingCard}>
            <Text style={styles.searchingTitle}>Sent to Server — Waiting for an Ambulance</Text>
            <Text style={styles.searchingSub}>
              Broadcasting your GPS coordinates to verified emergency drivers within a {radiusInfo?.searchRadiusKm || 5} km radius.
            </Text>
            {noDriverYetNotice && (
              <Text style={[styles.searchingSub, { color: '#FDE047', marginTop: 8, fontWeight: '700' }]}>
                {noDriverYetNotice}
              </Text>
            )}
          </View>
        )}

        {/* Live Interactive Tracking Map & Telemetry */}
        <View style={styles.mapCard}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <Text style={styles.mapCardTitle}>LIVE AMBULANCE MAP & ROUTE</Text>
            <Text style={{ color: telemetryStatus.color, fontSize: 11, fontWeight: '800' }}>
              ● {telemetryStatus.label}
            </Text>
          </View>

          <EmergencyMapView
            pickup={{
              latitude: activeEmergency?.pickup_latitude || activeEmergency?.pickupLatitude,
              longitude: activeEmergency?.pickup_longitude || activeEmergency?.pickupLongitude
            }}
            ambulance={ambulanceLocation}
            hospital={selectedHospital}
            route={selectedRoute}
            height={230}
          />

          <View style={{ marginTop: 10 }}>
            <Text style={styles.markerCoords}>
              📍 Pickup: {activeEmergency?.pickup_latitude
                ? `${parseFloat(activeEmergency.pickup_latitude).toFixed(4)}, ${parseFloat(activeEmergency.pickup_longitude).toFixed(4)}`
                : 'Coordinates Transmitted'}
            </Text>
            <Text style={styles.markerCoords}>
              🚑 Ambulance: {ambulanceLocation
                ? `${ambulanceLocation.latitude.toFixed(4)}, ${ambulanceLocation.longitude.toFixed(4)}`
                : assignedDriver
                ? 'Acquiring live telemetry...'
                : 'Awaiting driver acceptance'}
            </Text>
            {selectedRoute && (
              <Text style={{ color: '#38BDF8', fontSize: 12, fontWeight: '700', marginTop: 4 }}>
                {selectedRoute.isRoadRoute ? '🛣️ Route' : '📐 Distance Ref'}: {selectedRoute.distanceKm ?? 'N/A'} km
                {selectedRoute.etaMinutes ? ` • ETA ~${selectedRoute.etaMinutes} mins` : ''}
                {selectedRoute.isTrafficAware ? ' (Live Traffic)' : ''}
              </Text>
            )}
          </View>
        </View>

        {/* Selected Destination Hospital & RTO Coordination */}
        {selectedHospital && (
          <View style={styles.hospitalCard}>
            <Text style={styles.hospitalHeading}>
              DESTINATION HOSPITAL {selectedHospital.is_verified === false || selectedHospital.is_verified === 0 ? '(UNVERIFIED DIRECTORY)' : '(VERIFIED)'}
            </Text>
            <Text style={styles.hospitalName}>{selectedHospital.name}</Text>
            <Text style={styles.hospitalAddress}>{selectedHospital.address}</Text>
            {selectedHospital.trauma_level && (
              <Text style={styles.hospitalDetails}>
                Trauma: {selectedHospital.trauma_level} • ICU: {selectedHospital.has_icu ? 'Available' : 'No'} • Cardiac: {selectedHospital.has_cardiac ? 'Ready' : 'No'}
              </Text>
            )}
            {assignedRto && (
              <Text style={{ color: '#FDE047', fontSize: 12, fontWeight: '700', marginTop: 6 }}>
                🚦 Assigned RTO: {assignedRto.rtoCode} — {assignedRto.officeName} ({String(rtoClearance?.clearanceStatus || 'received').toUpperCase()})
              </Text>
            )}
            {rtoClearance?.actionNotes && (
              <Text style={{ color: '#CBD5E1', fontSize: 11, marginTop: 3 }}>
                RTO Official Update: {rtoClearance.actionNotes}
              </Text>
            )}
          </View>
        )}

        {/* Emergency Helpline Fallback */}
        <View style={styles.fallbackRow}>
          <TouchableOpacity
            style={styles.emergency108Btn}
            onPress={() => callService.dialAmbulance108()}
          >
            <Text style={styles.emergency108Text}>📞 CALL 108 AMBULANCE</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.cancelBtn}
            onPress={handleCancel}
          >
            <Text style={[styles.cancelBtnText, isCompleted && { color: '#34D399' }]}>
              {isCompleted ? '✓ Reset to SOS' : '✕ Cancel SOS'}
            </Text>
          </TouchableOpacity>
        </View>
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0A0F1D'
  },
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
  backBtn: {
    paddingVertical: 6,
    paddingHorizontal: 10,
    backgroundColor: '#1F2937',
    borderRadius: 8
  },
  backBtnText: {
    color: '#38BDF8',
    fontSize: 12,
    fontWeight: '700'
  },
  headerTitle: {
    color: '#F9FAFB',
    fontSize: 16,
    fontWeight: '800'
  },
  liveTag: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#7F1D1D',
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 12
  },
  livePulse: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: '#EF4444',
    marginRight: 6
  },
  liveTagText: {
    color: '#FEE2E2',
    fontSize: 10,
    fontWeight: '900'
  },
  completedTag: {
    backgroundColor: '#065F46'
  },
  completedPulse: {
    backgroundColor: '#34D399'
  },
  completedTagText: {
    color: '#ECFDF5'
  },
  completedHeroCard: {
    backgroundColor: '#064E3B',
    borderWidth: 2,
    borderColor: '#10B981',
    borderRadius: 14,
    padding: 16,
    marginBottom: 16
  },
  completedHeroTitle: {
    color: '#ECFDF5',
    fontSize: 13,
    fontWeight: '900',
    letterSpacing: 0.8
  },
  completedHeroSub: {
    color: '#D1FAE5',
    fontSize: 12,
    marginTop: 4,
    lineHeight: 17
  },
  completedBackBtn: {
    marginTop: 12,
    backgroundColor: '#DC2626',
    paddingVertical: 10,
    borderRadius: 8,
    alignItems: 'center'
  },
  completedBackBtnText: {
    color: '#FFFFFF',
    fontWeight: '800',
    fontSize: 12
  },
  scrollContent: {
    padding: 20,
    paddingBottom: 40
  },
  codeCard: {
    backgroundColor: '#1E293B',
    borderRadius: 12,
    padding: 16,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#334155',
    marginBottom: 16
  },
  codeLabel: {
    color: '#94A3B8',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 1
  },
  codeText: {
    color: '#F8FAFC',
    fontSize: 26,
    fontWeight: '900',
    letterSpacing: 2,
    marginVertical: 4
  },
  codeTime: {
    color: '#64748B',
    fontSize: 11
  },
  timelineCard: {
    backgroundColor: '#1E293B',
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    borderColor: '#334155',
    marginBottom: 16
  },
  timelineTitle: {
    color: '#94A3B8',
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1,
    marginBottom: 14
  },
  stepContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between'
  },
  stepItem: {
    alignItems: 'center',
    width: 65
  },
  stepCircle: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#334155',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 6
  },
  stepCircleActive: {
    backgroundColor: '#059669'
  },
  stepNumber: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '800'
  },
  stepLabel: {
    color: '#64748B',
    fontSize: 10,
    fontWeight: '600',
    textAlign: 'center'
  },
  stepLabelActive: {
    color: '#10B981',
    fontWeight: '700'
  },
  stepLine: {
    flex: 1,
    height: 2,
    backgroundColor: '#334155',
    marginBottom: 20
  },
  stepLineActive: {
    backgroundColor: '#059669'
  },
  driverCard: {
    backgroundColor: '#132A1E',
    borderWidth: 1.5,
    borderColor: '#059669',
    borderRadius: 14,
    padding: 16,
    marginBottom: 16
  },
  driverCardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 14
  },
  driverAvatar: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: '#059669',
    alignItems: 'center',
    justifyContent: 'center'
  },
  driverTitle: {
    color: '#34D399',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 1
  },
  driverName: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '800'
  },
  ambReg: {
    color: '#A7F3D0',
    fontSize: 14,
    fontWeight: '700'
  },
  ambType: {
    color: '#D1FAE5',
    fontSize: 11,
    marginTop: 2
  },
  callDriverBtn: {
    backgroundColor: '#059669',
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center'
  },
  callDriverBtnText: {
    color: '#FFFFFF',
    fontWeight: '800',
    fontSize: 13,
    letterSpacing: 0.5
  },
  searchingCard: {
    backgroundColor: '#312E81',
    borderRadius: 14,
    padding: 18,
    borderWidth: 1,
    borderColor: '#4338CA',
    alignItems: 'center',
    marginBottom: 16
  },
  searchingTitle: {
    color: '#E0E7FF',
    fontSize: 16,
    fontWeight: '800',
    marginBottom: 6
  },
  searchingSub: {
    color: '#C7D2FE',
    fontSize: 12,
    textAlign: 'center'
  },
  mapCard: {
    backgroundColor: '#1E293B',
    borderRadius: 14,
    padding: 16,
    borderWidth: 1,
    borderColor: '#334155',
    marginBottom: 16
  },
  mapCardTitle: {
    color: '#94A3B8',
    fontSize: 11,
    fontWeight: '800',
    letterSpacing: 1,
    marginBottom: 12
  },
  radarBox: {
    backgroundColor: '#0F172A',
    borderRadius: 10,
    padding: 14,
    borderWidth: 1,
    borderColor: '#334155'
  },
  patientMarker: {
    backgroundColor: '#1E293B',
    padding: 10,
    borderRadius: 8,
    marginBottom: 8
  },
  ambulanceMarker: {
    backgroundColor: '#1E293B',
    padding: 10,
    borderRadius: 8,
    marginTop: 8
  },
  markerText: {
    color: '#F8FAFC',
    fontSize: 13,
    fontWeight: '700'
  },
  markerCoords: {
    color: '#94A3B8',
    fontSize: 11,
    marginTop: 2
  },
  connectionRouteLine: {
    width: 2,
    height: 24,
    backgroundColor: '#38BDF8',
    marginLeft: 15
  },
  hospitalCard: {
    backgroundColor: '#1E293B',
    borderWidth: 1.5,
    borderColor: '#38BDF8',
    borderRadius: 12,
    padding: 14,
    marginBottom: 16
  },
  hospitalHeading: {
    color: '#38BDF8',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 1,
    marginBottom: 4
  },
  hospitalName: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '800'
  },
  hospitalAddress: {
    color: '#CBD5E1',
    fontSize: 12,
    marginTop: 2
  },
  hospitalDetails: {
    color: '#94A3B8',
    fontSize: 11,
    marginTop: 4
  },
  fallbackRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 10
  },
  emergency108Btn: {
    flex: 2,
    backgroundColor: '#DC2626',
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center'
  },
  emergency108Text: {
    color: '#FFFFFF',
    fontWeight: '800',
    fontSize: 13
  },
  cancelBtn: {
    flex: 1,
    backgroundColor: '#334155',
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center'
  },
  cancelBtnText: {
    color: '#F87171',
    fontWeight: '700',
    fontSize: 13
  }
});
