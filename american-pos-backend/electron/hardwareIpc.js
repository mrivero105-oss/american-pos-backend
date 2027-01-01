/**
 * electron/hardwareIpc.js
 * Manejadores IPC del hub de hardware POS en Electron:
 * - Impresoras térmicas y silenciosas (get-printers, print-silent, print-raw)
 * - Apertura de cajón monedero RJ11/ESC-POS (open-drawer)
 * - Balanza digital serial USB-COM (list-serial-ports, get-scale-weight)
 */

const { spawn, exec } = require('child_process');

function buildSafePowerShellEnv(extra = {}) {
    return {
        PATH: process.env.PATH || process.env.Path || '',
        SystemRoot: process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows',
        WINDIR: process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows',
        TEMP: process.env.TEMP || process.env.TMP || '',
        TMP: process.env.TMP || process.env.TEMP || '',
        PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
        PSModulePath: process.env.PSModulePath || '',
        USERPROFILE: process.env.USERPROFILE || '',
        APPDATA: process.env.APPDATA || '',
        LOCALAPPDATA: process.env.LOCALAPPDATA || '',
        ...extra
    };
}

function sanitizePrinterName(name) {
    if (!name) return '';
    // Elimina saltos de línea y comillas para evitar inyección, permitiendo paréntesis, espacios y guiones válidos en Windows
    return String(name).replace(/[\n\r'"]/g, '').trim();
}

function isVirtualSystemPrinter(name = '', description = '') {
    const combined = `${name} ${description}`.toLowerCase();
    const virtualKeywords = [
        'microsoft print to pdf', 'microsoft xps', 'onenote', 'fax',
        'send to', 'adobe pdf', 'foxit', 'cutepdf', 'dopdf', 'bullzip',
        'anydesk', 'teamviewer', 'pdfcreator', 'xps document writer'
    ];
    return virtualKeywords.some(k => combined.includes(k));
}

function registerHardwareIpc({
    ipcMain,
    BrowserWindow,
    getMainWindow,
    verifyIpcSender,
    getAuthenticatedIpcUser,
    log
}) {
    const resolveTargetPrinter = async (requestedName = '') => {
        const cleanReq = sanitizePrinterName(requestedName);
        try {
            const mainWindow = getMainWindow();
            let printers = [];
            if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
                printers = await mainWindow.webContents.getPrintersAsync().catch(() => []);
            }
            if (!Array.isArray(printers) || printers.length === 0) {
                try {
                    const LocalPrinterService = require('../services/LocalPrinterService');
                    return await LocalPrinterService.resolvePrinterName(cleanReq);
                } catch (_) {
                    return cleanReq || null;
                }
            }

            if (cleanReq) {
                const exact = printers.find(p => p.name === cleanReq);
                if (exact && !isVirtualSystemPrinter(exact.name, exact.description)) return exact.name;
                const ci = printers.find(p => String(p.name || '').toLowerCase() === cleanReq.toLowerCase());
                if (ci && !isVirtualSystemPrinter(ci.name, ci.description)) return ci.name;
                const partial = printers.find(p => {
                    const pName = String(p.name || '').toLowerCase();
                    return (pName.includes(cleanReq.toLowerCase()) || cleanReq.toLowerCase().includes(pName)) &&
                        !isVirtualSystemPrinter(p.name, p.description);
                });
                if (partial) return partial.name;
            }

            const physicalPrinters = printers.filter(p => p && p.name && !isVirtualSystemPrinter(p.name, p.description));
            if (physicalPrinters.length === 0) {
                return null;
            }

            const thermalKeywords = [
                'pos', '58', '80', 'thermal', 'termica', 'térmica', 'receipt', 'ticket',
                'epson', 'tm-', 'xprinter', 'xp-', 'bixolon', '3nstar', 'sat', 'bematech',
                'star', 'citizen', 'custom', 'sewoo', 'rongta', 'gp-', 'gprinter',
                'zjiang', 'zj-', 'generic', 'text only', 'usb'
            ];
            const thermalMatch = physicalPrinters.find(p => {
                const combined = `${p.name} ${p.displayName || ''} ${p.description || ''}`.toLowerCase();
                return thermalKeywords.some(k => combined.includes(k));
            });
            if (thermalMatch) return thermalMatch.name;

            const defaultPhysical = physicalPrinters.find(p => p.isDefault);
            if (defaultPhysical) return defaultPhysical.name;

            return physicalPrinters[0].name;
        } catch (err) {
            log(`Error resolving target printer: ${err.message}`);
            return cleanReq || null;
        }
    };

    ipcMain.handle('get-printers', async (event) => {
        if (!verifyIpcSender(event)) return [];
        try {
            const mainWindow = getMainWindow();
            return await mainWindow.webContents.getPrintersAsync();
        } catch (error) {
            log(`Error getting printers: ${error.message}`);
            return [];
        }
    });

    ipcMain.handle('print-silent', async (event, content, printerName) => {
        if (!verifyIpcSender(event)) {
            return { success: false, error: 'Origen de IPC no autorizado ni autenticado' };
        }
        const ipcUser = await getAuthenticatedIpcUser();
        if (!ipcUser) {
            log('[SECURITY] Bloqueado IPC print-silent sin sesión autenticada.');
            return { success: false, error: 'Sesión autenticada requerida para imprimir.' };
        }

        const targetPrinter = await resolveTargetPrinter(printerName);
        log(`Print request received for printer: "${printerName || ''}" -> resolved: "${targetPrinter || 'NONE'}"`);
        if (!targetPrinter) {
            log('Print aborted: No physical/thermal printer found on system.');
            return { success: false, error: 'No se detectó una impresora física conectada' };
        }

        return new Promise((resolve) => {
            let settled = false;
            const safeResolve = (result) => {
                if (!settled) {
                    settled = true;
                    resolve(result);
                }
            };

            try {
                const printWin = new BrowserWindow({
                    show: false,
                    webPreferences: {
                        nodeIntegration: false,
                        contextIsolation: true,
                        sandbox: true,
                        javascript: false
                    }
                });

                printWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(content)}`);

                printWin.webContents.on('did-fail-load', (_event, _errorCode, errorDescription) => {
                    log(`Print content load failed: ${errorDescription}`);
                    if (!printWin.isDestroyed()) printWin.close();
                    safeResolve({ success: false, error: `Error de carga en impresora: ${errorDescription}` });
                });

                printWin.webContents.on('did-finish-load', () => {
                    log(`Content loaded in hidden window, starting silent print to "${targetPrinter}"...`);
                    const printOptions = {
                        silent: true,
                        printBackground: true,
                        deviceName: targetPrinter,
                        margins: { marginType: 'none' },
                        pageSize: { width: 80000, height: 297000 }
                    };
                    printWin.webContents.print(printOptions, (success, failureReason) => {
                        if (success) {
                            log(`Print successful on ${targetPrinter}`);
                            safeResolve({ success: true, printerName: targetPrinter });
                        } else {
                            log(`Print failed on ${targetPrinter}: ${failureReason}`);
                            safeResolve({ success: false, error: failureReason });
                        }
                        if (!printWin.isDestroyed()) printWin.close();
                    });
                });

                setTimeout(() => {
                    if (!printWin.isDestroyed()) {
                        log('Print operation timed out.');
                        printWin.close();
                    }
                    safeResolve({ success: false, error: 'Timeout de impresión' });
                }, 4500);
            } catch (err) {
                log(`Crash during print process: ${err.message}`);
                safeResolve({ success: false, error: err.message });
            }
        });
    });

    ipcMain.handle('open-drawer', async (event, printerName, sequence) => {
        if (!verifyIpcSender(event)) {
            return { success: false, error: 'Origen de IPC no autorizado ni autenticado' };
        }
        const ipcUser = await getAuthenticatedIpcUser();
        if (!ipcUser) {
            log('[SECURITY] Bloqueado IPC open-drawer sin sesión autenticada.');
            return { success: false, error: 'Sesión autenticada requerida para abrir la gaveta.' };
        }

        const safePrinterName = await resolveTargetPrinter(printerName);
        log(`Attempting to open drawer on printer: "${safePrinterName || 'NONE'}" by user=${ipcUser.id || ipcUser.userId} (requested: "${printerName || ''}") with sequence: ${sequence || 'default'}`);
        if (!safePrinterName) {
            log('No physical printer available for open-drawer');
            return { success: false, error: 'No se detectó una impresora térmica conectada' };
        }

        const defaultCodes = [27, 112, 48, 25, 250];
        let bytes = defaultCodes;

        if (sequence) {
            try {
                bytes = String(sequence).split(',').map(s => parseInt(s.trim(), 10)).filter(n => Number.isInteger(n) && n >= 0 && n <= 255);
                if (bytes.length === 0) bytes = defaultCodes;
            } catch (e) {
                log(`Error parsing custom sequence: ${e.message}`);
                bytes = defaultCodes;
            }
        }

        try {
            const LocalPrinterService = require('../services/LocalPrinterService');
            const drawerBuffer = Buffer.from(bytes);
            await LocalPrinterService.printRaw(drawerBuffer, safePrinterName);
            log(`Drawer signal sent successfully via RawPrinter on ${safePrinterName}`);
            return { success: true, printerName: safePrinterName };
        } catch (fastErr) {
            log(`Fast RawPrinter drawer kick notice (${fastErr.message}), trying fallback...`);
        }

        const bytesBase64 = Buffer.from(bytes).toString('base64');

        return new Promise((resolve) => {
            try {
                const psScript = `
$code = @'
using System;
using System.Runtime.InteropServices;
public class RawPrinterHelper {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public class DOCINFOW {
        [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
        [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
        [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
    }
    [DllImport("winspool.Drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool OpenPrinter([MarshalAs(UnmanagedType.LPWStr)] string szPrinter, out IntPtr hPrinter, IntPtr pd);
    [DllImport("winspool.Drv", EntryPoint = "ClosePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool ClosePrinter(IntPtr hPrinter);
    [DllImport("winspool.Drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool StartDocPrinter(IntPtr hPrinter, Int32 level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOW di);
    [DllImport("winspool.Drv", EntryPoint = "EndDocPrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool EndDocPrinter(IntPtr hPrinter);
    [DllImport("winspool.Drv", EntryPoint = "StartPagePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool StartPagePrinter(IntPtr hPrinter);
    [DllImport("winspool.Drv", EntryPoint = "EndPagePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool EndPagePrinter(IntPtr hPrinter);
    [DllImport("winspool.Drv", EntryPoint = "WritePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, Int32 dwCount, out Int32 dwWritten);
    public static bool SendBytesToPrinter(string szPrinterName, byte[] lpBytes) {
        IntPtr hPrinter = new IntPtr(0);
        DOCINFOW di = new DOCINFOW();
        bool bSuccess = false;
        di.pDocName = "RAW Open Drawer";
        di.pDataType = "RAW";
        if (OpenPrinter(szPrinterName, out hPrinter, IntPtr.Zero)) {
            if (StartDocPrinter(hPrinter, 1, di)) {
                if (StartPagePrinter(hPrinter)) {
                    IntPtr pUnmanagedBytes = Marshal.AllocCoTaskMem(lpBytes.Length);
                    Marshal.Copy(lpBytes, 0, pUnmanagedBytes, lpBytes.Length);
                    Int32 dwWritten = 0;
                    bSuccess = WritePrinter(hPrinter, pUnmanagedBytes, lpBytes.Length, out dwWritten);
                    EndPagePrinter(hPrinter);
                    Marshal.FreeCoTaskMem(pUnmanagedBytes);
                }
                EndDocPrinter(hPrinter);
            }
            ClosePrinter(hPrinter);
        }
        return bSuccess;
    }
}
'@;
Add-Type -TypeDefinition $code;
$printerTarget = $env:ISAAC_PRINTER_NAME;
$rawBytes = [Convert]::FromBase64String($env:ISAAC_RAW_B64);
$success = [RawPrinterHelper]::SendBytesToPrinter($printerTarget, $rawBytes);
if ($success) { exit 0 } else { exit 1 }`;

                const encodedScript = Buffer.from(psScript, 'utf16le').toString('base64');

                log(`Spawning C# interop drawer process for: "${safePrinterName}"`);
                const child = spawn('powershell.exe', [
                    '-NoProfile',
                    '-NonInteractive',
                    '-ExecutionPolicy', 'Bypass',
                    '-EncodedCommand', encodedScript
                ], {
                    windowsHide: true,
                    env: buildSafePowerShellEnv({
                        ISAAC_PRINTER_NAME: safePrinterName,
                        ISAAC_RAW_B64: bytesBase64
                    })
                });

                let settled = false;
                let timeoutId = null;
                const finishDrawer = (payload) => {
                    if (settled) return;
                    settled = true;
                    if (timeoutId) clearTimeout(timeoutId);
                    resolve(payload);
                };

                child.on('error', (err) => {
                    log(`[CRITICAL] Error al lanzar proceso hijo (PowerShell) en open-drawer: ${err.message}`);
                    finishDrawer({ success: false, error: 'Fallo al inicializar componente de hardware (open-drawer).' });
                });

                let stderr = '';
                child.stderr.on('data', (data) => { stderr += data.toString(); });

                child.on('close', (code) => {
                    if (code === 0) {
                        log(`Drawer signal sent successfully via C# interop on ${safePrinterName}`);
                        finishDrawer({ success: true, printerName: safePrinterName });
                    } else {
                        log(`PowerShell spawn method failed for ${safePrinterName} with code ${code}. Stderr: ${stderr}`);
                        let userError = 'Fallo al abrir cajón.';
                        if (stderr.includes('not found') || stderr.includes('no existe')) {
                            userError = `Impresora "${safePrinterName}" no encontrada. Verifique el nombre en Ajustes.`;
                        } else if (code === 1) {
                            userError = `La impresora "${safePrinterName}" rechazó el comando de apertura. Verifique que el cajón esté conectado al puerto RJ11/DK de la impresora.`;
                        } else {
                            userError = `Fallo al abrir cajón (Código ${code}). Verifique la conexión de la impresora y el cajón.`;
                        }
                        finishDrawer({ success: false, error: userError });
                    }
                });

                timeoutId = setTimeout(() => {
                    if (!settled && !child.killed) {
                        log('Drawer operation timed out.');
                        try { child.kill(); } catch (_) {}
                        finishDrawer({ success: false, error: 'Timeout de apertura' });
                    }
                }, 5000);
            } catch (err) {
                log(`Drawer open handler crashed: ${err.message}`);
                resolve({ success: false, error: err.message });
            }
        });
    });

    ipcMain.handle('list-serial-ports', async (event) => {
        if (!verifyIpcSender(event)) return { success: false, error: 'Origen no autorizado' };
        return new Promise((resolve) => {
            if (process.platform !== 'win32') {
                return resolve({ success: true, ports: [] });
            }
            exec('powershell -NoProfile -Command "[System.IO.Ports.SerialPort]::GetPortNames()"', (err, stdout) => {
                if (err) {
                    return resolve({ success: true, ports: [] });
                }
                const ports = stdout.split(/[\r\n]+/).map(p => p.trim()).filter(Boolean);
                resolve({ success: true, ports: Array.from(new Set(ports)) });
            });
        });
    });

    ipcMain.handle('get-scale-weight', async (event, config = {}) => {
        if (!verifyIpcSender(event)) return { success: false, error: 'Origen no autorizado' };
        return new Promise((resolve) => {
            const rawPort = String(config.port || 'COM1').trim().toUpperCase();
            if (!/^(?:\\\\\.\\)?COM\d{1,3}$/.test(rawPort)) {
                return resolve({ success: false, error: 'Puerto serial inválido (formato esperado: COM1..COM999).' });
            }
            const portName = rawPort;
            const allowedBauds = [1200, 2400, 4800, 9600, 14400, 19200, 38400, 57600, 115200];
            const parsedBaud = parseInt(config.baudRate, 10);
            const baudRate = allowedBauds.includes(parsedBaud) ? parsedBaud : 9600;

            if (process.platform !== 'win32') {
                return resolve({ success: false, error: 'Lectura de balanza serial disponible en Windows.' });
            }

            const safePort = String(portName || 'COM1').trim().toUpperCase().replace(/^\\\\\.\\/, '');
            if (!/^COM\d{1,3}$/.test(safePort)) {
                return resolve({ success: false, error: `Puerto serial inválido: ${portName}` });
            }
            const safeBaud = parseInt(baudRate, 10) || 9600;
            const psScaleScript = `
$port = $null
try {
    $port = New-Object System.IO.Ports.SerialPort $env:ISAAC_SCALE_PORT, ([int]$env:ISAAC_SCALE_BAUD), [System.IO.Ports.Parity]::None, 8, [System.IO.Ports.StopBits]::One
    $port.ReadTimeout = 1500
    $port.Open()
    $line = $port.ReadLine()
    Write-Output $line
} catch {
    Write-Error $_.Exception.Message
    exit 1
} finally {
    if ($port -ne $null -and $port.IsOpen) { $port.Close() }
}
`;
            const encodedScript = Buffer.from(psScaleScript, 'utf16le').toString('base64');
            const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedScript], {
                windowsHide: true,
                env: buildSafePowerShellEnv({ ISAAC_SCALE_PORT: safePort, ISAAC_SCALE_BAUD: String(safeBaud) })
            });

            let output = '';
            let errorOut = '';
            let settled = false;
            child.stdout.on('data', (d) => { output += d.toString(); });
            child.stderr.on('data', (d) => { errorOut += d.toString(); });

            const killTimer = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    try { child.kill(); } catch (_e) {}
                    resolve({ success: false, error: 'Tiempo de espera agotado al leer la balanza.' });
                }
            }, 3000);

            child.on('close', (code) => {
                clearTimeout(killTimer);
                if (settled) return;
                settled = true;
                if (code === 0 && output) {
                    const match = output.match(/([-+])?\s*(\d+(?:\.\d+)?)/);
                    if (match) {
                        let weight = parseFloat(match[2]);
                        if (match[1] === '-') weight = -weight;
                        return resolve({ success: true, weight, raw: output.trim(), unit: output.toLowerCase().includes('lb') ? 'lb' : 'kg' });
                    }
                    return resolve({ success: true, weight: 0, raw: output.trim(), unit: 'kg' });
                }
                resolve({ success: false, error: errorOut.trim() || 'No se recibió respuesta de la balanza en ' + safePort });
            });
        });
    });

    ipcMain.handle('print-raw', async (event, content, printerName) => {
        if (!verifyIpcSender(event)) {
            return { success: false, error: 'Origen de IPC no autorizado ni autenticado' };
        }
        const ipcUser = await getAuthenticatedIpcUser();
        if (!ipcUser) {
            log('[SECURITY] Bloqueado IPC print-raw sin sesión autenticada.');
            return { success: false, error: 'Sesión autenticada requerida para imprimir.' };
        }

        if (content && content.length > 2 * 1024 * 1024) {
            log('Acceso denegado a print-raw: El payload excede el límite de 2MB');
            return { success: false, error: 'El documento es demasiado grande para impresión RAW (Máx 2MB).' };
        }

        const safePrinterName = await resolveTargetPrinter(printerName);
        log(`RAW Print request received for printer: "${safePrinterName || 'NONE'}" (requested: "${printerName || ''}")`);
        if (!safePrinterName) {
            log('No physical printer available for print-raw');
            return { success: false, error: 'No se detectó una impresora térmica conectada' };
        }

        try {
            const LocalPrinterService = require('../services/LocalPrinterService');
            const rawBuffer = Buffer.isBuffer(content) ? content : Buffer.from(content || '', 'utf8');
            await LocalPrinterService.printRaw(rawBuffer, safePrinterName);
            log(`RAW Print successful via RawPrinter.exe on ${safePrinterName}`);
            return { success: true, printerName: safePrinterName };
        } catch (fastErr) {
            log(`Fast RawPrinter print notice (${fastErr.message}), trying fallback...`);
        }

        return new Promise((resolve) => {
            try {
                const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content || '', 'utf8');
                const payloadB64 = bytes.toString('base64');

                const psScript = `
$code = @'
using System;
using System.Runtime.InteropServices;
public class RawPrinterHelper {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public class DOCINFOW {
        [MarshalAs(UnmanagedType.LPWStr)] public string pDocName;
        [MarshalAs(UnmanagedType.LPWStr)] public string pOutputFile;
        [MarshalAs(UnmanagedType.LPWStr)] public string pDataType;
    }
    [DllImport("winspool.Drv", EntryPoint = "OpenPrinterW", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool OpenPrinter([MarshalAs(UnmanagedType.LPWStr)] string szPrinter, out IntPtr hPrinter, IntPtr pd);
    [DllImport("winspool.Drv", EntryPoint = "ClosePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool ClosePrinter(IntPtr hPrinter);
    [DllImport("winspool.Drv", EntryPoint = "StartDocPrinterW", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool StartDocPrinter(IntPtr hPrinter, Int32 level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOW di);
    [DllImport("winspool.Drv", EntryPoint = "EndDocPrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool EndDocPrinter(IntPtr hPrinter);
    [DllImport("winspool.Drv", EntryPoint = "StartPagePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool StartPagePrinter(IntPtr hPrinter);
    [DllImport("winspool.Drv", EntryPoint = "EndPagePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool EndPagePrinter(IntPtr hPrinter);
    [DllImport("winspool.Drv", EntryPoint = "WritePrinter", SetLastError = true, ExactSpelling = true, CallingConvention = CallingConvention.StdCall)]
    public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, Int32 dwCount, out Int32 dwWritten);
    public static bool SendBytesToPrinter(string szPrinterName, byte[] lpBytes) {
        IntPtr hPrinter = new IntPtr(0);
        DOCINFOW di = new DOCINFOW();
        bool bSuccess = false;
        di.pDocName = "RAW Print Job";
        di.pDataType = "RAW";
        if (OpenPrinter(szPrinterName, out hPrinter, IntPtr.Zero)) {
            if (StartDocPrinter(hPrinter, 1, di)) {
                if (StartPagePrinter(hPrinter)) {
                    IntPtr pUnmanagedBytes = Marshal.AllocCoTaskMem(lpBytes.Length);
                    Marshal.Copy(lpBytes, 0, pUnmanagedBytes, lpBytes.Length);
                    Int32 dwWritten = 0;
                    bSuccess = WritePrinter(hPrinter, pUnmanagedBytes, lpBytes.Length, out dwWritten);
                    EndPagePrinter(hPrinter);
                    Marshal.FreeCoTaskMem(pUnmanagedBytes);
                }
                EndDocPrinter(hPrinter);
            }
            ClosePrinter(hPrinter);
        }
        return bSuccess;
    }
}
'@;
Add-Type -TypeDefinition $code;
$rawB64 = [Console]::In.ReadToEnd().Trim();
$rawBytes = [Convert]::FromBase64String($rawB64);
$success = [RawPrinterHelper]::SendBytesToPrinter($env:ISAAC_PRINTER_NAME, $rawBytes);
if ($success) { exit 0 } else { exit 1 }`;

                const encodedScript = Buffer.from(psScript, 'utf16le').toString('base64');

                const child = spawn('powershell.exe', [
                    '-NoProfile',
                    '-NonInteractive',
                    '-ExecutionPolicy', 'Bypass',
                    '-EncodedCommand', encodedScript
                ], {
                    windowsHide: true,
                    env: buildSafePowerShellEnv({ ISAAC_PRINTER_NAME: safePrinterName })
                });
                if (child.stdin) {
                    child.stdin.end(payloadB64, 'utf8');
                }

                let settled = false;
                let timeoutId = null;
                const finishRaw = (payload) => {
                    if (settled) return;
                    settled = true;
                    if (timeoutId) clearTimeout(timeoutId);
                    resolve(payload);
                };

                child.on('error', (err) => {
                    log(`[CRITICAL] Error al lanzar proceso hijo (PowerShell) en print-raw: ${err.message}`);
                    finishRaw({ success: false, error: 'Fallo al inicializar componente de hardware (print-raw).' });
                });

                let stderr = '';
                child.stderr.on('data', (data) => { stderr += data.toString(); });

                child.on('close', (code) => {
                    if (code === 0) {
                        log(`RAW Print successful on ${safePrinterName}`);
                        finishRaw({ success: true, printerName: safePrinterName });
                    } else {
                        log(`RAW Print failed on ${safePrinterName} with code ${code}. Stderr: ${stderr}`);
                        finishRaw({ success: false, error: `Fallo al imprimir (Código ${code})` });
                    }
                });

                timeoutId = setTimeout(() => {
                    if (!settled && !child.killed) {
                        try { child.kill(); } catch (_) {}
                        finishRaw({ success: false, error: 'Timeout de impresión RAW' });
                    }
                }, 6000);
            } catch (err) {
                log(`RAW Print crash: ${err.message}`);
                resolve({ success: false, error: err.message });
            }
        });
    });
}

module.exports = {
    sanitizePrinterName,
    isVirtualSystemPrinter,
    registerHardwareIpc
};
