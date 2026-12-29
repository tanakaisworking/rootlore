//! ノートの履歴（rootlore read --history）。Worker の /api/gh/graphql に historyGraphQL（worker/proxy.ts）の入力を送り、
//! 返ってきたコミットから来歴（Rootlore-Via・Actor・Model の trailer。worker/provenance.ts の parseTrailers）を読む。
//! 来歴は書き手の自己申告で、trailer の無い古いコミットは author の名前と日時だけを持つ。
//! history(path:) は名前の変更を追わないので、移したノートの履歴は移したあとから。

use serde_json::{json, Map, Value};

use crate::provenance::{clean_actor, clean_model, is_via};

/// 1回で取る履歴の件数の既定と上限（Worker の MAX_HISTORY と同じ）
pub const DEFAULT_HISTORY: usize = 5;
pub const MAX_HISTORY: usize = 20;

/// 履歴の問い合わせに待つ最長の時間。読んだ本文はすでに出せるので、長くは待たない
pub const HISTORY_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

#[derive(Debug, PartialEq, Eq)]
pub struct Trailers {
    pub via: String,
    pub actor: Option<String>,
    pub model: Option<String>,
}

/// コミットのメッセージから来歴を読む（最後の段落が Rootlore- の trailer だけのとき）。無ければ None
pub fn parse_trailers(message: &str) -> Option<Trailers> {
    let message = message.replace("\r\n", "\n");
    let message = message.trim_end();
    let last = message.rsplit("\n\n").find(|p| !p.trim().is_empty())?;
    let (mut via, mut actor, mut model) = (None, None, None);
    for line in last.split('\n') {
        let (slot, value) = if let Some(v) = line.strip_prefix("Rootlore-Via: ") {
            (&mut via, v)
        } else if let Some(v) = line.strip_prefix("Rootlore-Actor: ") {
            (&mut actor, v)
        } else if let Some(v) = line.strip_prefix("Rootlore-Model: ") {
            (&mut model, v)
        } else {
            return None;
        };
        // 同じ名前が2回あれば、書き手の指定とは見なさない
        if slot.is_some() {
            return None;
        }
        *slot = Some(value.to_string());
    }
    let via = via.filter(|v| is_via(v))?;
    Some(Trailers { via, actor: actor.and_then(|a| clean_actor(&a)), model: model.and_then(|m| clean_model(&m)) })
}

/// GraphQL のコミット 1 件を、出力の 1 件にする。値があるものだけを持つ（Worker の MCP の read と同じ形）
pub fn entry(node: &Value) -> Option<Value> {
    let commit = node["oid"].as_str()?;
    let date = node["committedDate"].as_str()?;
    let message = node["message"].as_str().unwrap_or("");
    let mut out = Map::new();
    out.insert("commit".into(), json!(commit));
    out.insert("date".into(), json!(date));
    out.insert("headline".into(), json!(message.lines().next().unwrap_or("").trim()));
    let name = node["author"]["name"].as_str().map(str::trim).filter(|n| !n.is_empty());
    if let Some(author) = name.or_else(|| node["author"]["user"]["login"].as_str()) {
        out.insert("author".into(), json!(author));
    }
    if let Some(trailers) = parse_trailers(message) {
        out.insert("via".into(), json!(trailers.via));
        if let Some(actor) = trailers.actor {
            out.insert("actor".into(), json!(actor));
        }
        if let Some(model) = trailers.model {
            out.insert("model".into(), json!(model));
        }
    }
    Some(Value::Object(out))
}

/// historyGraphQL の応答から、新しい順の一覧を取り出す。読めなかった（ブランチが無い、など）ときは None
pub fn entries(response: &Value) -> Option<Vec<Value>> {
    let nodes = response["data"]["repository"]["object"]["history"]["nodes"].as_array()?;
    Some(nodes.iter().filter_map(entry).collect())
}

/// 最後の編集（先頭の 1 件。見出しは付けない）
pub fn last_edit(entries: &[Value]) -> Option<Value> {
    let mut first = entries.first()?.as_object()?.clone();
    first.remove("headline");
    Some(Value::Object(first))
}

/// 標準エラーに出す 1 行。日時のあとに、経路・書き手・モデル（あるものだけ）、見出し
pub fn line(entry: &Value) -> String {
    let get = |key: &str| entry[key].as_str().filter(|v| !v.is_empty());
    let who = match (get("via"), get("actor"), get("model")) {
        (None, _, _) => get("author").unwrap_or("-").to_string(),
        (Some(via), actor, model) => [Some(via), actor, model].into_iter().flatten().collect::<Vec<_>>().join(" · "),
    };
    format!("  {}  {}  {}", get("date").unwrap_or("-"), who, get("headline").unwrap_or(""))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn node(message: &str) -> Value {
        json!({ "oid": "a".repeat(40), "committedDate": "2026-12-30T01:02:03Z", "message": message, "author": { "name": "Taro", "user": { "login": "taro" } } })
    }

    #[test]
    fn reads_the_trailers_of_the_last_paragraph() {
        let t = parse_trailers("Rootlore: メモ\n\nメモ.md\n\nRootlore-Via: mcp\nRootlore-Actor: Claude\nRootlore-Model: claude-opus-5-6\n").unwrap();
        assert_eq!(t, Trailers { via: "mcp".into(), actor: Some("Claude".into()), model: Some("claude-opus-5-6".into()) });
        let t = parse_trailers("x\r\n\r\nRootlore-Via: web\r\nRootlore-Actor: human").unwrap();
        assert_eq!((t.via.as_str(), t.actor.as_deref(), t.model), ("web", Some("human"), None));
    }

    #[test]
    fn ignores_messages_without_a_clean_trailer_paragraph() {
        for message in [
            "fix typo",
            "x\n\nRootlore-Actor: a",
            "x\n\nRootlore-Via: nope",
            "x\n\nRootlore-Via: web\nRootlore-Via: cli",
            "x\n\nRootlore-Via: web\nsomething else",
            "Rootlore-Via: web\n\nbody after",
        ] {
            assert_eq!(parse_trailers(message), None, "{message}");
        }
    }

    #[test]
    fn drops_invalid_actor_and_model_but_keeps_the_route() {
        let t = parse_trailers("x\n\nRootlore-Via: cli\nRootlore-Actor: a\u{202e}b\nRootlore-Model: モデル").unwrap();
        assert_eq!((t.via.as_str(), t.actor, t.model), ("cli", None, None));
    }

    #[test]
    fn entries_have_only_the_values_that_exist() {
        let old = entry(&node("fix typo")).unwrap();
        assert_eq!(old, json!({ "commit": "a".repeat(40), "date": "2026-12-30T01:02:03Z", "headline": "fix typo", "author": "Taro" }));
        let mut no_name = node("x");
        no_name["author"] = json!({ "name": " ", "user": null });
        assert!(entry(&no_name).unwrap().get("author").is_none());
        assert_eq!(entry(&json!({ "message": "x" })), None);
    }

    #[test]
    fn entries_and_last_edit_come_from_the_response() {
        let response = json!({ "data": { "repository": { "object": { "history": { "nodes": [node("Rootlore: a\n\nRootlore-Via: cli"), node("old")] } } } } });
        let list = entries(&response).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(last_edit(&list).unwrap(), json!({ "commit": "a".repeat(40), "date": "2026-12-30T01:02:03Z", "author": "Taro", "via": "cli" }));
        assert_eq!(entries(&json!({ "data": { "repository": { "object": null } } })), None);
        assert_eq!(entries(&json!({ "errors": [] })), None);
        assert_eq!(last_edit(&[]), None);
        assert_eq!(line(&list[0]), "  2026-12-30T01:02:03Z  cli  Rootlore: a");
        assert_eq!(line(&list[1]), "  2026-12-30T01:02:03Z  Taro  old");
    }
}
