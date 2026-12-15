const { app, BrowserWindow, dialog, session, shell, nativeImage } = require('electron');

// 🔒 Identificador AUMID de Windows para anclaje e icono de barra de tareas oficial
app.setAppUserModelId('com.isaacpos.frontend');
const path = require('path');

// Configuración de Renderizado Gráfico
// Se utiliza el motor gráfico nativo de Chromium con aceleración GPU y renderizado nítido de fuentes DirectWrite.
const osRelease = require('os').release();
const isLegacyWin = process.platform === 'win32' && /^6\./.test(osRelease);
const isWin11 = process.platform === 'win32' && parseInt((osRelease.split('.')[2] || '0'), 10) >= 22000;

if (isLegacyWin || process.env.DISABLE_GPU === 'true') {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch('disable-gpu');
    app.commandLine.appendSwitch('disable-gpu-sandbox');
    app.commandLine.appendSwitch('disable-software-rasterizer');
} else {
    app.commandLine.appendSwitch('enable-gpu-rasterization');
    app.commandLine.appendSwitch('enable-zero-copy');
    app.commandLine.appendSwitch('font-render-hinting', 'medium');
    app.commandLine.appendSwitch('enable-smooth-scrolling');
    app.commandLine.appendSwitch('enable-accelerated-2d-canvas');
    app.commandLine.appendSwitch('force_high_performance_gpu');
    const chromeMajor = parseInt(String(process.versions.chrome || '0').split('.')[0], 10) || 0;
    if (isWin11 && chromeMajor > 0 && chromeMajor < 130) {
        app.commandLine.appendSwitch('enable-features', 'CanvasOopRasterization,UseSkiaRenderer');
    } else if (isWin11) {
        app.commandLine.appendSwitch('enable-features', 'CanvasOopRasterization');
    }
}

const totalRamGb = Math.round(require('os').totalmem() / (1024 ** 3));
const is64BitArch = process.arch === 'x64' || process.arch === 'arm64';
const maxOldSpaceSizeMb = (is64BitArch && totalRamGb > 4) ? 2048 : 768;
app.commandLine.appendSwitch('js-flags', `--max-old-space-size=${maxOldSpaceSizeMb}`);
app.commandLine.appendSwitch('disable-breakpad');
app.commandLine.appendSwitch('disable-component-update');
app.commandLine.appendSwitch('disable-print-preview');
app.commandLine.appendSwitch('kiosk-printing');
app.commandLine.appendSwitch('default-background-color', 'ff070d1e');
app.commandLine.appendSwitch('disable-features', 'AutofillServerCommunication,AutofillAddressProfileSavePrompt,AutofillCreditCardUpload,PasswordManager');
app.commandLine.appendSwitch('disable-save-password-bubble');
app.commandLine.appendSwitch('disable-single-click-autofill');

// Los instaladores Windows de Isaac POS usan NSIS (no Squirrel), por lo que no requiere electron-squirrel-startup.

let mainWindow = null;
let isQuittingAfterBackup = false;
let activeServerHandle = null;
let ephemeralSetupServer = null;
let ephemeralSetupPort = null;
let pendingPgInstallContinue = null;
let startupSessionCleaned = false;
let gracefulShutdownPromise = null;
let isCleanShutdownCompleted = false;

function startEphemeralSetupServer() {
    return new Promise((resolve, reject) => {
        if (ephemeralSetupServer && ephemeralSetupPort) {
            return resolve(ephemeralSetupPort);
        }
        const http = require('http');
        const publicDir = path.join(__dirname, 'public');
        const allowedFiles = {
            '/pg-installer.html': { file: 'pg-installer.html', mime: 'text/html; charset=utf-8' },
            '/server-setup.html': { file: 'server-setup.html', mime: 'text/html; charset=utf-8' },
            '/isaac-emblem.png': { file: 'isaac-emblem.png', mime: 'image/png' },
            '/isaac-emblem-dark.png': { file: 'isaac-emblem-dark.png', mime: 'image/png' },
            '/isaac-logo-horizontal-dark.png': { file: 'isaac-logo-horizontal-dark.png', mime: 'image/png' }
        };
        const server = http.createServer((req, res) => {
            const urlPath = String(req.url || '/').split('?')[0];
            const entry = allowedFiles[urlPath];
            if (!entry) {
                res.writeHead(404);
                res.end('Not found');
                return;
            }
            const fullPath = path.join(publicDir, entry.file);
            try {
                if (!fs.existsSync(fullPath)) {
                    res.writeHead(404);
                    res.end('Missing asset');
                    return;
                }
                const data = fs.readFileSync(fullPath);
                res.writeHead(200, {
                    'Content-Type': entry.mime,
                    'Cache-Control': 'no-store',
                    'X-Content-Type-Options': 'nosniff',
                    'X-Frame-Options': 'DENY',
                    'Content-Security-Policy': "default-src 'self' 'unsafe-inline' data:; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'"
                });
                res.end(data);
            } catch (_err) {
                res.writeHead(500);
                res.end('Error');
            }
        });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            ephemeralSetupServer = server;
            ephemeralSetupPort = server.address().port;
            resolve(ephemeralSetupPort);
        });
    });
}

function stopEphemeralSetupServer() {
    if (ephemeralSetupServer) {
        try { ephemeralSetupServer.close(); } catch (_) {}
        ephemeralSetupServer = null;
        ephemeralSetupPort = null;
    }
}

// 🔒 Aislamiento hermético para pruebas automatizadas (nunca toca %APPDATA% de producción ni compite con SingleInstanceLock)
if (process.env.ISAAC_TEST_ISOLATED === '1' && process.env.USER_DATA_PATH) {
    try {
        app.setPath('userData', process.env.USER_DATA_PATH);
    } catch (_) {}
}

// 🔒 SINGLE INSTANCE LOCK: Evitar doble inicio al encender la PC o al abrir el acceso directo varias veces
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
    app.quit();
    process.exit(0);
}

app.on('second-instance', (event, commandLine, workingDirectory) => {
    // Si Windows o el usuario intentan abrir una segunda instancia del POS, enfocamos la existente
    if (mainWindow) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.focus();
    }
});

const handleEpipe = (err) => {
    if (err.code === 'EPIPE') return;
    // Rethrow other errors
    throw err;
};
process.stdout.on('error', handleEpipe);
process.stderr.on('error', handleEpipe);

// Global patch for console to prevent crashes when stdout/stderr are closed
// AND to optionally redirect all logs to our persistent desktop log file.
const LOGS_ENABLED = true;

const { formatLogMessage } = require('./utils/formatLogArgs');

const MAX_STARTUP_LOG_BYTES = 5 * 1024 * 1024;
let logStream = null;
let startupLogDir = null;
let startupLogFile = null;
let startupLogBytes = 0;

function rotateStartupLogIfNeeded() {
    if (!startupLogFile || startupLogBytes <= MAX_STARTUP_LOG_BYTES) return;
    try {
        const fs = require('fs');
        if (logStream) {
            try { logStream.end(); } catch (_endErr) {}
            logStream = null;
        }
        const rotatedLog = path.join(startupLogDir, 'pos_startup_log.old.txt');
        try { if (fs.existsSync(rotatedLog)) fs.unlinkSync(rotatedLog); } catch (_e) {}
        if (fs.existsSync(startupLogFile)) {
            fs.renameSync(startupLogFile, rotatedLog);
        }
        startupLogBytes = 0;
        logStream = fs.createWriteStream(startupLogFile, { flags: 'a' });
    } catch (_rotErr) {}
}

try {
    const fs = require('fs');
    startupLogDir = path.join(app.getPath('userData'), 'logs');
    if (!fs.existsSync(startupLogDir)) {
        fs.mkdirSync(startupLogDir, { recursive: true });
    }
    startupLogFile = path.join(startupLogDir, 'pos_startup_log.txt');
    try {
        if (fs.existsSync(startupLogFile)) {
            const stats = fs.statSync(startupLogFile);
            startupLogBytes = stats.size || 0;
            rotateStartupLogIfNeeded();
        }
    } catch (_rotErr) {}
    if (!logStream) {
        logStream = fs.createWriteStream(startupLogFile, { flags: 'a' });
    }
} catch (e) { }

function log(message) {
    if (!LOGS_ENABLED || !logStream) return;
    try {
        const timestamp = new Date().toISOString();
        const line = `[${timestamp}] ${message}\n`;
        const lineBytes = Buffer.byteLength(line, 'utf8');
        if (startupLogBytes + lineBytes > MAX_STARTUP_LOG_BYTES) {
            startupLogBytes += lineBytes;
            rotateStartupLogIfNeeded();
        } else {
            startupLogBytes += lineBytes;
        }
        if (logStream) {
            logStream.write(line);
        }
    } catch (e) { }
}

const patchConsole = (method) => {
    const original = console[method];
    console[method] = (...args) => {
        try {
            if (LOGS_ENABLED) {
                // Log to our file first (compact formatting avoids expensive pretty JSON indentation in startup/runtime)
                const msg = formatLogMessage(args, { pretty: false });
                log(`[CONSOLE.${method.toUpperCase()}] ${msg}`);
            }

            if (original) {
                original.apply(console, args);
            }
        } catch (err) {
            // Silently ignore EPIPE, log nothing to avoid recursion
            if (err.code !== 'EPIPE' && method !== 'error') {
                if (LOGS_ENABLED && logStream) {
                    try { logStream.write(`[ERR] Failed to log console.${method}: ${err.message}\n`); } catch (e) { }
                }
            }
        }
    };
};
['log', 'error', 'warn', 'info', 'debug'].forEach(patchConsole);
console.__isaacMainPatched = true;

// Asegurar fetch global en Electron 22 (Node 16) antes de operaciones de red o auto-update
try {
    require('./utils/ensureFetchPolyfill').ensureFetchPolyfill();
} catch (e) { }

// En desarrollo local cargamos .env del proyecto; en empaquetado usamos exclusivamente %APPDATA%\isaac-pos\.env
if (!app.isPackaged) {
    try {
        require('dotenv').config({ path: path.join(__dirname, '.env'), quiet: true });
    } catch (dotenvErr) {
        try {
            const fs = require('fs');
            const envPath = path.join(__dirname, '.env');
            if (fs.existsSync(envPath)) {
                const envLines = fs.readFileSync(envPath, 'utf8').split('\n');
                envLines.forEach(line => {
                    const trimmed = line.trim();
                    if (trimmed && !trimmed.startsWith('#')) {
                        const eqIdx = trimmed.indexOf('=');
                        if (eqIdx > 0) {
                            const key = trimmed.substring(0, eqIdx).trim();
                            let val = trimmed.substring(eqIdx + 1).trim();
                            if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
                            if (!process.env[key]) process.env[key] = val;
                        }
                    }
                });
            }
        } catch (e) { }
    }
}

const fs = require('fs');
const os = require('os');

try {
    log(`Starting main.js execution. UserData: ${app.getPath('userData')}`);
} catch (e) {
    // Silent fail if log fails early
}

// const { startServer } = require('./index.js'); // Moved to whenReady

async function performFastDbBackupOnly() {
    log('Fast Exit: Running PostgreSQL database backup...');
    try {
        const userDataPath = app.getPath('userData');
        const { performPostgresBackup } = require('./utils/sqliteBackupHelper');
        const backupFile = await performPostgresBackup(userDataPath);
        log(`Fast Exit: PostgreSQL backup completed: ${backupFile}`);
        return true;
    } catch (dbErr) {
        log(`Error in fast PostgreSQL backup: ${dbErr.message}`);
        return false;
    }
}

/**
 * Performs an automatic backup of both:
 * 1. PostgreSQL dump (auto-backups/)
 * 2. Master Snapshot (.zip with PostgreSQL dump, product images & supplier logos in backups/)
 */
async function performAutoBackup() {
    log('Auto-backup: Initiating automatic dual backups (PostgreSQL Dump + Master Snapshot)...');
    try {
        const userDataPath = app.getPath('userData');
        const { performPostgresBackup } = require('./utils/sqliteBackupHelper');
        const { createMasterSnapshot } = require('./utils/snapshotHelper');

        log('Running 1/2: PostgreSQL backup...');
        try {
            const backupFile = await performPostgresBackup(userDataPath);
            log(`PostgreSQL backup completed: ${backupFile}`);
        } catch (dbErr) {
            log(`Error in atomic DB backup: ${dbErr.message}`);
        }

        log('Running 2/2: Master Snapshot (.zip with images & logos)...');
        try {
            const snapshotFile = await createMasterSnapshot(userDataPath);
            log(`Master Snapshot completed: ${snapshotFile}`);
        } catch (snapErr) {
            log(`Warning: Master snapshot non-fatal error: ${snapErr.message}`);
        }

        log('Auto-backup sequence completed successfully.');
        return true;
    } catch (err) {
        log(`Auto-backup error: ${err.message}`);
        console.error('Auto-backup failed:', err);
        return false;
    }
}

async function performGracefulShutdown() {
    if (gracefulShutdownPromise) return gracefulShutdownPromise;
    gracefulShutdownPromise = (async () => {
        stopEphemeralSetupServer();
        if (!activeServerHandle) {
            isCleanShutdownCompleted = true;
            return;
        }
        try {
            const backupTimeout = new Promise(resolve => setTimeout(() => resolve(false), 8000));
            const success = await Promise.race([performFastDbBackupOnly(), backupTimeout]);
            log(`Fast auto-backup result: ${success ? 'SUCCESS' : 'FAILED/TIMEOUT'}.`);
        } catch (bkErr) {
            log(`Warning during exit backup: ${bkErr.message}`);
        }

        if (activeServerHandle && typeof activeServerHandle.stopServer === 'function') {
            try {
                log('Stopping backend server and background workers cleanly...');
                const stopTimeout = new Promise(resolve => setTimeout(resolve, 4000));
                await Promise.race([activeServerHandle.stopServer(), stopTimeout]);
                log('Backend server stopped cleanly.');
            } catch (stopErr) {
                log(`Warning during stopServer: ${stopErr.message}`);
            }
        }
        isCleanShutdownCompleted = true;
    })();
    return gracefulShutdownPromise;
}

function createWindow(serverPort) {
    log(`Entering createWindow function. serverPort: ${serverPort}`);
    const loadTargetUrl = () => {
        if (mainWindow && !mainWindow.isDestroyed() && serverPort) {
            log(`Redirecting existing window to http://localhost:${serverPort}`);
            mainWindow.loadURL(`http://localhost:${serverPort}`);
        }
    };

    if (serverPort && !startupSessionCleaned) {
        startupSessionCleaned = true;
        // Limpiar únicamente cookies de sesión sin destruir el caché de Service Workers ni bloquear la carga
        session.defaultSession.clearStorageData({ storages: ['cookies'] }).then(() => {
            log('Session cookies cleared cleanly once on startup.');
        }).catch(() => {}).finally(() => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                loadTargetUrl();
            }
        });
        if (mainWindow && !mainWindow.isDestroyed()) {
            return;
        }
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
        loadTargetUrl();
        return;
    }

    // Resolver icono oficial de la aplicación en alta definición (priorizar .ico externo y contenedor nativo)
    let resolvedAppIcon = null;
    try {
        const externalIco = path.join(path.dirname(app.getPath('exe')), 'app_icon_fhd.ico');
        const internalIco = path.join(__dirname, 'build', 'icon.ico');
        const fallbackFavicon = path.join(__dirname, 'public', 'favicon.ico');
        const emblemPng = path.join(__dirname, 'public', 'isaac-emblem.png');
        
        let chosenIconPath = null;
        if (fs.existsSync(externalIco)) {
            chosenIconPath = externalIco;
        } else if (fs.existsSync(internalIco)) {
            chosenIconPath = internalIco;
        } else if (fs.existsSync(fallbackFavicon)) {
            chosenIconPath = fallbackFavicon;
        } else if (fs.existsSync(emblemPng)) {
            chosenIconPath = emblemPng;
        }

        if (chosenIconPath) {
            resolvedAppIcon = nativeImage.createFromPath(chosenIconPath);
        }
    } catch (_icoErr) {
        resolvedAppIcon = path.join(__dirname, 'public', 'isaac-emblem.png');
    }

    const windowOptions = {
        width: 1200,
        height: 800,
        minWidth: 1024,
        minHeight: 728,
        resizable: true,
        maximizable: true,
        minimizable: true,
        fullscreenable: true,
        backgroundColor: '#070d1e',
        icon: resolvedAppIcon,
        webPreferences: {
            nodeIntegration: false,
            contextIsolation: true,
            sandbox: true,
            preload: path.join(__dirname, 'preload.js'),
            scrollBounce: false,
            webviewTag: true
        },
        autoHideMenuBar: true,
        show: false
    };

    if (isWin11) {
        try {
            // native frame
        } catch (e) {}
    }

    mainWindow = new BrowserWindow(windowOptions);
    try {
        mainWindow.setResizable(true);
        mainWindow.setMaximizable(true);
        if (resolvedAppIcon && typeof mainWindow.setIcon === 'function') {
            mainWindow.setIcon(resolvedAppIcon);
        }
    } catch (_) {}

    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
        try {
            const parsed = new URL(url);
            const isLocal = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
            const cleanHash = String(parsed.hash || '').toLowerCase();
            const cleanPath = String(parsed.pathname || '').toLowerCase();
            const isCustomerDisplayRoute = isLocal && (
                cleanHash.startsWith('#/display') ||
                cleanHash.startsWith('#/customer-display') ||
                cleanPath === '/display' ||
                cleanPath === '/customer-display'
            );
            if (isCustomerDisplayRoute) {
                return {
                    action: 'allow',
                    overrideBrowserWindowOptions: {
                        width: 1280,
                        height: 720,
                        autoHideMenuBar: true,
                        backgroundColor: '#070d1e',
                        icon: resolvedAppIcon,
                        webPreferences: {
                            nodeIntegration: false,
                            contextIsolation: true,
                            sandbox: true
                        }
                    }
                };
            }
        } catch (_) {}
        if (url.startsWith('http:') || url.startsWith('https:')) {
            shell.openExternal(url);
        }
        return { action: 'deny' };
    });

    // 🔒 SEGURIDAD: Interceptar navegación en el frame principal (Prevenir navegación forzada externa)
    mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
        try {
            const parsedUrl = new URL(navigationUrl);
            const isLocal = (parsedUrl.hostname === 'localhost' || parsedUrl.hostname === '127.0.0.1') || parsedUrl.protocol === 'file:';
            if (!isLocal) {
                event.preventDefault();
                log(`[SECURITY] Intercepted navigation to untrusted URL: ${navigationUrl}`);
                if (navigationUrl.startsWith('http:') || navigationUrl.startsWith('https:')) {
                    shell.openExternal(navigationUrl);
                }
            }
        } catch (e) {
            event.preventDefault();
            log(`[SECURITY] Prevented navigation to malformed URL: ${navigationUrl}`);
        }
    });

    // 🔒 SEGURIDAD: Prevenir apertura de DevTools, recargas y atajo F1
    mainWindow.webContents.on('before-input-event', (event, input) => {
        // Bloquear F1 nativo en todo el sistema para evitar ayuda del OS y acciones no deseadas
        if (input.key === 'F1') {
            event.preventDefault();
            return;
        }

        if (app.isPackaged) {
            const isDevTools = (input.control && input.shift && input.key.toLowerCase() === 'i');
            // F5 y F12 son teclas operativas esenciales del POS (F5: Pausar/Espera, F12: Modo de Cobro)
            const isReload = (input.control && input.key.toLowerCase() === 'r') || (input.control && input.key === 'F5');
            if (isDevTools || isReload) {
                event.preventDefault();
            }
        }
    });

    mainWindow.once('ready-to-show', () => {
        log('Window ready-to-show event fired.');
        if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.setResizable(true);
            mainWindow.setMaximizable(true);
            mainWindow.show();
            mainWindow.maximize();
        }
    });

    // Deshabilitar y eliminar por completo la barra de menú nativa (Archivo, Editar, Ver, Ayuda) para modo POS Kiosco limpio
    const { Menu } = require('electron');
    Menu.setApplicationMenu(null);
    if (mainWindow) {
        mainWindow.removeMenu();
        mainWindow.setMenuBarVisibility(false);
    }

    // Cargar el splash screen oscuro de inmediato (0.1s response time) y cambiar al servidor HTTP al estar listo.
    // Se inyecta vía data:text/html desde fs.readFileSync (compatible con Electron 45 + Fuse grantFileProtocolExtraPrivileges=false
    // para evitar ERR_FILE_NOT_FOUND al abrir file://.../app.asar/public/splash.html).
    const indexPath = path.join(__dirname, 'public', 'index.html');
    const splashFile = path.join(__dirname, 'public', 'splash.html');

    const loadSplashViaDataUrl = (filePath) => {
        try {
            let html = fs.readFileSync(filePath, 'utf8');
            const publicDir = path.dirname(filePath);
            const logoCandidates = ['isaac-logo-horizontal-dark.png', 'isaac-emblem-dark.png', 'isaac-emblem.png'];
            for (const logoName of logoCandidates) {
                const candidatePath = path.join(publicDir, logoName);
                if (fs.existsSync(candidatePath)) {
                    const b64 = fs.readFileSync(candidatePath).toString('base64');
                    html = html.replace(/src="isaac-logo-horizontal-dark\.png"/g, `src="data:image/png;base64,${b64}"`);
                    break;
                }
            }
            html = html
                .replace(/<link[^>]+href="favicon\.ico"[^>]*>/gi, '')
                .replace(/<link[^>]+href="assets\/icon\.png"[^>]*>/gi, '');
            return mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch((err) => {
                if (err && err.code !== 'ERR_ABORTED') {
                    log(`[Splash] Aviso cargando splash inline: ${err.message}`);
                }
            });
        } catch (splashErr) {
            log(`[Splash] No se pudo leer splash.html para carga inline: ${splashErr.message}`);
            return null;
        }
    };

    if (serverPort) {
        const url = `http://localhost:${serverPort}`;
        mainWindow.loadURL(url, { extraHeaders: 'pragma: no-cache\n' }).catch(() => {});
    } else if (fs.existsSync(splashFile)) {
        loadSplashViaDataUrl(splashFile);
    } else if (fs.existsSync(indexPath)) {
        mainWindow.loadFile(indexPath).catch(() => {});
    } else {
        mainWindow.loadURL('http://localhost:3005', { extraHeaders: 'pragma: no-cache\n' }).catch(() => {});
    }

    mainWindow.webContents.on('did-finish-load', () => {
        log('Page loaded successfully.');
    });

    mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription) => {
        log(`FAILED TO LOAD: ${errorCode} - ${errorDescription}`);
    });

    mainWindow.webContents.on('render-process-gone', (_event, details) => {
        const reason = details && details.reason ? details.reason : 'unknown';
        const exitCode = details && typeof details.exitCode === 'number' ? details.exitCode : -1;
        log(`Renderer process gone (reason=${reason}, exitCode=${exitCode}).`);
        if (reason === 'clean-exit') return;
        log('Attempting automatic renderer recovery...');
        setTimeout(() => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.reload();
            }
        }, 1000);
    });

    mainWindow.on('closed', function () {
        log('Window closed.');
        mainWindow = null;
    });

    // --- AUTO-BACKUP & GRACEFUL SHUTDOWN ON CLOSE ---
    mainWindow.on('close', (event) => {
        if (!isQuittingAfterBackup) {
            event.preventDefault();
            isQuittingAfterBackup = true;
            log('Window close intercepted. Running fast DB backup and graceful server shutdown...');

            performGracefulShutdown().finally(() => {
                if (mainWindow && !mainWindow.isDestroyed()) {
                    mainWindow.destroy();
                }
                app.quit();
            });
        }
    });
}

const autoLaunchManager = require('./utils/autoLaunchManager');

function getAutoLaunchPreference() {
    return autoLaunchManager.getAutoLaunchPreference(app.getPath('userData'));
}

async function configureAutoLaunch(enabled = true) {
    return autoLaunchManager.configureWindowsAutoLaunch(enabled, {
        userDataPath: app.getPath('userData'),
        isPackaged: app.isPackaged,
        processExecPath: process.execPath,
        app,
        logFn: log
    });
}


let ipcHandlersInitialized = false;
function setupIpcHandlers() {
    if (ipcHandlersInitialized) return;
    ipcHandlersInitialized = true;

    // --- IPC Hardware Hub ---
    const { ipcMain } = require('electron');

    // Validación estricta anti-falsificación de IPC: Garantiza que la llamada provenga del webContents legítimo
    const verifyIpcSender = (event) => {
        if (event.sender !== mainWindow?.webContents) {
            log('Acceso IPC denegado: El emisor no coincide con la ventana principal de la aplicación.');
            return false;
        }
        const url = event.senderFrame?.url;
        if (!url || (
            !url.startsWith('http://localhost:') &&
            !url.startsWith('https://localhost:') &&
            !url.startsWith('http://127.0.0.1:') &&
            !url.startsWith('https://127.0.0.1:') &&
            !url.startsWith('http://[::1]:') &&
            !url.startsWith('https://[::1]:') &&
            !url.startsWith('file://')
        )) {
            log('Acceso IPC denegado por origen de URL no autorizado: ' + url);
            return false;
        }
        return true;
    };

    // Verifica sesión JWT activa desde la cookie httpOnly de Electron (evita uso de IPC sensibles por XSS/sesión anónima)
    const getAuthenticatedIpcUser = async () => {
        try {
            const secrets = [process.env.JWT_SECRET, process.env.LEGACY_HMAC_SECRET].filter(Boolean);
            if (secrets.length === 0) return null;
            const cookies = await session.defaultSession.cookies.get({ name: 'authToken' });
            if (!Array.isArray(cookies) || cookies.length === 0) return null;
            const jwt = require('jsonwebtoken');
            for (const c of cookies) {
                if (!c || !c.value) continue;
                for (const secret of secrets) {
                    try {
                        const decoded = jwt.verify(c.value, secret, { algorithms: ['HS256'] });
                        if (decoded && (decoded.id || decoded.userId)) {
                            return decoded;
                        }
                    } catch (_) {}
                }
            }
        } catch (_) {}
        return null;
    };

    const isPrivilegedIpcRole = (user) => {
        if (!user) return false;
        const role = String(user.role || '').toLowerCase().trim();
        return ['admin', 'superadmin', 'owner', 'dueño', 'dueno', 'supervisor', 'gerente'].includes(role) ||
            user?.permissions?.canManageSettings === true;
    };

    ipcMain.on('get-machine-id-sync', (event) => {
        if (!verifyIpcSender(event)) {
            event.returnValue = null;
            return;
        }
        try {
            const hardwareIdentity = require('./utils/hardware-id');
            if (hardwareIdentity.cachedHwid && hardwareIdentity.cachedHwid.startsWith('POS-')) {
                event.returnValue = hardwareIdentity.cachedHwid;
                return;
            }
            const fsSync = require('fs');
            if (fsSync.existsSync(hardwareIdentity.hwidPath)) {
                event.returnValue = fsSync.readFileSync(hardwareIdentity.hwidPath, 'utf8').trim() || ('POS-' + os.hostname().toUpperCase().replace(/[^A-Z0-9]/g, ''));
            } else {
                event.returnValue = null;
            }
        } catch (e) {
            event.returnValue = null;
        }
    });

    ipcMain.on('get-station-identity-sync', (event) => {
        if (!verifyIpcSender(event)) {
            event.returnValue = null;
            return;
        }
        try {
            const hardwareIdentity = require('./utils/hardware-id');
            const DbConfigManager = require('./config/dbConfigManager');
            const fsSync = require('fs');
            let hwid = fsSync.existsSync(hardwareIdentity.hwidPath)
                ? fsSync.readFileSync(hardwareIdentity.hwidPath, 'utf8').trim()
                : '';
            if (!hwid) hwid = 'POS-' + os.hostname().toUpperCase().replace(/[^A-Z0-9]/g, '');
            const dbCfg = DbConfigManager.getConfig();
            event.returnValue = {
                hwid,
                hostname: os.hostname(),
                mode: (dbCfg && dbCfg.mode) ? dbCfg.mode : 'server'
            };
        } catch (e) {
            event.returnValue = {
                hwid: 'POS-' + os.hostname().toUpperCase().replace(/[^A-Z0-9]/g, ''),
                hostname: os.hostname(),
                mode: 'server'
            };
        }
    });

    ipcMain.handle('get-auto-launch', async (event) => {
        if (!verifyIpcSender(event)) return false;
        try {
            return await autoLaunchManager.getWindowsAutoLaunchStatus({
                userDataPath: app.getPath('userData'),
                app
            });
        } catch (err) {
            log(`Error getting auto-launch: ${err.message}`);
            return false;
        }
    });

    ipcMain.handle('set-auto-launch', async (event, enabled) => {
        if (!verifyIpcSender(event)) return { success: false, error: 'Origen no autorizado' };
        const ipcUser = await getAuthenticatedIpcUser();
        if (!isPrivilegedIpcRole(ipcUser)) {
            log('[SECURITY] Bloqueado IPC set-auto-launch sin rol privilegiado.');
            return { success: false, error: 'Se requiere sesión de Administrador para configurar el autoinicio.' };
        }
        try {
            return await configureAutoLaunch(enabled);
        } catch (err) {
            log(`Error setting auto-launch: ${err.message}`);
            return { success: false, error: err.message };
        }
    });

    const { registerHardwareIpc } = require('./electron/hardwareIpc');
    const { registerUpdaterIpc } = require('./electron/updaterIpc');
    const { registerSystemIpc } = require('./electron/systemIpc');

    registerHardwareIpc({
        ipcMain,
        BrowserWindow,
        getMainWindow: () => mainWindow,
        verifyIpcSender,
        getAuthenticatedIpcUser,
        log
    });

    registerUpdaterIpc({
        app,
        ipcMain,
        dialog,
        shell,
        getMainWindow: () => mainWindow,
        verifyIpcSender,
        getAuthenticatedIpcUser,
        isPrivilegedIpcRole,
        performGracefulShutdown,
        markQuittingAfterBackup: () => { isQuittingAfterBackup = true; },
        log
    });

    registerSystemIpc({
        app,
        ipcMain,
        dialog,
        getMainWindow: () => mainWindow,
        getActiveServerHandle: () => activeServerHandle,
        getEphemeralSetupPort: () => ephemeralSetupPort,
        startEphemeralSetupServer,
        stopEphemeralSetupServer,
        consumePendingPgInstallContinue: () => {
            const fn = pendingPgInstallContinue;
            pendingPgInstallContinue = null;
            return fn;
        },
        verifyIpcSender,
        getAuthenticatedIpcUser,
        isPrivilegedIpcRole,
        log
    });
}


app.whenReady().then(async () => {
    // Inicializar manejadores IPC una sola vez
    setupIpcHandlers();

    // Interceptar aperturas de ventanas nuevas (target="_blank") y adjuntos <webview>
    const isAllowedMovilwayUrl = (rawUrl) => {
        const src = String(rawUrl || '').trim();
        if (!src || src === 'about:blank') return true;
        try {
            const parsed = new URL(src);
            const host = parsed.hostname.toLowerCase();
            return parsed.protocol === 'https:' && (
                host === 'movilway.net' || host.endsWith('.movilway.net') ||
                host === 'movilway.com' || host.endsWith('.movilway.com')
            );
        } catch (_) {
            return false;
        }
    };

    app.on('web-contents-created', (event, contents) => {
        if (typeof contents.getType === 'function' && contents.getType() === 'webview') {
            contents.on('will-navigate', (navEvent, targetUrl) => {
                if (!isAllowedMovilwayUrl(targetUrl)) {
                    log(`[SECURITY] Bloqueada navegación de <webview> hacia origen no autorizado: ${targetUrl}`);
                    navEvent.preventDefault();
                }
            });
        }

        contents.on('will-attach-webview', (waEvent, webPreferences, params) => {
            delete webPreferences.preload;
            delete webPreferences.preloadURL;
            webPreferences.nodeIntegration = false;
            webPreferences.nodeIntegrationInSubFrames = false;
            webPreferences.contextIsolation = true;
            webPreferences.sandbox = true;
            webPreferences.webSecurity = true;

            const src = String(params?.src || '').trim();
            if (!isAllowedMovilwayUrl(src)) {
                log(`[SECURITY] Bloqueado <webview> hacia origen no autorizado: ${src}`);
                waEvent.preventDefault();
            }
        });

        contents.setWindowOpenHandler(({ url }) => {
            try {
                const parsed = new URL(url);
                if (['http:', 'https:', 'mailto:', 'whatsapp:'].includes(parsed.protocol)) {
                    require('electron').shell.openExternal(url);
                }
            } catch (_e) {}
            return { action: 'deny' };
        });
    });

    // 1. Obtener ruta de datos persistente de Electron
    const userDataPath = app.getPath('userData');
    console.log('Ruta de datos de usuario:', userDataPath);
    process.env.USER_DATA_PATH = userDataPath;
    log('Set USER_DATA_PATH env var.');

    try {
        // 2. Mostrar ventana principal de inmediato con pantalla de carga Splash ANTES de cualquier bóveda DPAPI o BD
        createWindow();
        await new Promise((resolve) => setImmediate(resolve));

        // 🔒 Bóveda DPAPI para secretos de instancia (usa sidecar safeStorage en Electron para < 1ms tras el primer run)
        const userEnvPath = path.join(userDataPath, '.env');
        try {
            const SecretVault = require('./config/secretVault');
            const vaultStatus = SecretVault.provisionAndLoadSecrets({
                baseDir: userDataPath,
                requiredKeys: ['JWT_SECRET', 'LEGACY_HMAC_SECRET', 'SYNC_SECRET_KEY', 'BACKUP_ENCRYPTION_KEY', 'AUDIT_HMAC_SECRET'],
                candidateEnvPaths: [userEnvPath],
                migrateEnvPaths: [userEnvPath],
                stripMigratedEnv: true
            });
            log(`SecretVault activo (${vaultStatus.scheme || 'existing'}): ${vaultStatus.totalSecrets} secreto(s) cifrado(s) en ${vaultStatus.vaultPath}`);
            if (vaultStatus.strippedFiles.length > 0) {
                log(`Secretos heredados migrados desde UserData .env hacia bóveda DPAPI y removidos de texto plano.`);
            }
        } catch (vaultErr) {
            log(`Aviso inicializando SecretVault DPAPI: ${vaultErr.message}`);
            if (fs.existsSync(userEnvPath)) {
                require('dotenv').config({ path: userEnvPath });
            }
            const cryptoFallback = require('crypto');
            for (const k of ['JWT_SECRET', 'LEGACY_HMAC_SECRET', 'SYNC_SECRET_KEY', 'BACKUP_ENCRYPTION_KEY', 'AUDIT_HMAC_SECRET']) {
                if (!process.env[k] || String(process.env[k]).trim().length === 0) {
                    process.env[k] = cryptoFallback.randomBytes(32).toString('hex');
                }
            }
        }

        // Sincronizar autoinicio único en Windows de forma totalmente asíncrona y no bloqueante
        const desiredAutoLaunch = getAutoLaunchPreference();
        setImmediate(() => {
            configureAutoLaunch(desiredAutoLaunch).catch((alErr) => {
                log(`Notice configuring async auto-launch: ${alErr.message}`);
            });
        });

        log('Checking user media directories...');
        const imagesPath = path.join(userDataPath, 'product_images');
        let sourceImages = path.join(__dirname, 'product_images');
        if (app.isPackaged) {
            sourceImages = path.join(__dirname.replace('app.asar', 'app.asar.unpacked'), 'product_images');
        }

        if (!fs.existsSync(imagesPath)) {
            log('Creating product_images directory in UserData...');
            fs.mkdirSync(imagesPath, { recursive: true });
        }

        // Auto-migración desde 'americanpos' a 'isaac-pos' si existen datos previos (en segundo plano tras abrir el Splash)
        const legacyAppData = path.join(process.env.APPDATA || '', 'americanpos');
        if (fs.existsSync(legacyAppData) && legacyAppData !== userDataPath) {
            setImmediate(() => {
                const legacyImages = path.join(legacyAppData, 'product_images');
                if (fs.existsSync(legacyImages)) {
                    try {
                        const currentImgs = fs.existsSync(imagesPath) ? fs.readdirSync(imagesPath) : [];
                        if (currentImgs.length === 0) {
                            fs.cpSync(legacyImages, imagesPath, { recursive: true });
                            log('[Migration] Migradas imágenes de productos desde americanpos a isaac-pos');
                        }
                    } catch (e) {
                        log(`[Migration] Error copiando imágenes legacy: ${e.message}`);
                    }
                }
                const legacyInvoices = path.join(legacyAppData, 'invoices');
                const invoicesPath = path.join(userDataPath, 'invoices');
                if (fs.existsSync(legacyInvoices) && !fs.existsSync(invoicesPath)) {
                    try {
                        fs.cpSync(legacyInvoices, invoicesPath, { recursive: true });
                    } catch (e) {}
                }
            });
        }

        // 🔒 Cargar configuración de base de datos activa antes de inicializar servicios
        let activeDbConfig = null;
        try {
            const DbConfigManager = require('./config/dbConfigManager');
            activeDbConfig = DbConfigManager.getConfig();
            log(`[DB Config] Modo: ${activeDbConfig.mode} | Destino: ${activeDbConfig.host}:${activeDbConfig.port}`);
        } catch (dbCfgErr) {
            log(`[DB Config] Aviso cargando configuración: ${dbCfgErr.message}`);
        }

        const isClientTerminal = (activeDbConfig && activeDbConfig.mode === 'client') || process.env.POS_NODE_ROLE === 'LAN_SPOKE';
        const dialect = 'postgres';

        const bootBackendRuntime = () => {
            // Pre-calentar el HWID físico de la estación en paralelo para que get-machine-id-sync
            // devuelva POS-<UUID> desde el primer frame incluso en instalaciones nuevas
            let hwidWarmupPromise = Promise.resolve(null);
            if (!isClientTerminal) {
                try {
                    const hardwareIdentity = require('./utils/hardware-id');
                    hwidWarmupPromise = hardwareIdentity.getStableNetId().catch((hwidErr) => {
                        log(`[HWID] Aviso pre-calentando HWID: ${hwidErr.message}`);
                        return null;
                    });
                } catch (_) {}
            }

            // Lanzar verificación/inicio de PostgreSQL EN PARALELO con carga de Express/index.js para no bloquear el puerto HTTP
            let pgReadyPromise = Promise.resolve(true);
            if (dialect === 'postgres' && !isClientTerminal) {
                log('Verifying PostgreSQL instance status for Main Server (parallel)...');
                const { ensurePostgresRunning } = require('./utils/postgresLauncher');
                pgReadyPromise = ensurePostgresRunning().catch((pgLaunchErr) => {
                    log(`[Main] Warning checking PostgreSQL launcher: ${pgLaunchErr.message}`);
                    return false;
                });
            } else if (isClientTerminal) {
                log('[Main] Terminal iniciada en modo Caja Secundaria (Cliente LAN). Verificación de PostgreSQL local omitida.');
            }

            log('Attempting to require ./index.js');
            // 3. Iniciar el servidor Express en paralelo mientras PostgreSQL termina de verificarse
            const { startServer } = require('./index.js');
            log('./index.js requires successfully.');

            const rawPort = process.env.PORT || "3005,5005,8080";
            const ports = rawPort.toString().split(',').map(p => p.trim());

            startServer(ports, userDataPath).then(async (serverHandle) => {
            activeServerHandle = serverHandle;
            if (isQuittingAfterBackup || gracefulShutdownPromise) {
                log('Shutdown requested before server startup completed. Stopping server cleanly...');
                serverHandle.stopServer().catch(() => {});
                return;
            }
            // Si es primera ejecución sin .hwid_sticky aún, esperar hasta 1.5s a que termine el warmup
            if (!isClientTerminal) {
                await Promise.race([
                    hwidWarmupPromise,
                    new Promise((resolve) => setTimeout(resolve, 1500))
                ]);
            }
            const { mainPort, dbInitPromise } = serverHandle;
            log(`Servidor iniciado en múltiples puertos. Principal: ${mainPort}`);
            createWindow(mainPort);

            const loadServerSetupPage = async (portCandidate = null) => {
                if (!mainWindow || mainWindow.isDestroyed()) {
                    createWindow();
                }
                if (!mainWindow || mainWindow.isDestroyed()) return;
                const activePort = portCandidate || activeServerHandle?.mainPort;
                if (activePort) {
                    try {
                        await mainWindow.loadURL(`http://127.0.0.1:${activePort}/server-setup.html`);
                        return;
                    } catch (_httpSetupErr) {}
                }
                const setupFile = path.join(__dirname, 'public', 'server-setup.html');
                if (fs.existsSync(setupFile)) {
                    try {
                        const setupHtml = fs.readFileSync(setupFile, 'utf8');
                        await mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(setupHtml)}`);
                        return;
                    } catch (_dataErr) {}
                    mainWindow.loadFile(setupFile).catch(() => {});
                }
            };

            // Resiliencia: si Postgres acaba de instalarse o ya quedó listo tras el arranque paralelo, reiniciar limpio
            // para conectar con las credenciales activas en db-config.json; solo si sigue fallando mostrar Asistente.
            Promise.all([pgReadyPromise, dbInitPromise]).then(async ([pgOk, dbOk]) => {
                if (dbOk === false && !isQuittingAfterBackup && !gracefulShutdownPromise) {
                    let freshlyInstalled = false;
                    try {
                        const { wasPostgresFreshlyInstalled } = require('./utils/postgresLauncher');
                        freshlyInstalled = Boolean(pgOk && typeof wasPostgresFreshlyInstalled === 'function' && wasPostgresFreshlyInstalled());
                    } catch (_) {}
                    if (freshlyInstalled) {
                        log('[Resilient Startup] PostgreSQL 16 recién instalado; reiniciando Isaac POS para conectar automáticamente...');
                        app.relaunch();
                        app.exit(0);
                        return;
                    }
                    if (pgOk) {
                        try {
                            const DbConfigManager = require('./config/dbConfigManager');
                            const probe = await DbConfigManager.testConnection();
                            if (probe && probe.success) {
                                log('[Resilient Startup] PostgreSQL ya responde tras arranque en paralelo; reiniciando Isaac POS para conectar automáticamente...');
                                app.relaunch();
                                app.exit(0);
                                return;
                            }
                        } catch (_) {}
                    }
                    log(`[Resilient Startup] BD no disponible tras arranque paralelo; redirigiendo a Asistente de Servidor (puerto ${mainPort})...`);
                    loadServerSetupPage(mainPort);
                }
            }).catch(() => {});

            // Background async tasks after window is open
            setImmediate(async () => {
                // Bootstrap: Sync images from bundle to userData
                try {
                    if (fs.existsSync(sourceImages)) {
                        const bundleImages = fs.readdirSync(sourceImages).filter(f => f !== '.gitkeep');
                        let syncCount = 0;
                        bundleImages.forEach(file => {
                            const srcPath = path.join(sourceImages, file);
                            const destPath = path.join(imagesPath, file);
                            if (!fs.existsSync(destPath)) {
                                fs.copyFileSync(srcPath, destPath);
                                syncCount++;
                            }
                        });
                        if (syncCount > 0) log(`Image sync complete: ${syncCount} copied.`);
                    }
                } catch (imgErr) {
                    log(`Warning during images bootstrap: ${imgErr.message}`);
                }
            });

            // AUTO-RELINK diferido 15s tras dbInitPromise y usando solo columnas mínimas
            const relinkTimer = setTimeout(async () => {
                if (isQuittingAfterBackup) return;
                try {
                    if (dbInitPromise) await dbInitPromise;
                    const files = fs.existsSync(imagesPath) ? fs.readdirSync(imagesPath) : [];
                    if (files.length === 0) return;
                    const { Product } = require('./database/models');
                    const { runWithTenantContext } = require('./database/tenantContext');
                    await runWithTenantContext({ companyId: '', userId: 'system-autorelink', isSuperAdmin: true }, async () => {
                        const products = await Product.findAll({
                            where: { imageUri: [null, ''] },
                            attributes: ['id', 'name', 'imageUri'],
                            raw: true
                        });
                        if (products.length > 0) {
                            let count = 0;
                            for (const p of products) {
                                const sanitized = String(p.name || '').replace(/[^a-z0-9]/gi, '_').toLowerCase();
                                if (!sanitized) continue;
                                const match = files.find(f => f.startsWith(sanitized));
                                if (match) {
                                    await Product.update({ imageUri: `/product_images/${match}` }, { where: { id: p.id } });
                                    count++;
                                }
                            }
                            if (count > 0) log(`Auto-relink: Successfully linked ${count} products.`);
                        }
                    });
                } catch (relErr) {
                    log(`Warning during auto-relink: ${relErr.message}`);
                }
            }, 15000);
            if (typeof relinkTimer.unref === 'function') relinkTimer.unref();

            // Programar respaldo automático doble en segundo plano cada 4 horas mientras el POS está abierto 24/7
            const autoBackupTimer = setInterval(() => {
                log('Ejecutando respaldo automático doble periódico cada 4 horas en segundo plano...');
                performAutoBackup().catch(e => log(`Error en auto-backup periódico: ${e.message}`));
            }, 4 * 60 * 60 * 1000);
            if (typeof autoBackupTimer.unref === 'function') autoBackupTimer.unref();

            // Verificación automática diferida de actualizaciones a los 10s (solo si existe app-update.yml empaquetado)
            const updTimer = setTimeout(() => {
                if (isQuittingAfterBackup) return;
                const appUpdateYml = path.join(process.resourcesPath || '', 'app-update.yml');
                if (app.isPackaged && !fs.existsSync(appUpdateYml)) {
                    return;
                }
                const updater = typeof global.__getIsaacAutoUpdater === 'function' ? global.__getIsaacAutoUpdater() : null;
                if (updater) {
                    if (typeof global.__setIsaacSilentUpdateCheck === 'function') {
                        global.__setIsaacSilentUpdateCheck(true);
                    }
                    log('Verificación automática de actualizaciones iniciada (10s post-arranque)...');
                    updater.checkForUpdatesAndNotify().catch(e => {
                        if (typeof global.__setIsaacSilentUpdateCheck === 'function') {
                            global.__setIsaacSilentUpdateCheck(false);
                        }
                        log(`Notice auto-update check: ${e.message}`);
                    });
                }
            }, 10000);
            if (typeof updTimer.unref === 'function') updTimer.unref();
        }).catch(err => {
            log(`Aviso / Error al iniciar el servidor: ${err.message}\n${err.stack}`);
            console.error('Aviso / Error al iniciar el servidor:', err.message);

            // Si el error es por base de datos inalcanzable, conexión rechazada o timeout:
            // ¡NO CERRAR LA APLICACIÓN! Cargar el asistente visual de configuración de servidor.
            const isDbConnError = err.code === 'ERR_DB_UNREACHABLE' || 
                err.code === 'ECONNREFUSED' || 
                err.name === 'SequelizeConnectionRefusedError' ||
                err.name === 'SequelizeConnectionError' ||
                err.name === 'SequelizeHostNotFoundError' ||
                (err.message && (err.message.includes('ECONNREFUSED') || err.message.includes('timeout expired') || err.message.includes('base de datos') || err.message.includes('PostgreSQL')));

            const setupFile = path.join(__dirname, 'public', 'server-setup.html');

            if (isDbConnError && fs.existsSync(setupFile)) {
                log(`[Resilient Startup] Redirigiendo a pantalla de Asistente de Servidor: ${setupFile}`);
                try {
                    const setupHtml = fs.readFileSync(setupFile, 'utf8');
                    if (!mainWindow || mainWindow.isDestroyed()) createWindow();
                    if (mainWindow) mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(setupHtml)}`).catch(() => {
                        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.loadFile(setupFile).catch(() => {});
                    });
                } catch (_setupErr) {
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        mainWindow.loadFile(setupFile).catch(() => {});
                    } else {
                        createWindow();
                        if (mainWindow) mainWindow.loadFile(setupFile).catch(() => {});
                    }
                }
            } else {
                // Fallo crítico distinto a configuración de base de datos
                try {
                    require('fs').writeFileSync(require('path').join(require('os').homedir(), 'Desktop', 'server_error.txt'), err.stack || err.message);
                } catch (e) { }
                dialog.showErrorBox('Error del Servidor', `Fallo al iniciar el servidor local:\n${err.message}\nRevisa server_error.txt en el escritorio.`);
                app.quit();
            }
        });
        };

        const { needsPostgresInstall } = require('./utils/postgresLauncher');
        if (dialect === 'postgres' && !isClientTerminal && process.env.ISAAC_TEST_ISOLATED !== '1' && needsPostgresInstall()) {
            log('[Integrated Installer] PostgreSQL 16 no instalado o clúster incompleto; mostrando instalador integrado dentro de Isaac POS...');
            const setupPort = await startEphemeralSetupServer();
            pendingPgInstallContinue = () => {
                bootBackendRuntime();
            };
            if (!mainWindow || mainWindow.isDestroyed()) createWindow();
            if (mainWindow && !mainWindow.isDestroyed()) {
                await mainWindow.loadURL(`http://127.0.0.1:${setupPort}/pg-installer.html`);
                if (!mainWindow.isVisible()) mainWindow.show();
            }
        } else {
            bootBackendRuntime();
        }
    } catch (error) {
        log(`CRITICAL ERROR during startup: ${error.message}\n${error.stack}`);
        try {
            require('fs').writeFileSync(require('path').join(require('os').homedir(), 'Desktop', 'error.txt'), error.stack);
        } catch (e) { }
        dialog.showErrorBox('Error de Inicio', `Error crítico:\n${error.message}\n\nRevisa el archivo error.txt en tu Escritorio para ver el detalle.`);
        app.quit();
    }

    // 3. Crear la ventana (Manejado dentro de startServer callback arriba)
    // createWindow();

    app.on('activate', function () {
        if (mainWindow === null) createWindow(3005); // Fallback port reuse if activated from dock, though uncommon in current flow
    });
});

app.on('before-quit', (event) => {
    stopEphemeralSetupServer();
    if (!activeServerHandle) {
        isCleanShutdownCompleted = true;
        return;
    }
    if (!isCleanShutdownCompleted) {
        event.preventDefault();
        isQuittingAfterBackup = true;
        performGracefulShutdown().finally(() => {
            app.quit();
        });
    }
});

app.on('window-all-closed', function () {
    log('All windows closed. Terminating process cleanly.');
    if (process.platform !== 'darwin') {
        if (isCleanShutdownCompleted) {
            app.quit();
        } else {
            isQuittingAfterBackup = true;
            performGracefulShutdown().finally(() => {
                app.quit();
            });
        }
    }
});
