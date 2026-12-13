/**
 * Utilidades canónicas de fechas, normalización y fusión de ventas offline/online.
 * Garantiza visibilidad inmediata en SQLite WAL/IndexedDB, orden cronológico estable
 * entre registros snake_case (móvil/cloud) y camelCase (PostgreSQL/Sequelize), y
 * protección total de ventas pendientes de sincronización.
 */

export function resolveSaleRawDate(sale) {
  if (!sale || typeof sale !== 'object') return null;
  return (
    sale.date ||
    sale.created_at ||
    sale.createdAt ||
    sale.fecha_hora ||
    sale.timestamp ||
    null
  );
}

export function getSaleTimestampMs(sale) {
  const raw = resolveSaleRawDate(sale);
  if (raw === null || raw === undefined || raw === '') return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

export function resolveSaleIsoDate(sale) {
  const ms = getSaleTimestampMs(sale);
  if (ms > 0) {
    return new Date(ms).toISOString();
  }
  return null;
}

export function isProtectedOfflineSale(sale) {
  if (!sale || typeof sale !== 'object' || !sale.id) return false;
  const st = String(sale.status || '').toLowerCase();
  if (st === 'pending_sync' || st === 'quarantined' || st === 'pending') return true;
  if (st !== 'synced' && st !== 'refunded' && st !== 'cancelled') {
    if (sale.isOffline === true || String(sale.id).startsWith('off_')) return true;
  }
  return false;
}

/**
 * Normaliza un registro de venta para persistencia en SQLite/IndexedDB y visualización UI.
 * Asegura `date`, `created_at` y `createdAt` coherentes para evitar errores en filtros y ordenamientos.
 */
export function normalizeSaleRecord(sale, { fallbackStatus = null } = {}) {
  if (!sale || typeof sale !== 'object') return null;
  const id = sale.id !== undefined && sale.id !== null ? String(sale.id) : '';
  if (!id) return null;

  const isoDate = resolveSaleIsoDate(sale);
  const rawStatus = sale.status || fallbackStatus || (sale.isOffline ? 'pending_sync' : 'synced');
  const isOffline = Boolean(
    sale.isOffline === true ||
    rawStatus === 'pending_sync' ||
    rawStatus === 'pending' ||
    rawStatus === 'quarantined'
  );

  const totalUsd = Number(sale.totalUSD ?? sale.total ?? 0);
  const rate = Number(sale.exchangeRate) > 0 ? Number(sale.exchangeRate) : 1;
  const totalBs = Number(sale.totalBS ?? (totalUsd * rate));

  return {
    ...sale,
    id,
    status: rawStatus,
    isOffline,
    total: Number.isFinite(totalUsd) ? totalUsd : 0,
    totalUSD: Number.isFinite(totalUsd) ? totalUsd : 0,
    totalBS: Number.isFinite(totalBs) ? totalBs : 0,
    ...(isoDate
      ? {
          date: sale.date || isoDate,
          created_at: sale.created_at || isoDate,
          createdAt: sale.createdAt || isoDate
        }
      : {})
  };
}

/**
 * Fusiona ventas locales protegidas, ventas en caché local y ventas remotas (PC o Nube),
 * devolviendo un listado sin duplicados ordenado de más reciente a más antigua.
 */
export function mergeAndSortSalesLists({
  protectedSales = [],
  localSales = [],
  remoteSales = [],
  remoteAuthoritative = false
} = {}) {
  const byId = new Map();

  // 1. Máxima prioridad: ventas offline pendientes / en cuarentena (jamás se pierden)
  for (const s of Array.isArray(protectedSales) ? protectedSales : []) {
    const norm = normalizeSaleRecord(s);
    if (norm) byId.set(norm.id, norm);
  }

  // 2. Si llegaron ventas remotas frescas, actualizar/insertar estado sincronizado
  for (const s of Array.isArray(remoteSales) ? remoteSales : []) {
    const norm = normalizeSaleRecord(s, { fallbackStatus: 'synced' });
    if (norm && !byId.has(norm.id)) {
      byId.set(norm.id, { ...norm, isOffline: false });
    }
  }

  // 3. Preservar ventas locales previas (incluyendo anulaciones locales o historial completo cuando estamos offline)
  for (const s of Array.isArray(localSales) ? localSales : []) {
    const norm = normalizeSaleRecord(s);
    if (!norm) continue;
    if (!byId.has(norm.id)) {
      // Si la PC respondió con una lista fresca y esta venta local era una vieja copia 'synced' que salió de la ventana,
      // igual conservarla en memoria si remoteAuthoritative es falso o si fue creada/anulada localmente.
      if (!remoteAuthoritative || norm.status === 'cancelled' || norm.isOffline) {
        byId.set(norm.id, norm);
      }
    }
  }

  return Array.from(byId.values()).sort((a, b) => getSaleTimestampMs(b) - getSaleTimestampMs(a));
}

/**
 * Detecta si el dispositivo opera en modo sin conexión real a la PC (sin internet o marcado offline explícito).
 */
export function isOfflineNoNetworkMode() {
  const navOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  const explicitOffline = typeof localStorage !== 'undefined' && localStorage.getItem('isaac_pos_is_offline_mode') === 'true';
  return navOffline || explicitOffline;
}
