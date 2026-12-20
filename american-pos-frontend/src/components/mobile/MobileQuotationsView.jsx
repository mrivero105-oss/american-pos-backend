import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  ArrowLeft,
  FileText,
  Search,
  RefreshCw,
  Share2,
  ShoppingCart,
  Trash2,
  Calendar,
  CheckCircle2,
  Clock,
  AlertTriangle,
  FileDown,
  Printer,
  X
} from 'lucide-react';
import api from '../../services/api';
import { db as primaryDb } from '../../services/db';
import { formatStock, formatStockUnit } from '../../utils/format';
import { downloadFormalDocumentPdf } from '../../utils/mobilePdfReceipt';
import { triggerHaptic } from '../../utils/haptics';

export default function MobileQuotationsView({
  T,
  isLight,
  exchangeRate = 1,
  businessInfo = {},
  onBackToPOS,
  onLoadQuotationToCart,
  onShareQuotationWhatsApp,
  onPrintQuotation = null,
  showToast
}) {
  const [quotations, setQuotations] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedId, setExpandedId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);

  const loadQuotations = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    try {
      // 1. Hidratación instantánea desde IndexedDB / SQLite local
      let cachedLocal = [];
      try {
        const cached = await primaryDb.getAll('quotations');
        if (Array.isArray(cached) && cached.length > 0) {
          cachedLocal = cached;
          setQuotations(cached.sort((a, b) => new Date(b.date || b.createdAt || 0) - new Date(a.date || a.createdAt || 0)));
        }
      } catch { /* sin caché aún */ }

      // 2. Sincronización desde servidor PC (preservando cotizaciones offline pendientes COT-OFF-*)
      const res = await api.get('/quotations', { timeout: 6000 });
      const remoteList = Array.isArray(res.data) ? res.data : [];
      const remoteIds = new Set(remoteList.map((r) => String(r.id)));
      const pendingOfflineQuotes = cachedLocal.filter((q) => {
        const qid = String(q?.id || '');
        const qnum = String(q?.quotationNumber || '');
        return !remoteIds.has(qid) && (qid.startsWith('COT-OFF-') || qnum.startsWith('COT-OFF-') || q?.isOffline);
      });
      const mergedList = [...pendingOfflineQuotes, ...remoteList].sort(
        (a, b) => new Date(b.date || b.createdAt || 0) - new Date(a.date || a.createdAt || 0)
      );
      setQuotations(mergedList);
      if (remoteList.length > 0) {
        primaryDb.putAll('quotations', remoteList).catch(() => {});
      }
    } catch (err) {
      console.warn('[MobileQuotationsView] Usando caché offline de cotizaciones:', err?.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadQuotations();
  }, [loadQuotations]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return quotations;
    return quotations.filter((item) =>
      String(item.quotationNumber || '').toLowerCase().includes(q) ||
      String(item.customerName || '').toLowerCase().includes(q) ||
      String(item.customerDocument || '').toLowerCase().includes(q) ||
      String(item.projectName || '').toLowerCase().includes(q) ||
      String(item.id || '').toLowerCase().includes(q)
    );
  }, [quotations, searchQuery]);

  const handleDelete = async (id) => {
    setDeletingId(id);
    try {
      await api.delete(`/quotations/${id}`, { timeout: 4000 });
      setQuotations((prev) => prev.filter((q) => String(q.id) !== String(id)));
      await primaryDb.delete('quotations', id).catch(() => {});
      triggerHaptic(18);
      showToast?.('🗑️ Cotización eliminada');
    } catch (err) {
      showToast?.(`❌ ${err?.response?.data?.error || 'No se pudo eliminar (requiere conexión con PC)'}`);
    } finally {
      setDeletingId(null);
    }
  };

  const handleDownloadPdf = async (quote) => {
    triggerHaptic(15);
    const num = quote.quotationNumber || `COT-${String(quote.id || '').slice(-6).toUpperCase()}`;
    const result = await downloadFormalDocumentPdf({
      documentData: { ...quote, documentType: 'cotizacion', quotationNumber: num },
      businessSettings: businessInfo,
      exchangeRate: Number(quote.exchangeRate || exchangeRate || 1),
      currencyMode: businessInfo?.currencyMode || 'BOTH',
      filename: `${num}.pdf`
    });
    if (result && result.success !== false) {
      showToast?.(result.transport === 'native_pdf' ? `📄 PDF Carta ${num} listo para compartir` : `📄 PDF Carta ${num} descargado`);
    } else {
      showToast?.(`❌ ${result?.error || 'No se pudo generar el PDF Carta'}`);
    }
  };

  return (
    <div className={`flex-1 min-h-0 flex flex-col overflow-hidden ${T.appBg}`}>
      {/* Cabecera */}
      <div className={`px-3 py-2.5 border-b ${T.border} ${T.headerBg} flex items-center justify-between gap-2 shrink-0`}>
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={onBackToPOS}
            className={`px-2.5 py-1.5 rounded-xl border text-xs font-extrabold flex items-center gap-1 cursor-pointer active:scale-95 ${T.btnGhost}`}
          >
            <ArrowLeft size={15} />
            <span>POS</span>
          </button>
          <div className="min-w-0">
            <h2 className={`text-sm font-black truncate flex items-center gap-1.5 ${T.textPrimary}`}>
              <FileText size={16} className="text-indigo-500 shrink-0" />
              <span>Cotizaciones</span>
            </h2>
            <p className={`text-[10px] ${T.textMuted}`}>{quotations.length} presupuesto(s)</p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => loadQuotations()}
          className={`p-2 rounded-xl border ${T.border} ${T.btnGhost} cursor-pointer active:scale-95`}
          title="Actualizar cotizaciones"
        >
          <RefreshCw size={15} className={loading ? 'animate-spin text-indigo-500' : ''} />
        </button>
      </div>

      {/* Buscador */}
      <div className={`p-2.5 border-b ${T.border} ${T.subPanelBg} shrink-0`}>
        <div className={`flex items-center gap-2 px-3 py-2 rounded-xl ${T.inputBg} border ${T.border}`}>
          <Search size={14} className={T.textMuted} />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar cliente, obra o N° COT-..."
            className={`flex-1 bg-transparent text-xs font-semibold outline-none ${T.textPrimary}`}
          />
          {searchQuery && (
            <button type="button" onClick={() => setSearchQuery('')} className={T.textMuted}>
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Lista */}
      <div className="flex-1 min-h-0 overflow-y-auto p-3 space-y-2.5 custom-scrollbar">
        {loading && quotations.length === 0 ? (
          <div className="py-16 flex flex-col items-center justify-center gap-2 text-slate-400">
            <RefreshCw size={24} className="animate-spin text-indigo-500" />
            <span className="text-xs font-bold">Cargando presupuestos...</span>
          </div>
        ) : filtered.length === 0 ? (
          <div className="py-16 flex flex-col items-center justify-center text-center space-y-2 px-6">
            <div className="w-12 h-12 rounded-2xl bg-indigo-500/15 text-indigo-400 flex items-center justify-center">
              <FileText size={24} />
            </div>
            <p className={`text-sm font-black ${T.textPrimary}`}>Sin cotizaciones registradas</p>
            <p className={`text-xs ${T.textMuted}`}>
              Arma el pedido en el POS y toca <b>Cotizar</b> en el ticket para emitir presupuestos en PDF Carta.
            </p>
          </div>
        ) : (
          filtered.map((q) => {
            const items = Array.isArray(q.items) ? q.items : [];
            const num = q.quotationNumber || `#${String(q.id || '').slice(-6).toUpperCase()}`;
            const isConverted = q.status === 'converted';
            const isExpired = !isConverted && Boolean(q.isExpired || q.effectiveStatus === 'expired' || (q.validUntil && new Date(q.validUntil).getTime() < Date.now()));
            const isExpanded = expandedId === q.id;
            const totalUsd = Number(q.total || 0);
            const rate = Number(q.exchangeRate || exchangeRate || 1);

            return (
              <div
                key={q.id}
                className={`rounded-2xl border ${T.border} ${isLight ? 'bg-white' : 'bg-[#121720]'} p-3 space-y-2.5 shadow-2xs`}
              >
                <div
                  onClick={() => setExpandedId(isExpanded ? null : q.id)}
                  className="flex items-start justify-between gap-2 cursor-pointer"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className={`font-mono font-black text-xs ${T.textPrimary}`}>{num}</span>
                      {isConverted ? (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-emerald-500/15 text-emerald-500 text-[9.5px] font-black uppercase">
                          <CheckCircle2 size={10} /> Convertida
                        </span>
                      ) : isExpired ? (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-rose-500/15 text-rose-400 text-[9.5px] font-black uppercase">
                          <AlertTriangle size={10} /> Vencida
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md bg-amber-500/15 text-amber-500 text-[9.5px] font-black uppercase">
                          <Clock size={10} /> Pendiente
                        </span>
                      )}
                    </div>
                    <p className={`text-xs font-extrabold truncate mt-1 ${T.textPrimary}`}>
                      {q.customerName || 'Cliente General'}
                    </p>
                    {q.projectName && (
                      <p className="text-[10.5px] font-bold text-indigo-400 truncate">Obra: {q.projectName}</p>
                    )}
                    <p className={`text-[10px] ${T.textMuted} flex items-center gap-1 mt-0.5`}>
                      <Calendar size={10} />
                      <span>{new Date(q.date || q.createdAt || Date.now()).toLocaleDateString()}</span>
                      <span>• {items.length} ítem(s)</span>
                    </p>
                  </div>

                  <div className="text-right shrink-0">
                    <div className="font-mono font-black text-base text-emerald-500">
                      ${totalUsd.toFixed(2)}
                    </div>
                    {rate > 1 && (
                      <div className="font-mono text-[10px] font-bold text-amber-500">
                        Bs. {(totalUsd * rate).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </div>
                    )}
                  </div>
                </div>

                {isExpanded && items.length > 0 && (
                  <div className={`p-2 rounded-xl border ${T.border} ${T.subPanelBg} space-y-1 text-[11px]`}>
                    {items.map((it, idx) => {
                      const u = formatStockUnit(it.stockUnit || 'u');
                      return (
                        <div key={idx} className="flex items-center justify-between gap-2">
                          <span className={`truncate ${T.textPrimary}`}>
                            <b>{formatStock(it.quantity, 3)}{u !== 'u' ? ` ${u}` : 'x'}</b> {it.name}
                          </span>
                          <span className="font-mono font-bold text-emerald-500 shrink-0">
                            ${Number(it.subtotal ?? (Number(it.price || 0) * Number(it.quantity || 1))).toFixed(2)}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}

                <div className={`pt-2 border-t ${T.border} flex items-center gap-1.5 flex-wrap`}>
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic(14);
                      onShareQuotationWhatsApp?.({
                        ...q,
                        documentType: 'cotizacion',
                        invoiceNumber: num,
                        totalUSD: totalUsd,
                        totalBS: totalUsd * rate
                      });
                    }}
                    className="flex-1 min-h-[36px] px-2.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-black flex items-center justify-center gap-1 cursor-pointer active:scale-95"
                  >
                    <Share2 size={13} />
                    <span>PDF / WA</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleDownloadPdf(q)}
                    className={`min-h-[36px] px-2.5 py-1.5 rounded-xl border ${T.border} ${T.btnGhost} text-[11px] font-bold flex items-center justify-center gap-1 cursor-pointer active:scale-95`}
                    title="Descargar PDF Carta (A4)"
                  >
                    <FileDown size={13} className="text-indigo-400" />
                    <span>A4</span>
                  </button>

                  {onPrintQuotation && (
                    <button
                      type="button"
                      onClick={() => {
                        triggerHaptic(14);
                        onPrintQuotation({
                          ...q,
                          documentType: 'cotizacion',
                          invoiceNumber: num,
                          totalUSD: totalUsd,
                          totalBS: totalUsd * rate
                        });
                      }}
                      className={`min-h-[36px] px-2.5 py-1.5 rounded-xl border ${T.border} ${T.btnGhost} text-[11px] font-bold flex items-center justify-center gap-1 cursor-pointer active:scale-95`}
                      title="Imprimir ticket térmico Bluetooth"
                    >
                      <Printer size={13} className="text-sky-400" />
                    </button>
                  )}

                  {onLoadQuotationToCart && (
                    <button
                      type="button"
                      onClick={() => {
                        triggerHaptic(16);
                        onLoadQuotationToCart(q);
                      }}
                      className="flex-1 min-h-[36px] px-2.5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-black flex items-center justify-center gap-1 cursor-pointer active:scale-95"
                    >
                      <ShoppingCart size={13} />
                      <span>Al POS</span>
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={deletingId === q.id}
                    onClick={() => handleDelete(q.id)}
                    className="min-h-[36px] px-2.5 py-1.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-rose-500 border border-rose-500/25 cursor-pointer active:scale-95 disabled:opacity-40"
                    title="Eliminar cotización"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
