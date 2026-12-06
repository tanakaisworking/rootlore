param(
    [Parameter(Mandatory)][string]$Repository,
    [Parameter(Mandatory)][string]$Ref
)

$ErrorActionPreference = 'Stop'
if (!$env:CI -or !$env:ROOTLORE_GITHUB_TOKEN) { throw 'Use this check on a disposable runner with a read-only GitHub token' }

$application = Join-Path $env:LOCALAPPDATA 'Rootlore/rootlore-desktop.exe'
$dataDir = Join-Path $env:APPDATA 'jp.hibachi.rootlore'
$connection = Join-Path $dataDir 'connection.json'
if (Test-Path $connection) { throw 'The test requires a clean connection profile' }
New-Item -ItemType Directory $dataDir -Force | Out-Null
@{ mode = 'token'; repo = $Repository; branch = $Ref } | ConvertTo-Json | Set-Content $connection
$local = 'http://127.0.0.1:37420'
$api = "$local/v/api/gh/repos/$Repository/git"

try {
    foreach ($launch in 1..2) {
        $app = Start-Process -FilePath $application -PassThru
        try {
            $deadline = (Get-Date).AddSeconds(30)
            do {
                $app.Refresh()
                if ($app.HasExited) { throw "Rootlore exited with $($app.ExitCode)" }
                try { $config = Invoke-RestMethod "$local/v/.config" -TimeoutSec 2 } catch { $config = $null }
                if ($config) { break }
                Start-Sleep -Milliseconds 500
            } while ((Get-Date) -lt $deadline)

            $configuredRepo = "$($config.githubRepo.owner)/$($config.githubRepo.repo)"
            if (!$config.connected -or $configuredRepo -ne $Repository -or $config.githubRepo.branch -ne $Ref) {
                throw "Rootlore did not load the saved repository on launch $launch"
            }
            $tree = Invoke-RestMethod "$api/trees/$Ref" -TimeoutSec 30
            $note = $tree.tree | Where-Object { $_.path -eq 'README.md' -and $_.type -eq 'blob' }
            if (!$note -or $note.sha -notmatch '^[a-f0-9]{40}$') { throw 'The GitHub tree did not contain README.md' }
            $blob = Invoke-RestMethod "$api/blobs/$($note.sha)" -TimeoutSec 30
            $markdown = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($blob.content))
            if ($blob.sha -ne $note.sha -or $markdown -notmatch 'Rootlore') { throw 'Rootlore did not return the GitHub Markdown note' }
            Write-Output "Read README.md from GitHub through the installed app on launch $launch"
        } finally {
            Stop-Process -Id $app.Id -ErrorAction SilentlyContinue
            if (!$app.WaitForExit(20000)) { throw 'Rootlore did not stop' }
        }
    }
} finally {
    Remove-Item -LiteralPath $connection
}
