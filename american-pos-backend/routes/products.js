const express = require('express');
const router = express.Router();
const { resolveRequestCompanyId } = require('../utils/tenantScope');
const { requirePermission } = require('../middleware/auth');
const validate = require('../middleware/validate');
const ProductService = require('../services/ProductService');
const SupabaseSyncService = require('../services/SupabaseSyncService');
const cache = require('../utils/cacheService');
const { productSchema, productUpdateSchema } = require('../schemas/productSchema');

const catalogImportRoutes = require('./products/catalogImportRoutes');
const mediaAndAiRoutes = require('./products/mediaAndAiRoutes');
const inventoryOpsRoutes = require('./products/inventoryOpsRoutes');
const lotsAndVariantsRoutes = require('./products/lotsAndVariantsRoutes');

// --- PRODUCT ROUTES (v4.0.0 - Modular Domain Sub-Routers) ---

/**
 * GET /categories - List all unique product categories (solo productos activos, sin categorías virtuales)
 */
router.get('/categories', async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const cacheKey = `categories_v2_${companyId}`;
        const cached = cache.get(cacheKey);
        if (cached) {
            return res.json(cached);
        }

        const { Op } = require('sequelize');
        const { sequelize } = require('../database/connection');
        const { Product } = require('../database/models');
        const companyCondition = (companyId === '2' || companyId === 'default')
            ? { [Op.or]: [{ companyId: '2' }, { companyId: 'default' }] }
            : { companyId };

        const categories = await Product.findAll({
            attributes: [
                [sequelize.fn('DISTINCT', sequelize.col('category')), 'category']
            ],
            where: {
                ...companyCondition,
                status: 'active',
                isCustom: { [Op.or]: [false, null] }
            },
            raw: true
        });
        const rawCategories = categories.map(c => c.category).filter(Boolean);

        const normalize = (str) => str.trim().charAt(0).toUpperCase() + str.trim().slice(1).toLowerCase();
        const uniqueCats = [...new Set(rawCategories.map(normalize))].sort((a, b) => a.localeCompare(b, 'es'));

        cache.set(cacheKey, uniqueCats, 300);
        res.json(uniqueCats);
    } catch (error) {
        console.error('Get categories error:', error);
        res.status(500).json({ error: 'Error al obtener categorías' });
    }
});

/**
 * GET /master - Full catalog for mobile sync
 */
router.get('/master', async (req, res) => {
    try {
        const result = await ProductService.getAllProducts(req.user, { limit: 0 });
        res.json(result);
    } catch (error) {
        console.error('Get master products error:', error);
        res.status(500).json({ error: 'Error al obtener catálogo maestro' });
    }
});

/**
 * GET / - List products with filtering and pagination
 */
router.get('/', async (req, res) => {
    try {
        if (req.query.category === '🚫 Productos sin stock' || (typeof req.query.category === 'string' && req.query.category.toLowerCase().includes('sin stock'))) {
            req.query.stockFilter = 'out';
            delete req.query.category;
        }

        const result = await ProductService.getAllProducts(req.user, req.query);
        if (req.query.since || req.query.delta === 'true' || req.query.limit > 0 || req.query.page) {
            res.json(result);
        } else {
            res.json(result.products);
        }
    } catch (error) {
        console.error('Get products error:', error);
        res.status(500).json({ error: 'Error al obtener productos: ' + error.message });
    }
});

/**
 * POST / - Create a new product
 */
router.post('/', requirePermission('canCreateProducts'), validate(productSchema), async (req, res) => {
    try {
        const product = await ProductService.createProduct(req.user, req.body);
        const io = req.app.get('io');
        if (io) io.to(req.user.companyId).emit('inventory_changed');
        SupabaseSyncService.queueProduct(product).catch(() => {});
        res.status(201).json(product);
    } catch (error) {
        console.error('Create product error:', error);
        res.status(500).json({ error: 'Error al crear producto: ' + error.message });
    }
});

// Sub-routers especializados montados ANTES de las rutas comodín /:id para garantizar precedencia de rutas literales
router.use('/', catalogImportRoutes);
router.use('/', mediaAndAiRoutes);
router.use('/', inventoryOpsRoutes);
router.use('/', lotsAndVariantsRoutes);

/**
 * GET /:id - Get a single product with full details
 */
router.get('/:id', async (req, res) => {
    try {
        const { Product, Supplier, BranchStock, VarianteProducto, ProductPresentation } = require('../database/models');
        const product = await Product.findOne({
            where: { id: req.params.id, companyId: req.user.companyId },
            include: [
                { model: Supplier, attributes: ['name'] },
                { model: BranchStock, as: 'BranchStocks', attributes: ['quantity', 'branchId'] },
                { model: VarianteProducto, as: 'Variantes' },
                { model: ProductPresentation, as: 'Presentations' }
            ]
        });
        if (!product) return res.status(404).json({ error: 'Producto no encontrado' });

        const p = product.get({ plain: true });
        let totalPhysicalStock = 0;
        if (p.BranchStocks && p.BranchStocks.length > 0) {
            totalPhysicalStock = p.BranchStocks.reduce((sum, s) => sum + (Number(s.quantity) || 0), 0);
        }
        p.stockQuantity = Number(totalPhysicalStock > 0 ? totalPhysicalStock : (p.stockQuantity || p.stock || 0));
        ProductService.sanitizeProductForUser(p, ProductService.canUserViewCosts(req.user));

        res.json(p);
    } catch (error) {
        console.error('Get product by ID error:', error);
        res.status(500).json({ error: 'Error al obtener el producto' });
    }
});

/**
 * PUT /:id - Update an existing product
 */
router.put('/:id', requirePermission('canCreateProducts'), validate(productUpdateSchema), async (req, res) => {
    try {
        const updatedProduct = await ProductService.updateProduct(req.user, req.params.id, req.body);
        const io = req.app.get('io');
        if (io) {
            const compId = resolveRequestCompanyId(req);
            io.to(compId).emit('inventory_changed');
            io.to(compId).emit('product_updated', updatedProduct);
        }
        SupabaseSyncService.queueProduct(updatedProduct).catch(() => {});
        res.json({ message: 'Producto actualizado exitosamente', product: updatedProduct });
    } catch (error) {
        console.error('Update product error:', error);
        res.status(500).json({ error: 'Error al actualizar producto: ' + error.message });
    }
});

/**
 * DELETE /:id - Delete a product
 */
router.delete('/:id', requirePermission('canCreateProducts'), async (req, res, next) => {
    try {
        await ProductService.deleteProduct(req.user.companyId, req.params.id);
        const io = req.app.get('io');
        if (io) io.to(req.user.companyId).emit('inventory_changed');
        res.json({ success: true, message: 'Producto eliminado exitosamente' });
    } catch (error) {
        next(error);
    }
});

module.exports = router;
