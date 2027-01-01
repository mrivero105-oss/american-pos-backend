import { useState, useEffect, useCallback, useRef } from 'react';
import api from '../services/api';
import toast from 'react-hot-toast';
import {
    Search,
    RefreshCw,
    Download,
    Printer,
    Link2,
    CheckCircle2,
    AlertTriangle,
    Clock,
    X,
    Calendar
} from 'lucide-react';

function fmtVes(value) {
    const num = Number(value || 0);
    const formatted = Number.isFinite(num)
        ? num.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : '0,00';
    return `Bs ${formatted}`;
}

function fmtUsd(value) {
    const num = Number(value || 0);
    const formatted = Number.isFinite(num)
        ? num.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
        : '0,00';
    return `$${formatted}`;
}

function fmtPhone(value) {
    const digits = String(value || '').replace(/\D+/g, '');
    if (!digits) return '';
    const local = digits.length === 12 && digits.startsWith('58') ? `0${digits.slice(2)}` : digits;
    if (local.length === 11 && local.startsWith('04')) {
        return `${local.slice(0, 4)}-${local.slice(4)}`;
    }
    return String(value);
}

function fmtPayer(tx) {
    if (tx?.payer_name) return tx.payer_name;
    if (tx?.payer_phone) return fmtPhone(tx.payer_phone);
    return '—';
}

function isoToday(offsetDays = 0) {
    const d = new Date(Date.now() + offsetDays * 86400000);
    return d.toISOString().slice(0, 10);
}

export default function ReconcilerPanel({ mode = 'unmatched', isAdmin = false, onUnmatchedCountChange, onLinked }) {
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');

    // Pagos BDV sin enlazar
    const [unmatched, setUnmatched] = useState([]);
    const [q, setQ] = useState('');
    const [from, setFrom] = useState('');
    const [to, setTo] = useState('');

    // Modal enlazar a venta
    const [linkingTx, setLinkingTx] = useState(null);
    const [saleRefInput, setSaleRefInput] = useState('');
    const [linkNotes, setLinkNotes] = useState('');
    const [linkingBusy, setLinkingBusy] = useState(false);

    // Cuadre diario y rango
    const [dailyDate, setDailyDate] = useState(() => isoToday(0));
    const [daily, setDaily] = useState(null);
    const [rangeFrom, setRangeFrom] = useState(() => isoToday(-6));
    const [rangeTo, setRangeTo] = useState(() => isoToday(0));
    const [rangeData, setRangeData] = useState(null);

    const loadUnmatched = useCallback(async (override = null) => {
        setLoading(true);
        setError('');
        try {
            const params = {};
            const effQ = override ? override.q : q;
            const effFrom = override ? override.from : from;
            const effTo = override ? override.to : to;
            if (effQ?.trim()) params.q = effQ.trim();
            if (effFrom) params.from = effFrom;
            if (effTo) params.to = effTo;

            const { data } = await api.get('/sales/reconciler/unmatched', { params });
            const items = Array.isArray(data?.items) ? data.items : [];
            setUnmatched(items);
            if (!effQ?.trim() && !effFrom && !effTo && typeof onUnmatchedCountChange === 'function') {
                onUnmatchedCountChange(items.length);
            }
        } catch (err) {
            setError(err?.response?.data?.error || err.message || 'No se pudo cargar Pagos BDV.');
        } finally {
            setLoading(false);
        }
    }, [q, from, to, onUnmatchedCountChange]);

    const loadDaily = useCallback(async (targetDate = dailyDate) => {
        setLoading(true);
        setError('');
        try {
            const { data } = await api.get('/sales/reconciler/daily', { params: { date: targetDate } });
            setDaily(data || null);
        } catch (err) {
            setError(err?.response?.data?.error || err.message || 'No se pudo cargar el cuadre diario.');
        } finally {
            setLoading(false);
        }
    }, [dailyDate]);

    const loadRange = useCallback(async (targetFrom = rangeFrom, targetTo = rangeTo) => {
        try {
            const { data } = await api.get('/sales/reconciler/range', {
                params: { from: targetFrom, to: targetTo }
            });
            setRangeData(data || null);
        } catch (err) {
            toast.error(err?.response?.data?.error || err.message || 'No se pudo cargar el resumen.');
        }
    }, [rangeFrom, rangeTo]);

    const loadUnmatchedRef = useRef(loadUnmatched);
    const loadDailyRef = useRef(loadDaily);
    const loadRangeRef = useRef(loadRange);
    const dailyDateRef = useRef(dailyDate);
    const rangeFromRef = useRef(rangeFrom);
    const rangeToRef = useRef(rangeTo);

    loadUnmatchedRef.current = loadUnmatched;
    loadDailyRef.current = loadDaily;
    loadRangeRef.current = loadRange;
    dailyDateRef.current = dailyDate;
    rangeFromRef.current = rangeFrom;
    rangeToRef.current = rangeTo;

    useEffect(() => {
        if (mode === 'unmatched') {
            loadUnmatchedRef.current();
        } else if (mode === 'daily') {
            loadDailyRef.current(dailyDateRef.current);
            loadRangeRef.current(rangeFromRef.current, rangeToRef.current);
        }
    }, [mode]);

    const handleDownloadCsv = async () => {
        try {
            const res = await api.get('/sales/reconciler/daily.csv', {
                params: { date: dailyDate },
                responseType: 'blob'
            });
            const blob = new Blob([res.data], { type: 'text/csv;charset=utf-8;' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `cuadre-bdv-${dailyDate}.csv`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            URL.revokeObjectURL(url);
            toast.success(`CSV del ${dailyDate} descargado`);
        } catch (err) {
            toast.error(err?.response?.data?.error || err.message || 'No se pudo exportar el CSV');
        }
    };

    const handlePresetRange = (days) => {
        const nextTo = isoToday(0);
        const nextFrom = isoToday(-(days - 1));
        setRangeFrom(nextFrom);
        setRangeTo(nextTo);
        loadRange(nextFrom, nextTo);
    };

    const handleLinkSubmit = async (e) => {
        e.preventDefault();
        if (!linkingTx || !saleRefInput.trim()) return;
        setLinkingBusy(true);
        try {
            await api.post(`/sales/reconciler/payments/${encodeURIComponent(linkingTx.id)}/link`, {
                externalOrderId: saleRefInput.trim(),
                notes: linkNotes.trim() || undefined
            });
            toast.success(`Referencia ${linkingTx.reference} enlazada correctamente`);
            setLinkingTx(null);
            setSaleRefInput('');
            setLinkNotes('');
            await loadUnmatched();
            if (typeof onLinked === 'function') onLinked();
        } catch (err) {
            toast.error(err?.response?.data?.error || err.message || 'Error al enlazar pago');
        } finally {
            setLinkingBusy(false);
        }
    };

    if (mode === 'unmatched') {
        return (
            <div className="px-1 sm:px-4 lg:px-6 space-y-4">
                <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs">
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                        <div>
                            <h2 className="text-base font-bold text-slate-900 dark:text-white">
                                Pagos BDV recibidos sin enlazar
                            </h2>
                            <p className="text-xs text-slate-500 dark:text-slate-400">
                                Notificaciones confirmadas desde BDV Listener (0102) pendientes de facturar o enlazar.
                            </p>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                            <div className="relative">
                                <Search size={14} className="absolute left-2.5 top-2.5 text-slate-400 pointer-events-none" />
                                <input
                                    type="search"
                                    value={q}
                                    onChange={(e) => setQ(e.target.value)}
                                    onKeyDown={(e) => e.key === 'Enter' && loadUnmatched()}
                                    placeholder="Ref., nombre o teléfono..."
                                    className="h-9 pl-8 pr-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-white"
                                />
                            </div>
                            <input
                                type="date"
                                value={from}
                                onChange={(e) => setFrom(e.target.value)}
                                className="h-9 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-white"
                            />
                            <input
                                type="date"
                                value={to}
                                onChange={(e) => setTo(e.target.value)}
                                className="h-9 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-white"
                            />
                            <button
                                type="button"
                                onClick={() => loadUnmatched()}
                                disabled={loading}
                                className="h-9 px-3 rounded-lg bg-primary-600 hover:bg-primary-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                            >
                                <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
                                Buscar
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    setQ('');
                                    setFrom('');
                                    setTo('');
                                    loadUnmatched({ q: '', from: '', to: '' });
                                }}
                                className="h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-xs font-semibold hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                            >
                                Limpiar
                            </button>
                        </div>
                    </div>

                    {error && (
                        <div className="mt-3 p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300">
                            {error}
                        </div>
                    )}

                    <div className="mt-4 overflow-x-auto">
                        <table className="w-full text-left border-collapse text-xs">
                            <thead>
                                <tr className="border-b border-slate-200 dark:border-slate-800 text-[11px] uppercase tracking-wider text-slate-500 dark:text-slate-400">
                                    <th className="py-2.5 px-3">Canal / Banco</th>
                                    <th className="py-2.5 px-3">Referencia</th>
                                    <th className="py-2.5 px-3">Pagador</th>
                                    <th className="py-2.5 px-3 text-right">Monto</th>
                                    <th className="py-2.5 px-3">Fecha / Hora</th>
                                    <th className="py-2.5 px-3">Estado</th>
                                    <th className="py-2.5 px-3 text-right">Acción</th>
                                </tr>
                            </thead>
                            <tbody>
                                {unmatched.length === 0 ? (
                                    <tr>
                                        <td colSpan={7} className="py-10 text-center text-slate-500 dark:text-slate-400">
                                            {loading ? 'Consultando pagos recibidos...' : 'No hay pagos recibidos sin enlazar con esos filtros.'}
                                        </td>
                                    </tr>
                                ) : unmatched.map((tx) => (
                                    <tr key={tx.id} className="border-b border-slate-100 dark:border-slate-800/70 hover:bg-slate-50 dark:hover:bg-slate-800/40">
                                        <td className="py-2.5 px-3">
                                            <div className="font-semibold text-slate-800 dark:text-slate-200">{tx.channel}</div>
                                            <div className="text-[11px] text-slate-500">Banco: {tx.bank_code}</div>
                                        </td>
                                        <td className="py-2.5 px-3 font-mono font-semibold text-slate-900 dark:text-white">{tx.reference}</td>
                                        <td className="py-2.5 px-3 text-slate-700 dark:text-slate-300">{fmtPayer(tx)}</td>
                                        <td className="py-2.5 px-3 text-right font-mono font-bold text-emerald-600 dark:text-emerald-400">
                                            {tx.currency === 'VES' ? fmtVes(tx.amount) : `${Number(tx.amount || 0).toFixed(2)} ${tx.currency}`}
                                        </td>
                                        <td className="py-2.5 px-3 text-slate-600 dark:text-slate-300">
                                            <div>{tx.tx_date ? String(tx.tx_date).slice(0, 10) : '—'}</div>
                                            {tx.tx_time && <div className="text-[11px] text-slate-500">{tx.tx_time}</div>}
                                        </td>
                                        <td className="py-2.5 px-3">
                                            <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300">
                                                {tx.status}
                                            </span>
                                        </td>
                                        <td className="py-2.5 px-3 text-right">
                                            {isAdmin ? (
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        setLinkingTx(tx);
                                                        setSaleRefInput('');
                                                        setLinkNotes('');
                                                    }}
                                                    className="inline-flex items-center gap-1 h-8 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-[11px] font-semibold text-slate-700 dark:text-slate-200 cursor-pointer"
                                                >
                                                    <Link2 size={12} />
                                                    Enlazar a venta
                                                </button>
                                            ) : (
                                                <span className="text-[11px] text-slate-400">Solo lectura</span>
                                            )}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>

                {linkingTx && (
                    <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
                        <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-700 w-full max-w-md p-5 shadow-xl">
                            <div className="flex items-center justify-between mb-3">
                                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                                    Enlazar pago BDV a venta
                                </h3>
                                <button
                                    type="button"
                                    onClick={() => setLinkingTx(null)}
                                    className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                                >
                                    <X size={16} />
                                </button>
                            </div>
                            <p className="text-xs text-slate-600 dark:text-slate-300 mb-3">
                                Referencia <strong className="font-mono">{linkingTx.reference}</strong> ·{' '}
                                <strong>{linkingTx.currency === 'VES' ? fmtVes(linkingTx.amount) : `${linkingTx.amount} ${linkingTx.currency}`}</strong>
                            </p>
                            <form onSubmit={handleLinkSubmit} className="space-y-3">
                                <div>
                                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                                        ID de venta o número de ticket
                                    </label>
                                    <input
                                        type="text"
                                        required
                                        value={saleRefInput}
                                        onChange={(e) => setSaleRefInput(e.target.value)}
                                        placeholder="Ej. 000123 o UUID de venta"
                                        className="w-full h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-white"
                                    />
                                </div>
                                <div>
                                    <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300 mb-1">
                                        Nota (opcional)
                                    </label>
                                    <input
                                        type="text"
                                        value={linkNotes}
                                        onChange={(e) => setLinkNotes(e.target.value)}
                                        placeholder="Observación de verificación"
                                        className="w-full h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-white"
                                    />
                                </div>
                                <div className="flex justify-end gap-2 pt-2">
                                    <button
                                        type="button"
                                        onClick={() => setLinkingTx(null)}
                                        className="h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer"
                                    >
                                        Cancelar
                                    </button>
                                    <button
                                        type="submit"
                                        disabled={linkingBusy}
                                        className="h-9 px-4 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold cursor-pointer disabled:opacity-60"
                                    >
                                        {linkingBusy ? 'Enlazando...' : 'Confirmar enlace'}
                                    </button>
                                </div>
                            </form>
                        </div>
                    </div>
                )}
            </div>
        );
    }

    const s = daily?.summary || {};
    const issues = (s.unlinkedCount || 0) + (s.pendingClaimsCount || 0) + (s.discrepanciesCount || 0);

    return (
        <div className="px-1 sm:px-4 lg:px-6 space-y-4">
            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs">
                <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                    <div>
                        <h2 className="text-base font-bold text-slate-900 dark:text-white">
                            Cuadre diario (Banco BDV vs. Isaac POS)
                        </h2>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                            Compara pagos confirmados recibidos contra abonos registrados en ventas.
                        </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 print:hidden">
                        <div className="relative">
                            <Calendar size={14} className="absolute left-2.5 top-2.5 text-slate-400 pointer-events-none" />
                            <input
                                type="date"
                                value={dailyDate}
                                onChange={(e) => {
                                    setDailyDate(e.target.value);
                                    loadDaily(e.target.value);
                                }}
                                className="h-9 pl-8 pr-2.5 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-white"
                            />
                        </div>
                        <button
                            type="button"
                            onClick={() => loadDaily(dailyDate)}
                            disabled={loading}
                            className="h-9 px-3 rounded-lg bg-primary-600 hover:bg-primary-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                        >
                            <RefreshCw size={13} className={loading ? 'animate-spin' : ''} />
                            Consultar
                        </button>
                        <button
                            type="button"
                            onClick={handleDownloadCsv}
                            className="h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold inline-flex items-center gap-1.5 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                        >
                            <Download size={13} />
                            CSV
                        </button>
                        <button
                            type="button"
                            onClick={() => window.print()}
                            className="h-9 px-3 rounded-lg border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-semibold inline-flex items-center gap-1.5 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                        >
                            <Printer size={13} />
                            Imprimir / PDF
                        </button>
                    </div>
                </div>

                {error && (
                    <div className="mt-3 p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-700 dark:text-rose-300">
                        {error}
                    </div>
                )}

                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mt-4">
                    <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 p-3">
                        <div className="text-[11px] font-semibold text-slate-500">Recibido BDV (VES)</div>
                        <div className="text-xl font-bold font-mono text-emerald-600 dark:text-emerald-400 mt-0.5">
                            {fmtVes(s.bankReceivedVes)}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                            {s.bankReceivedCount || 0} pago(s) · FX {fmtUsd(s.bankReceivedFx)}
                        </div>
                    </div>
                    <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 p-3">
                        <div className="text-[11px] font-semibold text-slate-500">Reportado POS (VES)</div>
                        <div className="text-xl font-bold font-mono text-slate-900 dark:text-white mt-0.5">
                            {fmtVes(s.posReportedVes)}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                            {s.posReportedCount || 0} abono(s) · FX {fmtUsd(s.posReportedFx)}
                        </div>
                    </div>
                    <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 p-3">
                        <div className="text-[11px] font-semibold text-slate-500">Diferencia (VES)</div>
                        <div className={`text-xl font-bold font-mono mt-0.5 ${Math.abs(Number(s.differenceVes || 0)) <= 0.05 ? 'text-emerald-600 dark:text-emerald-400' : 'text-amber-600 dark:text-amber-400'}`}>
                            {fmtVes(s.differenceVes)}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5 inline-flex items-center gap-1">
                            <CheckCircle2 size={11} />
                            {s.matchedOrderCount || 0} orden(es) conciliada(s)
                        </div>
                    </div>
                    <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/40 p-3">
                        <div className="text-[11px] font-semibold text-slate-500">Incidencias</div>
                        <div className="text-xl font-bold font-mono text-blue-600 dark:text-blue-400 mt-0.5">
                            {issues}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                            {s.unlinkedCount || 0} sin enlazar · {s.pendingClaimsCount || 0} pend. · {s.discrepanciesCount || 0} disc.
                        </div>
                    </div>
                </div>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs">
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white mb-2 flex items-center gap-1.5">
                        <Clock size={14} className="text-amber-500" />
                        Pagos BDV sin facturar / sin enlazar
                    </h3>
                    <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs border-collapse">
                            <thead>
                                <tr className="border-b border-slate-200 dark:border-slate-800 text-[10px] uppercase text-slate-500">
                                    <th className="py-2 pr-2">Referencia</th>
                                    <th className="py-2 pr-2">Pagador</th>
                                    <th className="py-2 text-right">Monto</th>
                                </tr>
                            </thead>
                            <tbody>
                                {(!daily?.unlinkedReceived || daily.unlinkedReceived.length === 0) ? (
                                    <tr><td colSpan={3} className="py-6 text-center text-slate-500">Sin pagos sin enlazar en esta fecha.</td></tr>
                                ) : daily.unlinkedReceived.map((tx) => (
                                    <tr key={tx.id} className="border-b border-slate-100 dark:border-slate-800/60">
                                        <td className="py-2 pr-2">
                                            <div className="font-mono font-semibold text-slate-900 dark:text-white">{tx.reference}</div>
                                            {tx.tx_time && <div className="text-[10px] text-slate-500">Hora: {tx.tx_time}</div>}
                                        </td>
                                        <td className="py-2 pr-2 text-slate-700 dark:text-slate-300">{fmtPayer(tx)}</td>
                                        <td className="py-2 text-right font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                                            {tx.currency === 'VES' ? fmtVes(tx.amount) : `${Number(tx.amount || 0).toFixed(2)} ${tx.currency}`}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                </div>

                <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs">
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white mb-2 flex items-center gap-1.5">
                        <AlertTriangle size={14} className="text-rose-500" />
                        Pendientes POS y discrepancias
                    </h3>
                    <div className="overflow-x-auto">
                        <table className="w-full text-left text-xs border-collapse">
                            <thead>
                                <tr className="border-b border-slate-200 dark:border-slate-800 text-[10px] uppercase text-slate-500">
                                    <th className="py-2 pr-2">Tipo</th>
                                    <th className="py-2 pr-2">Referencia</th>
                                    <th className="py-2 text-right">Monto</th>
                                </tr>
                            </thead>
                            <tbody>
                                {((daily?.pendingClaims?.length || 0) + (daily?.discrepancies?.length || 0)) === 0 ? (
                                    <tr><td colSpan={3} className="py-6 text-center text-slate-500">Sin pendientes ni discrepancias.</td></tr>
                                ) : (
                                    <>
                                        {(daily?.pendingClaims || []).map((tx) => (
                                            <tr key={`p-${tx.id}`} className="border-b border-slate-100 dark:border-slate-800/60">
                                                <td className="py-2 pr-2 text-amber-600 dark:text-amber-400 font-semibold">Pendiente</td>
                                                <td className="py-2 pr-2 font-mono">{tx.reference}</td>
                                                <td className="py-2 text-right font-mono">{tx.currency === 'VES' ? fmtVes(tx.amount) : `${Number(tx.amount || 0).toFixed(2)} ${tx.currency}`}</td>
                                            </tr>
                                        ))}
                                        {(daily?.discrepancies || []).map((tx) => (
                                            <tr key={`d-${tx.id}`} className="border-b border-slate-100 dark:border-slate-800/60">
                                                <td className="py-2 pr-2 text-rose-600 dark:text-rose-400 font-semibold">Discrepancia</td>
                                                <td className="py-2 pr-2 font-mono">{tx.reference}</td>
                                                <td className="py-2 text-right font-mono">{tx.currency === 'VES' ? fmtVes(tx.amount) : `${Number(tx.amount || 0).toFixed(2)} ${tx.currency}`}</td>
                                            </tr>
                                        ))}
                                    </>
                                )}
                            </tbody>
                        </table>
                    </div>
                </div>
            </div>

            <div className="bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-800 p-4 shadow-xs print:hidden">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 mb-3">
                    <div>
                        <h3 className="text-sm font-bold text-slate-900 dark:text-white">Resumen por período</h3>
                        <p className="text-[11px] text-slate-500">
                            {rangeData?.totals
                                ? `${rangeData.from} al ${rangeData.to}: BDV ${fmtVes(rangeData.totals.bankReceivedVes)} (${rangeData.totals.bankReceivedCount || 0}) · POS ${fmtVes(rangeData.totals.posReportedVes)} · Dif. ${fmtVes(rangeData.totals.differenceVes)}`
                                : 'Consulta los últimos 7 o 30 días.'}
                        </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                        <button type="button" onClick={() => handlePresetRange(7)} className="h-8 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800">
                            7 días
                        </button>
                        <button type="button" onClick={() => handlePresetRange(30)} className="h-8 px-2.5 rounded-lg border border-slate-200 dark:border-slate-700 text-[11px] font-semibold cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800">
                            30 días
                        </button>
                        <input
                            type="date"
                            value={rangeFrom}
                            onChange={(e) => setRangeFrom(e.target.value)}
                            className="h-8 px-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-[11px]"
                        />
                        <input
                            type="date"
                            value={rangeTo}
                            onChange={(e) => setRangeTo(e.target.value)}
                            className="h-8 px-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-[11px]"
                        />
                        <button type="button" onClick={() => loadRange(rangeFrom, rangeTo)} className="h-8 px-2.5 rounded-lg bg-slate-800 dark:bg-slate-700 text-white text-[11px] font-semibold cursor-pointer">
                            Ver
                        </button>
                    </div>
                </div>
                <div className="overflow-x-auto">
                    <table className="w-full text-left text-xs border-collapse">
                        <thead>
                            <tr className="border-b border-slate-200 dark:border-slate-800 text-[10px] uppercase text-slate-500">
                                <th className="py-2 pr-2">Fecha</th>
                                <th className="py-2 pr-2 text-right">Recibido BDV</th>
                                <th className="py-2 pr-2 text-right">Pagos</th>
                                <th className="py-2 pr-2 text-right">Reportado POS</th>
                                <th className="py-2 pr-2 text-right">Diferencia</th>
                                <th className="py-2 text-right">Sin enlazar</th>
                            </tr>
                        </thead>
                        <tbody>
                            {(!rangeData?.days || rangeData.days.length === 0) ? (
                                <tr><td colSpan={6} className="py-6 text-center text-slate-500">Sin movimientos en este período.</td></tr>
                            ) : rangeData.days.map((day) => (
                                <tr key={day.date} className="border-b border-slate-100 dark:border-slate-800/60 hover:bg-slate-50 dark:hover:bg-slate-800/40">
                                    <td className="py-2 pr-2">
                                        <button
                                            type="button"
                                            onClick={() => {
                                                setDailyDate(day.date);
                                                loadDaily(day.date);
                                            }}
                                            className="font-mono font-semibold text-primary-600 dark:text-primary-400 hover:underline cursor-pointer"
                                        >
                                            {day.date}
                                        </button>
                                    </td>
                                    <td className="py-2 pr-2 text-right font-mono">{fmtVes(day.bankReceivedVes)}</td>
                                    <td className="py-2 pr-2 text-right font-mono">{day.bankReceivedCount || 0}</td>
                                    <td className="py-2 pr-2 text-right font-mono">{fmtVes(day.posReportedVes)}</td>
                                    <td className="py-2 pr-2 text-right font-mono">{fmtVes(day.differenceVes)}</td>
                                    <td className="py-2 text-right font-mono">{day.unlinkedCount || 0}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            </div>
        </div>
    );
}
