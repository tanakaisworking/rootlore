// GitHub 側（Worker の中継）とのやりとり。接続先の確認、ETag 付きの一覧、本文の取得、コミット・削除・移動、公開か非公開か。
// 通信は既存の Api（トークンの更新を含む）と fetch_blobs・send_raw を使う。
// 書き込みには、設定のリポジトリ（X-Rootlore-Repo）を添える。ログインし直して別のリポジトリを選んでいたら Worker が 412 で断る。

use std::collections::HashMap;

use serde_json::{json, Value};

use super::plan::Shas;
use super::rules::{sync_rule, Scope};
use crate::provenance::Provenance;
use crate::{api_base, fetch_blobs, path_segment, send_raw, Api, Repo, Result, Sent, TreeEntry, LOGIN_NEEDED};

/// 空のリポジトリのとき（デスクトップアプリは「リポジトリが空です」で見分ける。vault_web_obsidian_sync.ts の failureKind）
pub const EMPTY_REPO: &str = "GitHub のリポジトリが空です（コミットがまだありません）。GitHub でリポジトリに README などのファイルを1つ作ってから、もう一度お試しください";

/// Worker で今つながっているリポジトリ
pub fn current_repo(api: &mut Api) -> Result<Repo> {
    let config = api.json("GET", "/.config", None)?;
    serde_json::from_value(config["githubRepo"].clone()).map_err(|_| LOGIN_NEEDED.into())
}

/// リポジトリが非公開か（.obsidian/ の同期の可否。周回ごとに確かめる）
pub fn is_private(api: &mut Api, repo: &Repo) -> Result<bool> {
    let info = api.json("GET", &api_base(repo), None)?;
    info["private"].as_bool().ok_or_else(|| "リポジトリが公開か非公開かを確かめられませんでした".to_string())
}

pub enum Tree {
    /// 前回の一覧から変わっていない（304）
    Same,
    Changed { etag: Option<String>, files: Shas },
}

/// 同期しうるファイルの一覧（いちばん広い範囲。今の範囲への絞り込みは周回で行う）。
/// etag が前回のものなら、変わっていないとき 304 だけで終わる
pub fn tree(api: &mut Api, repo: &Repo, etag: Option<&str>) -> Result<Tree> {
    let mut headers = vec![];
    if let Some(etag) = etag {
        headers.push(("If-None-Match", etag));
    }
    let path = format!("{}/git/trees/{}?recursive=1", api_base(repo), path_segment(&repo.branch));
    // GitHub は、コミットが1つもない空のリポジトリの一覧に 409 "Git Repository is empty." を返す（空のリポジトリには Git の API で書けない）
    let resp = api.call_allowing("GET", &path, &headers, None, Some(409))?;
    if resp.status() == 409 {
        let body = resp.into_string().unwrap_or_default();
        return Err(if body.to_lowercase().contains("empty") { EMPTY_REPO.into() } else { format!("{path}: HTTP 409") });
    }
    if resp.status() == 304 {
        return Ok(Tree::Same);
    }
    let etag = resp.header("etag").map(str::to_string);
    let tree: Value = resp.into_json().map_err(|e| e.to_string())?;
    if tree["truncated"].as_bool() == Some(true) {
        // 欠けた一覧で「GitHub で消えた」と判断すると、手元のファイルを消してしまう。何も変えずに止める
        return Err("GitHub のファイル一覧が大きすぎて一部が欠けたので、同期を止めました".into());
    }
    let entries: Vec<TreeEntry> = serde_json::from_value(tree["tree"].clone()).map_err(|e| e.to_string())?;
    let files = entries.into_iter().filter(|e| e.kind == "blob" && sync_rule(&e.path, Scope::ALL).is_some()).map(|e| (e.path, e.sha)).collect();
    Ok(Tree::Changed { etag, files })
}

pub fn blobs(api: &mut Api, repo: &Repo, shas: &[String]) -> Result<HashMap<String, Vec<u8>>> {
    fetch_blobs(api, repo, shas)
}

fn full_name(repo: &Repo) -> String {
    format!("{}/{}", repo.owner, repo.repo)
}

/// 1つのコミットで送る。files は（場所、本文、GitHub の今の版）。obsidian は .obsidian/ を同期しているとき
pub fn commit(api: &mut Api, repo: &Repo, files: &[(&str, &[u8], Option<&str>)], obsidian: bool) -> Result<Sent> {
    send_raw(api, files, &[], None, Some(&full_name(repo)), obsidian, &Provenance::obsidian_sync())
}

/// 削除・移動の結果
#[derive(Debug, PartialEq)]
pub enum Edited {
    Done,
    /// GitHub で先に変わっていた（消していない・移していない）
    Conflict,
}

fn edit(api: &mut Api, repo: &Repo, route: &str, mut body: Value, obsidian: bool) -> Result<Edited> {
    if obsidian {
        body["obsidianConfig"] = json!(true);
    }
    // 来歴。Obsidian の同期での削除・移動（Worker がコミットメッセージの trailer にする）
    body["provenance"] = Provenance::obsidian_sync().to_json();
    let expected = full_name(repo);
    let resp = api.call_allowing("POST", route, &[("X-Rootlore-Repo", &expected)], Some(&body.to_string()), Some(409)).map_err(|e| {
        if e.ends_with("HTTP 412") {
            "開くリポジトリが切り替わっています。何もせずに止めました".to_string()
        } else {
            e
        }
    })?;
    Ok(if resp.status() == 409 { Edited::Conflict } else { Edited::Done })
}

/// GitHub のファイルを消す。GitHub が sha のままのときだけ消える（違えば Conflict）
pub fn delete(api: &mut Api, repo: &Repo, path: &str, sha: &str, obsidian: bool) -> Result<Edited> {
    edit(api, repo, "/api/gh/delete", json!({ "path": path, "baseSha": sha }), obsidian)
}

/// GitHub のファイルを移す。GitHub の元が sha のままで、移す先がまだないときだけ移る
pub fn move_file(api: &mut Api, repo: &Repo, from: &str, to: &str, sha: &str, obsidian: bool) -> Result<Edited> {
    edit(api, repo, "/api/gh/move", json!({ "source": from, "destination": to, "baseSha": sha }), obsidian)
}
