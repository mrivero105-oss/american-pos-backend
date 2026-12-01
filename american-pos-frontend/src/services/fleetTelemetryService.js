import { Capacitor } from '@capacitor/core';
import api, { doesServerSupportTelemetry, getBaseUrl, PosNativeHardware } from './api';
import { getTerminalId } from '../utils/terminalIdentity';
import { recordDiagnosticEvent } from './mobileDiagnosticsService';

const TELEMETRY_QUEUE_KEY = 'isaac_pos_telemetry_queue_v1';
const MAX_QUEUED_EVENTS = 30;
const SENSITIVE_KEY_RE = /(pass(word)?|token|jwt|secret|pin|synckey|auth(orization)?|cookie|apikey|api_key|email|phone|telefono|celular|cedula|dni|rif)/i;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

let telemetryInitialized = false;
let cachedDeviceSecurity = null;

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

export async function sendToSentryEnvelopeIfConfigured(event) {
    try {
        const rawDsn = typeof import.meta !== 'undefined' ? import.meta.env?.VITE_SENTRY_DSN : '';
        const parsed = parseSentryDsn(rawDsn);
        if (!parsed || typeof fetch !== 'function') return false;

        const eventId = (crypto?.randomUUID ? crypto.randomUUID() : `${Date.now()}000000000000`).replace(/-/g, '').slice(0, 32);
        const envelopeHeader = JSON.stringify({
            event_id: eventId,
            sent_at: new Date().toISOString(),
            dsn: parsed.dsn
        });
        const itemHeader = JSON.stringify({ type: 'event' });
        const itemPayload = JSON.stringify({
            event_id: eventId,
            timestamp: Math.floor(Date.now() / 1000),
            platform: 'javascript',
            level: event.severity === 'fatal' ? 'fatal' : event.severity === 'warn' ? 'warning' : 'error',
            release: `isaac-pos-mobile@${event.otaVersion || event.apkVersionCode || '0'}`,
            tags: {
                eventType: event.eventType || 'js_error',
                apkVersionCode: String(event.apkVersionCode || 0),
                otaChannel: event.otaChannel || 'stable',
                distribution: event.distribution || 'enterpriseDirect'
            },
            message: scrubPiiString(event.payload?.message || event.eventType || 'Mobile event'),
            extra: scrubPiiPayload(event.payload || {})
        });
        const body = `${envelopeHeader}\n${itemHeader}\n${itemPayload}`;
        const res = await fetch(parsed.envelopeUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-sentry-envelope' },
            body,
            keepalive: true
        });
        return res.ok;
    } catch {
        return false;
    }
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

export async function reportOtaTelemetry(stats = {}) {
    const activeUrl = api.defaults.baseURL || getBaseUrl();
    if (!doesServerSupportTelemetry(activeUrl)) {
        return false;
    }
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
    try {
        await api.post('/telemetry/ota-stats', payload, { timeout: 4000 });
        return true;
    } catch {
        return false;
    }
}

export async function reportMobileTelemetryEvents(events = []) {
    if (!Array.isArray(events) || events.length === 0) return false;
    const meta = getBuildMeta();
    const cleanBatch = events.slice(0, 20).map((evt) => ({
        ...meta,
        eventType: evt.eventType || 'js_error',
        severity: evt.severity || 'error',
        payload: scrubPiiPayload(evt.payload || {})
    }));

    for (const evt of cleanBatch) {
        if (['crash', 'anr', 'lmk', 'js_error'].includes(evt.eventType)) {
            sendToSentryEnvelopeIfConfigured(evt).catch(() => {});
        }
    }

    const activeUrl = api.defaults.baseURL || getBaseUrl();
    if (!doesServerSupportTelemetry(activeUrl)) {
        return false;
    }

    const queued = readQueuedEvents();
    const combined = [...queued, ...cleanBatch].slice(-MAX_QUEUED_EVENTS);
    try {
        await api.post('/telemetry/mobile-events', { events: combined }, { timeout: 5000 });
        saveQueuedEvents([]);
        return true;
    } catch {
        saveQueuedEvents(combined);
        return false;
    }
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

    // Consumir crashes nativos (UncaughtExceptionHandler / ApplicationExitInfo ANR/LMK) al arrancar
    if (Capacitor.isNativePlatform()) {
        setTimeout(async () => {
            try {
                if (PosNativeHardware?.consumeNativeCrashReports) {
                    const nativeRes = await PosNativeHardware.consumeNativeCrashReports();
                    const reports = Array.isArray(nativeRes?.reports) ? nativeRes.reports : [];
                    if (reports.length > 0) {
                        const mapped = reports.map((r) => ({
                            eventType: r.type === 'ANR' ? 'anr' : r.type === 'LOW_MEMORY' ? 'lmk' : 'crash',
                            severity: 'fatal',
                            payload: {
                                message: r.message || r.type || 'Native crash',
                                stack: r.stack || '',
                                model: r.model || '',
                                sdkInt: r.sdkInt || 0,
                                timestamp: r.timestamp || 0
                            }
                        }));
                        await reportMobileTelemetryEvents(mapped);
                    }
                }
            } catch {
                // No bloquear arranque
            }

            await runDeviceSecurityCheck();

            // Reintentar vaciar cola pendiente offline solo si el servidor PC soporta telemetría
            const pending = readQueuedEvents();
            if (pending.length > 0 && doesServerSupportTelemetry(api.defaults.baseURL || getBaseUrl())) {
                api.post('/telemetry/mobile-events', { events: pending }, { timeout: 5000 })
                    .then(() => saveQueuedEvents([]))
                    .catch(() => {});
            }
        }, 6500);
    }
}

export default {
    initFleetTelemetry,
    reportOtaTelemetry,
    reportMobileTelemetryEvents,
    runDeviceSecurityCheck,
    getLastDeviceSecuritySnapshot,
    scrubPiiString,
    scrubPiiPayload,
    parseSentryDsn
};
