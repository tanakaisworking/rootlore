#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

// Rootlore のデスクトップ版: 公開中の Rootlore を窓で開く。
// ログインは、ふだんのブラウザで行い（そこで GitHub にログイン済みなら操作はほぼ要らない）、
// 使い捨ての番号を rootlore:// のリンクでアプリに戻して、アプリの中のログイン状態にする（worker/auth.ts の /.auth/desktop）。
// 番号だけ漏れても使えないよう、PKCE（verifier と challenge）を添える
#[cfg(target_os = "macos")]
mod cli_link;
mod cli_path;
mod direct_write;
mod error_report;
mod guard;
mod local;
mod mcp;
mod mcp_config;
mod menu;
mod obsidian_sync;
mod page_link;
mod provenance;
#[cfg(windows)]
mod startup_gate;
mod store;
mod update;

use std::io::Write;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_opener::OpenerExt;

const BASE: &str = "https://rootlore.app";
/// 同梱した画面を配る、手元のサーバー
const LOCAL_ORIGIN: &str = "http://127.0.0.1:37420";
const HOST: &str = "rootlore.app";
/** ログイン画面へ移る動きが続いても、ブラウザを開くのはこの間に1回だけ */
const REOPEN_AFTER: Duration = Duration::from_secs(120);

/// ブラウザで始めたログイン（合言葉 state、PKCE の verifier、始めた時刻）。戻ってきたリンクの state が同じときだけ受け付ける
#[derive(Default)]
struct PendingLogin(Mutex<Option<LoginAttempt>>);

enum LoginAttempt {
    Waiting {
        state: String,
        verifier: String,
        started: Instant,
    },
    Redeeming,
}

impl PendingLogin {
    fn claim(&self, url: &Url) -> Option<(String, String)> {
        if url.scheme() != "rootlore"
            || url.host_str() != Some("auth")
            || !matches!(url.path(), "" | "/")
            || !url.username().is_empty()
            || url.password().is_some()
            || url.port().is_some()
            || url.fragment().is_some()
        {
            return None;
        }

        let (mut code, mut state) = (None, None);
        for (key, value) in url.query_pairs() {
            match key.as_ref() {
                "code" if code.is_none() => code = Some(value),
                "state" if state.is_none() => state = Some(value),
                _ => return None,
            }
        }
        let (code, state) = (code?, state?);
        // Match the Worker contract before consuming the pending verifier.
        if !(16..=64).contains(&code.len()) || !code.bytes().all(|c| c.is_ascii_alphanumeric()) {
            return None;
        }
        let mut attempt = crate::guard::lock(&self.0);
        if !matches!(attempt.as_ref(), Some(LoginAttempt::Waiting { state: expected, .. }) if expected == state.as_ref()) {
            return None;
        }
        let Some(LoginAttempt::Waiting { verifier, .. }) = attempt.replace(LoginAttempt::Redeeming) else {
            return None;
        };
        Some((code.into_owned(), verifier))
    }
}

/// 拒否したリンクの案内は、同時に1枚だけ。窓に付けたネイティブダイアログを閉じるまで次の案内を出さない
#[derive(Default)]
struct PageLinkDialog(Mutex<bool>);

impl PageLinkDialog {
    fn begin(&self) -> bool {
        let mut showing = crate::guard::lock(&self.0);
        if *showing {
            return false;
        }
        *showing = true;
        true
    }

    fn end(&self) {
        *crate::guard::lock(&self.0) = false;
    }
}

/// ふだんのブラウザで開いてよい外部リンクか。http と https だけ（file:・javascript:・rootlore: などは開かない）
fn opens_in_browser(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
}

/// 窓の中に残す場所の host。手元の画面（local.rs）と、うちのサイト。EXTERNAL_LINKS がこれ以外の http(s) をブラウザへ渡す
const STAY_HOSTS: [&str; 3] = ["127.0.0.1", "localhost", HOST];

/// 窓に差し込むスクリプト。target の無い外部リンク（https://github.com/…）のクリックを、窓の中で開く代わりに
/// window.open（→ Rust の on_new_window が http/https だけをブラウザへ渡す）に置き換える。
/// クリックだけを扱うので、iframe の読み込みなど、利用者が押していない遷移には触れない（主画面だけで動く）。
/// 権限を要る処理は呼ばない
fn external_links_script() -> String {
    let stay = serde_json::to_string(&STAY_HOSTS).unwrap();
    r#"
(() => {
  if (window.top !== window) return;
  const stay = new Set(__STAY__);
  window.addEventListener("click", (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.composedPath().find((n) => n instanceof Node && n.nodeName.toUpperCase() === "A");
    if (!a || !a.href || a.hasAttribute("download")) return;
    // target="_blank" は WebKit が新しい窓の要求として Rust（on_new_window）へ渡す
    if (a.target && a.target !== "_self") return;
    let url;
    try { url = new URL(a.href); } catch { return; }
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    if (stay.has(url.hostname)) return;
    e.preventDefault();
    window.open(url.href, "_blank");
  });
})();
"#
    .replace("__STAY__", &stay)
}

/// 手元の画面を配るサーバー（local.rs）のホスト。ログインの判定（on_navigation）と窓に残す判定が同じ述語を使う。
/// capabilities/remote.json の remote.urls（127.0.0.1:37420 と rootlore.app）と対になる
fn is_local_host(url: &Url) -> bool {
    matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"))
}

/// 外部リンクをふだんのブラウザで開く。開けなくても窓は止めない
fn open_in_browser(app: &tauri::AppHandle, url: &Url) {
    if !opens_in_browser(url) {
        // 開かないものも、あとで切り分けられるよう、スキームだけ残す（URL は書かない）
        log(&serde_json::json!({ "stage": "open-external-skipped", "scheme": url.scheme() }).to_string());
        return;
    }
    // 記録には、問い合わせの部分（?以降）を含めない
    let shown = format!("{}://{}{}", url.scheme(), url.host_str().unwrap_or(""), url.path());
    match app.opener().open_url(url.as_str(), None::<&str>) {
        Ok(()) => log(&serde_json::json!({ "stage": "open-external", "url": shown }).to_string()),
        Err(e) => log(&format!("open-external-failed {e}")),
    }
}

/// 窓に差し込むスクリプト。Service Worker が動くかを確かめて report で知らせる（試作の確認用）
const PROBE: &str = r#"
(() => {
  if (window.top !== window) return;
  const send = (stage, data) => {
    const msg = JSON.stringify({ stage, href: location.href, at: new Date().toISOString(), ...data });
    const invoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
    if (invoke) invoke("report", { msg }).catch((e) => console.error("report failed", e));
  };
  send("start", { hasServiceWorker: "serviceWorker" in navigator, secureContext: window.isSecureContext });
  // 画面が真っ白になったときに原因を追えるよう、ページの例外を残す
  // 同じ例外が繰り返し出てもログが膨らまないよう、記録は 20 件まで
  let errorsLeft = 20;
  const sendError = (stage, data) => { if (errorsLeft-- > 0) send(stage, data); };
  window.addEventListener("error", (e) => sendError("page-error", { message: String(e.message || e.error), source: e.filename, line: e.lineno, col: e.colno, stack: e.error && e.error.stack ? String(e.error.stack).slice(0, 2000) : null }));
  window.addEventListener("unhandledrejection", (e) => sendError("page-rejection", { reason: String(e.reason && (e.reason.stack || e.reason)).slice(0, 2000) }));
  window.addEventListener("load", () => {
    setTimeout(async () => {
      const out = { controlled: !!(navigator.serviceWorker && navigator.serviceWorker.controller) };
      try {
        if (navigator.serviceWorker) {
          const regs = await navigator.serviceWorker.getRegistrations();
          out.registrations = regs.map((r) => ({ scope: r.scope, state: (r.active || r.installing || r.waiting || {}).state }));
        }
      } catch (e) {
        out.error = String(e);
      }
      out.title = document.title;
      out.notes = document.querySelectorAll(".sb-nav-row").length;
      send("after-load", out);
    }, 8000);
    // 同期の様子を15秒ごとに知らせる（Safari 系の窓で Service Worker が止められていないかを見る）
    setInterval(async () => {
      const c = globalThis.client;
      if (!c) return send("sync", { client: false });
      let listed = null;
      try { listed = (await c.space.spacePrimitives.fetchFileList()).length; } catch (e) { listed = "error:" + e; }
      // Safari 系の窓では、Service Worker の裏の同期が途中で打ち切られる。全体の同期が終わっておらず、
      // 30秒進んでいなければ、ページから同期を頼み直す（止まっていれば、これで起こされる）
      const stalled = !c.fullSyncCompleted && c.lastSyncProgressAt && Date.now() - c.lastSyncProgressAt > 30000;
      if (stalled) {
        c.lastSyncProgressAt = Date.now();
        c.postServiceWorkerMessage({ type: "perform-space-sync" }).catch(() => {});
      }
      send("sync", {
        kicked: !!stalled,
        fullSyncCompleted: !!c.fullSyncCompleted,
        syncedPaths: c.syncedPaths ? c.syncedPaths.size : null,
        sinceProgressSec: c.lastSyncProgressAt ? Math.round((Date.now() - c.lastSyncProgressAt) / 1000) : null,
        controlled: !!(navigator.serviceWorker && navigator.serviceWorker.controller),
        listed,
        visible: document.visibilityState,
      });
    }, 15000);
  });
})();
"#;

#[cfg(windows)]
static LOG_PATH: std::sync::OnceLock<std::path::PathBuf> = std::sync::OnceLock::new();

#[cfg(windows)]
fn init_log(app: &tauri::AppHandle) {
    match app.path().app_log_dir().and_then(|dir| {
        std::fs::create_dir_all(&dir)?;
        Ok(dir)
    }) {
        Ok(dir) => { let _ = LOG_PATH.set(dir.join("rootlore-desktop.log")); }
        Err(error) => eprintln!("log-directory-error: {error}"),
    }
}

pub(crate) fn log(msg: &str) {
    // テストは、使っているアプリのログ（~/Library/Logs）に書かない
    if cfg!(test) {
        return;
    }
    #[cfg(windows)]
    let Some(path) = LOG_PATH.get() else { return };
    #[cfg(not(windows))]
    let Some(home) = std::env::var_os("HOME") else { return };
    #[cfg(not(windows))]
    let path = std::path::PathBuf::from(home).join("Library/Logs/rootlore-desktop.log");
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{}", msg);
    }
}

#[tauri::command]
fn report(msg: String) {
    guard::run("report", || log(&msg));
}

/// 同梱した CLI を ~/.local/bin/rootlore に張る（cli_link.rs）。失敗してもアプリは止めない
#[cfg(target_os = "macos")]
fn link_cli() {
    let (Some(cli), Some(home)) = (cli_link::bundled_cli(), std::env::var_os("HOME")) else {
        return;
    };
    let bin = std::path::PathBuf::from(home).join(".local/bin");
    match cli_link::provision(&cli, &bin) {
        Ok(cli_link::Outcome::Kept) => {}
        Ok(outcome) => log(&format!("cli-link {outcome:?} {}", bin.join("rootlore").display())),
        Err(e) => log(&format!("cli-link-failed {e}")),
    }
}

/// 同梱した CLI を PATH の rootlore にする（cli_path.rs）。インストールした場所（uninstall.exe がある）から
/// 起動したときだけ。cargo run では PATH を変えない。失敗してもアプリは止めない。
/// 写し直した（アプリが更新された）ときは、自動起動の常駐を新しい版で起こし直す（obsidian_sync::restart_after_update）
#[cfg(windows)]
fn put_cli_on_path(app: &tauri::AppHandle) {
    let Some(dir) = std::env::current_exe().ok().and_then(|exe| exe.parent().map(std::path::Path::to_path_buf)) else {
        return;
    };
    let cli = dir.join("rootlore-cli.exe");
    if !cli.is_file() || !dir.join("uninstall.exe").is_file() {
        return;
    }
    let bin = dir.join(cli_path::BIN_DIR);
    match cli_path::refresh_copy(&cli, &bin) {
        Ok(cli_path::Copied::Kept) => {}
        Ok(cli_path::Copied::Copied) => {
            log(&format!("cli-path copied {}", bin.join("rootlore.exe").display()));
            obsidian_sync::restart_after_update(app, bin.join("rootlore.exe"));
        }
        Err(e) => return log(&format!("cli-path-copy-failed {e}")),
    }
    match cli_path::add_to_user_path(&bin) {
        Ok(true) => log(&format!("cli-path added {}", bin.display())),
        Ok(false) => {}
        Err(e) => log(&format!("cli-path-failed {e}")),
    }
}

fn random_state() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// ふだんのブラウザで「アプリでログイン」を開く
fn start_browser_login(app: &tauri::AppHandle) {
    let pending = app.state::<PendingLogin>();
    let mut attempt = crate::guard::lock(&pending.0);
    match attempt.as_ref() {
        Some(LoginAttempt::Redeeming) => return,
        Some(LoginAttempt::Waiting { started, .. }) if started.elapsed() < REOPEN_AFTER => return,
        _ => {}
    }
    let state = random_state();
    let verifier = random_state() + &random_state();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let url = format!("{BASE}/.auth/desktop?state={state}&challenge={challenge}");
    *attempt = Some(LoginAttempt::Waiting { state: state.clone(), verifier, started: Instant::now() });
    drop(attempt);

    log(r#"{"stage":"browser-login"}"#);
    let opened = match app.opener().open_url(url, None::<&str>) {
        Ok(()) => true,
        Err(e) => {
            log(&format!(r#"{{"stage":"browser-login-error","error":{:?}}}"#, e.to_string()));
            false
        }
    };
    // 表示はナビゲーションのコールバックを抜けてから。先に認証が進んでいたら表示しない。
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let ui = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            let pending = ui.state::<PendingLogin>();
            let mut attempt = crate::guard::lock(&pending.0);
            if !matches!(
                attempt.as_ref(),
                Some(LoginAttempt::Waiting { state: expected, .. }) if *expected == state
            ) {
                return;
            }
            if opened {
                drop(attempt);
                show_status(
                    &ui,
                    ("ブラウザでログインしてください。", "ログインが済むと、このアプリに戻ります。"),
                    ("Sign in in your browser.", "When you finish, you'll come back to this app."),
                    false,
                );
            } else {
                *attempt = None;
                drop(attempt);
                show_login_failed(&ui);
            }
        });
    });
}

/// 窓に、いまの状態を1枚の案内で出す（ログインの途中など、画面がまだ無いとき）。言語はメニューと同じ
fn show_status(app: &tauri::AppHandle, ja: (&str, &str), en: (&str, &str), busy: bool) {
    let Some(w) = app.get_webview_window("main") else { return };
    let (title, note) = if menu::language(app) == "ja" { ja } else { en };
    // 待っている間は、止まっていないと分かるように回る印を出す
    let spinner = if busy {
        "<span style=\"display:inline-block;width:18px;height:18px;margin-bottom:16px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:vw-spin .8s linear infinite\"></span><style>@keyframes vw-spin{to{transform:rotate(360deg)}}@media (prefers-reduced-motion:reduce){span{animation:none!important}}</style>"
    } else {
        ""
    };
    let html = format!(
        "<div role=\"status\" style=\"font:16px -apple-system,sans-serif;padding:48px;text-align:center;color:#777\">{spinner}<p>{}</p><p style=\"font-size:13px\">{}</p></div>",
        html_text(title),
        html_text(note)
    );
    let _ = w.eval(&format!(
        "document.title='Rootlore';document.body.innerHTML={};",
        serde_json::to_string(&html).unwrap_or_default()
    ));
}

fn html_text(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn focus_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn dispatch_deep_link(app: &tauri::AppHandle, url: Url) {
    let parsed = page_link::parse(&url);
    if parsed != page_link::Parsed::Other {
        guard::run("page-link", || open_page_link(app, parsed));
        return;
    }
    if url.scheme() != "rootlore" || url.host_str() != Some("auth") || app.get_webview_window("main").is_none() {
        return;
    }
    let pending = app.state::<PendingLogin>();
    let Some((code, verifier)) = pending.claim(&url) else {
        log(r#"{"stage":"deep-link-rejected"}"#);
        return;
    };

    log(r#"{"stage":"deep-link-ok"}"#);
    guard::run("deep-link-status", || {
        focus_main_window(app);
        show_status(
            app,
            ("ログインしています…", "ノートを開く準備をしています。"),
            ("Signing in…", "Getting your notes ready."),
            true,
        );
    });
    // Redeem outside the event loop. Keep the attempt claimed until the state and window are updated.
    let app = app.clone();
    guard::spawn("deep-link", move || {
        if guard::run("deep-link-login", || redeem_login(&app, &code, &verifier)) != Some(true) {
            guard::run("deep-link-login-failed", || show_login_failed(&app));
        }
        *crate::guard::lock(&app.state::<PendingLogin>().0) = None;
    });
}

/// Exchange the one-time code for a session in Rust. The local webview never gets the cookie.
fn redeem_login(app: &tauri::AppHandle, code: &str, verifier: &str) -> bool {
    let Some(state_handle) = app.try_state::<std::sync::Arc<local::AppState>>() else { return false };
    // 番号と verifier を、うちのサーバーに送ってログイン状態（Cookie）を受け取る
    let body = serde_json::json!({ "code": code, "verifier": verifier }).to_string();
    let agent = ureq::AgentBuilder::new()
        .timeout_connect(std::time::Duration::from_secs(10))
        .timeout(std::time::Duration::from_secs(30))
        .build();
    let result = agent
        .post(&format!("{BASE}/.auth/desktop/redeem"))
        .set("Content-Type", "application/json")
        .send_string(&body);
    let cookie = match result {
        Ok(response) => {
            let raw = response_cookie(&response);
            let login = response
                .into_json::<serde_json::Value>()
                .ok()
                .and_then(|v| v.get("login").and_then(|l| l.as_str()).map(str::to_string));
            match (login, raw) {
                (Some(login), Some(cookie)) => {
                    log(&format!(r#"{{"stage":"desktop-login","login":{}}}"#, serde_json::to_string(&login).unwrap()));
                    Some(cookie)
                }
                _ => None,
            }
        }
        Err(e) => {
            log(&format!(r#"{{"stage":"desktop-login-error","error":{}}}"#, serde_json::to_string(&e.to_string()).unwrap()));
            None
        }
    };

    let Some(cookie) = cookie else { return false };
    *crate::guard::lock(&state_handle.cookie) = Some(cookie.clone());
    // 開き直しても、アプリを更新しても、つなぎ直さなくて済むように残す
    if let Err(e) = store::write_session(&cookie) {
        log(&serde_json::json!({ "stage": "session-save-error", "error": e }).to_string());
    }
    *crate::guard::lock(&state_handle.mode) = store::Mode::App;
    // 繋ぎ先は、うちのサーバーの設定から受け取る（リポジトリとブランチ）
    if let Some((owner, name, branch)) = server_repo(&agent, &cookie) {
        *crate::guard::lock(&state_handle.repo) = Some((owner.clone(), name.clone(), branch.clone()));
        let dir = app.path().app_data_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
        let _ = store::save(
            &dir,
            &store::Connection { mode: store::Mode::App, repo: format!("{owner}/{name}"), branch },
        );
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.navigate(format!("{LOCAL_ORIGIN}/v/").parse().unwrap());
    }
    true
}

/// rootlore://open?repo=…&page=… でノートを開く（リンクの形と検証は page_link.rs）。
/// するのは、窓を前に出して、同梱した画面のそのノートへ移ることだけ。リンクの中身で読み書きやコマンドは動かさない。
/// 接続中のリポジトリと違うリンクは、同じ名前の別のノートを開かないように、開かずに知らせる
fn open_page_link(app: &tauri::AppHandle, parsed: page_link::Parsed) {
    let Some(window) = app.get_webview_window("main") else {
        log(r#"{"stage":"page-link-no-window"}"#);
        return;
    };
    #[cfg(windows)]
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    let connected = app
        .try_state::<std::sync::Arc<local::AppState>>()
        .and_then(|state| crate::guard::lock(&state.repo).as_ref().map(|(owner, name, _)| format!("{owner}/{name}")));
    let (ja, en) = match parsed {
        page_link::Parsed::Page(link) if page_link::same_repo(&link, connected.as_deref()) => {
            match window.navigate(page_link::local_url(LOCAL_ORIGIN, &link)) {
                Ok(()) => log(r#"{"stage":"page-link-open"}"#),
                Err(e) => log(&serde_json::json!({ "stage": "page-link-open-error", "error": e.to_string() }).to_string()),
            }
            return;
        }
        page_link::Parsed::Page(link) => {
            log(if link.repo.is_some() { r#"{"stage":"page-link-other-repository"}"# } else { r#"{"stage":"page-link-not-connected"}"# });
            match link.repo {
                Some(repo) => (
                    format!("このリンクは {repo} のノートです。このアプリはそのリポジトリにつながっていないため、開きませんでした。アカウントのページでつないでから、もう一度リンクを開いてください。"),
                    format!("This link points to a note in {repo}. This app is not connected to that repository, so the note was not opened. Connect to it on the Account page, then open the link again."),
                ),
                None => (
                    "このアプリはまだリポジトリにつながっていないため、ノートを開けませんでした。アカウントのページでつないでから、もう一度リンクを開いてください。".to_string(),
                    "This app is not connected to a repository yet, so the note was not opened. Connect to one on the Account page, then open the link again.".to_string(),
                ),
            }
        }
        _ => {
            log(r#"{"stage":"page-link-rejected"}"#);
            (
                "このリンクは開けませんでした。Rootlore で開けるノートを指していません。".to_string(),
                "This link could not be opened. It does not point to a note that Rootlore can open.".to_string(),
            )
        }
    };
    // 窓に付けたシートで出す。親の窓が取れないと、ダイアログは macOS の UserNotificationCenter（別のプロセス）に落ち、
    // アプリを終了しても画面に残り、リンクを開くたびに積み重なる。だから親が取れないときは出さずにログだけ残す。
    // リンクの受け取り（on_open_url）の中では窓の情報が取れないことがあるので、イベントループの次の順番で出す
    let Some(dialog) = app.try_state::<PageLinkDialog>() else { return };
    if !dialog.begin() {
        log(r#"{"stage":"page-link-dialog-suppressed"}"#);
        return;
    }
    let handle = app.clone();
    let message = if menu::language(app) == "ja" { ja } else { en };
    let queued = app.run_on_main_thread(move || {
        #[cfg(target_os = "macos")]
        let has_parent = window.ns_window().is_ok();
        #[cfg(windows)]
        let has_parent = window.hwnd().is_ok();
        #[cfg(not(any(target_os = "macos", windows)))]
        let has_parent = true;
        if !has_parent {
            log(r#"{"stage":"page-link-dialog-no-parent"}"#);
            handle.state::<PageLinkDialog>().end();
            return;
        }
        let done = handle.clone();
        handle
            .dialog()
            .message(message)
            .title("Rootlore")
            .buttons(MessageDialogButtons::Ok)
            .parent(&window)
            .show(move |_| done.state::<PageLinkDialog>().end());
    });
    if queued.is_err() {
        app.state::<PageLinkDialog>().end();
    }
}

/// 応答の Set-Cookie から、セッションの Cookie を取り出す（名前と値だけ）
pub(crate) fn response_cookie(response: &ureq::Response) -> Option<String> {
    for header in response.all("Set-Cookie") {
        let pair = header.split(';').next()?.trim();
        if pair.starts_with("vw_session=") {
            return Some(pair.to_string());
        }
    }
    None
}

/// うちのサーバー（/.config）から、繋ぐリポジトリを受け取る
fn server_repo(agent: &ureq::Agent, cookie: &str) -> Option<(String, String, String)> {
    let config = agent
        .get(&format!("{BASE}/.config"))
        .set("Cookie", cookie)
        .call()
        .ok()?
        .into_json::<serde_json::Value>()
        .ok()?;
    let repo = config.get("githubRepo")?;
    Some((
        repo.get("owner")?.as_str()?.to_string(),
        repo.get("repo")?.as_str()?.to_string(),
        repo.get("branch")?.as_str().unwrap_or("main").to_string(),
    ))
}

fn show_login_failed(app: &tauri::AppHandle) {
    show_status(
        app,
        ("ログインできませんでした。", "アプリを開き直して、もう一度お試しください。"),
        ("Couldn't sign in.", "Reopen the app and try again."),
        false,
    );
}

/// 同梱した画面（dist/）の場所。開発中はリポジトリの dist/ を使う
fn local_root(app: &tauri::AppHandle) -> std::path::PathBuf {
    if let Ok(dir) = app.path().resource_dir() {
        let bundled = dir.join("frontend");
        if bundled.join("index.html").exists() {
            return bundled;
        }
    }
    // 開発中（cargo run / tauri dev）は、リポジトリの dist/ をそのまま使う
    std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../dist")
}

/// 同梱した画面の版を見分ける印。Service Worker のファイルには、ビルドごとに変わるキャッシュ名が入っている
/// 読めないときは None（印が固定されて、版が変わっても捨てられなくなるのを避ける）
fn frontend_stamp(root: &std::path::Path) -> Option<String> {
    let bytes = std::fs::read(root.join("service_worker.js")).ok()?;
    let digest = Sha256::digest(&bytes);
    Some(digest[..8].iter().map(|b| format!("{b:02x}")).collect())
}

/// 同梱した画面が前回の起動と違うときは、古い Service Worker とそのキャッシュを捨ててから読み直す。
/// Service Worker は画面をキャッシュから先に返すので、捨てないと前の版の画面が残り、真っ白になることがある。
/// ノートの写し（IndexedDB）と設定（localStorage）は消さない
fn frontend_reset_script(stamp: &str) -> String {
    format!(
        r#"(() => {{
  if (window.top !== window || (location.hostname !== "127.0.0.1" && location.hostname !== "localhost")) return;
  const stamp = "{stamp}";
  const key = "rootlore-desktop-frontend";
  let saved;
  try {{ saved = localStorage.getItem(key); }} catch {{ return; }}
  if (saved === stamp) return;
  (async () => {{
    const invoke = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.invoke;
    const report = (data) => invoke && invoke("report", {{ msg: JSON.stringify(data) }}).catch(() => {{}});
    // 1つでも消せなければ印を書かない（次の起動でやり直す）
    let failed = [];
    try {{
      const regs = navigator.serviceWorker ? await navigator.serviceWorker.getRegistrations() : [];
      const names = window.caches ? await caches.keys() : [];
      const results = await Promise.allSettled([
        ...regs.map((r) => r.unregister()),
        ...names.map((n) => caches.delete(n)),
      ]);
      failed = results.filter((r) => r.status === "rejected").map((r) => String(r.reason));
    }} catch (e) {{
      failed = [String(e)];
    }}
    if (failed.length > 0) {{
      report({{ stage: "frontend-reset-failed", to: stamp, failed }});
      return;
    }}
    try {{ localStorage.setItem(key, stamp); }} catch {{ return; }}
    report({{ stage: "frontend-reset", from: saved, to: stamp }});
    location.reload();
  }})();
}})();"#
    )
}

fn main() {
    guard::install_panic_log();
    // single-instance がリンクを渡そうとする前に、前のプロセスの起動が終わるのを待つ
    #[cfg(windows)]
    let mut startup_gate = startup_gate::enter();
    let launched = Instant::now();
    let builder = tauri::Builder::default();
    // Register first: a protocol launch must forward its URL before touching the local servers.
    #[cfg(windows)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _| {
        // The plugin forwards URL arguments to the deep-link listener. Plain launches just focus.
        if args.len() == 1 {
            guard::run("single-instance-focus", || focus_main_window(app));
        }
    }));
    builder
        // opener の画面側の差し込み（target="_blank" のクリックを奪って画面から open_url を呼ぶ）は切る。
        // 画面には open_url の権限を渡していないので、奪われたクリックは「opener.open_url not allowed」で落ち、
        // 画面に「Error: undefined」が出て何も開かなかった。外部リンクは下の on_new_window / on_navigation（Rust 側）で開く
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .manage(PendingLogin::default())
        .manage(PageLinkDialog::default())
        .manage(mcp::McpState::default())
        .manage(menu::MenuState::default())
        .manage(menu::Unsaved::default())
        .manage(update::Pending::default())
        .manage(update::Prompt::default())
        .manage(obsidian_sync::SyncUi::default())
        .invoke_handler(tauri::generate_handler![
            report,
            mcp::mcp_result,
            menu::set_menu_state,
            menu::finish_quit,
            menu::quit_ack,
            menu::quit_cancel,
            error_report::set_error_reports,
            obsidian_sync::sync_overview,
            obsidian_sync::sync_pick_folder,
            obsidian_sync::sync_action,
            obsidian_sync::sync_progress,
            obsidian_sync::sync_folder_state,
            obsidian_sync::sync_cancel_login,
            obsidian_sync::sync_open_in_obsidian,
            obsidian_sync::sync_reveal_folder
        ])
        .on_menu_event(|app, event| {
            guard::run("menu", || menu::handle(app, event.id().as_ref()));
        })
        .setup(|app| {
            #[cfg(windows)]
            init_log(app.handle());
            #[cfg(target_os = "macos")]
            guard::run("cli-link", link_cli);
            // PATH の変更を知らせる処理は、応答しないウインドウを最大5秒待つので、起動を止めないよう別のスレッドで
            #[cfg(windows)]
            {
                let handle = app.handle().clone();
                std::thread::spawn(move || guard::run("cli-path", || put_cli_on_path(&handle)));
            }
            menu::apply(app.handle(), "en", false).map_err(std::io::Error::other)?;
            // 同梱した画面を、手元のサーバー（127.0.0.1）で配る。
            // 画面は同梱なので、うちのサーバーが止まっても開ける（GitHub には直接つなぐ）
            let data_dir = app.path().app_data_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
            let connection = store::load(&data_dir);
            let token = store::read_token();
            let repo = connection.as_ref().and_then(|c| c.owner_repo());
            let root = local_root(app.handle());
            let reset_script = frontend_stamp(&root).map(|stamp| frontend_reset_script(&stamp)).unwrap_or_default();
            let state = std::sync::Arc::new(local::AppState {
                root,
                data_dir: data_dir.clone(),
                // 環境変数のトークンがあれば、前回 GitHub App でつないでいても、トークン直方式で開く（資格情報ストアに触らない）
                mode: Mutex::new(if store::env_token().is_some() {
                    store::Mode::Token
                } else {
                    connection.as_ref().map(|c| c.mode).unwrap_or(store::Mode::Token)
                }),
                token: Mutex::new(token),
                // GitHub App 方式のログインは資格情報ストアから戻す（以前は残さず、開き直すたびに未接続になっていた）
                cookie: Mutex::new(match connection.as_ref().map(|c| c.mode) {
                    Some(store::Mode::App) => store::read_session(),
                    _ => None,
                }),
                repo: Mutex::new(repo.map(|(owner, name)| (owner, name, connection.as_ref().unwrap().branch.clone()))),
            });
            // ディープリンク（ログインの戻り）からも同じ状態を使えるようにする
            app.manage(state.clone());
            let port = local::start(state.clone()).map_err(std::io::Error::other)?;
            // 起動したら、まず画面を出す。繋ぎ方はアカウントのページから選ぶ
            let start = format!("http://127.0.0.1:{port}/v/");
            let nav = app.handle().clone();
            let new_window = app.handle().clone();
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(start.parse().unwrap()))
                .title("Rootlore")
                .inner_size(1200.0, 800.0)
                // 小さい画面では、タスクバーや Dock を除いた範囲に収めて中央に出す（下端のボタンが隠れないように）
                .prevent_overflow()
                .center()
                .initialization_script(&reset_script)
                .initialization_script(PROBE)
                .initialization_script(external_links_script())
                .initialization_script(include_str!("mcp.js"))
                // ドラッグは画面（WebKit）に渡す。Tauri の受け取り処理が有効だと、ドラッグを先に取って画面に渡さず、
                // 左のファイル一覧でのドラッグによる移動が効かなかった（wry の wkwebview/drag_drop.rs）。アプリでは使っていない
                .disable_drag_drop_handler()
                // うちのサーバーのログイン画面へ移る動きだけ、ブラウザでのログインに置き換える
                .on_navigation(move |url| {
                    guard::run("navigation", || {
                        // 手元の画面から「GitHub でログイン」を押したとき（/.auth/login）と、
                        // 公開中のサイトのログイン画面に移ろうとしたときだけ、ブラウザでのログインに置き換える
                        let local_login = is_local_host(url) && url.path() == "/.auth/login";
                        let remote_login = url.host_str() == Some(HOST)
                            && (url.path() == "/.auth" || url.path() == "/.auth/login");
                        if local_login || remote_login {
                            start_browser_login(&nav);
                            return false;
                        }
                        // ここで外部の http(s) をブラウザへ回さない。macOS の WebKit は、iframe などの子フレームの読み込みも
                        // この関数に渡し、URL だけでは主画面の遷移と区別できない（外部ページや PDF を埋め込んだノートを開くだけで、
                        // ブラウザが勝手に開き、埋め込みも消える）。target の無い外部リンクは EXTERNAL_LINKS（クリックだけ）で扱う
                        true
                    })
                    .unwrap_or(true)
                })
                // 新しい窓で開くリンク（target="_blank" や window.open。要望の GitHub の Issue など）は、
                // アプリの中では受け皿がなく何も起きないので、ふだんのブラウザで開く。http と https だけ。
                // 手元の画面の URL（⌘クリックで window.open される同じ画面など）も、ここではブラウザに渡る（従来どおり）
                .on_new_window(move |url, _features| {
                    guard::run("new-window", || {
                        open_in_browser(&new_window, &url);
                    });
                    tauri::webview::NewWindowResponse::Deny
                });
            #[cfg(target_os = "macos")]
            let window = window.hidden_title(true).title_bar_style(tauri::TitleBarStyle::Transparent);
            window.build()?;
            // Register after state and the main window are ready. The plugin retains the launch URL.
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    guard::run("deep-link-dispatch", || dispatch_deep_link(&handle, url));
                }
            });
            for url in app.deep_link().get_current().ok().flatten().unwrap_or_default() {
                guard::run("deep-link-at-launch", || dispatch_deep_link(app.handle(), url));
            }
            match mcp_config::prepare(app.handle()) {
                Ok(token) => mcp::start(app.handle().clone(), token),
                Err(error) => log(&serde_json::json!({ "stage": "mcp-config-error", "error": error.to_string() }).to_string()),
            }
            update::check_after_start(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while running Rootlore")
        .run(move |app, event| {
            // 保存していない変更があるうちは、閉じる・終了をそのまま通さず、画面の確認に回す
            match &event {
                tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::CloseRequested { api, .. }, .. } if menu::has_unsaved(app) => {
                    api.prevent_close();
                    menu::ask_before_quit(app);
                }
                tauri::RunEvent::ExitRequested { api, code: None, .. } if menu::has_unsaved(app) => {
                    api.prevent_exit();
                    menu::ask_before_quit(app);
                }
                _ => {}
            }
            // 窓ができ、リンクの受け取り口もある。待っていたリンクをここから受け取る
            if let tauri::RunEvent::Ready = event {
                log(&serde_json::json!({ "stage": "ready", "startup_ms": launched.elapsed().as_millis() as u64 }).to_string());
                #[cfg(windows)]
                drop(startup_gate.take());
            }
            if let tauri::RunEvent::Exit = event {
                guard::run("install-on-exit", || update::install_pending(app));
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_http_and_https_links_open_in_the_browser() {
        for (url, expected) in [
            ("https://github.com/tanakaisworking/rootlore/issues/new", true),
            ("http://example.com/a?b=c", true),
            ("file:///etc/passwd", false),
            ("javascript:alert(1)", false),
            ("rootlore://open?repo=a/b", false),
            ("mailto:a@example.com", false),
            ("data:text/html,x", false),
            ("about:blank", false),
        ] {
            assert_eq!(opens_in_browser(&Url::parse(url).unwrap()), expected, "{url}");
        }
    }

    #[test]
    fn the_external_link_script_keeps_only_our_own_hosts_in_the_window() {
        let script = external_links_script();
        assert!(script.contains(r#"["127.0.0.1","localhost","rootlore.app"]"#));
        assert!(!script.contains("__STAY__"));
        // 子フレーム（iframe）では動かさない。権限を要る呼び出しは使わない
        assert!(script.contains("window.top !== window"));
        assert!(!script.contains("__TAURI_INTERNALS__"));
        // 判定は完全一致の host。rootlore.app.evil.example は窓の外
        assert!(script.contains("stay.has(url.hostname)"));
    }

    #[test]
    fn only_a_valid_matching_callback_consumes_the_pending_login() {
        let pending = PendingLogin::default();
        let valid = Url::parse("rootlore://auth?code=0123456789abcdef&state=expected").unwrap();
        assert_eq!(pending.claim(&valid), None);

        *crate::guard::lock(&pending.0) = Some(LoginAttempt::Waiting {
            state: "expected".into(),
            verifier: "verifier".into(),
            started: Instant::now(),
        });
        for invalid in [
            "rootlore://auth?code=0123456789abcdef&state=old",
            "rootlore://auth?code=&state=expected",
            "rootlore://auth?code=0123456789abcdef&state=old&state=expected",
            "rootlore://auth/other?code=0123456789abcdef&state=expected",
        ] {
            assert_eq!(pending.claim(&Url::parse(invalid).unwrap()), None);
        }
        assert_eq!(pending.claim(&valid), Some(("0123456789abcdef".into(), "verifier".into())));
        assert_eq!(pending.claim(&valid), None);
        assert!(matches!(*crate::guard::lock(&pending.0), Some(LoginAttempt::Redeeming)));
    }

    #[test]
    fn refusal_dialog_is_single_and_can_open_again_after_close() {
        let dialog = PageLinkDialog::default();
        assert!(dialog.begin());
        assert!(!dialog.begin());
        dialog.end();
        assert!(dialog.begin());
    }
}
