// 結合テスト。Worker の中継（/.config、リポジトリの公開・非公開、ETag 付きの一覧、GraphQL の本文、blob、
// commit・delete・move の版の確認と 409、ファイルの決まりでの 400）を手元の小さな HTTP サーバーでまねて、
// 本物の周回（走査・計画・実行・状態の保存）を通す。

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};

use super::apply::{Ctx, Report};
use super::rules;
use super::state::StateDir;
use super::{cycle, plan::Action};
use crate::{conflict_original, git_blob_sha, random_hex, Api, Repo};

const ID: &str = "test-id";

#[derive(Default)]
struct Mock {
    files: BTreeMap<String, Vec<u8>>,
    blobs: HashMap<String, Vec<u8>>,
    version: u64,
    commits: usize,
    deletes: usize,
    moves: usize,
    /// コミットはするが、返事を 502 にする（返事を受け取れなかった、をまねる）
    lose_reply: bool,
    /// リポジトリが Public
    public: bool,
    /// Phase 1 より前の Worker（.md・.base しか書けず、.obsidian/ は動かせも消せもしない）
    old_worker: bool,
    /// 書き込みの要求に付いていた obsidianConfig
    obsidian_flags: Vec<bool>,
    /// 書き込みの要求に付いていた provenance
    provenances: Vec<Value>,
    /// 受けた要求の数（通信しなかったことを確かめる）
    requests: usize,
}

impl Mock {
    fn put(&mut self, path: &str, data: &[u8]) {
        self.blobs.insert(git_blob_sha(data), data.to_vec());
        self.files.insert(path.to_string(), data.to_vec());
        self.version += 1;
    }
}

fn respond(req: tiny_http::Request, status: u16, body: Vec<u8>, headers: &[(&str, &str)]) {
    let mut resp = tiny_http::Response::from_data(body).with_status_code(status);
    for (k, v) in headers {
        resp.add_header(tiny_http::Header::from_bytes(k.as_bytes(), v.as_bytes()).unwrap());
    }
    let _ = req.respond(resp);
}

fn handle(mock: &Mutex<Mock>, mut req: tiny_http::Request) {
    let url = req.url().to_string();
    let mut body = String::new();
    let _ = req.as_reader().read_to_string(&mut body);
    let mut m = mock.lock().unwrap();
    m.requests += 1;
    let json_headers = [("Content-Type", "application/json")];
    if url == "/.config" {
        let v = json!({ "githubRepo": { "owner": "o", "repo": "r", "branch": "main" } });
        return respond(req, 200, v.to_string().into_bytes(), &json_headers);
    }
    if url == "/api/gh/repos/o/r" {
        return respond(req, 200, json!({ "private": !m.public }).to_string().into_bytes(), &json_headers);
    }
    if url == "/api/gh/delete" || url == "/api/gh/move" {
        let v: Value = serde_json::from_str(&body).unwrap();
        let obsidian = v["obsidianConfig"].as_bool() == Some(true);
        m.obsidian_flags.push(obsidian);
        m.provenances.push(v["provenance"].clone());
        let (source, destination) = if url == "/api/gh/delete" {
            (v["path"].as_str().unwrap().to_string(), None)
        } else {
            (v["source"].as_str().unwrap().to_string(), Some(v["destination"].as_str().unwrap().to_string()))
        };
        let hidden_ok = obsidian && !m.old_worker;
        let editable = |p: &str| !p.starts_with('.') || (hidden_ok && rules::classify(p, true).is_some());
        if !editable(&source) || destination.as_deref().is_some_and(|d| !editable(d)) {
            return respond(req, 400, b"Bad Request".to_vec(), &[]);
        }
        let now = m.files.get(&source).map(|d| git_blob_sha(d));
        let taken = destination.as_ref().is_some_and(|d| m.files.contains_key(d));
        if now.as_deref() != v["baseSha"].as_str() || taken {
            return respond(req, 409, json!({ "error": "conflict" }).to_string().into_bytes(), &json_headers);
        }
        let data = m.files.remove(&source).unwrap();
        match destination {
            Some(d) => {
                m.files.insert(d, data);
                m.moves += 1;
            }
            None => m.deletes += 1,
        }
        m.version += 1;
        return respond(req, 200, json!({ "ok": true }).to_string().into_bytes(), &json_headers);
    }
    if url == "/api/gh/repos/o/r/git/trees/main?recursive=1" {
        let etag = format!("\"v{}\"", m.version);
        let sent = req.headers().iter().find(|h| h.field.equiv("If-None-Match")).map(|h| h.value.to_string());
        if sent.as_deref() == Some(etag.as_str()) {
            return respond(req, 304, vec![], &[]);
        }
        let tree: Vec<Value> = m.files.iter().map(|(p, d)| json!({ "path": p, "type": "blob", "sha": git_blob_sha(d) })).collect();
        let v = json!({ "tree": tree, "truncated": false });
        return respond(req, 200, v.to_string().into_bytes(), &[("Content-Type", "application/json"), ("ETag", &etag)]);
    }
    if url == "/api/gh/graphql" {
        let shas: Vec<String> = serde_json::from_str::<Value>(&body).unwrap()["shas"].as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_string()).collect();
        let mut repo = serde_json::Map::new();
        for (i, sha) in shas.iter().enumerate() {
            let data = m.blobs.get(sha).cloned().unwrap_or_default();
            let text = String::from_utf8(data.clone()).ok();
            repo.insert(format!("b{i}"), json!({ "text": text, "byteSize": data.len(), "isBinary": text.is_none(), "isTruncated": false }));
        }
        return respond(req, 200, json!({ "data": { "repository": repo } }).to_string().into_bytes(), &json_headers);
    }
    if let Some(sha) = url.strip_prefix("/api/gh/repos/o/r/git/blobs/") {
        let data = m.blobs.get(sha).cloned();
        return match data {
            Some(d) => respond(req, 200, d, &[]),
            None => respond(req, 404, vec![], &[]),
        };
    }
    if url == "/api/gh/commit" {
        let v: Value = serde_json::from_str(&body).unwrap();
        let obsidian = v["obsidianConfig"].as_bool() == Some(true);
        m.obsidian_flags.push(obsidian);
        m.provenances.push(v["provenance"].clone());
        let files = v["files"].as_array().unwrap();
        // Worker と同じ決まり（古い Worker は .md・.base だけ）で、送れないものがあれば要求ごと断る
        let accepted = files.iter().all(|f| {
            let path = f["path"].as_str().unwrap();
            let len = base64::engine::general_purpose::STANDARD.decode(f["content"].as_str().unwrap()).unwrap().len();
            let rule = if m.old_worker { rules::writable_path(path).then(|| rules::classify(path, false)).flatten() } else { rules::classify(path, obsidian) };
            rule.is_some_and(|r| len <= r.max)
        });
        if !accepted {
            return respond(req, 400, b"Bad Request".to_vec(), &[]);
        }
        let conflicts: Vec<Value> = files
            .iter()
            .filter_map(|f| {
                let path = f["path"].as_str().unwrap();
                let now = m.files.get(path).map(|d| git_blob_sha(d));
                (now.as_deref() != f["baseSha"].as_str()).then(|| json!({ "path": path, "sha": now }))
            })
            .collect();
        if !conflicts.is_empty() {
            return respond(req, 409, json!({ "conflicts": conflicts }).to_string().into_bytes(), &json_headers);
        }
        let mut out = vec![];
        for f in files {
            let data = base64::engine::general_purpose::STANDARD.decode(f["content"].as_str().unwrap()).unwrap();
            let path = f["path"].as_str().unwrap();
            out.push(json!({ "path": path, "sha": git_blob_sha(&data) }));
            m.blobs.insert(git_blob_sha(&data), data.clone());
            m.files.insert(path.to_string(), data);
        }
        m.version += 1;
        m.commits += 1;
        if m.lose_reply {
            return respond(req, 502, vec![], &[]);
        }
        let v = json!({ "commit": format!("c{}", m.commits), "files": out });
        return respond(req, 200, v.to_string().into_bytes(), &json_headers);
    }
    respond(req, 404, vec![], &[]);
}

struct World {
    mock: Arc<Mutex<Mock>>,
    url: String,
    root: PathBuf,
    folder: PathBuf,
    ctx: Ctx,
}

fn api_for(url: &str) -> Api {
    Api { base: url.to_string(), agent: crate::net::agent(url, Duration::from_secs(5)).redirects(0).build(), cookie: "test".into() }
}

impl World {
    fn new(remote: &[(&str, &str)], local: &[(&str, &str)]) -> World {
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let url = format!("http://127.0.0.1:{}", server.server_addr().to_ip().unwrap().port());
        let mock = Arc::new(Mutex::new(Mock::default()));
        for (p, t) in remote {
            mock.lock().unwrap().put(p, t.as_bytes());
        }
        let m = mock.clone();
        std::thread::spawn(move || {
            for req in server.incoming_requests() {
                handle(&m, req);
            }
        });
        let root = std::env::temp_dir().join(format!("rootlore-sync-test-{}", random_hex(6)));
        let folder = root.join("vault");
        fs::create_dir_all(&folder).unwrap();
        let dir = StateDir::open(root.join("state")).unwrap();
        // 同期フォルダの目印（init が置くもの）
        fs::write(folder.join(super::config::MARKER), json!({ "id": ID, "repo": "o/r" }).to_string()).unwrap();
        let ctx = Ctx {
            api: api_for(&url),
            repo: Repo { owner: "o".into(), repo: "r".into(), branch: "main".into() },
            folder: folder.clone(),
            dir,
            id: ID.into(),
            obsidian: false,
            allow_public: false,
            progress: Default::default(),
            storable: crate::local_name::storable_here,
        };
        let w = World { mock, url, root, folder, ctx };
        for (p, t) in local {
            w.write(p, t);
        }
        w
    }

    fn sync(&mut self) -> Report {
        cycle(&mut self.ctx).unwrap()
    }
    fn write(&self, path: &str, text: &str) {
        self.write_bytes(path, text.as_bytes());
    }
    fn write_bytes(&self, path: &str, data: &[u8]) {
        let file = self.folder.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, data).unwrap();
    }
    fn remove(&self, path: &str) {
        fs::remove_file(self.folder.join(path)).unwrap();
    }
    fn read(&self, path: &str) -> Option<String> {
        fs::read_to_string(self.folder.join(path)).ok()
    }
    fn read_bytes(&self, path: &str) -> Option<Vec<u8>> {
        fs::read(self.folder.join(path)).ok()
    }
    fn remote(&self, path: &str) -> Option<String> {
        self.mock.lock().unwrap().files.get(path).map(|d| String::from_utf8(d.clone()).unwrap())
    }
    fn remote_bytes(&self, path: &str) -> Option<Vec<u8>> {
        self.mock.lock().unwrap().files.get(path).cloned()
    }
    fn remote_paths(&self) -> Vec<String> {
        self.mock.lock().unwrap().files.keys().cloned().collect()
    }
    fn set_remote(&self, path: &str, text: &str) {
        self.set_remote_bytes(path, text.as_bytes());
    }
    fn set_remote_bytes(&self, path: &str, data: &[u8]) {
        self.mock.lock().unwrap().put(path, data);
    }
    fn commits(&self) -> usize {
        self.mock.lock().unwrap().commits
    }
    fn offline(&mut self, off: bool) {
        // 何も待ち受けていない番号に向ける（つながらない）
        self.ctx.api = api_for(if off { "http://127.0.0.1:9" } else { &self.url });
    }
    fn local_files(&self) -> Vec<String> {
        let mut out = vec![];
        fn walk(dir: &Path, prefix: &str, out: &mut Vec<String>) {
            for e in fs::read_dir(dir).unwrap().flatten() {
                let name = e.file_name().to_string_lossy().to_string();
                if name == super::config::MARKER {
                    continue;
                }
                let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
                if e.file_type().unwrap().is_dir() {
                    walk(&e.path(), &rel, out);
                } else {
                    out.push(rel);
                }
            }
        }
        walk(&self.folder, "", &mut out);
        out.sort();
        out
    }
    fn state_json(&self) -> PathBuf {
        self.root.join("state").join("state.json")
    }
    fn recovered(&self) -> Vec<String> {
        let dir = self.root.join("state").join("recovered");
        fs::read_dir(dir).map(|d| d.flatten().map(|e| fs::read_to_string(e.path()).unwrap()).collect()).unwrap_or_default()
    }
}

impl Drop for World {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn empty_folder_gets_every_note_and_a_second_round_does_nothing() {
    let mut w = World::new(&[("a.md", "A\n"), ("日記/b.md", "B\n"), (".obsidian/x.md", "hidden\n")], &[]);
    let r = w.sync();
    assert_eq!(r.downloaded.len(), 2);
    assert_eq!(w.read("a.md").as_deref(), Some("A\n"));
    assert_eq!(w.read("日記/b.md").as_deref(), Some("B\n"));
    assert_eq!(w.local_files(), ["a.md", "日記/b.md"]);
    let r = w.sync();
    assert!(r.uploaded.is_empty() && r.downloaded.is_empty() && r.merged.is_empty(), "{r:?}");
    assert_eq!(w.commits(), 0);
}

#[test]
fn first_sync_of_an_existing_folder_sends_local_only_and_keeps_both_sides_of_a_difference() {
    let mut w = World::new(
        &[("same.md", "S\n"), ("diff.md", "GitHub の版\n"), ("remote.md", "R\n")],
        &[("same.md", "S\n"), ("diff.md", "手元の版\n"), ("local.md", "L\n")],
    );
    let r = w.sync();
    assert_eq!(w.remote("local.md").as_deref(), Some("L\n"));
    assert_eq!(w.read("remote.md").as_deref(), Some("R\n"));
    // 食い違いは、元のノートを GitHub の版にして、手元の版を印付きの写しに残す
    assert_eq!(w.read("diff.md").as_deref(), Some("GitHub の版\n"));
    assert_eq!(r.conflicts.len(), 1, "{r:?}");
    let copy = &r.conflicts[0].1;
    assert_eq!(conflict_original(copy).as_deref(), Some("diff.md"));
    let marked = w.read(copy).unwrap();
    assert!(marked.contains("手元の版") && marked.contains("GitHub の版"), "{marked}");
    assert_eq!(w.remote(copy).as_deref(), Some(marked.as_str()));
    assert_eq!(w.recovered(), ["手元の版\n"]);
    // もう一度回しても、何も起きない
    let commits = w.commits();
    let r = w.sync();
    assert!(r.uploaded.is_empty() && r.conflicts.is_empty(), "{r:?}");
    assert_eq!(w.commits(), commits);
}

#[test]
fn local_edits_are_kept_when_github_changes_the_same_note() {
    let mut w = World::new(&[("n.md", "1\n2\n3\n4\n5\n")], &[]);
    w.sync();
    // 離れた所: 自動でまとまる
    w.write("n.md", "1 手元\n2\n3\n4\n5\n");
    w.set_remote("n.md", "1\n2\n3\n4\n5 GitHub\n");
    let r = w.sync();
    assert_eq!(r.merged, ["n.md"]);
    assert_eq!(w.read("n.md").as_deref(), Some("1 手元\n2\n3\n4\n5 GitHub\n"));
    assert_eq!(w.remote("n.md"), w.read("n.md"));
    // 同じ所: 手元の本文は写しと recovered/ に全部残る
    w.write("n.md", "1 手元2\n2\n3\n4\n5 GitHub\n");
    w.set_remote("n.md", "1 GitHub2\n2\n3\n4\n5 GitHub\n");
    let r = w.sync();
    assert_eq!(r.conflicts.len(), 1, "{r:?}");
    assert_eq!(w.read("n.md").as_deref(), Some("1 GitHub2\n2\n3\n4\n5 GitHub\n"));
    let copy = w.read(&r.conflicts[0].1).unwrap();
    assert!(copy.contains("1 手元2") && copy.contains("1 GitHub2"), "{copy}");
    assert_eq!(w.recovered(), ["1 手元2\n2\n3\n4\n5 GitHub\n"]);
}

#[test]
fn three_offline_edits_merge_with_github_edits_after_coming_back() {
    let mut w = World::new(&[("n.md", "a\nb\nc\nd\ne\nf\n")], &[]);
    w.sync();
    w.offline(true);
    for (i, text) in ["a1\nb\nc\nd\ne\nf\n", "a1\nb2\nc\nd\ne\nf\n", "a1\nb2\nc3\nd\ne\nf\n"].iter().enumerate() {
        w.write("n.md", text);
        assert!(cycle(&mut w.ctx).is_err(), "offline round {i}");
        // 届かなくても、手元は変わらない
        assert_eq!(w.read("n.md").as_deref(), Some(*text));
    }
    w.set_remote("n.md", "a\nb\nc\nd\ne\nf GitHub\n");
    w.offline(false);
    let r = w.sync();
    assert_eq!(r.merged, ["n.md"], "{r:?}");
    assert_eq!(w.read("n.md").as_deref(), Some("a1\nb2\nc3\nd\ne\nf GitHub\n"));
    assert_eq!(w.remote("n.md"), w.read("n.md"));
}

#[test]
fn a_crash_after_sending_does_not_send_twice_and_unsent_edits_go_out_next_time() {
    let mut w = World::new(&[("a.md", "A\n"), ("b.md", "B\n")], &[]);
    w.sync();
    let before = fs::read(w.state_json()).unwrap();
    w.write("a.md", "A2\n");
    w.sync();
    assert_eq!(w.commits(), 1);
    // 送ったあと、状態を残す前に kill -9 された: 状態は送る前のまま
    fs::write(w.state_json(), &before).unwrap();
    // その間に、手元で別のノートも直した（まだ送っていない）
    w.write("b.md", "B2\n");
    let r = w.sync();
    assert_eq!(r.uploaded, ["b.md"], "{r:?}");
    assert_eq!(w.commits(), 2, "a.md を二重に送らない");
    assert_eq!(w.remote("a.md").as_deref(), Some("A2\n"));
    assert_eq!(w.remote("b.md").as_deref(), Some("B2\n"));
    assert!(w.sync().uploaded.is_empty());
}

#[test]
fn a_lost_reply_is_settled_on_the_next_round() {
    let mut w = World::new(&[("a.md", "A\n")], &[]);
    w.sync();
    w.write("a.md", "A2\n");
    w.mock.lock().unwrap().lose_reply = true;
    assert!(cycle(&mut w.ctx).is_err());
    w.mock.lock().unwrap().lose_reply = false;
    let r = w.sync();
    assert!(r.uploaded.is_empty() && r.conflicts.is_empty(), "{r:?}");
    assert_eq!(w.commits(), 1);
    assert_eq!(w.remote("a.md").as_deref(), Some("A2\n"));
}

#[test]
fn github_deletions_move_unchanged_notes_to_trash_and_edits_win() {
    let mut w = World::new(&[("keep.md", "K\n"), ("gone.md", "G\n"), ("edited.md", "E\n")], &[]);
    w.sync();
    w.write("edited.md", "E 手元\n");
    {
        let mut m = w.mock.lock().unwrap();
        m.files.remove("gone.md");
        m.files.remove("edited.md");
        m.version += 1;
    }
    let r = w.sync();
    assert_eq!(r.trashed, ["gone.md"]);
    assert_eq!(w.read("gone.md"), None);
    let trash = w.root.join("state").join("trash");
    assert!(fs::read_dir(&trash).unwrap().next().is_some());
    // 手元で直したノートは、消さずに送り直す
    assert_eq!(w.remote("edited.md").as_deref(), Some("E 手元\n"));
}

#[test]
fn an_emptied_folder_stops_without_touching_anything() {
    let mut w = World::new(&[("a.md", "A\n")], &[]);
    w.sync();
    fs::remove_file(w.folder.join("a.md")).unwrap();
    assert!(cycle(&mut w.ctx).is_err());
    assert_eq!(w.remote("a.md").as_deref(), Some("A\n"));
}

#[test]
fn notes_too_large_or_not_utf8_are_held() {
    let mut w = World::new(&[], &[("ok.md", "ok\n")]);
    fs::write(w.folder.join("big.md"), vec![b'x'; crate::MAX_NOTE_BYTES + 1]).unwrap();
    fs::write(w.folder.join("bin.md"), [0xff, 0xfe, 0x00]).unwrap();
    let r = w.sync();
    assert_eq!(r.uploaded, ["ok.md"]);
    let held: Vec<&str> = r.held.iter().map(|h| h.path.as_str()).collect();
    assert_eq!(held, ["big.md", "bin.md"]);
}

#[test]
fn a_merge_that_grows_past_the_limit_is_held_and_other_notes_still_sync() {
    // 1行 100 バイト x 3000 行 = 300KB。base 600KB、手元と GitHub は 900KB、まとめると 1.2MB
    let block = |tag: &str| format!("{tag}{}\n", "x".repeat(98)).repeat(3_000);
    let base = format!("{}mid\n{}", block("a"), block("b"));
    let mut w = World::new(&[("big.md", &base), ("other.md", "O\n")], &[]);
    w.sync();
    // 手元は先頭に、GitHub は末尾に足す（それぞれ 1MB 以下、まとめると 1MB を超える）
    let mine = format!("{}{base}", block("L"));
    let theirs = format!("{base}{}", block("R"));
    assert!(mine.len() <= crate::MAX_NOTE_BYTES && theirs.len() <= crate::MAX_NOTE_BYTES);
    assert!(crate::merge3(&base, &mine, &theirs).unwrap().len() > crate::MAX_NOTE_BYTES);
    w.write("big.md", &mine);
    w.set_remote("big.md", &theirs);
    w.write("other.md", "O2\n");
    let r = w.sync();
    assert_eq!(r.uploaded, ["other.md"], "{r:?}");
    assert_eq!(r.held.iter().map(|h| h.path.as_str()).collect::<Vec<_>>(), ["big.md"]);
    assert_eq!(w.read("big.md").as_deref(), Some(mine.as_str()));
    assert_eq!(w.remote("big.md").as_deref(), Some(theirs.as_str()));
}

#[test]
fn a_changed_local_file_is_not_overwritten() {
    // 計画のあとに手元が変わった（書く直前の確認）: 取り込みは書かずに次の周回へ
    let w = World::new(&[], &[("n.md", "手元\n")]);
    let wrote = super::apply::tests_guarded_write(&w.folder, "n.md", Some(&git_blob_sha(b"base\n")), b"GitHub\n");
    assert!(!wrote);
    assert_eq!(w.read("n.md").as_deref(), Some("手元\n"));
    let wrote = super::apply::tests_guarded_write(&w.folder, "n.md", Some(&git_blob_sha("手元\n".as_bytes())), b"GitHub\n");
    assert!(wrote);
    assert_eq!(w.read("n.md").as_deref(), Some("GitHub\n"));
    // ないはずのファイルができていたら、書かない
    let wrote = super::apply::tests_guarded_write(&w.folder, "n.md", None, b"x\n");
    assert!(!wrote);
}

#[test]
fn plan_preview_names_every_initial_case() {
    // init --dry-run の分類は plan の結果そのもの
    let mut w = World::new(&[("same.md", "S\n"), ("diff.md", "G\n"), ("remote.md", "R\n")], &[("same.md", "S\n"), ("diff.md", "L\n"), ("local.md", "L\n")]);
    let local = super::scan::scan(&w.folder, &BTreeMap::new(), rules::Scope::default()).unwrap();
    let remote = match super::remote::tree(&mut w.ctx.api, &w.ctx.repo, None).unwrap() {
        super::remote::Tree::Changed { files, .. } => files,
        super::remote::Tree::Same => panic!(),
    };
    let actions = super::plan::plan(&BTreeMap::new(), &super::apply::local_shas(&local), &remote, &Default::default());
    let kinds: Vec<(&str, &str)> = actions
        .iter()
        .map(|a| match a {
            Action::Record { path, .. } => (path.as_str(), "一致"),
            Action::Upload { path, .. } => (path.as_str(), "手元のみ"),
            Action::Download { path, .. } => (path.as_str(), "GitHub のみ"),
            Action::Merge { path, .. } => (path.as_str(), "食い違い"),
            _ => ("", "?"),
        })
        .collect();
    assert_eq!(kinds, [("diff.md", "食い違い"), ("local.md", "手元のみ"), ("remote.md", "GitHub のみ"), ("same.md", "一致")]);
    // --dry-run --json（デスクトップアプリの初回の画面）も同じ分類の件数
    let json = super::Preview::of(&actions).json(&w.folder, "me", "notes", "main");
    assert_eq!(json["repo"], "me/notes");
    assert_eq!(json["branch"], "main");
    for (key, count) in [("same", 1), ("localOnly", 1), ("remoteOnly", 1), ("differ", 1), ("held", 0), ("paused", 0), ("other", 0)] {
        assert_eq!(json[key], count, "{key}");
    }
    assert_eq!(json["differPaths"], serde_json::json!(["diff.md"]));
    // 食い違いが多く、パスが長くても、JSON の1行はデスクトップアプリが読む 4000 文字に収まる
    let long: Vec<Action> = (0..200)
        .map(|i| Action::Merge { path: format!("{}/{i}.md", "長いフォルダ名".repeat(40)), base: None, local: String::new(), remote: String::new() })
        .collect();
    let line = super::Preview::of(&long).json(&w.folder, "me", "notes", "main").to_string();
    assert!(line.chars().count() < 4000, "{}", line.chars().count());
    assert_eq!(super::Preview::of(&long).json(&w.folder, "me", "notes", "main")["differ"], 200);
    // dry-run の段階では、何も送らず何も書いていない
    assert_eq!(w.commits(), 0);
    assert_eq!(w.local_files(), ["diff.md", "local.md", "same.md"]);
}

#[test]
fn stopping_right_after_the_conflict_copy_is_sent_does_not_make_another_copy() {
    let mut w = World::new(&[("n.md", "a\n")], &[]);
    w.sync();
    w.write("n.md", "手元\n");
    w.set_remote("n.md", "GitHub\n");
    let r = w.sync();
    let copy = r.conflicts[0].1.clone();
    let commits = w.commits();
    // 写しを送って状態を保存した直後に止まった: 手元の元ファイルはまだ手元の版で、写しも手元にない
    w.write("n.md", "手元\n");
    fs::remove_file(w.folder.join(&copy)).unwrap();
    let mut state = w.ctx.dir.load().unwrap();
    state.files.remove(&copy);
    state.files.get_mut("n.md").unwrap().sha = git_blob_sha("手元\n".as_bytes());
    state.files.get_mut("n.md").unwrap().mtime = None;
    w.ctx.dir.save(&state).unwrap();
    let r = w.sync();
    assert!(r.conflicts.is_empty() && r.uploaded.is_empty(), "{r:?}");
    assert_eq!(w.commits(), commits, "写しを作り直さない");
    assert_eq!(w.read("n.md").as_deref(), Some("GitHub\n"));
    assert!(w.read(&copy).unwrap().contains("手元"));
}

// --- Phase 3: 削除・名前の変更・添付・.obsidian/ ---

fn many(n: usize) -> Vec<(String, String)> {
    (0..n).map(|i| (format!("n{i:02}.md"), format!("本文 {i}\n"))).collect()
}

fn world_with(files: &[(String, String)]) -> World {
    let refs: Vec<(&str, &str)> = files.iter().map(|(p, t)| (p.as_str(), t.as_str())).collect();
    World::new(&refs, &[])
}

#[test]
fn first_sync_progress_counts_every_file_to_write_and_ends_at_the_total() {
    // GitHub のみ 250（取り込みは 100 件ずつ）、手元のみ 120（送るのは 100 件ずつ）、食い違い 1、一致 1
    let remote: Vec<(String, String)> = (0..250).map(|i| (format!("g/{i:03}.md"), format!("G {i}\n"))).collect();
    let local: Vec<(String, String)> = (0..120).map(|i| (format!("l/{i:03}.md"), format!("L {i}\n"))).collect();
    let mut r: Vec<(&str, &str)> = remote.iter().map(|(p, t)| (p.as_str(), t.as_str())).collect();
    let mut l: Vec<(&str, &str)> = local.iter().map(|(p, t)| (p.as_str(), t.as_str())).collect();
    r.extend([("same.md", "S\n"), ("diff.md", "G\n")]);
    l.extend([("same.md", "S\n"), ("diff.md", "L\n")]);
    let mut w = World::new(&r, &l);
    let seen = Arc::new(Mutex::new(vec![]));
    let sink = seen.clone();
    w.ctx.progress = super::progress::Progress::to(Box::new(move |done, total| sink.lock().unwrap().push((done, total))));
    let report = w.sync();
    assert_eq!((report.downloaded.len(), report.uploaded.len(), report.conflicts.len()), (250, 120, 1), "{report:?}");
    let seen = seen.lock().unwrap().clone();
    // 件数は dry-run の「GitHub のみ」「手元のみ」「食い違い」の合計
    assert!(seen.iter().all(|&(_, total)| total == 250 + 120 + 1), "{seen:?}");
    assert_eq!(seen.first(), Some(&(0, 371)));
    assert_eq!(seen.last(), Some(&(371, 371)));
    assert!(seen.windows(2).all(|p| p[0].0 < p[1].0), "{seen:?}");
    // 途中の進み具合も出ている（取り込みの3回と送る2回）
    assert!(seen.len() >= 6, "{seen:?}");
}

#[test]
fn a_local_delete_is_sent_and_a_github_edit_in_between_brings_the_file_back() {
    let mut w = world_with(&many(20));
    w.sync();
    w.remove("n00.md");
    let r = w.sync();
    assert_eq!(r.deleted, ["n00.md"], "{r:?}");
    assert_eq!(w.remote("n00.md"), None);
    // 手元で消した間に、GitHub で直されていた: 消さずに GitHub の版を戻して知らせる
    w.remove("n01.md");
    let r = {
        // 一覧を取ったあと、消す前に GitHub が変わる（Worker が 409）
        let mut state = w.ctx.dir.load().unwrap();
        state.etag = None;
        w.ctx.dir.save(&state).unwrap();
        let local = super::scan::scan(&w.folder, &state.files, rules::Scope::default()).unwrap();
        let actions = super::plan::plan(&state.base(), &super::apply::local_shas(&local), &state.remote, &Default::default());
        w.set_remote("n01.md", "GitHub で直した\n");
        super::apply::apply(&mut w.ctx, &mut state, &actions, &local, rules::Scope::default()).unwrap()
    };
    assert!(r.deleted.is_empty() && r.retry, "{r:?}");
    assert_eq!(r.notices[0].path, "n01.md");
    assert_eq!(w.remote("n01.md").as_deref(), Some("GitHub で直した\n"));
    let r = w.sync();
    assert_eq!(r.downloaded, ["n01.md"], "{r:?}");
    assert_eq!(w.read("n01.md").as_deref(), Some("GitHub で直した\n"));
}

#[test]
fn mass_deletes_pause_until_confirmed_or_restored() {
    let files = many(30);
    let mut w = world_with(&files);
    w.sync();
    for (p, _) in &files[..25] {
        w.remove(p);
    }
    let r = w.sync();
    assert!(r.deleted.is_empty(), "{r:?}");
    assert_eq!(w.mock.lock().unwrap().deletes, 0, "1件も消さない");
    assert_eq!(w.ctx.dir.load().unwrap().paused_deletes.map(|p| p.len()), Some(25));
    // 止めている間は、もう1件消しても送らない
    w.remove(&files[25].0);
    let r = w.sync();
    assert!(r.deleted.is_empty(), "{r:?}");
    assert_eq!(w.ctx.dir.load().unwrap().paused_deletes.map(|p| p.len()), Some(26));
    // restore: 手元に戻る
    let paused = w.ctx.dir.load().unwrap().paused_deletes.unwrap();
    let r = super::cycle_with(&mut w.ctx, &super::plan::Decision::Restore(paused)).unwrap();
    assert_eq!(r.downloaded.len(), 26, "{r:?}");
    assert_eq!(w.read(&files[0].0).as_deref(), Some(files[0].1.as_str()));
    assert_eq!(w.ctx.dir.load().unwrap().paused_deletes, None);
    // もう一度消して、今度は confirm-deletes で消す
    for (p, _) in &files[..25] {
        w.remove(p);
    }
    w.sync();
    let paused = w.ctx.dir.load().unwrap().paused_deletes.unwrap();
    let r = super::cycle_with(&mut w.ctx, &super::plan::Decision::Confirm(paused)).unwrap();
    assert_eq!(r.deleted.len(), 25, "{r:?}");
    assert_eq!(w.remote_paths().len(), 5);
    assert_eq!(w.ctx.dir.load().unwrap().paused_deletes, None);
}

#[test]
fn in_a_small_vault_deleting_the_conflict_copy_or_a_note_is_sent() {
    let mut w = World::new(&[("a.md", "A\n"), ("b.md", "B\n"), ("c.md", "C\n"), ("diff.md", "GitHub の版\n")], &[("diff.md", "手元の版\n")]);
    let r = w.sync();
    let copy = r.conflicts[0].1.clone();
    assert!(w.remote(&copy).is_some());
    assert_eq!(w.ctx.dir.load().unwrap().files.len(), 5);
    // 5件の Vault で写しを消す（同期中の 10% を超えるが、食い違いの片付けなので止めない）
    w.remove(&copy);
    let r = w.sync();
    assert_eq!(r.deleted, [copy.clone()], "{r:?}");
    assert!(w.remote(&copy).is_none());
    assert_eq!(w.ctx.dir.load().unwrap().paused_deletes, None);
    // ふつうのノートを1件消すのも送る
    w.remove("b.md");
    let r = w.sync();
    assert_eq!(r.deleted, ["b.md"], "{r:?}");
    assert_eq!(w.remote_paths(), ["a.md", "c.md", "diff.md"]);
    assert_eq!(w.ctx.dir.load().unwrap().paused_deletes, None);
}

#[test]
fn a_missing_folder_or_marker_or_unreadable_subfolder_stops_without_deleting() {
    let mut files = many(20);
    files.push(("中/x.md".into(), "X\n".into()));
    let mut w = world_with(&files);
    w.sync();
    // 目印が消えた
    fs::remove_file(w.folder.join(super::config::MARKER)).unwrap();
    w.remove("n00.md");
    assert!(cycle(&mut w.ctx).unwrap_err().contains("目印"));
    assert!(w.remote("n00.md").is_some());
    fs::write(w.folder.join(super::config::MARKER), json!({ "id": ID, "repo": "o/r" }).to_string()).unwrap();
    w.write("n00.md", "本文 0\n");
    // 読めないサブフォルダ: 中のノートを「消えた」と読まない
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let sub = w.folder.join("中");
        fs::set_permissions(&sub, fs::Permissions::from_mode(0o000)).unwrap();
        let result = cycle(&mut w.ctx);
        fs::set_permissions(&sub, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(result.unwrap_err().contains("読めない"));
        assert!(w.remote("中/x.md").is_some());
    }
    // フォルダごと消えた
    fs::remove_dir_all(&w.folder).unwrap();
    assert!(cycle(&mut w.ctx).is_err());
    assert_eq!(w.remote_paths().len(), 21);
    assert_eq!(w.mock.lock().unwrap().deletes, 0);
}

#[test]
fn renames_and_folder_moves_are_sent_as_moves() {
    let mut files = many(20);
    files.push(("フォルダ/a.md".into(), "A\n".into()));
    let mut w = world_with(&files);
    w.set_remote_bytes("フォルダ/図.png", &[0x89, b'P', b'N', b'G', 0xff, 1, 2, 3]);
    w.sync();
    // ノートの名前を変え、フォルダを動かす（中の添付ごと）
    fs::rename(w.folder.join("n00.md"), w.folder.join("名前を変えた.md")).unwrap();
    fs::rename(w.folder.join("フォルダ"), w.folder.join("移した")).unwrap();
    let r = w.sync();
    let mut moved = r.moved.clone();
    moved.sort();
    assert_eq!(
        moved,
        [
            ("n00.md".to_string(), "名前を変えた.md".to_string()),
            ("フォルダ/a.md".to_string(), "移した/a.md".to_string()),
            ("フォルダ/図.png".to_string(), "移した/図.png".to_string()),
        ]
    );
    assert!(r.deleted.is_empty() && r.uploaded.is_empty(), "{r:?}");
    assert_eq!(w.mock.lock().unwrap().moves, 3);
    assert_eq!(w.commits(), 0, "本文は送らない");
    assert_eq!(w.remote("名前を変えた.md").as_deref(), Some("本文 0\n"));
    assert_eq!(w.remote_bytes("移した/図.png").unwrap()[0], 0x89);
    assert!(w.remote("フォルダ/a.md").is_none() && w.remote("n00.md").is_none());
    let r = w.sync();
    assert!(r.moved.is_empty() && r.uploaded.is_empty() && r.downloaded.is_empty(), "{r:?}");
}

#[test]
fn a_rename_whose_content_changes_after_planning_moves_first_then_sends_the_body() {
    let mut w = world_with(&many(20));
    w.sync();
    fs::rename(w.folder.join("n00.md"), w.folder.join("新しい名前.md")).unwrap();
    let mut state = w.ctx.dir.load().unwrap();
    let local = super::scan::scan(&w.folder, &state.files, rules::Scope::default()).unwrap();
    let actions = super::plan::plan(&state.base(), &super::apply::local_shas(&local), &state.remote, &Default::default());
    assert!(actions.iter().any(|a| matches!(a, Action::Move { .. })), "{actions:?}");
    // 計画のあと、送る前に中身も変わった
    w.write("新しい名前.md", "本文 0\n書き足した\n");
    let r = super::apply::apply(&mut w.ctx, &mut state, &actions, &local, rules::Scope::default()).unwrap();
    w.ctx.dir.save(&state).unwrap();
    assert_eq!(r.moved.len(), 1);
    assert!(r.retry, "続けて本文を送る");
    assert_eq!(w.remote("新しい名前.md").as_deref(), Some("本文 0\n"));
    let r = w.sync();
    assert_eq!(r.uploaded, ["新しい名前.md"], "{r:?}");
    assert_eq!(w.remote("新しい名前.md").as_deref(), Some("本文 0\n書き足した\n"));
}

fn png(size: usize, seed: u8) -> Vec<u8> {
    let mut data = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
    data.extend((0..size - 8).map(|i| (i as u8).wrapping_mul(31).wrapping_add(seed)));
    data
}

#[test]
fn attachments_go_both_ways_and_oversized_ones_are_held() {
    let pdf_remote = {
        let mut d = b"%PDF-1.7\n".to_vec();
        d.extend(vec![0xe2; 1_200_000]);
        d
    };
    let mut w = World::new(&[("n.md", "N\n")], &[("ボード/構成.canvas", "{\"nodes\":[]}\n")]);
    w.set_remote_bytes("資料/契約書.pdf", &pdf_remote);
    w.write_bytes("画像/5MB.png", &png(5 * 1_048_576, 1));
    w.write_bytes("画像/12MB.png", &png(12 * 1_048_576, 2));
    w.write("メモ.txt", "同期の対象外\n");
    let r = w.sync();
    assert_eq!(w.read_bytes("資料/契約書.pdf").as_deref(), Some(pdf_remote.as_slice()));
    assert_eq!(w.remote_bytes("画像/5MB.png").as_deref(), Some(png(5 * 1_048_576, 1).as_slice()));
    assert_eq!(w.remote("ボード/構成.canvas").as_deref(), Some("{\"nodes\":[]}\n"));
    assert_eq!(w.remote("画像/12MB.png"), None, "上限を超えるものは送らない");
    assert!(r.held.iter().any(|h| h.path == "画像/12MB.png" && h.reason.contains("10MB")), "{r:?}");
    assert_eq!(w.remote("メモ.txt"), None);
    // 添付は base の本文を持たない（objects/ にはテキストだけ）
    let objects = fs::read_dir(w.root.join("state").join("objects")).unwrap().count();
    assert_eq!(objects, 2, "n.md と .canvas だけ");
    // もう一度回しても、何も起きない
    let commits = w.commits();
    let r = w.sync();
    assert!(r.uploaded.is_empty() && r.downloaded.is_empty(), "{r:?}");
    assert_eq!(w.commits(), commits);
}

#[test]
fn a_binary_edited_on_both_sides_keeps_both_versions() {
    let mut w = world_with(&[]);
    w.set_remote_bytes("画像/a.png", &png(4_000, 1));
    w.sync();
    w.write_bytes("画像/a.png", &png(4_000, 2));
    w.set_remote_bytes("画像/a.png", &png(4_000, 3));
    let r = w.sync();
    assert_eq!(r.conflicts.len(), 1, "{r:?}");
    let (path, copy, recovered) = &r.conflicts[0];
    assert_eq!(path, "画像/a.png");
    assert!(copy.starts_with("画像/a.conflicted-") && copy.ends_with(".png"), "{copy}");
    // GitHub の版が元の場所に、手元の版が写しに（GitHub と手元の両方）、生の手元の版が recovered/ に
    assert_eq!(w.read_bytes("画像/a.png"), Some(png(4_000, 3)));
    assert_eq!(w.read_bytes(copy), Some(png(4_000, 2)));
    assert_eq!(w.remote_bytes(copy), Some(png(4_000, 2)));
    assert_eq!(w.remote_bytes("画像/a.png"), Some(png(4_000, 3)));
    assert_eq!(fs::read(recovered).unwrap(), png(4_000, 2));
    assert!(recovered.to_string_lossy().ends_with(".png"));
    let commits = w.commits();
    let r = w.sync();
    assert!(r.conflicts.is_empty() && r.uploaded.is_empty(), "{r:?}");
    assert_eq!(w.commits(), commits);
}

#[test]
fn an_old_worker_refusing_attachments_holds_them_without_touching_files() {
    let mut w = World::new(&[], &[("ok.md", "ok\n")]);
    w.write_bytes("a.png", &png(1_000, 1));
    w.write_bytes("b.png", &png(1_000, 2));
    w.mock.lock().unwrap().old_worker = true;
    let r = w.sync();
    assert_eq!(r.uploaded, ["ok.md"], "{r:?}");
    assert!(r.outdated);
    for p in ["a.png", "b.png"] {
        assert!(r.held.iter().any(|h| h.path == p && h.reason.contains("Worker の更新待ち")), "{r:?}");
    }
    assert_eq!(w.read_bytes("a.png"), Some(png(1_000, 1)));
    // Worker が新しくなれば送れる
    w.mock.lock().unwrap().old_worker = false;
    let r = w.sync();
    assert_eq!(r.uploaded.len(), 2, "{r:?}");
}

fn obsidian_world(public: bool, allow_public: bool) -> World {
    let mut w = World::new(&[("n.md", "N\n")], &[]);
    w.mock.lock().unwrap().public = public;
    w.ctx.obsidian = true;
    w.ctx.allow_public = allow_public;
    for (p, t) in [
        (".obsidian/app.json", "{\"a\":1}"),
        (".obsidian/snippets/見出し.css", "h1{}"),
        (".obsidian/plugins/dv/manifest.json", "{}"),
        (".obsidian/plugins/dv/main.js", "x"),
        (".obsidian/plugins/dv/data.json", "{\"key\":\"secret\"}"),
        (".obsidian/workspace.json", "{}"),
        (".obsidian/cache/x.json", "{}"),
    ] {
        w.write(p, t);
    }
    w
}

#[test]
fn obsidian_settings_sync_only_the_allow_list_with_the_flag() {
    let mut w = obsidian_world(false, false);
    w.sync();
    let sent: Vec<String> = w.remote_paths().into_iter().filter(|p| p.starts_with(".obsidian")).collect();
    assert_eq!(
        sent,
        [".obsidian/app.json", ".obsidian/plugins/dv/data.json", ".obsidian/plugins/dv/main.js", ".obsidian/plugins/dv/manifest.json", ".obsidian/snippets/見出し.css"]
    );
    assert!(w.mock.lock().unwrap().obsidian_flags.iter().all(|f| *f), "obsidianConfig を付ける");
    // 別の端末の設定を取り込む
    w.set_remote(".obsidian/snippets/見出し.css", "h1{color:red}");
    w.sync();
    assert_eq!(w.read(".obsidian/snippets/見出し.css").as_deref(), Some("h1{color:red}"));
    // 止めても、GitHub の .obsidian/ は消さない
    w.ctx.obsidian = false;
    w.remove(".obsidian/app.json");
    let r = w.sync();
    assert!(r.deleted.is_empty(), "{r:?}");
    assert!(w.remote(".obsidian/app.json").is_some());
    assert!(w.ctx.dir.load().unwrap().files.keys().all(|p| !p.starts_with(".obsidian")));
}

#[test]
fn public_repositories_stop_obsidian_sync_unless_allowed_and_never_get_plugin_data() {
    // Public で許可なし: 何も送らずに止まる
    let mut w = obsidian_world(true, false);
    assert!(cycle(&mut w.ctx).unwrap_err().contains("Public"));
    assert_eq!(w.commits(), 0);
    // 許可あり: data.json だけは送らない
    let mut w = obsidian_world(true, true);
    w.sync();
    assert!(w.remote(".obsidian/app.json").is_some());
    assert_eq!(w.remote(".obsidian/plugins/dv/data.json"), None);
    // 非公開で始めて、途中で Public になったら止まる
    let mut w = obsidian_world(false, false);
    w.sync();
    w.mock.lock().unwrap().public = true;
    w.write("n.md", "N2\n");
    assert!(cycle(&mut w.ctx).unwrap_err().contains("Public"));
    assert_eq!(w.remote("n.md").as_deref(), Some("N\n"));
}

#[test]
fn an_old_worker_refusing_obsidian_settings_holds_them() {
    let mut w = obsidian_world(false, false);
    w.mock.lock().unwrap().old_worker = true;
    let r = w.sync();
    assert!(r.outdated);
    assert_eq!(w.remote("n.md").as_deref(), Some("N\n"));
    assert!(w.remote_paths().iter().all(|p| !p.starts_with(".obsidian")));
    assert!(r.held.iter().any(|h| h.path == ".obsidian/app.json" && h.reason.contains("Worker の更新待ち")), "{r:?}");
}

#[test]
fn a_large_plugin_script_edited_on_both_sides_takes_github_and_keeps_the_local_copy_every_time() {
    let mut w = obsidian_world(false, false);
    let big = |tag: &str| format!("// {tag}\n{}", "x".repeat(2 * 1_048_576));
    w.write(".obsidian/plugins/dv/main.js", &big("base"));
    w.sync();
    for round in 0..2 {
        w.write(".obsidian/plugins/dv/main.js", &big(&format!("手元 {round}")));
        w.set_remote(".obsidian/plugins/dv/main.js", &big(&format!("GitHub {round}")));
        // 写しを置けない種類なので、GitHub の版にして手元の版は recovered/ に残す（周回は止まらない）
        let r = cycle(&mut w.ctx).unwrap();
        assert!(r.notices.iter().any(|n| n.path == ".obsidian/plugins/dv/main.js"), "{r:?}");
        assert_eq!(w.read(".obsidian/plugins/dv/main.js"), Some(big(&format!("GitHub {round}"))));
    }
    assert_eq!(w.recovered().len(), 2);
}

#[test]
fn recovered_names_keep_the_extension_only_for_the_sync_folder() {
    let dir = std::env::temp_dir().join(format!("rootlore-keep-test-{}", random_hex(6)));
    fs::create_dir_all(&dir).unwrap();
    let name = |path: &str, keep: bool| crate::keep_in(&dir, path, b"x", 1_800_000_000, keep).unwrap().file_name().unwrap().to_string_lossy().to_string();
    // 単発コマンド（write など）の退避は、前と同じく .md
    assert!(name("一覧.base", false).starts_with("一覧.base.") && name("一覧.base", false).ends_with(".md"));
    assert!(name("a.md", false).starts_with("a.") && name("a.md", false).ends_with(".md"));
    // 同期フォルダの添付は、もとの拡張子
    assert!(name("画像/a.png", true).starts_with("a.") && name("画像/a.png", true).ends_with(".png"));
    assert!(name("a.md", true).ends_with(".md"));
    let _ = fs::remove_dir_all(dir);
}




// --- 常駐（daemon.rs の Runner）を、本物の周回とまねた Worker で回す ---

mod daemon_runs {
    use super::*;
    use crate::sync::alert::{Alert, AlertKind, Notifier};
    use crate::sync::config::SyncConfig;
    use crate::sync::daemon::{Job, Outcome, Runner};
    use crate::sync::status;
    use std::time::Instant;

    fn config(w: &World) -> SyncConfig {
        SyncConfig { id: ID.into(), path: w.folder.clone(), owner: "o".into(), repo: "r".into(), branch: "main".into(), obsidian: false, allow_public: false, interval: None }
    }
    fn dir(w: &World) -> StateDir {
        StateDir::open(w.root.join("state")).unwrap()
    }
    fn ctx(w: &World) -> crate::Result<Ctx> {
        Ok(Ctx { api: api_for(&w.url), repo: w.ctx.repo.clone(), folder: w.folder.clone(), dir: dir(w), id: ID.into(), obsidian: false, allow_public: false, progress: Default::default(), storable: crate::local_name::storable_here })
    }
    fn requests(w: &World) -> usize {
        w.mock.lock().unwrap().requests
    }
    fn status_json(w: &World) -> Value {
        serde_json::from_str(&fs::read_to_string(w.root.join("state").join(status::STATUS_FILE)).unwrap()).unwrap()
    }

    #[test]
    fn own_writes_do_not_send_conflicts_are_announced_and_clear_when_the_copy_is_deleted() {
        // 1件の削除が一括削除の守り（同期中の 10% 超）に掛からない数のノートを置く
        let mut remote: Vec<(String, String)> = many(20);
        remote.push(("a.md".into(), "one\ntwo\nthree\n".into()));
        let refs: Vec<(&str, &str)> = remote.iter().map(|(p, t)| (p.as_str(), t.as_str())).collect();
        let w = World::new(&refs, &[]);
        let alerts: Arc<Mutex<Vec<Alert>>> = Arc::default();
        let got = alerts.clone();
        let mut runner = Runner::new(Instant::now(), Duration::from_secs(60), Notifier::new(Box::new(move |a: &Alert| got.lock().unwrap().push(a.clone()))));
        let (c, d) = (config(&w), dir(&w));

        // 起動直後の全体の読み直しで取り込む
        assert_eq!(runner.run(Job::Full, Instant::now(), &c, &d, ctx(&w)), Outcome::Done);
        assert_eq!(w.read("a.md").as_deref(), Some("one\ntwo\nthree\n"));
        let s = status_json(&w);
        assert_eq!(s["daemon"], "running");
        assert_eq!(s["pending"], 0);
        assert!(s["lastPullAt"].is_u64() && s["conflicts"].as_array().unwrap().is_empty(), "{s}");

        // 取り込みで書いたことへの監視の知らせでは、通信しない
        let before = requests(&w);
        assert_eq!(runner.run(Job::Changes, Instant::now(), &c, &d, ctx(&w)), Outcome::Skipped);
        assert_eq!(requests(&w), before);

        // 手元の編集は送る
        w.write("a.md", "one\ntwo\nthree\nfour\n");
        assert_eq!(runner.run(Job::Changes, Instant::now(), &c, &d, ctx(&w)), Outcome::Done);
        assert_eq!(w.remote("a.md").as_deref(), Some("one\ntwo\nthree\nfour\n"));
        assert!(status_json(&w)["lastPushAt"].is_u64());

        // 同じ所を両方で変えると、食い違いの写しができて通知が出る
        w.set_remote("a.md", "ONE\ntwo\nthree\nfour\n");
        w.write("a.md", "uno\ntwo\nthree\nfour\n");
        assert_eq!(runner.run(Job::Changes, Instant::now(), &c, &d, ctx(&w)), Outcome::Done);
        let copy = w.local_files().into_iter().find(|p| conflict_original(p).is_some() || p.contains(".conflicted-")).expect("conflict copy");
        let s = status_json(&w);
        assert_eq!(s["conflicts"].as_array().unwrap().len(), 1, "{s}");
        assert_eq!(s["conflicts"][0]["note"], "a.md");
        let kinds: Vec<AlertKind> = alerts.lock().unwrap().iter().map(|a| a.kind).collect();
        assert_eq!(kinds, [AlertKind::Conflict]);

        // 元のノートを直して写しを消すと、一覧から消える（GitHub からも消える）
        w.write("a.md", "uno\ntwo\nthree\nfour\n");
        w.remove(&copy);
        assert_eq!(runner.run(Job::Changes, Instant::now(), &c, &d, ctx(&w)), Outcome::Done);
        assert!(status_json(&w)["conflicts"].as_array().unwrap().is_empty());
        assert!(!w.remote_paths().contains(&copy));
        assert_eq!(w.remote("a.md").as_deref(), Some("uno\ntwo\nthree\nfour\n"));
    }

    #[test]
    fn an_expired_login_is_recorded_as_the_stop_reason_and_announced_once() {
        let w = World::new(&[("a.md", "A\n")], &[]);
        let alerts: Arc<Mutex<Vec<Alert>>> = Arc::default();
        let got = alerts.clone();
        let mut runner = Runner::new(Instant::now(), Duration::from_secs(60), Notifier::new(Box::new(move |a: &Alert| got.lock().unwrap().push(a.clone()))));
        let (c, d) = (config(&w), dir(&w));
        let t0 = Instant::now();
        for i in 0..3 {
            let outcome = runner.run(Job::Pull, t0 + Duration::from_secs(i * 61), &c, &d, Err(crate::LOGIN_NEEDED.to_string()));
            assert_eq!(outcome, Outcome::Failed);
        }
        let s = status_json(&w);
        assert_eq!(s["stopReason"], "login");
        assert_eq!(s["lastError"], crate::LOGIN_NEEDED);
        assert_eq!(alerts.lock().unwrap().iter().filter(|a| a.kind == AlertKind::Login).count(), 1);
        // ログインし直すと止まっていた理由が消える
        assert_eq!(runner.run(Job::Pull, t0 + Duration::from_secs(200), &c, &d, ctx(&w)), Outcome::Done);
        assert!(status_json(&w)["stopReason"].is_null());
    }

    #[test]
    fn a_temporary_server_error_while_refreshing_the_login_is_not_announced_as_an_expired_login() {
        let w = World::new(&[("a.md", "A\n")], &[]);
        let alerts: Arc<Mutex<Vec<Alert>>> = Arc::default();
        let got = alerts.clone();
        let mut runner = Runner::new(Instant::now(), Duration::from_secs(60), Notifier::new(Box::new(move |a: &Alert| got.lock().unwrap().push(a.clone()))));
        let (c, d) = (config(&w), dir(&w));
        let t0 = Instant::now();
        // Worker の 503 と、Worker が GitHub に届かなかったとき（401 {"error":"refresh"}）
        for (i, (code, body)) in [(503, ""), (401, r#"{"error":"refresh"}"#), (502, "")].into_iter().enumerate() {
            let e = crate::refresh_failure(code, body);
            let outcome = runner.run(Job::Pull, t0 + Duration::from_secs(i as u64 * 61), &c, &d, Err(e.clone()));
            assert_eq!(outcome, Outcome::Failed);
            let s = status_json(&w);
            assert!(s["stopReason"].is_null(), "{s}");
            assert_eq!(s["lastError"], e.as_str());
        }
        assert!(alerts.lock().unwrap().iter().all(|a| a.kind != AlertKind::Login), "{:?}", alerts.lock().unwrap());
        // 次の周回で戻る
        assert_eq!(runner.run(Job::Pull, t0 + Duration::from_secs(300), &c, &d, ctx(&w)), Outcome::Done);
        assert!(status_json(&w)["lastError"].is_null());
    }

    #[test]
    fn the_five_minute_reread_finds_an_edit_that_kept_the_size_and_time() {
        let w = World::new(&[("a.md", "AAAA\n")], &[]);
        let mut runner = Runner::new(Instant::now(), Duration::from_secs(60), Notifier::new(Box::new(|_| {})));
        let (c, d) = (config(&w), dir(&w));
        let file = w.folder.join("a.md");
        let old = std::time::SystemTime::now() - Duration::from_secs(600);
        assert_eq!(runner.run(Job::Full, Instant::now(), &c, &d, ctx(&w)), Outcome::Done);
        // 時刻を古くしてから記録させる（新しすぎる時刻は近道に使わない）
        fs::File::options().write(true).open(&file).unwrap().set_modified(old).unwrap();
        assert_eq!(runner.run(Job::Full, Instant::now(), &c, &d, ctx(&w)), Outcome::Done);
        // 大きさも時刻も同じまま、中身だけ変える
        fs::write(&file, "BBBB\n").unwrap();
        fs::File::options().write(true).open(&file).unwrap().set_modified(old).unwrap();
        assert_eq!(runner.run(Job::Pull, Instant::now(), &c, &d, ctx(&w)), Outcome::Done);
        assert_eq!(w.remote("a.md").as_deref(), Some("AAAA\n"));
        assert_eq!(runner.run(Job::Full, Instant::now(), &c, &d, ctx(&w)), Outcome::Done);
        assert_eq!(w.remote("a.md").as_deref(), Some("BBBB\n"));
    }
}


/// Windows の決まりで動かす（Mac の cargo test でも、Windows では作れない名前の扱いを確かめる）
fn windows_world(remote: &[(&str, &str)], local: &[(&str, &str)]) -> World {
    let mut w = World::new(remote, local);
    w.ctx.storable = crate::local_name::windows_path_ok;
    w
}

const SPACE_DIR: &str = "プロンプト集/Codex委譲判断 /codexit スキル.md";
const TRIMMED: &str = "プロンプト集/Codex委譲判断/codexit スキル.md";

#[test]
fn a_folder_name_ending_in_a_space_is_placed_trimmed_and_edits_go_back_to_the_original_path() {
    let mut w = windows_world(&[(SPACE_DIR, "元\n"), ("a.md", "A\n"), ("b.md", "B\n")], &[]);
    let r = w.sync();
    assert_eq!(r.downloaded.len(), 3, "{r:?}");
    assert!(r.held.is_empty(), "{r:?}");
    assert_eq!(w.read(TRIMMED).as_deref(), Some("元\n"));
    assert!(w.local_files().iter().all(|p| p.split('/').all(|s| !s.ends_with(' '))), "{:?}", w.local_files());
    // 対応は状態に残る
    let state = w.ctx.dir.load().unwrap();
    assert_eq!(state.local_names.get(SPACE_DIR).map(String::as_str), Some(TRIMMED));
    assert!(fs::read_to_string(w.state_json()).unwrap().contains("local_names"));
    // 何も変えなければ、何もしない
    let r = w.sync();
    assert!(r.uploaded.is_empty() && r.downloaded.is_empty() && r.moved.is_empty() && r.deleted.is_empty(), "{r:?}");
    // 手元の編集は、GitHub の元のパスに送る（手元の名前のパスは作らない）
    w.write(TRIMMED, "手元で直した\n");
    let r = w.sync();
    assert_eq!(r.uploaded, [SPACE_DIR], "{r:?}");
    assert_eq!(w.remote(SPACE_DIR).as_deref(), Some("手元で直した\n"));
    assert_eq!(w.remote(TRIMMED), None);
    // GitHub の編集は、手元の名前に取り込む
    w.set_remote(SPACE_DIR, "GitHub で直した\n");
    let r = w.sync();
    assert_eq!(r.downloaded, [SPACE_DIR], "{r:?}");
    assert_eq!(w.read(TRIMMED).as_deref(), Some("GitHub で直した\n"));
    // 両方で直して食い違ったら、写しは手元の名前の隣と、GitHub の元のフォルダに置く。次の周回で増えも消えもしない
    w.write(TRIMMED, "手元\n");
    w.set_remote(SPACE_DIR, "GitHub\n");
    let r = w.sync();
    assert_eq!(r.conflicts.len(), 1, "{r:?}");
    let (note, copy, _) = &r.conflicts[0];
    assert_eq!(note, TRIMMED);
    assert!(copy.starts_with("プロンプト集/Codex委譲判断/codexit スキル.conflicted-"), "{copy}");
    assert_eq!(w.read(TRIMMED).as_deref(), Some("GitHub\n"));
    assert!(w.read(copy).is_some());
    let remote_copy = w.remote_paths().into_iter().find(|p| p.contains(".conflicted-")).unwrap();
    assert!(remote_copy.starts_with("プロンプト集/Codex委譲判断 /"), "{remote_copy}");
    let before = w.remote_paths();
    let r = w.sync();
    assert!(r.uploaded.is_empty() && r.deleted.is_empty() && r.conflicts.is_empty() && r.moved.is_empty(), "{r:?}");
    assert_eq!(w.remote_paths(), before);
    // 写しを消すと、GitHub の写しを消す
    w.remove(copy);
    let r = w.sync();
    assert_eq!(r.deleted, [remote_copy], "{r:?}");
    assert!(w.remote(SPACE_DIR).is_some());
}

#[test]
fn deleting_or_renaming_a_trimmed_file_touches_only_its_original_github_path() {
    let mut w = windows_world(&[(SPACE_DIR, "元\n"), ("x/one.md", "1\n"), ("a.md", "A\n"), ("b.md", "B\n")], &[]);
    w.sync();
    // GitHub に、手元の名前と同じパスがあとからできた。そちらは保留にして、手元のファイルの持ち主は変えない
    w.set_remote(TRIMMED, "同じ名前の別のノート\n");
    let r = w.sync();
    assert_eq!(r.held.iter().map(|h| (h.path.as_str(), h.kind.as_deref())).collect::<Vec<_>>(), [(TRIMMED, Some("taken"))], "{r:?}");
    assert!(r.held[0].reason.contains("GitHub で名前を変えると同期します"), "{r:?}");
    assert_eq!(w.read(TRIMMED).as_deref(), Some("元\n"));
    // 手元で消すと、GitHub の元のパスだけを消す
    w.remove(TRIMMED);
    let r = w.sync();
    assert_eq!(r.deleted, [SPACE_DIR], "{r:?}");
    assert_eq!(w.remote(SPACE_DIR), None);
    assert_eq!(w.remote(TRIMMED).as_deref(), Some("同じ名前の別のノート\n"));
    // 元のパスが消えたので、同じ名前のノートを取り込む（対応も外れる）
    let r = w.sync();
    assert_eq!(r.downloaded, [TRIMMED], "{r:?}");
    assert!(w.ctx.dir.load().unwrap().local_names.is_empty());

    // 名前の変更は、GitHub の元のパスからの移動になる
    let mut w = windows_world(&[("メモ. /a.md", "A\n"), ("b.md", "B\n"), ("c.md", "C\n")], &[]);
    w.sync();
    assert_eq!(w.read("メモ/a.md").as_deref(), Some("A\n"));
    fs::rename(w.folder.join("メモ/a.md"), w.folder.join("メモ/改名.md")).unwrap();
    let r = w.sync();
    assert_eq!(r.moved, [("メモ. /a.md".to_string(), "メモ/改名.md".to_string())], "{r:?}");
    assert!(r.deleted.is_empty() && r.uploaded.is_empty(), "{r:?}");
    assert_eq!(w.remote_paths(), ["b.md", "c.md", "メモ/改名.md"]);
    let r = w.sync();
    assert!(r.moved.is_empty() && r.uploaded.is_empty() && r.downloaded.is_empty() && r.deleted.is_empty(), "{r:?}");
    assert!(w.ctx.dir.load().unwrap().local_names.is_empty());
}

#[test]
fn github_deleting_the_original_trashes_the_trimmed_file() {
    let mut w = windows_world(&[(SPACE_DIR, "元\n"), ("a.md", "A\n"), ("b.md", "B\n")], &[]);
    w.sync();
    w.mock.lock().unwrap().files.remove(SPACE_DIR);
    w.mock.lock().unwrap().version += 1;
    let r = w.sync();
    assert_eq!(r.trashed, [SPACE_DIR], "{r:?}");
    assert_eq!(w.read(TRIMMED), None);
    assert!(w.root.join("state/trash").exists());
    w.sync();
    assert!(w.ctx.dir.load().unwrap().local_names.is_empty());
}

#[test]
fn trimmed_names_that_clash_and_other_unusable_names_are_held_with_a_reason() {
    let mut w = windows_world(&[("A /x.md", "1\n"), ("A/x.md", "2\n"), ("B. /y.md", "3\n"), ("B /y.md", "4\n"), ("what?.md", "5\n"), ("CON.md", "6\n"), ("ok.md", "7\n")], &[]);
    let r = w.sync();
    let mut held: Vec<(&str, Option<&str>)> = r.held.iter().map(|h| (h.path.as_str(), h.kind.as_deref())).collect();
    held.sort();
    assert_eq!(held, [("A /x.md", Some("taken")), ("B /y.md", Some("taken")), ("B. /y.md", Some("taken")), ("CON.md", Some("name")), ("what?.md", Some("name"))], "{r:?}");
    assert!(r.held.iter().all(|h| h.reason.ends_with("GitHub で名前を変えると同期します")), "{r:?}");
    assert!(r.held.iter().any(|h| h.reason.contains("「A/x.md」")), "{r:?}");
    assert_eq!(w.local_files(), ["A/x.md", "ok.md"]);
    assert_eq!(w.read("A/x.md").as_deref(), Some("2\n"));
    // 保留は状態に残り、status.json にも名前の保留として出る
    let state = w.ctx.dir.load().unwrap();
    assert_eq!(state.held.len(), 5);
    assert_eq!(super::status::held_names(&state.held).len(), 5);
    // 次の周回も、何も消さず、何も送らない
    let r = w.sync();
    assert!(r.uploaded.is_empty() && r.deleted.is_empty() && r.moved.is_empty() && r.trashed.is_empty(), "{r:?}");
    assert_eq!(w.mock.lock().unwrap().deletes, 0);
}

#[test]
fn an_old_state_file_without_local_names_still_loads() {
    let w = World::new(&[], &[]);
    fs::write(
        w.state_json(),
        r#"{"files":{"a.md":{"sha":"x"}},"etag":null,"remote":{},"held":[{"path":"Folder /a.md","reason":"Windows では作れない名前を含むので、そろえていません"}],"notices":[],"rules":3}"#,
    )
    .unwrap();
    let state = w.ctx.dir.load().unwrap();
    assert!(state.local_names.is_empty());
    assert_eq!(state.held[0].kind, None);
    assert_eq!(state.files["a.md"].sha, "x");
    // 対応がなければ書き出さない（前の版の CLI と同じ形のまま）
    w.ctx.dir.save(&state).unwrap();
    assert!(!fs::read_to_string(w.state_json()).unwrap().contains("local_names"));
}

/// Mac と Linux では、末尾に空白があるフォルダもそのままの名前で置く（これまでどおり）
#[cfg(not(windows))]
#[test]
fn on_mac_rules_names_are_kept_as_they_are() {
    let mut w = World::new(&[(SPACE_DIR, "元\n")], &[]);
    w.ctx.storable = |_| true;
    let r = w.sync();
    assert_eq!(r.downloaded, [SPACE_DIR], "{r:?}");
    assert_eq!(w.read(SPACE_DIR).as_deref(), Some("元\n"));
    assert!(w.ctx.dir.load().unwrap().local_names.is_empty());
}

#[test]
fn every_write_carries_the_obsidian_sync_provenance() {
    let mut w = World::new(&[("a.md", "A\n"), ("b.md", "B\n")], &[]);
    w.sync();
    w.write("a.md", "A2\n");
    w.remove("b.md");
    w.sync();
    let seen = w.mock.lock().unwrap().provenances.clone();
    assert!(seen.len() >= 2, "{seen:?}");
    assert!(seen.iter().all(|p| *p == json!({ "via": "obsidian-sync" })), "{seen:?}");
}
