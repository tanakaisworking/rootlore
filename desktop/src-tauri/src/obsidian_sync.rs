//! 設定のページの「Obsidian と同期」（silverbullet/client/components/vault_web_obsidian_sync_section.tsx）が呼ぶ命令。
//! 同期そのものは同梱の CLI（rootlore sync …）が常駐して行う。アプリは常駐しない（閉じても同期は続く）。アプリがするのは:
//! - CLI の設定（sync.json）と、常駐が書く status.json を読んで、様子を返す（cli/src/sync/status.rs と同じ判定）
//! - 決まった操作だけを、引数の配列で CLI に渡して動かす（シェルを通さない。フォルダは選んだものか既定の候補だけ）
//! - obsidian://open?path=… で同期フォルダや食い違ったノートを Obsidian で開く
//! Windows では、CLI を窓なし（CREATE_NO_WINDOW）で動かし、自動起動の登録は HKCU の Run の値で確かめる（cli/src/sync/windows_run.rs）。
//! ログには段階と操作の名前と終了コードだけを残し、パスや CLI の出力は残さない。
use std::collections::BTreeSet;
use std::fs::{File, TryLockError};
use std::io::{BufRead, BufReader, Read};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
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
/// ログインの待ちをやめたときの出力（画面の failureKind が見分ける）
const CANCELED: &str = "canceled";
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

/// 名前のせいで同期していないファイル（cli/src/sync/status.rs の HeldName）。kind は name / taken / case
#[derive(Deserialize, Serialize, Debug, Clone, PartialEq)]
pub struct HeldName {
    pub path: String,
    pub kind: String,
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
    /// 前の版の CLI が書いた status.json にはない（空として読む）
    #[serde(default)]
    pub held: Vec<HeldName>,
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
    pub folder_ok: Option<bool>,
    pub repo: Option<String>,
    pub obsidian: bool,
    pub allow_public: bool,
    /// ログインしたら常駐が動くよう登録してあるか
    pub autostart: bool,
    /// running / paused / stopped（cli/src/sync/status.rs の daemon_of と同じ判定）
    pub daemon: &'static str,
    pub status: Option<Status>,
    /// 最初の取り込みが済んだか。確かめられないときは None（済んでいないとは言わない）
    pub synced: Option<bool>,
    /// 同期フォルダの既定の候補（default_folder）
    pub default_folder: String,
    /// 同期フォルダが Obsidian に保管庫として登録されているか。確かめられないときは None
    pub in_obsidian: Option<bool>,
}

/// 読む場所。config は config_dir/rootlore、data は data_dir/rootlore/sync（CLI の dirs と同じ）
pub struct Places {
    pub config: PathBuf,
    pub data: PathBuf,
    pub launch_agents: PathBuf,
    pub home: PathBuf,
    /// Obsidian が保管庫の一覧を書くファイル（読むだけ）
    pub obsidian: PathBuf,
    /// 「書類」が、ほかのサービスに同期されていないと確かめられたか
    pub documents_local: bool,
}

impl Places {
    fn of(app: &tauri::AppHandle) -> Option<Places> {
        let path = app.path();
        let home = path.home_dir().ok()?;
        Some(Places {
            config: path.config_dir().ok()?.join("rootlore"),
            data: path.data_dir().ok()?.join("rootlore").join("sync"),
            launch_agents: home.join("Library/LaunchAgents"),
            obsidian: path.config_dir().ok()?.join("obsidian").join("obsidian.json"),
            documents_local: documents_local(&home, path.document_dir().ok().as_deref()),
            home,
        })
    }
}

fn load_config(places: &Places) -> Option<SyncConfig> {
    let text = std::fs::read_to_string(places.config.join("sync.json")).ok()?;
    let mut config: SyncConfig = serde_json::from_str(&text).ok()?;
    if let Some(path) = plain_path(&config.path.to_string_lossy()) {
        config.path = path.into();
    }
    // id は状態の置き場所の名前になる。英数字だけ受け付ける（ほかの場所を読まない）
    (!config.id.is_empty() && config.id.bytes().all(|b| b.is_ascii_alphanumeric())).then_some(config)
}

/// Windows の CLI は、同期フォルダを \\?\C:\… の形（canonicalize の結果）で覚える。この形のままだと、Obsidian は登録済みの保管庫と
/// 見分けられず「Vault not found.」を出し、フォルダを選ぶ画面にも貼り付けられない。ふだんの形（C:\…、\\server\…）に直す
fn plain_path(path: &str) -> Option<String> {
    let rest = path.strip_prefix(r"\\?\")?;
    match rest.strip_prefix(r"UNC\") {
        Some(share) => Some(format!(r"\\{share}")),
        None => (rest.as_bytes().get(1) == Some(&b':')).then(|| rest.to_string()),
    }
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

/// 既定の候補。ふだんは ~/Documents/Rootlore/<リポジトリ名>。「書類」が iCloud や OneDrive に同期されている（か、確かめられない）ときは、
/// 二重の同期にならないよう ~/Rootlore/<リポジトリ名>。リポジトリ名がフォルダ名に使えなければ、Rootlore のフォルダだけにする
pub fn default_folder(home: &Path, documents_local: bool, repo: Option<&str>) -> PathBuf {
    let base = if documents_local { home.join("Documents") } else { home.to_path_buf() }.join("Rootlore");
    match repo {
        Some(name) if !name.is_empty() && name != "." && name != ".." && !name.contains(['/', '\\', '\0']) => base.join(name),
        _ => base,
    }
}

/// 「書類」が、この PC だけのフォルダだと確かめられたか。
/// - Windows: OneDrive の「フォルダーのバックアップ」は、ドキュメントの場所を OneDrive の中に移す。いつもの場所（<ホーム>\Documents）のままなら手元だけ
/// - macOS: iCloud の「デスクトップと書類フォルダ」は場所を変えない。Finder の設定で、はっきりオフのときだけ手元だけとみなす
///   （~/Documents の属性を読む方法は、アプリに「書類」へのアクセスの確認が出るので使わない）
fn documents_local(home: &Path, documents: Option<&Path>) -> bool {
    documents == Some(home.join("Documents").as_path()) && icloud_documents() == Some(false)
}

/// iCloud の「デスクトップと書類フォルダ」がオンか。確かめられなければ None。起動中は変えない（既定の候補が途中で動かないように）
fn icloud_documents() -> Option<bool> {
    #[cfg(target_os = "macos")]
    {
        static ON: std::sync::OnceLock<Option<bool>> = std::sync::OnceLock::new();
        *ON.get_or_init(|| {
            let args = ["read", "com.apple.finder", "FXICloudDriveDocuments"].map(String::from);
            finder_flag(&run_cli(Path::new("/usr/bin/defaults"), &args, Duration::from_secs(3)))
        })
    }
    #[cfg(not(target_os = "macos"))]
    Some(false)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn finder_flag(result: &ActionResult) -> Option<bool> {
    match (result.ok, result.output.trim()) {
        (true, "0") => Some(false),
        (true, "1") => Some(true),
        _ => None,
    }
}

/// 選んだフォルダの様子（始める前の確認を出すかを、画面が決めるのに使う）
#[derive(Serialize, Debug, PartialEq)]
pub struct FolderState {
    /// まだ無いか空で、Obsidian の保管庫の中でもない
    pub new: bool,
    /// 別の保管庫の中にある（リンクをたどった先も見る）
    pub vault: bool,
    /// iCloud や OneDrive が同期している（か、していないと確かめられない）場所にある
    pub cloud: bool,
}

pub fn folder_state(folder: &Path, synced_roots: &[PathBuf]) -> FolderState {
    // フォルダを開いただけで OS が作るファイルは、中身とみなさない
    let empty = match std::fs::read_dir(folder) {
        Ok(entries) => entries.into_iter().all(|e| e.is_ok_and(|e| matches!(e.file_name().to_str(), Some(".DS_Store" | "desktop.ini")))),
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
    };
    // 親の保管庫が Obsidian Sync などで同期されていると、その中の空のフォルダも同期される
    // 途中がシンボリックリンクやジャンクションのときは、書き込む先はリンクの先なので、両方の親を見る
    let real = real_path(folder);
    let vault = [folder, &real].iter().any(|path| path.parent().is_some_and(|parent| parent.ancestors().any(|dir| dir.join(".obsidian").is_dir())));
    FolderState { new: empty && !vault, vault, cloud: synced_roots.iter().any(|root| real.starts_with(real_path(root))) }
}

/// リンクをたどった先。まだ無いフォルダは、ある親までたどる
fn real_path(path: &Path) -> PathBuf {
    path.ancestors()
        .find_map(|dir| Some(std::fs::canonicalize(dir).ok()?.join(path.strip_prefix(dir).ok()?)))
        .map(|p| p.components().collect())
        .unwrap_or_else(|| path.to_path_buf())
}

/// この PC で、ほかのサービスが同期している（か、していないと確かめられない）場所（iCloud Drive や Dropbox の中は、CLI の init が断る）
fn synced_roots(home: &Path) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if icloud_documents() != Some(false) {
        roots.extend([home.join("Documents"), home.join("Desktop")]);
    }
    #[cfg(windows)]
    roots.extend(["OneDrive", "OneDriveConsumer", "OneDriveCommercial"].iter().filter_map(std::env::var_os).filter(|v| !v.is_empty()).map(PathBuf::from));
    roots
}

/// 届かないネットワークの場所は、確かめるだけで数十秒止まることがある。別のスレッドで確かめ、limit を過ぎたら None を返す。
/// 前の確認がまだ止まっている間は、重ねて始めずに None を返す（様子の読み直しのたびにスレッドが増えないように）
fn bounded<T: Send + 'static>(name: &str, path: &Path, limit: Duration, probe: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    static WAITING: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());
    let key = format!("{name}:{}", path.display());
    if !crate::guard::lock(&WAITING).insert(key.clone()) {
        return None;
    }
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let result = crate::guard::run("sync-probe", probe);
        crate::guard::lock(&WAITING).remove(&key);
        let _ = tx.send(result);
    });
    rx.recv_timeout(limit).ok().flatten()
}

/// 画面が待てる長さ。様子の読み込みは、フォルダと保管庫の一覧の2つを確かめて3秒以内に返す
const PROBE_LIMIT: Duration = Duration::from_millis(1200);

/// 同期フォルダがあり、目印も合っているか。時間内に確かめられないとき（遅いネットワークなど）は None（無いとは言わない）
fn folder_ok(folder: &Path, id: &str) -> Option<bool> {
    let (path, id) = (folder.to_path_buf(), id.to_string());
    bounded("folder", folder, PROBE_LIMIT, move || path.is_dir() && marker_id(&path).as_deref() == Some(id.as_str()))
}

fn listed_in_obsidian(places: &Places, folder: &Path) -> Option<bool> {
    let (list, path) = (places.obsidian.clone(), folder.to_path_buf());
    bounded("obsidian", folder, PROBE_LIMIT, move || in_obsidian(&list, &path)).flatten()
}

/// 文字だけの比較に使う形。Windows は大文字と小文字、/ と \\、\\\\?\\ の有無を区別しない
fn comparable(path: &str) -> String {
    let path = plain_path(path).unwrap_or_else(|| path.to_string());
    let path = if cfg!(windows) { path.replace('/', "\\").to_lowercase() } else { path };
    path.trim_end_matches(['/', '\\']).to_string()
}

/// ネットワークの場所なら、その共有の名前（\\\\server\\share か、割り当てたドライブの z:）
#[cfg(windows)]
fn network_share(path: &str) -> Option<String> {
    use windows_sys::Win32::Storage::FileSystem::GetDriveTypeW;
    const NO_ROOT: u32 = 1;
    const REMOTE: u32 = 4;
    let path = comparable(path);
    if let Some(rest) = path.strip_prefix(r"\\") {
        return Some(rest.splitn(3, '\\').take(2).collect::<Vec<_>>().join("\\"));
    }
    let drive = path.get(..2).filter(|d| d.ends_with(':'))?.to_string();
    let root: Vec<u16> = format!("{drive}\\").encode_utf16().chain(Some(0)).collect();
    // SAFETY: root は NUL で終わる UTF-16
    matches!(unsafe { GetDriveTypeW(root.as_ptr()) }, NO_ROOT | REMOTE).then_some(drive)
}

#[cfg(not(windows))]
fn network_share(_path: &str) -> Option<String> {
    None
}

/// Obsidian の保管庫の一覧に、このフォルダがあるか。一覧がまだ無ければ登録なし。読めない・形が違うときは None。
/// ほかの保管庫の名前や場所は、返さず、ログにも残さない
pub fn in_obsidian(list: &Path, folder: &Path) -> Option<bool> {
    let text = match std::fs::read_to_string(list) {
        Ok(text) => text,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Some(false),
        Err(_) => return None,
    };
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    // 一度も保管庫を開いていないと、vaults の欄が無い
    let Some(vaults) = value.as_object()?.get("vaults") else { return Some(false) };
    let paths: Vec<Option<&str>> = vaults.as_object()?.values().map(|vault| vault.get("path")?.as_str()).collect();
    // ほとんどの場合は、文字の比較で見つかる。場所をたどるのは、見つからないとき（リンク越しに登録した、など）だけ
    let text = folder.to_string_lossy();
    if paths.iter().flatten().any(|path| comparable(path) == comparable(&text)) {
        return Some(true);
    }
    // ネットワークの保管庫は、届かないと1つで十秒以上止まる。同期フォルダと同じ共有にあるものだけをたどる
    let share = network_share(&text);
    let folder = real_path(folder);
    if paths.iter().flatten().any(|path| network_share(path).is_none_or(|s| Some(s) == share) && real_path(Path::new(path)) == folder) {
        return Some(true);
    }
    // 読めない項目があれば、それがこのフォルダかもしれない
    paths.iter().all(Option::is_some).then_some(false)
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

/// 最初の取り込みが済んだか。CLI は取り込みの前に設定を書くので、設定があるだけでは済んだと言えない。
/// status.json は常駐だけが書くので、まだ無いときは周回のたびに書かれる state.json（cli/src/sync/state.rs の SyncState）を見る。
/// last_ok_at は最初の版の CLI から、うまくいった周回だけが書く
fn first_download_done(state_root: &Path, status: Option<&Status>) -> Option<bool> {
    #[derive(Deserialize)]
    struct State {
        #[serde(default)]
        last_ok_at: Option<u64>,
    }
    if status.is_some_and(|s| s.last_pull_at.is_some()) {
        return Some(true);
    }
    match std::fs::read_to_string(state_root.join("state.json")) {
        Ok(text) => Some(serde_json::from_str::<State>(&text).ok()?.last_ok_at.is_some()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(false),
        Err(_) => None,
    }
}

pub fn overview(places: &Places, supported: bool, cli: bool, autostart: bool, app_repo: Option<&str>) -> Overview {
    let config = load_config(places);
    let default = default_folder(&places.home, places.documents_local, config.as_ref().map(|c| c.repo.as_str()).or(app_repo));
    let Some(config) = config else {
        return Overview {
            supported,
            cli,
            configured: false,
            folder: None,
            folder_ok: Some(false),
            repo: None,
            obsidian: false,
            allow_public: false,
            autostart: false,
            daemon: "stopped",
            status: None,
            synced: None,
            default_folder: default.to_string_lossy().into_owned(),
            in_obsidian: None,
        };
    };
    let root = places.data.join(&config.id);
    let status = std::fs::read_to_string(root.join("status.json")).ok().and_then(|text| serde_json::from_str::<Status>(&text).ok());
    Overview {
        supported,
        cli,
        configured: true,
        folder_ok: folder_ok(&config.path, &config.id),
        folder: Some(config.path.to_string_lossy().into_owned()),
        repo: Some(format!("{}/{} ({})", config.owner, config.repo, config.branch)),
        obsidian: config.obsidian,
        allow_public: config.allow_public,
        autostart,
        daemon: daemon_of(&root),
        synced: first_download_done(&root, status.as_ref()),
        status,
        default_folder: default.to_string_lossy().into_owned(),
        in_obsidian: listed_in_obsidian(places, &config.path),
    }
}

/// 画面から頼める操作と、CLI に渡す引数。フォルダは絶対パスだけ（"-" で始まらないので、オプションとして読まれない）
pub fn cli_args(action: &str, folder: Option<&Path>) -> Result<Vec<String>, String> {
    let words: &[&str] = match action {
        "login" => &["login"],
        // 取り込みが途中で止まったときの続き（init は設定があるとやり直せない）
        "pull" => &["sync", "once"],
        "install" => &["sync", "install"],
        "uninstall" => &["sync", "uninstall"],
        "pause" => &["sync", "pause"],
        "resume" => &["sync", "resume"],
        "obsidian-on" => &["sync", "config", "--obsidian", "on"],
        "obsidian-off" => &["sync", "config", "--obsidian", "off"],
        "init" => {
            let folder = folder.filter(|f| f.is_absolute()).ok_or("folder")?;
            // --progress-json: 取り込みの進み具合を1行ずつ JSON で出させ、画面に出す（run_cli_with が読む）
            return Ok(vec!["sync".into(), "init".into(), folder.to_string_lossy().into_owned(), "--progress-json".into()]);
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

/// 終了コードから見た成否。sync once は、取り込みが済んでも食い違いが残っていれば 3 で終わる（cli/src/main.rs の EXIT_CONFLICT）
fn succeeded(action: &str, code: Option<i32>) -> bool {
    code == Some(0) || (action == "pull" && code == Some(3))
}

/// 待つ長さ。初回の init は全ノートを取り込む（preview も全ノートを読んで比べる）。login はブラウザでのログインを待つ（CLI は 5 分で諦める）
fn timeout_for(action: &str) -> Duration {
    match action {
        "init" | "pull" | "preview" => Duration::from_secs(20 * 60),
        "login" => Duration::from_secs(6 * 60),
        _ => Duration::from_secs(2 * 60),
    }
}

/// init に渡せるフォルダは、選んだフォルダか既定の候補だけ（画面から好きなパスを渡させない）
pub fn allowed_folder(requested: &Path, picked: Option<&Path>, defaults: &[PathBuf]) -> bool {
    requested.is_absolute() && (Some(requested) == picked || defaults.iter().any(|d| d == requested))
}

/// 画面が送ってきたフォルダが、選んだものか既定の候補か
fn check_allowed(app: &tauri::AppHandle, places: &Places, requested: &Path) -> Result<(), String> {
    let ui = app.state::<SyncUi>();
    let picked = crate::guard::lock(&ui.picked).clone();
    let compared = crate::guard::lock(&ui.compared_repo).clone();
    let defaults: Vec<PathBuf> = [compared, connected_repo(app)]
        .into_iter()
        .map(|repo| default_folder(&places.home, places.documents_local, repo.as_deref()))
        .collect();
    if allowed_folder(requested, picked.as_deref(), &defaults) { Ok(()) } else { Err("folder".into()) }
}

/// 比べた結果（rootlore sync init --dry-run --json）から、同期のログインで選んでいるリポジトリの名前
pub fn compared_repo(output: &str) -> Option<String> {
    let line = output.lines().find(|l| l.trim_start().starts_with('{'))?;
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    Some(value.get("repo")?.as_str()?.split_once('/')?.1.to_string())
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

/// 初回の取り込みの進み具合（cli/src/sync/progress.rs）。total は書く必要のあるファイルの数
#[derive(Serialize, Debug, Clone, Copy, PartialEq)]
pub struct Progress {
    pub done: u64,
    pub total: u64,
}

/// CLI の1行が進み具合（{"progress":{"done":N,"total":M}}）なら、その中身
pub fn progress_line(line: &str) -> Option<Progress> {
    let line = line.trim();
    if !line.starts_with("{\"progress\"") {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    let p = value.get("progress")?;
    let (done, total) = (p.get("done")?.as_u64()?, p.get("total")?.as_u64()?);
    (done <= total).then_some(Progress { done, total })
}

type OnProgress = Box<dyn FnMut(Progress) + Send>;

/// CLI を動かして待つ。止まったら timeout で終わらせる。出力は別スレッドで読む（溜まって止まらないように）
pub fn run_cli(cli: &Path, args: &[String], timeout: Duration) -> ActionResult {
    run_cli_with(cli, args, timeout, None, &AtomicBool::new(false))
}

/// run_cli と同じ。on_progress があれば、標準出力を1行ずつ読み、進み具合の行を渡す（その行は出力に残さない）。
/// cancel が true になったら終わらせる（出力は CANCELED）
pub fn run_cli_with(cli: &Path, args: &[String], timeout: Duration, on_progress: Option<OnProgress>, cancel: &AtomicBool) -> ActionResult {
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
    let stdout = child.stdout.take().expect("piped");
    let out = match on_progress {
        None => read(Box::new(stdout)),
        Some(mut on_progress) => std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let (mut text, mut line) = (String::new(), Vec::new());
            loop {
                line.clear();
                match reader.read_until(b'\n', &mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let s = String::from_utf8_lossy(&line);
                        match progress_line(&s) {
                            Some(p) => on_progress(p),
                            None => text.push_str(&s),
                        }
                    }
                }
            }
            text
        }),
    };
    let err = read(Box::new(child.stderr.take().expect("piped")));
    let started = Instant::now();
    let (code, timed_out) = loop {
        match child.try_wait() {
            Ok(Some(status)) => break (status.code(), false),
            Ok(None) if started.elapsed() < timeout && !cancel.load(Ordering::Relaxed) => std::thread::sleep(Duration::from_millis(100)),
            Ok(None) | Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                if cancel.load(Ordering::Relaxed) {
                    return ActionResult { ok: false, code: None, output: CANCELED.into(), timed_out: false };
                }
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

/// Obsidian の、保管庫を選ぶ画面（「保管庫としてフォルダを開く」がある）を開く URL
const CHOOSE_VAULT: &str = "obsidian://choose-vault";

/// Windows の Obsidian は、最初の起動で obsidian:// を登録する。入れただけでまだ開いていないときの実行ファイル
/// （そのまま起動すると、保管庫を選ぶ画面が出る）
fn obsidian_never_opened() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let exe = PathBuf::from(std::env::var_os("LOCALAPPDATA")?).join(r"Programs\Obsidian\Obsidian.exe");
        exe.is_file().then_some(exe)
    }
    #[cfg(not(windows))]
    None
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
    /// init の途中の進み具合（CLI がまだ数えていない間と、init の外では None）
    progress: Mutex<Option<Progress>>,
    /// 最後に比べたときの、同期のログインで選んでいるリポジトリの名前。アプリの接続先と違うことがあり、既定のフォルダ名はこちらに合わせる
    compared_repo: Mutex<Option<String>>,
    /// ブラウザでのログインの待ちをやめる合図
    cancel_login: AtomicBool,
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
            let compared = crate::guard::lock(&app.state::<SyncUi>().compared_repo).clone();
            Ok(overview(&places, cfg!(any(target_os = "macos", windows)), cli, autostart, compared.or_else(|| connected_repo(&app)).as_deref()))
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
                check_allowed(&app, &places, requested)?;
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
            *crate::guard::lock(&ui.progress) = None;
            ui.cancel_login.store(false, Ordering::Relaxed);
            // やめられるのはログインの待ちだけ（取り込みの途中では止めない）
            let never = AtomicBool::new(false);
            let cancel = if action == "login" { &ui.cancel_login } else { &never };
            let on_progress: Option<OnProgress> = (action == "init").then(|| {
                let app = app.clone();
                Box::new(move |p: Progress| *crate::guard::lock(&app.state::<SyncUi>().progress) = Some(p)) as OnProgress
            });
            let result = crate::guard::run("sync-cli", || run_cli_with(&cli, &args, timeout_for(&action), on_progress, cancel));
            *crate::guard::lock(&ui.progress) = None;
            *crate::guard::lock(&ui.busy) = false;
            let mut result = result.ok_or("panic")?;
            result.ok = succeeded(&action, result.code);
            if action == "preview" && result.ok {
                *crate::guard::lock(&ui.compared_repo) = compared_repo(&result.output);
            }
            log_stage(if result.ok { "sync-action" } else { "sync-action-failed" }, &action, result.code);
            Ok(result)
        })
        .unwrap_or_else(|| Err("panic".into()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// ブラウザでのログインの待ちをやめる
#[tauri::command]
pub fn sync_cancel_login(ui: tauri::State<'_, SyncUi>) {
    ui.cancel_login.store(true, Ordering::Relaxed);
}

/// 選んだフォルダが新しいか、ほかのサービスが同期している場所か
#[tauri::command]
pub async fn sync_folder_state(app: tauri::AppHandle, folder: String) -> Result<FolderState, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::guard::run("sync-folder-state", || {
            let places = Places::of(&app).ok_or("places")?;
            let folder = PathBuf::from(folder);
            check_allowed(&app, &places, &folder)?;
            let (path, home) = (folder.clone(), places.home.clone());
            bounded("state", &folder, Duration::from_secs(10), move || folder_state(&path, &synced_roots(&home))).ok_or_else(|| "timeout".to_string())
        })
        .unwrap_or_else(|| Err("panic".into()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// init の途中の進み具合。画面が取り込み中に読み直す（イベントでなく読み直しにして、画面から呼べる命令を増やすだけで済ませる）
#[tauri::command]
pub fn sync_progress(ui: tauri::State<'_, SyncUi>) -> Option<Progress> {
    *crate::guard::lock(&ui.progress)
}

/// 同期フォルダ（note があればそのノート）を Obsidian で開く。
/// 保管庫として登録していないフォルダは obsidian://open で開けない（「Vault not found.」が出る）ので、登録を確かめられないときは
/// 保管庫を選ぶ画面を開く。
/// 返す値: opened / choose（保管庫を選ぶ画面を開いた） / not-installed / failed / missing（ノートがない） / not-set-up（同期していない）
#[tauri::command]
pub async fn sync_open_in_obsidian(app: tauri::AppHandle, note: Option<String>) -> Result<&'static str, String> {
    tauri::async_runtime::spawn_blocking(move || {
        crate::guard::run("sync-open-in-obsidian", || {
            let places = Places::of(&app).ok_or("places")?;
            let Some(config) = load_config(&places) else { return Ok("not-set-up") };
            let Some(path) = note_path(&config.path, note.as_deref()) else { return Ok("missing") };
            let probe = path.clone();
            if bounded("note", &path, PROBE_LIMIT, move || probe.exists()) != Some(true) {
                return Ok("missing");
            }
            let registered = listed_in_obsidian(&places, &config.path) == Some(true);
            let opened = if obsidian_installed(&places.home) {
                let url = if registered { obsidian_url(&path) } else { CHOOSE_VAULT.to_string() };
                app.opener().open_url(url, None::<&str>)
            } else if let Some(exe) = obsidian_never_opened() {
                app.opener().open_path(exe.to_string_lossy(), None::<&str>)
            } else {
                log_stage("obsidian-not-installed", "open", None);
                return Ok("not-installed");
            };
            match opened {
                Ok(()) => Ok(if registered { "opened" } else { "choose" }),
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
            Ok(folder_ok(&config.path, &config.id) == Some(true) && app.opener().reveal_item_in_dir(&config.path).is_ok())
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
        Places { config: root.join("config"), data: root.join("data"), launch_agents: root.join("agents"), home: root.join("home"), obsidian: root.join("obsidian.json"), documents_local: true }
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
        assert_eq!(default_folder(Path::new("/h"), true, Some("..")), Path::new("/h/Documents/Rootlore"));
        assert_eq!(default_folder(Path::new("/h"), true, Some("a/b")), Path::new("/h/Documents/Rootlore"));
    }

    #[test]
    fn windows_long_path_prefixes_are_removed() {
        assert_eq!(plain_path(r"\\?\C:\Users\me\Vault").as_deref(), Some(r"C:\Users\me\Vault"));
        assert_eq!(plain_path(r"\\?\UNC\server\share\Vault").as_deref(), Some(r"\\server\share\Vault"));
        assert_eq!(plain_path(r"\\?\Volume{1}\x"), None);
        assert_eq!(plain_path(r"C:\Users\me"), None);
        assert_eq!(plain_path("/Users/me/Vault"), None);
    }

    #[test]
    fn a_synced_or_unknown_documents_folder_moves_the_default_to_home() {
        assert_eq!(default_folder(Path::new("/h"), false, Some("vault")), Path::new("/h/Rootlore/vault"));
        // 場所が移されている（OneDrive など）か、分からない
        assert!(!documents_local(Path::new("/h"), Some(Path::new("/h/OneDrive/Documents"))));
        assert!(!documents_local(Path::new("/h"), None));
        let read = |ok, output: &str| finder_flag(&ActionResult { ok, code: None, output: output.into(), timed_out: false });
        assert_eq!((read(true, "0"), read(true, "1")), (Some(false), Some(true)));
        assert_eq!((read(false, "does not exist"), read(true, "yes")), (None, None));
    }

    #[test]
    fn only_an_empty_folder_outside_a_vault_is_new() {
        let root = temp("folder-state");
        let state = |p: &Path| folder_state(p, &[]).new;
        assert!(state(&root.join("missing/deeper")));
        let folder = root.join("f");
        fs::create_dir_all(&folder).unwrap();
        assert!(state(&folder));
        fs::write(folder.join(".DS_Store"), "").unwrap();
        assert!(state(&folder));
        // 隠しファイルも中身とみなす
        fs::write(folder.join(".hidden"), "").unwrap();
        assert!(!state(&folder));
        // ファイルを指していて読めないときは、新しいとみなさない
        assert!(!state(&folder.join(".hidden")));
        fs::create_dir_all(root.join("vault/.obsidian")).unwrap();
        fs::create_dir_all(root.join("vault/empty")).unwrap();
        assert!(!state(&root.join("vault/empty")));
        assert!(!state(&root.join("vault/missing")));
    }

    /// その OS の、フォルダへのリンク（Windows は管理者でなくても作れるジャンクション）
    fn link(target: &Path, at: &Path) {
        #[cfg(unix)]
        std::os::unix::fs::symlink(target, at).unwrap();
        #[cfg(windows)]
        {
            // mklink は、場所の中の / をオプションの始まりと読む。区切りを \ にそろえて渡す
            let plain = |p: &Path| p.components().collect::<PathBuf>();
            assert!(Command::new("cmd").args(["/C", "mklink", "/J"]).arg(plain(at)).arg(plain(target)).stdout(Stdio::null()).status().unwrap().success());
        }
    }

    #[test]
    fn a_link_into_another_vault_is_not_new() {
        let root = temp("linked-vault");
        fs::create_dir_all(root.join("vault/.obsidian")).unwrap();
        fs::create_dir_all(root.join("vault/empty")).unwrap();
        fs::create_dir_all(root.join("plain/empty")).unwrap();
        link(&root.join("vault/empty"), &root.join("Rootlore"));
        link(&root.join("plain/empty"), &root.join("Elsewhere"));
        let state = |p: &str| folder_state(&root.join(p), &[]);
        // リンクそのものと、その中のまだ無いフォルダ
        assert!(!state("Rootlore").new && !state("Rootlore/notes").new);
        assert!(state("Rootlore/notes").vault);
        // 保管庫の外へのリンクは、これまでどおり新しいフォルダ
        assert!(state("Elsewhere/notes").new && !state("Elsewhere/notes").vault);
        // 保管庫の中に置いたリンク（先は外）も、保管庫の中とみなす
        link(&root.join("plain/empty"), &root.join("vault/out"));
        assert!(!state("vault/out").new);
    }

    #[test]
    fn a_vault_registered_through_a_link_is_found() {
        let root = temp("linked-list");
        let (list, folder) = (root.join("obsidian.json"), root.join("real"));
        fs::create_dir_all(&folder).unwrap();
        link(&folder, &root.join("alias"));
        fs::write(&list, serde_json::json!({ "vaults": { "a": { "path": root.join("alias") } } }).to_string()).unwrap();
        assert_eq!(in_obsidian(&list, &folder), Some(true));
    }

    /// 192.0.2.0/24 は、どこにも届かない例示用のアドレス
    #[cfg(windows)]
    #[test]
    fn unreachable_network_places_do_not_hold_up_the_overview() {
        let root = temp("network");
        let (p, folder, state) = set_up(&root);
        fs::write(state.join("status.json"), r#"{"lastPullAt":90}"#).unwrap();
        let list = |own: bool| {
            let mut vaults = serde_json::json!({ "a": { "path": r"\\192.0.2.1\notes\a" }, "b": { "path": r"\\192.0.2.2\notes\b" } });
            if own {
                vaults["c"] = serde_json::json!({ "path": folder });
            }
            fs::write(&p.obsidian, serde_json::json!({ "vaults": vaults }).to_string()).unwrap();
        };
        for own in [true, false] {
            list(own);
            let started = Instant::now();
            let o = overview(&p, true, true, false, None);
            assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
            assert_eq!(o.folder_ok, Some(true));
            assert_eq!(o.in_obsidian, Some(own));
        }
        // 同期フォルダ自体が届かない共有にあるとき
        fs::write(p.config.join("sync.json"), serde_json::json!({ "id": "abc123", "path": r"\\192.0.2.3\notes\mine", "owner": "me", "repo": "notes", "branch": "main" }).to_string()).unwrap();
        fs::write(&p.obsidian, serde_json::json!({ "vaults": { "a": { "path": r"\\192.0.2.3\notes\other" } } }).to_string()).unwrap();
        for _ in 0..3 {
            let started = Instant::now();
            let o = overview(&p, true, true, false, None);
            assert!(started.elapsed() < Duration::from_secs(3), "{:?}", started.elapsed());
            assert!(o.configured && o.folder_ok != Some(true));
        }
    }

    #[test]
    fn a_stuck_check_is_given_up_and_not_started_again() {
        let path = Path::new("/stuck");
        let started = Instant::now();
        let limit = Duration::from_millis(200);
        assert_eq!(bounded("test", path, limit, || std::thread::sleep(Duration::from_secs(2))), None);
        // 止まっている間は、待たずに戻る
        assert_eq!(bounded("test", path, limit, || ()), None);
        assert!(started.elapsed() < Duration::from_millis(1500));
        assert_eq!(bounded("test", Path::new("/other"), Duration::from_secs(5), || 7), Some(7));
        std::thread::sleep(Duration::from_millis(2300));
        assert_eq!(bounded("test", path, Duration::from_secs(5), || 8), Some(8));
    }

    #[test]
    fn the_first_download_is_done_only_after_a_successful_round() {
        let root = temp("first-download");
        let (p, _, state) = set_up(&root);
        let synced = || overview(&p, true, true, false, None).synced;
        // init が設定を書いた直後（state.json はまだ無い）
        assert_eq!(synced(), Some(false));
        fs::write(state.join("state.json"), r#"{"files":{},"last_run_at":80,"last_ok_at":null,"last_error":"HTTP 500"}"#).unwrap();
        assert_eq!(synced(), Some(false));
        // 常駐が動いていても、取り込めていなければ済んでいない
        fs::write(state.join("status.json"), r#"{"lastPullAt":null,"lastError":"HTTP 500"}"#).unwrap();
        assert_eq!(synced(), Some(false));
        fs::write(state.join("state.json"), r#"{"files":{"a.md":{"sha":"x"}},"last_run_at":90,"last_ok_at":90}"#).unwrap();
        assert_eq!(synced(), Some(true));
        // 前から同期している人は、いま通信に失敗していても済んでいる
        fs::write(state.join("status.json"), r#"{"lastPullAt":90,"lastError":"timeout"}"#).unwrap();
        fs::remove_file(state.join("state.json")).unwrap();
        assert_eq!(synced(), Some(true));
        // 読めないときは、済んでいないと決めつけない
        fs::write(state.join("status.json"), "{broken").unwrap();
        fs::write(state.join("state.json"), "{broken").unwrap();
        assert_eq!(synced(), None);
    }

    #[test]
    fn a_retried_download_that_leaves_conflicts_is_a_success() {
        assert!(succeeded("pull", Some(0)) && succeeded("pull", Some(3)) && succeeded("init", Some(0)));
        assert!(!succeeded("pull", Some(1)) && !succeeded("init", Some(3)) && !succeeded("pull", None));
        assert_eq!(cli_args("pull", None).unwrap(), ["sync", "once"]);
    }

    #[test]
    fn folders_inside_a_synced_place_are_reported() {
        let root = temp("cloud");
        fs::create_dir_all(root.join("Documents")).unwrap();
        let roots = [root.join("Documents")];
        assert!(folder_state(&root.join("Documents/Rootlore/a"), &roots).cloud);
        assert!(!folder_state(&root.join("Documents2/a"), &roots).cloud);
        assert!(!folder_state(&root.join("a"), &roots).cloud);
    }

    #[test]
    fn knows_whether_obsidian_lists_the_folder() {
        let root = temp("obsidian-list");
        let (list, folder) = (root.join("obsidian.json"), root.join("vault"));
        fs::create_dir_all(&folder).unwrap();
        assert_eq!(in_obsidian(&list, &folder), Some(false));
        let write = |v: serde_json::Value| fs::write(&list, v.to_string()).unwrap();
        write(serde_json::json!({ "updateDisabled": true }));
        assert_eq!(in_obsidian(&list, &folder), Some(false));
        write(serde_json::json!({ "vaults": { "a": { "path": root, "ts": 1, "open": true } } }));
        // 親が保管庫でも、このフォルダは登録されていない
        assert_eq!(in_obsidian(&list, &folder), Some(false));
        write(serde_json::json!({ "vaults": { "a": { "path": root }, "b": { "path": folder } } }));
        assert_eq!(in_obsidian(&list, &folder), Some(true));
        // 形が変わったら、分からない
        write(serde_json::json!({ "vaults": [{ "path": folder }] }));
        assert_eq!(in_obsidian(&list, &folder), None);
        write(serde_json::json!({ "vaults": { "a": { "location": folder } } }));
        assert_eq!(in_obsidian(&list, &folder), None);
        write(serde_json::json!({ "vaults": { "a": { "location": root }, "b": { "path": folder } } }));
        assert_eq!(in_obsidian(&list, &folder), Some(true));
        fs::write(&list, "{broken").unwrap();
        assert_eq!(in_obsidian(&list, &folder), None);
    }

    #[test]
    fn the_compared_repository_comes_from_the_preview_line() {
        assert_eq!(compared_repo("note\n{\"folder\":\"/x\",\"repo\":\"me/other\",\"branch\":\"main\"}\n").as_deref(), Some("other"));
        assert_eq!(compared_repo("nothing"), None);
    }

    #[cfg(unix)]
    #[test]
    fn waiting_for_sign_in_can_be_canceled() {
        let cancel = std::sync::Arc::new(AtomicBool::new(false));
        let later = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            later.store(true, Ordering::Relaxed);
        });
        let started = Instant::now();
        let r = run_cli_with(Path::new("/bin/sleep"), &["20".into()], Duration::from_secs(30), None, &cancel);
        assert!(started.elapsed() < Duration::from_secs(5));
        assert_eq!((r.ok, r.timed_out, r.output.as_str()), (false, false, CANCELED));
    }

    #[test]
    fn reads_status_json_written_by_the_cli() {
        let root = temp("status");
        let (p, folder, state) = set_up(&root);
        // cli/src/sync/status.rs の StatusFile をそのまま書いた形（使わない欄も含む）
        fs::write(
            state.join("status.json"),
            r#"{"version":1,"daemon":"running","pausedByUser":false,"updatedAt":100,"folder":"/x","lastRunAt":90,"lastPullAt":90,"lastPushAt":80,"pending":2,
               "conflicts":[{"note":"a.md","copy":"a.conflicted-20261212-101010.md"}],"held":[{"path":"Folder /a.md","kind":"taken"}],"stopReason":"deletes","lastError":null}"#,
        )
        .unwrap();
        let o = overview(&p, true, true, false, None);
        assert!(o.configured && o.folder_ok == Some(true) && o.obsidian && !o.allow_public && !o.autostart);
        assert_eq!(o.folder.as_deref(), Some(folder.to_string_lossy().as_ref()));
        assert_eq!(o.repo.as_deref(), Some("me/notes (main)"));
        // status.json が running と書いていても、常駐の鍵を誰も持っていなければ止まっている（強制終了の後など）
        assert_eq!(o.daemon, "stopped");
        let s = o.status.unwrap();
        assert_eq!((s.last_pull_at, s.last_push_at, s.pending), (Some(90), Some(80), Some(2)));
        assert_eq!(s.conflicts, vec![Conflict { note: "a.md".into(), copy: "a.conflicted-20261212-101010.md".into() }]);
        assert_eq!(s.held, vec![HeldName { path: "Folder /a.md".into(), kind: "taken".into() }]);
        // 前の版の CLI が書いた status.json（held がない）も読める
        assert!(serde_json::from_str::<Status>(r#"{"conflicts":[]}"#).unwrap().held.is_empty());
        assert_eq!(s.stop_reason.as_deref(), Some("deletes"));
    }

    #[test]
    fn a_missing_marker_or_broken_status_is_not_fatal() {
        let root = temp("broken");
        let (p, folder, state) = set_up(&root);
        fs::write(state.join("status.json"), "{not json").unwrap();
        fs::remove_file(folder.join(MARKER)).unwrap();
        let o = overview(&p, true, true, false, None);
        assert!(o.configured && o.folder_ok == Some(false));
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
        assert_eq!(
            cli_args("init", Some(&odd)).unwrap(),
            ["sync".to_string(), "init".to_string(), odd.to_string_lossy().into_owned(), "--progress-json".to_string()]
        );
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
        assert!(allowed_folder(default, None, &[default.to_path_buf()]));
        assert!(allowed_folder(picked, Some(picked), &[default.to_path_buf()]));
        assert!(!allowed_folder(&abs("/etc"), Some(picked), &[default.to_path_buf()]));
        assert!(!allowed_folder(Path::new("relative"), Some(Path::new("relative")), &[default.to_path_buf()]));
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
    fn progress_lines_are_passed_on_and_left_out_of_the_output() {
        assert_eq!(progress_line(r#"{"progress":{"done":3,"total":7}}"#), Some(Progress { done: 3, total: 7 }));
        for not in [r#"{"progress":{"done":8,"total":7}}"#, r#"{"progress":{"done":-1,"total":7}}"#, r#"{"folder":"x"}"#, "取り込みました: 3 件", "{\"progress\""] {
            assert_eq!(progress_line(not), None, "{not}");
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let root = temp("progress");
            let script = root.join("fake-cli");
            fs::write(
                &script,
                "#!/bin/sh\necho '同期フォルダ: x'\necho '{\"progress\":{\"done\":0,\"total\":2}}'\necho '{\"progress\":{\"done\":2,\"total\":2}}'\necho 'おわり'\n",
            )
            .unwrap();
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
            let seen = std::sync::Arc::new(Mutex::new(vec![]));
            let sink = seen.clone();
            let r = run_cli_with(&script, &[], Duration::from_secs(5), Some(Box::new(move |p| sink.lock().unwrap().push(p))), &AtomicBool::new(false));
            assert!(r.ok);
            assert_eq!(r.output, "同期フォルダ: x\nおわり");
            assert_eq!(*seen.lock().unwrap(), [Progress { done: 0, total: 2 }, Progress { done: 2, total: 2 }]);
        }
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
