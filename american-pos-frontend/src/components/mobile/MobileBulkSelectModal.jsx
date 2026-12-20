import { useState, useEffect } from 'react';
import {
  X, 
  Package, 
  ShoppingCart, 
  Plus, 
  Minus, 
  Layers, 
  Box
} from 'lucide-react';
import { getDeduplicatedPresentations } from '../../domain/productPresentations';
import { formatStock, formatStockUnit, isFractionalProduct } from '../../utils/format';

const triggerHaptic = (ms = 12) => {
  try {
    if (typeof window !== 'undefined' && 'vibrate' in navigator) {
      navigator.vibrate(ms);
    }
  } catch { /* Vibración háptica opcional no soportada */ }
};

/**
 * MobileBulkSelectModal
 * Bottom-sheet / modal táctil de alta velocidad para seleccionar presentación
 * de venta: Presentaciones dinámicas (Huevos, etc.), Unidad Suelta, Media Caja o Caja Completa (Bulto).
 */
export default function MobileBulkSelectModal({
  isOpen,
  onClose,
  product,
  exchangeRate = 950,
  onConfirmSelection,
  T = {}
}) {
  const resolveInitialType = (prod) => {
    const dedup = getDeduplicatedPresentations(prod, Number(prod?.price || prod?.precio || 0));
    if (dedup.length > 0) return dedup[0].key;
    return 'unit';
  };
  const [selectedType, setSelectedType] = useState(() => resolveInitialType(product));
  const [quantity, setQuantity] = useState(1);

  useEffect(() => {
    if (product) {
      setSelectedType(resolveInitialType(product));
      setQuantity(1);
    }
  }, [product]);

  if (!isOpen || !product) return null;

  const unitPriceUSD = Number(product.price || product.precio || 0);
  const unitPriceBS = Number(product.priceBs) > 0 ? Number(product.priceBs) : (unitPriceUSD * exchangeRate);
  const baseUnitCode = product.stockUnit || 'u';
  const unitShort = formatStockUnit(baseUnitCode);
  const isFractionalBase = isFractionalProduct(product);
  const dedupPresentations = getDeduplicatedPresentations(product, unitPriceUSD);

  const totalStockUnits = Number(product.stockQuantity ?? product.stock ?? 0);
  const allowNegative = Boolean(product.allowNegative || product.isService || product.stockQuantity === '∞');

  // Presentación actualmente seleccionada
  let activePriceUSD = unitPriceUSD;
  let activePriceBS = unitPriceBS;
  let activeUnitsToDeductPerPack = 1;
  let activePackName = unitShort === 'u' ? 'Unidad' : unitShort;
  let activeMaxQty = totalStockUnits;
  let selectedPres = null;
  let isBulkSelected = false;
  let isMidSelected = false;

  const matchedOption = dedupPresentations.find(opt => opt.key === selectedType);
  if (matchedOption) {
    activePriceUSD = Number(matchedOption.priceUSD) || 0;
    activePriceBS = Number(matchedOption.priceBs) > 0 ? Number(matchedOption.priceBs) : (activePriceUSD * exchangeRate);
    activeUnitsToDeductPerPack = Number(matchedOption.factorConversion) || 1;
    activePackName = `${matchedOption.name} (x${formatStock(activeUnitsToDeductPerPack, 3)} ${unitShort})`;
    activeMaxQty = activeUnitsToDeductPerPack > 0 ? Math.floor((totalStockUnits / activeUnitsToDeductPerPack) + 1e-9) : totalStockUnits;
    if (matchedOption.source === 'dynamic') {
      selectedPres = matchedOption.raw;
    } else if (matchedOption.source === 'bulk') {
      isBulkSelected = true;
    } else if (matchedOption.source === 'mid') {
      isMidSelected = true;
    }
  }

  const isOutOfStockForSelection = !allowNegative && activeMaxQty <= 0;
  const safeQty = Math.max(0.001, Number(quantity) || 1);
  const lineTotalUSD = activePriceUSD * safeQty;
  const lineTotalBS = lineTotalUSD * exchangeRate;
  const totalUnitsDeducted = safeQty * activeUnitsToDeductPerPack;
  const primaryPack = dedupPresentations[0] || null;
  const primaryPackMax = primaryPack && primaryPack.factorConversion > 0
    ? Math.floor((totalStockUnits / primaryPack.factorConversion) + 1e-9)
    : 0;

  const handleSelectPresentation = (type) => {
    triggerHaptic(10);
    setSelectedType(type);
    setQuantity(1);
  };

  const handleConfirm = () => {
    if (isOutOfStockForSelection) {
      triggerHaptic(25);
      return;
    }
    triggerHaptic(15);
    const rawFinalQty = Math.max(0.001, Number(quantity) || 1);
    const finalQty = !allowNegative && activeMaxQty > 0 ? Math.min(activeMaxQty, rawFinalQty) : rawFinalQty;
    onConfirmSelection?.({
      product,
      type: selectedType, // 'unit' | 'mid' | 'bulk' | 'pres_...'
      isBulk: isBulkSelected,
      isMidBulk: isMidSelected,
      presentation: selectedPres || null,
      quantity: finalQty,
      priceUSD: activePriceUSD,
      priceBS: activePriceBS,
      unitsMultiplier: activeUnitsToDeductPerPack,
      packName: activePackName
    });
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4 bg-black/75 backdrop-blur-xs animate-fadeIn">
      <div 
        className={`w-full max-w-lg rounded-t-xl sm:rounded-xl ${T.modalCard || 'bg-slate-900'} border-t sm:border ${T.border || 'border-slate-800'} shadow-2xl flex flex-col max-h-[92dvh] overflow-hidden`}
      >
        {/* Encabezado del Modal */}
        <div className={`p-4 border-b ${T.border || 'border-slate-800'} flex items-center justify-between shrink-0 ${T.subPanelBg || 'bg-slate-950/50'}`}>
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="p-2 rounded-lg bg-indigo-600/20 text-indigo-400 border border-indigo-500/30 shrink-0">
              <Package size={20} />
            </div>
            <div className="min-w-0">
              <h3 className={`font-bold text-sm sm:text-base ${T.textPrimary || 'text-white'} truncate`}>
                {product.name || product.nombre}
              </h3>
              <p className={`text-[10px] ${T.textMuted || 'text-slate-400'} flex items-center gap-1.5`}>
                <span>Stock: <b>{formatStock(totalStockUnits, 3)} {unitShort}</b></span>
                {primaryPack && primaryPack.factorConversion > 1 && (
                  <span>• <b>{primaryPackMax} {primaryPack.name}</b> disp.</span>
                )}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className={`p-2 rounded-lg ${T.btnGhost} cursor-pointer active:scale-90`}
          >
            <X size={18} />
          </button>
        </div>

        {/* Opciones de Presentación */}
        <div className="p-4 overflow-y-auto space-y-2.5 custom-scrollbar text-xs">
          <p className={`text-[11px] font-black uppercase tracking-wider ${T.textSecondary || 'text-slate-400'}`}>
            Selecciona la Presentación de Venta:
          </p>

          {/* PRESENTACIONES DEDUPLICADAS (Dinámicas + Legacy sin duplicar empaques) */}
          {dedupPresentations.map((opt) => {
            const factor = Number(opt.factorConversion) || 1;
            const pPriceUSD = Number(opt.priceUSD) || 0;
            const pPriceBS = Number(opt.priceBs) > 0 ? Number(opt.priceBs) : (pPriceUSD * exchangeRate);
            const regCost = unitPriceUSD * factor;
            const savingsUSD = regCost > pPriceUSD ? (regCost - pPriceUSD) : 0;
            const unitEquiv = factor > 0 ? (pPriceUSD / factor) : unitPriceUSD;
            const maxAvailable = factor > 0 ? Math.floor((totalStockUnits / factor) + 1e-9) : totalStockUnits;
            const isSelected = selectedType === opt.key;

            return (
              <div
                key={opt.key}
                onClick={() => handleSelectPresentation(opt.key)}
                className={`p-3.5 rounded-xl border transition-all cursor-pointer relative overflow-hidden flex items-center justify-between gap-3 ${
                  isSelected
                    ? 'border-indigo-500 bg-indigo-500/15 shadow-sm'
                    : `${T.modalSubCard || 'bg-slate-800/60'} border-slate-700/60 hover:border-slate-600`
                }`}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 font-bold text-xs ${
                    isSelected 
                      ? 'bg-indigo-600 text-white shadow-sm' 
                      : 'bg-slate-800 text-indigo-400 border border-slate-700'
                  }`}>
                    {opt.source === 'bulk' ? <Package size={18} /> : <Layers size={18} />}
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={`font-bold text-sm ${T.textPrimary || 'text-white'}`}>
                        {opt.name} (x{formatStock(factor, 3)} {unitShort})
                      </span>
                      {savingsUSD > 0.009 && (
                        <span className="px-1.5 py-0.5 rounded text-[9px] font-semibold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                          Ahorro -${savingsUSD.toFixed(2)}
                        </span>
                      )}
                    </div>
                    <p className={`text-[10.5px] ${T.textMuted || 'text-slate-400'} mt-0.5`}>
                      Sale a <b>${unitEquiv.toFixed(2)} / {unitShort}</b> • {formatStock(maxAvailable, 3)} disp.
                    </p>
                  </div>
                </div>

                <div className="text-right shrink-0">
                  <span className="font-bold text-base text-emerald-500 dark:text-emerald-400 block leading-tight">
                    ${pPriceUSD.toFixed(2)}
                  </span>
                  <span className={`text-[10px] font-semibold ${T.textSecondary || 'text-slate-400'} block leading-tight`}>
                    Bs. {pPriceBS.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </span>
                </div>
              </div>
            );
          })}

          {/* OPCIÓN BASE: UNIDAD / MEDIDA INDIVIDUAL (DETAL) */}
          <div
            onClick={() => handleSelectPresentation('unit')}
            className={`p-3.5 rounded-xl border transition-all cursor-pointer relative overflow-hidden flex items-center justify-between gap-3 ${
              selectedType === 'unit'
                ? 'border-indigo-500 bg-indigo-500/15 shadow-sm'
                : `${T.modalSubCard || 'bg-slate-800/60'} border-slate-700/60 hover:border-slate-600`
            }`}
          >
            <div className="flex items-center gap-3 min-w-0">
              <div className={`w-10 h-10 rounded-lg flex items-center justify-center shrink-0 font-bold text-xs ${
                selectedType === 'unit' 
                  ? 'bg-indigo-600 text-white shadow-sm' 
                  : 'bg-slate-800 text-indigo-400 border border-slate-700'
              }`}>
                <Box size={18} />
              </div>
              <div className="min-w-0">
                <span className={`font-bold text-sm ${T.textPrimary || 'text-white'}`}>
                  {unitShort === 'u' ? 'Unidad Suelta (Detal)' : `Por ${unitShort} (Detal)`}
                </span>
                <p className={`text-[10.5px] ${T.textMuted || 'text-slate-400'} mt-0.5`}>
                  1 {unitShort} • {formatStock(totalStockUnits, 3)} {unitShort} disponibles
                </p>
              </div>
            </div>

            <div className="text-right shrink-0">
              <span className="font-bold text-base text-emerald-500 dark:text-emerald-400 block leading-tight">
                ${unitPriceUSD.toFixed(2)}
              </span>
              <span className={`text-[10px] font-semibold ${T.textSecondary || 'text-slate-400'} block leading-tight`}>
                Bs. {unitPriceBS.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </span>
            </div>
          </div>

          {/* Selector de Cantidad */}
          <div className={`mt-3 p-3 rounded-xl ${T.subPanelBg || 'bg-slate-950/40'} border ${T.border || 'border-slate-800'} flex items-center justify-between gap-3`}>
            <div>
              <span className={`text-[10.5px] uppercase font-bold ${T.textSecondary || 'text-slate-400'}`}>
                Cantidad a Vender:
              </span>
              <p className={`text-xs font-bold ${T.textPrimary || 'text-white'}`}>
                {formatStock(safeQty, 3)} {activePackName}
                {activeUnitsToDeductPerPack !== 1 && (
                  <span className="text-[10px] text-indigo-400 font-semibold ml-1.5">
                    ({formatStock(totalUnitsDeducted, 3)} {unitShort} de inventario)
                  </span>
                )}
              </p>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => {
                  triggerHaptic(10);
                  const step = (selectedType === 'unit' && isFractionalBase) ? 0.5 : 1;
                  setQuantity(prev => Math.max(step, Number(((Number(prev) || 1) - step).toFixed(3))));
                }}
                className={`w-9 h-9 rounded-lg ${T.btnGhost} border ${T.border || 'border-slate-700'} flex items-center justify-center font-bold text-base cursor-pointer active:scale-90`}
              >
                <Minus size={14} />
              </button>

              {selectedType === 'unit' && isFractionalBase ? (
                <input
                  type="number"
                  inputMode="decimal"
                  step="any"
                  min="0.001"
                  max={activeMaxQty > 0 ? activeMaxQty : undefined}
                  value={quantity}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === '') { setQuantity(''); return; }
                    const n = parseFloat(v);
                    if (!Number.isNaN(n)) setQuantity(activeMaxQty > 0 ? Math.min(activeMaxQty, n) : n);
                  }}
                  className={`w-16 h-9 text-center font-mono font-bold text-sm rounded-lg border ${T.border || 'border-slate-700'} bg-slate-900/70 ${T.textPrimary || 'text-white'} outline-none`}
                />
              ) : (
                <span className={`w-8 text-center font-bold text-base ${T.textPrimary || 'text-white'}`}>
                  {formatStock(quantity, 3)}
                </span>
              )}

              <button
                type="button"
                disabled={isOutOfStockForSelection || (!allowNegative && Number(quantity) >= activeMaxQty)}
                onClick={() => {
                  triggerHaptic(10);
                  const step = (selectedType === 'unit' && isFractionalBase) ? 0.5 : 1;
                  setQuantity(prev => {
                    const next = Number(((Number(prev) || 0) + step).toFixed(3));
                    if (!allowNegative) return Math.min(Math.max(0, activeMaxQty), next);
                    return next;
                  });
                }}
                className={`w-9 h-9 rounded-lg ${T.btnGhost} border ${T.border || 'border-slate-700'} flex items-center justify-center font-bold text-base cursor-pointer active:scale-90 disabled:opacity-35 disabled:cursor-not-allowed`}
              >
                <Plus size={14} />
              </button>
            </div>
          </div>

          {/* Botones de Cantidad Rápida (acotados al stock disponible) */}
          <div className="flex items-center gap-1.5 justify-center">
            {(selectedType === 'unit' && isFractionalBase ? [0.5, 1, 2, 5, 10] : [1, 2, 3, 5, 10]).map(n => {
              const disabled = isOutOfStockForSelection || (!allowNegative && n > activeMaxQty);
              return (
                <button
                  key={n}
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    triggerHaptic(10);
                    setQuantity(!allowNegative ? Math.min(activeMaxQty, n) : n);
                  }}
                  className={`flex-1 py-1 rounded-lg text-xs font-bold transition-all cursor-pointer disabled:opacity-35 ${
                    Number(quantity) === n
                      ? 'bg-indigo-600 text-white shadow-xs'
                      : `${T.btnGhost} border ${T.border || 'border-slate-800'} ${T.textMuted || 'text-slate-400'}`
                  }`}
                >
                  {n}
                </button>
              );
            })}
          </div>
        </div>

        {/* Footer con Botón de Confirmación */}
        <div className={`p-4 border-t ${T.border || 'border-slate-800'} flex items-center justify-between gap-3 shrink-0 ${T.subPanelBg || 'bg-slate-950/50'}`}>
          <div>
            <span className={`text-[10px] font-semibold ${T.textSecondary || 'text-slate-400'} uppercase block`}>
              Total a Cobrar:
            </span>
            <div className="font-bold text-lg text-emerald-600 dark:text-emerald-400 leading-tight">
              ${lineTotalUSD.toFixed(2)}
            </div>
            <div className={`text-[10px] font-semibold text-amber-500 leading-tight`}>
              Bs. {lineTotalBS.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
            </div>
          </div>

          <button
            type="button"
            disabled={isOutOfStockForSelection}
            onClick={handleConfirm}
            className="flex-1 py-2.5 px-4 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:bg-slate-600 disabled:opacity-50 disabled:cursor-not-allowed active:scale-95 text-white font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 cursor-pointer shadow-sm transition-colors"
          >
            <ShoppingCart size={16} />
            <span>{isOutOfStockForSelection ? 'Sin stock disponible' : 'Agregar al Carrito'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
