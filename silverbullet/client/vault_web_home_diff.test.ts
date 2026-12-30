import { afterEach, expect, test, vi } from "vitest";
import { getHomeState, loadCommitFiles, registerVaultWebHome } from "./vault_web_home.ts";
import { diffView } from "./vault_web_diff.ts";

const SHA = "a".repeat(40);
const PATCH = "@@ -1,2 +1,2 @@\n a\n-old\n+new";

afterEach(() => vi.unstubAllGlobals());

test("ホームの展開で取った patch を捨てず、差分を出すときに追加の通信をしない", async () => {
  const calls: string[] = [];
  vi.stubGlobal("fetch", (url: string) => {
    calls.push(url);
    return Promise.resolve(
      new Response(
        JSON.stringify({
          files: [
            { filename: "a.md", status: "modified", additions: 1, deletions: 1, patch: PATCH },
            { filename: "big.md", status: "modified", additions: 9000, deletions: 3 },
          ],
        }),
        { status: 200 },
      ),
    );
  });
  registerVaultWebHome("/api/gh", { owner: "o", repo: "r", branch: "main" });
  await loadCommitFiles(SHA);
  expect(calls).toHaveLength(1);
  const files = getHomeState().files![SHA];
  expect(Array.isArray(files)).toBe(true);
  const [small, big] = files as any[];
  expect(small.patch).toBe(PATCH);

  // 「差分を見る」は、状態に残した patch からそのまま描く。何度開閉しても通信しない
  const view = diffView(small);
  expect(view.kind).toBe("hunks");
  expect(diffView(small).kind).toBe("hunks");
  // patch が省かれたファイルは、クラッシュせず出せない扱い
  expect(diffView(big)).toEqual({ kind: "unavailable" });
  // 同じコミットを開き直しても取り直さない
  await loadCommitFiles(SHA);
  expect(calls).toHaveLength(1);
});
