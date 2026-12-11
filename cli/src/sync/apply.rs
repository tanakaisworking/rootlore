// 計画の実行。手元のファイルを書き換える・退避するのは、書く直前に読んだ SHA が計画のときと同じ場合だけ。
// 変わっていたら何もせず、次の周回の計画に任せる（途中で止まっても、次の周回が手元と GitHub の今から決め直す）。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

use super::plan::{Action, Shas};
use super::remote;
use super::scan::{stat, Seen};
use super::state::{FileState, Held, StateDir, SyncState};
use crate::{conflict_copy_name, git_blob_sha, merge3, now_secs, stamp, write_atomic, Api, Repo, Result, Sent, MAX_NOTE_BYTES};

/// 1回のコミットに入れる上限（Worker は 100 件・合計 10MB まで）
const BATCH_FILES: usize = 100;
const BATCH_BYTES: usize = 9 * 1_048_576;

pub struct Ctx {
    pub api: Api,
    pub repo: Repo,
    pub folder: PathBuf,
    pub dir: StateDir,
}

#[derive(Default, Debug)]
pub struct Report {
    pub uploaded: Vec<String>,
    pub downloaded: Vec<String>,
    pub merged: Vec<String>,
    /// （ノート、食い違いの写し、手元の本文を残した場所）
    pub conflicts: Vec<(String, String, PathBuf)>,
    pub trashed: Vec<String>,
    pub held: Vec<Held>,
    /// 送る間に GitHub が先に変わった。一覧を取り直して計画し直す
    pub retry: bool,
}

impl Report {
    pub fn absorb(&mut self, other: Report) {
        self.uploaded.extend(other.uploaded);
        self.downloaded.extend(other.downloaded);
        self.merged.extend(other.merged);
        self.conflicts.extend(other.conflicts);
        self.trashed.extend(other.trashed);
        for h in other.held {
            if !self.held.iter().any(|x| x.path == h.path) {
                self.held.push(h);
            }
        }
        self.retry = other.retry;
    }

    fn hold(&mut self, path: &str, reason: impl Into<String>) {
        self.held.push(Held { path: path.to_string(), reason: reason.into() });
    }
}

/// 手元のファイルの今
#[derive(PartialEq)]
enum Now {
    Missing,
    File(String),
    /// フォルダなど、ファイルでないもの
    Other,
}

fn now_at(file: &Path) -> Now {
    match fs::symlink_metadata(file) {
        Err(_) => Now::Missing,
        Ok(meta) if meta.is_file() => match fs::read(file) {
            Ok(data) => Now::File(git_blob_sha(&data)),
            Err(_) => Now::Other,
        },
        Ok(_) => Now::Other,
    }
}

enum Wrote {
    Done(Option<u64>, Option<u64>),
    /// 手元が計画のときから変わっていた。書いていない
    Changed,
}

/// フォルダの中の場所。途中のフォルダがシンボリックリンクやファイルなら、外に書かないよう断る
fn inside(folder: &Path, rel: &str) -> std::result::Result<PathBuf, String> {
    let mut at = folder.to_path_buf();
    let parts: Vec<&str> = rel.split('/').collect();
    for part in &parts[..parts.len() - 1] {
        at.push(part);
        if let Ok(meta) = fs::symlink_metadata(&at) {
            if !meta.is_dir() {
                return Err("途中のフォルダがシンボリックリンクかファイルなので、書けません".into());
            }
        }
    }
    Ok(folder.join(rel))
}

/// 手元が expect（None は「ない」）のままなら data を書く
fn guarded_write(folder: &Path, rel: &str, expect: Option<&str>, data: &[u8]) -> std::result::Result<Wrote, String> {
    let file = inside(folder, rel)?;
    let ok = match (now_at(&file), expect) {
        (Now::Missing, None) => true,
        (Now::File(sha), Some(want)) => sha == want,
        _ => false,
    };
    if !ok {
        return Ok(Wrote::Changed);
    }
    write_atomic(&file, data)?;
    let meta = fs::symlink_metadata(&file).map_err(|e| e.to_string())?;
    let (size, mtime) = stat(&meta);
    Ok(Wrote::Done(Some(size), mtime))
}

/// 送るもの
struct Outgoing {
    path: String,
    text: String,
    /// GitHub の今の版（送るときの baseSha）
    remote: Option<String>,
    after: After,
}

enum After {
    /// 手元のファイルをそのまま送った。stat は読む前の手元
    Uploaded { stat: (u64, Option<u64>) },
    /// まとめた本文を送った。手元が local_sha のままなら、まとめた本文に書き換える
    Merged { local_sha: String, local_text: String },
}

struct ConflictJob {
    path: String,
    local_sha: String,
    local_text: String,
    remote: String,
    theirs: Vec<u8>,
    marked: String,
}

/// 手元のノートを本文として読む。送れないもの（大きすぎる、UTF-8 でない）は理由を返す
fn read_text(file: &Path) -> std::result::Result<Option<(String, String, (u64, Option<u64>))>, String> {
    let Ok(meta) = fs::symlink_metadata(file) else { return Ok(None) };
    if !meta.is_file() {
        return Ok(None);
    }
    let st = stat(&meta);
    let Ok(data) = fs::read(file) else { return Ok(None) };
    if data.len() > MAX_NOTE_BYTES {
        return Err("1MB を超えるので送りません".into());
    }
    let sha = git_blob_sha(&data);
    let text = String::from_utf8(data).map_err(|_| "UTF-8 ではないので送りません".to_string())?;
    Ok(Some((sha, text, st)))
}

pub fn apply(ctx: &mut Ctx, state: &mut SyncState, actions: &[Action], local: &BTreeMap<String, Seen>) -> Result<Report> {
    let mut report = Report::default();
    let folder = ctx.folder.clone();

    // 変わっていないファイルの大きさと時刻を記録し直す（次の走査で SHA の計算を省く。新しすぎる時刻は scan が外している）
    for (path, seen) in local {
        if let Some(f) = state.files.get_mut(path) {
            if f.sha == seen.sha && seen.mtime.is_some() {
                f.size = Some(seen.size);
                f.mtime = seen.mtime;
            }
        }
    }

    // 記録だけで済むもの
    for action in actions {
        match action {
            Action::Record { path, sha } => {
                // base の本文を残してから記録する（読んだ中身が計画のときと違えば、次の周回に任せる）
                if let Ok(data) = fs::read(folder.join(path)) {
                    if git_blob_sha(&data) == *sha {
                        ctx.dir.put_object(&data)?;
                        let seen = local.get(path);
                        state.files.insert(path.clone(), FileState { sha: sha.clone(), size: seen.map(|s| s.size), mtime: seen.and_then(|s| s.mtime) });
                    }
                }
            }
            Action::Forget { path } => {
                state.files.remove(path);
            }
            Action::HoldLocalDelete { path } => {
                report.hold(path, "手元で消えました。削除の送信にはまだ対応していないので、GitHub ではそのままです");
            }
            Action::HoldCaseClash { path } => {
                report.hold(path, "大文字小文字だけが違うノートやフォルダと重なるので、そろえていません");
            }
            _ => {}
        }
    }

    // GitHub から取る本文（取り込むもの、まとめる相手、手元に残っていない base）
    let mut need: BTreeSet<String> = BTreeSet::new();
    for action in actions {
        match action {
            Action::Download { remote, .. } => {
                need.insert(remote.clone());
            }
            Action::Merge { base, remote, .. } => {
                need.insert(remote.clone());
                if let Some(b) = base {
                    if ctx.dir.object(b).is_none() {
                        need.insert(b.clone());
                    }
                }
            }
            _ => {}
        }
    }
    let bodies: HashMap<String, Vec<u8>> =
        if need.is_empty() { HashMap::new() } else { remote::blobs(&mut ctx.api, &ctx.repo, &need.into_iter().collect::<Vec<_>>())? };
    let body = |sha: &str| bodies.get(sha).ok_or_else(|| format!("GitHub から本文を取れませんでした: {sha}"));

    // GitHub の変更を手元へ
    for action in actions {
        let Action::Download { path, remote, local } = action else { continue };
        let data = body(remote)?;
        ctx.dir.put_object(data)?;
        match guarded_write(&folder, path, local.as_deref(), data) {
            Ok(Wrote::Done(size, mtime)) => {
                state.files.insert(path.clone(), FileState { sha: remote.clone(), size, mtime });
                report.downloaded.push(path.clone());
            }
            Ok(Wrote::Changed) => {}
            Err(e) => report.hold(path, format!("手元に書けません（{e}）")),
        }
    }

    // 両方の変更をまとめる
    let mut outgoing: Vec<Outgoing> = vec![];
    let mut conflicts: Vec<ConflictJob> = vec![];
    for action in actions {
        let Action::Merge { path, base, remote, .. } = action else { continue };
        let (local_sha, mine) = match read_text(&folder.join(path)) {
            Ok(Some((sha, text, _))) => (sha, text),
            Ok(None) => continue,
            Err(reason) => {
                report.hold(path, reason);
                continue;
            }
        };
        let theirs_bytes = body(remote)?.clone();
        let Ok(theirs) = String::from_utf8(theirs_bytes.clone()) else {
            report.hold(path, "GitHub の版が UTF-8 ではないので、まとめられません");
            continue;
        };
        let ancestor = match base {
            None => String::new(),
            Some(b) => {
                let data = ctx.dir.object(b).or_else(|| bodies.get(b).cloned()).ok_or_else(|| format!("前回の版の本文がありません: {b}"))?;
                match String::from_utf8(data) {
                    Ok(text) => text,
                    Err(_) => {
                        report.hold(path, "前回の版が UTF-8 ではないので、まとめられません");
                        continue;
                    }
                }
            }
        };
        match merge3(&ancestor, &mine, &theirs) {
            // 手元の変更は GitHub にもう入っている。手元を GitHub の版にするだけ
            Ok(merged) if merged == theirs => {
                ctx.dir.put_object(&theirs_bytes)?;
                match guarded_write(&folder, path, Some(&local_sha), &theirs_bytes) {
                    Ok(Wrote::Done(size, mtime)) => {
                        state.files.insert(path.clone(), FileState { sha: remote.clone(), size, mtime });
                        report.merged.push(path.clone());
                    }
                    Ok(Wrote::Changed) => {}
                    Err(e) => report.hold(path, format!("手元に書けません（{e}）")),
                }
            }
            Ok(merged) => outgoing.push(Outgoing {
                path: path.clone(),
                text: merged,
                remote: Some(remote.clone()),
                after: After::Merged { local_sha, local_text: mine },
            }),
            Err(marked) => conflicts.push(ConflictJob { path: path.clone(), local_sha, local_text: mine, remote: remote.clone(), theirs: theirs_bytes, marked }),
        }
    }

    // 手元の変更を送る
    for action in actions {
        let Action::Upload { path, remote, .. } = action else { continue };
        match read_text(&folder.join(path)) {
            Ok(Some((_, text, st))) => outgoing.push(Outgoing { path: path.clone(), text, remote: remote.clone(), after: After::Uploaded { stat: st } }),
            Ok(None) => {}
            Err(reason) => report.hold(path, reason),
        }
    }
    send_all(ctx, state, outgoing, &mut report)?;
    ctx.dir.save(state)?;

    // まとまらなかったもの
    for job in conflicts {
        settle_conflict(ctx, state, job, &mut report)?;
        ctx.dir.save(state)?;
    }

    // GitHub で消えたもの（手元が前回のままのときだけ、退避して消す）
    let when = stamp(now_secs());
    for action in actions {
        let Action::TrashLocal { path, local } = action else { continue };
        let file = folder.join(path);
        let Ok(data) = fs::read(&file) else { continue };
        if git_blob_sha(&data) != *local {
            continue;
        }
        write_atomic(&ctx.dir.trash_path(path, &when), &data)?;
        if fs::remove_file(&file).is_ok() {
            state.files.remove(path);
            report.trashed.push(path.clone());
        }
    }
    Ok(report)
}

/// まとめて送る。Worker に断られた（400）ものは1件ずつ送り直し、それでも断られたものだけを残す
fn send_all(ctx: &mut Ctx, state: &mut SyncState, outgoing: Vec<Outgoing>, report: &mut Report) -> Result<()> {
    let mut batches: Vec<Vec<Outgoing>> = vec![];
    let mut size = 0;
    for item in outgoing {
        // まとめた結果が大きくなることがある。Worker に断られて周回ごと止まらないよう、そのノートだけ残す
        if item.text.len() > MAX_NOTE_BYTES {
            report.hold(&item.path, "1MB を超えるので送りません（手元はそのままです）");
            continue;
        }
        let full = batches.last().is_none_or(|b| b.len() >= BATCH_FILES || size + item.text.len() > BATCH_BYTES);
        if full {
            batches.push(vec![]);
            size = 0;
        }
        size += item.text.len();
        batches.last_mut().unwrap().push(item);
    }
    for batch in batches {
        send_batch(ctx, state, batch, report)?;
        ctx.dir.save(state)?;
    }
    Ok(())
}

fn send_batch(ctx: &mut Ctx, state: &mut SyncState, batch: Vec<Outgoing>, report: &mut Report) -> Result<()> {
    let files: Vec<(&str, &str, Option<&str>)> = batch.iter().map(|o| (o.path.as_str(), o.text.as_str(), o.remote.as_deref())).collect();
    match remote::commit(&mut ctx.api, &ctx.repo, &files) {
        Ok(Sent::Committed { shas, .. }) => {
            // GitHub の一覧が変わったので、次は取り直す
            state.etag = None;
            for item in batch {
                let sha = shas.get(&item.path).cloned().unwrap_or_else(|| git_blob_sha(item.text.as_bytes()));
                state.remote.insert(item.path.clone(), sha.clone());
                finish(ctx, state, item, sha, report)?;
            }
            Ok(())
        }
        Ok(Sent::Conflict(_)) => {
            state.etag = None;
            report.retry = true;
            Ok(())
        }
        Err(e) if e.ends_with("HTTP 400") && batch.len() > 1 => {
            for item in batch {
                send_batch(ctx, state, vec![item], report)?;
            }
            Ok(())
        }
        Err(e) if e.ends_with("HTTP 400") => {
            report.hold(&batch[0].path, "Rootlore が受け付けない名前か中身なので、送れません");
            Ok(())
        }
        // 届かない、返事が来ないなど。手元はそのままなので、次の周回で決め直す
        Err(e) => Err(e),
    }
}

fn finish(ctx: &mut Ctx, state: &mut SyncState, item: Outgoing, sha: String, report: &mut Report) -> Result<()> {
    ctx.dir.put_object(item.text.as_bytes())?;
    match item.after {
        After::Uploaded { stat: (size, mtime) } => {
            state.files.insert(item.path.clone(), FileState { sha, size: Some(size), mtime });
            report.uploaded.push(item.path);
        }
        After::Merged { local_sha, local_text } => {
            match guarded_write(&ctx.folder, &item.path, Some(&local_sha), item.text.as_bytes()) {
                Ok(Wrote::Done(size, mtime)) => {
                    state.files.insert(item.path.clone(), FileState { sha, size, mtime });
                }
                // まとめている間に手元がまた変わった。読んだ手元の版を base にすると、次の周回で
                // （読んだ版、今の手元、GitHub のまとめた版）の3方向でまとまる
                _ => {
                    let base = ctx.dir.put_object(local_text.as_bytes())?;
                    state.files.insert(item.path.clone(), FileState { sha: base, size: None, mtime: None });
                }
            }
            report.merged.push(item.path);
        }
    }
    Ok(())
}

/// 自動でまとまらなかった。印付きのまとめを「名前.conflicted-日時.md」として GitHub と手元に置き、
/// 手元の生の本文を recovered/ に残してから、手元の元ファイルを GitHub の版にする。
/// 写しを送れないとき（大きすぎる、断られた）は、手元に触らずに保留する
fn settle_conflict(ctx: &mut Ctx, state: &mut SyncState, job: ConflictJob, report: &mut Report) -> Result<()> {
    let now = now_secs();
    if job.marked.len() > MAX_NOTE_BYTES {
        report.hold(&job.path, "GitHub と食い違いましたが、まとめが 1MB を超えるので写しを残せません（手元はそのままです）");
        return Ok(());
    }
    for n in 0..5u64 {
        let copy = conflict_copy_name(&job.path, &stamp(now + n));
        if state.remote.contains_key(&copy) || ctx.folder.join(&copy).exists() {
            continue;
        }
        match remote::commit(&mut ctx.api, &ctx.repo, &[(&copy, &job.marked, None)]) {
            Ok(Sent::Committed { shas, .. }) => {
                state.etag = None;
                let copy_sha = shas.get(&copy).cloned().unwrap_or_else(|| git_blob_sha(job.marked.as_bytes()));
                state.remote.insert(copy.clone(), copy_sha.clone());
                // 手元の編集は写しに残った。手元の版を base にして先に保存する。このあとで止まっても、手元がまた変わっても、
                // 次の周回は（手元の版 → GitHub の版）を GitHub の変更として読み、同じ食い違いの写しを作り直さない。
                // （送った返事が届かなかったときだけは、ここに来ないので、次の周回で写しがもう1つできることがある。本文は失われない）
                // 元ファイルを書き換えうる状態を保存する前に、手元の生の本文を残す
                let recovered = ctx.dir.recover(&job.path, &job.local_text, now)?;
                let local_base = ctx.dir.put_object(job.local_text.as_bytes())?;
                state.files.insert(job.path.clone(), FileState { sha: local_base, size: None, mtime: None });
                ctx.dir.save(state)?;
                ctx.dir.put_object(job.marked.as_bytes())?;
                if let Ok(Wrote::Done(size, mtime)) = guarded_write(&ctx.folder, &copy, None, job.marked.as_bytes()) {
                    state.files.insert(copy.clone(), FileState { sha: copy_sha, size, mtime });
                }
                ctx.dir.put_object(&job.theirs)?;
                // 手元がまた変わっていれば書き換えない（次の周回で、もう一度まとめる）
                if let Ok(Wrote::Done(size, mtime)) = guarded_write(&ctx.folder, &job.path, Some(&job.local_sha), &job.theirs) {
                    state.files.insert(job.path.clone(), FileState { sha: job.remote.clone(), size, mtime });
                }
                report.conflicts.push((job.path, copy, recovered));
                return Ok(());
            }
            // 同じ名前の写しが GitHub にあった。名前を変える
            Ok(Sent::Conflict(_)) => continue,
            Err(e) if e.ends_with("HTTP 400") => {
                report.hold(&job.path, "GitHub と食い違いましたが、写しを送れませんでした（手元はそのままです）");
                return Ok(());
            }
            Err(e) => return Err(e),
        }
    }
    report.hold(&job.path, "GitHub と食い違いましたが、写しの名前が続けて重なりました（手元はそのままです）");
    Ok(())
}

/// 計画で使う、手元のパス -> SHA
pub fn local_shas(local: &BTreeMap<String, Seen>) -> Shas {
    local.iter().map(|(p, s)| (p.clone(), s.sha.clone())).collect()
}

/// テストから、書く直前の確認だけを試す
#[cfg(test)]
pub fn tests_guarded_write(folder: &Path, rel: &str, expect: Option<&str>, data: &[u8]) -> bool {
    matches!(guarded_write(folder, rel, expect, data), Ok(Wrote::Done(..)))
}
