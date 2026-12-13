const express = require('express');
const router = express.Router();
const { resolveCompanyId } = require('../utils/tenantScope');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { User } = require('../database/models');
const { generateRobustId, safeSecretEqual } = require('../utils/helpers');
const auditController = require('../controllers/audit');
const { verifyLicense } = require('../middleware/licenseMiddleware');
const { invalidateUserAuthCache } = require('../middleware/auth');
const { generateSessionId, addSession, revokeSession, isSessionValid } = require('../utils/sessionRegistry');
const { disconnectUserSockets } = require('../services/SocketGateway');
const {
    createIpRateLimiter,
    getEffectiveClientIp,
    isDirectLocalHost,
    isPrivateLanClient
} = require('../utils/networkContext');
const {
    BIOMETRIC_V2_PREFIX,
    parseEcdsaP256SpkiPublicKey,
    issueBiometricChallenge,
    verifyEcdsaBiometricChallenge
} = require('../utils/biometricChallengeStore');
const validate = require('../middleware/validate');

function isHttpsRequest(req) {
    if (!req) return false;
    const xfProto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    return Boolean(req.secure || xfProto === 'https');
}
const {
    loginSchema,
    quickUnlockSchema,
    supervisorAuthorizeSchema,
    changePinSchema,
    setQuickPinSchema,
    initialSetupSchema,
    logoutSchema,
    biometricChallengeSchema,
    biometricRegisterSchema,
    biometricLoginSchema
} = require('../schemas/authSchema');
const { sequelize } = require('../database/connection');
const { runWithTenantContext } = require('../database/tenantContext');

// Hash bcrypt dummy para respuesta en tiempo constante cuando un usuario no existe
const DUMMY_BCRYPT_HASH = '$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy';

const quickUnlockLimiter = createIpRateLimiter({
    windowMs: 5 * 60 * 1000,
    max: 10,
    skipDirectLoopback: true,
    message: { error: 'Demasiados intentos de desbloqueo rápido. Espere 5 minutos.' }
});

const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
    throw new Error('FATAL SECURITY ERROR: JWT_SECRET must be defined. Refusing to start.');
}

// 🛡️ IP-Level Brute-Force Tracker (Sliding window para mitigar Password Spraying en LAN y Tailscale Funnel)
const ipFailedAttempts = new Map(); // ip -> { count: number, lockUntil: number, lastAttempt: number }
const ipCleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [ip, data] of ipFailedAttempts.entries()) {
        if ((!data.lockUntil || data.lockUntil < now) && (now - (data.lastAttempt || 0) > 30 * 60 * 1000)) {
            ipFailedAttempts.delete(ip);
        }
    }
}, 5 * 60 * 1000);
if (typeof ipCleanupTimer.unref === 'function') ipCleanupTimer.unref();

const initialSetupLimiter = createIpRateLimiter({
    windowMs: 10 * 60 * 1000,
    max: 15,
    skipDirectLoopback: false,
    message: { error: 'Demasiados intentos de configuración inicial. Intente nuevamente en unos minutos.' }
});

// GET /auth/setup-status - Indica si la instalación es nueva (0 usuarios) para mostrar el asistente de primer Administrador
router.get('/setup-status', async (req, res) => {
    try {
        const userCount = await runWithTenantContext(
            { companyId: '', userId: 'initial-setup-check', isSuperAdmin: true },
            () => User.count()
        );
        const needsInitialSetup = userCount === 0;
        return res.json({
            needsInitialSetup,
            allowedFromHere: isDirectLocalHost(req)
        });
    } catch (err) {
        console.error('[INITIAL-SETUP] Error verificando setup-status:', err.message);
        return res.status(500).json({ error: 'No se pudo verificar el estado inicial del sistema' });
    }
});

// POST /auth/setup-initial-admin - Crea el primer Administrador Principal una sola vez desde el equipo local (127.0.0.1)
router.post('/setup-initial-admin', initialSetupLimiter, validate(initialSetupSchema), async (req, res) => {
    if (!isDirectLocalHost(req)) {
        console.warn(`[SECURITY] Bloqueado intento remoto de setup-initial-admin desde IP ${getEffectiveClientIp(req)}`);
        return res.status(403).json({
            error: 'La creación del Administrador Principal solo está permitida directamente desde la PC del Servidor Principal.'
        });
    }

    const cleanName = String(req.body.name || '').trim();
    const cleanUsername = String(req.body.username || '').trim().toLowerCase();
    const rawEmail = String(req.body.email || '').trim().toLowerCase();
    const cleanEmail = rawEmail || `${cleanUsername}@isaacpos.local`;
    const plainPassword = String(req.body.password || '');

    try {
        const createdUser = await runWithTenantContext(
            { companyId: '', userId: 'initial-setup-bootstrap', isSuperAdmin: true },
            async () => {
                return await sequelize.transaction(async (transaction) => {
                    if (typeof sequelize.getDialect === 'function' && sequelize.getDialect() === 'postgres') {
                        await sequelize.query('SELECT pg_advisory_xact_lock(7182934)', { transaction });
                    }
                    const currentCount = await User.count({ transaction });
                    if (currentCount > 0) {
                        const alreadyErr = new Error('El sistema ya cuenta con un Administrador Principal configurado.');
                        alreadyErr.statusCode = 409;
                        throw alreadyErr;
                    }
                    const hashedPassword = await bcrypt.hash(plainPassword, 12);
                    return await User.create({
                        id: generateRobustId(),
                        username: cleanUsername,
                        name: cleanName,
                        email: cleanEmail,
                        password: hashedPassword,
                        role: 'superadmin',
                        status: 'active',
                        companyId: '2',
                        defaultCurrency: 'BOTH'
                    }, { transaction });
                });
            }
        );

        console.log(`🔒 [INITIAL-SETUP] Administrador Principal "${createdUser.username}" creado correctamente desde equipo local.`);
        try {
            await auditController.logAction(
                createdUser.id,
                createdUser.companyId,
                'INITIAL_ADMIN_CREATED',
                `Creación inicial de Administrador Principal (${createdUser.username})`,
                createdUser.id
            );
        } catch (_) {}

        return res.status(201).json({
            success: true,
            username: createdUser.username,
            name: createdUser.name,
            role: createdUser.role
        });
    } catch (err) {
        if (err && err.statusCode === 409) {
            return res.status(409).json({ error: err.message });
        }
        console.error('[INITIAL-SETUP] Error creando Administrador Principal:', err.message);
        return res.status(500).json({ error: 'No se pudo crear el Administrador Principal.' });
    }
});

router.post('/login', validate(loginSchema), async (req, res) => {
    const { email, username, password } = req.body;
    const clientIp = getEffectiveClientIp(req);
    const isLoopback = isDirectLocalHost(req);
    const isPrivateLan = isPrivateLanClient(req);

    // 🛡️ Bloqueo estricto por IP (máximo 5 intentos fallidos acumulados en 15 minutos)
    const ipRecord = ipFailedAttempts.get(clientIp);
    if (!isLoopback && ipRecord && ipRecord.lockUntil && ipRecord.lockUntil > Date.now()) {
        const minutesLeft = Math.ceil((ipRecord.lockUntil - Date.now()) / 60000);
        console.warn(`[SECURITY] Blocked login attempt from locked IP ${clientIp}. Minutes left: ${minutesLeft}`);
        return res.status(429).json({
            error: `Dirección IP bloqueada temporalmente por exceso de intentos fallidos. Intente de nuevo en ${minutesLeft} minuto(s).`,
            locked: true,
            minutesLeft
        });
    }

    // Support both older frontend which sent 'email' and new React frontend which sends 'username'
    const loginIdentifier = username || email;
    const sanitizedEmail = loginIdentifier ? loginIdentifier.trim().toLowerCase() : '';

    console.log(`[LOGIN] Attempt for: ${sanitizedEmail}`);

    if (!sanitizedEmail || !password) {
        return res.status(400).json({ error: 'Faltan credenciales' });
    }

    try {
        const { User } = require('../database/models');
        let authenticatedUser = null;

        try {
            // Attempt standard lookup with Op.or (Modern schema)
            authenticatedUser = await User.findOne({
                where: {
                    [require('sequelize').Op.or]: [
                        { email: sanitizedEmail },
                        { username: sanitizedEmail }
                    ]
                },
                order: [
                    [require('sequelize').literal("CASE WHEN \"User\".\"id\" = '2' THEN 0 WHEN \"User\".\"role\" = 'superadmin' THEN 1 ELSE 2 END"), 'ASC']
                ]
            });
        } catch (dbErr) {
            console.warn(`[LOGIN] Initial lookup failed: ${dbErr.message}. Retrying fallback...`);
            
            const isConnErr = dbErr.name === 'SequelizeConnectionRefusedError' || 
                              dbErr.name === 'SequelizeConnectionError' ||
                              (dbErr.message && (dbErr.message.includes('ECONNREFUSED') || dbErr.message.includes('57P03')));

            if (isConnErr) {
                try {
                    console.log('[LOGIN] 🔄 Detectada desconexión con PostgreSQL. Intentando auto-recuperar servicio...');
                    const { ensurePostgresRunning } = require('../utils/postgresLauncher');
                    await ensurePostgresRunning(20);
                    // Reintentar consulta de usuario tras auto-recuperación
                    authenticatedUser = await User.findOne({
                        where: {
                            [require('sequelize').Op.or]: [
                                { email: sanitizedEmail },
                                { username: sanitizedEmail }
                            ]
                        },
                        order: [
                            [require('sequelize').literal("CASE WHEN \"User\".\"id\" = '2' THEN 0 WHEN \"User\".\"role\" = 'superadmin' THEN 1 ELSE 2 END"), 'ASC']
                        ]
                    });
                } catch (retryErr) {
                    console.error('[LOGIN] Reintento de conexión falló:', retryErr.message);
                    throw dbErr;
                }
            } else if (dbErr.message.includes('no such column') || dbErr.message.includes('column') || 
                dbErr.message.includes('does not exist') || dbErr.message.includes('username') ||
                dbErr.message.includes('relation')) {
                try {
                    authenticatedUser = await User.findOne({
                        where: { email: sanitizedEmail }
                    });
                } catch (fallbackErr) {
                    console.error(`[LOGIN] Even fallback query failed: ${fallbackErr.message}`);
                    throw fallbackErr;
                }
            } else {
                throw dbErr; // Re-throw if it's a different DB error
            }
        }

        if (authenticatedUser) {
            console.log(`[LOGIN-DEBUG] User found: ${authenticatedUser.email}`);

            // 🛡️ Bloqueo Progresivo contra Fuerza Bruta
            if (authenticatedUser.lockUntil && new Date(authenticatedUser.lockUntil) > new Date()) {
                const diffMs = new Date(authenticatedUser.lockUntil).getTime() - Date.now();
                const minutesLeft = Math.ceil(diffMs / 60000);
                console.warn(`[LOGIN] Blocked attempt for locked user: ${sanitizedEmail}. Minutes left: ${minutesLeft}`);
                return res.status(429).json({
                    error: `Cuenta bloqueada temporalmente por exceso de intentos fallidos. Intente de nuevo en ${minutesLeft} minuto(s).`,
                    locked: true,
                    minutesLeft
                });
            }

            let isMatch = false;
            const currentPassword = authenticatedUser.password || '';

            if (currentPassword.startsWith('$2') || currentPassword.length > 30) {
                isMatch = await bcrypt.compare(password, currentPassword);
            } else {
                // Legacy plaintext password check (constant-time)
                if (safeSecretEqual(password, currentPassword)) {
                    isMatch = true;
                    // Auto-upgrade password to bcrypt
                    try {
                        authenticatedUser.password = password; // El hook beforeUpdate del modelo lo encripta automáticamente
                        await authenticatedUser.save();
                        console.log(`[LOGIN] Auto-upgraded password for user: ${authenticatedUser.email}`);
                    } catch (upgradeErr) {
                        console.error(`[LOGIN] Failed to upgrade password: ${upgradeErr.message}`);
                    }
                } else {
                    isMatch = false;
                }
            }

            console.log(`[LOGIN-DEBUG] Password match result: ${isMatch}`);

            // If password comparison failed, check supervisorPin (PIN login support)
            if (!isMatch && authenticatedUser.supervisorPin) {
                try {
                    const currentPin = String(authenticatedUser.supervisorPin);
                    const crypto = require('crypto');
                    if (currentPin.startsWith('$2') || currentPin.length > 30) {
                        isMatch = await bcrypt.compare(String(password), currentPin);
                        if (!isMatch) {
                            const sha256Pin = crypto.createHash('sha256').update(String(password)).digest('hex');
                            isMatch = await bcrypt.compare(sha256Pin, currentPin);
                        }
                    } else {
                        if (safeSecretEqual(String(password), currentPin)) {
                            isMatch = true;
                        }
                    }
                    if (isMatch) {
                        console.log(`[LOGIN] User ${authenticatedUser.email} authenticated via PIN.`);
                    }
                } catch (pinErr) {
                    console.warn(`[LOGIN] PIN comparison error: ${pinErr.message}`);
                }
            }

            if (isMatch) {
                // Reset failed attempts & register concurrent session ID (permite PC + móvil simultáneos)
                if (!isLoopback) ipFailedAttempts.delete(clientIp);
                const sessionId = generateSessionId();
                const updatedSessions = addSession(authenticatedUser.currentSessionId, sessionId);
                try {
                    await authenticatedUser.update({
                        failedLoginAttempts: 0,
                        lockUntil: null,
                        currentSessionId: updatedSessions
                    });
                    invalidateUserAuthCache(authenticatedUser.id);
                } catch (resetErr) {
                    console.error('[LOGIN] Error resetting failed attempts:', resetErr.message);
                }

                let userPermissions = authenticatedUser.permissions || {};
                if (typeof userPermissions === 'string') {
                    try { userPermissions = JSON.parse(userPermissions); } catch (e) { userPermissions = {}; }
                }

                const {
                    password: _,
                    supervisorPin: __,
                    quickPin: ___,
                    biometricTokenHash: ____,
                    currentSessionId: _____,
                    ...userWithoutPassword
                } = authenticatedUser.toJSON();
                userWithoutPassword.permissions = userPermissions;
                userWithoutPassword.sessionId = sessionId;

                const licenseUtils = require('../utils/licenseUtils');
                const machineId = await licenseUtils.getMachineId();

                const secret = JWT_SECRET;

                const tokenCompanyId = (authenticatedUser.companyId && authenticatedUser.companyId !== 'default' && authenticatedUser.companyId !== 'admin' && authenticatedUser.companyId !== authenticatedUser.id) ? authenticatedUser.companyId : '2';
                userWithoutPassword.companyId = tokenCompanyId;

                const token = jwt.sign(
                    {
                        id: authenticatedUser.id,
                        email: authenticatedUser.email,
                        role: authenticatedUser.role,
                        permissions: userPermissions,
                        companyId: tokenCompanyId,
                        sessionId: sessionId,
                        mid: machineId // Bind token to this specific hardware
                    },
                    secret,
                    { expiresIn: '24h' } // Reducido a 24 horas por seguridad
                );

                console.log(`[LOGIN] Success for user: ${authenticatedUser.email} (ID: ${authenticatedUser.id}, SESS: ${sessionId})`);
                
                res.cookie('authToken', token, {
                    httpOnly: true,
                    secure: isHttpsRequest(req),
                    sameSite: 'lax',
                    path: '/'
                });

                res.json({
                    success: true,
                    token: token, // Se mantiene para compatibilidad móvil, el frontend web debe ignorarlo
                    user: userWithoutPassword
                });

                // Registrar auditoría
                auditController.logAction(
                    authenticatedUser.id,
                    authenticatedUser.companyId,
                    'LOGIN',
                    'Inicio de sesión exitoso',
                    authenticatedUser.id
                );
            } else {
                console.warn(`[LOGIN] Failed for user: ${sanitizedEmail} - Invalid password (IP: ${clientIp}, LAN: ${isPrivateLan})`);

                if (!isPrivateLan) {
                    // Tráfico externo (ej. Tailscale Funnel): bloquear solo por IP (no bloquear la cuenta global en BD para evitar DoS sobre la caja física)
                    // y devolver respuesta uniforme sin oráculo attemptsRemaining.
                    const ipCount = (ipRecord?.count || 0) + 1;
                    const ipLock = ipCount >= 5 ? Date.now() + 15 * 60 * 1000 : 0;
                    ipFailedAttempts.set(clientIp, { count: ipCount, lockUntil: ipLock, lastAttempt: Date.now() });

                    auditController.createAlert(
                        'security_risk',
                        ipLock ? 'critical' : 'high',
                        `Intento remoto fallido (${ipCount}/5) para: ${sanitizedEmail}`,
                        authenticatedUser.id,
                        authenticatedUser.companyId,
                        { ip: clientIp, ipCount, ipLocked: Boolean(ipLock) }
                    );

                    if (ipLock) {
                        return res.status(429).json({
                            error: 'Dirección IP bloqueada temporalmente por 15 minutos debido a exceso de intentos fallidos.',
                            locked: true
                        });
                    }
                    return res.status(401).json({ error: 'Credenciales inválidas' });
                }

                const attempts = (Number(authenticatedUser.failedLoginAttempts) || 0) + 1;
                let lockUntil = null;
                let errorMsg = 'Credenciales inválidas';

                if (attempts >= 5) {
                    lockUntil = new Date(Date.now() + 15 * 60 * 1000); // 15 minutos de bloqueo
                    errorMsg = 'Cuenta bloqueada temporalmente por 15 minutos debido a 5 intentos fallidos consecutivos.';
                    console.warn(`[SECURITY] User ${sanitizedEmail} locked out for 15 minutes due to 5 failed attempts.`);
                } else {
                    errorMsg = `Credenciales inválidas. Intentos restantes antes de bloqueo temporal: ${5 - attempts}`;
                }

                try {
                    await authenticatedUser.update({
                        failedLoginAttempts: attempts,
                        lockUntil: lockUntil
                    });
                } catch (updErr) {
                    console.error('[SECURITY] Error updating failed attempts:', updErr.message);
                }

                // Generar alerta de seguridad
                auditController.createAlert(
                    'security_risk',
                    attempts >= 5 ? 'critical' : 'high',
                    `Intento de inicio de sesión fallido (${attempts}/5) para: ${sanitizedEmail}`,
                    authenticatedUser.id,
                    authenticatedUser.companyId,
                    { ip: clientIp, attempts, lockUntil }
                );

                if (!isLoopback) {
                    const ipCount = (ipRecord?.count || 0) + 1;
                    const ipLock = ipCount >= 5 ? Date.now() + 15 * 60 * 1000 : 0;
                    ipFailedAttempts.set(clientIp, { count: ipCount, lockUntil: ipLock, lastAttempt: Date.now() });
                }

                res.status(attempts >= 5 ? 429 : 401).json({ 
                    error: errorMsg, 
                    attemptsRemaining: Math.max(0, 5 - attempts),
                    locked: attempts >= 5
                });
            }
        } else {
            // Igualar tiempo de respuesta (mitigar oráculo de temporización sobre existencia de usuarios)
            await bcrypt.compare(String(password || ''), DUMMY_BCRYPT_HASH).catch(() => {});
            console.warn(`[LOGIN] Failed for user: ${sanitizedEmail} - User not found (IP: ${clientIp})`);

            let ipLocked = false;
            if (!isLoopback) {
                const ipCount = (ipRecord?.count || 0) + 1;
                const ipLock = ipCount >= 5 ? Date.now() + 15 * 60 * 1000 : 0;
                ipFailedAttempts.set(clientIp, { count: ipCount, lockUntil: ipLock, lastAttempt: Date.now() });
                if (ipCount >= 5) {
                    ipLocked = true;
                    console.warn(`[SECURITY] IP ${clientIp} locked out for 15 minutes due to 5 failed attempts.`);
                }
            }
            
            auditController.createAlert(
                'security_risk',
                ipLocked ? 'critical' : 'medium',
                `Intento de inicio de sesión fallido. Usuario no encontrado: ${sanitizedEmail}`,
                null,
                null,
                { ip: clientIp, ipLocked }
            );

            if (ipLocked) {
                return res.status(429).json({ 
                    error: 'Dirección IP bloqueada temporalmente por 15 minutos debido a 5 intentos fallidos consecutivos.',
                    locked: true
                });
            }

            res.status(401).json({ error: 'Credenciales inválidas' });
        }
    } catch (error) {
        console.error('[LOGIN] Internal error stack trace:', error.stack);
        res.status(500).json({
            error: 'Error interno del servidor'
        });
    }
});

// POST /auth/logout - Revocar sesión activa en BD/caché y limpiar cookie HttpOnly
router.post('/logout', validate(logoutSchema), async (req, res) => {
    try {
        const authHeader = req.headers['authorization'];
        const cookieToken = req.cookies ? req.cookies.authToken : null;
        const token = (authHeader && authHeader.startsWith('Bearer ')) ? authHeader.slice(7) : cookieToken;
        if (token) {
            let decoded = null;
            for (const sec of [JWT_SECRET, process.env.LEGACY_HMAC_SECRET].filter(Boolean)) {
                try {
                    decoded = jwt.verify(token, sec, { algorithms: ['HS256'] });
                    break;
                } catch (_) {}
            }
            if (decoded && decoded.id) {
                invalidateUserAuthCache(decoded.id);
                const dbUser = await User.findByPk(decoded.id, { attributes: ['id', 'currentSessionId'] }).catch(() => null);
                const allDevices = Boolean(req.body && req.body.allDevices);
                const nextSessionState = revokeSession(dbUser?.currentSessionId, decoded.sessionId, { allDevices });
                await User.update(
                    { currentSessionId: nextSessionState },
                    { where: { id: decoded.id } }
                ).catch(() => {});
            }
        }
    } catch (_) {}

    res.clearCookie('authToken', {
        httpOnly: true,
        secure: isHttpsRequest(req),
        sameSite: 'lax',
        path: '/'
    });
    res.json({ success: true, message: 'Sesión cerrada correctamente' });
});

// GET /auth/me - Refresh current user data
router.get('/me', (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const cookieToken = req.cookies ? req.cookies.authToken : null;
    const token = (authHeader && authHeader.startsWith('Bearer ')) ? authHeader.slice(7) : cookieToken;
    if (!token) {
        return res.json({ authenticated: false, user: null });
    }
    let decoded = null;
    for (const sec of [JWT_SECRET, process.env.LEGACY_HMAC_SECRET].filter(Boolean)) {
        try {
            decoded = jwt.verify(token, sec, { algorithms: ['HS256'] });
            break;
        } catch (_) {}
    }
    if (!decoded) {
        return res.json({ authenticated: false, user: null });
    }
    req.user = decoded;
    next();
}, async (req, res) => {
    if (!req.user || !req.user.id) {
        return res.json({ authenticated: false, user: null });
    }
    try {
        const user = await require('../database/models').User.findByPk(req.user.id);
        if (!user || user.status !== 'active') {
            return res.json({ authenticated: false, user: null });
        }
        const dbSession = user.currentSessionId ? String(user.currentSessionId) : '';
        const tokenSession = req.user.sessionId ? String(req.user.sessionId) : '';
        if (!isSessionValid(dbSession, tokenSession)) {
            return res.json({ authenticated: false, user: null });
        }
        if (req.user.mid) {
            const licenseUtils = require('../utils/licenseUtils');
            const currentMid = await licenseUtils.getMachineId();
            if (currentMid && String(req.user.mid) !== String(currentMid)) {
                return res.json({ authenticated: false, user: null });
            }
        }

        const {
            password: _,
            supervisorPin: __,
            quickPin: ___,
            biometricTokenHash: ____,
            currentSessionId: _____,
            ...userWithoutPassword
        } = user.toJSON();
        let userPermissions = userWithoutPassword.permissions || {};
        if (typeof userPermissions === 'string') {
            try { userPermissions = JSON.parse(userPermissions); } catch (e) { userPermissions = {}; }
        }
        userWithoutPassword.permissions = userPermissions;
        if (!userWithoutPassword.companyId || userWithoutPassword.companyId === 'default' || userWithoutPassword.companyId === 'admin' || userWithoutPassword.companyId === userWithoutPassword.id) {
            userWithoutPassword.companyId = '2';
        }
        res.json({ authenticated: true, user: userWithoutPassword });
    } catch (e) {
        res.json({ authenticated: false, user: null });
    }
});

// GET /auth/cashiers - Get list of cashiers for mobile selection
// Now requires verifyToken to ensure only users of that company are shown
router.get('/cashiers', require('../middleware/auth').verifyToken, async (req, res) => {
    const users = await User.findAll({
        where: { 
            status: 'active',
            companyId: req.user.companyId
        },
        attributes: ['id', 'name', 'username', 'role']
    });
    res.json(users);
});

/**
 * POST /change-pin - Update user PIN/Password (Protected)
 */
router.post('/change-pin', require('../middleware/auth').verifyToken, validate(changePinSchema), async (req, res) => {
    try {
        const { oldPin, newPin } = req.body;
        if (!oldPin || !newPin) {
            return res.status(400).json({ error: 'Faltan datos (PIN actual y nuevo)' });
        }

        const user = await User.findByPk(req.user.id);
        if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });

        let isMatch = false;
        const currentPassword = user.password || '';
        if (currentPassword.startsWith('$2') || currentPassword.length > 30) {
            isMatch = await bcrypt.compare(oldPin, currentPassword);
        } else {
            isMatch = false; // Plaintext PINs are no longer accepted
        }

        if (!isMatch) {
            return res.status(401).json({ error: 'PIN actual incorrecto' });
        }

        const revokedSessions = revokeSession(user.currentSessionId, null, { allDevices: true });
        await user.update({
            password: newPin,
            currentSessionId: revokedSessions
        }); // El hook beforeUpdate del modelo encripta password automáticamente
        try {
            invalidateUserAuthCache(req.user.id);
        } catch (cErr) {}
        try {
            const SupabaseSyncService = require('../services/SupabaseSyncService');
            SupabaseSyncService.queueUser(user).catch(() => {});
        } catch (_syncUserErr) {}
        try {
            const io = req.app?.get?.('io');
            disconnectUserSockets(io, user.id, 'Tu PIN o contraseña fue actualizado. Inicia sesión nuevamente.');
        } catch (_sockErr) {}

        console.log(`[AUTH] PIN updated and sessions revoked for user: ${user.username}`);
        res.json({ success: true, message: 'PIN actualizado correctamente', sessionsRevoked: true });
    } catch (error) {
        console.error('Change pin error:', error);
        res.status(500).json({ error: 'Error al cambiar el PIN' });
    }
});

// GET /supervisors - List available supervisors for authorization
router.get('/supervisors', require('../middleware/auth').verifyToken, async (req, res) => {
    try {
        const supervisors = await require('../services/AuthorizationService').getAvailableSupervisors(req.user.companyId);
        res.json(supervisors);
    } catch (error) {
        res.status(500).json({ message: error.message });
    }
});

// POST /supervisor-authorize - Validar PIN de supervisor y autorizar acción
router.post('/supervisor-authorize', require('../middleware/auth').verifyToken, validate(supervisorAuthorizeSchema), async (req, res) => {
    try {
        const AuthorizationService = require('../services/AuthorizationService');
        const approval = await AuthorizationService.authorizeAction(req.user, req.body);
        res.json(approval);
    } catch (error) {
        console.error('[AUTH] Error supervisor-authorize:', error);
        res.status(400).json({ message: error.message || 'Error al validar autorización' });
    }
});

router.post('/supervisor_authorize', require('../middleware/auth').verifyToken, validate(supervisorAuthorizeSchema), async (req, res) => {
    try {
        const AuthorizationService = require('../services/AuthorizationService');
        const approval = await AuthorizationService.authorizeAction(req.user, req.body);
        res.json(approval);
    } catch (error) {
        console.error('[AUTH] Error supervisor-authorize:', error);
        res.status(400).json({ message: error.message || 'Error al validar autorización' });
    }
});

// GET /public-cashiers - Zero-auth user list for offline PIN entry on mobile (solo LAN privada; por Tailscale Funnel/proxy externo exige JWT)
router.get('/public-cashiers', verifyLicense, (req, res, next) => {
    if (isPrivateLanClient(req)) {
        return next();
    }
    return require('../middleware/auth').verifyToken(req, res, next);
}, async (req, res) => {
    try {
        const { User } = require('../database/models');
        const { Op } = require('sequelize');
        
        // Ignorar req.query.companyId para prevenir enumeración cross-tenant sin autenticar
        const targetCompanyId = String(req.user?.companyId || process.env.DEFAULT_COMPANY_ID || '2');
        const whereClause = {
            status: 'active',
            role: { [Op.in]: ['cashier', 'seller', 'user', 'cajero', 'vendedor'] },
            companyId: targetCompanyId
        };

        const users = await User.findAll({
            where: whereClause,
            attributes: ['id', 'username', 'name', 'avatarColor', 'companyId'],
            raw: true
        });
        res.json(users);
    } catch (error) {
        console.error('[AUTH] Error get public-cashiers:', error);
        res.status(500).json({ error: 'Error al consultar cajeros' });
    }
});

// POST /quick-unlock - Desbloqueo rápido de sesión por PIN o contraseña tras inactividad
router.post('/quick-unlock', quickUnlockLimiter, require('../middleware/auth').verifyToken, validate(quickUnlockSchema), async (req, res) => {
    try {
        const { pinOrPassword } = req.body;
        if (!pinOrPassword) {
            return res.status(400).json({ error: 'Ingrese su PIN o contraseña de desbloqueo' });
        }

        const user = await User.findByPk(req.user.id);
        if (!user || user.status !== 'active') {
            return res.status(401).json({ error: 'Usuario no disponible o inactivo' });
        }
        if (user.lockUntil && new Date(user.lockUntil) > new Date()) {
            return res.status(423).json({ error: 'Cuenta bloqueada temporalmente por intentos fallidos' });
        }

        let isMatch = false;
        const inputStr = String(pinOrPassword).trim();

        // 1. Verificar quickPin (PIN de cajero)
        if (user.quickPin) {
            if (user.quickPin.startsWith('$2')) {
                isMatch = await bcrypt.compare(inputStr, user.quickPin);
            } else if (safeSecretEqual(inputStr, user.quickPin)) {
                isMatch = true;
                user.quickPin = await bcrypt.hash(inputStr, 10);
                await user.save().catch(() => {});
            }
        }

        // 2. Verificar supervisorPin (soporta formato actual bcrypt(sha256(pin)) y legado bcrypt(pin))
        if (!isMatch && user.supervisorPin) {
            const currentPin = String(user.supervisorPin);
            const shaInput = crypto.createHash('sha256').update(inputStr).digest('hex');
            if (currentPin.startsWith('$2')) {
                isMatch = await bcrypt.compare(shaInput, currentPin);
                if (!isMatch) {
                    isMatch = await bcrypt.compare(inputStr, currentPin);
                }
            } else if (safeSecretEqual(inputStr, currentPin)) {
                isMatch = true;
                user.supervisorPin = await bcrypt.hash(shaInput, 10);
                await user.save().catch(() => {});
            }
        }

        // 3. Verificar contraseña de usuario
        if (!isMatch && user.password) {
            if (user.password.startsWith('$2')) {
                isMatch = await bcrypt.compare(inputStr, user.password);
            } else if (safeSecretEqual(inputStr, user.password)) {
                isMatch = true;
                user.password = await bcrypt.hash(inputStr, 10);
                await user.save().catch(() => {});
            }
        }

        if (isMatch) {
            if (user.failedLoginAttempts > 0 || user.lockUntil) {
                await user.update({ failedLoginAttempts: 0, lockUntil: null }).catch(() => {});
            }
            auditController.logAction(
                user.id,
                user.companyId,
                'UNLOCK',
                'Desbloqueo rápido de terminal exitoso',
                user.id
            );
            return res.json({ success: true, message: 'Terminal desbloqueado exitosamente' });
        } else {
            const attempts = (user.failedLoginAttempts || 0) + 1;
            const lockUntil = attempts >= 5 ? new Date(Date.now() + 15 * 60 * 1000) : null;
            await user.update({ failedLoginAttempts: attempts, lockUntil }).catch(() => {});
            return res.status(401).json({ error: 'PIN o contraseña incorrecta' });
        }
    } catch (err) {
        console.error('[AUTH] Error quick-unlock:', err);
        res.status(500).json({ error: 'Error al verificar credenciales' });
    }
});

// POST /set-quick-pin - Configurar PIN rápido de cajero (Requiere re-autenticación obligatoria)
router.post('/set-quick-pin', require('../middleware/auth').verifyToken, validate(setQuickPinSchema), async (req, res) => {
    try {
        const { pin, currentPassword } = req.body;
        if (!pin || String(pin).length < 4) {
            return res.status(400).json({ error: 'El PIN debe tener al menos 4 dígitos' });
        }

        const user = await User.findByPk(req.user.id);
        if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });

        // Si el usuario ya tiene contraseña o PIN configurado, exigir verificación de identidad
        if (user.password || user.quickPin) {
            if (!currentPassword) {
                return res.status(400).json({ error: 'Se requiere su contraseña o PIN actual para confirmar la operación' });
            }

            let isAuthValid = false;
            const curPass = user.password || '';
            if (curPass.startsWith('$2') || curPass.length > 30) {
                isAuthValid = await bcrypt.compare(String(currentPassword), curPass);
            } else if (safeSecretEqual(String(currentPassword), curPass)) {
                isAuthValid = true;
            }

            if (!isAuthValid && user.quickPin) {
                if (user.quickPin.startsWith('$2')) {
                    isAuthValid = await bcrypt.compare(String(currentPassword), user.quickPin);
                }
            }

            if (!isAuthValid) {
                return res.status(401).json({ error: 'Credenciales actuales incorrectas. No se puede configurar el nuevo PIN.' });
            }
        }

        const hashedPin = await bcrypt.hash(String(pin).trim(), 10);
        user.quickPin = hashedPin;
        await user.save();

        res.json({ success: true, message: 'PIN rápido configurado con éxito' });
    } catch (err) {
        console.error('[AUTH] Error set-quick-pin:', err);
        res.status(500).json({ error: 'Error al guardar PIN rápido' });
    }
});

// ============================================================================
// 🔒 ENDPOINTS DE AUTENTICACIÓN Y ENROLAMIENTO BIOMÉTRICO v2 (ECDSA P-256 HARDWARE-BACKED)
// Arquitectura Zero-Trust: La llave privada vive exclusivamente en AndroidKeyStore (TEE/StrongBox)
// vinculada a BIOMETRIC_STRONG + CryptoObject. El backend guarda solo la clave pública SPKI
// y verifica firmas ECDSA SHA-256 sobre retos de un solo uso con TTL de 60s.
// ============================================================================

// POST /auth/biometrics/challenge - Emite un reto criptográfico de un solo uso (TTL 60s)
router.post('/biometrics/challenge', quickUnlockLimiter, validate(biometricChallengeSchema), async (req, res) => {
    const clientIp = getEffectiveClientIp(req);
    const isLoopback = isDirectLocalHost(req);
    const ipRecord = ipFailedAttempts.get(clientIp);
    if (!isLoopback && ipRecord && ipRecord.lockUntil && ipRecord.lockUntil > Date.now()) {
        const minutesLeft = Math.ceil((ipRecord.lockUntil - Date.now()) / 60000);
        return res.status(429).json({
            error: `Dirección IP bloqueada temporalmente. Intente en ${minutesLeft} minuto(s).`,
            locked: true,
            minutesLeft
        });
    }

    const { userId = null, username = null } = req.body || {};
    const issued = issueBiometricChallenge({ userId, username, ip: clientIp });

    return res.json({
        success: true,
        challengeId: issued.challengeId,
        challenge: issued.challenge,
        expiresInMs: issued.expiresInMs
    });
});

// POST /auth/biometrics/register - Registrar clave pública ECDSA P-256 generada en hardware
router.post('/biometrics/register', require('../middleware/auth').verifyToken, validate(biometricRegisterSchema), async (req, res) => {
    try {
        const { publicKeySpki, deviceName } = req.body || {};
        if (!publicKeySpki) {
            return res.status(400).json({
                code: 'BIOMETRIC_V2_REQUIRED',
                error: 'El registro biométrico requiere una clave pública ECDSA P-256 generada en hardware seguro (v2).'
            });
        }

        const parsedKey = parseEcdsaP256SpkiPublicKey(publicKeySpki);
        if (!parsedKey) {
            return res.status(400).json({
                error: 'Clave pública biométrica inválida. Se requiere formato SPKI DER ECDSA P-256.'
            });
        }

        let user = null;
        if (req.user?.id) {
            user = await User.findByPk(String(req.user.id));
        }
        if (!user && req.user?.username) {
            user = await User.findOne({ where: { username: req.user.username } });
        }
        if (!user && req.user?.email) {
            user = await User.findOne({ where: { email: req.user.email } });
        }
        if (!user) {
            return res.status(404).json({ error: 'Usuario no encontrado en la base de datos' });
        }

        user.biometricTokenHash = `${BIOMETRIC_V2_PREFIX}${parsedKey.canonicalBase64}`;
        user.biometricEnrolledAt = new Date();
        user.biometricDeviceName = (deviceName || 'Terminal POS').trim().substring(0, 100);
        await user.save();

        auditController.logAction(
            user.id,
            resolveCompanyId(user.companyId),
            'BIOMETRIC_REGISTER',
            `Huella dactilar ECDSA P-256 v2 registrada en dispositivo: ${user.biometricDeviceName}`,
            user.id
        );

        return res.json({
            success: true,
            version: 2,
            message: 'Huella dactilar registrada y vinculada al hardware seguro de este dispositivo',
            enrolledAt: user.biometricEnrolledAt,
            deviceName: user.biometricDeviceName
        });
    } catch (err) {
        console.error('[AUTH] Error en /biometrics/register:', err);
        return res.status(500).json({ error: 'Error al registrar huella dactilar' });
    }
});

// GET /auth/biometrics/status - Consulta el estado de enrolamiento biométrico v2 del usuario actual
router.get('/biometrics/status', require('../middleware/auth').verifyToken, async (req, res) => {
    try {
        const user = await User.findByPk(req.user.id);
        if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });

        const stored = String(user.biometricTokenHash || '');
        const isV2Enrolled = stored.startsWith(BIOMETRIC_V2_PREFIX);
        return res.json({
            enrolled: isV2Enrolled,
            version: isV2Enrolled ? 2 : null,
            requiresReEnroll: Boolean(stored && !isV2Enrolled),
            enrolledAt: isV2Enrolled ? (user.biometricEnrolledAt || null) : null,
            deviceName: isV2Enrolled ? (user.biometricDeviceName || null) : null
        });
    } catch (err) {
        console.error('[AUTH] Error en /biometrics/status:', err);
        return res.status(500).json({ error: 'Error al verificar estado biométrico' });
    }
});

// POST /auth/biometrics/login - Inicio de sesión biométrico v2 (challenge-response ECDSA P-256)
router.post('/biometrics/login', validate(biometricLoginSchema), async (req, res) => {
    const { userId, username, challengeId, signature } = req.body || {};
    const clientIp = getEffectiveClientIp(req);
    const isLoopback = isDirectLocalHost(req);
    const isPrivateLan = isPrivateLanClient(req);

    // 🛡️ Bloqueo estricto por IP
    const ipRecord = ipFailedAttempts.get(clientIp);
    if (!isLoopback && ipRecord && ipRecord.lockUntil && ipRecord.lockUntil > Date.now()) {
        const minutesLeft = Math.ceil((ipRecord.lockUntil - Date.now()) / 60000);
        return res.status(429).json({
            error: `Dirección IP bloqueada temporalmente. Intente en ${minutesLeft} minuto(s).`,
            locked: true,
            minutesLeft
        });
    }

    if ((!userId && !username) || !challengeId || !signature) {
        return res.status(401).json({
            code: 'BIOMETRIC_V2_REQUIRED',
            error: 'La biometría legacy v1 fue retirada por seguridad. Inicia sesión con tu contraseña y vuelve a registrar tu huella.'
        });
    }

    try {
        let user = null;
        if (userId) {
            user = await User.findByPk(String(userId));
        }
        if (!user && username) {
            const sanitized = String(username).trim().toLowerCase();
            user = await User.findOne({
                where: {
                    [require('sequelize').Op.or]: [
                        { username: sanitized },
                        { email: sanitized }
                    ]
                }
            });
        }

        if (!user) {
            verifyEcdsaBiometricChallenge({ challengeId, userId: null, signature: '', storedBiometricTokenHash: '' });
            if (!isLoopback) {
                const ipCount = (ipRecord?.count || 0) + 1;
                const ipLock = ipCount >= 5 ? Date.now() + 15 * 60 * 1000 : 0;
                ipFailedAttempts.set(clientIp, { count: ipCount, lockUntil: ipLock, lastAttempt: Date.now() });
            }
            if (!isPrivateLan) {
                return res.status(401).json({ error: 'Autenticación biométrica inválida' });
            }
            return res.status(404).json({ error: 'Usuario no encontrado' });
        }
        if (user.status !== 'active') {
            verifyEcdsaBiometricChallenge({ challengeId, userId: user.id, signature: '', storedBiometricTokenHash: '' });
            return res.status(401).json({ error: !isPrivateLan ? 'Autenticación biométrica inválida' : 'Cuenta desactivada o suspendida. Contacta al administrador.' });
        }

        // 🛡️ Bloqueo Progresivo de cuenta
        if (user.lockUntil && new Date(user.lockUntil) > new Date()) {
            const diffMs = new Date(user.lockUntil).getTime() - Date.now();
            const minutesLeft = Math.ceil(diffMs / 60000);
            return res.status(429).json({
                error: `Cuenta bloqueada temporalmente por intentos fallidos. Intente de nuevo en ${minutesLeft} minuto(s).`,
                locked: true,
                minutesLeft
            });
        }

        const verifyRes = verifyEcdsaBiometricChallenge({
            challengeId,
            userId: user.id,
            signature,
            storedBiometricTokenHash: user.biometricTokenHash
        });

        if (!verifyRes.valid) {
            if (verifyRes.code === 'BIOMETRIC_CHALLENGE_EXPIRED' || verifyRes.code === 'BIOMETRIC_CHALLENGE_MISMATCH') {
                return res.status(401).json({ code: verifyRes.code, error: verifyRes.error });
            }
            if (verifyRes.code === 'BIOMETRIC_NOT_ENROLLED') {
                return res.status(!isPrivateLan ? 401 : 400).json({
                    error: !isPrivateLan
                        ? 'Autenticación biométrica inválida'
                        : 'Este usuario no tiene huella dactilar registrada en el sistema. Ingrese con contraseña.'
                });
            }
            if (verifyRes.code === 'BIOMETRIC_V2_REQUIRED') {
                return res.status(401).json({
                    code: 'BIOMETRIC_V2_REQUIRED',
                    error: 'Tu registro biométrico anterior (v1) caducó por actualización de seguridad. Ingresa con contraseña y vuelve a registrar tu huella.'
                });
            }
        }
        const isMatch = verifyRes.valid;

        if (!isMatch) {
            if (!isPrivateLan) {
                const ipCount = (ipRecord?.count || 0) + 1;
                const ipLock = ipCount >= 5 ? Date.now() + 15 * 60 * 1000 : 0;
                ipFailedAttempts.set(clientIp, { count: ipCount, lockUntil: ipLock, lastAttempt: Date.now() });
                auditController.createAlert(
                    'security_risk',
                    ipLock ? 'critical' : 'high',
                    `Fallo biométrico remoto (${ipCount}/5) para usuario: ${user.username || user.email}`,
                    user.id,
                    resolveCompanyId(user.companyId),
                    { ip: clientIp, ipCount, ipLocked: Boolean(ipLock) }
                );
                return res.status(ipLock ? 429 : 401).json({
                    error: ipLock ? 'Dirección IP bloqueada temporalmente por intentos fallidos.' : 'Autenticación biométrica inválida'
                });
            }

            const attempts = (Number(user.failedLoginAttempts) || 0) + 1;
            let lockUntil = null;
            let errorMsg = 'Firma biométrica de hardware inválida o rechazada.';

            if (attempts >= 5) {
                lockUntil = new Date(Date.now() + 15 * 60 * 1000);
                errorMsg = 'Cuenta bloqueada temporalmente por 15 minutos debido a 5 intentos fallidos consecutivos.';
            }

            await user.update({
                failedLoginAttempts: attempts,
                lockUntil: lockUntil
            }).catch(() => {});

            if (!isLoopback) {
                const ipCount = (ipRecord?.count || 0) + 1;
                const ipLock = ipCount >= 5 ? Date.now() + 15 * 60 * 1000 : 0;
                ipFailedAttempts.set(clientIp, { count: ipCount, lockUntil: ipLock, lastAttempt: Date.now() });
            }

            auditController.createAlert(
                'security_risk',
                attempts >= 5 ? 'critical' : 'high',
                `Fallo de autenticación biométrica ECDSA v2 (${attempts}/5) para usuario: ${user.username || user.email}`,
                user.id,
                resolveCompanyId(user.companyId),
                { ip: clientIp, attempts, lockUntil }
            );

            return res.status(401).json({ error: errorMsg });
        }

        // Éxito: Resetear intentos fallidos y agregar sesión legítima concurrente
        if (!isLoopback) ipFailedAttempts.delete(clientIp);
        const sessionId = generateSessionId();
        const updatedSessions = addSession(user.currentSessionId, sessionId);

        await user.update({
            failedLoginAttempts: 0,
            lockUntil: null,
            currentSessionId: updatedSessions
        }).catch(() => {});
        invalidateUserAuthCache(user.id);

        let userPermissions = user.permissions || {};
        if (typeof userPermissions === 'string') {
            try { userPermissions = JSON.parse(userPermissions); } catch (_) { userPermissions = {}; }
        }

        const {
            password: _,
            supervisorPin: __,
            quickPin: ___,
            biometricTokenHash: ____,
            currentSessionId: _____,
            ...userWithoutPassword
        } = user.toJSON();
        userWithoutPassword.permissions = userPermissions;
        userWithoutPassword.sessionId = sessionId;

        const licenseUtils = require('../utils/licenseUtils');
        const machineId = await licenseUtils.getMachineId();

        const tokenCompanyId = (user.companyId && user.companyId !== 'default' && user.companyId !== 'admin' && user.companyId !== user.id) ? user.companyId : '2';
        userWithoutPassword.companyId = tokenCompanyId;

        const token = jwt.sign(
            {
                id: user.id,
                email: user.email,
                role: user.role,
                permissions: userPermissions,
                companyId: tokenCompanyId,
                sessionId: sessionId,
                mid: machineId
            },
            JWT_SECRET,
            { expiresIn: '24h' }
        );

        res.cookie('authToken', token, {
            httpOnly: true,
            secure: isHttpsRequest(req),
            sameSite: 'lax',
            path: '/'
        });

        auditController.logAction(
            user.id,
            resolveCompanyId(user.companyId),
            'LOGIN_BIOMETRIC',
            `Inicio de sesión ECDSA P-256 v2 con Huella Dactilar (Dispositivo: ${user.biometricDeviceName || 'POS Terminal'})`,
            user.id
        );

        return res.json({
            success: true,
            version: 2,
            token: token,
            user: userWithoutPassword
        });
    } catch (err) {
        console.error('[AUTH] Error en /biometrics/login:', err);
        return res.status(500).json({ error: 'Error en el proceso de inicio de sesión biométrico' });
    }
});

// DELETE /auth/biometrics/revoke - Desvincular huella dactilar del usuario
router.delete('/biometrics/revoke', require('../middleware/auth').verifyToken, async (req, res) => {
    try {
        const user = await User.findByPk(req.user.id);
        if (!user) return res.status(404).json({ error: 'Usuario no encontrado' });

        user.biometricTokenHash = null;
        user.biometricEnrolledAt = null;
        user.biometricDeviceName = null;
        await user.save();

        auditController.logAction(
            user.id,
            resolveCompanyId(user.companyId),
            'BIOMETRIC_REVOKE',
            'Huella dactilar desvinculada exitosamente',
            user.id
        );

        return res.json({
            success: true,
            message: 'Huella dactilar desvinculada exitosamente'
        });
    } catch (err) {
        console.error('[AUTH] Error en /biometrics/revoke:', err);
        return res.status(500).json({ error: 'Error al desvincular huella dactilar' });
    }
});

module.exports = router;
