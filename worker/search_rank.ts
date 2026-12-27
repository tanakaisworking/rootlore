// 探す順位の付け方（cli/src/rank.rs と同じ式）。語を分けて、多くの語に当たったノートを先頭にし、
// 同じ数なら BM25（長さの補正あり）に題名・場所の一致の加点を足した点の高い順にする。
// 区切り・全半角・大文字小文字・かなの違いは同じ扱い。片方を変えたら、もう片方も変える。
// 両方が同じ例（cli/src/search_cases.json）で順番を確かめる。

const K1 = 1.2;
const B = 0.75;
const TITLE_BOOST = 3.0;
const PATH_BOOST = 1.5;
const HIT_LINES = 3;

// Rust の char::is_alphabetic と is_numeric（cli/src/rank.rs）と同じ。結合記号は Other_Alphabetic のものだけ残る
const KEPT = /[\p{Alphabetic}\p{N}]/u;

/** 全角・半角をそろえ（NFKC）、小文字にし、カタカナをひらがなにして、文字と数字だけを残す */
export function fold(text: string): string {
  let out = "";
  for (const ch of text.normalize("NFKC").toLowerCase()) {
    const code = ch.codePointAt(0)!;
    const c = code >= 0x30a1 && code <= 0x30f6 ? String.fromCodePoint(code - 0x60) : ch;
    if (KEPT.test(c)) out += c;
  }
  return out;
}

/** 探す言葉を、空白で分けて、そろえて、重なりを除く */
export function searchTerms(query: string): string[] {
  const seen = new Set<string>();
  for (const word of query.normalize("NFKC").split(/\s+/)) {
    const term = fold(word);
    if (term) seen.add(term);
  }
  return [...seen];
}

function countOf(text: string, term: string): number {
  let n = 0;
  for (let i = text.indexOf(term); i >= 0; i = text.indexOf(term, i + term.length)) n++;
  return n;
}

const lineList = (text: string) => text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));

/** 題名。frontmatter の title、無ければ最初の見出し、無ければファイル名 */
function titleOf(path: string, text: string): string {
  const lines = lineList(text);
  if (lines[0]?.trimEnd() === "---") {
    for (const line of lines.slice(1)) {
      if (line.trimEnd() === "---") break;
      if (line.startsWith("title:")) return line.slice(6).trim().replace(/^["']+|["']+$/g, "");
    }
  }
  const heading = lines.find((l) => l.startsWith("# "));
  if (heading !== undefined) return heading.slice(2).trim();
  return (path.split("/").pop() ?? path).replace(/\.md$/, "");
}

export type Found = {
  path: string;
  tf: number[];
  title: boolean[];
  place: boolean[];
  len: number;
  hits: { line: number; text: string }[];
};

/** 点を付ける前の下ごしらえ。本文の長さ（そろえたあとの文字数）と、どの語に当たったか */
export function analyze(path: string, text: string, terms: string[]): { len: number; found: Found | null } {
  const tf = terms.map(() => 0);
  let len = 0;
  const lines: { distinct: number; line: number; text: string }[] = [];
  lineList(text).forEach((line, i) => {
    const folded = fold(line);
    len += Array.from(folded).length;
    let distinct = 0;
    terms.forEach((t, k) => {
      const c = countOf(folded, t);
      if (c > 0) {
        tf[k]! += c;
        distinct++;
      }
    });
    if (distinct > 0) lines.push({ distinct, line: i + 1, text: Array.from(line).slice(0, 200).join("") });
  });
  const placeText = fold(path);
  const titleText = fold(titleOf(path, text));
  const place = terms.map((t) => placeText.includes(t));
  const title = terms.map((t) => titleText.includes(t));
  if (!terms.some((_, k) => tf[k]! > 0 || place[k] || title[k])) return { len, found: null };
  // 多くの語に当たった行を先に3つ。表示は行の順
  const hits = lines
    .sort((a, b) => b.distinct - a.distinct || a.line - b.line)
    .slice(0, HIT_LINES)
    .sort((a, b) => a.line - b.line)
    .map((l) => ({ line: l.line, text: l.text }));
  return { len, found: { path, tf, title, place, len, hits } };
}

export type Ranked = { found: Found; score: number; matched: number };

/** 点を付けて並べる。docs は全ノートの数、totalLen は全ノートの本文の長さの合計（長さの補正に使う） */
export function rank(found: Found[], docs: number, totalLen: number, n: number): Ranked[] {
  const avg = Math.max(totalLen / Math.max(docs, 1), 1);
  const hit = (f: Found, k: number) => f.tf[k]! > 0 || f.title[k]! || f.place[k]!;
  const idf = Array.from({ length: n }, (_, k) => {
    const df = found.filter((f) => hit(f, k)).length;
    return Math.log(1 + (docs - df + 0.5) / (df + 0.5));
  });
  const ranked = found.map((f) => {
    let score = 0;
    let matched = 0;
    for (let k = 0; k < n; k++) {
      if (hit(f, k)) matched++;
      const tf = f.tf[k]!;
      if (tf > 0) score += (idf[k]! * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * Math.max(f.len, 1)) / avg));
      if (f.title[k]) score += idf[k]! * TITLE_BOOST;
      if (f.place[k]) score += idf[k]! * PATH_BOOST;
    }
    return { found: f, score, matched };
  });
  return ranked.sort(
    (a, b) =>
      b.matched - a.matched ||
      b.score - a.score ||
      (a.found.path < b.found.path ? -1 : a.found.path > b.found.path ? 1 : 0),
  );
}

/** 点は小数第2位まで（CLI と MCP の表示用） */
export const round2 = (score: number) => Math.round(score * 100) / 100;
