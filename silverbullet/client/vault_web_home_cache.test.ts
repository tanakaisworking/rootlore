import { expect, test } from "vitest";
import {
  createRefreshScheduler,
  type HomeApi,
  type HomeSnapshot,
  type HomeUpdate,
  readSnapshot,
  refreshHome,
  snapshotKey,
  writeSnapshot,
} from "./vault_web_home_cache.ts";
import { lastCommitOfEachDay } from "./vault_web_growth.ts";

const repo = { owner: "o", repo: "r", branch: "main" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** 見せかけの GitHub。commits は新しい順 */
function fakeGithub(commits: { sha: string; date: string }[], options: { activity?: number } = {}) {
  const calls: string[] = [];
  const api: HomeApi = (path) => {
    calls.push(path.replace("/repos/o/r", ""));
    const page = /[?&]page=(\d+)/.exec(path);
    if (/\/commits\?sha=main&per_page=1$/.test(path)) {
      return Promise.resolve(json(commits.slice(0, 1).map((c) => ({ sha: c.sha }))));
    }
    if (/\/commits\?sha=main&per_page=100/.test(path)) {
      const n = Number(page?.[1] ?? 1);
      return Promise.resolve(
        json(
          commits.slice((n - 1) * 100, n * 100).map((c) => ({
            sha: c.sha,
            commit: {
              message: "Rootlore: m " + c.sha + "\n\nA/" + c.sha + ".md\n\nRootlore-Via: web\nRootlore-Actor: human",
              author: { name: "a", date: c.date },
              committer: { date: c.date },
              tree: { sha: "tree-" + c.sha },
            },
          })),
        ),
      );
    }
    const tree = /\/git\/trees\/tree-([^?]+)\?recursive=1$/.exec(path);
    if (tree) {
      return Promise.resolve(json({ tree: [{ path: "A/" + tree[1] + ".md", type: "blob", size: 100 }] }));
    }
    if (path.endsWith("/stats/commit_activity")) {
      return Promise.resolve(options.activity === 202 ? json({}, 202) : json([{ week: 1, days: [1, 0, 0, 0, 0, 0, 0], total: 1 }]));
    }
    return Promise.resolve(json({}, 404));
  };
  return { api, calls };
}

const run = (api: HomeApi, prev?: HomeSnapshot) => {
  const updates: HomeUpdate[] = [];
  const promise = refreshHome(
    {
      api,
      base: "/repos/o/r",
      branch: "main",
      publish: (u) => updates.push(u),
      sleep: () => Promise.resolve(),
      yieldToUi: () => Promise.resolve(),
    },
    prev,
  );
  return { promise, updates };
};

const day = (n: number, hour = 12) => new Date(2026, 11, n, hour).toISOString();
const history = [
  { sha: "c4", date: day(4) },
  { sha: "c3b", date: day(3, 18) },
  { sha: "c3a", date: day(3, 9) },
  { sha: "c2", date: day(2) },
  { sha: "c1", date: day(1) },
];

test("first run reads everything and saves the head only when every part was read", async () => {
  const github = fakeGithub(history);
  const { promise, updates } = run(github.api);
  const snapshot = await promise;
  expect(snapshot.head).toBe("c4");
  expect(snapshot.timeline.map((c) => c.sha)).toEqual(["c4", "c3b", "c3a", "c2", "c1"]);
  expect(snapshot.growth?.series.length).toBeGreaterThan(0);
  // 1日の最後のコミットだけを残す（3日は c3b）
  expect(snapshot.days.map((d) => d.sha)).toEqual(["c1", "c2", "c3b", "c4"]);
  expect(updates.map((u) => Object.keys(u)[0])).toEqual(["timeline", "activity", "growth"]);
  // 触れたノートは本文のパス一覧から読む（追加の通信なし）。来歴の trailer も読む
  expect(snapshot.timeline[0]).toMatchObject({ via: "web", actor: "human", paths: ["A/c4.md"], author: "a" });
  // 初回はコミットの一覧 1 ページ + 草 + ファイル一覧だけ（1 件ずつの詳細は読まない）
  expect(github.calls.filter((c) => c.includes("/commits/"))).toEqual([]);
});

test("does nothing more than one request when the head has not changed", async () => {
  const first = await run(fakeGithub(history).api).promise;
  const github = fakeGithub(history);
  const again = await run(github.api, first).promise;
  expect(again).toBe(first);
  expect(github.calls).toEqual(["/commits?sha=main&per_page=1"]);
});

test("after a new commit it reads only the new commit, the new day and the new file list", async () => {
  const first = await run(fakeGithub(history).api).promise;
  const next = [{ sha: "c5", date: day(5) }, ...history];
  const github = fakeGithub(next);
  const second = await run(github.api, first).promise;
  expect(second.head).toBe("c5");
  expect(second.days.map((d) => d.sha)).toEqual(["c1", "c2", "c3b", "c4", "c5"]);
  // 1 件ずつの詳細は読まない。コミットのページは前回の先頭（c4）に着くまで、ファイルの一覧は新しい日の分だけ
  expect(github.calls.filter((c) => c.includes("/commits/"))).toEqual([]);
  expect(second.timeline.map((c) => c.sha)).toEqual(["c5", "c4", "c3b", "c3a", "c2", "c1"]);
  expect(github.calls.filter((c) => c.includes("per_page=100"))).toHaveLength(1);
  expect(github.calls.filter((c) => c.includes("/git/trees/"))).toEqual(["/git/trees/tree-c5?recursive=1"]);
  expect(second.growth?.times).toHaveLength(5);
});

test("a day that got another commit replaces that day's file list", async () => {
  const first = await run(fakeGithub(history).api).promise;
  const next = [{ sha: "c4b", date: day(4, 20) }, ...history];
  const github = fakeGithub(next);
  const second = await run(github.api, first).promise;
  expect(second.days.map((d) => d.sha)).toEqual(["c1", "c2", "c3b", "c4b"]);
  expect(Object.keys(second.sizes)).not.toContain("tree-c4");
  expect(Object.keys(second.sizes)).toContain("tree-c4b");
});

test("keeps the previous result and retries next time when the activity is still being counted", async () => {
  const first = await run(fakeGithub(history).api).promise;
  const next = [{ sha: "c5", date: day(5) }, ...history];
  const { promise, updates } = run(fakeGithub(next, { activity: 202 }).api, first);
  const second = await promise;
  expect(second.head).toBe("");
  expect(second.activity).toEqual(first.activity);
  // 前回の草のグラフを出したままにする（集計中と上書きしない）
  expect(updates.some((u) => "activity" in u)).toBe(false);
});

test("a failed file list keeps the previous growth and is tried again next time", async () => {
  const first = await run(fakeGithub(history).api).promise;
  const next = [{ sha: "c5", date: day(5) }, ...history];
  const github = fakeGithub(next);
  const failing: HomeApi = (path, init) =>
    path.includes("/git/trees/") ? Promise.resolve(json({}, 500)) : github.api(path, init);
  const second = await run(failing, first).promise;
  expect(second.growth).toEqual(first.growth);
  expect(second.head).toBe("");
});

test("saved results are kept per repository and a broken save is ignored", async () => {
  const store = new Map<string, string>();
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
  const snapshot = await run(fakeGithub(history).api).promise;
  writeSnapshot(storage, repo, snapshot);
  expect(snapshotKey(repo)).toBe("silverbullet.vw-home:o/r/main");
  expect(readSnapshot(storage, repo)?.head).toBe("c4");
  expect(readSnapshot(storage, { ...repo, repo: "other" })).toBeUndefined();
  store.set(snapshotKey(repo), "{broken");
  expect(readSnapshot(storage, repo)).toBeUndefined();
  store.set(snapshotKey(repo), JSON.stringify({ v: 1, head: "x" }));
  expect(readSnapshot(storage, repo)).toBeUndefined();
  expect(() =>
    writeSnapshot({ setItem: () => { throw new Error("quota"); } }, repo, snapshot)
  ).not.toThrow();
});

test("keeps the last commit of each day, oldest first", () => {
  const picked = lastCommitOfEachDay([
    { date: day(2, 9), tree: "a" },
    { date: day(1, 9), tree: "b" },
    { date: day(2, 18), tree: "c" },
  ]);
  expect(picked.map((c) => c.tree)).toEqual(["b", "c"]);
});


test("after an unfinished run it still reads commits only up to the newest saved day", async () => {
  const first = await run(fakeGithub(history).api).promise;
  const withNew = [{ sha: "c5", date: day(5) }, ...history];
  // 集計中で終わった（head が空）
  const unfinished = await run(fakeGithub(withNew, { activity: 202 }).api, first).promise;
  expect(unfinished.head).toBe("");
  const github = fakeGithub([{ sha: "c6", date: day(6) }, ...withNew]);
  const next = await run(github.api, unfinished).promise;
  expect(next.head).toBe("c6");
  // 10ページ読み直さず、保存した最新の日（c5）に着いた1ページで止まる
  expect(github.calls.filter((c) => c.includes("per_page=100"))).toHaveLength(1);
  expect(next.days.map((d) => d.sha)).toEqual(["c1", "c2", "c3b", "c4", "c5", "c6"]);
});

test("reports the parts that failed so they reach error reports", async () => {
  const first = await run(fakeGithub(history).api).promise;
  const next = [{ sha: "c5", date: day(5) }, ...history];
  const github = fakeGithub(next);
  const failing: HomeApi = (path, init) =>
    path.includes("/git/trees/") ? Promise.resolve(json({}, 500)) : github.api(path, init);
  const reported: unknown[] = [];
  await refreshHome(
    {
      api: failing,
      base: "/repos/o/r",
      branch: "main",
      publish: () => {},
      sleep: () => Promise.resolve(),
      yieldToUi: () => Promise.resolve(),
      report: (e) => reported.push(e),
    },
    first,
  );
  expect(reported).toHaveLength(1);
});

function schedulerHarness(intervalMs = 60_000) {
  let time = 1_000_000;
  const runs: string[] = [];
  const releases: (() => void)[] = [];
  const scheduler = createRefreshScheduler({
    now: () => time,
    whenIdle: () => Promise.resolve(),
    run: () =>
      new Promise<void>((resolve) => {
        runs.push("run");
        releases.push(resolve);
      }),
    intervalMs,
  });
  return { scheduler, runs, releases, advance: (ms: number) => (time += ms) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a normal request within the interval does not check again, a forced one does", async () => {
  const h = schedulerHarness();
  h.scheduler.schedule(false);
  await settle();
  h.releases[0]!();
  await settle();
  h.advance(10_000);
  h.scheduler.schedule(false);
  await settle();
  expect(h.runs).toHaveLength(1);
  h.scheduler.schedule(true);
  await settle();
  expect(h.runs).toHaveLength(2);
  h.releases[1]!();
  await settle();
  h.advance(61_000);
  h.scheduler.schedule(false);
  await settle();
  expect(h.runs).toHaveLength(3);
});

test("a sync that finishes during a check starts one more check afterwards", async () => {
  const h = schedulerHarness();
  h.scheduler.schedule(false);
  await settle();
  h.scheduler.schedule(true);
  h.scheduler.schedule(true);
  await settle();
  expect(h.runs).toHaveLength(1);
  h.releases[0]!();
  await settle();
  expect(h.runs).toHaveLength(2);
  h.releases[1]!();
  await settle();
  expect(h.runs).toHaveLength(2);
});

test("a failed check does not stop later checks", async () => {
  let calls = 0;
  const scheduler = createRefreshScheduler({
    now: () => 0,
    whenIdle: () => Promise.resolve(),
    run: () => {
      calls++;
      return Promise.reject(new Error("network"));
    },
    intervalMs: 0,
  });
  scheduler.schedule(false);
  await settle();
  scheduler.schedule(false);
  await settle();
  expect(calls).toBe(2);
});

test("trims the paths of a huge import before saving, and ignores a broken saved timeline", async () => {
  const { SNAPSHOT_MAX_PATHS, trimSnapshot } = await import("./vault_web_home_cache.ts");
  const c = (sha: string, n: number) => ({
    sha,
    title: "t",
    date: "2026-12-30T00:00:00Z",
    author: "a",
    paths: Array.from({ length: n }, (_, i) => sha + "/n" + i + ".md"),
  });
  const snap = { v: 2, head: "h", savedAt: 1, timeline: [c("new", 10), c("big", SNAPSHOT_MAX_PATHS), c("old", 5)], activity: null, growth: null, days: [], sizes: {} } as HomeSnapshot;
  const out = trimSnapshot(snap);
  expect(out.timeline[0]!.paths).toHaveLength(10);
  expect(out.timeline[1]!.paths).toBeUndefined();
  expect(out.timeline.map((x) => x.sha)).toEqual(["new", "big", "old"]);
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  writeSnapshot(storage, repo, snap);
  expect(JSON.parse(store.get(snapshotKey(repo))!).timeline[1].paths).toBeUndefined();
  store.set(snapshotKey(repo), JSON.stringify({ ...snap, timeline: [{ sha: "x", title: 1, date: "d", author: "a" }] }));
  expect(readSnapshot(storage, repo)).toBeUndefined();
});

test("a saved result without every folder's values is rebuilt even when the head has not changed, without new file-list requests", async () => {
  const first = await run(fakeGithub(history).api).promise;
  const { folders: _dropped, ...oldGrowth } = first.growth!;
  const old = { ...first, growth: oldGrowth } as HomeSnapshot;
  const github = fakeGithub(history);
  const again = await run(github.api, old).promise;
  expect(again).not.toBe(old);
  expect(again.growth?.folders?.length).toBeGreaterThan(0);
  expect(again.head).toBe("c4");
  // ファイルの一覧は保存済みの sizes から組み直す
  expect(github.calls.filter((c) => c.includes("/git/trees/"))).toEqual([]);
  // 組み直したあとは、先頭が同じなら 1 回の確認だけ
  const third = fakeGithub(history);
  expect(await run(third.api, again).promise).toBe(again);
  expect(third.calls).toEqual(["/commits?sha=main&per_page=1"]);
});

