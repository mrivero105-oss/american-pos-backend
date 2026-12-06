import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import {
  canonicalizePaymentMethodCode,
  getPaymentMethodLabel,
  extractNetSalePaymentParts,
  computeGrossMarginStats,
  formatWhatsAppPhone
} from '../../src/domain/paymentAccounting';
import MobileCheckoutModal from '../../src/components/mobile/MobileCheckoutModal';

describe('Fase 2 — Dominio Financiero Único (Caja, Checkout, Ventas, Panel y Clientes)', () => {
  it('descuenta el vuelto en ventas mixtas/split para no inflar el efectivo teórico de gaveta', () => {
    // Venta de $10 pagada con $20 Efectivo USD y vuelto $10
    const sale = {
      id: 'sale-split-change-1',
      totalUSD: 10,
      totalBS: 10000,
      exchangeRate: 1000,
      changeUSD: 10,
      changeBS: 10000,
      paymentMethods: [
        { method: 'cash_usd', amount: 20, currency: 'USD', convertedAmountUsd: 20 }
      ]
    };

    const parts = extractNetSalePaymentParts(sale, 1000, false);
    expect(parts).toHaveLength(1);
    expect(parts[0].code).toBe('cash_usd');
    expect(parts[0].usd).toBe(10);
  });

  it('separa correctamente Efectivo EUR y Binance USDT sin colapsarlos en Efectivo USD ni Otros', () => {
    expect(canonicalizePaymentMethodCode('Efectivo EUR')).toBe('cash_eur');
    expect(canonicalizePaymentMethodCode('Binance USDT')).toBe('binance_usdt');
    expect(getPaymentMethodLabel('cash_eur')).toBe('Efectivo EUR');
    expect(getPaymentMethodLabel('binance_usdt')).toBe('Binance USDT');

    const sale = {
      id: 'sale-multi-1',
      totalUSD: 30,
      totalBS: 30000,
      exchangeRate: 1000,
      paymentMethods: [
        { method: 'cash_eur', amount: 10, currency: 'EUR', convertedAmountUsd: 11 },
        { method: 'binance_usdt', amount: 19, currency: 'USDT', convertedAmountUsd: 19 }
      ]
    };

    const parts = extractNetSalePaymentParts(sale, 1000, false);
    expect(parts.find((p) => p.code === 'cash_eur')?.usd).toBe(11);
    expect(parts.find((p) => p.code === 'binance_usdt')?.usd).toBe(19);
  });

  it('calcula margen bruto solo sobre ítems con costo conocido sin distorsión por costos faltantes', () => {
    const sales = [
      {
        id: 's1',
        status: 'synced',
        totalUSD: 100,
        items: [
          { name: 'Harina', quantity: 2, price: 20, subtotal: 40, cost: 15 }, // rev 40, cost 30 -> profit 10
          { name: 'Servicio sin costo', quantity: 1, price: 60, subtotal: 60, cost: 0 }
        ]
      }
    ];
    const stats = computeGrossMarginStats(sales);
    expect(stats.totalCostUsd).toBe(30);
    expect(stats.coveredRevenueUsd).toBe(40);
    expect(stats.grossProfitUsd).toBe(10);
    expect(stats.grossMarginPct).toBe(25);
    expect(stats.costCoveragePct).toBe(50);
  });

  it('normaliza teléfonos locales de WhatsApp con prefijo de país (VE 0414 -> 58414)', () => {
    expect(formatWhatsAppPhone('0414-123.4567', 'VE')).toBe('584141234567');
    expect(formatWhatsAppPhone('+58 424 9876543', 'VE')).toBe('584249876543');
  });

  it('MobileCheckoutModal muestra y precarga Exacto Bs sobre monto base SIN IGTF incluso con Efectivo USD seleccionado', () => {
    const setAmountPaidBS = vi.fn();
    const setAmountPaidUSD = vi.fn();
    const handleSelectPaymentMethod = vi.fn();

    render(
      <MobileCheckoutModal
        isOpen={true}
        onClose={vi.fn()}
        T={{
          modalBg: 'bg-white',
          border: 'border-slate-200',
          textPrimary: 'text-slate-900',
          textSecondary: 'text-slate-600',
          textMuted: 'text-slate-400',
          inputBg: 'bg-slate-50',
          btnGhost: 'bg-slate-100',
          subPanelBg: 'bg-slate-50'
        }}
        isLight={true}
        documentType="ticket"
        setDocumentType={vi.fn()}
        totalUSD={103}
        baseTotalUSD={100}
        baseTotalBS={100000}
        totalBS={103000}
        taxUSD={0}
        currentIgtfUSD={3}
        igtfRate={3}
        isIgtfEnabled={true}
        exchangeRate={1000}
        customerDoc="V-00000000"
        setCustomerDoc={vi.fn()}
        customerName="Consumidor Final"
        setCustomerName={vi.fn()}
        onOpenCustomerSelect={vi.fn()}
        isProcessingSale={false}
        handleSaveQuotation={vi.fn()}
        checkoutMode="express"
        setCheckoutMode={vi.fn()}
        selectedMethod="Efectivo USD"
        handleSelectPaymentMethod={handleSelectPaymentMethod}
        cashAccumulateMode={false}
        setCashAccumulateMode={vi.fn()}
        amountPaidUSD=""
        setAmountPaidUSD={setAmountPaidUSD}
        amountPaidBS=""
        setAmountPaidBS={setAmountPaidBS}
        totalPaidInUSD={0}
        paidUSD={0}
        paidBS={0}
        changeUSD={0}
        changeBS={0}
        isDollarCountry={false}
        splitPayments={{}}
        setSplitPayments={vi.fn()}
        splitPaidUSD={0}
        splitRemainingUSD={100}
        splitChangeUSD={0}
        businessInfo={{}}
        paymentReference=""
        setPaymentReference={vi.fn()}
        splitReferences={{}}
        setSplitReferences={vi.fn()}
        handleConfirmSale={vi.fn()}
        triggerHaptic={vi.fn()}
        playScanSound={vi.fn()}
        onOpenThermalPrinter={vi.fn()}
      />
    );

    const exactBsBtn = screen.getByRole('button', { name: /Exacto Bs \(100000\.00\)/i });
    expect(exactBsBtn).toBeTruthy();
    fireEvent.click(exactBsBtn);
    expect(handleSelectPaymentMethod).toHaveBeenCalledWith('Efectivo Bs');
    expect(setAmountPaidBS).toHaveBeenCalledWith('100000.00');
    expect(setAmountPaidUSD).toHaveBeenCalledWith('');
  });
});
