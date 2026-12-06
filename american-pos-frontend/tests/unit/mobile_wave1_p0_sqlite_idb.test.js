import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Capacitor } from '@capacitor/core';

describe('Ola 1 P0-09 — SQLite Nativo Staging Atómico, Alertas de Descifrado y Web IDB Fail-Closed', () => {
  const originalIsNative = Capacitor.isNativePlatform;
  const originalIdb = globalThis.indexedDB;

  beforeEach(() => {
    vi.resetModules();
    delete window.__posNativeHardwarePlugin;
    Capacitor.isNativePlatform = originalIsNative;
    globalThis.indexedDB = originalIdb;
  });

  afterEach(() => {
    delete window.__posNativeHardwarePlugin;
    Capacitor.isNativePlatform = originalIsNative;
    globalThis.indexedDB = originalIdb;
    vi.restoreAllMocks();
  });

  it('usa tabla temporal __staging_ en SQLite nativo cuando replaceAllAtomic supera 300 filas y revierte staging ante fallo', async () => {
    const mockPlugin = {
      sqliteGetStats: vi.fn().mockResolvedValue({ engine: 'ANDROID_NATIVE_SQLITE_WAL' }),
      sqliteReplaceAllAtomic: vi.fn().mockResolvedValue({ success: true }),
      sqlitePutBatch: vi.fn().mockResolvedValue({ success: true }),
      sqliteCommitStagedReplace: vi.fn().mockResolvedValue({ success: true }),
      sqliteClear: vi.fn().mockResolvedValue({ success: true })
    };

    Capacitor.isNativePlatform = () => true;
    window.__posNativeHardwarePlugin = mockPlugin;

    const { db } = await import('../../src/services/db');
    const items = Array.from({ length: 350 }, (_, idx) => ({
      id: `prod-${idx + 1}`,
      name: `Producto ${idx + 1}`,
      price: 1.5
    }));

    await db.replaceAllAtomic('products', items);

    expect(mockPlugin.sqliteReplaceAllAtomic).toHaveBeenCalledTimes(1);
    const stagingStoreName = mockPlugin.sqliteReplaceAllAtomic.mock.calls[0][0].storeName;
    expect(stagingStoreName).toMatch(/^__staging_products_/);
    expect(mockPlugin.sqlitePutBatch).toHaveBeenCalledTimes(1);
    expect(mockPlugin.sqlitePutBatch.mock.calls[0][0].storeName).toBe(stagingStoreName);
    expect(mockPlugin.sqliteCommitStagedReplace).toHaveBeenCalledWith({
      storeName: 'products',
      stagingStoreName,
      expectedCount: 350
    });

    // Ante fallo en sqlitePutBatch intermedio debe limpiar staging sin promover ni mutar el espejo
    mockPlugin.sqliteReplaceAllAtomic.mockClear();
    mockPlugin.sqlitePutBatch.mockRejectedValueOnce(new Error('Disk I/O Error'));
    mockPlugin.sqliteCommitStagedReplace.mockClear();
    mockPlugin.sqliteClear.mockClear();

    await expect(db.replaceAllAtomic('products', items)).rejects.toThrow('Disk I/O Error');
    expect(mockPlugin.sqliteCommitStagedReplace).not.toHaveBeenCalled();
    expect(mockPlugin.sqliteClear).toHaveBeenCalledTimes(1);
    expect(mockPlugin.sqliteClear.mock.calls[0][0].storeName).toMatch(/^__staging_products_/);
  });

  it('emite isaac-sqlite-decrypt-error cuando SQLite reporta filas ilegibles por fallo de descifrado', async () => {
    const mockPlugin = {
      sqliteGetStats: vi.fn().mockResolvedValue({ engine: 'ANDROID_NATIVE_SQLITE_WAL' }),
      sqliteGetAll: vi.fn().mockResolvedValue({
        jsonArray: '[{"id":"s1","total":5}]',
        count: 1,
        decryptErrors: 2
      }),
      sqliteQueryPage: vi.fn().mockResolvedValue({
        jsonArray: '[]',
        count: 0,
        decryptErrors: 1,
        total: 1,
        limit: 10,
        offset: 0,
        hasMore: false
      })
    };

    Capacitor.isNativePlatform = () => true;
    window.__posNativeHardwarePlugin = mockPlugin;

    const events = [];
    const onDecryptErr = (evt) => events.push(evt.detail);
    window.addEventListener('isaac-sqlite-decrypt-error', onDecryptErr);

    const { db } = await import('../../src/services/db');
    const allSales = await db.getAll('sales');
    expect(allSales).toHaveLength(1);

    const pageRes = await db.queryPage('sales', { limit: 10, offset: 0 });
    expect(pageRes.decryptErrors).toBe(1);

    window.removeEventListener('isaac-sqlite-decrypt-error', onDecryptErr);
    expect(events).toHaveLength(2);
    expect(events[0]).toEqual({ storeName: 'sales', decryptErrors: 2 });
    expect(events[1]).toEqual({ storeName: 'sales', decryptErrors: 1 });
  });

  it('rechaza con STORAGE_UNAVAILABLE en stores críticos cuando IndexedDB falla al abrir (fail-closed)', async () => {
    Capacitor.isNativePlatform = () => false;
    globalThis.indexedDB = {
      open: vi.fn(() => {
        const req = {
          onupgradeneeded: null,
          onsuccess: null,
          onerror: null,
          error: new Error('IndexedDB bloqueado por cuota')
        };
        setTimeout(() => {
          if (typeof req.onerror === 'function') req.onerror();
        }, 0);
        return req;
      })
    };

    const { db } = await import('../../src/services/db');

    await expect(
      db.put('sales', { id: 'sale-fail-closed', total: 20, status: 'pending_sync' })
    ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });

    await expect(
      db.put('syncQueue', { id: 'sq-fail-closed', endpoint: '/sales', method: 'POST' })
    ).rejects.toMatchObject({ code: 'STORAGE_UNAVAILABLE' });
  });
});
