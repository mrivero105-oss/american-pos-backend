import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  getStockUnitsForBusinessMode,
  formatStockUnit,
  formatPhysicalStock,
  isFractionalProduct,
  isScaleWeighedProduct,
  getUnitQuickPresets
} from '../../src/utils/format';
import { createCatalogIndex, searchCatalogIndex } from '../../src/utils/catalogSearchEngine';
import { getDeduplicatedPresentations } from '../../src/domain/productPresentations';
import { generateFormalDocumentPdfBase64 } from '../../src/utils/mobilePdfReceipt';
import { formatSaleToEscPos } from '../../src/utils/escposFormatter';
import MobileQuantityModal from '../../src/components/mobile/MobileQuantityModal';
import MobileBulkSelectModal from '../../src/components/mobile/MobileBulkSelectModal';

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
});
