import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const isolatedUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-pos-phase-a-'));
process.env.NODE_ENV = 'test';
process.env.ISAAC_TEST_ISOLATED = '1';
process.env.DB_NAME_FORCE = process.env.DB_NAME_FORCE || 'americanpos_test';
process.env.DISABLE_BACKGROUND_WORKERS = 'true';
process.env.USER_DATA_PATH = isolatedUserDataDir;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase-a-jwt-' + crypto.randomBytes(24).toString('hex');
process.env.LEGACY_HMAC_SECRET = process.env.LEGACY_HMAC_SECRET || 'phase-a-hmac-' + crypto.randomBytes(24).toString('hex');
process.env.SYNC_SECRET_KEY = process.env.SYNC_SECRET_KEY || 'phase-a-sync-' + crypto.randomBytes(24).toString('hex');
process.env.BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY || 'phase-a-backup-' + crypto.randomBytes(24).toString('hex');
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET || 'phase-a-audit-' + crypto.randomBytes(24).toString('hex');
process.env.OWNER_SECRET_KEY = process.env.OWNER_SECRET_KEY || 'phase-a-owner-' + crypto.randomBytes(16).toString('hex');
process.env.LAN_CLUSTER_SECRET = process.env.LAN_CLUSTER_SECRET || 'phase-a-lan-' + crypto.randomBytes(24).toString('hex');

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
const SettingsStoreService = require('../services/SettingsStoreService');
const { getEffectiveClientIp, isDirectLocalHost, isPrivateLanClient } = require('../utils/networkContext');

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
    try { json = JSON.parse(text); } catch { /* respuesta de texto o HTML */ }
    return { status: res.status, headers: res.headers, json, text };
}

let srvHandle = null;
const cleanupIds = {
    companyId: null,
    adminUserId: null,
    licenseId: null
};

test.after(async () => {
    try {
        const { sequelize, Sale, SaleItem, StockMovement, Expense, CashShift, Product, User, License, BusinessSetting } = require('../database/models');
        await runWithTenantContext({ companyId: '', userId: 'pha-cleanup', isSuperAdmin: true }, async () => {
            if (cleanupIds.companyId) {
                const sales = await Sale.findAll({ where: { companyId: cleanupIds.companyId }, attributes: ['id'] }).catch(() => []);
                const saleIds = sales.map((s) => s.id);
                if (saleIds.length && SaleItem) {
                    await SaleItem.destroy({ where: { saleId: saleIds } }).catch(() => {});
                }
                if (StockMovement) {
                    await StockMovement.destroy({ where: { companyId: cleanupIds.companyId } }).catch(() => {});
                }
                await Sale.destroy({ where: { companyId: cleanupIds.companyId } }).catch(() => {});
                await Expense.destroy({ where: { companyId: cleanupIds.companyId } }).catch(() => {});
                await CashShift.destroy({ where: { companyId: cleanupIds.companyId } }).catch(() => {});
                await Product.destroy({ where: { companyId: cleanupIds.companyId } }).catch(() => {});
                if (BusinessSetting) {
                    await BusinessSetting.destroy({ where: { companyId: cleanupIds.companyId } }).catch(() => {});
                }
                await sequelize.query(
                    `DELETE FROM "IdempotencyKeys" WHERE "companyId" = :companyId`,
                    { replacements: { companyId: cleanupIds.companyId } }
                ).catch(() => {});
            }
            if (cleanupIds.adminUserId) {
                await User.destroy({ where: { id: cleanupIds.adminUserId } }).catch(() => {});
            }
            if (cleanupIds.licenseId) {
                await License.destroy({ where: { id: cleanupIds.licenseId } }).catch(() => {});
            }
        });
    } catch (_) { /* cleanup best-effort */ }

    if (srvHandle && typeof srvHandle.stopServer === 'function') {
        await srvHandle.stopServer();
    }
    try {
        fs.rmSync(isolatedUserDataDir, { recursive: true, force: true });
    } catch (_) { /* noop */ }
});

test('Fase A: Blindaje Tailscale Funnel, anti-spoofing XFF, anti-DoS login, Idempotency-Key e integridad financiera Z (vuelto/offline/EUR/USDT)', async () => {
    assert.equal(DbConfigManager.getConfig().database, 'americanpos_test');

    // 1. Verificación unitaria de networkContext: último hop no-loopback anti-spoofing
    const spoofedReq = {
        socket: { remoteAddress: '::ffff:127.0.0.1' },
        headers: {
            'x-forwarded-for': '1.2.3.4, 203.0.113.77',
            'x-forwarded-host': 'tienda-demo.tail9999.ts.net',
            'x-forwarded-proto': 'https'
        }
    };
    assert.equal(getEffectiveClientIp(spoofedReq), '203.0.113.77', 'Debe usar el último hop real (inmune a spoofing de índice 0)');
    assert.equal(isDirectLocalHost(spoofedReq), false, 'Un request proxied desde 127.0.0.1 nunca es directLocalHost');
    assert.equal(isPrivateLanClient(spoofedReq), false, 'Un request proxied desde Tailscale Funnel nunca es LAN privada');

    const directReq = { socket: { remoteAddress: '127.0.0.1' }, headers: {} };
    assert.equal(isDirectLocalHost(directReq), true);
    assert.equal(isPrivateLanClient(directReq), true);

    srvHandle = await startServer([0], isolatedUserDataDir);
    const dbReady = await srvHandle.dbInitPromise;
    assert.equal(dbReady, true);
    const baseUrl = `http://127.0.0.1:${srvHandle.mainPort}`;

    const { User, Product, CashShift, Sale, Expense, License } = require('../database/models');

    const ts = Date.now();
    const companyId = `pha-comp-${ts}`;
    const adminUserId = `pha-admin-${ts}`;
    const adminUsername = `pha_admin_${ts}`;
    const adminPass = 'PhaseA#Strong2026!';
    const prodId = `pha-prod-${ts}`;
    const registerId = `MOB-PHA-${ts}`;
    const licenseId = `lic-pha-${ts}`;

    cleanupIds.companyId = companyId;
    cleanupIds.adminUserId = adminUserId;
    cleanupIds.licenseId = licenseId;

    const funnelHeaders = {
        'X-Forwarded-For': '9.9.9.9, 198.51.100.42',
        'X-Forwarded-Host': 'cliente-demo.tail4321.ts.net',
        'X-Forwarded-Proto': 'https'
    };

    const machineId = await licenseUtils.getMachineId();
    const validKey = licenseUtils.generateKeyV2(machineId, 365);
    const pwdHash = bcrypt.hashSync(adminPass, 8);

    await runWithTenantContext({ companyId: '', userId: 'pha-seed', isSuperAdmin: true }, async () => {
        await License.update(
            { status: 'revoked' },
            { where: { machineId, status: 'active' } }
        );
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
            name: 'Admin Fase A',
            password: pwdHash,
            role: 'admin',
            companyId,
            status: 'active',
            permissions: { canManageSettings: true, canManageCashShift: true, canManageExpenses: true, canAccessPOS: true }
        });

        await Product.create({
            id: prodId,
            name: 'Producto Prueba Fase A',
            price: 12.0,
            cost: 6.0,
            stock: 100,
            stockQuantity: 100,
            taxStatus: 'exento',
            companyId,
            userId: adminUserId,
            status: 'active'
        });
    });

    await SettingsStoreService.persistCompanySettings(companyId, {
        exchangeRate: 36.5,
        euroRate: 40.0,
        binanceRate: 36.5,
        currencyMode: 'BOTH',
        cashClosureMode: 'BLIND',
        cashDifferenceToleranceUsd: 0.5,
        businessInfo: {
            name: 'Tienda Fase A',
            rif: 'J-50123456-7',
            phone: '+584121112233',
            pagoMovilBank: '0102',
            pagoMovilPhone: '04121112233',
            pagoMovilId: 'J501234567',
            binancePayId: '99887766',
            emailConfig: { user: 'secret@gmail.com', pass: 'SUPER_SECRET_SMTP_PASS' },
            country: 'Venezuela'
        },
        paymentMethods: [
            { id: 'cash', name: 'Efectivo USD', type: 'CASH', currency: 'USD', enabled: true },
            { id: 'cash_usd', name: 'Efectivo USD', type: 'CASH', currency: 'USD', enabled: true },
            { id: 'cash_bs', name: 'Efectivo Bs', type: 'CASH', currency: 'VES', enabled: true },
            { id: 'cash_eur', name: 'Efectivo EUR', type: 'CASH', currency: 'EUR', enabled: true },
            { id: 'binance_usdt', name: 'Binance USDT', type: 'DIGITAL', currency: 'USDT', enabled: true },
            { id: 'pago_movil', name: 'Pago Móvil', type: 'DIGITAL', currency: 'VES', enabled: true },
            { id: 'zelle', name: 'Zelle', type: 'DIGITAL', currency: 'USD', enabled: true },
            { id: 'debit', name: 'Punto de Venta', type: 'DIGITAL', currency: 'VES', enabled: true }
        ]
    });

    // 2. Superficie Tailscale Funnel: bloquear rutas LAN-only, bypass %47 y fuga bancaria/SMTP
    const dbCfgFunnel = await reqJson(baseUrl, '/settings/db-config', { headers: funnelHeaders });
    assert.equal(dbCfgFunnel.status, 403, `GET /settings/db-config debe bloquearse vía Tailscale Funnel (recibido ${dbCfgFunnel.status})`);

    const netInfoFunnel = await reqJson(baseUrl, '/settings/network-info', { headers: funnelHeaders });
    assert.equal(netInfoFunnel.status, 403, `GET /settings/network-info anónimo debe bloquearse vía Funnel (recibido ${netInfoFunnel.status})`);

    const pubCashiersFunnel = await reqJson(baseUrl, '/auth/public-cashiers', { headers: funnelHeaders });
    assert.equal(pubCashiersFunnel.status, 401, `GET /auth/public-cashiers debe exigir auth vía Funnel (recibido ${pubCashiersFunnel.status})`);

    const cloudCfgFunnelAnon = await reqJson(baseUrl, '/sync/cloud-client-config', { headers: funnelHeaders });
    assert.equal(cloudCfgFunnelAnon.status, 401, `GET /sync/cloud-client-config anónimo debe bloquearse vía Funnel (recibido ${cloudCfgFunnelAnon.status})`);

    const pubAiFunnelAnon = await reqJson(baseUrl, '/ai/public-query', {
        method: 'POST',
        headers: funnelHeaders,
        body: { companyId, query: 'hola' }
    });
    assert.equal(pubAiFunnelAnon.status, 401, `POST /ai/public-query anónimo debe bloquearse vía Funnel (recibido ${pubAiFunnelAnon.status})`);

    const pubCatalogFunnelAnon = await reqJson(baseUrl, `/public-catalog/display/feed?companyId=${companyId}`, { headers: funnelHeaders });
    assert.equal(pubCatalogFunnelAnon.status, 401, `GET /public-catalog/display/feed anónimo debe bloquearse vía Funnel (recibido ${pubCatalogFunnelAnon.status})`);

    const encodedGenApk = await reqJson(baseUrl, '/%47enerador-Licencias.apk', { headers: funnelHeaders });
    assert.equal(encodedGenApk.status, 403, `Percent-encoding /%47enerador-Licencias.apk debe ser bloqueado (recibido ${encodedGenApk.status})`);

    const helloFunnel = await reqJson(baseUrl, '/hello', { headers: funnelHeaders });
    assert.equal(helloFunnel.status, 200);
    assert.equal(helloFunnel.json.ips, undefined, 'GET /hello vía Funnel no debe filtrar IPs internas LAN');
    assert.equal(helloFunnel.json.hostname, undefined, 'GET /hello vía Funnel no debe filtrar hostname del SO');

    const bizFunnelAnon = await reqJson(baseUrl, `/settings/business?companyId=${companyId}`, { headers: funnelHeaders });
    assert.equal(bizFunnelAnon.status, 200);
    assert.equal(bizFunnelAnon.json.pagoMovilPhone, undefined, 'GET /settings/business anónimo vía Funnel no debe exponer Pago Móvil');
    assert.equal(bizFunnelAnon.json.emailConfig, undefined, 'GET /settings/business nunca debe exponer emailConfig/SMTP');

    // 3. Anti-oráculo y anti-DoS en login remoto: 5 fallos desde Funnel bloquean IP externa (429) SIN bloquear el login físico local
    const attackerHeaders = {
        'X-Forwarded-For': '1.1.1.1, 198.51.100.99',
        'X-Forwarded-Host': 'cliente-demo.tail4321.ts.net',
        'X-Forwarded-Proto': 'https'
    };
    for (let i = 1; i <= 4; i++) {
        const failRes = await reqJson(baseUrl, '/auth/login', {
            method: 'POST',
            headers: attackerHeaders,
            body: { username: adminUsername, password: 'WrongPassword!' }
        });
        assert.equal(failRes.status, 401, `Intento remoto #${i} debe devolver 401`);
        assert.equal(failRes.json?.attemptsRemaining, undefined, 'Login remoto no debe filtrar attemptsRemaining');
    }
    const fifthFail = await reqJson(baseUrl, '/auth/login', {
        method: 'POST',
        headers: attackerHeaders,
        body: { username: adminUsername, password: 'WrongPassword!' }
    });
    assert.equal(fifthFail.status, 429, `El 5.º intento remoto desde la misma IP debe bloquear la IP con 429 (recibido ${fifthFail.status})`);

    // El dueño desde la PC física (loopback directo) sigue pudiendo iniciar sesión sin haber sido bloqueado por el atacante remoto
    const localLogin = await reqJson(baseUrl, '/auth/login', {
        method: 'POST',
        body: { username: adminUsername, password: adminPass }
    });
    assert.equal(localLogin.status, 200, `Ataque remoto desde Funnel nunca debe bloquear la caja física local: ${localLogin.text}`);
    const adminToken = localLogin.json.token;
    assert.ok(adminToken);

    // Con JWT válido vía Funnel sí puede leer /sync/cloud-client-config y /settings/business (sin emailConfig)
    const cloudCfgFunnelAuth = await reqJson(baseUrl, '/sync/cloud-client-config', { token: adminToken, headers: funnelHeaders });
    assert.equal(cloudCfgFunnelAuth.status, 200, `GET /sync/cloud-client-config autenticado vía Funnel falló: ${cloudCfgFunnelAuth.text}`);
    const bizFunnelAuth = await reqJson(baseUrl, '/settings/business', { token: adminToken, headers: funnelHeaders });
    assert.equal(bizFunnelAuth.status, 200);
    assert.equal(bizFunnelAuth.json.emailConfig, undefined, 'Incluso autenticado nunca debe filtrarse emailConfig/SMTP');
    assert.equal(bizFunnelAuth.json.rif, 'J-50123456-7');

    // 4. Idempotency-Key transversal en POST /expenses (2 peticiones idénticas -> 1 solo gasto)
    const idemKey = `idem-exp-${crypto.randomUUID()}`;
    const expBody = {
        description: 'Hielo prueba idempotencia',
        amount: 5.0,
        currency: 'USD',
        category: 'Operativos',
        paymentMethod: 'cash_usd',
        deductFromCash: false
    };
    const exp1 = await reqJson(baseUrl, '/expenses', {
        method: 'POST',
        token: adminToken,
        headers: { 'Idempotency-Key': idemKey },
        body: expBody
    });
    assert.equal(exp1.status, 201, `POST /expenses #1 falló: ${exp1.text}`);
    const exp2 = await reqJson(baseUrl, '/expenses', {
        method: 'POST',
        token: adminToken,
        headers: { 'Idempotency-Key': idemKey },
        body: expBody
    });
    assert.equal(exp2.status, 201, `POST /expenses #2 falló: ${exp2.text}`);
    assert.equal(exp2.headers.get('x-idempotency-replayed'), 'true');
    assert.equal(exp2.json.id, exp1.json.id, 'El reintento con mismo Idempotency-Key debe devolver el mismo gasto sin duplicar');
    const countExp = await runWithTenantContext({ companyId, userId: adminUserId, isSuperAdmin: false }, () =>
        Expense.count({ where: { companyId, description: 'Hielo prueba idempotencia' } })
    );
    assert.equal(countExp, 1, 'Solo debe existir 1 registro en Expenses');

    // 5. Integridad Financiera Z: apertura offline histórica + venta con vuelto ($20 en factura $12) + EUR + Binance USDT + Cierre Ciego exacto
    const offlineOpenedAt = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const openRes = await reqJson(baseUrl, '/cash/open', {
        method: 'POST',
        token: adminToken,
        headers: { 'Idempotency-Key': `idem-open-${ts}` },
        body: {
            initialAmount: 20,
            initialAmountUsd: 20,
            initialAmountBs: 0,
            openedAt: offlineOpenedAt,
            registerId,
            registerName: 'Caja Móvil Fase A'
        }
    });
    assert.equal(openRes.status, 201, `Apertura de caja falló: ${openRes.text}`);
    const shiftId = openRes.json.id || openRes.json.shift?.id;
    assert.ok(shiftId);

    const savedShift = await runWithTenantContext({ companyId, userId: adminUserId, isSuperAdmin: false }, () =>
        CashShift.findByPk(shiftId)
    );
    assert.ok(Math.abs(new Date(savedShift.openedAt).getTime() - new Date(offlineOpenedAt).getTime()) < 5000, 'Debe respetar openedAt histórico de apertura offline');

    // 5a. Venta en efectivo USD: total $12 pagada con billete de $20 (vuelto $8) con fecha histórica (30 min atrás)
    const sale1Id = crypto.randomUUID();
    const sale1Res = await reqJson(baseUrl, '/sales', {
        method: 'POST',
        token: adminToken,
        body: {
            id: sale1Id,
            clientTransactionId: sale1Id,
            cashShiftId: shiftId,
            registerId,
            registerName: 'Caja Móvil Fase A',
            date: new Date(Date.now() - 30 * 60 * 1000).toISOString(),
            items: [{ productId: prodId, name: 'Producto Prueba Fase A', quantity: 1, price: 12.0, taxStatus: 'exento' }],
            subtotal: 12,
            tax: 0,
            total: 12,
            exchangeRate: 36.5,
            paymentMethod: 'cash_usd',
            paymentMethods: [{ method: 'cash_usd', amount: 20, currency: 'USD' }],
            receivedAmount: 20,
            changeAmount: 8
        }
    });
    assert.ok(sale1Res.status === 200 || sale1Res.status === 201, `Venta 1 falló: ${sale1Res.text}`);

    // 5b. Venta en Euros: €10.95 (con euroRate=40, BCV=36.5 -> $12.00 USD)
    const sale2Id = crypto.randomUUID();
    const sale2Res = await reqJson(baseUrl, '/sales', {
        method: 'POST',
        token: adminToken,
        body: {
            id: sale2Id,
            clientTransactionId: sale2Id,
            cashShiftId: shiftId,
            registerId,
            registerName: 'Caja Móvil Fase A',
            items: [{ productId: prodId, name: 'Producto Prueba Fase A', quantity: 1, price: 12.0, taxStatus: 'exento' }],
            subtotal: 12,
            tax: 0,
            total: 12,
            exchangeRate: 36.5,
            paymentMethod: 'cash_eur',
            paymentMethods: [{ method: 'cash_eur', amount: 10.95, currency: 'EUR', eurRate: 40.0, convertedAmountUsd: 12.0 }]
        }
    });
    assert.ok(sale2Res.status === 200 || sale2Res.status === 201, `Venta EUR falló: ${sale2Res.text}`);

    // 5c. Venta en Binance USDT: 12 USDT (digital -> NO debe sumarse al efectivo físico USD)
    const sale3Id = crypto.randomUUID();
    const sale3Res = await reqJson(baseUrl, '/sales', {
        method: 'POST',
        token: adminToken,
        body: {
            id: sale3Id,
            clientTransactionId: sale3Id,
            cashShiftId: shiftId,
            registerId,
            registerName: 'Caja Móvil Fase A',
            items: [{ productId: prodId, name: 'Producto Prueba Fase A', quantity: 1, price: 12.0, taxStatus: 'exento' }],
            subtotal: 12,
            tax: 0,
            total: 12,
            exchangeRate: 36.5,
            paymentMethod: 'binance_usdt',
            paymentMethods: [{ method: 'binance_usdt', amount: 12.0, currency: 'USDT', cryptoRate: 36.5, convertedAmountUsd: 12.0 }]
        }
    });
    assert.ok(sale3Res.status === 200 || sale3Res.status === 201, `Venta USDT falló: ${sale3Res.text}`);

    // Verificar que la venta 1 persistió cashShiftId y changeAmount=8
    const dbSale1 = await runWithTenantContext({ companyId, userId: adminUserId, isSuperAdmin: false }, () =>
        Sale.findByPk(sale1Id)
    );
    assert.equal(String(dbSale1.cashShiftId), String(shiftId), 'Sale debe persistir cashShiftId');
    assert.equal(Number(dbSale1.changeAmount), 8, 'Sale debe persistir changeAmount=8');

    // Consultar turno actual y validar que expectedCashUsd = 20 base + 12 neto = 32.00 (vuelto $8 descontado, EUR y USDT separados)
    const curShiftRes = await reqJson(baseUrl, `/cash/current?registerId=${encodeURIComponent(registerId)}`, { token: adminToken });
    assert.equal(curShiftRes.status, 200, `GET /cash/current falló: ${curShiftRes.text}`);
    assert.equal(Number(curShiftRes.json.expectedCashUsd), 32, `expectedCashUsd debe ser 32 (base 20 + venta neta 12, sin vuelto 8 ni EUR ni USDT), recibido: ${curShiftRes.json.expectedCashUsd}`);
    assert.equal(Number(curShiftRes.json.expectedCashEur), 10.95, 'expectedCashEur debe reportar €10.95 en su propia gaveta');
    assert.equal(Number(curShiftRes.json.expectedBinanceUsdt), 12, 'expectedBinanceUsdt debe reportar 12 USDT separados de efectivo USD');

    // Cierre ciego declarando exactamente $32 USD en efectivo físico (sin falsos faltantes por el vuelto de $8 ni por EUR/USDT)
    const closeBlindRes = await reqJson(baseUrl, '/cash/close-blind', {
        method: 'POST',
        token: adminToken,
        body: {
            shiftId,
            registerId,
            declaration: {
                usd: 32,
                ves: 0,
                zelle: 0,
                card: 0,
                mobile: 0
            },
            notes: 'Cierre ciego exacto Fase A'
        }
    });
    assert.equal(closeBlindRes.status, 200, `Cierre ciego debió cuadrar en 0.00 sin error: ${closeBlindRes.text}`);
    assert.equal(Number(closeBlindRes.json.difference ?? closeBlindRes.json.shift?.difference ?? 0), 0, 'La diferencia del cierre ciego debe ser exactamente 0');
});
