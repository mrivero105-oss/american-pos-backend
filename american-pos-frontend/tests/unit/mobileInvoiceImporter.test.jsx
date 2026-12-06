import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const { mockApiGet, mockApiPost } = vi.hoisted(() => ({
  mockApiGet: vi.fn(),
  mockApiPost: vi.fn()
}));

vi.mock('../../src/services/api', () => ({
  default: {
    get: mockApiGet,
    post: mockApiPost,
    defaults: { baseURL: 'http://192.168.1.2:3005' }
  },
  getBaseUrl: () => 'http://192.168.1.2:3005'
}));

import MobileEmbeddedModuleHost from '../../src/components/mobile/MobileEmbeddedModuleHost';
import { buildMobileNavSections, MOBILE_MODULE_PERMISSIONS } from '../../src/components/mobile/mobileNavConfig';

const MOCK_T = {
  appBg: 'bg-white',
  headerBg: 'bg-white',
  cardBg: 'bg-white',
  border: 'border-slate-200',
  textPrimary: 'text-slate-900',
  textSecondary: 'text-slate-600',
  textMuted: 'text-slate-400',
  inputBg: 'bg-slate-50',
  btnGhost: 'bg-white',
  modalCard: 'bg-white'
};

describe('Importador de Facturas móvil (paridad 1:1 con escritorio + escáner de impresora)', () => {
  beforeAll(async () => {
    // Evita falsos timeouts de transformación Vite bajo ejecución paralela de 34 suites
    await import('../../src/pages/CatalogImporter');
  }, 20000);

  beforeEach(() => {
    mockApiGet.mockReset();
    mockApiPost.mockReset();
    mockApiGet.mockImplementation(async (url) => {
      const s = String(url);
      if (s.includes('/suppliers/bcv-rate')) return { data: { rate: 1070, source: 'BCV' } };
      if (s.includes('/suppliers')) return { data: [{ id: 'sup-1', name: 'Distribuidora Oriente', rif: 'J-12345678-0' }] };
      if (s.includes('/products/scanners')) {
        return {
          data: {
            scanners: [
              { id: 'WIA-HP-01', name: 'HP Smart Tank 580', manufacturer: 'HP', type: 'WIA', status: 'Listo' }
            ]
          }
        };
      }
      return { data: [] };
    });
  });

  it('expone Importar Factura en buildMobileNavSections solo con permiso canImportCatalog', () => {
    expect(MOBILE_MODULE_PERMISSIONS.importer).toBe('canImportCatalog');

    const withPerm = buildMobileNavSections((perm) => perm === 'canImportCatalog' || perm === 'canAccessPOS');
    const itemsWith = withPerm.flatMap((s) => s.items);
    expect(itemsWith.some((i) => i.moduleId === 'importer' && i.label === 'Importar Factura')).toBe(true);

    const withoutPerm = buildMobileNavSections((perm) => perm === 'canAccessPOS');
    const itemsWithout = withoutPerm.flatMap((s) => s.items);
    expect(itemsWithout.some((i) => i.moduleId === 'importer')).toBe(false);
  });

  it('MobileEmbeddedModuleHost monta CatalogImporter completo de escritorio con botón de Escáner de Impresora visible incluso en Android Capacitor nativo', async () => {
    const setActiveModule = vi.fn();
    const prevCapacitor = window.Capacitor;
    const prevElectron = window.electronAPI;
    window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android' };
    window.electronAPI = undefined;

    try {
      render(
        <MemoryRouter>
          <MobileEmbeddedModuleHost
            activeModule="importer"
            setActiveModule={setActiveModule}
            T={MOCK_T}
            isLight={true}
            theme="studio"
            setTheme={vi.fn()}
            user={{ id: 'u1', username: 'mrivero105', role: 'superadmin' }}
            products={[]}
            setProducts={vi.fn()}
            normalizedCategories={['Todos']}
            exchangeRate={1070}
            businessInfo={{ name: 'Bodega Sigfrido' }}
            salesHistory={[]}
            setSalesHistory={vi.fn()}
            pendingSalesCount={0}
            setPendingSalesCount={vi.fn()}
            isSyncingSales={false}
            isOnline={true}
            socketConnected={true}
            syncOfflineSalesQueue={vi.fn()}
            loadSalesHistory={vi.fn()}
            loadProducts={vi.fn()}
            showToast={vi.fn()}
          />
        </MemoryRouter>
      );

      await waitFor(() => {
        expect(screen.getByText(/Importador de Catálogos y Facturas/i)).toBeTruthy();
        expect(screen.getByRole('button', { name: /Historial/i })).toBeTruthy();
      }, { timeout: 8000 });

      // Verificar que el botón "Escanear desde Impresora" está visible incluso con Capacitor.isNativePlatform() === true
      const printerBtn = screen.getByRole('button', { name: /Escanear desde Impresora/i });
      fireEvent.click(printerBtn);

      await waitFor(() => {
        expect(mockApiGet).toHaveBeenCalledWith('/products/scanners', expect.any(Object));
        expect(screen.getByText(/HP Smart Tank 580/i)).toBeTruthy();
      });

      // Verificar que el overlay del modal de impresora tiene z-index inline explícito >= 100000 para nunca quedar debajo del dropzone ni del header móvil
      const dialog = screen.getByRole('dialog');
      expect(Number(dialog.parentElement?.style?.zIndex)).toBeGreaterThanOrEqual(100020);
      expect(screen.getByRole('button', { name: /Iniciar Escaneo/i })).toBeTruthy();

      // Verificar botón Volver al POS
      fireEvent.click(screen.getByRole('button', { name: /Volver al POS/i }));
      expect(setActiveModule).toHaveBeenCalledWith('pos');
    } finally {
      window.Capacitor = prevCapacitor;
      window.electronAPI = prevElectron;
    }
  });
});
