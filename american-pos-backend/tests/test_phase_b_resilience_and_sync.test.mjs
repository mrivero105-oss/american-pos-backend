import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const isolatedUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-pos-phase-b-'));
process.env.NODE_ENV = 'test';
process.env.ISAAC_TEST_ISOLATED = '1';
process.env.DB_NAME_FORCE = process.env.DB_NAME_FORCE || 'americanpos_test';
process.env.DISABLE_BACKGROUND_WORKERS = 'true';
process.env.USER_DATA_PATH = isolatedUserDataDir;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase-b-jwt-' + crypto.randomBytes(24).toString('hex');
process.env.LEGACY_HMAC_SECRET = process.env.LEGACY_HMAC_SECRET || 'phase-b-hmac-' + crypto.randomBytes(24).toString('hex');
process.env.SYNC_SECRET_KEY = process.env.SYNC_SECRET_KEY || 'phase-b-sync-' + crypto.randomBytes(24).toString('hex');
process.env.BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY || 'phase-b-backup-' + crypto.randomBytes(24).toString('hex');
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET || 'phase-b-audit-' + crypto.randomBytes(24).toString('hex');
process.env.OWNER_SECRET_KEY = process.env.OWNER_SECRET_KEY || 'phase-b-owner-' + crypto.randomBytes(16).toString('hex');
process.env.LAN_CLUSTER_SECRET = process.env.LAN_CLUSTER_SECRET || 'phase-b-lan-' + crypto.randomBytes(24).toString('hex');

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
const ProductService = require('../services/ProductService');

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
    try { json = JSON.parse(text); } catch { /* texto plano */ }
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
        const { sequelize, Product, BranchStock, StockMovement, User, License } = require('../database/models');
        await runWithTenantContext({ companyId: '', userId: 'phb-cleanup', isSuperAdmin: true }, async () => {
            if (cleanup.companyId) {
                await StockMovement.destroy({ where: { companyId: cleanup.companyId } }).catch(() => {});
                await BranchStock.destroy({ where: { companyId: cleanup.companyId } }).catch(() => {});
                await Product.destroy({ where: { companyId: cleanup.companyId } }).catch(() => {});
                await sequelize.query(`DELETE FROM "ProductTombstones" WHERE "companyId" = :companyId`, {
                    replacements: { companyId: cleanup.companyId }
                }).catch(() => {});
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
    } catch (_) { /* best effort */ }

    if (srvHandle && typeof srvHandle.stopServer === 'function') {
        await srvHandle.stopServer();
    }
    try {
        fs.rmSync(isolatedUserDataDir, { recursive: true, force: true });
    } catch (_) { /* noop */ }
});

test('Fase B: Tombstones persistentes PG en Delta Sync tras reinicio PC, conteo físico no-destructivo por countedAt + Idempotency-Key y serverFingerprint en cloud-client-config', async () => {
    assert.equal(DbConfigManager.getConfig().database, 'americanpos_test');
    srvHandle = await startServer([0], isolatedUserDataDir);
    const dbReady = await srvHandle.dbInitPromise;
    assert.equal(dbReady, true);
    const baseUrl = `http://127.0.0.1:${srvHandle.mainPort}`;

    const { User, Product, StockMovement, License } = require('../database/models');
    const ts = Date.now();
    const companyId = `phb-comp-${ts}`;
    const adminUserId = `phb-admin-${ts}`;
    const adminUsername = `phb_admin_${ts}`;
    const adminPass = 'PhaseB#Resilient2026!';
    const licenseId = `lic-phb-${ts}`;
    const delProdId = `phb-del-prod-${ts}`;
    const cntProdId = `phb-cnt-prod-${ts}`;

    cleanup.companyId = companyId;
    cleanup.adminUserId = adminUserId;
    cleanup.licenseId = licenseId;

    const machineId = await licenseUtils.getMachineId();
    const validKey = licenseUtils.generateKeyV2(machineId, 365);
    const pwdHash = bcrypt.hashSync(adminPass, 8);

    await runWithTenantContext({ companyId: '', userId: 'phb-seed', isSuperAdmin: true }, async () => {
        await License.update({ status: 'revoked' }, { where: { machineId, status: 'active' } });
        await License.create({
            id: licenseId,
            machineId,
            licenseKey: validKey,
            activatedAt: new Date().toISOString(),
            expiresAt: null,
            status: 'active'
        });

        await User.create({
            id: adminUserId,
            username: adminUsername,
            email: `${adminUsername}@test.local`,
            name: 'Admin Fase B',
            password: pwdHash,
            role: 'admin',
            companyId,
            status: 'active',
            permissions: { canManageInventory: true, canCreateProducts: true, canManageSettings: true, canAccessPOS: true }
        });

        await Product.create({
            id: delProdId,
            name: 'Producto Borrable Fase B',
            price: 5.0,
            cost: 2.5,
            stock: 10,
            stockQuantity: 10,
            taxStatus: 'exento',
            companyId,
            userId: adminUserId,
            status: 'active'
        });

        await Product.create({
            id: cntProdId,
            name: 'Harina Conteo Fase B',
            price: 3.0,
            cost: 1.8,
            stock: 12,
            stockQuantity: 12,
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
    assert.equal(loginRes.status, 200);
    const token = loginRes.json.token;

    // 1. GET /sync/cloud-client-config expone serverFingerprint para preservar Supabase en failover LAN <-> Funnel
    const cloudCfgRes = await reqJson(baseUrl, '/sync/cloud-client-config', { token });
    assert.equal(cloudCfgRes.status, 200);
    assert.ok(typeof cloudCfgRes.json.serverFingerprint === 'string' && cloudCfgRes.json.serverFingerprint.length >= 12,
        'GET /sync/cloud-client-config debe exponer serverFingerprint');

    // 2. Tombstones persistentes en PG ("ProductTombstones"): sobreviven a un apagón/reinicio de la PC
    const beforeDeleteIso = new Date(Date.now() - 2000).toISOString();
    const delRes = await reqJson(baseUrl, `/products/${delProdId}`, { method: 'DELETE', token });
    assert.equal(delRes.status, 200, `DELETE producto falló: ${delRes.text}`);

    // Esperar brevemente el upsert asíncrono en ProductTombstones y simular reinicio total de RAM del servidor
    await new Promise((r) => setTimeout(r, 150));
    ProductService._deletedProductsLog.clear();
    ProductService._serverBootMs = Date.now() + 60000;

    const deltaRes = await reqJson(baseUrl, `/products?minimal=true&since=${encodeURIComponent(beforeDeleteIso)}`, { token });
    assert.equal(deltaRes.status, 200, `Delta sync falló: ${deltaRes.text}`);
    assert.equal(deltaRes.json.delta, true, 'Delta sync debe seguir operando tras reinicio de PC usando ProductTombstones en PG');
    assert.equal(deltaRes.json.fullSyncRequired, false, 'No debe exigir fullSyncRequired al tener tombstones persistentes en PG');
    assert.ok(Array.isArray(deltaRes.json.deletedIds) && deltaRes.json.deletedIds.includes(delProdId),
        `deletedIds debe incluir ${delProdId} persistido en PG, recibido: ${JSON.stringify(deltaRes.json.deletedIds)}`);

    // 3. Conteo físico móvil no-destructivo con countedAt + Idempotency-Key:
    //    Cajero contó 10 unidades offline hace 20 minutos; la PC vendió 3 unidades hace 5 minutos -> stock final debe ser 7 (10 - 3)
    const countedAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
    const saleAfterCountDate = new Date(Date.now() - 5 * 60 * 1000).toISOString();
    await runWithTenantContext({ companyId, userId: adminUserId, isSuperAdmin: false }, async () => {
        await StockMovement.create({
            id: `mv-sale-after-${ts}`,
            productId: cntProdId,
            userId: adminUserId,
            companyId,
            type: 'OUT',
            category: 'venta',
            quantity: 3,
            stockBefore: 15,
            stockAfter: 12,
            reason: 'Venta en PC posterior al conteo offline',
            referenceId: `sale-after-${ts}`,
            date: saleAfterCountDate
        });
    });

    const auditKey = `idem-audit-${crypto.randomUUID()}`;
    const countBody = {
        stockQuantity: 10,
        previousStock: 15,
        stockDelta: -5,
        countedAt,
        reason: 'Conteo físico móvil offline Fase B'
    };

    const count1 = await reqJson(baseUrl, `/products/${cntProdId}/stock-count`, {
        method: 'PATCH',
        token,
        headers: { 'Idempotency-Key': auditKey },
        body: countBody
    });
    assert.equal(count1.status, 200, `PATCH stock-count #1 falló: ${count1.text}`);
    const resultingStock = Number(count1.json?.product?.stockQuantity ?? count1.json?.stockQuantity);
    assert.equal(resultingStock, 7, `Stock reconciliado debe preservar la venta posterior (10 - 3 = 7), recibido: ${resultingStock}`);

    // Reintento duplicado por timeout de red con mismo Idempotency-Key -> respuesta replayed sin mutar stock
    const count2 = await reqJson(baseUrl, `/products/${cntProdId}/stock-count`, {
        method: 'PATCH',
        token,
        headers: { 'Idempotency-Key': auditKey },
        body: countBody
    });
    assert.equal(count2.status, 200);
    assert.equal(count2.headers.get('x-idempotency-replayed'), 'true');
});
