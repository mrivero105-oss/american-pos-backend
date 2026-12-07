import { db as primaryDb } from '../services/db';
import localDb from '../db/localDb';
import {
  clearRuntimeCloudConfig,
  getRuntimeCloudConfig,
  getSupabaseUrl
} from '../config/supabaseConfig';
import { clearAllImageCaches } from '../services/imageCache';
import secureMobileStorage from './secureMobileStorage';

const CLOCK_DRIFT_KEY = 'isaac_pos_clock_drift';
const LEGACY_CLOCK_DRIFT_KEY = 'american_pos_clock_drift';
const PAIRED_FP_KEY = 'isaac_pos_paired_server_fingerprint';
const LAST_TENANT_KEY = 'isaac_pos_last_tenant_key';
const LAST_SERVER_SCOPE_KEY = 'isaac_pos_last_server_scope';
// Tope conservador de corrección de drift: 24 horas (evita saltos absurdos por valores corruptos)
const MAX_SAFE_CLOCK_DRIFT_MS = 24 * 60 * 60 * 1000;

/**
 * Lee el desfase de reloj calculado contra /time en milisegundos.
 */
export function getStoredClockDriftMs() {
  if (typeof localStorage === 'undefined') return 0;
  try {
    const raw = localStorage.getItem(CLOCK_DRIFT_KEY) ?? localStorage.getItem(LEGACY_CLOCK_DRIFT_KEY);
    if (raw === null || raw === undefined || raw === '') return 0;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return 0;
    if (Math.abs(parsed) > MAX_SAFE_CLOCK_DRIFT_MS) return 0;
    return Math.round(parsed);
  } catch {
    return 0;
  }
}

/**
 * Timestamp en milisegundos alineado al reloj oficial del servidor PC.
 */
export function getSynchronizedNowMs() {
  return Date.now() + getStoredClockDriftMs();
}

/**
 * ISO-8601 alineado al reloj oficial del servidor PC para ventas, turnos, gastos,
 * devoluciones y conteos offline (evita cuarentena por desfase de reloj del dispositivo).
 */
export function getSynchronizedIsoNow() {
  return new Date(getSynchronizedNowMs()).toISOString();
}

/**
 * Fingerprint del servidor PC actualmente emparejado (para etiquetar registros locales por comercio).
 */
export function getActiveServerFingerprint() {
  if (typeof localStorage === 'undefined') return '';
  try {
    return String(localStorage.getItem(PAIRED_FP_KEY) || '').trim();
  } catch {
    return '';
  }
}

/**
 * Cuenta operaciones locales pendientes de sincronización antes de cambiar o limpiar comercio.
 */
export async function countPendingLocalOperations() {
  let pendingSales = 0;
  let pendingQueue = 0;
  try {
    if (localDb?.sales) {
      pendingSales = await localDb.sales.where('status').equals('pending_sync').count();
    } else {
      const list = await primaryDb.getByIndex('sales', 'status', 'pending_sync').catch(() => []);
      pendingSales = Array.isArray(list) ? list.length : 0;
    }
  } catch {
    pendingSales = 0;
  }
  try {
    const q = await primaryDb.getAll('syncQueue').catch(() => []);
    pendingQueue = Array.isArray(q)
      ? q.filter((item) => item && !item.failedPermanent && item.status !== 'sync_error').length
      : 0;
  } catch {
    pendingQueue = 0;
  }
  return {
    pendingSales,
    pendingQueue,
    total: pendingSales + pendingQueue
  };
}

const TENANT_LOCALSTORAGE_KEYS = [
  'pos_categories',
  'pos_stock_intelligence',
  'pos_data_version',
  'isaac_pos_initial_sync_done',
  'initial_mobile_sync_completed',
  'initial_setup_completed',
  'last_sync_timestamp',
  'pos_held_sales',
  'pos_held_orders',
  'pos_business_settings',
  'pos_business_info',
  'pos_business_mode',
  'pos_country',
  'pos_cached_business_info',
  'pos_cached_exchange_rate',
  'pos_exchange_rate',
  'pos_euro_rate',
  'pos_binance_rate',
  'pos_rate_updated_at',
  'pos_tax_settings',
  'pos_payment_methods',
  'pos_mobile_current_shift',
  'pos_mobile_sync_alerts_v1',
  'pos_mobile_products_last_sync',
  'isaac_mobile_active_cart_v1',
  'isaac_pos_mobile_expenses',
  'isaac_pos_last_tenant_key',
  'isaac_pos_last_server_scope',
  'isaac_pos_cached_cashiers',
  'isaac_pos_offline_verifiers',
  'isaac_pos_offline_bio_hashes',
  'isaac_pos_offline_login_attempts',
  'isaac_pos_last_online_auth_at',
  'isaac_pos_session_revoked',
  'isaac_pos_explicit_logout',
  'isaac_pos_is_cloud_mode',
  'isaac_pos_is_offline_mode',
  'isaac_pos_products_last_sync',
  'isaac_pos_products_delta_since',
  'companyId'
];

const UNIFIED_DB_STORES_TO_CLEAR = [
  'products',
  'categories',
  'customers',
  'suppliers',
  'promotions',
  'variants',
  'expenses',
  'cashShifts',
  'metadata',
  'imageCache',
  'sales',
  'syncQueue'
];

/**
 * Limpieza integral del workspace local al desvincular o cambiar a otro comercio (serverFingerprint distinto).
 * - Si `force === false` y existen operaciones offline sin subir, aborta devolviendo `pendingCount`
 *   para evitar pérdida accidental de ventas.
 * - Purga todas las tablas de UnifiedDB/SQLite, verificadores offline PBKDF2, caché de cajeros,
 *   configuración Supabase del comercio anterior y llaves de sesión.
 */
export async function resetLocalTenantWorkspace({
  force = false,
  keepAuthToken = false,
  keepCloudConfig = false,
  keepCloudSession = false
} = {}) {
  const pending = await countPendingLocalOperations();
  if (!force && pending.total > 0) {
    return {
      cleared: false,
      reason: 'PENDING_OPERATIONS',
      pendingCount: pending.total,
      pendingSales: pending.pendingSales,
      pendingQueue: pending.pendingQueue
    };
  }

  try {
    await clearAllImageCaches();
  } catch {
    // Continuar con limpieza de stores locales
  }

  for (const storeName of UNIFIED_DB_STORES_TO_CLEAR) {
    try {
      await primaryDb.clear(storeName);
    } catch {
      // Continuar con el resto de stores
    }
  }

  // Limpiar tablas de Dexie/localDb si son independientes en modo navegador
  const localTables = ['products', 'customers', 'sales', 'expenses', 'suppliers', 'cashShifts', 'variants'];
  for (const tbl of localTables) {
    try {
      if (localDb && localDb[tbl] && typeof localDb[tbl].clear === 'function') {
        await localDb[tbl].clear();
      }
    } catch {
      // Continuar
    }
  }

  if (typeof localStorage !== 'undefined') {
    for (const key of TENANT_LOCALSTORAGE_KEYS) {
      try {
        localStorage.removeItem(key);
      } catch {
        // Storage restringido
      }
    }
    try {
      localStorage.setItem('pos_categories', '["Todas"]');
    } catch { /* noop */ }
  }

  if (!keepCloudSession) {
    try {
      secureMobileStorage.clearCloudSession();
    } catch { /* noop */ }
  }

  if (!keepAuthToken) {
    try {
      secureMobileStorage.removeToken();
      secureMobileStorage.setSessionActive(false);
      secureMobileStorage.removeUserProfile();
    } catch { /* noop */ }
  }

  if (!keepCloudConfig) {
    try {
      clearRuntimeCloudConfig();
    } catch { /* noop */ }
  }

  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent('isaac-tenant-workspace-reset'));
    } catch { /* noop */ }
  }

  return {
    cleared: true,
    pendingDiscarded: pending.total
  };
}

function normalizeTenantCompanyId(rawCompany) {
  const clean = String(rawCompany || '').trim();
  const lower = clean.toLowerCase();
  if (!clean || lower === 'default' || lower === 'admin' || lower === 'null' || lower === 'undefined') {
    return '2';
  }
  return clean;
}

export function resolveCurrentServerScope(explicitOrigin = '') {
  const pairedFp = getActiveServerFingerprint();
  if (pairedFp) return `fp:${pairedFp}`;
  const rtCfg = getRuntimeCloudConfig();
  const rtFp = String(rtCfg?.serverFingerprint || '').trim();
  if (rtFp) return `fp:${rtFp}`;
  const supaUrl = String(getSupabaseUrl() || '').trim().toLowerCase().replace(/\/+$/, '');
  if (supaUrl) return `cloud:${supaUrl}`;
  const cleanOrigin = String(explicitOrigin || (typeof localStorage !== 'undefined' ? localStorage.getItem('isaac_pos_server_ip') : '') || '')
    .trim()
    .toLowerCase()
    .replace(/\/+$/, '');
  if (cleanOrigin) return `origin:${cleanOrigin}`;
  return '';
}

export async function clearNonFinancialTenantCaches() {
  await clearAllImageCaches().catch(() => {});
  const cacheStores = ['products', 'categories', 'customers', 'suppliers', 'promotions', 'variants', 'imageCache'];
  for (const storeName of cacheStores) {
    if (primaryDb && typeof primaryDb.clear === 'function') {
      await primaryDb.clear(storeName).catch(() => {});
    }
  }
  const localCacheTables = ['products', 'customers', 'suppliers', 'variants'];
  for (const tbl of localCacheTables) {
    if (localDb && localDb[tbl] && typeof localDb[tbl].clear === 'function') {
      await localDb[tbl].clear().catch(() => {});
    }
  }
  if (typeof localStorage !== 'undefined') {
    const ephemeralKeys = [
      'isaac_mobile_active_cart_v1',
      'pos_mobile_current_shift',
      'pos_held_sales',
      'pos_held_orders',
      'pos_business_settings',
      'pos_business_info',
      'pos_business_mode',
      'pos_country',
      'pos_cached_business_info',
      'pos_tax_settings',
      'pos_exchange_rate',
      'pos_cached_exchange_rate',
      'pos_euro_rate',
      'pos_binance_rate',
      'pos_payment_methods',
      'pos_categories',
      'isaac_pos_products_last_sync',
      'isaac_pos_products_delta_since',
      'pos_mobile_products_last_sync',
      'isaac_pos_cached_cashiers',
      'isaac_pos_offline_verifiers'
    ];
    for (const key of ephemeralKeys) {
      try {
        localStorage.removeItem(key);
      } catch {
        // Storage restringido
      }
    }
  }
}

/**
 * Reconcilia el límite de aislamiento multi-comercio en cada login online/cloud/biométrico.
 * Detecta tanto cambios de `serverFingerprint` / servidor (dos PCs distintas que ambas usan
 * `companyId = '2'`) como cambios de `companyId` o `branchId`, purgando SQLite, CacheStorage
 * de imágenes, verificadores offline y caché de cajeros del comercio anterior sin perder
 * operaciones pendientes locales.
 */
export async function reconcileTenantBoundaryOnOnlineLogin(userData, { isCloudLogin = false, serverOrigin = '' } = {}) {
  if (!userData || typeof localStorage === 'undefined') {
    return { resetTriggered: false, serverChanged: false, companyChanged: false, tenantChanged: false };
  }
  const rawNextCompany = String(userData.companyId || '').trim();
  if (!rawNextCompany) {
    return { resetTriggered: false, serverChanged: false, companyChanged: false, tenantChanged: false };
  }
  const nextCompany = normalizeTenantCompanyId(rawNextCompany);
  const rawBranch = userData.activeBranchId || userData.branchId || 'global';
  const nextBranch = String(rawBranch).trim() || 'global';
  const nextTenantKey = `${nextCompany}:${nextBranch}`;

  const nextServerScope = resolveCurrentServerScope(serverOrigin);
  const prevServerScope = String(localStorage.getItem(LAST_SERVER_SCOPE_KEY) || '').trim();
  const serverChanged = Boolean(prevServerScope && nextServerScope && prevServerScope !== nextServerScope);

  const prevTenantKey = String(localStorage.getItem(LAST_TENANT_KEY) || '').trim();
  const rawPrevCompany = prevTenantKey
    ? prevTenantKey.split(':')[0]
    : String(localStorage.getItem('companyId') || '').trim();
  const prevCompany = rawPrevCompany ? normalizeTenantCompanyId(rawPrevCompany) : '';

  const companyChanged = Boolean(prevCompany && prevCompany !== nextCompany);
  const prevBranch = prevTenantKey ? (prevTenantKey.split(':')[1] || 'global') : '';
  const tenantChanged = Boolean(prevTenantKey && (companyChanged || (prevBranch && prevBranch !== nextBranch)));

  let resetTriggered = false;
  if (serverChanged || companyChanged || tenantChanged) {
    const pending = await countPendingLocalOperations().catch(() => ({ total: 0 }));
    if ((serverChanged || companyChanged) && pending.total === 0) {
      const res = await resetLocalTenantWorkspace({
        force: false,
        keepAuthToken: true,
        keepCloudConfig: true,
        keepCloudSession: Boolean(isCloudLogin)
      }).catch((err) => {
        console.warn('[TenantBoundary] Error reseteando workspace multi-tenant:', err?.message || err);
        return { cleared: false };
      });
      resetTriggered = Boolean(res?.cleared);
    } else {
      await clearNonFinancialTenantCaches();
      if (!isCloudLogin) {
        try { secureMobileStorage.clearCloudSession(); } catch { /* noop */ }
      }
      resetTriggered = true;
      if ((serverChanged || companyChanged) && pending.total > 0 && typeof window !== 'undefined') {
        console.warn(`[TenantBoundary] Cambio de comercio (${prevServerScope || prevCompany} -> ${nextServerScope || nextCompany}) con ${pending.total} operaciones pendientes aisladas.`);
        window.dispatchEvent(new CustomEvent('isaac-tenant-pending-ops', {
          detail: {
            previousServerScope: prevServerScope,
            nextServerScope,
            previousCompanyId: prevCompany,
            nextCompanyId: nextCompany,
            pendingCount: pending.total
          }
        }));
      }
    }
  }

  try {
    localStorage.setItem(LAST_TENANT_KEY, nextTenantKey);
    if (nextServerScope) {
      localStorage.setItem(LAST_SERVER_SCOPE_KEY, nextServerScope);
    }
  } catch (err) {
    console.warn('[TenantBoundary] Error guardando tenant key:', err?.message || err);
  }
  return { resetTriggered, serverChanged, companyChanged, tenantChanged };
}
