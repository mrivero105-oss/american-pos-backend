const { z } = require('zod');

const numeric = z.coerce.number().nonnegative().default(0);
const numericAllowNegative = z.coerce.number().default(0);
const numericOptional = z.coerce.number().nonnegative().optional();
const numericAllowNegativeOptional = z.coerce.number().optional();

const presentationCreateSchema = z.object({
    id: z.string().optional(),
    name: z.string(),
    factorConversion: z.coerce.number().positive(),
    price: numeric,
    cost: numericOptional,
    barcode: z.string().nullable().optional(),
    isDefaultPurchase: z.boolean().optional(),
    isDefaultSale: z.boolean().optional(),
    orderIndex: z.number().optional()
});

const presentationUpdateSchema = z.object({
    id: z.string().optional(),
    name: z.string(),
    factorConversion: z.coerce.number().positive(),
    price: numericOptional,
    cost: numericOptional,
    barcode: z.string().nullable().optional(),
    isDefaultPurchase: z.boolean().optional(),
    isDefaultSale: z.boolean().optional(),
    orderIndex: z.number().optional()
});

const productSchema = z.object({
    body: z.object({
        name: z.string().min(1, 'El nombre es obligatorio'),
        price: numeric,
        priceBs: numericOptional,
        cost: numeric,
        stockQuantity: numericAllowNegative,
        minStock: numeric,
        category: z.string().optional(),
        barcode: z.string().optional(),
        taxStatus: z.enum(['gravable', 'exento']).optional(),
        isSoldByWeight: z.boolean().optional(),
        isFractional: z.boolean().optional(),
        stockUnit: z.string().max(40).optional(),
        sku: z.string().trim().max(128).nullable().optional(),
        brand: z.string().trim().max(160).nullable().optional(),
        location: z.string().trim().max(160).nullable().optional(),
        specs: z.string().trim().max(1000).nullable().optional(),
        supplierId: z.string().nullable().optional(),
        bulkUnitName: z.string().optional(),
        unitsPerBulk: numeric,
        margin: numericAllowNegative,
        bulkCost: numeric,
        bulkPrice: numericOptional,
        bulkPriceBs: numericOptional,
        bulkBarcode: z.string().nullable().optional(),
        midBulkUnitName: z.string().optional(),
        unitsPerMidBulk: numericOptional,
        midBulkCost: numericOptional,
        midBulkPrice: numericOptional,
        midBulkPriceBs: numericOptional,
        midBulkBarcode: z.string().nullable().optional(),
        imageUri: z.string().nullable().optional(),
        presentations: z.array(presentationCreateSchema).optional()
    }).passthrough()
});

// En actualizaciones parciales (PUT /products/:id) ningún campo numérico ausente
// debe recibir `.default(0)` porque sobrescribiría precio, costo o stock a 0.
const productUpdateSchema = z.object({
    body: z.object({
        name: z.string().min(1, 'El nombre es obligatorio').optional(),
        price: numericOptional,
        priceBs: numericOptional,
        cost: numericOptional,
        stockQuantity: numericAllowNegativeOptional,
        minStock: numericOptional,
        category: z.string().optional(),
        barcode: z.string().optional(),
        taxStatus: z.enum(['gravable', 'exento']).optional(),
        isSoldByWeight: z.boolean().optional(),
        isFractional: z.boolean().optional(),
        stockUnit: z.string().max(40).optional(),
        sku: z.string().trim().max(128).nullable().optional(),
        brand: z.string().trim().max(160).nullable().optional(),
        location: z.string().trim().max(160).nullable().optional(),
        specs: z.string().trim().max(1000).nullable().optional(),
        supplierId: z.string().nullable().optional(),
        bulkUnitName: z.string().optional(),
        unitsPerBulk: numericOptional,
        margin: numericAllowNegativeOptional,
        bulkCost: numericOptional,
        bulkPrice: numericOptional,
        bulkPriceBs: numericOptional,
        bulkBarcode: z.string().nullable().optional(),
        midBulkUnitName: z.string().optional(),
        unitsPerMidBulk: numericOptional,
        midBulkCost: numericOptional,
        midBulkPrice: numericOptional,
        midBulkPriceBs: numericOptional,
        midBulkBarcode: z.string().nullable().optional(),
        imageUri: z.string().nullable().optional(),
        status: z.enum(['active', 'inactive']).optional(),
        presentations: z.array(presentationUpdateSchema).optional()
    }).passthrough()
});

const stockCountSchema = z.object({
    body: z.object({
        stockQuantity: z.coerce.number(),
        previousStock: z.coerce.number().optional(),
        reason: z.string().max(255).optional()
    }).passthrough()
});

const idParam = z.object({ id: z.string().trim().min(1).max(128) });

const scanFromPrinterSchema = z.object({
    body: z.object({
        deviceId: z.string().max(256).optional().nullable(),
        dpi: z.coerce.number().int().min(72).max(1200).optional(),
        colorMode: z.string().max(32).optional().nullable(),
        supplierId: z.union([z.string().max(128), z.number()]).optional().nullable()
    }).passthrough().optional()
});

const publicSyncProductsSchema = z.object({
    body: z.object({
        products: z.array(z.object({}).passthrough()).max(5000)
    }).passthrough()
});

const bulkDeleteProductsSchema = z.object({
    body: z.object({
        productIds: z.array(z.union([z.string().min(1).max(128), z.number()])).min(1).max(5000)
    }).passthrough()
});

const bulkStockIncreaseSchema = z.object({
    body: z.object({
        items: z.array(z.object({}).passthrough()).min(1).max(5000)
    }).passthrough()
});

const productIdOnlySchema = z.object({
    params: idParam,
    body: z.object({}).passthrough().optional()
});

const searchImagesIaSchema = z.object({
    params: idParam,
    body: z.object({
        name: z.string().max(256).optional().nullable(),
        category: z.string().max(128).optional().nullable()
    }).passthrough().optional()
});

const selectImageIaSchema = z.object({
    params: idParam,
    body: z.object({
        imageUrl: z.string().trim().min(1, 'Falta la URL de la imagen').max(2048),
        name: z.string().max(256).optional().nullable(),
        category: z.string().max(128).optional().nullable()
    }).passthrough()
});

const bulkEditProductsSchema = z.object({
    body: z.object({
        productIds: z.array(z.union([z.string().min(1).max(128), z.number()])).max(5000).optional(),
        ids: z.array(z.union([z.string().min(1).max(128), z.number()])).max(5000).optional()
    }).passthrough()
});

const recordWasteSchema = z.object({
    body: z.object({
        productId: z.union([z.string().trim().min(1).max(128), z.number()]),
        quantity: z.coerce.number().optional(),
        reason: z.string().max(500).optional().nullable()
    }).passthrough()
});

const recordProductWasteSchema = z.object({
    params: idParam,
    body: z.object({
        quantity: z.coerce.number().optional(),
        reason: z.string().max(500).optional().nullable()
    }).passthrough()
});

const bulkAuditAdjustSchema = z.object({
    body: z.union([
        z.array(z.object({}).passthrough()).max(10000),
        z.object({
            items: z.array(z.object({}).passthrough()).max(10000).optional()
        }).passthrough()
    ])
});

const quickStockAdjustSchema = z.object({
    params: idParam,
    body: z.object({
        adjustment: z.coerce.number().optional(),
        quantity: z.coerce.number().optional(),
        newStock: z.coerce.number().optional(),
        reason: z.string().max(500).optional().nullable()
    }).passthrough()
});

const uploadBase64ImageSchema = z.object({
    body: z.object({
        base64: z.string().min(16, 'No se proporcionaron datos de imagen').max(18_000_000)
    }).passthrough()
});

const reparseInvoiceSchema = z.object({
    body: z.object({
        invoiceUrl: z.string().trim().min(1, 'URL de factura inválida').max(1024),
        supplierId: z.union([z.string().max(128), z.number()]).optional().nullable(),
        highPrecision: z.boolean().optional()
    }).passthrough()
});

const importCatalogMultipartSchema = z.object({
    body: z.object({
        supplierId: z.union([z.string().max(128), z.number()]).optional().nullable()
    }).passthrough().optional()
});

const applyMappingSchema = z.object({
    body: z.object({
        mappings: z.array(z.object({}).passthrough()).min(1).max(10000),
        invoiceUrl: z.string().max(2048).optional().nullable(),
        referenceNumber: z.string().max(128).optional().nullable(),
        supplierId: z.union([z.string().max(128), z.number()]).optional().nullable()
    }).passthrough()
});

const importExcelSchema = z.object({
    body: z.object({
        base64: z.string().min(16, 'No se proporcionaron datos del archivo Excel').max(27_000_000)
    }).passthrough()
});

const createProductLotSchema = z.object({
    params: idParam,
    body: z.object({
        lotNumber: z.string().max(128).optional().nullable(),
        quantity: z.coerce.number().positive('La cantidad del lote debe ser mayor a 0').max(100000000),
        expirationDate: z.string().max(64).optional().nullable(),
        cost: z.coerce.number().min(0).max(1000000000).optional(),
        branchId: z.string().max(128).optional().nullable()
    }).passthrough()
});

const transferProductBranchSchema = z.object({
    body: z.object({
        productId: z.union([z.string().trim().min(1).max(128), z.number()]),
        fromBranchId: z.union([z.string().trim().min(1).max(128), z.number()]),
        toBranchId: z.union([z.string().trim().min(1).max(128), z.number()]),
        quantity: z.coerce.number().positive('La cantidad debe ser mayor a 0').max(100000000),
        reason: z.string().max(500).optional().nullable()
    }).passthrough()
});

const createVariantSchema = z.object({
    params: idParam,
    body: z.object({
        talla: z.string().max(60).optional().nullable(),
        color: z.string().max(60).optional().nullable(),
        sku: z.string().max(128).optional().nullable(),
        barcode: z.string().max(128).optional().nullable(),
        stock: z.coerce.number().min(0).max(100000000).optional(),
        price: z.coerce.number().min(0).max(1000000000).optional()
    }).passthrough()
});

const updateVariantSchema = z.object({
    params: z.object({
        id: z.string().trim().min(1).max(128),
        variantId: z.string().trim().min(1).max(128)
    }),
    body: z.object({
        talla: z.string().max(60).optional().nullable(),
        color: z.string().max(60).optional().nullable(),
        sku: z.string().max(128).optional().nullable(),
        barcode: z.string().max(128).optional().nullable(),
        stock: z.coerce.number().min(0).max(100000000).optional(),
        price: z.coerce.number().min(0).max(1000000000).optional()
    }).passthrough()
});

module.exports = {
    productSchema,
    productUpdateSchema,
    stockCountSchema,
    scanFromPrinterSchema,
    publicSyncProductsSchema,
    bulkDeleteProductsSchema,
    bulkStockIncreaseSchema,
    productIdOnlySchema,
    searchImagesIaSchema,
    selectImageIaSchema,
    bulkEditProductsSchema,
    recordWasteSchema,
    recordProductWasteSchema,
    bulkAuditAdjustSchema,
    quickStockAdjustSchema,
    uploadBase64ImageSchema,
    reparseInvoiceSchema,
    importCatalogMultipartSchema,
    applyMappingSchema,
    importExcelSchema,
    createProductLotSchema,
    transferProductBranchSchema,
    createVariantSchema,
    updateVariantSchema
};
