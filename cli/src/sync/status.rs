// 常駐同期の様子。status.json（デスクトップアプリが読む）と rootlore sync status・rootlore conflicts が、ここの同じ判定を使う。
// status.json は状態の置き場所（data_dir/rootlore/sync/<id>/status.json）に、途中で切れても壊れないよう置き換えで書く。
// 常駐が動いているかは daemon.lock を確かめて決める（強制終了で status.json が「動いている」のまま残っても、正しく読む）。

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::Serialize;

use super::alert::Snapshot;
use super::apply::{copy_original, local_shas, over_limit};
use super::config::{self, SyncConfig};
use super::rules::Scope;
use super::scan;
use super::state::{StateDir, SyncState};
use crate::{now_secs, write_private, Lock, Result, LOGIN_NEEDED};

pub const STATUS_FILE: &str = "status.json";
pub const DAEMON_LOCK: &str = "daemon.lock";
/** rootlore sync pause が置く目印。あるあいだ、常駐は周回しない */
pub const PAUSE_FLAG: &str = "paused";

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Daemon {
    Running,
    Paused,
    Stopped,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ConflictItem {
    pub note: String,
    pub copy: String,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct StatusFile {
    pub version: u32,
    pub daemon: Daemon,
    pub paused_by_user: bool,
    pub updated_at: u64,
    pub folder: PathBuf,
    pub last_run_at: Option<u64>,
    /// 最後に GitHub から取り込んだ（周回がうまくいった）時刻
    pub last_pull_at: Option<u64>,
    /// 最後に GitHub へ送った時刻
    pub last_push_at: Option<u64>,
    /// 手元で変わっていて、まだ送っていないファイルの数（数えられなかったら null）
    pub pending: Option<usize>,
    pub conflicts: Vec<ConflictItem>,
    /// 同期を止めている理由: login / public / folder / repo / deletes（一括削除の確認待ち）
    pub stop_reason: Option<&'static str>,
    pub last_error: Option<String>,
}

/// 同期を止めている理由（最後のエラーと、止めている削除から）
pub fn stop_reason(state: &SyncState) -> Option<&'static str> {
    match state.last_error.as_deref() {
        Some(LOGIN_NEEDED) => return Some("login"),
        Some(super::PUBLIC_STOP) => return Some("public"),
        Some(e) if e.starts_with("同期フォルダ") => return Some("folder"),
        Some(e) if e.starts_with("Rootlore で開いているリポジトリ") => return Some("repo"),
        _ => {}
    }
    state.paused_deletes.as_ref().map(|_| "deletes")
}

/// 周回と同じ同期の範囲（GitHub に聞かずに決める）。plugins/*/data.json は、最後の周回が入れたかどうかに合わせる
pub fn scope_of(config: &SyncConfig, state: &SyncState) -> Scope {
    Scope { obsidian: config.obsidian, plugin_data: config.obsidian && state.plugin_data.unwrap_or(!config.allow_public) }
}

/// 手元のフォルダから見た、未送信の数と、未解消の食い違い
pub struct View {
    pub pending: usize,
    pub conflicts: Vec<ConflictItem>,
}

pub fn folder_view(folder: &Path, id: &str, state: &SyncState, scope: Scope) -> Result<View> {
    config::check_marker(folder, id)?;
    let local = local_shas(&scan::scan(folder, &state.files, scope)?);
    let base = state.base();
    let pending = local.iter().filter(|(p, sha)| base.get(*p) != Some(*sha)).count() + base.keys().filter(|p| !local.contains_key(*p)).count();
    let conflicts = local.keys().filter_map(|copy| Some(ConflictItem { note: copy_original(copy)?, copy: copy.clone() })).collect();
    Ok(View { pending, conflicts })
}

/// 状態に残っている食い違い（フォルダを読めないときの代わり）
pub fn recorded_conflicts(state: &SyncState) -> Vec<ConflictItem> {
    state.files.keys().filter_map(|copy| Some(ConflictItem { note: copy_original(copy)?, copy: copy.clone() })).collect()
}

/// 手元のフォルダの食い違い（読めなければ状態に残っているもの）と、未送信の数
pub fn conflicts_and_pending(config: &SyncConfig, state: &SyncState) -> (Vec<ConflictItem>, Option<usize>) {
    match folder_view(&config.path, &config.id, state, scope_of(config, state)) {
        Ok(view) => (view.conflicts, Some(view.pending)),
        Err(_) => (recorded_conflicts(state), None),
    }
}

/// 常駐が動いているか（daemon.lock をほかのプロセスが持っている）
pub fn daemon_alive(dir: &StateDir) -> bool {
    let path = dir.root.join(DAEMON_LOCK);
    path.is_file() && Lock::take(path, Duration::ZERO).is_err()
}

pub fn paused_by_user(dir: &StateDir) -> bool {
    dir.root.join(PAUSE_FLAG).exists()
}

/// 外から見た常駐の様子
pub fn daemon_of(dir: &StateDir) -> Daemon {
    match (daemon_alive(dir), paused_by_user(dir)) {
        (false, _) => Daemon::Stopped,
        (true, true) => Daemon::Paused,
        (true, false) => Daemon::Running,
    }
}

pub fn build(config: &SyncConfig, dir: &StateDir, state: &SyncState, daemon: Daemon) -> StatusFile {
    let (conflicts, pending) = conflicts_and_pending(config, state);
    StatusFile {
        version: 1,
        daemon,
        paused_by_user: paused_by_user(dir),
        updated_at: now_secs(),
        folder: config.path.clone(),
        last_run_at: state.last_run_at,
        last_pull_at: state.last_ok_at,
        last_push_at: state.last_push_at,
        pending,
        conflicts,
        stop_reason: stop_reason(state),
        last_error: state.last_error.clone(),
    }
}

pub fn status_path(dir: &StateDir) -> PathBuf {
    dir.root.join(STATUS_FILE)
}

/// status.json を書き出す（本人だけが読める。置き換えで書くので、読む側が途中の中身を見ることはない）
pub fn publish(dir: &StateDir, status: &StatusFile) -> Result<()> {
    write_private(&status_path(dir), serde_json::to_string_pretty(status).unwrap().as_bytes())
}

/// 通知のための様子
pub fn snapshot(state: &SyncState, status: &StatusFile) -> Snapshot {
    Snapshot {
        conflicts: status.conflicts.iter().map(|c| c.copy.clone()).collect(),
        login_needed: status.stop_reason == Some("login"),
        public_stop: status.stop_reason == Some("public"),
        paused_deletes: state.paused_deletes.clone().unwrap_or_default(),
        over_limit: state.held.iter().filter(|h| over_limit(&h.reason)).map(|h| h.path.clone()).collect::<BTreeSet<_>>(),
    }
}

#[cfg(test)]
#[test]
fn stop_reasons_are_named_from_the_last_error() {
    let with = |e: &str| SyncState { last_error: Some(e.to_string()), ..Default::default() };
    assert_eq!(stop_reason(&with(LOGIN_NEEDED)), Some("login"));
    assert_eq!(stop_reason(&with(super::PUBLIC_STOP)), Some("public"));
    assert_eq!(stop_reason(&with("同期フォルダが見つかりません: /x")), Some("folder"));
    assert_eq!(stop_reason(&with("同期フォルダに目印 .rootlore-sync がありません。何もせずに止めました: /x")), Some("folder"));
    assert_eq!(stop_reason(&with("Rootlore で開いているリポジトリ（a/b main）が…")), Some("repo"));
    assert_eq!(stop_reason(&with("Rootlore に届きませんでした（timeout）")), None);
    let paused = SyncState { paused_deletes: Some(["a.md".to_string()].into()), ..Default::default() };
    assert_eq!(stop_reason(&paused), Some("deletes"));
}
