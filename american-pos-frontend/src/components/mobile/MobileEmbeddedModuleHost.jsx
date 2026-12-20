import { Suspense, lazy } from 'react';
import { RefreshCw, ArrowLeft, Monitor } from 'lucide-react';
import ErrorBoundary from '../ErrorBoundary';
import { db as primaryDb } from '../../services/db';
import { getCleanProductId, getProductUnitsMultiplier } from '../../hooks/mobile/useMobileCatalogAndSync';

// Módulos móviles 100% nativos (Lazy) + Importador de Facturas completo (paridad 1:1 con escritorio)
const MobileInventoryView = lazy(() => import('./MobileInventoryView'));
const CatalogImporter = lazy(() => import('../../pages/CatalogImporter'));
const MobileSalesView = lazy(() => import('./MobileSalesView'));
const MobileQuotationsView = lazy(() => import('./MobileQuotationsView'));
const MobileDeliveryNotesView = lazy(() => import('./MobileDeliveryNotesView'));
const MobileCustomersView = lazy(() => import('./MobileCustomersView'));
const MobileCashView = lazy(() => import('./MobileCashView'));
const MobileExpensesView = lazy(() => import('./MobileExpensesView'));
const MobileSyncCenterView = lazy(() => import('./MobileSyncCenterView'));
const MobileOwnerDashboardView = lazy(() => import('./MobileOwnerDashboardView'));
const MobileSettingsView = lazy(() => import('./MobileSettingsView'));

function NativeViewContainer({ loadingLabel, moduleKey, children }) {
  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden w-full">
      <ErrorBoundary inline resetKey={moduleKey} moduleName={moduleKey || 'mobile-module'}>
        <Suspense fallback={
          <div className="flex-1 flex flex-col items-center justify-center p-8 gap-3">
            <RefreshCw className="animate-spin text-blue-500" size={32} />
            <span className="text-xs font-bold text-slate-400">{loadingLabel}</span>
          </div>
        }>
          {children}
        </Suspense>
      </ErrorBoundary>
    </div>
  );
}

const DESKTOP_ONLY_LABELS = {
  accounting: 'Contabilidad General (PUC)',
  payroll: 'Gestión de Nómina',
  fiscal: 'Libros Fiscales SENIAT',
  assets: 'Activos Fijos y Depreciación',
  suppliers: 'Directorio de Proveedores',
  payables: 'Cuentas por Pagar',
  receivables: 'Cuentas por Cobrar',
  collections: 'Gestión de Cobranza',
  promotions: 'Motor de Promociones',
  audit: 'Bitácora de Auditoría',
  branches: 'Multi-Sucursal',
  users: 'Gestión de Usuarios y Roles'
};

export default function MobileEmbeddedModuleHost({
  activeModule,
  setActiveModule,
  T,
  isLight,
  theme,
  setTheme,
  user,
  products,
  setProducts,
  normalizedCategories,
  exchangeRate,
  businessInfo,
  salesHistory,
  setSalesHistory,
  pendingSalesCount,
  setPendingSalesCount,
  isSyncingSales,
  isOnline,
  socketConnected,
  syncOfflineSalesQueue,
  loadSalesHistory,
  loadProducts,
  setPrintedReceipt,
  shareReceiptWhatsApp,
  onLoadQuotationToCart = null,
  handlePrintBluetoothReceipt,
  setSelectedCustomer,
  setCustomerName,
  setCustomerDoc,
  setCustomerPhone,
  setShowServerModal,
  onOpenThermalPrinter,
  onOpenExchangeRate,
  onOpenBiometrics,
  onOpenQuickCashierSwitch,
  onLogout,
  isAudioMuted,
  setIsAudioMuted,
  toggleSoundMute,
  canCreateProductsMobile,
  canEditCatalogMobile,
  canDeleteProductsMobile,
  canAdjustStockMobile,
  canViewCostsMobile,
  canManageSettingsMobile,
  canVoidSalesMobile = false,
  showToast
}) {
  if (activeModule === 'owner-dashboard' || activeModule === 'bi' || activeModule === 'reports' || activeModule === 'cash-monitoring') {
    return (
      <NativeViewContainer moduleKey={activeModule} loadingLabel="Cargando panel ejecutivo...">
        <MobileOwnerDashboardView
          salesHistory={salesHistory}
          products={products}
          exchangeRate={exchangeRate}
          businessInfo={businessInfo}
          isOnline={isOnline}
          T={T}
          isLight={isLight}
          onBackToPOS={() => setActiveModule('pos')}
          onOpenInventory={() => setActiveModule('inventory')}
          onOpenSales={() => setActiveModule('sales')}
          onOpenCash={() => setActiveModule('cash')}
        />
      </NativeViewContainer>
    );
  }

  if (activeModule === 'settings') {
    return (
      <NativeViewContainer moduleKey={activeModule} loadingLabel="Cargando ajustes del terminal...">
        <MobileSettingsView
          T={T}
          isLight={isLight}
          theme={theme}
          setTheme={setTheme}
          user={user}
          exchangeRate={exchangeRate}
          businessInfo={businessInfo}
          isOnline={isOnline}
          socketConnected={socketConnected}
          isAudioMuted={isAudioMuted}
          setIsAudioMuted={setIsAudioMuted}
          toggleSoundMute={toggleSoundMute}
          onBackToPOS={() => setActiveModule('pos')}
          onOpenServerConfig={() => setShowServerModal?.(true)}
          onOpenThermalPrinter={() => onOpenThermalPrinter?.()}
          onOpenExchangeRate={() => onOpenExchangeRate?.()}
          onOpenBiometrics={() => onOpenBiometrics?.()}
          onOpenSyncCenter={() => setActiveModule('sync')}
          onOpenQuickCashierSwitch={onOpenQuickCashierSwitch}
          onLogout={onLogout}
          canManageSettings={canManageSettingsMobile}
          showToast={showToast}
        />
      </NativeViewContainer>
    );
  }

  if (activeModule === 'importer') {
    return (
      <NativeViewContainer moduleKey={activeModule} loadingLabel="Cargando importador de facturas...">
        <div className={`flex-1 min-h-0 flex flex-col overflow-hidden ${T.appBg}`}>
          <div className={`px-3 py-2 border-b ${T.headerBg} flex items-center gap-2 shrink-0`}>
            <button
              type="button"
              onClick={() => setActiveModule('pos')}
              className={`px-3 py-1.5 rounded-xl border text-xs font-extrabold flex items-center gap-1.5 cursor-pointer active:scale-95 ${T.btnGhost}`}
            >
              <ArrowLeft size={15} />
              <span>Volver al POS</span>
            </button>
            <span className={`text-xs font-bold truncate ${T.textMuted}`}>
              Importador de Facturas (Impresora · Cámara · PDF)
            </span>
          </div>
          <div className="flex-1 min-h-0 overflow-y-auto px-3 py-3">
            <CatalogImporter onImportComplete={() => loadProducts?.(false, true)} />
          </div>
        </div>
      </NativeViewContainer>
    );
  }

  if (activeModule === 'inventory') {
    return (
      <NativeViewContainer moduleKey={activeModule} loadingLabel="Cargando inventario...">
        <MobileInventoryView
          products={products}
          categories={normalizedCategories}
          exchangeRate={exchangeRate}
          businessInfo={businessInfo}
          T={T}
          isLight={isLight}
          user={user}
          canCreateProducts={canCreateProductsMobile}
          canManageInventory={canEditCatalogMobile}
          canDeleteProducts={canDeleteProductsMobile}
          canAdjustStock={canAdjustStockMobile}
          canViewCosts={canViewCostsMobile}
          onBackToPOS={() => setActiveModule('pos')}
          onOpenSyncCenter={() => setActiveModule('sync')}
          onProductUpdated={(upd) => setProducts((prev) => prev.map((p) => (String(p.id) === String(upd.id) ? { ...p, ...upd } : p)))}
          onProductCreated={(newProd) => setProducts((prev) => [newProd, ...prev])}
          onProductDeleted={(delId) => setProducts((prev) => prev.filter((p) => String(p.id) !== String(delId)))}
          showToast={showToast}
        />
      </NativeViewContainer>
    );
  }

  if (activeModule === 'quotations') {
    return (
      <NativeViewContainer moduleKey={activeModule} loadingLabel="Cargando cotizaciones...">
        <MobileQuotationsView
          T={T}
          isLight={isLight}
          exchangeRate={exchangeRate}
          businessInfo={businessInfo}
          onBackToPOS={() => setActiveModule('pos')}
          onLoadQuotationToCart={onLoadQuotationToCart}
          onShareQuotationWhatsApp={(quote) => shareReceiptWhatsApp(quote)}
          onPrintQuotation={(quote) => handlePrintBluetoothReceipt?.(quote)}
          showToast={showToast}
        />
      </NativeViewContainer>
    );
  }

  if (activeModule === 'delivery-notes') {
    return (
      <NativeViewContainer moduleKey={activeModule} loadingLabel="Cargando notas de entrega...">
        <MobileDeliveryNotesView
          T={T}
          isLight={isLight}
          exchangeRate={exchangeRate}
          businessInfo={businessInfo}
          canVoidSales={canVoidSalesMobile}
          onBackToPOS={() => setActiveModule('pos')}
          onViewTicket={(note) => setPrintedReceipt(note)}
          onShareWhatsApp={(note) => shareReceiptWhatsApp(note)}
          onPrintTicket={(note) => handlePrintBluetoothReceipt?.(note)}
          onNoteConverted={() => loadSalesHistory?.({ forceRemote: true })}
          onNoteCancelled={() => loadProducts?.({ forceRemote: true })}
          showToast={showToast}
        />
      </NativeViewContainer>
    );
  }

  if (activeModule === 'sales') {
    return (
      <NativeViewContainer moduleKey={activeModule} loadingLabel="Cargando ventas...">
        <MobileSalesView
          sales={salesHistory}
          pendingSalesCount={pendingSalesCount}
          isSyncing={isSyncingSales}
          onSyncNow={syncOfflineSalesQueue}
          onRefresh={() => loadSalesHistory?.({ forceRemote: true })}
          onViewTicket={(sale) => setPrintedReceipt(sale)}
          onShareWhatsApp={(sale) => shareReceiptWhatsApp(sale)}
          onPrintTicket={(sale) => handlePrintBluetoothReceipt(sale)}
          onSaleCancelled={(saleId, updatedSale) => {
            const prevSale = salesHistory.find((s) => String(s.id) === String(saleId));
            const wasPendingOffline = Boolean(prevSale?.isOffline || prevSale?.status === 'pending_sync');
            setSalesHistory((prev) => prev.map((s) => (String(s.id) === String(saleId) ? { ...s, ...updatedSale } : s)));
            const itemsList = updatedSale?.items || updatedSale?.SaleItems;
            if (Array.isArray(itemsList) && itemsList.length > 0) {
              const returnedByCleanId = new Map();
              for (const it of itemsList) {
                const cleanId = getCleanProductId(it.productId || it.product?.productId || it.product?.id || it.id);
                if (!cleanId) continue;
                const mult = getProductUnitsMultiplier(it.product || it);
                returnedByCleanId.set(cleanId, (returnedByCleanId.get(cleanId) || 0) + (Number(it.quantity || 1) * mult));
              }
              setProducts((prev) => prev.map((p) => {
                const returnUnits = returnedByCleanId.get(String(p.id)) || 0;
                if (returnUnits > 0) {
                  const newStock = Number(p.stockQuantity ?? p.stock ?? 0) + returnUnits;
                  primaryDb.put('products', { ...p, stockQuantity: newStock, stock: newStock }).catch(() => {});
                  return { ...p, stockQuantity: newStock, stock: newStock };
                }
                return p;
              }));
            }
            if (wasPendingOffline) setPendingSalesCount((prev) => Math.max(0, prev - 1));
          }}
          user={user}
          showToast={showToast}
          T={T}
          isLight={isLight}
          exchangeRate={exchangeRate}
          onBackToPOS={() => setActiveModule('pos')}
        />
      </NativeViewContainer>
    );
  }

  if (activeModule === 'customers') {
    return (
      <NativeViewContainer moduleKey={activeModule} loadingLabel="Cargando clientes...">
        <MobileCustomersView
          onSelectCustomerForSale={(c) => {
            setSelectedCustomer(c || null);
            setCustomerName(c?.name || 'Consumidor Final');
            setCustomerDoc(c?.idDocument || c?.doc || c?.identification || '');
            setCustomerPhone(c?.phone || '');
            showToast(`Cliente seleccionado: ${c?.name || 'Consumidor Final'}`);
          }}
          T={T}
          isLight={isLight}
          user={user}
          onBackToPOS={() => setActiveModule('pos')}
          onOpenSyncCenter={() => setActiveModule('sync')}
          showToast={showToast}
        />
      </NativeViewContainer>
    );
  }

  if (activeModule === 'cash') {
    return (
      <NativeViewContainer moduleKey={activeModule} loadingLabel="Cargando control de caja...">
        <MobileCashView
          sales={salesHistory}
          user={user}
          exchangeRate={exchangeRate}
          businessInfo={businessInfo}
          T={T}
          isLight={isLight}
          onBackToPOS={() => setActiveModule('pos')}
          onOpenSyncCenter={() => setActiveModule('sync')}
          showToast={showToast}
        />
      </NativeViewContainer>
    );
  }

  if (activeModule === 'expenses') {
    return (
      <NativeViewContainer moduleKey={activeModule} loadingLabel="Cargando gastos...">
        <MobileExpensesView
          exchangeRate={exchangeRate}
          user={user}
          T={T}
          isLight={isLight}
          onBackToPOS={() => setActiveModule('pos')}
          onOpenSyncCenter={() => setActiveModule('sync')}
          showToast={showToast}
        />
      </NativeViewContainer>
    );
  }

  if (activeModule === 'sync') {
    return (
      <NativeViewContainer moduleKey={activeModule} loadingLabel="Cargando centro de sincronización...">
        <MobileSyncCenterView
          isOnline={isOnline}
          socketConnected={socketConnected}
          pendingSalesCount={pendingSalesCount}
          productsCount={products.length}
          exchangeRate={exchangeRate}
          isSyncing={isSyncingSales}
          onSyncNow={syncOfflineSalesQueue}
          onRefreshCatalog={() => loadProducts(false, true)}
          T={T}
          isLight={isLight}
          onBackToPOS={() => setActiveModule('pos')}
          showToast={showToast}
          onOpenServerConfig={() => setShowServerModal(true)}
          canManageSettings={canManageSettingsMobile}
        />
      </NativeViewContainer>
    );
  }

  if (activeModule && activeModule !== 'pos') {
    const desktopTitle = DESKTOP_ONLY_LABELS[activeModule] || 'Módulo Administrativo';
    return (
      <div className={`flex-1 min-h-0 flex flex-col items-center justify-center p-6 text-center gap-4 ${T.appBg}`}>
        <div className="w-14 h-14 rounded-2xl bg-blue-500/15 text-blue-500 flex items-center justify-center border border-blue-500/30">
          <Monitor size={28} />
        </div>
        <div className="max-w-xs space-y-1.5">
          <h3 className={`text-sm font-black ${T.textPrimary}`}>{desktopTitle}</h3>
          <p className={`text-xs ${T.textSecondary} leading-relaxed`}>
            Este módulo de back-office ERP opera desde <strong>Isaac POS Escritorio (PC)</strong> para mantener el terminal Android ultrarrápido y liviano.
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={() => setActiveModule('pos')}
            className="min-h-[44px] px-4 rounded-xl bg-emerald-600 text-white text-xs font-black flex items-center gap-1.5 cursor-pointer"
          >
            <ArrowLeft size={14} />
            <span>Volver al POS</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveModule('owner-dashboard')}
            className={`min-h-[44px] px-4 rounded-xl border ${T.border} ${T.btnGhost} text-xs font-black cursor-pointer`}
          >
            Panel Ejecutivo
          </button>
        </div>
      </div>
    );
  }

  return null;
}
