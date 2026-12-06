import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, waitFor, screen } from '@testing-library/react';

const { mockApiGet, mockApiPost } = vi.hoisted(() => ({
  mockApiGet: vi.fn(),
  mockApiPost: vi.fn()
}));

vi.mock('../../src/services/api', () => ({
  default: {
    get: mockApiGet,
    post: mockApiPost,
    defaults: { baseURL: 'http://192.168.1.2:3005' }
  },
  getBaseUrl: () => 'http://192.168.1.2:3005',
  getLoginTimeoutMs: () => 1800,
  isRemotePublicUrl: (u) => /^https:\/\//i.test(String(u || '')) && !/192\.168\.|10\.|127\.0\.0\.1|localhost/i.test(String(u || '')),
  checkServerHealth: vi.fn().mockResolvedValue(false)
}));

vi.mock('../../src/services/biometricService', () => ({
  default: {
    getEnrolledCredential: vi.fn().mockReturnValue({
      version: 2,
      keyAlias: 'isaac_bio_u1',
      userId: 'u-cloud-1',
      username: 'mrivero105',
      name: 'Manuel Rivero'
    }),
    verifyOfflineBiometricUnlock: vi.fn(),
    loginWithBiometrics: vi.fn()
  }
}));

import { AuthProvider } from '../../src/providers/AuthProvider';
import { useAuth } from '../../src/hooks/AuthContext';
import syncService from '../../src/services/syncService';
import cloudAuthAndDataService from '../../src/services/cloudAuthAndDataService';
import { setRuntimeCloudConfig, clearRuntimeCloudConfig } from '../../src/config/supabaseConfig';
import { db as primaryDb } from '../../src/services/db';
import secureMobileStorage from '../../src/utils/secureMobileStorage';
import { getImageCandidateUrls } from '../../src/utils/imageUtils';

function AuthHarness({ onReady }) {
  const auth = useAuth();
  onReady(auth);
  return <span data-testid="auth-user">{auth.user ? auth.user.username : 'anonymous'}</span>;
}

describe('Autonomía 24/7 Cloud (PC apagada) y blindaje offline', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    clearRuntimeCloudConfig();
    secureMobileStorage.clearSession();
    mockApiGet.mockReset();
    mockApiPost.mockReset();
    await primaryDb.clear('products').catch(() => {});
    await primaryDb.clear('sales').catch(() => {});
    await primaryDb.clear('customers').catch(() => {});
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('syncProducts preserva el catálogo local cuando todos los endpoints de la PC fallan por red (evita bug Todos 0)', async () => {
    await primaryDb.putAll('products', [
      { id: 'p-1', name: 'Harina PAN 1kg', price: 1.25, stockQuantity: 20, category: 'Víveres' },
      { id: 'p-2', name: 'Arroz Mary 1kg', price: 1.5, stockQuantity: 15, category: 'Víveres' }
    ]);

    mockApiGet.mockRejectedValue(new Error('Network Error'));

    const res = await syncService.syncProducts();
    expect(res.success).toBe(false);
    expect(res.preservedLocal).toBe(true);
    expect(res.count).toBe(2);

    const remaining = await primaryDb.getAll('products');
    expect(remaining).toHaveLength(2);
    expect(remaining.map((p) => p.id).sort()).toEqual(['p-1', 'p-2']);
  });

  it('AuthProvider autentica 24/7 vía Supabase Cloud cuando la PC está apagada, guarda verificador offline y sincroniza datos', async () => {
    localStorage.setItem('isaac_pos_license_activated', 'true');
    localStorage.setItem('isaac_pos_license_machine_id', 'TERM-CLOUD-1');
    setRuntimeCloudConfig({
      configured: true,
      supabaseUrl: 'https://demo-bodega.supabase.co',
      anonKey: 'anon-test-key',
      branchId: 'principal'
    });

    mockApiGet.mockRejectedValue(new Error('Network Error'));
    mockApiPost.mockRejectedValue(new Error('Network Error'));

    const syncedEvents = [];
    const onSynced = (e) => syncedEvents.push(e.detail);
    window.addEventListener('pos-data-synced', onSynced);

    globalThis.fetch = vi.fn(async (url) => {
      const urlStr = String(url);
      if (urlStr.includes('/functions/v1/pos-cloud-auth')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            mode: 'supabase_cloud',
            access_token: 'cloud_jwt_abc',
            refresh_token: 'cloud_refresh_xyz',
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: {
              id: 'u-cloud-1',
              username: 'mrivero105',
              name: 'Manuel Rivero',
              email: 'mrivero105@gmail.com',
              role: 'superadmin',
              companyId: '2',
              status: 'active',
              permissions: {}
            }
          })
        };
      }
      if (urlStr.includes('/rest/v1/cloud_productos')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([
            {
              id: 'cp-1',
              nombre: 'Café Fama de América 500g',
              codigo_barra: '759123456',
              categoria: 'Víveres',
              precio_venta: 4.5,
              stock_actual: 12,
              unidades_bulto: 10,
              precio_bulto: 42
            }
          ])
        };
      }
      if (urlStr.includes('/rest/v1/cloud_configuracion')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([
            { id: 'general', tasa_cambio: 52.5, nombre_negocio: 'Bodega Sigfrido', iva_porcentaje: 16, igtf_porcentaje: 3 }
          ])
        };
      }
      if (urlStr.includes('/rest/v1/cloud_ventas')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([
            { id: 'sale-cloud-1', numero_factura: 'F-001', cliente_nombre: 'Juan', total: 10.5, metodo_pago: 'PAGO_MOVIL', fecha_hora: new Date().toISOString(), items_detalle: [] }
          ])
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    });

    let authRef = null;
    render(
      <AuthProvider>
        <AuthHarness onReady={(ctx) => { authRef = ctx; }} />
      </AuthProvider>
    );
    await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous'));

    // Intentar iniciar sesión fuera del local (sin verificador local previo y con la PC apagada)
    const loginRes = await authRef.login('mrivero105', '12345', { preferOffline: true, tryOnlineFallback: true });
    expect(loginRes.success).toBe(true);
    expect(loginRes.isCloudMode).toBe(true);
    expect(localStorage.getItem('isaac_pos_offline_verifiers')).toBeTruthy();
    expect(secureMobileStorage.getCloudToken()).toBe('cloud_jwt_abc');

    await waitFor(async () => {
      const localProds = await primaryDb.getAll('products');
      expect(localProds.length).toBe(1);
      expect(localProds[0].name).toBe('Café Fama de América 500g');
      expect(localProds[0].unitsPerBulk).toBe(10);
    });

    expect(syncedEvents.some((ev) => ev?.source === 'supabase_cloud')).toBe(true);
    window.removeEventListener('pos-data-synced', onSynced);
  });

  it('resolveOfflineLogin no consume intentos cuando nunca hubo contraseña guardada localmente (solo login previo por huella)', async () => {
    localStorage.setItem('isaac_pos_license_activated', 'true');
    localStorage.setItem('isaac_pos_license_machine_id', 'TERM-BIO-ONLY');
    localStorage.setItem('isaac_pos_last_online_auth_at', String(Date.now()));
    secureMobileStorage.setUserProfile({
      id: 'u-cloud-1',
      username: 'mrivero105',
      name: 'Manuel Rivero',
      role: 'superadmin',
      companyId: '2',
      status: 'active'
    });

    mockApiGet.mockRejectedValue(new Error('Network Error'));
    mockApiPost.mockRejectedValue(new Error('Network Error'));

    let authRef = null;
    render(
      <AuthProvider>
        <AuthHarness onReady={(ctx) => { authRef = ctx; }} />
      </AuthProvider>
    );
    await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous'));

    // Simular dispositivo móvil Android donde el perfil de huella permanece en caché tras cerrar sesión
    secureMobileStorage.setUserProfile({
      id: 'u-cloud-1',
      username: 'mrivero105',
      name: 'Manuel Rivero',
      role: 'superadmin',
      companyId: '2',
      status: 'active'
    });

    const res = await authRef.login('mrivero105', '12345', { preferOffline: true });
    expect(res.success).toBe(false);
    expect(res.reasonCode).toBe('no_local_verifier');
    expect(res.message).toMatch(/aún no has guardado tu clave/i);
    // Verificar que no consumió intentos del bloqueo offline
    expect(localStorage.getItem('isaac_pos_offline_login_attempts')).toBeNull();
  });

  it('reconcileTenantBoundaryOnOnlineLogin normaliza default -> 2 sin borrar productos ni verificadores del mismo comercio', async () => {
    localStorage.setItem('isaac_pos_license_activated', 'true');
    localStorage.setItem('isaac_pos_license_machine_id', 'TERM-TENANT-1');
    localStorage.setItem('companyId', 'default');
    await primaryDb.putAll('products', [{ id: 'keep-1', name: 'Producto Existente', price: 2, stockQuantity: 5 }]);

    mockApiGet.mockResolvedValue({ data: { activated: true, machineId: 'TERM-TENANT-1' } });
    mockApiPost.mockResolvedValue({
      data: {
        success: true,
        token: 'jwt_pc_1',
        user: { id: 'u-cloud-1', username: 'mrivero105', name: 'Manuel', role: 'superadmin', companyId: '2' }
      }
    });

    let authRef = null;
    render(
      <AuthProvider>
        <AuthHarness onReady={(ctx) => { authRef = ctx; }} />
      </AuthProvider>
    );
    await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous'));

    const res = await authRef.login('mrivero105', 'ClavePC#2026');
    expect(res.success).toBe(true);

    const remaining = await primaryDb.getAll('products');
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe('keep-1');
  });

  it('syncFromSupabaseCloud preserva ventas locales pending_sync al fusionar ventas de la nube', async () => {
    setRuntimeCloudConfig({
      configured: true,
      supabaseUrl: 'https://demo-bodega.supabase.co',
      anonKey: 'anon-test-key',
      branchId: 'principal'
    });
    secureMobileStorage.setCloudSession({
      accessToken: 'cloud_jwt_valid',
      expiresAt: Date.now() + 3600 * 1000
    });

    await primaryDb.put('sales', {
      id: 'off_sale_999',
      total: 15,
      status: 'pending_sync',
      isOffline: true,
      createdAt: new Date().toISOString()
    });

    globalThis.fetch = vi.fn(async (url) => {
      const s = String(url);
      if (s.includes('/rest/v1/cloud_ventas')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([
            { id: 'pc_sale_1', numero_factura: '0001', total: 22, metodo_pago: 'EFECTIVO', fecha_hora: new Date().toISOString(), items_detalle: [] }
          ])
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    });

    const syncRes = await syncService.syncFromSupabaseCloud({ force: true });
    expect(syncRes.success).toBe(true);

    const allSales = await primaryDb.getAll('sales');
    const ids = allSales.map((x) => x.id);
    expect(ids).toContain('off_sale_999');
    expect(ids).toContain('pc_sale_1');
    expect(cloudAuthAndDataService.hasActiveCloudSession()).toBe(true);
  });

  it('getImageCandidateUrls omite la IP LAN privada en móvil cuando opera en Modo Nube u Offline sin PC', () => {
    setRuntimeCloudConfig({
      configured: true,
      supabaseUrl: 'https://demo-bodega.supabase.co',
      anonKey: 'anon-test-key',
      branchId: 'principal'
    });
    const prevCapacitor = window.Capacitor;
    window.Capacitor = { isNativePlatform: () => true };

    try {
      localStorage.setItem('isaac_pos_is_cloud_mode', 'true');
      const relCandidates = getImageCandidateUrls('product_images/aceite.jpg');
      expect(relCandidates).toEqual([
        'https://demo-bodega.supabase.co/storage/v1/object/public/product-images/aceite.jpg'
      ]);

      const lanCandidates = getImageCandidateUrls('http://192.168.1.2:3005/product_images/harina.jpg');
      expect(lanCandidates).toEqual([
        'https://demo-bodega.supabase.co/storage/v1/object/public/product-images/harina.jpg'
      ]);

      // En modo offline sin token de PC también salta la IP LAN muerta
      localStorage.removeItem('isaac_pos_is_cloud_mode');
      localStorage.setItem('isaac_pos_is_offline_mode', 'true');
      sessionStorage.removeItem('auth_token');
      const offlineCandidates = getImageCandidateUrls('product_images/arroz.jpg');
      expect(offlineCandidates).toEqual([
        'https://demo-bodega.supabase.co/storage/v1/object/public/product-images/arroz.jpg'
      ]);
    } finally {
      window.Capacitor = prevCapacitor;
    }
  });

  it('isCloudOnlyMode detecta operación sin PC y syncFromSupabaseCloud emite fase catalog con products en memoria', async () => {
    setRuntimeCloudConfig({
      configured: true,
      supabaseUrl: 'https://demo-bodega.supabase.co',
      anonKey: 'anon-test-key',
      branchId: 'principal'
    });
    secureMobileStorage.setCloudSession({
      accessToken: 'cloud_jwt_fast',
      expiresAt: Date.now() + 3600 * 1000
    });

    localStorage.setItem('isaac_pos_is_cloud_mode', 'true');
    expect(cloudAuthAndDataService.isCloudOnlyMode()).toBe(true);

    localStorage.removeItem('isaac_pos_is_cloud_mode');
    sessionStorage.setItem('auth_token', 'pc_jwt_active');
    expect(cloudAuthAndDataService.isCloudOnlyMode()).toBe(false);

    sessionStorage.removeItem('auth_token');
    localStorage.setItem('isaac_pos_is_offline_mode', 'true');
    expect(cloudAuthAndDataService.isCloudOnlyMode()).toBe(true);

    const events = [];
    const listener = (e) => events.push(e.detail);
    window.addEventListener('pos-data-synced', listener);

    globalThis.fetch = vi.fn(async (url) => {
      const s = String(url);
      if (s.includes('/rest/v1/cloud_productos')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([
            {
              id: 'fast-p1',
              nombre: 'Azúcar Montalbán 1kg',
              categoria: 'Víveres',
              precio_venta: 1.6,
              stock_actual: 40,
              imagen_url: 'azucar.jpg'
            }
          ])
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    });

    try {
      const res = await syncService.syncFromSupabaseCloud({ force: true });
      expect(res.success).toBe(true);
      const catalogEvt = events.find((ev) => ev?.source === 'supabase_cloud' && ev?.phase === 'catalog');
      expect(catalogEvt).toBeTruthy();
      expect(Array.isArray(catalogEvt.products)).toBe(true);
      expect(catalogEvt.products[0].id).toBe('fast-p1');
      expect(catalogEvt.products[0].name).toBe('Azúcar Montalbán 1kg');
    } finally {
      window.removeEventListener('pos-data-synced', listener);
    }
  });

  it('en esquema v1 (sin cloudToken de pos-cloud-auth) permite leer catálogo/clientes/ventas cuando el usuario está autenticado localmente y bloquea si no hay sesión', async () => {
    setRuntimeCloudConfig({
      configured: true,
      supabaseUrl: 'https://demo-bodega.supabase.co',
      anonKey: 'anon-v1-key',
      branchId: 'principal'
    });
    secureMobileStorage.clearCloudSession();
    secureMobileStorage.setSessionActive(false);

    // Sin sesión local ni cloudToken: no debe leer de Supabase
    expect(cloudAuthAndDataService.canReadFromSupabaseCloud()).toBe(false);
    expect(cloudAuthAndDataService.isCloudOnlyMode()).toBe(false);
    const blockedRes = await cloudAuthAndDataService.fetchCloudCatalog();
    expect(blockedRes.ok).toBe(false);

    // Con sesión local autenticada (ej. Huella hardware offline) y sin token PC: activa Fast-Path nube y lee esquema v1
    secureMobileStorage.setSessionActive(true);
    localStorage.setItem('isaac_pos_is_offline_mode', 'true');
    sessionStorage.removeItem('auth_token');
    expect(cloudAuthAndDataService.canReadFromSupabaseCloud()).toBe(true);
    expect(cloudAuthAndDataService.isCloudOnlyMode()).toBe(true);

    globalThis.fetch = vi.fn(async (url, opts) => {
      const s = String(url);
      expect(opts?.headers?.apikey).toBe('anon-v1-key');
      if (s.includes('/rest/v1/cloud_productos')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([
            { id: 'v1-p1', nombre: 'Harina PAN 1kg', categoria: 'Víveres', precio_venta: 1.35, stock_actual: 25 }
          ])
        };
      }
      if (s.includes('/rest/v1/cloud_clientes')) {
        return {
          ok: true,
          status: 200,
          json: async () => ([{ id: 'v1-c1', nombre: 'María López', identificacion: 'V-123456' }])
        };
      }
      return { ok: true, status: 200, json: async () => [] };
    });

    const syncRes = await syncService.syncFromSupabaseCloud({ force: true });
    expect(syncRes.success).toBe(true);
    expect(syncRes.products).toHaveLength(1);
    expect(syncRes.products[0].name).toBe('Harina PAN 1kg');
    expect(syncRes.customers).toHaveLength(1);
  });

  it('db.js deduplica llamadas concurrentes a getAll y preserva off_prod_* con sqliteQueryPage sin escanear todo el catálogo', async () => {
    vi.resetModules();
    let resolveGetAll;
    const fakeNativePlugin = {
      sqliteGetStats: vi.fn().mockResolvedValue({ engine: 'ANDROID_NATIVE_SQLITE_WAL' }),
      sqliteGetAll: vi.fn().mockImplementation(() => new Promise((resolve) => {
        resolveGetAll = () => resolve({
          jsonArray: JSON.stringify([{ id: 'p1', name: 'Café', price: 3 }]),
          count: 1,
          decryptErrors: 0
        });
      })),
      sqliteQueryPage: vi.fn().mockImplementation(async ({ query, status }) => {
        const items = query === 'off_prod_'
          ? [{ id: 'off_prod_77', name: 'Producto Offline Local', status: 'pending_sync' }]
          : (status === 'pending_sync' ? [{ id: 'off_prod_77', name: 'Producto Offline Local', status: 'pending_sync' }] : []);
        return { jsonArray: JSON.stringify(items), count: items.length, total: items.length, limit: 200, offset: 0, hasMore: false };
      })
    };

    const prevPlugin = window.__posNativeHardwarePlugin;
    window.__posNativeHardwarePlugin = fakeNativePlugin;
    vi.doMock('@capacitor/core', () => ({
      Capacitor: { isNativePlatform: () => true },
      registerPlugin: () => fakeNativePlugin
    }));

    try {
      const { db: nativeDb } = await import('../../src/services/db');
      // 1. getOfflinePendingRecords debe usar sqliteQueryPage y NUNCA sqliteGetAll
      const pending = await nativeDb.getOfflinePendingRecords('products');
      expect(pending).toHaveLength(1);
      expect(pending[0].id).toBe('off_prod_77');
      expect(fakeNativePlugin.sqliteGetAll).not.toHaveBeenCalled();

      // 2. 3 llamadas concurrentes a getAll('products') deben deduplicarse en 1 sola llamada nativa
      const p1 = nativeDb.getAll('products');
      const p2 = nativeDb.getAll('products');
      const p3 = nativeDb.getAll('products');
      await waitFor(() => expect(typeof resolveGetAll).toBe('function'));
      resolveGetAll();
      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1).toHaveLength(1);
      expect(r2).toHaveLength(1);
      expect(r3).toHaveLength(1);
      expect(fakeNativePlugin.sqliteGetAll).toHaveBeenCalledTimes(1);
    } finally {
      window.__posNativeHardwarePlugin = prevPlugin;
      vi.doUnmock('@capacitor/core');
      vi.resetModules();
    }
  });

  it('replaceAllAtomic serializa escrituras concurrentes de 908 productos evitando pérdida de chunks (regresión Todos 8)', async () => {
    vi.resetModules();
    const stores = new Map();
    const callTrace = [];
    const expectedCountsSeen = [];

    const fakeNativePlugin = {
      sqliteGetStats: vi.fn().mockResolvedValue({ engine: 'ANDROID_NATIVE_SQLITE_WAL' }),
      sqliteReplaceAllAtomic: vi.fn().mockImplementation(async ({ storeName, records }) => {
        callTrace.push(`replace:${storeName}:${records.length}`);
        await new Promise((r) => setTimeout(r, 5));
        const map = new Map();
        records.forEach((rec) => map.set(rec.k, JSON.parse(rec.v)));
        stores.set(storeName, map);
        return { success: true, count: records.length };
      }),
      sqlitePutBatch: vi.fn().mockImplementation(async ({ storeName, records }) => {
        callTrace.push(`batch:${storeName}:${records.length}`);
        await new Promise((r) => setTimeout(r, 5));
        const map = stores.get(storeName) || new Map();
        records.forEach((rec) => map.set(rec.k, JSON.parse(rec.v)));
        stores.set(storeName, map);
        return { success: true, count: records.length };
      }),
      sqliteCommitStagedReplace: vi.fn().mockImplementation(async ({ storeName, stagingStoreName, expectedCount }) => {
        callTrace.push(`commit:${stagingStoreName}`);
        expectedCountsSeen.push(expectedCount);
        const staged = stores.get(stagingStoreName) || new Map();
        if (expectedCount && staged.size < expectedCount) {
          throw new Error(`Staging incompleto: esperados ${expectedCount}, presentes ${staged.size}`);
        }
        stores.set(storeName, new Map(staged));
        // Simular incluso limpieza agresiva del prefijo __staging_products_ (como ocurría antes del fix nativo)
        for (const key of Array.from(stores.keys())) {
          if (key.startsWith(`__staging_${storeName}_`)) {
            stores.delete(key);
          }
        }
        return { success: true, count: staged.size };
      }),
      sqliteGetAll: vi.fn().mockImplementation(async ({ storeName }) => {
        const list = Array.from((stores.get(storeName) || new Map()).values());
        return { jsonArray: JSON.stringify(list), count: list.length, decryptErrors: 0 };
      })
    };

    const prevPlugin = window.__posNativeHardwarePlugin;
    window.__posNativeHardwarePlugin = fakeNativePlugin;
    vi.doMock('@capacitor/core', () => ({
      Capacitor: { isNativePlatform: () => true },
      registerPlugin: () => fakeNativePlugin
    }));

    try {
      const { db: nativeDb } = await import('../../src/services/db');
      const catalog908 = Array.from({ length: 908 }, (_, idx) => ({
        id: `p_${idx + 1}`,
        name: `Producto ${idx + 1}`,
        price: 1.5
      }));

      // Lanzar dos replaceAllAtomic concurrentes (simulando autoSyncOnLogin + loadProducts simultáneos)
      await Promise.all([
        nativeDb.replaceAllAtomic('products', catalog908, 'id'),
        nativeDb.replaceAllAtomic('products', catalog908, 'id')
      ]);

      expect(expectedCountsSeen).toEqual([908, 908]);
      const finalRows = await nativeDb.getAll('products');
      expect(finalRows).toHaveLength(908);
      // Confirmar que el primer commit ocurrió ANTES de que iniciara el segundo staging (cero intercalado)
      const firstCommitIdx = callTrace.findIndex((t) => t.startsWith('commit:'));
      expect(firstCommitIdx).toBe(4); // 1 replace (300) + 3 batches (300,300,8) + 1 commit = índice 4
    } finally {
      window.__posNativeHardwarePlugin = prevPlugin;
      vi.doUnmock('@capacitor/core');
      vi.resetModules();
    }
  });
});
