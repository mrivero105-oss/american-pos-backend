const net = require('net');
const { spawn, exec, execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const recentVerifiedHosts = new Map(); // "host:port" -> timestamp ms
const VERIFY_CACHE_TTL_MS = 15000;
let activeInstallPromise = null;
let activeStartPromise = null;
let freshlyInstalledInSession = false;

function escapePsSingleQuoted(str) {
    return String(str || '').replace(/'/g, "''");
}

function buildUnprivilegedPostgresStartCommand(pgExe, dataDir) {
    const safeExe = escapePsSingleQuoted(pgExe);
    const safeData = escapePsSingleQuoted(dataDir);
    const safeWorkDir = escapePsSingleQuoted(path.dirname(pgExe));
    const psScript = [
        `$ErrorActionPreference = 'Stop'`,
        `Add-Type -TypeDefinition @"`,
        `using System;`,
        `using System.ComponentModel;`,
        `using System.Runtime.InteropServices;`,
        `using System.Security.AccessControl;`,
        `using System.Security.Principal;`,
        `public static class IsaacNodePgLauncherV2 {`,
        `  [StructLayout(LayoutKind.Sequential)] private struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }`,
        `  [StructLayout(LayoutKind.Sequential)] private struct TOKEN_USER { public SID_AND_ATTRIBUTES User; }`,
        `  [StructLayout(LayoutKind.Sequential)] private struct TOKEN_DEFAULT_DACL { public IntPtr DefaultDacl; }`,
        `  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct STARTUPINFO { public int cb; public string lpReserved; public string lpDesktop; public string lpTitle; public int dwX; public int dwY; public int dwXSize; public int dwYSize; public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute; public int dwFlags; public short wShowWindow; public short cbReserved2; public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError; }`,
        `  [StructLayout(LayoutKind.Sequential)] private struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }`,
        `  [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GetCurrentProcess();`,
        `  [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr h, uint a, out IntPtr t);`,
        `  [DllImport("advapi32.dll", SetLastError = true)] private static extern bool CreateRestrictedToken(IntPtr e, uint f, uint dc, [In] SID_AND_ATTRIBUTES[] ds, uint pc, IntPtr dp, uint rc, IntPtr rs, out IntPtr nt);`,
        `  [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(IntPtr tok, int infoClass, IntPtr info, uint len, out uint retLen);`,
        `  [DllImport("advapi32.dll", SetLastError = true)] private static extern bool SetTokenInformation(IntPtr tok, int infoClass, IntPtr info, uint len);`,
        `  [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool CreateProcessAsUserW(IntPtr tok, string app, string cmd, IntPtr pa, IntPtr ta, bool inh, uint fl, IntPtr env, string wd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);`,
        `  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inh, uint fl, IntPtr env, string wd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);`,
        `  [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr h);`,
        `  private static bool AddUserToTokenDacl(IntPtr hToken) {`,
        `    IntPtr uBuf = IntPtr.Zero, dBuf = IntPtr.Zero, nAcl = IntPtr.Zero, nStruct = IntPtr.Zero;`,
        `    try {`,
        `      uint n = 0; GetTokenInformation(hToken, 1, IntPtr.Zero, 0, out n); if (n == 0) return false;`,
        `      uBuf = Marshal.AllocHGlobal((int)n); if (!GetTokenInformation(hToken, 1, uBuf, n, out n)) return false;`,
        `      var tu = (TOKEN_USER)Marshal.PtrToStructure(uBuf, typeof(TOKEN_USER));`,
        `      var uSid = new SecurityIdentifier(tu.User.Sid);`,
        `      n = 0; GetTokenInformation(hToken, 6, IntPtr.Zero, 0, out n); if (n == 0) return false;`,
        `      dBuf = Marshal.AllocHGlobal((int)n); if (!GetTokenInformation(hToken, 6, dBuf, n, out n)) return false;`,
        `      var tdd = (TOKEN_DEFAULT_DACL)Marshal.PtrToStructure(dBuf, typeof(TOKEN_DEFAULT_DACL));`,
        `      DiscretionaryAcl dacl;`,
        `      if (tdd.DefaultDacl != IntPtr.Zero) { int sz = (int)(ushort)Marshal.ReadInt16(tdd.DefaultDacl, 2); byte[] eb = new byte[sz]; Marshal.Copy(tdd.DefaultDacl, eb, 0, sz); dacl = new DiscretionaryAcl(false, false, new RawAcl(eb, 0)); }`,
        `      else { dacl = new DiscretionaryAcl(false, false, 1); }`,
        `      dacl.AddAccess(AccessControlType.Allow, uSid, 0x10000000, InheritanceFlags.None, PropagationFlags.None);`,
        `      byte[] nb = new byte[dacl.BinaryLength]; dacl.GetBinaryForm(nb, 0);`,
        `      nAcl = Marshal.AllocHGlobal(nb.Length); Marshal.Copy(nb, 0, nAcl, nb.Length);`,
        `      var ntdd = new TOKEN_DEFAULT_DACL { DefaultDacl = nAcl }; int ss = Marshal.SizeOf(typeof(TOKEN_DEFAULT_DACL));`,
        `      nStruct = Marshal.AllocHGlobal(ss); Marshal.StructureToPtr(ntdd, nStruct, false);`,
        `      return SetTokenInformation(hToken, 6, nStruct, (uint)ss);`,
        `    } finally {`,
        `      if (nStruct != IntPtr.Zero) Marshal.FreeHGlobal(nStruct);`,
        `      if (nAcl != IntPtr.Zero) Marshal.FreeHGlobal(nAcl);`,
        `      if (dBuf != IntPtr.Zero) Marshal.FreeHGlobal(dBuf);`,
        `      if (uBuf != IntPtr.Zero) Marshal.FreeHGlobal(uBuf);`,
        `    }`,
        `  }`,
        `  public static string Launch(string exePath, string args, string workDir) {`,
        `    var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si); si.dwFlags = 1; si.wShowWindow = 0;`,
        `    PROCESS_INFORMATION pi; string cmd = "\\"" + exePath + "\\" " + args; uint fl = 0x08000000 | 0x00000200;`,
        `    IntPtr hTok = IntPtr.Zero, hRes = IntPtr.Zero, aPtr = IntPtr.Zero, pPtr = IntPtr.Zero;`,
        `    try {`,
        `      bool opened = OpenProcessToken(GetCurrentProcess(), 0xF01FF, out hTok);`,
        `      if (!opened) opened = OpenProcessToken(GetCurrentProcess(), 0x018B, out hTok);`,
        `      if (opened) {`,
        `        var aSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null); byte[] ab = new byte[aSid.BinaryLength]; aSid.GetBinaryForm(ab, 0); aPtr = Marshal.AllocHGlobal(ab.Length); Marshal.Copy(ab, 0, aPtr, ab.Length);`,
        `        var pSid = new SecurityIdentifier(WellKnownSidType.BuiltinPowerUsersSid, null); byte[] pb = new byte[pSid.BinaryLength]; pSid.GetBinaryForm(pb, 0); pPtr = Marshal.AllocHGlobal(pb.Length); Marshal.Copy(pb, 0, pPtr, pb.Length);`,
        `        var sids = new SID_AND_ATTRIBUTES[] { new SID_AND_ATTRIBUTES { Sid = aPtr, Attributes = 0 }, new SID_AND_ATTRIBUTES { Sid = pPtr, Attributes = 0 } };`,
        `        if (CreateRestrictedToken(hTok, 0x1, 2, sids, 0, IntPtr.Zero, 0, IntPtr.Zero, out hRes)) {`,
        `          bool daclOk = AddUserToTokenDacl(hRes);`,
        `          if (CreateProcessAsUserW(hRes, exePath, cmd, IntPtr.Zero, IntPtr.Zero, false, fl, IntPtr.Zero, workDir, ref si, out pi)) {`,
        `            int rpid = pi.dwProcessId; CloseHandle(pi.hThread); CloseHandle(pi.hProcess); return "RESTRICTED:" + rpid + "|DACL=" + daclOk;`,
        `          }`,
        `        }`,
        `      }`,
        `      if (!CreateProcessW(exePath, cmd, IntPtr.Zero, IntPtr.Zero, false, fl, IntPtr.Zero, workDir, ref si, out pi)) { throw new Win32Exception(Marshal.GetLastWin32Error()); }`,
        `      int pid = pi.dwProcessId; CloseHandle(pi.hThread); CloseHandle(pi.hProcess); return "DIRECT:" + pid;`,
        `    } finally {`,
        `      if (aPtr != IntPtr.Zero) Marshal.FreeHGlobal(aPtr);`,
        `      if (pPtr != IntPtr.Zero) Marshal.FreeHGlobal(pPtr);`,
        `      if (hRes != IntPtr.Zero) CloseHandle(hRes);`,
        `      if (hTok != IntPtr.Zero) CloseHandle(hTok);`,
        `    }`,
        `  }`,
        `}`,
        `"@`,
        `$res = [IsaacNodePgLauncherV2]::Launch('${safeExe}', '-D "${safeData}"', '${safeWorkDir}')`,
        `Write-Output $res`,
        `exit 0`
    ].join('\r\n');
    return Buffer.from(psScript, 'utf16le').toString('base64');
}

function launchPostgresHiddenUnprivileged(pgExe, dataDir) {
    return new Promise((resolve) => {
        if (process.platform !== 'win32') {
            try {
                const c = spawn(pgExe, ['-D', dataDir], { detached: true, stdio: 'ignore' });
                c.unref();
                return resolve({ ok: true, detail: `POSIX:${c.pid}` });
            } catch (e) {
                return resolve({ ok: false, detail: e.message });
            }
        }
        const encoded = buildUnprivilegedPostgresStartCommand(pgExe, dataDir);
        let out = '';
        let err = '';
        let child;
        try {
            child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-EncodedCommand', encoded], {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe']
            });
        } catch (spawnErr) {
            return resolve({ ok: false, detail: spawnErr?.message || String(spawnErr) });
        }
        if (child.stdout) child.stdout.on('data', (d) => { out += d.toString(); });
        if (child.stderr) child.stderr.on('data', (d) => { err += d.toString(); });
        const timer = setTimeout(() => {
            try { child.kill(); } catch (_) {}
            resolve({ ok: false, detail: 'timeout' });
        }, 12000);
        child.on('error', (e) => {
            clearTimeout(timer);
            resolve({ ok: false, detail: e.message });
        });
        child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ ok: code === 0, detail: (out || err || `exit=${code}`).trim() });
        });
    });
}

function buildEncodedPowerShellLaunchCommand(scriptPath, { sourceDir = '', userDataDir = '', progressFile = '', noGui = false } = {}) {
    const safeScript = escapePsSingleQuoted(scriptPath);
    const safeSource = escapePsSingleQuoted(sourceDir);
    const safeUserData = escapePsSingleQuoted(userDataDir);
    const safeProgress = escapePsSingleQuoted(progressFile);
    const lines = [
        `$ErrorActionPreference = 'Stop'`,
        `$sp = '${safeScript}'`,
        `$argString = '-STA -NoProfile -ExecutionPolicy Bypass -File "' + $sp + '"'`,
        safeSource ? `$src = '${safeSource}'; $argString += ' -SourceDir "' + $src + '"'` : '',
        safeUserData ? `$udd = '${safeUserData}'; $argString += ' -UserDataDir "' + $udd + '"'` : '',
        safeProgress ? `$pf = '${safeProgress}'; $argString += ' -ProgressFile "' + $pf + '"'` : '',
        noGui ? `$argString += ' -NoGui'` : '',
        `$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)`,
        `if ($isAdmin) {`,
        `  $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $argString -WindowStyle Hidden -Wait -PassThru`,
        `} else {`,
        `  $p = Start-Process -FilePath 'powershell.exe' -ArgumentList $argString -Verb RunAs -WindowStyle Hidden -Wait -PassThru`,
        `}`,
        `if ($null -eq $p) { exit 1 }`,
        `exit $p.ExitCode`
    ].filter(Boolean);
    const psScript = lines.join('\r\n');
    return Buffer.from(psScript, 'utf16le').toString('base64');
}

function runElevatedPowerShellScript(scriptPath, options = {}) {
    return new Promise((resolve) => {
        const encoded = buildEncodedPowerShellLaunchCommand(scriptPath, options);
        let stdout = '';
        let stderr = '';
        let child;
        try {
            child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-OutputFormat', 'Text', '-EncodedCommand', encoded], {
                windowsHide: true,
                stdio: ['ignore', 'pipe', 'pipe']
            });
        } catch (spawnErr) {
            return resolve({ exitCode: 1, stdout: '', stderr: spawnErr?.message || String(spawnErr) });
        }
        if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString(); });
        if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.on('error', (err) => {
            resolve({ exitCode: 1, stdout, stderr: stderr || err?.message || String(err) });
        });
        child.on('close', (code) => {
            resolve({ exitCode: typeof code === 'number' ? code : 1, stdout, stderr });
        });
    });
}

function wasPostgresFreshlyInstalled() {
    return freshlyInstalledInSession;
}

function resolvePostgresInstallScript() {
    const scriptCandidates = [
        path.join(process.resourcesPath || '', 'scripts', 'instalar_postgresql.ps1'),
        path.join(process.resourcesPath || '', 'app.asar.unpacked', 'scripts', 'instalar_postgresql.ps1'),
        path.join(__dirname, '..', 'scripts', 'instalar_postgresql.ps1'),
        path.join(__dirname, '..', '..', 'scripts', 'instalar_postgresql.ps1'),
        path.join(__dirname, '..', '..', 'instalar_postgresql.ps1')
    ];
    for (const sc of scriptCandidates) {
        if (sc && fs.existsSync(sc)) return sc;
    }
    return null;
}

function needsPostgresInstall() {
    if (process.platform !== 'win32') return false;
    const pgExe = findPostgresExecutable();
    const dataDir = findPostgresDataDir();
    return !pgExe || !dataDir;
}

/**
 * Ejecuta instalar_postgresql.ps1 en modo 100% silencioso (-NoGui) reportando progreso en tiempo real
 * hacia la pantalla integrada de Electron vía archivo JSON compartido (compatible con elevación UAC).
 */
async function installPostgresAutomated({ userDataDir = '', onProgress = null } = {}) {
    if (activeInstallPromise) {
        return await activeInstallPromise;
    }

    activeInstallPromise = (async () => {
        const os = require('os');
        const progressFile = path.join(os.tmpdir(), `isaac_pg_progress_${process.pid}.json`);
        try { if (fs.existsSync(progressFile)) fs.unlinkSync(progressFile); } catch (_) {}

        let lastRaw = '';
        let pollTimer = null;
        const emitCurrentProgress = () => {
            if (typeof onProgress !== 'function') return;
            try {
                if (!fs.existsSync(progressFile)) return;
                const raw = fs.readFileSync(progressFile, 'utf8').trim();
                if (!raw || raw === lastRaw) return;
                lastRaw = raw;
                const parsed = JSON.parse(raw);
                onProgress(parsed);
            } catch (_) {}
        };

        try {
            const runScript = resolvePostgresInstallScript();
            if (!runScript) {
                throw new Error('No se encontró scripts/instalar_postgresql.ps1 en la instalación.');
            }
            const sourceDir = path.dirname(runScript);
            const targetUserDataDir = userDataDir || process.env.USER_DATA_PATH || '';

            pollTimer = setInterval(emitCurrentProgress, 250);
            const result = await runElevatedPowerShellScript(runScript, {
                sourceDir,
                userDataDir: targetUserDataDir,
                progressFile,
                noGui: true
            });
            clearInterval(pollTimer);
            pollTimer = null;
            emitCurrentProgress();

            if (result.exitCode !== 0) {
                const rawDetail = String(result.stderr || result.stdout || '').trim();
                const cleanStderr = rawDetail.startsWith('#< CLIXML') ? '' : rawDetail.slice(0, 350);
                let logTail = '';
                try {
                    const logPath = path.join(os.tmpdir(), 'isaac_pg_install.log');
                    if (fs.existsSync(logPath)) {
                        const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
                        logTail = lines.slice(-4).join('\n');
                    }
                } catch (_) {}
                const detail = logTail || cleanStderr;
                return {
                    success: false,
                    error: `La instalación finalizó con código ${result.exitCode}.${detail ? `\n\nÚltimo estado:\n${detail}` : ''}\n\nRegistro completo: %TEMP%\\isaac_pg_install.log`
                };
            }

            // Confirmar que el puerto 5432 esté escuchando
            for (let i = 0; i < 25; i++) {
                if (await isPortOpen('127.0.0.1', 5432, 500)) {
                    freshlyInstalledInSession = true;
                    recentVerifiedHosts.set('127.0.0.1:5432', Date.now());
                    if (typeof onProgress === 'function') {
                        onProgress({ percent: 100, done: true, message: '¡PostgreSQL 16 listo! Iniciando Isaac POS...' });
                    }
                    return { success: true };
                }
                await new Promise((r) => setTimeout(r, 400));
            }
            return {
                success: false,
                error: 'PostgreSQL 16 finalizó la instalación pero el puerto 5432 no respondió a tiempo. Revisa %TEMP%\\isaac_pg_install.log.'
            };
        } catch (err) {
            return { success: false, error: err?.message || String(err) };
        } finally {
            if (pollTimer) clearInterval(pollTimer);
            try { if (fs.existsSync(progressFile)) fs.unlinkSync(progressFile); } catch (_) {}
            activeInstallPromise = null;
        }
    })();

    return await activeInstallPromise;
}

/**
 * Checks if a TCP port is open and accepting connections
 * @param {string} host
 * @param {number} port
 * @param {number} timeoutMs
 * @returns {Promise<boolean>}
 */
function isPortOpen(host, port, timeoutMs = 1500) {
    return new Promise((resolve) => {
        const socket = new net.Socket();
        let status = false;

        socket.setTimeout(timeoutMs);

        socket.on('connect', () => {
            status = true;
            socket.destroy();
        });

        socket.on('timeout', () => {
            socket.destroy();
        });

        socket.on('error', () => {
            socket.destroy();
        });

        socket.on('close', () => {
            resolve(status);
        });

        try {
            socket.connect(port, host);
        } catch (e) {
            resolve(false);
        }
    });
}

/**
 * Finds the postgres.exe executable path
 * @returns {string|null}
 */
function findPostgresExecutable() {
    const candidates = [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL', '16', 'bin', 'postgres.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL', '15', 'bin', 'postgres.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL', '14', 'bin', 'postgres.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'PostgreSQL', '16', 'bin', 'postgres.exe')
    ];

    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }

    const basePg = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL');
    if (fs.existsSync(basePg)) {
        try {
            const subdirs = fs.readdirSync(basePg);
            for (const sub of subdirs) {
                const p = path.join(basePg, sub, 'bin', 'postgres.exe');
                if (fs.existsSync(p)) return p;
            }
        } catch (e) {}
    }

    return null;
}

function findPgCtlExecutable() {
    const candidates = [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL', '16', 'bin', 'pg_ctl.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL', '17', 'bin', 'pg_ctl.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL', '15', 'bin', 'pg_ctl.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL', '14', 'bin', 'pg_ctl.exe')
    ];

    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) return candidate;
    }
    return null;
}

/**
 * Finds the PostgreSQL data cluster directory
 * @returns {string|null}
 */
function findPostgresDataDir() {
    const candidates = [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL', '16', 'data'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL', '17', 'data'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL', '15', 'data'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PostgreSQL', '14', 'data'),
        path.join(process.env.APPDATA || '', 'PostgreSQL', 'data')
    ];

    for (const candidate of candidates) {
        if (fs.existsSync(candidate) && fs.existsSync(path.join(candidate, 'PG_VERSION'))) {
            return candidate;
        }
    }

    return null;
}

/**
 * Comprueba si el PID registrado en postmaster.pid corresponde a una instancia viva de PostgreSQL.
 * En Windows, `process.kill(pid, 0)` devuelve EPERM cuando el proceso pertenece a SYSTEM/NetworkService,
 * por lo que NUNCA debe interpretarse EPERM como proceso muerto.
 */
function isPostgresPidAlive(pid, { platform = process.platform, killFn = process.kill, execFileSyncFn = execFileSync } = {}) {
    if (!pid || Number.isNaN(Number(pid))) return false;

    if (platform === 'win32') {
        try {
            const out = execFileSyncFn('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], {
                timeout: 2500,
                encoding: 'utf8',
                windowsHide: true
            });
            const normalized = String(out || '').trim().toLowerCase();
            if (normalized.includes('postgres')) {
                return true;
            }
            // Si tasklist respondió explícitamente sin registros para ese PID, confirmar con kill
            if (normalized.includes('informaci') || normalized.includes('no tasks')) {
                try {
                    killFn(pid, 0);
                    return false;
                } catch (killErr) {
                    return killErr && killErr.code === 'EPERM';
                }
            }
            // PID existe pero pertenece a otro ejecutable ajeno (PID reciclado)
            return false;
        } catch (_taskErr) {
            // Ante fallo consultando tasklist, usar process.kill tratando EPERM como proceso vivo (fail-safe)
            try {
                killFn(pid, 0);
                return true;
            } catch (killErr) {
                return Boolean(killErr && killErr.code === 'EPERM');
            }
        }
    }

    try {
        killFn(pid, 0);
        return true;
    } catch (killErr) {
        return Boolean(killErr && killErr.code === 'EPERM');
    }
}

/**
 * Cleans an orphaned postmaster.pid file ONLY if the recorded PID is genuinely dead/non-postgres.
 * @param {string} dataDir
 * @param {object} [opts]
 * @returns {boolean} true si se eliminó un pidfile huérfano
 */
function cleanStalePid(dataDir, opts = {}) {
    if (!dataDir) return false;
    const pidFile = path.join(dataDir, 'postmaster.pid');
    if (!fs.existsSync(pidFile)) return false;

    try {
        const content = fs.readFileSync(pidFile, 'utf8').split('\n');
        const pid = parseInt(content[0]?.trim(), 10);
        if (!pid || Number.isNaN(pid)) return false;

        if (isPostgresPidAlive(pid, opts)) {
            return false;
        }

        console.log(`[PostgreSQL Launcher] 🧹 Limpiando postmaster.pid huérfano (PID ${pid} inactivo o ajeno)...`);
        try {
            fs.unlinkSync(pidFile);
            return true;
        } catch (unErr) {
            console.warn('[PostgreSQL Launcher] No se pudo borrar postmaster.pid:', unErr.message);
            return false;
        }
    } catch (e) {
        console.warn('[PostgreSQL Launcher] Aviso verificando postmaster.pid:', e.message);
        return false;
    }
}

/**
 * Ensures PostgreSQL is running before connecting.
 * If not running, launches it in the background and waits until port is ready.
 * @param {number} maxWaitSeconds
 * @returns {Promise<boolean>}
 */
async function ensurePostgresRunning(maxWaitSeconds = 25) {
    if (activeStartPromise) {
        return await activeStartPromise;
    }
    activeStartPromise = ensurePostgresRunningInternal(maxWaitSeconds).finally(() => {
        activeStartPromise = null;
    });
    return await activeStartPromise;
}

function queryWindowsServiceState(serviceName) {
    return new Promise((resolve) => {
        exec(`sc.exe query "${serviceName}"`, { windowsHide: true, timeout: 2500 }, (err, stdout) => {
            if (err && !stdout) return resolve('MISSING');
            const out = String(stdout || '').toUpperCase();
            if (out.includes('RUNNING')) return resolve('RUNNING');
            if (out.includes('START_PENDING')) return resolve('START_PENDING');
            if (out.includes('STOPPED')) return resolve('STOPPED');
            return resolve('UNKNOWN');
        });
    });
}

async function ensurePostgresRunningInternal(maxWaitSeconds = 25) {
    let dbConfig = null;
    try {
        const DbConfigManager = require('../config/dbConfigManager');
        dbConfig = DbConfigManager.getConfig();
    } catch (e) {}

    // En modo Caja Secundaria (Terminal LAN / Spoke), JAMÁS se debe instalar ni ejecutar PostgreSQL local
    const isClient = (dbConfig && dbConfig.mode === 'client') || process.env.POS_NODE_ROLE === 'LAN_SPOKE';
    if (isClient) {
        console.log('[PostgreSQL Launcher] ℹ️ Terminal configurada como Caja Secundaria (Cliente LAN). Omitiendo verificación e instalación de base de datos local.');
        return true;
    }

    const host = (dbConfig && dbConfig.host) || process.env.DB_HOST || '127.0.0.1';
    const port = parseInt((dbConfig && dbConfig.port) || process.env.DB_PORT || '5432', 10);
    const cacheKey = `${host}:${port}`;
    const cachedAt = recentVerifiedHosts.get(cacheKey);
    if (cachedAt && (Date.now() - cachedAt) < VERIFY_CACHE_TTL_MS) {
        return true;
    }

    // 1. Check if already open (2 intentos cortos para evitar falsos negativos bajo picos de CPU/I/O)
    for (let attempt = 0; attempt < 2; attempt += 1) {
        if (await isPortOpen(host, port, 1500)) {
            recentVerifiedHosts.set(cacheKey, Date.now());
            console.log(`[PostgreSQL Launcher] ✅ PostgreSQL ya está activo y escuchando en ${host}:${port}`);
            return true;
        }
        if (attempt === 0) {
            await new Promise(r => setTimeout(r, 250));
        }
    }

    // Only attempt local auto-start if host is localhost / 127.0.0.1
    if (host !== '127.0.0.1' && host !== 'localhost') {
        console.log(`[PostgreSQL Launcher] ℹ️ Servidor remoto PostgreSQL (${host}:${port}) en espera de red. Omitiendo inicio local.`);
        return true;
    }

    console.log(`[PostgreSQL Launcher] 🚀 PostgreSQL no responde en ${host}:${port}. Iniciando servicio silencioso...`);

    const pgExe = findPostgresExecutable();
    const dataDir = findPostgresDataDir();

    // Si NO está instalado en absoluto, ofrecer descarga e instalación desatendida (mutex ANTES del diálogo para cero carreras)
    if (!pgExe && !dataDir) {
        if (activeInstallPromise) {
            return await activeInstallPromise;
        }
        console.warn('[PostgreSQL Launcher] ⚠️ No se detectó ninguna instalación de PostgreSQL.');

        activeInstallPromise = (async () => {
            try {
                let shouldInstall = true;
                try {
                    const { dialog } = require('electron');
                    if (dialog && typeof dialog.showMessageBox === 'function') {
                        const resultBox = await dialog.showMessageBox({
                            type: 'question',
                            buttons: ['Instalar PostgreSQL 16', 'Cancelar'],
                            defaultId: 0,
                            cancelId: 1,
                            title: 'PostgreSQL no detectado - Isaac POS',
                            message: 'Isaac POS requiere PostgreSQL 16 para almacenar y sincronizar sus datos.\n\nNo se detectó PostgreSQL instalado en este equipo.\n\n¿Deseas descargarlo e instalarlo automáticamente ahora?'
                        });
                        shouldInstall = (resultBox?.response === 0);
                    }
                } catch (e) { }

                if (!shouldInstall) {
                    return false;
                }

                console.log('[PostgreSQL Launcher] 🚀 Iniciando instalador automatizado de PostgreSQL...');
                const scriptCandidates = [
                    path.join(process.resourcesPath || '', 'scripts', 'instalar_postgresql.ps1'),
                    path.join(process.resourcesPath || '', 'app.asar.unpacked', 'scripts', 'instalar_postgresql.ps1'),
                    path.join(__dirname, '..', 'scripts', 'instalar_postgresql.ps1'),
                    path.join(__dirname, '..', '..', 'scripts', 'instalar_postgresql.ps1'),
                    path.join(__dirname, '..', '..', 'instalar_postgresql.ps1')
                ];

                let runScript = null;
                for (const sc of scriptCandidates) {
                    if (sc && fs.existsSync(sc)) {
                        runScript = sc;
                        break;
                    }
                }

                if (!runScript) {
                    throw new Error('No se encontró scripts/instalar_postgresql.ps1 en la instalación para instalar PostgreSQL de forma verificada.');
                }

                const sourceDir = path.dirname(runScript);
                let targetUserDataDir = process.env.USER_DATA_PATH || '';
                if (!targetUserDataDir) {
                    try {
                        const { app } = require('electron');
                        if (app && typeof app.getPath === 'function') {
                            targetUserDataDir = app.getPath('userData');
                        }
                    } catch (_) {}
                }
                const result = await runElevatedPowerShellScript(runScript, {
                    sourceDir,
                    userDataDir: targetUserDataDir
                });
                if (result.exitCode !== 0) {
                    const rawDetail = String(result.stderr || result.stdout || '').trim();
                    const cleanStderr = rawDetail.startsWith('#< CLIXML') ? '' : rawDetail.slice(0, 350);
                    let logTail = '';
                    try {
                        const os = require('os');
                        const logPath = path.join(os.tmpdir(), 'isaac_pg_install.log');
                        if (fs.existsSync(logPath)) {
                            const lines = fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
                            logTail = lines.slice(-3).join('\n');
                        }
                    } catch (_) {}
                    const detail = logTail || cleanStderr;
                    throw new Error(`El instalador de PostgreSQL finalizó con código ${result.exitCode}.${detail ? `\n\nÚltimo estado:\n${detail}` : ''}\n\nRegistro completo: %TEMP%\\isaac_pg_install.log`);
                }

                // Poll rápido para puerto 5432
                for (let i = 0; i < 30; i++) {
                    if (await isPortOpen(host, port, 600)) {
                        freshlyInstalledInSession = true;
                        recentVerifiedHosts.set(cacheKey, Date.now());
                        console.log(`[PostgreSQL Launcher] ✅ PostgreSQL instalado y listo en ${host}:${port}`);
                        return true;
                    }
                    await new Promise(r => setTimeout(r, 700));
                }
                return false;
            } catch (instErr) {
                console.error('[PostgreSQL Launcher] Error ejecutando instalador:', instErr.message);
                try {
                    const { dialog } = require('electron');
                    if (dialog && typeof dialog.showErrorBox === 'function') {
                        dialog.showErrorBox(
                            'No se pudo instalar PostgreSQL 16',
                            `${instErr.message}\n\nTambién puedes ejecutar instalar_postgresql.bat como Administrador o instalar PostgreSQL 16 manualmente.`
                        );
                    }
                } catch (_) {}
                return false;
            } finally {
                activeInstallPromise = null;
            }
        })();

        const installedOk = await activeInstallPromise;
        if (installedOk) {
            return true;
        }
    }

    if (dataDir) {
        cleanStalePid(dataDir);
    }

    // MÉTODO 1: Iniciar Servicio Nativo de Windows (solo si existe; no quemar 25s si falló inmediatamente como en Windows Sandbox)
    const knownServices = ['postgresql-x64-16', 'postgresql-x64-17', 'postgresql-x64-15', 'postgresql-x64-14', 'postgresql'];
    let detectedService = null;
    for (const sName of knownServices) {
        const state = await queryWindowsServiceState(sName);
        if (state !== 'MISSING') {
            detectedService = sName;
            break;
        }
    }

    if (detectedService) {
        try {
            exec(`sc.exe config ${detectedService} start= auto`, { windowsHide: true }, () => {});
            exec(`net start ${detectedService}`, { windowsHide: true }, () => {});
            exec(`sc.exe start ${detectedService}`, { windowsHide: true }, () => {});
        } catch (e) {}

        // Esperar activamente a que el Servicio de Windows responda en el puerto; salir temprano si quedó STOPPED tras 3s
        const startTime = Date.now();
        const serviceWaitLimitMs = Math.max(maxWaitSeconds * 1000, 15000);
        while (Date.now() - startTime < serviceWaitLimitMs) {
            await new Promise(r => setTimeout(r, 500));
            if (await isPortOpen(host, port, 400)) {
                recentVerifiedHosts.set(cacheKey, Date.now());
                const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
                console.log(`[PostgreSQL Launcher] ✅ PostgreSQL iniciado mediante Servicio de Windows en ${host}:${port} (${elapsed}s).`);
                return true;
            }
            if ((Date.now() - startTime) >= 3000) {
                const currentState = await queryWindowsServiceState(detectedService);
                if (currentState === 'STOPPED' || currentState === 'MISSING') {
                    console.log(`[PostgreSQL Launcher] ℹ️ Servicio ${detectedService} en estado ${currentState}; pasando a arranque directo oculto...`);
                    break;
                }
            }
        }
    }

    // MÉTODO 2: Iniciar postgres.exe DIRECTAMENTE oculto con token restringido sin privilegios de Administrador
    // (PostgreSQL en Windows rechaza correr como Administrador/Windows Sandbox; CreateRestrictedToken + CreateProcessAsUserW
    // evita el rechazo check_root() Y evita pg_ctl.exe que abría la ventana negra cmd.exe)
    const effectivePgExe = pgExe || findPostgresExecutable();
    const effectiveDataDir = dataDir || findPostgresDataDir();
    if (effectivePgExe && effectiveDataDir) {
        cleanStalePid(effectiveDataDir);
        try {
            const launchRes = await launchPostgresHiddenUnprivileged(effectivePgExe, effectiveDataDir);
            console.log(`[PostgreSQL Launcher] Arranque oculto directo: ok=${launchRes.ok} (${launchRes.detail})`);

            if (!launchRes.ok) {
                // Fallback a spawn directo si PowerShell no estuvo disponible
                let logFd = null;
                try {
                    const logDir = path.join(effectiveDataDir, 'log');
                    if (!fs.existsSync(logDir)) {
                        try { fs.mkdirSync(logDir, { recursive: true }); } catch (e) {}
                    }
                    logFd = fs.openSync(path.join(logDir, 'server.log'), 'a');
                    const pgChild = spawn(effectivePgExe, ['-D', effectiveDataDir], {
                        cwd: path.dirname(effectivePgExe),
                        detached: true,
                        stdio: ['ignore', logFd, logFd],
                        windowsHide: true
                    });
                    pgChild.unref();
                } finally {
                    if (logFd !== null) {
                        try { fs.closeSync(logFd); } catch (_) {}
                    }
                }
            }

            for (let i = 0; i < 20; i++) {
                await new Promise(r => setTimeout(r, 500));
                if (await isPortOpen(host, port, 400)) {
                    recentVerifiedHosts.set(cacheKey, Date.now());
                    console.log(`[PostgreSQL Launcher] ✅ PostgreSQL iniciado directamente en modo oculto en ${host}:${port}.`);
                    return true;
                }
            }
        } catch (e) {
            console.warn('[PostgreSQL Launcher] Aviso ejecutando postgres.exe directo:', e.message);
        }
    }

    // Comprobación final
    const finalCheck = await isPortOpen(host, port, 1000);
    if (finalCheck) {
        recentVerifiedHosts.set(cacheKey, Date.now());
        console.log(`[PostgreSQL Launcher] ✅ PostgreSQL conectado y listo en ${host}:${port}.`);
        return true;
    }

    console.warn(`[PostgreSQL Launcher] ⚠️ Tiempo de espera agotado (${maxWaitSeconds}s) esperando a PostgreSQL en ${host}:${port}.`);
    return false;
}

module.exports = {
    isPortOpen,
    findPostgresExecutable,
    findPostgresDataDir,
    isPostgresPidAlive,
    cleanStalePid,
    ensurePostgresRunning,
    needsPostgresInstall,
    installPostgresAutomated,
    buildEncodedPowerShellLaunchCommand,
    buildUnprivilegedPostgresStartCommand,
    launchPostgresHiddenUnprivileged,
    runElevatedPowerShellScript,
    wasPostgresFreshlyInstalled
};
