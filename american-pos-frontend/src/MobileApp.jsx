import { useState, useEffect, useRef, Suspense, lazy } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { Routes, Route } from 'react-router-dom';
import { LazyMotion, domAnimation } from 'framer-motion';
import toast, { Toaster, ToastBar } from 'react-hot-toast';
import SplashScreen from './components/SplashScreen';
import { syncManager } from './services/syncManager';
import { useAuth } from './hooks/AuthContext';
import { useTheme } from './hooks/ThemeContext';
import { otaUpdateService } from './services/otaUpdateService';
import { initFleetTelemetry } from './services/fleetTelemetryService';
import { recordDiagnosticEvent } from './services/mobileDiagnosticsService';
import lanSyncService from './services/lanSyncService';
import api, { getBaseUrl, PosNativeHardware } from './services/api';
import { Capacitor } from '@capacitor/core';
import { syncRuntimeCloudConfigFromServer } from './config/supabaseConfig';
import { useMobileKeyboardViewport } from './hooks/useMobileKeyboardViewport';

const MobilePOSSimulator = lazy(() => import('./pages/MobilePOSSimulator'));
const LockScreen = lazy(() => import('./components/LockScreen'));
const ActivationPortal = lazy(() => import('./components/ActivationPortal'));

function MobileToastItem({ toast: t }) {
  const handleDismiss = (e) => {
    if (e) e.stopPropagation();
    toast.dismiss(t.id);
  };

  return (
    <ToastBar toast={t} style={{ ...t.style }}>
      {({ icon, message }) => (
        <div
          className="flex items-center gap-2.5 w-full cursor-pointer select-none"
          onClick={handleDismiss}
          title="Toca para descartar"
        >
          <div className="shrink-0">{icon}</div>
          <div className="flex-1 text-xs font-bold leading-snug">{message}</div>
          {t.type !== 'loading' && (
            <button
              type="button"
              onClick={handleDismiss}
              className="p-1 -mr-1 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:hover:text-white dark:hover:bg-white/10 active:scale-90 transition-all cursor-pointer shrink-0"
              title="Cerrar notificación"
            >
              <X size={15} />
            </button>
          )}
        </div>
      )}
    </ToastBar>
  );
}

/**
 * Contenedor raíz exclusivo para la versión móvil nativa (Android APK / OTA).
 * 100% aislado de POS.jsx y de la arquitectura Desktop para lograr arranque instantáneo
 * y menor huella de memoria RAM en dispositivos móviles.
 */
export default function MobileApp() {
  // Instancia raíz de teclado virtual (mantiene --isaac-keyboard-overlap activo en los 16 módulos ERP)
  useMobileKeyboardViewport({ enabled: true });

  const { theme } = useTheme();
  const isDark = theme === 'dark' || theme === '2025' || theme === 'glass' || theme === 'oled' || theme === 'titanium';
  const {
    isLocked,
    user,
    loading: authLoading,
    appUnlock,
    logout,
    isActivated,
    machineId,
    licenseInfo,
    licenseLoading,
    setIsActivated,
    checkLicense
  } = useAuth();

  const [showSplash, setShowSplash] = useState(true);
  const [otaReadyVersion, setOtaReadyVersion] = useState(() => (
    otaUpdateService.isUpdateReady() ? (otaUpdateService.getNewVersion() || 'nueva') : null
  ));
  const [otaBannerDismissed, setOtaBannerDismissed] = useState(false);
  const [isApplyingOta, setIsApplyingOta] = useState(false);
  const [upgradeRequiredNotice, setUpgradeRequiredNotice] = useState(null);
  const otaInitDoneRef = useRef(false);

  useEffect(() => {
    const unsubOta = otaUpdateService.subscribeUpdateReady(({ ready, version }) => {
      if (ready) {
        setOtaReadyVersion(version || 'nueva');
        setOtaBannerDismissed(false);
      }
    });
    const handleUpgradeRequired = (evt) => {
      const detail = evt?.detail || {};
      setUpgradeRequiredNotice({
        message: detail.message || 'Se requiere actualizar la app móvil para mantener compatibilidad con el servidor.',
        distribution: detail.distribution || localStorage.getItem('isaac_pos_distribution_channel') || 'enterpriseDirect',
        requiredApkVersionCode: detail.requiredApkVersionCode || detail.minApkVersionCode || null
      });
    };
    window.addEventListener('isaac-api-upgrade-required', handleUpgradeRequired);
    window.addEventListener('isaac-apk-upgrade-required', handleUpgradeRequired);

    // Garantizar una única interfaz en Online y Offline dentro del APK nativo:
    // Desregistrar cualquier Service Worker heredado que sirva shells antiguos en modo sin red.
    if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistrations().then((registrations) => {
        for (const reg of registrations) {
          reg.unregister().catch(() => {});
        }
      }).catch(() => {});
    }
    if (typeof window !== 'undefined' && 'caches' in window) {
      caches.keys().then((names) => {
        for (const name of names) {
          if (!name.includes('isaac-pos-img')) {
            caches.delete(name).catch(() => {});
          }
        }
      }).catch(() => {});
    }
    const syncCloudFromActiveServer = (event) => {
      const targetUrl = event?.detail?.baseUrl || event?.detail?.url || api?.defaults?.baseURL || getBaseUrl();
      if (targetUrl) {
        syncRuntimeCloudConfigFromServer(targetUrl).catch(() => {});
      }
    };
    syncCloudFromActiveServer();
    const handleSqliteDecryptError = (ev) => {
      const storeName = ev?.detail?.storeName || 'local';
      const count = Number(ev?.detail?.decryptErrors || 1);
      recordDiagnosticEvent('storage', 'error', `Error de descifrado SQLite en ${storeName} (${count} registro(s))`, ev?.detail);
      toast.error(`⚠️ ${count} registro(s) local(es) en "${storeName}" no pudieron descifrarse. Revisa Centro de Sync.`, {
        id: `sqlite-decrypt-${storeName}`,
        duration: 6000
      });
    };
    const handleSqliteEncryptError = (ev) => {
      const storeName = ev?.detail?.storeName || 'local';
      recordDiagnosticEvent('storage', 'error', `Keystore Android no disponible al cifrar ${storeName}`, ev?.detail);
      toast.error('🔒 Error de cifrado local (AndroidKeyStore). Bloquea/desbloquea tu teléfono e intenta de nuevo.', {
        id: 'sqlite-encrypt-error',
        duration: 7000
      });
    };

    window.addEventListener('isaac-sqlite-decrypt-error', handleSqliteDecryptError);
    window.addEventListener('isaac-sqlite-encrypt-error', handleSqliteEncryptError);
    window.addEventListener('server-discovered', syncCloudFromActiveServer);
    window.addEventListener('api-base-url-changed', syncCloudFromActiveServer);

    return () => {
      unsubOta();
      window.removeEventListener('isaac-api-upgrade-required', handleUpgradeRequired);
      window.removeEventListener('isaac-apk-upgrade-required', handleUpgradeRequired);
      window.removeEventListener('isaac-sqlite-decrypt-error', handleSqliteDecryptError);
      window.removeEventListener('isaac-sqlite-encrypt-error', handleSqliteEncryptError);
      window.removeEventListener('server-discovered', syncCloudFromActiveServer);
      window.removeEventListener('api-base-url-changed', syncCloudFromActiveServer);
    };
  }, []);

  // Confirmar notifyAppReady() ante CapacitorUpdater únicamente cuando licencia y sesión ya hidrataron
  // sin caer en ErrorBoundary, preservando el rollback automático real de Capgo ante bundles defectuosos.
  useEffect(() => {
    if (otaInitDoneRef.current) return;
    if (licenseLoading || authLoading) return;
    otaInitDoneRef.current = true;
    otaUpdateService.init().catch(() => {});
    initFleetTelemetry().catch(() => {});
  }, [licenseLoading, authLoading]);

  // Activar FLAG_SECURE en pantallas sensibles (LockScreen / ActivationPortal) y ajustar FLAG_KEEP_SCREEN_ON
  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const isSensitiveScreen = Boolean(isLocked || !isActivated);
    PosNativeHardware?.setScreenSecure?.({ secure: isSensitiveScreen, enabled: isSensitiveScreen }).catch(() => {});
    PosNativeHardware?.setKeepScreenOn?.({ enabled: !isSensitiveScreen }).catch(() => {});
  }, [isLocked, isActivated]);

  useEffect(() => {
    if (user) {
      try {
        lanSyncService.init();
      } catch (err) {
        console.warn('[MobileApp] Error al inicializar lanSyncService:', err);
      }
    } else {
      try {
        lanSyncService.stop();
      } catch (err) {
        console.warn('[MobileApp] Error al detener lanSyncService:', err);
      }
    }
  }, [user]);

  useEffect(() => {
    const handleOfflineSalesSynced = (e) => {
      const count = e.detail?.count || 1;
      toast.success(`⚡ ¡${count} venta(s) fuera de línea sincronizada(s) con éxito!`, {
        id: 'offline-synced-toast',
        duration: 4500
      });
    };
    window.addEventListener('offline-sales-synced', handleOfflineSalesSynced);

    let stopSync = () => {};
    if (!isLocked) {
      stopSync = syncManager.startAutoSync(20000);
    }

    return () => {
      window.removeEventListener('offline-sales-synced', handleOfflineSalesSynced);
      stopSync();
    };
  }, [isLocked]);

  return (
    <LazyMotion features={domAnimation}>
      <Toaster
        position="top-center"
        containerStyle={{
          top: 'calc(env(safe-area-inset-top, 0px) + 12px)',
          left: 12,
          right: 12,
          bottom: 'calc(env(safe-area-inset-bottom, 0px) + 12px)',
          zIndex: 2147483647
        }}
        toastOptions={{
          duration: 3500,
          success: { duration: 3000 },
          error: { duration: 4000 },
          style: {
            background: isDark ? '#1e293b' : '#ffffff',
            color: isDark ? '#ffffff' : '#0f172a',
            borderRadius: '1rem',
            border: isDark ? '1px solid rgba(255,255,255,0.15)' : '1px solid #e2e8f0',
            fontSize: '13px',
            fontWeight: '600',
            boxShadow: isDark
              ? '0 20px 25px -5px rgba(0, 0, 0, 0.4), 0 10px 10px -5px rgba(0, 0, 0, 0.3)'
              : '0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)',
            maxWidth: '420px',
            cursor: 'pointer'
          }
        }}
      >
        {(t) => <MobileToastItem toast={t} />}
      </Toaster>

      {showSplash && <SplashScreen onFinished={() => setShowSplash(false)} minDuration={200} />}

      {/* Contenedor apilado sin solapamiento para banners OTA y Upgrade nativo */}
      {!showSplash && (upgradeRequiredNotice || (otaReadyVersion && !otaBannerDismissed)) && (
        <div
          className="fixed left-3 right-3 z-[2147483641] flex flex-col gap-2 max-w-md mx-auto pointer-events-none"
          style={{ top: 'calc(env(safe-area-inset-top, 0px) + 8px)' }}
        >
          {upgradeRequiredNotice && (
            <div
              className="pointer-events-auto flex items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-amber-600 text-white shadow-2xl border border-amber-300/60"
              role="alert"
            >
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-black leading-tight">
                  Actualización de aplicación requerida
                </p>
                <p className="text-[10px] text-amber-50 leading-tight mt-0.5">
                  {upgradeRequiredNotice.message}
                </p>
              </div>
              {upgradeRequiredNotice.distribution === 'playStore' && (
                <button
                  type="button"
                  onClick={() => otaUpdateService.checkPlayStoreUpdate({ immediate: true }).catch(() => {})}
                  className="px-2.5 py-1.5 rounded-lg bg-white text-amber-900 font-black text-[10px] uppercase tracking-wider shrink-0 cursor-pointer"
                >
                  Google Play
                </button>
              )}
              <button
                type="button"
                onClick={() => setUpgradeRequiredNotice(null)}
                aria-label="Cerrar aviso de actualización"
                className="p-1 rounded-lg text-amber-100 hover:text-white hover:bg-white/15 cursor-pointer shrink-0"
              >
                <X size={15} />
              </button>
            </div>
          )}

          {otaReadyVersion && !otaBannerDismissed && (
            <div
              className="pointer-events-auto flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-emerald-600 text-white shadow-2xl border border-emerald-400/50"
              role="status"
            >
              <div className="min-w-0 flex-1">
                <p className="text-[11px] font-black leading-tight truncate">
                  🚀 Actualización lista (v{String(otaReadyVersion).split('.').slice(-1)[0] || otaReadyVersion})
                </p>
                <p className="text-[10px] text-emerald-100 leading-tight truncate">
                  Firma verificada • Aplica al instante
                </p>
              </div>
              <button
                type="button"
                disabled={isApplyingOta}
                onClick={async () => {
                  setIsApplyingOta(true);
                  try {
                    await otaUpdateService.applyAndReload();
                  } catch {
                    setIsApplyingOta(false);
                  }
                }}
                className="px-3 py-1.5 rounded-lg bg-white text-emerald-900 hover:bg-emerald-50 font-black text-[11px] uppercase tracking-wider shrink-0 cursor-pointer active:scale-95 transition-transform disabled:opacity-60 flex items-center gap-1"
              >
                {isApplyingOta && <RefreshCw size={12} className="animate-spin" />}
                <span>Reiniciar y aplicar</span>
              </button>
              <button
                type="button"
                onClick={() => setOtaBannerDismissed(true)}
                aria-label="Posponer actualización"
                className="p-1 rounded-lg text-emerald-100 hover:text-white hover:bg-white/15 cursor-pointer shrink-0"
              >
                <X size={15} />
              </button>
            </div>
          )}
        </div>
      )}

      {licenseLoading || authLoading ? (
        <div className="fixed inset-0 bg-slate-950 flex flex-col items-center justify-center gap-4">
          <RefreshCw className="animate-spin text-blue-500" size={40} />
          <p className="text-slate-500 font-bold uppercase tracking-[0.2em] text-[10px]">
            {licenseLoading ? 'Verificando Licencia...' : 'Verificando Sesión...'}
          </p>
        </div>
      ) : (
        <Suspense
          fallback={
            <div className="fixed inset-0 bg-slate-950 flex flex-col items-center justify-center gap-3">
              <RefreshCw className="animate-spin text-blue-500" size={32} />
              <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">
                Iniciando Terminal Móvil...
              </span>
            </div>
          }
        >
          {!isActivated ? (
            <ActivationPortal
              machineId={machineId}
              licenseInfo={licenseInfo}
              onActivated={async () => {
                setIsActivated(true);
                if (checkLicense) await checkLicense();
              }}
            />
          ) : isLocked && user ? (
            <LockScreen user={user} onUnlock={appUnlock} onLogout={logout} />
          ) : (
            <Routes>
              <Route path="/mobile" element={<MobilePOSSimulator />} />
              <Route path="/mobile-pos" element={<MobilePOSSimulator />} />
              <Route path="/login" element={<MobilePOSSimulator />} />
              <Route path="*" element={<MobilePOSSimulator />} />
            </Routes>
          )}
        </Suspense>
      )}
    </LazyMotion>
  );
}
