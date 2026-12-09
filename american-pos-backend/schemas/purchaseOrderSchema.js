const { z } = require('zod');

const idParam = z.object({ id: z.string().trim().min(1).max(128) });

const createPurchaseOrderSchema = z.object({
    body: z.object({
        supplierId: z.union([z.string().trim().min(1).max(128), z.number()]).optional().nullable(),
        items: z.array(z.object({}).passthrough()).min(1, 'Debe incluir al menos un producto en la orden').max(2000),
        total: z.coerce.number().min(0).max(1000000000).optional(),
        expectedDate: z.string().max(64).optional().nullable(),
        notes: z.string().max(2000).optional().nullable(),
        referenceNumber: z.string().max(128).optional().nullable(),
        status: z.string().max(64).optional(),
        paymentStatus: z.string().max(64).optional(),
        invoiceUrl: z.string().max(2048).optional().nullable()
    }).passthrough()
});

const receivePurchaseOrderSchema = z.object({
    params: idParam,
    body: z.object({
        items: z.array(z.object({}).passthrough()).max(2000).optional(),
        notes: z.string().max(2000).optional().nullable()
    }).passthrough().optional()
});

const cancelPurchaseOrderSchema = z.object({
    params: idParam,
    body: z.object({
        reason: z.string().max(1000).optional().nullable()
    }).passthrough().optional()
});

const payPurchaseOrderSchema = z.object({
    params: idParam,
    body: z.object({
        amount: z.coerce.number().min(0).max(1000000000).optional(),
        paymentMethod: z.string().max(64).optional().nullable(),
        reference: z.string().max(128).optional().nullable(),
        notes: z.string().max(1000).optional().nullable()
    }).passthrough().optional()
});

const updatePaymentStatusSchema = z.object({
    params: idParam,
    body: z.object({
        paymentStatus: z.enum(['pending', 'partial', 'paid', 'overdue', 'cancelled', 'unpaid', 'credit']),
        updateSupplierBalance: z.boolean().optional()
    }).passthrough()
});

const scanInvoicePurchaseSchema = z.object({
    body: z.object({
        deviceId: z.string().max(256).optional().nullable(),
        dpi: z.coerce.number().int().min(72).max(1200).optional(),
        colorMode: z.string().max(32).optional().nullable(),
        supplierId: z.union([z.string().max(128), z.number()]).optional().nullable()
    }).passthrough().optional()
});

const uploadInvoicePurchaseSchema = z.object({
    body: z.object({
        supplierId: z.union([z.string().max(128), z.number()]).optional().nullable()
    }).passthrough().optional()
});

const reconcileInvoicePurchaseSchema = z.object({
    body: z.object({
        invoiceUrl: z.string().max(2048).optional().nullable()
    }).passthrough().optional()
});

const attachInvoicePurchaseSchema = z.object({
    params: idParam,
    body: z.object({
        invoiceUrl: z.string().max(2048).optional().nullable()
    }).passthrough().optional()
});

const sendPurchaseWhatsappSchema = z.object({
    params: idParam,
    body: z.object({
        phone: z.string().max(40).optional().nullable(),
        message: z.string().max(4000).optional().nullable()
    }).passthrough().optional()
});

module.exports = {
    createPurchaseOrderSchema,
    receivePurchaseOrderSchema,
    cancelPurchaseOrderSchema,
    payPurchaseOrderSchema,
    updatePaymentStatusSchema,
    scanInvoicePurchaseSchema,
    uploadInvoicePurchaseSchema,
    reconcileInvoicePurchaseSchema,
    attachInvoicePurchaseSchema,
    sendPurchaseWhatsappSchema
};
