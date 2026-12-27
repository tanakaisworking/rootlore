//! 探す順位の付け方。語を分けて、多くの語に当たったノートを先頭にし、同じ数なら BM25（長さの補正あり）に
//! 題名・場所の一致の加点を足した点の高い順にする。区切り・全半角・大文字小文字・かなの違いは同じ扱い。
//! Worker の worker/search_rank.ts（リモート MCP が使う）と同じ式にしている。片方を変えたら、もう片方も変える。
//! 両方が同じ例（search_cases.json）で順番を確かめる。

use std::collections::HashSet;
use unicode_normalization::UnicodeNormalization;

const K1: f64 = 1.2;
const B: f64 = 0.75;
const TITLE_BOOST: f64 = 3.0;
const PATH_BOOST: f64 = 1.5;
const HIT_LINES: usize = 3;

/// 全角・半角をそろえ（NFKC）、小文字にし、カタカナをひらがなにして、文字と数字だけを残す
/// （空白・記号・区切りは捨てる。mebukase-runner と mebukase runner が同じになる）
pub fn fold(text: &str) -> String {
    text.nfkc()
        .flat_map(char::to_lowercase)
        .map(|c| match c {
            '\u{30A1}'..='\u{30F6}' => char::from_u32(c as u32 - 0x60).unwrap_or(c),
            _ => c,
        })
        .filter(|c| c.is_alphabetic() || c.is_numeric())
        .collect()
}

/// 探す言葉を、空白で分けて、そろえて、重なりを除く
pub fn terms(words: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    words
        .iter()
        .flat_map(|w| w.nfkc().collect::<String>().split_whitespace().map(fold).collect::<Vec<_>>())
        .filter(|t| !t.is_empty() && seen.insert(t.clone()))
        .collect()
}

/// 題名。frontmatter の title、無ければ最初の見出し、無ければファイル名
fn title_of(path: &str, text: &str) -> String {
    let mut in_front = false;
    for (i, line) in text.lines().enumerate() {
        if i == 0 && line.trim_end() == "---" {
            in_front = true;
            continue;
        }
        if !in_front {
            break;
        }
        if line.trim_end() == "---" {
            break;
        }
        if let Some(rest) = line.strip_prefix("title:") {
            return rest.trim().trim_matches(|c| c == '"' || c == '\'').to_string();
        }
    }
    if let Some(h) = text.lines().find_map(|l| l.strip_prefix("# ")) {
        return h.trim().to_string();
    }
    path.rsplit('/').next().unwrap_or(path).trim_end_matches(".md").to_string()
}

/// 1つのノートの、語ごとの当たり
pub struct Found {
    pub path: String,
    tf: Vec<u32>,
    title: Vec<bool>,
    place: Vec<bool>,
    len: u32,
    pub hits: Vec<(usize, String)>,
}

/// 点を付ける前の下ごしらえ。本文の長さ（そろえたあとの文字数）と、どの語に当たったか
pub fn analyze(path: &str, text: &str, terms: &[String]) -> (u32, Option<Found>) {
    let n = terms.len();
    let mut tf = vec![0u32; n];
    let mut len = 0u32;
    let mut lines: Vec<(usize, usize, String)> = vec![];
    for (i, line) in text.lines().enumerate() {
        let folded = fold(line);
        len += folded.chars().count() as u32;
        let mut distinct = 0;
        for (k, t) in terms.iter().enumerate() {
            let c = folded.matches(t.as_str()).count() as u32;
            if c > 0 {
                tf[k] += c;
                distinct += 1;
            }
        }
        if distinct > 0 {
            lines.push((distinct, i + 1, line.chars().take(200).collect()));
        }
    }
    let place_text = fold(path);
    let title_text = fold(&title_of(path, text));
    let place: Vec<bool> = terms.iter().map(|t| place_text.contains(t.as_str())).collect();
    let title: Vec<bool> = terms.iter().map(|t| title_text.contains(t.as_str())).collect();
    if !(0..n).any(|k| tf[k] > 0 || place[k] || title[k]) {
        return (len, None);
    }
    // 多くの語に当たった行を先に3つ。表示は行の順
    lines.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
    lines.truncate(HIT_LINES);
    lines.sort_by_key(|l| l.1);
    let hits = lines.into_iter().map(|(_, n, t)| (n, t)).collect();
    (len, Some(Found { path: path.to_string(), tf, title, place, len, hits }))
}

pub struct Ranked {
    pub found: Found,
    pub score: f64,
    /// 当たった語の数
    pub matched: usize,
}

/// 点を付けて並べる。docs は全ノートの数、total_len は全ノートの本文の長さの合計（長さの補正に使う）
pub fn rank(found: Vec<Found>, docs: usize, total_len: u64, n: usize) -> Vec<Ranked> {
    let avg = (total_len as f64 / docs.max(1) as f64).max(1.0);
    let hit = |f: &Found, k: usize| f.tf[k] > 0 || f.title[k] || f.place[k];
    let idf: Vec<f64> = (0..n)
        .map(|k| {
            let df = found.iter().filter(|f| hit(f, k)).count() as f64;
            (1.0 + (docs as f64 - df + 0.5) / (df + 0.5)).ln()
        })
        .collect();
    let mut ranked: Vec<Ranked> = found
        .into_iter()
        .map(|f| {
            let mut score = 0.0;
            let mut matched = 0;
            for k in 0..n {
                if hit(&f, k) {
                    matched += 1;
                }
                let tf = f.tf[k] as f64;
                if tf > 0.0 {
                    score += idf[k] * tf * (K1 + 1.0) / (tf + K1 * (1.0 - B + B * f.len.max(1) as f64 / avg));
                }
                if f.title[k] {
                    score += idf[k] * TITLE_BOOST;
                }
                if f.place[k] {
                    score += idf[k] * PATH_BOOST;
                }
            }
            Ranked { found: f, score, matched }
        })
        .collect();
    ranked.sort_by(|a, b| b.matched.cmp(&a.matched).then(b.score.total_cmp(&a.score)).then_with(|| a.found.path.cmp(&b.found.path)));
    ranked
}

/// 点は小数第2位まで（CLI と MCP の表示用）
pub fn round2(score: f64) -> f64 {
    (score * 100.0).round() / 100.0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn folds_spelling_differences() {
        assert_eq!(fold("Mebukase-Runner"), fold("mebukase runner"));
        assert_eq!(fold("ＲＯＯＴＬＯＲＥ_E2E"), "rootloree2e");
        assert_eq!(fold("コタツ"), fold("こたつ"));
        assert_eq!(fold("ｶﾞｲﾄﾞ"), fold("がいど"));
        // 絵文字の結合記号（異体字セレクタ、囲み）は残さない。Worker の search_rank.test.ts も同じ値
        assert_eq!(fold("a1\u{FE0F}\u{20E3}"), "a1");
        assert_eq!(fold("ワークスペース"), "わーくすぺーす");
    }

    #[test]
    fn splits_and_dedupes_terms() {
        let t = terms(&["Hermes  停止".to_string(), "hermes".to_string(), "  ".to_string()]);
        assert_eq!(t, vec!["hermes", "停止"]);
    }

    /// Worker（worker/search_rank.test.ts）と同じ例で、同じ順番になる
    #[test]
    fn follows_shared_cases() {
        let cases: Value = serde_json::from_str(include_str!("search_cases.json")).unwrap();
        let docs: Vec<(String, String)> = cases["docs"].as_array().unwrap().iter().map(|d| (d["path"].as_str().unwrap().into(), d["text"].as_str().unwrap().into())).collect();
        for case in cases["cases"].as_array().unwrap() {
            let query = case["query"].as_str().unwrap();
            let terms = terms(&[query.to_string()]);
            let mut total_len = 0u64;
            let mut found = vec![];
            for (path, text) in &docs {
                let (len, f) = analyze(path, text, &terms);
                total_len += len as u64;
                found.extend(f);
            }
            let ranked = rank(found, docs.len(), total_len, terms.len());
            let order: Vec<&str> = ranked.iter().map(|r| r.found.path.as_str()).collect();
            let expect: Vec<&str> = case["order"].as_array().unwrap().iter().map(|p| p.as_str().unwrap()).collect();
            assert_eq!(order, expect, "{query}");
        }
    }
}
