import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

describe('Fase B — Conectividad 4G Instantánea, Socket Unificado, Supabase Fingerprint y Resiliencia LATAM', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('supabaseConfig preserva la nube al cambiar LAN <-> Tailscale Funnel del mismo serverFingerprint y purga si cambia de comercio', async () => {
    const {
      setRuntimeCloudConfig,
      syncRuntimeCloudConfigFromServer,
      getSupabaseUrl,
      clearRuntimeCloudConfig
    } = await import('../../src/config/supabaseConfig');

    clearRuntimeCloudConfig();
    localStorage.setItem('isaac_pos_paired_server_fingerprint', 'fp_comercio_alpha_123');
    setRuntimeCloudConfig(
      { configured: true, supabaseUrl: 'https://alpha.supabase.co', anonKey: 'anon_alpha', branchId: 'main' },
      'http://192.168.1.10:3005',
      'fp_comercio_alpha_123'
    );
    expect(getSupabaseUrl()).toBe('https://alpha.supabase.co');

    // Simular failover LAN -> Funnel cuando la petición a /sync/cloud-client-config falla temporalmente:
    // como es el mismo serverFingerprint, NO debe purgar la nube.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('Network timeout'));
    await syncRuntimeCloudConfigFromServer('https://alpha.tail1234.ts.net');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(getSupabaseUrl()).toBe('https://alpha.supabase.co');

    // Cambiar de comercio (fingerprint distinto) -> DEBE purgar inmediatamente la nube del comercio anterior
    localStorage.setItem('isaac_pos_paired_server_fingerprint', 'fp_comercio_beta_999');
    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('Offline'));
    await syncRuntimeCloudConfigFromServer('http://192.168.1.88:3005');
    expect(getSupabaseUrl()).toBe('');
  });

  it('syncManager.startAutoSync usa ref-counting: desmontar un consumidor secundario no apaga el autoSync global', async () => {
    const { syncManager } = await import('../../src/services/syncManager');
    syncManager.stopAutoSync({ force: true });

    const releaseRoot = syncManager.startAutoSync(20000);
    const releaseChild = syncManager.startAutoSync(15000);
    expect(syncManager.syncInterval).not.toBeNull();

    // Desmontar hijo (ej. useMobileCatalogAndSync) NO debe detener el daemon de MobileApp
    releaseChild();
    expect(syncManager.syncInterval).not.toBeNull();

    // Desmontar raíz sí detiene el daemon limpiamente
    releaseRoot();
    expect(syncManager.syncInterval).toBeNull();
  });

  it('lanSyncService.attachExternalSocket reutiliza el socket único de SocketProvider y broadcastSale usa terminalId real', async () => {
    const { default: lanSyncService } = await import('../../src/services/lanSyncService');
    const listeners = new Map();
    const emitted = [];
    const fakeSocket = {
      id: 'sock-unified-1',
      connected: true,
      active: true,
      on: vi.fn((ev, fn) => listeners.set(ev, fn)),
      off: vi.fn((ev) => listeners.delete(ev)),
      emit: vi.fn((ev, payload) => emitted.push({ ev, payload })),
      disconnect: vi.fn()
    };

    lanSyncService.attachExternalSocket(fakeSocket, { baseUrl: 'https://demo.tail9999.ts.net', authToken: 'jwt-1' });
    expect(lanSyncService.socket).toBe(fakeSocket);
    expect(lanSyncService._usesExternalSocket).toBe(true);
    expect(fakeSocket.on).toHaveBeenCalledWith('lan_stock_update', expect.any(Function));

    // Llamar connectSocket() con socket externo activo NO abre un segundo socket
    lanSyncService.connectSocket();
    expect(lanSyncService.socket).toBe(fakeSocket);

    lanSyncService.broadcastSale({ id: 'sale-1', items: [{ productId: 'p1', quantity: 1 }] });
    const stockEmit = emitted.find((e) => e.ev === 'lan_stock_update');
    expect(stockEmit).toBeTruthy();
    expect(stockEmit.payload.sourceTerminalId).not.toBe('Caja 1');

    lanSyncService.detachExternalSocket(fakeSocket);
    expect(fakeSocket.off).toHaveBeenCalledWith('lan_stock_update', expect.any(Function));
    expect(fakeSocket.disconnect).not.toHaveBeenCalled();
    expect(lanSyncService.socket).toBeNull();
  });

  it('mobileResilience aplica isaac_pos_clock_drift en getSynchronizedIsoNow y protege operaciones pendientes en resetLocalTenantWorkspace', async () => {
    const { getSynchronizedIsoNow, getSynchronizedNowMs, resetLocalTenantWorkspace } = await import('../../src/utils/mobileResilience');
    const { db: primaryDb } = await import('../../src/services/db');
    const { default: localDb } = await import('../../src/db/localDb');

    // Reloj del teléfono atrasado 10 minutos (+600000 ms de drift contra el servidor)
    localStorage.setItem('isaac_pos_clock_drift', '600000');
    const before = Date.now();
    const syncedMs = getSynchronizedNowMs();
    expect(syncedMs - before).toBeGreaterThanOrEqual(599000);
    expect(Math.abs(new Date(getSynchronizedIsoNow()).getTime() - syncedMs)).toBeLessThan(1000);

    // Con ventas pendientes, resetLocalTenantWorkspace({ force: false }) debe abortar protegiendo los datos
    vi.spyOn(localDb.sales, 'where').mockReturnValue({
      equals: () => ({ count: vi.fn().mockResolvedValue(2) })
    });
    vi.spyOn(primaryDb, 'getAll').mockResolvedValue([]);
    const blocked = await resetLocalTenantWorkspace({ force: false });
    expect(blocked.cleared).toBe(false);
    expect(blocked.reason).toBe('PENDING_OPERATIONS');
    expect(blocked.pendingCount).toBe(2);

    // Con force: true purga stores, verificadores offline y caché
    localStorage.setItem('isaac_pos_offline_verifiers', '{"u1":"hash"}');
    localStorage.setItem('isaac_pos_cached_cashiers', '[{"id":"u1"}]');
    const clearSpy = vi.spyOn(primaryDb, 'clear').mockResolvedValue(true);
    const forced = await resetLocalTenantWorkspace({ force: true });
    expect(forced.cleared).toBe(true);
    expect(clearSpy).toHaveBeenCalledWith('products');
    expect(clearSpy).toHaveBeenCalledWith('cashShifts');
    expect(clearSpy).toHaveBeenCalledWith('expenses');
    expect(localStorage.getItem('isaac_pos_offline_verifiers')).toBeNull();
    expect(localStorage.getItem('isaac_pos_cached_cashiers')).toBeNull();
  });

  it('mobilePrinterService.printRawBT se bloquea en Capacitor nativo para impedir ERR_UNKNOWN_URL_SCHEME', async () => {
    const { mobilePrinterService } = await import('../../src/services/mobilePrinterService');
    vi.spyOn(mobilePrinterService, 'isNativePlatform').mockReturnValue(true);
    const res = mobilePrinterService.printRawBT('TICKET TEST');
    expect(res).toBe(false);
  });

  it('cloudRateSyncService procesa tasas EUR/USDT y pausa polling cuando la app pasa a segundo plano', async () => {
    const { cloudRateSyncService } = await import('../../src/services/cloudRateSyncService');
    cloudRateSyncService.stopPolling();

    const received = [];
    const unsub = cloudRateSyncService.subscribe((data) => received.push(data));
    cloudRateSyncService.applyNewRate(42.5, 'BOTH', '2026-11-30T01:00:00Z', 'http', {
      euroRate: 46.2,
      binanceRate: 44.0
    });

    expect(localStorage.getItem('pos_exchange_rate')).toBe('42.5');
    expect(localStorage.getItem('pos_euro_rate')).toBe('46.2');
    expect(localStorage.getItem('pos_binance_rate')).toBe('44');
    const last = received[received.length - 1];
    expect(last.rate).toBe(42.5);
    expect(last.euroRate).toBe(46.2);
    expect(last.binanceRate).toBe(44);
    unsub();

    // En background (document.visibilityState === 'hidden'), startPolling no debe programar timer
    const origVis = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    try {
      cloudRateSyncService.startPolling();
      expect(cloudRateSyncService.pollingTimer).toBeNull();
    } finally {
      if (origVis) Object.defineProperty(document, 'visibilityState', origVis);
      else delete document.visibilityState;
    }
  });

  it('autoDiscoverServer en 4G/Cellular salta UDP y barrido LAN, conectando directo a Tailscale Funnel', async () => {
    const axiosMod = await import('axios');
    const apiMod = await import('../../src/services/api');

    localStorage.setItem('isaac_pos_node_role', 'client');
    localStorage.setItem('isaac_pos_server_ip', '192.168.1.50');
    localStorage.setItem('isaac_pos_lan_server_ip', '192.168.1.50');
    localStorage.setItem('isaac_pos_remote_server_url', 'https://cliente-4g.tail9999.ts.net');
    localStorage.setItem('isaac_pos_paired_server_fingerprint', 'fp_tienda_4g');

    // Simular interfaz celular pura vía NetworkInformation API
    const origConn = Object.getOwnPropertyDescriptor(navigator, 'connection');
    Object.defineProperty(navigator, 'connection', {
      configurable: true,
      get: () => ({ type: 'cellular' })
    });

    const requestedUrls = [];
    const getSpy = vi.spyOn(axiosMod.default, 'get').mockImplementation(async (url) => {
      requestedUrls.push(String(url));
      if (String(url).startsWith('https://cliente-4g.tail9999.ts.net/hello')) {
        return {
          status: 200,
          data: { status: 'ready', dbReady: true, role: 'MASTER_CLOUD_HUB', serverFingerprint: 'fp_tienda_4g' }
        };
      }
      throw new Error('ECONNREFUSED');
    });

    try {
      const discovered = await apiMod.autoDiscoverServer();
      expect(discovered).toBe('https://cliente-4g.tail9999.ts.net');
      // No debe haber sondeado ninguna IP LAN 192.168.*
      expect(requestedUrls.some((u) => u.includes('192.168.'))).toBe(false);
      expect(getSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (origConn) Object.defineProperty(navigator, 'connection', origConn);
      else delete navigator.connection;
    }
  });
});
