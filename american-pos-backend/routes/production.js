const express = require('express');
const router = express.Router();
const { resolveRequestCompanyId } = require('../utils/tenantScope');
const ProductionService = require('../services/ProductionService');
const { requirePermission } = require('../middleware/auth');
const validate = require('../middleware/validate');
const {
    createRecipeSchema,
    createProductionOrderSchema,
    completeProductionOrderSchema
} = require('../schemas/productionSchema');
const { BillOfMaterials, BillOfMaterialsItem, ProductionOrder, Product, Warehouse } = require('../database/models');

// Listar recetas (BOM)
router.get('/recipes', requirePermission(['canManageInventory', 'canViewReports']), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const recipes = await BillOfMaterials.findAll({
            where: { companyId },
            include: [
                {
                    model: BillOfMaterialsItem,
                    as: 'Items',
                    include: [{ model: Product, as: 'ComponentProduct' }]
                },
                { model: Product, as: 'TargetProduct' }
            ],
            order: [['createdAt', 'DESC']]
        });
        res.json({ success: true, recipes });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Crear nueva receta
router.post('/recipes', requirePermission('canManageInventory'), validate(createRecipeSchema), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const recipe = await ProductionService.createRecipe({
            companyId,
            ...req.body
        });
        res.json({ success: true, recipe });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// Simular costo de receta
router.get('/recipes/:id/cost', requirePermission(['canManageInventory', 'canViewReports']), async (req, res) => {
    try {
        const { id } = req.params;
        const companyId = resolveRequestCompanyId(req);
        const costData = await ProductionService.calculateRecipeCost(id, companyId);
        res.json({ success: true, ...costData });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Listar órdenes de producción
router.get('/orders', requirePermission(['canManageInventory', 'canViewReports']), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const orders = await ProductionOrder.findAll({
            where: { companyId },
            include: [
                {
                    model: BillOfMaterials,
                    as: 'BOM',
                    include: [{ model: Product, as: 'TargetProduct' }]
                },
                { model: Warehouse, as: 'SourceWarehouse' },
                { model: Warehouse, as: 'DestWarehouse' }
            ],
            order: [['createdAt', 'DESC']]
        });
        res.json({ success: true, orders });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Iniciar orden de producción
router.post('/orders', requirePermission('canManageInventory'), validate(createProductionOrderSchema), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const userId = req.user?.id || 'admin';
        const order = await ProductionService.createProductionOrder({
            companyId,
            userId,
            ...req.body
        });
        res.json({ success: true, order });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

// Completar orden de producción
router.post('/orders/:id/complete', requirePermission('canManageInventory'), validate(completeProductionOrderSchema), async (req, res) => {
    try {
        const { id } = req.params;
        const companyId = resolveRequestCompanyId(req);
        const userId = req.user?.id || 'admin';
        const { quantityActual, notes } = req.body;

        const result = await ProductionService.completeProductionOrder(id, {
            quantityActual,
            notes,
            userId,
            companyId
        });

        res.json(result);
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

module.exports = router;
