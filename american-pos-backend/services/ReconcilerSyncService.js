const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ReconcilerBridge = require('../utils/reconcilerBridge');
const precision = require('../utils/precision');
const { BASE_PATH } = require('../config/paths');

const OUTBOX_FILE = path.join(BASE_PATH, 'reconciler_outbox.json');
const MAX_OUTBOX_ITEMS = 300;
const OUTBOX_LOCK_TIMEOUT_MS = 3000;

function round2(value) {
    return precision.round(value, 2);
}

function mapPaymentToReconciler(payment, defaultBankCode = '0102') {
    const method = String(payment?.method || '').trim().toLowerCase();
    const reference = String(payment?.reference || '').trim();
    const amount = round2(payment?.amount || 0);
    if (!reference || amount <= 0) return null;

    if (method === 'pago_movil' || method.includes('movil')) {
        return {
            channel: 'PAGO_MOVIL_P2C',
            bankCode: String(payment?.bankCode || defaultBankCode || '0102').trim() || '0102',
            reference,
            currency: 'VES',
            amount,
            payerPhone: payment?.payerPhone || undefined,
            payerId: payment?.payerId || undefined
        };
    }

    if (method === 'zelle') {
        return {
            channel: 'ZELLE',
            bankCode: 'ZELL',
            reference,
            currency: 'USD',
            amount
        };
    }

    if (method === 'binance_usdt' || String(payment?.currency || '').toUpperCase() === 'USDT') {
        return {
            channel: 'BINANCE_USDT',
            bankCode: 'NONE',
            reference,
            currency: 'USDT',
            amount
        };
    }

    return null;
}

class ReconcilerSyncService {
    constructor() {
        this.timer = null;
        this.io = null;
        this.busy = false;
        this.defaultCompanyId = '2';
    }

    getConfig() {
        const baseUrl = String(process.env.RECONCILER_URL || '').trim();
        const apiKey = String(process.env.RECONCILER_API_KEY || '').trim();
        const webhookSecret = String(process.env.RECONCILER_WEBHOOK_SECRET || '').trim();
        const defaultBankCode = String(process.env.RECONCILER_DEFAULT_BANK_CODE || '0102').trim() || '0102';
        return {
            enabled: Boolean(baseUrl && apiKey),
            baseUrl,
            apiKey,
            webhookSecret,
            defaultBankCode
        };
    }

    createBridge({ companyId = null } = {}) {
        const cfg = this.getConfig();
        if (!cfg.enabled) return null;
        return new ReconcilerBridge({
            baseUrl: cfg.baseUrl,
            apiKey: cfg.apiKey,
            webhookSecret: cfg.webhookSecret,
            companyId
        });
    }

    _jobKey(job) {
        return `${String(job?.companyId || this.defaultCompanyId || '2')}::${String(job?.externalOrderId || '')}`;
    }

    _readOutbox() {
        try {
            if (!fs.existsSync(OUTBOX_FILE)) return [];
            const content = fs.readFileSync(OUTBOX_FILE, 'utf8');
            if (!content.trim()) return [];
            const raw = JSON.parse(content);
            if (!Array.isArray(raw)) {
                throw new Error('Estructura de cola invalida (no es un arreglo).');
            }
            return raw;
        } catch (err) {
            try {
                if (fs.existsSync(OUTBOX_FILE)) {
                    const corruptPath = `${OUTBOX_FILE}.corrupt.${Date.now()}`;
                    fs.renameSync(OUTBOX_FILE, corruptPath);
                    console.error(`[ReconcilerSync] Outbox corrupto respaldado en ${corruptPath}:`, err.message);
                }
            } catch (renameErr) {
                console.error('[ReconcilerSync] Error respaldando outbox corrupto:', renameErr.message);
            }
            return [];
        }
    }

    _writeOutbox(items) {
        const trimmed = items.length > MAX_OUTBOX_ITEMS ? items.slice(-MAX_OUTBOX_ITEMS) : items;
        const dir = path.dirname(OUTBOX_FILE);
        const tmpFile = `${OUTBOX_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
        try {
            fs.mkdirSync(dir, { recursive: true });
            const fd = fs.openSync(tmpFile, 'w', 0o600);
            try {
                fs.writeFileSync(fd, JSON.stringify(trimmed, null, 2), 'utf8');
                fs.fsyncSync(fd);
            } finally {
                fs.closeSync(fd);
            }
            fs.renameSync(tmpFile, OUTBOX_FILE);
        } catch (err) {
            try {
                if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
            } catch (_) { /* noop cleanup */ }
            console.warn('[ReconcilerSync] No se pudo guardar cola local atomicamente:', err.message);
        }
    }

    _enqueue(job) {
        const items = this._readOutbox();
        const key = this._jobKey(job);
        if (items.some((x) => this._jobKey(x) === key)) return;
        items.push({ ...job, attempts: 0, createdAt: new Date().toISOString() });
        this._writeOutbox(items);
    }

    notifySaleCommitted({ saleRecord, settledPayments = [], exchangeRate = 0, companyId = '2', io = null }) {
        const cfg = this.getConfig();
        if (!cfg.enabled || !saleRecord?.id) return false;

        const mappedPayments = (Array.isArray(settledPayments) ? settledPayments : [])
            .map((p) => mapPaymentToReconciler(p, cfg.defaultBankCode))
            .filter(Boolean);

        if (mappedPayments.length === 0) return false;

        const bcvRate = Number(exchangeRate || saleRecord.exchangeRate || 0);
        const total = Number(saleRecord.total || 0);
        const igtfAmount = Number(saleRecord.igtfAmount || 0);
        const expectedAmountUsd = round2(Math.max(0.01, total - Math.max(0, igtfAmount)));

        if (!Number.isFinite(bcvRate) || bcvRate <= 0) {
            console.warn(`[ReconcilerSync] Venta ${saleRecord.id} omitida: tasa BCV invalida (${bcvRate})`);
            return false;
        }

        const job = {
            externalOrderId: String(saleRecord.id),
            companyId: String(companyId || saleRecord.companyId || '2'),
            expectedAmountUsd,
            bcvRate,
            igtfEnabled: igtfAmount > 0,
            txDate: String(saleRecord.date || new Date().toISOString()).slice(0, 10),
            metadata: {
                documentNumber: saleRecord.documentNumber || null,
                registerId: saleRecord.registerId || null,
                cashierName: saleRecord.cashierName || null
            },
            payments: mappedPayments
        };

        this._enqueue(job);
        if (io) this.io = io;
        this.defaultCompanyId = job.companyId;

        setImmediate(() => {
            this.tick().catch((err) => {
                console.warn('[ReconcilerSync] Error procesando venta:', err.message);
            });
        });
        return true;
    }

    async _emitReconciledEvent(payload) {
        try {
            const targetCompany = String(payload?.companyId || this.defaultCompanyId || '2');
            if (this.io && typeof this.io.to === 'function') {
                this.io.to(targetCompany).emit('payment_reconciled', payload);
            }
            if (payload?.skipAuditLog) return;
            const { AuditLog, Sale } = require('../database/models');
            const { generateRobustId } = require('../utils/helpers');
            let auditUserId = payload?.userId ? String(payload.userId) : null;
            if (!auditUserId && payload?.externalOrderId) {
                const { Op } = require('sequelize');
                const companyFilter = (targetCompany === '2' || targetCompany === 'default')
                    ? { [Op.or]: ['2', 'default', null] }
                    : targetCompany;
                const sale = await Sale.findOne({
                    where: {
                        id: String(payload.externalOrderId),
                        companyId: companyFilter
                    },
                    attributes: ['userId', 'companyId']
                });
                if (sale?.userId) auditUserId = String(sale.userId);
            }
            if (!auditUserId) return;
            await AuditLog.create({
                id: generateRobustId(),
                userId: auditUserId,
                companyId: targetCompany,
                action: 'PAYMENT_RECONCILED',
                description: `Conciliador: orden ${payload?.externalOrderId || 'N/A'} -> ${payload?.status || payload?.eventType || 'EVENT'}`,
                entityId: String(payload?.externalOrderId || ''),
                newValue: JSON.stringify(payload || {}),
                timestamp: new Date().toISOString()
            });

            const waTo = String(process.env.RECONCILER_WHATSAPP_TO || '').trim();
            if (waTo && payload?.status === 'CONCILIADO') {
                try {
                    const WhatsappBotService = require('./WhatsappBotService');
                    const ves = Number(payload?.summary?.paidVes || 0);
                    const msg = ves > 0
                        ? `Pago Móvil CONCILIADO\nOrden: ${String(payload.externalOrderId || '').slice(0, 8).toUpperCase()}\nMonto: Bs. ${ves.toFixed(2)}`
                        : `Pago CONCILIADO\nOrden: ${String(payload.externalOrderId || '').slice(0, 8).toUpperCase()}`;
                    WhatsappBotService.sendDirectMessage(waTo, msg).catch(() => {});
                } catch (_) {}
            }
        } catch (err) {
            console.warn('[ReconcilerSync] Aviso emitiendo evento conciliado:', err.message);
        }
    }

    async flushOutbox(bridge) {
        const snapshot = this._readOutbox();
        if (snapshot.length === 0) return 0;

        const completedKeys = new Set();
        const failedUpdates = new Map();
        let processed = 0;

        for (const job of snapshot) {
            const key = this._jobKey(job);
            const companyId = String(job.companyId || this.defaultCompanyId || '2');
            try {
                await bridge.createOrder({
                    externalOrderId: job.externalOrderId,
                    companyId,
                    expectedAmountUsd: job.expectedAmountUsd,
                    bcvRate: job.bcvRate,
                    igtfEnabled: Boolean(job.igtfEnabled),
                    metadata: { ...(job.metadata || {}), companyId }
                });

                for (const p of job.payments || []) {
                    const idempKey = `pos-${companyId}-${job.externalOrderId}-${p.channel}-${p.bankCode}-${p.reference}`;
                    const res = await bridge.reportPayment(
                        {
                            externalOrderId: job.externalOrderId,
                            channel: p.channel,
                            bankCode: p.bankCode,
                            reference: p.reference,
                            currency: p.currency,
                            amount: p.amount,
                            payerPhone: p.payerPhone,
                            payerId: p.payerId,
                            txDate: job.txDate
                        },
                        idempKey,
                        { companyId }
                    );

                    const status = res?.data?.summary?.orderStatus || res?.data?.order?.status;
                    if (status === 'CONCILIADO' && res.statusCode === 200) {
                        await this._emitReconciledEvent({
                            eventType: 'payment.order_reconciled',
                            externalOrderId: job.externalOrderId,
                            companyId,
                            status,
                            summary: res.data.summary,
                            occurredAt: new Date().toISOString()
                        });
                    }
                }
                completedKeys.add(key);
                processed++;
            } catch (err) {
                const nextAttempts = (Number(job.attempts) || 0) + 1;
                if (nextAttempts < 20) {
                    failedUpdates.set(key, {
                        attempts: nextAttempts,
                        lastError: String(err.message).slice(0, 200)
                    });
                } else {
                    completedKeys.add(key);
                    console.warn(`[ReconcilerSync] Descartada venta ${job.externalOrderId} (${companyId}) tras ${nextAttempts} intentos: ${err.message}`);
                }
            }
        }

        // Fusionar sobre el contenido ACTUAL del disco para evitar lost-updates de ventas encoladas durante los await HTTP
        const current = this._readOutbox();
        const merged = [];
        for (const entry of current) {
            const k = this._jobKey(entry);
            if (completedKeys.has(k)) continue;
            if (failedUpdates.has(k)) {
                merged.push({ ...entry, ...failedUpdates.get(k) });
            } else {
                merged.push(entry);
            }
        }
        this._writeOutbox(merged);
        return processed;
    }

    async tick() {
        if (this.busy) return;
        const bridge = this.createBridge();
        if (!bridge) return;

        this.busy = true;
        try {
            await this.flushOutbox(bridge);
            await bridge.pullAndAckEvents(async (evtPayload) => {
                await this._emitReconciledEvent(evtPayload);
            });
        } catch (err) {
            console.warn('[ReconcilerSync] Aviso en ciclo pull/push:', err.message);
        } finally {
            this.busy = false;
        }
    }

    start(io, intervalMs = 10000) {
        const cfg = this.getConfig();
        if (!cfg.enabled) {
            return false;
        }
        this.io = io || this.io;
        if (this.timer) return true;

        this.timer = setInterval(() => {
            this.tick().catch(() => {});
        }, intervalMs);
        if (typeof this.timer.unref === 'function') {
            this.timer.unref();
        }
        console.log(`✅ [ReconcilerSync] Conectado a ${cfg.baseUrl} (pull cada ${intervalMs}ms, banco ${cfg.defaultBankCode}).`);
        setImmediate(() => this.tick().catch(() => {}));
        return true;
    }

    stop() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
    }
}

module.exports = new ReconcilerSyncService();
module.exports.mapPaymentToReconciler = mapPaymentToReconciler;
