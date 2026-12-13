const { sequelize } = require('../database/connection');

let tableEnsuredPromise = null;
const inFlightKeys = new Map(); // compositeKey -> Promise

async function ensureIdempotencyTable() {
    if (!tableEnsuredPromise) {
        tableEnsuredPromise = (async () => {
            const dialect = typeof sequelize.getDialect === 'function' ? sequelize.getDialect() : 'postgres';
            if (dialect === 'postgres') {
                // Bajo rol isaac_app (mínimo privilegio) no existe permiso CREATE TABLE en public:
                // verificar primero si schemaMigrator ya creó la tabla.
                const [regRow] = await sequelize.query(
                    `SELECT to_regclass('public."IdempotencyKeys"') AS reg`,
                    { type: sequelize.QueryTypes.SELECT }
                );
                if (regRow && regRow.reg) {
                    return;
                }
                await sequelize.query(`
                    CREATE TABLE IF NOT EXISTS "IdempotencyKeys" (
                        "companyId" VARCHAR(64) NOT NULL,
                        "idempotencyKey" VARCHAR(160) NOT NULL,
                        "method" VARCHAR(16) NOT NULL,
                        "path" VARCHAR(255) NOT NULL,
                        "statusCode" INTEGER NOT NULL DEFAULT 200,
                        "responseBody" JSONB,
                        "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                        PRIMARY KEY ("companyId", "idempotencyKey")
                    );
                `);
            } else {
                await sequelize.query(`
                    CREATE TABLE IF NOT EXISTS "IdempotencyKeys" (
                        "companyId" VARCHAR(64) NOT NULL,
                        "idempotencyKey" VARCHAR(160) NOT NULL,
                        "method" VARCHAR(16) NOT NULL,
                        "path" VARCHAR(255) NOT NULL,
                        "statusCode" INTEGER NOT NULL DEFAULT 200,
                        "responseBody" TEXT,
                        "createdAt" TEXT NOT NULL,
                        PRIMARY KEY ("companyId", "idempotencyKey")
                    );
                `);
            }
        })().catch((err) => {
            tableEnsuredPromise = null;
            throw err;
        });
    }
    return tableEnsuredPromise;
}

/**
 * Middleware transversal de Idempotency-Key para mutaciones financieras (gastos, caja, devoluciones, cotizaciones).
 * - Si el cliente NO envía Idempotency-Key, deja pasar normalmente (retrocompatible).
 * - Si la envía y ya existe un resultado 2xx previo para (companyId, key), devuelve esa respuesta sin duplicar el registro.
 * - Serializa peticiones duplicadas en vuelo para el mismo key.
 */
function idempotencyMiddleware(req, res, next) {
    const rawKey = req.headers?.['idempotency-key'] || req.headers?.['x-idempotency-key'];
    const key = typeof rawKey === 'string' ? rawKey.trim().slice(0, 160) : '';
    if (!key || key.length < 8) {
        return next();
    }

    const companyId = String(req.user?.companyId || 'default').slice(0, 64);
    const method = String(req.method || 'POST').toUpperCase().slice(0, 16);
    const reqPath = String((req.baseUrl || '') + (req.path || '')).slice(0, 255);
    const compositeKey = `${companyId}::${key}`;

    (async () => {
        try {
            await ensureIdempotencyTable();

            // Si hay una solicitud idéntica en vuelo, esperar su resolución y luego leer BD
            if (inFlightKeys.has(compositeKey)) {
                try {
                    await inFlightKeys.get(compositeKey);
                } catch {
                    // Si la primera falló, permitir reintento
                }
            }

            const existingRows = await sequelize.query(
                `SELECT "method", "path", "statusCode", "responseBody" FROM "IdempotencyKeys" WHERE "companyId" = :companyId AND "idempotencyKey" = :key LIMIT 1`,
                {
                    replacements: { companyId, key },
                    type: sequelize.QueryTypes.SELECT
                }
            );

            if (existingRows && existingRows.length > 0) {
                const row = existingRows[0];
                const storedMethod = String(row.method || '').toUpperCase();
                const storedPath = String(row.path || '');
                if ((storedMethod && storedMethod !== method) || (storedPath && storedPath !== reqPath)) {
                    return res.status(409).json({
                        error: 'idempotency_key_conflict',
                        message: 'La clave de idempotencia ya fue utilizada en otra operación distinta.'
                    });
                }
                let body = row.responseBody;
                if (typeof body === 'string') {
                    try { body = JSON.parse(body); } catch { /* texto plano */ }
                }
                res.setHeader('X-Idempotency-Replayed', 'true');
                return res.status(Number(row.statusCode) || 200).json(body);
            }

            let resolveFlight;
            const flightPromise = new Promise((resolve) => { resolveFlight = resolve; });
            inFlightKeys.set(compositeKey, flightPromise);

            let finalized = false;
            let savingIdempotency = false;
            const finalizeFlight = () => {
                if (finalized) return;
                finalized = true;
                inFlightKeys.delete(compositeKey);
                resolveFlight();
            };

            const originalJson = res.json.bind(res);
            res.json = (body) => {
                const status = Number(res.statusCode) || 200;
                if (status >= 200 && status < 300) {
                    savingIdempotency = true;
                    const serialized = JSON.stringify(body ?? {});
                    const dialect = typeof sequelize.getDialect === 'function' ? sequelize.getDialect() : 'postgres';
                    const sql = dialect === 'postgres'
                        ? `INSERT INTO "IdempotencyKeys" ("companyId", "idempotencyKey", "method", "path", "statusCode", "responseBody", "createdAt")
                           VALUES (:companyId, :key, :method, :reqPath, :status, CAST(:body AS JSONB), NOW())
                           ON CONFLICT ("companyId", "idempotencyKey") DO NOTHING`
                        : `INSERT OR IGNORE INTO "IdempotencyKeys" ("companyId", "idempotencyKey", "method", "path", "statusCode", "responseBody", "createdAt")
                           VALUES (:companyId, :key, :method, :reqPath, :status, :body, :createdAt)`;
                    sequelize.query(sql, {
                        replacements: {
                            companyId,
                            key,
                            method,
                            reqPath,
                            status,
                            body: serialized,
                            createdAt: new Date().toISOString()
                        }
                    }).catch((saveErr) => {
                        console.warn('[Idempotency] Aviso persistiendo clave idempotente:', saveErr?.message || saveErr);
                    }).finally(finalizeFlight);
                } else {
                    finalizeFlight();
                }
                return originalJson(body);
            };

            res.on('finish', () => {
                if (!savingIdempotency) finalizeFlight();
            });
            res.on('close', () => {
                if (!savingIdempotency) finalizeFlight();
            });
            return next();
        } catch (err) {
            console.warn('[Idempotency] Fallback pass-through por error verificando tabla:', err?.message || err);
            return next();
        }
    })();
}

module.exports = {
    idempotencyMiddleware,
    ensureIdempotencyTable
};
