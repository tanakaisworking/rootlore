// 手元の走査。同期フォルダのノート（rootlore が扱う .md）を集め、前回から大きさと更新時刻が変わったものだけ SHA を計算する。

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use super::state::FileState;
use crate::{git_blob_sha, is_note, Result};

/// 手元のファイルの今
#[derive(Clone, Debug, PartialEq)]
pub struct Seen {
    pub sha: String,
    pub size: u64,
    pub mtime: Option<u64>,
}

/** 更新時刻がこれより新しい記録は、走査の近道に使わない（時刻の刻みが粗いディスクで、同じ刻みの中の編集を見落とさない） */
const RACY_NANOS: u64 = 3_000_000_000;

pub fn stat(meta: &fs::Metadata) -> (u64, Option<u64>) {
    let mtime = meta.modified().ok().and_then(nanos);
    // 記録した直後に同じ刻みで書き換えられると、大きさも時刻も同じに見える。新しすぎる時刻は記録しない
    let settled = mtime.filter(|m| nanos(SystemTime::now()).is_some_and(|now| now.saturating_sub(*m) > RACY_NANOS));
    (meta.len(), settled)
}

fn nanos(t: SystemTime) -> Option<u64> {
    t.duration_since(UNIX_EPOCH).ok().and_then(|d| u64::try_from(d.as_nanos()).ok())
}

/// known は前回の記録。大きさと更新時刻が記録と同じファイルは、記録の SHA をそのまま使う
pub fn scan(root: &Path, known: &BTreeMap<String, FileState>) -> Result<BTreeMap<String, Seen>> {
    let mut out = BTreeMap::new();
    walk(root, "", known, &mut out)?;
    Ok(out)
}

fn walk(dir: &Path, prefix: &str, known: &BTreeMap<String, FileState>, out: &mut BTreeMap<String, Seen>) -> Result<()> {
    let entries = fs::read_dir(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("{}: {e}", dir.display()))?;
        // 名前が UTF-8 でないものは、GitHub のパスにできないので扱わない
        let Ok(name) = entry.file_name().into_string() else { continue };
        // 隠しフォルダ（.obsidian、.trash、.git）と隠しファイル（目印、書きかけの一時ファイル）は見ない
        if name.starts_with('.') {
            continue;
        }
        let file_type = entry.file_type().map_err(|e| format!("{}: {e}", entry.path().display()))?;
        let rel = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
        // シンボリックリンクはたどらない（フォルダの外を読み書きしない）
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            walk(&entry.path(), &rel, known, out)?;
            continue;
        }
        if !file_type.is_file() || !is_note(&rel) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else { continue };
        let (size, mtime) = stat(&meta);
        if let Some(f) = known.get(&rel) {
            if mtime.is_some() && f.size == Some(size) && f.mtime == mtime {
                out.insert(rel, Seen { sha: f.sha.clone(), size, mtime });
                continue;
            }
        }
        // 走査の途中で消えたファイルは、なかったものとして次の周回に任せる
        let Ok(data) = fs::read(&path) else { continue };
        out.insert(rel, Seen { sha: git_blob_sha(&data), size, mtime });
    }
    Ok(())
}
