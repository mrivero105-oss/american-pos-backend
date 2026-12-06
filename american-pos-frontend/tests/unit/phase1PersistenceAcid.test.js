import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
    getPlatform: () => 'android'
  },
  registerPlugin: () => window.__posNativeHardwarePlugin
}));

const setupFakeNativeSqlite = (overrides = {}) => {
  const storeRows = new Map(); // storeName -> Map(id -> { jsonPayload, status, searchText })
  const ensureStore = (name) => {
    if (!storeRows.has(name)) storeRows.set(name, new Map());
    return storeRows.get(name);
  };

  const plugin = {
    sqliteGetStats: vi.fn(async () => ({ engine: 'ANDROID_NATIVE_SQLITE_WAL', encryptedAtRest: true })),
    sqlitePut: vi.fn(async ({ storeName, recordId, jsonPayload, status, searchText }) => {
      ensureStore(storeName).set(String(recordId), { jsonPayload, status: status || '', searchText: searchText || '' });
      return { success: true };
    }),
    sqlitePutBatch: vi.fn(async ({ storeName, records }) => {
      const m = ensureStore(storeName);
      for (const r of records || []) {
        m.set(String(r.k), { jsonPayload: r.v, status: r.s || '', searchText: r.q || '' });
      }
      return { success: true };
    }),
    sqliteDelete: vi.fn(async ({ storeName, recordId }) => {
      ensureStore(storeName).delete(String(recordId));
      return { success: true };
    }),
    sqliteClear: vi.fn(async ({ storeName }) => {
      ensureStore(storeName).clear();
      return { success: true };
    }),
    sqliteGetAll: vi.fn(async ({ storeName }) => {
      const values = Array.from(ensureStore(storeName).values()).map((r) => r.jsonPayload);
      return { jsonArray: `[${values.join(',')}]`, count: values.length, decryptErrors: 0 };
    }),
    sqliteGetByStatus: vi.fn(async ({ storeName, status }) => {
      const values = Array.from(ensureStore(storeName).values())
        .filter((r) => r.status === status)
        .map((r) => r.jsonPayload);
      return { jsonArray: `[${values.join(',')}]`, count: values.length, decryptErrors: 0 };
    }),
    sqliteBatchTransaction: vi.fn(async ({ operations }) => {
      for (const op of operations || []) {
        const m = ensureStore(op.storeName);
        if (op.op === 'put') {
          m.set(String(op.recordId), {
            jsonPayload: op.jsonPayload,
            status: op.status || '',
            searchText: op.searchText || ''
          });
        } else if (op.op === 'delete') {
          m.delete(String(op.recordId));
        } else if (op.op === 'clear') {
          m.clear();
        }
      }
      return { success: true, executed: (operations || []).length };
    }),
    ...overrides
  };

  window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
  window.__posNativeHardwarePlugin = plugin;
  return { plugin, storeRows };
};

describe('Fase 1 — Persistencia Nativa ACID, Cero PII en search_text y Cero Pérdida de Datos', () => {
  beforeEach(() => {
    vi.resetModules();
    localStorage.clear();
    localStorage.setItem('isaac_pos_legacy_idb_to_sqlite_v1', 'true');
  });

  it('redacta PII de customers/suppliers en searchText y evita race condition en memoryMirror durante getAll en vuelo', async () => {
    let resolveSlowGetAll;
    const { plugin } = setupFakeNativeSqlite({
      sqliteGetAll: vi.fn(async ({ storeName }) => {
        if (storeName === 'customers') {
          return await new Promise((resolve) => {
            resolveSlowGetAll = () => resolve({
              jsonArray: JSON.stringify([{ id: 'c-old', name: 'Cliente Viejo', idDocument: 'V-11111111' }]),
              count: 1,
              decryptErrors: 0
            });
          });
        }
        return { jsonArray: '[]', count: 0, decryptErrors: 0 };
      })
    });

    const { db } = await import('../../src/services/db');

    // Disparar lectura lenta en vuelo
    const slowReadPromise = db.getAll('customers');
    await Promise.resolve();
    await Promise.resolve();

    // Escribir cliente nuevo mientras getAll está en vuelo
    await db.put('customers', { id: 'c-new', name: 'María Pérez', idDocument: 'V-22334455', phone: '04141234567' });

    // Confirmar cero PII en claro en searchText
    expect(plugin.sqlitePut).toHaveBeenCalledWith(expect.objectContaining({
      storeName: 'customers',
      recordId: 'c-new',
      searchText: ''
    }));

    // Resolver lectura lenta anterior: NO debe sobrescribir c-new con c-old
    if (resolveSlowGetAll) resolveSlowGetAll();
    const readResult = await slowReadPromise;
    expect(readResult.some((c) => c.id === 'c-new')).toBe(true);
    expect(readResult.some((c) => c.id === 'c-old')).toBe(false);
  });

  it('getOfflineProtectedSales recupera el 100% de ventas pending_sync y quarantined sin truncamiento', async () => {
    setupFakeNativeSqlite();
    const { db } = await import('../../src/services/db');

    await db.put('sales', { id: 'uuid-pending-1', status: 'pending_sync', total: 10 });
    await db.put('sales', { id: 'uuid-quarantined-1', status: 'quarantined', total: 25, quarantineReason: 'PRICE_MISMATCH' });
    await db.put('sales', { id: 'uuid-synced-1', status: 'synced', total: 50 });

    const protectedSales = await db.getOfflineProtectedSales();
    const ids = protectedSales.map((s) => s.id);
    expect(ids).toContain('uuid-pending-1');
    expect(ids).toContain('uuid-quarantined-1');
    expect(ids).not.toContain('uuid-synced-1');
  });

  it('runNativeBatchTransaction delega en sqliteBatchTransaction y emite isaac-sqlite-encrypt-error ante fail-closed', async () => {
    const { plugin } = setupFakeNativeSqlite();
    const { db } = await import('../../src/services/db');

    await db.runNativeBatchTransaction([
      { op: 'put', storeName: 'sales', item: { id: 's-1', status: 'synced', total: 12 } },
      { op: 'delete', storeName: 'syncQueue', id: 'q-1' }
    ]);
    expect(plugin.sqliteBatchTransaction).toHaveBeenCalledTimes(1);

    const encryptSpy = vi.fn();
    window.addEventListener('isaac-sqlite-encrypt-error', encryptSpy);
    plugin.sqliteBatchTransaction.mockRejectedValueOnce(new Error('SQLITE_KEYSTORE_UNAVAILABLE: KeyStore locked'));

    await expect(
      db.runNativeBatchTransaction([{ op: 'put', storeName: 'sales', item: { id: 's-fail', status: 'pending_sync', total: 5 } }])
    ).rejects.toThrow(/SQLITE_KEYSTORE_UNAVAILABLE/);
    expect(encryptSpy).toHaveBeenCalledTimes(1);
    window.removeEventListener('isaac-sqlite-encrypt-error', encryptSpy);
  });
});
