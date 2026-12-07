/**
 * PATTRACK — PUSH NOTIFICATION INTEGRATION PREP
 * ─────────────────────────────────────────────────────────────────────
 * Prepares Expo Notifications permissions, Android notification channel,
 * and registers any valid ExponentPushToken with the backend (`/auth/push-token`).
 * Safe in Expo Go or standalone builds; never fails login/boot if unavailable.
 */

import { Platform } from 'react-native';
import Constants from 'expo-constants';
import api from './api';

export async function prepareAndRegisterPushToken() {
  try {
    let Notifications;
    try {
      Notifications = require('expo-notifications');
    } catch (_) {
      return { registered: false, reason: 'expo_notifications_not_installed' };
    }

    if (Platform.OS === 'android' && Notifications.setNotificationChannelAsync) {
      await Notifications.setNotificationChannelAsync('emergency-alerts', {
        name: 'Emergency SOS & Dispatch Alerts',
        importance: Notifications.AndroidImportance?.MAX || 5,
        vibrationPattern: [0, 300, 200, 300],
        lightColor: '#DC2626'
      });
    }

    const existing = await Notifications.getPermissionsAsync();
    let finalStatus = existing.status;
    if (finalStatus !== 'granted') {
      const req = await Notifications.requestPermissionsAsync();
      finalStatus = req.status;
    }
    if (finalStatus !== 'granted') {
      return { registered: false, reason: 'permission_denied' };
    }

    const projectId = Constants?.expoConfig?.extra?.eas?.projectId;
    const tokenRes = await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined);
    const pushToken = tokenRes?.data;
    if (!pushToken) {
      return { registered: false, reason: 'no_token_returned' };
    }

    await api.post('/auth/push-token', { pushToken });
    return { registered: true, pushToken };
  } catch (err) {
    return { registered: false, reason: err.message || 'push_prep_unavailable' };
  }
}
