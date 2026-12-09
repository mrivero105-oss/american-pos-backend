const express = require('express');
const router = express.Router();
const { sequelize } = require('../database/models');
const validate = require('../middleware/validate');
const { telemetryOtaStatsSchema, telemetryMobileEventsSchema } = require('../schemas/miscRoutesSchema');

const SENSITIVE_KEY_PATTERN = /(pass(word)?|token|jwt|secret|pin|synckey|auth(orization)?|cookie|apikey|api_key|email|phone|telefono|celular|cedula|dni|rif|credit|card)/i;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

// La tabla mobile_telemetry_events y sus permisos GRANT/RLS se aprovisionan en database/schemaMigrator.js
async function ensureTelemetryTable() {
    return true;
}

function scrubStringPii(value) {
    return String(value)
        .replace(JWT_PATTERN, '[REDACTED_JWT]')
        .replace(BEARER_PATTERN, 'Bearer [REDACTED]')
        .replace(EMAIL_PATTERN, '[REDACTED_EMAIL]')
        .slice(0, 2000);
}

function sanitizeTelemetryValue(value, depth = 0) {
    if (value === null || value === undefined) return null;
    if (depth > 4) return '[TRUNCATED]';
    if (typeof value === 'string') return scrubStringPii(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) {
        return value.slice(0, 25).map((item) => sanitizeTelemetryValue(item, depth + 1));
    }
    if (typeof value === 'object') {
        const clean = {};
        const entries = Object.entries(value).slice(0, 40);
        for (const [key, val] of entries) {
            if (SENSITIVE_KEY_PATTERN.test(key)) {
                clean[key] = '[REDACTED]';
            } else {
                clean[key] = sanitizeTelemetryValue(val, depth + 1);
            }
        }
        return clean;
    }
    return String(value).slice(0, 256);
}

function normalizeTerminalId(req, bodyVal) {
    const raw = String(bodyVal || req.headers['x-terminal-id'] || 'unknown').trim();
    return raw.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 120) || 'unknown';
}

function normalizeCompanyId(req) {
    const raw = String(req.user?.companyId || req.headers['x-company-id'] || '2').trim();
    return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 60) || '2';
}

function normalizeSeverity(val) {
    const s = String(val || 'info').trim().toLowerCase();
    return ['debug', 'info', 'warn', 'error', 'fatal'].includes(s) ? s : 'info';
}

function normalizeChannel(val) {
    return String(val || 'stable').trim().toLowerCase() === 'canary' ? 'canary' : 'stable';
}

function normalizeDistribution(val) {
    const d = String(val || 'enterpriseDirect').trim();
    return d === 'playStore' ? 'playStore' : 'enterpriseDirect';
}

// POST /telemetry/ota-stats — Telemetría de adopción OTA (statsUrl real)
router.post('/ota-stats', validate(telemetryOtaStatsSchema), async (req, res) => {
    try {
        await ensureTelemetryTable();
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const companyId = normalizeCompanyId(req);
        const terminalId = normalizeTerminalId(req, body.terminalId);
        const status = String(body.status || 'checked').trim().toLowerCase().slice(0, 40);
        const apkVersionCode = Math.max(0, Number.parseInt(body.apkVersionCode || req.headers['x-apk-version-code'] || '0', 10) || 0);
        const otaVersion = String(body.targetVersion || body.currentVersion || body.otaVersion || '').trim().slice(0, 64);
        const otaChannel = normalizeChannel(body.channel || body.otaChannel);
        const distribution = normalizeDistribution(body.distribution || req.headers['x-distribution-channel']);
        const severity = (status === 'failed' || status === 'blocked_min_apk' || status === 'blocked_api_major') ? 'warn' : 'info';

        const sanitizedPayload = sanitizeTelemetryValue({
            status,
            currentVersion: body.currentVersion || '',
            targetVersion: body.targetVersion || '',
            source: body.source || '',
            requiredApkVersionCode: Number(body.requiredApkVersionCode || 0) || 0,
            errorCode: body.errorCode || '',
            message: body.message || ''
        });

        await sequelize.query(
            `INSERT INTO mobile_telemetry_events
                ("companyId", "terminalId", "eventType", severity, "apkVersionCode", "otaVersion", "otaChannel", distribution, payload, "createdAt")
             VALUES (:companyId, :terminalId, 'ota_adoption', :severity, :apkVersionCode, :otaVersion, :otaChannel, :distribution, CAST(:payload AS jsonb), NOW())`,
            {
                replacements: {
                    companyId,
                    terminalId,
                    severity,
                    apkVersionCode,
                    otaVersion,
                    otaChannel,
                    distribution,
                    payload: JSON.stringify(sanitizedPayload)
                }
            }
        );

        res.status(202).json({ accepted: true, status, channel: otaChannel });
    } catch (err) {
        console.warn('[TELEMETRY] Error guardando ota-stats:', err?.message);
        res.status(500).json({ error: 'No se pudo registrar estadística OTA' });
    }
});

// POST /telemetry/mobile-events — Crashes nativos/JS, ANR, LMK y chequeos de integridad de dispositivo
router.post('/mobile-events', validate(telemetryMobileEventsSchema), async (req, res) => {
    try {
        await ensureTelemetryTable();
        const body = req.body && typeof req.body === 'object' ? req.body : {};
        const rawEvents = Array.isArray(body.events) ? body.events : [body];
        if (rawEvents.length === 0) {
            return res.status(400).json({ error: 'Sin eventos de telemetría' });
        }

        const allowedTypes = new Set(['crash', 'anr', 'lmk', 'js_error', 'device_security', 'ota_adoption', 'heartbeat']);
        const companyId = normalizeCompanyId(req);
        const batch = rawEvents.slice(0, 25);
        let stored = 0;

        for (const item of batch) {
            if (!item || typeof item !== 'object') continue;
            const rawType = String(item.eventType || item.type || 'heartbeat').trim().toLowerCase();
            const eventType = allowedTypes.has(rawType) ? rawType : 'heartbeat';
            const terminalId = normalizeTerminalId(req, item.terminalId || body.terminalId);
            const apkVersionCode = Math.max(0, Number.parseInt(item.apkVersionCode || body.apkVersionCode || req.headers['x-apk-version-code'] || '0', 10) || 0);
            const otaVersion = String(item.otaVersion || body.otaVersion || '').trim().slice(0, 64);
            const otaChannel = normalizeChannel(item.otaChannel || body.otaChannel);
            const distribution = normalizeDistribution(item.distribution || body.distribution || req.headers['x-distribution-channel']);
            const severity = normalizeSeverity(item.severity || (eventType === 'crash' || eventType === 'anr' || eventType === 'lmk' ? 'error' : 'info'));
            const payload = sanitizeTelemetryValue(item.payload || {
                message: item.message || '',
                stack: item.stack || '',
                model: item.model || '',
                sdkInt: item.sdkInt || 0,
                isRooted: item.isRooted,
                isDebuggable: item.isDebuggable,
                isEmulator: item.isEmulator
            });

            await sequelize.query(
                `INSERT INTO mobile_telemetry_events
                    ("companyId", "terminalId", "eventType", severity, "apkVersionCode", "otaVersion", "otaChannel", distribution, payload, "createdAt")
                 VALUES (:companyId, :terminalId, :eventType, :severity, :apkVersionCode, :otaVersion, :otaChannel, :distribution, CAST(:payload AS jsonb), NOW())`,
                {
                    replacements: {
                        companyId,
                        terminalId,
                        eventType,
                        severity,
                        apkVersionCode,
                        otaVersion,
                        otaChannel,
                        distribution,
                        payload: JSON.stringify(payload)
                    }
                }
            );
            stored++;
        }

        res.status(202).json({ accepted: true, stored });
    } catch (err) {
        console.warn('[TELEMETRY] Error guardando mobile-events:', err?.message);
        res.status(500).json({ error: 'No se pudieron registrar eventos de telemetría móvil' });
    }
});

// GET /telemetry/fleet-summary — Resumen ejecutivo de flota para dueño/soporte
router.get('/fleet-summary', async (req, res) => {
    try {
        const role = String(req.user?.role || '').toLowerCase();
        const canManage = role === 'admin' || role === 'superadmin' || Boolean(req.user?.permissions?.canManageSettings);
        if (!canManage) {
            return res.status(403).json({ error: 'Acceso restringido a administradores.' });
        }

        await ensureTelemetryTable();
        const companyId = normalizeCompanyId(req);
        const days = Math.min(90, Math.max(1, Number.parseInt(req.query.days || '30', 10) || 30));

        const [rows] = await sequelize.query(
            `SELECT id, "terminalId", "eventType", severity, "apkVersionCode", "otaVersion", "otaChannel", distribution, payload, "createdAt"
             FROM mobile_telemetry_events
             WHERE "companyId" = :companyId
               AND "createdAt" >= NOW() - (:days || ' days')::interval
             ORDER BY "createdAt" DESC
             LIMIT 1000`,
            { replacements: { companyId, days: String(days) } }
        );

        const devicesByTerminal = new Map();
        const otaStatusCounts = {};
        const byChannel = { stable: 0, canary: 0 };
        const byDistribution = { enterpriseDirect: 0, playStore: 0 };
        const recentCrashes = [];
        let securityWarnings = 0;

        for (const row of rows) {
            if (!devicesByTerminal.has(row.terminalId)) {
                devicesByTerminal.set(row.terminalId, {
                    terminalId: row.terminalId,
                    apkVersionCode: row.apkVersionCode,
                    otaVersion: row.otaVersion,
                    otaChannel: row.otaChannel,
                    distribution: row.distribution,
                    lastSeenAt: row.createdAt
                });
                byChannel[row.otaChannel] = (byChannel[row.otaChannel] || 0) + 1;
                byDistribution[row.distribution] = (byDistribution[row.distribution] || 0) + 1;
            }
            if (row.eventType === 'ota_adoption') {
                const st = String(row.payload?.status || 'unknown');
                otaStatusCounts[st] = (otaStatusCounts[st] || 0) + 1;
            }
            if (['crash', 'anr', 'lmk', 'js_error'].includes(row.eventType) && recentCrashes.length < 20) {
                recentCrashes.push({
                    id: row.id,
                    terminalId: row.terminalId,
                    eventType: row.eventType,
                    severity: row.severity,
                    apkVersionCode: row.apkVersionCode,
                    otaVersion: row.otaVersion,
                    message: row.payload?.message || '',
                    stack: row.payload?.stack || '',
                    createdAt: row.createdAt
                });
            }
            if (row.eventType === 'device_security' && (row.payload?.isRooted || row.payload?.isDebuggable)) {
                securityWarnings++;
            }
        }

        res.json({
            companyId,
            windowDays: days,
            activeDevicesCount: devicesByTerminal.size,
            devices: Array.from(devicesByTerminal.values()),
            byChannel,
            byDistribution,
            otaStatusCounts,
            securityWarnings,
            recentCrashes
        });
    } catch (err) {
        console.warn('[TELEMETRY] Error generando fleet-summary:', err?.message);
        res.status(500).json({ error: 'Error consultando resumen de flota' });
    }
});

module.exports = router;
module.exports.sanitizeTelemetryValue = sanitizeTelemetryValue;
module.exports.scrubStringPii = scrubStringPii;
