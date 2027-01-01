/**
 * TheFactoryHkaDigitalService.js
 * Adaptador oficial para Imprenta Digital The Factory HKA Venezuela (API REST v2 / OpenAPI 3.0.4).
 *
 * - Credenciales multi-tenant cifradas por empresa en SecretVault (DPAPI/AES).
 * - Fallback por variables de entorno únicamente para pruebas/sandbox local:
 *   TFHKA_DIGITAL_BASE_URL, TFHKA_DIGITAL_USER, TFHKA_DIGITAL_PASSWORD, TFHKA_DIGITAL_SERIE
 * - Cero secretos en código, frontend ni APK; caché JWT en memoria con renovación anticipada.
 * - Validación anti-SSRF sobre la URL base (solo hosts oficiales TFHKA en producción/demo).
 */

const crypto = require('crypto');
const { Op } = require('sequelize');
const { Sale, SaleItem, Customer, Product, CreditNote, AuditLog, FiscalBookRecord } = require('../database/models');
const secretVault = require('../config/secretVault');
const { generateRobustId } = require('../utils/helpers');
const precision = require('../utils/precision');
const { DEFAULT_COMPANY_ID, normalizeCompanyId } = require('../utils/tenantScope');

const PROVIDER_ID = 'TFHKA_DIGITAL_V2';
const DEFAULT_DEMO_URL = 'https://demoemisionv2.thefactoryhka.com.ve';
const DEFAULT_PROD_URL = 'https://emisionv2.thefactoryhka.com.ve';
const DEFAULT_LOCAL_CURRENCY = 'BSD';
const ALLOWED_OFFICIAL_HOSTS = new Set([
    'demoemisionv2.thefactoryhka.com.ve',
    'emisionv2.thefactoryhka.com.ve'
]);
const REQUEST_TIMEOUT_MS = 20000;
// FAQ oficial TFHKA: el JWT dura 12 h; renovar preventivamente 15 min antes de vencer.
const TOKEN_REFRESH_SKEW_MS = 15 * 60 * 1000;

// Caché de tokens JWT en memoria: key = `${companyId}|${baseUrl}|${usuario}` -> { token, expiresAtMs }
const tokenCache = new Map();

function round2(value) {
    return precision.round(value, 2);
}

function assertIntegrationEnabled(cfg, actionLabel = 'operar con Imprenta Digital') {
    if (!cfg || !cfg.enabled) {
        const err = new Error(`La Imprenta Digital está deshabilitada para esta empresa. Habilítala en Configuración antes de ${actionLabel}.`);
        err.code = 'DIGITAL_DISABLED';
        err.statusCode = 403;
        throw err;
    }
}

async function syncFiscalBookControlNumber({ companyId, saleId = null, creditNoteId = null, documentNumber = null, controlNumber = null, issuedAt = null }) {
    if (!controlNumber && !documentNumber) return;
    try {
        const updates = {};
        if (controlNumber) updates.controlNumber = String(controlNumber);
        if (documentNumber) updates.documentNumber = String(documentNumber);
        if (saleId) {
            await FiscalBookRecord.update(updates, {
                where: { companyId, saleId, bookType: 'VENTAS' }
            });
            const existingSale = await Sale.findOne({
                where: { id: saleId, companyId },
                attributes: ['id', 'taxInfo']
            });
            if (existingSale) {
                const prevTaxInfo = existingSale.taxInfo && typeof existingSale.taxInfo === 'object'
                    ? existingSale.taxInfo
                    : {};
                await existingSale.update({
                    taxInfo: {
                        ...prevTaxInfo,
                        ...(controlNumber ? { controlNumber: String(controlNumber) } : {}),
                        ...(documentNumber ? { digitalDocumentNumber: String(documentNumber) } : {}),
                        ...(issuedAt ? { digitalIssuedAt: String(issuedAt) } : {})
                    }
                });
            }
        }
        if (creditNoteId) {
            await FiscalBookRecord.update(updates, {
                where: { companyId, creditNoteId, bookType: 'VENTAS' }
            });
        }
    } catch (syncErr) {
        console.warn('[TFHKA] No se pudo sincronizar controlNumber en FiscalBookRecord/taxInfo:', syncErr.message);
    }
}

function applyGlobalDiscountToTaxBuckets(buckets, totalDescuentoGlobal) {
    const subtotalAntesDesc = buckets.reduce((acc, b) => round2(acc + b.baseImponibleImp), 0);
    if (subtotalAntesDesc <= 0 || totalDescuentoGlobal <= 0) {
        return {
            buckets,
            montoGravadoNeto: buckets.filter(b => b.codigoTotalImp !== 'E').reduce((a, b) => round2(a + b.baseImponibleImp), 0),
            montoExentoNeto: buckets.filter(b => b.codigoTotalImp === 'E').reduce((a, b) => round2(a + b.baseImponibleImp), 0),
            totalIVANeto: buckets.reduce((a, b) => round2(a + b.valorTotalImp), 0)
        };
    }

    const cloned = buckets.map(b => ({ ...b }));
    let remainingDisc = Math.min(subtotalAntesDesc, totalDescuentoGlobal);
    for (let i = 0; i < cloned.length; i++) {
        const b = cloned[i];
        const share = i === cloned.length - 1
            ? remainingDisc
            : Math.min(remainingDisc, b.baseImponibleImp, round2(totalDescuentoGlobal * (b.baseImponibleImp / subtotalAntesDesc)));
        const actualShare = Math.min(b.baseImponibleImp, share);
        b.baseImponibleImp = Math.max(0, round2(b.baseImponibleImp - actualShare));
        b.valorTotalImp = b.codigoTotalImp === 'E' || b.alicuotaImp <= 0
            ? 0
            : round2(b.baseImponibleImp * (b.alicuotaImp / 100));
        remainingDisc = Math.max(0, round2(remainingDisc - actualShare));
    }

    return {
        buckets: cloned,
        montoGravadoNeto: cloned.filter(b => b.codigoTotalImp !== 'E').reduce((a, b) => round2(a + b.baseImponibleImp), 0),
        montoExentoNeto: cloned.filter(b => b.codigoTotalImp === 'E').reduce((a, b) => round2(a + b.baseImponibleImp), 0),
        totalIVANeto: cloned.reduce((a, b) => round2(a + b.valorTotalImp), 0)
    };
}

function fmt2(value) {
    return round2(Math.max(0, Number(value) || 0)).toFixed(2);
}

function fmt4(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) return '0';
    return num.toFixed(4).replace(/\.?0+$/, '') || '0';
}

function fmtRate(value) {
    const num = Number(value);
    if (!Number.isFinite(num) || num <= 0) return '1';
    return num.toFixed(8).replace(/\.?0+$/, '') || '1';
}

function getCompanyKeySuffix(companyId) {
    const norm = normalizeCompanyId(companyId);
    return crypto.createHash('sha256').update(`tfhka:${norm}`).digest('hex').slice(0, 12).toUpperCase();
}

function vaultKeyNames(companyId) {
    const suffix = getCompanyKeySuffix(companyId);
    return {
        user: `TFHKA_DIGITAL_USER_${suffix}`,
        password: `TFHKA_DIGITAL_PASSWORD_${suffix}`,
        env: `TFHKA_DIGITAL_ENV_${suffix}`,
        baseUrl: `TFHKA_DIGITAL_BASE_URL_${suffix}`,
        serie: `TFHKA_DIGITAL_SERIE_${suffix}`,
        enabled: `TFHKA_DIGITAL_ENABLED_${suffix}`,
        autoNumber: `TFHKA_DIGITAL_AUTO_NUMBER_${suffix}`,
        defaultTaxRate: `TFHKA_DIGITAL_DEFAULT_TAX_RATE_${suffix}`
    };
}

function validateBaseUrl(rawUrl, environment = 'demo') {
    const fallback = environment === 'production' ? DEFAULT_PROD_URL : DEFAULT_DEMO_URL;
    const candidate = String(rawUrl || fallback).trim().replace(/\/+$/, '');
    let parsed;
    try {
        parsed = new URL(candidate);
    } catch (_) {
        throw new Error('URL base de Imprenta Digital inválida.');
    }

    const host = parsed.hostname.toLowerCase();
    const isIsolatedTest = process.env.ISAAC_TEST_ISOLATED === '1';
    const isLoopback = host === '127.0.0.1' || host === 'localhost';

    if (ALLOWED_OFFICIAL_HOSTS.has(host)) {
        if (parsed.protocol !== 'https:') {
            throw new Error('La API de The Factory HKA requiere HTTPS obligatorio.');
        }
        return `${parsed.protocol}//${parsed.host}`;
    }

    if (isIsolatedTest && isLoopback && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
        return `${parsed.protocol}//${parsed.host}`;
    }

    throw new Error(`Host no autorizado para Imprenta Digital: ${host}. Solo se permiten servidores oficiales de The Factory HKA.`);
}

function maskUser(user) {
    const s = String(user || '').trim();
    if (!s) return '';
    if (s.length <= 4) return '****';
    return `${s.slice(0, 3)}${'*'.repeat(Math.min(8, Math.max(2, s.length - 5)))}${s.slice(-2)}`;
}

function formatCaracasDateTime(rawDate = null) {
    let dt = rawDate ? new Date(rawDate) : new Date();
    if (Number.isNaN(dt.getTime())) dt = new Date();

    // Caracas es UTC-4 fijo (sin horario de verano)
    const caracasMs = dt.getTime() - (4 * 60 * 60 * 1000);
    const c = new Date(caracasMs);

    const dd = String(c.getUTCDate()).padStart(2, '0');
    const mm = String(c.getUTCMonth() + 1).padStart(2, '0');
    const yyyy = String(c.getUTCFullYear());

    const h24 = c.getUTCHours();
    const period = h24 >= 12 ? 'pm' : 'am';
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    const hh = String(h12).padStart(2, '0');
    const mi = String(c.getUTCMinutes()).padStart(2, '0');
    const ss = String(c.getUTCSeconds()).padStart(2, '0');

    return {
        fechaEmision: `${dd}/${mm}/${yyyy}`,
        horaEmision: `${hh}:${mi}:${ss} ${period}`
    };
}

function parseVenezuelanDocument(rawDoc) {
    const cleaned = String(rawDoc || '').trim().toUpperCase().replace(/[\s.]/g, '');
    if (!cleaned) {
        return { tipoIdentificacion: 'V', numeroIdentificacion: '00000000' };
    }
    const match = cleaned.match(/^([VEJGPC])-?([A-Z0-9-]+)$/i);
    if (match) {
        const numberPart = match[2].replace(/-/g, '').slice(0, 20);
        return {
            tipoIdentificacion: match[1].toUpperCase(),
            numeroIdentificacion: numberPart || '00000000'
        };
    }
    const digitsOnly = cleaned.replace(/[^A-Z0-9]/g, '').slice(0, 20);
    return {
        tipoIdentificacion: 'V',
        numeroIdentificacion: digitsOnly || '00000000'
    };
}

function mapUnitMeasure(rawUnit, isService = false) {
    if (isService) return 'ZZ';
    const u = String(rawUnit || '').trim().toLowerCase();
    // Catálogo 12 TFHKA (UN/ECE Rec 20): NIU = unidad/pieza, ZZ = servicio, KGM = kg, LTR = litro, MTR = metro
    if (!u || u === 'und' || u === 'un' || u === 'unidad' || u === 'uni' || u === 'niu' || u === 'u' || u === 'pza') return 'NIU';
    if (u === 'srv' || u === 'serv' || u === 'servicio' || u === 'zz') return 'ZZ';
    if (u === 'kg' || u === 'kgm' || u === 'kilo' || u === 'kilogramo') return 'KGM';
    if (u === 'g' || u === 'gr' || u === 'grm' || u === 'gramo') return 'GRM';
    if (u === 'l' || u === 'lt' || u === 'ltr' || u === 'litro') return 'LTR';
    if (u === 'ml' || u === 'mlt') return 'MLT';
    if (u === 'm' || u === 'mt' || u === 'mtr' || u === 'metro') return 'MTR';
    if (u === 'cm' || u === 'cmt') return 'CMT';
    if (u === 'caja' || u === 'caj' || u === 'bx') return 'CAJ';
    if (u === 'bulto' || u === 'bul' || u === 'paq' || u === 'paquete') return 'PAQ';
    return u.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3) || 'NIU';
}

function mapPaymentMethodCode(rawMethod) {
    const pm = String(rawMethod || '').trim().toLowerCase();
    // Catálogo 11 OFICIAL TFHKA (validado en portal Desarrolladores):
    // 01 Depósito | 02 Pago móvil | 03 Transferencia | 04 Orden de pago | 05 Débito | 06 Crédito
    // 07 Cheque | 08 Efectivo moneda de curso legal | 09 Efectivo divisas | 99 Otros medios de pago
    // Nunca exponer términos cripto como BINANCE/USDT en descripción fiscal.
    if (pm.includes('deposito') || pm.includes('deposit')) {
        return { forma: '01', descripcion: 'Deposito en Cuenta' };
    }
    if (pm.includes('pago_movil') || pm.includes('pagomovil') || pm.includes('pago movil')) {
        return { forma: '02', descripcion: 'Pago Movil' };
    }
    if (pm.includes('transfer')) {
        return { forma: '03', descripcion: 'Transferencia de Fondos' };
    }
    if (pm.includes('orden_pago') || pm.includes('orden de pago')) {
        return { forma: '04', descripcion: 'Orden de Pago' };
    }
    if (pm.includes('debito') || pm.includes('debit') || pm.includes('biopago') || pm.includes('punto') || pm.includes('pos')) {
        return { forma: '05', descripcion: 'Tarjeta de Debito' };
    }
    if (pm.includes('credito_cliente') || pm.includes('por_cobrar') || pm.includes('fiado')) {
        return { forma: '99', descripcion: 'Credito Comercial' };
    }
    if (pm.includes('credito') || pm.includes('credit') || pm.includes('card') || pm.includes('tarjeta')) {
        return { forma: '06', descripcion: 'Tarjeta de Credito' };
    }
    if (pm.includes('cheque') || pm.includes('check')) {
        return { forma: '07', descripcion: 'Cheque' };
    }
    if (pm.includes('zelle') || pm.includes('paypal') || pm.includes('zinli')) {
        return { forma: '99', descripcion: 'Pago Electronico en Divisa' };
    }
    if (pm.includes('binance') || pm.includes('usdt') || pm.includes('crypto')) {
        return { forma: '99', descripcion: 'Otro Medio de Pago en Divisa' };
    }
    if (pm.includes('usd') || pm.includes('eur') || pm.includes('divisa') || pm === 'cash') {
        return { forma: '09', descripcion: 'Efectivo Divisas' };
    }
    return { forma: '08', descripcion: 'Efectivo' };
}

function isForeignPaymentMethod(rawMethod, rawCurrency) {
    const cur = String(rawCurrency || '').trim().toUpperCase();
    if (cur === 'USD' || cur === 'EUR') return true;
    const pm = String(rawMethod || '').trim().toLowerCase();
    return (
        pm.includes('usd') ||
        pm.includes('eur') ||
        pm.includes('divisa') ||
        pm.includes('zelle') ||
        pm.includes('binance') ||
        pm.includes('usdt') ||
        pm.includes('paypal') ||
        pm.includes('zinli') ||
        pm === 'cash'
    );
}

function resolveTaxCodeAndRate(item, product, saleTaxTotal, defaultTaxRate = 16) {
    const status = String(item?.taxStatus || product?.taxStatus || '').trim().toLowerCase();
    const explicitRate = item?.taxRate !== undefined && item?.taxRate !== null
        ? Number(item.taxRate)
        : null;

    if (status === 'exento' || status === 'exempt' || item?.isExempt === true || explicitRate === 0) {
        return { codigoImpuesto: 'E', tasaIVA: 0 };
    }
    if (explicitRate === 8 || status === 'reducida') {
        return { codigoImpuesto: 'R', tasaIVA: 8 };
    }
    if (explicitRate === 31 || status === 'adicional' || status === 'lujo') {
        return { codigoImpuesto: 'A', tasaIVA: 31 };
    }
    if (explicitRate !== null && explicitRate > 0) {
        const code = explicitRate === 8 ? 'R' : (explicitRate === 31 ? 'A' : 'G');
        return { codigoImpuesto: code, tasaIVA: explicitRate };
    }
    if (Number(saleTaxTotal) === 0 && saleTaxTotal !== undefined && saleTaxTotal !== null) {
        return { codigoImpuesto: 'E', tasaIVA: 0 };
    }
    const rate = Number(defaultTaxRate) > 0 ? Number(defaultTaxRate) : 16;
    const code = rate === 8 ? 'R' : (rate === 31 ? 'A' : 'G');
    return { codigoImpuesto: code, tasaIVA: rate };
}

function buildTransaccionId(prefix, recordId) {
    const cleanPrefix = String(prefix || 'IS').replace(/[^a-zA-Z0-9]/g, '').toUpperCase().slice(0, 6);
    const hash = crypto.createHash('sha256').update(String(recordId || generateRobustId())).digest('hex').slice(0, 32);
    return `${cleanPrefix}${hash}`.slice(0, 50);
}

function extractNumericDocumentNumber(rawNumber) {
    const digits = String(rawNumber || '').replace(/\D/g, '');
    if (!digits) return '';
    return digits.slice(-19);
}

function getEffectiveConfig(companyId, { includePassword = false } = {}) {
    const normCompanyId = normalizeCompanyId(companyId);
    const keys = vaultKeyNames(normCompanyId);

    const vaultUser = secretVault.getSecret(keys.user);
    const vaultPassword = secretVault.getSecret(keys.password);
    const vaultEnv = secretVault.getSecret(keys.env);
    const vaultBaseUrl = secretVault.getSecret(keys.baseUrl);
    const vaultSerie = secretVault.getSecret(keys.serie);
    const vaultEnabled = secretVault.getSecret(keys.enabled);
    const vaultAutoNumber = secretVault.getSecret(keys.autoNumber);
    const vaultDefaultTaxRate = secretVault.getSecret(keys.defaultTaxRate);

    const isDefaultSingleTenant = normCompanyId === DEFAULT_COMPANY_ID;
    const isLiveSmokeTenant = process.env.TFHKA_LIVE_TEST === '1' && normCompanyId === 'live-smoke';
    const envFallbackAllowed = !vaultUser && !vaultPassword && (isDefaultSingleTenant || isLiveSmokeTenant);
    const usuario = vaultUser || (envFallbackAllowed ? (process.env.TFHKA_DIGITAL_USER || '') : '');
    const clave = vaultPassword || (envFallbackAllowed ? (process.env.TFHKA_DIGITAL_PASSWORD || '') : '');
    const environment = (vaultEnv || process.env.TFHKA_DIGITAL_ENV || 'demo').toLowerCase() === 'production'
        ? 'production'
        : 'demo';

    const rawUrl = vaultBaseUrl || (envFallbackAllowed ? process.env.TFHKA_DIGITAL_BASE_URL : '') || '';
    const baseUrl = validateBaseUrl(rawUrl, environment);
    const serie = String(vaultSerie ?? (envFallbackAllowed ? process.env.TFHKA_DIGITAL_SERIE : '') ?? '').trim().slice(0, 20);
    const enabled = vaultEnabled !== null
        ? vaultEnabled === 'true'
        : Boolean(usuario && clave);
    const autoNumber = vaultAutoNumber !== null ? vaultAutoNumber === 'true' : false;
    const defaultTaxRate = Number(vaultDefaultTaxRate) > 0 ? Number(vaultDefaultTaxRate) : 16;

    const cfg = {
        companyId: normCompanyId,
        provider: PROVIDER_ID,
        environment,
        baseUrl,
        serie,
        enabled,
        autoNumber,
        defaultTaxRate,
        source: vaultUser || vaultPassword ? 'vault' : (usuario || clave ? 'env' : 'unconfigured'),
        hasCredentials: Boolean(usuario && clave),
        usuario,
        usuarioMasked: maskUser(usuario),
        hasPassword: Boolean(clave)
    };
    if (includePassword) {
        cfg.clave = clave;
    }
    return cfg;
}

function getPublicConfig(companyId) {
    const cfg = getEffectiveConfig(companyId, { includePassword: false });
    return {
        companyId: cfg.companyId,
        provider: cfg.provider,
        environment: cfg.environment,
        baseUrl: cfg.baseUrl,
        serie: cfg.serie,
        enabled: cfg.enabled,
        autoNumber: cfg.autoNumber,
        defaultTaxRate: cfg.defaultTaxRate,
        source: cfg.source,
        hasCredentials: cfg.hasCredentials,
        usuarioMasked: cfg.usuarioMasked,
        hasPassword: cfg.hasPassword
    };
}

function saveConfig(companyId, input = {}) {
    const normCompanyId = normalizeCompanyId(companyId);
    const keys = vaultKeyNames(normCompanyId);
    const environment = input.environment === 'production' ? 'production' : 'demo';
    const baseUrl = validateBaseUrl(input.baseUrl, environment);

    if (input.usuario !== undefined) {
        secretVault.setSecret(keys.user, String(input.usuario || '').trim());
    }
    if (input.clave !== undefined && String(input.clave).trim().length > 0) {
        secretVault.setSecret(keys.password, String(input.clave));
    }
    secretVault.setSecret(keys.env, environment);
    secretVault.setSecret(keys.baseUrl, baseUrl);
    if (input.serie !== undefined) {
        secretVault.setSecret(keys.serie, String(input.serie || '').trim().slice(0, 20));
    }
    if (input.enabled !== undefined) {
        secretVault.setSecret(keys.enabled, input.enabled ? 'true' : 'false');
    }
    if (input.autoNumber !== undefined) {
        secretVault.setSecret(keys.autoNumber, input.autoNumber ? 'true' : 'false');
    }
    if (input.defaultTaxRate !== undefined) {
        const rate = Number(input.defaultTaxRate);
        if (Number.isFinite(rate) && rate >= 0 && rate <= 100) {
            secretVault.setSecret(keys.defaultTaxRate, String(rate));
        }
    }

    // Invalidar cualquier token en caché de esta empresa tras cambio de configuración
    for (const cacheKey of tokenCache.keys()) {
        if (cacheKey.startsWith(`${normCompanyId}|`)) {
            tokenCache.delete(cacheKey);
        }
    }

    return getPublicConfig(normCompanyId);
}

function clearTokenCache(companyId = null) {
    if (!companyId) {
        tokenCache.clear();
        return;
    }
    const norm = normalizeCompanyId(companyId);
    for (const cacheKey of tokenCache.keys()) {
        if (cacheKey.startsWith(`${norm}|`)) {
            tokenCache.delete(cacheKey);
        }
    }
}

async function httpJsonRequest(url, { method = 'POST', body = null, token = null, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
        const headers = {
            Accept: 'application/json',
            'Content-Type': 'application/json'
        };
        if (token) {
            headers.Authorization = `Bearer ${token}`;
        }

        const res = await fetch(url, {
            method,
            headers,
            body: body !== null ? JSON.stringify(body) : undefined,
            redirect: 'error',
            signal: controller.signal
        });

        const rawText = await res.text();
        let data = null;
        if (rawText) {
            try {
                data = JSON.parse(rawText);
            } catch (_) {
                data = { rawText };
            }
        }
        return { status: res.status, ok: res.ok, data };
    } catch (err) {
        if (err && err.name === 'AbortError') {
            throw new Error(`Tiempo de espera agotado (${timeoutMs}ms) al conectar con The Factory HKA.`);
        }
        throw new Error(`Error de red al conectar con The Factory HKA: ${err.message}`);
    } finally {
        clearTimeout(timer);
    }
}

async function authenticate(companyId, { forceRefresh = false } = {}) {
    const cfg = getEffectiveConfig(companyId, { includePassword: true });
    if (!cfg.usuario || !cfg.clave) {
        throw new Error('Credenciales de Imprenta Digital The Factory HKA no configuradas para esta empresa.');
    }

    const cacheKey = `${cfg.companyId}|${cfg.baseUrl}|${cfg.usuario}`;
    if (!forceRefresh) {
        const cached = tokenCache.get(cacheKey);
        if (cached && cached.token && cached.expiresAtMs - TOKEN_REFRESH_SKEW_MS > Date.now()) {
            return {
                token: cached.token,
                expiracion: cached.expiracion,
                cached: true,
                baseUrl: cfg.baseUrl,
                environment: cfg.environment
            };
        }
    }

    const resp = await httpJsonRequest(`${cfg.baseUrl}/api/Autenticacion`, {
        method: 'POST',
        body: { usuario: cfg.usuario, clave: cfg.clave }
    });

    const apiCode = String(resp.data?.codigo ?? resp.status);
    if (!resp.ok || apiCode !== '200' || !resp.data?.token) {
        const msg = resp.data?.mensaje || `Autenticación rechazada (HTTP ${resp.status}, código ${apiCode})`;
        throw new Error(`TFHKA Auth Error: ${msg}`);
    }

    let expiresAtMs = Date.now() + (55 * 60 * 1000);
    if (resp.data.expiracion) {
        const parsedExp = Date.parse(resp.data.expiracion);
        if (Number.isFinite(parsedExp) && parsedExp > Date.now()) {
            expiresAtMs = parsedExp;
        }
    }

    tokenCache.set(cacheKey, {
        token: resp.data.token,
        expiracion: resp.data.expiracion || new Date(expiresAtMs).toISOString(),
        expiresAtMs
    });

    return {
        token: resp.data.token,
        expiracion: resp.data.expiracion || new Date(expiresAtMs).toISOString(),
        cached: false,
        baseUrl: cfg.baseUrl,
        environment: cfg.environment
    };
}

async function callAuthorized(companyId, endpointPath, body = {}) {
    const cfg = getEffectiveConfig(companyId, { includePassword: false });
    const auth = await authenticate(cfg.companyId);
    const url = `${cfg.baseUrl}${endpointPath}`;

    let resp = await httpJsonRequest(url, { method: 'POST', body, token: auth.token });
    if (resp.status === 401) {
        const refreshed = await authenticate(cfg.companyId, { forceRefresh: true });
        resp = await httpJsonRequest(url, { method: 'POST', body, token: refreshed.token });
    }
    return resp;
}

function summarizeValidaciones(data) {
    if (!Array.isArray(data?.validaciones) || data.validaciones.length === 0) return '';
    return data.validaciones.slice(0, 10).join('; ');
}

function buildApiErrorMessage(prefix, resp) {
    const code = resp?.data?.codigo ?? resp?.status;
    const msg = resp?.data?.mensaje || `HTTP ${resp?.status}`;
    const details = summarizeValidaciones(resp?.data);
    const expected = resp?.data?.resultado?.numeroDocumentoEsperado;
    const extra = expected ? ` [esperado: ${expected}]` : '';
    return details ? `${prefix} [${code}]: ${msg}${extra} (${details})` : `${prefix} [${code}]: ${msg}${extra}`;
}

async function resolveNextManualDocumentNumber(companyId, { serie = '', tipoDocumento = '01' } = {}) {
    try {
        const last = await getLastDocument(companyId, { serie, tipoDocumento });
        const rawNum = last?.numeroDocumento ?? last?.resultado?.numeroDocumento ?? 0;
        const parsed = Number(rawNum);
        const next = Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) + 1 : 1;
        return String(next);
    } catch (err) {
        const msg = String(err?.message || '').toLowerCase();
        // Cuando la empresa aún no ha emitido ningún documento en esta serie/tipo,
        // TFHKA responde [203]: "Empresa no ha emitido un documento con la información proporcionada".
        if (msg.includes('[203]') && msg.includes('no ha emitido')) {
            return '1';
        }
        throw err;
    }
}

async function getNumerations(companyId, { serie = '', tipoDocumento = undefined, prefix = undefined } = {}) {
    const cfg = getEffectiveConfig(companyId, { includePassword: false });
    const payload = { serie: serie !== undefined ? String(serie).slice(0, 20) : cfg.serie };
    if (tipoDocumento) payload.tipoDocumento = String(tipoDocumento);
    if (prefix) payload.prefix = String(prefix).slice(0, 10);

    const resp = await callAuthorized(cfg.companyId, '/api/ConsultaNumeraciones', payload);
    const apiCode = String(resp.data?.codigo ?? resp.status);
    if (!resp.ok || apiCode !== '200') {
        throw new Error(buildApiErrorMessage('Error consultando numeraciones TFHKA', resp));
    }
    return resp.data;
}

async function getLastDocument(companyId, { serie = undefined, tipoDocumento = '01' } = {}) {
    const cfg = getEffectiveConfig(companyId, { includePassword: false });
    const payload = {
        serie: serie !== undefined ? String(serie).slice(0, 20) : cfg.serie,
        tipoDocumento: String(tipoDocumento)
    };
    const resp = await callAuthorized(cfg.companyId, '/api/UltimoDocumento', payload);
    const apiCode = String(resp.data?.codigo ?? resp.status);
    if (!resp.ok || apiCode !== '200') {
        throw new Error(buildApiErrorMessage('Error consultando último documento TFHKA', resp));
    }
    return resp.data;
}

async function getDocumentStatus(companyId, { serie = undefined, tipoDocumento = '01', numeroDocumento = undefined, transaccionId = undefined } = {}) {
    const cfg = getEffectiveConfig(companyId, { includePassword: false });
    if (!numeroDocumento && !transaccionId) {
        throw new Error('Debe indicar numeroDocumento o transaccionId para consultar el estado.');
    }
    const payload = {
        serie: serie !== undefined ? String(serie).slice(0, 20) : cfg.serie,
        tipoDocumento: String(tipoDocumento)
    };
    if (numeroDocumento) payload.numeroDocumento = extractNumericDocumentNumber(numeroDocumento);
    if (transaccionId) payload.transaccionId = String(transaccionId).slice(0, 50);

    const resp = await callAuthorized(cfg.companyId, '/api/EstadoDocumento', payload);
    const apiCode = String(resp.data?.codigo ?? resp.status);
    if (!resp.ok || apiCode !== '200') {
        throw new Error(buildApiErrorMessage('Error consultando estado TFHKA', resp));
    }
    return resp.data;
}

async function downloadDocumentFile(companyId, { serie = undefined, tipoDocumento = '01', numeroDocumento, tipoArchivo = 'pdf' } = {}) {
    const cfg = getEffectiveConfig(companyId, { includePassword: false });
    const numDoc = extractNumericDocumentNumber(numeroDocumento);
    if (!numDoc) throw new Error('numeroDocumento numérico requerido para descargar archivo.');

    const payload = {
        serie: serie !== undefined ? String(serie).slice(0, 20) : cfg.serie,
        tipoDocumento: String(tipoDocumento),
        numeroDocumento: numDoc,
        tipoArchivo: ['pdf', 'xml', 'json'].includes(String(tipoArchivo).toLowerCase())
            ? String(tipoArchivo).toLowerCase()
            : 'pdf'
    };

    const resp = await callAuthorized(cfg.companyId, '/api/DescargaArchivo', payload);
    const apiCode = String(resp.data?.codigo ?? resp.status);
    if (!resp.ok || apiCode !== '200' || !resp.data?.archivo) {
        throw new Error(buildApiErrorMessage('Error descargando archivo TFHKA', resp));
    }
    return resp.data;
}

async function sendDocumentEmail(companyId, { serie = undefined, tipoDocumento = '01', numeroDocumento, correos = [] } = {}) {
    const cfg = getEffectiveConfig(companyId, { includePassword: false });
    const numDoc = extractNumericDocumentNumber(numeroDocumento);
    if (!numDoc) throw new Error('numeroDocumento numérico requerido para enviar por correo.');
    const cleanEmails = (Array.isArray(correos) ? correos : [correos]).map(e => String(e || '').trim()).filter(Boolean);
    if (cleanEmails.length === 0) throw new Error('Debe indicar al menos un correo destinatario.');

    const payload = {
        serie: serie !== undefined ? String(serie).slice(0, 20) : cfg.serie,
        tipoDocumento: String(tipoDocumento),
        numeroDocumento: numDoc,
        correos: cleanEmails
    };

    const resp = await callAuthorized(cfg.companyId, '/api/Correo/Enviar', payload);
    const apiCode = String(resp.data?.codigo ?? resp.status);
    if (!resp.ok || apiCode !== '200') {
        throw new Error(buildApiErrorMessage('Error enviando documento por correo TFHKA', resp));
    }
    return resp.data;
}

async function annulDocument(companyId, { serie = undefined, tipoDocumento = '01', numeroDocumento, motivoAnulacion, saleId = null, creditNoteId = null, userId = 'system' } = {}) {
    const cfg = getEffectiveConfig(companyId, { includePassword: false });
    assertIntegrationEnabled(cfg, 'anular documentos fiscales');
    const numDoc = extractNumericDocumentNumber(numeroDocumento);
    if (!numDoc) throw new Error('numeroDocumento numérico requerido para anular.');
    const motivo = String(motivoAnulacion || '').trim().slice(0, 255);
    if (!motivo) throw new Error('motivoAnulacion es obligatorio.');

    let targetSale = null;
    let targetCreditNote = null;
    if (saleId) {
        targetSale = await Sale.findOne({ where: { id: saleId, companyId: cfg.companyId } });
        if (!targetSale) {
            const err = new Error('La venta indicada no existe en esta empresa.');
            err.statusCode = 404;
            throw err;
        }
        const expectedDoc = extractNumericDocumentNumber(targetSale.digitalDocumentNumber);
        const expectedCtrl = extractNumericDocumentNumber(targetSale.digitalControlNumber);
        if (expectedDoc && expectedDoc !== numDoc && expectedCtrl !== numDoc) {
            const err = new Error('El numeroDocumento no coincide con el documento fiscal emitido para esa venta.');
            err.statusCode = 422;
            throw err;
        }
    }
    if (creditNoteId) {
        targetCreditNote = await CreditNote.findOne({ where: { id: creditNoteId, companyId: cfg.companyId } });
        if (!targetCreditNote) {
            const err = new Error('La nota de crédito indicada no existe en esta empresa.');
            err.statusCode = 404;
            throw err;
        }
        const expectedDoc = extractNumericDocumentNumber(targetCreditNote.digitalDocumentNumber);
        const expectedCtrl = extractNumericDocumentNumber(targetCreditNote.digitalControlNumber);
        if (expectedDoc && expectedDoc !== numDoc && expectedCtrl !== numDoc) {
            const err = new Error('El numeroDocumento no coincide con el documento fiscal emitido para esa nota de crédito.');
            err.statusCode = 422;
            throw err;
        }
    }

    const { fechaEmision, horaEmision } = formatCaracasDateTime();
    const payload = {
        serie: serie !== undefined ? String(serie).slice(0, 20) : cfg.serie,
        tipoDocumento: String(tipoDocumento),
        numeroDocumento: numDoc,
        motivoAnulacion: motivo,
        fechaAnulacion: fechaEmision,
        horaAnulacion: horaEmision
    };

    const resp = await callAuthorized(cfg.companyId, '/api/Anular', payload);
    const apiCode = String(resp.data?.codigo ?? resp.status);
    if (!resp.ok || apiCode !== '200') {
        throw new Error(buildApiErrorMessage('Error anulando documento TFHKA', resp));
    }

    if (targetSale) {
        await targetSale.update({ digitalStatus: 'annulled', digitalError: null });
    }
    if (targetCreditNote) {
        await targetCreditNote.update({ digitalStatus: 'annulled', digitalError: null });
    }

    try {
        await AuditLog.create({
            id: generateRobustId(),
            companyId: cfg.companyId,
            userId: userId || 'system',
            action: 'TFHKA_DIGITAL_ANNUL',
            entityId: String(saleId || creditNoteId || numDoc),
            description: `Documento digital anulado: Tipo=${tipoDocumento} Doc=${numDoc} Motivo=${motivo}`,
            timestamp: new Date().toISOString()
        });
    } catch (auditErr) {
        console.warn('[TFHKA] No se pudo registrar AuditLog de anulación digital:', auditErr.message);
    }

    return resp.data;
}

function buildTaxSubtotalsRaw(detallesBuilt) {
    const buckets = new Map();
    for (const row of detallesBuilt) {
        const key = `${row.codigoImpuesto}|${row.tasaIVA.toFixed(2)}`;
        const prev = buckets.get(key) || {
            codigoTotalImp: row.codigoImpuesto,
            alicuotaImp: row.tasaIVA,
            baseImponibleImp: 0,
            valorTotalImp: 0
        };
        prev.baseImponibleImp = round2(prev.baseImponibleImp + row.precioItem);
        prev.valorTotalImp = round2(prev.valorTotalImp + row.valorIVA);
        buckets.set(key, prev);
    }
    return Array.from(buckets.values());
}

function formatTaxSubtotals(rawBuckets) {
    return rawBuckets.map(b => ({
        codigoTotalImp: b.codigoTotalImp,
        alicuotaImp: fmt2(b.alicuotaImp),
        baseImponibleImp: fmt2(b.baseImponibleImp),
        valorTotalImp: fmt2(b.valorTotalImp)
    }));
}

function buildTaxSubtotals(detallesBuilt) {
    return formatTaxSubtotals(buildTaxSubtotalsRaw(detallesBuilt));
}

function buildSaleDocumentPayload(sale, options = {}) {
    const {
        customer = null,
        items = null,
        productsById = new Map(),
        serie = '',
        autoNumber = true,
        numeroDocumento = null,
        transaccionId = null,
        defaultTaxRate = 16,
        tipoDocumento = '01',
        monedaOrigen = null,
        localCurrency = process.env.TFHKA_DIGITAL_LOCAL_CURRENCY || DEFAULT_LOCAL_CURRENCY
    } = options;

    const legalCurrency = String(localCurrency || DEFAULT_LOCAL_CURRENCY).trim().toUpperCase().slice(0, 3);
    const rawItems = Array.isArray(items) ? items : (sale.SaleItems || sale.items || []);
    if (rawItems.length === 0) {
        throw new Error('La venta no contiene renglones (items) para emitir documento fiscal.');
    }
    if (rawItems.length > 300) {
        throw new Error(`El documento tiene ${rawItems.length} renglones y supera el límite oficial de 300 ítems de The Factory HKA.`);
    }

    const rawRate = Number(sale.exchangeRate);
    const exchangeRate = Number.isFinite(rawRate) && rawRate > 1 ? rawRate : 1;
    const taxInfo = sale.taxInfo && typeof sale.taxInfo === 'object' ? sale.taxInfo : {};
    const inferredCurrency = String(monedaOrigen || taxInfo.currency || sale.currency || (exchangeRate > 1 ? 'USD' : legalCurrency)).toUpperCase();
    const isOrigForeign = inferredCurrency !== 'VES' && inferredCurrency !== 'BSD' && inferredCurrency !== 'VED' && exchangeRate > 1;
    const toVesFactor = isOrigForeign ? exchangeRate : 1;

    const { fechaEmision, horaEmision } = formatCaracasDateTime(sale.timestamp || sale.date || sale.createdAt);
    const parsedDoc = parseVenezuelanDocument(
        customer?.idDocument || taxInfo.customerDocument || taxInfo.customerRif || sale.customerRif || ''
    );
    const razonSocial = String(customer?.name || sale.customerName || 'Consumidor Final').trim().slice(0, 255) || 'Consumidor Final';
    const direccion = String(customer?.address || taxInfo.customerAddress || 'Venezuela').trim().slice(0, 255) || 'Venezuela';

    const detallesBuilt = [];
    const detallesItems = [];

    // En Isaac POS, precios de SaleItem pueden venir como base o IVA incluido según configuración;
    // usamos sale.subtotal/sale.tax para derivar si el precio unitario registrado incluye IVA cuando tax > 0.
    const rawItemsSum = rawItems.reduce((acc, it) => acc + (Number(it.price || 0) * Number(it.quantity || 0)), 0);
    const saleTaxNum = Number(sale.tax || 0);
    const saleSubtotalNum = Number(sale.subtotal || 0);
    const saleTotalNum = Number(sale.total || 0);
    const saleIgtfNum = Number(sale.igtfAmount || 0);
    const saleTotalNoIgtf = Math.max(0, saleTotalNum - saleIgtfNum);
    const sumTol = Math.max(0.05, rawItemsSum * 0.01);
    const pricesIncludeTax = saleTaxNum > 0 && rawItemsSum > 0 && (
        (
            Math.abs(rawItemsSum - (saleSubtotalNum + saleTaxNum)) <= sumTol &&
            Math.abs(rawItemsSum - saleSubtotalNum) > 0.05
        ) ||
        (
            saleTotalNoIgtf > 0 &&
            Math.abs(rawItemsSum - saleTotalNoIgtf) <= sumTol
        ) ||
        (
            saleTotalNum > 0 &&
            Math.abs(rawItemsSum - saleTotalNum) <= sumTol
        )
    );

    let montoGravadoTotal = 0;
    let montoExentoTotal = 0;
    let totalIVA = 0;
    let totalDescuentoItems = 0;

    rawItems.forEach((item, idx) => {
        const product = item.productId ? productsById.get(item.productId) : null;
        const cantidad = Math.max(0.0001, Number(item.quantity || 1));
        const { codigoImpuesto, tasaIVA } = resolveTaxCodeAndRate(item, product, saleTaxNum, defaultTaxRate);

        const rawPriceOrig = Math.max(0, Number(item.price || item.unitPrice || 0));
        const unitBaseOrig = (pricesIncludeTax && tasaIVA > 0)
            ? rawPriceOrig / (1 + (tasaIVA / 100))
            : rawPriceOrig;

        const precioUnitarioVes = round2(unitBaseOrig * toVesFactor);
        const lineBeforeDiscVes = round2(precioUnitarioVes * cantidad);
        const itemPromoDiscVes = round2(Math.max(0, Number(item.promoDiscount || 0)) * toVesFactor);
        const descuentoVes = Math.min(lineBeforeDiscVes, itemPromoDiscVes);
        const precioItemVes = round2(lineBeforeDiscVes - descuentoVes);
        const valorIVAVes = tasaIVA > 0 ? round2(precioItemVes * (tasaIVA / 100)) : 0;
        const valorTotalItemVes = round2(precioItemVes + valorIVAVes);

        totalDescuentoItems = round2(totalDescuentoItems + descuentoVes);

        if (codigoImpuesto === 'E') {
            montoExentoTotal = round2(montoExentoTotal + precioItemVes);
        } else {
            montoGravadoTotal = round2(montoGravadoTotal + precioItemVes);
            totalIVA = round2(totalIVA + valorIVAVes);
        }

        detallesBuilt.push({ codigoImpuesto, tasaIVA, precioItem: precioItemVes, valorIVA: valorIVAVes });

        const rawCode = String(product?.sku || product?.barcode || item.productId || `ITEM${idx + 1}`).trim();
        // La plantilla PDF de TFHKA desborda sobre Descripción si CodigoPLU > 12 chars.
        const cleanPlu = rawCode.length > 12 ? rawCode.slice(-12) : rawCode;
        const detalle = {
            numeroLinea: String(idx + 1),
            codigoPLU: cleanPlu,
            indicadorBienoServicio: sale.isService ? '2' : '1',
            descripcion: String(item.name || 'Producto').trim().slice(0, 255) || 'Producto',
            cantidad: fmt4(cantidad),
            unidadMedida: mapUnitMeasure(item.unit || product?.stockUnit || 'NIU', Boolean(sale.isService)),
            precioUnitario: fmt2(precioUnitarioVes),
            precioAntesDescuento: fmt2(lineBeforeDiscVes),
            descuentoMonto: fmt2(descuentoVes),
            precioItem: fmt2(precioItemVes),
            codigoImpuesto,
            tasaIVA: fmt2(tasaIVA),
            valorIVA: fmt2(valorIVAVes),
            valorTotalItem: fmt2(valorTotalItemVes)
        };
        detallesItems.push(detalle);
    });

    // Según Ejemplos #2 y #3 de TFHKA:
    // - Descuento por ítem ya viene restado en PrecioItem -> SubtotalAntesDescuento = suma de PrecioItem.
    // - Descuento global adicional se refleja en TotalDescuento y ListaDescBonificacion.
    const subtotalAntesDescGlobal = round2(montoGravadoTotal + montoExentoTotal);
    const saleGlobalDiscountVes = round2(Math.max(0, Number(sale.discount || 0)) * toVesFactor);
    const totalDescuentoGlobal = Math.min(subtotalAntesDescGlobal, Math.max(0, round2(saleGlobalDiscountVes - totalDescuentoItems)));
    const adjustedVes = applyGlobalDiscountToTaxBuckets(buildTaxSubtotalsRaw(detallesBuilt), totalDescuentoGlobal);
    const subtotal = round2(adjustedVes.montoGravadoNeto + adjustedVes.montoExentoNeto);
    const totalIVANeto = adjustedVes.totalIVANeto;
    const montoTotalConIVA = round2(subtotal + totalIVANeto);

    const igtfOrig = round2(Math.max(0, Number(sale.igtfAmount || 0)));
    const igtfVes = isOrigForeign ? round2(igtfOrig * exchangeRate) : igtfOrig;
    const totalAPagar = round2(montoTotalConIVA + igtfVes);

    // Formas de pago (Catálogo 11 oficial TFHKA)
    const rawPayments = Array.isArray(sale.paymentMethods) && sale.paymentMethods.length > 0
        ? sale.paymentMethods
        : [{ method: sale.paymentMethod || 'efectivo_bs', amount: isOrigForeign ? round2(totalAPagar / exchangeRate) : totalAPagar, currency: isOrigForeign ? 'USD' : legalCurrency }];

    const formasPago = rawPayments.map((p) => {
        const methodKey = p.method || p.paymentMethod || p.type || 'efectivo_bs';
        const mapped = mapPaymentMethodCode(methodKey);
        const rawPayCur = String(p.currency || (isForeignPaymentMethod(methodKey, isOrigForeign ? 'USD' : legalCurrency) ? 'USD' : legalCurrency)).toUpperCase().slice(0, 3);
        const pCurrency = (rawPayCur === 'VES' || rawPayCur === 'BS') ? legalCurrency : rawPayCur;
        const appliedCandidate = Number(p.appliedAmount ?? p.montoAplicado ?? 0);
        const rawCandidate = Number(p.amount ?? p.monto ?? 0);
        const pAmountRaw = (Number.isFinite(appliedCandidate) && appliedCandidate > 0)
            ? appliedCandidate
            : Math.max(0, Number.isFinite(rawCandidate) ? rawCandidate : 0);
        let resolvedMonto = pAmountRaw > 0
            ? pAmountRaw
            : (pCurrency === 'USD' && exchangeRate > 1 ? totalAPagar / exchangeRate : totalAPagar);
        if (
            rawPayments.length === 1 &&
            (pCurrency === legalCurrency || pCurrency === 'VES' || pCurrency === 'VED') &&
            Math.abs(resolvedMonto - totalAPagar) < 1.0
        ) {
            resolvedMonto = totalAPagar;
        }
        const pEntry = {
            descripcion: mapped.descripcion,
            fecha: fechaEmision,
            forma: mapped.forma,
            monto: fmt2(resolvedMonto),
            moneda: pCurrency
        };
        if (pCurrency !== legalCurrency && pCurrency !== 'VES' && pCurrency !== 'VED' && exchangeRate > 1) {
            pEntry.tipoCambio = fmtRate(Number(p.exchangeRate) > 1 ? Number(p.exchangeRate) : exchangeRate);
        } else {
            pEntry.tipoCambio = '0.0000';
        }
        return pEntry;
    });

    const identificacionDocumento = {
        tipoDocumento: String(tipoDocumento),
        fechaEmision,
        fechaVencimiento: fechaEmision,
        horaEmision,
        tipoDePago: sale.paymentStatus === 'pending' ? 'Credito' : 'Inmediato',
        serie: String(serie || '').slice(0, 20),
        tipoDeVenta: 'Interna',
        moneda: legalCurrency,
        transaccionId: String(transaccionId || buildTransaccionId('ISV', sale.id)).slice(0, 50)
    };
    if (!autoNumber) {
        const num = extractNumericDocumentNumber(numeroDocumento || sale.documentNumber);
        if (num) identificacionDocumento.numeroDocumento = num;
    }

    const comprador = {
        tipoIdentificacion: parsedDoc.tipoIdentificacion,
        numeroIdentificacion: parsedDoc.numeroIdentificacion,
        razonSocial,
        direccion,
        pais: 'VE',
        notificar: customer?.email ? 'Si' : 'No'
    };
    if (customer?.phone) {
        comprador.telefono = [String(customer.phone).trim().slice(0, 30)];
    }
    if (customer?.email && String(customer.email).includes('@')) {
        comprador.correo = [String(customer.email).trim()];
    }

    const impuestosSubtotal = formatTaxSubtotals(adjustedVes.buckets);
    // Oficial TFHKA (Ejemplos #5 IGTF COMPLETO y #6 IGTF Parcial + FAQ):
    // El IGTF 3% se declara dentro de ImpuestosSubtotal con CodigoTotalImp = "IGTF".
    // Tomamos la base real pagada en divisas (evita desfase de centavos al dividir IGTF redondeado / 0.03).
    let igtfBaseVes = 0;
    let igtfBaseUsd = 0;
    if (igtfVes > 0) {
        let foreignPaidVes = 0;
        let foreignPaidUsd = 0;
        for (const p of formasPago) {
            const payCur = String(p.moneda || '').toUpperCase();
            if (payCur && payCur !== legalCurrency && payCur !== 'VES' && payCur !== 'VED') {
                const amt = Number(p.monto || 0);
                const rate = Number(p.tipoCambio || 0) > 1 ? Number(p.tipoCambio) : exchangeRate;
                if (amt > 0) {
                    foreignPaidUsd = round2(foreignPaidUsd + amt);
                    foreignPaidVes = round2(foreignPaidVes + (amt * rate));
                }
            }
        }
        if (foreignPaidVes > 0) {
            // Si el pago en divisas ya incluye el propio IGTF (caso pago total en USD), descontarlo para obtener la base neta.
            const netForeignVes = foreignPaidVes > montoTotalConIVA
                ? Math.max(0, round2(foreignPaidVes - igtfVes))
                : foreignPaidVes;
            igtfBaseVes = Math.min(montoTotalConIVA, round2(netForeignVes));
            const totalConIvaUsd = exchangeRate > 1 ? round2(montoTotalConIVA / exchangeRate) : 0;
            const netForeignUsd = (exchangeRate > 1 && foreignPaidUsd > totalConIvaUsd)
                ? Math.max(0, round2(foreignPaidUsd - igtfOrig))
                : foreignPaidUsd;
            igtfBaseUsd = exchangeRate > 1
                ? Math.min(totalConIvaUsd, round2(netForeignUsd))
                : round2(igtfBaseVes);
        } else {
            igtfBaseVes = Math.min(montoTotalConIVA, round2(igtfVes / 0.03));
            igtfBaseUsd = isOrigForeign
                ? round2(igtfBaseVes / exchangeRate)
                : round2(igtfBaseVes / (exchangeRate > 1 ? exchangeRate : 1));
        }
        impuestosSubtotal.unshift({
            codigoTotalImp: 'IGTF',
            alicuotaImp: '3.00',
            baseImponibleImp: fmt2(igtfBaseVes),
            valorTotalImp: fmt2(igtfVes)
        });
    }

    const totales = {
        nroItems: String(detallesItems.length),
        montoGravadoTotal: fmt2(adjustedVes.montoGravadoNeto),
        montoExentoTotal: fmt2(adjustedVes.montoExentoNeto),
        montoPercibidoTotal: '0.00',
        subtotalAntesDescuento: fmt2(subtotalAntesDescGlobal),
        subtotal: fmt2(subtotal),
        totalIVA: fmt2(totalIVANeto),
        montoTotalConIVA: fmt2(montoTotalConIVA),
        totalAPagar: fmt2(totalAPagar),
        impuestosSubtotal,
        formasPago
    };
    if (totalDescuentoGlobal > 0) {
        totales.totalDescuento = fmt2(totalDescuentoGlobal);
        totales.listaDescBonificacion = [
            { descDescuento: 'Descuento general de venta', montoDescuento: fmt2(totalDescuentoGlobal) }
        ];
    }

    const encabezado = {
        identificacionDocumento,
        comprador,
        totales
    };

    if (exchangeRate > 1) {
        const inv = 1 / exchangeRate;
        const gravUsd = round2(montoGravadoTotal * inv);
        const exenUsd = round2(montoExentoTotal * inv);
        const descUsd = round2(totalDescuentoGlobal * inv);
        const subAntesUsd = round2(gravUsd + exenUsd);
        const rawUsdBuckets = buildTaxSubtotalsRaw(
            detallesBuilt.map(d => ({
                codigoImpuesto: d.codigoImpuesto,
                tasaIVA: d.tasaIVA,
                precioItem: round2(d.precioItem * inv),
                valorIVA: round2(d.valorIVA * inv)
            }))
        );
        const adjustedUsd = applyGlobalDiscountToTaxBuckets(rawUsdBuckets, descUsd);
        const subUsd = round2(adjustedUsd.montoGravadoNeto + adjustedUsd.montoExentoNeto);
        const ivaUsd = adjustedUsd.totalIVANeto;
        const totalConIvaUsd = round2(subUsd + ivaUsd);
        const totalAPagarUsd = round2(totalConIvaUsd + igtfOrig);
        const otraImpuestos = formatTaxSubtotals(adjustedUsd.buckets);
        if (igtfVes > 0) {
            otraImpuestos.unshift({
                codigoTotalImp: 'IGTF',
                alicuotaImp: '3.00',
                baseImponibleImp: fmt2(igtfBaseUsd),
                valorTotalImp: fmt2(igtfOrig)
            });
        }

        const otra = {
            moneda: 'USD',
            tipoCambio: fmtRate(exchangeRate),
            montoGravadoTotal: fmt2(adjustedUsd.montoGravadoNeto),
            montoPercibidoTotal: '0.00',
            montoExentoTotal: fmt2(adjustedUsd.montoExentoNeto),
            subtotalAntesDescuento: fmt2(subAntesUsd),
            subtotal: fmt2(subUsd),
            totalIVA: fmt2(ivaUsd),
            montoTotalConIVA: fmt2(totalConIvaUsd),
            totalAPagar: fmt2(totalAPagarUsd),
            impuestosSubtotal: otraImpuestos
        };
        if (descUsd > 0) {
            otra.totalDescuento = fmt2(descUsd);
            otra.listaDescBonificacion = [
                { descDescuento: 'Descuento general de venta', montoDescuento: fmt2(descUsd) }
            ];
        }
        encabezado.totalesOtraMoneda = otra;
    }

    return {
        documentoElectronico: {
            encabezado,
            detallesItems,
            infoAdicional: [
                { campo: 'ReferenciaInternaPOS', valor: String(sale.documentNumber || sale.id).slice(0, 100) }
            ]
        }
    };
}

function buildCreditNoteDocumentPayload(creditNote, options = {}) {
    const {
        affectedSale = null,
        customer = null,
        productsById = new Map(),
        serie = '',
        autoNumber = true,
        numeroDocumento = null,
        transaccionId = null,
        defaultTaxRate = 16
    } = options;

    const rawItems = Array.isArray(creditNote.items) && creditNote.items.length > 0
        ? creditNote.items
        : [{
            name: creditNote.reason || 'Devolucion / Ajuste fiscal',
            quantity: 1,
            price: Number(creditNote.subtotal || creditNote.totalAmount || 0),
            taxRate: Number(creditNote.taxAmount || 0) > 0 ? defaultTaxRate : 0
        }];

    const exchangeRate = Number(creditNote.exchangeRate) > 1 ? Number(creditNote.exchangeRate) : 1;
    const isNcForeign = String(creditNote.currency || 'VES').toUpperCase() !== 'VES' && String(creditNote.currency || 'VES').toUpperCase() !== 'BSD' && exchangeRate > 1;
    const affectedNum = extractNumericDocumentNumber(
        affectedSale?.digitalControlNumber || affectedSale?.digitalDocumentNumber || creditNote.affectedInvoiceNumber
    );
    if (!affectedNum) {
        throw new Error('La Nota de Crédito electrónica requiere numeroFacturaAfectada numérico (factura digital previa).');
    }

    // Garantizar que fechaEmision de la NC no sea anterior a fechaFacturaAfectada (regla SENIAT)
    const affectedRefMs = Date.parse(affectedSale?.digitalIssuedAt || affectedSale?.timestamp || affectedSale?.date || '') || 0;
    const ncRefMs = Date.parse(creditNote.date || '') || 0;
    const effectiveNcDate = (affectedRefMs > 0 && ncRefMs > 0 && ncRefMs < affectedRefMs)
        ? new Date(Math.max(Date.now(), affectedRefMs)).toISOString()
        : (creditNote.date || new Date().toISOString());

    const basePayload = buildSaleDocumentPayload(
        {
            id: creditNote.id,
            documentNumber: creditNote.creditNoteNumber,
            date: effectiveNcDate,
            subtotal: creditNote.subtotal,
            tax: creditNote.taxAmount,
            discount: 0,
            igtfAmount: 0,
            total: creditNote.totalAmount,
            exchangeRate,
            customerName: creditNote.customerName,
            customerRif: creditNote.customerRif,
            paymentMethod: isNcForeign ? 'efectivo_usd' : 'efectivo_bs',
            taxInfo: { currency: creditNote.currency || 'VES' }
        },
        {
            customer,
            items: rawItems,
            productsById,
            serie,
            autoNumber,
            numeroDocumento,
            transaccionId: transaccionId || buildTransaccionId('ISNC', creditNote.id),
            defaultTaxRate,
            tipoDocumento: '02',
            monedaOrigen: creditNote.currency || 'VES'
        }
    );

    const affectedDate = formatCaracasDateTime(affectedSale?.digitalIssuedAt || affectedSale?.timestamp || affectedSale?.date || creditNote.date).fechaEmision;
    let affectedAmountVes;
    if (affectedSale) {
        const saleRate = Number(affectedSale.exchangeRate) > 1 ? Number(affectedSale.exchangeRate) : exchangeRate;
        const saleCur = String(affectedSale.taxInfo?.currency || affectedSale.currency || (saleRate > 1 ? 'USD' : 'VES')).toUpperCase();
        const isSaleForeign = saleCur !== 'VES' && saleCur !== 'BSD' && saleCur !== 'VED' && saleRate > 1;
        affectedAmountVes = round2(Number(affectedSale.total || 0) * (isSaleForeign ? saleRate : 1));
    } else {
        affectedAmountVes = round2(Number(creditNote.totalAmount || 0) * (isNcForeign ? exchangeRate : 1));
    }

    Object.assign(basePayload.documentoElectronico.encabezado.identificacionDocumento, {
        serieFacturaAfectada: String(affectedSale?.digitalSerie ?? serie ?? '').slice(0, 20),
        numeroFacturaAfectada: affectedNum,
        fechaFacturaAfectada: affectedDate,
        montoFacturaAfectada: fmt2(affectedAmountVes),
        comentarioFacturaAfectada: String(creditNote.reason || creditNote.notes || 'Devolucion de mercancia').slice(0, 255)
    });

    return basePayload;
}

async function emitRawDocument(companyId, requestBody) {
    const cfg = getEffectiveConfig(companyId, { includePassword: false });
    assertIntegrationEnabled(cfg, 'emitir documentos fiscales');
    const resp = await callAuthorized(cfg.companyId, '/api/Emision', requestBody);
    const apiCode = String(resp.data?.codigo ?? resp.status);
    return {
        ok: resp.ok && apiCode === '200' && Boolean(resp.data?.resultado),
        httpStatus: resp.status,
        codigo: apiCode,
        data: resp.data
    };
}

async function issueSaleInvoice(companyId, saleId, options = {}) {
    const cfg = getEffectiveConfig(companyId, { includePassword: false });
    assertIntegrationEnabled(cfg, 'emitir facturas digitales');
    const sale = await Sale.findOne({
        where: { id: saleId, companyId: cfg.companyId },
        include: [
            { model: SaleItem, as: 'SaleItems' },
            { model: Customer, as: 'Customer', required: false }
        ]
    });
    if (!sale) {
        throw new Error(`Venta ${saleId} no encontrada para este comercio.`);
    }

    if (sale.digitalStatus === 'issued' && sale.digitalControlNumber && !options.forceReemit) {
        return {
            alreadyIssued: true,
            saleId: sale.id,
            provider: sale.digitalProvider || PROVIDER_ID,
            numeroDocumento: sale.digitalDocumentNumber,
            numeroControl: sale.digitalControlNumber,
            serie: sale.digitalSerie || '',
            urlConsulta: sale.digitalUrlConsulta || null,
            transaccionId: sale.digitalTransaccionId || null,
            issuedAt: sale.digitalIssuedAt || null
        };
    }

    const transaccionId = sale.digitalTransaccionId || buildTransaccionId('ISV', sale.id);
    const claimAllowedStatuses = options.forceReemit
        ? { [Op.or]: [{ [Op.is]: null }, { [Op.ne]: 'pending' }] }
        : { [Op.or]: [{ [Op.is]: null }, { [Op.in]: ['idle', 'none', 'error', 'failed', ''] }] };
    const [claimedRows] = await Sale.update(
        {
            digitalProvider: PROVIDER_ID,
            digitalStatus: 'pending',
            digitalTransaccionId: transaccionId,
            digitalError: null
        },
        {
            where: {
                id: sale.id,
                companyId: cfg.companyId,
                digitalStatus: claimAllowedStatuses
            }
        }
    );
    if (claimedRows === 0) {
        const fresh = await Sale.findOne({ where: { id: sale.id, companyId: cfg.companyId } });
        if (fresh?.digitalStatus === 'issued' && fresh.digitalControlNumber && !options.forceReemit) {
            return {
                alreadyIssued: true,
                saleId: fresh.id,
                provider: fresh.digitalProvider || PROVIDER_ID,
                numeroDocumento: fresh.digitalDocumentNumber,
                numeroControl: fresh.digitalControlNumber,
                serie: fresh.digitalSerie || '',
                urlConsulta: fresh.digitalUrlConsulta || null,
                transaccionId: fresh.digitalTransaccionId || null,
                issuedAt: fresh.digitalIssuedAt || null
            };
        }
        const lockErr = new Error('Esta venta ya está siendo emitida ante The Factory HKA. Espera unos segundos y verifica su estado.');
        lockErr.code = 'DIGITAL_EMIT_IN_PROGRESS';
        lockErr.statusCode = 409;
        throw lockErr;
    }

    const productIds = [...new Set((sale.SaleItems || []).map(i => i.productId).filter(Boolean))];
    const productsById = new Map();
    if (productIds.length > 0) {
        const products = await Product.findAll({
            where: { id: productIds, companyId: cfg.companyId },
            attributes: ['id', 'sku', 'barcode', 'taxStatus', 'stockUnit']
        });
        for (const p of products) productsById.set(p.id, p);
    }

    const effectiveSerie = options.serie !== undefined ? options.serie : cfg.serie;
    const effectiveAutoNumber = options.autoNumber !== undefined ? options.autoNumber : cfg.autoNumber;
    let effectiveDocNumber = options.numeroDocumento ? extractNumericDocumentNumber(options.numeroDocumento) : '';
    let requestBody;
    try {
        if (!effectiveAutoNumber && !effectiveDocNumber) {
            effectiveDocNumber = await resolveNextManualDocumentNumber(cfg.companyId, {
                serie: effectiveSerie,
                tipoDocumento: '01'
            });
        }
        requestBody = buildSaleDocumentPayload(sale, {
            customer: sale.Customer || null,
            items: sale.SaleItems || [],
            productsById,
            serie: effectiveSerie,
            autoNumber: effectiveAutoNumber,
            numeroDocumento: effectiveDocNumber || options.numeroDocumento,
            transaccionId,
            defaultTaxRate: cfg.defaultTaxRate
        });
    } catch (prepErr) {
        await sale.update({ digitalStatus: 'error', digitalError: prepErr.message });
        throw prepErr;
    }

    let emitResp;
    try {
        emitResp = await emitRawDocument(cfg.companyId, requestBody);
    } catch (netErr) {
        await sale.update({ digitalStatus: 'error', digitalError: netErr.message });
        throw netErr;
    }
    if (!emitResp.ok) {
        // Regla oficial TFHKA: código 201 = documento duplicado. NO reintentar; reconciliar vía EstadoDocumento.
        if (String(emitResp.codigo) === '201') {
            try {
                const statusRes = await getDocumentStatus(cfg.companyId, {
                    serie: effectiveSerie,
                    tipoDocumento: '01',
                    transaccionId
                });
                const st = statusRes?.estado || {};
                const recoveredControl = st.numeroControl || null;
                const recoveredDocNum = st.numeroDocumento || null;
                if (recoveredControl || recoveredDocNum) {
                    const issuedAt = new Date().toISOString();
                    await sale.update({
                        digitalProvider: PROVIDER_ID,
                        digitalStatus: 'issued',
                        digitalDocumentNumber: recoveredDocNum,
                        digitalControlNumber: recoveredControl,
                        digitalSerie: effectiveSerie,
                        digitalTransaccionId: transaccionId,
                        digitalUrlConsulta: st.urlConsulta || null,
                        digitalIssuedAt: issuedAt,
                        digitalError: null
                    });
                    await syncFiscalBookControlNumber({
                        companyId: cfg.companyId,
                        saleId: sale.id,
                        documentNumber: recoveredDocNum,
                        controlNumber: recoveredControl,
                        issuedAt
                    });
                    return {
                        alreadyIssued: true,
                        reconciledFrom201: true,
                        saleId: sale.id,
                        provider: PROVIDER_ID,
                        numeroDocumento: recoveredDocNum,
                        numeroControl: recoveredControl,
                        serie: effectiveSerie,
                        urlConsulta: st.urlConsulta || null,
                        transaccionId,
                        issuedAt
                    };
                }
            } catch (recErr) {
                console.warn(`[TFHKA] Falló reconciliación 201 para venta ${sale.id}:`, recErr.message);
            }
        }

        const errMsg = buildApiErrorMessage('Rechazo TFHKA al emitir factura', { status: emitResp.httpStatus, data: emitResp.data });
        await sale.update({
            digitalProvider: PROVIDER_ID,
            digitalStatus: 'error',
            digitalTransaccionId: transaccionId,
            digitalError: errMsg
        });
        const err = new Error(errMsg);
        err.code = emitResp.codigo;
        err.retryable = emitResp.codigo === '204' || emitResp.httpStatus >= 500;
        err.tfhkaResponse = emitResp.data;
        throw err;
    }

    const res = emitResp.data.resultado;
    const issuedAt = new Date().toISOString();
    const finalSerie = res.serie ?? effectiveSerie ?? '';
    await sale.update({
        digitalProvider: PROVIDER_ID,
        digitalStatus: 'issued',
        digitalDocumentNumber: res.numeroDocumento || null,
        digitalControlNumber: res.numeroControl || null,
        digitalSerie: finalSerie,
        digitalTransaccionId: res.transaccionId || transaccionId,
        digitalUrlConsulta: res.urlConsulta || null,
        digitalIssuedAt: issuedAt,
        digitalError: null
    });
    await syncFiscalBookControlNumber({
        companyId: cfg.companyId,
        saleId: sale.id,
        documentNumber: res.numeroDocumento || null,
        controlNumber: res.numeroControl || null,
        issuedAt
    });

    try {
        await AuditLog.create({
            id: generateRobustId(),
            companyId: cfg.companyId,
            userId: options.userId || 'system',
            action: 'TFHKA_DIGITAL_EMIT_SALE',
            entityId: String(sale.id),
            description: `Factura digital emitida: Doc=${res.numeroDocumento || 'N/A'} Control=${res.numeroControl || 'N/A'} (Venta ${sale.id})`,
            timestamp: issuedAt
        });
    } catch (auditErr) {
        console.warn('[TFHKA] No se pudo registrar AuditLog de factura digital:', auditErr.message);
    }

    return {
        alreadyIssued: false,
        saleId: sale.id,
        provider: PROVIDER_ID,
        numeroDocumento: res.numeroDocumento || null,
        numeroControl: res.numeroControl || null,
        serie: finalSerie,
        urlConsulta: res.urlConsulta || null,
        transaccionId: res.transaccionId || transaccionId,
        issuedAt,
        resultado: res
    };
}

async function issueCreditNoteDocument(companyId, creditNoteId, options = {}) {
    const cfg = getEffectiveConfig(companyId, { includePassword: false });
    assertIntegrationEnabled(cfg, 'emitir notas de crédito digitales');
    const creditNote = await CreditNote.findOne({
        where: { id: creditNoteId, companyId: cfg.companyId }
    });
    if (!creditNote) {
        throw new Error(`Nota de crédito ${creditNoteId} no encontrada para este comercio.`);
    }

    if (creditNote.digitalStatus === 'issued' && creditNote.digitalControlNumber && !options.forceReemit) {
        return {
            alreadyIssued: true,
            creditNoteId: creditNote.id,
            provider: creditNote.digitalProvider || PROVIDER_ID,
            numeroDocumento: creditNote.digitalDocumentNumber,
            numeroControl: creditNote.digitalControlNumber,
            serie: creditNote.digitalSerie || '',
            urlConsulta: creditNote.digitalUrlConsulta || null,
            transaccionId: creditNote.digitalTransaccionId || null,
            issuedAt: creditNote.digitalIssuedAt || null
        };
    }

    const transaccionId = creditNote.digitalTransaccionId || buildTransaccionId('ISNC', creditNote.id);
    const claimAllowedStatuses = options.forceReemit
        ? { [Op.or]: [{ [Op.is]: null }, { [Op.ne]: 'pending' }] }
        : { [Op.or]: [{ [Op.is]: null }, { [Op.in]: ['idle', 'none', 'error', 'failed', ''] }] };
    const [claimedRows] = await CreditNote.update(
        {
            digitalProvider: PROVIDER_ID,
            digitalStatus: 'pending',
            digitalTransaccionId: transaccionId,
            digitalError: null
        },
        {
            where: {
                id: creditNote.id,
                companyId: cfg.companyId,
                digitalStatus: claimAllowedStatuses
            }
        }
    );
    if (claimedRows === 0) {
        const fresh = await CreditNote.findOne({ where: { id: creditNote.id, companyId: cfg.companyId } });
        if (fresh?.digitalStatus === 'issued' && fresh.digitalControlNumber && !options.forceReemit) {
            return {
                alreadyIssued: true,
                creditNoteId: fresh.id,
                provider: fresh.digitalProvider || PROVIDER_ID,
                numeroDocumento: fresh.digitalDocumentNumber,
                numeroControl: fresh.digitalControlNumber,
                serie: fresh.digitalSerie || '',
                urlConsulta: fresh.digitalUrlConsulta || null,
                transaccionId: fresh.digitalTransaccionId || null,
                issuedAt: fresh.digitalIssuedAt || null
            };
        }
        const lockErr = new Error('Esta nota de crédito ya está siendo emitida ante The Factory HKA. Espera unos segundos y verifica su estado.');
        lockErr.code = 'DIGITAL_EMIT_IN_PROGRESS';
        lockErr.statusCode = 409;
        throw lockErr;
    }

    const affectedSale = creditNote.saleId
        ? await Sale.findOne({ where: { id: creditNote.saleId, companyId: cfg.companyId } })
        : null;
    const customer = creditNote.customerId
        ? await Customer.findOne({ where: { id: creditNote.customerId, companyId: cfg.companyId } })
        : null;
    const ncItems = Array.isArray(creditNote.items) ? creditNote.items : [];
    const productIds = [...new Set(ncItems.map(i => i?.productId).filter(Boolean))];
    const productsById = new Map();
    if (productIds.length > 0) {
        const products = await Product.findAll({
            where: { id: productIds, companyId: cfg.companyId },
            attributes: ['id', 'sku', 'barcode', 'taxStatus', 'stockUnit']
        });
        for (const p of products) productsById.set(p.id, p);
    }

    const effectiveSerie = options.serie !== undefined ? options.serie : cfg.serie;
    const effectiveAutoNumber = options.autoNumber !== undefined ? options.autoNumber : cfg.autoNumber;
    let effectiveDocNumber = options.numeroDocumento ? extractNumericDocumentNumber(options.numeroDocumento) : '';
    let requestBody;
    try {
        if (!effectiveAutoNumber && !effectiveDocNumber) {
            effectiveDocNumber = await resolveNextManualDocumentNumber(cfg.companyId, {
                serie: effectiveSerie,
                tipoDocumento: '02'
            });
        }
        requestBody = buildCreditNoteDocumentPayload(creditNote, {
            affectedSale,
            customer,
            productsById,
            serie: effectiveSerie,
            autoNumber: effectiveAutoNumber,
            numeroDocumento: effectiveDocNumber || options.numeroDocumento,
            transaccionId,
            defaultTaxRate: cfg.defaultTaxRate
        });
    } catch (prepErr) {
        await creditNote.update({ digitalStatus: 'error', digitalError: prepErr.message });
        throw prepErr;
    }

    let emitResp;
    try {
        emitResp = await emitRawDocument(cfg.companyId, requestBody);
    } catch (netErr) {
        await creditNote.update({ digitalStatus: 'error', digitalError: netErr.message });
        throw netErr;
    }
    if (!emitResp.ok) {
        if (String(emitResp.codigo) === '201') {
            try {
                const statusRes = await getDocumentStatus(cfg.companyId, {
                    serie: effectiveSerie,
                    tipoDocumento: '02',
                    transaccionId
                });
                const st = statusRes?.estado || {};
                const recoveredControl = st.numeroControl || null;
                const recoveredDocNum = st.numeroDocumento || null;
                if (recoveredControl || recoveredDocNum) {
                    const issuedAt = new Date().toISOString();
                    await creditNote.update({
                        digitalProvider: PROVIDER_ID,
                        digitalStatus: 'issued',
                        digitalDocumentNumber: recoveredDocNum,
                        digitalControlNumber: recoveredControl,
                        digitalSerie: effectiveSerie,
                        digitalTransaccionId: transaccionId,
                        digitalUrlConsulta: st.urlConsulta || null,
                        digitalIssuedAt: issuedAt,
                        digitalError: null
                    });
                    await syncFiscalBookControlNumber({
                        companyId: cfg.companyId,
                        creditNoteId: creditNote.id,
                        documentNumber: recoveredDocNum,
                        controlNumber: recoveredControl,
                        issuedAt
                    });
                    return {
                        alreadyIssued: true,
                        reconciledFrom201: true,
                        creditNoteId: creditNote.id,
                        provider: PROVIDER_ID,
                        numeroDocumento: recoveredDocNum,
                        numeroControl: recoveredControl,
                        serie: effectiveSerie,
                        urlConsulta: st.urlConsulta || null,
                        transaccionId,
                        issuedAt
                    };
                }
            } catch (recErr) {
                console.warn(`[TFHKA] Falló reconciliación 201 para NC ${creditNote.id}:`, recErr.message);
            }
        }

        const errMsg = buildApiErrorMessage('Rechazo TFHKA al emitir nota de crédito', { status: emitResp.httpStatus, data: emitResp.data });
        await creditNote.update({
            digitalProvider: PROVIDER_ID,
            digitalStatus: 'error',
            digitalTransaccionId: transaccionId,
            digitalError: errMsg
        });
        const err = new Error(errMsg);
        err.code = emitResp.codigo;
        err.retryable = emitResp.codigo === '204' || emitResp.httpStatus >= 500;
        err.tfhkaResponse = emitResp.data;
        throw err;
    }

    const res = emitResp.data.resultado;
    const issuedAt = new Date().toISOString();
    const finalSerie = res.serie ?? effectiveSerie ?? '';
    await creditNote.update({
        digitalProvider: PROVIDER_ID,
        digitalStatus: 'issued',
        digitalDocumentNumber: res.numeroDocumento || null,
        digitalControlNumber: res.numeroControl || null,
        digitalSerie: finalSerie,
        digitalTransaccionId: res.transaccionId || transaccionId,
        digitalUrlConsulta: res.urlConsulta || null,
        digitalIssuedAt: issuedAt,
        digitalError: null
    });
    await syncFiscalBookControlNumber({
        companyId: cfg.companyId,
        creditNoteId: creditNote.id,
        documentNumber: res.numeroDocumento || null,
        controlNumber: res.numeroControl || null,
        issuedAt
    });

    try {
        await AuditLog.create({
            id: generateRobustId(),
            companyId: cfg.companyId,
            userId: options.userId || 'system',
            action: 'TFHKA_DIGITAL_EMIT_CREDIT_NOTE',
            entityId: String(creditNote.id),
            description: `Nota de crédito digital emitida: Doc=${res.numeroDocumento || 'N/A'} Control=${res.numeroControl || 'N/A'} (NC ${creditNote.id})`,
            timestamp: issuedAt
        });
    } catch (auditErr) {
        console.warn('[TFHKA] No se pudo registrar AuditLog de nota de crédito digital:', auditErr.message);
    }

    return {
        alreadyIssued: false,
        creditNoteId: creditNote.id,
        provider: PROVIDER_ID,
        numeroDocumento: res.numeroDocumento || null,
        numeroControl: res.numeroControl || null,
        serie: finalSerie,
        urlConsulta: res.urlConsulta || null,
        transaccionId: res.transaccionId || transaccionId,
        issuedAt,
        resultado: res
    };
}

module.exports = {
    PROVIDER_ID,
    DEFAULT_DEMO_URL,
    DEFAULT_PROD_URL,
    validateBaseUrl,
    formatCaracasDateTime,
    parseVenezuelanDocument,
    mapUnitMeasure,
    mapPaymentMethodCode,
    buildTransaccionId,
    getEffectiveConfig,
    getPublicConfig,
    saveConfig,
    clearTokenCache,
    authenticate,
    getNumerations,
    getLastDocument,
    getDocumentStatus,
    downloadDocumentFile,
    sendDocumentEmail,
    annulDocument,
    buildSaleDocumentPayload,
    buildCreditNoteDocumentPayload,
    emitRawDocument,
    issueSaleInvoice,
    issueCreditNoteDocument
};
