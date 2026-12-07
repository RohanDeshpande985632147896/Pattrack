const TOKEN_KEY = 'pattrack_rto_access_token';
const REFRESH_KEY = 'pattrack_rto_refresh_token';
const USER_KEY = 'pattrack_rto_user';

export function getApiBaseUrl() {
  const configured = import.meta.env.VITE_API_BASE_URL;
  if (configured && configured.trim()) {
    const trimmed = configured.trim().replace(/\/+$/, '');
    return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
  }
  if (import.meta.env.VITE_USE_SAME_ORIGIN === 'true' && typeof window !== 'undefined') {
    return `${window.location.origin}/api`;
  }
  const host = typeof window !== 'undefined' ? window.location.hostname : 'localhost';
  const proto = typeof window !== 'undefined' && window.location.protocol === 'https:' ? 'https:' : 'http:';
  return `${proto}//${host}:5000/api`;
}

export function isProductionConfigMissing() {
  return (
    import.meta.env.PROD &&
    !(import.meta.env.VITE_API_BASE_URL || '').trim() &&
    import.meta.env.VITE_USE_SAME_ORIGIN !== 'true'
  );
}

export function isNonHttpsInProduction() {
  return import.meta.env.PROD && getApiBaseUrl().startsWith('http://');
}

export function getSocketBaseUrl() {
  const configured = import.meta.env.VITE_SOCKET_BASE_URL;
  if (configured) return configured.replace(/\/+$/, '');
  return getApiBaseUrl().replace(/\/api$/, '');
}

let refreshPromise = null;

export function getStoredAuth() {
  try {
    const userRaw = localStorage.getItem(USER_KEY);
    return {
      accessToken: localStorage.getItem(TOKEN_KEY),
      refreshToken: localStorage.getItem(REFRESH_KEY),
      user: userRaw ? JSON.parse(userRaw) : null
    };
  } catch {
    return { accessToken: null, refreshToken: null, user: null };
  }
}

export function saveAuth({ accessToken, refreshToken, user }) {
  if (accessToken) localStorage.setItem(TOKEN_KEY, accessToken);
  if (refreshToken) localStorage.setItem(REFRESH_KEY, refreshToken);
  if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
}

export function clearAuth() {
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(REFRESH_KEY);
  localStorage.removeItem(USER_KEY);
}

export async function refreshAccessToken() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const { refreshToken } = getStoredAuth();
    if (!refreshToken) throw new Error('Session expired');

    const res = await fetch(`${getApiBaseUrl()}/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken })
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) {
      clearAuth();
      throw new Error(data.message || 'Refresh expired');
    }
    localStorage.setItem(TOKEN_KEY, data.accessToken || data.token);
    if (data.refreshToken) localStorage.setItem(REFRESH_KEY, data.refreshToken);
    return data.accessToken || data.token;
  })();
  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

export async function apiRequest(path, options = {}, isRetry = false) {
  const { accessToken } = getStoredAuth();
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  const headers = {
    Accept: 'application/json',
    ...(!isFormData && options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
    ...(options.headers || {})
  };

  const res = await fetch(`${getApiBaseUrl()}${path}`, {
    method: options.method || 'GET',
    headers,
    body: options.body ? (isFormData ? options.body : JSON.stringify(options.body)) : undefined
  });

  const data = await res.json().catch(() => ({}));

  if (
    res.status === 401 &&
    !isRetry &&
    !path.startsWith('/rto/auth/') &&
    !path.startsWith('/rto/applications/') &&
    !path.startsWith('/auth/refresh')
  ) {
    try {
      await refreshAccessToken();
      return apiRequest(path, options, true);
    } catch {
      clearAuth();
    }
  }

  if (!res.ok) {
    const err = new Error(data.message || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = data.code;
    err.data = data;
    throw err;
  }

  return data;
}

export async function fetchProtectedBlob(apiPath, fallbackMessage = 'Unable to load protected document') {
  const { accessToken } = getStoredAuth();
  const res = await fetch(`${getApiBaseUrl()}${apiPath}`, {
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : {}
  });
  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.message || fallbackMessage);
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  return { objectUrl, mimeType: blob.type || res.headers.get('Content-Type') || 'application/octet-stream' };
}

export async function openProtectedDocument(documentId) {
  const { objectUrl } = await fetchProtectedBlob(
    `/rto/documents/${documentId}/file`,
    'Unable to load protected driver document'
  );
  window.open(objectUrl, '_blank', 'noopener,noreferrer');
}

export async function openProtectedPlatformVerificationDocument(docId) {
  const { objectUrl } = await fetchProtectedBlob(
    `/rto/platform/documents/${docId}/file`,
    'Unable to load official verification document'
  );
  window.open(objectUrl, '_blank', 'noopener,noreferrer');
}
