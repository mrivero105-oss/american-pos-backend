import { useState, useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Search, ArrowRight, Loader2, X } from 'lucide-react';
import api from '../../services/api';
import { formatSmartUsd } from '../../utils/catalogImporterHelpers';

export default function ProductSearcher({ onSelect, currentProduct }) {
    const [query, setQuery] = useState('');
    const [results, setResults] = useState([]);
    const [isSearching, setIsSearching] = useState(false);
    const [isOpen, setIsOpen] = useState(false);
    const [searchError, setSearchError] = useState('');
    const [dropdownRect, setDropdownRect] = useState(null);
    const wrapperRef = useRef(null);
    const dropdownRef = useRef(null);

    const updateDropdownRect = () => {
        if (!wrapperRef.current || typeof window === 'undefined') return;
        const rect = wrapperRef.current.getBoundingClientRect();
        const maxH = 210;
        const spaceBelow = window.innerHeight - rect.bottom - 12;
        const openAbove = spaceBelow < 150 && rect.top > maxH;
        setDropdownRect({
            left: Math.max(8, Math.min(rect.left, window.innerWidth - Math.max(rect.width, 220) - 8)),
            width: Math.max(rect.width, 220),
            top: openAbove ? Math.max(8, rect.top - Math.min(maxH, rect.top - 12)) : rect.bottom + 4
        });
    };

    useEffect(() => {
        const handleClickOutside = (e) => {
            const inWrapper = wrapperRef.current && wrapperRef.current.contains(e.target);
            const inDropdown = dropdownRef.current && dropdownRef.current.contains(e.target);
            if (!inWrapper && !inDropdown) {
                setIsOpen(false);
            }
        };
        document.addEventListener('mousedown', handleClickOutside);
        document.addEventListener('touchstart', handleClickOutside, { passive: true });
        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
            document.removeEventListener('touchstart', handleClickOutside);
        };
    }, []);

    useEffect(() => {
        if (!isOpen || query.trim().length < 2) return undefined;
        updateDropdownRect();
        const onViewportChange = () => updateDropdownRect();
        window.addEventListener('scroll', onViewportChange, true);
        window.addEventListener('resize', onViewportChange, { passive: true });
        return () => {
            window.removeEventListener('scroll', onViewportChange, true);
            window.removeEventListener('resize', onViewportChange);
        };
    }, [isOpen, query]);

    useEffect(() => {
        const trimmed = query.trim();
        if (trimmed.length < 2) {
            setResults([]);
            setSearchError('');
            return undefined;
        }
        const timer = setTimeout(async () => {
            setIsSearching(true);
            setSearchError('');
            try {
                const { data } = await api.get(`/products/search-for-link?search=${encodeURIComponent(trimmed)}`);
                setResults(Array.isArray(data) ? data : []);
            } catch (err) {
                setResults([]);
                setSearchError(err.response?.data?.error || 'Error buscando en inventario');
            } finally {
                setIsSearching(false);
            }
        }, 260);
        return () => clearTimeout(timer);
    }, [query]);

    if (currentProduct) {
        const refCost = Number(currentProduct.currentCost ?? currentProduct.cost ?? 0);
        return (
            <div className="flex items-center justify-between gap-2 p-2 bg-emerald-500/10 dark:bg-emerald-500/20 rounded-xl border border-emerald-500/30">
                <div className="flex flex-col min-w-0">
                    <span className="text-[10px] font-black text-emerald-700 dark:text-emerald-400 uppercase truncate" title={currentProduct.name}>
                        {currentProduct.name}
                    </span>
                    <span className="text-[9px] font-bold text-emerald-600/80 dark:text-emerald-400/80 tabular-nums mt-0.5">
                        Costo actual: ${formatSmartUsd(refCost)}
                    </span>
                </div>
                <button
                    type="button"
                    onClick={() => onSelect(null)}
                    className="p-1.5 text-emerald-600 dark:text-emerald-400 hover:text-red-500 hover:bg-white dark:hover:bg-slate-800 rounded-lg transition-all cursor-pointer shrink-0"
                    title="Desvincular producto"
                >
                    <X size={12} />
                </button>
            </div>
        );
    }

    return (
        <div ref={wrapperRef} className="relative w-full">
            <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-500 dark:text-slate-400" size={14} />
                <input
                    type="text"
                    placeholder="BUSCAR EN INVENTARIO..."
                    className="w-full min-h-[40px] sm:min-h-[34px] bg-slate-50 dark:bg-white/5 border border-slate-200 dark:border-white/10 rounded-xl pl-8 pr-7 text-xs font-black text-slate-800 dark:text-white uppercase outline-none focus:ring-2 focus:ring-primary-500"
                    value={query}
                    onChange={(e) => {
                        setQuery(e.target.value);
                        setIsOpen(true);
                    }}
                    onFocus={() => setIsOpen(true)}
                />
                {isSearching && (
                    <Loader2 size={13} className="animate-spin text-primary-500 absolute right-2.5 top-1/2 -translate-y-1/2" />
                )}
            </div>

            {isOpen && query.trim().length >= 2 && dropdownRect && typeof document !== 'undefined' && createPortal(
                <div
                    ref={dropdownRef}
                    style={{
                        position: 'fixed',
                        top: dropdownRect.top,
                        left: dropdownRect.left,
                        width: dropdownRect.width,
                        zIndex: 100040
                    }}
                    className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 rounded-xl shadow-2xl max-h-52 overflow-y-auto no-scrollbar"
                >
                    {searchError ? (
                        <div className="p-2.5 text-[10px] font-bold text-rose-500 text-center">{searchError}</div>
                    ) : results.length > 0 ? (
                        results.map((p) => (
                            <button
                                key={p.id}
                                type="button"
                                onClick={() => {
                                    onSelect(p);
                                    setIsOpen(false);
                                    setQuery('');
                                }}
                                className="w-full p-2.5 text-left hover:bg-slate-50 dark:hover:bg-slate-800 border-b border-slate-100 dark:border-white/5 transition-colors flex items-center justify-between group cursor-pointer"
                            >
                                <div className="min-w-0 pr-2">
                                    <span className="text-[11px] font-black text-slate-800 dark:text-white uppercase block leading-tight group-hover:text-primary-500 truncate">
                                        {p.name}
                                    </span>
                                    <span className="text-[9px] font-bold text-slate-500 uppercase">
                                        Costo: ${formatSmartUsd(p.currentCost ?? p.cost ?? 0)} • Stock: {Number(p.stockQuantity || 0)}
                                    </span>
                                </div>
                                <ArrowRight size={12} className="text-slate-400 group-hover:text-primary-500 group-hover:translate-x-0.5 transition-all shrink-0" />
                            </button>
                        ))
                    ) : !isSearching ? (
                        <div className="p-2.5 text-[10px] font-semibold text-slate-400 text-center uppercase">
                            Sin coincidencias para &quot;{query.trim()}&quot;
                        </div>
                    ) : null}
                </div>,
                document.body
            )}
        </div>
    );
}
