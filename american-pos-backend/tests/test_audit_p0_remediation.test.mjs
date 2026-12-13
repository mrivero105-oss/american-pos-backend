import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, '..');

test('P0-A1: SaleService._normalizePayments ignora tasas/conversiones manipuladas por cliente e impone tasas del servidor', () => {
    const SaleService = require(path.join(backendRoot, 'services/SaleService'));
    const serverSettings = {
        country: 'Venezuela',
        exchangeRate: 100,
        binanceRate: 105,
        euroRate: 110
    };

    const payments = SaleService._normalizePayments(
        {
            paymentMethods: [
                {
                    method: 'binance_usdt',
                    currency: 'USDT',
                    amount: 10,
                    cryptoRate: 99999,
                    convertedAmountBs: 999990,
                    convertedAmountUsd: 9999
                },
                {
                    method: 'cash_eur',
                    currency: 'EUR',
                    amount: 10,
                    eurRate: 99999,
                    convertedAmountBs: 999990,
                    convertedAmountUsd: 9999
                },
                {
                    method: 'pago_movil',
                    currency: 'VES',
                    amount: 500,
                    convertedAmountUsd: 9999
                },
                {
                    method: 'cash_usd',
                    currency: 'USD',
                    amount: 5,
                    convertedAmountUsd: 5000
                }
            ]
        },
        100,
        100,
        serverSettings
    );

    assert.equal(payments[0].cryptoRate, 105);
    assert.equal(payments[0].convertedAmountBs, 1050);
    assert.equal(payments[0].convertedAmountUsd, 10.5);

    assert.equal(payments[1].eurRate, 110);
    assert.equal(payments[1].convertedAmountBs, 1100);
    assert.equal(payments[1].convertedAmountUsd, 11);

    assert.equal(payments[2].convertedAmountUsd, 5);
    assert.equal(payments[3].convertedAmountUsd, undefined);
    assert.equal(payments[3].amount, 5);
});

test('P0-A2: CashReconciliationService pasa shiftId/branchId a getShiftStats y convierte EUR/USDT en closeShift', () => {
    const src = fs.readFileSync(path.join(backendRoot, 'services/cash/CashReconciliationService.js'), 'utf8');
    const shiftIdCalls = src.match(/this\.getShiftStats\(\s*currentShift\.userId,\s*currentShift\.openedAt,\s*companyId,\s*currentShift\.registerId,\s*t,\s*null,\s*currentShift\.id,\s*currentShift\.branchId/g) || [];
    assert.ok(shiftIdCalls.length >= 2, 'closeShift y closeShiftBlind deben pasar currentShift.id y currentShift.branchId');
    assert.match(src, /const convertMethodAmountToUsd =/);
    assert.match(src, /isSingleCurrencyCountry\(userSettings\.businessInfo\?\.country\)/);
});

test('P0-A3: AutoMaintenanceService preserva integridad HMAC de AuditLogs y usa documentNumber en SalesHistory', async () => {
    const prevFlag = process.env.ALLOW_DESTRUCTIVE_AUDIT_PURGE;
    delete process.env.ALLOW_DESTRUCTIVE_AUDIT_PURGE;
    try {
        const AutoMaintenanceService = require(path.join(backendRoot, 'services/AutoMaintenanceService'));
        const res = await AutoMaintenanceService.purgeAuditLogs(90);
        assert.equal(res.status, 'SKIPPED_HASH_CHAIN_PROTECTED');
        assert.equal(res.purgedLogs, 0);

        const src = fs.readFileSync(path.join(backendRoot, 'services/AutoMaintenanceService.js'), 'utf8');
        assert.doesNotMatch(src, /SET "oldValue" = NULL/);
        assert.match(src, /COALESCE\(s\."documentNumber", s\."offlineDocumentNumber", s\.id\)/);
        assert.match(src, /ALTER TABLE "SaleItemsHistory" ALTER COLUMN "productId" DROP NOT NULL/);
    } finally {
        if (prevFlag !== undefined) process.env.ALLOW_DESTRUCTIVE_AUDIT_PURGE = prevFlag;
    }
});

test('P0-A4: ProductStockService y ProductPresentation protegen multi-sucursal y barcode multi-tenant', () => {
    const stockSrc = fs.readFileSync(path.join(backendRoot, 'services/products/ProductStockService.js'), 'utf8');
    assert.match(stockSrc, /where: \{ barcode: cleanBarcode, companyId \}/);
    assert.match(stockSrc, /const totalGlobalStock = precision\.add\(refreshedBranchStocks\.map/);

    const presModelSrc = fs.readFileSync(path.join(backendRoot, 'database/models/ProductPresentation.js'), 'utf8');
    assert.match(presModelSrc, /fields: \['companyId', 'barcode'\]/);
    assert.doesNotMatch(presModelSrc, /barcode:\s*\{[^}]*unique:\s*true/);

    const migSrc = fs.readFileSync(path.join(backendRoot, 'database/schemaMigrator.js'), 'utf8');
    assert.match(migSrc, /idx_branchstocks_product_branch_unique/);
    assert.match(migSrc, /idx_presentaciones_company_barcode_unique/);
    assert.match(migSrc, /DROP CONSTRAINT IF EXISTS "product_presentaciones_barcode_key"/);
    assert.match(migSrc, /PARTITION BY "productId", "branchId"/);
});

test('P0-B1: OnlineLicenseService prioriza LOCKED_LICENSE_GATEWAY_URL y detecta retroceso offline en leaseToken', () => {
    const OnlineLicenseService = require(path.join(backendRoot, 'services/OnlineLicenseService'));
    const prevLocked = process.env.LOCKED_LICENSE_GATEWAY_URL;
    process.env.LOCKED_LICENSE_GATEWAY_URL = 'https://locked.example.com/';
    try {
        assert.equal(OnlineLicenseService.getGatewayUrl('https://evil.example.com'), 'https://locked.example.com');
    } finally {
        if (prevLocked === undefined) delete process.env.LOCKED_LICENSE_GATEWAY_URL;
        else process.env.LOCKED_LICENSE_GATEWAY_URL = prevLocked;
    }

    const src = fs.readFileSync(path.join(backendRoot, 'services/OnlineLicenseService.js'), 'utf8');
    assert.match(src, /_recordOfflineClockWatermark\(licenseRecord, now\)/);
    assert.match(src, /Se detectó retroceso en la fecha del sistema respecto al último uso registrado/);
});

test('P0-B2: Seguridad de setup inicial, publicCatalog, systemIpc, updaterIpc e instalar_postgresql.ps1', () => {
    const authSrc = fs.readFileSync(path.join(backendRoot, 'middleware/auth.js'), 'utf8');
    assert.match(authSrc, /if \(!req\.user && companyIdHeader && !isInitialBusinessSetupPost\)/);

    const settingsSrc = fs.readFileSync(path.join(backendRoot, 'routes/settings.js'), 'utf8');
    assert.match(settingsSrc, /userId: 'initial-setup-check', isSuperAdmin: true/);

    const catalogSrc = fs.readFileSync(path.join(backendRoot, 'routes/publicCatalog.js'), 'utf8');
    assert.match(catalogSrc, /router\.get\('\/:companyId', requireLanOrAuthForPublicCatalog/);
    assert.match(catalogSrc, /runWithTenantContext\(\s*\{ companyId, userId: 'public-catalog', isSuperAdmin: false \}/);

    const sysIpcSrc = fs.readFileSync(path.join(backendRoot, 'electron/systemIpc.js'), 'utf8');
    assert.match(sysIpcSrc, /Bloqueado IPC start-postgres-install sin rol privilegiado/);
    assert.match(sysIpcSrc, /Bloqueado IPC open-manual-db-setup sin rol privilegiado/);

    const updIpcSrc = fs.readFileSync(path.join(backendRoot, 'electron/updaterIpc.js'), 'utf8');
    assert.match(updIpcSrc, /if \(!preCheckedRsa\.present \|\| !preCheckedRsa\.valid\)/);
    assert.doesNotMatch(updIpcSrc, /shell\.openExternal\(url\)/);

    const pgPs1Src = fs.readFileSync(path.join(backendRoot, 'scripts/instalar_postgresql.ps1'), 'utf8');
    assert.doesNotMatch(pgPs1Src, /"\$env:USERPROFILE\\Downloads"/);
    assert.match(pgPs1Src, /5E8AFFFE67DAF849AEEB03B74951F1EC2324E1808F73FBD036AB0E567AB004D9/);
    assert.match(pgPs1Src, /if \(\$createDbExit -ne 0 -and -not \$alreadyExists\)/);
});
