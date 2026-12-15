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
        defaultPercentage: -10,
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
    const saleResult = await SaleService.processSale(
        { id: actorUser.id, username: actorUser.username || 'admin', role: 'admin', companyId },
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
    assert.equal(Number(sale.total), 22.5, 'SaleService debe validar tarifa contratista -10% ($9.00 x 2.5m = $22.50) sin INTEGRITY_ERROR');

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

after(async () => {
    try {
        const { sequelize } = require(path.join(backendRoot, 'database/connection.js'));
        await sequelize.close();
    } catch { /* noop */ }
});
