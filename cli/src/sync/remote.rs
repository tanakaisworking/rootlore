// GitHub 側（Worker の中継）とのやりとり。接続先の確認、ETag 付きの一覧、本文の取得、コミット。
// 通信は既存の Api（トークンの更新を含む）と fetch_blobs・send_to を使う。

use std::collections::HashMap;

use serde_json::Value;

use super::plan::Shas;
use crate::{api_base, fetch_blobs, is_note, path_segment, send_to, Api, Repo, Result, Sent, TreeEntry, LOGIN_NEEDED};

/// Worker で今つながっているリポジトリ
pub fn current_repo(api: &mut Api) -> Result<Repo> {
    let config = api.json("GET", "/.config", None)?;
    serde_json::from_value(config["githubRepo"].clone()).map_err(|_| LOGIN_NEEDED.into())
}

pub enum Tree {
    /// 前回の一覧から変わっていない（304）
    Same,
    Changed { etag: Option<String>, files: Shas },
}

/// ノートの一覧。etag が前回のものなら、変わっていないとき 304 だけで終わる
pub fn tree(api: &mut Api, repo: &Repo, etag: Option<&str>) -> Result<Tree> {
    let mut headers = vec![];
    if let Some(etag) = etag {
        headers.push(("If-None-Match", etag));
    }
    let path = format!("{}/git/trees/{}?recursive=1", api_base(repo), path_segment(&repo.branch));
    let resp = api.call("GET", &path, &headers, None)?;
    if resp.status() == 304 {
        return Ok(Tree::Same);
    }
    let etag = resp.header("etag").map(str::to_string);
    let tree: Value = resp.into_json().map_err(|e| e.to_string())?;
    if tree["truncated"].as_bool() == Some(true) {
        // 欠けた一覧で「GitHub で消えた」と判断すると、手元のノートを消してしまう。何も変えずに止める
        return Err("GitHub のファイル一覧が大きすぎて一部が欠けたので、同期を止めました".into());
    }
    let entries: Vec<TreeEntry> = serde_json::from_value(tree["tree"].clone()).map_err(|e| e.to_string())?;
    let files = entries.into_iter().filter(|e| e.kind == "blob" && is_note(&e.path)).map(|e| (e.path, e.sha)).collect();
    Ok(Tree::Changed { etag, files })
}

pub fn blobs(api: &mut Api, repo: &Repo, shas: &[String]) -> Result<HashMap<String, Vec<u8>>> {
    fetch_blobs(api, repo, shas)
}

/// 1つのコミットで送る。files は（場所、本文、GitHub の今の版）。別のリポジトリに書かないよう、設定のリポジトリを添える
pub fn commit(api: &mut Api, repo: &Repo, files: &[(&str, &str, Option<&str>)]) -> Result<Sent> {
    send_to(api, files, &[], None, Some(&format!("{}/{}", repo.owner, repo.repo)))
}
