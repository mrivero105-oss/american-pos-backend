import {
  Settings,
  Smartphone,
  RefreshCw,
  Wallet,
  FileText,
  FileSpreadsheet,
  Box,
  Users,
  TrendingUp,
  Banknote
} from 'lucide-react';

export const MOBILE_MODULE_PERMISSIONS = {
  pos: 'canAccessPOS',
  cash: 'canManageCashShift',
  sales: 'canViewSalesHistory',
  quotations: 'canAccessPOS',
  'delivery-notes': 'canAccessPOS',
  customers: 'canManageCustomers',
  inventory: 'canManageInventory',
  importer: 'canImportCatalog',
  expenses: 'canManageExpenses',
  'owner-dashboard': 'canViewReports',
  bi: 'canAccessBI',
  reports: 'canViewReports',
  'cash-monitoring': 'canMonitorCashiers'
};

export function buildMobileNavSections(hasPermission) {
  const rawSections = [
    {
      title: 'Operación POS',
      items: [
        { id: 'pos', moduleId: 'pos', label: 'Punto de Venta', icon: Smartphone, desc: 'Catálogo y cobro en 2 toques', permission: 'canAccessPOS' },
        { id: 'cash', moduleId: 'cash', label: 'Caja y Turno', icon: Wallet, desc: 'Apertura, arqueo y Cierre Z', permission: 'canManageCashShift' },
        { id: 'sales', moduleId: 'sales', label: 'Ventas y Tickets', icon: FileText, desc: 'Historial, PDF y devoluciones', permission: 'canViewSalesHistory' },
        { id: 'quotations', moduleId: 'quotations', label: 'Cotizaciones', icon: FileText, desc: 'Presupuestos PDF Carta y WhatsApp', permission: 'canAccessPOS' },
        { id: 'delivery-notes', moduleId: 'delivery-notes', label: 'Notas de Entrega', icon: FileText, desc: 'Albaranes, facturar o anular', permission: 'canAccessPOS' }
      ]
    },
    {
      title: 'Gestión Móvil',
      items: [
        { id: 'inventory', moduleId: 'inventory', label: 'Inventario', icon: Box, desc: 'Productos, precios y conteo', permission: 'canManageInventory' },
        { id: 'importer', moduleId: 'importer', label: 'Importar Factura', icon: FileSpreadsheet, desc: 'Impresora, cámara, PDF e IA', permission: 'canImportCatalog' },
        { id: 'customers', moduleId: 'customers', label: 'Clientes', icon: Users, desc: 'Directorio y saldos', permission: 'canManageCustomers' },
        { id: 'expenses', moduleId: 'expenses', label: 'Gastos', icon: Banknote, desc: 'Caja chica y egresos', permission: 'canManageExpenses' }
      ]
    },
    {
      title: 'Gerencia y Terminal',
      items: [
        { id: 'owner-dashboard', moduleId: 'owner-dashboard', label: 'Panel Ejecutivo', icon: TrendingUp, desc: 'Ventas en vivo (LAN y 4G)', permission: 'canViewReports' },
        { id: 'sync', moduleId: 'sync', label: 'Conexión PC', icon: RefreshCw, desc: 'QR, Wi-Fi, 4G Funnel y cola' },
        { id: 'settings', moduleId: 'settings', label: 'Ajustes Móvil', icon: Settings, desc: 'Impresora, tasa, PIN y OTA' }
      ]
    }
  ];

  if (!hasPermission) return rawSections;
  return rawSections
    .map((sec) => ({
      ...sec,
      items: sec.items.filter((item) => !item.permission || hasPermission(item.permission))
    }))
    .filter((sec) => sec.items.length > 0);
}
