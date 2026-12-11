// 結合テスト。Worker の中継（/.config、ETag 付きの一覧、GraphQL の本文、blob、commit の版の確認と 409）を
// 手元の小さな HTTP サーバーでまねて、本物の周回（走査・計画・実行・状態の保存）を通す。

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine;
use serde_json::{json, Value};

use super::apply::{Ctx, Report};
use super::state::StateDir;
use super::{cycle, plan::Action};
use crate::{conflict_original, git_blob_sha, random_hex, Api, Repo};

#[derive(Default)]
struct Mock {
    files: BTreeMap<String, Vec<u8>>,
    blobs: HashMap<String, Vec<u8>>,
    version: u64,
    commits: usize,
    /// コミットはするが、返事を 502 にする（返事を受け取れなかった、をまねる）
    lose_reply: bool,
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
    let json_headers = [("Content-Type", "application/json")];
    if url == "/.config" {
        let v = json!({ "githubRepo": { "owner": "o", "repo": "r", "branch": "main" } });
        return respond(req, 200, v.to_string().into_bytes(), &json_headers);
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
        let files = v["files"].as_array().unwrap();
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
        let ctx = Ctx { api: api_for(&url), repo: Repo { owner: "o".into(), repo: "r".into(), branch: "main".into() }, folder: folder.clone(), dir };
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
        let file = self.folder.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }
    fn read(&self, path: &str) -> Option<String> {
        fs::read_to_string(self.folder.join(path)).ok()
    }
    fn remote(&self, path: &str) -> Option<String> {
        self.mock.lock().unwrap().files.get(path).map(|d| String::from_utf8(d.clone()).unwrap())
    }
    fn set_remote(&self, path: &str, text: &str) {
        self.mock.lock().unwrap().put(path, text.as_bytes());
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
fn local_deletions_are_held_and_not_sent() {
    let mut w = World::new(&[("a.md", "A\n"), ("b.md", "B\n")], &[]);
    w.sync();
    fs::remove_file(w.folder.join("a.md")).unwrap();
    let r = w.sync();
    assert_eq!(r.held.len(), 1);
    assert_eq!(r.held[0].path, "a.md");
    assert_eq!(w.remote("a.md").as_deref(), Some("A\n"));
    assert_eq!(w.commits(), 0);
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
    let local = super::scan::scan(&w.folder, &BTreeMap::new()).unwrap();
    let remote = match super::remote::tree(&mut w.ctx.api, &w.ctx.repo, None).unwrap() {
        super::remote::Tree::Changed { files, .. } => files,
        super::remote::Tree::Same => panic!(),
    };
    let actions = super::plan::plan(&BTreeMap::new(), &super::apply::local_shas(&local), &remote);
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
