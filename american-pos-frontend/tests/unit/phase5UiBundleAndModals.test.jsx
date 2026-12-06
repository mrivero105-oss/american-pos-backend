import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import MobilePOSBottomDock from '../../src/components/mobile/MobilePOSBottomDock';
import MobileSideNav from '../../src/components/mobile/MobileSideNav';
import BaseModal from '../../src/components/BaseModal';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

vi.mock('../../src/utils/haptics', () => ({
  triggerHaptic: vi.fn()
}));

describe('Fase 5 — Ergonomía 360px, Modales Portal, CSS color-mix y Dock RBAC', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('MobilePOSBottomDock nunca duplica Ajustes para cajeros sin permisos y exige doble toque de confirmación en Exacto', () => {
    const onExact = vi.fn();
    render(
      <MobilePOSBottomDock
        isLight={false}
        cart={[{ product: { id: 'p1', name: 'Agua' }, quantity: 1 }]}
        totalItemsCount={1}
        totalUSD={5}
        totalBS={250}
        isDollarCountry={false}
        setIsMobileCartOpen={vi.fn()}
        handleSelectPaymentMethod={vi.fn()}
        setIsCheckoutOpen={vi.fn()}
        onOneTapExactCashSale={onExact}
        isProcessingSale={false}
        activeModule="pos"
        setActiveModule={vi.fn()}
        pendingSalesCount={0}
        setIsScannerOpen={vi.fn()}
        hasPermission={() => false}
      />
    );

    // No deben existir dos botones "Ajustes" en el dock
    const ajustesBtns = screen.queryAllByText('Ajustes');
    expect(ajustesBtns.length).toBeLessThanOrEqual(1);

    // Primer toque en Exacto arma confirmación sin ejecutar la venta accidentalmente
    const exactBtn = screen.getByRole('button', { name: /Exacto/i });
    fireEvent.click(exactBtn);
    expect(onExact).not.toHaveBeenCalled();
    expect(screen.getByText('¿Confirmar?')).toBeInTheDocument();

    // Segundo toque sí ejecuta el cobro exacto
    fireEvent.click(screen.getByRole('button', { name: /¿Confirmar\?/i }));
    expect(onExact).toHaveBeenCalledTimes(1);
  });

  it('MobileSideNav expone Importar Factura, Panel Ejecutivo y Ajustes fuera del acordeón PC y respeta país solo USD', () => {
    localStorage.setItem('pos_country', 'PA');
    const sections = [
      {
        title: 'Operación',
        items: [
          { id: 'pos', moduleId: 'pos', label: 'Venta POS', desc: 'Caja', icon: () => null },
          { id: 'importer', moduleId: 'importer', label: 'Importar Factura', desc: 'Escáner/IA', icon: () => null },
          { id: 'owner-dashboard', moduleId: 'owner-dashboard', label: 'Panel Ejecutivo', desc: 'KPIs', icon: () => null },
          { id: 'settings', moduleId: 'settings', label: 'Ajustes Móvil', desc: 'Terminal', icon: () => null }
        ]
      }
    ];

    render(
      <MobileSideNav
        isOpen={true}
        onClose={vi.fn()}
        socketConnected={true}
        pendingSalesCount={0}
        businessInfo={{ name: 'Comercio Demo' }}
        exchangeRate={60}
        canManageSettings={true}
        user={{ name: 'Ana', username: 'ana' }}
        drawerSearch=""
        setDrawerSearch={vi.fn()}
        filteredNavSections={sections}
        activeModule="pos"
        setActiveModule={vi.fn()}
        posMode="SALE"
        setPosMode={vi.fn()}
        onOpenThermalPrinterSettings={vi.fn()}
        isAudioMuted={false}
        setIsAudioMuted={vi.fn()}
        toggleSoundMute={vi.fn()}
        playScanSound={vi.fn()}
        showToast={vi.fn()}
        theme="studio"
        setTheme={vi.fn()}
        logout={vi.fn()}
      />
    );

    expect(screen.getByText('Importar Factura')).toBeInTheDocument();
    expect(screen.getByText('Panel Ejecutivo')).toBeInTheDocument();
    expect(screen.getByText('Ajustes Móvil')).toBeInTheDocument();
    expect(screen.queryByText(/Bs\.\s*60\.00/)).not.toBeInTheDocument();
  });

  it('BaseModal monta en portal document.body con zIndex inline y cierra al presionar Escape', () => {
    const onClose = vi.fn();
    render(
      <BaseModal isOpen={true} onClose={onClose} zIndex="z-[100025]" ariaLabel="Prueba Modal">
        <div>Contenido Modal Portal</div>
      </BaseModal>
    );

    const dialog = screen.getByRole('dialog', { name: 'Prueba Modal' });
    expect(dialog).toBeInTheDocument();
    expect(dialog.parentElement?.style?.zIndex).toBe('100025');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('vite.mobile.config.js parchea color-mix con espacios y elimina selector substring bg-primary-600 en index.css', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const frontendRoot = path.resolve(testDir, '../..');
    const viteCfg = fs.readFileSync(path.join(frontendRoot, 'vite.mobile.config.js'), 'utf8');
    const indexCss = fs.readFileSync(path.join(frontendRoot, 'src/index.css'), 'utf8');

    expect(viteCfg).toContain('color-mix\\(in lab,\\s*red,\\s*red\\)');
    expect(viteCfg).toContain("sourcemap: 'hidden'");
    expect(viteCfg).toContain('VirtualProductList.jsx');
    expect(indexCss).not.toContain('button[class*="bg-primary-600"]');
    expect(indexCss).toContain('@supports (-webkit-touch-callout: none)');
  });
});
