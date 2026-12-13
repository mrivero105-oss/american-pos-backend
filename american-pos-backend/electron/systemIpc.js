/**
 * electron/systemIpc.js
 * Manejadores IPC de configuración de base de datos, red LAN, instalación integrada de PostgreSQL 16,
 * selección de archivos de respaldo y cierre controlado de la aplicación.
 */

const fs = require('fs');
const path = require('path');

function registerSystemIpc({
    app,
    ipcMain,
    dialog,
    getMainWindow,
    getActiveServerHandle,
    getEphemeralSetupPort,
    startEphemeralSetupServer,
    stopEphemeralSetupServer,
    consumePendingPgInstallContinue,
    verifyIpcSender,
    getAuthenticatedIpcUser,
    isPrivilegedIpcRole,
    log
}) {
    ipcMain.handle('select-backup-file', async (event) => {
        if (!verifyIpcSender(event)) {
            return { canceled: true, error: 'Origen de IPC no autorizado ni autenticado' };
        }
        const ipcUser = await getAuthenticatedIpcUser();
        if (!isPrivilegedIpcRole(ipcUser)) {
            log('[SECURITY] Bloqueado IPC select-backup-file sin rol privilegiado.');
            return { canceled: true, error: 'Se requiere sesión de Administrador para seleccionar respaldos.' };
        }

        try {
            const userDataPath = app.getPath('userData');
            const backupDir = path.join(userDataPath, 'backups');

            if (!fs.existsSync(backupDir)) {
                fs.mkdirSync(backupDir, { recursive: true });
            }

            log(`Opening file dialog for backup restore starting in: ${backupDir}`);

            const result = await dialog.showOpenDialog(getMainWindow(), {
                title: 'Seleccionar Copia de Seguridad',
                defaultPath: backupDir,
                properties: ['openFile'],
                filters: [
                    { name: 'Archivos de Respaldo PostgreSQL (*.zip, *.sql, *.json, *.enc)', extensions: ['zip', 'sql', 'json', 'enc'] }
                ]
            });

            if (result.canceled || result.filePaths.length === 0) {
                log('File dialog was canceled by the user.');
                return { canceled: true };
            }

            const selectedPath = result.filePaths[0];
            log(`User selected backup file: ${selectedPath}`);
            return { filePath: selectedPath };
        } catch (error) {
            log(`Error in select-backup-file IPC: ${error.message}`);
            return { error: error.message };
        }
    });

    ipcMain.handle('get-db-config', async (event) => {
        if (!verifyIpcSender(event)) return null;
        try {
            const DbConfigManager = require('../config/dbConfigManager');
            return DbConfigManager.getPublicConfig();
        } catch (err) {
            log(`Error in get-db-config IPC: ${err.message}`);
            return null;
        }
    });

    ipcMain.handle('test-db-connection', async (event, config) => {
        if (!verifyIpcSender(event)) return { success: false, error: 'Acceso denegado' };
        const ipcUser = await getAuthenticatedIpcUser();
        const activeServerHandle = getActiveServerHandle();
        const dbCurrentlyUp = Boolean(activeServerHandle && typeof activeServerHandle.isDbReady === 'function' && activeServerHandle.isDbReady());
        if (dbCurrentlyUp && !isPrivilegedIpcRole(ipcUser)) {
            log('[SECURITY] Bloqueado IPC test-db-connection sin rol privilegiado.');
            return { success: false, error: 'Se requiere sesión de Administrador para probar conexiones de base de datos.' };
        }
        try {
            const DbConfigManager = require('../config/dbConfigManager');
            return await DbConfigManager.testConnection(config);
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('discover-lan-server', async (event, timeoutMs) => {
        if (!verifyIpcSender(event)) return { found: false, error: 'Acceso denegado' };
        try {
            const DbConfigManager = require('../config/dbConfigManager');
            return await DbConfigManager.discoverServer(timeoutMs || 3500);
        } catch (err) {
            return { found: false, error: err.message };
        }
    });

    ipcMain.handle('save-db-config-and-restart', async (event, config) => {
        if (!verifyIpcSender(event)) return { success: false, error: 'Acceso denegado' };
        const ipcUser = await getAuthenticatedIpcUser();
        const activeServerHandle = getActiveServerHandle();
        const dbCurrentlyUp = Boolean(activeServerHandle && typeof activeServerHandle.isDbReady === 'function' && activeServerHandle.isDbReady());
        if (dbCurrentlyUp && !isPrivilegedIpcRole(ipcUser)) {
            log('[SECURITY] Bloqueado IPC save-db-config-and-restart sin rol privilegiado.');
            return { success: false, error: 'Se requiere sesión de Administrador para modificar la configuración de base de datos.' };
        }
        try {
            const DbConfigManager = require('../config/dbConfigManager');
            const saveRes = DbConfigManager.saveConfig(config);
            if (!saveRes.success) return saveRes;

            log('Nueva configuración de BD guardada en AppData. Reiniciando runtime de la aplicación...');
            stopEphemeralSetupServer();
            if (activeServerHandle && typeof activeServerHandle.stopServer === 'function') {
                await Promise.race([
                    activeServerHandle.stopServer().catch(() => {}),
                    new Promise(resolve => setTimeout(resolve, 3000))
                ]);
            }
            app.relaunch();
            app.exit(0);
            return { success: true };
        } catch (err) {
            log(`Error guardando configuración de BD: ${err.message}`);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('start-postgres-install', async (event) => {
        if (!verifyIpcSender(event)) return { success: false, error: 'Acceso denegado' };
        const ipcUser = await getAuthenticatedIpcUser();
        const activeServerHandle = getActiveServerHandle();
        const dbCurrentlyUp = Boolean(activeServerHandle && typeof activeServerHandle.isDbReady === 'function' && activeServerHandle.isDbReady());
        if (dbCurrentlyUp && !isPrivilegedIpcRole(ipcUser)) {
            log('[SECURITY] Bloqueado IPC start-postgres-install sin rol privilegiado con BD activa.');
            return { success: false, error: 'Se requiere sesión de Administrador para instalar o reparar PostgreSQL.' };
        }
        try {
            const { installPostgresAutomated } = require('../utils/postgresLauncher');
            const res = await installPostgresAutomated({
                userDataDir: app.getPath('userData'),
                onProgress: (data) => {
                    const mainWindow = getMainWindow();
                    if (mainWindow && !mainWindow.isDestroyed()) {
                        try { mainWindow.webContents.send('pg-install-progress', data); } catch (_) {}
                    }
                }
            });
            if (res && res.success) {
                log('[Integrated Installer] PostgreSQL 16 instalado y en línea. Iniciando backend de Isaac POS...');
                setTimeout(() => {
                    stopEphemeralSetupServer();
                    const resumeFn = consumePendingPgInstallContinue();
                    if (typeof resumeFn === 'function') {
                        resumeFn();
                    } else {
                        app.relaunch();
                        app.exit(0);
                    }
                }, 700);
            }
            return res;
        } catch (err) {
            log(`[Integrated Installer] Error durante instalación integrada: ${err.message}`);
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('open-manual-db-setup', async (event, options = {}) => {
        if (!verifyIpcSender(event)) return { success: false, error: 'Acceso denegado' };
        const ipcUser = await getAuthenticatedIpcUser();
        const activeServerHandle = getActiveServerHandle();
        const dbCurrentlyUp = Boolean(activeServerHandle && typeof activeServerHandle.isDbReady === 'function' && activeServerHandle.isDbReady());
        if (dbCurrentlyUp && !isPrivilegedIpcRole(ipcUser)) {
            log('[SECURITY] Bloqueado IPC open-manual-db-setup sin rol privilegiado con BD activa.');
            return { success: false, error: 'Se requiere sesión de Administrador para cambiar la configuración del servidor.' };
        }
        try {
            const targetPort = getEphemeralSetupPort() || activeServerHandle?.mainPort || (await startEphemeralSetupServer());
            const query = options && options.switchToClient ? '?role=client' : '';
            const mainWindow = getMainWindow();
            if (mainWindow && !mainWindow.isDestroyed()) {
                await mainWindow.loadURL(`http://127.0.0.1:${targetPort}/server-setup.html${query}`);
            }
            return { success: true };
        } catch (err) {
            return { success: false, error: err.message };
        }
    });

    ipcMain.handle('close-app', async (event) => {
        if (!verifyIpcSender(event)) return { success: false, error: 'Acceso denegado' };
        app.quit();
        return { success: true };
    });
}

module.exports = { registerSystemIpc };
