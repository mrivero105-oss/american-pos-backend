const { z } = require('zod');

const startWhatsappSchema = z.object({
    body: z.object({
        forceRestart: z.boolean().optional()
    }).passthrough().optional()
});

const logoutWhatsappSchema = z.object({
    body: z.object({}).passthrough().optional()
});

const sendOrderWhatsappSchema = z.object({
    body: z.object({
        supplierId: z.union([z.string().max(128), z.number()]).optional().nullable(),
        orderId: z.union([z.string().max(128), z.number()]).optional().nullable(),
        phone: z.string().max(40).optional().nullable(),
        items: z.array(z.object({}).passthrough()).max(1000).optional(),
        notes: z.string().max(2000).optional().nullable(),
        total: z.coerce.number().min(0).max(1000000000).optional(),
        referenceNumber: z.string().max(128).optional().nullable()
    }).passthrough()
});

const sendDirectWhatsappSchema = z.object({
    body: z.object({
        phone: z.string().trim().min(6, 'Teléfono requerido').max(40),
        message: z.string().trim().min(1, 'Mensaje requerido').max(8000)
    }).passthrough()
});

const sendMediaWhatsappSchema = z.object({
    body: z.object({
        phone: z.string().trim().min(6, 'Teléfono requerido').max(40),
        imageBase64: z.string().min(16, 'Imagen requerida').max(20_000_000),
        mimeType: z.string().max(80).optional(),
        caption: z.string().max(4000).optional(),
        filename: z.string().max(200).optional()
    }).passthrough()
});

module.exports = {
    startWhatsappSchema,
    logoutWhatsappSchema,
    sendOrderWhatsappSchema,
    sendDirectWhatsappSchema,
    sendMediaWhatsappSchema
};
