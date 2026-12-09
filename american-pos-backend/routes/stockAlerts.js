const express = require('express');
const router = express.Router();
const { StockAlert } = require('../database/models');
const { verifyToken, requirePermission } = require('../middleware/auth');
const validate = require('../middleware/validate');
const { resolveStockAlertSchema } = require('../schemas/miscRoutesSchema');

// GET / - Listar alertas de sobregiro de stock
router.get('/', verifyToken, async (req, res) => {
    try {
        const companyId = req.user.companyId;
        const whereClause = {};
        if (companyId && companyId !== 'default' && companyId !== 'admin') {
            whereClause.companyId = String(companyId);
        }

        const alerts = await StockAlert.findAll({
            where: whereClause,
            order: [['createdAt', 'DESC']],
            limit: 100
        });

        res.json({ success: true, alerts });
    } catch (err) {
        console.error('[STOCK-ALERTS] Error fetching alerts:', err);
        res.status(500).json({ error: 'Error al consultar alertas de inventario' });
    }
});

// PUT /:id/resolve - Resolver alerta de stock (aislado por tenant y protegido por RBAC)
router.put('/:id/resolve', verifyToken, requirePermission('canManageInventory'), validate(resolveStockAlertSchema), async (req, res) => {
    try {
        const { id } = req.params;
        const userRole = String(req.user?.role || '').toLowerCase();
        const userCompanyId = String(req.user?.companyId || '');
        const alert = await StockAlert.findByPk(id);
        if (!alert) return res.status(404).json({ error: 'Alerta no encontrada' });
        if (userRole !== 'superadmin' && String(alert.companyId || '') !== userCompanyId) {
            return res.status(403).json({ error: 'Acceso denegado: esta alerta pertenece a otra empresa' });
        }

        alert.resolved = true;
        await alert.save();

        res.json({ success: true, message: 'Alerta resuelta correctamente' });
    } catch (err) {
        console.error('[STOCK-ALERTS] Error resolving alert:', err);
        res.status(500).json({ error: 'Error al resolver alerta' });
    }
});

module.exports = router;
