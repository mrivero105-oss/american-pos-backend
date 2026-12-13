const { resolveRequestCompanyId } = require('../utils/tenantScope');
const { getUserSettings } = require('../utils/helpers');
const { verifyToken, requirePermission } = require('../middleware/auth');
const validate = require('../middleware/validate');
const {
    printRawSchema,
    testNetworkPrinterSchema,
    testClusterPrintersSchema,
    printNetworkRawSchema,
    openDrawerSchema,
    scaleCommandSchema
} = require('../schemas/settingsSchema');

const ALLOWED_PRINTER_TCP_PORTS = new Set([9100, 9101, 9102, 515, 631]);

const isPrivateRfc1918Ipv4 = (ip) => {
    const clean = String(ip || '').trim();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(clean)) return false;
    const parts = clean.split('.').map(Number);
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
    // Bloquear explícitamente loopback 127.0.0.0/8 y link-local 169.254.0.0/16
    if (parts[0] === 127 || (parts[0] === 169 && parts[1] === 254)) return false;
    if (parts[0] === 10) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    return false;
};

const isSafeLanPrinterHost = (rawHost) => {
    const h = String(rawHost || '').trim().toLowerCase();
    if (!h || h.length > 120) return false;
    if (h === 'localhost' || h.startsWith('127.') || h === '::1') return false;
    if (isPrivateRfc1918Ipv4(h)) return true;
    return /^[a-z0-9][a-z0-9-]*\.local$/.test(h);
};

const resolveAndValidateLanPrinterTarget = async (rawHost, rawPort = 9100) => {
    const host = String(rawHost || '').trim();
    const port = Number(rawPort) || 9100;
    if (!ALLOWED_PRINTER_TCP_PORTS.has(port)) {
        return { ok: false, error: 'Puerto TCP no permitido. Solo se admiten puertos de impresión estándar (9100, 9101, 9102, 515, 631).' };
    }
    if (!isSafeLanPrinterHost(host)) {
        return { ok: false, error: 'Solo se permiten direcciones IP RFC1918 de red local privada (10.x, 172.16-31.x, 192.168.x) o nombres .local.' };
    }
    if (!isPrivateRfc1918Ipv4(host)) {
        try {
            const dns = require('dns').promises;
            const resolved = await dns.lookup(host, { family: 4 });
            if (!resolved?.address || !isPrivateRfc1918Ipv4(resolved.address)) {
                return { ok: false, error: 'El host de impresora resolvió fuera de red local privada RFC1918.' };
            }
            return { ok: true, host: resolved.address, port };
        } catch {
            return { ok: false, error: 'No se pudo resolver el host local de la impresora.' };
        }
    }
    return { ok: true, host, port };
};

const isSafeSerialPortName = (rawPort) => {
    const p = String(rawPort || '').trim();
    return /^COM\d{1,3}$/i.test(p) || /^\/dev\/tty[A-Za-z0-9_-]+$/.test(p);
};

/**
 * Rutas de periféricos y hardware POS (impresoras LAN/USB, gaveta de dinero, balanza serial).
 * Extraídas de routes/settings.js para mantener baja complejidad modular.
 */
function registerSettingsHardwareRoutes(router, { getCachedSettings }) {
    router.post('/test-network-printer', requirePermission('canManageSettings'), validate(testNetworkPrinterSchema), async (req, res) => {
        try {
            const { host, port } = req.body;
            if (!host) {
                return res.status(400).json({ error: 'Debe ingresar la dirección IP de la impresora de red' });
            }
            const validated = await resolveAndValidateLanPrinterTarget(host, port || 9100);
            if (!validated.ok) {
                return res.status(400).json({ error: validated.error });
            }
            const NetworkPrinterService = require('../services/NetworkPrinterService');
            const allSettings = getCachedSettings();
            const companyId = resolveRequestCompanyId(req);
            const userSettings = getUserSettings(allSettings, companyId);
            const bizName = userSettings.businessInfo?.name || 'Isaac POS';

            const result = await NetworkPrinterService.testPrint(validated.host, validated.port, bizName);
            if (result.success) {
                res.json({ success: true, message: result.message || 'Ticket de prueba enviado a la impresora de red con éxito' });
            } else {
                res.status(502).json({ error: result.error || 'No se pudo conectar a la impresora de red' });
            }
        } catch (error) {
            console.error('Network printer test error:', error);
            res.status(500).json({ error: error.message || 'Error al comunicarse con la impresora de red' });
        }
    });

    router.get('/scan-network-printers', requirePermission('canManageSettings'), async (req, res) => {
        try {
            const NetworkPrinterService = require('../services/NetworkPrinterService');
            const printers = await NetworkPrinterService.scanSubnetForPrinters(9100, 350);
            res.json({
                success: true,
                count: printers.length,
                printers
            });
        } catch (error) {
            console.error('Scan network printers error:', error);
            res.status(500).json({ error: 'Error al escanear la red local' });
        }
    });

    router.post('/test-cluster-printers', requirePermission('canManageSettings'), validate(testClusterPrintersSchema), async (req, res) => {
        try {
            const { networkHost, networkPort } = req.body;
            if (networkHost && !isSafeLanPrinterHost(networkHost)) {
                return res.status(400).json({ error: 'Solo se permiten direcciones IP de red local privada (LAN) para impresoras.' });
            }
            const io = req.app.get('io') || global.io;
            const companyId = resolveRequestCompanyId(req);

            const testPayload = {
                id: 'test-' + Date.now(),
                invoiceNumber: 'TEST-DIAGNOSTICO',
                date: new Date().toISOString(),
                customerName: 'DIAGNÓSTICO GLOBAL DE CLÚSTER',
                total: 0.00,
                items: [
                    { productName: 'Prueba de Salud del Clúster', quantity: 1, unitPrice: 0.00, subtotal: 0.00 }
                ]
            };

            if (io) {
                io.to(String(companyId)).emit('lan_print_sale', {
                    sale: testPayload,
                    originStationId: 'cluster-test-trigger',
                    companyId
                });
            }

            let networkResult = { success: false, error: 'No configurada' };
            if (networkHost) {
                const NetworkPrinterService = require('../services/NetworkPrinterService');
                networkResult = await NetworkPrinterService.testPrint(networkHost, networkPort || 9100, 'TEST CLÚSTER');
            }

            res.json({
                success: true,
                message: 'Diagnóstico de clúster emitido correctamente',
                networkResult
            });
        } catch (error) {
            console.error('Test cluster printers error:', error);
            res.status(500).json({ error: error.message || 'Error en prueba de clúster' });
        }
    });

    router.get('/system-printers', async (req, res) => {
        try {
            const LocalPrinterService = require('../services/LocalPrinterService');
            const forceRefresh = req.query.refresh !== 'false';
            const printers = await LocalPrinterService.getSystemPrinters(forceRefresh);
            res.json({
                success: true,
                count: printers.length,
                printers
            });
        } catch (error) {
            console.error('Error fetching system printers:', error);
            res.status(500).json({ success: false, error: error.message, printers: [] });
        }
    });

    router.post('/print-raw', verifyToken, requirePermission(['canAccessPOS', 'canManageSettings']), validate(printRawSchema), async (req, res) => {
        try {
            const { printerName, content, printMode, autoPrint = false } = req.body;
            const LocalPrinterService = require('../services/LocalPrinterService');
            const resolvedPrinter = await LocalPrinterService.resolvePrinterName(printerName);
            if (!resolvedPrinter) {
                if (autoPrint === true) {
                    return res.json({
                        success: false,
                        skipped: true,
                        code: 'NO_PRINTER_DETECTED',
                        message: 'No se detectó una impresora térmica conectada'
                    });
                }
                return res.status(400).json({ success: false, error: 'No se detectó una impresora térmica conectada' });
            }
            await LocalPrinterService.printRaw(content, resolvedPrinter, { printMode });
            res.json({ success: true, message: 'Impresión enviada correctamente', printerName: resolvedPrinter });
        } catch (error) {
            console.error('Error in print-raw:', error);
            res.status(500).json({ success: false, error: error.message });
        }
    });

    router.post('/print-network-raw', verifyToken, requirePermission(['canAccessPOS', 'canManageSettings']), validate(printNetworkRawSchema), async (req, res) => {
        try {
            const { ip, host, port = 9100, dataBase64, content } = req.body || {};
            const targetHost = String(ip || host || '').trim();
            const targetPort = Number(port) || 9100;
            const validated = await resolveAndValidateLanPrinterTarget(targetHost, targetPort);
            if (!validated.ok) {
                return res.status(400).json({ success: false, error: validated.error });
            }
            let payloadBuf;
            if (dataBase64 && typeof dataBase64 === 'string') {
                payloadBuf = Buffer.from(dataBase64, 'base64');
            } else if (content && typeof content === 'string') {
                payloadBuf = Buffer.from(content, 'latin1');
            } else {
                return res.status(400).json({ success: false, error: 'Faltan datos ESC/POS para imprimir.' });
            }
            if (payloadBuf.length === 0 || payloadBuf.length > 262144) {
                return res.status(400).json({ success: false, error: 'Tamaño de trabajo ESC/POS fuera de rango (1B - 256KB).' });
            }
            const NetworkPrinterService = require('../services/NetworkPrinterService');
            const result = await NetworkPrinterService.printNetwork(validated.host, validated.port, payloadBuf);
            return res.json({ success: true, ...result });
        } catch (error) {
            console.error('Error in print-network-raw:', error);
            return res.status(500).json({ success: false, error: error.message || 'Error imprimiendo por red TCP/IP' });
        }
    });

    router.post('/open-drawer', verifyToken, validate(openDrawerSchema), async (req, res) => {
        try {
            const { printerName, sequence, supervisorApprovalId, autoPrint = false } = req.body;
            const LocalPrinterService = require('../services/LocalPrinterService');
            const resolvedPrinter = await LocalPrinterService.resolvePrinterName(printerName);
            if (!resolvedPrinter) {
                if (autoPrint === true) {
                    return res.json({
                        success: false,
                        skipped: true,
                        code: 'NO_PRINTER_DETECTED',
                        message: 'No se detectó una impresora conectada para abrir la gaveta'
                    });
                }
                return res.status(400).json({ success: false, error: 'No se detectó una impresora conectada para abrir la gaveta' });
            }

            const userRole = (req.user?.role || '').toLowerCase();
            const isPrivileged = userRole === 'admin' || userRole === 'superadmin' || userRole === 'owner' || userRole === 'dueño';
            const hasPermission = req.user?.permissions?.canOpenDrawer === true;

            if (!isPrivileged && !hasPermission) {
                if (!supervisorApprovalId) {
                    return res.status(403).json({ error: 'forbidden', message: 'Se requiere autorización de supervisor para abrir la gaveta de dinero.' });
                }
                try {
                    const { Op } = require('sequelize');
                    const { SupervisorApproval } = require('../database/models');
                    const companyId = resolveRequestCompanyId(req);
                    const now = new Date();
                    const approval = await SupervisorApproval.findOne({
                        where: {
                            id: String(supervisorApprovalId),
                            companyId,
                            used: false,
                            [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gte]: now } }]
                        }
                    });
                    const normalizedAct = String(approval?.actionType || '').trim().toUpperCase();
                    const allowedDrawerActions = new Set([
                        'APERTURA MANUAL DE GAVETA',
                        'APERTURA DE GAVETA (CONFIGURACIÓN)',
                        'APERTURA DE GAVETA (CONFIGURACION)',
                        'OPEN_DRAWER'
                    ]);
                    if (!approval || !allowedDrawerActions.has(normalizedAct)) {
                        return res.status(403).json({ error: 'forbidden', message: 'Aprobación de supervisor inválida, de ámbito incorrecto, expirada o ya utilizada.' });
                    }
                    const [consumedCount] = await SupervisorApproval.update(
                        { used: true, usedAt: now },
                        {
                            where: {
                                id: approval.id,
                                companyId,
                                used: false,
                                [Op.or]: [{ expiresAt: null }, { expiresAt: { [Op.gte]: now } }]
                            }
                        }
                    );
                    if (consumedCount !== 1) {
                        return res.status(403).json({ error: 'forbidden', message: 'La aprobación de supervisor ya fue utilizada.' });
                    }
                } catch (_authErr) {
                    return res.status(403).json({ error: 'forbidden', message: 'Fallo al verificar autorización de supervisor.' });
                }
            }

            await LocalPrinterService.openDrawer({
                printerName: resolvedPrinter,
                sequence,
                user: req.user,
                reason: supervisorApprovalId
                    ? `Apertura desde Configuración autorizada por supervisor (Ref #${supervisorApprovalId})`
                    : 'Apertura desde Configuración'
            });

            try {
                const auditController = require('../controllers/audit');
                const description = supervisorApprovalId
                    ? `Apertura de gaveta desde Configuración autorizada por supervisor (Ref #${supervisorApprovalId})`
                    : `Apertura de gaveta desde Configuración por usuario ${req.user.username || req.user.id}`;
                auditController.logAction(
                    req.user.id,
                    resolveRequestCompanyId(req),
                    'DRAWER_MANUAL_OPEN',
                    description,
                    printerName
                );
            } catch (_auditErr) {
                console.warn('[Settings] Aviso registrando auditoría de apertura de gaveta:', _auditErr.message);
            }

            res.json({ success: true, message: 'Pulso de apertura de gaveta enviado' });
        } catch (error) {
            console.error('Error in open-drawer:', error);
            res.status(500).json({ success: false, error: error.message });
        }
    });

    const ScaleService = require('../services/ScaleService');

    router.get('/scale/ports', verifyToken, requirePermission(['canAccessPOS', 'canManageSettings']), async (req, res) => {
        try {
            const ports = await ScaleService.listPorts();
            res.json({ success: true, ports });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.get('/scale/read', verifyToken, requirePermission(['canAccessPOS', 'canManageSettings']), async (req, res) => {
        try {
            const port = req.query.port || 'COM1';
            if (!isSafeSerialPortName(port)) {
                return res.status(400).json({ success: false, error: 'Nombre de puerto serial inválido' });
            }
            const baudRate = parseInt(req.query.baudRate, 10) || 9600;
            const result = await ScaleService.readWeight(port, baudRate);
            res.json(result);
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.post('/scale/tare', verifyToken, requirePermission(['canAccessPOS', 'canManageSettings']), validate(scaleCommandSchema), async (req, res) => {
        try {
            const port = req.body.port || 'COM1';
            if (!isSafeSerialPortName(port)) {
                return res.status(400).json({ success: false, error: 'Nombre de puerto serial inválido' });
            }
            const result = await ScaleService.sendCommand(port, 'T');
            res.json(result);
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    router.post('/scale/zero', verifyToken, requirePermission(['canAccessPOS', 'canManageSettings']), validate(scaleCommandSchema), async (req, res) => {
        try {
            const port = req.body.port || 'COM1';
            if (!isSafeSerialPortName(port)) {
                return res.status(400).json({ success: false, error: 'Nombre de puerto serial inválido' });
            }
            const result = await ScaleService.sendCommand(port, 'Z');
            res.json(result);
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
}

module.exports = {
    registerSettingsHardwareRoutes,
    isPrivateRfc1918Ipv4,
    isSafeLanPrinterHost,
    resolveAndValidateLanPrinterTarget,
    isSafeSerialPortName
};
