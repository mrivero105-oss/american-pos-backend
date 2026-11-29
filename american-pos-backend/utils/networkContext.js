const rateLimit = require('express-rate-limit');
const { ipKeyGenerator } = rateLimit;

function normalizeIp(rawIp) {
    if (!rawIp) return '';
    return String(rawIp).trim().replace(/^::ffff:/i, '');
}

function isLoopbackIp(ip) {
    const clean = normalizeIp(ip);
    if (!clean) return false;
    return clean === '127.0.0.1' || clean === '::1' || clean === 'localhost' || clean.startsWith('127.');
}

function isPrivateLanIp(ip) {
    const clean = normalizeIp(ip);
    if (!clean) return false;
    if (isLoopbackIp(clean)) return true;
    return /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(clean);
}

function getSocketRemoteIp(req) {
    const rawSocket = req?.socket?.remoteAddress || req?.connection?.remoteAddress;
    if (rawSocket) return normalizeIp(rawSocket);
    // Fallback controlado únicamente para mocks unitarios sin objeto socket TCP real
    if (!req?.socket && !req?.connection && req?.ip) {
        return normalizeIp(req.ip);
    }
    return '';
}

function hasReverseProxyHeaders(req) {
    const h = req?.headers;
    if (!h) return false;
    return Boolean(
        h['x-forwarded-for'] ||
        h['x-forwarded-host'] ||
        h['x-forwarded-proto'] ||
        h['tailscale-user-login'] ||
        h['tailscale-funnel-request']
    );
}

/**
 * Extrae la IP real del cliente inyectada por un proxy reverso local (ej. Tailscale Funnel).
 * Recorre X-Forwarded-For de derecha a izquierda tomando el último hop no-loopback,
 * impidiendo el spoofing del primer elemento enviado por un atacante.
 */
function extractTrustedForwardedIp(req) {
    const socketIp = getSocketRemoteIp(req);
    if (!isLoopbackIp(socketIp)) return '';
    const rawFwd = String(req?.headers?.['x-forwarded-for'] || '').trim();
    if (!rawFwd) return '';
    const hops = rawFwd
        .split(',')
        .map((part) => normalizeIp(part))
        .filter(Boolean);
    for (let i = hops.length - 1; i >= 0; i--) {
        if (!isLoopbackIp(hops[i])) {
            return hops[i];
        }
    }
    return hops[hops.length - 1] || '';
}

function getEffectiveClientIp(req) {
    if (req?.realClientIp) return req.realClientIp;
    const socketIp = getSocketRemoteIp(req);
    if (isLoopbackIp(socketIp)) {
        const fwd = extractTrustedForwardedIp(req);
        if (fwd) return fwd;
        return socketIp || normalizeIp(req?.ip) || '127.0.0.1';
    }
    // Si la conexión TCP no vino de loopback, jamás confiar en X-Forwarded-For
    return socketIp || normalizeIp(req?.ip) || '0.0.0.0';
}

/**
 * True únicamente cuando el proceso cliente corre físicamente en el mismo equipo servidor
 * (socket TCP loopback sin cabeceras de proxy reverso / Tailscale Funnel).
 */
function isDirectLocalHost(req) {
    if (typeof req?.isDirectLocalHost === 'boolean') return req.isDirectLocalHost;
    const socketIp = getSocketRemoteIp(req);
    if (!isLoopbackIp(socketIp)) return false;
    return !hasReverseProxyHeaders(req);
}

/**
 * True cuando la petición proviene directamente del servidor local o de la red LAN privada
 * sin haber atravesado un proxy reverso externo (como Tailscale Funnel).
 */
function isPrivateLanClient(req) {
    if (typeof req?.isPrivateLanClient === 'boolean') return req.isPrivateLanClient;
    if (isDirectLocalHost(req)) return true;
    if (hasReverseProxyHeaders(req)) return false;
    const socketIp = getSocketRemoteIp(req);
    return isPrivateLanIp(socketIp);
}

function isProxiedExternalRequest(req) {
    if (typeof req?.isProxiedExternal === 'boolean') return req.isProxiedExternal;
    return isLoopbackIp(getSocketRemoteIp(req)) && hasReverseProxyHeaders(req);
}

function attachNetworkContext(req, _res, next) {
    const socketIp = getSocketRemoteIp(req);
    const proxied = isLoopbackIp(socketIp) && hasReverseProxyHeaders(req);
    const directLocal = isLoopbackIp(socketIp) && !proxied;
    const privateLan = directLocal || (!proxied && isPrivateLanIp(socketIp));
    const effectiveIp = getEffectiveClientIp(req);

    req.socketRemoteIp = socketIp;
    req.realClientIp = effectiveIp;
    req.isDirectLocalHost = directLocal;
    req.isPrivateLanClient = privateLan;
    req.isProxiedExternal = proxied;
    next();
}

function createIpRateLimiter(options = {}) {
    const {
        skipDirectLoopback = true,
        skip: customSkip,
        ...rest
    } = options;

    return rateLimit({
        standardHeaders: true,
        legacyHeaders: false,
        ...rest,
        keyGenerator: (req) => ipKeyGenerator(getEffectiveClientIp(req)),
        skip: (req, res) => {
            if (skipDirectLoopback && isDirectLocalHost(req)) return true;
            if (typeof customSkip === 'function') return Boolean(customSkip(req, res));
            return false;
        }
    });
}

module.exports = {
    normalizeIp,
    isLoopbackIp,
    isPrivateLanIp,
    getSocketRemoteIp,
    hasReverseProxyHeaders,
    extractTrustedForwardedIp,
    getEffectiveClientIp,
    isDirectLocalHost,
    isPrivateLanClient,
    isProxiedExternalRequest,
    attachNetworkContext,
    createIpRateLimiter
};
