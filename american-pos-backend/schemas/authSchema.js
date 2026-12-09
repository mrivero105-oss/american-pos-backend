const { z } = require('zod');

const nonEmptySecret = z.union([
    z.string().min(1, 'Campo requerido').max(256),
    z.number().transform(String)
]);

const loginSchema = z.object({
    body: z.object({
        username: z.string().trim().min(1).max(160).optional(),
        email: z.string().trim().min(1).max(160).optional(),
        password: nonEmptySecret
    }).refine(
        (d) => Boolean((d.username && d.username.length > 0) || (d.email && d.email.length > 0)),
        { message: 'Debe proporcionar usuario o correo electrónico' }
    )
});

const quickUnlockSchema = z.object({
    body: z.object({
        pinOrPassword: nonEmptySecret
    })
});

const supervisorAuthorizeSchema = z.object({
    body: z.object({
        supervisorId: z.string().trim().min(1, 'Supervisor requerido').max(100),
        pin: nonEmptySecret.optional(),
        biometricToken: z.string().max(512).optional(),
        challengeId: z.string().trim().min(1).max(128).optional(),
        signature: z.string().trim().min(1).max(512).optional(),
        isBiometric: z.boolean().optional(),
        actionType: z.string().trim().min(1).max(120).optional(),
        referenceId: z.union([z.string(), z.number(), z.null()]).optional(),
        metadata: z.record(z.unknown()).optional()
    })
});

const changePinSchema = z.object({
    body: z.object({
        oldPin: nonEmptySecret,
        newPin: nonEmptySecret
    })
});

const setQuickPinSchema = z.object({
    body: z.object({
        pin: nonEmptySecret,
        currentPassword: nonEmptySecret.optional()
    })
});

const initialSetupSchema = z.object({
    body: z.object({
        name: z.string().trim().min(2, 'Ingresa el nombre del administrador (mínimo 2 caracteres)').max(100),
        username: z.string().trim()
            .min(3, 'El usuario debe tener al menos 3 caracteres')
            .max(50, 'El usuario es demasiado largo')
            .regex(/^[a-zA-Z0-9._-]+$/, 'El usuario solo puede contener letras, números, puntos, guiones o guion bajo'),
        email: z.string().trim().email('Correo electrónico inválido').max(160).optional().or(z.literal('')),
        password: z.string().min(6, 'La contraseña debe tener al menos 6 caracteres').max(128)
    })
});

const logoutSchema = z.object({
    body: z.object({}).passthrough().optional()
});

const biometricChallengeSchema = z.object({
    body: z.object({
        userId: z.union([z.string().max(128), z.number()]).optional().nullable(),
        username: z.string().max(160).optional().nullable()
    }).passthrough().optional()
});

const biometricRegisterSchema = z.object({
    body: z.object({
        publicKeySpki: z.string().max(4096).optional().nullable(),
        deviceName: z.string().max(200).optional().nullable()
    }).passthrough().optional()
});

const biometricLoginSchema = z.object({
    body: z.object({
        userId: z.union([z.string().max(128), z.number()]).optional().nullable(),
        username: z.string().max(160).optional().nullable(),
        challengeId: z.string().max(128).optional().nullable(),
        signature: z.string().max(1024).optional().nullable()
    }).passthrough()
});

module.exports = {
    loginSchema,
    quickUnlockSchema,
    supervisorAuthorizeSchema,
    changePinSchema,
    setQuickPinSchema,
    initialSetupSchema,
    logoutSchema,
    biometricChallengeSchema,
    biometricRegisterSchema,
    biometricLoginSchema
};
