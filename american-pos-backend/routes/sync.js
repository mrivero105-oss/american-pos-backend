const express = require('express');
const router = express.Router();
const SupabaseSyncService = require('../services/SupabaseSyncService');
const { requirePermission } = require('../middleware/auth');
const { resolveRequestCompanyId } = require('../utils/tenantScope');

/**
 * GET /stats - Get real background cloud synchronization outbox statistics
 */
router.get('/stats', requirePermission('canManageSettings'), async (req, res) => {
    try {
        const companyId = req.user?.companyId ? resolveRequestCompanyId(req) : null;
        const counts = await SupabaseSyncService.getOutboxStats(companyId);

        if (typeof SupabaseSyncService.refreshCredentials === 'function' && !SupabaseSyncService._isIsolatedEnv()) {
            SupabaseSyncService.refreshCredentials();
        }
        const isCloudConfigured = Boolean(SupabaseSyncService.supabaseUrl && SupabaseSyncService.serviceKey);
        res.json({
            success: true,
            stats: counts,
            isOnline: true,
            cloudConfigured: isCloudConfigured,
            isSyncing: Boolean(SupabaseSyncService.isSyncing)
        });
    } catch (error) {
        console.error('Get sync stats error:', error);
        res.status(500).json({ error: 'Error al obtener estadísticas de sincronización' });
    }
});

/**
 * GET /failed - Lista de eventos FAILED en sync_outbox con detalle seguro del motivo
 */
router.get('/failed', requirePermission('canManageSettings'), async (req, res) => {
    try {
        const companyId = req.user?.companyId ? resolveRequestCompanyId(req) : null;
        const limit = Math.max(1, Math.min(100, Number(req.query?.limit) || 25));
        const [items, stats] = await Promise.all([
            SupabaseSyncService.getFailedOutboxItems({ companyId, limit }),
            SupabaseSyncService.getOutboxStats(companyId)
        ]);
        res.json({
            success: true,
            items,
            stats
        });
    } catch (error) {
        console.error('Get failed sync items error:', error);
        res.status(500).json({ error: 'Error al consultar los errores de sincronización' });
    }
});

/**
 * GET /cloud-client-config - Configuración pública (solo URL + Anon Key, NUNCA serviceKey)
 * para que Desktop y Android APK descubran en tiempo de ejecución el Supabase propio de esta PC.
 */
router.get('/cloud-client-config', (req, res) => {
    try {
        const publicCfg = SupabaseSyncService.getPublicClientConfig();
        const serverFingerprint = req.app?.get?.('serverFingerprint') || '';
        return res.json({
            ...publicCfg,
            ...(serverFingerprint ? { serverFingerprint } : {})
        });
    } catch (error) {
        console.error('Get cloud client config error:', error);
        return res.status(500).json({ configured: false, supabaseUrl: '', anonKey: '', branchId: 'principal' });
    }
});

/**
 * GET /cloud-config - Configuración administrativa del proyecto Supabase propio del comercio.
 */
router.get('/cloud-config', requirePermission('canManageSettings'), (_req, res) => {
    try {
        return res.json({
            success: true,
            ...SupabaseSyncService.getAdminConfig()
        });
    } catch (error) {
        console.error('Get cloud admin config error:', error);
        return res.status(500).json({ error: 'Error leyendo configuración de nube Supabase' });
    }
});

const validate = require('../middleware/validate');
const {
    cloudConfigPutSchema,
    cloudConfigTestSchema,
    offlineSalesSyncSchema,
    cloudFullSyncSchema,
    retryFailedOutboxSchema,
    discardFailedOutboxSchema
} = require('../schemas/syncSchema');

/**
 * PUT /cloud-config - Guarda URL, Anon Key, Service Role Key y Branch ID cifrados en SecretVault (DPAPI).
 * Recarga la sincronización en caliente y notifica a los terminales conectados vía Socket.IO.
 */
router.put('/cloud-config', requirePermission('canManageSettings'), validate(cloudConfigPutSchema), async (req, res) => {
    try {
        const { supabaseUrl, anonKey, serviceKey, branchId, claimOwnership } = req.body || {};
        if (!SupabaseSyncService._isIsolatedEnv()) {
            SupabaseSyncService.refreshCredentials();
            const candidateServiceKey = String(serviceKey || '').trim() || SupabaseSyncService.serviceKey;
            if (supabaseUrl && candidateServiceKey) {
                const ownership = await SupabaseSyncService.verifyProjectOwnership({
                    supabaseUrl,
                    serviceKey: candidateServiceKey,
                    claimIfMissing: true,
                    forceClaim: Boolean(claimOwnership)
                });
                if (ownership?.conflict) {
                    return res.status(409).json({
                        error: ownership.message,
                        code: ownership.code,
                        ownershipConflict: ownership
                    });
                }
            }
        }

        const saved = SupabaseSyncService.saveClientConfig({
            supabaseUrl,
            anonKey,
            serviceKey,
            branchId
        });

        // Sincronizar configuración inicial al Supabase del cliente en segundo plano (sin bloquear en entorno aislado)
        if (!SupabaseSyncService._isIsolatedEnv()) {
            SupabaseSyncService.syncConfig(true).catch((syncErr) => {
                console.warn('[CloudConfig] Aviso sincronizando configuración inicial:', syncErr?.message);
            });
        }

        const io = req.app?.get('io');
        if (io && typeof io.emit === 'function') {
            const serverFingerprint = req.app?.get?.('serverFingerprint') || '';
            io.emit('cloud_config_updated', {
                ...saved.client,
                ...(serverFingerprint ? { serverFingerprint } : {})
            });
        }

        return res.json({
            success: true,
            message: claimOwnership
                ? 'Propiedad del proyecto Supabase transferida a esta PC y configuración cifrada guardada.'
                : 'Configuración de nube Supabase guardada, bloqueada a este comercio y cifrada en esta PC.',
            ...saved.admin,
            clientConfig: saved.client
        });
    } catch (error) {
        return res.status(400).json({
            error: error?.message || 'Error guardando configuración de nube Supabase'
        });
    }
});

/**
 * POST /cloud-config/test - Verifica conectividad HTTPS, tablas cloud_* y bucket product-images.
 */
router.post('/cloud-config/test', requirePermission('canManageSettings'), validate(cloudConfigTestSchema), async (req, res) => {
    try {
        const { supabaseUrl, serviceKey, anonKey } = req.body || {};
        const result = await SupabaseSyncService.testConnection({
            supabaseUrl,
            serviceKey,
            anonKey
        });
        return res.json({
            success: result.ok,
            ...result
        });
    } catch (error) {
        return res.status(400).json({
            success: false,
            error: error?.message || 'Error probando conexión con Supabase'
        });
    }
});

/**
 * DELETE /cloud-config - Desconecta la nube Supabase de este comercio (vuelve a operación 100% local).
 */
router.delete('/cloud-config', requirePermission('canManageSettings'), (req, res) => {
    try {
        const cleared = SupabaseSyncService.clearClientConfig();
        const io = req.app?.get('io');
        if (io && typeof io.emit === 'function') {
            io.emit('cloud_config_updated', cleared.client);
        }
        return res.json({
            success: true,
            message: 'Nube Supabase desconectada. El sistema operará en modo local independiente.',
            ...cleared.admin,
            clientConfig: cleared.client
        });
    } catch (error) {
        return res.status(500).json({
            error: error?.message || 'Error desconectando configuración de nube Supabase'
        });
    }
});

/**
 * GET /cloud-schema-sql - Entrega el script SQL idempotente para inicializar un proyecto Supabase nuevo.
 */
router.get('/cloud-schema-sql', requirePermission('canManageSettings'), (_req, res) => {
    try {
        const sql = SupabaseSyncService.getSchemaSql();
        return res.json({ success: true, sql });
    } catch (error) {
        console.error('Get cloud schema SQL error:', error);
        return res.status(500).json({ error: 'No se pudo cargar el script SQL de Supabase' });
    }
});

/**
 * POST /cloud-full-sync - Ejecuta un volcado completo (productos, clientes, ventas, cierres y usuarios) hacia Supabase Cloud.
 */
router.post('/cloud-full-sync', requirePermission('canManageSettings'), validate(cloudFullSyncSchema), async (_req, res) => {
    try {
        const result = await SupabaseSyncService.syncFullSnapshot({ force: true });
        return res.json(result);
    } catch (error) {
        console.error('Cloud full sync error:', error);
        return res.status(500).json({ success: false, error: error?.message || 'Error en sincronización completa a la nube' });
    }
});

/**
 * POST /retry-failed - Reencola eventos FAILED (y procesa inmediatamente la cola hacia Supabase Cloud).
 */
router.post('/retry-failed', requirePermission('canManageSettings'), validate(retryFailedOutboxSchema), async (req, res) => {
    try {
        const companyId = req.user?.companyId ? resolveRequestCompanyId(req) : null;
        const { ids, processNow = true } = req.body || {};
        const result = await SupabaseSyncService.retryFailedOutbox({
            companyId,
            ids: Array.isArray(ids) && ids.length > 0 ? ids : null,
            processNow: processNow !== false
        });
        return res.status(result.success ? 200 : 400).json(result);
    } catch (error) {
        console.error('Retry failed sync error:', error);
        return res.status(500).json({ success: false, error: error?.message || 'Error al reintentar registros fallidos' });
    }
});

/**
 * POST /discard-failed - Descarta eventos FAILED puntuales (obsoletos o irrecuperables) del tenant.
 */
router.post('/discard-failed', requirePermission('canManageSettings'), validate(discardFailedOutboxSchema), async (req, res) => {
    try {
        const companyId = req.user?.companyId ? resolveRequestCompanyId(req) : null;
        const { ids } = req.body || {};
        const result = await SupabaseSyncService.discardFailedOutbox({ companyId, ids });
        return res.status(result.success ? 200 : 400).json(result);
    } catch (error) {
        console.error('Discard failed sync error:', error);
        return res.status(500).json({ success: false, error: error?.message || 'Error al descartar registros fallidos' });
    }
});

const syncController = require('../controllers/syncController');

router.post('/offline-sales', validate(offlineSalesSyncSchema), syncController.syncOfflineSales);

module.exports = router;
