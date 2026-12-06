/**
 * secureMobileStorage.js
 * Capa de almacenamiento seguro para Isaac POS (Desktop, Web y Android Capacitor).
 * - El JWT nunca se escribe en claro de forma persistente en localStorage:
 *   reside en memoria + sessionStorage (y limpia restos legados de localStorage).
 * - Los perfiles cacheados para operación offline se sanitizan antes de guardarse.
 */

const TOKEN_KEY = 'auth_token';
const SYNC_KEY_STORAGE = 'sync_secret_key';
const CLOUD_TOKEN_KEY = 'isaac_pos_cloud_access_token';
const CLOUD_REFRESH_KEY = 'isaac_pos_cloud_refresh_token';
const CLOUD_EXPIRES_KEY = 'isaac_pos_cloud_expires_at';
const USER_PROFILE_KEY = 'isaac_pos_saved_user_profile';
const SESSION_ACTIVE_KEY = 'isaac_pos_session_active';

let memoryToken = null;
let memorySyncKey = null;
let memoryCloudToken = null;
let memoryCloudRefreshToken = null;
let memoryCloudExpiresAt = 0;

function isNativeCapacitorRuntime() {
  return Boolean(typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.());
}

function sanitizeProfileForCache(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const {
    password: _p,
    supervisorPin: _sp,
    quickPin: _qp,
    biometricTokenHash: _bh,
    currentSessionId: _sid,
    token: _tok,
    ...safe
  } = profile;
  return safe;
}

export const secureMobileStorage = {
  getToken: () => {
    if (memoryToken) return memoryToken;
    try {
      const native = isNativeCapacitorRuntime();
      if (typeof sessionStorage !== 'undefined') {
        const sTok = sessionStorage.getItem(TOKEN_KEY);
        if (sTok) {
          memoryToken = sTok;
          if (native) {
            try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* noop */ }
          }
          return sTok;
        }
      }
      if (typeof localStorage !== 'undefined') {
        const legacyTok = localStorage.getItem(TOKEN_KEY);
        if (legacyTok) {
          memoryToken = legacyTok;
          try {
            if (!native && typeof sessionStorage !== 'undefined') {
              sessionStorage.setItem(TOKEN_KEY, legacyTok);
            } else if (native && window.Capacitor?.Plugins?.PosNativeHardware?.saveSecureSecret) {
              window.Capacitor.Plugins.PosNativeHardware.saveSecureSecret({ key: TOKEN_KEY, value: legacyTok }).catch(() => {});
            }
            localStorage.removeItem(TOKEN_KEY);
          } catch (err) {
            console.warn('[SecureStorage] Error migrando token:', err?.message);
          }
          return legacyTok;
        }
      }
      return null;
    } catch {
      return memoryToken;
    }
  },

  restoreTokenFromNative: async () => {
    if (memoryToken) return memoryToken;
    try {
      if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.PosNativeHardware?.getSecureSecret) {
        const res = await window.Capacitor.Plugins.PosNativeHardware.getSecureSecret({ key: TOKEN_KEY });
        if (res?.value) {
          memoryToken = String(res.value);
          // En Android nativo el JWT solo reside en RAM encapsulada + Keystore (nunca en sessionStorage en claro)
          if (typeof sessionStorage !== 'undefined') {
            try { sessionStorage.removeItem(TOKEN_KEY); } catch { /* noop */ }
          }
          return memoryToken;
        }
      }
    } catch (err) {
      console.warn('[SecureStorage] Error restaurando token desde Android Keystore:', err?.message);
    }
    return null;
  },

  setToken: (token) => {
    const normalized = token ? String(token) : null;
    memoryToken = normalized;
    const native = isNativeCapacitorRuntime();
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(TOKEN_KEY);
      }
      if (typeof sessionStorage !== 'undefined') {
        if (!normalized || native) {
          sessionStorage.removeItem(TOKEN_KEY);
        } else {
          sessionStorage.setItem(TOKEN_KEY, normalized);
        }
      }
      if (native && window.Capacitor?.Plugins?.PosNativeHardware) {
        const hw = window.Capacitor.Plugins.PosNativeHardware;
        if (normalized && hw.saveSecureSecret) {
          hw.saveSecureSecret({ key: TOKEN_KEY, value: normalized }).catch(() => {});
        } else if (!normalized && hw.removeSecureSecret) {
          hw.removeSecureSecret({ key: TOKEN_KEY }).catch(() => {});
        }
      }
    } catch (e) {
      console.warn('[SecureStorage] Error guardando token:', e);
    }
  },

  removeToken: () => {
    memoryToken = null;
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(TOKEN_KEY);
      }
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(TOKEN_KEY);
      }
      if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.PosNativeHardware?.removeSecureSecret) {
        window.Capacitor.Plugins.PosNativeHardware.removeSecureSecret({ key: TOKEN_KEY }).catch(() => {});
      }
    } catch (err) {
      console.warn('[SecureStorage] Error removiendo token:', err?.message);
    }
  },

  getSyncKey: () => {
    if (memorySyncKey) return memorySyncKey;
    try {
      const native = isNativeCapacitorRuntime();
      if (typeof sessionStorage !== 'undefined') {
        const sKey = sessionStorage.getItem(SYNC_KEY_STORAGE);
        if (sKey) {
          memorySyncKey = sKey;
          if (native) {
            try { sessionStorage.removeItem(SYNC_KEY_STORAGE); } catch { /* noop */ }
          }
          return sKey;
        }
      }
      if (typeof localStorage !== 'undefined') {
        const legacyKey = localStorage.getItem(SYNC_KEY_STORAGE);
        if (legacyKey) {
          memorySyncKey = legacyKey;
          try {
            if (!native && typeof sessionStorage !== 'undefined') {
              sessionStorage.setItem(SYNC_KEY_STORAGE, legacyKey);
            }
            if (native && window.Capacitor?.Plugins?.PosNativeHardware?.saveSecureSecret) {
              window.Capacitor.Plugins.PosNativeHardware.saveSecureSecret({ key: SYNC_KEY_STORAGE, value: legacyKey }).catch(() => {});
            }
            localStorage.removeItem(SYNC_KEY_STORAGE);
          } catch (err) {
            console.warn('[SecureStorage] Error migrando syncKey:', err?.message);
          }
          return legacyKey;
        }
      }
      return null;
    } catch {
      return memorySyncKey;
    }
  },

  restoreSyncKeyFromNative: async () => {
    if (memorySyncKey) return memorySyncKey;
    try {
      if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.PosNativeHardware?.getSecureSecret) {
        const res = await window.Capacitor.Plugins.PosNativeHardware.getSecureSecret({ key: SYNC_KEY_STORAGE });
        if (res?.value) {
          memorySyncKey = String(res.value);
          if (typeof sessionStorage !== 'undefined') {
            try { sessionStorage.removeItem(SYNC_KEY_STORAGE); } catch { /* noop */ }
          }
          return memorySyncKey;
        }
      }
    } catch (err) {
      console.warn('[SecureStorage] Error restaurando syncKey desde Android Keystore:', err?.message);
    }
    return null;
  },

  setSyncKey: (keyVal) => {
    const normalized = keyVal ? String(keyVal).trim() : null;
    memorySyncKey = normalized;
    const native = isNativeCapacitorRuntime();
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(SYNC_KEY_STORAGE);
      }
      if (typeof sessionStorage !== 'undefined') {
        if (!normalized || native) sessionStorage.removeItem(SYNC_KEY_STORAGE);
        else sessionStorage.setItem(SYNC_KEY_STORAGE, normalized);
      }
      if (native) {
        if (normalized && window.Capacitor?.Plugins?.PosNativeHardware?.saveSecureSecret) {
          window.Capacitor.Plugins.PosNativeHardware.saveSecureSecret({ key: SYNC_KEY_STORAGE, value: normalized }).catch(() => {});
        } else if (!normalized && window.Capacitor?.Plugins?.PosNativeHardware?.removeSecureSecret) {
          window.Capacitor.Plugins.PosNativeHardware.removeSecureSecret({ key: SYNC_KEY_STORAGE }).catch(() => {});
        }
      }
    } catch (err) {
      console.warn('[SecureStorage] Error guardando syncKey:', err?.message);
    }
  },

  removeSyncKey: () => {
    memorySyncKey = null;
    try {
      if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(SYNC_KEY_STORAGE);
      if (typeof localStorage !== 'undefined') localStorage.removeItem(SYNC_KEY_STORAGE);
      if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.PosNativeHardware?.removeSecureSecret) {
        window.Capacitor.Plugins.PosNativeHardware.removeSecureSecret({ key: SYNC_KEY_STORAGE }).catch(() => {});
      }
    } catch (err) {
      console.warn('[SecureStorage] Error removiendo syncKey:', err?.message);
    }
  },

  getUserProfile: () => {
    try {
      if (typeof localStorage === 'undefined') return null;
      const raw = localStorage.getItem(USER_PROFILE_KEY);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  },

  setUserProfile: (profile) => {
    try {
      if (typeof localStorage === 'undefined') return;
      const safe = sanitizeProfileForCache(profile);
      if (!safe) {
        localStorage.removeItem(USER_PROFILE_KEY);
      } else {
        localStorage.setItem(USER_PROFILE_KEY, JSON.stringify(safe));
      }
    } catch (e) {
      console.warn('[SecureStorage] Error guardando perfil:', e);
    }
  },

  removeUserProfile: () => {
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(USER_PROFILE_KEY);
      }
    } catch (err) {
      console.warn('[SecureStorage] Error removiendo perfil:', err?.message);
    }
  },

  isSessionActive: () => {
    try {
      if (typeof sessionStorage !== 'undefined') {
        return sessionStorage.getItem(SESSION_ACTIVE_KEY) === 'true';
      }
      return false;
    } catch {
      return false;
    }
  },

  setSessionActive: (active = true) => {
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.setItem(SESSION_ACTIVE_KEY, active ? 'true' : 'false');
      }
    } catch (err) {
      console.warn('[SecureStorage] Error marcando sesión activa:', err?.message);
    }
  },

  getCloudToken: () => {
    if (memoryCloudToken) return memoryCloudToken;
    try {
      if (typeof sessionStorage !== 'undefined') {
        const tok = sessionStorage.getItem(CLOUD_TOKEN_KEY);
        if (tok) {
          memoryCloudToken = tok;
          return tok;
        }
      }
    } catch { /* noop */ }
    return null;
  },

  getCloudRefreshToken: () => {
    if (memoryCloudRefreshToken) return memoryCloudRefreshToken;
    try {
      if (typeof sessionStorage !== 'undefined') {
        const tok = sessionStorage.getItem(CLOUD_REFRESH_KEY);
        if (tok) {
          memoryCloudRefreshToken = tok;
          return tok;
        }
      }
    } catch { /* noop */ }
    return null;
  },

  getCloudExpiresAt: () => {
    if (memoryCloudExpiresAt > 0) return memoryCloudExpiresAt;
    try {
      if (typeof sessionStorage !== 'undefined') {
        const raw = Number(sessionStorage.getItem(CLOUD_EXPIRES_KEY) || '0');
        if (Number.isFinite(raw) && raw > 0) {
          memoryCloudExpiresAt = raw;
          return raw;
        }
      }
    } catch { /* noop */ }
    return 0;
  },

  setCloudSession: ({ accessToken, refreshToken, expiresAt } = {}) => {
    const cleanAccess = accessToken ? String(accessToken).trim() : null;
    const cleanRefresh = refreshToken ? String(refreshToken).trim() : null;
    const parsedExp = Number(expiresAt || 0);
    const expMs = parsedExp > 0 && parsedExp < 1e12 ? parsedExp * 1000 : parsedExp;
    const native = isNativeCapacitorRuntime();
    memoryCloudToken = cleanAccess;
    memoryCloudRefreshToken = cleanRefresh;
    memoryCloudExpiresAt = Number.isFinite(expMs) ? expMs : 0;
    try {
      if (typeof sessionStorage !== 'undefined') {
        if (cleanAccess && !native) sessionStorage.setItem(CLOUD_TOKEN_KEY, cleanAccess);
        else sessionStorage.removeItem(CLOUD_TOKEN_KEY);
        if (cleanRefresh && !native) sessionStorage.setItem(CLOUD_REFRESH_KEY, cleanRefresh);
        else sessionStorage.removeItem(CLOUD_REFRESH_KEY);
        if (memoryCloudExpiresAt > 0) sessionStorage.setItem(CLOUD_EXPIRES_KEY, String(memoryCloudExpiresAt));
        else sessionStorage.removeItem(CLOUD_EXPIRES_KEY);
      }
      if (native && window.Capacitor?.Plugins?.PosNativeHardware) {
        const hw = window.Capacitor.Plugins.PosNativeHardware;
        if (cleanAccess && hw.saveSecureSecret) {
          hw.saveSecureSecret({ key: CLOUD_TOKEN_KEY, value: cleanAccess }).catch(() => {});
        } else if (!cleanAccess && hw.removeSecureSecret) {
          hw.removeSecureSecret({ key: CLOUD_TOKEN_KEY }).catch(() => {});
        }
        if (cleanRefresh && hw.saveSecureSecret) {
          hw.saveSecureSecret({ key: CLOUD_REFRESH_KEY, value: cleanRefresh }).catch(() => {});
        } else if (!cleanRefresh && hw.removeSecureSecret) {
          hw.removeSecureSecret({ key: CLOUD_REFRESH_KEY }).catch(() => {});
        }
      }
    } catch (err) {
      console.warn('[SecureStorage] Error guardando sesión cloud:', err?.message);
    }
  },

  restoreCloudSessionFromNative: async () => {
    if (memoryCloudToken || memoryCloudRefreshToken) {
      return { accessToken: memoryCloudToken, refreshToken: memoryCloudRefreshToken };
    }
    try {
      if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.PosNativeHardware?.getSecureSecret) {
        const hw = window.Capacitor.Plugins.PosNativeHardware;
        const [accRes, refRes] = await Promise.all([
          hw.getSecureSecret({ key: CLOUD_TOKEN_KEY }).catch(() => null),
          hw.getSecureSecret({ key: CLOUD_REFRESH_KEY }).catch(() => null)
        ]);
        if (accRes?.value) {
          memoryCloudToken = String(accRes.value);
          if (typeof sessionStorage !== 'undefined') {
            try { sessionStorage.removeItem(CLOUD_TOKEN_KEY); } catch { /* noop */ }
          }
        }
        if (refRes?.value) {
          memoryCloudRefreshToken = String(refRes.value);
          if (typeof sessionStorage !== 'undefined') {
            try { sessionStorage.removeItem(CLOUD_REFRESH_KEY); } catch { /* noop */ }
          }
        }
        return { accessToken: memoryCloudToken, refreshToken: memoryCloudRefreshToken };
      }
    } catch (err) {
      console.warn('[SecureStorage] Error restaurando sesión cloud desde Android Keystore:', err?.message);
    }
    return { accessToken: null, refreshToken: null };
  },

  clearCloudSession: () => {
    memoryCloudToken = null;
    memoryCloudRefreshToken = null;
    memoryCloudExpiresAt = 0;
    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(CLOUD_TOKEN_KEY);
        sessionStorage.removeItem(CLOUD_REFRESH_KEY);
        sessionStorage.removeItem(CLOUD_EXPIRES_KEY);
      }
      if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.PosNativeHardware?.removeSecureSecret) {
        const hw = window.Capacitor.Plugins.PosNativeHardware;
        hw.removeSecureSecret({ key: CLOUD_TOKEN_KEY }).catch(() => {});
        hw.removeSecureSecret({ key: CLOUD_REFRESH_KEY }).catch(() => {});
      }
    } catch (err) {
      console.warn('[SecureStorage] Error limpiando sesión cloud:', err?.message);
    }
  },

  clearSession: () => {
    memoryToken = null;
    memoryCloudToken = null;
    memoryCloudRefreshToken = null;
    memoryCloudExpiresAt = 0;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(TOKEN_KEY);
        localStorage.removeItem(USER_PROFILE_KEY);
      }
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem(TOKEN_KEY);
        sessionStorage.removeItem(SESSION_ACTIVE_KEY);
        sessionStorage.removeItem(CLOUD_TOKEN_KEY);
        sessionStorage.removeItem(CLOUD_REFRESH_KEY);
        sessionStorage.removeItem(CLOUD_EXPIRES_KEY);
      }
      if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.PosNativeHardware?.removeSecureSecret) {
        const hw = window.Capacitor.Plugins.PosNativeHardware;
        hw.removeSecureSecret({ key: TOKEN_KEY }).catch(() => {});
        hw.removeSecureSecret({ key: CLOUD_TOKEN_KEY }).catch(() => {});
        hw.removeSecureSecret({ key: CLOUD_REFRESH_KEY }).catch(() => {});
      }
    } catch (err) {
      console.warn('[SecureStorage] Error limpiando sesión:', err?.message);
    }
  }
};

export default secureMobileStorage;
