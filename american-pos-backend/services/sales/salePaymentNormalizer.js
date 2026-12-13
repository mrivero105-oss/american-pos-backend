const precision = require('../../utils/precision');
const { getRegionConfig, isSingleCurrencyCountry } = require('../../constants/regionPresets');

/**
 * Normalización Zero-Trust de pagos multi-moneda (USD / VES / EUR / COP / USDT).
 * Todas las conversiones se recalculan exclusivamente con tasas oficiales del servidor.
 */
function normalizeSalePayments(saleData, saleTotal, exchangeRate, settings = {}) {
    const country = settings.businessInfo?.country || settings.country || '';
    const regionCfg = getRegionConfig(country);
    const isSingleCountry = isSingleCurrencyCountry(country);
    const baseCurrency = regionCfg.currencyCode || 'USD';

    const serverBinanceRate = Number(settings.binanceRate || settings.businessInfo?.binanceRate || 0);
    const serverEuroRate = Number(settings.euroRate || settings.businessInfo?.euroRate || 0);

    if (saleData.paymentMethods?.length > 0) {
        return saleData.paymentMethods.map((p) => {
            const pCurr = String(p.currency || '').toUpperCase();
            const cleanAmount = precision.round(Number(p.amount) || 0, 2);
            const isBinance = p.method === 'binance_usdt' || pCurr === 'USDT';
            if (isBinance) {
                // ZERO-TRUST: jamás confiar en cryptoRate ni convertedAmount* enviados por el cliente
                const cryptoRate = serverBinanceRate > 0 ? serverBinanceRate : (exchangeRate > 0 ? exchangeRate : 0);
                const convertedAmountBs = cryptoRate > 0
                    ? precision.round(precision.multiply(cleanAmount, cryptoRate), 2)
                    : 0;
                const convertedAmountUsd = (convertedAmountBs > 0 && exchangeRate > 0 && cryptoRate > 0 && Math.abs(cryptoRate - exchangeRate) > 0.0001)
                    ? precision.round(precision.divide(convertedAmountBs, exchangeRate), 2)
                    : cleanAmount;
                return {
                    ...p,
                    method: 'binance_usdt',
                    receiptLabel: p.receiptLabel || 'PAGO ELECTRÓNICO',
                    amount: cleanAmount,
                    currency: 'USDT',
                    cryptoRate: cryptoRate > 0 ? cryptoRate : undefined,
                    convertedAmountBs: convertedAmountBs > 0 ? convertedAmountBs : undefined,
                    convertedAmountUsd
                };
            }

            // Pago en Euros dentro de Venezuela (moneda extranjera convertible vía tasa oficial Euro BCV del servidor)
            const isForeignEur = !isSingleCountry && (pCurr === 'EUR' || p.method === 'cash_eur');
            if (isForeignEur) {
                // ZERO-TRUST: recalcular siempre con la tasa oficial Euro del servidor
                const eurRate = serverEuroRate > 0 ? serverEuroRate : 0;
                const convertedAmountBs = eurRate > 0
                    ? precision.round(precision.multiply(cleanAmount, eurRate), 2)
                    : 0;
                const convertedAmountUsd = (convertedAmountBs > 0 && exchangeRate > 0)
                    ? precision.round(precision.divide(convertedAmountBs, exchangeRate), 2)
                    : cleanAmount;
                return {
                    ...p,
                    amount: cleanAmount,
                    currency: 'EUR',
                    eurRate: eurRate > 0 ? eurRate : undefined,
                    convertedAmountBs: convertedAmountBs > 0 ? convertedAmountBs : undefined,
                    convertedAmountUsd
                };
            }

            // Pago en Bolívares (VES/BS): recalcular siempre convertedAmountUsd en servidor con la tasa oficial
            if (!isSingleCountry && (pCurr === 'VES' || pCurr === 'BS')) {
                const convertedAmountUsd = exchangeRate > 0
                    ? precision.round(precision.divide(cleanAmount, exchangeRate), 2)
                    : cleanAmount;
                return {
                    ...p,
                    amount: cleanAmount,
                    currency: 'VES',
                    convertedAmountUsd
                };
            }

            // Descartar cualquier convertedAmountUsd manipulado por el cliente en pagos en moneda base
            const { convertedAmountUsd: _ignoredClientUsd, convertedAmountBs: _ignoredClientBs, ...safePayment } = p;

            // En países de moneda única (ej. España EUR, Colombia COP), garantizar moneda nativa del país
            if (isSingleCountry && !pCurr) {
                return { ...safePayment, amount: cleanAmount, currency: baseCurrency };
            }

            return { ...safePayment, amount: cleanAmount };
        });
    }

    const { amountTenderedUsd = 0, amountTenderedVes = 0, paymentMethod = 'cash' } = saleData;
    const tenderedUsd = Number(amountTenderedUsd);
    const tenderedVes = Number(amountTenderedVes);

    if (tenderedUsd === 0 && tenderedVes === 0) {
        return [{ method: paymentMethod, amount: saleTotal, currency: baseCurrency }];
    }

    const normalized = [];
    if (tenderedVes > 0 && !isSingleCountry) {
        const tenderedVesInUsd = precision.normalizeToUsd(tenderedVes, exchangeRate);
        normalized.push({
            method: paymentMethod + '_bs',
            amount: precision.round(tenderedVes, 2),
            currency: 'VES',
            convertedAmountUsd: tenderedVesInUsd
        });
    }
    if (tenderedUsd > 0) {
        normalized.push({
            method: paymentMethod,
            amount: precision.round(tenderedUsd, 2),
            currency: baseCurrency
        });
    }

    return normalized.length > 0 ? normalized : [{ method: paymentMethod, amount: saleTotal, currency: baseCurrency }];
}

module.exports = { normalizeSalePayments };
