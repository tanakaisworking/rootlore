//! 来歴（誰が・どのモデルが・どの経路で書いたか）。Worker がコミットメッセージ末尾の Git trailer にする（worker/provenance.ts）。
//! 値は書き手の自己申告で、認証ではない。ここでは送る前に同じ規則で確かめる（不正な値は、フラグならエラー、環境変数なら警告して無視）。
//! 規則は Worker・デスクトップ（direct_write.rs）と同じで、例は docs/provenance_cases.txt（3者の test が読む）。

use serde_json::{json, Value};

/// actor・model の長さの上限（Unicode のコードポイント数）
pub const MAX_NAME: usize = 64;

/// 経路の名前（Worker の worker/provenance.ts の VIAS と同じ）
pub const VIAS: [&str; 5] = ["web", "app", "cli", "mcp", "obsidian-sync"];

pub fn is_via(value: &str) -> bool {
    VIAS.contains(&value)
}

/// 書き込みに添える来歴
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Provenance {
    pub via: &'static str,
    pub actor: Option<String>,
    pub model: Option<String>,
}

/// Unicode の書式文字（Cf）。Rust の標準ライブラリには判定がないので、範囲で持つ（TypeScript 側は \p{Cf}）
fn is_format(c: char) -> bool {
    matches!(c as u32,
        0x00AD | 0x0600..=0x0605 | 0x061C | 0x06DD | 0x070F | 0x0890..=0x0891 | 0x08E2 | 0x180E
        | 0x200B..=0x200F | 0x202A..=0x202E | 0x2060..=0x2064 | 0x2066..=0x206F | 0xFEFF | 0xFFF9..=0xFFFB
        | 0x110BD | 0x110CD | 0x13430..=0x1343F | 0x1BCA0..=0x1BCA3 | 0x1D173..=0x1D17A | 0xE0001 | 0xE0020..=0xE007F)
}

/// 使えない文字。制御文字（Cc）、書式文字（Cf。双方向制御 U+202E、ゼロ幅、BOM U+FEFF など）、行・段落の区切り（U+2028・U+2029）。
/// 前後の空白を除く前の値で調べる（JavaScript の trim は U+FEFF も除くが Rust は除かないので、除いたあとで調べると 3 実装で結果が割れる）
fn forbidden(c: char) -> bool {
    c.is_control() || is_format(c) || c == '\u{2028}' || c == '\u{2029}'
}

/// actor。前後の空白を除いた、制御文字のない UTF-8（日本語の名前も通す）で最大 64 文字。不正なら None
pub fn clean_actor(value: &str) -> Option<String> {
    if value.chars().any(forbidden) {
        return None;
    }
    let text = value.trim();
    if text.is_empty() || text.chars().count() > MAX_NAME {
        return None;
    }
    Some(text.to_string())
}

/// model。ASCII の [A-Za-z0-9 ._:@/+()-] だけで最大 64 文字。不正なら None
pub fn clean_model(value: &str) -> Option<String> {
    if value.chars().any(forbidden) {
        return None;
    }
    let text = value.trim();
    let allowed = |c: char| c.is_ascii_alphanumeric() || " ._:@/+()-".contains(c);
    if text.is_empty() || text.chars().count() > MAX_NAME || !text.chars().all(allowed) {
        return None;
    }
    Some(text.to_string())
}

impl Provenance {
    fn new(via: &'static str, actor: Option<String>, model: Option<String>) -> Self {
        debug_assert!(is_via(via), "{via}");
        Provenance { via, actor, model }
    }

    /// rootlore write・append・resolve。actor は人かどうか分からないので、指定がなければ付けない
    pub fn cli(actor: Option<String>, model: Option<String>) -> Self {
        Provenance::new("cli", actor, model)
    }

    /// rootlore sync（Obsidian での編集。書き手は Worker が human にする）
    pub fn obsidian_sync() -> Self {
        Provenance::new("obsidian-sync", None, None)
    }

    /// 書き込みの本文の provenance
    pub fn to_json(&self) -> Value {
        let mut out = json!({ "via": self.via });
        if let Some(actor) = &self.actor {
            out["actor"] = json!(actor);
        }
        if let Some(model) = &self.model {
            out["model"] = json!(model);
        }
        out
    }
}

/// 書き手の指定。フラグ（--by・--model）が環境変数（ROOTLORE_ACTOR・ROOTLORE_MODEL）より先。
/// フラグは parse の時点で確かめ済み。環境変数が不正なら警告を返し、その項目は付けない（シェルの設定ミスで書き込みを止めない）
pub fn writer(flag_by: Option<&str>, flag_model: Option<&str>, env_by: Option<&str>, env_model: Option<&str>) -> (Provenance, Vec<String>) {
    let mut warnings = Vec::new();
    let mut pick = |flag: Option<&str>, env: Option<&str>, name: &str, clean: fn(&str) -> Option<String>| -> Option<String> {
        if let Some(value) = flag {
            return clean(value);
        }
        let value = env?;
        let cleaned = clean(value);
        if cleaned.is_none() && !value.trim().is_empty() {
            warnings.push(format!("環境変数 {name} の値が使えないため、来歴には付けません（制御文字なし、{MAX_NAME}文字まで。model は英数字と . _ : @ / + ( ) - 空白だけ）"));
        }
        cleaned
    };
    let actor = pick(flag_by, env_by, "ROOTLORE_ACTOR", clean_actor);
    let model = pick(flag_model, env_model, "ROOTLORE_MODEL", clean_model);
    (Provenance::cli(actor, model), warnings)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 表の値の書き方（\n \r \t \0 \x7f \x85 \u2028 \u2029 と {字*N}）を文字に戻す
    fn decode(text: &str) -> String {
        let mut out = String::new();
        let mut rest = text;
        while let Some(c) = rest.chars().next() {
            if c == '{' {
                if let Some((body, after)) = rest[1..].split_once('}') {
                    if let Some((ch, n)) = body.rsplit_once('*') {
                        if let (Some(ch), Ok(n)) = (ch.chars().next(), n.parse::<usize>()) {
                            out.extend(std::iter::repeat(ch).take(n));
                            rest = after;
                            continue;
                        }
                    }
                }
            }
            if c == '\\' {
                let table = [("\\n", '\n'), ("\\r", '\r'), ("\\t", '\t'), ("\\0", '\0')];
                if let Some((key, ch)) = table.iter().find(|(key, _)| rest.starts_with(key)) {
                    out.push(*ch);
                    rest = &rest[key.len()..];
                    continue;
                }
                // \xHH（2桁）と \uHHHH（4桁）。16進
                let digits = if rest.starts_with("\\x") { 2 } else if rest.starts_with("\\u") { 4 } else { 0 };
                if digits > 0 {
                    if let Some(ch) = rest.get(2..2 + digits).and_then(|h| u32::from_str_radix(h, 16).ok()).and_then(char::from_u32) {
                        out.push(ch);
                        rest = &rest[2 + digits..];
                        continue;
                    }
                }
            }
            out.push(c);
            rest = &rest[c.len_utf8()..];
        }
        out
    }

    /// docs/provenance_cases.txt（Worker の vitest と desktop の cargo test も読む）に一致する
    #[test]
    fn values_match_the_shared_case_table() {
        let mut rows = 0;
        for line in include_str!("../../docs/provenance_cases.txt").lines().filter(|l| !l.is_empty() && !l.starts_with('#')) {
            let columns: Vec<&str> = line.split('\t').collect();
            let (kind, ok, value) = (columns[0], columns[1] == "ok", decode(columns[2]));
            let expected = columns.get(3).map(|e| decode(e));
            match kind {
                "actor" => assert_eq!(clean_actor(&value), if ok { expected } else { None }, "{line}"),
                "model" => assert_eq!(clean_model(&value), if ok { expected } else { None }, "{line}"),
                "via" => assert_eq!(is_via(&value), ok, "{line}"),
                other => panic!("{other}"),
            }
            rows += 1;
        }
        assert!(rows > 30);
    }

    #[test]
    fn flags_beat_environment_variables_and_bad_environment_values_are_dropped_with_a_warning() {
        let (p, w) = writer(Some("秘書"), None, Some("env-bot"), Some("m-1"));
        assert_eq!(p, Provenance::cli(Some("秘書".into()), Some("m-1".into())));
        assert!(w.is_empty());
        let (p, w) = writer(None, None, Some("a\nb"), Some("モデル"));
        assert_eq!(p, Provenance::cli(None, None));
        assert_eq!(w.len(), 2);
        // 空の環境変数は、設定していないのと同じ
        let (p, w) = writer(None, None, Some(""), Some("  "));
        assert_eq!(p, Provenance::cli(None, None));
        assert!(w.is_empty());
    }

    #[test]
    fn json_has_only_the_values_that_exist() {
        assert_eq!(Provenance::cli(None, None).to_json(), json!({ "via": "cli" }));
        assert_eq!(Provenance::cli(Some("a".into()), Some("m".into())).to_json(), json!({ "via": "cli", "actor": "a", "model": "m" }));
        assert_eq!(Provenance::obsidian_sync().to_json(), json!({ "via": "obsidian-sync" }));
    }
}
