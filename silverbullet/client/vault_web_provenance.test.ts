import { describe, expect, it, vi } from "vitest";
import { canShowEditHistory, PANEL_ENTRIES, ProvenancePanel, viaLabel, whenLabel, whoLabel } from "./vault_web_provenance.ts";

const repo = { owner: "me", repo: "notes", branch: "main" };
const client = { bootConfig: { githubRepo: repo } } as any;

const node = (oid: string, message: string, extra: Record<string, unknown> = {}) => ({
  oid,
  committedDate: "2026-12-30T01:02:03Z",
  message,
  author: { name: "Taro", user: { login: "taro" } },
  ...extra,
});
const answer = (nodes: unknown[]) => Response.json({ data: { repository: { object: { history: { nodes } } } } });

function panelWith(fetchApi: any) {
  return new ProvenancePanel(client, fetchApi, () => "https://app.example/api/gh");
}

describe("編集履歴のパネル", () => {
  it("開く前は何も取らない。開いたときだけ、場所・ブランチ・件数を1回送る", async () => {
    const fetchApi = vi.fn(async () => answer([node("a".repeat(40), "Rootlore: メモ\n\nRootlore-Via: web\nRootlore-Actor: human")]));
    const panel = panelWith(fetchApi);
    expect(fetchApi).not.toHaveBeenCalled();
    expect(panel.state.status).toBe("closed");
    const loading = panel.open("日記/メモ.md");
    expect(panel.state).toEqual({ status: "loading", path: "日記/メモ.md" });
    await loading;
    expect(fetchApi).toHaveBeenCalledTimes(1);
    const [base, path, init, options] = fetchApi.mock.calls[0] as any[];
    expect(base).toBe("https://app.example/api/gh");
    expect(path).toBe("/graphql");
    expect(JSON.parse(init.body)).toEqual({ path: "日記/メモ.md", branch: "main", first: PANEL_ENTRIES });
    expect(options).toEqual({ redirectToLogin: false });
    expect(panel.state).toMatchObject({ status: "ready", path: "日記/メモ.md" });
    const entries = (panel.state as any).entries;
    expect(entries[0]).toMatchObject({ via: "web", actor: "human", headline: "Rootlore: メモ" });
  });

  it("もう一度押すと閉じる。閉じたあとに届いた古い応答は表示しない", async () => {
    let release!: (response: Response) => void;
    const fetchApi = vi.fn(() => new Promise<Response>((resolve) => (release = resolve)));
    const panel = panelWith(fetchApi);
    const pending = panel.toggle("a.md");
    await panel.toggle("a.md");
    expect(panel.state.status).toBe("closed");
    release(answer([node("a".repeat(40), "x")]));
    await pending;
    expect(panel.state.status).toBe("closed");
  });

  it("別のノートを開き直したら、前のノートの応答は捨てる", async () => {
    const releases: ((response: Response) => void)[] = [];
    const fetchApi = vi.fn(() => new Promise<Response>((resolve) => releases.push(resolve)));
    const panel = panelWith(fetchApi);
    const first = panel.open("a.md");
    const second = panel.open("b.md");
    releases[1]!(answer([node("b".repeat(40), "b の変更")]));
    await second;
    releases[0]!(answer([node("a".repeat(40), "a の変更")]));
    await first;
    expect(panel.state).toMatchObject({ status: "ready", path: "b.md" });
    expect((panel.state as any).entries[0].headline).toBe("b の変更");
  });

  it.each([
    [new Response("", { status: 401 }), "login"],
    [new Response("", { status: 403 }), "limit"],
    [Response.json({ errors: [{ type: "RATE_LIMITED" }] }), "limit"],
    [new Response("", { status: 502 }), "failed"],
    [Response.json({ data: { repository: { object: null } } }), "failed"],
  ])("取れなかったときは、理由を分けて出す（%#）", async (response, reason) => {
    const panel = panelWith(vi.fn(async () => response));
    await panel.open("a.md");
    expect(panel.state).toEqual({ status: "error", path: "a.md", reason });
  });

  it("通信が途切れても、パネルは失敗の表示になる", async () => {
    const panel = panelWith(vi.fn(async () => Promise.reject(new Error("offline"))));
    await panel.open("a.md");
    expect(panel.state).toMatchObject({ status: "error", reason: "failed" });
  });

  it("リポジトリに繋がっていないときは開かない", async () => {
    const fetchApi = vi.fn();
    const panel = new ProvenancePanel({ bootConfig: { githubRepo: null } } as any, fetchApi, () => "x");
    await panel.open("a.md");
    expect(panel.state.status).toBe("closed");
    expect(fetchApi).not.toHaveBeenCalled();
  });
});

describe("表示の文言", () => {
  it("経路・書き手", () => {
    expect(viaLabel("mcp")).toBe("MCP");
    expect(viaLabel("cli")).toBe("CLI");
    expect(viaLabel("web")).toBe("Web 版");
    expect(whoLabel({ commit: "a", date: "d", headline: "", actor: "human" })).toBe("人");
    expect(whoLabel({ commit: "a", date: "d", headline: "", actor: "Claude", author: "Taro" })).toBe("Claude");
    // trailer の無い古いコミットは author の名前
    expect(whoLabel({ commit: "a", date: "d", headline: "", author: "Taro" })).toBe("Taro");
    expect(whoLabel({ commit: "a", date: "d", headline: "" })).toBeUndefined();
  });

  it("日時は言語ごとの形。読めない値はそのまま", () => {
    expect(whenLabel("2026-12-30T01:02:03Z", "en")).toMatch(/2026/);
    expect(whenLabel("2026-12-30T01:02:03Z", "ja")).toMatch(/2026/);
    expect(whenLabel("not a date")).toBe("not a date");
  });

  it("履歴を見られるのは、リポジトリにあるノートだけ", () => {
    const at = (path: string, lastModified?: number) => ({ bootConfig: { githubRepo: repo }, currentPath: () => path, currentPageMeta: () => ({ lastModified }) }) as any;
    expect(canShowEditHistory(at("メモ.md", 1))).toBe(true);
    expect(canShowEditHistory(at("メモ.md", undefined))).toBe(false);
    expect(canShowEditHistory(at("Library/Std/Config.md", 1))).toBe(false);
    expect(canShowEditHistory({ ...at("メモ.md", 1), bootConfig: { githubRepo: null } })).toBe(false);
  });
});
