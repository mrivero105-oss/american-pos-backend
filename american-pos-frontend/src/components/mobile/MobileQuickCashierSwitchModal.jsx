import { useState, useEffect } from 'react';
import { X, UserCheck, Lock, Delete, RefreshCw } from 'lucide-react';
import { Capacitor } from '@capacitor/core';
import api, { PosNativeHardware } from '../../services/api';

const CACHED_CASHIERS_KEY = 'isaac_pos_cached_cashiers';

/**
 * Cambio Rápido de Cajero por PIN (4-6 dígitos) sin cerrar la app ni purgar el catálogo offline.
 * Muestra los cajeros activos del negocio y autentica directamente con AuthProvider.login().
 */
export default function MobileQuickCashierSwitchModal({
  isOpen,
  onClose,
  currentUser,
  onLoginWithPin,
  T,
  isLight = false,
  showToast = () => {},
  triggerHaptic = () => {}
}) {
  const [cashiers, setCashiers] = useState([]);
  const [selectedCashier, setSelectedCashier] = useState(null);
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    if (Capacitor.isNativePlatform()) {
      PosNativeHardware?.setScreenSecure?.({ secure: true, enabled: true }).catch(() => {});
    }
    setPin('');
    setError('');
    setSelectedCashier(null);

    let cached = [];
    try {
      const raw = localStorage.getItem(CACHED_CASHIERS_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) cached = parsed;
    } catch { /* noop */ }
    if (cached.length > 0) setCashiers(cached);

    api.get('/auth/public-cashiers', { timeout: 3000 })
      .then((res) => {
        const list = Array.isArray(res.data) ? res.data : (Array.isArray(res.data?.cashiers) ? res.data.cashiers : []);
        if (list.length > 0) {
          setCashiers(list);
          try { localStorage.setItem(CACHED_CASHIERS_KEY, JSON.stringify(list)); } catch { /* noop */ }
        }
      })
      .catch(() => {});

    return () => {
      if (Capacitor.isNativePlatform()) {
        PosNativeHardware?.setScreenSecure?.({ secure: false, enabled: false }).catch(() => {});
      }
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleDigit = (d) => {
    if (pin.length >= 8 || isSubmitting) return;
    triggerHaptic(10);
    setError('');
    setPin((prev) => prev + String(d));
  };

  const handleBackspace = () => {
    triggerHaptic(8);
    setPin((prev) => prev.slice(0, -1));
  };

  const handleConfirmSwitch = async (e) => {
    if (e?.preventDefault) e.preventDefault();
    if (!selectedCashier) {
      setError('Selecciona el cajero que toma el turno.');
      return;
    }
    if (!pin.trim()) {
      setError('Ingresa el PIN o clave del cajero.');
      return;
    }
    setIsSubmitting(true);
    setError('');
    try {
      const result = await onLoginWithPin(selectedCashier.username, pin.trim());
      if (result?.success === false || result?.error) {
        setError(result?.error || 'PIN o clave incorrectos.');
        setPin('');
      } else {
        showToast(`👤 Turno cambiado a ${selectedCashier.name || selectedCashier.username}`);
        onClose();
      }
    } catch (err) {
      setError(err?.response?.data?.error || err?.message || 'PIN incorrecto.');
      setPin('');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[95] bg-black/80 flex items-end sm:items-center justify-center p-2 sm:p-4 animate-fadeIn"
      style={{ paddingBottom: 'max(0.5rem, env(safe-area-inset-bottom, 0px))' }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Cambio Rápido de Cajero"
        className={`w-full max-w-sm ${T.modalCard} border ${T.border} rounded-2xl p-4 shadow-2xl space-y-3.5 max-h-[92dvh] overflow-y-auto`}
      >
        <div className="flex items-center justify-between border-b pb-2.5">
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 rounded-xl bg-indigo-500/20 text-indigo-400 flex items-center justify-center">
              <UserCheck size={18} />
            </div>
            <div>
              <h3 className={`text-xs font-black uppercase tracking-wider ${T.textPrimary}`}>
                Cambio Rápido de Cajero
              </h3>
              <p className={`text-[10px] ${T.textMuted}`}>
                Actual: {currentUser?.name || currentUser?.username || 'Cajero'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Cerrar cambio de cajero"
            className="min-w-[44px] min-h-[44px] rounded-xl flex items-center justify-center text-slate-400 hover:text-white cursor-pointer"
          >
            <X size={18} />
          </button>
        </div>

        {/* Lista de Cajeros */}
        <div className="space-y-1.5">
          <span className={`text-[10px] font-black uppercase tracking-wider ${T.textSecondary} block`}>
            1. Selecciona el cajero:
          </span>
          {cashiers.length === 0 ? (
            <p className={`text-xs ${T.textMuted} py-2`}>
              No hay otros cajeros cargados en caché todavía.
            </p>
          ) : (
            <div className="grid grid-cols-2 gap-1.5 max-h-32 overflow-y-auto">
              {cashiers.map((c) => {
                const isSelected = selectedCashier?.username === c.username;
                const isCurrent = String(currentUser?.username || '').toLowerCase() === String(c.username || '').toLowerCase();
                return (
                  <button
                    key={c.id || c.username}
                    type="button"
                    onClick={() => {
                      triggerHaptic(10);
                      setSelectedCashier(c);
                      setError('');
                    }}
                    className={`min-h-[44px] px-2.5 py-2 rounded-xl border text-left transition-all cursor-pointer active:scale-95 ${
                      isSelected
                        ? 'bg-indigo-600 text-white border-indigo-400 shadow-sm'
                        : `${T.btnGhost} ${T.border} ${T.textPrimary}`
                    }`}
                  >
                    <span className="text-xs font-black block truncate">{c.name || c.username}</span>
                    <span className={`text-[9.5px] block truncate ${isSelected ? 'text-indigo-100' : T.textMuted}`}>
                      {isCurrent ? 'Activo ahora' : (c.role || 'Cajero')}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Display PIN + Teclado Numérico Ergonómico ≥44px */}
        <div className="space-y-2">
          <div className={`flex items-center justify-between px-3 min-h-[46px] rounded-xl border ${T.border} ${isLight ? 'bg-slate-100' : 'bg-slate-900'}`}>
            <div className="flex items-center gap-2">
              <Lock size={14} className="text-indigo-400" />
              <span className="font-mono text-base font-black tracking-[0.35em]">
                {pin ? '•'.repeat(pin.length) : <span className={`tracking-normal text-xs font-sans font-semibold ${T.textMuted}`}>Ingresa PIN...</span>}
              </span>
            </div>
            {pin && (
              <button
                type="button"
                onClick={handleBackspace}
                aria-label="Borrar dígito"
                className="min-w-[36px] min-h-[36px] flex items-center justify-center text-slate-400 hover:text-rose-400 cursor-pointer"
              >
                <Delete size={16} />
              </button>
            )}
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            {[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => (
              <button
                key={n}
                type="button"
                onClick={() => handleDigit(n)}
                className={`min-h-[46px] rounded-xl border ${T.border} ${T.btnGhost} font-mono text-base font-black active:scale-95 cursor-pointer`}
              >
                {n}
              </button>
            ))}
            <button
              type="button"
              onClick={() => setPin('')}
              className={`min-h-[46px] rounded-xl border ${T.border} ${T.btnGhost} text-xs font-black text-rose-400 active:scale-95 cursor-pointer`}
            >
              Limpiar
            </button>
            <button
              type="button"
              onClick={() => handleDigit(0)}
              className={`min-h-[46px] rounded-xl border ${T.border} ${T.btnGhost} font-mono text-base font-black active:scale-95 cursor-pointer`}
            >
              0
            </button>
            <button
              type="button"
              disabled={isSubmitting || !selectedCashier || !pin}
              onClick={handleConfirmSwitch}
              className="min-h-[46px] rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-black uppercase active:scale-95 cursor-pointer flex items-center justify-center gap-1"
            >
              {isSubmitting ? <RefreshCw size={14} className="animate-spin" /> : 'Entrar'}
            </button>
          </div>
        </div>

        {error && (
          <p className="text-xs font-bold text-rose-400 bg-rose-500/10 border border-rose-500/30 rounded-xl p-2 text-center">
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
