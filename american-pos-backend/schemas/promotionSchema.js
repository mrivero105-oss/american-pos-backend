const { z } = require('zod');

const evaluatePromotionsSchema = z.object({
    body: z.object({
        items: z.array(z.object({}).passthrough()).max(1000).default([]),
        paymentMethod: z.string().max(64).optional().nullable()
    }).passthrough()
});

const createPromotionSchema = z.object({
    body: z.object({
        name: z.string().trim().min(1, 'El nombre de la promoción es requerido').max(160),
        type: z.string().trim().min(1).max(64).optional(),
        discountValue: z.coerce.number().min(0).max(1000000000).optional(),
        discountPercentage: z.coerce.number().min(0).max(100).optional(),
        isActive: z.boolean().optional()
    }).passthrough()
});

const updatePromotionSchema = z.object({
    params: z.object({
        id: z.string().trim().min(1).max(128)
    }),
    body: z.object({
        name: z.string().trim().min(1).max(160).optional(),
        type: z.string().trim().min(1).max(64).optional(),
        discountValue: z.coerce.number().min(0).max(1000000000).optional(),
        discountPercentage: z.coerce.number().min(0).max(100).optional(),
        isActive: z.boolean().optional()
    }).passthrough()
});

module.exports = {
    evaluatePromotionsSchema,
    createPromotionSchema,
    updatePromotionSchema
};
