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

const retryFailedOutboxSchema = z.object({
    body: z.object({
        ids: z.array(z.string().uuid()).max(100).optional(),
        processNow: z.boolean().optional()
    }).passthrough().optional()
});

const discardFailedOutboxSchema = z.object({
    body: z.object({
        ids: z.array(z.string().uuid()).min(1).max(100)
    }).passthrough()
});

module.exports = {
    cloudConfigPutSchema,
    cloudConfigTestSchema,
    offlineSalesSyncSchema,
    cloudFullSyncSchema,
    retryFailedOutboxSchema,
    discardFailedOutboxSchema
};
