const { z } = require('zod');

const customerSchema = z.object({
    body: z.object({
        name: z.string().trim().min(1, 'El nombre es obligatorio').max(200),
        idDocument: z.string().trim().max(80).nullable().optional(),
        email: z.string().trim().email('Email inválido').nullable().optional().or(z.literal('')),
        phone: z.string().trim().max(60).nullable().optional(),
        address: z.string().trim().max(400).nullable().optional(),
        creditLimit: z.coerce.number().nonnegative().default(0),
        creditLimitDays: z.coerce.number().int().min(0).max(3650).optional(),
        isCreditBlocked: z.boolean().optional(),
        allowOverdueCredit: z.boolean().optional(),
        notes: z.string().max(1000).nullable().optional(),
        isVip: z.boolean().optional(),
        isActive: z.boolean().optional(),
        priceTier: z.string().max(50).nullable().optional(),
        priceListId: z.string().trim().max(128).nullable().optional(),
        customerType: z.enum(['retail', 'contractor', 'company']).optional()
    }).passthrough()
});

const customerUpdateSchema = z.object({
    body: z.object({
        name: z.string().trim().min(1, 'El nombre es obligatorio').max(200).optional(),
        idDocument: z.string().trim().max(80).nullable().optional(),
        email: z.string().trim().email('Email inválido').nullable().optional().or(z.literal('')),
        phone: z.string().trim().max(60).nullable().optional(),
        address: z.string().trim().max(400).nullable().optional(),
        creditLimit: z.coerce.number().nonnegative().optional(),
        creditLimitDays: z.coerce.number().int().min(0).max(3650).optional(),
        isCreditBlocked: z.boolean().optional(),
        allowOverdueCredit: z.boolean().optional(),
        notes: z.string().max(1000).nullable().optional(),
        isVip: z.boolean().optional(),
        isActive: z.boolean().optional(),
        priceTier: z.string().max(50).nullable().optional(),
        priceListId: z.string().trim().max(128).nullable().optional(),
        customerType: z.enum(['retail', 'contractor', 'company']).optional()
    }).passthrough()
});

const customerIdParam = z.object({ id: z.string().trim().min(1).max(128) });

const publicCustomerPaymentSchema = z.object({
    body: z.object({
        payment: z.object({
            customerId: z.union([z.string().trim().min(1).max(128), z.number()]),
            amount: z.coerce.number().positive('El monto del abono debe ser mayor a 0').max(1000000000),
            method: z.string().max(80).optional().nullable(),
            reference: z.string().max(256).optional().nullable(),
            date: z.string().max(64).optional().nullable()
        }).passthrough()
    }).passthrough()
});

const publicSyncCustomersSchema = z.object({
    body: z.object({
        customers: z.array(z.object({}).passthrough()).max(5000)
    }).passthrough()
});

const registerCustomerPaymentSchema = z.object({
    params: customerIdParam,
    body: z.object({
        amount: z.coerce.number().positive('El monto del pago debe ser mayor a 0').max(1000000000),
        method: z.string().max(80).optional().nullable(),
        paymentMethod: z.string().max(80).optional().nullable(),
        reference: z.string().max(256).optional().nullable(),
        notes: z.string().max(1000).optional().nullable()
    }).passthrough()
});

const redeemPointsSchema = z.object({
    params: customerIdParam,
    body: z.object({
        pointsToRedeem: z.coerce.number().positive('Los puntos a canjear deben ser mayores a 0').max(100000000).optional(),
        points: z.coerce.number().positive('Los puntos a canjear deben ser mayores a 0').max(100000000).optional(),
        mode: z.enum(['debt_reduction', 'coupon', 'discount']).optional(),
        reward: z.string().max(256).optional().nullable()
    }).passthrough()
});

const bulkImportCustomersSchema = z.object({
    body: z.object({
        customers: z.array(z.object({}).passthrough()).min(1).max(10000)
    }).passthrough()
});

module.exports = {
    customerSchema,
    customerUpdateSchema,
    publicCustomerPaymentSchema,
    publicSyncCustomersSchema,
    registerCustomerPaymentSchema,
    redeemPointsSchema,
    bulkImportCustomersSchema
};
