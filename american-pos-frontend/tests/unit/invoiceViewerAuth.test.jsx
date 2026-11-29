import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import InvoiceViewerModal from '../../src/components/InvoiceViewerModal';

const { mockApiGet } = vi.hoisted(() => ({
    mockApiGet: vi.fn()
}));

vi.mock('../../src/services/api', () => ({
    default: {
        defaults: { baseURL: 'http://192.168.1.50:3005' },
        get: (...args) => mockApiGet(...args)
    }
}));

describe('InvoiceViewerModal — Carga autenticada de facturas /invoices (sin 401)', () => {
    let originalCreateObjectURL;
    let originalRevokeObjectURL;
    let createObjectURLSpy;
    let revokeObjectURLSpy;

    beforeEach(() => {
        mockApiGet.mockReset();
        originalCreateObjectURL = URL.createObjectURL;
        originalRevokeObjectURL = URL.revokeObjectURL;
        createObjectURLSpy = vi.fn(() => 'blob:https://pos.local/auth-invoice-1');
        revokeObjectURLSpy = vi.fn();
        URL.createObjectURL = createObjectURLSpy;
        URL.revokeObjectURL = revokeObjectURLSpy;
    });

    afterEach(() => {
        URL.createObjectURL = originalCreateObjectURL;
        URL.revokeObjectURL = originalRevokeObjectURL;
    });

    it('solicita /invoices/*.jpg usando api.get con responseType blob y revoca el ObjectURL al desmontar', async () => {
        const fakeImageBlob = new Blob(['fake-jpg-bytes'], { type: 'image/jpeg' });
        mockApiGet.mockResolvedValueOnce({ data: fakeImageBlob });

        const { unmount } = render(
            <InvoiceViewerModal
                isOpen={true}
                onClose={vi.fn()}
                invoiceUrl="/invoices/inv_1794490453642_tu0xiej.jpg"
                details={{ referenceNumber: 'FAC-001', supplierName: 'Distribuidora Sur' }}
            />
        );

        await waitFor(() => {
            const img = screen.getByAltText('Factura Digitalizada');
            expect(img).toHaveAttribute('src', 'blob:https://pos.local/auth-invoice-1');
        });

        expect(mockApiGet).toHaveBeenCalledTimes(1);
        expect(mockApiGet).toHaveBeenCalledWith(
            '/invoices/inv_1794490453642_tu0xiej.jpg',
            expect.objectContaining({ responseType: 'blob' })
        );
        expect(createObjectURLSpy).toHaveBeenCalledWith(fakeImageBlob);

        unmount();
        expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:https://pos.local/auth-invoice-1');
    });

    it('renderiza facturas PDF autenticadas dentro de iframe usando blob URL', async () => {
        const fakePdfBlob = new Blob(['%PDF-1.4'], { type: 'application/pdf' });
        createObjectURLSpy.mockReturnValueOnce('blob:https://pos.local/auth-invoice-pdf');
        mockApiGet.mockResolvedValueOnce({ data: fakePdfBlob });

        render(
            <InvoiceViewerModal
                isOpen={true}
                onClose={vi.fn()}
                invoiceUrl="inv_999.pdf"
            />
        );

        await waitFor(() => {
            const iframe = screen.getByTitle('Factura PDF');
            expect(iframe).toHaveAttribute('src', 'blob:https://pos.local/auth-invoice-pdf#toolbar=1&navpanes=0');
        });

        expect(mockApiGet).toHaveBeenCalledWith(
            '/invoices/inv_999.pdf',
            expect.objectContaining({ responseType: 'blob' })
        );
    });

    it('muestra error claro ante 403/401 y permite reintentar la descarga autenticada', async () => {
        mockApiGet.mockRejectedValueOnce({ response: { status: 403 } });

        render(
            <InvoiceViewerModal
                isOpen={true}
                onClose={vi.fn()}
                invoiceUrl="/invoices/inv_privada.jpg"
            />
        );

        await waitFor(() => {
            expect(screen.getByText(/No tienes permiso para acceder a esta factura/i)).toBeInTheDocument();
        });

        const fakeRetryBlob = new Blob(['retry-ok'], { type: 'image/jpeg' });
        mockApiGet.mockResolvedValueOnce({ data: fakeRetryBlob });

        fireEvent.click(screen.getByRole('button', { name: /Reintentar/i }));

        await waitFor(() => {
            const img = screen.getByAltText('Factura Digitalizada');
            expect(img).toHaveAttribute('src', 'blob:https://pos.local/auth-invoice-1');
        });
        expect(mockApiGet).toHaveBeenCalledTimes(2);
    });
});
