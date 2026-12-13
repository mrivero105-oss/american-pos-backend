import api, { checkServerHealth } from './api';
import { db } from './db';
import localDb from '../db/localDb';
import { cacheAllProductImages } from './imageCache';
import { getSupabaseHeaders, getSupabaseRestUrl, hasSupabaseConfig } from '../config/supabaseConfig';
import cloudAuthAndDataService from './cloudAuthAndDataService';
import secureMobileStorage from '../utils/secureMobileStorage';
import {
    normalizeSaleRecord,
    isProtectedOfflineSale,
    mergeAndSortSalesLists
} from '../domain/salesOffline';
import {
    fetchBusinessSettingsCached,
    fetchTaxSettingsCached,
    fetchExchangeRateCached,
    fetchPaymentMethodsCached
} from '../utils/format';

const SYNC_METADATA_KEY = 'last_sync_timestamp';
let inFlightAutoSyncPromise = null;
let lastAutoSyncCompletedAt = 0;
let inFlightCloudSyncPromise = null;
let lastCloudSyncCompletedAt = 0;

function normalizeAdoptedProduct(p) {
    const stockVal = Number(p.stockQuantity !== undefined ? p.stockQuantity : (p.stock !== undefined ? p.stock : 0));
    const priceVal = Number(p.price !== undefined ? p.price : (p.precio !== undefined ? p.precio : 0));
    const nameVal = p.name || p.nombre || 'Producto';
    const barcodeVal = p.barcode || p.codigo_barras || '';
    const imageVal = p.imageUri || p.imageUrl || p.image || null;
    const categoryVal = p.category || p.categoria || 'General';
    const isServiceVal = Boolean(p.isService) || String(categoryVal).trim().toLowerCase() === 'servicios';

    return {
        ...p,
        id: p.id,
        name: nameVal,
        nombre: nameVal,
        price: priceVal,
        precio: priceVal,
        stock: isServiceVal ? 0 : stockVal,
        stockQuantity: isServiceVal ? 0 : stockVal,
        barcode: barcodeVal,
        codigo_barras: barcodeVal,
        imageUri: imageVal,
        imageUrl: imageVal,
        category: categoryVal,
        categoria: categoryVal,
        taxStatus: p.taxStatus || 'gravable',
        isSoldByWeight: isServiceVal ? false : Boolean(p.isSoldByWeight),
        isFractional: isServiceVal ? false : Boolean(p.isFractional),
        stockUnit: isServiceVal ? 'un' : (p.stockUnit || 'un'),
        isService: isServiceVal,
        allowNegative: isServiceVal ? true : Boolean(p.allowNegative),
        unitsPerBulk: Number(p.unitsPerBulk) || 1,
        bulkPrice: Number(p.bulkPrice) || 0,
        bulkPriceBs: Number(p.bulkPriceBs) || 0,
        unitsPerMidBulk: Number(p.unitsPerMidBulk) || 0,
        midBulkPrice: Number(p.midBulkPrice) || 0,
        midBulkPriceBs: Number(p.midBulkPriceBs) || 0,
        Presentations: Array.isArray(p.Presentations) ? p.Presentations : (Array.isArray(p.presentations) ? p.presentations : []),
        Variantes: Array.isArray(p.Variantes) ? p.Variantes : (Array.isArray(p.variantes) ? p.variantes : []),
        es_controlado: Boolean(p.es_controlado),
        principio_activo: p.principio_activo || null
    };
}

async function persistProductVariantsLocal(formattedProducts = [], logPrefix = '[Sync]') {
    try {
        if (!localDb || !localDb.variants) return;
        const allVariants = [];
        formattedProducts.forEach((p) => {
            if (p.Variantes && Array.isArray(p.Variantes)) {
                p.Variantes.forEach((v) => allVariants.push({ ...v, producto_id: p.id }));
            }
        });
        await localDb.transaction('rw', localDb.variants, async () => {
            await localDb.variants.clear();
            if (allVariants.length > 0) {
                await localDb.variants.bulkPut(allVariants);
            }
        });
    } catch (varErr) {
        console.warn(`${logPrefix} Advertencia al escribir variantes:`, varErr?.message || varErr);
    }
}

function buildInitialAdoptionUrl(activeCompany) {
    const profile = secureMobileStorage.getUserProfile?.();
    const branchId = profile?.activeBranchId || profile?.branchId || null;
    const hasBranch = branchId && !['1', 'null', 'undefined', 'all', 'default'].includes(String(branchId).trim());
    const qs = `companyId=${encodeURIComponent(activeCompany || '2')}${hasBranch ? `&branchId=${encodeURIComponent(String(branchId).trim())}` : ''}`;
    return `/sync/initial-adoption?${qs}`;
}

function persistAdoptedSettings(settings, activeCompanyId = '2', logPrefix = '[Sync]') {
    if (!settings || typeof settings !== 'object') return;
    const rawBiz = (settings.business && typeof settings.business === 'object')
        ? settings.business
        : ((settings.businessInfo && typeof settings.businessInfo === 'object') ? settings.businessInfo : {});
    const rawTax = settings.taxConfig || settings.taxes || rawBiz.taxConfig || {};
    const ivaEnabledVal = rawTax.ivaEnabled !== undefined
        ? Boolean(rawTax.ivaEnabled)
        : (settings.ivaEnabled !== undefined ? Boolean(settings.ivaEnabled) : (rawBiz.ivaEnabled !== false));
    const ivaRateVal = Number(rawTax.ivaRate ?? settings.ivaRate ?? rawBiz.ivaRate ?? 16) || 0;
    const igtfEnabledVal = rawTax.igtfEnabled !== undefined
        ? Boolean(rawTax.igtfEnabled)
        : (settings.igtfEnabled !== undefined ? Boolean(settings.igtfEnabled) : Boolean(rawBiz.igtfEnabled));
    const igtfRateVal = Number(rawTax.igtfRate ?? settings.igtfRate ?? rawBiz.igtfRate ?? (igtfEnabledVal ? 3 : 0)) || 0;
    const resolvedTaxConfig = {
        ...rawTax,
        ivaEnabled: ivaEnabledVal,
        ivaRate: ivaRateVal,
        igtfEnabled: igtfEnabledVal,
        igtfRate: igtfRateVal
    };

    const matchedEuroRate = Number(settings.euroRate ?? rawBiz.euroRate ?? 0);
    const matchedBinanceRate = Number(settings.binanceRate ?? rawBiz.binanceRate ?? 0);
    const binanceIgtfVal = settings.binanceIgtfEnabled ?? rawBiz.binanceIgtfEnabled ?? rawTax.binanceIgtfEnabled;
    const countryVal = settings.country || rawBiz.country;

    const mergedBusiness = {
        ...rawBiz,
        ...(countryVal ? { country: countryVal } : {}),
        taxConfig: resolvedTaxConfig,
        ivaEnabled: ivaEnabledVal,
        ivaRate: ivaRateVal,
        igtfEnabled: igtfEnabledVal,
        igtfRate: igtfRateVal,
        ...(matchedEuroRate > 0 ? { euroRate: matchedEuroRate } : {}),
        ...(matchedBinanceRate > 0 ? { binanceRate: matchedBinanceRate } : {}),
        ...(binanceIgtfVal !== undefined ? { binanceIgtfEnabled: Boolean(binanceIgtfVal) } : {})
    };

    let existingCachedBiz = {};
    try {
        const prevRaw = localStorage.getItem('pos_cached_business_info');
        if (prevRaw) existingCachedBiz = JSON.parse(prevRaw) || {};
    } catch (parseErr) {
        console.warn(`${logPrefix} Error leyendo cache previo de negocio:`, parseErr?.message || parseErr);
    }
    const finalBusiness = { ...existingCachedBiz, ...mergedBusiness };

    localStorage.setItem('pos_business_settings', JSON.stringify(finalBusiness));
    localStorage.setItem('pos_cached_business_info', JSON.stringify(finalBusiness));
    if (finalBusiness.businessMode) {
        localStorage.setItem('pos_business_mode', String(finalBusiness.businessMode).toUpperCase());
    }
    if (finalBusiness.country) {
        localStorage.setItem('pos_country', String(finalBusiness.country));
    }
    localStorage.setItem('pos_tax_settings', JSON.stringify(resolvedTaxConfig));

    if (Array.isArray(settings.paymentMethods)) {
        localStorage.setItem('pos_payment_methods', JSON.stringify(settings.paymentMethods));
    }

    const compKey = String(activeCompanyId || localStorage.getItem('companyId') || '2');
    const matchedRate = settings[compKey]?.exchangeRate
        || settings['2']?.exchangeRate
        || settings['default']?.exchangeRate
        || settings['1']?.exchangeRate
        || settings.exchangeRate
        || settings.rate;
    if (matchedRate) {
        localStorage.setItem('pos_exchange_rate', String(matchedRate));
        localStorage.setItem('pos_cached_exchange_rate', String(matchedRate));
        db.put('metadata', { key: 'pos_exchange_rate', value: matchedRate }).catch((err) => {
            console.warn(`${logPrefix} Error guardando tasa en IDB:`, err?.message);
        });
    }
    if (matchedEuroRate > 0) {
        localStorage.setItem('pos_euro_rate', String(matchedEuroRate));
    }
    if (matchedBinanceRate > 0) {
        localStorage.setItem('pos_binance_rate', String(matchedBinanceRate));
    }
}

/**
 * Calcula las unidades comprometidas en ventas locales pendientes de sincronización (pending_sync)
 * para evitar que una descarga de catálogo sobreescriba el stock descontado offline antes de que SyncManager suba la cola.
 */
async function getPendingOfflineStockDeductions() {
    const deductions = new Map();
    const seenSaleIds = new Set();

    const accumulateFromSales = (salesList) => {
        if (!Array.isArray(salesList)) return;
        for (const sale of salesList) {
            if (!sale || (sale.status !== 'pending_sync' && !sale.isOffline)) continue;
            const saleKey = String(sale.id || '');
            if (saleKey && seenSaleIds.has(saleKey)) continue;
            if (saleKey) seenSaleIds.add(saleKey);

            const items = Array.isArray(sale.items)
                ? sale.items
                : (Array.isArray(sale.SaleItems) ? sale.SaleItems : []);
            for (const item of items) {
                const rawProdId = item?.productId ?? item?.producto_id ?? item?.product?.id ?? item?.id;
                const qty = Number(item?.quantity ?? item?.qty ?? 0);
                if (!rawProdId || !Number.isFinite(qty) || qty <= 0) continue;
                const cleanKey = String(rawProdId).trim().replace(/__bulk$|__mid$|__pres_.*$|__wpres_.*$|__srv_.*$/, '');
                const mult = Number(item?.factorConversion || item?.unitsMultiplier) || (item?.isBulk ? (Number(item?.unitsPerBulk) || 1) : (item?.isMidBulk ? (Number(item?.unitsPerMidBulk) || 1) : 1));
                deductions.set(cleanKey, (deductions.get(cleanKey) || 0) + (qty * mult));
            }
        }
    };

    try {
        const primaryPending = await db.getByIndex('sales', 'status', 'pending_sync').catch(() => []);
        accumulateFromSales(primaryPending);
    } catch (e1) {
        console.warn('[SyncService] Aviso leyendo ventas pendientes en UnifiedDB:', e1?.message || e1);
    }

    try {
        if (localDb && localDb.sales) {
            const dexiePending = await localDb.sales.where('status').equals('pending_sync').toArray();
            accumulateFromSales(dexiePending);
        }
    } catch (e2) {
        console.warn('[SyncService] Aviso leyendo ventas pendientes en Dexie:', e2?.message || e2);
    }

    return deductions;
}

/**
 * Obtiene el conjunto de IDs de productos o clientes con ediciones pendientes (PUT/PATCH) en `syncQueue`
 * para impedir que una descarga de catálogo (`syncProducts`/`loadProducts`) sobreescriba cambios offline
 * antes de que `syncManager` drene la cola.
 */
async function getPendingQueuedEntityIds(storeName) {
    const ids = new Set();
    if (storeName !== 'products' && storeName !== 'customers') return ids;
    const prefix = storeName === 'products' ? '/products/' : '/customers/';
    try {
        const queue = await db.getAll('syncQueue').catch(() => []);
        if (!Array.isArray(queue)) return ids;
        for (const item of queue) {
            if (!item || typeof item !== 'object') continue;
            const method = String(item.method || '').toUpperCase();
            if (method !== 'PUT' && method !== 'PATCH') continue;
            const ep = String(item.endpoint || '').trim();
            if (ep.startsWith(prefix)) {
                const rest = ep.slice(prefix.length).split(/[/?#]/)[0];
                if (rest) ids.add(String(rest));
            }
            if (item.tempLocalId) {
                ids.add(String(item.tempLocalId));
            }
        }
    } catch { /* best-effort */ }
    return ids;
}

/**
 * Persiste una colección de forma atómica en el motor unificado (SQLite Nativo Android WAL / UnifiedDB),
 * preservando siempre registros creados offline pendientes de sincronización (off_prod_*, cust_off_*, pending_sync)
 * y registros existentes con mutaciones PUT/PATCH pendientes en syncQueue.
 */
async function persistCollectionAtomically(storeName, items = [], keyPath = 'id') {
    let safeItems = Array.isArray(items) ? [...items] : [];
    if (storeName === 'products' || storeName === 'customers') {
        try {
            const pendingEditedIds = await getPendingQueuedEntityIds(storeName);
            const existingAll = pendingEditedIds.size > 0
                ? await db.getAll(storeName).catch(() => [])
                : (typeof db.getOfflinePendingRecords === 'function'
                    ? await db.getOfflinePendingRecords(storeName).catch(() => [])
                    : await db.getAll(storeName).catch(() => []));
            const existingById = new Map();
            for (const row of Array.isArray(existingAll) ? existingAll : []) {
                if (!row) continue;
                const idStr = String(row?.[keyPath] ?? '');
                if (idStr) existingById.set(idStr, row);
            }

            // Conservar versión local editada offline cuando existe un PUT/PATCH pendiente en syncQueue
            if (pendingEditedIds.size > 0) {
                safeItems = safeItems.map((remoteRow) => {
                    const idStr = String(remoteRow?.[keyPath] ?? '');
                    if (idStr && pendingEditedIds.has(idStr) && existingById.has(idStr)) {
                        return existingById.get(idStr);
                    }
                    return remoteRow;
                });
            }

            const incomingIds = new Set(safeItems.map((it) => String(it?.[keyPath] ?? '')).filter(Boolean));
            const preservedOffline = Array.from(existingById.values()).filter((row) => {
                if (!row) return false;
                const idStr = String(row?.[keyPath] ?? '');
                if (!idStr || incomingIds.has(idStr)) return false;
                return (
                    pendingEditedIds.has(idStr) ||
                    row.status === 'pending_sync' ||
                    row.isOffline === true ||
                    idStr.startsWith('off_prod_') ||
                    idStr.startsWith('cust_off_')
                );
            });
            if (preservedOffline.length > 0) {
                safeItems.push(...preservedOffline);
            }
        } catch (_preserveErr) {
            // Continuar con safeItems si la lectura previa no está disponible
        }
    }
    await db.replaceAllAtomic(storeName, safeItems, keyPath);
}

/**
 * Persiste el catálogo de productos de forma atómica preservando los descuentos de stock de ventas offline pendientes
 * y ordenando los productos disponibles primero y los agotados al final.
 */
async function persistProductsWithOfflineProtection(formattedProducts = []) {
    const deductions = await getPendingOfflineStockDeductions();
    const adjustedProducts = (deductions.size === 0
        ? [...formattedProducts]
        : formattedProducts.map(p => {
            const pendingQty = deductions.get(String(p.id).trim()) || 0;
            if (pendingQty <= 0) return p;
            const adjustedStock = Math.max(0, Number((Number(p.stockQuantity || 0) - pendingQty).toFixed(3)));
            return {
                ...p,
                stock: adjustedStock,
                stockQuantity: adjustedStock
            };
        })
    ).sort((a, b) => {
        const isServiceA = Boolean(a.isService || String(a.category || a.categoria || '').trim().toLowerCase() === 'servicios');
        const isServiceB = Boolean(b.isService || String(b.category || b.categoria || '').trim().toLowerCase() === 'servicios');
        const stockA = Number(a.stockQuantity ?? a.stock ?? 0);
        const stockB = Number(b.stockQuantity ?? b.stock ?? 0);
        const outA = (!isServiceA && stockA <= 0) ? 1 : 0;
        const outB = (!isServiceB && stockB <= 0) ? 1 : 0;
        if (outA !== outB) return outA - outB;
        const nameA = (a.name || a.nombre || '').toLowerCase();
        const nameB = (b.name || b.nombre || '').toLowerCase();
        return nameA < nameB ? -1 : nameA > nameB ? 1 : 0;
    });

    await persistCollectionAtomically('products', adjustedProducts, 'id');
    return adjustedProducts;
}

async function persistRecentSalesWithOfflineProtection(remoteSales = [], logPrefix = '[Sync]') {
    if (!Array.isArray(remoteSales) || remoteSales.length === 0) return [];
    try {
        const protectedOffline = typeof db.getOfflineProtectedSales === 'function'
            ? await db.getOfflineProtectedSales().catch(() => [])
            : (await db.getAll('sales').catch(() => [])).filter(isProtectedOfflineSale);

        const normalizedRemote = remoteSales
            .map((s) => normalizeSaleRecord(s, { fallbackStatus: 'synced' }))
            .filter(Boolean)
            .slice(0, 150)
            .map((s) => ({ ...s, isOffline: false }));

        const merged = mergeAndSortSalesLists({
            protectedSales: protectedOffline,
            localSales: [],
            remoteSales: normalizedRemote,
            remoteAuthoritative: true
        });
        await db.replaceAllAtomic('sales', merged, 'id');
        return merged;
    } catch (saleErr) {
        console.warn(`${logPrefix} Aviso persistiendo ventas recientes:`, saleErr?.message || saleErr);
        return [];
    }
}

export const syncService = {
    /**
     * Sincroniza el desfase de reloj (Clock Drift) contra el servidor central (ARQ-004)
     */
    syncClockDrift: async () => {
        try {
            const start = Date.now();
            const response = await api.get('/time');
            const rtt = Date.now() - start;
            const serverTime = response.data?.timestamp || Date.now();
            const drift = Math.round(serverTime - (start + rtt / 2));
            localStorage.setItem('isaac_pos_clock_drift', drift);
            console.log(`[ClockDrift] Desfase calculado: ${drift} ms`);
            return drift;
        } catch (_error) {
            return Number(localStorage.getItem('isaac_pos_clock_drift') || localStorage.getItem('american_pos_clock_drift') || 0);
        }
    },

    /**
     * Sincroniza productos y variantes a IndexedDB (services/db y localDb)
     */
    syncProducts: async () => {
        try {
            console.log('Sync: Starting product sync...');
            let rawProducts = [];
            let fetchedFromServer = false;
            
            try {
                const response = await api.get('/products?limit=0');
                const parsed = Array.isArray(response.data) ? response.data : (Array.isArray(response.data?.products) ? response.data.products : null);
                if (parsed !== null) {
                    rawProducts = parsed;
                    fetchedFromServer = true;
                }
            } catch (err) {
                if (err.response?.status === 401 || !fetchedFromServer) {
                    console.log('Sync: Retrying products via initial-adoption / pull endpoint...');
                    try {
                        const initRes = await api.get('/sync/initial-adoption');
                        if (Array.isArray(initRes.data?.products)) {
                            rawProducts = initRes.data.products;
                            fetchedFromServer = true;
                        }
                    } catch (_e) {
                        try {
                            const pullRes = await api.get('/sync/pull');
                            if (Array.isArray(pullRes.data?.products)) {
                                rawProducts = pullRes.data.products;
                                fetchedFromServer = true;
                            }
                        } catch (_e2) {
                            try {
                                const companyId = localStorage.getItem('companyId') || '2';
                                const catRes = await api.get(`/public-catalog/${companyId}`);
                                if (Array.isArray(catRes.data?.products)) {
                                    rawProducts = catRes.data.products;
                                    fetchedFromServer = true;
                                }
                            } catch (_e3) {
                                console.warn('[Sync] Fallback a catálogo público falló:', _e3.message);
                            }
                        }
                    }
                } else {
                    throw err;
                }
            }

            // Blindaje anti-borrado: jamás vaciar el catálogo local SQLite/IDB cuando el motivo fue error de red o timeout
            if (!fetchedFromServer) {
                if (cloudAuthAndDataService.canReadFromSupabaseCloud()) {
                    const cloudRes = await syncService.syncFromSupabaseCloud().catch(() => null);
                    if (cloudRes?.success && Array.isArray(cloudRes.products) && cloudRes.products.length > 0) {
                        return { success: true, count: cloudRes.products.length, products: cloudRes.products, fromCloud: true };
                    }
                }
                const preserved = await db.getAll('products').catch(() => []);
                const safePreserved = Array.isArray(preserved) ? preserved : [];
                console.warn(`[Sync] Servidor PC inalcanzable; preservando ${safePreserved.length} producto(s) locales sin borrar catálogo.`);
                return { success: false, preservedLocal: true, count: safePreserved.length, products: safePreserved };
            }

            if (Array.isArray(rawProducts)) {
                if (rawProducts.length === 0) {
                    console.log('Sync: Catálogo en servidor está vacío (0 productos). Limpiando IndexedDB local...');
                    await persistCollectionAtomically('products', [], 'id');
                    await db.replaceAllAtomic('categories', [], 'name');
                    localStorage.setItem('pos_categories', JSON.stringify(['Todas']));
                    try {
                        if (localDb && localDb.variants) await localDb.variants.clear();
                    } catch (err) {
                        console.warn('[Sync] Error limpiando variantes locales:', err?.message);
                    }
                    window.dispatchEvent(new CustomEvent('pos-data-synced', { detail: { timestamp: new Date().toISOString(), count: 0 } }));
                    return { products: [], count: 0 };
                }

                // Formateo uniforme para que sea compatible con todos los rubros (Estándar, Farmacia, Ropa)
                const formattedProducts = rawProducts.map(p => {
                    const stockVal = Number(p.stockQuantity !== undefined ? p.stockQuantity : (p.stock !== undefined ? p.stock : 0));
                    const priceVal = Number(p.price !== undefined ? p.price : (p.precio !== undefined ? p.precio : 0));
                    const nameVal = p.name || p.nombre || 'Producto';
                    const barcodeVal = p.barcode || p.codigo_barras || '';
                    const imageVal = p.imageUri || p.imageUrl || p.image || null;

                    return {
                        ...p,
                        id: p.id,
                        name: nameVal,
                        nombre: nameVal,
                        price: priceVal,
                        precio: priceVal,
                        stock: stockVal,
                        stockQuantity: stockVal,
                        barcode: barcodeVal,
                        codigo_barras: barcodeVal,
                        imageUri: imageVal,
                        imageUrl: imageVal,
                        category: p.category || p.categoria || 'General',
                        categoria: p.category || p.categoria || 'General',
                        taxStatus: p.taxStatus || 'gravable',
                        isSoldByWeight: Boolean(p.isSoldByWeight),
                        es_controlado: Boolean(p.es_controlado),
                        principio_activo: p.principio_activo || null
                    };
                });

                // 1 & 2. Guardar atómicamente en services/db y localDb preservando descuentos offline pendientes
                await persistProductsWithOfflineProtection(formattedProducts);

                // 3. Extraer y guardar variantes si existen
                try {
                    const allVariants = [];
                    formattedProducts.forEach(p => {
                        if (p.Variantes && Array.isArray(p.Variantes)) {
                            p.Variantes.forEach(v => allVariants.push({ ...v, producto_id: p.id }));
                        }
                    });
                    if (allVariants.length > 0 && localDb && localDb.variants) {
                        await localDb.transaction('rw', localDb.variants, async () => {
                            await localDb.variants.clear();
                            await localDb.variants.bulkPut(allVariants);
                        });
                    }
                } catch (varErr) {
                    console.warn('[Sync] Advertencia al escribir variantes:', varErr);
                }

                // 4. Extraer y guardar categorías únicas de forma atómica
                const uniqueCategories = [...new Set(formattedProducts.map(p => p.category).filter(Boolean))];
                await db.replaceAllAtomic('categories', uniqueCategories.map(name => ({ name })), 'name');
                const catsList = ['Todas', ...uniqueCategories];
                localStorage.setItem('pos_categories', JSON.stringify(catsList));
            }

            console.log(`Sync: ${rawProducts.length} productos y variantes sincronizados.`);
            return { success: true, count: rawProducts.length, products: rawProducts };
        } catch (error) {
            console.error('Sync: Error sincronizando productos:', error);
            throw error;
        }
    },

    /**
     * Sincroniza clientes a IndexedDB (services/db y localDb)
     */
    syncCustomers: async () => {
        try {
            console.log('Sync: Starting customer sync...');
            let rawCustomers = [];
            try {
                const response = await api.get('/customers?limit=0');
                rawCustomers = Array.isArray(response.data) ? response.data : (response.data.customers || []);
            } catch (err) {
                if (err.response?.status === 401) {
                    try {
                        const initRes = await api.get('/sync/initial-adoption');
                        if (initRes.data?.customers) rawCustomers = initRes.data.customers;
                    } catch (_e) {
                        try {
                            const pullRes = await api.get('/sync/pull');
                            if (pullRes.data?.customers) rawCustomers = pullRes.data.customers;
                        } catch (_e2) {
                            console.warn('[SyncService] Fallback /sync/pull de clientes no disponible:', _e2?.message || _e2);
                        }
                    }
                } else {
                    throw err;
                }
            }

            if (rawCustomers.length > 0) {
                await persistCollectionAtomically('customers', rawCustomers, 'id');
            }

            console.log(`Sync: ${rawCustomers.length} clientes sincronizados.`);
            return { success: true, count: rawCustomers.length };
        } catch (error) {
            console.error('Sync: Error sincronizando clientes:', error);
            return { success: true, count: 0 };
        }
    },

    /**
     * Sincroniza proveedores a IndexedDB y localDb
     */
    syncSuppliers: async () => {
        try {
            console.log('Sync: Starting supplier sync...');
            let rawSuppliers = [];
            try {
                const response = await api.get('/suppliers');
                rawSuppliers = Array.isArray(response.data) ? response.data : (response.data.suppliers || []);
            } catch (err) {
                if (err.response?.status === 401) {
                    try {
                        const initRes = await api.get('/sync/initial-adoption');
                        if (initRes.data?.suppliers) rawSuppliers = initRes.data.suppliers;
                    } catch (_e) {
                        const pullRes = await api.get('/sync/pull');
                        if (pullRes.data?.suppliers) rawSuppliers = pullRes.data.suppliers;
                    }
                }
            }

            if (rawSuppliers.length > 0) {
                await persistCollectionAtomically('suppliers', rawSuppliers, 'id');
            }

            console.log(`Sync: ${rawSuppliers.length} proveedores sincronizados.`);
            return { success: true, count: rawSuppliers.length };
        } catch (error) {
            console.warn('Sync: Proveedores no disponibles o vacíos:', error.message);
            return { success: true, count: 0 };
        }
    },

    /**
     * Sincroniza promociones y ofertas activas (2x1, combos, precios por volumen) a IndexedDB
     */
    syncPromotions: async () => {
        try {
            console.log('Sync: Starting promotions sync...');
            let rawPromos = [];
            try {
                const response = await api.get('/promotions');
                rawPromos = Array.isArray(response.data) ? response.data : (response.data?.promotions || []);
            } catch (err) {
                console.warn('Sync: Fallback getting promotions:', err.message);
            }

            if (rawPromos.length > 0) {
                try {
                    await persistCollectionAtomically('promotions', rawPromos, 'id');
                } catch (pErr) {
                    console.warn('[Sync] Advertencia al guardar promociones:', pErr);
                }
            }

            console.log(`Sync: ${rawPromos.length} promociones sincronizadas.`);
            return { success: true, count: rawPromos.length, promotions: rawPromos };
        } catch (error) {
            console.warn('Sync: Promociones no disponibles o vacías:', error.message);
            return { success: true, count: 0, promotions: [] };
        }
    },

    /**
     * Sincroniza configuraciones de empresa, monedas, tasas, impuestos y métodos de pago
     */
    syncSettings: async (forceRefresh = false) => {
        try {
            console.log('Sync: Starting settings sync...');
            const [busRes, taxRes, rateRes, payRes] = await Promise.allSettled([
                fetchBusinessSettingsCached(forceRefresh),
                fetchTaxSettingsCached(forceRefresh),
                fetchExchangeRateCached(forceRefresh),
                fetchPaymentMethodsCached(forceRefresh)
            ]);

            if (busRes.status === 'fulfilled' && busRes.value) {
                localStorage.setItem('pos_business_settings', JSON.stringify(busRes.value));
                if (busRes.value.businessMode) {
                    localStorage.setItem('pos_business_mode', busRes.value.businessMode);
                }
                if (busRes.value.country) {
                    localStorage.setItem('pos_country', busRes.value.country);
                }
            }

            if (taxRes.status === 'fulfilled' && taxRes.value) {
                localStorage.setItem('pos_tax_settings', JSON.stringify(taxRes.value));
            }

            if (rateRes.status === 'fulfilled' && rateRes.value) {
                const rateData = rateRes.value;
                const finalRate = rateData.rate || rateData.exchangeRate || 1.0;
                localStorage.setItem('pos_exchange_rate', String(finalRate));
                if (rateData.currencyMode) {
                    localStorage.setItem('pos_currency_mode', rateData.currencyMode);
                }
            } else {
                // Fallback Supabase Cloud para tasa 24/7 en Internet
                if (hasSupabaseConfig()) {
                    try {
                        const cloudRes = await fetch(getSupabaseRestUrl('cloud_configuracion?id=eq.general&select=*'), {
                            headers: getSupabaseHeaders()
                        });
                    if (cloudRes.ok) {
                        const cloudRows = await cloudRes.json();
                        if (Array.isArray(cloudRows) && cloudRows.length > 0 && cloudRows[0].tasa_cambio) {
                            const finalRate = Number(cloudRows[0].tasa_cambio);
                            localStorage.setItem('pos_exchange_rate', String(finalRate));
                            if (cloudRows[0].modo_moneda) {
                                localStorage.setItem('pos_currency_mode', cloudRows[0].modo_moneda);
                            }
                            console.log('Sync: Tasa de cambio sincronizada desde Supabase Cloud:', finalRate);
                        }
                    }
                    } catch (_cloudErr) {
                        console.warn('[SyncService] Fallback tasa Supabase Cloud no disponible:', _cloudErr?.message || _cloudErr);
                    }
                }
            }

            if (payRes.status === 'fulfilled' && Array.isArray(payRes.value)) {
                localStorage.setItem('pos_payment_methods', JSON.stringify(payRes.value));
            }

            console.log('Sync: Configuraciones y monedas sincronizadas exitosamente.');
            return { success: true };
        } catch (error) {
            console.warn('Sync: Error obteniendo configuraciones:', error.message);
            return { success: false, error: error.message };
        }
    },

    /**
     * Sincroniza cajeros y usuarios públicos para inicio de sesión 100% offline
     */
    syncCashiers: async () => {
        try {
            console.log('Sync: Starting cashiers sync...');
            let cashiers = [];
            try {
                const res = await api.get('/auth/public-cashiers');
                cashiers = res.data && Array.isArray(res.data) ? res.data : [];
            } catch (_e) {
                try {
                    const initRes = await api.get('/sync/initial-adoption');
                    if (initRes.data?.cashiers) cashiers = initRes.data.cashiers;
                } catch (_e2) {
                    console.warn('[SyncService] Fallback cajeros initial-adoption no disponible:', _e2?.message || _e2);
                }
            }

            if (cashiers.length > 0) {
                localStorage.setItem('isaac_pos_cached_cashiers', JSON.stringify(cashiers));
            }
            console.log(`Sync: ${cashiers.length} cajeros cacheados para acceso offline.`);
            return { success: true, count: cashiers.length };
        } catch (error) {
            console.warn('Sync: Error obteniendo cajeros:', error.message);
            return { success: true, count: 0 };
        }
    },

    /**
     * Operación de Sincronización Inicial Profunda y Adopción de BD Local
     * Descarga catálogo, variantes, clientes, proveedores, configuraciones, usuarios
     * y TODAS las imágenes de los productos persistiendo en IndexedDB con callbacks de progreso.
     * 
     * @param {Object} options - { onProgress: fn }
     */
    performDeepInitialSync: async (options = {}) => {
        const { onProgress = null, skipImages = false } = options || {};
        console.log('🚀 [DeepSync] Iniciando Sincronización Inicial y Adopción de Base de Datos Local...');
        
        const notify = (data) => {
            if (onProgress) onProgress(data);
        };

        // 1. Sincronizar desfase de reloj
        notify({ phase: 'clock', message: 'Sincronizando reloj con el servidor...', percent: 5 });
        await syncService.syncClockDrift();

        // 2. Intentar Adopción Atómica por Endpoint Unificado (/sync/initial-adoption)
        let adoptionSuccess = false;
        let productsList = [];
        let custCount = 0;
        let suppCount = 0;
        let cashiersCount = 0;

        try {
            notify({ phase: 'bundle', message: 'Descargando base de datos completa del servidor...', percent: 15 });
            const activeCompany = localStorage.getItem('companyId') || '2';
            const adoptionRes = await api.get(buildInitialAdoptionUrl(activeCompany));
            const data = adoptionRes.data;

            if (data && data.success && Array.isArray(data.products)) {
                if (data.companyId) {
                    localStorage.setItem('companyId', String(data.companyId));
                }
                const rawProducts = data.products;
                if (rawProducts.length === 0) {
                    await persistCollectionAtomically('products', [], 'id');
                    await db.replaceAllAtomic('categories', [], 'name');
                    localStorage.setItem('pos_categories', JSON.stringify(['Todas']));
                    await persistProductVariantsLocal([], '[DeepSync]');
                    productsList = [];
                } else {
                    const formattedProducts = rawProducts.map(normalizeAdoptedProduct);

                    // Guardar productos en ambos IndexedDB de forma atómica con protección de stock offline
                    productsList = await persistProductsWithOfflineProtection(formattedProducts);
                    await persistProductVariantsLocal(formattedProducts, '[DeepSync]');

                    // Categorías
                    const uniqueCategories = [...new Set(formattedProducts.map(p => p.category).filter(Boolean))];
                    await db.replaceAllAtomic('categories', uniqueCategories.map(name => ({ name })), 'name');
                    localStorage.setItem('pos_categories', JSON.stringify(['Todas', ...uniqueCategories]));
                }

                // Guardar Clientes
                if (Array.isArray(data.customers)) {
                    await persistCollectionAtomically('customers', data.customers, 'id');
                    custCount = data.customers.length;
                }

                // Guardar Proveedores
                if (Array.isArray(data.suppliers)) {
                    await persistCollectionAtomically('suppliers', data.suppliers, 'id');
                    suppCount = data.suppliers.length;
                }

                // Guardar Cajeros
                if (Array.isArray(data.cashiers) && data.cashiers.length > 0) {
                    localStorage.setItem('isaac_pos_cached_cashiers', JSON.stringify(data.cashiers));
                    cashiersCount = data.cashiers.length;
                }

                // Guardar Ajustes, Impuestos, Multimonedas y Negocio
                if (data.settings) {
                    persistAdoptedSettings(data.settings, data.companyId || activeCompany, '[DeepSync]');
                }

                // Guardar historial reciente de ventas para operación 100% offline (preservando ventas pending_sync)
                if (Array.isArray(data.sales) && data.sales.length > 0) {
                    await persistRecentSalesWithOfflineProtection(data.sales, '[DeepSync]');
                }

                adoptionSuccess = true;
                notify({ 
                    phase: 'bundle_done', 
                    message: `Base de datos descargada: ${productsList.length} productos y ${custCount} clientes`, 
                    percent: 65 
                });
            }
        } catch (adoptErr) {
            console.warn('[DeepSync] Error al descargar paquete unificado, usando flujo paso a paso:', adoptErr.message);
        }

        // Fallback paso a paso si el paquete unificado no respondió
        if (!adoptionSuccess) {
            notify({ phase: 'products', message: 'Descargando catálogo de productos...', percent: 20 });
            const prodResult = await syncService.syncProducts();
            productsList = prodResult.products || [];

            notify({ phase: 'customers', message: 'Descargando clientes...', percent: 40 });
            const custResult = await syncService.syncCustomers();
            custCount = custResult.count;

            notify({ phase: 'suppliers', message: 'Descargando proveedores...', percent: 50 });
            const suppResult = await syncService.syncSuppliers();
            suppCount = suppResult.count;

            notify({ phase: 'promotions', message: 'Descargando promociones y ofertas...', percent: 55 });
            await syncService.syncPromotions();

            notify({ phase: 'settings', message: 'Configurando moneda y perfil de empresa...', percent: 60 });
            await syncService.syncSettings();

            notify({ phase: 'cashiers', message: 'Configurando cajeros para acceso offline...', percent: 70 });
            const cashierResult = await syncService.syncCashiers();
            cashiersCount = cashierResult.count;
        }

        // 7. Descarga y Persistencia de Imágenes (Optimizado para Alto Rendimiento)
        const isMobileDevice = typeof window !== 'undefined' && Boolean(
            !/Windows NT|Macintosh|Linux x86_64/i.test(navigator.userAgent) &&
            ((window.Capacitor?.isNativePlatform && window.Capacitor.isNativePlatform()) || 
             window.location.protocol === 'capacitor:' || 
             /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent))
        );

        let imageStats = { total: productsList.length, cached: productsList.length, alreadyCached: 0 };

        if (!skipImages && productsList.length > 0) {
            notify({ 
                phase: 'images_start', 
                message: 'Iniciando descarga y almacenamiento de imágenes en la base de datos local...', 
                percent: 70 
            });

            try {
                imageStats = await cacheAllProductImages(productsList, {
                    concurrency: isMobileDevice ? 6 : 8,
                    onProgress: (imgProgress) => {
                        const mappedPercent = 70 + Math.round((imgProgress.percent * 0.25));
                        notify({
                            phase: 'images',
                            message: `Descargando imágenes de productos: ${imgProgress.current} de ${imgProgress.total} (${imgProgress.percent}%)`,
                            ...imgProgress,
                            percent: mappedPercent
                        });
                    }
                });
            } catch (imgErr) {
                console.warn('[DeepSync] Error al descargar imágenes (no fatal):', imgErr);
            }
        } else {
            notify({ 
                phase: 'images_done', 
                message: 'Catálogo optimizado con aceleración de caché nativo (sin retrasos).', 
                stats: imageStats,
                percent: 95 
            });
        }

        // 8. Finalización y Adopción de la Base de Datos Local
        const timestamp = new Date().toISOString();
        await db.put('metadata', { key: SYNC_METADATA_KEY, value: timestamp });
        await db.put('metadata', { key: 'initial_mobile_sync_completed', value: 'true' });
        
        localStorage.setItem('isaac_pos_initial_sync_done', 'true');
        localStorage.setItem('initial_mobile_sync_completed', 'true');
        localStorage.setItem('initial_setup_completed', 'true');
        localStorage.setItem('last_sync_timestamp', timestamp);

        notify({ 
            phase: 'completed', 
            message: '¡Base de datos local y catálogo con imágenes adoptados exitosamente!', 
            percent: 100,
            summary: {
                products: productsList.length,
                customers: custCount,
                suppliers: suppCount,
                cashiers: cashiersCount,
                images: imageStats
            }
        });

        console.log('✅ [DeepSync] Sincronización Inicial Completada. Dispositivo 100% Autónomo.');

        return {
            success: true,
            timestamp,
            results: {
                products: { count: productsList.length, products: productsList },
                customers: { count: custCount },
                suppliers: { count: suppCount },
                cashiers: { count: cashiersCount },
                images: imageStats
            }
        };
    },

    /**
     * Sincronización Automática de Inicio de Sesión y Arranque (No bloqueante, ultrarrápida)
     * Se ejecuta automáticamente al colocar usuario/contraseña o al abrir el sistema.
     * Sincroniza catálogo completo, precios calculados, tasa de cambio, clientes, métodos de pago y ajustes.
     */
    autoSyncOnLogin: async (options = {}) => {
        if (inFlightAutoSyncPromise) {
            return inFlightAutoSyncPromise;
        }
        if (!options.force && Date.now() - lastAutoSyncCompletedAt < 5000) {
            return { success: true, cached: true };
        }

        inFlightAutoSyncPromise = (async () => {
        try {
            const storedCompany = localStorage.getItem('companyId');
            const activeCompany = (storedCompany && storedCompany.length < 10 && storedCompany !== 'null' && storedCompany !== 'undefined') ? storedCompany : '2';
            if (activeCompany !== storedCompany) {
                localStorage.setItem('companyId', activeCompany);
            }
            
            // 1. Reloj con servidor
            syncService.syncClockDrift().catch(() => {});

            // 2. Descargar lote unificado atómico
            let adoptionSuccess = false;
            let productsList = [];
            let adoptedSales = [];
            try {
                const adoptionRes = await api.get(buildInitialAdoptionUrl(activeCompany), { timeout: 12000 });
                const data = adoptionRes.data;

                if (data && data.success && Array.isArray(data.products)) {
                    if (data.companyId) {
                        localStorage.setItem('companyId', String(data.companyId));
                    }
                    const rawProducts = data.products;
                    if (rawProducts.length === 0) {
                        await persistCollectionAtomically('products', [], 'id');
                        await db.replaceAllAtomic('categories', [], 'name');
                        localStorage.setItem('pos_categories', JSON.stringify(['Todas']));
                        await persistProductVariantsLocal([], '[AutoSync]');
                        productsList = [];
                    } else {
                        const formattedProducts = rawProducts.map(normalizeAdoptedProduct);

                        // Guardar productos en ambos IndexedDB de forma atómica con protección de stock offline
                        productsList = await persistProductsWithOfflineProtection(formattedProducts);
                        await persistProductVariantsLocal(formattedProducts, '[AutoSync]');

                        // Categorías
                        const uniqueCategories = [...new Set(formattedProducts.map(p => p.category).filter(Boolean))];
                        await db.replaceAllAtomic('categories', uniqueCategories.map(name => ({ name })), 'name');
                        localStorage.setItem('pos_categories', JSON.stringify(['Todas', ...uniqueCategories]));
                    }

                    // Clientes
                    if (Array.isArray(data.customers)) {
                        await persistCollectionAtomically('customers', data.customers, 'id');
                    }

                    // Proveedores
                    if (Array.isArray(data.suppliers)) {
                        await persistCollectionAtomically('suppliers', data.suppliers, 'id');
                    }

                    // Cajeros
                    if (Array.isArray(data.cashiers) && data.cashiers.length > 0) {
                        localStorage.setItem('isaac_pos_cached_cashiers', JSON.stringify(data.cashiers));
                    }

                    // Ajustes, Impuestos, Multimonedas y Negocio
                    if (data.settings) {
                        persistAdoptedSettings(data.settings, data.companyId || activeCompany, '[AutoSync]');
                    }

                    // Ventas recientes para historial offline inmediato
                    if (Array.isArray(data.sales) && data.sales.length > 0) {
                        adoptedSales = await persistRecentSalesWithOfflineProtection(data.sales, '[AutoSync]');
                    }

                    adoptionSuccess = true;
                }
            } catch (bundleErr) {
                console.warn('[AutoSync] Error en paquete unificado, usando sincronización modular:', bundleErr.message);
            }

            // Fallback modular si no respondió el paquete unificado
            if (!adoptionSuccess) {
                const [prodRes] = await Promise.allSettled([
                    syncService.syncProducts(),
                    syncService.syncCustomers(),
                    syncService.syncSuppliers(),
                    syncService.syncPromotions(),
                    syncService.syncSettings(),
                    syncService.syncCashiers()
                ]);
                if (prodRes.status === 'fulfilled' && prodRes.value?.products) {
                    productsList = prodRes.value.products;
                }
            }

            // Descarga de imágenes en segundo plano asíncrono (no congela pantalla de login)
            const isMobileDevice = typeof window !== 'undefined' && Boolean(
                !/Windows NT|Macintosh|Linux x86_64/i.test(navigator.userAgent) &&
                ((window.Capacitor?.isNativePlatform && window.Capacitor.isNativePlatform()) || 
                 window.location.protocol === 'capacitor:' || 
                 /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent))
            );

            // Descarga incremental y persistencia de imágenes en segundo plano (SQLite WAL en Android + CacheStorage)
            // Salta instantáneamente las imágenes ya guardadas y cede el hilo en móvil para mantener 60/120 FPS.
            if (!options.skipImages && productsList.length > 0) {
                setTimeout(async () => {
                    try {
                        // Precargar solo el primer lote visible en móvil (60 productos); el resto se cachea bajo demanda al hacer scroll
                        const batchToPreload = isMobileDevice ? productsList.slice(0, 60) : productsList;
                        await cacheAllProductImages(batchToPreload, {
                            concurrency: isMobileDevice ? 3 : 6,
                            yieldMs: isMobileDevice ? 15 : 0
                        });
                    } catch (err) {
                        console.warn('[AutoSync] Error en precarga secundaria de imágenes:', err?.message);
                    }
                }, isMobileDevice ? 2500 : 4000);
            }

            const timestamp = new Date().toISOString();
            await db.put('metadata', { key: SYNC_METADATA_KEY, value: timestamp });
            localStorage.setItem('last_sync_timestamp', timestamp);
            localStorage.setItem('isaac_pos_initial_sync_done', 'true');
            lastAutoSyncCompletedAt = Date.now();

            window.dispatchEvent(new CustomEvent('pos-data-synced', {
                detail: {
                    timestamp,
                    count: productsList.length,
                    ...(adoptedSales.length > 0 ? { sales: adoptedSales, salesCount: adoptedSales.length } : {})
                }
            }));
            console.log(`✅ [AutoSync] Sesión sincronizada con éxito: ${productsList.length} productos listos.`);
            return { success: true, count: productsList.length };
        } catch (err) {
            console.warn('[AutoSync] Conexión fuera de línea o error no fatal en sincronización:', err.message);
            return { success: false, error: err.message };
        } finally {
            inFlightAutoSyncPromise = null;
        }
        })();

        return inFlightAutoSyncPromise;
    },

    /**
     * Sincronización autónoma 24/7 desde Supabase Cloud (cuando la PC del local está apagada o sin luz).
     * Descarga configuración/tasas, catálogo completo, clientes, ventas recientes y cierres Z,
     * persistiendo todo en SQLite/UnifiedDB preservando siempre ventas/productos offline pendientes.
     */
    syncFromSupabaseCloud: async (options = {}) => {
        if (!hasSupabaseConfig()) {
            return { success: false, reason: 'no_supabase_config', products: [], customers: [], sales: [] };
        }
        if (inFlightCloudSyncPromise) {
            return inFlightCloudSyncPromise;
        }
        if (!options.force && Date.now() - lastCloudSyncCompletedAt < 5000) {
            const cachedProds = await db.getAll('products').catch(() => []);
            const safeProds = Array.isArray(cachedProds) ? cachedProds : [];
            return { success: safeProds.length > 0, cached: true, products: safeProds, count: safeProds.length };
        }

        inFlightCloudSyncPromise = (async () => {
            try {
                // Fase 1 (Alta prioridad): tasa + catálogo completo (~1s). Se emite a la UI de inmediato antes de persistir en SQLite.
                const catalogPromise = cloudAuthAndDataService.fetchCloudCatalog();
                const cfgPromise = cloudAuthAndDataService.fetchCloudBusinessConfig();
                const custPromise = cloudAuthAndDataService.fetchCloudCustomers(500);
                const salesPromise = cloudAuthAndDataService.fetchCloudSales(200);
                const shiftsPromise = cloudAuthAndDataService.fetchCloudCashShifts(30);

                const [cfgRes, prodRes] = await Promise.allSettled([cfgPromise, catalogPromise]);

                let normalizedProducts = [];
                let persistedProducts = [];
                let persistedCustomers = [];
                let persistedSales = [];

                if (cfgRes.status === 'fulfilled' && cfgRes.value?.ok && cfgRes.value.config) {
                    const cfg = cfgRes.value.config;
                    try {
                        if (cfg.exchangeRate > 0) {
                            localStorage.setItem('pos_exchange_rate', String(cfg.exchangeRate));
                            localStorage.setItem('pos_cached_exchange_rate', String(cfg.exchangeRate));
                        }
                        if (cfg.euroRate > 0) localStorage.setItem('pos_euro_rate', String(cfg.euroRate));
                        if (cfg.binanceRate > 0) localStorage.setItem('pos_binance_rate', String(cfg.binanceRate));
                        if (cfg.businessInfo) {
                            const prevBiz = JSON.parse(localStorage.getItem('pos_cached_business_info') || '{}');
                            const mergedBiz = { ...prevBiz, ...cfg.businessInfo };
                            localStorage.setItem('pos_cached_business_info', JSON.stringify(mergedBiz));
                            localStorage.setItem('pos_business_settings', JSON.stringify(mergedBiz));
                        }
                    } catch { /* noop */ }
                }

                if (prodRes.status === 'fulfilled' && prodRes.value?.ok && Array.isArray(prodRes.value.products) && prodRes.value.products.length > 0) {
                    normalizedProducts = prodRes.value.products.map(normalizeAdoptedProduct);
                    // Pintado instantáneo en UI (~1s) sin esperar escrituras SQLite ni resto de tablas
                    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                        window.dispatchEvent(new CustomEvent('pos-data-synced', {
                            detail: {
                                timestamp: new Date().toISOString(),
                                source: 'supabase_cloud',
                                phase: 'catalog',
                                count: normalizedProducts.length,
                                products: normalizedProducts
                            }
                        }));
                    }
                    persistedProducts = await persistProductsWithOfflineProtection(normalizedProducts);
                    const uniqueCategories = [...new Set(persistedProducts.map((p) => p.category).filter(Boolean))];
                    await db.replaceAllAtomic('categories', uniqueCategories.map((name) => ({ name })), 'name').catch(() => {});
                    try {
                        localStorage.setItem('pos_categories', JSON.stringify(['Todas', ...uniqueCategories]));
                    } catch { /* noop */ }
                }

                // Fase 2 (Secundaria en paralelo ya en vuelo): clientes, ventas recientes y cierres Z
                const [custRes, salesRes, shiftsRes] = await Promise.allSettled([custPromise, salesPromise, shiftsPromise]);

                if (custRes.status === 'fulfilled' && custRes.value?.ok && Array.isArray(custRes.value.customers) && custRes.value.customers.length > 0) {
                    await persistCollectionAtomically('customers', custRes.value.customers, 'id').catch(() => {});
                    persistedCustomers = custRes.value.customers;
                }

                if (salesRes.status === 'fulfilled' && salesRes.value?.ok && Array.isArray(salesRes.value.sales) && salesRes.value.sales.length > 0) {
                    persistedSales = await persistRecentSalesWithOfflineProtection(salesRes.value.sales, '[CloudSync]');
                    if (persistedSales.length === 0) {
                        persistedSales = salesRes.value.sales;
                    }
                }

                if (shiftsRes.status === 'fulfilled' && shiftsRes.value?.ok && Array.isArray(shiftsRes.value.shifts)) {
                    await db.put('metadata', { key: 'cloud_recent_shifts', value: shiftsRes.value.shifts }).catch(() => {});
                }

                const timestamp = new Date().toISOString();
                await db.put('metadata', { key: SYNC_METADATA_KEY, value: timestamp }).catch(() => {});
                try {
                    localStorage.setItem('last_sync_timestamp', timestamp);
                    localStorage.setItem('isaac_pos_initial_sync_done', 'true');
                } catch { /* noop */ }
                lastCloudSyncCompletedAt = Date.now();

                if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                    window.dispatchEvent(new CustomEvent('pos-data-synced', {
                        detail: {
                            timestamp,
                            source: 'supabase_cloud',
                            phase: 'complete',
                            count: persistedProducts.length,
                            products: persistedProducts,
                            customers: persistedCustomers,
                            sales: persistedSales,
                            salesCount: persistedSales.length
                        }
                    }));
                }

                const catalogAuthError = prodRes.status === 'fulfilled' && Boolean(prodRes.value?.authError);
                return {
                    success: persistedProducts.length > 0 || persistedSales.length > 0 || persistedCustomers.length > 0 || (cfgRes.status === 'fulfilled' && cfgRes.value?.ok),
                    authError: catalogAuthError,
                    source: 'supabase_cloud',
                    products: persistedProducts.length > 0 ? persistedProducts : normalizedProducts,
                    customers: persistedCustomers,
                    sales: persistedSales,
                    count: persistedProducts.length || normalizedProducts.length
                };
            } catch (err) {
                console.warn('[CloudSync] Error sincronizando desde Supabase Cloud:', err?.message || err);
                return { success: false, error: err?.message || 'Error en sincronización cloud', products: [] };
            } finally {
                inFlightCloudSyncPromise = null;
            }
        })();

        return inFlightCloudSyncPromise;
    },

    /**
     * Sincronización estándar rápida (usada desde SyncModal o periódica)
     */
    performFullSync: async (options = {}) => {
        return syncService.performDeepInitialSync(options);
    },

    /**
     * Obtiene la fecha y hora de la última sincronización
     */
    getLastSync: async () => {
        try {
            const meta = await db.getById('metadata', SYNC_METADATA_KEY);
            if (meta && meta.value) return meta.value;
        } catch (err) {
            console.warn('[Sync] Error leyendo última marca de sincronización:', err?.message);
        }
        return localStorage.getItem('last_sync_timestamp') || null;
    },

    /**
     * Estadísticas de sincronización en la nube
     */
    getCloudSyncStats: async () => {
        try {
            const response = await api.get('/sync/stats');
            return response.data;
        } catch (error) {
            console.debug('[Sync] Fallback de estado de sincronización:', error?.message);
            const isOfflineFlag = localStorage.getItem('isaac_pos_is_offline_mode') === 'true';
            if (isOfflineFlag) {
                return { stats: { PENDING: 0, SYNCED: 0, RETRYING: 0, FAILED: 0 }, isOnline: false };
            }
            try {
                const healthy = await checkServerHealth();
                return { stats: { PENDING: 0, SYNCED: 0, RETRYING: 0, FAILED: 0 }, isOnline: Boolean(healthy) };
            } catch (_) {
                return { stats: { PENDING: 0, SYNCED: 0, RETRYING: 0, FAILED: 0 }, isOnline: false };
            }
        }
    },

    /**
     * Lista de registros con error definitivo (FAILED) en la cola de salida hacia Supabase Cloud
     */
    getFailedSyncItems: async (limit = 25) => {
        try {
            const response = await api.get(`/sync/failed?limit=${encodeURIComponent(String(limit))}`);
            return response.data || { success: false, items: [] };
        } catch (error) {
            return {
                success: false,
                items: [],
                error: error?.response?.data?.error || error?.message || 'No se pudo consultar el detalle de errores'
            };
        }
    },

    /**
     * Reencola y reprocesa eventos FAILED (o los IDs indicados) hacia Supabase Cloud
     */
    retryFailedSyncItems: async (ids = null) => {
        try {
            const body = Array.isArray(ids) && ids.length > 0 ? { ids, processNow: true } : { processNow: true };
            const response = await api.post('/sync/retry-failed', body);
            return response.data || { success: false };
        } catch (error) {
            return {
                success: false,
                error: error?.response?.data?.error || error?.message || 'No se pudo reintentar la sincronización en la nube'
            };
        }
    },

    /**
     * Descarta eventos FAILED puntuales que ya no son recuperables u obsoletos
     */
    discardFailedSyncItems: async (ids = []) => {
        try {
            const cleanIds = Array.isArray(ids) ? ids.filter(Boolean) : [];
            if (cleanIds.length === 0) return { success: false, error: 'Sin IDs para descartar' };
            const response = await api.post('/sync/discard-failed', { ids: cleanIds });
            return response.data || { success: false };
        } catch (error) {
            return {
                success: false,
                error: error?.response?.data?.error || error?.message || 'No se pudo descartar el registro fallido'
            };
        }
    }
};

export { persistCollectionAtomically, getPendingOfflineStockDeductions, getPendingQueuedEntityIds };
export default syncService;
