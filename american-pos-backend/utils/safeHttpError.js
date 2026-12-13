/**
 * safeHttpError.js
 * Sanitiza respuestas HTTP 500 para impedir fuga de trazas SQL, rutas de disco,
 * nombres de tablas o errores internos de PostgreSQL hacia clientes externos.
 */

const INTERNAL_LEAK_PATTERNS = [
    /\bSELECT\b|\bINSERT\b|\bUPDATE\b|\bDELETE\b|\bALTER\b|\bCREATE\b/i,
    /\brelation\s+"[^"]+"/i,
    /\bcolumn\s+"[^"]+"/i,
    /\bconstraint\s+"[^"]+"/i,
    /\bsyntax error at or near\b/i,
    /\bECONNREFUSED\b|\bETIMEDOUT\b|\bENOENT\b|\bEPERM\b|\b25P02\b|\b42P01\b/i,
    /[A-Za-z]:\\|\\american-pos-|\/home\/|\/var\/|node_modules/i,
    /\bSequelize\w*Error\b|\bDatabaseError\b/i
];

function sanitizeServerErrorMessage(err, fallback = 'Error interno del servidor') {
    const raw = typeof err === 'string' ? err : (err?.message || '');
    const clean = String(raw || '').trim();
    if (!clean) return fallback;
    if (INTERNAL_LEAK_PATTERNS.some((re) => re.test(clean))) {
        return fallback;
    }
    if (clean.length > 220) {
        return fallback;
    }
    return clean;
}

function sendSafeServerError(res, err, fallback = 'Error interno del servidor', statusCode = 500) {
    const safeMsg = statusCode >= 500
        ? sanitizeServerErrorMessage(err, fallback)
        : (err?.message || fallback);
    return res.status(statusCode).json({ error: safeMsg });
}

module.exports = {
    sanitizeServerErrorMessage,
    sendSafeServerError
};
