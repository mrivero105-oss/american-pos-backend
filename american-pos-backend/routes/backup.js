const express = require('express');
const router = express.Router();
const { exec, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const { isSuperAdmin } = require('../middleware/auth');
const validate = require('../middleware/validate');
const {
    exploreBackupSchema,
    encryptBackupSchema,
    restorePathSchema,
    cloudMirrorSyncSchema,
    cloudMirrorConfigSchema,
    cloudMirrorBrowseSchema,
    uploadBackupSchema,
    generateBackupSchema,
    restoreFilenameSchema
} = require('../schemas/backupSchema');
const { sequelize } = require('../database/connection');

// El directorio de respaldos debe estar en UserData para ser escribible en producción
const backupDir = process.env.USER_DATA_PATH
    ? path.join(process.env.USER_DATA_PATH, 'backups')
    : path.join(process.cwd(), 'backups');

if (!fs.existsSync(backupDir)) {
    fs.mkdirSync(backupDir, { recursive: true });
}

// Obtiene credenciales activas de PostgreSQL desde DbConfigManager con respaldo a variables de entorno
const getActivePgConnectionParams = () => {
    let host = process.env.DB_HOST || '127.0.0.1';
    let port = String(process.env.DB_PORT || '5432');
    let user = process.env.DB_USER || 'postgres';
    let dbName = process.env.DB_NAME || 'americanpos';
    let password = process.env.DB_PASSWORD || '';

    try {
        const DbConfigManager = require('../config/dbConfigManager');
        const cfg = DbConfigManager ? DbConfigManager.getConfig() : null;
        if (cfg) {
            if (cfg.host) host = cfg.host;
            if (cfg.port) port = String(cfg.port);
            if (cfg.user) user = cfg.user;
            if (cfg.database) dbName = cfg.database;
            if (cfg.password !== undefined) password = cfg.password;
        }
    } catch (_cfgErr) {
        // Fallback a variables de entorno ya asignadas
    }

    return { host, port, user, dbName, password };
};

// Configurar multer para subida manual de respaldos PostgreSQL (con límite DoS de 500 MB)
const upload = multer({
    limits: {
        fileSize: 500 * 1024 * 1024
    },
    storage: multer.diskStorage({
        destination: (req, file, cb) => {
            cb(null, backupDir);
        },
        filename: (req, file, cb) => {
            const ext = path.extname(file.originalname).toLowerCase();
            const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
            if (ext === '.zip') {
                cb(null, `master_snapshot_manual_${timestamp}.zip`);
            } else {
                cb(null, `backup_manual_${timestamp}${ext}`);
            }
        }
    }),
    fileFilter: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase();
        if (ext === '.zip' || ext === '.sql' || ext === '.json' || ext === '.enc') {
            cb(null, true);
        } else {
            cb(new Error('Formato no soportado. El sistema opera exclusivamente con respaldos PostgreSQL (.zip, .sql, .json o .enc).'));
        }
    }
});

// Lee solo los primeros N bytes sin cargar respaldos grandes completos en memoria (anti-OOM)
const readFileHead = (targetPath, numBytes = 16) => {
    const fd = fs.openSync(targetPath, 'r');
    try {
        const buf = Buffer.alloc(numBytes);
        const bytesRead = fs.readSync(fd, buf, 0, numBytes, 0);
        return buf.subarray(0, bytesRead);
    } finally {
        try { fs.closeSync(fd); } catch (_) {}
    }
};

// Inspección anti-RCE multilínea para respaldos .sql antes de pasarlos a psql:
// bloquea metacomandos psql (\!, \i, \o, \g |, \copy, etc.), COPY ... PROGRAM (incluso multilínea
// o con comentarios /*...*/ intercalados), funciones peligrosas de superusuario y lenguaje C.
const assertSafeSqlBackupFile = async (sqlPath) => {
    const readline = require('readline');
    const stream = fs.createReadStream(sqlPath, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let inCopyStdin = false;
    let inBlockComment = false;
    let inSingleQuote = false;
    let inEscapeString = false;
    let dollarTag = null;
    let lineNo = 0;
    let statementBuf = '';
    let statementStartLine = 1;

    const inspectSqlStatement = (rawStmt, startLine) => {
        const normalized = String(rawStmt || '').replace(/\s+/g, ' ').trim();
        if (!normalized) return;

        if (/\bCOPY\b[\s\S]*\bPROGRAM\b/i.test(normalized)) {
            throw new Error(`SECURITY_BLOCK: El archivo SQL contiene una sentencia COPY ... PROGRAM prohibida (línea ${startLine}).`);
        }
        // Solo permitir COPY ... FROM stdin (generado por pg_dump); bloquear COPY FROM/TO archivos del servidor.
        if (/^COPY\b/i.test(normalized) && !/^COPY\b[\s\S]+\bFROM\s+stdin\s*;?$/i.test(normalized)) {
            throw new Error(`SECURITY_BLOCK: El archivo SQL contiene una sentencia COPY desde/hacia archivo no permitida (línea ${startLine}).`);
        }
        if (/\b(?:lo_import|lo_export|pg_read_file|pg_read_binary_file|pg_write_file|pg_ls_dir|pg_execute_server_program|dblink\w*)\s*\(/i.test(normalized)) {
            throw new Error(`SECURITY_BLOCK: El archivo SQL invoca una función de sistema/red prohibida (línea ${startLine}).`);
        }
        if (/\b(?:ALTER|CREATE)\s+(?:ROLE|USER|SYSTEM)\b/i.test(normalized)) {
            throw new Error(`SECURITY_BLOCK: El archivo SQL intenta alterar configuración global o roles PostgreSQL (línea ${startLine}).`);
        }
        if (/\b(?:SET\s+(?:LOCAL\s+|SESSION\s+)?(?:ROLE|SESSION\s+AUTHORIZATION)|RESET\s+(?:ROLE|SESSION\s+AUTHORIZATION))\b/i.test(normalized)) {
            throw new Error(`SECURITY_BLOCK: El archivo SQL intenta cambiar de rol PostgreSQL (línea ${startLine}).`);
        }
        if (/^DO\b\s+(?:LANGUAGE\b|\$)/i.test(normalized)) {
            throw new Error(`SECURITY_BLOCK: El archivo SQL contiene un bloque DO anónimo prohibido (línea ${startLine}).`);
        }
        if (/\bCREATE\b[\s\S]*\b(?:FUNCTION|PROCEDURE)\b[\s\S]*\bLANGUAGE\s+(?:'?c'?|'?internal'?|'?plpython\w*'?|'?plperl\w*'?|'?plsh'?)\b/i.test(normalized)) {
            throw new Error(`SECURITY_BLOCK: El archivo SQL intenta registrar una función en lenguaje no confiable (línea ${startLine}).`);
        }
        if (/\bCREATE\b[\s\S]*\b(?:FUNCTION|PROCEDURE)\b/i.test(normalized) && /\bEXECUTE\b\s+/i.test(normalized)) {
            throw new Error(`SECURITY_BLOCK: El archivo SQL contiene una función con EXECUTE dinámico prohibido (línea ${startLine}).`);
        }
    };

    const matchDollarTag = (str, pos) => {
        if (str[pos] !== '$') return null;
        const m = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(str.slice(pos));
        return m ? m[0] : null;
    };

    try {
        for await (const rawLine of rl) {
            lineNo += 1;
            const trimmed = rawLine.trim();
            if (inCopyStdin) {
                if (trimmed === '\\.') {
                    inCopyStdin = false;
                }
                continue;
            }

            if (!inSingleQuote && !dollarTag && !inBlockComment && trimmed.startsWith('\\')) {
                if (!/^\\(?:restrict|unrestrict)\b/i.test(trimmed)) {
                    throw new Error(`SECURITY_BLOCK: El archivo SQL contiene un metacomando psql no permitido en la línea ${lineNo}.`);
                }
                continue;
            }

            // Lexer de una pasada respetando /*...*/, --, '...', '' , E'\'' / \\, y $tag$...$tag$
            let i = 0;
            let cleanedPrefixCheck = '';
            while (i < rawLine.length) {
                const ch = rawLine[i];
                const next = rawLine[i + 1];

                if (inBlockComment) {
                    if (ch === '*' && next === '/') {
                        inBlockComment = false;
                        statementBuf += ' ';
                        i += 2;
                        continue;
                    }
                    i += 1;
                    continue;
                }

                if (dollarTag) {
                    if (rawLine.startsWith(dollarTag, i)) {
                        statementBuf += dollarTag;
                        i += dollarTag.length;
                        dollarTag = null;
                        continue;
                    }
                    statementBuf += ch;
                    i += 1;
                    continue;
                }

                if (inSingleQuote) {
                    if (inEscapeString && ch === '\\') {
                        statementBuf += ch + (next || '');
                        i += next !== undefined ? 2 : 1;
                        continue;
                    }
                    if (ch === "'" && next === "'") {
                        statementBuf += "''";
                        i += 2;
                        continue;
                    }
                    if (ch === "'") {
                        inSingleQuote = false;
                        inEscapeString = false;
                    }
                    statementBuf += ch;
                    i += 1;
                    continue;
                }

                if (ch === '/' && next === '*') {
                    inBlockComment = true;
                    statementBuf += ' ';
                    i += 2;
                    continue;
                }
                if (ch === '-' && next === '-') {
                    break;
                }
                if ((ch === 'E' || ch === 'e') && next === "'") {
                    const prev = i > 0 ? rawLine[i - 1] : ' ';
                    if (!/[A-Za-z0-9_$]/.test(prev)) {
                        inSingleQuote = true;
                        inEscapeString = true;
                        statementBuf += ch + next;
                        i += 2;
                        continue;
                    }
                }
                if (ch === "'") {
                    inSingleQuote = true;
                    inEscapeString = false;
                    statementBuf += ch;
                    i += 1;
                    continue;
                }
                const tag = matchDollarTag(rawLine, i);
                if (tag) {
                    dollarTag = tag;
                    statementBuf += tag;
                    i += tag.length;
                    continue;
                }

                if (ch === ';') {
                    const stmt = (statementBuf + ';').trim();
                    inspectSqlStatement(stmt, statementStartLine);
                    if (/^COPY\s+.+\s+FROM\s+stdin\s*;$/i.test(stmt)) {
                        inCopyStdin = true;
                    }
                    statementBuf = '';
                    statementStartLine = lineNo;
                    cleanedPrefixCheck = '';
                    i += 1;
                    continue;
                }

                if (!statementBuf.trim() && ch.trim()) {
                    statementStartLine = lineNo;
                }
                statementBuf += ch;
                cleanedPrefixCheck += ch;
                i += 1;
            }

            if (!inSingleQuote && !dollarTag && !inBlockComment && cleanedPrefixCheck.trim().startsWith('\\')) {
                if (!/^\\(?:restrict|unrestrict)\b/i.test(cleanedPrefixCheck.trim())) {
                    throw new Error(`SECURITY_BLOCK: El archivo SQL contiene un metacomando psql no permitido en la línea ${lineNo}.`);
                }
            }
            if (statementBuf && !inCopyStdin) {
                statementBuf += ' ';
            }
        }

        if (statementBuf.trim()) {
            inspectSqlStatement(statementBuf, statementStartLine);
        }
    } finally {
        rl.close();
        stream.destroy();
    }
};

const runSafePsqlRestore = async (sqlPath) => {
    await assertSafeSqlBackupFile(sqlPath);
    const { host, port, user, dbName, password } = getActivePgConnectionParams();
    const psql = getPsqlCommand();
    const minimalEnv = {
        PATH: process.env.PATH || process.env.Path || '',
        SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows',
        WINDIR: process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows',
        TEMP: process.env.TEMP || process.env.TMP || '',
        TMP: process.env.TMP || process.env.TEMP || '',
        PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
        LANG: process.env.LANG || 'C.UTF-8',
        PGCLIENTENCODING: 'UTF8',
        PGPASSWORD: password
    };
    await new Promise((resolve, reject) => {
        execFile(
            psql,
            ['-X', '-v', 'ON_ERROR_STOP=1', '-h', String(host), '-p', String(port), '-U', String(user), '-d', String(dbName), '-f', sqlPath],
            { env: minimalEnv, maxBuffer: 10 * 1024 * 1024 },
            (err, _stdout, stderr) => {
                if (err) {
                    return reject(new Error(stderr ? `psql falló: ${String(stderr).slice(0, 400)}` : err.message));
                }
                resolve();
            }
        );
    });
};

// Validación centralizada de nombres de archivo de respaldo soportados por la bóveda PostgreSQL
const isValidBackupFilename = (filename) => {
    if (!filename || typeof filename !== 'string' || filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
        return false;
    }
    const validPrefix = filename.startsWith('backup_') || filename.startsWith('backup_atómico_') || filename.startsWith('master_snapshot_');
    const validExt = filename.endsWith('.sql') || filename.endsWith('.zip') || filename.endsWith('.json') || filename.endsWith('.enc');
    return validPrefix && validExt;
};

// Localiza todas las rutas donde existe una copia del archivo de respaldo
const resolveBackupPaths = (filename) => {
    const userDataPath = process.env.USER_DATA_PATH || process.cwd();
    const autoBackupDir = path.join(userDataPath, 'auto-backups');
    const candidates = [
        path.join(backupDir, filename),
        path.join(autoBackupDir, filename)
    ];
    try {
        const cloudMirrorService = require('../services/CloudMirrorService');
        const mirrorCfg = cloudMirrorService.getConfig();
        if (mirrorCfg?.mirrorPath) {
            candidates.push(path.join(mirrorCfg.mirrorPath, filename));
        }
    } catch (_mirrorErr) {
        // Ignore if CloudMirrorService is unavailable
    }
    if (process.platform === 'win32') {
        candidates.push(path.join('C:\\IsaacPOS_Respaldos', filename));
    }
    return [...new Set(candidates)].filter(p => fs.existsSync(p));
};

// Restaura un respaldo en formato JSON exportado por Sequelize (backup_pg_*.json)
const restoreSequelizeJsonBackup = async (jsonFilePath) => {
    const rawContent = fs.readFileSync(jsonFilePath, 'utf8');
    const parsedData = JSON.parse(rawContent);
    if (!parsedData || typeof parsedData !== 'object') {
        throw new Error('El archivo JSON de respaldo no contiene una estructura válida.');
    }

    const models = require('../database/models');
    let totalRestored = 0;

    await sequelize.transaction(async (t) => {
        for (const [modelName, rows] of Object.entries(parsedData)) {
            const model = models[modelName];
            if (model && typeof model.bulkCreate === 'function' && Array.isArray(rows) && rows.length > 0) {
                const updateFields = Object.keys(model.rawAttributes || {}).filter(k => k !== 'id');
                await model.bulkCreate(rows, {
                    transaction: t,
                    ...(updateFields.length > 0 ? { updateOnDuplicate: updateFields } : { ignoreDuplicates: true })
                });
                totalRestored += rows.length;
            }
        }
    });

    return totalRestored;
};

// Helper to find psql on Windows if not in PATH
const getPsqlCommand = () => {
    if (process.platform !== 'win32') return 'psql';

    try {
        require('child_process').execSync('psql --version', { stdio: 'ignore' });
        return 'psql';
    } catch (_e) {
        const commonPaths = [
            'C:\\Program Files\\PostgreSQL\\18\\bin\\psql.exe',
            'C:\\Program Files\\PostgreSQL\\17\\bin\\psql.exe',
            'C:\\Program Files\\PostgreSQL\\16\\bin\\psql.exe',
            'C:\\Program Files\\PostgreSQL\\15\\bin\\psql.exe',
            'C:\\Program Files\\PostgreSQL\\14\\bin\\psql.exe'
        ];

        for (const p of commonPaths) {
            if (fs.existsSync(p)) return p;
        }
    }
    return 'psql';
};

// Helper seguro para extraer ZIP con blindaje anti Zip-Slip y anti Zip-Bomb (sin delegar ciegamente a tar)
const performZipExtraction = (zipFilePath, targetDir, callback) => {
    const { extractZipArchive } = require('../utils/snapshotHelper');
    try {
        extractZipArchive(zipFilePath, targetDir);
        return callback(null);
    } catch (jsErr) {
        console.error(`[Backup System] Pure JS Zip Extractor error: ${jsErr.message}`);
        return callback(jsErr);
    }
};

// Restaura el contenido descomprimido de un Master Snapshot (.zip) en PostgreSQL + carpetas multimedia
const restoreExtractedSnapshotDir = async (tempExtractPath, mediaRootDir) => {
    const extractedFiles = fs.readdirSync(tempExtractPath);
    const sqlFile = extractedFiles.find(f => f.endsWith('.sql'));
    const jsonFile = extractedFiles.find(f => f.endsWith('.json'));
    const sqliteFile = extractedFiles.find(f => f.endsWith('.sqlite'));

    if (!sqlFile && !jsonFile && sqliteFile) {
        throw new Error('Esta instantánea contiene únicamente un archivo legado .sqlite y no un volcado PostgreSQL (.sql/.json).');
    }

    if (sqlFile) {
        const sqlPath = path.join(tempExtractPath, sqlFile);
        console.log(`[Backup System] Restoring SQL from ZIP (validated + ON_ERROR_STOP): ${sqlFile}`);
        await runSafePsqlRestore(sqlPath);
    } else if (jsonFile) {
        const jsonPath = path.join(tempExtractPath, jsonFile);
        console.log(`[Backup System] Restoring JSON dump from ZIP: ${jsonFile}`);
        await restoreSequelizeJsonBackup(jsonPath);
    }

    const foldersToRestore = ['product_images', 'supplier_logos', 'invoices'];
    for (const folder of foldersToRestore) {
        const sourceFolder = path.join(tempExtractPath, folder);
        const destFolder = path.join(mediaRootDir, folder);

        if (fs.existsSync(sourceFolder)) {
            console.log(`[Backup System] Restoring media folder: ${folder}`);
            if (process.platform === 'win32') {
                await new Promise((resolve) =>
                    execFile('robocopy', [sourceFolder, destFolder, '/E', '/MOVE', '/NDL', '/NFL', '/NJH', '/NJS'], () => resolve())
                );
            } else {
                fs.cpSync(sourceFolder, destFolder, { recursive: true });
            }
        }
    }

    const configFilesToRestore = ['settings.json', 'payment_methods.json'];
    for (const file of configFilesToRestore) {
        const sourceFile = path.join(tempExtractPath, file);
        const destFile = path.join(mediaRootDir, file);
        if (fs.existsSync(sourceFile)) {
            console.log(`[Backup System] Restoring config file: ${file}`);
            fs.copyFileSync(sourceFile, destFile);
        }
    }
    try {
        const cache = require('../utils/cacheService');
        if (cache && typeof cache.del === 'function') cache.del('all_settings');
    } catch (_cErr) {}
};

// Los respaldos PostgreSQL abarcan la instancia completa y ejecutan psql con privilegios elevados: solo Dueño/SuperAdmin
router.use(isSuperAdmin);

const getAllowedBackupRoots = () => {
    const os = require('os');
    const userDataPath = process.env.USER_DATA_PATH || path.join(__dirname, '..');
    const roots = [
        backupDir,
        path.join(userDataPath, 'auto-backups'),
        path.join(userDataPath, 'backups'),
        'C:\\IsaacPOS_Respaldos',
        path.join(os.homedir(), 'Documents', 'IsaacPOS_Backups')
    ];
    try {
        const cloudMirrorService = require('../services/CloudMirrorService');
        const mirrorCfg = cloudMirrorService.getConfig();
        if (mirrorCfg?.mirrorPath) roots.push(mirrorCfg.mirrorPath);
    } catch (_) {}
    return roots.filter(Boolean).map(r => path.resolve(r));
};

const isPathInsideRoots = (candidatePath, roots, allowExactRoot = false) => {
    if (typeof candidatePath !== 'string' || !candidatePath.trim() || candidatePath.includes('\0')) return false;
    const resolved = path.resolve(candidatePath.trim());
    return roots.some((root) => {
        const left = process.platform === 'win32' ? root.toLowerCase() : root;
        const right = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
        const rel = path.relative(left, right);
        if (allowExactRoot && rel === '') return true;
        return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
};

// Ruta para abrir la carpeta de respaldos en el explorador de archivos
router.post('/explore', validate(exploreBackupSchema), (req, res) => {
    console.log('[Backup Route] POST /explore triggered');
    try {
        const cloudMirrorService = require('../services/CloudMirrorService');
        const mirrorCfg = cloudMirrorService.getConfig();
        const allowedRoots = getAllowedBackupRoots();
        const requestedDir = req.body?.customPath;
        if (requestedDir && !isPathInsideRoots(requestedDir, allowedRoots, true)) {
            return res.status(403).json({ error: 'Directorio fuera de las carpetas de respaldo autorizadas.' });
        }
        const customDir = requestedDir ? path.resolve(String(requestedDir)) : (mirrorCfg?.mirrorPath || 'C:\\IsaacPOS_Respaldos');

        if (process.platform === 'win32') {
            if (!fs.existsSync(customDir)) {
                try {
                    fs.mkdirSync(customDir, { recursive: true });
                } catch (_mkdirErr) {
                    // Fallback to backupDir below
                }
            }
            const targetDir = fs.existsSync(customDir) ? customDir : backupDir;
            execFile('explorer.exe', [targetDir]);
        } else if (process.platform === 'darwin') {
            execFile('open', [backupDir]);
        } else {
            execFile('xdg-open', [backupDir]);
        }
        res.status(200).json({ success: true, message: 'Carpeta de respaldos abierta.' });
    } catch (error) {
        console.error('Explore backup folder error:', error);
        res.status(500).json({ error: 'No se pudo abrir la carpeta de respaldos.' });
    }
});

// ============================================================================
// RUTAS DE CARPETA ESPEJO EN NUBE (GOOGLE DRIVE / ONEDRIVE / MEGA / LOCAL)
// ============================================================================
router.get('/cloud-mirror/status', (req, res) => {
    try {
        const cloudMirrorService = require('../services/CloudMirrorService');
        res.json({
            success: true,
            ...cloudMirrorService.getMirrorStatus()
        });
    } catch (error) {
        console.error('Cloud mirror status error:', error);
        res.status(500).json({ error: 'No se pudo consultar el estado de la carpeta espejo en nube.' });
    }
});

router.put('/cloud-mirror/config', validate(cloudMirrorConfigSchema), (req, res) => {
    try {
        const cloudMirrorService = require('../services/CloudMirrorService');
        cloudMirrorService.saveConfig(req.body || {});
        res.json({
            success: true,
            message: 'Configuración de Carpeta Espejo Cloud guardada correctamente.',
            ...cloudMirrorService.getMirrorStatus()
        });
    } catch (error) {
        console.error('Cloud mirror config save error:', error);
        res.status(400).json({ error: `No se pudo configurar la carpeta seleccionada: ${error.message}` });
    }
});

router.post('/cloud-mirror/browse', validate(cloudMirrorBrowseSchema), async (req, res) => {
    try {
        const cloudMirrorService = require('../services/CloudMirrorService');
        const currentCfg = cloudMirrorService.getConfig();
        const result = await cloudMirrorService.browseFolderDialog(req.body?.initialDir || currentCfg.mirrorPath);
        res.json(result);
    } catch (error) {
        console.error('Cloud mirror browse error:', error);
        res.status(500).json({ canceled: true, error: error.message });
    }
});

router.post('/cloud-mirror/sync-now', validate(cloudMirrorSyncSchema), (req, res) => {
    try {
        const cloudMirrorService = require('../services/CloudMirrorService');
        const { filename } = req.body || {};

        if (filename) {
            if (!isValidBackupFilename(filename)) {
                return res.status(400).json({ error: 'Nombre de archivo inválido.' });
            }
            const existing = resolveBackupPaths(filename);
            if (existing.length === 0) {
                return res.status(404).json({ error: 'El respaldo especificado no se encontró.' });
            }
            const singleRes = cloudMirrorService.mirrorBackupFile(existing[0], { force: true });
            return res.json({
                success: true,
                message: `Respaldo ${singleRes.targetFileName} enviado a la carpeta en nube.`,
                copiedCount: 1,
                ...cloudMirrorService.getMirrorStatus()
            });
        }

        const syncRes = cloudMirrorService.syncRecentVaultBackups();
        res.json({
            success: true,
            message: syncRes.copiedCount > 0
                ? `${syncRes.copiedCount} respaldo(s) replicado(s) en la carpeta Cloud.`
                : 'Todos los respaldos recientes ya están sincronizados en la carpeta Cloud.',
            ...syncRes
        });
    } catch (error) {
        console.error('Cloud mirror sync-now error:', error);
        res.status(500).json({ error: `Fallo al sincronizar con la carpeta en nube: ${error.message}` });
    }
});

// Ruta para subir un respaldo manualmente
router.post('/upload', upload.single('file'), validate(uploadBackupSchema), (req, res) => {
    console.log('[Backup Route] POST /upload triggered');
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No se recibió ningún archivo.' });
        }
        res.status(200).json({
            success: true,
            message: 'Archivo de respaldo PostgreSQL subido exitosamente.',
            file: req.file.filename
        });
    } catch (error) {
        console.error('Backup upload error:', error);
        res.status(500).json({ error: 'Error al subir el archivo de respaldo.' });
    }
});

let isGeneratingSnapshot = false;

router.post('/generate', validate(generateBackupSchema), async (req, res) => {
    console.log('[Backup Route] POST /generate triggered');
    if (isGeneratingSnapshot) {
        return res.status(429).json({ error: 'Ya hay un respaldo en proceso de generación. Por favor espere un momento.' });
    }

    if (req.setTimeout) req.setTimeout(600000);
    if (res.setTimeout) res.setTimeout(600000);

    isGeneratingSnapshot = true;
    try {
        const userDataPath = process.env.USER_DATA_PATH || process.cwd();
        const currentBackupDir = path.join(userDataPath, 'backups');
        if (!fs.existsSync(currentBackupDir)) {
            fs.mkdirSync(currentBackupDir, { recursive: true });
        }

        const { createPostgresBackup } = require('../utils/backupHelper');
        let backupPath;
        try {
            backupPath = await createPostgresBackup();
        } catch (pgHelperErr) {
            console.warn(`[Backup System] createPostgresBackup fallback to createMasterSnapshot: ${pgHelperErr.message}`);
            const { createMasterSnapshot } = require('../utils/snapshotHelper');
            backupPath = await createMasterSnapshot(userDataPath);
        }

        const fileName = path.basename(backupPath);
        console.log(`[Backup System] PostgreSQL Backup generated: ${fileName}`);
        return res.status(200).json({
            success: true,
            message: 'Respaldo Maestro PostgreSQL generado exitosamente',
            file: fileName
        });
    } catch (error) {
        console.error('Backup generation error:', error.message);
        if (error.stack) console.error(error.stack);

        try {
            const baseLogDir = process.env.USER_DATA_PATH || process.cwd();
            const debugLog = path.join(baseLogDir, 'backup_error_debug.log');
            const logEntry = `[${new Date().toISOString()}] ROUTE_ERROR: ${error.message}\nSTACK: ${error.stack}\n\n`;
            fs.appendFileSync(debugLog, logEntry);
        } catch (_logErr) {
            // Ignore log write error
        }

        res.status(500).json({
            error: 'Fallo al generar el respaldo PostgreSQL',
            details: error.message
        });
    } finally {
        isGeneratingSnapshot = false;
    }
});

router.get('/list', (req, res) => {
    console.log('[Backup Route] GET /list triggered');
    try {
        const userDataPath = process.env.USER_DATA_PATH || process.cwd();
        const autoBackupDir = path.join(userDataPath, 'auto-backups');

        let allFiles = [];
        const backupEncryptionService = require('../services/BackupEncryptionService');

        if (fs.existsSync(backupDir)) {
            const files = fs.readdirSync(backupDir)
                .filter(f => isValidBackupFilename(f))
                .map(f => {
                    const fullPath = path.join(backupDir, f);
                    const stats = fs.statSync(fullPath);
                    return {
                        name: f,
                        size: stats.size,
                        date: stats.mtime,
                        type: 'manual',
                        encrypted: f.endsWith('.enc') || backupEncryptionService.isEncrypted(fullPath)
                    };
                });
            allFiles = [...allFiles, ...files];
        }

        if (fs.existsSync(autoBackupDir)) {
            const autoFiles = fs.readdirSync(autoBackupDir)
                .filter(f => isValidBackupFilename(f))
                .filter(f => !allFiles.some(af => af.name === f))
                .map(f => {
                    const fullPath = path.join(autoBackupDir, f);
                    const stats = fs.statSync(fullPath);
                    return {
                        name: f,
                        size: stats.size,
                        date: stats.mtime,
                        type: 'auto',
                        encrypted: f.endsWith('.enc') || backupEncryptionService.isEncrypted(fullPath)
                    };
                });
            allFiles = [...allFiles, ...autoFiles];
        }

        const cloudMirrorService = require('../services/CloudMirrorService');
        const mirrorCfg = cloudMirrorService.getConfig();
        const mirrorDir = mirrorCfg?.mirrorPath;
        const mirroredFileNames = new Set();

        if (mirrorDir && fs.existsSync(mirrorDir)) {
            const mirrorFiles = fs.readdirSync(mirrorDir).filter(f => isValidBackupFilename(f));
            mirrorFiles.forEach(mf => {
                mirroredFileNames.add(mf);
                if (mf.endsWith('.enc')) {
                    mirroredFileNames.add(mf.slice(0, -4));
                }
            });

            const extraMirrorFiles = mirrorFiles
                .filter(f => !allFiles.some(af => af.name === f))
                .map(f => {
                    const fullPath = path.join(mirrorDir, f);
                    const stats = fs.statSync(fullPath);
                    return {
                        name: f,
                        size: stats.size,
                        date: stats.mtime,
                        type: 'cloud',
                        encrypted: f.endsWith('.enc') || backupEncryptionService.isEncrypted(fullPath)
                    };
                });
            allFiles = [...allFiles, ...extraMirrorFiles];
        }

        const publicBackupDir = 'C:\\IsaacPOS_Respaldos';
        if (process.platform === 'win32' && fs.existsSync(publicBackupDir)) {
            const pubFiles = fs.readdirSync(publicBackupDir)
                .filter(f => isValidBackupFilename(f))
                .filter(f => !allFiles.some(af => af.name === f))
                .map(f => {
                    const fullPath = path.join(publicBackupDir, f);
                    const stats = fs.statSync(fullPath);
                    return {
                        name: f,
                        size: stats.size,
                        date: stats.mtime,
                        type: 'manual',
                        encrypted: f.endsWith('.enc') || backupEncryptionService.isEncrypted(fullPath)
                    };
                });
            allFiles = [...allFiles, ...pubFiles];
        }

        const enrichedBackups = allFiles
            .map(b => ({
                ...b,
                inCloudMirror: mirroredFileNames.has(b.name)
            }))
            .sort((a, b) => b.date - a.date);

        res.json({ backups: enrichedBackups });
    } catch (error) {
        console.error('List backups error:', error);
        res.status(500).json({ error: 'No se pudo leer el directorio de respaldos.' });
    }
});

router.get('/download/:filename', (req, res) => {
    try {
        const { filename } = req.params;

        if (!isValidBackupFilename(filename)) {
            return res.status(403).json({ error: 'Nombre de archivo inválido.' });
        }

        const existingPaths = resolveBackupPaths(filename);
        if (existingPaths.length === 0) {
            return res.status(404).json({ error: 'El archivo de respaldo no existe.' });
        }

        res.download(existingPaths[0], filename);
    } catch (error) {
        console.error('Download backup error:', error);
        res.status(500).json({ error: 'Fallo al procesar la descarga del respaldo.' });
    }
});

/**
 * POST /encrypt - Cifra un archivo de respaldo existente con AES-256-GCM
 */
router.post('/encrypt', validate(encryptBackupSchema), async (req, res) => {
    try {
        const { filename, password } = req.body;
        if (!filename) return res.status(400).json({ error: 'Nombre de archivo requerido' });

        const safeFilename = path.basename(filename);
        const existingPaths = resolveBackupPaths(safeFilename);
        if (existingPaths.length === 0) {
            return res.status(404).json({ error: 'Archivo de respaldo no encontrado' });
        }

        const sourcePath = existingPaths[0];
        const backupEncryptionService = require('../services/BackupEncryptionService');
        if (sourcePath.toLowerCase().endsWith('.enc') || backupEncryptionService.isEncrypted(sourcePath)) {
            return res.status(400).json({ error: 'Este archivo ya se encuentra cifrado (.enc).' });
        }
        const outputPath = `${sourcePath}.enc`;
        const result = backupEncryptionService.encryptFile(sourcePath, outputPath, password);

        res.json({
            success: true,
            message: 'Respaldo cifrado exitosamente con AES-256-GCM (Grado Bancario).',
            encryptedFilename: path.basename(outputPath),
            ...result
        });
    } catch (err) {
        console.error('[Backup Route] Encryption error:', err);
        res.status(500).json({ error: 'Error al cifrar el respaldo: ' + err.message });
    }
});

// Pipeline unificado y seguro de restauración (.enc, .json, .zip, .sql)
const executeUnifiedRestore = async (resolvedSourcePath, password, res) => {
    let effectivePath = resolvedSourcePath;
    let tempDecryptedPath = null;
    const backupEncryptionService = require('../services/BackupEncryptionService');

    const cleanupTemp = () => {
        if (tempDecryptedPath && fs.existsSync(tempDecryptedPath)) {
            try { fs.unlinkSync(tempDecryptedPath); } catch (_e) { /* ignore */ }
        }
    };

    try {
        if (path.extname(resolvedSourcePath).toLowerCase() === '.enc' || backupEncryptionService.isEncrypted(resolvedSourcePath)) {
            const privateRestoreDir = path.join(backupDir, '.tmp_restore');
            if (!fs.existsSync(privateRestoreDir)) {
                fs.mkdirSync(privateRestoreDir, { recursive: true, mode: 0o700 });
            }
            const rawDecrypted = path.join(privateRestoreDir, `isaac_restore_plain_${Date.now()}_${Math.random().toString(16).slice(2, 8)}.bin`);
            backupEncryptionService.decryptFile(resolvedSourcePath, rawDecrypted, password);

            const head = readFileHead(rawDecrypted, 16);
            if (head.subarray(0, 15).toString() === 'SQLite format 3') {
                try { fs.unlinkSync(rawDecrypted); } catch (_e) { /* ignore */ }
                return res.status(400).json({
                    error: 'El archivo cifrado corresponde a un respaldo SQLite legado retirado. Utilice respaldos PostgreSQL (.sql, .zip o .json).'
                });
            }

            let finalDecrypted = rawDecrypted + '.sql';
            if (head.subarray(0, 2).toString() === 'PK') {
                finalDecrypted = rawDecrypted + '.zip';
            } else if (head.subarray(0, 1).toString().trim() === '{') {
                finalDecrypted = rawDecrypted + '.json';
            }
            fs.renameSync(rawDecrypted, finalDecrypted);
            tempDecryptedPath = finalDecrypted;
            effectivePath = finalDecrypted;
        }

        const ext = path.extname(effectivePath).toLowerCase();
        if (ext === '.sqlite') {
            cleanupTemp();
            return res.status(400).json({
                error: 'El motor SQLite legado fue retirado. Utilice respaldos nativos PostgreSQL (.zip, .sql, .json o .enc).'
            });
        }

        if (ext !== '.zip' && ext !== '.sql' && ext !== '.json') {
            cleanupTemp();
            return res.status(400).json({
                error: 'Formato de archivo no soportado. Debe ser .zip, .sql, .json o .enc válido de PostgreSQL.'
            });
        }

        const filename = path.basename(effectivePath);

        if (ext === '.json') {
            const count = await restoreSequelizeJsonBackup(effectivePath);
            cleanupTemp();
            return res.status(200).json({
                success: true,
                message: `Instantánea JSON restaurada exitosamente en PostgreSQL (${count} registros sincronizados).`
            });
        }

        if (ext === '.zip') {
            console.log('[Backup System] Restoring Master Snapshot (ZIP)...');
            const tempExtractPath = path.join(backupDir, 'temp_restore_' + Date.now());
            if (fs.existsSync(tempExtractPath)) fs.rmSync(tempExtractPath, { recursive: true, force: true });
            fs.mkdirSync(tempExtractPath, { recursive: true });

            await new Promise((resolve, reject) => {
                performZipExtraction(effectivePath, tempExtractPath, (unzipErr) => (unzipErr ? reject(unzipErr) : resolve()));
            });
            cleanupTemp();

            try {
                const rootDir = process.env.USER_DATA_PATH || process.cwd();
                await restoreExtractedSnapshotDir(tempExtractPath, rootDir);
                fs.rmSync(tempExtractPath, { recursive: true, force: true });
                console.log('[Backup System] Master Snapshot restored successfully.');
                return res.status(200).json({
                    success: true,
                    message: 'Snapshot Maestro PostgreSQL restaurado exitosamente (Base de Datos + Imágenes).'
                });
            } catch (innerErr) {
                try { fs.rmSync(tempExtractPath, { recursive: true, force: true }); } catch (_e) { /* ignore */ }
                throw innerErr;
            }
        }

        console.log(`[Backup System] Executing validated SQL restore... File: ${filename}`);
        await runSafePsqlRestore(effectivePath);
        cleanupTemp();
        console.log(`[Backup System] Restore completed successfully: ${filename}`);
        return res.status(200).json({
            success: true,
            message: 'Base de datos PostgreSQL restaurada exitosamente.'
        });
    } catch (err) {
        cleanupTemp();
        const isSecurityBlock = String(err?.message || '').startsWith('SECURITY_BLOCK:');
        console.error('[Backup System] Restore error:', err);
        return res.status(isSecurityBlock ? 400 : 500).json({
            error: isSecurityBlock
                ? err.message.replace(/^SECURITY_BLOCK:\s*/, '')
                : 'Error al restaurar el respaldo PostgreSQL.'
        });
    }
};

// Ruta para restaurar una copia de seguridad desde una ruta absoluta (seleccionada manualmente)
router.post('/restore-path', validate(restorePathSchema), async (req, res) => {
    console.log('[Backup Route] POST /restore-path triggered');
    try {
        const { filePath } = req.body;

        if (!filePath || typeof filePath !== 'string' || filePath.includes('\0')) {
            return res.status(400).json({ error: 'No se especificó una ruta válida de archivo.' });
        }

        const resolvedRestorePath = path.resolve(filePath);
        const allowedRestoreExts = ['.sql', '.dump', '.zip', '.sqlite', '.db', '.backup', '.enc'];
        if (
            !isPathInsideRoots(resolvedRestorePath, getAllowedBackupRoots(), false) ||
            (!isValidBackupFilename(path.basename(resolvedRestorePath)) &&
             !allowedRestoreExts.includes(path.extname(resolvedRestorePath).toLowerCase()))
        ) {
            return res.status(403).json({ error: 'Ruta de restauración fuera de los directorios de respaldo autorizados.' });
        }

        if (!fs.existsSync(resolvedRestorePath)) {
            return res.status(404).json({ error: 'El archivo de respaldo especificado no existe.' });
        }

        const realRestorePath = fs.realpathSync(resolvedRestorePath);
        const realAllowedRoots = getAllowedBackupRoots().map((r) => {
            try { return fs.realpathSync(r); } catch (_) { return path.resolve(r); }
        });
        if (!isPathInsideRoots(realRestorePath, realAllowedRoots, false)) {
            return res.status(403).json({ error: 'Ruta real del archivo de respaldo fuera de los directorios autorizados.' });
        }

        return await executeUnifiedRestore(realRestorePath, req.body.password, res);
    } catch (error) {
        console.error('Restore error:', error);
        return res.status(500).json({ error: 'Fallo interno al preparar la restauración.' });
    }
});

router.post('/restore/:filename', validate(restoreFilenameSchema), async (req, res) => {
    console.log(`[Backup Route] POST /restore/${req.params.filename} triggered`);
    try {
        const { filename } = req.params;

        if (!isValidBackupFilename(filename)) {
            return res.status(400).json({ error: 'Nombre o formato de archivo inválido para PostgreSQL.' });
        }

        const existingPaths = resolveBackupPaths(filename);
        if (existingPaths.length === 0) {
            return res.status(404).json({ error: 'El archivo de respaldo no existe.' });
        }

        return await executeUnifiedRestore(path.resolve(existingPaths[0]), req.body?.password, res);
    } catch (error) {
        console.error('Restore error:', error);
        return res.status(500).json({ error: 'Fallo interno al preparar la restauración.' });
    }
});

router.delete('/:filename', async (req, res) => {
    try {
        const { filename } = req.params;

        if (!isValidBackupFilename(filename)) {
            return res.status(403).json({ error: 'Nombre de archivo inválido.' });
        }

        const existingPaths = resolveBackupPaths(filename);
        if (existingPaths.length === 0) {
            return res.status(404).json({ error: 'El archivo no existe.' });
        }

        for (const targetPath of existingPaths) {
            try {
                fs.unlinkSync(targetPath);
            } catch (unlinkErr) {
                console.warn(`[Backup System] Could not delete ${targetPath}:`, unlinkErr.message);
            }
        }
        console.log(`[Backup System] File deleted successfully (${existingPaths.length} location(s)): ${filename}`);

        res.status(200).json({
            success: true,
            message: 'Archivo eliminado correctamente.'
        });
    } catch (error) {
        console.error('Delete backup error:', error);
        res.status(500).json({ error: 'Fallo al eliminar el archivo.' });
    }
});

router.assertSafeSqlBackupFile = assertSafeSqlBackupFile;
module.exports = router;
