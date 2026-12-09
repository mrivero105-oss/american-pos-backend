const { z } = require('zod');

const exploreBackupSchema = z.object({
    body: z.object({
        customPath: z.string().trim().max(500).optional()
    }).optional().default({})
});

const encryptBackupSchema = z.object({
    body: z.object({
        filename: z.string().trim().min(1, 'Nombre de archivo requerido').max(255),
        password: z.string().max(256).optional()
    })
});

const restorePathSchema = z.object({
    body: z.object({
        filePath: z.string().trim().min(1, 'Ruta de respaldo requerida').max(600)
    })
});

const cloudMirrorSyncSchema = z.object({
    body: z.object({
        filename: z.string().trim().max(255).optional()
    }).optional().default({})
});

const cloudMirrorConfigSchema = z.object({
    body: z.object({
        enabled: z.boolean().optional(),
        mirrorPath: z.string().max(600).optional().nullable(),
        autoSync: z.boolean().optional()
    }).passthrough().optional().default({})
});

const cloudMirrorBrowseSchema = z.object({
    body: z.object({
        initialDir: z.string().max(600).optional().nullable()
    }).passthrough().optional().default({})
});

const uploadBackupSchema = z.object({
    body: z.object({}).passthrough().optional()
});

const generateBackupSchema = z.object({
    body: z.object({
        encrypt: z.boolean().optional(),
        password: z.string().max(256).optional().nullable(),
        label: z.string().max(128).optional().nullable()
    }).passthrough().optional()
});

const restoreFilenameSchema = z.object({
    params: z.object({
        filename: z.string().trim().min(1).max(255)
    }),
    body: z.object({
        password: z.string().max(256).optional().nullable()
    }).passthrough().optional()
});

module.exports = {
    exploreBackupSchema,
    encryptBackupSchema,
    restorePathSchema,
    cloudMirrorSyncSchema,
    cloudMirrorConfigSchema,
    cloudMirrorBrowseSchema,
    uploadBackupSchema,
    generateBackupSchema,
    restoreFilenameSchema
};
