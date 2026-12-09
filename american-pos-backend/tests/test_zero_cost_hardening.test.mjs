import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

test('1. desktopDiagnostics redacta 100% de secretos, JWTs, claves privadas y URIs PostgreSQL', async () => {
    const { redactSensitiveText, buildSanitizedDiagnosticsReport } = require('../utils/desktopDiagnostics');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-diag-test-'));
    try {
        const dirtyLog = [
            'password=SuperSecret123!',
            'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6IjEifQ.abc1234567890',
            'postgresql://postgres:MiClaveDb99@127.0.0.1:5432/americanpos',
            '-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQC\n-----END PRIVATE KEY-----',
            'serviceKey: "sb_secret_xyz123456789"'
        ].join('\n');

        const clean = redactSensitiveText(dirtyLog);
        assert.ok(!clean.includes('SuperSecret123!'), 'Debe redactar password');
        assert.ok(!clean.includes('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'), 'Debe redactar JWT');
        assert.ok(!clean.includes('MiClaveDb99'), 'Debe redactar contraseña en URI Postgres');
        assert.ok(!clean.includes('MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQC'), 'Debe redactar PEM privada');
        assert.ok(!clean.includes('sb_secret_xyz123456789'), 'Debe redactar serviceKey');

        fs.writeFileSync(path.join(tmpDir, 'pos_startup_log.txt'), dirtyLog, 'utf8');
        const report = await buildSanitizedDiagnosticsReport({ userDataPath: tmpDir, appVersion: '24.5.2' });
        assert.ok(report.includes('Version App    : 24.5.2'));
        assert.ok(!report.includes('SuperSecret123!'));
        assert.ok(!report.includes('MiClaveDb99'));
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('2. desktopUpdateVerifier firma y verifica manifiestos modern.yml con RSA-2048 y detecta tampering', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const { privateKey: roguePriv } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });

    const prevPub = process.env.LICENSE_PUBLIC_KEY_PEM;
    process.env.LICENSE_PUBLIC_KEY_PEM = publicKey;
    try {
        const {
            parseDesktopYmlMetadata,
            signDesktopUpdateManifest,
            verifyDesktopUpdateSignature
        } = require('../utils/desktopUpdateVerifier');

        const sampleSha = crypto.createHash('sha512').update('fake-exe-bytes').digest('base64');
        const sig = signDesktopUpdateManifest({
            version: '24.5.3',
            fileName: '4_IsaacPOS_Windows10_11_Modern_Setup.exe',
            sha512: sampleSha
        }, privateKey);

        const yml = [
            'version: 24.5.3',
            'path: 4_IsaacPOS_Windows10_11_Modern_Setup.exe',
            `sha512: ${sampleSha}`,
            'rsaKeyId: v2-primary',
            `rsaSignature: ${sig}`
        ].join('\n');

        const parsed = parseDesktopYmlMetadata(yml);
        assert.equal(parsed.version, '24.5.3');
        assert.equal(parsed.fileName, '4_IsaacPOS_Windows10_11_Modern_Setup.exe');
        assert.equal(parsed.sha512, sampleSha);

        const okCheck = verifyDesktopUpdateSignature(parsed);
        assert.equal(okCheck.present, true);
        assert.equal(okCheck.valid, true);

        // Alterar SHA-512 debe invalidar firma RSA-2048
        const tamperedSha = verifyDesktopUpdateSignature({
            ...parsed,
            sha512: crypto.createHash('sha512').update('tampered-bytes').digest('base64')
        });
        assert.equal(tamperedSha.valid, false);

        // Firmar con llave ajena debe rechazarse
        const rogueSig = signDesktopUpdateManifest({
            version: '24.5.3',
            fileName: '4_IsaacPOS_Windows10_11_Modern_Setup.exe',
            sha512: sampleSha
        }, roguePriv);
        const rogueCheck = verifyDesktopUpdateSignature({ ...parsed, rsaSignature: rogueSig });
        assert.equal(rogueCheck.valid, false);
    } finally {
        if (prevPub === undefined) delete process.env.LICENSE_PUBLIC_KEY_PEM;
        else process.env.LICENSE_PUBLIC_KEY_PEM = prevPub;
    }
});

test('3. Esquemas Zod críticos validan entradas legítimas y rechazan payloads corruptos', () => {
    const { createRefundSchema } = require('../schemas/refundSchema');
    const { createPromotionSchema } = require('../schemas/promotionSchema');
    const { adjustWarehouseStockSchema, createTransferSchema } = require('../schemas/warehouseSchema');
    const { updatePaymentStatusSchema } = require('../schemas/purchaseOrderSchema');
    const { quarantineActionSchema, maintenanceRunSchema } = require('../schemas/systemSchema');

    assert.doesNotThrow(() => createRefundSchema.parse({
        body: { saleId: 'SAL-1', items: [{ productId: 'P1', quantity: 2 }], reason: 'Producto dañado' }
    }));
    assert.throws(() => createRefundSchema.parse({
        body: { saleId: 'SAL-1', items: [{ productId: 'P1', quantity: -5 }] }
    }));

    assert.doesNotThrow(() => createPromotionSchema.parse({
        body: { name: 'Promo Navideña', discountPercentage: 15 }
    }));
    assert.throws(() => createPromotionSchema.parse({
        body: { name: '', discountPercentage: 250 }
    }));

    assert.doesNotThrow(() => adjustWarehouseStockSchema.parse({
        params: { id: 'wh-1' },
        body: { productId: 'P1', newQuantity: 10, reason: 'Conteo físico' }
    }));
    assert.throws(() => createTransferSchema.parse({
        body: { fromWarehouseId: 'wh-1', toWarehouseId: 'wh-2', items: [] }
    }));

    assert.doesNotThrow(() => updatePaymentStatusSchema.parse({
        params: { id: 'po-1' },
        body: { paymentStatus: 'paid', updateSupplierBalance: true }
    }));
    assert.throws(() => updatePaymentStatusSchema.parse({
        params: { id: 'po-1' },
        body: { paymentStatus: 'hacked_status' }
    }));

    assert.doesNotThrow(() => quarantineActionSchema.parse({
        params: { id: 'q-1' },
        body: { action: 'approve' }
    }));
    assert.throws(() => quarantineActionSchema.parse({
        params: { id: 'q-1' },
        body: { action: 'drop_table' }
    }));
    assert.throws(() => maintenanceRunSchema.parse({
        body: { daysOld: 1 }
    }));
});

test('4. Fuente única de versión sincronizada entre backend y frontend (24.5.2)', () => {
    const bePkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'));
    const fePkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), '..', 'american-pos-frontend', 'package.json'), 'utf8'));
    assert.equal(bePkg.version, fePkg.version, 'Backend y Frontend deben compartir la misma versión en package.json');
});

function listJsFilesRecursive(baseDir) {
    const results = [];
    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
        const fullPath = path.join(baseDir, entry.name);
        if (entry.isDirectory()) {
            results.push(...listJsFilesRecursive(fullPath));
        } else if (entry.isFile() && entry.name.endsWith('.js')) {
            results.push(fullPath);
        }
    }
    return results.sort();
}

test('5. Gate CI: 100% de rutas mutantes POST/PUT/PATCH en routes/**/*.js deben usar validate(schema) válido', () => {
    const backendDir = process.cwd();
    const routesDir = path.join(backendDir, 'routes');
    const schemasDir = path.join(backendDir, 'schemas');

    const schemaExportsByFile = {};
    for (const file of fs.readdirSync(schemasDir).filter((f) => f.endsWith('.js')).sort()) {
        const mod = require(path.join(schemasDir, file));
        const keys = Object.keys(mod);
        assert.ok(keys.length > 0, `schemas/${file} no puede estar vacío`);
        for (const key of keys) {
            assert.equal(typeof mod[key]?.safeParse, 'function', `schemas/${file}.${key} debe ser un esquema Zod válido`);
        }
        schemaExportsByFile[file.replace(/\.js$/, '')] = new Set(keys);
    }

    let totalMutations = 0;
    let coveredMutations = 0;
    const missing = [];
    const brokenRefs = [];

    for (const fullFile of listJsFilesRecursive(routesDir)) {
        const file = path.relative(routesDir, fullFile).replace(/\\/g, '/');
        const src = fs.readFileSync(fullFile, 'utf8');
        const lines = src.split(/\r?\n/);

        const reqRe = /const\s*\{([^}]+)\}\s*=\s*require\s*\(\s*['"](?:\.\.\/)+schemas\/([^'"]+)['"]\s*\)/g;
        const importedSchemas = new Set();
        let rm;
        while ((rm = reqRe.exec(src)) !== null) {
            const schemaFile = rm[2].replace(/\.js$/, '');
            const avail = schemaExportsByFile[schemaFile];
            if (!avail) {
                brokenRefs.push(`${file}: schemas/${schemaFile} no existe`);
                continue;
            }
            for (const rawName of rm[1].split(',').map((s) => s.trim()).filter(Boolean)) {
                const [orig, alias] = rawName.split(':').map((s) => s.trim());
                if (!avail.has(orig)) {
                    brokenRefs.push(`${file}: export "${orig}" no existe en schemas/${schemaFile}.js`);
                }
                importedSchemas.add(alias || orig);
            }
        }

        lines.forEach((line, idx) => {
            const trimmed = line.trim();
            if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
            const match = line.match(/\brouter\.(post|put|patch)\s*\(\s*(['"`][^'"`]+['"`])/);
            if (!match) return;
            totalMutations++;
            const snippet = lines.slice(idx, Math.min(idx + 6, lines.length)).join(' ');
            const vm = snippet.match(/\bvalidate\s*\(\s*([A-Za-z0-9_$.]+)\s*\)/);
            if (vm) {
                coveredMutations++;
                const refName = vm[1];
                if (/^[A-Za-z0-9_$]+$/.test(refName)
                    && !importedSchemas.has(refName)
                    && !new RegExp(`(?:const|let|var)\\s+${refName}\\b`).test(src)) {
                    brokenRefs.push(`${file}:${idx + 1} validate(${refName}) no está importado ni definido`);
                }
            } else {
                missing.push(`${file}:${idx + 1} ${match[1].toUpperCase()} ${match[2]}`);
            }
        });
    }

    assert.ok(totalMutations >= 216, `Se esperaban >=216 rutas mutantes auditadas, encontradas: ${totalMutations}`);
    assert.deepEqual(brokenRefs, [], `Referencias de esquemas Zod rotas:\n${brokenRefs.join('\n')}`);
    assert.deepEqual(missing, [], `Rutas mutantes sin middleware validate(...) (${coveredMutations}/${totalMutations}):\n${missing.join('\n')}`);
    assert.equal(coveredMutations, totalMutations, 'La cobertura Zod en mutaciones debe ser 100%');
});

test('6. Esquemas Zod ampliados (Pasos 1-4) aceptan payloads legítimos y bloquean entradas inválidas', () => {
    const { publicAiQuerySchema, lanQuarantineResolveSchema } = require('../schemas/miscRoutesSchema');
    const { updateServiceStatusSchema } = require('../schemas/serviceOrderSchema');
    const { sendDirectWhatsappSchema } = require('../schemas/whatsappSchema');
    const { createProductLotSchema, quickStockAdjustSchema } = require('../schemas/productSchema');
    const { createRechargeSchema } = require('../schemas/rechargeSchema');
    const { quarantineActionSchema, testOwnerAlertSchema } = require('../schemas/systemSchema');

    // publicAi (corrige además bug Zod v3 .errors en publicAi.js)
    assert.doesNotThrow(() => publicAiQuerySchema.parse({
        body: { companyId: '2', query: '¿Cuál es el horario?', history: [{ role: 'user', content: 'Hola' }] }
    }));
    assert.throws(() => publicAiQuerySchema.parse({
        body: { companyId: '', query: '' }
    }));

    // lanCluster quarantine resolve (incluye APPROVE, FORCE_APPROVE y DISCARD)
    assert.doesNotThrow(() => lanQuarantineResolveSchema.parse({
        params: { id: 'q-10' },
        body: { action: 'FORCE_APPROVE' }
    }));
    assert.throws(() => lanQuarantineResolveSchema.parse({
        params: { id: 'q-10' },
        body: { action: 'EXECUTE_SHELL' }
    }));

    // system quarantine action (incluye reprocess y force_approve reales de routes/system.js)
    assert.doesNotThrow(() => quarantineActionSchema.parse({
        params: { id: 'q-99' },
        body: { action: 'reprocess' }
    }));
    assert.doesNotThrow(() => quarantineActionSchema.parse({
        params: { id: 'q-99' },
        body: { action: 'force_approve', supervisorPin: '1234' }
    }));
    assert.doesNotThrow(() => testOwnerAlertSchema.parse({
        body: { ownerWhatsappPhone: '+584141234567', ownerTelegramChatId: 123456789 }
    }));

    // serviceOrders
    assert.doesNotThrow(() => updateServiceStatusSchema.parse({
        params: { id: 'srv-1' },
        body: { status: 'IN_PROGRESS', notes: 'Diagnóstico completado' }
    }));
    assert.throws(() => updateServiceStatusSchema.parse({
        params: { id: 'srv-1' },
        body: { status: 'INVALID_STATUS' }
    }));

    // whatsapp
    assert.doesNotThrow(() => sendDirectWhatsappSchema.parse({
        body: { phone: '584141234567', message: 'Recibo #100' }
    }));
    assert.throws(() => sendDirectWhatsappSchema.parse({
        body: { phone: '584141234567', message: 'x'.repeat(25000) }
    }));

    // products lots & quick stock
    assert.doesNotThrow(() => createProductLotSchema.parse({
        params: { id: 'prod-1' },
        body: { lotNumber: 'L-2026-01', quantity: 50, expirationDate: '2027-01-01' }
    }));
    assert.throws(() => createProductLotSchema.parse({
        params: { id: 'prod-1' },
        body: { lotNumber: 'L-1', quantity: -10 }
    }));
    assert.doesNotThrow(() => quickStockAdjustSchema.parse({
        params: { id: 'prod-1' },
        body: { stockQuantity: 15 }
    }));

    // recharges
    assert.doesNotThrow(() => createRechargeSchema.parse({
        body: { operator: 'MOVILNET', phoneNumber: '04161234567', nominalAmountBs: 150 }
    }));
    assert.throws(() => createRechargeSchema.parse({
        body: { nominalAmountBs: -50 }
    }));
});

test('7. tenantScope unifica companyId y gate CI impide fallbacks divergentes "1" o "default" en routes/*.js', () => {
    const {
        DEFAULT_COMPANY_ID,
        normalizeCompanyId,
        resolveCompanyId,
        resolveRequestCompanyId,
        buildLegacyCompanyCondition,
        isSameTenant
    } = require('../utils/tenantScope');

    assert.equal(DEFAULT_COMPANY_ID, '2');
    assert.equal(normalizeCompanyId(undefined), '2');
    assert.equal(normalizeCompanyId(null), '2');
    assert.equal(normalizeCompanyId(''), '2');
    assert.equal(normalizeCompanyId('default'), '2');
    assert.equal(normalizeCompanyId('admin'), '2');
    assert.equal(normalizeCompanyId('comp_abc'), 'comp_abc');

    // resolveRequestCompanyId conserva tenants explícitos para RLS pero unifica vacíos/'admin' -> '2'
    assert.equal(resolveCompanyId(undefined), '2');
    assert.equal(resolveCompanyId('admin'), '2');
    assert.equal(resolveCompanyId('default'), 'default');
    assert.equal(resolveRequestCompanyId({ user: { companyId: 'comp_xyz' } }), 'comp_xyz');
    assert.equal(resolveRequestCompanyId({ user: {} }), '2');
    assert.equal(resolveRequestCompanyId({}), '2');

    const fakeOp = { or: Symbol('or') };
    assert.deepEqual(buildLegacyCompanyCondition('2', fakeOp)[fakeOp.or], ['2', 'default', null]);
    assert.equal(buildLegacyCompanyCondition('comp_xyz', fakeOp), 'comp_xyz');

    assert.equal(isSameTenant('2', { companyId: 'default', role: 'admin' }), true);
    assert.equal(isSameTenant('comp_a', { companyId: 'comp_b', role: 'admin' }), false);
    assert.equal(isSameTenant('comp_a', { companyId: 'comp_b', role: 'superadmin' }), true);

    // Gate CI permanente: prohibir fallbacks companyId || '1' o || 'default' en routes/**/*.js
    const routesDir = path.join(process.cwd(), 'routes');
    const offenders = [];
    for (const fullFile of listJsFilesRecursive(routesDir)) {
        const file = path.relative(routesDir, fullFile).replace(/\\/g, '/');
        const lines = fs.readFileSync(fullFile, 'utf8').split(/\r?\n/);
        lines.forEach((line, idx) => {
            if (/companyId\s*\|\|\s*'(1|default)'|companyId\s*\?\?\s*'(1|default)'/.test(line)) {
                offenders.push(`${file}:${idx + 1} ${line.trim()}`);
            }
        });
    }
    assert.deepEqual(offenders, [], `Fallbacks companyId divergentes encontrados en routes/:\n${offenders.join('\n')}`);
});

function buildSyntheticZip(entries) {
    const zlib = require('zlib');
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
        const method = entry.store ? 0 : 8;
        const compData = method === 0 ? rawData : zlib.deflateRawSync(rawData, { level: 9 });
        const declaredUncomp = entry.spoofUncompressedSize !== undefined ? entry.spoofUncompressedSize : rawData.length;

        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(method, 8);
        local.writeUInt32LE(0, 14); // CRC omitido para pruebas sintéticas
        local.writeUInt32LE(compData.length, 18);
        local.writeUInt32LE(declaredUncomp, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        nameBuf.copy(local, 30);

        localParts.push(local, compData);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(method, 10);
        central.writeUInt32LE(0, 16);
        central.writeUInt32LE(compData.length, 20);
        central.writeUInt32LE(declaredUncomp, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);
        centralParts.push(central);

        offset += local.length + compData.length;
    }

    const centralBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localParts, centralBuf, eocd]);
}

test('8. safeExcelReader valida XLSX legítimo y bloquea zip-bomb (real y spoofed), Zip Slip y XXE', async () => {
    const { validateXlsxBuffer, loadWorkbookSafely, ExcelSecurityError } = require('../utils/safeExcelReader');
    const ExcelJS = require('exceljs');

    // 1. XLSX legítimo creado por ExcelJS debe pasar y leerse intacto
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Productos');
    ws.addRow(['Nombre', 'Precio', 'Stock']);
    ws.addRow(['Harina PAN 1Kg', 1.45, 50]);
    const validBuf = Buffer.from(await wb.xlsx.writeBuffer());

    const meta = validateXlsxBuffer(validBuf);
    assert.equal(meta.valid, true);
    assert.ok(meta.entriesCount > 0);
    const loadedWb = await loadWorkbookSafely(validBuf);
    assert.equal(loadedWb.worksheets[0].getRow(2).getCell(1).value, 'Harina PAN 1Kg');

    // 2. Archivo no-ZIP rechazado
    assert.throws(
        () => validateXlsxBuffer(Buffer.from('NO ES UN ARCHIVO EXCEL VALIDO 1234567890')),
        (err) => err instanceof ExcelSecurityError && err.code === 'INVALID_ZIP_SIGNATURE'
    );

    // 3. Zip Slip / Path Traversal rechazado
    const zipSlipBuf = buildSyntheticZip([
        { name: '[Content_Types].xml', data: '<Types/>' },
        { name: '../../Windows/System32/evil.xml', data: '<x/>' }
    ]);
    assert.throws(
        () => validateXlsxBuffer(zipSlipBuf),
        (err) => err instanceof ExcelSecurityError && err.code === 'ZIP_PATH_TRAVERSAL'
    );

    // 4. Zip-bomb con ratio extremo (> 120x) rechazado
    const bombBuf = buildSyntheticZip([
        { name: '[Content_Types].xml', data: '<Types/>' },
        { name: 'xl/worksheets/sheet1.xml', data: Buffer.alloc(1024 * 1024, 0x41) }
    ]);
    assert.throws(
        () => validateXlsxBuffer(bombBuf),
        (err) => err instanceof ExcelSecurityError && err.code === 'ZIP_BOMB_DETECTED'
    );

    // 5. Zip-bomb con cabecera uncompressedSize mentirosa (declara 100 bytes pero infla a 1 MB) cortado en C++
    const spoofedBombBuf = buildSyntheticZip([
        { name: '[Content_Types].xml', data: '<Types/>' },
        { name: 'xl/worksheets/sheet1.xml', data: Buffer.alloc(1024 * 1024, 0x42), spoofUncompressedSize: 100 }
    ]);
    assert.throws(
        () => validateXlsxBuffer(spoofedBombBuf, { maxTotalUncompressedBytes: 256 * 1024, maxEntryUncompressedBytes: 256 * 1024 }),
        (err) => err instanceof ExcelSecurityError && err.code === 'ZIP_BOMB_DETECTED'
    );

    // 6. XXE / Billion Laughs DOCTYPE/ENTITY en XML embebido rechazado
    const xxeBuf = buildSyntheticZip([
        { name: '[Content_Types].xml', data: '<Types/>' },
        { name: 'xl/workbook.xml', data: '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><workbook/>' }
    ]);
    assert.throws(
        () => validateXlsxBuffer(xxeBuf),
        (err) => err instanceof ExcelSecurityError && err.code === 'XXE_DISALLOWED'
    );

    // 7. ZIP sin [Content_Types].xml rechazado
    const noContentTypesBuf = buildSyntheticZip([
        { name: 'random.txt', data: 'hola mundo' }
    ]);
    assert.throws(
        () => validateXlsxBuffer(noContentTypesBuf),
        (err) => err instanceof ExcelSecurityError && err.code === 'INVALID_XLSX_STRUCTURE'
    );
});

test('9. Módulos Electron extraídos (hardwareIpc, updaterIpc, systemIpc) registran todos sus canales IPC y funciones auxiliares', () => {
    const { sanitizePrinterName, isVirtualSystemPrinter, registerHardwareIpc } = require('../electron/hardwareIpc');
    const { registerUpdaterIpc } = require('../electron/updaterIpc');
    const { registerSystemIpc } = require('../electron/systemIpc');

    assert.equal(sanitizePrinterName('  Epson "TM-T20"\r\n '), 'Epson TM-T20');
    assert.equal(isVirtualSystemPrinter('Microsoft Print to PDF', ''), true);
    assert.equal(isVirtualSystemPrinter('EPSON TM-T20II Receipt', ''), false);

    const registeredChannels = new Set();
    const mockIpcMain = {
        handle: (channel, handler) => {
            assert.equal(typeof handler, 'function', `Handler de ${channel} debe ser función`);
            assert.equal(registeredChannels.has(channel), false, `Canal IPC duplicado: ${channel}`);
            registeredChannels.add(channel);
        }
    };
    const noop = () => {};
    const common = {
        app: { getVersion: () => '24.5.2', getPath: () => os.tmpdir(), quit: noop, relaunch: noop, exit: noop },
        ipcMain: mockIpcMain,
        BrowserWindow: function MockBW() {},
        dialog: {},
        shell: {},
        getMainWindow: () => null,
        getActiveServerHandle: () => null,
        getEphemeralSetupPort: () => null,
        startEphemeralSetupServer: async () => 0,
        stopEphemeralSetupServer: noop,
        consumePendingPgInstallContinue: () => null,
        verifyIpcSender: () => false,
        getAuthenticatedIpcUser: async () => null,
        isPrivilegedIpcRole: () => false,
        performGracefulShutdown: async () => {},
        markQuittingAfterBackup: noop,
        log: noop
    };

    registerHardwareIpc(common);
    registerUpdaterIpc(common);
    registerSystemIpc(common);

    const expectedChannels = [
        'get-printers', 'print-silent', 'open-drawer', 'list-serial-ports', 'get-scale-weight', 'print-raw',
        'get-app-version', 'is-windows-7', 'check-for-updates', 'download-update', 'install-update', 'export-diagnostics',
        'select-backup-file', 'get-db-config', 'test-db-connection', 'discover-lan-server',
        'save-db-config-and-restart', 'start-postgres-install', 'open-manual-db-setup', 'close-app'
    ];
    for (const ch of expectedChannels) {
        assert.ok(registeredChannels.has(ch), `Falta registrar el canal IPC esperado: ${ch}`);
    }
});
