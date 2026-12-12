// 常駐同期の自動起動。macOS は launchd の LaunchAgent（~/Library/LaunchAgents/app.rootlore.sync.plist）に登録する。
// ログインのたびに rootlore sync run を起こし（RunAtLoad）、異常終了したときだけ起こし直す（KeepAlive の SuccessfulExit = false）。
// ログは ~/Library/Logs/Rootlore/sync.log。5MB を超えたら sync.log.1 に1世代だけ残す（keep_log_small）。
// 実行ファイルはリンク先をたどった絶対パスで書く（Homebrew などのリンクが変わっても動く）。
// Windows は HKCU\Software\Microsoft\Windows\CurrentVersion\Run に登録する（windows_run.rs。install などは下で同じ名前に付け替える）。

use std::fs;
use std::path::{Path, PathBuf};

use crate::Result;

pub const LABEL: &str = "app.rootlore.sync";
/** sync.log がこれを超えたら、sync.log.1 に移して空にする */
pub const LOG_LIMIT: u64 = 5 * 1024 * 1024;
#[cfg(not(any(target_os = "macos", windows)))]
const UNSUPPORTED: &str = "この OS では、まだ自動起動に対応していません（macOS と Windows だけです）。rootlore sync run を開いたままにすると同期を続けます";

#[cfg(windows)]
pub use super::windows_run::{install, installed, keep_log_small, uninstall};

/// 自動起動に書く実行ファイル。リンクをたどった先の絶対パス
pub fn resolve_exe(exe: &Path) -> Result<PathBuf> {
    fs::canonicalize(exe).map_err(|e| format!("rootlore の場所が分かりません: {}: {e}", exe.display()))
}

fn xml(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;")
}

/// LaunchAgent の中身。env は常駐にも渡す環境変数（接続先の ROOTLORE_URL など）
pub fn plist(exe: &Path, log: &Path, env: &[(String, String)]) -> String {
    let mut env_xml = String::new();
    if !env.is_empty() {
        env_xml.push_str("  <key>EnvironmentVariables</key>\n  <dict>\n");
        for (k, v) in env {
            env_xml.push_str(&format!("    <key>{}</key>\n    <string>{}</string>\n", xml(k), xml(v)));
        }
        env_xml.push_str("  </dict>\n");
    }
    let exe = xml(&exe.to_string_lossy());
    let log = xml(&log.to_string_lossy());
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>sync</string>
    <string>run</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>{log}</string>
  <key>StandardErrorPath</key>
  <string>{log}</string>
{env_xml}</dict>
</plist>
"#
    )
}

/// 常駐に引き継ぐ環境変数（設定されているものだけ）
fn inherited_env() -> Vec<(String, String)> {
    ["ROOTLORE_URL", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"]
        .iter()
        .filter_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()).map(|v| (k.to_string(), v)))
        .collect()
}

/// 置き場所（テストでは一時フォルダに差し替える）と、launchctl の呼び出し
pub struct Places {
    pub agents: PathBuf,
    pub logs: PathBuf,
}

impl Places {
    pub fn plist_path(&self) -> PathBuf {
        self.agents.join(format!("{LABEL}.plist"))
    }
    pub fn log_path(&self) -> PathBuf {
        self.logs.join("sync.log")
    }
}

#[cfg(target_os = "macos")]
fn places() -> Result<Places> {
    let home = dirs::home_dir().ok_or("ホームフォルダが分かりません")?;
    Ok(Places { agents: home.join("Library/LaunchAgents"), logs: home.join("Library/Logs/Rootlore") })
}

#[cfg(target_os = "macos")]
fn launchctl(args: &[&str]) -> Result<()> {
    let out = std::process::Command::new("/bin/launchctl").args(args).output().map_err(|e| format!("launchctl を起動できません: {e}"))?;
    if out.status.success() {
        return Ok(());
    }
    Err(format!("launchctl {} が失敗しました: {}", args.first().unwrap_or(&""), String::from_utf8_lossy(&out.stderr).trim()))
}

#[cfg(target_os = "macos")]
fn domain() -> Result<String> {
    let out = std::process::Command::new("/usr/bin/id").arg("-u").output().map_err(|e| format!("id -u を起動できません: {e}"))?;
    let uid = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if uid.is_empty() || !uid.bytes().all(|b| b.is_ascii_digit()) {
        return Err("ユーザーの番号が分かりません".into());
    }
    Ok(format!("gui/{uid}"))
}

/// plist を書く（中身が同じでも書き直す）
pub fn write_plist(places: &Places, exe: &Path) -> Result<PathBuf> {
    fs::create_dir_all(&places.agents).map_err(|e| format!("{}: {e}", places.agents.display()))?;
    fs::create_dir_all(&places.logs).map_err(|e| format!("{}: {e}", places.logs.display()))?;
    let path = places.plist_path();
    // 本人だけが読める（引き継ぐ環境変数に、プロキシの資格情報が入っていることがある）
    crate::write_private(&path, plist(&resolve_exe(exe)?, &places.log_path(), &inherited_env()).as_bytes())?;
    Ok(path)
}

/// ログが limit を超えていたら、path.1 に写して（前の .1 は上書き）空にする。移したら true。
/// launchd はログを追記で開いて常駐に渡すので、名前を変えずに空にすれば、常駐はそのまま空のログの先頭から書き続ける
/// （名前を変えると、常駐は開いたままの古いファイル＝.1 に書き続けてしまう）
pub fn rotate_log(path: &Path, limit: u64) -> std::io::Result<bool> {
    match fs::metadata(path) {
        Ok(meta) if meta.len() > limit => {}
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e),
    }
    let mut old = path.as_os_str().to_owned();
    old.push(".1");
    fs::copy(path, PathBuf::from(old))?;
    fs::OpenOptions::new().write(true).open(path)?.set_len(0)?;
    Ok(true)
}

/// 常駐のログ（~/Library/Logs/Rootlore/sync.log）が大きくなりすぎないようにする。移したら true
#[cfg(target_os = "macos")]
pub fn keep_log_small() -> std::io::Result<bool> {
    let places = places().map_err(std::io::Error::other)?;
    rotate_log(&places.log_path(), LOG_LIMIT)
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn keep_log_small() -> std::io::Result<bool> {
    Ok(false)
}

/// 常駐のログの場所（案内用）
pub fn log_hint() -> String {
    if cfg!(windows) {
        super::windows_run::log_path().map(|p| p.display().to_string()).unwrap_or_else(|| r"%LOCALAPPDATA%\jp.hibachi.rootlore\logs\sync.log".into())
    } else {
        "~/Library/Logs/Rootlore/sync.log".into()
    }
}

#[cfg(target_os = "macos")]
pub fn install() -> Result<PathBuf> {
    let places = places()?;
    let exe = std::env::current_exe().map_err(|e| format!("rootlore の場所が分かりません: {e}"))?;
    let existed = places.plist_path().is_file();
    let path = write_plist(&places, &exe)?;
    let domain = domain()?;
    // 登録済みなら外してから入れ直す（実行ファイルの場所や環境変数が変わっていても、新しい内容で動く）
    let _ = launchctl(&["bootout", &format!("{domain}/{LABEL}")]);
    // bootout は少し遅れて終わる。終わる前の bootstrap は失敗するので、何回かやり直す
    let mut result = Ok(());
    for _ in 0..5 {
        result = launchctl(&["bootstrap", &domain, &path.to_string_lossy()]);
        if result.is_ok() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_secs(1));
    }
    if let Err(e) = result {
        // 新しく書いた plist だけ消す。前からあったもの（登録し直し）は残し、次のログインで動くようにする
        if !existed {
            let _ = fs::remove_file(&path);
        }
        return Err(e);
    }
    Ok(path)
}

#[cfg(target_os = "macos")]
pub fn uninstall() -> Result<bool> {
    let places = places()?;
    let path = places.plist_path();
    let _ = launchctl(&["bootout", &format!("{}/{LABEL}", domain()?)]);
    match fs::remove_file(&path) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

#[cfg(target_os = "macos")]
pub fn installed() -> bool {
    places().is_ok_and(|p| p.plist_path().is_file())
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn install() -> Result<PathBuf> {
    Err(UNSUPPORTED.into())
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn uninstall() -> Result<bool> {
    Err(UNSUPPORTED.into())
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn installed() -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_agent_starts_at_login_restarts_only_after_a_crash_and_logs_to_the_logs_folder() {
        let text = plist(Path::new("/opt/rootlore/bin/rootlore"), Path::new("/Users/me/Library/Logs/Rootlore/sync.log"), &[("ROOTLORE_URL".into(), "http://127.0.0.1:8790/?a=1&b=<2>".into())]);
        for want in [
            "<string>app.rootlore.sync</string>",
            "<string>/opt/rootlore/bin/rootlore</string>\n    <string>sync</string>\n    <string>run</string>",
            "<key>RunAtLoad</key>\n  <true/>",
            "<key>KeepAlive</key>\n  <dict>\n    <key>SuccessfulExit</key>\n    <false/>",
            "<key>StandardOutPath</key>\n  <string>/Users/me/Library/Logs/Rootlore/sync.log</string>",
            "<key>StandardErrorPath</key>\n  <string>/Users/me/Library/Logs/Rootlore/sync.log</string>",
            "<key>ROOTLORE_URL</key>\n    <string>http://127.0.0.1:8790/?a=1&amp;b=&lt;2&gt;</string>",
        ] {
            assert!(text.contains(want), "{want}\n---\n{text}");
        }
        assert!(!plist(Path::new("/x"), Path::new("/y"), &[]).contains("EnvironmentVariables"));
    }

    #[cfg(unix)]
    #[test]
    fn the_executable_is_written_with_links_resolved() {
        let root = std::env::temp_dir().join(format!("rootlore-launchd-test-{}", crate::random_hex(6)));
        let real = root.join("Cellar/rootlore/0.3.0/bin/rootlore");
        fs::create_dir_all(real.parent().unwrap()).unwrap();
        fs::write(&real, b"#!/bin/sh\n").unwrap();
        let link = root.join("bin/rootlore");
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let places = Places { agents: root.join("LaunchAgents"), logs: root.join("Logs/Rootlore") };
        let path = write_plist(&places, &link).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        let real = fs::canonicalize(&real).unwrap();
        assert!(text.contains(&format!("<string>{}</string>", real.display())), "{text}");
        assert!(places.logs.is_dir());
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        assert!(resolve_exe(&root.join("missing")).is_err());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn the_log_keeps_one_older_file_once_it_grows_past_the_limit() {
        use std::io::Write;
        let root = std::env::temp_dir().join(format!("rootlore-log-test-{}", crate::random_hex(6)));
        fs::create_dir_all(&root).unwrap();
        let log = root.join("sync.log");
        let old = root.join("sync.log.1");
        // まだないログには何もしない
        assert!(!rotate_log(&log, 10).unwrap());
        assert!(!log.exists() && !old.exists());
        // launchd と同じく追記で開いたまま書き続ける
        let mut writer = fs::OpenOptions::new().create(true).append(true).open(&log).unwrap();
        writer.write_all(b"first line\n").unwrap();
        // 上限以下なら触らない
        assert!(!rotate_log(&log, 11).unwrap());
        assert_eq!(fs::read(&log).unwrap(), b"first line\n");
        // 上限を超えたら .1 に残して空にする
        writer.write_all(b"second\n").unwrap();
        assert!(rotate_log(&log, 11).unwrap());
        assert_eq!(fs::read(&old).unwrap(), b"first line\nsecond\n");
        assert_eq!(fs::metadata(&log).unwrap().len(), 0);
        // 開いたままの書き手は、空になったログの先頭から続ける（穴や NUL が入らない）
        writer.write_all(b"third\n").unwrap();
        assert_eq!(fs::read(&log).unwrap(), b"third\n");
        // 次に超えたときは、前の .1 を上書きする（残すのは1世代だけ）
        writer.write_all(b"fourth line\n").unwrap();
        assert!(rotate_log(&log, 11).unwrap());
        assert_eq!(fs::read(&old).unwrap(), b"third\nfourth line\n");
        assert!(!root.join("sync.log.2").exists());
        let _ = fs::remove_dir_all(root);
    }
}
