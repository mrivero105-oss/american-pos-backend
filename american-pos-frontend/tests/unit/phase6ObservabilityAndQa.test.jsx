import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Capacitor } from '@capacitor/core';

vi.mock('../../src/services/api', () => {
  const apiMock = {
    defaults: { baseURL: 'http://192.168.1.50:3005' },
    post: vi.fn()
  };
  return {
    default: apiMock,
    doesServerSupportTelemetry: vi.fn(() => true),
    getBaseUrl: vi.fn(() => 'http://192.168.1.50:3005'),
    PosNativeHardware: {
      peekNativeCrashReports: vi.fn(),
      ackNativeCrashReports: vi.fn(),
      consumeNativeCrashReports: vi.fn(),
      checkDeviceSecurity: vi.fn(),
      getDistributionInfo: vi.fn(),
      addListener: vi.fn()
    }
  };
});

vi.mock('../../src/services/cloudAuthAndDataService', () => ({
  isCloudOnlyMode: vi.fn(() => false),
  pushMobileTelemetryToCloud: vi.fn()
}));

import api, { doesServerSupportTelemetry, PosNativeHardware } from '../../src/services/api';
import { isCloudOnlyMode, pushMobileTelemetryToCloud } from '../../src/services/cloudAuthAndDataService';
import {
  reportMobileTelemetryEvents,
  flushPendingTelemetryAndNativeCrashes
} from '../../src/services/fleetTelemetryService';
import ErrorBoundary from '../../src/components/ErrorBoundary';

function ExplodingModule({ shouldThrow }) {
  if (shouldThrow) {
    throw new Error('Crash simulado en inventario móvil');
  }
  return <div>Módulo recuperado OK</div>;
}

describe('Fase 6 — Observabilidad Propia PC+Supabase (peek/ack sin pérdida) y ErrorBoundary', () => {
  let consoleErrorSpy;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.clearAllMocks();
    doesServerSupportTelemetry.mockReturnValue(true);
    isCloudOnlyMode.mockReturnValue(false);
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it('persiste los eventos en cola local antes de comprobar red y NO pierde datos si fallan PC y Supabase', async () => {
    doesServerSupportTelemetry.mockReturnValue(false);
    pushMobileTelemetryToCloud.mockResolvedValueOnce({ ok: false, skipped: true });

    const delivered = await reportMobileTelemetryEvents([{
      eventType: 'js_error',
      severity: 'error',
      payload: { message: 'Fallo offline con email cajero@empresa.com', token: 'secreto-123' }
    }]);

    expect(delivered).toBe(false);
    const queued = JSON.parse(localStorage.getItem('isaac_pos_telemetry_queue_v1') || '[]');
    expect(queued).toHaveLength(1);
    expect(queued[0].payload.message).toContain('[REDACTED_EMAIL]');
    expect(queued[0].payload.token).toBe('[REDACTED]');
  });

  it('en modo 4G sin PC envía telemetría directamente a Supabase cloud_telemetria_movil y vacía la cola al confirmar', async () => {
    isCloudOnlyMode.mockReturnValue(true);
    pushMobileTelemetryToCloud.mockResolvedValueOnce({ ok: true, status: 201 });

    const delivered = await reportMobileTelemetryEvents([{
      id: 'evt-4g-1',
      eventType: 'crash',
      severity: 'fatal',
      payload: { message: 'RenderProcessGone en ruta 4G' }
    }]);

    expect(delivered).toBe(true);
    expect(api.post).not.toHaveBeenCalled();
    expect(pushMobileTelemetryToCloud).toHaveBeenCalledTimes(1);
    expect(pushMobileTelemetryToCloud.mock.calls[0][0][0].id).toBe('evt-4g-1');
    expect(JSON.parse(localStorage.getItem('isaac_pos_telemetry_queue_v1') || '[]')).toEqual([]);
  });

  it('flushPendingTelemetryAndNativeCrashes usa peek+ack y SOLO borra reportes nativos tras entrega confirmada', async () => {
    const nativeSpy = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    PosNativeHardware.peekNativeCrashReports.mockResolvedValue({
      reports: [
        { id: 'native-uuid-1', type: 'CRASH', message: 'NullPointerException', stack: 'at Main', model: 'Redmi', sdkInt: 34, timestamp: 1700000000000 },
        { id: 'native-uuid-2', type: 'ANR', message: 'Input dispatching timed out', stack: 'at UI', model: 'Redmi', sdkInt: 34, timestamp: 1700000001000 }
      ]
    });
    PosNativeHardware.ackNativeCrashReports.mockResolvedValue({ acknowledged: 2, remaining: 0 });

    try {
      // 1) Sin LAN ni nube: peek lee, entrega falla, ack NO se llama (cero pérdida)
      api.post.mockRejectedValueOnce(new Error('LAN timeout'));
      pushMobileTelemetryToCloud.mockResolvedValueOnce({ ok: false, skipped: true });

      const firstAttempt = await flushPendingTelemetryAndNativeCrashes();
      expect(firstAttempt).toBe(false);
      expect(PosNativeHardware.peekNativeCrashReports).toHaveBeenCalledTimes(1);
      expect(PosNativeHardware.ackNativeCrashReports).not.toHaveBeenCalled();

      // 2) Vuelve 4G con Supabase: peek lee de nuevo, entrega a cloud_telemetria_movil OK, y ahora SÍ confirma ack con los 2 IDs
      api.post.mockRejectedValueOnce(new Error('LAN still unreachable'));
      pushMobileTelemetryToCloud.mockResolvedValueOnce({ ok: true, status: 201 });

      const secondAttempt = await flushPendingTelemetryAndNativeCrashes();
      expect(secondAttempt).toBe(true);
      expect(PosNativeHardware.ackNativeCrashReports).toHaveBeenCalledWith({
        ids: ['native-uuid-1', 'native-uuid-2']
      });
    } finally {
      nativeSpy.mockRestore();
    }
  });

  it('ErrorBoundary reporta el fallo a telemetría propia y se recupera automáticamente al cambiar resetKey', async () => {
    api.post.mockResolvedValueOnce({ data: { ok: true } });

    const { rerender } = render(
      <ErrorBoundary inline resetKey="inventory" moduleName="inventory">
        <ExplodingModule shouldThrow={true} />
      </ErrorBoundary>
    );

    expect(screen.getByText(/Algo no salió bien en este módulo/i)).toBeTruthy();
    expect(api.post).toHaveBeenCalledWith(
      '/telemetry/mobile-events',
      expect.objectContaining({
        events: expect.arrayContaining([
          expect.objectContaining({
            eventType: 'react_error_boundary',
            payload: expect.objectContaining({
              moduleName: 'inventory',
              message: 'Crash simulado en inventario móvil'
            })
          })
        ])
      }),
      expect.any(Object)
    );

    rerender(
      <ErrorBoundary inline resetKey="cash" moduleName="cash">
        <ExplodingModule shouldThrow={false} />
      </ErrorBoundary>
    );

    expect(screen.getByText('Módulo recuperado OK')).toBeTruthy();
  });
});
