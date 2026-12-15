const precision = require('../../utils/precision');

function roundVal(num, decimals = 6) {
    const n = Number(num);
    if (!Number.isFinite(n)) return 0;
    const factor = Math.pow(10, decimals);
    return Math.round((n + Number.EPSILON) * factor) / factor;
}

function parseSmartNumber(rawVal) {
    if (rawVal === null || rawVal === undefined || rawVal === '') return 0;
    if (typeof rawVal === 'number') return Number.isFinite(rawVal) ? rawVal : 0;
    return precision.parseNumericInput(
        String(rawVal)
            .replace(/^[\$BsUuSsDdVvEe\.\s]+/, '')
            .replace(/[\$BsUuSsDdVvEe\s%]+$/, '')
    );
}

function parseOptionalNumber(rawVal) {
    if (rawVal === null || rawVal === undefined || rawVal === '') return null;
    const parsed = parseSmartNumber(rawVal);
    return Number.isFinite(parsed) ? parsed : null;
}

/**
 * JSON Schema compatible con Interactions API (TextResponseFormat_2.schema).
 * Los campos opcionales se omiten de `required` para máxima compatibilidad sin errores 400.
 */
const INVOICE_EXTRACTION_SCHEMA = {
    type: 'object',
    properties: {
        documentType: { type: 'string', enum: ['INVOICE', 'CATALOG'] },
        supplierName: { type: 'string' },
        supplierRif: { type: 'string' },
        referenceNumber: { type: 'string' },
        currency: { type: 'string', enum: ['BS', 'USD', 'EUR', 'COP'] },
        date: { type: 'string' },
        exchangeRateOnInvoice: { type: 'number' },
        hasDocTax: { type: 'boolean' },
        pricesIncludeTax: { type: 'boolean' },
        docExemptTotal: { type: 'number' },
        docTaxableBase: { type: 'number' },
        docDiscountTotal: { type: 'number' },
        docSubtotal: { type: 'number' },
        docTaxAmount: { type: 'number' },
        docTotal: { type: 'number' },
        items: {
            type: 'array',
            items: {
                type: 'object',
                properties: {
                    externalName: { type: 'string' },
                    barcode: { type: 'string' },
                    supplierCode: { type: 'string' },
                    unit: { type: 'string' },
                    purchasedQuantity: { type: 'number' },
                    price: { type: 'number' },
                    unitPricePrinted: { type: 'number' },
                    discountPercent: { type: 'number' },
                    discountAmount: { type: 'number' },
                    lineSubtotalPrinted: { type: 'number' },
                    taxMarkerPrinted: { type: 'string' },
                    suggestedQuantity: { type: 'integer' },
                    isExempt: { type: 'boolean' },
                    taxRate: { type: 'number' },
                    taxStatus: { type: 'string', enum: ['exento', 'gravable'] }
                },
                required: ['externalName', 'purchasedQuantity', 'price', 'suggestedQuantity', 'isExempt', 'taxRate', 'taxStatus']
            }
        }
    },
    required: ['documentType', 'currency', 'hasDocTax', 'items']
};

/**
 * Normaliza la fecha extraída a YYYY-MM-DD cuando sea válida.
 */
function normalizeInvoiceDate(rawDate) {
    if (!rawDate || typeof rawDate !== 'string') return null;
    const cleanDate = rawDate.trim();
    const sepMatch = cleanDate.match(/^(\d{1,4})[\/\-](\d{1,2})[\/\-](\d{1,4})$/);
    if (!sepMatch) return cleanDate || null;
    if (sepMatch[1].length === 4) {
        return `${sepMatch[1]}-${sepMatch[2].padStart(2, '0')}-${sepMatch[3].padStart(2, '0')}`;
    }
    if (sepMatch[3].length === 4) {
        return `${sepMatch[3]}-${sepMatch[2].padStart(2, '0')}-${sepMatch[1].padStart(2, '0')}`;
    }
    return cleanDate;
}

/**
 * Parsea la respuesta JSON cruda de Gemini y construye la estructura base normalizada de factura/catálogo.
 */
function parseAndNormalizeExtraction(parsed, options = {}) {
    const defaultCurrency = String(options.defaultCurrency || 'BS').toUpperCase();
    const defaultTaxRate = (Number(options.defaultTaxRate) > 0 && Number(options.defaultTaxRate) <= 30)
        ? Number(options.defaultTaxRate)
        : 16;
    let detectedCurrency = ['USD', 'EUR', 'COP', 'BS'].includes(defaultCurrency) ? defaultCurrency : 'BS';
    let detectedDate = null;
    let rawList = [];
    let rateOnInvoice = null;
    let documentType = 'INVOICE';
    let supplierName = null;
    let supplierRif = null;
    let referenceNumber = null;
    let docExemptTotal = null;
    let docTaxableBase = null;
    let docDiscountTotal = null;
    let docSubtotal = null;
    let docTaxAmount = null;
    let docTotal = null;
    let pricesIncludeTax = false;

    if (Array.isArray(parsed)) {
        rawList = parsed;
    } else if (parsed && typeof parsed === 'object') {
        const rawCurr = String(parsed.currency || defaultCurrency || 'BS').toUpperCase().trim();
        if (rawCurr.includes('EUR') || rawCurr.includes('EURO') || rawCurr === '€') {
            detectedCurrency = 'EUR';
        } else if (rawCurr.includes('COP') || rawCurr.includes('PESO')) {
            detectedCurrency = 'COP';
        } else if (rawCurr.includes('USD') || rawCurr.includes('DOLAR') || rawCurr === '$') {
            detectedCurrency = 'USD';
        } else {
            detectedCurrency = 'BS';
        }
        detectedDate = normalizeInvoiceDate(parsed.date || parsed.invoiceDate || null);
        rawList = Array.isArray(parsed.items) ? parsed.items : [];
        documentType = String(parsed.documentType || '').toUpperCase() === 'CATALOG' ? 'CATALOG' : 'INVOICE';
        supplierName = parsed.supplierName ? String(parsed.supplierName).trim() : null;
        supplierRif = parsed.supplierRif ? String(parsed.supplierRif).trim() : null;
        referenceNumber = parsed.referenceNumber ? String(parsed.referenceNumber).trim() : null;
        pricesIncludeTax = parsed.pricesIncludeTax === true;

        const parsedRate = parseSmartNumber(parsed.exchangeRateOnInvoice);
        if (parsedRate > 0) rateOnInvoice = parsedRate;

        const pEx = parseOptionalNumber(parsed.docExemptTotal);
        const pBase = parseOptionalNumber(parsed.docTaxableBase);
        const pDisc = parseOptionalNumber(parsed.docDiscountTotal);
        const pSub = parseOptionalNumber(parsed.docSubtotal);
        const pTax = parseOptionalNumber(parsed.docTaxAmount);
        const pTot = parseOptionalNumber(parsed.docTotal);

        if (pEx !== null && pEx >= 0) docExemptTotal = pEx;
        if (pBase !== null && pBase >= 0) docTaxableBase = pBase;
        if (pDisc !== null && pDisc > 0) docDiscountTotal = pDisc;
        if (pSub !== null && pSub > 0) docSubtotal = pSub;
        if (pTax !== null && pTax >= 0) docTaxAmount = pTax;
        if (pTot !== null && pTot > 0) docTotal = pTot;

        if (docSubtotal === null && (docExemptTotal !== null || docTaxableBase !== null)) {
            const sumSub = (docExemptTotal || 0) + (docTaxableBase || 0);
            if (sumSub > 0) docSubtotal = roundVal(sumSub, 2);
        }
    }

    const hasDocTax = parsed?.hasDocTax !== false;

    const formattedItems = rawList
        .map((item) => {
            if (!item || typeof item !== 'object') return null;
            const rawPrice = parseSmartNumber(item.price ?? item.unitPricePrinted ?? item.cost ?? 0);
            const unitPricePrinted = parseOptionalNumber(item.unitPricePrinted);
            const lineSubtotalPrinted = parseOptionalNumber(item.lineSubtotalPrinted);
            const discountPercent = parseOptionalNumber(item.discountPercent);
            const discountAmount = parseOptionalNumber(item.discountAmount);
            const taxMarkerPrinted = item.taxMarkerPrinted ? String(item.taxMarkerPrinted).trim().toUpperCase().substring(0, 24) : '';
            const nameStr = String(item.externalName || item.name || '').trim();

            if (!nameStr || rawPrice <= 0) return null;

            if (/^(sub[\s\-]?total|total\s*(general|factura|a\s*pagar|bs|usd|exento|gravado)?|monto\s*iva|i\.?v\.?a\.?\s*16%?|base\s*imponible|igtf\b|descuento\s*general)/i.test(nameStr)) {
                return null;
            }

            const markerForcesExempt = /\(E\)|\bEXENTO\b|^E$|^0%?$/i.test(taxMarkerPrinted);
            const markerForcesTaxed = /\(G\)|\bGRAV|^G$|16%/i.test(taxMarkerPrinted);

            let isExempt = !hasDocTax
                || item.isExempt === true
                || item.taxStatus === 'exento'
                || Number(item.taxRate) === 0
                || /\(E\)|\bEXENTO\b/i.test(nameStr);

            if (hasDocTax) {
                if (markerForcesExempt) isExempt = true;
                else if (markerForcesTaxed && !/\(E\)|\bEXENTO\b/i.test(nameStr)) isExempt = false;
            }

            const rawPurchasedQty = parseSmartNumber(item.purchasedQuantity ?? item.quantityBultos ?? (documentType === 'CATALOG' ? 0 : 1));
            const purchasedQuantity = documentType === 'CATALOG' ? 0 : Math.max(0, rawPurchasedQty);
            let suggestedQty = Math.max(1, parseInt(item.suggestedQuantity || item.unitsPerBulk || 1, 10) || 1);

            const looksLikeDimension = /\b\d+(?:\.\d+|\/\d+)?\s*[xX]\s*\d+(?:\.\d+|\/\d+)?\s*(?:"|pulg|plg|mm|cm|m|ft|pie)\b/i.test(nameStr);
            const explicitPackMatch =
                (!looksLikeDimension && nameStr.match(/\b1\s*[xX]\s*(\d{2,4})\b/)) ||
                nameStr.match(/\b(\d{2,4})\s*UNI(?:D|DADES)?\b/i) ||
                nameStr.match(/\b(?:CAJA|CJA|BULTO|BULT|PAQ|PAQUETE|DISPLAY|DISP|TIRA)\s*(?:DE\s*|X\s*)?(\d{1,4})\b/i) ||
                nameStr.match(/\b(?:ROLLO|RLO)\s*(?:DE\s*|X\s*)?(\d{2,4})\s*(?:M|MT|MTS|METROS?)?\b/i);
            if (explicitPackMatch && explicitPackMatch[1]) {
                const packUnits = parseInt(explicitPackMatch[1], 10);
                if (packUnits > 1 && packUnits <= 2000) {
                    suggestedQty = packUnits;
                }
            } else if (/\bMILLAR\b/i.test(nameStr) && suggestedQty === 1) {
                suggestedQty = 1000;
            } else if (/\bCIENTO\b/i.test(nameStr) && suggestedQty === 1) {
                suggestedQty = 100;
            } else if (/\bDOCENA\b/i.test(nameStr) && suggestedQty === 1) {
                suggestedQty = 12;
            } else if (documentType === 'INVOICE') {
                const hasExplicitBulkWord = /\b(?:BULTO|BULT|CAJA|CJA|CJ|FARDO|FDO|DISPLAY|DISP|TIRA|ROLLO|RLO|SACO|SCO|PAQ|PAQUETE|DOCENA|CIENTO|MILLAR)\b/i.test(nameStr) || (!looksLikeDimension && /\b\d+\s*[xX]\s*\d+\b/.test(nameStr));
                const parenMatches = [...nameStr.matchAll(/\(\s*(\d{1,4})\s*\)/g)];
                const parenNumbers = parenMatches.map((m) => parseInt(m[1], 10)).filter((n) => n > 1);
                if (!hasExplicitBulkWord && (parenNumbers.includes(suggestedQty) || purchasedQuantity > 1)) {
                    suggestedQty = 1;
                }
            }

            const rawBarcode = item.barcode ? String(item.barcode).replace(/\s+/g, '').trim() : null;
            const validBarcode = (rawBarcode && /^\d{8,14}$/.test(rawBarcode)) ? rawBarcode : null;
            const rawSupplierCode = item.supplierCode || item.sku || (!validBarcode && rawBarcode && /^[A-Za-z0-9._-]{3,32}$/.test(rawBarcode) ? rawBarcode : null);
            const validSupplierCode = rawSupplierCode ? String(rawSupplierCode).trim().slice(0, 64) : null;
            const unitStr = item.unit ? String(item.unit).trim().toUpperCase().slice(0, 20) : null;

            const taxRate = isExempt ? 0 : (Number(item.taxRate) > 0 && Number(item.taxRate) <= 30 ? Number(item.taxRate) : defaultTaxRate);

            return {
                externalName: nameStr.substring(0, 120),
                barcode: validBarcode,
                supplierCode: validSupplierCode,
                sku: validSupplierCode,
                unit: unitStr,
                purchasedQuantity,
                price: Math.max(0, rawPrice),
                unitPricePrinted: unitPricePrinted !== null && unitPricePrinted > 0 ? unitPricePrinted : null,
                discountPercent: discountPercent !== null && discountPercent > 0 && discountPercent < 100 ? discountPercent : null,
                discountAmount: discountAmount !== null && discountAmount > 0 ? discountAmount : null,
                lineSubtotalPrinted: lineSubtotalPrinted !== null && lineSubtotalPrinted > 0 ? lineSubtotalPrinted : null,
                taxMarkerPrinted: taxMarkerPrinted || null,
                suggestedQuantity: suggestedQty,
                isExempt,
                taxRate,
                taxStatus: isExempt ? 'exento' : 'gravable',
                auditStatus: 'ok',
                auditNotes: []
            };
        })
        .filter(Boolean);

    const hasAnyPurchaseQty = formattedItems.some((i) => i.purchasedQuantity > 0);
    if (!hasAnyPurchaseQty && !docTotal) {
        documentType = 'CATALOG';
    }

    return {
        documentType,
        supplierName,
        supplierRif,
        referenceNumber,
        currency: detectedCurrency,
        invoiceDate: detectedDate,
        rateOnInvoice,
        hasDocTax,
        pricesIncludeTax,
        docExemptTotal,
        docTaxableBase,
        docDiscountTotal,
        docSubtotal,
        docTaxAmount,
        docTotal,
        items: formattedItems
    };
}

function computeVerticalTotals(items, documentType) {
    let calcExempt = 0;
    let calcTaxableBase = 0;
    let calcTax = 0;
    let sumPrintedSubtotals = 0;
    let countPrintedSubtotals = 0;

    for (const it of items) {
        const qty = documentType === 'INVOICE' ? Math.max(0, Number(it.purchasedQuantity || 0)) : 1;
        const lineBase = Number(it.price || 0) * qty;
        if (it.lineSubtotalPrinted && it.lineSubtotalPrinted > 0) {
            sumPrintedSubtotals += Number(it.lineSubtotalPrinted);
            countPrintedSubtotals++;
        }
        if (it.isExempt || Number(it.taxRate) === 0 || it.taxStatus === 'exento') {
            calcExempt += lineBase;
        } else {
            const ratePct = Number(it.taxRate) > 0 ? Number(it.taxRate) : 16;
            calcTaxableBase += lineBase;
            calcTax += lineBase * (ratePct / 100);
        }
    }

    const calcSubtotal = calcExempt + calcTaxableBase;
    const calcTotal = calcSubtotal + calcTax;

    return {
        calcExempt: roundVal(calcExempt, 2),
        calcTaxableBase: roundVal(calcTaxableBase, 2),
        calcSubtotal: roundVal(calcSubtotal, 2),
        calcTax: roundVal(calcTax, 2),
        calcTotal: roundVal(calcTotal, 2),
        sumPrintedSubtotals: roundVal(sumPrintedSubtotals, 2),
        countPrintedSubtotals
    };
}

/**
 * Reconciliador Contable Determinista:
 * 1) Audita cada renglón horizontalmente (Cant x Precio - Descuento vs Subtotal impreso).
 * 2) Audita verticalmente Exento, Base Gravada, IVA y Total vs el pie impreso.
 * 3) Auto-corrige de forma estricta y auditable patrones deterministas (descuentos de línea,
 *    precios con IVA incluido, descuento global en pie, subtotal confundido con unitario).
 */
function reconcileInvoiceExtraction(normalized, meta = {}) {
    const items = (normalized.items || []).map((it) => ({
        ...it,
        auditStatus: it.auditStatus || 'ok',
        auditNotes: Array.isArray(it.auditNotes) ? [...it.auditNotes] : []
    }));

    const {
        documentType,
        hasDocTax,
        pricesIncludeTax,
        docExemptTotal,
        docTaxableBase,
        docDiscountTotal,
        docSubtotal,
        docTaxAmount,
        docTotal
    } = normalized;

    const autoAdjustments = [];
    const candidateSubtotalAsUnitIndices = [];

    // 1. Auditoría horizontal fila por fila
    if (documentType === 'INVOICE') {
        for (let idx = 0; idx < items.length; idx++) {
            const it = items[idx];
            const qty = Number(it.purchasedQuantity || 0);
            const price = Number(it.price || 0);
            const printedSub = Number(it.lineSubtotalPrinted || 0);

            if (qty <= 0 || printedSub <= 0) continue;

            const tol = Math.max(0.08, printedSub * 0.008);
            const expected = qty * price;
            const diff = Math.abs(expected - printedSub);

            if (diff <= tol) {
                continue;
            }

            // Caso A: Descuento explícito de línea no restado aún de `price`
            let fixedByDiscount = false;
            if (it.discountAmount && it.discountAmount > 0) {
                const netLine = expected - it.discountAmount;
                if (netLine > 0 && Math.abs(netLine - printedSub) <= tol) {
                    it.price = roundVal(printedSub / qty, 6);
                    it.auditStatus = 'auto_fixed';
                    it.auditNotes.push(`Ajustado con descuento de línea (-${roundVal(it.discountAmount, 2)})`);
                    fixedByDiscount = true;
                }
            }
            if (!fixedByDiscount && it.discountPercent && it.discountPercent > 0) {
                const netLine = expected * (1 - it.discountPercent / 100);
                if (netLine > 0 && Math.abs(netLine - printedSub) <= tol) {
                    it.price = roundVal(printedSub / qty, 6);
                    it.auditStatus = 'auto_fixed';
                    it.auditNotes.push(`Ajustado con descuento de línea (${it.discountPercent}%)`);
                    fixedByDiscount = true;
                }
            }
            if (fixedByDiscount) continue;

            // Caso B: `price` tomó el total del renglón en lugar del precio unitario (cuando Cant > 1)
            if (qty > 1 && Math.abs(price - printedSub) <= tol) {
                const printedUnit = Number(it.unitPricePrinted || 0);
                if (printedUnit > 0 && Math.abs(printedUnit * qty - printedSub) <= tol) {
                    it.price = roundVal(printedUnit, 6);
                    it.auditStatus = 'auto_fixed';
                    it.auditNotes.push('Corregido: se usó el precio unitario en vez del subtotal del renglón');
                    continue;
                }
                candidateSubtotalAsUnitIndices.push(idx);
                it.auditStatus = 'review';
                it.auditNotes.push(`Cant (${qty}) × Costo (${roundVal(price, 2)}) ≠ Subtotal impreso (${roundVal(printedSub, 2)})`);
                continue;
            }

            // Caso C: El subtotal impreso de la línea incluye IVA 16%, pero `price` ya está en base neta
            const ratePct = it.isExempt ? 0 : (Number(it.taxRate) > 0 ? Number(it.taxRate) : 16);
            if (!it.isExempt && ratePct > 0) {
                const expectedWithTax = expected * (1 + ratePct / 100);
                if (Math.abs(expectedWithTax - printedSub) <= Math.max(0.12, printedSub * 0.01)) {
                    continue;
                }
            }

            // Caso D: Descuadre horizontal real
            it.auditStatus = 'review';
            it.auditNotes.push(`Cant (${qty}) × Costo (${roundVal(price, 2)}) ≠ Subtotal impreso (${roundVal(printedSub, 2)})`);
        }
    }

    let totals = computeVerticalTotals(items, documentType);

    // 2. Resolución masiva verificada verticalmente cuando `price == lineSubtotalPrinted` en filas con qty > 1
    if (documentType === 'INVOICE' && docTotal > 0 && candidateSubtotalAsUnitIndices.length > 0) {
        const beforeErrPct = Math.abs(totals.calcTotal - docTotal) / docTotal;
        if (beforeErrPct > 0.03) {
            const simulated = items.map((it, idx) => (
                candidateSubtotalAsUnitIndices.includes(idx)
                    ? { ...it, price: roundVal(it.lineSubtotalPrinted / it.purchasedQuantity, 6) }
                    : it
            ));
            const simTotals = computeVerticalTotals(simulated, documentType);
            const afterErrPct = Math.abs(simTotals.calcTotal - docTotal) / docTotal;
            if (afterErrPct <= 0.015 && afterErrPct < beforeErrPct * 0.4) {
                for (const idx of candidateSubtotalAsUnitIndices) {
                    items[idx].price = roundVal(items[idx].lineSubtotalPrinted / items[idx].purchasedQuantity, 6);
                    items[idx].auditStatus = 'auto_fixed';
                    items[idx].auditNotes = ['Corregido automáticamente: el precio leído correspondía al total del renglón (÷ Cant)'];
                }
                autoAdjustments.push(`Se dividió el subtotal de ${candidateSubtotalAsUnitIndices.length} renglón(es) entre su cantidad comprada para cuadrar con el total de factura.`);
                totals = computeVerticalTotals(items, documentType);
            }
        }
    }

    // 3. Auto-detección estricta de "Precios de la tabla con IVA incluido"
    if (documentType === 'INVOICE' && hasDocTax && docTotal > 0 && totals.calcTax > 0) {
        const excessOverDoc = totals.calcTotal - docTotal;
        if (excessOverDoc > Math.max(1, docTotal * 0.02)) {
            const subtotalCloseToDocTotal = Math.abs(totals.calcSubtotal - docTotal) <= Math.max(1.5, docTotal * 0.015);
            if (subtotalCloseToDocTotal) {
                // Si dividimos los precios gravados por (1 + taxRate/100), la nueva suma (exento + base + IVA) será exactamente `calcSubtotal` (≈ docTotal)
                let simulatedTax = 0;
                for (const it of items) {
                    if (!it.isExempt && Number(it.taxRate) > 0) {
                        const qty = Math.max(0, Number(it.purchasedQuantity || 0));
                        const rateMult = 1 + (Number(it.taxRate) / 100);
                        const netLine = (Number(it.price || 0) / rateMult) * qty;
                        simulatedTax += netLine * (Number(it.taxRate) / 100);
                    }
                }
                const taxConsistent = pricesIncludeTax
                    || docTaxAmount === null
                    || docTaxAmount === 0
                    || Math.abs(simulatedTax - docTaxAmount) <= Math.max(2, docTotal * 0.03);

                if (taxConsistent) {
                    let adjustedLines = 0;
                    for (const it of items) {
                        if (!it.isExempt && Number(it.taxRate) > 0) {
                            const rateMult = 1 + (Number(it.taxRate) / 100);
                            it.price = roundVal(Number(it.price || 0) / rateMult, 6);
                            if (it.auditStatus === 'ok') {
                                it.auditStatus = 'auto_fixed';
                            }
                            it.auditNotes.push(`Precio neto extraído (÷ ${rateMult.toFixed(2)}) por venir con IVA incluido`);
                            adjustedLines++;
                        }
                    }
                    autoAdjustments.push(`Detectados precios con IVA incluido en ${adjustedLines} renglones gravados: se extrajo la base neta antes de IVA para cuadrar con el Total Factura.`);
                    totals = computeVerticalTotals(items, documentType);
                }
            }
        }
    }

    // 4. Auto-aplicación verificada de descuento global en pie (`docDiscountTotal`)
    if (documentType === 'INVOICE' && docTotal > 0 && docDiscountTotal > 0 && totals.calcSubtotal > docDiscountTotal) {
        const beforeErrPct = Math.abs(totals.calcTotal - docTotal) / docTotal;
        if (beforeErrPct > 0.02) {
            const discountFactor = 1 - (docDiscountTotal / totals.calcSubtotal);
            if (discountFactor > 0.5 && discountFactor < 1) {
                const simulated = items.map((it) => ({ ...it, price: roundVal(it.price * discountFactor, 6) }));
                const simTotals = computeVerticalTotals(simulated, documentType);
                const afterErrPct = Math.abs(simTotals.calcTotal - docTotal) / docTotal;
                if (afterErrPct <= 0.01 && afterErrPct < beforeErrPct * 0.35) {
                    const pctLabel = roundVal((1 - discountFactor) * 100, 2);
                    for (const it of items) {
                        it.price = roundVal(it.price * discountFactor, 6);
                        if (it.auditStatus === 'ok') it.auditStatus = 'auto_fixed';
                        it.auditNotes.push(`Descuento global de factura aplicado (-${pctLabel}%)`);
                    }
                    autoAdjustments.push(`Se aplicó el descuento global impreso (-${pctLabel}%) a los costos unitarios para cuadrar con el total neto.`);
                    totals = computeVerticalTotals(items, documentType);
                }
            }
        }
    }

    const diffAmount = docTotal > 0 ? roundVal(totals.calcTotal - docTotal, 2) : null;
    const diffPercent = docTotal > 0 ? roundVal((Math.abs(totals.calcTotal - docTotal) / docTotal) * 100, 2) : null;
    const absTolerance = docTotal > 0 ? Math.max(0.5, docTotal * 0.005) : 0;
    const isWithinTolerance = docTotal > 0 ? Math.abs(diffAmount) <= absTolerance : true;

    const exemptDiff = (docExemptTotal !== null && docExemptTotal >= 0)
        ? roundVal(totals.calcExempt - docExemptTotal, 2)
        : null;
    const taxableBaseDiff = (docTaxableBase !== null && docTaxableBase >= 0)
        ? roundVal(totals.calcTaxableBase - docTaxableBase, 2)
        : null;
    const taxDiff = (docTaxAmount !== null && docTaxAmount >= 0)
        ? roundVal(totals.calcTax - docTaxAmount, 2)
        : null;

    const flaggedLineCount = items.filter((it) => it.auditStatus === 'review').length;
    const autoFixedLineCount = items.filter((it) => it.auditStatus === 'auto_fixed').length;

    const issues = [];
    if (documentType === 'INVOICE' && docTotal > 0 && !isWithinTolerance) {
        issues.push(`Diferencia vertical vs Total Factura: ${diffAmount > 0 ? '+' : ''}${diffAmount.toFixed(2)} (${diffPercent}%)`);
    }
    if (documentType === 'INVOICE' && exemptDiff !== null && Math.abs(exemptDiff) > Math.max(1, (docTotal || 100) * 0.01)) {
        issues.push(`Exento calculado (${totals.calcExempt.toFixed(2)}) ≠ Exento impreso (${docExemptTotal.toFixed(2)})`);
    }
    if (documentType === 'INVOICE' && taxableBaseDiff !== null && Math.abs(taxableBaseDiff) > Math.max(1, (docTotal || 100) * 0.01)) {
        issues.push(`Base gravada calculada (${totals.calcTaxableBase.toFixed(2)}) ≠ Base impresa (${docTaxableBase.toFixed(2)})`);
    }
    if (documentType === 'INVOICE' && taxDiff !== null && Math.abs(taxDiff) > Math.max(1, (docTotal || 100) * 0.01)) {
        issues.push(`IVA calculado (${totals.calcTax.toFixed(2)}) ≠ IVA impreso (${docTaxAmount.toFixed(2)})`);
    }
    if (flaggedLineCount > 0) {
        issues.push(`${flaggedLineCount} renglón(es) con descuadre entre Cantidad × Precio y Subtotal impreso`);
    }

    const needsAuditPass = documentType === 'INVOICE' && (
        items.length === 0
        || flaggedLineCount > 0
        || (docTotal > 0 && !isWithinTolerance)
        || (taxDiff !== null && docTotal > 0 && Math.abs(taxDiff) > Math.max(1.5, docTotal * 0.015))
    );

    let status = 'verified';
    if (documentType === 'INVOICE' && (flaggedLineCount > 0 || (docTotal > 0 && !isWithinTolerance))) {
        status = 'needs_review';
    } else if (autoAdjustments.length > 0 || autoFixedLineCount > 0 || (meta.passes && meta.passes > 1)) {
        status = 'auto_corrected';
    }

    const auditSummary = {
        status,
        passes: meta.passes || 1,
        modelUsed: meta.modelUsed || null,
        usedVectorText: Boolean(meta.usedVectorText),
        pageCount: meta.pageCount || 1,
        isWithinTolerance,
        docExemptTotal,
        docTaxableBase,
        docDiscountTotal,
        docSubtotal,
        docTaxAmount,
        docTotal,
        calculatedExempt: totals.calcExempt,
        calculatedTaxableBase: totals.calcTaxableBase,
        calculatedSubtotal: totals.calcSubtotal,
        calculatedTax: totals.calcTax,
        calculatedTotal: totals.calcTotal,
        diffAmount,
        diffPercent,
        exemptDiff,
        taxableBaseDiff,
        taxDiff,
        flaggedLineCount,
        autoFixedLineCount,
        autoAdjustments,
        issues
    };

    return {
        ...normalized,
        items,
        totals,
        needsAuditPass,
        auditSummary
    };
}

/**
 * Construye las instrucciones quirúrgicas de auditoría para la 2.ª pasada frontier
 * indicando el descuadre exacto y qué renglones deben re-verificarse contra la imagen.
 */
function buildAuditFeedbackPrompt(reconciled) {
    const a = reconciled.auditSummary;
    const currencyLabel = reconciled.currency === 'BS' ? 'Bs.' : 'USD';
    const flaggedRows = (reconciled.items || [])
        .map((it, i) => ({ idx: i + 1, ...it }))
        .filter((it) => it.auditStatus === 'review')
        .slice(0, 15);

    const lines = [
        `AUDITORÍA CONTABLE DE SEGUNDA PASADA (CORRECCIÓN DE DESCUADRES):`,
        `Una lectura previa extrajo ${reconciled.items.length} renglones pero NO CUADRA matemáticamente con el pie de la factura.`,
        `Diagnóstico detectado:`
    ];

    if (a.docTotal > 0) {
        lines.push(`- Total impreso en factura: ${currencyLabel} ${a.docTotal.toFixed(2)} | Total calculado en lectura previa: ${currencyLabel} ${a.calculatedTotal.toFixed(2)} (Diferencia: ${a.diffAmount > 0 ? '+' : ''}${a.diffAmount.toFixed(2)}, ${a.diffPercent}%).`);
    }
    if (a.docExemptTotal !== null) {
        lines.push(`- Exento impreso: ${currencyLabel} ${a.docExemptTotal.toFixed(2)} vs Calculado: ${currencyLabel} ${a.calculatedExempt.toFixed(2)}.`);
    }
    if (a.docTaxableBase !== null) {
        lines.push(`- Base gravada impresa: ${currencyLabel} ${a.docTaxableBase.toFixed(2)} vs Calculada: ${currencyLabel} ${a.calculatedTaxableBase.toFixed(2)}.`);
    }
    if (a.docTaxAmount !== null) {
        lines.push(`- IVA impreso: ${currencyLabel} ${a.docTaxAmount.toFixed(2)} vs Calculado: ${currencyLabel} ${a.calculatedTax.toFixed(2)}.`);
    }
    if (flaggedRows.length > 0) {
        lines.push(`- Renglones con inconsistencia horizontal (Cant × Precio ≠ Subtotal):`);
        for (const r of flaggedRows) {
            lines.push(`  • Fila #${r.idx} "${r.externalName}": qty=${r.purchasedQuantity}, price=${r.price}, lineSubtotalPrinted=${r.lineSubtotalPrinted} (${r.auditNotes.join('; ')})`);
        }
    }

    lines.push(
        `INSTRUCCIONES DE AUDITORÍA ESTRICTA:`,
        `1. Re-lee la factura COMPLETA renglón por renglón directamente desde la imagen/PDF (no omitas ninguna fila ni inventes valores).`,
        `2. Verifica especialmente: (a) si faltó algún renglón o se duplicó una línea, (b) si alguna fila tiene marca "(E)" (Exento 0%) y se leyó como "(G)" (16%) o viceversa, (c) si algún precio unitario ya incluye IVA ("pricesIncludeTax": true) o tiene descuento por línea/global, (d) si algún dígito (3/8, 5/6, coma/punto) o cantidad fue desplazado de columna.`,
        `3. Asegúrate de llenar "lineSubtotalPrinted", "unitPricePrinted", "taxMarkerPrinted", "docExemptTotal", "docTaxableBase", "docTaxAmount" y "docTotal" con los números exactos impresos en el documento.`,
        `Lectura previa (solo referencia para detectar qué corriges):`,
        JSON.stringify({
            currency: reconciled.currency,
            docExemptTotal: reconciled.docExemptTotal,
            docTaxableBase: reconciled.docTaxableBase,
            docTaxAmount: reconciled.docTaxAmount,
            docTotal: reconciled.docTotal,
            items: (reconciled.items || []).map((it) => ({
                externalName: it.externalName,
                purchasedQuantity: it.purchasedQuantity,
                price: it.price,
                lineSubtotalPrinted: it.lineSubtotalPrinted,
                taxMarkerPrinted: it.taxMarkerPrinted,
                isExempt: it.isExempt
            }))
        })
    );

    return lines.join('\n');
}

/**
 * Puntúa objetivamente la calidad contable de una extracción (menor puntuación = mejor).
 */
function scoreExtractionQuality(reconciled) {
    if (!reconciled || !Array.isArray(reconciled.items) || reconciled.items.length === 0) {
        return Number.POSITIVE_INFINITY;
    }
    const a = reconciled.auditSummary || {};
    let penalty = 0;

    if (a.docTotal > 0 && a.diffPercent !== null) {
        penalty += a.diffPercent * 4;
    } else if (reconciled.documentType === 'INVOICE') {
        penalty += 15;
    }

    if (a.docTaxAmount !== null && a.docTotal > 0 && a.taxDiff !== null) {
        penalty += (Math.abs(a.taxDiff) / a.docTotal) * 100 * 2;
    }
    if (a.docExemptTotal !== null && a.docTotal > 0 && a.exemptDiff !== null) {
        penalty += (Math.abs(a.exemptDiff) / a.docTotal) * 100 * 1.5;
    }

    penalty += (a.flaggedLineCount || 0) * 3.5;

    return roundVal(penalty, 4);
}

/**
 * Compara Pase 1 vs Pase 2 y elige estrictamente el resultado con mejor cuadre contable,
 * evitando que una segunda pasada pueda empeorar una extracción ya aceptable.
 */
function selectBetterExtraction(pass1, pass2) {
    if (!pass2 || !Array.isArray(pass2.items) || pass2.items.length === 0) {
        return pass1;
    }
    if (!pass1 || !Array.isArray(pass1.items) || pass1.items.length === 0) {
        return pass2;
    }

    let score1 = scoreExtractionQuality(pass1);
    let score2 = scoreExtractionQuality(pass2);

    // Penalizar pérdida abrupta de renglones salvo que el total ahora cuadre significativamente mejor
    if (pass2.items.length < pass1.items.length * 0.7 && !(pass2.auditSummary?.isWithinTolerance && !pass1.auditSummary?.isWithinTolerance)) {
        score2 += 20;
    }

    if (score2 <= score1) {
        return {
            ...pass2,
            auditSummary: {
                ...pass2.auditSummary,
                passes: 2,
                improvedBySecondPass: score2 < score1
            }
        };
    }

    return {
        ...pass1,
        auditSummary: {
            ...pass1.auditSummary,
            passes: 2,
            improvedBySecondPass: false
        }
    };
}

module.exports = {
    INVOICE_EXTRACTION_SCHEMA,
    parseSmartNumber,
    parseAndNormalizeExtraction,
    reconcileInvoiceExtraction,
    buildAuditFeedbackPrompt,
    scoreExtractionQuality,
    selectBetterExtraction
};
