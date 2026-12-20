const express = require('express');
const router = express.Router();
const { Quotation, Product, Customer } = require('../database/models');
const { generateRobustId } = require('../utils/helpers');
const { requirePermission } = require('../middleware/auth');
const { idempotencyMiddleware } = require('../middleware/idempotency');
const { isSupervisorOrAboveRole } = require('../constants/roles');
const validate = require('../middleware/validate');
const { createQuotationSchema, updateQuotationSchema, convertQuotationSchema } = require('../schemas/miscRoutesSchema');
const precision = require('../utils/precision');

async function generateNextQuotationNumber(companyId) {
    try {
        const existing = await Quotation.findAll({
            where: { companyId },
            attributes: ['quotationNumber'],
            raw: true
        });
        let maxNum = 0;
        for (const row of (existing || [])) {
            const m = String(row?.quotationNumber || '').match(/(\d+)$/);
            if (m) {
                const n = parseInt(m[1], 10);
                if (Number.isFinite(n) && n > maxNum) maxNum = n;
            }
        }
        return `COT-${String(maxNum + 1).padStart(6, '0')}`;
    } catch (_) {
        return `COT-${String(Date.now()).slice(-6)}`;
    }
}

function decorateQuotationExpiration(rawQuote) {
    const q = typeof rawQuote?.toJSON === 'function' ? rawQuote.toJSON() : { ...rawQuote };
    const expiryRef = q.validUntil || q.expiresAt;
    if (expiryRef && (!q.status || q.status === 'pending' || q.status === 'sent')) {
        const parsed = new Date(expiryRef);
        if (!Number.isNaN(parsed.getTime()) && parsed.getTime() < Date.now()) {
            q.isExpired = true;
            q.effectiveStatus = 'expired';
            return q;
        }
    }
    q.isExpired = q.status === 'expired';
    q.effectiveStatus = q.status || 'pending';
    return q;
}

async function sanitizeCustomerId(customerId, companyId, customerName) {
    if (customerId && customerId !== '') {
        const customerExists = await Customer.findOne({
            where: { id: String(customerId), companyId }
        });
        if (!customerExists) {
            if (customerName) {
                const matchedCustomer = await Customer.findOne({
                    where: { name: customerName, companyId }
                });
                if (matchedCustomer) {
                    return matchedCustomer.id;
                }
            }
            return null;
        }
        return String(customerId);
    }
    return null;
}

// GET all quotations
router.get('/', requirePermission(['canAccessPOS', 'canManageQuotations', 'canViewSalesHistory']), async (req, res) => {
    try {
        const whereClause = { companyId: req.user.companyId };
        
        // Aislar datos para cualquier rol por debajo de supervisión
        if (!isSupervisorOrAboveRole(req.user.role)) {
            whereClause.userId = req.user.id;
        }

        const quotes = await Quotation.findAll({
            where: whereClause,
            order: [['date', 'DESC']]
        });
        res.json(quotes.map(decorateQuotationExpiration));
    } catch (error) {
        console.error('Get quotations error:', error);
        res.status(500).json({ error: 'Error al obtener cotizaciones' });
    }
});

const ALLOWED_QUOTATION_FIELDS = [
    'quotationNumber', 'customerId', 'customerName', 'customerPhone', 'customerEmail', 'customerDocument',
    'projectName', 'items', 'subtotal', 'tax', 'discount', 'total', 'exchangeRate', 'currency',
    'notes', 'validUntil', 'expiresAt', 'status', 'branchId', 'paymentTerms', 'date', 'convertedSaleId'
];
const pickQuotationFields = (raw = {}) => {
    const out = {};
    for (const key of ALLOWED_QUOTATION_FIELDS) {
        if (raw[key] !== undefined) out[key] = raw[key];
    }
    return out;
};
const buildQuotationOwnerScope = (req, id = null) => {
    const where = { companyId: req.user.companyId };
    if (id !== null) where.id = id;
    const role = String(req.user?.role || '').toLowerCase();
    if (!['admin', 'superadmin', 'owner', 'dueño', 'dueno', 'supervisor', 'gerente'].includes(role)) {
        where.userId = req.user.id;
    }
    return where;
};

// GET quotation by ID
router.get('/:id', requirePermission(['canAccessPOS', 'canManageQuotations', 'canViewSalesHistory']), async (req, res) => {
    try {
        const quote = await Quotation.findOne({
            where: buildQuotationOwnerScope(req, req.params.id)
        });
        if (!quote) return res.status(404).json({ error: 'Cotización no encontrada' });
        res.json(decorateQuotationExpiration(quote));
    } catch (error) {
        console.error('Get quotation error:', error);
        res.status(500).json({ error: 'Error al obtener cotización' });
    }
});

// POST Create Quotation
router.post('/', requirePermission(['canAccessPOS', 'canManageQuotations']), validate(createQuotationSchema), idempotencyMiddleware, async (req, res) => {
    try {
        const safeFields = pickQuotationFields(req.body || {});
        const customerId = await sanitizeCustomerId(safeFields.customerId, req.user.companyId, safeFields.customerName);
        const quotationNumber = safeFields.quotationNumber || await generateNextQuotationNumber(req.user.companyId);
        const normalizedValidUntil = safeFields.validUntil || safeFields.expiresAt || new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
        const quoteData = {
            ...safeFields,
            id: req.body?.id ? String(req.body.id) : generateRobustId(),
            quotationNumber,
            customerId,
            userId: req.user.id,
            companyId: req.user.companyId,
            branchId: safeFields.branchId || req.user.activeBranchId || null,
            date: safeFields.date || new Date().toISOString(),
            validUntil: normalizedValidUntil,
            expiresAt: normalizedValidUntil,
            subtotal: Number(safeFields.subtotal ?? safeFields.total ?? 0) || 0,
            tax: Number(safeFields.tax ?? 0) || 0,
            discount: Number(safeFields.discount ?? 0) || 0,
            total: Number(safeFields.total ?? 0) || 0,
            currency: safeFields.currency || 'USD',
            status: safeFields.status || 'pending'
        };
        const newQuote = await Quotation.create(quoteData);
        res.status(201).json(decorateQuotationExpiration(newQuote));
    } catch (error) {
        console.error('Create quotation error:', error);
        res.status(500).json({ error: 'Error al crear cotización' });
    }
});

// PUT Update Quotation
router.put('/:id', requirePermission(['canAccessPOS', 'canManageQuotations']), validate(updateQuotationSchema), async (req, res) => {
    try {
        const updateData = pickQuotationFields(req.body || {});
        if (updateData.customerId !== undefined) {
            updateData.customerId = await sanitizeCustomerId(updateData.customerId, req.user.companyId, updateData.customerName);
        }
        const [updated] = await Quotation.update(updateData, {
            where: buildQuotationOwnerScope(req, req.params.id)
        });
        if (updated) {
            const refreshed = await Quotation.findOne({ where: buildQuotationOwnerScope(req, req.params.id) });
            res.json({ message: 'Cotización actualizada', quotation: refreshed ? decorateQuotationExpiration(refreshed) : null });
        } else {
            res.status(404).json({ message: 'Cotización no encontrada' });
        }
    } catch (error) {
        console.error('Update quotation error:', error);
        res.status(500).json({ error: 'Error al actualizar cotización' });
    }
});

// POST Convert / Revalidate Quotation for POS billing
router.post('/:id/convert', requirePermission(['canAccessPOS', 'canManageQuotations']), validate(convertQuotationSchema), async (req, res) => {
    try {
        const quote = await Quotation.findOne({
            where: buildQuotationOwnerScope(req, req.params.id)
        });
        if (!quote) return res.status(404).json({ error: 'Cotización no encontrada' });

        const { recalculatePrices = false, convertedSaleId = null } = req.body || {};
        if (convertedSaleId) {
            if (quote.status === 'converted' && quote.convertedSaleId && String(quote.convertedSaleId) !== String(convertedSaleId)) {
                return res.status(409).json({
                    error: 'Esta cotización ya fue convertida a venta previamente.',
                    convertedSaleId: quote.convertedSaleId
                });
            }
            await quote.update({ status: 'converted', convertedSaleId: String(convertedSaleId) });
            return res.json({
                success: true,
                quotation: decorateQuotationExpiration(quote)
            });
        }
        if (quote.status === 'converted') {
            return res.status(409).json({
                error: 'Esta cotización ya fue convertida a venta previamente.',
                convertedSaleId: quote.convertedSaleId || null
            });
        }

        const rawItems = Array.isArray(quote.items) ? quote.items : [];
        const productIds = [...new Set(rawItems.map((it) => String(it.productId || it.id || '').replace(/__(?:bulk|mid|pres_.*|wpres_.*|srv_.*)$/, '')).filter(Boolean))];
        const dbProducts = productIds.length > 0
            ? await Product.findAll({ where: { id: productIds, companyId: req.user.companyId } })
            : [];
        const prodMap = new Map(dbProducts.map((p) => [String(p.id), p]));

        const priceChanges = [];
        const stockWarnings = [];
        const preparedItems = rawItems.map((it) => {
            const cleanId = String(it.productId || it.id || '').replace(/__(?:bulk|mid|pres_.*|wpres_.*|srv_.*)$/, '');
            const dbProd = prodMap.get(cleanId);
            const quotedPrice = Number(it.price) || 0;
            const factor = Number(it.factorConversion) > 0 ? Number(it.factorConversion) : (it.isBulk ? (Number(dbProd?.unitsPerBulk) || 1) : 1);
            const neededStock = precision.multiply(Number(it.quantity) || 1, factor);
            let currentPrice = quotedPrice;

            if (dbProd) {
                const basePrice = Number(dbProd.price) || 0;
                currentPrice = it.isBulk && Number(dbProd.bulkPrice) > 0
                    ? Number(dbProd.bulkPrice)
                    : (factor !== 1 && !it.isBulk ? precision.multiply(basePrice, factor) : basePrice);
                if (Math.abs(currentPrice - quotedPrice) > 0.01) {
                    priceChanges.push({
                        productId: cleanId,
                        name: dbProd.name || it.name,
                        quotedPrice,
                        currentPrice
                    });
                }
                const avail = Number(dbProd.stockQuantity ?? dbProd.stock ?? 0);
                const isSrv = String(dbProd.category || '').trim().toLowerCase() === 'servicios';
                if (!isSrv && !dbProd.allowNegative && avail < neededStock) {
                    stockWarnings.push({
                        productId: cleanId,
                        name: dbProd.name || it.name,
                        required: neededStock,
                        available: avail,
                        stockUnit: dbProd.stockUnit || 'und'
                    });
                }
            }

            return {
                ...it,
                stockUnit: it.stockUnit || dbProd?.stockUnit || 'und',
                price: recalculatePrices ? currentPrice : quotedPrice
            };
        });

        return res.json({
            success: true,
            quotation: decorateQuotationExpiration(quote),
            items: preparedItems,
            priceChanges,
            stockWarnings
        });
    } catch (error) {
        console.error('Convert quotation error:', error);
        res.status(500).json({ error: 'Error al validar/convertir cotización' });
    }
});

// DELETE Quotation
router.delete('/:id', requirePermission(['canAccessPOS', 'canManageQuotations']), async (req, res) => {
    try {
        const deleted = await Quotation.destroy({
            where: buildQuotationOwnerScope(req, req.params.id)
        });
        if (deleted) {
            res.json({ message: 'Cotización eliminada' });
        } else {
            res.status(404).json({ message: 'Cotización no encontrada' });
        }
    } catch (error) {
        console.error('Delete quotation error:', error);
        res.status(500).json({ error: 'Error al eliminar cotización' });
    }
});

module.exports = router;
