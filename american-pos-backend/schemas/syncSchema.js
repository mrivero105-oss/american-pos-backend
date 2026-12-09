const { z } = require('zod');

const cloudConfigPutSchema = z.object({
    body: z.object({
        supabaseUrl: z.string().trim().max(512).optional().nullable(),
        anonKey: z.string().trim().max(4096).optional().nullable(),
        serviceKey: z.string().trim().max(4096).optional().nullable(),
        branchId: z.string().trim().max(128).optional().nullable(),
        claimOwnership: z.boolean().optional()
    }).passthrough()
});

const cloudConfigTestSchema = z.object({
    body: z.object({
        supabaseUrl: z.string().trim().max(512).optional().nullable(),
        serviceKey: z.string().trim().max(4096).optional().nullable(),
        anonKey: z.string().trim().max(4096).optional().nullable()
    }).passthrough()
});

const offlineSalesSyncSchema = z.object({
    body: z.union([
        z.array(z.object({}).passthrough()).max(500),
        z.object({
            sales: z.array(z.object({}).passthrough()).max(500).optional()
        }).passthrough()
    ])
});

const cloudFullSyncSchema = z.object({
    body: z.object({}).passthrough().optional()
});

module.exports = {
    cloudConfigPutSchema,
    cloudConfigTestSchema,
    offlineSalesSyncSchema,
    cloudFullSyncSchema
};
