const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');

const REDACTION_PATTERNS = [
    { regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, replace: '[REDACTED_PRIVATE_KEY]' },
    { regex: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replace: '[REDACTED_JWT]' },
    { regex: /Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, replace: 'Bearer [REDACTED]' },
    { regex: /(password|passwd|pwd|secret|token|apikey|api_key|service_?role|servicekey|anonkey|licensekey|private_?key)\s*([:=]\s*["']?)([^"'\s,;}\]]+)/gi, replace: '$1$2[REDACTED]' },
    { regex: /(postgres(?:ql)?:\/\/[^:\s/]+:)([^@\s]+)(@)/gi, replace: '$1[REDACTED]$3' }
];

function redactSensitiveText(rawText) {
    let text = String(rawText || '');
    for (const rule of REDACTION_PATTERNS) {
        text = text.replace(rule.regex, rule.replace);
    }
    return text;
}

function readTailRedacted(filePath, maxLines = 150, maxBytes = 64 * 1024) {
    try {
        if (!filePath || !fs.existsSync(filePath)) return null;
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) return null;
        const readSize = Math.min(stat.size, maxBytes);
        const startOffset = Math.max(0, stat.size - readSize);
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(readSize);
        try {
            fs.readSync(fd, buf, 0, readSize, startOffset);
        } finally {
            fs.closeSync(fd);
        }
        const lines = buf.toString('utf8').split(/\r?\n/);
        const tail = lines.slice(-maxLines).join('\n').trim();
        return redactSensitiveText(tail);
    } catch (err) {
        return `[No se pudo leer ${path.basename(filePath)}: ${err.message}]`;
    }
}

function findNewestLog(dirPath, prefix) {
    try {
        if (!fs.existsSync(dirPath)) return null;
        const candidates = fs.readdirSync(dirPath)
            .filter((f) => f.startsWith(prefix) && f.endsWith('.log'))
            .map((f) => {
                const full = path.join(dirPath, f);
                return { full, mtime: fs.statSync(full).mtimeMs };
            })
            .sort((a, b) => b.mtime - a.mtime);
        return candidates[0]?.full || null;
    } catch (_) {
        return null;
    }
}

function checkTcpPort(host, port, timeoutMs = 1500) {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        let done = false;
        const finish = (ok) => {
            if (done) return;
            done = true;
            try { socket.destroy(); } catch (_) {}
            resolve(ok);
        };
        socket.setTimeout(timeoutMs);
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(false));
        socket.once('error', () => finish(false));
        socket.connect(port, host);
    });
}

async function buildSanitizedDiagnosticsReport({ userDataPath = '', appVersion = '' } = {}) {
    const baseUserData = userDataPath || process.env.USER_DATA_PATH || os.tmpdir();
    let version = appVersion;
    if (!version) {
        try { version = require('../package.json').version || 'unknown'; } catch (_) { version = 'unknown'; }
    }

    let dbPublicConfig = null;
    try {
        const DbConfigManager = require('../config/dbConfigManager');
        dbPublicConfig = DbConfigManager.getPublicConfig();
    } catch (_) {}

    let machineId = 'unknown';
    try {
        const hwidPath = path.join(baseUserData, '.hwid_sticky');
        if (fs.existsSync(hwidPath)) {
            machineId = fs.readFileSync(hwidPath, 'utf8').trim();
        }
    } catch (_) {}

    const pgPort = Number(dbPublicConfig?.port || 5432);
    const pgHost = String(dbPublicConfig?.host || '127.0.0.1');
    const [pgReachable, apiReachable] = await Promise.all([
        checkTcpPort(pgHost, pgPort, 1200),
        checkTcpPort('127.0.0.1', 3005, 1200)
    ]);

    const logsDir = path.join(baseUserData, 'logs');
    const sections = [];
    sections.push('================================================================');
    sections.push('  ISAAC POS - PAQUETE DE DIAGNOSTICO SANITIZADO (CERO SECRETOS)');
    sections.push('================================================================');
    sections.push(`Fecha UTC      : ${new Date().toISOString()}`);
    sections.push(`Fecha Local    : ${new Date().toLocaleString()}`);
    sections.push(`Version App    : ${version}`);
    sections.push(`Electron       : ${process.versions?.electron || 'N/A'}`);
    sections.push(`Node.js        : ${process.version}`);
    sections.push(`Sistema        : ${os.platform()} ${os.release()} (${os.arch()})`);
    sections.push(`Memoria RAM    : ${Math.round(os.freemem() / 1048576)} MB libres / ${Math.round(os.totalmem() / 1048576)} MB totales`);
    sections.push(`Station HWID   : ${machineId}`);
    sections.push(`Modo DB        : ${dbPublicConfig?.mode || 'server'} (${pgHost}:${pgPort}/${dbPublicConfig?.database || 'americanpos'})`);
    sections.push(`PostgreSQL TCP : ${pgReachable ? 'ACTIVO' : 'INACTIVO'}`);
    sections.push(`API Local 3005 : ${apiReachable ? 'ACTIVO' : 'INACTIVO'}`);
    sections.push('');

    const logSources = [
        { label: 'POS STARTUP LOG (ultimas 120 lineas)', file: path.join(baseUserData, 'pos_startup_log.txt'), lines: 120 },
        { label: 'POSTGRES INSTALL LOG (%TEMP%\\isaac_pg_install.log)', file: path.join(os.tmpdir(), 'isaac_pg_install.log'), lines: 120 },
        { label: 'ERROR LOG MAS RECIENTE', file: findNewestLog(logsDir, 'error-'), lines: 120 },
        { label: 'APPLICATION LOG MAS RECIENTE', file: findNewestLog(logsDir, 'application-'), lines: 120 }
    ];

    for (const src of logSources) {
        sections.push(`--- ${src.label} ---`);
        const content = readTailRedacted(src.file, src.lines);
        sections.push(content || '(Sin archivo o vacío)');
        sections.push('');
    }

    return redactSensitiveText(sections.join('\n'));
}

module.exports = {
    redactSensitiveText,
    buildSanitizedDiagnosticsReport
};
