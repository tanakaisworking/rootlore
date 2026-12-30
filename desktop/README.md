# Rootlore desktop

Rootlore uses Tauri 2 on macOS and Windows x64. It bundles the same interface as the web app, serves it from a local server, and exposes "search" and "read" to AI tools over MCP. The diagnostic log is `~/Library/Logs/rootlore-desktop.log` on macOS and `%LOCALAPPDATA%\jp.hibachi.rootlore\logs\rootlore-desktop.log` on Windows.

The macOS menu lives in `src-tauri/src/menu.rs`. The client reports the UI language and save-button state from `client/vault_web_desktop_menu.ts` through `set_menu_state`. Menu actions pass only allowlisted IDs to existing client commands; cut, copy, and paste use the operating system. Windows shows no menu bar: `set_menu_state` still records the UI language for the app's own status pages and dialogs, the client's shortcuts (`client/vault_web_shortcuts.ts`, and Ctrl+S in the note editor) cover New, Search, Edit, and Settings, WebView2 handles copy, paste, undo, and reload, and updates are checked at startup.

The title bar uses the macOS transparent style and applies the sidebar background color to the NSWindow. It preserves the standard title-bar height and traffic-light position and follows light/dark mode changes.

## Links that open a note

`rootlore://open?repo=<owner>/<name>&page=<path of the note, with .md>` opens that note in the app. `rootlore link <note>` in the CLI prints the link (`page_links` in `cli/src/main.rs`); `src-tauri/src/page_link.rs` reads it. Both use the same rule for which notes a link can open (`cli/src/linkable.rs`), and the CLI, the app and the screen (`silverbullet/client/vault_web_page_link.test.ts`) test it against the same examples (`cli/src/linkable_cases.txt`).

Any web page or app can open a `rootlore://` link, so this link does one thing: bring the window to the front and move the bundled screen to `/v/<note>`. It never writes, runs a command, or leaves the local screen.

- `page` must be one note the screen can address: it ends in `.md`, stays inside the vault (no `..`, empty, or hidden segments), is not a bundled `Library/Std/` page, does not start with a folder the app uses itself (`api`, `_base_fs`, `_headers`), and has no characters the screen would read as a heading, position, or another file (`# @ $ | < >`, a leading `^`, `[[`, an ending like `.png.md` or `.2024.md`). Reserved names are compared ignoring case because the Mac's default filesystem does. The name is percent-encoded per segment before it becomes a URL. A raw `+` in the link is refused, because it can mean a space; the CLI writes it as `%2B`. `rootlore link` refuses the same names, so it never prints a link the app would refuse.
- `repo` must match the connected repository (ignoring case). Otherwise the app opens nothing and says so, so a link that names one vault never opens a same-named note in another. The web app leaves `repo` out when the browser is not signed in (`silverbullet/client/vault_web_open_in_app.ts`); that link means the note in the connected repository, like the web URL it came from. Versions up to 0.0.20 refuse it.
- A refused link shows one message as a sheet on the app window. Further refusals are ignored until that sheet is closed, and quitting the app closes it. If the window cannot be found, no message is shown (`page-link-dialog-no-parent` in the log) rather than a system alert that would outlive the app. It writes `page-link-rejected`, `page-link-other-repository`, or `page-link-not-connected` (no `repo` in the link and the app is not connected yet) to the log; an opened one writes `page-link-open`. The log never contains the link.
- A link that launches the app arrives before the app has set up its handler, so the app opens it from `get_current()` once the window exists.
- A link opened while the app is still starting waits and opens as soon as startup ends. On macOS the system hands it to the starting app, which keeps it for `get_current()`. On Windows it starts a second process, and the single-instance plugin gives up after 10 seconds if the app's main thread is busy, as it can be while WebView2 prepares its first window. So every process first takes the named mutex in `src-tauri/src/startup_gate.rs`, which the app holds until startup ends (`ready` in the log, with the time it took). The second process keeps the link until then. If the app dies while starting, the waiting process becomes the app and opens the link itself. After five minutes it stops waiting and tries the plugin anyway.
- When several links arrive, the app handles each one once, in the order it receives them, so the last one stays on screen. While macOS starts the app, only the last link is kept.
- The note opens by loading its URL, like View → Reload. A draft being edited stays in local storage.
- The Windows installer registers `rootlore://`. A browser callback starts another process briefly, which forwards the URL to the running app. `rootlore://auth` returns to the sign-in attempt started by that app.

## Crash safety

Every entry point the operating system or the page calls (menu, sign-in deep link, navigation, new windows, commands, quit) runs through `src-tauri/src/guard.rs`. A panic there is logged as `recovered-panic` in `~/Library/Logs/rootlore-desktop.log` and the app keeps running; a panic that escapes into Objective-C would make macOS abort the whole app. Work that can fail, such as the network calls after sign-in, runs on its own thread. Shared state uses `guard::lock`, so one failure does not poison every later access. The local server answers each request inside `guard::run`, so one bad request cannot stop it. Keep `panic = "unwind"` in `Cargo.toml`.

## Update distribution

Eight seconds after launch, and every hour after that, the app reads `latest.json` (`src-tauri/src/update.rs`). It wakes every 30 seconds and compares the wall clock with the last check, so a check missed while the Mac slept runs right after it wakes. A failed check is only logged and tried again next time. If a newer version exists, it downloads it in the background and shows a popup, "A new version has been released" (最新版がリリースされています), with the version and two buttons.

- **Update** installs and reopens right away. With unsaved changes it goes through the same "Your changes will be lost" confirmation as quitting (`rootloreQuitRequested`). If the user saves, the app quits, installs, and reopens. If the user goes back (`quit_cancel`), the reopen is cancelled and the app keeps running; the downloaded version is still installed when the app quits, like an unanswered popup.
- **Later** hides the popup for that version until the next launch or until a newer version appears. Only one popup is open at a time.
- If the popup is never answered and the app quits, the downloaded version is installed on quit and the next launch runs it. Installing while the app runs would mix the running build with the new bundled UI.
- Rootlore → Check for Updates… reads the same manifest, always reports the result, and shows the same popup (even for a version the user chose Later for).

Debug builds only: `ROOTLORE_TEST_UPDATE_ENDPOINT`, `ROOTLORE_TEST_UPDATE_PUBKEY` and `ROOTLORE_TEST_UPDATE_ANSWER=update|later` point the check at a fake manifest signed with a test key and answer the popup without showing it (the text goes to the log as `update-prompt-test`). Release builds ignore them. `ROOTLORE_UPDATE_PROMPT=off` (any build) skips the background popup and keeps the install-on-quit; `scripts/test-windows-updater.ps1` sets it because it closes the window to trigger the install.

The first time a new version opens, the app shows Update History (`silverbullet/client/vault_web_releases.ts`). It is also in the Rootlore menu, on the Settings page, and in the command `Vault: Update History`.

- Manifest: `https://github.com/tanakaisworking/rootlore/releases/latest/download/latest.json`, a file attached to the latest app release.
- Before building a release, add its notes (Japanese and English) to the top of `silverbullet/client/vault_web_releases.ts`, with the same version as `src-tauri/tauri.conf.json`.
- To release the app for macOS only (used up to 0.0.17): create a `v<version>` release of `tanakaisworking/rootlore` with `Rootlore.app.tar.gz`, its `.sig`, `latest.json` (this release's download URL and signature), and the current `cli-latest.json`. Mark it as the latest release. The manifest goes live with the release, so attach everything in one step.
- Build the release on the Mac mini once the version bump is on main: `bash scripts/build-mac-release.sh <version> <commit>`, where `<commit>` is that main commit (without it, the script builds the current main). Secrets come from `~/.hermes/secrets/rootlore-release.env` under Tauri's variable names: `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` (updater key), `APPLE_CERTIFICATE` (the Developer ID Application certificate as a base64 `.p12`), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`, and the App Store Connect API key `APPLE_API_KEY` (key ID), `APPLE_API_ISSUER`, `APPLE_API_KEY_PATH` (`.p8`). The file is read as shell, so put each value in single quotes. Tauri puts the certificate in a temporary keychain for the build, so the login keychain is not used. The script stores the bundled UI's non-ASCII file names in NFD (Finder, Archive Utility and `tar` unpack them that way, and the signature must match), builds, signs, notarizes and staples the app, rebuilds `Rootlore.app.tar.gz` with Python's tarfile (macOS `tar` adds extended attributes that the updater cannot unpack), signs it for that version, checks the updater signature, unpacks it with `tar` and checks the code signature, notarization ticket and Gatekeeper, and writes it with `latest.json`, `release-notes.md` (from the top of `vault_web_releases.ts`) and `COMMIT` to `~/Downloads/rootlore-release-v<version>/`. Check that `COMMIT` is the commit you meant, then publish everything in one step, taking `cli-latest.json` from the current latest release:

  ```sh
  dir=~/Downloads/rootlore-release-v<version>
  gh release download --repo tanakaisworking/rootlore --pattern cli-latest.json --dir "$dir" --clobber &&
  test -s "$dir/cli-latest.json" &&
  gh release create v<version> --repo tanakaisworking/rootlore --target "$(cat "$dir/COMMIT")" --latest \
    --title "Rootlore <version>" --notes-file "$dir/release-notes.md" \
    "$dir/Rootlore.app.tar.gz" "$dir/Rootlore.app.tar.gz.sig" "$dir/latest.json" "$dir/cli-latest.json"
  ```
- The Windows app is released from 0.0.18, so releases now ship macOS and Windows together.
- A Mac and Windows release uses this instead of the macOS-only step above. Build from the same approved main commit. Build and sign the macOS arm64 updater as usual. Start the Windows build with `gh workflow run desktop-windows.yml --ref main -f sign_updater=true` and wait for it to finish. Then put `Rootlore.app.tar.gz` and its `.sig` in a fresh directory, and from the approved checkout run `bash scripts/publish-desktop-release.sh "$windows_run_id" "$assets" "$notes"`. It downloads the signed installer from the matching Windows run, prepares the manifest, carries forward `cli-latest.json`, publishes the assets together, and compares the public manifest and Windows installer with the built files.
- Apps up to 0.0.8 read `https://raw.githubusercontent.com/tanakaisworking/rootlore-releases/main/latest.json` instead. That archived repository points them to 0.0.9, which reads the new location.
- Update archives are signed with the updater key. The public key is in `src-tauri/tauri.conf.json` under `plugins.updater.pubkey`, so the app installs only builds signed by the matching private key.

## How the app carries the UI

The app **bundles the UI** instead of loading the hosted site. It copies the output of `npm run build` (`dist/`) into `desktop/frontend/` and ships it inside the app.

- On launch, a local server at `127.0.0.1:37420` serves the bundled UI. `127.0.0.1` is a secure context, so Service Workers work.
- If our server is down, the UI still opens.

### Two ways to connect

| Method | What it does | What it depends on |
| --- | --- | --- |
| Direct token (recommended) | The app calls GitHub directly with a token the user creates | GitHub only |
| GitHub App | Requests go through our server (rootlore.app) | Our server |

Both use the same sign-in screen (`/.auth`). The token field appears only in the locally running app; the client checks whether `/connect/available` exists.

- The desktop stores credentials in the macOS Keychain or Windows Credential Manager. Page JavaScript has no access to them.
- For development and automated checks, set `ROOTLORE_GITHUB_TOKEN` in the app's environment. The app then connects with the direct token and never reads, writes, or deletes Keychain items, so no Keychain prompt appears. The environment variable wins over a token entered in the form and over a previous GitHub App sign-in. The repository still comes from the saved connection (`connection.json`); connect once from the form if there is none. Start the app with the variable in one of these ways:
  - `ROOTLORE_GITHUB_TOKEN="$(gh auth token)" Rootlore.app/Contents/MacOS/rootlore-desktop`
  - `open --env "ROOTLORE_GITHUB_TOKEN=$(gh auth token)" -a Rootlore.app "rootlore://open?repo=…&page=…"` opens a note from a link while the app is not running. `open --env ROOTLORE_GITHUB_TOKEN` without `=value` does not pass the value, and the app falls back to the Keychain.
  - A link clicked in another app starts Rootlore without your shell's environment. For that case the variable must be in the login session's environment (for example `launchctl setenv`), or the app falls back to the Keychain.
- The relay accepts only a fixed set of paths for the connected repository (same as `worker/proxy.ts`). Everything else returns 403.
- Host and Origin are checked so other sites cannot call the relay.

### Build

```sh
npm run build:desktop      # from the repository root; builds dist/ and copies it to desktop/frontend/
cd desktop
npx tauri build --bundles app   # unsigned, for local use
```

The app is about 35 MB (19 MB UI + 15 MB app). After changing the UI, users do not receive it until a new build ships.

On Windows, the **Windows Desktop** workflow builds the per-user NSIS installer with the web UI and `rootlore-cli.exe`. Pull requests run the installed-app smoke checks and test updating from an older installer with a temporary signing key on Windows Server x64. A second job installs the same x64 build on Windows 11 Arm using x64 emulation, checks protocol forwarding, and reads a GitHub Markdown note through the app's local server before and after restarting with a test connection profile and a read-only CI token. Owner-triggered runs on a branch in this repository also save, reopen, and edit a real GitHub note through the installed app on a disposable branch. The workflow uploads the installer as `rootlore-windows-x64`.

## Command-line tool

The app carries the CLI (`cli/`) as `Contents/MacOS/rootlore-cli`. `npm run build:desktop` builds it into `src-tauri/binaries/`, which Tauri bundles through `externalBin`; `cargo run` needs that file too, so run `npm run build:cli` first.

On launch, the app links `~/.local/bin/rootlore` to the bundled CLI (`src-tauri/src/cli_link.rs`), following the same rules as Hermes Desktop:

- If nothing is there, it creates the link. Updating the app then updates the CLI too.
- It never touches a regular file (a CLI installed on its own) or a link that still works.
- It replaces a broken link only when it pointed at a bundled `rootlore-cli`, for example after the app moved.

Deleting the app leaves the link broken. The standalone CLI still installs and works without the app.

On Windows, the installer puts the CLI next to the app as `rootlore-cli.exe` (`%LOCALAPPDATA%\Rootlore`). On launch, the installed app copies it to `bin\rootlore.exe` there whenever the bundled one changes, and appends that `bin` folder to the user's `Path` if it is missing (`src-tauri/src/cli_path.rs`). It keeps the registry value's type, so entries like `%USERPROFILE%\…` still expand, and tells running apps about the change, so new terminals find `rootlore`. Because the folder goes last, a `rootlore` installed on its own earlier in `Path` wins. A running `rootlore.exe` (such as `sync run`) is moved aside instead of overwritten. `cargo run` never changes `Path`: the app does this only when `uninstall.exe` sits next to it. Uninstalling removes `bin` (`src-tauri/windows/hooks.nsh`); the `Path` entry stays, and Windows skips a folder that no longer exists.

## Obsidian sync

Settings → Work with Obsidian sets up a folder that Obsidian can open. Right after someone connects a repository for the first time, the introduction continues with the same setup, one step per screen (`vault_web_obsidian_setup_view.tsx`). Both use one hook for starting sync (`vault_web_obsidian_sync_hook.ts`). The sync itself is the bundled CLI's background process (`rootlore sync run`, started at login by `rootlore sync install`), so it keeps running after the app quits. The app never runs in the background for it.

`src-tauri/src/obsidian_sync.rs` gives these screens a small set of commands. They are allowed only for the bundled screen at `127.0.0.1:37420` (`capabilities/sync.json`), not for rootlore.app.

- The CLI writes its settings before the first download, so having settings doesn't mean the notes are there. `sync_overview` reports whether a round has ever succeeded (`lastPullAt` in `status.json`, or `last_ok_at` in `state.json` while the background process has never run). Until then both screens say the download isn't finished and continue it with `sync once`. When neither file can be read, they don't claim it is unfinished.
- A network location that can't be reached can block for tens of seconds. Checks of the sync folder and of Obsidian's vault list run on their own thread and are given up after 1.2 seconds each. The vault list is compared as text first, and vaults on other network shares are never opened.
- `sync_overview` reads the CLI's `sync.json` and the `status.json` its background process writes (`cli/src/sync/status.rs`). Whether the process runs is decided the same way as the CLI: it holds `daemon.lock`.
- `sync_action` runs one fixed CLI command (`login`, `sync init`, `sync init --dry-run --json`, `sync once`, `install`, `uninstall`, `pause`, `resume`, `config --obsidian on|off`) with an argument array and no shell, one at a time, with a time limit. `sync init` and its dry run accept only the folder picked in the native dialog (`sync_pick_folder`) or the default folder.
- The default folder is `~/Documents/Rootlore/<repository>`. When Documents is synced by another service, or that can't be ruled out, it is `~/Rootlore/<repository>` instead, so two services never sync the same files. On macOS the check is Finder's `FXICloudDriveDocuments` setting, which can be read without asking for access to Documents. On Windows it is whether Documents is still at `%USERPROFILE%\Documents` (OneDrive's folder backup moves it). The repository name is the one chosen when signing in for sync, once a comparison has shown it.
- `sync_folder_state` tells whether that folder is new (missing or empty, and not inside another vault, also after following symbolic links and junctions) and whether iCloud or OneDrive syncs it. The step-by-step setup skips the comparison screen only for a new folder with nothing to send.
- `sync_cancel_login` stops waiting for the browser sign-in. Nothing else can be interrupted.
- `sync_open_in_obsidian` opens `obsidian://open?path=<encoded absolute path>` for the folder or a note inside it. Obsidian answers "Vault not found." for a folder it doesn't know, so the app first reads Obsidian's vault list (`obsidian.json`, read-only) and, unless the folder is listed, opens `obsidian://choose-vault`, the screen with "Open folder as vault". Only yes, no, or unknown leaves that check: other vaults' names and paths never reach the screen, the log, or error reports. If Obsidian is not installed, the screen says so.
- `sync_reveal_folder` shows the folder in Finder.

Before sync is set up, the screen walks through four steps from top to bottom: choose the folder, compare it with GitHub (the dry run, which changes nothing and shows how many files are the same, only in the folder, only on GitHub, or different), confirm that Obsidian Sync is off, and start (`sync init`, then `install`). Start stays disabled until the current folder has been compared and the box is checked. Once sync is set up, the screen shows its status instead.

On Windows, the commands run the CLI from `bin\rootlore.exe` (falling back to `rootlore-cli.exe`) with no console window. "Starts at login" means the CLI's `app.rootlore.sync` value under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, and Obsidian counts as installed when the `obsidian://` link is registered. Obsidian registers it on its first launch, so an installed but never opened Obsidian is started directly. When an app update changes `bin\rootlore.exe` and that value exists, the app runs `sync install` again so the background process uses the new version.

The log records only the step, the command name and the exit code, never paths or CLI output.

## Standalone CLI releases

`rootlore update` (`cli/src/update.rs`) reads `cli-latest.json` attached to the latest app release, downloads the file for the platform, and checks it with the app's updater public key before replacing itself. A CLI inside the app refuses and points to the app update. CLI 0.2.0 still reads it from `rootlore-releases`.

Each file is named `rootlore-<platform>`, and `cli-latest.json` lists it under the same `<platform>`: `macos-aarch64`, `linux-x86_64`, `linux-aarch64`, and the static builds `linux-x86_64-musl` and `linux-aarch64-musl`. A musl build updates to the musl file.

To release: bump `version` in `cli/Cargo.toml`, then push the tag `cli-v<version>` (or run the workflow from the Actions tab). `.github/workflows/release-cli.yml` builds and tests every platform, signs the files with the `TAURI_SIGNING_PRIVATE_KEY` secret (and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` if the key has one), uploads them to a `cli-v<version>` release that is not marked latest (so the app stays the latest release), and then attaches `cli-latest.json` to the latest app release. The files go up before the manifest so no client sees a missing download.

`scripts/release-cli.sh` builds and signs only the macOS file of the Mac it runs on. Use it to check a build locally; its `cli-latest.json` lists only that platform, so do not upload it.
