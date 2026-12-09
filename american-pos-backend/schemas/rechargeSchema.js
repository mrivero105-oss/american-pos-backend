const { z } = require('zod');

const idParam = z.object({ id: z.string().trim().min(1).max(128) });

const createRechargeSchema = z.object({
    body: z.object({
        id: z.string().max(128).optional(),
        operator: z.string().max(64).optional(),
        operadora: z.string().max(64).optional(),
        phoneNumber: z.string().max(32).optional(),
        telefono: z.string().max(32).optional(),
        nominalAmountBs: z.coerce.number().min(0).max(1000000000).optional(),
        montoNominal: z.coerce.number().min(0).max(1000000000).optional(),
        serviceFeePercent: z.coerce.number().min(0).max(500).optional(),
        porcentajeComision: z.coerce.number().min(0).max(500).optional(),
        serviceFeeBs: z.coerce.number().min(0).max(1000000000).optional(),
        totalChargedBs: z.coerce.number().min(0).max(1000000000).optional(),
        exchangeRate: z.coerce.number().positive().max(1000000000).optional(),
        amount: z.coerce.number().min(0).max(1000000000).optional(),
        amountBs: z.coerce.number().min(0).max(1000000000).optional(),
        amountUsd: z.coerce.number().min(0).max(1000000000).optional()
    }).passthrough()
});

const completeRechargeSchema = z.object({
    params: idParam,
    body: z.object({
        reference: z.string().max(128).optional().nullable(),
        notes: z.string().max(500).optional().nullable()
    }).passthrough().optional()
});

const cancelRechargeSchema = z.object({
    params: idParam,
    body: z.object({
        reason: z.string().max(500).optional().nullable()
    }).passthrough().optional()
});

const walletBalanceSchema = z.object({
    body: z.object({
        balanceBs: z.coerce.number().min(0).max(1000000000000).optional(),
        saldo: z.coerce.number().min(0).max(1000000000000).optional()
    }).passthrough()
});

module.exports = {
    createRechargeSchema,
    completeRechargeSchema,
    cancelRechargeSchema,
    walletBalanceSchema
};
