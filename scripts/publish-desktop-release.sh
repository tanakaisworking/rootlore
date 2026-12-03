#!/usr/bin/env bash
set -euo pipefail

usage='Usage: bash scripts/publish-desktop-release.sh WINDOWS_RUN_ID MAC_ASSET_DIR APPROVED_NOTES.md'
windows_run=${1:?$usage}
assets=${2:?$usage}
notes=${3:?$usage}
repo=tanakaisworking/rootlore
commit=$(git rev-parse HEAD)
git fetch origin main
if ! git merge-base --is-ancestor "$commit" FETCH_HEAD || ! git diff --quiet HEAD -- desktop scripts silverbullet; then
  echo 'Use a clean checkout of the approved commit from main.' >&2
  exit 1
fi

run=$(gh run view "$windows_run" --repo "$repo" --json workflowName,headSha,headBranch,event,conclusion)
if ! jq -e --arg commit "$commit" '
  .workflowName == "Windows Desktop" and .headSha == $commit and .headBranch == "main" and
  .event == "workflow_dispatch" and .conclusion == "success"
' <<< "$run" >/dev/null; then
  echo 'Use the successful signed Windows workflow run from the same main commit.' >&2
  exit 1
fi
gh run download "$windows_run" --repo "$repo" --name rootlore-windows-x64 --dir "$assets"

manifest="$assets/latest.json"
manifest_json=$(node scripts/desktop-release-manifest.mjs "$assets" "$notes")
printf '%s\n' "$manifest_json" > "$manifest"
version=$(jq -er '.version' "$manifest")
windows="Rootlore_${version}_x64-setup.exe"

# Carry the standalone CLI manifest forward. Keep the app as the latest release.
previous=$(gh release view --repo "$repo" --json tagName --jq .tagName)
gh release download "$previous" --repo "$repo" --pattern cli-latest.json --dir "$assets" --clobber
jq -e '.version and (.platforms | length > 0)' "$assets/cli-latest.json" >/dev/null

gh release create "v$version" --repo "$repo" --target "$commit" --latest \
  --title "Rootlore $version" --notes-file "$notes" \
  "$assets/Rootlore.app.tar.gz" "$assets/Rootlore.app.tar.gz.sig" \
  "$assets/$windows" "$assets/$windows.sig" "$manifest" "$assets/cli-latest.json"

latest_url="https://github.com/$repo/releases/latest/download/latest.json"
windows_url=$(jq -er '.platforms["windows-x86_64"].url' "$manifest")
curl -fsSL --retry 3 "$latest_url" | cmp "$manifest" -
curl -fsSL --retry 3 "$windows_url" | cmp "$assets/$windows" -
