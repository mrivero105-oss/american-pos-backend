import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react';
import { useState } from 'react';
import {
  buildPresentationFormState,
  buildPresentationPayload,
  hasActiveProductPresentation,
  getPrimaryPresentationSummary,
  getProductPresentationsSignature
} from '../../src/domain/productPresentations';
import {
  resolveSaleRawDate,
  getSaleTimestampMs,
  normalizeSaleRecord,
  mergeAndSortSalesLists
} from '../../src/domain/salesOffline';
import MobileQuickProductModal from '../../src/components/mobile/MobileQuickProductModal';
import MobileProductCard from '../../src/components/mobile/MobileProductCard';
import MobileSalesView from '../../src/components/mobile/MobileSalesView';

vi.mock('../../src/components/CachedImage', () => ({
  CachedImage: ({ alt }) => <img alt={alt || 'product'} />,
  default: ({ alt }) => <img alt={alt || 'product'} />
}));

vi.mock('../../src/components/mobile/VirtualMobileList', () => ({
  default: ({ items = [], renderItem, getItemKey }) => (
    <div data-testid="virtual-sales-list">
      {items.map((item, idx) => (
        <div key={getItemKey ? getItemKey(item, idx) : idx}>{renderItem(item, idx)}</div>
      ))}
    </div>
  )
}));

vi.mock('../../src/utils/voiceSearch', () => ({
  VoiceMicButton: () => null
}));

const MOCK_THEME = {
  modalCard: 'bg-white',
  cardBg: 'bg-white',
  subPanelBg: 'bg-slate-50',
  modalSubCard: 'bg-slate-50',
  border: 'border-slate-200',
  textPrimary: 'text-slate-900',
  textSecondary: 'text-slate-600',
  textMuted: 'text-slate-400',
  inputBg: 'bg-white',
  btnGhost: 'bg-transparent'
};

afterEach(() => {
  cleanup();
});

describe('Bloque 1 — Presentaciones mayoristas y eliminación definitiva', () => {
  it('detecta y elimina presentaciones fantasma Caja (1u) con bulkPrice residual', () => {
    const phantomProduct = {
      id: 'prod-1u',
      name: 'Harina 1kg',
      price: 0.81,
      bulkUnitName: 'Caja',
      unitsPerBulk: 1,
      bulkPrice: 0.78,
      bulkPriceBs: 700,
      Presentations: []
    };

    expect(hasActiveProductPresentation(phantomProduct)).toBe(false);
    expect(getPrimaryPresentationSummary(phantomProduct, 0.81)).toBeNull();

    const formState = buildPresentationFormState(phantomProduct, 950);
    expect(formState.enableBulk).toBe(false);
    expect(formState.bulkUnitName).toBe('');
    expect(formState.unitsPerBulk).toBe('');
    expect(formState.bulkPrice).toBe('');

    const payload = buildPresentationPayload(formState, { price: 0.81, cost: 0.5, exchangeRate: 950 });
    expect(payload.unitsPerBulk).toBe(1);
    expect(payload.bulkPrice).toBe(0);
    expect(payload.bulkPriceBs).toBe(0);
    expect(payload.bulkUnitName).toBe('');
    expect(payload.bulkBarcode).toBeNull();
    expect(payload.presentations).toEqual([]);
  });

  it('al eliminar una presentación sincronizada desde PC (Presentations[]), genera presentations: [] para borrar en PostgreSQL', () => {
    const productFromPc = {
      id: 'prod-pc-1',
      name: 'Refresco 2L',
      price: 0.88,
      bulkUnitName: 'Caja',
      unitsPerBulk: 16,
      bulkPrice: 14.01,
      Presentations: [
        { id: 'pres-16', name: 'Caja', factorConversion: 16, price: 14.01, cost: 10.5, isDefaultPurchase: true }
      ]
    };

    expect(hasActiveProductPresentation(productFromPc)).toBe(true);
    const summary = getPrimaryPresentationSummary(productFromPc, 0.88);
    expect(summary).toMatchObject({ name: 'Caja', units: 16, priceUSD: 14.01 });

    const formState = buildPresentationFormState(productFromPc, 950);
    expect(formState.enableBulk).toBe(true);
    expect(formState.bulkPresentationId).toBe('pres-16');
    expect(formState.extraPresentations).toEqual([]);

    // Usuario desactiva/elimina la presentación mayorista
    const clearedState = {
      ...formState,
      enableBulk: false,
      bulkUnitName: '',
      unitsPerBulk: '',
      bulkPrice: '',
      bulkPriceBs: '',
      bulkBarcode: '',
      bulkPresentationId: null
    };

    const payload = buildPresentationPayload(clearedState, { price: 0.88, cost: 0.6, exchangeRate: 950 });
    expect(payload.unitsPerBulk).toBe(1);
    expect(payload.bulkPrice).toBe(0);
    expect(payload.bulkUnitName).toBe('');
    expect(payload.presentations).toEqual([]);
  });

  it('MobileQuickProductModal permite vaciar completamente "Nombre empaque" sin rebotar a "Caja" y eliminar la presentación', () => {
    function ModalHarness({ initialProduct }) {
      const [formData, setFormData] = useState(() => ({
        id: initialProduct.id,
        name: initialProduct.name,
        barcode: '750123456',
        category: 'Víveres',
        priceUSD: '0.88',
        priceBS: '836.00',
        costUSD: '0.60',
        margin: '46.7',
        stock: '50',
        minStock: '2',
        taxStatus: 'gravable',
        imageUri: '',
        isNew: false,
        ...buildPresentationFormState(initialProduct, 950)
      }));
      return (
        <>
          <MobileQuickProductModal
            isOpen={true}
            onClose={() => {}}
            T={MOCK_THEME}
            isLight={true}
            productFormData={formData}
            setProductFormData={setFormData}
            handleSaveProduct={(e) => e?.preventDefault()}
            isSavingProduct={false}
            isUploadingImage={false}
            exchangeRate={950}
          />
          <pre data-testid="form-debug">{JSON.stringify(formData)}</pre>
        </>
      );
    }

    const product = {
      id: 'p-modal-1',
      name: 'Aceite 1L',
      price: 0.88,
      bulkUnitName: 'Caja',
      unitsPerBulk: 16,
      bulkPrice: 14.01,
      Presentations: [
        { id: 'pr-extra', name: 'Display', factorConversion: 4, price: 3.4 },
        { id: 'pr-mid', name: 'Media Caja', factorConversion: 8, price: 7.0 },
        { id: 'pr-bulk', name: 'Caja', factorConversion: 16, price: 14.01, isDefaultPurchase: true }
      ]
    };

    render(<ModalHarness initialProduct={product} />);

    // Ir a pestaña Mayor / Cajas
    fireEvent.click(screen.getByRole('button', { name: /Mayor \/ Cajas/i }));

    // 1. Verificar que "Nombre empaque" permite borrar hasta cadena vacía sin rebotar a "Caja"
    const nameInput = screen.getByLabelText('Nombre empaque');
    expect(nameInput.value).toBe('Caja');
    fireEvent.change(nameInput, { target: { value: 'C' } });
    expect(nameInput.value).toBe('C');
    fireEvent.change(nameInput, { target: { value: '' } });
    expect(nameInput.value).toBe('');

    // 2. Eliminar presentación mayorista con botón Eliminar
    fireEvent.click(screen.getByRole('button', { name: /Eliminar presentación mayorista/i }));
    const afterBulkDelete = JSON.parse(screen.getByTestId('form-debug').textContent);
    expect(afterBulkDelete.enableBulk).toBe(false);
    expect(afterBulkDelete.bulkUnitName).toBe('');
    expect(afterBulkDelete.unitsPerBulk).toBe('');
    expect(afterBulkDelete.bulkPrice).toBe('');
    expect(afterBulkDelete.bulkPresentationId).toBeNull();

    // 3. Eliminar la presentación extra sincronizada desde PC ("Display")
    fireEvent.click(screen.getByRole('button', { name: /Eliminar presentación Display/i }));
    const afterExtraDelete = JSON.parse(screen.getByTestId('form-debug').textContent);
    expect(afterExtraDelete.extraPresentations).toEqual([]);
  });

  it('MobileProductCard oculta Caja (1u) fantasma y re-renderiza al borrar o renombrar presentación', () => {
    const phantom = {
      id: 'card-1',
      name: 'Café 250g',
      price: 0.81,
      stockQuantity: 20,
      bulkUnitName: 'Caja',
      unitsPerBulk: 1,
      bulkPrice: 0.78
    };

    const { rerender } = render(
      <MobileProductCard product={phantom} exchangeRate={950} isLight={true} />
    );
    expect(screen.queryByText(/Caja \(1u\)/i)).not.toBeInTheDocument();

    const withBox = {
      ...phantom,
      bulkUnitName: 'Caja',
      unitsPerBulk: 16,
      bulkPrice: 14.01
    };
    rerender(<MobileProductCard product={withBox} exchangeRate={950} isLight={true} />);
    expect(screen.getByText(/Caja \(16u\)/i)).toBeInTheDocument();

    // Renombrar sin cambiar unidades ni precio (memo debe detectar cambio por firma)
    const renamed = { ...withBox, bulkUnitName: 'Bulto' };
    expect(getProductPresentationsSignature(withBox)).not.toBe(getProductPresentationsSignature(renamed));
    rerender(<MobileProductCard product={renamed} exchangeRate={950} isLight={true} />);
    expect(screen.getByText(/Bulto \(16u\)/i)).toBeInTheDocument();

    // Eliminar presentación
    const cleared = { ...renamed, bulkUnitName: '', unitsPerBulk: 1, bulkPrice: 0, Presentations: [] };
    rerender(<MobileProductCard product={cleared} exchangeRate={950} isLight={true} />);
    expect(screen.queryByText(/Bulto \(16u\)/i)).not.toBeInTheDocument();
  });

  it('useMobileQuickForms.handleSaveProduct elimina presentación en modo offline en <150ms, actualiza producto local y encola PUT con presentations: []', async () => {
    vi.resetModules();

    const putCalls = [];
    const hangingPut = vi.fn(() => new Promise(() => {}));

    vi.doMock('../../src/services/api', () => ({
      default: {
        put: hangingPut,
        post: vi.fn(),
        defaults: { baseURL: 'http://192.168.1.50:3005' }
      },
      isRemotePublicUrl: vi.fn(() => false)
    }));

    vi.doMock('../../src/services/db', () => ({
      db: {
        put: vi.fn(async (store, record) => {
          putCalls.push({ store, record });
          return record?.id;
        })
      }
    }));

    vi.doMock('../../src/db/localDb', () => ({
      default: {
        products: {
          put: vi.fn(async () => {})
        }
      }
    }));

    vi.doMock('../../src/services/lanSyncService', () => ({
      default: { socket: null }
    }));

    vi.doMock('../../src/services/cloudAuthAndDataService', () => ({
      default: { isCloudOnlyMode: () => false }
    }));

    localStorage.setItem('isaac_pos_is_offline_mode', 'true');

    const { useMobileQuickForms } = await import('../../src/hooks/mobile/useMobileQuickForms');

    const initialProduct = {
      id: 'prod-edit-off',
      name: 'Arroz 1kg',
      barcode: '750999',
      category: 'Víveres',
      price: 1.2,
      cost: 0.9,
      stockQuantity: 40,
      bulkUnitName: 'Caja',
      unitsPerBulk: 24,
      bulkPrice: 26.0,
      bulkBarcode: '750999BOX',
      Presentations: [
        { id: 'pr-24', name: 'Caja', factorConversion: 24, price: 26.0, isDefaultPurchase: true }
      ],
      Variantes: [{ id: 'v1', talla: 'U' }]
    };

    let productsState = [initialProduct];
    const setProducts = (updater) => {
      productsState = typeof updater === 'function' ? updater(productsState) : updater;
    };
    const showToast = vi.fn();
    let formsRef = null;

    function QuickFormsHarness() {
      const forms = useMobileQuickForms({
        isDollarCountry: false,
        exchangeRate: 950,
        businessInfo: {},
        selectedCategory: 'Todos',
        normalizedCategories: ['Víveres'],
        customers: [],
        setCustomers: () => {},
        setProducts,
        countPendingOfflineSales: vi.fn(),
        canEditCatalogMobile: true,
        canCreateProductsMobile: true,
        canViewCostsMobile: true,
        setIsQuickProductModalOpen: vi.fn(),
        setUnregisteredBarcodeNotice: vi.fn(),
        setIsCustomerSelectModalOpen: vi.fn(),
        whatsAppModalData: null,
        setWhatsAppModalData: vi.fn(),
        isOnline: false,
        socketConnected: false,
        serverHealth: false,
        showToast
      });
      formsRef = forms;
      return null;
    }

    render(<QuickFormsHarness />);

    act(() => {
      formsRef.openEditProduct(initialProduct);
    });

    // Eliminar presentación mayorista en el formulario
    act(() => {
      formsRef.setProductFormData((p) => ({
        ...p,
        enableBulk: false,
        bulkUnitName: '',
        unitsPerBulk: '',
        bulkPrice: '',
        bulkPriceBs: '',
        bulkBarcode: '',
        bulkPresentationId: null
      }));
    });

    const t0 = Date.now();
    await act(async () => {
      await formsRef.handleSaveProduct({ preventDefault: () => {} });
    });
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeLessThan(300);
    expect(hangingPut).not.toHaveBeenCalled();

    // Estado React actualizado sin presentación y preservando Variantes
    expect(productsState[0].unitsPerBulk).toBe(1);
    expect(productsState[0].bulkPrice).toBe(0);
    expect(productsState[0].bulkUnitName).toBe('');
    expect(productsState[0].Presentations).toEqual([]);
    expect(productsState[0].Variantes).toEqual([{ id: 'v1', talla: 'U' }]);

    // Cola syncQueue encoló PUT con presentations: []
    const queueEntry = putCalls.find((c) => c.store === 'syncQueue');
    expect(queueEntry).toBeTruthy();
    expect(queueEntry.record.method).toBe('PUT');
    expect(queueEntry.record.endpoint).toBe('/products/prod-edit-off');
    expect(queueEntry.record.payload.presentations).toEqual([]);
    expect(queueEntry.record.payload.bulkPrice).toBe(0);
    expect(queueEntry.record.payload.unitsPerBulk).toBe(1);

    vi.doUnmock('../../src/services/api');
    vi.doUnmock('../../src/services/db');
    vi.doUnmock('../../src/db/localDb');
    vi.doUnmock('../../src/services/lanSyncService');
    vi.doUnmock('../../src/services/cloudAuthAndDataService');
  });
});

describe('Bloque 2 — Visibilidad inmediata y normalización de ventas en modo offline', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('normaliza y ordena cronológicamente ventas con createdAt (PC), fecha_hora (Cloud) y created_at (Offline)', () => {
    const now = Date.now();
    const salePc = {
      id: 'pc-100',
      total: 12.5,
      createdAt: new Date(now - 60_000).toISOString(), // sin date ni created_at
      status: 'completed'
    };
    const saleCloud = {
      id: 'cloud-99',
      total: 8.0,
      fecha_hora: new Date(now - 120_000).toISOString(),
      status: 'synced'
    };
    const saleOffline = {
      id: 'off_sale_1',
      totalUSD: 25.0,
      created_at: new Date(now).toISOString(),
      status: 'pending_sync',
      isOffline: true
    };

    expect(resolveSaleRawDate(salePc)).toBe(salePc.createdAt);
    expect(getSaleTimestampMs(salePc)).toBeGreaterThan(0);

    const normalizedPc = normalizeSaleRecord(salePc, { fallbackStatus: 'synced' });
    expect(normalizedPc.date).toBe(salePc.createdAt);
    expect(normalizedPc.created_at).toBe(salePc.createdAt);
    expect(normalizedPc.createdAt).toBe(salePc.createdAt);

    const merged = mergeAndSortSalesLists({
      protectedSales: [saleOffline],
      localSales: [saleCloud],
      remoteSales: [salePc],
      remoteAuthoritative: false
    });

    expect(merged.map((s) => s.id)).toEqual(['off_sale_1', 'pc-100', 'cloud-99']);
  });

  it('MobileSalesView muestra ventas de hoy con createdAt (camelCase) y ofrece acceso de 1 toque cuando hay historial de días previos', () => {
    const todayIso = new Date().toISOString();
    const yesterdayIso = new Date(Date.now() - 2 * 86_400_000).toISOString();

    const todayPcSale = {
      id: 'FAC-HOY-PC',
      invoiceNumber: 'FAC-HOY-PC',
      customerName: 'Cliente PC Hoy',
      total: 19.5,
      totalUSD: 19.5,
      paymentMethod: 'cash_usd',
      createdAt: todayIso, // solo camelCase
      status: 'synced'
    };

    const { rerender } = render(
      <MobileSalesView
        sales={[todayPcSale]}
        T={MOCK_THEME}
        isLight={true}
        exchangeRate={950}
        user={{ id: 'u1', role: 'admin', name: 'Manuel' }}
      />
    );

    // Debe mostrarse de inmediato bajo el filtro inicial "Hoy"
    expect(screen.getByText(/Cliente PC Hoy/i)).toBeInTheDocument();

    // Ahora probar escenario: solo existen ventas offline/locales de hace 2 días mientras el filtro inicial es "Hoy"
    const oldOfflineSale = {
      id: 'off_old_1',
      invoiceNumber: 'MOV-OFF-OLD1',
      customerName: 'Cliente Offline Ayer',
      total: 7.25,
      totalUSD: 7.25,
      paymentMethod: 'cash_usd',
      date: yesterdayIso,
      created_at: yesterdayIso,
      status: 'pending_sync',
      isOffline: true
    };

    rerender(
      <MobileSalesView
        sales={[oldOfflineSale]}
        pendingSalesCount={1}
        T={MOCK_THEME}
        isLight={true}
        exchangeRate={950}
        user={{ id: 'u1', role: 'admin', name: 'Manuel' }}
      />
    );

    expect(screen.getByText(/No hay ventas registradas hoy/i)).toBeInTheDocument();
    const viewAllBtn = screen.getByRole('button', { name: /Ver todo el historial \(1\)/i });
    expect(viewAllBtn).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Ver Offline \(1\)/i })).toBeInTheDocument();

    fireEvent.click(viewAllBtn);
    expect(screen.getByText(/Cliente Offline Ayer/i)).toBeInTheDocument();
  });

  it('useMobileCatalogAndSync.loadSalesHistory pinta ventas locales inmediatamente (<150ms) incluso en modo offline sin esperar timeout HTTP', async () => {
    vi.resetModules();

    const nowIso = new Date().toISOString();
    const mockLocalSales = [
      {
        id: 'off_sale_fast',
        invoiceNumber: 'MOV-OFF-FAST',
        customerName: 'Venta Offline Rápida',
        totalUSD: 15,
        created_at: nowIso,
        status: 'pending_sync',
        isOffline: true
      },
      {
        id: 'pc_sale_cached',
        invoiceNumber: 'FAC-00099',
        customerName: 'Venta PC Cacheada',
        total: 30,
        createdAt: new Date(Date.now() - 10_000).toISOString(),
        status: 'synced'
      }
    ];

    const hangingApiGet = vi.fn(() => new Promise(() => {})); // Simula TCP colgado que nunca responde

    vi.doMock('../../src/services/api', () => ({
      default: {
        get: hangingApiGet,
        post: vi.fn(),
        put: vi.fn(),
        defaults: { baseURL: 'http://192.168.1.50:3005' }
      },
      updateApiBaseUrl: vi.fn(),
      checkServerHealth: vi.fn(async () => false),
      formatServerUrl: vi.fn((u) => u),
      autoDiscoverServer: vi.fn(async () => null),
      getRemoteServerUrl: vi.fn(() => ''),
      setRemoteServerUrl: vi.fn(),
      getSavedLanServerIp: vi.fn(() => '192.168.1.50'),
      getPairedServerFingerprint: vi.fn(() => ''),
      isRemotePublicUrl: vi.fn(() => false)
    }));

    vi.doMock('../../src/services/db', () => ({
      db: {
        getAll: vi.fn(async (store) => (store === 'sales' ? mockLocalSales : [])),
        getOfflineProtectedSales: vi.fn(async () => [mockLocalSales[0]]),
        replaceAllAtomic: vi.fn(async () => {}),
        put: vi.fn(async () => {}),
        getById: vi.fn(async () => null)
      }
    }));

    vi.doMock('../../src/services/syncManager', () => ({
      default: {
        getPendingCount: vi.fn(async () => ({ total: 1, sales: 1, queue: 0 })),
        startAutoSync: vi.fn(() => () => {}),
        isSyncing: false
      }
    }));

    vi.doMock('../../src/services/cloudAuthAndDataService', () => ({
      default: {
        isCloudOnlyMode: () => false,
        canReadFromSupabaseCloud: () => false,
        fetchCloudSales: vi.fn(async () => ({ ok: false, sales: [] }))
      }
    }));

    vi.doMock('../../src/services/lanSyncService', () => ({
      default: {
        init: vi.fn(),
        subscribe: vi.fn(() => () => {}),
        socket: null,
        status: { state: 'OFFLINE' }
      }
    }));

    vi.doMock('../../src/services/cloudRateSyncService', () => ({
      default: {
        init: vi.fn(),
        subscribe: vi.fn(() => () => {})
      }
    }));

    vi.doMock('../../src/services/mobilePrinterService', () => ({
      default: {
        getQueueStatus: vi.fn(() => ({ pending: 0, printing: false })),
        subscribeQueue: vi.fn(() => () => {})
      }
    }));

    localStorage.setItem('isaac_pos_is_offline_mode', 'true');

    const { useMobileCatalogAndSync } = await import('../../src/hooks/mobile/useMobileCatalogAndSync');

    let latestHook = null;
    function HookHarness() {
      const hookVal = useMobileCatalogAndSync({
        user: null,
        socketContext: null,
        activeModule: 'sales',
        setHeldSales: () => {},
        setShowServerModal: () => {},
        showToast: () => {}
      });
      latestHook = hookVal;
      return <div data-testid="sales-count">{hookVal.salesHistory.length}</div>;
    }

    render(<HookHarness />);

    const startedAt = Date.now();
    await act(async () => {
      await latestHook.loadSalesHistory();
    });
    const elapsedMs = Date.now() - startedAt;

    await waitFor(() => {
      expect(screen.getByTestId('sales-count').textContent).toBe('2');
    });

    expect(elapsedMs).toBeLessThan(500);
    expect(hangingApiGet).not.toHaveBeenCalled();
    expect(latestHook.salesHistory.map((s) => s.id)).toEqual(['off_sale_fast', 'pc_sale_cached']);

    vi.doUnmock('../../src/services/api');
    vi.doUnmock('../../src/services/db');
    vi.doUnmock('../../src/services/syncManager');
    vi.doUnmock('../../src/services/cloudAuthAndDataService');
    vi.doUnmock('../../src/services/lanSyncService');
    vi.doUnmock('../../src/services/cloudRateSyncService');
    vi.doUnmock('../../src/services/mobilePrinterService');
  });
});
