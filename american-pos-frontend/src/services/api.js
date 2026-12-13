import axios from 'axios';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { getTerminalId } from '../utils/terminalIdentity';
import secureMobileStorage from '../utils/secureMobileStorage';
import { recordNetworkLatency } from './mobileDiagnosticsService';
import { clearRuntimeCloudConfig, syncRuntimeCloudConfigFromServer } from '../config/supabaseConfig';

export const CLIENT_API_MAJOR = Number(
    (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_MAJOR) || 2
) || 2;

// Negociación segura de capacidades del servidor PC por origen (retrocompatibilidad CORS):
// Solo adjuntar el header custom X-Api-Major y enviar /telemetry/* cuando el servidor haya anunciado
// soporte en GET /hello (evita bloqueos CORS preflight contra servidores PC previos a Fase D).
const serverApiCapabilities = new Map();

function normalizeCapabilityOrigin(rawUrl) {
    try {
        const clean = String(rawUrl || '').trim();
        if (!clean) return '';
        return new URL(clean).origin.toLowerCase();
    } catch {
        return '';
    }
}

export function recordServerApiCapabilities(rawUrl, helloData) {
    const origin = normalizeCapabilityOrigin(rawUrl);
    if (!origin) return;
    const rawMajor = helloData?.apiMajor;
    const parsedMajor = rawMajor !== undefined && rawMajor !== null ? Number.parseInt(String(rawMajor), 10) : NaN;
    const supportsApiMajorHeader = Number.isInteger(parsedMajor) && parsedMajor > 0;
    serverApiCapabilities.set(origin, {
        supportsApiMajorHeader,
        serverApiMajor: supportsApiMajorHeader ? parsedMajor : null,
        supportsTelemetry: supportsApiMajorHeader
    });
    if (supportsApiMajorHeader && parsedMajor !== CLIENT_API_MAJOR && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('isaac-api-upgrade-required', {
            detail: {
                clientApiMajor: CLIENT_API_MAJOR,
                serverApiMajor: parsedMajor,
                minApkVersionCode: Number(helloData?.minApkVersionCode || 0) || null,
                message: `Versión de protocolo API incompatible (cliente v${CLIENT_API_MAJOR}, servidor v${parsedMajor}). Actualiza Isaac POS para continuar.`
            }
        }));
    }
}

export function doesServerSupportApiMajorHeader(rawUrl) {
    const origin = normalizeCapabilityOrigin(rawUrl);
    if (!origin) return false;
    return Boolean(serverApiCapabilities.get(origin)?.supportsApiMajorHeader);
}

export function doesServerSupportTelemetry(rawUrl) {
    const origin = normalizeCapabilityOrigin(rawUrl);
    if (!origin) return false;
    return Boolean(serverApiCapabilities.get(origin)?.supportsTelemetry);
}

export function clearServerApiCapabilities() {
    serverApiCapabilities.clear();
}

export const PosNativeHardware = (typeof window !== 'undefined' && window.__posNativeHardwarePlugin)
    ? window.__posNativeHardwarePlugin
    : (() => {
        const plugin = registerPlugin('PosNativeHardware');
        if (typeof window !== 'undefined') window.__posNativeHardwarePlugin = plugin;
        return plugin;
    })();

/**
 * Verifica si un host pertenece a red privada local (RFC1918 / loopback / link-local / mDNS .local).
 * Solo a estos hosts se les permite transporte HTTP sin cifrar (servidor POS en LAN).
 * Cualquier dominio o IP pública exige HTTPS obligatorio para evitar fuga de JWT/credenciales.
 */
export const isPrivateLanOrLocalHost = (rawHost) => {
    if (!rawHost || typeof rawHost !== 'string') return false;
    const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return false;
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) {
        return true;
    }
    const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!ipv4) return false;
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    const c = Number(ipv4[3]);
    const d = Number(ipv4[4]);
    if ([a, b, c, d].some(n => Number.isNaN(n) || n < 0 || n > 255)) return false;
    if (a === 10 || a === 127) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    return false;
};

// Helper to ensure URL has port (defaults to 3005 for private LAN http/IP) while enforcing HTTPS on public hosts
export const formatServerUrl = (input) => {
    if (!input || !input.trim()) return '';
    const clean = input.trim().replace(/:517[34]/, '').replace(/\/+$/, '');
    const explicitHttps = clean.toLowerCase().startsWith('https://');
    const explicitHttp = clean.toLowerCase().startsWith('http://');
    const urlWithoutProto = (explicitHttp || explicitHttps) ? clean.replace(/^https?:\/\//i, '') : clean;
    const hostAndPort = urlWithoutProto.split('/')[0];
    const hostOnly = hostAndPort.startsWith('[')
        ? hostAndPort.replace(/^\[([^\]]+)\].*$/, '$1')
        : hostAndPort.split(':')[0];
    const isPrivateHost = isPrivateLanOrLocalHost(hostOnly);
    const useHttps = explicitHttps || !isPrivateHost;
    const protocol = useHttps ? 'https://' : 'http://';
    const hasPort = hostAndPort.includes(':') && !hostAndPort.endsWith(']');
    const finalHost = (hasPort || useHttps) ? urlWithoutProto : `${urlWithoutProto}:3005`;
    return `${protocol}${finalHost.replace(/\/+$/, '')}`;
};

// Get base URL from localStorage (for mobile) or default to local/lan backend (for desktop/browser)
export const getBaseUrl = () => {
    const isNativeCapacitor = typeof window !== 'undefined' && (
        (window.Capacitor?.isNativePlatform && window.Capacitor.isNativePlatform()) ||
        window.location.protocol === 'capacitor:'
    );

    const isExplicitlyCleared = typeof window !== 'undefined' && localStorage.getItem('isaac_pos_server_ip_explicitly_cleared') === 'true';
    const savedIp = typeof window !== 'undefined' ? (localStorage.getItem('isaac_pos_server_ip') || localStorage.getItem('american_pos_server_ip')) : '';

    // 1. Si hay una IP de servidor guardada y apunta a una máquina remota (no loopback):
    //    SIEMPRE respetarla para que las Cajas Terminales no intenten conectar a 127.0.0.1
    if (savedIp && !isExplicitlyCleared && (typeof window === 'undefined' || (!['localhost', '127.0.0.1'].includes(window.location.hostname) && !window.electronAPI) || localStorage.getItem('isaac_pos_node_role') === 'client')) {
        const clean = savedIp.trim();
        const hostOnly = clean.replace(/^https?:\/\//, '').split(':')[0];
        if (hostOnly && hostOnly !== '127.0.0.1' && hostOnly !== 'localhost') {
            return formatServerUrl(clean);
        }
    }

    // 2. Si es Servidor Host local o no hay IP remota configurada:
    if (typeof window !== 'undefined' && !isNativeCapacitor) {
        const hostname = window.location.hostname;
        const protocol = window.location.protocol;
        const currentPort = window.location.port;
        const devPorts = ['5173', '5174', '5175'];
        if (!hostname || hostname === 'localhost' || hostname === '127.0.0.1' || protocol === 'file:' || window.electronAPI) {
            const localHost = hostname === 'localhost' ? 'localhost' : '127.0.0.1';
            const httpProto = protocol === 'https:' ? 'https:' : 'http:';
            const targetPort = (protocol === 'file:' || !currentPort || devPorts.includes(currentPort)) ? '3005' : currentPort;
            return `${httpProto}//${localHost}:${targetPort}`;
        }
    }

    // On Capacitor Android, check if running on real device
    if (isNativeCapacitor) {
        const host = window.location.hostname;
        if (host && host !== 'localhost' && host !== '127.0.0.1' && host !== '') {
            return `http://${host}:3005`;
        }
        // Sin IP guardada: no apuntar a una IP privada fija; esperar configuración o autoDiscoverServer()
        if (savedIp && !isExplicitlyCleared) return formatServerUrl(savedIp);
        return '';
    }

    // Auto-detect production vs development (Vite = 5173/5174, Backend = 3005)
    const currentPort = typeof window !== 'undefined' ? window.location.port : '';
    const devPorts = ['5173', '5174', '5175'];
    const targetPort = devPorts.includes(currentPort) ? '3005' : (currentPort || '3005');

    if (typeof window !== 'undefined') {
        const hostname = window.location.hostname;
        const protocol = window.location.protocol;
        if (isExplicitlyCleared) return '';
        return `${protocol}//${hostname}:${targetPort}`;
    }

    return `http://127.0.0.1:${targetPort}`;
};

const api = axios.create({
    baseURL: getBaseUrl(),
    timeout: 8000,
    headers: {
        'Content-Type': 'application/json'
    },
    withCredentials: true
});

const PAIRED_SERVER_FP_KEY = 'isaac_pos_paired_server_fingerprint';
const REMOTE_SERVER_URL_KEY = 'isaac_pos_remote_server_url';
const LAN_SERVER_IP_KEY = 'isaac_pos_lan_server_ip';

export const isRemotePublicUrl = (rawUrl) => {
    const clean = String(rawUrl || '').trim();
    if (!clean) return false;
    try {
        const formatted = formatServerUrl(clean);
        const parsed = new URL(formatted);
        return !isPrivateLanOrLocalHost(parsed.hostname);
    } catch {
        return false;
    }
};

export const getRemoteServerUrl = () => {
    try {
        if (typeof localStorage === 'undefined') return '';
        const saved = String(localStorage.getItem(REMOTE_SERVER_URL_KEY) || '').trim();
        return saved ? formatServerUrl(saved) : '';
    } catch {
        return '';
    }
};

export const setRemoteServerUrl = (rawUrl) => {
    try {
        if (typeof localStorage === 'undefined') return '';
        const clean = String(rawUrl || '').trim();
        if (!clean) {
            localStorage.removeItem(REMOTE_SERVER_URL_KEY);
            return '';
        }
        const formatted = formatServerUrl(clean);
        const parsed = new URL(formatted);
        if (parsed.protocol !== 'https:' || isPrivateLanOrLocalHost(parsed.hostname)) {
            throw new Error('La URL remota (Tailscale Funnel) debe ser un dominio HTTPS público (ej. https://mi-tienda.tailxxxx.ts.net).');
        }
        localStorage.setItem(REMOTE_SERVER_URL_KEY, formatted);
        return formatted;
    } catch (err) {
        if (err instanceof Error && err.message.includes('Tailscale Funnel')) {
            throw err;
        }
        throw new Error('URL remota HTTPS inválida.');
    }
};

export const getSavedLanServerIp = () => {
    try {
        if (typeof localStorage === 'undefined') return '';
        const directLan = String(localStorage.getItem(LAN_SERVER_IP_KEY) || '').trim();
        if (directLan && !isRemotePublicUrl(directLan)) return directLan;
        const primary = String(localStorage.getItem('isaac_pos_server_ip') || localStorage.getItem('american_pos_server_ip') || '').trim();
        if (primary && !isRemotePublicUrl(primary)) return primary;
        return '';
    } catch {
        return '';
    }
};

export const getLoginTimeoutMs = (targetUrl = null) => {
    const candidate = targetUrl || api.defaults.baseURL || getBaseUrl();
    return isRemotePublicUrl(candidate) ? 6000 : 3500;
};

export const getPairedServerFingerprint = () => {
    try {
        return typeof localStorage !== 'undefined' ? (localStorage.getItem(PAIRED_SERVER_FP_KEY) || '') : '';
    } catch {
        return '';
    }
};

export const setPairedServerFingerprint = (fingerprint) => {
    try {
        if (typeof localStorage === 'undefined') return;
        const clean = String(fingerprint || '').trim();
        if (clean) localStorage.setItem(PAIRED_SERVER_FP_KEY, clean);
        else localStorage.removeItem(PAIRED_SERVER_FP_KEY);
    } catch { /* noop */ }
};

// Update baseURL on the fly if needed
export const updateApiBaseUrl = (newIp, options = {}) => {
    if (newIp && newIp.trim()) {
        const finalUrl = formatServerUrl(newIp);
        api.defaults.baseURL = finalUrl;
        localStorage.setItem('isaac_pos_server_ip', newIp.trim());
        localStorage.removeItem('isaac_pos_server_ip_explicitly_cleared');
        if (!isRemotePublicUrl(finalUrl)) {
            localStorage.setItem(LAN_SERVER_IP_KEY, newIp.trim());
        } else if (!options.preserveLanIp && !localStorage.getItem(REMOTE_SERVER_URL_KEY)) {
            localStorage.setItem(REMOTE_SERVER_URL_KEY, finalUrl);
        }
        if (options.serverFingerprint) {
            setPairedServerFingerprint(options.serverFingerprint);
        } else if (options.manualChange) {
            // Al configurar manualmente una nueva IP, permitir re-emparejar su huella y limpiar nube del local anterior
            setPairedServerFingerprint('');
            clearRuntimeCloudConfig();
        }
        syncRuntimeCloudConfigFromServer(finalUrl).catch(() => {});
    } else {
        localStorage.removeItem('isaac_pos_server_ip');
        localStorage.removeItem('american_pos_server_ip');
        localStorage.removeItem(LAN_SERVER_IP_KEY);
        localStorage.setItem('isaac_pos_server_ip_explicitly_cleared', 'true');
        setPairedServerFingerprint('');
        clearRuntimeCloudConfig();
        api.defaults.baseURL = '';
    }
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('api-base-url-changed', {
            detail: { baseUrl: api.defaults.baseURL || '' }
        }));
    }
};

// Check server health quickly via /hello endpoint (instant latency + real DB readiness + anti-rogue server fingerprint)
export const checkServerHealth = async (customUrl = null, options = {}) => {
    const targetUrl = customUrl ? formatServerUrl(customUrl) : (api.defaults.baseURL || getBaseUrl() || 'http://127.0.0.1:3005');
    const defaultTimeoutMs = isRemotePublicUrl(targetUrl) ? 6000 : 3500;
    const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
    try {
        const res = await axios.get(`${targetUrl}/hello`, { timeout: options.timeoutMs || defaultTimeoutMs });
        if (res.status === 200) {
            const elapsed = (typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0;
            recordNetworkLatency(elapsed);
            recordServerApiCapabilities(targetUrl, res.data);
            if (res.data && res.data.dbReady === false) return false;
            if (options.requireMasterHost && res.data?.role === 'LAN_SPOKE') return false;
            const remoteFp = String(res.data?.serverFingerprint || '').trim();
            if (options.verifyPairedFingerprint && remoteFp) {
                const pairedFp = getPairedServerFingerprint();
                if (pairedFp && pairedFp !== remoteFp) {
                    console.warn(`[API] 🛡️ Servidor LAN rechazado en auto-discovery (fingerprint distinto al emparejado): ${targetUrl}`);
                    if (typeof window !== 'undefined') {
                        window.dispatchEvent(new CustomEvent('rogue-server-detected', {
                            detail: { url: targetUrl, expectedFingerprint: pairedFp, remoteFingerprint: remoteFp, hostname: res.data?.hostname }
                        }));
                    }
                    return false;
                }
            }
            if (remoteFp && !getPairedServerFingerprint() && !options.skipFingerprintPin) {
                setPairedServerFingerprint(remoteFp);
            }
            if (!isRemotePublicUrl(targetUrl)) {
                globalThis.__isaacLanUnreachableUntil = 0;
            }
            return true;
        }
    } catch {
        if (!isRemotePublicUrl(targetUrl)) {
            globalThis.__isaacLanUnreachableUntil = Math.max(Number(globalThis.__isaacLanUnreachableUntil || 0), Date.now() + 45000);
        }
        return false;
    }
    return false;
};

// Detailed Health Check with Latency, Hostname & Node Telemetry
export const checkServerDetailedHealth = async (customUrl = null, timeoutMs = 3000) => {
    const targetUrl = customUrl ? formatServerUrl(customUrl) : (api.defaults.baseURL || getBaseUrl());
    const t0 = performance.now();
    try {
        const res = await axios.get(`${targetUrl}/hello`, { timeout: timeoutMs });
        const latencyMs = Math.round(performance.now() - t0);
        if (res.status === 200 && res.data) {
            recordNetworkLatency(latencyMs);
            recordServerApiCapabilities(targetUrl, res.data);
            const isDbReady = res.data.dbReady !== false;
            return {
                healthy: isDbReady,
                dbReady: isDbReady,
                latencyMs,
                status: isDbReady ? (res.data.status || 'ready') : 'db_offline',
                error: isDbReady ? null : 'Servidor alcanzable, pero la base de datos no está conectada',
                server: res.data.server || 'isaac-pos',
                hostname: res.data.hostname || 'Servidor Isaac POS',
                companyId: res.data.companyId || null,
                serverFingerprint: res.data.serverFingerprint || null,
                identitySignature: res.data.identitySignature || null,
                role: res.data.role || 'MASTER_CLOUD_HUB',
                ips: res.data.ips || [],
                dbDialect: res.data.dbDialect || 'postgres',
                url: targetUrl
            };
        }
    } catch (e1) {
        // If it was a network timeout or connection refused, DO NOT waste time trying /time!
        const isTimeout = e1.code === 'ECONNABORTED' || e1.message?.toLowerCase().includes('timeout') || e1.message?.includes('Network Error');
        if (!isTimeout) {
            try {
                const res2 = await axios.get(`${targetUrl}/time`, { timeout: Math.min(timeoutMs, 1000) });
                const latencyMs = Math.round(performance.now() - t0);
                if (res2.status === 200) {
                    return {
                        healthy: true,
                        latencyMs,
                        status: 'ready',
                        server: 'isaac-pos',
                        hostname: 'Servidor Isaac POS',
                        role: 'STANDALONE',
                        ips: [],
                        dbDialect: 'postgres',
                        url: targetUrl
                    };
                }
            } catch (e2) {
                console.warn('[API] Sonda fallback /ping no respondió:', e2?.message);
            }
        }
        return {
            healthy: false,
            latencyMs: null,
            error: e1.message || 'Sin respuesta del servidor',
            url: targetUrl
        };
    }
    return {
        healthy: false,
        latencyMs: null,
        error: 'Servidor inaccesible',
        url: targetUrl
    };
};

// Radar Scanner for Local LAN Subnet Servers (High-Speed Concurrent Scanner)
export const scanLocalSubnetServers = async (progressCb = null, onFound = null) => {
    const discovered = [];
    const candidates = new Set();

    // 0. Extract saved server IP (Top Priority)
    const savedIpRaw = typeof window !== 'undefined' 
        ? (localStorage.getItem('isaac_pos_server_ip') || localStorage.getItem('american_pos_server_ip') || '') 
        : '';
    const savedIp = savedIpRaw.replace(/^https?:\/\//, '').split(':')[0].trim();
    if (savedIp && savedIp !== '127.0.0.1' && savedIp !== 'localhost') {
        candidates.add(savedIp);
    }

    // 1. If in Electron, try UDP LAN broadcast discovery (fast 800ms probe)
    if (typeof window !== 'undefined' && window.electronAPI && window.electronAPI.discoverLanServer) {
        try {
            if (progressCb) progressCb({ percent: 10, message: 'Consultando broadcast UDP LAN...' });
            const udpRes = await window.electronAPI.discoverLanServer(800);
            if (udpRes && udpRes.found && udpRes.server) {
                const sHost = udpRes.server.host || udpRes.server.ip;
                if (sHost) candidates.add(sHost);
            }
        } catch (e) {
            console.warn('[API] Error en descubrimiento UDP LAN:', e?.message);
        }
    }

    // 1b. En Android Nativo (Capacitor), escuchar beacons UDP 41234 para descubrir cualquier IP de la subred al instante
    if (typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform() && typeof PosNativeHardware?.discoverLanServersUdp === 'function') {
        try {
            if (progressCb) progressCb({ percent: 12, message: 'Escuchando señal UDP LAN (puerto 41234)...' });
            const udpRes = await PosNativeHardware.discoverLanServersUdp({ timeoutMs: 2200 });
            if (Array.isArray(udpRes?.servers)) {
                udpRes.servers.forEach((srv) => {
                    if (srv?.ip) candidates.add(String(srv.ip).trim());
                });
            }
        } catch (udpNativeErr) {
            console.warn('[API] Aviso en discoverLanServersUdp:', udpNativeErr?.message);
        }
    }

    // 2. Add local machine loopback
    candidates.add('127.0.0.1');
    candidates.add('localhost');
    if (typeof window !== 'undefined' && window.location && window.location.hostname) {
        if (window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
            candidates.add(window.location.hostname);
        }
    }

    // 3. Dynamic Native Android Subnet Detection
    if (typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform()) {
        try {
            const net = await PosNativeHardware.getNetworkInfo();
            if (net && net.subnet) {
                if (net.gateway) candidates.add(net.gateway);
                const dynHosts = [2, 1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 15, 20, 50, 100, 200, 254];
                dynHosts.forEach(n => candidates.add(`${net.subnet}${n}`));
                if (net.ip) {
                    const lastOctet = parseInt(net.ip.split('.')[3], 10);
                    if (!isNaN(lastOctet)) {
                        for (let d = -4; d <= 4; d++) {
                            const target = lastOctet + d;
                            if (target > 1 && target < 255) candidates.add(`${net.subnet}${target}`);
                        }
                    }
                }
            }
        } catch (netErr) {
            console.warn('[API] No se pudo obtener info de red nativa:', netErr?.message);
        }
    }

    // 4. Infer subnet from saved IP or location hostname if available
    const inferredMatch = (savedIp || (typeof window !== 'undefined' ? window.location?.hostname : '') || '').match(/^(\d+\.\d+\.\d+\.)/);
    if (inferredMatch && inferredMatch[1]) {
        const prefix = inferredMatch[1];
        [2, 1, 3, 4, 5, 6, 7, 8, 9, 10, 15, 20, 50, 100, 200].forEach(n => candidates.add(`${prefix}${n}`));
    }

    // 5. Common Subnet candidates fallback (probing standard LAN ranges)
    const commonSubnetIps = [
        '192.168.1.2', '192.168.1.1', '192.168.1.3', '192.168.1.4', '192.168.1.5',
        '192.168.1.10', '192.168.1.20', '192.168.1.50', '192.168.1.100',
        '192.168.0.2', '192.168.0.1', '192.168.0.3', '192.168.0.4', '192.168.0.5',
        '192.168.0.10', '192.168.0.20', '192.168.0.50', '192.168.0.100',
        '10.0.0.2', '10.0.0.1', '10.0.0.100'
    ];
    commonSubnetIps.forEach(ip => candidates.add(ip));

    const candidateList = Array.from(candidates);
    const total = candidateList.length;

    // Fast Single-Host Probe Helper (Checks port 3005 first; ignores empty LAN_SPOKE client shells)
    const isClientNode = typeof window !== 'undefined' && localStorage.getItem('isaac_pos_node_role') === 'client';
    const probeHost = async (host) => {
        const target3005 = `http://${host}:3005`;
        const check3005 = await checkServerDetailedHealth(target3005, 1000);
        if (check3005 && check3005.healthy && !(isClientNode && check3005.role === 'LAN_SPOKE')) {
            return { ...check3005, host, port: '3005' };
        }
        // If host is loopback or the previously saved IP, test alternate ports quickly
        if (host === '127.0.0.1' || host === 'localhost' || host === savedIp) {
            for (const port of ['5005', '8080']) {
                const altUrl = `http://${host}:${port}`;
                const checkAlt = await checkServerDetailedHealth(altUrl, 800);
                if (checkAlt && checkAlt.healthy) {
                    return { ...checkAlt, host, port };
                }
            }
        }
        return null;
    };

    // Parallel Subnet Execution in Batches of 8 Concurrently
    const batchSize = 8;
    let scannedCount = 0;

    for (let i = 0; i < candidateList.length; i += batchSize) {
        const batch = candidateList.slice(i, i + batchSize);
        if (progressCb) {
            const percent = Math.min(95, Math.round(15 + (scannedCount / total) * 80));
            progressCb({
                percent,
                message: `Escaneando ráfaga ${i + 1} a ${Math.min(i + batchSize, total)} de ${total} hosts...`
            });
        }

        await Promise.allSettled(
            batch.map(async (host) => {
                const found = await probeHost(host);
                if (found) {
                    const exists = discovered.some(d => d.url === found.url);
                    if (!exists) {
                        discovered.push(found);
                        if (onFound) onFound(found);
                        if (progressCb) {
                            progressCb({
                                percent: Math.min(95, Math.round(15 + (scannedCount / total) * 80)),
                                message: `¡Servidor detectado en ${host}!`,
                                currentHost: host
                            }, found);
                        }
                    }
                }
            })
        );
        scannedCount += batch.length;
    }

    if (progressCb) progressCb({ percent: 100, message: `Escaneo finalizado. ${discovered.length} servidor(es) detectado(s).` });
    return discovered;
};

// Detect active network transport (Wi-Fi / Ethernet vs 4G/5G Cellular) for instant failover
export const detectActiveNetworkTransport = async () => {
    try {
        if (typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform() && typeof PosNativeHardware?.getNetworkInfo === 'function') {
            const net = await PosNativeHardware.getNetworkInfo();
            if (net && typeof net === 'object') {
                const transportType = String(net.transportType || '').toLowerCase();
                return {
                    ...net,
                    transportType: transportType || (net.subnet ? 'wifi' : 'unknown'),
                    isCellular: Boolean(net.isCellular || transportType === 'cellular'),
                    isWifi: Boolean(net.isWifi || transportType === 'wifi' || transportType === 'ethernet')
                };
            }
        }
    } catch {
        // Fallback a navigator.connection
    }
    try {
        const conn = typeof navigator !== 'undefined' ? (navigator.connection || navigator.mozConnection || navigator.webkitConnection) : null;
        const connType = String(conn?.type || '').toLowerCase();
        if (connType === 'cellular') {
            return { transportType: 'cellular', isCellular: true, isWifi: false };
        }
        if (connType === 'wifi' || connType === 'ethernet') {
            return { transportType: connType, isCellular: false, isWifi: true };
        }
    } catch {
        // Navegador sin NetworkInformation API
    }
    return { transportType: 'unknown', isCellular: false, isWifi: false };
};

// Fast failback probe: cuando el móvil está operando vía Tailscale Funnel y vuelve al Wi-Fi del local
let lastLanFailbackProbeAt = 0;
export const probeLanFailbackIfWifi = async () => {
    if (isDiscovering) return null;
    const now = Date.now();
    if (now - lastLanFailbackProbeAt < 5000) return null;
    const currentUrl = api.defaults.baseURL || getBaseUrl();
    const savedLanRaw = getSavedLanServerIp();
    const savedLanUrl = savedLanRaw ? formatServerUrl(savedLanRaw) : '';
    if (!savedLanUrl || !currentUrl || !isRemotePublicUrl(currentUrl) || savedLanUrl === currentUrl) {
        return null;
    }
    lastLanFailbackProbeAt = now;
    try {
        const net = await detectActiveNetworkTransport();
        if (net.isCellular && !net.isWifi) {
            return null;
        }
        const currentRole = typeof localStorage !== 'undefined' ? (localStorage.getItem('isaac_pos_node_role') || 'client') : 'client';
        const lanBackOnline = await checkServerHealth(savedLanUrl, {
            requireMasterHost: currentRole === 'client',
            verifyPairedFingerprint: true,
            timeoutMs: 900
        });
        if (lanBackOnline) {
            updateApiBaseUrl(savedLanUrl, { preserveLanIp: true });
            if (typeof window !== 'undefined') {
                window.dispatchEvent(new CustomEvent('server-discovered', { detail: { url: savedLanUrl, via: 'lan_return' } }));
            }
            return savedLanUrl;
        }
    } catch {
        // Seguir en Funnel
    }
    return null;
};

let lastAutoFailoverAt = 0;
const tryAutoSwitchNetworkIfNeeded = async () => {
    const returnedToLan = await probeLanFailbackIfWifi().catch(() => null);
    if (returnedToLan) return returnedToLan;
    const now = Date.now();
    if (now - lastAutoFailoverAt < 15000) return null;
    const isDesktop = typeof window !== 'undefined' && Boolean(window.electronAPI);
    const currentRole = typeof localStorage !== 'undefined' ? (localStorage.getItem('isaac_pos_node_role') || 'client') : 'client';
    if (isDesktop && currentRole !== 'client') return null;
    const currentUrl = api.defaults.baseURL || getBaseUrl();
    const remoteUrl = getRemoteServerUrl();
    if (!remoteUrl || !currentUrl || isRemotePublicUrl(currentUrl)) return null;
    lastAutoFailoverAt = now;
    const lanAlive = await checkServerHealth(currentUrl, { timeoutMs: 1200 }).catch(() => false);
    if (!lanAlive) {
        return await autoDiscoverServer().catch(() => null);
    }
    return null;
};

if (typeof window !== 'undefined') {
    window.addEventListener('online', () => {
        tryAutoSwitchNetworkIfNeeded().catch(() => {});
    });
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') {
                tryAutoSwitchNetworkIfNeeded().catch(() => {});
            }
        });
    }
}

// Automatic LAN/WiFi Server Discovery - Smart, Transport-Aware & Throttled
let isDiscovering = false;
export const autoDiscoverServer = async () => {
    if (isDiscovering) return null;
    const isCleared = typeof window !== 'undefined' && localStorage.getItem('isaac_pos_server_ip_explicitly_cleared') === 'true';
    const currentRole = typeof window !== 'undefined' ? (localStorage.getItem('isaac_pos_node_role') || 'client') : 'client';
    const savedIp = typeof window !== 'undefined' ? (localStorage.getItem('isaac_pos_server_ip') || localStorage.getItem('american_pos_server_ip')) : '';

    // If user explicitly deleted the server IP, do not auto-reconnect
    if (isCleared) {
        return null;
    }

    isDiscovering = true;

    try {
        const currentUrl = api.defaults.baseURL || getBaseUrl();
        const savedLanRaw = getSavedLanServerIp();
        const savedLanUrl = savedLanRaw ? formatServerUrl(savedLanRaw) : '';
        const remoteUrl = getRemoteServerUrl();
        const netInfo = await detectActiveNetworkTransport();

        // 0a. FAST-PATH 4G/5G CELLULAR (< 1.5s):
        // En datos móviles puros jamás desperdiciar 13–20s escaneando UDP ni 20 IPs LAN RFC1918;
        // saltar directo al URL remoto HTTPS (Tailscale Funnel) emparejado.
        if (netInfo.isCellular && !netInfo.isWifi) {
            const targetRemote = remoteUrl || (currentUrl && isRemotePublicUrl(currentUrl) ? currentUrl : '');
            if (targetRemote) {
                const remoteHealthy = await checkServerHealth(targetRemote, {
                    requireMasterHost: currentRole === 'client',
                    verifyPairedFingerprint: true,
                    timeoutMs: 4500
                });
                if (remoteHealthy) {
                    if (targetRemote !== currentUrl) {
                        updateApiBaseUrl(targetRemote, { preserveLanIp: true });
                        window.dispatchEvent(new CustomEvent('server-discovered', { detail: { url: targetRemote, via: 'cellular_funnel_fastpath' } }));
                    }
                    isDiscovering = false;
                    return targetRemote;
                }
            }
            isDiscovering = false;
            return null;
        }

        // 0b. FAILBACK A LAN: Si estamos apuntando a la URL remota (Tailscale Funnel) pero la IP LAN local
        //     del negocio vuelve a estar disponible en Wi-Fi, volver automáticamente a LAN (<30 ms).
        if (savedLanUrl && currentUrl && isRemotePublicUrl(currentUrl) && savedLanUrl !== currentUrl) {
            const lanBackOnline = await checkServerHealth(savedLanUrl, {
                requireMasterHost: currentRole === 'client',
                verifyPairedFingerprint: true,
                timeoutMs: 900
            });
            if (lanBackOnline) {
                updateApiBaseUrl(savedLanUrl, { preserveLanIp: true });
                window.dispatchEvent(new CustomEvent('server-discovered', { detail: { url: savedLanUrl, via: 'lan_return' } }));
                isDiscovering = false;
                return savedLanUrl;
            }
        }

        // 1. Check if current baseURL is already reachable (timeout rápido en LAN: 1400ms)
        const isCurrentLoopback = currentUrl && (currentUrl.includes('127.0.0.1') || currentUrl.includes('localhost'));
        if (currentUrl && !(currentRole === 'client' && isCurrentLoopback)) {
            const currentProbeTimeout = isRemotePublicUrl(currentUrl) ? 4500 : 1400;
            const isHealthy = await checkServerHealth(currentUrl, {
                requireMasterHost: currentRole === 'client',
                timeoutMs: currentProbeTimeout
            });
            if (isHealthy) {
                isDiscovering = false;
                return currentUrl;
            }
        }

        // 1b. Si hay Tailscale Funnel configurado y la URL actual falló, lanzar la sonda remota en paralelo
        //     para resolver failover en ~1.5-2.5s en lugar de esperar 16-34s a que terminen todos los lotes LAN muertos.
        const remoteProbePromise = (remoteUrl && remoteUrl !== currentUrl)
            ? checkServerHealth(remoteUrl, {
                requireMasterHost: currentRole === 'client',
                verifyPairedFingerprint: true,
                timeoutMs: 4500
            }).catch(() => false)
            : null;

        if (remoteProbePromise && !netInfo.subnet && !netInfo.isWifi) {
            const quickRemoteHealthy = await remoteProbePromise;
            if (quickRemoteHealthy) {
                updateApiBaseUrl(remoteUrl, { preserveLanIp: true });
                window.dispatchEvent(new CustomEvent('server-discovered', { detail: { url: remoteUrl, via: 'remote_funnel_quick' } }));
                isDiscovering = false;
                return remoteUrl;
            }
        }

        const isDesktop = typeof window !== 'undefined' && Boolean(window.electronAPI);
        const ports = ['3005'];
        const hostCandidates = new Set();

        // 0. Si estamos en Electron (Desktop), probar primero el descubrimiento UDP broadcast
        if (isDesktop && window.electronAPI && window.electronAPI.discoverLanServer) {
            try {
                const udpRes = await window.electronAPI.discoverLanServer(1200);
                if (udpRes && udpRes.found && udpRes.server) {
                    const sHost = udpRes.server.host || udpRes.server.ip;
                    const sPort = udpRes.server.port || '3005';
                    if (sHost) {
                        const targetUrl = sHost.startsWith('http') ? `${sHost}:${sPort}` : `http://${sHost}:${sPort}`;
                        const isHealthy = await checkServerHealth(targetUrl, { timeoutMs: 1200 });
                        if (isHealthy) {
                            updateApiBaseUrl(targetUrl);
                            window.dispatchEvent(new CustomEvent('server-discovered', { detail: { url: targetUrl } }));
                            isDiscovering = false;
                            return targetUrl;
                        }
                    }
                }
            } catch (udpErr) {
                console.warn('[API] Falló sonda UDP autoDiscoverServer:', udpErr?.message);
            }
        }

        // 0b. En Android Nativo (Capacitor), probar descubrimiento UDP 41234 rápido (1200ms) antes del barrido HTTP
        if (!isDesktop && typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform() && typeof PosNativeHardware?.discoverLanServersUdp === 'function') {
            try {
                const udpNativeRes = await PosNativeHardware.discoverLanServersUdp({ timeoutMs: 1200 });
                const udpServers = Array.isArray(udpNativeRes?.servers) ? udpNativeRes.servers : [];
                for (const srv of udpServers) {
                    if (!srv?.ip) continue;
                    const proto = srv.protocol === 'https' ? 'https' : 'http';
                    const targetUrl = `${proto}://${srv.ip}:${srv.port || 3005}`;
                    const isHealthy = await checkServerHealth(targetUrl, {
                        requireMasterHost: currentRole === 'client',
                        verifyPairedFingerprint: true,
                        timeoutMs: 1200
                    });
                    if (isHealthy) {
                        updateApiBaseUrl(targetUrl, { serverFingerprint: srv.serverFingerprint });
                        window.dispatchEvent(new CustomEvent('server-discovered', { detail: { url: targetUrl, via: 'udp' } }));
                        isDiscovering = false;
                        return targetUrl;
                    }
                }
            } catch (udpNativeErr) {
                console.warn('[API] Falló discoverLanServersUdp en autoDiscoverServer:', udpNativeErr?.message);
            }
        }

        // Si ni currentUrl ni UDP hallaron servidor en LAN y la sonda paralela a Funnel ya respondió OK, conmutar de inmediato
        if (remoteProbePromise) {
            const remoteWinner = await Promise.race([
                remoteProbePromise.then((ok) => (ok ? 'REMOTE_OK' : 'REMOTE_FAIL')),
                new Promise((resolve) => setTimeout(() => resolve('PENDING'), 150))
            ]);
            if (remoteWinner === 'REMOTE_OK') {
                updateApiBaseUrl(remoteUrl, { preserveLanIp: true });
                window.dispatchEvent(new CustomEvent('server-discovered', { detail: { url: remoteUrl, via: 'remote_funnel_race' } }));
                isDiscovering = false;
                return remoteUrl;
            }
        }

        // Localhost solo en PC servidor (jamás en Android nativo, donde window.location.hostname es 'localhost')
        const isNativeCap = typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform();
        if (!isNativeCap && (currentRole === 'server' || (typeof window !== 'undefined' && (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1')))) {
            hostCandidates.add('http://127.0.0.1');
            hostCandidates.add('http://localhost');
        }

        // Si hay una IP LAN previamente guardada, probarla como prioridad (evita mezclar URL remota HTTPS en el scan LAN)
        const lanToProbe = savedLanRaw || (savedIp && !isRemotePublicUrl(savedIp) ? savedIp : '');
        if (lanToProbe) {
            const cleanIp = lanToProbe.startsWith('http') ? lanToProbe : `http://${lanToProbe}`;
            hostCandidates.add(cleanIp.replace(/:[0-9]+$/, ''));
        }

        // LAN candidates para clientes (tanto Desktop como Navegador y Móvil)
        if (currentRole === 'client' || !isDesktop) {
            // Dynamic Native Android Subnet Probing
            if (typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform()) {
                try {
                    const net = await PosNativeHardware.getNetworkInfo();
                    if (net && net.subnet) {
                        if (net.gateway) hostCandidates.add(`http://${net.gateway}`);
                        [1, 2, 3, 4, 5, 6, 7, 8, 10, 15, 20, 50, 100, 101, 200].forEach(n => {
                            hostCandidates.add(`http://${net.subnet}${n}`);
                        });
                        if (net.ip) {
                            const lastOctet = parseInt(net.ip.split('.')[3], 10);
                            if (!isNaN(lastOctet)) {
                                for (let d = -4; d <= 4; d++) {
                                    const target = lastOctet + d;
                                    if (target > 1 && target < 255) hostCandidates.add(`http://${net.subnet}${target}`);
                                }
                            }
                        }
                    }
                } catch (netErr) {
                    console.warn('[API] Error leyendo subred nativa en autoDiscover:', netErr?.message);
                }
            }

            if (typeof window !== 'undefined' && window.location && window.location.hostname) {
                if (window.location.hostname !== 'localhost' && window.location.hostname !== '127.0.0.1') {
                    hostCandidates.add(`http://${window.location.hostname}`);
                }
            }

            [
                'http://192.168.1.30',
                'http://192.168.1.50',
                'http://192.168.1.100',
                'http://192.168.1.2',
                'http://192.168.1.3',
                'http://192.168.1.4',
                'http://192.168.1.5',
                'http://192.168.1.6',
                'http://192.168.1.10',
                'http://192.168.0.50',
                'http://192.168.0.100',
                'http://192.168.0.2',
                'http://192.168.0.3',
                'http://192.168.0.4',
                'http://192.168.1.1'
            ].forEach(ip => hostCandidates.add(ip));
        }

        const primaryCandidates = Array.from(hostCandidates);

        // Probe primary candidates in parallel batches of 12 with aggressive LAN timeout (750ms)
        const batchSize = 12;
        for (let i = 0; i < primaryCandidates.length; i += batchSize) {
            const batch = primaryCandidates.slice(i, i + batchSize);
            const promises = batch.flatMap(host => 
                ports.map(port => 
                    checkServerHealth(`${host}:${port}`, {
                        requireMasterHost: currentRole === 'client',
                        verifyPairedFingerprint: true,
                        timeoutMs: 750
                    })
                        .then(ok => ok ? `${host}:${port}` : null)
                        .catch(() => null)
                )
            );

            const results = await Promise.all(promises);
            const found = results.find(r => r !== null);
            if (found) {
                updateApiBaseUrl(found);
                window.dispatchEvent(new CustomEvent('server-discovered', { detail: { url: found } }));
                isDiscovering = false;
                return found;
            }

            // Si la sonda remota paralela ya tuvo éxito mientras barríamos subred muerta, salir ya sin completar lotes restantes
            if (remoteProbePromise) {
                const remoteReady = await Promise.race([
                    remoteProbePromise.then((ok) => (ok ? 'OK' : 'NO')),
                    Promise.resolve('WAIT')
                ]);
                if (remoteReady === 'OK') {
                    updateApiBaseUrl(remoteUrl, { preserveLanIp: true });
                    window.dispatchEvent(new CustomEvent('server-discovered', { detail: { url: remoteUrl, via: 'remote_funnel_parallel' } }));
                    isDiscovering = false;
                    return remoteUrl;
                }
            }
        }

        // Fallback automático fuera del negocio (4G/5G): reutilizar promesa paralela si ya se lanzó
        if (remoteUrl && remoteUrl !== currentUrl) {
            const remoteHealthy = remoteProbePromise
                ? await remoteProbePromise
                : await checkServerHealth(remoteUrl, {
                    requireMasterHost: currentRole === 'client',
                    verifyPairedFingerprint: true,
                    timeoutMs: 4500
                });
            if (remoteHealthy) {
                updateApiBaseUrl(remoteUrl, { preserveLanIp: true });
                window.dispatchEvent(new CustomEvent('server-discovered', { detail: { url: remoteUrl, via: 'remote_funnel' } }));
                isDiscovering = false;
                return remoteUrl;
            }
        }
    } catch {
        // Silent catch
    } finally {
        isDiscovering = false;
    }
    return null;
};

// Interceptor: Attach baseURL fallback + RFC1918/HTTPS guard + Authorization Bearer token + LAN Sync Key
api.interceptors.request.use((config) => {
    if (!config.baseURL && !config.url?.startsWith('http')) {
        const fallbackUrl = getBaseUrl();
        if (fallbackUrl) {
            config.baseURL = fallbackUrl;
        } else {
            return Promise.reject(new Error('Sin servidor configurado'));
        }
    }
    const targetUrl = config.url?.startsWith('http') ? config.url : (config.baseURL || '');
    if (targetUrl.toLowerCase().startsWith('http://')) {
        try {
            const parsedTarget = new URL(targetUrl);
            if (!isPrivateLanOrLocalHost(parsedTarget.hostname)) {
                return Promise.reject(new Error(`Conexión HTTP insegura bloqueada hacia host público (${parsedTarget.hostname}). Usa HTTPS.`));
            }
        } catch (_) {
            return Promise.reject(new Error('URL de servidor inválida o insegura.'));
        }
    }
    const token = secureMobileStorage.getToken();
    if (token && !config.headers['Authorization'] && !config.headers['authorization']) {
        config.headers['Authorization'] = `Bearer ${token}`;
    }
    const envSyncKey = secureMobileStorage.getSyncKey();
    if (envSyncKey && !config.headers['x-sync-key'] && !config.headers['X-Sync-Key']) {
        config.headers['x-sync-key'] = envSyncKey;
    }
    const rawCompanyId = localStorage.getItem('companyId');
    const trimmedCompanyId = rawCompanyId ? String(rawCompanyId).trim() : '';
    const activeCompanyId = (trimmedCompanyId && trimmedCompanyId !== 'null' && trimmedCompanyId !== 'undefined')
        ? trimmedCompanyId
        : '2';
    if (!config.headers['x-company-id'] && !config.headers['X-Company-Id']) {
        config.headers['x-company-id'] = activeCompanyId;
    }
    // Solo enviar el header CORS custom X-Api-Major a servidores que anunciaron soporte en /hello
    // (evita bloqueos CORS preflight al actualizar el móvil por OTA antes de actualizar la PC del negocio).
    if (!config.headers['X-Api-Major'] && !config.headers['x-api-major'] && doesServerSupportApiMajorHeader(targetUrl)) {
        config.headers['X-Api-Major'] = String(CLIENT_API_MAJOR);
    }
    try {
        const termId = getTerminalId();
        if (termId && !config.headers['x-terminal-id'] && !config.headers['X-Terminal-Id']) {
            config.headers['x-terminal-id'] = termId;
        }
    } catch (termErr) {
        console.warn('[API] Error adjuntando terminalId:', termErr?.message);
    }
    config.__isaacStartTs = (typeof performance !== 'undefined' && typeof performance.now === 'function')
        ? performance.now()
        : Date.now();
    return config;
});

const HEAVY_LATENCY_URL_PATTERN = /\/(ai|catalog|import|parse|reparse|scanners?|backup|restore|reports?|export|pdf|upload|whatsapp|vision|ocr)/i;

// Response Interceptor: Handle 401 Unauthorized & 403 License Required globally
api.interceptors.response.use(
    (response) => {
        const startTs = response?.config?.__isaacStartTs;
        const reqMethod = String(response?.config?.method || 'get').toLowerCase();
        const reqUrl = String(response?.config?.url || '');
        if (typeof startTs === 'number' && reqMethod === 'get' && !HEAVY_LATENCY_URL_PATTERN.test(reqUrl)) {
            const nowTs = (typeof performance !== 'undefined' && typeof performance.now === 'function')
                ? performance.now()
                : Date.now();
            const elapsedMs = nowTs - startTs;
            if (elapsedMs >= 0 && elapsedMs <= 15000) {
                recordNetworkLatency(elapsedMs);
            }
        }
        return response;
    },
    (error) => {
        if (error.response) {
            if (error.response.status === 401) {
                const isLogout = error.config && error.config.url && error.config.url.includes('/auth/logout');
                const isLogin = error.config && error.config.url && error.config.url.includes('/auth/login');
                const isMe = error.config && error.config.url && error.config.url.includes('/auth/me');
                const isLoginPage = window.location.hash.includes('/login') || window.location.pathname.includes('/login');
                const isLockScreen = document.body?.dataset?.screenLocked === 'true';

                const reqHeaders = error.config?.headers || {};
                const rawAuthHeader = typeof reqHeaders.get === 'function'
                    ? reqHeaders.get('Authorization')
                    : (reqHeaders.Authorization || reqHeaders.authorization || '');
                const sentBearerToken = String(rawAuthHeader || '').trim().toLowerCase().startsWith('bearer ');
                const isOfflineNoToken = typeof localStorage !== 'undefined'
                    && localStorage.getItem('isaac_pos_is_offline_mode') === 'true'
                    && !secureMobileStorage.getToken();
                const hasActiveSession = secureMobileStorage.isSessionActive();

                if (!isLogout && !isLogin && !isMe && !isLoginPage && !isLockScreen) {
                    if (isOfflineNoToken && !sentBearerToken) {
                        window.dispatchEvent(new CustomEvent('auth-online-reauth-needed', {
                            detail: { reason: 'Sesión offline detectó retorno del servidor PC; se requiere obtener JWT fresco.' }
                        }));
                    } else if (hasActiveSession || sentBearerToken) {
                        window.dispatchEvent(new CustomEvent('auth-unauthorized'));
                    }
                }
            } else if (error.response.status === 426) {
                const data = error.response.data || {};
                console.warn('[API] Contrato de versión incompatible (426 Upgrade Required):', data);
                if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                    window.dispatchEvent(new CustomEvent('isaac-api-upgrade-required', {
                        detail: {
                            clientApiMajor: data.clientApiMajor || CLIENT_API_MAJOR,
                            serverApiMajor: data.serverApiMajor || null,
                            minApkVersionCode: data.minApkVersionCode || null,
                            message: data.message || 'Se requiere actualizar la aplicación para continuar.'
                        }
                    }));
                }
            } else if (error.response.status === 403) {
                const data = error.response.data;
                if (data && (
                    data.error === 'licencia_requerida' ||
                    data.error === 'licencia_invalida' ||
                    data.error === 'licencia_suspendida' ||
                    data.error === 'licencia_verificacion_requerida' ||
                    data.error === 'plan_no_permite_terminales' ||
                    data.error === 'max_registers_exceeded'
                )) {
                    console.warn('[API] Requerimiento de licencia detectado:', data.message || data.reason || data.error);
                    window.dispatchEvent(new CustomEvent('license-required', { detail: data }));
                }
            }
        } else if (
            typeof window !== 'undefined' &&
            !window.electronAPI &&
            navigator.onLine !== false &&
            localStorage.getItem('isaac_pos_is_cloud_mode') !== 'true' &&
            !(localStorage.getItem('isaac_pos_is_offline_mode') === 'true' && !secureMobileStorage.getToken())
        ) {
            const now = Date.now();
            if (!window.__lastDhcpHealAt || now - window.__lastDhcpHealAt > 30000) {
                window.__lastDhcpHealAt = now;
                setTimeout(() => { autoDiscoverServer().catch(() => {}); }, 200);
            }
        }
        return Promise.reject(error);
    }
);

// Gentle background check on app start (mobile/tablet only - desktop uses local server or manual setup)
if (typeof window !== 'undefined') {
    const isDesktop = Boolean(window.electronAPI);
    const isClientRole = localStorage.getItem('isaac_pos_node_role') === 'client';
    if (!isDesktop || isClientRole) {
        setTimeout(() => {
            const currentUrl = api.defaults.baseURL || getBaseUrl();
            checkServerHealth(currentUrl).then(ok => {
                if (!ok) {
                    autoDiscoverServer().catch(() => {});
                }
            }).catch(() => {});
        }, 1500);
    }

    // Reacción instantánea a cambios Wi-Fi <-> 4G emitidos por ConnectivityManager.NetworkCallback en Android nativo
    if (typeof Capacitor !== 'undefined' && Capacitor.isNativePlatform() && typeof PosNativeHardware?.addListener === 'function') {
        PosNativeHardware.addListener('nativeNetworkChanged', (netInfo) => {
            try {
                window.dispatchEvent(new CustomEvent('isaac-native-network-changed', { detail: netInfo || {} }));
                if (!netInfo?.isConnected) return;
                const savedLan = getSavedLanServerIp();
                const remoteUrl = getRemoteServerUrl();
                if (netInfo.isWifi && savedLan) {
                    globalThis.__isaacLanUnreachableUntil = 0;
                    autoDiscoverServer().then((found) => {
                        if (found) window.dispatchEvent(new CustomEvent('lan-sync-trigger'));
                    }).catch(() => {});
                } else if (netInfo.isCellular) {
                    globalThis.__isaacLanUnreachableUntil = Math.max(Number(globalThis.__isaacLanUnreachableUntil || 0), Date.now() + 60000);
                    if (remoteUrl) {
                        const currentBase = api.defaults.baseURL || getBaseUrl();
                        if (currentBase !== remoteUrl) {
                            updateApiBaseUrl(remoteUrl);
                        }
                        window.dispatchEvent(new CustomEvent('lan-sync-trigger'));
                    }
                }
            } catch {
                // Ignorar error procesando transición de red nativa
            }
        }).catch(() => {});
    }
}

export default api;
