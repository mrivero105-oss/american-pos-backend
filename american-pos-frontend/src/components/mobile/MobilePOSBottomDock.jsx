import { useState, useEffect, useRef } from 'react';
import {
    ArrowRight,
    Box,
    Receipt,
    ScanBarcode,
    Settings,
    ShoppingCart,
    TrendingUp,
    Users,
    Wallet,
    Zap
} from 'lucide-react';
import { triggerHaptic } from '../../utils/haptics';
import { isDollarOnlyCountry } from '../../utils/format';

export default function MobilePOSBottomDock({
    isLight,
    cart,
    totalItemsCount,
    totalUSD,
    totalBS,
    isDollarCountry: isDollarCountryProp,
    setIsMobileCartOpen,
    handleSelectPaymentMethod,
    setIsCheckoutOpen,
    onOneTapExactCashSale = null,
    isProcessingSale = false,
    activeModule,
    setActiveModule,
    pendingSalesCount,
    setIsScannerOpen,
    hasPermission = null
}) {
    const isDollarCountry = isDollarCountryProp !== undefined
        ? Boolean(isDollarCountryProp)
        : isDollarOnlyCountry(typeof localStorage !== 'undefined' ? localStorage.getItem('pos_country') : '');
    const checkPerm = (perm) => (typeof hasPermission === 'function' ? Boolean(hasPermission(perm)) : true);
    const [exactArmed, setExactArmed] = useState(false);
    const exactArmTimerRef = useRef(null);

    useEffect(() => {
        if (cart.length === 0 || isProcessingSale) {
            setExactArmed(false);
        }
        return () => {
            if (exactArmTimerRef.current) clearTimeout(exactArmTimerRef.current);
        };
    }, [cart.length, isProcessingSale]);

    const slot2 = checkPerm('canViewSalesHistory')
        ? { id: 'sales', label: 'Tickets', icon: Receipt, badge: pendingSalesCount }
        : checkPerm('canViewReports')
            ? { id: 'owner-dashboard', label: 'Panel', icon: TrendingUp, badge: 0 }
            : { id: 'sync', label: 'Sync', icon: Zap, badge: pendingSalesCount };

    const slot4 = checkPerm('canManageInventory')
        ? { id: 'inventory', label: 'Stock', icon: Box }
        : checkPerm('canManageCustomers')
            ? { id: 'customers', label: 'Clientes', icon: Users }
            : (slot2.id !== 'sync'
                ? { id: 'sync', label: 'Sync', icon: Zap }
                : { id: 'settings', label: 'Ajustes', icon: Settings });

    const slot5 = checkPerm('canManageCashShift')
        ? { id: 'cash', label: 'Caja', icon: Wallet }
        : (slot4.id === 'settings'
            ? { id: 'customers', label: 'Clientes', icon: Users }
            : { id: 'settings', label: 'Ajustes', icon: Settings });

    const Slot2Icon = slot2.icon;
    const Slot4Icon = slot4.icon;
    const Slot5Icon = slot5.icon;

    return (
        <div
            className={`px-3 pt-1.5 pb-1.5 border-t shrink-0 z-20 ${
                isLight ? 'bg-white border-[#e2e8f0]' : 'bg-[#0b0e14] border-[#1c2330]'
            }`}
            style={{ paddingBottom: 'max(0.4rem, env(safe-area-inset-bottom, 0px))' }}
        >
            <div className="w-full max-w-2xl lg:max-w-none mx-auto flex flex-col gap-2">
                {/* 1. Isla Flotante de Cobro en 2 Toques (Solo en módulo POS con productos en ticket) */}
                {activeModule === 'pos' && cart.length > 0 && (
                    <div className="lg:hidden w-full rounded-2xl p-1.5 bg-[#0f172a] border border-emerald-500/50 shadow-lg flex items-center justify-between gap-1.5">
                        <button
                            type="button"
                            onClick={() => {
                                triggerHaptic(12);
                                setIsMobileCartOpen(true);
                            }}
                            className="flex-1 min-w-0 min-h-[44px] flex items-center gap-2 px-2 py-1 rounded-xl hover:bg-white/5 active:scale-[0.99] transition-transform cursor-pointer text-left"
                            title="Toca para revisar o editar los artículos del ticket"
                        >
                            <div className="w-8 h-8 rounded-xl bg-emerald-500 text-slate-950 font-mono font-black text-xs flex items-center justify-center shrink-0 shadow-xs">
                                {totalItemsCount}
                            </div>
                            <div className="min-w-0 flex-1 leading-tight">
                                <div className="flex items-baseline gap-1.5">
                                    <span className="text-sm sm:text-base font-black font-mono text-white tabular-nums">
                                        ${totalUSD.toFixed(2)}
                                    </span>
                                    {!isDollarCountry && (
                                        <span className="text-[11px] font-extrabold font-mono text-amber-300 tabular-nums truncate">
                                            • Bs. {totalBS.toLocaleString('es-VE', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                        </span>
                                    )}
                                </div>
                                <span className="text-[10px] font-bold text-slate-400 block truncate">
                                    Toca para editar ({totalItemsCount} {totalItemsCount === 1 ? 'ítem' : 'ítems'})
                                </span>
                            </div>
                        </button>

                        {onOneTapExactCashSale && (
                            <button
                                type="button"
                                disabled={isProcessingSale}
                                onClick={() => {
                                    if (!exactArmed) {
                                        triggerHaptic(15);
                                        setExactArmed(true);
                                        if (exactArmTimerRef.current) clearTimeout(exactArmTimerRef.current);
                                        exactArmTimerRef.current = setTimeout(() => setExactArmed(false), 2600);
                                        return;
                                    }
                                    if (exactArmTimerRef.current) clearTimeout(exactArmTimerRef.current);
                                    setExactArmed(false);
                                    triggerHaptic(22);
                                    onOneTapExactCashSale();
                                }}
                                className={`min-h-[44px] px-2.5 rounded-xl border active:scale-95 disabled:opacity-50 font-black text-[11px] flex items-center gap-1 shrink-0 cursor-pointer transition-all ${
                                    exactArmed
                                        ? 'bg-amber-500 text-slate-950 border-amber-300 shadow-md'
                                        : 'bg-emerald-500/20 hover:bg-emerald-500/30 border-emerald-400/50 text-emerald-300'
                                }`}
                                title="Toca dos veces para cobrar Efectivo USD exacto sin abrir modal"
                            >
                                <Zap size={13} className="shrink-0" />
                                <span>{exactArmed ? '¿Confirmar?' : 'Exacto'}</span>
                            </button>
                        )}

                        <button
                            type="button"
                            disabled={isProcessingSale}
                            onClick={() => {
                                triggerHaptic(18);
                                handleSelectPaymentMethod('Efectivo USD');
                                setIsCheckoutOpen(true);
                            }}
                            className="min-h-[44px] px-3.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 active:scale-95 disabled:opacity-50 text-slate-950 font-black text-xs uppercase tracking-wider flex items-center gap-1 shrink-0 shadow-md cursor-pointer transition-transform"
                            title="Elegir método de pago o vuelto"
                        >
                            <span>Cobrar</span>
                            <ArrowRight size={14} className="stroke-[2.8]" />
                        </button>
                    </div>
                )}

                {/* 2. Dock Táctico Persistente RBAC (Touch targets >= 44px en zona del pulgar) */}
                <nav className="grid grid-cols-5 items-center gap-1 pt-0.5" aria-label="Navegación principal móvil">
                    <button
                        type="button"
                        onClick={() => {
                            triggerHaptic(10);
                            setActiveModule('pos');
                        }}
                        className={`min-h-[44px] flex flex-col items-center justify-center py-1 rounded-xl transition-colors cursor-pointer ${
                            activeModule === 'pos'
                                ? 'text-emerald-500 font-black'
                                : (isLight ? 'text-slate-500 hover:text-slate-900 font-bold' : 'text-slate-400 hover:text-white font-bold')
                        }`}
                    >
                        <ShoppingCart size={18} />
                        <span className="text-[10px] mt-0.5 leading-none">Venta</span>
                    </button>

                    <button
                        type="button"
                        onClick={() => {
                            triggerHaptic(10);
                            setActiveModule(slot2.id);
                        }}
                        className={`relative min-h-[44px] flex flex-col items-center justify-center py-1 rounded-xl transition-colors cursor-pointer ${
                            activeModule === slot2.id
                                ? 'text-emerald-500 font-black'
                                : (isLight ? 'text-slate-500 hover:text-slate-900 font-bold' : 'text-slate-400 hover:text-white font-bold')
                        }`}
                    >
                        <Slot2Icon size={18} />
                        <span className="text-[10px] mt-0.5 leading-none">{slot2.label}</span>
                        {slot2.badge > 0 && (
                            <span className="absolute top-0.5 right-2.5 min-w-[16px] h-[16px] px-1 rounded-full bg-amber-500 text-slate-950 font-black text-[9px] flex items-center justify-center">
                                {slot2.badge}
                            </span>
                        )}
                    </button>

                    {/* Botón Central Destacado: Escáner Láser de Cámara */}
                    <div className="flex items-center justify-center">
                        <button
                            type="button"
                            onClick={async () => {
                                triggerHaptic(18);
                                if (activeModule !== 'pos') setActiveModule('pos');
                                if (typeof window !== 'undefined' && window.Capacitor?.isNativePlatform?.() && window.Capacitor?.Plugins?.PosNativeHardware?.ensureCameraPermission) {
                                    try {
                                        await window.Capacitor.Plugins.PosNativeHardware.ensureCameraPermission();
                                    } catch (caughtErr) { console.warn('[MobilePOSBottomDock] Error en operación auxiliar:', caughtErr?.message || caughtErr); }
                                }
                                setIsScannerOpen(true);
                            }}
                            aria-label="Escanear código de barras con cámara"
                            className="w-12 h-11 min-h-[44px] rounded-2xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 flex items-center justify-center shadow-md active:scale-90 transition-transform cursor-pointer border border-emerald-300/60"
                            title="Escanear código de barras con cámara"
                        >
                            <ScanBarcode size={20} className="stroke-[2.4]" />
                        </button>
                    </div>

                    <button
                        type="button"
                        onClick={() => {
                            triggerHaptic(10);
                            setActiveModule(slot4.id);
                        }}
                        className={`min-h-[44px] flex flex-col items-center justify-center py-1 rounded-xl transition-colors cursor-pointer ${
                            activeModule === slot4.id
                                ? 'text-emerald-500 font-black'
                                : (isLight ? 'text-slate-500 hover:text-slate-900 font-bold' : 'text-slate-400 hover:text-white font-bold')
                        }`}
                    >
                        <Slot4Icon size={18} />
                        <span className="text-[10px] mt-0.5 leading-none">{slot4.label}</span>
                    </button>

                    <button
                        type="button"
                        onClick={() => {
                            triggerHaptic(10);
                            setActiveModule(slot5.id);
                        }}
                        className={`min-h-[44px] flex flex-col items-center justify-center py-1 rounded-xl transition-colors cursor-pointer ${
                            activeModule === slot5.id
                                ? 'text-emerald-500 font-black'
                                : (isLight ? 'text-slate-500 hover:text-slate-900 font-bold' : 'text-slate-400 hover:text-white font-bold')
                        }`}
                    >
                        <Slot5Icon size={18} />
                        <span className="text-[10px] mt-0.5 leading-none">{slot5.label}</span>
                    </button>
                </nav>
            </div>
        </div>
    );
}
