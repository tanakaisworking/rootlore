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

/// 送らずに残したもの（大きすぎる、UTF-8 でない、手元での削除など）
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
    #[serde(default)]
    pub last_run_at: Option<u64>,
    #[serde(default)]
    pub last_ok_at: Option<u64>,
    #[serde(default)]
    pub last_error: Option<String>,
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

    /// 送れなかった手元の本文を、消さずに残す
    pub fn recover(&self, path: &str, text: &str, now: u64) -> Result<PathBuf> {
        crate::keep_in(&private_dir(self.root.join("recovered"))?, path, text, now)
    }

    /// GitHub で消えたノートの退避先
    pub fn trash_path(&self, path: &str, stamp: &str) -> PathBuf {
        self.root.join("trash").join(stamp).join(path)
    }
}

pub fn state_root(id: &str) -> Result<PathBuf> {
    let data = dirs::data_dir().ok_or("データの置き場所が分かりません")?;
    Ok(data.join("rootlore").join("sync").join(id))
}

/// 同期先として断る判定に使う、Rootlore の状態の置き場所
pub fn data_root() -> Option<PathBuf> {
    dirs::data_dir().map(|d| d.join("rootlore"))
}
