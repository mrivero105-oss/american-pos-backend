/**
 * cloudAuthAndDataService.js
 * Servicio de autonomía 24/7 contra el proyecto Supabase propio del comercio cuando la PC local
 * está apagada o sin luz:
 *  - Autenticación vía Edge Function `pos-cloud-auth` (bcrypt + JWT oficial Supabase Auth).
 *  - Renovación automática de token vía `/auth/v1/token?grant_type=refresh_token`.
 *  - Lectura autenticada (RLS `TO authenticated` + `app_metadata.pos_active`) de catálogo completo,
 *    clientes, ventas recientes, cierres Z y configuración/tasas.
 *  - Respaldo opcional best-effort de ventas creadas en ruta hacia `cloud_ventas_moviles`.
 */
import {
  getSupabaseUrl,
  getSupabaseAnonKey,
  hasSupabaseConfig,
  getSupabaseRestUrl,
  getSupabaseHeaders
} from '../config/supabaseConfig';
import secureMobileStorage from '../utils/secureMobileStorage';
import { getTerminalId } from '../utils/terminalIdentity';

const CLOUD_AUTH_TIMEOUT_MS = 8500;
const CLOUD_DATA_TIMEOUT_MS = 10000;
const PAGE_SIZE = 1000;
const MAX_CATALOG_PAGES = 15;

let refreshInFlight = null;

function buildTimeoutFetch(url, options = {}, timeoutMs = CLOUD_DATA_TIMEOUT_MS) {
  if (typeof fetch !== 'function') {
    return Promise.reject(new Error('fetch no disponible en este entorno'));
  }
  let controller = null;
  let timer = null;
  if (typeof AbortController !== 'undefined') {
    controller = new AbortController();
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }
  return fetch(url, {
    ...options,
    signal: controller ? controller.signal : options.signal
  }).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function getAuthHeaders(accessToken, extra = {}) {
  const anonKey = getSupabaseAnonKey();
  if (!anonKey || !accessToken) return { ...extra };
  return {
    apikey: anonKey,
    Authorization: `Bearer ${accessToken}`,
    ...extra
  };
}

export function hasActiveCloudSession() {
  if (!hasSupabaseConfig()) return false;
  return Boolean(secureMobileStorage.getCloudToken() || secureMobileStorage.getCloudRefreshToken());
}

/**
 * Indica si el dispositivo puede leer datos desde Supabase Cloud:
 * - Preferente (esquema v2 con RLS estricto): sesión JWT oficial de `pos-cloud-auth`.
 * - Transición compatible (esquema v1 mientras el comercio migra a `pos-cloud-auth`):
 *   requiere usuario autenticado localmente (huella hardware o verificador PBKDF2) + Supabase vinculado.
 *   En cuanto se aplica RLS v2 (`REVOKE` a `anon`), Postgres exige automáticamente el JWT de `pos-cloud-auth`.
 */
export function canReadFromSupabaseCloud() {
  if (!hasSupabaseConfig()) return false;
  if (hasActiveCloudSession()) return true;
  return Boolean(secureMobileStorage.isSessionActive());
}

/**
 * Indica que el terminal está operando exclusivamente contra Supabase Cloud (PC apagada / fuera del local)
 * para saltar timeouts muertos contra la IP LAN privada e ir en 0 ms directo a la nube.
 */
export function isCloudOnlyMode() {
  if (!canReadFromSupabaseCloud()) return false;
  try {
    if (typeof localStorage === 'undefined') return false;
    if (localStorage.getItem('isaac_pos_is_cloud_mode') === 'true') return true;
    return localStorage.getItem('isaac_pos_is_offline_mode') === 'true' && !secureMobileStorage.getToken();
  } catch {
    return false;
  }
}

/**
 * Autentica un usuario contra la Edge Function `pos-cloud-auth` de Supabase cuando la PC está apagada.
 * Soporta contraseña o supervisorPin exactamente igual que el backend local.
 */
export async function loginWithSupabaseCloud(username, password) {
  if (!hasSupabaseConfig()) {
    return {
      success: false,
      unavailable: true,
      message: 'Nube Supabase no configurada en este dispositivo.'
    };
  }
  const baseUrl = getSupabaseUrl();
  const anonKey = getSupabaseAnonKey();
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '');
  if (!cleanUser || !cleanPass) {
    return { success: false, status: 400, message: 'Introduce usuario y contraseña.' };
  }

  try {
    const res = await buildTimeoutFetch(
      `${baseUrl}/functions/v1/pos-cloud-auth`,
      {
        method: 'POST',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${anonKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ username: cleanUser, password: cleanPass })
      },
      CLOUD_AUTH_TIMEOUT_MS
    );

    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.success && data?.access_token && data?.user) {
      secureMobileStorage.setCloudSession({
        accessToken: data.access_token,
        refreshToken: data.refresh_token || null,
        expiresAt: data.expires_at || (Date.now() + 55 * 60 * 1000)
      });
      return {
        success: true,
        isCloudMode: true,
        accessToken: data.access_token,
        refreshToken: data.refresh_token || null,
        expiresAt: data.expires_at || null,
        user: { ...data.user, isCloudMode: true }
      };
    }

    // 404 / 502 / 503 indica Edge Function aún no desplegada o servicio nube no inicializado -> permitir fallback offline
    if (res.status === 404 || res.status === 502 || res.status === 503) {
      return {
        success: false,
        unavailable: true,
        status: res.status,
        message: data?.error || 'Servicio de autenticación nube no disponible.'
      };
    }

    return {
      success: false,
      unavailable: false,
      status: res.status,
      code: data?.code || null,
      locked: Boolean(data?.locked),
      message: data?.error || 'Credenciales inválidas en la nube.'
    };
  } catch (err) {
    return {
      success: false,
      unavailable: true,
      networkError: true,
      message: err?.name === 'AbortError'
        ? 'Tiempo de espera agotado conectando a la nube.'
        : (err?.message || 'Sin conexión a la nube.')
    };
  }
}

/**
 * Refresca el JWT de Supabase Auth usando el refresh_token almacenado de forma segura.
 */
export async function refreshSupabaseCloudToken() {
  if (refreshInFlight) return refreshInFlight;
  const refreshToken = secureMobileStorage.getCloudRefreshToken();
  if (!hasSupabaseConfig() || !refreshToken) return null;

  refreshInFlight = (async () => {
    try {
      const baseUrl = getSupabaseUrl();
      const anonKey = getSupabaseAnonKey();
      const res = await buildTimeoutFetch(
        `${baseUrl}/auth/v1/token?grant_type=refresh_token`,
        {
          method: 'POST',
          headers: {
            apikey: anonKey,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ refresh_token: refreshToken })
        },
        CLOUD_AUTH_TIMEOUT_MS
      );
      if (!res.ok) {
        if (res.status === 400 || res.status === 401) {
          secureMobileStorage.clearCloudSession();
        }
        return null;
      }
      const data = await res.json().catch(() => ({}));
      if (data?.access_token) {
        const nextExp = data.expires_at
          ? (Number(data.expires_at) < 1e12 ? Number(data.expires_at) * 1000 : Number(data.expires_at))
          : (Date.now() + Number(data.expires_in || 3300) * 1000);
        secureMobileStorage.setCloudSession({
          accessToken: data.access_token,
          refreshToken: data.refresh_token || refreshToken,
          expiresAt: nextExp
        });
        return data.access_token;
      }
      return null;
    } catch {
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}

/**
 * Devuelve un access_token vigente de Supabase Cloud (restaurando de Keystore o refrescando si venció).
 */
export async function ensureValidCloudAccessToken() {
  if (!hasSupabaseConfig()) return null;
  let token = secureMobileStorage.getCloudToken();
  let refresh = secureMobileStorage.getCloudRefreshToken();
  if (!token && !refresh) {
    const restored = await secureMobileStorage.restoreCloudSessionFromNative();
    token = restored?.accessToken || null;
    refresh = restored?.refreshToken || null;
  }
  const expiresAt = secureMobileStorage.getCloudExpiresAt();
  const isNearExpiry = Boolean(expiresAt > 0 && Date.now() >= (expiresAt - 60 * 1000));
  if (token && !isNearExpiry) {
    return token;
  }
  if (refresh) {
    const refreshed = await refreshSupabaseCloudToken();
    if (refreshed) return refreshed;
  }
  return token || null;
}

/**
 * Normaliza una fila de `cloud_productos` al formato del catálogo POS móvil.
 */
export function normalizeCloudProductRow(row) {
  const categoryVal = String(row?.categoria || 'General').trim() || 'General';
  const isServiceVal = Boolean(row?.es_servicio) || categoryVal.toLowerCase() === 'servicios';
  const stockVal = isServiceVal ? 0 : (Number(row?.stock_actual ?? 0) || 0);
  const priceVal = Number(row?.precio_venta ?? 0) || 0;
  const nameVal = String(row?.nombre || 'Producto').trim();
  const barcodeVal = String(row?.codigo_barra || '').trim();
  const imgVal = row?.imagen_url ? String(row.imagen_url).trim() : null;

  return {
    id: String(row.id),
    name: nameVal,
    nombre: nameVal,
    barcode: barcodeVal,
    codigo_barras: barcodeVal,
    sku: row?.sku ? String(row.sku).trim() : null,
    brand: row?.marca ? String(row.marca).trim() : null,
    location: row?.ubicacion ? String(row.ubicacion).trim() : null,
    specs: row?.especificaciones ? String(row.especificaciones).trim() : null,
    category: categoryVal,
    categoria: categoryVal,
    price: priceVal,
    precio: priceVal,
    priceBs: Number(row?.precio_bs ?? 0) || 0,
    stock: stockVal,
    stockQuantity: stockVal,
    minStock: Number(row?.stock_minimo ?? 0) || 0,
    unitsPerBulk: Number(row?.unidades_bulto ?? 1) || 1,
    bulkPrice: Number(row?.precio_bulto ?? 0) || 0,
    bulkPriceBs: Number(row?.precio_bulto_bs ?? 0) || 0,
    unitsPerMidBulk: Number(row?.unidades_empaque ?? 0) || 0,
    midBulkPrice: Number(row?.precio_empaque ?? 0) || 0,
    midBulkPriceBs: Number(row?.precio_empaque_bs ?? 0) || 0,
    taxStatus: String(row?.impuesto_tipo || 'gravable'),
    isService: isServiceVal,
    isSoldByWeight: isServiceVal ? false : Boolean(row?.venta_por_peso),
    isFractional: isServiceVal ? false : Boolean(row?.es_fraccionable),
    allowNegative: isServiceVal ? true : Boolean(row?.permite_negativo),
    stockUnit: isServiceVal ? 'un' : String(row?.unidad_stock || 'un'),
    imageUri: imgVal,
    imageUrl: imgVal,
    status: String(row?.estado || 'active'),
    Presentations: [],
    Variantes: [],
    updatedAt: row?.actualizado_el || null,
    fromSupabaseCloud: true
  };
}

/**
 * Resuelve encabezados de lectura para tablas cloud:
 * 1) JWT oficial Supabase Auth (`pos-cloud-auth`, requerido en RLS v2).
 * 2) Fallback de transición (`anonKey`) únicamente si existe sesión local autenticada (esquema v1).
 */
async function resolveCloudReadHeaders() {
  if (!hasSupabaseConfig()) return null;
  const token = await ensureValidCloudAccessToken();
  if (token) {
    return getAuthHeaders(token);
  }
  if (secureMobileStorage.isSessionActive()) {
    return getSupabaseHeaders();
  }
  return null;
}

/**
 * Descarga el catálogo completo desde `cloud_productos` paginado en bloques de 1000 filas.
 */
export async function fetchCloudCatalog() {
  const headers = await resolveCloudReadHeaders();
  if (!headers) return { ok: false, products: [] };

  const collected = [];
  for (let page = 0; page < MAX_CATALOG_PAGES; page++) {
    const offset = page * PAGE_SIZE;
    const url = getSupabaseRestUrl(`cloud_productos?select=*&order=nombre.asc&limit=${PAGE_SIZE}&offset=${offset}`);
    const res = await buildTimeoutFetch(
      url,
      {
        method: 'GET',
        headers
      },
      CLOUD_DATA_TIMEOUT_MS
    );

    if (res.status === 401 || res.status === 403) {
      return { ok: false, authError: true, products: [] };
    }
    if (!res.ok) {
      return { ok: false, status: res.status, products: [] };
    }

    const rows = await res.json().catch(() => []);
    if (!Array.isArray(rows) || rows.length === 0) break;

    for (const row of rows) {
      if (row && row.id != null) {
        const normalized = normalizeCloudProductRow(row);
        if (normalized.status !== 'deleted') {
          collected.push(normalized);
        }
      }
    }

    if (rows.length < PAGE_SIZE) break;
  }

  return { ok: true, products: collected };
}

/**
 * Descarga clientes desde `cloud_clientes` (autenticado con RLS v2 o transición v1 con sesión local).
 */
export async function fetchCloudCustomers(limit = 500) {
  const headers = await resolveCloudReadHeaders();
  if (!headers) return { ok: false, customers: [] };

  const url = getSupabaseRestUrl(`cloud_clientes?select=*&order=nombre.asc&limit=${Math.min(1000, Math.max(1, limit))}`);
  const res = await buildTimeoutFetch(
    url,
    { method: 'GET', headers },
    CLOUD_DATA_TIMEOUT_MS
  );
  if (!res.ok) return { ok: false, status: res.status, customers: [] };
  const rows = await res.json().catch(() => []);
  const customers = (Array.isArray(rows) ? rows : []).map((c) => ({
    id: String(c.id),
    name: String(c.nombre || ''),
    idDocument: String(c.identificacion || ''),
    phone: String(c.telefono || ''),
    address: String(c.direccion || ''),
    creditLimit: Number(c.limite_credito || 0),
    creditBalance: Number(c.saldo_pendiente || 0),
    isActive: true,
    updatedAt: c.actualizado_el || null
  }));
  return { ok: true, customers };
}

/**
 * Descarga ventas recientes desde `cloud_ventas` para historial móvil y Dashboard de Dueño 24/7.
 */
export async function fetchCloudSales(limit = 200) {
  const headers = await resolveCloudReadHeaders();
  if (!headers) return { ok: false, sales: [] };

  const url = getSupabaseRestUrl(`cloud_ventas?select=*&order=fecha_hora.desc&limit=${Math.min(300, Math.max(1, limit))}`);
  const res = await buildTimeoutFetch(
    url,
    { method: 'GET', headers },
    CLOUD_DATA_TIMEOUT_MS
  );
  if (!res.ok) return { ok: false, status: res.status, sales: [] };
  const rows = await res.json().catch(() => []);
  const sales = (Array.isArray(rows) ? rows : []).map((s) => {
    const totalUsd = Number(s.total || 0);
    const rate = Number(s.tasa_cambio || 0) || 1;
    const totalBs = Number(s.total_bs || 0) || (totalUsd * rate);
    const itemsRaw = Array.isArray(s.items_detalle) ? s.items_detalle : [];
    return {
      id: String(s.id),
      invoiceNumber: String(s.numero_factura || s.id),
      documentNumber: String(s.numero_factura || s.id),
      customerName: String(s.cliente_nombre || 'Consumidor Final'),
      cashierName: String(s.cajero_nombre || ''),
      subtotal: Number(s.subtotal || totalUsd),
      tax: Number(s.impuesto || 0),
      total: totalUsd,
      totalUSD: totalUsd,
      totalBS: totalBs,
      exchangeRate: rate,
      paymentMethod: String(s.metodo_pago || 'EFECTIVO'),
      items: itemsRaw.map((it) => ({
        id: it?.id || '',
        productId: it?.id || '',
        name: it?.nombre || it?.name || 'Producto',
        quantity: Number(it?.cantidad ?? it?.quantity ?? 1),
        price: Number(it?.precio ?? it?.price ?? 0),
        subtotal: Number(it?.total ?? it?.subtotal ?? 0)
      })),
      createdAt: s.fecha_hora || null,
      created_at: s.fecha_hora || null,
      date: s.fecha_hora || null,
      status: String(s.estado || 'synced'),
      isOffline: false,
      fromSupabaseCloud: true
    };
  });
  return { ok: true, sales };
}

/**
 * Descarga cierres Z recientes desde `cloud_cierres_caja`.
 */
export async function fetchCloudCashShifts(limit = 30) {
  const headers = await resolveCloudReadHeaders();
  if (!headers) return { ok: false, shifts: [] };

  const url = getSupabaseRestUrl(`cloud_cierres_caja?select=*&order=fecha_cierre.desc&limit=${Math.min(100, Math.max(1, limit))}`);
  const res = await buildTimeoutFetch(
    url,
    { method: 'GET', headers },
    CLOUD_DATA_TIMEOUT_MS
  );
  if (!res.ok) return { ok: false, status: res.status, shifts: [] };
  const rows = await res.json().catch(() => []);
  return { ok: true, shifts: Array.isArray(rows) ? rows : [] };
}

/**
 * Descarga tasa de cambio y datos de negocio desde `cloud_configuracion` (disponible 24/7).
 */
export async function fetchCloudBusinessConfig() {
  if (!hasSupabaseConfig()) return { ok: false, config: null };
  try {
    const url = getSupabaseRestUrl('cloud_configuracion?id=eq.general&select=*');
    const res = await buildTimeoutFetch(
      url,
      { method: 'GET', headers: getSupabaseHeaders() },
      6000
    );
    if (!res.ok) return { ok: false, config: null };
    const rows = await res.json().catch(() => []);
    const row = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    if (!row) return { ok: false, config: null };
    return {
      ok: true,
      config: {
        exchangeRate: Number(row.tasa_cambio || 0) || 1,
        euroRate: Number(row.tasa_euro || 0) || 0,
        binanceRate: Number(row.tasa_binance || 0) || 0,
        businessInfo: {
          name: String(row.nombre_negocio || '').trim() || undefined,
          rif: String(row.rif_cedula || '').trim(),
          address: String(row.direccion || '').trim(),
          ivaRate: Number(row.iva_porcentaje ?? 16),
          igtfRate: Number(row.igtf_porcentaje ?? 3),
          ...(Number(row.tasa_euro || 0) > 0 ? { euroRate: Number(row.tasa_euro) } : {}),
          ...(Number(row.tasa_binance || 0) > 0 ? { binanceRate: Number(row.tasa_binance) } : {})
        },
        currencyMode: row.modo_moneda || 'BOTH',
        updatedAt: row.actualizado_el || null
      }
    };
  } catch {
    return { ok: false, config: null };
  }
}

/**
 * Respalda en `cloud_ventas_moviles` una venta generada en modo autónomo fuera del local (best-effort).
 */
export async function pushMobileSaleToCloud(saleRecord, currentUser = null) {
  const token = await ensureValidCloudAccessToken();
  if (!token || !saleRecord?.id) return { ok: false, skipped: true };
  try {
    const url = getSupabaseRestUrl('cloud_ventas_moviles');
    const payload = {
      id: String(saleRecord.id),
      company_id: String(currentUser?.companyId || localStorage.getItem('companyId') || '2'),
      sucursal_id: String(currentUser?.activeBranchId || 'principal'),
      terminal_id: getTerminalId() || '',
      cashier_id: String(currentUser?.id || saleRecord.userId || ''),
      cashier_name: String(currentUser?.name || currentUser?.username || saleRecord.cashierName || ''),
      total_usd: Number(Number(saleRecord.totalUSD ?? saleRecord.total ?? 0).toFixed(2)),
      total_bs: Number(Number(saleRecord.totalBS ?? saleRecord.totalBs ?? 0).toFixed(2)),
      exchange_rate: Number(saleRecord.exchangeRate || 1) || 1,
      payload: saleRecord,
      sync_status: 'PENDING_PC',
      created_at: saleRecord.createdAt || saleRecord.created_at || new Date().toISOString()
    };
    const res = await buildTimeoutFetch(
      url,
      {
        method: 'POST',
        headers: getAuthHeaders(token, {
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates'
        }),
        body: JSON.stringify([payload])
      },
      7000
    );
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: err?.message || 'Error respaldando venta móvil en nube' };
  }
}

/**
 * Envía un lote sanitizado de eventos/crashes móviles a la tabla propia `cloud_telemetria_movil`
 * en Supabase cuando el terminal opera en 4G fuera del local (sin PC accesible, cero terceros).
 */
export async function pushMobileTelemetryToCloud(events = []) {
  if (!Array.isArray(events) || events.length === 0) return { ok: false, skipped: true };
  const token = await ensureValidCloudAccessToken();
  if (!token) return { ok: false, skipped: true };
  try {
    let companyId = '';
    let userId = '';
    try {
      const storedUser = JSON.parse(localStorage.getItem('user') || 'null');
      companyId = String(storedUser?.companyId || localStorage.getItem('companyId') || '').trim();
      userId = String(storedUser?.id || '').trim();
    } catch {
      companyId = String(localStorage.getItem('companyId') || '').trim();
    }
    if (!companyId) companyId = '2';

    const rows = events.slice(0, 30).map((evt, idx) => {
      const payload = evt?.payload && typeof evt.payload === 'object' ? evt.payload : {};
      const fallbackId = `${evt?.terminalId || getTerminalId() || 'term'}-${Date.now()}-${idx}`;
      const createdMs = Number(payload.timestamp || evt?.timestamp || 0);
      return {
        id: String(evt?.id || payload.nativeReportId || fallbackId).slice(0, 120),
        company_id: companyId,
        terminal_id: String(evt?.terminalId || getTerminalId() || '').slice(0, 120),
        user_id: userId.slice(0, 64),
        kind: String(evt?.eventType || 'js_error').slice(0, 48),
        severity: String(evt?.severity || 'error').slice(0, 24),
        app_version: String(evt?.otaVersion || '').slice(0, 64),
        apk_version_code: Number(evt?.apkVersionCode || 0) || 0,
        distribution: String(evt?.distribution || 'enterpriseDirect').slice(0, 32),
        device_model: String(payload.model || '').slice(0, 120),
        sdk_int: Number(payload.sdkInt || 0) || 0,
        message: String(payload.message || evt?.eventType || 'Mobile telemetry event').slice(0, 600),
        stack: String(payload.stack || payload.componentStack || '').slice(0, 3500),
        meta: payload,
        created_at: createdMs > 0 ? new Date(createdMs).toISOString() : new Date().toISOString()
      };
    });

    const url = getSupabaseRestUrl('cloud_telemetria_movil');
    const res = await buildTimeoutFetch(
      url,
      {
        method: 'POST',
        headers: getAuthHeaders(token, {
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates'
        }),
        body: JSON.stringify(rows)
      },
      7000
    );
    return { ok: res.ok, status: res.status };
  } catch (err) {
    return { ok: false, error: err?.message || 'Error enviando telemetría móvil a Supabase' };
  }
}

const cloudAuthAndDataService = {
  hasActiveCloudSession,
  canReadFromSupabaseCloud,
  isCloudOnlyMode,
  loginWithSupabaseCloud,
  refreshSupabaseCloudToken,
  ensureValidCloudAccessToken,
  normalizeCloudProductRow,
  fetchCloudCatalog,
  fetchCloudCustomers,
  fetchCloudSales,
  fetchCloudCashShifts,
  fetchCloudBusinessConfig,
  pushMobileSaleToCloud,
  pushMobileTelemetryToCloud
};

export default cloudAuthAndDataService;
