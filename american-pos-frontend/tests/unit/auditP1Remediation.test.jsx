import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import MobileProductCard from '../../src/components/mobile/MobileProductCard';
import mobilePrinterService from '../../src/services/mobilePrinterService';

const frontendRoot = path.resolve(import.meta.dirname, '../..');

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Bloque P1 — Estabilidad Móvil, Rendimiento Desktop y Multimoneda', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('P1-B1: mobilePrinterService propaga error BT nativo para activar reintentos del spooler', async () => {
    localStorage.setItem('pos_printer_config', JSON.stringify({ type: 'bluetooth', btAddress: 'AA:BB:CC:DD:EE:FF', btTransport: 'ble' }));
    const mockPrintBt = vi.fn().mockRejectedValue(new Error('BT_SOCKET_BROKEN'));

    vi.spyOn(mobilePrinterService, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(mobilePrinterService, 'getNativePlugin').mockReturnValue({
      printBluetooth: mockPrintBt
    });

    await expect(
      mobilePrinterService.printSaleMobile({
        sale: { id: 's-1', total: 10, items: [{ name: 'Harina', quantity: 1, price: 10 }] },
        businessSettings: { name: 'Tienda Test' },
        exchangeRate: 50,
        currencyMode: 'BOTH',
        paymentMethods: [],
        _fromSpooler: true
      })
    ).rejects.toThrow('BT_SOCKET_BROKEN');

    expect(mockPrintBt).toHaveBeenCalledTimes(1);
    expect(mockPrintBt.mock.calls[0][0].transport).toBe('ble');
  });

  it('P1-B2: MobileProductCard calcula Bs dinámicamente con exchangeRate vigente (no congelado en priceBs antiguo)', () => {
    const product = {
      id: 'p-dyn-1',
      name: 'Café 500g',
      price: 5,
      priceBs: 180, // tasa vieja congelada (36 Bs/$)
      stockQuantity: 10,
      category: 'Víveres'
    };

    render(
      <MobileProductCard
        product={product}
        layout="grid"
        cartQuantity={0}
        exchangeRate={100}
        isLight={true}
        isDollarCountry={false}
        onAddToCart={vi.fn()}
      />
    );

    // 5 * 100 = 500,00 Bs (NO 180,00 Bs)
    expect(screen.getByText(/Bs\.\s*500/)).toBeTruthy();
    expect(screen.queryByText(/180/)).toBeNull();
  });

  it('P1-B3: Campos avanzados en MobileInventoryView, USB/BLE en MobileCashView, orden (level, category) en recordDiagnosticEvent y API 36 insets', () => {
    const invSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/mobile/MobileInventoryView.jsx'), 'utf8');
    expect(invSrc).toContain('stockUnit:');
    expect(invSrc).toContain('isSoldByWeight:');
    expect(invSrc).toContain('batchNumber:');
    expect(invSrc).toContain('expirationDate:');
    expect(invSrc).toContain('principio_activo:');
    expect(invSrc).toContain('es_controlado:');

    const cashSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/mobile/MobileCashView.jsx'), 'utf8');
    expect(cashSrc).toContain("printerCfg.type === 'usb'");
    expect(cashSrc).toContain('mobilePrinterService.printUsb(');
    expect(cashSrc).toContain('transport');

    const syncMgrSrc = fs.readFileSync(path.join(frontendRoot, 'src/services/syncManager.js'), 'utf8');
    expect(syncMgrSrc).not.toMatch(/recordDiagnosticEvent\('sync'/);
    expect(syncMgrSrc).toMatch(/recordDiagnosticEvent\('warn', 'sync'/);
    expect(syncMgrSrc).toMatch(/recordDiagnosticEvent\('error', 'sync'/);

    const mobileAppSrc = fs.readFileSync(path.join(frontendRoot, 'src/MobileApp.jsx'), 'utf8');
    expect(mobileAppSrc).not.toMatch(/recordDiagnosticEvent\('storage'/);
    expect(mobileAppSrc).toMatch(/recordDiagnosticEvent\('error', 'storage'/);

    const visionJava = fs.readFileSync(
      path.join(frontendRoot, 'android/app/src/main/java/com/isaacpos/app/NativeVisionScannerActivity.java'),
      'utf8'
    );
    expect(visionJava).toContain('WindowCompat.setDecorFitsSystemWindows(getWindow(), false)');
    expect(visionJava).toContain('ViewCompat.setOnApplyWindowInsetsListener');
  });

  it('P1-C1: Filtros VES, BlindClosure EUR/USDT, tasa histórica SalesHistory, O(1) barcodeIndexMap, montaje condicional e Idempotency-Key', () => {
    const closeSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/CloseShiftModal.jsx'), 'utf8');
    expect(closeSrc).not.toContain('isVesPayment(m, true)');
    expect(closeSrc).toContain('isVesPayment(m, false)');
    expect(closeSrc).toContain("'Idempotency-Key': closeIdempotencyKey");

    const cashRegSrc = fs.readFileSync(path.join(frontendRoot, 'src/pages/CashRegister.jsx'), 'utf8');
    expect(cashRegSrc).not.toContain('isVesOnlyMode(pm)');

    const blindSrc = fs.readFileSync(path.join(frontendRoot, 'src/components/BlindClosureModal.jsx'), 'utf8');
    expect(blindSrc).toContain('Efectivo EUR (€)');
    expect(blindSrc).toContain('Binance USDT');
    expect(blindSrc).toContain("'Idempotency-Key': blindCloseKey");

    const historySrc = fs.readFileSync(path.join(frontendRoot, 'src/pages/SalesHistory.jsx'), 'utf8');
    expect(historySrc).toContain('renderDualCurrency(sale.total, isCancelled, sale.exchangeRate)');

    const posSrc = fs.readFileSync(path.join(frontendRoot, 'src/pages/StandardPOSView.jsx'), 'utf8');
    expect(posSrc).toContain('const barcodeIndexMap = useMemo(');
    expect(posSrc).toContain('{actionDialog.isOpen && (');
    expect(posSrc).toContain('{isCheckoutOpen && (');

    const posDataSrc = fs.readFileSync(path.join(frontendRoot, 'src/hooks/usePOSData.js'), 'utf8');
    expect(posDataSrc).toContain('new Intl.Collator');
    expect(posDataSrc).toContain('MAX_L1_SESSION_PRODUCTS');

    const posHandlersSrc = fs.readFileSync(path.join(frontendRoot, 'src/hooks/usePOSHandlers.js'), 'utf8');
    expect(posHandlersSrc).toContain("'Idempotency-Key': `sale_desk_");
  });
});
