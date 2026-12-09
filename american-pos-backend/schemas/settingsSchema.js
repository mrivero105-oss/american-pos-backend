const { z } = require('zod');

const positiveRateSchema = z.object({
    body: z.object({
        rate: z.coerce.number().positive('La tasa debe ser mayor a 0').max(100000000),
        euroRate: z.coerce.number().positive('La tasa de Euro debe ser mayor a 0').max(100000000).optional(),
        currencyMode: z.enum(['BOTH', 'SINGLE', 'USD', 'VES']).or(z.string().trim().max(20)).optional(),
        autoUpdateRate: z.boolean().optional()
    })
});

const taxesSchema = z.object({
    body: z.object({
        ivaEnabled: z.boolean().optional(),
        ivaRate: z.coerce.number().min(0).max(100).optional(),
        igtfEnabled: z.boolean().optional(),
        igtfRate: z.coerce.number().min(0).max(100).optional()
    }).passthrough()
});

const paymentMethodsSchema = z.object({
    body: z.object({
        paymentMethods: z.array(z.object({
            id: z.string().trim().min(1).max(80),
            name: z.string().trim().min(1).max(120)
        }).passthrough())
    })
});

const setupSchema = z.object({
    body: z.object({
        country: z.string().trim().min(1, 'El país es requerido').max(80),
        businessName: z.string().trim().max(200).optional()
    }).passthrough()
});

const regionSchema = z.object({
    body: z.object({
        country: z.string().trim().min(1, 'País requerido').max(80)
    })
});

const autoLaunchSchema = z.object({
    body: z.object({
        enabled: z.boolean()
    })
});

const printRawSchema = z.object({
    body: z.object({
        printerName: z.string().trim().max(200).nullable().optional(),
        content: z.string().min(1, 'Contenido de impresión requerido').max(200000),
        printMode: z.string().trim().max(40).optional(),
        autoPrint: z.boolean().optional()
    })
});

const networkPrinterSchema = z.object({
    body: z.object({
        ip: z.string().trim().min(1).max(255).optional(),
        host: z.string().trim().min(1).max(255).optional(),
        port: z.coerce.number().int().min(1).max(65535).optional(),
        type: z.string().trim().max(40).optional()
    }).passthrough()
});

const dbConfigSchema = z.object({
    body: z.object({
        mode: z.enum(['server', 'client']).optional(),
        dialect: z.enum(['postgres']).optional(),
        host: z.string().trim().max(255).optional(),
        port: z.coerce.number().int().min(1).max(65535).optional(),
        database: z.string().trim().min(1).max(63).regex(/^[a-zA-Z0-9_]+$/, 'Nombre de BD inválido').optional(),
        user: z.string().trim().min(1).max(63).optional(),
        password: z.string().max(256).nullable().optional()
    })
});

const bcvSyncSchema = z.object({
    body: z.object({}).passthrough().optional()
});

const businessSettingsSchema = z.object({
    body: z.object({}).passthrough()
});

const emailTestSchema = z.object({
    body: z.object({
        user: z.string().trim().min(1, 'Usuario de correo requerido').max(200),
        pass: z.string().min(1, 'Contraseña de aplicación requerida').max(256)
    }).passthrough()
});

const testNetworkPrinterSchema = z.object({
    body: z.object({
        host: z.string().trim().min(1, 'IP de impresora requerida').max(255),
        port: z.coerce.number().int().min(1).max(65535).optional()
    }).passthrough()
});

const testClusterPrintersSchema = z.object({
    body: z.object({
        networkHost: z.string().trim().max(255).optional().nullable(),
        networkPort: z.coerce.number().int().min(1).max(65535).optional()
    }).passthrough().optional()
});

const printNetworkRawSchema = z.object({
    body: z.object({
        ip: z.string().trim().max(255).optional().nullable(),
        host: z.string().trim().max(255).optional().nullable(),
        port: z.coerce.number().int().min(1).max(65535).optional(),
        dataBase64: z.string().max(1_500_000).optional().nullable(),
        content: z.string().max(500_000).optional().nullable()
    }).passthrough()
});

const openDrawerSchema = z.object({
    body: z.object({
        printerName: z.string().max(200).optional().nullable(),
        sequence: z.union([z.string().max(128), z.array(z.number().int().min(0).max(255)).max(32)]).optional().nullable(),
        supervisorApprovalId: z.string().max(128).optional().nullable(),
        autoPrint: z.boolean().optional()
    }).passthrough().optional()
});

const scaleCommandSchema = z.object({
    body: z.object({
        port: z.string().trim().max(32).optional()
    }).passthrough().optional()
});

const mobileRemoteUrlSchema = z.object({
    body: z.object({
        funnelUrl: z.string().max(512).optional().nullable(),
        url: z.string().max(512).optional().nullable()
    }).passthrough()
});

const customerDisplaySchema = z.object({
    body: z.object({}).passthrough()
});

const customerDisplayUploadSchema = z.object({
    body: z.object({}).passthrough().optional()
});

module.exports = {
    positiveRateSchema,
    taxesSchema,
    paymentMethodsSchema,
    setupSchema,
    regionSchema,
    autoLaunchSchema,
    printRawSchema,
    networkPrinterSchema,
    dbConfigSchema,
    bcvSyncSchema,
    businessSettingsSchema,
    emailTestSchema,
    testNetworkPrinterSchema,
    testClusterPrintersSchema,
    printNetworkRawSchema,
    openDrawerSchema,
    scaleCommandSchema,
    mobileRemoteUrlSchema,
    customerDisplaySchema,
    customerDisplayUploadSchema
};
