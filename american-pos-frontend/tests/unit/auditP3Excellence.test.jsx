import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { computeCheckoutStats } from '../../src/utils/checkoutStatsCalculator';
import { db } from '../../src/services/db';

function walkJsx(dir) {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) out.push(...walkJsx(full));
        else if (ent.name.endsWith('.jsx')) out.push(full);
    }
    return out;
}

describe('Auditoría P3 — Excelencia Frontend (Seguridad JSX, A11y >75%, Checkout Puro y Concurrencia DB)', () => {
    it('P3-B: 0 ocurrencias de dangerouslySetInnerHTML en todo american-pos-frontend/src', () => {
        const srcRoot = path.resolve(process.cwd(), 'src');
        const hits = [];
        for (const f of walkJsx(srcRoot)) {
            const src = fs.readFileSync(f, 'utf8');
            if (/dangerouslySetInnerHTML/.test(src)) {
                hits.push(path.relative(srcRoot, f));
            }
        }
        expect(hits).toEqual([]);
    });

    it('P3-C1: Cobertura real de <label htmlFor> >= 75% en src/ (excluyendo DashboardLayout)', () => {
        const srcRoot = path.resolve(process.cwd(), 'src');
        let total = 0;
        let withFor = 0;
        for (const f of walkJsx(srcRoot)) {
            const src = fs.readFileSync(f, 'utf8');
            const labels = src.match(/<label\b[^>]*>/g) || [];
            total += labels.length;
            withFor += labels.filter((l) => /\bhtmlFor=/.test(l)).length;
        }
        const pct = total > 0 ? (withFor / total) * 100 : 100;
        expect(pct).toBeGreaterThanOrEqual(75);
    });

    it('P3-C2: computeCheckoutStats calcula IGTF 3%, pagos mixtos USD/VES/EUR/USDT, tolerancia FX y vueltos con precisión', () => {
        // 1. Pago exacto en efectivo USD con IGTF 3% en Venezuela: $103 cubre $100 + $3 IGTF
        const cashIgtf = computeCheckoutStats({
            payments: { cash: { amount: 103, currency: 'USD' } },
            total: 100,
            activeExchangeRate: 40,
            isSingle: false,
            igtfEnabled: true,
            igtfRate: 3
        });
        expect(cashIgtf.isInsufficient).toBe(false);
        expect(cashIgtf.currentIgtfUsd).toBe(3);
        expect(cashIgtf.totalToPayUsd).toBe(103);
        expect(cashIgtf.changeUsd).toBe(0);

        // 2. Pago en Bolívares exactos (sin IGTF)
        const vesExact = computeCheckoutStats({
            payments: { pago_movil: { amount: 4000, currency: 'VES' } },
            total: 100,
            activeExchangeRate: 40,
            isSingle: false,
            igtfEnabled: true,
            igtfRate: 3
        });
        expect(vesExact.isInsufficient).toBe(false);
        expect(vesExact.currentIgtfUsd).toBe(0);
        expect(vesExact.changeBs).toBe(0);

        // 3. Pago en Binance USDT con tasa P2P (48 Bs/USDT vs BCV 40 Bs/$): 100 USDT -> 4800 Bs -> $120 equivalentes -> vuelto $20
        const binance = computeCheckoutStats({
            payments: { binance_usdt: { amount: 100, currency: 'USDT', cryptoRate: 48 } },
            total: 100,
            activeExchangeRate: 40,
            isSingle: false,
            igtfEnabled: false,
            businessSettings: { binanceRate: 48 }
        });
        expect(binance.isInsufficient).toBe(false);
        expect(binance.changeUsd).toBe(20);

        // 4. Pago insuficiente
        const partial = computeCheckoutStats({
            payments: { cash: { amount: 30, currency: 'USD' } },
            total: 100,
            activeExchangeRate: 40,
            isSingle: false,
            igtfEnabled: false
        });
        expect(partial.isInsufficient).toBe(true);
        expect(partial.remainingUsd).toBe(70);
        expect(partial.remainingBs).toBe(2800);
    });

    it('P3-D: db.put concurrente durante db.replaceAllAtomic se serializa en FIFO sin perder la actualización local', async () => {
        const bulkCatalog = Array.from({ length: 25 }, (_, i) => ({
            id: `p-${i + 1}`,
            name: `Producto ${i + 1}`,
            stockQuantity: 10
        }));

        // Lanzar replaceAllAtomic y un put inmediato concurrente sobre el mismo store 'products'
        const replacePromise = db.replaceAllAtomic('products', bulkCatalog);
        const putPromise = db.put('products', {
            id: 'p-1',
            name: 'Producto 1',
            stockQuantity: 7
        });

        await Promise.all([replacePromise, putPromise]);

        const updated = await db.getById('products', 'p-1');
        expect(updated).toBeTruthy();
        expect(updated.stockQuantity).toBe(7);

        const untouched = await db.getById('products', 'p-25');
        expect(untouched).toBeTruthy();
        expect(untouched.stockQuantity).toBe(10);
    });
});
