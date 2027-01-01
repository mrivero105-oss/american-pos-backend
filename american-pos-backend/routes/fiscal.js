const express = require('express');
const router = express.Router();
const fiscalService = require('../services/FiscalService');
const { FiscalBookRecord, TaxRetention, CreditNote } = require('../database/models');
const { generateRobustId } = require('../utils/helpers');
const { requirePermission } = require('../middleware/auth');
const validate = require('../middleware/validate');
const {
    createFiscalRecordSchema,
    createRetentionSchema,
    issueCreditNoteSchema,
    fiscalActionSchema,
    digitalConfigSchema,
    digitalEmptySchema,
    digitalNumerationsSchema,
    digitalLastDocSchema,
    digitalEmitSaleSchema,
    digitalEmitCreditNoteSchema,
    digitalStatusSchema,
    digitalDownloadSchema,
    digitalAnnulSchema,
    digitalSendEmailSchema
} = require('../schemas/fiscalSchema');
const TheFactoryHkaDigitalService = require('../services/TheFactoryHkaDigitalService');
const { resolveRequestCompanyId } = require('../utils/tenantScope');

router.use(requirePermission('canManageFiscal'));

// GET /sales-book - Libro de Ventas mensual
router.get('/sales-book', async (req, res) => {
    try {
        const currentDate = new Date();
        const year = req.query.year || currentDate.getFullYear();
        const month = req.query.month || (currentDate.getMonth() + 1);

        const data = await fiscalService.getSalesBook(req.user.companyId, year, month);
        res.json(data);
    } catch (error) {
        console.error('Error in GET /fiscal/sales-book:', error);
        res.status(500).json({ error: error.message || 'Error al generar Libro de Ventas' });
    }
});

// GET /purchases-book - Libro de Compras mensual
router.get('/purchases-book', async (req, res) => {
    try {
        const currentDate = new Date();
        const year = req.query.year || currentDate.getFullYear();
        const month = req.query.month || (currentDate.getMonth() + 1);

        const data = await fiscalService.getPurchasesBook(req.user.companyId, year, month);
        res.json(data);
    } catch (error) {
        console.error('Error in GET /fiscal/purchases-book:', error);
        res.status(500).json({ error: error.message || 'Error al generar Libro de Compras' });
    }
});

// GET /tax-summary - Resumen Impositivo (Débito vs Crédito Fiscal vs IGTF)
router.get('/tax-summary', async (req, res) => {
    try {
        const currentDate = new Date();
        const year = req.query.year || currentDate.getFullYear();
        const month = req.query.month || (currentDate.getMonth() + 1);

        const summary = await fiscalService.getTaxSummary(req.user.companyId, year, month);
        res.json(summary);
    } catch (error) {
        console.error('Error in GET /fiscal/tax-summary:', error);
        res.status(500).json({ error: error.message || 'Error al obtener resumen de impuestos' });
    }
});

// POST /records - Agregar registro manual al libro fiscal
router.post('/records', validate(createFiscalRecordSchema), async (req, res) => {
    try {
        const {
            bookType,
            recordDate,
            documentType,
            documentNumber,
            controlNumber,
            entityRif,
            entityName,
            affectedInvoiceNumber,
            totalAmount,
            exemptAmount,
            taxableBase,
            taxRate,
            taxAmount,
            retainedIvaAmount,
            igtfAmount,
            currency,
            exchangeRate,
            notes
        } = req.body;

        if (!bookType || !recordDate || !documentNumber) {
            return res.status(400).json({ error: 'Tipo de libro, fecha y número de documento son obligatorios' });
        }

        const dateObj = new Date(recordDate);
        const record = await FiscalBookRecord.create({
            id: generateRobustId(),
            companyId: req.user.companyId,
            bookType,
            recordDate,
            documentType: documentType || 'FACTURA',
            documentNumber,
            controlNumber: controlNumber || '',
            entityRif: entityRif || 'V-00000000',
            entityName: entityName || 'Consumidor Final',
            affectedInvoiceNumber: affectedInvoiceNumber || '',
            totalAmount: Number(totalAmount) || 0,
            exemptAmount: Number(exemptAmount) || 0,
            taxableBase: Number(taxableBase) || 0,
            taxRate: Number(taxRate) || 16.00,
            taxAmount: Number(taxAmount) || 0,
            retainedIvaAmount: Number(retainedIvaAmount) || 0,
            igtfAmount: Number(igtfAmount) || 0,
            currency: currency || 'VES',
            exchangeRate: Number(exchangeRate) || 1.0,
            periodYear: dateObj.getFullYear(),
            periodMonth: dateObj.getMonth() + 1,
            userId: req.user.id,
            notes: notes || ''
        });

        res.status(201).json(record);
    } catch (error) {
        console.error('Error in POST /fiscal/records:', error);
        res.status(500).json({ error: error.message || 'Error al registrar asiento fiscal' });
    }
});

// GET /retentions - Listar comprobantes de retención
router.get('/retentions', async (req, res) => {
    try {
        const { periodYear, periodMonth, retentionCategory } = req.query;
        const whereClause = { companyId: req.user.companyId };

        if (periodYear) whereClause.periodYear = parseInt(periodYear);
        if (periodMonth) whereClause.periodMonth = parseInt(periodMonth);
        if (retentionCategory) whereClause.retentionCategory = retentionCategory;

        const retentions = await TaxRetention.findAll({
            where: whereClause,
            order: [['recordDate', 'DESC'], ['voucherNumber', 'DESC']]
        });

        res.json(retentions);
    } catch (error) {
        console.error('Error in GET /fiscal/retentions:', error);
        res.status(500).json({ error: error.message || 'Error al obtener retenciones' });
    }
});

// POST /retentions - Emitir comprobante de retención
router.post('/retentions', validate(createRetentionSchema), async (req, res) => {
    try {
        const retention = await fiscalService.createTaxRetention(req.user.companyId, req.user.id, req.body);
        res.status(201).json(retention);
    } catch (error) {
        console.error('Error in POST /fiscal/retentions:', error);
        res.status(500).json({ error: error.message || 'Error al emitir comprobante de retención' });
    }
});

// GET /credit-notes - Listar notas de crédito emitidas
router.get('/credit-notes', async (req, res) => {
    try {
        const creditNotes = await CreditNote.findAll({
            where: { companyId: req.user.companyId },
            order: [['date', 'DESC'], ['creditNoteNumber', 'DESC']],
            limit: 100
        });
        res.json(creditNotes);
    } catch (error) {
        console.error('Error in GET /fiscal/credit-notes:', error);
        res.status(500).json({ error: error.message || 'Error al obtener notas de crédito' });
    }
});

// POST /credit-notes - Emitir nueva Nota de Crédito (afecta inventario, deuda y libros fiscales)
router.post('/credit-notes', validate(issueCreditNoteSchema), async (req, res) => {
    try {
        const creditNote = await fiscalService.issueCreditNote(req.user.companyId, req.user.id, req.body);
        res.status(201).json(creditNote);
    } catch (error) {
        console.error('Error in POST /fiscal/credit-notes:', error);
        res.status(500).json({ error: error.message || 'Error al emitir la nota de crédito' });
    }
});

// GET /devices - Obtener puertos COM e impresoras disponibles para conexión fiscal
router.get('/devices', async (req, res) => {
    try {
        const FiscalSpoolerService = require('../services/FiscalSpoolerService');
        const devices = await FiscalSpoolerService.getAvailableFiscalDevices();
        res.json({ success: true, ...devices });
    } catch (error) {
        console.error('Error in GET /fiscal/devices:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// POST /action - Despachar comando fiscal (Reporte X, Reporte Z, Factura Fiscal, Cancelar)
router.post('/action', validate(fiscalActionSchema), async (req, res) => {
    try {
        const FiscalSpoolerService = require('../services/FiscalSpoolerService');
        const {
            action,
            saleId,
            targetType,
            targetPort,
            baudRate,
            targetPrinter,
            spoolerPath
        } = req.body;

        const result = await FiscalSpoolerService.executeFiscalAction({
            action,
            saleId,
            targetType,
            targetPort,
            baudRate,
            targetPrinter,
            spoolerPath,
            companyId: req.user?.companyId || 'company_default',
            userId: req.user?.id
        });

        res.json(result);
    } catch (error) {
        console.error('Error in POST /fiscal/action:', error);
        res.status(500).json({ success: false, error: error.message });
    }
});

// ============================================================================
// IMPRENTA DIGITAL — THE FACTORY HKA VENEZUELA (API REST v2 / OpenAPI 3.0.4)
// ============================================================================

const DIGITAL_ADMIN_ROLES = new Set(['admin', 'superadmin', 'owner', 'dueño', 'dueno', 'administrador']);
const DIGITAL_SUPERVISOR_ROLES = new Set([...DIGITAL_ADMIN_ROLES, 'gerente', 'manager', 'supervisor']);

function requireDigitalAdmin(req, res, next) {
    const role = String(req.user?.role || '').toLowerCase();
    if (!DIGITAL_ADMIN_ROLES.has(role) && !req.user?.isSuperAdmin) {
        return res.status(403).json({ success: false, error: 'Solo administradores pueden modificar la configuración o credenciales de Imprenta Digital.' });
    }
    return next();
}

function requireDigitalSupervisor(req, res, next) {
    const role = String(req.user?.role || '').toLowerCase();
    if (!DIGITAL_SUPERVISOR_ROLES.has(role) && !req.user?.isSuperAdmin) {
        return res.status(403).json({ success: false, error: 'Solo supervisores o administradores pueden anular documentos fiscales digitales.' });
    }
    return next();
}

function digitalErrorStatus(error, fallback = 502) {
    if (error?.statusCode) return error.statusCode;
    if (error?.code === 'DIGITAL_EMIT_IN_PROGRESS') return 409;
    if (error?.code === 'DIGITAL_DISABLED') return 403;
    if (error?.code) return 422;
    return fallback;
}

router.get('/digital/config', (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        res.json({ success: true, config: TheFactoryHkaDigitalService.getPublicConfig(companyId) });
    } catch (error) {
        console.warn('[GET /fiscal/digital/config] Error:', error.message);
        res.status(400).json({ success: false, error: 'No se pudo leer la configuración de Imprenta Digital.' });
    }
});

router.put('/digital/config', requireDigitalAdmin, validate(digitalConfigSchema), (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const config = TheFactoryHkaDigitalService.saveConfig(companyId, req.body || {});
        res.json({ success: true, config });
    } catch (error) {
        console.warn('[PUT /fiscal/digital/config] Error:', error.message);
        const isValidation = /URL|Host|HTTPS|autorizado/i.test(String(error.message || ''));
        res.status(400).json({ success: false, error: isValidation ? error.message : 'No se pudo guardar la configuración de Imprenta Digital.' });
    }
});

router.post('/digital/test-connection', validate(digitalEmptySchema), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const auth = await TheFactoryHkaDigitalService.authenticate(companyId, { forceRefresh: true });
        res.json({
            success: true,
            environment: auth.environment,
            baseUrl: auth.baseUrl,
            expiracion: auth.expiracion
        });
    } catch (error) {
        res.status(502).json({ success: false, error: error.message });
    }
});

router.post('/digital/numerations', validate(digitalNumerationsSchema), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const data = await TheFactoryHkaDigitalService.getNumerations(companyId, req.body || {});
        res.json({ success: true, data });
    } catch (error) {
        res.status(502).json({ success: false, error: error.message });
    }
});

router.post('/digital/last-document', validate(digitalLastDocSchema), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const data = await TheFactoryHkaDigitalService.getLastDocument(companyId, req.body || {});
        res.json({ success: true, data });
    } catch (error) {
        res.status(502).json({ success: false, error: error.message });
    }
});

router.post('/digital/emit-sale', validate(digitalEmitSaleSchema), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const result = await TheFactoryHkaDigitalService.issueSaleInvoice(companyId, req.body.saleId, {
            serie: req.body.serie,
            autoNumber: req.body.autoNumber,
            numeroDocumento: req.body.numeroDocumento,
            forceReemit: req.body.forceReemit,
            userId: req.user?.id
        });
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(digitalErrorStatus(error, 500)).json({
            success: false,
            code: error.code || null,
            error: error.message,
            validaciones: error.tfhkaResponse?.validaciones || null
        });
    }
});

router.post('/digital/emit-credit-note', validate(digitalEmitCreditNoteSchema), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const result = await TheFactoryHkaDigitalService.issueCreditNoteDocument(companyId, req.body.creditNoteId, {
            serie: req.body.serie,
            autoNumber: req.body.autoNumber,
            numeroDocumento: req.body.numeroDocumento,
            forceReemit: req.body.forceReemit,
            userId: req.user?.id
        });
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(digitalErrorStatus(error, 500)).json({
            success: false,
            code: error.code || null,
            error: error.message,
            validaciones: error.tfhkaResponse?.validaciones || null
        });
    }
});

router.post('/digital/status', validate(digitalStatusSchema), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const data = await TheFactoryHkaDigitalService.getDocumentStatus(companyId, req.body || {});
        res.json({ success: true, data });
    } catch (error) {
        res.status(502).json({ success: false, error: error.message });
    }
});

router.post('/digital/download', validate(digitalDownloadSchema), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const data = await TheFactoryHkaDigitalService.downloadDocumentFile(companyId, req.body || {});
        res.json({ success: true, data });
    } catch (error) {
        res.status(502).json({ success: false, error: error.message });
    }
});

router.post('/digital/annul', requireDigitalSupervisor, validate(digitalAnnulSchema), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const data = await TheFactoryHkaDigitalService.annulDocument(companyId, {
            ...(req.body || {}),
            userId: req.user?.id || 'system'
        });
        res.json({ success: true, data });
    } catch (error) {
        res.status(digitalErrorStatus(error, 502)).json({ success: false, error: error.message });
    }
});

router.post('/digital/send-email', validate(digitalSendEmailSchema), async (req, res) => {
    try {
        const companyId = resolveRequestCompanyId(req);
        const data = await TheFactoryHkaDigitalService.sendDocumentEmail(companyId, req.body || {});
        res.json({ success: true, data });
    } catch (error) {
        res.status(502).json({ success: false, error: error.message });
    }
});

module.exports = router;
