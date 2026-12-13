import { Image as ImageIcon, X, Search, Loader2, CheckCircle2 } from 'lucide-react';
import BaseModal from '../BaseModal';

/**
 * Modal selector de imágenes comerciales sugeridas por IA para el Importador de Catálogo.
 * Extraído de CatalogImporter.jsx para reducir acoplamiento del monolito.
 */
export default function AiImagePickerModal({
    aiSearchItem,
    onClose,
    customImageQuery,
    setCustomImageQuery,
    handleCustomImageSearch,
    isSearchingImages,
    candidateImages,
    selectCandidateImage
}) {
    return (
        <BaseModal
            isOpen={Boolean(aiSearchItem)}
            onClose={onClose}
            maxWidth="max-w-2xl"
            zIndex="z-[100025]"
            backdropStyle="bg-slate-900/60 backdrop-blur-xs"
            ariaLabel="Búsqueda de Imagen Comercial"
            className="p-5 sm:p-6 space-y-4 overflow-y-auto"
        >
            {aiSearchItem && (
                <>
                    <div className="flex justify-between items-start border-b border-slate-200 dark:border-slate-800 pb-3">
                        <div className="pr-4 min-w-0">
                            <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                                <ImageIcon size={18} className="text-primary-500 shrink-0" />
                                <span>Búsqueda de Imagen Comercial</span>
                            </h3>
                            <p className="text-xs text-slate-500 dark:text-slate-400 font-medium mt-1 truncate">
                                Ítem: <span className="font-semibold text-slate-700 dark:text-slate-300">{aiSearchItem.externalName}</span>
                            </p>
                        </div>
                        <button
                            type="button"
                            data-modal-close="true"
                            aria-label="Cerrar"
                            onClick={onClose}
                            className="min-w-[44px] min-h-[44px] flex items-center justify-center text-slate-400 hover:text-slate-700 dark:hover:text-white rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
                        >
                            <X size={18} />
                        </button>
                    </div>

                    <form onSubmit={handleCustomImageSearch} className="flex items-center gap-2">
                        <div className="relative flex-1">
                            <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
                            <input
                                type="text"
                                aria-label="Términos de búsqueda de imagen comercial"
                                value={customImageQuery}
                                onChange={(e) => setCustomImageQuery(e.target.value)}
                                placeholder="Ajusta los términos de búsqueda (ej. Harina PAN 1kg)..."
                                className="w-full pl-9 pr-9 py-2 text-xs bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-800 dark:text-slate-100 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-primary-500/30 focus:border-primary-500 transition-all font-medium"
                            />
                            {customImageQuery && (
                                <button
                                    type="button"
                                    aria-label="Limpiar búsqueda"
                                    onClick={() => setCustomImageQuery('')}
                                    className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition-colors cursor-pointer"
                                >
                                    <X size={14} />
                                </button>
                            )}
                        </div>
                        <button
                            type="submit"
                            disabled={isSearchingImages || !customImageQuery.trim()}
                            className="px-4 py-2 bg-primary-600 hover:bg-primary-500 disabled:opacity-50 text-white text-xs font-semibold rounded-xl flex items-center gap-1.5 transition-all shadow-sm cursor-pointer shrink-0"
                        >
                            {isSearchingImages ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />}
                            <span>{isSearchingImages ? 'Buscando...' : 'Buscar'}</span>
                        </button>
                    </form>

                    {isSearchingImages ? (
                        <div className="py-14 flex flex-col items-center justify-center gap-3">
                            <Loader2 size={32} className="animate-spin text-primary-500" />
                            <span className="text-xs font-semibold text-slate-600 dark:text-slate-400">
                                Buscando imágenes disponibles en la web...
                            </span>
                        </div>
                    ) : candidateImages.length > 0 ? (
                        <div className="space-y-2">
                            <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 font-medium px-0.5">
                                <span>{candidateImages.length} imágenes encontradas</span>
                                <span className="text-[10px] text-slate-400">Haz clic en la imagen deseada para asignarla</span>
                            </div>
                            <div className="grid grid-cols-3 sm:grid-cols-4 gap-3 max-h-88 overflow-y-auto p-2 border border-slate-200 dark:border-slate-800 rounded-xl bg-slate-50/50 dark:bg-slate-900/40">
                                {candidateImages.map((imgUrl, idx) => (
                                    <button
                                        key={idx}
                                        type="button"
                                        onClick={() => selectCandidateImage(imgUrl)}
                                        className="group relative aspect-square rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 hover:border-emerald-500 transition-all cursor-pointer bg-white dark:bg-slate-800 flex items-center justify-center p-2"
                                    >
                                        <img
                                            src={imgUrl}
                                            className="w-full h-full object-contain group-hover:scale-105 transition-transform duration-300 rounded-lg"
                                            alt={`Candidato ${idx + 1}`}
                                            loading="lazy"
                                            onError={(e) => { e.currentTarget.style.display = 'none'; }}
                                        />
                                        <div className="absolute inset-0 bg-slate-900/60 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center">
                                            <span className="bg-emerald-600 text-white text-[11px] font-semibold px-2.5 py-1 rounded-lg flex items-center gap-1 shadow-md">
                                                <CheckCircle2 size={12} />
                                                Asignar
                                            </span>
                                        </div>
                                    </button>
                                ))}
                            </div>
                        </div>
                    ) : (
                        <div className="py-12 px-4 border border-dashed border-slate-200 dark:border-slate-800 rounded-xl text-center space-y-2 bg-slate-50/50 dark:bg-slate-800/30">
                            <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                                No se encontraron imágenes candidatas
                            </p>
                            <p className="text-[11px] text-slate-500 max-w-md mx-auto">
                                Simplifica el término en el buscador superior (ej. marca y presentación).
                            </p>
                        </div>
                    )}

                    <div className="flex justify-end pt-2 border-t border-slate-100 dark:border-slate-800">
                        <button
                            type="button"
                            onClick={onClose}
                            className="min-h-[40px] px-4 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors cursor-pointer"
                        >
                            Cerrar
                        </button>
                    </div>
                </>
            )}
        </BaseModal>
    );
}
