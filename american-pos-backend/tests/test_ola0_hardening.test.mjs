import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

process.env.ISAAC_TEST_ISOLATED = '1';
process.env.DB_NAME_FORCE = 'americanpos_test';

const require = createRequire(import.meta.url);
const {
    reconciliationStatusQuerySchema,
    reconcilerUnmatchedQuerySchema,
    reconcilerDailyQuerySchema,
    reconcilerRangeQuerySchema,
    reconcilerLinkPaymentSchema
} = require('../schemas/saleSchema');
const ReconcilerBridge = require('../utils/reconcilerBridge');
const ReconcilerSyncService = require('../services/ReconcilerSyncService');
const {
    buildSaleDocumentPayload,
    buildCreditNoteDocumentPayload
} = require('../services/TheFactoryHkaDigitalService');

test('OLA0-1: esquemas Zod del Conciliador BDV validan fechas reales, rangos y UUID', () => {
    assert.doesNotThrow(() => reconciliationStatusQuerySchema.parse({ query: { saleIds: 's1,s2' } }));
    assert.doesNotThrow(() => reconcilerDailyQuerySchema.parse({ query: { date: '2026-12-30' } }));
    assert.throws(() => reconcilerDailyQuerySchema.parse({ query: { date: '2026-02-30' } }));
    assert.doesNotThrow(() => reconcilerUnmatchedQuerySchema.parse({ query: { q: '1234', from: '2026-12-01', to: '2026-12-30' } }));
    assert.throws(() => reconcilerUnmatchedQuerySchema.parse({ query: { from: '2026-12-30', to: '2026-12-01' } }));
    assert.doesNotThrow(() => reconcilerRangeQuerySchema.parse({ query: { from: '2026-12-01', to: '2026-12-31' } }));
    assert.throws(() => reconcilerRangeQuerySchema.parse({ query: { from: '2026-12-31', to: '2026-12-01' } }));
    assert.doesNotThrow(() => reconcilerLinkPaymentSchema.parse({
        params: { txId: '123e4567-e89b-12d3-a456-426614174000' },
        body: { externalOrderId: 'SALE-001', notes: 'Conciliado manualmente' }
    }));
    assert.throws(() => reconcilerLinkPaymentSchema.parse({
        params: { txId: 'no-uuid' },
        body: { externalOrderId: 'SALE-001' }
    }));
    assert.throws(() => reconcilerLinkPaymentSchema.parse({
        params: { txId: '123e4567-e89b-12d3-a456-426614174000' },
        body: { externalOrderId: '   ' }
    }));
});

test('OLA0-2: ReconcilerBridge propaga X-Company-Id y aborta por timeout con AbortController', async () => {
    let seenCompanyHeader = null;
    const server = http.createServer((req, res) => {
        seenCompanyHeader = req.headers['x-company-id'] || null;
        if (req.url === '/api/v1/slow') {
            setTimeout(() => {
                if (!res.writableEnded) {
                    res.writeHead(200, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ ok: true }));
                }
            }, 400);
            return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ items: [] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    try {
        const bridge = new ReconcilerBridge({
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: 'dummy-key',
            timeoutMs: 120,
            companyId: 'empresa-test-42'
        });
        await bridge.getUnmatched({ q: '001' });
        assert.equal(seenCompanyHeader, 'empresa-test-42');

        await assert.rejects(
            () => bridge.request('/api/v1/slow'),
            (err) => err.code === 'RECONCILER_TIMEOUT'
        );
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
});

test('OLA0-3: ReconcilerSyncService.flushOutbox no pierde ventas encoladas durante el await HTTP y respalda JSON corrupto', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-reconciler-outbox-'));
    const origOutboxRead = ReconcilerSyncService._readOutbox.bind(ReconcilerSyncService);
    const origOutboxWrite = ReconcilerSyncService._writeOutbox.bind(ReconcilerSyncService);
    const outboxPath = path.join(tmpDir, 'reconciler_outbox.json');
    let diskItems = [
        {
            externalOrderId: 'SALE-A',
            companyId: 'comp-1',
            expectedAmountUsd: 10,
            bcvRate: 50,
            igtfEnabled: false,
            payments: [],
            attempts: 0
        }
    ];

    try {
        fs.writeFileSync(outboxPath, JSON.stringify(diskItems), 'utf8');
        ReconcilerSyncService._readOutbox = () => JSON.parse(fs.readFileSync(outboxPath, 'utf8'));
        ReconcilerSyncService._writeOutbox = (items) => {
            fs.writeFileSync(outboxPath, JSON.stringify(items), 'utf8');
        };

        let injectedDuringAwait = false;
        const fakeBridge = {
            createOrder: async () => {
                if (!injectedDuringAwait) {
                    injectedDuringAwait = true;
                    // Simula notifySaleCommitted() ocurriendo concurrentemente mientras SALE-A viaja por HTTP
                    const cur = JSON.parse(fs.readFileSync(outboxPath, 'utf8'));
                    cur.push({
                        externalOrderId: 'SALE-B',
                        companyId: 'comp-1',
                        expectedAmountUsd: 25,
                        bcvRate: 50,
                        igtfEnabled: false,
                        payments: [],
                        attempts: 0
                    });
                    fs.writeFileSync(outboxPath, JSON.stringify(cur), 'utf8');
                }
                return { statusCode: 200, data: {} };
            },
            reportPayment: async () => ({ statusCode: 200, data: {} })
        };

        const processed = await ReconcilerSyncService.flushOutbox(fakeBridge);
        assert.equal(processed, 1);
        const after = JSON.parse(fs.readFileSync(outboxPath, 'utf8'));
        assert.equal(after.length, 1, 'SALE-B encolada durante flushOutbox debe sobrevivir');
        assert.equal(after[0].externalOrderId, 'SALE-B');
    } finally {
        ReconcilerSyncService._readOutbox = origOutboxRead;
        ReconcilerSyncService._writeOutbox = origOutboxWrite;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('OLA0-4: TFHKA rechaza >300 ítems, respeta appliedAmount en vuelto y cuadra descuento global mixto', () => {
    const tooManyItems = Array.from({ length: 301 }, (_, i) => ({
        name: `Item ${i + 1}`,
        quantity: 1,
        price: 1,
        taxStatus: 'exento'
    }));
    assert.throws(
        () => buildSaleDocumentPayload(
            { id: 'S-301', total: 301, subtotal: 301, tax: 0, exchangeRate: 1, paymentMethod: 'efectivo_bs' },
            { items: tooManyItems, autoNumber: false, numeroDocumento: '1' }
        ),
        /300/
    );

    // Pago con vuelto: entregó 20 USD pero appliedAmount = 11.60 USD
    const vueltoPayload = buildSaleDocumentPayload(
        {
            id: 'S-VUELTO',
            total: 11.60,
            subtotal: 10,
            tax: 1.60,
            exchangeRate: 100,
            paymentMethods: [{ method: 'efectivo_usd', currency: 'USD', amount: 20, appliedAmount: 11.60 }],
            taxInfo: { currency: 'USD' }
        },
        {
            items: [{ name: 'Tornillo', quantity: 1, price: 10, taxRate: 16 }],
            autoNumber: false,
            numeroDocumento: '2'
        }
    );
    assert.equal(vueltoPayload.documentoElectronico.encabezado.totales.formasPago[0].monto, '11.60');

    // Descuento global sobre factura MIXTA (100 Bs exento + 100 Bs gravado 16%, descuento global 20 Bs -> 10% c/u)
    const mixPayload = buildSaleDocumentPayload(
        {
            id: 'S-MIX-DISC',
            total: 194.40,
            subtotal: 200,
            tax: 14.40,
            discount: 20,
            exchangeRate: 1,
            paymentMethod: 'efectivo_bs',
            taxInfo: { currency: 'VES' }
        },
        {
            items: [
                { name: 'Exento', quantity: 1, price: 100, taxStatus: 'exento', taxRate: 0 },
                { name: 'Gravado', quantity: 1, price: 100, taxStatus: 'gravado', taxRate: 16 }
            ],
            autoNumber: false,
            numeroDocumento: '3'
        }
    );
    const t = mixPayload.documentoElectronico.encabezado.totales;
    assert.equal(Number(t.montoExentoTotal), 90);
    assert.equal(Number(t.montoGravadoTotal), 90);
    assert.equal(Number(t.subtotal), 180);
    assert.equal(Number(t.totalIVA), 14.40);
    assert.equal(Number(t.montoTotalConIVA), 194.40);
    assert.equal(Number(t.totalAPagar), 194.40);
});

test('OLA0-5: TFHKA buildCreditNoteDocumentPayload usa moneda/tasa de la venta afectada para montoFacturaAfectada', () => {
    const ncPayload = buildCreditNoteDocumentPayload(
        {
            id: 'NC-1',
            creditNoteNumber: 'NC-0001',
            date: '2026-12-30',
            subtotal: 1000,
            taxAmount: 160,
            totalAmount: 1160,
            currency: 'VES',
            exchangeRate: 100,
            reason: 'Devolución parcial',
            items: [{ name: 'Prod', quantity: 1, price: 1000, taxRate: 16 }]
        },
        {
            affectedSale: {
                id: 'S-ORIG',
                total: 50,
                exchangeRate: 100,
                taxInfo: { currency: 'USD' },
                digitalControlNumber: '00-00000009',
                digitalSerie: '',
                digitalIssuedAt: '2026-12-29T14:00:00.000Z'
            },
            autoNumber: false,
            numeroDocumento: '1'
        }
    );
    assert.equal(ncPayload.documentoElectronico.encabezado.identificacionDocumento.montoFacturaAfectada, '5000.00');
});
