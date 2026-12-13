const os = require('os');
const DbConfigManager = require('../config/dbConfigManager');

/**
 * Rutas de red local y configuración física de PostgreSQL 16 (accesibles incluso antes de levantar la BD).
 * Extraídas de index.js para mantener limpio el bootstrap del servidor.
 */
function registerSystemNetworkDbRoutes(app, deps = {}) {
    const { isPrivateLanClient, isDirectLocalHost } = deps;

    app.get(['/settings/network-info', '/api/network-info'], async (req, res) => {
        try {
            if (!isPrivateLanClient(req)) {
                const { verifyJwtResilient, extractBearerToken, verifySocketJwtUser } = require('../middleware/auth');
                const authHeader = req.headers?.authorization || req.headers?.Authorization;
                const token = extractBearerToken(authHeader) || req.cookies?.authToken;
                let authorized = false;
                if (token) {
                    try {
                        const decoded = verifyJwtResilient(token);
                        const check = await verifySocketJwtUser(decoded);
                        authorized = Boolean(check?.ok);
                    } catch {
                        authorized = false;
                    }
                }
                if (!authorized) {
                    return res.status(403).json({
                        success: false,
                        error: 'Acceso restringido: la información de interfaces de red solo está disponible en LAN o con sesión autenticada.'
                    });
                }
            }
            const interfaces = os.networkInterfaces();
            const ips = [];
            for (const name of Object.keys(interfaces)) {
                for (const iface of interfaces[name] || []) {
                    if (iface.family === 'IPv4' && !iface.internal) {
                        ips.push({ name, address: iface.address });
                    }
                }
            }
            const primaryIp = ips.length > 0 ? ips[0].address : '127.0.0.1';
            res.json({
                success: true,
                primaryIp,
                ips,
                port: parseInt(process.env.PORT || '3005', 10),
                hostname: os.hostname()
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    const isLocalLoopbackRequest = (req) => isDirectLocalHost(req);

    const authorizeDbConfigRequest = async (req, res) => {
        if (!isLocalLoopbackRequest(req)) {
            res.status(403).json({
                success: false,
                error: 'Acceso restringido: la configuración física de base de datos solo puede consultarse o modificarse desde el equipo local.'
            });
            return false;
        }

        const { isCompanyAdminRole } = require('../constants/roles');
        const { verifyJwtResilient, extractBearerToken, verifySocketJwtUser } = require('../middleware/auth');
        const authHeader = req.headers?.authorization || req.headers?.Authorization;
        const token = extractBearerToken(authHeader) || req.cookies?.authToken;

        if (!token && (req.headers?.['x-sync-key'] || req.headers?.['X-Sync-Key'])) {
            res.status(403).json({
                success: false,
                error: 'terminal_no_autorizada',
                message: 'Las terminales móviles/LAN no tienen permiso para consultar ni modificar la configuración de base de datos.'
            });
            return false;
        }

        if (token) {
            try {
                const decoded = verifyJwtResilient(token);
                const userCheck = await verifySocketJwtUser(decoded);
                if (!userCheck.ok) {
                    res.status(401).json({ success: false, error: userCheck.error || 'Sesión inválida o expirada' });
                    return false;
                }
                const perms = decoded.permissions || {};
                if (!isCompanyAdminRole(userCheck.role) && perms.canManageSettings !== true) {
                    res.status(403).json({
                        success: false,
                        error: 'Acceso denegado: Se requieren permisos de Administrador o Dueño para modificar la configuración de base de datos.'
                    });
                    return false;
                }
                return true;
            } catch (_) {
                res.status(401).json({ success: false, error: 'Token de sesión inválido o expirado' });
                return false;
            }
        }

        // Sin token: permitido únicamente en onboarding inicial o cuando la BD aún no responde / no tiene usuarios creados
        try {
            const { sequelize, User } = require('../database/models');
            await sequelize.authenticate();
            const usersCount = await User.count();
            if (usersCount > 0) {
                res.status(401).json({
                    success: false,
                    error: 'Autenticación requerida: Inicia sesión como Administrador o Dueño para consultar o modificar la base de datos.'
                });
                return false;
            }
        } catch (_) {
            // BD no disponible todavía -> permitir recuperación local
        }
        return true;
    };

    app.get(['/settings/db-config', '/api/db-config'], async (req, res) => {
        if (!(await authorizeDbConfigRequest(req, res))) return;
        try {
            const cfg = DbConfigManager.getConfig();
            res.json({
                success: true,
                config: {
                    mode: cfg.mode,
                    dialect: cfg.dialect,
                    host: cfg.host,
                    port: cfg.port,
                    database: cfg.database,
                    user: cfg.user,
                    hasPassword: Boolean(cfg.password)
                }
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post(['/settings/db-config', '/api/db-config'], async (req, res) => {
        if (!(await authorizeDbConfigRequest(req, res))) return;
        try {
            const { mode, dialect, host, port, database, user, password } = req.body || {};
            const cleanMode = mode === 'client' ? 'client' : 'server';
            const cleanDialect = dialect && String(dialect).trim().toLowerCase() !== 'postgres' ? null : 'postgres';
            if (!cleanDialect) {
                return res.status(400).json({ success: false, error: 'Dialecto de base de datos no soportado. Solo se permite postgres.' });
            }
            const parsedPort = parseInt(port || 5432, 10);
            if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
                return res.status(400).json({ success: false, error: 'Puerto TCP inválido (debe estar entre 1 y 65535).' });
            }
            const safeDbName = DbConfigManager.validateDatabaseName(database || 'americanpos');
            const configToSave = {
                mode: cleanMode,
                dialect: cleanDialect,
                host: host !== undefined ? String(host).replace(/[\r\n\0]/g, '').trim() : (cleanMode === 'client' ? '' : '127.0.0.1'),
                port: parsedPort,
                database: safeDbName,
                user: user ? String(user).replace(/[\r\n\0]/g, '').trim() : 'postgres'
            };
            if (password !== undefined && password !== null) {
                configToSave.password = password;
            }

            const saveResult = DbConfigManager.saveConfig(configToSave);
            if (!saveResult.success) {
                return res.status(500).json({ success: false, error: saveResult.error });
            }

            let testResult = null;
            if (configToSave.mode === 'server') {
                try {
                    testResult = await DbConfigManager.testConnection(saveResult.config);
                } catch (testErr) {
                    testResult = { success: false, error: testErr.message };
                }
            }

            res.json({
                success: true,
                message: 'Configuración guardada exitosamente en el disco.',
                config: saveResult.publicConfig || DbConfigManager.getPublicConfig(),
                test: testResult
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
}

module.exports = { registerSystemNetworkDbRoutes };
