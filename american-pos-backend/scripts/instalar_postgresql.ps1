param(
    [string]$SourceDir = "",
    [string]$DbPassword = "",
    [string]$ExpectedSha256 = "",
    [string]$UserDataDir = "",
    [string]$ProgressFile = "",
    [switch]$LocalhostOnly,
    [switch]$NoGui
)

# ==============================================================================
# ISAAC POS - INSTALADOR PROFESIONAL DE MOTOR DE DATOS (POSTGRESQL 16 & PGADMIN 4)
# ==============================================================================

# 1. Configurar codificación UTF-8 estricta para evitar caracteres corruptos
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

$script:InstallLogPath = Join-Path $env:TEMP "isaac_pg_install.log"
function Write-InstallLog {
    param([string]$Text)
    try {
        $ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
        Add-Content -Path $script:InstallLogPath -Value "[$ts] $Text" -Encoding UTF8 -ErrorAction SilentlyContinue
    } catch {}
}
Write-InstallLog "=== Inicio instalar_postgresql.ps1 (User=$env:USERNAME, Admin=$(([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)), SourceDir=$SourceDir) ==="

# 2. Requerir elevación de Administrador (con -Wait para que el instalador NSIS espere la finalización real)
if (-NOT ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole] "Administrator")) {
    if (-not [string]::IsNullOrWhiteSpace($DbPassword)) {
        $env:ISAAC_PG_BOOTSTRAP_PWD = $DbPassword
    }
    $resolvedUserDataForElev = if (-not [string]::IsNullOrWhiteSpace($UserDataDir)) { $UserDataDir } else { Join-Path $env:APPDATA "isaac-pos" }
    $argList = "-STA -NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`""
    if ($SourceDir) { $argList += " -SourceDir `"$SourceDir`"" }
    if ($resolvedUserDataForElev) { $argList += " -UserDataDir `"$resolvedUserDataForElev`"" }
    if ($ProgressFile) { $argList += " -ProgressFile `"$ProgressFile`"" }
    if ($LocalhostOnly) { $argList += " -LocalhostOnly" }
    if ($NoGui) { $argList += " -NoGui" }
    try {
        $pElev = Start-Process powershell.exe -ArgumentList $argList -Verb RunAs -WindowStyle Hidden -Wait -PassThru
        exit $(if ($pElev) { $pElev.ExitCode } else { 1 })
    } catch {
        Write-InstallLog "Elevacion UAC cancelada o fallida: $($_.Exception.Message)"
        exit 1
    }
}

# 2.1 Mutex global para impedir que dos instancias instalen PostgreSQL en paralelo (colisión de descarga / MSI 1618)
$script:PgInstallMutex = $null
$script:HasPgMutex = $false
try {
    $createdNew = $false
    $script:PgInstallMutex = New-Object System.Threading.Mutex($false, "Global\IsaacPOS_PostgreSQL16_InstallLock", [ref]$createdNew)
    $script:HasPgMutex = $script:PgInstallMutex.WaitOne(1000)
    if (-not $script:HasPgMutex) {
        Write-InstallLog "Otra instancia de instalar_postgresql.ps1 ya está en ejecución; esperando finalización..."
        $waitStart = Get-Date
        while (-not $script:HasPgMutex -and ((Get-Date) - $waitStart).TotalSeconds -lt 420) {
            Start-Sleep -Milliseconds 500
            try { $script:HasPgMutex = $script:PgInstallMutex.WaitOne(500) } catch [System.Threading.AbandonedMutexException] { $script:HasPgMutex = $true }
        }
        Write-InstallLog "Espera de mutex finalizada (adquirido=$script:HasPgMutex)."
    }
} catch [System.Threading.AbandonedMutexException] {
    $script:HasPgMutex = $true
} catch {
    Write-InstallLog "Aviso inicializando mutex global: $($_.Exception.Message)"
}

if ([string]::IsNullOrWhiteSpace($DbPassword) -and -not [string]::IsNullOrWhiteSpace($env:ISAAC_PG_BOOTSTRAP_PWD)) {
    $DbPassword = $env:ISAAC_PG_BOOTSTRAP_PWD
}
Remove-Item Env:\ISAAC_PG_BOOTSTRAP_PWD -ErrorAction SilentlyContinue

# 3. Detectar si podemos mostrar interfaz gráfica moderna (WPF)
$useWpf = (-not $NoGui) -and ([System.Environment]::UserInteractive)

# Variables de la UI
$window = $null
$iconStep1 = $null; $descStep1 = $null; $statusStep1 = $null
$iconStep2 = $null; $descStep2 = $null; $statusStep2 = $null
$iconStep3 = $null; $descStep3 = $null; $statusStep3 = $null
$iconStep4 = $null; $descStep4 = $null; $statusStep4 = $null
$lblDetail = $null; $lblPercent = $null; $progressBar = $null

if ($useWpf) {
    try {
        Add-Type -AssemblyName PresentationFramework -ErrorAction Stop
        Add-Type -AssemblyName PresentationCore -ErrorAction Stop
        Add-Type -AssemblyName WindowsBase -ErrorAction Stop

        $xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="Isaac POS - Configuración de Servidor de Base de Datos"
        Height="500" Width="620"
        Topmost="False"
        WindowStartupLocation="CenterScreen"
        WindowStyle="SingleBorderWindow"
        ResizeMode="NoResize"
        Background="#0F172A"
        Foreground="#F8FAFC"
        FontFamily="Segoe UI, Segoe UI Semibold">
    <Window.Resources>
        <Style TargetType="TextBlock">
            <Setter Property="Foreground" Value="#F8FAFC"/>
        </Style>
    </Window.Resources>
    <Grid Margin="26">
        <Grid.RowDefinitions>
            <RowDefinition Height="Auto"/>
            <RowDefinition Height="*"/>
            <RowDefinition Height="Auto"/>
        </Grid.RowDefinitions>

        <!-- Header -->
        <Grid Grid.Row="0" Margin="0,0,0,22">
            <Grid.ColumnDefinitions>
                <ColumnDefinition Width="Auto"/>
                <ColumnDefinition Width="*"/>
            </Grid.ColumnDefinitions>
            <Border Grid.Column="0" Width="50" Height="50" CornerRadius="14" Background="#10B981" Margin="0,0,16,0">
                <TextBlock Text="⚡" FontSize="26" HorizontalAlignment="Center" VerticalAlignment="Center"/>
            </Border>
            <StackPanel Grid.Column="1" VerticalAlignment="Center">
                <StackPanel Orientation="Horizontal">
                    <TextBlock Text="ISAAC POS" FontSize="19" FontWeight="Bold" Foreground="#FFFFFF" Margin="0,0,10,0"/>
                    <Border Background="#064E3B" BorderBrush="#059669" BorderThickness="1" CornerRadius="6" Padding="7,2">
                        <TextBlock Text="INSTALACIÓN AUTOMATIZADA" FontSize="9.5" FontWeight="Bold" Foreground="#34D399"/>
                    </Border>
                </StackPanel>
                <TextBlock Text="Configuración rápida del Servidor PostgreSQL 16 (Motor + Herramientas CLI)" FontSize="11.5" Foreground="#94A3B8" Margin="0,4,0,0"/>
            </StackPanel>
        </Grid>

        <!-- Checklist Cards -->
        <Border Grid.Row="1" Background="#1E293B" BorderBrush="#334155" BorderThickness="1" CornerRadius="16" Padding="18" Margin="0,0,0,22">
            <StackPanel VerticalAlignment="Center">
                <!-- Step 1 -->
                <Grid Margin="0,0,0,14">
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="34"/>
                        <ColumnDefinition Width="*"/>
                        <ColumnDefinition Width="Auto"/>
                    </Grid.ColumnDefinitions>
                    <TextBlock Name="IconStep1" Grid.Column="0" Text="⏳" FontSize="16" VerticalAlignment="Center"/>
                    <StackPanel Grid.Column="1" VerticalAlignment="Center">
                        <TextBlock Text="1. Librerías de Sistema C++" FontSize="13" FontWeight="SemiBold"/>
                        <TextBlock Name="DescStep1" Text="Microsoft Visual C++ 2015-2022 Redistributable (x64)" FontSize="11" Foreground="#94A3B8"/>
                    </StackPanel>
                    <TextBlock Name="StatusStep1" Grid.Column="2" Text="Pendiente" FontSize="11" FontWeight="Bold" Foreground="#64748B" VerticalAlignment="Center"/>
                </Grid>

                <Separator Background="#334155" Margin="0,0,0,14"/>

                <!-- Step 2 -->
                <Grid Margin="0,0,0,14">
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="34"/>
                        <ColumnDefinition Width="*"/>
                        <ColumnDefinition Width="Auto"/>
                    </Grid.ColumnDefinitions>
                    <TextBlock Name="IconStep2" Grid.Column="0" Text="⏳" FontSize="16" VerticalAlignment="Center"/>
                    <StackPanel Grid.Column="1" VerticalAlignment="Center">
                        <TextBlock Text="2. Motor PostgreSQL 16 (Optimizado)" FontSize="13" FontWeight="SemiBold"/>
                        <TextBlock Name="DescStep2" Text="Motor de datos y herramientas CLI (sin pgAdmin para instalación rápida)" FontSize="11" Foreground="#94A3B8"/>
                    </StackPanel>
                    <TextBlock Name="StatusStep2" Grid.Column="2" Text="Pendiente" FontSize="11" FontWeight="Bold" Foreground="#64748B" VerticalAlignment="Center"/>
                </Grid>

                <Separator Background="#334155" Margin="0,0,0,14"/>

                <!-- Step 3 -->
                <Grid Margin="0,0,0,14">
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="34"/>
                        <ColumnDefinition Width="*"/>
                        <ColumnDefinition Width="Auto"/>
                    </Grid.ColumnDefinitions>
                    <TextBlock Name="IconStep3" Grid.Column="0" Text="⏳" FontSize="16" VerticalAlignment="Center"/>
                    <StackPanel Grid.Column="1" VerticalAlignment="Center">
                        <TextBlock Text="3. Servicio de Windows (Alta Disponibilidad)" FontSize="13" FontWeight="SemiBold"/>
                        <TextBlock Name="DescStep3" Text="Configuración en modo automático y puerto de red 5432" FontSize="11" Foreground="#94A3B8"/>
                    </StackPanel>
                    <TextBlock Name="StatusStep3" Grid.Column="2" Text="Pendiente" FontSize="11" FontWeight="Bold" Foreground="#64748B" VerticalAlignment="Center"/>
                </Grid>

                <Separator Background="#334155" Margin="0,0,0,14"/>

                <!-- Step 4 -->
                <Grid>
                    <Grid.ColumnDefinitions>
                        <ColumnDefinition Width="34"/>
                        <ColumnDefinition Width="*"/>
                        <ColumnDefinition Width="Auto"/>
                    </Grid.ColumnDefinitions>
                    <TextBlock Name="IconStep4" Grid.Column="0" Text="⏳" FontSize="16" VerticalAlignment="Center"/>
                    <StackPanel Grid.Column="1" VerticalAlignment="Center">
                        <TextBlock Text="4. Base de Datos Inicial ('americanpos')" FontSize="13" FontWeight="SemiBold"/>
                        <TextBlock Name="DescStep4" Text="Verificación de integridad y esquemas de producción" FontSize="11" Foreground="#94A3B8"/>
                    </StackPanel>
                    <TextBlock Name="StatusStep4" Grid.Column="2" Text="Pendiente" FontSize="11" FontWeight="Bold" Foreground="#64748B" VerticalAlignment="Center"/>
                </Grid>
            </StackPanel>
        </Border>

        <!-- Footer / Progress -->
        <StackPanel Grid.Row="2">
            <Grid Margin="0,0,0,9">
                <TextBlock Name="LblDetail" Text="Iniciando configuración del sistema..." FontSize="12" Foreground="#CBD5E1" FontWeight="Medium"/>
                <TextBlock Name="LblPercent" Text="0%" FontSize="12" Foreground="#34D399" FontWeight="Bold" HorizontalAlignment="Right"/>
            </Grid>
            <ProgressBar Name="MainProgressBar" Height="8" Minimum="0" Maximum="100" Value="0" Background="#334155" Foreground="#10B981" BorderThickness="0"/>
        </StackPanel>
    </Grid>
</Window>
"@

        $reader = [System.Xml.XmlReader]::Create([System.IO.StringReader]::new($xaml))
        $window = [System.Windows.Markup.XamlReader]::Load($reader)

        $iconStep1 = $window.FindName("IconStep1")
        $descStep1 = $window.FindName("DescStep1")
        $statusStep1 = $window.FindName("StatusStep1")

        $iconStep2 = $window.FindName("IconStep2")
        $descStep2 = $window.FindName("DescStep2")
        $statusStep2 = $window.FindName("StatusStep2")

        $iconStep3 = $window.FindName("IconStep3")
        $descStep3 = $window.FindName("DescStep3")
        $statusStep3 = $window.FindName("StatusStep3")

        $iconStep4 = $window.FindName("IconStep4")
        $descStep4 = $window.FindName("DescStep4")
        $statusStep4 = $window.FindName("StatusStep4")

        $lblDetail = $window.FindName("LblDetail")
        $lblPercent = $window.FindName("LblPercent")
        $progressBar = $window.FindName("MainProgressBar")

        $window.Show()
    } catch {
        $useWpf = $false
    }
}

function Invoke-WpfDoEvents {
    if ($useWpf -and $window) {
        try {
            $frame = New-Object System.Windows.Threading.DispatcherFrame
            $cb = [System.Windows.Threading.DispatcherOperationCallback]{ param($f) $f.Continue = $false; $null }
            [System.Windows.Threading.Dispatcher]::CurrentDispatcher.BeginInvoke(
                [System.Windows.Threading.DispatcherPriority]::Background,
                $cb,
                $frame
            ) | Out-Null
            [System.Windows.Threading.Dispatcher]::PushFrame($frame)
        } catch {
            try {
                [System.Windows.Threading.Dispatcher]::CurrentDispatcher.Invoke(
                    [System.Windows.Threading.DispatcherPriority]::Render,
                    [Action]{}
                )
            } catch {}
        }
    }
}

function Start-ResponsiveSleep {
    param([int]$Milliseconds = 500)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $Milliseconds) {
        Invoke-WpfDoEvents
        Start-Sleep -Milliseconds 50
    }
}

function Test-LocalTcpPortFast {
    param(
        [string]$HostName = "127.0.0.1",
        [int]$Port = 5432,
        [int]$TimeoutMs = 400
    )
    $client = $null
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect($HostName, $Port, $null, $null)
        $connected = $iar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)
        if ($connected -and $client.Connected) {
            try { $client.EndConnect($iar) } catch {}
            return $true
        }
        return $false
    } catch {
        return $false
    } finally {
        if ($client) { try { $client.Close() } catch {} }
    }
}

function Wait-ProcessResponsive {
    param(
        [System.Diagnostics.Process]$Process,
        [int]$TimeoutSeconds = 480,
        [scriptblock]$OnTick = $null,
        [scriptblock]$EarlyCompleteCheck = $null
    )
    if ($null -eq $Process) { return -1 }
    # Crítico en PowerShell 5.1: forzar apertura de Handle antes de que el proceso salga, o .ExitCode devuelve $null
    try { $null = $Process.Handle } catch {}
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $lastTickMs = -1000
    while (-not $Process.HasExited) {
        Invoke-WpfDoEvents
        $elapsedMs = $sw.ElapsedMilliseconds
        if ($OnTick -and ($elapsedMs - $lastTickMs) -ge 400) {
            $lastTickMs = $elapsedMs
            try { & $OnTick ([int]($elapsedMs / 1000)) } catch {}
        }
        if ($EarlyCompleteCheck -and ($elapsedMs -ge 4000)) {
            try {
                if (& $EarlyCompleteCheck ([int]($elapsedMs / 1000))) {
                    Write-InstallLog "Completado temprano confirmado para PID=$($Process.Id) en $([int]($elapsedMs / 1000))s; cerrando wrapper."
                    try { $Process.Kill() } catch {}
                    return 0
                }
            } catch {}
        }
        if ($sw.Elapsed.TotalSeconds -ge $TimeoutSeconds) {
            Write-InstallLog "Timeout alcanzado ($TimeoutSeconds s) esperando proceso PID=$($Process.Id); terminando proceso."
            try { $Process.Kill() } catch {}
            return -999
        }
        Start-Sleep -Milliseconds 100
    }
    try { $Process.WaitForExit(3000) | Out-Null } catch {}
    try { $Process.Refresh() } catch {}
    if ($null -eq $Process.ExitCode) { return -1 }
    return [int]$Process.ExitCode
}

# Helper confiable basado en ProcessStartInfo (UseShellExecute=$false): siempre conserva Handle y devuelve ExitCode entero real en PowerShell 5.1
function Invoke-ProcessResponsive {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [string]$Arguments = "",
        [int]$TimeoutSeconds = 480,
        [string]$StderrLogPath = "",
        [scriptblock]$OnTick = $null,
        [scriptblock]$EarlyCompleteCheck = $null
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.Arguments = $Arguments
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Hidden
    $captureErr = -not [string]::IsNullOrWhiteSpace($StderrLogPath)
    if ($captureErr) {
        $psi.RedirectStandardError = $true
    }
    $proc = [System.Diagnostics.Process]::Start($psi)
    if ($null -eq $proc) { return -1 }
    $errTask = if ($captureErr) { $proc.StandardError.ReadToEndAsync() } else { $null }
    try {
        $code = Wait-ProcessResponsive -Process $proc -TimeoutSeconds $TimeoutSeconds -OnTick $OnTick -EarlyCompleteCheck $EarlyCompleteCheck
        if ($captureErr -and $errTask) {
            try {
                if ($errTask.Wait(3000) -and -not [string]::IsNullOrWhiteSpace($errTask.Result)) {
                    [System.IO.File]::WriteAllText($StderrLogPath, $errTask.Result, (New-Object System.Text.UTF8Encoding($false)))
                }
            } catch {}
        }
        return [int]$code
    } finally {
        try { $proc.Dispose() } catch {}
    }
}

function Release-InstallerResources {
    if ($useWpf -and $window) {
        try { $window.Close() } catch {}
    }
    if ($script:PgInstallMutex) {
        try {
            if ($script:HasPgMutex) { $script:PgInstallMutex.ReleaseMutex() }
        } catch {}
        try { $script:PgInstallMutex.Dispose() } catch {}
        $script:PgInstallMutex = $null
        $script:HasPgMutex = $false
    }
}

$script:UiProgressState = @{
    percent = 0
    message = "Preparando instalación..."
    step = 0
    steps = @{
        "1" = @{ status = "Pendiente"; state = "pending" }
        "2" = @{ status = "Pendiente"; state = "pending" }
        "3" = @{ status = "Pendiente"; state = "pending" }
        "4" = @{ status = "Pendiente"; state = "pending" }
    }
    done = $false
    failed = $false
    error = ""
}
$script:Utf8NoBomProgress = New-Object System.Text.UTF8Encoding($false)

function Write-ProgressSnapshot {
    param(
        [switch]$Done,
        [switch]$Failed,
        [string]$ErrorText = ""
    )
    if ([string]::IsNullOrWhiteSpace($ProgressFile)) { return }
    try {
        if ($Done) { $script:UiProgressState.done = $true; $script:UiProgressState.failed = $false }
        if ($Failed) { $script:UiProgressState.failed = $true; $script:UiProgressState.error = $ErrorText }
        $payload = [PSCustomObject]@{
            percent = $script:UiProgressState.percent
            message = $script:UiProgressState.message
            step = $script:UiProgressState.step
            steps = $script:UiProgressState.steps
            done = $script:UiProgressState.done
            failed = $script:UiProgressState.failed
            error = $script:UiProgressState.error
            updatedAt = (Get-Date).ToString("o")
        }
        $json = $payload | ConvertTo-Json -Depth 5 -Compress
        $tmpProg = "$ProgressFile.tmp"
        [System.IO.File]::WriteAllText($tmpProg, $json, $script:Utf8NoBomProgress)
        [System.IO.File]::Copy($tmpProg, $ProgressFile, $true)
        Remove-Item $tmpProg -Force -ErrorAction SilentlyContinue
    } catch {}
}

function Update-UiStatus {
    param(
        [int]$Progress = -1,
        [string]$Message = "",
        [int]$Step = 0,
        [string]$StepStatus = "",
        [string]$StepColor = "#38BDF8",
        [switch]$SkipLog
    )

    if ($Message -and -not $SkipLog) {
        Write-InstallLog "[$Progress%] (Step $Step $StepStatus) $Message"
    }

    if ($Progress -ge 0) { $script:UiProgressState.percent = $Progress }
    if ($Message) { $script:UiProgressState.message = $Message }
    if ($Step -gt 0) {
        $script:UiProgressState.step = $Step
        $stKey = [string]$Step
        if ($script:UiProgressState.steps.ContainsKey($stKey)) {
            $stState = if ($StepColor -eq "#34D399") { "done" } elseif ($StepColor -eq "#EF4444") { "error" } else { "active" }
            $script:UiProgressState.steps[$stKey] = @{ status = $StepStatus; state = $stState }
        }
    }
    if ($StepColor -eq "#EF4444") {
        Write-ProgressSnapshot -Failed -ErrorText $Message
    } else {
        Write-ProgressSnapshot
    }

    if ($useWpf -and $window) {
        if ($Progress -ge 0) {
            $progressBar.Value = $Progress
            $lblPercent.Text = "$Progress%"
        }
        if ($Message) {
            $lblDetail.Text = $Message
        }
        if ($Step -eq 1 -and $StepStatus) {
            $statusStep1.Text = $StepStatus
            $statusStep1.Foreground = [System.Windows.Media.BrushConverter]::new().ConvertFromString($StepColor)
            $iconStep1.Text = if ($StepColor -eq "#34D399") { "✅" } elseif ($StepColor -eq "#EF4444") { "❌" } else { "🔄" }
        }
        if ($Step -eq 2 -and $StepStatus) {
            $statusStep2.Text = $StepStatus
            $statusStep2.Foreground = [System.Windows.Media.BrushConverter]::new().ConvertFromString($StepColor)
            $iconStep2.Text = if ($StepColor -eq "#34D399") { "✅" } elseif ($StepColor -eq "#EF4444") { "❌" } else { "🔄" }
        }
        if ($Step -eq 3 -and $StepStatus) {
            $statusStep3.Text = $StepStatus
            $statusStep3.Foreground = [System.Windows.Media.BrushConverter]::new().ConvertFromString($StepColor)
            $iconStep3.Text = if ($StepColor -eq "#34D399") { "✅" } elseif ($StepColor -eq "#EF4444") { "❌" } else { "🔄" }
        }
        if ($Step -eq 4 -and $StepStatus) {
            $statusStep4.Text = $StepStatus
            $statusStep4.Foreground = [System.Windows.Media.BrushConverter]::new().ConvertFromString($StepColor)
            $iconStep4.Text = if ($StepColor -eq "#34D399") { "✅" } elseif ($StepColor -eq "#EF4444") { "❌" } else { "🔄" }
        }

        Invoke-WpfDoEvents
    } else {
        if ($Message -and -not $SkipLog) {
            Write-Host "-> $Message" -ForegroundColor Cyan
        }
    }
}

# Log inicial
Update-UiStatus -Progress 5 -Message "Verificando componentes instalados en el sistema..."

# Directorios de búsqueda de instaladores
# Solo confiar en directorios propios de la aplicación (jamás Downloads ni %TEMP% del usuario bajo elevación UAC)
$searchDirs = @()
if ($SourceDir -and (Test-Path $SourceDir)) { $searchDirs += $SourceDir }
$searchDirs += @(
    $PSScriptRoot,
    (Join-Path $PSScriptRoot "prerequisites"),
    (Split-Path $PSScriptRoot -Parent),
    (Join-Path (Split-Path $PSScriptRoot -Parent) "prerequisites")
)

# ------------------------------------------------------------------------------
# COMPROBAR SI POSTGRESQL YA ESTÁ INSTALADO
# ------------------------------------------------------------------------------
$pgPaths = @(
    "C:\Program Files\PostgreSQL\16\bin\postgres.exe",
    "C:\Program Files\PostgreSQL\17\bin\postgres.exe",
    "C:\Program Files\PostgreSQL\15\bin\postgres.exe",
    "C:\Program Files\PostgreSQL\14\bin\postgres.exe",
    "C:\Program Files (x86)\PostgreSQL\16\bin\postgres.exe"
)

$installedPg = $null
foreach ($path in $pgPaths) {
    if (Test-Path $path) {
        $installedPg = $path
        break
    }
}

if ($null -eq $installedPg) {
    $wildcardPg = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin\postgres.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($wildcardPg) {
        $installedPg = $wildcardPg.FullName
    }
}

# ------------------------------------------------------------------------------
# PASO 1: LIBRERÍAS C++ (MICROSOFT VISUAL C++ 2015-2022)
# ------------------------------------------------------------------------------
Update-UiStatus -Progress 10 -Message "Verificando librerías del sistema C++..." -Step 1 -StepStatus "Verificando..."

$hasVCRuntime = (Test-Path "C:\Windows\System32\vcruntime140.dll") -and (Test-Path "C:\Windows\System32\vcruntime140_1.dll") -and (Test-Path "C:\Windows\System32\msvcp140.dll")
$isSandboxStep1 = ($env:USERNAME -eq "WDAGUtilityAccount") -or (Test-Path "C:\Users\WDAGUtilityAccount")

# Localizar runtime App-Local oficial de Microsoft Visual C++ empaquetado junto al instalador (3 DLLs firmadas, ~851 KB)
# Nota: En Windows, vcruntime140/msvcp140 de System32 son Catalog-Signed (IsOSBinary=True), cuyo catálogo .cat no existe en Windows Sandbox;
# por eso validamos el hash SHA-256 contra manifest.sha256.json generado durante la compilación tras verificar la firma de Microsoft.
$bundledVcDir = $null
$bundledVcCandidates = @(
    (Join-Path $PSScriptRoot "vcruntime"),
    (Join-Path $SourceDir "vcruntime")
)
foreach ($candVcDir in $bundledVcCandidates) {
    if ($candVcDir -and (Test-Path (Join-Path $candVcDir "vcruntime140.dll")) -and (Test-Path (Join-Path $candVcDir "vcruntime140_1.dll")) -and (Test-Path (Join-Path $candVcDir "msvcp140.dll"))) {
        $manifestPath = Join-Path $candVcDir "manifest.sha256.json"
        $manifestObj = $null
        if (Test-Path $manifestPath) {
            try { $manifestObj = Get-Content -Raw -LiteralPath $manifestPath | ConvertFrom-Json } catch {}
        }
        $allVerified = $true
        foreach ($dName in @("vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll")) {
            $dPath = Join-Path $candVcDir $dName
            $hashMatched = $false
            if ($manifestObj -and $manifestObj.PSObject.Properties[$dName]) {
                $expectedHash = [string]$manifestObj.$dName
                $actualHash = (Get-FileHash -Path $dPath -Algorithm SHA256).Hash.ToUpperInvariant()
                if ($actualHash -eq $expectedHash.Trim().ToUpperInvariant()) {
                    $hashMatched = $true
                }
            }
            if (-not $hashMatched) {
                $dSig = Get-AuthenticodeSignature -FilePath $dPath -ErrorAction SilentlyContinue
                $dSubj = if ($dSig -and $dSig.SignerCertificate) { [string]$dSig.SignerCertificate.Subject } else { "" }
                $sigOk = $dSig -and ($dSubj -match 'Microsoft') -and ($dSig.Status -eq 'Valid')
                if (-not $sigOk) { $allVerified = $false; break }
            }
        }
        if ($allVerified) {
            $bundledVcDir = $candVcDir
            Write-InstallLog "Paquete App-Local Visual C++ verificado (SHA-256 OK): $bundledVcDir"
            break
        }
    }
}

if ($hasVCRuntime) {
    Update-UiStatus -Progress 25 -Message "Librerías C++ verificadas correctamente." -Step 1 -StepStatus "Verificado" -StepColor "#34D399"
} elseif ($bundledVcDir) {
    # Despliegue instantáneo App-Local + System32 (<50ms, evita el cuelgue de 180s de vc_redist MSI en Windows Sandbox)
    Update-UiStatus -Progress 16 -Message "Instalando librerías Microsoft Visual C++ (paquete oficial firmado)..." -Step 1 -StepStatus "Instalando..."
    try {
        foreach ($dName in @("vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll")) {
            $srcDll = Join-Path $bundledVcDir $dName
            $sysTarget = Join-Path "C:\Windows\System32" $dName
            if (!(Test-Path $sysTarget)) {
                Copy-Item -Path $srcDll -Destination $sysTarget -Force -ErrorAction SilentlyContinue
            }
        }
        Write-InstallLog "Librerias Visual C++ desplegadas instantaneamente desde $bundledVcDir"
    } catch {
        Write-InstallLog "Aviso copiando DLLs Visual C++ a System32: $($_.Exception.Message)"
    }
    $hasVCRuntime = (Test-Path "C:\Windows\System32\vcruntime140.dll") -and (Test-Path "C:\Windows\System32\vcruntime140_1.dll") -and (Test-Path "C:\Windows\System32\msvcp140.dll")
    Update-UiStatus -Progress 25 -Message "Librerías C++ configuradas con éxito." -Step 1 -StepStatus "Instalado" -StepColor "#34D399"
} else {
    # Fallback online únicamente si las 3 DLLs no vinieron empaquetadas con el instalador
    $vcRedist = $null
    foreach ($dir in $searchDirs) {
        if ($dir -and (Test-Path $dir)) {
            $candidate = Join-Path $dir "vc_redist.x64.exe"
            if ((Test-Path $candidate) -and ((Get-Item $candidate).Length -gt 10000000)) {
                $vcRedist = $candidate
                break
            }
        }
    }

    if (-not $vcRedist) {
        Update-UiStatus -Progress 12 -Message "Descargando Microsoft Visual C++ 2015-2022 (24 MB)..." -Step 1 -StepStatus "Descargando..."
        $vcUrl = "https://aka.ms/vs/17/release/vc_redist.x64.exe"
        $vcTemp = Join-Path $env:TEMP "vc_redist.x64.exe"
        if ((Test-Path $vcTemp) -and ((Get-Item $vcTemp -ErrorAction SilentlyContinue).Length -gt 10000000)) {
            $vcRedist = $vcTemp
        } else {
            try {
                if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
                    $vcDlExit = Invoke-ProcessResponsive -FilePath "curl.exe" -Arguments "--fail -L --retry 2 --connect-timeout 20 --silent -o `"$vcTemp`" `"$vcUrl`"" -TimeoutSeconds 120 -OnTick {
                        param($sec)
                        Update-UiStatus -Progress 14 -Message "Descargando Visual C++ Runtime... (${sec}s)" -Step 1 -StepStatus "Descargando" -SkipLog
                    }
                    if ($vcDlExit -eq 0 -and (Test-Path $vcTemp) -and ((Get-Item $vcTemp).Length -gt 10000000)) {
                        $vcRedist = $vcTemp
                    }
                }
                if (-not $vcRedist) {
                    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
                    $wcVc = New-Object System.Net.WebClient
                    $vcTask = $wcVc.DownloadFileTaskAsync([Uri]$vcUrl, $vcTemp)
                    while (-not $vcTask.IsCompleted) { Invoke-WpfDoEvents; Start-Sleep -Milliseconds 100 }
                    if (-not $vcTask.IsFaulted -and (Test-Path $vcTemp) -and ((Get-Item $vcTemp).Length -gt 10000000)) {
                        $vcRedist = $vcTemp
                    }
                }
            } catch {
                Write-InstallLog "Aviso descargando vc_redist.x64.exe: $($_.Exception.Message)"
            }
        }
    }

    if ($vcRedist) {
        $vcSig = Get-AuthenticodeSignature -FilePath $vcRedist -ErrorAction SilentlyContinue
        $vcSubject = if ($vcSig -and $vcSig.SignerCertificate) { [string]$vcSig.SignerCertificate.Subject } else { "" }
        $vcSigOk = $vcSig -and ($vcSubject -match 'Microsoft') -and (
            ($vcSig.Status -eq 'Valid') -or ($isSandboxStep1 -and ($vcSig.Status -notin @('HashMismatch', 'NotSigned', 'NotTrusted')))
        )
        if (-not $vcSigOk) {
            Update-UiStatus -Progress 25 -Message "Firma digital inválida en vc_redist.x64.exe ($($vcSig.Status)). Omitido por seguridad." -Step 1 -StepStatus "Bloqueado" -StepColor "#EF4444"
        } else {
            Update-UiStatus -Progress 15 -Message "Instalando Microsoft Visual C++ verificado de forma silenciosa..." -Step 1 -StepStatus "Instalando..."
            $script:vcDllsFirstSeenSec = $null
            $vcExit = Invoke-ProcessResponsive -FilePath $vcRedist -Arguments "/install /quiet /norestart" -TimeoutSeconds 240 -OnTick {
                param($sec)
                Update-UiStatus -Progress 18 -Message "Instalando Microsoft Visual C++... (${sec}s)" -Step 1 -StepStatus "Instalando..." -SkipLog
            } -EarlyCompleteCheck {
                param($sec)
                $readyNow = (Test-Path "C:\Windows\System32\vcruntime140.dll") -and (Test-Path "C:\Windows\System32\vcruntime140_1.dll") -and (Test-Path "C:\Windows\System32\msvcp140.dll")
                if ($readyNow) {
                    if ($null -eq $script:vcDllsFirstSeenSec) { $script:vcDllsFirstSeenSec = $sec }
                    if (($sec - $script:vcDllsFirstSeenSec) -ge 6) { return $true }
                }
                return $false
            }
            Write-InstallLog "vc_redist.x64.exe finalizado con ExitCode=$vcExit"

            $msiWait = 0
            while ((Get-Process -Name "msiexec", "vc_redist*", "vcredist*" -ErrorAction SilentlyContinue) -and ($msiWait -lt 12)) {
                Start-ResponsiveSleep -Milliseconds 300
                $msiWait++
            }
            $hasVCRuntime = (Test-Path "C:\Windows\System32\vcruntime140.dll") -and (Test-Path "C:\Windows\System32\vcruntime140_1.dll") -and (Test-Path "C:\Windows\System32\msvcp140.dll")
            Update-UiStatus -Progress 25 -Message "Librerías C++ configuradas con éxito." -Step 1 -StepStatus "Instalado" -StepColor "#34D399"
        }
    } else {
        Update-UiStatus -Progress 25 -Message "Librerías C++ verificadas." -Step 1 -StepStatus "Listo" -StepColor "#34D399"
    }
}

# ------------------------------------------------------------------------------
# PASO 2: INSTALAR POSTGRESQL 16 (BINARIOS OFICIALES ENTERPRISEDB ZIP + INITDB)
# ------------------------------------------------------------------------------
$generatedRandomPassword = $null
$installedFresh = $false
$effectiveDbPassword = if (-not [string]::IsNullOrWhiteSpace($DbPassword)) { $DbPassword } else { "" }
$downloadedZipTemp = $null

if ($null -eq $installedPg) {
    Update-UiStatus -Progress 30 -Message "Buscando paquete oficial de binarios PostgreSQL 16..." -Step 2 -StepStatus "Localizando..."

    $localZip = $null
    foreach ($dir in $searchDirs) {
        if ($dir -and (Test-Path $dir)) {
            $foundZip = Get-ChildItem -Path $dir -Filter "*postgresql*windows-x64*binaries*.zip" -ErrorAction SilentlyContinue | Sort-Object Length -Descending | Select-Object -First 1
            if ($foundZip -and $foundZip.Length -gt 100000000) {
                $localZip = $foundZip.FullName
                break
            }
        }
    }

    $zipPath = $localZip

    if (-not $localZip) {
        Update-UiStatus -Progress 32 -Message "Descargando binarios oficiales de PostgreSQL 16 (~318 MB)..." -Step 2 -StepStatus "Descargando..."
        $candidateZipUrls = New-Object System.Collections.Generic.List[string]
        $candidateZipUrls.Add("https://get.enterprisedb.com/postgresql/postgresql-16.15-3-windows-x64-binaries.zip")

        # Directorio de staging seguro bajo ProgramData (evita secuestro TOCTOU en %TEMP% de usuario sin privilegios)
        $safeStagingDir = Join-Path $env:ProgramData "IsaacPOS\pg_staging"
        if (!(Test-Path $safeStagingDir)) {
            [void][System.IO.Directory]::CreateDirectory($safeStagingDir)
        }
        $zipPath = Join-Path $safeStagingDir "postgresql-16.15-3-windows-x64-binaries.zip"
        $downloadedZipTemp = $zipPath
        $downloadSuccess = $false
        $expectedApproxBytes = 334000000.0
        $pinnedPg1615Sha256 = "5E8AFFFE67DAF849AEEB03B74951F1EC2324E1808F73FBD036AB0E567AB004D9"
        if ([string]::IsNullOrWhiteSpace($ExpectedSha256)) {
            $ExpectedSha256 = $pinnedPg1615Sha256
        }

        # Reutilizar ZIP oficial en staging protegido SOLO si coincide exactamente con SHA-256 esperado
        if ((Test-Path $zipPath) -and ((Get-Item $zipPath -ErrorAction SilentlyContinue).Length -gt 100000000)) {
            try {
                $cachedHash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToUpperInvariant()
                if ($cachedHash -eq $ExpectedSha256.Trim().ToUpperInvariant()) {
                    $downloadSuccess = $true
                    Write-InstallLog "Reutilizando paquete ZIP oficial verificado por SHA-256 en staging protegido: $zipPath"
                    Update-UiStatus -Progress 60 -Message "Paquete oficial PostgreSQL 16 verificado en caché..." -Step 2 -StepStatus "Verificado"
                } else {
                    Write-InstallLog "Cache ZIP descartado por SHA-256 distinto ($cachedHash)."
                    Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
                }
            } catch {
                Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
            }
        }

        $discoveredFallback = $false
        for ($urlIdx = 0; $urlIdx -lt $candidateZipUrls.Count; $urlIdx++) {
            $downloadUrl = $candidateZipUrls[$urlIdx]
            if ($downloadSuccess) { break }
            if ($downloadUrl -notmatch '^https://get\.enterprisedb\.com/postgresql/postgresql-16\.\d+-\d+-windows-x64-binaries\.zip$') {
                Write-InstallLog "URL no autorizada rechazada: $downloadUrl"
                continue
            }
            Write-InstallLog "Intentando descarga oficial EDB ZIP desde: $downloadUrl"
            if (Test-Path $zipPath) { Remove-Item $zipPath -Force -ErrorAction SilentlyContinue }

            if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
                try {
                    $curlArgs = "--fail -L --retry 2 --connect-timeout 25 --silent --show-error -o `"$zipPath`" `"$downloadUrl`""
                    $curlExit = Invoke-ProcessResponsive -FilePath "curl.exe" -Arguments $curlArgs -TimeoutSeconds 600 -OnTick {
                        param($sec)
                        $bytesNow = 0
                        if (Test-Path $zipPath) {
                            try { $bytesNow = (Get-Item $zipPath -ErrorAction SilentlyContinue).Length } catch {}
                        }
                        $mbNow = [math]::Round($bytesNow / 1MB, 1)
                        $mbTot = [math]::Round($expectedApproxBytes / 1MB, 0)
                        $dlRatio = [math]::Min(1.0, $bytesNow / $expectedApproxBytes)
                        $pctUi = 32 + [int]($dlRatio * 28)
                        Update-UiStatus -Progress $pctUi -Message "Descargando PostgreSQL 16... $mbNow / ~$mbTot MB (${sec}s)" -Step 2 -StepStatus "$mbNow MB" -SkipLog
                    }
                    Write-InstallLog "curl ZIP finalizado con ExitCode=$curlExit"
                    if ($curlExit -eq 0 -and (Test-Path $zipPath) -and ((Get-Item $zipPath).Length -gt 100000000)) {
                        $downloadSuccess = $true
                        break
                    }
                } catch {
                    Write-InstallLog "curl ZIP fallo: $($_.Exception.Message)"
                }
            }

            if (-not $downloadSuccess) {
                try {
                    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
                    $wc = New-Object System.Net.WebClient
                    $dlTask = $wc.DownloadFileTaskAsync([Uri]$downloadUrl, $zipPath)
                    $swDl = [System.Diagnostics.Stopwatch]::StartNew()
                    $lastTick = -1000
                    while (-not $dlTask.IsCompleted) {
                        Invoke-WpfDoEvents
                        if (($swDl.ElapsedMilliseconds - $lastTick) -ge 400) {
                            $lastTick = $swDl.ElapsedMilliseconds
                            $bytesNow = if (Test-Path $zipPath) { (Get-Item $zipPath -ErrorAction SilentlyContinue).Length } else { 0 }
                            $mbNow = [math]::Round($bytesNow / 1MB, 1)
                            $pctUi = 32 + [int]([math]::Min(1.0, $bytesNow / $expectedApproxBytes) * 28)
                            $sec = [int]$swDl.Elapsed.TotalSeconds
                            Update-UiStatus -Progress $pctUi -Message "Descargando PostgreSQL 16... $mbNow MB (${sec}s)" -Step 2 -StepStatus "$mbNow MB" -SkipLog
                        }
                        if ($swDl.Elapsed.TotalSeconds -gt 600) {
                            $wc.CancelAsync()
                            break
                        }
                        Start-Sleep -Milliseconds 100
                    }
                    if ($dlTask.IsFaulted) {
                        Write-InstallLog "WebClient ZIP fallo: $($dlTask.Exception.Message)"
                    } elseif ((Test-Path $zipPath) -and ((Get-Item $zipPath).Length -gt 100000000)) {
                        $downloadSuccess = $true
                        break
                    }
                } catch {
                    Write-InstallLog "WebClient ZIP excepcion: $($_.Exception.Message)"
                }
            }

            # Solo si falló la URL principal, consultar página oficial de EnterpriseDB para detectar actualización menor 16.x
            if (-not $downloadSuccess -and -not $discoveredFallback) {
                $discoveredFallback = $true
                try {
                    Update-UiStatus -Progress 32 -Message "Buscando versión más reciente de PostgreSQL 16 en EnterpriseDB..." -Step 2 -StepStatus "Buscando..."
                    $prevPref = $ProgressPreference
                    $ProgressPreference = 'SilentlyContinue'
                    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
                    $edbHtml = (Invoke-WebRequest -Uri "https://www.enterprisedb.com/download-postgresql-binaries" -UseBasicParsing -TimeoutSec 12 -ErrorAction Stop).Content
                    $ProgressPreference = $prevPref
                    $m = [regex]::Match($edbHtml, 'https://get\.enterprisedb\.com/postgresql/postgresql-16\.\d+-\d+-windows-x64-binaries\.zip')
                    if ($m.Success -and ($candidateZipUrls -notcontains $m.Value)) {
                        $candidateZipUrls.Add($m.Value)
                        Write-InstallLog "URL oficial de respaldo detectada: $($m.Value)"
                    }
                } catch {
                    Write-InstallLog "Aviso buscando URL de respaldo EDB: $($_.Exception.Message)"
                }
            }
        }

        if (-not $downloadSuccess) {
            Update-UiStatus -Progress 30 -Message "Error al descargar PostgreSQL 16. Verifique su conexión a internet." -Step 2 -StepStatus "Error" -StepColor "#EF4444"
            Start-ResponsiveSleep -Milliseconds 2500
            Release-InstallerResources
            exit 1
        }
    }

    # Verificar integridad obligatoria del ZIP oficial (SHA-256 pinneado para 16.15-3 o ExpectedSha256 explícito)
    try {
        $hashInfo = Get-FileHash -Path $zipPath -Algorithm SHA256
        $actualHash = $hashInfo.Hash.ToUpperInvariant()
        Write-InstallLog "EDB ZIP SHA256=$actualHash | Size=$((Get-Item $zipPath).Length)"
        $isPinned1615 = ([System.IO.Path]::GetFileName($zipPath) -match '16\.15-3')
        $requiredHash = if (-not [string]::IsNullOrWhiteSpace($ExpectedSha256)) { $ExpectedSha256.Trim().ToUpperInvariant() } elseif ($isPinned1615) { "5E8AFFFE67DAF849AEEB03B74951F1EC2324E1808F73FBD036AB0E567AB004D9" } else { "" }
        if (-not [string]::IsNullOrWhiteSpace($requiredHash) -and $actualHash -ne $requiredHash) {
            Write-InstallLog "SECURITY BLOCK: SHA-256 mismatch. Expected=$requiredHash Actual=$actualHash"
            Update-UiStatus -Progress 60 -Message "Hash SHA-256 de PostgreSQL no coincide con el oficial. Instalación abortada." -Step 2 -StepStatus "Bloqueado" -StepColor "#EF4444"
            Start-ResponsiveSleep -Milliseconds 2500
            Release-InstallerResources
            exit 1
        }
        Update-UiStatus -Progress 62 -Message "Paquete oficial verificado (SHA256: $($actualHash.Substring(0,12))...). Extrayendo motor..." -Step 2 -StepStatus "Extrayendo..."
    } catch {
        Write-InstallLog "Excepcion verificando ZIP: $($_.Exception.Message)"
        Update-UiStatus -Progress 60 -Message "No se pudo validar el archivo descargado de PostgreSQL." -Step 2 -StepStatus "Error" -StepColor "#EF4444"
        Start-ResponsiveSleep -Milliseconds 2500
        Release-InstallerResources
        exit 1
    }

    # Extracción selectiva rápida a C:\Program Files\PostgreSQL\16 (solo bin/, lib/, share/ — omite pgAdmin 4, StackBuilder y doc)
    $pgInstallRoot = "C:\Program Files\PostgreSQL\16"
    $pgBinDir = Join-Path $pgInstallRoot "bin"
    $pgDataDir = Join-Path $pgInstallRoot "data"
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        if (!(Test-Path $pgInstallRoot)) { [void][System.IO.Directory]::CreateDirectory($pgInstallRoot) }
        $zipObj = [System.IO.Compression.ZipFile]::OpenRead($zipPath)
        try {
            $requiredEntries = @("pgsql/bin/postgres.exe", "pgsql/bin/initdb.exe", "pgsql/bin/pg_ctl.exe", "pgsql/bin/createdb.exe")
            foreach ($reqEntry in $requiredEntries) {
                if ($null -eq $zipObj.GetEntry($reqEntry)) {
                    throw "El archivo ZIP no contiene el binario requerido: $reqEntry"
                }
            }
            $targetEntries = New-Object System.Collections.Generic.List[System.IO.Compression.ZipArchiveEntry]
            foreach ($entry in $zipObj.Entries) {
                if ($entry.FullName -match '^pgsql/(bin|lib|share)/' -and -not $entry.FullName.EndsWith('/')) {
                    $targetEntries.Add($entry)
                }
            }
            $totalFiles = [math]::Max(1, $targetEntries.Count)
            $extractedCount = 0
            $swExt = [System.Diagnostics.Stopwatch]::StartNew()
            foreach ($entry in $targetEntries) {
                $relPath = $entry.FullName.Substring(6).Replace('/', '\')
                $dstPath = Join-Path $pgInstallRoot $relPath
                $dstParent = Split-Path $dstPath -Parent
                if (!(Test-Path $dstParent)) { [void][System.IO.Directory]::CreateDirectory($dstParent) }
                [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $dstPath, $true)
                $extractedCount++
                if (($extractedCount % 80) -eq 0 -or $extractedCount -eq $totalFiles) {
                    $extPct = 62 + [int](($extractedCount / $totalFiles) * 10)
                    Update-UiStatus -Progress $extPct -Message "Extrayendo motor PostgreSQL 16... ($extractedCount / $totalFiles archivos)" -Step 2 -StepStatus "Extrayendo..." -SkipLog
                }
            }
            Write-InstallLog "Extraccion completada: $extractedCount archivos en $($swExt.ElapsedMilliseconds) ms -> $pgInstallRoot"
        } finally {
            $zipObj.Dispose()
        }
    } catch {
        Write-InstallLog "Error extrayendo PostgreSQL 16 ZIP: $($_.Exception.Message)"
        Update-UiStatus -Progress 65 -Message "Error extrayendo PostgreSQL 16: $($_.Exception.Message)" -Step 2 -StepStatus "Error" -StepColor "#EF4444"
        Start-ResponsiveSleep -Milliseconds 3000
        Release-InstallerResources
        exit 1
    }

    # Resolver contraseña de instalación: parámetro explícito o contraseña aleatoria fuerte generada localmente
    if ([string]::IsNullOrWhiteSpace($DbPassword)) {
        $rngBytes = New-Object byte[] 18
        [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($rngBytes)
        $effectiveDbPassword = [Convert]::ToBase64String($rngBytes).Replace('+', 'A').Replace('/', 'B').Replace('=', '')
        $generatedRandomPassword = $effectiveDbPassword
    } else {
        $effectiveDbPassword = $DbPassword
    }

    # Garantizar despliegue App-Local de las 3 DLLs Visual C++ directamente junto a postgres.exe/initdb.exe (cero STATUS_DLL_NOT_FOUND -1073741515)
    if ($bundledVcDir -and (Test-Path $pgBinDir)) {
        foreach ($dName in @("vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll")) {
            $dstBinDll = Join-Path $pgBinDir $dName
            if (!(Test-Path $dstBinDll)) {
                Copy-Item -Path (Join-Path $bundledVcDir $dName) -Destination $dstBinDll -Force -ErrorAction SilentlyContinue
            }
        }
        Write-InstallLog "DLLs Visual C++ (App-Local) aseguradas en $pgBinDir"
    }

    # Inicializar cluster PostgreSQL 16 directamente con initdb.exe (~10s, cero BitRock/VBScript)
    $initdbExe = Join-Path $pgBinDir "initdb.exe"
    if (!(Test-Path (Join-Path $pgDataDir "PG_VERSION"))) {
        Update-UiStatus -Progress 73 -Message "Inicializando cluster PostgreSQL 16 (UTF-8 / scram-sha-256)..." -Step 2 -StepStatus "Inicializando..."
        if (!(Test-Path $pgDataDir)) { [void][System.IO.Directory]::CreateDirectory($pgDataDir) }
        $pgParentRoot = Split-Path $pgInstallRoot -Parent
        if (Test-Path $pgParentRoot) {
            & icacls.exe $pgParentRoot /grant "*S-1-5-20:(OI)(CI)RX" "${env:USERNAME}:(OI)(CI)RX" 2>$null | Out-Null
        }
        & icacls.exe $pgInstallRoot /grant "*S-1-5-20:(OI)(CI)RX" "${env:USERNAME}:(OI)(CI)RX" 2>$null | Out-Null
        & icacls.exe $pgDataDir /grant "*S-1-5-20:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "${env:USERNAME}:(OI)(CI)F" 2>$null | Out-Null
        $pwFile = Join-Path $env:TEMP ("isaac_pg_pw_" + [guid]::NewGuid().ToString("N") + ".tmp")
        $initOutLog = Join-Path $env:TEMP "isaac_pg_initdb.log"
        try {
            $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
            [System.IO.File]::WriteAllText($pwFile, $effectiveDbPassword, $utf8NoBom)
            & icacls.exe $pwFile /grant "${env:USERNAME}:R" 2>$null | Out-Null
            $initArgs = "-D `"$pgDataDir`" -U postgres --pwfile=`"$pwFile`" -E UTF8 --locale=C -A scram-sha-256"
            $initExit = Invoke-ProcessResponsive -FilePath $initdbExe -Arguments $initArgs -TimeoutSeconds 90 -StderrLogPath $initOutLog -OnTick {
                param($sec)
                Update-UiStatus -Progress 75 -Message "Creando cluster de datos PostgreSQL 16... (${sec}s)" -Step 2 -StepStatus "Cluster (${sec}s)" -SkipLog
            }
            $hasPgVersion = Test-Path (Join-Path $pgDataDir "PG_VERSION")
            $hasPgConf = Test-Path (Join-Path $pgDataDir "postgresql.conf")
            Write-InstallLog "initdb.exe ExitCode=$initExit | PG_VERSION=$hasPgVersion | postgresql.conf=$hasPgConf"
            if ($initExit -ne 0 -or (-not $hasPgVersion) -or (-not $hasPgConf)) {
                if (Test-Path $initOutLog) {
                    Get-Content $initOutLog -Tail 10 -ErrorAction SilentlyContinue | ForEach-Object { Write-InstallLog "INITDB-ERR: $_" }
                }
                Update-UiStatus -Progress 75 -Message "No se pudo inicializar el cluster PostgreSQL (código $initExit)." -Step 2 -StepStatus "Error ($initExit)" -StepColor "#EF4444"
                Start-ResponsiveSleep -Milliseconds 3000
                Release-InstallerResources
                exit 1
            }
        } finally {
            if (Test-Path $pwFile) { Remove-Item $pwFile -Force -ErrorAction SilentlyContinue }
        }
    }

    # Limpiar ZIP temporal tras extracción e inicialización exitosas para liberar ~318 MB en disco
    if ($downloadedZipTemp -and (Test-Path $downloadedZipTemp)) {
        Remove-Item $downloadedZipTemp -Force -ErrorAction SilentlyContinue
    }

    $installedFresh = $true
    # Persistir db-config.json inmediatamente tras crear el cluster para nunca perder la credencial aleatoria
    try {
        $utf8NoBomEarly = New-Object System.Text.UTF8Encoding($false)
        $earlyAppData = if (-not [string]::IsNullOrWhiteSpace($UserDataDir)) { $UserDataDir } else { Join-Path $env:APPDATA "isaac-pos" }
        if (!(Test-Path $earlyAppData)) { New-Item -Path $earlyAppData -ItemType Directory -Force 2>$null | Out-Null }
        $earlyCfgPath = Join-Path $earlyAppData "db-config.json"
        if (-not [string]::IsNullOrWhiteSpace($effectiveDbPassword)) {
            $earlyObj = [PSCustomObject]@{
                mode = "server"
                dialect = "postgres"
                host = "127.0.0.1"
                port = 5432
                database = "americanpos"
                user = "postgres"
                password = $effectiveDbPassword
            }
            [System.IO.File]::WriteAllText($earlyCfgPath, ($earlyObj | ConvertTo-Json), $utf8NoBomEarly)
            Write-InstallLog "db-config.json inicializado inmediatamente tras initdb en $earlyCfgPath"
        }
    } catch {
        Write-InstallLog "Aviso persistiendo db-config.json temprano: $($_.Exception.Message)"
    }
    Update-UiStatus -Progress 78 -Message "Motor PostgreSQL 16 instalado y cluster creado con éxito." -Step 2 -StepStatus "Instalado" -StepColor "#34D399"
} else {
    # Si los binarios ya estaban instalados de un intento previo incompleto pero falta data\PG_VERSION, inicializar cluster directo
    $existingBinDir = Split-Path $installedPg -Parent
    $existingRootDir = Split-Path $existingBinDir -Parent
    $existingDataDir = Join-Path $existingRootDir "data"
    $existingInitdb = Join-Path $existingBinDir "initdb.exe"
    if ((Test-Path $existingInitdb) -and !(Test-Path (Join-Path $existingDataDir "PG_VERSION"))) {
        if ([string]::IsNullOrWhiteSpace($effectiveDbPassword)) {
            $rngBytes = New-Object byte[] 18
            [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($rngBytes)
            $effectiveDbPassword = [Convert]::ToBase64String($rngBytes).Replace('+', 'A').Replace('/', 'B').Replace('=', '')
            $generatedRandomPassword = $effectiveDbPassword
        }
        Update-UiStatus -Progress 70 -Message "Completando inicialización de cluster PostgreSQL 16..." -Step 2 -StepStatus "Inicializando..."
        if (!(Test-Path $existingDataDir)) { [void][System.IO.Directory]::CreateDirectory($existingDataDir) }
        & icacls.exe $existingDataDir /grant "*S-1-5-20:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" "${env:USERNAME}:(OI)(CI)F" 2>$null | Out-Null
        $pwFile = Join-Path $env:TEMP ("isaac_pg_pw_" + [guid]::NewGuid().ToString("N") + ".tmp")
        try {
            $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
            [System.IO.File]::WriteAllText($pwFile, $effectiveDbPassword, $utf8NoBom)
            $initExit = Invoke-ProcessResponsive -FilePath $existingInitdb -Arguments "-D `"$existingDataDir`" -U postgres --pwfile=`"$pwFile`" -E UTF8 --locale=C -A scram-sha-256" -TimeoutSeconds 90
            Write-InstallLog "initdb.exe recuperacion ExitCode=$initExit"
            if ($initExit -eq 0 -and (Test-Path (Join-Path $existingDataDir "PG_VERSION"))) {
                $installedFresh = $true
                try {
                    $utf8NoBomRec = New-Object System.Text.UTF8Encoding($false)
                    $recAppData = if (-not [string]::IsNullOrWhiteSpace($UserDataDir)) { $UserDataDir } else { Join-Path $env:APPDATA "isaac-pos" }
                    if (!(Test-Path $recAppData)) { New-Item -Path $recAppData -ItemType Directory -Force 2>$null | Out-Null }
                    $recCfgPath = Join-Path $recAppData "db-config.json"
                    $recObj = [PSCustomObject]@{ mode = "server"; dialect = "postgres"; host = "127.0.0.1"; port = 5432; database = "americanpos"; user = "postgres"; password = $effectiveDbPassword }
                    [System.IO.File]::WriteAllText($recCfgPath, ($recObj | ConvertTo-Json), $utf8NoBomRec)
                    Write-InstallLog "db-config.json escrito en recuperacion en $recCfgPath"
                } catch {}
            }
        } finally {
            if (Test-Path $pwFile) { Remove-Item $pwFile -Force -ErrorAction SilentlyContinue }
        }
    }
    Update-UiStatus -Progress 78 -Message "PostgreSQL ya se encuentra presente y listo en el equipo." -Step 2 -StepStatus "Presente" -StepColor "#34D399"
}

# Helper: lanzar postgres.exe 100% oculto, desacoplado Y con token restringido + AddUserToTokenDacl
# (En Windows Sandbox / cuentas Admin elevadas, TokenDefaultDacl solo incluye Administrators y SYSTEM; al deshabilitar Administrators
# con CreateRestrictedToken, postgres.exe muere con 0xC0000022 STATUS_ACCESS_DENIED a menos que añadamos el UserSid al TokenDefaultDacl,
# exactamente como hace src/common/restricted_token.c de PostgreSQL — pero lanzando postgres.exe directo -> CERO cmd.exe)
function Start-PostgresDirectHidden {
    param(
        [Parameter(Mandatory = $true)][string]$PostgresExe,
        [Parameter(Mandatory = $true)][string]$DataDir
    )
    if (-not ("IsaacPgRestrictedLauncherV2" -as [type])) {
        Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;

public static class IsaacPgRestrictedLauncherV2 {
    private const uint TOKEN_ALL_ACCESS = 0xF01FF;
    private const uint TOKEN_FALLBACK_ACCESS = 0x0001 | 0x0002 | 0x0008 | 0x0080 | 0x0100;
    private const uint DISABLE_MAX_PRIVILEGE = 0x1;
    private const uint CREATE_NO_WINDOW = 0x08000000;
    private const uint CREATE_NEW_PROCESS_GROUP = 0x00000200;
    private const int STARTF_USESHOWWINDOW = 0x00000001;
    private const short SW_HIDE = 0;
    private const int TokenUser = 1;
    private const int TokenDefaultDacl = 6;
    private const int GENERIC_ALL = 0x10000000;

    [StructLayout(LayoutKind.Sequential)] private struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential)] private struct TOKEN_USER { public SID_AND_ATTRIBUTES User; }
    [StructLayout(LayoutKind.Sequential)] private struct TOKEN_DEFAULT_DACL { public IntPtr DefaultDacl; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct STARTUPINFO {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX; public int dwY; public int dwXSize; public int dwYSize;
        public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
        public int dwFlags; public short wShowWindow; public short cbReserved2;
        public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PROCESS_INFORMATION { public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId; }

    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool OpenProcessToken(IntPtr h, uint a, out IntPtr t);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool CreateRestrictedToken(IntPtr e, uint f, uint dc, [In] SID_AND_ATTRIBUTES[] ds, uint pc, IntPtr dp, uint rc, IntPtr rs, out IntPtr nt);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool GetTokenInformation(IntPtr tok, int infoClass, IntPtr info, uint len, out uint retLen);
    [DllImport("advapi32.dll", SetLastError = true)] private static extern bool SetTokenInformation(IntPtr tok, int infoClass, IntPtr info, uint len);
    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool CreateProcessAsUserW(IntPtr tok, string app, string cmd, IntPtr pa, IntPtr ta, bool inh, uint fl, IntPtr env, string wd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] private static extern bool CreateProcessW(string app, string cmd, IntPtr pa, IntPtr ta, bool inh, uint fl, IntPtr env, string wd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool CloseHandle(IntPtr h);

    private static bool AddUserToTokenDacl(IntPtr hToken) {
        IntPtr userBuf = IntPtr.Zero, daclBuf = IntPtr.Zero, newAclPtr = IntPtr.Zero, newDaclStructPtr = IntPtr.Zero;
        try {
            uint needed = 0;
            GetTokenInformation(hToken, TokenUser, IntPtr.Zero, 0, out needed);
            if (needed == 0) return false;
            userBuf = Marshal.AllocHGlobal((int)needed);
            if (!GetTokenInformation(hToken, TokenUser, userBuf, needed, out needed)) return false;
            TOKEN_USER tu = (TOKEN_USER)Marshal.PtrToStructure(userBuf, typeof(TOKEN_USER));
            SecurityIdentifier userSid = new SecurityIdentifier(tu.User.Sid);

            needed = 0;
            GetTokenInformation(hToken, TokenDefaultDacl, IntPtr.Zero, 0, out needed);
            if (needed == 0) return false;
            daclBuf = Marshal.AllocHGlobal((int)needed);
            if (!GetTokenInformation(hToken, TokenDefaultDacl, daclBuf, needed, out needed)) return false;
            TOKEN_DEFAULT_DACL tdd = (TOKEN_DEFAULT_DACL)Marshal.PtrToStructure(daclBuf, typeof(TOKEN_DEFAULT_DACL));

            DiscretionaryAcl dacl;
            if (tdd.DefaultDacl != IntPtr.Zero) {
                int aclSize = (int)(ushort)Marshal.ReadInt16(tdd.DefaultDacl, 2);
                byte[] existingBytes = new byte[aclSize];
                Marshal.Copy(tdd.DefaultDacl, existingBytes, 0, aclSize);
                RawAcl raw = new RawAcl(existingBytes, 0);
                dacl = new DiscretionaryAcl(false, false, raw);
            } else {
                dacl = new DiscretionaryAcl(false, false, 1);
            }

            dacl.AddAccess(AccessControlType.Allow, userSid, GENERIC_ALL, InheritanceFlags.None, PropagationFlags.None);
            byte[] newAclBytes = new byte[dacl.BinaryLength];
            dacl.GetBinaryForm(newAclBytes, 0);

            newAclPtr = Marshal.AllocHGlobal(newAclBytes.Length);
            Marshal.Copy(newAclBytes, 0, newAclPtr, newAclBytes.Length);
            TOKEN_DEFAULT_DACL newTdd = new TOKEN_DEFAULT_DACL { DefaultDacl = newAclPtr };
            int structSize = Marshal.SizeOf(typeof(TOKEN_DEFAULT_DACL));
            newDaclStructPtr = Marshal.AllocHGlobal(structSize);
            Marshal.StructureToPtr(newTdd, newDaclStructPtr, false);

            return SetTokenInformation(hToken, TokenDefaultDacl, newDaclStructPtr, (uint)structSize);
        } finally {
            if (newDaclStructPtr != IntPtr.Zero) Marshal.FreeHGlobal(newDaclStructPtr);
            if (newAclPtr != IntPtr.Zero) Marshal.FreeHGlobal(newAclPtr);
            if (daclBuf != IntPtr.Zero) Marshal.FreeHGlobal(daclBuf);
            if (userBuf != IntPtr.Zero) Marshal.FreeHGlobal(userBuf);
        }
    }

    public static string LaunchHiddenDetached(string exePath, string arguments, string workDir) {
        STARTUPINFO si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(si);
        si.dwFlags = STARTF_USESHOWWINDOW;
        si.wShowWindow = SW_HIDE;
        PROCESS_INFORMATION pi;
        string cmdLine = "\"" + exePath + "\" " + arguments;
        uint flags = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP;

        IntPtr hToken = IntPtr.Zero, hRestricted = IntPtr.Zero, adminSidPtr = IntPtr.Zero, powerSidPtr = IntPtr.Zero;
        int restrictedErr = 0;
        try {
            bool opened = OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, out hToken);
            if (!opened) opened = OpenProcessToken(GetCurrentProcess(), TOKEN_FALLBACK_ACCESS, out hToken);
            if (opened) {
                SecurityIdentifier adminSid = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
                byte[] adminBytes = new byte[adminSid.BinaryLength];
                adminSid.GetBinaryForm(adminBytes, 0);
                adminSidPtr = Marshal.AllocHGlobal(adminBytes.Length);
                Marshal.Copy(adminBytes, 0, adminSidPtr, adminBytes.Length);

                SecurityIdentifier powerSid = new SecurityIdentifier(WellKnownSidType.BuiltinPowerUsersSid, null);
                byte[] powerBytes = new byte[powerSid.BinaryLength];
                powerSid.GetBinaryForm(powerBytes, 0);
                powerSidPtr = Marshal.AllocHGlobal(powerBytes.Length);
                Marshal.Copy(powerBytes, 0, powerSidPtr, powerBytes.Length);

                SID_AND_ATTRIBUTES[] disableSids = new SID_AND_ATTRIBUTES[2];
                disableSids[0] = new SID_AND_ATTRIBUTES { Sid = adminSidPtr, Attributes = 0 };
                disableSids[1] = new SID_AND_ATTRIBUTES { Sid = powerSidPtr, Attributes = 0 };

                if (CreateRestrictedToken(hToken, DISABLE_MAX_PRIVILEGE, (uint)disableSids.Length, disableSids, 0, IntPtr.Zero, 0, IntPtr.Zero, out hRestricted)) {
                    bool daclOk = AddUserToTokenDacl(hRestricted);
                    if (CreateProcessAsUserW(hRestricted, exePath, cmdLine, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, workDir, ref si, out pi)) {
                        int rPid = pi.dwProcessId;
                        CloseHandle(pi.hThread);
                        CloseHandle(pi.hProcess);
                        return "RESTRICTED_PID=" + rPid + "|DACL=" + daclOk;
                    }
                    restrictedErr = Marshal.GetLastWin32Error();
                } else {
                    restrictedErr = Marshal.GetLastWin32Error();
                }
            }
            if (!CreateProcessW(exePath, cmdLine, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero, workDir, ref si, out pi)) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            int pid = pi.dwProcessId;
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            return "DIRECT_PID=" + pid + "(restrictedErr=" + restrictedErr + ")";
        } finally {
            if (adminSidPtr != IntPtr.Zero) Marshal.FreeHGlobal(adminSidPtr);
            if (powerSidPtr != IntPtr.Zero) Marshal.FreeHGlobal(powerSidPtr);
            if (hRestricted != IntPtr.Zero) CloseHandle(hRestricted);
            if (hToken != IntPtr.Zero) CloseHandle(hToken);
        }
    }
}
"@
    }
    $binWorkDir = Split-Path $PostgresExe -Parent
    return [IsaacPgRestrictedLauncherV2]::LaunchHiddenDetached($PostgresExe, "-D `"$DataDir`"", $binWorkDir)
}

# Helper: configurar postgresql.conf y pg_hba.conf en UTF-8 SIN BOM ANTES del primer arranque (evita reinicio extra y BOM)
$utf8NoBomWriter = New-Object System.Text.UTF8Encoding($false)
function Configure-PostgresClusterFiles {
    param(
        [string]$DataDir,
        [bool]$RestrictLocalhostOnly
    )
    $changed = $false
    if (-not (Test-Path $DataDir)) { return $false }
    $confFile = Join-Path $DataDir "postgresql.conf"
    $hbaFile = Join-Path $DataDir "pg_hba.conf"

    if (Test-Path $confFile) {
        $confContent = [System.IO.File]::ReadAllText($confFile, [System.Text.Encoding]::UTF8)
        $origConf = $confContent

        if ($RestrictLocalhostOnly) {
            if ($confContent -match "(?m)^listen_addresses\s*=\s*'\*'") {
                $confContent = [regex]::Replace($confContent, "(?m)^listen_addresses\s*=\s*'\*'", "listen_addresses = '127.0.0.1'")
            } elseif ($confContent -notmatch "(?m)^listen_addresses\s*=") {
                $confContent = $confContent.TrimEnd() + "`nlisten_addresses = '127.0.0.1'`n"
            }
        } else {
            if ($confContent -notmatch "(?m)^listen_addresses\s*=\s*'\*'") {
                $confContent = $confContent.TrimEnd() + "`nlisten_addresses = '*'`n"
            }
        }

        if ($confContent -notmatch "(?m)^logging_collector\s*=\s*on") {
            $confContent = $confContent.TrimEnd() + "`nlogging_collector = on`nlog_directory = 'log'`nlog_filename = 'postgresql.log'`n"
        }

        if ($confContent -ne $origConf) {
            [System.IO.File]::WriteAllText($confFile, $confContent, $utf8NoBomWriter)
            $changed = $true
        }
    }

    if (-not $RestrictLocalhostOnly -and (Test-Path $hbaFile)) {
        $hbaContent = [System.IO.File]::ReadAllText($hbaFile, [System.Text.Encoding]::UTF8)
        if ($hbaContent -notmatch "192\.168\.0\.0/16") {
            $lanRules = "`n# Isaac POS LAN Subnets`nhost    all             all             192.168.0.0/16          scram-sha-256`nhost    all             all             10.0.0.0/8              scram-sha-256`nhost    all             all             172.16.0.0/12           scram-sha-256`n"
            [System.IO.File]::WriteAllText($hbaFile, ($hbaContent.TrimEnd() + $lanRules), $utf8NoBomWriter)
            $changed = $true
        }
    }

    return $changed
}

# ------------------------------------------------------------------------------
# PASO 3: CONFIGURAR SERVICIO DE WINDOWS Y VERIFICAR PUERTO 5432
# ------------------------------------------------------------------------------
Update-UiStatus -Progress 80 -Message "Configurando servicio de Windows 'postgresql-x64-16'..." -Step 3 -StepStatus "Configurando..."

$serviceNames = @("postgresql-x64-16", "postgresql-x64-17", "postgresql-x64-15", "postgresql")
$activeService = $null

foreach ($s in $serviceNames) {
    $svc = Get-Service -Name $s -ErrorAction SilentlyContinue
    if ($svc) {
        $activeService = $s
        break
    }
}

$pgCtlExe = "C:\Program Files\PostgreSQL\16\bin\pg_ctl.exe"
if (!(Test-Path $pgCtlExe)) {
    $pgCtlExe = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin\pg_ctl.exe" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
}
$pgServerExe = if ($pgCtlExe) { Join-Path (Split-Path $pgCtlExe -Parent) "postgres.exe" } else { "C:\Program Files\PostgreSQL\16\bin\postgres.exe" }
$resolvedDataDir = if ($pgCtlExe) { Join-Path (Split-Path (Split-Path $pgCtlExe -Parent) -Parent) "data" } else { "C:\Program Files\PostgreSQL\16\data" }

# Aplicar postgresql.conf y pg_hba.conf ANTES del primer arranque (así arranca una sola vez ya listo para LAN)
$configChangedBeforeStart = $false
if (Test-Path (Join-Path $resolvedDataDir "PG_VERSION")) {
    $configChangedBeforeStart = Configure-PostgresClusterFiles -DataDir $resolvedDataDir -RestrictLocalhostOnly ([bool]$LocalhostOnly)
    Write-InstallLog "Configuracion pre-arranque aplicada en $resolvedDataDir (changed=$configChangedBeforeStart, localhostOnly=$([bool]$LocalhostOnly))"
}

if (-not $activeService -and $pgCtlExe -and (Test-Path (Join-Path $resolvedDataDir "PG_VERSION"))) {
    Write-InstallLog "Servicio postgresql-x64-16 no encontrado; registrando con pg_ctl register..."
    # Nota: NO pasar -P "" en PowerShell 5.1 porque omite argumentos vacíos y desplaza -S auto causando error en pg_ctl
    & $pgCtlExe register -N "postgresql-x64-16" -D "$resolvedDataDir" -U "NT AUTHORITY\NetworkService" -S auto 2>&1 | ForEach-Object { Write-InstallLog "pg_ctl register: $_" }
    if (-not (Get-Service -Name "postgresql-x64-16" -ErrorAction SilentlyContinue)) {
        Write-InstallLog "Intentando registro de servicio con sc.exe create..."
        $scBinPath = "`"$pgCtlExe`" runservice -N `"postgresql-x64-16`" -D `"$resolvedDataDir`" -w"
        $scOut = & sc.exe create "postgresql-x64-16" "binPath= $scBinPath" "obj= NT AUTHORITY\NetworkService" "start= auto" 2>&1
        Write-InstallLog "sc.exe create ExitCode=$LASTEXITCODE Out=$($scOut -join ' ')"
    }
    if (Get-Service -Name "postgresql-x64-16" -ErrorAction SilentlyContinue) {
        $activeService = "postgresql-x64-16"
    }
}

$portAlreadyUp = Test-LocalTcpPortFast -HostName "127.0.0.1" -Port 5432 -TimeoutMs 400
if ($activeService) {
    # Inicio automático y autorecuperación
    sc.exe config $activeService start= auto 2>$null | Out-Null
    sc.exe failure $activeService reset= 86400 actions= restart/5000/restart/10000/restart/20000 2>$null | Out-Null
    if ($portAlreadyUp -and $configChangedBeforeStart) {
        $svcCheck = Get-Service -Name $activeService -ErrorAction SilentlyContinue
        if ($svcCheck -and $svcCheck.Status -eq 'Running') {
            Restart-Service -Name $activeService -Force -ErrorAction SilentlyContinue
        }
    } elseif (-not $portAlreadyUp) {
        $netStartOut = & net start $activeService 2>&1
        Write-InstallLog "net start $activeService ExitCode=$LASTEXITCODE Out=$($netStartOut -join ' ')"
        if ($LASTEXITCODE -ne 0) {
            sc.exe start $activeService 2>$null | Out-Null
        }
    }
}

# Comprobar disponibilidad de puerto 5432 usando TcpClient rápido (<400ms por intento, UI siempre viva)
Update-UiStatus -Progress 85 -Message "Esperando disponibilidad en puerto de datos 5432..." -Step 3 -StepStatus "Verificando..."

$portOk = $false
for ($i = 1; $i -le 10; $i++) {
    $portOk = Test-LocalTcpPortFast -HostName "127.0.0.1" -Port 5432 -TimeoutMs 400
    if ($portOk) { break }
    # Si el servicio ya quedó detenido (falló en Sandbox), no perder tiempo esperando los 10 ciclos
    if ($i -ge 3 -and $activeService) {
        $svcNow = Get-Service -Name $activeService -ErrorAction SilentlyContinue
        if ($svcNow -and $svcNow.Status -eq 'Stopped') { break }
    }
    Start-ResponsiveSleep -Milliseconds 350
}

# Fallback directo 100% INVISIBLE con postgres.exe vía CreateProcessW (sin pg_ctl start -> CERO ventanas cmd.exe y CERO herencia de pipes NSIS)
if (-not $portOk -and $pgServerExe -and (Test-Path $pgServerExe) -and (Test-Path (Join-Path $resolvedDataDir "PG_VERSION"))) {
    Write-InstallLog "Puerto 5432 inactivo tras servicio Windows; iniciando postgres.exe directamente en modo oculto desacoplado..."
    Update-UiStatus -Progress 87 -Message "Iniciando motor PostgreSQL 16 en segundo plano..." -Step 3 -StepStatus "Iniciando..."
    try {
        $directPid = Start-PostgresDirectHidden -PostgresExe $pgServerExe -DataDir $resolvedDataDir
        Write-InstallLog "postgres.exe lanzado oculto/desacoplado con PID=$directPid"
    } catch {
        Write-InstallLog "Error lanzando postgres.exe directo: $($_.Exception.Message)"
    }
    for ($j = 1; $j -le 20; $j++) {
        $portOk = Test-LocalTcpPortFast -HostName "127.0.0.1" -Port 5432 -TimeoutMs 400
        if ($portOk) { break }
        Start-ResponsiveSleep -Milliseconds 350
    }
}

if ($portOk) {
    Update-UiStatus -Progress 90 -Message "Puerto 5432 en línea y listo para recibir peticiones." -Step 3 -StepStatus "Activo (5432)" -StepColor "#34D399"
} else {
    $pgLogFiles = @(Get-ChildItem -Path $resolvedDataDir -Recurse -Filter "*.log" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First 2)
    foreach ($pgServerLog in $pgLogFiles) {
        Get-Content $pgServerLog.FullName -Tail 10 -ErrorAction SilentlyContinue | ForEach-Object { Write-InstallLog "PG-SERVER-LOG($($pgServerLog.Name)): $_" }
    }
    Update-UiStatus -Progress 90 -Message "No se detectó puerto 5432 activo tras iniciar PostgreSQL." -Step 3 -StepStatus "Sin puerto" -StepColor "#EF4444"
    Start-ResponsiveSleep -Milliseconds 2500
    Release-InstallerResources
    exit 1
}

# ------------------------------------------------------------------------------
# PASO 4: CREAR / VERIFICAR BASE DE DATOS 'americanpos'
# ------------------------------------------------------------------------------
Update-UiStatus -Progress 92 -Message "Verificando base de datos 'americanpos'..." -Step 4 -StepStatus "Verificando..."

$createdb = "C:\Program Files\PostgreSQL\16\bin\createdb.exe"
if (!(Test-Path $createdb)) {
    $createdb = Get-ChildItem "C:\Program Files\PostgreSQL\*\bin\createdb.exe" -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty FullName
}

if ($createdb -and (Test-Path $createdb)) {
    $env:PGPASSWORD = $effectiveDbPassword
    $createDbOut = & $createdb -U postgres -h 127.0.0.1 -p 5432 -E UTF8 americanpos 2>&1
    $createDbExit = $LASTEXITCODE
    $env:PGPASSWORD = ""
    $createDbText = ($createDbOut -join ' ')
    Write-InstallLog "createdb americanpos ExitCode=$createDbExit Out=$createDbText"
    $alreadyExists = ($createDbText -match 'already exists|ya existe')
    if ($createDbExit -ne 0 -and -not $alreadyExists) {
        Update-UiStatus -Progress 92 -Message "Error preparando la base de datos 'americanpos' (código $createDbExit)." -Step 4 -StepStatus "Error" -StepColor "#EF4444"
        Start-ResponsiveSleep -Milliseconds 2500
        Release-InstallerResources
        exit 1
    }
    Update-UiStatus -Progress 95 -Message "Base de datos 'americanpos' preparada con éxito." -Step 4 -StepStatus "Lista" -StepColor "#34D399"
} else {
    Update-UiStatus -Progress 95 -Message "Cluster de datos listo para inicialización de esquemas." -Step 4 -StepStatus "Listo" -StepColor "#34D399"
}

# ------------------------------------------------------------------------------
# PASO 5: CONFIGURAR ACCESO DE RED LOCAL (LAN), FIREWALL Y CREDENCIAL INICIAL
# ------------------------------------------------------------------------------
Update-UiStatus -Progress 96 -Message "Habilitando puertos en Firewall de Windows (perfil Privado)..."

try {
    # 1. Reglas de entrada de Firewall restringidas a redes privadas y subred local
    if (-not $LocalhostOnly) {
        New-NetFirewallRule -DisplayName "Isaac POS - PostgreSQL Database" -Direction Inbound -Protocol TCP -LocalPort 5432 -RemoteAddress LocalSubnet -Profile Private -Action Allow -ErrorAction SilentlyContinue | Out-Null
    }
    New-NetFirewallRule -DisplayName "Isaac POS - Express API" -Direction Inbound -Protocol TCP -LocalPort 3005, 5005, 8080 -RemoteAddress LocalSubnet -Profile Private -Action Allow -ErrorAction SilentlyContinue | Out-Null
    New-NetFirewallRule -DisplayName "Isaac POS - LAN P2P Discovery" -Direction Inbound -Protocol UDP -LocalPort 41234 -RemoteAddress LocalSubnet -Profile Private -Action Allow -ErrorAction SilentlyContinue | Out-Null
} catch {
    if (-not $LocalhostOnly) {
        netsh advfirewall firewall add rule name="Isaac POS - PostgreSQL" dir=in action=allow protocol=TCP localport=5432 remoteip=localsubnet profile=private 2>$null | Out-Null
    }
    netsh advfirewall firewall add rule name="Isaac POS - Express API" dir=in action=allow protocol=TCP localport=3005,5005,8080 remoteip=localsubnet profile=private 2>$null | Out-Null
}

# 2. Asegurar configuración LAN también en instalaciones preexistentes si no se aplicó antes
$dataDirs = @(
    $resolvedDataDir,
    "C:\Program Files\PostgreSQL\16\data",
    "C:\Program Files\PostgreSQL\17\data",
    "C:\Program Files\PostgreSQL\15\data"
) | Select-Object -Unique

foreach ($dDir in $dataDirs) {
    if ($dDir -and (Test-Path (Join-Path $dDir "PG_VERSION"))) {
        $needsLateRestart = Configure-PostgresClusterFiles -DataDir $dDir -RestrictLocalhostOnly ([bool]$LocalhostOnly)
        if ($needsLateRestart) {
            $svcObj = if ($activeService) { Get-Service -Name $activeService -ErrorAction SilentlyContinue } else { $null }
            if ($svcObj -and $svcObj.Status -eq 'Running') {
                Write-InstallLog "Reiniciando servicio Windows '$activeService' para aplicar configuración LAN..."
                Restart-Service -Name $activeService -Force -ErrorAction SilentlyContinue
            } elseif ($pgCtlExe -and (Test-Path $pgCtlExe) -and $pgServerExe -and (Test-Path $pgServerExe)) {
                Write-InstallLog "Recargando motor PostgreSQL en modo oculto (pg_ctl stop + Start-PostgresDirectHidden)..."
                & $pgCtlExe stop -D "$dDir" -m fast -w -t 15 2>$null | Out-Null
                Start-ResponsiveSleep -Milliseconds 300
                $null = Start-PostgresDirectHidden -PostgresExe $pgServerExe -DataDir $dDir
            }
            for ($r = 1; $r -le 12; $r++) {
                if (Test-LocalTcpPortFast -HostName "127.0.0.1" -Port 5432 -TimeoutMs 400) { break }
                Start-ResponsiveSleep -Milliseconds 300
            }
        }
        break
    }
}

# 3. Escribir configuración inicial de servidor en db-config.json (UTF-8 SIN BOM; cifrado con DPAPI en 1er arranque por DbConfigManager)
try {
    $appDataTarget = if (-not [string]::IsNullOrWhiteSpace($UserDataDir)) { $UserDataDir } else { Join-Path $env:APPDATA "isaac-pos" }
    if (!(Test-Path $appDataTarget)) { New-Item -Path $appDataTarget -ItemType Directory -Force 2>$null | Out-Null }
    $cfgJsonPath = Join-Path $appDataTarget "db-config.json"
    if (($installedFresh -or !(Test-Path $cfgJsonPath)) -and -not [string]::IsNullOrWhiteSpace($effectiveDbPassword)) {
        $serverConfigObj = [PSCustomObject]@{
            mode = "server"
            dialect = "postgres"
            host = "127.0.0.1"
            port = 5432
            database = "americanpos"
            user = "postgres"
            password = $effectiveDbPassword
        }
        $cfgJsonText = $serverConfigObj | ConvertTo-Json
        [System.IO.File]::WriteAllText($cfgJsonPath, $cfgJsonText, $utf8NoBomWriter)
        # Si escribimos en el perfil del usuario actual (sin cambio de cuenta UAC), restringir permisos; si viene de otro perfil vía -UserDataDir, preservar acceso del dueño del directorio
        if ([string]::IsNullOrWhiteSpace($UserDataDir) -or ($appDataTarget -like "$($env:APPDATA)*")) {
            & icacls.exe $cfgJsonPath /inheritance:r /grant:r "*S-1-5-18:F" "*S-1-5-32-544:F" "${env:USERNAME}:F" 2>$null | Out-Null
        }
        Write-InstallLog "db-config.json escrito en $cfgJsonPath (installedFresh=$installedFresh)"
    }
} catch {
    Write-InstallLog "Aviso escribiendo db-config.json: $($_.Exception.Message)"
}



# ------------------------------------------------------------------------------
# FINALIZACIÓN EXITOSA (sin MessageBox modal bloqueante que trabe NSIS ni Electron)
# ------------------------------------------------------------------------------
if (-not [string]::IsNullOrWhiteSpace($generatedRandomPassword)) {
    Write-InstallLog "Credencial segura de PostgreSQL guardada en %APPDATA%\isaac-pos\db-config.json (se cifrará con DPAPI en el primer arranque de Isaac POS)."
}

Update-UiStatus -Progress 100 -Message "¡PostgreSQL 16 configurado con éxito! Iniciando Isaac POS..."
Write-ProgressSnapshot -Done
Start-ResponsiveSleep -Milliseconds 600
Release-InstallerResources
exit 0
