//! 来歴（誰が・どのモデルが・どの経路で書いたか）。Worker がコミットメッセージ末尾の Git trailer にする（worker/provenance.ts）。
//! 値は書き手の自己申告で、認証ではない。ここでは送る前に同じ規則で確かめる（不正な値は、フラグならエラー、環境変数なら警告して無視）。
//! 規則は Worker・デスクトップ（direct_write.rs）と同じで、例は docs/provenance_cases.txt（3者の test が読む）。

use serde_json::{json, Value};

/// actor・model の長さの上限（Unicode のコードポイント数）
pub const MAX_NAME: usize = 64;

/// 書き込みに添える来歴
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Provenance {
    pub via: &'static str,
    pub actor: Option<String>,
    pub model: Option<String>,
}

fn is_control(c: char) -> bool {
    c.is_control() || c == '\u{2028}' || c == '\u{2029}'
}

/// actor。前後の空白を除いた、制御文字のない UTF-8（日本語の名前も通す）で最大 64 文字。不正なら None
pub fn clean_actor(value: &str) -> Option<String> {
    let text = value.trim();
    if text.is_empty() || text.chars().any(is_control) || text.chars().count() > MAX_NAME {
        return None;
    }
    Some(text.to_string())
}

/// model。ASCII の [A-Za-z0-9 ._:@/+()-] だけで最大 64 文字。不正なら None
pub fn clean_model(value: &str) -> Option<String> {
    let text = value.trim();
    let allowed = |c: char| c.is_ascii_alphanumeric() || " ._:@/+()-".contains(c);
    if text.is_empty() || text.chars().count() > MAX_NAME || !text.chars().all(allowed) {
        return None;
    }
    Some(text.to_string())
}

impl Provenance {
    /// rootlore write・append・resolve。actor は人かどうか分からないので、指定がなければ付けない
    pub fn cli(actor: Option<String>, model: Option<String>) -> Self {
        Provenance { via: "cli", actor, model }
    }

    /// rootlore sync（Obsidian での編集。書き手は Worker が human にする）
    pub fn obsidian_sync() -> Self {
        Provenance { via: "obsidian-sync", actor: None, model: None }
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
                let table = [("\\n", '\n'), ("\\r", '\r'), ("\\t", '\t'), ("\\0", '\0'), ("\\x7f", '\u{7f}'), ("\\x85", '\u{85}'), ("\\u2028", '\u{2028}'), ("\\u2029", '\u{2029}')];
                if let Some((key, ch)) = table.iter().find(|(key, _)| rest.starts_with(key)) {
                    out.push(*ch);
                    rest = &rest[key.len()..];
                    continue;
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
                "via" => assert_eq!(["web", "app", "cli", "mcp", "obsidian-sync"].contains(&value.as_str()), ok, "{line}"),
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
