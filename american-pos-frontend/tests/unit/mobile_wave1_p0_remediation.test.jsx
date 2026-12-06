import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, renderHook, act } from '@testing-library/react';
import api from '../../src/services/api';
import { db as primaryDb } from '../../src/services/db';
import localDb from '../../src/db/localDb';
import syncService from '../../src/services/syncService';
import { syncManager } from '../../src/services/syncManager';
import lanSyncService from '../../src/services/lanSyncService';
import secureMobileStorage from '../../src/utils/secureMobileStorage';
import { resetLocalTenantWorkspace } from '../../src/utils/mobileResilience';
import { AuthProvider } from '../../src/providers/AuthProvider';
import { useAuth } from '../../src/hooks/AuthContext';
import { useMobileCheckoutFlow, stripMobileProductSuffix } from '../../src/hooks/mobile/useMobileCheckoutFlow';
import { useMobileHeldSales } from '../../src/hooks/mobile/useMobileHeldSales';
import { useMobileCatalogAndSync } from '../../src/hooks/mobile/useMobileCatalogAndSync';
import MobileCashView from '../../src/components/mobile/MobileCashView';
import MobileSalesView from '../../src/components/mobile/MobileSalesView';

vi.mock('../../src/components/mobile/VirtualMobileList', () => ({
  default: ({ items = [], renderItem, footer }) => (
    <div data-testid="virtual-list-stub">
      {items.map((item, idx) => (
        <div key={item?.id || idx}>{renderItem(item, idx)}</div>
      ))}
      {footer}
    </div>
  )
}));

function makeCheckoutParams(overrides = {}) {
  return {
    cart: [
      {
        product: {
          id: 'p1',
          name: 'Harina PAN',
          price: 2.0,
          cost: 1.2,
          category: 'Alimentos',
          taxStatus: 'gravable'
        },
        quantity: 2
      }
    ],
    setCart: vi.fn(),
    promotions: [],
    cartDiscountPercent: 0,
    setCartDiscountPercent: vi.fn(),
    discountSupervisorApprovalId: null,
    setDiscountSupervisorApprovalId: vi.fn(),
    exchangeRate: 100,
    lockedExchangeRate: 100,
    businessInfo: {
      country: 'Venezuela',
      name: 'Comercio Test',
      ivaEnabled: true,
      ivaRate: 16,
      igtfEnabled: false,
      igtfRate: 3
    },
    documentType: 'factura',
    setDocumentType: vi.fn(),
    checkoutMode: 'express',
    setCheckoutMode: vi.fn(),
    splitPayments: {
      cash_usd: '',
      cash_bs: '',
      pago_movil: '',
      tarjeta: '',
      zelle: '',
      binance: '',
      credito: ''
    },
    setSplitPayments: vi.fn(),
    selectedMethod: 'Pago Móvil',
    setSelectedMethod: vi.fn(),
    amountPaidUSD: '',
    setAmountPaidUSD: vi.fn(),
    amountPaidBS: '400.00',
    setAmountPaidBS: vi.fn(),
    paymentReference: 'REF-100',
    setPaymentReference: vi.fn(),
    isProcessingSale: false,
    setIsProcessingSale: vi.fn(),
    setIsCheckoutOpen: vi.fn(),
    setIsMobileCartOpen: vi.fn(),
    setIsThermalPrinterModalOpen: vi.fn(),
    setPrintedReceipt: vi.fn(),
    setSalesHistory: vi.fn(),
    setPendingSalesCount: vi.fn(),
    setProducts: vi.fn(),
    productsMap: new Map([['p1', { id: 'p1', stockQuantity: 20 }]]),
    getCleanProductId: stripMobileProductSuffix,
    getProductUnitsMultiplier: () => 1,
    customers: [],
    selectedCustomer: { id: 'cust-1', name: 'Cliente Test', idDocument: 'V-11111111' },
    setSelectedCustomer: vi.fn(),
    setSelectedTable: vi.fn(),
    setOrderNotes: vi.fn(),
    customerName: 'Cliente Test',
    setCustomerName: vi.fn(),
    customerDoc: 'V-11111111',
    setCustomerDoc: vi.fn(),
    setCustomerPhone: vi.fn(),
    isDollarCountry: false,
    autoPrint: false,
    canApplyDiscounts: true,
    user: { id: 'u-1', name: 'Cajero Test', companyId: 'comp-1' },
    requestSupervisorAuth: vi.fn(),
    showToast: vi.fn(),
    ...overrides
  };
}

function AuthTestHarness({ onReady }) {
  const auth = useAuth();
  onReady(auth);
  return <span data-testid="auth-user">{auth.user ? `${auth.user.username}:${auth.user.companyId}` : 'anonymous'}</span>;
}

const LIGHT_THEME = {
  card: 'bg-white',
  subPanelBg: 'bg-slate-50',
  modalCard: 'bg-white',
  modalSubCard: 'bg-slate-50',
  border: 'border-slate-200',
  textPrimary: 'text-slate-900',
  textSecondary: 'text-slate-600',
  textMuted: 'text-slate-400',
  btnGhost: 'bg-white',
  inputBg: 'bg-white'
};

describe('Ola 1 P0 — Blindaje Crítico Móvil', () => {
  const originalAdapter = api.defaults.adapter;

  beforeEach(async () => {
    localStorage.clear();
    sessionStorage.clear();
    secureMobileStorage.removeToken();
    secureMobileStorage.setSessionActive(false);
    secureMobileStorage.removeUserProfile();
    syncManager.stopAutoSync({ force: true });
    syncManager.isSyncing = false;
    window.__posOfflineSalesSyncLock = false;
    window.open = vi.fn();
    api.defaults.adapter = originalAdapter;
    for (const storeName of [
      'products',
      'categories',
      'customers',
      'suppliers',
      'promotions',
      'variants',
      'sales',
      'syncQueue',
      'expenses',
      'cashShifts',
      'metadata'
    ]) {
      await primaryDb.clear(storeName).catch(() => {});
    }
    await localDb.products.clear().catch(() => {});
    await localDb.sales.clear().catch(() => {});
    await localDb.customers.clear().catch(() => {});
    await localDb.variants.clear().catch(() => {});
  });

  afterEach(() => {
    api.defaults.adapter = originalAdapter;
    vi.restoreAllMocks();
  });

  it('[P0-02] 401 durante sesión offline sin token emite auth-online-reauth-needed sin revocar sesión y bloquea SyncManager', async () => {
    localStorage.setItem('isaac_pos_is_offline_mode', 'true');
    expect(secureMobileStorage.getToken()).toBeNull();
    expect(syncManager.canAttemptNetworkSync()).toBe(false);

    const unauthorizedEvents = [];
    const reauthEvents = [];
    const onUnauth = (e) => unauthorizedEvents.push(e);
    const onReauth = (e) => reauthEvents.push(e);
    window.addEventListener('auth-unauthorized', onUnauth);
    window.addEventListener('auth-online-reauth-needed', onReauth);

    api.defaults.adapter = async (config) => {
      const err = new Error('Unauthorized');
      err.config = config;
      err.response = { status: 401, data: { error: 'Token requerido' }, config };
      throw err;
    };

    await expect(api.get('/products')).rejects.toThrow();
    expect(unauthorizedEvents).toHaveLength(0);
    expect(reauthEvents).toHaveLength(1);

    // Con sesión activa y Bearer enviado sí debe disparar auth-unauthorized
    secureMobileStorage.setSessionActive(true);
    secureMobileStorage.setToken('jwt-real-token');
    localStorage.removeItem('isaac_pos_is_offline_mode');
    await expect(
      api.get('/products', { headers: { Authorization: 'Bearer jwt-real-token' } })
    ).rejects.toThrow();
    expect(unauthorizedEvents).toHaveLength(1);

    window.removeEventListener('auth-unauthorized', onUnauth);
    window.removeEventListener('auth-online-reauth-needed', onReauth);
  });

  it('[P0-03] Mutex síncrono anti-doble cobro, UUID transactionId estable tras fallo de red y mutex en preventa', async () => {
    let resolveFirstCall;
    const postSpy = vi.spyOn(api, 'post').mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveFirstCall = resolve;
      })
    );

    const params = makeCheckoutParams();
    const { result } = renderHook(() => useMobileCheckoutFlow(params));

    let p1;
    let p2;
    await act(async () => {
      p1 = result.current.handleConfirmSale();
      p2 = result.current.handleConfirmSale();
    });

    expect(postSpy).toHaveBeenCalledTimes(1);
    const sentTx1 = postSpy.mock.calls[0][1].clientTransactionId;
    expect(sentTx1).toBeTruthy();

    resolveFirstCall({ data: { sale: { id: 'srv-sale-1', invoiceNumber: 'FAC-1' } } });
    await act(async () => {
      await Promise.all([p1, p2]);
    });

    // Reintento tras error transitorio 409 (sin vaciar carrito) conserva el mismo clientTransactionId;
    // tras error de red, el registro offline persiste con el mismo clientTransactionId que se envió en POST /sales
    postSpy.mockReset();
    postSpy.mockRejectedValueOnce({ message: 'Conflict', response: { status: 409, data: { error: 'Reintentar' } } });
    const paramsRetry = makeCheckoutParams();
    const { result: retryHook } = renderHook(() => useMobileCheckoutFlow(paramsRetry));

    await act(async () => {
      await retryHook.current.handleConfirmSale();
    });
    const firstRetryTx = postSpy.mock.calls[0][1].clientTransactionId;

    postSpy.mockRejectedValueOnce(new Error('Network Error'));
    await act(async () => {
      await retryHook.current.handleConfirmSale();
    });
    const secondRetryTx = postSpy.mock.calls[1][1].clientTransactionId;
    expect(secondRetryTx).toBe(firstRetryTx);

    const offlineSaved = await primaryDb.getById('sales', secondRetryTx);
    expect(offlineSaved).toBeTruthy();
    expect(offlineSaved.clientTransactionId).toBe(secondRetryTx);

    // Mutex en useMobileHeldSales
    let resolveHeld;
    postSpy.mockReset();
    postSpy.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveHeld = resolve;
      })
    );
    const { result: heldHook, unmount: unmountHeld } = renderHook(() => useMobileHeldSales({
      cart: [{ product: { id: 'p1', name: 'Harina', price: 2 }, quantity: 1 }],
      setCart: vi.fn(),
      setCartDiscountPercent: vi.fn(),
      setDiscountSupervisorApprovalId: vi.fn(),
      heldSales: [],
      setHeldSales: vi.fn(),
      setIsHeldSalesModalOpen: vi.fn(),
      setPreSaleSentModal: vi.fn(),
      totalUSD: 2,
      totalBS: 200,
      totalItemsCount: 1,
      exchangeRate: 100,
      selectedCustomer: null,
      customerName: 'Consumidor Final',
      customerDoc: '',
      customerPhone: '',
      selectedTable: null,
      orderNotes: '',
      setSelectedCustomer: vi.fn(),
      setCustomerName: vi.fn(),
      setCustomerDoc: vi.fn(),
      setCustomerPhone: vi.fn(),
      setSelectedTable: vi.fn(),
      setOrderNotes: vi.fn(),
      setIsMobileCartOpen: vi.fn(),
      user: { id: 'u1', name: 'Vendedor', companyId: 'comp-1' },
      socket: null,
      productsMap: new Map(),
      showToast: vi.fn()
    }));

    let h1;
    let h2;
    await act(async () => {
      h1 = heldHook.current.handleSendPreSaleToMainRegister();
      h2 = heldHook.current.handleSendPreSaleToMainRegister();
    });
    expect(postSpy).toHaveBeenCalledTimes(1);
    resolveHeld({ data: { success: true } });
    await act(async () => {
      await Promise.all([h1, h2]);
    });
    unmountHeld();
  });

  it('[P0-05] Caja offline lee fondo inicial USD en initialBreakdown.cash, sobrevive GET /cash/current vacío y reconcilia 409 existingShift', async () => {
    // 1. MobileCashView con turno offline que usa initialBreakdown.cash
    const offlineShift = {
      id: 'shift_off_555',
      registerId: 'TERM-M5',
      status: 'open',
      isOffline: true,
      openedAt: new Date().toISOString(),
      initialBreakdown: { cash: 45, cash_bs: 500 },
      movements: []
    };
    localStorage.setItem('pos_mobile_current_shift', JSON.stringify(offlineShift));
    await primaryDb.put('syncQueue', {
      id: 'sq_open_555',
      endpoint: '/cash/open',
      method: 'POST',
      tempLocalId: 'shift_off_555',
      payload: { amount: 45, registerId: 'TERM-M5' },
      createdAt: new Date().toISOString()
    });
    await primaryDb.put('syncQueue', {
      id: 'sq_mov_555',
      endpoint: '/cash/movement',
      method: 'POST',
      payload: { type: 'in', amount: 10, currency: 'USD', shiftId: 'shift_off_555' },
      createdAt: new Date().toISOString()
    });

    vi.spyOn(api, 'get').mockResolvedValue({ data: null });

    render(
      <MobileCashView
        sales={[]}
        exchangeRate={100}
        businessInfo={{ country: 'Venezuela' }}
        user={{ id: 'u1', role: 'cashier', name: 'Cajero' }}
        T={LIGHT_THEME}
        showToast={vi.fn()}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('$45.00 USD')).toBeInTheDocument();
    });

    // 2. SyncManager ante HTTP 409 reconcilia turno y actualiza shiftId en movimiento pendiente
    const postSpy = vi.spyOn(api, 'post')
      .mockRejectedValueOnce({
        message: 'Conflict',
        response: {
          status: 409,
          data: {
            code: 'SHIFT_ALREADY_OPEN',
            error: 'Ya existe turno',
            existingShift: { id: 'shift-real-99', status: 'open', initialBreakdown: { cash: 45 } }
          }
        }
      })
      .mockResolvedValueOnce({ status: 200, data: { success: true } });

    await syncManager.executeBatchSync();

    expect(postSpy).toHaveBeenCalledTimes(2);
    const secondCallPayload = postSpy.mock.calls[1][1];
    expect(postSpy.mock.calls[1][0]).toBe('/cash/movement');
    expect(secondCallPayload.shiftId).toBe('shift-real-99');

    const storedShift = JSON.parse(localStorage.getItem('pos_mobile_current_shift'));
    expect(storedShift.id).toBe('shift-real-99');
    expect(storedShift.isOffline).toBe(false);
    expect(await primaryDb.getById('syncQueue', 'sq_open_555')).toBeNull();
  });

  it('[P0-06] Checkout timeout marca maybeReachedServer, MobileSalesView limpia sufijos en /refunds y SyncManager limpia 404 con ignoreIfNotFound', async () => {
    // 1. Timeout en checkout guarda venta offline con maybeReachedServer: true e items planos
    vi.spyOn(api, 'post').mockRejectedValueOnce({ code: 'ECONNABORTED', message: 'timeout exceeded' });
    const setPrintedReceipt = vi.fn();
    const { result } = renderHook(() => useMobileCheckoutFlow(makeCheckoutParams({
      cart: [{ product: { id: 'prod-9__bulk', name: 'Refresco Bulto', price: 12, category: 'Bebidas', taxStatus: 'exento', isBulk: true, unitsPerBulk: 12 }, quantity: 1 }],
      selectedMethod: 'Efectivo USD',
      amountPaidUSD: '12',
      amountPaidBS: '',
      autoPrint: true,
      setPrintedReceipt
    })));

    await act(async () => {
      await result.current.handleConfirmSale();
    });

    const savedReceipt = setPrintedReceipt.mock.calls[0][0];
    expect(savedReceipt.maybeReachedServer).toBe(true);
    expect(savedReceipt.items[0].productId).toBe('prod-9');
    expect(savedReceipt.displayItems).toHaveLength(1);

    // 2. Anular esa venta offline en MobileSalesView encola /refunds condicional con ignoreIfNotFound y productId limpio
    render(
      <MobileSalesView
        sales={[savedReceipt]}
        user={{ id: 'u1', role: 'admin', name: 'Admin' }}
        T={LIGHT_THEME}
        showToast={vi.fn()}
        onSaleCancelled={vi.fn()}
      />
    );

    fireEvent.click(screen.getByTitle('Anular venta y retornar inventario'));
    fireEvent.click(screen.getByText('Confirmar'));

    await waitFor(async () => {
      const queue = await primaryDb.getAll('syncQueue');
      expect(queue).toHaveLength(1);
      expect(queue[0].endpoint).toBe('/refunds');
      expect(queue[0].ignoreIfNotFound).toBe(true);
      expect(queue[0].payload.items[0].productId).toBe('prod-9');
    });

    // 3. Al sincronizar con PC si /refunds responde 404 (venta timeout no llegó a BD), SyncManager limpia la cola sin error permanente
    vi.spyOn(api, 'post').mockRejectedValueOnce({
      message: 'Not Found',
      response: { status: 404, data: { error: 'Venta no encontrada' } }
    });
    await syncManager.executeBatchSync();
    expect(await primaryDb.getAll('syncQueue')).toHaveLength(0);
  });

  it('[P0-07] syncService.autoSyncOnLogin persiste Presentations, Variantes, taxConfig, IGTF y tasas multi-moneda desde /sync/initial-adoption', async () => {
    vi.spyOn(api, 'get').mockImplementation(async (url) => {
      if (url.includes('/time')) {
        return { data: { serverTime: Date.now() } };
      }
      if (url.includes('/sync/initial-adoption')) {
        return {
          data: {
            success: true,
            companyId: 'comp-7',
            products: [
              {
                id: 'prod-w7',
                name: 'Aceite 1L',
                price: 4.5,
                stockQuantity: 30,
                taxStatus: 'gravable',
                unitsPerBulk: 12,
                bulkPrice: 48,
                Presentations: [{ id: 'pres-1', name: 'Caja x12', factorConversion: 12, price: 48 }],
                Variantes: [{ id: 'var-1', producto_id: 'prod-w7', talla: '1L', color: 'Dorado', stock: 10 }]
              }
            ],
            customers: [{ id: 'c1', name: 'Ana' }],
            suppliers: [],
            cashiers: [{ id: 'u1', username: 'ana', role: 'cashier' }],
            settings: {
              companyId: 'comp-7',
              exchangeRate: 45.5,
              euroRate: 49.2,
              binanceRate: 47.8,
              igtfEnabled: true,
              igtfRate: 3,
              ivaEnabled: true,
              ivaRate: 16,
              binanceIgtfEnabled: true,
              taxConfig: { ivaEnabled: true, ivaRate: 16, igtfEnabled: true, igtfRate: 3 },
              business: { name: 'Supermercado P07', country: 'Venezuela' }
            }
          }
        };
      }
      return { data: {} };
    });

    await syncService.autoSyncOnLogin({ force: true, skipImages: true });

    const taxSettings = JSON.parse(localStorage.getItem('pos_tax_settings'));
    expect(taxSettings.igtfEnabled).toBe(true);
    expect(taxSettings.ivaRate).toBe(16);
    expect(localStorage.getItem('pos_exchange_rate')).toBe('45.5');
    expect(localStorage.getItem('pos_euro_rate')).toBe('49.2');
    expect(localStorage.getItem('pos_binance_rate')).toBe('47.8');

    const storedProd = await primaryDb.getById('products', 'prod-w7');
    expect(storedProd.Presentations).toHaveLength(1);
    expect(storedProd.unitsPerBulk).toBe(12);
    const storedVariants = await localDb.variants.toArray();
    expect(storedVariants).toHaveLength(1);
    expect(storedVariants[0].id).toBe('var-1');
  });

  it('[P0-08] Aislamiento multi-tenant: reset completo, purga al cambiar empresa en AuthProvider y filtro companyId en SyncManager', async () => {
    localStorage.setItem('pos_mobile_products_last_sync', '12345');
    localStorage.setItem('isaac_mobile_active_cart_v1', '[{"id":"p1"}]');
    localStorage.setItem('isaac_pos_mobile_expenses', '[{"id":"e1"}]');
    localStorage.setItem('isaac_pos_last_tenant_key', 'comp-A:branch-1');
    await primaryDb.put('promotions', { id: 'promo-old', name: '2x1 Vieja' });
    await localDb.variants.put({ id: 'var-old', producto_id: 'p1', talla: 'M', color: 'Azul' });

    const resetRes = await resetLocalTenantWorkspace({ force: false });
    expect(resetRes.cleared).toBe(true);
    expect(localStorage.getItem('pos_mobile_products_last_sync')).toBeNull();
    expect(localStorage.getItem('isaac_mobile_active_cart_v1')).toBeNull();
    expect(localStorage.getItem('isaac_pos_mobile_expenses')).toBeNull();
    expect(localStorage.getItem('isaac_pos_last_tenant_key')).toBeNull();
    expect(await primaryDb.getAll('promotions')).toHaveLength(0);
    expect(await localDb.variants.toArray()).toHaveLength(0);

    // Cambio de tenant en AuthProvider (comp-A -> comp-B) limpia catálogo y carrito anterior
    localStorage.setItem('companyId', 'comp-A');
    localStorage.setItem('isaac_pos_last_tenant_key', 'comp-A:branch-1');
    localStorage.setItem('isaac_mobile_active_cart_v1', '[{"id":"prod-compA"}]');
    await primaryDb.put('products', { id: 'prod-compA', name: 'Producto Empresa A', price: 10 });

    vi.spyOn(api, 'get').mockResolvedValue({ data: { activated: true } });
    vi.spyOn(api, 'post').mockResolvedValueOnce({
      data: {
        token: 'jwt-compB',
        user: { id: 'u-b', username: 'cajero_b', name: 'Cajero B', role: 'cashier', companyId: 'comp-B', branchId: 'branch-2' }
      }
    });

    let authRef = null;
    render(
      <AuthProvider>
        <AuthTestHarness onReady={(ctx) => { authRef = ctx; }} />
      </AuthProvider>
    );
    await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous'));

    await act(async () => {
      await authRef.login('cajero_b', 'SecretPass#1');
    });

    expect(localStorage.getItem('companyId')).toBe('comp-B');
    expect(localStorage.getItem('isaac_pos_last_tenant_key')).toBe('comp-B:branch-2');
    expect(localStorage.getItem('isaac_mobile_active_cart_v1')).toBeNull();
    expect(await primaryDb.getById('products', 'prod-compA')).toBeNull();

    // SyncManager nunca sube ventas de comp-A estando en comp-B
    await localDb.sales.put({
      id: 'sale-comp-A',
      companyId: 'comp-A',
      status: 'pending_sync',
      items: [{ productId: 'prod-compA', quantity: 1, price: 10 }]
    });
    await localDb.sales.put({
      id: 'sale-comp-B',
      companyId: 'comp-B',
      status: 'pending_sync',
      items: [{ productId: 'prod-compB', quantity: 1, price: 5 }]
    });

    const batchPostSpy = vi.spyOn(api, 'post');
    batchPostSpy.mockClear();
    batchPostSpy.mockResolvedValueOnce({
      status: 200,
      data: { details: { success: [{ id: 'sale-comp-B' }], errors: [] } }
    });
    await syncManager.executeBatchSync();

    expect(batchPostSpy).toHaveBeenCalledTimes(1);
    const uploadedSales = batchPostSpy.mock.calls[0][1].sales;
    expect(uploadedSales.map((s) => s.id)).toEqual(['sale-comp-B']);
  });

  it('[P0-10] LAN P2P deduplica eventId y acumula líneas múltiples de un mismo producto en el catálogo móvil', async () => {
    const listeners = new Map();
    const emitted = [];
    const fakeSocket = {
      id: 'sock-p010',
      connected: true,
      active: true,
      on: vi.fn((ev, fn) => listeners.set(ev, fn)),
      off: vi.fn((ev) => listeners.delete(ev)),
      emit: vi.fn((ev, payload) => emitted.push({ ev, payload })),
      disconnect: vi.fn()
    };

    localStorage.setItem('companyId', 'comp-10');
    await localDb.products.put({ id: 'p-10', name: 'Harina', stockQuantity: 50, stock: 50 });

    lanSyncService.attachExternalSocket(fakeSocket, { baseUrl: 'http://192.168.1.5:3005', authToken: 't-10' });
    lanSyncService.seenStockEventIds.clear();

    // broadcastSale con ítem anidado y sufijo __bulk produce productId limpio y eventId
    lanSyncService.broadcastSale({
      id: 'sale-p2p-10',
      items: [{ product: { id: 'p-10__bulk', unitsPerBulk: 12 }, isBulk: true, quantity: 1 }]
    });

    const stockBroadcast = emitted.find((e) => e.ev === 'lan_stock_update');
    expect(stockBroadcast).toBeTruthy();
    expect(stockBroadcast.payload.eventId).toBe('sale_stock_sale-p2p-10');
    expect(stockBroadcast.payload.items[0].productId).toBe('p-10');
    expect(stockBroadcast.payload.items[0].factorConversion).toBe(12);

    // Mismo eventId recibido 2 veces solo descuenta 1 vez
    const onStockUpdate = listeners.get('lan_stock_update');
    const duplicatePayload = {
      eventId: 'evt-dup-10',
      companyId: 'comp-10',
      sourceTerminalId: 'OTRA-CAJA',
      items: [{ productId: 'p-10', quantity: 5, factorConversion: 1 }]
    };
    await onStockUpdate(duplicatePayload);
    await onStockUpdate(duplicatePayload);
    const prodAfterDup = await localDb.products.get('p-10');
    expect(Number(prodAfterDup.stockQuantity)).toBe(45);

    // Hook useMobileCatalogAndSync acumula dos líneas del mismo producto (1 ud + 1 bulto de 12 = 13 uds)
    const seededProduct = { id: 'p-10', name: 'Harina', stockQuantity: 50, stock: 50 };
    await primaryDb.put('products', seededProduct);
    vi.spyOn(api, 'get').mockResolvedValue({ data: [] });

    const stableUser10 = { id: 'u10', companyId: 'comp-10' };
    const stableSetHeldSales10 = vi.fn();
    const stableSetShowServerModal10 = vi.fn();
    const stableShowToast10 = vi.fn();

    const { result: catHook, unmount: unmountCat } = renderHook(() => useMobileCatalogAndSync({
      user: stableUser10,
      socketContext: null,
      activeModule: 'pos',
      setHeldSales: stableSetHeldSales10,
      setShowServerModal: stableSetShowServerModal10,
      showToast: stableShowToast10
    }));

    await waitFor(() => {
      expect(catHook.current.products.some((p) => p.id === 'p-10')).toBe(true);
    });

    act(() => {
      window.dispatchEvent(new CustomEvent('lan-stock-update-received', {
        detail: [
          { productId: 'p-10', quantity: 1, factorConversion: 1 },
          { productId: 'p-10__bulk', quantity: 1, factorConversion: 12 }
        ]
      }));
    });

    await waitFor(() => {
      const updated = catHook.current.products.find((p) => p.id === 'p-10');
      expect(updated.stockQuantity).toBe(37);
    });

    unmountCat();
    lanSyncService.stop();
  });
});
