import { afterEach, describe, expect, test } from "vitest";
import {
  collectRecent,
  mergeRecent,
  recentLabel,
  recentLoader,
  type RecentCommit,
  recentTarget,
  recordRecentChange,
  relativeTime,
  resetRecentForTests,
} from "./vault_web_recent.ts";

const commit = (sha: string, date: string, files: RecentCommit["files"]): RecentCommit => ({
  sha,
  commit: { committer: { date } },
  files,
});
const modified = (filename: string) => ({ filename, status: "modified" });

describe("collectRecent", () => {
  test("ファイルごとに一番新しいコミットの時刻だけを、新しい順に並べる", () => {
    const entries = collectRecent(
      [
        commit("c3", "2026-12-14T03:00:00Z", [modified("a.md")]),
        commit("c2", "2026-12-14T02:00:00Z", [modified("b.md"), modified("a.md")]),
        commit("c1", "2026-12-14T01:00:00Z", [modified("c/d.png")]),
      ],
      30,
    );
    expect(entries).toEqual([
      { path: "a.md", time: Date.parse("2026-12-14T03:00:00Z") },
      { path: "b.md", time: Date.parse("2026-12-14T02:00:00Z") },
      { path: "c/d.png", time: Date.parse("2026-12-14T01:00:00Z") },
    ]);
  });

  test("消したファイル、名前を変える前のファイル、「.」で始まる場所は出さない", () => {
    const entries = collectRecent(
      [
        commit("c3", "2026-12-14T03:00:00Z", [{ filename: "gone.md", status: "removed" }]),
        commit("c2", "2026-12-14T02:00:00Z", [
          { filename: "new.md", status: "renamed", previous_filename: "old.md" },
          modified(".obsidian/app.json"),
          modified("notes/.hidden.md"),
        ]),
        commit("c1", "2026-12-14T01:00:00Z", [modified("gone.md"), modified("old.md")]),
      ],
      30,
    );
    expect(entries.map((e) => e.path)).toEqual(["new.md"]);
  });

  test("上限の件数で止める", () => {
    const files = Array.from({ length: 10 }, (_, i) => modified(`n${i}.md`));
    expect(collectRecent([commit("c1", "2026-12-14T01:00:00Z", files)], 3)).toHaveLength(3);
  });
});

test("この画面で保存したものは、同じファイルの古い時刻を置き換えて先頭に来る", () => {
  const merged = mergeRecent(
    [
      { path: "a.md", time: 300 },
      { path: "b.md", time: 200 },
    ],
    [{ path: "b.md", time: 500 }],
  );
  expect(merged).toEqual([
    { path: "b.md", time: 500 },
    { path: "a.md", time: 300 },
  ]);
});

test("ノートは拡張子を外して開き、名前とフォルダに分けて出す", () => {
  expect(recentTarget("Projects/Plan.md")).toBe("Projects/Plan");
  expect(recentTarget("Assets/photo.png")).toBe("Assets/photo.png");
  expect(recentLabel("Projects/2026/Plan.md")).toEqual({ name: "Plan", folder: "Projects/2026" });
  expect(recentLabel("Plan.md")).toEqual({ name: "Plan", folder: "" });
});

describe("relativeTime", () => {
  const now = new Date(2026, 11, 14, 15, 0).getTime();
  const ago = (ms: number) => now - ms;
  const min = 60_000;

  test("日本語", () => {
    expect(relativeTime(ago(20_000), now, "ja")).toBe("たった今");
    expect(relativeTime(ago(3 * min), now, "ja")).toBe("3分前");
    expect(relativeTime(ago(2 * 60 * min), now, "ja")).toBe("2時間前");
    // 日付が変わっていれば、24時間以内でも「昨日」
    expect(relativeTime(new Date(2026, 11, 13, 23, 0).getTime(), now, "ja")).toBe("昨日");
    expect(relativeTime(new Date(2026, 11, 11, 9, 0).getTime(), now, "ja")).toBe("3日前");
    expect(relativeTime(new Date(2026, 10, 2, 9, 0).getTime(), now, "ja")).toBe("11月2日");
    expect(relativeTime(new Date(2025, 10, 2, 9, 0).getTime(), now, "ja")).toBe("2025年11月2日");
  });

  test("英語", () => {
    expect(relativeTime(ago(20_000), now, "en")).toBe("just now");
    expect(relativeTime(ago(3 * min), now, "en")).toBe("3 minutes ago");
    expect(relativeTime(new Date(2026, 11, 13, 23, 0).getTime(), now, "en")).toBe("yesterday");
    expect(relativeTime(new Date(2026, 10, 2, 9, 0).getTime(), now, "en")).toBe("Nov 2");
  });
});

describe("recentLoader", () => {
  afterEach(() => resetRecentForTests());

  const repo = { owner: "o", repo: "r", branch: "main" };
  function fakeStorage() {
    const data = new Map<string, string>();
    return {
      data,
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => void data.set(key, value),
    };
  }
  /** コミット n 件。それぞれファイルを1つ変える（perFile 件ずつ同じファイル）。新しい順 */
  function fakeGitHub(count: number, perFile = 1) {
    const calls: string[] = [];
    const commits = Array.from({ length: count }, (_, i) =>
      commit(`s${i}`, new Date(Date.UTC(2026, 11, 14) - i * 60_000).toISOString(), [modified(`n${Math.floor(i / perFile)}.md`)]),
    );
    const fetchApi = (async (_base: string, path: string) => {
      calls.push(path);
      const page = /[?&]page=(\d+)/.exec(path);
      if (page) {
        const p = Number(page[1]);
        return Response.json(commits.slice((p - 1) * 30, p * 30).map(({ sha, commit }) => ({ sha, commit })));
      }
      const sha = /\/commits\/(\w+)/.exec(path)![1];
      return Response.json(commits.find((c) => c.sha === sha));
    }) as any;
    return { calls, fetchApi };
  }

  test("30件そろったところで詳細を読むのをやめ、続きは「さらに表示」で読む", async () => {
    const { calls, fetchApi } = fakeGitHub(70);
    const storage = fakeStorage();
    const recent = recentLoader(repo, "/api/gh", { fetchApi, storage });
    await recent.refresh();
    expect(recent.state.entries).toHaveLength(30);
    expect(recent.state.entries[0]!.path).toBe("n0.md");
    expect(recent.state.hasMore).toBe(true);
    expect(calls.filter((c) => c.includes("/commits/"))).toHaveLength(30);
    // 前回の一覧として残す。ログアウトで消えるよう silverbullet. で始める
    expect([...storage.data.keys()]).toEqual(["silverbullet.vw-recent:o/r/main"]);

    await recent.more();
    expect(recent.state.entries).toHaveLength(60);
    expect(recent.state.entries[59]!.path).toBe("n59.md");
  });

  test("前回の一覧をすぐに出し、保存したファイルは読み直しを待たずに先頭へ", async () => {
    const storage = fakeStorage();
    storage.setItem("silverbullet.vw-recent:o/r/main", JSON.stringify([{ path: "old.md", time: 1 }]));
    const { fetchApi } = fakeGitHub(2);
    const recent = recentLoader(repo, "/api/gh", { fetchApi, storage });
    expect(recent.state.entries.map((e) => e.path)).toEqual(["old.md"]);

    recordRecentChange("Inbox/new.md");
    expect(recent.state.entries[0]!.path).toBe("Inbox/new.md");

    await recent.refresh();
    expect(recent.state.entries.map((e) => e.path)).toEqual(["n0.md", "n1.md"]);
    expect(recent.state.hasMore).toBe(false);
  });

  test("「さらに表示」のあとに読み直しても、一覧は縮まない", async () => {
    // 同じファイルを2回ずつ直すので、30件には60コミット（2ページ）、60件には4ページ要る
    const { fetchApi } = fakeGitHub(150, 2);
    const recent = recentLoader(repo, "/api/gh", { fetchApi, storage: fakeStorage() });
    await recent.refresh();
    expect(recent.state.entries).toHaveLength(30);
    await recent.more();
    expect(recent.state.entries).toHaveLength(60);
    await recent.refresh();
    expect(recent.state.entries).toHaveLength(60);
  });

  test("読み込めなければ、出している一覧を残して失敗を知らせる", async () => {
    const storage = fakeStorage();
    storage.setItem("silverbullet.vw-recent:o/r/main", JSON.stringify([{ path: "old.md", time: 1 }]));
    const fetchApi = (async () => new Response("", { status: 502 })) as any;
    const recent = recentLoader(repo, "/api/gh", { fetchApi, storage });
    await recent.refresh();
    expect(recent.state.failed).toBe(true);
    expect(recent.state.entries.map((e) => e.path)).toEqual(["old.md"]);
  });
});
