import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { AuthProvider } from '../../src/providers/AuthProvider';
import { useAuth } from '../../src/hooks/AuthContext';
import MobileSyncCenterView from '../../src/components/mobile/MobileSyncCenterView';

const { mockApiGet, mockApiPost } = vi.hoisted(() => ({
    mockApiGet: vi.fn(),
    mockApiPost: vi.fn()
}));

vi.mock('../../src/services/api', () => ({
    default: {
        defaults: { baseURL: 'http://127.0.0.1:3005' },
        get: (...args) => mockApiGet(...args),
        post: (...args) => mockApiPost(...args)
    },
    getBaseUrl: () => 'http://127.0.0.1:3005',
    getLoginTimeoutMs: () => 1800,
    checkServerHealth: vi.fn().mockResolvedValue({ ok: true, latencyMs: 12 })
}));

vi.mock('../../src/services/syncService', () => ({
    default: { autoSyncOnLogin: vi.fn().mockResolvedValue(true) }
}));

vi.mock('../../src/services/biometricService', () => ({
    default: {
        getEnrolledCredential: vi.fn().mockReturnValue(null),
        loginWithBiometrics: vi.fn()
    }
}));

vi.mock('../../src/services/otaUpdateService', () => ({
    default: {
        getCurrentVersion: vi.fn().mockResolvedValue('24.4.1'),
        isUpdateReady: vi.fn().mockReturnValue(false),
        subscribeUpdateReady: vi.fn(() => () => {}),
        checkForUpdates: vi.fn().mockResolvedValue({ updateAvailable: false })
    }
}));

vi.mock('../../src/services/cloudRateSyncService', () => ({
    default: {
        init: vi.fn(),
        subscribe: vi.fn(() => () => {}),
        checkRate: vi.fn().mockResolvedValue(null),
        lastRate: 36.5
    }
}));

vi.mock('../../src/services/db', () => ({
    db: {
        getAll: vi.fn().mockResolvedValue([]),
        getByIndex: vi.fn().mockResolvedValue([]),
        getById: vi.fn().mockResolvedValue(null),
        put: vi.fn().mockResolvedValue(true),
        delete: vi.fn().mockResolvedValue(true),
        clear: vi.fn().mockResolvedValue(true)
    }
}));

vi.mock('../../src/db/localDb', () => ({
    default: {
        sales: {
            where: () => ({ equals: () => ({ toArray: vi.fn().mockResolvedValue([]) }) }),
            toArray: vi.fn().mockResolvedValue([])
        },
        products: { clear: vi.fn().mockResolvedValue(true) }
    }
}));

function AuthHarness({ onReady }) {
    const auth = useAuth();
    onReady(auth);
    return <span data-testid="auth-user">{auth.user ? auth.user.username : 'anonymous'}</span>;
}

describe('Fase A — Bloqueo offline tras revocación y alertas de cuarentena visibles', () => {
    beforeEach(() => {
        localStorage.clear();
        sessionStorage.clear();
        mockApiGet.mockReset();
        mockApiPost.mockReset();
    });

    it('resolveOfflineLogin rechaza acceso offline tras revocación forzada o ventana expirada (>24h)', async () => {
        localStorage.setItem('isaac_pos_license_activated', 'true');
        localStorage.setItem('isaac_pos_license_machine_id', 'TERM-PHA-1');

        mockApiGet.mockResolvedValue({ data: { activated: true, machineId: 'TERM-PHA-1' } });
        mockApiPost.mockResolvedValue({
            data: {
                success: true,
                token: 'jwt_pha_1',
                user: { id: 'u-pha-1', username: 'cajero_pha', name: 'Cajero Fase A', role: 'cashier', companyId: '2' }
            }
        });

        let authRef = null;
        render(
            <AuthProvider>
                <AuthHarness onReady={(ctx) => { authRef = ctx; }} />
            </AuthProvider>
        );
        await waitFor(() => expect(screen.getByTestId('auth-user')).toHaveTextContent('anonymous'));

        // Login online inicial guarda verificador PBKDF2 y marca last_online_auth_at
        const onlineRes = await authRef.login('cajero_pha', 'ClaveSegura#1');
        expect(onlineRes.success).toBe(true);
        expect(localStorage.getItem('isaac_pos_offline_verifiers')).toBeTruthy();

        // Ventana expirada (>24h): debe bloquear acceso offline (fail-closed)
        localStorage.setItem('isaac_pos_last_online_auth_at', String(Date.now() - 26 * 60 * 60 * 1000));
        const expiredRes = await authRef.login('cajero_pha', 'ClaveSegura#1', { preferOffline: true });
        expect(expiredRes.success).toBe(false);
        expect(expiredRes.message).toMatch(/expiró/i);

        // Restaurar ventana y disparar revocación forzada (despido/cambio de clave): debe purgar verificadores y bloquear offline
        localStorage.setItem('isaac_pos_last_online_auth_at', String(Date.now()));
        window.dispatchEvent(new CustomEvent('auth-unauthorized', { detail: { forced: true } }));

        await waitFor(() => expect(localStorage.getItem('isaac_pos_session_revoked')).toBe('true'));
        expect(localStorage.getItem('isaac_pos_offline_verifiers')).toBeNull();

        const revokedRes = await authRef.login('cajero_pha', 'ClaveSegura#1', { preferOffline: true });
        expect(revokedRes.success).toBe(false);
        expect(revokedRes.message).toMatch(/revocada/i);
    });

    it('MobileSyncCenterView muestra alertas de cuarentena/déficit persistidas por syncManager en localStorage', async () => {
        localStorage.setItem('pos_mobile_sync_alerts_v1', JSON.stringify([
            {
                id: 'alert-1',
                type: 'stock_deficit',
                message: 'Déficit de stock detectado en Harina PAN (-2 und)',
                createdAt: new Date().toISOString()
            }
        ]));

        render(
            <MobileSyncCenterView
                socketConnected={true}
                pendingSalesCount={0}
                productsCount={12}
                T={{
                    card: 'bg-white',
                    border: 'border-slate-200',
                    text: 'text-slate-900',
                    textSub: 'text-slate-500',
                    bg: 'bg-slate-50'
                }}
                onBackToPOS={vi.fn()}
                showToast={vi.fn()}
            />
        );

        await waitFor(() => {
            expect(screen.getByText(/Déficit de stock detectado en Harina PAN/i)).toBeInTheDocument();
        });
    });
});
