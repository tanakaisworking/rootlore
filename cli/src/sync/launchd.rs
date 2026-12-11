// 常駐同期の自動起動。macOS は launchd の LaunchAgent（~/Library/LaunchAgents/app.rootlore.sync.plist）に登録する。
// ログインのたびに rootlore sync run を起こし（RunAtLoad）、異常終了したときだけ起こし直す（KeepAlive の SuccessfulExit = false）。
// ログは ~/Library/Logs/Rootlore/sync.log。実行ファイルはリンク先をたどった絶対パスで書く（Homebrew などのリンクが変わっても動く）。
// Windows は HKCU\Software\Microsoft\Windows\CurrentVersion\Run に「rootlore sync run」を窓なしで登録する設計（#18 の配布まで未対応）。

use std::fs;
use std::path::{Path, PathBuf};

use crate::Result;

pub const LABEL: &str = "app.rootlore.sync";
#[cfg(not(target_os = "macos"))]
const UNSUPPORTED: &str = "この OS では、まだ自動起動に対応していません（Windows は配布の準備ができてから対応します）。rootlore sync run を開いたままにすると同期を続けます";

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

#[cfg(not(target_os = "macos"))]
pub fn install() -> Result<PathBuf> {
    Err(UNSUPPORTED.into())
}

#[cfg(not(target_os = "macos"))]
pub fn uninstall() -> Result<bool> {
    Err(UNSUPPORTED.into())
}

#[cfg(not(target_os = "macos"))]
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
}
