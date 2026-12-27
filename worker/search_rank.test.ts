import { expect, test } from "vitest";
import raw from "../cli/src/search_cases.json?raw";
import { analyze, fold, rank, searchTerms, type Found } from "./search_rank";

// 例は CLI（cli/src/rank.rs）と同じファイル。同じ順番になること
const cases = JSON.parse(raw) as { docs: { path: string; text: string }[]; cases: { query: string; order: string[] }[] };

test("同じ例で CLI と同じ順番になる", () => {
  for (const c of cases.cases) {
    const terms = searchTerms(c.query);
    let total = 0;
    const found: Found[] = [];
    for (const d of cases.docs) {
      const a = analyze(d.path, d.text, terms);
      total += a.len;
      if (a.found) found.push(a.found);
    }
    expect(rank(found, cases.docs.length, total, terms.length).map((r) => r.found.path), c.query).toEqual(c.order);
  }
});

test("区切り・全半角・大文字小文字・かなの違いを同じに扱う", () => {
  expect(fold("Mebukase-Runner")).toBe(fold("mebukase runner"));
  expect(fold("ＲＯＯＴＬＯＲＥ_E2E")).toBe("rootloree2e");
  expect(fold("コタツ")).toBe(fold("こたつ"));
  expect(fold("ｶﾞｲﾄﾞ")).toBe("がいど");
  // 絵文字の結合記号（異体字セレクタ、囲み）は残さない。CLI の rank.rs のテストも同じ値
  expect(fold("a1\uFE0F\u20E3")).toBe("a1");
});

test("言葉は空白で分けて、重なりを除く", () => {
  expect(searchTerms("Hermes  停止 hermes  ")).toEqual(["hermes", "停止"]);
});

test("当たった行は、多くの語を含むものから3つ、行の順に出す", () => {
  const text = ["a", "foo", "foo bar", "x", "foo", "foo bar", "bar"].join("\n");
  const { found } = analyze("n.md", text, ["foo", "bar"]);
  expect(found!.hits.map((h) => h.line)).toEqual([2, 3, 6]);
});
