// 同期の状態（data_dir/rootlore/sync/<id>/）。state.json と、base の本文（objects/<sha>）、
// 送れなかった手元の本文（recovered/）、GitHub で消えたノートの退避（trash/）、同時に動かないための sync.lock。

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use super::plan::Shas;
use crate::{git_blob_sha, private_dir, write_atomic, Result};

/// 前回そろえたときのファイル。sha は手元と GitHub の共通の版（base）、size と mtime はそのときの手元のファイル
/// （次の走査で、変わっていないファイルの SHA の計算を省く）
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct FileState {
    pub sha: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mtime: Option<u64>,
}

/** GitHub で消えたファイルを trash/ に残しておく日数 */
pub const TRASH_DAYS: u64 = 30;
/** 同期するファイルの決まりの版。変わったら GitHub の一覧を取り直す（前の版で覚えた一覧には、添付などが入っていない） */
pub const RULES_VERSION: u32 = 3;

/// 送らずに残したもの（大きすぎる、UTF-8 でない、止めている削除など）と、知らせること
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Held {
    pub path: String,
    pub reason: String,
}

#[derive(Serialize, Deserialize, Default)]
pub struct SyncState {
    pub files: BTreeMap<String, FileState>,
    /// 最後に取った GitHub の一覧と、その ETag（変わっていなければ 304 で一覧を取り直さない）
    #[serde(default)]
    pub etag: Option<String>,
    #[serde(default)]
    pub remote: Shas,
    #[serde(default)]
    pub held: Vec<Held>,
    /// 一括削除の守りで止めている、手元の削除（rootlore sync confirm-deletes / restore を待つ）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub paused_deletes: Option<BTreeSet<String>>,
    /// 前回の周回で知らせたこと（消そうとしたが GitHub で先に変わっていた、など）
    #[serde(default)]
    pub notices: Vec<Held>,
    #[serde(default)]
    pub rules: u32,
    #[serde(default)]
    pub last_run_at: Option<u64>,
    #[serde(default)]
    pub last_ok_at: Option<u64>,
    /// 最後に GitHub へ送った（送信・削除・名前の変更・まとめ）時刻
    #[serde(default)]
    pub last_push_at: Option<u64>,
    #[serde(default)]
    pub last_error: Option<String>,
    /// 最後の周回で plugins/*/data.json を範囲に入れたか（Public のまま続けるときは外す）。常駐が周回と同じ範囲で手元を調べるため
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plugin_data: Option<bool>,
}

impl SyncState {
    pub fn base(&self) -> Shas {
        self.files.iter().map(|(p, f)| (p.clone(), f.sha.clone())).collect()
    }
}

pub struct StateDir {
    pub root: PathBuf,
}

impl StateDir {
    pub fn open(root: PathBuf) -> Result<StateDir> {
        let root = private_dir(root)?;
        private_dir(root.join("objects"))?;
        Ok(StateDir { root })
    }

    pub fn lock_path(&self) -> PathBuf {
        self.root.join("sync.lock")
    }

    fn state_path(&self) -> PathBuf {
        self.root.join("state.json")
    }

    pub fn load(&self) -> Result<SyncState> {
        let path = self.state_path();
        match fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).map_err(|e| format!("{}: {e}", path.display())),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(SyncState::default()),
            Err(e) => Err(format!("{}: {e}", path.display())),
        }
    }

    pub fn save(&self, state: &SyncState) -> Result<()> {
        write_atomic(&self.state_path(), serde_json::to_string(state).unwrap().as_bytes())
    }

    fn object_path(&self, sha: &str) -> PathBuf {
        self.root.join("objects").join(sha)
    }

    /// base の本文を残す（あとで、GitHub に聞かずに3方向でまとめるため）。SHA を返す
    pub fn put_object(&self, data: &[u8]) -> Result<String> {
        let sha = git_blob_sha(data);
        let path = self.object_path(&sha);
        if !path.is_file() {
            write_atomic(&path, data)?;
        }
        Ok(sha)
    }

    /// 残してある base の本文。中身が SHA と合わなければ（壊れていれば）None
    pub fn object(&self, sha: &str) -> Option<Vec<u8>> {
        let data = fs::read(self.object_path(sha)).ok()?;
        (git_blob_sha(&data) == sha).then_some(data)
    }

    /// どの base からも指されない本文を消す
    pub fn prune_objects(&self, state: &SyncState) {
        let keep: BTreeSet<&str> = state.files.values().map(|f| f.sha.as_str()).collect();
        let Ok(entries) = fs::read_dir(self.root.join("objects")) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !keep.contains(name.as_str()) {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    /// 送れなかった手元の本文（バイナリも）を、消さずに残す
    pub fn recover(&self, path: &str, data: &[u8], now: u64) -> Result<PathBuf> {
        crate::keep_in(&private_dir(self.root.join("recovered"))?, path, data, now, true)
    }

    /// GitHub で消えたノートの退避先
    pub fn trash_path(&self, path: &str, stamp: &str) -> PathBuf {
        self.root.join("trash").join(stamp).join(path)
    }

    /// trash/ の、日数を過ぎた退避を消す。退避のフォルダ名は日時（20261104-153000）なので、名前の順で古さが分かる
    pub fn prune_trash(&self, now: u64) {
        let oldest = crate::stamp(now.saturating_sub(TRASH_DAYS * 86_400));
        let Ok(entries) = fs::read_dir(self.root.join("trash")) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if expired(&name, &oldest) {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
}

/// 退避のフォルダ名（日時）が oldest より古いか。日時の形でない名前は消さない
fn expired(name: &str, oldest: &str) -> bool {
    name.len() == oldest.len() && name.bytes().all(|b| b.is_ascii_digit() || b == b'-') && name < oldest
}

pub fn state_root(id: &str) -> Result<PathBuf> {
    let data = dirs::data_dir().ok_or("データの置き場所が分かりません")?;
    Ok(data.join("rootlore").join("sync").join(id))
}

/// 同期先として断る判定に使う、Rootlore の状態の置き場所
pub fn data_root() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join("rootlore"))
}

#[cfg(test)]
#[test]
fn trash_older_than_thirty_days_is_removed() {
    let root = std::env::temp_dir().join(format!("rootlore-trash-test-{}", crate::random_hex(6)));
    let dir = StateDir::open(root.clone()).unwrap();
    let now = 1_800_000_000;
    let day = 86_400;
    for (age, name) in [(31, "old"), (29, "recent")] {
        let file = dir.trash_path(&format!("{name}.md"), &crate::stamp(now - age * day));
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, name).unwrap();
    }
    fs::create_dir_all(root.join("trash").join("手で置いた")).unwrap();
    dir.prune_trash(now);
    let mut left: Vec<String> = fs::read_dir(root.join("trash")).unwrap().flatten().map(|e| e.file_name().to_string_lossy().to_string()).collect();
    left.sort();
    assert_eq!(left, [crate::stamp(now - 29 * day), "手で置いた".to_string()]);
    let _ = fs::remove_dir_all(root);
}
