const { z } = require('zod');

const createSupplierSchema = z.object({
    body: z.object({
        name: z.string().trim().min(1, 'Nombre de proveedor requerido').max(200),
        contactName: z.string().trim().max(160).optional(),
        contact: z.string().trim().max(160).optional(),
        phone: z.string().trim().max(60).optional(),
        email: z.string().trim().max(180).optional(),
        address: z.string().trim().max(400).optional(),
        rif: z.string().trim().max(60).optional(),
        category: z.string().trim().max(120).optional(),
        notes: z.string().max(2000).optional(),
        creditLimit: z.coerce.number().min(0).optional(),
        debt: z.coerce.number().min(0).optional(),
        creditBalance: z.coerce.number().optional()
    }).passthrough()
});

const updateSupplierSchema = z.object({
    body: z.object({
        name: z.string().trim().min(1).max(200).optional(),
        contactName: z.string().trim().max(160).optional(),
        contact: z.string().trim().max(160).optional(),
        phone: z.string().trim().max(60).optional(),
        email: z.string().trim().max(180).optional(),
        address: z.string().trim().max(400).optional(),
        rif: z.string().trim().max(60).optional(),
        category: z.string().trim().max(120).optional(),
        notes: z.string().max(2000).optional()
    }).passthrough()
});

const supplierInvoiceSchema = z.object({
    body: z.object({
        supplierId: z.string().trim().min(1, 'ID de proveedor requerido').max(100),
        amount: z.coerce.number().positive('El monto de la factura debe ser mayor a 0'),
        referenceNumber: z.string().trim().max(100).optional(),
        arrivalDate: z.string().trim().max(40).optional(),
        dueDate: z.string().trim().max(40).nullable().optional(),
        exchangeRate: z.coerce.number().positive().optional(),
        notes: z.string().max(1000).optional(),
        currency: z.string().trim().max(16).optional(),
        invoiceUrl: z.string().trim().max(500).optional()
    }).passthrough()
});

const supplierPaymentSchema = z.object({
    body: z.object({
        amount: z.coerce.number().positive('El monto del pago debe ser mayor a 0'),
        paymentMethod: z.string().trim().max(60).optional(),
        currency: z.string().trim().max(16).optional(),
        exchangeRate: z.coerce.number().positive().optional(),
        notes: z.string().max(1000).optional(),
        description: z.string().max(1000).optional(),
        referenceNumber: z.string().trim().max(120).optional()
    }).passthrough()
});

const supplierProductsSyncSchema = z.object({
    body: z.object({
        productIds: z.array(z.string().trim().min(1).max(100))
    })
});

const downloadSupplierLogoSchema = z.object({
    body: z.object({
        imageUrl: z.string().trim().min(1, 'URL de imagen requerida').max(2048),
        supplierId: z.union([z.string().max(128), z.number()]).optional().nullable()
    }).passthrough()
});

const scanSupplierInvoiceSchema = z.object({
    body: z.object({
        deviceId: z.string().max(256).optional().nullable(),
        dpi: z.coerce.number().int().min(72).max(1200).optional(),
        colorMode: z.string().max(32).optional().nullable()
    }).passthrough().optional()
});

const analyzeSupplierInvoiceSchema = z.object({
    body: z.object({
        invoiceUrl: z.string().max(2048).optional().nullable()
    }).passthrough().optional()
});

const bulkImportSuppliersSchema = z.object({
    body: z.union([
        z.array(z.object({}).passthrough()).min(1).max(5000),
        z.object({
            suppliers: z.array(z.object({}).passthrough()).min(1).max(5000)
        }).passthrough()
    ])
});

module.exports = {
    createSupplierSchema,
    updateSupplierSchema,
    supplierInvoiceSchema,
    supplierPaymentSchema,
    supplierProductsSyncSchema,
    downloadSupplierLogoSchema,
    scanSupplierInvoiceSchema,
    analyzeSupplierInvoiceSchema,
    bulkImportSuppliersSchema
};
