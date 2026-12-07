import React, { createContext, useState, useEffect, useContext, useCallback } from 'react';
import storage from '../utils/storage';
import api from '../services/api';
import socket from '../services/socket';
import localDb from '../database/sqlite';
import driverTelemetryService from '../services/driverTelemetryService';
import { prepareAndRegisterPushToken } from '../services/pushRegistrationService';

const AuthContext = createContext();

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [role, setRole] = useState(null); // 'patient' or 'driver'
  const [token, setToken] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isAuthenticated, setIsAuthenticated] = useState(false);

  const clearLocalSession = useCallback(async () => {
    try {
      await storage.removeItem('@pattrack_token');
      await storage.removeItem('@pattrack_refresh_token');
      await storage.removeItem('@pattrack_role');
      await storage.removeItem('@pattrack_user');
    } catch (e) {
      console.warn('Error clearing local session:', e);
    }
    socket.disconnect();
    driverTelemetryService.stop();
    setToken(null);
    setUser(null);
    setRole(null);
    setIsAuthenticated(false);
  }, []);

  // Register session expiration handler so invalid/revoked refresh tokens cleanly reset UI
  useEffect(() => {
    api.setOnSessionExpired(() => {
      clearLocalSession();
    });
  }, [clearLocalSession]);

  // Requirement 4 & Feature D: Persistent authentication on app launch
  useEffect(() => {
    loadStoredSession();
  }, []);

  const persistAuthTokens = async (res, fallbackRole) => {
    const accessToken = res.accessToken || res.token;
    const activeRole = res.activeRole || res.user?.activeRole || res.user?.role || fallbackRole;
    await storage.setItem('@pattrack_token', accessToken);
    if (res.refreshToken) {
      await storage.setItem('@pattrack_refresh_token', res.refreshToken);
    }
    await storage.setItem('@pattrack_role', activeRole);
    await storage.setItem('@pattrack_user', JSON.stringify(res.user));
    return { accessToken, activeRole };
  };

  const refreshUserProfile = useCallback(async () => {
    try {
      const res = await api.get('/auth/me');
      if (res.success && res.user) {
        const activeRole = res.user.activeRole || res.user.role;
        setUser(res.user);
        if (activeRole) {
          setRole(activeRole);
          await storage.setItem('@pattrack_role', activeRole);
        }
        await storage.setItem('@pattrack_user', JSON.stringify(res.user));
        if (activeRole === 'patient' && res.user.profile) {
          await localDb.cachePatientProfile(res.user.profile);
        }
        return res.user;
      }
    } catch (err) {
      console.warn('[Auth] Profile refresh warning:', err.message);
    }
    return null;
  }, []);

  const loadStoredSession = async () => {
    try {
      setIsLoading(true);
      await localDb.init();

      const storedToken = await storage.getItem('@pattrack_token');
      const storedRefreshToken = await storage.getItem('@pattrack_refresh_token');
      const storedRole = await storage.getItem('@pattrack_role');
      const storedUser = await storage.getItem('@pattrack_user');

      if (storedToken && storedUser) {
        const parsedUser = typeof storedUser === 'string' ? JSON.parse(storedUser) : storedUser;
        setToken(storedToken);
        setRole(storedRole);
        setUser(parsedUser);
        setIsAuthenticated(true);
        socket.setAuthToken(storedToken);

        if (storedRole === 'patient' && parsedUser.patientId) {
          socket.joinPatientRoom(parsedUser.patientId);
        } else if (storedRole === 'driver' && parsedUser.driverId) {
          socket.joinDriverRoom(parsedUser.driverId, parsedUser.profile?.is_online);
        }

        // Silent background session validation & legacy 30d-token upgrade
        try {
          if (!storedRefreshToken) {
            try {
              const upgradeRes = await api.post('/auth/upgrade-session', {});
              if (upgradeRes.success) {
                const nextAccess = upgradeRes.accessToken || upgradeRes.token;
                await storage.setItem('@pattrack_token', nextAccess);
                if (upgradeRes.refreshToken) {
                  await storage.setItem('@pattrack_refresh_token', upgradeRes.refreshToken);
                }
                setToken(nextAccess);
                socket.setAuthToken(nextAccess);
              }
            } catch (upgErr) {
              console.log('[Auth] Session upgrade skipped/deferred:', upgErr.message);
            }
          }

          const res = await api.get('/auth/me');
          if (res.success && res.user) {
            setUser(res.user);
            await storage.setItem('@pattrack_user', JSON.stringify(res.user));
            if (res.user.role === 'patient' && res.user.profile) {
              await localDb.cachePatientProfile(res.user.profile);
            }
          }
        } catch (syncErr) {
          if (syncErr.isNetworkError) {
            console.log('[Auth] Operating in offline mode with cached session');
          } else {
            console.log('[Auth] Background session check notice:', syncErr.message);
          }
        }
      }
    } catch (e) {
      console.warn('[Auth] Error restoring session:', e);
    } finally {
      setIsLoading(false);
    }
  };

  const login = async (loginId, password, targetRole = null) => {
    try {
      const res = await api.post('/auth/login', {
        loginId,
        password,
        ...(targetRole ? { targetRole } : {})
      });
      if (res.success && (res.accessToken || res.token)) {
        const { accessToken, activeRole } = await persistAuthTokens(
          res,
          targetRole || res.user?.role
        );

        setToken(accessToken);
        setRole(activeRole);
        setUser(res.user);
        setIsAuthenticated(true);
        socket.disconnect();
        socket.setAuthToken(accessToken);

        if (activeRole === 'patient') {
          socket.joinPatientRoom(res.user.patientId);
          await refreshUserProfile();
        } else if (activeRole === 'driver') {
          socket.joinDriverRoom(res.user.driverId, false);
          await refreshUserProfile();
        }
        prepareAndRegisterPushToken().catch(() => {});

        return { success: true, user: res.user, role: activeRole };
      }
      return { success: false, message: res.message || 'Login failed' };
    } catch (err) {
      return {
        success: false,
        code: err.code,
        availableRoles: err.data?.availableRoles,
        verificationStatus: err.data?.verificationStatus,
        message: err.message || 'Network error logging in'
      };
    }
  };

  const registerPatient = async (registrationData) => {
    try {
      const res = await api.post('/auth/register/patient', registrationData, { timeoutMs: 25000 });
      if (res.success && (res.accessToken || res.token)) {
        const { accessToken } = await persistAuthTokens(res, 'patient');

        setToken(accessToken);
        setRole('patient');
        setUser(res.user);
        setIsAuthenticated(true);
        socket.disconnect();
        socket.setAuthToken(accessToken);

        socket.joinPatientRoom(res.user.patientId);
        await refreshUserProfile();
        prepareAndRegisterPushToken().catch(() => {});
        return { success: true, roleAttached: !!res.roleAttached };
      }
      return { success: false, message: res.message || 'Registration failed' };
    } catch (err) {
      return {
        success: false,
        code: err.code,
        message: err.message || 'Network error registering patient'
      };
    }
  };

  const registerDriver = async (driverData) => {
    try {
      const res = await api.post('/auth/register/driver', driverData, { timeoutMs: 25000 });
      if (res.success && (res.accessToken || res.token)) {
        const { accessToken } = await persistAuthTokens(res, 'driver');

        setToken(accessToken);
        setRole('driver');
        setUser(res.user);
        setIsAuthenticated(true);
        socket.disconnect();
        socket.setAuthToken(accessToken);

        socket.joinDriverRoom(res.user.driverId, false);
        await refreshUserProfile();
        prepareAndRegisterPushToken().catch(() => {});
        return { success: true, roleAttached: !!res.roleAttached };
      }
      return {
        success: false,
        message: res.message || 'Registration failed'
      };
    } catch (err) {
      return {
        success: false,
        code: err.code,
        message: err.message || 'Network error registering driver'
      };
    }
  };

  const switchRole = async (targetRole) => {
    try {
      const res = await api.post('/auth/switch-role', { targetRole });
      if (res.success && (res.accessToken || res.token)) {
        socket.disconnect();
        driverTelemetryService.stop();
        const { accessToken, activeRole } = await persistAuthTokens(res, targetRole);
        setToken(accessToken);
        setRole(activeRole);
        setUser(res.user);
        setIsAuthenticated(true);
        socket.setAuthToken(accessToken);

        if (activeRole === 'patient' && res.user?.patientId) {
          socket.joinPatientRoom(res.user.patientId);
        } else if (activeRole === 'driver' && res.user?.driverId) {
          socket.joinDriverRoom(res.user.driverId, false);
        }
        await refreshUserProfile();
        prepareAndRegisterPushToken().catch(() => {});
        return { success: true, user: res.user, role: activeRole };
      }
      return { success: false, message: res.message || 'Unable to switch role' };
    } catch (err) {
      return {
        success: false,
        code: err.code,
        verificationStatus: err.data?.verificationStatus,
        message: err.message || 'Failed to switch role'
      };
    }
  };

  const changePassword = async (currentPassword, newPassword) => {
    try {
      const res = await api.post('/auth/change-password', { currentPassword, newPassword });
      if (res.success) {
        if (res.accessToken) {
          await storage.setItem('@pattrack_token', res.accessToken);
          setToken(res.accessToken);
          socket.setAuthToken(res.accessToken);
        }
        if (res.refreshToken) {
          await storage.setItem('@pattrack_refresh_token', res.refreshToken);
        }
        return { success: true, message: res.message || 'Password updated successfully.' };
      }
      return { success: false, message: res.message || 'Could not update password.' };
    } catch (err) {
      return {
        success: false,
        code: err.code,
        message: err.message || 'Error updating password.'
      };
    }
  };

  const logout = async () => {
    try {
      const storedRefreshToken = await storage.getItem('@pattrack_refresh_token');
      await api.post('/auth/logout', {
        refreshToken: storedRefreshToken || null,
        allDevices: true
      }).catch(() => {});
    } catch (e) {
      console.warn('Logout server revocation warning:', e);
    }
    await clearLocalSession();
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        role,
        token,
        isLoading,
        isAuthenticated,
        login,
        registerPatient,
        registerDriver,
        switchRole,
        changePassword,
        refreshUserProfile,
        logout,
        setUser
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => useContext(AuthContext);
