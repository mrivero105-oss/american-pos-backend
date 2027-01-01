// Recuperación automática ante chunks obsoletos tras actualización OTA/Desktop
window.addEventListener('error', (event) => {
  const t = event && event.target;
  if (t && (t.tagName === 'SCRIPT' || t.tagName === 'LINK')) {
    const src = t.src || t.href || '';
    if (src.includes('/assets/')) {
      const lastRetry = Number(sessionStorage.getItem('__pos_asset_retry__') || 0);
      if (Date.now() - lastRetry > 4000) {
        sessionStorage.setItem('__pos_asset_retry__', String(Date.now()));
        if ('caches' in window) {
          caches.keys().then((names) => Promise.all(names.map((n) => caches.delete(n)))).finally(() => {
            setTimeout(() => window.location.reload(), 1200);
          });
        } else {
          setTimeout(() => window.location.reload(), 1200);
        }
      }
    }
  }
}, true);

// Registro/desregistro seguro de Service Worker según entorno (Electron/Capacitor/localhost vs PWA)
if ('serviceWorker' in navigator) {
  const isHttp = window.location.protocol.startsWith('http');
  const isCapacitorNative = Boolean(window.Capacitor && typeof window.Capacitor.isNativePlatform === 'function' && window.Capacitor.isNativePlatform());
  const isElectron = /Electron/i.test(navigator.userAgent) || Boolean(window.process);
  const isDev = window.location.hostname === 'localhost' ||
                window.location.hostname === '127.0.0.1' ||
                ['5173', '5174', '5175', '3000', '3001', '3005'].includes(window.location.port);

  if (!isHttp || isCapacitorNative || isElectron || isDev) {
    navigator.serviceWorker.getRegistrations().then((registrations) => {
      for (const reg of registrations) {
        reg.unregister().catch(() => {});
      }
    }).catch(() => {});
    if (isHttp && 'caches' in window) {
      caches.keys().then((names) => {
        for (const name of names) {
          if (!name.includes('isaac-pos-img')) caches.delete(name);
        }
      }).catch(() => {});
    }
  } else {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').then((reg) => {
        if (reg) reg.update();
      }).catch((err) => {
        console.warn('SW registration skipped:', err);
      });
    });
  }
}
