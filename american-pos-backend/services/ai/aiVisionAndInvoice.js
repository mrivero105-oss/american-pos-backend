const { Supplier } = require('../../database/models');
const BCVRateService = require('../BCVRateService');
const precision = require('../../utils/precision');
const {
    INVOICE_EXTRACTION_SCHEMA,
    parseAndNormalizeExtraction,
    reconcileInvoiceExtraction,
    buildAuditFeedbackPrompt,
    selectBetterExtraction
} = require('./invoiceReconciler');

function parseSmartInvoiceNumber(rawVal) {
    if (rawVal === null || rawVal === undefined) return 0;
    if (typeof rawVal === 'number') return (isNaN(rawVal) || !isFinite(rawVal)) ? 0 : rawVal;
    return precision.parseNumericInput(
        String(rawVal)
            .replace(/^[\$BsUuSsDdVvEe\.\s]+/, '')
            .replace(/[\$BsUuSsDdVvEe\s%]+$/, '')
    );
}

function detectMimeType(buffer, defaultMime = 'application/pdf') {
    const hex = buffer.slice(0, 4).toString('hex').toLowerCase();
    const ascii = buffer.slice(0, 4).toString('ascii');
    if (hex.startsWith('ffd8ff')) return 'image/jpeg';
    if (hex.startsWith('89504e47')) return 'image/png';
    if (ascii.startsWith('RIFF')) return 'image/webp';
    if (buffer.slice(0, 4).toString('binary') === '%PDF') return 'application/pdf';
    return defaultMime;
}

async function generateProductImagePrompt(aiService, productName, category = 'General') {
    if (!aiService.initialized) aiService.init();
    if (!aiService.initialized) return `A professional product photo of ${productName}, 16k resolution, 6D`;

    try {
        const prompt = `
ERES: Un director creativo experto en fotografía publicitaria futurista e hiper-avanzada.
TAREA: Genera un PROMPT EN INGLÉS para un generador de imágenes de IA.
PRODUCTO: ${productName}
CATEGORÍA: ${category}

REGLAS DEL PROMPT (EN INGLÉS):
1. Describe el producto de forma absurdamente realista, casi palpable.
2. Fondo blanco o de estudio minimalista, iluminación cinematográfica, hyper-detailed, ultra-photorealistic, 16k resolution, 6D visual depth, impossible extreme details, octane render, unreal engine 5, ray tracing.
3. Si es comida, que se vea fresca y provocativa. Si es un artículo de limpieza o medicamento, que se vea impecable, profesional y con la caja brillante.
4. RESPONDE ÚNICAMENTE CON EL TEXTO DEL PROMPT EN INGLÉS, sin explicaciones ni comillas.

PROMPT:
`;
        const result = await aiService.model.generateContent(prompt);
        return result.response.text().trim();
    } catch (error) {
        console.error('[ISAAC AI] Error generando prompt de imagen:', error.message);
        return `Professional product photography of ${productName}, white background, high resolution`;
    }
}

async function generateProductSearchQuery(aiService, productName) {
    if (!productName || typeof productName !== 'string') return '';
    const clean = productName.replace(/lata|roja|azul|verde|paquete|caja|\b\d+(g|gr|kg|ml|l|oz)\b/gi, '').trim();
    if (!aiService.initialized) return clean || productName;
    try {
        const prompt = `Extrae el nombre de la marca y modelo del producto para buscar su fotografía comercial de empaque sobre fondo blanco en tiendas online.
            Producto: "${productName}"
            Responde ÚNICAMENTE con la marca y modelo principal del producto, sin añadir explicaciones.`;

        const result = await aiService.model.generateContent(prompt);
        const query = result.response.text().trim().replace(/"/g, '');
        return query || clean || productName;
    } catch (_error) {
        return clean || productName;
    }
}

async function generateBarcodeSearchQuery(aiService, productName, category = '') {
    try {
        const prompt = `Genera un query de búsqueda corto y preciso para encontrar el CÓDIGO DE BARRAS (EAN-13 o UPC) del siguiente producto: "${productName}" ${category ? `de la categoría ${category}` : ''}.
Solo responde con el query de búsqueda, por ejemplo: "Atun Margarita 170g EAN-13 barcode" o "Harina PAN 1kg UPC code". No añadas explicaciones.`;

        const result = await aiService.model.generateContent(prompt);
        const response = await result.response;
        const query = response.text().trim().replace(/"/g, '');
        console.log(`[ISAAC AI] Query de código de barras generado: ${query}`);
        return query;
    } catch (error) {
        console.error('[ISAAC AI] Error al generar query de código de barras:', error.message);
        return `${productName} barcode EAN-13`;
    }
}

async function estimateBarcode(aiService, productName, imageData = null) {
    try {
        const prompt = `Estás ayudando a un sistema de Punto de Venta (POS) en Venezuela. 
Tu objetivo es proporcionar ÚNICAMENTE un número de código de barras (13 dígitos EAN o 12 dígitos UPC) altamente probable y oficial para este producto: "${productName}".

REGLAS ESTRICTAS:
1. Si el producto es genérico venezolano (hecho en Venezuela), el prefijo EAN suele ser 759. 
2. Si es un producto farmacéutico importado de India, suele tener prefijo 890. Si es de China, 690-699. Colombia 770.
3. Si el usuario te envía una imagen, analízala exhaustivamente. Busca textos del laboratorio, país de origen, banderitas, marcas y, si logras VER los números del código de barras, DEVUELVE ESOS NÚMEROS EXACTAMENTE.
4. Si no puedes ver el código en la imagen o no hay imagen, utiliza tu base de datos global de supermercado/farmacia para darnos el GTIN/EAN más real que exista para esa presentación exacta.
5. NO INVENTES números aleatorios sin sentido. Si un genérico tiene varios laboratorios, escoge el más común del mercado latinoamericano.
6. RESPONDE SOLAMENTE CON LOS NÚMEROS (ej: 7591002700010). SIN LETRAS, SIN SÍMBOLOS, SIN EXPLICACIÓN.
Si definitivamente consideras imposible dar un código real o probable, responde "NULL".`;

        const contents = [prompt];
        if (imageData && imageData.mimeType && imageData.data) {
            contents.push({
                inlineData: {
                    data: imageData.data,
                    mimeType: imageData.mimeType
                }
            });
        }

        const result = await aiService.model.generateContent(contents);
        const response = await result.response;
        const text = response.text().trim();

        const match = text.match(/\d{8,14}/);
        if (match) {
            console.log(`[ISAAC AI] Código de barras estimado/leído por IA (Visual+Texto): ${match[0]}`);
            return match[0];
        }
        console.log(`[ISAAC AI] Text no contenía un código válido. Raw: ${text}`);
        return null;
    } catch (error) {
        console.error('[ISAAC AI] Error en estimación de código multimodal:', error.message);
        return null;
    }
}

function parseJsonResponseText(rawText) {
    const cleanJson = String(rawText || '').replace(/```json\s*/gi, '').replace(/```/g, '').trim();
    try {
        return JSON.parse(cleanJson);
    } catch (jsonErr) {
        const objMatch = cleanJson.match(/\{[\s\S]*\}/);
        if (!objMatch) throw jsonErr;
        return JSON.parse(objMatch[0]);
    }
}

function buildMediaParts(buffers, resolution = 'high') {
    return buffers.map((buf) => {
        const mime = detectMimeType(buf, 'application/pdf');
        const effectiveResolution = (resolution === 'ultra_high' && !mime.startsWith('image/')) ? 'high' : resolution;
        return {
            inlineData: {
                data: buf.toString('base64'),
                mimeType: mime,
                resolution: effectiveResolution
            }
        };
    });
}

async function runStructuredInvoiceCall(aiService, { models, contents, generationConfig, label = 'Pass 1' }) {
    let lastErr = null;

    for (const modelName of models) {
        try {
            const result = await aiService.genAI.generateContent({
                model: modelName,
                contents,
                generationConfig
            });
            if (result && result.response) {
                const parsed = parseJsonResponseText(result.response.text());
                console.log(`[ISAAC AI] ${label} completado con modelo: ${modelName}`);
                return { parsed, modelUsed: modelName };
            }
        } catch (err) {
            const msg = String(err?.message || err || '');
            // Si el backend rechaza el schema complejo (400 INVALID_ARGUMENT), reintentar ese mismo modelo con JSON mode estándar
            if (generationConfig?.responseSchema && /400|INVALID_ARGUMENT|schema/i.test(msg)) {
                try {
                    const relaxedConfig = { ...generationConfig };
                    delete relaxedConfig.responseSchema;
                    const fallbackRes = await aiService.genAI.generateContent({
                        model: modelName,
                        contents,
                        generationConfig: relaxedConfig
                    });
                    if (fallbackRes && fallbackRes.response) {
                        const parsed = parseJsonResponseText(fallbackRes.response.text());
                        console.log(`[ISAAC AI] ${label} completado (JSON relajado) con modelo: ${modelName}`);
                        return { parsed, modelUsed: modelName };
                    }
                } catch (retryErr) {
                    lastErr = retryErr;
                    console.warn(`[ISAAC AI] ${label} falló en ${modelName} (JSON relajado): ${retryErr.message}`);
                    continue;
                }
            }
            lastErr = err;
            console.warn(`[ISAAC AI] ${label} falló en modelo ${modelName}: ${msg}`);
        }
    }

    throw lastErr || new Error('No se pudo conectar con los modelos de IA.');
}

async function analyzeInvoicePDF(aiService, bufferOrBuffers, options = {}) {
    if (!aiService.initialized) aiService.init();
    if (!aiService.initialized) {
        throw new Error('El archivo requiere procesamiento multimodal/OCR. Configura GOOGLE_API_KEY en las variables del sistema para habilitar la visión por IA.');
    }

    const buffers = (Array.isArray(bufferOrBuffers) ? bufferOrBuffers : [bufferOrBuffers]).filter((b) => Buffer.isBuffer(b) && b.length > 0);
    if (buffers.length === 0) {
        throw new Error('No se recibió contenido válido del documento para analizar.');
    }

    const highPrecision = Boolean(options.highPrecision);
    const rawVectorText = typeof options.extractedText === 'string' ? options.extractedText.trim() : '';
    const vectorTextAnchor = rawVectorText.length >= 60 ? rawVectorText.slice(0, 28000) : '';
    const isMultiPage = buffers.length > 1;

    try {
        const primaryMime = detectMimeType(buffers[0], 'application/pdf');
        const totalBytes = buffers.reduce((acc, b) => acc + b.length, 0);
        console.log(`[ISAAC AI] Procesando factura/catálogo alta precisión (${primaryMime}, ${buffers.length} pág/img, ${totalBytes} bytes, textoVectorial=${Boolean(vectorTextAnchor)}, highPrecision=${highPrecision})...`);

        const multiPageNote = isMultiPage
            ? `\nDOCUMENTO MULTI-IMAGEN (${buffers.length} imágenes/tramos consecutivos de UNA SOLA FACTURA):\n- Las imágenes están en orden de arriba hacia abajo (pueden compartir 1 a 3 líneas repetidas en los bordes de solapamiento).\n- Combina todos los productos en una única lista ordenada y NO dupliques los renglones que aparezcan repetidos entre el final de una imagen y el inicio de la siguiente.\n`
            : '';

        const vectorTextNote = vectorTextAnchor
            ? `\nTEXTO VECTORIAL EXACTO EXTRAÍDO DEL PDF (referencia exacta de dígitos, códigos y montos; usa la imagen del PDF para alinear columnas y marcas (E)/(G)):\n"""\n${vectorTextAnchor}\n"""\n`
            : '';

        const prompt = `Analiza detenidamente este documento fiscal o comercial venezolano/internacional (Factura física SENIAT, Ticket de Impresora Fiscal, NOTA DE ENTREGA, Guía de Despacho o Catálogo / Lista de Precios).
Extrae con precisión contable absoluta:
1. "documentType": "INVOICE" si es una compra/recepción con cantidades despachadas o facturadas (Factura, Ticket Fiscal, Nota de Entrega, Guía), o "CATALOG" si es únicamente una lista de precios / catálogo comercial sin cantidades compradas.
2. "supplierName": Razón social o nombre comercial del proveedor emisor (omitir si no aparece).
3. "supplierRif": RIF del proveedor emisor ej. "J-12345678-9" (omitir si no aparece).
4. "referenceNumber": Número de Factura, Nota de Entrega o Control ej. "00044831" (omitir si no aparece).
5. "date": Fecha de emisión del documento en formato YYYY-MM-DD.
6. "currency": Moneda de los precios de la tabla ("BS" para Bolívares / VES, o "USD" para Dólares).
7. "exchangeRateOnInvoice": Si el documento tiene impresa una Tasa de Cambio (ej: "TASA BCV Bs 875,6505"), extrae ese número decimal puro.
8. "hasDocTax": true si el documento tiene desglose de IVA fiscal; false si es nota de entrega / guía / catálogo sin IVA.
9. "pricesIncludeTax": true ÚNICAMENTE si los precios unitarios/subtotales de las filas ya traen el IVA incluido adentro (de modo que la suma de las filas iguala al Total Final); false si los precios de la tabla son base imponible antes de IVA.
10. Totales impresos al pie del documento en la misma moneda "currency" (omitir si es catálogo sin totales):
    - "docExemptTotal": Monto total EXENTO impreso al pie (si aparece).
    - "docTaxableBase": Monto BASE IMPONIBLE / GRAVADO impreso al pie (si aparece).
    - "docDiscountTotal": Descuento general global impreso al pie (si existe y > 0).
    - "docSubtotal": Subtotal antes de IVA (exento + base imponible).
    - "docTaxAmount": Monto total de IVA impreso al pie.
    - "docTotal": Monto Total General a pagar impreso en la factura (sin IGTF salvo que sea parte del total).
11. "items": Lista completa de TODOS los renglones de productos (NUNCA incluyas filas de SUBTOTAL, IVA, IGTF, DESCUENTO GENERAL ni TOTAL como productos).

REGLAS CRÍTICAS DE PRECISIÓN MATEMÁTICA PARA CADA RENGLÓN:
A. COLUMNAS NUMÉRICAS DE VERIFICACIÓN POR FILA:
   - "purchasedQuantity": Cantidad facturada en el renglón (ej: 3 cajas, 5 bultos, 12 unidades; 0 si es "CATALOG"). En tickets fiscales SENIAT donde aparece "2x Bs 8.432,51" encima del producto, "purchasedQuantity" es 2 y "price" es 8432.51 (NUNCA el total 16865.02). Si NO hay línea "Nx" encima, es 1.
   - "unitPricePrinted": Precio unitario EXACTO tal como aparece impreso en la columna de precio unitario.
   - "discountPercent" / "discountAmount": Si el renglón tiene columna de descuento (% o monto), extráelo.
   - "lineSubtotalPrinted": Monto TOTAL impreso al final del renglón (columna Total / Importe / Monto de la fila). Este número es CRÍTICO para auditoría matemática.
   - "price": Precio unitario NETO BASE ANTES DE IVA de 1 solo empaque/unidad facturada (después de descuento de línea: lineSubtotalPrinted / purchasedQuantity si es base sin IVA).
   - "taxMarkerPrinted": Etiqueta fiscal literal impresa en el renglón si existe (ej: "(E)", "(G)", "16%", "0%", "EX").

B. UNIDADES DENTRO DEL EMPAQUE ("suggestedQuantity"):
   - ¡REGLA CRÍTICA EN FACTURAS Y TICKETS FISCALES VENEZOLANOS!:
     En distribuidoras venezolanas, el nombre suele terminar con un número entre paréntesis como "(30)", "(60)", "(36)", "(24)", "(20)", "(16)", "(12)", "(8)" antes de (E) o (G). Ese "(N)" es referencia del bulto maestro de fábrica, pero la factura cobra por unidad individual -> "suggestedQuantity" DEBE SER 1.
   - SOLO coloca un número mayor a 1 en "suggestedQuantity" cuando el artículo facturado sea explícitamente un multipack/display tipo "1X100", "16X20", "1X40", "24UNI", "DISPLAY 18U" (en "BUZZY CROC 1X40 (20)" -> 40, ignorando el "(20)"; en "PIN POP 24UNI(16)" -> 24).

C. RÉGIMEN DE IVA ("isExempt", "taxRate", "taxStatus"):
   - Si "hasDocTax" es false: todos llevan "isExempt": true, "taxRate": 0, "taxStatus": "exento".
   - Si "hasDocTax" es true:
     * Renglones marcados con "(E)", "EXENTO" o 0%: "isExempt": true, "taxRate": 0, "taxStatus": "exento".
     * Renglones marcados con "(G)", "16%" o gravados: "isExempt": false, "taxRate": 16, "taxStatus": "gravable".
   - ¡REGLA DE ORO!: "price" debe ser SIEMPRE el costo unitario BASE ANTES DE IVA (sin sumar 16% encima).${multiPageNote}${vectorTextNote}

Responde ÚNICAMENTE con un objeto JSON válido (números con punto decimal, sin separadores de miles).`;

        const { getInvoicePrecisionModels } = require('./geminiClientAdapter');

        // PASE 1: Extracción estructurada de alta fidelidad (gemini-4-hydrogen por defecto, o frontier directo si highPrecision)
        const pass1Models = getInvoicePrecisionModels({ stage: highPrecision ? 'audit' : 'extract' });
        const pass1Media = buildMediaParts(buffers, highPrecision ? 'ultra_high' : 'high');
        const pass1Call = await runStructuredInvoiceCall(aiService, {
            models: pass1Models,
            contents: [prompt, ...pass1Media],
            generationConfig: {
                responseMimeType: 'application/json',
                responseSchema: INVOICE_EXTRACTION_SCHEMA,
                thinkingLevel: highPrecision ? 'high' : 'low'
            },
            label: highPrecision ? 'Extracción Alta Precisión (Pase 1)' : 'Extracción Factura (Pase 1)'
        });

        const pass1Normalized = parseAndNormalizeExtraction(pass1Call.parsed);
        let finalReconciled = reconcileInvoiceExtraction(pass1Normalized, {
            passes: 1,
            modelUsed: pass1Call.modelUsed,
            usedVectorText: Boolean(vectorTextAnchor),
            pageCount: buffers.length
        });

        // PASE 2 AUTOMÁTICO (Cascada Inteligente): solo si hay descuadre contable (>0.5%) o renglones inconsistentes
        if (finalReconciled.needsAuditPass) {
            console.log(`[ISAAC AI] ⚠️ Descuadre detectado en Pase 1 (${finalReconciled.auditSummary.issues.join(' | ')}). Iniciando Pase 2 de auditoría contable con modelo frontier...`);
            try {
                const auditModels = getInvoicePrecisionModels({ stage: 'audit' });
                const auditMedia = buildMediaParts(buffers, 'ultra_high');
                const auditFeedback = buildAuditFeedbackPrompt(finalReconciled);
                const auditPrompt = `${prompt}\n\n${auditFeedback}`;

                const pass2Call = await runStructuredInvoiceCall(aiService, {
                    models: auditModels,
                    contents: [auditPrompt, ...auditMedia],
                    generationConfig: {
                        responseMimeType: 'application/json',
                        responseSchema: INVOICE_EXTRACTION_SCHEMA,
                        thinkingLevel: 'high'
                    },
                    label: 'Auditoría Contable (Pase 2)'
                });

                const pass2Normalized = parseAndNormalizeExtraction(pass2Call.parsed);
                const pass2Reconciled = reconcileInvoiceExtraction(pass2Normalized, {
                    passes: 2,
                    modelUsed: pass2Call.modelUsed,
                    usedVectorText: Boolean(vectorTextAnchor),
                    pageCount: buffers.length
                });

                finalReconciled = selectBetterExtraction(finalReconciled, pass2Reconciled);
                console.log(`[ISAAC AI] ✅ Resultado post-auditoría (Pase 2): status=${finalReconciled.auditSummary.status}, model=${finalReconciled.auditSummary.modelUsed}, diff=${finalReconciled.auditSummary.diffAmount} (${finalReconciled.auditSummary.diffPercent}%), flagged=${finalReconciled.auditSummary.flaggedLineCount}`);
            } catch (auditErr) {
                console.warn(`[ISAAC AI] Aviso: Pase 2 de auditoría no completó (${auditErr.message}); conservando resultado reconciliado de Pase 1.`);
            }
        }

        let bcvRate = finalReconciled.rateOnInvoice;
        let bcvSource = finalReconciled.rateOnInvoice ? 'Factura' : null;

        if (!bcvRate && finalReconciled.currency === 'BS') {
            try {
                const bcvRes = await BCVRateService.getOfficialRate(finalReconciled.invoiceDate);
                if (bcvRes?.rate && bcvRes.rate > 0) {
                    bcvRate = Number(bcvRes.rate);
                    bcvSource = bcvRes.source;
                    console.log(`[ISAAC AI] ✅ Tasa oficial BCV de la fecha ${finalReconciled.invoiceDate || 'vigente'}: ${bcvRate} Bs/$ (Fuente: ${bcvSource})`);
                }
            } catch (rateErr) {
                console.warn(`[ISAAC AI] Aviso: No se pudo obtener tasa BCV para la fecha ${finalReconciled.invoiceDate}:`, rateErr.message);
            }
        } else if (bcvRate) {
            console.log(`[ISAAC AI] ✅ Tasa de cambio extraída directamente de la factura: ${bcvRate} Bs/$`);
        }

        return {
            documentType: finalReconciled.documentType,
            supplierName: finalReconciled.supplierName,
            supplierRif: finalReconciled.supplierRif,
            referenceNumber: finalReconciled.referenceNumber,
            currency: finalReconciled.currency,
            invoiceDate: finalReconciled.invoiceDate,
            exchangeRate: bcvRate,
            rateSource: bcvSource,
            docExemptTotal: finalReconciled.docExemptTotal,
            docTaxableBase: finalReconciled.docTaxableBase,
            docDiscountTotal: finalReconciled.docDiscountTotal,
            docSubtotal: finalReconciled.docSubtotal,
            docTaxAmount: finalReconciled.docTaxAmount,
            docTotal: finalReconciled.docTotal,
            auditSummary: finalReconciled.auditSummary,
            items: finalReconciled.items
        };
    } catch (error) {
        console.error('[ISAAC AI] Error analizando catálogo con IA:', error.message);
        throw new Error(`Error en motor de visión por IA: ${error.message}`);
    }
}

async function extractSupplierInvoiceMetadata(aiService, buffer, companyId = 'default') {
    if (!aiService.initialized) aiService.init();
    if (!aiService.initialized) {
        throw new Error('El servicio de reconocimiento de facturas no está configurado (Falta GOOGLE_API_KEY).');
    }

    try {
        const mime = detectMimeType(buffer, 'image/jpeg');
        const prompt = `Eres el Asistente Experto en Facturación, Cuentas por Pagar y Auditoría Fiscal de Isaac POS.
Analiza detenidamente este comprobante fiscal (Factura, Nota de Entrega, Ticket de Caja, Guía o Comprobante).
Extrae los siguientes datos clave con máxima fidelidad:

1. Razón Social o Nombre Comercial del Proveedor ("supplierName")
2. RIF o Identificación Fiscal del Proveedor ("supplierRif") (ej: J-412945874 o V-12345678)
3. Número de Factura o Número de Control ("referenceNumber") (ej: 00044831, FACT-1029, 00-1284)
4. Monto Total Final de la Factura ("totalAmount") (número decimal puro, ej: 302515.47)
5. Moneda del Documento ("currency") ("BS" para Bolívares o "USD" para Dólares)
6. Fecha de Emisión ("date") en formato YYYY-MM-DD (ej: si dice 14-08-2026, poner "2026-08-14")
7. Tasa de cambio reflejada en el documento si existe ("exchangeRateOnInvoice"), o null si no aparece
8. Concepto o resumen breve de productos ("concept") (ej: "Compra según factura de víveres y mercancía")

Responde ÚNICAMENTE con un objeto JSON válido con este formato:
{
  "supplierName": "DISTRIBUIDORA SOL DE UCHIRE C.A",
  "supplierRif": "J-412945874",
  "referenceNumber": "00044831",
  "totalAmount": 302515.47,
  "currency": "BS",
  "date": "2026-08-14",
  "exchangeRateOnInvoice": null,
  "concept": "Compra según factura fiscal"
}`;

        const contents = [
            prompt,
            {
                inlineData: {
                    data: buffer.toString('base64'),
                    mimeType: mime
                }
            }
        ];

        const { getCandidateModels } = require('./geminiClientAdapter');
        const modelsToTry = getCandidateModels({ vision: true });
        let rawText = '';
        for (const modelName of modelsToTry) {
            try {
                const result = await aiService.genAI.generateContent({
                    model: modelName,
                    contents
                });
                rawText = result.text || result.response.text();
                if (rawText) {
                    console.log(`[ISAAC AI] Metadata extraction successful with model: ${modelName}`);
                    break;
                }
            } catch (e) {
                console.warn(`[ISAAC AI] Model ${modelName} extraction warning:`, e.message);
            }
        }

        if (!rawText) {
            throw new Error('No se pudo obtener respuesta del motor de reconocimiento.');
        }

        const cleanJson = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();
        const extracted = JSON.parse(cleanJson);

        let matchedSupplier = null;
        if (extracted.supplierRif) {
            const cleanRif = extracted.supplierRif.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
            const allSuppliers = await Supplier.findAll({ where: { companyId } });
            matchedSupplier = allSuppliers.find((s) => {
                const sRif = (s.rif || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
                return sRif && cleanRif && (sRif.includes(cleanRif) || cleanRif.includes(sRif));
            });
        }

        if (!matchedSupplier && extracted.supplierName) {
            const cleanName = extracted.supplierName.toLowerCase().trim();
            const allSuppliers = await Supplier.findAll({ where: { companyId } });
            matchedSupplier = allSuppliers.find((s) => {
                const sName = (s.name || '').toLowerCase().trim();
                return sName && (sName.includes(cleanName) || cleanName.includes(sName));
            });
        }

        let bcvRate = Number(aiService.getSettings()?.exchangeRate) || 1;
        let bcvSource = 'Sistema';
        try {
            const bcvResult = await BCVRateService.getOfficialRate(extracted.date);
            if (bcvResult && bcvResult.rate > 0) {
                bcvRate = bcvResult.rate;
                bcvSource = bcvResult.source;
            }
        } catch (rateErr) {
            console.warn('[ISAAC AI] Fallback a tasa activa:', rateErr.message);
        }

        const appliedRate = extracted.exchangeRateOnInvoice && extracted.exchangeRateOnInvoice > 0
            ? Number(extracted.exchangeRateOnInvoice)
            : bcvRate;

        const rawAmount = parseFloat(extracted.totalAmount) || 0;
        const currency = (extracted.currency || 'USD').toUpperCase();

        let totalUsd = rawAmount;
        let totalVes = rawAmount * appliedRate;

        if (currency === 'BS') {
            totalUsd = appliedRate > 0 ? (rawAmount / appliedRate) : rawAmount;
            totalVes = rawAmount;
        }

        return {
            supplierName: extracted.supplierName || '',
            supplierRif: extracted.supplierRif || '',
            referenceNumber: extracted.referenceNumber || '',
            rawTotalAmount: rawAmount,
            currency,
            totalUsd: Number(totalUsd.toFixed(2)),
            totalVes: Number(totalVes.toFixed(2)),
            date: extracted.date || new Date().toISOString().split('T')[0],
            bcvRate: Number(bcvRate.toFixed(4)),
            appliedRate: Number(appliedRate.toFixed(4)),
            bcvSource,
            concept: extracted.concept || `Compra según factura ${extracted.referenceNumber || ''}`,
            matchedSupplierId: matchedSupplier ? matchedSupplier.id : null,
            matchedSupplierName: matchedSupplier ? matchedSupplier.name : null
        };
    } catch (err) {
        console.error('[ISAAC AI] Error extrayendo metadatos de factura:', err);
        throw err;
    }
}

async function reconcilePurchaseOrderWithInvoice(aiService, buffer, currentOrderItems = []) {
    if (!aiService.initialized) aiService.init();
    if (!aiService.initialized) {
        throw new Error('El servicio de Visión por IA no está configurado (Falta GOOGLE_API_KEY).');
    }

    try {
        const mime = detectMimeType(buffer, 'image/jpeg');
        const itemsContext = currentOrderItems.map((i) => ({
            productId: i.productId,
            name: i.name,
            barcode: i.barcode || '',
            quantityOrdered: i.quantityOrdered || i.quantity || 1,
            unitsPerBulk: i.unitsPerBulk || 1,
            bulkUnitName: i.bulkUnitName || 'Bulto'
        }));

        const prompt = `Eres el Auditor Fiscal y Gerente de Compras Inteligente de Isaac POS.
Analiza detenidamente esta FACTURA FÍSICA / NOTA DE ENTREGA / COMPROBANTE DE COMPRA de un proveedor.

TAREA CRÍTICA:
1. Extrae los datos fiscales generales:
   - "invoiceNumber": Número de Factura o Control (ej: "0151892", "00044831", etc.).
   - "invoiceDate": Fecha de emisión (YYYY-MM-DD).
   - "supplierName": Razón Social del proveedor.
   - "supplierRif": RIF del proveedor.
   - "bcvRate": Tasa oficial de cambio BCV indicada en el pie de la factura (número flotante, ej: 787.5196). Si no tiene, null.
   - "currency": Moneda de la tabla de precios ("BS" o "USD").
   - "hasTax": True si aplica IVA (ej: 16%), False si es 0%.
   - "taxRate": Porcentaje de IVA (ej: 16).
   - "subtotalBs": Base imponible en Bolívares.
   - "taxAmountBs": Monto del IVA en Bolívares.
   - "totalBs": Monto total de la factura en Bolívares (ej: 68325.16).
   - "totalUsd": Monto total de la factura en Dólares (si viene explícito en la factura, ej: 86.76; o calculado como totalBs / bcvRate).

2. Extrae todas las líneas de productos facturados en la tabla:
   - "code": Código del artículo (ej: "222", "223", "250", "92", "101", "1055").
   - "description": Nombre o descripción comercial (ej: "COCA COLA 2 LTS (6 UND)", "AGUA NEVADA PET-1.5 LTS (06 UNID)").
   - "quantityBultos": Cantidad de bultos/cajas facturados (ej: 3, 5, 1, 2, 1, 1).
   - "unitsPerBulk": Cantidad de unidades individuales que contiene cada bulto/paquete/caja (ej: 6, 12, 16, 24).
   - "totalUnits": quantityBultos * unitsPerBulk (ej: 3 * 6 = 18).
   - "pricePerBulk": Precio unitario por bulto/paquete en la tabla de la factura (sin IVA o con IVA según la tabla).
   - "isExempt": True si dice (E) o Exento, False si es gravable (ej: gaseosas/jugos llevan 16% de IVA).

3. CONCILIACIÓN CON LA LISTA DE PRODUCTOS DE LA ORDEN DEL SISTEMA:
Esta es la lista de productos que el usuario esperaba recibir en su orden:
${JSON.stringify(itemsContext, null, 2)}

Para CADA producto de la orden del sistema:
- Determina si APARECE en la factura física (por coincidencia de nombre o código).
- SI APARECE EN LA FACTURA (Llegó):
  - "isReceived": true
  - "receivedQuantity": Cantidad total de unidades que llegaron (totalUnits).
  - "unitsPerBulk": Cantidad de unidades por bulto según la factura (ej: 6, 16, 24).
  - "bulkCostUsd": Costo en DÓLARES por Bulto/Caja CON IVA INCLUIDO.
    * Si la factura está en Bolívares: (pricePerBulk * (isExempt ? 1 : 1 + (taxRate / 100))) / bcvRate
    * Si la factura está en Dólares: pricePerBulk * (isExempt ? 1 : 1 + (taxRate / 100))
  - "unitCostUsd": bulkCostUsd / unitsPerBulk (costo por unidad individual en USD).
- SI NO APARECE EN LA FACTURA (NO llegó / no fue despachado por el proveedor):
  - "isReceived": false
  - "receivedQuantity": 0
  - "reason": "No despachado por el proveedor en esta factura"

RESPONDE ESTRICTAMENTE EN FORMATO JSON (SIN TEXTO EXTRA):
{
  "invoiceNumber": "0151892",
  "invoiceDate": "2026-08-26",
  "supplierName": "GASEOSAS DE VENEZUELA, C.A.",
  "supplierRif": "J-40816407-8",
  "bcvRate": 787.5196,
  "currency": "BS",
  "hasTax": true,
  "taxRate": 16,
  "subtotalBs": 58901.00,
  "taxAmountBs": 9424.16,
  "totalBs": 68325.16,
  "totalUsd": 86.76,
  "matchedProducts": [
    {
      "productId": "id_del_producto",
      "matchedDescription": "COCA COLA 2 LTS (6 UND)",
      "isReceived": true,
      "quantityBultos": 3,
      "unitsPerBulk": 6,
      "receivedQuantity": 18,
      "bulkCostUsd": 8.01,
      "unitCostUsd": 1.335,
      "isExempt": false
    }
  ],
  "unmatchedProducts": [
    {
      "productId": "id_del_producto_que_no_llego",
      "isReceived": false,
      "receivedQuantity": 0,
      "reason": "No despachado en la factura"
    }
  ]
}`;

        const contents = [
            prompt,
            {
                inlineData: {
                    data: buffer.toString('base64'),
                    mimeType: mime
                }
            }
        ];

        const { getCandidateModels } = require('./geminiClientAdapter');
        const modelsToTry = getCandidateModels({ vision: true });
        let rawText = '';
        for (const modelName of modelsToTry) {
            try {
                const result = await aiService.genAI.generateContent({
                    model: modelName,
                    contents
                });
                rawText = result.text || result.response.text();
                if (rawText) {
                    console.log(`[ISAAC AI] Reconcile successfully completed with model: ${modelName}`);
                    break;
                }
            } catch (e) {
                console.warn(`[ISAAC AI] Reconcile model ${modelName} warning:`, e.message);
            }
        }

        let extracted = null;
        if (rawText) {
            try {
                const cleanJson = rawText.replace(/```json/gi, '').replace(/```/g, '').trim();
                extracted = JSON.parse(cleanJson);
            } catch (e) {
                console.warn('[ISAAC AI] Error parseando JSON de Gemini:', e.message);
            }
        }

        if (!extracted) {
            throw new Error('No fue posible extraer ni conciliar los datos de la factura con IA en este momento. Verifique la legibilidad del documento o su clave GEMINI_API_KEY e intente nuevamente.');
        }

        let appliedRate = extracted.bcvRate && extracted.bcvRate > 0 ? extracted.bcvRate : null;
        if (!appliedRate) {
            try {
                const bcvRes = await BCVRateService.getOfficialRate(extracted.invoiceDate);
                if (bcvRes?.rate > 0) appliedRate = bcvRes.rate;
            } catch (e) {
                console.warn('[ISAAC AI] Fallback a tasa local en conciliación:', e.message);
            }
        }
        if (!appliedRate) appliedRate = Number(aiService.getSettings()?.exchangeRate) || 1;

        const reconciledItems = currentOrderItems.map((originalItem) => {
            const matched = (extracted.matchedProducts || []).find((m) => String(m.productId) === String(originalItem.productId));
            const unmatched = (extracted.unmatchedProducts || []).find((u) => String(u.productId) === String(originalItem.productId));

            if (matched && matched.isReceived !== false) {
                const unitsPerBulk = Math.max(1, Number(matched.unitsPerBulk || originalItem.unitsPerBulk || 1));
                const rawBulkCost = Number(matched.bulkCostUsd || (matched.unitCostUsd * unitsPerBulk) || 0);
                const bulkCost = Number((isNaN(rawBulkCost) ? 0 : rawBulkCost).toFixed(2));
                const rawUnitCost = Number(matched.unitCostUsd || (bulkCost / unitsPerBulk) || 0);
                const unitCost = Number((isNaN(rawUnitCost) ? 0 : rawUnitCost).toFixed(2));
                const receivedQty = Number(matched.receivedQuantity || (matched.quantityBultos * unitsPerBulk) || originalItem.quantityOrdered || 1);

                const margin = Number(originalItem.margin || 30);
                let sellPrice = Number(originalItem.price || 0);
                if (unitCost > 0) {
                    sellPrice = Number((unitCost * (1 + margin / 100)).toFixed(2));
                }

                const itemIsExempt = matched.isExempt === true || !extracted.hasTax || Number(extracted.taxRate) === 0;
                const resolvedTaxStatus = itemIsExempt ? 'exento' : 'gravable';

                return {
                    ...originalItem,
                    isReceived: true,
                    receivedQuantity: receivedQty,
                    unitsPerBulk,
                    bulkCost,
                    cost: unitCost,
                    margin,
                    price: sellPrice,
                    matchedDescription: matched.matchedDescription || originalItem.name,
                    isExempt: itemIsExempt,
                    taxStatus: resolvedTaxStatus
                };
            }

            if (unmatched || (matched && matched.isReceived === false)) {
                return {
                    ...originalItem,
                    isReceived: false,
                    receivedQuantity: 0,
                    unreceivedReason: unmatched?.reason || 'No despachado en la factura'
                };
            }

            return {
                ...originalItem,
                isReceived: false,
                receivedQuantity: 0,
                unreceivedReason: 'No presente en la factura física'
            };
        });

        const matchedCount = reconciledItems.filter((i) => i.isReceived).length;
        const unreceivedCount = reconciledItems.filter((i) => !i.isReceived).length;

        return {
            success: true,
            invoiceNumber: extracted.invoiceNumber || '',
            invoiceDate: extracted.invoiceDate || '',
            supplierName: extracted.supplierName || '',
            supplierRif: extracted.supplierRif || '',
            bcvRate: Number(appliedRate.toFixed(4)),
            currency: extracted.currency || 'BS',
            hasTax: Boolean(extracted.hasTax),
            taxRate: Number(extracted.taxRate || 16),
            subtotalBs: Number((extracted.subtotalBs || 0).toFixed(2)),
            taxAmountBs: Number((extracted.taxAmountBs || 0).toFixed(2)),
            totalBs: Number((extracted.totalBs || 0).toFixed(2)),
            totalUsd: Number((extracted.totalUsd || 0).toFixed(2)),
            reconciledItems,
            matchedCount,
            unreceivedCount,
            summary: `Factura Nº ${extracted.invoiceNumber || 'S/N'} conciliada: ${matchedCount} productos confirmados con IVA (${extracted.taxRate || 16}%), ${unreceivedCount} desmarcados (no llegaron). Total: $${(extracted.totalUsd || 0).toFixed(2)} USD (Bs. ${(extracted.totalBs || 0).toLocaleString('es-VE')}).`
        };
    } catch (err) {
        console.error('[ISAAC AI] Error conciliando orden con factura:', err);
        throw err;
    }
}

module.exports = {
    parseSmartInvoiceNumber,
    generateProductImagePrompt,
    generateProductSearchQuery,
    generateBarcodeSearchQuery,
    estimateBarcode,
    analyzeInvoicePDF,
    extractSupplierInvoiceMetadata,
    reconcilePurchaseOrderWithInvoice
};
