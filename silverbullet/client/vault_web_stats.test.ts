import { describe, expect, test } from "vitest";
import { buildGrowth } from "./vault_web_growth.ts";
import {
  composition,
  filterByPeriod,
  formatDateSafe,
  growthWithout,
  hotspots,
  isFoldedTopFolder,
  summarizeProvenance,
  topLevelFolds,
  weekStart,
  weeklyTrend,
  defaultStatsPrefs,
  readStatsPrefs,
  writeStatsPrefs,
} from "./vault_web_stats.ts";
import type { TimelineCommit } from "./vault_web_timeline.ts";

const commit = (over: Partial<TimelineCommit> & { sha: string }): TimelineCommit => ({
  title: "t",
  date: "2026-12-30T10:00:00Z",
  author: "a",
  ...over,
});

const NOW = Date.parse("2026-12-31T00:00:00Z");

describe("filterByPeriod", () => {
  const commits = [
    commit({ sha: "1", date: "2026-12-30T00:00:00Z" }),
    commit({ sha: "2", date: "2026-12-10T00:00:00Z" }),
    commit({ sha: "3", date: "2026-01-01T00:00:00Z" }),
    commit({ sha: "4", date: "" }),
  ];
  test("7日・30日・全期間", () => {
    expect(filterByPeriod(commits, "7d", NOW).map((c) => c.sha)).toEqual(["1"]);
    expect(filterByPeriod(commits, "30d", NOW).map((c) => c.sha)).toEqual(["1", "2"]);
    expect(filterByPeriod(commits, "all", NOW)).toHaveLength(4);
  });
});

describe("summarizeProvenance", () => {
  const commits = [
    commit({ sha: "1", via: "web", actor: "human" }),
    commit({ sha: "2", via: "mcp", actor: "claude-code", model: "claude-sonnet-5-5" }),
    commit({ sha: "3", via: "mcp", actor: "claude-code", model: "claude-opus-5-6" }),
    commit({ sha: "4", via: "mcp", model: "claude-sonnet-5-5" }),
    commit({ sha: "5" }), // trailer なし
    commit({ sha: "6", via: "obsidian-sync" }), // 書き手の記載なし
    commit({ sha: "7", via: "app", actor: "human" }),
  ];
  const s = summarizeProvenance(commits);
  test("人・AI・不明を混ぜない", () => {
    expect(s).toMatchObject({ total: 7, human: 2, ai: 3, unknown: 2, recorded: 6 });
  });
  test("書き手のランキングは人と AI だけ。多い順", () => {
    expect(s.writers.map((w) => [w.key, w.count])).toEqual([
      ["claude-code", 2],
      ["human", 2],
      ["mcp", 1],
    ]);
    expect(s.writers[0]!.share).toBeCloseTo(2 / 5);
  });
  test("モデルはモデルが記録されたものだけで割合を出す", () => {
    expect(s.models.map((m) => [m.key, m.count])).toEqual([
      ["claude-sonnet-5-5", 2],
      ["claude-opus-5-6", 1],
    ]);
    expect(s.models[0]!.share).toBeCloseTo(2 / 3);
  });
  test("経路は来歴のあるコミットだけ", () => {
    expect(s.vias.map((v) => [v.key, v.count])).toEqual([
      ["mcp", 3],
      ["app", 1],
      ["obsidian-sync", 1],
      ["web", 1],
    ]);
    expect(s.vias[0]!.share).toBeCloseTo(3 / 6);
  });
  test("空でも割り算で壊れない", () => {
    expect(summarizeProvenance([])).toEqual({
      total: 0, human: 0, ai: 0, unknown: 0, recorded: 0, writers: [], models: [], vias: [],
    });
  });
});

describe("weeklyTrend", () => {
  test("週は月曜はじまり（UTC）", () => {
    expect(weekStart(Date.parse("2026-12-31T10:00:00Z"))).toBe("2026-12-28");
    expect(weekStart(Date.parse("2026-12-28T00:00:00Z"))).toBe("2026-12-28");
    expect(weekStart(Date.parse("2027-01-03T23:59:00Z"))).toBe("2026-12-28");
  });
  test("コミットの無い週を 0 で埋め、書き手ごとに数える", () => {
    const weeks = weeklyTrend([
      commit({ sha: "1", date: "2026-12-07T10:00:00Z", via: "web", actor: "human" }),
      commit({ sha: "2", date: "2026-12-22T10:00:00Z", via: "mcp", actor: "x" }),
      commit({ sha: "3", date: "2026-12-23T10:00:00Z" }),
      commit({ sha: "4", date: "bad" }),
    ]);
    expect(weeks).toEqual([
      { start: "2026-12-07", human: 1, ai: 0, unknown: 0 },
      { start: "2026-12-14", human: 0, ai: 0, unknown: 0 },
      { start: "2026-12-21", human: 0, ai: 1, unknown: 1 },
    ]);
    expect(weeklyTrend([])).toEqual([]);
  });
});

describe("畳むフォルダ", () => {
  test("いちばん上のフォルダだけの指定を使い、大文字小文字を区別しない", () => {
    expect(topLevelFolds(["tmp", "Clippings", "a/b", ""])).toEqual(["tmp", "clippings"]);
    expect(isFoldedTopFolder("TMP", ["tmp"])).toBe(true);
    expect(isFoldedTopFolder("a", ["a/b"])).toBe(false);
    expect(isFoldedTopFolder(null, ["tmp"])).toBe(false);
    expect(isFoldedTopFolder("", ["tmp"])).toBe(false);
  });
});

const sizes = (entries: [string, number, number][]) => new Map(entries.map(([n, bytes, notes]) => [n, { bytes, notes }]));

describe("growthWithout", () => {
  // tmp は大きく、top=2 だと「その他」に隠れる構成にする
  const growth = buildGrowth(
    [
      { time: 1, folders: sizes([["tmp", 900, 90], ["a", 100, 5], ["b", 50, 4], ["c", 20, 2], ["d", 10, 1]]) },
      { time: 2, folders: sizes([["tmp", 1000, 95], ["a", 200, 8], ["b", 60, 5], ["c", 30, 3], ["d", 15, 2]]) },
    ],
    2,
  );
  test("全フォルダが残っていれば、除いてから大きい順に選び直す", () => {
    const g = growthWithout(growth, ["tmp", "inbox"], 2);
    expect(g.series.map((s) => s.folder)).toEqual(["a", "b", null]);
    expect(g.series[2]!.values).toEqual([30, 45]);
    expect(g.totalNotes).toBe(18);
    expect(g.totalBytes).toBe(305);
  });
  test("除かないときは全体の合計が変わらない", () => {
    const g = growthWithout(growth, [], 2);
    expect(g.totalNotes).toBe(growth.totalNotes);
    expect(g.totalBytes).toBe(growth.totalBytes);
  });
  test("古い保存（全フォルダの値が無い）では、出ているフォルダだけを除く", () => {
    const { folders: _drop, ...old } = growth;
    const g = growthWithout(old, ["a"], 2);
    expect(g.series.map((s) => s.folder)).toEqual(["tmp", null]);
    expect(g.folders).toBeUndefined();
  });
});

describe("hotspots", () => {
  const commits = [
    commit({ sha: "1", date: "2026-12-30T00:00:00Z", paths: ["a.md", "tmp/x.md", "img.png"] }),
    commit({ sha: "2", date: "2026-12-29T00:00:00Z", paths: ["a.md", "b.md", "b.md"] }),
    commit({ sha: "3", date: "2026-12-28T00:00:00Z", paths: ["tmp/x.md", "b.md"] }),
    commit({ sha: "4", date: "2026-12-27T00:00:00Z" }), // パス不明
  ];
  test("更新回数の多い順。同数は最終更新が新しい順。.md だけ。同じコミット内の重複は 1 回", () => {
    const h = hotspots(commits, ["tmp"], false);
    expect(h.items).toEqual([
      { path: "a.md", count: 2, last: "2026-12-30T00:00:00Z" },
      { path: "tmp/x.md", count: 2, last: "2026-12-30T00:00:00Z" },
      { path: "b.md", count: 2, last: "2026-12-29T00:00:00Z" },
    ]);
    expect(h.commitsWithPaths).toBe(3);
    expect(h.commitsTotal).toBe(4);
  });
  test("畳むフォルダを除く", () => {
    const h = hotspots(commits, ["tmp"], true);
    expect(h.items.map((i) => i.path)).toEqual(["a.md", "b.md"]);
  });
  test("件数の上限", () => {
    expect(hotspots(commits, [], false, 1).items).toHaveLength(1);
  });
});

describe("composition", () => {
  const growth = buildGrowth(
    [{ time: 1, folders: sizes([["tmp", 900, 90], ["a", 100, 5], ["Clippings", 50, 5]]) }],
    1,
  );
  test("畳むフォルダの件数と割合", () => {
    const c = composition(growth, ["tmp", "Clippings"]);
    expect(c.totalNotes).toBe(100);
    expect(c.foldedNotes).toBe(95);
    expect(c.foldedShare).toBeCloseTo(0.95);
    expect(c.folders.map((f) => [f.folder, f.notes, f.folded])).toEqual([
      ["tmp", 90, true],
      ["a", 5, false],
      ["Clippings", 5, true],
    ]);
  });
  test("ノートが無いとき", () => {
    const empty = buildGrowth([], 1);
    expect(composition(empty, ["tmp"])).toMatchObject({ totalNotes: 0, foldedShare: 0, folders: [] });
  });
});

describe("統計の設定", () => {
  const repo = { owner: "o", repo: "r" };
  const memory = (init?: string) => {
    const data = new Map<string, string>();
    if (init !== undefined) data.set("silverbullet.vw-stats:o/r", init);
    return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
  };
  test("既定は除く。壊れた値でも既定に戻る", () => {
    expect(readStatsPrefs(memory(), repo)).toEqual(defaultStatsPrefs());
    expect(readStatsPrefs(memory("{"), repo)).toEqual({ excludeFolded: true });
    expect(readStatsPrefs(memory('{"excludeFolded":1}'), repo)).toEqual({ excludeFolded: true });
    expect(readStatsPrefs(undefined, repo)).toEqual({ excludeFolded: true });
  });
  test("書いて読める。保存できなくても例外にしない", () => {
    const m = memory();
    writeStatsPrefs(m, repo, { excludeFolded: false });
    expect(readStatsPrefs(m, repo)).toEqual({ excludeFolded: false });
    expect(() => writeStatsPrefs({ setItem: () => { throw new Error("full"); } }, repo, { excludeFolded: true })).not.toThrow();
  });
});

describe("多すぎるフォルダ", () => {
  const many = (n: number) =>
    buildGrowth(
      [{ time: 1, folders: sizes([["tmp", 100000, 500], ...Array.from({ length: n }, (_, i): [string, number, number] => ["f" + i, 100 + i, 2])]) }],
      3,
    );
  test("上限を超えても、全体の合計が過少にならない（除外 ON でも tmp 以外の合計が合う）", () => {
    const g = many(70);
    expect(g.folders!.filter((s) => s.folder !== null)).toHaveLength(60);
    expect(g.folders!.some((s) => s.folder === null)).toBe(true);
    const without = growthWithout(g, ["tmp"], 3);
    expect(without.totalNotes).toBe(140);
    expect(without.totalBytes).toBe(g.totalBytes - 100000);
    expect(without.series.reduce((sum, s) => sum + s.notes, 0)).toBe(140);
  });
  test("上限以内なら、まとまりは作らない", () => {
    expect(many(10).folders!.some((s) => s.folder === null)).toBe(false);
  });
  test("構成の一覧にまとまりは出さない", () => {
    const c = composition(many(70), ["tmp"], 100);
    expect(c.folders.every((f) => f.folder !== null)).toBe(true);
    expect(c.totalNotes).toBe(640);
  });
});

describe("weeklyTrend の上限", () => {
  test("古い日付のコミットがあっても、最新の 26 週までしか埋めない", () => {
    const weeks = weeklyTrend(
      [
        commit({ sha: "1", date: "1999-01-04T00:00:00Z", via: "web", actor: "human" }),
        commit({ sha: "2", date: "2026-12-30T00:00:00Z", via: "web", actor: "human" }),
      ],
      NOW,
    );
    expect(weeks).toHaveLength(26);
    expect(weeks[25]).toMatchObject({ start: "2026-12-28", human: 1 });
  });
  test("今より先の日付は数えない", () => {
    const weeks = weeklyTrend(
      [
        commit({ sha: "1", date: "2999-01-04T00:00:00Z" }),
        commit({ sha: "2", date: "2026-12-30T00:00:00Z" }),
      ],
      NOW,
    );
    expect(weeks).toEqual([{ start: "2026-12-28", human: 0, ai: 0, unknown: 1 }]);
  });
});

describe("formatDateSafe", () => {
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: "UTC" });
  test("正しい日時は整える。壊れた日時は空文字で、例外にしない", () => {
    expect(formatDateSafe("2026-12-30T00:00:00Z", fmt)).toBe("12/30/2026");
    expect(formatDateSafe("", fmt)).toBe("");
    expect(formatDateSafe("not a date", fmt)).toBe("");
    expect(formatDateSafe("+275760-09-13T00:00:01Z", fmt)).toBe("");
    expect(formatDateSafe("2026-12-30T00:00:00Z", { format: () => { throw new RangeError("x"); } })).toBe("");
  });
  test("ホットスポットの最終更新が空でも、一覧は作れる", () => {
    const h = hotspots([commit({ sha: "1", date: "bad", paths: ["a.md"] })], [], false);
    expect(h.items).toEqual([{ path: "a.md", count: 1, last: "bad" }]);
  });
});

