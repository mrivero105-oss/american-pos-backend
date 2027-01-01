# ==============================================================================
# ISAAC POS - Compilador de Instalador Moderno para Windows 10 y 11
# ==============================================================================
# Genera:
#   dist_installers\4_IsaacPOS_Windows10_11_Modern_Setup.exe
#   4_IsaacPOS_Windows10_11_Modern_Setup.exe (en la raíz del proyecto)
#
# Motor: Electron 45.4.1 (Chromium 156 + Node.js 24.22 embebidos + Electron Fuses)
# Características: Aceleración por hardware completa, DirectWrite, ASAR Integrity y máxima seguridad
# ==============================================================================

$ErrorActionPreference = "Stop"

$rootDir = if ($PSScriptRoot) { $PSScriptRoot } else { "C:\AndroidStudioProjects\American POS PC" }
$backendDir = "$rootDir\american-pos-backend"
$distDir = "$rootDir\dist_installers"
$installerName = "4_IsaacPOS_Windows10_11_Modern_Setup.exe"

Write-Host "==========================================================" -ForegroundColor Cyan
Write-Host "   ISAAC POS - Compilador Moderno (Windows 10 / 11)      " -ForegroundColor Cyan
Write-Host "   Motor: Electron 45.4.1 (Chromium 156 + Node 24.22)    " -ForegroundColor Cyan
Write-Host "==========================================================" -ForegroundColor Cyan

# 1. Asegurar directorio de destino
if (!(Test-Path $distDir)) {
    New-Item -ItemType Directory -Path $distDir -Force | Out-Null
}

# 2. Limpiar artefactos previos en dist_modern
Write-Host "`n[1/3] Limpiando artefactos previos de dist_modern..." -ForegroundColor Yellow
if (Test-Path "$backendDir\dist_modern") {
    Remove-Item "$backendDir\dist_modern\*.exe" -Force -ErrorAction SilentlyContinue
    Remove-Item "$backendDir\dist_modern\*.blockmap" -Force -ErrorAction SilentlyContinue
}

# 2.5 Preparar runtime App-Local oficial de Microsoft Visual C++ (3 DLLs firmadas, ~851 KB) + manifiesto SHA-256 para PostgreSQL 16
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

# 3. Compilar instalador NSIS con electron-builder apuntando a configuración moderna
Write-Host "`n[2/3] Compilando instalador NSIS con motor Electron 45.4.1 + Electron Fuses..." -ForegroundColor Yellow
Push-Location $backendDir
try {
    cmd.exe /c "npx electron-builder --config electron-builder.modern.json"
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Fallo durante la compilacion moderna con electron-builder (exit $LASTEXITCODE)."
        exit 1
    }
} finally {
    Pop-Location
}

# 4. Distribuir unicamente hacia dist_installers y validar firma Authenticode si aplica
Write-Host "`n[3/3] Distribuyendo archivo instalador final en dist_installers..." -ForegroundColor Yellow
$builtInstaller = "$backendDir\dist_modern\$installerName"
if (Test-Path $builtInstaller) {
    $targetExe = "$distDir\$installerName"
    Copy-Item $builtInstaller $targetExe -Force
    Copy-Item "$backendDir\scripts\instalar_postgresql.ps1" "$distDir\instalar_postgresql.ps1" -Force -ErrorAction SilentlyContinue

    # Firmar manifiesto modern.yml con RSA-2048 si existe (para auto-updates gratuitos verificados en GitHub Releases)
    $builtYml = "$backendDir\dist_modern\modern.yml"
    if (Test-Path $builtYml) {
        $targetYml = "$distDir\modern.yml"
        Copy-Item $builtYml $targetYml -Force
        & node "$backendDir\scripts\sign_desktop_release.cjs" "$targetYml" "$targetExe"
        if ($LASTEXITCODE -ne 0) {
            if ($env:REQUIRE_RSA_UPDATE_SIGNATURE -eq "false") {
                Write-Warning "modern.yml NO fue firmado con RSA-2048 (exit $LASTEXITCODE)."
            } else {
                Write-Error "Fallo la firma RSA-2048 de modern.yml (exit $LASTEXITCODE). Define REQUIRE_RSA_UPDATE_SIGNATURE=false solo para compilaciones de prueba local."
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
    Write-Host "   COMPILACION EXITOSA PARA WINDOWS 10 Y 11 (MODERNO)    " -ForegroundColor Green
    Write-Host "==========================================================" -ForegroundColor Green
    Write-Host "Archivo generado : $installerName" -ForegroundColor White
    Write-Host "Tamano           : $sizeMb MB" -ForegroundColor White
    Write-Host "Ubicacion        : $targetExe" -ForegroundColor White
    Write-Host "Firma Digital    : $sigLabel" -ForegroundColor White
    Write-Host "Compatibilidad   : Windows 10 (x64), Windows 11 (x64)" -ForegroundColor White
    Write-Host "Motor Embebido   : Electron 45.4.1 (Chromium 156 / Node 24.22 + Fuses)" -ForegroundColor White
    Write-Host "==========================================================`n" -ForegroundColor Green
} else {
    Write-Error "No se encontro el instalador generado en: $builtInstaller"
    exit 1
}
