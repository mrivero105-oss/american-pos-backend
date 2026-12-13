import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { useState } from 'react';
import RefundModal from '../../src/components/RefundModal';
import useScanner from '../../src/hooks/useScanner';
import { usePosShortcuts } from '../../src/hooks/usePosShortcuts';
import api from '../../src/services/api';

vi.mock('../../src/components/SupervisorPinModal', () => ({
  default: ({ isOpen, onApprove }) => (
    isOpen ? <button type="button" onClick={() => onApprove('sup-approval-1')}>Aprobar PIN</button> : null
  )
}));

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  vi.restoreAllMocks();
});

describe('Bloque P0-C — Sync Offline Móvil, Escáner HID y Contratos Desktop Críticos', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('persistCollectionAtomically preserva productos existentes editados offline cuando hay PUT/PATCH en syncQueue', async () => {
    vi.resetModules();
    let replacedItems = null;

    const localEditedProduct = {
      id: 'prod-100',
      name: 'Aceite 1L (Sin Caja Offline)',
      unitsPerBulk: 1,
      bulkPrice: 0,
      bulkUnitName: '',
      Presentations: []
    };

    const remoteStaleProduct = {
      id: 'prod-100',
      name: 'Aceite 1L',
      unitsPerBulk: 16,
      bulkPrice: 14.01,
      bulkUnitName: 'Caja',
      Presentations: [{ id: 'pr1', name: 'Caja', factorConversion: 16, price: 14.01 }]
    };

    vi.doMock('../../src/services/db', () => ({
      db: {
        getAll: vi.fn(async (store) => {
          if (store === 'syncQueue') {
            return [{ id: 'q1', method: 'PUT', endpoint: '/products/prod-100', payload: localEditedProduct }];
          }
          if (store === 'products') {
            return [localEditedProduct];
          }
          return [];
        }),
        getOfflinePendingRecords: vi.fn(async () => []),
        replaceAllAtomic: vi.fn(async (_store, items) => {
          replacedItems = items;
        })
      }
    }));

    const { persistCollectionAtomically, getPendingQueuedEntityIds } = await import('../../src/services/syncService');
    const pendingIds = await getPendingQueuedEntityIds('products');
    expect(pendingIds.has('prod-100')).toBe(true);

    await persistCollectionAtomically('products', [remoteStaleProduct, { id: 'prod-200', name: 'Nuevo PC' }], 'id');

    expect(Array.isArray(replacedItems)).toBe(true);
    const saved100 = replacedItems.find((p) => p.id === 'prod-100');
    expect(saved100.name).toBe('Aceite 1L (Sin Caja Offline)');
    expect(saved100.bulkPrice).toBe(0);
    expect(saved100.Presentations).toEqual([]);

    vi.doUnmock('../../src/services/db');
  });

  it('syncManager.reconcileOfflineProduct y reconcileOfflineCustomer actualizan endpoints pendientes en syncQueue', async () => {
    vi.resetModules();

    const queueStore = [
      { id: 'q-edit-prod', method: 'PUT', endpoint: '/products/off_prod_99', tempLocalId: 'off_prod_99', payload: { productId: 'off_prod_99', name: 'Editado' } },
      { id: 'q-edit-cust', method: 'PUT', endpoint: '/customers/cust_off_77', tempLocalId: 'cust_off_77', payload: { customerId: 'cust_off_77', name: 'Cliente Editado' } }
    ];

    const putQueueCalls = [];

    vi.doMock('../../src/db/localDb', () => ({
      default: {
        products: {
          toArray: vi.fn(async () => [{ id: 'off_prod_99', name: 'Producto Nuevo' }]),
          delete: vi.fn(async () => {}),
          put: vi.fn(async () => {})
        },
        customers: {
          toArray: vi.fn(async () => [{ id: 'cust_off_77', name: 'Cliente Nuevo' }]),
          delete: vi.fn(async () => {}),
          put: vi.fn(async () => {})
        },
        sales: {
          where: () => ({ equals: () => ({ toArray: vi.fn(async () => []) }) }),
          update: vi.fn(async () => {})
        },
        syncQueue: {
          toArray: vi.fn(async () => queueStore),
          put: vi.fn(async (entry) => {
            putQueueCalls.push(entry);
          })
        }
      }
    }));

    const { default: syncManager } = await import('../../src/services/syncManager');

    await syncManager.reconcileOfflineProduct({ name: 'Producto Nuevo' }, { id: 'real-prod-1', name: 'Producto Nuevo' }, 'off_prod_99');
    await syncManager.reconcileOfflineCustomer({ name: 'Cliente Nuevo' }, { id: 'real-cust-1', name: 'Cliente Nuevo' }, 'cust_off_77');

    const updatedProdQ = putQueueCalls.find((q) => q.id === 'q-edit-prod');
    expect(updatedProdQ).toBeTruthy();
    expect(updatedProdQ.endpoint).toBe('/products/real-prod-1');
    expect(updatedProdQ.payload.productId).toBe('real-prod-1');

    const updatedCustQ = putQueueCalls.find((q) => q.id === 'q-edit-cust');
    expect(updatedCustQ).toBeTruthy();
    expect(updatedCustQ.endpoint).toBe('/customers/real-cust-1');
    expect(updatedCustQ.payload.customerId).toBe('real-cust-1');

    vi.doUnmock('../../src/db/localDb');
  });

  it('useScanner cancela auto-burst cuando llega isaac-native-hid-barcode para evitar doble escaneo (+2)', async () => {
    vi.useFakeTimers();
    try {
      const onScan = vi.fn();

      function ScannerHarness() {
        useScanner(onScan, { enabled: true });
        return <div>scanner</div>;
      }

      render(<ScannerHarness />);

      for (const ch of '75012345') {
        fireEvent.keyDown(window, { key: ch });
      }
      window.__isaacLastNativeHid = { barcode: '75012345', ts: Date.now() };
      window.dispatchEvent(new CustomEvent('isaac-native-hid-barcode', { detail: { barcode: '75012345' } }));

      vi.advanceTimersByTime(400);
      expect(onScan).not.toHaveBeenCalled();
    } finally {
      delete window.__isaacLastNativeHid;
      vi.useRealTimers();
    }
  });

  it('RefundModal (Desktop) diferencia 2 presentaciones del mismo producto, envía Idempotency-Key y paymentMethods', async () => {
    const postSpy = vi.spyOn(api, 'post').mockResolvedValue({ data: { success: true } });
    const onRefundSuccess = vi.fn();
    const onClose = vi.fn();

    const sale = {
      id: 'sale-multi-pres-1',
      paymentMethod: 'mixed',
      paymentMethods: [{ method: 'cash_usd', amount: 20, currency: 'USD' }],
      SaleItems: [
        { id: 'si-unit', productId: 'p1', name: 'Refresco (Unidad)', price: 1.0, quantity: 3, factorConversion: 1, isBulk: false },
        { id: 'si-box', productId: 'p1', name: 'Refresco (Caja x12)', price: 10.0, quantity: 1, factorConversion: 12, isBulk: true, unitsPerBulk: 12 }
      ]
    };

    render(
      <RefundModal
        isOpen={true}
        onClose={onClose}
        sale={sale}
        onRefundSuccess={onRefundSuccess}
        initialApprovalId="sup-123"
      />
    );

    const inputs = screen.getAllByRole('textbox');
    // inputs[0] = retorno unidad, inputs[1] = retorno caja, inputs[2] = textarea motivo
    fireEvent.change(inputs[1], { target: { value: '1' } });
    expect(inputs[0].value).toBe('0');
    expect(inputs[1].value).toBe('1');

    fireEvent.click(screen.getByRole('button', { name: /Confirmar Devolución/i }));

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledTimes(1);
    });

    const [url, payload, config] = postSpy.mock.calls[0];
    expect(url).toBe('/refunds');
    expect(config?.headers?.['Idempotency-Key']).toMatch(/^refund_desk_sale-multi-pres-1_/);
    expect(payload.paymentMethods).toEqual(sale.paymentMethods);
    expect(payload.items).toEqual([
      {
        saleItemId: 'si-box',
        productId: 'p1',
        name: 'Refresco (Caja x12)',
        price: 10,
        quantity: 1,
        factorConversion: 12,
        isBulk: true,
        unitsPerBulk: 12
      }
    ]);
  });

  it('usePosShortcuts no borra el carrito con Shift+F6 (Control de Caja), y sí lo limpia con F6 sin modificadores', () => {
    const handleClearCart = vi.fn();
    const cashModalSpy = vi.fn();
    window.addEventListener('open_cash_modal', cashModalSpy);

    function ShortcutHarness() {
      const [isOpen] = useState(false);
      usePosShortcuts({
        handleClearCart,
        searchInputRef: { current: null },
        isCheckoutOpen: isOpen,
        isReceiptOpen: false,
        isActionModalOpen: false,
        cartLength: 3,
        localCart: [{ id: '1' }, { id: '2' }, { id: '3' }],
        filteredProducts: [],
        selectedIndex: -1,
        setSelectedIndex: vi.fn(),
        handleAddToCart: vi.fn(),
        setSearchTerm: vi.fn(),
        setIsCheckoutOpen: vi.fn(),
        setActionDialog: vi.fn(),
        setCategory: vi.fn(),
        categories: [],
        setShowNewCustomerModal: vi.fn(),
        setIsCustomerDropdownOpen: vi.fn(),
        handleSaveQuotation: vi.fn(),
        handleHoldSale: vi.fn(),
        setIsHeldModalOpen: vi.fn(),
        handleOpenDrawer: vi.fn(),
        setLocalCart: vi.fn(),
        setQuantityMultiplier: vi.fn()
      });
      return null;
    }

    render(<ShortcutHarness />);

    fireEvent.keyDown(window, { key: 'F6', shiftKey: true });
    expect(handleClearCart).not.toHaveBeenCalled();
    expect(cashModalSpy).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'F6', shiftKey: false });
    expect(handleClearCart).toHaveBeenCalledTimes(1);

    window.removeEventListener('open_cash_modal', cashModalSpy);
  });
});
