const { z } = require('zod');

const idParam = z.object({ id: z.string().trim().min(1).max(128) });
const emptyOrPassthroughBody = z.object({}).passthrough().optional();

// audit.js
const resolveAllAlertsSchema = z.object({
    body: z.object({
        resolutionNotes: z.string().max(1000).optional().nullable()
    }).passthrough().optional()
});

const resolveAlertSchema = z.object({
    params: idParam,
    body: z.object({
        status: z.string().max(40).optional(),
        resolutionNotes: z.string().max(1000).optional().nullable()
    }).passthrough().optional()
});

// messages.js
const createMessageSchema = z.object({
    body: z.object({
        content: z.string().max(4000).optional().nullable(),
        targetRole: z.string().max(64).optional().nullable(),
        type: z.string().max(40).optional().nullable(),
        fileUrl: z.string().max(2048).optional().nullable()
    }).passthrough()
});

const uploadMessageFileSchema = z.object({
    body: emptyOrPassthroughBody
});

const markMessagesReadSchema = z.object({
    body: z.object({
        messageIds: z.array(z.string().max(128)).max(500).optional()
    }).passthrough().optional()
});

// telemetry.js
const telemetryOtaStatsSchema = z.object({
    body: z.object({}).passthrough().optional()
});

const telemetryMobileEventsSchema = z.object({
    body: z.union([
        z.object({}).passthrough(),
        z.array(z.object({}).passthrough()).max(200)
    ]).optional()
});

// quotations.js
const createQuotationSchema = z.object({
    body: z.object({
        id: z.union([z.string().max(128), z.number()]).optional(),
        items: z.array(z.object({}).passthrough()).max(1000).optional(),
        total: z.coerce.number().min(0).max(1000000000).optional()
    }).passthrough()
});

const updateQuotationSchema = z.object({
    params: idParam,
    body: z.object({
        items: z.array(z.object({}).passthrough()).max(1000).optional(),
        total: z.coerce.number().min(0).max(1000000000).optional()
    }).passthrough()
});

const convertQuotationSchema = z.object({
    params: idParam,
    body: z.object({
        recalculatePrices: z.boolean().optional(),
        convertedSaleId: z.string().max(128).optional().nullable()
    }).passthrough().optional()
});

// lanCluster.js
const lanBroadcastSaleSchema = z.object({
    body: z.object({
        saleData: z.object({}).passthrough().optional(),
        sale: z.object({}).passthrough().optional()
    }).passthrough()
});

const lanQuarantineResolveSchema = z.object({
    params: idParam,
    body: z.object({
        action: z.enum(['APPROVE', 'FORCE_APPROVE', 'DISCARD', 'approve', 'force_approve', 'discard']),
        forceStockDeduction: z.boolean().optional()
    }).passthrough()
});

// reports.js
const pgAnalyticsRefreshSchema = z.object({
    body: emptyOrPassthroughBody
});

// publicAi.js
const publicAiQuerySchema = z.object({
    body: z.object({
        companyId: z.string().min(1, 'El ID de compañía es requerido').max(128),
        query: z.string().min(1, 'El query no puede estar vacío').max(1000, 'El query es demasiado largo'),
        history: z.array(z.object({
            role: z.enum(['user', 'model']),
            content: z.string().max(4000)
        })).max(50).optional().default([])
    })
});

// stockAlerts.js
const resolveStockAlertSchema = z.object({
    params: idParam,
    body: emptyOrPassthroughBody
});

// scanner.js
const scannerScanSchema = z.object({
    body: z.object({
        deviceId: z.string().max(256).optional().nullable(),
        dpi: z.coerce.number().int().min(72).max(1200).optional(),
        colorMode: z.string().max(32).optional().nullable()
    }).passthrough().optional()
});

module.exports = {
    resolveAllAlertsSchema,
    resolveAlertSchema,
    createMessageSchema,
    uploadMessageFileSchema,
    markMessagesReadSchema,
    telemetryOtaStatsSchema,
    telemetryMobileEventsSchema,
    createQuotationSchema,
    updateQuotationSchema,
    convertQuotationSchema,
    lanBroadcastSaleSchema,
    lanQuarantineResolveSchema,
    pgAnalyticsRefreshSchema,
    publicAiQuerySchema,
    resolveStockAlertSchema,
    scannerScanSchema
};
