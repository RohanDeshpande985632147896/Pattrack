/**
 * Pure patient SOS status lifecycle, anti-regression synchronization guards,
 * and SOS button presentation mapping shared across EmergencyContext, screens,
 * and automated Node verification tests.
 */

export const TERMINAL_STATUSES = ['completed', 'cancelled'];
export const ACTIVE_SERVER_STATUSES = [
  'pending',
  'searching',
  'accepted',
  'en_route',
  'arrived',
  'picked_up',
  'hospital_selected'
];

export const EMERGENCY_STATUS_RANK = {
  idle: 0,
  queued_offline: 0,
  sync_failed: 0,
  stale_confirmation: 0,
  pending: 1,
  searching: 2,
  accepted: 3,
  en_route: 4,
  arrived: 5,
  picked_up: 6,
  hospital_selected: 7,
  completed: 100,
  cancelled: 100
};

export function isTerminalEmergencyStatus(status) {
  return TERMINAL_STATUSES.includes(String(status || '').trim().toLowerCase());
}

export function isActiveServerEmergencyStatus(status) {
  return ACTIVE_SERVER_STATUSES.includes(String(status || '').trim().toLowerCase());
}

export function extractEmergencyRequestId(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const raw =
    payload.emergencyRequestId ??
    payload.requestId ??
    payload.emergency_request_id ??
    payload.id ??
    payload.emergency?.id ??
    payload.emergencyRequest?.id ??
    payload.data?.emergencyRequestId ??
    payload.data?.requestId ??
    null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

export function normalizeIncomingStatus(rawStatus) {
  if (typeof rawStatus !== 'string') return null;
  const norm = rawStatus.trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(EMERGENCY_STATUS_RANK, norm) ? norm : null;
}

export function normalizeIncomingEmergencyPayload(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const requestId = extractEmergencyRequestId(payload);
  const status = normalizeIncomingStatus(
    payload.newStatus ?? payload.status ?? payload.emergency?.status ?? payload.emergencyRequest?.status
  );
  if (!status) return null;

  return {
    requestId,
    requestCode: payload.requestCode || payload.request_code || payload.emergency?.request_code || null,
    status,
    updatedAt:
      payload.updatedAt ||
      payload.updated_at ||
      payload.completedAt ||
      payload.completed_at ||
      payload.timestamp ||
      null,
    completedAt: payload.completedAt || payload.completed_at || null,
    hospital: payload.hospital || null,
    driver: payload.driver || null,
    route: payload.route || null,
    assignedRto: payload.assignedRto || null,
    clearance: payload.clearance || null
  };
}

/**
 * Prevents stale Socket.IO events, delayed push notifications, or older API
 * snapshots from regressing a newer/completed emergency state back to searching/grey.
 */
export function shouldApplyEmergencyUpdate(currentState, incomingUpdate, options = {}) {
  const { dismissedCompletedRequestId = null } = options;
  if (!incomingUpdate || !incomingUpdate.status) {
    return { apply: false, reason: 'missing_status' };
  }

  const incomingStatus = normalizeIncomingStatus(incomingUpdate.status);
  if (!incomingStatus) {
    return { apply: false, reason: 'invalid_status' };
  }

  const currentStatus = normalizeIncomingStatus(currentState?.status) || 'idle';
  const currentId = currentState?.requestId ? Number(currentState.requestId) : null;
  const incomingId = incomingUpdate.requestId ? Number(incomingUpdate.requestId) : null;

  // Reject updates belonging to an older emergency request ID
  if (currentId && incomingId && incomingId < currentId) {
    return { apply: false, reason: 'older_request_id' };
  }

  // Respect user's explicit dismissal of a completed summary unless superseded by a newer requestId
  if (
    dismissedCompletedRequestId &&
    incomingId &&
    Number(dismissedCompletedRequestId) === incomingId &&
    incomingStatus === 'completed'
  ) {
    return { apply: false, reason: 'dismissed_completed_request' };
  }

  // Same emergency request ID
  if (currentId && incomingId && incomingId === currentId) {
    if (currentStatus === 'completed') {
      if (incomingStatus === 'completed') {
        return { apply: true, reason: 'duplicate_completed_idempotent' };
      }
      return { apply: false, reason: 'terminal_completed_locked' };
    }

    if (currentStatus === 'cancelled') {
      if (incomingStatus === 'cancelled') {
        return { apply: true, reason: 'duplicate_cancelled_idempotent' };
      }
      return { apply: false, reason: 'terminal_cancelled_locked' };
    }

    if (EMERGENCY_STATUS_RANK[incomingStatus] < EMERGENCY_STATUS_RANK[currentStatus]) {
      return { apply: false, reason: 'out_of_order_regression_blocked' };
    }

    return { apply: true, reason: 'same_request_progression' };
  }

  // Missing requestId while tracking a live or completed request -> never regress
  if (currentId && !incomingId) {
    if (currentStatus === 'completed' || EMERGENCY_STATUS_RANK[incomingStatus] < EMERGENCY_STATUS_RANK[currentStatus]) {
      return { apply: false, reason: 'missing_request_id_for_tracked_request' };
    }
  }

  return { apply: true, reason: incomingId && (!currentId || incomingId > currentId) ? 'newer_request_id' : 'initial_state' };
}

/**
 * Decides whether a restored latestEmergency row from PostgreSQL should still
 * appear as RED - COMPLETED (within 24 hours and not dismissed by the user).
 */
export function shouldRestoreCompletedEmergency(latestEmergency, dismissedCompletedRequestId = null, nowMs = Date.now()) {
  if (!latestEmergency || normalizeIncomingStatus(latestEmergency.status) !== 'completed') {
    return false;
  }
  const reqId = extractEmergencyRequestId(latestEmergency);
  if (reqId && dismissedCompletedRequestId && Number(dismissedCompletedRequestId) === reqId) {
    return false;
  }
  const refTime = latestEmergency.completed_at || latestEmergency.updated_at || latestEmergency.created_at;
  if (!refTime) return true;
  const ageMs = nowMs - new Date(refTime).getTime();
  return Number.isNaN(ageMs) || ageMs <= 24 * 60 * 60 * 1000;
}

/**
 * Exact Patient SOS button state table mapping backend statuses to button visuals & labels.
 * Note: ONLY 'idle' (Red - SOS) and terminal 'completed' (RED - COMPLETED) use Red styling.
 * Arrival at pickup ('arrived') stays a non-completed progress state.
 */
export function getPatientSosButtonPresentation({
  emergencyStatus = 'idle',
  isSubmittingSOS = false,
  hasLiveTelemetry = false,
  radiusInfo = null,
  hospitalName = null,
  noDriverYetNotice = null
} = {}) {
  const status = isSubmittingSOS ? 'pending' : normalizeIncomingStatus(emergencyStatus) || 'idle';
  const radiusKm = radiusInfo?.searchRadiusKm || 5;

  switch (status) {
    case 'idle':
      return {
        status: 'idle',
        tone: 'red',
        isRed: true,
        isGrey: false,
        disabled: false,
        icon: '🚨',
        label: 'SOS',
        sublabel: 'CALL AMBULANCE',
        instruction: 'PRESS ONCE DURING EMERGENCY',
        statusCaption: 'Zero input required • Coordinates & Medical history dispatched automatically',
        action: 'trigger_sos'
      };

    case 'pending':
      return {
        status: 'pending',
        tone: 'grey',
        isRed: false,
        isGrey: true,
        disabled: true,
        icon: '⏳',
        label: 'REQUEST SENT',
        sublabel: 'Request sent to server',
        instruction: 'EMERGENCY REQUEST SUBMITTED',
        statusCaption: 'SOS request sent to server — registering dispatch...',
        action: 'none'
      };

    case 'searching':
      return {
        status: 'searching',
        tone: 'grey',
        isRed: false,
        isGrey: true,
        disabled: true,
        icon: '📡',
        label: 'FINDING AMBULANCE',
        sublabel: `Searching (${radiusKm} km radius)`,
        instruction: 'DISPATCH IN PROGRESS',
        statusCaption: noDriverYetNotice || `Finding ambulance within ${radiusKm} km radius...`,
        action: 'none'
      };

    case 'accepted':
      if (hasLiveTelemetry) {
        return {
          status: 'accepted',
          tone: 'en_route',
          isRed: false,
          isGrey: false,
          disabled: true,
          icon: '🚑',
          label: 'ON THE WAY',
          sublabel: 'Driver is on the way',
          instruction: 'AMBULANCE EN ROUTE TO PICKUP',
          statusCaption: 'Driver on the way to your pickup location',
          action: 'none'
        };
      }
      return {
        status: 'accepted',
        tone: 'assigned',
        isRed: false,
        isGrey: false,
        disabled: true,
        icon: '🚑',
        label: 'DRIVER ASSIGNED',
        sublabel: 'Ambulance assigned to you',
        instruction: 'AMBULANCE ASSIGNED',
        statusCaption: 'Driver assigned and preparing to head to your location',
        action: 'none'
      };

    case 'en_route':
      return {
        status: 'en_route',
        tone: 'en_route',
        isRed: false,
        isGrey: false,
        disabled: true,
        icon: '🚑',
        label: 'ON THE WAY',
        sublabel: 'Driver is on the way',
        instruction: 'AMBULANCE EN ROUTE TO PICKUP',
        statusCaption: 'Driver on the way to your pickup location',
        action: 'none'
      };

    case 'arrived':
      return {
        status: 'arrived',
        tone: 'arrived',
        isRed: false,
        isGrey: false,
        disabled: true,
        icon: '📍',
        label: 'DRIVER REACHED',
        sublabel: 'Driver reached patient',
        instruction: 'AMBULANCE AT PICKUP LOCATION',
        statusCaption: 'Driver reached patient pickup — waiting to start journey',
        action: 'none'
      };

    case 'picked_up':
      return {
        status: 'picked_up',
        tone: 'journey_started',
        isRed: false,
        isGrey: false,
        disabled: true,
        icon: '🏥',
        label: 'JOURNEY STARTED',
        sublabel: 'Patient onboard • To hospital',
        instruction: 'EMERGENCY JOURNEY STARTED',
        statusCaption: 'Journey started — patient picked up and heading to hospital',
        action: 'none'
      };

    case 'hospital_selected':
      return {
        status: 'hospital_selected',
        tone: 'journey_started',
        isRed: false,
        isGrey: false,
        disabled: true,
        icon: '🏥',
        label: 'JOURNEY STARTED',
        sublabel: hospitalName ? `To: ${hospitalName}` : 'Heading to destination hospital',
        instruction: 'EN ROUTE TO HOSPITAL',
        statusCaption: hospitalName
          ? `Journey started • Heading to ${hospitalName}`
          : 'Journey started • Destination hospital confirmed',
        action: 'none'
      };

    case 'completed':
      return {
        status: 'completed',
        tone: 'red_completed',
        isRed: true,
        isGrey: false,
        disabled: false,
        icon: '✅',
        label: 'COMPLETED',
        sublabel: hospitalName ? `Reached ${hospitalName}` : 'Reached destination safely',
        instruction: 'EMERGENCY TRIP COMPLETED',
        statusCaption: hospitalName
          ? `COMPLETED • Arrived safely at ${hospitalName}`
          : 'COMPLETED • Reached destination safely',
        action: 'completed_options'
      };

    case 'queued_offline':
      return {
        status: 'queued_offline',
        tone: 'grey',
        isRed: false,
        isGrey: true,
        disabled: true,
        icon: '📴',
        label: 'OFFLINE QUEUED',
        sublabel: 'Waiting for internet',
        instruction: 'SAVED LOCALLY — CALL 108 IF URGENT',
        statusCaption: 'Offline SOS saved on device; will transmit when internet returns',
        action: 'none'
      };

    case 'sync_failed':
      return {
        status: 'sync_failed',
        tone: 'grey',
        isRed: false,
        isGrey: true,
        disabled: true,
        icon: '⚠️',
        label: 'SYNC FAILED',
        sublabel: 'Tap Retry above or call 108',
        instruction: 'FAILED TO REACH SERVER',
        statusCaption: 'Unable to sync SOS with server — call 108 or 112 immediately',
        action: 'none'
      };

    case 'stale_confirmation':
      return {
        status: 'stale_confirmation',
        tone: 'grey',
        isRed: false,
        isGrey: true,
        disabled: true,
        icon: '⚠️',
        label: 'CONFIRM SOS',
        sublabel: 'Choose option above',
        instruction: 'ACTION REQUIRED ABOVE',
        statusCaption: 'Confirm whether to send a fresh GPS location or the queued SOS',
        action: 'none'
      };

    default:
      return {
        status: 'idle',
        tone: 'red',
        isRed: true,
        isGrey: false,
        disabled: false,
        icon: '🚨',
        label: 'SOS',
        sublabel: 'CALL AMBULANCE',
        instruction: 'PRESS ONCE DURING EMERGENCY',
        statusCaption: 'Zero input required • Coordinates & Medical history dispatched automatically',
        action: 'trigger_sos'
      };
  }
}
