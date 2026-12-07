import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  TextInput,
  Alert,
  ActivityIndicator
} from 'react-native';
import { useAuth } from '../../context/AuthContext';
import api from '../../services/api';

export default function MedicalProfileScreen({ onBack }) {
  const { user, refreshUserProfile } = useAuth();
  const [loading, setLoading] = useState(false);
  const [allergies, setAllergies] = useState('');
  const [existingConditions, setExistingConditions] = useState('');
  const [currentMedications, setCurrentMedications] = useState('');
  const [previousSurgeries, setPreviousSurgeries] = useState('');
  const [specialInstructions, setSpecialInstructions] = useState('');

  const [contactName, setContactName] = useState('');
  const [contactRelation, setContactRelation] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [addingContact, setAddingContact] = useState(false);

  const profile = user?.profile || {};
  const med = profile.medical || profile.medicalRecord || {};
  const contacts = profile.contacts || profile.emergencyContacts || [];

  useEffect(() => {
    if (med) {
      setAllergies(med.allergies || '');
      setExistingConditions(med.existing_conditions || '');
      setCurrentMedications(med.current_medications || '');
      setPreviousSurgeries(med.previous_surgeries || '');
      setSpecialInstructions(med.special_instructions || '');
    }
  }, [med]);

  const handleSave = async () => {
    setLoading(true);
    try {
      const res = await api.put('/patient/medical-records', {
        bloodGroup: profile.blood_group || med.blood_group || 'O+',
        allergies,
        existingConditions,
        currentMedications,
        previousSurgeries,
        specialInstructions
      });
      if (res.success) {
        await refreshUserProfile();
        Alert.alert('Saved', 'Your medical records have been updated.');
      }
    } catch (err) {
      Alert.alert('Error', err.message || 'Could not update records');
    } finally {
      setLoading(false);
    }
  };

  const handleAddContact = async () => {
    if (!contactName.trim() || !contactRelation.trim() || !contactPhone.trim()) {
      Alert.alert('Missing Fields', 'Please enter name, relationship, and phone number.');
      return;
    }
    setAddingContact(true);
    try {
      const res = await api.post('/patient/contacts', {
        fullName: contactName.trim(),
        relationship: contactRelation.trim(),
        phoneNumber: contactPhone.trim(),
        isPrimary: contacts.length === 0
      });
      if (res.success) {
        setContactName('');
        setContactRelation('');
        setContactPhone('');
        await refreshUserProfile();
        Alert.alert('Contact Added', 'Emergency contact saved and cached for offline view.');
      }
    } catch (err) {
      Alert.alert('Error', err.message || 'Could not add emergency contact');
    } finally {
      setAddingContact(false);
    }
  };

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity style={styles.backBtn} onPress={onBack}>
          <Text style={styles.backBtnText}>← Dashboard</Text>
        </TouchableOpacity>
        <Text style={styles.headerTitle}>Emergency Medical Card</Text>
        <View style={{ width: 60 }} />
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.card}>
          <View style={styles.cardHeader}>
            <Text style={styles.cardTitle}>Identity & Blood Group</Text>
            <View style={styles.bloodBadge}>
              <Text style={styles.bloodBadgeText}>{profile.blood_group || med.blood_group || 'N/A'}</Text>
            </View>
          </View>

          <Text style={styles.nameText}>{profile.full_name || user?.fullName || 'Patient'}</Text>
          <Text style={styles.metaText}>
            Age: {profile.age || 'N/A'} yrs • Gender: {profile.gender || 'Not set'} • Phone: {user?.phone || 'Not set'}
          </Text>
        </View>

        <View style={[styles.card, { marginTop: 14 }]}>
          <Text style={styles.cardTitle}>Medical History & Allergies</Text>

          <Text style={styles.label}>Known Drug / Food Allergies</Text>
          <TextInput
            style={styles.input}
            value={allergies}
            onChangeText={setAllergies}
            placeholder="e.g. Penicillin, Peanuts"
            placeholderTextColor="#8E8E93"
          />

          <Text style={styles.label}>Existing Conditions</Text>
          <TextInput
            style={styles.input}
            value={existingConditions}
            onChangeText={setExistingConditions}
            placeholder="e.g. Asthma, Hypertension"
            placeholderTextColor="#8E8E93"
          />

          <Text style={styles.label}>Ongoing Medications</Text>
          <TextInput
            style={styles.input}
            value={currentMedications}
            onChangeText={setCurrentMedications}
            placeholder="e.g. Inhaler, Amlodipine"
            placeholderTextColor="#8E8E93"
          />

          <Text style={styles.label}>Previous Major Surgeries</Text>
          <TextInput
            style={styles.input}
            value={previousSurgeries}
            onChangeText={setPreviousSurgeries}
            placeholder="e.g. Appendectomy"
            placeholderTextColor="#8E8E93"
          />

          <Text style={styles.label}>Special Emergency Instructions</Text>
          <TextInput
            style={styles.input}
            value={specialInstructions}
            onChangeText={setSpecialInstructions}
            placeholder="e.g. Carry emergency bronchodilator"
            placeholderTextColor="#8E8E93"
          />

          <TouchableOpacity
            style={styles.saveBtn}
            onPress={handleSave}
            disabled={loading}
          >
            {loading ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.saveBtnText}>Save Medical Information</Text>
            )}
          </TouchableOpacity>
        </View>

        <View style={[styles.card, { marginTop: 14 }]}>
          <Text style={styles.cardTitle}>Emergency Contacts ({contacts.length})</Text>
          {contacts.length > 0 ? (
            contacts.map((c, idx) => (
              <View key={c.id || idx} style={{ marginTop: 8, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: '#334155' }}>
                <Text style={{ color: '#F8FAFC', fontSize: 13, fontWeight: '700' }}>
                  {c.full_name} ({c.relationship}) {c.is_primary ? '• Primary' : ''}
                </Text>
                <Text style={{ color: '#94A3B8', fontSize: 12 }}>{c.phone_number}</Text>
              </View>
            ))
          ) : (
            <Text style={{ color: '#94A3B8', fontSize: 12, marginTop: 6 }}>No emergency contacts recorded yet.</Text>
          )}

          <Text style={styles.label}>Contact Full Name</Text>
          <TextInput
            style={styles.input}
            value={contactName}
            onChangeText={setContactName}
            placeholder="e.g. Sunita Deshmukh"
            placeholderTextColor="#8E8E93"
          />

          <Text style={styles.label}>Relationship</Text>
          <TextInput
            style={styles.input}
            value={contactRelation}
            onChangeText={setContactRelation}
            placeholder="e.g. Spouse, Parent, Sibling"
            placeholderTextColor="#8E8E93"
          />

          <Text style={styles.label}>Contact Phone Number</Text>
          <TextInput
            style={styles.input}
            value={contactPhone}
            onChangeText={setContactPhone}
            keyboardType="phone-pad"
            placeholder="e.g. +919876543210"
            placeholderTextColor="#8E8E93"
          />

          <TouchableOpacity
            style={[styles.saveBtn, { backgroundColor: '#059669' }]}
            onPress={handleAddContact}
            disabled={addingContact}
          >
            {addingContact ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.saveBtnText}>+ Add Emergency Contact</Text>
            )}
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
  scrollContent: {
    padding: 20,
    paddingBottom: 40
  },
  card: {
    backgroundColor: '#1E293B',
    borderRadius: 14,
    padding: 18,
    borderWidth: 1,
    borderColor: '#334155'
  },
  cardHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8
  },
  cardTitle: {
    color: '#F8FAFC',
    fontSize: 16,
    fontWeight: '700'
  },
  bloodBadge: {
    backgroundColor: '#DC2626',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 6
  },
  bloodBadgeText: {
    color: '#FFFFFF',
    fontWeight: '900',
    fontSize: 13
  },
  nameText: {
    color: '#FFFFFF',
    fontSize: 20,
    fontWeight: '800'
  },
  metaText: {
    color: '#94A3B8',
    fontSize: 12,
    marginTop: 4
  },
  label: {
    color: '#CBD5E1',
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 4,
    marginTop: 12
  },
  input: {
    backgroundColor: '#0F172A',
    borderColor: '#334155',
    borderWidth: 1,
    borderRadius: 8,
    color: '#F8FAFC',
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14
  },
  saveBtn: {
    backgroundColor: '#0284C7',
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 20
  },
  saveBtnText: {
    color: '#FFFFFF',
    fontWeight: '700',
    fontSize: 15
  }
});
