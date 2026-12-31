import { describe, expect, it, vi } from "vitest";
import { MAX_DATES, datesGraphQL } from "../../worker/proxy.ts";
import {
  DATES_BATCH,
  changesSince,
  chunkPaths,
  datesRequestBody,
  exactTime,
  isFresh,
  parseDatesResponse,
  parseTime,
  planFetch,
  repoPathOf,
  shortAge,
} from "./vault_web_file_times.ts";
import type { RecentCommit } from "./vault_web_recent.ts";

vi.mock("./vault_web_error_reports.ts", () => ({ reportException: () => {} }));

const NOW = Date.parse("2026-12-31T12:00:00Z");
const ago = (ms: number) => NOW - ms;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("shortAge", () => {
  it("writes short Japanese ages", () => {
    const cases: [number, string][] = [
      [0, "今"], [59_000, "今"], [MIN, "1分"], [5 * MIN, "5分"], [59 * MIN, "59分"],
      [HOUR, "1時間"], [23 * HOUR, "23時間"], [DAY, "1日"], [6 * DAY, "6日"],
      [7 * DAY, "1週"], [29 * DAY, "4週"], [30 * DAY, "1か月"], [364 * DAY, "11か月"],
      [365 * DAY, "1年"], [800 * DAY, "2年"],
    ];
    for (const [diff, text] of cases) expect(shortAge(ago(diff), NOW, "ja", "locale"), text).toBe(text);
  });

  it("defaults to compact English letters even in a Japanese UI", () => {
    const cases: [number, string][] = [[10_000, "now"], [3 * HOUR, "3h"], [DAY, "1d"], [70 * DAY, "2mo"]];
    for (const [diff, text] of cases) {
      expect(shortAge(ago(diff), NOW, "ja"), text).toBe(text);
      expect(shortAge(ago(diff), NOW, "ja", "short"), text).toBe(text);
    }
  });

  it("writes standard English ages", () => {
    const cases: [number, string][] = [
      [10_000, "now"], [5 * MIN, "5 min"], [2 * HOUR, "2 hr"], [DAY, "1 day"], [3 * DAY, "3 days"], [21 * DAY, "3 wk"], [70 * DAY, "2 mo"], [400 * DAY, "1 yr"],
    ];
    for (const [diff, text] of cases) expect(shortAge(ago(diff), NOW, "en", "locale"), text).toBe(text);
  });

  it("writes short English ages", () => {
    const cases: [number, string][] = [
      [10_000, "now"], [5 * MIN, "5m"], [2 * HOUR, "2h"], [DAY, "1d"], [21 * DAY, "3w"], [70 * DAY, "2mo"], [400 * DAY, "1y"],
    ];
    for (const [diff, text] of cases) expect(shortAge(ago(diff), NOW, "en"), text).toBe(text);
  });

  it("treats a time ahead of the clock as now and refuses unreadable times", () => {
    expect(shortAge(NOW + DAY, NOW, "en")).toBe("now");
    for (const bad of [undefined, null, NaN, 0, -5, "2026-12-30", Infinity, {}]) expect(shortAge(bad, NOW, "ja")).toBe("");
    expect(shortAge(ago(MIN), NaN, "ja")).toBe("");
  });
});

describe("isFresh / exactTime / parseTime", () => {
  it("is fresh for less than 24 hours", () => {
    expect(isFresh(ago(23 * HOUR + 59 * MIN), NOW)).toBe(true);
    expect(isFresh(ago(DAY), NOW)).toBe(false);
    expect(isFresh(ago(10 * DAY), NOW)).toBe(false);
    expect(isFresh(NaN, NOW)).toBe(false);
    expect(isFresh(undefined, NOW)).toBe(false);
  });

  it("gives a full date for the tooltip, empty when unreadable", () => {
    expect(exactTime(NOW, "en")).toMatch(/2026/);
    expect(exactTime(NOW, "ja")).toMatch(/2026/);
    expect(exactTime(NaN, "ja")).toBe("");
  });

  it("parses ISO text only", () => {
    expect(parseTime("2026-12-31T12:00:00Z")).toBe(NOW);
    expect(parseTime("nonsense")).toBeUndefined();
    expect(parseTime(5)).toBeUndefined();
    expect(parseTime(undefined)).toBeUndefined();
  });
});

describe("repoPathOf", () => {
  it("maps tree rows to GitHub paths", () => {
    expect(repoPathOf({ name: "日記/メモ", tag: "page" })).toBe("日記/メモ.md");
    expect(repoPathOf({ name: "img/a.png", tag: "document" })).toBe("img/a.png");
    expect(repoPathOf({ name: "x", isAspiring: true })).toBeUndefined();
    expect(repoPathOf({ name: "" })).toBeUndefined();
    expect(repoPathOf({ name: ".obsidian/x" })).toBeUndefined();
    expect(repoPathOf({ name: 5 })).toBeUndefined();
    expect(repoPathOf(undefined)).toBeUndefined();
  });
});

describe("requests", () => {
  it("keeps the batch size equal to the Worker's", () => {
    expect(DATES_BATCH).toBe(MAX_DATES);
  });

  it("builds a body the Worker accepts", () => {
    const paths = ["a.md", "b/c.md"];
    const graphql = datesGraphQL(JSON.parse(datesRequestBody(paths, "main")), { owner: "me", repo: "notes" });
    expect(graphql?.variables).toMatchObject({ owner: "me", name: "notes", expr: "main", p0: "a.md", p1: "b/c.md" });
  });

  it("splits into batches", () => {
    const paths = Array.from({ length: 120 }, (_, i) => `n${i}.md`);
    expect(chunkPaths(paths).map((c) => c.length)).toEqual([50, 50, 20]);
    expect(chunkPaths([])).toEqual([]);
  });

  it("plans only unknown, de-duplicated paths", () => {
    expect(planFetch(["a", "b", "a", "c"], (p) => p === "b")).toEqual(["a", "c"]);
  });
});

describe("parseDatesResponse", () => {
  const answer = (nodes: unknown[]) => ({ data: { repository: { object: Object.fromEntries(nodes.map((n, i) => [`h${i}`, n])) } } });

  it("reads the dates and lists files without history", () => {
    const result = parseDatesResponse(answer([{ nodes: [{ committedDate: "2026-12-31T12:00:00Z" }] }, { nodes: [] }, null]), ["a", "b", "c"]);
    expect(result).toEqual({ kind: "ok", times: new Map([["a", NOW]]), missing: ["b", "c"] });
  });

  it("separates the rate limit and other failures", () => {
    expect(parseDatesResponse({ errors: [{ type: "RATE_LIMITED" }] }, ["a"])).toEqual({ kind: "limit" });
    expect(parseDatesResponse({ errors: [{ type: "X" }] }, ["a"])).toEqual({ kind: "failed" });
    expect(parseDatesResponse({ data: { repository: { object: null } } }, ["a"])).toEqual({ kind: "failed" });
    expect(parseDatesResponse(null, ["a"])).toEqual({ kind: "failed" });
    expect(parseDatesResponse("x", ["a"])).toEqual({ kind: "failed" });
  });
});

describe("changesSince", () => {
  const commit = (sha: string, date: string, files: string[]): RecentCommit => ({
    sha,
    commit: { committer: { date } },
    files: files.map((filename) => ({ filename, status: "modified" })),
  });
  const commits = [
    commit("c3", "2026-12-31T10:00:00Z", ["a.md"]),
    commit("c2", "2026-12-30T10:00:00Z", ["b.md", "a.md"]),
    commit("c1", "2026-12-29T10:00:00Z", ["c.md"]),
  ];

  it("is the same when the head did not move", () => {
    expect(changesSince(commits, "c3")).toEqual({ kind: "same" });
    expect(changesSince([], "c3")).toEqual({ kind: "same" });
  });

  it("lists the files changed since the earlier head, newest time each", () => {
    const change = changesSince(commits, "c1");
    expect(change.kind).toBe("changed");
    if (change.kind === "changed") {
      expect(change.entries).toEqual([
        { path: "a.md", time: Date.parse("2026-12-31T10:00:00Z") },
        { path: "b.md", time: Date.parse("2026-12-30T10:00:00Z") },
      ]);
    }
  });

  it("is unknown when the earlier head is not in the list or a commit is cut off", () => {
    expect(changesSince(commits, "gone")).toEqual({ kind: "unknown" });
    expect(changesSince(commits, undefined)).toEqual({ kind: "unknown" });
    const big = [commit("c9", "2026-12-31T10:00:00Z", Array.from({ length: 100 }, (_, i) => `f${i}.md`)), commit("c8", "2026-12-30T10:00:00Z", ["x.md"])];
    expect(changesSince(big, "c8")).toEqual({ kind: "unknown" });
  });
});

