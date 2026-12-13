import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import CloudSyncIndicator from '../../src/components/CloudSyncIndicator';
import { syncService } from '../../src/services/syncService';

vi.mock('../../src/hooks/AuthContext', () => ({
    useAuth: () => ({
        user: {
            id: 'u-admin',
            role: 'superadmin',
            permissions: { canManageSettings: true }
        }
    })
}));

vi.mock('../../src/services/api', () => ({
    default: { get: vi.fn(), post: vi.fn() },
    checkServerHealth: vi.fn().mockResolvedValue(true)
}));

describe('CloudSyncIndicator — Diagnóstico y reintento real de eventos FAILED', () => {
    beforeEach(() => {
        vi.restoreAllMocks();
    });

    it('muestra el detalle del registro fallido en el modal y permite reintentar hasta limpiar el contador', async () => {
        let currentStats = { PENDING: 0, SYNCED: 90, RETRYING: 0, FAILED: 1 };

        vi.spyOn(syncService, 'getCloudSyncStats').mockImplementation(async () => ({
            success: true,
            isOnline: true,
            cloudConfigured: true,
            stats: { ...currentStats }
        }));

        vi.spyOn(syncService, 'getFailedSyncItems').mockResolvedValue({
            success: true,
            items: [
                {
                    id: '81f8d5dd-05a1-4fcf-abeb-d17946bce6a3',
                    entity_name: 'customers',
                    entity_label: 'Cliente',
                    entity_id: 'cust-carolina',
                    operation: 'UPSERT',
                    retry_count: 5,
                    last_error: "Could not find the 'sucursal_id' column of 'cloud_clientes' in the schema cache",
                    created_at: '2026-11-29T12:38:11.194Z',
                    summary: 'Carolina (20713504)'
                }
            ]
        });

        const retrySpy = vi.spyOn(syncService, 'retryFailedSyncItems').mockImplementation(async () => {
            currentStats = { PENDING: 0, SYNCED: 91, RETRYING: 0, FAILED: 0 };
            return {
                success: true,
                requeued: 1,
                stats: { ...currentStats },
                failedItems: []
            };
        });

        render(<CloudSyncIndicator />);

        const openBtn = await screen.findByRole('button', { name: /Estado de red y sincronización/i });
        fireEvent.click(openBtn);

        expect(await screen.findByText(/Cliente: Carolina \(20713504\)/i)).toBeTruthy();
        expect(screen.getByText(/Could not find the 'sucursal_id' column/i)).toBeTruthy();

        const retryBtn = screen.getByRole('button', { name: /^Reintentar$/i });
        fireEvent.click(retryBtn);

        await waitFor(() => {
            expect(retrySpy).toHaveBeenCalledTimes(1);
        });

        expect(await screen.findByText(/Registros reenviados y sincronizados correctamente en la nube/i)).toBeTruthy();
        expect(screen.queryByText(/Reintentos con error/i)).toBeNull();
    });
});
