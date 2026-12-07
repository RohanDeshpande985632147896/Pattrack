import React, { useState } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  ActivityIndicator,
  Alert,
  ScrollView,
  KeyboardAvoidingView,
  Platform
} from 'react-native';
import { useAuth } from '../../context/AuthContext';
import callService from '../../services/callService';
import { IS_PRODUCTION_BUILD, getSocketBaseUrl } from '../../config/constants';

export default function LoginScreen({
  navigation,
  initialRole = 'patient',
  onNavigateRegisterPatient,
  onNavigateRegisterDriver
}) {
  const { login } = useAuth();
  const [loginRole, setLoginRole] = useState(initialRole === 'driver' ? 'driver' : 'patient');
  const [loginId, setLoginId] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);

  const handleLogin = async () => {
    if (!loginId || !password) {
      Alert.alert('Required Fields', 'Please enter your phone number/email and password.');
      return;
    }

    setLoading(true);
    const result = await login(loginId.trim(), password, loginRole);
    setLoading(false);

    if (!result.success) {
      if (result.code === 'ROLE_NOT_REGISTERED') {
        const currentRoleLabel = loginRole === 'driver' ? 'Driver' : 'Patient';
        const otherRole = loginRole === 'driver' ? 'patient' : 'driver';
        const otherRoleLabel = otherRole === 'driver' ? 'Driver' : 'Patient';
        const isEmail = loginId.includes('@');
        const prefill = isEmail
          ? { email: loginId.trim().toLowerCase(), isSecondRoleFlow: true }
          : { phone: loginId.trim(), isSecondRoleFlow: true };

        Alert.alert(
          `${currentRoleLabel} Profile Not Found`,
          result.message || `This account is not registered as a ${currentRoleLabel} yet.`,
          [
            {
              text: `Switch to ${otherRoleLabel} Sign In`,
              onPress: () => setLoginRole(otherRole)
            },
            {
              text: `Add ${currentRoleLabel} Role`,
              onPress: () =>
                loginRole === 'driver'
                  ? onNavigateRegisterDriver?.(prefill)
                  : onNavigateRegisterPatient?.(prefill)
            },
            { text: 'Cancel', style: 'cancel' }
          ]
        );
        return;
      }
      Alert.alert('Login Failed', result.message || 'Please verify your credentials.');
    }
  };

  // Quick Demo Logins (only valid on locally seeded test DBs, not clean Supabase production)
  const handleQuickLoginPatient = async () => {
    setLoginRole('patient');
    setLoading(true);
    const res = await login('patient@pattrack.com', 'password123', 'patient');
    setLoading(false);
    if (!res.success) {
      const msg = res.message || 'Could not sign in as Patient Demo.';
      Alert.alert(
        'Patient Demo Unavailable',
        msg.toLowerCase().includes('invalid credentials')
          ? 'Demo accounts are not pre-seeded in PostgreSQL/Supabase. Tap "Register as Patient" below to create a test patient account.'
          : msg
      );
    }
  };

  const handleQuickLoginDriver = async () => {
    setLoginRole('driver');
    setLoading(true);
    const res = await login('driver1@pattrack.com', 'password123', 'driver');
    setLoading(false);
    if (!res.success) {
      const msg = res.message || 'Could not sign in as Driver Demo.';
      Alert.alert(
        'Driver Demo Unavailable',
        msg.toLowerCase().includes('invalid credentials')
          ? 'Legacy MySQL demo accounts are not migrated to PostgreSQL/Supabase. Tap "Register as Driver" below to create a new driver account.'
          : msg
      );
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
          <View style={styles.logoBadge}>
            <Text style={styles.logoText}>🚑</Text>
          </View>
          <Text style={styles.appTitle}>PATTRACK</Text>
          <Text style={styles.appSubtitle}>Emergency Ambulance & Patient Response System</Text>
        </View>

        {/* Emergency Helpline Banner */}
        <View style={styles.emergencyBanner}>
          <Text style={styles.emergencyBannerText}>Facing an immediate life-threatening emergency?</Text>
          <TouchableOpacity
            style={styles.call108Btn}
            onPress={() => callService.dialAmbulance108()}
          >
            <Text style={styles.call108BtnText}>📞 DIAL 108 AMBULANCE</Text>
          </TouchableOpacity>
        </View>

        {/* Role-Separated Login Form */}
        <View style={styles.formCard}>
          <View style={styles.roleTabsRow}>
            <TouchableOpacity
              style={[
                styles.roleTab,
                loginRole === 'patient' && styles.roleTabPatientActive
              ]}
              onPress={() => setLoginRole('patient')}
            >
              <Text
                style={[
                  styles.roleTabText,
                  loginRole === 'patient' && styles.roleTabTextActive
                ]}
              >
                👤 Patient Sign In
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[
                styles.roleTab,
                loginRole === 'driver' && styles.roleTabDriverActive
              ]}
              onPress={() => setLoginRole('driver')}
            >
              <Text
                style={[
                  styles.roleTabText,
                  loginRole === 'driver' && styles.roleTabTextActive
                ]}
              >
                🚑 Driver Sign In
              </Text>
            </TouchableOpacity>
          </View>

          <Text style={styles.formTitle}>
            {loginRole === 'driver' ? 'Ambulance Driver Sign In' : 'Patient Emergency Sign In'}
          </Text>
          <Text style={styles.roleSubtitle}>
            {loginRole === 'driver'
              ? 'Separate driver dispatch workspace. Uses your verified Driver profile.'
              : 'Separate patient workspace for SOS dispatch & medical profile.'}
          </Text>

          <Text style={styles.label}>Email Address or Phone Number</Text>
          <TextInput
            style={styles.input}
            placeholder={
              loginRole === 'driver'
                ? 'e.g. driver1@pattrack.com or 9876500001'
                : 'e.g. patient@pattrack.com or 9876500000'
            }
            placeholderTextColor="#8E8E93"
            value={loginId}
            onChangeText={setLoginId}
            autoCapitalize="none"
          />

          <Text style={styles.label}>Password</Text>
          <TextInput
            style={styles.input}
            placeholder="••••••••"
            placeholderTextColor="#8E8E93"
            value={password}
            onChangeText={setPassword}
            secureTextEntry
          />

          <TouchableOpacity
            style={[
              styles.loginButton,
              loginRole === 'driver' ? styles.loginButtonDriver : styles.loginButtonPatient
            ]}
            onPress={handleLogin}
            disabled={loading}
          >
            {loading ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.loginButtonText}>
                {loginRole === 'driver' ? 'Sign In as Driver' : 'Sign In as Patient'}
              </Text>
            )}
          </TouchableOpacity>

          {!IS_PRODUCTION_BUILD && (
            <>
              {/* Quick Demo Logins (Development & Local LAN Testing only) */}
              <View style={styles.divider}>
                <View style={styles.dividerLine} />
                <Text style={styles.dividerText}>QUICK DEMO ACCESS</Text>
                <View style={styles.dividerLine} />
              </View>

              <View style={styles.quickButtonsRow}>
                <TouchableOpacity
                  style={[styles.quickBtn, styles.patientQuickBtn]}
                  onPress={handleQuickLoginPatient}
                  disabled={loading}
                >
                  <Text style={styles.quickBtnText}>👤 Patient Demo</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={[styles.quickBtn, styles.driverQuickBtn]}
                  onPress={handleQuickLoginDriver}
                  disabled={loading}
                >
                  <Text style={styles.quickBtnText}>🚑 Driver Demo</Text>
                </TouchableOpacity>
              </View>
            </>
          )}
        </View>

        {/* Registration Links */}
        <View style={styles.registerContainer}>
          <Text style={styles.noAccountText}>Need an account?</Text>

          <View style={styles.registerButtonsRow}>
            <TouchableOpacity
              style={styles.registerLink}
              onPress={onNavigateRegisterPatient}
            >
              <Text style={styles.registerLinkText}>Register as Patient</Text>
            </TouchableOpacity>

            <Text style={styles.separator}>•</Text>

            <TouchableOpacity
              style={styles.registerLink}
              onPress={onNavigateRegisterDriver}
            >
              <Text style={styles.registerLinkText}>Register as Driver</Text>
            </TouchableOpacity>
          </View>
          {!IS_PRODUCTION_BUILD && (
            <Text style={styles.lanEndpointText}>Backend: {getSocketBaseUrl()}</Text>
          )}
        </View>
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
    padding: 24,
    justifyContent: 'center',
    minHeight: '100%'
  },
  header: {
    alignItems: 'center',
    marginBottom: 20
  },
  logoBadge: {
    width: 72,
    height: 72,
    borderRadius: 36,
    backgroundColor: '#DC2626',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 12,
    shadowColor: '#DC2626',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.5,
    shadowRadius: 10,
    elevation: 8
  },
  logoText: {
    fontSize: 36
  },
  appTitle: {
    fontSize: 28,
    fontWeight: '900',
    color: '#F8FAFC',
    letterSpacing: 2
  },
  appSubtitle: {
    fontSize: 13,
    color: '#94A3B8',
    textAlign: 'center',
    marginTop: 4
  },
  emergencyBanner: {
    backgroundColor: '#7F1D1D',
    borderRadius: 12,
    padding: 14,
    marginBottom: 20,
    borderWidth: 1,
    borderColor: '#EF4444',
    alignItems: 'center'
  },
  emergencyBannerText: {
    color: '#FEE2E2',
    fontSize: 12,
    fontWeight: '600',
    marginBottom: 8
  },
  call108Btn: {
    backgroundColor: '#DC2626',
    paddingVertical: 8,
    paddingHorizontal: 20,
    borderRadius: 8
  },
  call108BtnText: {
    color: '#FFFFFF',
    fontWeight: '800',
    fontSize: 13,
    letterSpacing: 0.5
  },
  formCard: {
    backgroundColor: '#1E293B',
    borderRadius: 16,
    padding: 20,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 8,
    elevation: 4
  },
  formTitle: {
    fontSize: 19,
    fontWeight: '700',
    color: '#F8FAFC',
    marginBottom: 4
  },
  roleTabsRow: {
    flexDirection: 'row',
    backgroundColor: '#0F172A',
    borderRadius: 12,
    padding: 4,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#334155',
    gap: 6
  },
  roleTab: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 9,
    alignItems: 'center'
  },
  roleTabPatientActive: {
    backgroundColor: '#0284C7'
  },
  roleTabDriverActive: {
    backgroundColor: '#059669'
  },
  roleTabText: {
    color: '#94A3B8',
    fontSize: 13,
    fontWeight: '700'
  },
  roleTabTextActive: {
    color: '#FFFFFF'
  },
  roleSubtitle: {
    color: '#94A3B8',
    fontSize: 12,
    marginBottom: 12
  },
  label: {
    color: '#CBD5E1',
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 6,
    marginTop: 8
  },
  input: {
    backgroundColor: '#0F172A',
    borderColor: '#334155',
    borderWidth: 1,
    borderRadius: 10,
    color: '#F8FAFC',
    paddingHorizontal: 14,
    paddingVertical: 12,
    fontSize: 15
  },
  loginButton: {
    backgroundColor: '#DC2626',
    borderRadius: 10,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 20,
    shadowColor: '#DC2626',
    shadowOpacity: 0.4,
    shadowRadius: 6,
    elevation: 4
  },
  loginButtonPatient: {
    backgroundColor: '#0284C7',
    shadowColor: '#0284C7'
  },
  loginButtonDriver: {
    backgroundColor: '#059669',
    shadowColor: '#059669'
  },
  loginButtonText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '700'
  },
  divider: {
    flexDirection: 'row',
    alignItems: 'center',
    marginVertical: 18
  },
  dividerLine: {
    flex: 1,
    height: 1,
    backgroundColor: '#334155'
  },
  dividerText: {
    color: '#64748B',
    fontSize: 11,
    fontWeight: '700',
    marginHorizontal: 10
  },
  quickButtonsRow: {
    flexDirection: 'row',
    gap: 10
  },
  quickBtn: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: 10,
    alignItems: 'center'
  },
  patientQuickBtn: {
    backgroundColor: '#0284C7'
  },
  driverQuickBtn: {
    backgroundColor: '#059669'
  },
  quickBtnText: {
    color: '#FFFFFF',
    fontWeight: '700',
    fontSize: 13
  },
  registerContainer: {
    alignItems: 'center',
    marginTop: 24
  },
  noAccountText: {
    color: '#94A3B8',
    fontSize: 13,
    marginBottom: 8
  },
  registerButtonsRow: {
    flexDirection: 'row',
    alignItems: 'center'
  },
  registerLink: {
    padding: 6
  },
  registerLinkText: {
    color: '#38BDF8',
    fontSize: 14,
    fontWeight: '700'
  },
  separator: {
    color: '#64748B',
    marginHorizontal: 8
  },
  lanEndpointText: {
    color: '#64748B',
    fontSize: 11,
    marginTop: 14
  }
});
