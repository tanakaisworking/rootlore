#!/usr/bin/env bash
set -euo pipefail

usage='Usage: bash scripts/publish-desktop-release.sh WINDOWS_RUN_ID MAC_ASSET_DIR APPROVED_NOTES.md'
windows_run=${1:?$usage}
assets=${2:?$usage}
notes=${3:?$usage}
repo=tanakaisworking/rootlore
commit=$(git rev-parse HEAD)
git fetch origin main
if ! git merge-base --is-ancestor "$commit" FETCH_HEAD || [[ -n $(git status --porcelain --untracked-files=no) ]]; then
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
tag="v$version"
mac=Rootlore.app.tar.gz
windows="Rootlore_${version}_x64-setup.exe"

verify_release_tag() {
  local refs tag_commit
  refs=$(git ls-remote "https://github.com/$repo.git" "refs/tags/$tag" "refs/tags/$tag^{}")
  tag_commit=$(awk -v ref="refs/tags/$tag" '
    $2 == ref { direct = $1 }
    $2 == ref "^{}" { peeled = $1 }
    END { print (peeled == "" ? direct : peeled) }
  ' <<< "$refs")
  if [[ -z $tag_commit && $1 == allow-missing ]]; then
    return
  fi
  if [[ $tag_commit != "$commit" ]]; then
    echo "Expected $tag to point to $commit (found ${tag_commit:-no tag})." >&2
    return 1
  fi
}

verify_release_tag allow-missing
mac_version=$(tar -xOzf "$assets/$mac" Rootlore.app/Contents/Info.plist |
  plutil -extract CFBundleShortVersionString raw -o - -)
if [[ $mac_version != "$version" ]]; then
  echo "The Mac archive contains version $mac_version, expected $version." >&2
  exit 1
fi

cargo run --quiet --locked --manifest-path cli/Cargo.toml --example verify_desktop_update -- "$assets/$mac"
cargo run --quiet --locked --manifest-path cli/Cargo.toml --example verify_desktop_update -- "$assets/$windows" "$version"

# Carry the standalone CLI manifest forward. Keep the app as the latest release.
previous=$(gh release view --repo "$repo" --json tagName --jq .tagName)
if ! jq -ne --arg old "${previous#v}" --arg new "$version" '
  def stable: test("^[0-9]+\\.[0-9]+\\.[0-9]+$");
  def parts: split(".") | map(tonumber);
  ($old | stable) and ($new | stable) and (($new | parts) >= ($old | parts))
' >/dev/null; then
  echo "Release $tag must not precede the current stable release $previous." >&2
  exit 1
fi
gh release download "$previous" --repo "$repo" --pattern cli-latest.json --dir "$assets" --clobber
jq -e '.version and (.platforms | length > 0)' "$assets/cli-latest.json" >/dev/null

files=("$assets/$mac" "$assets/$mac.sig" "$assets/$windows" "$assets/$windows.sig" "$manifest" "$assets/cli-latest.json")
if existing=$(gh release view "$tag" --repo "$repo" --json isDraft,targetCommitish); then
  if ! jq -e --arg commit "$commit" '.targetCommitish == $commit' <<< "$existing" >/dev/null; then
    echo "Existing release $tag targets a different commit." >&2
    exit 1
  fi
  if jq -e '.isDraft' <<< "$existing" >/dev/null; then
    gh release upload "$tag" --repo "$repo" --clobber "${files[@]}"
  fi
else
  gh release create "$tag" --repo "$repo" --target "$commit" --draft \
    --title "Rootlore $version" --notes-file "$notes" "${files[@]}"
fi

draft=$(gh release view "$tag" --repo "$repo" --json isDraft,assets)
for file in "${files[@]}"; do
  digest=$(shasum -a 256 "$file")
  jq -e --arg asset "${file##*/}" --arg digest "sha256:${digest%% *}" \
    'any(.assets[]; .name == $asset and .digest == $digest)' <<< "$draft" >/dev/null
done
if jq -e '.isDraft' <<< "$draft" >/dev/null; then
  verify_release_tag allow-missing
  gh release edit "$tag" --repo "$repo" --draft=false --latest --notes-file "$notes"
fi

verify_release_tag required
latest_url="https://github.com/$repo/releases/latest/download/latest.json"
windows_url=$(jq -er '.platforms["windows-x86_64"].url' "$manifest")
curl -fsSL --retry 3 --retry-all-errors "$latest_url" | cmp "$manifest" -
curl -fsSL --retry 3 --retry-all-errors "$windows_url" | cmp "$assets/$windows" -
