import React, { createContext, useState, useEffect, useContext, useCallback, useRef } from 'react';
import { Alert, AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import api from '../services/api';
import socket from '../services/socket';
import locationService from '../services/locationService';
import localDb from '../database/sqlite';
import callService from '../services/callService';
import driverTelemetryService from '../services/driverTelemetryService';
import storage from '../utils/storage';
import { useAuth } from './AuthContext';
import {
  extractEmergencyRequestId,
  isActiveServerEmergencyStatus,
  normalizeIncomingEmergencyPayload,
  normalizeIncomingStatus,
  shouldApplyEmergencyUpdate,
  shouldRestoreCompletedEmergency
} from '../utils/sosStatus';

const EmergencyContext = createContext();

const FRESH_OFFLINE_SOS_MAX_AGE_MS = 5 * 60 * 1000;   // 5 minutes
const EXPIRE_OFFLINE_SOS_MAX_AGE_MS = 30 * 60 * 1000; // 30 minutes
const ACTIVE_POLL_INTERVAL_MS = 6000;

function createIdempotencyKey() {
  return `sos-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function getDismissedStorageKey(patientId) {
  return patientId ? `@pattrack_dismissed_completed_${patientId}` : null;
}

function getVerifiedCompletedStorageKey(patientId) {
  return patientId ? `@pattrack_verified_completed_${patientId}` : null;
}

export const EmergencyProvider = ({ children }) => {
  const { user, role, isAuthenticated } = useAuth();

  // Emergency Request state:
  // 'idle' | 'queued_offline' | 'sync_failed' | 'stale_confirmation' |
  // 'pending' | 'searching' | 'accepted' | 'en_route' | 'arrived' | 'picked_up' | 'hospital_selected' | 'completed'
  const [emergencyStatus, setEmergencyStatus] = useState('idle');
  const [activeEmergency, setActiveEmergency] = useState(null);
  const [assignedDriver, setAssignedDriver] = useState(null);
  const [ambulanceLocation, setAmbulanceLocation] = useState(null);
  const [selectedHospital, setSelectedHospital] = useState(null);
  const [selectedRoute, setSelectedRoute] = useState(null);
  const [assignedRto, setAssignedRto] = useState(null);
  const [rtoClearance, setRtoClearance] = useState(null);
  const [isSubmittingSOS, setIsSubmittingSOS] = useState(false);

  // Offline queue & network state
  const [queuedSOSItem, setQueuedSOSItem] = useState(null);
  const [staleQueueItem, setStaleQueueItem] = useState(null);
  const [lastSyncError, setLastSyncError] = useState(null);
  const [staleNotice, setStaleNotice] = useState(null);
  const [isNetworkConnected, setIsNetworkConnected] = useState(true);
  const [radiusInfo, setRadiusInfo] = useState(null);
  const [noDriverYetNotice, setNoDriverYetNotice] = useState(null);

  // Mutex locks & synchronous snapshot refs to eliminate stale React closure bugs
  const isSyncingRef = useRef(false);
  const inFlightKeysRef = useRef(new Set());
  const wasConnectedRef = useRef(true);
  const activeServerEmergencyRef = useRef(false);
  const activeCheckPromiseRef = useRef(null);
  const stateRef = useRef({
    status: 'idle',
    requestId: null,
    dismissedCompletedId: null
  });

  useEffect(() => {
    stateRef.current.status = emergencyStatus;
    stateRef.current.requestId = activeEmergency?.id ? Number(activeEmergency.id) : null;
    activeServerEmergencyRef.current = !!(
      activeEmergency?.id && isActiveServerEmergencyStatus(emergencyStatus)
    );
  }, [activeEmergency, emergencyStatus]);

  const persistVerifiedCompletedSnapshot = useCallback(
    async (emSnapshot) => {
      const key = getVerifiedCompletedStorageKey(user?.patientId);
      if (!key || !emSnapshot || normalizeIncomingStatus(emSnapshot.status) !== 'completed') return;
      try {
        await storage.setItem(key, JSON.stringify(emSnapshot));
      } catch (_) {}
    },
    [user?.patientId]
  );

  const clearVerifiedCompletedSnapshot = useCallback(async () => {
    const key = getVerifiedCompletedStorageKey(user?.patientId);
    if (!key) return;
    try {
      await storage.removeItem(key);
    } catch (_) {}
  }, [user?.patientId]);

  const loadDismissedCompletedId = useCallback(async () => {
    const key = getDismissedStorageKey(user?.patientId);
    if (!key) {
      stateRef.current.dismissedCompletedId = null;
      return null;
    }
    try {
      const raw = await storage.getItem(key);
      const parsed = raw ? Number(raw) : null;
      const valid = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      stateRef.current.dismissedCompletedId = valid;
      return valid;
    } catch (_) {
      return null;
    }
  }, [user?.patientId]);

  const saveDismissedCompletedId = useCallback(
    async (requestId) => {
      const parsed = Number(requestId);
      const valid = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
      stateRef.current.dismissedCompletedId = valid;
      const key = getDismissedStorageKey(user?.patientId);
      if (!key) return;
      try {
        if (valid) {
          await storage.setItem(key, String(valid));
        } else {
          await storage.removeItem(key);
        }
      } catch (_) {}
    },
    [user?.patientId]
  );

  const resetEmergencyState = useCallback(() => {
    stateRef.current.status = 'idle';
    stateRef.current.requestId = null;
    activeServerEmergencyRef.current = false;
    setEmergencyStatus('idle');
    setActiveEmergency(null);
    setAssignedDriver(null);
    setAmbulanceLocation(null);
    setSelectedHospital(null);
    setSelectedRoute(null);
    setAssignedRto(null);
    setRtoClearance(null);
    setQueuedSOSItem(null);
    setStaleQueueItem(null);
    setLastSyncError(null);
    setStaleNotice(null);
    setRadiusInfo(null);
    setNoDriverYetNotice(null);
    driverTelemetryService.setActiveTrip(null, null);
  }, []);

  const applyServerEmergencyRecord = useCallback(
    (em, { dismissedId = stateRef.current.dismissedCompletedId } = {}) => {
      if (!em || !em.status) return false;
      const normStatus = normalizeIncomingStatus(em.status);
      if (!normStatus) return false;

      const decision = shouldApplyEmergencyUpdate(
        { status: stateRef.current.status, requestId: stateRef.current.requestId },
        { status: normStatus, requestId: em.id },
        { dismissedCompletedRequestId: dismissedId }
      );
      if (!decision.apply) {
        return false;
      }

      if (normStatus === 'cancelled') {
        resetEmergencyState();
        return true;
      }

      stateRef.current.status = normStatus;
      if (em.id) {
        stateRef.current.requestId = Number(em.id);
      }

      setActiveEmergency((prev) => ({
        ...(prev && Number(prev.id) === Number(em.id) ? prev : {}),
        ...em,
        status: normStatus
      }));
      setEmergencyStatus(normStatus);
      setQueuedSOSItem(null);
      setStaleQueueItem(null);
      setLastSyncError(null);
      if (normStatus !== 'searching') {
        setNoDriverYetNotice(null);
      }

      setRadiusInfo({
        searchRadiusKm: em.search_radius_km || em.searchRadiusKm || 5,
        dispatchStage: em.dispatch_stage || 1
      });

      if (em.selected_hospital_id && em.hospital_name) {
        setSelectedHospital({
          id: em.selected_hospital_id,
          name: em.hospital_name,
          address: em.hospital_address,
          latitude: parseFloat(em.hospital_latitude),
          longitude: parseFloat(em.hospital_longitude),
          contact_number: em.hospital_contact_number,
          emergency_helpline: em.hospital_helpline,
          trauma_level: em.hospital_trauma_level,
          has_icu: em.hospital_has_icu,
          has_cardiac: em.hospital_has_cardiac,
          is_verified: em.hospital_is_verified
        });
      }

      if (em.route_distance_km != null || em.parsed_route_geometry) {
        setSelectedRoute({
          provider: em.route_provider,
          distanceKm: em.route_distance_km,
          durationSeconds: em.route_duration_seconds,
          etaMinutes: em.route_duration_seconds ? Math.max(1, Math.round(em.route_duration_seconds / 60)) : null,
          isRoadRoute: !!em.is_road_route,
          isTrafficAware: !!em.is_traffic_aware,
          routeSummary: em.route_summary,
          coordinates: em.parsed_route_geometry?.coordinates || null
        });
      }

      if (em.assigned_rto_code) {
        setAssignedRto({
          id: em.assigned_rto_office_id,
          rtoCode: em.assigned_rto_code,
          officeName: em.assigned_rto_name
        });
      }

      if (em.clearance_status) {
        setRtoClearance({
          id: em.clearance_id,
          clearanceStatus: em.clearance_status,
          actionNotes: em.clearance_notes,
          acknowledgedAt: em.clearance_acknowledged_at
        });
      }

      if (em.assigned_driver_id && role === 'patient') {
        setAssignedDriver({
          id: em.assigned_driver_id,
          fullName: em.driver_name,
          phoneNumber: em.driver_phone,
          profilePhoto: em.driver_photo,
          registrationNumber: em.ambulance_registration,
          ambulanceType: em.ambulance_type
        });
        if (em.driver_latitude && em.driver_longitude) {
          setAmbulanceLocation({
            latitude: parseFloat(em.driver_latitude),
            longitude: parseFloat(em.driver_longitude),
            heading: em.driver_heading || 0,
            speed: em.driver_speed || 0,
            timestamp: em.driver_location_updated_at || new Date().toISOString(),
            connectionState: em.telemetry_connection_state || 'live'
          });
        }
      }

      if (normStatus === 'completed') {
        persistVerifiedCompletedSnapshot({ ...em, status: 'completed' });
      }

      return true;
    },
    [persistVerifiedCompletedSnapshot, resetEmergencyState, role]
  );

  const checkActiveEmergency = useCallback(async () => {
    if (!isAuthenticated) return false;
    if (activeCheckPromiseRef.current) {
      return activeCheckPromiseRef.current;
    }

    const run = (async () => {
      try {
        const dismissedId =
          stateRef.current.dismissedCompletedId !== null
            ? stateRef.current.dismissedCompletedId
            : await loadDismissedCompletedId();

        const res = await api.get('/emergency/active');
        if (res.success && res.hasActiveEmergency && res.emergency) {
          applyServerEmergencyRecord(res.emergency, { dismissedId });
          return true;
        }

        if (res.success && !res.hasActiveEmergency) {
          const latest = res.latestEmergency || null;
          if (latest) {
            const latestNorm = normalizeIncomingStatus(latest.status);
            if (latestNorm === 'completed') {
              if (shouldRestoreCompletedEmergency(latest, dismissedId)) {
                applyServerEmergencyRecord(latest, { dismissedId });
              } else if (
                stateRef.current.status !== 'idle' &&
                isActiveServerEmergencyStatus(stateRef.current.status) &&
                (!stateRef.current.requestId || Number(latest.id) >= Number(stateRef.current.requestId))
              ) {
                resetEmergencyState();
              }
              return false;
            }

            if (latestNorm === 'cancelled') {
              const curId = stateRef.current.requestId;
              const isLockedCompleted =
                stateRef.current.status === 'completed' && (!curId || Number(latest.id) <= Number(curId));
              if (!isLockedCompleted && stateRef.current.status !== 'idle' && (!curId || Number(latest.id) >= Number(curId))) {
                resetEmergencyState();
              }
              return false;
            }
          }

          // Fallback: if we were tracking a specific request ID and latest wasn't provided, check it directly
          const trackedId = stateRef.current.requestId;
          if (trackedId && role === 'patient') {
            try {
              const byIdRes = await api.get(`/emergency/${trackedId}/status`);
              if (byIdRes.success && byIdRes.emergency) {
                const byIdNorm = normalizeIncomingStatus(byIdRes.emergency.status);
                if (byIdNorm === 'completed') {
                  if (shouldRestoreCompletedEmergency(byIdRes.emergency, dismissedId)) {
                    applyServerEmergencyRecord(byIdRes.emergency, { dismissedId });
                  } else {
                    resetEmergencyState();
                  }
                  return false;
                }
                if (byIdNorm === 'cancelled') {
                  resetEmergencyState();
                  return false;
                }
                applyServerEmergencyRecord(byIdRes.emergency, { dismissedId });
                return isActiveServerEmergencyStatus(byIdNorm);
              }
            } catch (_) {}
          }

          // Server confirmed no active emergency and no restorable completed trip
          if (isActiveServerEmergencyStatus(stateRef.current.status)) {
            resetEmergencyState();
          }
          return false;
        }
        return false;
      } catch (e) {
        console.log('[EmergencyContext] Could not fetch active emergency (possibly offline)');
        return null; // null signals network/unavailable rather than server confirming none
      }
    })();

    activeCheckPromiseRef.current = run;
    try {
      return await run;
    } finally {
      if (activeCheckPromiseRef.current === run) {
        activeCheckPromiseRef.current = null;
      }
    }
  }, [applyServerEmergencyRecord, isAuthenticated, loadDismissedCompletedId, resetEmergencyState, role]);

  const syncEmergencyById = useCallback(
    async (targetRequestId) => {
      const reqId = Number(targetRequestId);
      if (!isAuthenticated || role !== 'patient' || !Number.isFinite(reqId) || reqId <= 0) {
        return false;
      }
      // Never spend a sync call to downgrade to an older request ID
      if (stateRef.current.requestId && reqId < Number(stateRef.current.requestId)) {
        return false;
      }
      try {
        const res = await api.get(`/emergency/${reqId}/status`);
        if (res.success && res.emergency) {
          const dismissedId =
            stateRef.current.dismissedCompletedId !== null
              ? stateRef.current.dismissedCompletedId
              : await loadDismissedCompletedId();
          return applyServerEmergencyRecord(res.emergency, { dismissedId });
        }
      } catch (_) {
        return checkActiveEmergency();
      }
      return false;
    },
    [applyServerEmergencyRecord, checkActiveEmergency, isAuthenticated, loadDismissedCompletedId, role]
  );

  const applyRealtimeStatusEvent = useCallback(
    (rawPayload) => {
      const normalized = normalizeIncomingEmergencyPayload(rawPayload);
      if (!normalized) return false;

      const decision = shouldApplyEmergencyUpdate(
        { status: stateRef.current.status, requestId: stateRef.current.requestId },
        normalized,
        { dismissedCompletedRequestId: stateRef.current.dismissedCompletedId }
      );
      if (!decision.apply) {
        console.log('[EmergencyContext] Ignored stale/out-of-order status update:', decision.reason, normalized);
        return false;
      }

      if (normalized.status === 'cancelled') {
        resetEmergencyState();
        return true;
      }

      const nextId = normalized.requestId || stateRef.current.requestId;
      stateRef.current.status = normalized.status;
      if (nextId) stateRef.current.requestId = Number(nextId);

      setEmergencyStatus(normalized.status);
      if (normalized.status !== 'searching') {
        setNoDriverYetNotice(null);
      }
      if (normalized.driver) {
        setAssignedDriver((prev) => ({
          ...(prev || {}),
          id: normalized.driver.id || prev?.id,
          fullName: normalized.driver.full_name || normalized.driver.fullName || prev?.fullName,
          phoneNumber: normalized.driver.phone_number || normalized.driver.phoneNumber || prev?.phoneNumber,
          profilePhoto: normalized.driver.profile_photo || normalized.driver.profilePhoto || prev?.profilePhoto,
          registrationNumber:
            normalized.driver.registration_number || normalized.driver.registrationNumber || prev?.registrationNumber,
          ambulanceType: normalized.driver.ambulance_type || normalized.driver.ambulanceType || prev?.ambulanceType
        }));
        if (normalized.driver.current_latitude && normalized.driver.current_longitude) {
          setAmbulanceLocation({
            latitude: parseFloat(normalized.driver.current_latitude),
            longitude: parseFloat(normalized.driver.current_longitude),
            heading: 0,
            speed: 0,
            timestamp: new Date().toISOString()
          });
        }
      }
      if (normalized.hospital) {
        setSelectedHospital(normalized.hospital);
      }
      if (normalized.route) {
        setSelectedRoute(normalized.route);
      }
      if (normalized.assignedRto) {
        setAssignedRto(normalized.assignedRto);
      }
      if (normalized.clearance) {
        setRtoClearance({
          id: normalized.clearance.id,
          clearanceStatus: normalized.clearance.status
        });
      }

      let mergedSnapshot = null;
      setActiveEmergency((prev) => {
        mergedSnapshot = {
          ...(prev || {}),
          ...(nextId ? { id: nextId } : {}),
          ...(normalized.requestCode ? { requestCode: normalized.requestCode, request_code: normalized.requestCode } : {}),
          ...(normalized.hospital?.name ? { hospital_name: normalized.hospital.name } : {}),
          ...(normalized.completedAt ? { completed_at: normalized.completedAt } : {}),
          ...(normalized.updatedAt ? { updated_at: normalized.updatedAt } : {}),
          status: normalized.status
        };
        return mergedSnapshot;
      });

      if (normalized.status === 'completed') {
        persistVerifiedCompletedSnapshot({
          id: nextId,
          request_code: normalized.requestCode || activeEmergency?.request_code || null,
          status: 'completed',
          completed_at: normalized.completedAt || normalized.updatedAt || new Date().toISOString(),
          updated_at: normalized.updatedAt || new Date().toISOString(),
          hospital_id: normalized.hospital?.id || null,
          hospital_name: normalized.hospital?.name || selectedHospital?.name || null
        });
        // Reconcile full record (hospital, trip details) cleanly from PostgreSQL without reverting COMPLETED
        if (nextId) {
          syncEmergencyById(nextId).catch(() => {});
        }
      }

      return true;
    },
    [
      activeEmergency?.request_code,
      persistVerifiedCompletedSnapshot,
      resetEmergencyState,
      selectedHospital?.name,
      syncEmergencyById
    ]
  );

  /**
   * Synchronize queued offline SOS items from SQLite when network returns.
   * Uses a strict mutex lock + client idempotency key + stale/expiry safety policy.
   */
  const syncPendingSOSQueue = useCallback(async () => {
    if (!isAuthenticated || role !== 'patient' || !user?.patientId) return;
    if (isSyncingRef.current) return;
    // Never overwrite an already active server emergency with queued/stale offline prompts
    if (activeServerEmergencyRef.current) return;

    isSyncingRef.current = true;
    try {
      await localDb.init();
      const pendingItems = await localDb.getPendingSOSQueue(user.patientId);
      if (!pendingItems || pendingItems.length === 0) return;

      // Double-check live server state before processing queued items so active emergencies stay visible
      const serverAlreadyActive = await checkActiveEmergency();
      if (serverAlreadyActive === true) {
        return;
      }

      for (const item of pendingItems) {
        const idemKey = item.idempotency_key || `sos-legacy-${item.id}`;
        if (inFlightKeysRef.current.has(idemKey)) {
          continue;
        }

        const createdTimeMs = new Date(item.original_created_at || item.created_at).getTime();
        const ageMs = isNaN(createdTimeMs) ? 0 : Math.max(0, Date.now() - createdTimeMs);

        // Safety Rule: Very old offline SOS (> 30 min) never auto-dispatches
        if (ageMs > EXPIRE_OFFLINE_SOS_MAX_AGE_MS && !item.confirm_stale) {
          await localDb.markSOSExpired(
            item.id,
            'Offline SOS expired after 30 minutes to prevent dispatch to an outdated location.'
          );
          setStaleNotice(
            `An offline SOS saved at ${new Date(createdTimeMs).toLocaleTimeString()} expired because its location was too old. Tap SOS if you still need help.`
          );
          setQueuedSOSItem(null);
          setEmergencyStatus((curr) => (curr === 'queued_offline' || curr === 'sync_failed' ? 'idle' : curr));
          continue;
        }

        // Safety Rule: Stale offline SOS (> 5 min) requires explicit confirmation
        if (ageMs > FRESH_OFFLINE_SOS_MAX_AGE_MS && !item.confirm_stale) {
          setStaleQueueItem(item);
          setQueuedSOSItem(item);
          setEmergencyStatus('stale_confirmation');
          break; // Wait for explicit patient decision
        }

        inFlightKeysRef.current.add(idemKey);
        try {
          const payload = {
            latitude: item.latitude,
            longitude: item.longitude,
            accuracy_meters: item.accuracy_meters,
            pickup_address: item.pickup_address || 'Offline Queued GPS Location',
            timestamp_captured: item.location_timestamp || item.timestamp_captured,
            idempotency_key: idemKey,
            is_offline_queued: true,
            offline_queued_at: item.original_created_at || item.created_at,
            confirm_stale: !!item.confirm_stale
          };

          const res = await api.post('/emergency/sos', payload, { timeoutMs: 12000 });
          if (res.success && res.emergencyRequest) {
            // Mark synchronized ONLY after backend confirms creation
            await localDb.markSOSSynchronized(item.id);
            setQueuedSOSItem(null);
            setStaleQueueItem(null);
            setLastSyncError(null);
            applyServerEmergencyRecord(res.emergencyRequest);
          } else {
            throw new Error(res.message || 'Server did not confirm SOS');
          }
        } catch (syncErr) {
          if (syncErr.code === 'STALE_OFFLINE_SOS') {
            setStaleQueueItem(item);
            setQueuedSOSItem(item);
            setEmergencyStatus('stale_confirmation');
            break;
          }
          if (syncErr.code === 'OFFLINE_SOS_EXPIRED') {
            await localDb.markSOSExpired(item.id, syncErr.message);
            setStaleNotice(syncErr.message);
            setQueuedSOSItem(null);
            setEmergencyStatus((curr) => (curr === 'queued_offline' || curr === 'sync_failed' ? 'idle' : curr));
            continue;
          }

          // Preserve pending record on failure!
          const nextAttempts = (item.attempts || 0) + 1;
          await localDb.markSOSAttempt(item.id, nextAttempts, syncErr.message, 'failed');
          setQueuedSOSItem({ ...item, attempts: nextAttempts, last_error: syncErr.message, status: 'failed' });
          setLastSyncError(syncErr.message);
          setEmergencyStatus('sync_failed');
          break;
        } finally {
          inFlightKeysRef.current.delete(idemKey);
        }
      }
    } finally {
      isSyncingRef.current = false;
    }
  }, [applyServerEmergencyRecord, checkActiveEmergency, isAuthenticated, role, user?.patientId]);

  // Restore active OR latest completed emergency from backend PostgreSQL on login/boot/role switch
  useEffect(() => {
    resetEmergencyState();
    stateRef.current.dismissedCompletedId = null;
    if (!isAuthenticated) {
      return;
    }

    let cancelled = false;
    (async () => {
      const dismissedId = await loadDismissedCompletedId();
      const activeResult = await checkActiveEmergency();
      if (cancelled || activeResult === true) return;

      // Only if checkActiveEmergency couldn't reach server (returned null = offline),
      // restore an already backend-verified completed snapshot so UI stays consistent until online sync.
      if (activeResult === null && role === 'patient' && user?.patientId) {
        try {
          const cachedKey = getVerifiedCompletedStorageKey(user.patientId);
          const rawCached = cachedKey ? await storage.getItem(cachedKey) : null;
          if (rawCached && !cancelled) {
            const parsed = JSON.parse(rawCached);
            if (shouldRestoreCompletedEmergency(parsed, dismissedId)) {
              applyServerEmergencyRecord(parsed, { dismissedId });
              return;
            }
          }
        } catch (_) {}
      }

      if (role === 'patient' && user?.patientId && stateRef.current.status === 'idle') {
        const latestQueued = await localDb.getLatestUnsyncedSOS(user.patientId);
        if (latestQueued && !cancelled) {
          const createdMs = new Date(latestQueued.original_created_at || latestQueued.created_at).getTime();
          const ageMs = isNaN(createdMs) ? 0 : Math.max(0, Date.now() - createdMs);

          if (ageMs > EXPIRE_OFFLINE_SOS_MAX_AGE_MS) {
            await localDb.markSOSExpired(latestQueued.id, 'Expired on boot (>30 min old)');
            setStaleNotice('Previous offline SOS expired because its location was outdated. Press SOS if you currently need an ambulance.');
          } else if (ageMs > FRESH_OFFLINE_SOS_MAX_AGE_MS) {
            setQueuedSOSItem(latestQueued);
            setStaleQueueItem(latestQueued);
            setEmergencyStatus('stale_confirmation');
          } else {
            setQueuedSOSItem(latestQueued);
            setEmergencyStatus(latestQueued.status === 'failed' ? 'sync_failed' : 'queued_offline');
            const netState = await NetInfo.fetch().catch(() => ({ isConnected: true }));
            if (netState.isConnected && netState.isInternetReachable !== false) {
              syncPendingSOSQueue();
            }
          }
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    isAuthenticated,
    role,
    user?.patientId,
    applyServerEmergencyRecord,
    checkActiveEmergency,
    loadDismissedCompletedId,
    resetEmergencyState,
    syncPendingSOSQueue
  ]);

  // Network-state, AppState foreground, Socket reconnect & Push notification reconciliation
  useEffect(() => {
    if (!isAuthenticated || role !== 'patient' || !user?.patientId) return undefined;

    const reconcileFromServer = async () => {
      await checkActiveEmergency();
      await syncPendingSOSQueue();
    };

    const unsubscribeNetInfo = NetInfo.addEventListener((state) => {
      const connected = !!(state.isConnected && state.isInternetReachable !== false);
      setIsNetworkConnected(connected);

      if (connected && !wasConnectedRef.current) {
        console.log('[EmergencyContext] Internet restored — syncing active emergency & offline queue...');
        reconcileFromServer();
      } else if (connected) {
        syncPendingSOSQueue();
      }
      wasConnectedRef.current = connected;
    });

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        NetInfo.fetch()
          .then((s) => {
            const connected = !!(s.isConnected && s.isInternetReachable !== false);
            setIsNetworkConnected(connected);
            if (connected) {
              reconcileFromServer();
            }
          })
          .catch(() => {
            reconcileFromServer();
          });
      }
    });

    const unsubscribeSocketConn = socket.registerCustomListener('connection_change', (connected) => {
      if (connected) {
        reconcileFromServer();
      }
    });

    // Listen to Expo notifications (foreground & background tap) to verify actual backend status
    // without trusting stale notifications or marking terminal completion from a non-terminal alert.
    let notifRecvSub = null;
    let notifRespSub = null;
    try {
      const Notifications = require('expo-notifications');
      const handleNotificationEvent = (notification) => {
        const data = notification?.request?.content?.data || {};
        const notifReqId = extractEmergencyRequestId(data);
        if (notifReqId && stateRef.current.requestId && notifReqId < stateRef.current.requestId) {
          console.log('[EmergencyContext] Ignoring stale notification for older request', notifReqId);
          return;
        }
        if (notifReqId) {
          syncEmergencyById(notifReqId).catch(() => {});
        } else {
          checkActiveEmergency().catch(() => {});
        }
      };

      if (Notifications?.addNotificationReceivedListener) {
        notifRecvSub = Notifications.addNotificationReceivedListener(handleNotificationEvent);
      }
      if (Notifications?.addNotificationResponseReceivedListener) {
        notifRespSub = Notifications.addNotificationResponseReceivedListener((resp) => {
          handleNotificationEvent(resp?.notification);
        });
      }
    } catch (_) {}

    return () => {
      unsubscribeNetInfo();
      appStateSub.remove();
      unsubscribeSocketConn();
      notifRecvSub?.remove?.();
      notifRespSub?.remove?.();
    };
  }, [isAuthenticated, role, user?.patientId, checkActiveEmergency, syncEmergencyById, syncPendingSOSQueue]);

  // Safety-net periodic sync while an emergency is non-terminal (handles silent socket drops)
  useEffect(() => {
    if (!isAuthenticated || role !== 'patient' || !user?.patientId || !isNetworkConnected) {
      return undefined;
    }
    if (!isActiveServerEmergencyStatus(emergencyStatus)) {
      return undefined;
    }

    const timer = setInterval(() => {
      checkActiveEmergency().catch(() => {});
    }, ACTIVE_POLL_INTERVAL_MS);

    return () => clearInterval(timer);
  }, [isAuthenticated, role, user?.patientId, isNetworkConnected, emergencyStatus, checkActiveEmergency]);

  // Real-time Socket.IO listeners for patient & driver RTO updates
  useEffect(() => {
    if (!isAuthenticated) {
      driverTelemetryService.stop();
      return undefined;
    }

    const handleRtoStatusUpdate = (clr) => {
      console.log('[EmergencyContext] RTO clearance update:', clr);
      setRtoClearance(clr);
    };

    if (role === 'driver') {
      socket.on('emergency:rto_status', handleRtoStatusUpdate);
      return () => {
        socket.off('emergency:rto_status', handleRtoStatusUpdate);
      };
    }

    if (role !== 'patient' || !user?.patientId) return undefined;

    const handleEmergencyAccepted = (data) => {
      console.log('[EmergencyContext] Driver accepted SOS:', data);
      applyRealtimeStatusEvent({
        ...data,
        newStatus: data?.status || 'accepted',
        status: data?.status || 'accepted'
      });
    };

    const handleAmbulanceLocation = (telemetry) => {
      const telemetryReqId = extractEmergencyRequestId(telemetry);
      if (telemetryReqId && stateRef.current.requestId && telemetryReqId !== stateRef.current.requestId) {
        return;
      }
      setAmbulanceLocation({
        latitude: parseFloat(telemetry.latitude),
        longitude: parseFloat(telemetry.longitude),
        heading: telemetry.heading || 0,
        speed: telemetry.speed || 0,
        timestamp: telemetry.timestamp || new Date().toISOString(),
        connectionState: telemetry.connectionState || 'live'
      });
    };

    const handleStatusUpdate = (statusData) => {
      console.log('[EmergencyContext] Status update:', statusData);
      applyRealtimeStatusEvent(statusData);
    };

    const handleRadiusExpanded = (data) => {
      const reqId = extractEmergencyRequestId(data);
      if (reqId && stateRef.current.requestId && reqId !== stateRef.current.requestId) return;
      if (stateRef.current.status !== 'searching') return;
      console.log('[EmergencyContext] Search radius expanded:', data);
      setRadiusInfo({
        searchRadiusKm: data.searchRadiusKm,
        dispatchStage: data.dispatchStage
      });
    };

    const handleNoDriverYet = (data) => {
      const reqId = extractEmergencyRequestId(data);
      if (reqId && stateRef.current.requestId && reqId !== stateRef.current.requestId) return;
      if (stateRef.current.status !== 'searching') return;
      setNoDriverYetNotice(data.message);
    };

    socket.on('emergency:accepted', handleEmergencyAccepted);
    socket.on('emergency:ambulance_location', handleAmbulanceLocation);
    socket.on('emergency:status_update', handleStatusUpdate);
    socket.on('emergency:radius_expanded', handleRadiusExpanded);
    socket.on('emergency:no_driver_yet', handleNoDriverYet);
    socket.on('emergency:rto_status', handleRtoStatusUpdate);

    return () => {
      socket.off('emergency:accepted', handleEmergencyAccepted);
      socket.off('emergency:ambulance_location', handleAmbulanceLocation);
      socket.off('emergency:status_update', handleStatusUpdate);
      socket.off('emergency:radius_expanded', handleRadiusExpanded);
      socket.off('emergency:no_driver_yet', handleNoDriverYet);
      socket.off('emergency:rto_status', handleRtoStatusUpdate);
    };
  }, [isAuthenticated, role, user?.patientId, applyRealtimeStatusEvent]);

  /**
   * CORE 1-TAP SOS TRIGGER
   * Automatically fetches GPS, zero manual input required from patient.
   * Never falsely claims "SOS sent" if backend did not confirm receipt!
   */
  const triggerSOS = async () => {
    if (
      isSubmittingSOS ||
      (stateRef.current.status !== 'idle' && stateRef.current.status !== 'stale_confirmation')
    ) {
      return;
    }

    setIsSubmittingSOS(true);
    setStaleNotice(null);
    setLastSyncError(null);
    setNoDriverYetNotice(null);

    const originalCreatedAt = new Date().toISOString();
    const idempotencyKey = createIdempotencyKey();
    let capturedLocation = null;

    try {
      capturedLocation = await locationService.getCurrentLocation();
    } catch (locErr) {
      console.warn('GPS acquisition warning:', locErr.message);
    }

    const payload = {
      latitude: capturedLocation ? capturedLocation.latitude : null,
      longitude: capturedLocation ? capturedLocation.longitude : null,
      accuracy_meters: capturedLocation ? capturedLocation.accuracy : null,
      pickup_address: capturedLocation
        ? capturedLocation.isLastKnown
          ? 'Last Known Device GPS Location (Fallback)'
          : 'Current Real-Time GPS Location'
        : null,
      timestamp_captured: capturedLocation ? capturedLocation.timestamp : null,
      idempotency_key: idempotencyKey,
      is_offline_queued: false
    };

    const netState = await NetInfo.fetch().catch(() => ({ isConnected: true }));
    const clearlyOffline = !netState.isConnected || netState.isInternetReachable === false;

    if (clearlyOffline) {
      if (user?.patientId) {
        const queued = await localDb.enqueuePendingSOS({
          patientId: user.patientId,
          latitude: payload.latitude,
          longitude: payload.longitude,
          accuracy_meters: payload.accuracy_meters,
          timestamp_captured: payload.timestamp_captured,
          original_created_at: originalCreatedAt,
          idempotency_key: idempotencyKey
        });
        setQueuedSOSItem(queued || { idempotency_key: idempotencyKey, original_created_at: originalCreatedAt });
      }
      stateRef.current.status = 'queued_offline';
      setEmergencyStatus('queued_offline');
      setIsSubmittingSOS(false);

      Alert.alert(
        'Saved on This Device — Waiting for Internet',
        'No internet connection detected. Your SOS has been saved locally and will sync automatically when connectivity returns.\n\nFor immediate help, call 108 or 112 right now.',
        [
          { text: 'Call 108 Now', onPress: () => callService.dialAmbulance108(), style: 'destructive' },
          { text: 'Call 112', onPress: () => callService.dialNational112() },
          { text: 'OK', style: 'cancel' }
        ]
      );
      return;
    }

    try {
      const res = await api.post('/emergency/sos', payload, { timeoutMs: 12000 });

      if (res.success && res.emergencyRequest) {
        await clearVerifiedCompletedSnapshot();
        applyServerEmergencyRecord(res.emergencyRequest);
        setIsSubmittingSOS(false);
      } else {
        throw new Error(res.message || 'Server did not confirm SOS');
      }
    } catch (netErr) {
      console.warn('SOS transmission failed. Storing in offline queue:', netErr.message);

      if (user?.patientId) {
        const queued = await localDb.enqueuePendingSOS({
          patientId: user.patientId,
          latitude: payload.latitude,
          longitude: payload.longitude,
          accuracy_meters: payload.accuracy_meters,
          timestamp_captured: payload.timestamp_captured,
          original_created_at: originalCreatedAt,
          idempotency_key: idempotencyKey
        });
        setQueuedSOSItem(queued || { idempotency_key: idempotencyKey, original_created_at: originalCreatedAt });
      }

      if (netErr.isNetworkError) {
        stateRef.current.status = 'queued_offline';
        setEmergencyStatus('queued_offline');
      } else {
        setLastSyncError(netErr.message);
        stateRef.current.status = 'sync_failed';
        setEmergencyStatus('sync_failed');
      }
      setIsSubmittingSOS(false);

      Alert.alert(
        netErr.isNetworkError ? 'Saved on This Device — Waiting for Internet' : 'Failed to Synchronize — Call 108 or 112',
        netErr.isNetworkError
          ? 'Could not reach the dispatch server. Your SOS is saved locally and will automatically sync when internet returns.\n\nCall 108 or 112 immediately if urgent.'
          : `Failed to send SOS (${netErr.message}). Your request is preserved locally. Please call 108 or 112 immediately.`,
        [
          { text: 'Call 108 Now', onPress: () => callService.dialAmbulance108(), style: 'destructive' },
          { text: 'Call 112', onPress: () => callService.dialNational112() },
          { text: 'OK', style: 'cancel' }
        ]
      );
    }
  };

  /**
   * Patient acknowledges the RED COMPLETED screen to return the SOS button to ready ('idle')
   * or immediately start a brand-new SOS emergency.
   */
  const acknowledgeCompletedEmergency = useCallback(
    async ({ startNewSos = false } = {}) => {
      const completedId = stateRef.current.requestId;
      if (completedId) {
        await saveDismissedCompletedId(completedId);
      }
      await clearVerifiedCompletedSnapshot();
      resetEmergencyState();
      if (startNewSos) {
        await triggerSOS();
      }
    },
    [clearVerifiedCompletedSnapshot, resetEmergencyState, saveDismissedCompletedId]
  );

  const confirmStaleQueuedSOS = async (useCurrentLocation = true) => {
    if (!staleQueueItem) return;

    if (useCurrentLocation) {
      await localDb.markSOSExpired(staleQueueItem.id, 'Superseded by fresh current GPS SOS');
      setStaleQueueItem(null);
      setQueuedSOSItem(null);
      stateRef.current.status = 'idle';
      setEmergencyStatus('idle');
      await triggerSOS();
      return;
    }

    await localDb.markSOSConfirmStale(staleQueueItem.id);
    setStaleQueueItem(null);
    stateRef.current.status = 'queued_offline';
    setEmergencyStatus('queued_offline');
    await syncPendingSOSQueue();
  };

  const dismissStaleQueuedSOS = async () => {
    if (staleQueueItem) {
      await localDb.markSOSExpired(staleQueueItem.id, 'Dismissed by patient');
    }
    setStaleQueueItem(null);
    setQueuedSOSItem(null);
    stateRef.current.status = 'idle';
    setEmergencyStatus('idle');
  };

  const retrySyncPendingSOS = async () => {
    await syncPendingSOSQueue();
  };

  const cancelSOS = async (reason = 'Cancelled by patient') => {
    if (stateRef.current.status === 'completed') {
      await acknowledgeCompletedEmergency({ startNewSos: false });
      return;
    }

    if (queuedSOSItem && !activeEmergency?.id) {
      await localDb.markSOSExpired(queuedSOSItem.id, reason);
      resetEmergencyState();
      return;
    }

    if (!activeEmergency?.id) {
      resetEmergencyState();
      return;
    }

    try {
      await api.post('/emergency/cancel', {
        emergencyRequestId: activeEmergency.id,
        reason
      });
      resetEmergencyState();
    } catch (err) {
      console.error('Cancel SOS error:', err);
      Alert.alert('Cancellation Failed', err.message || 'Could not cancel request on server.');
    }
  };

  return (
    <EmergencyContext.Provider
      value={{
        emergencyStatus,
        activeEmergency,
        assignedDriver,
        ambulanceLocation,
        selectedHospital,
        selectedRoute,
        assignedRto,
        rtoClearance,
        isSubmittingSOS,
        queuedSOSItem,
        staleQueueItem,
        lastSyncError,
        staleNotice,
        isNetworkConnected,
        radiusInfo,
        noDriverYetNotice,
        triggerSOS,
        retrySyncPendingSOS,
        confirmStaleQueuedSOS,
        dismissStaleQueuedSOS,
        cancelSOS,
        acknowledgeCompletedEmergency,
        checkActiveEmergency,
        syncEmergencyById,
        setEmergencyStatus,
        setActiveEmergency,
        clearStaleNotice: () => setStaleNotice(null)
      }}
    >
      {children}
    </EmergencyContext.Provider>
  );
};

export const useEmergency = () => useContext(EmergencyContext);
