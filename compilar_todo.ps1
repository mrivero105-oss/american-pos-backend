# ==============================================================================
# ISAAC POS - PIPELINE MAESTRO CONSOLIDADO DE INSTALADORES OFICIALES (2 EDICIONES)
# ==============================================================================
# Genera únicamente las 2 ediciones oficiales unificadas (Servidor Principal + Caja LAN):
#   1) dist_installers\4_IsaacPOS_Windows10_11_Modern_Setup.exe  (Windows 10/11 - Electron 45 + 7/7 Fuses)
#   2) dist_installers\3_IsaacPOS_Windows7_8_8.1_Setup.exe       (Windows 7/8/8.1 - Electron 22 Legacy)
# ==============================================================================
param(
    [switch]$SkipFrontend,
    [switch]$ModernOnly,
    [switch]$IncludeLegacy
)

$ErrorActionPreference = "Stop"

$rootDir = if ($PSScriptRoot) { $PSScriptRoot } else { "C:\AndroidStudioProjects\American POS PC" }
$frontendDir = "$rootDir\american-pos-frontend"
$distDir = "$rootDir\dist_installers"

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "   ISAAC POS - PIPELINE UNIFICADO (MODERNO + LEGACY)     " -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

# 1. Compilar Frontend (React + Vite) y sincronizar al backend
if (-not $SkipFrontend) {
    Write-Host "`n>>> [1/3] Compilando Frontend (React/Vite)..." -ForegroundColor Yellow
    Push-Location $frontendDir
    try {
        npm.cmd run build
        if ($LASTEXITCODE -ne 0) { throw "npm run build fallo con codigo $LASTEXITCODE" }
        Write-Host "OK: Frontend compilado y sincronizado a backend/public." -ForegroundColor Green
    } finally {
        Pop-Location
    }
}

# 2. Compilar Instalador Moderno Unificado (Windows 10 / 11 - Electron 45 + Fuses)
Write-Host "`n>>> [2/3] Generando Instalador Unificado Windows 10 / 11 (Moderno)..." -ForegroundColor Yellow
& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$rootDir\compilar_instalador_moderno_win10_11.ps1"
if ($LASTEXITCODE -ne 0) { throw "compilar_instalador_moderno_win10_11 fallo con codigo $LASTEXITCODE" }

# 3. Instalador Legacy (Windows 7 / 8 / 8.1 - Electron 22)
# Por defecto NO se compila desde master porque la rama Legacy esta congelada en `legacy/win7-8-frozen` (63503af).
# Pase -IncludeLegacy explicitamente solo desde dicha rama compatible con Node 16 / Chromium 108.
if ($IncludeLegacy -and -not $ModernOnly) {
    Write-Host "`n>>> [3/3] Generando Instalador Unificado Windows 7 / 8 / 8.1 (Legacy)..." -ForegroundColor Yellow
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$rootDir\compilar_instalador_win7_8.ps1"
    if ($LASTEXITCODE -ne 0) { throw "compilar_instalador_win7_8 fallo con codigo $LASTEXITCODE" }
} elseif (-not $ModernOnly) {
    Write-Host "`n>>> [3/3] Legacy Win 7/8/8.1 omitido en master (rama congelada: legacy/win7-8-frozen @ 63503af). Use -IncludeLegacy solo desde esa rama." -ForegroundColor DarkYellow
}

Write-Host "`n==========================================================" -ForegroundColor Green
Write-Host "   INSTALADORES OFICIALES GENERADOS EXITOSAMENTE         " -ForegroundColor Green
Write-Host "==========================================================" -ForegroundColor Green
$releaseFiles = Get-ChildItem -Path $distDir -File | Where-Object {
    $_.Name -in @(
        "4_IsaacPOS_Windows10_11_Modern_Setup.exe",
        "3_IsaacPOS_Windows7_8_8.1_Setup.exe",
        "Isaac-POS-Mobile.apk",
        "Isaac-POS-Mobile.aab",
        "modern.yml",
        "legacy.yml",
        "instalar_postgresql.ps1"
    )
} | Sort-Object Name

$checksumLines = foreach ($f in $releaseFiles) {
    $hash = (Get-FileHash -Path $f.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $($f.Name)"
}
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllLines((Join-Path $distDir "SHA256SUMS.txt"), $checksumLines, $utf8NoBom)
Write-Host "Manifiesto de integridad generado: $distDir\SHA256SUMS.txt" -ForegroundColor Cyan

$releaseFiles | Select-Object Name, @{N='SizeMB';E={[math]::Round($_.Length/1MB,2)}}, LastWriteTime | Format-Table -AutoSize
