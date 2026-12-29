<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/brand/rootlore-logo-horizontal-dark.png">
    <img src="docs/brand/rootlore-logo-horizontal.png" alt="Rootlore" width="360">
  </picture>
</p>

<p align="center"><strong>Obsidian Sync alternative — zero sync, GitHub as the source of truth.</strong><br>Your Markdown notes live in GitHub. Your Mac, your browser, and your AI all read and write the same latest copy.</p>

<p align="center">
  <a href="https://github.com/tanakaisworking/rootlore/releases/latest"><strong>Download for macOS and Windows</strong></a> ·
  <a href="https://rootlore.app/v/">Open the web app (beta)</a> ·
  <a href="#use-with-ai-apps-mcp">Use with AI apps (MCP)</a> ·
  <a href="https://github.com/tanakaisworking/rootlore/issues/new">Send feedback</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/hero-dark.webp">
  <img src="docs/readme/hero-light.webp" alt="Rootlore showing a project note with frontmatter, a callout, and task lists, next to a knowledge map of linked notes.">
</picture>

Rootlore is an open-source alternative to Obsidian Sync. Instead of syncing copies of your vault between devices, it uses your GitHub repository as the one source of truth. Keep your Obsidian vault (Markdown, `[[wikilinks]]`, frontmatter) in GitHub, and Rootlore reads and writes it directly: from the Mac app, from any browser, and from AI apps over remote MCP. Nothing is synced, so nothing drifts. A web version is in open beta, and anyone with a GitHub account can try it.

Rootlore is an independent project and is not affiliated with Obsidian.

## Use with AI apps (MCP)

Rootlore runs an MCP server at `https://rootlore.app/mcp`. AI apps that support remote MCP servers, such as Claude, ChatGPT, and Gemini, can search, read, create, and edit the notes in your repository. The server has one tool, `rootlore_exec`, that takes a command and its arguments: `search`, `read`, `list`, and `write`, plus `help`, `capabilities`, and `describe` so the app can look up how to use them. Each write is one commit in your repository. A write names the version of the note the app read, and if the note changed since then, Rootlore saves nothing and the app has to read it again. Apps can't delete or rename notes. Each note that search, read, and write return comes with a web link that opens it in Rootlore, so you can read the whole note after the AI app changes it.

Add the URL in your AI app's connector or MCP settings, then sign in with GitHub when the app asks. For the command-line tools:

```sh
# Claude Code
claude mcp add --transport http rootlore https://rootlore.app/mcp
# Codex
codex mcp add rootlore --url https://rootlore.app/mcp
```

In Claude on the web or desktop, the URL goes under Settings → Connectors. Settings in Rootlore (web and Mac app) shows the same URL and commands, with a copy button.

<img src="https://rootlore.app/rootlore-icon.png" width="40" height="40" alt="Rootlore icon"> [Download icon](https://rootlore.app/rootlore-icon.png) (`rootlore-icon.png`, 256×256). Use it as the connector icon.

When an app connects, Rootlore first asks whether to allow it. The app can read and write by default; open **Advanced settings** on that page and check **Only allow reading** to let it only search and read. To change this later, remove Rootlore from the app and add it again. Then you sign in with GitHub and choose a repository, as in the browser. The app gets a token that works only at `/mcp` and only for that repository. Tokens last up to an hour, and each renewal also renews your GitHub sign-in. If you revoke Rootlore on GitHub (Settings → Applications → Authorized GitHub Apps), connected apps lose access within the hour and must sign in again. If you remove the GitHub App from the repository, its notes stop being readable right away.

The Mac app also has a built-in MCP server for AI apps on the same computer. It runs only while the app is open, reads only, and still has the three earlier tools (`search_notes`, `read_note`, `list_notes`). Settings shows where its connection file is. Use `https://rootlore.app/mcp` from other computers, from AI services in the cloud, and whenever the app should write notes.

## Share a note with a link

Open a note on the web and choose **Share with a link** (the link icon in the top bar, or under the ⋯ menu on a phone). Turn it on to get a `https://rootlore.app/s/…` link. Anyone with the link can read the note in a browser with no GitHub or Rootlore account. Turn it off and the link stops working.

- Only that note is shared: its text and the images it shows. Frontmatter, other notes, and links to other notes are left out (a link to another note shows as plain text). A note that contains a comment mark (`%%` or `<!--`, also inside code) is not shared, because Rootlore does not guess where a comment ends. The dialog says which line has the first mark. Remove the marks and it can be shared. A closing `-->` alone is fine.
- The link is a random string with no note name, repository name, or your name in it. Shared pages ask search engines not to index them, and links followed from a shared page do not send the page's address.
- Saving a shared note updates the shared page. If an update fails, the page is marked out of date in Rootlore and you can update it there. If a saved note can no longer be shared (a comment mark was added, or it has too much to read at once), the shared page stops opening until you fix the note and save it again. The link stays the same. Changes made outside Rootlore appear after you next open Rootlore in a browser.
- You need write access to the repository. You can share up to 50 notes, with text up to 128 KB and 2,500 lines, and up to 20 images per page (PNG, JPEG, GIF, or WebP; 5 MB each, 10 MB in all). Shared copies of images have their location and other details removed (the photo's orientation stays). AVIF images are not shared.
- **Account → Shared notes** lists what you share. You can copy a link, open the page, or stop sharing there. Turning sharing back on makes a new link, so an old link stays dead.
- The Mac app does not have this yet. The CLI and MCP cannot turn sharing on or off.

How it works and how to turn it on: [docs/share-links.md](docs/share-links.md).

## Why Rootlore

**Zero sync.** Obsidian Sync is a paid service that copies your vault between devices. Git plugins ask you to commit, pull, and resolve conflicts yourself. Rootlore skips the copying: every device opens the same repository, so there is no sync service to pay for, no conflicted copies, and no vault to keep in step.

**The same latest notes everywhere.** The Mac app, the web app, and your AI apps all talk to GitHub. Open a note on any of them and you see the version everyone else sees. The web app and the remote MCP server work from computers and cloud AI services where Obsidian cannot run.

**Your notes stay yours.** Your Markdown and its full history stay in your own repository, readable in Obsidian, on GitHub, or in any editor. If you stop using Rootlore, nothing is left behind.

**Built for notes that AI writes.** When agents and scripts write into your notes, you need to see what changed. Every save is a Git commit, and the home screen starts with how your knowledge changed, not with a blank page.

## See your knowledge grow

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/home-dark.webp">
  <img src="docs/readme/home-light.webp" alt="The Rootlore home screen with a year of contributions, note growth by folder, and a knowledge map.">
</picture>

The home screen reads your Git history: a year of contributions, how each folder grew, and the latest changes. The knowledge map draws every `[[link]]` between your notes, so the hubs of your thinking stand out.

## What you can do

- Read Markdown as it is: frontmatter, `[[wikilinks]]`, backlinks, callouts, and images.
- Search across every note. Rootlore keeps a local copy in your browser for full-text search, so it doesn't depend on GitHub's code search.
- See your activity, growth, recent changes, and note connections on the home screen.
- Open a note's history on GitHub to see who changed what, and when.
- Edit a note in place. Saving creates one commit in GitHub. If the note changed remotely since you opened it, Rootlore warns you instead of overwriting it.
- Keep an in-browser draft while editing. Close the tab or navigate away without losing your work.
- Drag files between folders. If a move would conflict, Rootlore returns the file and tells you.
- Use familiar shortcuts: `⌘Z` to undo a move, `⌘,` for settings, and more.
- Let AI tools search, read, and write your notes over MCP from any computer through `https://rootlore.app/mcp`, or search and read them from the Mac app's built-in server.
- Work from the CLI when you want to automate.

## Getting started

### On your Mac (recommended)

1. Download Rootlore from the [latest release](https://github.com/tanakaisworking/rootlore/releases/latest) and move it to Applications.
2. On GitHub, create a fine-grained token: Settings → Developer settings → Personal access tokens → Fine-grained tokens. Under Repository access, choose "Only select repositories" and pick your notes repository. Under Repository permissions, set Contents to "Read and write".
3. Open Rootlore, paste the token under "Use a token", and enter the repository as `owner/repo`.

The token is stored in the macOS Keychain, and the app sends your notes only to and from GitHub. You can revoke the token on GitHub at any time.

### On Windows 11

Download `Rootlore_<version>_x64-setup.exe` from the [latest release](https://github.com/tanakaisworking/rootlore/releases/latest) and run it; it installs for your user only. Then connect as in steps 2 and 3 above. The token is stored in Windows Credential Manager. The app also adds the `rootlore` command to your `Path`, so new terminals can run it.

### In the browser (beta)

1. Open [Rootlore](https://rootlore.app/v/) and sign in with GitHub.
2. Choose the repository that holds your notes. If your Obsidian vault is already on GitHub, pick that repository.
3. Install the GitHub App on that repository only. If you installed it on several repositories, Rootlore asks which one to open. You can switch later on the Account page.

The App requests read and write access to Contents for the repositories you install it on, and no others. Rootlore reads and writes only the one you open. You can remove the App from any repository in your GitHub settings. Sign-in and repository access are separate steps, so you can see exactly what you are granting.

### On the command line

The Mac app includes the `rootlore` command and links it to `~/.local/bin/rootlore` when nothing else is there. Updating the app updates the command.

Without the app, install the standalone command from the terminal. If the app's link is already there, skip this; the app keeps the command up to date.

Set `asset` to the file for your computer:

| Computer | File |
| --- | --- |
| Mac with Apple silicon | `rootlore-macos-aarch64` |
| Linux, x86_64 | `rootlore-linux-x86_64` |
| Linux, ARM64 | `rootlore-linux-aarch64` |
| Linux without glibc 2.35 or newer (Alpine, older distributions, containers) | `rootlore-linux-x86_64-musl`, `rootlore-linux-aarch64-musl` |

```sh
asset=rootlore-linux-x86_64
version=$(curl -fsSL https://github.com/tanakaisworking/rootlore/releases/latest/download/cli-latest.json | sed -n 's/.*"version": *"\([^"]*\)".*/\1/p')
mkdir -p ~/.local/bin
curl -fL -o ~/.local/bin/rootlore "https://github.com/tanakaisworking/rootlore/releases/download/cli-v$version/$asset"
chmod +x ~/.local/bin/rootlore
```

To build it from source instead: `cargo build --release --manifest-path cli/Cargo.toml`.

Then run `rootlore update` to move to the newest version; it picks the file for your platform and checks the signature before replacing itself. A file downloaded with a browser is quarantined by macOS, so use `curl` as above.

Run `rootlore login` to sign in through your browser, then `rootlore help` for the commands.

After a `read`, `search`, `list`, `link`, `status`, `pull`, or `conflicts`, a CLI installed on its own prints one line on standard error when a newer version is published: "新しい版があります（x.y.z）。rootlore update で更新できます". It never updates by itself and never waits for input. It checks once a day at most (the result is kept in the cache folder as `update-check.json`), and a failed check changes nothing. `--json` output never gets the line, and the CLI inside the Mac app (or on Windows) never prints it. Set `ROOTLORE_NO_UPDATE_CHECK=1` to turn the check off.

### Searching notes

`rootlore search <words…>` splits the words on spaces. A note that contains more of the words comes first; among notes with the same number, the better match comes first (BM25, so a rarer word and a shorter note score higher, and a word in the title or the path counts extra). Spaces, punctuation, upper and lower case, full-width and half-width forms, and katakana and hiragana are treated alike, so `workspace-status` finds "workspace status" and `コタツ` finds "こたつ". A note needs only one of the words. The reply says how many notes matched in total, and when the limit cut the list it says how many more there are. There are no embeddings and nothing leaves your computer for the ranking.

Each result shows when the note was last changed (`更新:` in text, `updated` with `--json`). The date is the time of the last commit on GitHub that touched the note. The modified time of a local file is never used, because syncing changes it. Dates are asked for the first 100 results only, and the lookup gives up after about 8 seconds at most, so a failed lookup never fails the search and cannot hold it up for long (the results then come without dates). With `--json`, `dated` is the number of dates found, or null when none were asked for. With `--no-pull` and the default order, the CLI answers from the local copy alone and asks GitHub for nothing, so no dates are shown. `--sort new` puts the most recently changed notes first instead of the best matches first. It orders the 100 best matches by date, so a note that ranks far down the relevance list is not found this way; add words or `--prefix` to narrow the search. If GitHub cannot be reached for the dates, the results stay in relevance order and say so.

When the browser is on another computer (a server, a VM, or a container reached over SSH), run `rootlore login --headless`. It prints a sign-in link instead of waiting for the browser on this computer. Open the link in any browser and sign in. The browser then stops at a page it cannot open, `http://127.0.0.1:<port>/callback?code=…`; copy that address and paste it into the terminal. The code works once and only for this login.

The CLI sends its requests through the proxy in `HTTPS_PROXY` (or `https_proxy`), except for hosts listed in `NO_PROXY` (or `no_proxy`). It trusts the certificates installed on the system as well as its built-in ones, so a proxy that re-signs HTTPS traffic works when its certificate is installed on the system (on Linux, also through `SSL_CERT_FILE`).
If your shell says `command not found`, add `~/.local/bin` to your PATH: `export PATH="$HOME/.local/bin:$PATH"` in `~/.zshrc`.

### Writing notes

`rootlore write <note>` replaces a note and `rootlore append <note>` adds to its end. Pass the text on standard input, or read it from a file with `--file`:

```sh
echo "- bought milk" | rootlore append Journal/today.md
rootlore append Journal/today.md --file entry.md
```

On macOS and Linux, when `--file` is given and standard input is also a pipe or a file, the CLI stops with an error and writes nothing, because it cannot tell which text you meant. Run it with `< /dev/null` if your tool connects standard input on its own. On Windows the CLI does not check standard input and uses the file.

`--help` and `-h` print the usage on every command and write nothing. Any other argument that starts with `-` and is not a known option is an error, and nothing is written; it is never taken as a note name. To use a note whose name starts with `-`, put it after `--`: `rootlore read -- -memo.md`.

### Links to a note

`rootlore link <note>` prints two links to a note: the first opens it in the Mac app, the second opens it on the web.

```sh
$ rootlore link Projects/example/index.md
rootlore://open?repo=owner/notes&page=Projects/example/index.md
https://rootlore.app/v/Projects/example/index
```

The replies of read, search, write, append, and resolve carry the same web link: the web field with --json, or a Web: line (for read, on standard error, so the note text stays clean to pipe). Notes whose names the screen would read as another page (for example, names with # or ending in .2024) get no link. Set ROOTLORE_URL to point the CLI, and the links, at another Rootlore (for example, your own deployment).

Opening the first link (a click, or `open '<link>'` in the terminal) brings the Mac app to the front and shows the note, starting the app if needed. The link names the repository, so an app connected to a different repository tells you instead of opening another note with the same name. The link only opens a note; it cannot change anything. The app must include this feature (versions after 0.0.15).

On a Mac or Windows computer, opening a web link from another app or site also opens the note in the Rootlore app. The browser may ask first. The note stays readable in the browser, with or without the app. To keep links in the browser, open Settings on the web and choose Opening note links → Open in browser. The choice applies to that browser.

### Keeping a folder in step for Obsidian

`rootlore sync init <folder>` downloads your notes into a plain folder that Obsidian can open, and `rootlore sync install` keeps that folder in step with GitHub from then on: it starts `rootlore sync run` now and every time you sign in to your computer. Edits in the folder reach GitHub a few seconds after you stop typing, and changes on GitHub arrive within a minute. The app does the same with buttons: it offers this right after you connect a repository for the first time, and you can start it any time from Settings → Work with Obsidian.

Moving from Obsidian Sync? Follow [Moving from Obsidian Sync to Rootlore sync](docs/migrate-from-obsidian-sync.md) ([日本語](docs/migrate-from-obsidian-sync.ja.md)). Disconnect Obsidian Sync first: the two must never write to the same folder at once. `rootlore sync init <folder> --dry-run` shows what would be sent, downloaded, or kept as a conflict copy without changing anything.

- **Check it:** `rootlore sync status` shows whether it is running, what is waiting to be sent, and any conflicts.
- **Pause it:** `rootlore sync pause`, then `rootlore sync resume`.
- **Stop it for good:** `rootlore sync uninstall` stops it and no longer starts it at sign-in. The folder and your notes stay as they are.

On macOS it is a login item (`~/Library/LaunchAgents/app.rootlore.sync.plist`), and the log is `~/Library/Logs/Rootlore/sync.log`.

On Windows it is an entry named `app.rootlore.sync` under `HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run`. It needs no administrator rights and runs without a window. The log is `%LOCALAPPDATA%\jp.hibachi.rootlore\logs\sync.log` (paste it into the File Explorer address bar to find it). Problems such as conflicts or an expired sign-in appear as Windows notifications. If it stops (for example, after Task Manager ends it), it starts again at your next sign-in, or right away with `rootlore sync install`. Updating the app restarts it with the new version, and uninstalling the app removes the entry. Settings such as `HTTPS_PROXY` must be user environment variables, because the entry does not carry the variables of the terminal where you ran `sync install`.

The log records only counts and kinds of events, never file names or note text.

### Who wrote a change

Every save, move, and delete from Rootlore ends its Git commit message with trailers that say which way it was written, and by whom when that is known:

```
Rootlore-Via: cli
Rootlore-Actor: Secretary
Rootlore-Model: claude-opus-5-6
```

`Rootlore-Via` is one of `web`, `app`, `cli`, `mcp`, or `obsidian-sync`. The browser, the Mac and Windows app, and the Obsidian sync folder always write `Rootlore-Actor: human`. A connected AI app writes `mcp` with the app's registered name as the actor, plus a model id when the AI passes one to `write`. On the command line, name the writer with `--by NAME` and `--model ID` on `write`, `append`, and `resolve`, or set `ROOTLORE_ACTOR` and `ROOTLORE_MODEL` (the flags win). Without them the CLI records only `Rootlore-Via: cli`. A name may be any text without control, invisible formatting (such as right-to-left override or zero-width), or line-break characters, up to 64 characters (Japanese names work). A model id uses letters, digits, spaces, and `. _ : @ / + ( ) -`, up to 64 characters. A bad flag stops the command before anything is written. A bad environment variable is ignored with a warning.

These values are what the writer reports about itself. They are a hint for judging a note, not proof. Notes and their front matter are never changed, and older commits simply have no trailers. Because they live in the Git history, anyone who can read the repository can see them.

To read them back, open a note and choose **Edit history** in the note's menu (the ⋯ menu on a narrow screen). A side panel lists the last edit and the 10 most recent changes to that path, with the time, route, writer, and model. It loads only when you open it. On the command line, `rootlore read NOTE --history [N]` (default 5, at most 20) prints the history to standard error, and `--json --history` adds `lastEdit` and `history` to the JSON (if GitHub can't be reached, the note is still returned with `provenanceError`). Without `--history`, `read` works offline exactly as before. The remote MCP `read` command returns `lastEdit` and the 5 most recent entries as `history`. The history is for that path only, so edits from before a rename are not included.

## Data and permissions

- Rootlore does not store note bodies on its servers, with one exception: a note you share with a link (see [Share a note with a link](#share-a-note-with-a-link)). Every other note travels only between GitHub and your browser.
- **Shared notes.** While a note is shared, Rootlore keeps a copy of its text and the images it shows in Cloudflare R2. Next to the copy it keeps the sharer's GitHub user ID and login name, the repository name, the note's path, and its title. Turning sharing off, deleting the note in Rootlore, or an admin stopping the page deletes the copy. What stays is the link ID, the owner's ID, the time it was turned off, and a hashed value for the note's place. Signing out of Rootlore or removing the GitHub App does not turn sharing off by itself.
- **Sign-in.** Rootlore keeps what it needs for sign-in, and the name of the repository you chose, inside your encrypted session cookie. There is no user or note database.
- **AI apps over MCP.** When you connect an AI app, Rootlore's server keeps that connection so the app can keep working: your GitHub login name and an encrypted copy of your sign-in and repository choice, in Cloudflare KV. Access tokens for the AI app are stored only as hashes. Note bodies pass between GitHub and the app and are not stored.
- **Feedback.** What you send from the app's feedback form is stored with your login name, the time, and your browser type. Only the operator reads it.
- **Viewers of a shared page.** No sign-in or cookie is involved, and Rootlore's code does not record views or viewers. The connecting IP address is used to limit how often a page can be requested. Cloudflare, which runs the server, keeps its own request logs.
- On the web version, the operator can technically access the repository you connect. We minimize permissions, and beyond the sign-in data above, the only note content we store is what you choose to share. If you prefer that no server is involved, use the Mac app with your own token.
- You can revoke access from GitHub at any time.
- The app sends error reports (the error type, the stack trace, the browser's own error message, the browser type, and the version number) to help fix problems. Note contents, file names, and page locations are removed before they leave Rootlore's server. Turn it off in Settings → Error reports. Self-hosted instances send nothing unless they set their own Sentry DSN.
- Rootlore's code includes no analytics service.

## How it works

- The interface and editor are built on a fork of SilverBullet (MIT).
- The server runs on Cloudflare Workers. Its jobs are GitHub sign-in, relaying GitHub API requests, and serving the notes you share with a link.
- Notes are read and written through a GitHub App. The browser keeps note bodies in IndexedDB for search and the knowledge map.
- Rootlore talks to GitHub only when you open it, refresh, or save. If you prefer a plain folder for Obsidian, the CLI can keep one in step with GitHub in the background (`rootlore sync init`, then `rootlore sync install`); it is off unless you set it up.

See [docs/architecture.md](docs/architecture.md) for the design.

## Roadmap

- Per-note history, diffs, and restore.
- Grouped change events that explain what changed and why.
- Image and attachment uploads.
- Better mobile reading and a faster knowledge map.

## Development

Node 24 is required.

```sh
git clone https://github.com/tanakaisworking/rootlore.git
cd rootlore
npm ci
npm ci --prefix silverbullet
npm run dev
```

The app runs at http://127.0.0.1:8790. `npm run dev` uses `gh auth token`, so run `gh auth login` first, and set `DEV_GITHUB_REPO=owner/repo` to the repository to open. Worker tests: `npm test`. SilverBullet tests: `npm --prefix silverbullet test`. See [CONTRIBUTING.md](CONTRIBUTING.md) before you send a change.

## Feedback

Open a [GitHub Issue](https://github.com/tanakaisworking/rootlore/issues) or use the paper-plane button in the app's sidebar.

Brand assets live in [docs/brand](docs/brand/README.md).

## License

[MIT](LICENSE). The interface is built on [SilverBullet](https://github.com/silverbulletmd/silverbullet) (MIT); its notice is in [silverbullet/LICENSE.md](silverbullet/LICENSE.md).
