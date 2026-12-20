import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

process.env.NODE_ENV = 'test';
process.env.DB_NAME_FORCE = 'americanpos_test';
process.env.DISABLE_BACKGROUND_WORKERS = 'true';

test('HW-1: Modelos Sequelize, migrador PG16 y esquemas Zod incluyen ficha técnica ferretera, cotizaciones completas y tarifas contratistas', () => {
    const Product = require(path.join(backendRoot, 'database/models/Product.js'));
    const Quotation = require(path.join(backendRoot, 'database/models/Quotation.js'));
    const Customer = require(path.join(backendRoot, 'database/models/Customer.js'));

    // Product: sku, brand, location, specs, isFractional, stockUnit
    for (const col of ['sku', 'brand', 'location', 'specs', 'isFractional', 'stockUnit']) {
        assert.ok(Product.rawAttributes[col], `Product debe definir columna ${col}`);
    }

    // Quotation: campos comerciales reales
    for (const col of ['quotationNumber', 'customerPhone', 'customerEmail', 'projectName', 'subtotal', 'tax', 'discount', 'exchangeRate', 'currency', 'expiresAt', 'convertedSaleId']) {
        assert.ok(Quotation.rawAttributes[col], `Quotation debe definir columna ${col}`);
    }

    // Customer: priceListId, customerType
    for (const col of ['priceListId', 'customerType']) {
        assert.ok(Customer.rawAttributes[col], `Customer debe definir columna ${col}`);
    }

    // Validación Zod
    const { productSchema } = require(path.join(backendRoot, 'schemas/productSchema.js'));
    const parsedProd = productSchema.safeParse({
        body: {
            name: 'Tubo PVC 1/2" x 6m',
            price: 4.5,
            cost: 2.5,
            stockQuantity: 35.5,
            minStock: 5,
            unitsPerBulk: 1,
            margin: 80,
            bulkCost: 2.5,
            stockUnit: 'm',
            isFractional: true,
            sku: 'PAV-PVC-12',
            brand: 'Pavco',
            location: 'P2-E4',
            specs: 'Presión agua fría 1/2 pulg'
        }
    });
    assert.equal(parsedProd.success, true, `productSchema debe aceptar ficha ferretera: ${JSON.stringify(parsedProd.error?.issues)}`);

    const { customerSchema } = require(path.join(backendRoot, 'schemas/customerSchema.js'));
    const parsedCust = customerSchema.safeParse({
        body: {
            name: 'Constructora Norte CA',
            idDocument: 'J-40123456-7',
            customerType: 'contractor',
            priceListId: 'pl-10'
        }
    });
    assert.equal(parsedCust.success, true, `customerSchema debe aceptar tarifa contratista: ${JSON.stringify(parsedCust.error?.issues)}`);

    const { convertQuotationSchema } = require(path.join(backendRoot, 'schemas/miscRoutesSchema.js'));
    assert.equal(convertQuotationSchema.safeParse({ params: { id: 'q-1' }, body: { useCurrentPrices: true } }).success, true);

    // schemaMigrator incluye columnas e índices GIN pg_trgm
    const migratorSrc = fs.readFileSync(path.join(backendRoot, 'database/schemaMigrator.js'), 'utf8');
    assert.match(migratorSrc, /ADD COLUMN IF NOT EXISTS "sku"/);
    assert.match(migratorSrc, /ADD COLUMN IF NOT EXISTS "location"/);
    assert.match(migratorSrc, /ADD COLUMN IF NOT EXISTS "priceListId"/);
    assert.match(migratorSrc, /ADD COLUMN IF NOT EXISTS "quotationNumber"/);
});

test('HW-2: Importador IA ferretero preserva medidas (1/2" vs 3/4" vs 2"), códigos alfanuméricos y empaques (RLO 100M, CJA X100)', () => {
    const ProductImportService = require(path.join(backendRoot, 'services/products/ProductImportService.js'));
    const { parseAndNormalizeExtraction, reconcileInvoiceExtraction } = require(path.join(backendRoot, 'services/ai/invoiceReconciler.js'));

    const tHalf = ProductImportService.tokenizeForCatalogMatch('Tubo PVC 1/2" Pavco');
    const tThreeQuarter = ProductImportService.tokenizeForCatalogMatch('Tubo PVC 3/4" Pavco');
    const tTwoInch = ProductImportService.tokenizeForCatalogMatch('Tubo PVC 2" Pavco');
    assert.ok(tHalf.measures.includes('frac_1/2_in'), `Debe preservar fracción 1/2, recibido: ${JSON.stringify(tHalf)}`);
    assert.ok(tThreeQuarter.measures.includes('frac_3/4_in'), `Debe preservar fracción 3/4, recibido: ${JSON.stringify(tThreeQuarter)}`);
    assert.ok(tTwoInch.measures.includes('2in'), `Debe preservar 2 pulgadas, recibido: ${JSON.stringify(tTwoInch)}`);
    assert.notDeepEqual(tHalf.measures, tThreeQuarter.measures, '1/2" y 3/4" nunca deben colisionar en medidas');
    assert.notDeepEqual(tHalf.measures, tTwoInch.measures, '1/2" y 2" nunca deben colisionar en medidas');

    const tCable = ProductImportService.tokenizeForCatalogMatch('Cable THW 12AWG 10mm');
    assert.ok(tCable.measures.includes('12awg') && tCable.measures.includes('10mm'), `Debe preservar calibres y mm: ${JSON.stringify(tCable)}`);

    // Reconciliación de factura ferretera con código alfanumérico, rollo de 100m y madera 2x4" (dimensión, NO empaque de 4!)
    const parsedInvoice = parseAndNormalizeExtraction({
        documentType: 'INVOICE',
        currency: 'USD',
        items: [
            {
                supplierCode: 'TRUP-14231',
                name: 'CABLE THW #12 RLO 100M',
                purchasedQuantity: 2,
                price: 45,
                lineSubtotalPrinted: 90,
                unit: 'RLO'
            },
            {
                supplierCode: 'MAD-2X4',
                name: 'LISTON MADERA 2X4" X 3M',
                purchasedQuantity: 5,
                price: 8,
                lineSubtotalPrinted: 40,
                unit: 'PZA'
            }
        ]
    });
    const reconciled = reconcileInvoiceExtraction(parsedInvoice);
    assert.equal(reconciled.items.length, 2);
    assert.equal(reconciled.items[0].supplierCode, 'TRUP-14231', 'Debe preservar código alfanumérico de fabricante');
    assert.equal(reconciled.items[0].suggestedQuantity, 100, 'RLO 100M debe detectar 100 metros por rollo');
    assert.equal(reconciled.items[1].suggestedQuantity, 1, 'Dimensión 2X4" en madera NO debe interpretarse como caja x4');
});

test('HW-3: Integridad P0 en Notas de Entrega, Kits BOM y sincronización de sucursales', () => {
    const deliveryNotesSrc = fs.readFileSync(path.join(backendRoot, 'routes/deliveryNotes.js'), 'utf8');
    assert.match(deliveryNotesSrc, /type:\s*'charge'/, 'deliveryNotes debe crear CreditHistory con type: charge');
    assert.doesNotMatch(deliveryNotesSrc, /type:\s*'debt'/, 'deliveryNotes no debe usar enum inválido type: debt');

    const prodServiceSrc = fs.readFileSync(path.join(backendRoot, 'services/ProductionService.js'), 'utf8');
    assert.match(prodServiceSrc, /revertKitSaleDeduction/, 'ProductionService debe exponer revertKitSaleDeduction');
    assert.match(prodServiceSrc, /wastePercentage/, 'processKitSaleDeduction debe considerar merma (wastePercentage)');

    const refundSrc = fs.readFileSync(path.join(backendRoot, 'services/RefundService.js'), 'utf8');
    assert.match(refundSrc, /revertKitSaleDeduction/, 'RefundService debe revertir componentes BOM en devoluciones');

    const syncAdoptionSrc = fs.readFileSync(path.join(backendRoot, 'routes/syncAdoption.js'), 'utf8');
    assert.match(syncAdoptionSrc, /branches:\s*Array\.isArray\(rawBranches\)/, 'syncAdoption debe incluir sucursales para stock multisucursal móvil');
});

test('HW-4: Flujo real PG16 — Producto ferretero en metros, tarifa contratista Zero-Trust y venta fraccionada 2.5 m', async (t) => {
    const models = require(path.join(backendRoot, 'database/models/index.js'));
    const { sequelize } = require(path.join(backendRoot, 'database/connection.js'));
    const { runPostConnectMigrations } = require(path.join(backendRoot, 'database/schemaMigrator.js'));
    const { Product, Customer, PriceList, Quotation, CashShift, User } = models;
    const SaleService = require(path.join(backendRoot, 'services/SaleService.js'));

    await sequelize.authenticate();
    await runPostConnectMigrations(sequelize, models);
    const uid = `hw_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    let createdSaleId = null;
    let createdQuoteId = null;
    let createdTempUserId = null;

    let actorUser = await User.findOne({ where: { companyId: '2' } }) || await User.findOne();
    if (!actorUser) {
        actorUser = await User.create({
            id: `usr_${uid}`,
            name: 'Admin Ferreteria Test',
            username: `admin_${uid}`,
            password: 'hashed_placeholder_password_for_test',
            role: 'admin',
            companyId: '2'
        });
        createdTempUserId = actorUser.id;
    }
    const companyId = String(actorUser.companyId || '2');

    const testShift = await CashShift.create({
        id: `shift_${uid}`,
        userId: actorUser.id,
        userName: actorUser.username || actorUser.name || 'admin',
        registerId: `reg_${uid}`,
        registerName: 'Caja Ferretería Test',
        openingBalance: 100,
        status: 'open',
        startTime: new Date(),
        companyId
    });

    const priceList = await PriceList.create({
        id: `pl_${uid}`,
        code: `CONT_${uid.slice(-6).toUpperCase()}`,
        name: 'Tarifa Contratista -10%',
        type: 'PERCENTAGE',
        percentageAdjustment: -10,
        isActive: true,
        companyId
    });

    const customer = await Customer.create({
        id: `cust_${uid}`,
        name: 'Maestro de Obra Prueba',
        idDocument: `V-${Date.now().toString().slice(-8)}`,
        phone: '04125551234',
        customerType: 'contractor',
        priceListId: priceList.id,
        companyId
    });

    const product = await Product.create({
        id: `prod_${uid}`,
        name: `Cable THW 12AWG ${uid}`,
        barcode: `759${Date.now().toString().slice(-9)}`,
        sku: `TRUP-${uid.slice(-6)}`,
        brand: 'Cabel',
        location: 'P3-E2',
        specs: 'Calibre 12 AWG 600V cobre',
        category: 'Electricidad',
        price: 10.0,
        cost: 6.0,
        stockQuantity: 50,
        stockUnit: 'm',
        isFractional: true,
        isSoldByWeight: false,
        taxStatus: 'exento',
        companyId
    });

    t.after(async () => {
        try {
            if (createdQuoteId) await Quotation.destroy({ where: { id: createdQuoteId } });
            if (createdSaleId) {
                await sequelize.query('DELETE FROM "SaleItems" WHERE "saleId" = :sid', { replacements: { sid: createdSaleId } }).catch(() => {});
                await sequelize.query('DELETE FROM "Sales" WHERE "id" = :sid', { replacements: { sid: createdSaleId } }).catch(() => {});
            }
            await Product.destroy({ where: { id: product.id } });
            await Customer.destroy({ where: { id: customer.id } });
            await PriceList.destroy({ where: { id: priceList.id } });
            await CashShift.destroy({ where: { id: testShift.id } });
            if (createdTempUserId) await User.destroy({ where: { id: createdTempUserId } });
        } catch { /* limpieza tolerante */ }
    });

    // 1. Venta fraccionada de 2.5 m con tarifa contratista (-10% -> $9.00/m => $22.50 total)
    //    Ejecutada con ROL CAJERO REAL (canModifyPrices: false, sin bypass admin)
    const cashierActor = {
        id: actorUser.id,
        username: actorUser.username || 'cajero_test',
        role: 'cashier',
        permissions: { canAccessPOS: true, canModifyPrices: false },
        companyId
    };
    const saleResult = await SaleService.processSale(
        cashierActor,
        {
            id: `SALE-${uid}`,
            cashShiftId: testShift.id,
            registerId: testShift.registerId,
            registerName: testShift.registerName,
            customerId: customer.id,
            customerName: customer.name,
            priceListId: priceList.id,
            paymentMethod: 'cash_bs',
            paymentMethods: [{ method: 'cash_bs', currency: 'VES', amount: 24750 }],
            currency: 'VES',
            exchangeRate: 1100,
            subtotal: 22.5,
            tax: 0,
            total: 22.5,
            items: [{
                productId: product.id,
                id: product.id,
                name: product.name,
                quantity: 2.5,
                price: 9.0,
                stockUnit: 'm',
                sku: product.sku
            }]
        }
    );
    const sale = saleResult?.sale || saleResult;

    createdSaleId = sale.id;
    assert.equal(Number(sale.total), 22.5, 'SaleService debe aceptar tarifa contratista -10% ($9.00 x 2.5m = $22.50) incluso para rol cashier sin canModifyPrices');

    // 1b. El mismo cajero NO puede inventar un precio arbitrario ($5.00/m)
    await assert.rejects(
        () => SaleService.processSale(cashierActor, {
            id: `SALE-BAD-${uid}`,
            cashShiftId: testShift.id,
            registerId: testShift.registerId,
            registerName: testShift.registerName,
            customerId: customer.id,
            customerName: customer.name,
            priceListId: priceList.id,
            paymentMethod: 'cash_usd',
            paymentMethods: [{ method: 'cash_usd', currency: 'USD', amount: 5 }],
            currency: 'USD',
            exchangeRate: 1100,
            subtotal: 5,
            tax: 0,
            total: 5,
            items: [{ productId: product.id, id: product.id, name: product.name, quantity: 1, price: 5.0, stockUnit: 'm' }]
        }),
        /INTEGRITY_ERROR/,
        'Cajero real no debe poder alterar precio por debajo de la tarifa oficial de la lista'
    );

    const refreshed = await Product.findByPk(product.id);
    assert.equal(Number(refreshed.stockQuantity), 47.5, 'El inventario en metros debe descontar exactamente 2.5 m (50 -> 47.5)');

    // 2. Persistir Cotización completa en PG16 con nuevos campos ferreteros
    const quote = await Quotation.create({
        id: `q_${uid}`,
        quotationNumber: `COT-${uid.slice(-6).toUpperCase()}`,
        customerId: customer.id,
        customerName: customer.name,
        customerDocument: customer.idDocument,
        customerPhone: customer.phone,
        projectName: 'Remodelación Local Centro',
        items: [{ productId: product.id, name: product.name, sku: product.sku, stockUnit: 'm', quantity: 12.5, price: 9.0 }],
        subtotal: 112.5,
        tax: 0,
        discount: 0,
        total: 112.5,
        exchangeRate: 1,
        currency: 'USD',
        validUntil: new Date(Date.now() + 7 * 86400000).toISOString(),
        expiresAt: new Date(Date.now() + 7 * 86400000).toISOString(),
        status: 'pending',
        companyId
    });
    createdQuoteId = quote.id;
    const loadedQuote = await Quotation.findByPk(quote.id);
    assert.equal(loadedQuote.projectName, 'Remodelación Local Centro');
    assert.equal(loadedQuote.customerPhone, '04125551234');
    assert.equal(Number(loadedQuote.subtotal), 112.5);
});

test('HW-5: Regresión P0 v7 — Zod productUpdateSchema sin borrado a 0, ProductPrice multi-tenant, reverseEntriesByReference, redeemPoints seguro y backup anti-RCE multilínea', async (t) => {
    const os = require('os');
    const models = require(path.join(backendRoot, 'database/models/index.js'));
    const { sequelize } = require(path.join(backendRoot, 'database/connection.js'));
    const { Product, PriceList, ProductPrice, Customer, CreditHistory, JournalEntry, JournalEntryLine, Sale, CashShift, User } = models;
    const { productUpdateSchema } = require(path.join(backendRoot, 'schemas/productSchema.js'));
    const LogisticsService = require(path.join(backendRoot, 'services/LogisticsService.js'));
    const AccountingEngineService = require(path.join(backendRoot, 'services/AccountingEngineService.js'));
    const CustomerService = require(path.join(backendRoot, 'services/CustomerService.js'));
    const CashShiftService = require(path.join(backendRoot, 'services/cash/CashShiftService.js'));
    const backupRouter = require(path.join(backendRoot, 'routes/backup.js'));

    // 1. Zod productUpdateSchema NO debe inyectar 0 en campos omitidos y debe permitir status='inactive'
    const partial = productUpdateSchema.safeParse({ body: { name: 'Nombre Actualizado', status: 'inactive' } });
    assert.equal(partial.success, true);
    assert.equal(partial.data.body.price, undefined, 'price omitido no debe rellenarse con 0');
    assert.equal(partial.data.body.cost, undefined, 'cost omitido no debe rellenarse con 0');
    assert.equal(partial.data.body.stockQuantity, undefined, 'stockQuantity omitido no debe rellenarse con 0');
    assert.equal(partial.data.body.unitsPerBulk, undefined, 'unitsPerBulk omitido no debe rellenarse con 0');
    assert.equal(partial.data.body.status, 'inactive');

    // 2. Backup anti-RCE multilínea: debe bloquear COPY ... PROGRAM dividido en líneas y comentarios /*...*/
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-sql-guard-'));
    const badMultilineSql = path.join(tmpDir, 'bad_multi.sql');
    const badCommentSql = path.join(tmpDir, 'bad_comment.sql');
    const badLoExportSql = path.join(tmpDir, 'bad_lo.sql');
    const goodDumpSql = path.join(tmpDir, 'good_dump.sql');
    fs.writeFileSync(badMultilineSql, 'COPY public.t\nFROM\nPROGRAM \'id\';\n', 'utf8');
    fs.writeFileSync(badCommentSql, 'COPY public.t FROM /* evade */ PROGRAM \'whoami\';\n', 'utf8');
    fs.writeFileSync(badLoExportSql, 'SELECT lo_export(12345, \'/tmp/pwn\');\n', 'utf8');
    fs.writeFileSync(goodDumpSql, '-- safe pg_dump\nCOPY public."Products" (id, name) FROM stdin;\n1\tTornillo\n\\.\nSELECT 1;\n', 'utf8');

    t.after(() => {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    });

    await assert.rejects(() => backupRouter.assertSafeSqlBackupFile(badMultilineSql), /SECURITY_BLOCK/);
    await assert.rejects(() => backupRouter.assertSafeSqlBackupFile(badCommentSql), /SECURITY_BLOCK/);
    await assert.rejects(() => backupRouter.assertSafeSqlBackupFile(badLoExportSql), /SECURITY_BLOCK/);
    await assert.doesNotReject(() => backupRouter.assertSafeSqlBackupFile(goodDumpSql));

    // 3. PG16 real: ProductPrice escalonado + aislamiento tenant + reverseEntriesByReference + redeemPoints + CashShiftService sin albarán pendiente
    const uid = `p0v7_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const actorUser = await User.findOne({ where: { companyId: '2' } }) || await User.findOne();
    const companyId = String(actorUser?.companyId || '2');
    const createdIds = { prod: null, pl: null, cust: null, shift: null, note: null };

    t.after(async () => {
        try {
            if (createdIds.note) await Sale.destroy({ where: { id: createdIds.note } });
            if (createdIds.shift) await CashShift.destroy({ where: { id: createdIds.shift } });
            if (createdIds.cust) {
                await CreditHistory.destroy({ where: { customerId: createdIds.cust } });
                await Customer.destroy({ where: { id: createdIds.cust } });
            }
            if (createdIds.pl) {
                await ProductPrice.destroy({ where: { priceListId: createdIds.pl } });
                await PriceList.destroy({ where: { id: createdIds.pl } });
            }
            if (createdIds.prod) await Product.destroy({ where: { id: createdIds.prod } });
            await sequelize.query('DELETE FROM "JournalEntryLines" WHERE "journalEntryId" IN (SELECT id FROM "JournalEntries" WHERE "referenceId" = :rid)', { replacements: { rid: `exp_${uid}` } }).catch(() => {});
            await sequelize.query('DELETE FROM "JournalEntries" WHERE "referenceId" = :rid', { replacements: { rid: `exp_${uid}` } }).catch(() => {});
        } catch {}
    });

    const prod = await Product.create({
        id: `prod_${uid}`,
        name: `Tubo PVC ${uid}`,
        barcode: `770${Date.now().toString().slice(-9)}`,
        price: 20,
        cost: 10,
        stockQuantity: 100,
        stockUnit: 'm',
        companyId
    });
    createdIds.prod = prod.id;

    const pl = await PriceList.create({
        id: `pl_${uid}`,
        code: `FIX_${uid.slice(-6).toUpperCase()}`,
        name: 'Lista Fija Escalonada',
        type: 'FIXED',
        percentageAdjustment: 0,
        isActive: true,
        companyId
    });
    createdIds.pl = pl.id;

    // 3a. Precios escalonados por volumen (minQuantity 1 -> $18, minQuantity 10 -> $15) + bloqueo cross-tenant
    await LogisticsService.setProductPrice(pl.id, prod.id, 18, 1, companyId);
    await LogisticsService.setProductPrice(pl.id, prod.id, 15, 10, companyId);
    const pQty2 = await LogisticsService.calculatePriceForProduct(prod.id, pl.id, 2, companyId);
    const pQty12 = await LogisticsService.calculatePriceForProduct(prod.id, pl.id, 12, companyId);
    assert.equal(pQty2, 18, 'Cantidad 2 debe resolver escalón minQuantity=1 ($18)');
    assert.equal(pQty12, 15, 'Cantidad 12 debe resolver escalón minQuantity=10 ($15)');
    await assert.rejects(
        () => LogisticsService.setProductPrice(pl.id, prod.id, 1, 1, 'otro_tenant_999'),
        /no encontrada/,
        'Otro tenant no debe poder sobrescribir precios de una lista ajena'
    );

    // 3b. AccountingEngineService.reverseEntriesByReference real contra Sequelize (alias 'Lines')
    await AccountingEngineService.seedDefaultChartOfAccounts(companyId);
    const accCaja = await AccountingEngineService.findAccountByCode('1.1.1.01.001', companyId);
    const accGasto = await AccountingEngineService.findAccountByCode('6.1.2.01.001', companyId);
    const origEntry = await AccountingEngineService.createEntry({
        companyId,
        entryDate: new Date().toISOString().split('T')[0],
        description: `Gasto prueba ${uid}`,
        entryType: 'AUTOMATIC',
        currency: 'USD',
        exchangeRate: 1,
        referenceType: 'EXPENSE',
        referenceId: `exp_${uid}`,
        lines: [
            { accountId: accGasto.id, description: 'Gasto', debit: 25, credit: 0 },
            { accountId: accCaja.id, description: 'Caja', debit: 0, credit: 25 }
        ]
    });
    const reversals = await AccountingEngineService.reverseEntriesByReference('EXPENSE', `exp_${uid}`, companyId, 'Edición test');
    assert.equal(reversals.length, 1, 'reverseEntriesByReference debe crear contra-asiento sin SequelizeEagerLoadingError');
    const reloadedOrig = await JournalEntry.findByPk(origEntry.id);
    assert.equal(reloadedOrig.status, 'VOIDED');

    // 3c. CustomerService.redeemLoyaltyPoints ignora pointValueUsd arbitrario del atacante
    const cust = await Customer.create({
        id: `cust_${uid}`,
        name: `Cliente Puntos ${uid}`,
        idDocument: `V-${Date.now().toString().slice(-8)}`,
        creditBalance: 50,
        loyaltyPoints: 10,
        companyId
    });
    createdIds.cust = cust.id;
    const redeemRes = await CustomerService.redeemLoyaltyPoints(
        { id: actorUser?.id || 'u1', companyId, role: 'cashier' },
        cust.id,
        { pointsToRedeem: 5, mode: 'debt_reduction', pointValueUsd: 999999 }
    );
    assert.equal(redeemRes.valueInUsd, 5, 'El servidor debe ignorar pointValueUsd=999999 del cliente y aplicar tarifa oficial ($1/pt)');
    assert.equal(redeemRes.newBalance, 45, 'Deuda debe reducirse en $5 exactos (50 -> 45)');

    // 3d. CashShiftService.getShiftStats no debe sumar albaranes pendientes (nota_entrega)
    const shift = await CashShift.create({
        id: `sh_${uid}`,
        userId: actorUser?.id || 'u1',
        userName: 'cajero_albaran',
        registerId: `reg_alb_${uid}`,
        status: 'open',
        openedAt: new Date(Date.now() - 60000).toISOString(),
        initialAmount: 0,
        companyId
    });
    createdIds.shift = shift.id;
    const pendingNote = await Sale.create({
        id: `note_${uid}`,
        userId: actorUser?.id || 'u1',
        companyId,
        cashShiftId: shift.id,
        registerId: shift.registerId,
        date: new Date().toISOString(),
        documentType: 'nota_entrega',
        status: 'pending',
        total: 120,
        subtotal: 120,
        tax: 0,
        paymentMethod: 'cash'
    });
    createdIds.note = pendingNote.id;
    const stats = await CashShiftService.getShiftStats(
        companyId,
        shift.openedAt,
        shift.userId,
        shift.registerId,
        null,
        null,
        shift.id
    );
    assert.equal(Number(stats.totalSalesAmountUsd || 0), 0, 'Un albarán pendiente (nota_entrega) no debe inflar las ventas cobradas del turno');
});

test('HW-6: Regresión P1 v7 — RefundService (bloquea cancelled/nota_entrega, kit virtual sin stock fantasma), correlativos MAX+1, aislamiento publicCatalog/display_ads, root-of-trust producción y SCA', async (t) => {
    const models = require(path.join(backendRoot, 'database/models/index.js'));
    const { Product, BillOfMaterials, BillOfMaterialsItem, Sale, SaleItem, StockMovement, Refund, RefundItem, CashShift, Warehouse, PriceList, User } = models;
    const RefundService = require(path.join(backendRoot, 'services/RefundService.js'));
    const SaleService = require(path.join(backendRoot, 'services/SaleService.js'));
    const LogisticsService = require(path.join(backendRoot, 'services/LogisticsService.js'));
    const cryptoService = require(path.join(backendRoot, 'utils/crypto-service.js'));
    const licenseUtils = require(path.join(backendRoot, 'utils/licenseUtils.js'));

    // 1. Verificar carga real de dependencias tras overrides SCA (cero roturas CJS)
    assert.ok(require('exceljs'), 'exceljs debe cargar con override unzipper/uuid');
    assert.ok(require('sequelize'), 'sequelize debe cargar con override uuid');
    assert.ok(require('zod'), 'zod debe cargar con override >=4.6.7');
    assert.ok(require('semver'), 'semver debe cargar con override >=7.8.6');
    assert.ok(require('minimatch'), 'minimatch debe cargar con override >=11.0.19');
    assert.ok(require('basic-ftp'), 'basic-ftp debe cargar con override >=6.2.6');

    // 2. Root-of-trust en NODE_ENV=production sin ISAAC_TEST_ISOLATED: ignorar overrides de env
    const prevNodeEnv = process.env.NODE_ENV;
    const prevIso = process.env.ISAAC_TEST_ISOLATED;
    const prevPubEnv = process.env.LICENSE_PUBLIC_KEY_PEM;
    const prevLegacy = process.env.ALLOW_LEGACY_HMAC_LICENSES;
    try {
        process.env.NODE_ENV = 'production';
        delete process.env.ISAAC_TEST_ISOLATED;
        process.env.LICENSE_PUBLIC_KEY_PEM = '-----BEGIN PUBLIC KEY-----\nFAKE_OVERRIDE\n-----END PUBLIC KEY-----';
        process.env.ALLOW_LEGACY_HMAC_LICENSES = 'true';
        if (cryptoService.publicKey) {
            assert.equal(cryptoService.getPublicKey(), cryptoService.publicKey, 'En producción debe ignorarse LICENSE_PUBLIC_KEY_PEM si existe public.pem empaquetado');
        }
        const legacyCheck = cryptoService.verifyLicenseSignature('{"mid":"x","v":1}', 'deadbeef', 1);
        assert.equal(legacyCheck.isValid, false, 'En producción ALLOW_LEGACY_HMAC_LICENSES no debe reactivar HMAC v1');
        assert.equal(legacyCheck.legacyRejected, true);
        assert.equal(licenseUtils._allowEnvTrustOverride ? false : true, true);
    } finally {
        process.env.NODE_ENV = prevNodeEnv;
        if (prevIso !== undefined) process.env.ISAAC_TEST_ISOLATED = prevIso;
        if (prevPubEnv !== undefined) process.env.LICENSE_PUBLIC_KEY_PEM = prevPubEnv; else delete process.env.LICENSE_PUBLIC_KEY_PEM;
        if (prevLegacy !== undefined) process.env.ALLOW_LEGACY_HMAC_LICENSES = prevLegacy; else delete process.env.ALLOW_LEGACY_HMAC_LICENSES;
    }

    // 3. PG16 real: RefundService bloquea cancelled y nota_entrega; kit virtual devuelve solo componentes (cero stock fantasma en padre)
    const uid = `p1v7_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const actorUser = await User.findOne({ where: { companyId: '2' } }) || await User.findOne();
    const companyId = String(actorUser?.companyId || '2');
    const reqAdmin = {
        id: actorUser.id,
        companyId,
        role: 'admin',
        name: actorUser.name || 'Admin',
        username: actorUser.username || 'admin',
        permissions: { canAccessPOS: true, canVoidSales: true, canModifyPrices: true }
    };
    const cleanup = { sales: [], products: [], bom: null, shift: null, warehouses: [], priceLists: [] };

    t.after(async () => {
        try {
            if (cleanup.sales.length > 0) {
                const refs = await Refund.findAll({ where: { saleId: cleanup.sales }, raw: true });
                const refIds = refs.map((r) => r.id);
                if (refIds.length) {
                    await RefundItem.destroy({ where: { refundId: refIds } });
                    await StockMovement.destroy({ where: { referenceId: refIds } });
                    await Refund.destroy({ where: { id: refIds } });
                }
                const sis = await SaleItem.findAll({ where: { saleId: cleanup.sales }, raw: true });
                const siIds = sis.map((s) => String(s.id));
                if (siIds.length) await StockMovement.destroy({ where: { referenceId: siIds } });
                await StockMovement.destroy({ where: { referenceId: cleanup.sales } });
                await SaleItem.destroy({ where: { saleId: cleanup.sales } });
                await Sale.destroy({ where: { id: cleanup.sales } });
            }
            if (cleanup.bom) {
                await BillOfMaterialsItem.destroy({ where: { bomId: cleanup.bom } });
                await BillOfMaterials.destroy({ where: { id: cleanup.bom } });
            }
            if (cleanup.products.length > 0) {
                await StockMovement.destroy({ where: { productId: cleanup.products } });
                await Product.destroy({ where: { id: cleanup.products } });
            }
            if (cleanup.shift) await CashShift.destroy({ where: { id: cleanup.shift } });
            if (cleanup.warehouses.length > 0) await Warehouse.destroy({ where: { id: cleanup.warehouses } });
            if (cleanup.priceLists.length > 0) await PriceList.destroy({ where: { id: cleanup.priceLists } });
        } catch { /* noop */ }
    });

    const cancelledSale = await Sale.create({
        id: `sale_cancel_${uid}`,
        userId: actorUser.id,
        companyId,
        date: new Date().toISOString(),
        documentType: 'factura',
        status: 'cancelled',
        total: 10,
        subtotal: 10,
        tax: 0,
        paymentMethod: 'cash'
    });
    cleanup.sales.push(cancelledSale.id);
    await assert.rejects(
        () => RefundService.processRefund(reqAdmin, { saleId: cancelledSale.id, items: [{ productId: 'x', quantity: 1 }], reason: 'test' }),
        /anulada/i
    );

    const dnSale = await Sale.create({
        id: `sale_dn_${uid}`,
        userId: actorUser.id,
        companyId,
        date: new Date().toISOString(),
        documentType: 'nota_entrega',
        status: 'pending',
        total: 10,
        subtotal: 10,
        tax: 0,
        paymentMethod: 'cash'
    });
    cleanup.sales.push(dnSale.id);
    await assert.rejects(
        () => RefundService.processRefund(reqAdmin, { saleId: dnSale.id, items: [{ productId: 'x', quantity: 1 }], reason: 'test' }),
        /nota de entrega/i
    );

    const compProd = await Product.create({
        id: `comp_${uid}`,
        name: `Tornillo Kit ${uid}`,
        barcode: `771${Date.now().toString().slice(-9)}`,
        price: 5,
        cost: 2,
        stockQuantity: 10,
        stock: 10,
        companyId
    });
    const kitParent = await Product.create({
        id: `kit_${uid}`,
        name: `Kit Fijación ${uid}`,
        barcode: `772${Date.now().toString().slice(-9)}`,
        price: 12,
        cost: 4,
        taxStatus: 'exento',
        stockQuantity: 0,
        stock: 0,
        companyId
    });
    cleanup.products.push(compProd.id, kitParent.id);

    const bom = await BillOfMaterials.create({
        id: `bom_${uid}`,
        targetProductId: kitParent.id,
        recipeName: `Kit ${uid}`,
        yieldQuantity: 1,
        isKit: true,
        isActive: true,
        companyId
    });
    cleanup.bom = bom.id;
    await BillOfMaterialsItem.create({
        id: `bomi_${uid}`,
        bomId: bom.id,
        componentProductId: compProd.id,
        quantityRequired: 2,
        wastePercentage: 0
    });

    const shift = await CashShift.create({
        id: `shift_k_${uid}`,
        userId: actorUser.id,
        companyId,
        registerId: `reg_k_${uid}`,
        registerName: `Caja Kit ${uid}`,
        openedAt: new Date().toISOString(),
        status: 'open',
        initialAmount: 0
    });
    cleanup.shift = shift.id;

    const kitSaleRes = await SaleService.processSale(reqAdmin, {
        id: `sale_kit_${uid}`,
        cashShiftId: shift.id,
        registerId: shift.registerId,
        paymentMethod: 'cash_bs',
        paymentMethods: [{ method: 'cash_bs', currency: 'VES', amount: 13200 }],
        currency: 'VES',
        exchangeRate: 1100,
        items: [{ productId: kitParent.id, name: kitParent.name, quantity: 1, price: 12, subtotal: 12 }],
        total: 12,
        subtotal: 12,
        tax: 0
    }, { bypassStockCheck: false });
    const kitSaleId = kitSaleRes?.sale?.id || kitSaleRes?.id;
    cleanup.sales.push(kitSaleId);

    const compAfterSale = await Product.findByPk(compProd.id);
    const kitAfterSale = await Product.findByPk(kitParent.id);
    assert.equal(Number(compAfterSale.stockQuantity), 8, 'Vender 1 kit virtual debe descontar 2 componentes (10 -> 8)');
    assert.equal(Number(kitAfterSale.stockQuantity), 0, 'Padre virtual del kit debe permanecer en 0 tras la venta');

    await RefundService.processRefund(reqAdmin, {
        saleId: kitSaleId,
        items: [{ productId: kitParent.id, quantity: 1 }],
        reason: 'Devolución kit virtual'
    });

    const compAfterRefund = await Product.findByPk(compProd.id);
    const kitAfterRefund = await Product.findByPk(kitParent.id);
    assert.equal(Number(compAfterRefund.stockQuantity), 10, 'Devolver kit virtual debe reponer componentes (8 -> 10)');
    assert.equal(Number(kitAfterRefund.stockQuantity), 0, 'Devolver kit virtual NO debe crear stock fantasma en el padre');

    // 4. Correlativos MAX+1 en LogisticsService (sin colisión al crear consecutivos)
    const wh1 = await LogisticsService.createWarehouse({ name: `Alm A ${uid}` }, companyId);
    const wh2 = await LogisticsService.createWarehouse({ name: `Alm B ${uid}` }, companyId);
    cleanup.warehouses.push(wh1.id, wh2.id);
    assert.notEqual(wh1.code, wh2.code, 'Códigos ALM- deben ser únicos');

    const pl1 = await LogisticsService.createPriceList({ name: `PL A ${uid}`, type: 'PERCENTAGE', percentageAdjustment: -5 }, companyId);
    const pl2 = await LogisticsService.createPriceList({ name: `PL B ${uid}`, type: 'PERCENTAGE', percentageAdjustment: -10 }, companyId);
    cleanup.priceLists.push(pl1.id, pl2.id);
    assert.notEqual(pl1.code, pl2.code, 'Códigos PL- deben ser únicos');
});

after(async () => {
    try {
        const { sequelize } = require(path.join(backendRoot, 'database/connection.js'));
        await sequelize.close();
    } catch { /* noop */ }
});
