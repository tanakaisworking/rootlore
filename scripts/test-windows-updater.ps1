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
    # The popup would stay open and block closing the window; the quit-time install is what this test checks.
    $env:ROOTLORE_UPDATE_PROMPT = 'off'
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

    # The installer's Restart Manager force-kills every process holding the exe open,
    # so do not open the exe from this script while the installer runs (issue #61).
    Write-Output 'Waiting for the update installer to finish'
    $started = Get-Date
    $deadline = $started.AddSeconds(90)
    $installerSeen = $false
    do {
        Start-Sleep -Milliseconds 500
        $installer = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'Rootlore-*-installer' })
        if ($installer.Count -gt 0) { $installerSeen = $true }
        elseif ($installerSeen -or ((Get-Date) - $started).TotalSeconds -ge 30) { break }
    } while ((Get-Date) -lt $deadline)
    $installedHash = if (Test-Path $installedApp) { (Get-FileHash $installedApp -ErrorAction SilentlyContinue).Hash }
    if ($installedHash -ne $expectedHash) {
        Write-Output "Installer seen: $installerSeen"
        Get-Process | Where-Object { $_.ProcessName -like 'Rootlore-*' -or $_.ProcessName -like 'rootlore-*' } | Select-Object Id, ProcessName | Format-Table | Out-String | Write-Output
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
