# ==============================================================================
# ISAAC POS - Compilador de Instalador Especial para Windows 7, 8 y 8.1
# ==============================================================================
# NOTA DE CICLO DE VIDA: Edicion Legacy (best-effort / deprecated) basada en
# Electron 22.3.27 (Chromium 108 EOL). Para Windows 10/11 utilice siempre la
# edicion Modern (Electron 45 + 7/7 Fuses).
# Genera:
#   dist_installers\3_IsaacPOS_Windows7_8_8.1_Setup.exe
#
# Motor: Electron 22.3.27 (Chromium 108 + Node.js 16.17.1 embebidos)
# Base de datos: PostgreSQL 16 (Servidor Local o modo Caja Terminal LAN)
# ==============================================================================

$ErrorActionPreference = "Stop"

$rootDir = if ($PSScriptRoot) { $PSScriptRoot } else { "C:\AndroidStudioProjects\American POS PC" }
$backendDir = "$rootDir\american-pos-backend"
$distDir = "$rootDir\dist_installers"
$installerName = "3_IsaacPOS_Windows7_8_8.1_Setup.exe"

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "   ISAAC POS - Compilador Windows 7 / 8 / 8.1 (Legacy)   " -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

# 1. Asegurar directorio de destino
if (!(Test-Path $distDir)) {
    New-Item -ItemType Directory -Path $distDir -Force | Out-Null
}

# 2. Limpiar instaladores previos en dist_final_installer
Write-Host "`n[1/3] Limpiando artefactos previos de electron-builder..." -ForegroundColor Yellow
if (Test-Path "$backendDir\dist_final_installer") {
    Remove-Item "$backendDir\dist_final_installer\*.exe" -Force -ErrorAction SilentlyContinue
    Remove-Item "$backendDir\dist_final_installer\*.blockmap" -Force -ErrorAction SilentlyContinue
}

# 2.5 Preparar runtime App-Local oficial de Microsoft Visual C++ (3 DLLs firmadas) + manifiesto SHA-256 para PostgreSQL
$vcStageDir = "$backendDir\scripts\vcruntime"
if (!(Test-Path $vcStageDir)) {
    New-Item -ItemType Directory -Path $vcStageDir -Force | Out-Null
}
$vcManifest = [ordered]@{}
foreach ($dllName in @("vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll")) {
    $sysDll = Join-Path "C:\Windows\System32" $dllName
    if (Test-Path $sysDll) {
        $dllSig = Get-AuthenticodeSignature -FilePath $sysDll -ErrorAction SilentlyContinue
        if ($dllSig -and $dllSig.Status -eq "Valid" -and ($dllSig.SignerCertificate.Subject -match "Microsoft")) {
            $dstDll = Join-Path $vcStageDir $dllName
            Copy-Item -Path $sysDll -Destination $dstDll -Force
            $vcManifest[$dllName] = (Get-FileHash -Path $dstDll -Algorithm SHA256).Hash.ToUpperInvariant()
        }
    }
}
if ($vcManifest.Count -eq 3) {
    $utf8NoBomBuild = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText((Join-Path $vcStageDir "manifest.sha256.json"), ($vcManifest | ConvertTo-Json), $utf8NoBomBuild)
}

# 3. Parchear temporalmente CSS Tailwind v4 (color-mix -> rgba) para Chromium 108 (Win 7/8) y compilar NSIS
Write-Host "`n[2/3] Aplicando parche CSS Chromium 108 y compilando instalador NSIS (Electron 22.3.27)..." -ForegroundColor Yellow
$publicAssetsDir = "$backendDir\public\assets"
$cssPatchScript = "$rootDir\american-pos-frontend\scripts\patch_legacy_css_win7.cjs"
$cssBackupDir = Join-Path $env:TEMP ("isaac_legacy_css_bak_" + [guid]::NewGuid().ToString("N"))
$cssPatched = $false

Push-Location $backendDir
try {
    if ((Test-Path $publicAssetsDir) -and (Test-Path $cssPatchScript)) {
        New-Item -ItemType Directory -Path $cssBackupDir -Force | Out-Null
        Get-ChildItem -Path $publicAssetsDir -Filter "*.css" -File | ForEach-Object {
            Copy-Item -Path $_.FullName -Destination (Join-Path $cssBackupDir $_.Name) -Force
        }
        & node $cssPatchScript $publicAssetsDir
        if ($LASTEXITCODE -ne 0) {
            Write-Error "Fallo el post-procesador CSS Legacy para Chromium 108."
            exit 1
        }
        $cssPatched = $true
    }

    cmd.exe /c "npx electron-builder --config electron-builder.legacy.json --win nsis"
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Fallo durante la compilacion legacy con electron-builder (exit $LASTEXITCODE)."
        exit 1
    }
} finally {
    if ($cssPatched -and (Test-Path $cssBackupDir)) {
        Get-ChildItem -Path $cssBackupDir -Filter "*.css" -File | ForEach-Object {
            Copy-Item -Path $_.FullName -Destination (Join-Path $publicAssetsDir $_.Name) -Force
        }
        Remove-Item -Path $cssBackupDir -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host "CSS original de public/assets restaurado intacto tras empaquetado Legacy." -ForegroundColor DarkGray
    }
    Pop-Location
}

# 4. Distribuir unicamente hacia dist_installers y validar firma Authenticode si aplica
Write-Host "`n[3/3] Distribuyendo archivo instalador final en dist_installers..." -ForegroundColor Yellow
$builtInstaller = "$backendDir\dist_final_installer\$installerName"
if (Test-Path $builtInstaller) {
    $targetExe = "$distDir\$installerName"
    Copy-Item $builtInstaller $targetExe -Force
    Copy-Item "$backendDir\scripts\instalar_postgresql.ps1" "$distDir\instalar_postgresql.ps1" -Force -ErrorAction SilentlyContinue

    # Firmar manifiesto legacy.yml con RSA-2048 si existe (para auto-updates gratuitos verificados en GitHub Releases)
    $builtYml = "$backendDir\dist_final_installer\legacy.yml"
    if (Test-Path $builtYml) {
        $targetYml = "$distDir\legacy.yml"
        Copy-Item $builtYml $targetYml -Force
        & node "$backendDir\scripts\sign_desktop_release.cjs" "$targetYml" "$targetExe"
        if ($LASTEXITCODE -ne 0) {
            if ($env:REQUIRE_RSA_UPDATE_SIGNATURE -eq "false") {
                Write-Warning "legacy.yml NO fue firmado con RSA-2048 (exit $LASTEXITCODE)."
            } else {
                Write-Error "Fallo la firma RSA-2048 de legacy.yml (exit $LASTEXITCODE). Define REQUIRE_RSA_UPDATE_SIGNATURE=false solo para compilaciones de prueba local."
                exit 1
            }
        }
    }

    $sig = Get-AuthenticodeSignature -FilePath $targetExe -ErrorAction SilentlyContinue
    if ($env:REQUIRE_AUTHENTICODE_SIGNATURE -eq "true" -and (-not $sig -or $sig.Status -ne "Valid")) {
        Write-Error "REQUIRE_AUTHENTICODE_SIGNATURE=true: el instalador $targetExe no posee firma Authenticode valida ($($sig.Status)). Configure CSC_LINK o Azure Trusted Signing."
        exit 1
    }

    $sizeMb = [math]::Round((Get-Item $targetExe).Length / 1MB, 2)
    $sigLabel = if ($sig -and $sig.Status -eq "Valid") { "FIRMADA ($($sig.SignerCertificate.Subject))" } else { "Sin firma Authenticode local (configure CSC_LINK / Trusted Signing en release)" }
    Write-Host "`n==========================================================" -ForegroundColor Green
    Write-Host "   COMPILACION EXITOSA PARA WINDOWS 7 / 8 / 8.1           " -ForegroundColor Green
    Write-Host "==========================================================" -ForegroundColor Green
    Write-Host "Archivo generado : $installerName" -ForegroundColor White
    Write-Host "Tamano           : $sizeMb MB" -ForegroundColor White
    Write-Host "Ubicacion        : $targetExe" -ForegroundColor White
    Write-Host "Firma Digital    : $sigLabel" -ForegroundColor White
    Write-Host "Compatibilidad   : Windows 7 SP1 (x64), Windows 8 (x64), Windows 8.1 (x64)" -ForegroundColor White
    Write-Host "==========================================================`n" -ForegroundColor Green
} else {
    Write-Error "No se encontro el instalador generado en: $builtInstaller"
    exit 1
}
