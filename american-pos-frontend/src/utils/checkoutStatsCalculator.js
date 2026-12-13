import VortexMathEngine from './VortexMathEngine';
import { precisionRound } from './format';

const toInt = (val) => Number(VortexMathEngine.toBigInt(val));
const fromInt = (val) => VortexMathEngine.fromBigInt(BigInt(Math.round(val)));

/**
 * Motor puro de cálculo financiero del Checkout multi-moneda (USD / VES / EUR / USDT + IGTF).
 * Extraído de CheckoutModal.jsx para permitir pruebas unitarias directas y reducir monolito UI.
 */
export function computeCheckoutStats({
    payments = {},
    total = 0,
    promoSavingsUsd = 0,
    activeExchangeRate = 1,
    activeEuroRate = 0,
    isSingle = false,
    igtfEnabled = false,
    igtfRate = 3,
    businessSettings = {},
    getEffectiveBinanceRate
}) {
    const safePromoSavings = Number(promoSavingsUsd) || 0;
    const effectiveTotalUsd = Math.max(0, (Number(total) || 0) - safePromoSavings);
    const totalUsdInt = toInt(effectiveTotalUsd);
    const totalVesInt = toInt(precisionRound(effectiveTotalUsd * activeExchangeRate, 2));

    let usableUsdInt = 0;
    let usableVesInt = 0;
    let igtfUsdInt = 0;
    let activeBinanceRateUsed = 0;

    const resolveBinanceRate = typeof getEffectiveBinanceRate === 'function'
        ? getEffectiveBinanceRate
        : (_methodId, explicit) => Number(explicit || businessSettings?.binanceRate || activeExchangeRate || 1);

    Object.entries(payments).forEach(([methodId, data]) => {
        const amountInt = toInt(data.amount);
        if (amountInt === 0) return;

        const isBinance = !isSingle && (data.currency === 'USDT' || methodId === 'binance_usdt' || methodId.includes('binance'));
        const isForeignEur = !isSingle && (data.currency === 'EUR' || methodId === 'cash_eur');
        if (isBinance) {
            const binRate = resolveBinanceRate(methodId, data.cryptoRate);
            activeBinanceRateUsed = binRate;
            const amountVesInt = toInt(precisionRound(fromInt(amountInt) * binRate, 2));
            const amountUsdInt = activeExchangeRate > 0 ? Math.round(amountVesInt / activeExchangeRate) : amountInt;

            const isCryptoIgtfApplicable = igtfEnabled && businessSettings?.binanceIgtfEnabled === true;
            if (isCryptoIgtfApplicable) {
                const requiredPrincipal = Math.max(0, totalUsdInt - usableUsdInt);
                const maxUsableFromBill = Math.round(amountUsdInt / (1 + (igtfRate / 100)));
                const appliedPrincipal = Math.min(requiredPrincipal, maxUsableFromBill);
                const tax = Math.round(appliedPrincipal * (igtfRate / 100));
                const usable = amountUsdInt - tax;

                igtfUsdInt += tax;
                usableUsdInt += usable;
                usableVesInt += toInt(precisionRound(fromInt(usable) * activeExchangeRate, 2));
            } else {
                usableUsdInt += amountUsdInt;
                usableVesInt += amountVesInt;
            }
        } else if (isForeignEur) {
            const effEurRate = Number(data.eurRate || activeEuroRate || activeExchangeRate || 1);
            const amountVesInt = toInt(precisionRound(fromInt(amountInt) * effEurRate, 2));
            const amountUsdInt = activeExchangeRate > 0 ? Math.round(amountVesInt / activeExchangeRate) : amountInt;

            if (igtfEnabled) {
                const requiredPrincipal = Math.max(0, totalUsdInt - usableUsdInt);
                const maxUsableFromBill = Math.round(amountUsdInt / (1 + (igtfRate / 100)));
                const appliedPrincipal = Math.min(requiredPrincipal, maxUsableFromBill);
                const tax = Math.round(appliedPrincipal * (igtfRate / 100));
                const usable = amountUsdInt - tax;

                igtfUsdInt += tax;
                usableUsdInt += usable;
                usableVesInt += toInt(precisionRound(fromInt(usable) * activeExchangeRate, 2));
            } else {
                usableUsdInt += amountUsdInt;
                usableVesInt += amountVesInt;
            }
        } else if (isSingle || data.currency === 'USD') {
            const isIgtfApplicable = !isSingle && igtfEnabled && data.currency === 'USD' && methodId !== 'zelle' && methodId !== 'fiado';
            if (isIgtfApplicable) {
                const requiredPrincipal = Math.max(0, totalUsdInt - usableUsdInt);
                const maxUsableFromBill = Math.round(amountInt / (1 + (igtfRate / 100)));
                const appliedPrincipal = Math.min(requiredPrincipal, maxUsableFromBill);
                const tax = Math.round(appliedPrincipal * (igtfRate / 100));
                const usable = amountInt - tax;

                igtfUsdInt += tax;
                usableUsdInt += usable;
                usableVesInt += toInt(precisionRound(fromInt(usable) * activeExchangeRate, 2));
            } else {
                usableUsdInt += amountInt;
                usableVesInt += toInt(precisionRound(fromInt(amountInt) * activeExchangeRate, 2));
            }
        } else {
            usableVesInt += amountInt;
            usableUsdInt += Math.round(amountInt / activeExchangeRate);
        }
    });

    const hasBinancePayment = !isSingle && Object.entries(payments).some(([k, v]) => (v.currency === 'USDT' || k.includes('binance')) && toInt(v.amount) > 0);
    const hasForeignEurPayment = !isSingle && Object.entries(payments).some(([k, v]) => (v.currency === 'EUR' || k === 'cash_eur') && toInt(v.amount) > 0);
    const baseBinanceTolBs = Number(businessSettings?.binanceRoundingToleranceBs ?? 0.50);
    const effBinRate = activeBinanceRateUsed > 0 ? activeBinanceRateUsed : resolveBinanceRate();
    const dynamicBinanceTolBs = Math.max(baseBinanceTolBs, effBinRate * 0.006, activeExchangeRate * 0.006);
    const dynamicEurTolBs = Math.max(0.50, activeEuroRate * 0.006, activeExchangeRate * 0.006);
    const roundingToleranceBs = hasBinancePayment
        ? dynamicBinanceTolBs
        : (hasForeignEurPayment ? dynamicEurTolBs : 0.01);
    const toleranceInt = toInt(roundingToleranceBs);

    const isInsufficient = (totalVesInt - usableVesInt) > toleranceInt;
    const rawChangeBsInt = !isInsufficient ? Math.max(0, usableVesInt - totalVesInt) : 0;
    const rawChangeUsdInt = !isInsufficient ? Math.max(0, usableUsdInt - totalUsdInt) : 0;

    const hasFxRounding = hasBinancePayment || hasForeignEurPayment;
    const changeBsInt = (hasFxRounding && rawChangeBsInt <= toleranceInt) ? 0 : rawChangeBsInt;
    const changeUsdInt = (hasFxRounding && rawChangeBsInt <= toleranceInt) ? 0 : rawChangeUsdInt;

    const remainingBsInt = isInsufficient ? Math.max(0, totalVesInt - usableVesInt) : 0;
    const remainingUsdInt = isInsufficient ? Math.max(0, totalUsdInt - usableUsdInt) : 0;

    return {
        isInsufficient,
        currentIgtfUsd: fromInt(igtfUsdInt),
        totalToPayUsd: fromInt(totalUsdInt + igtfUsdInt),
        totalToPayVes: fromInt(totalVesInt + Math.round(igtfUsdInt * activeExchangeRate)),
        receivedVes: fromInt(usableVesInt + Math.round(igtfUsdInt * activeExchangeRate)),
        receivedUsd: fromInt(usableUsdInt + igtfUsdInt),
        changeBs: fromInt(changeBsInt),
        changeUsd: fromInt(changeUsdInt),
        remainingBs: fromInt(remainingBsInt),
        remainingUsd: fromInt(remainingUsdInt)
    };
}
