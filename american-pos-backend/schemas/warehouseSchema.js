const { z } = require('zod');

const idParam = z.object({ id: z.string().trim().min(1).max(128) });

const createWarehouseSchema = z.object({
    body: z.object({
        name: z.string().trim().min(1, 'Nombre de almacén requerido').max(160),
        code: z.string().trim().max(64).optional().nullable(),
        branchId: z.string().max(128).optional().nullable(),
        isActive: z.boolean().optional()
    }).passthrough()
});

const updateWarehouseSchema = z.object({
    params: idParam,
    body: z.object({
        name: z.string().trim().min(1).max(160).optional(),
        code: z.string().trim().max(64).optional().nullable(),
        isActive: z.boolean().optional()
    }).passthrough()
});

const adjustWarehouseStockSchema = z.object({
    params: idParam,
    body: z.object({
        productId: z.union([z.string().trim().min(1).max(128), z.number()]),
        newQuantity: z.coerce.number().min(-10000000).max(100000000),
        reason: z.string().max(500).optional().nullable()
    }).passthrough()
});

const createTransferSchema = z.object({
    body: z.object({
        fromWarehouseId: z.string().trim().min(1).max(128),
        toWarehouseId: z.string().trim().min(1).max(128),
        items: z.array(z.object({
            productId: z.union([z.string().min(1).max(128), z.number()]),
            quantity: z.coerce.number().positive().max(10000000)
        }).passthrough()).min(1, 'Debe incluir al menos un ítem en el traslado').max(2000),
        notes: z.string().max(1000).optional().nullable()
    }).passthrough()
});

const dispatchTransferSchema = z.object({
    params: idParam,
    body: z.object({}).passthrough().optional()
});

const receiveTransferSchema = z.object({
    params: idParam,
    body: z.object({
        receivedItems: z.array(z.object({}).passthrough()).max(2000).optional(),
        notes: z.string().max(1000).optional().nullable()
    }).passthrough()
});

const createInventoryCountSchema = z.object({
    body: z.object({
        warehouseId: z.string().trim().min(1, 'warehouseId es requerido').max(128),
        countedBy: z.string().max(128).optional().nullable(),
        blindCount: z.boolean().optional()
    }).passthrough()
});

const updateCountProgressSchema = z.object({
    params: idParam,
    body: z.object({
        items: z.array(z.object({}).passthrough()).max(10000),
        notes: z.string().max(1000).optional().nullable()
    }).passthrough()
});

const applyInventoryCountSchema = z.object({
    params: idParam,
    body: z.object({
        notes: z.string().max(1000).optional().nullable()
    }).passthrough().optional()
});

const createPriceListSchema = z.object({
    body: z.object({
        name: z.string().trim().min(1, 'Nombre de lista requerido').max(160),
        description: z.string().max(500).optional().nullable(),
        isActive: z.boolean().optional()
    }).passthrough()
});

const updatePriceListSchema = z.object({
    params: idParam,
    body: z.object({
        name: z.string().trim().min(1).max(160).optional(),
        description: z.string().max(500).optional().nullable(),
        isActive: z.boolean().optional()
    }).passthrough()
});

const setPriceListProductSchema = z.object({
    params: idParam,
    body: z.object({
        productId: z.union([z.string().trim().min(1).max(128), z.number()]),
        price: z.coerce.number().min(0).max(1000000000),
        minQuantity: z.coerce.number().min(0).max(10000000).optional()
    }).passthrough()
});

module.exports = {
    createWarehouseSchema,
    updateWarehouseSchema,
    adjustWarehouseStockSchema,
    createTransferSchema,
    dispatchTransferSchema,
    receiveTransferSchema,
    createInventoryCountSchema,
    updateCountProgressSchema,
    applyInventoryCountSchema,
    createPriceListSchema,
    updatePriceListSchema,
    setPriceListProductSchema
};
