const { z } = require('zod');

const idParam = z.object({ id: z.string().trim().min(1).max(128) });

const createServiceOrderSchema = z.object({
    body: z.object({
        orderData: z.union([z.string().max(50000), z.object({}).passthrough()]).optional()
    }).passthrough().optional()
});

const updateServiceStatusSchema = z.object({
    params: idParam,
    body: z.object({
        status: z.enum(['RECEIVED', 'IN_PROGRESS', 'READY', 'DELIVERED', 'CANCELLED'])
    }).passthrough()
});

const addServicePaymentSchema = z.object({
    params: idParam,
    body: z.object({
        amount: z.coerce.number().positive('Monto de pago inválido').max(1000000000),
        method: z.string().max(64).optional().nullable(),
        reference: z.string().max(128).optional().nullable()
    }).passthrough()
});

const finalizeServiceOrderSchema = z.object({
    params: idParam,
    body: z.object({
        paymentData: z.object({}).passthrough().optional().nullable(),
        customerName: z.string().max(200).optional().nullable(),
        seller: z.string().max(128).optional().nullable()
    }).passthrough().optional()
});

module.exports = {
    createServiceOrderSchema,
    updateServiceStatusSchema,
    addServicePaymentSchema,
    finalizeServiceOrderSchema
};
