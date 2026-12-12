//! 設定のページの「Obsidian と同期」（silverbullet/client/components/vault_web_obsidian_sync_section.tsx）が呼ぶ命令。
//! 同期そのものは同梱の CLI（rootlore sync …）が常駐して行う。アプリは常駐しない（閉じても同期は続く）。アプリがするのは:
//! - CLI の設定（sync.json）と、常駐が書く status.json を読んで、様子を返す（cli/src/sync/status.rs と同じ判定）
//! - 決まった操作だけを、引数の配列で CLI に渡して動かす（シェルを通さない。フォルダは選んだものか既定の候補だけ）
//! - obsidian://open?path=… で同期フォルダや食い違ったノートを Obsidian で開く
//! Windows では、CLI を窓なし（CREATE_NO_WINDOW）で動かし、自動起動の登録は HKCU の Run の値で確かめる（cli/src/sync/windows_run.rs）。
//! ログには段階と操作の名前と終了コードだけを残し、パスや CLI の出力は残さない。
use std::fs::{File, TryLockError};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::Manager;
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

/// CLI の自動起動の名前（cli/src/sync/launchd.rs の LABEL。Windows では Run の値の名前）
const LAUNCH_LABEL: &str = "app.rootlore.sync";
/// 同期フォルダの目印（cli/src/sync/config.rs の MARKER）
const MARKER: &str = ".rootlore-sync";
/// 画面に返す CLI の出力の長さの上限（文字数。後ろを残す）
const OUTPUT_LIMIT: usize = 4000;

/// CLI の設定（cli/src/sync/config.rs の SyncConfig。読むのは必要な欄だけ）
#[derive(Deserialize, Debug)]
struct SyncConfig {
    id: String,
    path: PathBuf,
    owner: String,
    repo: String,
    branch: String,
    #[serde(default)]
    obsidian: bool,
    #[serde(default)]
    allow_public: bool,
}

#[derive(Deserialize, Serialize, Debug, Clone, PartialEq)]
pub struct Conflict {
    pub note: String,
    pub copy: String,
}

/// 常駐が書く status.json（cli/src/sync/status.rs の StatusFile）のうち、画面に出すもの
#[derive(Deserialize, Serialize, Debug, Default, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub updated_at: Option<u64>,
    pub last_pull_at: Option<u64>,
    pub last_push_at: Option<u64>,
    pub pending: Option<u64>,
    #[serde(default)]
    pub conflicts: Vec<Conflict>,
    pub stop_reason: Option<String>,
    pub last_error: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    /// この OS で使えるか（常駐の自動起動は macOS と Windows）
    pub supported: bool,
    /// 同梱の CLI が見つかったか
    pub cli: bool,
    pub configured: bool,
    pub folder: Option<String>,
    /// フォルダがあって、この同期の目印があるか
    pub folder_ok: bool,
    pub repo: Option<String>,
    pub obsidian: bool,
    pub allow_public: bool,
    /// ログインしたら常駐が動くよう登録してあるか
    pub autostart: bool,
    /// running / paused / stopped（cli/src/sync/status.rs の daemon_of と同じ判定）
    pub daemon: &'static str,
    pub status: Option<Status>,
    /// 同期フォルダの既定の候補（~/Documents/Rootlore/<リポジトリ名>）
    pub default_folder: String,
}

/// 読む場所。config は config_dir/rootlore、data は data_dir/rootlore/sync（CLI の dirs と同じ）
pub struct Places {
    pub config: PathBuf,
    pub data: PathBuf,
    pub launch_agents: PathBuf,
    pub home: PathBuf,
}

impl Places {
    fn of(app: &tauri::AppHandle) -> Option<Places> {
        let path = app.path();
        let home = path.home_dir().ok()?;
        Some(Places {
            config: path.config_dir().ok()?.join("rootlore"),
            data: path.data_dir().ok()?.join("rootlore").join("sync"),
            launch_agents: home.join("Library/LaunchAgents"),
            home,
        })
    }
}

fn load_config(places: &Places) -> Option<SyncConfig> {
    let text = std::fs::read_to_string(places.config.join("sync.json")).ok()?;
    let config: SyncConfig = serde_json::from_str(&text).ok()?;
    // id は状態の置き場所の名前になる。英数字だけ受け付ける（ほかの場所を読まない）
    (!config.id.is_empty() && config.id.bytes().all(|b| b.is_ascii_alphanumeric())).then_some(config)
}

/// 常駐が動いているか。CLI の常駐は daemon.lock を持ち続ける（強制終了しても OS が外す）。
/// 共有の鍵を一瞬だけ試して、取れなければ動いている。常駐は鍵を 3 秒待つので、起動とぶつかっても邪魔しない
fn daemon_alive(state_root: &Path) -> bool {
    let Ok(file) = File::open(state_root.join("daemon.lock")) else { return false };
    matches!(file.try_lock_shared(), Err(TryLockError::WouldBlock))
}

fn daemon_of(state_root: &Path) -> &'static str {
    match (daemon_alive(state_root), state_root.join("paused").exists()) {
        (false, _) => "stopped",
        (true, true) => "paused",
        (true, false) => "running",
    }
}

fn marker_id(folder: &Path) -> Option<String> {
    let text = std::fs::read_to_string(folder.join(MARKER)).ok()?;
    serde_json::from_str::<serde_json::Value>(&text).ok()?.get("id")?.as_str().map(str::to_string)
}

/// 既定の候補。リポジトリ名がフォルダ名に使えなければ、Rootlore のフォルダだけにする
pub fn default_folder(home: &Path, repo: Option<&str>) -> PathBuf {
    let base = home.join("Documents").join("Rootlore");
    match repo {
        Some(name) if !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\', '\0']) => base.join(name),
        _ => base,
    }
}

/// ログインしたら常駐が動くよう登録してあるか（macOS は LaunchAgent の plist、Windows は HKCU の Run の値）
pub fn autostart_registered(places: &Places) -> bool {
    #[cfg(windows)]
    {
        let _ = places;
        registry_value_exists(windows_sys::Win32::System::Registry::HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run", Some(LAUNCH_LABEL))
    }
    #[cfg(not(windows))]
    places.launch_agents.join(format!("{LAUNCH_LABEL}.plist")).is_file()
}

/// レジストリに値があるか（value が None なら既定の値）
#[cfg(windows)]
fn registry_value_exists(root: windows_sys::Win32::System::Registry::HKEY, key: &str, value: Option<&str>) -> bool {
    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{RegGetValueW, RRF_RT_ANY};
    let wide = |text: &str| text.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let key = wide(key);
    let value = value.map(wide);
    let mut size: u32 = 0;
    // SAFETY: 大きさだけを問い合わせる。文字列は NUL で終わる UTF-16
    let status = unsafe {
        RegGetValueW(root, key.as_ptr(), value.as_ref().map_or(std::ptr::null(), |v| v.as_ptr()), RRF_RT_ANY, std::ptr::null_mut(), std::ptr::null_mut(), &mut size)
    };
    status == ERROR_SUCCESS
}

pub fn overview(places: &Places, supported: bool, cli: bool, autostart: bool, app_repo: Option<&str>) -> Overview {
    let config = load_config(places);
    let default = default_folder(&places.home, config.as_ref().map(|c| c.repo.as_str()).or(app_repo));
    let Some(config) = config else {
        return Overview {
            supported,
            cli,
            configured: false,
            folder: None,
            folder_ok: false,
            repo: None,
            obsidian: false,
            allow_public: false,
            autostart: false,
            daemon: "stopped",
            status: None,
            default_folder: default.to_string_lossy().into_owned(),
        };
    };
    let root = places.data.join(&config.id);
    let status = std::fs::read_to_string(root.join("status.json")).ok().and_then(|text| serde_json::from_str::<Status>(&text).ok());
    Overview {
        supported,
        cli,
        configured: true,
        folder_ok: config.path.is_dir() && marker_id(&config.path).as_deref() == Some(config.id.as_str()),
        folder: Some(config.path.to_string_lossy().into_owned()),
        repo: Some(format!("{}/{} ({})", config.owner, config.repo, config.branch)),
        obsidian: config.obsidian,
        allow_public: config.allow_public,
        autostart,
        daemon: daemon_of(&root),
        status,
        default_folder: default.to_string_lossy().into_owned(),
    }
}

/// 画面から頼める操作と、CLI に渡す引数。フォルダは絶対パスだけ（"-" で始まらないので、オプションとして読まれない）
pub fn cli_args(action: &str, folder: Option<&Path>) -> Result<Vec<String>, String> {
    let words: &[&str] = match action {
        "login" => &["login"],
        "install" => &["sync", "install"],
        "uninstall" => &["sync", "uninstall"],
        "pause" => &["sync", "pause"],
        "resume" => &["sync", "resume"],
        "obsidian-on" => &["sync", "config", "--obsidian", "on"],
        "obsidian-off" => &["sync", "config", "--obsidian", "off"],
        "init" => {
            let folder = folder.filter(|f| f.is_absolute()).ok_or("folder")?;
            return Ok(vec!["sync".into(), "init".into(), folder.to_string_lossy().into_owned()]);
        }
        // 初回の画面で、始める前に何がどうなるかを見せる（何も変えない）
        "preview" => {
            let folder = folder.filter(|f| f.is_absolute()).ok_or("folder")?;
            return Ok(vec!["sync".into(), "init".into(), folder.to_string_lossy().into_owned(), "--dry-run".into(), "--json".into()]);
        }
        _ => return Err("action".into()),
    };
    Ok(words.iter().map(|w| w.to_string()).collect())
}

/// 待つ長さ。初回の init は全ノートを取り込む（preview も全ノートを読んで比べる）。login はブラウザでのログインを待つ（CLI は 5 分で諦める）
fn timeout_for(action: &str) -> Duration {
    match action {
        "init" | "preview" => Duration::from_secs(20 * 60),
        "login" => Duration::from_secs(6 * 60),
        _ => Duration::from_secs(2 * 60),
    }
}

/// init に渡せるフォルダは、選んだフォルダか既定の候補だけ（画面から好きなパスを渡させない）
pub fn allowed_folder(requested: &Path, picked: Option<&Path>, default: &Path) -> bool {
    requested.is_absolute() && (Some(requested) == picked || requested == default)
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    pub ok: bool,
    pub code: Option<i32>,
    pub output: String,
    pub timed_out: bool,
}

fn tail(text: &str, limit: usize) -> String {
    let count = text.chars().count();
    if count <= limit {
        return text.to_string();
    }
    text.chars().skip(count - limit).collect()
}

/// CLI を動かして待つ。止まったら timeout で終わらせる。出力は別スレッドで読む（溜まって止まらないように）
pub fn run_cli(cli: &Path, args: &[String], timeout: Duration) -> ActionResult {
    let mut command = Command::new(cli);
    command.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // Windows: アプリは窓のプログラムなので、そのままコンソールのプログラムを動かすと黒い窓が開く
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => return ActionResult { ok: false, code: None, output: e.to_string(), timed_out: false },
    };
    let read = |mut pipe: Box<dyn Read + Send>| {
        std::thread::spawn(move || {
            let mut text = String::new();
            let _ = pipe.read_to_string(&mut text);
            text
        })
    };
    let out = read(Box::new(child.stdout.take().expect("piped")));
    let err = read(Box::new(child.stderr.take().expect("piped")));
    let started = Instant::now();
    let (code, timed_out) = loop {
        match child.try_wait() {
            Ok(Some(status)) => break (status.code(), false),
            Ok(None) if started.elapsed() < timeout => std::thread::sleep(Duration::from_millis(100)),
            Ok(None) | Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break (None, true);
            }
        }
    };
    let output = format!("{}{}", out.join().unwrap_or_default(), err.join().unwrap_or_default());
    ActionResult { ok: code == Some(0), code, output: tail(output.trim(), OUTPUT_LIMIT), timed_out }
}

/// 同梱の CLI。.app から起動したときは中の rootlore-cli、開発中は ~/.local/bin/rootlore。
/// Windows はインストール先の bin\rootlore.exe（アプリが起動のたびに写す PATH の rootlore。cli_path.rs）、なければ rootlore-cli.exe
fn cli_path(home: &Path) -> Option<PathBuf> {
    #[cfg(target_os = "macos")]
    if let Some(cli) = crate::cli_link::bundled_cli() {
        return Some(cli);
    }
    #[cfg(windows)]
    if let Some(dir) = std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf)) {
        if let Some(cli) = [dir.join(crate::cli_path::BIN_DIR).join("rootlore.exe"), dir.join("rootlore-cli.exe")].into_iter().find(|p| p.is_file()) {
            return Some(cli);
        }
    }
    let dev = home.join(".local/bin/rootlore");
    dev.is_file().then_some(dev)
}

/// アプリの更新で同梱の CLI が新しくなったとき、自動起動を登録していれば、新しい版で常駐を起こし直す（Windows。
/// macOS の rootlore update のあとの登録し直しと同じ）。待たずに戻る。結果は終了コードだけをログに残す
#[cfg(windows)]
pub fn restart_after_update(app: &tauri::AppHandle, cli: PathBuf) {
    let Some(places) = Places::of(app) else { return };
    if !autostart_registered(&places) {
        return;
    }
    std::thread::spawn(move || {
        let result = run_cli(&cli, &["sync".into(), "install".into()], Duration::from_secs(60));
        log_stage(if result.ok { "sync-restart-after-update" } else { "sync-restart-after-update-failed" }, "install", result.code);
    });
}

/// ノートのパス（同期フォルダの中の相対パス）。外に出るもの、絶対パス、空は受け付けない
pub fn note_path(folder: &Path, note: Option<&str>) -> Option<PathBuf> {
    let Some(note) = note else { return Some(folder.to_path_buf()) };
    let relative = Path::new(note);
    if note.is_empty() || note.contains('\0') || !relative.components().all(|c| matches!(c, Component::Normal(_))) {
        return None;
    }
    Some(folder.join(relative))
}

/// obsidian://open?path=<絶対パス>。パスは encodeURIComponent と同じく、英数字と - _ . ~ 以外を %XX にする
pub fn obsidian_url(path: &Path) -> String {
    let mut encoded = String::new();
    for byte in path.to_string_lossy().bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    format!("obsidian://open?path={encoded}")
}

/// Obsidian が入っているか（いつもの場所と、Spotlight で bundle id を探す）
fn obsidian_installed(home: &Path) -> bool {
    // Windows: Obsidian は obsidian:// を開くプログラムとして登録される（HKCU か HKLM の Software\Classes\obsidian）
    #[cfg(windows)]
    {
        let _ = home;
        registry_value_exists(windows_sys::Win32::System::Registry::HKEY_CLASSES_ROOT, r"obsidian\shell\open\command", None)
    }
    #[cfg(not(windows))]
    obsidian_installed_mac(home)
}

#[cfg(not(windows))]
fn obsidian_installed_mac(home: &Path) -> bool {
    if [PathBuf::from("/Applications/Obsidian.app"), home.join("Applications/Obsidian.app")].iter().any(|p| p.is_dir()) {
        return true;
    }
    if !cfg!(target_os = "macos") {
        return false;
    }
    let found = run_cli(Path::new("/usr/bin/mdfind"), &["kMDItemCFBundleIdentifier == 'md.obsidian'".to_string()], Duration::from_secs(3));
    found.ok && !found.output.is_empty()
}

/// 操作は同時に1つだけ（続けて押されても CLI を重ねて動かさない）。選んだフォルダもここに持つ
#[derive(Default)]
pub struct SyncUi {
    busy: Mutex<bool>,
    picked: Mutex<Option<PathBuf>>,
}

fn connected_repo(app: &tauri::AppHandle) -> Option<String> {
    let state = app.try_state::<std::sync::Arc<crate::local::AppState>>()?;
    let repo = crate::guard::lock(&state.repo).as_ref().map(|(_, name, _)| name.clone());
    repo
}

fn log_stage(stage: &str, action: &str, code: Option<i32>) {
    crate::log(&serde_json::json!({ "stage": stage, "action": action, "code": code }).to_string());
}

#[tauri::command]
pub async fn sync_overview(app: tauri::AppHandle) -> Result<Overview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::guard::run("sync-overview", || {
            let places = Places::of(&app).ok_or("places")?;
            let cli = cli_path(&places.home).is_some();
            let autostart = autostart_registered(&places);
            Ok(overview(&places, cfg!(any(target_os = "macos", windows)), cli, autostart, connected_repo(&app).as_deref()))
        })
        .unwrap_or_else(|| Err("panic".into()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// フォルダを選ぶ画面を出す。選んだフォルダを覚えて返す（キャンセルなら None）
#[tauri::command]
pub async fn sync_pick_folder(app: tauri::AppHandle, title: String) -> Result<Option<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::guard::run("sync-pick-folder", || {
            let places = Places::of(&app).ok_or("places")?;
            let start = places.home.join("Documents");
            let picked = app.dialog().file().set_title(title).set_directory(start).blocking_pick_folder();
            let path = picked.and_then(|p| p.into_path().ok());
            // キャンセルしたときは、前に選んだフォルダを残す（画面も前の選択を出したまま）
            if let Some(path) = &path {
                *crate::guard::lock(&app.state::<SyncUi>().picked) = Some(path.clone());
            }
            Ok(path.map(|p| p.to_string_lossy().into_owned()))
        })
        .unwrap_or_else(|| Err("panic".into()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn sync_action(app: tauri::AppHandle, action: String, folder: Option<String>) -> Result<ActionResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::guard::run("sync-action", || {
            let places = Places::of(&app).ok_or("places")?;
            let cli = cli_path(&places.home).ok_or("cli")?;
            let folder = folder.map(PathBuf::from);
            if let Some(requested) = &folder {
                let ui = app.state::<SyncUi>();
                let picked = crate::guard::lock(&ui.picked).clone();
                let default = default_folder(&places.home, connected_repo(&app).as_deref());
                if !allowed_folder(requested, picked.as_deref(), &default) {
                    return Err("folder".to_string());
                }
            }
            let args = cli_args(&action, folder.as_deref())?;
            let ui = app.state::<SyncUi>();
            {
                let mut busy = crate::guard::lock(&ui.busy);
                if *busy {
                    return Err("busy".to_string());
                }
                *busy = true;
            }
            let result = crate::guard::run("sync-cli", || run_cli(&cli, &args, timeout_for(&action)));
            *crate::guard::lock(&ui.busy) = false;
            let result = result.ok_or("panic")?;
            log_stage(if result.ok { "sync-action" } else { "sync-action-failed" }, &action, result.code);
            Ok(result)
        })
        .unwrap_or_else(|| Err("panic".into()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 同期フォルダ（note があればそのノート）を Obsidian で開く。
/// 返す値: opened / not-installed / failed / missing（ノートがない） / not-set-up（同期していない）
#[tauri::command]
pub async fn sync_open_in_obsidian(app: tauri::AppHandle, note: Option<String>) -> Result<&'static str, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::guard::run("sync-open-in-obsidian", || {
            let places = Places::of(&app).ok_or("places")?;
            let Some(config) = load_config(&places) else { return Ok("not-set-up") };
            let Some(path) = note_path(&config.path, note.as_deref()) else { return Ok("missing") };
            if !path.exists() {
                return Ok("missing");
            }
            if !obsidian_installed(&places.home) {
                log_stage("obsidian-not-installed", "open", None);
                return Ok("not-installed");
            }
            match app.opener().open_url(obsidian_url(&path), None::<&str>) {
                Ok(()) => Ok("opened"),
                Err(e) => {
                    crate::log(&serde_json::json!({ "stage": "obsidian-open-failed", "error": e.to_string() }).to_string());
                    Ok("failed")
                }
            }
        })
        .unwrap_or_else(|| Err("panic".into()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 同期フォルダを Finder で見せる
#[tauri::command]
pub async fn sync_reveal_folder(app: tauri::AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::guard::run("sync-reveal-folder", || {
            let places = Places::of(&app).ok_or("places")?;
            let Some(config) = load_config(&places) else { return Ok(false) };
            Ok(config.path.is_dir() && app.opener().reveal_item_in_dir(&config.path).is_ok())
        })
        .unwrap_or_else(|| Err("panic".into()))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rootlore-obsidian-sync-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// その OS の絶対パス（Windows は "/..." が絶対パスにならないので、ドライブを付ける）
    fn abs(path: &str) -> PathBuf {
        if cfg!(windows) {
            PathBuf::from(format!("C:{path}"))
        } else {
            PathBuf::from(path)
        }
    }

    fn places(root: &Path) -> Places {
        Places { config: root.join("config"), data: root.join("data"), launch_agents: root.join("agents"), home: root.join("home") }
    }

    fn set_up(root: &Path) -> (Places, PathBuf, PathBuf) {
        let p = places(root);
        let folder = root.join("vault");
        fs::create_dir_all(&folder).unwrap();
        fs::create_dir_all(&p.config).unwrap();
        fs::write(
            p.config.join("sync.json"),
            serde_json::json!({ "id": "abc123", "path": folder, "owner": "me", "repo": "notes", "branch": "main", "obsidian": true, "allow_public": false }).to_string(),
        )
        .unwrap();
        fs::write(folder.join(MARKER), r#"{"id":"abc123","repo":"me/notes"}"#).unwrap();
        let state = p.data.join("abc123");
        fs::create_dir_all(&state).unwrap();
        (p, folder, state)
    }

    #[test]
    fn not_set_up_suggests_a_folder_named_after_the_connected_repository() {
        let root = temp("none");
        let o = overview(&places(&root), true, true, false, Some("vault"));
        assert!(!o.configured);
        assert_eq!(o.daemon, "stopped");
        assert_eq!(o.default_folder, root.join("home").join("Documents").join("Rootlore").join("vault").to_string_lossy());
        assert_eq!(default_folder(Path::new("/h"), Some("..")), Path::new("/h/Documents/Rootlore"));
        assert_eq!(default_folder(Path::new("/h"), Some("a/b")), Path::new("/h/Documents/Rootlore"));
    }

    #[test]
    fn reads_status_json_written_by_the_cli() {
        let root = temp("status");
        let (p, folder, state) = set_up(&root);
        // cli/src/sync/status.rs の StatusFile をそのまま書いた形（使わない欄も含む）
        fs::write(
            state.join("status.json"),
            r#"{"version":1,"daemon":"running","pausedByUser":false,"updatedAt":100,"folder":"/x","lastRunAt":90,"lastPullAt":90,"lastPushAt":80,"pending":2,
               "conflicts":[{"note":"a.md","copy":"a.conflicted-20261212-101010.md"}],"stopReason":"deletes","lastError":null}"#,
        )
        .unwrap();
        let o = overview(&p, true, true, false, None);
        assert!(o.configured && o.folder_ok && o.obsidian && !o.allow_public && !o.autostart);
        assert_eq!(o.folder.as_deref(), Some(folder.to_string_lossy().as_ref()));
        assert_eq!(o.repo.as_deref(), Some("me/notes (main)"));
        // status.json が running と書いていても、常駐の鍵を誰も持っていなければ止まっている（強制終了の後など）
        assert_eq!(o.daemon, "stopped");
        let s = o.status.unwrap();
        assert_eq!((s.last_pull_at, s.last_push_at, s.pending), (Some(90), Some(80), Some(2)));
        assert_eq!(s.conflicts, vec![Conflict { note: "a.md".into(), copy: "a.conflicted-20261212-101010.md".into() }]);
        assert_eq!(s.stop_reason.as_deref(), Some("deletes"));
    }

    #[test]
    fn a_missing_marker_or_broken_status_is_not_fatal() {
        let root = temp("broken");
        let (p, folder, state) = set_up(&root);
        fs::write(state.join("status.json"), "{not json").unwrap();
        fs::remove_file(folder.join(MARKER)).unwrap();
        let o = overview(&p, true, true, false, None);
        assert!(o.configured && !o.folder_ok);
        assert_eq!(o.status, None);
    }

    #[test]
    fn the_daemon_is_running_while_it_holds_its_lock() {
        let root = temp("daemon");
        let (p, _, state) = set_up(&root);
        let lock = File::create(state.join("daemon.lock")).unwrap();
        lock.lock().unwrap();
        assert_eq!(overview(&p, true, true, false, None).daemon, "running");
        fs::write(state.join("paused"), "").unwrap();
        assert_eq!(overview(&p, true, true, false, None).daemon, "paused");
        assert!(overview(&p, true, true, true, None).autostart);
        drop(lock);
        assert_eq!(overview(&p, true, true, false, None).daemon, "stopped");
    }

    /// macOS は LaunchAgent の plist で確かめる（Windows はレジストリなので、この形では確かめない）
    #[cfg(not(windows))]
    #[test]
    fn autostart_is_the_launch_agent_plist() {
        let root = temp("autostart");
        let p = places(&root);
        assert!(!autostart_registered(&p));
        fs::create_dir_all(&p.launch_agents).unwrap();
        fs::write(p.launch_agents.join("app.rootlore.sync.plist"), "").unwrap();
        assert!(autostart_registered(&p));
    }

    #[test]
    fn an_id_that_leaves_the_state_folder_is_ignored() {
        let root = temp("id");
        let p = places(&root);
        fs::create_dir_all(&p.config).unwrap();
        fs::write(p.config.join("sync.json"), r#"{"id":"../x","path":"/v","owner":"a","repo":"b","branch":"main"}"#).unwrap();
        assert!(!overview(&p, true, true, false, None).configured);
    }

    #[test]
    fn actions_map_to_fixed_cli_arguments() {
        assert_eq!(cli_args("pause", None).unwrap(), ["sync", "pause"]);
        assert_eq!(cli_args("obsidian-on", None).unwrap(), ["sync", "config", "--obsidian", "on"]);
        assert_eq!(cli_args("obsidian-off", None).unwrap(), ["sync", "config", "--obsidian", "off"]);
        assert_eq!(cli_args("login", None).unwrap(), ["login"]);
        // フォルダは1つの引数のまま渡る（空白や ; があってもシェルに読まれない）
        let odd = abs("/Users/me/My Notes; rm -rf ~");
        assert_eq!(cli_args("init", Some(&odd)).unwrap(), ["sync".to_string(), "init".to_string(), odd.to_string_lossy().into_owned()]);
        assert!(cli_args("init", Some(Path::new("--force"))).is_err());
        assert!(cli_args("init", None).is_err());
        assert_eq!(
            cli_args("preview", Some(&odd)).unwrap(),
            ["sync".to_string(), "init".to_string(), odd.to_string_lossy().into_owned(), "--dry-run".to_string(), "--json".to_string()]
        );
        assert!(cli_args("preview", Some(Path::new("relative"))).is_err());
        assert!(cli_args("preview", None).is_err());
        assert!(cli_args("confirm-deletes", None).is_err());
        assert!(cli_args("sync uninstall", None).is_err());
    }

    #[test]
    fn init_accepts_only_the_picked_folder_or_the_default() {
        let default = &abs("/Users/me/Documents/Rootlore/notes");
        let picked = &abs("/Users/me/Vault");
        assert!(allowed_folder(default, None, default));
        assert!(allowed_folder(picked, Some(picked), default));
        assert!(!allowed_folder(&abs("/etc"), Some(picked), default));
        assert!(!allowed_folder(Path::new("relative"), Some(Path::new("relative")), default));
    }

    #[test]
    fn runs_the_cli_with_an_argument_array_and_stops_it_on_timeout() {
        let root = temp("run");
        let script = root.join("fake-cli");
        fs::write(&script, "#!/bin/sh\nprintf '%s|' \"$@\"\n[ \"$1\" = slow ] && sleep 5\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
            let r = run_cli(&script, &["a b".into(), "$(x)".into()], Duration::from_secs(5));
            assert!(r.ok && !r.timed_out);
            assert_eq!(r.output, "a b|$(x)|");
            let slow = run_cli(&script, &["slow".into()], Duration::from_millis(300));
            assert!(!slow.ok && slow.timed_out);
        }
        let missing = run_cli(&root.join("nope"), &[], Duration::from_secs(1));
        assert!(!missing.ok && missing.code.is_none());
    }

    #[test]
    fn note_paths_stay_inside_the_sync_folder() {
        let folder = abs("/Users/me/Vault");
        assert_eq!(note_path(&folder, None).unwrap(), folder);
        assert_eq!(note_path(&folder, Some("日記/a.md")).unwrap(), folder.join("日記/a.md"));
        for bad in ["", "../x.md", "/etc/passwd", "a/../../x.md", "./a.md"] {
            assert_eq!(note_path(&folder, Some(bad)), None, "{bad}");
        }
    }

    #[test]
    fn obsidian_urls_encode_the_whole_path() {
        assert_eq!(
            obsidian_url(Path::new("/Users/me/My Vault/日記 #1&2.md")),
            "obsidian://open?path=%2FUsers%2Fme%2FMy%20Vault%2F%E6%97%A5%E8%A8%98%20%231%262.md"
        );
        assert_eq!(obsidian_url(Path::new("/a/b-c_d.e~f")), "obsidian://open?path=%2Fa%2Fb-c_d.e~f");
    }

    #[test]
    fn long_output_keeps_the_end() {
        assert_eq!(tail("abcdef", 3), "def");
        assert_eq!(tail("あいう", 5), "あいう");
    }
}
