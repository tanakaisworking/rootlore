//! rootlore update: 配布中の CLI が新しければ、取ってきて入れ替える。
//! 中身は、アプリの更新と同じ鍵（desktop/src-tauri/tauri.conf.json の plugins.updater.pubkey）の署名で確かめる。
//! アプリに同梱した CLI（.app の中）は入れ替えない。アプリを更新すると新しくなる（desktop/src-tauri/src/cli_link.rs）。
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use minisign_verify::{PublicKey, Signature};
use serde::{Deserialize, Serialize};

/// 最新のアプリのリリースに添付した cli-latest.json（desktop/README.md の「Standalone CLI releases」）
const MANIFEST: &str = "https://github.com/tanakaisworking/rootlore/releases/latest/download/cli-latest.json";
/// アプリの更新と同じ公開鍵。対になる秘密鍵で署名したものだけを入れる
const PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDA3RjNGMEJGQzNDOTMxMkQKUldRdE1jbkR2L0R6QjBNdG1oREhoTTN1WlJWcm9DMVZVMzlaSkpEeDVlQ0RjRUlwQUhwaFhTN0oK";
const MAX_SIZE: u64 = 64 << 20;

#[derive(Deserialize)]
struct Manifest {
    version: String,
    platforms: HashMap<String, Asset>,
}

#[derive(Deserialize)]
struct Asset {
    url: String,
    signature: String,
}

/// 新しい版があるかの確認は、1日に1回まで
const CHECK_SECS: u64 = 24 * 60 * 60;
/// 確認で配布情報を待つ最長の時間（待ち切れなくても、本来のコマンドはそのまま動く）
const CHECK_TIMEOUT: Duration = Duration::from_secs(3);

/// アプリに入っている rootlore か（.app の中、または Windows）。入れ替えも、更新の知らせも出さない
fn bundled(exe: &Path) -> bool {
    cfg!(windows) || exe.parent().is_some_and(|dir| dir.ends_with("Contents/MacOS"))
}

/// 配布情報の場所（ROOTLORE_UPDATE_MANIFEST で差し替えられる。配布前の確認用）
fn manifest_url() -> String {
    std::env::var("ROOTLORE_UPDATE_MANIFEST").unwrap_or_else(|_| MANIFEST.into())
}

/// 入れ替えたら true（最新だったら false）
pub fn run() -> Result<bool, String> {
    let exe = std::env::current_exe().and_then(fs::canonicalize).map_err(|e| format!("自分の場所が分かりません: {e}"))?;
    if bundled(&exe) {
        return Err("この rootlore は Rootlore アプリに入っているものです。アプリを更新すると新しくなります。".into());
    }
    // 配布情報の場所を差し替える（配布前の確認用）。中身は同じ鍵の署名で確かめるので、差し替えても署名のないものは入らない
    let manifest_url = manifest_url();
    // プロキシは配布情報の宛先（github.com）で決める。中身はそこから転送された先で受け取る
    let agent = crate::net::agent(&manifest_url, Duration::from_secs(120)).build();
    let manifest: Manifest = agent
        .get(&manifest_url)
        .call()
        .map_err(|e| format!("配布中の版を確かめられません: {e}"))?
        .into_json()
        .map_err(|e| format!("配布中の版の情報が読めません: {e}"))?;
    let current = env!("CARGO_PKG_VERSION");
    if !newer(&manifest.version, current)? {
        println!("最新です（{current}）。");
        return Ok(false);
    }
    let platform = platform(std::env::consts::OS, std::env::consts::ARCH, cfg!(target_env = "musl"));
    let file = format!("rootlore-{platform}");
    let asset = manifest
        .platforms
        .get(&platform)
        .ok_or_else(|| format!("{} には、この PC（{platform}）向けの版がありません。", manifest.version))?;
    let mut data = Vec::new();
    agent
        .get(&asset.url)
        .call()
        .map_err(|e| format!("新しい版を取ってこられません: {e}"))?
        .into_reader()
        .take(MAX_SIZE)
        .read_to_end(&mut data)
        .map_err(|e| format!("新しい版を取ってこられません: {e}"))?;
    verify(PUBKEY, &data, &asset.signature, &file)?;
    replace(&exe, &data, &manifest.version)?;
    println!("{current} から {} に更新しました。", manifest.version);
    Ok(true)
}

/// 最後に確認した時刻と、そのとき配布されていた版（cache_root/update-check.json）
#[derive(Serialize, Deserialize, Default)]
struct Check {
    checked_at: u64,
    latest: Option<String>,
}

fn due(checked_at: u64, now: u64) -> bool {
    // 未来の時刻（時計が戻った、など）は、確認していないものとして扱う
    checked_at > now || now - checked_at >= CHECK_SECS
}

fn message(latest: &str, current: &str) -> Option<String> {
    newer(latest, current).unwrap_or(false).then(|| format!("新しい版があります（{latest}）。rootlore update で更新できます"))
}

fn latest_version() -> Result<String, String> {
    #[derive(Deserialize)]
    struct Latest {
        version: String,
    }
    let url = manifest_url();
    let latest: Latest = crate::net::agent(&url, CHECK_TIMEOUT)
        .build()
        .get(&url)
        .call()
        .map_err(|e| e.to_string())?
        .into_json()
        .map_err(|e| e.to_string())?;
    version(&latest.version)?;
    Ok(latest.version)
}

/// コマンドの結果のあとに添える、新しい版の知らせ（1行）。単体で入れた rootlore だけ。
/// 確認は1日1回まで（失敗しても、その日はやり直さない）。入力は待たず、自動では更新しない。
/// 確認の失敗や書き込めないことは、本来のコマンドに影響させず、何も出さない。ROOTLORE_NO_UPDATE_CHECK を付けると確認しない
pub fn hint(dir: &Path, now: u64) -> Option<String> {
    if std::env::var_os("ROOTLORE_NO_UPDATE_CHECK").is_some() {
        return None;
    }
    let exe = std::env::current_exe().and_then(fs::canonicalize).ok()?;
    if bundled(&exe) {
        return None;
    }
    let path = dir.join("update-check.json");
    let mut check: Check = fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    if due(check.checked_at, now) {
        // 先に確認した印を書く（待っている間に別の rootlore が動いても、1日1回に収める）
        check.checked_at = now;
        let save = |check: &Check| fs::write(&path, serde_json::to_string(check).unwrap_or_default());
        save(&check).ok()?;
        if let Ok(latest) = latest_version() {
            check.latest = Some(latest);
            let _ = save(&check);
        }
    }
    message(check.latest.as_deref()?, env!("CARGO_PKG_VERSION"))
}

fn version(text: &str) -> Result<(u64, u64, u64), String> {
    let parts: Vec<u64> = text.trim().split('.').map(str::parse).collect::<Result<_, _>>().map_err(|_| format!("版の書き方が違います: {text}"))?;
    match parts[..] {
        [a, b, c] => Ok((a, b, c)),
        _ => Err(format!("版の書き方が違います: {text}")),
    }
}

fn newer(latest: &str, current: &str) -> Result<bool, String> {
    Ok(version(latest)? > version(current)?)
}

/// cli-latest.json の platforms の名前で、配布ファイルは rootlore-<この名前>。
/// 例: macos-aarch64、linux-x86_64（glibc）、linux-x86_64-musl（静的リンク）。musl の版は musl の版に入れ替える
fn platform(os: &str, arch: &str, musl: bool) -> String {
    if musl {
        format!("{os}-{arch}-musl")
    } else {
        format!("{os}-{arch}")
    }
}

/// 鍵も署名も、tauri signer が出す形（minisign の文面を base64 にしたもの）。
/// 署名に含まれるファイル名（trusted comment の file:）も確かめ、同じ鍵で署名したアプリの更新ファイルなどを取り違えて入れない
fn verify(pubkey: &str, data: &[u8], signature: &str, file: &str) -> Result<(), String> {
    let text = |b64: &str| STANDARD.decode(b64.trim()).ok().and_then(|b| String::from_utf8(b).ok());
    let key = text(pubkey).and_then(|t| PublicKey::decode(&t).ok()).ok_or("公開鍵が読めません")?;
    let sig = text(signature).and_then(|t| Signature::decode(&t).ok()).ok_or("署名が読めません")?;
    key.verify(data, &sig, true).map_err(|_| "署名が合いません。入れ替えをやめました。".to_string())?;
    let expected = format!("file:{file}");
    if !sig.trusted_comment().split('\t').any(|part| part == expected) {
        return Err("署名したファイルの名前が合いません。入れ替えをやめました。".into());
    }
    Ok(())
}

/// 同じフォルダに書き、取ってきた版が配布情報の版を名乗るか確かめてから置き換える
/// （配布情報だけ書き換えて、署名済みの古い版に戻させない）。途中で失敗しても、今の rootlore は残る
fn replace(exe: &Path, data: &[u8], version: &str) -> Result<(), String> {
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;
    let staged = exe.with_file_name(format!(".rootlore-update-{}", std::process::id()));
    let result = fs::write(&staged, data)
        .and_then(|_| {
            #[cfg(unix)]
            fs::set_permissions(&staged, fs::Permissions::from_mode(0o755))?;
            Ok(())
        })
        .map_err(|e| format!("{} を入れ替えられません: {e}", exe.display()))
        .and_then(|_| {
            let out = std::process::Command::new(&staged).arg("--version").output().map_err(|e| format!("新しい版を起動できません: {e}"))?;
            let named = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if named == format!("rootlore {version}") {
                Ok(())
            } else {
                Err(format!("新しい版が {version} ではありません（{named}）。入れ替えをやめました。"))
            }
        })
        .and_then(|_| fs::rename(&staged, exe).map_err(|e| format!("{} を入れ替えられません: {e}", exe.display())));
    if let Err(e) = result {
        let _ = fs::remove_file(&staged);
        return Err(e);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_versions() {
        assert!(newer("0.2.0", "0.1.9").unwrap());
        assert!(newer("0.10.0", "0.9.0").unwrap());
        assert!(!newer("0.1.0", "0.1.0").unwrap());
        assert!(!newer("0.1.0", "0.2.0").unwrap());
        assert!(newer("1.0", "0.1.0").is_err());
    }

    #[test]
    fn checks_at_most_once_a_day() {
        assert!(due(0, 100_000));
        assert!(!due(100_000, 100_000 + CHECK_SECS - 1));
        assert!(due(100_000, 100_000 + CHECK_SECS));
        // 時計が戻っても、確認が止まったままにならない
        assert!(due(200_000, 100_000));
    }

    #[test]
    fn tells_only_when_the_distributed_version_is_newer() {
        assert_eq!(message("0.3.0", "0.2.4").unwrap(), "新しい版があります（0.3.0）。rootlore update で更新できます");
        assert!(message("0.2.4", "0.2.4").is_none());
        assert!(message("0.2.3", "0.2.4").is_none());
        // 読めない版は、知らせない
        assert!(message("latest", "0.2.4").is_none());
    }

    #[test]
    fn the_running_version_can_be_compared() {
        // rootlore --version の版（Cargo.toml の version）が x.y.z で読めること。読めないと新旧を判定できない
        assert!(version(env!("CARGO_PKG_VERSION")).is_ok());
    }

    #[test]
    fn the_app_bundle_is_not_told_to_update() {
        assert!(!cfg!(windows) || bundled(Path::new("C:/x/rootlore.exe")));
        assert!(bundled(Path::new("/Applications/Rootlore.app/Contents/MacOS/rootlore")));
        assert_eq!(bundled(Path::new("/Users/me/.local/bin/rootlore")), cfg!(windows));
    }

    #[test]
    fn uses_the_app_update_key() {
        let conf: serde_json::Value = serde_json::from_str(include_str!("../../desktop/src-tauri/tauri.conf.json")).unwrap();
        assert_eq!(conf["plugins"]["updater"]["pubkey"], PUBKEY);
    }

    #[test]
    fn names_the_platform_like_the_release_files() {
        assert_eq!(platform("macos", "aarch64", false), "macos-aarch64");
        assert_eq!(platform("linux", "x86_64", false), "linux-x86_64");
        assert_eq!(platform("linux", "aarch64", true), "linux-aarch64-musl");
        // 配布の作業（.github/workflows/release-cli.yml）が作る名前と合わせる
        let workflow = include_str!("../../.github/workflows/release-cli.yml");
        for name in ["macos-aarch64", "linux-x86_64", "linux-aarch64", "linux-x86_64-musl", "linux-aarch64-musl"] {
            let entry = format!("platform: {name}");
            assert!(workflow.lines().any(|line| line.trim() == entry), "{name}");
        }
    }

    // テスト用の鍵で署名したもの（npx tauri signer generate / sign で作った）
    const TEST_PUBKEY: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDA4MjFBMTE5QjUzMzU0RDgKUldUWVZETzFHYUVoQ05vQTh4am9NcjdPa0w4TG5jczNKL0VabEFreVVQbEQyb3hEYnB6Rll4QW0K";
    const TEST_SIGNATURE: &str = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVUWVZETzFHYUVoQ0lJdnJ4NzY5bmRKTGtrUHB5S3N6VlJZejhEdE5ScTcwbmtTaDUvbVV0L3JLNTJiV3hsYmtZZElrbFBVVWdjS21LYzFKeWMwQVBsbGNTQ0N4cU9uSndVPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk0ODQ5MDkzCWZpbGU6ZGF0YQpMQUdXV002UU5nYXUvaFZoSU5tUEFJZzlQanlDY2c2TmdDY3pNaFpZM0VSU1dmOTJnMndUZzBod1RXeXRWNFl4UHdKTjhSVnZuL3BHaG5kMWdkaFFDZz09Cg==";

    #[test]
    fn accepts_only_signed_data() {
        assert!(verify(TEST_PUBKEY, b"rootlore test\n", TEST_SIGNATURE, "data").is_ok());
        assert!(verify(TEST_PUBKEY, b"rootlore test!\n", TEST_SIGNATURE, "data").is_err());
        assert!(verify(PUBKEY, b"rootlore test\n", TEST_SIGNATURE, "data").is_err());
        // 署名は正しくても、別の名前で署名したファイルは入れない
        assert!(verify(TEST_PUBKEY, b"rootlore test\n", TEST_SIGNATURE, "rootlore-macos-aarch64").is_err());
    }
}
