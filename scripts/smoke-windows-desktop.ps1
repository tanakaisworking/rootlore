# Run on a clean Windows test machine with PowerShell 7.
param(
    [Parameter(Mandatory)][string]$Installer,
    [string]$LogPath
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$installDir = Join-Path $env:LOCALAPPDATA 'Rootlore'
$application = Join-Path $installDir 'rootlore-desktop.exe'

if (Test-Path -LiteralPath $installDir) { throw "Expected a clean installation. Found $installDir" }
$setup = (Resolve-Path -LiteralPath $Installer).Path
$install = Start-Process -FilePath $setup -ArgumentList '/S' -Wait -PassThru
if ($install.ExitCode -ne 0) { throw "Silent installation exited with $($install.ExitCode)" }

$cli = Join-Path $installDir 'rootlore-cli.exe'
$cliVersion = & $cli --version
if ($LASTEXITCODE -ne 0 -or "$cliVersion" -notmatch '(?m)^rootlore \d+\.\d+\.\d+') {
    throw "Installed CLI did not report its version: $cliVersion"
}
Write-Output "Installed CLI: $cliVersion"

Add-Type -Namespace Rootlore -Name Native -MemberDefinition @'
[DllImport("ntdll.dll")] public static extern int NtSuspendProcess(IntPtr process);
[DllImport("ntdll.dll")] public static extern int NtResumeProcess(IntPtr process);
'@
$link = 'rootlore://open?repo=owner/repo&page=hello.md'

$logStart = if ($LogPath -and (Test-Path -LiteralPath $LogPath)) { @(Get-Content -LiteralPath $LogPath).Count } else { 0 }
function Get-LogCount([string]$Stage) {
    @(Get-Content -LiteralPath $LogPath -ErrorAction SilentlyContinue | Select-Object -Skip $logStart |
        Select-String -SimpleMatch ('"stage":"' + $Stage + '"')).Count
}
function Get-LinkProcess {
    @(Get-Process -Name 'rootlore-desktop' -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $app.Id -and $_.Path -eq $application })
}
# The app refuses this link (it is not connected), so each delivery writes one line to the log.
function Assert-LinkCount([int]$Expected, [int]$Seconds, [string]$When) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while (((Get-LogCount 'page-link-other-repository') -lt $Expected -or (Get-LinkProcess)) -and (Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 250
    }
    $app.Refresh()
    $count = Get-LogCount 'page-link-other-repository'
    if ($count -ne $Expected -or $app.HasExited -or (Get-LinkProcess)) {
        Write-Output "Links received: $count of $Expected; app exited: $($app.HasExited)"
        Get-Process -Name 'rootlore-desktop' -ErrorAction SilentlyContinue | Select-Object Id, StartTime | Format-Table | Out-String | Write-Output
        Get-Content -LiteralPath $LogPath -Tail 25 -ErrorAction SilentlyContinue
        throw "A rootlore:// link opened $When did not reach the app exactly once as a single instance"
    }
}

$app = Start-Process -FilePath $application -WorkingDirectory $installDir -PassThru
$download = New-TemporaryFile
try {
    if ($LogPath) {
        # Open a link in the middle of startup. The app holds this mutex until startup ends (startup_gate.rs), so pausing
        # the app while it holds the mutex guarantees that the link arrives too early, however fast the machine is.
        $appHandle = $app.Handle
        $starting = $null
        $deadline = (Get-Date).AddSeconds(60)
        while (![Threading.Mutex]::TryOpenExisting('jp.hibachi.rootlore-starting', [ref]$starting)) {
            if ($app.HasExited) { throw "Installed Rootlore exited during startup with $($app.ExitCode)" }
            if ((Get-Date) -ge $deadline) { throw 'Installed Rootlore did not begin its startup' }
        }
        if ([Rootlore.Native]::NtSuspendProcess($appHandle) -ne 0) { throw 'Could not pause Rootlore' }
        try {
            if ($starting.WaitOne(0)) {
                $starting.ReleaseMutex()
                throw 'Rootlore finished starting before the test could pause it'
            }
            Start-Process -FilePath $link
            $deadline = (Get-Date).AddSeconds(30)
            while (!(Get-LinkProcess) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 100 }
            # The single-instance plugin gives up on a busy app after 10 seconds, which used to lose the link.
            Start-Sleep -Seconds 12
            if (!(Get-LinkProcess)) { throw 'The process carrying the link did not wait for startup to finish' }
        } finally {
            $starting.Dispose()
            $null = [Rootlore.Native]::NtResumeProcess($appHandle)
        }
    }

    $deadline = (Get-Date).AddSeconds(60)
    do {
        $app.Refresh()
        if ($app.HasExited) { throw "Installed Rootlore exited during startup with $($app.ExitCode)" }
        if ($app.MainWindowHandle -ne [IntPtr]::Zero) { break }
        Start-Sleep -Milliseconds 500
    } while ((Get-Date) -lt $deadline)
    if ($app.MainWindowHandle -eq [IntPtr]::Zero) { throw 'Installed Rootlore did not open a window' }

    $assets = [ordered]@{
        '/v/' = 'index.html'
        '/v/.client/client.js' = '.client/client.js'
        '/v/.client/main.css' = '.client/main.css'
        '/v/service_worker.js' = 'service_worker.js'
        '/v/_base_fs/manifest.json' = '_base_fs/manifest.json'
    }
    foreach ($asset in $assets.GetEnumerator()) {
        $uri = "http://127.0.0.1:37420$($asset.Key)"
        $file = Join-Path $installDir "frontend/$($asset.Value)"
        $expected = Get-FileHash -LiteralPath $file
        Invoke-WebRequest -Uri $uri -TimeoutSec 10 -MaximumRedirection 0 -OutFile $download.FullName
        if ((Get-FileHash -LiteralPath $download.FullName).Hash -ne $expected.Hash) {
            throw "$uri did not serve the installed frontend file $file"
        }
        Write-Output "Verified $uri"
    }
    $manifest = Get-Content -LiteralPath (Join-Path $installDir 'frontend/_base_fs/manifest.json') -Raw | ConvertFrom-Json
    if (!$manifest -or $manifest[0].name -notlike 'Library/Std/*') { throw 'The bundled standard library manifest is empty or invalid' }

    if ($LogPath) {
        $deadline = (Get-Date).AddSeconds(60)
        while (!(Get-LogCount 'ready') -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
        if (!(Get-LogCount 'ready')) { throw 'Installed Rootlore did not finish starting' }
        Assert-LinkCount 1 15 'during startup'
        Write-Output 'Verified a rootlore:// link opened during startup'
        Start-Process -FilePath $link
        Assert-LinkCount 2 15 'after startup'
        Write-Output 'Verified a rootlore:// link opened after startup'
    }
} finally {
    Stop-Process -Id $app.Id -ErrorAction SilentlyContinue
    $null = $app.WaitForExit(20000)
    Remove-Item -LiteralPath $download.FullName
}
