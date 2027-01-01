/**
 * electron/updaterIpc.js
 * Manejadores IPC de actualizaciones automáticas verificadas (RSA-2048 + SHA-512 + Authenticode)
 * y exportación de diagnóstico sanitizado Desktop.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

function registerUpdaterIpc({
    app,
    ipcMain,
    dialog,
    shell,
    getMainWindow,
    verifyIpcSender,
    getAuthenticatedIpcUser,
    isPrivilegedIpcRole,
    performGracefulShutdown,
    markQuittingAfterBackup,
    log
}) {
    let electronUpdaterInstance = null;
    let isSilentUpdateCheck = false;

    global.__setIsaacSilentUpdateCheck = (flag) => {
        isSilentUpdateCheck = Boolean(flag);
    };

    const getAutoUpdater = () => {
        if (electronUpdaterInstance) return electronUpdaterInstance;
        try {
            const { autoUpdater } = require('electron-updater');
            // Seguridad fail-closed: nunca descargar ni instalar automáticamente sin verificación RSA-2048 previa
            autoUpdater.autoDownload = false;
            autoUpdater.autoInstallOnAppQuit = false;
            autoUpdater.allowDowngrade = false;
            const electronVer = String(process.versions?.electron || '');
            if (/^22\./.test(electronVer)) {
                autoUpdater.channel = 'legacy';
            } else if (electronVer) {
                autoUpdater.channel = 'modern';
            }
            electronUpdaterInstance = autoUpdater;

            autoUpdater.on('checking-for-update', () => {
                log('Electron AutoUpdater: Buscando actualizaciones...');
                const mainWindow = getMainWindow();
                if (mainWindow) mainWindow.webContents.send('updater-event', { status: 'checking', silent: isSilentUpdateCheck });
            });
            autoUpdater.on('update-available', (info) => {
                log(`Electron AutoUpdater: Nueva versión disponible v${info.version}. Descargando silenciosamente en segundo plano...`);
                const mainWindow = getMainWindow();
                if (mainWindow) mainWindow.webContents.send('updater-event', { status: 'available', info, silent: isSilentUpdateCheck });
            });
            autoUpdater.on('update-not-available', (info) => {
                const silent = isSilentUpdateCheck;
                isSilentUpdateCheck = false;
                log('Electron AutoUpdater: El sistema está actualizado.');
                const mainWindow = getMainWindow();
                if (mainWindow) mainWindow.webContents.send('updater-event', { status: 'not-available', info, silent });
            });
            autoUpdater.on('error', (err) => {
                const msg = String(err?.message || err || '');
                const silent = isSilentUpdateCheck;
                isSilentUpdateCheck = false;
                const isMissingChannelManifest = /Cannot find (?:modern|legacy|latest)\.yml|HttpError:\s*404/i.test(msg);
                const isOfflineError = /ERR_INTERNET_DISCONNECTED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET/i.test(msg);
                const mainWindow = getMainWindow();

                if (silent || isMissingChannelManifest || isOfflineError) {
                    log(`Electron AutoUpdater notice (silencioso): ${msg}`);
                    if (mainWindow) {
                        mainWindow.webContents.send('updater-event', {
                            status: 'error',
                            error: msg,
                            silent: true,
                            isMissingChannelManifest
                        });
                    }
                    return;
                }

                log(`Electron AutoUpdater error: ${msg}`);
                if (mainWindow) mainWindow.webContents.send('updater-event', { status: 'error', error: msg, silent: false });
            });
            autoUpdater.on('download-progress', (progressObj) => {
                const mainWindow = getMainWindow();
                if (mainWindow) mainWindow.webContents.send('updater-event', { status: 'downloading', progress: progressObj.percent });
            });
            autoUpdater.on('update-downloaded', (info) => {
                isSilentUpdateCheck = false;
                log(`Electron AutoUpdater: Actualización v${info.version} descargada. Se instalará automáticamente de forma silenciosa al salir o reiniciar.`);
                const mainWindow = getMainWindow();
                if (mainWindow) mainWindow.webContents.send('updater-event', { status: 'downloaded', info });
            });
            return electronUpdaterInstance;
        } catch (updaterErr) {
            log(`Electron autoUpdater initialization notice: ${updaterErr.message}`);
            return null;
        }
    };
    global.__getIsaacAutoUpdater = getAutoUpdater;

    ipcMain.handle('get-app-version', async (event) => {
        if (!verifyIpcSender(event)) return null;
        return app.getVersion() || '24.5.2';
    });

    ipcMain.handle('is-windows-7', async (event) => {
        if (!verifyIpcSender(event)) return false;
        try {
            return os.platform() === 'win32' && os.release().startsWith('6.1');
        } catch (_e) {
            return false;
        }
    });

    const getPrivateUpdatesDir = () => {
        const dir = path.join(app.getPath('userData'), 'updates');
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        }
        return dir;
    };

    const verifyInstallerSha512 = async (filePath, expectedSha512Base64) => {
        const actualDigest = await new Promise((resolve, reject) => {
            const hash = crypto.createHash('sha512');
            const stream = fs.createReadStream(filePath);
            stream.on('data', (chunk) => hash.update(chunk));
            stream.on('end', () => resolve(hash.digest()));
            stream.on('error', reject);
        });
        const expectedDigest = Buffer.from(String(expectedSha512Base64 || '').trim(), 'base64');
        return expectedDigest.length === 64 && actualDigest.length === expectedDigest.length && crypto.timingSafeEqual(actualDigest, expectedDigest);
    };

    ipcMain.handle('check-for-updates', async (event) => {
        if (!verifyIpcSender(event)) return { success: false, error: 'Acceso denegado' };
        const ipcUser = await getAuthenticatedIpcUser();
        if (!isPrivilegedIpcRole(ipcUser)) {
            log('[SECURITY] Bloqueado IPC check-for-updates sin rol privilegiado.');
            return { success: false, error: 'Se requiere sesión de Administrador para buscar actualizaciones.' };
        }
        const updater = getAutoUpdater();
        if (updater) {
            try {
                const res = await Promise.race([
                    updater.checkForUpdates(),
                    new Promise((_, reject) => setTimeout(() => reject(new Error('Consulta nativa expirada (15s, usando verificación API)')), 15000))
                ]);
                return { success: true, res };
            } catch (e) {
                return { success: false, error: e.message };
            }
        }
        return { success: false, error: 'Soporte de actualización nativa no activo (usando API web)' };
    });

    ipcMain.handle('download-update', async (event, downloadUrl) => {
        if (!verifyIpcSender(event)) return { success: false, error: 'Acceso denegado' };
        const ipcUser = await getAuthenticatedIpcUser();
        if (!isPrivilegedIpcRole(ipcUser)) {
            log('[SECURITY] Bloqueado IPC download-update sin rol privilegiado.');
            return { success: false, error: 'Se requiere sesión de Administrador para descargar actualizaciones.' };
        }
        const { parseDesktopYmlMetadata, verifyDesktopUpdateSignature } = require('../utils/desktopUpdateVerifier');
        const axios = require('axios');
        const OFFICIAL_RELEASE_ORIGIN = 'https://github.com';
        const OFFICIAL_RELEASE_PATH_PREFIX = '/mrivero105-oss/american-pos-backend/releases/download/';
        const channelYml = (/^22\./.test(String(process.versions?.electron || ''))) ? 'legacy.yml' : 'modern.yml';

        const fetchVerifiedManifestMeta = async (targetUrl = null) => {
            let meta = { version: null, fileName: null, sha512: null, rsaSignature: null, rsaKeyId: null };
            const ymlCandidates = [channelYml, 'latest.yml'];
            if (targetUrl) {
                const parsedUrl = new URL(targetUrl);
                const fileName = path.basename(parsedUrl.pathname);
                const releaseDir = parsedUrl.pathname.substring(0, parsedUrl.pathname.lastIndexOf('/'));
                for (const ymlName of ymlCandidates) {
                    try {
                        const ymlRes = await axios.get(`${parsedUrl.origin}${releaseDir}/${ymlName}`, {
                            timeout: 6000,
                            headers: { 'User-Agent': 'IsaacPOS-Updater-Service/2.0' }
                        });
                        const candidate = parseDesktopYmlMetadata(ymlRes?.data || '', fileName);
                        if (candidate.sha512) {
                            meta = candidate;
                            break;
                        }
                    } catch (_e) {}
                }
            } else {
                for (const ymlName of ymlCandidates) {
                    try {
                        const ymlRes = await axios.get(`https://github.com/mrivero105-oss/american-pos-backend/releases/latest/download/${ymlName}`, {
                            timeout: 6000,
                            headers: { 'User-Agent': 'IsaacPOS-Updater-Service/2.0' }
                        });
                        if (ymlRes?.data) {
                            meta = parseDesktopYmlMetadata(ymlRes.data);
                            if (meta.sha512) break;
                        }
                    } catch (_e) {}
                }
            }
            return meta;
        };

        // Pre-validación criptográfica RSA-2048 fail-closed ANTES de invocar electron-updater
        let preCheckedMeta = null;
        let preCheckedRsa = { present: false, valid: false, reason: 'Manifiesto de actualización no disponible' };
        try {
            const safePreUrl = (downloadUrl && typeof downloadUrl === 'string' && downloadUrl.startsWith(`${OFFICIAL_RELEASE_ORIGIN}${OFFICIAL_RELEASE_PATH_PREFIX}`) && !downloadUrl.includes('..'))
                ? downloadUrl.trim()
                : null;
            preCheckedMeta = await fetchVerifiedManifestMeta(safePreUrl);
            preCheckedRsa = verifyDesktopUpdateSignature(preCheckedMeta);
        } catch (preErr) {
            log(`[SECURITY] Error consultando manifiesto RSA-2048 previo a descarga: ${preErr.message}`);
        }

        if (!preCheckedRsa.present || !preCheckedRsa.valid) {
            log(`[SECURITY] Blocked download-update (fail-closed RSA-2048): ${preCheckedRsa.reason || 'Firma RSA-2048 ausente en manifiesto oficial'}`);
            return {
                success: false,
                error: `Actualización bloqueada por seguridad: ${preCheckedRsa.reason || 'El manifiesto oficial carece de firma RSA-2048 válida.'}`
            };
        }

        const updater = getAutoUpdater();
        if (updater) {
            try {
                await updater.downloadUpdate();
                global.lastVerifiedRsaUpdate = {
                    verified: true,
                    version: preCheckedMeta?.version || null,
                    verifiedAt: Date.now()
                };
                return { success: true, rsaVerified: true };
            } catch (e) {
                log(`electronUpdaterInstance error: ${e.message}`);
            }
        }
        try {
            let url = downloadUrl;
            if (url && typeof url === 'string') {
                try {
                    const parsed = new URL(url.trim());
                    const normalizedHref = parsed.href;
                    const safePathSegments = parsed.pathname.split('/').filter(Boolean);
                    const hasTraversal = safePathSegments.some((seg) => seg === '.' || seg === '..') || url.includes('..');
                    if (
                        parsed.protocol !== 'https:' ||
                        parsed.origin !== OFFICIAL_RELEASE_ORIGIN ||
                        !parsed.pathname.startsWith(OFFICIAL_RELEASE_PATH_PREFIX) ||
                        hasTraversal ||
                        !normalizedHref.startsWith(`${OFFICIAL_RELEASE_ORIGIN}${OFFICIAL_RELEASE_PATH_PREFIX}`)
                    ) {
                        log(`[SECURITY] Blocked download-update from untrusted/traversal URL: ${url}`);
                        return { success: false, error: 'URL de actualización no autorizada. Solo se permiten descargas desde el repositorio oficial verificado.' };
                    }
                    url = normalizedHref;
                } catch (_e) {
                    return { success: false, error: 'URL de actualización inválida.' };
                }
            }

            let updateMeta = preCheckedMeta || { version: null, fileName: null, sha512: null, rsaSignature: null, rsaKeyId: null };
            let expectedSha512 = updateMeta.sha512;
            if (!url || typeof url !== 'string') {
                if (updateMeta.version && updateMeta.fileName) {
                    url = `https://github.com/mrivero105-oss/american-pos-backend/releases/download/v${updateMeta.version}/${updateMeta.fileName}`;
                }
            } else if (!expectedSha512) {
                updateMeta = await fetchVerifiedManifestMeta(url);
                expectedSha512 = updateMeta.sha512;
            }

            const rsaCheck = verifyDesktopUpdateSignature(updateMeta);
            if (!rsaCheck.present || !rsaCheck.valid) {
                log(`[SECURITY] Blocked fallback download-update due to missing/invalid RSA-2048 signature: ${rsaCheck.reason}`);
                return { success: false, error: `Actualización bloqueada: ${rsaCheck.reason || 'Firma RSA-2048 ausente o inválida.'}` };
            }

            if (url) {
                if (!expectedSha512) {
                    log(`[SECURITY] Blocked fallback download because SHA-512 digest is unavailable for ${url}`);
                    return { success: false, error: 'No se pudo obtener la firma de integridad SHA-512 oficial (latest.yml) para esta actualización.' };
                }

                log(`Fallback download: descargando ${url} manualmente en segundo plano...`);
                const updatesDir = getPrivateUpdatesDir();
                const exePath = path.join(updatesDir, `IsaacPOS-Update-${Date.now()}.exe`);
                const writer = fs.createWriteStream(exePath, { mode: 0o600 });

                try {
                    const response = await axios({
                        url,
                        method: 'GET',
                        responseType: 'stream',
                        timeout: 30000
                    });

                    const totalSize = parseInt(response.headers['content-length'], 10);
                    let downloaded = 0;

                    response.data.on('data', (chunk) => {
                        downloaded += chunk.length;
                        const percent = totalSize ? Math.round((downloaded * 100) / totalSize) : 0;
                        const mainWindow = getMainWindow();
                        if (mainWindow) mainWindow.webContents.send('updater-event', { status: 'downloading', info: { percent } });
                    });

                    response.data.pipe(writer);

                    await new Promise((resolve, reject) => {
                        writer.on('finish', resolve);
                        writer.on('error', reject);
                    });

                    log(`Descarga manual completa en: ${exePath}`);
                    const mainWindow = getMainWindow();
                    if (mainWindow) mainWindow.webContents.send('updater-event', { status: 'downloaded' });
                    global.downloadedUpdatePath = exePath;
                    global.downloadedUpdateMeta = {
                        exePath,
                        expectedSha512,
                        url,
                        rsaVerified: Boolean(rsaCheck.present && rsaCheck.valid),
                        version: updateMeta.version || null
                    };
                    return { success: true, rsaVerified: Boolean(rsaCheck.present && rsaCheck.valid) };
                } catch (dlErr) {
                    try { if (fs.existsSync(exePath)) fs.unlinkSync(exePath); } catch (_) {}
                    log(`Error descargando actualización verificada: ${dlErr.message}`);
                    return { success: false, error: `Error descargando actualización verificada: ${dlErr.message}` };
                }
            }
        } catch (err) {
            log(`Error general en fallback de descarga: ${err.message}`);
        }
        return { success: false, error: 'Modo escritorio de descarga no disponible en este entorno' };
    });

    ipcMain.handle('install-update', async (event) => {
        if (!verifyIpcSender(event)) return { success: false, error: 'Acceso denegado' };
        const ipcUser = await getAuthenticatedIpcUser();
        if (!isPrivilegedIpcRole(ipcUser)) {
            log('[SECURITY] Bloqueado IPC install-update sin rol privilegiado.');
            return { success: false, error: 'Se requiere sesión de Administrador para instalar actualizaciones.' };
        }
        if (global.downloadedUpdatePath) {
            const updatesDir = path.resolve(getPrivateUpdatesDir());
            const resolvedPath = path.resolve(global.downloadedUpdatePath);
            const relToUpdates = path.relative(updatesDir, resolvedPath);
            const existsOnDisk = fs.existsSync(resolvedPath);
            let realPathOk = false;
            let realResolvedPath = resolvedPath;
            if (existsOnDisk) {
                try {
                    const realUpdatesDir = fs.realpathSync(updatesDir);
                    realResolvedPath = fs.realpathSync(resolvedPath);
                    const realRel = path.relative(realUpdatesDir, realResolvedPath);
                    realPathOk = Boolean(realRel) && !realRel.startsWith('..') && !path.isAbsolute(realRel);
                } catch (_) {
                    realPathOk = false;
                }
            }
            const isValidPath = Boolean(relToUpdates) && !relToUpdates.startsWith('..') && !path.isAbsolute(relToUpdates) &&
                realPathOk &&
                realResolvedPath.endsWith('.exe') &&
                path.basename(realResolvedPath).startsWith('IsaacPOS-Update-');
            if (!isValidPath) {
                log(`[SECURITY] Blocked execution of invalid update path: ${global.downloadedUpdatePath}`);
                return { success: false, error: 'Ruta de actualización no confiable o archivo corrupto' };
            }

            const expectedSha512 = global.downloadedUpdateMeta && global.downloadedUpdateMeta.exePath === global.downloadedUpdatePath
                ? global.downloadedUpdateMeta.expectedSha512
                : null;
            if (!expectedSha512 || typeof expectedSha512 !== 'string') {
                log(`[SECURITY] Blocked execution of update without expected SHA-512 hash: ${realResolvedPath}`);
                try { fs.unlinkSync(realResolvedPath); } catch (_) {}
                global.downloadedUpdatePath = null;
                return { success: false, error: 'Actualización bloqueada: falta huella SHA-512 oficial verificada.' };
            }

            try {
                const preHashOk = await verifyInstallerSha512(realResolvedPath, expectedSha512);
                if (!preHashOk) {
                    log(`[SECURITY] Blocked corrupted/tampered update binary (SHA-512 mismatch): ${realResolvedPath}`);
                    try { fs.unlinkSync(realResolvedPath); } catch (_) {}
                    global.downloadedUpdatePath = null;
                    global.downloadedUpdateMeta = null;
                    return { success: false, error: 'Actualización bloqueada: la verificación de integridad SHA-512 falló.' };
                }

                if (process.platform === 'win32') {
                    const { execFile } = require('child_process');
                    const psSafeEnv = {
                        PATH: process.env.PATH || process.env.Path || '',
                        SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows',
                        WINDIR: process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows',
                        TEMP: process.env.TEMP || process.env.TMP || '',
                        TMP: process.env.TMP || process.env.TEMP || '',
                        PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
                        PSModulePath: process.env.PSModulePath || '',
                        ISAAC_UPD_FILE: realResolvedPath
                    };
                    const sigStatus = await new Promise((resolve) => {
                        execFile(
                            'powershell.exe',
                            ['-NoProfile', '-NonInteractive', '-Command', '(Get-AuthenticodeSignature -LiteralPath $env:ISAAC_UPD_FILE).Status'],
                            { env: psSafeEnv, timeout: 10000 },
                            (err, stdout) => {
                                resolve(err ? 'Unknown' : String(stdout || '').trim());
                            }
                        );
                    });
                    if (sigStatus === 'HashMismatch' || sigStatus === 'NotTrusted' || sigStatus === 'UnknownError') {
                        log(`[SECURITY] Blocked update with compromised Authenticode status (${sigStatus}): ${resolvedPath}`);
                        try { fs.unlinkSync(resolvedPath); } catch (_) {}
                        global.downloadedUpdatePath = null;
                        global.downloadedUpdateMeta = null;
                        return { success: false, error: `Actualización bloqueada por firma Authenticode inválida (${sigStatus}).` };
                    }
                    if (sigStatus !== 'Valid') {
                        const isRsaVerified = Boolean(global.downloadedUpdateMeta?.rsaVerified);
                        if (process.env.REQUIRE_AUTHENTICODE_SIGNATURE === 'true') {
                            log(`[SECURITY] Blocked unsigned update (${sigStatus}) because REQUIRE_AUTHENTICODE_SIGNATURE=true`);
                            try { fs.unlinkSync(resolvedPath); } catch (_) {}
                            global.downloadedUpdatePath = null;
                            global.downloadedUpdateMeta = null;
                            return { success: false, error: `Instalador sin firma Authenticode válida (${sigStatus}).` };
                        }
                        if (isRsaVerified) {
                            log('[SECURITY] Actualización verificada por firma criptográfica RSA-2048 + SHA-512 oficial (sin Authenticode comercial).');
                        } else {
                            const mainWindow = getMainWindow();
                            const confirmRes = await dialog.showMessageBox(mainWindow || undefined, {
                                type: 'warning',
                                buttons: ['Cancelar instalación', 'Instalar actualización oficial'],
                                defaultId: 0,
                                cancelId: 0,
                                title: 'Verificación de Seguridad de Actualización',
                                message: 'El instalador descargado pasó la verificación SHA-512 oficial, pero no posee firma Authenticode comercial ni firma RSA-2048.',
                                detail: `Estado de firma: ${sigStatus}\nOrigen: ${global.downloadedUpdateMeta?.url || 'GitHub Releases Oficial'}\n\n¿Desea continuar con la instalación?`
                            });
                            if (confirmRes.response !== 1) {
                                log(`[SECURITY] Usuario canceló instalación sin firma (${sigStatus}).`);
                                return { success: false, error: 'Instalación cancelada por el usuario (sin firma verificada).' };
                            }
                        }
                    }
                }
            } catch (hashErr) {
                log(`[SECURITY] Error verificando integridad del instalador: ${hashErr.message}`);
                return { success: false, error: 'Error verificando integridad SHA-512 de la actualización.' };
            }

            log(`Instalando actualización verificada (SHA-512 OK) desde: ${resolvedPath}`);
            try {
                markQuittingAfterBackup();
                await performGracefulShutdown();
                // Anti-TOCTOU: re-verificar SHA-512 justo antes de spawn() tras el apagado ordenado
                const postShutdownHashOk = await verifyInstallerSha512(resolvedPath, expectedSha512);
                if (!postShutdownHashOk) {
                    log(`[SECURITY] Anti-TOCTOU bloqueó instalación: el binario cambió durante el apagado (${resolvedPath}).`);
                    try { fs.unlinkSync(resolvedPath); } catch (_) {}
                    global.downloadedUpdatePath = null;
                    global.downloadedUpdateMeta = null;
                    return { success: false, error: 'Actualización bloqueada: el archivo cambió antes de ejecutarse (anti-TOCTOU).' };
                }
                const { spawn } = require('child_process');
                spawn(resolvedPath, ['/S'], { detached: true, stdio: 'ignore' }).unref();
                app.quit();
                return { success: true };
            } catch (err) {
                return { success: false, error: err.message };
            }
        }
        const updater = typeof global.__getIsaacAutoUpdater === 'function' ? global.__getIsaacAutoUpdater() : electronUpdaterInstance;
        if (updater) {
            if (!global.lastVerifiedRsaUpdate?.verified) {
                log('[SECURITY] Bloqueado quitAndInstall sin verificación RSA-2048 previa.');
                return { success: false, error: 'Actualización bloqueada: no existe firma RSA-2048 verificada para esta sesión.' };
            }
            markQuittingAfterBackup();
            await performGracefulShutdown();
            updater.quitAndInstall();
            return { success: true };
        }
        return { success: false, error: 'Instalador automático no disponible' };
    });

    ipcMain.handle('export-diagnostics', async (event) => {
        if (!verifyIpcSender(event)) return { success: false, error: 'Acceso denegado' };
        try {
            const { buildSanitizedDiagnosticsReport } = require('../utils/desktopDiagnostics');
            const reportText = await buildSanitizedDiagnosticsReport({
                userDataPath: app.getPath('userData'),
                appVersion: app.getVersion()
            });
            const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16);
            const defaultPath = path.join(app.getPath('desktop'), `isaac-pos-diagnostico-${stamp}.txt`);
            const mainWindow = getMainWindow();
            const saveRes = await dialog.showSaveDialog(mainWindow || undefined, {
                title: 'Guardar Paquete de Diagnóstico Sanitizado',
                defaultPath,
                filters: [{ name: 'Archivo de Diagnóstico (*.txt)', extensions: ['txt'] }]
            });
            if (saveRes.canceled || !saveRes.filePath) {
                return { success: false, canceled: true };
            }
            fs.writeFileSync(saveRes.filePath, reportText, 'utf8');
            return { success: true, filePath: saveRes.filePath };
        } catch (err) {
            log(`[Diagnostics] Error exportando diagnóstico: ${err.message}`);
            return { success: false, error: err.message };
        }
    });
}

module.exports = { registerUpdaterIpc };
