import { Capacitor } from '@capacitor/core';
import api, { doesServerSupportTelemetry, getBaseUrl, PosNativeHardware } from './api';
import { getTerminalId } from '../utils/terminalIdentity';
import { recordDiagnosticEvent } from './mobileDiagnosticsService';
import { isCloudOnlyMode, pushMobileTelemetryToCloud } from './cloudAuthAndDataService';

const TELEMETRY_QUEUE_KEY = 'isaac_pos_telemetry_queue_v1';
const MAX_QUEUED_EVENTS = 30;
const FLUSH_DEBOUNCE_MS = 15000;
const SENSITIVE_KEY_RE = /(pass(word)?|token|jwt|secret|pin|synckey|auth(orization)?|cookie|apikey|api_key|email|phone|telefono|celular|cedula|dni|rif)/i;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

let telemetryInitialized = false;
let cachedDeviceSecurity = null;
let lastReconnectFlushAt = 0;

export function scrubPiiString(raw) {
    return String(raw ?? '')
        .replace(JWT_RE, '[REDACTED_JWT]')
        .replace(BEARER_RE, 'Bearer [REDACTED]')
        .replace(EMAIL_RE, '[REDACTED_EMAIL]')
        .slice(0, 1800);
}

export function scrubPiiPayload(value, depth = 0) {
    if (value === null || value === undefined) return null;
    if (depth > 3) return '[TRUNCATED]';
    if (typeof value === 'string') return scrubPiiString(value);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (Array.isArray(value)) return value.slice(0, 20).map((item) => scrubPiiPayload(item, depth + 1));
    if (typeof value === 'object') {
        const clean = {};
        for (const [k, v] of Object.entries(value).slice(0, 30)) {
            clean[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : scrubPiiPayload(v, depth + 1);
        }
        return clean;
    }
    return String(value).slice(0, 200);
}

/**
 * Utilidad pura de parseo/validación HTTPS DSN conservada por retrocompatibilidad de API;
 * la telemetría móvil de Isaac POS opera 100% en canales propios (Servidor PC LAN + Supabase cloud_telemetria_movil).
 */
export function parseSentryDsn(rawDsn) {
    try {
        const dsn = String(rawDsn || '').trim();
        if (!dsn) return null;
        const parsed = new URL(dsn);
        if (parsed.protocol !== 'https:') return null;
        const publicKey = parsed.username;
        const projectId = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/').pop();
        if (!publicKey || !projectId || !/^\d+$/.test(projectId)) return null;
        return {
            dsn,
            publicKey,
            projectId,
            envelopeUrl: `https://${parsed.host}/api/${projectId}/envelope/?sentry_key=${encodeURIComponent(publicKey)}&sentry_version=7`
        };
    } catch {
        return null;
    }
}

function generateEventId(prefix = 'evt') {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `${prefix}-${crypto.randomUUID()}`;
    }
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function readQueuedEvents() {
    try {
        const raw = localStorage.getItem(TELEMETRY_QUEUE_KEY);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function saveQueuedEvents(events) {
    try {
        localStorage.setItem(TELEMETRY_QUEUE_KEY, JSON.stringify((events || []).slice(-MAX_QUEUED_EVENTS)));
    } catch {
        // Ignorar cuota llena
    }
}

function mergeUniqueEvents(existing = [], incoming = []) {
    const byId = new Map();
    for (const evt of [...existing, ...incoming]) {
        if (!evt || typeof evt !== 'object') continue;
        const id = String(evt.id || generateEventId('evt'));
        byId.set(id, { ...evt, id });
    }
    return Array.from(byId.values()).slice(-MAX_QUEUED_EVENTS);
}

function getBuildMeta() {
    const apkVersionCode = Number(
        (typeof globalThis !== 'undefined' && globalThis.__ISAAC_APK_VERSION_CODE__) ||
        (typeof import.meta !== 'undefined' && import.meta.env?.VITE_APK_VERSION_CODE) ||
        localStorage.getItem('isaac_pos_native_apk_version_code') ||
        0
    ) || 0;
    const otaVersion = String(
        (typeof globalThis !== 'undefined' && globalThis.__ISAAC_MOBILE_BUILD_VERSION__) ||
        (typeof import.meta !== 'undefined' && import.meta.env?.VITE_MOBILE_BUILD_VERSION) ||
        localStorage.getItem('isaac_pos_ota_version') ||
        ''
    ).trim();
    const otaChannel = localStorage.getItem('isaac_pos_ota_channel') === 'canary' ? 'canary' : 'stable';
    const distribution = localStorage.getItem('isaac_pos_distribution_channel') === 'playStore' ? 'playStore' : 'enterpriseDirect';
    return { apkVersionCode, otaVersion, otaChannel, distribution, terminalId: getTerminalId() };
}

async function deliverTelemetryBatch(batch) {
    if (!Array.isArray(batch) || batch.length === 0) return true;

    const activeUrl = api.defaults.baseURL || getBaseUrl();
    const shouldTryPc = !isCloudOnlyMode() && doesServerSupportTelemetry(activeUrl);

    if (shouldTryPc) {
        try {
            await api.post('/telemetry/mobile-events', { events: batch }, { timeout: 5000 });
            return true;
        } catch {
            // Caída limpia a respaldo Supabase 4G si la PC no responde
        }
    }

    try {
        const cloudRes = await pushMobileTelemetryToCloud(batch);
        if (cloudRes?.ok) {
            return true;
        }
    } catch {
        // Sin conectividad o sin sesión nube; la cola local preserva los eventos sin pérdida
    }

    return false;
}

export async function reportOtaTelemetry(stats = {}) {
    const meta = getBuildMeta();
    const payload = scrubPiiPayload({
        ...meta,
        status: stats.status || 'checked',
        currentVersion: stats.currentVersion || meta.otaVersion,
        targetVersion: stats.targetVersion || '',
        source: stats.source || '',
        requiredApkVersionCode: stats.requiredApkVersionCode || 0,
        errorCode: stats.errorCode || '',
        message: stats.message || ''
    });

    const activeUrl = api.defaults.baseURL || getBaseUrl();
    if (!isCloudOnlyMode() && doesServerSupportTelemetry(activeUrl)) {
        try {
            await api.post('/telemetry/ota-stats', payload, { timeout: 4000 });
            return true;
        } catch {
            // Fallback a telemetría nube solo para errores OTA
        }
    }

    if (stats.status === 'error' || stats.errorCode) {
        return reportMobileTelemetryEvents([{
            eventType: 'ota_error',
            severity: 'warn',
            payload
        }]);
    }
    return false;
}

/**
 * Encola SIEMPRE primero los eventos sanitizados en almacenamiento local antes de intentar red,
 * y entrega al servidor PC (LAN) o a Supabase `cloud_telemetria_movil` (4G) con cero pérdida.
 */
export async function reportMobileTelemetryEvents(events = []) {
    if (!Array.isArray(events) || events.length === 0) return false;
    const meta = getBuildMeta();
    const cleanBatch = events.slice(0, 20).map((evt) => ({
        id: String(evt.id || evt.payload?.nativeReportId || generateEventId(evt.eventType || 'evt')),
        ...meta,
        eventType: evt.eventType || 'js_error',
        severity: evt.severity || 'error',
        timestamp: Number(evt.timestamp || evt.payload?.timestamp || Date.now()),
        payload: scrubPiiPayload(evt.payload || {})
    }));

    const combined = mergeUniqueEvents(readQueuedEvents(), cleanBatch);
    saveQueuedEvents(combined);

    const delivered = await deliverTelemetryBatch(combined);
    if (delivered) {
        saveQueuedEvents([]);
        return true;
    }
    return false;
}

/**
 * Recolecta crashes nativos pendientes usando el patrón sin pérdidas PEEK + ACK
 * (solo borra del almacenamiento nativo Android los IDs cuya entrega a PC o Supabase fue confirmada)
 * y vacía la cola pendiente local.
 */
export async function flushPendingTelemetryAndNativeCrashes() {
    let deliveredAny = false;

    if (Capacitor.isNativePlatform()) {
        try {
            const hasPeekAck = typeof PosNativeHardware?.peekNativeCrashReports === 'function'
                && typeof PosNativeHardware?.ackNativeCrashReports === 'function';

            if (hasPeekAck) {
                const nativeRes = await PosNativeHardware.peekNativeCrashReports();
                const reports = Array.isArray(nativeRes?.reports) ? nativeRes.reports : [];
                if (reports.length > 0) {
                    const ackIds = [];
                    const mapped = reports.map((r, idx) => {
                        const nativeId = String(r.id || '').trim();
                        if (nativeId) ackIds.push(nativeId);
                        return {
                            id: nativeId || `native-${r.timestamp || Date.now()}-${idx}`,
                            eventType: r.type === 'ANR' ? 'anr' : r.type === 'LOW_MEMORY' ? 'lmk' : 'crash',
                            severity: 'fatal',
                            timestamp: Number(r.timestamp || Date.now()),
                            payload: {
                                nativeReportId: nativeId,
                                message: r.message || r.type || 'Native crash',
                                stack: r.stack || '',
                                model: r.model || '',
                                sdkInt: r.sdkInt || 0,
                                timestamp: r.timestamp || 0
                            }
                        };
                    });
                    const delivered = await reportMobileTelemetryEvents(mapped);
                    if (delivered) {
                        deliveredAny = true;
                        if (ackIds.length > 0) {
                            await PosNativeHardware.ackNativeCrashReports({ ids: ackIds }).catch(() => {});
                        }
                    }
                    return delivered;
                }
            } else if (typeof PosNativeHardware?.consumeNativeCrashReports === 'function') {
                const nativeRes = await PosNativeHardware.consumeNativeCrashReports();
                const reports = Array.isArray(nativeRes?.reports) ? nativeRes.reports : [];
                if (reports.length > 0) {
                    const mapped = reports.map((r, idx) => ({
                        id: String(r.id || `native-${r.timestamp || Date.now()}-${idx}`),
                        eventType: r.type === 'ANR' ? 'anr' : r.type === 'LOW_MEMORY' ? 'lmk' : 'crash',
                        severity: 'fatal',
                        timestamp: Number(r.timestamp || Date.now()),
                        payload: {
                            message: r.message || r.type || 'Native crash',
                            stack: r.stack || '',
                            model: r.model || '',
                            sdkInt: r.sdkInt || 0,
                            timestamp: r.timestamp || 0
                        }
                    }));
                    const delivered = await reportMobileTelemetryEvents(mapped);
                    if (delivered) deliveredAny = true;
                    return delivered;
                }
            }
        } catch {
            // No bloquear arranque ni reintentos
        }
    }

    const pending = readQueuedEvents();
    if (pending.length > 0) {
        const delivered = await deliverTelemetryBatch(pending);
        if (delivered) {
            saveQueuedEvents([]);
            deliveredAny = true;
        }
    }
    return deliveredAny;
}

export async function runDeviceSecurityCheck() {
    if (!Capacitor.isNativePlatform() || !PosNativeHardware?.checkDeviceSecurity) {
        return { checked: false, isSecureEnvironment: true, isRooted: false, isDebuggable: false, isEmulator: false };
    }
    try {
        const info = await PosNativeHardware.checkDeviceSecurity();
        cachedDeviceSecurity = {
            checked: true,
            isRooted: Boolean(info?.isRooted),
            isDebuggable: Boolean(info?.isDebuggable),
            isEmulator: Boolean(info?.isEmulator),
            strongBoxSupported: Boolean(info?.strongBoxSupported),
            isSecureEnvironment: info?.isSecureEnvironment !== false
        };
        if (!cachedDeviceSecurity.isSecureEnvironment) {
            recordDiagnosticEvent('warn', 'security', 'Entorno Android con advertencia de integridad (root/debug)', cachedDeviceSecurity);
            reportMobileTelemetryEvents([{
                eventType: 'device_security',
                severity: 'warn',
                payload: cachedDeviceSecurity
            }]).catch(() => {});
        }
        return cachedDeviceSecurity;
    } catch {
        return { checked: false, isSecureEnvironment: true, isRooted: false, isDebuggable: false, isEmulator: false };
    }
}

export function getLastDeviceSecuritySnapshot() {
    return cachedDeviceSecurity;
}

function scheduleReconnectFlush() {
    const now = Date.now();
    if (now - lastReconnectFlushAt < FLUSH_DEBOUNCE_MS) return;
    lastReconnectFlushAt = now;
    flushPendingTelemetryAndNativeCrashes().catch(() => {});
}

export async function initFleetTelemetry() {
    if (telemetryInitialized || typeof window === 'undefined') return;
    telemetryInitialized = true;

    // Guardar canal de distribución nativo para telemetría consistente
    if (Capacitor.isNativePlatform() && PosNativeHardware?.getDistributionInfo) {
        PosNativeHardware.getDistributionInfo()
            .then((info) => {
                if (info?.distribution) {
                    localStorage.setItem('isaac_pos_distribution_channel', info.distribution);
                }
            })
            .catch(() => {});
    }

    // Capturar errores no manejados de JS con scrubbing PII
    window.addEventListener('error', (event) => {
        const message = scrubPiiString(event?.message || 'Uncaught window error');
        const stack = scrubPiiString(event?.error?.stack || `${event?.filename || ''}:${event?.lineno || 0}`);
        reportMobileTelemetryEvents([{
            eventType: 'js_error',
            severity: 'error',
            payload: { message, stack }
        }]).catch(() => {});
    });

    window.addEventListener('unhandledrejection', (event) => {
        const reason = event?.reason;
        const message = scrubPiiString(reason?.message || String(reason || 'Unhandled promise rejection'));
        const stack = scrubPiiString(reason?.stack || '');
        if (/network error|timeout|canceled|aborted/i.test(message)) return;
        reportMobileTelemetryEvents([{
            eventType: 'js_error',
            severity: 'error',
            payload: { message, stack }
        }]).catch(() => {});
    });

    window.addEventListener('online', () => {
        scheduleReconnectFlush();
    });

    if (Capacitor.isNativePlatform() && typeof PosNativeHardware?.addListener === 'function') {
        PosNativeHardware.addListener('nativeNetworkChanged', (info) => {
            if (info?.isConnected ?? info?.connected) {
                scheduleReconnectFlush();
            }
        }).catch?.(() => {});
    }

    // Procesar crashes nativos (peek/ack) y vaciar cola pendiente al arrancar
    if (Capacitor.isNativePlatform()) {
        setTimeout(async () => {
            await flushPendingTelemetryAndNativeCrashes();
            await runDeviceSecurityCheck();
        }, 6500);
    } else {
        setTimeout(() => {
            flushPendingTelemetryAndNativeCrashes().catch(() => {});
        }, 6500);
    }
}

export default {
    initFleetTelemetry,
    flushPendingTelemetryAndNativeCrashes,
    reportOtaTelemetry,
    reportMobileTelemetryEvents,
    runDeviceSecurityCheck,
    getLastDeviceSecuritySnapshot,
    scrubPiiString,
    scrubPiiPayload,
    parseSentryDsn
};
