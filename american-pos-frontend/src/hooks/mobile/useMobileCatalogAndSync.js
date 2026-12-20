import { useState, useEffect, useRef, useCallback } from 'react';
import api, {
  updateApiBaseUrl,
  checkServerHealth,
  formatServerUrl,
  autoDiscoverServer,
  getRemoteServerUrl,
  setRemoteServerUrl,
  getSavedLanServerIp,
  getPairedServerFingerprint,
  isRemotePublicUrl
} from '../../services/api';
import { markLanImagesUnreachable, isLanImagesUnreachable } from '../../utils/imageUtils';
import { parseMobilePairingPayload, scanPairingQrNative } from '../../utils/mobilePairingQr';
import { resetLocalTenantWorkspace } from '../../utils/mobileResilience';
import secureMobileStorage from '../../utils/secureMobileStorage';
import localDb from '../../db/localDb';
import { db as primaryDb } from '../../services/db';
import lanSyncService from '../../services/lanSyncService';
import syncManager from '../../services/syncManager';
import syncService, { getPendingQueuedEntityIds } from '../../services/syncService';
import cloudAuthAndDataService from '../../services/cloudAuthAndDataService';
import cloudRateSyncService from '../../services/cloudRateSyncService';
import mobilePrinterService from '../../services/mobilePrinterService';
import { cacheAllProductImages } from '../../services/imageCache';
import { getSupabaseHeaders, getSupabaseRestUrl, hasSupabaseConfig } from '../../config/supabaseConfig';
import { isSoundMuted } from '../../utils/sounds';
import {
  normalizeSaleRecord,
  isProtectedOfflineSale,
  mergeAndSortSalesLists,
  isOfflineNoNetworkMode
} from '../../domain/salesOffline';

export const getCleanProductId = (rawId) =>
  String(rawId || '').replace(/__bulk$|__mid$|__pres_.*$|__wpres_.*$|__srv_.*$/, '');

export const getProductUnitsMultiplier = (prod) => {
  if (!prod) return 1;
  const explicitFactor = Number(prod.factorConversion || prod.unitsMultiplier || 0);
  if (explicitFactor > 0 && explicitFactor !== 1) return explicitFactor;
  if (prod.isBulk) return Math.max(0.001, Number(prod.unitsPerBulk || prod.unidadesPorBulto) || 1);
  if (prod.isMidBulk) return Math.max(0.001, Number(prod.unitsPerMidBulk || prod.unidadesPorEmpaque) || 1);
  return 1;
};

const computeCatalogSignature = (list) => {
  if (!Array.isArray(list) || list.length === 0) return '0';
  let sum = 0;
  const len = list.length;
  for (let i = 0; i < len; i++) {
    const p = list[i];
    sum += (Number(p.price || p.precio || 0) * 100) + Number(p.stockQuantity ?? p.stock ?? 0);
  }
  const first = list[0];
  const last = list[len - 1];
  return `${len}:${Math.round(sum)}:${first?.id || ''}:${last?.id || ''}:${last?.updatedAt || ''}`;
};

/**
 * Lee un store local con presupuesto blando (por defecto 350ms) para que la red (PC LAN o Supabase Cloud)
 * JAMÁS quede bloqueada detrás de una lectura lenta de filas legadas en SQLite.
 * Si la lectura termina tarde (ej. dispositivo sin red), invoca onLateData para hidratar igualmente la UI.
 */
const readLocalWithSoftBudget = async (readPromise, budgetMs = 350, onLateData = null) => {
  let settled = false;
  let timer = null;
  const safeRead = Promise.resolve(readPromise)
    .then((items) => {
      const list = Array.isArray(items) ? items : [];
      if (settled && list.length > 0 && typeof onLateData === 'function') {
        try { onLateData(list); } catch { /* noop */ }
      }
      return { timedOut: false, items: list };
    })
    .catch(() => ({ timedOut: false, items: [] }));

  const timeoutRace = new Promise((resolve) => {
    timer = setTimeout(() => {
      settled = true;
      resolve({ timedOut: true, items: [] });
    }, budgetMs);
  });

  const winner = await Promise.race([safeRead, timeoutRace]);
  settled = true;
  if (timer) clearTimeout(timer);
  return winner;
};

/**
 * Hook de dominio para catálogo, tasas, clientes, historial de ventas, salud de servidor PC,
 * sincronización offline/Delta Sync y suscripciones en tiempo real (Socket.IO / LAN P2P / Cloud Rate).
 */
export function useMobileCatalogAndSync({
  user,
  socketContext,
  activeModule,
  setHeldSales,
  setShowServerModal,
  showToast
}) {
  const socket = socketContext?.socket;
  const isRealtimeConnected = Boolean(socketContext?.isConnected || socket?.connected);

  // Red, Socket Espejo y Cola Offline
  const [isOnline, setIsOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const [lanSocketConnected, setLanSocketConnected] = useState(() => Boolean(
    lanSyncService?.socket?.connected
  ));
  const socketConnected = Boolean(
    isRealtimeConnected ||
    lanSocketConnected ||
    lanSyncService?.socket?.connected
  );

  const [pendingSalesCount, setPendingSalesCount] = useState(0);
  const [isSyncingSales, setIsSyncingSales] = useState(false);
  const [salesHistory, setSalesHistory] = useState([]);

  // Configuración de servidor PC (LAN + acceso remoto Tailscale Funnel HTTPS)
  const [mobileServerIp, setMobileServerIp] = useState(() =>
    getSavedLanServerIp() ||
    localStorage.getItem('isaac_pos_server_ip') ||
    localStorage.getItem('american_pos_server_ip') ||
    ''
  );
  const [mobileRemoteServerUrl, setMobileRemoteServerUrl] = useState(() => getRemoteServerUrl());
  const [serverHealth, setServerHealth] = useState(null);
  const [isTestingServer, setIsTestingServer] = useState(false);
  const [serverFeedback, setServerFeedback] = useState(null);

  // Negocio, tasa y modo
  const [businessInfo, setBusinessInfo] = useState(() => {
    try {
      const cached = localStorage.getItem('pos_cached_business_info');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch (caughtErr) {
      console.warn('[MobileCatalogSync] Error parseando JSON local:', caughtErr?.message || caughtErr);
    }
    return {
      name: 'Mi Negocio POS',
      rif: '',
      phone: '',
      address: '',
      pagoMovilBank: '',
      pagoMovilPhone: '',
      pagoMovilId: ''
    };
  });

  const [exchangeRate, setExchangeRate] = useState(() => {
    try {
      const cached = localStorage.getItem('pos_cached_exchange_rate') || localStorage.getItem('pos_exchange_rate');
      const parsed = parseFloat(cached);
      if (parsed && !isNaN(parsed) && parsed > 0) return parsed;
    } catch (caughtErr) {
      console.warn('[MobileCatalogSync] Error leyendo tasa local:', caughtErr?.message || caughtErr);
    }
    return 1;
  });

  const [businessMode, setBusinessMode] = useState(() =>
    (localStorage.getItem('pos_business_mode') || 'STANDARD').toUpperCase()
  );

  // Datos principales
  const [products, setProducts] = useState([]);
  const [promotions, setPromotions] = useState([]);
  const [customers, setCustomers] = useState([]);
  const [priceLists, setPriceLists] = useState(() => {
    try {
      const cached = localStorage.getItem('pos_cached_price_lists');
      const parsed = cached ? JSON.parse(cached) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  });
  const [isAudioMuted, setIsAudioMuted] = useState(() => isSoundMuted());
  const [printerSpoolerStatus, setPrinterSpoolerStatus] = useState(() => mobilePrinterService.getQueueStatus());

  // Health check inicial
  useEffect(() => {
    let isMounted = true;
    checkServerHealth().then((ok) => {
      if (isMounted) setServerHealth(ok);
    });
    return () => { isMounted = false; };
  }, []);

  const handleTestAndSaveServer = useCallback(async (ipToTest, remoteUrlToSave = undefined, extraOptions = {}) => {
    const targetLan = String(ipToTest !== undefined ? ipToTest : mobileServerIp || '').trim();
    const rawRemote = remoteUrlToSave !== undefined ? remoteUrlToSave : mobileRemoteServerUrl;
    const targetRemote = String(rawRemote || '').trim();
    const targetFingerprint = String(extraOptions?.serverFingerprint || '').trim();
    setIsTestingServer(true);
    setServerFeedback(null);
    try {
      const previousFp = getPairedServerFingerprint();
      if (previousFp && targetFingerprint && previousFp !== targetFingerprint) {
        const resetRes = await resetLocalTenantWorkspace({ force: false });
        if (!resetRes.cleared && resetRes.reason === 'PENDING_OPERATIONS') {
          setServerFeedback({
            ok: false,
            msg: `Hay ${resetRes.pendingCount} operación(es) sin sincronizar del comercio anterior. Sincronízalas antes de cambiar de tienda.`
          });
          return false;
        }
      }

      let savedRemoteUrl = '';
      if (targetRemote) {
        savedRemoteUrl = setRemoteServerUrl(targetRemote);
        setMobileRemoteServerUrl(savedRemoteUrl);
      } else {
        setRemoteServerUrl('');
        setMobileRemoteServerUrl('');
      }

      if (targetLan) {
        const formattedLan = formatServerUrl(targetLan);
        const lanOk = await checkServerHealth(formattedLan);
        if (lanOk) {
          updateApiBaseUrl(targetLan, targetFingerprint ? { serverFingerprint: targetFingerprint } : {});
          setMobileServerIp(targetLan);
          setServerHealth(true);
          setServerFeedback({
            ok: true,
            msg: savedRemoteUrl
              ? '¡Vinculado por LAN + Tailscale Funnel 4G!'
              : '¡Conectado exitosamente al servidor PC!'
          });
          setTimeout(() => setShowServerModal(false), 1100);
          return true;
        }
      }

      if (savedRemoteUrl) {
        const remoteOk = await checkServerHealth(savedRemoteUrl, { timeoutMs: 6000 });
        if (remoteOk) {
          if (targetLan) {
            try { localStorage.setItem('isaac_pos_lan_server_ip', targetLan); } catch { /* noop */ }
            setMobileServerIp(targetLan);
          }
          updateApiBaseUrl(savedRemoteUrl, {
            preserveLanIp: Boolean(targetLan),
            ...(targetFingerprint ? { serverFingerprint: targetFingerprint } : {})
          });
          setServerHealth(true);
          setServerFeedback({ ok: true, msg: '¡Conectado vía Tailscale Funnel (HTTPS remoto)!' });
          setTimeout(() => setShowServerModal(false), 1100);
          return true;
        }
      }

      setServerHealth(false);
      setServerFeedback({
        ok: false,
        msg: savedRemoteUrl
          ? 'No se pudo conectar ni por Wi-Fi LAN ni por Tailscale Funnel. Verifica que la PC esté encendida.'
          : 'No se pudo conectar. Verifica que la PC esté en la misma red Wi-Fi.'
      });
      return false;
    } catch (err) {
      setServerHealth(false);
      setServerFeedback({ ok: false, msg: err?.message || 'Error de red al conectar.' });
      return false;
    } finally {
      setIsTestingServer(false);
    }
  }, [mobileServerIp, mobileRemoteServerUrl, setShowServerModal]);

  const handlePairFromQrText = useCallback(async (rawQrText) => {
    const parsed = parseMobilePairingPayload(rawQrText);
    if (!parsed.ok) {
      setServerFeedback({ ok: false, msg: parsed.error || 'Código QR inválido.' });
      showToast?.(`⚠️ ${parsed.error || 'Código QR inválido'}`);
      return false;
    }
    if (parsed.lanHostPort) setMobileServerIp(parsed.lanHostPort);
    if (parsed.funnelUrl) setMobileRemoteServerUrl(parsed.funnelUrl);
    showToast?.(`🔗 Vinculando con ${parsed.businessName || parsed.lanHostPort || 'servidor PC'}...`);
    return await handleTestAndSaveServer(
      parsed.lanHostPort || '',
      parsed.funnelUrl || '',
      { serverFingerprint: parsed.serverFingerprint || '' }
    );
  }, [handleTestAndSaveServer, showToast]);

  const handleScanServerQr = useCallback(async () => {
    try {
      const scanRes = await scanPairingQrNative();
      if (scanRes.cancelled) return { ok: false, cancelled: true };
      if (scanRes.ok && scanRes.rawText) {
        const paired = await handlePairFromQrText(scanRes.rawText);
        return { ok: paired, cancelled: false };
      }
      return { ok: false, needsManualOrWeb: Boolean(scanRes.needsWebFallback) };
    } catch (err) {
      const msg = err?.message || 'No se pudo abrir la cámara para escanear el QR.';
      setServerFeedback({ ok: false, msg });
      showToast?.(`⚠️ ${msg}`);
      return { ok: false, error: msg };
    }
  }, [handlePairFromQrText, showToast]);

  const handleAutoDiscoverServer = useCallback(async () => {
    setIsTestingServer(true);
    setServerFeedback({ ok: true, msg: 'Buscando servidor en la red Wi-Fi...' });
    showToast?.('🔍 Buscando servidor PC en la red...');
    try {
      const found = await autoDiscoverServer();
      if (found) {
        setMobileServerIp(found);
        setServerHealth(true);
        setServerFeedback({ ok: true, msg: `¡Servidor detectado en ${found}!` });
        showToast?.(`✅ Servidor PC conectado en ${found}`);
        setTimeout(() => setShowServerModal(false), 1200);
      } else {
        setServerFeedback({ ok: false, msg: 'No se encontró el servidor automáticamente. Escribe la IP manualmente.' });
        showToast?.('⚠️ No se encontró la PC en la red. Toca "IP" para escribirla.');
      }
    } catch {
      setServerFeedback({ ok: false, msg: 'Error buscando servidor.' });
      showToast?.('❌ Error buscando servidor PC en red');
    } finally {
      setIsTestingServer(false);
    }
  }, [setShowServerModal, showToast]);

  // WakeLock + Auto-Healing IP DHCP
  useEffect(() => {
    let wakeLockSentinel = null;
    const requestWakeLock = async () => {
      if (typeof navigator !== 'undefined' && 'wakeLock' in navigator && document.visibilityState === 'visible') {
        try {
          wakeLockSentinel = await navigator.wakeLock.request('screen');
        } catch { /* Screen Wake Lock opcional */ }
      }
    };
    requestWakeLock();

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') requestWakeLock();
    };
    const handleServerDiscovered = (e) => {
      const discoveredUrl = e?.detail?.url;
      if (discoveredUrl) {
        setMobileServerIp(discoveredUrl.replace(/^https?:\/\//, ''));
        setServerHealth(true);
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('server-discovered', handleServerDiscovered);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('server-discovered', handleServerDiscovered);
      if (wakeLockSentinel) wakeLockSentinel.release().catch(() => {});
    };
  }, []);

  const activeModuleRef = useRef(activeModule);
  useEffect(() => { activeModuleRef.current = activeModule; }, [activeModule]);

  const serverHealthRef = useRef(serverHealth);
  useEffect(() => { serverHealthRef.current = serverHealth; }, [serverHealth]);

  const socketConnectedRef = useRef(socketConnected);
  useEffect(() => { socketConnectedRef.current = socketConnected; }, [socketConnected]);

  const catalogSignatureRef = useRef('');
  const inFlightLoadProductsRef = useRef(null);
  const lastProductsSyncAtRef = useRef(0);
  const loadProductsRetryTimerRef = useRef(null);
  const loadProductsRef = useRef(null);
  const loadSettingsRef = useRef(null);
  const loadCustomersRef = useRef(null);
  const loadPromotionsRef = useRef(null);
  const loadPriceListsRef = useRef(null);
  const loadSalesHistoryRef = useRef(null);
  const syncOfflineSalesQueueRef = useRef(null);

  const countPendingOfflineSales = useCallback(async () => {
    try {
      const counts = await syncManager.getPendingCount();
      setPendingSalesCount(counts.total);
    } catch (caughtErr) {
      console.warn('[MobileCatalogSync] Error consultando cola offline:', caughtErr?.message || caughtErr);
    }
  }, []);

  const loadSalesHistory = useCallback(async (options = {}) => {
    const forceRemote = Boolean(options?.forceRemote);
    // 1. Lectura local íntegra y pintado INMEDIATO (<30ms) ANTES de cualquier consulta de red.
    //    Evita pantalla vacía durante 8-18s en modo offline y elimina fallos de orderBy('created_at') sobre camelCase.
    let localItems = [];
    let initialProtectedSales = [];
    try {
      const [allLocalRes, protectedRes] = await Promise.all([
        (primaryDb && typeof primaryDb.getAll === 'function'
          ? primaryDb.getAll('sales')
          : (localDb?.sales ? localDb.sales.toArray() : Promise.resolve([]))
        ).catch(() => []),
        (primaryDb && typeof primaryDb.getOfflineProtectedSales === 'function'
          ? primaryDb.getOfflineProtectedSales()
          : Promise.resolve([])
        ).catch(() => [])
      ]);

      localItems = Array.isArray(allLocalRes) ? allLocalRes : [];
      initialProtectedSales = Array.isArray(protectedRes) && protectedRes.length > 0
        ? protectedRes
        : localItems.filter(isProtectedOfflineSale);

      const immediateLocalMerged = mergeAndSortSalesLists({
        protectedSales: initialProtectedSales,
        localSales: localItems,
        remoteSales: [],
        remoteAuthoritative: false
      });

      // Pintar de inmediato lo disponible en SQLite/IndexedDB (sin esperar timeouts TCP/HTTP)
      if (immediateLocalMerged.length > 0) {
        setSalesHistory((prev) => {
          const prevProtected = (Array.isArray(prev) ? prev : []).filter(isProtectedOfflineSale);
          return mergeAndSortSalesLists({
            protectedSales: [...initialProtectedSales, ...prevProtected],
            localSales: immediateLocalMerged,
            remoteSales: [],
            remoteAuthoritative: false
          });
        });
      }
    } catch (fallbackErr) {
      console.warn('[MobilePOS] Error leyendo ventas locales:', fallbackErr?.message || fallbackErr);
    }

    await countPendingOfflineSales();

    // 2. Fast-Path Offline: si no hay red o la PC está confirmada offline y no hay Cloud disponible, terminar al instante.
    const isOfflineMode = isOfflineNoNetworkMode();
    const canReadCloud = cloudAuthAndDataService.canReadFromSupabaseCloud();
    const isCloudOnly = cloudAuthAndDataService.isCloudOnlyMode();
    const isPcKnownDown = serverHealthRef.current === false && !lanSyncService?.socket?.connected && !socketConnectedRef.current;

    if (isOfflineMode && !canReadCloud && !forceRemote) {
      return;
    }
    if (isPcKnownDown && !canReadCloud && !isCloudOnly && !forceRemote) {
      return;
    }

    let remoteItems = [];
    let fetchedFromPc = false;
    if (isCloudOnly || (isPcKnownDown && canReadCloud && !forceRemote)) {
      const cloudRes = await cloudAuthAndDataService.fetchCloudSales(150).catch(() => null);
      if (cloudRes?.ok && Array.isArray(cloudRes.sales)) {
        remoteItems = cloudRes.sales;
      }
    } else if (!isOfflineMode || forceRemote) {
      try {
        const activeBase = String(api?.defaults?.baseURL || '');
        const salesTimeoutMs = (activeBase && isRemotePublicUrl(activeBase)) ? 5000 : 3500;
        const res = await api.get('/sales?limit=100', { timeout: salesTimeoutMs });
        const rawList = Array.isArray(res.data)
          ? res.data
          : (res.data?.data || res.data?.sales || res.data?.rows || []);
        remoteItems = Array.isArray(rawList) ? rawList : [];
        fetchedFromPc = true;
      } catch (_e) {
        console.warn('[MobilePOS] Error al cargar ventas del servidor:', _e);
        if (canReadCloud) {
          const cloudRes = await cloudAuthAndDataService.fetchCloudSales(150).catch(() => null);
          if (cloudRes?.ok && Array.isArray(cloudRes.sales)) {
            remoteItems = cloudRes.sales;
          }
        }
      }
    }

    // Si no llegaron ventas remotas y tampoco hubo respuesta nueva de PC, conservar la vista local recién pintada
    if (!fetchedFromPc && remoteItems.length === 0) {
      return;
    }

    // 3. Releer ventas protegidas frescas (por si el operador cobró una venta offline mientras el GET estaba en vuelo)
    let protectedOfflineSales = initialProtectedSales;
    try {
      if (primaryDb && typeof primaryDb.getOfflineProtectedSales === 'function') {
        protectedOfflineSales = await primaryDb.getOfflineProtectedSales();
      }
    } catch { /* conservar initialProtectedSales */ }

    const merged = mergeAndSortSalesLists({
      protectedSales: protectedOfflineSales,
      localSales: localItems,
      remoteSales: remoteItems,
      remoteAuthoritative: fetchedFromPc
    });
    setSalesHistory(merged);

    // 4. Persistir caché de ventas recientes normalizadas en SQLite preservando SIEMPRE el 100% de pending_sync y quarantined
    if ((fetchedFromPc || remoteItems.length > 0) && primaryDb && typeof primaryDb.replaceAllAtomic === 'function') {
      try {
        const protectedIds = new Set(protectedOfflineSales.map((s) => String(s.id)));
        const syncedRemote = remoteItems
          .map((s) => normalizeSaleRecord(s, { fallbackStatus: 'synced' }))
          .filter((s) => s && !protectedIds.has(s.id))
          .slice(0, 120)
          .map((s) => ({ ...s, isOffline: false }));
        const normalizedProtected = protectedOfflineSales
          .map((s) => normalizeSaleRecord(s))
          .filter(Boolean);
        if (syncedRemote.length > 0 || normalizedProtected.length > 0) {
          await primaryDb.replaceAllAtomic('sales', [...normalizedProtected, ...syncedRemote], 'id');
        }
      } catch { /* Caché best-effort */ }
    }

    await countPendingOfflineSales();
  }, [countPendingOfflineSales]);

  const loadSettings = useCallback(async () => {
    try {
      const cachedBiz = localStorage.getItem('pos_cached_business_info');
      if (cachedBiz) setBusinessInfo((prev) => ({ ...prev, ...JSON.parse(cachedBiz) }));
      const cachedRate = localStorage.getItem('pos_cached_exchange_rate');
      if (cachedRate) {
        const parsedRate = parseFloat(cachedRate);
        if (parsedRate && !isNaN(parsedRate)) setExchangeRate(parsedRate);
      }
    } catch (caughtErr) {
      console.warn('[MobileCatalogSync] Error leyendo caché local de ajustes:', caughtErr?.message || caughtErr);
    }

    if (cloudAuthAndDataService.isCloudOnlyMode()) {
      const cloudCfg = await cloudAuthAndDataService.fetchCloudBusinessConfig().catch(() => null);
      if (cloudCfg?.ok && cloudCfg.config) {
        const cfg = cloudCfg.config;
        if (cfg.exchangeRate > 0) {
          setExchangeRate(cfg.exchangeRate);
          try {
            localStorage.setItem('pos_cached_exchange_rate', String(cfg.exchangeRate));
            localStorage.setItem('pos_exchange_rate', String(cfg.exchangeRate));
          } catch { /* noop */ }
        }
        if (cfg.businessInfo) {
          setBusinessInfo((prev) => {
            const updated = { ...prev, ...cfg.businessInfo };
            try { localStorage.setItem('pos_cached_business_info', JSON.stringify(updated)); } catch { /* noop */ }
            return updated;
          });
        }
      }
      return;
    }

    try {
      const [bizRes, rateRes] = await Promise.allSettled([
        api.get('/settings/business', { timeout: 3500 }),
        api.get('/settings/rate', { timeout: 3500 })
      ]);

      if (bizRes.status === 'fulfilled' && bizRes.value.data) {
        setBusinessInfo((prev) => {
          const updated = { ...prev, ...bizRes.value.data };
          try { localStorage.setItem('pos_cached_business_info', JSON.stringify(updated)); } catch { /* noop */ }
          return updated;
        });
        if (bizRes.value.data.businessMode) {
          const modeUpper = bizRes.value.data.businessMode.toUpperCase();
          setBusinessMode(modeUpper);
          localStorage.setItem('pos_business_mode', modeUpper);
        }
      }

      let rateLoaded = false;
      if (rateRes.status === 'fulfilled' && rateRes.value.data) {
        const rateData = rateRes.value.data;
        const rateVal = parseFloat(rateData.rate);
        if (rateVal && !isNaN(rateVal)) {
          setExchangeRate(rateVal);
          try { localStorage.setItem('pos_cached_exchange_rate', String(rateVal)); } catch { /* noop */ }
          rateLoaded = true;
        }
        if (rateData.binanceRate !== undefined || rateData.euroRate !== undefined) {
          setBusinessInfo((prev) => {
            const updated = {
              ...prev,
              ...(Number(rateData.binanceRate) > 0 ? { binanceRate: Number(rateData.binanceRate) } : {}),
              ...(Number(rateData.euroRate) > 0 ? { euroRate: Number(rateData.euroRate) } : {})
            };
            try { localStorage.setItem('pos_cached_business_info', JSON.stringify(updated)); } catch { /* noop */ }
            return updated;
          });
        }
      }

      if (!rateLoaded && hasSupabaseConfig()) {
        try {
          const cloudRes = await fetch(getSupabaseRestUrl('cloud_configuracion?id=eq.general&select=*'), {
            headers: getSupabaseHeaders()
          });
          if (cloudRes.ok) {
            const rows = await cloudRes.json();
            if (Array.isArray(rows) && rows.length > 0 && rows[0].tasa_cambio) {
              const cloudRate = parseFloat(rows[0].tasa_cambio);
              if (cloudRate && !isNaN(cloudRate) && cloudRate > 0) {
                setExchangeRate((prev) => {
                  if (prev !== cloudRate) {
                    showToast('💱 Tasa oficial desde la Nube: Bs. ' + cloudRate.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
                  }
                  return cloudRate;
                });
                try {
                  localStorage.setItem('pos_cached_exchange_rate', String(cloudRate));
                  localStorage.setItem('pos_exchange_rate', String(cloudRate));
                } catch { /* noop */ }
              }
            }
          }
        } catch (caughtErr) {
          console.warn('[MobileCatalogSync] Error consultando tasa nube:', caughtErr?.message || caughtErr);
        }
      }
    } catch (e) {
      console.warn('Notice loading business settings:', e);
    }
  }, [showToast]);

  const loadPromotions = useCallback(async () => {
    try {
      if (localDb && localDb.promotions) {
        const promoRes = await readLocalWithSoftBudget(localDb.promotions.toArray(), 300, (latePromos) => {
          setPromotions((prev) => (Array.isArray(prev) && prev.length > 0 ? prev : latePromos.filter((p) => p.isActive)));
        });
        if (promoRes.items.length > 0) {
          setPromotions(promoRes.items.filter((p) => p.isActive));
        }
      }
    } catch { /* noop */ }

    if (cloudAuthAndDataService.isCloudOnlyMode()) {
      return;
    }

    try {
      const res = await api.get('/promotions', { timeout: 3500 });
      const raw = Array.isArray(res.data) ? res.data : (res.data?.promotions || []);
      const active = raw.filter((p) => p.isActive);
      setPromotions(active);
      if (localDb && localDb.promotions) {
        localDb.promotions.clear().then(() => localDb.promotions.bulkPut(active)).catch(() => {});
      }
    } catch {
      // Preservar promociones locales offline
    }
  }, []);

  const loadPriceLists = useCallback(async () => {
    if (cloudAuthAndDataService.isCloudOnlyMode()) return;
    try {
      const res = await api.get('/warehouses/price-lists/list', { timeout: 4000 });
      const lists = Array.isArray(res.data) ? res.data : [];
      setPriceLists(lists);
      try { localStorage.setItem('pos_cached_price_lists', JSON.stringify(lists)); } catch { /* noop */ }
    } catch {
      // Preservar listas de precios locales offline
    }
  }, []);

  const loadProducts = useCallback(async (isRetry = false, forceFull = false) => {
    const isForceFull = forceFull === true;
    const isRetryRun = isRetry === true;

    if (!isForceFull && inFlightLoadProductsRef.current) {
      return inFlightLoadProductsRef.current;
    }

    const runTask = (async () => {
    let localCount = 0;
    let localItems = [];
    try {
      const localReader = (localDb && localDb.products)
        ? localDb.products.toArray()
        : (primaryDb ? primaryDb.getAll('products') : Promise.resolve([]));
      const localRes = await readLocalWithSoftBudget(localReader, 350, (lateItems) => {
        if (!Array.isArray(lateItems) || lateItems.length === 0) return;
        setProducts((prev) => {
          if (Array.isArray(prev) && prev.length > 0) return prev;
          catalogSignatureRef.current = computeCatalogSignature(lateItems);
          return lateItems;
        });
      });
      localItems = localRes.items;
      if (localItems && localItems.length > 0) {
        localCount = localItems.length;
        const localSig = computeCatalogSignature(localItems);
        const sigChanged = catalogSignatureRef.current !== localSig;
        catalogSignatureRef.current = localSig;
        setProducts((prev) => (sigChanged || !Array.isArray(prev) || prev.length === 0 ? localItems : prev));
      }
    } catch (caughtErr) {
      console.warn('[MobileCatalogSync] Error leyendo catálogo local:', caughtErr?.message || caughtErr);
    }

    const computePendingDeductions = async () => {
      const pendingDeductions = new Map();
      try {
        if (localDb && localDb.sales) {
          const pendSales = await localDb.sales.where('status').equals('pending_sync').toArray();
          for (const s of pendSales) {
            const items = Array.isArray(s.items) ? s.items : [];
            for (const it of items) {
              const pid = getCleanProductId(it.productId || it.id || '');
              const qty = Number(it.quantity || 0);
              const mult = Math.max(1, Number(it.factorConversion || it.unitsMultiplier || (it.isBulk ? it.unitsPerBulk : (it.isMidBulk ? it.unitsPerMidBulk : 1)) || 1));
              if (pid && qty > 0) {
                pendingDeductions.set(pid, (pendingDeductions.get(pid) || 0) + (qty * mult));
              }
            }
          }
        }
      } catch (caughtErr) {
        console.warn('[MobileCatalogSync] Error leyendo ventas pendientes:', caughtErr?.message || caughtErr);
      }
      return pendingDeductions;
    };

    const applyPendingStockAdjustments = (list, pendingDeductions) => {
      if (!pendingDeductions || pendingDeductions.size === 0) return list;
      return list.map((p) => {
        const deduct = pendingDeductions.get(String(p.id).trim()) || 0;
        if (deduct <= 0) return p;
        const curStock = Number(p.stockQuantity ?? p.stock ?? 0);
        const nextStock = Math.max(0, Number((curStock - deduct).toFixed(3)));
        return { ...p, stockQuantity: nextStock, stock: nextStock };
      });
    };

    const PRODUCTS_LAST_SYNC_KEY = 'pos_mobile_products_last_sync';
    const PRODUCTS_EXPECTED_COUNT_KEY = 'pos_mobile_products_expected_count';
    const CATALOG_INTEGRITY_FLAG_KEY = 'pos_mobile_catalog_integrity_v2446';

    // Fast-Path 0ms en Modo Nube 24/7 o cuando la PC LAN ya está marcada inalcanzable:
    // evita 10-25s de timeouts TCP contra IP LAN privada muerta
    const activeBaseUrl = api?.defaults?.baseURL || '';
    const isRemoteActive = Boolean(activeBaseUrl && isRemotePublicUrl(activeBaseUrl));
    const shouldGoCloudDirect = cloudAuthAndDataService.isCloudOnlyMode()
      || (!isRemoteActive && isLanImagesUnreachable() && cloudAuthAndDataService.canReadFromSupabaseCloud());

    if (shouldGoCloudDirect) {
      const needsIntegrityHeal = !localStorage.getItem(CATALOG_INTEGRITY_FLAG_KEY);
      const cloudSyncRes = await syncService.syncFromSupabaseCloud({ force: isForceFull || needsIntegrityHeal }).catch(() => null);
      const cloudList = (Array.isArray(cloudSyncRes?.products) && cloudSyncRes.products.length > 0)
        ? cloudSyncRes.products
        : (localItems.length > 0 ? localItems : await primaryDb.getAll('products').catch(() => []));
      if (Array.isArray(cloudList) && cloudList.length > 0) {
        const nextSig = computeCatalogSignature(cloudList);
        if (catalogSignatureRef.current !== nextSig) {
          catalogSignatureRef.current = nextSig;
          setProducts(cloudList);
        }
        if (cloudSyncRes?.success && Array.isArray(cloudSyncRes?.products) && cloudSyncRes.products.length > 0) {
          try {
            localStorage.setItem(CATALOG_INTEGRITY_FLAG_KEY, 'ok');
            localStorage.setItem(PRODUCTS_EXPECTED_COUNT_KEY, String(cloudSyncRes.products.length));
          } catch { /* noop */ }
        }
      } else if (cloudSyncRes?.authError) {
        showToast?.('⚠️ Sesión nube requerida: inicia sesión con tu usuario y clave para sincronizar 24/7');
      }
      return;
    }

    const deltaTimeoutMs = isRemoteActive ? 10000 : 4000;
    const fullProductsTimeoutMs = isRemoteActive ? 15000 : 6500;

    try {
      const needsIntegrityHeal = !localStorage.getItem(CATALOG_INTEGRITY_FLAG_KEY);
      const expectedLocalCount = Number(localStorage.getItem(PRODUCTS_EXPECTED_COUNT_KEY) || 0);
      const looksTruncated = expectedLocalCount > 50 && localCount < Math.floor(expectedLocalCount * 0.8);
      const lastSyncIso = (!isForceFull && !needsIntegrityHeal && !looksTruncated && localCount > 0)
        ? localStorage.getItem(PRODUCTS_LAST_SYNC_KEY)
        : null;
      if (lastSyncIso) {
        const deltaRes = await api.get(`/products?minimal=true&limit=0&since=${encodeURIComponent(lastSyncIso)}`, { timeout: deltaTimeoutMs });
        const deltaPayload = deltaRes?.data;
        if (deltaPayload && deltaPayload.delta === true && deltaPayload.fullSyncRequired !== true) {
          if (loadProductsRetryTimerRef.current) {
            clearTimeout(loadProductsRetryTimerRef.current);
            loadProductsRetryTimerRef.current = null;
          }
          const changedProducts = Array.isArray(deltaPayload.products) ? deltaPayload.products : [];
          const deletedIds = Array.isArray(deltaPayload.deletedIds) ? deltaPayload.deletedIds.map(String) : [];

          if (changedProducts.length > 0 || deletedIds.length > 0) {
            const [pendingDeductions, pendingQueuedProductIds] = await Promise.all([
              computePendingDeductions(),
              getPendingQueuedEntityIds('products')
            ]);
            const adjustedDelta = applyPendingStockAdjustments(changedProducts, pendingDeductions)
              .filter((prod) => prod && prod.id != null && !pendingQueuedProductIds.has(String(prod.id)));
            const catalogMap = new Map();
            for (const p of localItems) {
              if (p && p.id != null) catalogMap.set(String(p.id), p);
            }
            for (const delId of deletedIds) {
              if (!delId.startsWith('off_prod_') && !pendingQueuedProductIds.has(delId)) catalogMap.delete(delId);
            }
            for (const prod of adjustedDelta) {
              if (prod && prod.id != null) catalogMap.set(String(prod.id), prod);
            }
            const nextCatalog = Array.from(catalogMap.values());
            catalogSignatureRef.current = computeCatalogSignature(nextCatalog);
            setProducts(nextCatalog);

            // Persistir de forma garantizada en primaryDb (putAll) ANTES de adelantar el puntero since
            let persistedOk = true;
            try {
              if (adjustedDelta.length > 0 && typeof primaryDb?.putAll === 'function') {
                await primaryDb.putAll('products', adjustedDelta);
              }
              const toDeleteIds = deletedIds.filter((delId) => !delId.startsWith('off_prod_') && !pendingQueuedProductIds.has(delId));
              if (toDeleteIds.length > 0) {
                await Promise.all(toDeleteIds.map((delId) => primaryDb.delete('products', delId)));
              }
            } catch (persistErr) {
              persistedOk = false;
              console.warn('[MobilePOSSimulator] Error persistiendo Delta Sync en BD local; se reintentará en próximo sync:', persistErr?.message || persistErr);
            }

            if (persistedOk && deltaPayload.serverTime) {
              try { localStorage.setItem(PRODUCTS_LAST_SYNC_KEY, deltaPayload.serverTime); } catch { /* noop */ }
            }
            if (adjustedDelta.length > 0) {
              setTimeout(() => {
                cacheAllProductImages(adjustedDelta, { concurrency: 2, yieldMs: 25 }).catch(() => {});
              }, 2500);
            }
          } else if (deltaPayload.serverTime) {
            try { localStorage.setItem(PRODUCTS_LAST_SYNC_KEY, deltaPayload.serverTime); } catch { /* noop */ }
          }
          return;
        }
      }
    } catch (deltaErr) {
      if (deltaErr?.response?.status === 401) {
        // Sesión inválida/expirada en servidor vivo: abortar fallback de catálogo hasta re-autenticar
        if (loadProductsRetryTimerRef.current) {
          clearTimeout(loadProductsRetryTimerRef.current);
          loadProductsRetryTimerRef.current = null;
        }
        return;
      }
      // Si falló por red/timeout sin respuesta HTTP, NO desperdiciar otros 6.5-15s en carga completa contra la misma IP caída:
      // abrir circuito rápido LAN y saltar de inmediato a Supabase Cloud 24/7.
      if (!deltaErr?.response) {
        if (!isRemoteActive) {
          markLanImagesUnreachable(45000);
        }
        if (cloudAuthAndDataService.canReadFromSupabaseCloud()) {
          const cloudSyncRes = await syncService.syncFromSupabaseCloud().catch(() => null);
          const cloudList = (Array.isArray(cloudSyncRes?.products) && cloudSyncRes.products.length > 0)
            ? cloudSyncRes.products
            : (localItems.length > 0 ? localItems : await primaryDb.getAll('products').catch(() => []));
          if (Array.isArray(cloudList) && cloudList.length > 0) {
            catalogSignatureRef.current = computeCatalogSignature(cloudList);
            setProducts(cloudList);
            return;
          }
        }
        return;
      }
      console.warn('[MobilePOSSimulator] Delta sync no disponible, continuando con carga completa:', deltaErr?.message || deltaErr);
    }

    try {
      const [activeRes, inactiveRes] = await Promise.allSettled([
        api.get('/products?minimal=true&limit=0&delta=true', { timeout: fullProductsTimeoutMs }),
        api.get('/products?minimal=true&limit=0&status=inactive', { timeout: fullProductsTimeoutMs })
      ]);

      if (
        (activeRes.status === 'rejected' && activeRes.reason?.response?.status === 401) ||
        (inactiveRes.status === 'rejected' && inactiveRes.reason?.response?.status === 401)
      ) {
        if (loadProductsRetryTimerRef.current) {
          clearTimeout(loadProductsRetryTimerRef.current);
          loadProductsRetryTimerRef.current = null;
        }
        return;
      }

      const extractList = (settled) => {
        if (settled.status !== 'fulfilled' || !settled.value?.data) return [];
        const d = settled.value.data;
        return Array.isArray(d) ? d : (d.products || []);
      };

      const activeServerTime = activeRes.status === 'fulfilled' ? activeRes.value?.data?.serverTime : null;
      const activeList = extractList(activeRes);
      const inactiveList = extractList(inactiveRes);

      const mergedMap = new Map();
      activeList.forEach((p) => { if (p && p.id != null) mergedMap.set(String(p.id), p); });
      inactiveList.forEach((p) => {
        if (p && p.id != null && !mergedMap.has(String(p.id))) mergedMap.set(String(p.id), p);
      });
      const raw = Array.from(mergedMap.values());

      if (raw.length > 0) {
        if (loadProductsRetryTimerRef.current) {
          clearTimeout(loadProductsRetryTimerRef.current);
          loadProductsRetryTimerRef.current = null;
        }
        const pendingDeductions = await computePendingDeductions();
        const adjustedRaw = applyPendingStockAdjustments(raw, pendingDeductions);

        const remoteSig = computeCatalogSignature(adjustedRaw);
        const needsPersistence = isForceFull || catalogSignatureRef.current !== remoteSig || adjustedRaw.length !== localCount || localCount === 0;
        if (needsPersistence) {
          let mergedCatalog = adjustedRaw;
          try {
            const pendingQueuedProductIds = await getPendingQueuedEntityIds('products');
            const existingRecords = pendingQueuedProductIds.size > 0
              ? await primaryDb.getAll('products').catch(() => [])
              : (typeof primaryDb?.getOfflinePendingRecords === 'function'
                  ? await primaryDb.getOfflinePendingRecords('products').catch(() => [])
                  : await primaryDb.getAll('products').catch(() => []));
            const existingById = new Map();
            for (const row of Array.isArray(existingRecords) ? existingRecords : []) {
              if (row?.id != null) existingById.set(String(row.id), row);
            }
            if (pendingQueuedProductIds.size > 0) {
              mergedCatalog = adjustedRaw.map((remoteRow) => {
                const pid = String(remoteRow?.id ?? '');
                if (pid && pendingQueuedProductIds.has(pid) && existingById.has(pid)) {
                  return existingById.get(pid);
                }
                return remoteRow;
              });
            }
            const incomingIds = new Set(mergedCatalog.map((p) => String(p.id)).filter(Boolean));
            const offlineOnly = Array.from(existingById.values()).filter(
              (p) => p?.id && (String(p.id).startsWith('off_prod_') || pendingQueuedProductIds.has(String(p.id))) && !incomingIds.has(String(p.id))
            );
            if (offlineOnly.length > 0) mergedCatalog = [...offlineOnly, ...mergedCatalog];
          } catch { /* mantener catálogo remoto */ }

          catalogSignatureRef.current = remoteSig;
          setProducts(mergedCatalog);
          try {
            await primaryDb.replaceAllAtomic('products', mergedCatalog, 'id');
            try {
              localStorage.setItem(PRODUCTS_LAST_SYNC_KEY, activeServerTime || new Date().toISOString());
              localStorage.setItem(PRODUCTS_EXPECTED_COUNT_KEY, String(mergedCatalog.length));
              localStorage.setItem(CATALOG_INTEGRITY_FLAG_KEY, 'ok');
            } catch { /* noop */ }
          } catch (persistErr) {
            console.warn('[MobilePOSSimulator] Error guardando catálogo offline en BD local:', persistErr?.message || persistErr);
          }
          // Diferir pre-cacheo en segundo plano 3.5s para no competir por los 6 sockets HTTP contra las tarjetas visibles en pantalla
          setTimeout(() => {
            cacheAllProductImages(adjustedRaw.slice(0, 40), { concurrency: 2, yieldMs: 25 }).catch(() => {});
          }, 3500);
        } else {
          try {
            localStorage.setItem(PRODUCTS_LAST_SYNC_KEY, activeServerTime || new Date().toISOString());
            localStorage.setItem(PRODUCTS_EXPECTED_COUNT_KEY, String(adjustedRaw.length));
            localStorage.setItem(CATALOG_INTEGRITY_FLAG_KEY, 'ok');
          } catch { /* noop */ }
        }
      } else if (activeRes.status === 'rejected' && inactiveRes.status === 'rejected' && cloudAuthAndDataService.canReadFromSupabaseCloud()) {
        const cloudSyncRes = await syncService.syncFromSupabaseCloud().catch(() => null);
        const cloudList = (Array.isArray(cloudSyncRes?.products) && cloudSyncRes.products.length > 0)
          ? cloudSyncRes.products
          : await primaryDb.getAll('products').catch(() => []);
        if (Array.isArray(cloudList) && cloudList.length > 0) {
          catalogSignatureRef.current = computeCatalogSignature(cloudList);
          setProducts(cloudList);
        }
      } else if (!isRetryRun && localCount === 0) {
        loadProductsRetryTimerRef.current = setTimeout(() => {
          loadProductsRef.current?.(true);
        }, 2200);
      }
    } catch (netErr) {
      console.warn('[MobilePOSSimulator] Error cargando productos:', netErr?.message || netErr);
      if (cloudAuthAndDataService.canReadFromSupabaseCloud()) {
        const cloudSyncRes = await syncService.syncFromSupabaseCloud().catch(() => null);
        const cloudList = (Array.isArray(cloudSyncRes?.products) && cloudSyncRes.products.length > 0)
          ? cloudSyncRes.products
          : await primaryDb.getAll('products').catch(() => []);
        if (Array.isArray(cloudList) && cloudList.length > 0) {
          catalogSignatureRef.current = computeCatalogSignature(cloudList);
          setProducts(cloudList);
          return;
        }
      }
      if (!isRetryRun) {
        loadProductsRetryTimerRef.current = setTimeout(() => {
          loadProductsRef.current?.(true);
        }, 2200);
      }
    } finally {
      lastProductsSyncAtRef.current = Date.now();
    }
    })();

    inFlightLoadProductsRef.current = runTask;
    try {
      return await runTask;
    } finally {
      if (inFlightLoadProductsRef.current === runTask) {
        inFlightLoadProductsRef.current = null;
      }
    }
  }, [showToast]);

  const loadCustomers = useCallback(async () => {
    if (localDb && localDb.customers) {
      try {
        const custRes = await readLocalWithSoftBudget(localDb.customers.toArray(), 300, (lateCust) => {
          setCustomers((prev) => (Array.isArray(prev) && prev.length > 0 ? prev : lateCust));
        });
        if (custRes.items.length > 0) setCustomers(custRes.items);
      } catch { /* noop */ }
    }
    if (cloudAuthAndDataService.isCloudOnlyMode()) {
      const cloudCust = await cloudAuthAndDataService.fetchCloudCustomers(500).catch(() => null);
      if (cloudCust?.ok && Array.isArray(cloudCust.customers) && cloudCust.customers.length > 0) {
        setCustomers(cloudCust.customers);
        if (localDb && localDb.customers) {
          localDb.customers.bulkPut(cloudCust.customers).catch(() => {});
        }
      }
      return;
    }
    try {
      const res = await api.get('/customers?limit=100', { timeout: 3500 });
      const raw = Array.isArray(res.data) ? res.data : (res.data?.customers || []);
      if (raw.length > 0) {
        setCustomers(raw);
        if (localDb && localDb.customers) {
          localDb.customers.bulkPut(raw).catch(() => {});
        }
      }
    } catch {
      if (cloudAuthAndDataService.canReadFromSupabaseCloud()) {
        const cloudCust = await cloudAuthAndDataService.fetchCloudCustomers(500).catch(() => null);
        if (cloudCust?.ok && Array.isArray(cloudCust.customers) && cloudCust.customers.length > 0) {
          setCustomers(cloudCust.customers);
          if (localDb && localDb.customers) {
            localDb.customers.bulkPut(cloudCust.customers).catch(() => {});
          }
        }
      }
    }
  }, []);

  const syncOfflineSalesQueue = useCallback(async () => {
    if (isSyncingSales || syncManager.isSyncing || window.__posOfflineSalesSyncLock) return;
    try {
      const countsBefore = await syncManager.getPendingCount();
      if (countsBefore.total === 0) {
        setPendingSalesCount((prev) => (prev !== 0 ? 0 : prev));
        return;
      }

      setIsSyncingSales(true);
      const result = await syncManager.executeBatchSync();
      const totalSynced = (result?.syncedSales || 0) + (result?.syncedQueue || 0);
      await countPendingOfflineSales();

      if (totalSynced > 0) {
        showToast(`✅ ${totalSynced} operación(es) offline sincronizada(s) con el servidor PC`);
        loadSalesHistoryRef.current?.();
        loadProductsRef.current?.();
        loadCustomersRef.current?.();
        if (lanSyncService && lanSyncService.socket) {
          lanSyncService.socket.emit('inventory_changed', { timestamp: Date.now() });
        }
      }
    } catch (syncErr) {
      console.warn('[MOBILE SYNC] Servidor PC no respondió durante sincronización:', syncErr.message);
    } finally {
      setIsSyncingSales(false);
    }
  }, [isSyncingSales, countPendingOfflineSales, showToast]);

  useEffect(() => {
    loadProductsRef.current = loadProducts;
    loadSettingsRef.current = loadSettings;
    loadCustomersRef.current = loadCustomers;
    loadPromotionsRef.current = loadPromotions;
    loadPriceListsRef.current = loadPriceLists;
    loadSalesHistoryRef.current = loadSalesHistory;
    syncOfflineSalesQueueRef.current = syncOfflineSalesQueue;
  });

  useEffect(() => {
    if (
      activeModule === 'sales' ||
      activeModule === 'cash' ||
      activeModule === 'owner-dashboard' ||
      activeModule === 'bi' ||
      activeModule === 'reports'
    ) {
      loadSalesHistoryRef.current?.();
    }
  }, [activeModule]);

  // Carga inicial escalonada y enlace espejo en tiempo real
  useEffect(() => {
    if (!user) return;

    loadSettingsRef.current?.();
    loadProductsRef.current?.();

    const secondaryInitTimer = setTimeout(() => {
      loadCustomersRef.current?.();
      loadPromotionsRef.current?.();
      loadPriceListsRef.current?.();
      loadSalesHistoryRef.current?.();
      countPendingOfflineSales();
    }, 800);

    lanSyncService.init();
    if (lanSyncService.socket?.connected || lanSyncService.status?.state === 'CLOUD_ONLINE' || lanSyncService.status?.state === 'LAN_P2P_ACTIVE') {
      setLanSocketConnected(true);
      setIsOnline(true);
    }

    const unsubscribeLAN = lanSyncService.subscribe((status) => {
      const isLive = status?.state === 'CLOUD_ONLINE' || status?.state === 'LAN_P2P_ACTIVE' || Boolean(lanSyncService?.socket?.connected);
      setLanSocketConnected(isLive);
      if (isLive) setIsOnline(true);
    });

    let remoteCatalogSyncTimer = null;
    const scheduleRemoteCatalogRefresh = (delayMs = 350) => {
      if (remoteCatalogSyncTimer) clearTimeout(remoteCatalogSyncTimer);
      remoteCatalogSyncTimer = setTimeout(() => {
        remoteCatalogSyncTimer = null;
        loadProductsRef.current?.();
      }, delayMs);
    };

    const handleConnect = () => {
      setLanSocketConnected(true);
      setIsOnline(true);
      loadSettingsRef.current?.();
      // Drenar mutaciones offline antes de descargar catálogo para preservar prioridad de cambios locales
      Promise.resolve(syncOfflineSalesQueueRef.current?.()).finally(() => {
        scheduleRemoteCatalogRefresh(200);
      });
    };
    const handleDisconnect = () => setLanSocketConnected(false);
    const handleNetworkOnline = () => {
      setIsOnline(true);
      loadSettingsRef.current?.();
      Promise.resolve(syncOfflineSalesQueueRef.current?.()).finally(() => {
        scheduleRemoteCatalogRefresh(250);
      });
    };
    const handleNetworkOffline = () => {
      setIsOnline(false);
      setLanSocketConnected(false);
    };
    const handleRemoteInventoryChange = () => scheduleRemoteCatalogRefresh(350);
    const handleRemoteProductUpdate = (updatedProduct) => {
      if (!updatedProduct) return;
      setProducts((prev) => prev.map((p) => (String(p.id) === String(updatedProduct.id) ? { ...p, ...updatedProduct } : p)));
      if (localDb && localDb.products) localDb.products.put(updatedProduct).catch(() => {});
    };
    const handleStockUpdate = (evt) => {
      const items = evt.detail || [];
      if (Array.isArray(items) && items.length > 0) {
        const normalizePid = (raw) => String(raw || '').trim().replace(/__bulk$|__mid$|__pres_.*$|__wpres_.*$|__srv_.*$/, '');
        const deductByPid = new Map();
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          const pid = normalizePid(it?.productId || it?.producto_id || it?.id);
          if (!pid) continue;
          const mult = Math.max(1, Number(it.factorConversion || it.unitsMultiplier || 1));
          const delta = Number(it.quantity || 1) * mult;
          if (delta > 0) {
            deductByPid.set(pid, (deductByPid.get(pid) || 0) + delta);
          }
        }
        if (deductByPid.size === 0) return;
        setProducts((prev) => prev.map((p) => {
          const totalDeduct = deductByPid.get(String(p.id));
          if (!totalDeduct) return p;
          const cur = Number(p.stockQuantity ?? p.stock ?? 0);
          const next = Math.max(0, cur - totalDeduct);
          return { ...p, stockQuantity: next, stock: next };
        }));
      }
    };
    const handleServerDiscovered = () => {
      const isOfflineNoToken = typeof localStorage !== 'undefined'
        && localStorage.getItem('isaac_pos_is_offline_mode') === 'true'
        && !secureMobileStorage.getToken();
      if (isOfflineNoToken) {
        window.dispatchEvent(new CustomEvent('auth-online-reauth-needed', {
          detail: { reason: 'PC detectada: reautentica para sincronizar el catálogo y ventas pendientes.' }
        }));
        return;
      }
      scheduleRemoteCatalogRefresh(200);
      loadSettingsRef.current?.();
      syncOfflineSalesQueueRef.current?.();
    };
    const handleSyncQueueUpdated = () => countPendingOfflineSales();
    const handleLanSyncTrigger = () => syncOfflineSalesQueueRef.current?.();
    const handleSettingsChanged = (payload) => {
      let appliedRateFromPayload = false;
      if (payload?.rate) {
        const newRate = parseFloat(payload.rate);
        if (!isNaN(newRate) && newRate > 0) {
          appliedRateFromPayload = true;
          setExchangeRate(newRate);
          try { localStorage.setItem('pos_cached_exchange_rate', String(newRate)); } catch { /* noop */ }
          showToast(`💱 Tasa oficial actualizada en tiempo real: Bs. ${newRate.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);
        }
      }
      if (payload?.binanceRate !== undefined || payload?.euroRate !== undefined || payload?.taxConfig !== undefined) {
        setBusinessInfo((prev) => {
          const next = {
            ...prev,
            ...(payload.binanceRate !== undefined ? { binanceRate: Number(payload.binanceRate) } : {}),
            ...(payload.euroRate !== undefined ? { euroRate: Number(payload.euroRate) } : {}),
            ...(payload.taxConfig !== undefined ? { taxConfig: { ...(prev?.taxConfig || {}), ...payload.taxConfig } } : {})
          };
          try { localStorage.setItem('pos_cached_business_info', JSON.stringify(next)); } catch { /* noop */ }
          return next;
        });
      }
      // Evitar 2 GET HTTP redundantes cuando el payload del socket ya entregó la tasa actualizada
      if (!appliedRateFromPayload || payload?.type === 'business') {
        loadSettingsRef.current?.();
      }
    };
    const handleRemoteCustomersChanged = () => loadCustomersRef.current?.();
    const handleRemotePromotionsChanged = () => loadPromotionsRef.current?.();
    const handleRemoteSaleCompleted = () => {
      scheduleRemoteCatalogRefresh(350);
      if (activeModuleRef.current === 'sales' || activeModuleRef.current === 'cash') {
        loadSalesHistoryRef.current?.();
      }
    };
    const handleForegroundResumeSync = () => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - (lastProductsSyncAtRef.current || 0) >= 15000) {
        scheduleRemoteCatalogRefresh(300);
      }
    };
    const handleRemoteHeldSaleClaimed = (claimPayload) => {
      const claimedId = String(claimPayload?.id || claimPayload?.code || '');
      if (!claimedId) return;
      setHeldSales((prev) => prev.filter((s) => String(s.id) !== claimedId && String(s.code || '') !== claimedId));
    };

    const handlePosDataSynced = async (evt) => {
      try {
        const detail = evt?.detail || {};
        const directProducts = Array.isArray(detail.products) && detail.products.length > 0
          ? detail.products
          : await primaryDb.getAll('products').catch(() => []);
        if (Array.isArray(directProducts) && directProducts.length > 0) {
          const nextSig = computeCatalogSignature(directProducts);
          if (catalogSignatureRef.current !== nextSig) {
            catalogSignatureRef.current = nextSig;
            setProducts(directProducts);
          }
        }
        const directCustomers = Array.isArray(detail.customers) && detail.customers.length > 0
          ? detail.customers
          : await primaryDb.getAll('customers').catch(() => []);
        if (Array.isArray(directCustomers) && directCustomers.length > 0) {
          setCustomers(directCustomers);
        }
        const directSales = Array.isArray(detail.sales) && detail.sales.length > 0
          ? detail.sales
          : await primaryDb.getAll('sales').catch(() => []);
        if (Array.isArray(directSales) && directSales.length > 0) {
          setSalesHistory((prev) => {
            const prevList = Array.isArray(prev) ? prev : [];
            const protectedList = [
              ...prevList.filter(isProtectedOfflineSale),
              ...directSales.filter(isProtectedOfflineSale)
            ];
            return mergeAndSortSalesLists({
              protectedSales: protectedList,
              localSales: prevList,
              remoteSales: directSales,
              remoteAuthoritative: false
            });
          });
        }
        const cachedBiz = localStorage.getItem('pos_cached_business_info');
        if (cachedBiz) {
          const parsedBiz = JSON.parse(cachedBiz);
          if (parsedBiz && typeof parsedBiz === 'object') {
            setBusinessInfo((prev) => ({ ...prev, ...parsedBiz }));
          }
        }
        const cachedRate = parseFloat(localStorage.getItem('pos_cached_exchange_rate') || localStorage.getItem('pos_exchange_rate') || '');
        if (Number.isFinite(cachedRate) && cachedRate > 0) {
          setExchangeRate(cachedRate);
        }
      } catch (hydrateErr) {
        console.warn('[MobileCatalogSync] Aviso hidratando pos-data-synced:', hydrateErr?.message || hydrateErr);
      }
    };

    window.addEventListener('online', handleNetworkOnline);
    window.addEventListener('offline', handleNetworkOffline);
    window.addEventListener('lan-sync-trigger', handleLanSyncTrigger);
    window.addEventListener('lan-stock-update-received', handleStockUpdate);
    window.addEventListener('server-discovered', handleServerDiscovered);
    window.addEventListener('offline-sales-synced', handleSyncQueueUpdated);
    window.addEventListener('sync-queue-updated', handleSyncQueueUpdated);
    window.addEventListener('pos-data-synced', handlePosDataSynced);
    document.addEventListener('visibilitychange', handleForegroundResumeSync);

    const primarySocket = socketContext?.socket || lanSyncService.socket || null;
    if (primarySocket) {
      primarySocket.on('connect', handleConnect);
      primarySocket.on('disconnect', handleDisconnect);
      primarySocket.on('inventory_changed', handleRemoteInventoryChange);
      primarySocket.on('product_updated', handleRemoteProductUpdate);
      primarySocket.on('settings_changed', handleSettingsChanged);
      primarySocket.on('customers_changed', handleRemoteCustomersChanged);
      primarySocket.on('promotions_updated', handleRemotePromotionsChanged);
      primarySocket.on('promotions_changed', handleRemotePromotionsChanged);
      primarySocket.on('sale_completed', handleRemoteSaleCompleted);
      primarySocket.on('remote_held_sale_claimed', handleRemoteHeldSaleClaimed);
    }

    const stopAutoSyncDaemon = syncManager.startAutoSync(15000);
    cloudRateSyncService.init();
    const unsubCloudRate = cloudRateSyncService.subscribe((data) => {
      if (data?.rate && !isNaN(data.rate) && data.rate > 0) {
        setExchangeRate((prev) => {
          if (prev !== data.rate) {
            showToast('⚡ Tasa oficial actualizada: Bs. ' + data.rate.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
          }
          return data.rate;
        });
      }
      if (data?.euroRate > 0 || data?.binanceRate > 0) {
        setBusinessInfo((prev) => {
          const next = {
            ...prev,
            ...(data.euroRate > 0 ? { euroRate: Number(data.euroRate) } : {}),
            ...(data.binanceRate > 0 ? { binanceRate: Number(data.binanceRate) } : {})
          };
          try { localStorage.setItem('pos_cached_business_info', JSON.stringify(next)); } catch { /* noop */ }
          return next;
        });
      }
    });

    const handleRateUpdatedEvent = (e) => {
      if (e?.detail?.rate) {
        const val = Number(e.detail.rate);
        if (!isNaN(val) && val > 0) {
          setExchangeRate((prev) => {
            if (prev !== val) {
              showToast('⚡ Tasa oficial actualizada: Bs. ' + val.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
            }
            return val;
          });
        }
      }
    };
    window.addEventListener('pos-exchange-rate-updated', handleRateUpdatedEvent);

    const unsubSpooler = mobilePrinterService.subscribeQueue((status) => setPrinterSpoolerStatus(status));
    const handleMuteChange = (e) => {
      if (e.detail?.muted !== undefined) setIsAudioMuted(e.detail.muted);
    };
    window.addEventListener('pos-sound-mute-changed', handleMuteChange);

    return () => {
      if (primarySocket) {
        primarySocket.off('connect', handleConnect);
        primarySocket.off('disconnect', handleDisconnect);
        primarySocket.off('inventory_changed', handleRemoteInventoryChange);
        primarySocket.off('product_updated', handleRemoteProductUpdate);
        primarySocket.off('settings_changed', handleSettingsChanged);
        primarySocket.off('customers_changed', handleRemoteCustomersChanged);
        primarySocket.off('promotions_updated', handleRemotePromotionsChanged);
        primarySocket.off('promotions_changed', handleRemotePromotionsChanged);
        primarySocket.off('sale_completed', handleRemoteSaleCompleted);
        primarySocket.off('remote_held_sale_claimed', handleRemoteHeldSaleClaimed);
      }
      if (typeof stopAutoSyncDaemon === 'function') stopAutoSyncDaemon();
      if (typeof unsubCloudRate === 'function') unsubCloudRate();
      window.removeEventListener('pos-exchange-rate-updated', handleRateUpdatedEvent);
      unsubSpooler();
      unsubscribeLAN();
      window.removeEventListener('pos-sound-mute-changed', handleMuteChange);
      window.removeEventListener('online', handleNetworkOnline);
      window.removeEventListener('offline', handleNetworkOffline);
      window.removeEventListener('lan-sync-trigger', handleLanSyncTrigger);
      window.removeEventListener('lan-stock-update-received', handleStockUpdate);
      window.removeEventListener('server-discovered', handleServerDiscovered);
      window.removeEventListener('offline-sales-synced', handleSyncQueueUpdated);
      window.removeEventListener('sync-queue-updated', handleSyncQueueUpdated);
      window.removeEventListener('pos-data-synced', handlePosDataSynced);
      document.removeEventListener('visibilitychange', handleForegroundResumeSync);
      if (remoteCatalogSyncTimer) clearTimeout(remoteCatalogSyncTimer);
      clearTimeout(secondaryInitTimer);
      if (loadProductsRetryTimerRef.current) clearTimeout(loadProductsRetryTimerRef.current);
    };
  }, [user, socketContext?.socket, showToast, setHeldSales, countPendingOfflineSales]);

  return {
    socket,
    isOnline,
    socketConnected,
    pendingSalesCount,
    setPendingSalesCount,
    isSyncingSales,
    salesHistory,
    setSalesHistory,
    mobileServerIp,
    setMobileServerIp,
    mobileRemoteServerUrl,
    setMobileRemoteServerUrl,
    serverHealth,
    isTestingServer,
    serverFeedback,
    setServerFeedback,
    handleTestAndSaveServer,
    handlePairFromQrText,
    handleScanServerQr,
    handleAutoDiscoverServer,
    businessInfo,
    setBusinessInfo,
    exchangeRate,
    setExchangeRate,
    businessMode,
    products,
    setProducts,
    promotions,
    priceLists,
    customers,
    setCustomers,
    isAudioMuted,
    setIsAudioMuted,
    printerSpoolerStatus,
    countPendingOfflineSales,
    loadSalesHistory,
    syncOfflineSalesQueue,
    loadSettings,
    loadPromotions,
    loadPriceLists,
    loadProducts,
    loadCustomers
  };
}
