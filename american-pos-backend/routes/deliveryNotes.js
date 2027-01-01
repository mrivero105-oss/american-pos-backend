const express = require('express');
const router = express.Router();
const { Sale, SaleItem, Product, Customer, StockMovement, BranchStock, CashShift, CashMovement, CreditHistory } = require('../database/models');
const { sequelize } = require('../database/connection');
const { Op } = require('sequelize');
const { generateRobustId, readJsonAsync, getUserSettings } = require('../utils/helpers');
const { SETTINGS_FILE } = require('../config/paths');
const precision = require('../utils/precision');
const AccountingEngineService = require('../services/AccountingEngineService');
const { requirePermission } = require('../middleware/auth');
const validate = require('../middleware/validate');
const {
    createDeliveryNoteSchema,
    convertDeliveryNoteSchema
} = require('../schemas/deliveryNotesSchema');

router.use(requirePermission(['canViewSalesHistory', 'canAccessPOS']));

// GET all delivery notes (Albaranes)
router.get('/', async (req, res) => {
    try {
        const whereClause = {
            companyId: req.user.companyId,
            documentType: 'nota_entrega',
            status: { [Op.ne]: 'cancelled' }
        };

        if (req.user.role === 'user') {
            whereClause.userId = req.user.id;
        }

        const deliveryNotes = await Sale.findAll({
            where: whereClause,
            order: [['date', 'DESC']],
            include: [{ model: SaleItem, as: 'SaleItems' }]
        });
        res.json(deliveryNotes);
    } catch (error) {
        console.error('Get delivery notes error:', error);
        res.status(500).json({ error: 'Error al obtener albaranes: ' + error.message });
    }
});

// GET delivery note by ID
router.get('/:id', async (req, res) => {
    try {
        const note = await Sale.findOne({
            where: {
                id: req.params.id,
                companyId: req.user.companyId,
                documentType: 'nota_entrega'
            },
            include: [{ model: SaleItem, as: 'SaleItems' }]
        });

        if (!note) {
            return res.status(404).json({ error: 'Albarán no encontrado' });
        }

        res.json(note);
    } catch (error) {
        console.error('Get delivery note by ID error:', error);
        res.status(500).json({ error: 'Error al obtener el albarán: ' + error.message });
    }
});

// POST Create Delivery Note (Albarán)
// Similar to sale, but documentType is fixed to 'nota_entrega'
router.post('/', requirePermission('canAccessPOS'), validate(createDeliveryNoteSchema), async (req, res) => {
    const t = await sequelize.transaction();
    try {
        const { items } = req.body;
        const noteId = generateRobustId();
        const now = new Date().toISOString();

        const allSettings = (await readJsonAsync(SETTINGS_FILE));
        const userSettings = getUserSettings(allSettings, req.user.companyId);
        const currentExchangeRate = userSettings.exchangeRate || 1.0;
        const activeBranchId = req.user.activeBranchId;

        // Zero-Trust: cargar y bloquear productos en orden determinístico antes de persistir el albarán
        const prodIds = [...new Set((items || []).map(it => it.productId || it.id).filter(Boolean))].sort();
        const productsById = new Map();
        if (prodIds.length > 0) {
            const lockedProducts = await Product.findAll({
                where: { id: prodIds, companyId: req.user.companyId },
                order: [['id', 'ASC']],
                transaction: t,
                lock: t.LOCK ? t.LOCK.UPDATE : undefined
            });
            for (const p of lockedProducts) {
                productsById.set(String(p.id), p);
            }
        }

        const isAdminOrSupervisor = Boolean(
            req.user?.isSuperAdmin ||
            ['admin', 'superadmin', 'owner', 'dueño', 'dueno', 'supervisor', 'gerente', 'manager'].includes(String(req.user?.role || '').toLowerCase())
        );

        let computedSubtotal = 0;
        let computedTax = 0;
        const validatedItems = [];
        const taxRate = Number(userSettings?.taxRate ?? userSettings?.defaultTaxRate ?? 16) || 0;
        const ivaEnabled = userSettings?.ivaEnabled !== false && taxRate > 0;

        for (const item of (items || [])) {
            const pId = item.productId || item.id;
            const qty = Number(item.quantity) || 0;
            if (qty <= 0) {
                await t.rollback();
                return res.status(400).json({ error: 'Cantidad inválida en renglón de albarán.' });
            }
            const factor = Number(item.factorConversion) > 0 ? Number(item.factorConversion) : 1;
            const itemQty = precision.round(qty * factor, 6);
            const product = pId ? productsById.get(String(pId)) : null;

            if (product) {
                const currentProdStock = Number(product.stockQuantity || product.stock || 0);
                if (!product.allowNegative && currentProdStock < itemQty) {
                    await t.rollback();
                    return res.status(409).json({
                        error: `Stock insuficiente para "${product.name}". Disponible: ${currentProdStock}, Requerido: ${itemQty}`
                    });
                }
            }

            const basePrice = product ? Number(product.price || 0) : 0;
            const clientPrice = Number(item.price) || 0;
            const unitPrice = product
                ? ((isAdminOrSupervisor && clientPrice > 0) ? clientPrice : precision.round(basePrice * factor, 4))
                : (isAdminOrSupervisor ? clientPrice : 0);
            const lineSub = precision.round(precision.multiply(unitPrice, qty), 2);
            const isExempt = product ? String(product.taxStatus || '').toLowerCase() === 'exento' : false;
            const lineTax = (ivaEnabled && !isExempt) ? precision.round(precision.multiply(lineSub, taxRate / 100), 2) : 0;
            computedSubtotal = precision.round(precision.add([computedSubtotal, lineSub]), 2);
            computedTax = precision.round(precision.add([computedTax, lineTax]), 2);

            validatedItems.push({
                ...item,
                pId,
                product,
                qty,
                factor,
                itemQty,
                unitPrice,
                lineSub
            });
        }

        const serverTotal = precision.round(precision.add([computedSubtotal, computedTax]), 2);
        const noteData = {
            ...req.body,
            id: noteId,
            userId: req.user.id,
            companyId: req.user.companyId,
            date: now,
            timestamp: now,
            createdAt: now,
            updatedAt: now,
            customerName: req.body.customerName || (req.body.customer ? req.body.customer.name : 'Cliente Ocasional'),
            exchangeRate: currentExchangeRate,
            documentType: 'nota_entrega',
            status: 'pending',
            total: serverTotal,
            subtotal: computedSubtotal,
            tax: computedTax
        };

        // Sanitize
        const { data: sanitizedArray } = await require('../utils/helpers').sanitizeForModel(Sale, [noteData], t);
        const finalNoteData = sanitizedArray[0];
        if (finalNoteData.items) delete finalNoteData.items;

        const newNote = await Sale.create(finalNoteData, { transaction: t });

        // Stock Deduction (An albarán confirms delivery, so it SHOULD deduct stock)
        for (const v of validatedItems) {
            if (!v.pId || !v.product) continue;
            const { product, pId, itemQty } = v;
            const currentProdStock = Number(product.stockQuantity || product.stock || 0);
            const newProdStock = precision.round(precision.subtract(currentProdStock, itemQty), 6);
            await product.update({ stockQuantity: String(newProdStock), stock: newProdStock }, { transaction: t });

            // Descontar inventario específico de sucursal
            if (activeBranchId) {
                let [branchStock] = await BranchStock.findOrCreate({
                    where: { productId: pId, branchId: activeBranchId, companyId: req.user.companyId },
                    defaults: { quantity: 0 },
                    lock: t.LOCK ? t.LOCK.UPDATE : undefined,
                    transaction: t
                });
                const currentBranchStock = Number(branchStock.quantity) || 0;
                await branchStock.update({ quantity: precision.round(precision.subtract(currentBranchStock, itemQty), 6) }, { transaction: t });
            }

            // Kardex
            await StockMovement.create({
                id: generateRobustId(),
                productId: pId,
                userId: req.user.id,
                companyId: req.user.companyId,
                type: 'OUT',
                quantity: itemQty,
                stockBefore: currentProdStock,
                stockAfter: newProdStock,
                reason: activeBranchId ? `Delivery Note (Branch ${activeBranchId})` : 'Delivery Note',
                referenceId: noteId,
                date: now
            }, { transaction: t });
        }

        // Relational Items
        if (validatedItems.length > 0) {
            const itemsToInsert = validatedItems.map(v => ({
                saleId: noteId,
                productId: v.pId,
                companyId: req.user.companyId,
                name: v.product?.name || v.name || 'Producto Desconocido',
                quantity: v.itemQty,
                price: precision.round(v.unitPrice / v.factor, 4),
                subtotal: v.lineSub,
                category: v.product?.category || v.category || 'General'
            }));
            await SaleItem.bulkCreate(itemsToInsert, { transaction: t });
        }

        await t.commit();

        const completedNote = await Sale.findOne({
            where: { id: noteId, companyId: req.user.companyId },
            include: [{ model: SaleItem, as: 'SaleItems' }]
        });

        res.status(201).json(completedNote);
    } catch (error) {
        if (t) await t.rollback();
        console.error('Create delivery note error:', error);
        res.status(500).json({ error: 'Error al registrar albarán: ' + error.message });
    }
});

// PUT Convert Albarán to Factura
router.put('/:id/convert', requirePermission('canAccessPOS'), validate(convertDeliveryNoteSchema), async (req, res) => {
    const t = await sequelize.transaction();
    try {
        // PG16 no permite FOR UPDATE sobre LEFT OUTER JOIN (0A000): bloquear primero el encabezado sin include
        const note = await Sale.findOne({
            where: {
                id: req.params.id,
                companyId: req.user.companyId,
                documentType: 'nota_entrega'
            },
            transaction: t,
            lock: t.LOCK ? t.LOCK.UPDATE : undefined
        });

        if (!note) {
            await t.rollback();
            return res.status(404).json({ error: 'Albarán no encontrado' });
        }

        if (note.status === 'cancelled') {
            await t.rollback();
            return res.status(400).json({ error: 'No se puede convertir a factura un albarán anulado.' });
        }

        const noteItems = await SaleItem.findAll({
            where: { saleId: note.id },
            transaction: t
        });

        const nowIso = new Date().toISOString();
        const explicitMethod = req.body?.paymentMethod ? String(req.body.paymentMethod).trim() : '';
        const paymentMethod = (explicitMethod || note.paymentMethod || 'cash').toLowerCase();
        const isCreditMethod = ['fiado', 'credito', 'credit'].includes(paymentMethod);
        const isCreditSale = isCreditMethod || (!explicitMethod && note.paymentStatus === 'pending' && ['fiado', 'credito', 'credit'].includes(String(note.paymentMethod || '').toLowerCase()));

        const allSettings = await readJsonAsync(SETTINGS_FILE);
        const userSettings = getUserSettings(allSettings, req.user.companyId);
        const activeRate = Number(userSettings?.exchangeRate || userSettings?.bcvRate || note.exchangeRate || 1) || 1;
        const noteTotal = precision.round(Number(note.total) || 0, 2);
        const isVesMethod = ['efectivo_bs', 'cash_bs', 'pago_movil', 'pagomovil', 'punto_venta', 'biopago', 'transferencia', 'transfer_bs', 'ves', 'bs'].includes(paymentMethod)
            || paymentMethod.endsWith('_bs') || paymentMethod.includes('ves');

        let targetShiftId = note.cashShiftId || null;
        if (!isCreditSale && CashShift) {
            // Priorizar el turno abierto del propio cajero para no mezclar efectivo en otra gaveta
            let openShift = await CashShift.findOne({
                where: { companyId: req.user.companyId, userId: String(req.user.id), status: 'open' },
                order: [['openedAt', 'DESC']],
                transaction: t
            });
            if (!openShift) {
                openShift = await CashShift.findOne({
                    where: { companyId: req.user.companyId, status: 'open' },
                    order: [['openedAt', 'DESC']],
                    transaction: t
                });
            }
            if (openShift) {
                targetShiftId = openShift.id;
            }
        }

        const conversionPaymentMethods = isCreditSale
            ? [{ method: 'credit', amount: noteTotal, appliedAmount: noteTotal, currency: 'USD' }]
            : [{
                method: explicitMethod || note.paymentMethod || 'cash',
                amount: isVesMethod ? precision.round(precision.multiply(noteTotal, activeRate), 2) : noteTotal,
                appliedAmount: noteTotal,
                currency: isVesMethod ? 'VES' : 'USD'
            }];

        // Actualizar documento a factura; enlazar cashShiftId y paymentMethods (evita doble conteo con CashMovement)
        await note.update({
            documentType: 'factura',
            status: 'completed',
            date: nowIso,
            exchangeRate: activeRate,
            cashShiftId: targetShiftId,
            paymentMethod: explicitMethod || note.paymentMethod || 'cash',
            paymentMethods: conversionPaymentMethods,
            paymentStatus: isCreditSale ? 'pending' : 'paid',
            updatedAt: nowIso
        }, { transaction: t });

        // Si se factura a crédito, registrar cuenta por cobrar (CxC) al cliente
        if (isCreditSale && note.customerId && Customer) {
            const customer = await Customer.findOne({
                where: { id: note.customerId, companyId: req.user.companyId },
                transaction: t,
                lock: t.LOCK ? t.LOCK.UPDATE : undefined
            });
            if (customer) {
                const nextDebt = precision.round((Number(customer.creditBalance) || 0) + noteTotal, 2);
                await customer.update({ creditBalance: nextDebt }, { transaction: t });
                if (CreditHistory) {
                    await CreditHistory.create({
                        id: generateRobustId(),
                        customerId: customer.id,
                        saleId: note.id,
                        amount: noteTotal,
                        type: 'charge',
                        timestamp: nowIso,
                        description: `Conversión de Albarán #${note.id.slice(0, 8)} a Factura`,
                        balanceAfter: nextDebt,
                        companyId: req.user.companyId
                    }, { transaction: t });
                }
            }
        }

        const noteJsonForAccounting = {
            ...note.toJSON(),
            SaleItems: noteItems.map((it) => (typeof it.toJSON === 'function' ? it.toJSON() : it))
        };

        // Generar asiento contable NIIF dentro de la transacción (aislado en savepoint)
        if (AccountingEngineService && typeof AccountingEngineService.generateSaleEntry === 'function' && t.connection) {
            try {
                const { runInSavepoint } = require('../database/connection');
                await runInSavepoint(t, 'delivery_note_convert_acct', () =>
                    AccountingEngineService.generateSaleEntry(noteJsonForAccounting, req.user.companyId, t)
                );
            } catch (accErr) {
                console.warn('[DeliveryNotes] Advertencia al generar asiento contable al convertir albarán:', accErr.message);
            }
        }

        await t.commit();

        res.json({ message: 'Albarán convertido en factura exitosamente', id: note.id, cashShiftId: targetShiftId });
    } catch (error) {
        if (t) await t.rollback();
        console.error('Convert delivery note error:', error);
        res.status(500).json({ error: 'Error al convertir albarán: ' + error.message });
    }
});

// DELETE Cancel Delivery Note (Reverts Stock)
router.delete('/:id', requirePermission('canVoidSales'), async (req, res) => {
    const t = await sequelize.transaction();
    try {
        const note = await Sale.findOne({
            where: {
                id: req.params.id,
                companyId: req.user.companyId,
                documentType: 'nota_entrega'
            },
            lock: t.LOCK.UPDATE,
            transaction: t
        });

        if (!note) {
            await t.rollback();
            return res.status(404).json({ error: 'Albarán no encontrado' });
        }

        if (note.status === 'cancelled' || note.status === 'invoiced') {
            await t.rollback();
            return res.status(400).json({ error: `El albarán ya se encuentra en estado "${note.status}" y no puede anularse nuevamente.` });
        }

        const noteItems = await SaleItem.findAll({
            where: { saleId: note.id },
            transaction: t
        });

        const activeBranchId = note.branchId || req.user.activeBranchId;

        // Revert Stock
        for (const item of noteItems) {
            const pId = item.productId;
            const product = await Product.findOne({ where: { id: pId, companyId: req.user.companyId }, lock: t.LOCK.UPDATE, transaction: t });
            const factor = Number(item.factorConversion) > 0
                ? Number(item.factorConversion)
                : (item.isBulk ? (Number(product?.unitsPerBulk) || 1) : (item.isMidBulk ? (Number(product?.unitsPerMidBulk) || 1) : 1));
            const unitsToRestore = precision.round(precision.multiply(Number(item.quantity) || 0, factor), 6);

            const currentProdStock = Number(product?.stockQuantity || product?.stock || 0);
            const newProdStock = precision.round(precision.add([currentProdStock, unitsToRestore]), 6);
            if (product) {
                await product.update({ stockQuantity: String(newProdStock), stock: newProdStock }, { transaction: t });
            }

            if (activeBranchId) {
                let branchStock = await BranchStock.findOne({ where: { productId: pId, branchId: activeBranchId, companyId: req.user.companyId }, lock: t.LOCK.UPDATE, transaction: t });
                if (branchStock) {
                    const currentBsStock = Number(branchStock.quantity) || 0;
                    await branchStock.update({ quantity: precision.round(precision.add([currentBsStock, unitsToRestore]), 6) }, { transaction: t });
                }
            }

            // Kardex Movement for cancellation
            await StockMovement.create({
                id: generateRobustId(),
                productId: pId,
                userId: req.user.id,
                companyId: req.user.companyId,
                type: 'IN',
                quantity: unitsToRestore,
                stockBefore: String(currentProdStock),
                stockAfter: String(newProdStock),
                reason: 'Albarán Cancelado',
                referenceId: note.id,
                date: new Date().toISOString()
            }, { transaction: t });
        }

        // We use status 'cancelled' instead of deleting to keep track
        await note.update({ status: 'cancelled', updatedAt: new Date().toISOString() }, { transaction: t });

        await t.commit();
        res.json({ message: 'Albarán cancelado y stock revertido' });
    } catch (error) {
        if (t) await t.rollback();
        console.error('Delete delivery note error:', error);
        res.status(500).json({ error: 'Error al cancelar albarán: ' + error.message });
    }
});

module.exports = router;
