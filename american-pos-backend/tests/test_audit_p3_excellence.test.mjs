import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(backendRoot, '..');
const require = createRequire(import.meta.url);

test('P3-A1: Todos los servicios transaccionales críticos usan runInSavepoint (0 catch PG16 sin SAVEPOINT)', () => {
    const expected = [
        ['services/RefundService.js', /runInSavepoint\(t,\s*'refund_revert_advance'/],
        ['services/cash/CashReconciliationService.js', /runInSavepoint\(t,\s*'force_close_declaration'/],
        ['services/cash/CashReconciliationService.js', /runInSavepoint\(t,\s*'close_blind_items_summary'/],
        ['services/FixedAssetService.js', /runInSavepoint\(t,\s*'fixed_asset_depreciation_entry'/],
        ['services/PayrollService.js', /runInSavepoint\(t,\s*'payroll_close_entry'/],
        ['services/ProductionService.js', /runInSavepoint\(t,\s*'production_complete_entry'/],
        ['services/SaleService.js', /runInSavepoint\('sp_kit_bom_deduction'/],
        ['services/SaleService.js', /runInSavepoint\('sp_kit_bom_alert'/]
    ];
    for (const [rel, pattern] of expected) {
        const src = fs.readFileSync(path.join(backendRoot, rel), 'utf8');
        assert.match(src, pattern, `${rel} debe proteger su bloque catch transaccional con SAVEPOINT`);
    }
});

test('P3-A2: Rutas HTTP migradas a readJsonAsync (<= 2 readJson síncronos en routes/) y settingsHardware extraído', async () => {
    const routesDir = path.join(backendRoot, 'routes');
    let syncRouteReads = 0;
    for (const f of fs.readdirSync(routesDir).filter((x) => x.endsWith('.js'))) {
        const src = fs.readFileSync(path.join(routesDir, f), 'utf8');
        syncRouteReads += (src.match(/\breadJson\(/g) || []).length;
    }
    assert.ok(syncRouteReads <= 2, `Quedan demasiados readJson() síncronos en routes/: ${syncRouteReads}`);

    // Verificar extracción modular de routes/settingsHardware.js y sus validadores anti-SSRF / serial
    const hw = require(path.join(backendRoot, 'routes/settingsHardware.js'));
    assert.equal(hw.isPrivateRfc1918Ipv4('192.168.1.50'), true);
    assert.equal(hw.isPrivateRfc1918Ipv4('10.0.0.12'), true);
    assert.equal(hw.isPrivateRfc1918Ipv4('172.16.4.9'), true);
    assert.equal(hw.isPrivateRfc1918Ipv4('127.0.0.1'), false);
    assert.equal(hw.isPrivateRfc1918Ipv4('169.254.169.254'), false);
    assert.equal(hw.isPrivateRfc1918Ipv4('8.8.8.8'), false);

    assert.equal(hw.isSafeLanPrinterHost('192.168.1.99'), true);
    assert.equal(hw.isSafeLanPrinterHost('printer-box.local'), true);
    assert.equal(hw.isSafeLanPrinterHost('localhost'), false);
    assert.equal(hw.isSafeLanPrinterHost('evil.example.com'), false);

    assert.equal(hw.isSafeSerialPortName('COM3'), true);
    assert.equal(hw.isSafeSerialPortName('/dev/ttyUSB0'), true);
    assert.equal(hw.isSafeSerialPortName('COM1; calc.exe'), false);

    const badPort = await hw.resolveAndValidateLanPrinterTarget('192.168.1.50', 22);
    assert.equal(badPort.ok, false);
    const okLan = await hw.resolveAndValidateLanPrinterTarget('192.168.1.50', 9100);
    assert.deepEqual(okLan, { ok: true, host: '192.168.1.50', port: 9100 });

    const settingsSrc = fs.readFileSync(path.join(backendRoot, 'routes/settings.js'), 'utf8');
    assert.match(settingsSrc, /registerSettingsHardwareRoutes\(router,/);
});

test('P3-B: Seguridad cero-eval (debug_scraper eliminado) y permisos restrictivos en whatsappUtils.hardenAuthDirectoryPermissions', () => {
    assert.equal(
        fs.existsSync(path.join(backendRoot, 'scripts/debug_scraper.js')),
        false,
        'scripts/debug_scraper.js (script huérfano con eval) no debe existir'
    );

    const waUtils = require(path.join(backendRoot, 'services/whatsappUtils.js'));
    assert.equal(typeof waUtils.hardenAuthDirectoryPermissions, 'function');

    const tmpAuthDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-wa-acl-'));
    try {
        assert.equal(waUtils.hardenAuthDirectoryPermissions(tmpAuthDir), true);
        assert.equal(waUtils.hardenAuthDirectoryPermissions(''), false);
    } finally {
        fs.rmSync(tmpAuthDir, { recursive: true, force: true });
    }

    assert.equal(waUtils.cleanPhoneNumber('+58 (412) 555-1234'), '584125551234');
    const poMsg = waUtils.formatPurchaseOrderMessage({
        orderNumber: 'OC-1001',
        businessName: 'Abasto Central',
        supplierName: 'Distribuidora Sur',
        total: 120.5,
        items: [{ name: 'Harina', quantity: 10, unitCost: 12.05 }]
    });
    assert.match(poMsg, /ORDEN DE COMPRA/);
    assert.match(poMsg, /Distribuidora Sur/);

    const waWorkerSrc = fs.readFileSync(path.join(backendRoot, 'services/whatsappWorker.js'), 'utf8');
    assert.match(waWorkerSrc, /hardenAuthDirectoryPermissions\(authDataPath\)/);
});

test('P3-E1: Cobertura profunda de módulos puros core (tenantScope, helpers, precision, VortexMathEngine, salePaymentNormalizer)', async () => {
    const tenant = require(path.join(backendRoot, 'utils/tenantScope.js'));
    assert.equal(tenant.normalizeCompanyId('default'), '2');
    assert.equal(tenant.normalizeCompanyId('admin'), '2');
    assert.equal(tenant.normalizeCompanyId('  '), '2');
    assert.equal(tenant.normalizeCompanyId('comp-42'), 'comp-42');
    assert.equal(tenant.resolveRequestCompanyId({ user: { companyId: 'comp-9' } }), 'comp-9');
    assert.equal(tenant.resolveRequestCompanyId({ user: {} }), '2');

    const helpers = require(path.join(backendRoot, 'utils/helpers.js'));
    assert.equal(helpers.safeSecretEqual('secret-abc', 'secret-abc'), true);
    assert.equal(helpers.safeSecretEqual('secret-abc', 'secret-xyz'), false);
    assert.equal(helpers.safeSecretEqual(null, 'x'), false);

    const tmpFile = path.join(os.tmpdir(), `isaac-helper-${Date.now()}.json`);
    try {
        await helpers.writeJsonAsync(tmpFile, { ok: true, count: 7 });
        const loaded = await helpers.readJsonAsync(tmpFile);
        assert.deepEqual(loaded, { ok: true, count: 7 });
    } finally {
        try { fs.unlinkSync(tmpFile); } catch {}
    }

    const precision = require(path.join(backendRoot, 'utils/precision.js'));
    assert.equal(precision.add(0.1, 0.2), 0.3);
    assert.equal(precision.subtract(10, 3.33), 6.67);
    assert.equal(precision.multiply(19.99, 3), 59.97);
    assert.equal(precision.divide(100, 4), 25);
    assert.equal(precision.normalizeToUsd(360, 36), 10);

    const { normalizeSalePayments } = require(path.join(backendRoot, 'services/sales/salePaymentNormalizer.js'));
    // Caso USDT Binance con tasa P2P > BCV
    const usdt = normalizeSalePayments(
        { paymentMethods: [{ method: 'binance_usdt', currency: 'USDT', amount: 10, cryptoRate: 9999 }] },
        10,
        40,
        { country: 'VE', binanceRate: 48 }
    );
    assert.equal(usdt[0].cryptoRate, 48);
    assert.equal(usdt[0].convertedAmountBs, 480);
    assert.equal(usdt[0].convertedAmountUsd, 12);

    // Caso EUR extranjero en Venezuela
    const eur = normalizeSalePayments(
        { paymentMethods: [{ method: 'cash_eur', currency: 'EUR', amount: 10 }] },
        11,
        40,
        { country: 'VE', euroRate: 44 }
    );
    assert.equal(eur[0].eurRate, 44);
    assert.equal(eur[0].convertedAmountBs, 440);
    assert.equal(eur[0].convertedAmountUsd, 11);

    // Caso fallback tendered mixto USD + VES
    const tendered = normalizeSalePayments(
        { amountTenderedUsd: 5, amountTenderedVes: 200, paymentMethod: 'cash' },
        10,
        40,
        { country: 'VE' }
    );
    assert.equal(tendered.length, 2);
    assert.equal(tendered[0].currency, 'VES');
    assert.equal(tendered[0].convertedAmountUsd, 5);
    assert.equal(tendered[1].currency, 'USD');

    // Caso sin tendered ni paymentMethods -> default total en moneda base
    const defSingle = normalizeSalePayments({}, 50, 1, { country: 'ES' });
    assert.deepEqual(defSingle, [{ method: 'cash', amount: 50, currency: 'EUR' }]);
});

test('P3-E2: compilar_todo.ps1 genera SHA256SUMS.txt y e2e_electron_launch verifica UI interactiva + headers Helmet', () => {
    const buildAllPs1 = fs.readFileSync(path.join(repoRoot, 'compilar_todo.ps1'), 'utf8');
    assert.match(buildAllPs1, /SHA256SUMS\.txt/);
    assert.match(buildAllPs1, /Get-FileHash/);

    const e2eSrc = fs.readFileSync(path.join(backendRoot, 'tests/e2e_electron_launch.mjs'), 'utf8');
    assert.match(e2eSrc, /interactiveCount/);
    assert.match(e2eSrc, /x-content-type-options/);
    assert.match(e2eSrc, /content-security-policy/);
});

test('P3-F: SupabaseSyncService expone diagnóstico/reintento de outbox FAILED, tolera PGRST204 y rutas tienen Zod', () => {
    const SupabaseSyncService = require(path.join(backendRoot, 'services/SupabaseSyncService.js'));
    const syncSchema = require(path.join(backendRoot, 'schemas/syncSchema.js'));
    const syncRouteSrc = fs.readFileSync(path.join(backendRoot, 'routes/sync.js'), 'utf8');

    // Extracción de columna faltante desde error PostgREST PGRST204
    const col = SupabaseSyncService._extractMissingColumnFromPgrst204({
        response: { data: { message: "Could not find the 'sucursal_id' column of 'cloud_clientes' in the schema cache" } }
    });
    assert.equal(col, 'sucursal_id');
    assert.equal(SupabaseSyncService._extractMissingColumnFromPgrst204({ message: 'otro error' }), null);

    // Resumen seguro de fila FAILED (sin exponer password_hash ni payloads crudos)
    const summary = SupabaseSyncService._summarizeFailedOutboxRow({
        id: '81f8d5dd-05a1-4fcf-abeb-d17946bce6a3',
        entity_name: 'customers',
        entity_id: 'cust-1',
        operation: 'UPSERT',
        retry_count: 5,
        last_error: "Could not find the 'sucursal_id' column of 'cloud_clientes' in the schema cache",
        created_at: '2026-11-29T12:38:11.194Z',
        payload: { nombre: 'Carolina', identificacion: '20713504', password_hash: 'secret' }
    });
    assert.equal(summary.entity_label, 'Cliente');
    assert.equal(summary.summary, 'Carolina (20713504)');
    assert.equal('payload' in summary, false);
    assert.equal('password_hash' in summary, false);

    // Validación Zod para retry-failed y discard-failed
    assert.equal(syncSchema.retryFailedOutboxSchema.safeParse({ body: { processNow: true } }).success, true);
    assert.equal(
        syncSchema.discardFailedOutboxSchema.safeParse({ body: { ids: ['81f8d5dd-05a1-4fcf-abeb-d17946bce6a3'] } }).success,
        true
    );
    assert.equal(syncSchema.discardFailedOutboxSchema.safeParse({ body: { ids: [] } }).success, false);

    // Rutas protegidas y validadas con Zod en routes/sync.js
    assert.match(syncRouteSrc, /router\.get\('\/failed',\s*requirePermission\('canManageSettings'\)/);
    assert.match(syncRouteSrc, /router\.post\('\/retry-failed',\s*requirePermission\('canManageSettings'\),\s*validate\(retryFailedOutboxSchema\)/);
    assert.match(syncRouteSrc, /router\.post\('\/discard-failed',\s*requirePermission\('canManageSettings'\),\s*validate\(discardFailedOutboxSchema\)/);
});

test('P3-G: ProductService.normalizeRawProductRecord limpia columnas DECIMAL(20,6) ("12.000000") en fast-paths raw:true', () => {
    const ProductService = require(path.join(backendRoot, 'services/ProductService.js'));
    const productSvcSrc = fs.readFileSync(path.join(backendRoot, 'services/ProductService.js'), 'utf8');

    const rawRow = {
        id: 'coca-1l',
        name: 'Coca-Cola 1l',
        price: '1.100000',
        cost: '0.850000',
        unitsPerBulk: '12.000000',
        unitsPerMidBulk: '6.000000',
        bulkPrice: '13.200000',
        stockQuantity: '122.000000',
        BranchStocks: [{ branchId: 'b1', quantity: '122.000000' }],
        Presentations: [{ id: 'p1', name: 'Bulto', factorConversion: '12.000000', price: '13.200000', cost: '10.200000' }],
        Variantes: [{ id: 'v1', stock: '5.000000', precio_adicional: '0.500000' }]
    };

    const normalized = ProductService.normalizeRawProductRecord(rawRow);
    assert.strictEqual(normalized.unitsPerBulk, 12);
    assert.strictEqual(normalized.unitsPerMidBulk, 6);
    assert.strictEqual(normalized.price, 1.1);
    assert.strictEqual(normalized.stockQuantity, 122);
    assert.strictEqual(normalized.BranchStocks[0].quantity, 122);
    assert.strictEqual(normalized.Presentations[0].factorConversion, 12);
    assert.strictEqual(normalized.Presentations[0].price, 13.2);
    assert.strictEqual(normalized.Variantes[0].stock, 5);
    assert.strictEqual(normalized.Variantes[0].precio_adicional, 0.5);

    // Verificar que ambos fast-paths (Delta Sync y Full Catalog) invocan normalizeRawProductRecord
    const calls = productSvcSrc.match(/this\.normalizeRawProductRecord\(p\);/g) || [];
    assert.ok(calls.length >= 2, `ProductService debe normalizar ambos fast-paths raw:true (encontrados: ${calls.length})`);
});
