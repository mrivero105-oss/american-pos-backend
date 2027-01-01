import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

process.env.ISAAC_TEST_ISOLATED = '1';
process.env.NODE_ENV = 'test';
process.env.DB_NAME_FORCE = 'americanpos_test';
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-tfhka-test-'));
process.env.USER_DATA_PATH = tempDir;

const tfhka = require('../services/TheFactoryHkaDigitalService');
const { Sale, SaleItem, Customer, Product, CreditNote, AuditLog } = require('../database/models');

test.after(() => {
    tfhka.clearTokenCache();
    try {
        fs.rmSync(tempDir, { recursive: true, force: true });
    } catch (_) {}
});

function startMockTfhkaServer() {
    let authCalls = 0;
    let emitCalls = 0;
    let force401Once = false;
    let rejectNextEmit = null;
    let lastDoc203Once = false;
    const seenAuthHeaders = [];
    const seenEmitBodies = [];

    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            const body = raw ? JSON.parse(raw) : {};
            res.setHeader('Content-Type', 'application/json');

            if (req.url === '/api/Autenticacion') {
                authCalls += 1;
                if (body.usuario === 'user-a' && body.clave === 'secret-a') {
                    return res.end(JSON.stringify({
                        codigo: 200,
                        mensaje: 'Token generado',
                        token: `jwt-token-${authCalls}`,
                        expiracion: new Date(Date.now() + 60 * 60 * 1000).toISOString()
                    }));
                }
                res.statusCode = 403;
                return res.end(JSON.stringify({ codigo: 403, mensaje: 'Credenciales inválidas' }));
            }

            const auth = req.headers.authorization || '';
            seenAuthHeaders.push(auth);
            if (!auth.startsWith('Bearer jwt-token-')) {
                res.statusCode = 401;
                return res.end(JSON.stringify({ codigo: 401, mensaje: 'No autorizado' }));
            }
            if (force401Once) {
                force401Once = false;
                res.statusCode = 401;
                return res.end(JSON.stringify({ codigo: 401, mensaje: 'Token expirado' }));
            }

            if (req.url === '/api/ConsultaNumeraciones') {
                return res.end(JSON.stringify({
                    codigo: '200',
                    mensaje: 'OK',
                    numeraciones: [{ prefix: '00', inicio: '1', fin: '1000' }]
                }));
            }

            if (req.url === '/api/UltimoDocumento') {
                if (lastDoc203Once) {
                    lastDoc203Once = false;
                    return res.end(JSON.stringify({
                        codigo: '203',
                        mensaje: 'Consulta no procesada (Empresa no ha emitido un documento con la información proporcionada)'
                    }));
                }
                return res.end(JSON.stringify({
                    codigo: '200',
                    mensaje: 'OK',
                    numeroDocumento: 100
                }));
            }

            if (req.url === '/api/Emision') {
                emitCalls += 1;
                seenEmitBodies.push(body);
                if (rejectNextEmit) {
                    const errBody = rejectNextEmit;
                    rejectNextEmit = null;
                    return res.end(JSON.stringify(errBody));
                }
                const doc = body.documentoElectronico.encabezado.identificacionDocumento;
                return res.end(JSON.stringify({
                    codigo: '200',
                    mensaje: 'Documento procesado',
                    validaciones: [],
                    resultado: {
                        imprentaDigital: 'THE FACTORY HKA VENEZUELA, C.A.',
                        autorizado: 'DEMO',
                        serie: doc.serie,
                        tipoDocumento: doc.tipoDocumento,
                        numeroDocumento: String(100 + emitCalls),
                        numeroControl: `00-00000${100 + emitCalls}`,
                        fechaAsignacion: doc.fechaEmision,
                        horaAsignacion: doc.horaEmision,
                        transaccionId: doc.transaccionId,
                        urlConsulta: `https://demoemisionv2.thefactoryhka.com.ve/consulta/${100 + emitCalls}`
                    }
                }));
            }

            if (req.url === '/api/EstadoDocumento') {
                return res.end(JSON.stringify({
                    codigo: '200',
                    mensaje: 'OK',
                    estado: {
                        estado: 'EMITIDO',
                        numeroDocumento: body.numeroDocumento || '101',
                        numeroControl: '00-00000101',
                        urlConsulta: 'https://demoemisionv2.thefactoryhka.com.ve/consulta/101'
                    }
                }));
            }

            if (req.url === '/api/DescargaArchivo') {
                return res.end(JSON.stringify({
                    codigo: '200',
                    mensaje: 'OK',
                    archivo: Buffer.from('%PDF-1.4 DEMO').toString('base64')
                }));
            }

            if (req.url === '/api/Anular') {
                return res.end(JSON.stringify({ codigo: '200', mensaje: 'Anulado' }));
            }

            if (req.url === '/api/Correo/Enviar') {
                return res.end(JSON.stringify({ codigo: '200', mensaje: 'Correo enviado' }));
            }

            res.statusCode = 404;
            res.end(JSON.stringify({ codigo: 404, mensaje: 'Not found' }));
        });
    });

    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({
                server,
                baseUrl: `http://127.0.0.1:${addr.port}`,
                getStats: () => ({ authCalls, emitCalls, seenAuthHeaders, seenEmitBodies }),
                trigger401Next: () => { force401Once = true; },
                setRejectNextEmit: (payload) => { rejectNextEmit = payload; },
                triggerLastDocEmptyOnce: () => { lastDoc203Once = true; }
            });
        });
    });
}

test('TFHKA-1: validación SSRF rechaza hosts no oficiales y HTTP en dominios oficiales', () => {
    assert.equal(
        tfhka.validateBaseUrl('https://demoemisionv2.thefactoryhka.com.ve/', 'demo'),
        'https://demoemisionv2.thefactoryhka.com.ve'
    );
    assert.equal(
        tfhka.validateBaseUrl('https://emisionv2.thefactoryhka.com.ve', 'production'),
        'https://emisionv2.thefactoryhka.com.ve'
    );
    assert.throws(() => tfhka.validateBaseUrl('http://demoemisionv2.thefactoryhka.com.ve', 'demo'), /HTTPS/);
    assert.throws(() => tfhka.validateBaseUrl('https://evil.example.com', 'demo'), /no autorizado/);
});

test('TFHKA-2: buildSaleDocumentPayload cumple patrones OpenAPI 3.0.4, cuadre IVA/IGTF y oculta BINANCE/USDT', () => {
    const sale = {
        id: 'sale-uuid-001',
        documentNumber: 'FAC-00042',
        timestamp: '2026-12-27T20:15:30.000Z',
        exchangeRate: 50,
        subtotal: 150,
        tax: 16,
        discount: 0,
        igtfAmount: 3,
        total: 169,
        taxInfo: { currency: 'USD' },
        paymentMethods: [
            { method: 'binance_usdt', amount: 100, currency: 'USD', exchangeRate: 50 },
            { method: 'pago_movil', amount: 3450, currency: 'VES' }
        ],
        SaleItems: [
            { productId: 'p1', name: 'Tubo PVC 1/2', quantity: 2, price: 50, promoDiscount: 0 },
            { productId: 'p2', name: 'Harina Maiz', quantity: 1, price: 50, promoDiscount: 0 }
        ]
    };
    const productsById = new Map([
        ['p1', { id: 'p1', sku: 'PVC-05', taxStatus: 'gravable', stockUnit: 'und' }],
        ['p2', { id: 'p2', sku: 'HAR-01', taxStatus: 'exento', stockUnit: 'kg' }]
    ]);
    const customer = {
        id: 'c1',
        name: 'Ferreteria Central C.A.',
        idDocument: 'J-40123456-7',
        address: 'Av. Principal',
        phone: '04141234567',
        email: 'compras@ejemplo.com'
    };

    const payload = tfhka.buildSaleDocumentPayload(sale, {
        customer,
        productsById,
        serie: 'A',
        autoNumber: true
    });

    const doc = payload.documentoElectronico;
    const id = doc.encabezado.identificacionDocumento;
    const comp = doc.encabezado.comprador;
    const tot = doc.encabezado.totales;

    assert.match(id.tipoDocumento, /^(01|02|03|04|05|06)$/);
    assert.match(id.fechaEmision, /^((0[1-9]|[12][0-9]|3[01])[/](0[1-9]|1[012])[/](19|20)\d\d)$/);
    assert.match(id.horaEmision, /^((0[1-9]|1[012]):[0-5][0-9]:[0-5][0-9]\s([ap][m]))$/);
    assert.equal(id.moneda, 'BSD');
    assert.equal(id.fechaVencimiento, id.fechaEmision);
    assert.equal(id.tipoDePago, 'Inmediato');
    assert.equal(id.serie, 'A');
    assert.match(id.transaccionId, /^[A-Za-z0-9]{1,50}$/);

    assert.equal(comp.tipoIdentificacion, 'J');
    assert.equal(comp.numeroIdentificacion, '401234567');
    assert.equal(comp.pais, 'VE');
    assert.equal(comp.notificar, 'Si');

    assert.equal(doc.detallesItems[0].codigoImpuesto, 'G');
    assert.equal(doc.detallesItems[0].tasaIVA, '16.00');
    assert.equal(doc.detallesItems[0].unidadMedida, 'NIU');
    assert.equal(doc.detallesItems[1].codigoImpuesto, 'E');
    assert.equal(doc.detallesItems[1].tasaIVA, '0.00');
    assert.equal(doc.detallesItems[1].unidadMedida, 'KGM');

    // Invariantes exactas en BSD (tasa 50): Gravado=5000, Exento=2500, IVA=800, IGTF=150 (base 5000), Total=8450
    assert.equal(tot.montoGravadoTotal, '5000.00');
    assert.equal(tot.montoExentoTotal, '2500.00');
    assert.equal(tot.subtotal, '7500.00');
    assert.equal(tot.totalIVA, '800.00');
    assert.equal(tot.montoTotalConIVA, '8300.00');
    assert.equal(tot.totalAPagar, '8450.00');

    // Oficial TFHKA (Ejemplos #5/#6): IGTF va en ImpuestosSubtotal con CodigoTotalImp = "IGTF"
    const igtfSub = tot.impuestosSubtotal.find(i => i.codigoTotalImp === 'IGTF');
    assert.ok(igtfSub, 'Falta fila IGTF en Totales.impuestosSubtotal');
    assert.equal(igtfSub.alicuotaImp, '3.00');
    assert.equal(igtfSub.baseImponibleImp, '5000.00');
    assert.equal(igtfSub.valorTotalImp, '150.00');

    // Blindaje fiscal: no expone "binance" ni "usdt" y respeta Catálogo 11 oficial (02=Pago Móvil, 99=Otros)
    const serialized = JSON.stringify(payload).toLowerCase();
    assert.equal(serialized.includes('binance'), false);
    assert.equal(serialized.includes('usdt'), false);
    assert.equal(tot.formasPago[0].forma, '99');
    assert.equal(tot.formasPago[1].forma, '02');
    assert.equal(tot.formasPago[1].moneda, 'BSD');
    assert.equal(doc.encabezado.totalesOtraMoneda.moneda, 'USD');
    assert.equal(doc.encabezado.totalesOtraMoneda.totalAPagar, '169.00');
    const igtfSubUsd = doc.encabezado.totalesOtraMoneda.impuestosSubtotal.find(i => i.codigoTotalImp === 'IGTF');
    assert.ok(igtfSubUsd, 'Falta fila IGTF en totalesOtraMoneda.impuestosSubtotal');
    assert.equal(igtfSubUsd.valorTotalImp, '3.00');
});

test('TFHKA-2B: venta real con precios IVA incluido + exento + gravado + USD + IGTF 3% no duplica IVA (regresión [1016])', () => {
    const sale = {
        id: 'sale-igtf-incl-1',
        documentNumber: 'T-000002',
        timestamp: '2026-12-30T14:40:22.656Z',
        exchangeRate: 950.6469,
        subtotal: 52.5,
        tax: 5.17,
        discount: 0,
        igtfAmount: 1.58,
        total: 54.08,
        paymentMethod: 'cash',
        paymentMethods: [{ method: 'cash', amount: 54.08, currency: 'USD' }],
        taxInfo: { currency: 'USD' },
        SaleItems: [
            { productId: 'p-ex', name: 'Producto Exento', quantity: 1, price: 15 },
            { productId: 'p-gr1', name: 'Tornillo Kit 1', quantity: 3.5, price: 5 },
            { productId: 'p-gr2', name: 'Tornillo Kit 2', quantity: 4, price: 5 }
        ]
    };
    const productsById = new Map([
        ['p-ex', { id: 'p-ex', sku: 'EX-1', taxStatus: 'exento', stockUnit: 'und' }],
        ['p-gr1', { id: 'p-gr1', sku: 'GR-1', taxStatus: 'gravable', stockUnit: 'und' }],
        ['p-gr2', { id: 'p-gr2', sku: 'GR-2', taxStatus: 'gravable', stockUnit: 'und' }]
    ]);

    const payload = tfhka.buildSaleDocumentPayload(sale, { productsById, autoNumber: false, numeroDocumento: '3' });
    const tot = payload.documentoElectronico.encabezado.totales;
    const totalPayNum = Number(tot.totalAPagar);
    const pagoVes = Number(tot.formasPago[0].monto) * Number(tot.formasPago[0].tipoCambio);

    assert.ok(Math.abs(totalPayNum - pagoVes) <= 1.0, `TotalAPagar=${totalPayNum} vs Pago=${pagoVes} no debe duplicar IVA`);
    const igtfVesRow = tot.impuestosSubtotal.find(i => i.codigoTotalImp === 'IGTF');
    const igtfUsdRow = payload.documentoElectronico.encabezado.totalesOtraMoneda.impuestosSubtotal.find(i => i.codigoTotalImp === 'IGTF');
    assert.ok(igtfVesRow && igtfUsdRow);
    assert.equal(igtfUsdRow.baseImponibleImp, '52.50');
    assert.equal(igtfUsdRow.valorTotalImp, '1.58');
    assert.equal(payload.documentoElectronico.encabezado.totalesOtraMoneda.totalAPagar, '54.08');
});

test('TFHKA-3: buildCreditNoteDocumentPayload genera Nota de Crédito 02 con factura afectada válida', () => {
    const payload = tfhka.buildCreditNoteDocumentPayload(
        {
            id: 'nc-1',
            creditNoteNumber: 'NC-0001',
            date: '2026-12-27',
            currency: 'VES',
            exchangeRate: 1,
            subtotal: 1000,
            taxAmount: 160,
            totalAmount: 1160,
            reason: 'DEVOLUCION_MERCANCIA',
            items: [{ name: 'Tubo PVC', quantity: 1, price: 1000, taxRate: 16 }]
        },
        {
            affectedSale: {
                total: 1160,
                digitalSerie: '',
                digitalControlNumber: '00-00000101',
                digitalIssuedAt: '2026-12-27T15:00:00.000Z'
            },
            customer: { name: 'Cliente Demo', idDocument: 'V-12345678', address: 'Caracas' }
        }
    );

    const id = payload.documentoElectronico.encabezado.identificacionDocumento;
    assert.equal(id.tipoDocumento, '02');
    assert.match(id.numeroFacturaAfectada, /^([0-9]{1,19})$/);
    assert.match(id.fechaFacturaAfectada, /^((0[1-9]|[12][0-9]|3[01])[/](0[1-9]|1[012])[/](19|20)\d\d)$/);
    assert.equal(id.montoFacturaAfectada, '1160.00');
});

test('TFHKA-4: ciclo completo contra mock HTTP + aislamiento multi-tenant + caché JWT + refresh 401 + idempotencia', async () => {
    const mock = await startMockTfhkaServer();
    const origSaleFindOne = Sale.findOne;
    const origProductFindAll = Product.findAll;
    const origAuditCreate = AuditLog.create;
    const origSaleUpdate = Sale.update;
    const origCreditNoteUpdate = CreditNote.update;
    const { FiscalBookRecord } = require('../database/models');
    const origFiscalBookUpdate = FiscalBookRecord.update;
    const syncedBookUpdates = [];

    try {
        // Configurar empresa A y verificar que empresa B queda aislada y no se expone la clave
        const pubA = tfhka.saveConfig('company-a', {
            environment: 'demo',
            baseUrl: mock.baseUrl,
            usuario: 'user-a',
            clave: 'secret-a',
            serie: 'A',
            enabled: true,
            autoNumber: true
        });
        assert.equal(pubA.hasCredentials, true);
        assert.equal(pubA.hasPassword, true);
        assert.equal('clave' in pubA, false);
        assert.equal(pubA.usuarioMasked.includes('user-a'), false);

        const pubB = tfhka.getPublicConfig('company-b');
        assert.equal(pubB.hasCredentials, false);

        // Primera autenticación + caché
        const a1 = await tfhka.authenticate('company-a');
        const a2 = await tfhka.authenticate('company-a');
        assert.equal(a1.cached, false);
        assert.equal(a2.cached, true);

        // Refresh automático ante 401
        mock.trigger401Next();
        const nums = await tfhka.getNumerations('company-a', { serie: 'A' });
        assert.equal(nums.codigo, '200');
        assert.equal(mock.getStats().authCalls, 2);

        // Emisión de venta con persistencia e idempotencia local
        const saleState = {
            id: 'sale-mock-1',
            companyId: 'company-a',
            documentNumber: '000010',
            subtotal: 100,
            tax: 16,
            discount: 0,
            igtfAmount: 0,
            total: 116,
            exchangeRate: 1,
            paymentMethod: 'efectivo_bs',
            taxInfo: { currency: 'VES' },
            digitalStatus: 'none',
            digitalControlNumber: null,
            SaleItems: [{ productId: 'prod-1', name: 'Cable THW', quantity: 1, price: 100 }],
            Customer: { id: 'cust-1', name: 'Obra Norte', idDocument: 'J-123456789', address: 'Valencia' },
            async update(patch) {
                Object.assign(this, patch);
                return this;
            }
        };

        Sale.findOne = async () => saleState;
        Sale.update = async (patch) => { Object.assign(saleState, patch); return [1]; };
        CreditNote.update = async () => [1];
        FiscalBookRecord.update = async (patch, opts) => { syncedBookUpdates.push({ patch, opts }); return [1]; };
        Product.findAll = async () => [{ id: 'prod-1', sku: 'CAB-1', taxStatus: 'gravable', stockUnit: 'mtr' }];
        AuditLog.create = async () => ({});

        // Primero simulamos rechazo 203 para comprobar registro de error
        mock.setRejectNextEmit({
            codigo: '203',
            mensaje: 'Secuencia inválida',
            validaciones: ['203|Se esperaba 101'],
            resultado: { numeroDocumentoEsperado: '101' }
        });
        await assert.rejects(() => tfhka.issueSaleInvoice('company-a', 'sale-mock-1'), /203/);
        assert.equal(saleState.digitalStatus, 'error');
        assert.match(saleState.digitalError, /203/);

        // Regla oficial TFHKA: ante código 201 (duplicado) NO reintenta y reconcilia vía EstadoDocumento
        mock.setRejectNextEmit({
            codigo: '201',
            mensaje: 'Documento duplicado'
        });
        const rec201 = await tfhka.issueSaleInvoice('company-a', 'sale-mock-1', { userId: 'u1' });
        assert.equal(rec201.reconciledFrom201, true);
        assert.equal(rec201.numeroDocumento, '101');
        assert.equal(saleState.digitalStatus, 'issued');

        // Ahora emisión exitosa limpia (con forceReemit para ejercitar el camino 200 directo)
        const issued = await tfhka.issueSaleInvoice('company-a', 'sale-mock-1', { userId: 'u1', forceReemit: true });
        assert.equal(issued.alreadyIssued, false);
        assert.equal(saleState.digitalStatus, 'issued');
        assert.ok(saleState.digitalControlNumber);
        assert.ok(syncedBookUpdates.some(u => u.patch.controlNumber === saleState.digitalControlNumber), 'Debe sincronizar controlNumber en FiscalBookRecord');
        assert.equal(saleState.taxInfo?.controlNumber, saleState.digitalControlNumber, 'Debe sincronizar controlNumber en Sale.taxInfo');

        // Idempotencia: segunda llamada no vuelve a invocar /api/Emision
        const emitsBefore = mock.getStats().emitCalls;
        const issuedAgain = await tfhka.issueSaleInvoice('company-a', 'sale-mock-1');
        assert.equal(issuedAgain.alreadyIssued, true);
        assert.equal(mock.getStats().emitCalls, emitsBefore);

        // Estado, descarga PDF, correo y anulación
        const st = await tfhka.getDocumentStatus('company-a', { numeroDocumento: issued.numeroDocumento });
        assert.equal(st.codigo, '200');
        const dl = await tfhka.downloadDocumentFile('company-a', { numeroDocumento: issued.numeroDocumento, tipoArchivo: 'pdf' });
        assert.equal(Buffer.from(dl.archivo, 'base64').toString('utf8'), '%PDF-1.4 DEMO');
        const mail = await tfhka.sendDocumentEmail('company-a', { numeroDocumento: issued.numeroDocumento, correos: ['cliente@ejemplo.com'] });
        assert.equal(mail.codigo, '200');
        await tfhka.annulDocument('company-a', { numeroDocumento: issued.numeroDocumento, motivoAnulacion: 'Error de prueba', saleId: saleState.id });
        assert.equal(saleState.digitalStatus, 'annulled');

        const lastDoc = await tfhka.getLastDocument('company-a', { tipoDocumento: '01' });
        assert.equal(lastDoc.codigo, '200');
        assert.equal(lastDoc.numeroDocumento, 100);

        // Modo manual (como Demo oficial TFHKA): autoNumber=false resuelve UltimoDocumento + 1 ("101")
        const manualIssued = await tfhka.issueSaleInvoice('company-a', 'sale-mock-1', {
            userId: 'u1',
            autoNumber: false,
            forceReemit: true
        });
        assert.equal(manualIssued.alreadyIssued, false);
        const lastEmitBody = mock.getStats().seenEmitBodies.at(-1);
        assert.equal(lastEmitBody.documentoElectronico.encabezado.identificacionDocumento.numeroDocumento, '101');

        // Primera factura histórica: UltimoDocumento responde [203] "Empresa no ha emitido" -> inicia en "1"
        mock.triggerLastDocEmptyOnce();
        await tfhka.issueSaleInvoice('company-a', 'sale-mock-1', {
            userId: 'u1',
            autoNumber: false,
            forceReemit: true
        });
        const firstEverBody = mock.getStats().seenEmitBodies.at(-1);
        assert.equal(firstEverBody.documentoElectronico.encabezado.identificacionDocumento.numeroDocumento, '1');
    } finally {
        Sale.findOne = origSaleFindOne;
        Sale.update = origSaleUpdate;
        CreditNote.update = origCreditNoteUpdate;
        FiscalBookRecord.update = origFiscalBookUpdate;
        Product.findAll = origProductFindAll;
        AuditLog.create = origAuditCreate;
        await new Promise((r) => mock.server.close(r));
    }
});

test('TFHKA-5: smoke test en vivo contra Demo oficial (solo si TFHKA_LIVE_TEST=1)', {
    skip: process.env.TFHKA_LIVE_TEST !== '1'
}, async () => {
    assert.ok(process.env.TFHKA_DIGITAL_USER && process.env.TFHKA_DIGITAL_PASSWORD, 'Defina TFHKA_DIGITAL_USER y TFHKA_DIGITAL_PASSWORD en su entorno local');
    const auth = await tfhka.authenticate('live-smoke', { forceRefresh: true });
    assert.ok(auth.token);
    const nums = await tfhka.getNumerations('live-smoke', { serie: '' });
    assert.equal(String(nums.codigo), '200');
});
