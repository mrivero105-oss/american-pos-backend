import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import { secureMobileStorage } from '../../src/utils/secureMobileStorage';
import biometricService from '../../src/services/biometricService';
import mobilePrinterService from '../../src/services/mobilePrinterService';
import zxingStub from '../../src/utils/zxingMobileStub';
import api from '../../src/services/api';

describe('Fase 3 — Seguridad Bancaria, Biometría ECDSA, Impresora USB/TCP y Stub ZXing', () => {
  const originalCapacitor = window.Capacitor;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    sessionStorage.clear();
    secureMobileStorage.clearSession();
    secureMobileStorage.removeSyncKey();
  });

  afterEach(() => {
    window.Capacitor = originalCapacitor;
  });

  it('secureMobileStorage NO persiste tokens ni syncKey en sessionStorage/localStorage cuando corre en Android nativo', async () => {
    const vault = new Map();
    const saveSecureSecret = vi.fn(async ({ key, value }) => {
      vault.set(key, value);
      return { success: true };
    });
    const getSecureSecret = vi.fn(async ({ key }) => ({ value: vault.get(key) || null }));
    const removeSecureSecret = vi.fn(async ({ key }) => {
      vault.delete(key);
      return { success: true };
    });

    window.Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        PosNativeHardware: {
          saveSecureSecret,
          getSecureSecret,
          removeSecureSecret
        }
      }
    };

    secureMobileStorage.setToken('jwt-secreto-nativo-123');
    secureMobileStorage.setSyncKey('sync-key-nativa-456');
    secureMobileStorage.setCloudSession({
      accessToken: 'cloud-acc-789',
      refreshToken: 'cloud-ref-999',
      expiresAt: Date.now() + 3600000
    });

    expect(secureMobileStorage.getToken()).toBe('jwt-secreto-nativo-123');
    expect(secureMobileStorage.getSyncKey()).toBe('sync-key-nativa-456');
    expect(secureMobileStorage.getCloudToken()).toBe('cloud-acc-789');

    expect(sessionStorage.getItem('auth_token')).toBeNull();
    expect(sessionStorage.getItem('sync_secret_key')).toBeNull();
    expect(sessionStorage.getItem('isaac_pos_cloud_access_token')).toBeNull();
    expect(sessionStorage.getItem('isaac_pos_cloud_refresh_token')).toBeNull();
    expect(localStorage.getItem('auth_token')).toBeNull();

    expect(saveSecureSecret).toHaveBeenCalledWith({ key: 'auth_token', value: 'jwt-secreto-nativo-123' });
    expect(saveSecureSecret).toHaveBeenCalledWith({ key: 'sync_secret_key', value: 'sync-key-nativa-456' });
  });

  it('biometricService conserva el alias anterior si falla /auth/biometrics/register y verifica firma ECDSA P-256 offline', async () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
      publicKeyEncoding: { type: 'spki', format: 'der' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
    });
    const spkiBase64 = Buffer.from(publicKey).toString('base64');

    const deleteBiometricKey = vi.fn().mockResolvedValue({ success: true });
    const registerBiometricKey = vi.fn(async ({ alias }) => ({ alias, publicKeySpki: spkiBase64 }));
    const signBiometricChallenge = vi.fn(async ({ challenge }) => ({
      signature: crypto.sign('sha256', Buffer.from(challenge, 'utf8'), privateKey).toString('base64')
    }));

    window.Capacitor = {
      isNativePlatform: () => true,
      Plugins: {
        PosNativeHardware: {
          registerBiometricKey,
          signBiometricChallenge,
          deleteBiometricKey
        }
      }
    };

    // Sembrar credencial previa
    localStorage.setItem('isaac_pos_biometric_credential', JSON.stringify({
      version: 2,
      keyAlias: 'isaac_pos_bio_v2_u1_old',
      publicKeySpki: spkiBase64,
      userId: 'u1',
      username: 'cajero1'
    }));

    // 1. Fallo de red al registrar -> no debe borrar alias previo y sí limpiar el nuevo alias huérfano
    const postSpy = vi.spyOn(api, 'post').mockRejectedValueOnce(new Error('Network offline'));
    await expect(
      biometricService.registerBiometrics({ id: 'u1', username: 'cajero1', name: 'Cajero Uno', role: 'CASHIER' })
    ).rejects.toThrow(/Network offline/);
    expect(deleteBiometricKey).not.toHaveBeenCalledWith({ alias: 'isaac_pos_bio_v2_u1_old' });
    expect(biometricService.getEnrolledCredential()?.keyAlias).toBe('isaac_pos_bio_v2_u1_old');

    // 2. Registro exitoso -> guarda publicKeySpki y borra alias previo
    deleteBiometricKey.mockClear();
    postSpy.mockResolvedValueOnce({ data: { enrolledAt: '2026-12-06T12:00:00.000Z', message: 'OK' } });
    const regRes = await biometricService.registerBiometrics({ id: 'u1', username: 'cajero1', name: 'Cajero Uno', role: 'CASHIER' });
    expect(regRes.success).toBe(true);
    expect(regRes.credential.publicKeySpki).toBe(spkiBase64);
    expect(deleteBiometricKey).toHaveBeenCalledWith({ alias: 'isaac_pos_bio_v2_u1_old' });

    // 3. Verificación ECDSA offline válida -> acepta
    const unlockOk = await biometricService.verifyOfflineBiometricUnlock({ id: 'u1', name: 'Cajero Uno' });
    expect(unlockOk.success).toBe(true);

    // 4. Firma adulterada -> rechaza criptográficamente
    signBiometricChallenge.mockResolvedValueOnce({
      signature: Buffer.from('firma-invalida-adulterada-1234567890').toString('base64')
    });
    await expect(
      biometricService.verifyOfflineBiometricUnlock({ id: 'u1', name: 'Cajero Uno' })
    ).rejects.toThrow(/firma criptográfica ECDSA biométrica no coincide/i);
  });

  it('mobilePrinterService propaga errores reales de impresión USB-OTG sin tragarlos silenciosamente', async () => {
    vi.spyOn(mobilePrinterService, 'isNativePlatform').mockReturnValue(true);
    vi.spyOn(mobilePrinterService, 'printUsb').mockRejectedValue(new Error('Cable USB-OTG desconectado'));
    localStorage.setItem('pos_printer_config', JSON.stringify({
      type: 'usb',
      usbDeviceName: '/dev/bus/usb/001/002',
      usbVendorId: 1208,
      usbProductId: 514
    }));

    await expect(
      mobilePrinterService.printSaleMobile({
        sale: { invoiceNumber: 'FAC-1', totalUSD: 10, items: [] },
        businessSettings: { name: 'Demo' },
        exchangeRate: 100,
        currencyMode: 'USD'
      })
    ).rejects.toThrow(/Cable USB-OTG desconectado/);
  });

  it('zxingMobileStub expone símbolos completos sin TypeError y marca IS_ZXING_MOBILE_STUB', () => {
    expect(zxingStub.IS_ZXING_MOBILE_STUB).toBe(true);
    expect(zxingStub.DecodeHintType.POSSIBLE_FORMATS).toBeTruthy();
    expect(zxingStub.BarcodeFormat.EAN_13).toBeTruthy();
    const reader = new zxingStub.MultiFormatReader();
    expect(() => reader.setHints(new Map())).not.toThrow();
    const src = new zxingStub.RGBLuminanceSource(new Uint8ClampedArray(16), 2, 2);
    const bmp = new zxingStub.BinaryBitmap(new zxingStub.HybridBinarizer(src));
    expect(() => reader.decode(bmp)).toThrow(zxingStub.NotFoundException);
  });
});
