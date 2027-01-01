import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import DigitalInvoicingPanel from '../../src/components/fiscal/DigitalInvoicingPanel';
import api from '../../src/services/api';

vi.mock('../../src/services/api', () => ({
    default: {
        get: vi.fn(),
        put: vi.fn(),
        post: vi.fn()
    }
}));

vi.mock('react-hot-toast', () => ({
    default: {
        success: vi.fn(),
        error: vi.fn()
    }
}));

describe('DigitalInvoicingPanel (TFHKA Imprenta Digital v2)', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api.get.mockImplementation((url) => {
            if (url === '/fiscal/digital/config') {
                return Promise.resolve({
                    data: {
                        success: true,
                        config: {
                            environment: 'demo',
                            baseUrl: 'https://demoemisionv2.thefactoryhka.com.ve',
                            serie: '',
                            enabled: true,
                            autoNumber: true,
                            defaultTaxRate: 16,
                            hasCredentials: true,
                            usuarioMasked: 'wxu******ka',
                            hasPassword: true,
                            source: 'vault'
                        }
                    }
                });
            }
            if (url === '/sales') {
                return Promise.resolve({
                    data: {
                        data: [
                            {
                                id: 'sale-1',
                                documentNumber: 'FAC-001',
                                date: '2026-12-29',
                                customerName: 'Cliente Demo',
                                total: 116,
                                digitalStatus: 'none'
                            },
                            {
                                id: 'sale-2',
                                documentNumber: 'FAC-002',
                                date: '2026-12-29',
                                customerName: 'Obra Norte',
                                total: 232,
                                digitalStatus: 'issued',
                                digitalDocumentNumber: '101',
                                digitalControlNumber: '00-00000101',
                                digitalUrlConsulta: 'https://demoemisionv2.thefactoryhka.com.ve/consulta/101'
                            }
                        ]
                    }
                });
            }
            if (url === '/fiscal/credit-notes') {
                return Promise.resolve({ data: [] });
            }
            return Promise.resolve({ data: {} });
        });
    });

    it('carga configuración cifrada sin exponer clave y permite probar conexión', async () => {
        api.post.mockResolvedValueOnce({
            data: { success: true, environment: 'demo', baseUrl: 'https://demoemisionv2.thefactoryhka.com.ve' }
        });

        render(<DigitalInvoicingPanel />);

        expect(await screen.findByText(/wxu\*\*\*\*\*\*ka/)).toBeTruthy();
        expect(screen.getByText('00-00000101')).toBeTruthy();
        expect(screen.getByPlaceholderText('••••••••••••').value).toBe('');

        fireEvent.click(screen.getByRole('button', { name: /Probar Conexión/i }));
        await waitFor(() => {
            expect(api.post).toHaveBeenCalledWith('/fiscal/digital/test-connection', {});
        });
    });

    it('guarda configuración enviando solo credenciales nuevas y emite factura pendiente', async () => {
        api.put.mockResolvedValueOnce({
            data: {
                success: true,
                config: {
                    environment: 'demo',
                    baseUrl: 'https://demoemisionv2.thefactoryhka.com.ve',
                    serie: 'A',
                    enabled: true,
                    autoNumber: true,
                    defaultTaxRate: 16,
                    hasCredentials: true,
                    usuarioMasked: 'wxu******ka',
                    hasPassword: true,
                    source: 'vault'
                }
            }
        });
        api.post.mockResolvedValueOnce({
            data: { success: true, numeroControl: '00-00000102', numeroDocumento: '102' }
        });

        render(<DigitalInvoicingPanel />);
        await screen.findByText('FAC-001');

        fireEvent.change(screen.getByLabelText(/Serie/i), { target: { value: 'A' } });
        fireEvent.click(screen.getByRole('button', { name: /Guardar Configuración/i }));

        await waitFor(() => {
            expect(api.put).toHaveBeenCalledWith('/fiscal/digital/config', expect.objectContaining({
                serie: 'A',
                environment: 'demo',
                autoNumber: true
            }));
        });
        const sentPayload = api.put.mock.calls[0][1];
        expect('clave' in sentPayload).toBe(false);

        fireEvent.click(screen.getByRole('button', { name: /Emitir/i }));
        await waitFor(() => {
            expect(api.post).toHaveBeenCalledWith('/fiscal/digital/emit-sale', { saleId: 'sale-1' });
        });
    });
});
