//! Windows: アプリに同梱した CLI を、ターミナルや AI のツールから rootlore で呼べるようにする（Mac は cli_link.rs）。
//! 起動のたびに、インストール先の rootlore-cli.exe を bin\rootlore.exe に写し（中身が変わったときだけ）、
//! bin がユーザーの PATH になければ末尾に足す。末尾なので、別に入れた rootlore があればそちらが先に見つかる。
//! アプリを更新すると rootlore-cli.exe が新しくなり、次の起動で bin\rootlore.exe も新しくなる。
//! アンインストールでは bin を消す（windows/hooks.nsh）。PATH の項目は残るが、無いフォルダは無視される。
#![cfg_attr(not(windows), allow(dead_code))]
use std::fs;
use std::io;
use std::path::Path;

/// インストール先の中の、PATH に足すフォルダ
pub const BIN_DIR: &str = "bin";
const NAME: &str = "rootlore.exe";

#[derive(Debug, PartialEq)]
pub enum Copied {
    Copied,
    Kept,
}

/// bin_dir\rootlore.exe を source と同じ中身にする。大きさと更新時刻が同じなら触らない
pub fn refresh_copy(source: &Path, bin_dir: &Path) -> io::Result<Copied> {
    fs::create_dir_all(bin_dir)?;
    // 前に脇へ寄せたもの（そのとき動いていて消せなかった）を、毎回の起動で片付ける
    remove_old_copies(bin_dir);
    let target = bin_dir.join(NAME);
    let src = fs::metadata(source)?;
    let modified = src.modified()?;
    if let Ok(dst) = fs::metadata(&target) {
        if dst.len() == src.len() && dst.modified().ok() == Some(modified) {
            return Ok(Copied::Kept);
        }
    }
    // 別名で写してから入れ替える。途中で失敗しても、rootlore.exe が消えた状態にしない
    let staged = bin_dir.join(format!("{NAME}.new-{}", std::process::id()));
    let _ = fs::remove_file(&staged);
    fs::copy(source, &staged)?;
    fs::File::options().write(true).open(&staged)?.set_modified(modified)?;
    // 動いている rootlore.exe（sync run など）は上書きも削除もできないが、名前は変えられる。古いものは脇へ寄せる
    let old = bin_dir.join(format!("{NAME}.old-{}", std::process::id()));
    let moved = target.exists() && fs::rename(&target, &old).is_ok();
    if let Err(e) = fs::rename(&staged, &target) {
        let _ = fs::remove_file(&staged);
        if moved {
            let _ = fs::rename(&old, &target);
        }
        return Err(e);
    }
    remove_old_copies(bin_dir);
    Ok(Copied::Copied)
}

/// 脇へ寄せた古い rootlore.exe を消す（まだ動いているものは消えないので、次の起動に任せる）
fn remove_old_copies(bin_dir: &Path) {
    let Ok(entries) = fs::read_dir(bin_dir) else { return };
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().starts_with(&format!("{NAME}.old-")) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// PATH（; 区切り）に dir がなければ、末尾に足した値。あれば None。
/// 大文字小文字・末尾の \・引用符は区別せず、%LOCALAPPDATA% などは var で展開してから比べる
pub fn path_with(current: &str, dir: &str, var: impl Fn(&str) -> Option<String>) -> Option<String> {
    let normal = |entry: &str| expand(entry.trim().trim_matches('"'), &var).trim_end_matches('\\').to_lowercase();
    let wanted = normal(dir);
    if current.split(';').any(|entry| normal(entry) == wanted) {
        return None;
    }
    let base = current.trim_end_matches(';');
    Some(if base.is_empty() { dir.to_string() } else { format!("{base};{dir}") })
}

/// %NAME% を環境変数の値にする（無い名前と、閉じていない % はそのまま）
fn expand(text: &str, var: &impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(start) = rest.find('%') {
        let after = &rest[start + 1..];
        let Some(end) = after.find('%') else { break };
        out.push_str(&rest[..start]);
        match var(&after[..end]) {
            Some(value) => out.push_str(&value),
            None => out.push_str(&rest[start..start + end + 2]),
        }
        rest = &after[end + 1..];
    }
    out.push_str(rest);
    out
}

/// ユーザーの PATH（HKCU\Environment の Path）に dir を足す。足したら true。
/// 値の種類（%USERPROFILE% などを含む REG_EXPAND_SZ）はそのまま保ち、開いているアプリに変更を知らせる
#[cfg(windows)]
pub fn add_to_user_path(dir: &Path) -> Result<bool, String> {
    use windows_sys::Win32::Foundation::{ERROR_SUCCESS, LPARAM};
    use windows_sys::Win32::System::Registry::{RegCloseKey, RegOpenKeyExW, HKEY, HKEY_CURRENT_USER, KEY_QUERY_VALUE, KEY_SET_VALUE};
    use windows_sys::Win32::UI::WindowsAndMessaging::{SendMessageTimeoutW, HWND_BROADCAST, SMTO_ABORTIFHUNG, WM_SETTINGCHANGE};
    let dir = dir.to_str().ok_or("PATH に足すフォルダの名前が読めません")?;
    let mut key: HKEY = std::ptr::null_mut();
    // SAFETY: 開いたキーは、この関数の中で必ず閉じる
    let status = unsafe { RegOpenKeyExW(HKEY_CURRENT_USER, windows_sys::w!("Environment"), 0, KEY_QUERY_VALUE | KEY_SET_VALUE, &mut key) };
    if status != ERROR_SUCCESS {
        return Err(format!("HKCU\\Environment を開けません: {status}"));
    }
    let result = update_path_value(key, dir);
    // SAFETY: 上で開いたキー
    unsafe { RegCloseKey(key) };
    if result == Ok(true) {
        // SAFETY: 文字列は静的。応答しないウインドウは5秒で見切る
        unsafe {
            SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, 0, windows_sys::w!("Environment") as LPARAM, SMTO_ABORTIFHUNG, 5000, std::ptr::null_mut())
        };
    }
    result
}

#[cfg(windows)]
fn update_path_value(key: windows_sys::Win32::System::Registry::HKEY, dir: &str) -> Result<bool, String> {
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{RegQueryValueExW, RegSetValueExW, REG_EXPAND_SZ, REG_SZ, REG_VALUE_TYPE};
    let name = windows_sys::w!("Path");
    let mut kind: REG_VALUE_TYPE = 0;
    let mut size: u32 = 0;
    // SAFETY: 大きさだけを問い合わせる
    let status = unsafe { RegQueryValueExW(key, name, std::ptr::null(), &mut kind, std::ptr::null_mut(), &mut size) };
    let current = if status == ERROR_FILE_NOT_FOUND {
        kind = REG_EXPAND_SZ;
        String::new()
    } else if status != ERROR_SUCCESS {
        return Err(format!("PATH を読めません: {status}"));
    } else if kind != REG_SZ && kind != REG_EXPAND_SZ {
        // 文字列でない PATH は触らない
        return Err(format!("PATH の種類が文字列ではありません: {kind}"));
    } else {
        let mut buf = vec![0u16; size as usize / 2 + 1];
        let mut bytes = (buf.len() * 2) as u32;
        // SAFETY: buf は bytes バイトある
        let status = unsafe { RegQueryValueExW(key, name, std::ptr::null(), &mut kind, buf.as_mut_ptr().cast(), &mut bytes) };
        if status != ERROR_SUCCESS {
            return Err(format!("PATH を読めません: {status}"));
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16(&buf[..len]).map_err(|_| "PATH が読めない文字を含みます".to_string())?
    };
    let Some(next) = path_with(&current, dir, |name| std::env::var(name).ok()) else { return Ok(false) };
    let wide: Vec<u16> = next.encode_utf16().chain(Some(0)).collect();
    // SAFETY: wide は NUL で終わる UTF-16
    let status = unsafe { RegSetValueExW(key, name, 0, kind, wide.as_ptr().cast(), (wide.len() * 2) as u32) };
    if status != ERROR_SUCCESS {
        return Err(format!("PATH を書けません: {status}"));
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn adds_the_folder_only_once() {
        let dir = r"C:\Users\a\AppData\Local\Rootlore\bin";
        let var = |name: &str| (name.eq_ignore_ascii_case("LOCALAPPDATA")).then(|| r"C:\Users\a\AppData\Local".to_string());
        assert_eq!(path_with("", dir, var).as_deref(), Some(dir));
        assert_eq!(path_with(r"C:\x;%USERPROFILE%\y;", dir, var), Some(format!(r"C:\x;%USERPROFILE%\y;{dir}")));
        assert_eq!(path_with(r"C:\x;c:\users\a\appdata\local\rootlore\bin\", dir, var), None);
        assert_eq!(path_with(&format!(" {dir} ;C:\\x"), dir, var), None);
        assert_eq!(path_with(&format!("\"{dir}\""), dir, var), None);
        assert_eq!(path_with(r"%LOCALAPPDATA%\Rootlore\bin", dir, var), None);
        assert_eq!(path_with(r"%NOPE%\Rootlore\bin;50%", dir, var), Some(format!(r"%NOPE%\Rootlore\bin;50%;{dir}")));
        assert_eq!(path_with(r"C:\Users\a\AppData\Local\Rootlore", dir, var), Some(format!(r"C:\Users\a\AppData\Local\Rootlore;{dir}")));
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rootlore-cli-path-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn copies_when_the_bundled_cli_changes() {
        let dir = temp("copy");
        let cli = dir.join("rootlore-cli.exe");
        let bin = dir.join(BIN_DIR);
        fs::write(&cli, "v1").unwrap();
        assert_eq!(refresh_copy(&cli, &bin).unwrap(), Copied::Copied);
        assert_eq!(fs::read_to_string(bin.join(NAME)).unwrap(), "v1");
        assert_eq!(refresh_copy(&cli, &bin).unwrap(), Copied::Kept);
        // 前の起動で消せなかった古い写しは、写し直さない起動でも片付く
        fs::write(bin.join(format!("{NAME}.old-1")), "stale").unwrap();
        assert_eq!(refresh_copy(&cli, &bin).unwrap(), Copied::Kept);
        assert!(!bin.join(format!("{NAME}.old-1")).exists());
        // アプリの更新で新しくなった
        fs::write(&cli, "v2-new").unwrap();
        assert_eq!(refresh_copy(&cli, &bin).unwrap(), Copied::Copied);
        assert_eq!(fs::read_to_string(bin.join(NAME)).unwrap(), "v2-new");
        // 脇へ寄せた古いものと、写しかけのものは残らない
        let names: Vec<String> = fs::read_dir(&bin).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, vec![NAME.to_string()]);
        let _ = fs::remove_dir_all(dir);
    }
}
