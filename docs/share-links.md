# Share a note with a link

Decided on 2026-12-23. A note can be shared with anyone who has its link. The link opens at https://rootlore.app/s/<id>, needs no sign-in, and stops working when the owner turns sharing off.

## What a reader gets

- A read-only page with the note's text and the images it shows. Nothing else from the repository.
- Left out: frontmatter, links to other notes (shown as plain text), embedded notes, backlinks, tags as links, footnotes, raw HTML, and images from other sites. An image appears only if the note shows it and it is a PNG, JPEG, GIF, or WebP file. SVG, PDF, and AVIF are not shared.
- Comments: **a note that contains a comment mark is not shared.** If the note (without its frontmatter) has `%%` or `<!--` anywhere, including inside code, Rootlore does not share it and tells the owner the line of the first mark and that removing the marks makes it shareable. A closing `-->` alone does not block (an arrow in plain text is fine), because nothing is hidden unless a comment opens. Marks written as character references (`&#37;&#37;`, `&lt;!--`) or with a backslash are not comment marks, so they do not block, and they show on the page as plain text. The check is a plain text search on the note before it is parsed (`refuseComments` in `worker/share_comments.ts`). It does not depend on how the parser splits the text. Earlier versions removed comments after parsing and refused only what they could not read; each of four verification rounds found another form that got past that, so the rule is now one that can be checked by reading. Of 551 real Markdown files 148 (27%) are refused for a mark, and none for a limit. When 30, 100, or 400 lines of source code are pasted into a note, 1, 1, and 3 files out of 60 are refused because the code itself contains `%%` or `<!--`.
- Bare URLs and email addresses still become links, but the parser's own scanner for them is not used: after an unclosed `[` it looks back over every earlier part for each word, so a 250 KB note took more than 20 seconds. The same links are made after parsing, from the finished text (`linkifyBareUrls` in `worker/share_render.ts`). On a sample with URLs followed by punctuation, in brackets, in tables, and email addresses, the trees are identical.
- Names of other notes are not shown even in odd forms. `[[Folder/*x*/Note]]` (a marker inside the name splits it into several parts), `[label](name with spaces.md)` (not read as a link), and the like show only the label, or nothing.
- Images are copied without location and other details (EXIF, XMP, IPTC, comments, thumbnails, text chunks, trailing data). The photo's orientation is kept as a small EXIF that holds only the orientation. JPEG, PNG, GIF, and WebP are handled (`worker/share_image.ts`). If an image is damaged or cannot be cleaned safely, it is not shared and the dialog says so. AVIF cannot be cleaned safely, so it is not shared, and the dialog says why.
- The id is 128 random bits (22 characters). The URL has no note name, repository name, or owner name. Turning sharing off and on again makes a new id, so an old link stays dead.
- Every response from `/s/` sends `X-Robots-Tag: noindex, nofollow, noarchive` (and the page has the same `meta`), `Cache-Control: no-store`, and `Referrer-Policy: no-referrer`. There is no option to be indexed.

## Where the copy lives

A shared note is the one place where Rootlore keeps note text on its own side. The copy is in one R2 bucket (binding `SHARES`, named `rootlore-shares`), only for notes that are shared, and only while they are shared. Turning sharing off, deleting the note in Rootlore, or an admin stopping the page deletes the copy. Signing out of Rootlore or removing the GitHub App does not turn sharing off by itself. The owner can stop each link from Account → Shared notes, and an admin can stop one by its link.

Why R2 and not KV or reading GitHub on every view:

| Option | Why not |
| --- | --- |
| Read from GitHub on each view | The server would need a long-lived GitHub credential for the owner (or the App's private key) and could read the whole repository. GitHub's rate limit would be shared by every reader. |
| Workers KV | KV is eventually consistent. After "off", other regions can keep serving the old copy for the cache time (30–60 seconds or more). R2 is strongly consistent for reads, lists, and deletes. |
| D1 + R2 | Two resources where one is enough. |

Objects in the bucket:

| Key | Content |
| --- | --- |
| `s/<id>/meta.json` | The source of truth. State, owner id, repository, path, version, image list. Turning off replaces it with a tombstone that has no note data. |
| `s/<id>/<version>/page.html` | The rendered note. A new version is written for every update, then `meta.json` is switched to it. |
| `s/<id>/a/<assetId>` | Images the note shows. |
| `x/<repoHash>/<pathHash>` | Finds the share of a note (one link per note). Holds the path and title for the list. After the share is turned off or the note moves away, the entry stays as an empty object with no id, path, or title, and is used again when a note at that place is shared. |
| `u/<ownerId>/<id>` | Lists a person's shares, even after they leave the repository. |

### Turning off and saving at the same time

Every change to `meta.json` is a conditional write (If-Match on the etag it read, or If-None-Match: * to create). An update writes its new page and images first, then switches `meta.json` only if it is unchanged. Turning off first replaces `meta.json` with a tombstone (the page stops being readable at that moment), then deletes the page, images, and indexes. If an update loses the race, it deletes what it wrote and the share stays off. The tombstone is kept, so an id is never reused and a late update cannot bring a page back. If clean-up fails halfway, the page is already unreadable. An index entry is given up only after the stored text and images are deleted, so a failed delete leaves something to find. The failure goes to error reports (only the kind), the off request answers with an error, and pressing off again (or an admin stop, or the next time a list is loaded) runs the delete again. An update that loses to turning off retries its own clean-up up to three times and reports a failure if it still cannot delete what it wrote.

Turning a note on first claims the note's index entry (`x/…`, only if it does not exist yet) with a body that holds the new id, so two people turning on the same note at once end up with one link. The new share becomes visible only if the claim is still the one it made when it writes the index (a conditional write on the claim's etag). A claim that has no `meta.json` and is older than two minutes counts as abandoned and is taken over or cleaned up.

An index entry in `x/…` is never deleted, whether a share is turned off, a note moves, or a list cleans up after a turn-off that stopped halfway. It is emptied with a conditional write that applies only while it still holds the id of that share. R2 cannot delete conditionally, and a delete whose answer is slow could land after someone has shared a new note at the same place and remove the entry of the new share.

## Who can do what

- Turn sharing on: someone who can write to the repository they have open (checked with GitHub when they turn it on), **and who is listed in `SHARE_LOGINS`** (comma-separated GitHub logins, not case sensitive; `"*"` opens it to everyone). With `SHARE_ENABLED` at `"true"`, a person who is not listed does not see the share controls, and the server refuses to turn sharing on for them (403, `not_allowed`). An empty or missing `SHARE_LOGINS` lists nobody, so forgetting to set it never opens the feature to everyone. The check is one function on the server (`shareOpenTo` in `worker/share_env.ts`), used by both the settings sent to the screen and the turn-on request. Reading shared pages, turning sharing off, the list in Account → Shared notes, rebuilding a page, saves that update a shared page, and the admin stop all keep working for someone who is removed from the list. They can no longer turn sharing on for new notes. The screen keeps Account → Shared notes (list, stop, update) for someone who is not listed but still has shares (`shareManage` in the settings sent to the screen, one R2 list when the feature is on); it hides the share dialog and the editor button.
- Turn sharing off: the person who turned it on (also after they disconnect Rootlore from the repository or lose access), or anyone who can write to the same repository. Account → Shared notes lists the person's own shares, and, for people who can write to the open repository, the shares of that repository with who shared each one.
- Admins (`ADMIN_LOGINS`) can stop a page at `/v/admin/share` by pasting its link.
- All changes need the signed-in session, the repository header (`X-Rootlore-Repo`), and the same site as origin. They are rate limited per person. Reads of shared pages are rate limited per address.
- Limits: 50 shared notes per person, 128 KB of text, 2,500 non-empty lines, 20 images per page (5 MB each, 10 MB in total). The dialog says which images were left out and why.
- Shape limits, checked before the note is parsed (`SHAPE` and `checkShape` in `worker/share_render.ts`). They do not read Markdown. They count what a line looks like, whether or not it is inside code, so a shape the counter misreads cannot get past it. A note over any limit is refused as too large, and the dialog suggests breaking long runs with blank lines or splitting the note. Parsing time grows much faster than the size for some shapes (a 250 KB note of nested quotes took 20 seconds, a tight list of 33,000 items 3.5 seconds, 20,000 quotes separated by blank lines 23 seconds), and the Worker would be busy for everyone meanwhile.
  - A *chunk* is a run of lines separated by lines of only spaces and tabs. Nothing else ends a chunk, so a line of only a full-width space or only `>` does not. Marks that slow the parser (`* _ ~ = [ ] ( ) !`, backtick, `<`, `&`, and backslash) are counted per chunk, at most 5,000 in one chunk. The squares of the chunk counts are added up for the whole note, at most 25,000,000 (the time for a run of emphasis marks grows with the square of the count).
  - At most 10,000,000 for the sum, over all chunks, of (the number of `<`, `]`, and backticks right after a backslash) in a chunk times the number of characters in that chunk. An unclosed `<?` or `<!A` makes the parser read to the end of the chunk, once for each `<`, so the time follows this product (a chunk of 2,500 of them in 117 KB took 2.6 seconds; 5,000 in 234 KB took 11.8 seconds). A backtick after a backslash behaves the same way: it opens a code span of length 1, but the search for the end of a code span does not skip the backslash and sees runs of length 2, so no end is found (2,500 of them in 125 KB took 6.5 seconds in the real workerd). `]` was added because a line of `![` followed by about 2,500 lines containing `]]` took 3 seconds at 99 KB. A list of more than about 100 links without a blank line is refused by this limit, so put blank lines between groups.
  - At most 2,500 non-empty lines (the time for quotes, headings with an underline, and list items grows with the square of the line count).
  - At most 15,000 parts in total: the marks above, table separators (`|`), and the container marks at the start of lines.
  - At most 16 container marks at the start of one line (`>`, a bullet, a number, or a footnote definition `[^name]:`, mixed or not), and at most 120 columns of leading indent (a tab is 4). A footnote definition counts because the parser keeps reading what follows it as nested content: a line of `[^1]:` followed by 10,000 of `-` took 10 seconds at 20 KB.
- How the values were chosen (Mac mini, a real workerd with R2): each limit is about 1.2 to 7 times the largest value in 551 real Markdown files. The parser has slow shapes that nobody has listed yet (every round of searching found a new family), so the counting limits are not the only guard. The text limit is 128 KB, because many slow shapes grow with the square of the size and halving it cuts their time to about a quarter. The acceptance check is a random search for the slowest note that passes the limits (three runs with different seeds, 1,290 to 1,686 shapes each, then the slowest 14 of each run re-measured in the real workerd): nothing took more than 0.42 seconds. Before the 128 KB limit and the `&` and backslash marks, the same searches found shapes at 6 and 18 seconds. A note at the `<` limit (about 460 unclosed `<?` in 21 KB, or the same total spread over many chunks) takes about 0.1 seconds. Shapes that are accepted at the limit, from slowest: a chunk of 5,000 emphasis marks (about 0.5 s), 2,500 quotes separated by blank lines with emphasis (0.36 s), a 2,400-row table (0.33 s), a 3-level loose list with emphasis (0.2 s), a table of 7,000 columns (0.17 s), and 128 KB of plain text (0.04 s). A table of what each limit would refuse:

  | Limit | Value | Largest in 551 real files | Refused of 551 |
  | --- | --- | --- | --- |
  | Marks in one chunk | 5,000 | 3,950 | 0 |
  | Sum of squares | 25,000,000 | 15,655,125 | 0 |
  | Sum of (`<`, `]`, and escaped backtick count) × chunk length | 10,000,000 | 2,698,859 | 0 |
  | Non-empty lines | 2,500 | 2,072 | 0 |
  | Parts in total | 15,000 | 7,430 | 0 |
  | Container marks per line (with footnote definitions) | 16 | 2 | 0 |
  | Leading indent | 120 | 84 | 0 |
  | Text size | 128 KB | 112 KB | 0 |

  Pasting 30, 100, and 400 lines of source code into a note (60 files each, in a fence, in a list item, in a nested list item, and indented by four spaces) was never refused for a limit (a few files are refused for a comment mark in the code itself, see above). With every blank line removed from the pasted code (150 TypeScript, Rust, and SCSS files), 400 lines had at most 1,859 counted marks, so a code line has to hold about 12 counted marks on average (brackets, parentheses, underscores, and the like) before a 400-line block without a blank line is refused. Of the 551 files, none is refused for a limit.

### When a note's place is reused

A shared note can disappear outside Rootlore (on GitHub, in the Mac app, with git). The share stays until the owner opens Rootlore in a browser. If a different note appears at that place first, Rootlore must not show it under the old link:

- A save that creates a new note (no previous version) at a shared note's path turns that share off instead of updating it. The turn-off happens **before the commit is sent**: right after the server has checked with GitHub that no file is there, and the commit goes out after the turn-off has finished, or after the time limit below has passed. When it finishes in time, there is no moment in which the old link can show the new note. It is one function (`beforeCommit` in `worker/share_sync.ts`, called from `commitFiles`), so the screen's save and the MCP `write` take the same path. Editing a note that exists (the save carries its version) never reaches it.
- A rename or move onto a path that has a share turns that share off before the move is sent (the destination had no file when the move was decided, so the share is left over), and the same goes for any share under a destination folder (`beforeMove`, called from `editTree`).
- After a rename or move, the shares of the moved notes are switched to the new place **before the answer is sent** (`moved`, awaited in `worker/move.ts`). Whoever gets the answer can delete the note, create one at either place, or press Share at once, and finds the share where the note is.
- Each turn-off is tried up to three times (a failed bucket write, or a failed read of the index or `meta.json`, is tried again, and a turn-off that wrote the tombstone but failed while deleting the copies is finished by the retry).
- **Time limit.** One save or move waits for the bucket at most 3 seconds in total (`STORE_WAIT_MS` in `worker/share_sync.ts`). All tries, a repeated check when the branch moved, and the switch after a move share that time. When it runs out before the save or move is sent, it is handled like three failed tries: the save or move goes on, the failure is reported (`stop`, kind `ShareStoreTimeout`), and the step after the save tries once more. When it runs out during the switch after a move, the answer is sent, the switch goes on in the background, and it is reported as `move`. If the time had already run out before the move was sent, the switch runs in the background too, and only the `stop` is reported.
- Work that finishes after the answer never touches a share that someone made in the meantime. The server notes when it saw that no file was at the place, and later steps stop only shares created before that time. A search result that arrives after the time limit is not used. If a move switches a share late and someone has already shared the note at its new place, the new link stays and the older one is turned off, so the note keeps one link.
- When the feature is off (`SHARE_ENABLED` is not `"true"`), none of this runs and a save or move adds no work or wait. Editing a note that exists, and moving a file that is not a note, do not wait for the bucket either.
- Limit: if all three tries fail or the time runs out, the save or move still goes through, because a fault on the sharing side must not stop people who share nothing from saving. If the step after the save fails too, the old link stays readable, and the owner's next check can show the new note under it. If someone presses Share on the new note before that step has stopped the old share, they get the old link, which then stops working. Pressing Share again makes a new one.
- Limit: if the switch after a move takes longer than the time limit, the old order problems can appear until it finishes in the background. If the moved note is deleted and a new note is created at its new place in that time, the old link can stay readable and show the new note after the owner's next check. If a new note is created at the place the note moved from, the moved note's share can be turned off. If the switch fails, the share stays at the old place.
- Limit: turning a share off after a delete runs after the answer and is not waited for. If another shared note is moved to the same place before that has finished, the link of the moved note can be turned off. It stops a link, it never shows a wrong note.
- Limit: if a note is deleted and a note with the same name is created, both outside Rootlore, Rootlore cannot tell it from an edit and updates the page when the owner next opens the app. The page then shows the new note's text under the old link.

## When a shared note can no longer be shared

An edit can turn a shared note into one that is refused: the note now has a comment mark, or it is over a limit. Showing the previous copy would be wrong, because the person who edited may have meant to hide that text (they put it inside a comment, for example). So the page stops being readable:

- The page answers 404, like a link that was never shared. The saved page and images are deleted from the bucket after `meta.json` is switched (a conditional write, like every other change), so a failure while deleting leaves nothing readable. Turning sharing off later deletes whatever is left.
- The dialog and Account → Shared notes say that the page cannot be opened, why, and which line to look at. The link and the Stop button stay. Saving a note that is fine again rebuilds the page at the same link, with the same id.
- A temporary failure (GitHub cannot be reached, a rate limit) is different. Nobody changed what may be shown, so the previous copy stays and the page is marked out of date, as before.
- Turning sharing on for a note that is refused fails with the same reason and creates nothing.

## Keeping the page up to date

- A save through Rootlore (web, CLI, sync, MCP) updates the shared page by itself, after the save is answered. The time of each update is taken before the note is read, and an older read never overwrites a newer save. Turning sharing on checks the note again after the page is made, and rebuilds the page if it was saved in between. If the update fails, the save still succeeds, the page is marked out of date (the dialog and the list show it, with an Update button), and the next save or app start tries again. Failures go to error reports with only the kind of failure.
- Edits made outside Rootlore (on GitHub, in the Mac app) are picked up when the owner opens Rootlore in a browser: it compares the shared version with the current one and asks for a rebuild. Until then the page shows the older text.
- Renaming or moving the note keeps the link (the one exception is a switch that finishes late, after someone shared the note at its new place, see above). Deleting it in Rootlore turns sharing off. If it disappears somewhere else, sharing turns off when the owner next opens Rootlore.
- `AUTO_PUBLISH` in `worker/share_sync.ts` switches this to manual: saves then only mark the page out of date, and the owner presses Update.
- When one save contains many shared notes, the pages are rebuilt one at a time with a 25 ms pause between them, so other requests are not kept waiting for the whole batch. With ten notes of the slowest accepted shape (0.5 s each), another person's request waited at most about 0.7 seconds, one note's worth. Without the pause it was 1.5 seconds.

## Safety of serving it from rootlore.app

Shared pages are served from the same site as the app, so each response is locked down so that page content can never reach the signed-in session.

- `Content-Security-Policy` has `sandbox` without `allow-same-origin`. The page is treated as coming from nowhere, so it cannot read the app's cookies, localStorage, API, or Service Worker. `default-src 'none'` means no scripts, forms, frames, or outside requests. Images load only from the same address.
- The note is parsed to a syntax tree, rebuilt, and passed through an allowlist (`hast-util-sanitize`). Raw HTML is dropped, only `http`, `https`, and `mailto` links stay, and links get `rel="noopener noreferrer nofollow ugc"`.
- Pages live outside `/v/`, so the app's Service Worker does not handle them. The public code path never reads the session cookie.
- Tests cover scripts, forms, `meta refresh`, event handlers, and `javascript:` links (`worker/share_render.test.ts`, `worker/share_flow.test.ts`).

## Plan and cost

- With `SHARE_LOGINS` at `"*"`, the only limits are per account (50 notes, 20 MB per page), and a GitHub account is free to create. Total stored size is not capped. Look at the bucket size now and then, and if it grows too fast, set `SHARE_ENABLED` back to `"false"` (pages stop being served at once) or limit `SHARE_LOGINS` as in step 5 above. An admin can stop a single page at `/v/admin/share`.
- Turning a note into a page takes CPU time in the Worker: about 10 ms for a 5 KB note and a few hundred ms for 100 KB (measured in Node, tables and lists cost more). The Workers Free plan allows 10 ms of CPU per request, so sharing needs the Workers Paid plan (30 s by default). That is why the text limit is 128 KB (many slow shapes grow with the square of the size, so halving the limit cuts their time to about a quarter).
- Reading a shared page costs one R2 read for `meta.json`, one for the page, and one per image. Saving a note in Rootlore adds one R2 read per saved file (a list when more than 20 files are saved at once), one more read before the save is sent for a note that is new, and a rewrite only for notes that are shared. A move adds about three reads (a list of the repository's shares for a folder).
- R2 Standard: 10 GB-month, 1 million writes and 10 million reads a month are free, then $0.015 (from 2027-01-01 $0.0185) per GB-month, $4.50 per million writes (including lists), $0.36 per million reads. No egress fees. At most 50 shares per person and 20 MB per page bound the storage.

## Turning it on

`SHARE_ENABLED` in `wrangler.jsonc` has been `"true"` since 2026-12-24. `SHARE_LOGINS` is `"*"` in `wrangler.jsonc`, so everyone who can write to the repository they have open can turn sharing on. On a new instance, set it to `"false"` first and follow the steps below. While it is false, `/s/` answers 404 for everything, the share controls do not show, and saves do not touch R2.

1. Create the bucket once with `npx wrangler r2 bucket create rootlore-shares`. The Worker cannot be deployed before it exists, because the binding is in `wrangler.jsonc`.
2. Deploy the Worker with `npm run deploy`, with `SHARE_ENABLED` still `"false"`.
3. Deploy the landing-page Worker (rootlore-bff) so that `/s` reaches this Worker.
4. Check on the real site (with `SHARE_ENABLED` still `"false"`, nothing shows).
5. Say who may turn sharing on. The default is everyone: `SHARE_LOGINS` in `vars` of `wrangler.jsonc` is `"*"`. On a copy of this repository, leave it only if you want everyone who can sign in to be able to share (sign-in is open to anyone with a GitHub account unless `ALLOWED_LOGINS` is set). To limit it to a few people, remove that line **and merge the removal to main**, and store their logins as a secret before the deploy: `npx wrangler secret put SHARE_LOGINS` (type `login1,login2` when it asks). The repository is public, so it does not hold account names. If main still has `"SHARE_LOGINS": "*"`, the next deploy replaces the secret and opens sharing to everyone again, with nothing to show it. A secret stays across deploys. "Nobody sees the controls until a value is set" is about the secret only, once the line is removed. A variable and a secret cannot share a name: Cloudflare's documentation says deploying the variable replaces the secret (not confirmed on this account yet). If the deploy refuses the name, run `npx wrangler secret delete SHARE_LOGINS` first. Until the deploy that follows, nobody sees the controls, and reading, turning off, the list, and updates keep working. To check the switch after it, run `npx wrangler secret list` (`SHARE_LOGINS` is no longer listed) and open `/v/.config` signed in as an account that was never on the old list (`shareEnabled` is `true`). Seeing `true` for your own account proves nothing, because you were on the old list.
6. Turn it on by setting `SHARE_ENABLED` to `"true"` in `wrangler.jsonc`, merging that to main, and deploying with `npm run deploy`. Always deploy with `npm run deploy`, which builds the screen first. `npx wrangler deploy` alone does not build, so an old `dist` ships an old screen. A `--var` given only on the command line is lost at the next deploy, which uses the value in the file again, so change `SHARE_ENABLED` in the file.

To turn it off again, set `SHARE_ENABLED` back to `"false"`, deploy, and merge the same change to main. If main still says `"true"`, the next deploy turns sharing on again. Shared pages stop being served at once, and the copies stay in the bucket until the owners turn sharing off. To delete everything, empty the bucket.

The Mac app does not show the controls yet, because its local server does not send `shareEnabled` in `/.config`. A later version will add the share endpoints to its allowlist (`desktop/src-tauri/src/local.rs`).

