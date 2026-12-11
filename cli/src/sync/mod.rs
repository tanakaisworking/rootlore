// rootlore sync: Obsidian などで開く恒久フォルダを、GitHub の Vault とそろえる。
// 単発コマンドの写し（キャッシュ）とは別のフォルダと状態を持ち、互いに読み書きしない。
// 1周回: 走査（大きさと更新時刻で絞ってから SHA）→ ETag 付きの一覧 → 純関数 plan → 実行 → 状態を保存。
// 手元を書き換えるのは書く直前の SHA が base と同じときだけで、違えば手元に残した base の本文で3方向にまとめる
// （GitHub に base を聞かないので、オフラインから戻ったあとも動く）。

mod apply;
mod config;
mod plan;
mod remote;
mod scan;
mod state;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Duration;

use serde_json::json;

use apply::{local_shas, Ctx, Report};
use config::SyncConfig;
use plan::{plan, Action};
use remote::Tree;
use state::{StateDir, SyncState};

use crate::{conflict_original, now_secs, random_hex, Api, Lock, Result, EXIT_CONFLICT, HELP};

/** 送る間に GitHub が先に変わったとき、一覧を取り直して計画し直す回数 */
const MAX_ROUNDS: usize = 3;

pub fn run(args: &[String]) -> Result<()> {
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    if words.iter().any(|w| matches!(*w, "--help" | "-h")) {
        print!("{HELP}");
        return Ok(());
    }
    match words.as_slice() {
        ["init", rest @ ..] => {
            let mut folder = None;
            let (mut dry_run, mut force) = (false, false);
            for w in rest {
                match *w {
                    "--dry-run" => dry_run = true,
                    "--force" => force = true,
                    other if other.starts_with('-') => return Err(format!("知らないオプションです: {other}（rootlore help）")),
                    other if folder.is_none() => folder = Some(other),
                    other => return Err(format!("フォルダは1つだけ付けてください: {other}")),
                }
            }
            init(Path::new(folder.ok_or("同期するフォルダを付けてください: rootlore sync init ~/Documents/Vault")?), dry_run, force)
        }
        ["once"] => once(),
        ["status"] => status(false),
        ["status", "--json"] => status(true),
        _ => Err("使い方: rootlore sync init <フォルダ> [--dry-run] [--force] / rootlore sync once / rootlore sync status [--json]".into()),
    }
}

/// 1周回。結果（成功・失敗）を状態に残す
pub(crate) fn cycle(ctx: &mut Ctx) -> Result<Report> {
    let mut state = ctx.dir.load()?;
    let started = now_secs();
    state.last_run_at = Some(started);
    let result = cycle_rounds(ctx, &mut state);
    match &result {
        Ok(report) => {
            state.last_ok_at = Some(started);
            state.last_error = None;
            state.held = report.held.clone();
            ctx.dir.prune_objects(&state);
        }
        Err(e) => state.last_error = Some(e.clone()),
    }
    ctx.dir.save(&state)?;
    result
}

fn cycle_rounds(ctx: &mut Ctx, state: &mut SyncState) -> Result<Report> {
    // ログインし直して別のリポジトリを選んでいたら、そちらに書かない
    let current = remote::current_repo(&mut ctx.api)?;
    if (current.owner.as_str(), current.repo.as_str(), current.branch.as_str()) != (ctx.repo.owner.as_str(), ctx.repo.repo.as_str(), ctx.repo.branch.as_str()) {
        return Err(format!(
            "Rootlore で開いているリポジトリ（{}/{} {}）が、同期フォルダのリポジトリ（{}/{} {}）と違うので、何もせずに止めました",
            current.owner, current.repo, current.branch, ctx.repo.owner, ctx.repo.repo, ctx.repo.branch
        ));
    }
    let mut total = Report::default();
    for _ in 0..MAX_ROUNDS {
        let local = scan::scan(&ctx.folder, &state.files)?;
        // 手元の一覧が空なのに前回そろえたノートがある（フォルダの中身が丸ごと消えた）なら、何もしない
        if local.is_empty() && !state.files.is_empty() {
            return Err("同期フォルダのノートが1つもありません。フォルダが空になった理由を確かめるまで、何もせずに止めました".into());
        }
        match remote::tree(&mut ctx.api, &ctx.repo, state.etag.as_deref())? {
            Tree::Same => {}
            Tree::Changed { etag, files } => {
                state.remote = files;
                state.etag = etag;
            }
        }
        let actions = plan(&state.base(), &local_shas(&local), &state.remote);
        let report = apply::apply(ctx, state, &actions, &local)?;
        let retry = report.retry;
        total.absorb(report);
        if !retry {
            break;
        }
    }
    Ok(total)
}

fn open_dir(config: &SyncConfig) -> Result<StateDir> {
    StateDir::open(state::state_root(&config.id)?)
}

fn init(folder: &Path, dry_run: bool, force: bool) -> Result<()> {
    let folder = std::path::absolute(folder).map_err(|e| format!("{}: {e}", folder.display()))?;
    if folder.exists() && !folder.is_dir() {
        return Err(format!("フォルダではありません: {}", folder.display()));
    }
    if let Some(existing) = config::load()? {
        // 今の同期フォルダがちゃんとあるなら、増やさない（今は1つだけ）。動かした・外した後のやり直しは受け付ける
        if config::check_folder(&existing).is_ok() {
            return Err(format!("もう同期しています: {}（同期フォルダは今は1つだけです）", existing.path.display()));
        }
    }
    // 名前どおりの場所と、リンクをたどった先の両方を確かめる
    let mut places = vec![folder.clone()];
    if let Ok(real) = fs::canonicalize(&folder) {
        places.push(real);
    }
    let cache = dirs::cache_dir();
    let cache_real = cache.as_ref().and_then(|c| fs::canonicalize(c).ok()).or(cache);
    let data = state::data_root();
    for place in &places {
        if let Some(reason) = config::refusal(place, cache_real.as_deref(), data.as_deref()) {
            if !force {
                return Err(format!("{reason}: {}（それでも使うときは --force）", place.display()));
            }
            eprintln!("注意: {reason}（--force なので続けます）");
        }
    }

    let mut api = Api::new()?;
    let repo = remote::current_repo(&mut api)?;
    // 前に同じフォルダを同じリポジトリと同期していた（設定だけ消えた）なら、そのときの状態を引き継ぐ。
    // 別のリポジトリの状態を base にすると、そのリポジトリにしかないノートを「GitHub で消えた」と読んでしまう
    let full_name = format!("{}/{}", repo.owner, repo.repo);
    let previous = reusable_id(config::marker(&folder), &full_name, |id| state::state_root(id).is_ok_and(|root| root.join("state.json").is_file()));
    let id = previous.clone().unwrap_or_else(|| random_hex(8));
    let base_state = match &previous {
        Some(id) => StateDir::open(state::state_root(id)?)?.load()?,
        None => SyncState::default(),
    };
    let local = if folder.is_dir() { scan::scan(&folder, &base_state.files)? } else { BTreeMap::new() };
    let remote = match remote::tree(&mut api, &repo, None)? {
        Tree::Changed { files, .. } => files,
        Tree::Same => BTreeMap::new(),
    };
    let actions = plan(&base_state.base(), &local_shas(&local), &remote);
    println!("同期フォルダ: {}\nリポジトリ: {}/{}（{}）", folder.display(), repo.owner, repo.repo, repo.branch);
    print_preview(&actions);
    if dry_run {
        println!("--dry-run なので、何も変えていません。");
        return Ok(());
    }

    fs::create_dir_all(&folder).map_err(|e| format!("{}: {e}", folder.display()))?;
    let folder = fs::canonicalize(&folder).map_err(|e| format!("{}: {e}", folder.display()))?;
    let config = SyncConfig { id, path: folder.clone(), owner: repo.owner.clone(), repo: repo.repo.clone(), branch: repo.branch.clone() };
    let dir = open_dir(&config)?;
    let _lock = Lock::take(dir.lock_path(), Duration::from_secs(10))?;
    config::save(&config)?;
    config::write_marker(&config)?;
    let mut ctx = Ctx { api, repo, folder, dir };
    let report = cycle(&mut ctx)?;
    print_report(&report);
    Ok(())
}

/// 目印の同期を引き継げるなら、その id（同じリポジトリで、状態が残っているときだけ）
fn reusable_id(marker: Option<(String, String)>, repo: &str, has_state: impl Fn(&str) -> bool) -> Option<String> {
    marker.filter(|(id, marked)| marked == repo && has_state(id)).map(|(id, _)| id)
}

#[cfg(test)]
#[test]
fn only_the_same_repository_takes_over_the_previous_state() {
    let marker = || Some(("abc".to_string(), "me/a".to_string()));
    assert_eq!(reusable_id(marker(), "me/a", |_| true).as_deref(), Some("abc"));
    assert_eq!(reusable_id(marker(), "me/b", |_| true), None);
    assert_eq!(reusable_id(marker(), "me/a", |_| false), None);
    assert_eq!(reusable_id(None, "me/a", |_| true), None);
}

/// 初回に、何がどうなるかを見せる
fn print_preview(actions: &[Action]) {
    let mut same = vec![];
    let mut local_only = vec![];
    let mut remote_only = vec![];
    let mut differ = vec![];
    let mut held = vec![];
    let mut other = vec![];
    for action in actions {
        match action {
            Action::Record { path, .. } => same.push(path),
            Action::Upload { path, remote: None, .. } => local_only.push(path),
            Action::Download { path, local: None, .. } => remote_only.push(path),
            Action::Merge { path, .. } => differ.push(path),
            Action::HoldCaseClash { path } | Action::HoldLocalDelete { path } => held.push(path),
            Action::Upload { path, .. } | Action::Download { path, .. } | Action::TrashLocal { path, .. } | Action::Forget { path } => other.push(path),
        }
    }
    let show = |title: &str, paths: &[&String], limit: usize| {
        println!("{title}: {} 件", paths.len());
        for p in paths.iter().take(limit) {
            println!("  {p}");
        }
        if paths.len() > limit {
            println!("  …ほか {} 件", paths.len() - limit);
        }
    };
    show("一致（そのまま）", &same, 5);
    show("手元のみ（GitHub に送る）", &local_only, 50);
    show("GitHub のみ（手元に取り込む）", &remote_only, 10);
    show("食い違い（GitHub の版にして、手元の版は .conflicted-日時.md に残す）", &differ, 50);
    if !held.is_empty() {
        show("触らない（大文字小文字だけが違う名前など）", &held, 50);
    }
    if !other.is_empty() {
        show("前回の同期からの変更", &other, 20);
    }
}

fn print_report(report: &Report) {
    let n = |v: usize| v.to_string();
    println!(
        "そろえました（送信 {}、取り込み {}、まとめ {}、食い違い {}、退避 {}）",
        n(report.uploaded.len()),
        n(report.downloaded.len()),
        n(report.merged.len()),
        n(report.conflicts.len()),
        n(report.trashed.len())
    );
    for (note, copy, recovered) in &report.conflicts {
        println!("食い違い: {note}\n  手元の編集（印付き）: {copy}\n  手元の元の本文: {}", recovered.display());
    }
    for h in &report.held {
        println!("保留: {}（{}）", h.path, h.reason);
    }
}

fn once() -> Result<()> {
    let config = config::load()?.ok_or("まだ同期フォルダがありません。rootlore sync init <フォルダ> で始めてください")?;
    let dir = open_dir(&config)?;
    let _lock = Lock::take(dir.lock_path(), Duration::from_secs(10))?;
    if let Err(e) = config::check_folder(&config) {
        let mut state = dir.load()?;
        state.last_run_at = Some(now_secs());
        state.last_error = Some(e.clone());
        dir.save(&state)?;
        return Err(e);
    }
    let mut ctx = Ctx { api: Api::new()?, repo: config.repo(), folder: config.path.clone(), dir };
    let report = cycle(&mut ctx)?;
    print_report(&report);
    let state = ctx.dir.load()?;
    if !open_conflicts(&state).is_empty() {
        std::process::exit(EXIT_CONFLICT as i32);
    }
    Ok(())
}

/// 未解消の食い違い（ノート、写し）
fn open_conflicts(state: &SyncState) -> Vec<(String, String)> {
    state.files.keys().filter_map(|p| Some((conflict_original(p)?, p.clone()))).collect()
}

fn status(json_out: bool) -> Result<()> {
    let Some(config) = config::load()? else {
        if json_out {
            println!("{}", json!({ "configured": false }));
        } else {
            println!("同期フォルダ: なし（rootlore sync init <フォルダ> で始める）");
        }
        return Ok(());
    };
    let state = open_dir(&config)?.load()?;
    let conflicts = open_conflicts(&state);
    let folder_ok = config::check_folder(&config).is_ok();
    if json_out {
        println!(
            "{}",
            json!({
                "configured": true,
                "folder": config.path,
                "folderOk": folder_ok,
                "repo": { "owner": config.owner, "repo": config.repo, "branch": config.branch },
                "files": state.files.len(),
                "lastRunAt": state.last_run_at,
                "lastOkAt": state.last_ok_at,
                "lastError": state.last_error,
                "conflicts": conflicts.iter().map(|(n, c)| json!({ "note": n, "copy": c })).collect::<Vec<_>>(),
                "held": state.held,
            })
        );
    } else {
        println!("同期フォルダ: {}{}", config.path.display(), if folder_ok { "" } else { "（見つからないか、目印がありません）" });
        println!("リポジトリ: {}/{}（{}）", config.owner, config.repo, config.branch);
        println!("ノート: {} 件", state.files.len());
        match state.last_ok_at {
            Some(t) => println!("最後にそろえた: {} 秒前", now_secs().saturating_sub(t)),
            None => println!("最後にそろえた: まだ"),
        }
        if let Some(e) = &state.last_error {
            println!("最後のエラー: {e}");
        }
        for (note, copy) in &conflicts {
            println!("食い違い: {note}（{copy} を読んで元のノートを直し、写しは GitHub 側で消す。手元での削除を送るのは次の版から）");
        }
        for h in &state.held {
            println!("保留: {}（{}）", h.path, h.reason);
        }
    }
    if !conflicts.is_empty() {
        std::process::exit(EXIT_CONFLICT as i32);
    }
    Ok(())
}

