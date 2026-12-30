import { describe, expect, it, vi } from "vitest";
import { FileTimeStore } from "./vault_web_file_times_store.ts";
import type { RecentCommit } from "./vault_web_recent.ts";

vi.mock("./vault_web_error_reports.ts", () => ({ reportException: () => {} }));

const NOW = Date.parse("2026-12-31T12:00:00Z");
const config = { apiBase: "/api/gh", owner: "me", repo: "notes", branch: "main" };

function answer(paths: string[], dates: Record<string, string | null>) {
  const object: Record<string, unknown> = {};
  paths.forEach((p, i) => (object[`h${i}`] = { nodes: dates[p] ? [{ committedDate: dates[p] }] : [] }));
  return new Response(JSON.stringify({ data: { repository: { object } } }), { status: 200 });
}

function makeStore(handler: (paths: string[], branch: string) => Response | Promise<Response>) {
  const calls: string[][] = [];
  const fetchApi = vi.fn(async (_base: string, path: string, init?: RequestInit) => {
    expect(path).toBe("/graphql");
    const body = JSON.parse(String(init?.body)) as { paths: string[]; branch: string };
    calls.push(body.paths);
    return handler(body.paths, body.branch);
  });
  const report = vi.fn();
  let now = NOW;
  const store = new FileTimeStore({
    fetchApi: fetchApi as never,
    now: () => now,
    report,
    setTimer: () => 0, // 待ちは使わず、flush を直接呼ぶ
    clearTimer: () => {},
  });
  store.configure(config);
  return { store, calls, report, fetchApi, advance: (ms: number) => (now += ms) };
}

const commit = (sha: string, date: string, files: string[]): RecentCommit => ({
  sha,
  commit: { committer: { date } },
  files: files.map((filename) => ({ filename, status: "modified" })),
});

describe("FileTimeStore fetching", () => {
  it("fetches wanted paths in one batch and de-duplicates", async () => {
    const { store, calls } = makeStore((paths) => answer(paths, { "a.md": "2026-12-31T11:00:00Z", "b.md": "2026-12-01T00:00:00Z" }));
    store.want("a.md");
    store.want("b.md");
    store.want("a.md");
    await store.flush();
    expect(calls).toEqual([["a.md", "b.md"]]);
    expect(store.get("a.md")).toBe(Date.parse("2026-12-31T11:00:00Z"));
    store.want("a.md");
    await store.flush();
    expect(calls.length).toBe(1);
  });

  it("splits 120 files into batches of 50", async () => {
    const { store, calls } = makeStore((paths) => answer(paths, Object.fromEntries(paths.map((p) => [p, "2026-12-30T00:00:00Z"]))));
    for (let i = 0; i < 120; i++) store.want(`n${i}.md`);
    await store.flush();
    expect(calls.map((c) => c.length)).toEqual([50, 50, 20]);
  });

  it("does not ask for what is already known by seed, and never when disabled", async () => {
    const { store, calls, fetchApi } = makeStore((paths) => answer(paths, {}));
    store.seed([{ path: "a.md", time: NOW - 1000 }]);
    store.want("a.md");
    await store.flush();
    expect(fetchApi).not.toHaveBeenCalled();
    store.setEnabled(false);
    store.want("z.md");
    await store.flush();
    expect(calls).toEqual([]);
  });

  it("keeps the newest time when seeds and answers disagree", async () => {
    const { store } = makeStore((paths) => answer(paths, { "a.md": "2026-12-01T00:00:00Z" }));
    store.seed([{ path: "a.md", time: NOW }]);
    store.seed([{ path: "a.md", time: NOW - 5000 }]);
    expect(store.get("a.md")).toBe(NOW);
    store.record("b.md");
    expect(store.get("b.md")).toBe(NOW);
  });

  it("notifies only the row whose time arrived", async () => {
    const { store } = makeStore((paths) => answer(paths, { "a.md": "2026-12-31T11:00:00Z" }));
    const a = vi.fn();
    const b = vi.fn();
    const offA = store.subscribe("a.md", a);
    const offB = store.subscribe("b.md", b);
    store.want("a.md");
    await store.flush();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
    offA();
    offB();
  });

  it("stays quiet on sign-in loss and rate limits and pauses", async () => {
    const first = makeStore(() => new Response("", { status: 401 }));
    first.store.want("a.md");
    await first.store.flush();
    expect(first.report).not.toHaveBeenCalled();
    first.store.want("b.md");
    await first.store.flush();
    expect(first.fetchApi).toHaveBeenCalledTimes(1);
    first.advance(61_000);
    first.store.want("b.md");
    await first.store.flush();
    expect(first.fetchApi).toHaveBeenCalledTimes(2);

    const limited = makeStore(() => new Response("", { status: 403 }));
    limited.store.want("a.md");
    await limited.store.flush();
    expect(limited.report).not.toHaveBeenCalled();
    const graphqlLimit = makeStore(() => new Response(JSON.stringify({ errors: [{ type: "RATE_LIMITED" }] }), { status: 200 }));
    graphqlLimit.store.want("a.md");
    await graphqlLimit.store.flush();
    expect(graphqlLimit.report).not.toHaveBeenCalled();
  });

  it("reports other failures without file names and does not ask again", async () => {
    const { store, report, advance, fetchApi } = makeStore(() => new Response("oops", { status: 500 }));
    store.want("secret-name.md");
    await store.flush();
    expect(report).toHaveBeenCalledTimes(1);
    expect(String((report.mock.calls[0]![0] as Error).message)).not.toContain("secret");
    advance(120_000);
    store.want("secret-name.md");
    await store.flush();
    expect(fetchApi).toHaveBeenCalledTimes(1);
  });

  it("does not report a network failure and tries again later", async () => {
    let fail = true;
    const { store, report, advance } = makeStore((paths) => {
      if (fail) throw new TypeError("Failed to fetch");
      return answer(paths, { "a.md": "2026-12-31T11:00:00Z" });
    });
    store.want("a.md");
    await store.flush();
    expect(report).not.toHaveBeenCalled();
    fail = false;
    advance(61_000);
    store.want("a.md");
    await store.flush();
    expect(store.get("a.md")).toBeDefined();
  });

  it("drops late answers after the repository changed", async () => {
    let release!: (r: Response) => void;
    const { store } = makeStore(() => new Promise<Response>((resolve) => (release = resolve)));
    store.want("a.md");
    const pending = store.flush();
    await Promise.resolve();
    store.configure({ ...config, repo: "other" });
    release(answer(["a.md"], { "a.md": "2026-12-31T11:00:00Z" }));
    await pending;
    expect(store.get("a.md")).toBeUndefined();
  });
});

describe("FileTimeStore head tracking", () => {
  it("keeps fetched times while the head is the same", async () => {
    const { store, fetchApi } = makeStore((paths) => answer(paths, { "far.md": "2026-01-01T00:00:00Z" }));
    store.applyCommits([commit("c1", "2026-12-30T00:00:00Z", ["a.md"])], true, []);
    store.want("far.md");
    await store.flush();
    store.applyCommits([commit("c1", "2026-12-30T00:00:00Z", ["a.md"])], true, []);
    expect(store.get("far.md")).toBeDefined();
    store.want("far.md");
    await store.flush();
    expect(fetchApi).toHaveBeenCalledTimes(1);
  });

  it("updates only the files that changed when the head moves", async () => {
    const { store } = makeStore((paths) => answer(paths, { "far.md": "2026-01-01T00:00:00Z" }));
    store.applyCommits([commit("c1", "2026-12-29T00:00:00Z", ["a.md"])], true, []);
    store.seed([{ path: "far.md", time: Date.parse("2026-01-01T00:00:00Z") }]);
    store.applyCommits(
      [commit("c2", "2026-12-31T09:00:00Z", ["far.md"]), commit("c1", "2026-12-29T00:00:00Z", ["a.md"])],
      true,
      [],
    );
    expect(store.get("far.md")).toBe(Date.parse("2026-12-31T09:00:00Z"));
  });

  it("drops fetched times when the earlier head cannot be traced, and rows ask again", async () => {
    const { store, calls } = makeStore((paths) => answer(paths, { "a.md": "2026-01-01T00:00:00Z" }));
    store.applyCommits([commit("c1", "2026-12-29T00:00:00Z", ["x.md"])], true, []);
    store.seed([{ path: "a.md", time: 1000 }]);
    const redraw = vi.fn();
    store.subscribe("a.md", redraw);
    store.applyCommits([commit("c9", "2026-12-31T00:00:00Z", ["y.md"])], true, []);
    expect(store.get("a.md")).toBeUndefined();
    expect(redraw).toHaveBeenCalled();
    store.want("a.md");
    await store.flush();
    expect(calls).toEqual([["a.md"]]);
  });

  it("does not judge the head while the list is still loading", () => {
    const { store } = makeStore((paths) => answer(paths, {}));
    store.applyCommits([commit("c1", "2026-12-29T00:00:00Z", ["x.md"])], true, []);
    store.seed([{ path: "a.md", time: 1000 }]);
    store.applyCommits([commit("zz", "2026-12-31T00:00:00Z", ["y.md"])], false, []);
    expect(store.get("a.md")).toBe(1000);
  });
});

