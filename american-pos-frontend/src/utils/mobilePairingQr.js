/**
 * Protocolo de Emparejamiento 1-QR PC → Móvil (LAN + Tailscale Funnel HTTPS).
 * Permite vincular un teléfono Android en un solo escaneo sin escribir IPs ni dominios a mano,
 * validando estrictamente los esquemas y bloqueando URLs inseguras o malformadas.
 */

const PAIR_SCHEME_PREFIX = 'isaac-pos://pair';

const PRIVATE_LAN_HOST_RE = /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|[a-zA-Z0-9-]+(\.local)?)$/;

function normalizeLanTarget(rawLan) {
  const clean = String(rawLan || '').trim();
  if (!clean) return '';
  const withProto = /^https?:\/\//i.test(clean) ? clean : `http://${clean}`;
  let parsed;
  try {
    parsed = new URL(withProto);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  const host = String(parsed.hostname || '').toLowerCase();
  if (!host || host === '127.0.0.1' || host === 'localhost' || host === '::1') return null;
  if (parsed.protocol === 'http:' && !PRIVATE_LAN_HOST_RE.test(host)) {
    return null;
  }
  const portPart = parsed.port ? `:${parsed.port}` : (parsed.protocol === 'http:' ? ':3005' : '');
  return `${parsed.protocol}//${host}${portPart}`;
}

function normalizeFunnelTarget(rawFunnel) {
  const clean = String(rawFunnel || '').trim();
  if (!clean) return '';
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (!parsed.hostname || parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return null;
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

export function buildMobilePairingUri({ lanUrl = '', funnelUrl = '', serverFingerprint = '', businessName = '' } = {}) {
  const params = new URLSearchParams();
  params.set('v', '2');
  const normLan = normalizeLanTarget(lanUrl);
  const normFunnel = normalizeFunnelTarget(funnelUrl);
  if (normLan) params.set('lan', normLan);
  if (normFunnel) params.set('funnel', normFunnel);
  if (serverFingerprint) params.set('fp', String(serverFingerprint).trim());
  if (businessName) params.set('name', String(businessName).trim().slice(0, 64));
  return `${PAIR_SCHEME_PREFIX}?${params.toString()}`;
}

/**
 * Parsea un código QR escaneado en móvil. Soporta:
 *  1. URI oficial: isaac-pos://pair?v=2&lan=http://192.168.1.30:3005&funnel=https://tienda.tailxxxx.ts.net&fp=...&name=...
 *  2. JSON estructurado: { type: "isaac_pos_pair", lanUrl, funnelUrl, serverFingerprint, businessName }
 *  3. URL directa HTTPS (Tailscale Funnel) o HTTP LAN (192.168.x.x:3005)
 */
export function parseMobilePairingPayload(rawInput) {
  const text = String(rawInput || '').trim();
  if (!text) {
    return { ok: false, error: 'El código QR escaneado está vacío.' };
  }

  let rawLan = '';
  let rawFunnel = '';
  let serverFingerprint = '';
  let businessName = '';

  if (text.toLowerCase().startsWith(PAIR_SCHEME_PREFIX)) {
    const queryIdx = text.indexOf('?');
    if (queryIdx === -1) {
      return { ok: false, error: 'Código QR de Isaac POS incompleto.' };
    }
    const params = new URLSearchParams(text.slice(queryIdx + 1));
    rawLan = params.get('lan') || params.get('ip') || '';
    rawFunnel = params.get('funnel') || params.get('remote') || '';
    serverFingerprint = String(params.get('fp') || params.get('fingerprint') || '').trim();
    businessName = String(params.get('name') || params.get('business') || '').trim().slice(0, 64);
  } else if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text);
      rawLan = parsed.lanUrl || parsed.lan || parsed.ip || '';
      rawFunnel = parsed.funnelUrl || parsed.funnel || parsed.remoteUrl || '';
      serverFingerprint = String(parsed.serverFingerprint || parsed.fp || '').trim();
      businessName = String(parsed.businessName || parsed.name || '').trim().slice(0, 64);
    } catch {
      return { ok: false, error: 'Formato JSON inválido en el código QR.' };
    }
  } else if (/^https:\/\//i.test(text)) {
    rawFunnel = text;
  } else if (/^http:\/\//i.test(text) || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?$/.test(text)) {
    rawLan = text;
  } else {
    return {
      ok: false,
      error: 'Este código QR no corresponde a un enlace de servidor Isaac POS.'
    };
  }

  const lanUrl = rawLan ? normalizeLanTarget(rawLan) : '';
  const funnelUrl = rawFunnel ? normalizeFunnelTarget(rawFunnel) : '';

  if (rawLan && lanUrl === null) {
    return { ok: false, error: 'La dirección LAN del código QR no es válida o no pertenece a una red privada.' };
  }
  if (rawFunnel && funnelUrl === null) {
    return { ok: false, error: 'La URL remota del código QR debe usar HTTPS válido.' };
  }
  if (!lanUrl && !funnelUrl) {
    return { ok: false, error: 'El código QR no contiene ninguna dirección LAN ni URL Funnel válida.' };
  }

  const lanHostPort = lanUrl ? lanUrl.replace(/^https?:\/\//i, '') : '';

  return {
    ok: true,
    lanUrl: lanUrl || '',
    lanHostPort,
    funnelUrl: funnelUrl || '',
    serverFingerprint,
    businessName
  };
}

/**
 * Abre el escáner nativo CameraX/ML Kit en Android para capturar un QR de vinculación PC.
 * Devuelve { ok, rawText, cancelled, needsWebFallback }.
 */
export async function scanPairingQrNative() {
  if (
    typeof window !== 'undefined' &&
    window.Capacitor?.isNativePlatform?.() &&
    typeof window.Capacitor?.Plugins?.PosNativeHardware?.startNativeScanner === 'function'
  ) {
    const res = await window.Capacitor.Plugins.PosNativeHardware.startNativeScanner({
      burstMode: false,
      title: 'Vincular PC Isaac POS',
      subtitle: 'Apunta al código QR mostrado en la PC Servidor',
      targetMode: 'QR_PAIR'
    });
    if (res?.cancelled) {
      return { ok: false, cancelled: true, rawText: '' };
    }
    const rawText = String(res?.lastBarcode || (Array.isArray(res?.barcodes) ? res.barcodes[0] : '') || '').trim();
    if (rawText) {
      return { ok: true, cancelled: false, rawText };
    }
    return { ok: false, cancelled: false, needsWebFallback: Boolean(res?.fallbackToWeb), rawText: '' };
  }
  return { ok: false, cancelled: false, needsWebFallback: true, rawText: '' };
}
