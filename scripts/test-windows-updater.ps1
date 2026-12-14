# Use the packaged app and Tauri updater against an isolated, disposable update feed.
param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][string]$LogPath
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $true
$target = 'x86_64-pc-windows-msvc'
$version = (Get-Content desktop/src-tauri/tauri.conf.json -Raw | ConvertFrom-Json).version
$originalVersion = '0.0.0'
$fixture = Join-Path $env:RUNNER_TEMP ([guid]::NewGuid())
$feed = New-Item -Type Directory (Join-Path $fixture 'feed') -Force
$feedPort = '37422'
$installerUrl = "http://127.0.0.1:$feedPort"
$installDir = Join-Path $env:LOCALAPPDATA 'Rootlore'
$installedApp = Join-Path $installDir 'rootlore-desktop.exe'
$keyPath = Join-Path $fixture 'updater.key'
$expectedHash = (Get-FileHash $installedApp).Hash
$updateFile = Join-Path $feed 'Rootlore-setup.exe'
Copy-Item $Installer $updateFile

npm --prefix desktop run tauri -- signer generate --password= --write-keys $keyPath | Out-Null
$env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content $keyPath -Raw).Trim()
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = ''
try {
    npm --prefix desktop run tauri -- signer sign --app-version $version $updateFile | Out-Null
} finally {
    Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY
    Remove-Item Env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD -ErrorAction SilentlyContinue
}
@{
    version = $version
    platforms = @{
        'windows-x86_64' = @{
            signature = (Get-Content "$updateFile.sig" -Raw).Trim()
            url = "$installerUrl/Rootlore-setup.exe"
        }
    }
} | ConvertTo-Json -Depth 4 | Set-Content (Join-Path $feed 'latest.json')

# Keep the production updater config intact. Only the older test build uses this feed and key.
$override = Join-Path $fixture 'tauri.test.conf.json'
@{
    version = $originalVersion
    bundle = @{ createUpdaterArtifacts = $false }
    plugins = @{
        updater = @{
            pubkey = (Get-Content "$keyPath.pub" -Raw).Trim()
            endpoints = @("$installerUrl/latest.json")
            dangerousInsecureTransportProtocol = $true
            requireSignedVersion = $true
        }
    }
} | ConvertTo-Json -Depth 5 | Set-Content $override
npm --prefix desktop run tauri -- build --target $target --bundles nsis --config $override -- --locked

$oldInstaller = "desktop/src-tauri/target/$target/release/bundle/nsis/Rootlore_${originalVersion}_x64-setup.exe"
$uninstall = Start-Process (Join-Path $installDir 'uninstall.exe') -ArgumentList '/S' -Wait -PassThru
if ($uninstall.ExitCode -ne 0 -or (Test-Path $installedApp)) { throw 'Could not uninstall the smoke-test version' }
$install = Start-Process (Resolve-Path $oldInstaller) -ArgumentList '/S' -Wait -PassThru
if ($install.ExitCode -ne 0 -or !(Test-Path $installedApp)) { throw 'Could not install the older version' }
if ((Get-FileHash $installedApp).Hash -eq $expectedHash) { throw 'The test requires two distinct applications' }

$server = Start-Process python -ArgumentList '-m', 'http.server', $feedPort, '--bind', '127.0.0.1' -WorkingDirectory $feed -PassThru
try {
    $existingLogLines = if (Test-Path $LogPath) { @(Get-Content $LogPath).Count } else { 0 }
    $app = Start-Process $installedApp -PassThru
    $deadline = (Get-Date).AddSeconds(70)
    do {
        Start-Sleep -Milliseconds 500
        $downloaded = Test-Path $LogPath
        if ($downloaded) {
            $downloaded = Get-Content $LogPath | Select-Object -Skip $existingLogLines | Select-String '"stage":"update-downloaded"'
        }
        $app.Refresh()
        if ($app.HasExited) { throw 'Rootlore exited while downloading the update' }
    } until ($downloaded -or (Get-Date) -ge $deadline)
    if (!$downloaded) { throw 'Rootlore did not download and verify the signed update' }
    if (!$app.CloseMainWindow()) { throw 'Could not close the Rootlore window to trigger update installation' }
    if (!$app.WaitForExit(20000)) { throw 'Rootlore did not exit after the window was closed' }
    if ($app.ExitCode -ne 0) { throw "Rootlore exited with $($app.ExitCode)" }

    # While it runs, the update installer force-closes every process that has rootlore-desktop.exe open
    # (Tauri's NSIS CheckIfAppIsRunning: Restart Manager with RmForceShutdown in passive mode).
    # Hashing the file during that check terminated this script with no message, so read it only after the installer exits.
    Write-Output 'Waiting for the update installer to finish'
    # The updater starts the installer before the app exits, so it should be running now. If not, the name below is out of date
    # (tauri-plugin-updater names it {app}-{version}-installer.exe) or the install never started; say so instead of failing silently later.
    if (!(Get-Process -Name 'Rootlore-*-installer' -ErrorAction SilentlyContinue)) {
        Write-Warning 'No Rootlore-*-installer process was found after Rootlore exited'
    }
    $deadline = (Get-Date).AddSeconds(90)
    do {
        Start-Sleep -Milliseconds 500
        $installers = @(Get-Process -Name 'Rootlore-*-installer' -ErrorAction SilentlyContinue)
    } until ($installers.Count -eq 0 -or (Get-Date) -ge $deadline)
    if ($installers.Count -ne 0) { throw 'The update installer did not finish within 90 seconds' }
    # Another process (for example antivirus) may still hold the new file for a moment, so retry the read briefly.
    $installedHash = $null
    for ($attempt = 0; $attempt -lt 5 -and !$installedHash; $attempt++) {
        if ($attempt) { Start-Sleep -Seconds 1 }
        $installedHash = if (Test-Path $installedApp) { (Get-FileHash $installedApp -ErrorAction SilentlyContinue).Hash }
    }
    if ($installedHash -ne $expectedHash) {
        if (Test-Path $installedApp) { (Get-Item $installedApp).VersionInfo | Select-Object FileVersion, ProductVersion }
        Get-ChildItem $env:TEMP -Directory -Filter '*-updater-*' | Select-Object Name
        throw 'The installed application did not match the setup executable used in the smoke test.'
    }
    Write-Output "Rootlore installed the signed update to $version on quit"
} finally {
    Stop-Process -Id $server.Id -ErrorAction SilentlyContinue
    if ($app -and !$app.HasExited) { Stop-Process -Id $app.Id -ErrorAction SilentlyContinue }
    if (Test-Path $LogPath) { Get-Content $LogPath -Tail 25 }
}
