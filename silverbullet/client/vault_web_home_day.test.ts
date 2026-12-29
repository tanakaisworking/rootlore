import { afterEach, expect, test, vi } from "vitest";
import { getHomeState, loadCommitFiles, loadMore, registerVaultWebHome, selectDay } from "./vault_web_home.ts";

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const raw = (sha: string, message = "x") => ({
  sha,
  commit: { message, author: { name: "a", date: "2026-12-29T01:00:00Z" }, committer: { date: "2026-12-29T02:00:00Z" } },
});
const SHA = "a".repeat(40);

afterEach(() => vi.unstubAllGlobals());

function setup(handler: (url: string) => Promise<Response> | Response) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", (url: string) => {
    calls.push(url);
    return Promise.resolve(handler(url));
  });
  registerVaultWebHome("/api/gh", { owner: "o", repo: "r", branch: "main" });
  return calls;
}

test("a stale day response is dropped when another day is picked meanwhile", async () => {
  const pending: Record<string, (r: Response) => void> = {};
  setup((url) => {
    const day = /since=(\d{4}-\d{2}-\d{2})/.exec(url)![1]!;
    return new Promise<Response>((resolve) => (pending[day] = resolve)) as unknown as Response;
  });
  const a = selectDay("2026-12-28");
  const b = selectDay("2026-12-29");
  await Promise.resolve();
  await new Promise((r) => setTimeout(r, 0));
  pending["2026-12-29"]!(json([raw("b".repeat(40))]));
  await b;
  pending["2026-12-28"]!(json([raw("c".repeat(40))]));
  await a;
  expect(getHomeState().day).toBe("2026-12-29");
  expect(getHomeState().dayCommits?.map((c) => c.sha)).toEqual(["b".repeat(40)]);
  await selectDay(undefined);
  expect(getHomeState().day).toBeUndefined();
});

test("the file list of a commit is fetched only when it is expanded, and only once", async () => {
  const calls = setup(() => json({ files: [{ filename: "a.md", status: "added", additions: 1, deletions: 0 }] }));
  expect(calls.filter((c) => c.includes("/commits/"))).toEqual([]);
  await loadCommitFiles(SHA);
  await loadCommitFiles(SHA);
  expect(calls.filter((c) => c.includes("/commits/" + SHA))).toHaveLength(1);
  expect(getHomeState().files?.[SHA]).toEqual([{ filename: "a.md", status: "added", additions: 1, deletions: 0 }]);
});
