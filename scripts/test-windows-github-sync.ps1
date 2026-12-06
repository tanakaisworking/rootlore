param(
    [Parameter(Mandatory)][string]$Repository,
    [Parameter(Mandatory)][string]$Ref,
    [switch]$WriteNote
)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or !$env:ROOTLORE_GITHUB_TOKEN -or
    $Repository -ne $env:GITHUB_REPOSITORY -or $Ref -notmatch '^[a-f0-9]{40}$') {
    throw 'This check requires a disposable Actions runner and the checked-out repository and commit'
}

$application = Join-Path $env:LOCALAPPDATA 'Rootlore/rootlore-desktop.exe'
$dataDir = Join-Path $env:APPDATA 'jp.hibachi.rootlore'
$connection = Join-Path $dataDir 'connection.json'
if (Test-Path $connection) { throw 'The test requires a clean connection profile' }
New-Item -ItemType Directory $dataDir -Force | Out-Null
$local = 'http://127.0.0.1:37420'
$github = "$local/v/api/gh"
$repoApi = "$github/repos/$Repository/git"

function Read-Note([string]$Path, [string]$Branch) {
    $tree = Invoke-RestMethod "$repoApi/trees/$Branch" -TimeoutSec 30
    $entry = $tree.tree | Where-Object { $_.path -ceq $Path -and $_.type -eq 'blob' }
    if (!$entry -or $entry.sha -notmatch '^[a-f0-9]{40}$') { throw "The GitHub tree did not contain $Path" }
    $blob = Invoke-RestMethod "$repoApi/blobs/$($entry.sha)" -TimeoutSec 30
    if ($blob.sha -ne $entry.sha) { throw 'The installed app returned a different GitHub blob' }
    @{ sha = $blob.sha; content = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($blob.content)) }
}

function Save-Note([string]$Path, [string]$Content, $BaseSha) {
    $file = @{ path = $Path; content = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Content)); baseSha = $BaseSha }
    $body = @{ files = @($file) } | ConvertTo-Json -Depth 4
    $result = Invoke-RestMethod "$github/commit" -Method Post -ContentType 'application/json' `
        -Headers @{ 'X-Rootlore-Repo' = $Repository } -Body $body -TimeoutSec 60
    if ($result.files[0].path -cne $Path -or $result.files[0].sha -notmatch '^[a-f0-9]{40}$') {
        throw "Rootlore did not confirm the saved file $Path"
    }
    $result.files[0].sha
}

$branch = $Ref
$deleteRef = $null
$createdSha = $null
$initialNote = "# Rootlore CI`n`nOriginal note`n"
$editedNote = "# Rootlore CI`n`nEdited note after restarting`n"

try {
    if ($WriteNote) {
        if ($env:GITHUB_ACTOR -ne $env:GITHUB_REPOSITORY_OWNER -or $env:GITHUB_TRIGGERING_ACTOR -ne $env:GITHUB_REPOSITORY_OWNER) {
            throw 'Only the repository owner can start the live edit check'
        }
        $branch = "rootlore-ci-note-$([guid]::NewGuid().ToString('N'))"
        $refsApi = "https://api.github.com/repos/$Repository/git/refs"
        $headers = @{ Authorization = "Bearer $env:ROOTLORE_GITHUB_TOKEN"; Accept = 'application/vnd.github+json' }
        $refBody = @{ ref = "refs/heads/$branch"; sha = $Ref } | ConvertTo-Json
        $null = Invoke-RestMethod $refsApi -Method Post -ContentType 'application/json' -Headers $headers -Body $refBody -TimeoutSec 30
        $deleteRef = "$refsApi/heads/$branch"
        Write-Output "Created temporary GitHub branch $branch"
    }
    @{ mode = 'token'; repo = $Repository; branch = $branch } | ConvertTo-Json | Set-Content $connection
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
            if (!$config.connected -or $configuredRepo -ne $Repository -or $config.githubRepo.branch -ne $branch) {
                throw "Rootlore did not load the saved repository on launch $launch"
            }
            if (!$WriteNote) {
                $note = Read-Note 'README.md' $branch
                if ($note.content -notmatch 'Rootlore') { throw 'Rootlore did not return the GitHub Markdown note' }
                Write-Output "Read README.md from GitHub through the installed app on launch $launch"
            } elseif ($launch -eq 1) {
                $createdSha = Save-Note 'rootlore-ci-note.md' $initialNote $null
                Write-Output 'Saved a new note to the temporary GitHub branch'
            } else {
                $saved = Read-Note 'rootlore-ci-note.md' $branch
                if ($saved.sha -cne $createdSha -or $saved.content -cne $initialNote) { throw 'The saved note did not reload after restarting' }
                $editedSha = Save-Note 'rootlore-ci-note.md' $editedNote $saved.sha
                $edited = Read-Note 'rootlore-ci-note.md' $branch
                if ($edited.sha -cne $editedSha -or $edited.content -cne $editedNote) { throw 'The edit did not synchronize to GitHub' }
                Write-Output 'Reloaded the saved note after restarting and verified the edit on GitHub'
            }
        } finally {
            Stop-Process -Id $app.Id -ErrorAction SilentlyContinue
            if (!$app.WaitForExit(20000)) { throw 'Rootlore did not stop' }
        }
    }
} finally {
    if ($deleteRef) {
        $null = Invoke-RestMethod $deleteRef -Method Delete -Headers $headers -TimeoutSec 30
        Write-Output 'Removed the temporary GitHub branch'
    }
    if (Test-Path $connection) { Remove-Item -LiteralPath $connection }
}
