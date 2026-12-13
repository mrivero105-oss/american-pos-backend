const fs = require('fs');
const path = require('path');
const axios = require('axios');
const { Op } = require('sequelize');
const { BASE_PATH, SETTINGS_FILE } = require('../config/paths');
const SecretVault = require('../config/secretVault');
const licenseUtils = require('../utils/licenseUtils');

const clearLicenseCacheSafe = (machineId = null) => {
    try {
        const { clearLicenseCache } = require('../middleware/licenseMiddleware');
        if (typeof clearLicenseCache === 'function') {
            clearLicenseCache(machineId);
        }
    } catch (_) {}
};

const DAY_MS = 24 * 60 * 60 * 1000;
const CLOCK_SKEW_TOLERANCE_MS = 60 * 60 * 1000; // 1 hora de tolerancia ante cambios menores de zona/NTP
const AUTO_RENEW_OFFLINE_COOLDOWN_MS = 30 * 1000; // Evitar ráfagas de timeouts cuando realmente no hay internet
const MAX_TERMINALS_PER_CYCLE = 25;

class OnlineLicenseService {
    constructor() {
        this.io = null;
        this.intervalTimer = null;
        this.startupTimer = null;
        this.inFlightSyncs = new Map();
        this.recentlySeenMachineIds = new Set();
        this.lastAutoRenewFailAt = new Map();
    }

    trackActiveMachineId(machineId) {
        const clean = String(machineId || '').trim();
        if (!clean) return;
        if (this.recentlySeenMachineIds.size >= 100 && !this.recentlySeenMachineIds.has(clean)) {
            const oldest = this.recentlySeenMachineIds.values().next().value;
            if (oldest) this.recentlySeenMachineIds.delete(oldest);
        }
        this.recentlySeenMachineIds.add(clean);
    }

    _isIsolatedEnv() {
        return (
            process.env.ISAAC_TEST_ISOLATED === '1' ||
            process.env.NODE_ENV === 'test' ||
            process.env.DISABLE_BACKGROUND_WORKERS === 'true'
        );
    }

    getDefaultGraceDays() {
        const parsed = parseInt(process.env.LICENSE_OFFLINE_GRACE_DAYS || '7', 10);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : 7;
    }

    getGatewayUrl(explicitUrl = null) {
        // PRIORIDAD ABSOLUTA DEL PROVEEDOR: LOCKED_LICENSE_GATEWAY_URL jamás puede ser evadida por cloud_license_config.json local
        const lockedFromEnv = process.env.LOCKED_LICENSE_GATEWAY_URL;
        if (lockedFromEnv && String(lockedFromEnv).trim()) {
            return String(lockedFromEnv).trim().replace(/\/+$/, '');
        }
        if (explicitUrl && typeof explicitUrl === 'string' && explicitUrl.trim()) {
            return explicitUrl.trim().replace(/\/+$/, '');
        }
        try {
            const cfgPath = path.join(BASE_PATH, 'cloud_license_config.json');
            if (fs.existsSync(cfgPath)) {
                const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
                if (typeof parsed?.gatewayUrl === 'string') {
                    return parsed.gatewayUrl.trim().replace(/\/+$/, '');
                }
            }
        } catch (_) {}
        const fromEnv = process.env.LICENSE_GATEWAY_URL || SecretVault.getSecret('LICENSE_GATEWAY_URL') || '';
        if (fromEnv && fromEnv.trim()) {
            return fromEnv.trim().replace(/\/+$/, '');
        }
        return '';
    }

    _recordOfflineClockWatermark(licenseRecord, nowMs) {
        try {
            if (!licenseRecord || typeof licenseRecord.update !== 'function') return;
            const meta = (licenseRecord.meta && typeof licenseRecord.meta === 'object') ? licenseRecord.meta : {};
            const prevWatermark = Number(meta.onlineSync?.maxObservedLocalMs || 0);
            // Avanzar marca monotónica en BD al menos cada 5 minutos de reloj local (impide congelar/atrasar reloj offline)
            const WATERMARK_STEP_MS = 5 * 60 * 1000;
            if (nowMs > prevWatermark + WATERMARK_STEP_MS) {
                const nextMeta = {
                    ...meta,
                    onlineSync: {
                        ...(meta.onlineSync || {}),
                        maxObservedLocalMs: nowMs
                    }
                };
                licenseRecord.meta = nextMeta;
                licenseRecord.update({ meta: nextMeta }).catch(() => {});
            }
        } catch (_) {}
    }

    saveGatewayUrl(gatewayUrl) {
        const clean = String(gatewayUrl || '').trim().replace(/\/+$/, '');
        if (clean && !/^https?:\/\//i.test(clean)) {
            throw new Error('La URL del servidor de licencias debe iniciar con http:// o https://');
        }
        if (!fs.existsSync(BASE_PATH)) {
            fs.mkdirSync(BASE_PATH, { recursive: true });
        }
        const cfgPath = path.join(BASE_PATH, 'cloud_license_config.json');
        const payload = {
            gatewayUrl: clean,
            updatedAt: new Date().toISOString()
        };
        const tmpPath = `${cfgPath}.tmp`;
        fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(tmpPath, cfgPath);
        return clean;
    }

    _getBusinessLabel() {
        try {
            if (fs.existsSync(SETTINGS_FILE)) {
                const settings = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
                const comp = settings['2'] || settings['default'] || Object.values(settings)[0] || {};
                return comp?.businessInfo?.name || comp?.businessName || 'Isaac POS';
            }
        } catch (_) {}
        return 'Isaac POS';
    }

    /**
     * Evalúa localmente si una licencia permite operar según el último lease firmado en línea
     * y los días de gracia offline configurados. No requiere internet en cada request.
     */
    evaluateLocalLicenseWithOnlinePolicy(licenseRecord, machineId, now = Date.now(), options = {}) {
        if (!licenseRecord) {
            return {
                allowed: false,
                code: 'licencia_requerida',
                reason: 'No hay una licencia registrada para este equipo.'
            };
        }

        const meta = (licenseRecord.meta && typeof licenseRecord.meta === 'object') ? licenseRecord.meta : {};
        const recordStatus = String(licenseRecord.status || '').toLowerCase();

        if (recordStatus === 'suspended' || recordStatus === 'revoked') {
            return {
                allowed: false,
                code: 'licencia_suspendida',
                status: recordStatus,
                suspended: true,
                reason: meta.suspensionReason || meta.onlineLease?.reason || 'Licencia suspendida por el proveedor. Verifica tu estado de cuenta o contacta a soporte.'
            };
        }

        if (licenseRecord.expiresAt) {
            const dbExpMs = Date.parse(licenseRecord.expiresAt);
            if (Number.isFinite(dbExpMs) && now > dbExpMs) {
                return {
                    allowed: false,
                    code: 'licencia_suspendida',
                    status: 'suspended',
                    suspended: true,
                    expired: true,
                    reason: 'La licencia de este terminal ha expirado. Contacta al proveedor para renovarla.'
                };
            }
        }

        const gatewayUrl = options.gatewayUrl !== undefined ? options.gatewayUrl : this.getGatewayUrl();
        const onlineRequired = Boolean(gatewayUrl) || Boolean(meta.requiresOnlineValidation);
        const defaultGraceDays = Number.isFinite(Number(options.graceDays))
            ? Number(options.graceDays)
            : this.getDefaultGraceDays();

        const leaseToken = meta.onlineLeaseToken;
        if (leaseToken) {
            const leaseCheck = licenseUtils.verifyRemoteLeaseToken(leaseToken, machineId);
            if (!leaseCheck.valid) {
                if (onlineRequired) {
                    return {
                        allowed: false,
                        code: 'licencia_verificacion_requerida',
                        graceExpired: true,
                        reason: 'La prueba de validación en línea local es inválida. Conecta el equipo a internet para validar tu licencia.'
                    };
                }
                return { allowed: true, onlineVerified: false, mode: 'legacy_fallback' };
            }

            const lease = leaseCheck.lease;
            if (lease.status === 'suspended' || lease.status === 'revoked') {
                return {
                    allowed: false,
                    code: 'licencia_suspendida',
                    status: lease.status,
                    suspended: true,
                    reason: lease.reason || 'Licencia suspendida por el proveedor.',
                    lease
                };
            }

            if (lease.expMs && now > lease.expMs) {
                return {
                    allowed: false,
                    code: 'licencia_suspendida',
                    status: 'suspended',
                    suspended: true,
                    expired: true,
                    reason: 'La licencia del sistema ha vencido. Contacta al proveedor para renovarla.',
                    lease
                };
            }

            if (lease.serverTime && (now + CLOCK_SKEW_TOLERANCE_MS < lease.serverTime)) {
                return {
                    allowed: false,
                    code: 'licencia_verificacion_requerida',
                    graceExpired: true,
                    clockSkew: true,
                    reason: 'El reloj del sistema es anterior a la última validación en línea. Corrige la fecha u obtén verificación online.',
                    lease
                };
            }

            if (meta.onlineSync?.maxObservedLocalMs && (now + CLOCK_SKEW_TOLERANCE_MS < Number(meta.onlineSync.maxObservedLocalMs))) {
                return {
                    allowed: false,
                    code: 'licencia_verificacion_requerida',
                    graceExpired: true,
                    clockSkew: true,
                    reason: 'Se detectó retroceso en la fecha del sistema respecto al último uso registrado. Conecta el equipo a internet para validar tu licencia.',
                    lease
                };
            }

            if (lease.graceUntil && now > lease.graceUntil) {
                return {
                    allowed: false,
                    code: 'licencia_verificacion_requerida',
                    graceExpired: true,
                    reason: `Se agotó el periodo de gracia offline (${lease.graceDays} días). Conecta el equipo a internet y pulsa "Verificar Estado en Línea".`,
                    graceUntil: new Date(lease.graceUntil).toISOString(),
                    graceDays: lease.graceDays,
                    lease
                };
            }

            if (options.nowMs === undefined) {
                this._recordOfflineClockWatermark(licenseRecord, now);
            }

            return {
                allowed: true,
                onlineVerified: true,
                status: 'active',
                graceDays: lease.graceDays,
                graceUntil: lease.graceUntil ? new Date(lease.graceUntil).toISOString() : null,
                lastSyncAt: meta.onlineSync?.lastHeartbeatAt || (lease.iat ? new Date(lease.iat).toISOString() : null),
                lease
            };
        }

        if (!onlineRequired) {
            return {
                allowed: true,
                onlineVerified: false,
                mode: 'offline_only',
                status: 'active'
            };
        }

        const anchorIso = licenseRecord.activatedAt || licenseRecord.createdAt;
        const anchorMs = anchorIso ? Date.parse(anchorIso) : NaN;
        const baseMs = Number.isFinite(anchorMs) ? anchorMs : now;
        const initialGraceUntil = baseMs + (defaultGraceDays * DAY_MS);

        if (meta.onlineSync?.maxObservedLocalMs && (now + CLOCK_SKEW_TOLERANCE_MS < Number(meta.onlineSync.maxObservedLocalMs))) {
            return {
                allowed: false,
                code: 'licencia_verificacion_requerida',
                graceExpired: true,
                clockSkew: true,
                reason: 'Cambio anómalo en la fecha del sistema. Conecta el equipo a internet para validar tu licencia.'
            };
        }

        if (now > initialGraceUntil) {
            return {
                allowed: false,
                code: 'licencia_verificacion_requerida',
                graceExpired: true,
                graceDays: defaultGraceDays,
                graceUntil: new Date(initialGraceUntil).toISOString(),
                reason: `Han transcurrido más de ${defaultGraceDays} días sin completar la primera verificación en línea. Conecta el equipo a internet.`
            };
        }

        if (options.nowMs === undefined) {
            this._recordOfflineClockWatermark(licenseRecord, now);
        }

        return {
            allowed: true,
            onlineVerified: false,
            pendingFirstHeartbeat: true,
            status: 'active',
            graceDays: defaultGraceDays,
            graceUntil: new Date(initialGraceUntil).toISOString()
        };
    }

    /**
     * Consulta al Gateway central de licencias y persiste el lease RSA-2048 firmado en la licencia local.
     * Deduplica peticiones concurrentes por (gatewayUrl, machineId) sin bloquear otras terminales.
     */
    async syncHeartbeat(targetMachineId = null, options = {}) {
        const allowInTest = Boolean(options.gatewayUrl) || process.env.ALLOW_ONLINE_LICENSE_TEST === '1';
        if (this._isIsolatedEnv() && !allowInTest) {
            return { success: false, skipped: true, reason: 'Entorno aislado/test' };
        }

        const gatewayUrl = this.getGatewayUrl(options.gatewayUrl);
        if (!gatewayUrl) {
            return { success: false, skipped: true, reason: 'LICENSE_GATEWAY_URL no configurada' };
        }

        const serverMachineId = await licenseUtils.getMachineId();
        const machineId = String(targetMachineId || serverMachineId).trim();
        const flightKey = `${gatewayUrl}|${machineId}`;

        if (this.inFlightSyncs.has(flightKey)) {
            return await this.inFlightSyncs.get(flightKey);
        }

        const runPromise = (async () => {
            try {
                const { License } = require('../database/models');

                let localLicense = await License.findOne({
                    where: {
                        machineId,
                        status: { [Op.in]: ['active', 'suspended'] }
                    },
                    order: [['createdAt', 'DESC'], ['updatedAt', 'DESC']]
                });
                if (!localLicense) {
                    localLicense = await License.findOne({
                        where: {
                            machineId,
                            status: 'revoked'
                        },
                        order: [['createdAt', 'DESC'], ['updatedAt', 'DESC']]
                    });
                }

                const payload = {
                    machineId,
                    serverMachineId,
                    businessName: options.businessName || this._getBusinessLabel(),
                    appVersion: (() => { try { return require('../package.json').version || '24.5.2'; } catch (_) { return '24.5.2'; } })(),
                    localStatus: localLicense?.status || 'none',
                    licenseKey: localLicense?.licenseKey || undefined,
                    clientTimeMs: Date.now()
                };

                const httpPost = options.httpPost || ((url, body, cfg) => axios.post(url, body, cfg));
                const timeoutMs = Number(options.timeoutMs || 6000);
                const isLoopbackGateway = (() => {
                    try {
                        const host = new URL(gatewayUrl).hostname.toLowerCase();
                        return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
                    } catch (_) {
                        return false;
                    }
                })();
                const resp = await httpPost(`${gatewayUrl}/heartbeat`, payload, {
                    headers: { 'Content-Type': 'application/json' },
                    timeout: timeoutMs,
                    ...(isLoopbackGateway ? { proxy: false } : {})
                });

                const resData = resp?.data || {};
                if (!resData.leaseToken) {
                    return {
                        success: false,
                        error: resData.error || 'El servidor de licencias no devolvió un leaseToken firmado.'
                    };
                }

                const verifyRes = licenseUtils.verifyRemoteLeaseToken(resData.leaseToken, machineId);
                if (!verifyRes.valid) {
                    return {
                        success: false,
                        tampered: true,
                        error: verifyRes.message
                    };
                }

                const lease = verifyRes.lease;
                const prevStatus = localLicense?.status || null;
                const nowIso = new Date().toISOString();

                if (localLicense) {
                    const prevMeta = (localLicense.meta && typeof localLicense.meta === 'object') ? localLicense.meta : {};
                    const nextMeta = {
                        ...prevMeta,
                        requiresOnlineValidation: true,
                        onlineLease: lease,
                        onlineLeaseToken: resData.leaseToken,
                        suspensionReason: lease.status === 'active' ? null : (lease.reason || 'Licencia suspendida por el proveedor.'),
                        onlineSync: {
                            ...(prevMeta.onlineSync || {}),
                            gatewayUrl,
                            lastHeartbeatAt: nowIso,
                            lastServerTimeMs: lease.serverTime,
                            maxObservedLocalMs: Math.max(Number(prevMeta.onlineSync?.maxObservedLocalMs || 0), Date.now())
                        }
                    };

                    await localLicense.update({
                        status: lease.status,
                        meta: nextMeta
                    });
                }

                this.lastAutoRenewFailAt.delete(machineId);

                if (machineId === serverMachineId) {
                    clearLicenseCacheSafe();
                } else {
                    clearLicenseCacheSafe(machineId);
                }

                if (this.io && typeof this.io.emit === 'function' && prevStatus !== lease.status) {
                    this.io.emit('license_status_changed', {
                        machineId,
                        status: lease.status,
                        reason: lease.reason || null,
                        graceUntil: lease.graceUntil ? new Date(lease.graceUntil).toISOString() : null
                    });
                }

                return {
                    success: true,
                    machineId,
                    status: lease.status,
                    reason: lease.reason || null,
                    graceDays: lease.graceDays,
                    graceUntil: lease.graceUntil ? new Date(lease.graceUntil).toISOString() : null,
                    lease
                };
            } catch (err) {
                return {
                    success: false,
                    offline: true,
                    error: err?.response?.data?.error || err.message || 'No se pudo conectar al servidor de licencias'
                };
            }
        })();

        this.inFlightSyncs.set(flightKey, runPromise);
        try {
            return await runPromise;
        } finally {
            if (this.inFlightSyncs.get(flightKey) === runPromise) {
                this.inFlightSyncs.delete(flightKey);
            }
        }
    }

    /**
     * Si una licencia está bloqueada únicamente por vencimiento de gracia offline o desfase de reloj,
     * intenta renovarla automáticamente una vez contra el Gateway (con cooldown ante fallos de red)
     * para evitar bloqueos falsos cuando el equipo SÍ tiene Internet.
     */
    async tryAutoRenewIfExpired(licenseRecord, machineId, policy, options = {}) {
        if (!licenseRecord || !machineId || !policy || policy.allowed || policy.suspended) {
            return { attempted: false, renewed: false, record: licenseRecord, policy };
        }
        if (!policy.graceExpired && !policy.clockSkew) {
            return { attempted: false, renewed: false, record: licenseRecord, policy };
        }

        const allowInTest = Boolean(options.gatewayUrl) || process.env.ALLOW_ONLINE_LICENSE_TEST === '1';
        if (this._isIsolatedEnv() && !allowInTest) {
            return { attempted: false, renewed: false, record: licenseRecord, policy };
        }

        const gatewayUrl = this.getGatewayUrl(options.gatewayUrl);
        if (!gatewayUrl) {
            return { attempted: false, renewed: false, record: licenseRecord, policy };
        }

        const cooldownMs = Number.isFinite(Number(options.cooldownMs))
            ? Number(options.cooldownMs)
            : AUTO_RENEW_OFFLINE_COOLDOWN_MS;
        const lastFailAt = this.lastAutoRenewFailAt.get(machineId) || 0;
        if (!options.force && lastFailAt && (Date.now() - lastFailAt) < cooldownMs) {
            return { attempted: false, renewed: false, cooldownActive: true, record: licenseRecord, policy };
        }

        const syncRes = await this.syncHeartbeat(machineId, {
            ...options,
            timeoutMs: Number(options.timeoutMs || 4500)
        });

        if (syncRes.offline) {
            this.lastAutoRenewFailAt.set(machineId, Date.now());
            return { attempted: true, renewed: false, syncRes, record: licenseRecord, policy };
        }

        if (!syncRes.success) {
            return { attempted: true, renewed: false, syncRes, record: licenseRecord, policy };
        }

        this.lastAutoRenewFailAt.delete(machineId);
        let refreshedRecord = licenseRecord;
        try {
            const { License } = require('../database/models');
            if (licenseRecord.id) {
                const fresh = await License.findByPk(licenseRecord.id);
                if (fresh) refreshedRecord = fresh;
            }
        } catch (_) {}

        const nextPolicy = this.evaluateLocalLicenseWithOnlinePolicy(
            refreshedRecord,
            machineId,
            Date.now(),
            options
        );
        return {
            attempted: true,
            renewed: Boolean(nextPolicy.allowed),
            syncRes,
            record: refreshedRecord,
            policy: nextPolicy
        };
    }

    /**
     * Sincroniza en segundo plano la licencia del servidor principal y todas las licencias
     * individuales (TERM-...) activas/suspendidas con política online o uso reciente.
     */
    async syncAllActiveLicenses(options = {}) {
        const allowInTest = Boolean(options.gatewayUrl) || process.env.ALLOW_ONLINE_LICENSE_TEST === '1';
        if (this._isIsolatedEnv() && !allowInTest) {
            return { success: false, skipped: true, reason: 'Entorno aislado/test', results: [] };
        }

        const gatewayUrl = this.getGatewayUrl(options.gatewayUrl);
        if (!gatewayUrl) {
            return { success: false, skipped: true, reason: 'LICENSE_GATEWAY_URL no configurada', results: [] };
        }

        const serverMachineId = await licenseUtils.getMachineId();
        const targets = [];
        const seenIds = new Set();
        const now = Date.now();

        try {
            const { License } = require('../database/models');
            const rows = await License.findAll({
                where: { status: { [Op.in]: ['active', 'suspended'] } },
                order: [['createdAt', 'DESC'], ['updatedAt', 'DESC']]
            });

            const candidates = [];
            for (const row of rows) {
                const mid = String(row.machineId || '').trim();
                if (!mid || seenIds.has(mid)) continue;
                seenIds.add(mid);
                if (mid === serverMachineId) continue;

                if (row.expiresAt) {
                    const expMs = Date.parse(row.expiresAt);
                    if (Number.isFinite(expMs) && expMs < now) continue;
                }

                const meta = (row.meta && typeof row.meta === 'object') ? row.meta : {};
                const hasOnlinePolicy = Boolean(meta.onlineLeaseToken || meta.requiresOnlineValidation);
                const isRecentlySeen = this.recentlySeenMachineIds.has(mid);
                if (!hasOnlinePolicy && !isRecentlySeen) continue;

                const graceUntilMs = Number(meta.onlineLease?.graceUntil || 0);
                candidates.push({ mid, graceUntilMs });
            }

            // Priorizar terminales cuya gracia offline está más próxima a vencer (o ya vencida)
            candidates.sort((a, b) => a.graceUntilMs - b.graceUntilMs);
            targets.push(serverMachineId);
            for (const c of candidates.slice(0, Math.max(0, MAX_TERMINALS_PER_CYCLE - 1))) {
                targets.push(c.mid);
            }
        } catch (_) {
            targets.push(serverMachineId);
        }

        const results = [];
        for (const mid of targets) {
            const res = await this.syncHeartbeat(mid, options);
            results.push({ machineId: mid, ...res });
            // Si el Gateway es inalcanzable (sin Internet), abortar el resto del ciclo para no acumular timeouts
            if (res.offline) {
                break;
            }
        }

        return {
            success: results.some((r) => r.success),
            syncedCount: results.filter((r) => r.success).length,
            totalTargets: targets.length,
            results
        };
    }

    start(io = null, intervalMs = 15 * 60 * 1000) {
        if (io) this.io = io;
        if (this._isIsolatedEnv()) {
            return;
        }
        if (this.intervalTimer) return;

        this.startupTimer = setTimeout(() => {
            this.syncAllActiveLicenses().catch(() => {});
        }, 10000);
        if (typeof this.startupTimer.unref === 'function') this.startupTimer.unref();

        this.intervalTimer = setInterval(() => {
            this.syncAllActiveLicenses().catch(() => {});
        }, intervalMs);
        if (typeof this.intervalTimer.unref === 'function') this.intervalTimer.unref();
    }

    stop() {
        if (this.startupTimer) {
            clearTimeout(this.startupTimer);
            this.startupTimer = null;
        }
        if (this.intervalTimer) {
            clearInterval(this.intervalTimer);
            this.intervalTimer = null;
        }
        this.lastAutoRenewFailAt.clear();
    }
}

module.exports = new OnlineLicenseService();
