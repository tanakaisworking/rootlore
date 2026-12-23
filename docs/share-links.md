# Share a note with a link

Decided on 2026-12-23. A note can be shared with anyone who has its link. The link opens at https://rootlore.app/s/<id>, needs no sign-in, and stops working when the owner turns sharing off.

## What a reader gets

- A read-only page with the note's text and the images it shows. Nothing else from the repository.
- Left out: frontmatter, comments (`%%…%%` and HTML comments), links to other notes (shown as plain text), embedded notes, backlinks, tags as links, footnotes, raw HTML, and images from other sites. An image appears only if the note shows it and it is a PNG, JPEG, GIF, or WebP file. SVG, PDF, and AVIF are not shared.
- Comments are removed after the note is parsed, in one pass over the whole note, which keeps three states: text, inside a comment, and inside code. Whatever is inside a comment (code blocks, links, images, headings, tables) is dropped, and a marker inside code is not a marker. A comment that is never closed hides everything after it. A comment that starts in one block (a quote, a list item, a link) and ends in another drops the block it crosses. When a shape is unclear, it is left out rather than shown. `worker/share_comments.test.ts` builds thousands of combinations and checks that nothing from inside a comment ever reaches the page.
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
| `x/<repoHash>/<pathHash>` | Finds the share of a note (one link per note). Holds the path and title for the list. |
| `u/<ownerId>/<id>` | Lists a person's shares, even after they leave the repository. |

### Turning off and saving at the same time

Every change to `meta.json` is a conditional write (If-Match on the etag it read, or If-None-Match: * to create). An update writes its new page and images first, then switches `meta.json` only if it is unchanged. Turning off first replaces `meta.json` with a tombstone (the page stops being readable at that moment), then deletes the page, images, and indexes. If an update loses the race, it deletes what it wrote and the share stays off. The tombstone is kept, so an id is never reused and a late update cannot bring a page back. If clean-up fails halfway, the page is already unreadable. An index entry is deleted only after the stored text and images are deleted, so a failed delete leaves something to find. The failure goes to error reports (only the kind), the off request answers with an error, and pressing off again (or an admin stop, or the next time a list is loaded) runs the delete again. An update that loses to turning off retries its own clean-up up to three times and reports a failure if it still cannot delete what it wrote.

Turning a note on first claims the note's index entry (`x/…`, only if it does not exist yet) with a body that holds the new id, so two people turning on the same note at once end up with one link. The new share becomes visible only if the claim is still the one it made when it writes the index (a conditional write on the claim's etag). A claim that has no `meta.json` and is older than two minutes counts as abandoned and is taken over or cleaned up.

## Who can do what

- Turn sharing on: someone who can write to the repository they have open (checked with GitHub when they turn it on).
- Turn sharing off: the person who turned it on (also after they disconnect Rootlore from the repository or lose access), or anyone who can write to the same repository. Account → Shared notes lists the person's own shares, and, for people who can write to the open repository, the shares of that repository with who shared each one.
- Admins (`ADMIN_LOGINS`) can stop a page at `/v/admin/share` by pasting its link.
- All changes need the signed-in session, the repository header (`X-Rootlore-Repo`), and the same site as origin. They are rate limited per person. Reads of shared pages are rate limited per address.
- Limits: 50 shared notes per person, 256 KB of text, 20 images per page (5 MB each, 10 MB in total). The dialog says which images were left out and why.
- Shape limits, checked before the note is parsed (`SHAPE` in `worker/share_render.ts`): quotes nested more than 12 deep, a line indented more than 80 columns, and more than 500 emphasis, bracket, or backtick marks in one paragraph (or list item, heading, or table row) are refused as too large. Inside a fenced code block and an HTML block the limit is 10,000 per run of lines without a blank line, and indentation is not limited there (a line that Markdown does not read as a fence, such as one whose info text has a backtick, or one inside an HTML block, is not counted as a fence). Code indented by four spaces, and fences indented four or more columns (for example inside a nested list), count like text. Parsing time grows much faster than the size for such notes (a 250 KB note of nested quotes took 20 seconds), and the Worker would be busy for everyone meanwhile. A 256 KB note of ordinary text, lists, and tables takes about 0.4–2 seconds in Node.

### When a note's place is reused

A shared note can disappear outside Rootlore (on GitHub, in the Mac app, with git). The share stays until the owner opens Rootlore in a browser. If a different note appears at that place first, Rootlore must not show it under the old link:

- A save that creates a new note (no previous version) at a shared note's path turns that share off instead of updating it.
- A rename or move onto a path that has a share turns that share off first (the destination had no file when the move was made, so the share is left over). The same goes for any share under a destination folder.
- Limit: if a note is deleted and a note with the same name is created, both outside Rootlore, Rootlore cannot tell it from an edit and updates the page when the owner next opens the app. The page then shows the new note's text under the old link.

## Keeping the page up to date

- A save through Rootlore (web, CLI, sync, MCP) updates the shared page by itself, after the save is answered. The time of each update is taken before the note is read, and an older read never overwrites a newer save. Turning sharing on checks the note again after the page is made, and rebuilds the page if it was saved in between. If the update fails, the save still succeeds, the page is marked out of date (the dialog and the list show it, with an Update button), and the next save or app start tries again. Failures go to error reports with only the kind of failure.
- Edits made outside Rootlore (on GitHub, in the Mac app) are picked up when the owner opens Rootlore in a browser: it compares the shared version with the current one and asks for a rebuild. Until then the page shows the older text.
- Renaming or moving the note keeps the link. Deleting it in Rootlore turns sharing off. If it disappears somewhere else, sharing turns off when the owner next opens Rootlore.
- `AUTO_PUBLISH` in `worker/share_sync.ts` switches this to manual: saves then only mark the page out of date, and the owner presses Update.

## Safety of serving it from rootlore.app

Shared pages are served from the same site as the app, so each response is locked down so that page content can never reach the signed-in session.

- `Content-Security-Policy` has `sandbox` without `allow-same-origin`. The page is treated as coming from nowhere, so it cannot read the app's cookies, localStorage, API, or Service Worker. `default-src 'none'` means no scripts, forms, frames, or outside requests. Images load only from the same address.
- The note is parsed to a syntax tree, rebuilt, and passed through an allowlist (`hast-util-sanitize`). Raw HTML is dropped, only `http`, `https`, and `mailto` links stay, and links get `rel="noopener noreferrer nofollow ugc"`.
- Pages live outside `/v/`, so the app's Service Worker does not handle them. The public code path never reads the session cookie.
- Tests cover scripts, forms, `meta refresh`, event handlers, and `javascript:` links (`worker/share_render.test.ts`, `worker/share_flow.test.ts`).

## Plan and cost

- Turning a note into a page takes CPU time in the Worker: about 10 ms for a 5 KB note and a few hundred ms for 100 KB (measured in Node, tables and lists cost more). The Workers Free plan allows 10 ms of CPU per request, so sharing needs the Workers Paid plan (30 s by default). That is why the text limit is 256 KB.
- Reading a shared page costs one R2 read for `meta.json`, one for the page, and one per image. Saving a note in Rootlore adds one R2 read per saved file (a list when more than 20 files are saved at once), and a rewrite only for notes that are shared.
- R2 Standard: 10 GB-month, 1 million writes and 10 million reads a month are free, then $0.015 (from 2027-01-01 $0.0185) per GB-month, $4.50 per million writes (including lists), $0.36 per million reads. No egress fees. At most 50 shares per person and 20 MB per page bound the storage.

## Turning it on

The feature ships turned off: `SHARE_ENABLED` is `"false"` in `wrangler.jsonc`. While it is false, `/s/` answers 404 for everything, the share controls do not show, and saves do not touch R2.

1. Create the bucket once with `npx wrangler r2 bucket create rootlore-shares`. The Worker cannot be deployed before it exists, because the binding is in `wrangler.jsonc`.
2. Deploy the Worker with `SHARE_ENABLED` still `"false"`.
3. Deploy the landing-page Worker (rootlore-bff) so that `/s` reaches this Worker.
4. Check on the real site, then set `SHARE_ENABLED` to `"true"` and deploy.

To turn it off again, set `SHARE_ENABLED` back to `"false"` and deploy. Shared pages stop being served at once, and the copies stay in the bucket until the owners turn sharing off. To delete everything, empty the bucket.

The Mac app does not show the controls yet, because its local server does not send `shareEnabled` in `/.config`. A later version will add the share endpoints to its allowlist (`desktop/src-tauri/src/local.rs`).

