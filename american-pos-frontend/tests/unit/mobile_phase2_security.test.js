import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('@capgo/capacitor-updater', () => ({
  CapacitorUpdater: {
    current: vi.fn(),
    reset: vi.fn(),
    notifyAppReady: vi.fn(),
    download: vi.fn(),
    set: vi.fn(),
    next: vi.fn()
  }
}));

import { Capacitor } from '@capacitor/core';
import { CapacitorUpdater } from '@capgo/capacitor-updater';
import { secureMobileStorage } from '../../src/utils/secureMobileStorage';
import { getSupabaseStoragePublicUrl } from '../../src/config/supabaseConfig';
import otaUpdateService from '../../src/services/otaUpdateService';

describe('Fase 2 — Seguridad Móvil, Storage Seguro y Resiliencia Auth/OTA', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    secureMobileStorage.removeToken();
    secureMobileStorage.removeSyncKey();
  });

  it('migra sync_secret_key desde localStorage a sessionStorage + memoria sin dejar copia en claro en localStorage', () => {
    localStorage.setItem('sync_secret_key', 'SYNC-SECRET-LAN-2026');
    const resolved = secureMobileStorage.getSyncKey();
    expect(resolved).toBe('SYNC-SECRET-LAN-2026');
    expect(localStorage.getItem('sync_secret_key')).toBeNull();
    expect(sessionStorage.getItem('sync_secret_key')).toBe('SYNC-SECRET-LAN-2026');

    secureMobileStorage.setSyncKey('SYNC-NEW-999');
    expect(secureMobileStorage.getSyncKey()).toBe('SYNC-NEW-999');
    expect(localStorage.getItem('sync_secret_key')).toBeNull();

    secureMobileStorage.removeSyncKey();
    expect(secureMobileStorage.getSyncKey()).toBeNull();
  });

  it('getSupabaseStoragePublicUrl no falla cuando SUPABASE_URL está vacío en build móvil', () => {
    const url = getSupabaseStoragePublicUrl('app-updates', 'version.json');
    expect(typeof url).toBe('string');
  });

  it('verifica que otaUpdateService.reconcileBuiltinApkVersion consulta getAppBuildInfo nativo, actualiza versionCode y purga bundle OTA antiguo', async () => {
    const getAppBuildInfo = vi.fn().mockResolvedValue({ versionCode: 240500, versionName: '24.5.0' });
    const nativeSpy = vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    CapacitorUpdater.current.mockResolvedValueOnce({
      native: '24.5.0',
      bundle: { id: 'old-ota-bundle', version: '24.4.7' }
    });
    CapacitorUpdater.reset.mockResolvedValueOnce(undefined);

    const prevCap = window.Capacitor;
    window.Capacitor = {
      ...(prevCap || {}),
      Plugins: { ...((prevCap && prevCap.Plugins) || {}), PosNativeHardware: { getAppBuildInfo } }
    };

    try {
      localStorage.setItem('isaac_pos_native_apk_version_code', '240407');
      localStorage.setItem('isaac_pos_ota_version', '24.4.7');
      const result = await otaUpdateService.reconcileBuiltinApkVersion();
      expect(getAppBuildInfo).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem('isaac_pos_native_apk_version_code')).toBe('240500');
      expect(CapacitorUpdater.reset).toHaveBeenCalledTimes(1);
      expect(localStorage.getItem('isaac_pos_ota_version')).toBeNull();
      expect(result).toEqual({ purged: true, previousBundleId: 'old-ota-bundle', previousVersion: '24.4.7' });
    } finally {
      nativeSpy.mockRestore();
      window.Capacitor = prevCap;
    }
  });
});
