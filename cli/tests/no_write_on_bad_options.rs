//! 実際の rootlore を動かし、--help・-h・知らないオプション・--file の誤りで何も送らない（Vault に書かない）ことを確かめる。
//! ログイン済みに見せた一時 HOME と、ローカルで待つだけのポートを ROOTLORE_URL に使う。外のネットワークには出ない。
//! dirs が HOME から設定の場所を決める unix だけで動かす。
#![cfg(unix)]

use std::io::{ErrorKind, Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

struct Sandbox {
    home: PathBuf,
    listener: TcpListener,
}

impl Sandbox {
    fn new(name: &str) -> Sandbox {
        let home = std::env::temp_dir().join(format!("rootlore-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        // macOS と Linux の設定の置き場所の両方に、ログイン済みの印を置く
        for config in [home.join("Library/Application Support/rootlore"), home.join(".config/rootlore")] {
            std::fs::create_dir_all(&config).unwrap();
            std::fs::write(config.join("session"), "test-session").unwrap();
        }
        std::fs::write(home.join("本文.md"), "本文\n").unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        Sandbox { home, listener }
    }

    fn command(&self, args: &[&str], stdin: Stdio) -> Command {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_rootlore"));
        cmd.args(args)
            .current_dir(&self.home)
            .env("HOME", &self.home)
            .env("XDG_CONFIG_HOME", self.home.join(".config"))
            .env("XDG_CACHE_HOME", self.home.join(".cache"))
            .env("ROOTLORE_URL", format!("http://{}", self.listener.local_addr().unwrap()))
            .env_remove("HTTPS_PROXY")
            .env_remove("https_proxy")
            .env_remove("HTTP_PROXY")
            .env_remove("http_proxy")
            .env_remove("NO_PROXY")
            .env_remove("no_proxy")
            .stdin(stdin)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        cmd
    }

    fn run(&self, args: &[&str]) -> Output {
        self.command(args, Stdio::null()).output().unwrap()
    }

    /// rootlore からの接続を待つ。来たら、届いた最初の行を返す
    fn wait_for_request(&self, wait: Duration) -> Option<String> {
        let until = Instant::now() + wait;
        while Instant::now() < until {
            match self.listener.accept() {
                Ok((mut stream, _)) => {
                    stream.set_nonblocking(false).unwrap();
                    stream.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
                    let mut buf = [0u8; 512];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    return Some(String::from_utf8_lossy(&buf[..n]).lines().next().unwrap_or("").to_string());
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(20)),
                Err(e) => panic!("{e}"),
            }
        }
        None
    }

    fn assert_nothing_sent(&self, args: &[&str]) {
        assert!(self.wait_for_request(Duration::from_millis(50)).is_none(), "{args:?} sent a request");
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

fn no_note_files(home: &Path) {
    for name in ["--help.md", "-h.md", "--file.md", "--xxx.md"] {
        assert!(!home.join(name).exists(), "{name}");
    }
}

#[test]
fn help_on_write_and_append_prints_usage_and_sends_nothing() {
    let sb = Sandbox::new("help");
    for args in [
        &["append", "--help"][..],
        &["append", "-h"],
        &["write", "--help"],
        &["write", "-h"],
        &["append", "日記/メモ.md", "--help"],
        &["write", "日記/メモ.md", "--base", "new", "-h"],
    ] {
        let out = sb.run(args);
        assert!(out.status.success(), "{args:?}: {}", text(&out.stderr));
        assert!(text(&out.stdout).contains("使い方:"), "{args:?}");
        sb.assert_nothing_sent(args);
    }
    no_note_files(&sb.home);
}

#[test]
fn unknown_options_stop_with_guidance_and_send_nothing() {
    let sb = Sandbox::new("unknown");
    for args in [
        &["append", "--xxx"][..],
        &["append", "日記/メモ.md", "--force"],
        &["write", "--hlep", "日記/メモ.md"],
        &["read", "日記/メモ.md", "--nope"],
        &["search", "-q", "x"],
        &["--hlep"],
        &["login", "--hlep"],
    ] {
        let out = sb.run(args);
        assert!(!out.status.success(), "{args:?}");
        let err = text(&out.stderr);
        assert!(err.contains("使い方は rootlore --help"), "{args:?}: {err}");
        sb.assert_nothing_sent(args);
    }
    let err = text(&sb.run(&["append", "日記/メモ.md", "--xxx"]).stderr);
    assert!(err.contains("知らないオプションです: --xxx") && err.contains("--file F") && err.contains("--base SHA"), "{err}");
    no_note_files(&sb.home);
}

#[test]
fn file_mistakes_stop_before_sending() {
    let sb = Sandbox::new("file");
    // ファイルがない
    let out = sb.run(&["append", "日記/メモ.md", "--file", "ない.md"]);
    assert!(!out.status.success() && text(&out.stderr).contains("読めません"), "{}", text(&out.stderr));
    sb.assert_nothing_sent(&["--file ない.md"]);
    // write と append のほかのコマンド
    let out = sb.run(&["read", "日記/メモ.md", "--file", "本文.md"]);
    assert!(!out.status.success() && text(&out.stderr).contains("write と append だけ"), "{}", text(&out.stderr));
    sb.assert_nothing_sent(&["read --file"]);
    // 標準入力にも本文がある
    for name in ["append", "write"] {
        let mut child: Child = sb.command(&[name, "日記/メモ.md", "--file", "本文.md"], Stdio::piped()).spawn().unwrap();
        child.stdin.take().unwrap().write_all("標準入力の本文\n".as_bytes()).unwrap();
        let out = child.wait_with_output().unwrap();
        assert!(!out.status.success() && text(&out.stderr).contains("両方"), "{name}: {}", text(&out.stderr));
        sb.assert_nothing_sent(&[name, "--file", "with stdin"]);
    }
}

#[test]
fn a_body_from_a_file_goes_on_to_the_server() {
    // 対照: 正しい --file は送る段まで進む（上のテストの「送らない」が、送れない仕組みのせいではないことを確かめる）
    let sb = Sandbox::new("send");
    let mut child = sb.command(&["append", "日記/メモ.md", "--file", "本文.md"], Stdio::null()).spawn().unwrap();
    let request = sb.wait_for_request(Duration::from_secs(10));
    let _ = child.kill();
    let _ = child.wait();
    let request = request.expect("no request was sent");
    assert!(request.starts_with("GET /") || request.starts_with("POST /"), "{request}");
}
