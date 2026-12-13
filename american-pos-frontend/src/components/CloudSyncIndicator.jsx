import { useState, useEffect, useCallback } from 'react';
import { AlertCircle, RefreshCw, CheckCircle2, ShieldCheck, Wifi, X, Trash2, ChevronDown, ChevronUp } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { createPortal } from 'react-dom';
import { syncService } from '../services/syncService';
import { checkServerHealth } from '../services/api';
import { useAuth } from '../hooks/AuthContext';

const sharedCloudPollState = {
    listeners: new Set(),
    intervalId: null,
    queueTimerId: null,
    inFlight: null,
    lastData: {
        stats: { PENDING: 0, SYNCED: 0, RETRYING: 0, FAILED: 0 },
        isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true
    },
    lastIsOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
    canReadCloudStats: false,
    boundDom: false
};

function notifyCloudPollListeners(isRefreshingFlag = null) {
    for (const fn of sharedCloudPollState.listeners) {
        try {
            fn({
                syncData: sharedCloudPollState.lastData,
                isOnline: sharedCloudPollState.lastIsOnline,
                isRefreshing: isRefreshingFlag
            });
        } catch { /* ignore subscriber error */ }
    }
}

async function runSharedCloudPoll(canReadStats) {
    if (sharedCloudPollState.inFlight) return sharedCloudPollState.inFlight;
    sharedCloudPollState.canReadCloudStats = canReadStats;
    notifyCloudPollListeners(true);
    sharedCloudPollState.inFlight = (async () => {
        try {
            if (!canReadStats) {
                const isOfflineFlag = localStorage.getItem('isaac_pos_is_offline_mode') === 'true';
                if (isOfflineFlag) {
                    sharedCloudPollState.lastData = { stats: { PENDING: 0, SYNCED: 0, RETRYING: 0, FAILED: 0 }, isOnline: false, cloudConfigured: false };
                    sharedCloudPollState.lastIsOnline = false;
                    return;
                }
                const healthy = await checkServerHealth();
                sharedCloudPollState.lastData = { stats: { PENDING: 0, SYNCED: 0, RETRYING: 0, FAILED: 0 }, isOnline: Boolean(healthy), cloudConfigured: false };
                sharedCloudPollState.lastIsOnline = Boolean(healthy);
                return;
            }
            const data = await syncService.getCloudSyncStats();
            if (data && data.stats) {
                sharedCloudPollState.lastData = data;
                if (typeof data.isOnline === 'boolean') {
                    sharedCloudPollState.lastIsOnline = data.isOnline;
                }
            }
        } catch (_error) {
            sharedCloudPollState.lastIsOnline = false;
        } finally {
            sharedCloudPollState.inFlight = null;
            notifyCloudPollListeners(false);
        }
    })();
    return sharedCloudPollState.inFlight;
}

const handleSharedOnline = () => {
    sharedCloudPollState.lastIsOnline = true;
    notifyCloudPollListeners(null);
    runSharedCloudPoll(sharedCloudPollState.canReadCloudStats);
};

const handleSharedOffline = () => {
    sharedCloudPollState.lastIsOnline = false;
    notifyCloudPollListeners(null);
};

const handleSharedQueueUpdated = () => {
    if (sharedCloudPollState.queueTimerId) clearTimeout(sharedCloudPollState.queueTimerId);
    sharedCloudPollState.queueTimerId = setTimeout(() => {
        sharedCloudPollState.queueTimerId = null;
        if (document.visibilityState === 'visible') {
            runSharedCloudPoll(sharedCloudPollState.canReadCloudStats);
        }
    }, 1500);
};

function attachSharedCloudPolling(listener, canReadStats) {
    sharedCloudPollState.canReadCloudStats = Boolean(sharedCloudPollState.canReadCloudStats || canReadStats);
    sharedCloudPollState.listeners.add(listener);
    if (!sharedCloudPollState.boundDom && typeof window !== 'undefined') {
        window.addEventListener('online', handleSharedOnline);
        window.addEventListener('offline', handleSharedOffline);
        window.addEventListener('sync-queue-updated', handleSharedQueueUpdated);
        sharedCloudPollState.boundDom = true;
    }
    if (!sharedCloudPollState.intervalId) {
        runSharedCloudPoll(sharedCloudPollState.canReadCloudStats);
        sharedCloudPollState.intervalId = setInterval(() => {
            if (document.visibilityState === 'visible') {
                runSharedCloudPoll(sharedCloudPollState.canReadCloudStats);
            }
        }, 90000);
    }
    return () => {
        sharedCloudPollState.listeners.delete(listener);
        if (sharedCloudPollState.listeners.size === 0) {
            if (sharedCloudPollState.intervalId) {
                clearInterval(sharedCloudPollState.intervalId);
                sharedCloudPollState.intervalId = null;
            }
            if (sharedCloudPollState.queueTimerId) {
                clearTimeout(sharedCloudPollState.queueTimerId);
                sharedCloudPollState.queueTimerId = null;
            }
            if (sharedCloudPollState.boundDom && typeof window !== 'undefined') {
                window.removeEventListener('online', handleSharedOnline);
                window.removeEventListener('offline', handleSharedOffline);
                window.removeEventListener('sync-queue-updated', handleSharedQueueUpdated);
                sharedCloudPollState.boundDom = false;
            }
            sharedCloudPollState.canReadCloudStats = false;
        }
    };
}

export default function CloudSyncIndicator({ compact = false }) {
    const { user } = useAuth();
    const canReadCloudStats = Boolean(
        user && (
            ['superadmin', 'admin', 'owner', 'dueño', 'dueno'].includes(String(user.role || '').toLowerCase()) ||
            user.permissions?.canManageSettings === true
        )
    );
    const [isOnline, setIsOnline] = useState(() => sharedCloudPollState.lastIsOnline);
    const [syncData, setSyncData] = useState(() => sharedCloudPollState.lastData);
    const [isHovered, setIsHovered] = useState(false);
    const [isModalOpen, setIsModalOpen] = useState(false);
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [failedItems, setFailedItems] = useState([]);
    const [loadingFailed, setLoadingFailed] = useState(false);
    const [retryingFailed, setRetryingFailed] = useState(false);
    const [showFailedDetails, setShowFailedDetails] = useState(true);
    const [confirmDiscardId, setConfirmDiscardId] = useState(null);
    const [syncFeedback, setSyncFeedback] = useState(null);

    const fetchStats = useCallback(async () => {
        await runSharedCloudPoll(canReadCloudStats);
    }, [canReadCloudStats]);

    const loadFailedItems = useCallback(async () => {
        if (!canReadCloudStats || typeof syncService.getFailedSyncItems !== 'function') return;
        setLoadingFailed(true);
        try {
            const res = await syncService.getFailedSyncItems(25);
            if (res && Array.isArray(res.items)) {
                setFailedItems(res.items);
            }
        } catch (_err) {
            // Silencioso: el contador sigue visible en stats.FAILED
        } finally {
            setLoadingFailed(false);
        }
    }, [canReadCloudStats]);

    // Suscripción compartida: aunque existan 2 instancias responsive montadas, solo corre 1 timer de 90s y 1 GET
    useEffect(() => {
        let refreshOffTimer = null;
        const unsubscribe = attachSharedCloudPolling(({ syncData: nextData, isOnline: nextOnline, isRefreshing: refreshing }) => {
            setSyncData(nextData);
            setIsOnline(nextOnline);
            if (refreshing === true) {
                if (refreshOffTimer) clearTimeout(refreshOffTimer);
                setIsRefreshing(true);
            } else if (refreshing === false) {
                refreshOffTimer = setTimeout(() => setIsRefreshing(false), 600);
            }
        }, canReadCloudStats);
        return () => {
            if (refreshOffTimer) clearTimeout(refreshOffTimer);
            unsubscribe();
        };
    }, [canReadCloudStats]);

    const stats = syncData?.stats || { PENDING: 0, SYNCED: 0, RETRYING: 0, FAILED: 0 };
    const isCloudConfigured = syncData?.cloudConfigured !== false;
    const pendingCount = isCloudConfigured ? ((Number(stats.PENDING) || 0) + (Number(stats.RETRYING) || 0)) : 0;
    const failedCount = isCloudConfigured ? (Number(stats.FAILED) || 0) : 0;
    const hasFailed = failedCount > 0;
    const isSyncing = pendingCount > 0 && isOnline;

    useEffect(() => {
        if (!isModalOpen) {
            setSyncFeedback(null);
            setConfirmDiscardId(null);
            return;
        }
        if (canReadCloudStats && failedCount > 0) {
            loadFailedItems();
        } else {
            setFailedItems([]);
        }
    }, [isModalOpen, canReadCloudStats, failedCount, loadFailedItems]);

    const applyUpdatedOutboxState = (res) => {
        if (res?.stats) {
            const nextData = { ...sharedCloudPollState.lastData, stats: res.stats };
            sharedCloudPollState.lastData = nextData;
            notifyCloudPollListeners(false);
        }
        if (Array.isArray(res?.failedItems)) {
            setFailedItems(res.failedItems);
        }
    };

    const handleRetryFailed = async (ids = null) => {
        if (!canReadCloudStats || typeof syncService.retryFailedSyncItems !== 'function') return;
        setRetryingFailed(true);
        setSyncFeedback(null);
        try {
            const res = await syncService.retryFailedSyncItems(ids);
            applyUpdatedOutboxState(res);
            await fetchStats();
            if (res?.success) {
                const remainingFailed = Number(res?.stats?.FAILED ?? 0);
                if (remainingFailed === 0) {
                    setSyncFeedback({ type: 'success', text: 'Registros reenviados y sincronizados correctamente en la nube.' });
                } else {
                    setSyncFeedback({
                        type: 'warning',
                        text: `Se reintentaron ${res.requeued || 0} registro(s), pero ${remainingFailed} sigue(n) fallando. Revisa el detalle abajo.`
                    });
                }
            } else {
                setSyncFeedback({ type: 'error', text: res?.error || 'No se pudo reintentar la sincronización.' });
            }
        } catch (err) {
            setSyncFeedback({ type: 'error', text: err?.message || 'Error al reintentar registros fallidos.' });
        } finally {
            setRetryingFailed(false);
        }
    };

    const handleDiscardFailed = async (id) => {
        if (!id || !canReadCloudStats || typeof syncService.discardFailedSyncItems !== 'function') return;
        if (confirmDiscardId !== id) {
            setConfirmDiscardId(id);
            return;
        }
        setConfirmDiscardId(null);
        setRetryingFailed(true);
        setSyncFeedback(null);
        try {
            const res = await syncService.discardFailedSyncItems([id]);
            applyUpdatedOutboxState(res);
            await fetchStats();
            if (res?.success) {
                setSyncFeedback({ type: 'success', text: 'Evento obsoleto descartado de la cola de salida (tus datos locales no se borran).' });
            } else {
                setSyncFeedback({ type: 'error', text: res?.error || 'No se pudo descartar el registro.' });
            }
        } catch (err) {
            setSyncFeedback({ type: 'error', text: err?.message || 'Error al descartar el registro.' });
        } finally {
            setRetryingFailed(false);
        }
    };

    const handleForceSync = async () => {
        if (navigator.vibrate) try { navigator.vibrate(25); } catch { /* Vibración háptica opcional no soportada */ }
        setIsRefreshing(true);
        setSyncFeedback(null);
        try {
            if (canReadCloudStats && isCloudConfigured && (failedCount > 0 || pendingCount > 0) && typeof syncService.retryFailedSyncItems === 'function') {
                const retryRes = await syncService.retryFailedSyncItems();
                applyUpdatedOutboxState(retryRes);
                if (retryRes?.success && failedCount > 0 && Number(retryRes?.stats?.FAILED ?? 0) === 0) {
                    setSyncFeedback({ type: 'success', text: 'Cola de nube sincronizada sin errores pendientes.' });
                }
            }
            if (syncService.performFullSync) {
                await syncService.performFullSync();
            }
            await fetchStats();
            if (canReadCloudStats && failedCount > 0) {
                await loadFailedItems();
            }
        } catch (caughtErr) { console.warn('[CloudSyncIndicator] Error en operación auxiliar:', caughtErr?.message || caughtErr); }
        setIsRefreshing(false);
    };

    const effectiveOnline = isOnline && syncData.isOnline !== false;

    return (
        <>
            <div 
                className="relative select-none"
                onMouseEnter={() => setIsHovered(true)}
                onMouseLeave={() => setIsHovered(false)}
            >
                <button
                    type="button"
                    onClick={() => {
                        if (navigator.vibrate) try { navigator.vibrate(20); } catch { /* Vibración háptica opcional no soportada */ }
                        setIsModalOpen(true);
                    }}
                    className="flex items-center gap-1.5 px-2 py-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-700 dark:text-slate-200 transition-all duration-150 cursor-pointer select-none active:scale-95"
                    aria-label="Estado de red y sincronización"
                >
                    <div className="relative flex items-center justify-center shrink-0">
                        {!effectiveOnline ? (
                            <span className="w-2 h-2 rounded-full bg-rose-500"></span>
                        ) : isSyncing ? (
                            <RefreshCw size={12} className="animate-spin text-sky-500" />
                        ) : hasFailed ? (
                            <AlertCircle size={13} className="text-amber-500" />
                        ) : (
                            <span className="inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
                        )}
                    </div>

                    <div className="flex items-center gap-1.5 leading-none">
                        <span className="text-[11.5px] font-bold text-slate-700 dark:text-slate-200">
                            {!effectiveOnline ? (
                                compact ? 'Local' : 'Offline'
                            ) : isSyncing ? (
                                compact ? 'Sinc...' : 'Sincronizando'
                            ) : (
                                compact ? 'Online' : 'En línea'
                            )}
                        </span>
                        {pendingCount > 0 && (
                            <span className="px-1.5 py-0.2 rounded-full text-[9px] font-mono font-bold bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 border border-amber-300/50">
                                {pendingCount}
                            </span>
                        )}
                    </div>
                </button>

                {/* Desktop Hover Tooltip (Quick peek) */}
                <AnimatePresence>
                    {isHovered && !isModalOpen && (
                        <motion.div
                            initial={{ opacity: 0, y: 6, scale: 0.96 }}
                            animate={{ opacity: 1, y: 0, scale: 1 }}
                            exit={{ opacity: 0, y: 6, scale: 0.96 }}
                            onClick={() => setIsModalOpen(true)}
                            className="hidden lg:block absolute left-1/2 -translate-x-1/2 top-full mt-2 w-64 bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-white/10 p-3.5 z-[1000] backdrop-blur-2xl cursor-pointer"
                        >
                            <div className="flex items-center justify-between mb-2">
                                <span className="text-[10px] font-black uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                    Estado de Conexión
                                </span>
                                <span className={`text-[10px] font-extrabold uppercase px-1.5 py-0.5 rounded ${
                                    effectiveOnline ? 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-400' : 'bg-amber-500/20 text-amber-600 dark:text-amber-400'
                                }`}>
                                    {effectiveOnline ? 'Conectado' : 'Autónomo'}
                                </span>
                            </div>
                            <p className="text-[10px] text-slate-600 dark:text-slate-300 leading-snug">
                                {effectiveOnline 
                                    ? 'Sincronizado en tiempo real con la nube.' 
                                    : 'Sin red externa. Las ventas se guardan localmente en IndexedDB.'}
                            </p>
                            <p className="text-[9px] font-bold text-primary-500 dark:text-primary-400 mt-2 text-right">
                                Clic para abrir panel completo →
                            </p>
                        </motion.div>
                    )}
                </AnimatePresence>
            </div>

            {/* Comprehensive Status Modal / Bottom-Sheet (Mobile & Desktop) */}
            {isModalOpen && typeof document !== 'undefined' && createPortal(
                <div className="fixed inset-0 z-[99999] flex items-end sm:items-center justify-center p-0 sm:p-4 bg-slate-950/75 backdrop-blur-xs animate-in fade-in duration-200">
                    <div 
                        className="fixed inset-0" 
                        onClick={() => setIsModalOpen(false)}
                    />
                    
                    <div className="relative w-full max-w-md max-h-[90dvh] overflow-y-auto bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-t-xl sm:rounded-xl p-5 sm:p-6 pb-[calc(1.25rem+env(safe-area-inset-bottom,0px))] shadow-2xl z-10 animate-in slide-in-from-bottom-4 duration-250">
                        {/* Header */}
                        <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
                            <div className="flex items-center gap-2.5">
                                <div className={`p-2 rounded-xl ${effectiveOnline ? 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400' : 'bg-amber-500/15 text-amber-600 dark:text-amber-400'}`}>
                                    {effectiveOnline ? <Wifi size={20} /> : <ShieldCheck size={20} />}
                                </div>
                                <div>
                                    <h3 className="font-black text-sm uppercase tracking-wide text-slate-900 dark:text-white">
                                        {effectiveOnline ? 'Sistema En Línea' : 'Modo Autónomo Local'}
                                    </h3>
                                    <p className="text-[10px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                                        Isaac POS Sync Engine
                                    </p>
                                </div>
                            </div>
                            <button
                                onClick={() => setIsModalOpen(false)}
                                className="w-10 h-10 flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-xl hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                            >
                                <X size={18} />
                            </button>
                        </div>

                        {/* Informative Security Banner */}
                        <div className={`mt-4 p-3.5 rounded-2xl border ${
                            effectiveOnline 
                                ? 'bg-emerald-50 dark:bg-emerald-950/20 border-emerald-500/20 text-emerald-900 dark:text-emerald-300' 
                                : 'bg-amber-50 dark:bg-amber-950/20 border-amber-500/20 text-amber-900 dark:text-amber-300'
                        }`}>
                            <div className="flex items-start gap-2.5">
                                <ShieldCheck size={18} className="shrink-0 mt-0.5" />
                                <div className="text-xs leading-relaxed">
                                    <strong className="font-black block uppercase text-[10.5px] tracking-wide mb-0.5">
                                        {effectiveOnline ? 'Datos Protegidos & Sincronizados' : 'Tus Ventas Están 100% Seguras'}
                                    </strong>
                                    {effectiveOnline ? (
                                        <span>Cada cobro y movimiento está respaldado en la base de datos principal y en la memoria local.</span>
                                    ) : (
                                        <span>No tienes conexión a internet en este momento, pero puedes seguir cobrando con total normalidad. Todas las ventas se guardan en la memoria interna (IndexedDB) y se subirán solas al recuperar la señal.</span>
                                    )}
                                </div>
                            </div>
                        </div>

                        {/* Sync Queue Statistics */}
                        <div className="mt-4 space-y-2">
                            <span className="text-[10px] font-black uppercase tracking-wider text-slate-400 dark:text-slate-500 block px-1">
                                Estado de la Cola de Datos
                            </span>

                            <div className="grid grid-cols-2 gap-2">
                                <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200/80 dark:border-slate-700/60">
                                    <div className="flex items-center gap-2 mb-1">
                                        <CheckCircle2 size={14} className="text-emerald-500" />
                                        <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">Sincronizados</span>
                                    </div>
                                    <span className="text-lg font-black font-mono text-slate-900 dark:text-white">
                                        {stats.SYNCED}
                                    </span>
                                </div>

                                <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200/80 dark:border-slate-700/60">
                                    <div className="flex items-center gap-2 mb-1">
                                        <RefreshCw size={14} className={`text-primary-500 ${isSyncing ? 'animate-spin' : ''}`} />
                                        <span className="text-[11px] font-bold text-slate-600 dark:text-slate-300">Pendientes</span>
                                    </div>
                                    <span className="text-lg font-black font-mono text-primary-600 dark:text-primary-400">
                                        {stats.PENDING}
                                    </span>
                                </div>
                            </div>

                            {failedCount > 0 && (
                                <div className="bg-rose-50 dark:bg-rose-950/20 rounded-xl border border-rose-500/25 overflow-hidden">
                                    <div className="p-3 flex items-center justify-between gap-2">
                                        <button
                                            type="button"
                                            onClick={() => setShowFailedDetails((v) => !v)}
                                            className="flex items-center gap-2 text-left flex-1 min-w-0 cursor-pointer"
                                            aria-label="Ver detalle de registros con error"
                                        >
                                            <AlertCircle size={15} className="text-rose-500 shrink-0" />
                                            <span className="text-xs font-bold text-rose-700 dark:text-rose-300 truncate">
                                                Reintentos con error
                                            </span>
                                            <span className="text-xs font-black font-mono text-rose-600 dark:text-rose-400">
                                                {failedCount}
                                            </span>
                                            {showFailedDetails ? (
                                                <ChevronUp size={14} className="text-rose-500 shrink-0" />
                                            ) : (
                                                <ChevronDown size={14} className="text-rose-500 shrink-0" />
                                            )}
                                        </button>
                                        {canReadCloudStats && (
                                            <button
                                                type="button"
                                                onClick={() => handleRetryFailed()}
                                                disabled={retryingFailed}
                                                className="px-2.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[10.5px] font-black uppercase tracking-wide transition-all active:scale-95 disabled:opacity-50 shrink-0 cursor-pointer"
                                            >
                                                {retryingFailed ? 'Reintentando...' : 'Reintentar'}
                                            </button>
                                        )}
                                    </div>

                                    {showFailedDetails && canReadCloudStats && (
                                        <div className="px-3 pb-3 pt-1 border-t border-rose-200/70 dark:border-rose-900/50 space-y-2 max-h-48 overflow-y-auto">
                                            {loadingFailed ? (
                                                <p className="text-[11px] text-rose-700/80 dark:text-rose-300/80 py-1">
                                                    Cargando detalle de errores...
                                                </p>
                                            ) : failedItems.length === 0 ? (
                                                <p className="text-[11px] text-rose-700/80 dark:text-rose-300/80 py-1">
                                                    Tus datos locales están seguros. Pulsa <strong>Reintentar</strong> para reenviar la copia a la nube.
                                                </p>
                                            ) : (
                                                failedItems.map((item) => {
                                                    const dateStr = item.created_at
                                                        ? new Date(item.created_at).toLocaleString('es-VE', { dateStyle: 'short', timeStyle: 'short' })
                                                        : '';
                                                    const isSchemaErr = /schema cache|column/i.test(String(item.last_error || ''));
                                                    return (
                                                        <div
                                                            key={item.id}
                                                            className="p-2.5 rounded-lg bg-white/80 dark:bg-slate-900/70 border border-rose-200/70 dark:border-rose-900/40 text-[11px] space-y-1"
                                                        >
                                                            <div className="flex items-start justify-between gap-2">
                                                                <div className="min-w-0">
                                                                    <span className="font-black text-slate-800 dark:text-slate-100">
                                                                        {item.entity_label}: {item.summary}
                                                                    </span>
                                                                    {dateStr && (
                                                                        <span className="block text-[10px] text-slate-500 dark:text-slate-400">
                                                                            {dateStr} · {item.retry_count} intento(s)
                                                                        </span>
                                                                    )}
                                                                </div>
                                                                <button
                                                                    type="button"
                                                                    onClick={() => handleDiscardFailed(item.id)}
                                                                    disabled={retryingFailed}
                                                                    className={`px-1.5 py-1 rounded text-[10px] font-bold transition-colors shrink-0 cursor-pointer flex items-center gap-1 ${
                                                                        confirmDiscardId === item.id
                                                                            ? 'bg-rose-600 text-white'
                                                                            : 'text-slate-400 hover:text-rose-600 hover:bg-rose-100 dark:hover:bg-rose-950/60'
                                                                    }`}
                                                                    title="Descartar este aviso de la cola (no borra tus datos locales)"
                                                                    aria-label={`Descartar error de ${item.summary}`}
                                                                >
                                                                    <Trash2 size={12} />
                                                                    {confirmDiscardId === item.id ? 'Confirmar' : ''}
                                                                </button>
                                                            </div>
                                                            <p className="text-[10.5px] text-rose-700 dark:text-rose-300 break-words leading-snug">
                                                                {item.last_error}
                                                            </p>
                                                            {isSchemaErr && (
                                                                <p className="text-[10px] text-slate-600 dark:text-slate-400 leading-snug">
                                                                    Tip: si ya actualizaste tu SQL en Supabase, pulsa <strong>Reintentar</strong> para limpiarlo.
                                                                </p>
                                                            )}
                                                        </div>
                                                    );
                                                })
                                            )}
                                        </div>
                                    )}
                                </div>
                            )}

                            {syncFeedback && (
                                <div className={`p-2.5 rounded-xl border text-[11px] font-semibold ${
                                    syncFeedback.type === 'success'
                                        ? 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-500/30 text-emerald-800 dark:text-emerald-300'
                                        : syncFeedback.type === 'warning'
                                            ? 'bg-amber-50 dark:bg-amber-950/30 border-amber-500/30 text-amber-800 dark:text-amber-300'
                                            : 'bg-rose-50 dark:bg-rose-950/30 border-rose-500/30 text-rose-800 dark:text-rose-300'
                                }`}>
                                    {syncFeedback.text}
                                </div>
                            )}
                        </div>

                        {/* Actions */}
                        <div className="mt-5 flex gap-2.5">
                            <button
                                type="button"
                                onClick={handleForceSync}
                                disabled={isRefreshing}
                                className="flex-1 py-3 px-4 bg-primary-600 hover:bg-primary-700 text-white rounded-2xl font-black text-xs uppercase tracking-wider transition-all active:scale-95 disabled:opacity-50 flex items-center justify-center gap-2 shadow-lg shadow-primary-500/20"
                            >
                                <RefreshCw size={15} className={isRefreshing ? 'animate-spin' : ''} />
                                {isRefreshing ? 'Sincronizando...' : 'Sincronizar Ahora'}
                            </button>
                            <button
                                type="button"
                                onClick={() => setIsModalOpen(false)}
                                className="py-3 px-5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-2xl font-black text-xs uppercase tracking-wider transition-all active:scale-95"
                            >
                                Cerrar
                            </button>
                        </div>
                    </div>
                </div>,
                document.body
            )}
        </>
    );
}
