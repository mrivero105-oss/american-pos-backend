const { z } = require('zod');

const aiQuerySchema = z.object({
    body: z.object({
        query: z.string().trim().min(1, 'La consulta es requerida').max(4000),
        history: z.array(z.object({}).passthrough()).max(100).optional(),
        context: z.object({}).passthrough().optional()
    }).passthrough()
});

const aiManagerAnalyzeSchema = z.object({
    body: z.object({}).passthrough().optional()
});

const aiCrossSellingSchema = z.object({
    body: z.object({
        cartItems: z.array(z.object({}).passthrough()).max(500).optional()
    }).passthrough()
});

module.exports = {
    aiQuerySchema,
    aiManagerAnalyzeSchema,
    aiCrossSellingSchema
};
