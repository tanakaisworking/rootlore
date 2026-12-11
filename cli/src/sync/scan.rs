// 手元の走査。同期フォルダのファイル（rules.rs の範囲: ノート・.canvas・添付、有効なら .obsidian/ の許可リスト）を集め、
// 前回から大きさと更新時刻が変わったものだけ SHA を計算する。
// 読めないフォルダやファイルが1つでもあれば、周回ごと失敗させる（読めないものを「手元で消えた」と読んで、GitHub から消さない）。

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use sha1::{Digest, Sha1};

use super::rules::{sync_rule, Scope};
use super::state::FileState;
use crate::{git_blob_sha, Result};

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

/// ファイルの blob SHA。大きい添付でも全部をメモリに読まない。読む間に大きさが変わったら、読み直して全体で計算する
pub fn file_sha(path: &Path) -> std::io::Result<String> {
    let mut file = fs::File::open(path)?;
    let len = file.metadata()?.len();
    let mut hasher = Sha1::new();
    hasher.update(format!("blob {len}\0").as_bytes());
    let mut buf = vec![0u8; 64 * 1024];
    let mut read = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        read += n as u64;
        hasher.update(&buf[..n]);
    }
    if read != len {
        return Ok(git_blob_sha(&fs::read(path)?));
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// known は前回の記録。大きさと更新時刻が記録と同じファイルは、記録の SHA をそのまま使う
pub fn scan(root: &Path, known: &BTreeMap<String, FileState>, scope: Scope) -> Result<BTreeMap<String, Seen>> {
    let mut out = BTreeMap::new();
    walk(root, "", known, scope, &mut out)?;
    Ok(out)
}

/// .obsidian/ の中で、許可リストのファイルが入りうるフォルダだけを見る（cache などは開かない）
fn obsidian_folder(rel: &str) -> bool {
    let parts: Vec<&str> = rel.split('/').collect();
    match parts.as_slice() {
        [".obsidian"] => true,
        [".obsidian", "snippets" | "themes" | "plugins"] => true,
        [".obsidian", "themes" | "plugins", _] => true,
        _ => false,
    }
}

fn unreadable(path: &Path, e: std::io::Error) -> String {
    format!("読めないファイルかフォルダがあるので、同期を止めました（消えたとは読みません）: {}: {e}", path.display())
}

fn walk(dir: &Path, prefix: &str, known: &BTreeMap<String, FileState>, scope: Scope, out: &mut BTreeMap<String, Seen>) -> Result<()> {
    let entries = fs::read_dir(dir).map_err(|e| unreadable(dir, e))?;
    for entry in entries {
        let entry = entry.map_err(|e| unreadable(dir, e))?;
        // 名前が UTF-8 でないものは、GitHub のパスにできないので扱わない
        let Ok(name) = entry.file_name().into_string() else { continue };
        let file_type = entry.file_type().map_err(|e| unreadable(&entry.path(), e))?;
        let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        // シンボリックリンクはたどらない（フォルダの外を読み書きしない）
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            // 隠しフォルダ（.trash、.git など）は見ない。.obsidian/ は有効にしたときだけ、許可リストの入りうる所だけ
            let wanted = if rel == ".obsidian" || rel.starts_with(".obsidian/") { scope.obsidian && obsidian_folder(&rel) } else { !name.starts_with('.') };
            if wanted {
                walk(&entry.path(), &rel, known, scope, out)?;
            }
            continue;
        }
        if !file_type.is_file() || sync_rule(&rel, scope).is_none() {
            continue;
        }
        let path = entry.path();
        // 走査の途中で消えたファイルは、なかったものとして次の周回に任せる。ほかの理由で読めなければ止める
        let meta = match fs::symlink_metadata(&path) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(unreadable(&path, e)),
        };
        let (size, mtime) = stat(&meta);
        if let Some(f) = known.get(&rel) {
            if mtime.is_some() && f.size == Some(size) && f.mtime == mtime {
                out.insert(rel, Seen { sha: f.sha.clone(), size, mtime });
                continue;
            }
        }
        let sha = match file_sha(&path) {
            Ok(sha) => sha,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(unreadable(&path, e)),
        };
        out.insert(rel, Seen { sha, size, mtime });
    }
    Ok(())
}

#[cfg(test)]
#[test]
fn file_sha_matches_the_in_memory_sha() {
    let file = std::env::temp_dir().join(format!("rootlore-sha-test-{}", crate::random_hex(6)));
    let data: Vec<u8> = (0..200_000u32).map(|i| (i % 251) as u8).collect();
    fs::write(&file, &data).unwrap();
    assert_eq!(file_sha(&file).unwrap(), git_blob_sha(&data));
    let _ = fs::remove_file(file);
}
