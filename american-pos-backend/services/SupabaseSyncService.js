const axios = require('axios');
const crypto = require('crypto');
const os = require('os');
const path = require('path');
const fs = require('fs');
const net = require('net');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
const SyncOutbox = require('../database/models/SyncOutbox');
const { sequelize } = require('../database/connection');
const { runWithTenantContext, getCurrentTenantContext } = require('../database/tenantContext');
const { readJson, readJsonAsync, getUserSettings, normalizeCompanyId } = require('../utils/helpers');

const OWNER_LOCK_ROW_ID = 'owner_lock';
const OWNER_LOCK_MARKER = 'OWNER_LOCK_V1';
const OWNERSHIP_CACHE_TTL_MS = 10 * 60 * 1000;
const OWNERSHIP_NEGATIVE_CACHE_TTL_MS = 60 * 1000;
const CREDENTIALS_CACHE_TTL_MS = 60 * 1000;

const REQUIRED_CLOUD_TABLES = [
    'cloud_configuracion',
    'cloud_productos',
    'cloud_clientes',
    'cloud_ventas',
    'cloud_cierres_caja',
    'cloud_usuarios',
    'cloud_ventas_moviles',
    'cloud_telemetria_movil'
];

function isPrivateOrLocalHostname(rawHost) {
    const host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return true;
    if (
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        host.endsWith('.local') ||
        host.endsWith('.internal') ||
        host === 'metadata.google.internal'
    ) {
        return true;
    }
    const ipType = net.isIP(host);
    if (ipType === 4) {
        const parts = host.split('.').map(Number);
        if (parts.length !== 4 || parts.some(Number.isNaN)) return true;
        const [a, b] = parts;
        if (a === 10 || a === 127 || a === 0) return true;
        if (a === 169 && b === 254) return true;
        if (a === 172 && b >= 16 && b <= 31) return true;
        if (a === 192 && b === 168) return true;
        if (a === 100 && b >= 64 && b <= 127) return true;
        return false;
    }
    if (ipType === 6) {
        if (host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
            return true;
        }
        return false;
    }
    return false;
}

function validateSupabaseUrl(rawUrl) {
    const clean = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!clean) {
        throw new Error('Debes indicar la URL del proyecto Supabase (ej. https://tu-proyecto.supabase.co).');
    }
    let parsed;
    try {
        parsed = new URL(clean);
    } catch {
        throw new Error('La URL de Supabase no tiene un formato válido.');
    }
    if (parsed.protocol !== 'https:') {
        throw new Error('La URL de Supabase debe usar HTTPS obligatorio.');
    }
    if (parsed.username || parsed.password) {
        throw new Error('La URL de Supabase no debe contener credenciales embebidas.');
    }
    if (isPrivateOrLocalHostname(parsed.hostname)) {
        throw new Error('URL bloqueada por seguridad anti-SSRF: usa un dominio HTTPS público de Supabase.');
    }
    return `${parsed.protocol}//${parsed.host}`;
}

function maskKeyTail(secret) {
    const clean = String(secret || '').trim();
    if (!clean) return '';
    if (clean.length <= 8) return '••••';
    return `${clean.slice(0, 6)}••••${clean.slice(-4)}`;
}

class SupabaseSyncService {
    constructor() {
        this.supabaseUrl = '';
        this.serviceKey = '';
        this.anonKey = '';
        this.branchId = process.env.POS_BRANCH_ID || 'principal';
        this.isSyncing = false;
        this._isConfigSyncing = false;
        this.timer = null;
        this._verifiedOwnershipCache = null;
        this._ownershipNegativeCache = null;
        this._ownershipConflict = null;
        this._ephemeralOwnerFingerprint = '';
        this._lastCredentialsRefreshAt = 0;
        this._batchConsecutiveNetErrors = 0;
        this._processBatchNextRetryAt = 0;
        this.refreshCredentials({ forceReload: true });
    }

    getLocalOwnerFingerprint() {
        const envOverride = String(process.env.CLOUD_OWNER_FINGERPRINT || '').trim();
        if (envOverride) return envOverride;

        if (!this._isIsolatedEnv()) {
            try {
                const SecretVault = require('../config/secretVault');
                const stored = String(SecretVault.getSecret('CLOUD_OWNER_FINGERPRINT') || '').trim();
                if (stored) return stored;

                const companyId = String(process.env.DEFAULT_COMPANY_ID || process.env.COMPANY_ID || '2');
                const seedSecret = String(process.env.SYNC_SECRET_KEY || process.env.JWT_SECRET || crypto.randomBytes(16).toString('hex'));
                const generated = crypto
                    .createHash('sha256')
                    .update(`${os.hostname()}|${companyId}|${seedSecret.slice(0, 16)}`)
                    .digest('hex')
                    .slice(0, 24);
                SecretVault.setSecret('CLOUD_OWNER_FINGERPRINT', generated);
                return generated;
            } catch (_) {
                // Fallback a huella en memoria si el vault no está accesible
            }
        }

        if (!this._ephemeralOwnerFingerprint) {
            const companyId = String(process.env.DEFAULT_COMPANY_ID || process.env.COMPANY_ID || '2');
            const seedSecret = String(process.env.SYNC_SECRET_KEY || process.env.JWT_SECRET || os.hostname());
            this._ephemeralOwnerFingerprint = crypto
                .createHash('sha256')
                .update(`${os.hostname()}|${companyId}|${seedSecret.slice(0, 16)}`)
                .digest('hex')
                .slice(0, 24);
        }
        return this._ephemeralOwnerFingerprint;
    }

    _getLocalBusinessLabel() {
        try {
            const paths = require('../config/paths');
            const settings = readJson(paths.SETTINGS_FILE) || {};
            const companyKey = normalizeCompanyId(process.env.COMPANY_ID || '2');
            const comp = getUserSettings(settings, companyKey) || {};
            const name = String(comp.businessInfo?.name || comp.businessName || '').trim();
            if (name) return name.slice(0, 120);
        } catch (_) {}
        return `Comercio POS (${os.hostname()})`;
    }

    /**
     * Verifica (y opcionalmente reclama) el candado de propiedad del proyecto Supabase (`id = 'owner_lock'` en
     * `cloud_configuracion`, invisible para `anon`/`authenticated` por RLS `USING (id = 'general')`).
     * Impide que dos PCs/comercios distintos escriban o se sobrescriban por error en el mismo proyecto Supabase.
     */
    async verifyProjectOwnership({ supabaseUrl, serviceKey, claimIfMissing = false, forceClaim = false } = {}) {
        const targetUrl = validateSupabaseUrl(supabaseUrl || this.supabaseUrl);
        const targetServiceKey = String(serviceKey || '').trim() || this.serviceKey;
        if (!targetServiceKey) {
            return { ok: false, error: 'Falta Service Role Key para verificar propiedad del proyecto.' };
        }

        const localFp = this.getLocalOwnerFingerprint();
        const localBusiness = this._getLocalBusinessLabel();
        const localHost = String(os.hostname() || 'PC-POS').slice(0, 120);
        const headers = {
            apikey: targetServiceKey,
            Authorization: `Bearer ${targetServiceKey}`,
            'Content-Type': 'application/json'
        };

        let existingRow = null;
        try {
            const res = await axios.get(
                `${targetUrl}/rest/v1/cloud_configuracion?id=eq.${OWNER_LOCK_ROW_ID}&select=id,rif_cedula,nombre_negocio,direccion,modo_moneda,actualizado_el&limit=1`,
                { headers, timeout: 8000, validateStatus: () => true }
            );
            if (res.status === 404 || res.data?.code === 'PGRST205' || res.data?.code === '42P01') {
                this._verifiedOwnershipCache = { key: `${targetUrl}|${localFp}`, verifiedAt: Date.now(), status: 'table_missing' };
                this._ownershipNegativeCache = null;
                return { ok: true, conflict: false, status: 'table_missing', localFingerprintPrefix: localFp.slice(0, 8) };
            }
            if (res.status < 200 || res.status >= 300) {
                return {
                    ok: false,
                    conflict: false,
                    transientError: true,
                    status: 'remote_error',
                    error: res.data?.message || `HTTP ${res.status}`
                };
            }
            existingRow = Array.isArray(res.data) && res.data.length > 0 ? res.data[0] : null;
        } catch (err) {
            return {
                ok: false,
                conflict: false,
                transientError: true,
                status: 'network_error',
                error: err?.message || 'Error de red verificando propiedad del proyecto Supabase'
            };
        }

        const remoteFp = String(existingRow?.rif_cedula || '').trim();
        if (remoteFp && remoteFp === localFp) {
            this._verifiedOwnershipCache = { key: `${targetUrl}|${localFp}`, verifiedAt: Date.now() };
            this._ownershipConflict = null;
            return {
                ok: true,
                conflict: false,
                status: 'owned_by_this_pc',
                ownerBusinessName: existingRow.nombre_negocio || localBusiness,
                ownerHost: existingRow.direccion || localHost,
                ownerFingerprintPrefix: remoteFp.slice(0, 8),
                localFingerprintPrefix: localFp.slice(0, 8),
                lockedAt: existingRow.actualizado_el || null
            };
        }

        if (remoteFp && remoteFp !== localFp && !forceClaim) {
            const ownerBusinessName = String(existingRow?.nombre_negocio || 'Otro comercio').trim();
            const ownerHost = String(existingRow?.direccion || 'otra PC').trim();
            const conflictInfo = {
                ok: false,
                conflict: true,
                code: 'CLOUD_PROJECT_OWNED_BY_ANOTHER_STORE',
                status: 'owned_by_another_store',
                ownerBusinessName,
                ownerHost,
                ownerFingerprintPrefix: remoteFp.slice(0, 8),
                localFingerprintPrefix: localFp.slice(0, 8),
                lockedAt: existingRow?.actualizado_el || null,
                message: `Este proyecto Supabase ya pertenece a otro comercio ("${ownerBusinessName}" en ${ownerHost}). Crea un proyecto Supabase independiente para este cliente para evitar cruzar o sobrescribir datos.`
            };
            if (targetUrl === this.supabaseUrl) {
                this._ownershipConflict = conflictInfo;
                this._verifiedOwnershipCache = null;
            }
            return conflictInfo;
        }

        if (claimIfMissing || forceClaim) {
            const lockPayload = {
                id: OWNER_LOCK_ROW_ID,
                tasa_cambio: 1.0,
                nombre_negocio: localBusiness,
                rif_cedula: localFp,
                direccion: localHost,
                modo_moneda: OWNER_LOCK_MARKER,
                iva_porcentaje: 0,
                igtf_porcentaje: 0,
                actualizado_el: new Date().toISOString()
            };
            const writeRes = await axios.post(
                `${targetUrl}/rest/v1/cloud_configuracion`,
                [lockPayload],
                {
                    headers: { ...headers, Prefer: 'resolution=merge-duplicates' },
                    timeout: 8000,
                    validateStatus: () => true
                }
            );
            if (writeRes.status < 200 || writeRes.status >= 300) {
                return {
                    ok: false,
                    conflict: false,
                    transientError: true,
                    status: 'claim_failed',
                    error: writeRes.data?.message || `HTTP ${writeRes.status}`
                };
            }
            this._verifiedOwnershipCache = { key: `${targetUrl}|${localFp}`, verifiedAt: Date.now() };
            this._ownershipConflict = null;
            return {
                ok: true,
                conflict: false,
                status: forceClaim ? 'ownership_transferred' : 'claimed',
                ownerBusinessName: localBusiness,
                ownerHost: localHost,
                ownerFingerprintPrefix: localFp.slice(0, 8),
                localFingerprintPrefix: localFp.slice(0, 8)
            };
        }

        return {
            ok: true,
            conflict: false,
            status: 'unclaimed',
            localFingerprintPrefix: localFp.slice(0, 8)
        };
    }

    async _ensureOwnershipForSync() {
        if (!this.supabaseUrl || !this.serviceKey) return false;
        const localFp = this.getLocalOwnerFingerprint();
        const cacheKey = `${this.supabaseUrl}|${localFp}`;
        const now = Date.now();
        if (
            this._verifiedOwnershipCache &&
            this._verifiedOwnershipCache.key === cacheKey &&
            (now - this._verifiedOwnershipCache.verifiedAt) < OWNERSHIP_CACHE_TTL_MS
        ) {
            return true;
        }
        // Caché negativa de 60s para evitar ráfagas de 3 GET/15s cuando Supabase está caído o en conflicto
        if (
            this._ownershipNegativeCache &&
            this._ownershipNegativeCache.key === cacheKey &&
            (now - this._ownershipNegativeCache.failedAt) < OWNERSHIP_NEGATIVE_CACHE_TTL_MS
        ) {
            return false;
        }

        const check = await this.verifyProjectOwnership({
            supabaseUrl: this.supabaseUrl,
            serviceKey: this.serviceKey,
            claimIfMissing: true,
            forceClaim: false
        });
        if (check.conflict) {
            this._ownershipNegativeCache = { key: cacheKey, failedAt: Date.now(), conflict: true };
            console.error(`[SUPABASE OWNERSHIP LOCK] 🛑 Sincronización bloqueada: ${check.message}`);
            return false;
        }
        if (!check.ok) {
            this._ownershipNegativeCache = { key: cacheKey, failedAt: Date.now(), conflict: false };
            return false;
        }
        this._ownershipNegativeCache = null;
        return true;
    }

    refreshCredentials(options = {}) {
        const forceReload = Boolean(options.forceReload);
        const isIsolated = this._isIsolatedEnv();
        if (isIsolated && !forceReload) {
            if (!this.supabaseUrl) this.supabaseUrl = '';
            if (!this.serviceKey) this.serviceKey = '';
            if (!this.anonKey) this.anonKey = '';
            return;
        }

        const now = Date.now();
        if (!forceReload && this._lastCredentialsRefreshAt > 0 && (now - this._lastCredentialsRefreshAt) < CREDENTIALS_CACHE_TTL_MS) {
            return;
        }

        if (forceReload) {
            this.supabaseUrl = '';
            this.serviceKey = '';
            this.anonKey = '';
            this.branchId = 'principal';
            this._verifiedOwnershipCache = null;
            this._ownershipNegativeCache = null;
            this._processBatchNextRetryAt = 0;
            this._batchConsecutiveNetErrors = 0;
        }

        try {
            const SecretVault = require('../config/secretVault');
            const vaultUrl = SecretVault.getSecret('SUPABASE_URL') || '';
            const vaultService = SecretVault.getSecret('SUPABASE_SERVICE_KEY') || SecretVault.getSecret('SUPABASE_KEY') || '';
            const vaultAnon = SecretVault.getSecret('SUPABASE_ANON_KEY') || '';
            const vaultBranch = SecretVault.getSecret('POS_BRANCH_ID') || '';

            if (!this.supabaseUrl && vaultUrl) this.supabaseUrl = vaultUrl;
            if (!this.serviceKey && vaultService) this.serviceKey = vaultService;
            if (!this.anonKey && vaultAnon) this.anonKey = vaultAnon;
            if (vaultBranch) this.branchId = vaultBranch;
        } catch (_) {}

        if (!this.supabaseUrl && process.env.SUPABASE_URL) {
            this.supabaseUrl = process.env.SUPABASE_URL;
        }
        if (!this.serviceKey && (process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY)) {
            this.serviceKey = process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_KEY;
        }
        if (!this.anonKey && process.env.SUPABASE_ANON_KEY) {
            this.anonKey = process.env.SUPABASE_ANON_KEY;
        }
        if (process.env.POS_BRANCH_ID && (!this.branchId || this.branchId === 'principal')) {
            this.branchId = process.env.POS_BRANCH_ID;
        }

        if (!isIsolated && (!this.supabaseUrl || !this.serviceKey || !this.anonKey)) {
            try {
                const envPaths = [
                    path.join(process.env.USER_DATA_PATH || '', '.env'),
                    path.join(process.env.APPDATA || '', 'isaac-pos', '.env'),
                    path.join(__dirname, '..', '.env')
                ];
                for (const p of envPaths) {
                    if (p && fs.existsSync(p)) {
                        const content = fs.readFileSync(p, 'utf8');
                        if (!this.supabaseUrl) {
                            const urlMatch = content.match(/^SUPABASE_URL=([^\r\n]+)/m);
                            if (urlMatch && urlMatch[1]?.trim()) {
                                this.supabaseUrl = urlMatch[1].trim().replace(/^["']|["']$/g, '');
                                process.env.SUPABASE_URL = this.supabaseUrl;
                            }
                        }
                        if (!this.serviceKey) {
                            const keyMatch = content.match(/^(?:SUPABASE_SERVICE_KEY|SUPABASE_KEY)=([^\r\n]+)/m);
                            if (keyMatch && keyMatch[1]?.trim()) {
                                this.serviceKey = keyMatch[1].trim().replace(/^["']|["']$/g, '');
                                process.env.SUPABASE_SERVICE_KEY = this.serviceKey;
                            }
                        }
                        if (!this.anonKey) {
                            const anonMatch = content.match(/^SUPABASE_ANON_KEY=([^\r\n]+)/m);
                            if (anonMatch && anonMatch[1]?.trim()) {
                                this.anonKey = anonMatch[1].trim().replace(/^["']|["']$/g, '');
                                process.env.SUPABASE_ANON_KEY = this.anonKey;
                            }
                        }
                    }
                }
            } catch (_) {}
        }

        this.supabaseUrl = String(this.supabaseUrl || '').trim().replace(/\/+$/, '');
        this.serviceKey = String(this.serviceKey || '').trim();
        this.anonKey = String(this.anonKey || '').trim();
        this.branchId = String(this.branchId || 'principal').trim() || 'principal';
        this._lastCredentialsRefreshAt = Date.now();
    }

    getPublicClientConfig() {
        this.refreshCredentials();
        const configured = Boolean(this.supabaseUrl && this.anonKey);
        return {
            configured,
            supabaseUrl: configured ? this.supabaseUrl : '',
            anonKey: configured ? this.anonKey : '',
            branchId: this.branchId || 'principal'
        };
    }

    getAdminConfig() {
        this.refreshCredentials();
        const hasUrl = Boolean(this.supabaseUrl);
        const hasServiceKey = Boolean(this.serviceKey);
        const hasAnonKey = Boolean(this.anonKey);
        return {
            configured: Boolean(hasUrl && hasServiceKey),
            clientRealtimeConfigured: Boolean(hasUrl && hasAnonKey),
            supabaseUrl: this.supabaseUrl || '',
            anonKey: this.anonKey || '',
            hasAnonKey,
            hasServiceKey,
            serviceKeyMasked: hasServiceKey ? maskKeyTail(this.serviceKey) : '',
            branchId: this.branchId || 'principal',
            isSyncing: Boolean(this.isSyncing),
            ownerFingerprintPrefix: this.getLocalOwnerFingerprint().slice(0, 8),
            ownershipConflict: this._ownershipConflict || null
        };
    }

    saveClientConfig({ supabaseUrl, anonKey, serviceKey, branchId } = {}) {
        const SecretVault = require('../config/secretVault');
        const normalizedUrl = validateSupabaseUrl(supabaseUrl);
        const cleanAnon = String(anonKey || '').trim();
        const cleanService = String(serviceKey || '').trim();
        const cleanBranch = String(branchId || 'principal').trim().replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 64) || 'principal';

        this.refreshCredentials();
        const finalServiceKey = cleanService || this.serviceKey;
        if (!finalServiceKey) {
            throw new Error('Debes ingresar la Service Role Key de tu proyecto Supabase.');
        }

        SecretVault.setSecret('SUPABASE_URL', normalizedUrl);
        SecretVault.setSecret('SUPABASE_SERVICE_KEY', finalServiceKey);
        SecretVault.setSecret('SUPABASE_KEY', null);
        SecretVault.setSecret('SUPABASE_ANON_KEY', cleanAnon || null);
        SecretVault.setSecret('POS_BRANCH_ID', cleanBranch);

        this.supabaseUrl = normalizedUrl;
        this.serviceKey = finalServiceKey;
        this.anonKey = cleanAnon;
        this.branchId = cleanBranch;
        this._lastConfigSignature = null;
        this._configNextRetryAt = 0;
        this._verifiedOwnershipCache = null;
        this._ownershipConflict = null;

        return {
            admin: this.getAdminConfig(),
            client: this.getPublicClientConfig()
        };
    }

    clearClientConfig() {
        const SecretVault = require('../config/secretVault');
        SecretVault.setSecret('SUPABASE_URL', null);
        SecretVault.setSecret('SUPABASE_SERVICE_KEY', null);
        SecretVault.setSecret('SUPABASE_KEY', null);
        SecretVault.setSecret('SUPABASE_ANON_KEY', null);
        SecretVault.setSecret('POS_BRANCH_ID', null);

        this.supabaseUrl = '';
        this.serviceKey = '';
        this.anonKey = '';
        this.branchId = 'principal';
        this._lastConfigSignature = null;
        this._configNextRetryAt = 0;
        this._verifiedOwnershipCache = null;
        this._ownershipConflict = null;

        return {
            admin: this.getAdminConfig(),
            client: this.getPublicClientConfig()
        };
    }

    async testConnection({ supabaseUrl, serviceKey, anonKey } = {}) {
        this.refreshCredentials();
        const normalizedUrl = validateSupabaseUrl(supabaseUrl || this.supabaseUrl);
        const targetServiceKey = String(serviceKey || '').trim() || this.serviceKey;
        const targetAnonKey = String(anonKey || '').trim() || this.anonKey;

        if (!targetServiceKey) {
            throw new Error('Debes proporcionar la Service Role Key para validar el proyecto Supabase.');
        }

        const authHeaders = {
            apikey: targetServiceKey,
            Authorization: `Bearer ${targetServiceKey}`
        };

        const tables = [];
        for (const table of REQUIRED_CLOUD_TABLES) {
            try {
                const res = await axios.get(`${normalizedUrl}/rest/v1/${table}?select=id&limit=1`, {
                    headers: authHeaders,
                    timeout: 8000,
                    validateStatus: () => true
                });
                const ok = res.status >= 200 && res.status < 300;
                tables.push({
                    name: table,
                    ok,
                    status: res.status,
                    error: ok ? null : (res.data?.message || res.data?.hint || `HTTP ${res.status}`)
                });
            } catch (err) {
                tables.push({
                    name: table,
                    ok: false,
                    status: 0,
                    error: err?.message || 'Error de red'
                });
            }
        }

        let bucketOk = false;
        let bucketError = null;
        try {
            const bucketRes = await axios.get(`${normalizedUrl}/storage/v1/bucket/product-images`, {
                headers: authHeaders,
                timeout: 8000,
                validateStatus: () => true
            });
            bucketOk = bucketRes.status >= 200 && bucketRes.status < 300;
            if (!bucketOk) {
                bucketError = bucketRes.data?.message || `HTTP ${bucketRes.status}`;
            }
        } catch (err) {
            bucketError = err?.message || 'Error consultando Storage';
        }

        let anonCheck = { tested: false, ok: false, error: null };
        if (targetAnonKey) {
            anonCheck.tested = true;
            try {
                const anonRes = await axios.get(`${normalizedUrl}/rest/v1/cloud_configuracion?id=eq.general&select=id&limit=1`, {
                    headers: {
                        apikey: targetAnonKey,
                        Authorization: `Bearer ${targetAnonKey}`
                    },
                    timeout: 8000,
                    validateStatus: () => true
                });
                anonCheck.ok = anonRes.status >= 200 && anonRes.status < 300;
                if (!anonCheck.ok) {
                    anonCheck.error = anonRes.data?.message || `HTTP ${anonRes.status}`;
                }
            } catch (err) {
                anonCheck.error = err?.message || 'Error probando Anon Key';
            }
        }

        let extendedProductsSchemaOk = false;
        let extendedProductsSchemaError = null;
        try {
            const colRes = await axios.get(`${normalizedUrl}/rest/v1/cloud_productos?select=id,company_id,imagen_url&limit=1`, {
                headers: authHeaders,
                timeout: 8000,
                validateStatus: () => true
            });
            extendedProductsSchemaOk = colRes.status >= 200 && colRes.status < 300;
            if (!extendedProductsSchemaOk) {
                extendedProductsSchemaError = colRes.data?.message || `HTTP ${colRes.status}`;
            }
        } catch (err) {
            extendedProductsSchemaError = err?.message || 'Error verificando columnas v2 en cloud_productos';
        }

        let authFunctionOk = false;
        let authFunctionStatus = 0;
        let authFunctionError = null;
        try {
            const fnRes = await axios.options(`${normalizedUrl}/functions/v1/pos-cloud-auth`, {
                headers: targetAnonKey ? { apikey: targetAnonKey } : authHeaders,
                timeout: 8000,
                validateStatus: () => true
            });
            authFunctionStatus = fnRes.status;
            // 200/204/400/405 confirman despliegue activo; 404 indica función no desplegada
            authFunctionOk = fnRes.status !== 404 && fnRes.status >= 200 && fnRes.status < 500;
            if (!authFunctionOk) {
                authFunctionError = fnRes.data?.message || `HTTP ${fnRes.status}`;
            }
        } catch (err) {
            authFunctionError = err?.message || 'Error consultando Edge Function pos-cloud-auth';
        }

        const ownership = await this.verifyProjectOwnership({
            supabaseUrl: normalizedUrl,
            serviceKey: targetServiceKey,
            claimIfMissing: false,
            forceClaim: false
        });

        const allTablesOk = tables.every((t) => t.ok);
        const cloudV2Ready = allTablesOk && extendedProductsSchemaOk && authFunctionOk;
        const ownershipBlocked = Boolean(ownership?.conflict);
        const ok = !ownershipBlocked && cloudV2Ready && bucketOk && (!anonCheck.tested || anonCheck.ok);

        return {
            ok,
            cloudV2Ready,
            supabaseUrl: normalizedUrl,
            tables,
            extendedProductsSchema: { ok: extendedProductsSchemaOk, error: extendedProductsSchemaError },
            authFunction: { name: 'pos-cloud-auth', ok: authFunctionOk, status: authFunctionStatus, error: authFunctionError },
            bucket: { name: 'product-images', ok: bucketOk, error: bucketError },
            anonCheck,
            ownership,
            ...(ownershipBlocked ? { code: ownership.code, error: ownership.message, ownershipConflict: ownership } : {}),
            missingTables: tables.filter((t) => !t.ok).map((t) => t.name)
        };
    }

    getSchemaSql() {
        const sqlPath = path.join(__dirname, '..', 'migrations', 'supabase_client_cloud_schema.sql');
        return fs.readFileSync(sqlPath, 'utf8');
    }

    _isIsolatedEnv() {
        return (
            process.env.ISAAC_TEST_ISOLATED === '1' ||
            process.env.NODE_ENV === 'test' ||
            process.env.DISABLE_BACKGROUND_WORKERS === 'true'
        );
    }

    _isRealCloudTargetInIsolatedEnv() {
        if (!this._isIsolatedEnv()) return false;
        if (!this.supabaseUrl || !this.serviceKey) return true;
        return Boolean(process.env.SUPABASE_URL && this.supabaseUrl === process.env.SUPABASE_URL);
    }

    /**
     * Registra un cambio en la bandeja de salida (Outbox).
     * Puede ejecutarse dentro de la misma transacción de Sequelize.
     */
    async queueEvent(entityName, entityId, operation, payload, transaction = null) {
        try {
            const tenantCtx = typeof getCurrentTenantContext === 'function' ? getCurrentTenantContext() : null;
            const resolvedCompanyId = String(
                payload?.company_id ||
                payload?.companyId ||
                tenantCtx?.companyId ||
                process.env.DEFAULT_COMPANY_ID ||
                '2'
            ).slice(0, 64);

            const recordPayload = {
                entity_name: entityName,
                entity_id: String(entityId),
                operation: operation || 'INSERT',
                payload: payload,
                company_id: resolvedCompanyId,
                status: 'PENDING'
            };

            if (transaction) {
                // Evitar savepoints/queries reales cuando se inyecta una transacción simulada sin conexión PG real
                if (!transaction.connection || typeof transaction.commit !== 'function') {
                    return null;
                }
                // Usar SAVEPOINT (transacción anidada) para que un error en sync_outbox nunca aborte la TX financiera en PostgreSQL
                return await sequelize.transaction({ transaction }, async (savepointTx) => {
                    return await SyncOutbox.create(recordPayload, { transaction: savepointTx });
                });
            }

            return await SyncOutbox.create(recordPayload);
        } catch (error) {
            console.error('[OUTBOX QUEUE ERROR]:', error.message);
            // No bloqueamos la venta local si falla la cola, pero lo registramos
        }
    }

    /**
     * Mapea el nombre de entidad interna a la tabla correspondiente en Supabase
     */
    _getCloudTable(entityName) {
        switch (entityName.toLowerCase()) {
            case 'ventas':
            case 'sale':
            case 'sales':
                return 'cloud_ventas';
            case 'productos':
            case 'product':
            case 'products':
                return 'cloud_productos';
            case 'clientes':
            case 'customer':
            case 'customers':
                return 'cloud_clientes';
            case 'cierres':
            case 'cashshift':
            case 'cashshifts':
                return 'cloud_cierres_caja';
            case 'usuarios':
            case 'usuario':
            case 'users':
            case 'user':
                return 'cloud_usuarios';
            default:
                return null;
        }
    }

    /**
     * Procesa lotes de registros pendientes (drenado acotado de hasta maxBatchesPerTick × limit)
     * con rescate seguro por locked_at y cortocircuito ante caída de red.
     */
    async processBatch(limit = 100, { maxBatchesPerTick = 5 } = {}) {
        if (!this._isIsolatedEnv()) {
            this.refreshCredentials();
        }
        if (this._isRealCloudTargetInIsolatedEnv()) {
            return { success: false, skipped: true, message: 'Desactivado en entorno aislado/test' };
        }
        if (!this.serviceKey || !this.supabaseUrl) {
            return { success: false, message: 'Faltan credenciales de Supabase en el .env' };
        }
        if (this._processBatchNextRetryAt && Date.now() < this._processBatchNextRetryAt) {
            return { success: false, skipped: true, message: 'Esperando backoff de red Supabase' };
        }

        if (this.isSyncing) return { success: false, message: 'Sincronización en curso' };
        const ownershipOk = await this._ensureOwnershipForSync();
        if (!ownershipOk) {
            return {
                success: false,
                blocked: true,
                code: this._ownershipConflict?.code || 'CLOUD_OWNERSHIP_CHECK_FAILED',
                message: this._ownershipConflict?.message || 'No se pudo verificar propiedad exclusiva del proyecto Supabase.'
            };
        }
        this.isSyncing = true;

        const NETWORK_ERR_CODES = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'EAI_AGAIN', 'ERR_NETWORK']);
        const isTransientNetworkErr = (err) => {
            if (!err) return false;
            const status = Number(err?.response?.status || 0);
            if (err.code && NETWORK_ERR_CODES.has(String(err.code))) return true;
            if (err.isAxiosError && !err.response) return true;
            return status === 408 || status === 429 || status >= 500;
        };

        return await runWithTenantContext({ companyId: '', userId: 'system-supabase-sync', isSuperAdmin: true }, async () => {
            let totalProcessed = 0;
            let hitTransientNetworkError = false;
            const maxLoops = Math.max(1, Math.min(10, Number(maxBatchesPerTick) || 1));

            try {
                for (let loopIdx = 0; loopIdx < maxLoops; loopIdx++) {
                    let pending = [];
                    const t = await sequelize.transaction();
                    try {
                        // PostgreSQL 16: Selección atómica no bloqueante con SKIP LOCKED
                        // Rescate seguro basado en locked_at (y fallback a created_at en filas legadas sin locked_at)
                        const [rows] = await sequelize.query(`
                            SELECT id, entity_name, entity_id, operation, payload, retry_count, created_at
                            FROM sync_outbox
                            WHERE status = 'PENDING'
                               OR (status = 'PROCESSING' AND COALESCE(locked_at, created_at) < NOW() - INTERVAL '5 minutes')
                            ORDER BY created_at ASC, ctid ASC
                            LIMIT :limit
                            FOR UPDATE SKIP LOCKED;
                        `, {
                            replacements: { limit },
                            transaction: t
                        });

                        if (!rows || rows.length === 0) {
                            await t.commit();
                            break;
                        }

                        const processingIds = rows.map(r => r.id);
                        await sequelize.query(`
                            UPDATE sync_outbox
                            SET status = 'PROCESSING',
                                locked_at = NOW()
                            WHERE id IN (:processingIds);
                        `, {
                            replacements: { processingIds },
                            transaction: t
                        });

                        await t.commit();
                        pending = rows;
                    } catch (lockErr) {
                        await t.rollback().catch(() => {});
                        console.error('[SYNC LOCK ERROR]:', lockErr.message);
                        return { success: false, count: totalProcessed, error: lockErr.message };
                    }

                    // Agrupar por tabla de destino; enviar a FAILED/cuarentena entidades desconocidas
                    const grouped = {};
                    const unknownEntityIds = [];
                    for (const item of pending) {
                        const table = this._getCloudTable(item.entity_name);
                        if (!table) {
                            unknownEntityIds.push(item.id);
                            continue;
                        }
                        if (!grouped[table]) grouped[table] = [];
                        grouped[table].push(item);
                    }

                    if (unknownEntityIds.length > 0) {
                        await sequelize.query(`
                            UPDATE sync_outbox
                            SET status = 'FAILED',
                                last_error = 'Entidad sin mapeo de tabla en nube',
                                locked_at = NULL
                            WHERE id IN (:unknownIds);
                        `, { replacements: { unknownIds: unknownEntityIds } }).catch(() => {});
                    }

                    for (const [table, items] of Object.entries(grouped)) {
                        const dedupByEntity = new Map();
                        const orderedWithoutId = [];
                        for (const i of items) {
                            const data = { ...i.payload };
                            if (!data.sucursal_id) data.sucursal_id = this.branchId;
                            if (typeof data.imagen_url === 'string' && data.imagen_url.startsWith('data:image/')) {
                                data.imagen_url = '';
                            }
                            const entityKey = data.id !== undefined && data.id !== null
                                ? String(data.id)
                                : (i.entity_id !== undefined && i.entity_id !== null ? String(i.entity_id) : null);
                            if (entityKey) {
                                dedupByEntity.set(entityKey, { outboxItem: i, payload: data });
                            } else {
                                orderedWithoutId.push({ outboxItem: i, payload: data });
                            }
                        }
                        const uniqueEntries = [...dedupByEntity.values(), ...orderedWithoutId];
                        const payloads = uniqueEntries.map(e => e.payload);
                        const batchIds = items.map(i => i.id);

                        try {
                            await axios.post(
                                `${this.supabaseUrl}/rest/v1/${table}`,
                                payloads,
                                {
                                    headers: {
                                        'apikey': this.serviceKey,
                                        'Authorization': `Bearer ${this.serviceKey}`,
                                        'Content-Type': 'application/json',
                                        'Prefer': 'resolution=merge-duplicates'
                                    },
                                    timeout: 15000
                                }
                            );

                            await sequelize.query(`
                                UPDATE sync_outbox
                                SET status = 'SYNCED',
                                    synced_at = NOW(),
                                    locked_at = NULL,
                                    last_error = NULL
                                WHERE id IN (:syncedIds);
                            `, {
                                replacements: { syncedIds: batchIds }
                            });
                            this._batchConsecutiveNetErrors = 0;
                            this._processBatchNextRetryAt = 0;
                        } catch (tableError) {
                            console.error(`[SYNC ERROR TABLE ${table}]:`, tableError.response?.data || tableError.message);

                            // Cortocircuito inmediato ante fallo de red / 5xx / 429: nunca bloquear 500s con fallback fila-por-fila
                            if (isTransientNetworkErr(tableError)) {
                                hitTransientNetworkError = true;
                                this._batchConsecutiveNetErrors = Math.min(6, (this._batchConsecutiveNetErrors || 0) + 1);
                                const backoffMs = Math.min(300000, 15000 * Math.pow(2, this._batchConsecutiveNetErrors - 1));
                                this._processBatchNextRetryAt = Date.now() + backoffMs;
                                const errMsg = String(tableError.response?.data?.message || tableError.message || 'Error transitorio de red').slice(0, 1000);
                                await sequelize.query(`
                                    UPDATE sync_outbox
                                    SET status = 'PENDING',
                                        locked_at = NULL,
                                        last_error = :errMsg
                                    WHERE id IN (:batchIds);
                                `, { replacements: { batchIds, errMsg } }).catch(() => {});
                                break;
                            }

                            // Solo para errores 4xx de datos: fallback fila por fila con actualización SQL agrupada
                            const outboxIdsByEntity = new Map();
                            for (const i of items) {
                                const k = String(i.payload?.id ?? i.entity_id ?? i.id);
                                if (!outboxIdsByEntity.has(k)) outboxIdsByEntity.set(k, []);
                                outboxIdsByEntity.get(k).push(i);
                            }

                            const singleSyncedIds = [];
                            const singleFailedUpdates = [];
                            let consecutiveSingleNetErrors = 0;
                            const remainingUnhandledIds = [];

                            for (let eIdx = 0; eIdx < uniqueEntries.length; eIdx++) {
                                const entry = uniqueEntries[eIdx];
                                const fItem = entry.outboxItem;
                                const singlePayload = entry.payload;
                                const groupKey = String(fItem.payload?.id ?? fItem.entity_id ?? fItem.id);
                                const matchingItems = outboxIdsByEntity.get(groupKey) || [fItem];

                                if (consecutiveSingleNetErrors >= 2) {
                                    for (const m of matchingItems) remainingUnhandledIds.push(m.id);
                                    continue;
                                }

                                try {
                                    try {
                                        await axios.post(
                                            `${this.supabaseUrl}/rest/v1/${table}`,
                                            [singlePayload],
                                            {
                                                headers: {
                                                    'apikey': this.serviceKey,
                                                    'Authorization': `Bearer ${this.serviceKey}`,
                                                    'Content-Type': 'application/json',
                                                    'Prefer': 'resolution=merge-duplicates'
                                                },
                                                timeout: 8000
                                            }
                                        );
                                    } catch (firstSingleErr) {
                                        const errCode = firstSingleErr?.response?.data?.code || '';
                                        if (table === 'cloud_productos' && errCode === 'PGRST204') {
                                            this._supportsExtendedCloudProducts = false;
                                            const baseProductPayload = this._buildProductCloudPayload(singlePayload, false);
                                            await axios.post(
                                                `${this.supabaseUrl}/rest/v1/${table}`,
                                                [baseProductPayload],
                                                {
                                                    headers: {
                                                        'apikey': this.serviceKey,
                                                        'Authorization': `Bearer ${this.serviceKey}`,
                                                        'Content-Type': 'application/json',
                                                        'Prefer': 'resolution=merge-duplicates'
                                                    },
                                                    timeout: 8000
                                                }
                                            );
                                        } else if (errCode === 'PGRST204') {
                                            const missingCol = this._extractMissingColumnFromPgrst204(firstSingleErr);
                                            if (missingCol && missingCol !== 'id' && Object.prototype.hasOwnProperty.call(singlePayload, missingCol)) {
                                                const fallbackPayload = { ...singlePayload };
                                                delete fallbackPayload[missingCol];
                                                console.warn(`[SYNC SCHEMA FALLBACK] Columna '${missingCol}' ausente en ${table}; reintentando en modo degradado. Ejecuta el SQL v2 en Supabase.`);
                                                await axios.post(
                                                    `${this.supabaseUrl}/rest/v1/${table}`,
                                                    [fallbackPayload],
                                                    {
                                                        headers: {
                                                            'apikey': this.serviceKey,
                                                            'Authorization': `Bearer ${this.serviceKey}`,
                                                            'Content-Type': 'application/json',
                                                            'Prefer': 'resolution=merge-duplicates'
                                                        },
                                                        timeout: 8000
                                                    }
                                                );
                                            } else {
                                                throw firstSingleErr;
                                            }
                                        } else {
                                            throw firstSingleErr;
                                        }
                                    }
                                    consecutiveSingleNetErrors = 0;
                                    for (const m of matchingItems) singleSyncedIds.push(m.id);
                                } catch (singleErr) {
                                    if (isTransientNetworkErr(singleErr)) {
                                        consecutiveSingleNetErrors += 1;
                                        hitTransientNetworkError = true;
                                        for (const m of matchingItems) remainingUnhandledIds.push(m.id);
                                        continue;
                                    }
                                    const errMsg = String(singleErr.response?.data?.message || singleErr.message || 'Error desconocido').slice(0, 1000);
                                    for (const m of matchingItems) {
                                        const newRetry = Number(m.retry_count || 0) + 1;
                                        singleFailedUpdates.push({
                                            id: m.id,
                                            newStatus: newRetry >= 5 ? 'FAILED' : 'PENDING',
                                            newRetry,
                                            errMsg
                                        });
                                    }
                                }
                            }

                            if (singleSyncedIds.length > 0) {
                                if (singleSyncedIds.length <= 5) {
                                    for (const itemId of singleSyncedIds) {
                                        await sequelize.query(`
                                            UPDATE sync_outbox
                                            SET status = 'SYNCED',
                                                synced_at = NOW(),
                                                locked_at = NULL,
                                                last_error = NULL
                                            WHERE id = :itemId;
                                        `, { replacements: { itemId } }).catch(() => {});
                                    }
                                } else {
                                    await sequelize.query(`
                                        UPDATE sync_outbox
                                        SET status = 'SYNCED',
                                            synced_at = NOW(),
                                            locked_at = NULL,
                                            last_error = NULL
                                        WHERE id IN (:syncedIds);
                                    `, { replacements: { syncedIds: singleSyncedIds } }).catch(() => {});
                                }
                            }
                            if (remainingUnhandledIds.length > 0) {
                                await sequelize.query(`
                                    UPDATE sync_outbox
                                    SET status = 'PENDING',
                                        locked_at = NULL
                                    WHERE id IN (:requeueIds);
                                `, { replacements: { requeueIds: remainingUnhandledIds } }).catch(() => {});
                            }
                            for (const failItem of singleFailedUpdates) {
                                await sequelize.query(`
                                    UPDATE sync_outbox
                                    SET status = :newStatus,
                                        retry_count = :newRetry,
                                        locked_at = NULL,
                                        last_error = :errMsg
                                    WHERE id = :itemId;
                                `, {
                                    replacements: {
                                        newStatus: failItem.newStatus,
                                        newRetry: failItem.newRetry,
                                        errMsg: failItem.errMsg,
                                        itemId: failItem.id
                                    }
                                }).catch(() => {});
                            }
                        }
                    }

                    totalProcessed += pending.length;
                    if (hitTransientNetworkError || pending.length < limit) {
                        break;
                    }
                }

                this.isSyncing = false;
                return { success: !hitTransientNetworkError, count: totalProcessed };
            } catch (error) {
                this.isSyncing = false;
                console.error('[SYNC WORKER ERROR]:', error.message);
                return { success: false, count: totalProcessed, error: error.message };
            }
        });
    }

    /**
     * Inicia el proceso en segundo plano periódico
     */
    
    /**
     * Sincroniza la tasa de cambio y datos del negocio a Supabase periódicamente
     */
    async syncConfig(force = false) {
        if (this._isRealCloudTargetInIsolatedEnv()) {
            return;
        }
        if (!this.serviceKey || !this.supabaseUrl) return;
        if (this._isConfigSyncing) return;
        const now = Date.now();
        if (!force && this._configNextRetryAt && now < this._configNextRetryAt) {
            return;
        }
        const ownershipOk = await this._ensureOwnershipForSync();
        if (!ownershipOk) {
            return;
        }
        this._isConfigSyncing = true;
        try {
            const paths = require('../config/paths');
            const settings = (await readJsonAsync(paths.SETTINGS_FILE).catch(() => null)) || {};
            const companyKey = normalizeCompanyId(process.env.COMPANY_ID || '2');
            const comp = getUserSettings(settings, companyKey) || {};
            const rate = Number(comp.exchangeRate) > 0 ? Number(comp.exchangeRate) : 1.0;
            const euroRate = Number(comp.euroRate) > 0 ? Number(comp.euroRate) : 0;
            const binanceRate = Number(comp.binanceRate) > 0 ? Number(comp.binanceRate) : 0;

            const basePayload = {
                id: 'general',
                tasa_cambio: rate,
                ultima_actualizacion_tasa: comp.lastRateSyncAt || new Date().toISOString(),
                nombre_negocio: comp.businessInfo?.name || comp.businessName || 'Comercio POS',
                rif_cedula: comp.businessInfo?.taxId || comp.businessInfo?.rif || '',
                direccion: comp.businessInfo?.address || '',
                modo_moneda: comp.currencyMode || 'BOTH',
                iva_porcentaje: Number(comp.taxConfig?.ivaRate ?? 16.0),
                igtf_porcentaje: Number(comp.taxConfig?.igtfRate ?? 3.0),
                actualizado_el: new Date().toISOString()
            };
            const payload = this._supportsExtendedCloudRates !== false
                ? {
                    ...basePayload,
                    ...(euroRate > 0 ? { tasa_euro: euroRate } : {}),
                    ...(binanceRate > 0 ? { tasa_binance: binanceRate } : {})
                }
                : basePayload;

            const configSignature = JSON.stringify([
                payload.tasa_cambio,
                euroRate,
                binanceRate,
                payload.nombre_negocio,
                payload.rif_cedula,
                payload.direccion,
                payload.modo_moneda,
                payload.iva_porcentaje,
                payload.igtf_porcentaje
            ]);

            // Si no hubo cambios en tasa ni datos del negocio, solo reenviar 1 vez por hora (heartbeat)
            if (!force && this._lastConfigSignature === configSignature && (now - (this._lastConfigSync || 0)) < 3600000) {
                return;
            }

            const postConfig = (bodyObj) => axios.post(
                `${this.supabaseUrl}/rest/v1/cloud_configuracion`,
                [bodyObj],
                {
                    headers: {
                        'apikey': this.serviceKey,
                        'Authorization': `Bearer ${this.serviceKey}`,
                        'Content-Type': 'application/json',
                        'Prefer': 'resolution=merge-duplicates'
                    },
                    timeout: 15000
                }
            );

            try {
                await postConfig(payload);
            } catch (postErr) {
                const errCode = postErr?.response?.data?.code || '';
                const errMsg = String(postErr?.response?.data?.message || postErr?.message || '');
                if (this._supportsExtendedCloudRates !== false && (errCode === 'PGRST204' || /tasa_euro|tasa_binance/i.test(errMsg))) {
                    this._supportsExtendedCloudRates = false;
                    await postConfig(basePayload);
                } else {
                    throw postErr;
                }
            }
            this._lastSyncedRate = rate;
            this._lastConfigSignature = configSignature;
            this._lastConfigSync = Date.now();
            this._configFailureCount = 0;
            this._configNextRetryAt = 0;
            console.log(`[SUPABASE CONFIG SYNC] 💱 Tasa y configuración sincronizadas a la nube: ${rate} Bs/$`);
        } catch (err) {
            this._configFailureCount = (this._configFailureCount || 0) + 1;
            const backoffMs = Math.min(300000, 30000 * (2 ** Math.min(this._configFailureCount - 1, 3)));
            this._configNextRetryAt = Date.now() + backoffMs;
            console.warn(`[SUPABASE CONFIG SYNC] Error sincronizando config (reintento en ${Math.round(backoffMs / 1000)}s): ${err.message}`);
        } finally {
            this._isConfigSyncing = false;
        }
    }

    /**
     * Construye el payload de producto para Supabase (extendido v2 o base v1)
     */
    _buildProductCloudPayload(product, extended = true) {
        const resolvedStock = product.stockQuantity !== undefined && product.stockQuantity !== null
            ? product.stockQuantity
            : (product.stock !== undefined && product.stock !== null ? product.stock : (product.stock_actual || 0));
        const categoryVal = String(product.category || product.categoria || 'General');
        const isServiceVal = Boolean(product.isService) || categoryVal.trim().toLowerCase() === 'servicios';
        const base = {
            id: String(product.id),
            sucursal_id: String(product.sucursal_id || this.branchId || 'principal'),
            codigo_barra: String(product.barcode || product.codigo_barra || ''),
            nombre: String(product.name || product.nombre || ''),
            categoria: categoryVal,
            precio_venta: Number(Number(product.price || product.precio_venta || 0).toFixed(2)),
            stock_actual: isServiceVal ? 0 : (Number(resolvedStock) || 0),
            actualizado_el: new Date().toISOString()
        };
        if (!extended) return base;
        return {
            ...base,
            company_id: String(product.companyId || product.company_id || '2'),
            precio_bs: Number(Number(product.priceBs || product.precio_bs || 0).toFixed(2)),
            stock_minimo: Number(product.minStock || product.stock_minimo || 0) || 0,
            unidades_bulto: Number(product.unitsPerBulk || product.unidades_bulto || 1) || 1,
            precio_bulto: Number(Number(product.bulkPrice || product.precio_bulto || 0).toFixed(2)),
            precio_bulto_bs: Number(Number(product.bulkPriceBs || product.precio_bulto_bs || 0).toFixed(2)),
            unidades_empaque: Number(product.unitsPerMidBulk || product.unidades_empaque || 0) || 0,
            precio_empaque: Number(Number(product.midBulkPrice || product.precio_empaque || 0).toFixed(2)),
            precio_empaque_bs: Number(Number(product.midBulkPriceBs || product.precio_empaque_bs || 0).toFixed(2)),
            impuesto_tipo: String(product.taxStatus || product.impuesto_tipo || 'gravable'),
            es_servicio: isServiceVal,
            venta_por_peso: isServiceVal ? false : Boolean(product.isSoldByWeight || product.venta_por_peso),
            es_fraccionable: isServiceVal ? false : Boolean(product.isFractional || product.es_fraccionable),
            permite_negativo: isServiceVal ? true : Boolean(product.allowNegative || product.permite_negativo),
            unidad_stock: isServiceVal ? 'un' : String(product.stockUnit || product.unidad_stock || 'un'),
            imagen_url: (() => {
                const rawImg = String(product.imageUri || product.imageUrl || product.imagen_url || '');
                return rawImg.startsWith('data:image/') ? '' : rawImg;
            })(),
            estado: String(product.status || product.estado || 'active'),
            ...(product.sku ? { sku: String(product.sku).slice(0, 128) } : {}),
            ...(product.brand ? { marca: String(product.brand).slice(0, 160) } : {}),
            ...(product.location ? { ubicacion: String(product.location).slice(0, 160) } : {}),
            ...(product.specs ? { especificaciones: String(product.specs).slice(0, 1000) } : {})
        };
    }

    /**
     * Construye el payload de usuario para `cloud_usuarios` (solo hashes bcrypt, nunca texto plano)
     */
    async _buildUserCloudPayload(user) {
        const bcrypt = require('bcryptjs');
        const crypto = require('crypto');
        const raw = typeof user?.toJSON === 'function' ? user.toJSON() : { ...user };
        const isBcrypt = (v) => {
            const s = String(v || '');
            return s.startsWith('$2a$') || s.startsWith('$2b$') || s.startsWith('$2y$');
        };

        let passwordHash = null;
        if (raw.password) {
            passwordHash = isBcrypt(raw.password)
                ? String(raw.password)
                : await bcrypt.hash(String(raw.password), 10);
        }

        let supervisorPinHash = null;
        if (raw.supervisorPin) {
            if (isBcrypt(raw.supervisorPin)) {
                supervisorPinHash = String(raw.supervisorPin);
            } else {
                const cleanPin = String(raw.supervisorPin).trim();
                const isSha256 = cleanPin.length === 64 && /^[a-f0-9]{64}$/i.test(cleanPin);
                const shaPin = isSha256 ? cleanPin : crypto.createHash('sha256').update(cleanPin).digest('hex');
                supervisorPinHash = await bcrypt.hash(shaPin, 10);
            }
        }

        let parsedPermissions = raw.permissions || {};
        if (typeof parsedPermissions === 'string') {
            try { parsedPermissions = JSON.parse(parsedPermissions); } catch (_) { parsedPermissions = {}; }
        }

        const effectiveCompanyId =
            raw.companyId && !['default', 'admin', raw.id].includes(String(raw.companyId))
                ? String(raw.companyId)
                : '2';

        return {
            id: String(raw.id),
            company_id: effectiveCompanyId,
            sucursal_id: this.branchId || 'principal',
            active_branch_id: raw.activeBranchId ? String(raw.activeBranchId) : null,
            username: String(raw.username || raw.email || raw.id).trim().toLowerCase(),
            email: String(raw.email || '').trim().toLowerCase(),
            name: String(raw.name || raw.username || 'Usuario').trim(),
            role: String(raw.role || 'cashier').trim(),
            status: String(raw.status || 'active').trim().toLowerCase(),
            permissions: parsedPermissions && typeof parsedPermissions === 'object' ? parsedPermissions : {},
            password_hash: passwordHash,
            supervisor_pin_hash: supervisorPinHash,
            actualizado_el: new Date().toISOString()
        };
    }

    async _upsertChunks(table, rows, { fallbackMapper = null, chunkSize = 200 } = {}) {
        if (!Array.isArray(rows) || rows.length === 0) return { synced: 0, skipped: false };
        let synced = 0;
        let useFallback = false;
        const headers = {
            apikey: this.serviceKey,
            Authorization: `Bearer ${this.serviceKey}`,
            'Content-Type': 'application/json',
            Prefer: 'resolution=merge-duplicates'
        };

        for (let i = 0; i < rows.length; i += chunkSize) {
            const slice = rows.slice(i, i + chunkSize);
            const payload = useFallback && fallbackMapper ? slice.map(fallbackMapper) : slice;
            try {
                await axios.post(`${this.supabaseUrl}/rest/v1/${table}`, payload, {
                    headers,
                    timeout: 20000
                });
                synced += slice.length;
            } catch (err) {
                const code = err?.response?.data?.code || '';
                const status = err?.response?.status || 0;
                // Si el esquema remoto es v1 sin columnas extendidas, reintentar automáticamente con payload base
                if (!useFallback && fallbackMapper && (code === 'PGRST204' || status === 400)) {
                    useFallback = true;
                    const basePayload = slice.map(fallbackMapper);
                    await axios.post(`${this.supabaseUrl}/rest/v1/${table}`, basePayload, {
                        headers,
                        timeout: 20000
                    });
                    synced += slice.length;
                } else {
                    throw err;
                }
            }
        }
        return { synced, skipped: false, usedFallbackSchema: useFallback };
    }

    /**
     * Encola la sincronización de un producto creado o actualizado
     */
    async queueProduct(product) {
        if (!product) return;
        try {
            const payload = this._buildProductCloudPayload(product, this._supportsExtendedCloudProducts !== false);
            await this.queueEvent('products', product.id, 'UPSERT', payload);
        } catch (err) {
            console.warn('[OUTBOX PRODUCT ERROR]:', err.message);
        }
    }

    /**
     * Encola la sincronización de un usuario (crear, editar, cambiar clave/PIN o desactivar)
     */
    async queueUser(user) {
        if (!user || !user.id) return;
        try {
            const payload = await this._buildUserCloudPayload(user);
            await this.queueEvent('users', user.id, 'UPSERT', payload);
            if (payload.status !== 'active' && !this._isRealCloudTargetInIsolatedEnv() && this.supabaseUrl && this.serviceKey) {
                this._revokeCloudAuthUserIfNeeded(payload.id).catch(() => {});
            }
        } catch (err) {
            console.warn('[OUTBOX USER ERROR]:', err.message);
        }
    }

    async _revokeCloudAuthUserIfNeeded(posUserId) {
        if (!posUserId || !this.supabaseUrl || !this.serviceKey) return;
        const headers = {
            apikey: this.serviceKey,
            Authorization: `Bearer ${this.serviceKey}`,
            'Content-Type': 'application/json'
        };
        const lookupRes = await axios.get(
            `${this.supabaseUrl}/rest/v1/cloud_usuarios?id=eq.${encodeURIComponent(String(posUserId))}&select=id,auth_user_id,role,username,company_id&limit=1`,
            { headers, timeout: 8000, validateStatus: () => true }
        );
        const row = Array.isArray(lookupRes.data) ? lookupRes.data[0] : null;
        if (row?.auth_user_id) {
            await axios.put(
                `${this.supabaseUrl}/auth/v1/admin/users/${encodeURIComponent(String(row.auth_user_id))}`,
                {
                    app_metadata: {
                        pos_active: false,
                        pos_user_id: String(row.id),
                        pos_username: String(row.username || ''),
                        pos_role: String(row.role || 'cashier'),
                        pos_company_id: String(row.company_id || '2')
                    }
                },
                { headers, timeout: 8000, validateStatus: () => true }
            );
        }
    }

    /**
     * Volcado completo e idempotente de catálogo, clientes, ventas recientes, cierres y usuarios a Supabase Cloud
     * para garantizar autonomía 24/7 en terminales móviles incluso con la PC apagada.
     */
    async syncFullSnapshot({ force = false, includeSalesDays = 30 } = {}) {
        if (!this._isIsolatedEnv()) {
            this.refreshCredentials();
        }
        if (this._isRealCloudTargetInIsolatedEnv()) {
            return { success: false, skipped: true, reason: 'isolated_env' };
        }
        if (!this.supabaseUrl || !this.serviceKey) {
            return { success: false, skipped: true, reason: 'not_configured' };
        }
        const ownershipOk = await this._ensureOwnershipForSync();
        if (!ownershipOk) {
            return {
                success: false,
                blocked: true,
                code: this._ownershipConflict?.code || 'CLOUD_OWNERSHIP_CHECK_FAILED',
                error: this._ownershipConflict?.message || 'Proyecto Supabase bloqueado por pertenecer a otro comercio.'
            };
        }
        if (this._fullSyncInFlight) {
            return this._fullSyncInFlight;
        }

        const paths = require('../config/paths');
        const metaFile = path.join(path.dirname(paths.SETTINGS_FILE), 'cloud_full_sync_meta.json');
        const FULL_SYNC_COOLDOWN_MS = 6 * 60 * 60 * 1000;
        if (!force) {
            try {
                const rawMeta = await fs.promises.readFile(metaFile, 'utf8').catch(() => null);
                if (rawMeta) {
                    const meta = JSON.parse(rawMeta);
                    if (meta?.lastFullSyncAt && (Date.now() - Number(meta.lastFullSyncAt)) < FULL_SYNC_COOLDOWN_MS) {
                        return { success: true, skipped: true, reason: 'cooldown', lastFullSyncAt: meta.lastFullSyncAt };
                    }
                }
            } catch (_) {}
        }

        this._fullSyncInFlight = runWithTenantContext({ companyId: '', userId: 'system-supabase-full-sync', isSuperAdmin: true }, async () => {
            const { Op } = require('sequelize');
            const { Product, Customer, Sale, SaleItem, CashShift, User } = require('../database/models');
            const companyKey = normalizeCompanyId(process.env.COMPANY_ID || '2');
            const companyCond = (companyKey === '2' || companyKey === 'default')
                ? { [Op.or]: [{ companyId: '2' }, { companyId: 'default' }, { companyId: null }] }
                : { companyId: companyKey };

            const summary = {
                config: false,
                products: 0,
                customers: 0,
                sales: 0,
                cashShifts: 0,
                users: 0,
                warnings: []
            };

            try {
                await this.syncConfig(true);
                summary.config = true;
            } catch (e) {
                summary.warnings.push(`config: ${e.message}`);
            }

            // 1. Productos completos paginados (evita cargar 20k productos ni columnas pesadas como embedding en RAM)
            try {
                const SNAPSHOT_PAGE = 500;
                const prodAttributes = [
                    'id', 'companyId', 'barcode', 'name', 'category', 'price', 'priceBs', 'stockQuantity', 'stock',
                    'minStock', 'unitsPerBulk', 'bulkPrice', 'bulkPriceBs', 'unitsPerMidBulk', 'midBulkPrice', 'midBulkPriceBs',
                    'taxStatus', 'isSoldByWeight', 'isFractional', 'allowNegative', 'stockUnit', 'imageUri', 'status',
                    'sku', 'brand', 'location', 'specs'
                ];
                let prodOffset = 0;
                let prodSyncedTotal = 0;
                while (true) {
                    const pageRows = await Product.findAll({
                        where: { ...companyCond, status: 'active' },
                        attributes: prodAttributes,
                        order: [['id', 'ASC']],
                        limit: SNAPSHOT_PAGE,
                        offset: prodOffset,
                        raw: true
                    });
                    if (!pageRows || pageRows.length === 0) break;
                    const prodPayloads = pageRows.map((p) => this._buildProductCloudPayload(p, true));
                    const prodRes = await this._upsertChunks('cloud_productos', prodPayloads, {
                        fallbackMapper: (row) => this._buildProductCloudPayload(row, false),
                        chunkSize: 200
                    });
                    if (prodRes.usedFallbackSchema) {
                        this._supportsExtendedCloudProducts = false;
                    }
                    prodSyncedTotal += prodRes.synced;
                    if (pageRows.length < SNAPSHOT_PAGE) break;
                    prodOffset += SNAPSHOT_PAGE;
                }
                summary.products = prodSyncedTotal;
            } catch (e) {
                summary.warnings.push(`products: ${e?.response?.data?.message || e.message}`);
            }

            // 2. Clientes activos paginados con proyección explícita
            try {
                const SNAPSHOT_PAGE = 500;
                let custOffset = 0;
                let custSyncedTotal = 0;
                while (true) {
                    const pageCustomers = await Customer.findAll({
                        where: { ...companyCond, isActive: { [Op.ne]: false } },
                        attributes: ['id', 'companyId', 'name', 'idDocument', 'phone', 'address', 'creditLimit', 'creditBalance'],
                        order: [['id', 'ASC']],
                        limit: SNAPSHOT_PAGE,
                        offset: custOffset,
                        raw: true
                    });
                    if (!pageCustomers || pageCustomers.length === 0) break;
                    const custPayloads = pageCustomers.map((c) => ({
                        id: String(c.id),
                        company_id: String(c.companyId || companyKey || '2'),
                        sucursal_id: this.branchId || 'principal',
                        nombre: String(c.name || ''),
                        identificacion: String(c.idDocument || '').substring(0, 50),
                        telefono: String(c.phone || '').substring(0, 50),
                        direccion: String(c.address || ''),
                        limite_credito: Number(Number(c.creditLimit || 0).toFixed(2)),
                        saldo_pendiente: Number(Number(c.creditBalance || 0).toFixed(2)),
                        actualizado_el: new Date().toISOString()
                    }));
                    const custRes = await this._upsertChunks('cloud_clientes', custPayloads, {
                        fallbackMapper: (row) => {
                            const { sucursal_id: _s, company_id: _c, ...base } = row;
                            return base;
                        },
                        chunkSize: 200
                    });
                    custSyncedTotal += custRes.synced;
                    if (pageCustomers.length < SNAPSHOT_PAGE) break;
                    custOffset += SNAPSHOT_PAGE;
                }
                summary.customers = custSyncedTotal;
            } catch (e) {
                summary.warnings.push(`customers: ${e?.response?.data?.message || e.message}`);
            }

            // 3. Ventas recientes (últimos N días, máx 300) con companyId incluido
            try {
                const cutoffDate = new Date(Date.now() - Math.max(1, includeSalesDays) * 24 * 60 * 60 * 1000);
                const recentSales = await Sale.findAll({
                    attributes: ['id', 'companyId', 'userId', 'date', 'total', 'paymentMethod', 'subtotal', 'tax', 'customerName', 'status', 'exchangeRate', 'createdAt', 'branchId', 'cashierName'],
                    where: {
                        ...companyCond,
                        createdAt: { [Op.gte]: cutoffDate }
                    },
                    include: SaleItem ? [{
                        model: SaleItem,
                        as: 'SaleItems',
                        attributes: ['id', 'saleId', 'productId', 'name', 'quantity', 'price', 'subtotal'],
                        required: false
                    }] : [],
                    order: [['createdAt', 'DESC']],
                    limit: 300
                });
                const buildSaleBase = (s) => ({
                    id: String(s.id),
                    sucursal_id: String(s.branchId || this.branchId || 'principal'),
                    numero_factura: String(s.id),
                    cliente_nombre: String(s.customerName || 'Consumidor Final'),
                    subtotal: Number(Number(s.subtotal || 0).toFixed(2)),
                    impuesto: Number(Number(s.tax || 0).toFixed(2)),
                    total: Number(Number(s.total || 0).toFixed(2)),
                    metodo_pago: String(s.paymentMethod || 'EFECTIVO'),
                    items_detalle: Array.isArray(s.SaleItems)
                        ? s.SaleItems.map((it) => ({
                            id: it.productId || it.id,
                            nombre: it.name || 'Producto',
                            cantidad: Number(it.quantity || 1),
                            precio: Number(it.price || 0),
                            total: Number(it.subtotal || 0)
                        }))
                        : [],
                    fecha_hora: s.createdAt || s.date || new Date().toISOString()
                });
                const salePayloads = (recentSales || []).map((rec) => {
                    const s = typeof rec.toJSON === 'function' ? rec.toJSON() : rec;
                    const rateVal = Number(s.exchangeRate || 1) || 1;
                    return {
                        ...buildSaleBase(s),
                        company_id: String(s.companyId || companyKey || '2'),
                        cashier_id: String(s.userId || ''),
                        total_bs: Number((Number(s.total || 0) * rateVal).toFixed(2)),
                        tasa_cambio: rateVal,
                        cajero_nombre: String(s.cashierName || ''),
                        estado: String(s.status || 'completed')
                    };
                });
                const salesRes = await this._upsertChunks('cloud_ventas', salePayloads, {
                    fallbackMapper: (row) => {
                        const { company_id: _cid, cashier_id: _uid, total_bs: _tb, tasa_cambio: _tc, cajero_nombre: _cn, estado: _st, ...base } = row;
                        return base;
                    },
                    chunkSize: 100
                });
                summary.sales = salesRes.synced;
            } catch (e) {
                summary.warnings.push(`sales: ${e?.response?.data?.message || e.message}`);
            }

            // 4. Cierres de caja recientes (últimos 30) con proyección explícita (sin JSONB pesados)
            try {
                const recentShifts = await CashShift.findAll({
                    where: { ...companyCond },
                    attributes: ['id', 'companyId', 'userId', 'userName', 'initialAmount', 'expectedAmount', 'finalAmount', 'difference', 'openedAt', 'closedAt', 'createdAt', 'updatedAt'],
                    order: [['closedAt', 'DESC']],
                    limit: 30,
                    raw: true
                });
                const shiftPayloads = (recentShifts || []).map((sh) => ({
                    id: String(sh.id),
                    company_id: String(sh.companyId || companyKey || '2'),
                    sucursal_id: String(sh.branchId || this.branchId || 'principal'),
                    cashier_id: String(sh.userId || ''),
                    cajero_nombre: String(sh.userName || sh.cashierName || 'Cajero'),
                    monto_apertura: Number(Number(sh.initialAmount || sh.openingAmount || 0).toFixed(2)),
                    total_ventas: Number(Number(sh.totalSales || sh.expectedAmount || 0).toFixed(2)),
                    total_efectivo: Number(Number(sh.cashSales || sh.finalAmount || 0).toFixed(2)),
                    total_electronico: Number(Number(sh.electronicSales || 0).toFixed(2)),
                    diferencia: Number(Number(sh.difference || 0).toFixed(2)),
                    fecha_apertura: sh.openedAt || sh.createdAt || null,
                    fecha_cierre: sh.closedAt || sh.updatedAt || new Date().toISOString()
                }));
                const shiftsRes = await this._upsertChunks('cloud_cierres_caja', shiftPayloads, {
                    fallbackMapper: (row) => {
                        const { company_id: _cid, cashier_id: _uid, ...base } = row;
                        return base;
                    },
                    chunkSize: 100
                });
                summary.cashShifts = shiftsRes.synced;
            } catch (e) {
                summary.warnings.push(`cashShifts: ${e?.response?.data?.message || e.message}`);
            }

            // 5. Directorio privado de usuarios (solo hashes bcrypt) para login Cloud 24/7
            try {
                const allUsers = await User.findAll({
                    where: { ...companyCond },
                    raw: true
                });
                const userPayloads = [];
                for (const u of (allUsers || [])) {
                    userPayloads.push(await this._buildUserCloudPayload(u));
                }
                const usersRes = await this._upsertChunks('cloud_usuarios', userPayloads, { chunkSize: 100 });
                summary.users = usersRes.synced;
            } catch (e) {
                summary.warnings.push(`users: ${e?.response?.data?.message || e.message}`);
            }

            try {
                await fs.promises.writeFile(metaFile, JSON.stringify({
                    lastFullSyncAt: Date.now(),
                    summary
                }, null, 2), 'utf8');
            } catch (_) {}

            console.log(`☁️ [SUPABASE FULL SYNC] Snapshot completado: ${summary.products} productos, ${summary.customers} clientes, ${summary.sales} ventas, ${summary.users} usuarios.`);
            return { success: summary.warnings.length === 0 || summary.products > 0 || summary.users > 0, summary };
        }).finally(() => {
            this._fullSyncInFlight = null;
        });

        return this._fullSyncInFlight;
    }

    /**
     * Encola la sincronización de un cliente creado o actualizado
     */
    async queueCustomer(customer) {
        if (!customer) return;
        try {
            const payload = {
                id: String(customer.id),
                company_id: String(customer.companyId || customer.company_id || '2'),
                sucursal_id: String(customer.branchId || customer.sucursal_id || this.branchId || 'principal'),
                nombre: String(customer.name || customer.nombre || ''),
                identificacion: String(customer.idDocument || customer.identificacion || '').substring(0, 50),
                telefono: String(customer.phone || customer.telefono || '').substring(0, 50),
                direccion: customer.address || customer.direccion || '',
                limite_credito: Number(Number(customer.creditLimit || customer.limite_credito || 0).toFixed(2)),
                saldo_pendiente: Number(Number(customer.creditBalance || customer.saldo_pendiente || 0).toFixed(2)),
                actualizado_el: new Date().toISOString()
            };
            await this.queueEvent('customers', customer.id, 'UPSERT', payload);
        } catch (err) {
            console.warn('[OUTBOX CUSTOMER ERROR]:', err.message);
        }
    }

    /**
     * Purga registros viejos ya sincronizados para mantener la BD local limpia
     */
    async purgeOldSyncedRecords(days = 30) {
        return await runWithTenantContext({ companyId: '', userId: 'system-supabase-purge', isSuperAdmin: true }, async () => {
            try {
                const { Op } = require('sequelize');
                const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
                const deletedCount = await SyncOutbox.destroy({
                    where: {
                        status: 'SYNCED',
                        synced_at: { [Op.lt]: cutoff }
                    }
                });
                if (deletedCount > 0) {
                    console.log(`[SUPABASE PURGE] 🧹 Purgados ${deletedCount} registros antiguos (> ${days} días) de sync_outbox.`);
                }
            } catch (purgeErr) {
                console.warn('[SUPABASE PURGE] Error en purga:', purgeErr.message);
            }
        });
    }

    /**
     * Descarga idempotente de ventas móviles creadas fuera del local en 4G (cloud_ventas_moviles)
     * e ingesta en PostgreSQL local vía SaleService.processSale (idempotente por clientTransactionId).
     */
    async pullMobileSalesFromCloud(limit = 50) {
        if (!this._isIsolatedEnv()) {
            this.refreshCredentials();
        }
        if (this._isRealCloudTargetInIsolatedEnv()) {
            return { success: false, skipped: true, imported: 0, errors: 0 };
        }
        if (!this.supabaseUrl || !this.serviceKey) {
            return { success: false, skipped: true, imported: 0, errors: 0 };
        }
        const ownershipOk = await this._ensureOwnershipForSync();
        if (!ownershipOk) {
            return {
                success: false,
                blocked: true,
                code: this._ownershipConflict?.code || 'CLOUD_OWNERSHIP_CHECK_FAILED',
                imported: 0,
                errors: 0
            };
        }
        if (this._isPullingMobileSales) {
            return { success: false, skipped: true, reason: 'in_flight', imported: 0, errors: 0 };
        }
        this._isPullingMobileSales = true;

        const headers = {
            apikey: this.serviceKey,
            Authorization: `Bearer ${this.serviceKey}`,
            'Content-Type': 'application/json'
        };

        try {
            const companyKey = normalizeCompanyId(process.env.COMPANY_ID || '2');
            if (!this._mobilePullAttempts) this._mobilePullAttempts = new Map();
            const res = await axios.get(
                `${this.supabaseUrl}/rest/v1/cloud_ventas_moviles?sync_status=eq.PENDING_PC&company_id=eq.${encodeURIComponent(companyKey)}&order=created_at.asc&limit=${Math.max(1, Math.min(100, Number(limit) || 50))}`,
                { headers, timeout: 12000, validateStatus: () => true }
            );
            if (res.status === 404 || res.status === 400) {
                return { success: true, skipped: true, reason: 'table_not_ready', imported: 0, errors: 0 };
            }
            if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) {
                return { success: false, imported: 0, errors: 0, status: res.status };
            }
            const rows = res.data;
            if (rows.length === 0) {
                return { success: true, imported: 0, errors: 0 };
            }

            const SaleService = require('./SaleService');
            const { User } = require('../database/models');
            const MAX_PULL_ATTEMPTS = 3;
            let imported = 0;
            let errors = 0;

            for (const row of rows) {
                const rowId = String(row?.id || '');
                const rawPayload = row?.payload && typeof row.payload === 'object' ? row.payload : null;
                if (!rawPayload || !Array.isArray(rawPayload.items) || rawPayload.items.length === 0) {
                    errors += 1;
                    await axios.patch(
                        `${this.supabaseUrl}/rest/v1/cloud_ventas_moviles?id=eq.${encodeURIComponent(rowId)}&company_id=eq.${encodeURIComponent(companyKey)}`,
                        { sync_status: 'INVALID_PAYLOAD' },
                        { headers, timeout: 8000, validateStatus: () => true }
                    ).catch(() => {});
                    continue;
                }

                const declaredCompanyId = normalizeCompanyId(row.company_id || rawPayload.companyId || '');
                if (declaredCompanyId !== companyKey) {
                    errors += 1;
                    console.warn(`[SUPABASE PULL MOBILE SALES] Rechazada venta ${rowId}: company_id (${declaredCompanyId}) no coincide con la instancia (${companyKey}).`);
                    await axios.patch(
                        `${this.supabaseUrl}/rest/v1/cloud_ventas_moviles?id=eq.${encodeURIComponent(rowId)}&company_id=eq.${encodeURIComponent(companyKey)}`,
                        { sync_status: 'CROSS_TENANT_REJECTED' },
                        { headers, timeout: 8000, validateStatus: () => true }
                    ).catch(() => {});
                    continue;
                }

                const candidateUserId = String(row.cashier_id || rawPayload.cashierId || rawPayload.userId || '').trim();
                const localUser = candidateUserId
                    ? await runWithTenantContext({ companyId: companyKey, isSuperAdmin: false }, async () => {
                        return User.findOne({
                            where: { id: candidateUserId, companyId: companyKey },
                            attributes: ['id', 'name', 'role', 'status', 'companyId']
                        });
                    })
                    : null;

                if (!localUser || String(localUser.status || 'active').toLowerCase() === 'inactive') {
                    errors += 1;
                    console.warn(`[SUPABASE PULL MOBILE SALES] Venta ${rowId} rechazada: cajero '${candidateUserId}' no existe o está inactivo en empresa ${companyKey}.`);
                    await axios.patch(
                        `${this.supabaseUrl}/rest/v1/cloud_ventas_moviles?id=eq.${encodeURIComponent(rowId)}&company_id=eq.${encodeURIComponent(companyKey)}`,
                        { sync_status: 'INVALID_CASHIER' },
                        { headers, timeout: 8000, validateStatus: () => true }
                    ).catch(() => {});
                    continue;
                }

                const reqUser = {
                    id: String(localUser.id),
                    name: String(localUser.name || row.cashier_name || rawPayload.cashierName || 'Cajero Móvil'),
                    companyId: companyKey,
                    activeBranchId: String(rawPayload.branchId || row.sucursal_id || '1'),
                    role: String(localUser.role || 'cashier')
                };
                const saleData = {
                    ...rawPayload,
                    id: String(rawPayload.clientTransactionId || rawPayload.id || rowId),
                    clientTransactionId: String(rawPayload.clientTransactionId || rawPayload.id || rowId),
                    companyId: companyKey,
                    isOfflineSync: true,
                    origin: 'supabase_cloud_mobile'
                };

                try {
                    await runWithTenantContext({ companyId: companyKey, userId: reqUser.id, isSuperAdmin: false }, async () => {
                        await SaleService.processSale(reqUser, saleData, {
                            isOfflineSync: true,
                            bypassShiftCheck: true,
                            bypassStockCheck: true
                        });
                    });

                    await axios.patch(
                        `${this.supabaseUrl}/rest/v1/cloud_ventas_moviles?id=eq.${encodeURIComponent(rowId)}&company_id=eq.${encodeURIComponent(companyKey)}`,
                        {
                            sync_status: 'SYNCED_TO_PC',
                            synced_to_pc_at: new Date().toISOString()
                        },
                        { headers, timeout: 8000, validateStatus: () => true }
                    );
                    this._mobilePullAttempts.delete(rowId);
                    imported += 1;
                } catch (saleErr) {
                    errors += 1;
                    const attempts = (this._mobilePullAttempts.get(rowId) || 0) + 1;
                    this._mobilePullAttempts.set(rowId, attempts);
                    console.warn(`[SUPABASE PULL MOBILE SALES] Error importando venta móvil ${rowId} (intento ${attempts}/${MAX_PULL_ATTEMPTS}):`, saleErr?.message || saleErr);
                    const isTerminal = saleErr?.statusCode >= 400 && saleErr?.statusCode < 500;
                    if (isTerminal || attempts >= MAX_PULL_ATTEMPTS) {
                        await axios.patch(
                            `${this.supabaseUrl}/rest/v1/cloud_ventas_moviles?id=eq.${encodeURIComponent(rowId)}&company_id=eq.${encodeURIComponent(companyKey)}`,
                            { sync_status: 'IMPORT_FAILED' },
                            { headers, timeout: 8000, validateStatus: () => true }
                        ).catch(() => {});
                        this._mobilePullAttempts.delete(rowId);
                    }
                }
            }

            if (imported > 0) {
                console.log(`☁️ [SUPABASE PULL MOBILE SALES] ✅ ${imported} venta(s) móvil(es) 4G importadas a PostgreSQL local.`);
            }
            return { success: true, imported, errors };
        } catch (err) {
            console.warn('[SUPABASE PULL MOBILE SALES] Error consultando cloud_ventas_moviles:', err?.message || err);
            return { success: false, imported: 0, errors: 1, error: err?.message };
        } finally {
            this._isPullingMobileSales = false;
        }
    }

    _extractMissingColumnFromPgrst204(err) {
        const msg = String(err?.response?.data?.message || err?.message || '');
        const match = msg.match(/Could not find the '([a-zA-Z0-9_]+)' column of '[a-zA-Z0-9_]+' in the schema cache/i);
        return match ? match[1] : null;
    }

    _buildOutboxTenantClause(companyId) {
        const cleanCompanyId = companyId ? String(companyId).trim() : '';
        if (!cleanCompanyId) {
            return { clause: 'TRUE', replacements: {} };
        }
        const isDefaultTenant = cleanCompanyId === '2' || cleanCompanyId === 'default';
        const clause = `(
            company_id = :companyId
            OR (
                company_id IS NULL
                AND (
                    payload->>'company_id' = :companyId
                    OR payload->>'companyId' = :companyId
                    ${isDefaultTenant ? "OR (payload->>'company_id' IS NULL AND payload->>'companyId' IS NULL)" : ''}
                )
            )
        )`;
        return { clause, replacements: { companyId: cleanCompanyId } };
    }

    _summarizeFailedOutboxRow(row) {
        const entityMap = {
            customers: 'Cliente',
            customer: 'Cliente',
            clientes: 'Cliente',
            products: 'Producto',
            product: 'Producto',
            productos: 'Producto',
            sales: 'Venta',
            sale: 'Venta',
            ventas: 'Venta',
            cashshifts: 'Cierre de caja',
            cashshift: 'Cierre de caja',
            cierres: 'Cierre de caja',
            users: 'Usuario',
            user: 'Usuario',
            usuarios: 'Usuario',
            usuario: 'Usuario'
        };
        const rawEntity = String(row?.entity_name || '').trim();
        const entityLabel = entityMap[rawEntity.toLowerCase()] || rawEntity || 'Registro';
        const payload = row?.payload && typeof row.payload === 'object' ? row.payload : {};
        const primaryName =
            payload.nombre ||
            payload.name ||
            payload.numero_factura ||
            payload.cliente_nombre ||
            payload.cajero_nombre ||
            payload.username ||
            row?.entity_id ||
            'Sin referencia';
        const secondary = payload.identificacion || payload.codigo_barra || payload.metodo_pago || '';
        const summary = secondary ? `${primaryName} (${secondary})` : String(primaryName);
        return {
            id: row.id,
            entity_name: rawEntity,
            entity_label: entityLabel,
            entity_id: row.entity_id,
            operation: row.operation || 'UPSERT',
            retry_count: Number(row.retry_count) || 0,
            last_error: String(row.last_error || 'Error de sincronización en la nube').slice(0, 500),
            created_at: row.created_at,
            summary: String(summary).slice(0, 140)
        };
    }

    async getOutboxStats(companyId = null) {
        const counts = {
            PENDING: 0,
            PROCESSING: 0,
            SYNCED: 0,
            RETRYING: 0,
            FAILED: 0
        };
        try {
            let rows = [];
            if (companyId) {
                try {
                    const { clause, replacements } = this._buildOutboxTenantClause(companyId);
                    const [tenantRows] = await sequelize.query(`
                        SELECT status, COUNT(*)::int AS cnt
                        FROM sync_outbox
                        WHERE ${clause}
                        GROUP BY status;
                    `, { replacements });
                    rows = tenantRows;
                } catch (_tenantQueryErr) {
                    const [fallbackRows] = await sequelize.query(`
                        SELECT status, COUNT(*)::int AS cnt
                        FROM sync_outbox
                        GROUP BY status;
                    `);
                    rows = fallbackRows;
                }
            } else {
                const [allRows] = await sequelize.query(`
                    SELECT status, COUNT(*)::int AS cnt
                    FROM sync_outbox
                    GROUP BY status;
                `);
                rows = allRows;
            }
            if (Array.isArray(rows)) {
                for (const row of rows) {
                    const key = String(row.status || '').toUpperCase();
                    if (key in counts) {
                        counts[key] = Number(row.cnt) || 0;
                    }
                }
            }
        } catch (_queryErr) {
            // La tabla sync_outbox puede no estar creada todavía en instancias sin sync cloud
        }
        return counts;
    }

    async getFailedOutboxItems({ companyId = null, limit = 25 } = {}) {
        const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
        try {
            const { clause, replacements } = this._buildOutboxTenantClause(companyId);
            const [rows] = await sequelize.query(`
                SELECT id, entity_name, entity_id, operation, payload, retry_count, last_error, created_at
                FROM sync_outbox
                WHERE status = 'FAILED' AND ${clause}
                ORDER BY created_at DESC
                LIMIT :limit;
            `, { replacements: { ...replacements, limit: safeLimit } });
            return Array.isArray(rows) ? rows.map((r) => this._summarizeFailedOutboxRow(r)) : [];
        } catch (_err) {
            return [];
        }
    }

    async retryFailedOutbox({ companyId = null, ids = null, processNow = true } = {}) {
        const { clause, replacements } = this._buildOutboxTenantClause(companyId);
        const cleanIds = Array.isArray(ids) ? ids.map((v) => String(v).trim()).filter(Boolean) : [];
        const idFilter = cleanIds.length > 0 ? 'AND id IN (:ids)' : '';
        if (cleanIds.length > 0) replacements.ids = cleanIds;

        let requeued = 0;
        try {
            const [updatedRows] = await sequelize.query(`
                UPDATE sync_outbox
                SET status = 'PENDING',
                    retry_count = 0,
                    locked_at = NULL,
                    last_error = NULL
                WHERE status = 'FAILED' AND ${clause} ${idFilter}
                RETURNING id;
            `, { replacements });
            requeued = Array.isArray(updatedRows) ? updatedRows.length : 0;
        } catch (err) {
            return {
                success: false,
                requeued: 0,
                error: err?.message || 'Error reencolando eventos fallidos'
            };
        }

        let batchResult = null;
        if (processNow) {
            this._processBatchNextRetryAt = 0;
            this._batchConsecutiveNetErrors = 0;
            batchResult = await this.processBatch(100, { maxBatchesPerTick: 2 });
        }

        const [stats, failedItems] = await Promise.all([
            this.getOutboxStats(companyId),
            this.getFailedOutboxItems({ companyId, limit: 25 })
        ]);

        return {
            success: true,
            requeued,
            batchResult,
            stats,
            failedItems
        };
    }

    async discardFailedOutbox({ companyId = null, ids = [] } = {}) {
        const cleanIds = Array.isArray(ids) ? ids.map((v) => String(v).trim()).filter(Boolean) : [];
        if (cleanIds.length === 0) {
            return { success: false, discarded: 0, error: 'Debes indicar al menos un ID de evento fallido a descartar.' };
        }
        const { clause, replacements } = this._buildOutboxTenantClause(companyId);
        replacements.ids = cleanIds;

        let discarded = 0;
        try {
            const [deletedRows] = await sequelize.query(`
                DELETE FROM sync_outbox
                WHERE status = 'FAILED' AND ${clause} AND id IN (:ids)
                RETURNING id;
            `, { replacements });
            discarded = Array.isArray(deletedRows) ? deletedRows.length : 0;
        } catch (err) {
            return {
                success: false,
                discarded: 0,
                error: err?.message || 'Error descartando evento fallido'
            };
        }

        const [stats, failedItems] = await Promise.all([
            this.getOutboxStats(companyId),
            this.getFailedOutboxItems({ companyId, limit: 25 })
        ]);

        return {
            success: true,
            discarded,
            stats,
            failedItems
        };
    }

    start(intervalMs = 15000) {
        if (this._isIsolatedEnv()) {
            console.log('🧪 [SUPABASE SYNC] Worker periódico omitido en entorno aislado/test.');
            return;
        }
        if (this.timer) return;
        console.log(`[SUPABASE SYNC] Worker iniciado (Intervalo: ${intervalMs / 1000}s)`);
        this.timer = setInterval(async () => { 
            await this.processBatch(); 
            await this.syncConfig();
            await this.pullMobileSalesFromCloud().catch(() => {});
        }, intervalMs);
        if (typeof this.timer.unref === 'function') this.timer.unref();

        // Purga periódica cada 24 horas
        this.purgeTimer = setInterval(async () => {
            await this.purgeOldSyncedRecords(30);
        }, 24 * 60 * 60 * 1000);
        if (typeof this.purgeTimer.unref === 'function') this.purgeTimer.unref();
        // Purga inicial al arrancar
        this.purgeOldSyncedRecords(30).catch(() => {});

        // Snapshot completo inicial (productos, clientes, ventas, cierres y usuarios) a los 6s del arranque
        this.initialSnapshotTimer = setTimeout(() => {
            this.syncFullSnapshot({ force: false }).catch((err) => {
                console.warn('[SUPABASE FULL SYNC] Aviso en snapshot inicial:', err?.message || err);
            });
        }, 6000);
        if (typeof this.initialSnapshotTimer.unref === 'function') this.initialSnapshotTimer.unref();
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (this.purgeTimer) {
            clearInterval(this.purgeTimer);
            this.purgeTimer = null;
        }
        if (this.initialSnapshotTimer) {
            clearTimeout(this.initialSnapshotTimer);
            this.initialSnapshotTimer = null;
        }
    }
}

module.exports = new SupabaseSyncService();
