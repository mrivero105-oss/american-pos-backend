const { z } = require('zod');

const closePeriodSchema = z.object({
    body: z.object({
        year: z.coerce.number().int().min(2000).max(2100),
        month: z.coerce.number().int().min(1).max(12),
        notes: z.string().max(1000).optional().nullable()
    }).passthrough()
});

const reopenPeriodSchema = z.object({
    body: z.object({
        year: z.coerce.number().int().min(2000).max(2100),
        month: z.coerce.number().int().min(1).max(12),
        reason: z.string().max(1000).optional().nullable()
    }).passthrough()
});

const setCommissionRateSchema = z.object({
    body: z.object({
        userId: z.union([z.string().trim().min(1).max(128), z.number()]),
        year: z.coerce.number().int().min(2000).max(2100),
        month: z.coerce.number().int().min(1).max(12),
        rate: z.coerce.number().min(0).max(100),
        notes: z.string().max(1000).optional().nullable()
    }).passthrough()
});

const settleCommissionSchema = z.object({
    params: z.object({
        id: z.string().trim().min(1).max(128)
    }),
    body: z.object({
        notes: z.string().max(1000).optional().nullable()
    }).passthrough().optional()
});

module.exports = {
    closePeriodSchema,
    reopenPeriodSchema,
    setCommissionRateSchema,
    settleCommissionSchema
};
