import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { buildMobilePairingUri, parseMobilePairingPayload } from '../../src/utils/mobilePairingQr';
import { generateThermalReceiptPdfBase64 } from '../../src/utils/mobilePdfReceipt';
import mobilePrinterService from '../../src/services/mobilePrinterService';
import { db } from '../../src/services/db';
import MobilePOSBottomDock from '../../src/components/mobile/MobilePOSBottomDock';
import MobileOwnerDashboardView from '../../src/components/mobile/MobileOwnerDashboardView';

vi.mock('../../src/services/api', () => ({
  default: {
    get: vi.fn(() => Promise.reject(new Error('offline-test'))),
    post: vi.fn(() => Promise.resolve({ data: { success: true } }))
  },
  PosNativeHardware: {}
}));

const BASE_THEME = {
  appBg: 'bg-slate-950',
  subPanelBg: 'bg-slate-900',
  modalCard: 'bg-slate-900',
  border: 'border-slate-800',
  btnGhost: 'bg-slate-800',
  textPrimary: 'text-white',
  textSecondary: 'text-slate-300',
  textMuted: 'text-slate-400'
};

describe('Fase C — Emparejamiento 1-QR, PDF Vectorial, Hardware USB-OTG, RBAC Dock y SQLite Paginado', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('C1: construye y parsea URIs de emparejamiento 1-QR (LAN + Tailscale Funnel) y rechaza payloads inseguros', () => {
    const uri = buildMobilePairingUri({
      lanUrl: 'http://192.168.1.45:3005',
      funnelUrl: 'https://bodega-central.tail9999.ts.net/',
      serverFingerprint: 'fp_abc123456',
      businessName: 'Bodega Central'
    });
    expect(uri.startsWith('isaac-pos://pair?')).toBe(true);

    const parsed = parseMobilePairingPayload(uri);
    expect(parsed.ok).toBe(true);
    expect(parsed.lanUrl).toBe('http://192.168.1.45:3005');
    expect(parsed.lanHostPort).toBe('192.168.1.45:3005');
    expect(parsed.funnelUrl).toBe('https://bodega-central.tail9999.ts.net');
    expect(parsed.serverFingerprint).toBe('fp_abc123456');
    expect(parsed.businessName).toBe('Bodega Central');

    // Rechazos de seguridad
    expect(parseMobilePairingPayload('javascript:alert(1)').ok).toBe(false);
    expect(parseMobilePairingPayload('isaac-pos://pair?v=2&lan=http://8.8.8.8:3005').ok).toBe(false);
    expect(parseMobilePairingPayload('isaac-pos://pair?v=2&lan=http://127.0.0.1:3005').ok).toBe(false);
    expect(parseMobilePairingPayload('isaac-pos://pair?v=2&funnel=http://insecure.ts.net').ok).toBe(false);
  });

  it('C2: genera un comprobante PDF 1.4 vectorial válido (0 dependencias pesadas)', () => {
    const res = generateThermalReceiptPdfBase64(
      {
        invoiceNumber: 'FAC-10023',
        date: '2026-11-30T14:00:00.000Z',
        customerName: 'María Pérez',
        items: [{ quantity: 2, name: 'Harina PAN 1kg', price: 1.5, finalSubtotal: 3.0 }],
        subtotal: 3.0,
        tax: 0,
        totalUSD: 3.0,
        totalBS: 150.0,
        method: 'Efectivo USD',
        changeUSD: 2.0
      },
      { name: 'Abasto El Sol', rif: 'J-12345678-9' },
      50
    );

    expect(res.filename).toBe('Comprobante_FAC-10023.pdf');
    expect(res.base64.length).toBeGreaterThan(200);
    const decoded = atob(res.base64);
    expect(decoded.startsWith('%PDF-1.4\n')).toBe(true);
    expect(decoded.trim().endsWith('%%EOF')).toBe(true);
    expect(decoded).toContain('ABASTO EL SOL');
    expect(decoded).toContain('FAC-10023');
    expect(decoded).toContain('$3.00');
  });

  it('C3: MobilePOSBottomDock aplica RBAC, muestra botón Exacto (2 toques) en POS y oculta isla fuera de POS', () => {
    const onOneTapExact = vi.fn();
    const setActiveModule = vi.fn();
    const hasPermission = (perm) => perm === 'canAccessPOS'; // cajero restringido sin inventario ni caja ni historial

    const { rerender } = render(
      <MobilePOSBottomDock
        isLight={false}
        cart={[{ product: { id: '1', name: 'Agua', price: 1 }, quantity: 2 }]}
        totalItemsCount={2}
        totalUSD={2}
        totalBS={100}
        isDollarCountry={false}
        setIsMobileCartOpen={vi.fn()}
        handleSelectPaymentMethod={vi.fn()}
        setIsCheckoutOpen={vi.fn()}
        onOneTapExactCashSale={onOneTapExact}
        activeModule="pos"
        setActiveModule={setActiveModule}
        pendingSalesCount={0}
        setIsScannerOpen={vi.fn()}
        hasPermission={hasPermission}
      />
    );

    // Botón Exacto protegido contra toque accidental: 1er toque arma confirmación, 2do toque ejecuta cobro
    const exactBtn = screen.getByText('Exacto');
    fireEvent.click(exactBtn);
    expect(onOneTapExact).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('¿Confirmar?'));
    expect(onOneTapExact).toHaveBeenCalledTimes(1);

    // RBAC: sin permiso de inventario/caja, muestra Ajustes una sola vez (sin duplicarlo)
    expect(screen.queryByText('Stock')).toBeNull();
    expect(screen.queryByText('Caja')).toBeNull();
    expect(screen.getAllByText('Ajustes').length).toBe(1);

    // Al navegar fuera de 'pos', el dock sigue persistente pero se oculta la isla del carrito
    rerender(
      <MobilePOSBottomDock
        isLight={false}
        cart={[{ product: { id: '1', name: 'Agua', price: 1 }, quantity: 2 }]}
        totalItemsCount={2}
        totalUSD={2}
        totalBS={100}
        isDollarCountry={false}
        setIsMobileCartOpen={vi.fn()}
        handleSelectPaymentMethod={vi.fn()}
        setIsCheckoutOpen={vi.fn()}
        onOneTapExactCashSale={onOneTapExact}
        activeModule="settings"
        setActiveModule={setActiveModule}
        pendingSalesCount={0}
        setIsScannerOpen={vi.fn()}
        hasPermission={hasPermission}
      />
    );
    expect(screen.queryByText('Exacto')).toBeNull();
    expect(screen.getByText('Venta')).toBeTruthy();
  });

  it('C4: MobileOwnerDashboardView calcula KPIs y alertas de inventario offline sin dependencias Recharts', () => {
    const todayIso = new Date().toISOString();
    render(
      <MobileOwnerDashboardView
        salesHistory={[
          {
            id: 's1',
            date: todayIso,
            totalUSD: 25.5,
            totalBS: 1275,
            paymentMethods: [{ method: 'pago_movil', convertedAmountUsd: 25.5 }],
            items: [{ name: 'Café Molido', quantity: 3, subtotal: 25.5, cost: 5 }]
          }
        ]}
        products={[
          { id: 'p1', name: 'Azúcar', stockQuantity: 0, minStock: 5 },
          { id: 'p2', name: 'Café Molido', stockQuantity: 2, minStock: 5 }
        ]}
        exchangeRate={50}
        businessInfo={{ name: 'Mercado Norte' }}
        isOnline={false}
        T={BASE_THEME}
        onBackToPOS={vi.fn()}
      />
    );

    expect(screen.getByText('Panel Ejecutivo')).toBeTruthy();
    expect(screen.getAllByText('$25.50').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Pago Móvil')).toBeTruthy();
    expect(screen.getByText('AGOTADO')).toBeTruthy();
  });

  it('C5: mobilePrinterService soporta resumen USB-OTG y persistencia de cola de impresión', () => {
    localStorage.setItem(
      'pos_printer_config',
      JSON.stringify({
        type: 'usb',
        usbDeviceName: '/dev/bus/usb/001/002',
        usbVendorId: 1155,
        usbProductId: 22339,
        usbName: 'Xprinter XP-58 USB'
      })
    );
    const summary = mobilePrinterService.getActivePrinterSummary();
    expect(summary.configured).toBe(true);
    expect(summary.mode).toBe('usb');
    expect(summary.label).toContain('Xprinter XP-58 USB');

    mobilePrinterService.printQueue = [
      {
        id: 'job_test_1',
        invoiceNumber: 'FAC-99',
        status: 'failed',
        retries: 2,
        maxRetries: 2,
        createdAt: Date.now(),
        error: 'Sin papel',
        options: { sale: { invoiceNumber: 'FAC-99' } }
      }
    ];
    mobilePrinterService.persistQueue();
    const persisted = JSON.parse(localStorage.getItem('pos_mobile_print_queue_v1'));
    expect(Array.isArray(persisted)).toBe(true);
    expect(persisted[0].invoiceNumber).toBe('FAC-99');
  });

  it('C6: db.queryPage y db.count ejecutan paginación y filtrado indexado limpio', async () => {
    await db.clear('products');
    await db.putBatch('products', [
      { id: '1', name: 'Harina PAN', barcode: '7591001', category: 'Alimentos' },
      { id: '2', name: 'Arroz Mary', barcode: '7591002', category: 'Alimentos' },
      { id: '3', name: 'Pasta Primor', barcode: '7591003', category: 'Alimentos' }
    ]);

    const total = await db.count('products');
    expect(total).toBe(3);

    const page1 = await db.queryPage('products', { limit: 2, offset: 0 });
    expect(page1.items.length).toBe(2);
    expect(page1.total).toBe(3);
    expect(page1.hasMore).toBe(true);

    const searchRes = await db.queryPage('products', { query: '7591002', limit: 10, offset: 0 });
    expect(searchRes.items.length).toBe(1);
    expect(searchRes.items[0].name).toBe('Arroz Mary');
  });
});
