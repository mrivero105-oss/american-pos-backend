import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  ArrowLeft,
  RefreshCw,
  TrendingUp,
  DollarSign,
  Receipt,
  AlertTriangle,
  Wallet,
  CreditCard,
  Package,
  BarChart3,
  Clock
} from 'lucide-react';
import api from '../../services/api';
import cloudAuthAndDataService from '../../services/cloudAuthAndDataService';
import { isDollarOnlyCountry } from '../../utils/format';
import {
  extractNetSalePaymentParts,
  computeGrossMarginStats,
  isCancelledSale
} from '../../domain/paymentAccounting';

const RANGE_OPTIONS = [
  { id: 'today', label: 'Hoy', days: 1 },
  { id: 'week', label: '7 días', days: 7 },
  { id: 'month', label: '30 días', days: 30 }
];

function getRangeBounds(rangeId) {
  const now = new Date();
  const endDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
  if (rangeId === 'week') start.setDate(start.getDate() - 6);
  else if (rangeId === 'month') start.setDate(start.getDate() - 29);
  const startDateStr = `${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}-${String(start.getDate()).padStart(2, '0')}`;
  return {
    startMs: start.getTime(),
    startDateStr,
    endDateStr,
    timezoneOffset: now.getTimezoneOffset()
  };
}

/**
 * Dashboard Ejecutivo Nativo para Dueño / Gerente (LAN y 4G Tailscale Funnel).
 * 100% libre de dependencias pesadas (sin Recharts), con fallback offline sobre datos locales.
 */
export default function MobileOwnerDashboardView({
  salesHistory = [],
  products = [],
  exchangeRate = 1,
  businessInfo = {},
  isOnline = true,
  T,
  isLight = false,
  onBackToPOS,
  onOpenInventory,
  onOpenSales,
  onOpenCash
}) {
  const isDollarCountry = isDollarOnlyCountry(
    typeof localStorage !== 'undefined' ? localStorage.getItem('pos_country') : ''
  );
  const [range, setRange] = useState('today');
  const [loading, setLoading] = useState(false);
  const [remoteSales, setRemoteSales] = useState(null);
  const [salesTruncated, setSalesTruncated] = useState(false);
  const [dataSourceMode, setDataSourceMode] = useState(isOnline ? 'pc' : 'offline');
  const [activeShifts, setActiveShifts] = useState([]);
  const [expensesTotalUsd, setExpensesTotalUsd] = useState(0);
  const [lastUpdatedAt, setLastUpdatedAt] = useState(null);

  const loadExecutiveData = useCallback(async () => {
    setLoading(true);
    setSalesTruncated(false);
    const { startMs, startDateStr, endDateStr, timezoneOffset } = getRangeBounds(range);
    try {
      if (cloudAuthAndDataService.isCloudOnlyMode()) {
        const cloudLimit = range === 'today' ? 250 : 1000;
        const cloudSalesRes = await cloudAuthAndDataService.fetchCloudSales(cloudLimit).catch(() => null);
        if (cloudSalesRes?.ok && Array.isArray(cloudSalesRes.sales)) {
          setRemoteSales(cloudSalesRes.sales);
          setSalesTruncated(cloudSalesRes.sales.length >= cloudLimit);
          setDataSourceMode('cloud');
        } else {
          setDataSourceMode('offline');
        }
        setLastUpdatedAt(new Date());
        return;
      }

      // Paginar ventas del rango real (startDate..endDate) para jamás truncar silenciosamente 7/30 días a 250 tickets
      const fetchAllSalesForRange = async () => {
        const pageSize = 250;
        const maxPages = 12; // hasta 3,000 ventas en rango
        const collected = [];
        let truncated = false;
        for (let page = 1; page <= maxPages; page++) {
          const resp = await api.get('/sales', {
            params: { startDate: startDateStr, endDate: endDateStr, timezoneOffset, page, limit: pageSize },
            timeout: 10000
          });
          const raw = resp?.data;
          const rows = Array.isArray(raw) ? raw : (Array.isArray(raw?.sales) ? raw.sales : (Array.isArray(raw?.data) ? raw.data : []));
          collected.push(...rows);
          const totalPages = Number(raw?.pagination?.totalPages || 0);
          if (rows.length < pageSize || (totalPages > 0 && page >= totalPages)) {
            break;
          }
          if (page === maxPages) {
            truncated = true;
          }
        }
        return { rows: collected, truncated };
      };

      const [salesRes, shiftRes, expRes] = await Promise.allSettled([
        fetchAllSalesForRange(),
        api.get('/cash/active', { timeout: 6000 }),
        api.get('/expenses', { params: { startDate: startDateStr, endDate: endDateStr, limit: 500 }, timeout: 7000 })
      ]);

      if (salesRes.status === 'fulfilled') {
        setRemoteSales(salesRes.value.rows);
        setSalesTruncated(Boolean(salesRes.value.truncated));
        setDataSourceMode('pc');
      } else if (cloudAuthAndDataService.canReadFromSupabaseCloud()) {
        const cloudLimit = range === 'today' ? 250 : 1000;
        const cloudSalesRes = await cloudAuthAndDataService.fetchCloudSales(cloudLimit).catch(() => null);
        if (cloudSalesRes?.ok && Array.isArray(cloudSalesRes.sales)) {
          setRemoteSales(cloudSalesRes.sales);
          setSalesTruncated(cloudSalesRes.sales.length >= cloudLimit);
          setDataSourceMode('cloud');
        } else {
          setDataSourceMode('offline');
        }
      } else {
        setDataSourceMode('offline');
      }

      if (shiftRes.status === 'fulfilled') {
        const d = shiftRes.value?.data;
        if (Array.isArray(d)) {
          setActiveShifts(d.filter((s) => s && s.status !== 'closed'));
        } else if (d && (d.id || d.shift?.id)) {
          const single = d.shift || d;
          setActiveShifts(single.status === 'closed' ? [] : [single]);
        } else {
          setActiveShifts([]);
        }
      }

      if (expRes.status === 'fulfilled') {
        const rawExp = expRes.value?.data;
        const listExp = Array.isArray(rawExp) ? rawExp : (Array.isArray(rawExp?.expenses) ? rawExp.expenses : []);
        const sumUsd = listExp.reduce((acc, item) => {
          const ts = new Date(item?.date || item?.createdAt || 0).getTime();
          if (!Number.isFinite(ts) || ts < startMs) return acc;
          const isVes = item?.currency === 'VES' || item?.currency === 'BS';
          const rateUsed = Number(item?.exchangeRate || exchangeRate || 1) || 1;
          const amtUsd = item?.amountUsd !== undefined && item?.amountUsd !== null
            ? Number(item.amountUsd)
            : (isVes ? Number(item?.amount || 0) / rateUsed : Number(item?.amount || 0));
          return acc + (Number.isFinite(amtUsd) ? amtUsd : 0);
        }, 0);
        setExpensesTotalUsd(sumUsd);
      }

      setLastUpdatedAt(new Date());
    } finally {
      setLoading(false);
    }
  }, [range, exchangeRate]);

  useEffect(() => {
    loadExecutiveData();
  }, [loadExecutiveData]);

  const effectiveSales = useMemo(() => {
    const source = Array.isArray(remoteSales) ? remoteSales : salesHistory;
    const { startMs } = getRangeBounds(range);
    return (Array.isArray(source) ? source : []).filter((s) => {
      if (!s || isCancelledSale(s)) return false;
      const ts = new Date(s.date || s.createdAt || s.timestamp || 0).getTime();
      return Number.isFinite(ts) && ts >= startMs;
    });
  }, [remoteSales, salesHistory, range]);

  const metrics = useMemo(() => {
    let totalUsd = 0;
    let totalBs = 0;
    const methodTotals = new Map();
    const productStats = new Map();

    for (const sale of effectiveSales) {
      const sUsd = Number(sale.totalUSD ?? sale.total ?? 0);
      const sRate = Number(sale.exchangeRate || exchangeRate || 1) || 1;
      const sBs = Number(sale.totalBS ?? (sUsd * sRate));
      totalUsd += Number.isFinite(sUsd) ? sUsd : 0;
      totalBs += Number.isFinite(sBs) ? sBs : 0;

      // Desglose neto de vueltos y conversión segura Bs -> USD
      const netParts = extractNetSalePaymentParts(sale, sRate, isDollarCountry);
      for (const part of netParts) {
        if (part.usd > 0) {
          methodTotals.set(part.label, (methodTotals.get(part.label) || 0) + part.usd);
        }
      }

      const items = Array.isArray(sale.items) ? sale.items : (Array.isArray(sale.SaleItems) ? sale.SaleItems : []);
      for (const it of items) {
        const name = String(it?.product?.name || it?.productName || it?.name || 'Producto').trim();
        const qty = Number(it?.quantity || 1);
        const revenue = Number(it?.subtotal ?? it?.finalSubtotal ?? (Number(it?.price || 0) * qty));
        const curr = productStats.get(name) || { name, qty: 0, revenue: 0 };
        curr.qty += qty;
        curr.revenue += Number.isFinite(revenue) ? revenue : 0;
        productStats.set(name, curr);
      }
    }

    const ticketCount = effectiveSales.length;
    const avgTicketUsd = ticketCount > 0 ? totalUsd / ticketCount : 0;
    const marginStats = computeGrossMarginStats(effectiveSales);
    const estimatedGrossProfitUsd = marginStats.grossProfitUsd;

    const paymentBreakdown = Array.from(methodTotals.entries())
      .map(([label, amountUsd]) => ({
        label,
        amountUsd,
        pct: totalUsd > 0 ? Math.min(100, (amountUsd / totalUsd) * 100) : 0
      }))
      .sort((a, b) => b.amountUsd - a.amountUsd);

    const topProducts = Array.from(productStats.values())
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 5);

    return {
      totalUsd,
      totalBs,
      ticketCount,
      avgTicketUsd,
      estimatedGrossProfitUsd,
      costCoveragePct: marginStats.costCoveragePct,
      paymentBreakdown,
      topProducts
    };
  }, [effectiveSales, exchangeRate, isDollarCountry]);

  const stockAlerts = useMemo(() => {
    const list = Array.isArray(products) ? products : [];
    let outOfStock = 0;
    let lowStock = 0;
    const criticalItems = [];
    for (const p of list) {
      if (!p || p.isService || p.unlimitedStock) continue;
      const qty = Number(p.stockQuantity ?? p.stock ?? 0);
      const min = Number(p.minStock ?? p.min_stock ?? 5);
      if (qty <= 0) {
        outOfStock += 1;
        if (criticalItems.length < 5) criticalItems.push({ id: p.id, name: p.name || p.nombre, qty });
      } else if (qty <= min) {
        lowStock += 1;
        if (criticalItems.length < 5) criticalItems.push({ id: p.id, name: p.name || p.nombre, qty });
      }
    }
    return { outOfStock, lowStock, criticalItems };
  }, [products]);

  return (
    <div className={`flex-1 min-h-0 flex flex-col overflow-hidden w-full ${T.appBg}`}>
      {/* Header Ejecutivo */}
      <div className={`px-3 py-2.5 border-b ${T.border} ${T.subPanelBg} flex items-center justify-between gap-2 shrink-0`}>
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={onBackToPOS}
            className={`min-h-[40px] px-2.5 rounded-xl ${T.btnGhost} border ${T.border} flex items-center gap-1 text-xs font-black cursor-pointer active:scale-95 shrink-0`}
          >
            <ArrowLeft size={14} />
            <span>POS</span>
          </button>
          <div className="min-w-0">
            <h2 className={`font-black text-sm ${T.textPrimary} truncate leading-tight flex items-center gap-1.5`}>
              <TrendingUp size={15} className="text-emerald-500 shrink-0" />
              <span>Panel Ejecutivo</span>
            </h2>
            <p className={`text-[10px] ${T.textMuted} truncate`}>
              {businessInfo?.name || 'Isaac POS'} • {dataSourceMode === 'cloud' ? 'Nube 24/7' : (isOnline && dataSourceMode === 'pc' ? 'En vivo' : 'Vista offline')}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={loadExecutiveData}
          disabled={loading}
          aria-label="Actualizar panel ejecutivo"
          className={`min-h-[40px] min-w-[40px] rounded-xl border ${T.border} ${T.btnGhost} flex items-center justify-center cursor-pointer active:scale-95 disabled:opacity-50 shrink-0`}
        >
          <RefreshCw size={15} className={loading ? 'animate-spin text-emerald-500' : ''} />
        </button>
      </div>

      {/* Selector de Período */}
      <div className={`px-3 py-2 border-b ${T.border} flex items-center justify-between gap-2 shrink-0`}>
        <div className="flex items-center gap-1.5">
          {RANGE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => setRange(opt.id)}
              className={`min-h-[36px] px-3 rounded-xl text-xs font-black transition-all cursor-pointer active:scale-95 ${
                range === opt.id
                  ? 'bg-emerald-500 text-slate-950 shadow-sm'
                  : `${T.btnGhost} border ${T.border} ${T.textSecondary}`
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
        {lastUpdatedAt && (
          <span className={`text-[10px] font-mono ${T.textMuted} flex items-center gap-1 shrink-0`}>
            <Clock size={10} />
            {lastUpdatedAt.toLocaleTimeString('es-VE', { hour: '2-digit', minute: '2-digit' })}
          </span>
        )}
      </div>

      {/* Cuerpo Scrolleable */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-3 custom-scrollbar">
        {/* Tarjeta Principal de Ingresos */}
        <div className="rounded-2xl p-4 bg-gradient-to-br from-emerald-600 to-teal-700 text-white shadow-lg space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-black uppercase tracking-widest text-emerald-100">
              Ventas Totales ({RANGE_OPTIONS.find((r) => r.id === range)?.label})
            </span>
            <DollarSign size={18} className="text-emerald-200" />
          </div>
          <div className="text-3xl font-black font-mono tabular-nums tracking-tight leading-none">
            ${metrics.totalUsd.toFixed(2)}
          </div>
          {!isDollarCountry && (
            <div className="text-xs font-extrabold font-mono text-amber-200 tabular-nums">
              Bs. {metrics.totalBs.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              <span className="text-[10px] text-emerald-100/80 ml-1.5 font-sans">
                (Tasa {Number(exchangeRate || 1).toFixed(2)})
              </span>
            </div>
          )}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-2 border-t border-white/15 text-center">
            <div>
              <span className="text-[9.5px] uppercase text-emerald-100/80 block font-bold">Tickets</span>
              <span className="text-sm font-black font-mono">{metrics.ticketCount}</span>
            </div>
            <div>
              <span className="text-[9.5px] uppercase text-emerald-100/80 block font-bold">Ticket Prom.</span>
              <span className="text-sm font-black font-mono">${metrics.avgTicketUsd.toFixed(2)}</span>
            </div>
            <div>
              <span className="text-[9.5px] uppercase text-emerald-100/80 block font-bold">
                Margen{metrics.costCoveragePct > 0 && metrics.costCoveragePct < 100 ? ` (${metrics.costCoveragePct}%)` : ''}
              </span>
              <span className="text-sm font-black font-mono">
                {metrics.estimatedGrossProfitUsd !== null ? `$${metrics.estimatedGrossProfitUsd.toFixed(2)}` : 'N/D'}
              </span>
            </div>
            <div>
              <span className="text-[9.5px] uppercase text-emerald-100/80 block font-bold">Gastos</span>
              <span className="text-sm font-black font-mono">${expensesTotalUsd.toFixed(2)}</span>
            </div>
          </div>
          {salesTruncated && (
            <p className="text-[10px] font-semibold text-amber-100/90 pt-1">
              ⚠️ Muestra limitada por volumen ({metrics.ticketCount} tickets recientes). Para auditoría completa del mes consulta Reportes PC.
            </p>
          )}
        </div>

        {/* Accesos Rápidos de Estado: Cajas y Stock */}
        <div className="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            onClick={() => onOpenCash?.()}
            className={`p-3 rounded-2xl border ${T.border} ${T.modalCard} text-left space-y-1 cursor-pointer active:scale-[0.98] transition-transform`}
          >
            <div className="flex items-center justify-between">
              <Wallet size={16} className="text-blue-500" />
              <span className={`text-[10px] font-black px-1.5 py-0.5 rounded-full ${
                activeShifts.length > 0 ? 'bg-emerald-500/15 text-emerald-500' : 'bg-slate-500/15 text-slate-400'
              }`}>
                {activeShifts.length > 0 ? `${activeShifts.length} abierta(s)` : 'Sin turno'}
              </span>
            </div>
            <p className={`text-xs font-black ${T.textPrimary}`}>Control de Caja</p>
            <p className={`text-[10px] ${T.textMuted} truncate`}>Ver arqueo y Cierre Z</p>
          </button>

          <button
            type="button"
            onClick={() => onOpenInventory?.()}
            className={`p-3 rounded-2xl border ${T.border} ${T.modalCard} text-left space-y-1 cursor-pointer active:scale-[0.98] transition-transform`}
          >
            <div className="flex items-center justify-between">
              <AlertTriangle size={16} className={stockAlerts.outOfStock > 0 ? 'text-rose-500' : 'text-amber-500'} />
              <span className={`text-[10px] font-black px-1.5 py-0.5 rounded-full ${
                stockAlerts.outOfStock > 0 ? 'bg-rose-500/15 text-rose-500' : 'bg-amber-500/15 text-amber-500'
              }`}>
                {stockAlerts.outOfStock} agot. • {stockAlerts.lowStock} bajos
              </span>
            </div>
            <p className={`text-xs font-black ${T.textPrimary}`}>Salud Inventario</p>
            <p className={`text-[10px] ${T.textMuted} truncate`}>{products.length} productos totales</p>
          </button>
        </div>

        {/* Desglose por Método de Pago */}
        <div className={`rounded-2xl border ${T.border} ${T.modalCard} p-3.5 space-y-2.5`}>
          <div className="flex items-center justify-between">
            <h3 className={`text-xs font-black uppercase tracking-wider ${T.textPrimary} flex items-center gap-1.5`}>
              <CreditCard size={14} className="text-indigo-500" />
              <span>Ingresos por Método de Pago</span>
            </h3>
            {onOpenSales && (
              <button
                type="button"
                onClick={onOpenSales}
                className="text-[11px] font-extrabold text-emerald-500 cursor-pointer flex items-center gap-1"
              >
                <Receipt size={12} />
                <span>Ver tickets</span>
              </button>
            )}
          </div>

          {metrics.paymentBreakdown.length === 0 ? (
            <p className={`text-xs ${T.textMuted} py-3 text-center`}>
              Aún no hay ventas registradas en este período.
            </p>
          ) : (
            <div className="space-y-2">
              {metrics.paymentBreakdown.map((row) => (
                <div key={row.label} className="space-y-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className={`font-bold ${T.textPrimary}`}>{row.label}</span>
                    <span className="font-mono font-black text-emerald-500 tabular-nums">
                      ${row.amountUsd.toFixed(2)} <span className={`text-[10px] ${T.textMuted}`}>({row.pct.toFixed(0)}%)</span>
                    </span>
                  </div>
                  <div className={`w-full h-2 rounded-full overflow-hidden ${isLight ? 'bg-slate-200' : 'bg-slate-800'}`}>
                    <div
                      className="h-full rounded-full bg-emerald-500 transition-all duration-300"
                      style={{ width: `${Math.max(3, row.pct)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Top 5 Productos Más Vendidos */}
        <div className={`rounded-2xl border ${T.border} ${T.modalCard} p-3.5 space-y-2.5`}>
          <h3 className={`text-xs font-black uppercase tracking-wider ${T.textPrimary} flex items-center gap-1.5`}>
            <BarChart3 size={14} className="text-emerald-500" />
            <span>Top Productos Vendidos</span>
          </h3>
          {metrics.topProducts.length === 0 ? (
            <p className={`text-xs ${T.textMuted} py-2 text-center`}>Sin movimientos de productos en el rango.</p>
          ) : (
            <div className="divide-y divide-slate-500/15">
              {metrics.topProducts.map((item, idx) => (
                <div key={item.name} className="py-2 flex items-center justify-between gap-2 text-xs">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="w-5 h-5 rounded-lg bg-emerald-500/15 text-emerald-500 font-mono font-black text-[10px] flex items-center justify-center shrink-0">
                      {idx + 1}
                    </span>
                    <span className={`font-bold truncate ${T.textPrimary}`}>{item.name}</span>
                  </div>
                  <div className="text-right shrink-0 font-mono">
                    <span className="font-black text-emerald-500 block leading-tight">${item.revenue.toFixed(2)}</span>
                    <span className={`text-[10px] ${T.textMuted}`}>{item.qty} uds</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Productos Críticos en Stock */}
        {stockAlerts.criticalItems.length > 0 && (
          <div className={`rounded-2xl border border-rose-500/30 ${T.modalCard} p-3.5 space-y-2`}>
            <h3 className="text-xs font-black uppercase tracking-wider text-rose-500 flex items-center gap-1.5">
              <Package size={14} />
              <span>Reponer Inventario Urgente</span>
            </h3>
            <div className="space-y-1.5">
              {stockAlerts.criticalItems.map((p) => (
                <div key={p.id} className="flex items-center justify-between text-xs">
                  <span className={`font-bold truncate ${T.textPrimary}`}>{p.name}</span>
                  <span className={`font-mono font-black px-2 py-0.5 rounded-lg text-[10px] shrink-0 ${
                    p.qty <= 0 ? 'bg-rose-500/20 text-rose-500' : 'bg-amber-500/20 text-amber-500'
                  }`}>
                    {p.qty <= 0 ? 'AGOTADO' : `Quedan ${p.qty}`}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
