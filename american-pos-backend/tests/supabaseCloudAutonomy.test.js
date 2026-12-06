const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const bcrypt = require('bcryptjs');

process.env.ISAAC_TEST_ISOLATED = '1';
process.env.USER_DATA_PATH = process.env.USER_DATA_PATH || fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-cloud-test-'));
process.env.DB_NAME_FORCE = process.env.DB_NAME_FORCE || 'americanpos_test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_cloud_autonomy_2026_safe';
process.env.SYNC_SECRET_KEY = process.env.SYNC_SECRET_KEY || 'test_sync_secret_cloud_autonomy_2026_safe';
const SupabaseSyncService = require('../services/SupabaseSyncService');

test('SupabaseSyncService mapea entidad users a cloud_usuarios', () => {
  assert.equal(SupabaseSyncService._getCloudTable('users'), 'cloud_usuarios');
  assert.equal(SupabaseSyncService._getCloudTable('usuarios'), 'cloud_usuarios');
});

test('_buildUserCloudPayload nunca expone contraseñas ni PINs en texto plano y normaliza company_id', async () => {
  const bcryptPass = await bcrypt.hash('MiClaveFuerte#1', 4);
  const payload = await SupabaseSyncService._buildUserCloudPayload({
    id: 'user-test-1',
    companyId: 'default',
    username: 'MRivero105',
    email: 'MRivero105@gmail.com',
    name: 'Manuel Rivero',
    role: 'superadmin',
    status: 'active',
    password: bcryptPass,
    supervisorPin: '12345',
    permissions: '{"canViewCosts":true}'
  });

  assert.equal(payload.id, 'user-test-1');
  assert.equal(payload.company_id, '2');
  assert.equal(payload.username, 'mrivero105');
  assert.equal(payload.email, 'mrivero105@gmail.com');
  assert.equal(payload.password_hash, bcryptPass);
  assert.ok(payload.supervisor_pin_hash.startsWith('$2'));
  assert.notEqual(payload.supervisor_pin_hash, '12345');
  assert.deepEqual(payload.permissions, { canViewCosts: true });
});

test('_buildProductCloudPayload soporta modo extendido v2 y fallback base v1', () => {
  const sample = {
    id: 'prod-10',
    companyId: '2',
    name: 'Harina PAN 1kg',
    barcode: '7591001',
    category: 'Víveres',
    price: 1.35,
    priceBs: 70.2,
    stockQuantity: 45,
    unitsPerBulk: 20,
    bulkPrice: 25.5,
    taxStatus: 'exento',
    isSoldByWeight: false
  };

  const ext = SupabaseSyncService._buildProductCloudPayload(sample, true);
  assert.equal(ext.id, 'prod-10');
  assert.equal(ext.unidades_bulto, 20);
  assert.equal(ext.precio_bulto, 25.5);
  assert.equal(ext.impuesto_tipo, 'exento');

  const base = SupabaseSyncService._buildProductCloudPayload(ext, false);
  assert.equal(base.id, 'prod-10');
  assert.equal(base.precio_venta, 1.35);
  assert.equal(base.stock_actual, 45);
  assert.equal(base.unidades_bulto, undefined);
});
