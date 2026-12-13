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
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              priority: 50,
              test: /[\\/]node_modules[\\/](react|react-dom|react-is|react-router|react-router-dom|@remix-run[\\/]router|scheduler|use-sync-external-store|react-compiler-runtime)[\\/]|commonjsHelpers/
            },
            {
              name: 'vendor-icons',
              priority: 30,
              test: /[\\/]node_modules[\\/]lucide-react[\\/]/
            },
            {
              name: 'vendor-motion',
              priority: 25,
              test: /[\\/]node_modules[\\/](framer-motion|motion-dom|motion-utils)[\\/]/
            },
            {
              name: 'vendor-realtime',
              priority: 25,
              test: /[\\/]node_modules[\\/](socket\.io-client|engine\.io-client|socket\.io-parser)[\\/]/
            },
            {
              name: 'vendor-capacitor',
              priority: 25,
              test: /[\\/]node_modules[\\/](@capacitor[\\/](core|clipboard)|@capgo[\\/]capacitor-updater)[\\/]/
            },
            {
              name: 'vendor-state',
              priority: 25,
              test: /[\\/]node_modules[\\/]zustand[\\/]/
            },
            {
              name: 'vendor-utils',
              priority: 20,
              test: /[\\/]node_modules[\\/](axios|date-fns|uuid)[\\/]/
            },
            {
              name: 'vendor-qr',
              priority: 15,
              test: /[\\/]node_modules[\\/](qrcode|jsbarcode)[\\/]/
            },
            {
              name: 'vendor-zxing',
              priority: 15,
              test: /[\\/]node_modules[\\/]@zxing[\\/]library[\\/]/
            },
            {
              name: 'vendor-docs',
              priority: 10,
              test: /[\\/]node_modules[\\/](jspdf|html2canvas-pro)[\\/]/
            },
            {
              name: 'vendor-charts',
              priority: 10,
              test: /[\\/]node_modules[\\/](recharts|victory-vendor|d3-[^\\/]+|@reduxjs[\\/]toolkit|react-redux|reselect|es-toolkit)[\\/]/
            }
          ]
        }
      }
    }
  },
  optimizeDeps: {
    include: ['react', 'react-dom', 'react-router-dom']
  },
  base: './'
}));
