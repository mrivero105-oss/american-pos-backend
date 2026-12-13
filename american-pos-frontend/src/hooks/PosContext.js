import { createContext, useContext } from 'react';

export const PosContext =
    globalThis.__ISAAC_POS_CONTEXT__ ||
    (globalThis.__ISAAC_POS_CONTEXT__ = createContext());

export const PosSearchContext =
    globalThis.__ISAAC_POS_SEARCH_CONTEXT__ ||
    (globalThis.__ISAAC_POS_SEARCH_CONTEXT__ = createContext(null));

export const usePos = () => {
    const context = useContext(PosContext);
    if (!context) throw new Error('usePos debe usarse dentro de PosProvider');
    return context;
};

export const usePosSearch = () => {
    const searchCtx = useContext(PosSearchContext);
    const posCtx = useContext(PosContext);
    if (searchCtx) return searchCtx;
    if (posCtx) {
        return {
            searchTerm: posCtx.searchTerm ?? '',
            setSearchTerm: posCtx.setSearchTerm || (() => {})
        };
    }
    throw new Error('usePosSearch debe usarse dentro de PosProvider');
};
