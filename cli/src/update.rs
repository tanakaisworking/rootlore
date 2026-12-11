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
use serde::Deserialize;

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

/// 入れ替えたら true（最新だったら false）
pub fn run() -> Result<bool, String> {
    let exe = std::env::current_exe().and_then(fs::canonicalize).map_err(|e| format!("自分の場所が分かりません: {e}"))?;
    if cfg!(windows) || exe.parent().is_some_and(|dir| dir.ends_with("Contents/MacOS")) {
        return Err("この rootlore は Rootlore アプリに入っているものです。アプリを更新すると新しくなります。".into());
    }
    // 配布情報の場所を差し替える（配布前の確認用）。中身は同じ鍵の署名で確かめるので、差し替えても署名のないものは入らない
    let manifest_url = std::env::var("ROOTLORE_UPDATE_MANIFEST").unwrap_or_else(|_| MANIFEST.into());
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
