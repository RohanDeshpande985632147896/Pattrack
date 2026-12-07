/**
 * PATTRACK — PERSISTENT DRIVER LIVE TELEMETRY SERVICE
 * ─────────────────────────────────────────────────────────────────────
 * Keeps location streaming running cleanly across ALL driver screens
 * (Dashboard -> HospitalSelection -> DriverNavigation) without stopping
 * when individual screens mount/unmount.
 */

import * as Location from 'expo-location';
import socket from './socket';
import api from './api';

class DriverTelemetryService {
  constructor() {
    this.subscription = null;
    this.isStreaming = false;
    this.driverId = null;
    this.activeRequestId = null;
    this.patientId = null;
    this.lastCoords = null;
    this.lastSentAt = null;
    this.statusListeners = new Set();
    this.unsubscribeSocketConn = null;
  }

  subscribe(fn) {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  _notify(extra = {}) {
    const state = {
      isStreaming: this.isStreaming,
      lastCoords: this.lastCoords,
      lastSentAt: this.lastSentAt,
      ...extra
    };
    this.statusListeners.forEach((fn) => {
      try {
        fn(state);
      } catch (_) {}
    });
  }

  setActiveTrip(activeRequestId, patientId) {
    this.activeRequestId = activeRequestId || null;
    this.patientId = patientId || null;
    if (this.lastCoords && this.driverId) {
      this._emitLocation(this.lastCoords);
    }
  }

  async _emitLocation(coords) {
    if (!this.driverId || !coords) return;
    this.lastCoords = coords;
    const payload = {
      driverId: this.driverId,
      latitude: coords.latitude,
      longitude: coords.longitude,
      heading: coords.heading || 0,
      speed: coords.speed || 0,
      accuracy: coords.accuracy || 0,
      activeRequestId: this.activeRequestId,
      patientId: this.patientId
    };

    if (socket.isConnected) {
      socket.sendDriverLocation(payload);
      this.lastSentAt = new Date().toISOString();
      this._notify();
    } else {
      // Best-effort REST telemetry fallback if socket temporarily disconnected
      try {
        await api.post('/driver/location', payload, { timeoutMs: 5000 });
        this.lastSentAt = new Date().toISOString();
        this._notify();
      } catch (_) {}
    }
  }

  async start({ driverId, activeRequestId = null, patientId = null }) {
    this.driverId = driverId;
    this.activeRequestId = activeRequestId || this.activeRequestId;
    this.patientId = patientId || this.patientId;

    if (!this.unsubscribeSocketConn) {
      this.unsubscribeSocketConn = socket.registerCustomListener('connection_change', (connected) => {
        if (connected && this.lastCoords && this.isStreaming) {
          this._emitLocation(this.lastCoords);
        }
      });
    }

    if (this.isStreaming && this.subscription) {
      if (this.lastCoords) {
        await this._emitLocation(this.lastCoords);
      }
      return true;
    }

    const fg = await Location.requestForegroundPermissionsAsync();
    if (fg.status !== 'granted') {
      this._notify({ permissionError: 'Foreground GPS permission is required for live ambulance telemetry.' });
      return false;
    }

    // Request background permission gently on Android/iOS within OS policies (non-blocking)
    try {
      await Location.requestBackgroundPermissionsAsync();
    } catch (_) {}

    try {
      const servicesOn = await Location.hasServicesEnabledAsync();
      if (!servicesOn) {
        this._notify({ permissionError: 'Device GPS is turned off.' });
        return false;
      }

      const initial = await Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.High
      });
      await this._emitLocation(initial.coords);

      this.subscription = await Location.watchPositionAsync(
        {
          accuracy: Location.Accuracy.High,
          timeInterval: 3000,
          distanceInterval: 5
        },
        (loc) => {
          this._emitLocation(loc.coords);
        }
      );

      this.isStreaming = true;
      this._notify({ permissionError: null });
      return true;
    } catch (err) {
      this._notify({ permissionError: err.message || 'Unable to acquire driver GPS telemetry.' });
      return false;
    }
  }

  stop() {
    if (this.subscription && typeof this.subscription.remove === 'function') {
      this.subscription.remove();
    }
    this.subscription = null;
    this.isStreaming = false;
    this.activeRequestId = null;
    this.patientId = null;
    if (this.unsubscribeSocketConn) {
      this.unsubscribeSocketConn();
      this.unsubscribeSocketConn = null;
    }
    this._notify();
  }
}

export default new DriverTelemetryService();
