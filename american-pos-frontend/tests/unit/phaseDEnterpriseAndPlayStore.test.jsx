import { describe, it, expect, beforeEach } from 'vitest';
import {
  clearServerApiCapabilities,
  doesServerSupportApiMajorHeader,
  doesServerSupportTelemetry,
  recordServerApiCapabilities
} from '../../src/services/api';
import {
  assertSafeOtaDownloadUrl,
  evaluateOtaCompatibilityContract,
  getOtaChannel,
  setOtaChannel,
  verifyOtaPackageIntegrity
} from '../../src/services/otaUpdateService';
import {
  parseSentryDsn,
  scrubPiiPayload,
  scrubPiiString
} from '../../src/services/fleetTelemetryService';
import { deobfuscateStacktrace } from '../../../scripts/deobfuscate_stacktrace.mjs';

async function generateTestRsaKeyPair() {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256'
    },
    true,
    ['sign', 'verify']
  );
  const spki = await crypto.subtle.exportKey('spki', keyPair.publicKey);
  const spkiB64 = btoa(String.fromCharCode(...new Uint8Array(spki)));
  const publicKeyPem = `-----BEGIN PUBLIC KEY-----\n${spkiB64.match(/.{1,64}/g).join('\n')}\n-----END PUBLIC KEY-----`;
  return { privateKey: keyPair.privateKey, publicKeyPem };
}

async function signBytesBase64(privateKey, bytes) {
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', privateKey, bytes);
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

describe('Phase D — Contrato OTA v2, Telemetría PII-Safe, Play Store y R8 ReTrace', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('verifyOtaPackageIntegrity valida contrato firmado v2 y rechaza manipulación MITM de minApkVersionCode o apiMajor', async () => {
    const { privateKey, publicKeyPem } = await generateTestRsaKeyPair();
    const bundleBytes = new TextEncoder().encode('PK\x03\x04isaac-pos-phase-d-ota-bundle');
    const checksum = await sha256Hex(bundleBytes);
    const version = '24.4.2.1796199999';
    const buildTime = '2026-12-01T12:30:00.000Z';
    const minApkVersionCode = 240409;
    const apiMajor = 2;
    const channel = 'stable';

    const otaSignature = await signBytesBase64(privateKey, bundleBytes);
    const otaManifestSignature = await signBytesBase64(
      privateKey,
      new TextEncoder().encode(`${version}|${checksum}|${buildTime}`)
    );
    const otaManifestSignatureV2 = await signBytesBase64(
      privateKey,
      new TextEncoder().encode(`${version}|${checksum}|${buildTime}|${minApkVersionCode}|${apiMajor}|${channel}`)
    );

    const validManifest = {
      version,
      buildTime,
      checksum,
      minApkVersionCode,
      apiMajor,
      channel,
      otaManifestVersion: 2,
      otaSignature,
      otaManifestSignature,
      otaManifestSignatureV2
    };

    const res = await verifyOtaPackageIntegrity(bundleBytes, validManifest, { publicKeyPem });
    expect(res.verified).toBe(true);
    expect(res.mode).toBe('rsa-sha256-v2');
    expect(res.minApkVersionCode).toBe(240409);

    // Manipular minApkVersionCode sin re-firmar debe fallar cerrado
    await expect(
      verifyOtaPackageIntegrity(bundleBytes, { ...validManifest, minApkVersionCode: 240401 }, { publicKeyPem })
    ).rejects.toThrow(/otaManifestSignatureV2|contrato OTA/i);

    // Quitar otaManifestSignatureV2 en un manifiesto v2 también falla cerrado
    const withoutV2Sig = { ...validManifest };
    delete withoutV2Sig.otaManifestSignatureV2;
    await expect(
      verifyOtaPackageIntegrity(bundleBytes, withoutV2Sig, { publicKeyPem })
    ).rejects.toThrow(/otaManifestSignatureV2/i);
  });

  it('evaluateOtaCompatibilityContract bloquea OTA si el APK es antiguo, si apiMajor difiere o si es canary en canal stable', () => {
    const blockedApk = evaluateOtaCompatibilityContract(
      { version: '24.5.0.1', minApkVersionCode: 240500, apiMajor: 2, channel: 'stable' },
      { currentApkVersionCode: 240409, clientApiMajor: 2, allowedChannel: 'stable' }
    );
    expect(blockedApk.compatible).toBe(false);
    expect(blockedApk.reason).toBe('APK_UPGRADE_REQUIRED');
    expect(blockedApk.requiredApkVersionCode).toBe(240500);

    const blockedApi = evaluateOtaCompatibilityContract(
      { version: '25.0.0.1', minApkVersionCode: 240409, apiMajor: 3, channel: 'stable' },
      { currentApkVersionCode: 240409, clientApiMajor: 2, allowedChannel: 'stable' }
    );
    expect(blockedApi.compatible).toBe(false);
    expect(blockedApi.reason).toBe('API_MAJOR_MISMATCH');

    const blockedCanary = evaluateOtaCompatibilityContract(
      { version: '24.4.3.1', minApkVersionCode: 240408, apiMajor: 2, channel: 'canary' },
      { currentApkVersionCode: 240409, clientApiMajor: 2, allowedChannel: 'stable' }
    );
    expect(blockedCanary.compatible).toBe(false);
    expect(blockedCanary.reason).toBe('CHANNEL_MISMATCH');

    const okCanary = evaluateOtaCompatibilityContract(
      { version: '24.4.3.1', minApkVersionCode: 240408, apiMajor: 2, channel: 'canary' },
      { currentApkVersionCode: 240409, clientApiMajor: 2, allowedChannel: 'canary' }
    );
    expect(okCanary.compatible).toBe(true);

    expect(getOtaChannel()).toBe('stable');
    expect(setOtaChannel('canary')).toBe('canary');
    expect(getOtaChannel()).toBe('canary');
  });

  it('assertSafeOtaDownloadUrl exige HTTPS estricto en flavor playStore (httpsOnly=true) y permite LAN solo en enterpriseDirect', () => {
    expect(assertSafeOtaDownloadUrl('http://192.168.1.50:3005/dist.zip', { httpsOnly: false }))
      .toBe('http://192.168.1.50:3005/dist.zip');
    expect(() => assertSafeOtaDownloadUrl('http://192.168.1.50:3005/dist.zip', { httpsOnly: true }))
      .toThrow(/HTTPS obligatorio/i);
    expect(assertSafeOtaDownloadUrl('https://cdn.example.com/dist.zip', { httpsOnly: true }))
      .toBe('https://cdn.example.com/dist.zip');
  });

  it('fleetTelemetryService redacta PII (JWT, Bearer, email, password, pin) y parsea Sentry DSN HTTPS', () => {
    const dirty = {
      message: 'Fallo auth Bearer abc123def456 para admin@tienda.com con eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      password: 'mi-clave-secreta',
      pin: '1234',
      phone: '+584141234567',
      safeField: 'Caja 1 OK'
    };
    const cleaned = scrubPiiPayload(dirty);
    expect(cleaned.password).toBe('[REDACTED]');
    expect(cleaned.pin).toBe('[REDACTED]');
    expect(cleaned.phone).toBe('[REDACTED]');
    expect(cleaned.safeField).toBe('Caja 1 OK');
    expect(cleaned.message).toContain('[REDACTED_JWT]');
    expect(cleaned.message).toContain('[REDACTED_EMAIL]');
    expect(cleaned.message).toContain('Bearer [REDACTED]');
    expect(scrubPiiString('correo@dominio.com')).toBe('[REDACTED_EMAIL]');

    const parsedDsn = parseSentryDsn('https://publickey123@o12345.ingest.sentry.io/987654');
    expect(parsedDsn?.envelopeUrl).toBe('https://o12345.ingest.sentry.io/api/987654/envelope/?sentry_key=publickey123&sentry_version=7');
    expect(parseSentryDsn('http://insecure@sentry.io/123')).toBeNull();
  });

  it('deobfuscateStacktrace reconstruye clase, método y línea original desde mapping.txt R8', () => {
    const sampleMapping = [
      '# compiler: R8',
      'com.isaacpos.app.NativeSqliteManager -> a.b.c:',
      '    10:22:java.lang.String decryptPayload(java.lang.String):142:154 -> d'
    ].join('\n');
    const obfTrace = [
      'java.lang.RuntimeException: Cipher error',
      '    at a.b.c.d(SourceFile:15)'
    ].join('\n');

    const restored = deobfuscateStacktrace(obfTrace, sampleMapping);
    expect(restored).toContain('at com.isaacpos.app.NativeSqliteManager.decryptPayload(NativeSqliteManager.java:147)');
  });

  it('api.js mantiene retrocompatibilidad CORS: NO envía X-Api-Major ni telemetría a servidores PC previos a Fase D y SÍ los habilita tras /hello con apiMajor', () => {
    clearServerApiCapabilities();
    const legacyUrl = 'http://192.168.1.50:3005';
    const modernUrl = 'http://192.168.1.60:3005';

    // Por defecto (antes de /hello) no se envía header custom CORS
    expect(doesServerSupportApiMajorHeader(legacyUrl)).toBe(false);
    expect(doesServerSupportTelemetry(legacyUrl)).toBe(false);

    // Servidor PC antiguo (sin apiMajor en /hello): sigue en modo compatible CORS
    recordServerApiCapabilities(legacyUrl, { status: 'ready', server: 'isaac-pos', dbReady: true });
    expect(doesServerSupportApiMajorHeader(legacyUrl)).toBe(false);
    expect(doesServerSupportTelemetry(legacyUrl)).toBe(false);

    // Servidor PC Fase D+ (con apiMajor: 2 en /hello): habilita X-Api-Major y telemetría
    recordServerApiCapabilities(modernUrl, { status: 'ready', server: 'isaac-pos', apiMajor: 2, dbReady: true });
    expect(doesServerSupportApiMajorHeader(modernUrl)).toBe(true);
    expect(doesServerSupportTelemetry(modernUrl)).toBe(true);
  });
});
