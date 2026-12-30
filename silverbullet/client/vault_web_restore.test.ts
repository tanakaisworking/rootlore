import { describe, expect, it, vi } from "vitest";
import { confirmText, failureText, restoreFromHistory, restoreMessage, restoreVersion, type RestoreHost } from "./vault_web_restore.ts";

const repo = { owner: "me", repo: "notes", branch: "main" };
const target = "1".repeat(40);
const blobSha = "b".repeat(40);
const headSha = "c".repeat(40);
const path = "日記/メモ.md";
const decode = (b64: string) => new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));

type Opts = {
  files?: unknown[];
  blob?: Response;
  commit?: Response;
};
function fakeApi(opts: Opts = {}) {
  const calls: { path: string; init?: RequestInit }[] = [];
  const fetchApi = vi.fn(async (_base: string, p: string, init?: RequestInit) => {
    calls.push({ path: p, ...(init ? { init } : {}) });
    if (p.includes("/commits/")) {
      return Response.json({ files: opts.files ?? [{ filename: path, status: "modified", additions: 1, deletions: 1, sha: blobSha }] });
    }
    if (p.includes("/git/blobs/")) return opts.blob ?? new Response(new TextEncoder().encode("古い本文\n"));
    if (p === "/commit") return opts.commit ?? Response.json({ files: [{ path, sha: "d".repeat(40) }] });
    throw new Error("unexpected " + p);
  });
  return { fetchApi: fetchApi as any, calls };
}
const current = async () => ({ text: "いまの本文\n", sha: headSha });

describe("restoreVersion", () => {
  it("その時点の本文を取り、いまの版を baseSha にして、新しいコミットとして保存する", async () => {
    const { fetchApi, calls } = fakeApi();
    const saved = await restoreVersion({ apiBase: "/api/gh", repo, path, sha: target, readCurrent: current, fetchApi });
    expect(saved).toBe("d".repeat(40));
    expect(calls.map((c) => c.path)).toEqual([
      "/repos/me/notes/commits/" + target + "?per_page=100",
      "/repos/me/notes/git/blobs/" + blobSha,
      "/commit",
    ]);
    const body = JSON.parse(String(calls[2]!.init!.body));
    expect(body.files).toHaveLength(1);
    expect(body.files[0].path).toBe(path);
    expect(body.files[0].baseSha).toBe(headSha);
    expect(decode(body.files[0].content)).toBe("古い本文\n");
    expect(body.message).toBe("Rootlore: Restore メモ to 1111111");
    // 履歴を消す操作（強制 push・削除）は送らない
    expect(body.deletions).toBeUndefined();
  });

  it("その版でノートが無い（削除された）・見つからないときは何も保存しない", async () => {
    for (const files of [[{ filename: path, status: "removed", additions: 0, deletions: 3, sha: blobSha }], [{ filename: "他.md", status: "added", sha: blobSha }]]) {
      const { fetchApi, calls } = fakeApi({ files });
      await expect(restoreVersion({ apiBase: "/api/gh", repo, path, sha: target, readCurrent: current, fetchApi })).rejects.toMatchObject({ code: "missing" });
      expect(calls.some((c) => c.path === "/commit")).toBe(false);
    }
  });

  it("すでに同じ内容（blob SHA が同じ）なら、保存しない", async () => {
    const { fetchApi, calls } = fakeApi();
    await expect(
      restoreVersion({ apiBase: "/api/gh", repo, path, sha: target, readCurrent: async () => ({ text: "x", sha: blobSha }), fetchApi }),
    ).rejects.toMatchObject({ code: "same" });
    expect(calls.some((c) => c.path === "/commit")).toBe(false);
  });

  it("UTF-8 でない版は戻せない", async () => {
    const { fetchApi } = fakeApi({ blob: new Response(new Uint8Array([0xff, 0xfe, 0xfd])) });
    await expect(restoreVersion({ apiBase: "/api/gh", repo, path, sha: target, readCurrent: current, fetchApi })).rejects.toMatchObject({ code: "not-utf8" });
  });

  it("ノートがいまの GitHub に無ければ baseSha は null で新しく作る", async () => {
    const { fetchApi, calls } = fakeApi();
    await restoreVersion({ apiBase: "/api/gh", repo, path, sha: target, readCurrent: async () => null, fetchApi });
    expect(JSON.parse(String(calls[2]!.init!.body)).files[0].baseSha).toBeNull();
  });

  it("先に更新されていたら（409）まとめずに止める。ログイン切れ・別リポジトリ・その他も分ける", async () => {
    const codes: [number, string][] = [[409, "changed"], [401, "login"], [412, "other-repo"], [500, "failed"]];
    for (const [status, code] of codes) {
      const { fetchApi } = fakeApi({ commit: new Response("{}", { status }) });
      await expect(restoreVersion({ apiBase: "/api/gh", repo, path, sha: target, readCurrent: current, fetchApi })).rejects.toMatchObject({ code });
    }
  });

  it("コミットや本文の取得に失敗したら failed（ログイン切れは login）", async () => {
    const fetchApi = vi.fn(async () => new Response("no", { status: 401 }));
    await expect(restoreVersion({ apiBase: "/api/gh", repo, path, sha: target, readCurrent: current, fetchApi: fetchApi as any })).rejects.toMatchObject({ code: "login" });
    const broken = vi.fn(async () => new Response("no", { status: 500 }));
    await expect(restoreVersion({ apiBase: "/api/gh", repo, path, sha: target, readCurrent: current, fetchApi: broken as any })).rejects.toMatchObject({ code: "failed" });
  });
});

describe("コミットメッセージ", () => {
  it("名前と短い SHA を入れ、長い名前・制御文字でも 200 字以内の 1 行にする", () => {
    expect(restoreMessage("a/b/買い物メモ.md", "abcdef0123456789")).toBe("Rootlore: Restore 買い物メモ to abcdef0");
    const message = restoreMessage("x".repeat(500) + ".md", "a".repeat(40));
    expect(message.length).toBeLessThanOrEqual(200);
    expect(/[\u0000-\u001f\u007f]/.test(restoreMessage("a\nb.md", "a".repeat(40)))).toBe(false);
  });
});

describe("確認ダイアログの文", () => {
  it("いつ・誰の版か、履歴が消えないことを書く。未保存の変更があるときだけ上書きの警告を足す", () => {
    const plain = confirmText({ when: "Dec 30, 2026", who: "Taro", unsaved: false });
    const unsaved = confirmText({ when: "Dec 30, 2026", who: "Taro", unsaved: true });
    expect(plain).toContain("Dec 30, 2026");
    expect(plain).toContain("Taro");
    expect(plain).toMatch(/履歴は消えません|No history is deleted/);
    expect(plain).not.toMatch(/保存していない変更|unsaved/i);
    expect(unsaved.endsWith(plain)).toBe(true);
    // 警告は先頭に置く（本文に埋もれない）
    expect(unsaved).toMatch(/^⚠/);
    expect(unsaved).toMatch(/保存していない変更があります|unsaved changes/i);
  });

  it("失敗の理由ごとに違う文を返す", () => {
    const codes = ["login", "other-repo", "missing", "not-utf8", "changed", "same", "failed"] as const;
    expect(new Set(codes.map(failureText)).size).toBe(codes.length);
  });
});

function host(overrides: Partial<RestoreHost> = {}) {
  const { fetchApi, calls } = fakeApi();
  const h: RestoreHost = {
    apiBase: "/api/gh",
    repo,
    path,
    hasUnsaved: () => false,
    isSaving: () => false,
    confirm: vi.fn(async () => true),
    readCurrent: current,
    afterRestore: vi.fn(async () => {}),
    notify: vi.fn(),
    fetchApi,
    ...overrides,
  };
  return { h, calls };
}
const pick = { sha: target, when: "Dec 30", who: "Taro" };

describe("restoreFromHistory", () => {
  it("確認 → 保存 → 画面の更新の順に進み、成功を知らせる", async () => {
    const { h, calls } = host();
    expect(await restoreFromHistory(h, pick)).toBe(true);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    expect(calls.some((c) => c.path === "/commit")).toBe(true);
    expect(h.afterRestore).toHaveBeenCalledTimes(1);
    expect(h.notify).toHaveBeenCalledWith(expect.stringMatching(/戻しました|Restored/));
  });

  it("確認でやめたら、何も取らず何も保存しない", async () => {
    const { h, calls } = host({ confirm: vi.fn(async () => false) });
    expect(await restoreFromHistory(h, pick)).toBe(false);
    expect(calls).toEqual([]);
    expect(h.afterRestore).not.toHaveBeenCalled();
  });

  it("未保存の変更があれば、確認に上書きの警告を出す", async () => {
    const { h } = host({ hasUnsaved: () => true });
    await restoreFromHistory(h, pick);
    expect((h.confirm as any).mock.calls[0][0]).toMatch(/保存していない変更があります|unsaved changes/i);
  });

  it("保存の途中は戻さない", async () => {
    const { h, calls } = host({ isSaving: () => true });
    expect(await restoreFromHistory(h, pick)).toBe(false);
    expect(h.confirm).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("保存に失敗したら、画面は更新せず、理由を知らせる", async () => {
    const { fetchApi } = fakeApi({ commit: new Response("{}", { status: 409 }) });
    const { h } = host({ fetchApi });
    expect(await restoreFromHistory(h, pick)).toBe(false);
    expect(h.afterRestore).not.toHaveBeenCalled();
    expect(h.notify).toHaveBeenCalledWith(failureText("changed"), "error");
  });

  it("保存できたあとに画面の更新で失敗しても、戻した事実は伝える", async () => {
    const { h } = host({ afterRestore: vi.fn(async () => { throw new Error("x"); }) });
    expect(await restoreFromHistory(h, pick)).toBe(true);
    expect(h.notify).toHaveBeenCalledWith(expect.stringMatching(/戻しましたが|Restored, but/), "error");
  });
});
