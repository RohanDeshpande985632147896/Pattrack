import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Alert,
  ActivityIndicator,
  KeyboardAvoidingView,
  Platform
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import { useAuth } from '../../context/AuthContext';
import { AMBULANCE_TYPES } from '../../config/constants';
import api from '../../services/api';
import StateRtoPickerModal from '../../components/StateRtoPickerModal';
import {
  buildDriverDocumentFormData,
  normalizeDocumentFileName,
  normalizeDocumentMimeType
} from '../../utils/documentUpload';

export default function DriverRegisterScreen({
  onNavigateLogin,
  onNavigateBack,
  prefillAuth = null,
  onRegistered
}) {
  const { registerDriver, user, isAuthenticated } = useAuth();
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);

  // Driver details (auto-prefill if adding Driver role to existing/signed-in account)
  const [fullName, setFullName] = useState(prefillAuth?.fullName || user?.profile?.full_name || user?.fullName || '');
  const [phone, setPhone] = useState(prefillAuth?.phone || (isAuthenticated ? user?.phone : '') || '');
  const [email, setEmail] = useState(prefillAuth?.email || (isAuthenticated ? user?.email : '') || '');
  const [password, setPassword] = useState('');
  // Driving & Assigned State / RTO
  const [drivingLicenseNo, setDrivingLicenseNo] = useState('');
  const [serviceArea, setServiceArea] = useState('Central City & Suburban Zone');
  const [selectedRto, setSelectedRto] = useState({
    stateCode: '',
    stateName: '',
    rtoCode: '',
    rtoName: '',
    rtoOfficeId: null
  });

  // Ambulance details
  const [ambulanceRegistrationNumber, setAmbulanceRegistrationNumber] = useState('');
  const [ambulanceType, setAmbulanceType] = useState('Advanced Life Support (ALS)');
  const [identificationDetails, setIdentificationDetails] = useState('');
  const [equipmentDetails, setEquipmentDetails] = useState('Defibrillator, Oxygen Cylinder, Monitor, Stretcher');

  // Verification documents
  const [licenseDoc, setLicenseDoc] = useState(null);
  const [rcDoc, setRcDoc] = useState(null);

  const pickDocument = async (setter, label) => {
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
        Alert.alert('File Too Large', `${label} must be under 10 MB.`);
        return;
      }

      const normalizedMime = normalizeDocumentMimeType(asset.name, asset.mimeType);
      setter({
        uri: asset.uri,
        name: normalizeDocumentFileName(asset.name, normalizedMime, 'document'),
        mimeType: normalizedMime,
        size: asset.size || 0
      });
    } catch (err) {
      Alert.alert('File Picker Error', err.message || 'Could not select document.');
    }
  };

  const uploadSelectedDoc = async (doc, documentType) => {
    if (!doc) return true;
    const formData = buildDriverDocumentFormData(documentType, doc, documentType);
    const res = await api.postMultipart('/driver/documents', formData);
    return !!res.success;
  };

  const handleRegister = async () => {
    if (submittingRef.current || loading) return;
    if (!fullName.trim() || !phone.trim() || !email.trim() || (!isAuthenticated && !password) || !drivingLicenseNo.trim() || !ambulanceRegistrationNumber.trim()) {
      Alert.alert('Required Fields', 'Please complete all driver and vehicle registration details.');
      return;
    }

    if (!selectedRto?.stateCode || !selectedRto?.rtoCode) {
      Alert.alert(
        'State & RTO Selection Mandatory',
        'Please select your State / Union Territory and Regional Transport Office (RTO).'
      );
      return;
    }

    submittingRef.current = true;
    setLoading(true);
    try {
      const payload = {
        fullName: fullName.trim(),
        phone: phone.trim(),
        email: email.trim().toLowerCase(),
        ...(password ? { password, existingPassword: password } : {}),
        drivingLicenseNo: drivingLicenseNo.trim(),
        serviceArea: serviceArea.trim(),
        stateCode: selectedRto.stateCode,
        rtoCode: selectedRto.rtoCode,
        ...(selectedRto.rtoOfficeId ? { rtoOfficeId: selectedRto.rtoOfficeId } : {}),
        ambulanceRegistrationNumber: ambulanceRegistrationNumber.trim().toUpperCase(),
        ambulanceType,
        identificationDetails: identificationDetails.trim() || `Ambulance ${ambulanceRegistrationNumber}`,
        equipmentDetails: equipmentDetails.trim()
      };

      const res = await registerDriver(payload);
      if (!res.success) {
        Alert.alert('Registration Failed', res.message || 'Could not complete driver registration.');
        return;
      }

      // Upload any selected verification documents immediately using the newly stored token
      const uploadWarnings = [];
      try {
        if (licenseDoc) {
          await uploadSelectedDoc(licenseDoc, 'driving_license');
        }
      } catch (e) {
        uploadWarnings.push(`Driving License: ${e.message}`);
      }

      try {
        if (rcDoc) {
          await uploadSelectedDoc(rcDoc, 'vehicle_rc');
        }
      } catch (e) {
        uploadWarnings.push(`Vehicle RC: ${e.message}`);
      }

      if (uploadWarnings.length > 0) {
        Alert.alert(
          'Account Created — Document Upload Issue',
          `Your account was created as Pending Verification, but some documents failed to upload:\n${uploadWarnings.join('\n')}\n\nYou can re-upload them from your Driver Dashboard.`
        );
      }

      if (onRegistered) {
        onRegistered(res);
      }
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  return (
    <KeyboardAvoidingView
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
      style={styles.container}
    >
      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.header}>
          <Text style={styles.title}>Ambulance Driver Portal</Text>
          <Text style={styles.subtitle}>Register your emergency response vehicle to receive nearby SOS calls.</Text>
        </View>

        <View style={styles.card}>
          <Text style={styles.cardTitle}>Driver Information</Text>

          <Text style={styles.label}>Full Name *</Text>
          <TextInput
            style={styles.input}
            placeholder="e.g. Vikram Singh"
            placeholderTextColor="#8E8E93"
            value={fullName}
            onChangeText={setFullName}
          />

          <Text style={styles.label}>Phone Number (Dispatch Alerts) *</Text>
          <TextInput
            style={styles.input}
            placeholder="10-digit mobile number"
            placeholderTextColor="#8E8E93"
            value={phone}
            onChangeText={setPhone}
            keyboardType="phone-pad"
            editable={!isAuthenticated}
          />

          <Text style={styles.label}>Official Email *</Text>
          <TextInput
            style={styles.input}
            placeholder="e.g. driver@hospital.com"
            placeholderTextColor="#8E8E93"
            value={email}
            onChangeText={setEmail}
            keyboardType="email-address"
            autoCapitalize="none"
            editable={!isAuthenticated}
          />

          {isAuthenticated ? (
            <View style={{ backgroundColor: '#064E3B', borderRadius: 10, padding: 12, marginTop: 12, borderWidth: 1, borderColor: '#10B981' }}>
              <Text style={{ color: '#A7F3D0', fontSize: 12, fontWeight: '700' }}>
                Adding Driver Role to Signed-In Account
              </Text>
              <Text style={{ color: '#D1FAE5', fontSize: 11, marginTop: 4 }}>
                Linked securely to {user?.email}. Your existing Patient profile and password remain active even while Driver documents await RTO verification.
              </Text>
            </View>
          ) : (
            <>
              {prefillAuth?.isSecondRoleFlow && (
                <View style={{ backgroundColor: '#0C4A6E', borderRadius: 10, padding: 12, marginTop: 12, borderWidth: 1, borderColor: '#0284C7' }}>
                  <Text style={{ color: '#BAE6FD', fontSize: 12, fontWeight: '700' }}>
                    Linking Driver Role to Existing Account
                  </Text>
                  <Text style={{ color: '#E0F2FE', fontSize: 11, marginTop: 4 }}>
                    Enter your existing email, phone, and account password to add Ambulance Driver capability to the same account.
                  </Text>
                </View>
              )}
              <Text style={styles.label}>
                {prefillAuth?.isSecondRoleFlow ? 'Existing Account Password *' : 'Password *'}
              </Text>
              <TextInput
                style={styles.input}
                placeholder="••••••••"
                placeholderTextColor="#8E8E93"
                value={password}
                onChangeText={setPassword}
                secureTextEntry
              />
            </>
          )}

          <Text style={styles.label}>Driving License Number *</Text>
          <TextInput
            style={styles.input}
            placeholder="e.g. DL-042020009876"
            placeholderTextColor="#8E8E93"
            value={drivingLicenseNo}
            onChangeText={setDrivingLicenseNo}
            autoCapitalize="characters"
          />

          <Text style={styles.label}>Operational Service Area *</Text>
          <TextInput
            style={styles.input}
            placeholder="e.g. South Mumbai / Highway Zone"
            placeholderTextColor="#8E8E93"
            value={serviceArea}
            onChangeText={setServiceArea}
          />

          <StateRtoPickerModal
            value={selectedRto}
            onChange={setSelectedRto}
            stateLabel="State / Union Territory *"
            rtoLabel="Assigned RTO Office (Mandatory) *"
          />
        </View>

        <View style={[styles.card, { marginTop: 14 }]}>
          <Text style={styles.cardTitle}>Ambulance Vehicle Information</Text>

          <Text style={styles.label}>Ambulance Vehicle Registration Number *</Text>
          <TextInput
            style={styles.input}
            placeholder="e.g. MH-01-AB-1008"
            placeholderTextColor="#8E8E93"
            value={ambulanceRegistrationNumber}
            onChangeText={setAmbulanceRegistrationNumber}
            autoCapitalize="characters"
          />

          <Text style={styles.label}>Ambulance Classification / Type *</Text>
          <View style={styles.typeContainer}>
            {AMBULANCE_TYPES.map((type) => (
              <TouchableOpacity
                key={type}
                style={[styles.typeChip, ambulanceType === type && styles.typeChipActive]}
                onPress={() => setAmbulanceType(type)}
              >
                <Text style={[styles.typeChipText, ambulanceType === type && styles.typeChipTextActive]}>
                  {type}
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          <Text style={styles.label}>Installed Emergency Equipment & Life Support</Text>
          <TextInput
            style={styles.input}
            placeholder="Defibrillator, Ventilator, Suction Machine, Oxygen, Stretcher"
            placeholderTextColor="#8E8E93"
            value={equipmentDetails}
            onChangeText={setEquipmentDetails}
          />
        </View>

        {/* Verification Documents Section */}
        <View style={[styles.card, { marginTop: 14 }]}>
          <Text style={styles.cardTitle}>Verification Documents (JPEG, PNG, WebP, PDF)</Text>
          <Text style={styles.docNote}>
            New driver accounts start as Pending Verification until an administrator approves your Driving License and Vehicle RC. You can also upload or replace these later from the dashboard.
          </Text>

          <View style={styles.docRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.docLabel}>Driving License</Text>
              <Text style={styles.docFileName}>
                {licenseDoc ? `${licenseDoc.name} (${Math.max(1, Math.round((licenseDoc.size || 1024) / 1024))} KB)` : 'Not selected yet'}
              </Text>
            </View>
            <TouchableOpacity
              style={styles.pickBtn}
              onPress={() => pickDocument(setLicenseDoc, 'Driving License')}
            >
              <Text style={styles.pickBtnText}>{licenseDoc ? 'Change' : 'Select File'}</Text>
            </TouchableOpacity>
          </View>

          <View style={styles.docRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.docLabel}>Vehicle RC Certificate</Text>
              <Text style={styles.docFileName}>
                {rcDoc ? `${rcDoc.name} (${Math.max(1, Math.round((rcDoc.size || 1024) / 1024))} KB)` : 'Not selected yet'}
              </Text>
            </View>
            <TouchableOpacity
              style={styles.pickBtn}
              onPress={() => pickDocument(setRcDoc, 'Vehicle RC')}
            >
              <Text style={styles.pickBtnText}>{rcDoc ? 'Change' : 'Select File'}</Text>
            </TouchableOpacity>
          </View>

          <TouchableOpacity
            style={styles.submitBtn}
            onPress={handleRegister}
            disabled={loading}
          >
            {loading ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.submitBtnText}>Register Driver & Ambulance Unit</Text>
            )}
          </TouchableOpacity>
        </View>

        <TouchableOpacity style={styles.loginLink} onPress={onNavigateBack || onNavigateLogin}>
          <Text style={styles.loginLinkText}>
            {isAuthenticated ? '← Back to Account & Profile' : 'Already have a driver account? Sign In'}
          </Text>
        </TouchableOpacity>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0F172A'
  },
  scrollContent: {
    padding: 20,
    paddingBottom: 40
  },
  header: {
    marginBottom: 16
  },
  title: {
    fontSize: 24,
    fontWeight: '800',
    color: '#F8FAFC'
  },
  subtitle: {
    fontSize: 13,
    color: '#94A3B8',
    marginTop: 4
  },
  card: {
    backgroundColor: '#1E293B',
    borderRadius: 16,
    padding: 18
  },
  cardTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#F8FAFC',
    marginBottom: 10
  },
  label: {
    color: '#CBD5E1',
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 4,
    marginTop: 10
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
  typeContainer: {
    gap: 6,
    marginTop: 4
  },
  typeChip: {
    paddingVertical: 10,
    paddingHorizontal: 12,
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 8
  },
  typeChipActive: {
    backgroundColor: '#059669',
    borderColor: '#10B981'
  },
  typeChipText: {
    color: '#94A3B8',
    fontSize: 13,
    fontWeight: '600'
  },
  typeChipTextActive: {
    color: '#FFFFFF'
  },
  docNote: {
    color: '#94A3B8',
    fontSize: 12,
    marginBottom: 12,
    lineHeight: 17
  },
  docRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 10,
    padding: 12,
    marginBottom: 10,
    gap: 10
  },
  docLabel: {
    color: '#F8FAFC',
    fontSize: 13,
    fontWeight: '700'
  },
  docFileName: {
    color: '#94A3B8',
    fontSize: 11,
    marginTop: 2
  },
  pickBtn: {
    backgroundColor: '#0284C7',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: 8
  },
  pickBtnText: {
    color: '#FFFFFF',
    fontSize: 12,
    fontWeight: '700'
  },
  submitBtn: {
    backgroundColor: '#059669',
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 14
  },
  submitBtnText: {
    color: '#FFFFFF',
    fontWeight: '800',
    fontSize: 15
  },
  loginLink: {
    alignItems: 'center',
    marginTop: 20
  },
  loginLinkText: {
    color: '#38BDF8',
    fontWeight: '600',
    fontSize: 14
  }
});
