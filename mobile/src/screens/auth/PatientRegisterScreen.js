import React, { useState, useRef } from 'react';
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
import { useAuth } from '../../context/AuthContext';
import { BLOOD_GROUPS } from '../../config/constants';
import locationService from '../../services/locationService';

export default function PatientRegisterScreen({
  onNavigateLogin,
  onNavigateBack,
  prefillAuth = null,
  onRegistered
}) {
  const { registerPatient, user, isAuthenticated } = useAuth();
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);
  const [step, setStep] = useState(1); // 1: Personal, 2: Emergency Contacts, 3: Medical Info, 4: Permanent Address

  // Personal Info (auto-prefill if adding Patient role to an existing/signed-in account)
  const [fullName, setFullName] = useState(prefillAuth?.fullName || user?.profile?.full_name || user?.fullName || '');
  const [dob, setDob] = useState('1998-05-20');
  const [gender, setGender] = useState('Male');
  const [bloodGroup, setBloodGroup] = useState('O+');
  const [phone, setPhone] = useState(prefillAuth?.phone || (isAuthenticated ? user?.phone : '') || '');
  const [email, setEmail] = useState(prefillAuth?.email || (isAuthenticated ? user?.email : '') || '');
  const [password, setPassword] = useState('');

  // Emergency Contacts (At least 1 required)
  const [contactName, setContactName] = useState('');
  const [relationship, setRelationship] = useState('Spouse');
  const [contactPhone, setContactPhone] = useState('');
  const [contactAltPhone, setContactAltPhone] = useState('');
  const [contactEmail, setContactEmail] = useState('');

  // Medical Info
  const [allergies, setAllergies] = useState('');
  const [existingConditions, setExistingConditions] = useState('');
  const [currentMedications, setCurrentMedications] = useState('');
  const [previousSurgeries, setPreviousSurgeries] = useState('');
  const [specialInstructions, setSpecialInstructions] = useState('');

  // Permanent Address + Consent-Based Fallback Coordinates
  const [houseFlat, setHouseFlat] = useState('');
  const [street, setStreet] = useState('');
  const [area, setArea] = useState('');
  const [city, setCity] = useState('');
  const [state, setState] = useState('Maharashtra');
  const [pincode, setPincode] = useState('');
  const [landmark, setLandmark] = useState('');
  const [savedCoordsConsent, setSavedCoordsConsent] = useState(false);
  const [savedCoords, setSavedCoords] = useState(null);
  const [capturingAddressGps, setCapturingAddressGps] = useState(false);

  const handleNext = () => {
    if (step === 1) {
      if (!fullName.trim() || !phone.trim() || !email.trim() || (!isAuthenticated && !password)) {
        Alert.alert(
          'Required Fields',
          isAuthenticated
            ? 'Please fill in Full Name, Phone, and Email.'
            : 'Please fill in Name, Phone, Email, and Password.'
        );
        return;
      }
      setStep(2);
    } else if (step === 2) {
      if (!contactName.trim() || !contactPhone.trim()) {
        Alert.alert('Emergency Contact Required', 'Please provide at least one emergency contact name and phone number.');
        return;
      }
      setStep(3);
    } else if (step === 3) {
      setStep(4);
    }
  };

  const handleCaptureAddressCoords = async () => {
    setCapturingAddressGps(true);
    try {
      const loc = await locationService.getCurrentLocation();
      setSavedCoords({ latitude: loc.latitude, longitude: loc.longitude });
      setSavedCoordsConsent(true);
    } catch (err) {
      Alert.alert('GPS Unavailable', err.message || 'Could not capture GPS coordinates for permanent address.');
    } finally {
      setCapturingAddressGps(false);
    }
  };

  const handleRegister = async () => {
    if (submittingRef.current || loading) return;
    if (!houseFlat.trim() || !street.trim() || !city.trim() || !pincode.trim()) {
      Alert.alert('Address Incomplete', 'Permanent address is required as a critical emergency fallback.');
      return;
    }

    submittingRef.current = true;
    setLoading(true);
    try {
      const payload = {
        fullName: fullName.trim(),
        dob,
        gender,
        bloodGroup,
        phone: phone.trim(),
        email: email.trim().toLowerCase(),
        ...(password ? { password, existingPassword: password } : {}),
        emergencyContacts: [
          {
            fullName: contactName.trim(),
            relationship,
            phoneNumber: contactPhone.trim(),
            altPhoneNumber: contactAltPhone.trim() || null,
            email: contactEmail.trim() || null,
            isPrimary: true
          }
        ],
        medicalInfo: {
          bloodGroup,
          allergies: allergies.trim() || null,
          existingConditions: existingConditions.trim() || null,
          currentMedications: currentMedications.trim() || null,
          previousSurgeries: previousSurgeries.trim() || null,
          specialInstructions: specialInstructions.trim() || null
        },
        address: {
          houseFlat: houseFlat.trim(),
          street: street.trim(),
          area: area.trim(),
          city: city.trim(),
          state: state.trim(),
          pincode: pincode.trim(),
          landmark: landmark.trim() || null,
          latitude: savedCoordsConsent && savedCoords ? savedCoords.latitude : null,
          longitude: savedCoordsConsent && savedCoords ? savedCoords.longitude : null,
          coordinatesConsent: !!savedCoordsConsent,
          coordinatesSource: savedCoordsConsent && savedCoords ? 'gps_captured_with_consent' : null
        }
      };

      const res = await registerPatient(payload);

      if (!res.success) {
        Alert.alert('Registration Failed', res.message || 'Could not complete registration.');
        return;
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
        {/* Header */}
        <View style={styles.header}>
          <Text style={styles.title}>Patient Emergency Profile</Text>
          <Text style={styles.subtitle}>
            Register once. No data entry will ever be needed during an emergency.
          </Text>

          {/* Stepper Indicator */}
          <View style={styles.stepperRow}>
            {[1, 2, 3, 4].map((s) => (
              <View
                key={s}
                style={[
                  styles.stepBadge,
                  step >= s && styles.stepBadgeActive,
                  step === s && styles.stepBadgeCurrent
                ]}
              >
                <Text style={styles.stepBadgeText}>
                  {s === 1 ? '1. Personal' : s === 2 ? '2. Contacts' : s === 3 ? '3. Medical' : '4. Address'}
                </Text>
              </View>
            ))}
          </View>
        </View>

        {/* Step 1: Personal Details */}
        {step === 1 && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Personal Information</Text>

            <Text style={styles.label}>Full Name *</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. Rahul Patil"
              placeholderTextColor="#8E8E93"
              value={fullName}
              onChangeText={setFullName}
            />

            <View style={styles.row}>
              <View style={styles.col}>
                <Text style={styles.label}>Date of Birth (YYYY-MM-DD) *</Text>
                <TextInput
                  style={styles.input}
                  placeholder="1998-05-20"
                  placeholderTextColor="#8E8E93"
                  value={dob}
                  onChangeText={setDob}
                />
              </View>

              <View style={styles.col}>
                <Text style={styles.label}>Gender *</Text>
                <View style={styles.genderRow}>
                  {['Male', 'Female', 'Other'].map((g) => (
                    <TouchableOpacity
                      key={g}
                      style={[styles.chip, gender === g && styles.chipActive]}
                      onPress={() => setGender(g)}
                    >
                      <Text style={[styles.chipText, gender === g && styles.chipTextActive]}>{g}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>
            </View>

            <Text style={styles.label}>Blood Group *</Text>
            <View style={styles.bloodRow}>
              {BLOOD_GROUPS.map((bg) => (
                <TouchableOpacity
                  key={bg}
                  style={[styles.bloodChip, bloodGroup === bg && styles.bloodChipActive]}
                  onPress={() => setBloodGroup(bg)}
                >
                  <Text style={[styles.bloodChipText, bloodGroup === bg && styles.bloodChipTextActive]}>
                    {bg}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={styles.label}>Emergency Phone Number *</Text>
            <TextInput
              style={styles.input}
              placeholder="10-digit mobile number"
              placeholderTextColor="#8E8E93"
              value={phone}
              onChangeText={setPhone}
              keyboardType="phone-pad"
              editable={!isAuthenticated}
            />

            <Text style={styles.label}>Email Address *</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. rahul@example.com"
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
                  Adding Patient Role to Signed-In Account
                </Text>
                <Text style={{ color: '#D1FAE5', fontSize: 11, marginTop: 4 }}>
                  Linked securely to {user?.email}. Your existing Pattrack password and Driver profile remain intact.
                </Text>
              </View>
            ) : (
              <>
                {prefillAuth?.isSecondRoleFlow && (
                  <View style={{ backgroundColor: '#0C4A6E', borderRadius: 10, padding: 12, marginTop: 12, borderWidth: 1, borderColor: '#0284C7' }}>
                    <Text style={{ color: '#BAE6FD', fontSize: 12, fontWeight: '700' }}>
                      Linking Patient Role to Existing Account
                    </Text>
                    <Text style={{ color: '#E0F2FE', fontSize: 11, marginTop: 4 }}>
                      Enter the same email, phone number, and existing account password to add Patient access without creating a duplicate account.
                    </Text>
                  </View>
                )}
                <Text style={styles.label}>
                  {prefillAuth?.isSecondRoleFlow ? 'Existing Account Password *' : 'Create Password *'}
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

            <TouchableOpacity style={styles.nextBtn} onPress={handleNext}>
              <Text style={styles.nextBtnText}>Continue to Emergency Contacts →</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* Step 2: Emergency Contacts */}
        {step === 2 && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Family & Emergency Contacts</Text>
            <Text style={styles.cardSubtitle}>
              These contacts will be instantly notified and available to ambulance personnel in an emergency.
            </Text>

            <Text style={styles.label}>Contact Person Full Name *</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. Anita Patil"
              placeholderTextColor="#8E8E93"
              value={contactName}
              onChangeText={setContactName}
            />

            <Text style={styles.label}>Relationship *</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. Spouse / Mother / Father / Brother"
              placeholderTextColor="#8E8E93"
              value={relationship}
              onChangeText={setRelationship}
            />

            <Text style={styles.label}>Primary Phone Number *</Text>
            <TextInput
              style={styles.input}
              placeholder="10-digit mobile number"
              placeholderTextColor="#8E8E93"
              value={contactPhone}
              onChangeText={setContactPhone}
              keyboardType="phone-pad"
            />

            <Text style={styles.label}>Alternate Phone Number (Optional)</Text>
            <TextInput
              style={styles.input}
              placeholder="Alternate contact number"
              placeholderTextColor="#8E8E93"
              value={contactAltPhone}
              onChangeText={setContactAltPhone}
              keyboardType="phone-pad"
            />

            <Text style={styles.label}>Emergency Contact Email (Optional)</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. family@example.com"
              placeholderTextColor="#8E8E93"
              value={contactEmail}
              onChangeText={setContactEmail}
              keyboardType="email-address"
              autoCapitalize="none"
            />

            <View style={styles.buttonRow}>
              <TouchableOpacity style={styles.backBtn} onPress={() => setStep(1)}>
                <Text style={styles.backBtnText}>← Back</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.nextBtn, { flex: 2 }]} onPress={handleNext}>
                <Text style={styles.nextBtnText}>Next: Medical Details →</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* Step 3: Medical Information */}
        {step === 3 && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Medical History & Allergies</Text>
            <Text style={styles.cardSubtitle}>
              Shared only with assigned emergency ambulance doctors to administer appropriate care.
            </Text>

            <Text style={styles.label}>Known Drug / Food Allergies</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. Penicillin, Sulfa, Peanuts, None"
              placeholderTextColor="#8E8E93"
              value={allergies}
              onChangeText={setAllergies}
            />

            <Text style={styles.label}>Existing Medical Conditions</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. Diabetes Type 2, Asthma, Hypertension"
              placeholderTextColor="#8E8E93"
              value={existingConditions}
              onChangeText={setExistingConditions}
            />

            <Text style={styles.label}>Current Ongoing Medications</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. Metformin 500mg, Inhaler"
              placeholderTextColor="#8E8E93"
              value={currentMedications}
              onChangeText={setCurrentMedications}
            />

            <Text style={styles.label}>Previous Major Surgeries</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. Bypass surgery (2021), Appendectomy"
              placeholderTextColor="#8E8E93"
              value={previousSurgeries}
              onChangeText={setPreviousSurgeries}
            />

            <Text style={styles.label}>Special Emergency Instructions</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. Pacemaker implanted, Diabetic alert"
              placeholderTextColor="#8E8E93"
              value={specialInstructions}
              onChangeText={setSpecialInstructions}
            />

            <View style={styles.buttonRow}>
              <TouchableOpacity style={styles.backBtn} onPress={() => setStep(2)}>
                <Text style={styles.backBtnText}>← Back</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[styles.nextBtn, { flex: 2 }]} onPress={handleNext}>
                <Text style={styles.nextBtnText}>Next: Permanent Address →</Text>
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* Step 4: Permanent Address */}
        {step === 4 && (
          <View style={styles.card}>
            <Text style={styles.cardTitle}>Permanent Fallback Address</Text>
            <Text style={styles.cardSubtitle}>
              Used automatically if device GPS is ever unavailable or disabled during an emergency.
            </Text>

            <Text style={styles.label}>House / Flat / Building *</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. Flat 302, Lake View Towers"
              placeholderTextColor="#8E8E93"
              value={houseFlat}
              onChangeText={setHouseFlat}
            />

            <Text style={styles.label}>Street / Road *</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. SV Road, Shivaji Nagar"
              placeholderTextColor="#8E8E93"
              value={street}
              onChangeText={setStreet}
            />

            <View style={styles.row}>
              <View style={styles.col}>
                <Text style={styles.label}>City *</Text>
                <TextInput
                  style={styles.input}
                  placeholder="Mumbai"
                  placeholderTextColor="#8E8E93"
                  value={city}
                  onChangeText={setCity}
                />
              </View>

              <View style={styles.col}>
                <Text style={styles.label}>PIN Code *</Text>
                <TextInput
                  style={styles.input}
                  placeholder="400001"
                  placeholderTextColor="#8E8E93"
                  value={pincode}
                  onChangeText={setPincode}
                  keyboardType="numeric"
                />
              </View>
            </View>

            <Text style={styles.label}>Prominent Landmark</Text>
            <TextInput
              style={styles.input}
              placeholder="e.g. Opposite Metro Station"
              placeholderTextColor="#8E8E93"
              value={landmark}
              onChangeText={setLandmark}
            />

            <View style={{ backgroundColor: '#0F172A', borderRadius: 10, padding: 12, marginTop: 10, borderWidth: 1, borderColor: '#334155' }}>
              <Text style={{ color: '#E2E8F0', fontSize: 12, fontWeight: '700' }}>
                Saved Address Coordinates (Optional Fallback with Consent)
              </Text>
              <Text style={{ color: '#94A3B8', fontSize: 11, marginTop: 4 }}>
                {savedCoords
                  ? `Captured: ${savedCoords.latitude.toFixed(5)}, ${savedCoords.longitude.toFixed(5)} (Used only if live GPS is unavailable during SOS)`
                  : 'If you are at your permanent address now, you may consent to save GPS coordinates for emergency fallback.'}
              </Text>
              <TouchableOpacity
                style={{ marginTop: 8, backgroundColor: savedCoordsConsent ? '#065F46' : '#1E40AF', borderRadius: 8, paddingVertical: 8, alignItems: 'center' }}
                onPress={handleCaptureAddressCoords}
                disabled={capturingAddressGps}
              >
                <Text style={{ color: '#fff', fontSize: 12, fontWeight: '700' }}>
                  {capturingAddressGps
                    ? 'Capturing GPS...'
                    : savedCoordsConsent && savedCoords
                    ? '✓ Consent Granted & Coordinates Saved (Tap to Refresh)'
                    : '📍 Save Current Location with My Consent'}
                </Text>
              </TouchableOpacity>
            </View>

            <View style={styles.buttonRow}>
              <TouchableOpacity style={styles.backBtn} onPress={() => setStep(3)}>
                <Text style={styles.backBtnText}>← Back</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.completeBtn, { flex: 2 }]}
                onPress={handleRegister}
                disabled={loading}
              >
                {loading ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.completeBtnText}>Complete Registration & Save</Text>
                )}
              </TouchableOpacity>
            </View>
          </View>
        )}

        {/* Back to Login or Account */}
        <TouchableOpacity
          style={styles.loginLink}
          onPress={onNavigateBack || onNavigateLogin}
        >
          <Text style={styles.loginLinkText}>
            {isAuthenticated ? '← Back to Account & Profile' : 'Already registered? Sign In'}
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
  stepperRow: {
    flexDirection: 'row',
    marginTop: 14,
    gap: 6
  },
  stepBadge: {
    flex: 1,
    paddingVertical: 6,
    borderRadius: 6,
    backgroundColor: '#1E293B',
    alignItems: 'center'
  },
  stepBadgeActive: {
    backgroundColor: '#334155'
  },
  stepBadgeCurrent: {
    backgroundColor: '#0284C7'
  },
  stepBadgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#E2E8F0'
  },
  card: {
    backgroundColor: '#1E293B',
    borderRadius: 16,
    padding: 18,
    marginTop: 10
  },
  cardTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#F8FAFC'
  },
  cardSubtitle: {
    fontSize: 12,
    color: '#94A3B8',
    marginTop: 4,
    marginBottom: 14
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
  row: {
    flexDirection: 'row',
    gap: 10
  },
  col: {
    flex: 1
  },
  genderRow: {
    flexDirection: 'row',
    gap: 4
  },
  chip: {
    flex: 1,
    paddingVertical: 10,
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#334155',
    borderRadius: 6,
    alignItems: 'center'
  },
  chipActive: {
    backgroundColor: '#0284C7',
    borderColor: '#38BDF8'
  },
  chipText: {
    color: '#94A3B8',
    fontSize: 12,
    fontWeight: '600'
  },
  chipTextActive: {
    color: '#FFFFFF'
  },
  bloodRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginVertical: 4
  },
  bloodChip: {
    width: 44,
    height: 38,
    borderRadius: 8,
    backgroundColor: '#0F172A',
    borderWidth: 1,
    borderColor: '#334155',
    alignItems: 'center',
    justifyContent: 'center'
  },
  bloodChipActive: {
    backgroundColor: '#DC2626',
    borderColor: '#EF4444'
  },
  bloodChipText: {
    color: '#94A3B8',
    fontWeight: '700',
    fontSize: 13
  },
  bloodChipTextActive: {
    color: '#FFFFFF'
  },
  nextBtn: {
    backgroundColor: '#0284C7',
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 20
  },
  nextBtnText: {
    color: '#FFFFFF',
    fontWeight: '700',
    fontSize: 15
  },
  buttonRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 20
  },
  backBtn: {
    flex: 1,
    backgroundColor: '#334155',
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center'
  },
  backBtnText: {
    color: '#F8FAFC',
    fontWeight: '700',
    fontSize: 14
  },
  completeBtn: {
    backgroundColor: '#DC2626',
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center'
  },
  completeBtnText: {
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
