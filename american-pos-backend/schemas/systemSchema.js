const { z } = require('zod');

const quarantineActionSchema = z.object({
    params: z.object({
        id: z.string().trim().min(1).max(128)
    }),
    body: z.object({
        action: z.enum(['reprocess', 'force_approve', 'approve', 'retry', 'reject', 'discard', 'resolve', 'delete']),
        supervisorPin: z.string().max(64).optional().nullable(),
        auditNote: z.string().max(1000).optional().nullable()
    }).passthrough()
});

const stressTriggerSchema = z.object({
    body: z.object({
        iterations: z.coerce.number().int().min(1).max(200).optional()
    }).passthrough().optional()
});

const updaterConfigSchema = z.object({
    body: z.object({
        githubOwner: z.string().trim().min(1).max(128),
        githubRepo: z.string().trim().min(1).max(128),
        autoUpdateEnabled: z.boolean().optional()
    }).passthrough()
});

const updaterTriggerSchema = z.object({
    body: z.object({
        mode: z.enum(['git', 'release', 'desktop']).optional()
    }).passthrough().optional()
});

const maintenanceRunSchema = z.object({
    body: z.object({
        daysOld: z.coerce.number().int().min(7).max(3650).optional()
    }).passthrough().optional()
});

const emptySystemBodySchema = z.object({
    body: z.object({}).passthrough().optional()
});

const testOwnerAlertSchema = z.object({
    body: z.object({
        ownerPhone: z.string().max(40).optional().nullable(),
        ownerWhatsappPhone: z.string().max(40).optional().nullable(),
        telegramBotToken: z.string().max(256).optional().nullable(),
        ownerTelegramBotToken: z.string().max(256).optional().nullable(),
        telegramChatId: z.union([z.string().max(64), z.number()]).optional().nullable(),
        ownerTelegramChatId: z.union([z.string().max(64), z.number()]).optional().nullable()
    }).passthrough().optional()
});

module.exports = {
    quarantineActionSchema,
    stressTriggerSchema,
    updaterConfigSchema,
    updaterTriggerSchema,
    maintenanceRunSchema,
    emptySystemBodySchema,
    testOwnerAlertSchema
};
