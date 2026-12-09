#!/usr/bin/env bash
# Build the macOS arm64 app for release v<version>: build, sign with Developer ID, notarize, staple,
# then package Rootlore.app.tar.gz, sign it with the updater key, and write latest.json (Mac only).
# Run it in a Terminal window on the Mac that has the Developer ID certificate (codesign needs the
# logged-in session, so it does not work over ssh). It never prints secret values.
#
#   curl -fsSLo /tmp/build-mac-release.sh https://raw.githubusercontent.com/tanakaisworking/rootlore/main/scripts/build-mac-release.sh && bash /tmp/build-mac-release.sh 0.0.17
#
# Arguments: <version> [commit on main, default: main]
# Reads: ~/.tauri/rootlore-updater.key (updater key, ROOTLORE_UPDATER_KEY overrides),
#        ~/.hermes/secrets/apple-signing.env (APPLE_API_KEY = .p8 path, APPLE_API_KEY_ID, APPLE_API_ISSUER,
#        optional APPLE_SIGNING_IDENTITY). Without the API key it notarizes with the rekinote-notarize profile.
# Writes: ~/Downloads/rootlore-release-v<version>/ (ROOTLORE_RELEASE_DIR overrides) with
#        Rootlore.app.tar.gz, Rootlore.app.tar.gz.sig, latest.json, release-notes.md, COMMIT.
# Publishing is a separate step (desktop/README.md).
set -euo pipefail

version=${1:?Usage: build-mac-release.sh <version> [commit]}
ref=${2:-main}
repo=tanakaisworking/rootlore
key_file=${ROOTLORE_UPDATER_KEY:-$HOME/.tauri/rootlore-updater.key}
apple_env=$HOME/.hermes/secrets/apple-signing.env
out=${ROOTLORE_RELEASE_DIR:-$HOME/Downloads/rootlore-release-v$version}
[[ $out == /* ]] || out=$PWD/$out

fail() { echo "Stopped: $*" >&2; exit 1; }

[[ $(uname -sm) == "Darwin arm64" ]] || fail "run this on an Apple silicon Mac"
[[ -s $key_file ]] || fail "updater key not found at $key_file"
[[ ! -e $out ]] || fail "$out already exists; move it away first"
if [[ -d /opt/homebrew/opt/node@24/bin ]]; then PATH=/opt/homebrew/opt/node@24/bin:$PATH; fi
if [[ -d $HOME/.cargo/bin ]]; then PATH=$HOME/.cargo/bin:$PATH; fi
[[ $(node -p 'process.versions.node.split(".")[0]') == 24 ]] || fail "Node 24 is required"
command -v cargo >/dev/null || fail "cargo is required"

# Not secret: the certificate name. The env file may set it; otherwise codesign picks the Developer ID certificate.
if [[ -z ${APPLE_SIGNING_IDENTITY:-} && -f $apple_env ]]; then
  APPLE_SIGNING_IDENTITY=$(set -a; . "$apple_env"; printf '%s' "${APPLE_SIGNING_IDENTITY:-}")
fi
identity=${APPLE_SIGNING_IDENTITY:-Developer ID Application}

work=$(mktemp -d "${TMPDIR:-/tmp}/rootlore-release.XXXXXX")
trap 'rm -rf "$work"' EXIT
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

echo "==> tauri build (signing as: $identity)"
(cd desktop && env -u APPLE_API_KEY -u APPLE_API_KEY_ID -u APPLE_API_ISSUER -u APPLE_API_KEY_PATH \
  -u APPLE_ID -u APPLE_PASSWORD -u APPLE_TEAM_ID \
  APPLE_SIGNING_IDENTITY="$identity" TAURI_SIGNING_PRIVATE_KEY="$key_file" TAURI_SIGNING_PRIVATE_KEY_PASSWORD="" \
  npx tauri build --bundles app)
app=$work/src/desktop/src-tauri/target/release/bundle/macos/Rootlore.app
codesign --verify --deep --strict "$app"
codesign -dv "$app" 2>&1 | grep -q '^Authority=Developer ID Application' ||
  fail "the app is not signed with a Developer ID certificate"

echo "==> Notarizing"
ditto -c -k --keepParent "$app" "$work/Rootlore.zip"
status=$(
  set -a; if [[ -f $apple_env ]]; then . "$apple_env"; fi; set +a
  if [[ -n ${APPLE_API_KEY:-} && -n ${APPLE_API_KEY_ID:-} && -n ${APPLE_API_ISSUER:-} ]]; then
    xcrun notarytool submit "$work/Rootlore.zip" --key "$APPLE_API_KEY" --key-id "$APPLE_API_KEY_ID" \
      --issuer "$APPLE_API_ISSUER" --wait --timeout 30m --output-format json
  else
    xcrun notarytool submit "$work/Rootlore.zip" --keychain-profile rekinote-notarize --wait --timeout 30m \
      --output-format json
  fi | node -e 'let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
    const j = JSON.parse(s); console.log(j.status + " " + j.id); })'
) || fail "notarytool did not finish"
echo "Notarization: $status"
[[ $status == Accepted* ]] || fail "notarization was not accepted (xcrun notarytool log <id> shows why)"
xcrun stapler staple "$app" >/dev/null
xcrun stapler validate "$app" >/dev/null
spctl -a -t exec -vv "$app" 2>&1 | grep -q 'source=Notarized Developer ID' || fail "Gatekeeper does not accept the app"

echo "==> Packaging"
# Put everything together in the work directory and move it to $out only after every check passes,
# so a failed run never leaves a signed archive or a partial latest.json where it could be published.
stage=$work/out
mkdir "$stage"
# Rebuild the archive from the stapled app and sign it again; the one from tauri build has no ticket.
# Use Python's tarfile: macOS tar stores extended attributes as PAX headers, and the updater then fails
# to unpack the archive with a ._Rootlore.app error.
(cd "$(dirname "$app")" && python3 -c 'import sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as t: t.add("Rootlore.app")' "$stage/Rootlore.app.tar.gz")
(cd desktop && npx tauri signer sign --private-key-path "$key_file" -p "" --app-version "$version" \
  "$stage/Rootlore.app.tar.gz" >/dev/null)
packed=$(tar -xOzf "$stage/Rootlore.app.tar.gz" Rootlore.app/Contents/Info.plist |
  plutil -extract CFBundleShortVersionString raw -o - -)
[[ $packed == "$version" ]] || fail "the archive contains version $packed"
cargo run --quiet --locked --manifest-path cli/Cargo.toml --example verify_desktop_update -- \
  "$stage/Rootlore.app.tar.gz" "$version"
cp "$work/release-notes.md" "$stage/release-notes.md"
node scripts/desktop-release-manifest.mjs "$stage" "$stage/release-notes.md" --mac-only > "$work/latest.json"
mv "$work/latest.json" "$stage/latest.json"
echo "$commit" > "$stage/COMMIT"
mkdir -p "$(dirname "$out")"
mv "$stage" "$out"

echo "==> Done: $out (version $version, commit $commit)"
shasum -a 256 "$out/Rootlore.app.tar.gz"
