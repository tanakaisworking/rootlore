// 公開機能の通しの確認。Worker（Hono のアプリ）に、GitHub の偽物と R2 の偽物をつないで、
// 「オン → ログインなしで読める → 編集 → オフ → 読めない」と、共有していないものが取れないことを確かめる。
// 本物の R2・ブラウザでの確認は、手元の wrangler dev での通し（PR の本文に書く）

import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { gitBlobSha } from "./commit";
import app from "./index";
import { saveAppConfig } from "./app_config";
import type { Env } from "./env";
import { seal } from "./session";
import { FakeBucket } from "./share_fake_bucket";

if (!("timingSafeEqual" in crypto.subtle)) {
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: (a: ArrayBufferView, b: ArrayBufferView) => {
      const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      const y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      return x.length === y.length && x.every((v, i) => v === y[i]);
    },
  });
}

const secret = "x".repeat(32);
const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const hex = (n: number) => n.toString(16).padStart(40, "0");

function fakeKv(): KVNamespace {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => store.get(key) ?? null,
    put: async (key: string, value: string) => void store.set(key, value),
    delete: async (key: string) => void store.delete(key),
    list: async () => ({ keys: [], list_complete: true }),
  } as unknown as KVNamespace;
}

/** GitHub の偽物。ノート・画像・権限を持ち、このテストが使う口だけ答える */
class FakeGitHub {
  notes = new Map<string, { text: string; oid: string }>();
  blobs = new Map<string, Uint8Array>();
  /** "owner/repo" ごとの、この人の権限 */
  push: Record<string, boolean> = { "me/notes": true, "me/other": true, "team/docs": true };
  failLookups = false;
  commits: { path: string; text: string }[] = [];
  private counter = 100;

  setNote(path: string, text: string) {
    this.notes.set(path, { text, oid: hex(++this.counter) });
  }
  setImage(path: string, bytes: Uint8Array) {
    const oid = hex(++this.counter);
    this.notes.set(path, { text: "", oid });
    this.blobs.set(oid, bytes);
  }

  install() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        const url = String(input);
        const method = (init.method ?? "GET").toUpperCase();
        if (url === "https://api.github.com/user") return Response.json({ id: 42, login: "me" });
        const repoMatch = /^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)$/.exec(url);
        if (repoMatch) {
          const ok = this.push[repoMatch[1] + "/" + repoMatch[2]];
          return ok === undefined ? new Response("no", { status: 404 }) : Response.json({ permissions: { push: ok } });
        }
        const blob = /\/git\/blobs\/([0-9a-f]{40})$/.exec(url);
        if (blob) {
          const bytes = this.blobs.get(blob[1]!) ?? new TextEncoder().encode([...this.notes.values()].find((n) => n.oid === blob[1])?.text ?? "");
          return new Response(bytes, { headers: { "content-length": String(bytes.length) } });
        }
        if (url.endsWith("/graphql") && method === "POST") return this.graphql(JSON.parse(init.body as string));
        return new Response("not found", { status: 404 });
      }),
    );
  }

  private async graphql(body: { query: string; variables: Record<string, any> }): Promise<Response> {
    const v = body.variables;
    if (body.query.includes("object(expression")) {
      if (this.failLookups) return new Response("down", { status: 502 });
      const repository: Record<string, unknown> = {};
      for (const key of Object.keys(v).filter((k) => /^e\d+$/.test(k))) {
        const path = String(v[key]).slice("main:".length);
        const found = this.notes.get(path);
        const isImage = found && this.blobs.has(found.oid);
        repository["o" + key.slice(1)] = !found
          ? null
          : isImage
            ? { __typename: "Blob", oid: found.oid, byteSize: this.blobs.get(found.oid)!.length }
            : { __typename: "Blob", oid: found.oid, byteSize: found.text.length, isBinary: false, isTruncated: false, text: found.text };
      }
      return Response.json({ data: { repository } });
    }
    if (body.query.includes("createCommitOnBranch")) {
      for (const add of v.input.fileChanges.additions as { path: string; contents: string }[]) {
        const text = new TextDecoder().decode(Uint8Array.from(atob(add.contents), (c) => c.charCodeAt(0)));
        this.notes.set(add.path, { text, oid: await gitBlobSha(add.contents) });
        this.commits.push({ path: add.path, text });
      }
      return Response.json({ data: { createCommitOnBranch: { commit: { oid: hex(9) } } } });
    }
    // 保存の前の「いまの版」の確認
    const target: Record<string, unknown> = { oid: hex(9) };
    Object.keys(v).filter((k) => /^p\d+$/.test(k)).forEach((k) => {
      const found = this.notes.get(String(v[k]));
      target["f" + k.slice(1)] = found ? { oid: found.oid, type: "blob" } : null;
    });
    return Response.json({ data: { repository: { ref: { target } } } });
  }
}

let bucket: FakeBucket;
let gh: FakeGitHub;
let env: Env;
let pending: Promise<unknown>[];
let viewAllowed: boolean;

const ctx = () => ({ waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} }) as unknown as ExecutionContext;
const flush = async () => {
  while (pending.length) await pending.shift();
};

async function cookie(login = "me", repo = { owner: "me", repo: "notes", branch: "main" }, userId: string | undefined = "42") {
  const session = {
    login,
    ...(userId ? { userId } : {}),
    repo,
    accessToken: "token",
    accessTokenExpiresAt: Date.now() + 3_600_000,
    refreshToken: "refresh",
    refreshTokenExpiresAt: Date.now() + 86_400_000,
  };
  return "vw_session=" + (await seal(session, secret));
}

const URL_BASE = "https://app.example";

async function call(path: string, init: RequestInit & { cookie?: string; repo?: string | null } = {}) {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("Cookie", init.cookie);
  if (init.repo !== null && init.method && init.method !== "GET") headers.set("X-Rootlore-Repo", init.repo ?? "me/notes");
  if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  return app.request(URL_BASE + path, { ...init, headers }, env, ctx());
}

const enable = async (path: string, who: { cookie?: string; repo?: string | null } = {}) =>
  call("/v/api/share", { method: "POST", body: JSON.stringify({ path }), cookie: who.cookie ?? (await cookie()), ...(who.repo !== undefined ? { repo: who.repo } : {}) });

type Entry = { id: string; url: string; path: string; stale: boolean; mine: boolean; skipped: Record<string, number>; title: string };
const share = async (res: Response) => ((await res.json()) as { share: Entry }).share;
const idOf = (entry: Entry) => new URL(entry.url).pathname.split("/")[2]!;

beforeEach(async () => {
  bucket = new FakeBucket();
  gh = new FakeGitHub();
  gh.install();
  pending = [];
  viewAllowed = true;
  const kv = fakeKv();
  await saveAppConfig(kv, secret, { id: 1, slug: "rootlore-me", clientId: "cid", clientSecret: "csecret", htmlUrl: "https://github.com/apps/rootlore-me" });
  env = {
    ASSETS: { fetch: async () => new Response("<html>app shell</html>") } as unknown as Fetcher,
    APP_KV: kv,
    SHARES: bucket as unknown as R2Bucket,
    SHARE_ENABLED: "true",
    SHARE_VIEW_LIMIT: { limit: async () => ({ success: viewAllowed }) } as unknown as RateLimit,
    SHARE_WRITE_LIMIT: { limit: async () => ({ success: true }) } as unknown as RateLimit,
    ALLOWED_LOGINS: "me,friend,admin",
    ADMIN_LOGINS: "admin",
    SESSION_SECRET: secret,
  } as Env;
  gh.setNote("Docs/Plan.md", "---\nowner: secret-person\n---\n# Launch plan\n\nShip it. [docs](https://example.com/d) %%private aside%%\n\n![chart](chart.png)\n\n[[Private/Salary|see the plan]]");
  gh.setImage("Docs/chart.png", PNG);
  gh.setImage("Docs/other.png", PNG);
  gh.setNote("Private/Salary.md", "# Salary\n\n12345");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

test("公開機能が無効なら、/s は何も返さず、画面の設定にも出ない", async () => {
  env.SHARE_ENABLED = "false";
  const page = await call("/s/" + "A".repeat(22));
  expect(page.status).toBe(404);
  expect((await call("/v/api/share", { cookie: await cookie() })).status).toBe(200);
  expect(((await (await call("/v/api/share", { cookie: await cookie() })).json()) as { enabled: boolean }).enabled).toBe(false);
  expect((await enable("Docs/Plan.md")).status).toBe(404);
  const config = (await (await call("/v/.config", { cookie: await cookie() })).json()) as { shareEnabled: boolean };
  expect(config.shareEnabled).toBe(false);
  env.SHARE_ENABLED = "true";
  expect(((await (await call("/v/.config", { cookie: await cookie() })).json()) as { shareEnabled: boolean }).shareEnabled).toBe(true);
});

test("オン → ログインなしで読める → 編集 → オフ → 読めない", async () => {
  // オン
  const created = await enable("Docs/Plan.md");
  expect(created.status).toBe(201);
  const entry = await share(created);
  const id = idOf(entry);
  expect(entry.url).toBe(URL_BASE + "/s/" + id);
  expect(entry.url).not.toMatch(/Plan|Docs|notes|me\b/);

  // ログインなし（Cookie なし）で読める。共有していない内容は出ない
  const page = await call("/s/" + id);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("Launch plan");
  expect(html).toContain("Ship it.");
  expect(html).toContain('href="https://example.com/d"');
  expect(html).not.toMatch(/secret-person|private aside|Salary|12345/);
  expect(html).toContain('<meta name="robots" content="noindex, nofollow, noarchive">');
  expect(page.headers.get("X-Robots-Tag")).toBe("noindex, nofollow, noarchive");
  expect(page.headers.get("Cache-Control")).toBe("no-store");
  expect(page.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(page.headers.get("Set-Cookie")).toBeNull();
  const csp = page.headers.get("Content-Security-Policy")!;
  expect(csp).toMatch(/(^|; )sandbox($|;)/);
  expect(csp).not.toContain("allow-same-origin");
  expect(csp).not.toContain("script-src");
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("form-action 'none'");

  // 画像
  const src = /src="(\/s\/[^"]+)"/.exec(html)![1]!;
  expect(src.startsWith("/s/" + id + "/a/")).toBe(true);
  const image = await call(src);
  expect(image.status).toBe(200);
  expect(image.headers.get("Content-Type")).toBe("image/png");
  expect(image.headers.get("Cache-Control")).toBe("no-store");
  expect(new Uint8Array(await image.arrayBuffer())).toEqual(PNG);

  // 共有していないノートの画像・存在しない ID・ほかの形の道は取れない
  expect((await call("/s/" + id + "/a/" + "B".repeat(16))).status).toBe(404);
  expect((await call("/s/" + id + "/a/other.png")).status).toBe(404);
  expect((await call("/s/" + id + "/x")).status).toBe(404);
  expect((await call("/s/" + "C".repeat(22))).status).toBe(404);
  expect((await call("/s/")).status).toBe(404);
  expect((await call("/s")).status).toBe(404);

  // 編集（画面の保存と同じ口）→ 公開ページも新しくなる
  const saved = await call("/v/api/gh/commit", {
    method: "POST",
    cookie: await cookie(),
    body: JSON.stringify({ files: [{ path: "Docs/Plan.md", content: b64("# Launch plan v2\n\nChanged text.\n\n![chart](chart.png)"), baseSha: gh.notes.get("Docs/Plan.md")!.oid }] }),
  });
  expect(saved.status).toBe(200);
  await flush();
  const updated = await (await call("/s/" + id)).text();
  expect(updated).toContain("Launch plan v2");
  expect(updated).toContain("Changed text.");
  expect(updated).not.toContain("Ship it.");
  // 同じ画像は取り直さず、そのまま使う
  expect(new Set(bucket.keys("s/" + id + "/a/")).size).toBe(1);
  expect((await call(/src="(\/s\/[^"]+)"/.exec(updated)![1]!)).status).toBe(200);

  // オフ → 読めない（本文も画像も）。キャッシュされない
  const off = await call("/v/api/share/" + id, { method: "DELETE", cookie: await cookie() });
  expect(off.status).toBe(200);
  const gone = await call("/s/" + id);
  expect(gone.status).toBe(404);
  expect(gone.headers.get("Cache-Control")).toBe("no-store");
  expect((await call(src)).status).toBe(404);
  expect(bucket.dump()).not.toMatch(/Launch plan|Changed text|Docs\/Plan/);

  // オフとまったく同じ見え方（もともと無いリンクと見分けがつかない）
  const never = await call("/s/" + "D".repeat(22));
  expect(await gone.text()).toBe(await never.text());

  // もう一度オンにすると、新しい ID。前のリンクは読めないまま
  const again = await share(await enable("Docs/Plan.md"));
  expect(idOf(again)).not.toBe(id);
  expect((await call("/s/" + id)).status).toBe(404);
  expect((await call("/s/" + idOf(again))).status).toBe(200);
});

test("同じノートをもう一度オンにしても、リンクは同じ", async () => {
  const first = await share(await enable("Docs/Plan.md"));
  const second = await enable("Docs/Plan.md");
  expect(second.status).toBe(200);
  expect(idOf(await share(second))).toBe(idOf(first));
});

test("見つからない・公開できないパス・大きすぎるノートは断る", async () => {
  expect((await enable("Nope.md")).status).toBe(404);
  expect((await enable("Docs/chart.png")).status).toBe(400);
  expect((await enable(".hidden/a.md")).status).toBe(400);
  expect((await enable("Library/a.md")).status).toBe(400);
  gh.setNote("Big.md", "x".repeat(1024 * 1024 + 1));
  expect((await enable("Big.md")).status).toBe(413);
  expect(bucket.keys("s/")).toEqual([]);
});

test("画像は数・大きさに上限がある。入れられなかった数が分かる", async () => {
  const many = Array.from({ length: 23 }, (_, i) => "![a](img" + i + ".png)").join("\n\n");
  gh.setNote("Many.md", "# Many\n\n" + many);
  for (let i = 0; i < 23; i++) gh.setImage("img" + i + ".png", PNG);
  const entry = await share(await enable("Many.md"));
  expect(entry.skipped.too_many).toBe(3);
  expect(bucket.keys("s/" + idOf(entry) + "/a/")).toHaveLength(20);

  gh.setNote("Mixed.md", "![big](big.png) ![missing](missing.png) ![fake](fake.png) ![ok](ok.png) ![x](https://tracker.example/p.png)");
  gh.setImage("big.png", new Uint8Array(5 * 1024 * 1024 + 1));
  gh.setImage("fake.png", new TextEncoder().encode("<html>not an image</html>"));
  gh.setImage("ok.png", PNG);
  const mixed = await share(await enable("Mixed.md"));
  expect(mixed.skipped).toMatchObject({ too_large: 1, not_found: 1, unsupported: 1 });
  expect(bucket.keys("s/" + idOf(mixed) + "/a/")).toHaveLength(1);
  const page = await (await call("/s/" + idOf(mixed))).text();
  expect(page).not.toContain("tracker.example");
  expect(page.match(/<img /g)).toHaveLength(1);
});

test("1人の公開数に上限がある", async () => {
  for (let i = 0; i < 50; i++) gh.setNote("N" + i + ".md", "# " + i);
  for (let i = 0; i < 50; i++) expect((await enable("N" + i + ".md")).status).toBe(201);
  const over = await enable("Docs/Plan.md");
  expect(over.status).toBe(409);
  expect(await over.json()).toMatchObject({ error: "limit", limit: 50 });
});

test("書き込み権限のない人はオンにできない", async () => {
  gh.push["me/notes"] = false;
  const res = await enable("Docs/Plan.md");
  expect(res.status).toBe(403);
  expect(((await res.json()) as { error: string }).error).toBe("permission");
  expect(bucket.keys("s/")).toEqual([]);
});

test("操作の守り: ログイン・リポジトリの確認・別サイトからの送信", async () => {
  const noLogin = await call("/v/api/share", { method: "POST", body: JSON.stringify({ path: "Docs/Plan.md" }), repo: "me/notes" });
  expect(noLogin.status).toBe(401);
  expect((await enable("Docs/Plan.md", { repo: null })).status).toBe(400);
  expect((await enable("Docs/Plan.md", { repo: "me/other" })).status).toBe(412);
  const foreign = await call("/v/api/share", {
    method: "POST",
    body: JSON.stringify({ path: "Docs/Plan.md" }),
    cookie: await cookie(),
    headers: { Origin: "https://evil.example" },
  });
  expect(foreign.status).toBe(403);
  const form = await call("/v/api/share", { method: "POST", body: "path=Docs/Plan.md", cookie: await cookie(), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  expect(form.status).toBe(415);
  expect(bucket.keys("s/")).toEqual([]);
  // 一覧は GET で、ログインしていなければ見せない
  expect((await call("/v/api/share")).status).toBe(401);
});

test("止められる人: 作った本人は連携を外したあとでも、同じリポジトリの書き込み権限のある人も。それ以外は止められない", async () => {
  const entry = await share(await enable("Docs/Plan.md"));
  const id = idOf(entry);
  // 別のリポジトリを開いている作った本人（連携を外した・切り替えたあと）は止められる。一覧にも出る
  const elsewhere = await cookie("me", { owner: "me", repo: "other", branch: "main" });
  const list = (await (await call("/v/api/share", { cookie: elsewhere })).json()) as { shares: Entry[] };
  expect(list.shares.map((s) => s.id)).toEqual([id]);
  expect(list.shares[0]!.mine).toBe(true);

  // 同じリポジトリの別の人（書き込み権限あり）には、公開中と分かり、止められる
  gh.push["me/notes"] = true;
  const friend = await cookie("friend", { owner: "me", repo: "notes", branch: "main" }, "77");
  const seen = (await (await call("/v/api/share", { cookie: friend })).json()) as { shares: Entry[] };
  expect(seen.shares.map((s) => s.id)).toEqual([id]);
  expect(seen.shares[0]!.mine).toBe(false);

  // 書き込み権限の無い別の人には、見えず、止められない
  gh.push["me/notes"] = false;
  const reader = await cookie("friend", { owner: "me", repo: "notes", branch: "main" }, "77");
  expect(((await (await call("/v/api/share", { cookie: reader })).json()) as { shares: Entry[] }).shares).toEqual([]);
  expect((await call("/v/api/share/" + id, { method: "DELETE", cookie: reader })).status).toBe(404);
  expect((await call("/s/" + id)).status).toBe(200);

  // 別のリポジトリを開いているだけの別の人も止められない
  const stranger = await cookie("friend", { owner: "team", repo: "docs", branch: "main" }, "88");
  expect((await call("/v/api/share/" + id, { method: "DELETE", cookie: stranger, repo: "team/docs" })).status).toBe(404);
  expect((await call("/s/" + id)).status).toBe(200);

  gh.push["me/notes"] = true;
  expect((await call("/v/api/share/" + id, { method: "DELETE", cookie: friend })).status).toBe(200);
  expect((await call("/s/" + id)).status).toBe(404);
});

test("同じ名前のノートが別のリポジトリにあっても、公開は混ざらない", async () => {
  const mine = await share(await enable("Docs/Plan.md"));
  gh.push["me/other"] = true;
  const other = await cookie("me", { owner: "me", repo: "other", branch: "main" });
  const second = await share(await enable("Docs/Plan.md", { cookie: other, repo: "me/other" }));
  expect(idOf(second)).not.toBe(idOf(mine));
  // 片方を止めても、もう片方は読める
  await call("/v/api/share/" + idOf(mine), { method: "DELETE", cookie: await cookie() });
  expect((await call("/s/" + idOf(mine))).status).toBe(404);
  expect((await call("/s/" + idOf(second))).status).toBe(200);
});

test("写しの更新に失敗しても保存は成功し、古い印が付く。次の保存で直る", async () => {
  const entry = await share(await enable("Docs/Plan.md"));
  const id = idOf(entry);
  gh.failLookups = true;
  const saved = await call("/v/api/gh/commit", {
    method: "POST",
    cookie: await cookie(),
    body: JSON.stringify({ files: [{ path: "Docs/Plan.md", content: b64("# Edited\n\n![chart](chart.png)"), baseSha: gh.notes.get("Docs/Plan.md")!.oid }] }),
  });
  expect(saved.status).toBe(200);
  await flush();
  const stale = (await (await call("/v/api/share", { cookie: await cookie() })).json()) as { shares: Entry[] };
  expect(stale.shares[0]!.stale).toBe(true);
  // 公開側は前の内容のまま（壊れていない）
  expect(await (await call("/s/" + id)).text()).toContain("Launch plan");

  gh.failLookups = false;
  const again = await call("/v/api/gh/commit", {
    method: "POST",
    cookie: await cookie(),
    body: JSON.stringify({ files: [{ path: "Docs/Plan.md", content: b64("# Edited again\n\n![chart](chart.png)"), baseSha: gh.notes.get("Docs/Plan.md")!.oid }] }),
  });
  expect(again.status).toBe(200);
  await flush();
  expect(await (await call("/s/" + id)).text()).toContain("Edited again");
  expect(((await (await call("/v/api/share", { cookie: await cookie() })).json()) as { shares: Entry[] }).shares[0]!.stale).toBe(false);
});

test("更新ボタン（refresh）: GitHub 側で変わっていれば反映し、ノートが無くなっていれば公開をやめる", async () => {
  const entry = await share(await enable("Docs/Plan.md"));
  const id = idOf(entry);
  gh.setNote("Docs/Plan.md", "# Changed on GitHub\n\n![chart](chart.png)");
  const refreshed = await call("/v/api/share/" + id + "/refresh", { method: "POST", cookie: await cookie() });
  expect(refreshed.status).toBe(200);
  expect(await (await call("/s/" + id)).text()).toContain("Changed on GitHub");
  // 変わっていなければ何もしない
  const writes = bucket.puts.length;
  await call("/v/api/share/" + id + "/refresh", { method: "POST", cookie: await cookie() });
  expect(bucket.puts.length).toBe(writes);
  gh.notes.delete("Docs/Plan.md");
  const gone = await call("/v/api/share/" + id + "/refresh", { method: "POST", cookie: await cookie() });
  expect(await gone.json()).toEqual({ gone: true });
  expect((await call("/s/" + id)).status).toBe(404);
});

test("閲覧の回数を超えたら 429。それでも安全の決まりは付く", async () => {
  const entry = await share(await enable("Docs/Plan.md"));
  viewAllowed = false;
  const res = await call("/s/" + idOf(entry));
  expect(res.status).toBe(429);
  expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
  expect(res.headers.get("Cache-Control")).toBe("no-store");
});

test("公開ページにはログインの Cookie があっても何も返らない（Cookie を読まない）", async () => {
  const entry = await share(await enable("Docs/Plan.md"));
  const withCookie = await call("/s/" + idOf(entry), { cookie: await cookie() });
  const without = await call("/s/" + idOf(entry));
  expect(await withCookie.text()).toBe(await without.text());
  expect(withCookie.headers.get("Set-Cookie")).toBeNull();
});

test("運営が、貼ったリンクの公開を止められる。管理者以外は入れない", async () => {
  const entry = await share(await enable("Docs/Plan.md"));
  const admin = await cookie("admin", { owner: "me", repo: "notes", branch: "main" }, "1");
  const form = (link: string) => ({ method: "POST", cookie: admin, repo: null as null, body: new URLSearchParams({ link }).toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
  expect((await call("/v/admin/share", { cookie: await cookie() })).status).toBe(404);
  expect((await call("/s/" + idOf(entry))).status).toBe(200);
  const page = await call("/v/admin/share", { cookie: admin });
  expect(page.status).toBe(200);
  const done = await call("/v/admin/share", form(entry.url));
  expect(done.status).toBe(200);
  expect(await done.text()).toContain("Sharing stopped.");
  expect((await call("/s/" + idOf(entry))).status).toBe(404);
  expect((await call("/v/admin/share", form("not a link"))).status).toBe(400);
});

