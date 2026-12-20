let LicenseModel = null;
const getLicenseModel = () => {
    if (!LicenseModel) {
        LicenseModel = require('../database/models').License;
    }
    return LicenseModel;
};
const { Op } = require('sequelize');
const licenseUtils = require('../utils/licenseUtils');
const { getEffectiveClientIp, isDirectLocalHost } = require('../utils/networkContext');

let OnlineLicenseServiceRef = null;
const getOnlineLicenseService = () => {
    if (!OnlineLicenseServiceRef) {
        OnlineLicenseServiceRef = require('../services/OnlineLicenseService');
    }
    return OnlineLicenseServiceRef;
};

// Memory Cache for Terminal Licenses & active remote registers enforcement (maxRegisters)
const terminalLicenseCache = new Map();
const activeRemoteRegistersByLicense = new Map();
const CACHE_TTL = 1000 * 60 * 5; // 5 minutos
const REMOTE_REGISTER_TTL = 1000 * 60 * 60 * 24; // 24 horas

function enforceMaxRegistersLimit(licenseIdKey, terminalId, maxRegisters, now) {
    const maxRegs = Number(maxRegisters);
    if (!Number.isFinite(maxRegs) || maxRegs <= 0) {
        return { allowed: true };
    }
    // 1 caja pertenece al servidor principal PC; el resto son terminales remotos (móviles/LAN)
    const allowedRemoteSlots = Math.max(0, Math.floor(maxRegs) - 1);
    const key = String(licenseIdKey || 'default');
    let activeMap = activeRemoteRegistersByLicense.get(key);
    if (!activeMap) {
        activeMap = new Map();
        activeRemoteRegistersByLicense.set(key, activeMap);
    }
    // Purgar terminales inactivos expirados
    for (const [tid, lastSeen] of activeMap.entries()) {
        if ((now - lastSeen) > REMOTE_REGISTER_TTL) {
            activeMap.delete(tid);
        }
    }
    if (activeMap.has(terminalId)) {
        activeMap.set(terminalId, now);
        return { allowed: true, activeRemoteCount: activeMap.size, allowedRemoteSlots };
    }
    if (activeMap.size >= allowedRemoteSlots) {
        return {
            allowed: false,
            activeRemoteCount: activeMap.size,
            allowedRemoteSlots,
            maxRegisters: Math.floor(maxRegs)
        };
    }
    activeMap.set(terminalId, now);
    return { allowed: true, activeRemoteCount: activeMap.size, allowedRemoteSlots };
}

/**
 * Middleware to verify license status per terminal
 * Blocks API requests if terminal license is missing, invalid or expired
 * Features: Regex-based strict exemption, per-terminal isolation and TTL Memoization.
 */
const verifyLicense = async (req, res, next) => {
    // Exempt routes (activation, health check, business info, OTA artifacts, telemetry and public catalog read-only)
    const isExactExempt = [
        '/license/status', '/license/activate', '/license/sync-online', '/hello',
        '/settings/business', '/settings/is-setup', '/version.json', '/version-canary.json',
        '/dist.zip', '/api/app-update-info', '/Isaac-POS-Mobile.apk', '/settings/rate',
        '/sync/cloud-client-config', '/telemetry/ota-stats', '/telemetry/mobile-events'
    ].includes(req.path);
    const isAuthRoute = req.path.startsWith('/auth/') && !req.path.endsWith('/public-cashiers'); 
    // Allowlist explícita mínima (eliminada exención blanket /*/public-* para que public-sync y pagos respeten la licencia)
    const isExplicitPublicCatalog = req.method === 'GET' && req.path === '/products/public-catalog';

    if (isExactExempt || isAuthRoute || isExplicitPublicCatalog) {
        return next();
    }

    try {
        const now = Date.now();
        const serverMachineId = await licenseUtils.getMachineId();
        const clientIp = getEffectiveClientIp(req);
        // Nunca confiar en req.hostname ni en loopback proxied (Tailscale Funnel); solo loopback TCP directo sin headers de proxy
        const isLocalHost = isDirectLocalHost(req);

        const rawHeaderTerminalId = req.headers['x-terminal-id'] || req.query.terminalId;
        let terminalId = rawHeaderTerminalId;
        if (!terminalId) {
            const ipSuffix = clientIp.replace(/[^0-9]/g, '').slice(-4) || 'CLIENT';
            terminalId = isLocalHost ? serverMachineId : `TERM-MOB-${ipSuffix}`;
        }

        // Return immediately only if cache is fresh AND license has not passed expiresAt / offline graceUntil
        const isServerHost = isLocalHost && (!rawHeaderTerminalId || String(rawHeaderTerminalId) === String(serverMachineId));
        const cacheKey = `${isServerHost ? 'HOST' : 'CLIENT'}:${terminalId}`;
        const cached = terminalLicenseCache.get(cacheKey);
        const cachedExpiresMs = cached?.license?.expiresAt ? new Date(cached.license.expiresAt).getTime() : null;
        const cachedGraceMs = cached?.graceUntilMs || null;
        if (
            cached &&
            (now - cached.cachedAt) < CACHE_TTL &&
            (!cachedExpiresMs || cachedExpiresMs > now) &&
            (!cachedGraceMs || cachedGraceMs > now)
        ) {
            req.license = cached.license;
            req.isInheritedLicense = Boolean(cached.isInherited);
            return next();
        }
        if (cached && ((cachedExpiresMs && cachedExpiresMs <= now) || (cachedGraceMs && cachedGraceMs <= now))) {
            terminalLicenseCache.delete(cacheKey);
        }

        // 1. Buscar licencia activa para esta terminal específica
        const License = getLicenseModel();
        let activeLicense = await License.findOne({
            where: { 
                machineId: terminalId,
                status: 'active' 
            },
            order: [['createdAt', 'DESC']]
        });

        // 1b. Antes de permitir herencia del servidor, verificar si ESTA terminal fue suspendida o revocada explícitamente
        if (!activeLicense && !isServerHost) {
            const ownBlockedLicense = await License.findOne({
                where: {
                    machineId: terminalId,
                    status: { [Op.in]: ['suspended', 'revoked'] }
                },
                order: [['updatedAt', 'DESC'], ['createdAt', 'DESC']]
            });
            if (ownBlockedLicense) {
                const suspEval = getOnlineLicenseService().evaluateLocalLicenseWithOnlinePolicy(
                    ownBlockedLicense,
                    ownBlockedLicense.machineId,
                    now
                );
                terminalLicenseCache.delete(cacheKey);
                terminalLicenseCache.delete(terminalId);
                return res.status(403).json({
                    error: 'licencia_suspendida',
                    suspended: true,
                    status: ownBlockedLicense.status,
                    reason: suspEval.reason,
                    message: suspEval.reason,
                    machineId: terminalId,
                    serverMachineId
                });
            }
        }

        // 2. Si la terminal no tiene licencia individual, verificar si el Servidor Principal tiene licencia activa válida
        let isInheritedFromServer = false;
        let validatedClaims = null;
        if (!activeLicense) {
            const serverLicense = await License.findOne({
                where: {
                    machineId: serverMachineId,
                    status: 'active'
                },
                order: [['createdAt', 'DESC']]
            });

            if (serverLicense) {
                const serverValidation = await licenseUtils.validateKey(serverLicense.licenseKey, serverMachineId);
                if (serverValidation.valid) {
                    activeLicense = serverLicense;
                    isInheritedFromServer = true;
                    validatedClaims = serverValidation.claims || null;
                }
            }
        }

        if (!activeLicense) {
            const suspendedLicense = await License.findOne({
                where: {
                    machineId: { [Op.in]: [terminalId, serverMachineId] },
                    status: { [Op.in]: ['suspended', 'revoked'] }
                },
                order: [['createdAt', 'DESC']]
            });
            if (suspendedLicense) {
                const suspEval = getOnlineLicenseService().evaluateLocalLicenseWithOnlinePolicy(
                    suspendedLicense,
                    suspendedLicense.machineId,
                    now
                );
                terminalLicenseCache.delete(cacheKey);
                terminalLicenseCache.delete(terminalId);
                return res.status(403).json({
                    error: 'licencia_suspendida',
                    suspended: true,
                    status: suspendedLicense.status,
                    reason: suspEval.reason,
                    message: suspEval.reason,
                    machineId: terminalId,
                    serverMachineId
                });
            }

            terminalLicenseCache.delete(cacheKey);
            terminalLicenseCache.delete(terminalId);
            return res.status(403).json({
                error: 'licencia_requerida',
                message: isServerHost 
                    ? 'El servidor principal no cuenta con una licencia activa.'
                    : 'Terminal no autorizada. El servidor principal no cuenta con una licencia activa.',
                machineId: terminalId,
                serverMachineId: serverMachineId
            });
        }

        // 3. Validar criptográficamente si la licencia es propia de la terminal
        const effectiveMachineId = isInheritedFromServer ? serverMachineId : terminalId;
        if (!isInheritedFromServer) {
            const targetValidateId = isServerHost ? serverMachineId : terminalId;
            const validation = await licenseUtils.validateKey(activeLicense.licenseKey, targetValidateId);

            if (!validation.valid) {
                terminalLicenseCache.delete(cacheKey);
                terminalLicenseCache.delete(terminalId);
                return res.status(403).json({
                    error: 'licencia_invalida',
                    message: validation.message || 'La licencia actual no es válida para este equipo.',
                    machineId: terminalId,
                    serverMachineId: serverMachineId
                });
            }
            validatedClaims = validation.claims || null;
        }

        // 3b. Enforcement real de plan/tier y cupo de cajas (maxRegisters) firmado en la licencia RSA v2
        if (!isServerHost && validatedClaims) {
            const planStr = String(validatedClaims.plan || '').toLowerCase();
            if (validatedClaims.allowMobile === false || planStr === 'pc_only' || planStr === 'single_pc') {
                terminalLicenseCache.delete(cacheKey);
                terminalLicenseCache.delete(terminalId);
                return res.status(403).json({
                    error: 'plan_no_permite_terminales',
                    message: 'Tu plan de licencia actual solo autoriza la caja principal PC. Actualiza tu plan para conectar terminales móviles o cajas LAN.',
                    plan: validatedClaims.plan || 'pc_only',
                    machineId: terminalId,
                    serverMachineId
                });
            }

            if (Number(validatedClaims.maxRegisters) > 0) {
                const licenseKeyId = activeLicense.id || activeLicense.machineId || serverMachineId;
                const slotEval = enforceMaxRegistersLimit(licenseKeyId, terminalId, validatedClaims.maxRegisters, now);
                if (!slotEval.allowed) {
                    terminalLicenseCache.delete(cacheKey);
                    return res.status(403).json({
                        error: 'max_registers_exceeded',
                        message: `Límite de cajas activas alcanzado (${slotEval.maxRegisters} cajas totales permitidas por tu licencia). Desvincula un terminal o amplía tu plan.`,
                        maxRegisters: slotEval.maxRegisters,
                        activeRemoteRegisters: slotEval.activeRemoteCount,
                        machineId: terminalId,
                        serverMachineId
                    });
                }
            }
        }

        // 4. Evaluar política de validación / gracia offline en línea (leases firmados RSA)
        const onlineSvc = getOnlineLicenseService();
        onlineSvc.trackActiveMachineId(effectiveMachineId);
        let onlineCheck = onlineSvc.evaluateLocalLicenseWithOnlinePolicy(
            activeLicense,
            effectiveMachineId,
            now
        );
        if (!onlineCheck.allowed && (onlineCheck.graceExpired || onlineCheck.clockSkew) && !onlineCheck.suspended && onlineSvc.getGatewayUrl()) {
            const autoRenew = await onlineSvc.tryAutoRenewIfExpired(activeLicense, effectiveMachineId, onlineCheck);
            if (autoRenew.record) activeLicense = autoRenew.record;
            if (autoRenew.policy) onlineCheck = autoRenew.policy;
        }
        if (!onlineCheck.allowed) {
            terminalLicenseCache.delete(cacheKey);
            terminalLicenseCache.delete(terminalId);
            return res.status(403).json({
                error: onlineCheck.code || 'licencia_verificacion_requerida',
                suspended: Boolean(onlineCheck.suspended),
                graceExpired: Boolean(onlineCheck.graceExpired),
                status: onlineCheck.status || 'suspended',
                reason: onlineCheck.reason,
                message: onlineCheck.reason,
                graceUntil: onlineCheck.graceUntil || null,
                machineId: terminalId,
                serverMachineId
            });
        }

        // Update Cache (separado por HOST vs CLIENT para impedir que un terminal spoofeado reutilice entrada del servidor)
        terminalLicenseCache.set(cacheKey, {
            license: activeLicense,
            isInherited: isInheritedFromServer,
            graceUntilMs: onlineCheck.graceUntil ? Date.parse(onlineCheck.graceUntil) : null,
            cachedAt: now
        });

        // License is valid, proceed
        req.license = activeLicense;
        req.isInheritedLicense = isInheritedFromServer;
        next();
    } catch (error) {
        console.error('LicenseMiddleware Error:', error);
        res.status(500).json({ error: 'error_interno_licencia', message: 'Error al verificar la licencia' });
    }
};

const clearLicenseCache = (terminalId = null) => {
    if (terminalId) {
        terminalLicenseCache.delete(terminalId);
        terminalLicenseCache.delete(`HOST:${terminalId}`);
        terminalLicenseCache.delete(`CLIENT:${terminalId}`);
        for (const activeMap of activeRemoteRegistersByLicense.values()) {
            activeMap.delete(terminalId);
        }
    } else {
        terminalLicenseCache.clear();
        activeRemoteRegistersByLicense.clear();
    }
};

module.exports = { verifyLicense, clearLicenseCache, enforceMaxRegistersLimit };
