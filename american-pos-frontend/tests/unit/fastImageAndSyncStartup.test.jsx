import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';
import CachedImage from '../../src/components/CachedImage';
import { db } from '../../src/services/db';
import api from '../../src/services/api';
import {
  getImageCandidateUrls,
  markLanImagesUnreachable,
  clearLanImagesUnreachable,
  isLanImagesUnreachable
} from '../../src/utils/imageUtils';
import { getCachedImage, resetImageCacheRuntimeForTests } from '../../src/services/imageCache';
import { setRuntimeCloudConfig, clearRuntimeCloudConfig } from '../../src/config/supabaseConfig';

describe('Optimización de arranque móvil (<2s): CacheStorage-first, watchdog LAN 1.8s y circuito rápido', () => {
  const prevBaseUrl = api.defaults.baseURL;

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    resetImageCacheRuntimeForTests();
    clearLanImagesUnreachable();
    api.defaults.baseURL = 'http://192.168.1.50:3005';
    setRuntimeCloudConfig({
      supabaseUrl: 'https://demo.supabase.co',
      anonKey: 'anon-demo-key'
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    api.defaults.baseURL = prevBaseUrl;
    clearLanImagesUnreachable();
    clearRuntimeCloudConfig();
  });

  it('CachedImage activa failover automático a Supabase CDN en 1.8s si la IP LAN no responde y abre el circuito rápido para las demás tarjetas', async () => {
    vi.useFakeTimers();
    const getByIdSpy = vi.spyOn(db, 'getById').mockResolvedValue(null);

    const { container } = render(
      <CachedImage src="/product_images/agua_nevada.jpg" alt="Agua Nevada" />
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const imgBefore = container.querySelector('img');
    expect(imgBefore).not.toBeNull();
    expect(imgBefore.getAttribute('src')).toBe('http://192.168.1.50:3005/product_images/agua_nevada.jpg');

    await act(async () => {
      vi.advanceTimersByTime(1850);
    });

    const imgAfter = container.querySelector('img');
    expect(imgAfter.getAttribute('src')).toBe('https://demo.supabase.co/storage/v1/object/public/product-images/agua_nevada.jpg');
    expect(isLanImagesUnreachable()).toBe(true);

    // Siguientes tarjetas ni siquiera intentan la IP LAN privada (0 ms directo a CDN)
    const nextCandidates = getImageCandidateUrls('/product_images/harina_pan.jpg');
    expect(nextCandidates[0]).toBe('https://demo.supabase.co/storage/v1/object/public/product-images/harina_pan.jpg');
    getByIdSpy.mockRestore();
  });

  it('getCachedImage consulta CacheStorage primero (~1ms) sin bloquearse en SQLite', async () => {
    const getByIdSpy = vi.spyOn(db, 'getById').mockImplementation(() => new Promise(() => {}));
    const fakeBlob = new Blob(['fake-image-bytes'], { type: 'image/jpeg' });
    const fakeResp = {
      ok: true,
      headers: { get: () => 'image/jpeg' },
      blob: async () => fakeBlob
    };
    const fakeCache = {
      match: vi.fn().mockResolvedValueOnce(fakeResp),
      put: vi.fn().mockResolvedValue(undefined)
    };
    const prevCaches = window.caches;
    const prevCreateObj = URL.createObjectURL;
    Object.defineProperty(window, 'caches', {
      configurable: true,
      value: { open: vi.fn().mockResolvedValue(fakeCache) }
    });
    URL.createObjectURL = vi.fn(() => 'blob:http://localhost/fast-hit');

    try {
      const resolved = await getCachedImage('/product_images/aceite.jpg');
      expect(resolved).toBe('blob:http://localhost/fast-hit');
      expect(fakeCache.match).toHaveBeenCalledTimes(1);
      expect(getByIdSpy).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, 'caches', { configurable: true, value: prevCaches });
      URL.createObjectURL = prevCreateObj;
      getByIdSpy.mockRestore();
    }
  });

  it('markLanImagesUnreachable fuerza que getImageCandidateUrls salte la IP LAN privada y entregue directo Supabase CDN', () => {
    markLanImagesUnreachable(30000);
    const urls = getImageCandidateUrls('/product_images/cafe.jpg');
    expect(urls).toEqual(['https://demo.supabase.co/storage/v1/object/public/product-images/cafe.jpg']);
  });
});
