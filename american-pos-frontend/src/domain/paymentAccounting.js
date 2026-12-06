/**
 * Motor Contable Unificado Desktop + Mobile (Fuente Única de Verdad).
 * Apoyado en VortexMathEngine (BigInt) para eliminar divergencias entre
 * MobileCashView, MobileSalesView, MobileOwnerDashboardView y useMobileCheckoutFlow.
 */
import VortexMathEngine from '../utils/VortexMathEngine';

const round2 = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return VortexMathEngine.round(n, 2);
};

/**
 * Canoniza cualquier cadena de método de pago a un identificador estable de backend/contabilidad.
 */
export function canonicalizePaymentMethodCode(rawMethod) {
  if (!rawMethod) return 'otros';
  const s = String(rawMethod).toLowerCase().trim();
  if (s.includes('binance') || s.includes('usdt')) return 'binance_usdt';
  if (s.includes('cash_eur') || s.includes('euro') || s.includes('_eur') || /\beur\b/.test(s)) return 'cash_eur';
  if (s.includes('pago_movil') || s.includes('pagomovil') || s.includes('pago móvil') || s.includes('movil') || s === 'pm') return 'pago_movil';
  if (s.includes('cash_bs') || s.includes('efectivo_bs') || s.includes('efectivo bs') || s.includes('bolivar') || s === 'bs' || s === 'ves') return 'cash_bs';
  if (s.includes('cash_usd') || s.includes('efectivo_usd') || s.includes('efectivo usd') || s.includes('dolares') || s.includes('dólares') || s === 'usd' || s === 'cash' || s === 'efectivo') return 'cash_usd';
  if (s.includes('biopago')) return 'biopago';
  if (s.includes('debit') || s.includes('debito') || s.includes('débito') || s.includes('tarjeta') || s.includes('card') || s.includes('punto')) return 'debit';
  if (s.includes('zelle')) return 'zelle';
  if (s.includes('transfer') || s.includes('transf')) return 'transfer';
  if (s.includes('credit') || s.includes('credito') || s.includes('crédito') || s.includes('fiado')) return 'fiado';
  if (s.includes('mix') || s.includes('split') || s.includes('multiple')) return 'mixto';
  return 'otros';
}

const CODE_TO_LABEL = {
  cash_usd: 'Efectivo USD',
  cash_eur: 'Efectivo EUR',
  cash_bs: 'Efectivo Bs',
  binance_usdt: 'Binance USDT',
  pago_movil: 'Pago Móvil',
  biopago: 'Tarjeta',
  debit: 'Tarjeta',
  zelle: 'Zelle',
  transfer: 'Transferencia',
  fiado: 'Crédito',
  mixto: 'Mixto',
  otros: 'Otros'
};

export function getPaymentMethodLabel(rawMethod) {
  return CODE_TO_LABEL[canonicalizePaymentMethodCode(rawMethod)] || 'Otros';
}

export function isVesPaymentMethod(rawMethod, isDollarCountry = false) {
  if (isDollarCountry) return false;
  const code = canonicalizePaymentMethodCode(rawMethod);
  return code === 'cash_bs' || code === 'pago_movil' || code === 'debit' || code === 'biopago' || code === 'transfer';
}

export function isCancelledSale(sale) {
  if (!sale) return true;
  const st = String(sale.status || '').toLowerCase().trim();
  return st === 'cancelled' || st === 'voided' || st === 'anulada' || st === 'refunded';
}

export function parseSalePaymentMethods(sale) {
  if (!sale) return null;
  if (Array.isArray(sale.paymentMethods) && sale.paymentMethods.length > 0) {
    return sale.paymentMethods;
  }
  if (typeof sale.paymentMethods === 'string' && sale.paymentMethods.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(sale.paymentMethods);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Extrae las partes NETAS cobradas por método de pago descontando vueltos (changeUSD/changeBS/changeBreakdown)
 * para evitar que ventas mixtas o pagos con vuelto inflen el efectivo teórico en Caja / Reportes.
 */
export function extractNetSalePaymentParts(sale, fallbackRate = 1, isDollarCountry = false) {
  if (!sale) return [];
  const safeFallback = Number(fallbackRate) > 0 ? Number(fallbackRate) : 1;
  const saleRate = Number(sale.exchangeRate) > 0 ? Number(sale.exchangeRate) : safeFallback;
  const totalUsd = round2(Number(sale.totalUSD ?? sale.total ?? 0));
  const totalBs = round2(Number(sale.totalBS ?? VortexMathEngine.multiply(totalUsd, saleRate)));

  const rawParts = parseSalePaymentMethods(sale);
  if (!rawParts || rawParts.length === 0) {
    const code = canonicalizePaymentMethodCode(sale.paymentMethod || sale.method || 'cash_usd');
    return [{
      code,
      label: getPaymentMethodLabel(code),
      usd: totalUsd,
      bs: totalBs,
      isVes: isVesPaymentMethod(code, isDollarCountry)
    }];
  }

  // Verificar si las partes ya incluyen appliedAmountUsd explícito (ya neto de vuelto)
  const hasExplicitApplied = rawParts.some(
    (p) => p && p.appliedAmountUsd !== undefined && p.appliedAmountUsd !== null && Number.isFinite(Number(p.appliedAmountUsd))
  );

  const normalized = rawParts.map((part) => {
    const code = canonicalizePaymentMethodCode(part?.method || part?.type || part?.name || part?.paymentMethod);
    const label = getPaymentMethodLabel(code);
    const pCurrency = String(part?.currency || '').toUpperCase();
    const isVes = pCurrency === 'VES' || pCurrency === 'BS' || (!pCurrency && isVesPaymentMethod(code, isDollarCountry));

    const hasAppliedAmt = part?.appliedAmount !== undefined && part?.appliedAmount !== null && Number.isFinite(Number(part.appliedAmount));
    const hasAppliedUsd = part?.appliedAmountUsd !== undefined && part?.appliedAmountUsd !== null && Number.isFinite(Number(part.appliedAmountUsd));

    const rawAmount = hasAppliedAmt ? Number(part.appliedAmount) : Number(part?.amount || 0);
    let usd = 0;
    if (hasAppliedUsd) {
      usd = Number(part.appliedAmountUsd);
    } else if (part?.convertedAmountUsd !== undefined && part?.convertedAmountUsd !== null && Number.isFinite(Number(part.convertedAmountUsd))) {
      usd = Number(part.convertedAmountUsd);
    } else if (part?.amountUSD !== undefined && part?.amountUSD !== null && Number.isFinite(Number(part.amountUSD))) {
      usd = Number(part.amountUSD);
    } else if (part?.amountUsd !== undefined && part?.amountUsd !== null && Number.isFinite(Number(part.amountUsd))) {
      usd = Number(part.amountUsd);
    } else {
      usd = isVes ? VortexMathEngine.divide(rawAmount, saleRate) : rawAmount;
    }

    let bs = 0;
    if (isVes && hasAppliedAmt) {
      bs = rawAmount;
    } else if (!hasAppliedUsd && part?.convertedAmountBs !== undefined && part?.convertedAmountBs !== null && Number.isFinite(Number(part.convertedAmountBs))) {
      bs = Number(part.convertedAmountBs);
    } else if (!hasAppliedUsd && part?.amountBS !== undefined && part?.amountBS !== null && Number.isFinite(Number(part.amountBS))) {
      bs = Number(part.amountBS);
    } else {
      bs = isVes ? rawAmount : VortexMathEngine.multiply(usd, saleRate);
    }

    return {
      code,
      label,
      usd: Math.max(0, round2(usd)),
      bs: Math.max(0, round2(bs)),
      isVes
    };
  });

  // Si no venían montos aplicados netos y la suma recibida excede totalUsd (vuelto entregado), descontar del efectivo
  if (!hasExplicitApplied && totalUsd > 0) {
    const sumUsd = round2(normalized.reduce((acc, p) => acc + p.usd, 0));
    let remainingChangeUsd = round2(Math.max(0, Number(sale.changeUSD || 0)));
    const excessUsd = round2(Math.max(0, sumUsd - totalUsd));
    if (remainingChangeUsd <= 0.005 && excessUsd > 0.01) {
      remainingChangeUsd = excessUsd;
    }

    if (remainingChangeUsd > 0.005) {
      // 1. Usar changeBreakdown explícito si existe
      const breakdown = Array.isArray(sale.changeBreakdown) ? sale.changeBreakdown : [];
      if (breakdown.length > 0) {
        for (const ch of breakdown) {
          const chCode = canonicalizePaymentMethodCode(ch?.method || (String(ch?.currency || '').toUpperCase() === 'VES' ? 'cash_bs' : 'cash_usd'));
          const isChVes = String(ch?.currency || '').toUpperCase() === 'VES' || chCode === 'cash_bs';
          const chBs = isChVes ? round2(Number(ch?.amount || 0)) : round2(VortexMathEngine.multiply(Number(ch?.amount || 0), saleRate));
          const chUsd = isChVes ? round2(VortexMathEngine.divide(chBs, saleRate)) : round2(Number(ch?.amount || 0));
          const target = normalized.find((p) => p.code === chCode && p.usd > 0)
            || normalized.find((p) => (p.code === 'cash_usd' || p.code === 'cash_bs' || p.code === 'cash_eur') && p.usd > 0);
          if (target && chUsd > 0) {
            const deductUsd = Math.min(target.usd, chUsd, remainingChangeUsd);
            const deductBs = Math.min(target.bs, isChVes ? chBs : round2(VortexMathEngine.multiply(deductUsd, saleRate)));
            target.usd = round2(Math.max(0, target.usd - deductUsd));
            target.bs = round2(Math.max(0, target.bs - deductBs));
            remainingChangeUsd = round2(Math.max(0, remainingChangeUsd - deductUsd));
          }
        }
      }

      // 2. Descontar cualquier remanente de vuelto priorizando renglones de efectivo (USD -> Bs -> EUR -> mayor monto)
      if (remainingChangeUsd > 0.005) {
        const cashOrder = ['cash_usd', 'cash_bs', 'cash_eur'];
        const sortedTargets = [
          ...normalized.filter((p) => cashOrder.includes(p.code)).sort((a, b) => cashOrder.indexOf(a.code) - cashOrder.indexOf(b.code)),
          ...normalized.filter((p) => !cashOrder.includes(p.code)).sort((a, b) => b.usd - a.usd)
        ];
        for (const target of sortedTargets) {
          if (remainingChangeUsd <= 0.005) break;
          if (target.usd <= 0) continue;
          const deductUsd = Math.min(target.usd, remainingChangeUsd);
          const deductBs = round2(VortexMathEngine.multiply(deductUsd, saleRate));
          target.usd = round2(Math.max(0, target.usd - deductUsd));
          target.bs = round2(Math.max(0, target.bs - deductBs));
          remainingChangeUsd = round2(Math.max(0, remainingChangeUsd - deductUsd));
        }
      }
    }
  }

  return normalized.filter((p) => p.usd > 0 || p.bs > 0);
}

/**
 * Calcula margen bruto real únicamente sobre los renglones con costo unitario > 0,
 * evitando inflar ganancias cuando faltan costos o distorsionar utilidad por ventas a crédito.
 */
export function computeGrossMarginStats(sales = []) {
  let totalCostUsd = 0;
  let coveredRevenueUsd = 0;
  let totalItems = 0;
  let coveredItems = 0;

  for (const sale of (Array.isArray(sales) ? sales : [])) {
    if (!sale || isCancelledSale(sale)) continue;
    const items = Array.isArray(sale.items)
      ? sale.items
      : (Array.isArray(sale.SaleItems) ? sale.SaleItems : []);
    for (const it of items) {
      const qty = Number(it?.quantity || 1);
      if (!Number.isFinite(qty) || qty <= 0) continue;
      totalItems++;
      const unitCost = Number(it?.cost ?? it?.product?.cost ?? 0);
      const lineRev = Number(it?.subtotal ?? it?.finalSubtotal ?? (Number(it?.price || 0) * qty));
      if (Number.isFinite(unitCost) && unitCost > 0) {
        coveredItems++;
        totalCostUsd += unitCost * qty;
        coveredRevenueUsd += Number.isFinite(lineRev) && lineRev > 0 ? lineRev : 0;
      }
    }
  }

  if (coveredItems === 0 || coveredRevenueUsd <= 0) {
    return {
      totalCostUsd: 0,
      coveredRevenueUsd: 0,
      grossProfitUsd: null,
      grossMarginPct: null,
      costCoveragePct: 0,
      hasPartialCostData: false
    };
  }

  const grossProfitUsd = round2(coveredRevenueUsd - totalCostUsd);
  const grossMarginPct = round2((grossProfitUsd / coveredRevenueUsd) * 100);
  const costCoveragePct = totalItems > 0 ? Math.round((coveredItems / totalItems) * 100) : 100;

  return {
    totalCostUsd: round2(totalCostUsd),
    coveredRevenueUsd: round2(coveredRevenueUsd),
    grossProfitUsd,
    grossMarginPct,
    costCoveragePct,
    hasPartialCostData: coveredItems < totalItems
  };
}

/**
 * Normaliza un teléfono para enlaces wa.me agregando el prefijo del país si es número local (ej. Venezuela 0414... -> 58414...).
 */
export function formatWhatsAppPhone(rawPhone, countryCode = null) {
  const digits = String(rawPhone || '').replace(/\D/g, '');
  if (!digits) return '';
  const country = String(
    countryCode ||
    (typeof localStorage !== 'undefined' ? localStorage.getItem('pos_country') : '') ||
    'VE'
  ).toUpperCase().trim();

  const dialPrefixes = {
    VE: '58',
    VENEZUELA: '58',
    CO: '57',
    COLOMBIA: '57',
    PA: '507',
    PANAMA: '507',
    EC: '593',
    ECUADOR: '593',
    US: '1',
    USA: '1',
    DO: '1',
    MX: '52',
    PE: '51',
    CL: '56',
    AR: '54'
  };
  const prefix = dialPrefixes[country] || '58';

  if (digits.startsWith('00')) return digits.slice(2);
  if (digits.startsWith(prefix) && digits.length >= prefix.length + 9) return digits;
  if (digits.startsWith('0') && digits.length >= 10 && digits.length <= 11) {
    return `${prefix}${digits.slice(1)}`;
  }
  if (digits.length === 10 && prefix === '58') {
    return `${prefix}${digits}`;
  }
  return digits;
}
