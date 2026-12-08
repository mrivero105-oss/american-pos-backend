const { z } = require('zod');

const refundItemSchema = z.object({
    productId: z.union([z.string().min(1).max(128), z.number()]).optional(),
    id: z.union([z.string().min(1).max(128), z.number()]).optional(),
    quantity: z.coerce.number().positive('La cantidad a devolver debe ser mayor a 0').max(1000000),
    price: z.coerce.number().min(0).max(1000000000).optional(),
    reason: z.string().max(500).optional().nullable()
}).passthrough();

const createRefundSchema = z.object({
    body: z.object({
        saleId: z.union([z.string().min(1).max(128), z.number()]),
        items: z.array(refundItemSchema).min(1, 'Debe incluir al menos un producto a devolver').max(500).optional(),
        reason: z.string().max(1000).optional().nullable(),
        refundMethod: z.string().max(64).optional().nullable(),
        paymentMethod: z.string().max(64).optional().nullable(),
        amount: z.coerce.number().min(0).max(1000000000).optional(),
        supervisorPin: z.string().max(64).optional().nullable(),
        restock: z.boolean().optional()
    }).passthrough()
});

module.exports = { createRefundSchema };
