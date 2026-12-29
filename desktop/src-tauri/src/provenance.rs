//! 来歴（誰が・どのモデルが・どの経路で書いたか）。トークンで直接つないだときの書き込み（direct_write.rs）が、
//! Worker（worker/provenance.ts）と同じ決まりで、コミットメッセージ末尾の Git trailer にする。
//! 値は書き手の自己申告で、認証ではない。不正な actor・model は捨てるだけで、保存は止めない。
//! 例は docs/provenance_cases.txt（Worker の vitest と cli の cargo test も読む）。

use serde_json::Value;

const MAX_NAME: usize = 64;
const VIAS: [&str; 5] = ["web", "app", "cli", "mcp", "obsidian-sync"];
/// 書き手は人と決まっている経路。actor は常に human にし、model は付けない
const HUMAN_VIAS: [&str; 3] = ["web", "app", "obsidian-sync"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Provenance {
    via: String,
    actor: Option<String>,
    model: Option<String>,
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

/// 前後の空白を除いた、制御文字のない UTF-8（日本語の名前も通す）で最大 64 文字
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

/// ASCII の [A-Za-z0-9 ._:@/+()-] だけで最大 64 文字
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

/// 要求の本文の provenance を確かめる。経路が許可外（mcp は Worker の MCP の口だけ）なら None で、trailer は付けない
pub fn parse(value: Option<&Value>) -> Option<Provenance> {
    let value = value?.as_object()?;
    let via = value.get("via")?.as_str()?;
    if via == "mcp" || !VIAS.contains(&via) {
        return None;
    }
    if HUMAN_VIAS.contains(&via) {
        return Some(Provenance { via: via.to_string(), actor: Some("human".into()), model: None });
    }
    let actor = value.get("actor").and_then(Value::as_str).and_then(clean_actor);
    let model = value.get("model").and_then(Value::as_str).and_then(clean_model);
    Some(Provenance { via: via.to_string(), actor, model })
}

/// メッセージの末尾に、空行を挟んで trailer を足す（Via → Actor → Model の順）。provenance が無ければそのまま
pub fn with_trailers(message: &str, provenance: Option<&Provenance>) -> String {
    let Some(p) = provenance else { return message.to_string() };
    let mut out = format!("{}\n\nRootlore-Via: {}", message.trim_end(), p.via);
    if let Some(actor) = &p.actor {
        out.push_str(&format!("\nRootlore-Actor: {actor}"));
    }
    if let Some(model) = &p.model {
        out.push_str(&format!("\nRootlore-Model: {model}"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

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

    #[test]
    fn values_match_the_shared_case_table() {
        let mut rows = 0;
        for line in include_str!("../../../docs/provenance_cases.txt").lines().filter(|l| !l.is_empty() && !l.starts_with('#')) {
            let columns: Vec<&str> = line.split('\t').collect();
            let (kind, ok, value) = (columns[0], columns[1] == "ok", decode(columns[2]));
            let expected = columns.get(3).map(|e| decode(e));
            match kind {
                "actor" => assert_eq!(clean_actor(&value), if ok { expected } else { None }, "{line}"),
                "model" => assert_eq!(clean_model(&value), if ok { expected } else { None }, "{line}"),
                "via" => {
                    // mcp は表では正しい経路だが、要求の本文からは受けない
                    let got = parse(Some(&json!({ "via": value }))).is_some();
                    assert_eq!(got, ok && value != "mcp", "{line}");
                }
                other => panic!("{other}"),
            }
            rows += 1;
        }
        assert!(rows > 30);
    }

    #[test]
    fn requests_become_trailers_like_the_worker() {
        let by = parse(Some(&json!({ "via": "web", "actor": "someone", "model": "x" })));
        assert_eq!(with_trailers("Rootlore: メモ\n\nメモ.md", by.as_ref()), "Rootlore: メモ\n\nメモ.md\n\nRootlore-Via: web\nRootlore-Actor: human");
        let by = parse(Some(&json!({ "via": "cli", "actor": "秘書", "model": "claude-opus-5-6" })));
        assert_eq!(with_trailers("Rootlore: Delete a.md", by.as_ref()), "Rootlore: Delete a.md\n\nRootlore-Via: cli\nRootlore-Actor: 秘書\nRootlore-Model: claude-opus-5-6");
        // 不正な値は捨てるだけ
        let by = parse(Some(&json!({ "via": "cli", "actor": "a\nRootlore-Via: mcp", "model": "x;y" })));
        assert_eq!(with_trailers("m", by.as_ref()), "m\n\nRootlore-Via: cli");
        assert_eq!(with_trailers("m", None), "m");
        for bad in [json!(null), json!("web"), json!({}), json!({ "via": "mcp" }), json!({ "via": "nope" }), json!({ "via": 3 })] {
            assert!(parse(Some(&bad)).is_none(), "{bad}");
        }
        assert!(parse(None).is_none());
    }
}
