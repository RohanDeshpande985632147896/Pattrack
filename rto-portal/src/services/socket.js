import { io } from 'socket.io-client';
import { getSocketBaseUrl, getStoredAuth } from './api';

let socketInstance = null;

export function connectRtoSocket({
  rtoOfficeId,
  onEmergencyAlert,
  onAmbulanceLocation,
  onClearanceUpdated,
  onStatusUpdate,
  onAuthRevoked,
  onConnectionChange
}) {
  const { accessToken } = getStoredAuth();
  if (!accessToken || !rtoOfficeId) return null;

  if (socketInstance) {
    socketInstance.disconnect();
    socketInstance = null;
  }

  socketInstance = io(getSocketBaseUrl(), {
    auth: { token: accessToken },
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionDelay: 1500,
    reconnectionDelayMax: 8000
  });

  const joinRoom = () => {
    socketInstance.emit('join:rto', { rtoOfficeId }, (ack) => {
      if (ack?.code === 'AUTH_REVOKED' && onAuthRevoked) {
        onAuthRevoked({ reason: 'auth_revoked', message: ack.message });
      }
      if (onConnectionChange) {
        onConnectionChange(Boolean(ack?.success), ack);
      }
    });
  };

  socketInstance.on('connect', joinRoom);
  socketInstance.on('disconnect', () => {
    if (onConnectionChange) onConnectionChange(false);
  });
  socketInstance.on('connect_error', (err) => {
    if (err?.message?.startsWith('AUTH_ERROR') && onAuthRevoked) {
      onAuthRevoked({ reason: 'socket_auth_error', message: err.message });
    }
    if (onConnectionChange) onConnectionChange(false, { error: err.message });
  });
  socketInstance.on('auth:revoked', (payload) => {
    if (onAuthRevoked) onAuthRevoked(payload);
  });

  if (onEmergencyAlert) socketInstance.on('rto:emergency_alert', onEmergencyAlert);
  if (onAmbulanceLocation) socketInstance.on('rto:ambulance_location', onAmbulanceLocation);
  if (onClearanceUpdated) socketInstance.on('rto:clearance_updated', onClearanceUpdated);
  if (onStatusUpdate) socketInstance.on('rto:emergency_status', onStatusUpdate);

  return socketInstance;
}

export function disconnectRtoSocket() {
  if (socketInstance) {
    socketInstance.disconnect();
    socketInstance = null;
  }
}
