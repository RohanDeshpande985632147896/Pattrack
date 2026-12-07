import { io } from 'socket.io-client';
import { getSocketBaseUrl } from '../config/constants';
import storage from '../utils/storage';
import api from './api';

class SocketService {
  constructor() {
    this.socket = null;
    this.baseUrl = null;
    this.isConnected = false;
    this.listeners = new Map();
    this.eventHandlers = new Map(); // Persistent event -> Set<handler> across reconnect/recreate
    this.desiredRoom = null; // { type: 'patient', patientId } | { type: 'driver', driverId, isOnline }
    this.authToken = null;
    this.joinedRoomKey = null;
    this.isRefreshingAuth = false;
  }

  resolveBaseUrl(explicitUrl = null) {
    if (explicitUrl) return String(explicitUrl).replace(/\/+$/, '');
    if (api?.baseUrl) return String(api.baseUrl).replace(/\/api\/?$/, '');
    return getSocketBaseUrl();
  }

  setAuthToken(token) {
    this.authToken = token || null;
    if (this.socket) {
      this.socket.auth = { token: this.authToken };
    }
  }

  connect(baseUrl = null, token = null) {
    if (token) {
      this.authToken = token;
    }

    const targetUrl = this.resolveBaseUrl(baseUrl);
    if (this.socket && this.baseUrl && this.baseUrl !== targetUrl) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
      this.isConnected = false;
      this.joinedRoomKey = null;
    }

    if (this.socket) {
      this.socket.auth = { token: this.authToken };
      if (!this.socket.connected) {
        this.socket.connect();
      }
      return this.socket;
    }

    this.baseUrl = targetUrl;
    this.socket = io(targetUrl, {
      transports: ['polling', 'websocket'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 2000,
      reconnectionDelayMax: 10000,
      timeout: 10000,
      auth: (cb) => {
        if (this.authToken) {
          cb({ token: this.authToken });
          return;
        }
        storage
          .getItem('@pattrack_token')
          .then((stored) => {
            this.authToken = stored || null;
            cb({ token: this.authToken });
          })
          .catch(() => cb({ token: null }));
      }
    });

    this.socket.on('connect', () => {
      console.log('[Socket] Connected to backend server:', this.socket.id);
      this.isConnected = true;
      this.joinedRoomKey = null;
      this._rejoinDesiredRoom();
      this.emitStoredListeners('connection_change', true);
    });

    this.socket.on('disconnect', (reason) => {
      console.log('[Socket] Disconnected:', reason);
      this.isConnected = false;
      this.joinedRoomKey = null;
      this.emitStoredListeners('connection_change', false);
    });

    this.socket.on('connect_error', async (error) => {
      console.warn('[Socket] Connection error:', error.message);
      this.isConnected = false;
      this.emitStoredListeners('connection_change', false);

      // If access token expired while socket reconnecting, silently refresh and retry once
      if (
        (error.message?.includes('TOKEN_EXPIRED') || error.message?.includes('jwt expired')) &&
        !this.isRefreshingAuth
      ) {
        this.isRefreshingAuth = true;
        try {
          const freshToken = await api.refreshAccessToken();
          if (freshToken && this.socket) {
            this.authToken = freshToken;
            this.socket.auth = { token: freshToken };
            this.socket.connect();
          }
        } catch (refreshErr) {
          console.warn('[Socket] Token refresh on reconnect failed:', refreshErr.message);
        } finally {
          this.isRefreshingAuth = false;
        }
      }
    });

    this._rebindRegisteredEventHandlers();

    return this.socket;
  }

  _rebindRegisteredEventHandlers() {
    if (!this.socket) return;
    for (const [event, handlers] of this.eventHandlers.entries()) {
      for (const handler of handlers) {
        this.socket.off(event, handler);
        this.socket.on(event, handler);
      }
    }
  }

  _rejoinDesiredRoom() {
    if (!this.socket || !this.socket.connected || !this.desiredRoom) return;

    if (this.desiredRoom.type === 'patient') {
      const key = `${this.socket.id}:patient:${this.desiredRoom.patientId}`;
      if (this.joinedRoomKey === key) return;
      this.joinedRoomKey = key;
      this.socket.emit('join:patient', this.desiredRoom.patientId);
    } else if (this.desiredRoom.type === 'driver') {
      const key = `${this.socket.id}:driver:${this.desiredRoom.driverId}:${!!this.desiredRoom.isOnline}`;
      if (this.joinedRoomKey === key) return;
      this.joinedRoomKey = key;
      this.socket.emit('join:driver', {
        driverId: this.desiredRoom.driverId,
        isOnline: !!this.desiredRoom.isOnline
      });
    }
  }

  disconnect() {
    this.desiredRoom = null;
    this.authToken = null;
    this.joinedRoomKey = null;
    this.baseUrl = null;
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.disconnect();
      this.socket = null;
      this.isConnected = false;
    }
  }

  joinPatientRoom(patientId) {
    if (!patientId) return;
    this.desiredRoom = { type: 'patient', patientId };
    if (!this.socket) {
      this.connect();
      return;
    }
    if (this.socket.connected) {
      this._rejoinDesiredRoom();
    } else {
      this.socket.connect();
    }
  }

  joinDriverRoom(driverId, isOnline = false) {
    if (!driverId) return;
    this.desiredRoom = { type: 'driver', driverId, isOnline: !!isOnline };
    if (!this.socket) {
      this.connect();
      return;
    }
    if (this.socket.connected) {
      this._rejoinDesiredRoom();
    } else {
      this.socket.connect();
    }
  }

  toggleDriverAvailability(driverId, isOnline, callback) {
    if (this.desiredRoom?.type === 'driver' && Number(this.desiredRoom.driverId) === Number(driverId)) {
      this.desiredRoom.isOnline = !!isOnline;
    }
    if (!this.socket) this.connect();
    this.socket.emit('driver:toggle_availability', { driverId, isOnline }, callback);
  }

  sendDriverLocation(locationData) {
    if (!this.socket || !this.isConnected) return;
    this.socket.emit('driver:location_update', locationData);
  }

  on(event, handler) {
    if (!this.eventHandlers.has(event)) {
      this.eventHandlers.set(event, new Set());
    }
    this.eventHandlers.get(event).add(handler);
    if (!this.socket) {
      this.connect();
      return;
    }
    // Prevent duplicate identical listener registration
    this.socket.off(event, handler);
    this.socket.on(event, handler);
  }

  off(event, handler) {
    const existingSet = this.eventHandlers.get(event);
    if (existingSet) {
      existingSet.delete(handler);
      if (existingSet.size === 0) {
        this.eventHandlers.delete(event);
      }
    }
    if (this.socket) {
      this.socket.off(event, handler);
    }
  }

  registerCustomListener(key, callback) {
    if (!this.listeners.has(key)) {
      this.listeners.set(key, []);
    }
    const existing = this.listeners.get(key);
    if (!existing.includes(callback)) {
      existing.push(callback);
    }
    return () => this.unregisterCustomListener(key, callback);
  }

  unregisterCustomListener(key, callback) {
    const existing = this.listeners.get(key);
    if (!existing) return;
    this.listeners.set(
      key,
      existing.filter((cb) => cb !== callback)
    );
  }

  emitStoredListeners(key, data) {
    const callbacks = this.listeners.get(key) || [];
    callbacks.forEach((cb) => {
      try {
        cb(data);
      } catch (e) {
        console.error(e);
      }
    });
  }
}

export default new SocketService();
