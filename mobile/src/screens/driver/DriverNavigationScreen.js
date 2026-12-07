import React, { useState, useEffect } from 'react';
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

export default function DriverNavigationScreen({
  activeTrip,
  onNavigateHospitalSelection,
  onBackToDashboard
}) {
  const { rtoClearance } = useEmergency();
  const [tripStatus, setTripStatus] = useState(activeTrip?.status || 'accepted');
  const [loadingAction, setLoadingAction] = useState(false);
  const [ambulanceCoords, setAmbulanceCoords] = useState(driverTelemetryService.lastCoords);

  useEffect(() => {
    const unsub = driverTelemetryService.subscribe((state) => {
      if (state.lastCoords) setAmbulanceCoords(state.lastCoords);
    });
    if (activeTrip?.id) {
      driverTelemetryService.setActiveTrip(activeTrip.id, activeTrip.patient_id || activeTrip.patientId);
    }
    return unsub;
  }, [activeTrip]);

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
  const patientPhone = activeTrip?.patient_phone || activeTrip?.patientPhone || null;
  const patientName = activeTrip?.patient_name || activeTrip?.patientName || 'Emergency Patient';
  const bloodGroup = activeTrip?.blood_group || activeTrip?.bloodGroup || 'Unknown';
  const allergies = activeTrip?.allergies || 'None reported';

  // Driver cancels emergency assignment with server confirmation
  const handleCancelEmergency = () => {
    if (!activeTrip?.id) return;
    Alert.alert(
      'Cancel Emergency Dispatch?',
      'This will cancel the active emergency dispatch and notify the patient.',
      [
        { text: 'Keep Active', style: 'cancel' },
        {
          text: 'Confirm Cancel',
          style: 'destructive',
          onPress: async () => {
            setLoadingAction(true);
            try {
              const res = await api.post('/emergency/cancel', {
                emergencyRequestId: activeTrip.id,
                reason: 'Cancelled by assigned driver during pickup navigation'
              });
              if (res.success) {
                driverTelemetryService.setActiveTrip(null, null);
                Alert.alert('Emergency Cancelled', 'The dispatch has been cancelled.');
                onBackToDashboard();
              }
            } catch (err) {
              Alert.alert('Cancel Failed', err.message || 'Could not cancel emergency.');
            } finally {
              setLoadingAction(false);
            }
          }
        }
      ]
    );
  };

  // Open Google Maps navigation
  const handleOpenGoogleMaps = () => {
    if (pickupLat == null || pickupLng == null) {
      Alert.alert('Coordinates Unavailable', 'Patient pickup coordinates are not available.');
      return;
    }
    navigationService.openNavigation(pickupLat, pickupLng, `Pickup: ${patientName}`);
  };

  // Driver arrives at pickup
  const handleMarkArrived = async () => {
    setLoadingAction(true);
    try {
      const res = await api.post('/emergency/status', {
        emergencyRequestId: activeTrip.id,
        newStatus: 'arrived'
      });
      if (res.success) {
        setTripStatus('arrived');
        Alert.alert('Status Updated', 'Patient notified that ambulance has arrived.');
      }
    } catch (err) {
      Alert.alert('Error', err.message || 'Could not update status');
    } finally {
      setLoadingAction(false);
    }
  };

  // Driver picks up patient and proceeds to hospital routing
  const handleMarkPickedUp = async () => {
    setLoadingAction(true);
    try {
      const res = await api.post('/emergency/status', {
        emergencyRequestId: activeTrip.id,
        newStatus: 'picked_up'
      });
      if (res.success) {
        setTripStatus('picked_up');
        onNavigateHospitalSelection({ ...activeTrip, status: 'picked_up' });
      }
    } catch (err) {
      Alert.alert('Error', err.message || 'Could not update status');
    } finally {
      setLoadingAction(false);
    }
  };

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.header}>
        <TouchableOpacity style={styles.backBtn} onPress={onBackToDashboard}>
          <Text style={styles.backBtnText}>← Dashboard</Text>
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Pickup Navigation</Text>
        <View style={styles.statusBadge}>
          <Text style={styles.statusBadgeText}>{tripStatus.toUpperCase()}</Text>
        </View>
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        {/* Patient Emergency Card */}
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <View>
              <Text style={styles.cardSubtitle}>PATIENT PICKUP DETAILS</Text>
              <Text style={styles.patientName}>{patientName}</Text>
            </View>
            <View style={styles.bloodTag}>
              <Text style={styles.bloodTagText}>Blood: {bloodGroup}</Text>
            </View>
          </View>

          <View style={styles.pickupAddressBox}>
            <Text style={styles.addressLabel}>GPS Pickup Coordinates & Landmark:</Text>
            <Text style={styles.addressText}>
              {activeTrip?.pickup_address || activeTrip?.pickupAddress || 'Real-Time Captured GPS Location'}
            </Text>
            <Text style={styles.coordsText}>
              {pickupLat != null && pickupLng != null
                ? `Lat: ${pickupLat.toFixed(5)}, Lon: ${pickupLng.toFixed(5)}`
                : 'GPS coordinates unavailable'}
            </Text>
          </View>

          {/* Quick Call Patient Button */}
          {patientPhone ? (
            <TouchableOpacity
              style={styles.callPatientBtn}
              onPress={() => callService.dial(patientPhone)}
            >
              <Text style={styles.callPatientBtnText}>📞 CALL PATIENT ({patientPhone})</Text>
            </TouchableOpacity>
          ) : (
            <Text style={{ color: '#94A3B8', fontSize: 12, marginTop: 10 }}>
              Patient phone number unavailable
            </Text>
          )}
        </View>

        <View style={{ marginTop: 14 }}>
          <EmergencyMapView
            pickup={pickupLat != null && pickupLng != null ? { latitude: pickupLat, longitude: pickupLng } : null}
            ambulance={ambulanceCoords}
            hospital={
              activeTrip?.hospital_latitude
                ? {
                    latitude: activeTrip.hospital_latitude,
                    longitude: activeTrip.hospital_longitude,
                    name: activeTrip.hospital_name
                  }
                : null
            }
            height={190}
          />
        </View>

        {rtoClearance && (
          <View style={[styles.card, { marginTop: 12, borderColor: '#10B981' }]}>
            <Text style={{ color: '#34D399', fontSize: 12, fontWeight: '800' }}>
              🚦 RTO ROAD-CLEARANCE STATUS: {String(rtoClearance.clearanceStatus || '').toUpperCase()}
            </Text>
            {rtoClearance.actionNotes && (
              <Text style={{ color: '#D1FAE5', fontSize: 12, marginTop: 4 }}>{rtoClearance.actionNotes}</Text>
            )}
          </View>
        )}

        {/* GOOGLE MAPS NAVIGATION LAUNCHER */}
        <TouchableOpacity
          style={styles.googleMapsNavBtn}
          onPress={handleOpenGoogleMaps}
        >
          <Text style={styles.mapsIcon}>🗺️</Text>
          <View style={{ flex: 1 }}>
            <Text style={styles.mapsBtnTitle}>START GOOGLE MAPS NAVIGATION</Text>
            <Text style={styles.mapsBtnSub}>Turn-by-turn voice directions to patient GPS location</Text>
          </View>
          <Text style={styles.arrowIcon}>→</Text>
        </TouchableOpacity>

        {/* Medical Snapshot */}
        <View style={[styles.card, { marginTop: 14 }]}>
          <Text style={styles.cardSubtitle}>MEDICAL PRECAUTIONS</Text>
          <Text style={styles.medItem}>
            <Text style={styles.medLabel}>Allergies: </Text>
            <Text style={{ color: '#F87171' }}>{allergies}</Text>
          </Text>
          <Text style={styles.medItem}>
            <Text style={styles.medLabel}>Conditions: </Text>
            {activeTrip?.existing_conditions || 'None reported'}
          </Text>
        </View>

        {/* Workflow Actions */}
        <View style={styles.actionSection}>
          {tripStatus === 'accepted' && (
            <TouchableOpacity
              style={styles.arrivedBtn}
              onPress={handleMarkArrived}
              disabled={loadingAction}
            >
              {loadingAction ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text style={styles.arrivedBtnText}>✓ I HAVE ARRIVED AT PICKUP LOCATION</Text>
              )}
            </TouchableOpacity>
          )}

          {(tripStatus === 'arrived' || tripStatus === 'accepted') && (
            <TouchableOpacity
              style={styles.pickedUpBtn}
              onPress={handleMarkPickedUp}
              disabled={loadingAction}
            >
              {loadingAction ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Text style={styles.pickedUpBtnText}>🚑 CONFIRM PATIENT ONBOARD → CHOOSE HOSPITAL</Text>
              )}
            </TouchableOpacity>
          )}

          {!['completed', 'cancelled'].includes(tripStatus) && (
            <TouchableOpacity
              style={[styles.arrivedBtn, { backgroundColor: '#7F1D1D', borderWidth: 1, borderColor: '#DC2626' }]}
              onPress={handleCancelEmergency}
              disabled={loadingAction}
            >
              <Text style={styles.arrivedBtnText}>✕ CANCEL EMERGENCY DISPATCH</Text>
            </TouchableOpacity>
          )}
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
  statusBadge: {
    backgroundColor: '#064E3B',
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 6
  },
  statusBadgeText: {
    color: '#34D399',
    fontSize: 11,
    fontWeight: '800'
  },
  scrollContent: {
    padding: 20,
    paddingBottom: 40
  },
  card: {
    backgroundColor: '#1E293B',
    borderRadius: 14,
    padding: 16,
    borderWidth: 1,
    borderColor: '#334155'
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    marginBottom: 10
  },
  cardSubtitle: {
    color: '#94A3B8',
    fontSize: 10,
    fontWeight: '800',
    letterSpacing: 1
  },
  patientName: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '800',
    marginTop: 2
  },
  bloodTag: {
    backgroundColor: '#DC2626',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6
  },
  bloodTagText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '800'
  },
  pickupAddressBox: {
    backgroundColor: '#0F172A',
    borderRadius: 8,
    padding: 12,
    marginTop: 8,
    borderWidth: 1,
    borderColor: '#334155'
  },
  addressLabel: {
    color: '#64748B',
    fontSize: 11,
    fontWeight: '700'
  },
  addressText: {
    color: '#F8FAFC',
    fontSize: 14,
    fontWeight: '600',
    marginTop: 2
  },
  coordsText: {
    color: '#38BDF8',
    fontSize: 11,
    marginTop: 4
  },
  callPatientBtn: {
    backgroundColor: '#059669',
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: 12
  },
  callPatientBtnText: {
    color: '#FFFFFF',
    fontWeight: '800',
    fontSize: 13
  },
  googleMapsNavBtn: {
    backgroundColor: '#0284C7',
    borderRadius: 14,
    padding: 16,
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 14,
    shadowColor: '#0284C7',
    shadowOpacity: 0.5,
    shadowRadius: 10,
    elevation: 6
  },
  mapsIcon: {
    fontSize: 32,
    marginRight: 14
  },
  mapsBtnTitle: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '900',
    letterSpacing: 0.5
  },
  mapsBtnSub: {
    color: '#E0F2FE',
    fontSize: 11,
    marginTop: 2
  },
  arrowIcon: {
    color: '#FFFFFF',
    fontSize: 22,
    fontWeight: '800'
  },
  medItem: {
    color: '#CBD5E1',
    fontSize: 13,
    marginTop: 6
  },
  medLabel: {
    color: '#94A3B8',
    fontWeight: '700'
  },
  actionSection: {
    marginTop: 20,
    gap: 12
  },
  arrivedBtn: {
    backgroundColor: '#3B82F6',
    borderRadius: 12,
    paddingVertical: 15,
    alignItems: 'center'
  },
  arrivedBtnText: {
    color: '#FFFFFF',
    fontWeight: '800',
    fontSize: 14
  },
  pickedUpBtn: {
    backgroundColor: '#10B981',
    borderRadius: 12,
    paddingVertical: 15,
    alignItems: 'center'
  },
  pickedUpBtnText: {
    color: '#FFFFFF',
    fontWeight: '900',
    fontSize: 14
  }
});
