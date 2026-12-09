#!/usr/bin/env bash
# Build the macOS arm64 app for release v<version> on the Mac mini: build, sign with Developer ID, notarize,
# staple, then package Rootlore.app.tar.gz, sign it with the updater key, and write latest.json (Mac only).
# Publishing is a separate step (desktop/README.md). It never prints secret values.
#
#   bash scripts/build-mac-release.sh 0.0.17 <commit on main>
#
# Arguments: <version> [commit on main, default: main]
# Secrets come from ~/.hermes/secrets/rootlore-release.env (ROOTLORE_RELEASE_ENV overrides), with Tauri's names:
#   TAURI_SIGNING_PRIVATE_KEY, TAURI_SIGNING_PRIVATE_KEY_PASSWORD   updater key
#   APPLE_CERTIFICATE (base64 .p12), APPLE_CERTIFICATE_PASSWORD, APPLE_SIGNING_IDENTITY   Developer ID
#   APPLE_API_KEY (key ID), APPLE_API_ISSUER, APPLE_API_KEY_PATH (.p8)   App Store Connect API key
# Tauri imports the certificate into a temporary keychain for the build; the login keychain is not used.
# Writes ~/Downloads/rootlore-release-v<version>/ (ROOTLORE_RELEASE_DIR overrides): Rootlore.app.tar.gz,
# Rootlore.app.tar.gz.sig, latest.json, release-notes.md, COMMIT.
set -euo pipefail

version=${1:?Usage: build-mac-release.sh <version> [commit]}
ref=${2:-main}
repo=tanakaisworking/rootlore
secrets=${ROOTLORE_RELEASE_ENV:-$HOME/.hermes/secrets/rootlore-release.env}
out=${ROOTLORE_RELEASE_DIR:-$HOME/Downloads/rootlore-release-v$version}
[[ $out == /* ]] || out=$PWD/$out

fail() { echo "Stopped: $*" >&2; exit 1; }
# Runs a command with the secrets loaded only into its own environment.
with_secrets() { (set -a; . "$secrets"; set +a; "$@"); }

[[ $(uname -sm) == "Darwin arm64" ]] || fail "run this on an Apple silicon Mac"
[[ -f $secrets ]] || fail "secrets file not found: $secrets"
missing=$(with_secrets bash -c 'for v in TAURI_SIGNING_PRIVATE_KEY APPLE_CERTIFICATE APPLE_CERTIFICATE_PASSWORD \
  APPLE_SIGNING_IDENTITY APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH; do [[ -n ${!v:-} ]] || printf "%s " "$v"; done')
[[ -z $missing ]] || fail "missing in $secrets: $missing"
[[ ! -e $out ]] || fail "$out already exists; move it away first"
if [[ -d /opt/homebrew/opt/node@24/bin ]]; then PATH=/opt/homebrew/opt/node@24/bin:$PATH; fi
if [[ -d $HOME/.cargo/bin ]]; then PATH=$HOME/.cargo/bin:$PATH; fi
[[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || fail "Node 24 is required"
command -v cargo >/dev/null || fail "cargo is required"

work=$(mktemp -d "${TMPDIR:-/tmp}/rootlore-release.XXXXXX")
# Assembled next to $out and renamed only after every check passes, so a failed run never leaves a signed
# archive or a partial latest.json where it could be published.
stage=$out.partial
trap 'rm -rf "$work" "$stage"' EXIT
echo "==> Fetching $repo"
git clone --quiet "https://github.com/$repo.git" "$work/src"
cd "$work/src"
commit=$(git rev-parse --verify --quiet "origin/$ref^{commit}" || git rev-parse --verify "$ref^{commit}") ||
  fail "unknown commit $ref"
git merge-base --is-ancestor "$commit" origin/main || fail "$commit is not on main"
git checkout --quiet --detach "$commit"
echo "==> Building $commit"

conf_version=$(node -p 'require("./desktop/src-tauri/tauri.conf.json").version')
[[ $conf_version == "$version" ]] || fail "tauri.conf.json is $conf_version, expected $version"
# The About box and error reports read the Cargo version.
cargo_version=$(sed -n 's/^version = "\(.*\)"$/\1/p' desktop/src-tauri/Cargo.toml | head -1)
[[ $cargo_version == "$version" ]] || fail "desktop/src-tauri/Cargo.toml is $cargo_version, expected $version"
# The release notes come from the top entry of the in-app Update History (English, then Japanese).
node --input-type=module -e '
  const { releases } = await import("./silverbullet/client/vault_web_releases.ts");
  const top = releases[0];
  if (top.version !== process.argv[1]) throw new Error("Update History starts with " + top.version);
  console.log([...top.en.map((l) => "- " + l), "", ...top.ja.map((l) => "- " + l)].join("\n"));
' "$version" > "$work/release-notes.md"

npm ci --no-audit --no-fund --loglevel=error
npm ci --prefix silverbullet --no-audit --no-fund --loglevel=error
npm ci --prefix desktop --no-audit --no-fund --loglevel=error
npm run build:desktop
# Finder, Archive Utility and tar write non-ASCII file names in NFD when they unpack a download, so the code
# signature must seal NFD names, or a downloaded copy fails Gatekeeper. APFS opens a file under either form.
python3 - desktop/frontend <<'PY'
import os, sys, unicodedata
for root, dirs, files in os.walk(sys.argv[1], topdown=False):
    for name in dirs + files:
        nfd = unicodedata.normalize("NFD", name)
        if nfd != name:
            os.rename(os.path.join(root, name), os.path.join(root, nfd))
PY

echo "==> tauri build"
# Leave out the API key so tauri build does not notarize; this script notarizes once, below.
build_app() {
  unset APPLE_API_KEY APPLE_API_ISSUER APPLE_API_KEY_PATH APPLE_ID APPLE_PASSWORD APPLE_TEAM_ID
  cd desktop && npx tauri build --bundles app
}
with_secrets build_app
app=$work/src/desktop/src-tauri/target/release/bundle/macos/Rootlore.app
codesign --verify --deep --strict "$app"
codesign -dvv "$app" 2>&1 | grep '^Authority=Developer ID Application' >/dev/null ||
  fail "the app is not signed with a Developer ID certificate"

echo "==> Notarizing"
ditto -c -k --keepParent "$app" "$work/Rootlore.zip"
notarize() {
  xcrun notarytool submit "$work/Rootlore.zip" --key "$APPLE_API_KEY_PATH" --key-id "$APPLE_API_KEY" \
    --issuer "$APPLE_API_ISSUER" --wait --timeout 30m --output-format json
}
status=$(with_secrets notarize | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
  const j = JSON.parse(s); console.log(j.status + " " + j.id); })') || fail "notarytool did not finish"
echo "Notarization: $status"
[[ $status == Accepted* ]] || fail "notarization was not accepted (xcrun notarytool log <id> shows why)"
xcrun stapler staple "$app" >/dev/null
xcrun stapler validate "$app" >/dev/null
spctl -a -t exec -vv "$app" 2>&1 | grep 'source=Notarized Developer ID' >/dev/null || fail "Gatekeeper does not accept the app"

echo "==> Packaging"
mkdir -p "$(dirname "$out")"
rm -rf "$stage"
mkdir "$stage"
# Rebuild the archive from the stapled app and sign it again; the one from tauri build has no ticket.
# Use Python's tarfile: macOS tar stores extended attributes as PAX headers, and the updater then fails
# to unpack the archive with a ._Rootlore.app error.
(cd "$(dirname "$app")" && python3 -c 'import sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as t: t.add("Rootlore.app")' "$stage/Rootlore.app.tar.gz")
sign_update() { cd desktop && npx tauri signer sign --app-version "$version" "$stage/Rootlore.app.tar.gz" >/dev/null; }
with_secrets sign_update
packed=$(tar -xOzf "$stage/Rootlore.app.tar.gz" Rootlore.app/Contents/Info.plist |
  plutil -extract CFBundleShortVersionString raw -o - -)
[[ $packed == "$version" ]] || fail "the archive contains version $packed"
# Unpack the archive the way a downloaded copy is unpacked and check what a user's Mac checks.
mkdir "$work/unpacked"
tar -xzf "$stage/Rootlore.app.tar.gz" -C "$work/unpacked"
codesign --verify --deep --strict "$work/unpacked/Rootlore.app" || fail "the unpacked archive fails code signing"
xcrun stapler validate "$work/unpacked/Rootlore.app" >/dev/null || fail "the unpacked archive has no notarization ticket"
spctl -a -t exec -vv "$work/unpacked/Rootlore.app" 2>&1 | grep 'source=Notarized Developer ID' >/dev/null ||
  fail "Gatekeeper does not accept the unpacked archive"
cargo run --quiet --locked --manifest-path cli/Cargo.toml --example verify_desktop_update -- \
  "$stage/Rootlore.app.tar.gz" "$version"
cp "$work/release-notes.md" "$stage/release-notes.md"
node scripts/desktop-release-manifest.mjs "$stage" "$stage/release-notes.md" --mac-only > "$work/latest.json"
mv "$work/latest.json" "$stage/latest.json"
echo "$commit" > "$stage/COMMIT"
mv "$stage" "$out"

echo "==> Done: $out (version $version, commit $commit)"
shasum -a 256 "$out/Rootlore.app.tar.gz"
