import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ScrollView,
  Alert,
  ActivityIndicator
} from 'react-native';
import { useAuth } from '../../context/AuthContext';
import api from '../../services/api';
import { AMBULANCE_TYPES, BLOOD_GROUPS } from '../../config/constants';
import StateRtoPickerModal from '../../components/StateRtoPickerModal';

export default function AccountProfileScreen({
  onBack,
  onNavigateMedicalProfile,
  onNavigateAddRole,
  onRoleSwitched
}) {
  const {
    user,
    role,
    switchRole,
    changePassword,
    refreshUserProfile,
    logout
  } = useAuth();

  const [activeTab, setActiveTab] = useState('profile'); // 'profile' | 'edit' | 'security'
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Loaded detailed payloads
  const [accountMeta, setAccountMeta] = useState(null);
  const [patientData, setPatientData] = useState(null);
  const [driverData, setDriverData] = useState(null);
  const [driverDocs, setDriverDocs] = useState([]);

  // Patient Edit State
  const [pFullName, setPFullName] = useState('');
  const [pPhone, setPPhone] = useState('');
  const [pDob, setPDob] = useState('');
  const [pGender, setPGender] = useState('Male');
  const [pBloodGroup, setPBloodGroup] = useState('O+');
  const [pHouseFlat, setPHouseFlat] = useState('');
  const [pStreet, setPStreet] = useState('');
  const [pArea, setPArea] = useState('');
  const [pCity, setPCity] = useState('');
  const [pState, setPState] = useState('');
  const [pPincode, setPPincode] = useState('');
  const [pLandmark, setPLandmark] = useState('');

  // Patient Contact Add / Inline Edit State
  const [editingContactId, setEditingContactId] = useState(null);
  const [cName, setCName] = useState('');
  const [cRelation, setCRelation] = useState('Family');
  const [cPhone, setCPhone] = useState('');
  const [cAltPhone, setCAltPhone] = useState('');
  const [cEmail, setCEmail] = useState('');
  const [cIsPrimary, setCIsPrimary] = useState(false);

  // Driver Edit State
  const [dFullName, setDFullName] = useState('');
  const [dPhone, setDPhone] = useState('');
  const [dServiceArea, setDServiceArea] = useState('');
  const [dLicenseNo, setDLicenseNo] = useState('');
  const [dAmbRegNo, setDAmbRegNo] = useState('');
  const [dAmbType, setDAmbType] = useState('Advanced Life Support (ALS)');
  const [dIdentDetails, setDIdentDetails] = useState('');
  const [dEquipDetails, setDEquipDetails] = useState('');
  const [dSelectedRto, setDSelectedRto] = useState({
    stateCode: '',
    stateName: '',
    rtoCode: '',
    rtoName: '',
    rtoOfficeId: null
  });

  // Password Change State
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [changingPassword, setChangingPassword] = useState(false);

  const loadDetailedProfile = useCallback(async () => {
    setLoading(true);
    try {
      if (role === 'patient') {
        const res = await api.get('/patient/profile');
        if (res.success && res.patient) {
          const pt = res.patient;
          setAccountMeta(res.account || null);
          setPatientData(pt);
          setPFullName(pt.full_name || '');
          setPPhone(pt.phone || res.account?.phone || '');
          setPDob(pt.dob ? String(pt.dob).slice(0, 10) : '');
          setPGender(pt.gender || 'Male');
          setPBloodGroup(pt.blood_group || 'O+');

          const addr = pt.permanentAddress || {};
          setPHouseFlat(addr.house_flat || '');
          setPStreet(addr.street || '');
          setPArea(addr.area || '');
          setPCity(addr.city || '');
          setPState(addr.state || '');
          setPPincode(addr.pincode || '');
          setPLandmark(addr.landmark || '');
        }
      } else if (role === 'driver') {
        const res = await api.get('/driver/profile');
        if (res.success && res.driver) {
          const dr = res.driver;
          setAccountMeta(res.account || null);
          setDriverData(dr);
          setDriverDocs(res.documents || []);
          setDFullName(dr.full_name || '');
          setDPhone(dr.phone_number || res.account?.phone || '');
          setDServiceArea(dr.service_area || '');
          setDLicenseNo(dr.driving_license_no || '');
          setDAmbRegNo(dr.registration_number || '');
          setDAmbType(dr.ambulance_type || 'Advanced Life Support (ALS)');
          setDIdentDetails(dr.identification_details || '');
          setDEquipDetails(dr.equipment_details || '');
          setDSelectedRto({
            stateCode: dr.rto_state_code || dr.selected_state_code || (dr.rto_code ? String(dr.rto_code).split('-')[0] : ''),
            stateName: dr.rto_state || dr.selected_state_name || '',
            rtoCode: dr.rto_code || dr.selected_rto_code || '',
            rtoName: dr.rto_office_name || dr.selected_rto_name || '',
            rtoOfficeId: dr.assigned_rto_office_id || dr.rto_office_id || null
          });
        }
      }
    } catch (err) {
      Alert.alert('Profile Load Error', err.message || 'Unable to load profile details right now.');
    } finally {
      setLoading(false);
    }
  }, [role]);

  useEffect(() => {
    loadDetailedProfile();
  }, [loadDetailedProfile]);

  const rolesList = accountMeta?.roles || user?.roles || [role].filter(Boolean);
  const otherRole = role === 'patient' ? 'driver' : 'patient';
  const hasOtherRole = rolesList.includes(otherRole);

  // ─── Save Patient Profile ────────────────────────────────────────
  const handleSavePatientProfile = async () => {
    if (!pFullName.trim() || !pPhone.trim() || !pBloodGroup.trim()) {
      Alert.alert('Required Fields', 'Full Name, Phone, and Blood Group are required.');
      return;
    }

    setSaving(true);
    try {
      const payload = {
        fullName: pFullName.trim(),
        phone: pPhone.trim(),
        dob: pDob.trim() || undefined,
        gender: pGender,
        bloodGroup: pBloodGroup,
        permanentAddress: {
          houseFlat: pHouseFlat.trim(),
          street: pStreet.trim(),
          area: pArea.trim(),
          city: pCity.trim(),
          state: pState.trim(),
          pincode: pPincode.trim(),
          landmark: pLandmark.trim()
        }
      };

      const res = await api.put('/patient/profile', payload);
      if (res.success) {
        await refreshUserProfile();
        await loadDetailedProfile();
        Alert.alert('Saved', res.message || 'Patient profile updated successfully.');
        setActiveTab('profile');
      }
    } catch (err) {
      Alert.alert('Update Failed', err.message || 'Could not update patient profile.');
    } finally {
      setSaving(false);
    }
  };

  // ─── Save Emergency Contact ──────────────────────────────────────
  const startEditContact = (contact) => {
    setEditingContactId(contact.id);
    setCName(contact.full_name || '');
    setCRelation(contact.relationship || 'Family');
    setCPhone(contact.phone_number || '');
    setCAltPhone(contact.alt_phone_number || '');
    setCEmail(contact.email || '');
    setCIsPrimary(!!contact.is_primary);
  };

  const resetContactForm = () => {
    setEditingContactId(null);
    setCName('');
    setCRelation('Family');
    setCPhone('');
    setCAltPhone('');
    setCEmail('');
    setCIsPrimary(false);
  };

  const handleSaveContact = async () => {
    if (!cName.trim() || !cRelation.trim() || !cPhone.trim()) {
      Alert.alert('Contact Required', 'Name, relationship, and phone number are required.');
      return;
    }
    setSaving(true);
    try {
      const body = {
        fullName: cName.trim(),
        relationship: cRelation.trim(),
        phoneNumber: cPhone.trim(),
        altPhoneNumber: cAltPhone.trim() || null,
        email: cEmail.trim() || null,
        isPrimary: cIsPrimary
      };
      if (editingContactId) {
        await api.put(`/patient/contacts/${editingContactId}`, body);
        Alert.alert('Contact Updated', 'Emergency contact updated successfully.');
      } else {
        await api.post('/patient/contacts', body);
        Alert.alert('Contact Added', 'Emergency contact added successfully.');
      }
      resetContactForm();
      await loadDetailedProfile();
    } catch (err) {
      Alert.alert('Contact Error', err.message || 'Could not save emergency contact.');
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteContact = (contact) => {
    Alert.alert(
      'Delete Emergency Contact',
      `Remove ${contact.full_name} (${contact.phone_number}) from your emergency contacts?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete',
          style: 'destructive',
          onPress: async () => {
            try {
              await api.delete(`/patient/contacts/${contact.id}`);
              if (editingContactId === contact.id) resetContactForm();
              await loadDetailedProfile();
            } catch (err) {
              Alert.alert('Cannot Delete', err.message || 'Could not delete emergency contact.');
            }
          }
        }
      ]
    );
  };

  // ─── Save Driver Profile (with Re-Verification Guard) ───────────
  const submitDriverUpdate = async (confirmReverification = false) => {
    if (!dFullName.trim() || !dPhone.trim()) {
      Alert.alert('Required Fields', 'Driver name and contact phone number are required.');
      return;
    }
    if (!dSelectedRto.stateCode || !dSelectedRto.rtoCode) {
      Alert.alert('State & RTO Mandatory', 'Please select both your State / UT and RTO Office.');
      return;
    }

    setSaving(true);
    try {
      const res = await api.put('/driver/profile', {
        fullName: dFullName.trim(),
        phoneNumber: dPhone.trim(),
        serviceArea: dServiceArea.trim(),
        drivingLicenseNo: dLicenseNo.trim(),
        ambulanceRegistrationNumber: dAmbRegNo.trim().toUpperCase(),
        ambulanceType: dAmbType,
        identificationDetails: dIdentDetails.trim(),
        equipmentDetails: dEquipDetails.trim(),
        stateCode: dSelectedRto.stateCode,
        rtoCode: dSelectedRto.rtoCode,
        ...(dSelectedRto.rtoOfficeId ? { rtoOfficeId: dSelectedRto.rtoOfficeId } : {}),
        confirmReverification
      });

      if (res.success) {
        await refreshUserProfile();
        await loadDetailedProfile();
        Alert.alert('Saved', res.message || 'Driver profile updated successfully.');
        setActiveTab('profile');
      }
    } catch (err) {
      if (err.code === 'REVERIFICATION_CONFIRMATION_REQUIRED' && !confirmReverification) {
        Alert.alert(
          'Re-Verification Required',
          err.message ||
            'Changing your driving licence, vehicle registration, ambulance type, or RTO office resets your verification status to Pending until an RTO Officer re-verifies your credentials.\n\nProceed with this change?',
          [
            { text: 'Keep Current', style: 'cancel' },
            {
              text: 'Update & Re-Verify',
              style: 'destructive',
              onPress: () => submitDriverUpdate(true)
            }
          ]
        );
      } else {
        Alert.alert('Update Failed', err.message || 'Could not update driver profile.');
      }
    } finally {
      setSaving(false);
    }
  };

  // ─── Switch Role / Add Role / Change Password / Logout ──────────
  const handleSwitchRole = async () => {
    setSaving(true);
    const res = await switchRole(otherRole);
    setSaving(false);

    if (!res.success) {
      Alert.alert('Cannot Switch Role', res.message || `Could not switch to ${otherRole} mode.`);
      return;
    }

    if (onRoleSwitched) {
      onRoleSwitched(res.role);
    }
  };

  const handleChangePassword = async () => {
    if (!currentPassword || !newPassword || !confirmPassword) {
      Alert.alert('Required Fields', 'Please enter current password, new password, and confirmation.');
      return;
    }
    if (newPassword.length < 6) {
      Alert.alert('Weak Password', 'New password must be at least 6 characters long.');
      return;
    }
    if (newPassword !== confirmPassword) {
      Alert.alert('Mismatch', 'New password and confirmation do not match.');
      return;
    }

    setChangingPassword(true);
    const res = await changePassword(currentPassword, newPassword);
    setChangingPassword(false);

    if (res.success) {
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      Alert.alert('Password Changed', res.message || 'Password updated and other sessions invalidated.');
    } else {
      Alert.alert('Password Change Failed', res.message || 'Check your current password and try again.');
    }
  };

  const handleConfirmLogout = () => {
    Alert.alert(
      'Log Out of Pattrack',
      'Your profile, medical card, and uploaded documents stay safely saved. You can sign back in anytime.',
      [
        { text: 'Stay Signed In', style: 'cancel' },
        {
          text: 'Log Out',
          style: 'destructive',
          onPress: () => logout()
        }
      ]
    );
  };

  return (
    <View style={styles.container}>
      {/* Header */}
      <View style={styles.topBar}>
        <TouchableOpacity style={styles.backBtn} onPress={onBack}>
          <Text style={styles.backBtnText}>← Back</Text>
        </TouchableOpacity>
        <View style={{ flex: 1, marginLeft: 10 }}>
          <Text style={styles.topTitle}>Account & Profile</Text>
          <Text style={styles.topSubtitle}>
            {accountMeta?.email || user?.email || ''} •{' '}
            {role === 'driver' ? '🚑 Driver Mode' : '👤 Patient Mode'}
          </Text>
        </View>
      </View>

      {/* Section Tabs */}
      <View style={styles.tabRow}>
        {[
          { key: 'profile', label: 'My Profile' },
          { key: 'edit', label: 'Edit Info' },
          { key: 'security', label: 'Account & Security' }
        ].map((t) => (
          <TouchableOpacity
            key={t.key}
            style={[styles.tabBtn, activeTab === t.key && styles.tabBtnActive]}
            onPress={() => setActiveTab(t.key)}
          >
            <Text style={[styles.tabText, activeTab === t.key && styles.tabTextActive]}>
              {t.label}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {loading ? (
        <View style={styles.centerBox}>
          <ActivityIndicator size="large" color="#38BDF8" />
          <Text style={styles.loadingText}>Loading account profile...</Text>
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.scrollContent}>
          {/* TAB 1: MY PROFILE */}
          {activeTab === 'profile' && (
            <>
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Account Overview</Text>
                <View style={styles.infoRow}>
                  <Text style={styles.infoLabel}>Email</Text>
                  <Text style={styles.infoValue}>{accountMeta?.email || user?.email}</Text>
                </View>
                <View style={styles.infoRow}>
                  <Text style={styles.infoLabel}>Phone</Text>
                  <Text style={styles.infoValue}>{accountMeta?.phone || user?.phone}</Text>
                </View>
                <View style={styles.infoRow}>
                  <Text style={styles.infoLabel}>Active Role</Text>
                  <Text style={styles.rolePill}>
                    {role === 'driver' ? 'AMBULANCE DRIVER' : 'PATIENT'}
                  </Text>
                </View>
                <View style={styles.infoRow}>
                  <Text style={styles.infoLabel}>Registered Roles</Text>
                  <Text style={styles.infoValue}>{rolesList.join(', ')}</Text>
                </View>
              </View>

              {role === 'patient' && patientData && (
                <>
                  <View style={styles.card}>
                    <View style={styles.cardHeaderRow}>
                      <Text style={styles.cardTitle}>Patient Details</Text>
                      <TouchableOpacity onPress={() => setActiveTab('edit')}>
                        <Text style={styles.linkAction}>✏️ Edit</Text>
                      </TouchableOpacity>
                    </View>
                    <Text style={styles.detailLine}>Name: {patientData.full_name}</Text>
                    <Text style={styles.detailLine}>Blood Group: {patientData.blood_group}</Text>
                    <Text style={styles.detailLine}>Gender: {patientData.gender} • Age: {patientData.age}</Text>
                    <Text style={styles.detailLine}>
                      DOB: {patientData.dob ? String(patientData.dob).slice(0, 10) : 'N/A'}
                    </Text>

                    {patientData.permanentAddress && (
                      <View style={styles.subBox}>
                        <Text style={styles.subBoxTitle}>Permanent Address</Text>
                        <Text style={styles.subBoxText}>
                          {[
                            patientData.permanentAddress.house_flat,
                            patientData.permanentAddress.street,
                            patientData.permanentAddress.area,
                            patientData.permanentAddress.city,
                            patientData.permanentAddress.state,
                            patientData.permanentAddress.pincode
                          ]
                            .filter(Boolean)
                            .join(', ')}
                        </Text>
                      </View>
                    )}

                    {onNavigateMedicalProfile && (
                      <TouchableOpacity
                        style={styles.secondaryActionBtn}
                        onPress={onNavigateMedicalProfile}
                      >
                        <Text style={styles.secondaryActionText}>
                          📋 Open Full Medical Card & SOS Contacts
                        </Text>
                      </TouchableOpacity>
                    )}
                  </View>

                  <View style={styles.card}>
                    <Text style={styles.cardTitle}>
                      Emergency Contacts ({patientData.emergencyContacts?.length || 0})
                    </Text>
                    {(patientData.emergencyContacts || []).map((c) => (
                      <View key={c.id} style={styles.contactRow}>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.contactName}>
                            {c.full_name} {c.is_primary ? '⭐ Primary' : ''}
                          </Text>
                          <Text style={styles.contactMeta}>
                            {c.relationship} • {c.phone_number}
                          </Text>
                        </View>
                      </View>
                    ))}
                  </View>
                </>
              )}

              {role === 'driver' && driverData && (
                <>
                  <View style={styles.card}>
                    <View style={styles.cardHeaderRow}>
                      <Text style={styles.cardTitle}>Driver & Ambulance Details</Text>
                      <TouchableOpacity onPress={() => setActiveTab('edit')}>
                        <Text style={styles.linkAction}>✏️ Edit</Text>
                      </TouchableOpacity>
                    </View>
                    <Text style={styles.detailLine}>Full Name: {driverData.full_name}</Text>
                    <Text style={styles.detailLine}>
                      Verification:{' '}
                      <Text style={{ fontWeight: '800', color: driverData.verification_status === 'verified' ? '#4ADE80' : '#FBBF24' }}>
                        {String(driverData.verification_status || 'pending').toUpperCase()}
                      </Text>
                    </Text>
                    <Text style={styles.detailLine}>Driving Licence: {driverData.driving_license_no}</Text>
                    <Text style={styles.detailLine}>Service Area: {driverData.service_area || 'Not set'}</Text>
                    <Text style={styles.detailLine}>
                      RTO Jurisdiction:{' '}
                      {driverData.rto_code
                        ? `${driverData.rto_code} — ${driverData.rto_office_name}${driverData.rto_state ? ` (${driverData.rto_state})` : ''}`
                        : 'Unassigned'}
                    </Text>
                    <Text style={styles.detailLine}>
                      Ambulance: {driverData.registration_number || 'N/A'} ({driverData.ambulance_type || 'N/A'})
                    </Text>
                    <Text style={styles.detailLine}>Equipment: {driverData.equipment_details || 'Not specified'}</Text>
                  </View>

                  <View style={styles.card}>
                    <Text style={styles.cardTitle}>Submitted Verification Documents ({driverDocs.length})</Text>
                    {driverDocs.length === 0 ? (
                      <Text style={styles.mutedText}>No verification documents uploaded yet.</Text>
                    ) : (
                      driverDocs.map((doc) => (
                        <View key={doc.id} style={styles.contactRow}>
                          <View style={{ flex: 1 }}>
                            <Text style={styles.contactName}>
                              {doc.document_type === 'driving_license'
                                ? '🪪 Driving Licence'
                                : doc.document_type === 'vehicle_rc'
                                ? '📄 Vehicle RC'
                                : '📁 Supporting Document'}
                            </Text>
                            <Text style={styles.contactMeta}>
                              {doc.file_name} • Status: {String(doc.verification_status || 'pending').toUpperCase()}
                            </Text>
                          </View>
                        </View>
                      ))
                    )}
                  </View>
                </>
              )}
            </>
          )}

          {/* TAB 2: EDIT INFORMATION */}
          {activeTab === 'edit' && role === 'patient' && (
            <>
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Edit Personal & Address Info</Text>

                <Text style={styles.label}>Full Name *</Text>
                <TextInput style={styles.input} value={pFullName} onChangeText={setPFullName} />

                <Text style={styles.label}>Phone Number *</Text>
                <TextInput
                  style={styles.input}
                  value={pPhone}
                  onChangeText={setPPhone}
                  keyboardType="phone-pad"
                />

                <View style={styles.twoCol}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.label}>DOB (YYYY-MM-DD)</Text>
                    <TextInput style={styles.input} value={pDob} onChangeText={setPDob} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.label}>Gender</Text>
                    <View style={styles.chipWrap}>
                      {['Male', 'Female', 'Other'].map((g) => (
                        <TouchableOpacity
                          key={g}
                          style={[styles.chip, pGender === g && styles.chipActive]}
                          onPress={() => setPGender(g)}
                        >
                          <Text style={[styles.chipText, pGender === g && styles.chipTextActive]}>{g}</Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                  </View>
                </View>

                <Text style={styles.label}>Blood Group *</Text>
                <View style={styles.chipWrap}>
                  {BLOOD_GROUPS.map((bg) => (
                    <TouchableOpacity
                      key={bg}
                      style={[styles.chip, pBloodGroup === bg && styles.chipActive]}
                      onPress={() => setPBloodGroup(bg)}
                    >
                      <Text style={[styles.chipText, pBloodGroup === bg && styles.chipTextActive]}>{bg}</Text>
                    </TouchableOpacity>
                  ))}
                </View>

                <Text style={styles.sectionDividerTitle}>Permanent Address</Text>
                <Text style={styles.label}>House / Flat / Building</Text>
                <TextInput style={styles.input} value={pHouseFlat} onChangeText={setPHouseFlat} />
                <Text style={styles.label}>Street / Road</Text>
                <TextInput style={styles.input} value={pStreet} onChangeText={setPStreet} />
                <Text style={styles.label}>Area / Locality</Text>
                <TextInput style={styles.input} value={pArea} onChangeText={setPArea} />
                <View style={styles.twoCol}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.label}>City</Text>
                    <TextInput style={styles.input} value={pCity} onChangeText={setPCity} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.label}>PIN Code</Text>
                    <TextInput style={styles.input} value={pPincode} onChangeText={setPPincode} keyboardType="numeric" />
                  </View>
                </View>
                <Text style={styles.label}>State</Text>
                <TextInput style={styles.input} value={pState} onChangeText={setPState} />
                <Text style={styles.label}>Landmark</Text>
                <TextInput style={styles.input} value={pLandmark} onChangeText={setPLandmark} />

                <TouchableOpacity
                  style={styles.primarySaveBtn}
                  onPress={handleSavePatientProfile}
                  disabled={saving}
                >
                  {saving ? (
                    <ActivityIndicator color="#fff" />
                  ) : (
                    <Text style={styles.primarySaveText}>💾 Save Patient Information</Text>
                  )}
                </TouchableOpacity>
              </View>

              {/* Emergency Contacts CRUD */}
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Manage Emergency Contacts</Text>
                {(patientData?.emergencyContacts || []).map((c) => (
                  <View key={c.id} style={styles.contactManageRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.contactName}>
                        {c.full_name} {c.is_primary ? '⭐' : ''}
                      </Text>
                      <Text style={styles.contactMeta}>
                        {c.relationship} • {c.phone_number}
                      </Text>
                    </View>
                    <TouchableOpacity style={styles.miniBtn} onPress={() => startEditContact(c)}>
                      <Text style={styles.miniBtnText}>Edit</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.miniBtn, { backgroundColor: '#7F1D1D', marginLeft: 6 }]}
                      onPress={() => handleDeleteContact(c)}
                    >
                      <Text style={styles.miniBtnText}>Delete</Text>
                    </TouchableOpacity>
                  </View>
                ))}

                <Text style={styles.sectionDividerTitle}>
                  {editingContactId ? 'Update Selected Contact' : 'Add New Emergency Contact'}
                </Text>
                <Text style={styles.label}>Contact Name *</Text>
                <TextInput style={styles.input} value={cName} onChangeText={setCName} />
                <View style={styles.twoCol}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.label}>Relationship *</Text>
                    <TextInput style={styles.input} value={cRelation} onChangeText={setCRelation} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.label}>Phone Number *</Text>
                    <TextInput
                      style={styles.input}
                      value={cPhone}
                      onChangeText={setCPhone}
                      keyboardType="phone-pad"
                    />
                  </View>
                </View>
                <TouchableOpacity
                  style={styles.checkboxRow}
                  onPress={() => setCIsPrimary(!cIsPrimary)}
                >
                  <Text style={styles.checkboxText}>
                    {cIsPrimary ? '☑️ Primary Emergency Contact' : '⬜ Set as Primary Contact'}
                  </Text>
                </TouchableOpacity>

                <View style={styles.twoCol}>
                  {editingContactId && (
                    <TouchableOpacity style={styles.cancelSmallBtn} onPress={resetContactForm}>
                      <Text style={styles.cancelSmallText}>Cancel Edit</Text>
                    </TouchableOpacity>
                  )}
                  <TouchableOpacity
                    style={[styles.primarySaveBtn, { flex: 1, marginTop: 8 }]}
                    onPress={handleSaveContact}
                    disabled={saving}
                  >
                    <Text style={styles.primarySaveText}>
                      {editingContactId ? 'Update Contact' : '+ Add Contact'}
                    </Text>
                  </TouchableOpacity>
                </View>
              </View>
            </>
          )}

          {activeTab === 'edit' && role === 'driver' && (
            <View style={styles.card}>
              <Text style={styles.cardTitle}>Edit Driver & Ambulance Details</Text>
              <View style={styles.warningNote}>
                <Text style={styles.warningNoteText}>
                  Note: Updating verified Driving Licence, Vehicle Registration, Ambulance Type, or RTO Office resets verification to Pending for RTO re-review.
                </Text>
              </View>

              <Text style={styles.label}>Full Name *</Text>
              <TextInput style={styles.input} value={dFullName} onChangeText={setDFullName} />

              <Text style={styles.label}>Contact Phone Number *</Text>
              <TextInput
                style={styles.input}
                value={dPhone}
                onChangeText={setDPhone}
                keyboardType="phone-pad"
              />

              <Text style={styles.label}>Operational Service Area</Text>
              <TextInput style={styles.input} value={dServiceArea} onChangeText={setDServiceArea} />

              <Text style={styles.label}>Driving Licence Number *</Text>
              <TextInput
                style={styles.input}
                value={dLicenseNo}
                onChangeText={setDLicenseNo}
                autoCapitalize="characters"
              />

              <Text style={styles.label}>Ambulance Registration Number *</Text>
              <TextInput
                style={styles.input}
                value={dAmbRegNo}
                onChangeText={setDAmbRegNo}
                autoCapitalize="characters"
              />

              <Text style={styles.label}>Ambulance Type *</Text>
              <View style={styles.chipWrap}>
                {AMBULANCE_TYPES.map((type) => (
                  <TouchableOpacity
                    key={type}
                    style={[styles.chip, dAmbType === type && styles.chipActive]}
                    onPress={() => setDAmbType(type)}
                  >
                    <Text style={[styles.chipText, dAmbType === type && styles.chipTextActive]}>{type}</Text>
                  </TouchableOpacity>
                ))}
              </View>

              <StateRtoPickerModal
                value={dSelectedRto}
                onChange={setDSelectedRto}
                stateLabel="Assigned State / Union Territory *"
                rtoLabel="Assigned RTO Office *"
              />

              <Text style={styles.label}>Vehicle Identification Details</Text>
              <TextInput style={styles.input} value={dIdentDetails} onChangeText={setDIdentDetails} />

              <Text style={styles.label}>Onboard Medical Equipment</Text>
              <TextInput style={styles.input} value={dEquipDetails} onChangeText={setDEquipDetails} />

              <TouchableOpacity
                style={styles.primarySaveBtn}
                onPress={() => submitDriverUpdate(false)}
                disabled={saving}
              >
                {saving ? (
                  <ActivityIndicator color="#fff" />
                ) : (
                  <Text style={styles.primarySaveText}>💾 Save Driver Information</Text>
                )}
              </TouchableOpacity>
            </View>
          )}

          {/* TAB 3: ACCOUNT, MULTI-ROLE SWITCHING, PASSWORD & LOGOUT */}
          {activeTab === 'security' && (
            <>
              <View style={styles.card}>
                <Text style={styles.cardTitle}>Multi-Role Account Access</Text>
                <Text style={styles.mutedText}>
                  Your Pattrack account supports both Patient and Ambulance Driver profiles under one verified identity.
                </Text>

                {hasOtherRole ? (
                  <TouchableOpacity
                    style={[styles.switchRoleBtn, saving && { opacity: 0.7 }]}
                    onPress={handleSwitchRole}
                    disabled={saving}
                  >
                    <Text style={styles.switchRoleText}>
                      {otherRole === 'driver'
                        ? '🚑 Switch to Driver Mode'
                        : '👤 Switch to Patient Mode'}
                    </Text>
                  </TouchableOpacity>
                ) : (
                  <TouchableOpacity
                    style={styles.addRoleBtn}
                    onPress={() =>
                      onNavigateAddRole?.(otherRole, {
                        fullName: patientData?.full_name || driverData?.full_name || '',
                        email: accountMeta?.email || user?.email || '',
                        phone: accountMeta?.phone || user?.phone || '',
                        isSecondRoleFlow: true
                      })
                    }
                  >
                    <Text style={styles.addRoleText}>
                      {otherRole === 'driver'
                        ? '+ Register as Ambulance Driver on This Account'
                        : '+ Add Patient SOS Profile to This Account'}
                    </Text>
                  </TouchableOpacity>
                )}
              </View>

              <View style={styles.card}>
                <Text style={styles.cardTitle}>Change Password</Text>
                <Text style={styles.label}>Current Password *</Text>
                <TextInput
                  style={styles.input}
                  value={currentPassword}
                  onChangeText={setCurrentPassword}
                  secureTextEntry
                  placeholder="Enter current password"
                  placeholderTextColor="#64748B"
                />

                <Text style={styles.label}>New Password (min 6 characters) *</Text>
                <TextInput
                  style={styles.input}
                  value={newPassword}
                  onChangeText={setNewPassword}
                  secureTextEntry
                  placeholder="Enter new password"
                  placeholderTextColor="#64748B"
                />

                <Text style={styles.label}>Confirm New Password *</Text>
                <TextInput
                  style={styles.input}
                  value={confirmPassword}
                  onChangeText={setConfirmPassword}
                  secureTextEntry
                  placeholder="Re-enter new password"
                  placeholderTextColor="#64748B"
                />

                <TouchableOpacity
                  style={styles.primarySaveBtn}
                  onPress={handleChangePassword}
                  disabled={changingPassword}
                >
                  {changingPassword ? (
                    <ActivityIndicator color="#fff" />
                  ) : (
                    <Text style={styles.primarySaveText}>🔐 Update Password</Text>
                  )}
                </TouchableOpacity>
              </View>

              <View style={[styles.card, { borderColor: '#7F1D1D', borderWidth: 1 }]}>
                <Text style={styles.cardTitle}>Session & Logout</Text>
                <Text style={styles.mutedText}>
                  Logging out invalidates active session tokens on this device while preserving all medical records, documents, and emergency history.
                </Text>
                <TouchableOpacity style={styles.logoutFullBtn} onPress={handleConfirmLogout}>
                  <Text style={styles.logoutFullText}>🚪 Secure Log Out</Text>
                </TouchableOpacity>
              </View>
            </>
          )}
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0F172A' },
  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#1E293B',
    paddingTop: 48,
    paddingBottom: 14,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: '#334155'
  },
  backBtn: { backgroundColor: '#334155', paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8 },
  backBtnText: { color: '#F8FAFC', fontWeight: '700', fontSize: 13 },
  topTitle: { color: '#F8FAFC', fontSize: 18, fontWeight: '800' },
  topSubtitle: { color: '#94A3B8', fontSize: 12, marginTop: 2 },
  tabRow: {
    flexDirection: 'row',
    padding: 10,
    gap: 8,
    backgroundColor: '#1E293B',
    borderBottomWidth: 1,
    borderBottomColor: '#334155'
  },
  tabBtn: {
    flex: 1,
    paddingVertical: 9,
    borderRadius: 8,
    backgroundColor: '#0F172A',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#334155'
  },
  tabBtnActive: { backgroundColor: '#0284C7', borderColor: '#38BDF8' },
  tabText: { color: '#94A3B8', fontWeight: '700', fontSize: 12 },
  tabTextActive: { color: '#FFFFFF' },
  centerBox: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  loadingText: { color: '#94A3B8', marginTop: 10, fontSize: 13 },
  scrollContent: { padding: 14, paddingBottom: 44 },
  card: {
    backgroundColor: '#1E293B',
    borderRadius: 14,
    padding: 16,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#334155'
  },
  cardHeaderRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 },
  cardTitle: { color: '#F8FAFC', fontSize: 16, fontWeight: '800', marginBottom: 10 },
  linkAction: { color: '#38BDF8', fontWeight: '700', fontSize: 13 },
  infoRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 7,
    borderBottomWidth: 1,
    borderBottomColor: '#334155'
  },
  infoLabel: { color: '#94A3B8', fontSize: 13 },
  infoValue: { color: '#F8FAFC', fontSize: 13, fontWeight: '600' },
  rolePill: {
    color: '#38BDF8',
    fontSize: 11,
    fontWeight: '800',
    backgroundColor: '#0C4A6E',
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: 10
  },
  detailLine: { color: '#E2E8F0', fontSize: 13, marginBottom: 6 },
  subBox: {
    backgroundColor: '#0F172A',
    borderRadius: 10,
    padding: 10,
    marginTop: 8,
    borderWidth: 1,
    borderColor: '#334155'
  },
  subBoxTitle: { color: '#CBD5E1', fontSize: 12, fontWeight: '700', marginBottom: 3 },
  subBoxText: { color: '#94A3B8', fontSize: 12, lineHeight: 18 },
  secondaryActionBtn: {
    marginTop: 12,
    backgroundColor: '#0C4A6E',
    borderRadius: 10,
    paddingVertical: 11,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#0284C7'
  },
  secondaryActionText: { color: '#BAE6FD', fontWeight: '700', fontSize: 13 },
  contactRow: {
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#334155'
  },
  contactManageRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#334155'
  },
  contactName: { color: '#F8FAFC', fontWeight: '700', fontSize: 14 },
  contactMeta: { color: '#94A3B8', fontSize: 12, marginTop: 2 },
  miniBtn: { backgroundColor: '#0284C7', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6 },
  miniBtnText: { color: '#FFFFFF', fontSize: 12, fontWeight: '700' },
  label: { color: '#CBD5E1', fontSize: 12, fontWeight: '700', marginTop: 10, marginBottom: 5 },
  input: {
    backgroundColor: '#0F172A',
    borderColor: '#334155',
    borderWidth: 1,
    borderRadius: 9,
    color: '#F8FAFC',
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14
  },
  twoCol: { flexDirection: 'row', gap: 10 },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 },
  chip: {
    backgroundColor: '#0F172A',
    borderColor: '#334155',
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
    borderRadius: 8
  },
  chipActive: { backgroundColor: '#0284C7', borderColor: '#38BDF8' },
  chipText: { color: '#CBD5E1', fontSize: 12, fontWeight: '600' },
  chipTextActive: { color: '#FFFFFF', fontWeight: '700' },
  sectionDividerTitle: {
    color: '#38BDF8',
    fontSize: 13,
    fontWeight: '800',
    marginTop: 16,
    marginBottom: 4
  },
  checkboxRow: { marginTop: 10, paddingVertical: 6 },
  checkboxText: { color: '#E2E8F0', fontSize: 13, fontWeight: '600' },
  primarySaveBtn: {
    backgroundColor: '#059669',
    borderRadius: 10,
    paddingVertical: 13,
    alignItems: 'center',
    marginTop: 16
  },
  primarySaveText: { color: '#FFFFFF', fontWeight: '800', fontSize: 14 },
  cancelSmallBtn: {
    backgroundColor: '#334155',
    borderRadius: 10,
    paddingVertical: 13,
    paddingHorizontal: 14,
    justifyContent: 'center',
    marginTop: 16
  },
  cancelSmallText: { color: '#F8FAFC', fontWeight: '700', fontSize: 13 },
  warningNote: {
    backgroundColor: '#451A03',
    borderWidth: 1,
    borderColor: '#D97706',
    borderRadius: 10,
    padding: 10,
    marginBottom: 8
  },
  warningNoteText: { color: '#FDE68A', fontSize: 12, lineHeight: 17 },
  mutedText: { color: '#94A3B8', fontSize: 13, lineHeight: 19, marginBottom: 12 },
  switchRoleBtn: {
    backgroundColor: '#0284C7',
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center'
  },
  switchRoleText: { color: '#FFFFFF', fontWeight: '800', fontSize: 14 },
  addRoleBtn: {
    backgroundColor: '#0F172A',
    borderColor: '#38BDF8',
    borderWidth: 1,
    borderRadius: 10,
    paddingVertical: 13,
    alignItems: 'center'
  },
  addRoleText: { color: '#38BDF8', fontWeight: '800', fontSize: 13 },
  logoutFullBtn: {
    backgroundColor: '#DC2626',
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center'
  },
  logoutFullText: { color: '#FFFFFF', fontWeight: '800', fontSize: 14 }
});
