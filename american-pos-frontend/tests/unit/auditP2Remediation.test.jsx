import { memo } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, fireEvent } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { PosProvider } from '../../src/providers/PosProvider';
import { usePos, usePosSearch } from '../../src/hooks/PosContext';
import {
    roundExact,
    formatSmartUsd,
    computeUnitCostExact,
    computeSalesPriceExact,
    isItemReadyToSave,
    hasItemAuditAlert,
    getLocalDateISO
} from '../../src/utils/catalogImporterHelpers';

vi.mock('../../src/services/api', () => ({
    default: {
        get: vi.fn().mockResolvedValue({ data: [] }),
        post: vi.fn().mockResolvedValue({ data: {} }),
        defaults: { baseURL: '' }
    }
}));

vi.mock('../../src/hooks/AuthContext', () => ({
    useAuth: () => ({ user: null, loading: false })
}));

vi.mock('../../src/hooks/SocketContext', () => ({
    useSocket: () => ({ socket: null, isConnected: false })
}));

describe('Auditoría P2 — Remediación Frontend (Rendimiento, UX, Accesibilidad y Modularidad)', () => {
    it('P2-A1: PosSearchContext desacopla searchTerm para evitar re-renders de consumidores de usePos()', () => {
        const posOnlyRenders = vi.fn();

        const PosOnlyConsumer = memo(function PosOnlyConsumer() {
            const { clearCart } = usePos();
            posOnlyRenders(typeof clearCart);
            return <div data-testid="pos-only">ok</div>;
        });

        function SearchInputConsumer() {
            const { searchTerm, setSearchTerm } = usePosSearch();
            return (
                <input
                    aria-label="Buscador POS"
                    value={searchTerm}
                    onChange={(e) => setSearchTerm(e.target.value)}
                />
            );
        }

        const { getByLabelText } = render(
            <PosProvider>
                <PosOnlyConsumer />
                <SearchInputConsumer />
            </PosProvider>
        );

        const initialCount = posOnlyRenders.mock.calls.length;
        const input = getByLabelText('Buscador POS');
        fireEvent.change(input, { target: { value: 'coca' } });
        fireEvent.change(input, { target: { value: 'coca cola' } });
        fireEvent.change(input, { target: { value: 'coca cola 2l' } });

        expect(input.value).toBe('coca cola 2l');
        expect(posOnlyRenders.mock.calls.length).toBe(initialCount);
    });

    it('P2-A2/A3/A4: StandardPOSView conecta guard F2, SalesHistory elimina DOM duplicado y virtualiza, y modales tienen labels htmlFor', () => {
        const srcRoot = path.resolve(process.cwd(), 'src');

        const stdPosSrc = fs.readFileSync(path.join(srcRoot, 'pages/StandardPOSView.jsx'), 'utf8');
        expect(stdPosSrc).toMatch(/usePosSearch\(\)/);
        expect(stdPosSrc).toMatch(/isShiftOpen,/);
        expect(stdPosSrc).toMatch(/promptOpenCashShift/);

        const salesHistSrc = fs.readFileSync(path.join(srcRoot, 'pages/SalesHistory.jsx'), 'utf8');
        expect(salesHistSrc).toMatch(/useVirtualizer/);
        expect(salesHistSrc).toMatch(/isDesktopViewport/);
        expect(salesHistSrc).toMatch(/matchMedia\('\(min-width: 768px\)'\)/);

        const refundSrc = fs.readFileSync(path.join(srcRoot, 'components/RefundModal.jsx'), 'utf8');
        expect(refundSrc).toMatch(/htmlFor="refund-reason-input"/);
        expect(refundSrc).toMatch(/id="refund-reason-input"/);

        const blindSrc = fs.readFileSync(path.join(srcRoot, 'components/BlindClosureModal.jsx'), 'utf8');
        expect(blindSrc).toMatch(/htmlFor="blind-card-input"/);
        expect(blindSrc).toMatch(/htmlFor="blind-mobile-input"/);
        expect(blindSrc).toMatch(/htmlFor="blind-zelle-input"/);
        expect(blindSrc).toMatch(/htmlFor="blind-eur-input"/);
        expect(blindSrc).toMatch(/htmlFor="blind-usdt-input"/);
    });

    it('P2-C FE: Helpers extraídos de CatalogImporter calculan costos unitarios, PVP y alertas de auditoría con precisión', () => {
        expect(roundExact(1.2345678, 4)).toBe(1.2346);
        expect(formatSmartUsd(0.045)).toBe('0.045');
        expect(formatSmartUsd(12.5)).toBe('12.50');
        expect(computeUnitCostExact(24, 12)).toBe(2);
        expect(computeSalesPriceExact(24, 12, 30)).toBe(2.6);
        expect(computeSalesPriceExact(24, 12, 30, 3.15)).toBe(3.15);

        expect(isItemReadyToSave({ isNew: true })).toBe(true);
        expect(isItemReadyToSave({ isNew: false, approved: true, matchedProduct: { id: 'p1' } })).toBe(true);
        expect(isItemReadyToSave({ isNew: false, approved: false, matchedProduct: { id: 'p1' } })).toBe(false);

        expect(hasItemAuditAlert({ auditStatus: 'review' })).toBe(true);
        expect(hasItemAuditAlert({ price: 20, quantity: 10, matchedProduct: { cost: 1 } })).toBe(true);
        expect(hasItemAuditAlert({ price: 11, quantity: 10, matchedProduct: { cost: 1 } })).toBe(false);

        expect(getLocalDateISO(new Date(2026, 0, 5))).toBe('2026-01-05');
    });
});
