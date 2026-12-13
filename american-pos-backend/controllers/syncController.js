const { Sale } = require('../database/models');
const SaleService = require('../services/SaleService');
const LANClusterService = require('../services/LANClusterService');

/**
 * Normaliza los payloads heredados de ventas offline hacia el contrato estricto de SaleService
 * para garantizar cálculo Zero-Trust, secuencias correlativas, lotes y auditoría unificada.
 */
function normalizeOfflineSalePayload(localSale) {
    const itemsRaw = Array.isArray(localSale.items) ? localSale.items : [];
    const items = itemsRaw.map((item) => {
        const productId = String(item.productId || item.producto_id || item.id);
        const hasExplicitPrice = item.price !== undefined || item.precio !== undefined;
        return {
            ...item,
            id: String(item.id || productId),
            productId,
            name: item.name || item.nombre || 'Producto',
            quantity: Number(item.quantity ?? item.qty ?? 1),
            ...(hasExplicitPrice ? { price: Number(item.price !== undefined ? item.price : item.precio) } : {}),
            variantId: item.variantId || item.variante_id || null,
            presentationId: item.presentationId || item.presentacion_id || null
        };
    });

    let paymentMethods = localSale.paymentMethods;
    if (typeof paymentMethods === 'string') {
        try {
            paymentMethods = JSON.parse(paymentMethods);
        } catch (_) {
            paymentMethods = undefined;
        }
    }

    return {
        ...localSale,
        id: localSale.id ? String(localSale.id) : undefined,
        offlineId: localSale.offlineId || (localSale.id ? String(localSale.id) : undefined),
        date: localSale.date || localSale.created_at || localSale.timestamp || new Date().toISOString(),
        customerId: localSale.customerId ? String(localSale.customerId) : null,
        customerName: localSale.customerName || 'Cliente Ocasional',
        igtfAmount: Number(localSale.igtfAmount !== undefined ? localSale.igtfAmount : (localSale.igtf || 0)),
        paymentMethods: Array.isArray(paymentMethods) ? paymentMethods : undefined,
        items
    };
}

exports.syncOfflineSales = async (req, res) => {
    const { sales } = req.body;
    if (!sales || !Array.isArray(sales) || sales.length === 0) {
        return res.status(400).json({ error: 'Lista de ventas para sincronización vacía o inválida.' });
    }

    const syncedIds = [];
    const errors = [];
    const allSyncedItems = [];
    let lastProcessedSale = null;
    const defaultCompanyId = String(process.env.DEFAULT_COMPANY_ID || '2');
    const reqUser = {
        ...req.user,
        companyId: String(req.user?.companyId || defaultCompanyId),
        id: String(req.user?.id || 'system')
    };

    // Pre-cargar IDs existentes en 1 sola consulta en lote (evita N SELECT findOne secuenciales)
    const normalizedBatch = sales.map((localSale) => ({ localSale, normalized: normalizeOfflineSalePayload(localSale) }));
    const candidateIds = normalizedBatch.map((b) => b.normalized.id).filter(Boolean);
    const existingSaleIds = new Set();
    if (candidateIds.length > 0) {
        try {
            const { Op } = require('sequelize');
            const existingRows = await Sale.findAll({
                where: { id: { [Op.in]: candidateIds }, companyId: reqUser.companyId },
                attributes: ['id'],
                raw: true
            });
            for (const row of (existingRows || [])) {
                if (row?.id) existingSaleIds.add(String(row.id));
            }
        } catch (_) {
            // Fallback por elemento si falla el pre-chequeo
        }
    }

    for (const { localSale, normalized } of normalizedBatch) {
        try {
            if (!normalized.id) {
                throw new Error('La venta offline debe incluir un identificador único (id).');
            }

            if (existingSaleIds.has(String(normalized.id))) {
                syncedIds.push(localSale.id);
                continue;
            }

            const processed = await SaleService.processSale(reqUser, normalized, {
                bypassCreditLimit: false,
                bypassStockCheck: true,
                bypassShiftCheck: true,
                isOfflineSync: true,
                suppressLanBroadcast: true
            });

            syncedIds.push(localSale.id);
            existingSaleIds.add(String(normalized.id));
            if (processed) lastProcessedSale = processed;
            if (Array.isArray(normalized.items)) {
                for (const it of normalized.items) {
                    const rawId = String(it.productId || it.id || '').trim();
                    const cleanId = rawId.replace(/__bulk$|__mid$|__pres_.*$|__wpres_.*$|__srv_.*$/, '');
                    if (!cleanId) continue;
                    const mult = Math.max(1, Number(it.factorConversion || it.unitsMultiplier || (it.isBulk ? it.unitsPerBulk : (it.isMidBulk ? it.unitsPerMidBulk : 1)) || 1));
                    allSyncedItems.push({
                        productId: cleanId,
                        quantity: (Number(it.quantity) || 1) * mult,
                        name: it.name
                    });
                }
            }
        } catch (itemErr) {
            console.error(`Error procesando venta offline ID ${localSale?.id}:`, itemErr.message);
            errors.push({ id: localSale?.id, error: itemErr.message });
        }
    }

    // Consolidar 1 emisión Socket.IO y 1 broadcast LAN por lote completo
    try {
        const io = req.app?.get('io');
        if (io && lastProcessedSale) {
            io.to(reqUser.companyId).emit('sale_completed', {
                ...(lastProcessedSale?.toJSON ? lastProcessedSale.toJSON() : lastProcessedSale),
                batchSyncedCount: syncedIds.length
            });
            io.to(reqUser.companyId).emit('inventory_changed', {
                source: 'offline_sales_batch',
                count: syncedIds.length,
                timestamp: Date.now()
            });
        }
        if (allSyncedItems.length > 0) {
            const sourceTerminalId = sales.find(s => s?.terminalId)?.terminalId || req.headers['x-terminal-id'] || null;
            const batchEventId = syncedIds.length > 0
                ? `sync_batch_${syncedIds.join('_')}`
                : `sync_batch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
            LANClusterService.broadcastLANEvent('lan_stock_update', {
                eventId: batchEventId,
                companyId: String(reqUser.companyId),
                sourceTerminalId,
                items: allSyncedItems,
                timestamp: Date.now()
            });
        }
    } catch (lanErr) {
        console.warn('[SyncController] Aviso difundiendo actualización de stock LAN:', lanErr.message);
    }

    return res.json({ success: true, syncedIds, errors });
};
