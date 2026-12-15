import { Tag, X, Box, ShoppingCart, Scan, MapPin } from 'lucide-react';
import { CachedImage } from '../CachedImage';
import { formatStock, formatStockUnit } from '../../utils/format';
import { getDeduplicatedPresentations } from '../../domain/productPresentations';

export default function MobilePriceCardModal({
  product,
  onClose,
  T,
  exchangeRate,
  addToCart,
  showToast,
  onOpenScanner
}) {
  if (!product) return null;
  const priceCheckerProduct = product;
  const unitShort = formatStockUnit(priceCheckerProduct.stockUnit || 'u');
  const dedupPres = getDeduplicatedPresentations(priceCheckerProduct, Number(priceCheckerProduct.price || priceCheckerProduct.precio || 0));
  return (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/85 animate-fadeIn">
          <div className={`w-full max-w-sm sm:max-w-md ${T.modalCard} rounded-xl p-4 sm:p-5 shadow-2xl border ${T.border} flex flex-col space-y-4 max-h-[92dvh] overflow-y-auto`}>
            <div className="flex items-center justify-between border-b pb-2">
              <div className="flex items-center gap-2">
                <Tag size={18} className="text-amber-500" />
                <h3 className={`text-xs font-black uppercase tracking-wider ${T.textPrimary}`}>
                  Consultor de Precios
                </h3>
              </div>
              <button
                type="button"
                onClick={() => onClose()}
                className="p-1 rounded-full text-slate-400 hover:text-white hover:bg-white/10 cursor-pointer"
              >
                <X size={16} />
              </button>
            </div>

            {/* Foto & Info */}
            <div className="flex items-center gap-3">
              <div className="w-20 h-20 rounded-2xl bg-slate-900 border border-white/10 overflow-hidden flex items-center justify-center shrink-0">
                {priceCheckerProduct.imageUrl || priceCheckerProduct.imageUri || priceCheckerProduct.image ? (
                  <CachedImage
                    src={priceCheckerProduct.imageUrl || priceCheckerProduct.imageUri || priceCheckerProduct.image}
                    alt={priceCheckerProduct.name}
                    className="w-full h-full object-contain p-1"
                    fallback={<Box size={24} className="text-slate-600" />}
                  />
                ) : (
                  <Box size={24} className="text-slate-600" />
                )}
              </div>
              <div className="flex-1 min-w-0">
                <span className="text-[10px] font-bold text-blue-400 uppercase tracking-wider block">
                  {priceCheckerProduct.category || 'General'}
                </span>
                <h4 className={`text-sm font-black ${T.textPrimary} leading-tight line-clamp-2`}>
                  {priceCheckerProduct.name || priceCheckerProduct.nombre}
                </h4>
                <div className="flex flex-wrap items-center gap-1.5 mt-1">
                  {priceCheckerProduct.location && (
                    <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 text-[10px] font-bold">
                      <MapPin size={10} /> {priceCheckerProduct.location}
                    </span>
                  )}
                  {priceCheckerProduct.brand && (
                    <span className="text-[10px] text-slate-300 font-semibold">{priceCheckerProduct.brand}</span>
                  )}
                  {(priceCheckerProduct.sku || priceCheckerProduct.barcode) && (
                    <span className="text-[10px] font-mono text-slate-400">
                      {priceCheckerProduct.sku || priceCheckerProduct.barcode}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Precios Gigantes */}
            <div className="p-3.5 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-center space-y-1">
              <span className="text-[10px] font-black uppercase tracking-widest text-emerald-500">
                PRECIO AL PÚBLICO
              </span>
              <div className="text-2xl font-black text-emerald-400 font-mono">
                ${Number(priceCheckerProduct.price || priceCheckerProduct.precio || 0).toFixed(2)}
              </div>
              <div className="text-sm font-black text-amber-400 font-mono">
                Bs. {(Number(priceCheckerProduct.price || priceCheckerProduct.precio || 0) * exchangeRate).toFixed(2)}
              </div>
            </div>

            {/* Stock disponible */}
            <div className="flex items-center justify-between px-2 py-1 text-xs">
              <span className={T.textMuted}>Disponibilidad:</span>
              <span className={`font-black ${
                Number(priceCheckerProduct.stockQuantity ?? priceCheckerProduct.stock ?? 0) > 0
                  ? 'text-emerald-400'
                  : 'text-rose-400'
              }`}>
                {Number(priceCheckerProduct.stockQuantity ?? priceCheckerProduct.stock ?? 0) > 0
                  ? `🟢 En Stock (${formatStock(priceCheckerProduct.stockQuantity ?? priceCheckerProduct.stock ?? 0, 3)} ${unitShort})`
                  : '🔴 Sin Existencias'}
              </span>
            </div>

            {dedupPres.length > 0 && (
              <div className="space-y-1 px-2">
                {dedupPres.slice(0, 3).map((opt) => (
                  <div key={opt.key} className="flex items-center justify-between text-[11px] text-indigo-300 font-semibold">
                    <span>📦 {opt.name} (x{formatStock(opt.factorConversion, 3)} {unitShort})</span>
                    <span className="font-mono font-black">${Number(opt.priceUSD).toFixed(2)}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Acciones */}
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  addToCart(priceCheckerProduct);
                  onClose();
                  showToast(`🛒 +1 ${priceCheckerProduct.name || priceCheckerProduct.nombre}`);
                }}
                className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 active:scale-95 text-white text-xs font-black uppercase tracking-wider flex items-center justify-center gap-1.5 cursor-pointer shadow-md"
              >
                <ShoppingCart size={14} />
                <span>Agregar</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenScanner();
                }}
                className="px-3.5 py-2.5 rounded-xl bg-blue-600/20 hover:bg-blue-600/30 text-blue-400 text-xs font-bold uppercase flex items-center justify-center gap-1 cursor-pointer active:scale-95 border border-blue-500/30"
              >
                <Scan size={14} />
                <span>Otro</span>
              </button>
            </div>
          </div>
        </div>
  );
}