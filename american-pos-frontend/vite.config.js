import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import babel from '@rolldown/plugin-babel';
import react, { reactCompilerPreset } from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

const pkgVersion = (() => {
  try {
    const raw = fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8');
    return String(JSON.parse(raw).version || '24.5.2').trim();
  } catch {
    return '24.5.2';
  }
})();

function desktopTitlePlugin(version) {
  return {
    name: 'isaac-pos-desktop-title',
    transformIndexHtml(html) {
      return html.replace(/<title>[\s\S]*?<\/title>/i, `<title>Isaac POS v${version}</title>`);
    }
  };
}

export default defineConfig(({ command }) => ({
  // Por seguridad de distribución, nunca incrustar VITE_SUPABASE_URL ni VITE_SUPABASE_ANON_KEY en builds comerciales
  // salvo que el compilador autorice explícitamente VITE_ALLOW_EMBED_SUPABASE=true.
  define: {
    'import.meta.env.VITE_APP_VERSION': JSON.stringify(pkgVersion),
    ...(command === 'build' && process.env.VITE_ALLOW_EMBED_SUPABASE !== 'true'
      ? {
          'import.meta.env.VITE_SUPABASE_URL': JSON.stringify(''),
          'import.meta.env.VITE_SUPABASE_ANON_KEY': JSON.stringify('')
        }
      : {})
  },
  plugins: [
    desktopTitlePlugin(pkgVersion),
    react(),
    babel({ presets: [reactCompilerPreset()] }),
    tailwindcss()
  ],
  resolve: {
    dedupe: ['react', 'react-dom'],
    preserveSymlinks: true
  },
  server: {
    host: true,
    port: 5173,
    watch: {
      ignored: ['**/android/**', '**/dist/**', '**/dist-mobile/**', '**/.gradle/**']
    },
    proxy: {
      '/hello': 'http://localhost:3005',
      '/auth': 'http://localhost:3005',
      '/products': 'http://localhost:3005',
      '/sales': 'http://localhost:3005',
      '/customers': 'http://localhost:3005',
      '/suppliers': 'http://localhost:3005',
      '/cash': 'http://localhost:3005',
      '/reports': 'http://localhost:3005',
      '/settings': 'http://localhost:3005',
      '/sync': 'http://localhost:3005',
      '/system': 'http://localhost:3005',
      '/purchase-orders': 'http://localhost:3005',
      '/refunds': 'http://localhost:3005',
      '/users': 'http://localhost:3005',
      '/backup': 'http://localhost:3005',
      '/license': 'http://localhost:3005',
      '/expenses': 'http://localhost:3005',
      '/fiscal': 'http://localhost:3005',
      '/warehouses': 'http://localhost:3005',
      '/bi': 'http://localhost:3005',
      '/accounting': 'http://localhost:3005',
      '/payroll': 'http://localhost:3005',
      '/production': 'http://localhost:3005',
      '/collections': 'http://localhost:3005',
      '/assets': 'http://localhost:3005',
      '/stock-intelligence': 'http://localhost:3005',
      '/quotations': 'http://localhost:3005',
      '/delivery-notes': 'http://localhost:3005',
      '/invoices': 'http://localhost:3005',
      '/uploads': 'http://localhost:3005',
      '/product_images': 'http://localhost:3005',
      '/supplier_logos': 'http://localhost:3005',
      '/version.json': 'http://localhost:3005',
      '/api/app-update-info': 'http://localhost:3005',
      '/dist.zip': 'http://localhost:3005',
      '/Isaac-POS-Mobile.apk': 'http://localhost:3005',
      '/audit': 'http://localhost:3005',
      '/catalog': 'http://localhost:3005',
      '/ai': 'http://localhost:3005',
      '/public-catalog': 'http://localhost:3005',
      '/promotions': 'http://localhost:3005',
      '/stock-alerts': 'http://localhost:3005',
      '/services': 'http://localhost:3005',
      '/messages': 'http://localhost:3005',
      '/lan': 'http://localhost:3005',
      '/scanner': 'http://localhost:3005',
      '/recharges': 'http://localhost:3005',
      '/api': 'http://localhost:3005',
      '/lots': 'http://localhost:3005',
      '/whatsapp': 'http://localhost:3005',
      '/display_ads': 'http://localhost:3005',
      '/socket.io': { target: 'http://localhost:3005', ws: true }
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: ['es2023', 'chrome130'],
    cssTarget: 'chrome130',
    chunkSizeWarningLimit: 500,
    rollupOptions: {
      output: {
        manualChunks(id) {
          const normalized = id.replace(/\\/g, '/');
          if (normalized.includes('commonjsHelpers')) return 'vendor-react';
          if (!normalized.includes('/node_modules/')) return undefined;
          const rules = [
            ['vendor-react', ['/node_modules/react/', '/node_modules/react-dom/', '/node_modules/react-router/', '/node_modules/react-router-dom/', '/node_modules/@remix-run/router/', '/node_modules/scheduler/']],
            ['vendor-icons', ['/node_modules/lucide-react/']],
            ['vendor-docs', ['/node_modules/jspdf/', '/node_modules/html2canvas-pro/']],
            ['vendor-charts', ['/node_modules/recharts/']],
            ['vendor-motion', ['/node_modules/framer-motion/', '/node_modules/motion-dom/', '/node_modules/motion-utils/']],
            ['vendor-zxing', ['/node_modules/@zxing/library/']],
            ['vendor-realtime', ['/node_modules/socket.io-client/', '/node_modules/engine.io-client/', '/node_modules/socket.io-parser/']],
            ['vendor-capacitor', ['/node_modules/@capacitor/core/', '/node_modules/@capacitor/clipboard/', '/node_modules/@capgo/capacitor-updater/']],
            ['vendor-qr', ['/node_modules/qrcode/', '/node_modules/jsbarcode/']],
            ['vendor-state', ['/node_modules/zustand/']],
            ['vendor-utils', ['/node_modules/axios/', '/node_modules/date-fns/', '/node_modules/uuid/']]
          ];
          for (const [chunkName, patterns] of rules) {
            if (patterns.some((p) => normalized.includes(p))) return chunkName;
          }
          return undefined;
        }
      }
    }
  },
  optimizeDeps: {
    include: ['react', 'react-dom', 'react-router-dom']
  },
  base: './'
}));
