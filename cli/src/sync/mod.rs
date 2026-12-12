// rootlore sync: Obsidian などで開く恒久フォルダを、GitHub の Vault とそろえる。
// 単発コマンドの写し（キャッシュ）とは別のフォルダと状態を持ち、互いに読み書きしない。
// 1周回: 走査（大きさと更新時刻で絞ってから SHA）→ ETag 付きの一覧 → 純関数 plan（名前の変更の検出と一括削除の守りを含む）→ 実行 → 状態を保存。
// 手元を書き換えるのは書く直前の SHA が base と同じときだけで、違えば手元に残した base の本文で3方向にまとめる
// （GitHub に base を聞かないので、オフラインから戻ったあとも動く）。添付は3方向でまとめず、両方の版を残す。
// 同期するファイルの決まりは rules.rs（Worker の file_rules.ts と同じ）。.obsidian/ は設定したときだけ、許可リストのものだけ。
// 常駐（rootlore sync run）は daemon.rs、自動起動は launchd.rs（macOS）と windows_run.rs（Windows）、OS 通知は alert.rs、status.json は status.rs。

mod alert;
mod apply;
mod config;
mod daemon;
mod launchd;
mod plan;
mod remote;
mod rules;
mod scan;
mod state;
mod status;
#[cfg(test)]
mod tests;
mod windows_run;

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::Duration;

use serde_json::json;

use apply::{local_shas, Ctx, Report};
use config::SyncConfig;
use plan::{plan, settle_deletes, Action, Decision, Shas};
use remote::Tree;
use rules::{sync_rule, Scope};
use state::{StateDir, SyncState, RULES_VERSION};

use crate::{now_secs, random_hex, Api, Lock, Result, EXIT_CONFLICT, HELP};

/** 送る間に GitHub が先に変わったとき、一覧を取り直して計画し直す回数 */
const MAX_ROUNDS: usize = 3;
const NOT_STARTED: &str = "まだ同期フォルダがありません。rootlore sync init <フォルダ> で始めてください";
const USAGE: &str = "使い方: rootlore sync init <フォルダ> [--dry-run [--json]] [--force] / once / run / install / uninstall / pause / resume / status [--json] / config [--obsidian on|off] [--allow-public] [--interval 秒] / confirm-deletes / restore";
const PUBLIC_REFUSED: &str = "Public のリポジトリなので、.obsidian/ の同期を有効にしませんでした。プラグインの設定（plugins/*/data.json）には API キーなどが入っていることがあり、Public では誰でも読めるためです。それでも有効にするときは --allow-public を付けてください（そのときも plugins/*/data.json は送りません）";
const PUBLIC_STOP: &str = "リポジトリが Public になっていたので、同期を止めました（.obsidian/ のプラグインの設定には API キーなどが入っていることがあります）。非公開に戻すか、rootlore sync config --obsidian off で .obsidian/ の同期をやめてください（Public のまま続けるときは rootlore sync config --obsidian on --allow-public。plugins/*/data.json は送りません）";

pub fn run(args: &[String]) -> Result<()> {
    let words: Vec<&str> = args.iter().map(String::as_str).collect();
    if words.iter().any(|w| matches!(*w, "--help" | "-h")) {
        print!("{HELP}");
        return Ok(());
    }
    match words.as_slice() {
        ["init", rest @ ..] => {
            let mut folder = None;
            let (mut dry_run, mut force, mut json_out) = (false, false, false);
            for w in rest {
                match *w {
                    "--dry-run" => dry_run = true,
                    "--force" => force = true,
                    "--json" => json_out = true,
                    other if other.starts_with('-') => return Err(format!("知らないオプションです: {other}（rootlore help）")),
                    other if folder.is_none() => folder = Some(other),
                    other => return Err(format!("フォルダは1つだけ付けてください: {other}")),
                }
            }
            if json_out && !dry_run {
                return Err("--json は --dry-run と一緒に使ってください".into());
            }
            init(Path::new(folder.ok_or("同期するフォルダを付けてください: rootlore sync init ~/Documents/Vault")?), dry_run, force, json_out)
        }
        ["once"] => once(),
        ["run"] => daemon::run(),
        ["install"] => install(),
        ["uninstall"] => uninstall(),
        ["pause"] => pause(true),
        ["resume"] => pause(false),
        ["status"] => status(false),
        ["status", "--json"] => status(true),
        ["config", rest @ ..] => configure(rest),
        ["confirm-deletes"] => settle_paused(true),
        ["restore"] => settle_paused(false),
        _ => Err(USAGE.into()),
    }
}

/// 1周回。結果（成功・失敗）を状態に残す
pub(crate) fn cycle(ctx: &mut Ctx) -> Result<Report> {
    cycle_with(ctx, &Decision::Normal)
}

/// decision は、止めている手元の削除を送る（confirm-deletes）か、取り消す（restore）か
pub(crate) fn cycle_with(ctx: &mut Ctx, decision: &Decision) -> Result<Report> {
    cycle_inner(ctx, decision, false)
}

/// 全体の読み直し（常駐が 5 分ごとに使う）。大きさと時刻の近道を使わずに、どのファイルも SHA を計算し直す
pub(crate) fn cycle_rescan(ctx: &mut Ctx) -> Result<Report> {
    cycle_inner(ctx, &Decision::Normal, true)
}

fn cycle_inner(ctx: &mut Ctx, decision: &Decision, rescan: bool) -> Result<Report> {
    let mut state = ctx.dir.load()?;
    let started = now_secs();
    state.last_run_at = Some(started);
    let result = cycle_rounds(ctx, &mut state, decision, rescan);
    match &result {
        Ok(report) => {
            state.last_ok_at = Some(started);
            if !(report.uploaded.is_empty() && report.merged.is_empty() && report.conflicts.is_empty() && report.moved.is_empty() && report.deleted.is_empty()) {
                state.last_push_at = Some(started);
            }
            state.last_error = None;
            state.held = report.held.clone();
            state.notices = report.notices.clone();
            ctx.dir.prune_objects(&state);
            ctx.dir.prune_trash(started);
        }
        Err(e) => state.last_error = Some(e.clone()),
    }
    ctx.dir.save(&state)?;
    result
}

/// この周回で同期する範囲。.obsidian/ を同期するときは、リポジトリが非公開かを毎回確かめる
fn scope_for(ctx: &mut Ctx) -> Result<Scope> {
    if !ctx.obsidian {
        return Ok(Scope::default());
    }
    if remote::is_private(&mut ctx.api, &ctx.repo)? {
        return Ok(Scope { obsidian: true, plugin_data: true });
    }
    if ctx.allow_public {
        return Ok(Scope { obsidian: true, plugin_data: false });
    }
    Err(PUBLIC_STOP.into())
}

/// .obsidian/ の外のファイルの数（ノートや添付が丸ごと消えたかを見る）
fn outside_obsidian<'a>(paths: impl Iterator<Item = &'a String>) -> usize {
    paths.filter(|p| !p.starts_with(".obsidian/")).count()
}

fn cycle_rounds(ctx: &mut Ctx, state: &mut SyncState, decision: &Decision, rescan: bool) -> Result<Report> {
    // ログインし直して別のリポジトリを選んでいたら、そちらに書かない
    let current = remote::current_repo(&mut ctx.api)?;
    if (current.owner.as_str(), current.repo.as_str(), current.branch.as_str()) != (ctx.repo.owner.as_str(), ctx.repo.repo.as_str(), ctx.repo.branch.as_str()) {
        return Err(format!(
            "Rootlore で開いているリポジトリ（{}/{} {}）が、同期フォルダのリポジトリ（{}/{} {}）と違うので、何もせずに止めました",
            current.owner, current.repo, current.branch, ctx.repo.owner, ctx.repo.repo, ctx.repo.branch
        ));
    }
    let scope = scope_for(ctx)?;
    // 常駐が手元の変化を調べるときに、周回と同じ範囲を使えるよう残す
    state.plugin_data = Some(scope.plugin_data);
    // 同期するファイルの決まりが変わった（前の版はノートだけ）。前の一覧を使わずに取り直す
    if state.rules != RULES_VERSION {
        state.etag = None;
        state.rules = RULES_VERSION;
    }
    // 範囲の外になったもの（.obsidian/ をやめた、Public になって外した data.json）は、どちらでも消さずに記録から外す
    state.files.retain(|path, _| sync_rule(path, scope).is_some());
    let mut total = Report::default();
    for round in 0..MAX_ROUNDS {
        config::check_marker(&ctx.folder, &ctx.id)?;
        let local = if rescan && round == 0 {
            // 記録した時刻を使わない（変わっていないファイルは、実行のあとに記録し直される）
            let known = state.files.iter().map(|(p, f)| (p.clone(), state::FileState { mtime: None, ..f.clone() })).collect();
            scan::scan(&ctx.folder, &known, scope)?
        } else {
            scan::scan(&ctx.folder, &state.files, scope)?
        };
        // 手元のノートや添付が1つもないのに、前回そろえたものがある（フォルダの中身が丸ごと消えた）なら、何もしない
        if outside_obsidian(local.keys()) == 0 && outside_obsidian(state.files.keys()) > 0 {
            return Err("同期フォルダのノートが1つもありません。フォルダが空になった理由を確かめるまで、何もせずに止めました".into());
        }
        match remote::tree(&mut ctx.api, &ctx.repo, state.etag.as_deref())? {
            Tree::Same => {}
            Tree::Changed { etag, files } => {
                state.remote = files;
                state.etag = etag;
            }
        }
        let remote: Shas = state.remote.iter().filter(|(p, _)| sync_rule(p, scope).is_some()).map(|(p, s)| (p.clone(), s.clone())).collect();
        let actions = plan(&state.base(), &local_shas(&local), &remote);
        let (actions, paused) = settle_deletes(actions, state.files.len(), state.paused_deletes.as_ref(), decision);
        state.paused_deletes = paused;
        let report = apply::apply(ctx, state, &actions, &local, scope)?;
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

fn context(config: &SyncConfig, dir: StateDir) -> Result<Ctx> {
    Ok(Ctx {
        api: Api::new()?,
        repo: config.repo(),
        folder: config.path.clone(),
        dir,
        id: config.id.clone(),
        obsidian: config.obsidian,
        allow_public: config.allow_public,
    })
}

fn init(folder: &Path, dry_run: bool, force: bool, json_out: bool) -> Result<()> {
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
    // 初めは .obsidian/ を同期しない（rootlore sync config --obsidian on で足す）
    let scope = Scope::default();
    let local = if folder.is_dir() { scan::scan(&folder, &base_state.files, scope)? } else { BTreeMap::new() };
    let remote: Shas = match remote::tree(&mut api, &repo, None)? {
        Tree::Changed { files, .. } => files.into_iter().filter(|(p, _)| sync_rule(p, scope).is_some()).collect(),
        Tree::Same => BTreeMap::new(),
    };
    let base: Shas = base_state.base().into_iter().filter(|(p, _)| sync_rule(p, scope).is_some()).collect();
    let actions = plan(&base, &local_shas(&local), &remote);
    if json_out {
        // デスクトップアプリの初回の画面が読む（desktop/src-tauri/src/obsidian_sync.rs の preview）。dry-run のときだけ
        let preview = Preview::of(&actions);
        println!("{}", preview.json(&folder, &repo.owner, &repo.repo, &repo.branch));
        return Ok(());
    }
    println!("同期フォルダ: {}\nリポジトリ: {}/{}（{}）", folder.display(), repo.owner, repo.repo, repo.branch);
    Preview::of(&actions).print();
    if dry_run {
        println!("--dry-run なので、何も変えていません。");
        return Ok(());
    }

    fs::create_dir_all(&folder).map_err(|e| format!("{}: {e}", folder.display()))?;
    let folder = fs::canonicalize(&folder).map_err(|e| format!("{}: {e}", folder.display()))?;
    let config = SyncConfig {
        id: id.clone(),
        path: folder.clone(),
        owner: repo.owner.clone(),
        repo: repo.repo.clone(),
        branch: repo.branch.clone(),
        obsidian: false,
        allow_public: false,
        interval: None,
    };
    let dir = open_dir(&config)?;
    let _lock = Lock::take(dir.lock_path(), Duration::from_secs(10))?;
    config::save(&config)?;
    config::write_marker(&config)?;
    let mut ctx = Ctx { api, repo, folder, dir, id, obsidian: false, allow_public: false };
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

/// JSON に載せる食い違いのノートの数と、パスの合計の文字数の上限。
/// デスクトップアプリは CLI の出力の後ろ 4000 文字だけを読む（obsidian_sync.rs の OUTPUT_LIMIT）ので、行の先頭が切れないようにする
const PREVIEW_JSON_PATHS: usize = 20;
const PREVIEW_JSON_PATH_CHARS: usize = 2000;

/// 初回に、何がどうなるかの分類（init の文章と --dry-run --json の両方が使う）
#[derive(Default)]
struct Preview<'a> {
    same: Vec<&'a String>,
    local_only: Vec<&'a String>,
    remote_only: Vec<&'a String>,
    differ: Vec<&'a String>,
    held: Vec<&'a String>,
    paused: Vec<&'a String>,
    other: Vec<&'a String>,
}

impl<'a> Preview<'a> {
    fn of(actions: &'a [Action]) -> Self {
        let mut p = Preview::default();
        for action in actions {
            match action {
                Action::Record { path, .. } => p.same.push(path),
                Action::Upload { path, remote: None, .. } => p.local_only.push(path),
                Action::Download { path, local: None, .. } => p.remote_only.push(path),
                Action::Merge { path, .. } => p.differ.push(path),
                Action::HoldCaseClash { path } | Action::HoldUnstorable { path } => p.held.push(path),
                Action::HoldLocalDelete { path } => p.paused.push(path),
                Action::Move { to: path, .. }
                | Action::DeleteRemote { path, .. }
                | Action::Upload { path, .. }
                | Action::Download { path, .. }
                | Action::TrashLocal { path, .. }
                | Action::Forget { path } => p.other.push(path),
            }
        }
        p
    }

    fn print(&self) {
        let show = |title: &str, paths: &[&String], limit: usize| {
            println!("{title}: {} 件", paths.len());
            for p in paths.iter().take(limit) {
                println!("  {p}");
            }
            if paths.len() > limit {
                println!("  …ほか {} 件", paths.len() - limit);
            }
        };
        show("一致（そのまま）", &self.same, 5);
        show("手元のみ（GitHub に送る）", &self.local_only, 50);
        show("GitHub のみ（手元に取り込む）", &self.remote_only, 10);
        show("食い違い（GitHub の版にして、手元の版は .conflicted-日時 の写しに残す）", &self.differ, 50);
        if !self.held.is_empty() {
            show("触らない（大文字小文字だけが違う名前、この OS では作れない名前など）", &self.held, 50);
        }
        if !self.paused.is_empty() {
            show("消すのを止めている（一度に多く消えた）", &self.paused, 50);
        }
        if !self.other.is_empty() {
            show("前回の同期からの変更", &self.other, 20);
        }
    }

    /// 1行の JSON。件数と、食い違うノートの最初の数件
    fn json(&self, folder: &Path, owner: &str, repo: &str, branch: &str) -> serde_json::Value {
        json!({
            "folder": folder.to_string_lossy(),
            "repo": format!("{owner}/{repo}"),
            "branch": branch,
            "same": self.same.len(),
            "localOnly": self.local_only.len(),
            "remoteOnly": self.remote_only.len(),
            "differ": self.differ.len(),
            "held": self.held.len(),
            "paused": self.paused.len(),
            "other": self.other.len(),
            "differPaths": self.differ_sample(),
        })
    }

    /// 食い違うノートの最初の数件。数と合計の文字数で打ち切る（長いパスは載せない）
    fn differ_sample(&self) -> Vec<&String> {
        let mut used = 0;
        let mut sample = vec![];
        for path in self.differ.iter().take(PREVIEW_JSON_PATHS) {
            used += path.chars().count() + 3;
            if used > PREVIEW_JSON_PATH_CHARS {
                break;
            }
            sample.push(*path);
        }
        sample
    }
}

fn print_report(report: &Report) {
    let n = |v: usize| v.to_string();
    println!(
        "そろえました（送信 {}、取り込み {}、まとめ {}、食い違い {}、名前の変更 {}、削除 {}、退避 {}）",
        n(report.uploaded.len()),
        n(report.downloaded.len()),
        n(report.merged.len()),
        n(report.conflicts.len()),
        n(report.moved.len()),
        n(report.deleted.len()),
        n(report.trashed.len())
    );
    for (from, to) in &report.moved {
        println!("名前の変更: {from} → {to}");
    }
    for path in &report.deleted {
        println!("削除: {path}");
    }
    for (note, copy, recovered) in &report.conflicts {
        println!("食い違い: {note}\n  手元の版（写し）: {copy}\n  手元の元の本文: {}", recovered.display());
    }
    for n in &report.notices {
        println!("お知らせ: {}（{}）", n.path, n.reason);
    }
    for h in &report.held {
        println!("保留: {}（{}）", h.path, h.reason);
    }
}

fn once() -> Result<()> {
    let config = config::load()?.ok_or(NOT_STARTED)?;
    let dir = open_dir(&config)?;
    let result = (|| {
        let _lock = Lock::take(dir.lock_path(), Duration::from_secs(10))?;
        if let Err(e) = config::check_folder(&config) {
            record_error(&dir, &e)?;
            return Err(e);
        }
        let mut ctx = context(&config, StateDir::open(dir.root.clone())?)?;
        cycle(&mut ctx)
    })();
    // 常駐が動いていないときは、status.json もここで新しくする（動いていれば常駐が書く）
    let state = dir.load()?;
    if !status::daemon_alive(&dir) {
        let _ = status::publish(&dir, &status::build(&config, &dir, &state, status::Daemon::Stopped));
    }
    print_report(&result?);
    if !status::conflicts_and_pending(&config, &state).0.is_empty() {
        std::process::exit(EXIT_CONFLICT as i32);
    }
    Ok(())
}

/// 周回の前に止まったこと（フォルダがない、ログインしていない）を、状態に残す
fn record_error(dir: &StateDir, e: &str) -> Result<()> {
    let mut state = dir.load()?;
    state.last_run_at = Some(now_secs());
    state.last_error = Some(e.to_string());
    dir.save(&state)
}

/// rootlore sync install: ログインしたら常駐が動くようにする
fn install() -> Result<()> {
    config::load()?.ok_or(NOT_STARTED)?;
    let plist = launchd::install()?;
    println!("自動起動に登録しました。ログインすると同期が動き続けます（{}）。", plist.display());
    println!("ログ: {} ／ 止める: rootlore sync pause ／ 外す: rootlore sync uninstall", launchd::log_hint());
    Ok(())
}

fn uninstall() -> Result<()> {
    let removed = launchd::uninstall()?;
    // 止めた常駐は status.json を書かずに終わるので、ここで「止まっている」にする（デスクトップアプリが読む）
    if let Some(config) = config::load()? {
        let dir = open_dir(&config)?;
        let state = dir.load()?;
        let _ = status::publish(&dir, &status::build(&config, &dir, &state, status::Daemon::Stopped));
    }
    if removed {
        println!("自動起動から外し、常駐を止めました。");
    } else {
        println!("自動起動には登録されていません。");
    }
    Ok(())
}

/// rootlore update のあと。自動起動に登録していれば、新しい実行ファイルで登録し直して起こし直す
pub fn after_update() {
    if !launchd::installed() {
        return;
    }
    match launchd::install() {
        Ok(_) => println!("常駐の同期を、新しい版で起動し直しました。"),
        Err(e) => eprintln!("注意: 常駐の同期を登録し直せませんでした（rootlore sync install でやり直せます）: {e}"),
    }
}

/// rootlore sync pause / resume: 常駐の周回を止める・再開する（目印のファイルで伝える）
fn pause(on: bool) -> Result<()> {
    let config = config::load()?.ok_or(NOT_STARTED)?;
    let dir = open_dir(&config)?;
    let flag = dir.root.join(status::PAUSE_FLAG);
    if on {
        crate::write_private(&flag, b"")?;
    } else if let Err(e) = std::fs::remove_file(&flag) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(format!("{}: {e}", flag.display()));
        }
    }
    let running = status::daemon_alive(&dir);
    match (on, running) {
        (true, true) => println!("常駐の同期を一時停止しました（rootlore sync resume で再開）。"),
        (true, false) => println!("一時停止にしました。常駐は今は動いていません（動き出しても、resume まで同期しません）。"),
        (false, true) => println!("常駐の同期を再開しました。"),
        (false, false) => println!("一時停止を解きました。常駐は今は動いていません（rootlore sync run か rootlore sync install）。"),
    }
    if !running {
        let state = dir.load()?;
        let _ = status::publish(&dir, &status::build(&config, &dir, &state, status::Daemon::Stopped));
    }
    Ok(())
}

/// rootlore conflicts に添える、同期フォルダの食い違い（同期していなければ空）
pub fn folder_conflicts() -> Vec<(String, String, std::path::PathBuf)> {
    let Ok(Some(config)) = config::load() else { return vec![] };
    let Ok(state) = open_dir(&config).and_then(|dir| dir.load()) else { return vec![] };
    status::conflicts_and_pending(&config, &state).0.into_iter().map(|c| (c.note, c.copy.clone(), config.path.join(&c.copy))).collect()
}

/// 止めている手元の削除を、送る（confirm-deletes）か、取り消して GitHub の版を手元に戻す（restore）
fn settle_paused(confirm: bool) -> Result<()> {
    let config = config::load()?.ok_or(NOT_STARTED)?;
    let dir = open_dir(&config)?;
    let _lock = Lock::take(dir.lock_path(), Duration::from_secs(10))?;
    config::check_folder(&config)?;
    let Some(paused) = dir.load()?.paused_deletes else {
        println!("止めている削除はありません。");
        return Ok(());
    };
    println!("{}: {} 件", if confirm { "GitHub からも消します" } else { "手元に戻します" }, paused.len());
    let decision = if confirm { Decision::Confirm(paused) } else { Decision::Restore(paused) };
    let mut ctx = context(&config, dir)?;
    let report = cycle_with(&mut ctx, &decision)?;
    print_report(&report);
    Ok(())
}

/// rootlore sync config [--obsidian on|off] [--allow-public]
fn configure(args: &[&str]) -> Result<()> {
    let mut config = config::load()?.ok_or(NOT_STARTED)?;
    let mut obsidian = None;
    let mut allow_public = false;
    let mut interval = None;
    let mut words = args.iter();
    while let Some(word) = words.next() {
        match *word {
            "--obsidian" => {
                obsidian = Some(match words.next().copied() {
                    Some("on") => true,
                    Some("off") => false,
                    _ => return Err("--obsidian には on か off を付けてください".into()),
                })
            }
            "--allow-public" => allow_public = true,
            "--interval" => {
                let secs: u64 = words.next().and_then(|w| w.parse().ok()).ok_or("--interval には秒数を付けてください（例: --interval 60）")?;
                if secs < daemon::MIN_PULL_SECS {
                    return Err(format!("取り込みの間隔は {} 秒より短くできません", daemon::MIN_PULL_SECS));
                }
                interval = Some(secs);
            }
            other => return Err(format!("知らないオプションです: {other}（{USAGE}）")),
        }
    }
    if let Some(secs) = interval {
        config.interval = Some(secs);
        config::save(&config)?;
        println!("取り込みの間隔: {secs} 秒（常駐は次の周回から使います）");
        if obsidian.is_none() && !allow_public {
            return Ok(());
        }
    }
    let Some(on) = obsidian else {
        if allow_public {
            return Err("--allow-public は --obsidian on と一緒に付けてください".into());
        }
        println!(".obsidian/ の同期: {}", describe(&config));
        println!("取り込みの間隔: {} 秒", daemon::pull_every(&config).as_secs());
        return Ok(());
    };
    if !on && allow_public {
        return Err("--allow-public は --obsidian on と一緒に付けてください".into());
    }
    let dir = open_dir(&config)?;
    let _lock = Lock::take(dir.lock_path(), Duration::from_secs(10))?;
    let mut remote_public = false;
    if on {
        let mut api = Api::new()?;
        let private = remote::is_private(&mut api, &config.repo())?;
        remote_public = !private;
        if !private && !allow_public {
            return Err(PUBLIC_REFUSED.into());
        }
        if !private {
            eprintln!("注意: Public のリポジトリです。.obsidian/ の設定は誰でも読めるようになります。plugins/*/data.json は送りません。");
        }
    }
    config.obsidian = on;
    // Public の今だけ許可を残す。非公開のうちに付けても残さない（あとで Public になったら止めて知らせるため）
    config.allow_public = on && allow_public && remote_public;
    config::save(&config)?;
    println!(".obsidian/ の同期: {}", describe(&config));
    if on {
        println!("同期するもの: .obsidian/ の設定（*.json）、snippets/*.css、themes/<名前>/、plugins/<id>/ の manifest.json・main.js・styles.css・data.json（data.json は非公開のときだけ）。workspace*.json とキャッシュは送りません。");
    }
    Ok(())
}

fn describe(config: &SyncConfig) -> &'static str {
    match (config.obsidian, config.allow_public) {
        (false, _) => "off",
        (true, false) => "on（非公開のリポジトリのときだけ）",
        (true, true) => "on（Public でも続ける。plugins/*/data.json は Public のあいだ送らない）",
    }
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
    let dir = open_dir(&config)?;
    let state = dir.load()?;
    let file = status::build(&config, &dir, &state, status::daemon_of(&dir));
    let conflicts = &file.conflicts;
    let folder_ok = config::check_folder(&config).is_ok();
    let paused: Vec<&String> = state.paused_deletes.iter().flatten().collect();
    if json_out {
        println!(
            "{}",
            json!({
                "configured": true,
                "folder": config.path,
                "folderOk": folder_ok,
                "repo": { "owner": config.owner, "repo": config.repo, "branch": config.branch },
                "obsidian": config.obsidian,
                "allowPublic": config.allow_public,
                "files": state.files.len(),
                "lastRunAt": state.last_run_at,
                "lastOkAt": state.last_ok_at,
                "lastError": state.last_error,
                "conflicts": conflicts,
                "pausedDeletes": paused,
                "held": state.held,
                "notices": state.notices,
                "daemon": file.daemon,
                "pausedByUser": file.paused_by_user,
                "lastPullAt": file.last_pull_at,
                "lastPushAt": file.last_push_at,
                "pending": file.pending,
                "stopReason": file.stop_reason,
                "interval": daemon::pull_every(&config).as_secs(),
                "autostart": launchd::installed(),
                "statusFile": status::status_path(&dir),
            })
        );
    } else {
        println!("同期フォルダ: {}{}", config.path.display(), if folder_ok { "" } else { "（見つからないか、目印がありません）" });
        println!("リポジトリ: {}/{}（{}）", config.owner, config.repo, config.branch);
        let daemon = match file.daemon {
            status::Daemon::Running => "動いている",
            status::Daemon::Paused => "一時停止中（rootlore sync resume で再開）",
            status::Daemon::Stopped if file.paused_by_user => "止まっている（一時停止の設定あり）",
            status::Daemon::Stopped => "止まっている（rootlore sync run か rootlore sync install）",
        };
        println!("常駐: {daemon}{}", if launchd::installed() { "、自動起動あり" } else { "" });
        println!(".obsidian/ の同期: {}", describe(&config));
        println!("ファイル: {} 件", state.files.len());
        if let Some(n) = file.pending {
            println!("未送信: {n} 件");
        }
        match state.last_ok_at {
            Some(t) => println!("最後にそろえた: {} 秒前", now_secs().saturating_sub(t)),
            None => println!("最後にそろえた: まだ"),
        }
        if let Some(t) = state.last_push_at {
            println!("最後に送った: {} 秒前", now_secs().saturating_sub(t));
        }
        if let Some(e) = &state.last_error {
            println!("最後のエラー: {e}");
        }
        if !paused.is_empty() {
            println!("止めている削除: {} 件（rootlore sync confirm-deletes で GitHub からも消す / rootlore sync restore で手元に戻す）", paused.len());
            for p in paused.iter().take(50) {
                println!("  {p}");
            }
        }
        for c in conflicts {
            println!("食い違い: {}（{} を読んで元のファイルを直し、写しを消す）", c.note, c.copy);
        }
        for n in &state.notices {
            println!("お知らせ: {}（{}）", n.path, n.reason);
        }
        for h in state.held.iter().filter(|h| !state.paused_deletes.as_ref().is_some_and(|p| p.contains(&h.path))) {
            println!("保留: {}（{}）", h.path, h.reason);
        }
    }
    if !conflicts.is_empty() {
        std::process::exit(EXIT_CONFLICT as i32);
    }
    Ok(())
}
