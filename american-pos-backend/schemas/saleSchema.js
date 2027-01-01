const { z } = require('zod');

const numeric = z.coerce.number().nonnegative().default(0);

const saleSchema = z.object({
    body: z.object({
        items: z.array(z.object({
            productId: z.coerce.string().optional(),
            id: z.coerce.string().optional(),
            name: z.string(),
            originalName: z.string().optional(),
            quantity: z.coerce.number().positive(),
            price: numeric,
            cost: numeric.optional(),
            category: z.string().optional(),
            isCustom: z.boolean().optional(),
            isBulk: z.boolean().optional(),
            unitsPerBulk: numeric.optional(),
            bulkPrice: numeric.optional(),
            bulkUnitName: z.string().optional(),
            isMidBulk: z.boolean().optional(),
            unitsPerMidBulk: numeric.optional(),
            midBulkPrice: numeric.optional(),
            midBulkUnitName: z.string().optional(),
            promoDiscount: numeric.optional(),
            appliedPromoName: z.string().nullable().optional(),
            finalUnitPrice: numeric.optional(),
            presentationId: z.string().nullable().optional(),
            presentationName: z.string().nullable().optional(),
            factorConversion: numeric.optional(),
        }).passthrough()).min(1, 'La venta debe tener al menos un producto'),
        customerId: z.coerce.string().nullable().optional(),
        customerName: z.string().nullable().optional(),
        paymentMethod: z.string().optional(),
        paymentMethods: z.array(z.any()).optional(),
        total: numeric,
        subtotal: numeric,
        tax: numeric,
        discount: numeric,
        receivedAmount: numeric,
        changeAmount: numeric,
        igtfAmount: numeric,
        taxInfo: z.any().optional(),
        documentType: z.enum(['factura', 'nota_entrega']).optional(),
        registerId: z.coerce.string().optional()
    }).passthrough()
});

const publicSyncSalesSchema = z.object({
    body: z.object({
        sales: z.array(z.object({}).passthrough()).max(500)
    }).passthrough()
});

const registerDraftSchema = z.object({
    params: z.object({
        registerId: z.string().trim().min(1).max(128)
    }),
    body: z.object({
        items: z.array(z.object({}).passthrough()).max(1000).optional(),
        notes: z.string().max(2000).optional().nullable(),
        totalUSD: z.coerce.number().min(0).max(1000000000).optional(),
        totalVES: z.coerce.number().min(0).max(1000000000000).optional()
    }).passthrough()
});

const emailSaleReceiptSchema = z.object({
    params: z.object({
        id: z.string().trim().min(1).max(128)
    }),
    body: z.object({
        recipientEmail: z.string().trim().email('Email del destinatario inválido').max(200),
        recipientName: z.string().max(200).optional().nullable()
    }).passthrough()
});

const remoteHeldSaleSchema = z.object({
    body: z.object({
        items: z.array(z.object({}).passthrough()).min(1, 'El carrito de preventa está vacío').max(1000),
        id: z.union([z.string().max(128), z.number()]).optional(),
        code: z.string().max(128).optional()
    }).passthrough()
});

const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isRealCalendarDate(value) {
    if (!CALENDAR_DATE_RE.test(value)) return false;
    const [y, m, d] = value.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && (dt.getUTCMonth() + 1) === m && dt.getUTCDate() === d;
}

const optionalCalendarDate = z.preprocess(
    (v) => (v === undefined || v === null || String(v).trim() === '' ? undefined : String(v).trim()),
    z.string().refine(isRealCalendarDate, 'Fecha inválida (YYYY-MM-DD real)').optional()
);

const reconciliationStatusQuerySchema = z.object({
    query: z.object({
        saleIds: z.string().max(4000).optional()
    }).passthrough()
});

const reconcilerUnmatchedQuerySchema = z.object({
    query: z.object({
        q: z.string().max(80).optional(),
        from: optionalCalendarDate,
        to: optionalCalendarDate
    }).refine((q) => !q.from || !q.to || q.from <= q.to, {
        message: 'La fecha inicial no puede ser mayor que la fecha final.'
    })
});

const reconcilerDailyQuerySchema = z.object({
    query: z.object({
        date: optionalCalendarDate
    })
});

const reconcilerRangeQuerySchema = z.object({
    query: z.object({
        from: optionalCalendarDate,
        to: optionalCalendarDate
    }).refine((q) => !q.from || !q.to || q.from <= q.to, {
        message: 'La fecha inicial no puede ser mayor que la fecha final.'
    })
});

const reconcilerLinkPaymentSchema = z.object({
    params: z.object({
        txId: z.string().trim().regex(UUID_RE, 'ID de transacción inválido.')
    }),
    body: z.object({
        externalOrderId: z.string().trim().min(1, 'Indica el ID o número de ticket de la venta.').max(128),
        notes: z.string().trim().max(500).optional()
    })
});

module.exports = {
    saleSchema,
    publicSyncSalesSchema,
    registerDraftSchema,
    emailSaleReceiptSchema,
    remoteHeldSaleSchema,
    reconciliationStatusQuerySchema,
    reconcilerUnmatchedQuerySchema,
    reconcilerDailyQuerySchema,
    reconcilerRangeQuerySchema,
    reconcilerLinkPaymentSchema
};
