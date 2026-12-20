const os = require('os');
const { Op } = require('sequelize');
const { resolveRequestCompanyId } = require('../utils/tenantScope');

/**
 * Rutas de estado de sincronización y adopción inicial para dispositivos móviles / cajas secundarias.
 * Extraídas de index.js para reducir acoplamiento del bootstrap HTTP principal.
 */
function registerSyncAdoptionRoutes(app, deps = {}) {
    const {
        waitForDb,
        verifySyncOrToken,
        verifyLicense,
        resolveActiveCompanyId
    } = deps;

    app.get(['/api/sync/status', '/sync/status'], waitForDb, verifySyncOrToken, verifyLicense, async (req, res) => {
        try {
            const { Product, Sale, Customer } = require('../database/models');
            const companyId = await resolveActiveCompanyId(resolveRequestCompanyId(req));
            const prodCount = await Product.count({ where: { companyId } });
            const salesCount = await Sale.count({ where: { companyId } });
            const custCount = await Customer.count({ where: { companyId } });
            res.json({
                online: true,
                pc_name: os.hostname(),
                db_path: 'postgresql://americanpos',
                products_count: prodCount,
                sales_count: salesCount,
                customers_count: custCount,
                version: 'v3005',
                time: new Date().toISOString()
            });
        } catch (err) {
            res.json({ online: true, pc_name: os.hostname(), version: 'v3005', error: err.message });
        }
    });

    // Initial Adoption Sync for Mobile Devices (Requires terminal license and authorized sync/token)
    app.get(['/api/sync/initial-adoption', '/sync/initial-adoption'], waitForDb, verifySyncOrToken, verifyLicense, async (req, res) => {
        try {
            const { Product, Customer, Supplier, User, Branch, BranchStock, VarianteProducto, ProductPresentation, Sale, SaleItem } = require('../database/models');
            const { SETTINGS_FILE } = require('../config/paths');
            const { readJsonAsync } = require('../utils/helpers');
            const { isVenezuelaCountry, getRegionConfig, buildPublicRegionMetadata } = require('../constants/regionPresets');
            const { isSupervisorOrAboveRole } = require('../constants/roles');
            const cacheService = require('../utils/cacheService');

            const userRole = String(req.user?.role || '').toLowerCase();
            const allowExplicitCompany = userRole === 'superadmin';
            const requestedCompanyId = allowExplicitCompany
                ? (req.query.companyId || req.headers['x-company-id'] || req.user?.companyId)
                : req.user?.companyId;
            const companyId = await resolveActiveCompanyId(requestedCompanyId);
            const rawBranchCandidate = req.query.branchId || req.headers['x-branch-id'] || req.user?.activeBranchId || req.user?.branchId || null;
            const scopedBranchId = rawBranchCandidate && !['1', 'null', 'undefined', 'all', 'default'].includes(String(rawBranchCandidate).trim())
                ? String(rawBranchCandidate).trim()
                : null;
            const canViewCosts = userRole === 'superadmin' || userRole === 'admin' || userRole === 'owner' || userRole === 'dueño' || req.user?.permissions?.canViewCosts === true;
            const baseProductAttributes = [
                'id', 'name', 'price', 'stockQuantity', 'stock', 'stockUnits', 'category', 'barcode', 'sku', 'brand', 'location', 'specs', 'imageUri',
                'minStock', 'priceBs', 'allowNegative', 'isSoldByWeight', 'isFractional', 'stockUnit', 'taxStatus',
                'bulkUnitName', 'unitsPerBulk', 'bulkPrice', 'bulkPriceBs', 'bulkBarcode',
                'midBulkUnitName', 'unitsPerMidBulk', 'midBulkPrice', 'midBulkPriceBs', 'midBulkBarcode',
                'es_controlado', 'principio_activo', 'batchNumber', 'expirationDate'
            ];
            const productAttributes = canViewCosts
                ? [...baseProductAttributes, 'cost', 'bulkCost', 'midBulkCost']
                : baseProductAttributes;

            const canViewSuppliers = isSupervisorOrAboveRole(userRole) ||
                req.user?.permissions?.canManageSuppliers === true ||
                req.user?.permissions?.canManagePurchases === true ||
                req.user?.permissions?.canManageInventory === true;
            const isSyncNodeActor = Boolean(req.user?.isSyncNode);
            const canViewAllSales = !isSyncNodeActor && (
                isSupervisorOrAboveRole(userRole) ||
                req.user?.permissions?.canViewSalesHistory === true
            );
            const canAdoptRecentSales = !isSyncNodeActor && Boolean(canViewAllSales || req.user?.id);
            const recentSalesWhere = {
                companyId: (companyId === '2' || companyId === 'default')
                    ? { [Op.or]: ['2', 'default', null] }
                    : companyId,
                ...(!canViewAllSales && req.user?.id ? { userId: req.user.id } : {})
            };

            const loadSettingsCached = async () => {
                let cached = cacheService.get('all_settings');
                if (!cached) {
                    cached = await readJsonAsync(SETTINGS_FILE).catch(() => ({}));
                    cacheService.set('all_settings', cached || {}, 3600);
                }
                return cached || {};
            };

            // Fast-Path Sin Producto Cartesiano ORM: consultas planas (raw: true) en paralelo + ensamblado O(N)
            const [rawProducts, customers, suppliers, cashiers, rawSettings, rawRecentSales, rawBranches] = await Promise.all([
                Product.findAll({
                    where: { status: 'active', companyId },
                    attributes: productAttributes,
                    order: [['name', 'ASC']],
                    raw: true
                }),
                Customer.findAll({
                    where: { isActive: true, companyId },
                    raw: true
                }),
                canViewSuppliers
                    ? Supplier.findAll({
                        where: { isActive: true, companyId },
                        raw: true
                    })
                    : Promise.resolve([]),
                User.findAll({
                    where: {
                        status: 'active',
                        companyId,
                        role: { [Op.ne]: 'superadmin' }
                    },
                    attributes: ['id', 'username', 'name', 'role', 'avatarColor', 'companyId', 'defaultCurrency'],
                    raw: true
                }),
                loadSettingsCached(),
                canAdoptRecentSales
                    ? Sale.findAll({
                        where: recentSalesWhere,
                        attributes: [
                            'id', 'date', 'total', 'subtotal', 'tax', 'discount', 'igtfAmount',
                            'paymentMethod', 'paymentMethods', 'customerId', 'customerName',
                            'userId', 'companyId', 'branchId', 'timestamp', 'status',
                            'exchangeRate', 'documentType', 'paymentStatus', 'registerId',
                            'registerName', 'receivedAmount', 'changeAmount', 'changeBreakdown',
                            'documentNumber', 'offlineDocumentNumber', 'cashierName', 'createdAt'
                        ],
                        order: [['date', 'DESC']],
                        limit: 100,
                        raw: true
                    }).catch(() => [])
                    : Promise.resolve([]),
                Branch.findAll({
                    where: { companyId },
                    attributes: ['id', 'name', 'isMain', 'isActive'],
                    raw: true
                }).catch(() => [])
            ]);

            let sales = Array.isArray(rawRecentSales) ? rawRecentSales : [];
            if (sales.length > 0) {
                const saleIds = sales.map((s) => s.id).filter(Boolean);
                const saleItemAttrs = [
                    'id', 'saleId', 'productId', 'name', 'quantity', 'price', 'subtotal',
                    'factorConversion', 'isBulk', 'unitsPerBulk', 'isMidBulk', 'unitsPerMidBulk',
                    ...(canViewCosts ? ['cost'] : [])
                ];
                const saleItemsRaw = await SaleItem.findAll({
                    where: { saleId: { [Op.in]: saleIds } },
                    attributes: saleItemAttrs,
                    raw: true
                }).catch(() => []);
                const itemsBySale = new Map();
                for (const item of (saleItemsRaw || [])) {
                    const sid = String(item.saleId);
                    let arr = itemsBySale.get(sid);
                    if (!arr) { arr = []; itemsBySale.set(sid, arr); }
                    arr.push(item);
                }
                sales = sales.map((s) => {
                    const sid = String(s.id);
                    const saleItems = itemsBySale.get(sid) || [];
                    const totalNum = parseFloat(s.total) || 0;
                    const rateNum = parseFloat(s.exchangeRate) || 1;
                    const isoDate = s.date || s.createdAt || s.timestamp || null;
                    return {
                        ...s,
                        id: sid,
                        invoiceNumber: s.documentNumber || s.offlineDocumentNumber || sid,
                        total: totalNum,
                        totalUSD: totalNum,
                        totalBS: Number((totalNum * rateNum).toFixed(2)),
                        date: isoDate,
                        created_at: isoDate,
                        createdAt: s.createdAt || isoDate,
                        status: s.status || 'synced',
                        isOffline: false,
                        SaleItems: saleItems,
                        items: saleItems
                    };
                });
            }

            const products = Array.isArray(rawProducts) ? rawProducts : [];
            if (products.length > 0) {
                const productIds = products.map((p) => p.id).filter(Boolean);
                const [bsRaw, varRaw, presRaw] = await Promise.all([
                    BranchStock.findAll({
                        where: { productId: { [Op.in]: productIds } },
                        attributes: ['productId', 'quantity', 'branchId'],
                        raw: true
                    }).catch(() => []),
                    VarianteProducto.findAll({
                        where: { producto_id: { [Op.in]: productIds } },
                        raw: true
                    }).catch(() => []),
                    ProductPresentation.findAll({
                        where: { productId: { [Op.in]: productIds } },
                        raw: true
                    }).catch(() => [])
                ]);

                const bsMap = new Map();
                for (const bs of (bsRaw || [])) {
                    const k = String(bs.productId);
                    let arr = bsMap.get(k);
                    if (!arr) { arr = []; bsMap.set(k, arr); }
                    arr.push({ quantity: bs.quantity, branchId: bs.branchId });
                }
                const varMap = new Map();
                for (const v of (varRaw || [])) {
                    const k = String(v.producto_id);
                    let arr = varMap.get(k);
                    if (!arr) { arr = []; varMap.set(k, arr); }
                    arr.push(v);
                }
                const presMap = new Map();
                for (const pr of (presRaw || [])) {
                    const k = String(pr.productId);
                    let arr = presMap.get(k);
                    if (!arr) { arr = []; presMap.set(k, arr); }
                    arr.push(pr);
                }

                for (const plain of products) {
                    const pid = String(plain.id);
                    plain.BranchStocks = (bsMap.get(pid) || []).map((bs) => ({ ...bs, quantity: Number(bs.quantity) || 0 }));
                    plain.Variantes = (varMap.get(pid) || []).map((v) => {
                        if (canViewCosts) return v;
                        const { cost: _vc, costo: _vco, precio_costo: _vpc, ...safeV } = v;
                        return safeV;
                    });
                    plain.Presentations = (presMap.get(pid) || []).map((pr) => {
                        const basePr = {
                            ...pr,
                            factorConversion: Number(pr.factorConversion) || 1,
                            price: Number(pr.price) || 0
                        };
                        if (canViewCosts) {
                            if (pr.cost !== undefined && pr.cost !== null) basePr.cost = Number(pr.cost) || 0;
                        } else {
                            delete basePr.cost;
                        }
                        return basePr;
                    });
                    // Normalizar columnas DECIMAL(20,6) devueltas como string por PG16 cuando raw: true
                    for (const numField of ['price', 'priceBs', 'minStock', 'unitsPerBulk', 'bulkPrice', 'bulkPriceBs', 'unitsPerMidBulk', 'midBulkPrice', 'midBulkPriceBs', 'cost', 'bulkCost', 'midBulkCost', 'stockUnits']) {
                        if (plain[numField] !== undefined && plain[numField] !== null && plain[numField] !== '') {
                            const parsedNum = Number(plain[numField]);
                            if (Number.isFinite(parsedNum)) plain[numField] = parsedNum;
                        }
                    }

                    if (plain.BranchStocks.length > 0) {
                        if (scopedBranchId) {
                            const branchRow = plain.BranchStocks.find((s) => String(s.branchId) === scopedBranchId);
                            const branchVal = Number(branchRow ? branchRow.quantity : 0);
                            plain.stockQuantity = branchVal;
                            plain.stock = branchVal;
                        } else {
                            const total = plain.BranchStocks.reduce((sum, s) => sum + (Number(s.quantity) || 0), 0);
                            plain.stockQuantity = total;
                            plain.stock = total;
                        }
                    } else {
                        const val = Number(plain.stockQuantity || plain.stock || 0);
                        plain.stockQuantity = val;
                        plain.stock = val;
                    }
                    if (String(plain.category || '').trim().toLowerCase() === 'servicios') {
                        plain.isService = true;
                        plain.isSoldByWeight = false;
                        plain.isFractional = false;
                        plain.stockUnit = 'un';
                        plain.allowNegative = true;
                        plain.stockQuantity = 0;
                        plain.stock = 0;
                        plain.minStock = 0;
                    }
                }
            }

            let settings = {};
            try {
                const companySettings = (rawSettings[companyId] && typeof rawSettings[companyId] === 'object')
                    ? { ...rawSettings[companyId] }
                    : {};
                delete companySettings.jwtSecret;
                delete companySettings.emailPassword;
                delete companySettings.adminPin;
                delete companySettings.licenseKey;
                delete companySettings.dbPassword;

                const bInfo = (companySettings.businessInfo && typeof companySettings.businessInfo === 'object')
                    ? { ...companySettings.businessInfo }
                    : {};
                const country = bInfo.country || '';
                const isVenezuela = isVenezuelaCountry(country);
                const regionCfg = getRegionConfig(country);
                const regionMeta = buildPublicRegionMetadata(country);
                const storedTaxCfg = companySettings.taxConfig || {};
                const ivaEnabledVal = storedTaxCfg.ivaEnabled !== undefined
                    ? Boolean(storedTaxCfg.ivaEnabled)
                    : (companySettings.ivaEnabled !== false);
                const ivaRateVal = Number(storedTaxCfg.ivaRate ?? companySettings.ivaRate ?? regionCfg.taxConfig.ivaRate) || 0;
                const igtfEnabledVal = isVenezuela
                    ? (storedTaxCfg.igtfEnabled !== undefined ? Boolean(storedTaxCfg.igtfEnabled) : Boolean(companySettings.igtfEnabled))
                    : false;
                const igtfRateVal = isVenezuela
                    ? (Number(storedTaxCfg.igtfRate ?? companySettings.igtfRate ?? 3) || 0)
                    : 0;
                const normalizedTaxConfig = {
                    ...storedTaxCfg,
                    ivaEnabled: ivaEnabledVal,
                    ivaRate: ivaRateVal,
                    igtfEnabled: igtfEnabledVal,
                    igtfRate: igtfRateVal,
                    taxLabel: storedTaxCfg.taxLabel || regionMeta.taxLabel
                };
                const euroRateVal = isVenezuela ? (Number(companySettings.euroRate) || 0) : (regionMeta.currencyCode === 'EUR' ? 1.0 : 0);
                const binanceRateVal = Number(companySettings.binanceRate) || 0;
                const binanceIgtfEnabledVal = Boolean(companySettings.binanceIgtfEnabled ?? bInfo.binanceIgtfEnabled ?? false);
                const exchangeRateVal = Number(companySettings.exchangeRate) || 1.0;

                const enrichedBusiness = {
                    ...bInfo,
                    country: bInfo.country || regionMeta.id,
                    regionConfig: regionMeta,
                    currencyCode: regionMeta.currencyCode,
                    currencySymbol: regionMeta.currencySymbol,
                    taxLabel: regionMeta.taxLabel,
                    taxAuthority: regionMeta.taxAuthority,
                    taxConfig: normalizedTaxConfig,
                    ivaEnabled: ivaEnabledVal,
                    ivaRate: ivaRateVal,
                    igtfEnabled: igtfEnabledVal,
                    igtfRate: igtfRateVal,
                    euroRate: euroRateVal,
                    binanceRate: binanceRateVal,
                    binanceIgtfEnabled: binanceIgtfEnabledVal
                };

                settings = {
                    companyId,
                    business: enrichedBusiness,
                    businessInfo: enrichedBusiness,
                    country: enrichedBusiness.country,
                    exchangeRate: exchangeRateVal,
                    rate: exchangeRateVal,
                    euroRate: euroRateVal,
                    binanceRate: binanceRateVal,
                    taxConfig: normalizedTaxConfig,
                    taxes: normalizedTaxConfig,
                    igtfEnabled: igtfEnabledVal,
                    igtfRate: igtfRateVal,
                    ivaEnabled: ivaEnabledVal,
                    ivaRate: ivaRateVal,
                    binanceIgtfEnabled: binanceIgtfEnabledVal,
                    paymentMethods: companySettings.paymentMethods || []
                };
            } catch (e) {}

            res.json({
                success: true,
                companyId,
                pc_name: os.hostname(),
                timestamp: new Date().toISOString(),
                products,
                customers,
                suppliers,
                cashiers,
                sales,
                settings,
                branches: Array.isArray(rawBranches) ? rawBranches : []
            });
        } catch (err) {
            console.error('[Sync] Error in initial-adoption route:', err);
            res.status(500).json({ error: err.message });
        }
    });
}

module.exports = { registerSyncAdoptionRoutes };
