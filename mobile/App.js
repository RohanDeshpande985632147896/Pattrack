import React, { useState, useEffect } from 'react';
import { StatusBar } from 'expo-status-bar';
import { StyleSheet, View, ActivityIndicator } from 'react-native';
import { AuthProvider, useAuth } from './src/context/AuthContext';
import { EmergencyProvider } from './src/context/EmergencyContext';

// Auth Screens
import LoginScreen from './src/screens/auth/LoginScreen';
import PatientRegisterScreen from './src/screens/auth/PatientRegisterScreen';
import DriverRegisterScreen from './src/screens/auth/DriverRegisterScreen';

// Shared Screens
import AccountProfileScreen from './src/screens/common/AccountProfileScreen';

// Patient Screens
import PatientDashboardScreen from './src/screens/patient/PatientDashboardScreen';
import ActiveEmergencyScreen from './src/screens/patient/ActiveEmergencyScreen';
import MedicalProfileScreen from './src/screens/patient/MedicalProfileScreen';

// Driver Screens
import DriverDashboardScreen from './src/screens/driver/DriverDashboardScreen';
import DriverNavigationScreen from './src/screens/driver/DriverNavigationScreen';
import HospitalSelectionScreen from './src/screens/driver/HospitalSelectionScreen';
import TripHistoryScreen from './src/screens/driver/TripHistoryScreen';

function MainNavigator() {
  const { isAuthenticated, role, isLoading } = useAuth();

  // Screen routing states
  const [authScreen, setAuthScreen] = useState('login'); // 'login' | 'register_patient' | 'register_driver'
  const [authInitialRole, setAuthInitialRole] = useState('patient');
  const [authPrefill, setAuthPrefill] = useState(null);
  const [patientScreen, setPatientScreen] = useState('dashboard'); // 'dashboard' | 'active_emergency' | 'medical_profile' | 'account_profile'
  const [driverScreen, setDriverScreen] = useState('dashboard'); // 'dashboard' | 'navigation' | 'hospital_selection' | 'trip_history' | 'account_profile'
  const [addRoleMode, setAddRoleMode] = useState(null); // null | 'patient' | 'driver'
  const [addRolePrefill, setAddRolePrefill] = useState(null);
  const [activeDriverTrip, setActiveDriverTrip] = useState(null);

  useEffect(() => {
    setPatientScreen('dashboard');
    setDriverScreen('dashboard');
    setActiveDriverTrip(null);
    setAddRoleMode(null);
  }, [role, isAuthenticated]);

  if (isLoading) {
    return (
      <View style={styles.loadingContainer}>
        <ActivityIndicator size="large" color="#DC2626" />
      </View>
    );
  }

  // 1. Not Authenticated
  if (!isAuthenticated) {
    if (authScreen === 'register_patient') {
      return (
        <PatientRegisterScreen
          prefillAuth={authPrefill}
          onNavigateLogin={() => {
            setAuthPrefill(null);
            setAuthInitialRole('patient');
            setAuthScreen('login');
          }}
        />
      );
    }
    if (authScreen === 'register_driver') {
      return (
        <DriverRegisterScreen
          prefillAuth={authPrefill}
          onNavigateLogin={() => {
            setAuthPrefill(null);
            setAuthInitialRole('driver');
            setAuthScreen('login');
          }}
        />
      );
    }
    return (
      <LoginScreen
        initialRole={authInitialRole}
        onNavigateRegisterPatient={(prefill = null) => {
          setAuthPrefill(prefill);
          setAuthScreen('register_patient');
        }}
        onNavigateRegisterDriver={(prefill = null) => {
          setAuthPrefill(prefill);
          setAuthScreen('register_driver');
        }}
      />
    );
  }

  // 1b. Authenticated user adding second role onto the same account
  if (addRoleMode === 'patient') {
    return (
      <PatientRegisterScreen
        prefillAuth={addRolePrefill}
        onNavigateBack={() => setAddRoleMode(null)}
        onRegistered={() => setAddRoleMode(null)}
      />
    );
  }
  if (addRoleMode === 'driver') {
    return (
      <DriverRegisterScreen
        prefillAuth={addRolePrefill}
        onNavigateBack={() => setAddRoleMode(null)}
        onRegistered={() => setAddRoleMode(null)}
      />
    );
  }

  // 2. Patient Module Authenticated
  if (role === 'patient') {
    if (patientScreen === 'active_emergency') {
      return (
        <ActiveEmergencyScreen
          onBackToDashboard={() => setPatientScreen('dashboard')}
        />
      );
    }
    if (patientScreen === 'medical_profile') {
      return (
        <MedicalProfileScreen
          onBack={() => setPatientScreen('dashboard')}
        />
      );
    }
    if (patientScreen === 'account_profile') {
      return (
        <AccountProfileScreen
          onBack={() => setPatientScreen('dashboard')}
          onNavigateMedicalProfile={() => setPatientScreen('medical_profile')}
          onNavigateAddRole={(targetRole, prefill) => {
            setAddRolePrefill(prefill);
            setAddRoleMode(targetRole);
          }}
          onRoleSwitched={() => setPatientScreen('dashboard')}
        />
      );
    }
    return (
      <PatientDashboardScreen
        onNavigateActiveEmergency={() => setPatientScreen('active_emergency')}
        onNavigateMedicalProfile={() => setPatientScreen('medical_profile')}
        onNavigateAccount={() => setPatientScreen('account_profile')}
      />
    );
  }

  // 3. Driver Module Authenticated
  if (role === 'driver') {
    if (driverScreen === 'navigation') {
      return (
        <DriverNavigationScreen
          activeTrip={activeDriverTrip}
          onNavigateHospitalSelection={(trip) => {
            setActiveDriverTrip(trip);
            setDriverScreen('hospital_selection');
          }}
          onBackToDashboard={() => setDriverScreen('dashboard')}
        />
      );
    }
    if (driverScreen === 'hospital_selection') {
      return (
        <HospitalSelectionScreen
          activeTrip={activeDriverTrip}
          onTripCompleted={() => {
            setActiveDriverTrip(null);
            setDriverScreen('dashboard');
          }}
          onBackToNavigation={() => setDriverScreen('navigation')}
        />
      );
    }
    if (driverScreen === 'trip_history') {
      return <TripHistoryScreen onBack={() => setDriverScreen('dashboard')} />;
    }
    if (driverScreen === 'account_profile') {
      return (
        <AccountProfileScreen
          onBack={() => setDriverScreen('dashboard')}
          onNavigateAddRole={(targetRole, prefill) => {
            setAddRolePrefill(prefill);
            setAddRoleMode(targetRole);
          }}
          onRoleSwitched={() => setDriverScreen('dashboard')}
        />
      );
    }
    return (
      <DriverDashboardScreen
        onNavigateNavigation={(trip) => {
          setActiveDriverTrip(trip);
          setDriverScreen('navigation');
        }}
        onNavigateHospitalSelection={(trip) => {
          setActiveDriverTrip(trip);
          setDriverScreen('hospital_selection');
        }}
        onNavigateTripHistory={() => setDriverScreen('trip_history')}
        onNavigateAccount={() => setDriverScreen('account_profile')}
      />
    );
  }

  return null;
}

export default function App() {
  return (
    <AuthProvider>
      <EmergencyProvider>
        <StatusBar style="light" />
        <MainNavigator />
      </EmergencyProvider>
    </AuthProvider>
  );
}

const styles = StyleSheet.create({
  loadingContainer: {
    flex: 1,
    backgroundColor: '#0F172A',
    alignItems: 'center',
    justifyContent: 'center'
  }
});
