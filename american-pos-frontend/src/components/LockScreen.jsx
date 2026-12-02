import { useState, useEffect, useCallback, useRef } from 'react';
import { Lock, Unlock, LogOut, Fingerprint, Eye, EyeOff } from 'lucide-react';
import biometricService from '../services/biometricService';
import { useMobileKeyboardViewport } from '../hooks/useMobileKeyboardViewport';

const MAX_ATTEMPTS = 5;
const LOCKOUT_SECONDS = 60;

const LockScreen = ({ user, onUnlock, onLogout }) => {
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [failedAttempts, setFailedAttempts] = useState(0);
  const [lockoutUntil, setLockoutUntil] = useState(0);
  const [secondsLeft, setSecondsLeft] = useState(0);
  const [hasBiometrics, setHasBiometrics] = useState(false);
  const [isWritingPin, setIsWritingPin] = useState(false);
  const inputRef = useRef(null);
  const blurDebounceRef = useRef(null);
  const prevNativeKbRef = useRef(false);
  const {
    isKeyboardOpen,
    nativeKeyboardVisible,
    modalOverlayStyle,
    scrollFieldIntoView
  } = useMobileKeyboardViewport({ enabled: true });

  const isCompactLockMode = isKeyboardOpen || isWritingPin;

  useEffect(() => () => {
    if (blurDebounceRef.current) {
      clearTimeout(blurDebounceRef.current);
    }
  }, []);

  useEffect(() => {
    const wasVisible = prevNativeKbRef.current;
    prevNativeKbRef.current = nativeKeyboardVisible;
    if (wasVisible && !nativeKeyboardVisible) {
      if (blurDebounceRef.current) {
        clearTimeout(blurDebounceRef.current);
        blurDebounceRef.current = null;
      }
      setIsWritingPin(false);
      if (typeof document !== 'undefined' && document.activeElement === inputRef.current) {
        inputRef.current?.blur?.();
      }
    }
  }, [nativeKeyboardVisible]);

  useEffect(() => {
    document.body.dataset.screenLocked = 'true';
    biometricService.checkSupport().then(supported => {
      if (!supported) {
        setHasBiometrics(false);
        return;
      }
      const enrolledCred = biometricService.getEnrolledCredential?.();
      const matchesUser = Boolean(
        enrolledCred?.keyAlias &&
        (!user?.id || !enrolledCred.userId || String(enrolledCred.userId) === String(user.id))
      );
      setHasBiometrics(matchesUser);
    });
    return () => {
      delete document.body.dataset.screenLocked;
    };
  }, [user?.id]);

  useEffect(() => {
    if (!lockoutUntil) {
      setSecondsLeft(0);
      return undefined;
    }

    const tick = () => {
      const remaining = Math.max(0, Math.ceil((lockoutUntil - Date.now()) / 1000));
      setSecondsLeft(remaining);
      if (remaining === 0) {
        setLockoutUntil(0);
        setFailedAttempts(0);
        setError('');
      }
    };

    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [lockoutUntil]);

  const isLockedOut = lockoutUntil > Date.now();

  const handleUnlockAttempt = useCallback(async (valueToVerify) => {
    const val = valueToVerify ?? password;
    if (isLockedOut || loading || !val) return;

    setLoading(true);
    setError('');

    try {
      const result = await onUnlock(val);
      if (result?.success) {
        setPassword('');
        setFailedAttempts(0);
        return;
      }

      const nextAttempts = failedAttempts + 1;
      setFailedAttempts(nextAttempts);
      setPassword('');

      if (nextAttempts >= MAX_ATTEMPTS) {
        setLockoutUntil(Date.now() + LOCKOUT_SECONDS * 1000);
        setError(`Demasiados intentos. Espera ${LOCKOUT_SECONDS} segundos.`);
      } else {
        setError(result?.message || 'PIN o contraseña incorrecta');
      }
    } catch {
      setError('Error al verificar la clave');
      setPassword('');
    } finally {
      setLoading(false);
      inputRef.current?.focus();
    }
  }, [isLockedOut, loading, password, onUnlock, failedAttempts]);

  const handleSubmit = (e) => {
    e.preventDefault();
    handleUnlockAttempt();
  };

  const handleBiometricUnlock = async () => {
    if (isLockedOut || loading) return;
    setError('');
    try {
      setLoading(true);
      const enrolledCred = biometricService.getEnrolledCredential();
      if (!enrolledCred?.keyAlias || (user?.id && enrolledCred.userId && String(enrolledCred.userId) !== String(user.id))) {
        setError('La huella almacenada no coincide con el usuario activo o requiere re-registro v2. Ingresa tu PIN o contraseña.');
        return;
      }

      const result = await onUnlock(null, true);
      if (!result?.success) {
        setError(result?.message || 'Error al restaurar sesión con huella');
      }
    } catch (err) {
      setError(err.message || 'Verificación biométrica no completada');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      data-lock-compact={isCompactLockMode ? 'true' : 'false'}
      style={{
        paddingTop: isCompactLockMode ? 'max(0.75rem, env(safe-area-inset-top, 0px))' : undefined,
        ...modalOverlayStyle
      }}
      className={`fixed inset-0 z-[10000] bg-slate-950/80 backdrop-blur-md flex ${
        isCompactLockMode ? 'items-start' : 'items-center'
      } justify-center p-3 sm:p-4 overflow-y-auto overscroll-contain animate-in fade-in duration-200`}
    >
      <div className={`max-w-sm w-full ${isCompactLockMode ? 'mt-1 p-4' : 'my-auto p-6'} bg-white dark:bg-slate-900 rounded-xl shadow-xl text-center border border-slate-200 dark:border-slate-800 relative overflow-hidden transition-all duration-150`}>
        <div className="relative z-10">
          {!isCompactLockMode && (
            <div className="w-12 h-12 bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 rounded-lg flex items-center justify-center mx-auto mb-3 border border-slate-200 dark:border-slate-700">
              <Lock size={24} />
            </div>
          )}

          <h1 className={`${isCompactLockMode ? 'text-base' : 'text-lg'} font-bold text-slate-900 dark:text-white mb-0.5 tracking-tight`}>Caja Bloqueada</h1>
          <p className={`text-slate-500 dark:text-slate-400 text-xs ${isCompactLockMode ? 'mb-2.5' : 'mb-4'} font-normal`}>
            Cajero: <span className="text-slate-800 dark:text-slate-200 font-semibold">{user?.name || user?.username || 'Usuario'}</span>
          </p>

          <form onSubmit={handleSubmit} className={isCompactLockMode ? 'space-y-2.5' : 'space-y-3.5'}>
            <div className="relative">
              <input
                ref={inputRef}
                type={showPassword ? 'text' : 'password'}
                enterKeyHint="go"
                value={password}
                onChange={(e) => {
                  setError('');
                  setPassword(e.target.value);
                }}
                onFocus={() => {
                  if (blurDebounceRef.current) {
                    clearTimeout(blurDebounceRef.current);
                    blurDebounceRef.current = null;
                  }
                  setIsWritingPin(true);
                  scrollFieldIntoView(inputRef.current, 100);
                }}
                onBlur={() => {
                  if (blurDebounceRef.current) {
                    clearTimeout(blurDebounceRef.current);
                  }
                  blurDebounceRef.current = setTimeout(() => {
                    if (typeof document === 'undefined' || document.activeElement !== inputRef.current) {
                      setIsWritingPin(false);
                    }
                  }, 180);
                }}
                placeholder="Ingresa tu PIN o clave"
                disabled={isLockedOut}
                className={`w-full pl-10 pr-10 py-2.5 bg-slate-50 dark:bg-slate-950 border ${
                  error ? 'border-red-500' : 'border-slate-300 dark:border-slate-700'
                } rounded-lg text-center text-base font-mono font-bold tracking-widest text-slate-900 dark:text-white focus:outline-none focus:border-primary-500 transition-colors disabled:opacity-50`}
              />
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setShowPassword(p => !p)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 p-1 transition-colors cursor-pointer"
                title={showPassword ? "Ocultar clave" : "Mostrar clave"}
                tabIndex={-1}
              >
                {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
              {error && (
                <p className="text-red-500 text-xs font-semibold mt-1.5">{error}</p>
              )}
              {isLockedOut && secondsLeft > 0 && (
                <p className="text-amber-500 text-xs font-semibold mt-1.5">
                  Demasiados intentos. Espera {secondsLeft}s
                </p>
              )}
              {!isLockedOut && failedAttempts > 0 && (
                <p className="text-slate-400 text-[10px] font-semibold mt-1 uppercase tracking-wider">
                  Intentos fallidos: {failedAttempts}/{MAX_ATTEMPTS}
                </p>
              )}
            </div>

            <button
              type="submit"
              onMouseDown={(e) => e.preventDefault()}
              disabled={loading || !password || isLockedOut}
              className="w-full min-h-[44px] py-2.5 bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 disabled:opacity-50 text-white rounded-lg font-bold text-xs uppercase tracking-wider shadow-xs flex items-center justify-center gap-2 transition-all active:scale-[0.99] cursor-pointer"
            >
              {loading ? (
                <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
              ) : (
                <>
                  <Unlock size={15} /> Desbloquear
                </>
              )}
            </button>

            {hasBiometrics && (
              <button
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleBiometricUnlock}
                disabled={loading || isLockedOut}
                className="w-full min-h-[44px] py-2.5 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg font-semibold text-xs uppercase tracking-wider flex items-center justify-center gap-2 transition-all active:scale-[0.99] border border-slate-200 dark:border-slate-700 cursor-pointer"
              >
                <Fingerprint size={15} className="text-primary-500" />
                Huella Digital
              </button>
            )}
          </form>

          <div className="mt-4 pt-3 border-t border-slate-200 dark:border-slate-800 flex justify-center">
            <button
              type="button"
              onClick={() => onLogout?.(false)}
              className="flex items-center gap-1.5 min-h-[44px] px-3 text-xs font-semibold uppercase text-slate-500 hover:text-rose-600 rounded-md transition-colors cursor-pointer"
            >
              <LogOut size={13} /> Cerrar Sesión
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default LockScreen;
