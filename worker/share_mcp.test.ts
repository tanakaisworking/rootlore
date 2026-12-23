// MCP の write で書いたノートが公開中なら、公開ページも合わせる（mcp_commands.ts の write → ShareSync.committed）
import { afterEach, expect, test, vi } from "vitest";
import { execute, type CommandContext } from "./mcp_commands";
import { READ_SCOPE, WRITE_SCOPE } from "./mcp_auth";

afterEach(() => vi.unstubAllGlobals());

function stubGitHub(existing: string | null) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { query: string };
      if (body.query.includes("createCommitOnBranch")) return Response.json({ data: { createCommitOnBranch: { commit: { oid: "c".repeat(40) } } } });
      return Response.json({ data: { repository: { ref: { target: { oid: "9".repeat(40), f0: existing ? { oid: existing, type: "blob" } : null } } } }, ...(existing ? {} : { errors: [{ type: "NOT_FOUND", path: ["repository", "ref", "target", "f0"], message: "x" }] }) });
    }),
  );
}

const context = (committed: (files: unknown[]) => void): CommandContext => ({
  token: "t",
  repo: { owner: "me", repo: "notes", branch: "main" },
  scopes: [READ_SCOPE, WRITE_SCOPE],
  report: () => {},
  shareSync: { beforeCommit: async () => {}, beforeMove: async () => {}, committed: committed as never, moved: async () => {}, deleted: () => {} },
});

test("write が成功したら、書いたノートを公開ページに合わせるよう頼む（本文は base64、版は書いた版）", async () => {
  stubGitHub(null);
  const committed = vi.fn();
  const result = await execute(context(committed), "write", { path: "Inbox/メモ", text: "# メモ\n本文\n" });
  expect(result.isError).toBeFalsy();
  const saved = JSON.parse(result.content[0]!.text) as { path: string; sha: string };
  expect(committed).toHaveBeenCalledOnce();
  const [files] = committed.mock.calls[0]! as [{ path: string; content: string; sha: string }[]];
  expect(files).toHaveLength(1);
  expect(files[0]!.path).toBe("Inbox/メモ.md");
  expect(files[0]!.sha).toBe(saved.sha);
  expect(new TextDecoder().decode(Uint8Array.from(atob(files[0]!.content), (c) => c.charCodeAt(0)))).toBe("# メモ\n本文\n");
});

test("新しく作る書き込み（sha を省く・null）は created、版を付けた書き込みは created でない", async () => {
  for (const sha of [undefined, null]) {
    stubGitHub(null);
    const committed = vi.fn();
    await execute(context(committed), "write", { path: "Inbox/new.md", text: "x", ...(sha === undefined ? {} : { sha }) });
    expect((committed.mock.calls[0]![0] as { created: boolean }[])[0]!.created).toBe(true);
  }
  stubGitHub("d".repeat(40));
  const committed = vi.fn();
  await execute(context(committed), "write", { path: "Inbox/old.md", text: "x", sha: "d".repeat(40) });
  expect((committed.mock.calls[0]![0] as { created: boolean }[])[0]!.created).toBe(false);
});

test("新しく作る書き込みは、コミットを送る前に、その場所に残った公開を止めるよう頼む（編集では頼まない）", async () => {
  const order: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { query: string };
      if (body.query.includes("createCommitOnBranch")) {
        order.push("commit");
        return Response.json({ data: { createCommitOnBranch: { commit: { oid: "c".repeat(40) } } } });
      }
      order.push("check");
      return Response.json({ data: { repository: { ref: { target: { oid: "9".repeat(40), f0: null } } } }, errors: [{ type: "NOT_FOUND", path: ["repository", "ref", "target", "f0"], message: "x" }] });
    }),
  );
  const ctx = context(() => {});
  ctx.shareSync!.beforeCommit = async (paths) => void order.push("stop:" + paths.join(","));
  const result = await execute(ctx, "write", { path: "Inbox/new", text: "x" });
  expect(result.isError).toBeFalsy();
  expect(order).toEqual(["check", "stop:Inbox/new.md", "commit"]);

  // 版を付けた書き込み（編集）では呼ばない
  stubGitHub("d".repeat(40));
  const edit = context(() => {});
  const stop = vi.fn(async () => {});
  edit.shareSync!.beforeCommit = stop;
  await execute(edit, "write", { path: "Inbox/old.md", text: "x", sha: "d".repeat(40) });
  expect(stop).not.toHaveBeenCalled();

  // 止める処理が投げても、書き込みは成功する
  stubGitHub(null);
  const failing = context(() => {});
  failing.shareSync!.beforeCommit = async () => {
    throw new Error("R2 down");
  };
  expect((await execute(failing, "write", { path: "Inbox/new2.md", text: "x" })).isError).toBeFalsy();
});

test("書けなかった（食い違い）ときは、公開ページを動かさない", async () => {
  stubGitHub("d".repeat(40));
  const committed = vi.fn();
  const result = await execute(context(committed), "write", { path: "Inbox/メモ.md", text: "x" });
  expect(result.isError).toBe(true);
  expect(committed).not.toHaveBeenCalled();
});

