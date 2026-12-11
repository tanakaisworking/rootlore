// 同期フォルダで扱うファイルと、大きさの上限。Worker の worker/file_rules.ts と同じ決まりを Rust で持つ
// （送ってから断られないように、送る前に同じ判定をする）。両方が docs/file_rules_cases.txt の例で一致を確かめる。
// 同期の対象は、このうち隠しフォルダを除いたもの（スキルの .claude/ は同期しない）と、有効にしたときの .obsidian/ の許可リスト。

pub const MB: usize = 1_048_576;
/** ノート・.canvas・.obsidian/ の設定（テキスト）の上限。3方向でまとめる対象を大きくしない */
pub const MAX_TEXT_BYTES: usize = MB;
/** 添付（画像・PDF）と .obsidian/plugins/<id>/main.js の上限 */
pub const MAX_BINARY_BYTES: usize = 10 * MB;
/** 1回の保存で送れる合計（Worker の MAX_TOTAL_BYTES） */
pub const MAX_TOTAL_BYTES: usize = 10 * MB;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Kind {
    Text,
    Binary,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rule {
    pub kind: Kind,
    pub max: usize,
}

impl Rule {
    /// 3方向でまとめられる大きさのテキストか
    pub fn mergeable(&self, len: usize) -> bool {
        self.kind == Kind::Text && len <= MAX_TEXT_BYTES
    }
}

const TEXT: Rule = Rule { kind: Kind::Text, max: MAX_TEXT_BYTES };
const LARGE_TEXT: Rule = Rule { kind: Kind::Text, max: MAX_BINARY_BYTES };
const BINARY: Rule = Rule { kind: Kind::Binary, max: MAX_BINARY_BYTES };

/** 添付の拡張子（大文字・小文字を区別しない） */
const BINARY_EXTENSIONS: [&str; 9] = ["png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "bmp", "pdf"];

/// 同期する範囲。obsidian は .obsidian/ の許可リスト、plugin_data はそのうちの plugins/<id>/data.json
/// （API キーが入りうるので、Public のリポジトリでは送らない）
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Scope {
    pub obsidian: bool,
    pub plugin_data: bool,
}

impl Scope {
    /// GitHub の一覧を覚えておくときの、いちばん広い範囲（今の範囲への絞り込みは周回ごとにする）
    pub const ALL: Scope = Scope { obsidian: true, plugin_data: true };
}

/// 空・長すぎ（UTF-16 で 1024 単位まで。JavaScript の length と同じ）・使えない文字（\ : 制御文字）を含まない
fn safe_path(path: &str) -> bool {
    !path.is_empty() && path.encode_utf16().count() <= 1024 && !path.chars().any(|c| c == '\\' || c == ':' || (c as u32) < 0x20 || c as u32 == 0x7f)
}

/// どの段も空でなく、. で始まらない
fn plain_segments(path: &str) -> bool {
    path.split('/').all(|s| !s.is_empty() && !s.starts_with('.'))
}

/// OS やエディタの一時ファイル・管理用のフォルダ（file_rules.ts の isExcludedName）
pub fn excluded_name(path: &str) -> bool {
    path.split('/').any(|s| {
        matches!(s, ".DS_Store" | "Thumbs.db" | "desktop.ini" | ".trash" | ".git" | ".rootlore-sync")
            || s.starts_with("~$")
            || s.starts_with(".#")
            || s.ends_with(".tmp")
            || s.ends_with(".swp")
            || s.contains(".vw-tmp-")
    })
}

fn skill_path(path: &str) -> bool {
    let id = path.strip_prefix(".claude/skills/").and_then(|rest| rest.strip_suffix("/SKILL.md"));
    id.is_some_and(|id| !id.is_empty() && id.split('-').all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())))
}

/// ノート（.md・.base、スキルの SKILL.md）として書けるか（file_rules.ts の isWritablePath）。
/// 前からある Worker が受け付けるのはこれだけなので、これ以外を断られたら「Worker が古い」と読む
pub fn writable_path(path: &str) -> bool {
    if !safe_path(path) || !(path.ends_with(".md") || path.ends_with(".base")) || path.starts_with("Library/Std/") {
        return false;
    }
    skill_path(path) || plain_segments(path)
}

/// .obsidian/ の許可リスト（file_rules.ts の obsidianRule）。workspace*.json とキャッシュは入らない
fn obsidian_rule(path: &str) -> Option<Rule> {
    let rest = path.strip_prefix(".obsidian/")?;
    if !safe_path(path) || excluded_name(path) {
        return None;
    }
    let parts: Vec<&str> = rest.split('/').collect();
    if !parts.iter().all(|p| !p.is_empty() && !p.starts_with('.')) {
        return None;
    }
    match parts.as_slice() {
        [file] => (file.ends_with(".json") && !file.starts_with("workspace")).then_some(TEXT),
        ["snippets", file] => file.ends_with(".css").then_some(TEXT),
        ["themes", _, file] => matches!(*file, "manifest.json" | "theme.css").then_some(TEXT),
        ["plugins", _, "main.js"] => Some(LARGE_TEXT),
        ["plugins", _, file] => matches!(*file, "manifest.json" | "styles.css" | "data.json").then_some(TEXT),
        _ => None,
    }
}

/// パスの種類と上限（file_rules.ts の classify）。obsidian_config は Worker への要求の obsidianConfig
pub fn classify(path: &str, obsidian_config: bool) -> Option<Rule> {
    if writable_path(path) {
        return Some(TEXT);
    }
    if obsidian_config && path.starts_with(".obsidian/") {
        return obsidian_rule(path);
    }
    if !safe_path(path) || !plain_segments(path) || path.starts_with("Library/Std/") || excluded_name(path) {
        return None;
    }
    let name = path.rsplit('/').next().unwrap_or(path);
    let (stem, extension) = name.rsplit_once('.')?;
    if stem.is_empty() {
        return None;
    }
    if extension == "canvas" {
        return Some(TEXT);
    }
    BINARY_EXTENSIONS.contains(&extension.to_ascii_lowercase().as_str()).then_some(BINARY)
}

/// プラグインの設定（.obsidian/plugins/<id>/data.json）か
pub fn plugin_data(path: &str) -> bool {
    path.starts_with(".obsidian/plugins/") && path.ends_with("/data.json")
}

/// 同期フォルダでそろえるファイルなら、その決まり。隠しフォルダ（スキルの .claude/ を含む）は .obsidian/ の許可リストだけ
pub fn sync_rule(path: &str, scope: Scope) -> Option<Rule> {
    if path.starts_with(".obsidian/") {
        if !scope.obsidian || (!scope.plugin_data && plugin_data(path)) {
            return None;
        }
        return obsidian_rule(path);
    }
    if !plain_segments(path) {
        return None;
    }
    classify(path, false)
}

/// 前からの Worker（Phase 1 より前）では断られる種類か（添付、.canvas、.obsidian/）
pub fn needs_new_worker(path: &str) -> bool {
    !writable_path(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn label(rule: Option<Rule>) -> &'static str {
        match rule {
            None => "no",
            Some(TEXT) => "text",
            Some(LARGE_TEXT) => "text10",
            Some(BINARY) => "binary",
            Some(other) => panic!("{other:?}"),
        }
    }

    /// docs/file_rules_cases.txt（Worker の vitest とデスクトップの cargo test も読む）の3列すべてに一致する
    #[test]
    fn rules_match_the_shared_case_table() {
        let mut rows = 0;
        for line in include_str!("../../../docs/file_rules_cases.txt").lines().filter(|l| !l.is_empty() && !l.starts_with('#')) {
            let columns: Vec<&str> = line.split('\t').collect();
            assert_eq!(columns.len(), 4, "{line}");
            let (plain, obsidian, note, path) = (columns[0], columns[1], columns[2], columns[3]);
            assert_eq!(label(classify(path, false)), plain, "既定: {path}");
            assert_eq!(label(classify(path, true)), obsidian, "obsidianConfig: {path}");
            assert_eq!(writable_path(path), note == "yes", "ノート: {path}");
            rows += 1;
        }
        assert!(rows > 80, "{rows}");
    }

    #[test]
    fn the_sync_scope_skips_hidden_folders_and_follows_the_obsidian_setting() {
        let off = Scope::default();
        let private = Scope { obsidian: true, plugin_data: true };
        let public = Scope { obsidian: true, plugin_data: false };
        let cases: [(&str, [&str; 3]); 10] = [
            ("日記/a.md", ["text", "text", "text"]),
            ("画像/a.png", ["binary", "binary", "binary"]),
            ("ボード/a.canvas", ["text", "text", "text"]),
            // スキルは Worker では書けるが、同期フォルダでは扱わない（隠しフォルダ）
            (".claude/skills/okf/SKILL.md", ["no", "no", "no"]),
            (".obsidian/app.json", ["no", "text", "text"]),
            (".obsidian/snippets/a.css", ["no", "text", "text"]),
            (".obsidian/plugins/x/main.js", ["no", "text10", "text10"]),
            (".obsidian/plugins/x/data.json", ["no", "text", "no"]),
            (".obsidian/workspace.json", ["no", "no", "no"]),
            ("a.txt", ["no", "no", "no"]),
        ];
        for (path, want) in cases {
            assert_eq!([label(sync_rule(path, off)), label(sync_rule(path, private)), label(sync_rule(path, public))], want, "{path}");
        }
        assert!(!needs_new_worker("a.md") && !needs_new_worker("a.base"));
        assert!(needs_new_worker("a.png") && needs_new_worker("a.canvas") && needs_new_worker(".obsidian/app.json"));
    }
}
