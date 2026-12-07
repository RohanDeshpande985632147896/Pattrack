import storage from '../utils/storage';
import { getApiBaseUrl } from '../config/constants';

const AUTH_EXEMPT_REFRESH_PATHS = [
  '/auth/login',
  '/auth/register/patient',
  '/auth/register/driver',
  '/auth/refresh',
  '/auth/logout'
];

class ApiService {
  constructor() {
    this.baseUrl = getApiBaseUrl();
    this.refreshPromise = null;
    this.onSessionExpired = null;
  }

  setCustomBaseUrl(url) {
    this.baseUrl = url;
  }

  setOnSessionExpired(callback) {
    this.onSessionExpired = callback;
  }

  async getHeaders(isMultipart = false) {
    const headers = {
      Accept: 'application/json'
    };
    if (!isMultipart) {
      headers['Content-Type'] = 'application/json';
    }
    try {
      const token = await storage.getItem('@pattrack_token');
      if (token) {
        headers['Authorization'] = `Bearer ${token}`;
      }
    } catch (e) {
      console.warn('Error reading stored auth token:', e);
    }
    return headers;
  }

  /**
   * Single-flight refresh token rotation.
   * Ensures concurrent 401 responses share one /auth/refresh request.
   */
  async refreshAccessToken() {
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    this.refreshPromise = (async () => {
      const storedRefreshToken = await storage.getItem('@pattrack_refresh_token');
      const activeRole = await storage.getItem('@pattrack_role');
      if (!storedRefreshToken) {
        const err = new Error('No refresh token available');
        err.status = 401;
        throw err;
      }

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);

      let response;
      try {
        response = await fetch(`${this.baseUrl}/auth/refresh`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body: JSON.stringify({
            refreshToken: storedRefreshToken,
            ...(activeRole ? { activeRole } : {})
          }),
          signal: controller.signal
        });
      } catch (netErr) {
        const err = new Error(netErr.name === 'AbortError' ? 'Refresh request timed out' : netErr.message);
        err.isNetworkError = true;
        throw err;
      } finally {
        clearTimeout(timeoutId);
      }

      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.success) {
        // Refresh token rejected/expired/reused -> clear local tokens and trigger logout
        if (response.status === 401 || response.status === 403) {
          await storage.removeItem('@pattrack_token');
          await storage.removeItem('@pattrack_refresh_token');
          if (typeof this.onSessionExpired === 'function') {
            this.onSessionExpired(data.message || 'Session expired');
          }
        }
        const err = new Error(data.message || 'Session refresh failed');
        err.status = response.status;
        err.code = data.code;
        throw err;
      }

      const nextAccess = data.accessToken || data.token;
      await storage.setItem('@pattrack_token', nextAccess);
      if (data.refreshToken) {
        await storage.setItem('@pattrack_refresh_token', data.refreshToken);
      }
      return nextAccess;
    })();

    try {
      return await this.refreshPromise;
    } finally {
      this.refreshPromise = null;
    }
  }

  async request(endpoint, options = {}, isRetry = false) {
    const url = `${this.baseUrl}${endpoint}`;
    const isMultipart = !!options.isMultipart || (typeof FormData !== 'undefined' && options.body instanceof FormData);
    const headers = await this.getHeaders(isMultipart);

    const timeoutMs = options.timeoutMs || 12000;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    const config = {
      method: options.method || 'GET',
      headers: {
        ...headers,
        ...(options.headers || {})
      },
      signal: controller.signal
    };

    if (isMultipart) {
      // Never pass manual Content-Type for FormData so native XHR / OkHttp generates the multipart boundary
      for (const key of Object.keys(config.headers)) {
        if (key.toLowerCase() === 'content-type') {
          delete config.headers[key];
        }
      }
    }

    if (options.body !== undefined) {
      if (isMultipart || typeof options.body === 'string') {
        config.body = options.body;
      } else {
        config.body = JSON.stringify(options.body);
      }
    }

    let response;
    try {
      if (isMultipart && typeof XMLHttpRequest !== 'undefined') {
        clearTimeout(timeoutId);
        response = await this.sendMultipartViaXHR(url, config.method, config.headers, config.body, timeoutMs);
      } else {
        response = await fetch(url, config);
      }
    } catch (fetchErr) {
      clearTimeout(timeoutId);
      if (fetchErr && fetchErr.isNetworkError) {
        console.warn(`[API Network Error] ${endpoint}:`, fetchErr.message);
        throw fetchErr;
      }
      const isTimeout = fetchErr.name === 'AbortError';
      const err = new Error(isTimeout ? 'Server request timed out' : fetchErr.message || 'Network connection failed');
      err.isNetworkError = true;
      err.isTimeout = isTimeout;
      console.warn(`[API Network Error] ${endpoint}:`, err.message);
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }

    const data = await response.json().catch(() => ({}));

    // Handle short-lived access token expiry or revocation via refresh token rotation
    if (
      response.status === 401 &&
      !isRetry &&
      !AUTH_EXEMPT_REFRESH_PATHS.includes(endpoint)
    ) {
      if (data.code === 'SESSION_REVOKED' || data.code === 'ROLE_INACTIVE') {
        await storage.removeItem('@pattrack_token');
        await storage.removeItem('@pattrack_refresh_token');
        if (this.onSessionExpired) {
          this.onSessionExpired();
        }
      } else {
        const hasRefresh = await storage.getItem('@pattrack_refresh_token');
        if (hasRefresh && (data.code === 'TOKEN_EXPIRED' || !data.code)) {
          try {
            await this.refreshAccessToken();
            return this.request(endpoint, options, true);
          } catch (refreshErr) {
            throw refreshErr;
          }
        }
      }
    }

    if (!response.ok) {
      const err = new Error(data.message || `Request failed with status ${response.status}`);
      err.status = response.status;
      err.code = data.code;
      err.data = data;
      console.error(`[API Error] ${endpoint}:`, err.message);
      throw err;
    }

    return data;
  }

  sendMultipartViaXHR(url, method, headers, body, timeoutMs) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open(method || 'POST', url, true);
      xhr.timeout = timeoutMs || 30000;

      Object.entries(headers || {}).forEach(([key, value]) => {
        if (key.toLowerCase() !== 'content-type' && value !== undefined && value !== null) {
          xhr.setRequestHeader(key, String(value));
        }
      });

      xhr.onload = () => {
        const rawText = typeof xhr.responseText === 'string' ? xhr.responseText : '';
        resolve({
          ok: xhr.status >= 200 && xhr.status < 300,
          status: xhr.status,
          json: async () => {
            if (!rawText) return {};
            return JSON.parse(rawText);
          }
        });
      };

      xhr.onerror = () => {
        const err = new Error('Network connection failed while uploading document');
        err.isNetworkError = true;
        err.isTimeout = false;
        reject(err);
      };

      xhr.ontimeout = () => {
        const err = new Error('Document upload timed out');
        err.isNetworkError = true;
        err.isTimeout = true;
        reject(err);
      };

      xhr.onabort = () => {
        const err = new Error('Document upload was aborted');
        err.isNetworkError = true;
        err.isTimeout = false;
        reject(err);
      };

      xhr.send(body);
    });
  }

  get(endpoint, options = {}) {
    return this.request(endpoint, { ...options, method: 'GET' });
  }

  post(endpoint, body, options = {}) {
    return this.request(endpoint, { ...options, method: 'POST', body });
  }

  postMultipart(endpoint, formData, options = {}) {
    return this.request(endpoint, { ...options, method: 'POST', body: formData, isMultipart: true, timeoutMs: 30000 });
  }

  put(endpoint, body, options = {}) {
    return this.request(endpoint, { ...options, method: 'PUT', body });
  }

  delete(endpoint, options = {}) {
    return this.request(endpoint, { ...options, method: 'DELETE' });
  }
}

export default new ApiService();
