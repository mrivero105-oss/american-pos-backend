import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const isolatedUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-desktop-audit-'));
process.env.ISAAC_TEST_ISOLATED = '1';
process.env.NODE_ENV = 'test';
process.env.DB_NAME_FORCE = 'americanpos_test';
process.env.DISABLE_BACKGROUND_WORKERS = 'true';
process.env.USER_DATA_PATH = isolatedUserDataDir;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'desk-audit-jwt-' + crypto.randomBytes(16).toString('hex');

const express = require('express');
const jwt = require('jsonwebtoken');
const { sequelize } = require('../database/connection');
const { runPostConnectMigrations } = require('../database/schemaMigrator');
const {
    User,
    Product,
    Customer,
    Sale,
    SaleItem,
    StockMovement,
    AuditLog,
    CashShift,
    CashMovement,
    CreditHistory,
    SupervisorApproval,
    StockAlert,
    Branch
} = require('../database/models');

const OnlineLicenseService = require('../services/OnlineLicenseService');
const SaleService = require('../services/SaleService');
const CashService = require('../services/CashService');
const { canonicalizePaymentMethodId, applyMovementToBreakdown } = require('../services/cash/cashHelpers');
const { parseAndNormalizeExtraction, INVOICE_EXTRACTION_SCHEMA } = require('../services/ai/invoiceReconciler');
const stockAlertsRouter = require('../routes/stockAlerts');

function httpJson(url, { method = 'GET', body = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const data = body ? JSON.stringify(body) : null;
        const req = http.request(url, {
            method,
            headers: {
                'Content-Type': 'application/json',
                ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
                ...headers
            }
        }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                try {
                    resolve({ statusCode: res.statusCode, body: JSON.parse(raw) });
                } catch {
                    resolve({ statusCode: res.statusCode, body: raw });
                }
            });
        });
        req.on('error', reject);
        if (data) req.write(data);
        req.end();
    });
}

test.after(async () => {
    try { await sequelize.close(); } catch (_) {}
    try { fs.rmSync(isolatedUserDataDir, { recursive: true, force: true }); } catch (_) {}
});

test('C1 — OnlineLicenseService prioriza cloud_license_config.json (y desactivación explícita) sobre LICENSE_GATEWAY_URL', () => {
    const prevGatewayEnv = process.env.LICENSE_GATEWAY_URL;
    const prevLockedEnv = process.env.LOCKED_LICENSE_GATEWAY_URL;
    try {
        delete process.env.LOCKED_LICENSE_GATEWAY_URL;
        process.env.LICENSE_GATEWAY_URL = 'https://env-gateway.example.com/v1';

        const cfgPath = path.join(isolatedUserDataDir, 'cloud_license_config.json');
        if (fs.existsSync(cfgPath)) fs.unlinkSync(cfgPath);

        // Sin archivo local -> fallback a variable de entorno
        assert.equal(OnlineLicenseService.getGatewayUrl(), 'https://env-gateway.example.com/v1');

        // Al guardar URL en cloud_license_config.json -> prevalece sobre env
        OnlineLicenseService.saveGatewayUrl('http://127.0.0.1:4555/');
        assert.equal(OnlineLicenseService.getGatewayUrl(), 'http://127.0.0.1:4555');

        // Al guardar '' (modo offline explícito) -> respeta desactivación sin volver a env
        OnlineLicenseService.saveGatewayUrl('');
        assert.equal(OnlineLicenseService.getGatewayUrl(), '');
    } finally {
        if (prevGatewayEnv === undefined) delete process.env.LICENSE_GATEWAY_URL;
        else process.env.LICENSE_GATEWAY_URL = prevGatewayEnv;
        if (prevLockedEnv === undefined) delete process.env.LOCKED_LICENSE_GATEWAY_URL;
        else process.env.LOCKED_LICENSE_GATEWAY_URL = prevLockedEnv;
    }
});

test('A5 — SaleService separa ámbitos de SupervisorApproval entre crédito, descuentos y precios', async () => {
    await sequelize.authenticate();
    await runPostConnectMigrations(sequelize);

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const companyId = `audit_a5_${suffix}`;
    const adminId = `ADM_A5_${suffix}`;
    const cashierId = `CSH_A5_${suffix}`;
    const branchId = `BR_A5_${suffix}`;
    const prodId = `PRD_A5_${suffix}`;
    const custId = `CUS_A5_${suffix}`;
    const appCreditId = `APP_CRD_${suffix}`;
    const appDiscId = `APP_DSC_${suffix}`;
    const saleBlockedId = `SAL_BLK_${suffix}`;

    try {
        await User.bulkCreate([
            {
                id: adminId,
                username: `adm_a5_${suffix}`,
                name: 'Admin A5',
                password: '$2a$10$dummyhashvalueforauditonly12345678901234567890',
                role: 'admin',
                status: 'active',
                companyId,
                permissions: {}
            },
            {
                id: cashierId,
                username: `csh_a5_${suffix}`,
                name: 'Cajero A5',
                password: '$2a$10$dummyhashvalueforauditonly12345678901234567890',
                role: 'cashier',
                status: 'active',
                companyId,
                permissions: { canAccessPOS: true, canApplyDiscounts: false, canModifyPrices: false }
            }
        ]);

        await Branch.create({
            id: branchId,
            userId: adminId,
            companyId,
            name: 'Principal A5',
            isMain: true,
            isActive: true
        });

        await Product.create({
            id: prodId,
            userId: adminId,
            companyId,
            name: 'Producto A5',
            price: 10,
            cost: 5,
            stockQuantity: 100,
            stock: 100,
            status: 'active'
        });

        await Customer.create({
            id: custId,
            userId: adminId,
            companyId,
            name: 'Cliente Bloqueado A5',
            creditLimit: 50,
            creditBalance: 0,
            isCreditBlocked: true,
            isActive: true
        });

        await SupervisorApproval.bulkCreate([
            {
                id: appCreditId,
                companyId,
                performedBy: cashierId,
                approvedBy: adminId,
                actionType: 'CREDIT_LIMIT_OVERRIDE',
                used: false
            },
            {
                id: appDiscId,
                companyId,
                performedBy: cashierId,
                approvedBy: adminId,
                actionType: 'HIGH_DISCOUNT',
                used: false
            }
        ]);

        const cashierReqUser = {
            id: cashierId,
            role: 'cashier',
            name: 'Cajero A5',
            companyId,
            activeBranchId: branchId,
            permissions: { canAccessPOS: true, canApplyDiscounts: false, canModifyPrices: false }
        };

        // 1. Aprobación CREDIT_LIMIT_OVERRIDE NO debe autorizar un descuento
        await assert.rejects(
            () => SaleService.processSale(cashierReqUser, {
                id: `SAL_FAIL_DSC_${suffix}`,
                branchId,
                items: [{ id: prodId, productId: prodId, name: 'Producto A5', quantity: 1, price: 10 }],
                discount: 2,
                total: 8,
                paymentMethod: 'cash',
                paymentMethods: [{ method: 'cash', amount: 8, currency: 'USD' }],
                supervisorApprovalId: appCreditId
            }, { bypassShiftCheck: true }),
            /no autoriza aplicación de descuentos/i
        );

        // 2. Aprobación CREDIT_LIMIT_OVERRIDE NO debe autorizar alterar precio
        await assert.rejects(
            () => SaleService.processSale(cashierReqUser, {
                id: `SAL_FAIL_PRC_${suffix}`,
                branchId,
                items: [{ id: prodId, productId: prodId, name: 'Producto A5', quantity: 1, price: 6 }],
                total: 6,
                paymentMethod: 'cash',
                paymentMethods: [{ method: 'cash', amount: 6, currency: 'USD' }],
                supervisorApprovalId: appCreditId
            }, { bypassShiftCheck: true }),
            /no autoriza modificación de precios/i
        );

        // 3. Aprobación HIGH_DISCOUNT NO debe autorizar salto de bloqueo de crédito
        await assert.rejects(
            () => SaleService.processSale(cashierReqUser, {
                id: `SAL_FAIL_CRD_${suffix}`,
                branchId,
                customerId: custId,
                customerName: 'Cliente Bloqueado A5',
                items: [{ id: prodId, productId: prodId, name: 'Producto A5', quantity: 1, price: 10 }],
                total: 10,
                paymentMethod: 'fiado',
                paymentMethods: [{ method: 'fiado', amount: 10, currency: 'USD' }],
                supervisorApprovalId: appDiscId
            }, { bypassShiftCheck: true }),
            /CREDIT_ERROR/i
        );

        // 4. Aprobación CREDIT_LIMIT_OVERRIDE SÍ autoriza venta a crédito del cliente bloqueado
        const okSale = await SaleService.processSale(cashierReqUser, {
            id: saleBlockedId,
            branchId,
            customerId: custId,
            customerName: 'Cliente Bloqueado A5',
            items: [{ id: prodId, productId: prodId, name: 'Producto A5', quantity: 1, price: 10 }],
            total: 10,
            paymentMethod: 'fiado',
            paymentMethods: [{ method: 'fiado', amount: 10, currency: 'USD' }],
            supervisorApprovalId: appCreditId
        }, { bypassShiftCheck: true });

        assert.equal(okSale.status, 'completed');
        const usedApproval = await SupervisorApproval.findByPk(appCreditId);
        assert.equal(usedApproval.used, true);
    } finally {
        await AuditLog.destroy({ where: { companyId } }).catch(() => {});
        await CreditHistory.destroy({ where: { companyId } }).catch(() => {});
        await StockMovement.destroy({ where: { companyId } }).catch(() => {});
        await SaleItem.destroy({ where: { companyId } }).catch(() => {});
        await Sale.destroy({ where: { companyId } }).catch(() => {});
        await SupervisorApproval.destroy({ where: { companyId } }).catch(() => {});
        await Customer.destroy({ where: { companyId } }).catch(() => {});
        await Product.destroy({ where: { companyId } }).catch(() => {});
        await Branch.destroy({ where: { companyId } }).catch(() => {});
        await User.destroy({ where: { companyId } }).catch(() => {});
    }
});

test('A6 — CashShiftService y cashHelpers enrutan EUR correctamente y calculan auto-cierre >12h sobre efectivo+movimientos', async () => {
    await sequelize.authenticate();
    await runPostConnectMigrations(sequelize);

    assert.equal(canonicalizePaymentMethodId('Efectivo EUR'), 'cash_eur');
    const breakdown = { cash: 10 };
    applyMovementToBreakdown({ type: 'in', currency: 'EUR', amount: 25 }, breakdown, []);
    assert.equal(breakdown.cash_eur, 25);
    assert.equal(breakdown.cash, 10);

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const companyId = `audit_a6_${suffix}`;
    const userId = `USR_A6_${suffix}`;
    const staleShiftId = `SHF_OLD_${suffix}`;
    let newShiftId = null;

    // Guardar SETTINGS_FILE temporal en isolatedUserDataDir con tasa USD=500 y EUR=600
    const { SETTINGS_FILE } = require('../config/paths');
    const prevSettingsRaw = fs.existsSync(SETTINGS_FILE) ? fs.readFileSync(SETTINGS_FILE, 'utf8') : null;
    try {
        fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
        fs.writeFileSync(SETTINGS_FILE, JSON.stringify({
            [companyId]: {
                exchangeRate: 500,
                euroRate: 600,
                currencyMode: 'BOTH',
                businessInfo: { country: 'Venezuela' },
                paymentMethods: [
                    { id: 'cash', name: 'Efectivo USD', type: 'CASH', currency: 'USD' },
                    { id: 'cash_eur', name: 'Efectivo €', type: 'CASH', currency: 'EUR' },
                    { id: 'fiado', name: 'Crédito', type: 'CREDIT', currency: 'USD' }
                ]
            }
        }), 'utf8');

        await User.create({
            id: userId,
            username: `usr_a6_${suffix}`,
            name: 'Cajero A6',
            password: '$2a$10$dummyhashvalueforauditonly12345678901234567890',
            role: 'cashier',
            status: 'active',
            companyId,
            permissions: {}
        });

        const fourteenHoursAgo = new Date(Date.now() - 14 * 3600 * 1000).toISOString();
        await CashShift.create({
            id: staleShiftId,
            openedAt: fourteenHoursAgo,
            status: 'open',
            userId,
            companyId,
            userName: 'Cajero A6',
            registerId: 'REG-A6',
            registerName: 'Caja A6',
            initialAmount: 20,
            initialBreakdown: { cash: 20 },
            expectedAmount: 20
        });

        // Venta de $10 efectivo + venta de $50 crédito + ingreso de 10 EUR (= 10*600/500 = $12 USD)
        await Sale.bulkCreate([
            {
                id: `S_CASH_${suffix}`,
                companyId,
                userId,
                cashShiftId: staleShiftId,
                registerId: 'REG-A6',
                paymentMethod: 'cash',
                paymentMethods: [{ method: 'cash', amount: 10, currency: 'USD', appliedAmount: 10, appliedAmountUsd: 10 }],
                total: 10,
                subtotal: 10,
                tax: 0,
                status: 'completed',
                date: new Date(Date.now() - 2 * 3600 * 1000).toISOString()
            },
            {
                id: `S_CRD_${suffix}`,
                companyId,
                userId,
                cashShiftId: staleShiftId,
                registerId: 'REG-A6',
                paymentMethod: 'fiado',
                paymentMethods: [{ method: 'fiado', amount: 50, currency: 'USD' }],
                total: 50,
                subtotal: 50,
                tax: 0,
                status: 'completed',
                date: new Date(Date.now() - 2 * 3600 * 1000).toISOString()
            }
        ]);

        await CashMovement.create({
            id: `MOV_EUR_${suffix}`,
            shiftId: staleShiftId,
            userId,
            userName: 'Cajero A6',
            companyId,
            type: 'in',
            category: 'INCOME',
            amount: 10,
            currency: 'EUR',
            paymentMethodId: 'cash_eur',
            reason: 'Ingreso EUR prueba',
            timestamp: new Date().toISOString()
        });

        // Abrir nuevo turno debe auto-cerrar el turno >12h con expectedAmount = 20 + 10 + 12 = 42 (excluyendo $50 crédito)
        const opened = await CashService.openShift(
            { id: userId, companyId, name: 'Cajero A6' },
            { amount: 15, registerId: 'REG-A6', registerName: 'Caja A6' }
        );
        newShiftId = opened.id;

        const closedStale = await CashShift.findByPk(staleShiftId);
        assert.equal(closedStale.status, 'closed');
        assert.equal(Number(closedStale.expectedAmount), 42);

        // Verificar que addMovement en EUR asigna paymentMethodId='cash_eur'
        const eurMov = await CashService.addMovement(
            { id: userId, companyId, name: 'Cajero A6' },
            { shiftId: newShiftId, type: 'in', amount: 5, currency: 'EUR', reason: 'Fondo EUR' }
        );
        assert.equal(eurMov.paymentMethodId, 'cash_eur');
    } finally {
        if (prevSettingsRaw === null) {
            try { fs.unlinkSync(SETTINGS_FILE); } catch (_) {}
        } else {
            fs.writeFileSync(SETTINGS_FILE, prevSettingsRaw, 'utf8');
        }
        await AuditLog.destroy({ where: { companyId } }).catch(() => {});
        await CashMovement.destroy({ where: { companyId } }).catch(() => {});
        await Sale.destroy({ where: { companyId } }).catch(() => {});
        await CashShift.destroy({ where: { companyId } }).catch(() => {});
        await User.destroy({ where: { companyId } }).catch(() => {});
    }
});

test('A7 — PUT /stock-alerts/:id/resolve exige canManageInventory', async () => {
    await sequelize.authenticate();
    await runPostConnectMigrations(sequelize);

    const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    const companyId = `audit_a7_${suffix}`;
    const cashierId = `CSH_A7_${suffix}`;
    const invManagerId = `INV_A7_${suffix}`;
    const alertId = `ALT_A7_${suffix}`;

    let server = null;
    try {
        await User.bulkCreate([
            {
                id: cashierId,
                username: `csh_a7_${suffix}`,
                name: 'Cajero A7',
                password: '$2a$10$dummyhashvalueforauditonly12345678901234567890',
                role: 'cashier',
                status: 'active',
                companyId,
                currentSessionId: `ses_c_${suffix}`,
                permissions: { canAccessPOS: true, canManageInventory: false }
            },
            {
                id: invManagerId,
                username: `inv_a7_${suffix}`,
                name: 'Inventario A7',
                password: '$2a$10$dummyhashvalueforauditonly12345678901234567890',
                role: 'cashier',
                status: 'active',
                companyId,
                currentSessionId: `ses_i_${suffix}`,
                permissions: { canManageInventory: true }
            }
        ]);

        await StockAlert.create({
            id: alertId,
            productId: `PRD_${suffix}`,
            productName: 'Producto Alerta A7',
            saleId: `SAL_${suffix}`,
            companyId,
            cashierName: 'Cajero A7',
            registerName: 'Caja 1',
            expectedStock: 0,
            soldQuantity: 1,
            overdraftAmount: 1,
            resolved: false
        });

        const cashierToken = jwt.sign(
            { id: cashierId, role: 'cashier', companyId, sessionId: `ses_c_${suffix}`, permissions: { canManageInventory: false } },
            process.env.JWT_SECRET,
            { algorithm: 'HS256', expiresIn: '1h' }
        );
        const invToken = jwt.sign(
            { id: invManagerId, role: 'cashier', companyId, sessionId: `ses_i_${suffix}`, permissions: { canManageInventory: true } },
            process.env.JWT_SECRET,
            { algorithm: 'HS256', expiresIn: '1h' }
        );

        const app = express();
        app.use(express.json());
        app.use('/stock-alerts', stockAlertsRouter);
        server = await new Promise((resolve) => {
            const s = app.listen(0, '127.0.0.1', () => resolve(s));
        });
        const baseUrl = `http://127.0.0.1:${server.address().port}`;

        const deniedRes = await httpJson(`${baseUrl}/stock-alerts/${alertId}/resolve`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${cashierToken}` }
        });
        assert.equal(deniedRes.statusCode, 403);

        const okRes = await httpJson(`${baseUrl}/stock-alerts/${alertId}/resolve`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${invToken}` }
        });
        assert.equal(okRes.statusCode, 200);
        assert.equal(okRes.body.success, true);
    } finally {
        if (server) await new Promise((resolve) => server.close(() => resolve()));
        await StockAlert.destroy({ where: { companyId } }).catch(() => {});
        await User.destroy({ where: { companyId } }).catch(() => {});
    }
});

test('M2 — invoiceReconciler soporta facturas en EUR y COP con tasa de impuesto regional', () => {
    assert.deepEqual(INVOICE_EXTRACTION_SCHEMA.properties.currency.enum, ['BS', 'USD', 'EUR', 'COP']);

    const eurDoc = parseAndNormalizeExtraction({
        documentType: 'INVOICE',
        currency: 'EUR',
        hasDocTax: true,
        items: [{ externalName: 'ACEITE OLIVA 1L', purchasedQuantity: 5, price: 12.5, isExempt: false }]
    }, { defaultCurrency: 'EUR', defaultTaxRate: 21 });
    assert.equal(eurDoc.currency, 'EUR');
    assert.equal(eurDoc.items[0].taxRate, 21);

    const copDoc = parseAndNormalizeExtraction({
        documentType: 'INVOICE',
        currency: 'COP',
        hasDocTax: true,
        items: [{ externalName: 'ARROZ DIANA', purchasedQuantity: 10, price: 4500, isExempt: false }]
    }, { defaultCurrency: 'COP', defaultTaxRate: 19 });
    assert.equal(copDoc.currency, 'COP');
    assert.equal(copDoc.items[0].taxRate, 19);
});
