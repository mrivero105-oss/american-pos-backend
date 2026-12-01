import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const isolatedUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-pos-phase-c-'));
process.env.NODE_ENV = 'test';
process.env.ISAAC_TEST_ISOLATED = '1';
process.env.DB_NAME_FORCE = process.env.DB_NAME_FORCE || 'americanpos_test';
process.env.DISABLE_BACKGROUND_WORKERS = 'true';
process.env.USER_DATA_PATH = isolatedUserDataDir;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'phase-c-jwt-' + crypto.randomBytes(24).toString('hex');
process.env.LEGACY_HMAC_SECRET = process.env.LEGACY_HMAC_SECRET || 'phase-c-hmac-' + crypto.randomBytes(24).toString('hex');
process.env.SYNC_SECRET_KEY = process.env.SYNC_SECRET_KEY || 'phase-c-sync-' + crypto.randomBytes(24).toString('hex');
process.env.BACKUP_ENCRYPTION_KEY = process.env.BACKUP_ENCRYPTION_KEY || 'phase-c-backup-' + crypto.randomBytes(24).toString('hex');
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET || 'phase-c-audit-' + crypto.randomBytes(24).toString('hex');
process.env.OWNER_SECRET_KEY = process.env.OWNER_SECRET_KEY || 'phase-c-owner-' + crypto.randomBytes(16).toString('hex');
process.env.LAN_CLUSTER_SECRET = process.env.LAN_CLUSTER_SECRET || 'phase-c-lan-' + crypto.randomBytes(24).toString('hex');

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
const { runWithTenantContext } = require('../database/tenantContext');

async function httpJson(baseUrl, method, urlPath, { token = null, headers = {}, body = undefined } = {}) {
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
  return { status: res.status, json };
}

let srvHandle = null;
const cleanup = {
  adminUserId: null,
  cashierUserId: null,
  licenseId: null
};

test.after(async () => {
  try {
    const { User, License } = require('../database/models');
    await runWithTenantContext({ companyId: '', userId: 'phc-cleanup', isSuperAdmin: true }, async () => {
      if (cleanup.adminUserId) await User.destroy({ where: { id: cleanup.adminUserId } }).catch(() => {});
      if (cleanup.cashierUserId) await User.destroy({ where: { id: cleanup.cashierUserId } }).catch(() => {});
      if (cleanup.licenseId) await License.destroy({ where: { id: cleanup.licenseId } }).catch(() => {});
    });
  } catch { /* best effort */ }

  if (srvHandle && typeof srvHandle.stopServer === 'function') {
    await srvHandle.stopServer();
  }
  try {
    fs.rmSync(isolatedUserDataDir, { recursive: true, force: true });
  } catch { /* noop */ }
});

test('Fase C: Emparejamiento 1-QR PC -> Móvil (LAN + Tailscale Funnel HTTPS)', async () => {
  assert.equal(DbConfigManager.getConfig().database, 'americanpos_test');
  srvHandle = await startServer([0], isolatedUserDataDir);
  const dbReady = await srvHandle.dbInitPromise;
  assert.equal(dbReady, true);
  const baseUrl = `http://127.0.0.1:${srvHandle.mainPort}`;

  const { User, License } = require('../database/models');
  const ts = Date.now();
  const companyId = `phc-comp-${ts}`;
  const adminUserId = `phc-admin-${ts}`;
  const cashierUserId = `phc-cashier-${ts}`;
  const adminUsername = `phc_admin_${ts}`;
  const cashierUsername = `phc_cashier_${ts}`;
  const passPlain = 'PhaseC#QrPair2026!';
  const licenseId = `lic-phc-${ts}`;

  cleanup.adminUserId = adminUserId;
  cleanup.cashierUserId = cashierUserId;
  cleanup.licenseId = licenseId;

  const machineId = await licenseUtils.getMachineId();
  const validKey = licenseUtils.generateKeyV2(machineId, 365);
  const pwdHash = bcrypt.hashSync(passPlain, 8);

  await runWithTenantContext({ companyId: '', userId: 'phc-seed', isSuperAdmin: true }, async () => {
    await License.update({ status: 'revoked' }, { where: { machineId, status: 'active' } });
    await License.create({
      id: licenseId,
      machineId,
      licenseKey: validKey,
      activatedAt: new Date().toISOString(),
      expiresAt: null,
      status: 'active'
    });

    await User.create({
      id: adminUserId,
      username: adminUsername,
      email: `${adminUsername}@test.local`,
      name: 'Admin Fase C',
      password: pwdHash,
      role: 'admin',
      companyId,
      status: 'active',
      permissions: { canManageSettings: true, canAccessPOS: true }
    });

    await User.create({
      id: cashierUserId,
      username: cashierUsername,
      email: `${cashierUsername}@test.local`,
      name: 'Cajero Fase C',
      password: pwdHash,
      role: 'cashier',
      companyId,
      status: 'active',
      permissions: { canManageSettings: false, canAccessPOS: true }
    });
  });

  const adminLogin = await httpJson(baseUrl, 'POST', '/auth/login', {
    body: { username: adminUsername, password: passPlain }
  });
  assert.equal(adminLogin.status, 200);
  const adminToken = adminLogin.json?.token;
  assert.ok(adminToken);

  const cashierLogin = await httpJson(baseUrl, 'POST', '/auth/login', {
    body: { username: cashierUsername, password: passPlain }
  });
  assert.equal(cashierLogin.status, 200);
  const cashierToken = cashierLogin.json?.token;
  assert.ok(cashierToken);

  // 1. Anónimo no puede leer el payload QR
  const unauth = await httpJson(baseUrl, 'GET', '/settings/mobile-pairing-payload');
  assert.equal(unauth.status, 401);

  // 2. Cajero externo detrás de Tailscale Funnel (con X-Forwarded-For público) no puede generar QR
  const externalCashier = await httpJson(baseUrl, 'GET', '/settings/mobile-pairing-payload', {
    token: cashierToken,
    headers: {
      'X-Forwarded-For': '198.51.100.24',
      'X-Forwarded-Proto': 'https'
    }
  });
  assert.equal(externalCashier.status, 403);

  // 3. POST /settings/mobile-remote-url rechaza cajero sin permisos
  const cashierPost = await httpJson(baseUrl, 'POST', '/settings/mobile-remote-url', {
    token: cashierToken,
    body: { funnelUrl: 'https://mi-bodega.tail1234.ts.net' }
  });
  assert.equal(cashierPost.status, 403);

  // 4. POST /settings/mobile-remote-url rechaza URLs inseguras (HTTP o javascript:)
  const badHttp = await httpJson(baseUrl, 'POST', '/settings/mobile-remote-url', {
    token: adminToken,
    body: { funnelUrl: 'http://mi-bodega.tail1234.ts.net' }
  });
  assert.equal(badHttp.status, 400);

  const badJs = await httpJson(baseUrl, 'POST', '/settings/mobile-remote-url', {
    token: adminToken,
    body: { funnelUrl: 'javascript:alert(1)' }
  });
  assert.equal(badJs.status, 400);

  // 5. Admin guarda URL HTTPS Tailscale Funnel válida
  const saveOk = await httpJson(baseUrl, 'POST', '/settings/mobile-remote-url', {
    token: adminToken,
    body: { funnelUrl: 'https://mi-bodega.tail1234.ts.net/' }
  });
  assert.equal(saveOk.status, 200);
  assert.equal(saveOk.json?.success, true);
  assert.equal(saveOk.json?.funnelUrl, 'https://mi-bodega.tail1234.ts.net');

  // 6. GET /settings/mobile-pairing-payload devuelve URI v2 con Funnel + serverFingerprint
  const qrRes = await httpJson(baseUrl, 'GET', '/settings/mobile-pairing-payload', {
    token: adminToken
  });
  assert.equal(qrRes.status, 200);
  assert.equal(qrRes.json?.success, true);
  assert.equal(qrRes.json?.version, 2);
  assert.equal(qrRes.json?.funnelUrl, 'https://mi-bodega.tail1234.ts.net');
  assert.ok(qrRes.json?.serverFingerprint && qrRes.json.serverFingerprint.length > 8);
  assert.ok(String(qrRes.json?.qrPayload || '').startsWith('isaac-pos://pair?'));
  assert.ok(String(qrRes.json?.qrPayload || '').includes('funnel=https%3A%2F%2Fmi-bodega.tail1234.ts.net'));

  // 7. Limpiar URL remota con cadena vacía funciona
  const clearRes = await httpJson(baseUrl, 'POST', '/settings/mobile-remote-url', {
    token: adminToken,
    body: { funnelUrl: '' }
  });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.json?.funnelUrl, '');
});
