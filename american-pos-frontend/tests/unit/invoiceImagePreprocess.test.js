import { describe, it, expect } from 'vitest';
import { computeVerticalTileRegions, prepareInvoiceFilesForUpload } from '../../src/utils/invoiceImagePreprocess';

describe('invoiceImagePreprocess — tiling vertical y preparación de archivos', () => {
    it('no divide imágenes normales (relación aspecto < 2.05 o altura < 1500px)', () => {
        const standard = computeVerticalTileRegions(1200, 1600);
        expect(standard).toHaveLength(1);
        expect(standard[0]).toEqual({ x: 0, y: 0, width: 1200, height: 1600 });

        const smallLong = computeVerticalTileRegions(400, 1200);
        expect(smallLong).toHaveLength(1);
    });

    it('divide tickets/facturas muy alargadas en 2-3 franjas verticales con solapamiento', () => {
        const regions = computeVerticalTileRegions(1000, 3200);
        expect(regions.length).toBeGreaterThanOrEqual(2);
        expect(regions.length).toBeLessThanOrEqual(3);
        expect(regions[0].y).toBe(0);
        const last = regions[regions.length - 1];
        expect(last.y + last.height).toBe(3200);
        for (let i = 1; i < regions.length; i++) {
            const prevBottom = regions[i - 1].y + regions[i - 1].height;
            expect(regions[i].y).toBeLessThan(prevBottom);
        }
    });

    it('preserva PDFs intactos sin intentar tiling y limita multi-archivo a 6', async () => {
        const pdf = new File(['%PDF-1.4'], 'factura.pdf', { type: 'application/pdf' });
        const singleRes = await prepareInvoiceFilesForUpload([pdf]);
        expect(singleRes.splitOriginalFirst).toBe(false);
        expect(singleRes.files).toHaveLength(1);
        expect(singleRes.files[0].name).toBe('factura.pdf');

        const many = Array.from({ length: 8 }, (_, idx) => new File(['x'], `p${idx}.jpg`, { type: 'image/jpeg' }));
        const multiRes = await prepareInvoiceFilesForUpload(many);
        expect(multiRes.splitOriginalFirst).toBe(false);
        expect(multiRes.files).toHaveLength(6);
    });
});
