import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  reconcileTenantBoundaryOnOnlineLogin,
  resetLocalTenantWorkspace
} from '../../src/utils/mobileResilience';
import { setRuntimeCloudConfig, getRuntimeCloudConfig } from '../../src/config/supabaseConfig';
import { db as primaryDb } from '../../src/services/db';
import localDb from '../../src/db/localDb';
import secureMobileStorage from '../../src/utils/secureMobileStorage';
import { resetImageCacheRuntimeForTests } from '../../src/services/imageCache';

describe('Aislamiento multi-comercio en dispositivo reutilizado (v24.5.2)', () => {
  let cachesDeleteSpy;
  let originalCaches;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetImageCacheRuntimeForTests();
    cachesDeleteSpy = vi.fn().mockResolvedValue(true);
    originalCaches = window.caches;
    Object.defineProperty(window, 'caches', {
      configurable: true,
      writable: true,
      value: {
        delete: cachesDeleteSpy,
        open: vi.fn()
      }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(window, 'caches', {
      configurable: true,
      writable: true,
      value: originalCaches
    });
  });

  it('purga SQLite, CacheStorage de fotos, cajeros, verificadores y sesión cloud vieja al cambiar de serverFingerprint aunque ambos usen companyId=2', async () => {
    const clearPrimarySpy = vi.spyOn(primaryDb, 'clear').mockResolvedValue(true);
    vi.spyOn(primaryDb, 'getAll').mockResolvedValue([]);
    vi.spyOn(primaryDb, 'getByIndex').mockResolvedValue([]);
    const clearCloudSessionSpy = vi.spyOn(secureMobileStorage, 'clearCloudSession').mockImplementation(() => {});
    const removeTokenSpy = vi.spyOn(secureMobileStorage, 'removeToken').mockImplementation(() => {});
    if (localDb?.sales) {
      vi.spyOn(localDb.sales, 'where').mockReturnValue({
        equals: () => ({ count: vi.fn().mockResolvedValue(0) })
      });
    }

    // Estado previo: teléfono usado en la PC A (Bodega Propia, companyId=2)
    localStorage.setItem('isaac_pos_last_tenant_key', '2:global');
    localStorage.setItem('isaac_pos_last_server_scope', 'fp:server_fingerprint_AAA');
    localStorage.setItem('isaac_pos_cached_cashiers', JSON.stringify([{ username: 'mrivero105' }]));
    localStorage.setItem('isaac_pos_offline_verifiers', JSON.stringify({ mrivero105: 'hashA' }));
    localStorage.setItem('pos_business_info', JSON.stringify({ name: 'Bodega Sigfrido' }));

    // Ahora el teléfono apunta a la PC B del cliente (también companyId=2, pero fingerprint BBB)
    localStorage.setItem('isaac_pos_paired_server_fingerprint', 'server_fingerprint_BBB');
    setRuntimeCloudConfig(
      { configured: true, supabaseUrl: 'https://cliente-b.supabase.co', anonKey: 'anon-cliente-b' },
      'http://192.168.10.20:3005',
      'server_fingerprint_BBB'
    );

    const res = await reconcileTenantBoundaryOnOnlineLogin(
      { id: '2', companyId: '2', username: 'admin' },
      { isCloudLogin: false, serverOrigin: 'http://192.168.10.20:3005' }
    );

    expect(res.serverChanged).toBe(true);
    expect(res.companyChanged).toBe(false);
    expect(res.resetTriggered).toBe(true);

    // Purga física de CacheStorage de imágenes y tiendas SQLite
    expect(cachesDeleteSpy).toHaveBeenCalledWith('isaac-pos-img-v1');
    expect(clearPrimarySpy).toHaveBeenCalledWith('products');
    expect(clearPrimarySpy).toHaveBeenCalledWith('customers');
    expect(clearPrimarySpy).toHaveBeenCalledWith('imageCache');

    // Purga de metadatos, cajeros, verificadores offline y sesión cloud previa
    expect(localStorage.getItem('isaac_pos_cached_cashiers')).toBeNull();
    expect(localStorage.getItem('isaac_pos_offline_verifiers')).toBeNull();
    expect(localStorage.getItem('pos_business_info')).toBeNull();
    expect(clearCloudSessionSpy).toHaveBeenCalledTimes(1);

    // Conserva el token recién obtenido y la runtimeCloudConfig del NUEVO servidor B
    expect(removeTokenSpy).not.toHaveBeenCalled();
    expect(getRuntimeCloudConfig()?.supabaseUrl).toBe('https://cliente-b.supabase.co');
    expect(localStorage.getItem('isaac_pos_last_server_scope')).toBe('fp:server_fingerprint_BBB');
  });

  it('no dispara falso reseteo al actualizar a v24.5.2 en la misma PC ni al cambiar LAN <-> Tailscale Funnel del mismo serverFingerprint', async () => {
    const clearPrimarySpy = vi.spyOn(primaryDb, 'clear').mockResolvedValue(true);

    // 1. Primera ejecución tras OTA en misma PC (no existía isaac_pos_last_server_scope)
    localStorage.setItem('isaac_pos_last_tenant_key', '2:global');
    localStorage.setItem('isaac_pos_paired_server_fingerprint', 'server_fingerprint_AAA');

    const firstRes = await reconcileTenantBoundaryOnOnlineLogin(
      { id: '2', companyId: '2', username: 'mrivero105' },
      { serverOrigin: 'http://192.168.1.50:3005' }
    );
    expect(firstRes.resetTriggered).toBe(false);
    expect(clearPrimarySpy).not.toHaveBeenCalled();
    expect(cachesDeleteSpy).not.toHaveBeenCalled();
    expect(localStorage.getItem('isaac_pos_last_server_scope')).toBe('fp:server_fingerprint_AAA');

    // 2. Misma PC ahora entrando por Tailscale Funnel (mismo serverFingerprint)
    const secondRes = await reconcileTenantBoundaryOnOnlineLogin(
      { id: '2', companyId: '2', username: 'mrivero105' },
      { serverOrigin: 'https://mi-bodega.ts.net' }
    );
    expect(secondRes.serverChanged).toBe(false);
    expect(secondRes.resetTriggered).toBe(false);
    expect(clearPrimarySpy).not.toHaveBeenCalled();
    expect(cachesDeleteSpy).not.toHaveBeenCalled();
  });

  it('protege ventas offline pendientes al cambiar de comercio, purgando solo cachés no financieras + fotos y emitiendo alerta', async () => {
    const clearPrimarySpy = vi.spyOn(primaryDb, 'clear').mockResolvedValue(true);
    vi.spyOn(primaryDb, 'getAll').mockResolvedValue([{ id: 'q1', status: 'pending' }]);
    if (localDb?.sales) {
      vi.spyOn(localDb.sales, 'where').mockReturnValue({
        equals: () => ({ count: vi.fn().mockResolvedValue(1) })
      });
    }
    const eventSpy = vi.fn();
    window.addEventListener('isaac-tenant-pending-ops', eventSpy);

    localStorage.setItem('isaac_pos_last_tenant_key', '2:global');
    localStorage.setItem('isaac_pos_last_server_scope', 'fp:server_fingerprint_AAA');
    localStorage.setItem('isaac_pos_paired_server_fingerprint', 'server_fingerprint_BBB');
    localStorage.setItem('pos_business_info', JSON.stringify({ name: 'Tienda Vieja' }));

    const res = await reconcileTenantBoundaryOnOnlineLogin(
      { id: '2', companyId: '2', username: 'admin' },
      { serverOrigin: 'http://192.168.99.10:3005' }
    );

    window.removeEventListener('isaac-tenant-pending-ops', eventSpy);

    expect(res.serverChanged).toBe(true);
    expect(res.resetTriggered).toBe(true);
    // Purga fotos y catálogo, pero JAMÁS borra sales ni syncQueue
    expect(cachesDeleteSpy).toHaveBeenCalledWith('isaac-pos-img-v1');
    expect(clearPrimarySpy).toHaveBeenCalledWith('products');
    expect(clearPrimarySpy).not.toHaveBeenCalledWith('sales');
    expect(clearPrimarySpy).not.toHaveBeenCalledWith('syncQueue');
    expect(localStorage.getItem('pos_business_info')).toBeNull();
    expect(eventSpy).toHaveBeenCalledTimes(1);
    expect(eventSpy.mock.calls[0][0].detail.pendingCount).toBe(2);
  });

  it('resetLocalTenantWorkspace purga CacheStorage de fotos, perfil y sesión cloud por completo al desvincular', async () => {
    vi.spyOn(primaryDb, 'clear').mockResolvedValue(true);
    vi.spyOn(primaryDb, 'getAll').mockResolvedValue([]);
    if (localDb?.sales) {
      vi.spyOn(localDb.sales, 'where').mockReturnValue({
        equals: () => ({ count: vi.fn().mockResolvedValue(0) })
      });
    }
    const clearCloudSpy = vi.spyOn(secureMobileStorage, 'clearCloudSession').mockImplementation(() => {});
    const removeProfileSpy = vi.spyOn(secureMobileStorage, 'removeUserProfile').mockImplementation(() => {});

    const out = await resetLocalTenantWorkspace({ force: true });
    expect(out.cleared).toBe(true);
    expect(cachesDeleteSpy).toHaveBeenCalledWith('isaac-pos-img-v1');
    expect(clearCloudSpy).toHaveBeenCalledTimes(1);
    expect(removeProfileSpy).toHaveBeenCalledTimes(1);
  });
});
