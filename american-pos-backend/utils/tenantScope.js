/**
 * tenantScope.js
 * Fuente única de verdad para la resolución y aislamiento de companyId (tenant) en Isaac POS.
 *
 * Reglas:
 * - DEFAULT_COMPANY_ID = '2' es el identificador canónico del comercio principal.
 * - resolveRequestCompanyId(req): respeta el companyId explícito de la sesión autenticada
 *   (compatible con Row-Level Security `app.current_company_id`), y cuando falta o viene vacío/'admin'
 *   cae siempre al canónico '2' (eliminando la dispersión histórica entre '1', '2' y 'default').
 * - normalizeCompanyId(raw): colapsa vacíos y alias legados ('default', 'admin') al canónico '2'
 *   para configuración JSON, sync cloud y emisión de JWT.
 * - buildLegacyCompanyCondition(companyId, Op): genera la cláusula Sequelize compatible con
 *   registros legados ('2' / 'default' / null) únicamente para el tenant principal.
 */

const DEFAULT_COMPANY_ID = '2';
const LEGACY_ALIASES = new Set(['', 'default', 'admin', 'null', 'undefined']);

function normalizeCompanyId(rawCompanyId, fallback = DEFAULT_COMPANY_ID) {
    if (rawCompanyId === null || rawCompanyId === undefined) return fallback;
    const str = String(rawCompanyId).trim();
    if (!str || LEGACY_ALIASES.has(str.toLowerCase())) {
        return fallback;
    }
    return str;
}

function resolveCompanyId(rawCompanyId, fallback = DEFAULT_COMPANY_ID) {
    if (rawCompanyId === null || rawCompanyId === undefined) return fallback;
    const str = String(rawCompanyId).trim();
    if (!str || str.toLowerCase() === 'admin' || str.toLowerCase() === 'null' || str.toLowerCase() === 'undefined') {
        return fallback;
    }
    return str;
}

function resolveRequestCompanyId(req, fallback = DEFAULT_COMPANY_ID) {
    return resolveCompanyId(req?.user?.companyId, fallback);
}

function buildLegacyCompanyCondition(companyId, Op) {
    const compId = normalizeCompanyId(companyId);
    if (compId === DEFAULT_COMPANY_ID) {
        return { [Op.or]: [DEFAULT_COMPANY_ID, 'default', null] };
    }
    return compId;
}

function isSameTenant(recordCompanyId, userOrCompanyId, { isSuperAdmin = false } = {}) {
    if (isSuperAdmin) return true;
    const actorRaw = (userOrCompanyId && typeof userOrCompanyId === 'object')
        ? userOrCompanyId.companyId
        : userOrCompanyId;
    const actorRole = (userOrCompanyId && typeof userOrCompanyId === 'object')
        ? String(userOrCompanyId.role || '').trim().toLowerCase()
        : '';
    if (actorRole === 'superadmin') return true;
    return normalizeCompanyId(recordCompanyId) === normalizeCompanyId(actorRaw);
}

module.exports = {
    DEFAULT_COMPANY_ID,
    normalizeCompanyId,
    resolveCompanyId,
    resolveRequestCompanyId,
    buildLegacyCompanyCondition,
    isSameTenant
};
