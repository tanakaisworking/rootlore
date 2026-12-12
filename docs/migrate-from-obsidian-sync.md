# Moving from Obsidian Sync to Rootlore sync

日本語: [migrate-from-obsidian-sync.ja.md](migrate-from-obsidian-sync.ja.md)

This guide moves a vault you sync with Obsidian Sync (Obsidian's paid sync service) into a GitHub repository, and keeps a folder on your computer in step with it through Rootlore sync (`rootlore sync`). Obsidian keeps opening the same folder as before.

**The one rule before you start:** never run Obsidian Sync and Rootlore sync on the same folder at the same time. Both rewrite the same files, so their changes collide: you get extra conflict copies, or one side overwrites the other. Step 4 disconnects Obsidian Sync before anything starts.

## What changes

- Your GitHub repository becomes the main copy of your notes. Edits in the folder reach GitHub a few seconds after you stop typing, and changes on GitHub arrive in the folder within a minute.
- Background sync that keeps running on its own is available on Mac and Windows. On Linux, keep `rootlore sync run` running yourself.
- The Obsidian mobile app is not synced (see "On your phone" below).
- Rootlore syncs notes (`.md`, `.base`), `.canvas` files, images (png, jpg, gif, webp, avif, svg, bmp), and PDFs. Notes and `.canvas` files can be up to 1 MB, images and PDFs up to 10 MB. Other files, such as audio and video, and anything inside hidden folders (names starting with `.`) are not sent and stay in the folder.
- `.obsidian/` (themes, snippets, plugins, and their settings) is not synced at first. You can turn it on later (step 7).

## 1. Create a repository on GitHub

Create a new repository on GitHub.

- **Make it private.** Anyone can read notes in a public repository, and `.obsidian/` sync can't be turned on for a public repository, because plugin settings can contain API keys.
- **Check "Add a README file".** Sync can't start with an empty repository that has no commits yet (you'll see "The GitHub repository is empty"). If you already created it empty, add any file on GitHub and continue.

## 2. Install Rootlore and sign in

Install the Mac or Windows app from the [latest release](https://github.com/tanakaisworking/rootlore/releases/latest). The `rootlore` command inside the app does the syncing.

Signing in for sync happens in your browser: sign in with GitHub and choose the repository from step 1 (this installs Rootlore's GitHub App on that repository). In the app, Settings → Obsidian sync shows a Sign in button when you click Compare in step 5 and sign-in is needed. In a terminal, run `rootlore login`.

## 3. Choose the folder to sync

You can choose the folder of your current Obsidian vault. Nothing in it is deleted; notes that exist only there are sent to GitHub.

- Cloud folders such as iCloud Drive, Dropbox, Google Drive, and OneDrive can't be used, because two sync services on one folder cause conflicts and lost files. If your vault is in one, close Obsidian, move the vault folder outside it (for example, to `~/Vaults/`), and open it again with Obsidian's "Open folder as vault".
- Each computer syncs one folder.

## 4. Disconnect Obsidian Sync

Stop Obsidian Sync before you start.

1. Make sure Obsidian Sync has finished, so changes from your other devices are on this computer.
2. In Obsidian, open **Settings → Sync** and click **Disconnect** next to the remote vault.
3. Disconnect Obsidian Sync for this vault on your other computers and phones too. Edits on a device that stays connected go only to Obsidian Sync and never reach GitHub.

## 5. Compare before you start (changes nothing)

**In the app:** in Settings → Obsidian sync, use Choose… to pick the folder from step 3, then click Compare.

**In a terminal:**

```sh
rootlore sync init ~/Vaults/MyVault --dry-run
```

Both compare the folder with GitHub and show counts in four groups. They send nothing and change no files.

| Group | When you start |
| --- | --- |
| Same in both | Left as is |
| Only in this folder | Sent to GitHub |
| Only on GitHub | Downloaded to the folder |
| Different | The GitHub version is kept, and the folder's version is saved next to it as a `.conflicted-<date>` copy |

With a new repository, almost everything is "Only in this folder", and the README is "Only on GitHub". If "Different" is larger than you expect, check that you picked the right repository and folder.

## 6. Start syncing

**In the app:** check "It's off, or I don't use it" under Turn off Obsidian Sync, and Start syncing becomes available. It brings the folder and GitHub in step and sets sync to run at every sign-in. Sync keeps running after you close the app.

**In a terminal:**

```sh
rootlore sync init ~/Vaults/MyVault   # shows the same comparison as step 5, then syncs
rootlore sync install                 # starts background sync now and at every sign-in
```

Where background sync lives:

- macOS: a login item (`~/Library/LaunchAgents/app.rootlore.sync.plist`). The log is `~/Library/Logs/Rootlore/sync.log`.
- Windows: `app.rootlore.sync` under `HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run`. No administrator rights needed. The log is `%LOCALAPPDATA%\jp.hibachi.rootlore\logs\sync.log`.

The log records only counts and kinds of events, never file names or note text.

## 7. Later

- **Sync `.obsidian/` settings too:** turn on "Also sync .obsidian/ settings" in the app, or run `rootlore sync config --obsidian on`. Themes, snippets, plugins, and their settings stay the same across computers. Workspace layout (`workspace*.json`) isn't synced. Not available for public repositories.
- **Check on it:** the app's Obsidian sync section, or `rootlore sync status`.

## When a note differs

If a note changes both in the folder and on GitHub, the note takes the GitHub version, and a copy such as `My note.conflicted-20261212-153000.md` appears next to it. The copy holds both versions, separated by markers (`<<<<<<<`, `=======`, `>>>>>>>`). For images and PDFs, both versions are kept as they are.

1. Read the copy and edit the original note to what you want to keep. The app's conflict list opens the note and the copy in Obsidian.
2. Delete the copy.

The next sync sends your edited note and removes the copy from GitHub too. Until then, the conflict is listed in the app and in `rootlore sync status`, and a Mac or Windows notification appears.

If many files disappear at once (more than 20, for example), Rootlore holds the deletions instead of sending them, in case it was a mistake. Run `rootlore sync confirm-deletes` to send them, or `rootlore sync restore` to bring the files back.

## Stopping

- **Pause:** Pause in the app, or `rootlore sync pause` (resume with `rootlore sync resume`).
- **Stop for good:** Stop background sync in the app, or `rootlore sync uninstall`. Background sync stops and no longer starts at sign-in. The notes in the folder and on GitHub both stay as they are.

## Going back to Obsidian Sync

1. Stop Rootlore sync for good, as above.
2. Clean up any `.conflicted-` copies left in the folder first, or Obsidian Sync will upload them.
3. In Obsidian, open **Settings → Sync** and connect to the remote vault again.

The GitHub repository stays, so you can start Rootlore sync again later.

## On your phone

The Obsidian mobile app's folder isn't synced by Rootlore. Once you disconnect Obsidian Sync, the vault on your phone stops updating, and edits made there don't reach anywhere else.

To use your notes from a phone:

- **The web app:** open [rootlore.app/v](https://rootlore.app/v/) in the browser and sign in with GitHub. It reads and writes the same GitHub repository directly. It is in beta, and reading on phones is still being improved.
- **AI apps (remote MCP):** add `https://rootlore.app/mcp` to an AI app that supports remote MCP servers, such as Claude or ChatGPT. The app can then search and read your notes and write summaries back. It can't delete or rename notes. How to add it differs by app; see "Use with AI apps (MCP)" in the README.
