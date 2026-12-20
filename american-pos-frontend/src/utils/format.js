import api from '../services/api';
import secureMobileStorage from '../utils/secureMobileStorage';
import { getSupabaseHeaders, getSupabaseRestUrl, hasSupabaseConfig } from '../config/supabaseConfig';
import { useBusinessSettingsStore } from '../stores/useBusinessSettingsStore';
import {
    REGION_CONFIGS,
    COUNTRY_LIST,
    normalizeCountry,
    getCountryKey,
    getRegionConfig,
    isVenezuelaCountry,
    isDollarOnlyCountry as isDollarOnlyCountryBase,
    isSingleCurrencyCountry,
    getTaxLabel,
    getTaxFullName,
    getTaxAuthority,
    getDefaultTaxRate,
    getCurrencyBadge
} from './regionConfig';

export {
    REGION_CONFIGS,
    COUNTRY_LIST,
    normalizeCountry,
    getCountryKey,
    getRegionConfig,
    isVenezuelaCountry,
    isSingleCurrencyCountry,
    getTaxLabel,
    getTaxFullName,
    getTaxAuthority,
    getDefaultTaxRate,
    getCurrencyBadge
};

const IS_TEST_ENV = Boolean(
    (typeof import.meta !== 'undefined' && import.meta.env && import.meta.env.MODE === 'test')
    || (typeof globalThis !== 'undefined' && globalThis.__vitest_worker__)
);
const SETTINGS_CACHE_TTL_MS = IS_TEST_ENV ? 0 : 15000;
const SHIFT_CACHE_TTL_MS = IS_TEST_ENV ? 0 : 4000;

let inFlightGlobalSettingsPromise = null;
let lastGlobalSettingsFetchedAt = 0;
let lastGlobalSettingsToken = '';

const resourceCacheStore = new Map();
const resourceInFlightMap = new Map();

const getActiveAuthScope = () => {
    try {
        return secureMobileStorage.getToken() || 'anon';
    } catch {
        return 'anon';
    }
};

export const invalidateSettingsResourceCache = (keys) => {
    if (!keys || keys === 'all') {
        resourceCacheStore.clear();
        lastGlobalSettingsFetchedAt = 0;
        return;
    }
    const list = Array.isArray(keys) ? keys : [keys];
    for (const k of list) {
        if (k === 'globalSettings') {
            lastGlobalSettingsFetchedAt = 0;
            continue;
        }
        for (const existingKey of Array.from(resourceCacheStore.keys())) {
            if (existingKey === k || existingKey.startsWith(`${k}:`)) {
                resourceCacheStore.delete(existingKey);
            }
        }
    }
};

export const clearSettingsHttpCache = () => {
    resourceCacheStore.clear();
    resourceInFlightMap.clear();
    inFlightGlobalSettingsPromise = null;
    lastGlobalSettingsFetchedAt = 0;
    lastGlobalSettingsToken = '';
};

const runCoalescedFetch = async ({ cacheKey, ttlMs, forceRefresh = false, fetcher }) => {
    const scopeToken = getActiveAuthScope();
    const now = Date.now();
    if (!forceRefresh && ttlMs > 0) {
        const entry = resourceCacheStore.get(cacheKey);
        if (entry && entry.scopeToken === scopeToken && (now - entry.fetchedAt) < ttlMs) {
            return entry.data;
        }
    }
    const inFlightKey = `${cacheKey}::${scopeToken}`;
    if (resourceInFlightMap.has(inFlightKey)) {
        return resourceInFlightMap.get(inFlightKey);
    }
    const promise = (async () => {
        try {
            const data = await fetcher();
            if (ttlMs > 0) {
                if (cacheKey.startsWith('shift:')) {
                    for (const k of Array.from(resourceCacheStore.keys())) {
                        if (k.startsWith('shift:') && k !== cacheKey) {
                            resourceCacheStore.delete(k);
                        }
                    }
                }
                resourceCacheStore.set(cacheKey, {
                    data,
                    scopeToken,
                    fetchedAt: Date.now()
                });
            }
            return data;
        } finally {
            resourceInFlightMap.delete(inFlightKey);
        }
    })();
    resourceInFlightMap.set(inFlightKey, promise);
    return promise;
};

if (typeof window !== 'undefined') {
    const invalidateRateAndGlobal = () => {
        invalidateSettingsResourceCache(['rate', 'globalSettings']);
    };
    const invalidateBusinessAndGlobal = () => {
        invalidateSettingsResourceCache(['business', 'globalSettings']);
    };
    const invalidateAllSettings = () => {
        invalidateSettingsResourceCache(['rate', 'business', 'paymentMethods', 'taxes', 'globalSettings']);
    };
    const invalidateShiftCache = (event) => {
        const regId = event?.detail?.registerId;
        if (regId) {
            invalidateSettingsResourceCache(`shift:${regId}`);
        } else {
            invalidateSettingsResourceCache('shift');
        }
    };
    window.addEventListener('pos-exchange-rate-updated', invalidateRateAndGlobal);
    window.addEventListener('business_mode_changed', invalidateBusinessAndGlobal);
    window.addEventListener('settings_changed', invalidateAllSettings);
    window.addEventListener('pos-settings-updated', invalidateAllSettings);
    window.addEventListener('shift_status_changed', invalidateShiftCache);
    window.addEventListener('auth-unauthorized', clearSettingsHttpCache);
    window.addEventListener('auth-logout', clearSettingsHttpCache);
}

const getStoredSetting = (key, fallback) => {
    if (typeof window !== 'undefined') {
        try {
            const v = localStorage.getItem(key);
            if (v !== null && v !== undefined && v !== '') return v;
        } catch { /* Acceso restringido a localStorage */ }
    }
    return fallback;
};

const getStoredBusinessSettings = () => {
    if (typeof window !== 'undefined') {
        try {
            const raw = localStorage.getItem('pos_business_settings');
            if (raw) return JSON.parse(raw) || {};
        } catch { /* JSON o localStorage inaccesible */ }
    }
    return {};
};

let globalSettings = { 
    ...getStoredBusinessSettings(),
    rate: Number(getStoredSetting('pos_exchange_rate', 1)) || 1, 
    euroRate: Number(getStoredSetting('pos_euro_rate', 0)) || 0,
    currencyMode: getStoredSetting('pos_currency_mode', 'BOTH'), 
    country: getStoredSetting('pos_country', '') 
};

export const setGlobalSettings = (newSettings) => {
    if (!newSettings) return;
    Object.assign(globalSettings, newSettings);
    if (newSettings.rate !== undefined) globalSettings.rate = Number(newSettings.rate) || 1;
    if (newSettings.euroRate !== undefined) globalSettings.euroRate = Number(newSettings.euroRate) || 0;
    if (newSettings.currencyMode !== undefined) globalSettings.currencyMode = newSettings.currencyMode;
    if (newSettings.country !== undefined) globalSettings.country = (newSettings.country || '').toLowerCase().trim();
    if (newSettings.businessInfo?.country !== undefined) globalSettings.country = (newSettings.businessInfo.country || '').toLowerCase().trim();
    if (newSettings.paymentMethods !== undefined) globalSettings.paymentMethods = newSettings.paymentMethods;
    try {
        useBusinessSettingsStore.getState().setSettings({
            ...newSettings,
            rate: globalSettings.rate,
            euroRate: globalSettings.euroRate,
            currencyMode: globalSettings.currencyMode,
            country: globalSettings.country
        });
    } catch (err) {
        console.warn('[Format] Error sincronizando store de settings:', err?.message);
    }
};

export const fetchExchangeRateCached = (forceRefresh = false) => runCoalescedFetch({
    cacheKey: 'rate',
    ttlMs: SETTINGS_CACHE_TTL_MS,
    forceRefresh,
    fetcher: async () => {
        const res = await api.get('/settings/rate');
        return res?.data;
    }
});

export const fetchBusinessSettingsCached = (forceRefresh = false) => runCoalescedFetch({
    cacheKey: 'business',
    ttlMs: SETTINGS_CACHE_TTL_MS,
    forceRefresh,
    fetcher: async () => {
        const res = await api.get('/settings/business');
        const bizData = res?.data;
        if (typeof window !== 'undefined' && bizData && typeof bizData === 'object' && Object.keys(bizData).length > 0) {
            try {
                localStorage.setItem('pos_business_settings', JSON.stringify(bizData));
                if (bizData.businessMode) localStorage.setItem('pos_business_mode', bizData.businessMode);
                if (bizData.country) localStorage.setItem('pos_country', bizData.country);
            } catch (err) {
                console.warn('[Format] No se pudo persistir pos_business_settings:', err?.message);
            }
        }
        return bizData;
    }
});

export const fetchPaymentMethodsCached = (forceRefresh = false) => runCoalescedFetch({
    cacheKey: 'paymentMethods',
    ttlMs: SETTINGS_CACHE_TTL_MS,
    forceRefresh,
    fetcher: async () => {
        const res = await api.get('/settings/payment-methods');
        return res?.data ?? [];
    }
});

export const fetchTaxSettingsCached = (forceRefresh = false) => runCoalescedFetch({
    cacheKey: 'taxes',
    ttlMs: SETTINGS_CACHE_TTL_MS,
    forceRefresh,
    fetcher: async () => {
        const res = await api.get('/settings/taxes');
        return res?.data;
    }
});

export const fetchCurrentShiftCached = (registerId, forceRefresh = false) => runCoalescedFetch({
    cacheKey: `shift:${registerId || 'default'}`,
    ttlMs: SHIFT_CACHE_TTL_MS,
    forceRefresh,
    fetcher: async () => {
        const res = await api.get('/cash/current', { params: { registerId } });
        return res?.data || null;
    }
});

export const fetchGlobalSettings = async (forceRefresh = false) => {
    const now = Date.now();
    const scopeToken = getActiveAuthScope();
    if (!forceRefresh && lastGlobalSettingsFetchedAt > 0 && lastGlobalSettingsToken === scopeToken && (now - lastGlobalSettingsFetchedAt) < SETTINGS_CACHE_TTL_MS) {
        return globalSettings;
    }
    if (inFlightGlobalSettingsPromise) {
        return inFlightGlobalSettingsPromise;
    }

    inFlightGlobalSettingsPromise = (async () => {
        try {
            const [rateData, pmData, bizDataRaw] = await Promise.all([
                fetchExchangeRateCached(forceRefresh),
                fetchPaymentMethodsCached(forceRefresh).catch(() => []),
                fetchBusinessSettingsCached(forceRefresh).catch(() => getStoredBusinessSettings())
            ]);
            const bizData = bizDataRaw || getStoredBusinessSettings();
            const merged = { ...bizData, ...(rateData || {}), paymentMethods: pmData || [] };
            setGlobalSettings(merged);
            lastGlobalSettingsFetchedAt = Date.now();
            lastGlobalSettingsToken = scopeToken;
            return globalSettings;
        } catch (error) {
            console.warn('No se pudo obtener settings locales (usando fallback/nube):', error?.message || error);
            if (hasSupabaseConfig()) {
                try {
                    const cloudRes = await fetch(getSupabaseRestUrl('cloud_configuracion?id=eq.general'), {
                        headers: getSupabaseHeaders()
                    });
                    if (cloudRes.ok) {
                        const cloudData = await cloudRes.json();
                        if (Array.isArray(cloudData) && cloudData.length > 0) {
                            const cfg = cloudData[0];
                            const cloudSettings = {
                                rate: Number(cfg.tasa_cambio || 1),
                                currencyMode: cfg.modo_moneda || 'BOTH',
                                businessName: cfg.nombre_negocio,
                                businessInfo: {
                                    name: cfg.nombre_negocio,
                                    address: cfg.direccion,
                                    taxId: cfg.rif_cedula
                                }
                            };
                            setGlobalSettings(cloudSettings);
                            if (typeof window !== 'undefined') {
                                localStorage.setItem('pos_exchange_rate', String(cfg.tasa_cambio));
                                localStorage.setItem('pos_currency_mode', cfg.modo_moneda || 'BOTH');
                            }
                            lastGlobalSettingsFetchedAt = Date.now();
                            lastGlobalSettingsToken = scopeToken;
                            return globalSettings;
                        }
                    }
                } catch (cloudErr) {
                    console.warn('Fallback de configuracion en nube fallo:', cloudErr?.message || cloudErr);
                }
            }
            return { ...getStoredBusinessSettings(), ...globalSettings };
        } finally {
            inFlightGlobalSettingsPromise = null;
        }
    })();

    return inFlightGlobalSettingsPromise;
};

export const getGlobalSettings = () => globalSettings;

const formatters = {};

const getFormatter = (currency, locale = 'es-VE', decimals = 2) => {
    const key = `${locale}-${currency}-${decimals}`;
    if (!formatters[key]) {
        try {
            // Check if Intl is available and NumberFormat is a function
            if (typeof Intl !== 'undefined' && typeof Intl.NumberFormat === 'function') {
                formatters[key] = new Intl.NumberFormat(locale, {
                    style: 'currency',
                    currency: currency,
                    minimumFractionDigits: decimals,
                    maximumFractionDigits: decimals
                });
            } else {
                throw new Error('Intl.NumberFormat not available');
            }
        } catch (_e) {
            console.warn(`Intl.NumberFormat failed for ${key}, using fallback.`);
            formatters[key] = {
                format: (val) => `${currency === 'VES' ? 'Bs.' : currency} ${Number(val).toFixed(decimals)}`
            };
        }
    }
    return formatters[key];
};

const dateFormatters = {};

export const formatDate = (date, options = { dateStyle: 'medium' }, locale = null) => {
    const resolvedLocale = locale || getRegionConfig(globalSettings.country).locale || 'es-VE';
    const key = `${resolvedLocale}-${JSON.stringify(options)}`;
    if (!dateFormatters[key]) {
        try {
            if (typeof Intl !== 'undefined' && typeof Intl.DateTimeFormat === 'function') {
                dateFormatters[key] = new Intl.DateTimeFormat(resolvedLocale, options);
            } else {
                throw new Error('Intl.DateTimeFormat not available');
            }
        } catch (_e) {
            console.warn(`Intl.DateTimeFormat failed for ${key}, using fallback.`);
            dateFormatters[key] = {
                format: (d) => {
                    try {
                        const dateObj = d instanceof Date ? d : new Date(d);
                        if (isNaN(dateObj.getTime())) return String(d);
                        // Safe YYYY-MM-DD fallback
                        return dateObj.toISOString().split('T')[0];
                    } catch (_err) {
                        return String(d);
                    }
                }
            };
        }
    }
    try {
        const d = date instanceof Date ? date : new Date(date);
        return dateFormatters[key].format(d);
    } catch (_e) {
        return String(date);
    }
};

export const isDollarOnlyCountry = (country) => isDollarOnlyCountryBase(country);

const resolveEffectiveCountry = (settings = null) => {
    const s = settings || globalSettings;
    return s?.country || s?.businessInfo?.country || globalSettings.country || getStoredSetting('pos_country', '');
};

export const isSingleCurrencyMode = (settings = null) => {
    const rawCountry = resolveEffectiveCountry(settings);
    if (isSingleCurrencyCountry(rawCountry)) return true;
    const s = settings || globalSettings;
    const mode = s?.currencyMode || globalSettings.currencyMode || getStoredSetting('pos_currency_mode', 'BOTH');
    return mode === 'SINGLE' || mode === 'USD' || mode === 'USD_ONLY';
};

export const isUsdOnlyMode = (settings = null) => {
    const rawCountry = resolveEffectiveCountry(settings);
    const region = getRegionConfig(rawCountry);
    if (region.currencyCode !== 'USD') return false;
    if (isDollarOnlyCountry(rawCountry)) return true;
    const s = settings || globalSettings;
    const mode = s?.currencyMode || globalSettings.currencyMode || getStoredSetting('pos_currency_mode', 'BOTH');
    return mode === 'SINGLE' || mode === 'USD' || mode === 'USD_ONLY';
};

export const isVesOnlyMode = (settings = null) => {
    if (isSingleCurrencyMode(settings)) return false;
    const s = settings || globalSettings;
    const mode = s?.currencyMode || globalSettings.currencyMode || getStoredSetting('pos_currency_mode', 'BOTH');
    return mode === 'VES' || mode === 'VES_ONLY' || mode === 'BS';
};

export const isDualCurrencyMode = (settings = null) => {
    if (isSingleCurrencyMode(settings)) return false;
    return !isVesOnlyMode(settings);
};

export const formatCOP = (val) => {
    const numVal = parseFloat(val) || 0;
    const formatted = getFormatter('COP', 'es-CO', 0).format(numVal);
    return formatted.includes('COP') ? formatted : `COP ${formatted}`;
};

export const formatEUR = (val) => {
    const numVal = parseFloat(val) || 0;
    return getFormatter('EUR', 'es-ES', 2).format(numVal).replace('EUR', '€');
};

export const formatMoney = (val, forceCurrency = null, customSettings = null) => {
    const settings = customSettings || globalSettings;
    const rawCountry = resolveEffectiveCountry(settings);
    const region = getRegionConfig(rawCountry);

    // Moneda explícita Euro o país Zona Euro / España: jamás mostrar Bs ni USD ni multiplicar por tasa BCV
    if (region.currencyCode === 'EUR' || forceCurrency === 'EUR') {
        return formatEUR(val);
    }

    // Moneda única no-USD (ej. Colombia COP): jamás mostrar Bs ni USD ni multiplicar por tasa BCV
    if (region.currencyCode === 'COP' || forceCurrency === 'COP') {
        return formatCOP(val);
    }

    // EN MODO "SOLO USD" (Ecuador, Panamá, USA o SINGLE USD): Absolutamente NADA debe mostrarse en Bs.
    if (isUsdOnlyMode(settings)) {
        return getFormatter('USD', 'en-US', 2).format(val || 0).replace('USD', '$');
    }

    if (forceCurrency === 'USD') {
        return getFormatter('USD', 'en-US', 2).format(val || 0).replace('USD', '$');
    }

    if (forceCurrency === 'VES') {
        const numVal = parseFloat(val) || 0;
        const finalVal = numVal * (settings.rate || 1);
        return getFormatter('VES', 'es-VE', 2).format(finalVal || 0).replace('VES', 'Bs').replace('Bs.S', 'Bs').replace('Bs.', 'Bs');
    }

    if (isVesOnlyMode(settings)) {
        const numVal = parseFloat(val) || 0;
        const finalVal = numVal * (settings.rate || 1);
        return getFormatter('VES', 'es-VE', 2).format(finalVal || 0).replace('VES', 'Bs').replace('Bs.S', 'Bs').replace('Bs.', 'Bs');
    }

    const mode = forceCurrency || (settings.currencyMode === 'BOTH' ? 'VES' : settings.currencyMode);
    const isVES = mode === 'VES';
    const numVal = parseFloat(val) || 0;
    const finalVal = isVES ? numVal * (settings.rate || 1) : numVal;
    const finalCurrency = isVES ? 'VES' : 'USD';

    return getFormatter(finalCurrency, 'es-VE', 2).format(finalVal || 0).replace('VES', 'Bs').replace('Bs.S', 'Bs').replace('Bs.', 'Bs').replace('USD', '$');
};

export const formatCurrency = formatMoney;

export const formatBs = (val, customSettings = null) => {
    const settings = customSettings || globalSettings;
    const region = getRegionConfig(resolveEffectiveCountry(settings));
    if (region.currencyCode === 'EUR') {
        return formatEUR(val);
    }
    if (region.currencyCode === 'COP') {
        return formatCOP(val);
    }
    if (isUsdOnlyMode(settings) || isSingleCurrencyMode(settings)) {
        return formatUSD(val);
    }
    return getFormatter('VES', 'es-VE', 2).format(val || 0).replace('VES', 'Bs').replace('Bs.S', 'Bs').replace('Bs.', 'Bs');
};

export const formatUSD = (val) => {
    return getFormatter('USD', 'en-US', 2).format(val || 0);
};

/**
 * Reliable rounding for financial calculations.
 */
export const precisionRound = (value, decimals = 6) => {
    if (!value || isNaN(value)) return 0;
    const result = Number(Math.round(value + 'e' + decimals) + 'e-' + decimals);
    return isFinite(result) ? result : 0;
};

/**
 * Formats stock/quantity for display.
 * Shows integer if no decimals, otherwise rounds to specified decimals.
 */
export const formatStock = (val, decimals = 2) => {
    if (val === '∞' || val === Infinity) return '∞';
    const num = parseFloat(val);
    if (isNaN(num)) return val;
    
    // If it's an integer, don't show decimals
    if (num % 1 === 0) return num.toFixed(0);
    
    // Otherwise show up to 'decimals' places, but remove trailing zeros
    return parseFloat(num.toFixed(decimals)).toString();
};

export const HARDWARE_STOCK_UNITS = [
    { value: 'und', label: 'Unidad (und)', group: 'Conteo', modes: ['STANDARD', 'HARDWARE', 'PHARMACY', 'CLOTHING'] },
    { value: 'pza', label: 'Pieza (pza)', group: 'Conteo', modes: ['HARDWARE', 'CLOTHING'] },
    { value: 'par', label: 'Par (par)', group: 'Conteo', modes: ['HARDWARE', 'CLOTHING'] },
    { value: 'jgo', label: 'Juego (jgo)', group: 'Conteo', modes: ['HARDWARE', 'CLOTHING'] },
    { value: 'm', label: 'Metro (m)', group: 'Longitud', modes: ['HARDWARE', 'CLOTHING', 'STANDARD'] },
    { value: 'cm', label: 'Centímetro (cm)', group: 'Longitud', modes: ['HARDWARE'] },
    { value: 'ft', label: 'Pie (ft)', group: 'Longitud', modes: ['HARDWARE'] },
    { value: 'pulg', label: 'Pulgada (pulg)', group: 'Longitud', modes: ['HARDWARE'] },
    { value: 'm2', label: 'Metro² (m²)', group: 'Área / Vol.', modes: ['HARDWARE'] },
    { value: 'm3', label: 'Metro³ (m³)', group: 'Área / Vol.', modes: ['HARDWARE'] },
    { value: 'kg', label: 'Kilogramo (kg)', group: 'Peso', modes: ['STANDARD', 'HARDWARE', 'PHARMACY'] },
    { value: 'g', label: 'Gramo (g)', group: 'Peso', modes: ['STANDARD', 'HARDWARE', 'PHARMACY'] },
    { value: 'lb', label: 'Libra (lb)', group: 'Peso', modes: ['STANDARD', 'HARDWARE'] },
    { value: 'l', label: 'Litro (l)', group: 'Líquidos', modes: ['STANDARD', 'HARDWARE', 'PHARMACY'] },
    { value: 'ml', label: 'Mililitro (ml)', group: 'Líquidos', modes: ['STANDARD', 'HARDWARE', 'PHARMACY'] },
    { value: 'gal', label: 'Galón (gal)', group: 'Líquidos', modes: ['HARDWARE', 'STANDARD'] },
    { value: 'cuñete', label: 'Cuñete (cuñete)', group: 'Empaque', modes: ['HARDWARE'] },
    { value: 'rollo', label: 'Rollo (rollo)', group: 'Empaque', modes: ['HARDWARE'] },
    { value: 'saco', label: 'Saco (saco)', group: 'Empaque', modes: ['HARDWARE', 'STANDARD'] },
    { value: 'tubo', label: 'Tubo (tubo)', group: 'Empaque', modes: ['HARDWARE'] },
    { value: 'lam', label: 'Lámina (lam)', group: 'Empaque', modes: ['HARDWARE'] },
    { value: 'caja', label: 'Caja (caja)', group: 'Empaque', modes: ['STANDARD', 'HARDWARE', 'PHARMACY', 'CLOTHING'] },
    { value: 'paq', label: 'Paquete (paq)', group: 'Empaque', modes: ['STANDARD', 'HARDWARE', 'CLOTHING'] },
    { value: 'blister', label: 'Blíster (blist)', group: 'Empaque', modes: ['PHARMACY', 'HARDWARE'] },
    { value: 'tab', label: 'Tableta / Cápsula (tab)', group: 'Farmacia', modes: ['PHARMACY'] }
];

/**
 * Devuelve las unidades de medida filtradas según el rubro activo (STANDARD, HARDWARE, PHARMACY, CLOTHING),
 * preservando siempre la unidad actual del producto si ya estaba guardada con otro valor.
 */
export const getStockUnitsForBusinessMode = (overrideMode = null, currentUnit = null) => {
    const mode = getBusinessMode(overrideMode);
    const filtered = HARDWARE_STOCK_UNITS.filter((u) => !u.modes || u.modes.includes(mode));
    const list = filtered.length > 0 ? [...filtered] : [...HARDWARE_STOCK_UNITS];
    const curr = String(currentUnit || '').trim().toLowerCase();
    if (curr && !list.some((u) => u.value === curr)) {
        const known = HARDWARE_STOCK_UNITS.find((u) => u.value === curr);
        list.push(known || { value: curr, label: `${curr} (actual)`, group: 'Otro' });
    }
    return list;
};

const WEIGHT_UNIT_SET = new Set(['kg', 'kgs', 'kilo', 'kilos', 'kilogramo', 'kilogramos', 'g', 'gr', 'grs', 'gramo', 'gramos', 'lb', 'lbs', 'libra', 'libras']);
const LENGTH_UNIT_SET = new Set(['m', 'mt', 'mts', 'mtr', 'mtrs', 'metro', 'metros', 'cm', 'cms', 'centimetro', 'centimetros', 'ft', 'pie', 'pies', 'pulg', 'plg', 'pulgada', 'pulgadas']);
const VOLUME_UNIT_SET = new Set(['l', 'lt', 'lts', 'litro', 'litros', 'ml', 'cc', 'gal', 'gln', 'galon', 'galones']);
const AREA_UNIT_SET = new Set(['m2', 'm²', 'm3', 'm³']);

export const isWeightUnit = (unit) => WEIGHT_UNIT_SET.has(String(unit || '').trim().toLowerCase());
export const isLengthUnit = (unit) => LENGTH_UNIT_SET.has(String(unit || '').trim().toLowerCase());
export const isVolumeUnit = (unit) => VOLUME_UNIT_SET.has(String(unit || '').trim().toLowerCase());
export const isAreaUnit = (unit) => AREA_UNIT_SET.has(String(unit || '').trim().toLowerCase());

/**
 * Determina si un producto se vende por fracción / medida (metros, kilos, litros, galones, m², o marcado isFractional/isSoldByWeight)
 */
export const isFractionalProduct = (product) => {
    if (!product || typeof product !== 'object') return false;
    const cat = String(product.category || product.categoria || '').trim().toLowerCase();
    if (product.isService || cat === 'servicios') return false;
    const u = String(product.stockUnit || product.unidad_stock || '').trim().toLowerCase();
    return Boolean(
        product.isFractional ||
        product.isSoldByWeight ||
        WEIGHT_UNIT_SET.has(u) ||
        LENGTH_UNIT_SET.has(u) ||
        VOLUME_UNIT_SET.has(u) ||
        AREA_UNIT_SET.has(u)
    );
};

/**
 * Determina si un producto es estrictamente pesable en báscula (kg/g/lb o marcado isSoldByWeight sin unidad de longitud/volumen/área)
 */
export const isScaleWeighedProduct = (product) => {
    if (!product || typeof product !== 'object') return false;
    const cat = String(product.category || product.categoria || '').trim().toLowerCase();
    if (product.isService || cat === 'servicios') return false;
    const u = String(product.stockUnit || product.unidad_stock || '').trim().toLowerCase();
    if (LENGTH_UNIT_SET.has(u) || VOLUME_UNIT_SET.has(u) || AREA_UNIT_SET.has(u)) return false;
    return Boolean(product.isSoldByWeight || WEIGHT_UNIT_SET.has(u));
};

/**
 * Presets rápidos contextuales según unidad de medida (para Desktop ActionDialog y Android MobileQuantityModal)
 */
export const getUnitQuickPresets = (stockUnit, isWeightFallback = false) => {
    const u = String(stockUnit || '').trim().toLowerCase();
    if (LENGTH_UNIT_SET.has(u)) {
        const short = formatStockUnit(u, false);
        return [
            { label: `0.5 ${short}`, val: 0.5 },
            { label: `1 ${short}`, val: 1 },
            { label: `1.5 ${short}`, val: 1.5 },
            { label: `2 ${short}`, val: 2 },
            { label: `3 ${short}`, val: 3 },
            { label: `5 ${short}`, val: 5 },
            { label: `10 ${short}`, val: 10 }
        ];
    }
    if (u === 'gal' || u === 'gln' || u === 'galon' || u === 'galones') {
        return [
            { label: '¼ gal', val: 0.25 },
            { label: '½ gal', val: 0.5 },
            { label: '¾ gal', val: 0.75 },
            { label: '1 gal', val: 1 },
            { label: '2 gal', val: 2 },
            { label: '5 gal', val: 5 }
        ];
    }
    if (VOLUME_UNIT_SET.has(u)) {
        const short = formatStockUnit(u, false);
        return [
            { label: `0.25 ${short}`, val: 0.25 },
            { label: `0.5 ${short}`, val: 0.5 },
            { label: `1 ${short}`, val: 1 },
            { label: `2 ${short}`, val: 2 },
            { label: `4 ${short}`, val: 4 },
            { label: `5 ${short}`, val: 5 }
        ];
    }
    if (AREA_UNIT_SET.has(u)) {
        const short = formatStockUnit(u, false);
        return [
            { label: `0.5 ${short}`, val: 0.5 },
            { label: `1 ${short}`, val: 1 },
            { label: `1.5 ${short}`, val: 1.5 },
            { label: `2 ${short}`, val: 2 },
            { label: `5 ${short}`, val: 5 },
            { label: `10 ${short}`, val: 10 }
        ];
    }
    if (WEIGHT_UNIT_SET.has(u) || isWeightFallback) {
        if (u === 'g' || u === 'gr' || u === 'gramo' || u === 'gramos') {
            return [
                { label: '100 g', val: 100 },
                { label: '250 g', val: 250 },
                { label: '500 g', val: 500 },
                { label: '750 g', val: 750 },
                { label: '1000 g', val: 1000 }
            ];
        }
        if (u === 'lb' || u === 'lbs' || u === 'libra' || u === 'libras') {
            return [
                { label: '¼ lb', val: 0.25 },
                { label: '½ lb', val: 0.5 },
                { label: '1 lb', val: 1 },
                { label: '2 lb', val: 2 },
                { label: '5 lb', val: 5 }
            ];
        }
        return [
            { label: '100g', val: 0.1 },
            { label: '250g', val: 0.25 },
            { label: '500g', val: 0.5 },
            { label: '750g', val: 0.75 },
            { label: '1 kg', val: 1 },
            { label: '1.5 kg', val: 1.5 },
            { label: '2 kg', val: 2 }
        ];
    }
    return [
        { label: '0.5', val: 0.5 },
        { label: '1', val: 1 },
        { label: '1.5', val: 1.5 },
        { label: '2', val: 2 },
        { label: '5', val: 5 },
        { label: '10', val: 10 }
    ];
};

export const getBusinessMode = (overrideMode = null) => {
    if (overrideMode) return String(overrideMode).trim().toUpperCase();
    try {
        const stored = localStorage.getItem('pos_business_mode') || localStorage.getItem('businessMode');
        if (stored) return String(stored).trim().toUpperCase();
        const bInfo = JSON.parse(localStorage.getItem('pos_business_info') || localStorage.getItem('pos_cached_business_info') || localStorage.getItem('businessInfo') || '{}');
        if (bInfo?.businessMode) return String(bInfo.businessMode).trim().toUpperCase();
    } catch { /* ignore */ }
    return 'STANDARD';
};

export const isHardwareBusinessMode = (overrideMode = null) => getBusinessMode(overrideMode) === 'HARDWARE';

/**
 * Resuelve el precio unitario oficial aplicando una Lista de Precios (ej. Contratista / Mayorista).
 * Espejo exacto de SaleService.js para garantizar paridad Backend / Desktop / Android.
 */
export const resolvePriceListUnitPrice = ({ basePrice, activePriceList, productId = null, quantity = 1, isBaseUnitItem = true }) => {
    const base = Number(basePrice) || 0;
    if (!activePriceList || base <= 0) return base;

    const entries = Array.isArray(activePriceList.ProductPrices) ? activePriceList.ProductPrices : [];
    const prodIdStr = String(productId || '').replace(/__(?:bulk|mid|w?pres_.*|srv_.*)$/, '');
    const qty = Number(quantity) || 1;

    if (isBaseUnitItem && prodIdStr && entries.length > 0) {
        const matching = entries
            .filter((e) => String(e.productId) === prodIdStr && qty >= (Number(e.minQuantity) || 1))
            .sort((a, b) => (Number(b.minQuantity) || 1) - (Number(a.minQuantity) || 1))[0];
        if (matching) {
            const fixed = matching.price !== undefined && matching.price !== null
                ? Number(matching.price)
                : Number(matching.fixedPrice);
            if (Number.isFinite(fixed) && fixed >= 0) {
                return Math.round(fixed * 10000) / 10000;
            }
        }
    }

    const rawPct = activePriceList.percentageAdjustment !== undefined && activePriceList.percentageAdjustment !== null
        ? Number(activePriceList.percentageAdjustment)
        : Number(activePriceList.defaultPercentage);

    if (Number.isFinite(rawPct) && rawPct !== 0) {
        return Math.max(0, Math.round(base * (1 + rawPct / 100) * 10000) / 10000);
    }

    return base;
};

/**
 * Normalizes stock measurement units into standardized short format (und, kg, g, l, m, gal, pza, jgo, etc.)
 */
export const formatStockUnit = (unit, isSoldByWeight = false) => {
    const u = String(unit || '').trim().toLowerCase();
    if (isSoldByWeight) {
        if (!u || ['un', 'unidad', 'unidades', 'und', 'und.', 'unid', 'unid.', 'y'].includes(u)) return 'kg';
    }
    if (!u) return 'und';
    if (['un', 'unidad', 'unidades', 'und', 'und.', 'unid', 'unid.', 'y'].includes(u)) return 'und';
    if (['pza', 'pz', 'pieza', 'piezas'].includes(u)) return 'pza';
    if (['par', 'pares'].includes(u)) return 'par';
    if (['jgo', 'juego', 'juegos', 'set'].includes(u)) return 'jgo';
    if (['kilogramo', 'kilogramos', 'kilo', 'kilos', 'kg', 'kgs'].includes(u)) return 'kg';
    if (['gramo', 'gramos', 'g', 'gr', 'grs'].includes(u)) return 'g';
    if (['libra', 'libras', 'lb', 'lbs'].includes(u)) return 'lb';
    if (['litro', 'litros', 'l', 'lt', 'lts'].includes(u)) return 'l';
    if (['mililitro', 'mililitros', 'ml', 'cc'].includes(u)) return 'ml';
    if (['galon', 'galón', 'galones', 'gal', 'gln'].includes(u)) return 'gal';
    if (['cuñete', 'cunete', 'cuñetes', 'cunetes'].includes(u)) return 'cuñete';
    if (['metro', 'metros', 'm', 'mt', 'mts', 'mtr', 'mtrs'].includes(u)) return 'm';
    if (['centimetro', 'centímetro', 'centimetros', 'cm', 'cms'].includes(u)) return 'cm';
    if (['pie', 'pies', 'ft'].includes(u)) return 'ft';
    if (['pulgada', 'pulgadas', 'pulg', 'plg'].includes(u)) return 'pulg';
    if (['m2', 'm²'].includes(u)) return 'm²';
    if (['m3', 'm³'].includes(u)) return 'm³';
    if (['rollo', 'rollos', 'rlo'].includes(u)) return 'rollo';
    if (['saco', 'sacos', 'sco'].includes(u)) return 'saco';
    if (['tubo', 'tubos'].includes(u)) return 'tubo';
    if (['lamina', 'lámina', 'laminas', 'láminas', 'lam'].includes(u)) return 'lam';
    if (['caja', 'cajas', 'cj', 'cja', 'caj'].includes(u)) return 'caja';
    if (['paquete', 'paquetes', 'paq', 'pq'].includes(u)) return 'paq';
    if (['blister', 'blíster', 'blist'].includes(u)) return 'blist';
    if (['tableta', 'tabletas', 'tab', 'tabs'].includes(u)) return 'tab';
    return u.substring(0, 6);
};

/**
 * Formats a weight value with precision (default 3 decimals for scales: e.g. 0.090 kg)
 */
export const formatWeight = (val, unit = 'kg', decimals = 3) => {
    const num = parseFloat(val);
    if (isNaN(num)) return `0.000 ${unit}`;
    return `${num.toFixed(decimals)} ${unit}`;
};

/**
 * Returns the country-specific Tax ID label (RUC for Ecuador/Panamá, NIT for Colombia, EIN for USA, RIF for Venezuela).
 */
export const getTaxIdLabel = (countryOverride) => {
    const raw = countryOverride || globalSettings.country || getStoredSetting('pos_country', 'venezuela');
    return getRegionConfig(raw).taxIdLabel;
};

/**
 * Returns the country-specific Customer Identification label for receipts.
 */
export const getCustomerDocLabel = (countryOverride) => {
    const raw = countryOverride || globalSettings.country || getStoredSetting('pos_country', 'venezuela');
    return getRegionConfig(raw).customerDocLabel;
};

/**
 * Returns placeholder format for tax ID input based on active country.
 */
export const getTaxIdPlaceholder = (countryOverride) => {
    const raw = countryOverride || globalSettings.country || getStoredSetting('pos_country', 'venezuela');
    return getRegionConfig(raw).taxIdPlaceholder;
};



/**
 * Pluraliza inteligentemente el nombre de una presentación comercial en español.
 * Maneja acentos (Cartón -> Cartones), sufijos numéricos o entre paréntesis.
 */
function pluralizePresentationName(name, count) {
    if (!name) return '';
    let trimmed = String(name).trim();
    
    // Limpiar palabras redundantes como "completa", "completo", "completas"
    trimmed = trimmed.replace(/\bcomplet[ao]s?\b/gi, '').replace(/\s+/g, ' ').trim();

    // Si empieza con "1 " o "1 Un " o "Un ", removerlo porque el conteo numérico ya se antepone
    trimmed = trimmed.replace(/^(?:1\s+(?:un\s+)?|un[ao]?\s+)/i, '').trim();

    if (count <= 1) return trimmed;
    
    // Si contiene paréntesis ej: "Cartón (30 Und)" o "Caja (x360)"
    const parenMatch = trimmed.match(/^([^(]+)(\(.*\))$/);
    if (parenMatch) {
        const baseWord = parenMatch[1].trim();
        const rest = parenMatch[2];
        return `${pluralizeWord(baseWord)} ${rest}`;
    }
    
    // Si contiene formato "x360" ej: "Caja x360"
    const xMatch = trimmed.match(/^(.+?)\s+(x\d+.*)$/i);
    if (xMatch) {
        return `${pluralizeWord(xMatch[1].trim())} ${xMatch[2]}`;
    }

    return pluralizeWord(trimmed);
}

function pluralizeWord(word) {
    if (!word) return '';
    const lower = word.toLowerCase();
    if (lower.endsWith('ón')) return word.slice(0, -2) + 'ones';
    if (lower.endsWith('án')) return word.slice(0, -2) + 'anes';
    if (lower.endsWith('én')) return word.slice(0, -2) + 'enes';
    if (lower.endsWith('z')) return word.slice(0, -1) + 'ces';
    if (/[aeiouáéíóú]s$/i.test(word) || /\d$/.test(word)) return word;
    if (/[aeiou]$/i.test(word)) return word + 's';
    return word + 'es';
}

/**
 * Desglose Visual Inteligente de Stock físico para bodegas y almacenes.
 * Desglosa en empaques cerrados principales (Cajas, Cartones, Bultos) y unidades sueltas,
 * filtrando fracciones comerciales (como 1/2 Caja o 1/2 Cartón) y soportando stock negativo.
 */
export const formatPhysicalStock = (totalBaseUnits, presentations = [], legacyBulk = {}) => {
    if (totalBaseUnits === '∞' || totalBaseUnits === Infinity) return '∞';
    const baseUnitRaw = typeof legacyBulk === 'string'
        ? legacyBulk
        : (legacyBulk?.stockUnit || '');
    const baseUnitLabel = baseUnitRaw
        ? (formatStockUnit(baseUnitRaw, false) === 'und' ? 'Und' : formatStockUnit(baseUnitRaw, false))
        : 'Und';
    const total = Number(totalBaseUnits);
    if (isNaN(total)) return `0 ${baseUnitLabel}`;
    if (total === 0) return `0 ${baseUnitLabel}`;

    const isNegative = total < 0;
    let remaining = Math.abs(total);

    // Filtrar empaques físicos mayores a 1 descartando fracciones comerciales y ofertas duplicadas del mismo factor
    let physicalTiers = [];
    if (Array.isArray(presentations) && presentations.length > 0) {
        const tierMap = new Map();
        const isPromoName = (name) => /oferta|promo|descuento|especial|rebaja|liquidaci/i.test(String(name || ''));
        presentations
            .filter(p => Number(p.factorConversion) > 1 && !/1\/2|medio|media|fracci/i.test(p.name))
            .forEach(p => {
                const factor = Number(p.factorConversion);
                const existing = tierMap.get(factor);
                if (!existing || (isPromoName(existing.name) && !isPromoName(p.name))) {
                    tierMap.set(factor, { name: p.name, factor });
                }
            });
        physicalTiers = Array.from(tierMap.values()).sort((a, b) => b.factor - a.factor);
    } else if (typeof legacyBulk === 'object' && legacyBulk && Number(legacyBulk.unitsPerBulk) > 1) {
        physicalTiers.push({
            name: legacyBulk.bulkUnitName || 'Bulto',
            factor: Number(legacyBulk.unitsPerBulk)
        });
    }

    const cleanUnit = (num) => formatStock(num, 2);

    if (physicalTiers.length === 0) {
        return `${isNegative ? '-' : ''}${cleanUnit(remaining)} ${baseUnitLabel}`;
    }

    const parts = [];
    for (const tier of physicalTiers) {
        const count = Math.floor(remaining / tier.factor);
        if (count > 0) {
            parts.push(`${count} ${pluralizePresentationName(tier.name, count)}`);
            remaining = Math.round((remaining % tier.factor) * 10000) / 10000;
        }
    }

    if (remaining > 0.0001 || parts.length === 0) {
        parts.push(`${cleanUnit(remaining)} ${baseUnitLabel}`);
    }

    return `${isNegative ? '-' : ''}${parts.join(' + ')}`;
};
