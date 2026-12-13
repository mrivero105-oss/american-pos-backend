// --- UTILIDADES MATEMÁTICAS Y DE AUDITORÍA PARA IMPORTADOR DE CATÁLOGO / FACTURAS ---

export const roundExact = (val, decimals = 6) => {
    const num = Number(val);
    if (isNaN(num) || !isFinite(num)) return 0;
    const factor = Math.pow(10, decimals);
    return Math.round((num + Number.EPSILON) * factor) / factor;
};

export const formatSmartUsd = (val) => {
    const num = Number(val || 0);
    if (isNaN(num) || !isFinite(num)) return '0.00';
    const abs = Math.abs(num);
    if (abs > 0 && abs < 0.1) {
        return num.toFixed(4).replace(/0+$/, '').replace(/\.$/, '.00').padEnd(4, '0');
    }
    return num.toFixed(2);
};

export const formatBs = (val) => {
    const num = Number(val || 0);
    if (isNaN(num) || !isFinite(num)) return '0,00';
    return num.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

export const computeUnitCostExact = (bulkPrice, unitsPerBulk) => {
    const safeBulk = Math.max(0, Number(bulkPrice || 0));
    const safeUnits = Math.max(1, Number(unitsPerBulk || 1));
    return roundExact(safeBulk / safeUnits, 6);
};

export const computeSalesPriceExact = (bulkPrice, unitsPerBulk, margin, manualPvp = null) => {
    if (manualPvp !== null && manualPvp !== undefined && Number(manualPvp) > 0) {
        const explicit = Number(manualPvp);
        return explicit < 0.1 ? roundExact(explicit, 4) : roundExact(explicit, 2);
    }
    const unitCost = computeUnitCostExact(bulkPrice, unitsPerBulk);
    const safeMargin = Number(margin || 0);
    const rawPvp = unitCost * (1 + safeMargin / 100);
    if (rawPvp <= 0) return 0;
    return rawPvp < 0.1 ? roundExact(rawPvp, 4) : roundExact(rawPvp, 2);
};

export const isItemReadyToSave = (item) => Boolean(item.isNew || (item.approved && item.matchedProduct));

export const hasItemAuditAlert = (item) => {
    if (!item) return false;
    if (item.auditStatus === 'review') return true;
    const oldCost = Number(item.matchedProduct?.currentCost ?? item.matchedProduct?.cost ?? 0);
    if (oldCost > 0) {
        const unitCost = computeUnitCostExact(item.price, item.quantity);
        const pct = Math.abs(((unitCost - oldCost) / oldCost) * 100);
        if (pct >= 35) return true;
    }
    return false;
};

export const getLocalDateISO = (d = new Date()) => {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
};

export const getConfiguredIvaPct = () => {
    try {
        const raw = localStorage.getItem('pos_business_settings');
        const parsed = raw ? JSON.parse(raw) : {};
        const val = Number(parsed?.ivaRate ?? parsed?.taxRate ?? 16);
        return val > 0 ? val : 16;
    } catch {
        return 16;
    }
};
