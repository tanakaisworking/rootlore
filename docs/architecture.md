# Architecture and decisions

Decided on 2026-11-02. This document keeps the research and measurements behind the decisions.

## Foundation

Fork SilverBullet (MIT, 2.12.1) and replace its note storage with GitHub while keeping its UI and editor.

We did not build from scratch because recreating the editor—CodeMirror 6 live preview, wikilink completion, page navigation, backlinks, tags, and mobile support—would take too long. We forked instead of using only SilverBullet's UI because its UI and sync machinery are tightly coupled. Using the UI alone would force the Worker to imitate SilverBullet's internal contracts (`/.events`, SHA-256 ETags, modification times, `base_fs`), which would need maintenance on every upstream release.

### Fork rules

- Pin the upstream version to 2.12.1. Do not merge all upstream changes later; take only security fixes.
- Keep changes to new files and small edits. Record every upstream file we touch in `docs/fork-changes.md`.
- Do not delete unused features (Space Lua, the plug-in system, and so on). They are interconnected, and removing them can break unrelated behavior.
- CSS may be edited directly. Class names are safe to rely on because we do not take upstream UI changes.
- Keep the MIT copyright notice. Do not use the SilverBullet name or logo.

### Rejected options

| Option | Why not |
| --- | --- |
| Use an existing app as-is | None covers 7–8 of the 10 requirements. None has the home screen for supervising AI changes. The closest, Foam + github.dev, covers about 60%. |
| Use SilverBullet's UI without forking | SilverBullet syncs every few seconds. Connected to GitHub, one tab would make roughly 1,600 API requests per hour. |
| Build everything ourselves | The editor, especially live preview, is too much work. |
| ProseMirror-based editors (Milkdown, Tiptap) | Round-tripping through their document model rewrites Markdown and risks breaking thousands of notes with frontmatter. |
| Clone with isomorphic-git in the browser | Direct browser access is blocked by CORS and needs a relay. A full clone includes all history and is large. Offline git is not a requirement. |

## Data flow

```
Browser (SilverBullet fork)
  GitHubSpacePrimitives ──/api/gh──> Worker (sign-in and relay only) ──> GitHub API
  IndexedDB (all note bodies, tracked by blob SHA)
```

SilverBullet funnels file reads and writes through `SpacePrimitives` (`client/spaces/space_primitives.ts`, about 30 lines). We implemented `GitHubSpacePrimitives` in place of the server-backed `HttpSpacePrimitives`.

### Reading

| When | What happens | GitHub API usage |
| --- | --- | --- |
| App opens | Fetch the tree once (`git/trees/HEAD?recursive=1`). The file list appears immediately. | 1 request. A 304 does not count. |
| First launch on a device | Fetch missing note bodies in batches of 250 over GraphQL. Prioritize the open note. | About 14 points |
| Refresh | Fetch the tree again and download only bodies whose blob SHA changed. | 1 request + 1 point per 250 notes |
| Open a note | Use the body already stored in the browser. | 0 |
| Display an image or attachment | Fetch one file over REST. The URL includes the blob SHA and is cached as `private, immutable` in the browser. | 1 request per file, then 0 |

Measurement (2026-11-02, a vault of about 3,300 notes): one GraphQL query fetched 250 note bodies by blob SHA. It used 1 point, took 4.4 seconds, returned 1.3 MB, and truncated nothing.

- Stop SilverBullet's automatic sync (every 20 seconds for the whole space, every 2–3 seconds for the open file). Sync runs only when the app opens and when the refresh button is pressed. The trigger lives in `client/service_worker/sync_engine.ts`.
- SilverBullet compares modification times for equality (`client/spaces/sync.ts`). GitHub does not expose per-file modification times, so we derive a number from the blob SHA.
- If a file exceeds 512 KB and GraphQL truncates it (`isTruncated`), fetch it over REST.
- Indexing and tags depend on the standard `Library/Std` plug-ins. Bundle them with the client and serve them from the same read-only location as the UI.

All note bodies live in the browser because backlinks, the graph, tags, and full-text search need them. Obsidian similarly reads every file at startup to build its `metadataCache`. Bodies stay in the browser and never persist on the Cloudflare side, with one exception: a note the owner shares with a link keeps a copy in R2 for as long as it is shared (see [share-links.md](share-links.md)).

### Writing

- Notes are read-only by default. The Edit button in the top bar opens an editor over the note. Save sends the result to `/api/gh/commit` (`client/components/vault_web_note_editor.tsx`, `client/vault_web_save.ts`), the same endpoint the CLI uses. The request includes the base version; if GitHub changed first, the Worker performs a three-way merge.
- The GitHub editor remains available from the editor's "Open on GitHub" action.
- The Skills page (`Vault: Skills`) writes `.claude/skills/<id>/SKILL.md` and a `.agents/skills/<id>` symlink through the same `/commit` endpoint, so a skill lives in the repository (project scope) and is read by agents working there. `isWritablePath` allows that one hidden path; a commit that contains a symlink goes through the Git Data API instead of GraphQL, which cannot set a file mode.
- GitHub's editor, github.dev, and vscode.dev all return `frame-ancestors 'none'`, so they cannot be embedded (verified 2026-11-03).
- After returning, reload the latest version. For 30 minutes after opening the editor, call `Sync: Space` whenever the tab becomes visible.
- New notes are created through the same `/api/gh/commit` endpoint with no base version, so an existing file is never overwritten. Uploading images is not implemented yet.
- Which files each endpoint accepts, and how large they may be, is decided in one place: `worker/file_rules.ts`. `classify(path, { obsidianConfig })` returns the kind (text or binary) and the size limit, or nothing for a path that cannot be written. The examples in `docs/file_rules_cases.txt` are checked by the Worker tests (vitest) and by the desktop app's direct writes (`desktop/src-tauri/src/direct_write.rs`, cargo test), so both stay the same.
  - Notes (`.md`, `.base`, and the skill path above) and `.canvas` files are text, up to 1 MB each.
  - Attachments (`png jpg jpeg gif webp avif svg bmp pdf`, any letter case) are binary, up to 10 MB each.
  - One request may carry 10 MB in total after base64 decoding. The commit endpoint checks `Content-Length` before reading the body and answers 413 above 14 MB; it also stops reading a body without that header once it passes 14 MB.
  - OS and editor files (`.DS_Store`, `Thumbs.db`, `desktop.ini`, `~$*`, `.#*`, `*.tmp`, `*.swp`, `*.vw-tmp-*`, `.trash/`, `.git/`, `.rootlore-sync`) are never accepted as new files. Notes keep their old rule so that older clients get the same results.
  - `.obsidian/` is accepted only when the request sets `obsidianConfig: true`, which only the CLI's sync sends. Then a fixed allowlist applies: top-level `*.json` except `workspace*.json`, `snippets/*.css`, `themes/<name>/{manifest.json,theme.css}`, and `plugins/<id>/{manifest.json,main.js,styles.css,data.json}`. `main.js` is text up to 10 MB; the rest is text up to 1 MB. Caches and everything else stay out. The same flag lets `/api/gh/move` and `/api/gh/delete` touch those files (never a whole folder).
  - Without the flag, every request gives the same result as before, except that attachments and `.canvas` can now be committed. Commits still delete only conflict copies.
  - The remote MCP's `write` still uses `isWritablePath` (`.md`/`.base` only) and never sends the flag, so an AI cannot write attachments or `.obsidian/`, where `main.js` is code Obsidian runs. The desktop app's direct writes never accept `.obsidian/` either.

### Provenance (who wrote a change)

Added on 2026-12-30. Every write that goes through Rootlore ends its commit message with Git trailers, in a paragraph of their own after the path list (the note text and front matter are never touched):

```
Rootlore: Journal ほか1件

Journal.md
Inbox/idea.md

Rootlore-Via: mcp
Rootlore-Actor: Claude Code
Rootlore-Model: claude-opus-5-6
```

- One module decides the rules: `worker/provenance.ts` (`parseProvenance`, `withTrailers`, `parseTrailers`). `Rootlore-Via` is `web`, `app`, `cli`, `mcp`, or `obsidian-sync`. `Rootlore-Actor` is any UTF-8 without control characters (Cc), format characters (Cf, such as the bidirectional controls U+202E, zero-width U+200B–U+200F, and the BOM U+FEFF), line or paragraph separators (U+2028, U+2029), or lone surrogates, trimmed, up to 64 code points. The forbidden characters are checked before trimming so that the three implementations agree, so Japanese bot names work. `Rootlore-Model` is ASCII `[A-Za-z0-9 ._:@/+()-]`, up to 64 characters. The order is always Via, Actor, Model, and only values that exist are written.
- Clients send a structured `provenance` object next to the existing request fields (they never send trailer text), and the Worker builds the trailers. `/api/gh/commit` adds them in both commit paths (the GraphQL body and the Git Data API path used for skills), and `/api/gh/move` and `/api/gh/delete` add them through `editTree`. The desktop app's direct writes do the same in `desktop/src-tauri/src/direct_write.rs` (rules in `desktop/src-tauri/src/provenance.rs`), and the CLI checks the same rules first (`cli/src/provenance.rs`). The examples in `docs/provenance_cases.txt` are read by the Worker tests (vitest) and by the cargo tests of the CLI and the desktop app, so the three stay the same.
- Who fills in what: the web page and the desktop page add `via` in one place (`githubApiFetch` in `vault_web_fetch.ts`: `app` inside Tauri, otherwise `web`). For `web`, `app`, and `obsidian-sync` the Worker always writes the actor `human` and no model, whatever the request says. The CLI sends `cli` with `--by`/`--model` or `ROOTLORE_ACTOR`/`ROOTLORE_MODEL` (flag first; a bad flag stops the command, a bad variable warns and is dropped), and sends no actor when none is given because people and AI both use the CLI. `rootlore sync` sends `obsidian-sync` for its commits, moves, and deletes.
- Remote MCP: `mcp` is set by the Worker and is never accepted from a request body. The actor is the client name the AI app registered with OAuth. MCP reports `clientInfo` only during `initialize` and the Worker is stateless, so the name is read once at consent time (`lookupClient` in `worker/mcp_auth.ts`) and kept in the grant's props as `mcpClient` (cleaned by `actorFromClientName`). Grants made before this change have no name, and then only `Rootlore-Via: mcp` is written. The model comes from the optional `model` argument of `write`, which is the AI's own report, because the protocol has no standard way to learn it.
- Invalid `actor` and `model` values are dropped and never fail a save. An unknown or disallowed `via` drops all trailers. Old Workers ignore the `provenance` field, and commits made before this change have no trailers, so readers must treat "no trailers" as a normal case.
- **Reading provenance back.** One query reads it: `historyGraphQL` in `worker/proxy.ts` takes `{path, branch, first}` (`first` is 1 to 20, the path goes in a variable, the query text is fixed on the Worker) and asks GitHub for `history(first:, path:)` with `oid committedDate message author`. It is part of `/api/gh/graphql` next to the blob and date queries, and the desktop app's local server builds the same query in `desktop/src-tauri/src/local.rs` (`history_query`, token mode; app mode forwards it to the Worker after the same check). `worker/history.ts` turns the answer into entries (`parseTrailers` from `worker/provenance.ts`, plus the commit's author for commits without trailers), and the note screen (`client/vault_web_provenance.ts`) and the MCP `read` command (`readNote` in `worker/notes.ts`) share it. The CLI reads the same answer in `cli/src/history.rs` for `rootlore read --history`. `history(path:)` does not follow renames, so the history of a moved note starts at the move. Nothing is fetched when a note opens: the panel and `--history` ask only when used, and MCP `read` makes one extra request (which may fail without failing the read: `provenanceUnavailable: true`). `search` and `list` do not carry provenance. The MCP help tells the AI that the values are self-reported, to prefer what a person wrote, and to weigh an AI's note by its model and date.
- These are self-reported values, not authentication. Anyone with the token could write anything, as with commit messages today. The trailers sit in the Git history, so everyone who can read the repository can read them. They are never part of a shared page, because the shared copy is built from the note text only.

### CLI sync folder (`rootlore sync`)

- The CLI keeps one folder (the one Obsidian opens) in step with the repository. It is separate from the read-only cache the other CLI commands use; neither reads or writes the other. The code is in `cli/src/sync/`: `plan.rs` decides every action as a pure function of the last synced version (base), the local files, and GitHub; `apply.rs` carries it out and rewrites a local file only if its SHA right before the write still matches the plan.
- The CLI uses the same file rules as the Worker (`cli/src/sync/rules.rs`, checked against `docs/file_rules_cases.txt`). It syncs notes, `.canvas`, and attachments, skips other hidden folders, and syncs the `.obsidian/` allowlist only after `rootlore sync config --obsidian on`. Files over the limit are not sent; they are listed as held.
- On Windows, a GitHub path whose folder or file name ends in a space or a period is stored under the name without them (`Notes /a.md` becomes `Notes/a.md`; `cli/src/sync/names.rs`). The mapping from GitHub path to local path is kept in `local_names` in `state.json`, and plans, uploads, deletes, and moves keep using the GitHub path, so local edits go back to the original path and GitHub names never change. Once given, a local name stays with its GitHub path while the path exists; a GitHub path that later takes the same local name is held instead. Paths whose trimmed name clashes with another path, or that still contain characters or names Windows cannot use, are held, and `rootlore sync status` and the app list them with the next step (rename on GitHub). Mac and Linux store every name as it is.
- Local deletions go to `/api/gh/delete` with the base SHA. If GitHub changed the file first (409), nothing is deleted and GitHub's version comes back on the next round. A rename is a deleted path and a new path with the same SHA in one round; it goes to `/api/gh/move`, and if the content changed after planning, the new content follows as a normal commit.
- Guards against mass deletion: in one round, more than 20 deletions, more than 3 deletions that are also more than 10% of the synced files, or deleting every synced file pauses all deletions until `rootlore sync confirm-deletes` (send them) or `rootlore sync restore` (bring GitHub's version back). Deleting a conflict copy (`name.conflicted-YYYYMMDD-HHMMSS.ext`) is how a conflict is resolved, so it is not counted and is sent even while other deletions are paused, unless it would leave no synced files. A missing folder, a missing `.rootlore-sync` marker, an empty folder, or any unreadable file or folder stops the round before anything is sent. Only files recorded as synced can be deleted; files that leave the sync scope (for example after turning `.obsidian/` off) are forgotten, never deleted.
- A GitHub deletion is applied locally only when the local file still equals the base; the file is kept in `trash/` in the CLI's data folder for 30 days. A local edit wins over a GitHub deletion and is sent again as a new file.
- Text edited on both sides is merged three ways. Attachments are not merged: GitHub's version stays at the path, and the local version is kept as `<name>.conflicted-YYYYMMDD-HHMMSS.<ext>` on GitHub and locally, with the raw bytes also kept in `recovered/`.
- `.obsidian/` sync is refused for a public repository unless `--allow-public` is given, and `plugins/*/data.json` is never sent while the repository is public. The CLI checks the repository's visibility every round and stops if it became public without that permission. While `.obsidian/` sync is on, commit, move, and delete requests carry `obsidianConfig: true`.
- An older Worker answers 400 to attachments, `.canvas`, and `.obsidian/`. The CLI then holds those files with a "waiting for a Worker update" message, leaves them untouched, and keeps syncing notes.
- `rootlore sync run` keeps the folder in step without user action (`cli/src/sync/daemon.rs`). It watches the folder with the `notify` crate and sends changes after 2 quiet seconds (10 seconds at most while changes continue). It pulls from GitHub every 60 seconds (`rootlore sync config --interval`, at least 30) and rereads every file every 5 minutes, ignoring the size and time shortcut, in case the watcher missed something. Before a round started by the watcher, it compares the folder with the base; its own downloads always match the base, so they cause no network round. `daemon.lock` in the state folder lets only one run at a time, and the `paused` marker written by `rootlore sync pause` stops rounds until `resume`.
- `rootlore sync install` registers the daemon as a launchd agent (`~/Library/LaunchAgents/app.rootlore.sync.plist`, `launchctl bootstrap gui/<uid>`): it starts at login, restarts only after a crash (`KeepAlive.SuccessfulExit = false`), and logs to `~/Library/Logs/Rootlore/sync.log`. The daemon checks the log at start and before each round; past 5 MB it copies it to `sync.log.1` (one older file only) and empties it in place, because launchd keeps the file open in append mode. The program path is the CLI with links resolved, and `rootlore update` registers it again.
- On Windows, `rootlore sync install` writes the value `app.rootlore.sync` under `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` (no administrator rights) and starts the daemon at once with `CREATE_NO_WINDOW` (`cli/src/sync/windows_run.rs`). The value is `"%SystemRoot%\System32\conhost.exe" --headless "<rootlore.exe>" sync run` with both paths written out: the CLI is a console program, and a Run entry that starts it directly opens a console window (or Windows Terminal) at every sign-in, while `conhost --headless` gives it a console with no window. `scripts/test-windows-sync-autostart.ps1` starts the value the way Explorer does (a new console) and checks that no window appears, against a plain console program that does open one. The registered program is never the app's `rootlore-cli.exe`, because the app update cannot replace a running file; the CLI maps it to `bin\rootlore.exe`, the copy the app refreshes at every launch. When that copy changes (an app update) and the entry exists, the app runs `sync install` again, which restarts the daemon with the new version; the uninstaller runs `sync uninstall` (`desktop/src-tauri/windows/hooks.nsh`). To stop a running daemon, `install` and `uninstall` read `daemon.pid` (written after the daemon takes `daemon.lock`), check that the process image name starts with `rootlore`, and terminate it, like `launchctl bootout`. Before starting the daemon, the CLI clears the inherit flag on its standard handles so the daemon does not hold the desktop app's output pipe open. Run has no restart after a crash: a stopped daemon starts again at the next sign-in or `sync install`, and when the sync folder changes the daemon restarts inside the same process instead of exiting. The daemon appends its log itself to `%LOCALAPPDATA%\jp.hibachi.rootlore\logs\sync.log` (same rotation). The entry does not carry environment variables, so proxies must be user environment variables. A write into the folder that Windows refuses for a moment (antivirus, the search indexer) is retried for a second; a file that stays locked is held for that file only, and the temporary file is removed.
- After every round the daemon writes `status.json` in the state folder (`data_dir/rootlore/sync/<id>/`) for the desktop app: daemon state (running / paused / stopped), last pull and push times, the number of unsent local changes, open conflicts (copies present in the folder), a stop reason (`login`, `public`, `folder`, `repo`, `deletes`), and the last error. Readers check `daemon.lock`, so a killed daemon reads as stopped. `rootlore sync status` uses the same data and exits with 3 while conflicts remain; `rootlore conflicts` lists the sync folder's conflicts next to the cache's.
- The daemon sends an OS notification when a conflict appears, the login expires, mass deletions are paused, a file is over the size limit, or the repository turned public (`cli/src/sync/alert.rs`). Only new problems are announced, at most once a minute per kind; anything that happens in between is sent once, with the latest count, when the minute ends. On macOS it uses `osascript` (no sound, text passed as arguments). On Windows it shows a silent toast through Windows PowerShell, with the text in environment variables and the XML built through the DOM, so no text is read as script or markup. The sender is the app's ID `jp.hibachi.rootlore` (the Start menu shortcut's) when the CLI is the app's copy, and PowerShell's ID for a standalone CLI, because Windows drops toasts from an unregistered ID. Notifications and the log carry counts, never file names or content; the log writes paths as hashes. A failed token refresh counts as an expired login only when the Worker refuses it with a 4xx such as 401 `{error:"login"}`; a 5xx, 408, 429, or 401 `{error:"refresh"}` (the Worker could not reach GitHub) is temporary, so the daemon records the error and retries on the next round without stopping or announcing a login problem.

### Opening note links in the app

- A web link to a note (`https://rootlore.app/v/<note>`) opens in the desktop app by default. Settings → Opening note links switches it to the browser. The code is `silverbullet/client/vault_web_open_in_app.ts`.
- A page cannot ask the browser whether an app is installed. So the web app always shows the note as usual and, once per arrival, also tries `rootlore://open` in a hidden iframe. If the app is missing, the user declines, or the launch fails, the note is already readable in the tab. The iframe keeps a browser without a handler from replacing the note with an error page.
- Chrome and Edge allow one launch without a user gesture and block the next ones until the user interacts with the browser. When the window does not lose focus within 2.5 seconds, the page shows a notice with "Open in app" (a click, so it is allowed) and "Always use browser". People without the app see the same notice.
- It tries only on Mac and Windows computers, and only for a link that arrived from outside. Reloads, back and forward, links inside Rootlore (including new tabs), and coming back from sign-in to the same note do not start the app. Home and the app's own pages stay in the browser. A background tab waits until it is shown.
- The setting is per browser (`localStorage`), because the browser is what receives the link and it must work before sign-in. The desktop app's screen runs on `127.0.0.1` and cannot read it, so its Settings page links to the web settings.
- When the browser is signed in, the link names the repository, and the app refuses a link to a repository it is not connected to. When the browser is signed out, the repository is unknown and the link has no `repo`; like the web URL itself, it means the note in the connected repository, which can be a note with the same name in another repository than the sender meant. App versions up to 0.0.20 come to the front and say that such a link cannot be opened, so release the app before deploying the web app.
- Alternative not taken: Universal Links (macOS) and app URI handlers (Windows) let the operating system choose the app without a browser tab, but they need an associated-domains entitlement and provisioning profile on macOS and package identity on Windows, and a choice made on the web page cannot switch them off.

### Home screen

The home screen shows the last saved result at once and checks GitHub in the background (`silverbullet/client/vault_web_home.ts`, `vault_web_home_cache.ts`).

- The saved result (recent updates, contribution graph, growth chart, and the data to rebuild the chart) lives in the browser's `localStorage` under `silverbullet.vw-home:<owner>/<repo>/<branch>`. It is never written to the vault, and "Delete local data" and sign-out remove it.
- Opening home reads the saved result and starts no request on the click's path. When the screen is idle (and at most once a minute), one request reads the latest five commits. If the newest commit equals the saved one, nothing is recomputed. A finished sync (including "Refresh from GitHub") checks again without waiting.
- When the head changed, only the new part is read: the details of new commits, the commit pages up to the saved head, and the file list of each new day. The growth chart keeps the last commit of each day and the folder sizes per file list, so a file list is never read twice.
- Without a saved result (first launch), the screen appears first and each section fills in as it arrives.
- The knowledge map waits until the screen has painted, reuses the index rows for 30 seconds while the index version is unchanged, and is rebuilt after the index becomes ready or the notes changed.
- Opening home does not ask GitHub for the file list again when the local file list (rebuilt on every sync) has no note named like the home page. A note with that name added elsewhere opens after the next sync ("Refresh from GitHub").

### Sign-in and relay (Worker)

- Cloudflare Workers + Static Assets. Not Pages. Routing uses Hono. GitHub token exchange and refresh are implemented with `fetch` in `worker/github.ts`; no extra library.
- The GitHub App is created through the manifest flow. Opening `/.auth/setup?token=<SETUP_TOKEN>` starts GitHub's creation screen; the returned App settings (including the client secret) are encrypted and stored in the `APP_KV` KV namespace.
- Flow: `/.auth` (sign-in) → GitHub → `/.auth/callback` → install the App if needed → choose a repository → `/v/`. Sign-in and installation are separate steps.
- Anyone can sign in. Each user opens one repository of their own, chosen from the repositories where they installed the App (`worker/repos.ts`, which lists `/user/installations` with the user's token). With one repository it opens directly; with several, `/.auth/repo` asks. The choice is stored in the encrypted session cookie, not on the server. Until it is chosen, `/.auth/repo` keeps it in a short-lived encrypted `vw_pending` cookie, which also carries a desktop or CLI login's return address. The account page links to `/.auth/repo` to switch. The desktop and CLI logins carry their own copy of the choice; to switch there, sign out and sign in again.
- The Service Worker reconfigures itself when `/.config` names a different repository, so switching does not keep syncing the previous one. Local data (IndexedDB) is named after the repository, so each repository keeps its own copy.
- `redirect_uri` is the origin of the incoming request, so every origin the app is served from needs its own entry in the App's callback URLs (`<origin>/.auth/callback`, up to 10). A new public origin needs the same edit, plus `setup_url` if installs should return there.
- A self-hosted instance can limit sign-in to listed accounts with `ALLOWED_LOGINS`. When it is empty or unset, anyone can sign in.
- The GitHub App must be public for other accounts to install it (GitHub App settings → Advanced → Make public). The manifest creates it private, which suits a self-hosted instance for one person.
- Tokens live in an AES-GCM-encrypted cookie (`HttpOnly`, `Secure`, `SameSite=Lax`). Page JavaScript never sees them. There is no application database.
- `/api/gh` relays GitHub API requests with the signed-in user's token and rejects requests outside the repository that user chose.
- The account page uses `/.auth/profile` (display name and profile URL, read from GitHub's `/user` by the Worker) and `/.auth/avatar` (the Worker fetches the GitHub avatar and serves it from the same origin, because the CSP blocks external images). `/user` itself is not exposed through `/api/gh`.
- Access tokens expire after 8 hours, and refresh tokens are single-use. When a token expires, `/api/gh` returns 401 `{error:"refresh"}`. The client and Service Worker run `POST /.auth/refresh` (always at the root, also from `/v/`) once under a Web Lock and retry once (`client/vault_web_fetch.ts`). `/v/.auth` and `/v/.auth/*` redirect to the root with 307, so a `POST` from an older page keeps its method.
- Pin the REST `X-GitHub-Api-Version` header. `2022-11-28` remains valid until 2028-03-10; the current version is `2026-03-10`.

### Remote MCP (Worker)

Added on 2026-12-08 so AI tools on other computers and in the cloud can read notes without the Mac app. Writing and the single `rootlore_exec` tool were added on 2026-12-09.

- `/mcp` is a Streamable HTTP MCP server with one tool, `rootlore_exec` (`worker/mcp.ts`), shaped like Reki's `reki_exec`: it takes `command` and `params`, and `worker/mcp_commands.ts` dispatches to `search`, `read`, `list`, and `write`. `help`, `capabilities`, and `describe` (with a JSON Schema from zod) tell the AI what it can call, params are checked with strict zod schemas, and failures come back as `isError` text. Adding a command does not change the tool's schema. Command names are looked up with `Object.hasOwn`, so names like `toString` are not commands. The replies of `search`, `read`, and `write` add a `web` URL that opens the note in the web app (`worker/note_link.ts`, base from `WEB_URL`, default https://rootlore.app); the CLI does the same (`cli/src/main.rs`, base from `ROOTLORE_URL`). Both follow `cli/src/linkable_cases.txt`, and a name the screen would read as another page gets no URL.
- `write` creates a note (no `sha`; refuses if the path exists) or replaces one (`sha` from `read`; refuses if GitHub's current version differs). It goes through `commitFiles` in `worker/commit.ts`, the same base-version check as `/api/gh/commit`, so a conflict never overwrites; the answer names the current sha and tells the AI to read again. Paths must be notes the read commands can see (`.md`, no hidden folders, not `Library/`) and pass `isWritablePath`. Commit headlines end in `(MCP)`. Failures before or refused by GitHub (checks, a 4xx, the branch moving on every retry) say nothing was saved and give GitHub's reason; rate limits say so; only a failure after the commit was sent (5xx, network) says the result is unknown and asks the AI to read before writing again. Worker logs get only the error type, since GitHub's messages can quote paths. Delete and rename are left out on purpose: an AI misreading a request could lose notes, and the user would have to restore them from Git history.
- Scopes: `notes:read` is required for `/mcp`; `notes:write` gates `write`. The consent page grants both by default and only `notes:read` when the user checks "Only allow reading". The page decides the scopes, whatever the client requested. A read-only connection gets the tool with `readOnlyHint: true` and a description and `capabilities` that say how to reconnect with writing.
- The Mac app's local server (`desktop/src-tauri/src/mcp.rs`, `mcp.js`) still has the three earlier read-only tools (`search_notes`, `read_note`, `list_notes`). The note filter is shared with `worker/notes.ts`; change both places together. Its search keeps the older rule (every word must appear, ranked by how often they appear) and has no `sort`.
- Search ranking is one formula in two places: `cli/src/rank.rs` (the CLI) and `worker/search_rank.ts` (the remote MCP). Words are split on spaces and folded (NFKC, lower case, katakana to hiragana, everything but letters and digits dropped). A note matches if it has at least one word in its body, title, or path. Notes sort by how many words matched, then by BM25 (k1 1.2, b 0.75, length counted in folded characters over all notes in scope) plus 3 × idf for a word in the title (frontmatter `title`, else the first `# ` heading, else the file name) and 1.5 × idf for a word in the path, then by path. Both read the same cases from `cli/src/search_cases.json`, so a change to one formula fails the other's test until both agree. The reply carries `total`, and `more` when the limit cut the list.
- The last-change date of a note comes from GitHub's history (`history(first: 1, path:)` on the branch), never from file times. The Worker builds this query itself from a list of paths (50 at most, sent as variables) and the branch (`datesGraphQL` in `worker/proxy.ts`), so the CLI's relay allows no other query. Search asks for the dates of the notes it returns (the first 100 at most), and `sort: "new"` asks for the 100 best matches and sorts those. A failed date lookup (a rate limit, an error, a name the relay refuses) leaves those dates out and the results in relevance order; it never fails the search, and the reply's `dated` says how many dates were found. The CLI gives the lookup a short time limit and skips it for `--no-pull` in relevance order, so searching offline stays instant. The MCP `search` command takes `sort` ("relevance" or "new") like the CLI's `--sort`.
- Authorization follows the MCP authorization spec (OAuth 2.1). The Worker is the authorization server, built on `@cloudflare/workers-oauth-provider` (`worker/main.ts`), which handles discovery (`/.well-known/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server`), dynamic registration and Client ID Metadata Documents, PKCE, token issuance, refresh, and revocation. The MCP handler is `createMcpHandler` from `@modelcontextprotocol/server` (stateless; no Durable Object). The OAuth endpoints sit under `/.auth/mcp` because the landing-page Worker that owns rootlore.app already forwards `/.auth`; it also forwards `/mcp` and the two `/.well-known` documents.
- Identity comes from the existing GitHub sign-in. `/.auth/mcp` shows a consent page (client name, verified domain or an "unverified" note, the redirect host, and a warning for local apps); on Allow it runs the same flow as the desktop and CLI sign-in (`worker/auth.ts`): GitHub authorize → App install if needed → repository choice. The approved request waits in `APP_KV` for 15 minutes, encrypted, and only its random ID travels in the login cookies. The sign-in issues its own GitHub token, separate from the browser's, because refresh tokens are single-use.
- The grant's props are the same `Session` the browser keeps in its cookie (GitHub tokens and the chosen repository). The library encrypts props with a key derived from the token and stores tokens only as hashes in `OAUTH_KV`. Every tool call reads GitHub with that user's token and only the chosen repository, so one user's token cannot reach another user's notes.
- MCP access tokens last at most one hour and never outlive the GitHub token. Every MCP refresh also refreshes the GitHub token; if GitHub refuses (the user revoked Rootlore), the refresh answers `invalid_grant` and the library revokes the grant, so the AI app must sign in again. Removing an account from `ALLOWED_LOGINS` stops both tool calls and refreshes. The grant expires with the GitHub refresh token (about six months).
- Search fetches note bodies on each call (GraphQL, 250 per request, 5 requests at a time) and keeps nothing afterwards. A 3,400-note vault takes 14 GraphQL requests.
- `global_fetch_strictly_public` is on so the Worker cannot be pointed at internal addresses when it fetches a client's metadata document.

## Security

- SilverBullet executes `space-lua` blocks in notes and exposes network functions such as `net.proxyFetch`. Rootlore notes are written largely by AI, so prompt injection in a document the AI reads could plant malicious code in a note. Running with the signed-in user's permissions could then rewrite the repository or exfiltrate its contents.
- Lua can also run arbitrary JavaScript through `js.import` and `js.window`. This applies not only to `space-lua` blocks but also to `${...}` expressions in note bodies.
- Policy: vault content cannot change the UI or execute code.
  - Run Lua only from the bundled `Library/Std/` (`client/vault_web_trust.ts`). Do not load note `space-lua`, and show note `${...}` expressions as text. `GitHubSpacePrimitives` does not read a vault's own `Library/Std/`, so it cannot be impersonated.
  - `${...}` evaluation happens in exactly one place: `lua_directive.ts` when opening bundled pages. `expandMarkdown`, which handles embeds, tables, lists, and widgets, never evaluates it. We do not patch dangerous paths one by one; we disable evaluation from the start.
  - Do not load `space-style` or `.plug.js` from notes (`disableSpaceStyle` and `disablePlugs` in `/.config`). `space-style` is injected through `innerHTML`, so `</style>` could inject JavaScript.
  - CSP (written to `dist/_headers` by `scripts/build.mjs`) restricts network and asset loading to our own origin. GitHub traffic goes through the Worker at `/api/gh`. External images in notes are blocked because their URLs could carry data out.
  - CSP cannot stop navigation-based exfiltration (`location` changes). Reaching that point requires bypassing the Lua restrictions above.
- Notes shared with a link are the one place where the Worker keeps note text. Shared pages are served from `/s/<id>` under a CSP `sandbox` (no `allow-same-origin`) with `default-src 'none'`, read no cookies, and live outside `/v/`, so page content cannot reach the signed-in session. See [share-links.md](share-links.md).
- Keep visual preferences (theme, presets) outside the vault. They will be stored in the browser or as a user profile in D1, keyed to the GitHub account, and applied at startup. Themes may touch only CSS variables (`styles/theme.scss`, `colors.scss`).
- Keep URL escape hatches such as `?disableSpaceStyle=1` for broken layouts.

## Limits

GitHub quotas are per user (REST 5,000 requests/hour, GraphQL 5,000 points/hour). They are not shared between users, but they are shared with the same user's other apps and PATs.

Two quotas are shared across the whole app:

- GitHub token issuance (sign-in and refresh): 2,000 per hour app-wide.
- Cloudflare Workers requests: the free plan allows 100,000 per day.

## Obsidian syntax

Verified with SilverBullet 2.12.1.

| Syntax | SilverBullet | Plan |
| --- | --- | --- |
| `[[wikilink]]` (with folders, `\|`, `#heading`) | Supported. Same-name files appear as candidates and the shortest path wins (ADR 011). | Use as-is |
| frontmatter (tags, aliases) | Supported. Rendered as YAML. | Add a property view later |
| `#tag`, `==highlight==`, `![[embed]]` | Supported | Use as-is |
| callout `> [!note]` | note, warning, danger, and success are colored. Collapsible callouts (`-`, `+`) are not supported. | Add types and collapsing |
| `%%comment%%` | Not supported (rendered literally) | Add |
| Block reference `#^id` | Not supported | Later |

Keep conformance tests built from synthetic notes so changes in Obsidian's specification are visible. Never include real notes in tests, because the source is public.

## What we build ourselves

- `GitHubSpacePrimitives` (reads and batched fetches)
- In-app editing and saving (the Edit button)
- Sync triggers (open and refresh)
- The Worker (sign-in and relay)
- The home screen (numbers, change events, changes that need review)
- The graph (not part of SilverBullet; layout in a Web Worker, rendering with WebGL; sigma.js + graphology or d3-force + PixiJS)
- Missing Obsidian syntax
- Visual design

## AI vs. human changes

Keep a list of commit authors that should be treated as AI in the vault. Compare commits against it. Group consecutive commits by the same author within 30 minutes into one change event.

## Unverified

- Whether GitHub raw downloads support Range requests for partial PDF and video reads.
- How fast a 3,000-node graph is on a real phone.
- Whether SilverBullet's full-text search works entirely in the browser without a server. If not, add MiniSearch with `Intl.Segmenter('ja')`.
