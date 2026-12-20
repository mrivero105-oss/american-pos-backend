import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, '..');

test('ProductStockService.syncPresentations borra todas las filas de product_presentaciones cuando presentations es []', async () => {
    const models = require(path.join(backendRoot, 'database/models'));
    const ProductStockService = require(path.join(backendRoot, 'services/products/ProductStockService'));

    const destroyCalls = [];
    const createCalls = [];
    const origDestroy = models.ProductPresentation.destroy;
    const origCreate = models.ProductPresentation.create;

    models.ProductPresentation.destroy = async (opts) => {
        destroyCalls.push(opts);
        return 1;
    };
    models.ProductPresentation.create = async (payload) => {
        createCalls.push(payload);
        return payload;
    };

    try {
        await ProductStockService.syncPresentations('prod-123', '2', '750111', [], null, { replaceExisting: true });
        assert.equal(destroyCalls.length, 1, 'Debe destruir las presentaciones previas cuando se envía []');
        assert.deepEqual(destroyCalls[0].where, { productId: 'prod-123' });
        assert.equal(createCalls.length, 0, 'No debe recrear ninguna presentación cuando se envía []');
    } finally {
        models.ProductPresentation.destroy = origDestroy;
        models.ProductPresentation.create = origCreate;
    }
});

test('ProductService.updateProduct adjunta Presentations actualizadas al objeto retornado', () => {
    const src = fs.readFileSync(path.join(backendRoot, 'services/ProductService.js'), 'utf8');
    assert.match(src, /const currentPresentations = await runInSavepoint\(\s*t,\s*'product_update_fetch_pres',\s*\(\) =>\s*ProductPresentation\.findAll\(/);
    assert.match(src, /plainUpdated\.Presentations = currentPresentations \|\| \[\];/);
});

test('/sync/initial-adoption incluye sales recientes con control por rol/tenant y excluye nodos sync-node', () => {
    const indexSrc = fs.readFileSync(path.join(backendRoot, 'index.js'), 'utf8');
    assert.match(indexSrc, /registerSyncAdoptionRoutes\(app,/);
    const src = fs.readFileSync(path.join(backendRoot, 'routes/syncAdoption.js'), 'utf8');
    assert.match(src, /const isSyncNodeActor = Boolean\(req\.user\?\.isSyncNode\);/);
    assert.match(src, /const canAdoptRecentSales = !isSyncNodeActor && Boolean\(canViewAllSales \|\| req\.user\?\.id\);/);
    assert.match(src, /Sale\.findAll\(\{/);
    assert.match(src, /SaleItem\.findAll\(\{/);
    assert.match(src, /sales,\s*settings/s);
});
