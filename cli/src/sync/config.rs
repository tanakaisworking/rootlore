// 同期の設定（config_dir/rootlore/sync.json）、フォルダの目印（.rootlore-sync）、同期先として断る場所の判定。

use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::{config_dir, write_atomic, Repo, Result};

/// フォルダの中に置く唯一のファイル。フォルダの移動・取り外しと、別の同期との取り違えに気づくため
pub const MARKER: &str = ".rootlore-sync";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct SyncConfig {
    /// 状態の置き場所（data_dir/rootlore/sync/<id>/）の名前
    pub id: String,
    /// 同期フォルダ（絶対パス）
    pub path: PathBuf,
    pub owner: String,
    pub repo: String,
    pub branch: String,
    /// .obsidian/ の許可リストも同期する（rootlore sync config --obsidian on）。既定は off
    #[serde(default)]
    pub obsidian: bool,
    /// Public のリポジトリでも .obsidian/ を同期する（plugins/*/data.json は送らない）
    #[serde(default)]
    pub allow_public: bool,
    /// 常駐（rootlore sync run）が GitHub から取り込む間隔の秒数。なければ 60 秒、最短 30 秒
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub interval: Option<u64>,
}

impl SyncConfig {
    pub fn repo(&self) -> Repo {
        Repo { owner: self.owner.clone(), repo: self.repo.clone(), branch: self.branch.clone() }
    }
    pub fn full_name(&self) -> String {
        format!("{}/{}", self.owner, self.repo)
    }
}

#[derive(Serialize, Deserialize)]
struct Marker {
    id: String,
    repo: String,
}

fn config_path() -> Result<PathBuf> {
    Ok(config_dir()?.join("sync.json"))
}

pub fn load() -> Result<Option<SyncConfig>> {
    let path = config_path()?;
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(&text).map(Some).map_err(|e| format!("{}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

pub fn save(config: &SyncConfig) -> Result<()> {
    write_atomic(&config_path()?, serde_json::to_string_pretty(config).unwrap().as_bytes())
}

pub fn write_marker(config: &SyncConfig) -> Result<()> {
    let marker = Marker { id: config.id.clone(), repo: config.full_name() };
    write_atomic(&config.path.join(MARKER), serde_json::to_string(&marker).unwrap().as_bytes())
}

/// フォルダの目印の（id、リポジトリ owner/repo）。なければ None
pub fn marker(folder: &Path) -> Option<(String, String)> {
    let text = fs::read_to_string(folder.join(MARKER)).ok()?;
    serde_json::from_str::<Marker>(&text).ok().map(|m| (m.id, m.repo))
}

/// 周回の前に、フォルダがそこにあって、この同期のものかを確かめる（外付けディスクを外した、フォルダを動かした、など）
pub fn check_folder(config: &SyncConfig) -> Result<()> {
    check_marker(&config.path, &config.id)
}

/// フォルダと目印（id が同じ）があるか。周回の途中でも確かめる（消えたフォルダを「全部消した」と読まない）
pub fn check_marker(folder: &Path, id: &str) -> Result<()> {
    if !folder.is_dir() {
        return Err(format!("同期フォルダが見つかりません: {}（動かしたときは rootlore sync init でやり直してください）", folder.display()));
    }
    match marker(folder) {
        Some((found, _)) if found == id => Ok(()),
        Some(_) => Err(format!("同期フォルダの目印 {MARKER} が、別の同期のものです。何もせずに止めました: {}", folder.display())),
        None => Err(format!("同期フォルダに目印 {MARKER} がありません。何もせずに止めました: {}", folder.display())),
    }
}

/// 同期先にしてはいけない場所なら、その理由。cache は OS のキャッシュ領域、data は Rootlore の状態の置き場所
pub fn refusal(folder: &Path, cache: Option<&Path>, data: Option<&Path>) -> Option<String> {
    if let Some(cache) = cache {
        if folder.starts_with(cache) {
            return Some(format!("キャッシュ領域（{}）は OS やアプリが消すことがあるので、同期先にできません", cache.display()));
        }
    }
    if let Some(data) = data {
        if folder.starts_with(data) || data.starts_with(folder) {
            return Some(format!("Rootlore の状態の置き場所（{}）と重なるので、同期先にできません", data.display()));
        }
    }
    let names: Vec<String> = folder.components().map(|c| c.as_os_str().to_string_lossy().to_lowercase()).collect();
    let after_library = |name: &str| names.windows(2).any(|w| w[0] == "library" && w[1] == name);
    let cloud = after_library("mobile documents")
        || after_library("cloudstorage")
        || names.iter().any(|n| {
            matches!(n.as_str(), "icloud drive" | "iclouddrive" | "dropbox" | "google drive" | "googledrive" | "my drive" | "box" | "box sync" | "pcloud drive")
                || n.starts_with("onedrive")
                || n.starts_with("dropbox (")
        });
    if cloud {
        return Some("クラウド同期フォルダ（iCloud Drive・Dropbox・Google Drive・OneDrive など）は、二重の同期で食い違いや消失が起きるので、同期先にできません".into());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::refusal;
    use std::path::Path;

    #[test]
    fn caches_and_cloud_folders_are_refused() {
        let cache = Path::new("/Users/me/Library/Caches");
        let data = Path::new("/Users/me/Library/Application Support/rootlore");
        let refused = [
            "/Users/me/Library/Caches/rootlore/me__notes__main/notes",
            "/Users/me/Library/Caches/x",
            "/Users/me/Library/Application Support/rootlore/sync/abc",
            "/Users/me/Library/Application Support",
            "/Users/me/Library/Mobile Documents/com~apple~CloudDocs/Vault",
            "/Users/me/Library/Mobile Documents/iCloud~md~obsidian/Documents/Vault",
            "/Users/me/Library/CloudStorage/GoogleDrive-me@example.com/My Drive/Vault",
            "/Users/me/Library/CloudStorage/OneDrive-Personal/Vault",
            "/Users/me/Dropbox/Vault",
            "/Users/me/Dropbox (Personal)/Vault",
            "/Users/me/Google Drive/Vault",
            "/Users/me/OneDrive - Company/Vault",
        ];
        for path in refused {
            assert!(refusal(Path::new(path), Some(cache), Some(data)).is_some(), "{path}");
        }
        for path in ["/Users/me/Documents/Vault", "/Users/me/Obsidian/仕事", "/Volumes/外付け/Vault", "/Users/me/Library/Mobile/x"] {
            assert_eq!(refusal(Path::new(path), Some(cache), Some(data)), None, "{path}");
        }
    }
}
