/**
 * Generador PDF 1.4 vectorial puro (0 dependencias externas, ~4 KB) para tickets térmicos 80mm.
 * Produce un documento PDF nítido y universal compartible por WhatsApp / Android FileProvider
 * sin depender de jsPDF (300+ KB) ni html2canvas-pro (219 KB).
 */

function toWinAnsiAscii(text) {
  return String(text || '')
    .replace(/×/g, 'x')
    .replace(/[°º]/g, 'o')
    .replace(/²/g, '2')
    .replace(/³/g, '3')
    .replace(/½/g, '1/2')
    .replace(/¼/g, '1/4')
    .replace(/¾/g, '3/4')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[¡]/g, '!')
    .replace(/[¿]/g, '?')
    .replace(/[•]/g, '-')
    .replace(/[–—]/g, '-')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function padRow(left, right, cols = 38) {
  const l = String(left || '').trim();
  const r = String(right || '').trim();
  const maxLeft = Math.max(4, cols - r.length - 1);
  const clippedLeft = l.length > maxLeft ? l.slice(0, maxLeft) : l;
  const spaces = Math.max(1, cols - clippedLeft.length - r.length);
  return `${clippedLeft}${' '.repeat(spaces)}${r}`;
}

function centerText(text, cols = 38) {
  const s = String(text || '').trim().slice(0, cols);
  const pad = Math.max(0, Math.floor((cols - s.length) / 2));
  return `${' '.repeat(pad)}${s}`;
}

function utf8BytesToBase64(str) {
  if (typeof btoa === 'function') {
    return btoa(str);
  }
  if (typeof globalThis !== 'undefined' && typeof globalThis.Buffer !== 'undefined') {
    return globalThis.Buffer.from(str, 'binary').toString('base64');
  }
  return '';
}

export function buildThermalReceiptPdfLines(sale, businessInfo = {}, exchangeRate = 1) {
  const cols = 38;
  const hr = '-'.repeat(cols);
  const companyName = String(businessInfo?.name || (typeof localStorage !== 'undefined' ? localStorage.getItem('company_name') : '') || 'ISAAC POS').toUpperCase();
  const companyRif = String(businessInfo?.rif || (typeof localStorage !== 'undefined' ? localStorage.getItem('company_rif') : '') || '').trim();
  const companyPhone = String(businessInfo?.phone || '').trim();
  const isQuotation = String(sale?.documentType || '').toLowerCase() === 'cotizacion';
  const docLabel = sale?.documentType === 'nota_entrega'
    ? 'NOTA DE ENTREGA COMERCIAL'
    : isQuotation
      ? 'PRESUPUESTO / COTIZACION'
      : 'COMPROBANTE DE VENTA';
  const docNum = String(sale?.quotationNumber || sale?.invoiceNumber || sale?.code || 'TICKET');
  const dateStr = sale?.date
    ? new Date(sale.date).toLocaleString('es-VE', { dateStyle: 'short', timeStyle: 'short' })
    : new Date().toLocaleString('es-VE', { dateStyle: 'short', timeStyle: 'short' });
  const customerName = String(sale?.customerName || 'Consumidor Final');
  const customerDoc = String(sale?.customerDoc || sale?.customerDocument || '').trim();
  const projectName = String(sale?.projectName || '').trim();
  const validUntilStr = sale?.validUntil
    ? new Date(sale.validUntil).toLocaleDateString('es-VE')
    : '';
  const items = Array.isArray(sale?.items) ? sale.items : (Array.isArray(sale?.SaleItems) ? sale.SaleItems : []);
  const totalUSD = Number(sale?.totalUSD ?? sale?.total ?? 0);
  const rate = Number(sale?.exchangeRate || exchangeRate || 1);
  const effCurrencyMode = String(businessInfo?.currencyMode || sale?.currencyMode || '').toUpperCase();
  const isUsdOnly = effCurrencyMode === 'USD' || rate <= 1;
  const totalBS = isUsdOnly ? 0 : Number(sale?.totalBS ?? (totalUSD * rate));
  const taxUSD = Number(sale?.tax ?? sale?.taxUSD ?? 0);
  const discountUSD = Number(sale?.discount ?? 0);
  const igtfUSD = Number(sale?.igtf ?? sale?.igtfAmount ?? 0);
  const subtotalUSD = Number(sale?.subtotal ?? Math.max(0, totalUSD - taxUSD - igtfUSD + discountUSD));
  const method = String(sale?.method || sale?.paymentMethod || 'Efectivo');
  const refCode = String(sale?.paymentReference || sale?.reference || '').trim();
  const changeUSD = Number(sale?.changeUSD ?? sale?.changeAmount ?? 0);

  const lines = [];
  lines.push({ text: centerText(companyName.slice(0, 36), 36), bold: true, size: 9 });
  if (companyRif) lines.push({ text: centerText(`RIF: ${companyRif}`, cols), bold: false, size: 8 });
  if (companyPhone) lines.push({ text: centerText(`Tel: ${companyPhone}`, cols), bold: false, size: 8 });
  lines.push({ text: centerText(docLabel, cols), bold: true, size: 8.5 });
  lines.push({ text: hr, bold: false, size: 8 });
  lines.push({ text: padRow('Documento:', docNum, cols), bold: true, size: 8 });
  lines.push({ text: padRow('Fecha:', dateStr, cols), bold: false, size: 8 });
  if (isQuotation && validUntilStr) {
    lines.push({ text: padRow('Valido hasta:', validUntilStr, cols), bold: false, size: 8 });
  }
  lines.push({ text: padRow('Cliente:', customerName.slice(0, 24), cols), bold: false, size: 8 });
  if (customerDoc && customerDoc !== 'V-00000000') {
    lines.push({ text: padRow('CI / RIF:', customerDoc, cols), bold: false, size: 8 });
  }
  if (projectName) {
    lines.push({ text: padRow('Obra/Ref:', projectName.slice(0, 24), cols), bold: false, size: 8 });
  }
  lines.push({ text: hr, bold: false, size: 8 });
  lines.push({ text: padRow('CANT PRODUCTO', 'IMPORTE', cols), bold: true, size: 8 });

  for (const item of items) {
    const qty = Number(item?.quantity || 1);
    const name = String(item?.product?.name || item?.name || item?.productName || 'Producto').trim();
    const unitPrice = Number(item?.price ?? item?.product?.price ?? 0);
    const sub = Number(item?.finalSubtotal ?? item?.subtotal ?? (unitPrice * qty));
    const rawUnit = String(item?.stockUnit || item?.product?.stockUnit || '').trim().toLowerCase();
    const unitSuffix = rawUnit && !['un', 'und', 'unidad', 'unidades'].includes(rawUnit) ? rawUnit : '';
    const qtyNumStr = Number.isInteger(qty) ? String(qty) : parseFloat(qty.toFixed(3)).toString();
    const qtyStr = unitSuffix ? `${qtyNumStr}${unitSuffix}` : `${qtyNumStr}x`;
    lines.push({ text: padRow(`${qtyStr} ${name}`, `$${sub.toFixed(2)}`, cols), bold: false, size: 8 });
    if (isQuotation && unitPrice > 0) {
      lines.push({ text: `  P.Unit: $${unitPrice.toFixed(2)}${unitSuffix ? '/' + unitSuffix : ''}`, bold: false, size: 7.5 });
    }
  }

  lines.push({ text: hr, bold: false, size: 8 });
  lines.push({ text: padRow('SUBTOTAL:', `$${subtotalUSD.toFixed(2)}`, cols), bold: false, size: 8 });
  if (discountUSD > 0) {
    lines.push({ text: padRow('DESCUENTO:', `-$${discountUSD.toFixed(2)}`, cols), bold: false, size: 8 });
  }
  if (taxUSD > 0) {
    lines.push({ text: padRow('IMPUESTO:', `$${taxUSD.toFixed(2)}`, cols), bold: false, size: 8 });
  }
  if (igtfUSD > 0) {
    lines.push({ text: padRow('IGTF:', `$${igtfUSD.toFixed(2)}`, cols), bold: false, size: 8 });
  }
  lines.push({ text: padRow('TOTAL USD:', `$${totalUSD.toFixed(2)}`, cols), bold: true, size: 8.5 });
  if (!isUsdOnly && totalBS > 0) {
    lines.push({
      text: padRow('TOTAL BS:', `Bs. ${totalBS.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, cols),
      bold: true,
      size: 8.5
    });
  }
  if (!isQuotation) {
    lines.push({ text: padRow('Pago:', method.slice(0, 22), cols), bold: false, size: 8 });
    if (refCode) {
      lines.push({ text: padRow('Referencia:', `#${refCode.slice(0, 20)}`, cols), bold: true, size: 8 });
    }
    if (changeUSD > 0.005) {
      lines.push({ text: padRow('Vuelto:', `$${changeUSD.toFixed(2)}`, cols), bold: false, size: 8 });
    }
  } else if (sale?.notes) {
    lines.push({ text: `Nota: ${String(sale.notes).slice(0, 32)}`, bold: false, size: 7.5 });
  }
  lines.push({ text: hr, bold: false, size: 8 });
  if (sale?.digitalControlNumber) {
    lines.push({ text: centerText('IMPRENTA DIGITAL TFHKA', cols), bold: true, size: 7.5 });
    lines.push({ text: padRow('Control:', String(sale.digitalControlNumber).slice(0, 24), cols), bold: true, size: 7.5 });
    if (sale?.digitalDocumentNumber) {
      lines.push({ text: padRow('Doc. Digital:', String(sale.digitalDocumentNumber).slice(0, 20), cols), bold: false, size: 7.5 });
    }
    lines.push({ text: hr, bold: false, size: 8 });
  }
  lines.push({ text: centerText(isQuotation ? 'Presupuesto sujeto a disponibilidad' : 'Gracias por su compra!', cols), bold: true, size: 8.5 });
  lines.push({
    text: centerText(
      sale?.digitalControlNumber ? 'Factura Digital - Isaac POS' : 'Comprobante No Fiscal - Isaac POS',
      cols
    ),
    bold: false,
    size: 7.5
  });

  return { lines, docNum };
}

/**
 * Construye un archivo PDF 1.4 válido en formato binario y Base64.
 */
export function generateThermalReceiptPdfBase64(sale, businessInfo = {}, exchangeRate = 1) {
  const { lines, docNum } = buildThermalReceiptPdfLines(sale, businessInfo, exchangeRate);
  const pageWidth = 226; // ~80mm en puntos PDF (72 pt/inch)
  const marginX = 12; // 202 pt útiles: 38 chars @ 8.5pt = 193.8 pt sin desborde
  const marginTop = 20;
  const lineStep = 13;
  const pageHeight = Math.max(240, marginTop * 2 + lines.length * lineStep + 14);

  const ops = [];
  ops.push('0 0 0 rg');
  let y = pageHeight - marginTop;
  for (const line of lines) {
    const fontKey = line.bold ? '/F2' : '/F1';
    const fontSize = Number(line.size || 8);
    const safe = toWinAnsiAscii(line.text);
    ops.push(`BT ${fontKey} ${fontSize} Tf 1 0 0 1 ${marginX} ${y.toFixed(1)} Tm (${safe}) Tj ET`);
    y -= lineStep;
  }
  const streamContent = `${ops.join('\n')}\n`;

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n`,
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>\nendobj\n',
    `6 0 obj\n<< /Length ${streamContent.length} >>\nstream\n${streamContent}endstream\nendobj\n`
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  const base64 = utf8BytesToBase64(pdf);
  const safeDoc = docNum.replace(/[^a-zA-Z0-9_-]/g, '') || 'Ticket';
  const filePrefix = String(sale?.documentType || '').toLowerCase() === 'cotizacion'
    ? 'Cotizacion'
    : (String(sale?.documentType || '').toLowerCase() === 'nota_entrega' ? 'NotaEntrega' : 'Comprobante');
  return {
    base64,
    dataUrl: `data:application/pdf;base64,${base64}`,
    filename: `${filePrefix}_${safeDoc}.pdf`,
    byteLength: pdf.length
  };
}

/**
 * Genera un documento PDF 1.4 formal en tamaño Carta (612x792 pt, 0 dependencias externas)
 * ideal para Presupuestos / Cotizaciones y Notas de Entrega ferreteras enviadas a clientes y contratistas.
 */
export function generateFormalDocumentPdfBase64(doc, businessInfo = {}, exchangeRate = 1) {
  const isQuotation = String(doc?.documentType || '').toLowerCase() === 'cotizacion';
  const isDelivery = String(doc?.documentType || '').toLowerCase() === 'nota_entrega';
  const docTitle = isQuotation
    ? 'PRESUPUESTO / COTIZACION'
    : (isDelivery ? 'NOTA DE ENTREGA / ALBARAN' : 'COMPROBANTE COMERCIAL');
  const docNum = String(doc?.quotationNumber || doc?.invoiceNumber || doc?.code || doc?.id || 'DOC').slice(0, 24);
  const companyName = String(businessInfo?.name || (typeof localStorage !== 'undefined' ? localStorage.getItem('company_name') : '') || 'ISAAC POS').toUpperCase();
  const companyRif = String(businessInfo?.rif || businessInfo?.taxId || (typeof localStorage !== 'undefined' ? localStorage.getItem('company_rif') : '') || '').trim();
  const companyPhone = String(businessInfo?.phone || '').trim();
  const companyAddr = String(businessInfo?.address || '').trim();
  const dateStr = doc?.date || doc?.createdAt
    ? new Date(doc.date || doc.createdAt).toLocaleString('es-VE', { dateStyle: 'short', timeStyle: 'short' })
    : new Date().toLocaleString('es-VE', { dateStyle: 'short', timeStyle: 'short' });
  const validUntilStr = doc?.validUntil ? new Date(doc.validUntil).toLocaleDateString('es-VE') : '';
  const customerName = String(doc?.customerName || 'Cliente Ocasional');
  const customerDoc = String(doc?.customerDocument || doc?.customerDoc || '').trim();
  const customerPhone = String(doc?.customerPhone || '').trim();
  const projectName = String(doc?.projectName || '').trim();
  const paymentTerms = String(doc?.paymentTerms || '').trim();
  const notes = String(doc?.notes || '').trim();

  const items = Array.isArray(doc?.items) ? doc.items : (Array.isArray(doc?.SaleItems) ? doc.SaleItems : []);
  const rate = Number(doc?.exchangeRate || exchangeRate || 1);
  const totalUSD = Number(doc?.totalUSD ?? doc?.total ?? 0);
  const taxUSD = Number(doc?.tax ?? doc?.taxUSD ?? 0);
  const igtfUSD = Number(doc?.igtf ?? doc?.igtfAmount ?? 0);
  const discountUSD = Number(doc?.discount ?? 0);
  const subtotalUSD = Number(doc?.subtotal ?? Math.max(0, totalUSD - taxUSD - igtfUSD + discountUSD));
  const effCurrencyMode = String(businessInfo?.currencyMode || doc?.currencyMode || '').toUpperCase();
  const isUsdOnlyDoc = effCurrencyMode === 'USD' || rate <= 1;
  const totalBS = isUsdOnlyDoc ? 0 : Number(doc?.totalBS ?? (rate > 1 ? totalUSD * rate : 0));

  const pageWidth = 612; // Carta 8.5 in
  const pageHeight = 792; // Carta 11 in
  const cols = 86;
  const hr = '-'.repeat(cols);
  const hrHeavy = '='.repeat(cols);

  const lines = [];
  lines.push({ text: companyName, bold: true, size: 13 });
  const metaHeader = [companyRif ? `RIF: ${companyRif}` : '', companyPhone ? `Tel: ${companyPhone}` : ''].filter(Boolean).join('  |  ');
  if (metaHeader) lines.push({ text: metaHeader, bold: false, size: 9 });
  if (companyAddr) lines.push({ text: companyAddr.slice(0, cols), bold: false, size: 8.5 });
  lines.push({ text: hrHeavy, bold: false, size: 8.5 });
  lines.push({ text: padRow(docTitle, `Nro: ${docNum}`, cols), bold: true, size: 10 });
  lines.push({ text: padRow(`Fecha: ${dateStr}`, validUntilStr ? `Valido hasta: ${validUntilStr}` : (!isUsdOnlyDoc ? `Tasa Ref: Bs ${rate.toFixed(2)}/$` : ''), cols), bold: false, size: 9 });
  lines.push({ text: hr, bold: false, size: 8.5 });
  lines.push({ text: padRow(`Cliente: ${customerName.slice(0, 48)}`, customerDoc ? `CI/RIF: ${customerDoc}` : '', cols), bold: true, size: 9 });
  if (customerPhone || projectName) {
    lines.push({ text: padRow(projectName ? `Obra / Ref: ${projectName.slice(0, 44)}` : '', customerPhone ? `Tel: ${customerPhone}` : '', cols), bold: false, size: 9 });
  }
  if (paymentTerms) {
    lines.push({ text: `Condiciones: ${paymentTerms.slice(0, cols - 13)}`, bold: false, size: 9 });
  }
  lines.push({ text: hr, bold: false, size: 8.5 });
  lines.push({ text: 'CANT     UNID   DESCRIPCION                                       P.UNIT     SUBTOTAL', bold: true, size: 8.5 });
  lines.push({ text: hr, bold: false, size: 8.5 });

  for (const item of items) {
    const qty = Number(item?.quantity || 1);
    const qtyStr = (Number.isInteger(qty) ? String(qty) : parseFloat(qty.toFixed(3)).toString()).padEnd(8, ' ').slice(0, 8);
    const rawUnit = String(item?.presentationName || item?.stockUnit || item?.product?.stockUnit || 'und').trim();
    const unitStr = rawUnit.slice(0, 6).padEnd(6, ' ');
    const skuPrefix = item?.sku ? `[${String(item.sku).slice(0, 10)}] ` : '';
    const descRaw = `${skuPrefix}${String(item?.product?.name || item?.name || item?.productName || 'Producto').trim()}`;
    const descStr = descRaw.slice(0, 48).padEnd(48, ' ');
    const unitPrice = Number(item?.price ?? item?.product?.price ?? 0);
    const sub = Number(item?.finalSubtotal ?? item?.subtotal ?? (unitPrice * qty));
    const pUnitStr = `$${unitPrice.toFixed(2)}`.padStart(10, ' ');
    const subStr = `$${sub.toFixed(2)}`.padStart(11, ' ');
    lines.push({ text: `${qtyStr} ${unitStr} ${descStr} ${pUnitStr} ${subStr}`, bold: false, size: 8.5 });
  }

  lines.push({ text: hr, bold: false, size: 8.5 });
  lines.push({ text: padRow('', `SUBTOTAL USD:  $${subtotalUSD.toFixed(2).padStart(10, ' ')}`, cols), bold: false, size: 9 });
  if (discountUSD > 0) {
    lines.push({ text: padRow('', `DESCUENTO USD: -$${discountUSD.toFixed(2).padStart(9, ' ')}`, cols), bold: false, size: 9 });
  }
  if (taxUSD > 0) {
    lines.push({ text: padRow('', `IVA / IMP.:    $${taxUSD.toFixed(2).padStart(10, ' ')}`, cols), bold: false, size: 9 });
  }
  if (igtfUSD > 0) {
    lines.push({ text: padRow('', `IGTF:          $${igtfUSD.toFixed(2).padStart(10, ' ')}`, cols), bold: false, size: 9 });
  }
  lines.push({ text: padRow(!isUsdOnlyDoc ? `Tasa Referencial: Bs. ${rate.toFixed(2)} / USD` : '', `TOTAL USD:     $${totalUSD.toFixed(2).padStart(10, ' ')}`, cols), bold: true, size: 10 });
  if (!isUsdOnlyDoc && totalBS > 0) {
    const bsStr = `Bs. ${totalBS.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    lines.push({ text: padRow('', `TOTAL BS:   ${bsStr}`, cols), bold: true, size: 9.5 });
  }
  lines.push({ text: hr, bold: false, size: 8.5 });
  if (notes) {
    lines.push({ text: `Observaciones: ${notes.slice(0, cols - 15)}`, bold: false, size: 8.5 });
  }
  if (isQuotation) {
    lines.push({ text: 'NOTA: Este presupuesto no reserva inventario y esta sujeto a disponibilidad y variacion de tasa.', bold: false, size: 8 });
  } else if (isDelivery) {
    lines.push({ text: 'Recibido conforme por: ___________________________   C.I.: ___________________', bold: false, size: 8.5 });
  }
  lines.push({ text: 'Documento generado por Isaac POS', bold: false, size: 7.5 });

  // Paginar automáticamente si el presupuesto supera 1 hoja Carta
  const marginX = 36;
  const marginTop = 42;
  const lineStep = 13.5;
  const maxLinesPerPage = Math.floor((pageHeight - marginTop * 2) / lineStep);
  const pages = [];
  for (let i = 0; i < lines.length; i += maxLinesPerPage) {
    pages.push(lines.slice(i, i + maxLinesPerPage));
  }
  if (pages.length === 0) pages.push([]);

  // Construir objetos PDF 1.4 multipágina
  const objects = [];
  const pageObjIds = [];
  // Obj 1: Catalog, Obj 2: Pages, Obj 3: Courier, Obj 4: Courier-Bold
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  objects.push(''); // placeholder Pages (Obj 2)
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n');
  objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier-Bold >>\nendobj\n');

  let nextObjId = 5;
  for (const pageLines of pages) {
    const pageId = nextObjId++;
    const contentId = nextObjId++;
    pageObjIds.push(pageId);

    const ops = ['0 0 0 rg'];
    let y = pageHeight - marginTop;
    for (const ln of pageLines) {
      const fontKey = ln.bold ? '/F2' : '/F1';
      const fontSize = Number(ln.size || 9);
      const safe = toWinAnsiAscii(ln.text);
      ops.push(`BT ${fontKey} ${fontSize} Tf 1 0 0 1 ${marginX} ${y.toFixed(1)} Tm (${safe}) Tj ET`);
      y -= lineStep;
    }
    const streamContent = `${ops.join('\n')}\n`;
    objects.push(
      `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} ${pageHeight}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentId} 0 obj\n<< /Length ${streamContent.length} >>\nstream\n${streamContent}endstream\nendobj\n`
    );
  }

  objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${pageObjIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageObjIds.length} >>\nendobj\n`;

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objects) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefPos = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n`;
  pdf += '0000000000 65535 f \n';
  for (let i = 1; i <= objects.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  const base64 = utf8BytesToBase64(pdf);
  const safeDoc = docNum.replace(/[^a-zA-Z0-9_-]/g, '') || 'Documento';
  const prefix = isQuotation ? 'Cotizacion' : (isDelivery ? 'NotaEntrega' : 'Comprobante');
  return {
    base64,
    dataUrl: `data:application/pdf;base64,${base64}`,
    filename: `${prefix}_${safeDoc}_Carta.pdf`,
    byteLength: pdf.length
  };
}

export async function downloadFormalDocumentPdf(docOrOpts, businessInfo = {}, exchangeRate = 1) {
  let doc = docOrOpts;
  let biz = businessInfo;
  let rate = exchangeRate;
  let customFilename = null;
  let currencyModeOverride = null;
  if (docOrOpts && typeof docOrOpts === 'object' && docOrOpts.documentData) {
    doc = docOrOpts.documentData;
    biz = docOrOpts.businessSettings || docOrOpts.businessInfo || businessInfo;
    rate = docOrOpts.exchangeRate ?? exchangeRate;
    customFilename = docOrOpts.filename || null;
    currencyModeOverride = docOrOpts.currencyMode || null;
  }
  const mergedBiz = currencyModeOverride ? { ...biz, currencyMode: currencyModeOverride } : biz;
  const { dataUrl, filename: generatedFilename, base64 } = generateFormalDocumentPdfBase64(doc, mergedBiz, rate);
  const finalFilename = customFilename || generatedFilename;

  // En Android Nativo (Capacitor WebView), <a download="data:..."> falla silenciosamente; usar FileProvider nativo
  const isNativeCap = typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.());
  const nativePlugin = isNativeCap ? window.Capacitor?.Plugins?.PosNativeHardware : null;
  if (isNativeCap) {
    if (nativePlugin && typeof nativePlugin.sharePdfToWhatsApp === 'function') {
      try {
        await nativePlugin.sharePdfToWhatsApp({
          pdfBase64: base64,
          filename: finalFilename,
          phone: '',
          text: '',
          title: finalFilename.replace(/\.pdf$/i, '')
        });
        return { success: true, transport: 'native_pdf', dataUrl, filename: finalFilename, base64 };
      } catch (nativeErr) {
        console.warn('[mobilePdfReceipt] Error abriendo/compartiendo PDF nativo:', nativeErr?.message || nativeErr);
        return { success: false, error: nativeErr?.message || 'Error nativo al exportar PDF' };
      }
    }
    return { success: false, error: 'Plugin nativo de PDF no disponible en este dispositivo' };
  }

  if (typeof document !== 'undefined') {
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = finalFilename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }
  return { success: true, transport: 'download_pdf', dataUrl, filename: finalFilename, base64 };
}

/**
 * Comparte el PDF generado vía Android nativo (FileProvider → WhatsApp/Share Sheet),
 * Web Share API con archivos, o descarga directa en navegador.
 */
export async function shareThermalReceiptPdf({
  sale,
  businessInfo = {},
  exchangeRate = 1,
  phone = '',
  text = '',
  format = 'AUTO'
}) {
  const docTypeLower = String(sale?.documentType || '').toLowerCase();
  const useFormalA4 = format === 'A4' || (format === 'AUTO' && (docTypeLower === 'cotizacion' || docTypeLower === 'nota_entrega'));
  const { base64, dataUrl, filename } = useFormalA4
    ? generateFormalDocumentPdfBase64(sale, businessInfo, exchangeRate)
    : generateThermalReceiptPdfBase64(sale, businessInfo, exchangeRate);
  const titleLabel = docTypeLower === 'cotizacion' ? 'Cotización' : (docTypeLower === 'nota_entrega' ? 'Nota de Entrega' : 'Comprobante');
  const title = `${titleLabel} ${sale?.quotationNumber || sale?.invoiceNumber || sale?.code || ''}`.trim();

  // 1. Android Nativo (Capacitor): compartir PDF por FileProvider hacia WhatsApp / Share Sheet
  const nativePlugin = typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.()
    ? window.Capacitor?.Plugins?.PosNativeHardware
    : null;
  if (nativePlugin && typeof nativePlugin.sharePdfToWhatsApp === 'function') {
    await nativePlugin.sharePdfToWhatsApp({
      pdfBase64: base64,
      filename,
      phone: String(phone || '').replace(/\D/g, ''),
      text,
      title
    });
    return { shared: true, transport: 'native_pdf' };
  }

  // 2. Web Share API con archivo PDF
  const binary = typeof atob === 'function' ? atob(base64) : '';
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const blob = new Blob([bytes], { type: 'application/pdf' });

  if (typeof File !== 'undefined' && typeof navigator !== 'undefined' && navigator.share) {
    const pdfFile = new File([blob], filename, { type: 'application/pdf' });
    if (navigator.canShare?.({ files: [pdfFile] })) {
      await navigator.share({ files: [pdfFile], title, text });
      return { shared: true, transport: 'web_share_pdf' };
    }
  }

  // 3. Fallback descarga limpia
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  return { shared: true, transport: 'download_pdf', filename };
}
