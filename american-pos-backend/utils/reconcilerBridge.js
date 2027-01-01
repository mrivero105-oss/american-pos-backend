const crypto = require('crypto');

const DEFAULT_TIMEOUT_MS = 10000;

class ReconcilerBridge {
  constructor({ baseUrl, apiKey, webhookSecret, timeoutMs = DEFAULT_TIMEOUT_MS, companyId = null }) {
    this.baseUrl = String(baseUrl || '').replace(/\/$/, '');
    this.apiKey = apiKey;
    this.webhookSecret = webhookSecret;
    this.timeoutMs = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
      ? Number(timeoutMs)
      : DEFAULT_TIMEOUT_MS;
    this.companyId = companyId ? String(companyId) : null;
  }

  _buildHeaders({ idempotencyKey, companyId, acceptCsv = false } = {}) {
    const headers = {
      'X-API-Key': this.apiKey
    };
    if (!acceptCsv) {
      headers['Content-Type'] = 'application/json';
    }
    if (idempotencyKey) {
      headers['Idempotency-Key'] = idempotencyKey;
    }
    const effectiveCompanyId = companyId || this.companyId;
    if (effectiveCompanyId) {
      headers['X-Company-Id'] = String(effectiveCompanyId);
    }
    return headers;
  }

  async _fetchWithTimeout(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      return await fetch(url, {
        ...options,
        redirect: 'error',
        signal: controller.signal
      });
    } catch (err) {
      if (err?.name === 'AbortError') {
        const timeoutErr = new Error(`Tiempo de espera agotado (${this.timeoutMs}ms) consultando el conciliador.`);
        timeoutErr.code = 'RECONCILER_TIMEOUT';
        throw timeoutErr;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  async request(path, { method = 'GET', body, idempotencyKey, companyId } = {}) {
    const headers = this._buildHeaders({ idempotencyKey, companyId });

    const res = await this._fetchWithTimeout(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok && res.status !== 409) {
      const err = new Error(data.error || `Error en conciliador HTTP ${res.status}`);
      err.statusCode = res.status;
      throw err;
    }
    return { statusCode: res.status, data };
  }

  createOrder({ externalOrderId, expectedAmountUsd, bcvRate, igtfEnabled = false, metadata = {}, companyId }) {
    return this.request('/api/v1/orders', {
      method: 'POST',
      companyId,
      body: { externalOrderId, expectedAmountUsd, bcvRate, igtfEnabled, metadata }
    });
  }

  reportPayment(payload, idempotencyKey, { companyId } = {}) {
    return this.request('/api/v1/payments/report', {
      method: 'POST',
      companyId,
      body: payload,
      idempotencyKey
    });
  }

  chargeC2P(payload, idempotencyKey, { companyId } = {}) {
    return this.request('/api/v1/payments/c2p', {
      method: 'POST',
      companyId,
      body: payload,
      idempotencyKey
    });
  }

  getOrderStatus(externalOrderId, { companyId } = {}) {
    return this.request(`/api/v1/orders/${encodeURIComponent(externalOrderId)}`, { companyId });
  }

  getUnmatched({ q, from, to, companyId } = {}) {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    const qs = params.toString();
    return this.request(qs ? `/api/v1/payments/unmatched?${qs}` : '/api/v1/payments/unmatched', { companyId });
  }

  getDailyReport(date, { companyId } = {}) {
    const qs = date ? `?date=${encodeURIComponent(date)}` : '';
    return this.request(`/api/v1/reports/daily-reconciliation${qs}`, { companyId });
  }

  getRangeSummary({ from, to, companyId } = {}) {
    const params = new URLSearchParams();
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    const qs = params.toString();
    return this.request(qs ? `/api/v1/reports/range-summary?${qs}` : '/api/v1/reports/range-summary', { companyId });
  }

  linkPaymentToOrder(txId, { externalOrderId, notes, companyId } = {}) {
    return this.request(`/api/v1/payments/${encodeURIComponent(txId)}/link`, {
      method: 'POST',
      companyId,
      body: { externalOrderId, notes }
    });
  }

  async getDailyCsv(date, { companyId } = {}) {
    const qs = date ? `?date=${encodeURIComponent(date)}` : '';
    const res = await this._fetchWithTimeout(`${this.baseUrl}/api/v1/reports/daily-reconciliation.csv${qs}`, {
      method: 'GET',
      headers: this._buildHeaders({ companyId, acceptCsv: true })
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      const err = new Error(errData.error || `Error en conciliador HTTP ${res.status}`);
      err.statusCode = res.status;
      throw err;
    }
    return {
      filename: res.headers.get('content-disposition')?.match(/filename="?([^"]+)"?/i)?.[1] || `cuadre-bdv-${date || 'hoy'}.csv`,
      csv: await res.text()
    };
  }

  verifyIncomingWebhook({ timestamp, signature, rawBody, maxAgeSeconds = 300 }) {
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || !signature || !this.webhookSecret) return false;
    if (Math.abs(Math.floor(Date.now() / 1000) - ts) > maxAgeSeconds) return false;

    const expected = crypto
      .createHmac('sha256', this.webhookSecret)
      .update(`${ts}.${rawBody}`, 'utf8')
      .digest('hex');

    const bufA = Buffer.from(expected, 'utf8');
    const bufB = Buffer.from(String(signature).trim().toLowerCase(), 'utf8');
    return bufA.length > 0 && bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
  }

  expressWebhookHandler(onEvent) {
    return async (req, res) => {
      const ok = this.verifyIncomingWebhook({
        timestamp: req.header('X-Reconciler-Timestamp'),
        signature: req.header('X-Reconciler-Signature'),
        rawBody: req.rawBody || JSON.stringify(req.body || {})
      });
      if (!ok) {
        return res.status(401).json({ error: 'Firma invalida' });
      }
      await onEvent(req.body);
      res.json({ ok: true });
    };
  }

  async pullAndAckEvents(onEvent) {
    const { data } = await this.request('/api/v1/sync/pending');
    const events = data.events || [];
    const ackIds = [];

    for (const evt of events) {
      await onEvent(evt.payload);
      ackIds.push(evt.id);
    }

    if (ackIds.length > 0) {
      await this.request('/api/v1/sync/ack', {
        method: 'POST',
        body: { eventIds: ackIds }
      });
    }
    return ackIds.length;
  }
}

module.exports = ReconcilerBridge;
