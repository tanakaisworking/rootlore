# Windows: rootlore sync install から uninstall までを、インストールしたアプリの CLI で通しで確かめる（CI の使い捨て Windows 用）。
# 1. sync install が HKCU\...\Run に「conhost.exe --headless "<bin\rootlore.exe>" sync run」を書き、常駐を窓なしで起こす
# 2. 同期フォルダの編集が GitHub に届き、GitHub の変更が手元に来る（改行は LF のまま、未送信 0）
# 3. ログインをまねて Run の値をそのまま新しいコンソールで起こしても、窓が出ない。2回起こしても常駐は1つ
# 4. 大きすぎるノートでトースト通知が出る（通知の履歴に残る）
# 5. sync uninstall で登録が消えて常駐が止まる。アプリのアンインストールも登録を消す
# GitHub へは、トークンでつないだアプリの中継（http://127.0.0.1:37420/v）を通す。書くのは使い捨てのブランチだけ。
param(
    [Parameter(Mandatory)][string]$Repository,
    [Parameter(Mandatory)][string]$Branch
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or !$env:ROOTLORE_GITHUB_TOKEN -or $Repository -ne $env:GITHUB_REPOSITORY -or $Branch -cnotmatch '^rootlore-ci-note-\d+-\d+-[a-f0-9]{32}$') {
    throw 'This check requires a disposable Actions runner and the temporary branch of this run'
}

$installDir = Join-Path $env:LOCALAPPDATA 'Rootlore'
$application = Join-Path $installDir 'rootlore-desktop.exe'
$cli = Join-Path $installDir 'bin\rootlore.exe'
$dataDir = Join-Path $env:APPDATA 'jp.hibachi.rootlore'
$connection = Join-Path $dataDir 'connection.json'
$session = Join-Path $env:APPDATA 'rootlore\session'
$syncLog = Join-Path $env:LOCALAPPDATA 'jp.hibachi.rootlore\logs\sync.log'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$runName = 'app.rootlore.sync'
$approvedKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$appId = 'jp.hibachi.rootlore'
$local = 'http://127.0.0.1:37420'
$repoApi = "$local/v/api/gh/repos/$Repository/git"
$folder = Join-Path $env:RUNNER_TEMP "rootlore-sync-$([guid]::NewGuid().ToString('N'))"
foreach ($path in @($connection, $session)) { if (Test-Path $path) { throw "The test requires a clean profile: $path exists" } }

Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class RootloreWin {
    delegate bool EnumProc(IntPtr hwnd, IntPtr param);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr param);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    public static uint[] VisibleWindowProcesses() {
        var pids = new List<uint>();
        EnumWindows((hwnd, param) => { if (IsWindowVisible(hwnd)) { uint pid; GetWindowThreadProcessId(hwnd, out pid); pids.Add(pid); } return true; }, IntPtr.Zero);
        return pids.ToArray();
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct StartupInfo { public int cb; public string reserved, desktop, title; public int x, y, xSize, ySize, xChars, yChars, fill, flags; public short show, reserved2; public IntPtr reserved3, input, output, error; }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr process, thread; public int pid, tid; }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern bool CreateProcessW(string app, StringBuilder commandLine, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string dir, ref StartupInfo si, out ProcessInfo pi);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
    // Explorer がログインのときに Run の値を起こすのと同じく、コマンドラインをそのまま渡し、コンソールのプログラムには新しいコンソールを与える
    public static int StartLikeLogin(string commandLine) {
        var si = new StartupInfo(); si.cb = Marshal.SizeOf(si);
        ProcessInfo pi;
        const uint CREATE_NEW_CONSOLE = 0x10;
        if (!CreateProcessW(null, new StringBuilder(commandLine), IntPtr.Zero, IntPtr.Zero, false, CREATE_NEW_CONSOLE, IntPtr.Zero, null, ref si, out pi)) {
            throw new System.ComponentModel.Win32Exception();
        }
        CloseHandle(pi.process); CloseHandle(pi.thread);
        return pi.pid;
    }
}
"@

function Invoke-Cli([string[]]$Arguments, [int[]]$Ok = @(0)) {
    $output = & $cli @Arguments 2>&1 | Out-String
    if ($Ok -notcontains $LASTEXITCODE) { throw "rootlore $($Arguments -join ' ') exited with $($LASTEXITCODE): $output" }
    $output
}

function Get-SyncStatus { Invoke-Cli @('sync', 'status', '--json') @(0, 3) | ConvertFrom-Json }

function Get-Daemons {
    @(Get-CimInstance Win32_Process -Filter "Name = 'rootlore.exe'" | Where-Object { $_.CommandLine -match 'sync\s+run' })
}

function Wait-Until([scriptblock]$Condition, [int]$Seconds, [string]$Message) {
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        $value = & $Condition
        if ($value) { return $value }
        Start-Sleep -Milliseconds 500
    }
    throw $Message
}

# 新しく出た、見えている窓を持つプロセス（$Before にないもの）
function Get-NewWindows([uint32[]]$Before) {
    @([RootloreWin]::VisibleWindowProcesses() | Sort-Object -Unique | Where-Object { $Before -notcontains $_ } | ForEach-Object {
        $p = Get-Process -Id $_ -ErrorAction SilentlyContinue
        if ($p) { "$($p.ProcessName) ($_)" }
    })
}

function Read-Note([string]$Path) {
    $tree = Invoke-RestMethod "$repoApi/trees/$Branch" -TimeoutSec 30
    $entry = $tree.tree | Where-Object { $_.path -ceq $Path -and $_.type -eq 'blob' }
    if (!$entry) { return $null }
    $blob = Invoke-RestMethod "$repoApi/blobs/$($entry.sha)" -TimeoutSec 30
    [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($blob.content))
}

function Save-Note([string]$Path, [string]$Content) {
    $file = @{ path = $Path; content = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Content)); baseSha = $null }
    $body = @{ files = @($file) } | ConvertTo-Json -Depth 4
    $null = Invoke-RestMethod "$local/v/api/gh/commit" -Method Post -ContentType 'application/json' -Headers @{ 'X-Rootlore-Repo' = $Repository } -Body $body -TimeoutSec 60
}

# 通知の履歴の件数。WinRT は Windows PowerShell 5.1 でしか読めない（PowerShell 7 からは呼べない）
function Get-ToastCount {
    $script = "[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]; " +
        "@([Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory('$appId')).Count"
    $count = & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command $script
    if ($LASTEXITCODE -ne 0) { throw "Could not read the notification history: $count" }
    [int]($count | Select-Object -Last 1)
}

$app = $null
try {
    New-Item -ItemType Directory $dataDir -Force | Out-Null
    @{ mode = 'token'; repo = $Repository; branch = $Branch } | ConvertTo-Json | Set-Content $connection
    $app = Start-Process -FilePath $application -PassThru
    $null = Wait-Until { try { (Invoke-RestMethod "$local/v/.config" -TimeoutSec 2).connected } catch { $false } } 30 'Rootlore did not connect to the repository'
    # アプリは起動のたびに、同梱の CLI を bin\rootlore.exe に写す（cli_path.rs）
    $null = Wait-Until { Test-Path -LiteralPath $cli } 30 'The app did not put rootlore.exe in bin'
    $env:ROOTLORE_URL = "$local/v"
    New-Item -ItemType Directory (Split-Path $session) -Force | Out-Null
    Set-Content -LiteralPath $session -Value 'ci' -NoNewline

    $null = Invoke-Cli @('sync', 'init', $folder)
    $readme = Join-Path $folder 'README.md'
    if (!(Test-Path -LiteralPath $readme)) { throw 'sync init did not bring README.md' }
    if ([IO.File]::ReadAllText($readme) -cne (Read-Note 'README.md')) { throw 'README.md differs from GitHub after sync init (line endings or content)' }
    Write-Output "sync init brought the notes into the folder with GitHub's line endings"

    # 1. 登録と、窓なしの起動
    $before = [RootloreWin]::VisibleWindowProcesses()
    $null = Invoke-Cli @('sync', 'install')
    $expected = '"' + (Join-Path $env:SystemRoot 'System32\conhost.exe') + '" --headless "' + $cli + '" sync run'
    $value = (Get-ItemProperty -LiteralPath $runKey -Name $runName).$runName
    if ($value -ne $expected) { throw "Unexpected Run entry: $value (expected $expected)" }
    $null = Wait-Until { (Get-SyncStatus).daemon -eq 'running' } 30 'sync install did not start the daemon'
    if ((Get-Daemons).Count -ne 1) { throw "Expected one sync run process, found $((Get-Daemons).Count)" }
    Start-Sleep -Seconds 2
    $windows = Get-NewWindows $before
    if ($windows) { throw "sync install opened a window: $($windows -join ', ')" }
    Write-Output "sync install wrote the Run entry and started one daemon without a window: $value"

    # もう一度 install すると、動いている常駐を止めて起こし直す。タスクマネージャーで無効にされた印も消す
    $firstPid = (Get-Daemons)[0].ProcessId
    New-Item -Path $approvedKey -Force | Out-Null
    New-ItemProperty -Path $approvedKey -Name $runName -PropertyType Binary -Value ([byte[]](3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)) -Force | Out-Null
    $null = Invoke-Cli @('sync', 'install')
    $null = Wait-Until { $d = Get-Daemons; $d.Count -eq 1 -and $d[0].ProcessId -ne $firstPid -and (Get-SyncStatus).daemon -eq 'running' } 30 'A second sync install did not replace the running daemon'
    if ((Get-ItemProperty -LiteralPath $approvedKey).PSObject.Properties.Name -contains $runName) { throw 'sync install left the Task Manager disabled mark' }
    Write-Output 'A second sync install replaced the running daemon and turned the entry back on in Task Manager'

    # 2. 手元の編集が GitHub に届き、GitHub の変更が手元に来る
    $lf = [string][char]10
    $pushed = "# Rootlore CI$lf$($lf)Written in the synced folder on Windows$lf"
    [IO.File]::WriteAllText((Join-Path $folder 'rootlore-ci-sync.md'), $pushed)
    $null = Wait-Until { (Read-Note 'rootlore-ci-sync.md') -ceq $pushed } 60 'The edit in the synced folder did not reach GitHub'
    Write-Output 'An edit in the synced folder reached GitHub with LF line endings'
    $pulled = "# Rootlore CI$lf$($lf)Written on GitHub$lf"
    Save-Note 'rootlore-ci-pull.md' $pulled
    $pulledFile = Join-Path $folder 'rootlore-ci-pull.md'
    $null = Wait-Until { (Test-Path -LiteralPath $pulledFile) -and [IO.File]::ReadAllText($pulledFile) -ceq $pulled } 120 'A change on GitHub did not reach the synced folder'
    $null = Wait-Until { (Get-SyncStatus).pending -eq 0 } 30 'Files are still pending after syncing both ways'
    Write-Output 'A change on GitHub reached the folder unchanged, and nothing is left to send'

    # 3. ログインをまねる: 常駐を止め、Run の値をそのまま起こす
    foreach ($daemon in Get-Daemons) { Stop-Process -Id $daemon.ProcessId -Force }
    $null = Wait-Until { (Get-SyncStatus).daemon -eq 'stopped' } 20 'The daemon did not stop'
    # 窓の見張りが効くことを先に確かめる（新しいコンソールで起こしたコンソールのプログラムは窓を出す）
    $before = [RootloreWin]::VisibleWindowProcesses()
    $control = [RootloreWin]::StartLikeLogin('"' + $env:SystemRoot + '\System32\PING.EXE" -n 6 127.0.0.1')
    try {
        $null = Wait-Until { Get-NewWindows $before } 5 'The window check did not see the console of a plain console program'
    } finally {
        Stop-Process -Id $control -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 1
    $before = [RootloreWin]::VisibleWindowProcesses()
    $null = [RootloreWin]::StartLikeLogin($value)
    $null = Wait-Until { (Get-SyncStatus).daemon -eq 'running' } 30 'The Run entry did not start the daemon'
    Start-Sleep -Seconds 3
    $windows = Get-NewWindows $before
    if ($windows) { throw "The Run entry opened a window: $($windows -join ', ')" }
    Write-Output 'The Run entry started the daemon at a simulated login without a window'
    $first = (Get-Daemons)[0].ProcessId
    $null = [RootloreWin]::StartLikeLogin($value)
    $null = Wait-Until { Select-String -LiteralPath $syncLog -Pattern 'already-running' -Quiet } 30 'A second start did not report already-running'
    Start-Sleep -Seconds 2
    $daemons = Get-Daemons
    if ($daemons.Count -ne 1 -or $daemons[0].ProcessId -ne $first) { throw "A second start left $($daemons.Count) daemons" }
    $edited = "# Rootlore CI$lf$($lf)Edited after the simulated login$lf"
    [IO.File]::WriteAllText((Join-Path $folder 'rootlore-ci-sync.md'), $edited)
    $null = Wait-Until { (Read-Note 'rootlore-ci-sync.md') -ceq $edited } 60 'The edit after the simulated login did not reach GitHub'
    Write-Output 'A second start exited and left the running daemon alone; edits still reach GitHub'

    # 4. トースト通知（1MB を超えるノートは送らずに知らせる）
    $toasts = Get-ToastCount
    [IO.File]::WriteAllText((Join-Path $folder 'rootlore-ci-large.md'), ('x' * 1100000))
    $null = Wait-Until { Select-String -LiteralPath $syncLog -Pattern 'notify kind=limit' -Quiet } 60 'The daemon did not announce the oversized note'
    $null = Wait-Until { (Get-ToastCount) -gt $toasts } 30 'The toast did not reach the notification history'
    if (Select-String -LiteralPath $syncLog -Pattern 'notify-failed' -Quiet) { throw 'The toast failed to start' }
    Remove-Item -LiteralPath (Join-Path $folder 'rootlore-ci-large.md')
    Write-Output 'The daemon showed a toast as Rootlore'
    if (!(Select-String -LiteralPath $syncLog -Pattern 'start version=' -Quiet)) { throw "The log at $syncLog has no start line" }
    if (Select-String -LiteralPath $syncLog -Pattern 'rootlore-ci-' -Quiet) { throw 'The log contains a file name' }
    Write-Output "The log is at $syncLog and holds no file names"

    # 5. 外す
    $null = Invoke-Cli @('sync', 'uninstall')
    if ((Get-ItemProperty -LiteralPath $runKey).PSObject.Properties.Name -contains $runName) { throw 'sync uninstall left the Run entry' }
    $null = Wait-Until { (Get-Daemons).Count -eq 0 } 15 'sync uninstall did not stop the daemon'
    if ((Get-SyncStatus).daemon -ne 'stopped') { throw 'sync status does not show the daemon as stopped' }
    Write-Output 'sync uninstall removed the Run entry and stopped the daemon'

    # アプリのアンインストールも、登録を外して常駐を止める（windows/hooks.nsh）
    $null = Invoke-Cli @('sync', 'install')
    $null = Wait-Until { (Get-Daemons).Count -eq 1 } 30 'sync install did not start the daemon again'
    Stop-Process -Id $app.Id -ErrorAction SilentlyContinue
    $null = $app.WaitForExit(20000)
    $app = $null
    $uninstall = Start-Process -FilePath (Join-Path $installDir 'uninstall.exe') -ArgumentList '/S', "_?=$installDir" -Wait -PassThru
    if ($uninstall.ExitCode -ne 0) { throw "The app uninstaller exited with $($uninstall.ExitCode)" }
    if ((Get-ItemProperty -LiteralPath $runKey).PSObject.Properties.Name -contains $runName) { throw 'Uninstalling the app left the Run entry' }
    $null = Wait-Until { (Get-Daemons).Count -eq 0 } 15 'Uninstalling the app did not stop the daemon'
    Write-Output 'Uninstalling the app removed the Run entry and stopped the daemon'
} finally {
    if (Test-Path -LiteralPath $cli) { & $cli sync uninstall 2>&1 | Out-Null }
    foreach ($daemon in Get-Daemons) { Stop-Process -Id $daemon.ProcessId -Force -ErrorAction SilentlyContinue }
    Remove-ItemProperty -LiteralPath $runKey -Name $runName -ErrorAction SilentlyContinue
    if ($app) {
        Stop-Process -Id $app.Id -ErrorAction SilentlyContinue
        $null = $app.WaitForExit(20000)
    }
    if (Test-Path -LiteralPath $syncLog) { Write-Output '--- sync.log ---'; Get-Content -LiteralPath $syncLog -Tail 40 }
    foreach ($path in @($connection, $session)) { if (Test-Path $path) { Remove-Item -LiteralPath $path } }
    Remove-Item Env:ROOTLORE_URL -ErrorAction SilentlyContinue
}

