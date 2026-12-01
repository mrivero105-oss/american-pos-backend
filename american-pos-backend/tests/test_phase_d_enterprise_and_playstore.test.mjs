import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const isolatedUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-pos-phase-d-'));
process.env.NODE_ENV = 'test';
process.env.ISAAC_TEST_ISOLATED = '1';
process.env.DB_NAME_FORCE = process.env.DB_NAME_FORCE || 'americanpos_test';
process.env.DISABLE_BACKGROUND_WORKERS = 'true';
process.env.USER_DATA_PATH = isolatedUserDataDir;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase-d-jwt-' + crypto.randomBytes(24).toString('hex');
process.env.LEGACY_HMAC_SECRET = process.env.LEGACY_HMAC_SECRET || 'phase-d-hmac-' + crypto.randomBytes(24).toString('hex');
process.env.SYNC_SECRET_KEY = process.env.SYNC_SECRET_KEY || 'phase-d-sync-' + crypto.randomBytes(24).toString('hex');
process.env.BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY || 'phase-d-backup-' + crypto.randomBytes(24).toString('hex');
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET || 'phase-d-audit-' + crypto.randomBytes(24).toString('hex');
process.env.OWNER_SECRET_KEY = process.env.OWNER_SECRET_KEY || 'phase-d-owner-' + crypto.randomBytes(16).toString('hex');
process.env.LAN_CLUSTER_SECRET = process.env.LAN_CLUSTER_SECRET || 'phase-d-lan-' + crypto.randomBytes(24).toString('hex');

const { publicKey: rsaPub, privateKey: rsaPriv } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
process.env.LICENSE_PUBLIC_KEY_PEM = rsaPub;
process.env.LICENSE_PRIVATE_KEY_PEM = rsaPriv;

const bcrypt = require('bcryptjs');
const DbConfigManager = require('../config/dbConfigManager');
const { startServer } = require('../index');
const licenseUtils = require('../utils/licenseUtils');
const { clearLicenseCache } = require('../middleware/licenseMiddleware');
const { runWithTenantContext } = require('../database/tenantContext');

async function httpReq(baseUrl, method, urlPath, { token = null, headers = {}, body = undefined } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return {
    status: res.status,
    json,
    headers: res.headers,
    setCookie: res.headers.get('set-cookie') || ''
  };
}

let srvHandle = null;
const cleanup = {
  adminUserId: null,
  cashierUserId: null,
  licenseIds: [],
  uploadedImages: [],
  companyId: '2'
};

test.after(async () => {
  try {
    const { User, License, sequelize } = require('../database/models');
    await runWithTenantContext({ companyId: '', userId: 'phd-cleanup', isSuperAdmin: true }, async () => {
      if (cleanup.adminUserId) await User.destroy({ where: { id: cleanup.adminUserId } }).catch(() => {});
      if (cleanup.cashierUserId) await User.destroy({ where: { id: cleanup.cashierUserId } }).catch(() => {});
      for (const lid of cleanup.licenseIds) {
        await License.destroy({ where: { id: lid } }).catch(() => {});
      }
      await sequelize.query(`DELETE FROM mobile_telemetry_events WHERE "terminalId" LIKE 'PHD-TERM-%'`).catch(() => {});
    });
  } catch { /* best effort */ }

  for (const imgPath of cleanup.uploadedImages) {
    try {
      if (fs.existsSync(imgPath)) fs.unlinkSync(imgPath);
    } catch { /* noop */ }
  }

  if (srvHandle && typeof srvHandle.stopServer === 'function') {
    await srvHandle.stopServer();
  }
  try {
    fs.rmSync(isolatedUserDataDir, { recursive: true, force: true });
  } catch { /* noop */ }
});

test('Fase D: Contrato API 426, Telemetría PII-Safe, maxRegisters/pc_only, Magic Bytes y Cookie Secure', async () => {
  assert.equal(DbConfigManager.getConfig().database, 'americanpos_test');
  srvHandle = await startServer([0], isolatedUserDataDir);
  const dbReady = await srvHandle.dbInitPromise;
  assert.equal(dbReady, true);
  const baseUrl = `http://127.0.0.1:${srvHandle.mainPort}`;

  const { User, License } = require('../database/models');
  const serverMachineId = await licenseUtils.getMachineId();
  const suffix = crypto.randomBytes(4).toString('hex');
  const adminEmail = `phd_admin_${suffix}@test.local`;
  const cashierEmail = `phd_cashier_${suffix}@test.local`;
  const adminPass = 'PhaseD!Admin2026';
  const cashierPass = 'PhaseD!Cashier2026';

  const makeLicense = async (plan, maxRegisters, allowMobile = true) => {
    clearLicenseCache();
    await runWithTenantContext({ companyId: '', userId: 'phd-seed', isSuperAdmin: true }, async () => {
      await License.destroy({ where: { machineId: serverMachineId } });
      const key = licenseUtils.generateKeyV2(serverMachineId, 30, 'days', null, {
        plan,
        maxRegisters,
        allowMobile
      });
      const created = await License.create({
        id: `LIC-PHD-${crypto.randomBytes(4).toString('hex')}`,
        machineId: serverMachineId,
        licenseKey: key,
        status: 'active',
        type: 'enterprise',
        expiresAt: new Date(Date.now() + 30 * 86400000).toISOString(),
        activatedAt: new Date().toISOString()
      });
      cleanup.licenseIds.push(created.id);
    });
  };

  await runWithTenantContext({ companyId: '', userId: 'phd-seed', isSuperAdmin: true }, async () => {
    const admin = await User.create({
      id: `USR-PHD-ADM-${suffix}`,
      companyId: '2',
      name: 'Admin Fase D',
      email: adminEmail,
      username: `phd_adm_${suffix}`,
      password: bcrypt.hashSync(adminPass, 10),
      role: 'admin',
      permissions: { canManageSettings: true, canCreateProducts: true, canAccessPOS: true }
    });
    cleanup.adminUserId = admin.id;

    const cashier = await User.create({
      id: `USR-PHD-CSH-${suffix}`,
      companyId: '2',
      name: 'Cajero Fase D',
      email: cashierEmail,
      username: `phd_csh_${suffix}`,
      password: bcrypt.hashSync(cashierPass, 10),
      role: 'cashier',
      permissions: { canAccessPOS: true }
    });
    cleanup.cashierUserId = cashier.id;
  });

  // 1. Licencia con maxRegisters = 2 (1 PC servidor + 1 móvil remoto)
  await makeLicense('pro', 2, true);

  // 2. /hello expone apiMajor, minApkVersionCode y otaChannel
  const hello = await httpReq(baseUrl, 'GET', '/hello');
  assert.equal(hello.status, 200);
  assert.equal(hello.json.apiMajor, 2);
  assert.ok(hello.json.minApkVersionCode >= 240408);
  assert.equal(hello.headers.get('x-api-major'), '2');

  // 3. Login en HTTP LAN (cookie sin Secure) y login con x-forwarded-proto: https (cookie con Secure)
  const loginHttp = await httpReq(baseUrl, 'POST', '/auth/login', {
    body: { email: adminEmail, password: adminPass }
  });
  assert.equal(loginHttp.status, 200);
  const adminToken = loginHttp.json.token;
  assert.ok(adminToken);
  assert.ok(!/;\s*Secure/i.test(loginHttp.setCookie), 'En HTTP LAN la cookie no debe forzar Secure');

  const loginHttps = await httpReq(baseUrl, 'POST', '/auth/login', {
    headers: { 'x-forwarded-proto': 'https', 'x-forwarded-for': '203.0.113.44' },
    body: { email: cashierEmail, password: cashierPass }
  });
  assert.equal(loginHttps.status, 200);
  const cashierToken = loginHttps.json.token;
  assert.ok(/;\s*Secure/i.test(loginHttps.setCookie), 'Bajo Tailscale Funnel HTTPS la cookie debe marcar Secure');

  // 4. Contrato X-Api-Major: versión incompatible responde 426 Upgrade Required
  const mismatch = await httpReq(baseUrl, 'GET', '/products', {
    token: adminToken,
    headers: { 'X-Api-Major': '1' }
  });
  assert.equal(mismatch.status, 426);
  assert.equal(mismatch.json.code, 'UPGRADE_REQUIRED');
  assert.equal(mismatch.json.serverApiMajor, 2);

  // Versión compatible (2) pasa correctamente
  const matched = await httpReq(baseUrl, 'GET', '/products?limit=1', {
    token: adminToken,
    headers: { 'X-Api-Major': '2' }
  });
  assert.equal(matched.status, 200);

  // 5. Telemetría OTA + Crashes con scrubbing PII y resumen de flota solo para admin
  const otaStat = await httpReq(baseUrl, 'POST', '/telemetry/ota-stats', {
    token: cashierToken,
    headers: { 'x-terminal-id': 'PHD-TERM-01', 'X-Api-Major': '2' },
    body: {
      status: 'staged',
      currentVersion: '24.4.1.1',
      targetVersion: '24.4.2.2',
      apkVersionCode: 240409,
      channel: 'canary',
      distribution: 'playStore',
      message: 'Descarga OK para usuario cajero@tienda.com Bearer secreto123'
    }
  });
  assert.equal(otaStat.status, 202);

  const crashEvt = await httpReq(baseUrl, 'POST', '/telemetry/mobile-events', {
    token: cashierToken,
    headers: { 'x-terminal-id': 'PHD-TERM-01', 'X-Api-Major': '2' },
    body: {
      events: [
        {
          eventType: 'crash',
          severity: 'fatal',
          apkVersionCode: 240409,
          otaVersion: '24.4.2.2',
          distribution: 'playStore',
          payload: {
            message: 'NullPointerException con eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiMSJ9.abcdef1234567890',
            password: 'super-secret-password',
            pin: '9988',
            stack: 'at a.b.c.d(SourceFile:15)'
          }
        }
      ]
    }
  });
  assert.equal(crashEvt.status, 202);
  assert.equal(crashEvt.json.stored, 1);

  // Cajero no puede consultar fleet-summary (403)
  const cashierSummary = await httpReq(baseUrl, 'GET', '/telemetry/fleet-summary', {
    token: cashierToken,
    headers: { 'X-Api-Major': '2' }
  });
  assert.equal(cashierSummary.status, 403);

  // Admin sí ve fleet-summary y verifica que PII fue redactada
  const adminSummary = await httpReq(baseUrl, 'GET', '/telemetry/fleet-summary', {
    token: adminToken,
    headers: { 'X-Api-Major': '2' }
  });
  assert.equal(adminSummary.status, 200);
  assert.ok(adminSummary.json.activeDevicesCount >= 1);
  const crashRecord = adminSummary.json.recentCrashes.find((c) => c.terminalId === 'PHD-TERM-01');
  assert.ok(crashRecord, 'Debe aparecer el crash en fleet-summary');
  assert.ok(crashRecord.message.includes('[REDACTED_JWT]'), 'El JWT debe llegar redactado');
  assert.ok(!crashRecord.message.includes('eyJhbGciOiJIUzI1NiJ9'));

  // 6. Enforcement de maxRegisters=2: PC (direct local) + 1 terminal móvil autorizado; 2do terminal móvil -> 403 max_registers_exceeded
  const mob1 = await httpReq(baseUrl, 'GET', '/products?limit=1', {
    token: adminToken,
    headers: { 'x-terminal-id': 'PHD-MOB-SLOT-1', 'x-forwarded-for': '198.51.100.10', 'X-Api-Major': '2' }
  });
  assert.equal(mob1.status, 200, 'El primer terminal móvil dentro de maxRegisters=2 debe pasar');

  const mob2 = await httpReq(baseUrl, 'GET', '/products?limit=1', {
    token: adminToken,
    headers: { 'x-terminal-id': 'PHD-MOB-SLOT-2', 'x-forwarded-for': '198.51.100.11', 'X-Api-Major': '2' }
  });
  assert.equal(mob2.status, 403);
  assert.equal(mob2.json.error, 'max_registers_exceeded');

  // 7. Plan pc_only inexpugnable incluso intentando suplantar x-terminal-id del servidor vía proxy Funnel
  await makeLicense('pc_only', 1, false);
  const spoofAttempt = await httpReq(baseUrl, 'GET', '/products?limit=1', {
    token: adminToken,
    headers: { 'x-terminal-id': serverMachineId, 'x-forwarded-for': '198.51.100.55', 'X-Api-Major': '2' }
  });
  assert.equal(spoofAttempt.status, 403);
  assert.equal(spoofAttempt.json.error, 'plan_no_permite_terminales');

  // Restaurar licencia multi-caja para probar upload-image
  await makeLicense('enterprise', 10, true);

  // 8. POST /products/upload-image rechaza payload HTML disfrazado de PNG (magic bytes) y acepta PNG real
  const fakePngB64 = Buffer.from('<html><script>alert(1)</script></html>', 'utf8').toString('base64');
  const fakeUpload = await httpReq(baseUrl, 'POST', '/products/upload-image', {
    token: adminToken,
    headers: { 'X-Api-Major': '2' },
    body: { base64: `data:image/png;base64,${fakePngB64}` }
  });
  assert.equal(fakeUpload.status, 403);

  // 1x1 PNG transparente válido con magic bytes 89 50 4E 47 0D 0A 1A 0A
  const realPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const realUpload = await httpReq(baseUrl, 'POST', '/products/upload-image', {
    token: adminToken,
    headers: { 'X-Api-Major': '2' },
    body: { base64: `data:image/png;base64,${realPngB64}` }
  });
  assert.equal(realUpload.status, 200);
  assert.ok(String(realUpload.json.imageUri || '').endsWith('.png'));
  const uploadedName = path.basename(realUpload.json.imageUri);
  cleanup.uploadedImages.push(path.join(process.cwd(), 'product_images', uploadedName));
});
