import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { getImageCandidateUrls } from '../../src/utils/imageUtils';
import { getLoginTimeoutMs } from '../../src/services/api';
import { setRuntimeCloudConfig, clearRuntimeCloudConfig } from '../../src/config/supabaseConfig';
import cloudRateSyncService from '../../src/services/cloudRateSyncService';
import secureMobileStorage from '../../src/utils/secureMobileStorage';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

describe('Fase 4 — Autonomía 4G Bidireccional, Supabase v2, Imágenes y Conectividad', () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    secureMobileStorage.clearSession();
    clearRuntimeCloudConfig();
    cloudRateSyncService.destroy();
  });

  afterEach(() => {
    globalThis.WebSocket = originalWebSocket;
    cloudRateSyncService.destroy();
  });

  it('imageUtils codifica rutas Supabase segmento por segmento (preservando subcarpetas) y lee token de secureMobileStorage', () => {
    setRuntimeCloudConfig({
      configured: true,
      supabaseUrl: 'https://demo-shop.supabase.co',
      anonKey: 'anon-test-key',
      branchId: 'principal'
    }, 'http://192.168.1.5:3005', 'fp-1');

    const urls = getImageCandidateUrls('product_images/viveres/harina pan 1kg.jpg');
    const supaUrl = urls.find((u) => u.includes('supabase.co'));
    expect(supaUrl).toBe('https://demo-shop.supabase.co/storage/v1/object/public/product-images/viveres/harina%20pan%201kg.jpg');
    expect(supaUrl).not.toContain('%2F');
  });

  it('getLoginTimeoutMs otorga 3500 ms en LAN (evita falsos offline) y 6000 ms en remoto HTTPS', () => {
    expect(getLoginTimeoutMs('http://192.168.1.10:3005')).toBe(3500);
    expect(getLoginTimeoutMs('https://tienda.tail1234.ts.net')).toBe(6000);
  });

  it('cloudRateSyncService espera phx_reply status=ok antes de marcar isConnected=true y detener polling', () => {
    setRuntimeCloudConfig({
      configured: true,
      supabaseUrl: 'https://demo-shop.supabase.co',
      anonKey: 'anon-test-key'
    }, 'http://192.168.1.5:3005', 'fp-1');

    let wsInstance = null;
    class FakeWebSocket {
      static OPEN = 1;
      static CONNECTING = 0;
      constructor(url) {
        this.url = url;
        this.readyState = FakeWebSocket.OPEN;
        this.sent = [];
        wsInstance = this;
      }
      send(data) {
        this.sent.push(JSON.parse(data));
      }
      close() {}
    }
    globalThis.WebSocket = FakeWebSocket;

    cloudRateSyncService.connectRealtimeWs();
    expect(wsInstance).not.toBeNull();
    wsInstance.onopen();

    // Tras onopen aún no ha llegado phx_reply ok -> debe permanecer desconectado
    expect(cloudRateSyncService.isConnected).toBe(false);
    expect(wsInstance.sent.some((m) => m.event === 'phx_join')).toBe(true);

    // Si el servidor responde error al join -> sigue desconectado
    wsInstance.onmessage({
      data: JSON.stringify({
        topic: 'realtime:public:cloud_configuracion',
        event: 'phx_reply',
        payload: { status: 'error' }
      })
    });
    expect(cloudRateSyncService.isConnected).toBe(false);

    // Al recibir phx_reply status=ok -> confirma Realtime WS
    wsInstance.onmessage({
      data: JSON.stringify({
        topic: 'realtime:public:cloud_configuracion',
        event: 'phx_reply',
        payload: { status: 'ok' }
      })
    });
    expect(cloudRateSyncService.isConnected).toBe(true);
  });

  it('esquema Supabase v2 y pos-cloud-auth garantizan RLS multi-tenant, tabla cloud_telemetria_movil y cero .or() interpolado', () => {
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const rootDir = path.resolve(testDir, '../../..');
    const schemaSql = fs.readFileSync(path.join(rootDir, 'american-pos-backend/migrations/supabase_client_cloud_schema.sql'), 'utf8');
    const edgeFnTs = fs.readFileSync(path.join(rootDir, 'supabase/functions/pos-cloud-auth/index.ts'), 'utf8');

    expect(schemaSql).toContain('CREATE TABLE IF NOT EXISTS public.cloud_telemetria_movil');
    expect(schemaSql).toContain('CREATE TABLE IF NOT EXISTS public.cloud_auth_rate_limits');
    expect(schemaSql).toContain("AND company_id = COALESCE(((select auth.jwt()) -> 'app_metadata' ->> 'pos_company_id'), '')");
    expect(edgeFnTs).not.toContain('.or(`username.ilike.');
    expect(edgeFnTs).toContain("from('cloud_auth_rate_limits')");
  });
});
