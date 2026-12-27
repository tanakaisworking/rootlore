//! 実際の rootlore で search を動かし、順位・更新日・新しい版の知らせを確かめる。
//! ノートは一時 HOME の写しに置き（--no-pull）、更新日の問い合わせと配布情報は、手元で待つ偽の受け口が答える。
//! 外のネットワークには出ない。dirs が HOME から置き場所を決める unix だけで動かす。
#![cfg(unix)]

use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

const NOTICE: &str = "新しい版があります（9.9.9）。rootlore update で更新できます";

struct Fake {
    home: PathBuf,
    addr: String,
    manifest_hits: Arc<AtomicUsize>,
    graphql_hits: Arc<AtomicUsize>,
    stop: Arc<AtomicBool>,
}

fn respond(mut stream: TcpStream, status: &str, body: &str) {
    let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
}

fn read_request(stream: &mut TcpStream) -> (String, String) {
    stream.set_nonblocking(false).unwrap();
    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
    let mut data = vec![];
    let mut buf = [0u8; 4096];
    loop {
        let n = stream.read(&mut buf).unwrap_or(0);
        data.extend_from_slice(&buf[..n]);
        let text = String::from_utf8_lossy(&data).to_string();
        if let Some((head, body)) = text.split_once("\r\n\r\n") {
            let length = head.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok())).unwrap_or(0);
            if body.len() >= length || n == 0 {
                return (head.lines().next().unwrap_or("").to_string(), body.to_string());
            }
        } else if n == 0 {
            return (String::new(), String::new());
        }
    }
}

impl Fake {
    /// manifest_ok が false なら、配布情報は 500 を返す
    fn new(name: &str, manifest_ok: bool) -> Fake {
        Fake::with_extra_notes(name, manifest_ok, 0)
    }

    /// extra 件の「alpha」を含むノートを足す（日付の問い合わせの件数を確かめる）
    fn with_extra_notes(name: &str, manifest_ok: bool, extra: usize) -> Fake {
        let home = std::env::temp_dir().join(format!("rootlore-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        for config in [home.join("Library/Application Support/rootlore"), home.join(".config/rootlore")] {
            std::fs::create_dir_all(&config).unwrap();
            std::fs::write(config.join("session"), "test-session").unwrap();
        }
        // 取り込み済みの写し（--no-pull で読む）。更新日は、写しのファイルの日時ではなく GitHub の履歴から来る
        let mut notes: Vec<(String, String)> = vec![("a.md".into(), "# a\nalpha beta\n".into()), ("b.md".into(), "# b\nalpha\n".into()), ("c.md".into(), "# c\nBeta-ALPHA の話\n".into())];
        notes.extend((0..extra).map(|i| (format!("n{i}.md"), format!("# n{i}\nalpha\n"))));
        for cache in [home.join("Library/Caches/rootlore"), home.join(".cache/rootlore")] {
            let store = cache.join("me__notes__main");
            std::fs::create_dir_all(store.join("notes")).unwrap();
            let mut files = serde_json::Map::new();
            for (path, text) in notes {
                std::fs::write(store.join("notes").join(&path), text).unwrap();
                files.insert(path.clone(), serde_json::json!("0000000000000000000000000000000000000000"));
            }
            let state = serde_json::json!({ "repo": { "owner": "me", "repo": "notes", "branch": "main" }, "files": files, "synced_at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs() });
            std::fs::write(store.join("state.json"), state.to_string()).unwrap();
            std::fs::write(cache.join("current"), "me__notes__main").unwrap();
        }
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        let manifest_hits = Arc::new(AtomicUsize::new(0));
        let graphql_hits = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let (hits, graphql, stopped) = (manifest_hits.clone(), graphql_hits.clone(), stop.clone());
        std::thread::spawn(move || {
            let dates = [("a.md", "2026-01-01T00:00:00Z"), ("b.md", "2026-12-01T00:00:00Z"), ("c.md", "2026-06-01T00:00:00Z")];
            while !stopped.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let (line, body) = read_request(&mut stream);
                        if line.starts_with("GET /manifest.json") {
                            hits.fetch_add(1, Ordering::SeqCst);
                            if manifest_ok {
                                respond(stream, "200 OK", r#"{"version":"9.9.9","platforms":{}}"#);
                            } else {
                                respond(stream, "500 Internal Server Error", "{}");
                            }
                        } else if line.starts_with("POST /api/gh/graphql") {
                            graphql.fetch_add(1, Ordering::SeqCst);
                            let asked: serde_json::Value = serde_json::from_str(&body).unwrap();
                            let mut object = serde_json::Map::new();
                            for (i, path) in asked["paths"].as_array().unwrap().iter().enumerate() {
                                let date = dates.iter().find(|(p, _)| Some(*p) == path.as_str()).map(|(_, d)| *d).unwrap_or("2026-01-01T00:00:00Z");
                                object.insert(format!("h{i}"), serde_json::json!({ "nodes": [{ "committedDate": date }] }));
                            }
                            respond(stream, "200 OK", &serde_json::json!({ "data": { "repository": { "object": object } } }).to_string());
                        } else {
                            respond(stream, "404 Not Found", "{}");
                        }
                    }
                    Err(e) if e.kind() == ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(10)),
                    Err(_) => break,
                }
            }
        });
        Fake { home, addr, manifest_hits, graphql_hits, stop }
    }

    fn run(&self, args: &[&str], envs: &[(&str, &str)]) -> Output {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_rootlore"));
        cmd.args(args)
            .current_dir(&self.home)
            .env("HOME", &self.home)
            .env("XDG_CONFIG_HOME", self.home.join(".config"))
            .env("XDG_CACHE_HOME", self.home.join(".cache"))
            .env("ROOTLORE_URL", format!("http://{}", self.addr))
            .env("ROOTLORE_UPDATE_MANIFEST", format!("http://{}/manifest.json", self.addr))
            .env_remove("ROOTLORE_NO_UPDATE_CHECK")
            .env_remove("HTTPS_PROXY")
            .env_remove("https_proxy")
            .env_remove("HTTP_PROXY")
            .env_remove("http_proxy")
            .env_remove("NO_PROXY")
            .env_remove("no_proxy")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in envs {
            cmd.env(k, v);
        }
        cmd.output().unwrap()
    }

    fn hits(&self) -> usize {
        self.manifest_hits.load(Ordering::SeqCst)
    }

    fn date_requests(&self) -> usize {
        self.graphql_hits.load(Ordering::SeqCst)
    }
}

impl Drop for Fake {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

fn out(o: &Output) -> String {
    String::from_utf8_lossy(&o.stdout).to_string()
}
fn err(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).to_string()
}

#[test]
fn search_ranks_by_matched_words_and_shows_the_date_and_the_update_notice_once_a_day() {
    let fake = Fake::new("search-text", true);
    let first = fake.run(&["search", "alpha", "beta"], &[]);
    assert!(first.status.success(), "{}", err(&first));
    let text = out(&first);
    // 2語に当たった a と c が、1語だけの b より前
    let paths: Vec<&str> = text.lines().filter(|l| l.ends_with(".md")).collect();
    assert_eq!(paths.len(), 3, "{text}");
    assert_eq!(paths[2], "b.md");
    // 更新日は GitHub の履歴の日付
    assert!(text.contains("更新: 2026-12-01"), "{text}");
    assert!(err(&first).contains("3 件"));
    // 知らせは結果のあとの最後の1行
    assert_eq!(err(&first).lines().last().unwrap(), NOTICE, "{}", err(&first));
    assert_eq!(fake.hits(), 1);

    // 同じ日の2回目は、配布情報に問い合わせない（前回の確認の結果で知らせる）
    let second = fake.run(&["search", "alpha"], &[]);
    assert_eq!(err(&second).lines().last().unwrap(), NOTICE);
    assert_eq!(fake.hits(), 1);
}

#[test]
fn json_output_stays_clean_and_has_no_notice() {
    let fake = Fake::new("search-json", true);
    let o = fake.run(&["search", "alpha", "beta", "--json"], &[]);
    assert!(o.status.success(), "{}", err(&o));
    let json: serde_json::Value = serde_json::from_str(out(&o).trim()).expect("標準出力は JSON だけ");
    assert_eq!(json["total"], 3);
    assert_eq!(json["sort"], "relevance");
    assert!(json["results"][0]["updated"].is_string());
    assert!(json["results"][0]["matched"].is_number());
    assert!(!err(&o).contains("新しい版"), "{}", err(&o));
    assert_eq!(fake.hits(), 0);
}

#[test]
fn sort_new_orders_by_the_last_change_on_github() {
    let fake = Fake::new("search-new", true);
    let o = fake.run(&["search", "alpha", "beta", "--sort", "new", "--json", "--no-pull"], &[]);
    assert!(o.status.success(), "{}", err(&o));
    let json: serde_json::Value = serde_json::from_str(out(&o).trim()).unwrap();
    let paths: Vec<&str> = json["results"].as_array().unwrap().iter().map(|r| r["path"].as_str().unwrap()).collect();
    assert_eq!(paths, ["b.md", "c.md", "a.md"]);
    assert_eq!(json["sort"], "new");
    assert_eq!(json["results"][0]["updated"], "2026-12-01T00:00:00Z");
    assert_eq!(json["dated"], 3);

    let bad = fake.run(&["search", "alpha", "--sort", "oldest", "--no-pull"], &[]);
    assert!(!bad.status.success());
    let wrong = fake.run(&["read", "a.md", "--sort", "new", "--no-pull"], &[]);
    assert!(!wrong.status.success());
}

#[test]
fn a_failed_check_never_breaks_the_command() {
    let fake = Fake::new("search-fail", false);
    let o = fake.run(&["search", "alpha", "--no-pull"], &[]);
    assert!(o.status.success(), "{}", err(&o));
    assert!(!err(&o).contains("新しい版"), "{}", err(&o));
    // 失敗しても、その日はやり直さない
    fake.run(&["search", "alpha", "--no-pull"], &[]);
    assert_eq!(fake.hits(), 1);
}

#[test]
fn the_check_can_be_turned_off() {
    let fake = Fake::new("search-off", true);
    let o = fake.run(&["search", "alpha", "--no-pull"], &[("ROOTLORE_NO_UPDATE_CHECK", "1")]);
    assert!(o.status.success());
    assert!(!err(&o).contains("新しい版"));
    assert_eq!(fake.hits(), 0);
}

#[test]
fn no_pull_in_relevance_order_asks_github_for_nothing() {
    let fake = Fake::new("search-offline", true);
    let o = fake.run(&["search", "alpha", "beta", "--no-pull", "--limit", "3000"], &[("ROOTLORE_NO_UPDATE_CHECK", "1")]);
    assert!(o.status.success(), "{}", err(&o));
    assert!(!out(&o).contains("更新:"), "{}", out(&o));
    assert_eq!(fake.date_requests(), 0);
    // 聞いていないことは、聞いて 0 件だったこと（dated: 0）と区別できる
    let json = fake.run(&["search", "alpha", "--no-pull", "--json"], &[("ROOTLORE_NO_UPDATE_CHECK", "1")]);
    let json: serde_json::Value = serde_json::from_str(out(&json).trim()).unwrap();
    assert!(json["dated"].is_null());
}

#[test]
fn a_large_limit_does_not_ask_for_more_dates() {
    // 153 件に当たっても、問い合わせる日付は先頭の 100 件まで（束は 50 件ずつなので 2 回）
    let fake = Fake::with_extra_notes("search-limit", true, 150);
    let o = fake.run(&["search", "alpha", "--limit", "3000", "--json"], &[("ROOTLORE_NO_UPDATE_CHECK", "1")]);
    assert!(o.status.success(), "{}", err(&o));
    let json: serde_json::Value = serde_json::from_str(out(&o).trim()).unwrap();
    assert_eq!(json["total"], 153);
    assert_eq!(json["dated"], 100);
    assert_eq!(fake.date_requests(), 2);
}
