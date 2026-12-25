import { describe, expect, test, vi } from "vitest";
import {
  blockedMessage,
  errorMessage,
  isSharablePath,
  LinkShares,
  shareAvailable,
  shareManageAvailable,
  skippedMessages,
  termsLinkUrl,
  type SharedNote,
} from "./vault_web_link_share.ts";

const note = (over: Partial<SharedNote> = {}): SharedNote => ({
  id: "A".repeat(22),
  url: "https://app.example/s/" + "A".repeat(22),
  path: "Docs/Plan.md",
  title: "Plan",
  repo: "acme/docs",
  owner: "alice",
  mine: true,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  stale: false,
  sha: "a".repeat(40),
  skipped: {},
  ...over,
});

const client = (over: Record<string, unknown> = {}) => ({
  bootConfig: { githubRepo: { owner: "Acme", repo: "Docs", branch: "main" }, shareEnabled: true, connected: true, ...over },
}) as never;

function api(responses: Record<string, (init: RequestInit) => Response>) {
  const calls: { path: string; init: RequestInit }[] = [];
  const fetchApi = vi.fn(async (_base: string, path: string, init: RequestInit = {}) => {
    calls.push({ path, init });
    const key = (init.method ?? "GET") + " " + path;
    const respond = responses[key] ?? Object.entries(responses).find(([k]) => key.startsWith(k.replace(/\*$/, "")) && k.endsWith("*"))?.[1];
    if (!respond) throw new Error("unexpected " + key);
    return respond(init);
  });
  return { fetchApi: fetchApi as never, calls };
}

describe("利用規約のリンク", () => {
  test("Worker が legalLinks と termsUrl を返したときだけ、その URL を使う", () => {
    expect(termsLinkUrl(client({ legalLinks: true, termsUrl: "https://rootlore.app/terms" }))).toBe("https://rootlore.app/terms");
  });

  test("自分のサーバー・デスクトップ版（設定に無い）、false、URL が無い、https ではない場合は出さない", () => {
    expect(termsLinkUrl(client())).toBeNull();
    expect(termsLinkUrl(client({ legalLinks: false, termsUrl: "https://rootlore.app/terms" }))).toBeNull();
    expect(termsLinkUrl(client({ legalLinks: true }))).toBeNull();
    expect(termsLinkUrl(client({ legalLinks: true, termsUrl: "javascript:alert(1)" }))).toBeNull();
    expect(termsLinkUrl(client({ legalLinks: true, termsUrl: "http://rootlore.app/terms" }))).toBeNull();
  });
});

describe("共有できるか", () => {
  test("公開機能が有効で、リポジトリを開いているときだけ", () => {
    expect(shareAvailable(client())).toBe(true);
    expect(shareAvailable(client({ shareEnabled: undefined }))).toBe(false);
    expect(shareAvailable(client({ shareEnabled: false }))).toBe(false);
    expect(shareAvailable(client({ githubRepo: null }))).toBe(false);
    expect(shareAvailable(client({ connected: false }))).toBe(false);
  });

  test("SHARE_LOGINS に載っていないが公開中のノートが残っている人には、一覧・オフ・更新だけを出す（オンにする操作は出さない）", () => {
    const manage = client({ shareEnabled: false, shareManage: true });
    expect(shareAvailable(manage)).toBe(false);
    expect(shareManageAvailable(manage)).toBe(true);
    expect(shareManageAvailable(client())).toBe(true);
    expect(shareManageAvailable(client({ shareEnabled: false }))).toBe(false);
    expect(shareManageAvailable(client({ shareEnabled: false, shareManage: true, githubRepo: null }))).toBe(false);
    expect(shareManageAvailable(client({ shareEnabled: false, shareManage: true, connected: false }))).toBe(false);
  });

  test("共有できるのは、隠しフォルダと Library/ の外のノート", () => {
    expect(isSharablePath("Docs/Plan.md")).toBe(true);
    expect(isSharablePath("日本語/メモ.md")).toBe(true);
    for (const bad of ["a.png", "Library/Std/a.md", ".git/a.md", "Docs/.hidden/a.md", "Docs//a.md", "", undefined, "x".repeat(601) + ".md"]) {
      expect(isSharablePath(bad)).toBe(false);
    }
  });
});

describe("文言", () => {
  test("入れられなかった画像は、理由ごとに数を出す。無ければ空", () => {
    expect(skippedMessages({})).toEqual([]);
    const lines = skippedMessages({ too_large: 2, not_found: 1, unavailable: 5 });
    expect(lines).toHaveLength(2);
    expect(lines.join("|")).toMatch(/2/);
  });

  test("コメントの印があるときは、行番号と、次にすることを出す", () => {
    const text = errorMessage("comment", 12);
    expect(text).toContain("12");
    expect(text).toMatch(/%%/);
    // 公開中のノートの説明は、「共有できません」とは言わない（リンクはオンのまま、読めないだけ）
    expect(blockedMessage({ reason: "comment", line: 12 })).toContain("12");
    expect(blockedMessage({ reason: "comment", line: 12 })).not.toBe(text);
    expect(errorMessage("comment")).not.toContain("undefined");
    expect(blockedMessage({ reason: "too_large" })).toMatch(/2,500/);
  });

  test("どの失敗にも、次にすることが分かる文がある", () => {
    for (const code of ["permission", "too_large", "comment", "not_allowed", "limit", "rate_limited", "not_found", "bad_path", "busy", "repo", "login", "refresh", "disabled", "network", "server"] as const) {
      expect(errorMessage(code).length).toBeGreaterThan(10);
    }
  });
});

describe("公開の操作", () => {
  const origin = () => "https://app.example/v";

  test("一覧を読み、いま開いているリポジトリのノートだけを引く（別のリポジトリの同じ名前とは混ぜない）", async () => {
    const other = note({ id: "B".repeat(22), repo: "acme/other" });
    const { fetchApi } = api({ "GET ": () => Response.json({ shares: [note(), other] }) });
    const shares = new LinkShares(client(), fetchApi, origin);
    expect(shares.forPath("Docs/Plan.md")).toBeUndefined();
    await shares.load();
    expect(shares.loaded).toBe(true);
    expect(shares.forPath("Docs/Plan.md")?.id).toBe("A".repeat(22));
    expect(shares.forPath("Docs/Other.md")).toBeUndefined();
    const elsewhere = new LinkShares(client({ githubRepo: { owner: "acme", repo: "other", branch: "main" } }), fetchApi, origin);
    await elsewhere.load();
    expect(elsewhere.forPath("Docs/Plan.md")?.id).toBe("B".repeat(22));
  });

  test("同時に何度読んでも、通信は1回", async () => {
    const { fetchApi, calls } = api({ "GET ": () => Response.json({ shares: [] }) });
    const shares = new LinkShares(client(), fetchApi, origin);
    await Promise.all([shares.load(), shares.load(), shares.load()]);
    expect(calls).toHaveLength(1);
  });

  test("読み込みに失敗したら、失敗と分かる", async () => {
    const { fetchApi } = api({ "GET ": () => new Response("x", { status: 500 }) });
    const shares = new LinkShares(client(), fetchApi, origin);
    await shares.load();
    expect(shares.loaded && shares.loadFailed).toBe(true);
  });

  test("オン: パスだけを送り、書き込みにはリポジトリを添える。結果が一覧に入る", async () => {
    const { fetchApi, calls } = api({ "POST ": () => Response.json({ share: note() }, { status: 201 }) });
    const shares = new LinkShares(client(), fetchApi, origin);
    const seen: boolean[] = [];
    shares.subscribe(() => seen.push(shares.busy.has("Docs/Plan.md")));
    const result = await shares.enable("Docs/Plan.md");
    expect(result.ok).toBe(true);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ path: "Docs/Plan.md" });
    const headers = new Headers(calls[0]!.init.headers);
    expect(headers.get("X-Rootlore-Repo")).toBe("Acme/Docs");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(shares.forPath("Docs/Plan.md")?.url).toContain("/s/");
    expect(seen).toEqual([true, false]);
  });

  test("オンにできないときは、Worker の理由がそのまま分かる", async () => {
    for (const [status, error] of [[403, "permission"], [413, "too_large"], [409, "limit"], [429, "rate_limited"], [404, "not_found"]] as const) {
      const { fetchApi } = api({ "POST ": () => Response.json({ error }, { status }) });
      const shares = new LinkShares(client(), fetchApi, origin);
      expect(await shares.enable("Docs/Plan.md")).toEqual({ ok: false, error });
      expect(shares.shares).toEqual([]);
    }
    // コメントの範囲を判断できないときは、行番号も受け取る
    const unclear = api({ "POST ": () => Response.json({ error: "comment", line: 9 }, { status: 422 }) });
    expect(await new LinkShares(client(), unclear.fetchApi, origin).enable("Docs/Plan.md")).toEqual({ ok: false, error: "comment", line: 9 });
    const unknown = api({ "POST ": () => Response.json({ error: "weird" }, { status: 500 }) });
    expect(await new LinkShares(client(), unknown.fetchApi, origin).enable("Docs/Plan.md")).toEqual({ ok: false, error: "server" });
    const down = vi.fn(async () => { throw new TypeError("offline"); });
    expect(await new LinkShares(client(), down as never, origin).enable("Docs/Plan.md")).toEqual({ ok: false, error: "network" });
  });

  test("オフ: 一覧から消える。失敗したら残る", async () => {
    const ok = api({ "GET ": () => Response.json({ shares: [note()] }), "DELETE *": () => Response.json({ off: true }) });
    const shares = new LinkShares(client(), ok.fetchApi, origin);
    await shares.load();
    expect((await shares.disable("A".repeat(22))).ok).toBe(true);
    expect(shares.forPath("Docs/Plan.md")).toBeUndefined();
    const bad = api({ "GET ": () => Response.json({ shares: [note()] }), "DELETE *": () => new Response("x", { status: 500 }) });
    const kept = new LinkShares(client(), bad.fetchApi, origin);
    await kept.load();
    expect((await kept.disable("A".repeat(22))).ok).toBe(false);
    expect(kept.forPath("Docs/Plan.md")).toBeDefined();
  });

  test("更新: 反映した内容に差し替わり、ノートが無くなっていれば一覧から消える", async () => {
    let answer: Response = Response.json({ share: note({ stale: false, sha: "b".repeat(40) }) });
    const { fetchApi } = api({ "GET ": () => Response.json({ shares: [note({ stale: true })] }), "POST *": () => answer.clone() });
    const shares = new LinkShares(client(), fetchApi, origin);
    await shares.load();
    await shares.refresh("A".repeat(22));
    expect(shares.forPath("Docs/Plan.md")).toMatchObject({ stale: false, sha: "b".repeat(40) });
    answer = Response.json({ gone: true });
    await shares.refresh("A".repeat(22));
    expect(shares.forPath("Docs/Plan.md")).toBeUndefined();
  });

  test("同期のあと: 版が違うもの・古い印のあるものだけ作り直しを頼む。続けては頼まない", async () => {
    const same = note({ id: "S".repeat(22), path: "Same.md", sha: "1".repeat(40) });
    const changed = note({ id: "C".repeat(22), path: "Changed.md", sha: "2".repeat(40) });
    const stale = note({ id: "T".repeat(22), path: "Stale.md", sha: "3".repeat(40), stale: true });
    const gone = note({ id: "G".repeat(22), path: "Gone.md", sha: "4".repeat(40) });
    const theirs = note({ id: "H".repeat(22), path: "Theirs.md", sha: "5".repeat(40), mine: false });
    const elsewhere = note({ id: "E".repeat(22), path: "Else.md", repo: "acme/other" });
    const refreshed: string[] = [];
    const { fetchApi } = api({
      "GET ": () => Response.json({ shares: [same, changed, stale, gone, theirs, elsewhere] }),
      "POST *": () => Response.json({ gone: true }),
    });
    const wrapped = vi.fn(async (base: string, path: string, init: RequestInit = {}) => {
      if (init.method === "POST") refreshed.push(path);
      return (fetchApi as any)(base, path, init);
    });
    const shares = new LinkShares(client(), wrapped as never, origin);
    await shares.load();
    const local: Record<string, string | undefined> = { "Same.md": "1".repeat(40), "Changed.md": "9".repeat(40), "Stale.md": "3".repeat(40), "Gone.md": undefined };
    const read = vi.fn(async (path: string) => local[path]);
    await shares.reconcile(read, 1_000_000);
    expect(refreshed.sort()).toEqual(["/" + "C".repeat(22) + "/refresh", "/" + "G".repeat(22) + "/refresh", "/" + "T".repeat(22) + "/refresh"].sort());
    const reads = read.mock.calls.length;
    await shares.reconcile(read, 1_000_005);
    expect(read.mock.calls.length).toBe(reads);
    await shares.reconcile(read, 1_000_000 + 21_000);
    expect(read.mock.calls.length).toBeGreaterThan(reads);
  });

  test("同期のあとの作り直しは1回に5件まで。回数制限に当たったら残りは次に回す", async () => {
    const many = Array.from({ length: 8 }, (_, i) => note({ id: String(i).repeat(22), path: "N" + i + ".md", sha: "1".repeat(40) }));
    let posts = 0;
    const { fetchApi } = api({
      "GET ": () => Response.json({ shares: many }),
      "POST *": () => {
        posts++;
        return Response.json({ share: {} });
      },
    });
    const shares = new LinkShares(client(), fetchApi as never, origin);
    await shares.load();
    await shares.reconcile(async () => "9".repeat(40), 1_000_000);
    expect(posts).toBe(5);

    let limited = 0;
    const { fetchApi: limitedApi } = api({
      "GET ": () => Response.json({ shares: many }),
      "POST *": () => {
        limited++;
        return Response.json({ error: "rate_limited" }, { status: 429 });
      },
    });
    const second = new LinkShares(client(), limitedApi as never, origin);
    await second.load();
    await second.reconcile(async () => "9".repeat(40), 1_000_000);
    expect(limited).toBe(1);
  });
});
