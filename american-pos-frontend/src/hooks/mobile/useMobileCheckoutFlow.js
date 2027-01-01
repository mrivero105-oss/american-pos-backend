import { useMemo, useCallback, useRef } from 'react';
import api, { isRemotePublicUrl } from '../../services/api';
import localDb from '../../db/localDb';
import { db as primaryDb } from '../../services/db';
import mobilePrinterService from '../../services/mobilePrinterService';
import { evaluateCartPromotions } from '../../utils/promotionsEngine';
import { getRegionConfig } from '../../utils/regionConfig';
import { triggerHaptic } from '../../utils/haptics';
import { playScanSound, playSuccessSound, playErrorSound } from '../../utils/sounds';
import { getTerminalId, getActiveMobileRegisterId } from '../../utils/terminalIdentity';
import { getSynchronizedIsoNow, getActiveServerFingerprint } from '../../utils/mobileResilience';
import { normalizeMobileCartItems } from '../../store/useMobilePosStore';
import VortexMathEngine from '../../utils/VortexMathEngine';
import { canonicalizePaymentMethodCode } from '../../domain/paymentAccounting';
import { resolvePriceListUnitPrice } from '../../utils/format';
import cloudAuthAndDataService from '../../services/cloudAuthAndDataService';

const round2 = (v) => VortexMathEngine.round(v, 2);

/**
 * Normaliza etiquetas de UI o alias legados a IDs canónicos del backend
 * delegando en la fuente única de verdad src/domain/paymentAccounting.js.
 */
export function canonicalizeMobilePaymentMethod(rawMethod) {
  const clean = String(rawMethod || '').trim();
  if (!clean) return 'cash_usd';
  const code = canonicalizePaymentMethodCode(clean);
  if (code === 'otros') {
    return clean
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/\s+/g, '_');
  }
  return code;
}

export function stripMobileProductSuffix(rawId) {
  return String(rawId || '').replace(/__bulk$|__mid$|__pres_.*$|__wpres_.*$|__srv_.*$/, '');
}

/**
 * useMobileCheckoutFlow
 * Hook modularizado para cálculo de promociones, totales multimoneda (USD/VES + IVA/IGTF dinámicos),
 * cotizaciones (con respaldo offline) y despacho de ventas online/offline con idempotencia UUID v4.
 */
export function useMobileCheckoutFlow({
  cart,
  setCart,
  promotions,
  cartDiscountPercent,
  setCartDiscountPercent,
  discountSupervisorApprovalId,
  setDiscountSupervisorApprovalId,
  exchangeRate,
  lockedExchangeRate = null,
  businessInfo,
  documentType,
  setDocumentType,
  checkoutMode,
  setCheckoutMode,
  splitPayments,
  setSplitPayments,
  selectedMethod,
  setSelectedMethod,
  amountPaidUSD,
  setAmountPaidUSD,
  amountPaidBS,
  setAmountPaidBS,
  paymentReference,
  setPaymentReference,
  isProcessingSale,
  setIsProcessingSale,
  setIsCheckoutOpen,
  setIsMobileCartOpen,
  setIsThermalPrinterModalOpen,
  setPrintedReceipt,
  setSalesHistory,
  setPendingSalesCount,
  setProducts,
  productsMap,
  getCleanProductId,
  getProductUnitsMultiplier,
  customers,
  priceLists = [],
  activeQuotationId = null,
  setActiveQuotationId = null,
  selectedCustomer = null,
  setSelectedCustomer,
  setSelectedTable,
  orderNotes = '',
  setOrderNotes,
  customerName,
  setCustomerName,
  customerDoc,
  setCustomerDoc,
  customerPhone = '',
  setCustomerPhone,
  shareReceiptWhatsApp = null,
  isDollarCountry,
  autoPrint,
  canApplyDiscounts = true,
  user,
  requestSupervisorAuth,
  showToast
}) {
  const isProcessingSaleRef = useRef(false);
  const isSavingQuotationRef = useRef(false);
  const pendingTxIdRef = useRef({ cartKey: '', txId: '' });

  const effectiveRate = useMemo(() => {
    const locked = Number(lockedExchangeRate);
    if (locked > 0) return locked;
    const live = Number(exchangeRate);
    return live > 0 ? live : 1;
  }, [lockedExchangeRate, exchangeRate]);

  const effectiveBinanceRate = useMemo(() => {
    const raw = Number(businessInfo?.binanceRate ?? businessInfo?.taxConfig?.binanceRate ?? 0);
    return Number.isFinite(raw) && raw > 0 ? raw : effectiveRate;
  }, [businessInfo, effectiveRate]);

  const effectiveEuroRate = useMemo(() => {
    const raw = Number(businessInfo?.euroRate ?? businessInfo?.taxConfig?.euroRate ?? 0);
    return Number.isFinite(raw) && raw > 0 ? raw : 0;
  }, [businessInfo]);

  const convertBinanceUsdtToUsd = useCallback((usdtAmount) => {
    const amt = Number(usdtAmount) || 0;
    if (amt <= 0) return 0;
    if (!isDollarCountry && effectiveBinanceRate > 0 && effectiveRate > 0 && Math.abs(effectiveBinanceRate - effectiveRate) > 0.0001) {
      const bsEq = round2(VortexMathEngine.multiply(amt, effectiveBinanceRate));
      return round2(VortexMathEngine.divide(bsEq, effectiveRate));
    }
    return round2(amt);
  }, [isDollarCountry, effectiveBinanceRate, effectiveRate]);

  const convertEuroToUsd = useCallback((eurAmount) => {
    const amt = Number(eurAmount) || 0;
    if (amt <= 0) return 0;
    if (!isDollarCountry && effectiveEuroRate > 0 && effectiveRate > 0) {
      const bsEq = round2(VortexMathEngine.multiply(amt, effectiveEuroRate));
      return round2(VortexMathEngine.divide(bsEq, effectiveRate));
    }
    return round2(amt);
  }, [isDollarCountry, effectiveEuroRate, effectiveRate]);

  const regionCfg = useMemo(() => getRegionConfig(businessInfo?.country), [businessInfo?.country]);

  const { isIvaEnabled, effectiveIvaRate, taxLabel } = useMemo(() => {
    const enabled = businessInfo?.taxConfig?.ivaEnabled !== undefined
      ? Boolean(businessInfo.taxConfig.ivaEnabled)
      : (businessInfo?.ivaEnabled !== undefined ? Boolean(businessInfo.ivaEnabled) : true);
    const rawRate = businessInfo?.taxConfig?.ivaRate ?? businessInfo?.ivaRate ?? businessInfo?.taxRate ?? regionCfg.defaultTaxRate;
    const parsedRate = Number(rawRate);
    const rate = enabled && Number.isFinite(parsedRate) && parsedRate >= 0 ? parsedRate : 0;
    const label = businessInfo?.taxConfig?.taxLabel || businessInfo?.taxLabel || regionCfg.taxLabel || 'IVA';
    return { isIvaEnabled: enabled, effectiveIvaRate: rate, taxLabel: label };
  }, [businessInfo, regionCfg]);

  const canonicalSelectedMethod = useMemo(() => {
    if (checkoutMode === 'split') return 'mixto';
    return canonicalizeMobilePaymentMethod(selectedMethod);
  }, [checkoutMode, selectedMethod]);

  const dominantSplitPaymentHint = useMemo(() => {
    if (checkoutMode !== 'split' || !splitPayments) return null;
    const candidates = [
      { method: 'cash_usd', usd: parseFloat(splitPayments.cash_usd) || 0 },
      { method: 'cash_eur', usd: convertEuroToUsd(parseFloat(splitPayments.cash_eur) || 0) },
      { method: 'cash_bs', usd: VortexMathEngine.divide(parseFloat(splitPayments.cash_bs) || 0, effectiveRate) },
      { method: 'pago_movil', usd: VortexMathEngine.divide(parseFloat(splitPayments.pago_movil) || 0, effectiveRate) },
      { method: 'debit', usd: isDollarCountry ? (parseFloat(splitPayments.tarjeta) || 0) : VortexMathEngine.divide(parseFloat(splitPayments.tarjeta) || 0, effectiveRate) },
      { method: 'zelle', usd: parseFloat(splitPayments.zelle) || 0 },
      { method: 'binance_usdt', usd: convertBinanceUsdtToUsd(parseFloat(splitPayments.binance) || 0) },
      { method: 'fiado', usd: parseFloat(splitPayments.credito) || 0 }
    ].filter((c) => c.usd > 0);
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => b.usd - a.usd);
    return candidates[0].method;
  }, [checkoutMode, splitPayments, convertEuroToUsd, convertBinanceUsdtToUsd, effectiveRate, isDollarCountry]);

  const activePriceList = useMemo(() => {
    const plId = selectedCustomer?.priceListId ? String(selectedCustomer.priceListId) : null;
    if (!plId || !Array.isArray(priceLists) || priceLists.length === 0) return null;
    return priceLists.find((pl) => String(pl.id) === plId && pl.isActive !== false) || null;
  }, [selectedCustomer?.priceListId, priceLists]);

  const safeCart = useMemo(() => {
    const baseItems = normalizeMobileCartItems(cart);
    if (!activePriceList) return baseItems;
    return baseItems.map((item) => {
      const prod = item?.product;
      if (!prod || prod.isCustom || prod.isService || prod._fromQuotation) return item;
      const basePrice = Number(prod._baseUnitPrice ?? prod.price ?? prod.precio ?? 0);
      if (basePrice <= 0) return item;
      const isBaseUnitItem = !prod.isBulk && !prod.isMidBulk && !prod.presentationId;
      const nextPrice = resolvePriceListUnitPrice({
        basePrice,
        activePriceList,
        productId: prod.productId || prod.id,
        quantity: item.quantity,
        isBaseUnitItem
      });
      if (Math.abs(nextPrice - Number(prod.price || prod.precio || 0)) <= 0.0001) return item;
      return {
        ...item,
        product: {
          ...prod,
          _baseUnitPrice: basePrice,
          price: nextPrice,
          precio: nextPrice
        }
      };
    });
  }, [cart, activePriceList]);

  const promoResult = useMemo(() => {
    const flattenedItems = safeCart.map(item => ({
      ...item.product,
      id: item.product.id,
      productId: stripMobileProductSuffix(item.product.productId || item.product.id),
      name: item.product.name || item.product.nombre,
      price: Number(item.product.price || item.product.precio || 0),
      quantity: Number(item.quantity) || 1,
      category: item.product.category || item.product.categoria || ''
    }));
    const paymentHint = checkoutMode === 'express' ? canonicalSelectedMethod : dominantSplitPaymentHint;
    return evaluateCartPromotions(flattenedItems, promotions, paymentHint);
  }, [safeCart, promotions, checkoutMode, canonicalSelectedMethod, dominantSplitPaymentHint]);

  const {
    rawSubtotalUSD,
    totalPromoSavings,
    cartDiscountAmountUSD,
    subtotalUSD,
    enrichedCart,
    taxUSD,
    baseImponibleUSD,
    totalUSD,
    totalBS,
    totalItemsCount
  } = useMemo(() => {
    const rawSub = round2(
      VortexMathEngine.add(
        safeCart.map((item) => VortexMathEngine.multiply(Number(item.product.price || item.product.precio || 0), Number(item.quantity || 1)))
      )
    );
    const promoSavings = round2(promoResult.totalPromoSavings || 0);
    const subBeforeDisc = promoResult.finalCartSubtotal !== undefined ? round2(promoResult.finalCartSubtotal) : rawSub;
    const cartDisc = round2(VortexMathEngine.multiply(subBeforeDisc, VortexMathEngine.divide(Number(cartDiscountPercent || 0), 100)));
    const subUSD = round2(Math.max(0, VortexMathEngine.subtract(subBeforeDisc, cartDisc)));

    const promoItems = Array.isArray(promoResult.itemsWithPromotions) ? promoResult.itemsWithPromotions : [];
    const enriched = safeCart.map((item, idx) => {
      const promoItem = promoItems[idx] && String(promoItems[idx].id) === String(item.product.id)
        ? promoItems[idx]
        : promoItems.find(p => String(p.id) === String(item.product.id));
      const fallbackSub = VortexMathEngine.multiply(Number(item.product.price || item.product.precio || 0), Number(item.quantity || 1));
      return {
        ...item,
        appliedPromoName: promoItem?.appliedPromoName || null,
        promoDiscount: round2(promoItem?.promoDiscount || 0),
        finalSubtotal: round2(promoItem?.finalSubtotal ?? fallbackSub)
      };
    });

    const taxableSubBeforeDisc = VortexMathEngine.add(
      enriched.map((item) => {
        const isExempt = item.product.taxStatus === 'exento' || Boolean(item.product.isExempt) || Boolean(item.product.is_exempt) || Boolean(item.product.taxExempt);
        return isExempt ? 0 : Number(item.finalSubtotal || 0);
      })
    );

    const discRatio = subBeforeDisc > 0 ? VortexMathEngine.divide(subUSD, subBeforeDisc) : 1;
    const effTaxable = round2(VortexMathEngine.multiply(taxableSubBeforeDisc, discRatio));

    const ivaDivisor = VortexMathEngine.add([1, VortexMathEngine.divide(effectiveIvaRate, 100)]);
    const tUSD = (isIvaEnabled && effectiveIvaRate > 0)
      ? round2(Math.max(0, VortexMathEngine.subtract(effTaxable, VortexMathEngine.divide(effTaxable, ivaDivisor))))
      : 0;
    const baseImp = round2(Math.max(0, VortexMathEngine.subtract(effTaxable, tUSD)));
    const exUSD = round2(Math.max(0, VortexMathEngine.subtract(subUSD, effTaxable)));
    const totUSD = subUSD;
    const totBS = round2(VortexMathEngine.multiply(totUSD, effectiveRate));
    const totItems = VortexMathEngine.add(safeCart.map((item) => Number(item.quantity || 0)));

    return {
      rawSubtotalUSD: rawSub,
      totalPromoSavings: promoSavings,
      subtotalBeforeDiscountUSD: subBeforeDisc,
      cartDiscountAmountUSD: cartDisc,
      subtotalUSD: subUSD,
      enrichedCart: enriched,
      taxableSubtotalBeforeDiscountUSD: taxableSubBeforeDisc,
      effectiveTaxableUSD: effTaxable,
      taxUSD: tUSD,
      baseImponibleUSD: baseImp,
      exemptUSD: exUSD,
      totalUSD: totUSD,
      totalBS: totBS,
      totalItemsCount: totItems
    };
  }, [safeCart, promoResult, cartDiscountPercent, effectiveRate, isIvaEnabled, effectiveIvaRate]);

  const isIgtfEnabled = Boolean(
    businessInfo?.taxConfig?.igtfEnabled !== undefined
      ? businessInfo.taxConfig.igtfEnabled
      : (businessInfo?.igtfEnabled !== undefined ? businessInfo.igtfEnabled : regionCfg.hasIgtf)
  );
  const igtfRatePct = useMemo(() => {
    if (!isIgtfEnabled) return 0;
    const raw = businessInfo?.taxConfig?.igtfRate ?? businessInfo?.igtfRate ?? regionCfg.defaultIgtfRate;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }, [isIgtfEnabled, businessInfo, regionCfg]);

  const isBinanceIgtfEnabled = Boolean(
    businessInfo?.binanceIgtfEnabled ?? businessInfo?.taxConfig?.binanceIgtfEnabled
  );

  const currentIgtfUSD = useMemo(() => {
    if (!isIgtfEnabled || igtfRatePct <= 0 || documentType === 'cotizacion' || totalUSD <= 0) return 0;
    const rateFrac = VortexMathEngine.divide(igtfRatePct, 100);
    const factor = VortexMathEngine.add([1, rateFrac]);
    if (checkoutMode === 'split') {
      const sUsd = parseFloat(splitPayments.cash_usd) || 0;
      const sEurUsd = convertEuroToUsd(parseFloat(splitPayments.cash_eur) || 0);
      const sBinanceUsd = isBinanceIgtfEnabled ? convertBinanceUsdtToUsd(parseFloat(splitPayments.binance) || 0) : 0;
      const foreignSubjectTotal = VortexMathEngine.add([sUsd, sEurUsd, sBinanceUsd]);
      if (foreignSubjectTotal <= 0) return 0;
      const appliedPrincipal = Math.min(totalUSD, VortexMathEngine.divide(foreignSubjectTotal, factor));
      return round2(VortexMathEngine.multiply(appliedPrincipal, rateFrac));
    }

    const methodNorm = canonicalSelectedMethod;
    const isCrypto = methodNorm === 'binance_usdt';
    const isExemptUsd = methodNorm === 'zelle' || methodNorm === 'fiado' || (isCrypto && !isBinanceIgtfEnabled);
    const isVesOnly = ['cash_bs', 'pago_movil', 'debit', 'biopago', 'transfer'].includes(methodNorm);
    if (isExemptUsd || isVesOnly) return 0;

    const enteredUsdRaw = parseFloat(amountPaidUSD) || 0;
    const enteredUsd = methodNorm === 'cash_eur'
      ? convertEuroToUsd(enteredUsdRaw)
      : (isCrypto ? convertBinanceUsdtToUsd(enteredUsdRaw) : enteredUsdRaw);
    const enteredBs = parseFloat(amountPaidBS) || 0;

    if (methodNorm === 'mixto') {
      if (enteredUsd <= 0) return 0;
      const appliedPrincipal = Math.min(totalUSD, VortexMathEngine.divide(enteredUsd, factor));
      return round2(VortexMathEngine.multiply(appliedPrincipal, rateFrac));
    }
    if (enteredBs > 0 && enteredUsd <= 0) return 0;
    if (enteredUsd > 0) {
      const appliedPrincipal = Math.min(totalUSD, VortexMathEngine.divide(enteredUsd, factor));
      return round2(VortexMathEngine.multiply(appliedPrincipal, rateFrac));
    }
    return round2(VortexMathEngine.multiply(totalUSD, rateFrac));
  }, [isIgtfEnabled, isBinanceIgtfEnabled, igtfRatePct, documentType, totalUSD, checkoutMode, splitPayments, canonicalSelectedMethod, amountPaidUSD, amountPaidBS, convertEuroToUsd, convertBinanceUsdtToUsd]);

  const totalDueUSD = useMemo(() => round2(VortexMathEngine.add([totalUSD, currentIgtfUSD])), [totalUSD, currentIgtfUSD]);
  const totalDueBS = useMemo(() => round2(VortexMathEngine.multiply(totalDueUSD, effectiveRate)), [totalDueUSD, effectiveRate]);

  const { paidUSD, paidBS, totalPaidInUSD, changeUSD, changeBS } = useMemo(() => {
    const pUSD = parseFloat(amountPaidUSD) || 0;
    const pBS = parseFloat(amountPaidBS) || 0;
    const pForeignInUsd = canonicalSelectedMethod === 'cash_eur'
      ? convertEuroToUsd(pUSD)
      : (canonicalSelectedMethod === 'binance_usdt' ? convertBinanceUsdtToUsd(pUSD) : pUSD);
    const bsInUsd = VortexMathEngine.divide(pBS, effectiveRate);
    const totPaidUSD = VortexMathEngine.add([pForeignInUsd, bsInUsd]);
    const chUSD = round2(Math.max(0, VortexMathEngine.subtract(totPaidUSD, totalDueUSD)));
    const chBS = round2(VortexMathEngine.multiply(chUSD, effectiveRate));
    return { paidUSD: pUSD, paidBS: pBS, totalPaidInUSD: totPaidUSD, changeUSD: chUSD, changeBS: chBS };
  }, [amountPaidUSD, amountPaidBS, canonicalSelectedMethod, convertEuroToUsd, convertBinanceUsdtToUsd, effectiveRate, totalDueUSD]);

  const splitPaidUSD = useMemo(() => {
    const usdCash = parseFloat(splitPayments.cash_usd) || 0;
    const eurUsd = convertEuroToUsd(parseFloat(splitPayments.cash_eur) || 0);
    const zelle = parseFloat(splitPayments.zelle) || 0;
    const binanceUsd = convertBinanceUsdtToUsd(parseFloat(splitPayments.binance) || 0);
    const credit = parseFloat(splitPayments.credito) || 0;
    const bsCash = parseFloat(splitPayments.cash_bs) || 0;
    const pagoMovil = parseFloat(splitPayments.pago_movil) || 0;
    const debitRaw = parseFloat(splitPayments.tarjeta) || 0;
    const debitUsd = isDollarCountry ? debitRaw : VortexMathEngine.divide(debitRaw, effectiveRate);
    const bsTotalInUSD = VortexMathEngine.divide(VortexMathEngine.add([bsCash, pagoMovil]), effectiveRate);
    return VortexMathEngine.add([usdCash, eurUsd, zelle, binanceUsd, credit, debitUsd, bsTotalInUSD]);
  }, [splitPayments, effectiveRate, isDollarCountry, convertEuroToUsd, convertBinanceUsdtToUsd]);

  const splitRemainingUSD = useMemo(() => round2(Math.max(0, VortexMathEngine.subtract(totalDueUSD, splitPaidUSD))), [totalDueUSD, splitPaidUSD]);
  const splitChangeUSD = useMemo(() => round2(Math.max(0, VortexMathEngine.subtract(splitPaidUSD, totalDueUSD))), [totalDueUSD, splitPaidUSD]);
  const splitChangeBS = useMemo(() => round2(VortexMathEngine.multiply(splitChangeUSD, effectiveRate)), [splitChangeUSD, effectiveRate]);

  const handleApplyDiscount = useCallback((pct) => {
    if (pct > 0 && !canApplyDiscounts) {
      triggerHaptic(30);
      playErrorSound();
      showToast('⚠️ No tienes permisos para aplicar descuentos');
      return;
    }
    if (pct > 10) {
      requestSupervisorAuth(
        'Autorizar Descuento Especial',
        `Descuento del ${pct}% requiere aprobación de supervisor`,
        (approvalData) => {
          setCartDiscountPercent(pct);
          setDiscountSupervisorApprovalId(approvalData?.id || null);
          showToast(`✅ Descuento de ${pct}% autorizado`);
        },
        'HIGH_DISCOUNT'
      );
    } else {
      setCartDiscountPercent(pct);
      if (pct === 0) setDiscountSupervisorApprovalId(null);
    }
  }, [canApplyDiscounts, requestSupervisorAuth, setCartDiscountPercent, setDiscountSupervisorApprovalId, showToast]);

  const handleSelectPaymentMethod = useCallback((method) => {
    setSelectedMethod(method);
    const canon = canonicalizeMobilePaymentMethod(method);
    const igtfMultiplier = VortexMathEngine.add([1, VortexMathEngine.divide(igtfRatePct, 100)]);
    if (['cash_bs', 'pago_movil', 'debit', 'biopago', 'transfer'].includes(canon)) {
      setAmountPaidBS(totalBS.toFixed(2));
      setAmountPaidUSD('');
    } else if (canon === 'cash_usd') {
      const usdDue = isIgtfEnabled && igtfRatePct > 0 ? round2(VortexMathEngine.multiply(totalUSD, igtfMultiplier)) : totalUSD;
      setAmountPaidUSD(usdDue.toFixed(2));
      setAmountPaidBS('');
    } else if (canon === 'cash_eur') {
      const usdDue = isIgtfEnabled && igtfRatePct > 0 ? round2(VortexMathEngine.multiply(totalUSD, igtfMultiplier)) : totalUSD;
      const eurDue = (!isDollarCountry && effectiveEuroRate > 0)
        ? round2(VortexMathEngine.divide(VortexMathEngine.multiply(usdDue, effectiveRate), effectiveEuroRate))
        : usdDue;
      setAmountPaidUSD(eurDue.toFixed(2));
      setAmountPaidBS('');
    } else if (canon === 'binance_usdt') {
      const usdDue = (isIgtfEnabled && isBinanceIgtfEnabled && igtfRatePct > 0)
        ? round2(VortexMathEngine.multiply(totalUSD, igtfMultiplier))
        : totalUSD;
      const usdtDue = (!isDollarCountry && effectiveBinanceRate > 0 && Math.abs(effectiveBinanceRate - effectiveRate) > 0.0001)
        ? round2(VortexMathEngine.divide(VortexMathEngine.multiply(usdDue, effectiveRate), effectiveBinanceRate))
        : usdDue;
      setAmountPaidUSD(usdtDue.toFixed(2));
      setAmountPaidBS('');
    } else if (canon === 'zelle') {
      setAmountPaidUSD(totalUSD.toFixed(2));
      setAmountPaidBS('');
    } else if (canon === 'mixto') {
      const halfUSD = VortexMathEngine.divide(totalUSD, 2);
      const halfIgtf = isIgtfEnabled && igtfRatePct > 0
        ? round2(VortexMathEngine.multiply(halfUSD, VortexMathEngine.divide(igtfRatePct, 100)))
        : 0;
      setAmountPaidUSD(round2(VortexMathEngine.add([halfUSD, halfIgtf])).toFixed(2));
      setAmountPaidBS(round2(VortexMathEngine.multiply(halfUSD, effectiveRate)).toFixed(2));
    } else if (canon === 'fiado') {
      setAmountPaidUSD('0.00');
      setAmountPaidBS('0.00');
    }
  }, [setSelectedMethod, totalBS, setAmountPaidBS, setAmountPaidUSD, isIgtfEnabled, isBinanceIgtfEnabled, totalUSD, igtfRatePct, effectiveRate, effectiveBinanceRate, effectiveEuroRate, isDollarCountry]);

  const resetCheckoutTransientState = useCallback(() => {
    pendingTxIdRef.current = { cartKey: '', txId: '' };
    setCart([]);
    setCartDiscountPercent(0);
    setDiscountSupervisorApprovalId(null);
    setIsCheckoutOpen(false);
    setIsMobileCartOpen(false);
    setPaymentReference('');
    setAmountPaidUSD('');
    setAmountPaidBS('');
    if (typeof setSplitPayments === 'function') {
      setSplitPayments({ cash_usd: '', cash_eur: '', cash_bs: '', pago_movil: '', tarjeta: '', zelle: '', binance: '', credito: '', refs: {} });
    }
    if (typeof setCheckoutMode === 'function') setCheckoutMode('express');
    if (typeof setDocumentType === 'function') setDocumentType('factura');
    if (typeof setSelectedCustomer === 'function') setSelectedCustomer(null);
    if (typeof setSelectedTable === 'function') setSelectedTable(null);
    if (typeof setOrderNotes === 'function') setOrderNotes('');
    if (typeof setCustomerName === 'function') setCustomerName('Consumidor Final');
    if (typeof setCustomerDoc === 'function') setCustomerDoc(isDollarCountry ? '0000000000' : 'V-00000000');
    if (typeof setCustomerPhone === 'function') setCustomerPhone('');
  }, [
    setCart, setCartDiscountPercent, setDiscountSupervisorApprovalId,
    setIsCheckoutOpen, setIsMobileCartOpen, setPaymentReference,
    setAmountPaidUSD, setAmountPaidBS, setSplitPayments, setCheckoutMode,
    setDocumentType, setSelectedCustomer, setSelectedTable, setOrderNotes,
    setCustomerName, setCustomerDoc, setCustomerPhone, isDollarCountry
  ]);

  const openQuotationWhatsApp = useCallback((quoteId) => {
    const taxLine = isIvaEnabled && effectiveIvaRate > 0
      ? [`${taxLabel} (${effectiveIvaRate}%): $${taxUSD.toFixed(2)}`]
      : [];
    const bsLines = !isDollarCountry
      ? [
          `*TOTAL BS: Bs. ${totalBS.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}*`,
          `Tasa Oficial: Bs. ${effectiveRate.toFixed(2)}`
        ]
      : [];
    const lines = [
      `📋 *PRESUPUESTO / COTIZACIÓN*`,
      `Comercio: *${businessInfo?.name || 'Isaac POS'}*`,
      `Nº Presupuesto: *${quoteId}*`,
      `Fecha: ${new Date().toLocaleDateString('es-VE')} ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
      `Cliente: *${customerName || 'Consumidor Final'}* ${customerDoc ? `(${customerDoc})` : ''}`,
      `--------------------------------`,
      ...enrichedCart.map(i => `• ${i.quantity}x ${i.product.name || i.product.nombre} = $${Number(i.finalSubtotal).toFixed(2)}`),
      `--------------------------------`,
      `Subtotal: $${subtotalUSD.toFixed(2)}`,
      ...taxLine,
      `*TOTAL USD: $${totalUSD.toFixed(2)}*`,
      ...bsLines,
      `--------------------------------`,
      `*Validez de la oferta: 7 días continuos*`,
      `¡Gracias por su consulta!`
    ];
    const encoded = encodeURIComponent(lines.join('\n'));
    try {
      window.open(`https://wa.me/?text=${encoded}`, '_blank');
    } catch (_openErr) {
      /* Entorno sin window.open */
    }
  }, [isIvaEnabled, effectiveIvaRate, taxLabel, taxUSD, isDollarCountry, totalBS, effectiveRate, businessInfo?.name, customerName, customerDoc, enrichedCart, subtotalUSD, totalUSD]);

  const handleSaveQuotation = useCallback(async () => {
    if (isSavingQuotationRef.current || safeCart.length === 0) return;
    isSavingQuotationRef.current = true;
    setIsProcessingSale(true);

    const resolvedCustomerObj = selectedCustomer
      || (Array.isArray(customers) ? customers.find(c => c.name === customerName) : null)
      || null;
    const resolvedCustomerId = resolvedCustomerObj?.id || null;
    const validUntilIso = new Date(Date.now() + 7 * 86400000).toISOString();

    const quotationData = {
      customerId: resolvedCustomerId,
      customerName: customerName || 'Consumidor Final',
      customerDocument: customerDoc || '',
      customerPhone: customerPhone || resolvedCustomerObj?.phone || '',
      customerEmail: resolvedCustomerObj?.email || '',
      notes: orderNotes ? String(orderNotes).trim() : '',
      exchangeRate: effectiveRate,
      items: enrichedCart.map(item => ({
        productId: stripMobileProductSuffix(item.product.productId || item.product.id),
        name: item.product.name || item.product.nombre,
        sku: item.product.sku || '',
        stockUnit: item.product.stockUnit || 'u',
        isFractional: Boolean(item.product.isFractional),
        quantity: Number(item.quantity),
        price: Number(item.product.price || item.product.precio || 0),
        promoDiscount: Number(item.promoDiscount || 0),
        subtotal: Number(item.finalSubtotal || 0)
      })),
      subtotal: Number(subtotalUSD.toFixed(2)),
      discount: Number(cartDiscountAmountUSD.toFixed(2)) || 0,
      discountPercent: Number(cartDiscountPercent) || 0,
      tax: Number(taxUSD.toFixed(2)),
      total: Number(totalUSD.toFixed(2)),
      validUntil: validUntilIso,
      expiresAt: validUntilIso,
      status: 'pending',
      date: new Date().toISOString()
    };

    const presentSavedQuotation = (savedQuote) => {
      const qNum = savedQuote.quotationNumber || savedQuote.id || `COT-${Date.now().toString().slice(-6)}`;
      primaryDb.put('quotations', { ...savedQuote, id: savedQuote.id || qNum }).catch(() => {});
      if (typeof shareReceiptWhatsApp === 'function') {
        shareReceiptWhatsApp({
          ...savedQuote,
          documentType: 'cotizacion',
          quotationNumber: qNum,
          invoiceNumber: qNum,
          totalUSD: Number(savedQuote.total ?? totalUSD),
          totalBS: Number(savedQuote.total ?? totalUSD) * effectiveRate,
          customerDoc: savedQuote.customerDocument || customerDoc || '',
          customerPhone: savedQuote.customerPhone || customerPhone || resolvedCustomerObj?.phone || ''
        });
      } else {
        openQuotationWhatsApp(qNum);
      }
    };

    try {
      const res = await api.post('/quotations', quotationData, { timeout: 4500 });
      const quote = res.data?.quotation || res.data || {};
      const mergedQuote = { ...quotationData, ...quote };
      showToast(`✅ Cotización ${mergedQuote.quotationNumber || ''} guardada`);
      presentSavedQuotation(mergedQuote);
      resetCheckoutTransientState();
    } catch (err) {
      const httpStatus = err?.response?.status;
      if (httpStatus && httpStatus >= 400 && httpStatus < 500) {
        const msg = err?.response?.data?.error || err?.response?.data?.message || 'Cotización rechazada por el servidor';
        showToast(`⚠️ ${msg}`);
        return;
      }

      const offlineQuoteId = `COT-OFF-${Date.now().toString().slice(-6)}`;
      let queuedOk = false;
      try {
        await primaryDb.put('syncQueue', {
          id: `quote_sync_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          tempLocalId: offlineQuoteId,
          endpoint: '/quotations',
          method: 'POST',
          payload: quotationData,
          createdAt: new Date().toISOString()
        });
        queuedOk = true;
      } catch (queueErr) {
        console.warn('[useMobileCheckoutFlow] Error respaldando cotización offline:', queueErr?.message || queueErr);
      }

      if (!queuedOk) {
        showToast('❌ No se pudo guardar la cotización offline. Intenta nuevamente.');
        return;
      }

      showToast(`⚡ Cotización ${offlineQuoteId} respaldada offline y lista para PDF/WhatsApp`);
      presentSavedQuotation({
        ...quotationData,
        id: offlineQuoteId,
        quotationNumber: offlineQuoteId,
        isOffline: true
      });
      resetCheckoutTransientState();
    } finally {
      isSavingQuotationRef.current = false;
      setIsProcessingSale(false);
    }
  }, [
    safeCart.length, setIsProcessingSale, selectedCustomer, customers,
    customerName, customerDoc, customerPhone, orderNotes, effectiveRate, enrichedCart, subtotalUSD,
    cartDiscountAmountUSD, cartDiscountPercent, taxUSD, totalUSD,
    showToast, shareReceiptWhatsApp, openQuotationWhatsApp, resetCheckoutTransientState
  ]);

  const activeCurrencyMode = businessInfo?.currencyMode || localStorage.getItem('pos_currency_mode') || (isDollarCountry ? 'USD' : 'BOTH');

  const handlePrintBluetoothReceipt = useCallback(async (sale) => {
    if (!sale) return;
    try {
      const activePrinter = typeof mobilePrinterService.getActivePrinterSummary === 'function'
        ? mobilePrinterService.getActivePrinterSummary()
        : null;
      const isNative = typeof mobilePrinterService.isNativePlatform === 'function'
        && mobilePrinterService.isNativePlatform();

      if (isNative && activePrinter && !activePrinter.configured) {
        triggerHaptic(20);
        showToast('⚙️ Selecciona tu impresora Bluetooth o Wi-Fi primero');
        setIsThermalPrinterModalOpen(true);
        return;
      }

      const paperWidth = localStorage.getItem('pos_mobile_paper_width') || '58mm';
      mobilePrinterService.enqueueSalePrint({
        sale,
        businessSettings: {
          ...businessInfo,
          receiptWidth: paperWidth
        },
        exchangeRate: effectiveRate,
        currencyMode: activeCurrencyMode
      });
      triggerHaptic(15);
      playScanSound();
      showToast(
        activePrinter?.configured
          ? `🖨️ Imprimiendo en ${activePrinter.label}`
          : '🖨️ Enviado a la cola de impresión térmica'
      );
    } catch (printErr) {
      showToast(`❌ Error al imprimir por Bluetooth: ${printErr?.message || 'Impresora no disponible'}`);
      setIsThermalPrinterModalOpen(true);
    }
  }, [businessInfo, effectiveRate, activeCurrencyMode, showToast, setIsThermalPrinterModalOpen]);

  const handleConfirmSale = useCallback(async (overrideOptions = {}) => {
    if (isProcessingSaleRef.current || isProcessingSale) return;
    if (safeCart.length === 0) return;
    isProcessingSaleRef.current = true;
    try {
      const isOneTapExact = Boolean(overrideOptions?.oneTapExactCash);
      if (!isOneTapExact && documentType === 'cotizacion') {
        await handleSaveQuotation();
        return;
      }

      const effectiveDocType = isOneTapExact ? 'factura' : documentType;
      const effectiveMode = isOneTapExact ? 'express' : checkoutMode;
      const effectiveSelectedMethodNorm = isOneTapExact ? 'cash_usd' : canonicalSelectedMethod;
      const effectivePaidUsdVal = isOneTapExact ? 0 : paidUSD;
      const effectivePaidBsVal = isOneTapExact ? 0 : paidBS;
      const oneTapIgtfUsd = (isOneTapExact && isIgtfEnabled && igtfRatePct > 0 && totalUSD > 0)
        ? round2(VortexMathEngine.multiply(totalUSD, VortexMathEngine.divide(igtfRatePct, 100)))
        : 0;
      const effectiveTotalDueUSD = isOneTapExact
        ? round2(VortexMathEngine.add([totalUSD, oneTapIgtfUsd]))
        : totalDueUSD;
      const effectiveTotalDueBS = isOneTapExact
        ? round2(VortexMathEngine.multiply(effectiveTotalDueUSD, effectiveRate))
        : totalDueBS;
      const effectiveIgtfUsd = isOneTapExact ? oneTapIgtfUsd : currentIgtfUSD;

      const resolvedCustomerId = selectedCustomer?.id
        || (customerName && customerName !== 'Consumidor Final' && Array.isArray(customers)
          ? customers.find(c => c.name === customerName)?.id || null
          : null);

      // Bloqueo estricto de venta a crédito (fiado) sin cliente real registrado
      const hasCreditPayment = effectiveMode === 'split'
        ? (parseFloat(splitPayments.credito) || 0) > 0
        : effectiveSelectedMethodNorm === 'fiado';
      if (hasCreditPayment && !resolvedCustomerId) {
        triggerHaptic(30);
        playErrorSound();
        showToast('⚠️ Debes seleccionar un cliente registrado para procesar una venta a crédito (Fiado)');
        return;
      }

      if (effectiveMode === 'split') {
        if (VortexMathEngine.subtract(effectiveTotalDueUSD, splitPaidUSD) > 0.01) {
          triggerHaptic(30);
          playErrorSound();
          showToast(`⚠️ Pago incompleto: faltan $${Math.max(0, VortexMathEngine.subtract(effectiveTotalDueUSD, splitPaidUSD)).toFixed(2)}`);
          return;
        }
      } else if (!isOneTapExact && effectiveSelectedMethodNorm !== 'fiado') {
        const hasEnteredTender = String(amountPaidUSD || '').trim() !== '' || String(amountPaidBS || '').trim() !== '';
        if (hasEnteredTender && VortexMathEngine.subtract(effectiveTotalDueUSD, totalPaidInUSD) > 0.01) {
          triggerHaptic(30);
          playErrorSound();
          showToast(`⚠️ Monto recibido insuficiente: faltan $${Math.max(0, VortexMathEngine.subtract(effectiveTotalDueUSD, totalPaidInUSD)).toFixed(2)}`);
          return;
        }
      }

      const splitRefs = (splitPayments && typeof splitPayments.refs === 'object' && splitPayments.refs) ? splitPayments.refs : {};
      const cleanRef = isOneTapExact ? '' : (paymentReference ? String(paymentReference).trim() : '');
      const getSplitRef = (key) => String(splitRefs[key] || cleanRef || '').trim();

      if (effectiveMode === 'express') {
        const isExpressRefRequired = ['pago_movil', 'debit', 'zelle', 'transfer', 'biopago', 'binance_usdt'].includes(effectiveSelectedMethodNorm);
        if (isExpressRefRequired && !cleanRef) {
          triggerHaptic(30);
          playErrorSound();
          showToast('⚠️ Ingrese el número de referencia para liquidar este pago');
          return;
        }
      } else {
        const requiredSplitElec = [
          { key: 'pago_movil', label: 'Pago Móvil', amt: parseFloat(splitPayments.pago_movil) || 0 },
          { key: 'tarjeta', label: 'Tarjeta', amt: parseFloat(splitPayments.tarjeta) || 0 },
          { key: 'zelle', label: 'Zelle', amt: parseFloat(splitPayments.zelle) || 0 },
          { key: 'binance', label: 'Binance', amt: parseFloat(splitPayments.binance) || 0 }
        ].filter((e) => e.amt > 0);
        const missingElec = requiredSplitElec.find((e) => !getSplitRef(e.key));
        if (missingElec) {
          triggerHaptic(30);
          playErrorSound();
          showToast(`⚠️ Ingrese el número de referencia para ${missingElec.label}`);
          return;
        }
      }

      setIsProcessingSale(true);

      const cartSignatureKey = [
        enrichedCart.map(i => `${i.product?.productId || i.product?.id}:${i.quantity}:${i.finalSubtotal}`).join('|'),
        effectiveTotalDueUSD.toFixed(2),
        effectiveSelectedMethodNorm,
        resolvedCustomerId || 'cf',
        effectiveDocType
      ].join('::');

      if (pendingTxIdRef.current.cartKey !== cartSignatureKey || !pendingTxIdRef.current.txId) {
        const generatedId = (typeof crypto !== 'undefined' && crypto.randomUUID)
          ? crypto.randomUUID()
          : `tx_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
        pendingTxIdRef.current = { cartKey: cartSignatureKey, txId: generatedId };
      }
      const persistentTransactionId = pendingTxIdRef.current.txId;

    // Detectar si el cajero combinó manualmente USD + Bs en modo Express
    const isExpressDualTender = !isOneTapExact
      && effectiveMode === 'express'
      && effectivePaidUsdVal > 0
      && effectivePaidBsVal > 0
      && effectiveSelectedMethodNorm !== 'fiado';

    const effectiveCanonicalMethod = effectiveMode === 'split'
      ? 'mixto'
      : isExpressDualTender
        ? 'mixto'
        : ((effectiveSelectedMethodNorm === 'cash_usd' && effectivePaidBsVal > 0 && effectivePaidUsdVal <= 0) ? 'cash_bs' : effectiveSelectedMethodNorm);

    const finalChangeUSD = isOneTapExact ? 0 : (effectiveMode === 'split' ? splitChangeUSD : changeUSD);
    const finalChangeBS = isOneTapExact ? 0 : (effectiveMode === 'split' ? splitChangeBS : changeBS);
    const isVesMethod = ['pago_movil', 'cash_bs', 'debit', 'biopago', 'transfer'].includes(effectiveCanonicalMethod);

    const buildBinancePaymentObj = (usdtAmt, ref) => {
      const amountUsdt = round2(usdtAmt);
      const convertedBs = round2(VortexMathEngine.multiply(amountUsdt, effectiveBinanceRate));
      const convertedUsd = convertBinanceUsdtToUsd(amountUsdt);
      return {
        method: 'binance_usdt',
        amount: amountUsdt,
        currency: 'USDT',
        cryptoRate: effectiveBinanceRate,
        convertedAmountBs: convertedBs,
        convertedAmountUsd: convertedUsd,
        reference: ref
      };
    };

    const buildEuroPaymentObj = (eurAmt) => {
      const amountEur = round2(eurAmt);
      const eurRateUsed = effectiveEuroRate > 0 ? effectiveEuroRate : effectiveRate;
      const convertedBs = round2(VortexMathEngine.multiply(amountEur, eurRateUsed));
      const convertedUsd = convertEuroToUsd(amountEur);
      return {
        method: 'cash_eur',
        amount: amountEur,
        currency: 'EUR',
        eurRate: eurRateUsed,
        convertedAmountBs: convertedBs,
        convertedAmountUsd: convertedUsd,
        reference: ''
      };
    };

    let normalizedPaymentMethods = [];

    if (effectiveMode === 'split') {
      const sUsd = parseFloat(splitPayments.cash_usd) || 0;
      const sEur = parseFloat(splitPayments.cash_eur) || 0;
      const sBs = parseFloat(splitPayments.cash_bs) || 0;
      const sPm = parseFloat(splitPayments.pago_movil) || 0;
      const sCard = parseFloat(splitPayments.tarjeta) || 0;
      const sZelle = parseFloat(splitPayments.zelle) || 0;
      const sBinance = parseFloat(splitPayments.binance) || 0;
      const sCred = parseFloat(splitPayments.credito) || 0;

      if (sUsd > 0) normalizedPaymentMethods.push({ method: 'cash_usd', amount: round2(sUsd), currency: 'USD', convertedAmountUsd: round2(sUsd), reference: '' });
      if (sEur > 0) normalizedPaymentMethods.push(buildEuroPaymentObj(sEur));
      if (sBs > 0) normalizedPaymentMethods.push({ method: 'cash_bs', amount: round2(sBs), currency: 'VES', convertedAmountUsd: round2(VortexMathEngine.divide(sBs, effectiveRate)), reference: '' });
      if (sPm > 0) normalizedPaymentMethods.push({ method: 'pago_movil', amount: round2(sPm), currency: 'VES', convertedAmountUsd: round2(VortexMathEngine.divide(sPm, effectiveRate)), reference: getSplitRef('pago_movil') });
      if (sCard > 0) normalizedPaymentMethods.push({
        method: 'debit',
        amount: round2(sCard),
        currency: isDollarCountry ? 'USD' : 'VES',
        convertedAmountUsd: isDollarCountry ? round2(sCard) : round2(VortexMathEngine.divide(sCard, effectiveRate)),
        reference: getSplitRef('tarjeta')
      });
      if (sZelle > 0) normalizedPaymentMethods.push({ method: 'zelle', amount: round2(sZelle), currency: 'USD', convertedAmountUsd: round2(sZelle), reference: getSplitRef('zelle') });
      if (sBinance > 0) normalizedPaymentMethods.push(buildBinancePaymentObj(sBinance, getSplitRef('binance')));
      if (sCred > 0) normalizedPaymentMethods.push({ method: 'fiado', amount: round2(sCred), currency: 'USD', convertedAmountUsd: round2(sCred), reference: '' });
      if (normalizedPaymentMethods.length === 0) {
        normalizedPaymentMethods.push({ method: 'cash_usd', amount: effectiveTotalDueUSD, currency: 'USD', convertedAmountUsd: effectiveTotalDueUSD, reference: '' });
      }
    } else if (effectiveCanonicalMethod === 'mixto') {
      const selectedVesPart = ['pago_movil', 'debit', 'biopago', 'transfer', 'cash_bs'].includes(effectiveSelectedMethodNorm)
        ? effectiveSelectedMethodNorm
        : 'cash_bs';
      const selectedForeignPart = ['zelle', 'binance_usdt', 'cash_eur', 'cash_usd'].includes(effectiveSelectedMethodNorm)
        ? effectiveSelectedMethodNorm
        : 'cash_usd';

      if (effectivePaidUsdVal > 0) {
        if (selectedForeignPart === 'binance_usdt') {
          normalizedPaymentMethods.push(buildBinancePaymentObj(effectivePaidUsdVal, cleanRef));
        } else if (selectedForeignPart === 'cash_eur') {
          normalizedPaymentMethods.push(buildEuroPaymentObj(effectivePaidUsdVal));
        } else {
          normalizedPaymentMethods.push({
            method: selectedForeignPart,
            amount: round2(effectivePaidUsdVal),
            currency: 'USD',
            convertedAmountUsd: round2(effectivePaidUsdVal),
            reference: selectedForeignPart === 'zelle' ? cleanRef : ''
          });
        }
      }
      if (effectivePaidBsVal > 0) {
        normalizedPaymentMethods.push({
          method: selectedVesPart,
          amount: round2(effectivePaidBsVal),
          currency: 'VES',
          convertedAmountUsd: round2(VortexMathEngine.divide(effectivePaidBsVal, effectiveRate)),
          reference: selectedVesPart === 'cash_bs' ? '' : cleanRef
        });
      }
      if (normalizedPaymentMethods.length === 0) {
        normalizedPaymentMethods.push({ method: 'cash_usd', amount: effectiveTotalDueUSD, currency: 'USD', convertedAmountUsd: effectiveTotalDueUSD, reference: '' });
      }
    } else if (effectiveCanonicalMethod === 'binance_usdt') {
      const usdtAmt = effectivePaidUsdVal > 0
        ? effectivePaidUsdVal
        : ((!isDollarCountry && effectiveBinanceRate > 0 && Math.abs(effectiveBinanceRate - effectiveRate) > 0.0001)
            ? round2(VortexMathEngine.divide(effectiveTotalDueBS, effectiveBinanceRate))
            : effectiveTotalDueUSD);
      normalizedPaymentMethods = [buildBinancePaymentObj(usdtAmt, cleanRef)];
    } else if (effectiveCanonicalMethod === 'cash_eur') {
      const eurAmt = effectivePaidUsdVal > 0
        ? effectivePaidUsdVal
        : ((!isDollarCountry && effectiveEuroRate > 0)
            ? round2(VortexMathEngine.divide(effectiveTotalDueBS, effectiveEuroRate))
            : effectiveTotalDueUSD);
      normalizedPaymentMethods = [buildEuroPaymentObj(eurAmt)];
    } else {
      const tenderedAmt = isVesMethod
        ? (effectivePaidBsVal > 0 ? round2(effectivePaidBsVal) : effectiveTotalDueBS)
        : (effectivePaidUsdVal > 0 ? round2(effectivePaidUsdVal) : effectiveTotalDueUSD);
      const appliedAmt = isVesMethod ? effectiveTotalDueBS : effectiveTotalDueUSD;
      normalizedPaymentMethods = [{
        method: effectiveCanonicalMethod,
        amount: tenderedAmt,
        tenderedAmount: tenderedAmt,
        appliedAmount: Math.min(tenderedAmt, appliedAmt),
        currency: isVesMethod ? 'VES' : 'USD',
        convertedAmountUsd: isVesMethod && effectivePaidBsVal > 0 ? round2(VortexMathEngine.divide(effectivePaidBsVal, effectiveRate)) : effectiveTotalDueUSD,
        appliedAmountUsd: effectiveTotalDueUSD,
        reference: cleanRef
      }];
    }

    const receivedAmountFinal = isOneTapExact
      ? effectiveTotalDueUSD
      : (effectiveMode === 'split'
        ? round2(splitPaidUSD > 0 ? splitPaidUSD : effectiveTotalDueUSD)
        : round2(totalPaidInUSD > 0 ? totalPaidInUSD : effectiveTotalDueUSD));

    const activeRegisterId = getActiveMobileRegisterId();
    let activeLocalShiftId = null;
    try {
      const rawShift = localStorage.getItem('pos_mobile_current_shift');
      if (rawShift) {
        const parsedShift = JSON.parse(rawShift);
        if (parsedShift?.id && (!parsedShift.status || parsedShift.status === 'open') && !parsedShift.closedAt) {
          activeLocalShiftId = String(parsedShift.id);
        }
      }
    } catch {
      activeLocalShiftId = null;
    }

    // Desglose exacto de vuelto y montos aplicados netos (evita que pagos mixtos/split inflen el efectivo teórico en Caja)
    const changeBreakdown = [];
    if (finalChangeUSD > 0.005) {
      const hasCashUsdPart = normalizedPaymentMethods.some((p) => p.method === 'cash_usd' && Number(p.amount || 0) > 0);
      const hasCashBsPart = normalizedPaymentMethods.some((p) => p.method === 'cash_bs' && Number(p.amount || 0) > 0);
      if ((isVesMethod || (!hasCashUsdPart && hasCashBsPart)) && !isDollarCountry && finalChangeBS > 0) {
        changeBreakdown.push({ currency: 'VES', method: 'cash_bs', amount: round2(finalChangeBS) });
      } else {
        changeBreakdown.push({ currency: 'USD', method: 'cash_usd', amount: round2(finalChangeUSD) });
      }
    }

    // Calcular appliedAmount / appliedAmountUsd netos sobre cada renglón de pagos mixtos/split
    if (normalizedPaymentMethods.length > 0 && (effectiveMode === 'split' || effectiveCanonicalMethod === 'mixto')) {
      let remChangeUsd = round2(Math.max(0, finalChangeUSD));
      const cashPriority = ['cash_usd', 'cash_bs', 'cash_eur'];
      const orderIndices = normalizedPaymentMethods
        .map((p, idx) => ({ idx, prio: cashPriority.includes(p.method) ? cashPriority.indexOf(p.method) : 99 }))
        .sort((a, b) => a.prio - b.prio)
        .map((x) => x.idx);

      normalizedPaymentMethods = normalizedPaymentMethods.map((p) => {
        const tendered = round2(Number(p.amount || 0));
        const convUsd = round2(Number(p.convertedAmountUsd ?? (p.currency === 'VES' ? VortexMathEngine.divide(tendered, effectiveRate) : tendered)));
        return {
          ...p,
          tenderedAmount: tendered,
          appliedAmount: tendered,
          appliedAmountUsd: convUsd
        };
      });

      for (const idx of orderIndices) {
        if (remChangeUsd <= 0.005) break;
        const p = normalizedPaymentMethods[idx];
        const partUsd = round2(Number(p.appliedAmountUsd || 0));
        if (partUsd <= 0) continue;
        const deductUsd = round2(Math.min(partUsd, remChangeUsd));
        const nextUsd = round2(Math.max(0, partUsd - deductUsd));
        const isPartVes = String(p.currency || '').toUpperCase() === 'VES';
        const nextApplied = isPartVes
          ? round2(Math.max(0, Number(p.appliedAmount || 0) - VortexMathEngine.multiply(deductUsd, effectiveRate)))
          : nextUsd;
        normalizedPaymentMethods[idx] = {
          ...p,
          appliedAmount: nextApplied,
          appliedAmountUsd: nextUsd
        };
        remChangeUsd = round2(Math.max(0, remChangeUsd - deductUsd));
      }
    }

    const salePayload = {
      id: persistentTransactionId,
      clientTransactionId: persistentTransactionId,
      cashShiftId: activeLocalShiftId,
      shiftId: activeLocalShiftId,
      offlineDocumentNumber: `MOV-OFF-${persistentTransactionId.slice(-6).toUpperCase()}`,
      customerId: resolvedCustomerId,
      priceListId: selectedCustomer?.priceListId || null,
      items: enrichedCart.map(item => ({
        productId: stripMobileProductSuffix(item.product.productId || item.product.id),
        name: item.product.name || item.product.nombre,
        sku: item.product.sku || '',
        stockUnit: item.product.stockUnit || 'u',
        quantity: Number(item.quantity),
        price: Number(item.product.price || item.product.precio || 0),
        cost: Number(item.product.cost || item.product.costo || 0),
        category: item.product.category || item.product.categoria || 'General',
        taxStatus: item.product.taxStatus || (item.product.isExempt ? 'exento' : 'gravable'),
        promoDiscount: Number(item.promoDiscount || 0),
        appliedPromoName: item.appliedPromoName || null,
        subtotal: Number(item.finalSubtotal || 0),
        isCustom: Boolean(item.product.isCustom),
        selectedVariant: item.product.selectedVariant || null,
        recipe: item.product.recipe || null,
        batchNumber: item.product.batchNumber || null,
        expirationDate: item.product.expirationDate || null,
        es_controlado: Boolean(item.product.es_controlado),
        presentationId: item.product.presentationId || null,
        presentationName: item.product.presentationName || null,
        factorConversion: Number(item.product.factorConversion || item.product.unitsMultiplier) || 1,
        isBulk: Boolean(item.product.isBulk),
        unitsPerBulk: Number(item.product.unitsPerBulk) || 1,
        bulkPrice: Number(item.product.bulkPrice) || 0,
        bulkUnitName: item.product.bulkUnitName || '',
        isMidBulk: Boolean(item.product.isMidBulk),
        unitsPerMidBulk: Number(item.product.unitsPerMidBulk) || 1,
        midBulkPrice: Number(item.product.midBulkPrice) || 0,
        midBulkUnitName: item.product.midBulkUnitName || ''
      })),
      subtotal: rawSubtotalUSD,
      discount: cartDiscountAmountUSD,
      discountPercent: Number(cartDiscountPercent) || 0,
      promoDiscount: totalPromoSavings,
      appliedPromotions: Array.isArray(promoResult.appliedPromotions) ? promoResult.appliedPromotions : [],
      supervisorApprovalId: discountSupervisorApprovalId || null,
      tax: taxUSD,
      igtf: effectiveIgtfUsd,
      igtfAmount: effectiveIgtfUsd,
      total: effectiveTotalDueUSD,
      exchangeRate: effectiveRate,
      paymentMethod: effectiveCanonicalMethod,
      paymentReference: cleanRef || null,
      paymentMethods: normalizedPaymentMethods,
      receivedAmount: receivedAmountFinal,
      changeAmount: finalChangeUSD,
      changeBreakdown: changeBreakdown.length > 0 ? changeBreakdown : null,
      changeUSD: finalChangeUSD,
      changeBS: finalChangeBS,
      documentType: effectiveDocType || 'factura',
      splitDetails: effectiveMode === 'split' ? splitPayments : null,
      customerName: customerName || 'Consumidor Final',
      customerDoc: customerDoc || (isDollarCountry ? '0000000000' : 'V-00000000'),
      registerId: activeRegisterId,
      terminalId: getTerminalId(),
      notes: (() => {
        const cleanNotes = orderNotes ? String(orderNotes).trim() : '';
        const refPart = cleanRef ? `Ref: ${cleanRef}` : '';
        if (cleanNotes && refPart) return `${cleanNotes} | ${refPart}`;
        if (cleanNotes) return cleanNotes;
        if (refPart) return refPart;
        return effectiveDocType === 'nota_entrega' ? 'Nota de Entrega' : 'Venta Terminal Móvil';
      })()
    };

    const buildInventoryDeductionMap = () => {
      const deductedByCleanId = new Map();
      for (let i = 0; i < safeCart.length; i++) {
        const c = safeCart[i];
        const cleanId = getCleanProductId(c.product.productId || c.product.id);
        if (!cleanId) continue;
        const mult = getProductUnitsMultiplier(c.product);
        const units = Number(c.quantity) * mult;
        deductedByCleanId.set(cleanId, (deductedByCleanId.get(cleanId) || 0) + units);
      }
      return deductedByCleanId;
    };

    const applyReactInventoryDeduction = (deductedByCleanId) => {
      if (deductedByCleanId.size === 0) return;
      setProducts(prev => prev.map(p => {
        const totalUnitsToDeduct = deductedByCleanId.get(String(p.id));
        if (!totalUnitsToDeduct) return p;
        const currentStock = Number(p.stockQuantity ?? p.stock ?? 0);
        const nextStock = Math.max(0, currentStock - totalUnitsToDeduct);
        return { ...p, stockQuantity: nextStock, stock: nextStock };
      }));
    };

    const buildAtomicProductUpdateOps = async (deductedByCleanId) => {
      const ops = [];
      for (const [cleanId, totalUnitsToDeduct] of deductedByCleanId.entries()) {
        const currentProd = (await primaryDb.getById('products', cleanId).catch(() => null)) || productsMap.get(cleanId);
        if (currentProd) {
          const currentStock = Number(currentProd.stockQuantity ?? currentProd.stock ?? 0);
          const newStock = Math.max(0, currentStock - totalUnitsToDeduct);
          ops.push({
            op: 'put',
            storeName: 'products',
            item: { ...currentProd, stockQuantity: newStock, stock: newStock }
          });
        }
      }
      return ops;
    };

    const deductLocalInventory = async () => {
      const deductedByCleanId = buildInventoryDeductionMap();
      applyReactInventoryDeduction(deductedByCleanId);

      try {
        if (deductedByCleanId.size > 0) {
          const productOps = await buildAtomicProductUpdateOps(deductedByCleanId);
          if (productOps.length > 0 && typeof primaryDb.runNativeBatchTransaction === 'function') {
            await primaryDb.runNativeBatchTransaction(productOps);
          } else if (localDb && localDb.products) {
            await localDb.transaction('rw', localDb.products, async () => {
              for (const op of productOps) {
                await localDb.products.put(op.item);
              }
            });
          }
        }
      } catch (caughtErr) {
        console.warn('[useMobileCheckoutFlow] Error en deducción atómica IndexedDB/SQLite:', caughtErr?.message || caughtErr);
      }
    };

    try {
      // Fast-Path Offline / Modo Nube 24/7 (<20ms): evita bloquear esperando timeout TCP cuando el equipo opera offline o sin servidor PC
      const isNavigatorOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
      const isExplicitOfflineMode = typeof localStorage !== 'undefined' && localStorage.getItem('isaac_pos_is_offline_mode') === 'true';
      const isCloudOnly = typeof cloudAuthAndDataService?.isCloudOnlyMode === 'function' && cloudAuthAndDataService.isCloudOnlyMode();
      if (isNavigatorOffline || isExplicitOfflineMode || isCloudOnly) {
        const fastErr = new Error('OFFLINE_FASTPATH_CHECKOUT');
        fastErr.isOfflineFastPath = true;
        throw fastErr;
      }

      const activeBase = String(api?.defaults?.baseURL || '');
      const checkoutTimeoutMs = (activeBase && isRemotePublicUrl(activeBase)) ? 4500 : 2800;
      const res = await api.post('/sales', salePayload, {
        timeout: checkoutTimeoutMs,
        headers: { 'Idempotency-Key': `sale_mob_${String(persistentTransactionId).replace(/[^a-zA-Z0-9_-]/g, '')}` }
      });
      const createdSale = res.data?.sale || res.data || {};
      const invoiceNum = createdSale.invoiceNumber || (effectiveDocType === 'nota_entrega' ? `NE-${Math.floor(100000 + Math.random() * 900000)}` : `FAC-${Math.floor(100000 + Math.random() * 900000)}`);

      const now = new Date();
      const nowIso = now.toISOString();
      const completedSaleRecord = {
        ...salePayload,
        id: String(createdSale.id || persistentTransactionId),
        invoiceNumber: invoiceNum,
        date: nowIso,
        displayTime: now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        created_at: createdSale.createdAt || nowIso,
        items: Array.isArray(salePayload.items) ? [...salePayload.items] : [],
        displayItems: [...enrichedCart],
        subtotalUSD,
        taxUSD,
        igtfUSD: effectiveIgtfUsd,
        baseImponibleUSD,
        totalUSD: effectiveTotalDueUSD,
        totalBS: effectiveTotalDueBS,
        method: effectiveCanonicalMethod,
        changeUSD: finalChangeUSD,
        changeBS: finalChangeBS,
        digitalProvider: createdSale.digitalProvider || null,
        digitalStatus: createdSale.digitalStatus || 'none',
        digitalDocumentNumber: createdSale.digitalDocumentNumber || null,
        digitalControlNumber: createdSale.digitalControlNumber || null,
        digitalSerie: createdSale.digitalSerie || null,
        digitalUrlConsulta: createdSale.digitalUrlConsulta || null,
        status: 'synced',
        isOffline: false
      };

      try {
        await primaryDb.put('sales', completedSaleRecord);
      } catch (caughtErr) {
        console.warn('[useMobileCheckoutFlow] Error guardando venta en BD local:', caughtErr?.message || caughtErr);
      }

      await deductLocalInventory();

      setSalesHistory(prev => [completedSaleRecord, ...prev]);

      // Si esta venta proviene de una cotización cargada al POS, marcarla como convertida en servidor y BD local
      if (activeQuotationId && !String(activeQuotationId).startsWith('COT-OFF-')) {
        api.post(`/quotations/${activeQuotationId}/convert`, { convertedSaleId: completedSaleRecord.id }, { timeout: 4000 }).catch(() => {});
        primaryDb.getById('quotations', activeQuotationId).then((q) => {
          if (q) primaryDb.put('quotations', { ...q, status: 'converted', convertedSaleId: completedSaleRecord.id }).catch(() => {});
        }).catch(() => {});
        setActiveQuotationId?.(null);
      }

      if (autoPrint) {
        mobilePrinterService.enqueueSalePrint({
          sale: completedSaleRecord,
          businessSettings: {
            ...businessInfo,
            receiptWidth: localStorage.getItem('pos_mobile_paper_width') || '58mm'
          },
          exchangeRate: effectiveRate,
          currencyMode: activeCurrencyMode
        });
        setPrintedReceipt(completedSaleRecord);
      }

      resetCheckoutTransientState();
      playSuccessSound();
      showToast(`¡Venta #${invoiceNum} registrada en servidor PC!`);
    } catch (err) {
      console.warn('[useMobileCheckoutFlow] Error capturado en operación:', err?.message || err);
      const httpStatus = err?.response?.status;
      if (httpStatus && httpStatus >= 400 && httpStatus < 500) {
        const serverErrMsg = err?.response?.data?.error || err?.response?.data?.message || err?.message || 'Venta rechazada por el servidor';
        showToast(serverErrMsg, 'error');
        return;
      }

      console.warn('[OFFLINE-ENGINE] Servidor PC no disponible o timeout de red. Persistiendo con ID inmutable:', persistentTransactionId);

      const offlineId = persistentTransactionId;
      const offlineInvoiceNum = `MOV-OFF-${persistentTransactionId.slice(-6).toUpperCase()}`;

      const nowOfflineIso = getSynchronizedIsoNow();
      const nowOffline = new Date(nowOfflineIso);
      const activeServerFp = getActiveServerFingerprint();
      const activeCompanyId = String(user?.companyId || (typeof localStorage !== 'undefined' ? localStorage.getItem('companyId') : '') || '');
      const activeBranchId = user?.activeBranchId
        ? String(user.activeBranchId)
        : (user?.branchId ? String(user.branchId) : null);
      const maybeReachedServer = Boolean(
        err?.code === 'ECONNABORTED' ||
        /timeout/i.test(String(err?.message || ''))
      );
      const offlineSaleRecord = {
        ...salePayload,
        id: String(offlineId),
        clientTransactionId: String(offlineId),
        terminalId: getTerminalId(),
        ...(activeCompanyId ? { companyId: activeCompanyId } : {}),
        ...(activeBranchId ? { branchId: activeBranchId } : {}),
        ...(user?.id ? { cashierId: String(user.id) } : {}),
        ...(maybeReachedServer ? { maybeReachedServer: true } : {}),
        ...(activeServerFp ? { serverFingerprint: activeServerFp } : {}),
        invoiceNumber: offlineInvoiceNum,
        date: nowOfflineIso,
        displayTime: nowOffline.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        items: Array.isArray(salePayload.items) ? [...salePayload.items] : [],
        displayItems: [...enrichedCart],
        subtotalUSD,
        taxUSD,
        igtfUSD: effectiveIgtfUsd,
        baseImponibleUSD,
        totalUSD: effectiveTotalDueUSD,
        totalBS: effectiveTotalDueBS,
        method: effectiveCanonicalMethod,
        changeUSD: finalChangeUSD,
        changeBS: finalChangeBS,
        status: 'pending_sync',
        isOffline: true,
        created_at: nowOfflineIso
      };

      // Persistencia ACID real en 1 sola transacción (sales + deducción de inventario en SQLite WAL)
      const deductedByCleanId = buildInventoryDeductionMap();
      try {
        const productOps = await buildAtomicProductUpdateOps(deductedByCleanId);
        const atomicOps = [
          { op: 'put', storeName: 'sales', item: offlineSaleRecord },
          ...productOps
        ];
        if (typeof primaryDb.runNativeBatchTransaction === 'function') {
          await primaryDb.runNativeBatchTransaction(atomicOps);
        } else {
          await primaryDb.put('sales', offlineSaleRecord);
          for (const op of productOps) {
            await primaryDb.put('products', op.item);
          }
        }
      } catch (storeErr) {
        console.error('[useMobileCheckoutFlow] Error crítico guardando venta offline:', storeErr);
        showToast('❌ Error guardando venta en almacenamiento local. No se vació el carrito.');
        return;
      }

      applyReactInventoryDeduction(deductedByCleanId);

      setSalesHistory(prev => [offlineSaleRecord, ...prev]);
      setPendingSalesCount(prev => prev + 1);

      if (autoPrint) {
        mobilePrinterService.enqueueSalePrint({
          sale: offlineSaleRecord,
          businessSettings: {
            ...businessInfo,
            receiptWidth: localStorage.getItem('pos_mobile_paper_width') || '58mm'
          },
          exchangeRate: effectiveRate,
          currencyMode: activeCurrencyMode
        });
        setPrintedReceipt(offlineSaleRecord);
      }

      resetCheckoutTransientState();
      playSuccessSound();
      const hasCloudSession = Boolean(
        typeof navigator !== 'undefined' && navigator.onLine !== false && cloudAuthAndDataService.hasActiveCloudSession()
      );
      if (hasCloudSession) {
        // Respaldar inmediatamente en cloud_ventas_moviles sin revivir status si syncManager ya la sincronizó por LAN
        cloudAuthAndDataService.pushMobileSaleToCloud(offlineSaleRecord, user).then(async (cloudPush) => {
          if (cloudPush?.ok) {
            const latestSale = (typeof primaryDb.getById === 'function'
              ? await primaryDb.getById('sales', offlineSaleRecord.id).catch(() => null)
              : null);
            if (!latestSale) return;
            await primaryDb.put('sales', {
              ...latestSale,
              cloudBackedUp: true,
              cloudBackedUpAt: new Date().toISOString()
            }).catch(() => {});
          }
        }).catch(() => {});
        showToast(`☁️ Venta #${offlineInvoiceNum} guardada offline y respaldada en la nube 4G.`);
      } else {
        showToast(`⚡ Venta #${offlineInvoiceNum} guardada offline. Se sincronizará al conectar con la PC.`);
      }
    } finally {
      setIsProcessingSale(false);
    }
    } finally {
      isProcessingSaleRef.current = false;
    }
  }, [
    isProcessingSale, safeCart, documentType, handleSaveQuotation, checkoutMode,
    splitPaidUSD, totalDueUSD, canonicalSelectedMethod, amountPaidUSD, amountPaidBS,
    totalPaidInUSD, splitPayments, paymentReference, setIsProcessingSale,
    paidBS, paidUSD, splitChangeUSD, splitChangeBS, changeUSD, changeBS, effectiveRate,
    effectiveBinanceRate, effectiveEuroRate, convertBinanceUsdtToUsd, convertEuroToUsd, totalDueBS,
    selectedCustomer?.id, selectedCustomer?.priceListId, customers, customerName, customerDoc, orderNotes, activeQuotationId, setActiveQuotationId, enrichedCart,
    rawSubtotalUSD, subtotalUSD, cartDiscountAmountUSD, cartDiscountPercent,
    totalPromoSavings, promoResult.appliedPromotions, discountSupervisorApprovalId,
    taxUSD, isIgtfEnabled, igtfRatePct, totalUSD, currentIgtfUSD, isDollarCountry, baseImponibleUSD, setProducts,
    getCleanProductId, getProductUnitsMultiplier, productsMap, setSalesHistory,
    autoPrint, businessInfo, activeCurrencyMode, setPrintedReceipt,
    resetCheckoutTransientState, showToast, setPendingSalesCount,
    user
  ]);

  const generateEcoReceiptText = useCallback((sale) => {
    if (!sale) return '';
    const company = businessInfo?.name || localStorage.getItem('company_name') || 'Isaac POS';
    const rif = businessInfo?.rif || localStorage.getItem('company_rif') || '';
    const address = businessInfo?.address || localStorage.getItem('company_address') || '';

    const rawSaleDate = sale.created_at || sale.createdAt || sale.date || sale.timestamp;
    const parsedSaleDate = rawSaleDate ? new Date(rawSaleDate) : null;
    const formattedSaleDate = sale.displayTime
      || (parsedSaleDate && !Number.isNaN(parsedSaleDate.getTime())
        ? parsedSaleDate.toLocaleString('es-VE')
        : (rawSaleDate || new Date().toLocaleString('es-VE')));

    const bsLines = !isDollarCountry
      ? [
          `*TOTAL BS: Bs. ${Number(sale.totalBS || 0).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}*`,
          `Tasa Oficial: Bs. ${Number(sale.exchangeRate || effectiveRate).toFixed(2)}`
        ]
      : [];

    const isQuoteDoc = String(sale.documentType || '').toLowerCase() === 'cotizacion' || String(sale.documentType || '').toLowerCase() === 'presupuesto';
    const isDeliveryDoc = String(sale.documentType || '').toLowerCase() === 'nota_entrega';
    const docHeaderTitle = isQuoteDoc
      ? '📋 *PRESUPUESTO / COTIZACIÓN*'
      : isDeliveryDoc
        ? '📦 *NOTA DE ENTREGA COMERCIAL*'
        : '🧾 *COMPROBANTE DIGITAL DE COMPRA*';
    const validUntilLine = isQuoteDoc && (sale.validUntil || sale.expiresAt)
      ? [`Validez hasta: *${new Date(sale.validUntil || sale.expiresAt).toLocaleDateString('es-VE')}*`]
      : [];

    const lines = [
      docHeaderTitle,
      `🏢 *${company.toUpperCase()}*`,
      ...(rif ? [`🔖 ${regionCfg.taxIdLabel || 'RIF'}: ${rif}`] : []),
      ...(address ? [`📍 ${address}`] : []),
      `--------------------------------`,
      `N° Documento: *${sale.quotationNumber || sale.invoiceNumber || sale.code || 'TICKET'}*`,
      `Fecha: ${formattedSaleDate}`,
      ...validUntilLine,
      `Cliente: *${sale.customerName || 'Consumidor Final'}* ${sale.customerDoc ? `(${sale.customerDoc})` : ''}`,
      ...(sale.projectName ? [`Obra / Ref: *${sale.projectName}*`] : []),
      `Atendido por: ${user?.name || user?.username || 'Cajero'}`,
      `--------------------------------`,
      `🛒 *DETALLE DE PRODUCTOS:*`,
      ...(Array.isArray(sale.displayItems || sale.items) ? (sale.displayItems || sale.items).map(item => {
        const q = item.quantity || 1;
        const name = item.product?.name || item.name || item.product?.nombre || 'Producto';
        const price = Number(item.finalSubtotal || item.subtotal || (item.price * q) || (item.product?.price * q) || 0).toFixed(2);
        return `• ${q}x ${name} = $${price}`;
      }) : []),
      `--------------------------------`,
      `Subtotal: $${Number(sale.subtotalUSD || sale.subtotal || sale.totalUSD || sale.total || 0).toFixed(2)}`,
      ...(sale.promoDiscount > 0 ? [`Promociones: -$${Number(sale.promoDiscount).toFixed(2)}`] : []),
      ...(sale.discount > 0 ? [`Descuento: -$${Number(sale.discount).toFixed(2)}`] : []),
      ...(sale.igtf > 0 || sale.igtfUSD > 0 ? [`IGTF: +$${Number(sale.igtf || sale.igtfUSD).toFixed(2)}`] : []),
      `*${isQuoteDoc ? 'TOTAL COTIZADO USD' : 'TOTAL USD'}: $${Number(sale.totalUSD || sale.total || 0).toFixed(2)}*`,
      ...bsLines,
      ...(!isQuoteDoc ? [`Forma de Pago: *${sale.method || sale.paymentMethod || 'Efectivo'}*`] : []),
      ...(!isQuoteDoc && (sale.paymentReference || (Array.isArray(sale.paymentMethods) && sale.paymentMethods[0]?.reference))
        ? [`Ref. Operación: *#${sale.paymentReference || sale.paymentMethods[0]?.reference}*`]
        : []),
      ...(!isQuoteDoc && sale.changeUSD > 0 ? [`Cambio Devuelto: $${Number(sale.changeUSD).toFixed(2)}${!isDollarCountry ? ` (Bs. ${Number(sale.changeBS || 0).toFixed(2)})` : ''}`] : []),
      ...(sale.notes ? [`Notas: ${sale.notes}`] : []),
      `--------------------------------`,
      ...(isQuoteDoc
        ? ['📌 *Presupuesto sin validez fiscal — No reserva inventario*', '¡Quedamos atentos a su confirmación!']
        : ['🌱 *Recibo Ecológico - Cuidemos el planeta*', '¡Gracias por su compra!'])
    ];

    return lines.join('\n');
  }, [businessInfo, regionCfg.taxIdLabel, isDollarCountry, user, effectiveRate]);

  return {
    promoResult,
    rawSubtotalUSD,
    totalPromoSavings,
    cartDiscountAmountUSD,
    subtotalUSD,
    enrichedCart,
    taxUSD,
    effectiveIvaRate,
    taxLabel,
    isIvaEnabled,
    baseImponibleUSD,
    totalUSD,
    totalBS,
    totalItemsCount,
    isIgtfEnabled,
    igtfRatePct,
    isBinanceIgtfEnabled,
    currentIgtfUSD,
    totalDueUSD,
    totalDueBS,
    paidUSD,
    paidBS,
    totalPaidInUSD,
    changeUSD,
    changeBS,
    splitPaidUSD,
    splitRemainingUSD,
    splitChangeUSD,
    splitChangeBS,
    activeCurrencyMode,
    effectiveRate,
    handleApplyDiscount,
    handleSelectPaymentMethod,
    handleSaveQuotation,
    handlePrintBluetoothReceipt,
    handleConfirmSale,
    generateEcoReceiptText
  };
}
