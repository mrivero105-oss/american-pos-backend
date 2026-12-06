/**
 * BiometricService v2 - Isaac POS (Hardware-Backed ECDSA P-256)
 * Arquitectura Zero-Trust:
 * - La llave privada ECDSA P-256 vive exclusivamente en AndroidKeyStore (TEE/StrongBox)
 *   vinculada a BIOMETRIC_STRONG + CryptoObject (nunca se exporta ni toca localStorage).
 * - El inicio de sesión solicita un reto criptográfico de un solo uso (/auth/biometrics/challenge),
 *   lo firma dentro del hardware biométrico y el backend verifica la firma ECDSA contra la clave pública SPKI.
 * - La biometría v1 basada en token estático en localStorage queda retirada de inmediato.
 */

import api, { getLoginTimeoutMs } from './api';

const BIOMETRIC_CREDENTIAL_KEY = 'isaac_pos_biometric_credential';
const BIOMETRIC_VERSION = 2;

const buildBiometricKeyAlias = (userObj, suffix = '') => {
    const rawId = String(userObj?.id || userObj?.username || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
    const cleanSuffix = String(suffix || '').replace(/[^a-zA-Z0-9_-]/g, '');
    return cleanSuffix ? `isaac_pos_bio_v2_${rawId || 'default'}_${cleanSuffix}` : `isaac_pos_bio_v2_${rawId || 'default'}`;
};

function decodeBase64ToBytes(b64) {
    const clean = String(b64 || '')
        .replace(/-----BEGIN [^-]+-----/g, '')
        .replace(/-----END [^-]+-----/g, '')
        .replace(/\s+/g, '')
        .replace(/-/g, '+')
        .replace(/_/g, '/');
    const pad = clean.length % 4 === 0 ? '' : '='.repeat(4 - (clean.length % 4));
    const bin = atob(clean + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
}

/**
 * Convierte firma ASN.1 DER ECDSA P-256 (generada por Android Keystore SHA256withECDSA)
 * al formato IEEE P1363 raw (r||s de 64 bytes) exigido por WebCrypto subtle.verify.
 */
function derEcdsaToP1363(derBytes, componentSize = 32) {
    if (!(derBytes instanceof Uint8Array) || derBytes.length === componentSize * 2) {
        return derBytes;
    }
    if (derBytes.length < 8 || derBytes[0] !== 0x30) {
        return null;
    }
    let offset = 2;
    if ((derBytes[1] & 0x80) !== 0) {
        offset = 2 + (derBytes[1] & 0x7f);
    }
    if (derBytes[offset] !== 0x02) return null;
    const rLen = derBytes[offset + 1];
    const rStart = offset + 2;
    const rBytes = derBytes.slice(rStart, rStart + rLen);
    offset = rStart + rLen;
    if (derBytes[offset] !== 0x02) return null;
    const sLen = derBytes[offset + 1];
    const sStart = offset + 2;
    const sBytes = derBytes.slice(sStart, sStart + sLen);

    const out = new Uint8Array(componentSize * 2);
    const copyPadded = (src, destOffset) => {
        let start = 0;
        while (start < src.length - 1 && src[start] === 0x00) start += 1;
        const trimmed = src.slice(start);
        if (trimmed.length > componentSize) return false;
        out.set(trimmed, destOffset + (componentSize - trimmed.length));
        return true;
    };
    if (!copyPadded(rBytes, 0) || !copyPadded(sBytes, componentSize)) return null;
    return out;
}

async function verifyLocalEcdsaP256Signature(publicKeySpki, challengeStr, signatureBase64) {
    const subtle = typeof globalThis !== 'undefined' ? globalThis.crypto?.subtle : null;
    if (!subtle || !publicKeySpki || !challengeStr || !signatureBase64) {
        return { verified: false, skipped: true };
    }
    try {
        const spkiBytes = decodeBase64ToBytes(publicKeySpki);
        const sigRaw = decodeBase64ToBytes(signatureBase64);
        const p1363 = derEcdsaToP1363(sigRaw, 32);
        if (!p1363) return { verified: false, skipped: false };
        const cryptoKey = await subtle.importKey(
            'spki',
            spkiBytes,
            { name: 'ECDSA', namedCurve: 'P-256' },
            false,
            ['verify']
        );
        const dataBytes = new TextEncoder().encode(String(challengeStr));
        const ok = await subtle.verify(
            { name: 'ECDSA', hash: 'SHA-256' },
            cryptoKey,
            p1363,
            dataBytes
        );
        return { verified: Boolean(ok), skipped: false };
    } catch {
        return { verified: false, skipped: false };
    }
}

class BiometricService {
    constructor() {
        this.isSupported = false;
        this.checkSupport();
    }

    isNativeHardwareBiometricAvailable() {
        return (
            typeof window !== 'undefined' &&
            Boolean(window.Capacitor?.isNativePlatform?.()) &&
            Boolean(window.Capacitor?.Plugins?.PosNativeHardware?.registerBiometricKey) &&
            Boolean(window.Capacitor?.Plugins?.PosNativeHardware?.signBiometricChallenge)
        );
    }

    /**
     * Verifica si el hardware nativo soporta biometría criptográfica fuerte (BIOMETRIC_STRONG + AndroidKeyStore).
     */
    async checkSupport() {
        try {
            if (typeof window === 'undefined') return false;

            if (this.isNativeHardwareBiometricAvailable()) {
                const res = await window.Capacitor.Plugins.PosNativeHardware.isBiometricAvailable();
                this.isSupported = Boolean(res?.available);
                return this.isSupported;
            }

            this.isSupported = false;
            return false;
        } catch (_e) {
            this.isSupported = false;
            return false;
        }
    }

    /**
     * Retroalimentación háptica en dispositivos táctiles.
     */
    triggerHaptic(type = 'success') {
        try {
            if (typeof navigator !== 'undefined' && navigator.vibrate) {
                if (type === 'success') {
                    navigator.vibrate([35]);
                } else if (type === 'error') {
                    navigator.vibrate([60, 50, 60]);
                }
            }
        } catch {
            /* Vibración háptica opcional no soportada */
        }
    }

    /**
     * Obtiene los metadatos NO secretos de la credencial biométrica v2 vinculada a esta terminal.
     * Purga automáticamente credenciales legacy v1 con tokens estáticos en texto plano.
     */
    getEnrolledCredential() {
        try {
            if (typeof localStorage === 'undefined') return null;
            const raw = localStorage.getItem(BIOMETRIC_CREDENTIAL_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);

            // Corte inmediato de v1: eliminar cualquier credencial legacy con biometricToken plano
            if (parsed?.biometricToken || parsed?.version !== BIOMETRIC_VERSION || !parsed?.keyAlias) {
                localStorage.removeItem(BIOMETRIC_CREDENTIAL_KEY);
                return null;
            }
            if (!parsed?.userId && !parsed?.username) {
                return null;
            }
            return parsed;
        } catch {
            return null;
        }
    }

    /**
     * Solicita verificación biométrica fuerte directa al sensor nativo (sin bypass WebAuthn).
     */
    async authenticate(options = {}) {
        const title = options.title || 'Autorización Biométrica';
        const subtitle = options.subtitle || 'Coloca tu huella digital en el sensor';

        if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.PosNativeHardware?.authenticateBiometric) {
            try {
                const result = await window.Capacitor.Plugins.PosNativeHardware.authenticateBiometric({
                    title,
                    subtitle,
                    cancelText: 'Cancelar'
                });

                if (result && result.success) {
                    this.triggerHaptic('success');
                    return {
                        success: true,
                        method: 'BIOMETRIC_STRONG_HARDWARE',
                        timestamp: Date.now()
                    };
                }
                throw new Error('Verificación biométrica rechazada');
            } catch (nativeErr) {
                this.triggerHaptic('error');
                throw new Error(nativeErr?.message || 'Autenticación biométrica no completada');
            }
        }

        this.triggerHaptic('error');
        throw new Error('El sensor biométrico de hardware seguro solo está disponible en la app Android instalada con BIOMETRIC_STRONG.');
    }

    /**
     * Enrolar / Registrar par ECDSA P-256 en AndroidKeyStore protegido por huella fuerte.
     * En localStorage solo se almacenan metadatos públicos (nunca secretos ni llaves privadas).
     */
    async registerBiometrics(currentUser, deviceName = '') {
        if (!currentUser || (!currentUser.id && !currentUser.username)) {
            throw new Error('Debes tener una sesión activa para vincular tu huella dactilar.');
        }

        if (!this.isNativeHardwareBiometricAvailable()) {
            throw new Error('La biometría criptográfica v2 requiere la aplicación Android nativa con sensor biométrico fuerte (Clase 3).');
        }

        const previousCred = this.getEnrolledCredential();
        const previousAlias = previousCred?.keyAlias || null;
        // Alias versionado único: solo borramos el alias anterior tras 200 OK del servidor
        // para no dejar al usuario sin huella si falla la red durante el re-enrolamiento.
        const keyAlias = buildBiometricKeyAlias(currentUser, String(Date.now()));
        const resolvedDevice = (deviceName || 'Terminal Móvil Android').trim();

        // 1. Generar par ECDSA P-256 en AndroidKeyStore y exigir huella física vía CryptoObject
        const keyResult = await window.Capacitor.Plugins.PosNativeHardware.registerBiometricKey({
            alias: keyAlias,
            title: 'Vincular Huella Dactilar',
            subtitle: `Coloca tu huella digital para vincular el hardware seguro a ${currentUser.name || currentUser.username}`,
            cancelText: 'Cancelar'
        });

        const publicKeySpki = keyResult?.publicKeySpki;
        if (!publicKeySpki) {
            throw new Error('El hardware seguro no devolvió una clave pública ECDSA válida.');
        }

        // 2. Registrar únicamente la clave pública SPKI en el backend
        const effectiveAlias = keyResult?.alias || keyAlias;
        let data;
        try {
            const response = await api.post('/auth/biometrics/register', {
                publicKeySpki,
                deviceName: resolvedDevice
            });
            data = response.data;
        } catch (regErr) {
            // Si el backend falló, limpiar la nueva clave huérfana y conservar la credencial anterior intacta
            if (effectiveAlias && effectiveAlias !== previousAlias && window.Capacitor?.Plugins?.PosNativeHardware?.deleteBiometricKey) {
                window.Capacitor.Plugins.PosNativeHardware.deleteBiometricKey({ alias: effectiveAlias }).catch(() => {});
            }
            throw regErr;
        }

        // 3. Guardar solo metadatos públicos (nunca llaves privadas ni tokens)
        const credential = {
            version: BIOMETRIC_VERSION,
            keyAlias: effectiveAlias,
            publicKeySpki,
            userId: currentUser.id,
            username: currentUser.username || currentUser.email,
            name: currentUser.name || currentUser.username,
            role: currentUser.role,
            enrolledAt: data.enrolledAt || new Date().toISOString(),
            deviceName: resolvedDevice
        };
        localStorage.setItem(BIOMETRIC_CREDENTIAL_KEY, JSON.stringify(credential));

        // 4. Solo tras confirmar 200 OK en el backend, eliminar el alias biométrico anterior del Keystore
        if (previousAlias && previousAlias !== effectiveAlias && window.Capacitor?.Plugins?.PosNativeHardware?.deleteBiometricKey) {
            window.Capacitor.Plugins.PosNativeHardware.deleteBiometricKey({ alias: previousAlias }).catch(() => {});
        }
        this.triggerHaptic('success');

        return {
            success: true,
            credential,
            message: data.message || 'Huella registrada exitosamente'
        };
    }

    /**
     * Iniciar sesión mediante reto de un solo uso firmado por ECDSA P-256 dentro de AndroidKeyStore.
     */
    async loginWithBiometrics() {
        const cred = this.getEnrolledCredential();
        if (!cred || !cred.keyAlias || (!cred.userId && !cred.username)) {
            throw new Error('No hay huella biométrica v2 registrada en este dispositivo. Inicia sesión con contraseña para vincularla.');
        }

        if (!this.isNativeHardwareBiometricAvailable()) {
            throw new Error('Este entorno no soporta firma biométrica en hardware seguro (AndroidKeyStore). Ingresa con tu contraseña.');
        }

        // 1. Solicitar reto criptográfico de un solo uso al backend
        let challengeRes;
        try {
            const challengeTimeout = typeof getLoginTimeoutMs === 'function' ? getLoginTimeoutMs() : 3000;
            challengeRes = await api.post('/auth/biometrics/challenge', {
                userId: cred.userId,
                username: cred.username
            }, { timeout: challengeTimeout });
        } catch (challengeErr) {
            if (!challengeErr?.response) {
                challengeErr.isBiometricChallengeNetworkError = true;
            }
            throw challengeErr;
        }

        const { challengeId, challenge } = challengeRes.data || {};
        if (!challengeId || !challenge) {
            throw new Error('El servidor no pudo generar el reto biométrico.');
        }

        // 2. Desbloquear llave privada en AndroidKeyStore vía BiometricPrompt + CryptoObject y firmar el reto
        let signRes;
        try {
            signRes = await window.Capacitor.Plugins.PosNativeHardware.signBiometricChallenge({
                alias: cred.keyAlias,
                challenge,
                title: 'Iniciar Sesión',
                subtitle: `Coloca tu huella digital para acceder como ${cred.name || cred.username}`,
                cancelText: 'Cancelar'
            });
        } catch (nativeErr) {
            this.triggerHaptic('error');
            const errCode = String(nativeErr?.code || '');
            const errMsg = String(nativeErr?.message || '');
            if (errCode.includes('BIOMETRIC_KEY_INVALIDATED') || errMsg.includes('BIOMETRIC_KEY_INVALIDATED')) {
                localStorage.removeItem(BIOMETRIC_CREDENTIAL_KEY);
                throw new Error('Las huellas del teléfono cambiaron y la clave segura fue invalidada. Inicia sesión con contraseña para volver a vincularla.');
            }
            throw new Error(errMsg || 'Autenticación biométrica cancelada o rechazada.');
        }

        const signature = signRes?.signature;
        if (!signature) {
            this.triggerHaptic('error');
            throw new Error('No se obtuvo firma criptográfica del hardware biométrico.');
        }

        // 3. Enviar firma ECDSA al backend para validación criptográfica y emisión de JWT
        try {
            const response = await api.post('/auth/biometrics/login', {
                userId: cred.userId,
                username: cred.username,
                challengeId,
                signature
            });
            this.triggerHaptic('success');
            return response.data;
        } catch (loginErr) {
            this.triggerHaptic('error');
            if (loginErr?.response?.data?.code === 'BIOMETRIC_V2_REQUIRED') {
                localStorage.removeItem(BIOMETRIC_CREDENTIAL_KEY);
            }
            throw loginErr;
        }
    }

    /**
     * Desbloqueo biométrico offline respaldado por hardware (AndroidKeyStore ECDSA P-256 + BIOMETRIC_STRONG).
     * Solo para desbloquear una sesión activa ya autenticada cuando el servidor PC está apagado o sin red.
     * Genera un reto aleatorio criptográfico local de 32 bytes y exige firma con la llave privada vinculada al usuario.
     */
    async verifyOfflineBiometricUnlock(currentUser) {
        const cred = this.getEnrolledCredential();
        if (!cred || !cred.keyAlias || (!cred.userId && !cred.username)) {
            throw new Error('No hay huella biométrica v2 registrada en este equipo. Ingresa tu PIN o contraseña.');
        }

        if (currentUser?.id && cred.userId && String(cred.userId) !== String(currentUser.id)) {
            throw new Error('La huella registrada pertenece a otro usuario. Ingresa tu PIN o contraseña.');
        }

        if (!this.isNativeHardwareBiometricAvailable()) {
            throw new Error('El desbloqueo biométrico sin conexión requiere AndroidKeyStore (BIOMETRIC_STRONG). Ingresa tu PIN o contraseña.');
        }

        let localNonceHex = '';
        if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
            const bytes = new Uint8Array(32);
            window.crypto.getRandomValues(bytes);
            localNonceHex = Array.from(bytes).map((b) => b.toString(16).padStart(2, '0')).join('');
        } else {
            localNonceHex = `${Date.now().toString(16)}_${Math.random().toString(16).slice(2)}_${Math.random().toString(16).slice(2)}`;
        }
        const localChallenge = `isaac_offline_unlock_v2:${String(cred.userId || cred.username)}:${Date.now()}:${localNonceHex}`;

        let signRes;
        try {
            signRes = await window.Capacitor.Plugins.PosNativeHardware.signBiometricChallenge({
                alias: cred.keyAlias,
                challenge: localChallenge,
                title: 'Desbloquear Caja (Sin Conexión)',
                subtitle: `Coloca tu huella para reanudar como ${currentUser?.name || cred.name || cred.username}`,
                cancelText: 'Usar PIN'
            });
        } catch (nativeErr) {
            this.triggerHaptic('error');
            const errCode = String(nativeErr?.code || '');
            const errMsg = String(nativeErr?.message || '');
            if (errCode.includes('BIOMETRIC_KEY_INVALIDATED') || errMsg.includes('BIOMETRIC_KEY_INVALIDATED')) {
                localStorage.removeItem(BIOMETRIC_CREDENTIAL_KEY);
                throw new Error('Las huellas del teléfono cambiaron y la clave segura fue invalidada. Ingresa tu PIN o contraseña.');
            }
            throw new Error(errMsg || 'Verificación biométrica cancelada o rechazada.');
        }

        const signature = signRes?.signature;
        if (!signature) {
            this.triggerHaptic('error');
            throw new Error('El hardware biométrico no devolvió una firma válida.');
        }

        // Verificación criptográfica local contra la clave pública SPKI almacenada (cuando WebCrypto está disponible)
        const pubKeyForVerify = cred.publicKeySpki || signRes?.publicKeySpki || null;
        if (pubKeyForVerify) {
            const localCheck = await verifyLocalEcdsaP256Signature(pubKeyForVerify, localChallenge, signature);
            if (!localCheck.skipped && !localCheck.verified) {
                this.triggerHaptic('error');
                throw new Error('La firma criptográfica ECDSA biométrica no coincide con la clave registrada. Ingresa tu PIN o contraseña.');
            }
        }

        this.triggerHaptic('success');
        return {
            success: true,
            isOffline: true,
            method: 'BIOMETRIC_STRONG_OFFLINE_ECDSA',
            signature
        };
    }

    /**
     * Firma un reto criptográfico de un solo uso con la clave ECDSA P-256 en AndroidKeyStore
     * para autorización de acciones sensibles por parte del supervisor titular de la sesión.
     */
    async signSupervisorBiometricChallenge(supervisorObj, options = {}) {
        const cred = this.getEnrolledCredential();
        const targetId = supervisorObj?.id;
        if (!cred || !cred.keyAlias || !targetId || String(cred.userId) !== String(targetId)) {
            throw new Error('No hay una huella ECDSA v2 vinculada en este dispositivo para el supervisor seleccionado. Usa tu PIN.');
        }

        if (!this.isNativeHardwareBiometricAvailable()) {
            throw new Error('La autorización biométrica ECDSA v2 requiere la app Android nativa con sensor biométrico fuerte.');
        }

        const challengeRes = await api.post('/auth/biometrics/challenge', {
            userId: cred.userId,
            username: cred.username
        }, { timeout: 5000 });

        const { challengeId, challenge } = challengeRes.data || {};
        if (!challengeId || !challenge) {
            throw new Error('El servidor no pudo emitir un reto criptográfico biométrico.');
        }

        const supervisorName = supervisorObj?.name || supervisorObj?.username || 'Supervisor';
        let signRes;
        try {
            signRes = await window.Capacitor.Plugins.PosNativeHardware.signBiometricChallenge({
                alias: cred.keyAlias,
                challenge,
                title: options.title || 'Autorización de Supervisor',
                subtitle: options.subtitle || `Coloca tu huella para autorizar como ${supervisorName}`,
                cancelText: 'Usar PIN'
            });
        } catch (nativeErr) {
            this.triggerHaptic('error');
            const errCode = String(nativeErr?.code || '');
            const errMsg = String(nativeErr?.message || '');
            if (errCode.includes('BIOMETRIC_KEY_INVALIDATED') || errMsg.includes('BIOMETRIC_KEY_INVALIDATED')) {
                localStorage.removeItem(BIOMETRIC_CREDENTIAL_KEY);
                throw new Error('Las huellas del dispositivo cambiaron y la llave biométrica fue invalidada. Usa tu PIN y vuelve a vincularla.');
            }
            throw new Error(errMsg || 'Verificación biométrica cancelada o rechazada.');
        }

        const signature = signRes?.signature;
        if (!signature) {
            this.triggerHaptic('error');
            throw new Error('No se recibió firma criptográfica válida del hardware biométrico.');
        }

        this.triggerHaptic('success');
        return { challengeId, signature };
    }

    /**
     * Desvincular huella dactilar del usuario en el backend, borrar clave del Keystore y limpiar metadatos.
     */
    async revokeBiometrics() {
        const cred = this.getEnrolledCredential();
        try {
            await api.delete('/auth/biometrics/revoke');
        } catch (err) {
            console.warn('[Biometric] Error revocando en servidor (se limpia localmente):', err?.message);
        }
        try {
            if (cred?.keyAlias && typeof window !== 'undefined' && window.Capacitor?.Plugins?.PosNativeHardware?.deleteBiometricKey) {
                await window.Capacitor.Plugins.PosNativeHardware.deleteBiometricKey({ alias: cred.keyAlias }).catch(() => {});
            }
        } catch (_e) { /* limpieza best-effort */ }
        if (typeof localStorage !== 'undefined') {
            localStorage.removeItem(BIOMETRIC_CREDENTIAL_KEY);
        }
        return { success: true };
    }

    /**
     * Consulta el estado de enrolamiento biométrico v2 del usuario actual en el servidor.
     */
    async getServerStatus() {
        try {
            const { data } = await api.get('/auth/biometrics/status');
            return data;
        } catch {
            return { enrolled: false, version: null, enrolledAt: null, deviceName: null };
        }
    }
}

const biometricService = new BiometricService();
export default biometricService;
