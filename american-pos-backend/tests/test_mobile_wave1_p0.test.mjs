import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const isolatedUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-pos-wave1-p0-'));
process.env.NODE_ENV = 'test';
process.env.ISAAC_TEST_ISOLATED = '1';
process.env.DB_NAME_FORCE = process.env.DB_NAME_FORCE || 'americanpos_test';
process.env.DISABLE_BACKGROUND_WORKERS = 'true';
process.env.USER_DATA_PATH = isolatedUserDataDir;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'wave1-jwt-' + crypto.randomBytes(24).toString('hex');
process.env.LEGACY_HMAC_SECRET = process.env.LEGACY_HMAC_SECRET || 'wave1-hmac-' + crypto.randomBytes(24).toString('hex');
process.env.SYNC_SECRET_KEY = process.env.SYNC_SECRET_KEY || 'wave1-sync-' + crypto.randomBytes(24).toString('hex');
process.env.BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY || 'wave1-backup-' + crypto.randomBytes(24).toString('hex');
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET || 'wave1-audit-' + crypto.randomBytes(24).toString('hex');
process.env.OWNER_SECRET_KEY = process.env.OWNER_SECRET_KEY || 'wave1-owner-' + crypto.randomBytes(16).toString('hex');
process.env.LAN_CLUSTER_SECRET = process.env.LAN_CLUSTER_SECRET || 'wave1-lan-' + crypto.randomBytes(24).toString('hex');

const { publicKey: rsaPub, privateKey: rsaPriv } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
process.env.LICENSE_PUBLIC_KEY_PEM = rsaPub;
process.env.LICENSE_PRIVATE_KEY_PEM = rsaPriv;

const bcrypt = require('bcryptjs');
const DbConfigManager = require('../config/dbConfigManager');
const { startServer } = require('../index');
const licenseUtils = require('../utils/licenseUtils');
const { runWithTenantContext } = require('../database/tenantContext');
const LANClusterService = require('../services/LANClusterService');

async function reqJson(baseUrl, reqPath, { method = 'GET', token = null, headers = {}, body = null } = {}) {
    const res = await fetch(`${baseUrl}${reqPath}`, {
        method,
        headers: {
            ...(body ? { 'Content-Type': 'application/json' } : {}),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...headers
        },
        body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* respuesta texto plano */ }
    return { status: res.status, headers: res.headers, json, text };
}

let srvHandle = null;
const cleanup = {
    companyId: null,
    adminUserId: null,
    licenseId: null
};

test.after(async () => {
    try {
        const {
            sequelize,
            Product,
            ProductPresentation,
            VarianteProducto,
            BranchStock,
            Branch,
            CashShift,
            Sale,
            SaleItem,
            User,
            License
        } = require('../database/models');

        await runWithTenantContext({ companyId: '', userId: 'w1-cleanup', isSuperAdmin: true }, async () => {
            if (cleanup.companyId) {
                const sales = await Sale.findAll({ where: { companyId: cleanup.companyId }, attributes: ['id'], raw: true }).catch(() => []);
                const saleIds = sales.map(s => s.id);
                if (saleIds.length > 0) {
                    await SaleItem.destroy({ where: { saleId: saleIds } }).catch(() => {});
                }
                await Sale.destroy({ where: { companyId: cleanup.companyId } }).catch(() => {});
                await CashShift.destroy({ where: { companyId: cleanup.companyId } }).catch(() => {});
                await BranchStock.destroy({ where: { companyId: cleanup.companyId } }).catch(() => {});
                await ProductPresentation.destroy({ where: { companyId: cleanup.companyId } }).catch(() => {});
                const prods = await Product.findAll({ where: { companyId: cleanup.companyId }, attributes: ['id'], raw: true }).catch(() => []);
                const prodIds = prods.map(p => p.id);
                if (prodIds.length > 0) {
                    await VarianteProducto.destroy({ where: { producto_id: prodIds } }).catch(() => {});
                }
                await Product.destroy({ where: { companyId: cleanup.companyId } }).catch(() => {});
                await Branch.destroy({ where: { companyId: cleanup.companyId } }).catch(() => {});
                await sequelize.query(`DELETE FROM "IdempotencyKeys" WHERE "companyId" = :companyId`, {
                    replacements: { companyId: cleanup.companyId }
                }).catch(() => {});
            }
            if (cleanup.adminUserId) {
                await User.destroy({ where: { id: cleanup.adminUserId } }).catch(() => {});
            }
            if (cleanup.licenseId) {
                await License.destroy({ where: { id: cleanup.licenseId } }).catch(() => {});
            }
        });
    } catch (_) { /* limpieza best effort */ }

    if (srvHandle && typeof srvHandle.stopServer === 'function') {
        await srvHandle.stopServer();
    }
    try {
        fs.rmSync(isolatedUserDataDir, { recursive: true, force: true });
    } catch (_) { /* noop */ }
});

test('Ola 1 P0 Backend: /sync/initial-adoption completo, 409/idempotencia en caja y broadcast LAN único sin duplicación', async () => {
    assert.equal(DbConfigManager.getConfig().database, 'americanpos_test');
    srvHandle = await startServer([0], isolatedUserDataDir);
    const dbReady = await srvHandle.dbInitPromise;
    assert.equal(dbReady, true);
    const baseUrl = `http://127.0.0.1:${srvHandle.mainPort}`;

    const { User, Product, ProductPresentation, VarianteProducto, Branch, BranchStock, License } = require('../database/models');
    const ts = Date.now();
    const companyId = `w1-comp-${ts}`;
    const adminUserId = `w1-admin-${ts}`;
    const adminUsername = `w1_admin_${ts}`;
    const adminPass = 'Wave1#P0Pass2026!';
    const licenseId = `lic-w1-${ts}`;
    const branchId = `w1-branch-${ts}`;
    const otherBranchId = `w1-branch-other-${ts}`;
    const prodId = `w1-prod-${ts}`;
    const serviceProdId = `w1-srv-${ts}`;

    cleanup.companyId = companyId;
    cleanup.adminUserId = adminUserId;
    cleanup.licenseId = licenseId;

    const machineId = await licenseUtils.getMachineId();
    const validKey = licenseUtils.generateKeyV2(machineId, 365);
    const pwdHash = bcrypt.hashSync(adminPass, 8);

    await runWithTenantContext({ companyId: '', userId: 'w1-seed', isSuperAdmin: true }, async () => {
        await License.update({ status: 'revoked' }, { where: { machineId, status: 'active' } });
        await License.create({
            id: licenseId,
            machineId,
            licenseKey: validKey,
            activatedAt: new Date().toISOString(),
            expiresAt: null,
            status: 'active'
        });

        await Branch.create({ id: branchId, name: 'Sucursal Norte', companyId });
        await Branch.create({ id: otherBranchId, name: 'Sucursal Sur', companyId });

        await User.create({
            id: adminUserId,
            username: adminUsername,
            email: `${adminUsername}@test.local`,
            name: 'Admin Ola 1',
            password: pwdHash,
            role: 'owner',
            companyId,
            activeBranchId: branchId,
            status: 'active',
            permissions: {
                canAccessPOS: true,
                canManageInventory: true,
                canManageSettings: true,
                canManageCashShift: true,
                canViewCosts: true
            }
        });

        await Product.create({
            id: prodId,
            name: 'Harina Ola 1',
            price: 3.0,
            cost: 1.8,
            stock: 40,
            stockQuantity: 40,
            taxStatus: 'exento',
            unitsPerBulk: 20,
            bulkPrice: 54,
            isFractional: false,
            stockUnit: 'kg',
            es_controlado: true,
            principio_activo: 'Maíz Blanco',
            companyId,
            userId: adminUserId,
            status: 'active'
        });

        await ProductPresentation.create({
            id: `w1-pres-${ts}`,
            productId: prodId,
            name: 'Bulto x20',
            factorConversion: 20,
            price: 54,
            companyId
        });

        await VarianteProducto.create({
            id: `w1-var-${ts}`,
            producto_id: prodId,
            talla: '1kg',
            color: 'Amarillo',
            stock: 15
        });

        await BranchStock.create({ productId: prodId, branchId, quantity: 14, companyId });
        await BranchStock.create({ productId: prodId, branchId: otherBranchId, quantity: 26, companyId });

        await Product.create({
            id: serviceProdId,
            name: 'Delivery Express',
            category: 'Servicios',
            price: 5.0,
            stock: 100,
            stockQuantity: 100,
            taxStatus: 'exento',
            companyId,
            userId: adminUserId,
            status: 'active'
        });
    });

    const loginRes = await reqJson(baseUrl, '/auth/login', {
        method: 'POST',
        body: { username: adminUsername, password: adminPass }
    });
    assert.equal(loginRes.status, 200, `Login falló: ${loginRes.text}`);
    const token = loginRes.json.token;

    // Configurar región Venezuela + tasas + IGTF antes de probar /sync/initial-adoption (P0-07)
    const regionRes = await reqJson(baseUrl, '/settings/region', {
        method: 'POST',
        token,
        body: { country: 'Venezuela' }
    });
    assert.equal(regionRes.status, 200, `Region setup falló: ${regionRes.text}`);

    const rateRes = await reqJson(baseUrl, '/settings/rate', {
        method: 'POST',
        token,
        body: { rate: 48.5, euroRate: 52.1 }
    });
    assert.equal(rateRes.status, 200, `Rate update falló: ${rateRes.text}`);

    const binRateRes = await reqJson(baseUrl, '/settings/binance/rate', {
        method: 'POST',
        token,
        body: { rate: 50.25 }
    });
    assert.equal(binRateRes.status, 200, `Binance rate falló: ${binRateRes.text}`);

    const taxRes = await reqJson(baseUrl, '/settings/taxes', {
        method: 'POST',
        token,
        body: { ivaEnabled: true, ivaRate: 16, igtfEnabled: true, igtfRate: 3 }
    });
    assert.equal(taxRes.status, 200, `Taxes setup falló: ${taxRes.text}`);

    // [P0-07] GET /api/sync/initial-adoption debe incluir Presentations, Variantes, BranchStock de sucursal activa, servicio e impuestos/tasas
    const adoptRes = await reqJson(baseUrl, `/api/sync/initial-adoption?branchId=${branchId}`, { token });
    assert.equal(adoptRes.status, 200, `initial-adoption falló: ${adoptRes.text}`);
    assert.equal(adoptRes.json.success, true);

    const adoptedProd = adoptRes.json.products.find(p => p.id === prodId);
    assert.ok(adoptedProd, 'Debe devolver el producto principal');
    assert.equal(adoptedProd.stockQuantity, 14, 'Debe respetar stock de branchId activa (14) sin mezclar sucursal Sur');
    assert.equal(adoptedProd.unitsPerBulk, 20);
    assert.equal(adoptedProd.bulkPrice, 54);
    assert.equal(adoptedProd.es_controlado, true);
    assert.equal(adoptedProd.principio_activo, 'Maíz Blanco');
    assert.equal(adoptedProd.Presentations.length, 1);
    assert.equal(adoptedProd.Variantes.length, 1);

    const adoptedService = adoptRes.json.products.find(p => p.id === serviceProdId);
    assert.ok(adoptedService);
    assert.equal(adoptedService.isService, true);
    assert.equal(adoptedService.allowNegative, true);
    assert.equal(adoptedService.stockQuantity, 0);

    assert.equal(adoptRes.json.settings.exchangeRate, 48.5);
    assert.equal(adoptRes.json.settings.euroRate, 52.1);
    assert.equal(adoptRes.json.settings.binanceRate, 50.25);
    assert.equal(adoptRes.json.settings.igtfEnabled, true);
    assert.equal(adoptRes.json.settings.igtfRate, 3);
    assert.equal(adoptRes.json.settings.taxConfig.ivaRate, 16);

    // [P0-05] POST /cash/open duplicado retorna HTTP 409 con code + existingShift y POST /cash/close es idempotente
    const registerId = `CAJA-W1-${ts}`;
    const open1 = await reqJson(baseUrl, '/cash/open', {
        method: 'POST',
        token,
        body: { amount: 25, initialAmountUsd: 25, registerId }
    });
    assert.equal(open1.status, 201, `Apertura 1 falló: ${open1.text}`);
    const realShiftId = open1.json.id;

    const openDup = await reqJson(baseUrl, '/cash/open', {
        method: 'POST',
        token,
        body: { amount: 25, initialAmountUsd: 25, registerId }
    });
    assert.equal(openDup.status, 409);
    assert.equal(openDup.json.code, 'SHIFT_ALREADY_OPEN');
    assert.equal(openDup.json.existingShift.id, realShiftId);

    const closeKey = `w1-close-idem-${ts}`;
    const close1 = await reqJson(baseUrl, '/cash/close', {
        method: 'POST',
        token,
        headers: { 'Idempotency-Key': closeKey },
        body: { registerId, finalAmount: 25, declaredUsd: 25, declaredBs: 0 }
    });
    assert.equal(close1.status, 200, `Cierre 1 falló: ${close1.text}`);

    const closeReplay = await reqJson(baseUrl, '/cash/close', {
        method: 'POST',
        token,
        headers: { 'Idempotency-Key': closeKey },
        body: { registerId, finalAmount: 25, declaredUsd: 25, declaredBs: 0 }
    });
    assert.equal(closeReplay.status, 200);
    assert.equal(closeReplay.json.id, realShiftId);

    // [P0-10] syncOfflineSales emite un único evento lan_stock_update con eventId, companyId y productId sin sufijo __bulk
    const taxOffRes = await reqJson(baseUrl, '/settings/taxes', {
        method: 'POST',
        token,
        body: { ivaEnabled: false, ivaRate: 0, igtfEnabled: false, igtfRate: 0 }
    });
    assert.equal(taxOffRes.status, 200);

    const capturedEvents = [];
    const origBroadcast = LANClusterService.broadcastLANEvent;
    LANClusterService.broadcastLANEvent = (eventName, payload) => {
        capturedEvents.push({ eventName, payload });
    };

    try {
        const offlineSaleId = `off-w1-${ts}`;
        const syncRes = await reqJson(baseUrl, '/sync/offline-sales', {
            method: 'POST',
            token,
            headers: { 'X-Terminal-Id': 'MOVIL-W1' },
            body: {
                sales: [
                    {
                        id: offlineSaleId,
                        terminalId: 'MOVIL-W1',
                        total: 54,
                        paymentMethod: 'cash_usd',
                        paymentMethods: [{ method: 'cash_usd', amount: 54, convertedAmountUsd: 54 }],
                        items: [
                            {
                                id: `${prodId}__bulk`,
                                productId: prodId,
                                name: 'Harina Ola 1 Bulto',
                                price: 54,
                                quantity: 1,
                                isBulk: true,
                                unitsPerBulk: 20,
                                factorConversion: 20
                            }
                        ]
                    }
                ]
            }
        });
        assert.equal(syncRes.status, 200, `syncOfflineSales falló: ${syncRes.text}`);
        assert.deepEqual(syncRes.json.syncedIds, [offlineSaleId]);
    } finally {
        LANClusterService.broadcastLANEvent = origBroadcast;
    }

    const stockEvents = capturedEvents.filter(e => e.eventName === 'lan_stock_update');
    assert.equal(stockEvents.length, 1, 'No debe emitir evento doble desde SaleService + syncController');
    assert.equal(stockEvents[0].payload.companyId, companyId);
    assert.ok(stockEvents[0].payload.eventId);
    assert.equal(stockEvents[0].payload.items[0].productId, prodId);
    assert.equal(stockEvents[0].payload.items[0].quantity, 20);
});
