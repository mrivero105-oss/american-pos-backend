import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildEncodedPowerShellLaunchCommand } = require('../utils/postgresLauncher');

test('postgresLauncher ejecuta instalar_postgresql.ps1 en rutas con espacios usando -EncodedCommand y -STA sin ParserError', () => {
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'Isaac POS Test '));
    const scriptsDir = path.join(baseDir, 'resources', 'scripts');
    fs.mkdirSync(scriptsDir, { recursive: true });

    const stubPath = path.join(scriptsDir, 'instalar_postgresql.ps1');
    const markerPath = path.join(baseDir, 'ok.txt');

    try {
        const stubContent = [
            'param([string]$SourceDir = "")',
            '$apt = [System.Threading.Thread]::CurrentThread.GetApartmentState()',
            `Set-Content -Path '${markerPath.replace(/'/g, "''")}' -Value "OK|$apt|$SourceDir" -Encoding UTF8`,
            'exit 0'
        ].join('\r\n');
        fs.writeFileSync(stubPath, stubContent, 'utf8');

        const encoded = buildEncodedPowerShellLaunchCommand(stubPath, { sourceDir: scriptsDir });
        const decoded = Buffer.from(encoded, 'base64').toString('utf16le');

        assert.ok(decoded.includes('-STA'), 'Debe incluir -STA para renderizar la UI WPF en Sandbox y Admin');
        assert.ok(decoded.includes('-Verb RunAs'), 'Debe elevar con RunAs cuando no es administrador');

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
        assert.equal(actual, `OK|STA|${scriptsDir}`);
    } finally {
        fs.rmSync(baseDir, { recursive: true, force: true });
    }
});
