import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const backendRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(backendRoot, '..');
const require = createRequire(import.meta.url);

function loadPlaywrightElectron() {
    const candidates = [
        'playwright-core',
        'playwright',
        '@playwright/test',
        path.join(repoRoot, 'american-pos-frontend', 'node_modules', 'playwright'),
        path.join(repoRoot, 'american-pos-frontend', 'node_modules', '@playwright', 'test')
    ];
    for (const candidate of candidates) {
        try {
            const mod = require(candidate);
            if (mod?._electron && typeof mod._electron.launch === 'function') {
                return mod._electron;
            }
        } catch {
            // Probar siguiente candidato
        }
    }
    throw new Error('No se encontró playwright/_electron en backend ni en american-pos-frontend/node_modules.');
}

function getFreePort() {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.unref();
        srv.on('error', reject);
        srv.listen(0, '127.0.0.1', () => {
            const { port } = srv.address();
            srv.close(() => resolve(port));
        });
    });
}

async function runElectronSmokeE2E() {
    const _electron = loadPlaywrightElectron();
    const electronExecutable = require(path.join(backendRoot, 'node_modules', 'electron'));
    assert.ok(typeof electronExecutable === 'string' && fs.existsSync(electronExecutable), `Binario Electron no encontrado: ${electronExecutable}`);

    const tmpUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-electron-e2e-'));
    const freePort = await getFreePort();

    const env = {
        ...process.env,
        ISAAC_TEST_ISOLATED: '1',
        USER_DATA_PATH: tmpUserData,
        DB_NAME_FORCE: process.env.DB_NAME_FORCE || 'americanpos_test',
        DISABLE_BACKGROUND_WORKERS: 'true',
        DISABLE_GPU: 'true',
        PORT: String(freePort),
        NODE_ENV: 'test',
        JWT_SECRET: process.env.JWT_SECRET || 'e2e_electron_jwt_secret_isolated_2026_safe',
        SYNC_SECRET_KEY: process.env.SYNC_SECRET_KEY || 'e2e_electron_sync_secret_isolated_2026_safe'
    };
    delete env.ELECTRON_RUN_AS_NODE;

    console.log(`[E2E Electron] Lanzando ${path.basename(electronExecutable)} en puerto aislado ${freePort} (userData: ${tmpUserData})...`);

    const electronApp = await _electron.launch({
        executablePath: electronExecutable,
        args: [
            backendRoot,
            `--user-data-dir=${tmpUserData}`,
            '--no-sandbox',
            '--disable-gpu'
        ],
        env,
        timeout: 45000
    });

    const pageErrors = [];
    const fatalConsoleErrors = [];

    try {
        const win = await electronApp.firstWindow({ timeout: 35000 });
        assert.ok(win, 'Electron no abrió ninguna BrowserWindow principal');

        win.on('pageerror', (err) => {
            pageErrors.push(err?.message || String(err));
        });
        win.on('console', (msg) => {
            if (msg.type() === 'error') {
                const txt = msg.text();
                // Ignorar avisos de red esperables cuando la BD de prueba no tiene licencia/cloud activa
                if (/Uncaught|ReferenceError|TypeError|SyntaxError/i.test(txt)) {
                    fatalConsoleErrors.push(txt);
                }
            }
        });

        await win.waitForLoadState('domcontentloaded', { timeout: 25000 });
        // Esperar dinámicamente a que React salga del splash/loader ("Verificando Licencia...") y monte controles interactivos reales
        // (en runners CI sin PostgreSQL local el fallback de /license/status puede tardar > 2.5s)
        await win.waitForFunction(
            () => document.querySelectorAll('button, input, a, select, textarea').length >= 1,
            { timeout: 25000 }
        ).catch(() => {});

        const currentUrl = win.url();
        assert.ok(
            /^https?:\/\/(localhost|127\.0\.0\.1):/i.test(currentUrl) || /^file:\/\//i.test(currentUrl),
            `URL inicial inesperada en BrowserWindow: ${currentUrl}`
        );

        // Verificar aislamiento de seguridad real (contextIsolation + preload seguro)
        const securityProbe = await win.evaluate(() => ({
            hasWindowRequire: typeof window.require !== 'undefined',
            hasWindowProcess: typeof window.process !== 'undefined',
            hasWindowBuffer: typeof window.Buffer !== 'undefined',
            hasIpcRendererExposed: typeof window.ipcRenderer !== 'undefined',
            hasElectronApi: typeof window.electronAPI === 'object' && window.electronAPI !== null,
            electronApiKeysCount: window.electronAPI ? Object.keys(window.electronAPI).length : 0,
            documentReadyState: document.readyState,
            bodyHtmlLength: document.body ? document.body.innerHTML.length : 0,
            title: document.title
        }));

        console.log('[E2E Electron] URL cargada:', currentUrl);
        console.log('[E2E Electron] Sonda de seguridad preload/contextIsolation:', JSON.stringify(securityProbe));

        assert.equal(securityProbe.hasWindowRequire, false, 'SEGURIDAD: window.require NO debe existir (nodeIntegration debe estar false)');
        assert.equal(securityProbe.hasWindowProcess, false, 'SEGURIDAD: window.process NO debe existir (contextIsolation debe estar true)');
        assert.equal(securityProbe.hasWindowBuffer, false, 'SEGURIDAD: window.Buffer NO debe existir en el renderer');
        assert.equal(securityProbe.hasIpcRendererExposed, false, 'SEGURIDAD: ipcRenderer crudo NO debe exponerse');
        assert.equal(securityProbe.hasElectronApi, true, 'preload.js debe exponer window.electronAPI vía contextBridge');
        assert.ok(securityProbe.electronApiKeysCount >= 5, `window.electronAPI expone muy pocos métodos (${securityProbe.electronApiKeysCount})`);
        assert.ok(securityProbe.bodyHtmlLength > 50, `La ventana Electron renderizó un DOM vacío (${securityProbe.bodyHtmlLength} bytes)`);

        // Verificar que la UI interactiva de React montó controles reales (Login / Setup / Activación)
        const uiProbe = await win.evaluate(() => ({
            interactiveCount: document.querySelectorAll('button, input, a, select, textarea').length,
            rootChildCount: document.getElementById('root')?.children?.length || 0,
            textSnippet: (document.body?.innerText || '').trim().slice(0, 120)
        }));
        console.log('[E2E Electron] Sonda de UI interactiva:', JSON.stringify(uiProbe));
        assert.ok(uiProbe.interactiveCount >= 1, 'La ventana Electron debe renderizar controles interactivos reales');

        // Verificar headers de seguridad HTTP (Helmet / setup efímero) en el servidor local de Electron
        if (/^http:\/\/(localhost|127\.0\.0\.1):/i.test(currentUrl)) {
            const targetUrl = currentUrl.split('#')[0];
            const res = await fetch(targetUrl);
            const xcto = res.headers.get('x-content-type-options');
            const csp = res.headers.get('content-security-policy');
            console.log('[E2E Electron] Headers HTTP embebidos:', JSON.stringify({ url: targetUrl, status: res.status, xcto, hasCsp: Boolean(csp) }));
            assert.equal(res.status, 200);
            assert.equal(xcto, 'nosniff', 'El servidor embebido debe enviar X-Content-Type-Options: nosniff');
            assert.ok(csp && csp.length > 20, 'El servidor embebido debe enviar Content-Security-Policy');
        }

        assert.equal(pageErrors.length, 0, `Se detectaron errores JS no capturados (pageerror): ${pageErrors.join(' | ')}`);
        assert.equal(fatalConsoleErrors.length, 0, `Se detectaron errores fatales de consola: ${fatalConsoleErrors.join(' | ')}`);

        // Verificar también propiedades del proceso principal de Electron
        const mainMeta = await electronApp.evaluate(async ({ app }) => ({
            appName: app.getName(),
            userData: app.getPath('userData'),
            electronVersion: process.versions.electron,
            chromeVersion: process.versions.chrome,
            nodeVersion: process.versions.node
        }));
        console.log('[E2E Electron] Proceso principal verificado:', JSON.stringify(mainMeta));
        assert.ok(
            path.resolve(mainMeta.userData).toLowerCase() === path.resolve(tmpUserData).toLowerCase(),
            `El proceso Electron no quedó aislado en tmpUserData (${mainMeta.userData})`
        );

        console.log('[E2E Electron] ✅ PASS — Arranque real de Electron + contextIsolation + preload + DOM verificados.');
    } finally {
        try {
            await Promise.race([
                electronApp.close(),
                new Promise((resolve) => setTimeout(resolve, 10000))
            ]);
        } catch {
            // Forzar cierre del proceso si queda colgando un timer del backend
            try {
                electronApp.process()?.kill();
            } catch {}
        }
        try {
            fs.rmSync(tmpUserData, { recursive: true, force: true });
        } catch {}
    }
}

runElectronSmokeE2E().catch((err) => {
    console.error('[E2E Electron] ❌ FALLO:', err);
    process.exit(1);
});
