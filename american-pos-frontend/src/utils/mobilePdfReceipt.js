/**
 * Generador PDF 1.4 vectorial puro (0 dependencias externas, ~4 KB) para tickets térmicos 80mm.
 * Produce un documento PDF nítido y universal compartible por WhatsApp / Android FileProvider
 * sin depender de jsPDF (300+ KB) ni html2canvas-pro (219 KB).
 */

function toWinAnsiAscii(text) {
  return String(text || '')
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
  const docLabel = sale?.documentType === 'nota_entrega'
    ? 'NOTA DE ENTREGA COMERCIAL'
    : sale?.documentType === 'cotizacion'
      ? 'PRESUPUESTO / COTIZACION'
      : 'COMPROBANTE DE VENTA';
  const docNum = String(sale?.invoiceNumber || sale?.code || 'TICKET');
  const dateStr = sale?.date
    ? new Date(sale.date).toLocaleString('es-VE', { dateStyle: 'short', timeStyle: 'short' })
    : new Date().toLocaleString('es-VE', { dateStyle: 'short', timeStyle: 'short' });
  const customerName = String(sale?.customerName || 'Consumidor Final');
  const customerDoc = String(sale?.customerDoc || '').trim();
  const items = Array.isArray(sale?.items) ? sale.items : (Array.isArray(sale?.SaleItems) ? sale.SaleItems : []);
  const totalUSD = Number(sale?.totalUSD ?? sale?.total ?? 0);
  const rate = Number(sale?.exchangeRate || exchangeRate || 1);
  const totalBS = Number(sale?.totalBS ?? (totalUSD * rate));
  const taxUSD = Number(sale?.tax ?? sale?.taxUSD ?? 0);
  const igtfUSD = Number(sale?.igtf ?? sale?.igtfAmount ?? 0);
  const subtotalUSD = Number(sale?.subtotal ?? Math.max(0, totalUSD - taxUSD - igtfUSD));
  const method = String(sale?.method || sale?.paymentMethod || 'Efectivo');
  const refCode = String(sale?.paymentReference || sale?.reference || '').trim();
  const changeUSD = Number(sale?.changeUSD ?? sale?.changeAmount ?? 0);

  const lines = [];
  lines.push({ text: centerText(companyName, cols), bold: true, size: 10 });
  if (companyRif) lines.push({ text: centerText(`RIF: ${companyRif}`, cols), bold: false, size: 8 });
  if (companyPhone) lines.push({ text: centerText(`Tel: ${companyPhone}`, cols), bold: false, size: 8 });
  lines.push({ text: centerText(docLabel, cols), bold: true, size: 8.5 });
  lines.push({ text: hr, bold: false, size: 8 });
  lines.push({ text: padRow('Documento:', docNum, cols), bold: true, size: 8 });
  lines.push({ text: padRow('Fecha:', dateStr, cols), bold: false, size: 8 });
  lines.push({ text: padRow('Cliente:', customerName.slice(0, 24), cols), bold: false, size: 8 });
  if (customerDoc && customerDoc !== 'V-00000000') {
    lines.push({ text: padRow('CI / RIF:', customerDoc, cols), bold: false, size: 8 });
  }
  lines.push({ text: hr, bold: false, size: 8 });
  lines.push({ text: padRow('CANT PRODUCTO', 'IMPORTE', cols), bold: true, size: 8 });

  for (const item of items) {
    const qty = Number(item?.quantity || 1);
    const name = String(item?.product?.name || item?.name || item?.productName || 'Producto').trim();
    const sub = Number(item?.finalSubtotal ?? item?.subtotal ?? (Number(item?.price ?? item?.product?.price ?? 0) * qty));
    const qtyStr = Number.isInteger(qty) ? `${qty}x` : `${qty.toFixed(2)}x`;
    lines.push({ text: padRow(`${qtyStr} ${name}`, `$${sub.toFixed(2)}`, cols), bold: false, size: 8 });
  }

  lines.push({ text: hr, bold: false, size: 8 });
  lines.push({ text: padRow('SUBTOTAL:', `$${subtotalUSD.toFixed(2)}`, cols), bold: false, size: 8 });
  if (taxUSD > 0) {
    lines.push({ text: padRow('IMPUESTO:', `$${taxUSD.toFixed(2)}`, cols), bold: false, size: 8 });
  }
  if (igtfUSD > 0) {
    lines.push({ text: padRow('IGTF:', `$${igtfUSD.toFixed(2)}`, cols), bold: false, size: 8 });
  }
  lines.push({ text: padRow('TOTAL USD:', `$${totalUSD.toFixed(2)}`, cols), bold: true, size: 10 });
  if (totalBS > 0) {
    lines.push({
      text: padRow('TOTAL BS:', `Bs. ${totalBS.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`, cols),
      bold: true,
      size: 9
    });
  }
  lines.push({ text: padRow('Pago:', method.slice(0, 22), cols), bold: false, size: 8 });
  if (refCode) {
    lines.push({ text: padRow('Referencia:', `#${refCode.slice(0, 20)}`, cols), bold: true, size: 8 });
  }
  if (changeUSD > 0.005) {
    lines.push({ text: padRow('Vuelto:', `$${changeUSD.toFixed(2)}`, cols), bold: false, size: 8 });
  }
  lines.push({ text: hr, bold: false, size: 8 });
  lines.push({ text: centerText('Gracias por su compra!', cols), bold: true, size: 8.5 });
  lines.push({ text: centerText('Comprobante Digital - Isaac POS', cols), bold: false, size: 7.5 });

  return { lines, docNum };
}

/**
 * Construye un archivo PDF 1.4 válido en formato binario y Base64.
 */
export function generateThermalReceiptPdfBase64(sale, businessInfo = {}, exchangeRate = 1) {
  const { lines, docNum } = buildThermalReceiptPdfLines(sale, businessInfo, exchangeRate);
  const pageWidth = 226; // ~80mm en puntos PDF (72 pt/inch)
  const marginX = 14;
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
  return {
    base64,
    dataUrl: `data:application/pdf;base64,${base64}`,
    filename: `Comprobante_${safeDoc}.pdf`,
    byteLength: pdf.length
  };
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
  text = ''
}) {
  const { base64, dataUrl, filename } = generateThermalReceiptPdfBase64(sale, businessInfo, exchangeRate);
  const title = `Comprobante ${sale?.invoiceNumber || sale?.code || 'Venta'}`;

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
