//! 手元のファイルシステムに置けるパスか。GitHub では使える名前でも、Windows では作れないものがある
//! （末尾の空白・ドット、< > " | ? * \ :、制御文字、CON や COM1 などの予約名）。
//! 取り込み（main.rs の pull）・書く前の確認・同期フォルダの計画（sync/plan.rs）がここを使い、
//! 置けないパスは全体を止めずに、そのパスだけ飛ばす。
//! 判定は OS によらず関数で持ち（Mac の cargo test でも確かめられる）、使うかどうかだけ OS で決める。

/// Windows の予約デバイス名（拡張子が付いても、大文字小文字が違っても予約）。CONIN$・CONOUT$ は Windows 11 でも作れない
const RESERVED: [&str; 24] = [
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9", "LPT1", "LPT2", "LPT3",
    "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9", "CONIN$", "CONOUT$",
];

/// Windows で作れるファイル名・フォルダ名（パスの1段）か
fn windows_segment_ok(segment: &str) -> bool {
    if segment.is_empty() || segment.ends_with([' ', '.']) {
        return false;
    }
    if segment.chars().any(|c| matches!(c, '<' | '>' | '"' | '|' | '?' | '*' | '\\' | ':') || (c as u32) < 0x20) {
        return false;
    }
    // CON、CON.txt、con.tar.gz は予約。最初のドットより前（末尾の空白は除く）で見る
    let stem = segment.split('.').next().unwrap_or(segment).trim_end_matches(' ');
    !RESERVED.iter().any(|r| r.eq_ignore_ascii_case(stem))
}

/// Windows で作れるパス（/ 区切り）か
pub fn windows_path_ok(path: &str) -> bool {
    path.split('/').all(windows_segment_ok)
}

/// この OS で手元に置けるパスか（Mac と Linux はこれまでどおり、すべて置ける）
pub fn storable_here(path: &str) -> bool {
    !cfg!(windows) || windows_path_ok(path)
}

/// 手元に残す写し（main.rs の keep_in）の名前。この OS で置けない名前なら、使えない文字を _ に替え、
/// 予約名には _ を前に付ける。置ける名前はそのまま（Mac と Linux では変わらない）
pub fn local_file_stem(name: &str) -> String {
    if storable_here(name) {
        return name.to_string();
    }
    windows_file_stem(name)
}

fn windows_file_stem(name: &str) -> String {
    let replaced: String = name
        .chars()
        .map(|c| if matches!(c, '<' | '>' | '"' | '|' | '?' | '*' | '\\' | ':' | '/') || (c as u32) < 0x20 { '_' } else { c })
        .collect();
    let trimmed = replaced.trim_end_matches([' ', '.']);
    if trimmed.is_empty() {
        "note".into()
    } else if windows_segment_ok(trimmed) {
        trimmed.into()
    } else {
        format!("_{trimmed}")
    }
}

/// 置けないパスを飛ばしたときの説明（取り込みと同期で同じ言い方にする）
pub const NOT_STORABLE: &str = "Windows では作れない名前（末尾の空白やドット、< > \" | ? * などの文字、CON や COM1 などの予約名）を含む";

#[cfg(test)]
mod tests {
    use super::{storable_here, windows_file_stem, windows_path_ok};

    /// 写しの名前は、うしろに「.日時-乱数.md」を付けても Windows で作れる
    #[test]
    fn kept_copies_get_a_windows_name() {
        for name in ["CON", "con", "a<b", "メモ ", "x.", "...", "Aux", "LPT1.tar", "日記"] {
            let stem = windows_file_stem(name);
            assert!(windows_path_ok(&format!("{stem}.20261212-000000-abcd.md")), "{name:?} -> {stem:?}");
        }
        assert_eq!(windows_file_stem("日記"), "日記");
        assert_eq!(windows_file_stem("CON"), "_CON");
        assert_eq!(windows_file_stem("a<b"), "a_b");
    }

    /// Windows（CI の windows-2025 で走る）では飛ばし、Mac と Linux ではこれまでどおり置く
    #[test]
    fn storable_here_follows_the_os() {
        assert!(storable_here("日記/メモ.md"));
        assert_eq!(storable_here("Folder /a.md"), !cfg!(windows));
        assert_eq!(storable_here("CON.md"), !cfg!(windows));
    }

    #[test]
    fn windows_names() {
        let ok = ["日記/メモ.md", "a/b c/d.md", "con-note.md", "CONSOLE.md", "COM10.md", "LPT0.md", "a.b/c.md", "x/.config.md", "NULL.md", "CONINX.md"];
        for path in ok {
            assert!(windows_path_ok(path), "{path}");
        }
        let bad = [
            "Folder /a.md",
            "a/b /c.md",
            "a./b.md",
            "note.md ",
            "note.",
            "a<b.md",
            "a>b.md",
            "a\"b.md",
            "a|b.md",
            "a?b.md",
            "a*b.md",
            "a\\b.md",
            "C:/x.md",
            "a\u{1}b.md",
            "tab\there.md",
            "CON.md",
            "con.md",
            "Aux/x.md",
            "nul",
            "x/Com1.txt",
            "LPT9.tar.md",
            "PRN .md",
            "CONIN$.md",
            "conout$",
            "a//b.md",
        ];
        for path in bad {
            assert!(!windows_path_ok(path), "{path:?}");
        }
    }
}
