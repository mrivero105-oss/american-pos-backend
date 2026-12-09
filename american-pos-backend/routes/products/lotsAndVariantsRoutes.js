const express = require('express');
const router = express.Router();
const { verifyToken, requirePermission } = require('../../middleware/auth');
const validate = require('../../middleware/validate');
const ProductService = require('../../services/ProductService');
const precision = require('../../utils/precision');
const { generateRobustId } = require('../../utils/helpers');
const {
    createProductLotSchema,
    createVariantSchema,
    updateVariantSchema
} = require('../../schemas/productSchema');

/**
 * GET /:id/lots - List all lots for a product
 */
router.get('/:id/lots', verifyToken, async (req, res) => {
    try {
        const { ProductLot } = require('../../database/models');
        const lots = await ProductLot.findAll({
            where: { productId: req.params.id, companyId: req.user.companyId },
            order: [['expirationDate', 'ASC']]
        });
        const canSeeCosts = ProductService.canUserViewCosts(req.user);
        const sanitizedLots = lots.map((lot) => {
            const plain = lot.get ? lot.get({ plain: true }) : { ...lot };
            if (!canSeeCosts) {
                delete plain.cost;
            }
            return plain;
        });
        res.json(sanitizedLots);
    } catch (error) {
        console.error('Get lots error:', error);
        res.status(500).json({ error: 'Error al obtener lotes' });
    }
});

/**
 * POST /:id/lots - Create a new lot for a product
 */
router.post('/:id/lots', requirePermission(['canManageInventory', 'canAdjustStock', 'canCreateProducts']), validate(createProductLotSchema), async (req, res) => {
    const { sequelize } = require('../../database/connection');
    const t = await sequelize.transaction();
    try {
        const { ProductLot, Product, BranchStock, StockMovement } = require('../../database/models');

        const productId = req.params.id;
        const companyId = req.user.companyId;
        const { lotNumber, quantity, expirationDate, cost, branchId } = req.body;
        const lotQty = precision.round(Number(quantity) || 0, 3);
        const lotCost = precision.round(Number(cost) || 0);
        if (!Number.isFinite(lotQty) || lotQty <= 0) {
            await t.rollback();
            return res.status(400).json({ error: 'La cantidad del lote debe ser mayor a 0.' });
        }

        const product = await Product.findOne({ where: { id: productId, companyId }, lock: t.LOCK.UPDATE, transaction: t });
        if (!product) {
            await t.rollback();
            return res.status(404).json({ error: 'Producto no encontrado' });
        }

        const lot = await ProductLot.create({
            id: generateRobustId(),
            companyId,
            productId,
            lotNumber: String(lotNumber || 'LOTE-' + Date.now()).trim(),
            quantity: lotQty,
            expirationDate: expirationDate || null,
            cost: lotCost,
            status: 'active'
        }, { transaction: t });

        const currentStock = precision.round(Number(product.stockQuantity || product.stock || 0), 3);
        const newTotalStock = precision.round(precision.add([currentStock, lotQty]), 3);

        const targetBranchId = branchId || req.user.activeBranchId || null;
        if (targetBranchId) {
            const bs = await BranchStock.findOne({
                where: { productId, branchId: targetBranchId, companyId },
                lock: t.LOCK.UPDATE,
                transaction: t
            });
            if (bs) {
                const newBranchQty = precision.round(precision.add([Number(bs.quantity) || 0, lotQty]), 3);
                await bs.update({ quantity: newBranchQty }, { transaction: t });
            } else {
                await BranchStock.create({
                    productId,
                    branchId: targetBranchId,
                    companyId,
                    quantity: lotQty
                }, { transaction: t });
            }
        }

        await StockMovement.create({
            id: generateRobustId(),
            productId,
            companyId,
            userId: req.user.id,
            branchId: targetBranchId,
            type: 'IN',
            quantity: lotQty,
            stockBefore: String(currentStock),
            stockAfter: String(newTotalStock),
            reason: `Nuevo lote agregado: ${lot.lotNumber}`,
            date: new Date().toISOString()
        }, { transaction: t });

        await product.update({ stock: String(newTotalStock), stockQuantity: String(newTotalStock) }, { transaction: t });

        await t.commit();
        res.status(201).json(lot);
    } catch (error) {
        if (t && !t.finished) await t.rollback();
        console.error('Create lot error:', error);
        res.status(500).json({ error: 'Error al crear lote: ' + error.message });
    }
});

/**
 * CRUD de Variantes (Talla / Color / SKU) para vertical Boutique y Calzado
 */
router.get('/:id/variants', async (req, res) => {
    try {
        const { Product, VarianteProducto } = require('../../database/models');
        const product = await Product.findOne({
            where: { id: req.params.id, companyId: req.user.companyId }
        });
        if (!product) {
            return res.status(404).json({ error: 'Producto no encontrado' });
        }
        const variants = await VarianteProducto.findAll({
            where: { producto_id: product.id },
            order: [['talla', 'ASC'], ['color', 'ASC']]
        });
        res.json(variants);
    } catch (error) {
        console.error('Get product variants error:', error);
        res.status(500).json({ error: 'Error al obtener variantes del producto' });
    }
});

router.post('/:id/variants', requirePermission(['canManageInventory', 'canCreateProducts']), validate(createVariantSchema), async (req, res) => {
    const { Product, VarianteProducto } = require('../../database/models');
    const { sequelize } = require('../../database/connection');
    const t = await sequelize.transaction();
    try {
        const product = await Product.findOne({
            where: { id: req.params.id, companyId: req.user.companyId },
            transaction: t,
            lock: t.LOCK.UPDATE
        });
        if (!product) {
            await t.rollback();
            return res.status(404).json({ error: 'Producto no encontrado' });
        }

        const talla = String(req.body?.talla || '').trim().slice(0, 60);
        const color = String(req.body?.color || '').trim().slice(0, 60);
        if (!talla || !color) {
            await t.rollback();
            return res.status(400).json({ error: 'Talla y color son obligatorios' });
        }

        const stockNum = Number(req.body?.stock ?? 0);
        const extraPriceNum = Number(req.body?.precio_adicional ?? 0);
        if (!Number.isFinite(stockNum) || stockNum < 0) {
            await t.rollback();
            return res.status(400).json({ error: 'El stock de la variante debe ser un número mayor o igual a cero' });
        }
        if (!Number.isFinite(extraPriceNum) || extraPriceNum < 0) {
            await t.rollback();
            return res.status(400).json({ error: 'El precio adicional debe ser un número mayor o igual a cero' });
        }

        const skuVariante = req.body?.sku_variante
            ? String(req.body.sku_variante).trim().slice(0, 120)
            : `${product.barcode || product.id}-${talla}-${color}`.replace(/\s+/g, '-').toUpperCase();

        const created = await VarianteProducto.create({
            id: `var_${generateRobustId()}`,
            producto_id: product.id,
            talla,
            color,
            sku_variante: skuVariante,
            stock: precision.round(stockNum, 6),
            precio_adicional: precision.round(extraPriceNum, 6)
        }, { transaction: t });

        const allVariants = await VarianteProducto.findAll({
            where: { producto_id: product.id },
            transaction: t
        });
        const totalVariantStock = precision.round(
            precision.add(allVariants.map(v => Number(v.stock || 0))),
            6
        );
        await product.update({
            stockQuantity: String(totalVariantStock),
            stock: String(totalVariantStock)
        }, { transaction: t });

        await t.commit();
        const io = req.app.get('io');
        if (io) io.to(String(req.user.companyId)).emit('inventory_changed');
        res.status(201).json({ variant: created, totalStock: totalVariantStock });
    } catch (error) {
        await t.rollback();
        console.error('Create product variant error:', error);
        res.status(500).json({ error: 'Error al crear variante del producto' });
    }
});

router.put('/:id/variants/:variantId', requirePermission(['canManageInventory', 'canCreateProducts']), validate(updateVariantSchema), async (req, res) => {
    const { Product, VarianteProducto } = require('../../database/models');
    const { sequelize } = require('../../database/connection');
    const t = await sequelize.transaction();
    try {
        const product = await Product.findOne({
            where: { id: req.params.id, companyId: req.user.companyId },
            transaction: t,
            lock: t.LOCK.UPDATE
        });
        if (!product) {
            await t.rollback();
            return res.status(404).json({ error: 'Producto no encontrado' });
        }

        const variant = await VarianteProducto.findOne({
            where: { id: req.params.variantId, producto_id: product.id },
            transaction: t,
            lock: t.LOCK.UPDATE
        });
        if (!variant) {
            await t.rollback();
            return res.status(404).json({ error: 'Variante no encontrada' });
        }

        const updates = {};
        if (req.body?.talla !== undefined) {
            const cleanTalla = String(req.body.talla).trim().slice(0, 60);
            if (!cleanTalla) {
                await t.rollback();
                return res.status(400).json({ error: 'La talla no puede quedar vacía' });
            }
            updates.talla = cleanTalla;
        }
        if (req.body?.color !== undefined) {
            const cleanColor = String(req.body.color).trim().slice(0, 60);
            if (!cleanColor) {
                await t.rollback();
                return res.status(400).json({ error: 'El color no puede quedar vacío' });
            }
            updates.color = cleanColor;
        }
        if (req.body?.sku_variante !== undefined) {
            updates.sku_variante = String(req.body.sku_variante).trim().slice(0, 120) || null;
        }
        if (req.body?.stock !== undefined) {
            const stockNum = Number(req.body.stock);
            if (!Number.isFinite(stockNum) || stockNum < 0) {
                await t.rollback();
                return res.status(400).json({ error: 'El stock de la variante debe ser mayor o igual a cero' });
            }
            updates.stock = precision.round(stockNum, 6);
        }
        if (req.body?.precio_adicional !== undefined) {
            const extraNum = Number(req.body.precio_adicional);
            if (!Number.isFinite(extraNum) || extraNum < 0) {
                await t.rollback();
                return res.status(400).json({ error: 'El precio adicional debe ser mayor o igual a cero' });
            }
            updates.precio_adicional = precision.round(extraNum, 6);
        }

        await variant.update(updates, { transaction: t });

        const allVariants = await VarianteProducto.findAll({
            where: { producto_id: product.id },
            transaction: t
        });
        const totalVariantStock = precision.round(
            precision.add(allVariants.map(v => Number(v.stock || 0))),
            6
        );
        await product.update({
            stockQuantity: String(totalVariantStock),
            stock: String(totalVariantStock)
        }, { transaction: t });

        await t.commit();
        const io = req.app.get('io');
        if (io) io.to(String(req.user.companyId)).emit('inventory_changed');
        res.json({ variant, totalStock: totalVariantStock });
    } catch (error) {
        await t.rollback();
        console.error('Update product variant error:', error);
        res.status(500).json({ error: 'Error al actualizar variante del producto' });
    }
});

router.delete('/:id/variants/:variantId', requirePermission(['canManageInventory', 'canCreateProducts']), async (req, res) => {
    const { Product, VarianteProducto } = require('../../database/models');
    const { sequelize } = require('../../database/connection');
    const t = await sequelize.transaction();
    try {
        const product = await Product.findOne({
            where: { id: req.params.id, companyId: req.user.companyId },
            transaction: t,
            lock: t.LOCK.UPDATE
        });
        if (!product) {
            await t.rollback();
            return res.status(404).json({ error: 'Producto no encontrado' });
        }

        const variant = await VarianteProducto.findOne({
            where: { id: req.params.variantId, producto_id: product.id },
            transaction: t,
            lock: t.LOCK.UPDATE
        });
        if (!variant) {
            await t.rollback();
            return res.status(404).json({ error: 'Variante no encontrada' });
        }

        await variant.destroy({ transaction: t });

        const remaining = await VarianteProducto.findAll({
            where: { producto_id: product.id },
            transaction: t
        });
        if (remaining.length > 0) {
            const totalVariantStock = precision.round(
                precision.add(remaining.map(v => Number(v.stock || 0))),
                6
            );
            await product.update({
                stockQuantity: String(totalVariantStock),
                stock: String(totalVariantStock)
            }, { transaction: t });
        }

        await t.commit();
        const io = req.app.get('io');
        if (io) io.to(String(req.user.companyId)).emit('inventory_changed');
        res.json({ success: true, remainingCount: remaining.length });
    } catch (error) {
        await t.rollback();
        console.error('Delete product variant error:', error);
        res.status(500).json({ error: 'Error al eliminar variante del producto' });
    }
});

module.exports = router;
