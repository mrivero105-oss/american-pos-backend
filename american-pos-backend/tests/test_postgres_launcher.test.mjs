import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
    buildEncodedPowerShellLaunchCommand,
    launchPostgresHiddenUnprivileged,
    isPortOpen
} = require('../utils/postgresLauncher');

test('postgresLauncher ejecuta instalar_postgresql.ps1 en rutas con espacios usando -EncodedCommand y -STA sin ParserError', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'Isaac POS Test '));
    const scriptsDir = path.join(baseDir, 'resources', 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });

    const stubPath = path.join(scriptsDir, 'instalar_postgresql.ps1');
    const markerPath = path.join(baseDir, 'ok.txt');

    try {
        const stubContent = [
            'param([string]$SourceDir = "", [string]$UserDataDir = "", [string]$ProgressFile = "", [switch]$NoGui)',
            '$apt = [System.Threading.Thread]::CurrentThread.GetApartmentState()',
            `Set-Content -Path '${markerPath.replace(/'/g, "''")}' -Value "OK|$apt|$SourceDir|$UserDataDir|$ProgressFile|$([bool]$NoGui)" -Encoding UTF8`,
            'exit 0'
        ].join('\r\n');
        fs.writeFileSync(stubPath, stubContent, 'utf8');

        const userDataMock = path.join(baseDir, 'AppData Roaming', 'isaac-pos');
        const progressMock = path.join(baseDir, 'pg progress.json');
        const encoded = buildEncodedPowerShellLaunchCommand(stubPath, {
            sourceDir: scriptsDir,
            userDataDir: userDataMock,
            progressFile: progressMock,
            noGui: true
        });
        const decoded = Buffer.from(encoded, 'base64').toString('utf16le');

        assert.ok(decoded.includes('-STA'), 'Debe incluir -STA para renderizar la UI WPF en Sandbox y Admin');
        assert.ok(decoded.includes('-Verb RunAs'), 'Debe elevar con RunAs cuando no es administrador');
        assert.ok(decoded.includes('-WindowStyle Hidden'), 'Debe ocultar la consola PowerShell wrapper');
        assert.ok(decoded.includes('-ProgressFile'), 'Debe propagar -ProgressFile para progreso JSON en Electron');
        assert.ok(decoded.includes('-NoGui'), 'Debe propagar -NoGui en modo instalador integrado HTML');

        // En Linux CI no existe powershell.exe: las aserciones de generación/codificación UTF-16LE ya validaron el contrato;
        // la ejecución real del stub PowerShell se corre en Windows local y en el job windows-latest de CI.
        if (process.platform !== 'win32') {
            return;
        }

        // Reemplazar -Verb RunAs únicamente en la prueba automatizada para no disparar UAC interactivo en CI
        const testScript = decoded.replace('-Verb RunAs ', '');
        const testEncoded = Buffer.from(testScript, 'utf16le').toString('base64');

        const run = spawnSync(
            'powershell.exe',
            ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', testEncoded],
            { encoding: 'utf8', timeout: 20000 }
        );

        assert.equal(run.status, 0, `ExitCode inesperado (${run.status}): ${run.stderr || run.stdout}`);
        assert.equal(fs.existsSync(markerPath), true, 'El script en ruta con espacios debe haberse ejecutado realmente');
        const actual = fs.readFileSync(markerPath, 'utf8').replace(/^\uFEFF/, '').trim();
        assert.equal(actual, `OK|STA|${scriptsDir}|${userDataMock}|${progressMock}|True`);
    } finally {
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});

test('launchPostgresHiddenUnprivileged arranca postgres.exe con CreateRestrictedToken sin abrir cmd.exe', async () => {
    const pgBin = 'C:\\Program Files\\PostgreSQL\\16\\bin';
    const pgExe = path.join(pgBin, 'postgres.exe');
    const initdbExe = path.join(pgBin, 'initdb.exe');
    const pgCtlExe = path.join(pgBin, 'pg_ctl.exe');
    if (!fs.existsSync(pgExe) || !fs.existsSync(initdbExe)) {
        return; // Omitir solo si no hay PostgreSQL 16 local en CI Linux
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'isaac-pg-unpriv-'));
    const dataDir = path.join(tmpRoot, 'data');
    const pwFile = path.join(tmpRoot, 'pw.tmp');
    const testPort = 55436;
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(pwFile, 'UnitTestPass123!', 'utf8');

    try {
        const initRes = spawnSync(initdbExe, ['-D', dataDir, '-U', 'postgres', `--pwfile=${pwFile}`, '-E', 'UTF8', '--locale=C', '-A', 'scram-sha-256'], {
            windowsHide: true,
            encoding: 'utf8',
            timeout: 30000
        });
        assert.equal(initRes.status, 0, `initdb falló: ${initRes.stderr}`);
        fs.appendFileSync(path.join(dataDir, 'postgresql.conf'), `\nport = ${testPort}\nlisten_addresses = '127.0.0.1'\nlogging_collector = on\nlog_directory = 'log'\n`, 'utf8');

        const launchRes = await launchPostgresHiddenUnprivileged(pgExe, dataDir);
        assert.equal(launchRes.ok, true, `launchPostgresHiddenUnprivileged falló: ${launchRes.detail}`);
        assert.ok(launchRes.detail.startsWith('RESTRICTED:'), `Debe iniciar vía CreateRestrictedToken + CreateProcessAsUserW, obtuvo: ${launchRes.detail}`);
        assert.ok(launchRes.detail.includes('DACL=True'), `Debe actualizar TokenDefaultDacl (AddUserToTokenDacl), obtuvo: ${launchRes.detail}`);

        let open = false;
        for (let i = 0; i < 20; i++) {
            open = await isPortOpen('127.0.0.1', testPort, 400);
            if (open) break;
            await new Promise((r) => setTimeout(r, 300));
        }
        assert.equal(open, true, `PostgreSQL no abrió el puerto ${testPort}`);
    } finally {
        try {
            spawnSync(pgCtlExe, ['stop', '-D', dataDir, '-m', 'fast', '-w', '-t', '10'], { windowsHide: true, timeout: 15000 });
        } catch (_) {}
        await new Promise((r) => setTimeout(r, 400));
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});
