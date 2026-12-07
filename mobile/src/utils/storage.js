import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';

// Sensitive token keys stored in hardware-backed SecureStore on native devices
const SECURE_KEYS = new Set(['@pattrack_token', '@pattrack_refresh_token']);

// SecureStore only allows [a-zA-Z0-9._-]
function toSecureKey(key) {
  return String(key).replace(/[^a-zA-Z0-9._-]/g, '');
}

const memoryCache = new Map();

export const storage = {
  async getItem(key) {
    // 1. Sensitive keys use SecureStore on native platforms
    if (SECURE_KEYS.has(key) && Platform.OS !== 'web') {
      const secKey = toSecureKey(key);
      try {
        const secVal = await SecureStore.getItemAsync(secKey);
        if (secVal !== null && secVal !== undefined) {
          memoryCache.set(key, secVal);
          return secVal;
        }
      } catch (err) {
        console.warn(`[Storage] SecureStore.getItemAsync failed for ${secKey}:`, err.message);
      }

      // Safe migration: check legacy AsyncStorage if SecureStore is empty
      try {
        const legacyVal = await AsyncStorage.getItem(key);
        if (legacyVal !== null && legacyVal !== undefined) {
          memoryCache.set(key, legacyVal);
          await SecureStore.setItemAsync(secKey, legacyVal).catch(() => {});
          await AsyncStorage.removeItem(key).catch(() => {});
          return legacyVal;
        }
      } catch (err) {
        console.warn(`[Storage] Legacy AsyncStorage read failed for ${key}:`, err.message);
      }

      return memoryCache.get(key) || null;
    }

    // 2. Non-sensitive profile cache / web fallback uses AsyncStorage
    try {
      const val = await AsyncStorage.getItem(key);
      if (val !== null && val !== undefined) {
        memoryCache.set(key, val);
        return val;
      }
    } catch (err) {
      console.warn(`[Storage] AsyncStorage.getItem failed for ${key}:`, err.message);
    }
    return memoryCache.get(key) || null;
  },

  async setItem(key, value) {
    if (value === null || value === undefined) {
      return this.removeItem(key);
    }
    const strVal = typeof value === 'string' ? value : JSON.stringify(value);
    memoryCache.set(key, strVal);

    if (SECURE_KEYS.has(key) && Platform.OS !== 'web') {
      const secKey = toSecureKey(key);
      try {
        await SecureStore.setItemAsync(secKey, strVal);
        return;
      } catch (err) {
        console.warn(`[Storage] SecureStore.setItemAsync failed for ${secKey}:`, err.message);
      }
    }

    try {
      await AsyncStorage.setItem(key, strVal);
    } catch (err) {
      console.warn(`[Storage] AsyncStorage.setItem failed for ${key}:`, err.message);
    }
  },

  async removeItem(key) {
    memoryCache.delete(key);

    if (SECURE_KEYS.has(key) && Platform.OS !== 'web') {
      const secKey = toSecureKey(key);
      try {
        await SecureStore.deleteItemAsync(secKey);
      } catch (err) {
        console.warn(`[Storage] SecureStore.deleteItemAsync failed for ${secKey}:`, err.message);
      }
    }

    try {
      await AsyncStorage.removeItem(key);
    } catch (err) {
      console.warn(`[Storage] AsyncStorage.removeItem failed for ${key}:`, err.message);
    }
  }
};

export default storage;
