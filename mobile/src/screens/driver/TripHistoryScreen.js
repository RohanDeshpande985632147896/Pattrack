import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  ActivityIndicator
} from 'react-native';
import api from '../../services/api';

export default function TripHistoryScreen({ onBack }) {
  const [trips, setTrips] = useState([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    fetchTrips();
  }, []);

  const fetchTrips = async () => {
    setLoading(true);
    try {
      const res = await api.get('/driver/trips');
      if (res.success && res.trips) {
        setTrips(res.trips);
      }
    } catch (err) {
      console.warn('Fetch trips error:', err);
    } finally {
      setLoading(false);
    }
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.backBtn} onPress={onBack}>
          <Text style={styles.backBtnText}>← Dashboard</Text>
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Emergency Trip Log</Text>
        <View style={{ width: 60 }} />
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        {loading ? (
          <ActivityIndicator size="large" color="#38BDF8" style={{ marginTop: 40 }} />
        ) : trips.length > 0 ? (
          trips.map((t) => (
            <View key={t.id} style={styles.tripCard}>
              <View style={styles.cardHeader}>
                <Text style={styles.patientName}>{t.patient_name}</Text>
                <View style={styles.badge}>
                  <Text style={styles.badgeText}>{t.status.toUpperCase()}</Text>
                </View>
              </View>

              <Text style={styles.addressText}>
                📍 Pickup: {t.pickup_address || 'GPS Coordinates'}
              </Text>
              <Text style={styles.hospitalText}>
                🏥 Delivered to: {t.hospital_name || 'Hospital not recorded'}
              </Text>
              <Text style={styles.metaText}>
                Distance: {t.total_distance_km != null ? Number(t.total_distance_km).toFixed(1) : '0.0'} km • Date: {new Date(t.created_at).toLocaleString()}
              </Text>
              {t.notes && <Text style={styles.notesText}>Notes: {t.notes}</Text>}
            </View>
          ))
        ) : (
          <View style={styles.emptyBox}>
            <Text style={styles.emptyText}>No emergency dispatches recorded yet.</Text>
          </View>
        )}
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
  scrollContent: {
    padding: 20,
    paddingBottom: 40
  },
  tripCard: {
    backgroundColor: '#1E293B',
    borderRadius: 14,
    padding: 16,
    borderWidth: 1,
    borderColor: '#334155',
    marginBottom: 12
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8
  },
  patientName: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '800'
  },
  badge: {
    backgroundColor: '#064E3B',
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6
  },
  badgeText: {
    color: '#34D399',
    fontSize: 10,
    fontWeight: '800'
  },
  addressText: {
    color: '#94A3B8',
    fontSize: 13,
    marginBottom: 4
  },
  hospitalText: {
    color: '#38BDF8',
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6
  },
  metaText: {
    color: '#64748B',
    fontSize: 11
  },
  notesText: {
    color: '#E2E8F0',
    fontSize: 12,
    marginTop: 6,
    fontStyle: 'italic'
  },
  emptyBox: {
    alignItems: 'center',
    paddingTop: 60
  },
  emptyText: {
    color: '#64748B',
    fontSize: 14
  }
});
