import { describe, expect, it, vi } from "vitest";
import { ProvenancePanel } from "./vault_web_provenance.ts";

const repo = { owner: "me", repo: "notes", branch: "main" };
const client = { bootConfig: { githubRepo: repo } } as any;
const sha = (c: string) => c.repeat(40);

const history = (...commits: string[]) =>
  Response.json({
    data: {
      repository: {
        object: {
          history: {
            nodes: commits.map((c, i) => ({
              oid: sha(c),
              committedDate: "2026-12-30T0" + i + ":00:00Z",
              message: "edit " + c,
              author: { name: "Taro" },
            })),
          },
        },
      },
    },
  });
const commit = (files: unknown[]) => Response.json({ files });

/** /graphql は履歴、/repos/.../commits/{sha} は commits[sha] を返す */
function setup(commits: Record<string, () => Response>, order = ["a", "b", "c"]) {
  const calls: string[] = [];
  const fetchApi = vi.fn(async (_base: string, path: string) => {
    calls.push(path);
    if (path === "/graphql") return history(...order);
    const m = /\/commits\/([0-9a-f]{40})/.exec(path);
    return commits[m![1]![0]!]!();
  });
  const panel = new ProvenancePanel(client, fetchApi as any, () => "https://app.example/api/gh");
  return { panel, fetchApi, calls };
}
const file = (patch?: string) => commit([{ filename: "メモ.md", status: "modified", additions: 1, deletions: 0, sha: "f".repeat(40), ...(patch ? { patch } : {}) }]);

describe("編集履歴の差分（遅延取得）", () => {
  it("開いただけでは差分を取らない。行を選んだときだけ /commits/{sha} を1回取る", async () => {
    const { panel, calls } = setup({ a: () => file("@@ -1 +1 @@\n-x\n+y") });
    await panel.open("メモ.md");
    expect(calls).toEqual(["/graphql"]);
    panel.select(sha("a"));
    await vi.waitFor(() => expect(panel.diffOf("メモ.md", sha("a"))?.status).toBe("ready"));
    expect(calls.filter((c) => c.includes("/commits/"))).toEqual(["/repos/me/notes/commits/" + sha("a") + "?per_page=100"]);
    const diff = panel.diffOf("メモ.md", sha("a"));
    expect(diff).toMatchObject({ status: "ready", file: { filename: "メモ.md", patch: "@@ -1 +1 @@\n-x\n+y" } });
  });

  it("同じコミットを選び直しても取り直さない（閉じて開き直してもキャッシュから出す）", async () => {
    const { panel, fetchApi } = setup({ a: () => file("@@ -1 +1 @@\n+y") });
    await panel.open("メモ.md");
    panel.select(sha("a"));
    await vi.waitFor(() => expect(panel.diffOf("メモ.md", sha("a"))?.status).toBe("ready"));
    panel.select(sha("a")); // 閉じる
    expect((panel.state as any).selected).toBeUndefined();
    panel.select(sha("a"));
    await panel.open("メモ.md");
    panel.select(sha("a"));
    await Promise.resolve();
    expect(fetchApi.mock.calls.filter((c) => String(c[1]).includes("/commits/"))).toHaveLength(1);
  });

  it("patch が省かれた応答でも落ちず、ファイルの情報は返す（画面が案内を出す）", async () => {
    const { panel } = setup({ a: () => file() });
    await panel.open("メモ.md");
    panel.select(sha("a"));
    await vi.waitFor(() => expect(panel.diffOf("メモ.md", sha("a"))?.status).toBe("ready"));
    expect((panel.diffOf("メモ.md", sha("a")) as any).file.patch).toBeUndefined();
  });

  it("そのコミットの一覧にパスが無ければ file は無し。100 件を超えるコミットは次のページも探す", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ filename: "x" + i + ".md", status: "added", additions: 1, deletions: 0 }));
    let n = 0;
    const { panel, calls } = setup({
      a: () => (n++ === 0 ? commit(page1) : file("@@ -1 +1 @@\n+z")),
      b: () => commit([]),
    });
    await panel.open("メモ.md");
    panel.select(sha("a"));
    await vi.waitFor(() => expect(panel.diffOf("メモ.md", sha("a"))?.status).toBe("ready"));
    expect(calls.some((c) => c.endsWith("&page=2"))).toBe(true);
    expect((panel.diffOf("メモ.md", sha("a")) as any).file.patch).toContain("+z");
    panel.select(sha("b"));
    await vi.waitFor(() => expect(panel.diffOf("メモ.md", sha("b"))?.status).toBe("ready"));
    expect((panel.diffOf("メモ.md", sha("b")) as any).file).toBeUndefined();
  });

  it("取得に失敗したら理由を持ち、選び直すと再試行できる", async () => {
    let fail = true;
    const { panel } = setup({ a: () => (fail ? new Response("no", { status: 403 }) : file("@@ -1 +1 @@\n+y")) });
    await panel.open("メモ.md");
    panel.select(sha("a"));
    await vi.waitFor(() => expect(panel.diffOf("メモ.md", sha("a"))?.status).toBe("error"));
    expect(panel.diffOf("メモ.md", sha("a"))).toEqual({ status: "error", reason: "limit" });
    fail = false;
    await panel.loadDiff("メモ.md", sha("a"));
    expect(panel.diffOf("メモ.md", sha("a"))?.status).toBe("ready");
  });
});

describe("時系列めくり", () => {
  it("何も選んでいなければ最新から始め、古い方・新しい方へたどり、端で止まる", async () => {
    const { panel } = setup({ a: () => file("@@ -1 +1 @@\n+a"), b: () => file("@@ -1 +1 @@\n+b"), c: () => file("@@ -1 +1 @@\n+c") });
    await panel.open("メモ.md");
    const selected = () => (panel.state as any).selected;
    panel.step(1);
    expect(selected()).toBe(sha("a"));
    panel.step(1);
    expect(selected()).toBe(sha("b"));
    panel.step(1);
    panel.step(1);
    expect(selected()).toBe(sha("c"));
    panel.step(-1);
    expect(selected()).toBe(sha("b"));
    panel.step(-1);
    panel.step(-1);
    expect(selected()).toBe(sha("a"));
  });

  it("めくった版の差分もそれぞれ1回ずつだけ取る", async () => {
    const { panel, fetchApi } = setup({ a: () => file("@@ -1 +1 @@\n+a"), b: () => file("@@ -1 +1 @@\n+b"), c: () => file("@@ -1 +1 @@\n+c") });
    await panel.open("メモ.md");
    panel.step(1);
    panel.step(1);
    panel.step(-1);
    panel.step(1);
    await vi.waitFor(() => expect(panel.diffOf("メモ.md", sha("b"))?.status).toBe("ready"));
    expect(fetchApi.mock.calls.filter((c) => String(c[1]).includes("/commits/"))).toHaveLength(2);
  });
});
