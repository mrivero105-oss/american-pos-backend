import { CheckCircle2, Search, X, Plus, AlertTriangle } from 'lucide-react';
import toast from 'react-hot-toast';
import api from '../../services/api';
import {
    roundExact,
    formatSmartUsd,
    formatBs,
    computeUnitCostExact,
    computeSalesPriceExact,
    isItemReadyToSave
} from '../../utils/catalogImporterHelpers';
import ProductSearcher from './ProductSearcher';

export default function MobileCatalogItemCard({
    item,
    realIndex,
    importMode,
    docCurrency,
    posRate,
    toggleItemTax,
    updateItemProperty,
    handleManualCostChange,
    handleManualPvpChange,
    openAiImageSearch
}) {
    const isItemExempt = item.isExempt === true || item.taxStatus === 'exento' || Number(item.taxRate) === 0;
    const unitCost = computeUnitCostExact(item.price, item.quantity);
    const suggestedPvp = computeSalesPriceExact(item.price, item.quantity, item.margin, item.manualPvp);
    const isReady = isItemReadyToSave(item);
    const oldUnitCost = Number(item.matchedProduct?.currentCost ?? item.matchedProduct?.cost ?? 0);
    const costDiffPct = oldUnitCost > 0 ? ((unitCost - oldUnitCost) / oldUnitCost) * 100 : 0;
    const hasCostAnomaly = oldUnitCost > 0 && Math.abs(costDiffPct) >= 35;

    return (
        <div className={`p-4 rounded-2xl border transition-all space-y-3 shadow-sm touch-pan-y ${
            item.auditStatus === 'review'
                ? 'bg-rose-500/[0.04] border-rose-500/40'
                : !item.matchedProduct && !item.isNew
                ? 'bg-amber-500/[0.04] border-amber-500/30'
                : isReady
                ? 'bg-white dark:bg-slate-900 border-emerald-500/30'
                : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-white/10'
        }`}>
            {/* Top Row: Product Name & Status */}
            <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                    <span className="text-xs font-black text-slate-900 dark:text-white uppercase leading-snug block">
                        {item.externalName}
                    </span>
                    <div className="flex flex-wrap items-center gap-1.5 mt-1">
                        {item.auditStatus === 'review' && (
                            <span
                                className="text-[9px] font-black uppercase px-2 py-0.5 rounded-md bg-rose-500/15 text-rose-600 dark:text-rose-400 border border-rose-500/30 flex items-center gap-1"
                                title={(item.auditNotes || []).join(' · ')}
                            >
                                <AlertTriangle size={10} /> Revisar lectura
                            </span>
                        )}
                        {item.auditStatus === 'auto_fixed' && (
                            <span
                                className="text-[9px] font-bold uppercase px-2 py-0.5 rounded-md bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 border border-indigo-500/25"
                                title={(item.auditNotes || []).join(' · ')}
                            >
                                Auto-ajustado
                            </span>
                        )}
                        {hasCostAnomaly && (
                            <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-700 dark:text-amber-300 border border-amber-500/30">
                                Costo {costDiffPct > 0 ? '+' : ''}{costDiffPct.toFixed(0)}% (revisar Un/Bulto)
                            </span>
                        )}
                        {item.isNew ? (
                            <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded-md bg-primary-500/10 text-primary-600 dark:text-primary-400 border border-primary-500/20">
                                Nuevo en Catálogo
                            </span>
                        ) : item.matchedProduct ? (
                            <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 truncate max-w-[200px]">
                                {item.approved ? 'Confirmado' : 'Sugerido'}: {item.matchedProduct.name}
                            </span>
                        ) : (
                            <span className="text-[9px] font-black uppercase px-2 py-0.5 rounded-md bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20">
                                Sin Coincidencia
                            </span>
                        )}
                    </div>
                </div>

                <div className="shrink-0 flex items-center gap-1.5">
                    <button
                        type="button"
                        onClick={() => {
                            if (item.isNew) {
                                updateItemProperty(realIndex, 'isNew', false);
                            } else if (item.matchedProduct) {
                                updateItemProperty(realIndex, 'approved', !item.approved);
                            } else {
                                toast('Vincula un producto del inventario o márcalo como Nuevo', { icon: 'ℹ️' });
                            }
                        }}
                        className={`p-2 rounded-xl border transition-all cursor-pointer active:scale-95 ${
                            isReady
                                ? 'bg-emerald-500 text-white border-emerald-400 shadow-md shadow-emerald-500/20'
                                : 'bg-slate-100 dark:bg-slate-800 text-slate-400 border-slate-200 dark:border-slate-700'
                        }`}
                        title={isReady ? 'Aprobado para guardar' : 'Toca para aprobar vinculación'}
                    >
                        <CheckCircle2 size={16} strokeWidth={2.5} />
                    </button>
                </div>
            </div>

            {/* Financial Grid */}
            <div className="grid grid-cols-2 gap-2.5 bg-slate-50 dark:bg-slate-800/40 p-2.5 rounded-xl border border-slate-100 dark:border-slate-800/60 text-xs">
                <div>
                    <span className="text-[9px] font-bold text-slate-400 uppercase tracking-wider block">Costo Empaque ($):</span>
                    <input
                        type="number"
                        step="0.0001"
                        min="0"
                        value={roundExact(item.price, 4)}
                        onChange={(e) => handleManualCostChange(realIndex, e.target.value)}
                        className="w-24 min-h-[36px] mt-0.5 px-2 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg font-mono font-black text-xs text-slate-900 dark:text-white outline-none focus:ring-1 focus:ring-primary-500"
                    />
                    {docCurrency === 'BS' && item.rawPriceBs > 0 && (
                        <span className="text-[9px] font-mono text-slate-500 block mt-0.5">
                            Bs. {formatBs(item.rawPriceBs)}
                        </span>
                    )}
                </div>

                <div>
                    <span className="text-[9px] font-bold text-emerald-500 uppercase tracking-wider block">Costo Unitario:</span>
                    <span className="font-mono font-black text-emerald-600 dark:text-emerald-400 block mt-1">
                        ${formatSmartUsd(unitCost)} USD
                    </span>
                    <span className="text-[9px] text-slate-400 font-mono block">
                        ({item.quantity || 1} un/empaque)
                    </span>
                </div>

                <div>
                    <span className="text-[9px] font-bold text-amber-500 uppercase tracking-wider block">Margen (%):</span>
                    <div className="flex items-center gap-1 mt-0.5">
                        <input
                            type="number"
                            value={item.margin}
                            onChange={(e) => updateItemProperty(realIndex, 'margin', parseFloat(e.target.value) || 0)}
                            className="w-20 min-h-[36px] px-2 bg-white dark:bg-slate-900 border border-amber-500/40 rounded-lg text-xs font-mono font-black text-amber-600 dark:text-amber-400 outline-none"
                            step="0.5"
                        />
                        <span className="text-[10px] font-black text-amber-500">%</span>
                    </div>
                </div>

                <div>
                    <span className="text-[9px] font-bold text-primary-500 uppercase tracking-wider block">PVP Venta ($):</span>
                    <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={suggestedPvp}
                        onChange={(e) => handleManualPvpChange(realIndex, e.target.value)}
                        className="w-24 min-h-[36px] mt-0.5 px-2 bg-white dark:bg-slate-900 border border-primary-500/40 rounded-lg font-mono font-black text-xs text-primary-600 dark:text-primary-400 outline-none"
                    />
                    {posRate > 1 && (
                        <span className="text-[9px] font-mono text-slate-400 block mt-0.5">
                            PVP Hoy ≈ Bs. {formatBs(suggestedPvp * posRate)}
                        </span>
                    )}
                </div>
            </div>

            {/* Units & Tax & Stock Controls */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <button
                    type="button"
                    onClick={() => toggleItemTax(realIndex)}
                    className={`px-3 py-1.5 min-h-[36px] rounded-xl text-[10px] font-bold uppercase tracking-wider border transition-all cursor-pointer ${
                        isItemExempt
                            ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30 hover:bg-emerald-500/20'
                            : 'bg-blue-500/10 text-blue-600 dark:text-blue-400 border-blue-500/30 hover:bg-blue-500/20'
                    }`}
                >
                    <span className="flex items-center justify-center gap-1.5">
                        <span className={`w-1.5 h-1.5 rounded-full ${isItemExempt ? 'bg-emerald-500' : 'bg-blue-500'}`}></span>
                        <span>{isItemExempt ? 'Exento (0%)' : '16% IVA'}</span>
                    </span>
                </button>

                {importMode === 'INVOICE' && (
                    <div className="flex items-center gap-1 text-[10px]">
                        <span className="font-bold text-slate-400 uppercase">Cant:</span>
                        <input
                            type="number"
                            value={item.purchasedQuantity ?? 1}
                            onChange={(e) => updateItemProperty(realIndex, 'purchasedQuantity', Math.max(0, parseFloat(e.target.value) || 0))}
                            className="w-14 min-h-[36px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-center font-mono font-black text-xs outline-none"
                            min="0"
                            step="1"
                        />
                    </div>
                )}

                <div className="flex items-center gap-1 text-[10px]">
                    <span className="font-bold text-slate-400 uppercase">Un/Bulto:</span>
                    <input
                        type="number"
                        value={item.quantity}
                        onChange={(e) => updateItemProperty(realIndex, 'quantity', Math.max(1, parseInt(e.target.value, 10) || 1))}
                        className="w-14 min-h-[36px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-center font-mono font-black text-xs outline-none"
                        min="1"
                    />
                </div>

                {importMode === 'INVOICE' && (
                    <div className="flex items-center gap-1 text-[10px]">
                        <span className="font-bold text-emerald-600 dark:text-emerald-400 uppercase">Stock +:</span>
                        <input
                            type="number"
                            value={item.stock || 0}
                            onChange={(e) => updateItemProperty(realIndex, 'stock', Math.max(0, parseFloat(e.target.value) || 0))}
                            className="w-16 min-h-[36px] bg-emerald-500/5 dark:bg-slate-900 border border-emerald-500/30 rounded-lg text-center font-mono font-black text-xs text-emerald-700 dark:text-emerald-300 outline-none"
                            min="0"
                        />
                    </div>
                )}

                <div className="flex items-center gap-1">
                    {item.image && (
                        <img
                            src={item.image.startsWith('http') ? item.image : `${api.defaults.baseURL || ''}${item.image.startsWith('/') ? '' : '/'}${item.image}`}
                            className="w-7 h-7 rounded-lg object-cover ring-1 ring-primary-500 shadow-sm"
                            alt=""
                        />
                    )}
                    <button
                        type="button"
                        onClick={() => openAiImageSearch(realIndex, item)}
                        className="p-1.5 bg-sky-500/10 text-sky-600 dark:text-sky-400 border border-sky-500/30 rounded-lg text-xs hover:bg-sky-500/20 transition-all cursor-pointer"
                        title="Buscar Imagen del Producto"
                    >
                        <Search size={14} />
                    </button>
                </div>
            </div>

            {/* Ficha ferretera compacta: SKU, Marca, Ubicación, Fraccionable */}
            <div className="grid grid-cols-3 gap-1.5 pt-1">
                <input
                    type="text"
                    value={item.sku ?? item.supplierCode ?? ''}
                    onChange={(e) => updateItemProperty(realIndex, 'sku', e.target.value)}
                    placeholder="SKU"
                    aria-label={`SKU ${item.externalName}`}
                    className="px-2 py-1 text-[10px] font-mono rounded-lg bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 outline-none"
                />
                <input
                    type="text"
                    value={item.brand ?? ''}
                    onChange={(e) => updateItemProperty(realIndex, 'brand', e.target.value)}
                    placeholder="Marca"
                    aria-label={`Marca ${item.externalName}`}
                    className="px-2 py-1 text-[10px] rounded-lg bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 outline-none"
                />
                <input
                    type="text"
                    value={item.location ?? ''}
                    onChange={(e) => updateItemProperty(realIndex, 'location', e.target.value)}
                    placeholder="Ubicación"
                    aria-label={`Ubicación ${item.externalName}`}
                    className="px-2 py-1 text-[10px] rounded-lg bg-slate-100 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 outline-none"
                />
            </div>
            <label className="inline-flex items-center gap-1.5 text-[10px] font-bold text-slate-600 dark:text-slate-300 cursor-pointer select-none">
                <input
                    type="checkbox"
                    checked={Boolean(item.isFractional)}
                    onChange={(e) => updateItemProperty(realIndex, 'isFractional', e.target.checked)}
                    className="w-3.5 h-3.5 rounded accent-primary-500"
                />
                Venta fraccionada / decimales (m, kg, L, gal)
            </label>

            {/* Local Match / Linker Section */}
            <div className="pt-2 border-t border-slate-100 dark:border-slate-800">
                {item.isNew ? (
                    <div className="flex items-center justify-between p-2 bg-primary-500/10 rounded-xl border border-primary-500/30">
                        <span className="text-[10px] font-black text-primary-600 dark:text-primary-400 uppercase">Se creará como Producto Nuevo</span>
                        <button
                            type="button"
                            onClick={() => updateItemProperty(realIndex, 'isNew', false)}
                            className="p-1 text-primary-500 hover:text-red-500 rounded-lg cursor-pointer"
                        >
                            <X size={14} />
                        </button>
                    </div>
                ) : (
                    <div className="space-y-1.5">
                        <ProductSearcher
                            currentProduct={item.matchedProduct}
                            onSelect={(prod) => updateItemProperty(realIndex, 'matchedProduct', prod)}
                        />
                        {!item.matchedProduct && (
                            <button
                                type="button"
                                onClick={() => updateItemProperty(realIndex, 'isNew', true)}
                                className="text-[10px] font-black text-primary-500 hover:text-primary-600 uppercase tracking-wider flex items-center gap-1 cursor-pointer pt-1"
                            >
                                <Plus size={12} /> Crear como Producto Nuevo
                            </button>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
}
