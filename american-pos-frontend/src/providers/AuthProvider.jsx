import { useState, useEffect, useCallback, useRef } from 'react';
import { AuthContext } from '../hooks/AuthContext';
import api, { getBaseUrl, getLoginTimeoutMs } from '../services/api';
import syncService from '../services/syncService';
import biometricService from '../services/biometricService';
import cloudAuthAndDataService from '../services/cloudAuthAndDataService';
import { hasSupabaseConfig } from '../config/supabaseConfig';
import secureMobileStorage from '../utils/secureMobileStorage';
import { getTerminalId } from '../utils/terminalIdentity';
import { normalizeTerminalId, validateLicenseKeyLocally } from '../utils/clientLicenseValidator';
import { IDLE_LOCK_CHANGED_EVENT, getIdleLockTimeoutMs } from '../utils/idleLockSettings';
import { db as primaryDb } from '../services/db';
import localDb from '../db/localDb';
import { resetLocalTenantWorkspace, countPendingLocalOperations } from '../utils/mobileResilience';

const OFFLINE_VERIFIERS_KEY = 'isaac_pos_offline_verifiers';
const LEGACY_OFFLINE_BIO_HASHES_KEY = 'isaac_pos_offline_bio_hashes';
const OFFLINE_LOGIN_LOCKOUT_KEY = 'isaac_pos_offline_login_attempts';
const SESSION_REVOKED_KEY = 'isaac_pos_session_revoked';
const EXPLICIT_LOGOUT_KEY = 'isaac_pos_explicit_logout';
const LAST_ONLINE_AUTH_KEY = 'isaac_pos_last_online_auth_at';
const LAST_TENANT_KEY = 'isaac_pos_last_tenant_key';
const MAX_OFFLINE_SESSION_MS = 24 * 60 * 60 * 1000;
const MAX_OFFLINE_LOGIN_ATTEMPTS = 5;
const OFFLINE_LOGIN_LOCK_MS = 5 * 60 * 1000;
let memoryOfflineAttempts = { count: 0, lockUntil: 0 };

async function clearNonFinancialTenantCaches() {
    const cacheStores = ['products', 'categories', 'customers', 'suppliers', 'promotions', 'variants', 'imageCache'];
    for (const storeName of cacheStores) {
        if (primaryDb && typeof primaryDb.clear === 'function') {
            await primaryDb.clear(storeName).catch(() => {});
        }
    }
    const localCacheTables = ['products', 'customers', 'suppliers', 'variants'];
    for (const tbl of localCacheTables) {
        if (localDb && localDb[tbl] && typeof localDb[tbl].clear === 'function') {
            await localDb[tbl].clear().catch(() => {});
        }
    }
    if (typeof localStorage !== 'undefined') {
        const ephemeralKeys = [
            'isaac_mobile_active_cart_v1',
            'pos_mobile_current_shift',
            'pos_held_sales',
            'pos_held_orders',
            'pos_business_settings',
            'pos_cached_business_info',
            'pos_tax_settings',
            'pos_exchange_rate',
            'pos_cached_exchange_rate',
            'pos_euro_rate',
            'pos_binance_rate',
            'pos_payment_methods',
            'pos_categories',
            'isaac_pos_products_last_sync',
            'isaac_pos_products_delta_since',
            'pos_mobile_products_last_sync',
            'isaac_pos_cached_cashiers'
        ];
        for (const key of ephemeralKeys) {
            try {
                localStorage.removeItem(key);
            } catch (err) {
                console.warn('[Auth] Error limpiando caché tenant:', err?.message || err);
            }
        }
    }
}

function normalizeTenantCompanyId(rawCompany) {
    const clean = String(rawCompany || '').trim();
    const lower = clean.toLowerCase();
    if (!clean || lower === 'default' || lower === 'admin' || lower === 'null' || lower === 'undefined') {
        return '2';
    }
    return clean;
}

async function reconcileTenantBoundaryOnOnlineLogin(userData) {
    if (!userData || typeof localStorage === 'undefined') return;
    const rawNextCompany = String(userData.companyId || '').trim();
    if (!rawNextCompany) return;
    const nextCompany = normalizeTenantCompanyId(rawNextCompany);
    const rawBranch = userData.activeBranchId || userData.branchId || 'global';
    const nextBranch = String(rawBranch).trim() || 'global';
    const nextTenantKey = `${nextCompany}:${nextBranch}`;

    const prevTenantKey = String(localStorage.getItem(LAST_TENANT_KEY) || '').trim();
    const rawPrevCompany = prevTenantKey
        ? prevTenantKey.split(':')[0]
        : String(localStorage.getItem('companyId') || '').trim();
    const prevCompany = rawPrevCompany ? normalizeTenantCompanyId(rawPrevCompany) : '';

    const companyChanged = Boolean(prevCompany && prevCompany !== nextCompany);
    const prevBranch = prevTenantKey ? (prevTenantKey.split(':')[1] || 'global') : '';
    const tenantChanged = Boolean(prevTenantKey && (companyChanged || (prevBranch && prevBranch !== nextBranch)));

    if (companyChanged || tenantChanged) {
        const pending = await countPendingLocalOperations().catch(() => ({ total: 0 }));
        if (companyChanged && pending.total === 0) {
            await resetLocalTenantWorkspace({ force: false, keepAuthToken: true }).catch((err) => {
                console.warn('[Auth] Error reseteando workspace multi-tenant:', err?.message || err);
            });
        } else {
            await clearNonFinancialTenantCaches();
            if (companyChanged && pending.total > 0 && typeof window !== 'undefined') {
                console.warn(`[Auth] Cambio de empresa (${prevCompany} -> ${nextCompany}) con ${pending.total} operaciones pendientes aisladas.`);
                window.dispatchEvent(new CustomEvent('isaac-tenant-pending-ops', {
                    detail: { previousCompanyId: prevCompany, nextCompanyId: nextCompany, pendingCount: pending.total }
                }));
            }
        }
    }

    try {
        localStorage.setItem(LAST_TENANT_KEY, nextTenantKey);
    } catch (err) {
        console.warn('[Auth] Error guardando tenant key:', err?.message || err);
    }
}

function markOnlineAuthSuccess() {
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.removeItem(SESSION_REVOKED_KEY);
            localStorage.removeItem(EXPLICIT_LOGOUT_KEY);
            localStorage.setItem(LAST_ONLINE_AUTH_KEY, String(Date.now()));
        }
    } catch (_storageErr) {
        // Storage restringido
    }
}

function isOfflineSessionWindowValid() {
    try {
        if (typeof localStorage === 'undefined') return false;
        if (localStorage.getItem(SESSION_REVOKED_KEY) === 'true') return false;
        const rawTs = Number(localStorage.getItem(LAST_ONLINE_AUTH_KEY) || '0');
        // Fail-closed: exigir marca de autenticación online previa válida y sin retroceso de reloj (>1h)
        if (!Number.isFinite(rawTs) || rawTs <= 0) return false;
        const now = Date.now();
        if (now < (rawTs - 60 * 60 * 1000)) return false;
        return (now - rawTs) <= MAX_OFFLINE_SESSION_MS;
    } catch {
        return false;
    }
}

function getOfflineLoginLockState() {
    let state = { ...memoryOfflineAttempts };
    try {
        if (typeof localStorage !== 'undefined') {
            const raw = localStorage.getItem(OFFLINE_LOGIN_LOCKOUT_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === 'object') {
                    state = {
                        count: Math.max(state.count, Number(parsed.count) || 0),
                        lockUntil: Math.max(state.lockUntil, Number(parsed.lockUntil) || 0)
                    };
                }
            }
        }
    } catch (_storageErr) {
        // Ignorar error de acceso a localStorage restringido
    }
    if (state.lockUntil > 0 && Date.now() >= state.lockUntil) {
        state = { count: 0, lockUntil: 0 };
        saveOfflineLoginLockState(state);
    }
    return state;
}

function saveOfflineLoginLockState(nextState) {
    memoryOfflineAttempts = { count: Number(nextState?.count) || 0, lockUntil: Number(nextState?.lockUntil) || 0 };
    try {
        if (typeof localStorage !== 'undefined') {
            if (memoryOfflineAttempts.count === 0 && memoryOfflineAttempts.lockUntil === 0) {
                localStorage.removeItem(OFFLINE_LOGIN_LOCKOUT_KEY);
            } else {
                localStorage.setItem(OFFLINE_LOGIN_LOCKOUT_KEY, JSON.stringify(memoryOfflineAttempts));
            }
        }
    } catch (_storageErr) {
        // Ignorar error de escritura en localStorage restringido
    }
}

function pureSha256Bytes(inputBytes) {
    const rightRotate = (value, amount) => (value >>> amount) | (value << (32 - amount));
    const bytes = inputBytes instanceof Uint8Array
        ? inputBytes
        : new TextEncoder().encode(String(inputBytes || ''));
    const bitLen = bytes.length * 8;
    const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
    const padded = new Uint8Array(paddedLen);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLen - 4, bitLen >>> 0, false);
    view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);

    const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    const k = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];
    const w = new Uint32Array(64);
    for (let i = 0; i < paddedLen; i += 64) {
        for (let t = 0; t < 16; t++) w[t] = view.getUint32(i + t * 4, false);
        for (let t = 16; t < 64; t++) {
            const s0 = rightRotate(w[t - 15], 7) ^ rightRotate(w[t - 15], 18) ^ (w[t - 15] >>> 3);
            const s1 = rightRotate(w[t - 2], 17) ^ rightRotate(w[t - 2], 19) ^ (w[t - 2] >>> 10);
            w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
        }
        let [a, b, c, d, e, f, g, hh] = h;
        for (let t = 0; t < 64; t++) {
            const S1 = rightRotate(e, 6) ^ rightRotate(e, 11) ^ rightRotate(e, 25);
            const ch = (e & f) ^ ((~e) & g);
            const temp1 = (hh + S1 + ch + k[t] + w[t]) >>> 0;
            const S0 = rightRotate(a, 2) ^ rightRotate(a, 13) ^ rightRotate(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (S0 + maj) >>> 0;
            hh = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
        }
        h[0] = (h[0] + a) >>> 0; h[1] = (h[1] + b) >>> 0; h[2] = (h[2] + c) >>> 0; h[3] = (h[3] + d) >>> 0;
        h[4] = (h[4] + e) >>> 0; h[5] = (h[5] + f) >>> 0; h[6] = (h[6] + g) >>> 0; h[7] = (h[7] + hh) >>> 0;
    }
    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i++) outView.setUint32(i * 4, h[i], false);
    return out;
}

function pureSha256Hex(asciiInput) {
    return Array.from(pureSha256Bytes(asciiInput)).map(b => b.toString(16).padStart(2, '0')).join('');
}

function pureHmacSha256Bytes(keyBytes, messageBytes) {
    const blockSize = 64;
    let normalizedKey = keyBytes.length > blockSize ? pureSha256Bytes(keyBytes) : keyBytes;
    const keyBlock = new Uint8Array(blockSize);
    keyBlock.set(normalizedKey);
    const oKeyPad = new Uint8Array(blockSize);
    const iKeyPad = new Uint8Array(blockSize);
    for (let i = 0; i < blockSize; i++) {
        oKeyPad[i] = keyBlock[i] ^ 0x5c;
        iKeyPad[i] = keyBlock[i] ^ 0x36;
    }
    const inner = new Uint8Array(blockSize + messageBytes.length);
    inner.set(iKeyPad, 0);
    inner.set(messageBytes, blockSize);
    const innerHash = pureSha256Bytes(inner);
    const outer = new Uint8Array(blockSize + 32);
    outer.set(oKeyPad, 0);
    outer.set(innerHash, blockSize);
    return pureSha256Bytes(outer);
}

/**
 * PBKDF2-HMAC-SHA256 en JS puro (RFC 2898) para HTTP LAN sin crypto.subtle.
 * Evita degradar contraseñas offline a un solo SHA-256 rápido.
 */
function purePbkdf2Sha256Hex(secret, saltHex, iterations) {
    const enc = new TextEncoder();
    const passBytes = enc.encode(String(secret || ''));
    const saltBytes = enc.encode(String(saltHex || ''));
    const saltWithBlockIdx = new Uint8Array(saltBytes.length + 4);
    saltWithBlockIdx.set(saltBytes, 0);
    saltWithBlockIdx[saltBytes.length + 3] = 1; // INT(1) para 256 bits (1 bloque SHA-256)

    let u = pureHmacSha256Bytes(passBytes, saltWithBlockIdx);
    const dk = new Uint8Array(u);
    const totalIter = Math.max(1, Number(iterations) || 10000);
    for (let i = 1; i < totalIter; i++) {
        u = pureHmacSha256Bytes(passBytes, u);
        for (let j = 0; j < 32; j++) {
            dk[j] ^= u[j];
        }
    }
    return Array.from(dk).map(b => b.toString(16).padStart(2, '0')).join('');
}

async function computeSha256Hex(input) {
    const str = String(input || '');
    if (typeof window !== 'undefined' && window.crypto?.subtle) {
        try {
            const buf = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
            return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
        } catch (cryptoErr) {
            console.warn('[Auth] crypto.subtle SHA-256 no disponible, usando fallback JS:', cryptoErr?.message);
        }
    }
    return pureSha256Hex(str);
}

const OFFLINE_PBKDF2_ITERATIONS = 100000;
const OFFLINE_PURE_JS_PBKDF2_ITERATIONS = 10000;

async function computePbkdf2Hex(secret, saltHex, iterations = OFFLINE_PBKDF2_ITERATIONS) {
    if (typeof window !== 'undefined' && window.crypto?.subtle) {
        try {
            const enc = new TextEncoder();
            const keyMaterial = await window.crypto.subtle.importKey(
                'raw',
                enc.encode(String(secret || '')),
                'PBKDF2',
                false,
                ['deriveBits']
            );
            const bits = await window.crypto.subtle.deriveBits(
                {
                    name: 'PBKDF2',
                    salt: enc.encode(String(saltHex || '')),
                    iterations,
                    hash: 'SHA-256'
                },
                keyMaterial,
                256
            );
            return Array.from(new Uint8Array(bits)).map(b => b.toString(16).padStart(2, '0')).join('');
        } catch (cryptoErr) {
            console.warn('[Auth] crypto.subtle PBKDF2 no disponible, usando PBKDF2-HMAC-SHA256 JS puro:', cryptoErr?.message);
        }
    }
    return purePbkdf2Sha256Hex(secret, saltHex, iterations);
}

function generateSaltHex() {
    if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
        const arr = new Uint8Array(16);
        window.crypto.getRandomValues(arr);
        return Array.from(arr).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    return `${Date.now().toString(16)}_${Math.random().toString(16).slice(2)}`;
}

async function saveOfflinePasswordVerifier(userObj, rawPassword) {
    if (!userObj || !rawPassword || typeof localStorage === 'undefined') return;
    try {
        const verifiers = JSON.parse(localStorage.getItem(OFFLINE_VERIFIERS_KEY) || '{}');
        const uid = userObj.id ? String(userObj.id) : '';
        const unameKey = userObj.username ? `u:${String(userObj.username).toLowerCase()}` : '';
        const emailKey = userObj.email ? `e:${String(userObj.email).toLowerCase()}` : '';
        const existingEntry =
            (uid ? verifiers[uid] : null) ||
            (unameKey ? verifiers[unameKey] : null) ||
            (emailKey ? verifiers[emailKey] : null);

        // Conservar hasta 2 secretos previos verificados online (ej. contraseña + PIN rápido) sin duplicar
        const prevRecords = [];
        if (existingEntry?.salt && existingEntry?.hash) {
            prevRecords.push({
                ver: existingEntry.ver || 1,
                kdf: existingEntry.kdf || 'sha256',
                iterations: existingEntry.iterations,
                salt: existingEntry.salt,
                hash: existingEntry.hash
            });
        }
        if (Array.isArray(existingEntry?.extraVerifiers)) {
            for (const extra of existingEntry.extraVerifiers) {
                if (extra?.salt && extra?.hash) prevRecords.push(extra);
            }
        }

        const targetUid = String(existingEntry?.userId || userObj.id || '');
        const retainedExtras = [];
        for (const rec of prevRecords) {
            let isSameSecret = false;
            try {
                if (rec.ver === 2 && rec.kdf === 'pbkdf2') {
                    const comp = await computePbkdf2Hex(`${targetUid}:${rawPassword}`, rec.salt, Number(rec.iterations || OFFLINE_PBKDF2_ITERATIONS));
                    isSameSecret = comp === rec.hash;
                } else {
                    const compLegacy = await computeSha256Hex(`${rec.salt}:${targetUid}:${rawPassword}`);
                    isSameSecret = compLegacy === rec.hash;
                }
            } catch {
                isSameSecret = false;
            }
            if (!isSameSecret && retainedExtras.length < 2) {
                retainedExtras.push(rec);
            }
        }

        const salt = generateSaltHex();
        const hasSubtle = typeof window !== 'undefined' && Boolean(window.crypto?.subtle);
        const iterations = hasSubtle ? OFFLINE_PBKDF2_ITERATIONS : OFFLINE_PURE_JS_PBKDF2_ITERATIONS;
        const hash = await computePbkdf2Hex(`${String(userObj.id)}:${rawPassword}`, salt, iterations);
        const entry = {
            ver: 2,
            kdf: 'pbkdf2',
            iterations,
            salt,
            hash,
            extraVerifiers: retainedExtras,
            userId: String(userObj.id),
            updatedAt: Date.now()
        };
        if (uid) verifiers[uid] = entry;
        if (unameKey) verifiers[unameKey] = entry;
        if (emailKey) verifiers[emailKey] = entry;
        localStorage.setItem(OFFLINE_VERIFIERS_KEY, JSON.stringify(verifiers));
    } catch (err) {
        console.warn('[Auth] Error guardando verificador offline:', err?.message);
    }
}

async function verifyOfflinePasswordDetailed(userObj, rawPassword) {
    if (!userObj || !rawPassword || typeof localStorage === 'undefined') {
        return { valid: false, reason: 'no_verifier' };
    }
    try {
        const verifiers = JSON.parse(localStorage.getItem(OFFLINE_VERIFIERS_KEY) || '{}');
        const entry =
            verifiers[String(userObj.id)] ||
            (userObj.username ? verifiers[`u:${String(userObj.username).toLowerCase()}`] : null) ||
            (userObj.email ? verifiers[`e:${String(userObj.email).toLowerCase()}`] : null);
        if (!entry?.salt || !entry?.hash) {
            return { valid: false, reason: 'no_verifier' };
        }
        const targetUid = String(entry.userId || userObj.id);
        const candidates = [
            { ver: entry.ver, kdf: entry.kdf, iterations: entry.iterations, salt: entry.salt, hash: entry.hash },
            ...(Array.isArray(entry.extraVerifiers) ? entry.extraVerifiers : [])
        ];
        for (const rec of candidates) {
            if (!rec?.salt || !rec?.hash) continue;
            if (rec.ver === 2 && rec.kdf === 'pbkdf2') {
                const computed = await computePbkdf2Hex(`${targetUid}:${rawPassword}`, rec.salt, Number(rec.iterations || OFFLINE_PBKDF2_ITERATIONS));
                if (computed === rec.hash) return { valid: true, reason: 'ok' };
            } else {
                const computedLegacy = await computeSha256Hex(`${rec.salt}:${targetUid}:${rawPassword}`);
                if (computedLegacy === rec.hash) {
                    // Auto-migrar en caliente a PBKDF2 v2 si el hash legacy v1 coincidió
                    await saveOfflinePasswordVerifier({ ...userObj, id: targetUid }, rawPassword);
                    return { valid: true, reason: 'ok' };
                }
            }
        }
        return { valid: false, reason: 'mismatch' };
    } catch (_) {
        return { valid: false, reason: 'mismatch' };
    }
}

async function verifyOfflinePassword(userObj, rawPassword) {
    const res = await verifyOfflinePasswordDetailed(userObj, rawPassword);
    return res.valid;
}

const LICENSE_INFO_STORAGE_KEY = 'isaac_pos_license_info';

function readStoredLicenseInfo() {
    if (typeof localStorage === 'undefined') return null;
    try {
        const raw = localStorage.getItem(LICENSE_INFO_STORAGE_KEY);
        if (!raw) return null;
        return JSON.parse(raw);
    } catch (_) {
        return null;
    }
}

function writeStoredLicenseInfo(info) {
    if (typeof localStorage === 'undefined') return;
    try {
        if (!info) {
            localStorage.removeItem(LICENSE_INFO_STORAGE_KEY);
            return;
        }
        localStorage.setItem(LICENSE_INFO_STORAGE_KEY, JSON.stringify(info));
    } catch (err) {
        console.warn('[Auth] Error guardando información de licencia:', err?.message);
    }
}

function isStoredLicenseBlocked(info) {
    if (!info || typeof info !== 'object') return false;
    if (info.suspended || info.revoked || info.graceExpired || info.clockSkew || info.blockLocalBypass) {
        return true;
    }
    if (info.graceUntil) {
        const graceUntilMs = Date.parse(info.graceUntil);
        if (Number.isFinite(graceUntilMs) && Date.now() > graceUntilMs) {
            return true;
        }
    }
    return false;
}

export const AuthProvider = ({ children }) => {
    const [user, setUser] = useState(null);
    const [loading, setLoading] = useState(true);
    const [isLocked, setIsLocked] = useState(false);
    const sessionExpiredRef = useRef(false);
    const authEpochRef = useRef(0);
    const [licenseInfo, setLicenseInfo] = useState(() => readStoredLicenseInfo());
    const [isActivated, setIsActivated] = useState(() => {
        if (typeof window === 'undefined') return false;
        const storedInfo = readStoredLicenseInfo();
        if (isStoredLicenseBlocked(storedInfo)) return false;
        return localStorage.getItem('isaac_pos_license_activated') === 'true';
    });
    const [machineId, setMachineId] = useState(() => {
        if (typeof window === 'undefined') return '';
        return localStorage.getItem('isaac_pos_license_machine_id') || '';
    });
    const [licenseLoading, setLicenseLoading] = useState(() => {
        if (typeof window === 'undefined') return false;
        const storedInfo = readStoredLicenseInfo();
        if (isStoredLicenseBlocked(storedInfo)) return true;
        // Rendimiento instantáneo: si ya está activado localmente, NO mostrar pantalla de carga
        return localStorage.getItem('isaac_pos_license_activated') !== 'true';
    });

    const appLock = useCallback(() => {
        if (user) setIsLocked(true);
    }, [user]);

    const appUnlock = async (password, isBiometric = false) => {
        const unlockTimeoutMs = typeof getLoginTimeoutMs === 'function' ? getLoginTimeoutMs() : 2500;
        const isDeviceOffline = typeof navigator !== 'undefined' && navigator.onLine === false;

        try {
            if (isBiometric) {
                if (!user) {
                    return { success: false, message: 'No hay sesión activa para desbloquear.' };
                }

                const tryOfflineHardwareBiometricUnlock = async () => {
                    if (sessionExpiredRef.current || !isOfflineSessionWindowValid()) {
                        return {
                            success: false,
                            message: 'Tu sesión expiró o fue revocada. Conéctate al servidor para validar tu acceso.'
                        };
                    }
                    if (typeof biometricService.verifyOfflineBiometricUnlock !== 'function') {
                        return {
                            success: false,
                            message: 'Sin conexión al servidor PC. Ingresa tu PIN o contraseña para desbloquear.'
                        };
                    }
                    const offlineBio = await biometricService.verifyOfflineBiometricUnlock(user);
                    if (offlineBio?.success) {
                        setIsLocked(false);
                        secureMobileStorage.setSessionActive(true);
                        return { success: true, isOffline: true };
                    }
                    return {
                        success: false,
                        message: 'No se pudo verificar tu huella en el hardware seguro. Ingresa tu PIN o contraseña.'
                    };
                };

                if (isDeviceOffline) {
                    try {
                        return await tryOfflineHardwareBiometricUnlock();
                    } catch (offBioErr) {
                        return {
                            success: false,
                            message: offBioErr?.message || 'Verificación biométrica offline no completada.'
                        };
                    }
                }

                try {
                    const bioData = await biometricService.loginWithBiometrics();
                    if (bioData?.user?.id && user?.id && String(bioData.user.id) !== String(user.id)) {
                        return {
                            success: false,
                            message: 'La huella registrada pertenece a otro usuario. Ingresa tu PIN o contraseña.'
                        };
                    }
                    if (bioData?.token) {
                        secureMobileStorage.setToken(bioData.token);
                    }
                    if (bioData?.user) {
                        setUser(bioData.user);
                        secureMobileStorage.setUserProfile(bioData.user);
                    }
                    sessionExpiredRef.current = false;
                    markOnlineAuthSuccess();
                    localStorage.removeItem('isaac_pos_is_offline_mode');
                    localStorage.removeItem('isaac_pos_is_cloud_mode');
                    setIsLocked(false);
                    secureMobileStorage.setSessionActive(true);
                    window.dispatchEvent(new CustomEvent('auth-token-updated'));
                    return { success: true };
                } catch (bioErr) {
                    if (bioErr?.response) {
                        return {
                            success: false,
                            message: bioErr.response.data?.error || bioErr.response.data?.message || 'Huella biométrica inválida o revocada.'
                        };
                    }
                    // Si el fallo fue únicamente de red al pedir el reto al servidor PC (PC apagada/sin Wi-Fi),
                    // exigir verificación biométrica real en hardware AndroidKeyStore (BIOMETRIC_STRONG + CryptoObject)
                    if (bioErr?.isBiometricChallengeNetworkError) {
                        try {
                            return await tryOfflineHardwareBiometricUnlock();
                        } catch (offBioErr) {
                            return {
                                success: false,
                                message: offBioErr?.message || 'Verificación biométrica offline no completada.'
                            };
                        }
                    }
                    return {
                        success: false,
                        message: bioErr?.message || 'No se pudo validar la huella en el servidor. Ingresa tu PIN o contraseña.'
                    };
                }
            }

            // 1. Si el servidor confirmó 401 (sesión expirada/revocada), omitir /quick-unlock y renovar JWT vía /auth/login
            let isNetworkFailure = isDeviceOffline;
            if (!isNetworkFailure && !sessionExpiredRef.current) {
                try {
                    const quickRes = await api.post('/auth/quick-unlock', { pinOrPassword: password }, { timeout: unlockTimeoutMs });
                    if (quickRes.data?.success) {
                        if (user) {
                            saveOfflinePasswordVerifier(user, password).catch(() => {});
                        }
                        markOnlineAuthSuccess();
                        localStorage.removeItem('isaac_pos_is_offline_mode');
                        localStorage.removeItem('isaac_pos_is_cloud_mode');
                        setIsLocked(false);
                        secureMobileStorage.setSessionActive(true);
                        window.dispatchEvent(new CustomEvent('auth-token-updated'));
                        return { success: true };
                    }
                } catch (quickErr) {
                    if (quickErr.response?.status === 429) {
                        return { success: false, message: quickErr.response.data?.error || 'Cuenta bloqueada temporalmente' };
                    }
                    if (quickErr.response?.status === 401) {
                        sessionExpiredRef.current = true;
                    }
                    if (!quickErr.response) {
                        isNetworkFailure = true;
                    }
                }
            }

            // 2. Fallback estándar a /auth/login (si hay red) o verificación PBKDF2 local (si la PC/red está caída)
            if (!isNetworkFailure) {
                const username = user?.username || user?.email;
                const response = await api.post('/auth/login', { username, password }, { timeout: unlockTimeoutMs });
                if (response.data?.success && response.data?.user) {
                    if (response.data.token) {
                        secureMobileStorage.setToken(response.data.token);
                    }
                    sessionExpiredRef.current = false;
                    markOnlineAuthSuccess();
                    localStorage.removeItem('isaac_pos_is_offline_mode');
                    localStorage.removeItem('isaac_pos_is_cloud_mode');
                    saveOfflinePasswordVerifier(response.data.user, password).catch(() => {});
                    secureMobileStorage.setSessionActive(true);
                    setUser(response.data.user);
                    secureMobileStorage.setUserProfile(response.data.user);
                    setIsLocked(false);
                    window.dispatchEvent(new CustomEvent('auth-token-updated'));
                    return { success: true };
                }
                return { success: false, message: 'PIN o contraseña incorrectos' };
            }

            // 3. Fallback offline verificado por PBKDF2 local (solo si NO hubo revocación y la ventana offline sigue vigente)
            if (user && !sessionExpiredRef.current && isOfflineSessionWindowValid()) {
                const isOfflineValid = await verifyOfflinePassword(user, password);
                if (isOfflineValid) {
                    setIsLocked(false);
                    secureMobileStorage.setSessionActive(true);
                    return { success: true, isOffline: true };
                }
            }
            const enrolledBio = typeof biometricService.getEnrolledCredential === 'function'
                ? biometricService.getEnrolledCredential()
                : null;
            const hasMatchingBio = Boolean(
                enrolledBio?.keyAlias &&
                (!user?.id || !enrolledBio.userId || String(enrolledBio.userId) === String(user.id))
            );
            return {
                success: false,
                message: (sessionExpiredRef.current || !isOfflineSessionWindowValid())
                    ? 'Tu sesión expiró o fue revocada. Conéctate e ingresa tu contraseña para renovarla.'
                    : (hasMatchingBio
                        ? 'Sin conexión al servidor PC: usa tu Huella Digital o la clave con la que iniciaste sesión.'
                        : 'Sin conexión: PIN o contraseña no coinciden con la credencial local verificada.')
            };
        } catch (e) {
            if (!e?.response && user && !sessionExpiredRef.current && isOfflineSessionWindowValid()) {
                const isOfflineValid = await verifyOfflinePassword(user, password);
                if (isOfflineValid) {
                    setIsLocked(false);
                    secureMobileStorage.setSessionActive(true);
                    return { success: true, isOffline: true };
                }
            }
            console.error('Unlock error:', e);
            const errorMsg = e.response?.data?.error || 'PIN o contraseña incorrectos';
            return { success: false, message: errorMsg };
        }
    };

    const logout = useCallback(async (isForced = false) => {
        // Estrictamente booleano: evita que un MouseEvent pasado por onClick={logout} active modo forzado
        const forceFlag = isForced === true;
        authEpochRef.current += 1;
        const outgoingToken = secureMobileStorage.getToken();

        const isMobileClient = typeof window !== 'undefined' && (
            Boolean(window.Capacitor?.isNativePlatform?.()) ||
            window.location.hash.includes('/mobile') ||
            /Android|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent || '')
        );

        // 1. Limpieza síncrona inmediata de estado y credenciales (cierre de sesión < 50 ms sin esperar red ni disco)
        secureMobileStorage.setSessionActive(false);
        sessionStorage.removeItem('isaac_pos_session_active');
        secureMobileStorage.removeToken();
        secureMobileStorage.clearCloudSession();
        sessionStorage.removeItem('stockAlertDismissed');
        try {
            localStorage.removeItem('isaac_pos_is_offline_mode');
            localStorage.removeItem('isaac_pos_is_cloud_mode');
            localStorage.setItem(EXPLICIT_LOGOUT_KEY, 'true');
            localStorage.removeItem('isaac_mobile_active_cart_v1');
            localStorage.removeItem('pos_mobile_current_shift');
            localStorage.removeItem('pos_held_sales');
            if (forceFlag) {
                localStorage.removeItem(OFFLINE_VERIFIERS_KEY);
                localStorage.removeItem('isaac_pos_cached_cashiers');
                localStorage.removeItem(LAST_ONLINE_AUTH_KEY);
            }
        } catch (_lsErr) { /* noop */ }

        if (!isMobileClient || forceFlag) {
            secureMobileStorage.removeUserProfile();
        }
        if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('auth-logout'));
        }
        setIsLocked(false);
        setUser(null);
        if (typeof window !== 'undefined') {
            const targetHash = isMobileClient ? '#/mobile' : '#/login';
            if (window.location.hash !== targetHash) {
                window.location.replace(targetHash);
            }
        }

        // 2. Notificar al servidor en segundo plano (con el token saliente explícito y timeout corto)
        if (!forceFlag) {
            Promise.resolve(
                api.post(
                    '/auth/logout',
                    {},
                    {
                        timeout: 1500,
                        headers: outgoingToken ? { Authorization: `Bearer ${outgoingToken}` } : undefined
                    }
                )
            ).catch((e) => {
                console.warn('[Auth] Aviso cerrando sesión en servidor (ya cerrada localmente):', e?.message || e);
            });
        }

        // 3. Purga de caché local en segundo plano (atómica en SQLite, nunca bloquea la UI ni la transición a login)
        // En terminales móviles el catálogo `products` pertenece al comercio emparejado y se conserva offline
        // incluso tras logout o expiración de sesión (solo resetLocalTenantWorkspace lo purga al cambiar de tienda).
        const shouldClearProducts = !isMobileClient;
        (async () => {
            try {
                const isProtectedOfflineSale = (s) => {
                    if (!s?.id) return false;
                    const st = String(s.status || '');
                    return (
                        st === 'pending_sync' ||
                        st === 'quarantined' ||
                        st === 'pending' ||
                        (st !== 'synced' && (s.isOffline === true || String(s.id).startsWith('off_')))
                    );
                };

                if (primaryDb && typeof primaryDb.clear === 'function') {
                    if (shouldClearProducts) {
                        await primaryDb.clear('products').catch(() => {});
                    }
                    let protectedSales = [];
                    if (typeof primaryDb.getOfflineProtectedSales === 'function') {
                        protectedSales = await primaryDb.getOfflineProtectedSales().catch(() => []);
                    } else if (typeof primaryDb.getAll === 'function') {
                        const cachedSales = await primaryDb.getAll('sales').catch(() => []);
                        protectedSales = (cachedSales || []).filter(isProtectedOfflineSale);
                    }
                    if (typeof primaryDb.replaceAllAtomic === 'function') {
                        await primaryDb.replaceAllAtomic('sales', protectedSales, 'id').catch(() => {});
                    } else if (typeof primaryDb.getAll === 'function' && typeof primaryDb.delete === 'function') {
                        const cachedSales = await primaryDb.getAll('sales').catch(() => []);
                        for (const s of (cachedSales || [])) {
                            if (s?.id && !isProtectedOfflineSale(s)) {
                                await primaryDb.delete('sales', s.id).catch(() => {});
                            }
                        }
                    }
                } else if (localDb?.sales?.where) {
                    const dexieSales = await localDb.sales.toArray().catch(() => []);
                    const syncedIds = (dexieSales || [])
                        .filter((s) => s?.id && !isProtectedOfflineSale(s))
                        .map((s) => s.id);
                    if (syncedIds.length > 0 && typeof localDb.sales.bulkDelete === 'function') {
                        await localDb.sales.bulkDelete(syncedIds).catch(() => {});
                    }
                }
                if (shouldClearProducts && !primaryDb?.clear && localDb?.products?.clear) {
                    await localDb.products.clear().catch(() => {});
                }
            } catch (_purgeErr) {
                // Limpieza best-effort en entornos sin IndexedDB/SQLite
            }
        })();
    }, []);

    const checkLicense = useCallback(async () => {
        const currentTerminalId = getTerminalId();
        const savedActivated = localStorage.getItem('isaac_pos_license_activated') === 'true';
        const savedMachineId = localStorage.getItem('isaac_pos_license_machine_id');
        const savedKey = localStorage.getItem('isaac_pos_license_key');
        const cachedLicenseInfo = readStoredLicenseInfo();
        const cachedBlocked = isStoredLicenseBlocked(cachedLicenseInfo);

        // Si ya está activado localmente para este terminal y NO tiene bloqueo remoto/gracia vencida, confirmar sin bloquear la UI
        const machineIdMatches = !savedMachineId || (normalizeTerminalId(savedMachineId) === normalizeTerminalId(currentTerminalId));
        if (!cachedBlocked && savedActivated && machineIdMatches) {
            setIsActivated(true);
            setMachineId(savedMachineId || currentTerminalId);
            setLicenseLoading(false);
        } else if (!cachedBlocked && savedKey) {
            // Validación criptográfica offline instantánea (~2ms) antes de esperar timeout de red si la PC está apagada
            try {
                const fastLocalCheck = await validateLicenseKeyLocally(savedKey, currentTerminalId);
                if (fastLocalCheck.valid) {
                    localStorage.setItem('isaac_pos_license_activated', 'true');
                    localStorage.setItem('isaac_pos_license_machine_id', currentTerminalId);
                    setIsActivated(true);
                    setMachineId(currentTerminalId);
                    setLicenseLoading(false);
                } else {
                    setLicenseLoading(true);
                }
            } catch (_) {
                setLicenseLoading(true);
            }
        } else if (!savedActivated || cachedBlocked) {
            setLicenseLoading(true);
        }

        const resolveOfflineFallback = async () => {
            const latestStoredInfo = readStoredLicenseInfo();
            if (isStoredLicenseBlocked(latestStoredInfo)) {
                const blockedState = {
                    ...latestStoredInfo,
                    activated: false,
                    graceExpired: Boolean(
                        latestStoredInfo?.graceExpired ||
                        (latestStoredInfo?.graceUntil && Date.now() > Date.parse(latestStoredInfo.graceUntil))
                    )
                };
                if (blockedState.graceExpired && !blockedState.suspended && !blockedState.reason) {
                    blockedState.reason = 'El periodo de gracia sin conexión ha expirado. Conecta el equipo a internet para validar tu licencia.';
                }
                setLicenseInfo(blockedState);
                writeStoredLicenseInfo(blockedState);
                localStorage.removeItem('isaac_pos_license_activated');
                setIsActivated(false);
                setMachineId(savedMachineId || currentTerminalId);
                setLicenseLoading(false);
                return blockedState;
            }

            const hasInheritedServerActivation = Boolean(savedActivated && latestStoredInfo?.isInherited);

            if (savedKey || hasInheritedServerActivation) {
                // Exigir prueba verificable offline (llave RSA válida o herencia registrada del servidor sin bloqueo);
                // nunca otorgar activación offline por la sola presencia de un perfil cacheado o booleano en localStorage.
                let isLocallyValid = Boolean(hasInheritedServerActivation);
                if (savedKey) {
                    try {
                        const localCheck = await validateLicenseKeyLocally(savedKey, currentTerminalId);
                        if (localCheck.valid) {
                            isLocallyValid = true;
                        } else if (localCheck.requiresServerValidation && savedActivated && latestStoredInfo?.activated) {
                            isLocallyValid = true;
                        } else if (hasInheritedServerActivation) {
                            // Terminal autorizada por herencia de la licencia del servidor PC: una llave local antigua no debe bloquear el modo offline
                            localStorage.removeItem('isaac_pos_license_key');
                            isLocallyValid = true;
                        } else {
                            isLocallyValid = false;
                        }
                    } catch (err) {
                        console.warn('[Auth] Error validando clave local durante check offline:', err?.message);
                        if (!hasInheritedServerActivation) isLocallyValid = false;
                    }
                }
                if (isLocallyValid) {
                    const effectiveMid = savedMachineId || currentTerminalId;
                    localStorage.setItem('isaac_pos_license_activated', 'true');
                    localStorage.setItem('isaac_pos_license_machine_id', effectiveMid);
                    setIsActivated(true);
                    setMachineId(effectiveMid);
                    setLicenseLoading(false);
                    return { activated: true, isOffline: true, machineId: effectiveMid };
                }
            }

            setIsActivated(false);
            setMachineId(currentTerminalId);
            setLicenseLoading(false);
            return null;
        };

        const configuredBaseUrl = api.defaults?.baseURL || (typeof getBaseUrl === 'function' ? getBaseUrl() : '');
        if (!configuredBaseUrl) {
            return await resolveOfflineFallback();
        }

        try {
            const { data } = await api.get('/license/status', {
                params: { terminalId: currentTerminalId },
                timeout: 8000
            });
            let activated = data.activated === true;
            const assignedMachineId = data.machineId || currentTerminalId;
            const remoteBlocked = Boolean(
                data.suspended ||
                data.revoked ||
                data.graceExpired ||
                data.clockSkew ||
                data.blockLocalBypass
            );

            // Blindaje de Activación Local / Modo Autónomo:
            // Solo re-sincronizamos la clave local si el servidor NO reportó suspensión, revocación ni vencimiento de gracia.
            if (!activated && !remoteBlocked && savedKey) {
                try {
                    const localCheck = await validateLicenseKeyLocally(savedKey, currentTerminalId);
                    if (localCheck.valid) {
                        activated = true;
                        api.post('/license/activate', { key: savedKey, machineId: currentTerminalId }, { timeout: 4000 }).catch(() => {});
                    }
                } catch (err) {
                    console.warn('[Auth] Error validando clave local durante check online:', err?.message);
                }
            }

            // Si la terminal está autorizada por herencia del servidor PC y quedó una llave local obsoleta/inválida,
            // limpiarla para que no anule el arranque offline cuando la PC esté apagada.
            if (activated && data.isInherited && savedKey) {
                try {
                    const staleKeyCheck = await validateLicenseKeyLocally(savedKey, currentTerminalId);
                    if (!staleKeyCheck.valid) {
                        localStorage.removeItem('isaac_pos_license_key');
                    }
                } catch (_) {
                    localStorage.removeItem('isaac_pos_license_key');
                }
            }

            const nextLicenseInfo = activated
                ? {
                    activated: true,
                    isInherited: Boolean(data.isInherited),
                    suspended: false,
                    revoked: false,
                    graceExpired: false,
                    clockSkew: false,
                    blockLocalBypass: false,
                    status: 'active',
                    reason: null,
                    graceUntil: data.onlinePolicy?.graceUntil || null,
                    gatewayConfigured: Boolean(data.gatewayConfigured),
                    onlinePolicy: data.onlinePolicy || null,
                    expiresAt: data.expiresAt || null,
                    updatedAt: Date.now()
                }
                : {
                    activated: false,
                    isInherited: Boolean(data.isInherited),
                    suspended: Boolean(data.suspended),
                    revoked: Boolean(data.revoked),
                    graceExpired: Boolean(data.graceExpired),
                    clockSkew: Boolean(data.clockSkew),
                    blockLocalBypass: remoteBlocked,
                    status: data.status || null,
                    errorCode: data.errorCode || null,
                    reason: data.reason || data.message || null,
                    graceUntil: data.graceUntil || null,
                    gatewayConfigured: Boolean(data.gatewayConfigured),
                    expiresAt: data.expiresAt || null,
                    updatedAt: Date.now()
                };

            setLicenseInfo(nextLicenseInfo);
            writeStoredLicenseInfo(nextLicenseInfo);
            setIsActivated(activated);
            setMachineId(assignedMachineId);
            if (activated) {
                localStorage.setItem('isaac_pos_license_activated', 'true');
                localStorage.setItem('isaac_pos_license_machine_id', assignedMachineId);
                localStorage.setItem('isaac_pos_license_last_validated', Date.now().toString());
            } else {
                localStorage.removeItem('isaac_pos_license_activated');
            }
            setLicenseLoading(false);
            return data;
        } catch (e) {
            console.warn('License check pending or offline:', e?.message || e);
            return await resolveOfflineFallback();
        }
    }, []);

    // Load user from local storage on mount, then refresh from server
    useEffect(() => {
        const CURRENT_VERSION = '4.647.486';
        const storedVersion = localStorage.getItem('app_version');

        const bootstrap = async () => {
            if (storedVersion !== CURRENT_VERSION) {
                console.log(`[VersionCheck] Actualizando versión de ${storedVersion} a ${CURRENT_VERSION}. Preservando datos locales.`);
                localStorage.setItem('app_version', CURRENT_VERSION);
            }
            // Limpiar restos de biometría v1 offline insegura si existieran
            try {
                localStorage.removeItem(LEGACY_OFFLINE_BIO_HASHES_KEY);
            } catch (_cleanupErr) {
                // Limpieza best-effort en storage restringido
            }

            let isSessionActive = secureMobileStorage.isSessionActive();
            const isNativeCapacitor = typeof window !== 'undefined' && Boolean(window.Capacitor?.isNativePlatform?.());
            const wasSessionRevoked = localStorage.getItem(SESSION_REVOKED_KEY) === 'true';
            const wasExplicitLogout = localStorage.getItem(EXPLICIT_LOGOUT_KEY) === 'true';

            if (isNativeCapacitor) {
                await Promise.all([
                    secureMobileStorage.restoreSyncKeyFromNative().catch(() => {}),
                    secureMobileStorage.restoreCloudSessionFromNative().catch(() => {})
                ]);
            }

            if (wasSessionRevoked || wasExplicitLogout) {
                // Si el servidor revocó la sesión (401/force_logout) o el cajero cerró sesión manualmente,
                // nunca restaurar sesión desde AndroidKeyStore ni modo offline
                secureMobileStorage.removeToken();
                secureMobileStorage.setSessionActive(false);
                isSessionActive = false;
            }

            // En Android nativo, restaurar el JWT desde Android Keystore (AES-256-GCM) exigiendo desbloqueo por PIN/biometría
            let restoredFromColdStart = false;
            if (!isSessionActive && !wasSessionRevoked && !wasExplicitLogout && isNativeCapacitor) {
                const restoredNativeToken = await secureMobileStorage.restoreTokenFromNative();
                if (restoredNativeToken) {
                    secureMobileStorage.setSessionActive(true);
                    isSessionActive = true;
                    restoredFromColdStart = true;
                }
            }

            if (!isSessionActive) {
                // Arranque seguro: Al encender la PC o abrir la aplicación, exigir login sin restaurar sesión previa
                console.log('🔒 Inicio de sistema/app detectado sin sesión activa. Solicitando credenciales de acceso.');
                secureMobileStorage.removeToken();
                const isMobileClient = isNativeCapacitor || (typeof navigator !== 'undefined' && /Android|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent || ''));
                if (!isMobileClient) {
                    secureMobileStorage.removeUserProfile();
                }
                setUser(null);
                setLoading(false);
                await checkLicense();
                return;
            }

            const isOfflineMode = localStorage.getItem('isaac_pos_is_offline_mode') === 'true';
            const savedProfileObj = secureMobileStorage.getUserProfile();
            const offlineAllowed = isOfflineSessionWindowValid();

            if (isOfflineMode && savedProfileObj && offlineAllowed) {
                setUser({ ...savedProfileObj, isOfflineMode: true });
                if (restoredFromColdStart) setIsLocked(true);
            } else {
                try {
                    const res = await api.get('/auth/me', savedProfileObj ? { timeout: 3500 } : undefined);
                    if (res.data?.user) {
                        sessionExpiredRef.current = false;
                        markOnlineAuthSuccess();
                        setUser(res.data.user);
                        if (restoredFromColdStart) setIsLocked(true);
                        secureMobileStorage.setUserProfile(res.data.user);
                        if (res.data.user.companyId) {
                            localStorage.setItem('companyId', String(res.data.user.companyId));
                        }
                        syncService.autoSyncOnLogin().catch(err => {
                            console.warn('[AuthContext] Background auto-sync notice:', err);
                        });
                    } else if (res.data?.authenticated === false) {
                        // El servidor respondió explícitamente que el token expiró o fue revocado
                        secureMobileStorage.removeToken();
                        secureMobileStorage.setSessionActive(false);
                        localStorage.setItem(SESSION_REVOKED_KEY, 'true');
                        localStorage.removeItem(OFFLINE_VERIFIERS_KEY);
                        localStorage.removeItem(LAST_ONLINE_AUTH_KEY);
                        setUser(null);
                    } else if (savedProfileObj && offlineAllowed) {
                        setUser({ ...savedProfileObj, isOfflineMode: true });
                        if (restoredFromColdStart) setIsLocked(true);
                    } else {
                        secureMobileStorage.removeToken();
                        secureMobileStorage.setSessionActive(false);
                        setUser(null);
                    }
                } catch (meErr) {
                    if (meErr?.response?.status === 401) {
                        secureMobileStorage.removeToken();
                        secureMobileStorage.setSessionActive(false);
                        localStorage.setItem(SESSION_REVOKED_KEY, 'true');
                        localStorage.removeItem(OFFLINE_VERIFIERS_KEY);
                        localStorage.removeItem(LAST_ONLINE_AUTH_KEY);
                        setUser(null);
                    } else if (savedProfileObj && offlineAllowed) {
                        setUser({ ...savedProfileObj, isOfflineMode: true });
                        if (restoredFromColdStart) setIsLocked(true);
                    } else {
                        secureMobileStorage.removeToken();
                        secureMobileStorage.setSessionActive(false);
                        setUser(null);
                    }
                }
            }
            setLoading(false);
            await checkLicense();
        };

        bootstrap();
    }, [checkLicense]);

    // Re-verify session and license whenever a server is auto-discovered or manually configured
    useEffect(() => {
        const handleServerAvailable = async (event) => {
            const configuredUrl = event?.detail?.baseUrl || event?.detail?.url || api.defaults?.baseURL || (typeof getBaseUrl === 'function' ? getBaseUrl() : '');
            if (!configuredUrl) return;
            try {
                await checkLicense();
                const isSessionActive = typeof window !== 'undefined' && sessionStorage.getItem('isaac_pos_session_active') === 'true';
                if (!isSessionActive) return;

                const isOfflineNoToken = typeof localStorage !== 'undefined'
                    && localStorage.getItem('isaac_pos_is_offline_mode') === 'true'
                    && !secureMobileStorage.getToken();
                if (isOfflineNoToken) {
                    window.dispatchEvent(new CustomEvent('auth-online-reauth-needed', {
                        detail: { reason: 'Servidor PC conectado durante sesión offline.' }
                    }));
                    return;
                }

                const reqEpoch = authEpochRef.current;
                const res = await api.get('/auth/me');
                if (reqEpoch !== authEpochRef.current || !secureMobileStorage.isSessionActive()) return;
                if (res.data?.user) {
                    setUser(res.data.user);
                    if (res.data.user.companyId) {
                        localStorage.setItem('companyId', String(res.data.user.companyId));
                    }
                    syncService.autoSyncOnLogin().catch((e) => console.warn('[Auth] Auto-sync tras discovery falló:', e?.message || e));
                }
            } catch {
                // Ignore silent refresh error if not logged in
            }
        };
        window.addEventListener('server-discovered', handleServerAvailable);
        window.addEventListener('api-base-url-changed', handleServerAvailable);
        return () => {
            window.removeEventListener('server-discovered', handleServerAvailable);
            window.removeEventListener('api-base-url-changed', handleServerAvailable);
        };
    }, [checkLicense]);

    // Listen to global license requirement / invalidity event
    useEffect(() => {
        const handleLicenseRequired = (e) => {
            const detail = e?.detail || {};
            console.warn('[AuthContext] Requerimiento de licencia detectado:', detail);
            const suspended = Boolean(detail.suspended || detail.error === 'licencia_suspendida');
            const graceExpired = Boolean(detail.graceExpired || detail.error === 'licencia_verificacion_requerida');
            const nextBlockedInfo = {
                activated: false,
                suspended,
                revoked: Boolean(detail.revoked),
                graceExpired,
                clockSkew: Boolean(detail.clockSkew),
                blockLocalBypass: Boolean(suspended || graceExpired),
                status: suspended ? 'suspended' : (graceExpired ? 'grace_expired' : detail.error || 'blocked'),
                errorCode: detail.error || null,
                reason: detail.reason || detail.message || null,
                graceUntil: detail.graceUntil || null,
                updatedAt: Date.now()
            };
            setLicenseInfo(nextBlockedInfo);
            writeStoredLicenseInfo(nextBlockedInfo);
            setIsActivated(false);
            localStorage.removeItem('isaac_pos_license_activated');
        };
        window.addEventListener('license-required', handleLicenseRequired);
        return () => window.removeEventListener('license-required', handleLicenseRequired);
    }, []);

    // Listen to global unauthorized event (401 o force_logout WebSocket)
    useEffect(() => {
        const handleUnauthorized = (event) => {
            const isForcedRevoke = Boolean(event?.detail?.forced);
            const isOfflineReauthOnly = Boolean(event?.detail?.offlineReauthOnly);

            if (isOfflineReauthOnly && !isForcedRevoke) {
                // Bloqueo suave para obtener JWT fresco al volver la PC sin revocar verificadores offline
                if (user && !isLocked) {
                    setIsLocked(true);
                }
                return;
            }

            sessionExpiredRef.current = true;
            // Purgar credenciales de inmediato para impedir que un reinicio offline re-auto-loguee una sesión revocada
            secureMobileStorage.removeToken();
            secureMobileStorage.setSessionActive(false);
            try {
                if (typeof localStorage !== 'undefined') {
                    localStorage.setItem(SESSION_REVOKED_KEY, 'true');
                    if (isForcedRevoke) {
                        localStorage.removeItem(OFFLINE_VERIFIERS_KEY);
                        localStorage.removeItem('isaac_pos_cached_cashiers');
                        localStorage.removeItem(LAST_ONLINE_AUTH_KEY);
                    }
                }
            } catch (_err) { /* noop */ }

            if (isForcedRevoke || !user) {
                logout(true);
                return;
            }
            if (!isLocked) {
                setIsLocked(true);
            }
        };
        const handleOnlineReauthNeeded = () => {
            // Rebloqueo suave al volver la PC tras login offline sin JWT (sin marcar SESSION_REVOKED_KEY)
            if (user && !isLocked) {
                setIsLocked(true);
            }
        };
        window.addEventListener('auth-unauthorized', handleUnauthorized);
        window.addEventListener('auth-online-reauth-needed', handleOnlineReauthNeeded);
        return () => {
            window.removeEventListener('auth-unauthorized', handleUnauthorized);
            window.removeEventListener('auth-online-reauth-needed', handleOnlineReauthNeeded);
        };
    }, [isLocked, user, logout]);

    // Idle Detection for Auto-Lock (configurable in Settings)
    useEffect(() => {
        let idleTimer;
        let lastMouseMove = 0;

        const resetIdleTimer = () => {
            if (isLocked || !user) return;
            clearTimeout(idleTimer);

            const timeoutMs = getIdleLockTimeoutMs();
            if (timeoutMs <= 0) return;

            idleTimer = setTimeout(() => {
                appLock();
            }, timeoutMs);
        };

        const onMouseMove = () => {
            const now = Date.now();
            if (now - lastMouseMove < 1000) return;
            lastMouseMove = now;
            resetIdleTimer();
        };

        const events = ['mousedown', 'keydown', 'scroll', 'touchstart'];
        if (user && !isLocked) {
            events.forEach(name => window.addEventListener(name, resetIdleTimer));
            window.addEventListener('mousemove', onMouseMove);
            window.addEventListener(IDLE_LOCK_CHANGED_EVENT, resetIdleTimer);
            resetIdleTimer();
        }

        return () => {
            events.forEach(name => window.removeEventListener(name, resetIdleTimer));
            window.removeEventListener('mousemove', onMouseMove);
            window.removeEventListener(IDLE_LOCK_CHANGED_EVENT, resetIdleTimer);
            clearTimeout(idleTimer);
        };
    }, [user, isLocked, appLock]);

    const login = async (username, password, options = {}) => {
        const cleanUsername = String(username || '').trim();
        const lowerUsername = cleanUsername.toLowerCase();
        const isDeviceOffline = typeof navigator !== 'undefined' && !navigator.onLine;
        const preferOffline = Boolean(options.preferOffline || isDeviceOffline);

        // Helper para resolver inicio de sesión offline estricto con rate-limit progresivo (5 intentos -> 5 min bloqueo)
        // y verificación obligatoria de revocación / ventana máxima offline (fail-closed)
        const resolveOfflineLogin = async ({ countFailure = true } = {}) => {
            if (typeof localStorage !== 'undefined' && localStorage.getItem(SESSION_REVOKED_KEY) === 'true') {
                return {
                    success: false,
                    message: 'Tu sesión fue revocada por el servidor. Conéctate al servidor para iniciar sesión nuevamente.'
                };
            }
            if (!isOfflineSessionWindowValid()) {
                return {
                    success: false,
                    message: 'La ventana máxima de operación offline (24 h) expiró. Conéctate al servidor para revalidar tus credenciales.'
                };
            }
            const lockState = getOfflineLoginLockState();
            if (lockState.lockUntil > Date.now()) {
                const mins = Math.max(1, Math.ceil((lockState.lockUntil - Date.now()) / 60000));
                return {
                    success: false,
                    message: `Demasiados intentos fallidos sin conexión. Espera ${mins} minuto(s) antes de volver a intentar.`
                };
            }

            const parsedProfile = secureMobileStorage.getUserProfile();
            let offlineUser = null;
            if (parsedProfile && (
                parsedProfile.username?.trim?.().toLowerCase() === lowerUsername ||
                parsedProfile.email?.trim?.().toLowerCase() === lowerUsername ||
                parsedProfile.name?.trim?.().toLowerCase() === lowerUsername
            )) {
                offlineUser = parsedProfile;
            }

            if (!offlineUser) {
                try {
                    const cachedCashiers = JSON.parse(localStorage.getItem('isaac_pos_cached_cashiers') || '[]');
                    if (Array.isArray(cachedCashiers)) {
                        const found = cachedCashiers.find(c =>
                            (c.username && String(c.username).trim().toLowerCase() === lowerUsername) ||
                            (c.name && String(c.name).trim().toLowerCase() === lowerUsername) ||
                            (c.email && String(c.email).trim().toLowerCase() === lowerUsername)
                        );
                        if (found) offlineUser = found;
                    }
                } catch (err) {
                    console.warn('[Auth] Error leyendo caché de cajeros:', err?.message);
                }
            }

            const enrolledBio = typeof biometricService.getEnrolledCredential === 'function'
                ? biometricService.getEnrolledCredential()
                : null;
            const hasEnrolledBio = Boolean(enrolledBio?.keyAlias);

            if (!offlineUser || offlineUser.status === 'inactive') {
                if (countFailure) {
                    const nextCount = lockState.count + 1;
                    const nextLockUntil = nextCount >= MAX_OFFLINE_LOGIN_ATTEMPTS ? (Date.now() + OFFLINE_LOGIN_LOCK_MS) : 0;
                    saveOfflineLoginLockState({ count: nextCount, lockUntil: nextLockUntil });
                    return {
                        success: false,
                        reasonCode: 'user_not_cached',
                        message: nextLockUntil
                            ? 'Acceso offline bloqueado temporalmente por 5 minutos tras 5 intentos fallidos.'
                            : (hasEnrolledBio
                                ? 'Sin conexión a la PC: usuario no verificado localmente. Usa «Entrar con Huella Dactilar» o conéctate al servidor.'
                                : 'Usuario no autenticado previamente en este equipo. Inicia sesión con conexión al servidor.')
                    };
                }
                return {
                    success: false,
                    reasonCode: 'user_not_cached',
                    message: 'Usuario no autenticado previamente en este equipo. Inicia sesión con conexión al servidor.'
                };
            }

            const pwCheck = await verifyOfflinePasswordDetailed(offlineUser, password);
            if (!pwCheck.valid) {
                const bioMatchesUser = Boolean(
                    hasEnrolledBio &&
                    (!offlineUser.id || !enrolledBio.userId || String(enrolledBio.userId) === String(offlineUser.id))
                );
                if (pwCheck.reason === 'no_verifier') {
                    return {
                        success: false,
                        reasonCode: 'no_local_verifier',
                        message: bioMatchesUser
                            ? 'Sin conexión a la PC: aún no has guardado tu clave en este teléfono (solo has entrado con huella). Toca «Entrar con Huella Dactilar» ahora; al conectar una vez con clave quedará habilitada sin PC.'
                            : 'Sin conexión a la PC: todavía no hay una contraseña guardada localmente en este dispositivo. Inicia sesión una vez con conexión a la PC o a la nube.'
                    };
                }
                if (countFailure) {
                    const nextCount = lockState.count + 1;
                    const nextLockUntil = nextCount >= MAX_OFFLINE_LOGIN_ATTEMPTS ? (Date.now() + OFFLINE_LOGIN_LOCK_MS) : 0;
                    saveOfflineLoginLockState({ count: nextCount, lockUntil: nextLockUntil });
                    return {
                        success: false,
                        reasonCode: 'verifier_mismatch',
                        message: nextLockUntil
                            ? 'Acceso offline bloqueado temporalmente por 5 minutos tras 5 intentos fallidos.'
                            : (bioMatchesUser
                                ? `Sin conexión a la PC: clave no verificada localmente (${MAX_OFFLINE_LOGIN_ATTEMPTS - nextCount} intento(s) restantes). Toca «Entrar con Huella Dactilar» para acceder sin PC.`
                                : `Contraseña incorrecta o sesión offline no verificada previamente online (${MAX_OFFLINE_LOGIN_ATTEMPTS - nextCount} intento(s) restantes).`)
                    };
                }
                return {
                    success: false,
                    reasonCode: 'verifier_mismatch',
                    message: 'Contraseña incorrecta o sesión offline no verificada previamente online.'
                };
            }

            saveOfflineLoginLockState({ count: 0, lockUntil: 0 });
            console.log('⚡ Acceso verificado MODO OFFLINE:', offlineUser.name);
            const userWithOffline = { ...offlineUser, isOfflineMode: true };
            sessionExpiredRef.current = false;
            secureMobileStorage.setSessionActive(true);
            setUser(userWithOffline);
            secureMobileStorage.setUserProfile(userWithOffline);
            localStorage.removeItem(EXPLICIT_LOGOUT_KEY);
            localStorage.setItem('isaac_pos_is_offline_mode', 'true');

            // Si hay internet y Supabase Cloud configurado, autenticar (v2) y/o sincronizar catálogo/ventas 24/7 en segundo plano.
            // Si la nube confirma que el usuario fue desactivado/revocado, expulsar inmediatamente.
            if (!isDeviceOffline && hasSupabaseConfig()) {
                (async () => {
                    try {
                        if (!cloudAuthAndDataService.hasActiveCloudSession()) {
                            const bgCloud = await cloudAuthAndDataService.loginWithSupabaseCloud(cleanUsername, password);
                            if (bgCloud?.success) {
                                localStorage.setItem('isaac_pos_is_cloud_mode', 'true');
                            } else if (bgCloud && !bgCloud.unavailable && (bgCloud.code === 'ACCOUNT_INACTIVE' || bgCloud.status === 401)) {
                                try {
                                    localStorage.setItem(SESSION_REVOKED_KEY, 'true');
                                    localStorage.removeItem(OFFLINE_VERIFIERS_KEY);
                                    localStorage.removeItem(LAST_ONLINE_AUTH_KEY);
                                    localStorage.removeItem('isaac_pos_is_offline_mode');
                                    localStorage.removeItem('isaac_pos_is_cloud_mode');
                                } catch { /* noop */ }
                                secureMobileStorage.clearSession();
                                setUser(null);
                                window.dispatchEvent(new CustomEvent('auth-unauthorized', {
                                    detail: { forced: true, reason: bgCloud.message || 'Tu cuenta fue desactivada o tus credenciales cambiaron.' }
                                }));
                                return;
                            }
                        }
                        await syncService.syncFromSupabaseCloud({ force: true });
                    } catch { /* Operación offline local sigue activa */ }
                })();
            }

            return { success: true, isOffline: true };
        };

        // Helper para autenticación autónoma 24/7 contra Supabase Cloud cuando la PC local está apagada o sin luz
        const attemptCloudLogin = async () => {
            if (isDeviceOffline || !hasSupabaseConfig()) return null;
            const cloudRes = await cloudAuthAndDataService.loginWithSupabaseCloud(cleanUsername, password);
            if (cloudRes?.success && cloudRes.user) {
                const cloudUser = { ...cloudRes.user, isCloudMode: true, isOfflineMode: true };
                await reconcileTenantBoundaryOnOnlineLogin(cloudUser);
                sessionExpiredRef.current = false;
                markOnlineAuthSuccess();
                saveOfflineLoginLockState({ count: 0, lockUntil: 0 });
                await saveOfflinePasswordVerifier(cloudUser, password);
                secureMobileStorage.setUserProfile(cloudUser);
                if (cloudUser.companyId) {
                    localStorage.setItem('companyId', String(cloudUser.companyId));
                }
                try {
                    const cached = JSON.parse(localStorage.getItem('isaac_pos_cached_cashiers') || '[]');
                    if (Array.isArray(cached)) {
                        const idx = cached.findIndex(c => c.username?.toLowerCase() === cloudUser.username?.toLowerCase());
                        if (idx >= 0) cached[idx] = cloudUser;
                        else cached.push(cloudUser);
                        localStorage.setItem('isaac_pos_cached_cashiers', JSON.stringify(cached));
                    }
                } catch { /* noop */ }
                secureMobileStorage.setSessionActive(true);
                localStorage.removeItem(EXPLICIT_LOGOUT_KEY);
                localStorage.setItem('isaac_pos_is_offline_mode', 'true');
                localStorage.setItem('isaac_pos_is_cloud_mode', 'true');
                setUser(cloudUser);
                syncService.syncFromSupabaseCloud({ force: true }).catch((e) => {
                    console.warn('[Auth] Sync inicial desde Supabase Cloud falló:', e?.message || e);
                });
                return { success: true, isOffline: true, isCloudMode: true, user: cloudUser };
            }
            if (cloudRes && !cloudRes.unavailable) {
                if (cloudRes.code === 'ACCOUNT_INACTIVE') {
                    try {
                        localStorage.setItem(SESSION_REVOKED_KEY, 'true');
                        localStorage.removeItem(OFFLINE_VERIFIERS_KEY);
                        localStorage.removeItem(LAST_ONLINE_AUTH_KEY);
                    } catch { /* noop */ }
                }
                return { success: false, message: cloudRes.message || 'Credenciales inválidas' };
            }
            return null;
        };

        // Si ya sabemos que está offline o la PC no respondió al health-check, intentar primero verificador local (<20ms)
        if (preferOffline) {
            const shouldAllowOnlineRetry = Boolean(options.tryOnlineFallback && !isDeviceOffline);
            const canTryCloud = Boolean(!isDeviceOffline && hasSupabaseConfig());
            const offlineRes = await resolveOfflineLogin({ countFailure: !(shouldAllowOnlineRetry || canTryCloud) });
            if (offlineRes.success) {
                return offlineRes;
            }
            if (!shouldAllowOnlineRetry && !canTryCloud) {
                return offlineRes;
            }
            if (!shouldAllowOnlineRetry && canTryCloud) {
                const cloudOutcome = await attemptCloudLogin();
                if (cloudOutcome) return cloudOutcome;
                return await resolveOfflineLogin({ countFailure: true });
            }
            // Si la PC pudo haberse encendido recién y no hubo coincidencia local, intentar 1 vez online con timeout corto
        }

        try {
            // Timeout adaptativo: 1800ms en LAN local, 6000ms sobre Tailscale Funnel / HTTPS en 4G
            const response = await api.post('/auth/login', { username: cleanUsername, password }, { timeout: getLoginTimeoutMs() });

            const { user: userData, token } = response.data;
            if (token) {
                secureMobileStorage.setToken(token);
            }
            if (userData) {
                await reconcileTenantBoundaryOnOnlineLogin(userData);
            }
            sessionExpiredRef.current = false;
            markOnlineAuthSuccess();
            saveOfflineLoginLockState({ count: 0, lockUntil: 0 });
            if (userData) {
                await saveOfflinePasswordVerifier(userData, password);
                secureMobileStorage.setUserProfile(userData);
                if (userData.companyId) {
                    localStorage.setItem('companyId', String(userData.companyId));
                }
                try {
                    const cached = JSON.parse(localStorage.getItem('isaac_pos_cached_cashiers') || '[]');
                    if (Array.isArray(cached)) {
                        const idx = cached.findIndex(c => c.username?.toLowerCase() === userData.username?.toLowerCase());
                        if (idx >= 0) cached[idx] = userData;
                        else cached.push(userData);
                        localStorage.setItem('isaac_pos_cached_cashiers', JSON.stringify(cached));
                    }
                } catch (err) {
                    console.warn('[Auth] Error validando clave local durante check online:', err?.message);
                }
            }
            secureMobileStorage.setSessionActive(true);
            localStorage.removeItem('isaac_pos_is_offline_mode');
            localStorage.removeItem('isaac_pos_is_cloud_mode');
            setUser(userData);
            return { success: true };
        } catch (error) {
            // Si el servidor devolvió un error HTTP real (401 credenciales incorrectas, etc.)
            if (error.response) {
                const errData = error.response.data;
                const isObject = errData !== null && typeof errData === 'object';
                const message = (isObject && errData.error) ? errData.error : (errData?.message || `Error del servidor (${error.response.status})`);
                return { success: false, message };
            }

            // Si la PC no respondió por red/apagón pero hay internet + Supabase Cloud, autenticar 24/7 contra la nube
            const cloudOutcome = await attemptCloudLogin();
            if (cloudOutcome) {
                return cloudOutcome;
            }

            // Fallback offline verificado si ni la PC ni la nube respondieron
            return await resolveOfflineLogin();
        } finally {
            // No manipular 'loading' aquí — loading es solo del bootstrap inicial.
        }
    };

    const loginWithBiometrics = useCallback(async (options = {}) => {
        const isDeviceOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
        const preferOffline = Boolean(options?.preferOffline || isDeviceOffline);

        const resolveOfflineBiometricLogin = async () => {
            if (typeof localStorage !== 'undefined' && localStorage.getItem(SESSION_REVOKED_KEY) === 'true') {
                return {
                    success: false,
                    message: 'Tu sesión fue revocada por el servidor. Conéctate al servidor para iniciar sesión nuevamente.'
                };
            }
            if (!isOfflineSessionWindowValid()) {
                return {
                    success: false,
                    message: 'La ventana máxima de operación offline (24 h) expiró. Conéctate al servidor para revalidar tu acceso.'
                };
            }
            const cred = typeof biometricService.getEnrolledCredential === 'function'
                ? biometricService.getEnrolledCredential()
                : null;
            if (!cred?.keyAlias || (!cred.userId && !cred.username)) {
                return {
                    success: false,
                    message: 'No hay huella biométrica v2 registrada en este equipo. Inicia sesión con usuario y contraseña.'
                };
            }
            if (typeof biometricService.verifyOfflineBiometricUnlock !== 'function') {
                return {
                    success: false,
                    message: 'Sin conexión a la PC: verificación biométrica offline no disponible en este entorno.'
                };
            }

            // Resolver el perfil completo del usuario vinculado a la llave ECDSA hardware
            let offlineUser = null;
            const savedProfile = secureMobileStorage.getUserProfile();
            if (savedProfile && (
                (cred.userId && savedProfile.id && String(savedProfile.id) === String(cred.userId)) ||
                (cred.username && savedProfile.username && String(savedProfile.username).toLowerCase() === String(cred.username).toLowerCase())
            )) {
                offlineUser = savedProfile;
            }
            if (!offlineUser) {
                try {
                    const cachedCashiers = JSON.parse(localStorage.getItem('isaac_pos_cached_cashiers') || '[]');
                    if (Array.isArray(cachedCashiers)) {
                        offlineUser = cachedCashiers.find((c) =>
                            (cred.userId && c.id && String(c.id) === String(cred.userId)) ||
                            (cred.username && c.username && String(c.username).toLowerCase() === String(cred.username).toLowerCase())
                        ) || null;
                    }
                } catch { /* noop */ }
            }
            if (!offlineUser) {
                const savedCompanyId = String((typeof localStorage !== 'undefined' && localStorage.getItem('companyId')) || '').trim();
                offlineUser = {
                    id: cred.userId || cred.username,
                    username: cred.username || cred.name,
                    name: cred.name || cred.username,
                    role: cred.role || 'cashier',
                    ...(savedCompanyId ? { companyId: savedCompanyId } : {})
                };
            }
            if (offlineUser.status === 'inactive') {
                return {
                    success: false,
                    message: 'Esta cuenta se encuentra inactiva. Conéctate al servidor para validar tu acceso.'
                };
            }

            // Exigir verificación física BIOMETRIC_STRONG + firma ECDSA P-256 en AndroidKeyStore
            const offlineBio = await biometricService.verifyOfflineBiometricUnlock(offlineUser);
            if (!offlineBio?.success) {
                return {
                    success: false,
                    message: 'No se pudo verificar tu huella en el hardware seguro del dispositivo.'
                };
            }

            const userWithOffline = { ...offlineUser, isOfflineMode: true };
            sessionExpiredRef.current = false;
            saveOfflineLoginLockState({ count: 0, lockUntil: 0 });
            secureMobileStorage.setSessionActive(true);
            secureMobileStorage.setUserProfile(userWithOffline);
            try {
                if (userWithOffline.companyId) {
                    localStorage.setItem('companyId', String(userWithOffline.companyId));
                }
                localStorage.removeItem(EXPLICIT_LOGOUT_KEY);
                localStorage.setItem('isaac_pos_is_offline_mode', 'true');
            } catch { /* noop */ }
            setUser(userWithOffline);
            if (!isDeviceOffline && hasSupabaseConfig()) {
                (async () => {
                    try {
                        await secureMobileStorage.restoreCloudSessionFromNative();
                        await cloudAuthAndDataService.ensureValidCloudAccessToken();
                        await syncService.syncFromSupabaseCloud({ force: false });
                    } catch { /* Operación offline local sigue activa */ }
                })();
            }
            return { success: true, isOffline: true, user: userWithOffline };
        };

        if (preferOffline) {
            try {
                return await resolveOfflineBiometricLogin();
            } catch (offErr) {
                return {
                    success: false,
                    message: offErr?.message || 'Verificación biométrica offline no completada.'
                };
            }
        }

        try {
            const data = await biometricService.loginWithBiometrics();
            const { user: userData, token } = data;
            if (token) {
                secureMobileStorage.setToken(token);
            }
            if (userData) {
                await reconcileTenantBoundaryOnOnlineLogin(userData);
            }
            sessionExpiredRef.current = false;
            markOnlineAuthSuccess();
            saveOfflineLoginLockState({ count: 0, lockUntil: 0 });
            if (userData) {
                secureMobileStorage.setUserProfile(userData);
                if (userData.companyId) {
                    localStorage.setItem('companyId', String(userData.companyId));
                }
                try {
                    const cached = JSON.parse(localStorage.getItem('isaac_pos_cached_cashiers') || '[]');
                    if (Array.isArray(cached)) {
                        const idx = cached.findIndex(c => c.username?.toLowerCase() === userData.username?.toLowerCase());
                        if (idx >= 0) cached[idx] = userData;
                        else cached.push(userData);
                        localStorage.setItem('isaac_pos_cached_cashiers', JSON.stringify(cached));
                    }
                } catch (err) {
                    console.warn('[Auth] Error validando clave local durante check online:', err?.message);
                }
            }
            secureMobileStorage.setSessionActive(true);
            localStorage.removeItem('isaac_pos_is_offline_mode');
            localStorage.removeItem('isaac_pos_is_cloud_mode');
            setUser(userData);
            window.dispatchEvent(new CustomEvent('auth-token-updated'));
            syncService.autoSyncOnLogin().catch((e) => console.warn('[Auth] Auto-sync biométrico falló:', e?.message || e));
            return { success: true, user: userData };
        } catch (err) {
            // Si el servidor PC no respondió al solicitar el reto (PC apagada / sin Wi-Fi),
            // autenticar offline mediante firma ECDSA hardware en AndroidKeyStore (nunca ante HTTP 401/403/423)
            if (!err?.response && err?.isBiometricChallengeNetworkError) {
                try {
                    return await resolveOfflineBiometricLogin();
                } catch (offErr) {
                    return {
                        success: false,
                        message: offErr?.message || 'Verificación biométrica offline no completada.'
                    };
                }
            }
            console.error('Biometric login error:', err);
            const msg = err.response?.data?.error || err.message || 'Error en inicio de sesión biométrico';
            return { success: false, message: msg };
        }
    }, []);

    const registerBiometrics = useCallback(async (deviceName) => {
        if (!user) throw new Error('No hay usuario autenticado');
        return await biometricService.registerBiometrics(user, deviceName);
    }, [user]);

    const revokeBiometrics = useCallback(async () => {
        return await biometricService.revokeBiometrics();
    }, []);

    const refreshUser = useCallback(async () => {
        if (!secureMobileStorage.isSessionActive()) return null;
        const reqEpoch = authEpochRef.current;
        try {
            const res = await api.get('/auth/me');
            if (reqEpoch !== authEpochRef.current || !secureMobileStorage.isSessionActive()) {
                return null;
            }
            if (res.data?.user) {
                setUser(res.data.user);
                secureMobileStorage.setUserProfile(res.data.user);
                return res.data.user;
            }
        } catch (e) {
            const isNetworkOffline = !e?.response || e?.code === 'ECONNABORTED';
            if (isNetworkOffline) {
                console.warn('[Auth] Perfil no actualizado (red/offline):', e?.message || e);
            } else {
                console.error('Error refreshing user profile:', e);
            }
        }
        return null;
    }, []);

    const updateCurrentUser = useCallback((newUserData) => {
        setUser(prev => {
            const updated = typeof newUserData === 'function' ? newUserData(prev) : { ...prev, ...newUserData };
            try {
                secureMobileStorage.setUserProfile(updated);
            } catch (e) {
                console.error('Error saving updated profile to storage', e);
            }
            return updated;
        });
    }, []);

    const hasPermission = useCallback((permissionKey) => {
        if (!user) return false;
        const role = (user.role || '').toLowerCase();
        const isMasterOrSuper = role === 'superadmin' || role === 'owner' || role === 'dueño' || role === 'master';

        // Protección contra auto-bloqueo crítico: el superadministrador siempre mantiene acceso a la gestión de usuarios
        if (isMasterOrSuper && permissionKey === 'canManageUsers') {
            return true;
        }

        const permissions = user.permissions || {};
        // 1. Si el permiso está configurado explícitamente en la ficha del usuario (true o false), se respeta SIEMPRE (incluso para superadmin)
        if (permissions[permissionKey] !== undefined) {
            return Boolean(permissions[permissionKey]);
        }

        // 2. Si no está configurado explícitamente en la ficha, superadmin y dueño tienen acceso total por defecto
        if (isMasterOrSuper) {
            return true;
        }

        // 3. Presets por rol para usuarios sin configuración explícita guardada
        const normalizedRole = role === 'cajero' ? 'cashier' : (role === 'mesero' ? 'waiter' : role);
        const ROLE_DEFAULTS = {
            admin: {
                canAccessPOS: true, canVoidSales: true, canApplyDiscounts: true, canModifyPrices: true,
                canOpenDrawer: true, canManageCashShift: true, canViewSalesHistory: true,
                canManageCustomers: true, canManageReceivables: true, canAccessCollections: true,
                canManageInventory: true, canCreateProducts: true, canAdjustStock: true,
                canViewCosts: true, canManageWarehouses: true,
                canManagePromotions: true,
                canManageSuppliers: true, canManagePurchases: true, canManagePayables: true,
                canImportCatalog: true, canManageExpenses: true,
                canManageFiscal: true, canAccessBI: true, canViewReports: true,
                canManageAccounting: true, canManagePayroll: true, canManageAssets: true,
                canAccessAudit: true, canMonitorCashiers: true, canManageBranches: true,
                canManageUsers: true, canManageSettings: true
            },
            supervisor: {
                canAccessPOS: true, canVoidSales: true, canApplyDiscounts: true, canModifyPrices: true,
                canOpenDrawer: true, canManageCashShift: true, canViewSalesHistory: true,
                canManageCustomers: true, canManageReceivables: true, canAccessCollections: true,
                canManageInventory: true, canCreateProducts: true, canAdjustStock: true,
                canViewCosts: true, canManageWarehouses: true, canManageSuppliers: true,
                canManagePurchases: true, canManageExpenses: true, canViewReports: true,
                canAccessAudit: true, canMonitorCashiers: true
            },
            cashier: {
                canAccessPOS: true, canManageCashShift: true, canViewSalesHistory: true,
                canManageCustomers: true
            },
            inventory: {
                canManageInventory: true, canCreateProducts: true, canAdjustStock: true,
                canViewCosts: true, canManageWarehouses: true,
                canManageSuppliers: true, canManagePurchases: true, canImportCatalog: true
            },
            waiter: {
                canAccessPOS: true, canManageCustomers: true
            }
        };

        if (ROLE_DEFAULTS[normalizedRole]) {
            return Boolean(ROLE_DEFAULTS[normalizedRole][permissionKey]);
        }

        return false;
    }, [user]);

    return (
        <AuthContext.Provider value={{
            user,
            loading,
            isLocked,
            isActivated,
            machineId,
            licenseInfo,
            licenseLoading,
            hasPermission,
            updateCurrentUser,
            refreshUser,
            setIsActivated,
            checkLicense,
            login,
            loginWithBiometrics,
            registerBiometrics,
            revokeBiometrics,
            logout,
            appLock,
            appUnlock
        }}>
            {!loading && children}
        </AuthContext.Provider>
    );
};
