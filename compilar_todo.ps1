# ==============================================================================
# ISAAC POS - PIPELINE MAESTRO DE COMPILACION Y GENERACION DE INSTALADORES
# ==============================================================================
$ErrorActionPreference = "Stop"

$rootDir = if ($PSScriptRoot) { $PSScriptRoot } else { "C:\AndroidStudioProjects\American POS PC" }
$frontendDir = "$rootDir\american-pos-frontend"
$backendDir = "$rootDir\american-pos-backend"
$distDir = "$rootDir\dist_installers"

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "   ISAAC POS - PIPELINE COMPLETO DE INSTALADORES         " -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

# 1. Compilar Frontend (React + Vite)
Write-Host "`n>>> [1/5] Compilando Frontend (React/Vite)..." -ForegroundColor Yellow
Push-Location $frontendDir
try {
    npm.cmd run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build fallo con codigo $LASTEXITCODE" }
    Write-Host "OK: Frontend compilado y sincronizado a backend/public." -ForegroundColor Green
} finally {
    Pop-Location
}

# 2. Compilar Instaladores Principales (Servidor, Terminal, Ultra) con motor Moderno (Electron 45)
Write-Host "`n>>> [2/5] Generando Instaladores Principales (Servidor, Terminal, Ultra)..." -ForegroundColor Yellow
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$rootDir\build_ultra\compilar_ambos_instaladores.ps1" -Engine modern
if ($LASTEXITCODE -ne 0) { throw "compilar_ambos_instaladores fallo con codigo $LASTEXITCODE" }

# 3. Compilar Instalador Legacy (Windows 7 / 8 / 8.1)
Write-Host "`n>>> [3/5] Generando Instalador Windows 7 / 8 / 8.1 (Legacy)..." -ForegroundColor Yellow
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$rootDir\compilar_instalador_win7_8.ps1"
if ($LASTEXITCODE -ne 0) { throw "compilar_instalador_win7_8 fallo con codigo $LASTEXITCODE" }

# 4. Compilar Instalador Moderno (Windows 10 / 11 - Electron 45)
Write-Host "`n>>> [4/5] Generando Instalador Windows 10 / 11 (Moderno - Electron 45)..." -ForegroundColor Yellow
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$rootDir\compilar_instalador_moderno_win10_11.ps1"
if ($LASTEXITCODE -ne 0) { throw "compilar_instalador_moderno_win10_11 fallo con codigo $LASTEXITCODE" }

# 5. Sincronizar paquete Electron + app.asar integro hacia instalacion local (compatible con EmbeddedAsarIntegrityValidation)
Write-Host "`n>>> [5/5] Sincronizando paquete Electron a instalacion local..." -ForegroundColor Yellow
$localRootDir = "$env:LOCALAPPDATA\Programs\Isaac POS Ultra"
$localInstallDir = "$localRootDir\resources"
$sourceAppFiles = "$rootDir\build_ultra\app_files"
if (Test-Path $localInstallDir) {
    $runningLocal = Get-Process -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -and $_.Path.StartsWith($localRootDir, [System.StringComparison]::OrdinalIgnoreCase)
    }
    if ($runningLocal) {
        Write-Warning "Isaac POS Ultra esta en ejecucion en $localRootDir. Cierra la app y ejecuta el instalador para actualizar sin corromper la integridad ASAR."
    } else {
        Get-ChildItem -Path $sourceAppFiles -Filter "*.exe" -File | ForEach-Object {
            Copy-Item $_.FullName (Join-Path $localRootDir $_.Name) -Force
        }
        Copy-Item "$sourceAppFiles\resources\app.asar" "$localInstallDir\app.asar" -Force
        if (Test-Path "$sourceAppFiles\resources\app.asar.unpacked") {
            if (Test-Path "$localInstallDir\app.asar.unpacked") {
                Remove-Item "$localInstallDir\app.asar.unpacked" -Recurse -Force
            }
            Copy-Item "$sourceAppFiles\resources\app.asar.unpacked" "$localInstallDir\app.asar.unpacked" -Recurse -Force
        }
        Write-Host "OK: Ejecutable y app.asar sincronizados integramente en $localRootDir." -ForegroundColor Green
    }
}

Write-Host "`n==========================================================" -ForegroundColor Green
Write-Host "   TODOS LOS INSTALADORES GENERADOS EXITOSAMENTE         " -ForegroundColor Green
Write-Host "==========================================================" -ForegroundColor Green
Get-ChildItem -Path $distDir -Filter "*Setup.exe" | Format-Table Name, Length, LastWriteTime
