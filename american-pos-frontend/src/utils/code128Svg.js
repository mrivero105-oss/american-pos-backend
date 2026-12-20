/**
 * Codificador ligero ISO/IEC 15417 CODE128B a SVG puro (cero dependencias).
 * Tabla compacta de los 107 símbolos (106 x 3 hex = 11 bits + STOP x 4 hex = 13 bits).
 */
const CODE128_HEX_TABLE =
  '6cc66c66649848c44c4c84c446464864462459c4dc4ce5cc4ec4e667265c64e6e467476e74c72c7267647347326d86c66365184584465884684626886286225b858e46e5d85c647677668e62e6e86e26ee75874671676876271a77a64278a53050c4b048642c4265905844d04c24344326126507ba61447a53c4bc49e5e44f44f27a47947926de6f67b657851e45e5e85e27a87a25de5ee75e7ae68469069c18eb';

const START_B = 104;
const STOP = 106;

function getSymbolBits(code) {
  if (code === STOP) {
    return parseInt(CODE128_HEX_TABLE.slice(318, 322), 16).toString(2).padStart(13, '0');
  }
  const offset = code * 3;
  return parseInt(CODE128_HEX_TABLE.slice(offset, offset + 3), 16).toString(2).padStart(11, '0');
}

export function encodeCode128BBits(rawValue) {
  const clean = String(rawValue || '').replace(/[^\x20-\x7E]/g, '').trim();
  if (!clean) return '';

  const codes = [START_B];
  let checksum = START_B;
  for (let i = 0; i < clean.length; i += 1) {
    const val = clean.charCodeAt(i) - 32;
    codes.push(val);
    checksum += val * (i + 1);
  }
  codes.push(checksum % 103);
  codes.push(STOP);

  return codes.map(getSymbolBits).join('');
}

export function renderCode128Svg(svgEl, rawValue, options = {}) {
  if (!svgEl) return false;
  const bits = encodeCode128BBits(rawValue);
  if (!bits) return false;

  const moduleWidth = Number(options.width) > 0 ? Number(options.width) : 2;
  const height = Number(options.height) > 0 ? Number(options.height) : 48;
  const margin = Number(options.margin) >= 0 ? Number(options.margin) : 0;
  const background = options.background || '#ffffff';
  const lineColor = options.lineColor || '#0f172a';
  const totalWidth = bits.length * moduleWidth + margin * 2;

  const ns = 'http://www.w3.org/2000/svg';
  svgEl.setAttribute('xmlns', ns);
  svgEl.setAttribute('viewBox', `0 0 ${totalWidth} ${height}`);
  svgEl.setAttribute('width', String(totalWidth));
  svgEl.setAttribute('height', String(height));
  svgEl.setAttribute('role', 'img');
  svgEl.setAttribute('aria-label', String(rawValue));

  while (svgEl.firstChild) svgEl.removeChild(svgEl.firstChild);

  const bgRect = svgEl.ownerDocument.createElementNS(ns, 'rect');
  bgRect.setAttribute('x', '0');
  bgRect.setAttribute('y', '0');
  bgRect.setAttribute('width', String(totalWidth));
  bgRect.setAttribute('height', String(height));
  bgRect.setAttribute('fill', background);
  svgEl.appendChild(bgRect);

  let i = 0;
  while (i < bits.length) {
    if (bits[i] === '1') {
      let run = 1;
      while (i + run < bits.length && bits[i + run] === '1') run += 1;
      const bar = svgEl.ownerDocument.createElementNS(ns, 'rect');
      bar.setAttribute('x', String(margin + i * moduleWidth));
      bar.setAttribute('y', '0');
      bar.setAttribute('width', String(run * moduleWidth));
      bar.setAttribute('height', String(height));
      bar.setAttribute('fill', lineColor);
      svgEl.appendChild(bar);
      i += run;
    } else {
      i += 1;
    }
  }
  return true;
}
