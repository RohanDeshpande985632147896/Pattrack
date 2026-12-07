/**
 * PATTRACK — NOTIFICATION PERSISTENCE & PUSH ADAPTER (EXPO / FCM PREP)
 * ─────────────────────────────────────────────────────────────────────
 * Persists notifications in PostgreSQL `notifications` table and prepares
 * remote push delivery via Expo Push Service when valid ExponentPushToken
 * tokens are registered on real devices.
 *
 * Never claims background push delivery succeeded unless Expo/FCM confirms receipt.
 */

const { query } = require('../config/db');

async function persistUserNotification(userId, { title, body, type, data = {} }) {
  if (!userId) return null;
  try {
    const res = await query(
      `INSERT INTO notifications (user_id, title, body, notification_type, data_payload, is_read)
       VALUES ($1, $2, $3, $4, $5::jsonb, FALSE)
       RETURNING id`,
      [userId, title, body, type, JSON.stringify(data || {})]
    );
    return res[0]?.id || null;
  } catch (err) {
    console.warn('[Push] Failed persisting notification row:', err.message);
    return null;
  }
}

async function sendExpoPushIfConfigured(userId, { title, body, data = {} }) {
  if (!userId) return { attempted: false, reason: 'missing_user_id' };
  try {
    const users = await query('SELECT fcm_token FROM users WHERE id = $1 LIMIT 1', [userId]);
    const token = users[0]?.fcm_token;
    if (!token || !token.startsWith('ExponentPushToken[')) {
      return { attempted: false, reason: 'no_expo_device_push_token' };
    }
    if ((process.env.ENABLE_EXPO_PUSH || 'true').toLowerCase() === 'false') {
      return { attempted: false, reason: 'push_disabled_by_env' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    try {
      const response = await fetch('https://exp.host/--/api/v2/push/send', {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          to: token,
          sound: 'default',
          priority: 'high',
          channelId: 'emergency-alerts',
          title,
          body,
          data
        }),
        signal: controller.signal
      });
      const receipt = await response.json().catch(() => null);
      return {
        attempted: true,
        delivered: !!(response.ok && receipt?.data?.status === 'ok'),
        receipt
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return { attempted: true, delivered: false, error: err.message };
  }
}

async function notifyUser(userId, payload) {
  const notifId = await persistUserNotification(userId, payload);
  const pushResult = await sendExpoPushIfConfigured(userId, payload);
  return { notifId, pushResult };
}

module.exports = {
  persistUserNotification,
  sendExpoPushIfConfigured,
  notifyUser
};
