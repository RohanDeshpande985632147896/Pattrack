import { Platform } from 'react-native';
import Constants from 'expo-constants';

export const DEFAULT_SERVER_PORT = 5000;

// Local development Wi-Fi / Emulator settings
export const PHYSICAL_DEVICE_IP = '192.168.10.9';
export const EMULATOR_IP = '10.0.2.2';
export const LOCALHOST_IP = 'localhost';

const VALID_TARGET_MODES = new Set(['physical', 'emulator', 'auto']);

/**
 * Resolve target mode cleanly from EXPO_PUBLIC_TARGET_MODE without editing source files:
 * - 'physical': Connects to http://192.168.10.9:5000 (Physical Android phone on same Wi-Fi)
 * - 'emulator': Connects to http://10.0.2.2:5000 (Android Studio Emulator)
 * - 'auto': Dynamically detects Expo Metro bundler hostUri IP
 */
export const getTargetMode = () => {
  const raw = (process.env.EXPO_PUBLIC_TARGET_MODE || Constants?.expoConfig?.extra?.targetMode || 'physical')
    .trim()
    .toLowerCase();
  return VALID_TARGET_MODES.has(raw) ? raw : 'physical';
};

export const TARGET_MODE = getTargetMode();

/**
 * Explicit build environment set by EAS / Gradle profiles ('development' | 'lan' | 'production').
 * Local Expo dev / Metro defaults to 'development'.
 */
export const getAppEnv = () =>
  (process.env.EXPO_PUBLIC_APP_ENV || Constants?.expoConfig?.extra?.appEnv || 'development').trim().toLowerCase();

export const APP_ENV = getAppEnv();
export const IS_PRODUCTION_BUILD = APP_ENV === 'production';

const DISALLOWED_PROD_HOSTS = [
  'your-pattrack-domain.com',
  'localhost',
  '127.0.0.1',
  '10.0.2.2',
  PHYSICAL_DEVICE_IP,
  '192.168.10.9',
  '192.168.10.9',
  '10.48.140.82',
  '10.50.143.82'
];

export const getConfiguredPublicApiUrl = () => {
  const envUrl = process.env.EXPO_PUBLIC_API_URL || Constants?.expoConfig?.extra?.apiUrl || '';
  const trimmed = String(envUrl).trim().replace(/\/+$/, '');
  return trimmed || null;
};

export const validateProductionApiUrl = (url) => {
  if (!url) {
    throw new Error(
      'Production build requires EXPO_PUBLIC_API_URL pointing to your deployed HTTPS backend (e.g. https://api.yourdomain.com/api).'
    );
  }
  if (!url.startsWith('https://')) {
    throw new Error(`Production EXPO_PUBLIC_API_URL must use HTTPS. Received: ${url}`);
  }
  const lower = url.toLowerCase();
  if (DISALLOWED_PROD_HOSTS.some((bad) => lower.includes(bad))) {
    throw new Error(`Production EXPO_PUBLIC_API_URL cannot point to a placeholder or local IP: ${url}`);
  }
  return true;
};

export const getServerHost = () => {
  const mode = getTargetMode();

  if (mode === 'physical') {
    const customLanHost = (process.env.EXPO_PUBLIC_LAN_HOST || '').trim();
    return customLanHost || PHYSICAL_DEVICE_IP;
  }

  if (mode === 'emulator') {
    return Platform.OS === 'android' ? EMULATOR_IP : LOCALHOST_IP;
  }

  // 'auto' mode: extract host from Expo Metro bundler hostUri
  const expoHost =
    Constants?.expoConfig?.hostUri?.split(':')[0] ||
    Constants?.manifest2?.extra?.expoClient?.hostUri?.split(':')[0];

  if (expoHost && expoHost !== 'localhost' && expoHost !== '127.0.0.1') {
    return expoHost;
  }

  return Platform.OS === 'android' ? PHYSICAL_DEVICE_IP : LOCALHOST_IP;
};

export const getApiBaseUrl = () => {
  const configuredPublic = getConfiguredPublicApiUrl();

  if (getAppEnv() === 'production') {
    validateProductionApiUrl(configuredPublic);
    return configuredPublic.endsWith('/api') ? configuredPublic : `${configuredPublic}/api`;
  }

  if (configuredPublic && !configuredPublic.includes('your-pattrack-domain.com')) {
    return configuredPublic.endsWith('/api') ? configuredPublic : `${configuredPublic}/api`;
  }

  const host = getServerHost();
  return `http://${host}:${DEFAULT_SERVER_PORT}/api`;
};

export const getSocketBaseUrl = () => {
  const configuredPublic = getConfiguredPublicApiUrl();

  if (getAppEnv() === 'production') {
    validateProductionApiUrl(configuredPublic);
    return configuredPublic.replace(/\/api$/, '');
  }

  if (configuredPublic && !configuredPublic.includes('your-pattrack-domain.com')) {
    return configuredPublic.replace(/\/api$/, '');
  }

  const host = getServerHost();
  return `http://${host}:${DEFAULT_SERVER_PORT}`;
};

export const EMERGENCY_NUMBERS = {
  AMBULANCE_108: '108',
  NATIONAL_112: '112',
  POLICE_100: '100',
  FIRE_101: '101'
};

export const BLOOD_GROUPS = ['A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-'];

export const AMBULANCE_TYPES = [
  'Basic Life Support (BLS)',
  'Advanced Life Support (ALS)',
  'Patient Transport',
  'Neonatal Intensive Care'
];

