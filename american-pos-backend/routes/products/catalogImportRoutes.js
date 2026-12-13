const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const os = require('os');
const multer = require('multer');
const { resolveRequestCompanyId } = require('../../utils/tenantScope');
const { requirePermission } = require('../../middleware/auth');
const validate = require('../../middleware/validate');
const ProductService = require('../../services/ProductService');
const InvoiceService = require('../../services/InvoiceService');
const ScannerService = require('../../services/ScannerService');
const cache = require('../../utils/cacheService');
const { generateRobustId } = require('../../utils/helpers');
const {
    scanFromPrinterSchema,
    reparseInvoiceSchema,
    importCatalogMultipartSchema,
    applyMappingSchema,
    importExcelSchema
} = require('../../schemas/productSchema');

// Lazy-loading preservado (Startup 14): no cargar exceljs ni PDFService al importar rutas
let ExcelJSRef = null;
const getExcelJS = () => (ExcelJSRef || (ExcelJSRef = require('exceljs')));
let PDFServiceRef = null;
const getPDFService = () => (PDFServiceRef || (PDFServiceRef = require('../../services/PDFService')));

// Ensure upload directory in a writable path for Electron
const getUploadPath = () => {
    const baseDir = process.env.USER_DATA_PATH || os.tmpdir();
    const uploadDir = path.join(baseDir, 'uploads');
    if (!fs.existsSync(uploadDir)) {
        try { fs.mkdirSync(uploadDir, { recursive: true }); } catch (_e) {}
    }
    return uploadDir;
};

const PRODUCT_UPLOAD_ALLOWED_EXTS = new Set(['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.gif', '.xlsx', '.xls', '.csv']);
const PRODUCT_UPLOAD_ALLOWED_MIMES = new Set([
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp',
    'image/gif',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel',
    'text/csv',
    'application/csv',
    'text/plain'
]);

const upload = multer({
    dest: getUploadPath(),
    limits: {
        fileSize: 25 * 1024 * 1024 // 25 MB max limit to protect against DoS
    },
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname || '').toLowerCase();
        const mime = String(file.mimetype || '').toLowerCase();
        if (PRODUCT_UPLOAD_ALLOWED_EXTS.has(ext) && (!mime || mime === 'application/octet-stream' || PRODUCT_UPLOAD_ALLOWED_MIMES.has(mime))) {
            return cb(null, true);
        }
        return cb(new Error('Tipo de archivo no permitido para importación de productos/catálogo.'));
    }
});

// Middleware para autorizar escaneo/importación de facturas (Dueño, Admin, Supervisor o con permisos)
const canImportCatalog = (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'No autorizado' });
    const role = (req.user.role || '').toLowerCase();
    const permissions = req.user.permissions || {};
    if (['admin', 'superadmin', 'owner', 'dueño', 'supervisor'].includes(role) ||
        permissions.canImportCatalog === true ||
        permissions.canCreateProducts === true ||
        permissions.canManageInventory === true) {
        return next();
    }
    return res.status(403).json({ error: 'Acceso denegado: Se requieren permisos para escanear e importar facturas' });
};

const buildCatalogImportResponse = (invoiceUrl, extractedData, processed) => {
    const rawList = Array.isArray(extractedData) ? extractedData : (extractedData?.items || []);
    const currency = Array.isArray(extractedData) ? 'USD' : (extractedData?.currency || 'USD');
    const finalItems = Array.isArray(processed?.items) && processed.items.length > 0
        ? processed.items
        : (Array.isArray(processed) && processed.length > 0 ? processed : rawList);
    const finalCurrency = processed?.currency || currency || 'USD';
    const finalRate = processed?.rate || extractedData?.exchangeRate || null;

    return {
        success: true,
        invoiceUrl,
        items: finalItems,
        rawItems: rawList,
        currency: finalCurrency,
        rate: finalRate,
        posExchangeRate: processed?.posExchangeRate || 1,
        invoiceDate: processed?.invoiceDate || extractedData?.invoiceDate || null,
        rateSource: processed?.rateSource || extractedData?.rateSource || null,
        documentType: processed?.documentType || extractedData?.documentType || 'INVOICE',
        referenceNumber: processed?.referenceNumber || extractedData?.referenceNumber || null,
        detectedSupplierId: processed?.detectedSupplierId || null,
        detectedSupplierName: processed?.detectedSupplierName || extractedData?.supplierName || null,
        docExemptTotal: processed?.docExemptTotal ?? extractedData?.docExemptTotal ?? null,
        docTaxableBase: processed?.docTaxableBase ?? extractedData?.docTaxableBase ?? null,
        docDiscountTotal: processed?.docDiscountTotal ?? extractedData?.docDiscountTotal ?? null,
        docSubtotal: processed?.docSubtotal ?? extractedData?.docSubtotal ?? null,
        docTaxAmount: processed?.docTaxAmount ?? extractedData?.docTaxAmount ?? null,
        docTotal: processed?.docTotal ?? extractedData?.docTotal ?? null,
        auditSummary: processed?.auditSummary ?? extractedData?.auditSummary ?? null
    };
};

const importCatalogHandler = async (req, res) => {
    const uploadedFiles = Array.isArray(req.files) && req.files.length > 0
        ? req.files
        : (req.file ? [req.file] : []);

    try {
        if (uploadedFiles.length === 0) {
            return res.status(400).json({ error: 'No se subió ningún archivo' });
        }

        const primaryFile = uploadedFiles[0];
        const totalSize = uploadedFiles.reduce((acc, f) => acc + Number(f.size || 0), 0);
        console.log(`[IMPORT] Iniciando proceso para ${uploadedFiles.length} archivo(s): ${primaryFile.originalname} (${totalSize} bytes)`);

        const { supplierId } = req.body || {};
        const highPrecision = req.body?.highPrecision === true || req.body?.highPrecision === 'true';
        const splitOriginalFirst = (req.body?.splitOriginalFirst === true || req.body?.splitOriginalFirst === 'true') && uploadedFiles.length >= 3;

        const invoiceUrl = await InvoiceService.saveInvoiceFromPath(primaryFile.path, primaryFile.originalname);

        const filesForAi = splitOriginalFirst ? uploadedFiles.slice(1) : uploadedFiles;
        const filePaths = filesForAi.map((f) => f.path);
        const extractedItems = await getPDFService().parseCatalog(
            filePaths.length === 1 ? filePaths[0] : filePaths,
            { highPrecision }
        );
        const rawList = Array.isArray(extractedItems) ? extractedItems : (extractedItems?.items || []);

        console.log(`[IMPORT] Extraídos ${rawList.length} registros del documento (Factura guardada en ${invoiceUrl}, audit=${extractedItems?.auditSummary?.status || 'n/a'})`);

        const processed = await ProductService.processCatalogImport(req.user, extractedItems, supplierId);
        const payload = buildCatalogImportResponse(invoiceUrl, extractedItems, processed);

        console.log(`[IMPORT] Procesados exitosamente ${payload.items.length} renglones para el usuario`);

        res.json(payload);
    } catch (error) {
        console.error('Import catalog error:', error);
        res.status(500).json({ error: 'Error al procesar el documento: ' + error.message });
    } finally {
        for (const f of uploadedFiles) {
            if (f?.path && fs.existsSync(f.path)) {
                try { fs.unlinkSync(f.path); } catch (_e) {}
            }
        }
    }
};

/**
 * GET /scanners - Enumerate connected WIA scanner devices and multifunction printers
 */
router.get('/scanners', canImportCatalog, async (req, res) => {
    try {
        const scanners = await ScannerService.listScanners();
        res.json({ scanners });
    } catch (err) {
        console.error('[SCANNER ROUTE] Error listing scanners:', err);
        res.json({
            scanners: [
                {
                    id: 'DEFAULT_WIA_SCANNER',
                    name: 'Selección Automática (Escáner o Impresora Predeterminada)',
                    manufacturer: 'Windows WIA',
                    type: 'GENERIC',
                    status: 'Listo'
                }
            ]
        });
    }
});

/**
 * POST /scan-from-printer - Acquire scanned invoice directly from connected scanner/printer via Windows WIA or eSCL
 */
router.post('/scan-from-printer', canImportCatalog, validate(scanFromPrinterSchema), async (req, res) => {
    if (req.setTimeout) req.setTimeout(360000);
    if (res.setTimeout) res.setTimeout(360000);
    const { deviceId, dpi, colorMode, supplierId } = req.body || {};

    let scannedFilePath = null;
    try {
        console.log(`[SCANNER ROUTE] Iniciando escaneo con dispositivo: ${deviceId || 'DEFAULT_WIA_SCANNER'} (DPI: ${dpi || 300})`);

        const scanResult = await ScannerService.scanDocument({ deviceId, dpi, colorMode });
        scannedFilePath = scanResult?.path || scanResult;

        if (!scannedFilePath || typeof scannedFilePath !== 'string' || !fs.existsSync(scannedFilePath)) {
            return res.status(400).json({ error: 'No se generó el archivo de imagen escaneada correctamente.' });
        }

        console.log(`[SCANNER ROUTE] Documento escaneado exitosamente en: ${scannedFilePath}`);

        const invoiceUrl = await InvoiceService.saveInvoiceFromPath(scannedFilePath, 'factura_escaneada.jpg');

        let extractedData = null;
        try {
            const aiPromise = getPDFService().parseCatalog(scannedFilePath);
            const timeoutPromise = new Promise((_, reject) =>
                setTimeout(() => reject(new Error('Tiempo de espera de IA agotado')), 180000)
            );
            extractedData = await Promise.race([aiPromise, timeoutPromise]);
        } catch (parseErr) {
            console.warn('[SCANNER ROUTE] Advertencia al procesar OCR de factura escaneada:', parseErr.message);
            extractedData = { items: [], currency: 'USD' };
        }

        const rawList = Array.isArray(extractedData) ? extractedData : (extractedData?.items || []);
        const currency = Array.isArray(extractedData) ? 'USD' : (extractedData?.currency || 'USD');

        let processed = { items: [], currency, rate: extractedData?.exchangeRate || null };
        try {
            processed = await ProductService.processCatalogImport(req.user, extractedData, supplierId);
        } catch (procErr) {
            console.warn('[SCANNER ROUTE] Advertencia en processCatalogImport:', procErr.message);
        }

        const finalItems = Array.isArray(processed?.items) && processed.items.length > 0
            ? processed.items
            : (Array.isArray(processed) && processed.length > 0 ? processed : rawList);
        const finalCurrency = processed?.currency || currency || 'USD';
        const finalRate = processed?.rate || extractedData?.exchangeRate || null;

        console.log(`[SCANNER ROUTE] Resultado final: ${finalItems.length} renglones detectados (Moneda: ${finalCurrency}, Tasa: ${finalRate || 'N/A'})`);

        res.json({
            success: true,
            invoiceUrl,
            items: finalItems,
            rawItems: rawList,
            currency: finalCurrency,
            rate: finalRate,
            posExchangeRate: processed?.posExchangeRate || 1,
            invoiceDate: processed?.invoiceDate || extractedData?.invoiceDate,
            rateSource: processed?.rateSource || extractedData?.rateSource,
            documentType: processed?.documentType || extractedData?.documentType || 'INVOICE',
            referenceNumber: processed?.referenceNumber || extractedData?.referenceNumber || null,
            detectedSupplierId: processed?.detectedSupplierId || null,
            detectedSupplierName: processed?.detectedSupplierName || extractedData?.supplierName || null,
            docExemptTotal: processed?.docExemptTotal ?? extractedData?.docExemptTotal ?? null,
            docTaxableBase: processed?.docTaxableBase ?? extractedData?.docTaxableBase ?? null,
            docDiscountTotal: processed?.docDiscountTotal ?? extractedData?.docDiscountTotal ?? null,
            docSubtotal: processed?.docSubtotal ?? extractedData?.docSubtotal ?? null,
            docTaxAmount: processed?.docTaxAmount ?? extractedData?.docTaxAmount ?? null,
            docTotal: processed?.docTotal ?? extractedData?.docTotal ?? null,
            auditSummary: processed?.auditSummary ?? extractedData?.auditSummary ?? null
        });
    } catch (err) {
        console.error('[SCANNER ROUTE] Error procesando imagen escaneada:', err);
        res.status(400).json({
            error: err.message || 'No se pudo adquirir la imagen del escáner. Verifica que la impresora/escáner esté encendida y conectada.'
        });
    } finally {
        if (scannedFilePath && typeof scannedFilePath === 'string' && fs.existsSync(scannedFilePath)) {
            try { fs.unlinkSync(scannedFilePath); } catch (_e) {}
        }
    }
});

/**
 * GET /imported-invoices - Lista el historial de facturas cargadas con respaldo digitalizado y detalle contable
 */
router.get('/imported-invoices', canImportCatalog, async (req, res) => {
    try {
        const { PurchaseOrder, Supplier } = require('../../database/models');
        const { Op } = require('sequelize');
        const { companyId } = req.user;
        const { search, limit = 50, page = 1 } = req.query;
        const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));
        const offset = (Math.max(1, parseInt(page, 10) || 1) - 1) * limitNum;

        const whereCondition = {
            companyId,
            [Op.or]: [
                { invoiceUrl: { [Op.ne]: null } },
                { status: 'received' }
            ]
        };

        const { count, rows } = await PurchaseOrder.findAndCountAll({
            where: whereCondition,
            include: [{
                model: Supplier,
                as: 'Supplier',
                attributes: ['id', 'name', 'rif', 'phone']
            }],
            order: [['createdAt', 'DESC']],
            limit: limitNum,
            offset
        });

        let filteredRows = rows;
        if (search && search.trim()) {
            const q = search.trim().toLowerCase();
            filteredRows = rows.filter(r =>
                (r.referenceNumber && r.referenceNumber.toLowerCase().includes(q)) ||
                (r.Supplier?.name && r.Supplier.name.toLowerCase().includes(q)) ||
                (r.Supplier?.rif && r.Supplier.rif.toLowerCase().includes(q))
            );
        }

        res.json({
            success: true,
            total: count,
            invoices: filteredRows.map(o => ({
                id: o.id,
                referenceNumber: o.referenceNumber || 'S/N',
                supplierName: o.Supplier?.name || 'Proveedor General',
                supplierRif: o.Supplier?.rif || null,
                supplierId: o.supplierId,
                date: o.arrivalDate || o.date || (o.createdAt ? o.createdAt.toISOString().split('T')[0] : null),
                totalUsd: Number(o.total || 0),
                totalVes: Number(o.totalVes || 0),
                exchangeRate: Number(o.exchangeRate || 1),
                paymentStatus: o.paymentStatus || 'paid',
                status: o.status,
                itemsCount: Array.isArray(o.items) ? o.items.length : 0,
                items: Array.isArray(o.items) ? o.items : [],
                invoiceUrl: o.invoiceUrl,
                notes: o.notes,
                createdAt: o.createdAt
            }))
        });
    } catch (err) {
        console.error('[IMPORTED INVOICES] Error:', err);
        res.status(500).json({ error: 'Error al consultar historial de facturas: ' + err.message });
    }
});

/**
 * POST /reparse-invoice - Re-extraer renglones y precios con IA desde una factura ya digitalizada
 */
router.post('/reparse-invoice', canImportCatalog, validate(reparseInvoiceSchema), async (req, res) => {
    try {
        const { invoiceUrl, supplierId, highPrecision = false } = req.body || {};
        if (!invoiceUrl || typeof invoiceUrl !== 'string') {
            return res.status(400).json({ error: 'URL de factura inválida' });
        }

        const rawName = String(invoiceUrl || '').trim();
        if (!rawName || rawName.includes('\0') || rawName.includes('..')) {
            return res.status(400).json({ error: 'URL de factura inválida' });
        }
        const filename = path.basename(rawName);
        const invoicesDir = path.resolve(InvoiceService.getInvoicesDir());
        const fullPath = path.resolve(invoicesDir, filename);
        const rel = path.relative(invoicesDir, fullPath);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
            return res.status(403).json({ error: 'Ruta de factura fuera de directorio permitido' });
        }
        const accessCheck = await InvoiceService.assertInvoiceAccess(req.user, invoiceUrl);
        if (!accessCheck.allowed) {
            return res.status(accessCheck.status || 403).json({ error: accessCheck.error || 'Acceso denegado: la factura pertenece a otra empresa' });
        }

        if (!fs.existsSync(fullPath)) {
            return res.status(404).json({ error: 'El archivo físico de la factura no existe en el servidor' });
        }

        console.log(`[REPARSE INVOICE] Re-procesando factura digitalizada: ${fullPath} (highPrecision=${Boolean(highPrecision)})`);
        const extractedData = await getPDFService().parseCatalog(fullPath, { highPrecision: Boolean(highPrecision) });
        const processed = await ProductService.processCatalogImport(req.user, extractedData, supplierId);
        const payload = buildCatalogImportResponse(invoiceUrl, extractedData, processed);

        res.json(payload);
    } catch (err) {
        console.error('[REPARSE INVOICE] Error re-procesando factura:', err);
        res.status(500).json({ error: 'Error al extraer renglones de la factura: ' + err.message });
    }
});

router.post('/import-catalog', requirePermission('canCreateProducts'), upload.array('catalog', 6), validate(importCatalogMultipartSchema), importCatalogHandler);
router.post('/import_catalog', requirePermission('canCreateProducts'), upload.array('catalog', 6), validate(importCatalogMultipartSchema), importCatalogHandler);

/**
 * POST /apply-mapping - Transacción atómica: Costos, IVA, Stock, Kardex, Orden de Compra y Cuentas por Pagar
 */
router.post('/apply-mapping', requirePermission('canCreateProducts'), validate(applyMappingSchema), async (req, res) => {
    try {
        const {
            mappings,
            invoiceUrl,
            referenceNumber,
            supplierId,
            newSupplier,
            financialAction,
            paymentMethod,
            createPurchaseOrder,
            importMode,
            paymentStatus,
            invoiceDate,
            dueDate,
            exchangeRate,
            totalUsd,
            totalVes,
            notes
        } = req.body || {};

        if (!Array.isArray(mappings) || mappings.length === 0) {
            return res.status(400).json({ error: 'No se recibieron renglones aprobados para procesar' });
        }

        const isInventoryOnly = financialAction === 'INVENTORY_ONLY';
        const shouldCreateOrder = (importMode === 'CATALOG' || isInventoryOnly)
            ? false
            : Boolean(createPurchaseOrder || invoiceUrl);

        const resolvedPaymentStatus = financialAction === 'CREDIT'
            ? 'unpaid'
            : (financialAction === 'PAID' ? 'paid' : (paymentStatus || 'paid'));

        const result = await ProductService.applySupplierMapping(req.user, mappings, {
            returnDetails: true,
            importMode: importMode || (shouldCreateOrder ? 'INVOICE' : 'CATALOG'),
            createPurchaseOrder: shouldCreateOrder,
            invoiceUrl: invoiceUrl || null,
            referenceNumber: referenceNumber || null,
            supplierId: supplierId || null,
            newSupplier: newSupplier || null,
            paymentStatus: resolvedPaymentStatus,
            paymentMethod: paymentMethod || null,
            invoiceDate: invoiceDate || null,
            dueDate: dueDate || null,
            exchangeRate: exchangeRate || null,
            totalUsd: totalUsd || null,
            totalVes: totalVes || null,
            notes: notes || null
        });

        const io = req.app.get('io');
        if (io && result.updateCount > 0) {
            const compRoom = resolveRequestCompanyId(req);
            io.to(compRoom).emit('inventory_changed');
            if (result.creditCharged) {
                io.to(compRoom).emit('suppliers_updated');
            }
        }

        res.json({
            success: true,
            updateCount: result.updateCount,
            purchaseOrderId: result.purchaseOrderId,
            creditCharged: result.creditCharged,
            newSupplierBalance: result.newSupplierBalance
        });
    } catch (error) {
        console.error('Apply mapping error:', error);
        res.status(400).json({ error: error.message || 'Error al aplicar actualización' });
    }
});

/**
 * GET /export/excel - Export products to XLSX
 */
router.get('/export/excel', requirePermission(['canManageInventory', 'canCreateProducts', 'canViewReports', 'canViewCosts']), async (req, res) => {
    try {
        const result = await ProductService.getAllProducts(req.user, {});
        const data = result.products.map(p => ({
            ID: p.id,
            Nombre: p.name,
            Categoria: p.category || 'General',
            Costo: p.cost || 0,
            Precio: p.price || 0,
            Stock: p.stockQuantity || 0,
            Unidad: p.stockUnit || 'unidad',
            Min_Stock: p.minStock || 0
        }));

        const ExcelJS = getExcelJS();
        const workbook = new ExcelJS.Workbook();
        const worksheet = workbook.addWorksheet('Productos');
        worksheet.columns = [
            { header: 'ID', key: 'ID', width: 22 },
            { header: 'Nombre', key: 'Nombre', width: 34 },
            { header: 'Categoria', key: 'Categoria', width: 18 },
            { header: 'Costo', key: 'Costo', width: 14 },
            { header: 'Precio', key: 'Precio', width: 14 },
            { header: 'Stock', key: 'Stock', width: 14 },
            { header: 'Unidad', key: 'Unidad', width: 14 },
            { header: 'Min_Stock', key: 'Min_Stock', width: 14 }
        ];
        worksheet.addRows(data);
        const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename=productos.xlsx');
        res.send(buffer);
    } catch (error) {
        console.error('Excel export error:', error);
        res.status(500).json({ error: 'Error al exportar a Excel' });
    }
});

/**
 * POST /import/excel - Import products from an Excel sheet (Base64) con protección anti-zip-bomb/Zip Slip/XXE
 */
router.post('/import/excel', requirePermission('canCreateProducts'), validate(importExcelSchema), async (req, res) => {
    try {
        const { base64 } = req.body;
        if (!base64) return res.status(400).json({ error: 'No se proporcionaron datos del archivo Excel' });

        const buffer = Buffer.from(base64, 'base64');
        const { loadWorkbookSafely } = require('../../utils/safeExcelReader');
        const workbook = await loadWorkbookSafely(buffer);
        const sheet = workbook.worksheets[0];
        if (!sheet || sheet.rowCount < 2) {
            return res.status(400).json({ error: 'El archivo Excel está vacío o es inválido' });
        }

        const forbiddenHeaderKeys = new Set(['__proto__', 'constructor', 'prototype']);
        const headers = [];
        const headerRow = sheet.getRow(1);
        headerRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
            const rawHeader = String(cell?.text ?? cell?.value ?? '').trim();
            headers[colNumber] = (!rawHeader || forbiddenHeaderKeys.has(rawHeader)) ? null : rawHeader;
        });

        const data = [];
        const maxRows = Math.min(sheet.rowCount, 25000);
        for (let r = 2; r <= maxRows; r++) {
            const row = sheet.getRow(r);
            const rowObj = {};
            let hasValue = false;
            row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
                const headerName = headers[colNumber];
                if (!headerName) return;
                let val = cell.value;
                if (val && typeof val === 'object') {
                    if (Object.prototype.hasOwnProperty.call(val, 'result')) val = val.result;
                    else if (Object.prototype.hasOwnProperty.call(val, 'text')) val = val.text;
                    else if (Array.isArray(val.richText)) val = val.richText.map(rt => rt.text || '').join('');
                }
                if (val !== null && val !== undefined && val !== '') {
                    rowObj[headerName] = val;
                    hasValue = true;
                }
            });
            if (hasValue) data.push(rowObj);
        }

        if (!data || data.length === 0) {
            return res.status(400).json({ error: 'El archivo Excel está vacío o es inválido' });
        }

        const { Product, BranchStock, StockMovement, Branch } = require('../../database/models');
        const { sequelize } = require('../../database/connection');

        let createdCount = 0;
        let updatedCount = 0;

        await sequelize.transaction(async (t) => {
            let dbBranch = null;
            if (req.user.activeBranchId && req.user.activeBranchId !== '1' && req.user.activeBranchId !== 'null' && req.user.activeBranchId !== 'undefined') {
                dbBranch = await Branch.findOne({ where: { id: req.user.activeBranchId, companyId: req.user.companyId }, transaction: t });
            }
            if (!dbBranch) {
                dbBranch = await Branch.findOne({ where: { companyId: req.user.companyId }, transaction: t });
            }
            if (!dbBranch) {
                dbBranch = await Branch.findOne({ where: { isMain: true }, transaction: t }) || await Branch.findOne({ transaction: t });
            }
            if (!dbBranch) {
                dbBranch = await Branch.create({
                    id: generateRobustId(),
                    userId: req.user.id,
                    companyId: req.user.companyId,
                    name: 'Principal',
                    isMain: true,
                    isActive: true
                }, { transaction: t });
            }
            const activeBranchId = dbBranch.id;

            const excelBarcodes = [];
            const excelNames = [];

            const processedRows = data.map(row => {
                const getVal = (possibleKeys) => {
                    for (const key of possibleKeys) {
                        const matchedKey = Object.keys(row).find(k => k.toLowerCase().trim() === key.toLowerCase().trim());
                        if (matchedKey) return row[matchedKey];
                    }
                    return null;
                };

                const id = getVal(['id', 'ID']);
                const name = getVal(['nombre', 'Nombre', 'name', 'Name']);
                const category = getVal(['categoria', 'Categoría', 'category', 'Category']) || 'General';
                const cost = parseFloat(getVal(['costo', 'Costo', 'cost', 'Cost'])) || 0;
                const price = parseFloat(getVal(['precio', 'Precio', 'price', 'Price'])) || 0;
                const stock = parseFloat(getVal(['stock', 'Stock', 'cantidad', 'Cantidad'])) || 0;
                const unit = getVal(['unidad', 'Unidad', 'unit', 'Unit']) || 'unidad';
                const minStock = parseFloat(getVal(['min_stock', 'Min_Stock', 'minStock', 'MinStock', 'mínimo', 'Minimo'])) || 0;
                const barcode = getVal(['barcode', 'Código de barras', 'Codigo', 'Código', 'barras']);

                if (name) excelNames.push(name);
                if (barcode) excelBarcodes.push(barcode);

                return { id, name, category, cost, price, stock, unit, minStock, barcode };
            }).filter(row => row.name);

            if (processedRows.length === 0) return;

            const { Op } = require('sequelize');
            const existingProducts = await Product.findAll({
                where: {
                    companyId: req.user.companyId,
                    [Op.or]: [
                        { name: { [Op.in]: excelNames } },
                        ...(excelBarcodes.length > 0 ? [{ barcode: { [Op.in]: excelBarcodes } }] : [])
                    ]
                },
                include: [{ model: BranchStock, as: 'BranchStocks' }],
                transaction: t
            });

            const productMapByName = new Map();
            const productMapByBarcode = new Map();
            existingProducts.forEach(p => {
                productMapByName.set(p.name, p);
                if (p.barcode) productMapByBarcode.set(p.barcode, p);
            });

            const productsToUpsert = [];
            const branchStocksToUpsert = [];
            const stockMovementsToInsert = [];

            for (const row of processedRows) {
                let product = null;
                if (row.barcode && productMapByBarcode.has(row.barcode)) {
                    product = productMapByBarcode.get(row.barcode);
                } else if (productMapByName.has(row.name)) {
                    product = productMapByName.get(row.name);
                }

                if (product) {
                    productsToUpsert.push({
                        id: product.id,
                        name: row.name,
                        category: row.category,
                        cost: row.cost,
                        price: row.price,
                        stockUnit: row.unit,
                        minStock: row.minStock,
                        barcode: row.barcode || product.barcode,
                        companyId: req.user.companyId,
                        userId: req.user.id,
                        status: 'active'
                    });

                    const branchStock = product.BranchStocks?.find(bs => bs.branchId === activeBranchId);
                    const stockBefore = branchStock ? Number(branchStock.quantity) : 0;

                    branchStocksToUpsert.push({
                        productId: product.id,
                        branchId: activeBranchId,
                        quantity: row.stock,
                        companyId: req.user.companyId
                    });

                    if (row.stock !== stockBefore) {
                        stockMovementsToInsert.push({
                            id: generateRobustId(),
                            productId: product.id,
                            userId: req.user.id,
                            companyId: req.user.companyId,
                            type: 'ADJUSTMENT',
                            quantity: Math.abs(row.stock - stockBefore),
                            stockBefore,
                            stockAfter: row.stock,
                            reason: 'Actualización Masiva (Excel)',
                            referenceId: product.id,
                            date: new Date().toISOString()
                        });
                    }
                    updatedCount++;
                } else {
                    const newId = row.id || generateRobustId();
                    productsToUpsert.push({
                        id: newId,
                        name: row.name,
                        category: row.category,
                        cost: row.cost,
                        price: row.price,
                        stockUnit: row.unit,
                        minStock: row.minStock,
                        barcode: row.barcode || null,
                        companyId: req.user.companyId,
                        userId: req.user.id,
                        status: 'active'
                    });

                    branchStocksToUpsert.push({
                        productId: newId,
                        branchId: activeBranchId,
                        quantity: row.stock,
                        companyId: req.user.companyId
                    });

                    if (row.stock > 0) {
                        stockMovementsToInsert.push({
                            id: generateRobustId(),
                            productId: newId,
                            userId: req.user.id,
                            companyId: req.user.companyId,
                            type: 'IN',
                            quantity: row.stock,
                            stockBefore: 0,
                            stockAfter: row.stock,
                            reason: 'Carga Inicial (Excel)',
                            referenceId: newId,
                            date: new Date().toISOString()
                        });
                    }
                    createdCount++;
                }
            }

            if (typeof sequelize.getDialect === 'function' && sequelize.getDialect() === 'postgres') {
                await sequelize.query("SET LOCAL app.bypass_audit_trigger = 'true';", { transaction: t }).catch(() => {});
            }
            if (productsToUpsert.length > 0) {
                await Product.bulkCreate(productsToUpsert, {
                    updateOnDuplicate: ['name', 'category', 'cost', 'price', 'stockUnit', 'minStock', 'barcode', 'status'],
                    transaction: t
                });
            }

            if (branchStocksToUpsert.length > 0) {
                // Vectorizado: 1 carga en lote + bulkCreate + UPDATE masivo en PostgreSQL (evita N×2 queries en bucle)
                const bsProductIds = [...new Set(branchStocksToUpsert.map((bs) => String(bs.productId)).filter(Boolean))];
                const existingBsRows = await BranchStock.findAll({
                    where: { productId: { [Op.in]: bsProductIds }, branchId: activeBranchId },
                    attributes: ['id', 'productId', 'branchId'],
                    transaction: t,
                    raw: true
                });
                const existingBsSet = new Set((existingBsRows || []).map((r) => String(r.productId)));
                const toCreateBs = [];
                const toUpdateBs = [];
                for (const bs of branchStocksToUpsert) {
                    if (existingBsSet.has(String(bs.productId))) {
                        toUpdateBs.push(bs);
                    } else {
                        toCreateBs.push(bs);
                        existingBsSet.add(String(bs.productId));
                    }
                }
                if (toCreateBs.length > 0) {
                    await BranchStock.bulkCreate(toCreateBs, { transaction: t });
                }
                if (toUpdateBs.length > 0) {
                    if (typeof sequelize.getDialect === 'function' && sequelize.getDialect() === 'postgres') {
                        const CHUNK = 500;
                        for (let i = 0; i < toUpdateBs.length; i += CHUNK) {
                            const slice = toUpdateBs.slice(i, i + CHUNK);
                            const valuesSql = slice
                                .map((bs) => `(${sequelize.escape(String(bs.productId))}, ${sequelize.escape(String(bs.branchId))}, ${Number(bs.quantity) || 0})`)
                                .join(', ');
                            await sequelize.query(
                                `UPDATE "BranchStocks" AS b
                                 SET "quantity" = v.qty::numeric, "updatedAt" = NOW()
                                 FROM (VALUES ${valuesSql}) AS v(pid, bid, qty)
                                 WHERE b."productId" = v.pid AND b."branchId" = v.bid`,
                                { transaction: t }
                            );
                        }
                    } else {
                        for (const bs of toUpdateBs) {
                            await BranchStock.update(
                                { quantity: bs.quantity },
                                { where: { productId: bs.productId, branchId: bs.branchId }, transaction: t }
                            );
                        }
                    }
                }
            }

            if (stockMovementsToInsert.length > 0) {
                await StockMovement.bulkCreate(stockMovementsToInsert, { transaction: t });
            }
        });

        const io = req.app.get('io');
        if (io && (createdCount > 0 || updatedCount > 0)) {
            cache.delPrefix('categories_');
            io.to(req.user.companyId).emit('inventory_changed');
        }

        res.json({ success: true, createdCount, updatedCount });
    } catch (error) {
        if (error && (error.name === 'ExcelSecurityError' || error.statusCode === 400)) {
            return res.status(400).json({ error: error.message, code: error.code || 'INVALID_XLSX' });
        }
        console.error('Excel import endpoint error:', error);
        res.status(500).json({ error: 'Error al importar datos de Excel: ' + error.message });
    }
});

module.exports = router;
