import { useState, useEffect } from 'react';
import {
  ArrowLeft,
  Wifi,
  Printer,
  DollarSign,
  Shield,
  Fingerprint,
  Volume2,
  VolumeX,
  Sun,
  Moon,
  RefreshCw,
  QrCode,
  CheckCircle2,
  UserCheck,
  Smartphone,
  Download,
  LogOut
} from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import mobilePrinterService from '../../services/mobilePrinterService';
import { getNativeDistributionInfo, otaUpdateService } from '../../services/otaUpdateService';
import { getLastDeviceSecuritySnapshot, runDeviceSecurityCheck } from '../../services/fleetTelemetryService';
import { getRemoteServerUrl, getSavedLanServerIp } from '../../services/api';

/**
 * Ajustes Móviles Nativos (reemplaza el monolito Settings.jsx de escritorio de 293 KB en el APK).
 * Centraliza conexión PC/QR/Funnel, impresoras térmicas (BT/BLE/USB-OTG/LAN), tasas, biometría,
 * tema, sonido, cambio rápido de cajero y actualizaciones OTA firmadas.
 */
export default function MobileSettingsView({
  T,
  isLight = false,
  setTheme,
  user,
  exchangeRate = 1,
  businessInfo = {},
  isOnline = true,
  socketConnected = false,
  isAudioMuted = false,
  toggleSoundMute,
  setIsAudioMuted,
  onBackToPOS,
  onOpenServerConfig,
  onOpenThermalPrinter,
  onOpenExchangeRate,
  onOpenBiometrics,
  onOpenSyncCenter,
  onOpenQuickCashierSwitch,
  onLogout,
  canManageSettings = true,
  showToast = () => {}
}) {
  const [autoPrint, setAutoPrint] = useState(() => {
    try {
      return localStorage.getItem('pos_mobile_auto_print') === 'true';
    } catch {
      return false;
    }
  });
  const [paperWidth, setPaperWidth] = useState(() => {
    try {
      const unified = localStorage.getItem('pos_mobile_paper_width');
      if (unified === '80mm' || unified === '58mm') return unified;
      const legacy = localStorage.getItem('pos_printer_paper_width');
      if (legacy === '80' || legacy === '80mm') {
        localStorage.setItem('pos_mobile_paper_width', '80mm');
        return '80mm';
      }
      return '58mm';
    } catch {
      return '58mm';
    }
  });
  const [printerSummary, setPrinterSummary] = useState(() => mobilePrinterService.getActivePrinterSummary());
  const [spoolerStatus, setSpoolerStatus] = useState(() => mobilePrinterService.getQueueStatus());
  const [checkingOta, setCheckingOta] = useState(false);
  const [otaChannel, setOtaChannelState] = useState(() => otaUpdateService.getChannel());
  const [distInfo, setDistInfo] = useState({ distribution: 'enterpriseDirect', httpsOnly: false, allowDirectApkDownload: true });
  const [deviceSecurity, setDeviceSecurity] = useState(() => getLastDeviceSecuritySnapshot());
  const [lanIp, setLanIp] = useState(() => getSavedLanServerIp());
  const [funnelUrl, setFunnelUrl] = useState(() => getRemoteServerUrl());
  const appVersion = String(import.meta.env.VITE_MOBILE_BUILD_VERSION || '24.4.2');

  useEffect(() => {
    setPrinterSummary(mobilePrinterService.getActivePrinterSummary());
    const unsub = mobilePrinterService.subscribeQueue((st) => {
      setSpoolerStatus(st);
      setPrinterSummary(mobilePrinterService.getActivePrinterSummary());
    });
    const refreshNetworkEndpoints = () => {
      setLanIp(getSavedLanServerIp());
      setFunnelUrl(getRemoteServerUrl());
      setPrinterSummary(mobilePrinterService.getActivePrinterSummary());
    };
    window.addEventListener('api-base-url-changed', refreshNetworkEndpoints);
    window.addEventListener('server-discovered', refreshNetworkEndpoints);
    if (Capacitor.isNativePlatform()) {
      getNativeDistributionInfo().then(setDistInfo).catch(() => {});
      runDeviceSecurityCheck().then(setDeviceSecurity).catch(() => {});
    }
    return () => {
      unsub();
      window.removeEventListener('api-base-url-changed', refreshNetworkEndpoints);
      window.removeEventListener('server-discovered', refreshNetworkEndpoints);
    };
  }, []);

  const handleToggleAutoPrint = () => {
    const next = !autoPrint;
    setAutoPrint(next);
    try {
      localStorage.setItem('pos_mobile_auto_print', next ? 'true' : 'false');
    } catch { /* noop */ }
    showToast(next ? '🖨️ Impresión automática al cobrar activada' : '🖨️ Impresión automática desactivada');
  };

  const handlePaperWidthChange = (width) => {
    const normalized = width === '80' || width === '80mm' ? '80mm' : '58mm';
    setPaperWidth(normalized);
    try {
      localStorage.setItem('pos_mobile_paper_width', normalized);
      localStorage.removeItem('pos_printer_paper_width');
    } catch { /* noop */ }
    showToast(`📏 Ancho de papel ajustado a ${normalized}`);
  };

  const handleCheckOtaNow = async () => {
    setCheckingOta(true);
    try {
      const res = await otaUpdateService.checkForUpdates({ silent: false });
      if (res?.apkUpgradeRequired) {
        showToast('⬆️ Esta versión requiere actualizar la app nativa (APK/Play Store)');
      } else if (res?.updateAvailable) {
        showToast('🚀 Nueva actualización descargada y lista para aplicar');
      } else {
        showToast('✅ Ya tienes la última versión instalada');
      }
    } catch {
      showToast('⚠️ No se pudo consultar actualizaciones ahora');
    } finally {
      setCheckingOta(false);
    }
  };

  const handleToggleOtaChannel = (nextChannel) => {
    const saved = otaUpdateService.setChannel(nextChannel);
    setOtaChannelState(saved);
    showToast(saved === 'canary' ? '🧪 Canal OTA cambiado a Canary (pilotos)' : '🛡️ Canal OTA cambiado a Estable');
  };

  const handleRetryFailedPrints = async () => {
    if (typeof mobilePrinterService.retryFailedJobs === 'function') {
      const retried = await mobilePrinterService.retryFailedJobs();
      showToast(retried > 0 ? `🖨️ Reintentando ${retried} ticket(s) pendientes...` : 'No hay tickets fallidos');
    }
  };

  const failedPrintsCount = (spoolerStatus?.recentJobs || []).filter((j) => j.status === 'failed').length;

  return (
    <div className={`flex-1 min-h-0 flex flex-col overflow-hidden w-full ${T.appBg}`}>
      {/* Header */}
      <div className={`px-3 py-2.5 border-b ${T.border} ${T.subPanelBg} flex items-center justify-between gap-2 shrink-0`}>
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={onBackToPOS}
            className={`min-h-[40px] px-2.5 rounded-xl ${T.btnGhost} border ${T.border} flex items-center gap-1 text-xs font-black cursor-pointer active:scale-95 shrink-0`}
          >
            <ArrowLeft size={14} />
            <span>POS</span>
          </button>
          <div className="min-w-0">
            <h2 className={`font-black text-sm ${T.textPrimary} truncate leading-tight`}>Ajustes del Terminal</h2>
            <p className={`text-[10px] ${T.textMuted} truncate`}>
              {businessInfo?.name || 'Isaac POS'} • {user?.name || user?.username || 'Cajero'}
            </p>
          </div>
        </div>
      </div>

      {/* Cuerpo Scrolleable */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3 custom-scrollbar">
        {/* 1. Conexión PC y 4G Funnel */}
        <section className={`rounded-2xl border ${T.border} ${T.modalCard} p-3.5 space-y-2.5`}>
          <div className="flex items-center justify-between">
            <h3 className={`text-xs font-black uppercase tracking-wider ${T.textPrimary} flex items-center gap-1.5`}>
              <Wifi size={14} className={socketConnected ? 'text-emerald-500' : 'text-amber-500'} />
              <span>Conexión Servidor PC</span>
            </h3>
            <span className={`text-[10px] font-black px-2 py-0.5 rounded-full ${
              socketConnected
                ? 'bg-emerald-500/15 text-emerald-500'
                : isOnline
                  ? 'bg-amber-500/15 text-amber-500'
                  : 'bg-rose-500/15 text-rose-500'
            }`}>
              {socketConnected ? 'Conectado' : isOnline ? 'Reintentando' : 'Offline'}
            </span>
          </div>

          <div className={`text-[11px] font-mono space-y-1 p-2.5 rounded-xl ${isLight ? 'bg-slate-100' : 'bg-slate-900/70'}`}>
            <div className="flex justify-between gap-2">
              <span className={T.textMuted}>Wi-Fi LAN:</span>
              <span className={`font-bold truncate ${T.textPrimary}`}>{lanIp || 'No configurada'}</span>
            </div>
            <div className="flex justify-between gap-2">
              <span className={T.textMuted}>Funnel 4G:</span>
              <span className={`font-bold truncate ${T.textPrimary}`}>{funnelUrl || 'No configurado'}</span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => onOpenServerConfig?.()}
              className="min-h-[44px] px-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer active:scale-95"
            >
              <QrCode size={14} />
              <span>QR / IP PC</span>
            </button>
            <button
              type="button"
              onClick={() => onOpenSyncCenter?.()}
              className={`min-h-[44px] px-3 rounded-xl border ${T.border} ${T.btnGhost} text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer active:scale-95`}
            >
              <RefreshCw size={14} />
              <span>Centro Sync</span>
            </button>
          </div>
        </section>

        {/* 2. Impresora Térmica POS */}
        <section className={`rounded-2xl border ${T.border} ${T.modalCard} p-3.5 space-y-3`}>
          <div className="flex items-center justify-between gap-2">
            <h3 className={`text-xs font-black uppercase tracking-wider ${T.textPrimary} flex items-center gap-1.5`}>
              <Printer size={14} className="text-blue-500" />
              <span>Impresora Térmica</span>
            </h3>
            <span className={`text-[10px] font-bold truncate max-w-[160px] ${
              printerSummary.configured ? 'text-emerald-500' : T.textMuted
            }`}>
              {printerSummary.label}
            </span>
          </div>

          <button
            type="button"
            onClick={() => onOpenThermalPrinter?.()}
            className="w-full min-h-[44px] px-3 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-black flex items-center justify-center gap-2 cursor-pointer active:scale-95"
          >
            <Printer size={15} />
            <span>Configurar Bluetooth / BLE / USB-OTG / Red</span>
          </button>

          <div className="flex items-center justify-between gap-2 pt-1">
            <div>
              <p className={`text-xs font-bold ${T.textPrimary}`}>Imprimir ticket automáticamente</p>
              <p className={`text-[10px] ${T.textMuted}`}>Solo al completar cobros (requiere impresora vinculada)</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={autoPrint}
              onClick={handleToggleAutoPrint}
              className={`w-12 h-7 rounded-full p-0.5 transition-colors cursor-pointer shrink-0 ${
                autoPrint ? 'bg-emerald-500' : 'bg-slate-600'
              }`}
            >
              <span
                className={`block w-6 h-6 rounded-full bg-white shadow transition-transform ${
                  autoPrint ? 'translate-x-5' : 'translate-x-0'
                }`}
              />
            </button>
          </div>

          <div className="flex items-center justify-between gap-2">
            <span className={`text-xs font-bold ${T.textPrimary}`}>Ancho de papel térmico</span>
            <div className="flex gap-1.5">
              {['58mm', '80mm'].map((w) => (
                <button
                  key={w}
                  type="button"
                  onClick={() => handlePaperWidthChange(w)}
                  className={`min-h-[44px] px-3 rounded-xl text-xs font-black cursor-pointer ${
                    paperWidth === w
                      ? 'bg-blue-600 text-white'
                      : `border ${T.border} ${T.btnGhost}`
                  }`}
                >
                  {w}
                </button>
              ))}
            </div>
          </div>

          {failedPrintsCount > 0 && (
            <button
              type="button"
              onClick={handleRetryFailedPrints}
              className="w-full min-h-[40px] px-3 rounded-xl bg-amber-500/15 border border-amber-500/35 text-amber-500 text-xs font-black flex items-center justify-center gap-1.5 cursor-pointer"
            >
              <RefreshCw size={13} />
              <span>Reintentar {failedPrintsCount} ticket(s) en cola persistente</span>
            </button>
          )}
        </section>

        {/* 3. Tasa de Cambio, Seguridad y Cajero */}
        <section className={`rounded-2xl border ${T.border} ${T.modalCard} p-3.5 space-y-2.5`}>
          <h3 className={`text-xs font-black uppercase tracking-wider ${T.textPrimary} flex items-center gap-1.5`}>
            <Shield size={14} className="text-purple-500" />
            <span>Operación y Seguridad</span>
          </h3>

          <div className="grid grid-cols-1 gap-2">
            <button
              type="button"
              disabled={!canManageSettings}
              onClick={() => {
                if (!canManageSettings) {
                  showToast('🔒 Solo un supervisor o administrador puede modificar la tasa de cambio');
                  return;
                }
                onOpenExchangeRate?.();
              }}
              className={`min-h-[44px] px-3 rounded-xl border ${T.border} ${T.btnGhost} flex items-center justify-between text-xs font-bold ${
                canManageSettings ? 'cursor-pointer active:scale-[0.99]' : 'opacity-70 cursor-not-allowed'
              }`}
            >
              <span className="flex items-center gap-2">
                <DollarSign size={15} className="text-emerald-500" />
                <span>Tasa de Cambio Activa</span>
              </span>
              <span className="flex items-center gap-1.5">
                {!canManageSettings && (
                  <span className={`text-[9px] font-black uppercase px-1.5 py-0.5 rounded ${T.textMuted} border ${T.border}`}>
                    Solo lectura
                  </span>
                )}
                <span className="font-mono font-black text-emerald-500">Bs. {Number(exchangeRate || 1).toFixed(2)}</span>
              </span>
            </button>

            {onOpenQuickCashierSwitch && (
              <button
                type="button"
                onClick={() => onOpenQuickCashierSwitch()}
                className={`min-h-[44px] px-3 rounded-xl border ${T.border} ${T.btnGhost} flex items-center justify-between text-xs font-bold cursor-pointer active:scale-[0.99]`}
              >
                <span className="flex items-center gap-2">
                  <UserCheck size={15} className="text-indigo-500" />
                  <span>Cambio Rápido de Cajero (PIN)</span>
                </span>
                <span className={`text-[10px] font-black uppercase ${T.textMuted}`}>Cambiar</span>
              </button>
            )}

            <button
              type="button"
              onClick={() => onOpenBiometrics?.()}
              className={`min-h-[44px] px-3 rounded-xl border ${T.border} ${T.btnGhost} flex items-center justify-between text-xs font-bold cursor-pointer active:scale-[0.99]`}
            >
              <span className="flex items-center gap-2">
                <Fingerprint size={15} className="text-blue-500" />
                <span>Acceso Biométrico (Huella / Face)</span>
              </span>
              <span className={`text-[10px] font-black uppercase ${T.textMuted}`}>Configurar</span>
            </button>

            {onLogout && (
              <button
                type="button"
                onClick={() => onLogout()}
                className="min-h-[44px] px-3 rounded-xl border border-rose-500/35 bg-rose-500/12 hover:bg-rose-500/20 text-rose-500 flex items-center justify-between text-xs font-black cursor-pointer active:scale-[0.99]"
              >
                <span className="flex items-center gap-2">
                  <LogOut size={15} />
                  <span>Cerrar Sesión</span>
                </span>
                <span className="text-[10px] font-black uppercase">Salir</span>
              </button>
            )}
          </div>
        </section>

        {/* 4. Apariencia, Audio y Actualizaciones OTA */}
        <section className={`rounded-2xl border ${T.border} ${T.modalCard} p-3.5 space-y-2.5`}>
          <h3 className={`text-xs font-black uppercase tracking-wider ${T.textPrimary} flex items-center gap-1.5`}>
            <Smartphone size={14} className="text-slate-400" />
            <span>Interfaz y Actualizaciones</span>
          </h3>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              onClick={() => setTheme?.(isLight ? 'dark' : 'studio')}
              className={`min-h-[44px] px-3 rounded-xl border ${T.border} ${T.btnGhost} text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-95`}
            >
              {isLight ? <Moon size={14} /> : <Sun size={14} />}
              <span>{isLight ? 'Modo Oscuro' : 'Modo Claro'}</span>
            </button>

            <button
              type="button"
              onClick={() => {
                const nextMuted = toggleSoundMute ? toggleSoundMute() : !isAudioMuted;
                setIsAudioMuted?.(nextMuted);
                showToast(nextMuted ? '🔇 Sonidos silenciados' : '🔊 Sonidos de escáner activos');
              }}
              className={`min-h-[44px] px-3 rounded-xl border ${T.border} ${T.btnGhost} text-xs font-bold flex items-center justify-center gap-1.5 cursor-pointer active:scale-95`}
            >
              {isAudioMuted ? <VolumeX size={14} className="text-rose-400" /> : <Volume2 size={14} className="text-emerald-500" />}
              <span>{isAudioMuted ? 'Silenciado' : 'Audio Activo'}</span>
            </button>
          </div>

          <div className="flex items-center justify-between pt-1 gap-2">
            <span className={`text-[11px] font-bold ${T.textSecondary}`}>Canal de Rollout OTA</span>
            <div className="flex items-center gap-1.5">
              {['stable', 'canary'].map((ch) => (
                <button
                  key={ch}
                  type="button"
                  onClick={() => handleToggleOtaChannel(ch)}
                  className={`min-h-[34px] px-2.5 rounded-lg text-[11px] font-black cursor-pointer ${
                    otaChannel === ch
                      ? 'bg-indigo-600 text-white'
                      : `border ${T.border} ${T.btnGhost}`
                  }`}
                >
                  {ch === 'stable' ? 'Estable' : 'Canary'}
                </button>
              ))}
            </div>
          </div>

          {deviceSecurity?.checked && (
            <div className={`text-[11px] px-2.5 py-1.5 rounded-xl border ${
              deviceSecurity.isSecureEnvironment
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-500'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-500'
            }`}>
              {deviceSecurity.isSecureEnvironment
                ? `🛡️ Integridad verificada${deviceSecurity.strongBoxSupported ? ' · StrongBox' : ' · Keystore TEE'} · SQLite AES-256`
                : '⚠️ Entorno modificado detectado (root/depuración). Refuerza seguridad del terminal.'}
            </div>
          )}

          <div className="flex items-center justify-between pt-1 text-[11px] gap-2">
            <span className={`font-mono ${T.textMuted} flex items-center gap-1 truncate`}>
              <CheckCircle2 size={12} className="text-emerald-500 shrink-0" />
              v{appVersion} · {distInfo.distribution === 'playStore' ? 'Play Store' : 'Directo'}
            </span>
            <div className="flex items-center gap-1.5 shrink-0">
              {distInfo.distribution === 'playStore' && (
                <button
                  type="button"
                  onClick={() => otaUpdateService.checkPlayStoreUpdate({ immediate: false }).then((r) => {
                    showToast(r?.updateAvailable ? '📲 Actualización disponible en Google Play' : '✅ App al día en Google Play');
                  })}
                  className="min-h-[38px] px-2.5 rounded-xl bg-blue-500/15 hover:bg-blue-500/25 border border-blue-500/30 text-blue-500 text-xs font-black cursor-pointer"
                >
                  Play Store
                </button>
              )}
              <button
                type="button"
                disabled={checkingOta}
                onClick={handleCheckOtaNow}
                className="min-h-[38px] px-3 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-emerald-500 text-xs font-black flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                {checkingOta ? <RefreshCw size={12} className="animate-spin" /> : <Download size={12} />}
                <span>Buscar OTA</span>
              </button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
