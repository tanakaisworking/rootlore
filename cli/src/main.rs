// Rootlore の CLI（rootlore）。GitHub が正本の Vault を、探す前に取り込み（変わったノートだけ）、手元の写しで探す・読む・書く。
// ログインは、ふだんのブラウザで行い（Worker の /.auth/desktop）、使い捨ての番号を手元の受け口で受け取る。
// ブラウザが別の PC にあるとき（login --headless）は、番号の載った URL を貼ってもらう。
// GitHub の鍵は持たず、Worker の中継（接続した1つのリポジトリだけ）を通して読み書きする。
// 取り込んだノートは、読むだけの写し（キャッシュの置き場所）に置く。書くときは、写しを直さずに write・append で送る。
// 送るときは読んだときの版を添え、GitHub で先に変わっていれば3方向でまとめる。同じ所がぶつかったら、
// GitHub のノートはそのままにして、印付きのまとめを「ノート名.conflicted-日時.md」に残す（何も消さない）。

mod history;
mod linkable;
mod local_name;
mod net;
mod provenance;
mod rank;
mod sync;
mod update;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::{BufRead, IsTerminal, Read};
use std::path::{Component, Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha1::Sha1;
use sha2::{Digest, Sha256};

const DEFAULT_BASE: &str = "https://rootlore.app";
const LOGIN_NEEDED: &str = "ログインが必要です。rootlore login を実行してください。";
const BLOB_BATCH: usize = 100;
/** 最後の取り込みからこの秒数のあいだは、GitHub に問い合わせずに前回の写しで答える（続けて探すときを速くする） */
const FRESH_SECS: u64 = 30;

type Result<T> = std::result::Result<T, String>;

// --- 置き場所 ---

fn base_url() -> String {
    std::env::var("ROOTLORE_URL").unwrap_or_else(|_| DEFAULT_BASE.into()).trim_end_matches('/').into()
}

/// 本人だけが開けるフォルダ（ログイン情報と、非公開の Vault の写しを置くため）
fn private_dir(dir: PathBuf) -> Result<PathBuf> {
    fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|e| format!("{}: {e}", dir.display()))?;
    }
    Ok(dir)
}

fn config_dir() -> Result<PathBuf> {
    private_dir(dirs::config_dir().ok_or("設定の置き場所が分かりません")?.join("rootlore"))
}

fn cache_root() -> Result<PathBuf> {
    private_dir(dirs::cache_dir().ok_or("キャッシュの置き場所が分かりません")?.join("rootlore"))
}

/// URL のパスの1区切りとして使えるようにする（ブランチ名の / などを %2F に）
fn path_segment(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    getrandom::getrandom(&mut buf).expect("random");
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

/// 本人だけが読めるように書く（途中で切れても壊れないよう、毎回ちがう名前に書いてから置き換える）
fn write_private(path: &Path, data: &[u8]) -> Result<()> {
    let tmp = path.with_extension(format!("tmp-{}", random_hex(6)));
    {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
        std::io::Write::write_all(&mut f, data).map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp, path).map_err(|e| format!("{}: {e}", path.display()))
}

fn write_atomic(path: &Path, data: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    let tmp = path.with_file_name(format!(".{}.vw-tmp-{}", path.file_name().unwrap().to_string_lossy(), random_hex(6)));
    fs::write(&tmp, data).map_err(|e| format!("{}: {e}", tmp.display()))?;
    #[cfg_attr(not(windows), allow(unused_mut))]
    let mut result = fs::rename(&tmp, path);
    // Windows: ほかのプログラム（ウイルス対策、検索の索引、ファイルを開いたままのアプリ）が一瞬つかんでいると、置き換えが断られる。少し待ってやり直す
    #[cfg(windows)]
    for _ in 0..5 {
        if !result.as_ref().is_err_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied || e.raw_os_error() == Some(32)) {
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
        result = fs::rename(&tmp, path);
    }
    result.map_err(|e| {
        // 置き換えられなかった書きかけを残さない（同期フォルダに .vw-tmp- が溜まらないように）
        let _ = fs::remove_file(&tmp);
        format!("{}: {e}", path.display())
    })
}

/// 同時に動いた CLI（人の操作と AI など）が、取り込みやトークンの更新を重ねないための鍵。
/// OS のファイルロックなので、CLI が落ちても自動で外れる（長い取り込みの最中に奪われることもない）
struct Lock(#[allow(dead_code)] fs::File);

impl Lock {
    fn take(path: PathBuf, wait: Duration) -> Result<Lock> {
        let file = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&path)
            .map_err(|e| format!("{}: {e}", path.display()))?;
        let deadline = SystemTime::now() + wait;
        loop {
            match file.try_lock() {
                Ok(()) => return Ok(Lock(file)),
                Err(std::fs::TryLockError::WouldBlock) if SystemTime::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(100))
                }
                Err(std::fs::TryLockError::WouldBlock) => {
                    return Err(format!("ほかの rootlore が終わるのを待ちきれませんでした: {}", path.display()))
                }
                Err(std::fs::TryLockError::Error(e)) => return Err(format!("{}: {e}", path.display())),
            }
        }
    }
}

// --- ログイン情報と通信 ---

fn session_path() -> Result<PathBuf> {
    Ok(config_dir()?.join("session"))
}

fn read_session() -> Option<String> {
    let text = fs::read_to_string(session_path().ok()?).ok()?;
    let text = text.trim().to_string();
    (!text.is_empty()).then_some(text)
}

fn session_cookie(resp: &ureq::Response) -> Option<String> {
    resp.all("set-cookie").iter().find_map(|h| {
        let value = h.strip_prefix("vw_session=")?.split(';').next()?.to_string();
        (!value.is_empty()).then_some(value)
    })
}

fn agent() -> ureq::Agent {
    net::agent(&base_url(), Duration::from_secs(60)).redirects(0).build()
}

struct Api {
    base: String,
    agent: ureq::Agent,
    cookie: String,
}

impl Api {
    fn new() -> Result<Api> {
        let cookie = read_session().ok_or(LOGIN_NEEDED)?;
        Ok(Api { base: base_url(), agent: agent(), cookie })
    }

    fn once(&self, method: &str, path: &str, headers: &[(&str, &str)], body: Option<&str>) -> std::result::Result<ureq::Response, ureq::Error> {
        let mut req = self
            .agent
            .request(method, &format!("{}{}", self.base, path))
            .set("Cookie", &format!("vw_session={}", self.cookie));
        for (k, v) in headers {
            req = req.set(k, v);
        }
        match body {
            Some(b) => req.set("Content-Type", "application/json").send_string(b),
            None => req.call(),
        }
    }

    /// トークンが切れていたら1回だけ更新してやり直す
    fn call(&mut self, method: &str, path: &str, headers: &[(&str, &str)], body: Option<&str>) -> Result<ureq::Response> {
        self.call_allowing(method, path, headers, body, None)
    }

    /// allow の状態（書き込みの 409 など）は、失敗にせず返事として返す
    fn call_allowing(&mut self, method: &str, path: &str, headers: &[(&str, &str)], body: Option<&str>, allow: Option<u16>) -> Result<ureq::Response> {
        for attempt in 0..2 {
            match self.once(method, path, headers, body) {
                Ok(resp) => return Ok(resp),
                Err(ureq::Error::Status(code, resp)) if Some(code) == allow => return Ok(resp),
                Err(ureq::Error::Status(401, resp)) => {
                    let text = resp.into_string().unwrap_or_default();
                    if attempt == 0 && text.contains("\"refresh\"") {
                        self.refresh()?;
                        continue;
                    }
                    return Err(LOGIN_NEEDED.into());
                }
                Err(ureq::Error::Status(code, _)) => return Err(format!("{path}: HTTP {code}")),
                Err(e) => return Err(format!("Rootlore に届きませんでした（{e}）")),
            }
        }
        Err(LOGIN_NEEDED.into())
    }

    /// refresh token は1回しか使えないので、ほかの CLI と重ならないようにする
    fn refresh(&mut self) -> Result<()> {
        let _lock = Lock::take(config_dir()?.join("refresh.lock"), Duration::from_secs(60))?;
        if let Some(saved) = read_session() {
            if saved != self.cookie {
                // 待っている間に、ほかの CLI が更新を済ませていた
                self.cookie = saved;
                return Ok(());
            }
        }
        let resp = match self.once("POST", "/.auth/refresh", &[], Some("")) {
            Ok(resp) => resp,
            Err(ureq::Error::Status(code, resp)) => return Err(refresh_failure(code, &resp.into_string().unwrap_or_default())),
            Err(e) => return Err(format!("Rootlore に届きませんでした（{e}）")),
        };
        let cookie = session_cookie(&resp).ok_or(LOGIN_NEEDED)?;
        write_private(&session_path()?, cookie.as_bytes())?;
        self.cookie = cookie;
        Ok(())
    }

    fn json(&mut self, method: &str, path: &str, body: Option<&str>) -> Result<Value> {
        let resp = self.call(method, path, &[], body)?;
        resp.into_json::<Value>().map_err(|e| format!("{path}: {e}"))
    }
}

/// トークンの更新が断られたときのエラー。ログインし直すしかない（Worker が {"error":"login"} を返した、
/// 400 番台で断られた）ときだけ LOGIN_NEEDED にする。Worker の 5xx・混雑（429）・待ち切れ（408）と、
/// Worker が GitHub に届かなかった（401 {"error":"refresh"}。Cookie は残っている）は一時的な失敗なので、
/// ログイン切れとして同期を止めたり通知したりせず、次の周回でやり直す
fn refresh_failure(code: u16, body: &str) -> String {
    let error = serde_json::from_str::<Value>(body).ok().and_then(|v| v["error"].as_str().map(str::to_string));
    let temporary = code >= 500 || code == 408 || code == 429 || (code == 401 && error.as_deref() == Some("refresh"));
    if temporary {
        format!("Rootlore のサーバーが一時的に応答できませんでした（ログインの更新、HTTP {code}）。しばらくしてから、もう一度試してください（常駐の同期は自動でやり直します）")
    } else {
        LOGIN_NEEDED.into()
    }
}

// --- ログイン ---

fn open_browser(url: &str) {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").arg(url).status();
    #[cfg(target_os = "linux")]
    let _ = std::process::Command::new("xdg-open").arg(url).status();
    #[cfg(target_os = "windows")]
    let _ = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).status();
}

fn query_param(query: &str, key: &str) -> Option<String> {
    query.split('&').find_map(|pair| {
        let (k, v) = pair.split_once('=')?;
        (k == key).then(|| v.to_string())
    })
}

/// ログインの始まり。PKCE: 番号が漏れても、この CLI が持つ verifier がなければ引き換えられない
struct LoginStart {
    state: String,
    verifier: String,
    url: String,
}

fn start_login(port: u16) -> LoginStart {
    let state = random_hex(16);
    let mut secret = [0u8; 32];
    getrandom::getrandom(&mut secret).expect("random");
    let verifier = URL_SAFE_NO_PAD.encode(secret);
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let url = format!("{}/.auth/desktop?state={state}&port={port}&challenge={challenge}", base_url());
    LoginStart { state, verifier, url }
}

fn login(args: &[String]) -> Result<()> {
    match args.iter().map(String::as_str).collect::<Vec<_>>()[..] {
        [] => login_with_browser(),
        ["--headless"] => login_headless(),
        ["--help"] | ["-h"] => {
            print!("{HELP}");
            Ok(())
        }
        _ => Err("使い方: rootlore login [--headless]（使い方は rootlore --help）".into()),
    }
}

fn login_with_browser() -> Result<()> {
    let server = tiny_http::Server::http("127.0.0.1:0").map_err(|e| format!("手元の受け口を開けません: {e}"))?;
    let port = server.server_addr().to_ip().ok_or("手元の受け口を開けません")?.port();
    let LoginStart { state, verifier, url } = start_login(port);
    eprintln!("ブラウザでログインしてください。開かないときは、次の URL を開いてください。\n{url}");
    eprintln!("ブラウザがこの PC にないときは、rootlore login --headless を使ってください。");
    open_browser(&url);

    let deadline = SystemTime::now() + Duration::from_secs(300);
    let code = loop {
        let left = deadline.duration_since(SystemTime::now()).map_err(|_| "5分以内にログインが済みませんでした")?;
        let Some(request) = server.recv_timeout(left).map_err(|e| e.to_string())? else {
            return Err("5分以内にログインが済みませんでした".into());
        };
        let url = request.url().to_string();
        let query = url.strip_prefix("/callback?").unwrap_or("");
        let ok = query_param(query, "state").as_deref() == Some(state.as_str());
        let code = query_param(query, "code").filter(|c| c.chars().all(|ch| ch.is_ascii_alphanumeric()));
        let page = if ok && code.is_some() {
            "ログインしました。このタブは閉じてかまいません。"
        } else {
            "このリンクは使えません。ターミナルで rootlore login をやり直してください。"
        };
        let html = format!("<!doctype html><meta charset=utf-8><title>Rootlore</title><p style=\"font:16px sans-serif;padding:40px\">{page}</p>");
        let header = tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"text/html; charset=utf-8"[..]).unwrap();
        let _ = request.respond(tiny_http::Response::from_string(html).with_header(header));
        if ok {
            if let Some(code) = code {
                break code;
            }
        }
    };
    redeem(&code, &verifier)
}

/// 手元に受け口を開かないログイン（ブラウザが別の PC にあるとき）。ログインし終えたブラウザは
/// http://127.0.0.1:<port>/callback?code=… に移って開けないので、その URL（か code）を貼ってもらう
fn login_headless() -> Result<()> {
    let mut port = [0u8; 2];
    getrandom::getrandom(&mut port).expect("random");
    // 受け口は開かないので、どの番号でもよい（Worker が受け付ける 1024〜65535 から選ぶ）
    let port = 49152 + u16::from_le_bytes(port) % 16384;
    let LoginStart { state, verifier, url } = start_login(port);
    eprintln!("次の URL を、どの PC のブラウザでもよいので開いてログインしてください。\n\n{url}\n");
    eprintln!("最後に「http://127.0.0.1:{port}/callback?code=…」のページが開けずに止まります。");
    eprintln!("そのアドレス欄の URL を丸ごとコピーして、ここに貼って Enter を押してください（code の値だけでもかまいません）。");
    let mut line = String::new();
    std::io::stdin().lock().read_line(&mut line).map_err(|e| format!("入力を読めません: {e}"))?;
    let code = pasted_code(&line, &state)?;
    redeem(&code, &verifier)
}

/// 貼られた callback の URL（か code そのもの）から code を取り出す。URL に state があれば、このログインのものか確かめる
fn pasted_code(input: &str, state: &str) -> Result<String> {
    let input = input.trim();
    let code = match input.split_once('?') {
        Some((_, query)) => {
            let query = query.split('#').next().unwrap_or("");
            if query_param(query, "state").is_some_and(|s| s != state) {
                return Err("この URL は、今のログインのものではありません。rootlore login --headless をやり直してください。".into());
            }
            query_param(query, "code").unwrap_or_default()
        }
        None => input.strip_prefix("code=").unwrap_or(input).to_string(),
    };
    let ok = (16..=64).contains(&code.len()) && code.chars().all(|ch| ch.is_ascii_alphanumeric());
    if !ok {
        return Err("code が見つかりません。開けなかったページのアドレス欄の URL を丸ごと貼ってください。".into());
    }
    Ok(code)
}

fn redeem(code: &str, verifier: &str) -> Result<()> {
    // 番号と verifier は URL に載せず、本文で送る（記録に残さない）
    let resp = agent()
        .post(&format!("{}/.auth/desktop/redeem", base_url()))
        .send_json(json!({ "code": code, "verifier": verifier }))
        .map_err(|e| match e {
            ureq::Error::Status(..) => "ログインを受け取れませんでした。code は1回だけ、少しのあいだしか使えません。もう一度ログインしてください。".to_string(),
            e => format!("ログインを受け取れませんでした（{e}）"),
        })?;
    let cookie = session_cookie(&resp).ok_or("ログインを受け取れませんでした")?;
    {
        // ほかの CLI のトークン更新と、ログイン情報の保存を重ねない
        let _lock = Lock::take(config_dir()?.join("refresh.lock"), Duration::from_secs(60))?;
        write_private(&session_path()?, cookie.as_bytes())?;
    }
    let mut api = Api::new()?;
    let me = api.json("GET", "/.auth/me", None)?;
    println!("{} でログインしました。", me["login"].as_str().unwrap_or("?"));
    Ok(())
}

// --- 取り込み ---

#[derive(Serialize, Deserialize, Clone)]
struct Repo {
    owner: String,
    repo: String,
    branch: String,
}

#[derive(Serialize, Deserialize, Default)]
struct State {
    repo: Option<Repo>,
    etag: Option<String>,
    /// ノートの場所 -> blob の SHA
    files: BTreeMap<String, String>,
    synced_at: Option<u64>,
}

struct Store {
    dir: PathBuf,
    state: State,
}

impl Store {
    fn notes_dir(&self) -> PathBuf {
        self.dir.join("notes")
    }
    fn state_path(&self) -> PathBuf {
        self.dir.join("state.json")
    }
}

/// 写しは、接続先のリポジトリとブランチごとに分ける（Worker の設定が変わったら、別の写しになる）
fn store_name(repo: &Repo) -> String {
    let clean = |s: &str| s.replace(['/', '\\', ':'], "_");
    format!("{}__{}__{}", clean(&repo.owner), clean(&repo.repo), clean(&repo.branch))
}

fn open_named(name: &str) -> Result<Store> {
    let dir = cache_root()?.join(name);
    fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    let state = fs::read_to_string(dir.join("state.json"))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    Ok(Store { dir, state })
}

/// 最後に取り込んだ写し。まだなければエラー
fn open_store() -> Result<Store> {
    let pointer = cache_root()?.join("current");
    match fs::read_to_string(&pointer) {
        Ok(name) if !name.trim().is_empty() => open_named(name.trim()),
        _ => Err("まだ取り込んでいません。rootlore pull を実行してください。".into()),
    }
}

/// rootlore が読まない場所（隠しフォルダ、同梱の標準ライブラリ）と、写しの外を指しうる名前
/// （.. や、Windows のドライブ・区切りの \ と :）を弾く
fn is_note(path: &str) -> bool {
    path.ends_with(".md")
        && !path.starts_with("Library/Std/")
        && path.split('/').all(|s| !s.is_empty() && !s.starts_with('.') && !s.contains(['\\', ':']))
        && Path::new(path).components().all(|c| matches!(c, Component::Normal(_)))
}

#[derive(Deserialize)]
struct TreeEntry {
    path: String,
    #[serde(rename = "type")]
    kind: String,
    sha: String,
}

/// GitHub から取り込む。一覧が変わっていなければ1回の問い合わせで終わる
fn pull(api: &mut Api) -> Result<Store> {
    let _lock = Lock::take(cache_root()?.join("pull.lock"), Duration::from_secs(600))?;
    // 接続先は毎回確かめる（Worker でリポジトリやブランチを変えたら、その写しに切り替える）
    let config = api.json("GET", "/.config", None)?;
    let repo: Repo = serde_json::from_value(config["githubRepo"].clone()).map_err(|_| LOGIN_NEEDED)?; // 開くリポジトリをまだ選んでいない（ログインで選ぶ）
    let name = store_name(&repo);
    let mut store = open_named(&name)?;
    store.state.repo = Some(repo.clone());
    write_atomic(&cache_root()?.join("current"), name.as_bytes())?;
    let base = format!("/api/gh/repos/{}/{}", repo.owner, repo.repo);
    // 写しが欠けていたら（手で消された、など）、「変わっていない」と言われても取り直す
    let notes = store.notes_dir();
    let complete = store.state.files.keys().all(|p| notes.join(p).is_file());
    let etag = store.state.etag.clone().filter(|_| complete);
    let mut headers = vec![];
    if let Some(etag) = etag.as_deref() {
        headers.push(("If-None-Match", etag));
    }
    let resp = api.call("GET", &format!("{base}/git/trees/{}?recursive=1", path_segment(&repo.branch)), &headers, None)?;
    if resp.status() == 304 {
        store.state.synced_at = Some(now_secs());
        save_state(&store)?;
        return Ok(store);
    }
    let new_etag = resp.header("etag").map(str::to_string);
    let tree: Value = resp.into_json().map_err(|e| e.to_string())?;
    if tree["truncated"].as_bool() == Some(true) {
        // 欠けた一覧で「消えた」と判断すると、正しいノートを消してしまう。何も変えずに止める
        return Err("GitHub のファイル一覧が大きすぎて一部が欠けたので、取り込みを止めました".into());
    }
    let entries: Vec<TreeEntry> = serde_json::from_value(tree["tree"].clone()).map_err(|e| e.to_string())?;
    let mut wanted: BTreeMap<String, String> = BTreeMap::new();
    // 大文字小文字だけが違うノートは、Mac や Windows では同じファイルになり、片方で上書きされる。2つ目以降は取り込まない
    let mut sorted: Vec<TreeEntry> = entries.into_iter().filter(|e| e.kind == "blob" && is_note(&e.path)).collect();
    sorted.sort_by(|a, b| a.path.cmp(&b.path));
    let mut seen = CaseSeen::default();
    for e in sorted {
        // この OS で作れない名前（Windows の末尾の空白など）は、そのノートだけ飛ばす。1件のために全体を止めない
        if !local_name::storable_here(&e.path) {
            // 末尾の空白や制御文字が見えるように、引用符付きで出す
            eprintln!("注意: {}ので、取り込みませんでした: {:?}", local_name::NOT_STORABLE, e.path);
        } else if seen.take(&e.path) {
            wanted.insert(e.path, e.sha);
        } else {
            eprintln!("注意: 大文字小文字だけが違うノートやフォルダと重なるので、取り込みませんでした: {}", e.path);
        }
    }

    let removed: Vec<String> = store.state.files.keys().filter(|p| !wanted.contains_key(*p)).cloned().collect();
    // 中身が同じノートは1回だけ取る
    let mut by_sha: HashMap<String, Vec<String>> = HashMap::new();
    for (path, sha) in &wanted {
        let same = store.state.files.get(path) == Some(sha) && notes.join(path).exists();
        if !same {
            by_sha.entry(sha.clone()).or_default().push(path.clone());
        }
    }
    let shas: Vec<String> = by_sha.keys().cloned().collect();
    let total = shas.len();
    if total > 50 {
        eprintln!("GitHub から {total} 件のノートを取り込みます…");
    }
    // 全部取れるまで、写しには触らない（途中で失敗しても、前回の写しのまま使える）
    let fetched = fetch_blobs(api, &repo, &shas)?;
    // 写しを書き換える前に、「変わっていない」の目印と、書き換え・削除するノートの版の記録を捨てておく。
    // 途中で止まっても、次の取り込みでそのノートを必ず取り直す（GitHub が元に戻っても、違う中身が残らない）
    store.state.etag = None;
    for paths in by_sha.values() {
        for path in paths {
            store.state.files.remove(path);
        }
    }
    for path in &removed {
        store.state.files.remove(path);
    }
    save_state(&store)?;
    // 消すものを先に消し、空になったフォルダも片付ける（a.md が a.md/ のフォルダに変わった、などに備える）
    for path in &removed {
        let file = notes.join(path);
        let _ = fs::remove_file(&file);
        let mut dir = file.parent().map(Path::to_path_buf);
        while let Some(d) = dir {
            if d == notes || fs::remove_dir(&d).is_err() {
                break;
            }
            dir = d.parent().map(Path::to_path_buf);
        }
    }
    for (sha, data) in &fetched {
        for path in &by_sha[sha] {
            write_atomic(&notes.join(path), data)?;
        }
    }
    let removed = removed.len();
    store.state.files = wanted;
    store.state.etag = new_etag;
    store.state.synced_at = Some(now_secs());
    save_state(&store)?;
    if total > 0 || removed > 0 {
        eprintln!("取り込みました（更新 {total} 件、削除 {removed} 件）");
    }
    Ok(store)
}

fn api_base(repo: &Repo) -> String {
    format!("/api/gh/repos/{}/{}", repo.owner, repo.repo)
}

/// SHA で指したノートの中身をまとめて取る（GraphQL で100件ずつ。大きいもの・UTF-8 でないものは原本）
fn fetch_blobs(api: &mut Api, repo: &Repo, shas: &[String]) -> Result<HashMap<String, Vec<u8>>> {
    let mut fetched: HashMap<String, Vec<u8>> = HashMap::new();
    for chunk in shas.chunks(BLOB_BATCH) {
        let body = json!({ "shas": chunk }).to_string();
        let result = api.json("POST", "/api/gh/graphql", Some(&body))?;
        let blobs = &result["data"]["repository"];
        if blobs.is_null() {
            return Err(format!("GitHub からノートを取れませんでした: {}", result["errors"]));
        }
        for (i, sha) in chunk.iter().enumerate() {
            let blob = &blobs[format!("b{i}")];
            let text = blob["text"].as_str().filter(|_| blob["isTruncated"].as_bool() != Some(true) && blob["isBinary"].as_bool() != Some(true));
            let data: Vec<u8> = match text {
                Some(t) if t.len() as u64 == blob["byteSize"].as_u64().unwrap_or(u64::MAX) => t.as_bytes().to_vec(),
                // 大きいもの、UTF-8 でないものは原本を取る
                _ => blob_bytes(api, repo, sha)?,
            };
            fetched.insert(sha.clone(), data);
        }
    }
    Ok(fetched)
}

/// SHA で指したノートの原本
fn blob_bytes(api: &mut Api, repo: &Repo, sha: &str) -> Result<Vec<u8>> {
    let resp = api.call("GET", &format!("{}/git/blobs/{sha}", api_base(repo)), &[("Accept", "application/vnd.github.raw+json")], None)?;
    let mut buf = vec![];
    resp.into_reader().read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

fn save_state(store: &Store) -> Result<()> {
    write_atomic(&store.state_path(), serde_json::to_string(&store.state).unwrap().as_bytes())
}

/// 探す・読む前の取り込み。GitHub に届かなければ、前回の写しで続ける
fn fresh_store(no_pull: bool) -> Result<Store> {
    if no_pull {
        return open_store();
    }
    if let Ok(store) = open_store() {
        if store.state.synced_at.is_some_and(|t| now_secs().saturating_sub(t) < FRESH_SECS) {
            return Ok(store);
        }
    }
    let mut api = Api::new()?;
    match pull(&mut api) {
        Ok(store) => Ok(store),
        Err(e) if e == LOGIN_NEEDED => Err(e),
        Err(e) => {
            let store = open_store()?;
            if store.state.synced_at.is_none() {
                return Err(e);
            }
            eprintln!("注意: 最新を取り込めなかったので、前回の写しを使います（{e}）");
            Ok(store)
        }
    }
}

// --- 探す・読む ---

struct Options {
    words: Vec<String>,
    limit: usize,
    prefix: String,
    json: bool,
    no_pull: bool,
    /// 読んだときの版。Some(None) は「まだないノートとして書く」（--base new）
    base: Option<Option<String>>,
    message: Option<String>,
    /// write・append・resolve の来歴（--by・--model。確かめ済み）。環境変数より先
    by: Option<String>,
    model: Option<String>,
    /// resolve で消す食い違いの写しと、読んだときの版（conflicts で読んだもの）
    copies: Vec<(String, String)>,
    /// write と append の本文を、標準入力の代わりに読むファイル
    file: Option<String>,
    /// search を、更新が新しい順にする（--sort new）
    sort_new: bool,
    sort_given: bool,
    /// read の --history [N]（そのノートの履歴を N 件）。N を省くと 5 件
    history: Option<usize>,
    /// --help か -h が付いた。何もせずに使い方を出す
    help: bool,
}

/// HELP の「オプション:」の一覧（知らないオプションのエラーに添える。一覧は HELP の1か所だけに書く）
fn options_help() -> &'static str {
    HELP.split_once("オプション:\n").and_then(|(_, rest)| rest.split_once("\n\n")).map_or("", |(list, _)| list)
}

/// - で始まる引数は、知っているオプションか -- の後ろでなければ受け付けない（場所や言葉として扱うと、
/// rootlore append --help で「--help.md」ができてしまう）
fn parse_options(args: &[String]) -> Result<Options> {
    let mut o = Options { words: vec![], limit: 20, prefix: String::new(), json: false, no_pull: false, base: None, message: None, by: None, model: None, copies: vec![], file: None, sort_new: false, sort_given: false, history: None, help: false };
    let mut i = 0;
    while i < args.len() {
        match args[i].as_str() {
            "--limit" | "-n" => {
                i += 1;
                o.limit = args.get(i).and_then(|v| v.parse().ok()).ok_or("--limit には数を付けてください")?;
            }
            "--prefix" => {
                i += 1;
                o.prefix = args.get(i).cloned().ok_or("--prefix にはフォルダを付けてください")?;
            }
            "--base" => {
                i += 1;
                o.base = Some(match args.get(i).map(String::as_str) {
                    Some("new") => None,
                    Some(sha) if is_sha(sha) => Some(sha.to_string()),
                    _ => return Err("--base には read --json で出た sha（40文字）か、まだないノートなら new を付けてください".into()),
                });
            }
            "--copy" => {
                i += 1;
                // 場所@読んだときの版（conflicts --json の copy と copySha）
                let copy = args.get(i).and_then(|c| c.rsplit_once('@')).filter(|(path, sha)| !path.is_empty() && is_sha(sha));
                let (path, sha) = copy.ok_or("--copy には「写しの場所@版」を付けてください（rootlore conflicts で出ます）")?;
                o.copies.push((path.to_string(), sha.to_string()));
            }
            "--message" | "-m" => {
                i += 1;
                let message = args.get(i).map(|m| m.trim().to_string()).filter(|m| !m.is_empty() && m.chars().count() <= 200 && !m.chars().any(char::is_control));
                o.message = Some(message.ok_or("--message には1行（200文字まで）の説明を付けてください")?);
            }
            "--by" => {
                i += 1;
                // 次のオプションを値として呑まない（--by --model x が、名前 "--model" になるのを防ぐ）
                let value = args.get(i).filter(|v| !v.starts_with('-')).ok_or("--by に値がありません（書き手の名前を付けてください。例: --by 秘書。- で始まる名前は使えません）")?;
                o.by = Some(provenance::clean_actor(value).ok_or("--by の名前が使えません（制御文字・書式文字なし、64文字まで。例: --by 秘書）")?);
            }
            "--model" => {
                i += 1;
                let value = args.get(i).filter(|v| !v.starts_with('-')).ok_or("--model に値がありません（モデルの ID を付けてください。例: --model claude-opus-5-6。- で始まる ID は使えません）")?;
                o.model = Some(provenance::clean_model(value).ok_or("--model の ID が使えません（英数字と . _ : @ / + ( ) - 空白だけ、64文字まで。例: --model claude-opus-5-6）")?);
            }
            "--file" => {
                i += 1;
                let file = args.get(i).filter(|f| !f.is_empty()).cloned();
                o.file = Some(file.ok_or("--file には本文のファイルを付けてください（例: rootlore append 日記/メモ.md --file 本文.md）")?);
            }
            "--json" => o.json = true,
            "--sort" => {
                i += 1;
                o.sort_new = match args.get(i).map(String::as_str) {
                    Some("new") => true,
                    Some("relevance") => false,
                    _ => return Err("--sort には new（更新が新しい順）か relevance（関連順、標準）を付けてください".into()),
                };
                o.sort_given = true;
            }
            "--history" => {
                // 次が数字だけなら件数（場所は --history より前に書く）。数字でなければ件数は既定の 5
                let count = match args.get(i + 1).filter(|v| !v.is_empty() && v.bytes().all(|b| b.is_ascii_digit())) {
                    Some(v) => {
                        i += 1;
                        v.parse::<usize>().ok().filter(|n| (1..=history::MAX_HISTORY).contains(n))
                    }
                    None => Some(history::DEFAULT_HISTORY),
                };
                o.history = Some(count.ok_or(format!("--history の件数は 1〜{} にしてください", history::MAX_HISTORY))?);
            }
            "--no-pull" => o.no_pull = true,
            "--help" | "-h" => {
                o.help = true;
                return Ok(o);
            }
            "--" => {
                o.words.extend(args[i + 1..].iter().cloned());
                break;
            }
            other if other.starts_with('-') => {
                return Err(format!(
                    "知らないオプションです: {other}（何も書いていません）\n使えるオプション:\n{}\n- で始まる名前のノートは、-- の後ろに書く（例: rootlore read -- -メモ.md）\n使い方は rootlore --help",
                    options_help()
                ))
            }
            other => o.words.push(other.to_string()),
        }
        i += 1;
    }
    Ok(o)
}

/// コマンドの引数を読む。場所や言葉を取らないコマンド（logout など）は、--help と -h のほかの引数を断る
/// （rootlore logout --hlep や logout --json でログインを消さないように）
fn command_options(command: &str, args: &[String]) -> Result<Options> {
    let o = parse_options(args)?;
    let takes_no_words = matches!(command, "logout" | "pull" | "status" | "update" | "path");
    if takes_no_words && !o.help && !args.is_empty() {
        return Err(format!("rootlore {command} は引数を取りません: {}（rootlore help）", args.join(" ")));
    }
    if o.file.is_some() && !o.help && !matches!(command, "write" | "append") {
        return Err(format!("--file は write と append だけで使えます（rootlore {command} には付けられません。使い方は rootlore --help）"));
    }
    if (o.by.is_some() || o.model.is_some()) && !o.help && !matches!(command, "write" | "append" | "resolve") {
        return Err(format!("--by と --model は write・append・resolve だけで使えます（rootlore {command} には付けられません。使い方は rootlore --help）"));
    }
    if o.history.is_some() && !o.help && command != "read" {
        return Err(format!("--history は read だけで使えます（rootlore {command} には付けられません。使い方は rootlore --help）"));
    }
    if o.sort_given && !o.help && command != "search" {
        return Err(format!("--sort は search だけで使えます（rootlore {command} には付けられません。使い方は rootlore --help）"));
    }
    Ok(o)
}

/// 新しい順のとき、更新日を調べる候補の数（関連順の上位から）。Worker の DATE_CANDIDATES と同じ
const DATE_CANDIDATES: usize = 100;
/** 1回の GraphQL で更新日を調べるノートの上限（Worker の MAX_DATES と同じ） */
const DATE_BATCH: usize = 50;
/// 更新日の問い合わせを待つ最長の時間。届かない環境で、探した結果が待たされないように短くする
const DATE_TIMEOUT: Duration = Duration::from_secs(5);
/// 更新日の問い合わせ全体で待つ最長の時間。これを過ぎたら、残りの束は聞かない
const DATE_BUDGET: Duration = Duration::from_secs(8);

/// ノートごとの最終更新日（そのノートに触れた最後のコミットの日時）。GitHub の履歴から読む
/// （写しのファイルの日時は、取り込んだ時刻なので使わない）。取れなかったものは入れない
fn note_dates(repo: &Repo, paths: &[&str]) -> Result<HashMap<String, String>> {
    let mut api = Api::new()?;
    api.agent = net::agent(&api.base, DATE_TIMEOUT).redirects(0).build();
    // Worker が受け付けない名前（制御文字、1024 文字超）が混ざると、同じ束の 50 件が全部断られる。その名前だけ日付なしにする
    let paths: Vec<&str> = paths.iter().copied().filter(|p| p.chars().count() <= 1024 && !p.chars().any(char::is_control)).collect();
    let mut dates = HashMap::new();
    let mut failure = None;
    let started = std::time::Instant::now();
    for chunk in paths.chunks(DATE_BATCH) {
        if started.elapsed() >= DATE_BUDGET {
            break;
        }
        let body = json!({ "paths": chunk, "branch": repo.branch }).to_string();
        let result = match api.json("POST", "/api/gh/graphql", Some(&body)) {
            Ok(result) => result,
            Err(e) if e == LOGIN_NEEDED => return Err(e),
            Err(e) => {
                failure = Some(e);
                continue;
            }
        };
        let object = &result["data"]["repository"]["object"];
        for (i, path) in chunk.iter().enumerate() {
            if let Some(date) = object[format!("h{i}")]["nodes"][0]["committedDate"].as_str() {
                dates.insert(path.to_string(), date.to_string());
            }
        }
    }
    match failure {
        Some(e) if dates.is_empty() => Err(e),
        _ => Ok(dates),
    }
}

fn search(o: &Options) -> Result<()> {
    let terms = rank::terms(&o.words);
    if terms.is_empty() {
        return Err("探す言葉を付けてください: rootlore search 議事録".into());
    }
    let store = fresh_store(o.no_pull)?;
    let notes = store.notes_dir();
    let mut found = vec![];
    let mut docs = 0;
    let mut total_len = 0u64;
    for path in store.state.files.keys().filter(|p| p.starts_with(&o.prefix)) {
        let Ok(text) = fs::read_to_string(notes.join(path)) else { continue };
        let (len, hit) = rank::analyze(path, &text, &terms);
        docs += 1;
        total_len += len as u64;
        found.extend(hit);
    }
    // 当たった語の数、BM25 と題名・場所の加点の順（worker/search_rank.ts と同じ式）
    let ranked = rank::rank(found, docs, total_len, terms.len());
    let total = ranked.len();
    let mut pool: Vec<rank::Ranked> = ranked.into_iter().take(if o.sort_new { DATE_CANDIDATES } else { o.limit }).collect();
    let pooled = pool.len();
    // 更新日は、見せる分（新しい順なら候補）だけ GitHub に聞く。届かなくても探した結果は返す
    // --no-pull の関連順は、GitHub に問い合わせずに写しだけで答える（届かない場所でも待たない）。
    // 日付を聞くのは先頭の DATE_CANDIDATES 件まで（--limit を大きくしても、問い合わせは増えない）
    let ask = o.sort_new || !o.no_pull;
    let asked: Vec<&str> = pool.iter().take(DATE_CANDIDATES).map(|r| r.found.path.as_str()).collect();
    let dates = match store.state.repo.as_ref().filter(|_| ask && !asked.is_empty()).map(|repo| note_dates(repo, &asked)) {
        Some(Ok(dates)) => dates,
        Some(Err(e)) => {
            if o.sort_new {
                eprintln!("注意: 更新日を取れなかったので、関連順のまま出します（{e}）");
            }
            HashMap::new()
        }
        None => HashMap::new(),
    };
    if o.sort_new {
        // 更新日が取れなかったものは最後に（関連順のまま）
        pool.sort_by(|a, b| dates.get(&b.found.path).cmp(&dates.get(&a.found.path)));
    }
    pool.truncate(o.limit);
    let sort = if o.sort_new { "new" } else { "relevance" };
    if o.json {
        let items: Vec<Value> = pool
            .iter()
            .map(|r| {
                let hits: Vec<Value> = r.found.hits.iter().map(|(line, text)| json!({ "line": line, "text": text })).collect();
                let mut item = json!({ "path": r.found.path, "score": rank::round2(r.score), "matched": r.matched, "hits": hits });
                if let Some(updated) = dates.get(&r.found.path) {
                    item["updated"] = json!(updated);
                }
                if let Some(web) = note_web_link(&r.found.path) {
                    item["web"] = json!(web);
                }
                item
            })
            .collect();
        let mut out = json!({ "total": total, "sort": sort, "dated": if ask { json!(dates.len()) } else { Value::Null }, "results": items });
        if total > pool.len() {
            out["more"] = json!(total - pool.len());
        }
        println!("{out}");
    } else {
        for r in &pool {
            println!("{}", r.found.path);
            if let Some(updated) = dates.get(&r.found.path) {
                println!("  更新: {}", updated.get(..10).unwrap_or(updated));
            }
            if let Some(web) = note_web_link(&r.found.path) {
                println!("  Web: {web}");
            }
            for (line, text) in &r.found.hits {
                println!("  {line}: {text}");
            }
        }
        let mut summary = format!("{total} 件");
        if total > pool.len() {
            summary += &format!("（{} 件を表示。ほかに {} 件。言葉を足すか --prefix で絞れます）", pool.len(), total - pool.len());
        }
        if o.sort_new && total > pooled {
            summary += &format!("（新しい順は、関連順の上位 {pooled} 件の中で並べています）");
        }
        eprintln!("{summary}");
    }
    Ok(())
}

fn read(o: &Options) -> Result<()> {
    let name = note_name(o, "読むノートの場所を付けてください: rootlore read 0_AgentBrain/INDEX.md")?;
    let store = fresh_store(o.no_pull)?;
    if !store.state.files.contains_key(&name) {
        return Err(format!("ノートが見つかりません: {name}"));
    }
    let data = fs::read(store.notes_dir().join(&name)).map_err(|e| e.to_string())?;
    // UTF-8 でないノートを置き換え文字にして渡すと、それを直して送ったときに元の文字が壊れる
    let text = String::from_utf8(data.clone()).map_err(|_| format!("UTF-8 ではないノートは読めません: {name}"))?;
    // 履歴は、付けたときだけ GitHub に聞く（付けなければ、これまでどおり手元の写しだけで答える）
    let past = o.history.map(|n| note_history(&store, &name, n));
    if o.json {
        // sha は、このあと write --base に渡す（読んでから書くまでに GitHub で変わっても、気づける）。
        // 記録の版ではなく、読んだ中身から計算する（ほかの rootlore の取り込みと重なっても、本文と版がずれない）
        let mut out = json!({ "path": name, "sha": git_blob_sha(&data), "text": text });
        if let Some(web) = note_web_link(&name) {
            out["web"] = json!(web);
        }
        match &past {
            Some(Ok(list)) => {
                out["lastEdit"] = history::last_edit(list).unwrap_or(Value::Null);
                out["history"] = json!(list);
            }
            Some(Err(e)) => out["provenanceError"] = json!(e),
            None => {}
        }
        println!("{out}");
    } else {
        print!("{text}");
        // 末尾が改行でない本文の途中に、標準エラーの行が割り込まないよう、先に出し切る
        let _ = std::io::Write::flush(&mut std::io::stdout());
        // 本文はそのまま標準出力に出す（> ファイルや、パイプで使うため）。URL は標準エラーに出す
        if let Some(web) = note_web_link(&name) {
            eprintln!("Web: {web}");
        }
        match &past {
            Some(Ok(list)) if list.is_empty() => eprintln!("履歴: このパスで見つかったコミットはありません"),
            Some(Ok(list)) => {
                eprintln!("履歴（このパスでの履歴。名前を変える前は含みません。経路・書き手・モデルは書き手の自己申告）:");
                for entry in list {
                    eprintln!("{}", history::line(entry));
                }
            }
            Some(Err(e)) => eprintln!("履歴を取れませんでした（本文は読めています）: {e}"),
            None => {}
        }
    }
    Ok(())
}

/// ノートの履歴を GitHub から読む（read --history）。取れなければ理由を返す（read 自体は成功させる）
fn note_history(store: &Store, path: &str, count: usize) -> Result<Vec<Value>> {
    let repo = store.state.repo.as_ref().ok_or("接続先のリポジトリが分かりません（rootlore pull で取り込んでください）")?;
    let mut api = Api::new()?;
    api.agent = net::agent(&api.base, history::HISTORY_TIMEOUT).redirects(0).build();
    let body = json!({ "path": path, "branch": repo.branch, "first": count }).to_string();
    let response = api.json("POST", "/api/gh/graphql", Some(&body))?;
    if response["errors"].as_array().is_some_and(|e| e.iter().any(|e| e["type"] == "RATE_LIMITED")) {
        return Err("GitHub の利用上限に達しました。しばらく待ってから、もう一度試してください".into());
    }
    history::entries(&response).ok_or_else(|| "履歴を読めませんでした".to_string())
}

fn is_sha(text: &str) -> bool {
    text.len() == 40 && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn note_name(o: &Options, missing: &str) -> Result<String> {
    let path = o.words.first().ok_or(missing)?;
    Ok(if path.ends_with(".md") { path.clone() } else { format!("{path}.md") })
}

/// ノートを開くリンク。Mac アプリ用（rootlore://open?repo=…&page=…。読む側は desktop/src-tauri/src/page_link.rs）と、Web 用。
/// 日本語や空白は % で包む（チャットや端末で、リンクが途中で切れないように）
fn page_links(base: &str, repo: &Repo, path: &str) -> (String, String) {
    let app = format!("rootlore://open?repo={}/{}&page={}", path_segment(&repo.owner), path_segment(&repo.repo), encode_path(path));
    (app, web_url(base, path))
}

fn encode_path(path: &str) -> String {
    path.split('/').map(path_segment).collect::<Vec<_>>().join("/")
}

fn web_url(base: &str, path: &str) -> String {
    // 空の ROOTLORE_URL でも、ホストのない URL にならないように（Worker の noteWebUrl と同じ）
    let base = if base.trim().is_empty() { DEFAULT_BASE } else { base.trim_end_matches('/') };
    format!("{base}/v/{}", encode_path(path.strip_suffix(".md").unwrap_or(path)))
}

/// 読む・探す・書くの返事に添える、Web 版でそのノートを開く URL。リンクにできない名前（linkable.rs）には付けない。
/// 付ける先はまだあるノートだけ（このコマンドに、ノートを消す・名前を変える操作はない）。基準は ROOTLORE_URL（既定は本番）
fn note_web_link(path: &str) -> Option<String> {
    linkable::linkable(path).then(|| web_url(&base_url(), path))
}

fn link(o: &Options) -> Result<()> {
    let name = note_name(o, "リンクを出すノートの場所を付けてください: rootlore link 0_AgentBrain/INDEX.md")?;
    let store = fresh_store(o.no_pull)?;
    if !store.state.files.contains_key(&name) {
        return Err(format!("ノートが見つかりません: {name}"));
    }
    // 画面が別のページとして読む名前は、リンクにしない（開くと、違うノートが出る）
    if !linkable::linkable(&name) {
        return Err(format!("この名前のノートは、リンクで開けません（# @ $ | < > を含む名前や、「.2024」のように拡張子に見える終わり方は、画面が別のページとして読みます）: {name}"));
    }
    let repo = store.state.repo.as_ref().ok_or("接続中のリポジトリが分かりません")?;
    let (app, web) = page_links(&base_url(), repo, &name);
    if o.json {
        println!("{}", json!({ "path": name, "app": app, "web": web }));
    } else {
        println!("{app}\n{web}");
    }
    Ok(())
}

fn list(o: &Options) -> Result<()> {
    let store = fresh_store(o.no_pull)?;
    let paths: Vec<&String> = store.state.files.keys().filter(|p| p.starts_with(&o.prefix)).collect();
    if o.json {
        println!("{}", json!({ "total": paths.len(), "notes": paths }));
    } else {
        for p in paths {
            println!("{p}");
        }
    }
    Ok(())
}

fn status() -> Result<()> {
    let store = open_store().ok();
    let login = Api::new().and_then(|mut api| api.json("GET", "/.auth/me", None)).ok();
    println!("Rootlore: {}", base_url());
    match login.as_ref().and_then(|m| m["login"].as_str()) {
        Some(name) => println!("ログイン: {name}"),
        None => println!("ログイン: していません（rootlore login）"),
    }
    if let Some(store) = store {
        if let Some(repo) = &store.state.repo {
            println!("リポジトリ: {}/{}（{}）", repo.owner, repo.repo, repo.branch);
        }
        println!("ノート: {} 件", store.state.files.len());
        match store.state.synced_at {
            Some(t) => println!("最後に取り込んだ: {} 秒前", now_secs().saturating_sub(t)),
            None => println!("最後に取り込んだ: まだ"),
        }
        println!("写しの場所: {}", store.notes_dir().display());
    }
    Ok(())
}

// --- 書く ---

/** 1回で送れるノートの大きさ（Worker の MAX_FILE_BYTES と同じ） */
const MAX_NOTE_BYTES: usize = 1_048_576;
/** 食い違いが続いたときに、まとめ直す回数 */
const MAX_ROUNDS: usize = 3;
/** 食い違いのまとめを残したときの終了コード（AI やスクリプトが見分ける） */
const EXIT_CONFLICT: u8 = 3;

/** 書いた結果を、終了コードと一緒に返す */
struct Done {
    output: Value,
    conflict: bool,
}

enum Sent {
    Committed { commit: String, shas: HashMap<String, String> },
    /** GitHub で先に変わっていた。パス -> 今の SHA（消えていれば None） */
    Conflict(HashMap<String, Option<String>>),
}

fn stdin_text() -> Result<String> {
    let mut stdin = std::io::stdin();
    if stdin.is_terminal() {
        return Err("本文を標準入力で渡してください（例: echo 本文 | rootlore write メモ.md）".into());
    }
    let mut buf = vec![];
    stdin.read_to_end(&mut buf).map_err(|e| e.to_string())?;
    String::from_utf8(buf).map_err(|_| "本文が UTF-8 ではありません".into())
}

const BODY_TWICE: &str = "本文が --file と標準入力の両方にあります（何も書いていません）。どちらか1つにしてください: \
--file を使うなら標準入力にパイプやファイルをつながない（例: rootlore append 日記/メモ.md --file 本文.md < /dev/null）";

/// 標準入力にパイプかファイルがつながっているか。読まないので、入力を待って止まらない。
/// 端末と /dev/null は数えない。ソケットも数えない（AI のアプリはコマンドの標準入力を、本文のつもりのない
/// ソケットでつなぐことがあり、数えると --file がいつも断られる）
#[cfg(unix)]
fn stdin_is_piped() -> bool {
    use std::os::fd::AsFd;
    use std::os::unix::fs::FileTypeExt;
    let Ok(fd) = std::io::stdin().as_fd().try_clone_to_owned() else { return false };
    fs::File::from(fd).metadata().is_ok_and(|m| m.file_type().is_fifo() || m.is_file())
}

/// Windows では確かめない（--file を優先する）。端末かどうかしか分からず、< NUL でも「つながっている」に
/// なるので、数えると --file がいつも断られる
#[cfg(not(unix))]
fn stdin_is_piped() -> bool {
    false
}

fn file_text(file: &str) -> Result<String> {
    let buf = fs::read(file).map_err(|e| format!("--file のファイルを読めません（何も書いていません）: {file}: {e}"))?;
    String::from_utf8(buf).map_err(|_| format!("--file のファイルが UTF-8 ではありません（何も書いていません）: {file}"))
}

/// write と append の本文。--file があればそのファイルから、なければ標準入力から読む。
/// 両方あれば、どちらを書くか決められないので断る
fn body_text(o: &Options, stdin_piped: bool) -> Result<String> {
    match &o.file {
        None => stdin_text(),
        Some(_) if stdin_piped => Err(BODY_TWICE.into()),
        Some(file) => file_text(file),
    }
}

/// 送ったが、書けたかどうかの返事を受け取れなかった（send の Err の先頭に付く）
const SENT_UNKNOWN: &str = "書き込みの返事を受け取れませんでした";

/// 返事を受け取れなかったとき、GitHub から取り込み直して、ノートが送った本文の版になっているかを確かめる。
/// なっていれば、その版を返す（書けていた）。送り直すと、append では同じ本文が二重に足されるため
fn confirm_after_unknown(api: &mut Api, path: &str, text: &str, cause: String) -> Result<String> {
    let sent = git_blob_sha(text.as_bytes());
    let store = pull(api).map_err(|e| {
        format!("{cause}。GitHub に書けたか確かめられませんでした（{e}）。送り直す前に、rootlore pull のあと rootlore read で確かめてください")
    })?;
    if store.state.files.get(path) == Some(&sent) {
        eprintln!("注意: 返事は受け取れませんでしたが、GitHub には書けていました。");
        return Ok(sent);
    }
    Err(format!(
        "{cause}。GitHub のノートは送った本文になっていないので、書けていないと思います。ほかの人が続けて変えたこともあるので、rootlore read で確かめてから送り直してください"
    ))
}

/// 書き込みの来歴。--by・--model が、環境変数 ROOTLORE_ACTOR・ROOTLORE_MODEL より先。
/// 指定がなければ、書き手は付けない（CLI は人にも AI にも使われるので、人とは決めつけない）。環境変数が不正なら警告して付けない
fn writer_provenance(o: &Options) -> provenance::Provenance {
    let env = |name: &str| std::env::var(name).ok();
    let (by, warnings) = provenance::writer(o.by.as_deref(), o.model.as_deref(), env("ROOTLORE_ACTOR").as_deref(), env("ROOTLORE_MODEL").as_deref());
    for warning in warnings {
        eprintln!("注意: {warning}");
    }
    by
}

/// Worker の /api/gh/commit に送る。files は（場所、本文、読んだときの版）、deletions は（食い違いの写し、版）
fn send(api: &mut Api, files: &[(&str, &str, Option<&str>)], deletions: &[(&str, &str)], message: Option<&str>, by: &provenance::Provenance) -> Result<Sent> {
    // 手元の写しのリポジトリを添える。ログインし直して別のリポジトリを選んだあと、古い写しの版で
    // 新しいリポジトリに書かないよう、Worker が照合する（違えば 412 {"error":"repo"}）
    let expected = open_store().ok().and_then(|s| s.state.repo).map(|r| format!("{}/{}", r.owner, r.repo));
    send_to(api, files, deletions, message, expected.as_deref(), by)
}

/// send の本体。expected は、書くつもりのリポジトリ（owner/repo）。同期フォルダは写しではなく自分の設定のリポジトリを添える
fn send_to(api: &mut Api, files: &[(&str, &str, Option<&str>)], deletions: &[(&str, &str)], message: Option<&str>, expected: Option<&str>, by: &provenance::Provenance) -> Result<Sent> {
    for (path, text, _) in files {
        if text.len() > MAX_NOTE_BYTES {
            return Err(format!("大きすぎて送れません（1MB まで）: {path}"));
        }
    }
    let files: Vec<(&str, &[u8], Option<&str>)> = files.iter().map(|(p, t, b)| (*p, t.as_bytes(), *b)).collect();
    send_raw(api, &files, deletions, message, expected, false, by)
}

/// 送る本体。本文はバイト列（同期フォルダの添付も送る）。obsidian_config は同期フォルダが .obsidian/ を同期するときだけ付ける
/// （付けないときの要求は前と同じ）。大きさは呼ぶ側が確かめる
fn send_raw(
    api: &mut Api,
    files: &[(&str, &[u8], Option<&str>)],
    deletions: &[(&str, &str)],
    message: Option<&str>,
    expected: Option<&str>,
    obsidian_config: bool,
    by: &provenance::Provenance,
) -> Result<Sent> {
    let encode = |data: &[u8]| base64::engine::general_purpose::STANDARD.encode(data);
    let mut body = json!({
        "files": files.iter().map(|(p, d, b)| json!({ "path": p, "content": encode(d), "baseSha": b })).collect::<Vec<_>>(),
        "deletions": deletions.iter().map(|(p, b)| json!({ "path": p, "baseSha": b })).collect::<Vec<_>>(),
    });
    if let Some(m) = message {
        body["message"] = json!(m);
    }
    // 来歴。Worker が確かめ直して、コミットメッセージ末尾の trailer にする（古い Worker は無視する）
    body["provenance"] = by.to_json();
    if obsidian_config {
        body["obsidianConfig"] = json!(true);
    }
    let headers: Vec<(&str, &str)> = expected.map(|r| vec![("X-Rootlore-Repo", r)]).unwrap_or_default();
    let resp = api.call_allowing("POST", "/api/gh/commit", &headers, Some(&body.to_string()), Some(409)).map_err(|e| {
        if e.ends_with("HTTP 412") {
            return "開くリポジトリが切り替わっています。rootlore pull で取り込み直してから、もう一度送ってください".to_string();
        }
        // 送ったあとに切れた、Cloudflare が途中で打ち切った（500番台）なら、GitHub には書けていることがある
        let server_error = e.rsplit_once("HTTP ").is_some_and(|(_, code)| code.starts_with('5'));
        if e.starts_with("Rootlore に届きませんでした") || server_error {
            format!("{SENT_UNKNOWN}（{e}）")
        } else {
            e
        }
    })?;
    let status = resp.status();
    let value: Value = resp.into_json().map_err(|e| format!("{SENT_UNKNOWN}（返事を読めません: {e}）"))?;
    let entries = |key: &str| value[key].as_array().cloned().unwrap_or_default();
    if status == 409 {
        let current = entries("conflicts")
            .iter()
            .filter_map(|c| Some((c["path"].as_str()?.to_string(), c["sha"].as_str().map(str::to_string))))
            .collect();
        return Ok(Sent::Conflict(current));
    }
    let shas = entries("files")
        .iter()
        .filter_map(|f| Some((f["path"].as_str()?.to_string(), f["sha"].as_str()?.to_string())))
        .collect();
    let commit = value["commit"].as_str().ok_or("書き込みの返事にコミットがありません")?.to_string();
    Ok(Sent::Committed { commit, shas })
}

/// 送ったあとに、手元の写しも同じにする（次の取り込みを待たずに read で読める）。
/// written は（場所、本文、新しい版）、removed は消した写し
fn update_copy(written: &[(&str, &str, &str)], removed: &[&str]) -> Result<()> {
    let _lock = Lock::take(cache_root()?.join("pull.lock"), Duration::from_secs(600))?;
    let mut store = open_store()?;
    let notes = store.notes_dir();
    // 一覧が変わったので、次の取り込みでは必ず一覧を取り直す
    store.state.etag = None;
    for (path, _, _) in written {
        store.state.files.remove(*path);
    }
    for path in removed {
        store.state.files.remove(*path);
    }
    save_state(&store)?;
    for path in removed {
        let _ = fs::remove_file(notes.join(path));
    }
    for (path, text, sha) in written {
        write_atomic(&notes.join(path), text.as_bytes())?;
        store.state.files.insert(path.to_string(), sha.to_string());
    }
    save_state(&store)
}

/// GitHub に書けたあとの、手元の写しの更新。失敗しても書き込みは成り立っているので、注意だけ出す
/// （失敗として終わると、append を再実行して同じ本文を二重に足してしまう）
fn refresh_copy(written: &[(&str, &str, &str)], removed: &[&str]) {
    if let Err(e) = update_copy(written, removed) {
        eprintln!("注意: GitHub には書きましたが、手元の写しを更新できませんでした（{e}）。次の取り込みで直ります。");
    }
}

/// Git の blob SHA（"blob <長さ>\0" と中身の SHA-1）
fn git_blob_sha(data: &[u8]) -> String {
    let mut hasher = Sha1::new();
    hasher.update(format!("blob {}\0", data.len()).as_bytes());
    hasher.update(data);
    hasher.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// SHA の版の本文。手元の写しが同じ版なら、GitHub に聞かない
fn text_at(api: &mut Api, store: &Store, path: &str, sha: Option<&str>) -> Result<String> {
    let Some(sha) = sha else { return Ok(String::new()) };
    // 写しは、ほかの rootlore の取り込みで書き換わっていることがある。中身から版を計算して確かめる
    if let Ok(data) = fs::read(store.notes_dir().join(path)) {
        if git_blob_sha(&data) == sha {
            if let Ok(text) = String::from_utf8(data) {
                return Ok(text);
            }
        }
    }
    let repo = store.state.repo.clone().ok_or("接続中のリポジトリが分かりません")?;
    String::from_utf8(blob_bytes(api, &repo, sha)?).map_err(|_| format!("UTF-8 ではないノートは、まとめられません: {path}"))
}

/// 3方向でまとめる。ぶつかったら Err に印付きのまとめ（どちらの本文も全部入っている）
fn merge3(ancestor: &str, mine: &str, theirs: &str) -> std::result::Result<String, String> {
    diffy::merge(ancestor, mine, theirs).map_err(|marked| {
        marked
            .lines()
            .map(|line| match line {
                "<<<<<<< ours" => "<<<<<<< この変更",
                "||||||| original" => "||||||| 元の版",
                ">>>>>>> theirs" => ">>>>>>> GitHub の今の版",
                other => other,
            })
            .collect::<Vec<_>>()
            .join("\n")
            + if marked.ends_with('\n') { "\n" } else { "" }
    })
}

/// 日時（UTC）。例 20261104-153000
fn stamp(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rest = secs % 86_400;
    // 日数から年月日（Howard Hinnant の civil_from_days）
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}{m:02}{d:02}-{:02}{:02}{:02}", rest / 3600, rest / 60 % 60, rest % 60)
}

/// 食い違いの写しの場所。「日記/買い物.md」→「日記/買い物.conflicted-20261104-153000.md」
fn conflict_copy_name(path: &str, stamp: &str) -> String {
    format!("{}.conflicted-{stamp}.md", path.strip_suffix(".md").unwrap_or(path))
}

/// 食い違いの写しなら、元のノートの場所
fn conflict_original(path: &str) -> Option<String> {
    let stem = path.strip_suffix(".md")?;
    let (note, suffix) = stem.rsplit_once(".conflicted-")?;
    (!suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit() || b == b'-') && !note.ends_with('/') && !note.is_empty())
        .then(|| format!("{note}.md"))
}

fn check_writable(store: &Store, path: &str) -> Result<()> {
    if !is_note(path) {
        return Err(format!("書けない場所です（.md のノートだけ。隠しフォルダと Library/Std は除く）: {path}"));
    }
    if store.state.files.contains_key(path) {
        return Ok(());
    }
    // 手元に写せない名前は、GitHub に書けても Windows の写しに置けない
    if !local_name::storable_here(path) {
        return Err(format!("{}ので、書けません: {path}", local_name::NOT_STORABLE));
    }
    // 大文字小文字だけが違うノートを作ると、Mac や Windows の写しで片方が消える
    let mut seen = CaseSeen::default();
    for existing in store.state.files.keys() {
        seen.take(existing);
    }
    if !seen.take(path) {
        return Err(format!("大文字小文字だけが違うノートやフォルダがあるので、書けません: {path}"));
    }
    Ok(())
}

/// 書く前の写し。まだ取り込んでいなければ、取り込む（読んでいないので、版は「新しいノート」になる）
fn store_for_write(api: &mut Api) -> Result<Store> {
    match open_store() {
        Ok(store) if store.state.repo.is_some() => Ok(store),
        _ => pull(api),
    }
}

fn write(o: &Options, append: bool) -> Result<Done> {
    let path = note_name(o, "書くノートの場所を付けてください: rootlore write 日記/メモ.md")?;
    let input = body_text(o, o.file.is_some() && stdin_is_piped())?;
    let result = write_inner(o, append, &path, &input);
    if o.file.is_some() {
        // 本文は --file のファイルに残っている
        return result;
    }
    // 本文は標準入力でしか渡されていない。送れずに終わるときは、この PC に残して場所を知らせる
    result.map_err(|e| match keep_locally(&path, &input, now_secs()) {
        Ok(file) => format!("{e}\n送ろうとした本文はこの PC に残しました: {}", file.display()),
        Err(_) => e,
    })
}

fn write_inner(o: &Options, append: bool, path: &str, input: &str) -> Result<Done> {
    let path = path.to_string();
    let mut api = Api::new()?;
    let by = writer_provenance(o);
    let store = store_for_write(&mut api)?;
    check_writable(&store, &path)?;
    // 読んだときの版。ここでは取り込まない（取り込むと、読んでからの GitHub の変更に気づけなくなる）。
    // 本文を丸ごと書くときは、手元の写しの版で代わりにしない（読んだあとに、ほかの rootlore が写しを新しくしていると、
    // その間の GitHub の変更を消してしまう）。足すだけなら、どの版に足しても最新の末尾に足し直すので、写しの版でよい
    let mut base: Option<String> = match (&o.base, append) {
        (Some(base), _) => base.clone(),
        (None, true) => store.state.files.get(&path).cloned(),
        (None, false) if store.state.files.contains_key(&path) => {
            return Err(format!(
                "このノートはもうあります。読んだときの版を --base で付けてください（rootlore read {path} --json の sha）"
            ))
        }
        (None, false) => None,
    };
    let mut merged = false;
    let message = o.message.as_deref();

    let mut text = if append {
        let current = text_at(&mut api, &store, &path, base.as_deref())?;
        join_append(&current, input)
    } else {
        input.to_string()
    };
    for _ in 0..MAX_ROUNDS {
        let sent = match send(&mut api, &[(&path, &text, base.as_deref())], &[], message, &by) {
            Ok(sent) => sent,
            Err(e) if e.starts_with(SENT_UNKNOWN) => {
                let sha = confirm_after_unknown(&mut api, &path, &text, e)?;
                let status = if merged { "merged" } else { "committed" };
                return Ok(Done { output: json!({ "status": status, "path": path, "sha": sha, "commit": null }), conflict: false });
            }
            Err(e) => return Err(e),
        };
        match sent {
            Sent::Committed { commit, shas } => {
                let sha = shas.get(&path).cloned().ok_or("書き込みの返事に版がありません")?;
                refresh_copy(&[(&path, &text, &sha)], &[]);
                let status = if merged { "merged" } else { "committed" };
                return Ok(Done { output: json!({ "status": status, "path": path, "sha": sha, "commit": commit }), conflict: false });
            }
            Sent::Conflict(current) => {
                let now = current.get(&path).cloned().flatten();
                let theirs = text_at(&mut api, &store, &path, now.as_deref())?;
                if append {
                    // 足すだけなら、最新の末尾に足し直せばよい
                    text = join_append(&theirs, input);
                } else {
                    let ancestor = text_at(&mut api, &store, &path, base.as_deref())?;
                    match merge3(&ancestor, &text, &theirs) {
                        Ok(result) => text = result,
                        Err(marked) => return save_conflict(&mut api, &path, now, &marked, message, &by),
                    }
                    merged = true;
                }
                base = now;
            }
        }
    }
    Err(format!("GitHub で続けて変わったので、書けませんでした。少し待って、もう一度試してください: {path}"))
}

fn join_append(current: &str, addition: &str) -> String {
    if current.is_empty() || current.ends_with('\n') {
        format!("{current}{addition}")
    } else {
        format!("{current}\n{addition}")
    }
}

/// GitHub に残せない本文を、この PC に残す。名前に乱数を付け、すでにあるファイルは置き換えない
fn keep_locally(path: &str, text: &str, now: u64) -> Result<PathBuf> {
    keep_in(&private_dir(cache_root()?.join("recovered"))?, path, text.as_bytes(), now, false)
}

/// keep_locally の本体。dir に「ノート名.日時-乱数.md」として残す。keep_extension は同期フォルダから（添付などを、もとの拡張子のまま残す）
fn keep_in(dir: &Path, path: &str, data: &[u8], now: u64, keep_extension: bool) -> Result<PathBuf> {
    let file_name = path.rsplit('/').next().unwrap_or(path);
    let (name, extension) = match file_name.rsplit_once('.') {
        Some((stem, extension)) if keep_extension && !stem.is_empty() && extension != "md" => (stem, extension),
        _ => (file_name.trim_end_matches(".md"), "md"),
    };
    // Windows で作れない名前のノートでも、本文は必ず残す（名前だけ置ける形に替える）
    let name = local_name::local_file_stem(name);
    for _ in 0..5 {
        let file = dir.join(format!("{name}.{}-{}.{extension}", stamp(now), random_hex(4)));
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        match opts.open(&file) {
            Ok(mut f) => {
                std::io::Write::write_all(&mut f, data).map_err(|e| format!("{}: {e}", file.display()))?;
                return Ok(file);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("{}: {e}", file.display())),
        }
    }
    Err("この PC に残すファイルを作れませんでした".into())
}

/// GitHub のノートには触らず、印付きのまとめを隣の写しに残す
fn save_conflict(api: &mut Api, path: &str, theirs_sha: Option<String>, marked: &str, message: Option<&str>, by: &provenance::Provenance) -> Result<Done> {
    let now = now_secs();
    // GitHub に残せなければ（大きすぎる、送れない）、この PC に残して場所を知らせる。本文は標準入力でしか渡されていないので、なくさない
    let keep_here = |reason: String| -> Result<Done> {
        let file = keep_locally(path, marked, now)?;
        eprintln!("注意: まとめを GitHub に残せませんでした（{reason}）。");
        Ok(Done {
            output: json!({ "status": "conflicted", "path": path, "sha": theirs_sha, "conflictCopy": null, "recovered": file.display().to_string() }),
            conflict: true,
        })
    };
    if marked.len() > MAX_NOTE_BYTES {
        return keep_here("1MB を超えます".into());
    }
    for n in 0..5u64 {
        let copy = conflict_copy_name(path, &stamp(now + n));
        let note = format!("Rootlore: {} の食い違いを残す", path.rsplit('/').next().unwrap_or(path).trim_end_matches(".md"));
        let sent = match send(api, &[(&copy, marked, None)], &[], Some(message.unwrap_or(&note)), by) {
            Ok(sent) => sent,
            Err(e) => return keep_here(e),
        };
        match sent {
            Sent::Committed { commit, shas } => {
                let sha = shas.get(&copy).cloned().ok_or("書き込みの返事に版がありません")?;
                refresh_copy(&[(&copy, marked, &sha)], &[]);
                return Ok(Done {
                    output: json!({
                        "status": "conflicted",
                        "path": path,
                        "sha": theirs_sha,
                        "conflictCopy": copy,
                        "commit": commit,
                    }),
                    conflict: true,
                });
            }
            // 同じ名前の写しがもうある（同じ秒に2回ぶつかった）。名前を変える
            Sent::Conflict(_) => continue,
        }
    }
    keep_here("同じ名前の写しが続けてありました".into())
}

struct ConflictEntry {
    note: String,
    note_sha: Option<String>,
    copy: String,
    copy_sha: String,
}

fn conflict_entries(store: &Store) -> Vec<ConflictEntry> {
    store
        .state
        .files
        .iter()
        .filter_map(|(path, sha)| {
            let note = conflict_original(path)?;
            Some(ConflictEntry { note_sha: store.state.files.get(&note).cloned(), note, copy: path.clone(), copy_sha: sha.clone() })
        })
        .collect()
}

fn conflicts(o: &Options) -> Result<()> {
    // 同期フォルダ（rootlore sync）の食い違いも添える。写しを取り込めなくても、こちらは出す
    // 写しを取り込めなかったときも同期フォルダの分は出し、最後に失敗として終える（写しに食い違いがないと読み違えないように）
    let folder = sync::folder_conflicts();
    let (store, cache_error) = match fresh_store(o.no_pull) {
        Ok(store) => (Some(store), None),
        Err(e) if !folder.is_empty() => (None, Some(e)),
        Err(e) => return Err(e),
    };
    let entries = store.as_ref().map(conflict_entries).unwrap_or_default();
    if o.json {
        let items: Vec<Value> = entries
            .iter()
            .map(|e| json!({ "note": e.note, "noteSha": e.note_sha, "copy": e.copy, "copySha": e.copy_sha }))
            .collect();
        let synced: Vec<Value> = folder.iter().map(|(note, copy, file)| json!({ "note": note, "copy": copy, "file": file })).collect();
        let mut out = json!({ "total": items.len(), "conflicts": items, "syncFolder": synced });
        if cache_error.is_some() {
            out["cacheError"] = json!(true);
        }
        println!("{out}");
    } else {
        for e in &entries {
            println!("{}（版 {}）\n  まとめ: {}@{}", e.note, e.note_sha.as_deref().unwrap_or("new"), e.copy, e.copy_sha);
        }
        eprintln!("{} 件", entries.len());
        if !folder.is_empty() {
            println!("同期フォルダの食い違い（元のファイルを直して、写しを消すと解消）:");
            for (note, _, file) in &folder {
                println!("{note}\n  写し: {}", file.display());
            }
            eprintln!("同期フォルダ: {} 件", folder.len());
        }
    }
    match cache_error {
        Some(e) => Err(e),
        None => Ok(()),
    }
}

fn resolve(o: &Options) -> Result<Done> {
    let path = note_name(o, "直すノートの場所を付けてください: rootlore resolve 日記/メモ.md")?;
    let text = stdin_text()?;
    let mut api = Api::new()?;
    let by = writer_provenance(o);
    // conflicts で見た写しの版で送る（そのあと GitHub で変わっていれば、断られる）
    let store = store_for_write(&mut api)?;
    check_writable(&store, &path)?;
    let entries: Vec<ConflictEntry> = conflict_entries(&store).into_iter().filter(|e| e.note == path).collect();
    if entries.is_empty() {
        return Err(format!("このノートの食い違いはありません（rootlore conflicts で一覧）: {path}"));
    }
    // 消すのは、読んで直した写しだけ（直している間に増えた写しは、読んでいないので消さない）
    if o.copies.is_empty() {
        let list: Vec<String> = entries.iter().map(|e| format!("  --copy {}@{}", e.copy, e.copy_sha)).collect();
        return Err(format!("読んで直した食い違いの写しを --copy で指定してください:\n{}", list.join("\n")));
    }
    let Some(base) = o.base.clone() else {
        return Err(format!("読んだときのノートの版を --base で付けてください（rootlore conflicts --json の noteSha。ノートがなければ new）: {path}"));
    };
    // 消す写しの版は、読んだときのもの（手元の写しの版を使うと、読んだあとに GitHub で書き足された写しまで消してしまう）
    let mut deletions: Vec<(&str, &str)> = vec![];
    for (copy, sha) in &o.copies {
        if conflict_original(copy).as_deref() != Some(path.as_str()) {
            return Err(format!("このノートの食い違いの写しではありません: {copy}"));
        }
        if !deletions.iter().any(|(c, _)| c == copy) {
            deletions.push((copy.as_str(), sha.as_str()));
        }
    }
    let name = path.rsplit('/').next().unwrap_or(&path).trim_end_matches(".md").to_string();
    let message = o.message.clone().unwrap_or_else(|| format!("Rootlore: {name} の食い違いを直す"));
    // 直した本文は標準入力でしか渡されていない。送れずに終わるときは、この PC に残して場所を知らせる
    let keep = |e: String, text: &str| match keep_locally(&path, text, now_secs()) {
        Ok(file) => format!("{e}\n直した本文はこの PC に残しました: {}", file.display()),
        Err(_) => e,
    };
    let mut text = text;
    let mut base = base;
    for _ in 0..MAX_ROUNDS {
        let sent = match send(&mut api, &[(&path, &text, base.as_deref())], &deletions, Some(&message), &by) {
            Ok(sent) => sent,
            Err(e) if e.starts_with(SENT_UNKNOWN) => {
                // ノートと写しの削除は1つのコミットなので、ノートが直した本文になっていれば、写しも消えている
                let sha = confirm_after_unknown(&mut api, &path, &text, e).map_err(|e| keep(e, &text))?;
                let removed: Vec<&str> = deletions.iter().map(|(p, _)| *p).collect();
                return Ok(Done { output: json!({ "status": "resolved", "path": path, "sha": sha, "commit": null, "removed": removed }), conflict: false });
            }
            Err(e) => return Err(keep(e, &text)),
        };
        let current = match sent {
            Sent::Committed { commit, shas } => {
                let sha = shas.get(&path).cloned().ok_or("書き込みの返事に版がありません")?;
                let removed: Vec<&str> = deletions.iter().map(|(p, _)| *p).collect();
                refresh_copy(&[(&path, &text, &sha)], &removed);
                return Ok(Done { output: json!({ "status": "resolved", "path": path, "sha": sha, "commit": commit, "removed": removed }), conflict: false });
            }
            Sent::Conflict(current) => current,
        };
        // 読んだ写しが変わった（書き足された）。読んでいない中身を消すことになるので、まとめずに止める
        if deletions.iter().any(|(copy, _)| current.contains_key(*copy)) {
            return Err(keep(
                format!("直している間に、GitHub で食い違いの写しが変わりました。rootlore conflicts で読み直してから、もう一度直してください: {path}"),
                &text,
            ));
        }
        // ノートだけが変わった。ふつうの書き込みと同じく3方向でまとめ、ぶつかったら新しい写しに残す
        let now = current.get(&path).cloned().flatten();
        let ancestor = text_at(&mut api, &store, &path, base.as_deref()).map_err(|e| keep(e, &text))?;
        let theirs = text_at(&mut api, &store, &path, now.as_deref()).map_err(|e| keep(e, &text))?;
        match merge3(&ancestor, &text, &theirs) {
            Ok(result) => text = result,
            Err(marked) => return save_conflict(&mut api, &path, now, &marked, o.message.as_deref(), &by),
        }
        base = now;
    }
    Err(keep(format!("GitHub で続けて変わったので、書けませんでした。少し待って、もう一度試してください: {path}"), &text))
}

fn print_done(done: &Done, json_out: bool) {
    if json_out {
        println!("{}", done.output);
        return;
    }
    let path = done.output["path"].as_str().unwrap_or("");
    let web_line = || {
        if let Some(web) = done.output["web"].as_str() {
            println!("Web: {web}");
        }
    };
    match done.output["status"].as_str() {
        Some("committed") => {
            println!("書きました: {path}");
            web_line();
        }
        Some("merged") => {
            println!("GitHub の変更とまとめて書きました: {path}");
            web_line();
        }
        Some("resolved") => {
            println!("食い違いを直しました: {path}");
            web_line();
        }
        _ => {
            println!("GitHub のノートと同じ所が食い違ったので、ノートはそのままにして、まとめを残しました。");
            if let Some(file) = done.output["recovered"].as_str() {
                println!("  ノート: {path}\n  まとめ（この PC）: {file}");
                println!("  まとめを読んで直し、rootlore write {path} --base <GitHub の今の版> で送ってください。");
            } else {
                println!("  ノート: {path}\n  まとめ: {}", done.output["conflictCopy"].as_str().unwrap_or(""));
                println!("  rootlore conflicts で版を確かめ、直した本文を rootlore resolve {path} --base <版> --copy <写し@版> で送ってください。");
            }
        }
    }
}


const HELP: &str = "rootlore — Rootlore の CLI。GitHub が正本の Vault を読む・探す・書く

使い方:
  rootlore login                 ふだんのブラウザでログインする
  rootlore login --headless      ブラウザが別の PC にあるとき。URL を開いてログインし、最後に開けなかったページの URL を貼る
  rootlore logout                この PC のログインを消す
  rootlore search <言葉…>        取り込んでから探す（空白で区切ると、多くの語に当たったノートが先頭。区切り記号・全半角・大文字小文字・かなの違いは同じ扱い）
  rootlore read <場所> [--history [N]]  取り込んでから読む（例: 0_AgentBrain/INDEX.md）。Web 版で開く URL は標準エラーに「Web: …」と出す（--json は web）。
                                 --history を付けると、そのノートの直近 N 件（標準 5、最大 20）の履歴を GitHub から読み、標準エラーに出す
                                 （--json は lastEdit と history。取れなければ provenanceError を添えて、本文はそのまま返す）。N は --history の直後に書く
  rootlore list                  ノートの場所の一覧
  rootlore link <場所>           ノートを開くリンクを出す（1行目: Mac アプリで開く rootlore://…、2行目: Web の URL）
  rootlore pull                  取り込むだけ
  rootlore status                ログイン、ノートの件数、写しの場所
  rootlore path                  写しの場所（rg などで直接探すとき。読むだけにすること）
  rootlore update                配布中の新しい版に入れ替える（アプリに入っている rootlore はアプリの更新で新しくなる）

同期フォルダ（Obsidian などで開くフォルダを GitHub とそろえる。写しとは別のフォルダ。ノート・.canvas・画像と PDF を扱う）:
  rootlore sync init <フォルダ> [--dry-run [--json]] [--force] [--progress-json]  同期を始める。--dry-run は一致・手元のみ・GitHub のみ・食い違いを見せるだけ（--json で件数を JSON に）。--progress-json は取り込みの進み具合を1行ずつ JSON で出す
  rootlore sync once             1回そろえる（手元の変更・削除・名前の変更を送り、GitHub の変更を取り込む。同じ所の食い違いは
                                 .conflicted-日時 の写しに残し、終了コード 3。画像や PDF は両方の版を残す）
  rootlore sync status [--json]  同期の状態（未解消の食い違いがあれば終了コード 3）
  rootlore sync run              同期を動かし続ける（変更を見張って2〜10秒でまとめて送り、60秒ごとに取り込む。5分ごとに全体を読み直す）
  rootlore sync install          ログインしたら sync run が動くように登録し、今すぐ動かす（macOS と Windows。ログは
                                 macOS ~/Library/Logs/Rootlore/sync.log、Windows %LOCALAPPDATA%\\jp.hibachi.rootlore\\logs\\sync.log）
  rootlore sync uninstall        自動起動から外して止める
  rootlore sync pause / resume   常駐の同期を一時停止する / 再開する
  rootlore sync config --interval 秒  常駐が取り込む間隔（既定 60、最短 30）
  rootlore sync config --obsidian on|off [--allow-public]  .obsidian/ の設定（許可したものだけ）も同期する。既定は off。
                                 Public のリポジトリでは断る（--allow-public でも plugins/*/data.json は送らない）
  rootlore sync confirm-deletes  一度に多く消えたので止めた削除（20 件超、4 件以上で 10% 超、または全部）を、GitHub からも消す
  rootlore sync restore          止めた削除を取り消し、GitHub の版を手元に戻す

書く（本文は標準入力か --file で渡す）:
  rootlore write <場所> --base <版>  ノートを丸ごと書く。版は read --json の sha（まだないノートは --base new か省く）
  rootlore append <場所>         ノートの末尾に足す（GitHub で先に変わっていても、最新の末尾に足す）
  rootlore append <場所> --file <ファイル>  本文をファイルから読む（write も同じ）
  rootlore conflicts             食い違いの一覧（ノートと、印付きのまとめを残した写し。同期フォルダの食い違いも添える）
  rootlore resolve <場所> --base <版> --copy <写し@版>  直した本文を送り、読んだ食い違いの写しを消す

  write で GitHub が先に変わっていたら、3方向でまとめて送る。同じ所がぶつかったときは、GitHub のノートは
  そのままにして、印（<<<<<<< 〜 >>>>>>>）付きのまとめを「ノート名.conflicted-日時.md」に残し、終了コード 3 で終わる。
  conflicts で版を確かめて読み、直した本文を resolve で送る（--copy に、読んだ写しを1つずつ付ける）。
  まとめが大きすぎるなどで GitHub に残せないときは、この PC に残して場所を知らせる（同じく終了コード 3）。

オプション:
  --limit N    search の件数（標準 20）
  --sort new   search を、ノートの最終更新（GitHub の履歴）が新しい順にする（標準は関連順。関連順の上位 100 件の中で並べる）。結果には更新日を出す
  --prefix P   フォルダで絞る（例: 0_AgentBrain/）
  --history [N] read で、そのノートの履歴（日時・経路・書き手・モデル・見出し）を N 件（標準 5、最大 20）出す。このパスでの履歴で、名前を変える前は含まない。
               経路・書き手・モデルは書き手の自己申告（GitHub のコミットの Rootlore-Via・Actor・Model）。付けないときは何も変わらず、通信もしない
  --json       機械が読む形で出す
  --no-pull    取り込まずに、前回の写しで答える（最後の取り込みから30秒以内も、取り込まない）。search の関連順では、更新日も GitHub に聞かない。search の関連順では、更新日も GitHub に聞かない
  --base SHA   読んだときの版（read --json の sha。まだないノートは new）。append では省ける
  --message M  コミットの説明（1行）
  --by NAME    write・append・resolve の書き手の名前。GitHub の履歴に Rootlore-Actor として残る（環境変数 ROOTLORE_ACTOR でも指定できる。--by が先）
  --model ID   write・append・resolve のモデルの ID（例: claude-opus-5-6）。履歴に Rootlore-Model として残る（環境変数 ROOTLORE_MODEL でも指定できる）
  --copy P@SHA resolve で消す食い違いの写しと、読んだときの版（いくつでも）
  --file F     write・append の本文を、標準入力の代わりにファイル F から読む。標準入力にもパイプや
               ファイルがつながっていたら、どちらを書くか決められないのでエラー（何も書かない。
               macOS と Linux。Windows では確かめず、ファイルを使う）
  --help, -h   この使い方を出す（どのコマンドに付けても、何も書かずに終わる）
  --           これより後ろは、- で始まっても場所や言葉として読む（例: rootlore read -- -メモ.md）
  ほかの - で始まる引数はエラーにして、何も書かずに終わる（ノートの場所としては扱わない）

読む・探す・書く（write・append・resolve）の返事には、Web 版でそのノートを開く URL を添える（--json は web。search は1件ごと）。
画面が別のページとして読む名前のノートには付けない。URL の基準は ROOTLORE_URL（既定 https://rootlore.app）。

環境変数:
  ROOTLORE_URL               接続先と、返事に添える Web の URL の基準（既定 https://rootlore.app）
  ROOTLORE_NO_UPDATE_CHECK   付けると、新しい版の確認（1日1回、結果のあとに1行の知らせ）をしない
  ROOTLORE_ACTOR / ROOTLORE_MODEL  write・append・resolve の書き手とモデル（--by・--model が先）。履歴に残る
  HTTPS_PROXY / https_proxy  プロキシを通す（NO_PROXY / no_proxy に合う宛先は通さない）
";

fn run(args: Vec<String>) -> Result<()> {
    let command = args.first().map(String::as_str).unwrap_or("help");
    let rest = &args[args.len().min(1)..];
    match command {
        "login" => login(rest),
        "sync" => sync::run(rest),
        "search" | "read" | "list" | "link" | "conflicts" | "write" | "append" | "resolve" | "logout" | "pull" | "status"
        | "update" | "path" => {
            let o = command_options(command, rest)?;
            if o.help {
                print!("{HELP}");
                return Ok(());
            }
            let done = match command {
                "search" => return search(&o),
                "read" => return read(&o),
                "list" => return list(&o),
                "link" => return link(&o),
                "conflicts" => return conflicts(&o),
                "logout" => {
                    let _ = fs::remove_file(session_path()?);
                    println!("この PC のログインを消しました。");
                    return Ok(());
                }
                "pull" => {
                    let store = pull(&mut Api::new()?)?;
                    println!("{} 件", store.state.files.len());
                    return Ok(());
                }
                "status" => return status(),
                "update" => {
                    if update::run()? {
                        sync::after_update();
                    }
                    return Ok(());
                }
                "path" => {
                    println!("{}", open_store()?.notes_dir().display());
                    return Ok(());
                }
                "resolve" => resolve(&o)?,
                _ => write(&o, command == "append")?,
            };
            let mut done = done;
            if let Some(web) = done.output["path"].as_str().and_then(note_web_link) {
                done.output["web"] = json!(web);
            }
            print_done(&done, o.json);
            if done.conflict {
                std::process::exit(EXIT_CONFLICT as i32);
            }
            Ok(())
        }
        "help" | "--help" | "-h" => {
            print!("{HELP}");
            Ok(())
        }
        "--version" | "-V" => {
            println!("rootlore {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        other if other.starts_with('-') => Err(format!("知らないオプションです: {other}（何も書いていません。使い方は rootlore --help）")),
        other => Err(format!("知らないコマンドです: {other}（rootlore help）")),
    }
}

/// 新しい版の知らせを添えるコマンドか。読む・探す系だけで、--json と --help のときは添えない
fn update_hint_wanted(args: &[String]) -> bool {
    matches!(args.first().map(String::as_str), Some("search" | "read" | "list" | "link" | "status" | "pull" | "conflicts"))
        && !args.iter().any(|a| matches!(a.as_str(), "--json" | "--help" | "-h"))
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let wants_update_hint = update_hint_wanted(&args);
    match run(args) {
        Ok(()) => {
            // 結果のあとに1行だけ。標準エラーに出し、標準出力（--json や本文）には混ぜない。失敗しても結果はそのまま
            if wants_update_hint {
                if let Some(line) = cache_root().ok().and_then(|dir| update::hint(&dir, now_secs())) {
                    eprintln!("{line}");
                }
            }
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("rootlore: {e}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::is_note;

    #[test]
    fn notes_must_stay_inside_the_copy() {
        assert!(is_note("0_AgentBrain/INDEX.md"));
        assert!(is_note("日記/2026 11#3?.md"));
        for bad in ["C:\\Users\\Alice\\report.md", "C:report.md", "a\\..\\..\\b.md", "a/../b.md", "/etc/x.md", ".obsidian/x.md", "a//b.md", "Library/Std/x.md", "a/b.txt"] {
            assert!(!is_note(bad), "{bad}");
        }
    }
}

#[cfg(test)]
mod refresh_tests {
    use super::{refresh_failure, LOGIN_NEEDED};

    #[test]
    fn only_a_rejected_login_asks_to_log_in_again() {
        // (HTTP の状態, 本文, ログインし直しか)
        let cases = [
            (401, r#"{"error":"login"}"#, true),
            (401, "", true),
            (400, r#"{"error":"invalid_grant"}"#, true),
            (403, "", true),
            // Worker が GitHub に届かなかった（Cookie は残っている）
            (401, r#"{"error":"refresh"}"#, false),
            // Worker や Cloudflare の一時的な障害
            (500, "", false),
            (502, "<html>Bad Gateway</html>", false),
            (503, r#"{"error":"login"}"#, false),
            (504, "", false),
            (429, "", false),
            (408, "", false),
        ];
        for (code, body, login) in cases {
            let got = refresh_failure(code, body);
            assert_eq!(got == LOGIN_NEEDED, login, "{code} {body}: {got}");
            if !login {
                assert!(got.contains(&format!("HTTP {code}")), "{got}");
            }
        }
    }
}

#[cfg(test)]
mod segment_tests {
    use super::path_segment;

    #[test]
    fn branch_names_become_one_url_segment() {
        assert_eq!(path_segment("main"), "main");
        assert_eq!(path_segment("feature/cli"), "feature%2Fcli");
        assert_eq!(path_segment("日本"), "%E6%97%A5%E6%9C%AC");
    }
}

#[cfg(test)]
mod link_tests {
    use super::{note_web_link, page_links, web_url, Repo};

    #[test]
    fn links_open_the_note_in_the_app_and_on_the_web() {
        let repo = Repo { owner: "me".into(), repo: "notes".into(), branch: "main".into() };
        let (app, web) = page_links("https://rootlore.app", &repo, "2_Areas/会社/事業 計画?100%+A&B=C.md");
        // desktop/src-tauri/src/page_link.rs のテストが、同じリンクを読めることを確かめている
        assert_eq!(app, "rootlore://open?repo=me/notes&page=2_Areas/%E4%BC%9A%E7%A4%BE/%E4%BA%8B%E6%A5%AD%20%E8%A8%88%E7%94%BB%3F100%25%2BA%26B%3DC.md");
        assert_eq!(web, "https://rootlore.app/v/2_Areas/%E4%BC%9A%E7%A4%BE/%E4%BA%8B%E6%A5%AD%20%E8%A8%88%E7%94%BB%3F100%25%2BA%26B%3DC");
        // worker/note_link.test.ts が、同じ入力から同じ URL ができることを確かめている
        assert_eq!(web_url("https://rootlore.app", "it's (a) note!.md"), "https://rootlore.app/v/it%27s%20%28a%29%20note%21");
        assert_eq!(web_url("http://127.0.0.1:8790", "日記/メモ.md"), "http://127.0.0.1:8790/v/%E6%97%A5%E8%A8%98/%E3%83%A1%E3%83%A2");
    }

    #[test]
    fn an_empty_base_falls_back_to_production() {
        assert_eq!(web_url("", "INDEX.md"), "https://rootlore.app/v/INDEX");
    }

    #[test]
    fn replies_carry_no_url_for_a_name_the_screen_would_read_as_another_page() {
        // 基準の URL は環境変数 ROOTLORE_URL で変わるので、付く・付かないだけを見る
        assert!(note_web_link("日記/メモ.md").is_some_and(|url| url.contains("/v/")));
        for path in ["案#1.md", "api/x.md", "メモ.2024.md", "メモ"] {
            assert_eq!(note_web_link(path), None, "{path}");
        }
    }
}

/// 大文字小文字を区別しないファイルシステム（Mac、Windows）で、同じ場所になってしまうノートを見つける。
/// ファイルどうし（A.md と a.md）だけでなく、ファイルとフォルダ（A.md と a.md/b.md）の重なりも見る
#[derive(Default)]
struct CaseSeen {
    files: HashSet<String>,
    dirs: HashSet<String>,
}

impl CaseSeen {
    /// 重ならなければ覚えて true
    fn take(&mut self, path: &str) -> bool {
        let lower = path.to_lowercase();
        let parents: Vec<String> = lower.match_indices('/').map(|(i, _)| lower[..i].to_string()).collect();
        if self.files.contains(&lower) || self.dirs.contains(&lower) || parents.iter().any(|p| self.files.contains(p)) {
            return false;
        }
        self.files.insert(lower);
        self.dirs.extend(parents);
        true
    }
}

#[cfg(test)]
mod case_tests {
    use super::CaseSeen;

    #[test]
    fn notes_that_would_share_a_place_are_skipped() {
        let mut seen = CaseSeen::default();
        assert!(seen.take("A.md"));
        assert!(!seen.take("a.md"));
        assert!(!seen.take("a.md/b.md"));
        assert!(seen.take("Notes/x.md"));
        assert!(seen.take("notes/y.md"));
        assert!(!seen.take("NOTES"));
        assert!(!seen.take("notes/X.md"));
    }
}

#[cfg(test)]
mod write_tests {
    use super::{conflict_copy_name, conflict_original, git_blob_sha, join_append, merge3, stamp};

    #[test]
    fn blob_sha_matches_git_hash_object() {
        // printf 'hello\n' | git hash-object --stdin
        assert_eq!(git_blob_sha(b"hello
"), "ce013625030ba8dba906f756967f9e9ca394464a");
        assert_eq!(git_blob_sha(b""), "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391");
    }

    #[test]
    fn stamps_are_utc_date_and_time() {
        assert_eq!(stamp(0), "19700101-000000");
        assert_eq!(stamp(1_793_806_200), "20261104-153000");
        assert_eq!(stamp(951_782_400), "20000229-000000");
    }

    #[test]
    fn conflict_copies_point_back_to_their_note() {
        let copy = conflict_copy_name("日記/買い物.md", "20261104-153000");
        assert_eq!(copy, "日記/買い物.conflicted-20261104-153000.md");
        assert_eq!(conflict_original(&copy).as_deref(), Some("日記/買い物.md"));
        assert_eq!(conflict_original("日記/買い物.md"), None);
        assert_eq!(conflict_original("a.conflicted-.md"), None);
        assert_eq!(conflict_original("a.conflicted-x1.md"), None);
        assert_eq!(conflict_original(".conflicted-1.md"), None);
        // 名前が .md.md のノートの写しは、.md のノートと取り違えない
        assert_eq!(conflict_original(&conflict_copy_name("a.md.md", "1")).as_deref(), Some("a.md.md"));
    }

    #[test]
    fn changes_in_different_places_merge() {
        let base = "a\nb\nc\nd\ne\n";
        assert_eq!(merge3(base, "A\nb\nc\nd\ne\n", "a\nb\nc\nd\nE\n").unwrap(), "A\nb\nc\nd\nE\n");
    }

    #[test]
    fn changes_in_the_same_place_keep_both_with_marks() {
        let marked = merge3("a\nb\n", "a\nmine\n", "a\ntheirs\n").unwrap_err();
        assert!(marked.contains("<<<<<<< この変更\nmine\n"), "{marked}");
        assert!(marked.contains("||||||| 元の版\nb\n"), "{marked}");
        assert!(marked.contains("=======\ntheirs\n>>>>>>> GitHub の今の版\n"), "{marked}");
    }

    #[test]
    fn appends_start_on_a_new_line() {
        assert_eq!(join_append("", "x\n"), "x\n");
        assert_eq!(join_append("a\n", "x\n"), "a\nx\n");
        assert_eq!(join_append("a", "x\n"), "a\nx\n");
    }
}

#[cfg(test)]
mod login_tests {
    use super::pasted_code;

    #[test]
    fn headless_login_takes_the_code_from_a_pasted_url_or_the_code_itself() {
        let code = "abcDEF0123456789abcd";
        let url = format!("http://127.0.0.1:50000/callback?code={code}&state=s1\n");
        assert_eq!(pasted_code(&url, "s1").unwrap(), code);
        assert_eq!(pasted_code(&format!("  {code}  "), "s1").unwrap(), code);
        assert_eq!(pasted_code(&format!("code={code}"), "s1").unwrap(), code);
        // ほかのログインの URL や、code のない URL・短すぎる値は受け取らない
        assert!(pasted_code(&format!("http://127.0.0.1:50000/callback?code={code}&state=other"), "s1").is_err());
        assert!(pasted_code("http://127.0.0.1:50000/callback?state=s1", "s1").is_err());
        assert!(pasted_code("short", "s1").is_err());
        assert!(pasted_code("abc-DEF/0123456789abcd", "s1").is_err());
    }
}

#[cfg(test)]
mod option_tests {
    use super::{command_options, login, note_name, parse_options};

    fn parse(args: &[&str]) -> Result<super::Options, String> {
        parse_options(&args.iter().map(|a| a.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn by_and_model_are_checked_and_only_for_writes() {
        let o = parse(&["日記/メモ.md", "--by", " 秘書 ", "--model", "claude-opus-5-6"]).unwrap();
        assert_eq!((o.by.as_deref(), o.model.as_deref()), (Some("秘書"), Some("claude-opus-5-6")));
        for args in [&["--by", "a\nb"][..], &["--by", ""], &["--by"], &["--model", "モデル"], &["--model", "a;b"], &["--by", "\u{202e}x"]] {
            assert!(parse(args).is_err(), "{args:?}");
        }
        // 次のオプションを値として呑まない
        for args in [&["--by", "--model", "m"][..], &["--model", "--by", "a"], &["x.md", "--by", "--json"], &["--by", "-x"]] {
            let e = parse(args).err().unwrap_or_default();
            assert!(e.contains("に値がありません"), "{args:?} {e}");
        }
        // 値が - で始まらない通常の指定は通る
        assert!(parse(&["--by", "a", "--model", "m-1"]).is_ok());
        assert!(command_options("write", &["x.md".into(), "--by".into(), "秘書".into()]).is_ok());
        assert!(command_options("read", &["x.md".into(), "--model".into(), "m".into()]).is_err());
    }

    #[test]
    fn help_is_not_a_place() {
        for args in [&["--help"][..], &["-h"], &["日記/メモ.md", "--help"], &["--base", "new", "-h", "x.md"]] {
            let o = parse(args).unwrap();
            assert!(o.help, "{args:?}");
            assert!(!o.words.iter().any(|w| w.starts_with('-')), "{args:?}");
        }
    }

    #[test]
    fn unknown_options_are_refused() {
        for args in [&["--hlep"][..], &["-x"], &["-"], &["日記/メモ.md", "--force"], &["--json", "--base"]] {
            assert!(parse(args).is_err(), "{args:?}");
        }
        let Err(e) = parse(&["--hlep"]) else { panic!("--hlep was accepted") };
        // 知らないものの名前、使えるオプションの一覧、使い方の案内を出す（全文の HELP は出さない）
        assert!(e.contains("--hlep") && e.contains("--file F") && e.contains("--help, -h") && e.contains("使い方は rootlore --help"), "{e}");
        // 一覧は HELP から切り出す。最後の行まで入っていて、次の節は混ざらない
        assert!(e.contains("ほかの - で始まる引数は"), "{e}");
        assert!(!e.contains("環境変数:"), "{e}");
        assert!(!e.contains("使い方:"), "{e}");
    }

    #[test]
    fn places_and_option_values_still_work() {
        let o = parse(&["日記/メモ.md", "--base", "new", "-m", "-h", "--json"]).unwrap();
        assert!(!o.help && o.json);
        assert_eq!(o.words, ["日記/メモ.md"]);
        assert_eq!(o.message.as_deref(), Some("-h"));
        assert_eq!(note_name(&o, "").unwrap(), "日記/メモ.md");
    }

    #[test]
    fn names_after_double_dash_are_places() {
        let o = parse(&["--json", "--", "-メモ.md", "--help"]).unwrap();
        assert!(!o.help && o.json);
        assert_eq!(o.words, ["-メモ.md", "--help"]);
        assert_eq!(note_name(&o, "").unwrap(), "-メモ.md");
    }

    fn command(name: &str, args: &[&str]) -> Result<super::Options, String> {
        command_options(name, &args.iter().map(|a| a.to_string()).collect::<Vec<_>>())
    }

    #[test]
    fn commands_without_places_take_help_and_refuse_the_rest() {
        for name in ["logout", "pull", "status", "update", "path"] {
            assert!(command(name, &[]).is_ok_and(|o| !o.help), "{name}");
            assert!(command(name, &["--help"]).is_ok_and(|o| o.help), "{name}");
            assert!(command(name, &["-h"]).is_ok_and(|o| o.help), "{name}");
            assert!(command(name, &["--hlep"]).is_err(), "{name}");
            assert!(command(name, &["extra"]).is_err(), "{name}");
            assert!(command(name, &["--", "-h"]).is_err(), "{name}");
            assert!(command(name, &["--json"]).is_err(), "{name}");
            assert!(command(name, &["--limit", "5"]).is_err(), "{name}");
        }
        // 場所を取るコマンドは、これまでどおり場所を受け取る
        assert!(command("read", &["日記/メモ.md"]).is_ok_and(|o| o.words == ["日記/メモ.md"]));
    }

    #[test]
    fn append_and_write_take_help_and_refuse_unknown_options() {
        for name in ["append", "write"] {
            for args in [&["--help"][..], &["-h"], &["日記/メモ.md", "--help"], &["日記/メモ.md", "--file", "本文.md", "-h"]] {
                assert!(command(name, args).is_ok_and(|o| o.help), "{name} {args:?}");
            }
            for args in [&["--hlep"][..], &["--force", "日記/メモ.md"], &["日記/メモ.md", "--xxx"], &["日記/メモ.md", "--file"]] {
                assert!(command(name, args).is_err(), "{name} {args:?}");
            }
            let o = command(name, &["日記/メモ.md", "--file", "本文.md"]).unwrap();
            assert_eq!(o.words, ["日記/メモ.md"]);
            assert_eq!(o.file.as_deref(), Some("本文.md"));
        }
    }

    #[test]
    fn only_write_and_append_take_a_file() {
        for name in ["read", "search", "link", "list", "conflicts", "resolve"] {
            let Err(e) = command(name, &["日記/メモ.md", "--file", "本文.md"]) else { panic!("{name} took --file") };
            assert!(e.contains("write と append だけ"), "{e}");
        }
    }

    #[test]
    fn the_body_comes_from_the_file_or_is_refused_when_given_twice() {
        let dir = std::env::temp_dir().join(format!("rootlore-body-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("本文.md");
        std::fs::write(&file, "一行目\n二行目\n").unwrap();
        let o = command("append", &["日記/メモ.md", "--file", file.to_str().unwrap()]).unwrap();
        assert_eq!(super::body_text(&o, false).unwrap(), "一行目\n二行目\n");
        let Err(e) = super::body_text(&o, true) else { panic!("both bodies were accepted") };
        assert!(e.contains("両方"), "{e}");
        let missing = command("write", &["日記/メモ.md", "--file", dir.join("ない.md").to_str().unwrap()]).unwrap();
        assert!(super::body_text(&missing, false).is_err_and(|e| e.contains("読めません")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn login_shows_help_without_signing_in() {
        // --help と -h は使い方を出すだけで、ブラウザもログインも始めない
        assert!(login(&["--help".into()]).is_ok());
        assert!(login(&["-h".into()]).is_ok());
        assert!(login(&["--hlep".into()]).is_err());
    }
}
