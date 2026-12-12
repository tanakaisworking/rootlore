// 常駐同期の自動起動（Windows）。HKCU\Software\Microsoft\Windows\CurrentVersion\Run に値 app.rootlore.sync を書き、
// ログインのたびに「"C:\Windows\System32\conhost.exe" --headless "<rootlore.exe>" sync run」を起こす。管理者権限は要らない。
// rootlore.exe はコンソールのプログラムなので、Run にそのまま書くとログインのたびに黒い窓（既定のターミナル）が開く。
// conhost.exe --headless は窓を作らない擬似コンソールで動かす（scripts/test-windows-sync-autostart.ps1 で、窓が出ないことを確かめる）。
// 登録と同時に常駐を窓なし（CREATE_NO_WINDOW）で起こす。前から動いていた常駐は止めてから起こし直す（macOS の bootout → bootstrap と同じ）。
// Run には異常終了で起こし直す仕組みがない。止まったら次のログインか rootlore sync install で動き出す。
// アプリに同梱した CLI（インストール先\rootlore-cli.exe）は登録しない。動いている exe はアプリの更新で上書きできないため、
// アプリが起動のたびに写す bin\rootlore.exe（PATH の rootlore。desktop/src-tauri/src/cli_path.rs）を登録する。
// ログは %LOCALAPPDATA%\jp.hibachi.rootlore\logs\sync.log（アプリのログと同じフォルダ）。launchd のように出力を付け替える仕組みが
// ないので、常駐が自分で追記する（daemon::log）。
#![cfg_attr(not(windows), allow(dead_code))]

use std::fs;
use std::path::{Path, PathBuf};

use crate::Result;

#[cfg(windows)]
use super::launchd::LABEL;

pub const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
/** タスクマネージャーの「スタートアップ アプリ」で無効にすると、ここに同じ名前の値で印が残る（Run の値があっても起こされない） */
pub const APPROVED_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
/** Run の値のコマンドラインの長さの上限（Microsoft の「Run and RunOnce Registry Keys」の 260 文字） */
pub const MAX_COMMAND: usize = 260;
/** 常駐が書く自分のプロセス番号（rootlore sync install / uninstall が、動いている常駐を止めるのに使う） */
pub const PID_FILE: &str = "daemon.pid";
/** アプリのインストール先にある同梱の CLI */
const APP_CLI: &str = "rootlore-cli.exe";

/// Run に書く文字列。conhost.exe --headless で、窓を出さずに sync run を動かす
pub fn command_line(conhost: &Path, exe: &Path) -> Result<String> {
    let line = format!("\"{}\" --headless \"{}\" sync run", conhost.display(), exe.display());
    if line.encode_utf16().count() > MAX_COMMAND {
        return Err(format!("rootlore の場所が深すぎて、自動起動に登録できません（{MAX_COMMAND} 文字まで）。短い場所に置いてから、もう一度試してください: {}", exe.display()));
    }
    Ok(line)
}

/// \\?\C:\… を C:\… に、\\?\UNC\server\… を \\server\… にする（canonicalize の結果を、Run と表示に使える形にする）
pub fn plain_path(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return PathBuf::from(format!(r"\\{rest}"));
    }
    if let Some(rest) = text.strip_prefix(r"\\?\") {
        return PathBuf::from(rest);
    }
    path.to_path_buf()
}

fn name_is(path: &Path, name: &str) -> bool {
    path.file_name().is_some_and(|n| n.to_string_lossy().eq_ignore_ascii_case(name))
}

/// アプリのインストール先（uninstall.exe がある）の CLI か。インストール先の rootlore-cli.exe と bin\rootlore.exe
pub fn in_app_install(exe: &Path) -> bool {
    let Some(dir) = exe.parent() else { return false };
    if dir.join("uninstall.exe").is_file() {
        return true;
    }
    name_is(dir, "bin") && dir.parent().is_some_and(|app| app.join("uninstall.exe").is_file())
}

/// 止めてよい常駐の実行ファイルの名前か。rootlore.exe・rootlore-cli.exe・単体の rootlore-windows-*.exe と、
/// アプリの更新で脇へ寄せた rootlore.exe.old-*。デスクトップアプリ（rootlore-desktop.exe）は含めない
pub fn daemon_image(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.starts_with("rootlore") && !name.starts_with("rootlore-desktop")
}

/// 自動起動に書く実行ファイル。リンクをたどった絶対パス。アプリのインストール先の rootlore-cli.exe なら bin\rootlore.exe に替える
pub fn autostart_exe(exe: &Path) -> Result<PathBuf> {
    let exe = plain_path(&fs::canonicalize(exe).map_err(|e| format!("rootlore の場所が分かりません: {}: {e}", exe.display()))?);
    let Some(dir) = exe.parent() else { return Ok(exe) };
    if !(name_is(&exe, APP_CLI) && dir.join("uninstall.exe").is_file()) {
        return Ok(exe);
    }
    let bin = dir.join("bin").join("rootlore.exe");
    if bin.is_file() {
        Ok(bin)
    } else {
        Err("Rootlore アプリを一度開いてから、もう一度試してください（アプリを開くと rootlore コマンドが用意されます）".into())
    }
}

/// 常駐のログ（%LOCALAPPDATA%\jp.hibachi.rootlore\logs\sync.log）
pub fn log_path() -> Option<PathBuf> {
    dirs::data_local_dir().map(|d| d.join("jp.hibachi.rootlore").join("logs").join("sync.log"))
}

/// ログに1行足す。書けなくても同期は続ける
pub fn append_log(line: &str) {
    let Some(path) = log_path() else { return };
    if let Some(dir) = path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = std::io::Write::write_all(&mut f, format!("{line}\n").as_bytes());
    }
}

/// ログが大きくなりすぎないようにする（launchd.rs と同じく、5MB を超えたら sync.log.1 に1世代だけ残す）。移したら true
pub fn keep_log_small() -> std::io::Result<bool> {
    match log_path() {
        Some(path) => super::launchd::rotate_log(&path, super::launchd::LOG_LIMIT),
        None => Ok(false),
    }
}

/// 登録の場所（表示用）
#[cfg(windows)]
fn place() -> PathBuf {
    PathBuf::from(format!(r"HKCU\{RUN_KEY}\{LABEL}"))
}

#[cfg(windows)]
pub fn install() -> Result<PathBuf> {
    let exe = autostart_exe(&std::env::current_exe().map_err(|e| format!("rootlore の場所が分かりません: {e}"))?)?;
    let system = std::env::var_os("SystemRoot").map(PathBuf::from).unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    let conhost = system.join("System32").join("conhost.exe");
    let line = command_line(&conhost, &exe)?;
    let before = registry::read()?;
    registry::write(&line)?;
    // タスクマネージャーで無効にされていたら、有効に戻す（install は「ログインで動かす」の指示なので）
    let approved = registry::delete_approval();
    // 動いている常駐は止めてから、新しい実行ファイルで起こす（実行ファイルの場所が変わっていても、新しい内容で動く）。
    // 止められなくても起こしてみる（古い常駐が動いていれば、新しいほうは already-running で何もせずに終わる）
    let stopped = stop_daemon();
    if let Err(e) = start(&exe) {
        // 新しく書いた登録だけ消す。前からあったもの（登録し直し）は残し、次のログインで動くようにする
        if before.is_none() {
            let _ = registry::delete();
        }
        return Err(e);
    }
    stopped?;
    approved?;
    Ok(place())
}

#[cfg(windows)]
pub fn uninstall() -> Result<bool> {
    // どれかが失敗しても残りはやる（登録を消せなくても常駐は止める）。最初の失敗を返す
    let removed = registry::delete();
    let approved = registry::delete_approval();
    let stopped = stop_daemon();
    stopped?;
    approved?;
    removed
}

#[cfg(windows)]
pub fn installed() -> bool {
    registry::read().is_ok_and(|v| v.is_some())
}

/// 常駐を窓なしで起こす。終わるのを待たない
#[cfg(windows)]
fn start(exe: &Path) -> Result<()> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    keep_std_handles_private();
    Command::new(exe)
        .args(["sync", "run"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP)
        .spawn()
        .map(drop)
        .map_err(|e| format!("同期を起動できません: {}: {e}", exe.display()))
}

/// 自分の標準入出力を、これから起こす常駐に引き継がせない。
/// デスクトップアプリは CLI の出力をパイプで読み、閉じるまで待つ。常駐がパイプを持ち続けると、アプリの待ちが終わらない
#[cfg(windows)]
fn keep_std_handles_private() {
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE};
    for which in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        // SAFETY: 自分の標準ハンドルの、引き継ぎの印を外すだけ
        unsafe {
            let handle = GetStdHandle(which);
            if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
                SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0);
            }
        }
    }
}

/// 動いている常駐を止めて、止まるまで待つ（最大 10 秒）。動いていなければ何もしない
#[cfg(windows)]
fn stop_daemon() -> Result<()> {
    use std::time::{Duration, Instant};
    let Some(config) = super::config::load()? else { return Ok(()) };
    let dir = super::open_dir(&config)?;
    if !super::status::daemon_alive(&dir) {
        return Ok(());
    }
    let pid = fs::read_to_string(dir.root.join(PID_FILE))
        .ok()
        .and_then(|t| t.trim().parse::<u32>().ok())
        .ok_or("動いている同期を見分けられません。タスクマネージャーで rootlore を終了してから、もう一度試してください")?;
    terminate(pid)?;
    let deadline = Instant::now() + Duration::from_secs(10);
    while super::status::daemon_alive(&dir) {
        if Instant::now() > deadline {
            return Err("動いている同期が止まりません。タスクマネージャーで rootlore を終了してから、もう一度試してください".into());
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    Ok(())
}

/// プロセスを終わらせる。実行ファイルの名前が rootlore で始まるものだけ（番号が別のプログラムに使い回されていたら触らない）
#[cfg(windows)]
fn terminate(pid: u32) -> Result<()> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, TerminateProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    };
    // SAFETY: 開いたハンドルは、この関数の中で必ず閉じる
    let handle = unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return Err(format!("動いている同期を止められません: {}", std::io::Error::last_os_error()));
    }
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    // SAFETY: buf は len 文字ある
    let named = unsafe { QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len) } != 0;
    let image = named.then(|| PathBuf::from(String::from_utf16_lossy(&buf[..len as usize])));
    let ours = image.as_deref().and_then(Path::file_name).is_some_and(|n| daemon_image(&n.to_string_lossy()));
    let result = if !ours {
        Err("動いている同期を見分けられません。タスクマネージャーで rootlore を終了してから、もう一度試してください".to_string())
    } else if unsafe { TerminateProcess(handle, 1) } != 0 {
        Ok(())
    } else {
        Err(format!("動いている同期を止められません: {}", std::io::Error::last_os_error()))
    };
    // SAFETY: 上で開いたハンドル
    unsafe { CloseHandle(handle) };
    result
}

/// HKCU の Run の値 app.rootlore.sync を読む・書く・消す
#[cfg(windows)]
mod registry {
    use super::{APPROVED_KEY, LABEL, RUN_KEY};
    use crate::Result;
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{
        RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ, RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
    };

    /// 文字列の値として読む（ほかのツールが REG_EXPAND_SZ で書いていても読める）
    const STRING: u32 = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(Some(0)).collect()
    }

    pub fn read() -> Result<Option<String>> {
        let (key, name) = (wide(RUN_KEY), wide(LABEL));
        let mut size: u32 = 0;
        // SAFETY: 大きさだけを問い合わせる
        let status = unsafe { RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), STRING, std::ptr::null_mut(), std::ptr::null_mut(), &mut size) };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS {
            return Err(format!("自動起動の登録を読めません: {status}"));
        }
        let mut buf = vec![0u16; size as usize / 2 + 1];
        let mut bytes = (buf.len() * 2) as u32;
        // SAFETY: buf は bytes バイトある
        let status = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), STRING, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut bytes)
        };
        if status == ERROR_FILE_NOT_FOUND {
            return Ok(None);
        }
        if status != ERROR_SUCCESS {
            return Err(format!("自動起動の登録を読めません: {status}"));
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        Ok(Some(String::from_utf16_lossy(&buf[..len])))
    }

    pub fn write(value: &str) -> Result<()> {
        let (key, name, data) = (wide(RUN_KEY), wide(LABEL), wide(value));
        // SAFETY: data は NUL で終わる UTF-16
        let status = unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr(), REG_SZ, data.as_ptr().cast(), (data.len() * 2) as u32) };
        if status != ERROR_SUCCESS {
            return Err(format!("自動起動に登録できません: {status}"));
        }
        Ok(())
    }

    /// 消したら true（もともとなければ false）
    pub fn delete() -> Result<bool> {
        delete_in(RUN_KEY)
    }

    /// タスクマネージャーの無効の印を消す
    pub fn delete_approval() -> Result<()> {
        delete_in(APPROVED_KEY).map(drop)
    }

    fn delete_in(key: &str) -> Result<bool> {
        let (key, name) = (wide(key), wide(LABEL));
        // SAFETY: 文字列は NUL で終わる UTF-16
        let status = unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), name.as_ptr()) };
        match status {
            ERROR_SUCCESS => Ok(true),
            ERROR_FILE_NOT_FOUND => Ok(false),
            _ => Err(format!("自動起動の登録を消せません: {status}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rootlore-winrun-{name}-{}", crate::random_hex(6)));
        fs::create_dir_all(&dir).unwrap();
        // Windows の canonicalize は \\?\ 付きを返す。autostart_exe と同じ形にそろえる
        plain_path(&fs::canonicalize(dir).unwrap())
    }

    #[test]
    fn the_run_entry_starts_sync_run_through_a_headless_console() {
        let line = command_line(Path::new(r"C:\Windows\System32\conhost.exe"), Path::new(r"C:\Users\山田 太郎\AppData\Local\Rootlore\bin\rootlore.exe")).unwrap();
        assert_eq!(line, r#""C:\Windows\System32\conhost.exe" --headless "C:\Users\山田 太郎\AppData\Local\Rootlore\bin\rootlore.exe" sync run"#);
        // Run の値は 260 文字まで（超えるものは登録しない）
        let deep = format!(r"C:\{}\rootlore.exe", "a".repeat(230));
        assert!(command_line(Path::new(r"C:\Windows\System32\conhost.exe"), Path::new(&deep)).unwrap_err().contains("260"));
    }

    #[test]
    fn only_the_cli_is_stopped_never_the_desktop_app() {
        for name in ["rootlore.exe", "ROOTLORE.EXE", "rootlore-cli.exe", "rootlore.exe.old-1234", "rootlore-windows-x86_64.exe"] {
            assert!(daemon_image(name), "{name}");
        }
        for name in ["rootlore-desktop.exe", "Rootlore-Desktop.exe", "explorer.exe", "notepad.exe"] {
            assert!(!daemon_image(name), "{name}");
        }
    }

    #[test]
    fn long_path_prefixes_are_removed() {
        assert_eq!(plain_path(Path::new(r"\\?\C:\Users\a\rootlore.exe")), PathBuf::from(r"C:\Users\a\rootlore.exe"));
        assert_eq!(plain_path(Path::new(r"\\?\UNC\server\share\rootlore.exe")), PathBuf::from(r"\\server\share\rootlore.exe"));
        assert_eq!(plain_path(Path::new(r"C:\x\rootlore.exe")), PathBuf::from(r"C:\x\rootlore.exe"));
    }

    #[test]
    fn the_app_bundled_cli_is_registered_through_the_copy_on_path() {
        // アプリのインストール先: rootlore-cli.exe・uninstall.exe・bin\rootlore.exe
        let app = temp("app");
        fs::write(app.join("uninstall.exe"), b"").unwrap();
        fs::write(app.join(APP_CLI), b"cli").unwrap();
        // アプリをまだ開いていない（bin がない）ときは、開くように案内する
        assert!(autostart_exe(&app.join(APP_CLI)).unwrap_err().contains("アプリを一度開いて"));
        fs::create_dir_all(app.join("bin")).unwrap();
        fs::write(app.join("bin").join("rootlore.exe"), b"cli").unwrap();
        assert_eq!(autostart_exe(&app.join(APP_CLI)).unwrap(), app.join("bin").join("rootlore.exe"));
        assert_eq!(autostart_exe(&app.join("bin").join("rootlore.exe")).unwrap(), app.join("bin").join("rootlore.exe"));
        assert!(in_app_install(&app.join(APP_CLI)));
        assert!(in_app_install(&app.join("bin").join("rootlore.exe")));
        // 別に入れた CLI（配布の単体ファイル）は、その場所のまま
        let solo = temp("solo");
        fs::write(solo.join(APP_CLI), b"cli").unwrap();
        fs::write(solo.join("rootlore.exe"), b"cli").unwrap();
        assert_eq!(autostart_exe(&solo.join(APP_CLI)).unwrap(), solo.join(APP_CLI));
        assert_eq!(autostart_exe(&solo.join("rootlore.exe")).unwrap(), solo.join("rootlore.exe"));
        assert!(!in_app_install(&solo.join("rootlore.exe")));
        assert!(autostart_exe(&solo.join("missing.exe")).is_err());
        let _ = fs::remove_dir_all(app);
        let _ = fs::remove_dir_all(solo);
    }
}

