const express = require('express');
const router = express.Router();
const { resolveRequestCompanyId } = require('../../utils/tenantScope');
const { requirePermission } = require('../../middleware/auth');
const { idempotencyMiddleware } = require('../../middleware/idempotency');
const validate = require('../../middleware/validate');
const ProductService = require('../../services/ProductService');
const SupabaseSyncService = require('../../services/SupabaseSyncService');
const precision = require('../../utils/precision');
const cache = require('../../utils/cacheService');
const { generateRobustId } = require('../../utils/helpers');
const {
    stockCountSchema,
    bulkDeleteProductsSchema,
    bulkStockIncreaseSchema,
    bulkEditProductsSchema,
    recordWasteSchema,
    recordProductWasteSchema,
    bulkAuditAdjustSchema,
    quickStockAdjustSchema,
    transferProductBranchSchema
} = require('../../schemas/productSchema');

/**
 * GET /low-stock - Get products with low stock alerts
 */
router.get('/low-stock', async (req, res) => {
    try {
        const products = await ProductService.getLowStockAlerts(req.user.companyId);
        res.json(products);
    } catch (error) {
        console.error('Low stock error:', error);
        res.status(500).json({ error: 'Error al obtener alertas de stock' });
    }
});

/**
 * PATCH /:id/stock-count - Conteo físico atómico con LOCK.UPDATE y Kardex auditable
 */
router.patch('/:id/stock-count', requirePermission(['canManageInventory', 'canCreateProducts']), idempotencyMiddleware, validate(stockCountSchema), async (req, res) => {
    const { Product, BranchStock, StockMovement, Branch } = require('../../database/models');
    const { Op } = require('sequelize');
    const { sequelize } = require('../../database/connection');
    const t = await sequelize.transaction();
    try {
        const companyId = resolveRequestCompanyId(req);
        const companyCondition = (companyId === '2' || companyId === 'default')
            ? { [Op.or]: [{ companyId: '2' }, { companyId: 'default' }] }
            : { companyId };

        const product = await Product.findOne({
            where: { id: String(req.params.id), ...companyCondition },
            transaction: t,
            lock: t.LOCK.UPDATE
        });
        if (!product) {
            await t.rollback();
            return res.status(404).json({ error: 'Producto no encontrado' });
        }

        const currentStock = Number(product.stockQuantity ?? product.stock ?? 0);
        const hasTarget = req.body.stockQuantity !== undefined || req.body.stock !== undefined;
        const explicitDelta = req.body.stockDelta !== undefined ? req.body.stockDelta : req.body.delta;
        const rawCountedAt = req.body.countedAt ? new Date(String(req.body.countedAt)) : null;
        const hasValidCountedAt = rawCountedAt && !Number.isNaN(rawCountedAt.getTime()) && rawCountedAt.getTime() < (Date.now() - 1000);

        let targetStock;
        if (hasTarget && hasValidCountedAt) {
            const countedQty = Math.max(0, Number(req.body.stockQuantity ?? req.body.stock));
            const laterMovements = await StockMovement.findAll({
                where: {
                    productId: product.id,
                    companyId,
                    date: { [Op.gt]: rawCountedAt.toISOString() },
                    category: { [Op.ne]: 'conteo_fisico' }
                },
                attributes: ['type', 'quantity'],
                transaction: t,
                raw: true
            }).catch(() => []);
            const netLaterDelta = (laterMovements || []).reduce((acc, mv) => {
                const qty = Math.abs(Number(mv.quantity) || 0);
                const dir = String(mv.type || '').toUpperCase() === 'OUT' ? -qty : qty;
                return precision.add([acc, dir]);
            }, 0);
            targetStock = precision.round(Math.max(0, precision.add([countedQty, netLaterDelta])), 6);
        } else if (hasTarget) {
            targetStock = precision.round(Math.max(0, Number(req.body.stockQuantity ?? req.body.stock)), 6);
        } else {
            targetStock = precision.round(Math.max(0, precision.add([currentStock, Number(explicitDelta || 0)])), 6);
        }
        const delta = precision.round(precision.subtract(targetStock, currentStock), 6);

        await product.update({
            stockQuantity: String(targetStock),
            stock: String(targetStock)
        }, { transaction: t });

        let activeBranchId = req.body.branchId || req.user.activeBranchId || null;
        if (!activeBranchId || activeBranchId === '1' || activeBranchId === 'null' || activeBranchId === 'undefined') {
            const dbBranch = await Branch.findOne({ where: { companyId }, transaction: t });
            if (dbBranch) activeBranchId = dbBranch.id;
        }
        if (activeBranchId) {
            const bs = await BranchStock.findOne({
                where: { productId: product.id, branchId: String(activeBranchId) },
                transaction: t,
                lock: t.LOCK.UPDATE
            });
            if (bs) {
                await bs.update({ quantity: targetStock }, { transaction: t });
            } else {
                await BranchStock.create({
                    productId: product.id,
                    branchId: String(activeBranchId),
                    quantity: targetStock,
                    companyId
                }, { transaction: t });
            }
        }

        if (Math.abs(delta) > 0.000001) {
            await StockMovement.create({
                id: generateRobustId(),
                productId: product.id,
                branchId: activeBranchId ? String(activeBranchId) : null,
                userId: String(req.user.id),
                companyId,
                type: delta >= 0 ? 'IN' : 'OUT',
                category: 'conteo_fisico',
                quantity: Math.abs(delta),
                stockBefore: currentStock,
                stockAfter: targetStock,
                reason: String(req.body.reason || 'Conteo físico móvil').trim().slice(0, 250),
                referenceId: `stock-count-${Date.now()}`,
                date: new Date().toISOString()
            }, { transaction: t });
        }

        await t.commit();
        ProductService.invalidateCatalogCache();
        const plainProduct = product.get ? product.get({ plain: true }) : { ...product };
        plainProduct.stockQuantity = targetStock;
        plainProduct.stock = targetStock;
        ProductService.sanitizeProductForUser(plainProduct, ProductService.canUserViewCosts(req.user));

        const io = req.app.get('io');
        if (io) {
            io.to(companyId).emit('inventory_changed');
            io.to(companyId).emit('product_updated', plainProduct);
        }
        SupabaseSyncService.queueProduct(plainProduct).catch(() => {});

        res.json({
            success: true,
            product: plainProduct,
            previousStock: currentStock,
            stockQuantity: targetStock,
            delta
        });
    } catch (error) {
        if (t && !t.finished) await t.rollback();
        console.error('Stock count patch error:', error);
        res.status(500).json({ error: 'Error al registrar conteo físico: ' + error.message });
    }
});

/**
 * POST /bulk-delete - Delete multiple products
 */
router.post('/bulk-delete', requirePermission('canCreateProducts'), validate(bulkDeleteProductsSchema), async (req, res) => {
    try {
        const { productIds } = req.body;
        if (!productIds || !Array.isArray(productIds)) {
            return res.status(400).json({ error: 'Se requiere una lista de IDs' });
        }

        let deletedCount = 0;
        for (const id of productIds) {
            try {
                await ProductService.deleteProduct(req.user.companyId, id);
                deletedCount++;
            } catch (_e) {}
        }
        const io = req.app.get('io');
        if (io && deletedCount > 0) io.to(req.user.companyId).emit('inventory_changed');
        res.json({ success: true, count: deletedCount });
    } catch (error) {
        console.error('Bulk delete error:', error);
        res.status(500).json({ error: 'Error al eliminar productos' });
    }
});

/**
 * POST /bulk-stock-increase - Increase stock for multiple products
 */
router.post('/bulk-stock-increase', requirePermission('canManageInventory'), validate(bulkStockIncreaseSchema), async (req, res) => {
    try {
        const { items } = req.body;
        if (!items || !Array.isArray(items)) {
            return res.status(400).json({ error: 'Se requiere una lista de items' });
        }

        const { Product, BranchStock, StockMovement, Branch, ProductLot } = require('../../database/models');
        const { sequelize } = require('../../database/connection');

        await sequelize.transaction(async (t) => {
            if (typeof sequelize.getDialect === 'function' && sequelize.getDialect() === 'postgres') {
                await sequelize.query("SET LOCAL app.bypass_audit_trigger = 'true';", { transaction: t }).catch(() => {});
            }
            let activeBranchId = null;
            if (req.user.activeBranchId && req.user.activeBranchId !== '1' && req.user.activeBranchId !== 'null' && req.user.activeBranchId !== 'undefined') {
                activeBranchId = req.user.activeBranchId;
            } else {
                const dbBranch = await Branch.findOne({ where: { companyId: req.user.companyId }, transaction: t });
                if (dbBranch) activeBranchId = dbBranch.id;
            }

            for (const item of items) {
                const product = await Product.findOne({ where: { id: item.productId, companyId: req.user.companyId }, transaction: t });
                if (!product) continue;

                let quantityToAdd = Number(item.quantity) || 0;
                if (item.type === 'bulks') {
                    quantityToAdd = precision.multiply(quantityToAdd, Number(product.unitsPerBulk || 1));
                }

                if (quantityToAdd <= 0) continue;

                const updates = {};
                if (item.batchNumber) updates.batchNumber = item.batchNumber;
                if (item.expirationDate) updates.expirationDate = item.expirationDate;

                const currentProdStock = Number(product.stockQuantity || product.stock || 0);
                const newProdStock = precision.round(precision.add([currentProdStock, quantityToAdd]), 6);
                updates.stockQuantity = String(newProdStock);
                updates.stock = String(newProdStock);

                await product.update(updates, { transaction: t });

                if (item.batchNumber || item.expirationDate) {
                    const lotNum = String(item.batchNumber || `LOTE-${new Date().toISOString().slice(0, 10)}`).trim();
                    const existingLot = await ProductLot.findOne({
                        where: { productId: product.id, companyId: req.user.companyId, lotNumber: lotNum, status: 'active' },
                        transaction: t
                    });
                    if (existingLot) {
                        const newLotQty = precision.round(precision.add([Number(existingLot.quantity) || 0, quantityToAdd]), 6);
                        await existingLot.update({
                            quantity: newLotQty,
                            expirationDate: item.expirationDate || existingLot.expirationDate
                        }, { transaction: t });
                    } else {
                        await ProductLot.create({
                            id: generateRobustId(),
                            companyId: req.user.companyId,
                            productId: product.id,
                            lotNumber: lotNum,
                            quantity: quantityToAdd,
                            expirationDate: item.expirationDate || null,
                            cost: Number(product.cost) || 0,
                            status: 'active'
                        }, { transaction: t });
                    }
                }

                if (activeBranchId) {
                    const bs = await BranchStock.findOne({ where: { productId: product.id, branchId: activeBranchId }, transaction: t });
                    const branchStockBefore = bs ? Number(bs.quantity) : 0;
                    const branchStockAfter = precision.round(precision.add([branchStockBefore, quantityToAdd]), 6);

                    if (bs) {
                        await bs.update({ quantity: branchStockAfter }, { transaction: t });
                    } else {
                        await BranchStock.create({
                            productId: product.id,
                            branchId: activeBranchId,
                            quantity: branchStockAfter,
                            companyId: req.user.companyId
                        }, { transaction: t });
                    }
                }

                await StockMovement.create({
                    id: generateRobustId(),
                    productId: product.id,
                    userId: req.user.id,
                    companyId: req.user.companyId,
                    type: 'IN',
                    quantity: quantityToAdd,
                    stockBefore: currentProdStock,
                    stockAfter: newProdStock,
                    reason: `Ingreso Rápido (${item.type === 'bulks' ? 'Bulto: ' + (product.bulkUnitName || 'Bulto') : 'Unidades'})${item.batchNumber ? ' Lote: ' + item.batchNumber : ''}`,
                    referenceId: 'bulk-stock',
                    date: new Date().toISOString()
                }, { transaction: t });
            }
        });
        ProductService.invalidateCatalogCache();

        const io = req.app.get('io');
        if (io) io.to(req.user.companyId).emit('inventory_changed');

        res.json({ success: true });
    } catch (error) {
        console.error('Bulk stock increase error:', error);
        res.status(500).json({ error: 'Error al ingresar mercancía: ' + error.message });
    }
});

/**
 * POST /bulk-edit and POST /bulk-price-adjustment - Adjust prices for multiple products
 */
const handleBulkEdit = async (req, res) => {
    try {
        const count = await ProductService.bulkEdit(req.user, req.body);
        cache.delPrefix('categories_');
        const io = req.app.get('io');
        if (io && count > 0) io.to(req.user.companyId).emit('inventory_changed');
        res.json({ success: true, count });
    } catch (error) {
        console.error('Bulk price adjust error:', error);
        res.status(500).json({ error: 'Error al ajustar precios: ' + error.message });
    }
};

router.post('/bulk-edit', requirePermission('canCreateProducts'), validate(bulkEditProductsSchema), handleBulkEdit);
router.post('/bulk-price-adjustment', requirePermission('canCreateProducts'), validate(bulkEditProductsSchema), handleBulkEdit);

/**
 * GET /waste/history - Historial y Auditoría de Mermas y Ajustes de Stock
 */
router.get('/waste/history', requirePermission('canManageInventory'), async (req, res) => {
    try {
        const result = await ProductService.getWasteHistory(req.user, req.query);
        res.json(result);
    } catch (error) {
        console.error('Error fetching waste history:', error);
        res.status(500).json({ error: error.message || 'Error al obtener historial de mermas' });
    }
});

/**
 * GET /waste/export - Exportar Reporte de Mermas a Excel (XLSX)
 */
router.get('/waste/export', requirePermission('canManageInventory'), async (req, res) => {
    try {
        const buffer = await ProductService.exportWasteExcel(req.user, req.query);
        const fileName = `auditoria_mermas_${new Date().toISOString().split('T')[0]}.xlsx`;
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=${fileName}`);
        res.send(buffer);
    } catch (error) {
        console.error('Error exporting waste excel:', error);
        res.status(500).json({ error: 'Error al exportar reporte de mermas' });
    }
});

/**
 * POST /waste - Registrar baja/merma/ajuste de stock con justificación de auditoría
 */
router.post('/waste', requirePermission('canManageInventory'), validate(recordWasteSchema), async (req, res) => {
    try {
        const { productId } = req.body;
        if (!productId) return res.status(400).json({ error: 'Se requiere productId' });
        const result = await ProductService.recordWaste(req.user, productId, req.body);
        const io = req.app.get('io');
        if (io) {
            io.to(req.user.companyId).emit('inventory_changed');
            io.to(req.user.companyId).emit('product_updated', result.product);
            io.to(req.user.companyId).emit('waste_registered', result);
        }
        res.json(result);
    } catch (error) {
        console.error('Waste recording error:', error);
        res.status(400).json({ error: error.message || 'Error al registrar merma' });
    }
});

/**
 * POST /bulk-audit-adjust - Ajuste masivo por Toma Física / Auditoría de Inventario
 */
router.post('/bulk-audit-adjust', requirePermission('canManageInventory'), validate(bulkAuditAdjustSchema), async (req, res) => {
    try {
        const result = await ProductService.bulkAuditAdjust(req.user, req.body);
        const io = req.app.get('io');
        if (io) {
            io.to(req.user.companyId).emit('inventory_changed');
            io.to(req.user.companyId).emit('audit_completed', result);
        }
        res.json({ success: true, ...result });
    } catch (error) {
        console.error('Bulk audit adjust error:', error);
        res.status(400).json({ error: error.message || 'Error al procesar la auditoría física' });
    }
});

/**
 * POST /:id/quick-stock-adjust - Fast 1-Click stock adjust with Kardex
 */
router.post('/:id/quick-stock-adjust', requirePermission('canManageInventory'), validate(quickStockAdjustSchema), async (req, res) => {
    try {
        const result = await ProductService.quickStockAdjust(req.user, req.params.id, req.body);
        const io = req.app.get('io');
        if (io) {
            io.to(req.user.companyId).emit('inventory_changed');
            io.to(req.user.companyId).emit('product_updated', result.product);
        }
        res.json({ success: true, ...result });
    } catch (error) {
        console.error('Quick stock adjust error:', error);
        res.status(400).json({ error: error.message || 'Error al ajustar stock' });
    }
});

/**
 * POST /:id/waste - Registrar baja/merma/ajuste para un producto específico
 */
router.post('/:id/waste', requirePermission('canManageInventory'), validate(recordProductWasteSchema), async (req, res) => {
    try {
        const result = await ProductService.recordWaste(req.user, req.params.id, req.body);
        const io = req.app.get('io');
        if (io) {
            io.to(req.user.companyId).emit('inventory_changed');
            io.to(req.user.companyId).emit('product_updated', result.product);
            io.to(req.user.companyId).emit('waste_registered', result);
        }
        res.json(result);
    } catch (error) {
        console.error('Waste recording error for product:', error);
        res.status(400).json({ error: error.message || 'Error al registrar merma' });
    }
});

/**
 * POST /transfer - Transferir stock entre sucursales
 */
router.post('/transfer', requirePermission('canManageInventory'), validate(transferProductBranchSchema), async (req, res) => {
    const { sequelize, Product, BranchStock, StockMovement } = require('../../database/models');
    const t = await sequelize.transaction();
    try {
        const companyId = resolveRequestCompanyId(req);
        const { productId, fromBranchId, toBranchId, quantity, reason } = req.body;
        const qty = Number(quantity);

        if (!productId || !fromBranchId || !toBranchId) {
            await t.rollback();
            return res.status(400).json({ error: 'Faltan parámetros obligatorios (productId, fromBranchId, toBranchId).' });
        }
        if (String(fromBranchId) === String(toBranchId)) {
            await t.rollback();
            return res.status(400).json({ error: 'La sucursal de origen y destino no pueden ser la misma.' });
        }
        if (!Number.isFinite(qty) || qty <= 0) {
            await t.rollback();
            return res.status(400).json({ error: 'La cantidad a transferir debe ser mayor a cero.' });
        }

        const product = await Product.findOne({ where: { id: productId, companyId }, transaction: t, lock: t.LOCK.UPDATE });
        if (!product) {
            await t.rollback();
            return res.status(404).json({ error: 'Producto no encontrado.' });
        }

        const originStock = await BranchStock.findOne({
            where: { productId, branchId: fromBranchId, companyId },
            transaction: t,
            lock: t.LOCK.UPDATE
        });
        const currentOriginQty = Number(originStock ? originStock.quantity : 0);
        if (!originStock || currentOriginQty < qty) {
            await t.rollback();
            return res.status(400).json({ error: `Stock insuficiente en la sucursal origen (${currentOriginQty} disponibles).` });
        }

        const newOriginQty = Number((currentOriginQty - qty).toFixed(4));
        await originStock.update({ quantity: newOriginQty }, { transaction: t });

        let destStock = await BranchStock.findOne({
            where: { productId, branchId: toBranchId, companyId },
            transaction: t,
            lock: t.LOCK.UPDATE
        });
        const currentDestQty = Number(destStock ? destStock.quantity : 0);
        const newDestQty = Number((currentDestQty + qty).toFixed(4));

        if (destStock) {
            await destStock.update({ quantity: newDestQty }, { transaction: t });
        } else {
            destStock = await BranchStock.create({
                productId,
                branchId: toBranchId,
                companyId,
                quantity: newDestQty
            }, { transaction: t });
        }

        const nowIso = new Date().toISOString();
        const noteText = reason || 'Transferencia entre sucursales';

        await StockMovement.create({
            id: generateRobustId(),
            productId,
            companyId,
            userId: req.user.id,
            branchId: fromBranchId,
            type: 'OUT',
            category: 'transferencia',
            quantity: qty,
            stockBefore: String(currentOriginQty),
            stockAfter: String(newOriginQty),
            reason: `${noteText} (Hacia sucursal ${toBranchId})`,
            date: nowIso
        }, { transaction: t });

        await StockMovement.create({
            id: generateRobustId(),
            productId,
            companyId,
            userId: req.user.id,
            branchId: toBranchId,
            type: 'IN',
            category: 'transferencia',
            quantity: qty,
            stockBefore: String(currentDestQty),
            stockAfter: String(newDestQty),
            reason: `${noteText} (Desde sucursal ${fromBranchId})`,
            date: nowIso
        }, { transaction: t });

        await t.commit();
        res.json({
            success: true,
            message: 'Transferencia completada exitosamente.',
            fromBranchStock: newOriginQty,
            toBranchStock: newDestQty
        });
    } catch (error) {
        if (t) await t.rollback();
        console.error('Transfer stock error:', error);
        res.status(500).json({ error: 'Error al transferir stock: ' + error.message });
    }
});

module.exports = router;
