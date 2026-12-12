// 計画の実行。手元のファイルを書き換える・退避するのは、書く直前に読んだ SHA が計画のときと同じ場合だけ。
// 変わっていたら何もせず、次の周回の計画に任せる（途中で止まっても、次の周回が手元と GitHub の今から決め直す）。
// GitHub への削除と移動は、GitHub が base の版のままのときだけ通る（違えば 409。消さずに次の周回で GitHub の版を戻す）。

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::{Path, PathBuf};

use super::config::check_marker;
use super::plan::{Action, Shas};
use super::remote::{self, Edited};
use super::rules::{needs_new_worker, sync_rule, Kind, Rule, Scope, MAX_TOTAL_BYTES, MB};
use super::scan::{file_sha, stat, Seen};
use super::state::{FileState, Held, StateDir, SyncState};
use crate::{git_blob_sha, merge3, now_secs, stamp, write_atomic, Api, Repo, Result, Sent};

/// 1回のコミットに入れる数の上限（Worker は 100 件まで。合計の大きさは MAX_TOTAL_BYTES）
const BATCH_FILES: usize = 100;
/// 本文を一度に取る数。テキストはまとめて、添付（1つ 10MB まで）は少しずつ（メモリに載せすぎない）
const FETCH_TEXT: usize = 100;
const FETCH_BINARY: usize = 8;

/// Worker が古く、添付・.canvas・.obsidian/ を受け付けないとき（400）の案内
pub const WORKER_OUTDATED: &str =
    "Rootlore のサーバー（Worker）がまだこの種類のファイルに対応していないので、送りませんでした。Worker の更新待ちです（手元のファイルはそのままです）";
const DELETE_PAUSED: &str = "手元で消えましたが、一度に消える数が多いので、GitHub では消さずに止めています（rootlore sync confirm-deletes で GitHub からも消す、rootlore sync restore で手元に戻す）";

pub struct Ctx {
    pub api: Api,
    pub repo: Repo,
    pub folder: PathBuf,
    pub dir: StateDir,
    /// 同期の id。フォルダの目印と照らし合わせる（外したディスクや動かしたフォルダを「全部消えた」と読まない）
    pub id: String,
    /// .obsidian/ も同期する設定
    pub obsidian: bool,
    /// Public のリポジトリでも .obsidian/ を同期する設定
    pub allow_public: bool,
}

#[derive(Default, Debug)]
pub struct Report {
    pub uploaded: Vec<String>,
    pub downloaded: Vec<String>,
    pub merged: Vec<String>,
    /// （ファイル、食い違いの写し、手元の本文を残した場所）
    pub conflicts: Vec<(String, String, PathBuf)>,
    pub trashed: Vec<String>,
    pub deleted: Vec<String>,
    /// （元の場所、新しい場所）
    pub moved: Vec<(String, String)>,
    pub held: Vec<Held>,
    /// 知らせること（消そうとしたが GitHub で先に変わっていた、など）
    pub notices: Vec<Held>,
    /// 送る間に GitHub が先に変わった。一覧を取り直して計画し直す
    pub retry: bool,
    /// Worker が古く、添付などを断った。この周回では、その種類をもう送らない
    pub outdated: bool,
}

impl Report {
    pub fn absorb(&mut self, other: Report) {
        self.uploaded.extend(other.uploaded);
        self.downloaded.extend(other.downloaded);
        self.merged.extend(other.merged);
        self.conflicts.extend(other.conflicts);
        self.trashed.extend(other.trashed);
        self.deleted.extend(other.deleted);
        self.moved.extend(other.moved);
        for h in other.held {
            if !self.held.iter().any(|x| x.path == h.path) {
                self.held.push(h);
            }
        }
        for n in other.notices {
            if !self.notices.contains(&n) {
                self.notices.push(n);
            }
        }
        self.retry = other.retry;
        self.outdated |= other.outdated;
    }

    fn hold(&mut self, path: &str, reason: impl Into<String>) {
        self.held.push(Held { path: path.to_string(), reason: reason.into() });
    }

    fn notice(&mut self, path: &str, reason: impl Into<String>) {
        self.notices.push(Held { path: path.to_string(), reason: reason.into() });
    }
}

/// パスの種類と上限（範囲の絞り込みは計画の前に済んでいる。種類と上限は範囲によらない）
fn rule_of(path: &str) -> Option<Rule> {
    sync_rule(path, Scope::ALL)
}

/// 3方向でまとめるための base の本文を残す（まとめられる大きさのテキストだけ。添付は本文を持たない）
fn keep_base(dir: &StateDir, path: &str, data: &[u8]) -> Result<String> {
    if rule_of(path).is_some_and(|r| r.mergeable(data.len())) {
        return dir.put_object(data);
    }
    Ok(git_blob_sha(data))
}

/// 食い違いの写しの場所。「画像/a.png」→「画像/a.conflicted-20261104-153000.png」（ノートは前からの名前と同じ）
pub fn copy_name(path: &str, stamp: &str) -> String {
    let start = path.rfind('/').map_or(0, |i| i + 1);
    match path[start..].rfind('.') {
        Some(dot) if dot > 0 => {
            let at = start + dot;
            format!("{}.conflicted-{stamp}{}", &path[..at], &path[at..])
        }
        _ => format!("{path}.conflicted-{stamp}"),
    }
}

/// 食い違いの写しなら、元のファイルの場所
pub fn copy_original(path: &str) -> Option<String> {
    let start = path.rfind('/').map_or(0, |i| i + 1);
    let (stem, extension) = path[start..].rsplit_once('.')?;
    let (name, suffix) = stem.rsplit_once(".conflicted-")?;
    (!name.is_empty() && !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit() || b == b'-'))
        .then(|| format!("{}{name}.{extension}", &path[..start]))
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
        Ok(meta) if meta.is_file() => match file_sha(file) {
            Ok(sha) => Now::File(sha),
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
    data: Vec<u8>,
    /// GitHub の今の版（送るときの baseSha）
    remote: Option<String>,
    after: After,
}

enum After {
    /// 手元のファイルをそのまま送った。stat は読む前の手元
    Uploaded { stat: (u64, Option<u64>) },
    /// まとめた本文を送った。手元が local_sha のままなら、まとめた本文に書き換える
    Merged { local_sha: String, local_data: Vec<u8> },
}

/// 自動でまとまらなかったもの。copy は写しに置く中身（テキストは印付きのまとめ、添付は手元の版そのもの）
struct ConflictJob {
    path: String,
    local_sha: String,
    local_data: Vec<u8>,
    remote: String,
    theirs: Vec<u8>,
    copy: Vec<u8>,
}

fn too_large(rule: Rule) -> String {
    format!("{}{OVER_LIMIT}ので送りません（手元はそのままです）", rule.max / MB)
}

/** 上限超えで送らなかった理由に入る言葉（通知で上限超えを見分ける） */
const OVER_LIMIT: &str = "MB を超える";

/// 上限を超えて送らなかった保留か
pub fn over_limit(reason: &str) -> bool {
    reason.contains(OVER_LIMIT)
}

/// 手元のファイルを読む。送れないもの（上限を超える、テキストなのに UTF-8 でない）は理由を返す。大きさは読む前に確かめる
fn read_local(file: &Path, rule: Rule) -> std::result::Result<Option<(String, Vec<u8>, (u64, Option<u64>))>, String> {
    let Ok(meta) = fs::symlink_metadata(file) else { return Ok(None) };
    if !meta.is_file() {
        return Ok(None);
    }
    if meta.len() > rule.max as u64 {
        return Err(too_large(rule));
    }
    let st = stat(&meta);
    let Ok(data) = fs::read(file) else { return Ok(None) };
    if data.len() > rule.max {
        return Err(too_large(rule));
    }
    if rule.kind == Kind::Text && std::str::from_utf8(&data).is_err() {
        return Err("UTF-8 ではないので送りません".into());
    }
    Ok(Some((git_blob_sha(&data), data, st)))
}

/// 本文を少しずつ取る（テキストはまとめて、添付は少しずつ）
fn fetch(ctx: &mut Ctx, shas: Vec<(String, bool)>) -> Result<HashMap<String, Vec<u8>>> {
    let mut out = HashMap::new();
    let (binary, text): (Vec<_>, Vec<_>) = shas.into_iter().partition(|(_, binary)| *binary);
    for (list, size) in [(text, FETCH_TEXT), (binary, FETCH_BINARY)] {
        let list: Vec<String> = list.into_iter().map(|(sha, _)| sha).collect::<BTreeSet<_>>().into_iter().collect();
        for chunk in list.chunks(size) {
            out.extend(remote::blobs(&mut ctx.api, &ctx.repo, chunk)?);
        }
    }
    Ok(out)
}

pub fn apply(ctx: &mut Ctx, state: &mut SyncState, actions: &[Action], local: &BTreeMap<String, Seen>, scope: Scope) -> Result<Report> {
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
                let file = folder.join(path);
                let mergeable = rule_of(path).is_some_and(|r| local.get(path).is_some_and(|s| r.mergeable(s.size as usize)));
                let same = if mergeable {
                    match fs::read(&file) {
                        Ok(data) if git_blob_sha(&data) == *sha => keep_base(&ctx.dir, path, &data).is_ok(),
                        _ => false,
                    }
                } else {
                    file_sha(&file).is_ok_and(|s| s == *sha)
                };
                if same {
                    let seen = local.get(path);
                    state.files.insert(path.clone(), FileState { sha: sha.clone(), size: seen.map(|s| s.size), mtime: seen.and_then(|s| s.mtime) });
                }
            }
            Action::Forget { path } => {
                state.files.remove(path);
            }
            Action::HoldLocalDelete { path } => report.hold(path, DELETE_PAUSED),
            Action::HoldCaseClash { path } => {
                report.hold(path, "大文字小文字だけが違うファイルやフォルダと重なるので、そろえていません");
            }
            Action::HoldUnstorable { path } => {
                report.hold(path, format!("{}ので、そろえていません", crate::local_name::NOT_STORABLE));
            }
            _ => {}
        }
    }

    // GitHub の変更を手元へ（少しずつ取って書く）
    let downloads: Vec<&Action> = actions.iter().filter(|a| matches!(a, Action::Download { .. })).collect();
    for kind in [Kind::Text, Kind::Binary] {
        let size = if kind == Kind::Text { FETCH_TEXT } else { FETCH_BINARY };
        let of_kind: Vec<&&Action> =
            downloads.iter().filter(|a| matches!(a, Action::Download { path, .. } if rule_of(path).map(|r| r.kind) == Some(kind))).collect();
        for chunk in of_kind.chunks(size) {
            let need = chunk.iter().filter_map(|a| if let Action::Download { remote, .. } = a { Some((remote.clone(), kind == Kind::Binary)) } else { None }).collect();
            let bodies = fetch(ctx, need)?;
            for action in chunk {
                let Action::Download { path, remote, local } = action else { continue };
                let data = bodies.get(remote).ok_or_else(|| format!("GitHub から本文を取れませんでした: {remote}"))?;
                keep_base(&ctx.dir, path, data)?;
                match guarded_write(&folder, path, local.as_deref(), data) {
                    Ok(Wrote::Done(size, mtime)) => {
                        state.files.insert(path.clone(), FileState { sha: remote.clone(), size, mtime });
                        report.downloaded.push(path.clone());
                    }
                    Ok(Wrote::Changed) => {}
                    Err(e) => report.hold(path, format!("手元に書けません（{e}）")),
                }
            }
        }
    }

    // 両方の変更をまとめる。テキストは3方向で、添付と大きいテキストは両方の版を残す
    let mut need: Vec<(String, bool)> = vec![];
    for action in actions {
        let Action::Merge { path, base, remote, .. } = action else { continue };
        let text = rule_of(path).is_some_and(|r| r.kind == Kind::Text);
        need.push((remote.clone(), !text));
        // base を取るのは、3方向でまとめられる大きさのときだけ（まとめないものの base は GitHub にないことがある）
        let mergeable = rule_of(path).is_some_and(|r| local.get(path).is_some_and(|s| r.mergeable(s.size as usize)));
        if let Some(b) = base.as_ref().filter(|b| mergeable && ctx.dir.object(b).is_none()) {
            need.push((b.clone(), false));
        }
    }
    let bodies = if need.is_empty() { HashMap::new() } else { fetch(ctx, need)? };
    let mut outgoing: Vec<Outgoing> = vec![];
    let mut conflicts: Vec<ConflictJob> = vec![];
    for action in actions {
        let Action::Merge { path, base, remote, .. } = action else { continue };
        let Some(rule) = rule_of(path) else { continue };
        let (local_sha, mine) = match read_local(&folder.join(path), rule) {
            Ok(Some((sha, data, _))) => (sha, data),
            Ok(None) => continue,
            Err(reason) => {
                report.hold(path, reason);
                continue;
            }
        };
        let theirs = bodies.get(remote).ok_or_else(|| format!("GitHub から本文を取れませんでした: {remote}"))?.clone();
        let ancestor = match base {
            None => Some(vec![]),
            // 取れなかった base（まとめない大きさだった）は、まとめずに両方の版を残す
            Some(b) => ctx.dir.object(b).or_else(|| bodies.get(b).cloned()),
        };
        let texts = match (rule.mergeable(mine.len()) && rule.mergeable(theirs.len()), ancestor) {
            (true, Some(a)) => match (String::from_utf8(a), std::str::from_utf8(&mine), std::str::from_utf8(&theirs)) {
                (Ok(a), Ok(m), Ok(t)) => Some((a, m.to_string(), t.to_string())),
                _ => None,
            },
            _ => None,
        };
        let Some((ancestor, mine_text, theirs_text)) = texts else {
            // 添付（と、まとめられないテキスト）: GitHub の版を元の場所に、手元の版を写しに
            conflicts.push(ConflictJob { path: path.clone(), local_sha, copy: mine.clone(), local_data: mine, remote: remote.clone(), theirs });
            continue;
        };
        match merge3(&ancestor, &mine_text, &theirs_text) {
            // 手元の変更は GitHub にもう入っている。手元を GitHub の版にするだけ
            Ok(merged) if merged == theirs_text => {
                keep_base(&ctx.dir, path, &theirs)?;
                match guarded_write(&folder, path, Some(&local_sha), &theirs) {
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
                data: merged.into_bytes(),
                remote: Some(remote.clone()),
                after: After::Merged { local_sha, local_data: mine },
            }),
            Err(marked) => conflicts.push(ConflictJob { path: path.clone(), local_sha, local_data: mine, remote: remote.clone(), theirs, copy: marked.into_bytes() }),
        }
    }

    // 手元の変更を送る
    for action in actions {
        let Action::Upload { path, remote, .. } = action else { continue };
        let Some(rule) = rule_of(path) else { continue };
        match read_local(&folder.join(path), rule) {
            Ok(Some((_, data, st))) => outgoing.push(Outgoing { path: path.clone(), data, remote: remote.clone(), after: After::Uploaded { stat: st } }),
            Ok(None) => {}
            Err(reason) => report.hold(path, reason),
        }
    }
    send_all(ctx, state, outgoing, &mut report, scope)?;
    ctx.dir.save(state)?;

    // まとまらなかったもの
    for job in conflicts {
        settle_conflict(ctx, state, job, &mut report, scope)?;
        ctx.dir.save(state)?;
    }

    // 手元で名前を変えたもの・消したもの。送る直前に、フォルダがまだあるかを確かめ直す（外したディスクを「全部消した」と読まない）
    if actions.iter().any(|a| matches!(a, Action::Move { .. } | Action::DeleteRemote { .. })) {
        check_marker(&folder, &ctx.id)?;
    }
    for action in actions {
        let Action::Move { from, to, sha } = action else { continue };
        // 手元で元に戻された、移した先も消えた、なら次の周回で決め直す
        if fs::symlink_metadata(folder.join(from)).is_ok() || !matches!(now_at(&folder.join(to)), Now::File(_)) {
            continue;
        }
        match remote::move_file(&mut ctx.api, &ctx.repo, from, to, sha, scope.obsidian) {
            Ok(Edited::Done) => {
                state.etag = None;
                state.remote.remove(from);
                state.remote.insert(to.clone(), sha.clone());
                state.files.remove(from);
                // 移したのは計画のときの中身。そのあと手元で中身も変わっていれば、続けて本文を送る
                let seen = local.get(to).filter(|s| s.sha == *sha);
                state.files.insert(to.clone(), FileState { sha: sha.clone(), size: seen.map(|s| s.size), mtime: seen.and_then(|s| s.mtime) });
                if now_at(&folder.join(to)) != Now::File(sha.clone()) {
                    report.retry = true;
                }
                report.moved.push((from.clone(), to.clone()));
            }
            Ok(Edited::Conflict) => {
                state.etag = None;
                report.retry = true;
            }
            Err(e) if e.ends_with("HTTP 400") => {
                let reason = if needs_new_worker(from) && from.starts_with(".obsidian/") { WORKER_OUTDATED } else { "名前の変更を Rootlore が受け付けなかったので、送っていません" };
                report.outdated |= reason == WORKER_OUTDATED;
                report.hold(to, reason);
            }
            Err(e) => return Err(e),
        }
        ctx.dir.save(state)?;
    }
    for action in actions {
        let Action::DeleteRemote { path, sha } = action else { continue };
        if fs::symlink_metadata(folder.join(path)).is_ok() {
            continue;
        }
        match remote::delete(&mut ctx.api, &ctx.repo, path, sha, scope.obsidian) {
            Ok(Edited::Done) => {
                state.etag = None;
                state.remote.remove(path);
                state.files.remove(path);
                report.deleted.push(path.clone());
            }
            Ok(Edited::Conflict) => {
                // GitHub で先に変わっていた（または消えていた）。消さずに、次の周回で決め直す（変わっていれば GitHub の版を手元に戻す）
                state.etag = None;
                report.retry = true;
                report.notice(path, "GitHub で先に変わっていたので、削除を送りませんでした（GitHub に新しい版があれば手元に戻します）");
            }
            Err(e) if e.ends_with("HTTP 400") => {
                let reason = if path.starts_with(".obsidian/") { WORKER_OUTDATED } else { "削除を Rootlore が受け付けなかったので、送っていません" };
                report.outdated |= reason == WORKER_OUTDATED;
                report.hold(path, reason);
            }
            Err(e) => return Err(e),
        }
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
            remove_empty_parents(&folder, &file);
        }
    }
    Ok(report)
}

/// 消したファイルのフォルダが空になったら片付ける（同期フォルダそのものは残す）
fn remove_empty_parents(folder: &Path, file: &Path) {
    let mut dir = file.parent().map(Path::to_path_buf);
    while let Some(d) = dir {
        if d == folder || !d.starts_with(folder) || fs::remove_dir(&d).is_err() {
            break;
        }
        dir = d.parent().map(Path::to_path_buf);
    }
}

/// まとめて送る。Worker に断られた（400）ものは1件ずつ送り直し、それでも断られたものだけを残す
fn send_all(ctx: &mut Ctx, state: &mut SyncState, outgoing: Vec<Outgoing>, report: &mut Report, scope: Scope) -> Result<()> {
    let mut batches: Vec<Vec<Outgoing>> = vec![];
    let mut size = 0;
    for item in outgoing {
        // まとめた結果が大きくなることがある。Worker に断られて周回ごと止まらないよう、そのファイルだけ残す
        let Some(rule) = rule_of(&item.path) else { continue };
        if item.data.len() > rule.max {
            report.hold(&item.path, too_large(rule));
            continue;
        }
        let full = batches.last().is_none_or(|b| b.len() >= BATCH_FILES || (!b.is_empty() && size + item.data.len() > MAX_TOTAL_BYTES));
        if full {
            batches.push(vec![]);
            size = 0;
        }
        size += item.data.len();
        batches.last_mut().unwrap().push(item);
    }
    for batch in batches {
        send_batch(ctx, state, batch, report, scope)?;
        ctx.dir.save(state)?;
    }
    Ok(())
}

fn send_batch(ctx: &mut Ctx, state: &mut SyncState, batch: Vec<Outgoing>, report: &mut Report, scope: Scope) -> Result<()> {
    // Worker が古いと分かったら、この周回では新しい種類を送らない
    let batch: Vec<Outgoing> = batch
        .into_iter()
        .filter(|item| {
            let skip = report.outdated && needs_new_worker(&item.path);
            if skip {
                report.hold(&item.path, WORKER_OUTDATED);
            }
            !skip
        })
        .collect();
    if batch.is_empty() {
        return Ok(());
    }
    let files: Vec<(&str, &[u8], Option<&str>)> = batch.iter().map(|o| (o.path.as_str(), o.data.as_slice(), o.remote.as_deref())).collect();
    match remote::commit(&mut ctx.api, &ctx.repo, &files, scope.obsidian) {
        Ok(Sent::Committed { shas, .. }) => {
            // GitHub の一覧が変わったので、次は取り直す
            state.etag = None;
            for item in batch {
                let sha = shas.get(&item.path).cloned().unwrap_or_else(|| git_blob_sha(&item.data));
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
                send_batch(ctx, state, vec![item], report, scope)?;
            }
            Ok(())
        }
        Err(e) if e.ends_with("HTTP 400") => {
            let path = &batch[0].path;
            if needs_new_worker(path) {
                // 前からの Worker は .md・.base しか受け付けない。ファイルを壊さずに、更新を待つ
                report.outdated = true;
                report.hold(path, WORKER_OUTDATED);
            } else {
                report.hold(path, "Rootlore が受け付けない名前か中身なので、送れません");
            }
            Ok(())
        }
        // 届かない、返事が来ないなど。手元はそのままなので、次の周回で決め直す
        Err(e) => Err(e),
    }
}

fn finish(ctx: &mut Ctx, state: &mut SyncState, item: Outgoing, sha: String, report: &mut Report) -> Result<()> {
    keep_base(&ctx.dir, &item.path, &item.data)?;
    match item.after {
        After::Uploaded { stat: (size, mtime) } => {
            state.files.insert(item.path.clone(), FileState { sha, size: Some(size), mtime });
            report.uploaded.push(item.path);
        }
        After::Merged { local_sha, local_data } => {
            match guarded_write(&ctx.folder, &item.path, Some(&local_sha), &item.data) {
                Ok(Wrote::Done(size, mtime)) => {
                    state.files.insert(item.path.clone(), FileState { sha, size, mtime });
                }
                // まとめている間に手元がまた変わった。読んだ手元の版を base にすると、次の周回で
                // （読んだ版、今の手元、GitHub のまとめた版）の3方向でまとまる
                _ => {
                    let base = keep_base(&ctx.dir, &item.path, &local_data)?;
                    state.files.insert(item.path.clone(), FileState { sha: base, size: None, mtime: None });
                }
            }
            report.merged.push(item.path);
        }
    }
    Ok(())
}

/// 自動でまとまらなかった。写し（テキストは印付きのまとめ、添付は手元の版）を「名前.conflicted-日時.拡張子」として
/// GitHub と手元に置き、手元の生の本文を recovered/ に残してから、手元の元ファイルを GitHub の版にする。
/// 写しを送れないとき（大きすぎる、断られた）は、手元に触らずに保留する。
/// 写しを置けない種類（.obsidian/plugins/<id>/main.js など）は、GitHub の版にして、手元の版は recovered/ にだけ残す
fn settle_conflict(ctx: &mut Ctx, state: &mut SyncState, job: ConflictJob, report: &mut Report, scope: Scope) -> Result<()> {
    let now = now_secs();
    let Some(copy_rule) = sync_rule(&copy_name(&job.path, &stamp(now)), scope) else {
        return take_theirs(ctx, state, job, report, now);
    };
    if job.copy.len() > copy_rule.max {
        report.hold(&job.path, format!("GitHub と食い違いましたが、写しが {}MB を超えるので残せません（手元はそのままです）", copy_rule.max / MB));
        return Ok(());
    }
    if report.outdated && needs_new_worker(&job.path) {
        report.hold(&job.path, WORKER_OUTDATED);
        return Ok(());
    }
    for n in 0..5u64 {
        let copy = copy_name(&job.path, &stamp(now + n));
        if state.remote.contains_key(&copy) || ctx.folder.join(&copy).exists() {
            continue;
        }
        match remote::commit(&mut ctx.api, &ctx.repo, &[(&copy, &job.copy, None)], scope.obsidian) {
            Ok(Sent::Committed { shas, .. }) => {
                state.etag = None;
                let copy_sha = shas.get(&copy).cloned().unwrap_or_else(|| git_blob_sha(&job.copy));
                state.remote.insert(copy.clone(), copy_sha.clone());
                // 手元の編集は写しに残った。手元の版を base にして先に保存する。このあとで止まっても、手元がまた変わっても、
                // 次の周回は（手元の版 → GitHub の版）を GitHub の変更として読み、同じ食い違いの写しを作り直さない。
                // （送った返事が届かなかったときだけは、ここに来ないので、次の周回で写しがもう1つできることがある。本文は失われない）
                // 元ファイルを書き換えうる状態を保存する前に、手元の生の本文を残す
                let recovered = ctx.dir.recover(&job.path, &job.local_data, now)?;
                let local_base = keep_base(&ctx.dir, &job.path, &job.local_data)?;
                state.files.insert(job.path.clone(), FileState { sha: local_base, size: None, mtime: None });
                ctx.dir.save(state)?;
                keep_base(&ctx.dir, &copy, &job.copy)?;
                if let Ok(Wrote::Done(size, mtime)) = guarded_write(&ctx.folder, &copy, None, &job.copy) {
                    state.files.insert(copy.clone(), FileState { sha: copy_sha, size, mtime });
                }
                keep_base(&ctx.dir, &job.path, &job.theirs)?;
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
                if needs_new_worker(&copy) {
                    report.outdated = true;
                    report.hold(&job.path, WORKER_OUTDATED);
                } else {
                    report.hold(&job.path, "GitHub と食い違いましたが、写しを送れませんでした（手元はそのままです）");
                }
                return Ok(());
            }
            Err(e) => return Err(e),
        }
    }
    report.hold(&job.path, "GitHub と食い違いましたが、写しの名前が続けて重なりました（手元はそのままです）");
    Ok(())
}

/// 写しを置けない種類の食い違い。手元の版を recovered/ に残してから、元の場所を GitHub の版にする
fn take_theirs(ctx: &mut Ctx, state: &mut SyncState, job: ConflictJob, report: &mut Report, now: u64) -> Result<()> {
    let recovered = ctx.dir.recover(&job.path, &job.local_data, now)?;
    let local_base = keep_base(&ctx.dir, &job.path, &job.local_data)?;
    state.files.insert(job.path.clone(), FileState { sha: local_base, size: None, mtime: None });
    ctx.dir.save(state)?;
    keep_base(&ctx.dir, &job.path, &job.theirs)?;
    if let Ok(Wrote::Done(size, mtime)) = guarded_write(&ctx.folder, &job.path, Some(&job.local_sha), &job.theirs) {
        state.files.insert(job.path.clone(), FileState { sha: job.remote.clone(), size, mtime });
    }
    report.notice(&job.path, format!("GitHub と食い違ったので GitHub の版にしました。手元の版は {} に残しました", recovered.display()));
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

#[cfg(test)]
#[test]
fn conflict_copies_keep_the_extension_and_point_back() {
    let cases = [
        ("日記/買い物.md", "日記/買い物.conflicted-20261104-153000.md"),
        ("画像/a.png", "画像/a.conflicted-20261104-153000.png"),
        ("ボード/構成.canvas", "ボード/構成.conflicted-20261104-153000.canvas"),
        (".obsidian/app.json", ".obsidian/app.conflicted-20261104-153000.json"),
        ("a.b/c.pdf", "a.b/c.conflicted-20261104-153000.pdf"),
    ];
    for (path, copy) in cases {
        assert_eq!(copy_name(path, "20261104-153000"), copy);
        assert_eq!(copy_name(path, "20261104-153000"), if path.ends_with(".md") { crate::conflict_copy_name(path, "20261104-153000") } else { copy.to_string() });
        assert_eq!(copy_original(copy).as_deref(), Some(path), "{copy}");
    }
    assert_eq!(copy_original("画像/a.png"), None);
    assert_eq!(copy_original("a.conflicted-x1.png"), None);
    assert_eq!(copy_original(".conflicted-1.png"), None);
}
