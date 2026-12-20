import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  getStockUnitsForBusinessMode,
  formatStockUnit,
  formatPhysicalStock,
  isFractionalProduct,
  isScaleWeighedProduct,
  getUnitQuickPresets,
  resolvePriceListUnitPrice
} from '../../src/utils/format';
import { createCatalogIndex, searchCatalogIndex } from '../../src/utils/catalogSearchEngine';
import { getDeduplicatedPresentations } from '../../src/domain/productPresentations';
import { generateFormalDocumentPdfBase64, generateThermalReceiptPdfBase64 } from '../../src/utils/mobilePdfReceipt';
import { formatSaleToEscPos } from '../../src/utils/escposFormatter';
import { encodeCode128BBits, renderCode128Svg } from '../../src/utils/code128Svg';
import JsBarcode from 'jsbarcode';
import MobileQuantityModal from '../../src/components/mobile/MobileQuantityModal';
import MobileBulkSelectModal from '../../src/components/mobile/MobileBulkSelectModal';
import MobilePreSaleSentModal from '../../src/components/mobile/MobilePreSaleSentModal';
import MobileDeliveryNotesView from '../../src/components/mobile/MobileDeliveryNotesView';
import MobileCatalogItemCard from '../../src/components/catalog-importer/MobileCatalogItemCard';
import { useCartCalculation } from '../../src/hooks/useCartCalculation';
import { renderHook } from '@testing-library/react';
import legacyCssPatcher from '../../scripts/patch_legacy_css_win7.cjs';

describe('Adaptación Ferretería — Unidades por rubro, Búsqueda de medidas, PDF Carta y Modales Móviles', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('filtra unidades de medida estrictamente según el tipo de negocio (STANDARD, HARDWARE, PHARMACY, CLOTHING)', () => {
    const hwUnits = getStockUnitsForBusinessMode('HARDWARE').map(u => u.value);
    const stdUnits = getStockUnitsForBusinessMode('STANDARD').map(u => u.value);
    const phUnits = getStockUnitsForBusinessMode('PHARMACY').map(u => u.value);
    const clUnits = getStockUnitsForBusinessMode('CLOTHING').map(u => u.value);

    expect(hwUnits).toContain('m');
    expect(hwUnits).toContain('gal');
    expect(hwUnits).toContain('rollo');
    expect(hwUnits).toContain('saco');
    expect(hwUnits).toContain('lam');
    expect(hwUnits).not.toContain('tab');

    expect(stdUnits).toContain('kg');
    expect(stdUnits).not.toContain('lam');
    expect(stdUnits).not.toContain('tab');

    expect(phUnits).toContain('blister');
    expect(phUnits).toContain('tab');
    expect(phUnits).not.toContain('saco');

    expect(clUnits).toContain('par');
    expect(clUnits).not.toContain('gal');

    // Si un producto legacy ya tiene una unidad de otro rubro, se preserva al editar
    const preserved = getStockUnitsForBusinessMode('STANDARD', 'lam').map(u => u.value);
    expect(preserved).toContain('lam');
  });

  it('desacopla productos fraccionables por medida (m, gal) de balanza física (kg) y genera presets correctos', () => {
    const cable = { name: 'Cable THW #12', stockUnit: 'm', isFractional: true, isSoldByWeight: false };
    const pintura = { name: 'Pintura Caucho', stockUnit: 'gal', isFractional: true, isSoldByWeight: false };
    const clavos = { name: 'Clavos 2"', stockUnit: 'kg', isFractional: true, isSoldByWeight: true };

    expect(isFractionalProduct(cable)).toBe(true);
    expect(isScaleWeighedProduct(cable)).toBe(false);
    expect(isFractionalProduct(pintura)).toBe(true);
    expect(isScaleWeighedProduct(pintura)).toBe(false);
    expect(isScaleWeighedProduct(clavos)).toBe(true);

    expect(formatStockUnit('m')).toBe('m');
    expect(formatStockUnit('gal')).toBe('gal');
    expect(formatPhysicalStock(12.5, 0, 'm')).toBe('12.5 m');

    const meterPresets = getUnitQuickPresets('m', false).map(p => p.val);
    expect(meterPresets).toContain(0.5);
    expect(meterPresets).toContain(1);
    expect(meterPresets).toContain(5);
    const galPresets = getUnitQuickPresets('gal', false).map(p => p.val);
    expect(galPresets).toContain(0.25);
  });

  it('busca medidas ferreteras (10mm, 1/2", ½), marca, SKU y ubicación en catalogSearchEngine', () => {
    const products = [
      { id: '1', name: 'Tubo PVC 1/2" x 6m', sku: 'PAV-12', brand: 'Pavco', location: 'P2-E4', specs: 'Agua fría presión', category: 'Plomería' },
      { id: '2', name: 'Llave Combinada 10mm', sku: 'TRUP-10MM', brand: 'Truper', location: 'P1-A1', specs: 'Cromo vanadio', category: 'Herramientas' },
      { id: '3', name: 'Tubo PVC 3/4" x 6m', sku: 'PAV-34', brand: 'Pavco', location: 'P2-E5', specs: 'Agua fría presión', category: 'Plomería' }
    ];
    const index = createCatalogIndex(products);

    // Fracción Unicode ½ debe encontrar 1/2"
    const rHalf = searchCatalogIndex(index, 'tubo ½');
    expect(rHalf.length).toBeGreaterThan(0);
    expect(rHalf[0].id).toBe('1');

    // Espacio en "10 mm" debe normalizarse a "10mm"
    const rMm = searchCatalogIndex(index, 'llave 10 mm');
    expect(rMm.length).toBeGreaterThan(0);
    expect(rMm[0].id).toBe('2');

    // Búsqueda por ubicación física y marca
    const rLoc = searchCatalogIndex(index, 'P2-E5');
    expect(rLoc[0].id).toBe('3');
    const rBrand = searchCatalogIndex(index, 'Truper');
    expect(rBrand[0].id).toBe('2');
  });

  it('deduplica presentaciones legacy vs dinámicas y soporta fracciones < 1 (1/4 Galón = 0.25)', () => {
    const prod = {
      id: 'p-paint',
      name: 'Pintura Satinada',
      price: 20,
      stockUnit: 'gal',
      unitsPerBulk: 4,
      bulkPrice: 72,
      bulkUnitName: 'Cuñete',
      Presentations: [
        { id: 'pr-1', name: 'Cuñete', factorConversion: 4, price: 72, isActive: true },
        { id: 'pr-2', name: '1/4 Galón', factorConversion: 0.25, price: 6.5, isActive: true }
      ]
    };
    const dedup = getDeduplicatedPresentations(prod, 20);
    // Cuñete x4 solo debe aparecer UNA vez (sin duplicar el legacy bulk) y 1/4 Galón debe aparecer
    expect(dedup.length).toBe(2);
    expect(dedup.some(p => p.factorConversion === 4)).toBe(true);
    expect(dedup.some(p => p.factorConversion === 0.25)).toBe(true);
  });

  it('genera PDF vectorial tamaño Carta (612x792) válido y ESC/POS rotula cotizaciones sin decir FACTURA', () => {
    const quoteDoc = {
      documentType: 'cotizacion',
      quotationNumber: 'COT-000042',
      customerName: 'Constructora Andes',
      customerDocument: 'J-30111222-9',
      projectName: 'Torre Norte',
      subtotal: 45,
      tax: 7.2,
      total: 52.2,
      exchangeRate: 50,
      items: [
        { name: 'Cable THW 12AWG', sku: 'CAB-12', quantity: 10.5, stockUnit: 'm', price: 2.0, subtotal: 21.0 },
        { name: 'Pintura Caucho', sku: 'PIN-01', quantity: 1.5, stockUnit: 'gal', price: 16.0, subtotal: 24.0 }
      ]
    };

    const pdfRes = generateFormalDocumentPdfBase64(quoteDoc, { name: 'Ferretería Central', rif: 'J-12345678-0' }, 50);
    const decoded = atob(pdfRes.base64);
    expect(decoded.startsWith('%PDF-1.4')).toBe(true);
    expect(decoded).toContain('/MediaBox [0 0 612 792]');
    expect(decoded).toContain('COT-000042');
    expect(decoded).toContain('%%EOF');

    const escpos = formatSaleToEscPos(quoteDoc, { name: 'Ferretería Central' }, 50, 'BOTH');
    expect(escpos).toMatch(/COTIZACI[ÓO]N \/ PRESUPUESTO/);
    expect(escpos).toContain('PRESUPUESTO - SIN VALIDEZ FISCAL');
    expect(escpos).not.toContain('FACTURA FISCAL');
    expect(escpos).not.toContain('PAGO:');
  });

  it('MobileQuantityModal opera en metros (M) con presets ferreteros y aplica decimales', () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    render(
      <MobileQuantityModal
        isOpen={true}
        onClose={onClose}
        onApplyQuantity={onApply}
        item={{
          quantity: 1,
          product: { id: 'p-m', name: 'Manguera 1/2"', price: 2.5, stockQuantity: 25, stockUnit: 'm', isFractional: true }
        }}
      />
    );
    expect(screen.getByText('M')).toBeTruthy();
    expect(screen.getByText('0.5 m')).toBeTruthy();
    fireEvent.click(screen.getByText('2 m'));
    fireEvent.click(screen.getByText('+0.5 m'));
    fireEvent.click(screen.getByText(/Aplicar/i));
    expect(onApply).toHaveBeenCalledWith('p-m', 2.5);
  });

  it('MobileBulkSelectModal no duplica empaques y muestra la unidad base real (gal)', () => {
    const onConfirm = vi.fn();
    render(
      <MobileBulkSelectModal
        isOpen={true}
        onClose={() => {}}
        onConfirmSelection={onConfirm}
        exchangeRate={50}
        product={{
          id: 'p-gal',
          name: 'Esmalte Brillante',
          price: 18,
          stockQuantity: 12,
          stockUnit: 'gal',
          isFractional: true,
          unitsPerBulk: 4,
          bulkPrice: 68,
          bulkUnitName: 'Cuñete',
          Presentations: [
            { id: 'pr-1', name: 'Cuñete', factorConversion: 4, price: 68, isActive: true }
          ]
        }}
      />
    );
    // La tarjeta de presentación Cuñete (x4 gal) aparece exactamente una vez (la segunda mención es el resumen de selección)
    const unitEquivMatches = screen.getAllByText(/Sale a/i);
    expect(unitEquivMatches.length).toBe(1);
    expect(screen.getByText(/Por gal \(Detal\)/i)).toBeTruthy();
  });

  it('MobileQuantityModal permite escribir 12 desde cantidad inicial 1 y bloquea decimales en productos enteros', () => {
    const onApply = vi.fn();
    const onClose = vi.fn();
    render(
      <MobileQuantityModal
        isOpen={true}
        onClose={onClose}
        onApplyQuantity={onApply}
        item={{
          quantity: 1,
          product: { id: 'p-int', name: 'Martillo 16oz', price: 12, stockQuantity: 50, stockUnit: 'und', isFractional: false }
        }}
      />
    );
    const dotBtn = screen.getByRole('button', { name: '.' });
    expect(dotBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '1' }));
    fireEvent.click(screen.getByRole('button', { name: '2' }));
    fireEvent.click(screen.getByText(/Aplicar/i));
    expect(onApply).toHaveBeenCalledWith('p-int', 12);
  });

  it('MobileBulkSelectModal bloquea añadir cuando el stock disponible es 0', () => {
    const onConfirm = vi.fn();
    render(
      <MobileBulkSelectModal
        isOpen={true}
        onClose={() => {}}
        onConfirmSelection={onConfirm}
        exchangeRate={50}
        product={{
          id: 'p-zero',
          name: 'Cemento Gris',
          price: 10,
          stockQuantity: 0,
          stockUnit: 'saco',
          allowNegative: false,
          unitsPerBulk: 10,
          bulkPrice: 95,
          bulkUnitName: 'Paleta'
        }}
      />
    );
    const confirmBtn = screen.getByRole('button', { name: /Sin stock disponible/i });
    expect(confirmBtn.disabled).toBe(true);
    fireEvent.click(confirmBtn);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('MobilePreSaleSentModal delega impresión Bluetooth en printPreSaleBluetoothReceipt', () => {
    const printMock = vi.fn().mockResolvedValue(true);
    render(
      <MobilePreSaleSentModal
        preSaleSentModal={{
          code: 'PRE-001',
          customerName: 'Obra Sur',
          totalUSD: 45,
          items: [{ name: 'Tubo PVC', quantity: 2, price: 22.5 }]
        }}
        onClose={() => {}}
        T={{ modalCard: 'bg-slate-900', textPrimary: 'text-white', textSecondary: 'text-slate-300', border: 'border-slate-700', btnGhost: '' }}
        printPreSaleBluetoothReceipt={printMock}
        showToast={vi.fn()}
      />
    );
    const printBtn = screen.getByRole('button', { name: /Imprimir/i });
    fireEvent.click(printBtn);
    expect(printMock).toHaveBeenCalledTimes(1);
  });

  it('regresiones P0 v7: presets en gramos reales, resolvePriceListUnitPrice, IVA inclusivo/desactivable, PDF USD-only y fallback vh para dvh', () => {
    // 1. Presets en gramos (g) devuelven 100g, 250g, 500g, 1000g (no 0.1)
    const gramPresets = getUnitQuickPresets('g', true).map(p => p.val);
    expect(gramPresets).toContain(100);
    expect(gramPresets).toContain(500);
    expect(gramPresets).not.toContain(0.1);

    // 2. resolvePriceListUnitPrice aplica ProductPrice escalonado y percentageAdjustment en bultos
    const pl = {
      id: 'pl-1',
      percentageAdjustment: -10,
      ProductPrices: [
        { productId: 'p1', minQuantity: 1, price: 18 },
        { productId: 'p1', minQuantity: 10, price: 15 }
      ]
    };
    expect(resolvePriceListUnitPrice({ basePrice: 20, activePriceList: pl, productId: 'p1', quantity: 2, isBaseUnitItem: true })).toBe(18);
    expect(resolvePriceListUnitPrice({ basePrice: 20, activePriceList: pl, productId: 'p1', quantity: 10, isBaseUnitItem: true })).toBe(15);
    expect(resolvePriceListUnitPrice({ basePrice: 100, activePriceList: pl, productId: 'p1', quantity: 1, isBaseUnitItem: false })).toBe(90);

    // 3. useCartCalculation respeta ivaEnabled=false e IVA inclusivo cuando ivaEnabled=true
    const cart = [{ id: '1', price: 100, quantity: 1, taxStatus: 'gravable' }];
    const { result: resIvaOn } = renderHook(() => useCartCalculation(cart, 0, 50, 'USD', 16, 3, false, true));
    expect(resIvaOn.current.total).toBe(100);
    expect(resIvaOn.current.ivaAmount).toBeGreaterThan(13.7);
    const { result: resIvaOff } = renderHook(() => useCartCalculation(cart, 0, 50, 'USD', 16, 3, false, false));
    expect(resIvaOff.current.total).toBe(100);
    expect(resIvaOff.current.ivaAmount).toBe(0);

    // 4. PDF Carta preserva 90o / 2x4 y oculta Bs. en modo USD
    const pdfUsd = generateFormalDocumentPdfBase64(
      {
        documentType: 'cotizacion',
        quotationNumber: 'COT-000099',
        customerName: 'Taller',
        total: 30,
        items: [{ name: 'Codo 90° Madera 2×4', quantity: 2, price: 15, subtotal: 30 }]
      },
      { name: 'Ferretería USD', currencyMode: 'USD' },
      50
    );
    const decodedPdf = atob(pdfUsd.base64);
    expect(decodedPdf).toContain('Codo 90o Madera 2x4');
    expect(decodedPdf).not.toContain('TOTAL BS:');

    // 5. patch_legacy_css_win7 agrega fallback vh antes de dvh para Android WebView < 108
    const patched = legacyCssPatcher.addDvhFallbacks('.a{height:100dvh;max-height:92dvh}');
    expect(patched.dvhFallbacksAdded).toBe(2);
    expect(patched.css).toContain('height:100vh;height:100dvh');
    expect(patched.css).toContain('max-height:92vh;max-height:92dvh');
  });

  it('Regresión P1 v7: CODE128 SVG idéntico a JsBarcode, PDF 80mm/Carta USD-only con IGTF y ficha ferretera en MobileCatalogItemCard', () => {
    // 1. Paridad bit a bit CODE128B contra JsBarcode oficial
    const sampleCode = 'PRE-12345';
    const customBits = encodeCode128BBits(sampleCode);
    const refEnc = {};
    JsBarcode(refEnc, sampleCode, { format: 'CODE128B' });
    const refBits = refEnc.encodings[0].data;
    expect(customBits).toBe(refBits);

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    expect(renderCode128Svg(svg, sampleCode, { width: 2, height: 48 })).toBe(true);
    expect(svg.querySelectorAll('rect').length).toBeGreaterThan(20);

    // 2. PDF térmico 80mm respeta currencyMode='USD' aunque rate=100 y evita desborde de ancho
    const thermalUsd = generateThermalReceiptPdfBase64(
      {
        invoiceNumber: 'T-0001',
        customerName: 'Cliente Ferretero',
        total: 25,
        items: [{ name: 'Tubo PVC 1/2', quantity: 2, price: 12.5, subtotal: 25 }]
      },
      { name: 'FERRETERIA INDUSTRIAL MUY LARGA SA CA', currencyMode: 'USD' },
      100
    );
    const thermalStr = atob(thermalUsd.base64);
    expect(thermalStr).not.toContain('TOTAL BS:');
    expect(thermalStr).toContain('TOTAL USD:');
    expect(thermalStr).not.toMatch(/\/F2\s+10\s+Tf/);

    // 3. PDF Carta USD-only omite Tasa Ref y muestra IGTF cuando aplica
    const formalUsd = generateFormalDocumentPdfBase64(
      {
        documentType: 'nota_entrega',
        invoiceNumber: 'NE-000012',
        customerName: 'Obra Norte',
        total: 103,
        igtf: 3,
        subtotal: 100,
        items: [{ name: 'Cemento Gris', quantity: 10, price: 10, subtotal: 100 }]
      },
      { name: 'Ferretería USD', currencyMode: 'USD' },
      100
    );
    const formalStr = atob(formalUsd.base64);
    expect(formalStr).not.toContain('Tasa Ref:');
    expect(formalStr).not.toContain('TOTAL BS:');
    expect(formalStr).toContain('IGTF:');

    // 4. MobileCatalogItemCard expone edición de SKU, Marca, Ubicación y Fraccionable
    const onPropChange = vi.fn();
    render(
      <MobileCatalogItemCard
        item={{
          _rowId: 'r1',
          externalName: 'Cable THW #12',
          sku: 'CAB-12',
          brand: 'Elecon',
          location: 'P-3',
          isFractional: true,
          price: 10,
          quantity: 1,
          margin: 30,
          stock: 5,
          purchasedQuantity: 1
        }}
        realIndex={0}
        importMode="INVOICE"
        systemRate={50}
        updateItemProperty={onPropChange}
        openAiImageSearch={vi.fn()}
        ProductSearcher={() => null}
        isItemReadyToSave={() => true}
        computeUnitCostExact={(p, q) => p / q}
        computeSalesPriceExact={(p, q, m) => (p / q) * (1 + m / 100)}
      />
    );
    expect(screen.getByLabelText('SKU Cable THW #12').value).toBe('CAB-12');
    expect(screen.getByLabelText('Marca Cable THW #12').value).toBe('Elecon');
    expect(screen.getByLabelText('Ubicación Cable THW #12').value).toBe('P-3');
    fireEvent.click(screen.getByRole('checkbox'));
    expect(onPropChange).toHaveBeenCalledWith(0, 'isFractional', false);

    // 5. MobileDeliveryNotesView renderiza sin errores
    const { unmount } = render(
      <MobileDeliveryNotesView
        T={{ bg: '', card: '', header: '', border: '' }}
        isLight={false}
        exchangeRate={50}
        businessInfo={{ currencyMode: 'BOTH' }}
        canVoidSales={false}
        onBackToPOS={vi.fn()}
        showToast={vi.fn()}
      />
    );
    expect(screen.getByText('Notas de Entrega')).toBeTruthy();
    unmount();
  });
});
