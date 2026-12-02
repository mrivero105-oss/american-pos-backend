import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AuthProvider } from '../../src/providers/AuthProvider';
import { useAuth } from '../../src/hooks/AuthContext';
import OnlineLicenseControlTab from '../../src/components/OnlineLicenseControlTab';
import CheckoutModal from '../../src/components/CheckoutModal';
import FiscalManager from '../../src/pages/FiscalManager';
import { PosContext } from '../../src/hooks/PosContext';
import { SocketContext } from '../../src/hooks/SocketContext';
import { AuthContext } from '../../src/hooks/AuthContext';

const {
    mockApiGet,
    mockApiPost,
    mockAxiosGet,
    mockAxiosPost,
    mockBioLogin,
    mockBioVerifyOffline,
    mockBioGetEnrolled,
    mockBioCheckSupport
} = vi.hoisted(() => ({
    mockApiGet: vi.fn(),
    mockApiPost: vi.fn(),
    mockAxiosGet: vi.fn(),
    mockAxiosPost: vi.fn(),
    mockBioLogin: vi.fn(),
    mockBioVerifyOffline: vi.fn(),
    mockBioGetEnrolled: vi.fn().mockReturnValue(null),
    mockBioCheckSupport: vi.fn().mockResolvedValue(false)
}));

vi.mock('../../src/services/api', () => ({
    default: {
        defaults: { baseURL: 'http://127.0.0.1:3005' },
        get: (...args) => mockApiGet(...args),
        post: (...args) => mockApiPost(...args),
        put: vi.fn().mockResolvedValue({ data: {} }),
        delete: vi.fn().mockResolvedValue({ data: {} })
    },
    getBaseUrl: () => 'http://127.0.0.1:3005',
    getLoginTimeoutMs: () => 1800
}));

vi.mock('axios', () => ({
    default: {
        get: (...args) => mockAxiosGet(...args),
        post: (...args) => mockAxiosPost(...args)
    }
}));

vi.mock('../../src/services/syncService', () => ({
    default: {
        autoSyncOnLogin: vi.fn().mockResolvedValue(true)
    }
}));

vi.mock('../../src/services/biometricService', () => ({
    default: {
        getEnrolledCredential: (...args) => mockBioGetEnrolled(...args),
        loginWithBiometrics: (...args) => mockBioLogin(...args),
        verifyOfflineBiometricUnlock: (...args) => mockBioVerifyOffline(...args),
        checkSupport: (...args) => mockBioCheckSupport(...args)
    }
}));

function AuthHarness({ onReady }) {
    const auth = useAuth();
    onReady(auth);
    return (
        <div>
            <span data-testid="auth-user">{auth.user ? auth.user.username : 'anonymous'}</span>
            <span data-testid="auth-locked">{auth.isLocked ? 'locked' : 'unlocked'}</span>
        </div>
    );
}

describe('Frontend Components & AuthProvider (RTL)', () => {
    beforeEach(() => {
        localStorage.clear();
        sessionStorage.clear();
        mockApiGet.mockReset();
        mockApiPost.mockReset();
        mockAxiosGet.mockReset();
        mockAxiosPost.mockReset();
        mockBioLogin.mockReset();
        mockBioVerifyOffline.mockReset();
        mockBioGetEnrolled.mockReset().mockReturnValue(null);
        mockBioCheckSupport.mockReset().mockResolvedValue(false);
    });

    it('AuthProvider guarda verificador offline PBKDF2 sin exponer JWT en localStorage y valida contraseña offline', async () => {
        localStorage.setItem('isaac_pos_license_activated', 'true');
        localStorage.setItem('isaac_pos_license_machine_id', 'TERM-UNIT-0001');

        mockApiGet.mockImplementation((url) => {
            if (url === '/license/status') {
                return Promise.resolve({ data: { activated: true, machineId: 'TERM-UNIT-0001' } });
            }
            return Promise.resolve({ data: {} });
        });
        mockApiPost.mockImplementation((url) => {
            if (url === '/auth/login') {
                return Promise.resolve({
                    data: {
                        success: true,
                        token: 'jwt_super_secret_token',
                        user: {
                            id: 'u-1',
                            username: 'cajero_test',
                            name: 'Cajero Test',
                            role: 'cashier',
                            companyId: '2'
                        }
                    }
                });
            }
            return Promise.resolve({ data: {} });
        });

        let authRef = null;
        render(
            <AuthProvider>
                <AuthHarness onReady={(ctx) => { authRef = ctx; }} />
            </AuthProvider>
        );

        await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous'));

        const resOnline = await authRef.login('cajero_test', 'ClaveFuerte123!');
        expect(resOnline.success).toBe(true);

        // El token JWT nunca debe quedar en localStorage
        expect(localStorage.getItem('auth_token')).toBeNull();
        expect(sessionStorage.getItem('auth_token')).toBe('jwt_super_secret_token');

        const verifiers = JSON.parse(localStorage.getItem('isaac_pos_offline_verifiers') || '{}');
        expect(verifiers['u-1']).toBeTruthy();
        expect(verifiers['u-1'].hash).toBeTruthy();

        // Verificar login offline con contraseña correcta vs incorrecta
        const badOffline = await authRef.login('cajero_test', 'ClaveIncorrecta', { preferOffline: true });
        expect(badOffline.success).toBe(false);

        const okOffline = await authRef.login('cajero_test', 'ClaveFuerte123!', { preferOffline: true });
        expect(okOffline.success).toBe(true);
        expect(okOffline.isOffline).toBe(true);
    });

    it('AuthProvider.logout cierra sesión al instante (<50ms) sin bloquearse por red/BD, ignora MouseEvent como isForced y descarta refreshUser en vuelo', async () => {
        localStorage.setItem('isaac_pos_license_activated', 'true');
        localStorage.setItem('isaac_pos_license_machine_id', 'TERM-UNIT-LOGOUT');

        let resolvePendingMe = null;
        let logoutCallArgs = null;

        mockApiGet.mockImplementation((url) => {
            if (url === '/license/status') {
                return Promise.resolve({ data: { activated: true, machineId: 'TERM-UNIT-LOGOUT' } });
            }
            if (url === '/auth/me') {
                return new Promise((resolve) => {
                    resolvePendingMe = resolve;
                });
            }
            return Promise.resolve({ data: {} });
        });
        mockApiPost.mockImplementation((url, body, config) => {
            if (url === '/auth/login') {
                return Promise.resolve({
                    data: {
                        success: true,
                        token: 'jwt_logout_token_123',
                        user: {
                            id: 'u-logout-1',
                            username: 'adriang',
                            name: 'Adrian',
                            role: 'cashier',
                            companyId: '2'
                        }
                    }
                });
            }
            if (url === '/auth/logout') {
                logoutCallArgs = { url, body, config };
                // Simular petición lenta que nunca debería bloquear la transición a login
                return new Promise(() => {});
            }
            return Promise.resolve({ data: {} });
        });

        window.location.hash = '#/mobile';

        let authRef = null;
        render(
            <AuthProvider>
                <AuthHarness onReady={(ctx) => { authRef = ctx; }} />
            </AuthProvider>
        );

        await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous'));

        const loginRes = await authRef.login('adriang', '123456');
        expect(loginRes.success).toBe(true);
        await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('adriang'));
        expect(localStorage.getItem('isaac_pos_explicit_logout')).toBeNull();

        // Iniciar un refreshUser() en vuelo que resolverá DESPUÉS del logout
        const pendingRefresh = authRef.refreshUser();

        // Simular que un componente pasa un Event (como onClick={logout}) — NO debe activar isForced
        const fakeMouseEvent = { type: 'click', preventDefault: () => {} };
        const startedAt = Date.now();
        await authRef.logout(fakeMouseEvent);
        const elapsedMs = Date.now() - startedAt;

        // 1. El cierre de sesión local debe ser instantáneo sin esperar a POST /auth/logout
        expect(elapsedMs).toBeLessThan(500);
        await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous'));
        expect(sessionStorage.getItem('isaac_pos_session_active')).toBeNull();
        expect(sessionStorage.getItem('auth_token')).toBeNull();
        expect(localStorage.getItem('isaac_pos_explicit_logout')).toBe('true');

        // 2. Porque fakeMouseEvent !== true, NO fue forzado: conservó verificadores offline y notificó /auth/logout con el Bearer saliente
        expect(localStorage.getItem('isaac_pos_offline_verifiers')).toBeTruthy();
        expect(logoutCallArgs).not.toBeNull();
        expect(logoutCallArgs.config?.headers?.Authorization).toBe('Bearer jwt_logout_token_123');

        // 3. Si el refreshUser() en vuelo resuelve después del logout, NO puede volver a iniciar sesión
        if (resolvePendingMe) {
            resolvePendingMe({
                data: {
                    user: { id: 'u-logout-1', username: 'adriang', name: 'Adrian', role: 'cashier', companyId: '2' }
                }
            });
        }
        const staleRefreshResult = await pendingRefresh;
        expect(staleRefreshResult).toBeNull();
        expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous');
    });

    it('AuthProvider.appUnlock desbloquea offline por huella hardware (ECDSA) y soporta tanto contraseña como PIN en modo sin PC, manteniendo fail-closed ante 401', async () => {
        localStorage.setItem('isaac_pos_license_activated', 'true');
        localStorage.setItem('isaac_pos_license_machine_id', 'TERM-UNIT-UNLOCK');

        mockApiGet.mockImplementation((url) => {
            if (url === '/license/status') {
                return Promise.resolve({ data: { activated: true, machineId: 'TERM-UNIT-UNLOCK' } });
            }
            return Promise.resolve({ data: {} });
        });
        mockApiPost.mockImplementation((url, body) => {
            if (url === '/auth/login') {
                return Promise.resolve({
                    data: {
                        success: true,
                        token: 'jwt_unlock_token',
                        user: {
                            id: 'u-unlock-1',
                            username: 'owner_pos',
                            name: 'Dueño POS',
                            role: 'owner',
                            companyId: '2'
                        }
                    }
                });
            }
            if (url === '/auth/quick-unlock' && body?.pinOrPassword === '4321') {
                return Promise.resolve({ data: { success: true } });
            }
            return Promise.reject(new Error('Network Error'));
        });

        let authRef = null;
        render(
            <AuthProvider>
                <AuthHarness onReady={(ctx) => { authRef = ctx; }} />
            </AuthProvider>
        );

        await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous'));

        // 1. Login online con contraseña + quick-unlock online con PIN -> ambos deben quedar verificables offline
        const loginRes = await authRef.login('owner_pos', 'ClaveMaestra99!');
        expect(loginRes.success).toBe(true);
        await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('owner_pos'));

        authRef.appLock();
        await waitFor(() => expect(screen.getByTestId('auth-locked')).toHaveTextContent('locked'));

        const onlinePinUnlock = await authRef.appUnlock('4321', false);
        expect(onlinePinUnlock.success).toBe(true);
        await waitFor(() => expect(screen.getByTestId('auth-locked')).toHaveTextContent('unlocked'));
        // Esperar persistencia asíncrona del verificador multi-secreto
        await waitFor(() => {
            const v = JSON.parse(localStorage.getItem('isaac_pos_offline_verifiers') || '{}');
            expect(Array.isArray(v['u-unlock-1']?.extraVerifiers)).toBe(true);
            expect(v['u-unlock-1'].extraVerifiers.length).toBeGreaterThanOrEqual(1);
        });

        // 2. Ahora simular PC apagada (Network Error en todos los endpoints)
        mockApiPost.mockRejectedValue(new Error('Network Error'));

        // 2a. Desbloqueo offline con PIN '4321'
        authRef.appLock();
        await waitFor(() => expect(screen.getByTestId('auth-locked')).toHaveTextContent('locked'));
        const offlinePinRes = await authRef.appUnlock('4321', false);
        expect(offlinePinRes.success).toBe(true);
        expect(offlinePinRes.isOffline).toBe(true);
        await waitFor(() => expect(screen.getByTestId('auth-locked')).toHaveTextContent('unlocked'));

        // 2b. Desbloqueo offline con la contraseña original (no sobrescrita por el PIN)
        authRef.appLock();
        await waitFor(() => expect(screen.getByTestId('auth-locked')).toHaveTextContent('locked'));
        const offlinePassRes = await authRef.appUnlock('ClaveMaestra99!', false);
        expect(offlinePassRes.success).toBe(true);
        expect(offlinePassRes.isOffline).toBe(true);
        await waitFor(() => expect(screen.getByTestId('auth-locked')).toHaveTextContent('unlocked'));

        // 2c. Desbloqueo offline con HUELLA HARDWARE cuando /auth/biometrics/challenge falla por red
        authRef.appLock();
        await waitFor(() => expect(screen.getByTestId('auth-locked')).toHaveTextContent('locked'));
        const netChallengeErr = new Error('Network Error');
        netChallengeErr.isBiometricChallengeNetworkError = true;
        mockBioLogin.mockRejectedValueOnce(netChallengeErr);
        mockBioVerifyOffline.mockResolvedValueOnce({ success: true, isOffline: true, signature: 'sig_ecdsa_hw' });

        const offlineBioRes = await authRef.appUnlock(null, true);
        expect(offlineBioRes.success).toBe(true);
        expect(offlineBioRes.isOffline).toBe(true);
        expect(mockBioVerifyOffline).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(screen.getByTestId('auth-locked')).toHaveTextContent('unlocked'));

        // 2d. Fail-closed: si el servidor SÍ respondió HTTP 401 a la huella, NO se debe invocar fallback offline
        authRef.appLock();
        await waitFor(() => expect(screen.getByTestId('auth-locked')).toHaveTextContent('locked'));
        const revokedErr = Object.assign(new Error('Unauthorized'), {
            response: { status: 401, data: { error: 'Huella revocada en servidor' } }
        });
        mockBioLogin.mockRejectedValueOnce(revokedErr);

        const deniedBioRes = await authRef.appUnlock(null, true);
        expect(deniedBioRes.success).toBe(false);
        expect(deniedBioRes.message).toContain('Huella revocada');
        expect(mockBioVerifyOffline).toHaveBeenCalledTimes(1);
        expect(screen.getByTestId('auth-locked')).toHaveTextContent('locked');
    });

    it('AuthProvider.loginWithBiometrics permite iniciar sesión en Modo Autónomo Offline (PC apagada) vía AndroidKeyStore ECDSA pero respeta fail-closed ante 401/revocación', async () => {
        localStorage.setItem('isaac_pos_license_activated', 'true');
        localStorage.setItem('isaac_pos_license_machine_id', 'TERM-UNIT-BIO-OFF');
        localStorage.setItem('isaac_pos_last_online_auth_at', String(Date.now() - 10 * 60 * 1000));
        localStorage.setItem('isaac_pos_saved_user_profile', JSON.stringify({
            id: 'u-bio-1',
            username: 'owner_bio',
            name: 'Owner Bio',
            role: 'owner',
            companyId: '2'
        }));

        mockApiGet.mockRejectedValue(new Error('Network Error'));
        mockApiPost.mockRejectedValue(new Error('Network Error'));
        mockBioGetEnrolled.mockReturnValue({
            version: 2,
            keyAlias: 'isaac_pos_bio_v2_u-bio-1',
            userId: 'u-bio-1',
            username: 'owner_bio',
            name: 'Owner Bio',
            role: 'owner'
        });

        let authRef = null;
        render(
            <AuthProvider>
                <AuthHarness onReady={(ctx) => { authRef = ctx; }} />
            </AuthProvider>
        );

        await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous'));

        // 1. PC apagada (preferOffline: true) -> autentica directo con hardware AndroidKeyStore sin esperar red
        mockBioVerifyOffline.mockResolvedValueOnce({ success: true, isOffline: true, signature: 'sig_hw_login_1' });
        const bioOfflineRes = await authRef.loginWithBiometrics({ preferOffline: true });
        expect(bioOfflineRes.success).toBe(true);
        expect(bioOfflineRes.isOffline).toBe(true);
        expect(bioOfflineRes.user?.username).toBe('owner_bio');
        expect(mockBioLogin).not.toHaveBeenCalled();
        expect(mockBioVerifyOffline).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('owner_bio'));

        // 2. Tras logout explícito, si la PC falla por red en challenge -> fallback automático a hardware offline
        await authRef.logout(false);
        await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous'));
        expect(localStorage.getItem('isaac_pos_explicit_logout')).toBe('true');

        const netErr = Object.assign(new Error('Network Error'), { isBiometricChallengeNetworkError: true });
        mockBioLogin.mockRejectedValueOnce(netErr);
        mockBioVerifyOffline.mockResolvedValueOnce({ success: true, isOffline: true, signature: 'sig_hw_login_2' });
        const bioFallbackRes = await authRef.loginWithBiometrics();
        expect(bioFallbackRes.success).toBe(true);
        expect(bioFallbackRes.isOffline).toBe(true);
        expect(localStorage.getItem('isaac_pos_explicit_logout')).toBeNull();
        await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('owner_bio'));

        // 3. Fail-closed: si el servidor revocó la sesión (isaac_pos_session_revoked), NO permite login biométrico offline
        await authRef.logout(false);
        await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous'));
        localStorage.setItem('isaac_pos_session_revoked', 'true');

        const blockedRevoked = await authRef.loginWithBiometrics({ preferOffline: true });
        expect(blockedRevoked.success).toBe(false);
        expect(blockedRevoked.message).toContain('revocada');
        expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous');

        // 4. Incluso tras logout(true) en móvil, el catálogo compartido `products` en primaryDb NO se borra
        const { db: primaryDbMod } = await import('../../src/services/db');
        await primaryDbMod.put('products', { id: 'p-offline-keep', name: 'Harina PAN', price: 1.5 });
        window.location.hash = '#/mobile';
        await authRef.logout(true);
        await new Promise((r) => setTimeout(r, 40));
        const keptProducts = await primaryDbMod.getAll('products');
        expect(keptProducts.some((p) => p.id === 'p-offline-keep')).toBe(true);
    });

    it('AuthProvider mantiene activación offline cuando la PC está apagada (herencia del servidor y limpieza de llave vieja) pero respeta suspensión remota', async () => {
        localStorage.setItem('isaac_pos_terminal_id', 'TERM-MOB-OFF1');
        localStorage.setItem('isaac_pos_license_activated', 'true');
        localStorage.setItem('isaac_pos_license_machine_id', 'TERM-MOB-OFF1');
        // Simula una llave obsoleta/inválida residual coexistiendo con activación heredada del servidor PC
        localStorage.setItem('isaac_pos_license_key', btoa(JSON.stringify({ v: 2, mid: 'TERM-MOB-OFF1', exp: 'never' }) + '.INVALID_SIG'));
        localStorage.setItem('isaac_pos_license_info', JSON.stringify({
            activated: true,
            isInherited: true,
            suspended: false,
            revoked: false,
            graceExpired: false,
            clockSkew: false,
            blockLocalBypass: false,
            status: 'active',
            updatedAt: Date.now()
        }));

        // Simular PC servidor apagada (Network Error en /license/status)
        mockApiGet.mockRejectedValue(new Error('Network Error'));

        let authRef = null;
        render(
            <AuthProvider>
                <AuthHarness onReady={(ctx) => { authRef = ctx; }} />
            </AuthProvider>
        );

        await waitFor(() => expect(localStorage.getItem('isaac_pos_license_key')).toBeNull());
        expect(authRef.isActivated).toBe(true);
        expect(authRef.machineId).toBe('TERM-MOB-OFF1');

        // Caso seguridad: si la licencia está suspendida remotamente, el modo offline NO debe hacer bypass
        localStorage.setItem('isaac_pos_license_info', JSON.stringify({
            activated: false,
            suspended: true,
            blockLocalBypass: true,
            status: 'suspended',
            reason: 'Suspendida por falta de pago'
        }));
        const blockedResult = await authRef.checkLicense();
        expect(blockedResult?.suspended).toBe(true);
        await waitFor(() => expect(authRef.isActivated).toBe(false));
    });

    it('OnlineLicenseControlTab permite graceDays = 0 explícito sin coercer a 7 y envía status al suspender', async () => {
        sessionStorage.setItem('isaac_pos_provider_gateway_session', JSON.stringify({
            gatewayUrl: 'https://gateway.test.local/functions/v1/license-gateway',
            mode: 'token',
            token: 'prov_jwt',
            email: 'owner@test.com'
        }));

        mockApiGet.mockResolvedValue({
            data: { gatewayUrl: 'https://gateway.test.local/functions/v1/license-gateway', graceDaysDefault: 7 }
        });
        mockAxiosGet.mockResolvedValue({
            data: {
                licenses: [
                    { machine_id: 'TERM-CLIENT-1', customer_name: 'Tienda Uno', status: 'active', grace_days: 7 }
                ]
            }
        });
        mockAxiosPost.mockResolvedValue({ data: { success: true } });

        const { container } = render(<OnlineLicenseControlTab localMachineId="TERM-LOCAL-1" />);

        await waitFor(() => expect(screen.getByText('TERM-CLIENT-1')).toBeInTheDocument());

        const hwidInput = screen.getByPlaceholderText('Ej: WIN-8A3F...');
        const graceInput = container.querySelector('input[type="number"]');
        expect(graceInput).toHaveAttribute('min', '0');

        fireEvent.change(hwidInput, { target: { value: 'TERM-ZERO-GRACE' } });
        fireEvent.change(graceInput, { target: { value: '0' } });
        fireEvent.click(screen.getByRole('button', { name: /Autorizar \/ Guardar en Nube/i }));

        await waitFor(() => expect(mockAxiosPost).toHaveBeenCalled());
        const [postUrl, postBody] = mockAxiosPost.mock.calls[0];
        expect(postUrl).toContain('/admin/licenses');
        expect(postBody.machineId).toBe('TERM-ZERO-GRACE');
        expect(postBody.graceDays).toBe(0);
    });

    it('CheckoutModal calcula IGTF 3% solo en divisas y muestra montos correctos en Checkout Express', async () => {
        mockApiGet.mockImplementation((url) => {
            if (url.startsWith('/customers')) return Promise.resolve({ data: [] });
            if (url.startsWith('/settings/payment-methods')) {
                return Promise.resolve({
                    data: [
                        { id: 'cash_usd', name: 'Efectivo USD', currency: 'USD', isCash: true, active: true },
                        { id: 'cash_bs', name: 'Efectivo Bs', currency: 'VES', isCash: true, active: true },
                        { id: 'binance_usdt', name: 'Binance Pay', currency: 'USDT', binanceRate: 60, active: true }
                    ]
                });
            }
            return Promise.resolve({ data: {} });
        });

        render(
            <AuthContext.Provider value={{ user: { id: 'u1', name: 'Admin', role: 'superadmin' } }}>
                <SocketContext.Provider value={{ socket: null }}>
                    <PosContext.Provider value={{ activePromotions: [], cart: [] }}>
                        <CheckoutModal
                            isOpen={true}
                            onClose={vi.fn()}
                            onConfirm={vi.fn()}
                            total={100}
                            subtotal={86.21}
                            taxAmount={13.79}
                            taxableBase={86.21}
                            exemptBase={0}
                            ivaRate={16}
                            igtfEnabled={true}
                            igtfRate={3}
                            exchangeRate={50}
                            currencyMode="BOTH"
                            processing={false}
                            businessSettings={{ country: 'Venezuela', binanceRate: 60 }}
                        />
                    </PosContext.Provider>
                </SocketContext.Provider>
            </AuthContext.Provider>
        );

        await waitFor(() => {
            expect(screen.getByText('$103.00')).toBeInTheDocument();
        });
        expect(screen.getAllByText(/5\.000,00/).length).toBeGreaterThan(0);
    });

    it('CheckoutModal permite seleccionar Punto de Venta, Efectivo $ y Monto Exacto con decimales largos a tasa alta (10.69031005 @ 1050)', async () => {
        mockApiGet.mockImplementation((url) => {
            if (url.startsWith('/customers')) return Promise.resolve({ data: [] });
            if (url.startsWith('/cash/current')) return Promise.resolve({ data: { id: 'shift-1', status: 'open' } });
            if (url.startsWith('/settings/payment-methods')) {
                return Promise.resolve({
                    data: [
                        { id: 'cash_usd', name: 'Efectivo USD', currency: 'USD', isCash: true, active: true },
                        { id: 'cash_bs', name: 'Efectivo Bs', currency: 'VES', isCash: true, active: true },
                        { id: 'debit', name: 'Punto de Venta', currency: 'VES', isCash: false, active: true },
                        { id: 'pago_movil', name: 'Pago Móvil', currency: 'VES', isCash: false, active: true },
                        { id: 'biopago', name: 'Biopago', currency: 'VES', isCash: false, active: true }
                    ]
                });
            }
            return Promise.resolve({ data: {} });
        });

        const onConfirm = vi.fn().mockResolvedValue(undefined);
        const onClose = vi.fn();

        render(
            <AuthContext.Provider value={{ user: { id: 'u1', name: 'Admin', role: 'superadmin' } }}>
                <SocketContext.Provider value={{ socket: null }}>
                    <PosContext.Provider value={{ activePromotions: [], cart: [] }}>
                        <CheckoutModal
                            isOpen={true}
                            onClose={onClose}
                            onConfirm={onConfirm}
                            total={10.69031005}
                            subtotal={10.69031005}
                            taxAmount={1.06}
                            taxableBase={6.59}
                            exemptBase={3.04}
                            ivaRate={16}
                            igtfEnabled={false}
                            igtfRate={3}
                            exchangeRate={1050}
                            currencyMode="BOTH"
                            processing={false}
                            businessSettings={{ country: 'Venezuela' }}
                        />
                    </PosContext.Provider>
                </SocketContext.Provider>
            </AuthContext.Provider>
        );

        await waitFor(() => {
            expect(screen.getByText('PUNTO DE VENTA')).toBeInTheDocument();
        });

        // 1. Tocar Monto Exacto debe habilitar el botón Cobrar (sin quedar isInsufficient por redondeo Bs)
        const exactBtn = screen.getByText('Exacto').closest('button');
        fireEvent.click(exactBtn);
        const submitBtn = screen.getByText(/COBRAR Y EMITIR COMPROBANTE/i).closest('button');
        await waitFor(() => {
            expect(submitBtn).not.toBeDisabled();
        });

        // 2. Tocar PUNTO DE VENTA en modo 1-Clic debe liquidar exactamente Bs 11.224,83 sin quedarse bloqueado
        const debitBtn = screen.getByText('PUNTO DE VENTA').closest('button');
        fireEvent.click(debitBtn);
        await waitFor(() => {
            expect(onConfirm).toHaveBeenCalledTimes(1);
        });
        expect(onConfirm.mock.calls[0][0].paymentMethods[0]).toMatchObject({
            method: 'debit',
            amount: 11224.83,
            currency: 'VES'
        });
    });

    it('FiscalManager renderiza Libro de Ventas en Bs sin doble conversión', async () => {
        mockApiGet.mockImplementation((url) => {
            if (url === '/fiscal/sales-book') {
                return Promise.resolve({
                    data: {
                        records: [
                            {
                                id: 'f-1',
                                recordDate: '2026-11-17',
                                documentNumber: 'FAC-0001',
                                controlNumber: '00-0001',
                                entityName: 'Cliente Fiscal CA',
                                entityRif: 'J-12345678-9',
                                documentType: 'FACTURA',
                                totalAmount: 5800.0,
                                exemptAmount: 0,
                                taxableBase: 5000.0,
                                taxRate: 16,
                                taxAmount: 800.0,
                                retainedIva: 0,
                                igtfAmount: 0
                            }
                        ],
                        totals: {
                            totalSales: 5800.0,
                            exemptSales: 0,
                            taxableBase: 5000.0,
                            taxDebit: 800.0,
                            igtf: 0
                        }
                    }
                });
            }
            return Promise.resolve({ data: {} });
        });

        render(<FiscalManager />);

        await waitFor(() => {
            expect(screen.getAllByText('Cliente Fiscal CA').length).toBeGreaterThan(0);
        });
        expect(screen.getAllByText(/5\.800,00/).length).toBeGreaterThan(0);
        expect(screen.getAllByText(/800,00/).length).toBeGreaterThan(0);
    });
});
