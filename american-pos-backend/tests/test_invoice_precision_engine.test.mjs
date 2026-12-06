import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const {
    INVOICE_EXTRACTION_SCHEMA,
    parseAndNormalizeExtraction,
    reconcileInvoiceExtraction,
    buildAuditFeedbackPrompt,
    selectBetterExtraction
} = require('../services/ai/invoiceReconciler');
const {
    analyzeInvoicePDF
} = require('../services/ai/aiVisionAndInvoice');
const {
    getInvoicePrecisionModels,
    toInteractionContentParts,
    createGeminiClient
} = require('../services/ai/geminiClientAdapter');

test('Motor de Escaneo de Facturas de Alta Precisión (Capas 1, 2 y 3)', async (t) => {
    await t.test('1. getInvoicePrecisionModels prioriza gemini-4-hydrogen en extract y gemini-4-argon/neon en audit', () => {
        const extractModels = getInvoicePrecisionModels({ stage: 'extract' });
        assert.equal(extractModels[0], 'gemini-4-hydrogen');
        assert.ok(extractModels.includes('gemini-4-argon'));
        assert.equal(new Set(extractModels).size, extractModels.length);

        const auditModels = getInvoicePrecisionModels({ stage: 'audit' });
        assert.equal(auditModels[0], 'gemini-4-argon');
        assert.ok(auditModels.includes('gemini-4-neon'));
        assert.ok(!auditModels.some((m) => /gemini-(?:1\.5|2\.0|2\.5)-/.test(m)));
    });

    await t.test('2. toInteractionContentParts propaga resolution solo cuando se especifica', () => {
        const withRes = toInteractionContentParts([
            'Lee factura',
            { inlineData: { data: 'QUJD', mimeType: 'image/jpeg', resolution: 'ultra_high' } }
        ]);
        assert.deepEqual(withRes, [
            { type: 'text', text: 'Lee factura' },
            { type: 'image', data: 'QUJD', mime_type: 'image/jpeg', resolution: 'ultra_high' }
        ]);

        const withoutRes = toInteractionContentParts([
            { inlineData: { data: 'QUJD', mimeType: 'application/pdf' } }
        ]);
        assert.deepEqual(withoutRes, [
            { type: 'document', data: 'QUJD', mime_type: 'application/pdf' }
        ]);
    });

    await t.test('3. Auto-detección de precios con IVA incluido (caso real tipo exceso +11-16%)', () => {
        // Simula una factura como COMERCIAL TINITO BARCELONA:
        // Exento = 88694.66, Gravado CON IVA incluido = 324566.46 -> Suma filas = 413261.12 == docTotal!
        // Sin corrección, sumar 16% encima produce ~465191.75 (+51930.63 de descuadre).
        const raw = {
            documentType: 'INVOICE',
            currency: 'BS',
            hasDocTax: true,
            pricesIncludeTax: false, // incluso si la IA no marcó la bandera, el reconciliador lo prueba matemáticamente
            docExemptTotal: 88694.66,
            docTaxableBase: 279798.67,
            docTaxAmount: 44767.79,
            docTotal: 413261.12,
            items: [
                {
                    externalName: 'CAFE EXENTO 100G (E)',
                    purchasedQuantity: 10,
                    price: 8869.466,
                    lineSubtotalPrinted: 88694.66,
                    taxMarkerPrinted: '(E)',
                    suggestedQuantity: 1,
                    isExempt: true,
                    taxRate: 0,
                    taxStatus: 'exento'
                },
                {
                    externalName: 'SAMBA FRESA 16X20 32 GR',
                    purchasedQuantity: 2,
                    price: 162283.23, // incluye IVA 16%
                    lineSubtotalPrinted: 324566.46,
                    taxMarkerPrinted: '(G)',
                    suggestedQuantity: 20,
                    isExempt: false,
                    taxRate: 16,
                    taxStatus: 'gravable'
                }
            ]
        };

        const normalized = parseAndNormalizeExtraction(raw);
        const reconciled = reconcileInvoiceExtraction(normalized, { passes: 1, modelUsed: 'gemini-4-hydrogen' });

        assert.equal(reconciled.auditSummary.status, 'auto_corrected');
        assert.equal(reconciled.auditSummary.isWithinTolerance, true);
        assert.ok(Math.abs(reconciled.auditSummary.diffAmount) <= 0.1, `diffAmount esperado <= 0.1, obtenido ${reconciled.auditSummary.diffAmount}`);
        assert.ok(reconciled.auditSummary.autoAdjustments.some((a) => a.includes('IVA incluido')));
        assert.equal(reconciled.needsAuditPass, false);
    });

    await t.test('4. Auditoría horizontal auto-corrige descuento de línea y subtotal leído como unitario', () => {
        const raw = {
            documentType: 'INVOICE',
            currency: 'USD',
            hasDocTax: false,
            docTotal: 49.00,
            items: [
                {
                    externalName: 'PRODUCTO CON DESCUENTO 10%',
                    purchasedQuantity: 2,
                    price: 10.00,
                    unitPricePrinted: 10.00,
                    discountPercent: 10,
                    lineSubtotalPrinted: 18.00,
                    suggestedQuantity: 1,
                    isExempt: true,
                    taxRate: 0,
                    taxStatus: 'exento'
                },
                {
                    externalName: 'PRODUCTO SUBTOTAL COMO UNITARIO',
                    purchasedQuantity: 3,
                    price: 31.00, // erróneamente tomó el subtotal
                    unitPricePrinted: 10.3333,
                    lineSubtotalPrinted: 31.00,
                    suggestedQuantity: 1,
                    isExempt: true,
                    taxRate: 0,
                    taxStatus: 'exento'
                }
            ]
        };

        const reconciled = reconcileInvoiceExtraction(parseAndNormalizeExtraction(raw), { passes: 1 });
        assert.equal(reconciled.items[0].price, 9);
        assert.equal(reconciled.items[0].auditStatus, 'auto_fixed');
        assert.equal(reconciled.items[1].price, 10.3333);
        assert.equal(reconciled.items[1].auditStatus, 'auto_fixed');
        assert.equal(reconciled.auditSummary.isWithinTolerance, true);
        assert.equal(reconciled.auditSummary.flaggedLineCount, 0);
    });

    await t.test('5. Cascada 2 pasadas escala automáticamente de gemini-4-hydrogen a gemini-4-argon cuando hay dígito/marca (E)/(G) mal leída y corrige', async () => {
        const calls = [];
        class MockGenAI {
            constructor() {
                this.interactions = {
                    create: async (params) => {
                        calls.push(params);
                        if (calls.length === 1) {
                            // Pase 1: lee un dígito mal en precio Y subtotal de línea 2 (800 x 2 = 1600 en lugar de 500 x 2 = 1000) -> descuadre vertical real de +696 Bs que requiere re-leer la imagen
                            return {
                                output_text: JSON.stringify({
                                    documentType: 'INVOICE',
                                    currency: 'BS',
                                    hasDocTax: true,
                                    exchangeRateOnInvoice: 928.5454,
                                    docExemptTotal: 1000,
                                    docTaxableBase: 1000,
                                    docTaxAmount: 160,
                                    docTotal: 2160,
                                    items: [
                                        { externalName: 'ARROZ 1KG (E)', purchasedQuantity: 1, price: 1000, lineSubtotalPrinted: 1000, taxMarkerPrinted: '(E)', suggestedQuantity: 1, isExempt: true, taxRate: 0, taxStatus: 'exento' },
                                        { externalName: 'GALLETA 1X12 (G)', purchasedQuantity: 2, price: 800, lineSubtotalPrinted: 1600, taxMarkerPrinted: '(G)', suggestedQuantity: 12, isExempt: false, taxRate: 16, taxStatus: 'gravable' }
                                    ]
                                })
                            };
                        }
                        // Pase 2 (auditoría): corrige dígito leído -> price=500, subtotal=1000 -> total 2160 exacto!
                        return {
                            output_text: JSON.stringify({
                                documentType: 'INVOICE',
                                currency: 'BS',
                                hasDocTax: true,
                                exchangeRateOnInvoice: 928.5454,
                                docExemptTotal: 1000,
                                docTaxableBase: 1000,
                                docTaxAmount: 160,
                                docTotal: 2160,
                                items: [
                                    { externalName: 'ARROZ 1KG (E)', purchasedQuantity: 1, price: 1000, unitPricePrinted: 1000, lineSubtotalPrinted: 1000, taxMarkerPrinted: '(E)', suggestedQuantity: 1, isExempt: true, taxRate: 0, taxStatus: 'exento' },
                                    { externalName: 'GALLETA 1X12 (G)', purchasedQuantity: 2, price: 500, unitPricePrinted: 500, lineSubtotalPrinted: 1000, taxMarkerPrinted: '(G)', suggestedQuantity: 12, isExempt: false, taxRate: 16, taxStatus: 'gravable' }
                                ]
                            })
                        };
                    }
                };
            }
        }

        const mockAiService = {
            initialized: true,
            genAI: createGeminiClient('fake-key', { GoogleGenAIClass: MockGenAI })
        };

        // Simula 2 buffers JPEG (multi-foto) + texto vectorial
        const fakeJpeg1 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
        const fakeJpeg2 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x11]);
        const res = await analyzeInvoicePDF(mockAiService, [fakeJpeg1, fakeJpeg2], {
            extractedText: 'FACTURA SENIAT NRO 00171740 ARROZ 1KG 1000.00 GALLETA 1X12 2 x 500.00 TOTAL 2160.00'
        });

        assert.equal(calls.length, 2, 'Debe haber ejecutado Pase 1 y escalado automáticamente a Pase 2');
        assert.equal(calls[0].model, 'gemini-4-hydrogen');
        assert.equal(calls[0].generation_config.thinking_level, 'low');
        assert.deepEqual(calls[0].response_format.schema, INVOICE_EXTRACTION_SCHEMA);
        // Verificar resolución de imágenes y multi-foto en ambos pases
        const pass1Images = calls[0].input.filter((p) => p.type === 'image');
        assert.equal(pass1Images.length, 2);
        assert.equal(pass1Images[0].resolution, 'high');
        assert.ok(calls[0].input[0].text.includes('TEXTO VECTORIAL EXACTO'));
        assert.ok(calls[0].input[0].text.includes('DOCUMENTO MULTI-IMAGEN'));

        assert.equal(calls[1].model, 'gemini-4-argon');
        assert.equal(calls[1].generation_config.thinking_level, 'high');
        const pass2Images = calls[1].input.filter((p) => p.type === 'image');
        assert.equal(pass2Images[0].resolution, 'ultra_high');
        assert.ok(calls[1].input[0].text.includes('AUDITORÍA CONTABLE DE SEGUNDA PASADA'));

        assert.equal(res.auditSummary.passes, 2);
        assert.equal(res.auditSummary.modelUsed, 'gemini-4-argon');
        assert.equal(res.auditSummary.isWithinTolerance, true);
        assert.equal(res.auditSummary.diffAmount, 0);
        assert.equal(res.auditSummary.pageCount, 2);
        assert.equal(res.auditSummary.usedVectorText, true);
        assert.equal(res.items[1].price, 500);
    });

    await t.test('6. selectBetterExtraction nunca degrada Pase 1 si Pase 2 devuelve peor cuadre', () => {
        const p1 = reconcileInvoiceExtraction(parseAndNormalizeExtraction({
            documentType: 'INVOICE',
            currency: 'USD',
            hasDocTax: false,
            docTotal: 100,
            items: [{ externalName: 'ITEM A', purchasedQuantity: 1, price: 98, suggestedQuantity: 1, isExempt: true, taxRate: 0, taxStatus: 'exento' }]
        }), { passes: 1, modelUsed: 'gemini-4-hydrogen' });

        const p2 = reconcileInvoiceExtraction(parseAndNormalizeExtraction({
            documentType: 'INVOICE',
            currency: 'USD',
            hasDocTax: false,
            docTotal: 100,
            items: [{ externalName: 'ITEM A', purchasedQuantity: 1, price: 60, suggestedQuantity: 1, isExempt: true, taxRate: 0, taxStatus: 'exento' }]
        }), { passes: 2, modelUsed: 'gemini-4-argon' });

        const chosen = selectBetterExtraction(p1, p2);
        assert.equal(chosen.items[0].price, 98);
        assert.equal(chosen.auditSummary.improvedBySecondPass, false);
        assert.ok(buildAuditFeedbackPrompt(p1).includes('AUDITORÍA CONTABLE'));
    });

    await t.test('7. Cuando Pase 1 ya cuadra exacto, NO ejecuta Pase 2 (cero costo/latencia extra)', async () => {
        let callCount = 0;
        class MockGenAI {
            constructor() {
                this.interactions = {
                    create: async () => {
                        callCount++;
                        return {
                            output_text: JSON.stringify({
                                documentType: 'INVOICE',
                                currency: 'USD',
                                hasDocTax: true,
                                docExemptTotal: 10,
                                docTaxableBase: 100,
                                docTaxAmount: 16,
                                docTotal: 126,
                                items: [
                                    { externalName: 'HARINA (E)', purchasedQuantity: 2, price: 5, unitPricePrinted: 5, lineSubtotalPrinted: 10, taxMarkerPrinted: '(E)', suggestedQuantity: 1, isExempt: true, taxRate: 0, taxStatus: 'exento' },
                                    { externalName: 'REFRESCO (G)', purchasedQuantity: 5, price: 20, unitPricePrinted: 20, lineSubtotalPrinted: 100, taxMarkerPrinted: '(G)', suggestedQuantity: 1, isExempt: false, taxRate: 16, taxStatus: 'gravable' }
                                ]
                            })
                        };
                    }
                };
            }
        }

        const mockAiService = {
            initialized: true,
            genAI: createGeminiClient('fake-key', { GoogleGenAIClass: MockGenAI })
        };

        const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
        const res = await analyzeInvoicePDF(mockAiService, fakePng);
        assert.equal(callCount, 1);
        assert.equal(res.auditSummary.status, 'verified');
        assert.equal(res.auditSummary.passes, 1);
        assert.equal(res.auditSummary.diffAmount, 0);
    });
});
