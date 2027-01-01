import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const backendRoot = path.resolve(import.meta.dirname, '..');

process.env.ISAAC_TEST_ISOLATED = '1';
process.env.NODE_ENV = 'test';
process.env.DB_NAME_FORCE = 'americanpos_test';
process.env.DISABLE_BACKGROUND_WORKERS = 'true';

test('COV-1: safeHttpImage bloquea IPs privadas/reservadas/SVG y valida magic bytes raster reales', async () => {
    const safeHttpImage = require(path.join(backendRoot, 'utils/safeHttpImage.js'));
    assert.equal(safeHttpImage.isPrivateOrReservedIp('127.0.0.1'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('10.0.0.5'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('172.16.4.2'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('192.168.1.10'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('169.254.169.254'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('100.64.0.1'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('0.0.0.0'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('224.0.0.1'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('::1'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('fc00::1'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('fe80::1'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('::ffff:127.0.0.1'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('::ffff:7f00:1'), true);
    assert.equal(safeHttpImage.isPrivateOrReservedIp('8.8.8.8'), false);
    assert.equal(safeHttpImage.isPrivateOrReservedIp(''), true);

    assert.equal(safeHttpImage.detectSafeRasterImage(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(12)]))?.ext, '.jpg');
    assert.equal(safeHttpImage.detectSafeRasterImage(Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8)]))?.ext, '.png');
    assert.equal(safeHttpImage.detectSafeRasterImage(Buffer.from('GIF89a123456'))?.ext, '.gif');
    assert.equal(safeHttpImage.detectSafeRasterImage(Buffer.from('RIFF\x00\x00\x00\x00WEBP'))?.ext, '.webp');
    assert.equal(safeHttpImage.detectSafeRasterImage(Buffer.from('\x00\x00\x00\x1cftypavif'))?.ext, '.avif');
    assert.equal(safeHttpImage.detectSafeRasterImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
    assert.equal(safeHttpImage.detectSafeRasterImage(Buffer.from('not-an-image')), null);

    const lookup = safeHttpImage.createPinnedPublicLookup({ address: '93.184.216.34', family: 4 });
    await new Promise((resolve) => {
        lookup('example.com', { all: false }, (err, addr, fam) => {
            assert.equal(err, null);
            assert.equal(addr, '93.184.216.34');
            assert.equal(fam, 4);
            resolve();
        });
    });
    await new Promise((resolve) => {
        lookup('example.com', { all: true }, (err, addrs) => {
            assert.equal(err, null);
            assert.equal(addrs[0].address, '93.184.216.34');
            resolve();
        });
    });

    await assert.rejects(() => safeHttpImage.resolvePublicTargetIp('ftp://example.com/a.png'));
    await assert.rejects(() => safeHttpImage.resolvePublicTargetIp('http://127.0.0.1/a.png'));
    await assert.rejects(() => safeHttpImage.resolvePublicTargetIp('http://localhost/a.png'));
    await assert.rejects(() => safeHttpImage.fetchSafeImageBuffer('http://169.254.169.254/latest/meta-data/'));
});

test('COV-2: cacheService (LRU/TTL/evicción/stats) y sessionRegistry (FIFO/revocación multi-dispositivo)', async () => {
    const cache = require(path.join(backendRoot, 'utils/cacheService.js'));
    const c = new cache.CacheService(2);
    c.set('a', 1, 60);
    c.set('b', 2, 60);
    assert.equal(c.get('a'), 1); // Promueve 'a' a MRU
    c.set('c', 3, 60); // Evicta 'b' (LRU)
    assert.equal(c.get('b'), null);
    assert.equal(c.get('a'), 1);
    assert.equal(c.get('c'), 3);
    c.set('pref:1', 'x', 60);
    c.set('pref:2', 'y', -1);
    assert.ok(c.purgeExpired() >= 1);
    c.delPrefix('pref:');
    assert.equal(c.get('pref:1'), null);
    c.del('a');
    const stats = c.getStats();
    assert.ok(stats.hits >= 3 && stats.misses >= 1 && stats.evictions >= 1);
    c.clear();
    assert.equal(c.getStats().entries, 0);

    const sr = require(path.join(backendRoot, 'utils/sessionRegistry.js'));
    const s1 = sr.generateSessionId();
    const s2 = sr.generateSessionId();
    const s3 = sr.generateSessionId();
    let stored = sr.addSession(null, s1, 2);
    stored = sr.addSession(stored, s2, 2);
    assert.equal(sr.isSessionValid(stored, s1), true);
    assert.equal(sr.isSessionValid(stored, s2), true);
    stored = sr.addSession(stored, s3, 2); // FIFO expulsa s1
    assert.equal(sr.isSessionValid(stored, s1), false);
    assert.equal(sr.isSessionValid(stored, s3), true);
    const afterSingle = sr.revokeSession(stored, s2);
    assert.equal(sr.isSessionValid(afterSingle, s2), false);
    assert.equal(sr.isSessionValid(afterSingle, s3), true);
    const afterAll = sr.revokeSession(afterSingle, null, { allDevices: true });
    assert.equal(sr.isSessionValid(afterAll, s3), false);
    assert.equal(sr.parseActiveSessions(afterAll).length, 0);
    assert.equal(sr.isSessionValid(null, ''), true);
    assert.equal(sr.isSessionValid(stored, ''), false);
});

test('COV-3: telemetryCollector, helpers y networkContext', async () => {
    const telemetry = require(path.join(backendRoot, 'utils/telemetryCollector.js'));
    telemetry.reset();
    telemetry.recordHttp('GET', '/sales/SALE-123456789?page=1', 200, 12.5);
    telemetry.recordHttp('POST', '/sales/12345/refund', 404, 25);
    telemetry.recordHttp('GET', '/products', 500, 110);
    telemetry.recordDbQuery("SELECT * FROM \"Products\" WHERE name = 'secret'", 250);
    telemetry.recordDbQuery('SELECT 1', 2);
    const snap = telemetry.getSnapshot();
    assert.equal(snap.http.totalRequests, 3);
    assert.equal(snap.http.errors4xx, 1);
    assert.equal(snap.http.errors5xx, 1);
    assert.ok(snap.database.totalSlowQueries >= 1);
    assert.ok(snap.database.recentSlowQueries.length >= 1);
    assert.equal(snap.http.slowestRoutes.length, 3);
    telemetry.reset();

    const helpers = require(path.join(backendRoot, 'utils/helpers.js'));
    assert.ok(helpers.generateRobustId().length >= 32);
    assert.equal(helpers.safeSecretEqual('abc', 'abc'), true);
    assert.equal(helpers.safeSecretEqual('abc', 'abcd'), false);
    assert.equal(helpers.safeSecretEqual(null, 'a'), false);
    assert.equal(helpers.fixMojibake('CrÃ©dito MÃ³vil DÃ©bito'), 'Crédito Móvil Débito');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-cov-helpers-'));
    try {
        const tmpFile = path.join(tmpDir, 'data.json');
        await helpers.writeJsonAsync(tmpFile, { ok: true, count: 3 });
        const loaded = await helpers.readJsonAsync(tmpFile);
        assert.deepEqual(loaded, { ok: true, count: 3 });
        assert.deepEqual(helpers.readJson(tmpFile), { ok: true, count: 3 });
        assert.equal(helpers.readJson(path.join(tmpDir, 'missing.json')), null);
        assert.equal(helpers.getUserSettings({ '2': { exchangeRate: 50, paymentMethods: [{ name: 'CrÃ©dito' }] } }, '2').paymentMethods[0].name, 'Crédito');
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    const netCtx = require(path.join(backendRoot, 'utils/networkContext.js'));
    assert.equal(netCtx.normalizeIp('::ffff:192.168.1.5'), '192.168.1.5');
    assert.equal(netCtx.isLoopbackIp('127.0.0.1'), true);
    assert.equal(netCtx.isPrivateLanIp('192.168.10.4'), true);
    assert.equal(netCtx.isPrivateLanIp('8.8.8.8'), false);
    const localReq = { socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost:3005' } };
    const proxiedReq = { socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '8.8.8.8, 198.51.100.10', host: 'pos.ts.net' } };
    assert.equal(netCtx.isDirectLocalHost(localReq), true);
    assert.equal(netCtx.isProxiedExternalRequest(proxiedReq), true);
    assert.equal(netCtx.isPrivateLanClient(localReq), true);
    assert.equal(netCtx.isPrivateLanClient(proxiedReq), false);
    assert.ok(netCtx.getEffectiveClientIp(proxiedReq));
});

test('COV-4: licenseUtils + crypto-service rotación RSA-2048, expiración, máquina errónea y CashReportService texto Z', async () => {
    const cryptoService = require(path.join(backendRoot, 'utils/crypto-service.js'));
    const licenseUtils = require(path.join(backendRoot, 'utils/licenseUtils.js'));
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const prevPub = process.env.LICENSE_PUBLIC_KEY_PEM;
    const prevPriv = process.env.LICENSE_PRIVATE_KEY_PEM;
    const prevJson = process.env.LICENSE_PUBLIC_KEYS_JSON;
    try {
        process.env.LICENSE_PUBLIC_KEY_PEM = publicKey;
        process.env.LICENSE_PRIVATE_KEY_PEM = privateKey;
        process.env.LICENSE_PUBLIC_KEYS_JSON = JSON.stringify({ 'rot-1': publicKey });

        const ring = cryptoService.getPublicKeyRing();
        assert.ok(ring['rot-1']);
        assert.equal(cryptoService.getPublicKey('rot-1').trim(), publicKey.trim());

        const keyValid = licenseUtils.generateKeyV2('MID-TEST-01', 30, 'days', privateKey, { kid: 'rot-1' });
        assert.equal((await licenseUtils.validateKey(keyValid, 'MID-TEST-01')).valid, true);
        assert.equal((await licenseUtils.validateKey(keyValid, 'MID-WRONG')).valid, false);

        const keyNever = licenseUtils.generateKeyV2('MID-TEST-01', -1, 'days', privateKey);
        assert.equal((await licenseUtils.validateKey(keyNever, 'MID-TEST-01')).valid, true);

        const keyExpired = licenseUtils.generateKeyV2('MID-TEST-01', -5, 'minutes', privateKey);
        assert.equal((await licenseUtils.validateKey(keyExpired, 'MID-TEST-01')).valid, false);

        assert.equal((await licenseUtils.validateKey('corrupt-key', 'MID-TEST-01')).valid, false);
        assert.equal(cryptoService.verifyLicenseSignature('x', 'y', 99).isValid, false);

        const lease = licenseUtils.signRemoteLease({ machineId: 'MID-TEST-01', status: 'active', graceDays: 7 }, privateKey);
        assert.ok(typeof lease === 'string' && lease.length > 40);
        const leaseCheck = licenseUtils.verifyRemoteLeaseToken(lease, 'MID-TEST-01');
        assert.equal(leaseCheck.valid, true);
        assert.equal(licenseUtils.verifyRemoteLeaseToken(lease, 'MID-WRONG').valid, false);
        assert.equal(licenseUtils.verifyRemoteLeaseToken('', 'MID-TEST-01').valid, false);
    } finally {
        if (prevPub !== undefined) process.env.LICENSE_PUBLIC_KEY_PEM = prevPub; else delete process.env.LICENSE_PUBLIC_KEY_PEM;
        if (prevPriv !== undefined) process.env.LICENSE_PRIVATE_KEY_PEM = prevPriv; else delete process.env.LICENSE_PRIVATE_KEY_PEM;
        if (prevJson !== undefined) process.env.LICENSE_PUBLIC_KEYS_JSON = prevJson; else delete process.env.LICENSE_PUBLIC_KEYS_JSON;
    }

    const CashReportService = require(path.join(backendRoot, 'services/cash/CashReportService.js'));
    for (const status of ['PERFECT', 'MISMATCH', 'MISCLASSIFICATION']) {
        const txt = CashReportService.generateZReportText(
            { id: 'shift-123456789', registerId: '1', initialAmount: 50 },
            {
                userName: 'Cajero',
                declared: { usd: 100, ves: 5000 },
                expected: { usd: 100, ves: 5000, zelle: 25, pago_movil: 1000 },
                differences: { usd: status === 'MISMATCH' ? -5 : 0, ves: 0 },
                stats: { cashSalesTotal: 50 },
                totalExpenses: 10,
                hash: 'abcdef1234567890abcdef1234567890abcdef',
                auditStatus: status,
                itemsSummary: []
            }
        );
        assert.ok(txt.includes('CIERRE DE CAJA'));
        assert.ok(txt.includes('Zelle'));
    }
});

test('COV-5: PG16 real — AccountingEngineService.generatePurchaseEntry, FixedAssetService y AlertService', async (t) => {
    const models = require(path.join(backendRoot, 'database/models/index.js'));
    const { sequelize } = require(path.join(backendRoot, 'database/connection.js'));
    const AccountingEngineService = require(path.join(backendRoot, 'services/AccountingEngineService.js'));
    const FixedAssetService = require(path.join(backendRoot, 'services/FixedAssetService.js'));
    const AlertService = require(path.join(backendRoot, 'services/AlertService.js'));
    const { User, FixedAsset, AssetDepreciationLog, Alert, JournalEntry, JournalEntryLine } = models;

    const actor = await User.findOne({ where: { companyId: '2' } }) || await User.findOne();
    const companyId = `cov_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const cleanup = { assetId: null, alertId: null };

    t.after(async () => {
        try {
            if (cleanup.assetId) {
                await AssetDepreciationLog.destroy({ where: { assetId: cleanup.assetId } });
                await FixedAsset.destroy({ where: { id: cleanup.assetId } });
            }
            if (cleanup.alertId) await Alert.destroy({ where: { id: cleanup.alertId } });
            await sequelize.query('DELETE FROM "JournalEntryLines" WHERE "journalEntryId" IN (SELECT id FROM "JournalEntries" WHERE "companyId" = :cid)', { replacements: { cid: companyId } }).catch(() => {});
            await JournalEntry.destroy({ where: { companyId } }).catch(() => {});
            await sequelize.query('DELETE FROM "AccountCatalogs" WHERE "companyId" = :cid', { replacements: { cid: companyId } }).catch(() => {});
        } catch { /* noop */ }
    });

    // 1. AccountingEngineService.generatePurchaseEntry (crédito con IVA + contado)
    const creditEntry = await AccountingEngineService.generatePurchaseEntry({
        id: `po_cr_${companyId}`,
        referenceNumber: 'FAC-100',
        date: '2026-12-20',
        total: 116,
        tax: 16,
        exchangeRate: 50,
        paymentStatus: 'unpaid',
        paymentMethod: 'credit',
        userId: actor?.id || null
    }, companyId);
    assert.ok(creditEntry && creditEntry.id);
    const crLines = await JournalEntryLine.findAll({ where: { journalEntryId: creditEntry.id }, raw: true });
    const crDebit = crLines.reduce((s, l) => s + Number(l.debit || 0), 0);
    const crCredit = crLines.reduce((s, l) => s + Number(l.credit || 0), 0);
    assert.equal(crDebit.toFixed(2), '116.00');
    assert.equal(crCredit.toFixed(2), '116.00');

    const paidEntry = await AccountingEngineService.generatePurchaseEntry({
        id: `po_pd_${companyId}`,
        referenceNumber: 'FAC-101',
        total: 50,
        tax: 0,
        paymentStatus: 'paid',
        paymentMethod: 'transfer',
        userId: actor?.id || null
    }, companyId);
    assert.ok(paidEntry && paidEntry.id);
    await assert.rejects(() => AccountingEngineService.generatePurchaseEntry({ id: 'bad', total: 10, tax: 20 }, companyId));

    // 2. FixedAssetService
    const asset = await FixedAssetService.registerAsset({
        companyId,
        name: 'Sierra Circular Industrial',
        category: 'MACHINERY',
        purchaseDate: '2026-01-15',
        purchaseCost: 1200,
        salvageValue: 0,
        usefulLifeMonths: 12
    });
    cleanup.assetId = asset.id;
    assert.match(asset.code, /^AF-MAC-\d{4}$/);
    const assetsList = await FixedAssetService.getAssets(companyId);
    assert.equal(assetsList.length, 1);
    assert.equal(assetsList[0].monthlyDepreciation, 100);
    await assert.rejects(() => FixedAssetService.runMonthlyDepreciation(companyId, '2026/12'));
    const depRes = await FixedAssetService.runMonthlyDepreciation(companyId, '2026-12', actor?.id || null);
    assert.ok(depRes);
    await assert.rejects(() => FixedAssetService.runMonthlyDepreciation(companyId, '2026-12', actor?.id || null));

    // 3. AlertService
    const alert = await AlertService.triggerAlert({
        type: 'operational_error',
        severity: 'low',
        message: 'Alerta prueba cobertura',
        userId: actor?.id || null,
        companyId,
        metadata: { ok: true }
    });
    cleanup.alertId = alert.id;
    assert.ok(alert.id);
    await AlertService.markAsRead(alert.id, companyId);
    await AlertService.updateAlertStatus(alert.id, companyId, { status: 'RESOLVED', resolutionNotes: 'ok', userId: actor?.id || null });
    const inbox = await AlertService.getAlertInbox(companyId, { status: 'RESOLVED' });
    assert.ok(inbox.some((a) => a.id === alert.id));
});

after(async () => {
    try {
        const { sequelize } = require(path.join(backendRoot, 'database/connection.js'));
        await sequelize.close();
    } catch { /* noop */ }
});
