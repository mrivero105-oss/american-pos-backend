import { Capacitor } from '@capacitor/core';
import { CapacitorUpdater } from '@capgo/capacitor-updater';
import axios from 'axios';
import toast from 'react-hot-toast';
import { CLIENT_API_MAJOR, getBaseUrl, isPrivateLanOrLocalHost } from './api';
import { getSupabaseStoragePublicUrl } from '../config/supabaseConfig';
import { OTA_PUBLIC_KEY_PEM } from '../config/otaPublicKey';
import { computeSha256Hex, verifyRsaSha256Bytes } from '../utils/clientLicenseValidator';
import { recordDiagnosticEvent } from './mobileDiagnosticsService';
import { reportOtaTelemetry } from './fleetTelemetryService';

const NATIVE_APK_VERSION_CODE_KEY = 'isaac_pos_native_apk_version_code';
const OTA_READY_EVENT = 'isaac-ota-update-ready';
const OTA_APK_UPGRADE_EVENT = 'isaac-apk-upgrade-required';
const OTA_STAGED_SESSION_KEY = 'isaac_pos_ota_staged_version';
const OTA_CHANNEL_STORAGE_KEY = 'isaac_pos_ota_channel';
const OTA_RECHECK_COOLDOWN_MS = 30 * 60 * 1000;

let isChecking = false;
let isInitialized = false;
let updateReady = false;
let newVersionDownloaded = null;
let lastOtaCheckTimestamp = 0;
let cachedDistributionInfo = null;
const updateReadyListeners = new Set();

export function getOtaChannel() {
    try {
        const stored = String(localStorage.getItem(OTA_CHANNEL_STORAGE_KEY) || 'stable').trim().toLowerCase();
        return stored === 'canary' ? 'canary' : 'stable';
    } catch {
        return 'stable';
    }
}

export function setOtaChannel(channel) {
    const normalized = String(channel || '').trim().toLowerCase() === 'canary' ? 'canary' : 'stable';
    try {
        localStorage.setItem(OTA_CHANNEL_STORAGE_KEY, normalized);
    } catch {
        // Entornos sin storage
    }
    return normalized;
}

export async function getNativeDistributionInfo() {
    if (cachedDistributionInfo) return cachedDistributionInfo;
    const fallback = {
        distribution: 'enterpriseDirect',
        httpsOnly: false,
        allowDirectApkDownload: true
    };
    try {
        const plugin = typeof window !== 'undefined' ? window.Capacitor?.Plugins?.PosNativeHardware : null;
        if (plugin?.getDistributionInfo) {
            const info = await plugin.getDistributionInfo();
            cachedDistributionInfo = {
                distribution: info?.distribution || 'enterpriseDirect',
                httpsOnly: Boolean(info?.httpsOnly),
                allowDirectApkDownload: info?.allowDirectApkDownload !== false
            };
            return cachedDistributionInfo;
        }
    } catch {
        // Fallback seguro para versiones anteriores del APK
    }
    return fallback;
}

/**
 * Evalúa el contrato de compatibilidad firmado entre el manifiesto OTA remoto y el APK/API local.
 * Fail-closed: bloquea OTA si el APK instalado es más antiguo que minApkVersionCode o si apiMajor difiere.
 */
export function evaluateOtaCompatibilityContract(remoteManifest, options = {}) {
    if (!remoteManifest || typeof remoteManifest !== 'object') {
        return { compatible: false, reason: 'INVALID_MANIFEST' };
    }
    const minApkCode = Number(remoteManifest.minApkVersionCode || 0) || 0;
    const remoteApiMajor = Number(remoteManifest.apiMajor || 0) || 0;
    const remoteChannel = String(remoteManifest.channel || 'stable').trim().toLowerCase();

    const currentApkCode = Number(options.currentApkVersionCode ?? getEmbeddedNativeApkVersionCode()) || 0;
    const clientApiMajor = Number(options.clientApiMajor ?? CLIENT_API_MAJOR) || 2;
    const allowedChannel = String(options.allowedChannel ?? getOtaChannel()).trim().toLowerCase();

    if (minApkCode > 0 && currentApkCode > 0 && currentApkCode < minApkCode) {
        return {
            compatible: false,
            reason: 'APK_UPGRADE_REQUIRED',
            requiredApkVersionCode: minApkCode,
            currentApkVersionCode: currentApkCode,
            message: `Esta actualización requiere el APK v${minApkCode} o superior (instalado: v${currentApkCode}).`
        };
    }

    if (remoteApiMajor > 0 && remoteApiMajor !== clientApiMajor) {
        return {
            compatible: false,
            reason: 'API_MAJOR_MISMATCH',
            remoteApiMajor,
            clientApiMajor,
            message: `Incompatibilidad de protocolo API (OTA v${remoteApiMajor} vs app v${clientApiMajor}). Actualiza la aplicación completa.`
        };
    }

    if (remoteChannel === 'canary' && allowedChannel !== 'canary') {
        return {
            compatible: false,
            reason: 'CHANNEL_MISMATCH',
            remoteChannel,
            allowedChannel,
            message: 'Paquete del canal canary ignorado en canal estable.'
        };
    }

    return {
        compatible: true,
        minApkVersionCode: minApkCode,
        apiMajor: remoteApiMajor || clientApiMajor,
        channel: remoteChannel
    };
}

function getEmbeddedNativeApkVersionCode() {
    try {
        if (typeof globalThis !== 'undefined' && globalThis.__ISAAC_APK_VERSION_CODE__) {
            return Number(globalThis.__ISAAC_APK_VERSION_CODE__) || 0;
        }
        const envCode = typeof import.meta !== 'undefined' ? import.meta.env?.VITE_APK_VERSION_CODE : 0;
        return Number(envCode) || 0;
    } catch {
        return 0;
    }
}

function getEmbeddedMobileBuildVersion() {
    try {
        if (typeof globalThis !== 'undefined' && globalThis.__ISAAC_MOBILE_BUILD_VERSION__) {
            return String(globalThis.__ISAAC_MOBILE_BUILD_VERSION__).trim();
        }
        const envVer = typeof import.meta !== 'undefined' ? import.meta.env?.VITE_MOBILE_BUILD_VERSION : '';
        return String(envVer || '').trim();
    } catch {
        return '';
    }
}

function isUsableVersionString(ver) {
    const clean = String(ver || '').trim().toLowerCase();
    if (!clean || clean === 'builtin' || clean === 'unknown' || clean === 'default') {
        return false;
    }
    return /^v?\d+(\.\d+)*/.test(clean);
}

function notifyUpdateReadyListeners(version) {
    const payload = { ready: Boolean(updateReady), version: version || newVersionDownloaded };
    for (const listener of updateReadyListeners) {
        try {
            listener(payload);
        } catch (err) {
            console.warn('[OTA_UPDATE] Error en listener de UI OTA:', err?.message);
        }
    }
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        try {
            window.dispatchEvent(new CustomEvent(OTA_READY_EVENT, { detail: payload }));
        } catch {
            // Entornos sin CustomEvent
        }
    }
}

/**
 * Compara dos versiones numéricas/semver separadas por punto (ej. "24.4.3.1795365711").
 * Retorna:
 *  > 0 si remoteVer > localVer (actualización válida)
 *    0 si son equivalentes
 *  < 0 si remoteVer < localVer (downgrade — debe rechazarse)
 */
export function compareOtaVersions(remoteVer, localVer) {
    const parseParts = (v) => String(v || '')
        .trim()
        .replace(/^v/i, '')
        .split('.')
        .map((seg) => {
            const m = seg.match(/^\d+/);
            return m ? Number(m[0]) : 0;
        });

    const a = parseParts(remoteVer);
    const b = parseParts(localVer);
    const len = Math.max(a.length, b.length);
    for (let i = 0; i < len; i++) {
        const av = a[i] || 0;
        const bv = b[i] || 0;
        if (av > bv) return 1;
        if (av < bv) return -1;
    }
    return 0;
}

function hasValidManifestSignatureShape(manifest) {
    if (!manifest || !manifest.version || !manifest.bundleUrl) return false;
    const hasSig = Boolean(String(manifest.otaSignature || '').trim());
    const hasManifestSig = Boolean(String(manifest.otaManifestSignature || '').trim());
    const hasManifestSigV2 = Boolean(String(manifest.otaManifestSignatureV2 || '').trim());
    const isV2 = Number(manifest.otaManifestVersion || 0) >= 2;
    const hasBuildTime = Boolean(String(manifest.buildTime || '').trim());
    const hasSha = /^[a-f0-9]{64}$/i.test(String(manifest.checksum || '').trim());
    return hasSig && hasManifestSig && hasManifestSigV2 && isV2 && hasBuildTime && hasSha;
}

/**
 * Selecciona el mejor manifiesto OTA entre múltiples orígenes (LAN PC vs Supabase Cloud).
 * Reglas:
 * 1. Prioriza candidatos con firma RSA-SHA256 + checksum SHA-256 válidos sobre los no firmados.
 * 2. Entre los candidatos válidos, elige siempre la versión más alta (compareOtaVersions).
 * 3. Ante igualdad de versión, prefiere el servidor LAN PC (descarga instantánea sin internet).
 * 4. Si ninguno tiene firma, retorna el primero disponible para que el flujo principal falle cerrado con error claro.
 */
export function selectBestOtaCandidate(candidates = []) {
    const validStructure = (candidates || []).filter(
        (c) => c && c.manifest && c.manifest.version && c.manifest.bundleUrl
    );
    if (validStructure.length === 0) return null;

    const signed = validStructure.filter((c) => hasValidManifestSignatureShape(c.manifest));
    const pool = signed.length > 0 ? signed : validStructure;

    const sourcePriority = (src) => (src === 'lan' ? 2 : 1);

    return [...pool].sort((a, b) => {
        const cmp = compareOtaVersions(b.manifest.version, a.manifest.version);
        if (cmp !== 0) return cmp;
        return sourcePriority(b.source) - sourcePriority(a.source);
    })[0];
}

/**
 * Valida la política de transporte de descarga OTA (fallo cerrado):
 * - En Internet pública exige HTTPS obligatorio.
 * - Solo permite HTTP sin TLS para servidores POS PC en red privada local (RFC1918 / loopback / .local),
 *   donde la integridad y autenticidad se garantizan mediante firma criptográfica RSA-SHA256 + SHA-256.
 */
export function assertSafeOtaDownloadUrl(rawUrl, options = {}) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || '').trim());
    } catch {
        throw new Error('URL de descarga OTA inválida. Actualización rechazada.');
    }

    if (parsed.protocol === 'https:') {
        return parsed.toString();
    }
    if (!options.httpsOnly && parsed.protocol === 'http:' && isPrivateLanOrLocalHost(parsed.hostname)) {
        return parsed.toString();
    }
    throw new Error(
        options.httpsOnly
            ? 'URL de descarga OTA rechazada: esta distribución exige HTTPS obligatorio.'
            : 'URL de descarga OTA insegura: solo se permite HTTPS en Internet o HTTP en red local privada.'
    );
}

/**
 * Verifica integridad criptográfica estricta (fallo cerrado) de un paquete OTA descargado.
 * - Exige checksum SHA-256 válido (64 hex chars) y coincidencia exacta con los bytes descargados.
 * - Exige firma digital RSA-SHA256 obligatoria contra la clave pública OTA dedicada embebida.
 * - Valida otaManifestSignature (v1) y, si existen campos v2 (minApkVersionCode/apiMajor/channel), exige otaManifestSignatureV2.
 */
export async function verifyOtaPackageIntegrity(bundleBytes, remoteManifest, options = {}) {
    if (!bundleBytes) {
        throw new Error('Paquete OTA vacío o ilegible.');
    }
    const bytes = bundleBytes instanceof Uint8Array
        ? bundleBytes
        : new Uint8Array(bundleBytes);

    if (bytes.byteLength === 0) {
        throw new Error('Paquete OTA vacío (0 bytes).');
    }

    const expectedChecksum = String(remoteManifest?.checksum || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(expectedChecksum)) {
        throw new Error('Manifiesto OTA sin checksum SHA-256 válido. Actualización rechazada.');
    }

    const actualChecksum = (await computeSha256Hex(bytes)).toLowerCase();
    if (actualChecksum !== expectedChecksum) {
        throw new Error('Integridad SHA-256 del paquete OTA inválida. Actualización rechazada.');
    }

    const publicKeyPem = options.publicKeyPem || OTA_PUBLIC_KEY_PEM;
    const signature = String(remoteManifest?.otaSignature || '').trim();
    if (!signature) {
        throw new Error('Paquete OTA sin firma digital RSA-SHA256 obligatoria. Actualización rechazada.');
    }

    const isSignatureValid = await verifyRsaSha256Bytes(bytes, signature, publicKeyPem);
    if (!isSignatureValid) {
        throw new Error('Firma criptográfica RSA-SHA256 del paquete OTA inválida. Actualización rechazada.');
    }

    const manifestSignature = String(remoteManifest?.otaManifestSignature || '').trim();
    const manifestVersion = String(remoteManifest?.version || '').trim();
    const manifestBuildTime = String(remoteManifest?.buildTime || '').trim();
    if (!manifestSignature || !manifestVersion || !manifestBuildTime) {
        throw new Error('Manifiesto OTA sin firma criptográfica otaManifestSignature/buildTime obligatoria. Actualización rechazada.');
    }

    const canonical = `${manifestVersion}|${expectedChecksum}|${manifestBuildTime}`;
    const manifestBytes = new TextEncoder().encode(canonical);
    const isManifestValid = await verifyRsaSha256Bytes(
        manifestBytes,
        manifestSignature,
        publicKeyPem
    );
    if (!isManifestValid) {
        throw new Error('Firma criptográfica del manifiesto OTA inválida. Actualización rechazada.');
    }

    // Contrato v2 obligatorio (fail-closed): previene ataque de downgrade MITM v2 -> v1
    // donde un atacante elimina minApkVersionCode/apiMajor/channel/otaManifestSignatureV2.
    const manifestVersionNum = Number(remoteManifest?.otaManifestVersion || 0);
    const sigV2 = String(remoteManifest?.otaManifestSignatureV2 || '').trim();
    if (manifestVersionNum < 2 || !sigV2) {
        throw new Error('Manifiesto OTA rechazado: se exige contrato firmado v2 (otaManifestVersion >= 2 y otaManifestSignatureV2) para prevenir ataques de downgrade.');
    }

    const minApk = Number(remoteManifest?.minApkVersionCode || 0) || 0;
    const apiMajor = Number(remoteManifest?.apiMajor || 0) || 0;
    const channel = String(remoteManifest?.channel || 'stable').trim().toLowerCase();
    const canonicalV2 = `${manifestVersion}|${expectedChecksum}|${manifestBuildTime}|${minApk}|${apiMajor}|${channel}`;
    const isV2Valid = await verifyRsaSha256Bytes(
        new TextEncoder().encode(canonicalV2),
        sigV2,
        publicKeyPem
    );
    if (!isV2Valid) {
        throw new Error('Firma criptográfica v2 del contrato OTA (minApkVersionCode/apiMajor/channel) inválida. Actualización rechazada.');
    }
    return { verified: true, mode: 'rsa-sha256-v2', checksum: actualChecksum, minApkVersionCode: minApk, apiMajor, channel };
}

export const otaUpdateService = {
    /**
     * Detecta si el usuario instaló un APK nativo más reciente que un bundle OTA antiguo
     * cacheado por CapacitorUpdater y purga el bundle obsoleto para evitar que la UI vieja
     * oculte las nuevas capacidades nativas (ej. biometría v2 o mejoras de APK).
     */
    async reconcileBuiltinApkVersion(options = {}) {
        if (!Capacitor.isNativePlatform()) {
            return { purged: false };
        }
        try {
            let nativeApkCode = 0;
            if (options.embeddedVersionCode === undefined && typeof window !== 'undefined' && window.Capacitor?.Plugins?.PosNativeHardware?.getAppBuildInfo) {
                try {
                    const buildInfo = await window.Capacitor.Plugins.PosNativeHardware.getAppBuildInfo();
                    nativeApkCode = Number(buildInfo?.versionCode) || 0;
                } catch {
                    nativeApkCode = 0;
                }
            }
            const embeddedCode = options.embeddedVersionCode ?? (nativeApkCode > 0 ? nativeApkCode : getEmbeddedNativeApkVersionCode());
            const embeddedBuildVer = options.embeddedBuildVersion ?? getEmbeddedMobileBuildVersion();
            const storedCode = Number(localStorage.getItem(NATIVE_APK_VERSION_CODE_KEY) || '0') || 0;
            const current = await CapacitorUpdater.current().catch(() => null);
            const activeBundleId = current?.bundle?.id || 'builtin';
            const activeBundleVer = isUsableVersionString(current?.bundle?.version) ? current.bundle.version : '';
            const nativeVer = isUsableVersionString(current?.native) ? current.native : '';
            const effectiveBuiltinVer = (isUsableVersionString(embeddedBuildVer) && (!nativeVer || compareOtaVersions(embeddedBuildVer, nativeVer) >= 0))
                ? embeddedBuildVer
                : nativeVer;

            const apkUpgradedByCode = embeddedCode > 0 && storedCode > 0 && embeddedCode > storedCode;
            const apkNewerThanOtaBundle =
                activeBundleId !== 'builtin' &&
                Boolean(effectiveBuiltinVer) &&
                Boolean(activeBundleVer) &&
                compareOtaVersions(effectiveBuiltinVer, activeBundleVer) > 0;

            if (embeddedCode > 0) {
                localStorage.setItem(NATIVE_APK_VERSION_CODE_KEY, String(embeddedCode));
            }

            if ((apkUpgradedByCode && activeBundleId !== 'builtin') || apkNewerThanOtaBundle) {
                console.log('[OTA_UPDATE] 🧹 APK más reciente detectado; purgando bundle OTA antiguo:', activeBundleId, activeBundleVer);
                localStorage.removeItem('isaac_pos_ota_version');
                if (typeof sessionStorage !== 'undefined') {
                    sessionStorage.removeItem(OTA_STAGED_SESSION_KEY);
                }
                if (typeof CapacitorUpdater.reset === 'function') {
                    await CapacitorUpdater.reset();
                }
                return { purged: true, previousBundleId: activeBundleId, previousVersion: activeBundleVer };
            }

            return { purged: false };
        } catch (err) {
            console.warn('[OTA_UPDATE] Aviso verificando reconciliación de APK nativo:', err?.message || err);
            return { purged: false, error: err };
        }
    },

    async init() {
        if (!Capacitor.isNativePlatform()) {
            return;
        }
        if (isInitialized) {
            return;
        }
        isInitialized = true;

        try {
            await CapacitorUpdater.notifyAppReady();
            console.log('[OTA_UPDATE] 🚀 App lista confirmada ante CapacitorUpdater.');
        } catch (e) {
            console.warn('[OTA_UPDATE] Advertencia en notifyAppReady:', e?.message || e);
        }

        const reconciled = await this.reconcileBuiltinApkVersion();
        if (reconciled?.purged) {
            return;
        }

        // Si ya existe un bundle OTA en cola esperando reinicio, mostrar banner sin volver a descargar
        try {
            if (typeof CapacitorUpdater.getNextBundle === 'function') {
                const pendingNext = await CapacitorUpdater.getNextBundle();
                if (pendingNext && pendingNext.id && pendingNext.id !== 'builtin' && isUsableVersionString(pendingNext.version)) {
                    updateReady = true;
                    newVersionDownloaded = pendingNext.version;
                    notifyUpdateReadyListeners(pendingNext.version);
                }
            }
        } catch {
            // Ignorar error consultando nextBundle
        }

        setTimeout(() => {
            this.checkForUpdates({ silent: true }).catch((err) => {
                console.warn('[OTA_UPDATE] Error en verificación inicial:', err?.message || err);
            });
        }, 4500);

        // Re-chequeo periódico al regresar a primer plano (cooldown de 30 min para ahorrar batería/datos)
        if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', () => {
                if (document.visibilityState === 'visible' && !isChecking && !updateReady) {
                    const elapsed = Date.now() - lastOtaCheckTimestamp;
                    if (elapsed >= OTA_RECHECK_COOLDOWN_MS) {
                        this.checkForUpdates({ silent: true }).catch(() => {});
                    }
                }
            });
        }
    },

    async getCurrentVersion() {
        if (!Capacitor.isNativePlatform()) {
            return 'Web / Localhost';
        }
        const embeddedBuildVer = getEmbeddedMobileBuildVersion();
        const storedOtaVer = localStorage.getItem('isaac_pos_ota_version') || '';
        try {
            const current = await CapacitorUpdater.current();
            const isBuiltin = !current?.bundle?.id || current.bundle.id === 'builtin';
            const bundleVer = !isBuiltin && isUsableVersionString(current?.bundle?.version) ? current.bundle.version : '';
            const nativeVer = isUsableVersionString(current?.native) ? current.native : '';

            if (bundleVer) {
                if (isUsableVersionString(embeddedBuildVer) && compareOtaVersions(embeddedBuildVer, bundleVer) > 0) {
                    return embeddedBuildVer;
                }
                return bundleVer;
            }
            if (isUsableVersionString(embeddedBuildVer)) {
                return (!nativeVer || compareOtaVersions(embeddedBuildVer, nativeVer) >= 0) ? embeddedBuildVer : nativeVer;
            }
            if (nativeVer) {
                return nativeVer;
            }
            return isUsableVersionString(storedOtaVer) ? storedOtaVer : '1.0.0';
        } catch {
            if (isUsableVersionString(embeddedBuildVer)) return embeddedBuildVer;
            return isUsableVersionString(storedOtaVer) ? storedOtaVer : '1.0.0';
        }
    },

    /**
     * Consulta la PC principal en LAN primero y Supabase Cloud en paralelo,
     * eligiendo siempre la versión firmada RSA-SHA256 más alta (con preferencia LAN en empate).
     * Política estricta (Fallo Cerrado):
     * - Anti-downgrade: exige remote.version > currentVer.
     * - Firma RSA-SHA256 + SHA-256 obligatorios contra OTA_PUBLIC_KEY_PEM antes de instalar.
     * - Pasa el checksum SHA-256 firmado y verificado de forma obligatoria a CapacitorUpdater.download.
     */
    async checkForUpdates(options = { silent: true, immediate: false, onProgress: null }) {
        if (!Capacitor.isNativePlatform()) {
            if (!options.silent) {
                toast('Las actualizaciones OTA automáticas funcionan en la app nativa móvil (APK).', { icon: 'ℹ️' });
            }
            return { updateAvailable: false };
        }

        if (isChecking) {
            return { updateAvailable: false, checking: true };
        }

        isChecking = true;
        lastOtaCheckTimestamp = Date.now();
        const toastId = !options.silent ? toast.loading('Buscando actualizaciones...') : null;

        let baseUrl = '';
        const activeChannel = getOtaChannel();
        const distInfo = await getNativeDistributionInfo();
        const manifestFile = activeChannel === 'canary' ? 'version-canary.json' : 'version.json';
        let currentApkVersionCode = getEmbeddedNativeApkVersionCode();
        try {
            const plugin = typeof window !== 'undefined' ? window.Capacitor?.Plugins?.PosNativeHardware : null;
            if (plugin?.getAppBuildInfo) {
                const buildInfo = await plugin.getAppBuildInfo();
                if (Number(buildInfo?.versionCode) > 0) {
                    currentApkVersionCode = Number(buildInfo.versionCode);
                }
            }
        } catch {
            // Fallback a valor embebido
        }

        try {
            baseUrl = getBaseUrl() || '';
            const cloudManifestUrl = getSupabaseStoragePublicUrl('app-updates', manifestFile);
            const cloudStableUrl = activeChannel === 'canary'
                ? getSupabaseStoragePublicUrl('app-updates', 'version.json')
                : null;

            const fetchLanManifest = async () => {
                if (!baseUrl) return null;
                if (distInfo.httpsOnly && !baseUrl.toLowerCase().startsWith('https://')) {
                    return null;
                }
                try {
                    const r = await axios.get(`${baseUrl}/${manifestFile}?_t=${Date.now()}`, { timeout: 4000 });
                    return r?.data ? { source: 'lan', baseUrl, manifest: r.data } : null;
                } catch {
                    if (manifestFile !== 'version.json') {
                        try {
                            const rStable = await axios.get(`${baseUrl}/version.json?_t=${Date.now()}`, { timeout: 4000 });
                            return rStable?.data ? { source: 'lan', baseUrl, manifest: rStable.data } : null;
                        } catch {
                            // Seguir a fallback
                        }
                    }
                    try {
                        const rFallback = await axios.get(`${baseUrl}/api/app-update-info`, { timeout: 4000 });
                        return rFallback?.data ? { source: 'lan', baseUrl, manifest: rFallback.data } : null;
                    } catch {
                        return null;
                    }
                }
            };

            const fetchCloudManifest = async () => {
                if (!cloudManifestUrl) return null;
                try {
                    const r = await axios.get(`${cloudManifestUrl}?_t=${Date.now()}`, { timeout: 5000 });
                    return r?.data ? { source: 'cloud', baseUrl: '', manifest: r.data } : null;
                } catch (cloudErr) {
                    if (cloudStableUrl) {
                        try {
                            const rStable = await axios.get(`${cloudStableUrl}?_t=${Date.now()}`, { timeout: 5000 });
                            return rStable?.data ? { source: 'cloud', baseUrl: '', manifest: rStable.data } : null;
                        } catch {
                            // Ignorar
                        }
                    }
                    console.warn('[OTA_UPDATE] Supabase Storage no disponible:', cloudErr?.message);
                    return null;
                }
            };

            const settled = await Promise.all([fetchLanManifest(), fetchCloudManifest()]);
            const candidates = settled.filter(Boolean);

            if (candidates.length === 0) {
                if (toastId) toast.dismiss(toastId);
                return { updateAvailable: false };
            }

            const selected = selectBestOtaCandidate(candidates);
            const remote = selected?.manifest || null;
            if (!remote || !remote.version || !remote.bundleUrl) {
                if (toastId) toast.error('Respuesta inválida del servidor.');
                return { updateAvailable: false };
            }

            const currentVer = await this.getCurrentVersion();
            console.log(`[OTA_UPDATE] Origen elegido: ${selected.source.toUpperCase()} (${activeChannel}) | Actual: ${currentVer} | Remota: ${remote.version}`);

            // Protección anti-downgrade monotónica
            const cmp = compareOtaVersions(remote.version, currentVer);
            if (cmp <= 0) {
                if (cmp < 0) {
                    console.warn(`[OTA_UPDATE] 🛡️ Downgrade bloqueado: remota ${remote.version} < actual ${currentVer}`);
                }
                if (toastId) toast.success('La aplicación ya está en la última versión.', { id: toastId });
                reportOtaTelemetry({
                    status: 'up_to_date',
                    currentVersion: currentVer,
                    targetVersion: remote.version,
                    source: selected.source,
                    channel: activeChannel,
                    distribution: distInfo.distribution
                }).catch(() => {});
                return { updateAvailable: false, currentVersion: currentVer, downgradeBlocked: cmp < 0, source: selected.source };
            }

            // Contrato de compatibilidad APK/API/Canal (fail-closed)
            const compat = evaluateOtaCompatibilityContract(remote, {
                currentApkVersionCode,
                clientApiMajor: CLIENT_API_MAJOR,
                allowedChannel: activeChannel
            });
            if (!compat.compatible) {
                recordDiagnosticEvent('warn', 'ota', `OTA v${remote.version} bloqueada por contrato: ${compat.reason}`, compat);
                reportOtaTelemetry({
                    status: compat.reason === 'APK_UPGRADE_REQUIRED' ? 'blocked_min_apk' : 'blocked_api_major',
                    currentVersion: currentVer,
                    targetVersion: remote.version,
                    source: selected.source,
                    channel: activeChannel,
                    distribution: distInfo.distribution,
                    requiredApkVersionCode: compat.requiredApkVersionCode || 0,
                    errorCode: compat.reason,
                    message: compat.message || ''
                }).catch(() => {});
                if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                    window.dispatchEvent(new CustomEvent(OTA_APK_UPGRADE_EVENT, {
                        detail: {
                            ...compat,
                            remoteVersion: remote.version,
                            distribution: distInfo.distribution,
                            allowDirectApkDownload: distInfo.allowDirectApkDownload
                        }
                    }));
                }
                if (toastId) {
                    toast.error(
                        distInfo.distribution === 'playStore'
                            ? 'Actualiza Isaac POS desde Google Play para recibir esta versión.'
                            : (compat.message || 'Se requiere actualizar el APK instalado.'),
                        { id: toastId, duration: 6000 }
                    );
                }
                return {
                    updateAvailable: false,
                    apkUpgradeRequired: compat.reason === 'APK_UPGRADE_REQUIRED',
                    apiMajorMismatch: compat.reason === 'API_MAJOR_MISMATCH',
                    compatibility: compat,
                    distribution: distInfo.distribution
                };
            }

            // Evitar redescargar en bucle si esta versión ya está en cola (staged) esperando reinicio
            const stagedInSession = typeof sessionStorage !== 'undefined'
                ? sessionStorage.getItem(OTA_STAGED_SESSION_KEY)
                : null;
            let alreadyStaged = stagedInSession === remote.version;
            if (!alreadyStaged && typeof CapacitorUpdater.getNextBundle === 'function') {
                try {
                    const nextBundle = await CapacitorUpdater.getNextBundle();
                    if (nextBundle?.id && nextBundle.id !== 'builtin' && nextBundle.version === remote.version) {
                        alreadyStaged = true;
                    }
                } catch {
                    // Ignorar si getNextBundle no está disponible
                }
            }
            if (alreadyStaged) {
                updateReady = true;
                newVersionDownloaded = remote.version;
                notifyUpdateReadyListeners(remote.version);
                if (toastId) toast.dismiss(toastId);
                if (options.immediate) {
                    toast.success('¡Actualización lista! Reiniciando...', { duration: 1500 });
                    setTimeout(async () => {
                        await CapacitorUpdater.reload();
                    }, 900);
                } else if (!options.silent) {
                    toast.success('✨ ¡Actualización ya descargada! Toca "Reiniciar y aplicar".', { duration: 5000, icon: '🚀' });
                }
                return { updateAvailable: true, alreadyStaged: true, newVersion: remote.version, source: selected.source };
            }

            // Fail-closed antes de descargar: exigir firma RSA-SHA256 del paquete, firma del manifiesto v2 y checksum SHA-256
            if (!String(remote.otaSignature || '').trim()) {
                throw new Error('Paquete OTA sin firma digital RSA-SHA256 obligatoria. Actualización rechazada.');
            }
            if (!String(remote.otaManifestSignature || '').trim() || !String(remote.buildTime || '').trim()) {
                throw new Error('Manifiesto OTA sin firma criptográfica otaManifestSignature/buildTime obligatoria. Actualización rechazada.');
            }
            if (Number(remote.otaManifestVersion || 0) < 2 || !String(remote.otaManifestSignatureV2 || '').trim()) {
                throw new Error('Manifiesto OTA sin contrato firmado v2 (otaManifestVersion >= 2 y otaManifestSignatureV2). Actualización rechazada.');
            }
            if (!/^[a-f0-9]{64}$/i.test(String(remote.checksum || '').trim())) {
                throw new Error('Manifiesto OTA sin checksum SHA-256 válido. Actualización rechazada.');
            }

            const effectiveBase = selected.baseUrl || baseUrl;
            const rawDownloadUrl = remote.bundleUrl.startsWith('http')
                ? remote.bundleUrl
                : `${effectiveBase}${remote.bundleUrl}`;
            const downloadUrl = assertSafeOtaDownloadUrl(rawDownloadUrl, { httpsOnly: distInfo.httpsOnly });

            if (toastId) {
                toast.loading('Verificando firma digital RSA-SHA256...', { id: toastId });
            }

            const zipRes = await axios.get(downloadUrl, {
                responseType: 'arraybuffer',
                timeout: 60000
            });
            const verification = await verifyOtaPackageIntegrity(zipRes.data, remote, {
                publicKeyPem: options.publicKeyPem
            });
            console.log('[OTA_UPDATE] 🔐 Firma criptográfica RSA-SHA256 y checksum SHA-256 verificados correctamente.');
            recordDiagnosticEvent('info', 'ota', `Firma RSA-SHA256 verificada para v${remote.version}`, {
                source: selected.source,
                currentVer,
                remoteVer: remote.version
            });

            if (toastId) {
                toast.loading(`Instalando actualización v${remote.version.split('.').slice(-1)[0] || ''}...`, { id: toastId });
            }

            let progressListener = null;
            if (options.onProgress) {
                progressListener = await CapacitorUpdater.addListener('downloadProgress', (info) => {
                    const percent = Math.round(info.percent || 0);
                    options.onProgress(percent);
                });
            }

            console.log(`[OTA_UPDATE] 📥 Descargando bundle verificado desde: ${downloadUrl}`);
            const bundle = await CapacitorUpdater.download({
                url: downloadUrl,
                version: remote.version,
                checksum: verification.checksum
            });

            if (progressListener) {
                progressListener.remove();
            }

            console.log('[OTA_UPDATE] ✅ Bundle verificado listo:', bundle.id);

            // Programar con next() para NO recargar el WebView en medio del login o de una venta.
            // Solo si options.immediate es true (acción explícita del usuario) se aplica y reinicia de inmediato.
            if (typeof CapacitorUpdater.next === 'function') {
                await CapacitorUpdater.next({ id: bundle.id });
            } else {
                await CapacitorUpdater.set(bundle);
            }
            if (typeof sessionStorage !== 'undefined') {
                sessionStorage.setItem(OTA_STAGED_SESSION_KEY, remote.version);
            }
            recordDiagnosticEvent('info', 'ota', `Bundle OTA v${remote.version} en cola (nextBundle)`, {
                bundleId: bundle.id,
                source: selected.source,
                immediate: Boolean(options.immediate)
            });
            updateReady = true;
            newVersionDownloaded = remote.version;
            notifyUpdateReadyListeners(remote.version);
            reportOtaTelemetry({
                status: 'staged',
                currentVersion: currentVer,
                targetVersion: remote.version,
                source: selected.source,
                channel: activeChannel,
                distribution: distInfo.distribution
            }).catch(() => {});

            if (toastId) toast.dismiss(toastId);

            if (options.immediate) {
                toast.success('¡Actualización instalada! Reiniciando...', { duration: 1800 });
                setTimeout(async () => {
                    await CapacitorUpdater.reload();
                }, 1200);
            } else {
                toast.success('✨ ¡Actualización lista! Toca "Reiniciar y aplicar" en la barra superior.', {
                    duration: 7000,
                    icon: '🚀'
                });
            }

            return {
                updateAvailable: true,
                newVersion: remote.version,
                bundleId: bundle.id,
                verificationMode: verification.mode,
                source: selected.source
            };
        } catch (err) {
            console.error('[OTA_UPDATE] Error durante la actualización OTA:', err);
            recordDiagnosticEvent('error', 'ota', err?.message || 'Error durante actualización OTA', {
                code: err?.code,
                status: err?.response?.status
            });
            reportOtaTelemetry({
                status: 'failed',
                channel: activeChannel,
                distribution: distInfo.distribution,
                errorCode: err?.code || String(err?.response?.status || 'OTA_ERROR'),
                message: err?.message || 'Error durante actualización OTA'
            }).catch(() => {});
            let userMsg = 'Error al verificar actualización.';
            if (err.response?.status === 503) {
                userMsg = 'Servidor PC no disponible temporalmente (503). Reintenta en unos instantes.';
            } else if (err.code === 'ECONNABORTED' || err.message?.includes('Network')) {
                userMsg = `Sin conexión con la PC principal (${baseUrl}). Verifica la IP en Conexión PC.`;
            } else if (err.message?.includes('Failed to download from: http://')) {
                userMsg = 'No se pudo descargar el paquete OTA por HTTP local. Verifica la conexión Wi-Fi con la PC o instala el APK actualizado.';
            } else if (err.message) {
                userMsg = `Aviso de actualización: ${err.message}`;
            }
            if (toastId) toast.error(userMsg, { id: toastId });
            return { updateAvailable: false, error: err };
        } finally {
            isChecking = false;
        }
    },

    isUpdateReady() {
        return updateReady;
    },

    getNewVersion() {
        return newVersionDownloaded;
    },

    subscribeUpdateReady(callback) {
        if (typeof callback !== 'function') return () => {};
        updateReadyListeners.add(callback);
        if (updateReady) {
            try {
                callback({ ready: true, version: newVersionDownloaded });
            } catch {
                // Ignorar error de callback inicial
            }
        }
        return () => {
            updateReadyListeners.delete(callback);
        };
    },

    getChannel() {
        return getOtaChannel();
    },

    setChannel(channel) {
        return setOtaChannel(channel);
    },

    async checkPlayStoreUpdate(options = { immediate: false }) {
        if (!Capacitor.isNativePlatform()) {
            return { supported: false, updateAvailable: false };
        }
        try {
            const plugin = typeof window !== 'undefined' ? window.Capacitor?.Plugins?.PosNativeHardware : null;
            if (!plugin?.checkPlayStoreUpdate) {
                return { supported: false, updateAvailable: false };
            }
            return await plugin.checkPlayStoreUpdate({ immediate: Boolean(options?.immediate) });
        } catch (err) {
            return { supported: false, updateAvailable: false, error: err?.message || String(err) };
        }
    },

    async applyAndReload() {
        reportOtaTelemetry({
            status: 'applied',
            targetVersion: newVersionDownloaded || '',
            channel: getOtaChannel()
        }).catch(() => {});
        if (Capacitor.isNativePlatform()) {
            await CapacitorUpdater.reload();
        } else {
            window.location.reload();
        }
    }
};

export default otaUpdateService;
