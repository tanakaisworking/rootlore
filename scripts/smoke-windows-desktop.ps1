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

$app = Start-Process -FilePath $application -WorkingDirectory $installDir -PassThru
$download = New-TemporaryFile
try {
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
        $lineCount = if (Test-Path -LiteralPath $LogPath) { @(Get-Content -LiteralPath $LogPath).Count } else { 0 }
        Start-Process -FilePath 'rootlore://open?repo=owner/repo&page=hello.md'
        $deadline = (Get-Date).AddSeconds(15)
        do {
            Start-Sleep -Milliseconds 500
            $received = Get-Content -LiteralPath $LogPath -ErrorAction SilentlyContinue |
                Select-Object -Skip $lineCount | Select-String '"stage":"page-link-other-repository"'
            $running = @(Get-Process -Name 'rootlore-desktop' -ErrorAction SilentlyContinue | Where-Object Path -eq $application)
            if ($received -and $running.Count -eq 1 -and $running[0].Id -eq $app.Id) { break }
        } while ((Get-Date) -lt $deadline)
        if (!$received -or $running.Count -ne 1 -or $running[0].Id -ne $app.Id) {
            Write-Output "Link received: $([bool]$received); app processes: $($running.Count)"
            Get-Process -Name 'rootlore-desktop' -ErrorAction SilentlyContinue | Select-Object Id, StartTime | Format-Table | Out-String | Write-Output
            Get-Content -LiteralPath $LogPath -Tail 25 -ErrorAction SilentlyContinue
            throw 'The rootlore:// link did not reach the running app as a single instance'
        }
        Write-Output 'Verified rootlore:// forwarding to the running app'
    }
} finally {
    Stop-Process -Id $app.Id -ErrorAction SilentlyContinue
    $null = $app.WaitForExit(20000)
    Remove-Item -LiteralPath $download.FullName
}
