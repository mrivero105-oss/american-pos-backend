const { Sale, SaleItem, Product, ProductLot, BranchStock, StockMovement, AuditLog, Customer, CreditHistory, SupervisorApproval, VarianteProducto, CashShift, CashMovement, StockAlert, ProductPresentation } = require('../database/models');
const { sequelize } = require('../database/connection');
const { generateRobustId, getUserSettings, readJson, readJsonAsync } = require('../utils/helpers');
const { SETTINGS_FILE } = require('../config/paths');
const { Op, Transaction } = require('sequelize');
const precision = require('../utils/precision');
const { isVenezuelaCountry, isSingleCurrencyCountry, getRegionConfig } = require('../constants/regionPresets');
const cache = require('../utils/cacheService');
const LANClusterService = require('./LANClusterService');
const { normalizeSalePayments } = require('./sales/salePaymentNormalizer');

const inFlightTransactions = new Set();
const CLEAN_PRODUCT_ID_REGEX = /__bulk$|__mid$|__w?pres_.*$|__srv_.*$/;

class SaleService {
    async getSaleDetails(companyId, saleId, role, requestingUserId = null) {
        const where = { id: String(saleId), companyId: String(companyId) };
        if (requestingUserId) {
            where.userId = String(requestingUserId);
        }
        const sale = await Sale.findOne({
            where,
            include: [{ model: SaleItem, as: 'SaleItems' }]
        });
        if (sale && sale.taxInfo?.dailyTicketNumber && typeof sale.setDataValue === 'function') {
            sale.setDataValue('dailyTicketNumber', sale.taxInfo.dailyTicketNumber);
        }
        return sale;
    }

    /**
     * Resolve effective unit/package cost for a SaleItem, prioritizing explicit presentation costs
     * so dynamic wholesale presentations (product_presentaciones) record accurate COGS and profit.
     */
    resolveEffectiveItemCost({
        product = null,
        presentation = null,
        item = {},
        unitCost = 0,
        isBulkItem = false,
        isMidBulkItem = false,
        isWeightedWholesale = false,
        isServiceItem = false,
        bulkMultiplier = 1,
        midBulkMultiplier = 1
    }) {
        const baseUnitCost = Number(unitCost) || 0;
        if (isServiceItem) return baseUnitCost;

        const resolveWholesaleUnitCost = (packageCost, factor) => {
            if (packageCost <= 0) return baseUnitCost;
            if (baseUnitCost > 0 && packageCost <= baseUnitCost) return packageCost;
            return factor > 0 ? precision.divide(packageCost, factor) : baseUnitCost;
        };

        if (presentation) {
            const presCost = Number(presentation.cost) || 0;
            const presFactor = Number(presentation.factorConversion) || Number(item.factorConversion) || 1;
            if (isWeightedWholesale) {
                return resolveWholesaleUnitCost(presCost, presFactor);
            }
            return presCost > 0
                ? presCost
                : (baseUnitCost > 0 ? precision.multiply(baseUnitCost, presFactor) : 0);
        }

        if (isWeightedWholesale && product) {
            const rawBulkCost = Number(product.bulkCost) || 0;
            const bulkFactor = Number(product.unitsPerBulk) || Number(bulkMultiplier) || 1;
            return resolveWholesaleUnitCost(rawBulkCost, bulkFactor);
        }

        if (isBulkItem) {
            return Number(product?.bulkCost) > 0
                ? Number(product.bulkCost)
                : precision.multiply(baseUnitCost, Number(bulkMultiplier) || 1);
        }

        if (isMidBulkItem) {
            return Number(product?.midBulkCost) > 0
                ? Number(product.midBulkCost)
                : precision.multiply(baseUnitCost, Number(midBulkMultiplier) || 1);
        }

        return baseUnitCost;
    }

    /**
     * Process a complete sale transaction with financial-grade integrity.
     */
    async processSale(reqUser, saleData, options = {}) {
        const companyId = String(reqUser.companyId);
        const userId = String(reqUser.id);
        const userBranchId = String(reqUser.activeBranchId || '1');

        // 1. VERIFICAR CLIENT_TRANSACTION_ID & IDEMPOTENCY LOCK
        const clientTransactionId = saleData.clientTransactionId || saleData.id || generateRobustId();
        saleData.clientTransactionId = clientTransactionId;
        saleData.id = clientTransactionId;

        // 1A. Verificación Persistente en DB (A prueba de caídas o reinicios del servidor Node.js, aislada por empresa)
        const existingSale = await Sale.findByPk(clientTransactionId, { include: [{ model: SaleItem, as: 'SaleItems' }] });
        if (existingSale) {
            if (existingSale.companyId && String(existingSale.companyId) !== String(companyId)) {
                throw new Error(`TRANSACCION_DUPLICADA: El ID de transacción ${clientTransactionId} no pertenece a esta empresa.`);
            }
            console.warn(`[Idempotency] Venta ya persistida en DB interceptada exitosamente: ${clientTransactionId}`);
            return existingSale;
        }

        // 1B. Verificación en Memoria Volátil (Rebote rápido de UI en milisegundos)
        if (inFlightTransactions.has(clientTransactionId)) {
            console.warn(`[Idempotency] Rebote de UI o doble clic interceptado en memoria para TX: ${clientTransactionId}`);
            // Esperar brevemente (hasta 2s) a que la transacción concurrente termine de persistir
            for (let i = 0; i < 20; i++) {
                await new Promise(resolve => setTimeout(resolve, 100));
                const completed = await Sale.findByPk(clientTransactionId, { include: [{ model: SaleItem, as: 'SaleItems' }] });
                if (completed) {
                    if (completed.companyId && String(completed.companyId) !== String(companyId)) {
                        throw new Error(`TRANSACCION_DUPLICADA: Conflicto de empresa en TX ${clientTransactionId}.`);
                    }
                    console.log(`[Idempotency] Transacción concurrente ${clientTransactionId} resuelta y recuperada con éxito.`);
                    return completed;
                }
            }
            throw new Error(`TRANSACCION_DUPLICADA: La venta ${clientTransactionId} ya está en curso.`);
        }
        inFlightTransactions.add(clientTransactionId);
        const idempotencyTimer = setTimeout(() => inFlightTransactions.delete(clientTransactionId), 10000);
        if (typeof idempotencyTimer.unref === 'function') idempotencyTimer.unref();

        try {
            return await this._processSaleCore(reqUser, saleData, options, {
                clientTransactionId,
                companyId,
                userId,
                userBranchId
            });
        } finally {
            clearTimeout(idempotencyTimer);
            inFlightTransactions.delete(clientTransactionId);
        }
    }

    async _processSaleCore(reqUser, saleData, options = {}, ctx = {}) {
        const {
            clientTransactionId,
            companyId = String(reqUser.companyId),
            userId = String(reqUser.id),
            userBranchId = String(reqUser.activeBranchId || '1')
        } = ctx;

        // 1C. VERIFICACIÓN DE CAJA ABIERTA (Resiliente, Multi-Caja y Aislada por Empresa)
        const shiftCompanyFilter = (companyId === '2' || companyId === 'default')
            ? { [Op.or]: [{ companyId: '2' }, { companyId: 'default' }] }
            : { companyId };
        let openShift = null;
        const requestedShiftId = String(saleData.cashShiftId || saleData.shiftId || '').trim();
        const currentRegisterId = String(saleData.registerId || '1');

        if (requestedShiftId && !requestedShiftId.startsWith('shift_off_')) {
            openShift = await CashShift.findOne({
                where: { id: requestedShiftId, status: 'open', ...shiftCompanyFilter }
            });
        }

        if (!openShift) {
            // 1. Buscar turno abierto por el usuario actual en esta caja física
            openShift = await CashShift.findOne({
                where: { userId: String(userId), registerId: currentRegisterId, status: 'open', ...shiftCompanyFilter }
            });
        }

        // 2. Buscar turno abierto por la caja física en uso (ej: Caja 2 / Charcutería / DEV-...)
        if (!openShift && currentRegisterId && currentRegisterId !== '1') {
            openShift = await CashShift.findOne({
                where: { registerId: currentRegisterId, status: 'open', ...shiftCompanyFilter }
            });
        }

        // 3. Fallback: Buscar turno abierto por el usuario actual en cualquier caja de su empresa
        if (!openShift) {
            openShift = await CashShift.findOne({
                where: { userId: String(userId), status: 'open', ...shiftCompanyFilter }
            });
        }

        // 4. Si el usuario logueado es admin, superadmin, supervisor o coincide por nombre dentro de su empresa
        if (!openShift && !options.bypassShiftCheck) {
            const userRole = (reqUser.role || '').toLowerCase();
            const userName = (reqUser.name || reqUser.username || '').toLowerCase().trim();

            if (userName) {
                const likeOp = sequelize.getDialect() === 'postgres' ? Op.iLike : Op.like;
                openShift = await CashShift.findOne({
                    where: {
                        status: 'open',
                        ...shiftCompanyFilter,
                        userName: { [likeOp]: `%${userName}%` }
                    }
                });
            }

            if (!openShift && ['admin', 'superadmin', 'owner', 'dueño', 'dueno', 'supervisor'].includes(userRole)) {
                openShift = await CashShift.findOne({
                    where: { status: 'open', ...shiftCompanyFilter },
                    order: [['openedAt', 'DESC']]
                });
            }
        }

        if (!openShift && !options.bypassShiftCheck) {
            throw new Error('CAJA_CERRADA: Debes abrir el turno de caja antes de realizar una venta.');
        }

        // 🛡️ REGLA MODO ESTACIÓN: Validación de categorías y productos permitidos para esta caja (Doble Candado en Backend)
        let stationCategories = openShift?.allowedCategories;
        if (typeof stationCategories === 'string') {
            try { stationCategories = JSON.parse(stationCategories); } catch { stationCategories = []; }
        }
        let stationProducts = openShift?.allowedProducts;
        if (typeof stationProducts === 'string') {
            try { stationProducts = JSON.parse(stationProducts); } catch { stationProducts = []; }
        }
        const hasCatFilter = Array.isArray(stationCategories) && stationCategories.length > 0;
        const hasProdFilter = Array.isArray(stationProducts) && stationProducts.length > 0;

        if (hasCatFilter || hasProdFilter) {
            const normalizeStationText = (str) => String(str || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
            const allowedNorm = hasCatFilter ? stationCategories.map(normalizeStationText) : [];
            const allowedProdSet = new Set(hasProdFilter ? stationProducts.map(id => String(id).replace(CLEAN_PRODUCT_ID_REGEX, '')) : []);

            // Consultar categorías reales de los productos desde la base de datos (Zero-Trust)
            const cleanProductIds = [...new Set(
                (saleData.items || [])
                    .map(it => String(it.productId || it.id || '').replace(CLEAN_PRODUCT_ID_REGEX, ''))
                    .filter(Boolean)
            )];
            const { Product } = require('../database/models');
                    const dbProducts = await Product.findAll({
                where: { id: { [Op.in]: cleanProductIds }, ...shiftCompanyFilter },
                attributes: ['id', 'name', 'category']
            });
            const dbCategoryMap = new Map(dbProducts.map(p => [String(p.id), p.category]));
            const dbNameMap = new Map(dbProducts.map(p => [String(p.id), p.name]));

            for (const item of (saleData.items || [])) {
                const pId = String(item.productId || item.id || '').replace(CLEAN_PRODUCT_ID_REGEX, '');
                let isPermitted = false;

                if (hasProdFilter && allowedProdSet.has(pId)) {
                    isPermitted = true;
                }

                if (!isPermitted && hasCatFilter) {
                    const rawCategory = dbCategoryMap.get(pId) || item.category || '';
                    const itemCatNorm = normalizeStationText(rawCategory);
                    isPermitted = allowedNorm.includes(itemCatNorm);
                    if (!isPermitted) {
                        const itemNameNorm = normalizeStationText(dbNameMap.get(pId) || item.name || item.description);
                        isPermitted = allowedNorm.some(allowed => itemNameNorm.includes(allowed));
                    }
                }

                if (!isPermitted) {
                    const itemName = dbNameMap.get(pId) || item.name || item.description || `ID: ${pId}`;
                    const restrictionLabel = hasCatFilter ? stationCategories.join(', ') : `${stationProducts.length} productos autorizados`;
                    throw new Error(`ESTACION_RESTRINGIDA: Esta terminal está autorizada únicamente para facturar [${restrictionLabel}]. El producto "${itemName}" no pertenece a este rubro.`);
                }
            }
        }

        const { items, customerId, total, discount, receivedAmount, changeAmount, branchId: clientBranchId } = saleData;
        
        let branchId = null;
        const rawBranchId = clientBranchId || userBranchId;
        if (rawBranchId && String(rawBranchId) !== 'undefined' && String(rawBranchId) !== 'null' && String(rawBranchId) !== '1') {
            branchId = String(rawBranchId);
        }

        // Verify branch actually exists to prevent FOREIGN KEY constraint errors (con caché TTL 5 min)
        const branchCacheKey = `resolved_branch_${companyId}_${branchId || 'main'}`;
        let cachedBranchId = process.env.ISAAC_TEST_ISOLATED !== '1' ? cache.get(branchCacheKey) : null;
        if (cachedBranchId) {
            branchId = cachedBranchId;
        } else {
            let dbBranch = null;
            if (branchId) {
                dbBranch = await sequelize.models.Branch.findOne({ where: { id: branchId, companyId } });
            }
            if (!dbBranch) {
                dbBranch = await sequelize.models.Branch.findOne({ 
                    where: { companyId, isMain: true },
                    order: [['createdAt', 'ASC']]
                });
            }
            if (!dbBranch) {
                dbBranch = await sequelize.models.Branch.findOne({ where: { companyId }, order: [['createdAt', 'ASC']] });
            }
            if (!dbBranch) {
                dbBranch = await sequelize.models.Branch.create({
                    id: generateRobustId(),
                    userId,
                    companyId,
                    name: 'Principal',
                    isMain: true,
                    isActive: true
                });
            }
            branchId = dbBranch.id;
            if (process.env.ISAAC_TEST_ISOLATED !== '1') {
                cache.set(branchCacheKey, branchId, 300);
            }
        }

        if (!items || !items.length) {
            throw new Error('INTEGRITY_ERROR: No se pueden procesar ventas sin productos.');
        }

        // 2. INTEGRITY CHECK & ZERO-TRUST PRICE RECALCULATION
        const resolveCleanProductId = (it) => {
            const raw = String(it.productId || it.id || '').trim();
            return raw.replace(CLEAN_PRODUCT_ID_REGEX, '');
        };
        const itemIds = items.map(resolveCleanProductId).filter(Boolean);
        const companyCondition = (companyId === '2' || companyId === 'default')
            ? { [Op.or]: [{ companyId: '2' }, { companyId: 'default' }] }
            : { companyId };
        const dbProducts = await Product.findAll({ where: { id: itemIds, ...companyCondition }, include: [{ model: ProductPresentation, as: 'Presentations' }] });
        const dbProductMap = new Map(dbProducts.map(p => [String(p.id), p]));

        // Listas de Precio (Contratistas / Mayoristas / Constructoras): resolver tarifa oficial del cliente
        let activePriceList = null;
        let priceListEntriesByProduct = new Map();
        try {
            let targetPriceListId = saleData.priceListId ? String(saleData.priceListId).trim() : null;
            if (!targetPriceListId && saleData.customerId && typeof Customer?.findOne === 'function') {
                const custForTier = await Customer.findOne({
                    where: { id: String(saleData.customerId), ...companyCondition },
                    attributes: ['id', 'priceListId'],
                    raw: true
                }).catch(() => null);
                if (custForTier?.priceListId) {
                    targetPriceListId = String(custForTier.priceListId).trim();
                }
            }
            const PriceListModel = sequelize.models?.PriceList;
            const ProductPriceModel = sequelize.models?.ProductPrice;
            if (targetPriceListId && PriceListModel && typeof PriceListModel.findOne === 'function') {
                activePriceList = await PriceListModel.findOne({
                    where: { id: targetPriceListId, companyId, isActive: true },
                    raw: true
                }).catch(() => null);
                if (activePriceList && ProductPriceModel && itemIds.length > 0 && typeof ProductPriceModel.findAll === 'function') {
                    const ppCompanyFilter = (String(companyId) === '2' || String(companyId) === 'default')
                        ? { [Op.or]: ['2', 'default', null] }
                        : companyId;
                    const ppRows = await ProductPriceModel.findAll({
                        where: { priceListId: activePriceList.id, productId: { [Op.in]: itemIds }, companyId: ppCompanyFilter },
                        order: [['minQuantity', 'DESC']],
                        raw: true
                    });
                    for (const row of (ppRows || [])) {
                        const k = String(row.productId);
                        if (!priceListEntriesByProduct.has(k)) priceListEntriesByProduct.set(k, []);
                        priceListEntriesByProduct.get(k).push(row);
                    }
                }
            }
        } catch (_plErr) {
            activePriceList = null;
        }

        const isOfflineSync = Boolean(options.isOfflineSync);
        const rawClientSaleDate = saleData.date || saleData.timestamp || null;
        let parsedOfflineSaleDate = null;
        if (isOfflineSync && rawClientSaleDate) {
            const candidateDate = new Date(rawClientSaleDate);
            if (Number.isNaN(candidateDate.getTime())) {
                throw new Error('INTEGRITY_ERROR: Fecha de venta offline inválida.');
            }
            const nowMs = Date.now();
            const maxPastMs = 7 * 24 * 60 * 60 * 1000;
            const maxFutureMs = 5 * 60 * 1000;
            if ((nowMs - candidateDate.getTime()) > maxPastMs) {
                throw new Error('INTEGRITY_ERROR: La venta offline excede la ventana máxima permitida de 7 días de antigüedad.');
            }
            if ((candidateDate.getTime() - nowMs) > maxFutureMs) {
                throw new Error('INTEGRITY_ERROR: La fecha de la venta offline está adelantada más de 5 minutos respecto al servidor.');
            }
            parsedOfflineSaleDate = candidateDate;
        }

        let serverCalculatedSubtotal = 0;
        let taxableSubtotalAfterItemPromo = 0;
        let exemptSubtotalAfterItemPromo = 0;
        let needsPriceOverrideApproval = false;
        const offlinePriceDrifts = [];
        for (const item of items) {
            const itemQty = Number(item.quantity) || 0;
            if (itemQty <= 0) throw new Error(`INTEGRITY_ERROR: Cantidad inválida para producto: ${item.name}`);
            
            const rawId = String(item.productId || item.id || '').trim();
            const prodId = resolveCleanProductId(item);
            const dbProd = dbProductMap.get(prodId);
            let isBulkItem = Boolean(item.isBulk || rawId.endsWith('__bulk'));
            let isMidBulkItem = Boolean(item.isMidBulk || rawId.endsWith('__mid'));

            let dynamicPres = null;
            const isWeightedWholesale = Boolean(item.isWeightedWholesale || rawId.includes('__wpres_'));
            if (dbProd && (item.presentationId || rawId.includes('__pres_') || rawId.includes('__wpres_'))) {
                const targetPresId = item.presentationId || (rawId.includes('__wpres_') ? rawId.split('__wpres_')[1] : rawId.split('__pres_')[1]);
                dynamicPres = dbProd.Presentations?.find(p => String(p.id) === String(targetPresId));
                if (dynamicPres) {
                    item.presentationId = dynamicPres.id;
                    item.presentationName = dynamicPres.name;
                    if (isWeightedWholesale) {
                        item.factorConversion = 1;
                        const wholesaleUnitPrice = Number(dynamicPres.factorConversion) > 0
                            ? precision.divide(Number(dynamicPres.price), Number(dynamicPres.factorConversion))
                            : Number(dbProd.price);
                        if (!item.price || Math.abs(Number(item.price) - wholesaleUnitPrice) <= 0.015) {
                            item.price = Number(item.price) > 0 ? Number(item.price) : wholesaleUnitPrice;
                        }
                    } else {
                        item.factorConversion = Number(dynamicPres.factorConversion);
                        if (!item.price || Math.abs(Number(item.price) - Number(dynamicPres.price)) <= 0.001) {
                            item.price = Number(dynamicPres.price);
                        }
                    }
                }
            }

            if (dbProd && !isBulkItem && !isMidBulkItem && !dynamicPres) {
                const candidateBulkPrice = Number(dbProd.bulkPrice) > 0 
                    ? Number(dbProd.bulkPrice) 
                    : (Number(dbProd.unitsPerBulk) > 1 ? precision.multiply(Number(dbProd.price) || 0, Number(dbProd.unitsPerBulk)) : 0);
                const candidateMidPrice = Number(dbProd.midBulkPrice) > 0 
                    ? Number(dbProd.midBulkPrice) 
                    : (Number(dbProd.unitsPerMidBulk) > 1 ? precision.multiply(Number(dbProd.price) || 0, Number(dbProd.unitsPerMidBulk)) : 0);

                if (candidateBulkPrice > 0 && Math.abs(Number(item.price) - candidateBulkPrice) <= 0.001) {
                    isBulkItem = true;
                    item.isBulk = true;
                } else if (candidateMidPrice > 0 && Math.abs(Number(item.price) - candidateMidPrice) <= 0.001) {
                    isMidBulkItem = true;
                    item.isMidBulk = true;
                }
            }

            let officialPrice = 0;
            if (dbProd) {
                if (dynamicPres) {
                    if (isWeightedWholesale) {
                        const rawP = Number(dynamicPres.price) || 0;
                        const facP = Number(dynamicPres.factorConversion) || 1;
                        const retP = Number(dbProd.price) || 0;
                        officialPrice = (rawP > 0 && retP > 0 && rawP <= retP)
                            ? rawP
                            : (facP > 0 ? precision.divide(rawP, facP) : retP);
                    } else {
                        officialPrice = Number(dynamicPres.price) || 0;
                    }
                } else if (isWeightedWholesale) {
                    const rawBulkP = Number(dbProd.bulkPrice) || 0;
                    const facBulkP = Number(dbProd.unitsPerBulk) || 1;
                    const retP = Number(dbProd.price) || 0;
                    officialPrice = (rawBulkP > 0 && retP > 0 && rawBulkP <= retP)
                        ? rawBulkP
                        : (facBulkP > 0 && rawBulkP > 0 ? precision.divide(rawBulkP, facBulkP) : retP);
                } else if (isBulkItem) {
                    officialPrice = Number(dbProd.bulkPrice) > 0 
                        ? Number(dbProd.bulkPrice) 
                        : precision.multiply(Number(dbProd.price) || 0, Number(dbProd.unitsPerBulk) || 1);
                } else if (isMidBulkItem) {
                    officialPrice = Number(dbProd.midBulkPrice) > 0 
                        ? Number(dbProd.midBulkPrice) 
                        : precision.multiply(Number(dbProd.price) || 0, Number(dbProd.unitsPerMidBulk) || 1);
                } else {
                    officialPrice = Number(dbProd.price) || 0;
                }

                // Aplicar tarifa oficial de Lista de Precios del cliente (ej. Contratista / Mayorista)
                if (activePriceList) {
                    const isBaseUnitItem = !dynamicPres && !isWeightedWholesale && !isBulkItem && !isMidBulkItem;
                    const entries = priceListEntriesByProduct.get(String(dbProd.id)) || [];
                    const matchingEntry = isBaseUnitItem
                        ? entries.find((e) => itemQty >= (Number(e.minQuantity) || 1))
                        : null;
                    const fixedEntryPrice = matchingEntry
                        ? (matchingEntry.price !== undefined && matchingEntry.price !== null
                            ? Number(matchingEntry.price)
                            : Number(matchingEntry.fixedPrice))
                        : NaN;
                    const rawListPct = activePriceList.percentageAdjustment !== undefined && activePriceList.percentageAdjustment !== null
                        ? Number(activePriceList.percentageAdjustment)
                        : Number(activePriceList.defaultPercentage);

                    if (isBaseUnitItem && Number.isFinite(fixedEntryPrice) && fixedEntryPrice > 0) {
                        officialPrice = precision.round(fixedEntryPrice, 4);
                    } else if (isBaseUnitItem && matchingEntry && Number.isFinite(Number(matchingEntry.customPercentage)) && Number(matchingEntry.customPercentage) !== 0) {
                        const pct = Number(matchingEntry.customPercentage);
                        officialPrice = Math.max(0, precision.round(precision.multiply(officialPrice, 1 + (pct / 100)), 4));
                    } else if (isBaseUnitItem && Number.isFinite(rawListPct) && rawListPct !== 0) {
                        officialPrice = Math.max(0, precision.round(precision.multiply(officialPrice, 1 + (rawListPct / 100)), 4));
                    }
                }
            } else {
                officialPrice = Number(item.price) || 0;
            }

            let itemPrice = officialPrice;
            const isServiceItem = Boolean(item.isService) || String(dbProd?.category || item.category || '').trim().toLowerCase() === 'servicios';

            // Permiso canModifyPrices: si el precio enviado difiere del catálogo (incluyendo precio 0)
            const priceTolerance = isWeightedWholesale ? 0.015 : 0.001;
            const hasExplicitPrice = item.price !== undefined && item.price !== null && item.price !== '';
            const requestedPrice = hasExplicitPrice ? Number(item.price) : officialPrice;
            if (hasExplicitPrice && (!Number.isFinite(requestedPrice) || requestedPrice < 0)) {
                throw new Error(`INTEGRITY_ERROR: Precio inválido para el producto "${item.name}".`);
            }
            if (dbProd && hasExplicitPrice && Math.abs(requestedPrice - officialPrice) > priceTolerance) {
                const canModifyPrices = isServiceItem || ['superadmin', 'admin', 'owner', 'supervisor'].includes((reqUser.role || '').toLowerCase()) || reqUser.permissions?.canModifyPrices === true;
                if (!canModifyPrices && !options.forceOverridePrice) {
                    const priceDriftRatio = officialPrice > 0
                        ? Math.abs(requestedPrice - officialPrice) / officialPrice
                        : 0;
                    if (isOfflineSync && requestedPrice > 0 && priceDriftRatio <= 0.35) {
                        // Política A3: Aceptar precio histórico válido (dentro de ±35%) del momento de la venta offline y registrar alerta + auditoría de drift
                        offlinePriceDrifts.push({
                            productId: prodId,
                            productName: dbProd.name || item.name || 'Producto',
                            officialPrice,
                            offlinePrice: requestedPrice,
                            diff: precision.round(precision.subtract(requestedPrice, officialPrice), 2)
                        });
                        itemPrice = requestedPrice;
                    } else if (!saleData.supervisorApprovalId) {
                        throw new Error(`INTEGRITY_ERROR: No tienes permiso para modificar el precio del producto "${item.name}". El precio oficial ($${officialPrice.toFixed(2)}) no coincide con el recibido ($${requestedPrice.toFixed(2)}). Se requiere la aprobación de un supervisor.`);
                    } else {
                        needsPriceOverrideApproval = true;
                        itemPrice = requestedPrice;
                    }
                } else {
                    itemPrice = requestedPrice;
                }
            } else if (isWeightedWholesale && hasExplicitPrice && requestedPrice > 0) {
                itemPrice = requestedPrice;
            }
            item._validatedServerPrice = itemPrice;
            
            const itemSubtotal = precision.multiply(itemPrice, itemQty);
            const itemPromo = Math.max(0, Number(item.promoDiscount) || 0);
            const itemNetAfterPromo = Math.max(0, precision.subtract(itemSubtotal, itemPromo));
            const isItemExempt = dbProd
                ? String(dbProd.taxStatus || '').trim().toLowerCase() === 'exento'
                : (String(item.taxStatus || '').trim().toLowerCase() === 'exento' || Boolean(item.isExempt) || Boolean(item.is_exempt) || Boolean(item.taxExempt));
            if (isItemExempt) {
                exemptSubtotalAfterItemPromo = precision.add([exemptSubtotalAfterItemPromo, itemNetAfterPromo]);
            } else {
                taxableSubtotalAfterItemPromo = precision.add([taxableSubtotalAfterItemPromo, itemNetAfterPromo]);
            }

            console.log(`[ZERO-TRUST CALC] Item: ${item.name}${isBulkItem ? ' [PAQUETE]' : (isMidBulkItem ? ' [MEDIA]' : '')}, Price: ${itemPrice}, Qty: ${itemQty}, Subtotal: ${itemSubtotal}`);
            serverCalculatedSubtotal = precision.add([serverCalculatedSubtotal, itemSubtotal]);
        }

        const discountValue = Number(discount) || 0;
        const promoDiscountValue = Number(saleData.promoDiscount) || 0;
        if (discountValue < 0 || promoDiscountValue < 0) {
            throw new Error('INTEGRITY_ERROR: Los descuentos no pueden ser negativos.');
        }
        const totalEffectiveDiscount = precision.add([discountValue, promoDiscountValue]);
        if (totalEffectiveDiscount > precision.add([serverCalculatedSubtotal, 0.01]) && !options.forceOverridePrice) {
            throw new Error(`INTEGRITY_ERROR: El descuento total ($${totalEffectiveDiscount.toFixed(2)}) no puede superar el subtotal de la venta ($${serverCalculatedSubtotal.toFixed(2)}).`);
        }
        const settings = await this._getSettings(companyId);
        let recalculatedIgtf = 0;

        // Recálculo Zero-Trust de IVA/ITBMS/Sales Tax desde servidor (PVP incluye impuesto para productos gravables)
        const activeCountry = settings.businessInfo?.country || '';
        const regionCfg = getRegionConfig(activeCountry);
        const isVenezuela = isVenezuelaCountry(activeCountry);
        const isSingleCountry = isSingleCurrencyCountry(activeCountry);
        const isIvaEnabled = settings.taxConfig?.ivaEnabled !== undefined
            ? Boolean(settings.taxConfig.ivaEnabled)
            : settings.ivaEnabled !== false;
        const ivaRate = isIvaEnabled
            ? (Number(settings.taxConfig?.ivaRate ?? settings.ivaRate ?? regionCfg.taxConfig.ivaRate) || 0)
            : 0;
        const netSubtotalAfterItemPromo = precision.add([taxableSubtotalAfterItemPromo, exemptSubtotalAfterItemPromo]);
        const netTotalAfterAllDiscounts = Math.max(0, precision.subtract(serverCalculatedSubtotal, totalEffectiveDiscount));
        const globalDiscountRatio = netSubtotalAfterItemPromo > 0
            ? precision.divide(netTotalAfterAllDiscounts, netSubtotalAfterItemPromo)
            : 1;
        const effectiveTaxableBase = precision.multiply(taxableSubtotalAfterItemPromo, globalDiscountRatio);
        let serverCalculatedTax = 0;
        if (isIvaEnabled && ivaRate > 0 && effectiveTaxableBase > 0) {
            const rateFrac = precision.divide(ivaRate, 100);
            const divisor = precision.add([1, rateFrac]);
            const netBase = precision.divide(effectiveTaxableBase, divisor);
            serverCalculatedTax = precision.round(precision.subtract(effectiveTaxableBase, netBase), 2);
        }
        
        let supervisorApprovalRecord = null;
        let needsDiscountApproval = false;
        const canApplyDiscounts = reqUser.role === 'superadmin' || reqUser.role === 'admin' || reqUser.permissions?.canApplyDiscounts === true;

        // --- REGLA DE NEGOCIO: AUTORIZACIÓN DE DESCUENTO ---
        if (discountValue > 0 && !canApplyDiscounts) {
            needsDiscountApproval = true;
            if (!saleData.supervisorApprovalId) {
                throw new Error('AUTH_REQUIRED: No tienes permiso para aplicar descuentos. Se requiere la aprobación de un supervisor.');
            }
        }

        // 🛡️ ZERO-TRUST PROMOCIONES: Verificar cualquier promoDiscount contra la tabla real de Promotions en BD
        let verifiedPromoDiscount = 0;
        let verifiedAppliedPromotions = [];
        if (promoDiscountValue > 0 && !options.forceOverridePrice) {
            try {
                const PromotionService = require('./PromotionService');
                const evalCartItems = items.map((it) => {
                    const pid = resolveCleanProductId(it);
                    const dbP = dbProductMap.get(pid);
                    return {
                        id: it.id || pid,
                        productId: pid,
                        name: dbP?.name || it.name || '',
                        category: dbP?.category || it.category || '',
                        price: Number(it.price) || 0,
                        quantity: Number(it.quantity) || 0,
                        factorConversion: Number(it.factorConversion) || 1
                    };
                });
                const primaryPaymentMethod = (Array.isArray(saleData.paymentMethods) && saleData.paymentMethods[0]?.method)
                    || saleData.paymentMethod
                    || null;
                const promoEval = await PromotionService.evaluateCart(
                    evalCartItems,
                    companyId,
                    primaryPaymentMethod,
                    isOfflineSync ? parsedOfflineSaleDate : null
                );
                verifiedPromoDiscount = Math.max(0, Number(promoEval?.totalDiscount) || 0);
                verifiedAppliedPromotions = Array.isArray(promoEval?.appliedPromotions) ? promoEval.appliedPromotions : [];
            } catch (promoErr) {
                console.warn('[SaleService] Aviso evaluando promociones Zero-Trust:', promoErr.message);
                verifiedPromoDiscount = 0;
            }

            const unverifiedPromoExcess = Math.max(0, precision.subtract(promoDiscountValue, verifiedPromoDiscount));
            if (unverifiedPromoExcess > 0.05 && !canApplyDiscounts) {
                needsDiscountApproval = true;
                if (!saleData.supervisorApprovalId) {
                    throw new Error(
                        `AUTH_REQUIRED: Descuento promocional ($${promoDiscountValue.toFixed(2)}) excede las promociones activas verificadas ($${verifiedPromoDiscount.toFixed(2)}). Se requiere autorización de supervisor.`
                    );
                }
            }
            if (unverifiedPromoExcess > 0.05 && precision.add(discountValue, unverifiedPromoExcess) > (serverCalculatedSubtotal * 0.10) && reqUser.role !== 'superadmin') {
                needsDiscountApproval = true;
                if (!saleData.supervisorApprovalId) {
                    throw new Error('AUTH_REQUIRED: El descuento total no verificado (manual + promocional) supera el 10% y requiere la aprobación de un supervisor.');
                }
            }
        }
        if (verifiedAppliedPromotions.length > 0) {
            saleData.appliedPromotions = verifiedAppliedPromotions;
        }

        if (discountValue > (serverCalculatedSubtotal * 0.10) && reqUser.role !== 'superadmin') {
            needsDiscountApproval = true;
            if (!saleData.supervisorApprovalId) {
                throw new Error('AUTH_REQUIRED: Los descuentos mayores al 10% requieren la aprobación de un supervisor.');
            }
        }

        const PRICE_OVERRIDE_ACTIONS = new Set(['PRICE_OVERRIDE', 'MANUAL_PRICE', 'MODIFY_PRODUCT', 'POS_OVERRIDE', 'MOBILE_AUTHORIZATION']);
        const DISCOUNT_APPROVAL_ACTIONS = new Set(['HIGH_DISCOUNT', 'SALE_DISCOUNT', 'POS_OVERRIDE', 'MOBILE_AUTHORIZATION', 'GENERAL_ACTION']);
        const CREDIT_APPROVAL_ACTIONS = new Set(['CREDIT_OVERRIDE', 'CREDIT_LIMIT', 'CREDIT_LIMIT_OVERRIDE', 'POS_OVERRIDE', 'MOBILE_AUTHORIZATION']);

        if (saleData.supervisorApprovalId) {
            supervisorApprovalRecord = await SupervisorApproval.findOne({
                where: { id: saleData.supervisorApprovalId, companyId }
            });
            if (!supervisorApprovalRecord) {
                throw new Error('AUTH_REQUIRED: La aprobación de supervisor provista es inválida o no existe.');
            }
            if (supervisorApprovalRecord.used) {
                throw new Error('AUTH_REQUIRED: Esta aprobación de supervisor ya fue utilizada previamente.');
            }
            if (supervisorApprovalRecord.expiresAt && new Date(supervisorApprovalRecord.expiresAt) < new Date()) {
                throw new Error('AUTH_REQUIRED: La aprobación de supervisor ha expirado.');
            }
            if (
                supervisorApprovalRecord.performedBy &&
                reqUser?.id &&
                String(supervisorApprovalRecord.performedBy) !== String(reqUser.id) &&
                String(supervisorApprovalRecord.approvedBy || '') !== String(reqUser.id)
            ) {
                throw new Error('AUTH_REQUIRED: Esta aprobación de supervisor fue emitida para otro operador.');
            }
            const allowedSaleApprovalActions = new Set([
                ...PRICE_OVERRIDE_ACTIONS,
                ...DISCOUNT_APPROVAL_ACTIONS,
                ...CREDIT_APPROVAL_ACTIONS
            ]);
            const normalizedActionType = String(supervisorApprovalRecord.actionType || '').trim().toUpperCase();
            if (!normalizedActionType || !allowedSaleApprovalActions.has(normalizedActionType)) {
                throw new Error(`AUTH_REQUIRED: La aprobación proporcionada (${supervisorApprovalRecord.actionType || 'N/A'}) no corresponde a autorización de ventas o descuentos.`);
            }
            if (needsPriceOverrideApproval && !PRICE_OVERRIDE_ACTIONS.has(normalizedActionType)) {
                throw new Error(`AUTH_REQUIRED: La aprobación proporcionada (${supervisorApprovalRecord.actionType}) no autoriza modificación de precios.`);
            }
            if (needsDiscountApproval && !DISCOUNT_APPROVAL_ACTIONS.has(normalizedActionType)) {
                throw new Error(`AUTH_REQUIRED: La aprobación proporcionada (${supervisorApprovalRecord.actionType}) no autoriza aplicación de descuentos.`);
            }
        }

        const currentServerExchangeRate = isSingleCountry ? 1.0 : (Number(settings.exchangeRate) || 1.0);
        let exchangeRate = currentServerExchangeRate;
        let offlineRateDrift = null;
        if (isOfflineSync && !isSingleCountry && Number(saleData.exchangeRate) > 0 && currentServerExchangeRate > 0) {
            const offlineRate = Number(saleData.exchangeRate);
            const rateDiff = Math.abs(precision.subtract(offlineRate, currentServerExchangeRate));
            if (rateDiff > 0.005) {
                const driftRatio = Math.abs(offlineRate - currentServerExchangeRate) / currentServerExchangeRate;
                if (driftRatio > 0.35) {
                    throw new Error(`INTEGRITY_ERROR: La tasa histórica offline (${offlineRate.toFixed(2)}) excede el desvío máximo permitido (±35%) respecto a la tasa vigente (${currentServerExchangeRate.toFixed(2)}).`);
                }
                exchangeRate = offlineRate;
                offlineRateDrift = {
                    officialRate: currentServerExchangeRate,
                    offlineRate,
                    driftPercent: precision.round(driftRatio * 100, 2)
                };
            }
        }
        console.log(`[SALE-CALC] Country: ${regionCfg.id}, Currency: ${regionCfg.currencyCode}, Subtotal: ${serverCalculatedSubtotal}, Discount: ${discountValue}, Tax(Server ${regionCfg.taxLabel} ${ivaRate}%): ${serverCalculatedTax}, Rate: ${exchangeRate}`);

        const isBinanceIgtfEnabled = isVenezuela && Boolean(
            settings.binanceIgtfEnabled ??
            settings.businessInfo?.binanceIgtfEnabled ??
            settings.taxConfig?.binanceIgtfEnabled
        );
        const isIgtfEnabled = isVenezuela && Boolean(
            settings.taxConfig?.igtfEnabled !== undefined
                ? settings.taxConfig.igtfEnabled
                : settings.igtfEnabled
        );
        const effectiveIgtfRate = isVenezuela ? Number(settings.taxConfig?.igtfRate ?? settings.igtfRate ?? 3) : 0;

        // 3. NORMALIZAR PAGOS ANTES DEL CÁLCULO DE IGTF (evita evasión por amountTenderedUsd o métodos sin normalizar)
        const basePrincipalBeforeIgtf = precision.round(Math.max(0, precision.subtract(serverCalculatedSubtotal, totalEffectiveDiscount)), 2);
        const normalizedPayments = this._normalizePayments(saleData, basePrincipalBeforeIgtf, exchangeRate, settings);

        const foreignCurrencyPayments = normalizedPayments.filter(p => {
            const pmMethod = String(p.method || p.id || '').toLowerCase().trim();
            if (['zelle', 'fiado', 'credit', 'credit_usd'].includes(pmMethod)) return false;
            const pmCurrency = String(p.currency || '').toUpperCase();
            const isCrypto = pmMethod === 'binance_usdt' || pmCurrency === 'USDT';
            if (isCrypto) {
                return isBinanceIgtfEnabled;
            }
            if (pmCurrency === 'EUR' || pmMethod === 'cash_eur') {
                return true;
            }
            return pmCurrency ? pmCurrency === 'USD' : (!pmMethod.includes('_bs') && !pmMethod.includes('_ves'));
        });
        const totalUsdTendered = foreignCurrencyPayments.reduce((sum, p) => {
            const eqUsd = Number(p.convertedAmountUsd) > 0 ? Number(p.convertedAmountUsd) : (Number(p.amount) || 0);
            return precision.add([sum, eqUsd]);
        }, 0);

        if (totalUsdTendered > 0 && isIgtfEnabled) {
            const igtfRate = effectiveIgtfRate;
            const requiredPrincipal = precision.subtract(serverCalculatedSubtotal, totalEffectiveDiscount);
            const maxUsableFromTendered = precision.divide(totalUsdTendered, 1 + (igtfRate / 100));
            const appliedPrincipal = Math.min(requiredPrincipal, maxUsableFromTendered);
            recalculatedIgtf = precision.round(precision.multiply(appliedPrincipal, igtfRate / 100));
        }

        const serverCalculatedTotalExact = precision.add([
            precision.subtract(serverCalculatedSubtotal, totalEffectiveDiscount),
            recalculatedIgtf
        ]);
        const serverCalculatedTotalRounded = precision.round(serverCalculatedTotalExact, 2);
        const saleTotal = Number(total) || 0;
        console.log(`[SALE-CALC] Final Total Exact: ${serverCalculatedTotalExact}, Rounded: ${serverCalculatedTotalRounded}, Received: ${saleTotal}`);

        // Tolerancia Inteligente (Zero-Trust Integrity Check)
        const diffExact = Math.abs(precision.subtract(serverCalculatedTotalExact, saleTotal));
        const diffRounded = Math.abs(precision.subtract(serverCalculatedTotalRounded, saleTotal));
        const minDiff = Math.min(diffExact, diffRounded);

        let effectiveTolerance = 0.01;
        const hasBinancePayment = normalizedPayments.some(p => p.method === 'binance_usdt' || (p.currency || '').toUpperCase() === 'USDT');
        const hasEurForeignPayment = !isSingleCountry && normalizedPayments.some(p => p.method === 'cash_eur' || (p.currency || '').toUpperCase() === 'EUR');
        if (hasBinancePayment) {
            const roundingToleranceBs = Number(settings.binanceRoundingToleranceBs ?? settings.businessInfo?.binanceRoundingToleranceBs ?? 0.50);
            const binRate = Number(settings.binanceRate ?? settings.businessInfo?.binanceRate ?? exchangeRate);
            const dynamicTolBs = Math.max(roundingToleranceBs, binRate * 0.006, exchangeRate * 0.006);
            const toleranceInUsd = exchangeRate > 0 ? (dynamicTolBs / exchangeRate) : 0.02;
            effectiveTolerance = Math.max(0.01, toleranceInUsd);
        } else if (hasEurForeignPayment) {
            const eurRateVal = Number(settings.euroRate ?? settings.businessInfo?.euroRate ?? exchangeRate);
            const dynamicTolBs = Math.max(0.50, eurRateVal * 0.006, exchangeRate * 0.006);
            const toleranceInUsd = exchangeRate > 0 ? (dynamicTolBs / exchangeRate) : 0.02;
            effectiveTolerance = Math.max(0.01, toleranceInUsd);
        }

        if (minDiff > effectiveTolerance && !options.forceOverridePrice) {
            console.warn(`[ZERO-TRUST INTEGRITY] Total mismatch: Server Exact ${serverCalculatedTotalExact} / Rounded ${serverCalculatedTotalRounded} vs Client ${saleTotal}. Diff: ${minDiff}, Tol: ${effectiveTolerance}`);
            throw new Error(`INTEGRITY_ERROR: Discrepancia en el total. Servidor: ${serverCalculatedTotalRounded}, Recibido: ${saleTotal}. Diferencia: ${minDiff}`);
        }

        // La única fuente de verdad contable es el cálculo del servidor
        const serverCalculatedTotal = serverCalculatedTotalRounded;

        // Si el pago implícito se generó sin monto explícito, ajustarlo al total final con IGTF
        if ((!saleData.paymentMethods || saleData.paymentMethods.length === 0)
            && Number(saleData.amountTenderedUsd || 0) === 0
            && Number(saleData.amountTenderedVes || 0) === 0
            && normalizedPayments.length === 1) {
            normalizedPayments[0].amount = serverCalculatedTotal;
        }

        // 🛡️ CANDADO ANTI-FRAUDE PARA BINANCE USDT (Verificación de Referencia Única 7 Días cuando se suministra referencia)
        const binancePayments = normalizedPayments.filter(p => p.method === 'binance_usdt' || (p.currency || '').toUpperCase() === 'USDT');
        for (const bp of binancePayments) {
            const ref = String(bp.reference || '').trim();
            if (ref && ref.length >= 4) {
                const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
                const dupRows = await sequelize.query(`
                    SELECT s."id"
                    FROM "Sales" s,
                         jsonb_array_elements(
                             CASE WHEN jsonb_typeof(s."paymentMethods") = 'array' THEN s."paymentMethods" ELSE '[]'::jsonb END
                         ) AS pm
                    WHERE s."companyId" = :companyId
                      AND s."date" >= :sevenDaysAgo
                      AND s."status" <> 'cancelled'
                      AND s."id" <> :clientTransactionId
                      AND (pm->>'method' = 'binance_usdt' OR UPPER(COALESCE(pm->>'currency', '')) = 'USDT')
                      AND LOWER(TRIM(COALESCE(pm->>'reference', ''))) = LOWER(:ref)
                    LIMIT 1;
                `, {
                    replacements: { companyId, sevenDaysAgo, clientTransactionId, ref },
                    type: sequelize.QueryTypes.SELECT
                });
                if (dupRows.length > 0) {
                    throw new Error(`FRAUDE_REFERENCIA_DUPLICADA: La referencia de Binance "${ref}" ya fue registrada en otra venta en los últimos 7 días.`);
                }
            }
        }
        const creditTotal = precision.add(
            normalizedPayments
                .filter(p => p.method === 'fiado' || p.method === 'credit')
                .map(p => {
                    const amt = Number(p.amount) || 0;
                    const cur = String(p.currency || 'USD').toUpperCase();
                    return (cur === 'VES' || cur === 'BS') && exchangeRate > 0 ? precision.divide(amt, exchangeRate) : amt;
                })
        );

        if (creditTotal > 0 && !customerId && !saleData.customerName) {
            throw new Error('INTEGRITY_ERROR: Debe seleccionar un cliente para procesar una venta a crédito (Fiado).');
        }

        // 🛡️ BLINDAJE ANTI-FRAUDE: Validar que la suma de pagos recibidos (excluyendo fiado para no duplicar) + crédito fiado cubra el total de la factura
        let totalCoveredUsd = 0;
        for (const p of normalizedPayments) {
            if (p.method === 'fiado' || p.method === 'credit') continue;
            const amt = Number(p.amount) || 0;
            if (amt > 0) {
                const cur = String(p.currency || regionCfg.currencyCode || 'USD').toUpperCase();
                const isEurForeign = !isSingleCountry && (cur === 'EUR' || p.method === 'cash_eur');
                if (Number(p.convertedAmountUsd) > 0 && (cur === 'USDT' || cur === 'VES' || cur === 'BS' || p.method === 'binance_usdt' || isEurForeign)) {
                    totalCoveredUsd = precision.add([totalCoveredUsd, Number(p.convertedAmountUsd)]);
                } else if (cur === 'VES' || cur === 'BS') {
                    totalCoveredUsd = precision.add([totalCoveredUsd, exchangeRate > 0 ? precision.divide(amt, exchangeRate) : amt]);
                } else {
                    totalCoveredUsd = precision.add([totalCoveredUsd, amt]);
                }
            }
        }
        const totalSettledOrCreditedUsd = precision.add([totalCoveredUsd, creditTotal || 0]);
        const underpaymentDiff = precision.round(precision.subtract(serverCalculatedTotal, totalSettledOrCreditedUsd), 2);
        if (underpaymentDiff > 0.05 && !options.forceOverridePrice) {
            throw new Error(`FRAUDE_PAGO_INSUFICIENTE: Total Factura: ${serverCalculatedTotal.toFixed(2)}, Cubierto: ${totalSettledOrCreditedUsd.toFixed(2)}. Falta: ${underpaymentDiff.toFixed(2)}`);
        }

        const saleDate = (isOfflineSync && parsedOfflineSaleDate)
            ? parsedOfflineSaleDate.toISOString()
            : (saleData.date || saleData.timestamp || new Date().toISOString());
        const now = saleDate;
        const cashRequiredUsd = Math.max(0, precision.subtract(serverCalculatedTotal, creditTotal || 0));
        const serverCalculatedChangeAmount = precision.round(Math.max(0, precision.subtract(totalCoveredUsd, cashRequiredUsd)), 2);
        const serverCalculatedReceivedAmount = totalCoveredUsd > 0
            ? precision.round(totalCoveredUsd, 2)
            : (Number(receivedAmount) || 0);

        // Normalizar tenderedAmount vs appliedAmount y changeBreakdown para que el vuelto jamás genere faltantes en Cierre Z
        let remainingChangeUsd = serverCalculatedChangeAmount;
        const normalizedChangeBreakdown = [];
        const rawClientChangeBreakdown = Array.isArray(saleData.changeBreakdown) ? saleData.changeBreakdown : [];
        if (rawClientChangeBreakdown.length > 0) {
            for (const ch of rawClientChangeBreakdown) {
                const amt = precision.round(Number(ch?.amount) || 0, 2);
                if (amt > 0) {
                    normalizedChangeBreakdown.push({
                        currency: String(ch.currency || 'USD').toUpperCase(),
                        method: String(ch.method || 'cash').toLowerCase(),
                        amount: amt
                    });
                }
            }
        }

        const settledPayments = normalizedPayments.map((p) => {
            const mLower = String(p.method || 'cash').toLowerCase();
            const pCurr = String(p.currency || 'USD').toUpperCase();
            const isCredit = mLower.includes('credit') || mLower.includes('fiado') || mLower.includes('credito');
            const isCashLike = mLower.includes('cash') || mLower.includes('efectivo');
            const tenderedNative = precision.round(Number(p.tenderedAmount ?? p.amount) || 0, 2);
            let appliedNative = p.appliedAmount !== undefined && p.appliedAmount !== null && Number.isFinite(Number(p.appliedAmount))
                ? precision.round(Math.max(0, Number(p.appliedAmount)), 2)
                : tenderedNative;

            if (!isCredit && isCashLike && remainingChangeUsd > 0.005 && p.appliedAmount === undefined) {
                const isVes = pCurr === 'VES' || pCurr === 'BS' || mLower.includes('_bs') || mLower.includes('ves');
                const isEur = pCurr === 'EUR' || mLower === 'cash_eur';
                const pRate = isVes
                    ? (exchangeRate > 0 ? exchangeRate : 1)
                    : (isEur && Number(p.eurRate) > 0 && exchangeRate > 0 ? precision.divide(exchangeRate, Number(p.eurRate)) : 1);
                const maxDeductibleNative = isVes
                    ? precision.round(precision.multiply(remainingChangeUsd, pRate), 2)
                    : (isEur && Number(p.eurRate) > 0 && exchangeRate > 0
                        ? precision.round(precision.divide(precision.multiply(remainingChangeUsd, exchangeRate), Number(p.eurRate)), 2)
                        : remainingChangeUsd);
                const deductNative = Math.min(tenderedNative, Math.max(0, maxDeductibleNative));
                if (deductNative > 0) {
                    appliedNative = precision.round(Math.max(0, precision.subtract(tenderedNative, deductNative)), 2);
                    const deductedUsd = isVes
                        ? precision.divide(deductNative, pRate)
                        : (isEur && Number(p.eurRate) > 0 && exchangeRate > 0
                            ? precision.divide(precision.multiply(deductNative, Number(p.eurRate)), exchangeRate)
                            : deductNative);
                    remainingChangeUsd = precision.round(Math.max(0, precision.subtract(remainingChangeUsd, deductedUsd)), 2);
                    if (rawClientChangeBreakdown.length === 0) {
                        normalizedChangeBreakdown.push({
                            currency: isVes ? 'VES' : (isEur ? 'EUR' : (regionCfg.currencyCode || 'USD')),
                            method: mLower,
                            amount: precision.round(deductNative, 2)
                        });
                    }
                }
            }

            const isVesPay = pCurr === 'VES' || pCurr === 'BS' || mLower.includes('_bs') || mLower.includes('ves');
            const isEurPay = pCurr === 'EUR' || mLower === 'cash_eur';
            const appliedUsd = isVesPay && exchangeRate > 0
                ? precision.round(precision.divide(appliedNative, exchangeRate), 4)
                : (isEurPay && Number(p.eurRate) > 0 && exchangeRate > 0
                    ? precision.round(precision.divide(precision.multiply(appliedNative, Number(p.eurRate)), exchangeRate), 4)
                    : (p.convertedAmountUsd !== undefined && tenderedNative === appliedNative ? Number(p.convertedAmountUsd) : appliedNative));

            return {
                ...p,
                tenderedAmount: tenderedNative,
                appliedAmount: appliedNative,
                ...(appliedUsd !== undefined ? { appliedAmountUsd: appliedUsd } : {})
            };
        });

        let saleRecord = null;

        // --- BEGIN TRANSACTION (POSTGRESQL READ COMMITTED + DETERMINISTIC FOR UPDATE LOCKS) ---
        const t = await sequelize.transaction();
        const isPgDialect = typeof sequelize.getDialect === 'function' && sequelize.getDialect() === 'postgres';
        const runInSavepoint = async (spName, fn) => {
            if (!isPgDialect) return await fn();
            await sequelize.query(`SAVEPOINT ${spName}`, { transaction: t });
            try {
                const res = await fn();
                await sequelize.query(`RELEASE SAVEPOINT ${spName}`, { transaction: t });
                return res;
            } catch (spErr) {
                await sequelize.query(`ROLLBACK TO SAVEPOINT ${spName}`, { transaction: t }).catch(() => {});
                throw spErr;
            }
        };

        try {
            // Desactivar trigger FOR EACH ROW de AuditLogs dentro de esta TX (SaleService ya registra auditoría + Kardex + contabilidad)
            if (typeof sequelize.getDialect === 'function' && sequelize.getDialect() === 'postgres' && t && t.connection) {
                await runInSavepoint('sp_bypass_audit_trigger', () =>
                    sequelize.query("SET LOCAL app.bypass_audit_trigger = 'true';", { transaction: t })
                ).catch(() => {});
            }

            // Resolver caja activa de la venta para numeración correlativa independiente por caja física
            const resolvedRegisterId = String((saleData.registerId && saleData.registerId !== '1') ? saleData.registerId : (openShift?.registerId || saleData.registerId || '1')).trim();
            const resolvedRegisterName = String(saleData.registerName || saleData.registerDisplayName || openShift?.registerName || 'Caja Principal').trim();

            let registerSequenceFilter = {};
            if (resolvedRegisterId && resolvedRegisterId !== '1' && resolvedRegisterId !== 'default') {
                registerSequenceFilter = { registerId: resolvedRegisterId };
            } else if (resolvedRegisterName) {
                registerSequenceFilter = { registerName: resolvedRegisterName };
            } else {
                registerSequenceFilter = { userId: String(userId) };
            }

            // Calcular número correlativo de Ticket del Día por Caja (Atómico, Determinista y Libre de Condiciones de Carrera)
            const parsedSaleDate = new Date(saleDate);
            const refDate = isNaN(parsedSaleDate.getTime()) ? new Date() : parsedSaleDate;
            const dateKey = refDate.toISOString().slice(0, 10);
            let dailyTicketNumber = Number(saleData.dailyTicketNumber || saleData.taxInfo?.dailyTicketNumber) || 0;

            try {
                const [regSeq] = await runInSavepoint('sp_daily_ticket_seq', () => sequelize.query(`
                    INSERT INTO "DailyRegisterSequences" ("companyId", "registerId", "dateKey", "currentNumber")
                    VALUES (:companyId, :registerId, :dateKey, 1)
                    ON CONFLICT ("companyId", "registerId", "dateKey")
                    DO UPDATE SET "currentNumber" = "DailyRegisterSequences"."currentNumber" + 1
                    RETURNING "currentNumber";
                `, {
                    replacements: { companyId, registerId: resolvedRegisterId, dateKey },
                    type: sequelize.QueryTypes.SELECT,
                    transaction: t
                }));
                if (regSeq?.currentNumber) {
                    dailyTicketNumber = Number(regSeq.currentNumber);
                }
            } catch (seqErr) {
                console.warn('[SaleService] Aviso en secuencia atómica de ticket diario, usando fallback:', seqErr.message);
                if (!dailyTicketNumber) {
                    const startOfDayIso = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate(), 0, 0, 0, 0).toISOString();
                    const endOfDayIso = new Date(refDate.getFullYear(), refDate.getMonth(), refDate.getDate(), 23, 59, 59, 999).toISOString();
                    const todaySalesCount = await runInSavepoint('sp_daily_ticket_cnt', () => Sale.count({
                        where: {
                            ...companyCondition,
                            ...registerSequenceFilter,
                            date: { [Op.between]: [startOfDayIso, endOfDayIso] }
                        },
                        transaction: t
                    })).catch(() => 0);
                    dailyTicketNumber = todaySalesCount + 1;
                }
            }

            const enrichedTaxInfo = {
                ...(saleData.taxInfo && typeof saleData.taxInfo === 'object' ? saleData.taxInfo : {}),
                dailyTicketNumber
            };

            // 4. CREACIÓN EN ESTADO PENDING (GARANTÍA DE IDEMPOTENCIA POR DB)
            const resolvedCashShiftId = openShift?.id
                ? String(openShift.id)
                : (requestedShiftId && !requestedShiftId.startsWith('shift_off_') ? requestedShiftId : null);

            const saleRecordData = {
                id: clientTransactionId,
                companyId,
                userId,
                customerId: customerId ? String(customerId) : null,
                branchId,
                paymentMethod: settledPayments[0]?.method || saleData.paymentMethod || 'cash',
                paymentMethods: settledPayments,
                total: serverCalculatedTotal,
                subtotal: serverCalculatedSubtotal,
                tax: serverCalculatedTax,
                discount: discountValue,
                receivedAmount: serverCalculatedReceivedAmount,
                changeAmount: serverCalculatedChangeAmount,
                changeBreakdown: normalizedChangeBreakdown.length > 0 ? normalizedChangeBreakdown : null,
                cashShiftId: resolvedCashShiftId,
                documentNumber: saleData.documentNumber || saleData.invoiceNumber || (dailyTicketNumber ? `T-${String(dailyTicketNumber).padStart(6, '0')}` : null),
                offlineDocumentNumber: saleData.offlineDocumentNumber || (isOfflineSync && saleData.invoiceNumber ? String(saleData.invoiceNumber) : null),
                igtfAmount: recalculatedIgtf,
                taxInfo: enrichedTaxInfo,
                date: saleDate,
                timestamp: saleDate,
                exchangeRate,
                documentType: saleData.documentType || 'factura',
                customerName: saleData.customerName || 'Cliente Ocasional',
                paymentStatus: creditTotal > 0 ? 'pending' : 'paid',
                status: 'pending', // <--- ESTADO INICIAL SEGURO
                registerId: resolvedRegisterId,
                registerName: resolvedRegisterName,
                cashierName: reqUser.name || reqUser.username || saleData.cashierName || 'Cajero',
                promoDiscount: Number(saleData.promoDiscount) || 0,
                appliedPromotions: Array.isArray(saleData.appliedPromotions) ? saleData.appliedPromotions : []
            };

            try {
                saleRecord = await Sale.create(saleRecordData, { transaction: t });
            } catch (createError) {
                // Si la DB lanza error de clave duplicada, significa que la venta YA fue procesada
                if (createError.name === 'SequelizeUniqueConstraintError' || createError.message.includes('UNIQUE constraint failed')) {
                    await t.rollback();
                    console.warn(`[Idempotency] Request duplicado interceptado para TX: ${clientTransactionId}`);
                    return await Sale.findByPk(clientTransactionId, { include: [{ model: SaleItem, as: 'SaleItems' }] });
                }
                throw createError; // Si es otro error de DB, lo dejamos subir
            }

            // 5. PROCESAR INVENTARIO (CON ROW-LEVEL LOCKING EN ORDEN DETERMINÍSTICO ANTI-DEADLOCK)
            let totalCashAdvanceBs = 0;
            const createdSaleItems = [];
            const sortedItems = [...items].sort((a, b) => {
                const idA = String(a.productId || a.id || '').trim().replace(CLEAN_PRODUCT_ID_REGEX, '');
                const idB = String(b.productId || b.id || '').trim().replace(CLEAN_PRODUCT_ID_REGEX, '');
                return idA.localeCompare(idB);
            });

            // Pre-cargar en lote con LOCK.UPDATE determinístico (anti-deadlock) productos, lotes FEFO y kits BOM del carrito
            const uniqueCartProductIds = [...new Set(
                sortedItems
                    .filter(it => !it.isCustom)
                    .map(it => String(it.productId || it.id || '').trim().replace(CLEAN_PRODUCT_ID_REGEX, ''))
                    .filter(id => id && id !== 'undefined' && id !== 'null')
            )].sort();

            let lockedProductsMap = new Map();
            let activeLotsByProductMap = null;
            let kitProductIdsSet = null;
            let preloadedBranchStocksByProduct = null;
            if (uniqueCartProductIds.length > 0) {
                try {
                    const { BillOfMaterials } = require('../database/models');
                    // Consultas por lote secuenciales sobre la misma conexión de transacción t (evita pipelining en pg.Client)
                    const lockedProds = await runInSavepoint('sp_lock_prods', () => Product.findAll({
                        where: { id: { [Op.in]: uniqueCartProductIds }, ...companyCondition },
                        order: [['id', 'ASC']],
                        lock: sequelize.constructor.Transaction.LOCK.UPDATE,
                        transaction: t
                    }));
                    const allBranchStocks = branchId
                        ? await runInSavepoint('sp_lock_branch_stocks', () => BranchStock.findAll({
                            where: { productId: { [Op.in]: uniqueCartProductIds }, companyId },
                            order: [['productId', 'ASC'], ['branchId', 'ASC']],
                            lock: sequelize.constructor.Transaction.LOCK.UPDATE,
                            transaction: t
                        })).catch(() => null)
                        : null;
                    const allActiveLots = await runInSavepoint('sp_lock_lots', () => ProductLot.findAll({
                        where: {
                            productId: { [Op.in]: uniqueCartProductIds },
                            companyId,
                            quantity: { [Op.gt]: 0 },
                            status: 'active'
                        },
                        order: [
                            ['productId', 'ASC'],
                            [sequelize.fn('COALESCE', sequelize.col('expirationDate'), '9999-12-31'), 'ASC'],
                            ['createdAt', 'ASC']
                        ],
                        transaction: t,
                        lock: sequelize.constructor.Transaction.LOCK.UPDATE
                    })).catch(() => null);
                    const kitBoms = (BillOfMaterials && typeof BillOfMaterials.findAll === 'function')
                        ? await runInSavepoint('sp_kit_boms', () => BillOfMaterials.findAll({
                            where: { targetProductId: { [Op.in]: uniqueCartProductIds }, isKit: true, isActive: true, companyId },
                            attributes: ['targetProductId'],
                            transaction: t,
                            raw: true
                        })).catch(() => null)
                        : null;

                    if (Array.isArray(lockedProds)) {
                        lockedProductsMap = new Map(lockedProds.map(p => [String(p.id), p]));
                    }
                    if (Array.isArray(allBranchStocks)) {
                        preloadedBranchStocksByProduct = new Map();
                        for (const bs of allBranchStocks) {
                            const pidKey = String(bs.productId);
                            let arr = preloadedBranchStocksByProduct.get(pidKey);
                            if (!arr) { arr = []; preloadedBranchStocksByProduct.set(pidKey, arr); }
                            arr.push(bs);
                        }
                    }
                    if (Array.isArray(allActiveLots)) {
                        activeLotsByProductMap = new Map();
                        for (const lot of allActiveLots) {
                            const pidKey = String(lot.productId);
                            let arr = activeLotsByProductMap.get(pidKey);
                            if (!arr) { arr = []; activeLotsByProductMap.set(pidKey, arr); }
                            arr.push(lot);
                        }
                    }
                    if (Array.isArray(kitBoms)) {
                        kitProductIdsSet = new Set(kitBoms.map(b => String(b.targetProductId)));
                    }
                } catch (_) {
                    lockedProductsMap = new Map();
                    preloadedBranchStocksByProduct = null;
                    activeLotsByProductMap = null;
                    kitProductIdsSet = null;
                }
            }

            const stockMovementsBatch = [];
            const saleItemsBatch = [];
            const pendingKitItems = [];
            const inventoryWarnings = [];

            for (const item of sortedItems) {
                const rawId = String(item.productId || item.id || '').trim();
                const pId = rawId.replace(CLEAN_PRODUCT_ID_REGEX, '');
                if (!pId || pId === 'undefined' || (pId === 'null' && !item.isCustom)) continue;

                let cost = Number(item.cost) || 0;
                let category = item.category || 'General';
                let product = null;

                if (!item.isCustom && pId) {
                    product = lockedProductsMap.get(String(pId)) || await Product.findOne({
                        where: { id: pId, ...companyCondition },
                        lock: sequelize.constructor.Transaction.LOCK.UPDATE,
                        transaction: t
                    });

                    // SI EL PRODUCTO FUE BORRADO MIENTRAS ESTABA EN EL CARRITO, ABORTAR
                    if (!product) {
                        if (options.bypassStockCheck) {
                            console.warn(`[SYNC-INTEGRITY] Producto "${item.name}" (ID: ${pId}) no existe en el catálogo de la PC. Se procesa como personalizado en caliente para no bloquear la sincronización.`);
                            inventoryWarnings.push({
                                type: 'missing_product',
                                productId: pId,
                                productName: item.name || 'Producto eliminado',
                                saleId: clientTransactionId,
                                soldQuantity: Number(item.quantity) || 1
                            });
                            cost = Number(item.cost) || 0;
                            category = item.category || category;
                        } else {
                            throw new Error(`INTEGRITY_ERROR: Producto no encontrado o inactivo (${item.name}). Venta abortada.`);
                        }
                    } else if (product.companyId !== companyId && (companyId === '2' || companyId === 'default')) {
                        // Auto-healing: align product tenant ID
                        await product.update({ companyId }, { transaction: t });
                    }
                }

                const isBulkItem = Boolean(item.isBulk || rawId.endsWith('__bulk'));
                const isMidBulkItem = Boolean(item.isMidBulk || rawId.endsWith('__mid'));
                const isServiceItem = Boolean(item.isService) || String(product?.category || item.category || '').trim().toLowerCase() === 'servicios';

                if (product) {
                    // En servicios (como Avance BS), respetar el costo enviado por el POS (ej. efectivo entregado) para que la utilidad sea únicamente la comisión
                    cost = (isServiceItem && Number(item.cost) > 0) ? Number(item.cost) : (Number(product.cost) || 0);
                    category = product.category || category;
                }

                const isVirtualKitParent = Boolean(
                    product &&
                    kitProductIdsSet &&
                    kitProductIdsSet.has(String(pId)) &&
                    Number(product.stockQuantity ?? product.stock ?? 0) <= 0
                );

                if (product && !isServiceItem && !isVirtualKitParent) {
                    const itemQty = Number(item.quantity) || 0;
                    const unitsMultiplier = Number(item.factorConversion) > 0 
                        ? Number(item.factorConversion)
                        : (isBulkItem 
                            ? (Number(product.unitsPerBulk) || Number(item.unitsPerBulk) || 1) 
                            : (isMidBulkItem 
                                ? (Number(product.unitsPerMidBulk) || Number(item.unitsPerMidBulk) || 1)
                                : 1));
                    const unitsToDeduct = precision.multiply(itemQty, unitsMultiplier);
                    const masterStock = Number(product.stockQuantity ?? product.stock ?? 0);

                    // DEDUCCIÓN EN SUCURSAL CON TRACKING DE STOCK (KARDEX) — usa pre-carga en lote si existe
                    let branchStock = null;
                    if (branchId) {
                        try {
                            if (preloadedBranchStocksByProduct !== null) {
                                const prodBranchRows = preloadedBranchStocksByProduct.get(String(pId)) || [];
                                branchStock = prodBranchRows.find(bs => String(bs.branchId) === String(branchId)) || null;
                                if (!branchStock) {
                                    let created;
                                    [branchStock, created] = await BranchStock.findOrCreate({
                                        where: { productId: pId, branchId, companyId },
                                        defaults: { quantity: prodBranchRows.length === 0 ? masterStock : 0 },
                                        transaction: t,
                                        lock: t.LOCK.UPDATE
                                    });
                                    if (branchStock) {
                                        prodBranchRows.push(branchStock);
                                        preloadedBranchStocksByProduct.set(String(pId), prodBranchRows);
                                    }
                                }
                            } else {
                                const existingBranchCount = await BranchStock.count({
                                    where: { productId: pId, companyId },
                                    transaction: t
                                });
                                let created;
                                [branchStock, created] = await BranchStock.findOrCreate({
                                    where: { productId: pId, branchId, companyId },
                                    defaults: { quantity: existingBranchCount === 0 ? masterStock : 0 },
                                    transaction: t,
                                    lock: t.LOCK.UPDATE
                                });
                            }
                        } catch (err) {
                            if (err.name === 'SequelizeForeignKeyConstraintError' || (err.message && err.message.includes('FOREIGN KEY'))) {
                                try { await t.rollback(); } catch(e){} // Explicit rollback to release locks immediately
                                throw new Error(`INTEGRITY_ERROR: Producto "${product.name}" o Sucursal no encontrados (Falla de Integridad).`);
                            }
                            throw err;
                        }
                    }

                    // Determinar stock previo disponible (Priorizar sucursal activa, o stock global)
                    const stockBefore = branchStock ? Number(branchStock.quantity || 0) : masterStock;
                    const stockAfter = precision.subtract(stockBefore, unitsToDeduct);

                    // VALIDACIÓN FÍSICA Y RESOLUCIÓN INTELIGENTE DE SOBREGIRO OFFLINE
                    if (stockAfter < 0) {
                        const overdraft = Math.abs(stockAfter);
                        const unitLabel = String(product.stockUnit || 'un').trim() || 'un';
                        if (!product.allowNegative && !options.bypassStockCheck) {
                            throw new Error(`STOCK_ERROR: Inventario insuficiente para "${product.name}". Requerido: ${unitsToDeduct} ${unitLabel}, Disponible: ${stockBefore} ${unitLabel}.`);
                        }
                        if (options.bypassStockCheck && sequelize.getDialect() === 'postgres') {
                            await sequelize.query("SET LOCAL app.bypass_stock_trigger = 'true';", { transaction: t });
                        }

                        inventoryWarnings.push({
                            type: 'stock_overdraft',
                            productId: pId,
                            productName: product.name,
                            saleId: clientTransactionId,
                            expectedStock: stockBefore,
                            soldQuantity: unitsToDeduct,
                            overdraftAmount: overdraft
                        });

                        // Registrar auditoría de sobregiro por venta offline concurrente
                        try {
                            const alertId = `ALERT-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
                            await runInSavepoint('sp_stock_overdraft_alert', () =>
                                StockAlert.create({
                                    id: alertId,
                                    productId: pId,
                                    productName: product.name,
                                    saleId: clientTransactionId,
                                    companyId,
                                    cashierName: reqUser.name || reqUser.username || saleData.cashierName || 'Cajero',
                                    registerName: saleData.registerName || 'Caja Principal',
                                    expectedStock: stockBefore,
                                    soldQuantity: unitsToDeduct,
                                    overdraftAmount: overdraft,
                                    resolved: false
                                }, { transaction: t })
                            );

                            console.warn(`[STOCK-OVERDRAFT] Conflicto registrado para "${product.name}". Requerido: ${unitsToDeduct}, Prev: ${stockBefore}, Sobregiro: ${overdraft}`);

                            if (global.io) {
                                global.io.to(String(companyId)).emit('stock_conflict_alert', {
                                    id: alertId,
                                    productName: product.name,
                                    saleId: clientTransactionId,
                                    overdraftAmount: overdraft,
                                    cashierName: reqUser.name || saleData.cashierName || 'Cajero',
                                    registerName: saleData.registerName || 'Caja Principal',
                                    timestamp: new Date().toISOString()
                                });
                            }
                        } catch (alertErr) {
                            console.error('[STOCK-ALERT] Error creando alerta de stock:', alertErr.message);
                        }
                    }

                    // --- INICIO LÓGICA DE LOTES FIFO ---
                    let remainingQtyToDeduct = unitsToDeduct;
                    const activeLots = activeLotsByProductMap !== null
                        ? (activeLotsByProductMap.get(String(pId)) || [])
                        : await ProductLot.findAll({
                            where: { 
                                productId: pId, 
                                companyId, 
                                quantity: { [Op.gt]: 0 }, 
                                status: 'active' 
                            },
                            order: [
                                [sequelize.fn('COALESCE', sequelize.col('expirationDate'), '9999-12-31'), 'ASC'],
                                ['createdAt', 'ASC']
                            ],
                            transaction: t,
                            lock: sequelize.constructor.Transaction.LOCK.UPDATE
                        });

                    for (const lot of activeLots) {
                        if (remainingQtyToDeduct <= 0) break;
                        const deductFromLot = Math.min(Number(lot.quantity), remainingQtyToDeduct);
                        const newLotQty = Number(lot.quantity) - deductFromLot;
                        
                        await lot.update({ 
                            quantity: newLotQty,
                            status: newLotQty <= 0 ? 'exhausted' : 'active' 
                        }, { transaction: t });

                        remainingQtyToDeduct -= deductFromLot;
                    }
                    // --- FIN LÓGICA DE LOTES FIFO ---

                    // 1. Descuento atómico en sucursal si aplica + actualización en memoria para ítems repetidos del mismo carrito
                    if (branchStock) {
                        if (typeof branchStock.decrement === 'function') {
                            await branchStock.decrement('quantity', { by: unitsToDeduct, transaction: t });
                        } else if (branchStock.id) {
                            await BranchStock.decrement('quantity', { by: unitsToDeduct, where: { id: branchStock.id }, transaction: t });
                        }
                        branchStock.quantity = precision.subtract(Number(branchStock.quantity || 0), unitsToDeduct);
                    }

                    // 2. Descuento atómico directo en la tabla maestra de productos (evita Lost Updates)
                    await product.decrement(['stockQuantity', 'stock'], { by: unitsToDeduct, transaction: t });

                    const piecesToDeduct = Number(item.piecesToDeduct) || 0;
                    if (product.stockUnits !== null && product.stockUnits !== undefined && Number(product.stockUnits) > 0) {
                        if (stockAfter <= 0) {
                            await product.update({ stockUnits: 0 }, { transaction: t });
                        } else if (piecesToDeduct > 0) {
                            const nextUnits = Math.max(0, Math.round((Number(product.stockUnits) - piecesToDeduct) * 100) / 100);
                            await product.update({ stockUnits: nextUnits }, { transaction: t });
                        } else if ((product.isSoldByWeight || product.isFractional || ['kg', 'g', 'gr', 'lb', 'm', 'mts', 'l', 'lt', 'gal', 'ft', 'm2', 'm3'].includes(String(product.stockUnit || '').toLowerCase())) && unitsToDeduct > 0) {
                            const avgPieceWeight = (Number(product.unitsPerBulk) > 0 && Number(product.unitsPerBulk) !== 1)
                                ? Number(product.unitsPerBulk)
                                : (stockBefore > 0 ? (stockBefore / Number(product.stockUnits)) : 0);
                            if (avgPieceWeight > 0) {
                                const fractionalPieces = unitsToDeduct / avgPieceWeight;
                                const nextUnits = Math.max(0, Math.round((Number(product.stockUnits) - fractionalPieces) * 100) / 100);
                                await product.update({ stockUnits: nextUnits }, { transaction: t });
                            }
                        }
                    }

                    // 3. Actualizar valor en memoria sin ejecutar un SELECT reload() extra por cada ítem
                    const resolvedMasterStockAfter = precision.subtract(masterStock, unitsToDeduct);
                    product.stockQuantity = resolvedMasterStockAfter;
                    product.stock = resolvedMasterStockAfter;

                    // 4. Registro incondicional en el Kardex (resuelve también el Hallazgo 6)
                    const movementReason = item.presentationName 
                        ? `Venta #${saleRecord.id.split('-').pop()} (${itemQty} ${item.presentationName} x ${unitsMultiplier} un)`
                        : (isBulkItem 
                            ? `Venta #${saleRecord.id.split('-').pop()} (${itemQty} ${product.bulkUnitName || 'Bulto/Caja'} x ${unitsMultiplier} un)`
                            : (isMidBulkItem
                                ? `Venta #${saleRecord.id.split('-').pop()} (${itemQty} ${product.midBulkUnitName || 'Media Presentación'} x ${unitsMultiplier} un)`
                                : `Venta #${saleRecord.id.split('-').pop()}`));

                    stockMovementsBatch.push({
                        id: generateRobustId(),
                        productId: product.id,
                        branchId: branchId || null,
                        userId,
                        companyId,
                        type: 'OUT',
                        quantity: unitsToDeduct,
                        stockBefore,
                        stockAfter: branchStock ? precision.subtract(stockBefore, unitsToDeduct) : resolvedMasterStockAfter,
                        reason: movementReason,
                        referenceId: saleRecord.id,
                        date: now,
                        timestamp: now
                    });

                    if (item.variante_id || item.variantId) {
                        const varId = String(item.variante_id || item.variantId);
                        const variant = await VarianteProducto.findByPk(varId, { transaction: t, lock: t.LOCK.UPDATE });
                        if (variant) {
                            await variant.decrement('stock', { by: unitsToDeduct, transaction: t });
                        }
                    }
                }

                const itemPrice = Number(
                    item._validatedServerPrice !== undefined
                        ? item._validatedServerPrice
                        : (item.price !== undefined ? item.price : (item.precio || 0))
                );
                const itemQty = Number(item.quantity || 1);
                const itemBulkMultiplier = isBulkItem ? (Number(product?.unitsPerBulk) || Number(item.unitsPerBulk) || 1) : 1;
                const itemMidBulkMultiplier = isMidBulkItem ? (Number(product?.unitsPerMidBulk) || Number(item.unitsPerMidBulk) || 1) : 1;
                const itemPresentationId = item.presentationId || (rawId.includes('__wpres_') ? rawId.split('__wpres_')[1] : (rawId.includes('__pres_') ? rawId.split('__pres_')[1] : null));
                const dynamicPres = itemPresentationId
                    ? (dbProductMap.get(pId)?.Presentations || []).find(p => String(p.id) === String(itemPresentationId))
                    : null;
                const isWeightedWholesale = Boolean(item.isWeightedWholesale || rawId.includes('__wpres_'));
                const effectiveCost = this.resolveEffectiveItemCost({
                    product,
                    presentation: dynamicPres,
                    item,
                    unitCost: cost,
                    isBulkItem,
                    isMidBulkItem,
                    isWeightedWholesale,
                    isServiceItem,
                    bulkMultiplier: itemBulkMultiplier,
                    midBulkMultiplier: itemMidBulkMultiplier
                });

                const itemFactorConversion = Number(item.factorConversion) > 0
                    ? Number(item.factorConversion)
                    : (isBulkItem ? itemBulkMultiplier : (isMidBulkItem ? itemMidBulkMultiplier : 1));

                const saleItemPayload = {
                    saleId: clientTransactionId,
                    productId: pId || `manual-${Date.now()}`,
                    name: item.name || item.nombre || 'Producto',
                    quantity: itemQty,
                    price: itemPrice,
                    cost: effectiveCost,
                    subtotal: precision.multiply(itemQty, itemPrice),
                    category,
                    companyId,
                    batchNumber: product ? product.batchNumber : (item.batchNumber || null),
                    expirationDate: product ? product.expirationDate : (item.expirationDate || null),
                    es_controlado: Boolean((product && product.es_controlado) || item.es_controlado),
                    recipe: item.recipe ? (typeof item.recipe === 'object' ? JSON.stringify(item.recipe) : String(item.recipe)) : null,
                    isBulk: isBulkItem,
                    unitsPerBulk: itemBulkMultiplier,
                    isMidBulk: isMidBulkItem,
                    unitsPerMidBulk: itemMidBulkMultiplier,
                    presentationId: item.presentationId || null,
                    presentationName: item.presentationName || null,
                    factorConversion: itemFactorConversion,
                    promoDiscount: Number(item.promoDiscount) || 0,
                    appliedPromoName: item.appliedPromoName || null
                };
                saleItemsBatch.push(saleItemPayload);

                if (!kitProductIdsSet || kitProductIdsSet.has(String(pId))) {
                    pendingKitItems.push({ index: saleItemsBatch.length - 1, pId, itemName: item.name, itemQty });
                }

                // DESCUENTO AUTOMÁTICO DE EFECTIVO EN GAVETA POR AVANCE DE EFECTIVO (Avance BS)
                const isCashAdvanceItem = Boolean(item.isCashAdvance) || (isServiceItem && /\bavance\b/i.test(String(item.originalName || item.name || product?.name || '')));
                if (isCashAdvanceItem) {
                    const explicitCashBs = Number(item.cashBs) > 0
                        ? precision.multiply(Number(item.cashBs), itemQty)
                        : (effectiveCost > 0 ? precision.multiply(precision.multiply(effectiveCost, exchangeRate), itemQty) : 0);
                    if (explicitCashBs > 0) {
                        totalCashAdvanceBs = precision.add([totalCashAdvanceBs, explicitCashBs]);
                    }
                }
            }

            // 5.0 INSERTAR TODOS LOS SALE ITEMS EN 1 SOLO BULK INSERT (evita N INSERT secuenciales por carrito)
            if (saleItemsBatch.length > 0) {
                if (typeof SaleItem.bulkCreate === 'function') {
                    const bulkCreatedItems = await SaleItem.bulkCreate(saleItemsBatch, { transaction: t, returning: true });
                    createdSaleItems.push(...(Array.isArray(bulkCreatedItems) ? bulkCreatedItems : []));
                } else {
                    for (const siPayload of saleItemsBatch) {
                        const createdItem = await SaleItem.create(siPayload, { transaction: t });
                        createdSaleItems.push(createdItem);
                    }
                }
            }

            // DEDUCCIÓN AUTOMÁTICA DE COMPONENTES DE RECETA / COMBO (BOM) — Solo para productos registrados como Kit
            if (pendingKitItems.length > 0) {
                const ProductionService = require('./ProductionService');
                for (const kitEntry of pendingKitItems) {
                    const createdSaleItem = createdSaleItems[kitEntry.index];
                    if (!createdSaleItem) continue;
                    try {
                        await runInSavepoint('sp_kit_bom_deduction', () =>
                            ProductionService.processKitSaleDeduction(createdSaleItem, t, companyId, {
                                bypassStockCheck: Boolean(options.bypassStockCheck),
                                branchId
                            })
                        );
                    } catch (kitErr) {
                        if (!options.bypassStockCheck) {
                            throw kitErr;
                        }
                        console.warn('[SaleService] Déficit BOM en sincronización offline:', kitErr.message);
                        try {
                            await runInSavepoint('sp_kit_bom_alert', () => StockAlert.create({
                                id: `ALERT-BOM-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
                                productId: kitEntry.pId || createdSaleItem.productId,
                                productName: `${kitEntry.itemName || 'Combo'} [BOM]`,
                                saleId: clientTransactionId,
                                companyId,
                                cashierName: reqUser.name || reqUser.username || saleData.cashierName || 'Cajero',
                                registerName: saleData.registerName || 'Caja Principal',
                                expectedStock: 0,
                                soldQuantity: kitEntry.itemQty,
                                overdraftAmount: kitEntry.itemQty,
                                resolved: false
                            }, { transaction: t }));
                        } catch (_) {}
                    }
                }
            }

            // 5A. INSERTAR MOVIMIENTOS KARDEX DEL CARRITO EN 1 SOLO BULK INSERT Y MARCAR updatedAt PARA DELTA SYNC
            if (stockMovementsBatch.length > 0) {
                if (typeof StockMovement.bulkCreate === 'function') {
                    await StockMovement.bulkCreate(stockMovementsBatch, { transaction: t });
                } else {
                    for (const mov of stockMovementsBatch) {
                        await StockMovement.create(mov, { transaction: t });
                    }
                }
                // Actualizar updatedAt en lote para que GET /products?since= detecte el cambio de stock al instante
                const touchedProductIds = [...new Set(stockMovementsBatch.map(m => m.productId).filter(Boolean))];
                if (touchedProductIds.length > 0 && typeof Product.update === 'function') {
                    await runInSavepoint('sp_touch_products_updated_at', () =>
                        Product.update(
                            { updatedAt: new Date() },
                            { where: { id: { [Op.in]: touchedProductIds } }, silent: true, transaction: t }
                        )
                    ).catch(() => {});
                }
            }

            // 5B. REGISTRAR SALIDA DE EFECTIVO EN CAJA SI HUBO AVANCE DE EFECTIVO (Avance BS)
            if (totalCashAdvanceBs > 0 && openShift) {
                await CashMovement.create({
                    id: `ADV-${clientTransactionId}`,
                    shiftId: openShift.id,
                    userId: String(userId),
                    userName: reqUser.name || reqUser.username || saleData.cashierName || 'Cajero',
                    companyId,
                    type: 'out',
                    category: 'CASH_ADVANCE',
                    amount: precision.round(totalCashAdvanceBs, 2),
                    currency: 'VES',
                    paymentMethodId: 'cash_bs',
                    reason: `Avance de Efectivo Bs entregado al cliente (Ticket #${dailyTicketNumber || clientTransactionId.slice(-6).toUpperCase()})`,
                    timestamp: now
                }, { transaction: t });
            }

            // 6. PROCESAR CRÉDITO / FIADO EN EL LEDGER
            if (creditTotal > 0) {
                let customer;
                if (customerId) {
                    customer = await Customer.findOne({
                        where: { id: String(customerId), ...companyCondition },
                        lock: sequelize.constructor.Transaction.LOCK.UPDATE,
                        transaction: t
                    });
                } else if (saleData.customerName) {
                    const likeOp = sequelize.getDialect() === 'postgres' ? Op.iLike : Op.like;
                    customer = await Customer.findOne({
                        where: { name: { [likeOp]: String(saleData.customerName).trim() }, ...companyCondition },
                        lock: sequelize.constructor.Transaction.LOCK.UPDATE,
                        transaction: t
                    });
                }

                if (!customer) {
                    throw new Error(`CREDIT_ERROR: Cliente no encontrado en la base de datos.`);
                }

                const normalizedCreditAction = String(supervisorApprovalRecord?.actionType || '').trim().toUpperCase();
                const hasVerifiedCreditOverride = Boolean(
                    options.bypassCreditLimit ||
                    (supervisorApprovalRecord && CREDIT_APPROVAL_ACTIONS.has(normalizedCreditAction))
                );

                // 🛡️ REGLA FINANCIERA: Bloqueo explícito por suspensión administrativa
                if (customer.isCreditBlocked && !hasVerifiedCreditOverride) {
                    throw new Error(`CREDIT_ERROR: El crédito del cliente "${customer.name}" se encuentra suspendido o bloqueado por administración.`);
                }

                // 🛡️ REGLA FINANCIERA: Verificación de facturas vencidas por días de mora (creditLimitDays)
                // Si el cliente tiene allowOverdueCredit === true (desbloqueado para facturar con deudas viejas), se omite el bloqueo por antigüedad.
                const creditLimitDays = Number(customer.creditLimitDays) || 0;
                if (creditLimitDays > 0 && Number(customer.creditBalance) > 0 && !customer.allowOverdueCredit && !hasVerifiedCreditOverride) {
                    // Conciliación FIFO exacta de cuentas por cobrar (idéntica a ReportService / Cobranzas):
                    const allCharges = await CreditHistory.findAll({
                        where: { customerId: customer.id, companyId, type: { [Op.in]: ['charge', 'debit'] } },
                        order: [['timestamp', 'ASC'], ['createdAt', 'ASC']],
                        transaction: t,
                        raw: true
                    });
                    const allPayments = await CreditHistory.findAll({
                        where: { customerId: customer.id, companyId, type: { [Op.in]: ['payment', 'credit'] } },
                        order: [['timestamp', 'ASC'], ['createdAt', 'ASC']],
                        transaction: t,
                        raw: true
                    });

                    let availablePayments = allPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
                    let oldestDate = null;

                    if (allCharges.length > 0) {
                        for (const ch of allCharges) {
                            const amt = Number(ch.amount) || 0;
                            if (availablePayments >= (amt - 0.005)) {
                                availablePayments = Math.max(0, availablePayments - amt);
                            } else {
                                oldestDate = ch.timestamp || ch.createdAt;
                                break;
                            }
                        }
                    }

                    // Fallback con ventas vivas a crédito si no se detectó fecha en CreditHistory
                    if (!oldestDate) {
                        const creditSales = await Sale.findAll({
                            where: {
                                customerId: customer.id,
                                companyId,
                                status: { [Op.ne]: 'cancelled' },
                                [Op.or]: [
                                    { paymentStatus: { [Op.in]: ['unpaid', 'partial', 'pending'] } },
                                    { paymentMethod: { [Op.in]: ['credit', 'fiado'] } }
                                ]
                            },
                            order: [['createdAt', 'DESC']],
                            transaction: t,
                            raw: true
                        });

                        let remainingToAllocate = Number(customer.creditBalance) || 0;
                        for (const sale of creditSales) {
                            if (remainingToAllocate <= 0.005) break;
                            const saleTotal = Number(sale.total) || 0;
                            const paid = Number(sale.amountPaid) || 0;
                            const remaining = Math.max(0, saleTotal - paid);
                            if (remaining > 0) {
                                remainingToAllocate = Math.max(0, remainingToAllocate - remaining);
                                oldestDate = sale.createdAt || sale.date;
                            }
                        }
                    }

                    if (oldestDate) {
                        const daysDiff = Math.floor((Date.now() - new Date(oldestDate).getTime()) / (1000 * 60 * 60 * 24));
                        if (daysDiff > creditLimitDays) {
                            throw new Error(`CREDIT_ERROR: El cliente "${customer.name}" posee deuda con ${daysDiff} días de vencimiento (Plazo concedido: ${creditLimitDays} días). Se requiere liquidar el saldo pendiente o autorización de un supervisor.`);
                        }
                    }
                }

                const creditLimit = Number(customer.creditLimit) || 0;
                const currentBalance = Number(customer.creditBalance) || 0;
                const available = precision.round(precision.subtract(creditLimit, currentBalance), 6);

                if (creditLimit <= 0 && !hasVerifiedCreditOverride) {
                    throw new Error(`CREDIT_ERROR: El cliente "${customer.name}" no tiene límite de crédito asignado.`);
                }
                if (creditTotal > available && !hasVerifiedCreditOverride) {
                    throw new Error(`CREDIT_ERROR: Crédito insuficiente para "${customer.name}". Disponible: ${available.toFixed(2)}`);
                }

                const roundedAmount = precision.round(creditTotal, 2);
                const newBalance = precision.round(precision.add([currentBalance, roundedAmount]), 2);

                // LEDGER FINANCIERO (VERDAD ABSOLUTA)
                await CreditHistory.create({
                    id: generateRobustId(),
                    userId,
                    companyId,
                    customerId: customer.id,
                    type: 'charge', // <-- CLASIFICACIÓN CONTABLE
                    amount: roundedAmount,
                    balanceAfter: newBalance,
                    description: `Factura #CAJA${saleRecordData.registerId}-${clientTransactionId.slice(-6).toUpperCase()}`,
                    paymentMethod: 'fiado',
                    saleId: clientTransactionId,
                    timestamp: now
                }, { transaction: t });

                // CACHÉ DE BALANCE
                customer.creditBalance = newBalance;
                await customer.save({ transaction: t });
            }

            // 7. PUNTOS DE LEALTAD
            if (customerId) {
                const loyaltyRate = Number(settings?.loyaltyPointsRate || saleData.loyaltyPointsRate || options.loyaltyPointsRate || 0.10);
                const pointsToAward = precision.round(precision.multiply(serverCalculatedTotal, loyaltyRate), 0);
                if (pointsToAward > 0) {
                    await Customer.increment('loyaltyPoints', {
                        by: pointsToAward,
                        where: { id: String(customerId), ...companyCondition },
                        transaction: t
                    });
                }
            }

            // 8. MARCAR COMO COMPLETED (ÉXITO TOTAL)
            await saleRecord.update({ status: 'completed' }, { transaction: t });
            // Consumir aprobación de supervisor de descuento (anti-replay atómico dentro de la transacción)
            if (supervisorApprovalRecord) {
                const [consumedCount] = await SupervisorApproval.update({
                    used: true,
                    usedAt: new Date(),
                    referenceId: saleRecord.id
                }, {
                    where: {
                        id: supervisorApprovalRecord.id,
                        companyId,
                        used: false
                    },
                    transaction: t
                });
                if (consumedCount !== 1) {
                    throw new Error('AUTH_REQUIRED: Esta aprobación de supervisor ya fue consumida en otra transacción.');
                }
            }

            // 8B. ENCOLAR EN OUTBOX PARA SINCRONIZACION NUBE (SUPABASE 24/7)
            try {
                const SupabaseSyncService = require('./SupabaseSyncService');
                const outboxPayload = {
                    id: String(saleRecord.id),
                    company_id: String(companyId || '2'),
                    sucursal_id: String(userBranchId || 'principal'),
                    numero_factura: String(saleData.documentNumber || saleData.invoiceNumber || saleRecord.id),
                    cliente_nombre: String(saleData.customerName || 'Consumidor Final'),
                    cashier_id: String(userId || ''),
                    cajero_nombre: String(reqUser.name || reqUser.username || saleData.cashierName || ''),
                    estado: String(saleRecord.status || 'completed'),
                    subtotal: Number(serverCalculatedSubtotal || saleRecord.subtotal || 0),
                    impuesto: Number(saleRecord.tax || saleData.tax || 0),
                    total: Number(serverCalculatedTotal || saleTotal || 0),
                    metodo_pago: String(saleData.paymentMethod || 'EFECTIVO'),
                    items_detalle: (items || []).map(it => ({
                        id: it.productId || it.id,
                        nombre: it.name,
                        cantidad: Number(it.quantity || 1),
                        precio: Number(it.price || 0),
                        total: Number(it.total || 0)
                    })),
                    fecha_hora: saleRecord.createdAt || new Date()
                };
                await SupabaseSyncService.queueEvent('ventas', saleRecord.id, 'INSERT', outboxPayload, t);
            } catch (syncErr) {
                console.warn('[SyncOutbox] Advertencia encolando venta:', syncErr.message);
            }

            // 8C. INTEGRACIÓN CONTABLE NIIF AUTOMÁTICA (SÍNCRONA Y ATÓMICA DENTRO DE LA TRANSACCIÓN)
            const AccountingEngineService = require('./AccountingEngineService');
            const saleForAccounting = typeof saleRecord.toJSON === 'function' ? saleRecord.toJSON() : { ...saleRecord };
            saleForAccounting.SaleItems = createdSaleItems;
            await AccountingEngineService.generateSaleEntry(saleForAccounting, companyId, t);

            // 9. COMMIT FINANCIERO FINAL
            await t.commit();
            cache.delPrefix(`catalog_full_${companyId}_`);
            cache.delPrefix('low_stock_');
            cache.delPrefix('ai_catalog_');
            cache.delPrefix('dashboard_summary_');
            cache.delPrefix('daily_count_');
            try {
                const DailyRollupService = require('./DailyRollupService');
                DailyRollupService.scheduleDayRefresh(companyId, saleDate);
            } catch (_) {}

            // 9B. Conciliación automática asíncrona (no bloquea ni revierte ventas en caja)
            try {
                const ReconcilerSyncService = require('./ReconcilerSyncService');
                ReconcilerSyncService.notifySaleCommitted({
                    saleRecord,
                    settledPayments,
                    exchangeRate,
                    companyId,
                    io: global.io || null
                });
            } catch (recErr) {
                console.warn('[ReconcilerSync] Aviso encolando venta:', recErr.message);
            }

            // Auditoría post-commit
            this._logAudit(reqUser, 'CREATE_SALE', `Venta completada: ${clientTransactionId}`, clientTransactionId, null, { total: serverCalculatedTotal }).catch(() => {});

            // Alertas y auditoría por desvío de precio o tasa en ventas sincronizadas offline (Política A3)
            if (isOfflineSync && (offlinePriceDrifts.length > 0 || offlineRateDrift)) {
                try {
                    const AlertService = require('./AlertService');
                    if (offlinePriceDrifts.length > 0) {
                        const driftSummary = offlinePriceDrifts.map(d => `${d.productName}: $${d.offlinePrice.toFixed(2)} vs $${d.officialPrice.toFixed(2)}`).join(', ');
                        const hasSevereDrop = offlinePriceDrifts.some(d => d.officialPrice > 0 && d.offlinePrice < d.officialPrice * 0.7);
                        this._logAudit(
                            reqUser,
                            'OFFLINE_PRICE_DRIFT',
                            `Desvío de precio aceptado en venta offline ${clientTransactionId}: ${driftSummary}`,
                            clientTransactionId,
                            { officialPrices: offlinePriceDrifts.map(d => ({ id: d.productId, price: d.officialPrice })) },
                            { offlinePrices: offlinePriceDrifts }
                        ).catch(() => {});
                        AlertService.triggerAlert({
                            type: 'financial_mismatch',
                            severity: hasSevereDrop ? 'high' : 'medium',
                            message: `Venta offline #${clientTransactionId.slice(-6)} con cambio de precio: ${driftSummary}`,
                            userId,
                            companyId,
                            metadata: { subtype: 'OFFLINE_PRICE_DRIFT', saleId: clientTransactionId, drifts: offlinePriceDrifts, saleDate }
                        }).catch(() => {});
                    }
                    if (offlineRateDrift) {
                        this._logAudit(
                            reqUser,
                            'OFFLINE_RATE_DRIFT',
                            `Tasa histórica offline (${offlineRateDrift.offlineRate}) aceptada vs vigente (${offlineRateDrift.officialRate}) en venta ${clientTransactionId}`,
                            clientTransactionId,
                            { officialRate: offlineRateDrift.officialRate },
                            offlineRateDrift
                        ).catch(() => {});
                        AlertService.triggerAlert({
                            type: 'financial_mismatch',
                            severity: offlineRateDrift.driftPercent > 15 ? 'high' : 'medium',
                            message: `Venta offline #${clientTransactionId.slice(-6)} registrada con tasa histórica Bs. ${offlineRateDrift.offlineRate.toFixed(2)} (vigente: Bs. ${offlineRateDrift.officialRate.toFixed(2)}, ${offlineRateDrift.driftPercent}%)`,
                            userId,
                            companyId,
                            metadata: { subtype: 'OFFLINE_RATE_DRIFT', saleId: clientTransactionId, ...offlineRateDrift, saleDate }
                        }).catch(() => {});
                    }
                } catch (driftAlertErr) {
                    console.warn('[SaleService] Error registrando alertas de drift offline:', driftAlertErr.message);
                }
            }

            // Propagar cambio de stock por LAN en tiempo real
            try {
                if (!options.suppressLanBroadcast && Array.isArray(items) && items.length > 0) {
                    const broadcastItems = items.map(it => {
                        const rawId = String(it.productId || it.id || '').trim();
                        const cleanId = rawId.replace(CLEAN_PRODUCT_ID_REGEX, '');
                        const isBulk = Boolean(it.isBulk || rawId.endsWith('__bulk'));
                        const isMidBulk = Boolean(it.isMidBulk || rawId.endsWith('__mid'));
                        const mult = Number(it.factorConversion) > 0
                            ? Number(it.factorConversion)
                            : (isBulk ? (Number(it.unitsPerBulk) || 1) : (isMidBulk ? (Number(it.unitsPerMidBulk) || 1) : 1));
                        const qty = precision.multiply(Number(it.quantity) || 1, mult);
                        return { productId: cleanId, quantity: qty, name: it.name };
                    }).filter(it => Boolean(it.productId));
                    if (broadcastItems.length > 0) {
                        const stockEventId = (saleRecord?.id || saleData?.transactionId)
                            ? `sale_stock_${saleRecord?.id || saleData?.transactionId}`
                            : `srv_stk_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
                        LANClusterService.broadcastLANEvent('lan_stock_update', {
                            eventId: stockEventId,
                            companyId: String(companyId || reqUser?.companyId || '2'),
                            items: broadcastItems,
                            sourceTerminalId: saleData.terminalId || null,
                            timestamp: Date.now()
                        });
                    }
                }
            } catch (lanErr) {}

            // INTEGRACIÓN SRI ECUADOR: Procesar comprobante electrónico asíncronamente
            const bizCountry = settings.businessInfo?.country || settings.country || '';
            if (bizCountry.toLowerCase() === 'ecuador') {
                try {
                    const SriService = require('./SriService');
                    SriService.processInvoice(saleRecord, settings).catch(sriErr => {
                        console.error('[SaleService] Error en procesamiento asíncrono SRI:', sriErr);
                    });
                } catch (sriReqErr) {
                    console.error('[SaleService] No se pudo instanciar SriService:', sriReqErr);
                }
            }

            // Ensamblar resultado directamente en memoria evitando un SELECT Sale + SaleItems redundante post-commit
            if (saleRecord) {
                saleRecord.SaleItems = createdSaleItems;
                if (typeof saleRecord.setDataValue === 'function') {
                    saleRecord.setDataValue('SaleItems', createdSaleItems);
                    saleRecord.setDataValue('dailyTicketNumber', dailyTicketNumber);
                    if (inventoryWarnings.length > 0) {
                        saleRecord.setDataValue('inventoryWarnings', inventoryWarnings);
                    }
                }
                return saleRecord;
            }

            const finalSale = await Sale.findOne({
                where: { id: clientTransactionId, companyId },
                include: [{ model: SaleItem, as: 'SaleItems' }]
            });
            if (finalSale && typeof finalSale.setDataValue === 'function') {
                finalSale.setDataValue('dailyTicketNumber', dailyTicketNumber);
                if (inventoryWarnings.length > 0) {
                    finalSale.setDataValue('inventoryWarnings', inventoryWarnings);
                }
            }

            return finalSale;

        } catch (error) {
            // ROLLBACK GARANTIZADO
            try { 
                if (t && !t.finished) await t.rollback(); 
            } catch(e) {}
            
            console.error(`[TX-ROLLBACK] Transacción fallida ${clientTransactionId}:`, error.message);
            throw error; // Propagar error al frontend
        }
    }

    /**
     * Payment Normalization (USD/VES/EUR/COP/USDT).
     * Delegado al módulo puro services/sales/salePaymentNormalizer.js (Zero-Trust).
     */
    _normalizePayments(saleData, saleTotal, exchangeRate, settings = {}) {
        return normalizeSalePayments(saleData, saleTotal, exchangeRate, settings);
    }

    async updateOrphanSaleCustomer(saleId, customerId, customerName, companyId = null) {
        const whereClause = { id: String(saleId) };
        if (companyId) whereClause.companyId = companyId;
        return await Sale.update(
            { 
                customerId: customerId ? String(customerId) : null, 
                customerName: customerName || 'Cliente Ocasional' 
            },
            { where: whereClause }
        );
    }

    async _getSettings(companyId) {
        let settings = cache.get('all_settings');
        if (!settings) {
            settings = await readJsonAsync(SETTINGS_FILE);
            cache.set('all_settings', settings, 3600);
        }
        return getUserSettings(settings, companyId);
    }

    async _logAudit(reqUser, action, description, entityId, oldVal, newVal) {
        try {
            await AuditLog.create({
                id: generateRobustId(),
                userId: reqUser.id,
                companyId: reqUser.companyId,
                action,
                description,
                entityId,
                oldValue: oldVal ? JSON.stringify(oldVal) : null,
                newValue: newVal ? JSON.stringify(newVal) : null,
                timestamp: new Date().toISOString()
            });
        } catch (e) { }
    }
}

module.exports = new SaleService();
