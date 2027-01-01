import { useState, useEffect, useCallback, useMemo } from 'react';
import {
  ArrowLeft,
  Truck,
  Search,
  RefreshCw,
  Share2,
  Printer,
  FileDown,
  CheckCircle2,
  Trash2,
  Calendar,
  X
} from 'lucide-react';
import api from '../../services/api';
import { formatStock, formatStockUnit } from '../../utils/format';
import { downloadFormalDocumentPdf } from '../../utils/mobilePdfReceipt';
import { triggerHaptic } from '../../utils/haptics';

export default function MobileDeliveryNotesView({
  T,
  isLight,
  exchangeRate = 1,
  businessInfo = {},
  canVoidSales = false,
  onBackToPOS,
  onViewTicket,
  onShareWhatsApp,
  onPrintTicket = null,
  onNoteConverted = null,
  onNoteCancelled = null,
  showToast
}) {
  const [notes, setNotes] = useState([]);
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState('');
  const [expandedId, setExpandedId] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [confirmAction, setConfirmAction] = useState(null);
  const [convertPaymentMethod, setConvertPaymentMethod] = useState('cash_usd');

  const loadNotes = useCallback(async ({ silent = false } = {}) => {
    if (!silent) setLoading(true);
    try {
      const res = await api.get('/delivery-notes', { timeout: 6000 });
      const list = Array.isArray(res.data) ? res.data : [];
      setNotes(list.sort((a, b) => new Date(b.date || b.createdAt || 0) - new Date(a.date || a.createdAt || 0)));
    } catch (err) {
      showToast?.(`⚠️ Sin conexión para cargar notas de entrega (${err?.response?.data?.error || err?.message || 'offline'})`);
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    loadNotes();
  }, [loadNotes]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return notes;
    return notes.filter((n) =>
      String(n.id || '').toLowerCase().includes(q) ||
      String(n.customerName || '').toLowerCase().includes(q) ||
      String(n.customerDocument || '').toLowerCase().includes(q)
    );
  }, [notes, searchQuery]);

  const handleDownloadPdf = async (note) => {
    triggerHaptic(15);
    const num = `NE-${String(note.id || '').slice(-6).toUpperCase()}`;
    const result = await downloadFormalDocumentPdf({
      documentData: { ...note, documentType: 'nota_entrega', invoiceNumber: num },
      businessSettings: businessInfo,
      exchangeRate: Number(note.exchangeRate || exchangeRate || 1),
      currencyMode: businessInfo?.currencyMode || 'BOTH',
      filename: `${num}.pdf`
    });
    if (result && result.success !== false) {
      showToast?.(result.transport === 'native_pdf' ? `📄 PDF Carta ${num} listo` : `📄 PDF Carta ${num} descargado`);
    } else {
      showToast?.(`❌ ${result?.error || 'No se pudo generar el PDF'}`);
    }
  };

  const handleConfirm = async () => {
    if (!confirmAction) return;
    const { type, note } = confirmAction;
    setConfirmAction(null);
    setBusyId(note.id);
    try {
      if (type === 'convert') {
        const chosenMethod = convertPaymentMethod || note.paymentMethod || 'cash_usd';
        await api.put(`/delivery-notes/${note.id}/convert`, { paymentMethod: chosenMethod }, { timeout: 6000 });
        setNotes((prev) => prev.map((n) => (String(n.id) === String(note.id) ? { ...n, status: 'completed', documentType: 'factura', paymentMethod: chosenMethod } : n)));
        triggerHaptic(22);
        showToast?.('✅ Nota convertida a factura');
        onNoteConverted?.();
      } else {
        await api.delete(`/delivery-notes/${note.id}`, { timeout: 6000 });
        setNotes((prev) => prev.filter((n) => String(n.id) !== String(note.id)));
        triggerHaptic(18);
        showToast?.('🗑️ Nota de entrega anulada y stock devuelto');
        onNoteCancelled?.();
      }
    } catch (err) {
      showToast?.(`❌ ${err?.response?.data?.error || 'Operación fallida (requiere PC en línea)'}`);
    } finally {
      setBusyId(null);
    }
  };

  const rate = Number(exchangeRate || 1);
  const isUsdOnly = String(businessInfo?.currencyMode || '').toUpperCase() === 'USD' || rate <= 1;

  return (
    <div className={`flex-1 min-h-0 flex flex-col overflow-hidden w-full ${T.bg || ''}`}>
      <div className={`px-3.5 py-2.5 flex items-center gap-2.5 border-b shrink-0 ${T.header || ''} ${T.border || 'border-slate-200 dark:border-slate-800'}`}>
        <button type="button" onClick={onBackToPOS} className={`w-9 h-9 rounded-xl flex items-center justify-center border ${T.card || ''}`} aria-label="Volver al POS">
          <ArrowLeft size={18} />
        </button>
        <div className="flex-1 min-w-0">
          <h2 className="text-sm font-black truncate flex items-center gap-1.5">
            <Truck size={15} className="text-amber-500 shrink-0" />
            Notas de Entrega
          </h2>
          <p className={`text-[10px] font-bold ${isLight ? 'text-slate-500' : 'text-slate-400'}`}>
            {notes.length} documento{notes.length === 1 ? '' : 's'}
          </p>
        </div>
        <button type="button" onClick={() => loadNotes()} className={`w-9 h-9 rounded-xl flex items-center justify-center border ${T.card || ''}`} aria-label="Recargar">
          <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      <div className="px-3.5 py-2 shrink-0">
        <div className={`flex items-center gap-2 px-3 py-2 rounded-xl border ${T.card || ''}`}>
          <Search size={15} className="text-slate-400 shrink-0" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Buscar cliente, cédula o número..."
            className="flex-1 bg-transparent text-xs font-bold outline-none"
          />
          {searchQuery && (
            <button type="button" onClick={() => setSearchQuery('')} className="text-slate-400" aria-label="Limpiar">
              <X size={14} />
            </button>
          )}
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-3.5 pb-6 space-y-2.5">
        {loading && notes.length === 0 ? (
          <div className="py-12 text-center text-xs font-bold text-slate-400">Cargando notas de entrega...</div>
        ) : filtered.length === 0 ? (
          <div className="py-12 text-center text-xs font-bold text-slate-400">Sin notas de entrega registradas</div>
        ) : (
          filtered.map((note) => {
            const isExpanded = expandedId === note.id;
            const isPending = note.status !== 'completed' && note.status !== 'cancelled';
            const totalUsd = Number(note.total || 0);
            const items = Array.isArray(note.SaleItems) ? note.SaleItems : (Array.isArray(note.items) ? note.items : []);
            const shortId = `NE-${String(note.id || '').slice(-6).toUpperCase()}`;

            return (
              <div key={note.id} className={`rounded-2xl border p-3 ${T.card || ''} ${T.border || 'border-slate-200 dark:border-slate-800'}`}>
                <button
                  type="button"
                  onClick={() => setExpandedId(isExpanded ? null : note.id)}
                  className="w-full text-left flex items-start justify-between gap-2"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <span className="text-xs font-black font-mono">{shortId}</span>
                      <span className={`text-[9px] font-black uppercase px-1.5 py-0.5 rounded-full ${isPending ? 'bg-amber-500/15 text-amber-600 dark:text-amber-400' : 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400'}`}>
                        {isPending ? 'Pendiente' : 'Facturada'}
                      </span>
                    </div>
                    <p className="text-xs font-bold truncate mt-0.5">{note.customerName || 'Cliente Ocasional'}</p>
                    <p className="text-[10px] text-slate-400 flex items-center gap-1 mt-0.5">
                      <Calendar size={10} />
                      {note.date ? new Date(note.date).toLocaleDateString('es-VE') : ''}
                      <span>• {items.length} ítems</span>
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-sm font-black font-mono text-emerald-600 dark:text-emerald-400">${totalUsd.toFixed(2)}</p>
                    {!isUsdOnly && (
                      <p className="text-[10px] font-mono text-slate-400">
                        Bs. {(totalUsd * Number(note.exchangeRate || rate)).toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </p>
                    )}
                  </div>
                </button>

                {isExpanded && (
                  <div className="mt-2.5 pt-2.5 border-t border-slate-200/70 dark:border-slate-700/70 space-y-2">
                    <div className="space-y-1 max-h-40 overflow-y-auto">
                      {items.map((it, idx) => (
                        <div key={it.id || idx} className="flex justify-between gap-2 text-[11px]">
                          <span className="truncate font-semibold">
                            {formatStock(Number(it.quantity || 1))} {formatStockUnit(it.stockUnit || 'u')} {it.name}
                          </span>
                          <span className="font-mono font-bold shrink-0">${Number(it.subtotal ?? (Number(it.price || 0) * Number(it.quantity || 1))).toFixed(2)}</span>
                        </div>
                      ))}
                    </div>

                    <div className="flex flex-wrap gap-1.5 pt-1">
                      <button type="button" onClick={() => onViewTicket?.({ ...note, documentType: 'nota_entrega' })} className="px-2.5 py-1.5 rounded-lg text-[10px] font-black bg-slate-500/10 border border-slate-500/20">
                        Ticket
                      </button>
                      <button type="button" onClick={() => handleDownloadPdf(note)} className="px-2.5 py-1.5 rounded-lg text-[10px] font-black bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20 inline-flex items-center gap-1">
                        <FileDown size={12} /> PDF
                      </button>
                      <button type="button" onClick={() => onShareWhatsApp?.({ ...note, documentType: 'nota_entrega' })} className="px-2.5 py-1.5 rounded-lg text-[10px] font-black bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 inline-flex items-center gap-1">
                        <Share2 size={12} /> WhatsApp
                      </button>
                      {onPrintTicket && (
                        <button type="button" onClick={() => onPrintTicket({ ...note, documentType: 'nota_entrega' })} className="px-2.5 py-1.5 rounded-lg text-[10px] font-black bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border border-indigo-500/20 inline-flex items-center gap-1">
                          <Printer size={12} /> BT
                        </button>
                      )}
                      {isPending && (
                        <button
                          type="button"
                          disabled={busyId === note.id}
                          onClick={() => {
                            setConvertPaymentMethod(note.paymentMethod || 'cash_usd');
                            setConfirmAction({ type: 'convert', note });
                          }}
                          className="px-2.5 py-1.5 rounded-lg text-[10px] font-black bg-emerald-600 text-white inline-flex items-center gap-1 disabled:opacity-50"
                        >
                          <CheckCircle2 size={12} /> Facturar
                        </button>
                      )}
                      {isPending && canVoidSales && (
                        <button
                          type="button"
                          disabled={busyId === note.id}
                          onClick={() => setConfirmAction({ type: 'cancel', note })}
                          className="px-2.5 py-1.5 rounded-lg text-[10px] font-black bg-rose-500/10 text-rose-600 dark:text-rose-400 border border-rose-500/20 inline-flex items-center gap-1 disabled:opacity-50"
                        >
                          <Trash2 size={12} /> Anular
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {confirmAction && (
        <div className="fixed inset-0 z-[120] bg-slate-900/60 flex items-center justify-center p-4">
          <div className={`w-full max-w-xs rounded-2xl border p-4 space-y-3 shadow-2xl ${isLight ? 'bg-white border-slate-200' : 'bg-slate-900 border-slate-700'}`}>
            <h3 className="text-sm font-black">
              {confirmAction.type === 'convert' ? 'Convertir a Factura' : 'Anular Nota de Entrega'}
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              {confirmAction.type === 'convert'
                ? 'Se convertirá este albarán en factura definitiva sin redescontar inventario.'
                : 'Se anulará la nota de entrega y se devolverán los productos al inventario.'}
            </p>
            {confirmAction.type === 'convert' && (
              <div className="space-y-1">
                <label htmlFor="dn-convert-method" className="block text-[11px] font-bold text-slate-600 dark:text-slate-300">
                  Método de pago
                </label>
                <select
                  id="dn-convert-method"
                  value={convertPaymentMethod}
                  onChange={(e) => setConvertPaymentMethod(e.target.value)}
                  className={`w-full rounded-xl border px-2.5 py-2 text-xs font-semibold ${isLight ? 'bg-slate-50 border-slate-300 text-slate-900' : 'bg-slate-800 border-slate-700 text-slate-100'}`}
                >
                  <option value="cash_usd">Efectivo Divisas (USD)</option>
                  <option value="cash_bs">Efectivo Bolívares (Bs)</option>
                  <option value="pago_movil">Pago Móvil</option>
                  <option value="debit">Punto de Venta</option>
                  <option value="zelle">Zelle</option>
                  <option value="credit">Crédito (CxC)</option>
                </select>
              </div>
            )}
            <div className="flex gap-2 justify-end">
              <button type="button" onClick={() => setConfirmAction(null)} className="px-3 py-1.5 rounded-xl text-xs font-bold border border-slate-300 dark:border-slate-700">
                Cancelar
              </button>
              <button
                type="button"
                onClick={handleConfirm}
                className={`px-3 py-1.5 rounded-xl text-xs font-black text-white ${confirmAction.type === 'convert' ? 'bg-emerald-600' : 'bg-rose-600'}`}
              >
                Confirmar
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
