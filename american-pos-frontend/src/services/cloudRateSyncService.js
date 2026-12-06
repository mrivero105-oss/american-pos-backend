/**
 * cloudRateSyncService.js
 * Servicio de sincronización en tiempo real 24/7 de la Tasa de Cambio desde Supabase.
 * Combina WebSocket Phoenix Realtime (notificación instantánea) con polling de respaldo (cada 6s)
 * para garantizar que la tasa se actualice AUTOMÁTICAMENTE al detectarse cualquier cambio en la nube,
 * sin requerir que el usuario pulse ningún botón.
 */

import {
  hasSupabaseConfig,
  getSupabaseRealtimeWsUrl,
  getSupabaseRestUrl,
  getSupabaseHeaders,
  subscribeCloudConfigChange
} from '../config/supabaseConfig';

class CloudRateSyncService {
  constructor() {
    this.ws = null;
    this.pollingTimer = null;
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.lastRate = null;
    this.lastEuroRate = null;
    this.lastBinanceRate = null;
    this.lastUpdatedAt = null;
    this.isChecking = false;
    this.listeners = new Set();
    this.isConnected = false;
    this._initialized = false;
    this._activeWsUrl = '';
    this._unsubCloudConfig = null;
    this._pollFailures = 0;
    this._supportsExtendedColumns = true;
  }

  init() {
    if (this._initialized) return;
    this._initialized = true;

    // 1. Cargar valores iniciales desde localStorage si existen
    if (typeof localStorage !== 'undefined') {
      const cached = localStorage.getItem('pos_exchange_rate') || localStorage.getItem('pos_cached_exchange_rate');
      if (cached) {
        const parsed = parseFloat(cached);
        if (!isNaN(parsed) && parsed > 0) {
          this.lastRate = parsed;
        }
      }
      const cachedEur = parseFloat(localStorage.getItem('pos_euro_rate') || '');
      if (!isNaN(cachedEur) && cachedEur > 0) this.lastEuroRate = cachedEur;
      const cachedBin = parseFloat(localStorage.getItem('pos_binance_rate') || '');
      if (!isNaN(cachedBin) && cachedBin > 0) this.lastBinanceRate = cachedBin;
      const savedDate = localStorage.getItem('pos_rate_updated_at');
      if (savedDate) this.lastUpdatedAt = savedDate;
    }

    // 2. Reaccionar dinámicamente cuando el servidor PC entregue o cambie la nube Supabase propia del comercio
    this._unsubCloudConfig = subscribeCloudConfigChange(() => {
      this.reconfigureTransport();
    });

    // 3. Escuchar cambios de visibilidad / foco de la app (pausa polling en background para ahorrar batería y 4G)
    if (typeof window !== 'undefined') {
      this._onFocus = () => {
        if (hasSupabaseConfig()) this.checkRate();
      };
      this._onOnline = () => {
        if (hasSupabaseConfig()) {
          this._pollFailures = 0;
          this.checkRate();
          this.connectRealtimeWs();
        }
      };
      this._onVisibilityChange = () => {
        if (document.visibilityState === 'hidden') {
          this.stopPolling();
          clearTimeout(this.reconnectTimer);
          return;
        }
        if (document.visibilityState === 'visible' && hasSupabaseConfig()) {
          this._pollFailures = 0;
          this.checkRate();
          if (!this.isConnected) {
            this.connectRealtimeWs();
            this.startPolling();
          }
        }
      };
      window.addEventListener('focus', this._onFocus);
      window.addEventListener('online', this._onOnline);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', this._onVisibilityChange);
      }
    }

    // 4. Iniciar transporte si ya hay configuración Supabase activa para este comercio
    this.reconfigureTransport();
  }

  reconfigureTransport() {
    const targetWsUrl = getSupabaseRealtimeWsUrl();
    if (!targetWsUrl) {
      this.stopPolling();
      clearInterval(this.heartbeatTimer);
      clearTimeout(this.reconnectTimer);
      if (this.ws) {
        try {
          this.ws.onclose = null;
          this.ws.onerror = null;
          this.ws.close();
        } catch { /* WebSocket ya cerrado */ }
        this.ws = null;
      }
      this._activeWsUrl = '';
      if (this.isConnected) {
        this.isConnected = false;
        this.notifyStatus(false);
      }
      return;
    }

    if (this._activeWsUrl && this._activeWsUrl !== targetWsUrl && this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close();
      } catch { /* WebSocket ya cerrado */ }
      this.ws = null;
      this.isConnected = false;
    }

    this._activeWsUrl = targetWsUrl;
    this.checkRate();
    this.connectRealtimeWs();
    this.startPolling();
  }

  connectRealtimeWs() {
    if (typeof WebSocket === 'undefined') return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    try {
      const wsUrl = getSupabaseRealtimeWsUrl();
      if (!wsUrl) return;
      this.ws = new WebSocket(wsUrl);

      this.ws.onopen = () => {
        // Mantener polling activo hasta recibir phx_reply con status === 'ok' del phx_join
        clearTimeout(this.reconnectTimer);
        this._joinRef = 'rate_join_' + Date.now();
        const joinMsg = {
          topic: 'realtime:public:cloud_configuracion',
          event: 'phx_join',
          payload: {
            config: {
              broadcast: { self: false },
              presence: { key: '' },
              postgres_changes: [{ event: '*', schema: 'public', table: 'cloud_configuracion' }]
            }
          },
          ref: this._joinRef
        };
        this.ws.send(JSON.stringify(joinMsg));

        // Phoenix heartbeat cada 25 segundos para mantener la conexión viva
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({
              topic: 'phoenix',
              event: 'heartbeat',
              payload: {},
              ref: 'hb_' + Date.now()
            }));
          }
        }, 25000);
      };

      this.ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data);
          // Confirmar suscripción real de Phoenix Realtime antes de detener el polling HTTP
          if (msg.event === 'phx_reply' && msg.topic === 'realtime:public:cloud_configuracion') {
            if (msg.payload?.status === 'ok') {
              this.isConnected = true;
              this.stopPolling();
              this.notifyStatus(true);
            } else {
              this.isConnected = false;
              this.notifyStatus(false);
              this.startPolling();
            }
            return;
          }
          // Si el mensaje es de postgres_changes sobre cloud_configuracion
          if (msg.event === 'postgres_changes' || (msg.topic && msg.topic.includes('cloud_configuracion') && msg.payload?.data)) {
            const record = msg.payload?.data?.record || msg.payload?.record || msg.payload?.new;
            if (record && record.tasa_cambio) {
              this.applyNewRate(
                Number(record.tasa_cambio),
                record.modo_moneda,
                record.actualizado_el,
                'websocket',
                {
                  euroRate: Number(record.tasa_euro ?? record.euro_rate ?? 0) || null,
                  binanceRate: Number(record.tasa_binance ?? record.binance_rate ?? 0) || null
                }
              );
            } else {
              // Si el formato del payload varía, consultar de inmediato
              this.checkRate();
            }
          }
        } catch (err) {
          console.warn('[CloudRateSync] Mensaje WS no procesable:', err?.message);
        }
      };

      this.ws.onerror = () => {
        this.isConnected = false;
        this.notifyStatus(false);
        this.startPolling();
      };

      this.ws.onclose = () => {
        this.isConnected = false;
        this.notifyStatus(false);
        clearInterval(this.heartbeatTimer);
        this.startPolling();
        // Reintentar en 5 segundos si la app sigue visible
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => {
          if (typeof document === 'undefined' || document.visibilityState === 'visible') {
            this.connectRealtimeWs();
          }
        }, 5000);
      };
    } catch (_err) {
      this.isConnected = false;
      this.startPolling();
    }
  }

  stopPolling() {
    if (this.pollingTimer) {
      clearTimeout(this.pollingTimer);
      this.pollingTimer = null;
    }
  }

  getNextPollDelayMs() {
    const baseMs = 15000;
    const maxMs = 120000;
    const exp = Math.min(3, Math.max(0, this._pollFailures || 0));
    return Math.min(maxMs, baseMs * (2 ** exp));
  }

  startPolling() {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.isConnected) {
      this.stopPolling();
      return;
    }
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      this.stopPolling();
      return;
    }
    this.stopPolling();
    const delayMs = this.getNextPollDelayMs();
    this.pollingTimer = setTimeout(async () => {
      this.pollingTimer = null;
      if (this.ws && this.ws.readyState === WebSocket.OPEN && this.isConnected) {
        return;
      }
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      await this.checkRate();
      this.startPolling();
    }, delayMs);
  }

  destroy() {
    this.stopPolling();
    clearInterval(this.heartbeatTimer);
    clearTimeout(this.reconnectTimer);
    if (typeof this._unsubCloudConfig === 'function') {
      this._unsubCloudConfig();
      this._unsubCloudConfig = null;
    }
    if (typeof window !== 'undefined') {
      if (this._onFocus) window.removeEventListener('focus', this._onFocus);
      if (this._onOnline) window.removeEventListener('online', this._onOnline);
      if (typeof document !== 'undefined' && this._onVisibilityChange) {
        document.removeEventListener('visibilitychange', this._onVisibilityChange);
      }
    }
    this._onFocus = null;
    this._onOnline = null;
    this._onVisibilityChange = null;
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.close();
      } catch { /* WebSocket ya cerrado */ }
      this.ws = null;
    }
    this._activeWsUrl = '';
    this.isConnected = false;
    this._initialized = false;
  }

  async checkRate() {
    if (this.isChecking) return;
    this.isChecking = true;

    try {
      let signal = undefined;
      let timeoutId = null;
      if (typeof AbortController !== 'undefined') {
        const controller = new AbortController();
        timeoutId = setTimeout(() => controller.abort(), 4000);
        signal = controller.signal;
      }

      if (!hasSupabaseConfig()) return;
      const selectCols = this._supportsExtendedColumns
        ? 'tasa_cambio,tasa_euro,tasa_binance,modo_moneda,actualizado_el'
        : 'tasa_cambio,modo_moneda,actualizado_el';
      let res = await fetch(getSupabaseRestUrl(`cloud_configuracion?id=eq.general&select=${selectCols}`), {
        signal,
        headers: getSupabaseHeaders()
      });
      if (!res.ok && res.status === 400 && this._supportsExtendedColumns) {
        // Compatibilidad con tablas Supabase legacy que aún no tienen columnas tasa_euro / tasa_binance
        this._supportsExtendedColumns = false;
        res = await fetch(getSupabaseRestUrl('cloud_configuracion?id=eq.general&select=tasa_cambio,modo_moneda,actualizado_el'), {
          signal,
          headers: getSupabaseHeaders()
        });
      }
      if (timeoutId) clearTimeout(timeoutId);

      if (res.ok) {
        this._pollFailures = 0;
        const rows = await res.json();
        if (Array.isArray(rows) && rows.length > 0 && rows[0].tasa_cambio) {
          const cfg = rows[0];
          this.applyNewRate(Number(cfg.tasa_cambio), cfg.modo_moneda, cfg.actualizado_el, 'http', {
            euroRate: Number(cfg.tasa_euro ?? cfg.euro_rate ?? 0) || null,
            binanceRate: Number(cfg.tasa_binance ?? cfg.binance_rate ?? 0) || null
          });
        }
      } else {
        this._pollFailures = Math.min(5, (this._pollFailures || 0) + 1);
      }
    } catch (_e) {
      this._pollFailures = Math.min(5, (this._pollFailures || 0) + 1);
      // Ignorar errores transitorios de red móvil
    } finally {
      this.isChecking = false;
    }
  }

  applyNewRate(newRate, mode = 'BOTH', updatedAt = null, source = 'http', extraRates = {}) {
    if (!newRate || isNaN(newRate) || newRate <= 0) return;

    const nextEuro = Number(extraRates?.euroRate) > 0 ? Number(extraRates.euroRate) : this.lastEuroRate;
    const nextBinance = Number(extraRates?.binanceRate) > 0 ? Number(extraRates.binanceRate) : this.lastBinanceRate;
    const rateChanged =
      this.lastRate !== newRate ||
      (nextEuro && nextEuro !== this.lastEuroRate) ||
      (nextBinance && nextBinance !== this.lastBinanceRate);
    this.lastRate = newRate;
    if (nextEuro) this.lastEuroRate = nextEuro;
    if (nextBinance) this.lastBinanceRate = nextBinance;
    if (updatedAt) this.lastUpdatedAt = updatedAt;

    // Guardar en almacenamiento local persistente
    try {
      localStorage.setItem('pos_exchange_rate', String(newRate));
      localStorage.setItem('pos_cached_exchange_rate', String(newRate));
      if (this.lastEuroRate) localStorage.setItem('pos_euro_rate', String(this.lastEuroRate));
      if (this.lastBinanceRate) localStorage.setItem('pos_binance_rate', String(this.lastBinanceRate));
      if (mode) localStorage.setItem('pos_currency_mode', mode);
      if (this.lastUpdatedAt) localStorage.setItem('pos_rate_updated_at', this.lastUpdatedAt);
    } catch (err) {
      console.warn('[CloudRateSync] Error guardando tasa en localStorage:', err?.message);
    }

    // Notificar a observadores si hubo cambio
    if (rateChanged) {
      console.log(`[CloudRateSync] ⚡ Tasa de cambio actualizada automáticamente: ${newRate} Bs/$ (origen: ${source})`);
      
      if (typeof window !== 'undefined') {
        const detail = {
          rate: newRate,
          euroRate: this.lastEuroRate,
          binanceRate: this.lastBinanceRate,
          mode: mode || 'BOTH',
          updatedAt: this.lastUpdatedAt,
          source
        };
        window.dispatchEvent(new CustomEvent('pos-exchange-rate-updated', { detail }));
        window.dispatchEvent(new CustomEvent('pos-data-synced'));
      }
    }

    // Notificar a listeners registrados directamente en el servicio
    this.listeners.forEach((fn) => {
      try {
        fn({
          rate: newRate,
          euroRate: this.lastEuroRate,
          binanceRate: this.lastBinanceRate,
          mode,
          updatedAt: this.lastUpdatedAt,
          rateChanged,
          isConnected: this.isConnected
        });
      } catch (err) {
        console.warn('[CloudRateSync] Error en listener de tasa:', err?.message);
      }
    });
  }

  subscribe(listener) {
    this.listeners.add(listener);
    // Notificación inmediata del estado actual
    try {
      listener({
        rate: this.lastRate,
        euroRate: this.lastEuroRate,
        binanceRate: this.lastBinanceRate,
        updatedAt: this.lastUpdatedAt,
        isConnected: this.isConnected,
        rateChanged: false
      });
    } catch (err) {
      console.warn('[CloudRateSync] Error notificando estado inicial:', err?.message);
    }
    return () => this.listeners.delete(listener);
  }

  notifyStatus(connected) {
    this.listeners.forEach((fn) => {
      try {
        fn({ isConnected: connected, rate: this.lastRate, updatedAt: this.lastUpdatedAt });
      } catch (err) {
        console.warn('[CloudRateSync] Error notificando cambio de estado:', err?.message);
      }
    });
  }
}

export const cloudRateSyncService = new CloudRateSyncService();
export default cloudRateSyncService;
