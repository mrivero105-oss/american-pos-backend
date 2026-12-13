import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(backendRoot, '..');
const require = createRequire(import.meta.url);

test('P2-B1: Sanitizador HTTP 500 bloquea fugas SQL/ORM/rutas internas y se aplica transversalmente en index.js', () => {
    const { sanitizeServerErrorMessage, sendSafeServerError } = require(path.join(backendRoot, 'utils/safeHttpError.js'));

    const leakyErrors = [
        'relation "cash_shifts" does not exist',
        'column "user_id" of relation "sales" violates foreign key constraint "sales_user_id_fkey"',
        'ERROR 25P02: current transaction is aborted, commands ignored until end of transaction block',
        'SequelizeDatabaseError: SELECT id, total FROM sales WHERE companyId = $1',
        'ENOENT: no such file or directory, open C:\\Users\\admin\\AppData\\Roaming\\isaac-pos\\secrets.vault.json',
        'connect ECONNREFUSED 127.0.0.1:5432'
    ];
    for (const raw of leakyErrors) {
        const safe = sanitizeServerErrorMessage(new Error(raw));
        assert.equal(safe, 'Error interno del servidor', `Debió sanitizar error interno: ${raw}`);
    }

    const domainSafe = sanitizeServerErrorMessage('No se pudo generar el comprobante por configuración incompleta.');
    assert.equal(domainSafe, 'No se pudo generar el comprobante por configuración incompleta.');

    // Verificar sendSafeServerError (firma: res, err, fallback, statusCode)
    let capturedStatus = null;
    let capturedBody = null;
    const mockRes = {
        status(code) { capturedStatus = code; return this; },
        json(body) { capturedBody = body; return this; }
    };
    sendSafeServerError(mockRes, new Error('relation "users" does not exist'), 'Error interno del servidor', 500);
    assert.equal(capturedStatus, 500);
    assert.equal(capturedBody.error, 'Error interno del servidor');

    // Verificar middleware global 500 en index.js
    const indexSrc = fs.readFileSync(path.join(backendRoot, 'index.js'), 'utf8');
    assert.match(indexSrc, /sanitizeServerErrorMessage/);
    assert.match(indexSrc, /res\.statusCode >= 500/);
});

test('P2-B2: runInSavepoint ejecuta SAVEPOINT/RELEASE/ROLLBACK TO SAVEPOINT, evita 25P02 real en PG16 y protege CashShiftService + ExpenseService', async () => {
    const { runInSavepoint, sequelize } = require(path.join(backendRoot, 'database/connection.js'));
    assert.equal(typeof runInSavepoint, 'function');

    // 1. Prueba unitaria de secuencia SQL con transacción simulada (incluye .commit)
    const executedSql = [];
    const origQuery = sequelize.query.bind(sequelize);
    sequelize.query = async (sql) => {
        executedSql.push(String(sql));
        return [[], {}];
    };

    try {
        const fakeTx = { id: 'tx-1', connection: { uuid: 'fake-conn' }, commit: async () => {}, rollback: async () => {} };
        const okVal = await runInSavepoint(fakeTx, 'test-ok', async () => 'done');
        assert.equal(okVal, 'done');
        assert.equal(executedSql.length, 2);
        assert.match(executedSql[0], /^SAVEPOINT "sp_test_ok_\d+"$/);
        assert.match(executedSql[1], /^RELEASE SAVEPOINT "sp_test_ok_\d+"$/);

        executedSql.length = 0;
        await assert.rejects(
            () => runInSavepoint(fakeTx, 'test_fail', async () => {
                throw new Error('subquery failure');
            }),
            /subquery failure/
        );
        assert.equal(executedSql.length, 3);
        assert.match(executedSql[0], /^SAVEPOINT "sp_test_fail_\d+"$/);
        assert.match(executedSql[1], /^ROLLBACK TO SAVEPOINT "sp_test_fail_\d+"$/);
        assert.match(executedSql[2], /^RELEASE SAVEPOINT "sp_test_fail_\d+"$/);
    } finally {
        sequelize.query = origQuery;
    }

    // 2. Prueba empírica real contra PostgreSQL 16: error SQL dentro de runInSavepoint NO aborta la transacción (cero 25P02)
    const t = await sequelize.transaction();
    try {
        await assert.rejects(
            () => runInSavepoint(t, 'pg16_probe', async () => {
                await sequelize.query('SELECT * FROM tabla_inexistente_p2_savepoint_probe', { transaction: t });
            })
        );
        const [rows] = await sequelize.query('SELECT 1 AS alive', { transaction: t });
        assert.equal(Number(rows?.[0]?.alive), 1, 'La transacción PG16 debe seguir viva tras fallo en SAVEPOINT (sin 25P02)');
        await t.rollback();
    } catch (err) {
        if (!t.finished) await t.rollback();
        throw err;
    }

    const cashShiftSrc = fs.readFileSync(path.join(backendRoot, 'services/cash/CashShiftService.js'), 'utf8');
    assert.match(cashShiftSrc, /runInSavepoint\(t,\s*'stale_shift_stats'/);
    assert.match(cashShiftSrc, /AUTO-CIERRE SIN ARQUEO - REQUIERE AUDITORIA/);
    assert.match(cashShiftSrc, /STALE_SHIFT_AUTO_CLOSED/);

    const expenseSrc = fs.readFileSync(path.join(backendRoot, 'services/ExpenseService.js'), 'utf8');
    assert.match(expenseSrc, /runInSavepoint\(t,\s*'expense_cash_upd'/);
    assert.match(expenseSrc, /runInSavepoint\(t,\s*'expense_cash_del'/);

    const refundSrc = fs.readFileSync(path.join(backendRoot, 'services/RefundService.js'), 'utf8');
    assert.match(refundSrc, /runInSavepoint\(t,\s*'refund_revert_advance'/);

    const cashReconSrc = fs.readFileSync(path.join(backendRoot, 'services/cash/CashReconciliationService.js'), 'utf8');
    assert.match(cashReconSrc, /runInSavepoint\(t,\s*'force_close_declaration'/);
    assert.match(cashReconSrc, /runInSavepoint\(t,\s*'force_close_audit'/);
    assert.match(cashReconSrc, /runInSavepoint\(t,\s*'close_shift_items_summary'/);
    assert.match(cashReconSrc, /runInSavepoint\(t,\s*'close_blind_items_summary'/);
});

test('P2-B3: Supabase Edge Functions usan IP confiable anti-spoofing XFF, graceDays=0 tiene ventana 15 min y RLS filtra por cashier_id', () => {
    const authFnSrc = fs.readFileSync(path.join(repoRoot, 'supabase/functions/pos-cloud-auth/index.ts'), 'utf8');
    assert.match(authFnSrc, /function getTrustedClientIp\(/);
    assert.match(authFnSrc, /cf-connecting-ip/);
    assert.match(authFnSrc, /x-real-ip/);
    assert.doesNotMatch(authFnSrc, /x-forwarded-for'\)\?\.split\(','\)\[0\]/);

    const licFnSrc = fs.readFileSync(path.join(repoRoot, 'cloud_license_server/supabase/functions/license-gateway/index.ts'), 'utf8');
    assert.match(licFnSrc, /cf-connecting-ip/);
    assert.match(licFnSrc, /xffParts\[xffParts\.length - 1\]/);
    assert.doesNotMatch(licFnSrc, /x-forwarded-for'\)\?\.split\(','\)\[0\]/);
    assert.match(licFnSrc, /ONLINE_ONLY_LEASE_WINDOW_MS = 15 \* 60 \* 1000/);
    assert.match(licFnSrc, /graceDays > 0 \? now \+ graceDays \* 86400000 : now \+ ONLINE_ONLY_LEASE_WINDOW_MS/);

    const rlsSql = fs.readFileSync(path.join(backendRoot, 'migrations/supabase_client_cloud_schema.sql'), 'utf8');
    assert.match(rlsSql, /ADD COLUMN IF NOT EXISTS cashier_id TEXT/);
    assert.match(rlsSql, /pos_auth_read_cloud_ventas/);
    assert.match(rlsSql, /pos_auth_read_cloud_cierres/);
    assert.match(rlsSql, /cashier_id = COALESCE\(\(\(select auth\.jwt\(\)\) -> 'app_metadata' ->> 'pos_user_id'\), ''\)/);
});

test('P2-C: Modularización limpia de index.js (syncAdoption, systemNetworkDb) y SaleService (salePaymentNormalizer)', () => {
    const { normalizeSalePayments } = require(path.join(backendRoot, 'services/sales/salePaymentNormalizer.js'));
    const SaleService = require(path.join(backendRoot, 'services/SaleService.js'));

    const resDirect = normalizeSalePayments(
        {
            paymentMethods: [
                { method: 'cash_bs', currency: 'VES', amount: 3600, convertedAmountUsd: 999999 }
            ]
        },
        100,
        36,
        { country: 'VE' }
    );
    const resDelegated = SaleService._normalizePayments(
        {
            paymentMethods: [
                { method: 'cash_bs', currency: 'VES', amount: 3600, convertedAmountUsd: 999999 }
            ]
        },
        100,
        36,
        { country: 'VE' }
    );
    assert.deepEqual(resDelegated, resDirect);
    assert.equal(resDirect[0].convertedAmountUsd, 100, 'Debe recalcular VES->USD Zero-Trust en servidor');

    const indexSrc = fs.readFileSync(path.join(backendRoot, 'index.js'), 'utf8');
    assert.match(indexSrc, /registerSyncAdoptionRoutes\(app,/);
    assert.match(indexSrc, /registerSystemNetworkDbRoutes\(app,/);
    assert.ok(fs.existsSync(path.join(backendRoot, 'routes/syncAdoption.js')));
    assert.ok(fs.existsSync(path.join(backendRoot, 'routes/systemNetworkDb.js')));
});

test('P2-D: Parche CSS Legacy Win7/8 convierte color-mix() y sombras anidadas a rgba() y existe workflow CD firmado', () => {
    const { patchLegacyCssForChromium108 } = require(path.join(repoRoot, 'american-pos-frontend/scripts/patch_legacy_css_win7.cjs'));

    const sampleCss = [
        ':root{--color-slate-900:#0f172b;--color-amber-400:#fabc00;--color-white:#fff}',
        '.bg-slate-900\\/60{background-color:#0f172b99}',
        '@supports (color:color-mix(in lab, red, red)){.bg-slate-900\\/60{background-color:color-mix(in oklab, var(--color-slate-900) 60%, transparent)}}',
        '@supports (color:color-mix(in lab, red, red)){.bg-primary-500\\/20{background-color:color-mix(in oklab, var(--color-primary-500) 20%, transparent)}}',
        '@supports (color:color-mix(in lab, red, red)){.shadow-amber-400\\/50{--tw-shadow-color:color-mix(in oklab, color-mix(in oklab, var(--color-amber-400) 50%, transparent) var(--tw-shadow-alpha), transparent)}}'
    ].join('');

    const { css, stats } = patchLegacyCssForChromium108(sampleCss);
    assert.equal(stats.colorMixAfter, 0, `No deberían quedar color-mix() en muestra controlada, resultado: ${css}`);
    assert.match(css, /\.bg-slate-900\\\/60\{background-color:rgba\(15,23,43,0\.6\)\}/);
    assert.match(css, /\.bg-primary-500\\\/20\{background-color:rgba\(var\(--app-primary-500-rgb\),0\.2\)\}/);
    assert.match(css, /\.shadow-amber-400\\\/50\{--tw-shadow-color:rgba\(250,188,0,0\.5\)\}/);
    assert.doesNotMatch(css, /@supports\s*\(\s*color\s*:\s*color-mix/i);

    const win7Ps1 = fs.readFileSync(path.join(repoRoot, 'compilar_instalador_win7_8.ps1'), 'utf8');
    assert.match(win7Ps1, /patch_legacy_css_win7\.cjs/);
    assert.match(win7Ps1, /best-effort \/ deprecated/);

    const viteMobileSrc = fs.readFileSync(path.join(repoRoot, 'american-pos-frontend/vite.mobile.config.js'), 'utf8');
    assert.match(viteMobileSrc, /patchLegacyCssForChromium108/);

    const releaseYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/release-desktop.yml'), 'utf8');
    assert.match(releaseYml, /trusted-signing-action/);
    assert.match(releaseYml, /CSC_LINK/);
    assert.match(releaseYml, /sign_desktop_release\.cjs/);
    assert.match(releaseYml, /SHA256SUMS\.txt/);
    assert.match(releaseYml, /npm run test:electron/);
});

test('P2-E: SAST CodeQL, SCA npm audit, cobertura cuantitativa, E2E Electron y 100% suites registradas sin huérfanos', () => {
    const codeqlYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/codeql.yml'), 'utf8');
    assert.match(codeqlYml, /github\/codeql-action\/init@v3/);
    assert.match(codeqlYml, /javascript-typescript/);

    const ciYml = fs.readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
    assert.match(ciYml, /npm audit --omit=dev --audit-level=critical/);
    assert.match(ciYml, /npm run test:coverage/);
    assert.match(ciYml, /npm run test:electron/);
    assert.match(ciYml, /tests\/test_audit_p2_remediation\.test\.mjs/);
    assert.match(ciYml, /tests\/supabaseCloudAutonomy\.test\.js/);

    assert.ok(fs.existsSync(path.join(backendRoot, 'tests/e2e_electron_launch.mjs')));

    // Verificar que ningún archivo .test.mjs o .js en tests/ quede huérfano fuera de run_all_tests.cjs
    const runnerSrc = fs.readFileSync(path.join(backendRoot, 'scripts/run_all_tests.cjs'), 'utf8');
    const testFiles = fs.readdirSync(path.join(backendRoot, 'tests'))
        .filter((f) => (f.endsWith('.test.mjs') || f.endsWith('.js')) && f !== 'e2e_electron_launch.mjs');
    const missing = testFiles.filter((f) => !runnerSrc.includes(f));
    assert.deepEqual(missing, [], `Archivos en tests/ sin registrar en run_all_tests.cjs: ${missing.join(', ')}`);
});

test.after(async () => {
    try {
        const { sequelize } = require(path.join(backendRoot, 'database/connection.js'));
        await sequelize.close();
    } catch {}
});
