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
  shareSync: { committed: committed as never, moved: () => {}, deleted: () => {} },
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

test("書けなかった（食い違い）ときは、公開ページを動かさない", async () => {
  stubGitHub("d".repeat(40));
  const committed = vi.fn();
  const result = await execute(context(committed), "write", { path: "Inbox/メモ.md", text: "x" });
  expect(result.isError).toBe(true);
  expect(committed).not.toHaveBeenCalled();
});

