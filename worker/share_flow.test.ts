// 公開機能の通しの確認。Worker（Hono のアプリ）に、GitHub の偽物と R2 の偽物をつないで、
// 「オン → ログインなしで読める → 編集 → オフ → 読めない」と、共有していないものが取れないことを確かめる。
// 本物の R2・ブラウザでの確認は、手元の wrangler dev での通し（PR の本文に書く）

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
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
// 1x1 の PNG（付加情報なし）
const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
/** PNG に文字の chunk（撮影場所のつもり）を足したもの。CRC は見ない写しの確認用なので、長さだけ合わせる */
const pngWithText = (text: string) => {
  const data = new TextEncoder().encode("Comment\0" + text);
  const chunk = new Uint8Array(12 + data.length);
  new DataView(chunk.buffer).setUint32(0, data.length);
  chunk.set(new TextEncoder().encode("tEXt"), 4);
  chunk.set(data, 8);
  const at = 8 + 25; // IHDR のあと
  return Uint8Array.from([...PNG.subarray(0, at), ...chunk, ...PNG.subarray(at)]);
};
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
  /** ノートを読んだ直後（返事を返す前）に、1回だけ呼ぶ。読んでいるあいだに保存が入る場合を作る */
  afterRead?: () => Promise<void>;
  commits: { path: string; text: string }[] = [];
  /** 届いた GraphQL の query（公開の処理が、履歴・来歴を読まないことの確認に使う） */
  queries: string[] = [];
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
    this.queries.push(body.query);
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
      const hook = this.afterRead;
      this.afterRead = undefined;
      if (hook) await hook();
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
    const errors: unknown[] = [];
    Object.keys(v).filter((k) => /^p\d+$/.test(k)).forEach((k) => {
      const found = this.notes.get(String(v[k]));
      target["f" + k.slice(1)] = found ? { oid: found.oid, type: "blob" } : null;
      // GitHub は、無いファイルには「無い」のエラーを付ける（取れなかったのとは見分ける）
      if (!found) errors.push({ type: "NOT_FOUND", path: ["repository", "ref", "target", "f" + k.slice(1)], message: "no such file" });
    });
    return Response.json({ data: { repository: { ref: { target } } }, ...(errors.length ? { errors } : {}) });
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
    SHARE_LOGINS: "*",
    SHARE_VIEW_LIMIT: { limit: async () => ({ success: viewAllowed }) } as unknown as RateLimit,
    SHARE_WRITE_LIMIT: { limit: async () => ({ success: true }) } as unknown as RateLimit,
    ALLOWED_LOGINS: "me,friend,admin",
    ADMIN_LOGINS: "admin",
    SESSION_SECRET: secret,
  } as Env;
  gh.setNote("Docs/Plan.md", "---\nowner: secret-person\n---\n# Launch plan\n\nShip it. [docs](https://example.com/d)\n\n![chart](chart.png)\n\n[[Private/Salary|see the plan]]");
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

test("来歴（Rootlore-Via・Actor・Model）つきのコミットで保存しても、公開ページにも公開の写しにも出ない。公開の処理は履歴を読まない", async () => {
  const entry = await share(await enable("Docs/Plan.md"));
  const id = idOf(entry);
  const saved = await call("/v/api/gh/commit", {
    method: "POST",
    cookie: await cookie(),
    body: JSON.stringify({
      files: [{ path: "Docs/Plan.md", content: b64("# Launch plan v2\n\nChanged text."), baseSha: gh.notes.get("Docs/Plan.md")!.oid }],
      provenance: { via: "cli", actor: "SecretBot", model: "secret-model-9" },
    }),
  });
  expect(saved.status).toBe(200);
  await flush();
  const page = await call("/s/" + id);
  const html = await page.text();
  expect(html).toContain("Launch plan v2");
  const everything = html + bucket.dump();
  expect(everything).not.toMatch(/Rootlore-(Via|Actor|Model)|SecretBot|secret-model-9/);
  expect(gh.queries.some((query) => query.includes("history("))).toBe(false);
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
  gh.setNote("Big.md", "x".repeat(128 * 1024 + 1));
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

const saveNote = async (path: string, text: string, baseSha: string | null) =>
  call("/v/api/gh/commit", { method: "POST", cookie: await cookie(), body: JSON.stringify({ files: [{ path, content: b64(text), baseSha }] }) });

test("外で消えた公開ノートと同じ場所に新しく作ると、前のリンクに出さず、公開を止める", async () => {
  const id = idOf(await share(await enable("Docs/Plan.md")));
  gh.notes.delete("Docs/Plan.md");
  const saved = await saveNote("Docs/Plan.md", "# New note\n\nNEVER-SHARED", null);
  expect(saved.status).toBe(200);
  await flush();
  const page = await call("/s/" + id);
  expect(page.status).toBe(404);
  expect(await page.text()).not.toContain("NEVER-SHARED");
  expect(bucket.dump()).not.toContain("NEVER-SHARED");
  expect(((await (await call("/v/api/share", { cookie: await cookie() })).json()) as { shares: Entry[] }).shares).toEqual([]);
});

// 前の公開を止める処理は、コミットを送る前に済ませる。保存の返事のあとの1回だけだと、止める書き込みが1回失敗したり遅れたりしただけで、
// 次の照合が、新しい本文を前のリンクに出してしまう
const failMetaWrites = (times: number) => {
  let left = times;
  bucket.beforePut = async (key) => {
    if (key.endsWith("meta.json") && left-- > 0) throw new Error("R2 down");
  };
};
const reportsOf = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => String(c[0])).filter((line) => line.includes("share-error"));

test.each([0, 1, 2])("新しく作る保存: 前の公開を止める書き込みが %i 回失敗しても、保存の返事の時点で前のリンクは読めず、そのあとの照合でも出ない", async (failures) => {
  const id = idOf(await share(await enable("Docs/Plan.md")));
  gh.notes.delete("Docs/Plan.md");
  failMetaWrites(failures);
  const saved = await saveNote("Docs/Plan.md", "# New note\n\nNEVER-SHARED", null);
  expect(saved.status).toBe(200);
  // 返事のあとの処理（flush）を待たない。もう止まっている
  expect((await call("/s/" + id)).status).toBe(404);
  await flush();
  // 画面の照合
  expect((await call("/v/api/share/" + id + "/refresh", { method: "POST", cookie: await cookie() })).status).toBe(404);
  const page = await call("/s/" + id);
  expect(page.status).toBe(404);
  expect(await page.text()).not.toContain("NEVER-SHARED");
  expect(bucket.dump()).not.toContain("NEVER-SHARED");
});

test("新しく作る保存: 止める書き込みが3回とも失敗しても、保存は成功し、失敗を記録し（ID・ノート名なし）、保存のあとの処理がもう一度止める", async () => {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  const id = idOf(await share(await enable("Docs/Plan.md")));
  gh.notes.delete("Docs/Plan.md");
  failMetaWrites(3);
  const saved = await saveNote("Docs/Plan.md", "# New note\n\nNEVER-SHARED", null);
  expect(saved.status).toBe(200);
  expect(gh.commits.map((c) => c.path)).toContain("Docs/Plan.md");
  await flush();
  const lines = reportsOf(spy);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('"where":"stop"');
  expect(lines[0]).not.toContain(id);
  expect(lines[0]).not.toContain("Plan");
  expect((await call("/s/" + id)).status).toBe(404);
  expect(bucket.dump()).not.toContain("NEVER-SHARED");
  spy.mockRestore();
});

test("新しく作る保存: 公開用の置き場がずっと止まっていても、ノートの保存は断らない（この限界は docs に書いた）", async () => {
  const spy = vi.spyOn(console, "error").mockImplementation(() => {});
  await share(await enable("Docs/Plan.md"));
  gh.notes.delete("Docs/Plan.md");
  failMetaWrites(1000);
  const saved = await saveNote("Docs/Plan.md", "# New note\n\nbody", null);
  expect(saved.status).toBe(200);
  expect(gh.notes.get("Docs/Plan.md")?.text).toContain("body");
  await flush();
  expect(reportsOf(spy).length).toBeGreaterThan(0);
  spy.mockRestore();
});

test("今あるノートの編集では、公開を止めない（止める処理も呼ばない）", async () => {
  const id = idOf(await share(await enable("Docs/Plan.md")));
  const turnedOff = vi.fn();
  const realPut = bucket.put.bind(bucket);
  bucket.put = async (key: string, value: any, options?: any) => {
    if (key.endsWith("meta.json") && typeof value === "string" && value.includes('"state":"off"')) turnedOff();
    return realPut(key, value, options);
  };
  const saved = await saveNote("Docs/Plan.md", "# Edited\n\nEDITED-BODY", gh.notes.get("Docs/Plan.md")!.oid);
  expect(saved.status).toBe(200);
  expect((await call("/s/" + id)).status).toBe(200);
  await flush();
  expect(turnedOff).not.toHaveBeenCalled();
  expect(await (await call("/s/" + id)).text()).toContain("EDITED-BODY");
});

test("共有の機能がオフのときは、保存で R2 に何もしない", async () => {
  env.SHARE_ENABLED = "false";
  const touched = ["get", "head", "put", "list", "delete"].map((name) => vi.spyOn(bucket, name as "get"));
  const saved = await saveNote("Docs/New.md", "# New\n\nbody", null);
  expect(saved.status).toBe(200);
  await flush();
  for (const spy of touched) expect(spy).not.toHaveBeenCalled();
});

test("照合の最中に保存があっても、古い本文に戻らない", async () => {
  const entry = await share(await enable("Docs/Plan.md"));
  const id = idOf(entry);
  gh.setNote("Docs/Plan.md", "# v2\n\nsecond");
  // 照合が v2 を読んだあと、保存（v3）が入る
  gh.afterRead = async () => {
    await new Promise((resolve) => setTimeout(resolve, 3));
    const saved = await saveNote("Docs/Plan.md", "# v3\n\nthird", gh.notes.get("Docs/Plan.md")!.oid);
    expect(saved.status).toBe(200);
    await flush();
  };
  const refreshed = await call("/v/api/share/" + id + "/refresh", { method: "POST", cookie: await cookie() });
  // 公開は生きているので、「無くなった」とは返さず、今の内容を返す
  expect(await refreshed.json()).toMatchObject({ share: { path: "Docs/Plan.md" } });
  await flush();
  const html = await (await call("/s/" + id)).text();
  expect(html).toContain("third");
  expect(html).not.toContain("second");
});

test("オンの処理の最中に保存があっても、消した文は公開されない", async () => {
  gh.setNote("Docs/Draft.md", "# Draft\n\nREMOVED-LATER");
  gh.afterRead = async () => {
    const saved = await saveNote("Docs/Draft.md", "# Draft\n\nclean", gh.notes.get("Docs/Draft.md")!.oid);
    expect(saved.status).toBe(200);
    await flush();
  };
  const created = await enable("Docs/Draft.md");
  expect(created.status).toBe(201);
  await flush();
  const html = await (await call("/s/" + idOf(await share(created)))).text();
  expect(html).toContain("clean");
  expect(html).not.toContain("REMOVED-LATER");
});

test("オンの処理の最中にノートが消えたら、公開しない", async () => {
  gh.setNote("Docs/Gone.md", "# Gone\n\nbody");
  gh.afterRead = async () => {
    gh.notes.delete("Docs/Gone.md");
  };
  const created = await enable("Docs/Gone.md");
  expect(created.status).toBe(404);
  expect(bucket.keys("s/").filter((k) => k.endsWith("page.html"))).toEqual([]);
});

test("公開する画像の写しから、撮影場所などの付加情報を取り除く。AVIF は公開しない", async () => {
  gh.setNote("Photos.md", "# Photos\n\n![a](a.png) ![b](b.avif)");
  gh.setImage("a.png", pngWithText("GPS-SECRET 35.0,139.0"));
  gh.setImage("b.avif", new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0, 0x61, 0x76, 0x69, 0x66, 0x6d, 0x69, 0x66, 0x31]));
  const entry = await share(await enable("Photos.md"));
  expect(entry.skipped).toEqual({ avif: 1, unavailable: 1 });
  const html = await (await call("/s/" + idOf(entry))).text();
  const src = /src="(\/s\/[^"]+)"/.exec(html)![1]!;
  const bytes = new Uint8Array(await (await call(src)).arrayBuffer());
  expect(bytes).toEqual(PNG);
  expect(new TextDecoder("latin1").decode(bytes)).not.toContain("SECRET");
  expect(bucket.dump()).not.toContain("GPS-SECRET");
  expect(bucket.keys("s/" + idOf(entry) + "/a/")).toHaveLength(1);
  expect(html.match(/<img /g)).toHaveLength(1);
});

test("オフの削除が途中で失敗しても、リンクは読めない。もう一度オフにすると、写しの削除をやり直す", async () => {
  const entry = await share(await enable("Docs/Plan.md"));
  const id = idOf(entry);
  const real = bucket.delete.bind(bucket);
  let fail = true;
  bucket.delete = async (keys) => {
    if (fail && Array.isArray(keys)) throw new Error("R2 down");
    return real(keys);
  };
  const first = await call("/v/api/share/" + id, { method: "DELETE", cookie: await cookie() });
  expect(first.status).toBe(500);
  expect((await call("/s/" + id)).status).toBe(404);
  expect(bucket.dump()).toContain("Launch plan");
  fail = false;
  const again = await call("/v/api/share/" + id, { method: "DELETE", cookie: await cookie() });
  expect(again.status).toBe(200);
  expect(bucket.dump()).not.toMatch(/Launch plan|Docs\/Plan/);
  expect(bucket.noteIndexes()).toEqual([]);
  expect(bucket.keys("u/")).toEqual([]);
});

test("付加情報を取り除く前に作った写しは、使い回さず、保存のときに整え直す", async () => {
  gh.setNote("Photos.md", "# Photos\n\n![a](a.png)");
  gh.setImage("a.png", pngWithText("GPS-SECRET"));
  const entry = await share(await enable("Photos.md"));
  const id = idOf(entry);
  // 取り除く前の写し（印が無く、付加情報が残っている）に戻す
  const metaKey = "s/" + id + "/meta.json";
  const meta = JSON.parse(await (await bucket.get(metaKey) as any).text());
  const assetId = Object.keys(meta.assets)[0]!;
  delete meta.assets[assetId].clean;
  await bucket.put(metaKey, JSON.stringify(meta));
  await bucket.put("s/" + id + "/a/" + assetId, pngWithText("GPS-SECRET"));
  expect(bucket.dump()).toContain("GPS-SECRET");
  const saved = await saveNote("Photos.md", "# Photos\n\n![a](a.png)\n\nedited", gh.notes.get("Photos.md")!.oid);
  expect(saved.status).toBe(200);
  await flush();
  expect(bucket.dump()).not.toContain("GPS-SECRET");
  const html = await (await call("/s/" + id)).text();
  expect(html).toContain("edited");
  expect((await call(/src="(\/s\/[^"]+)"/.exec(html)![1]!)).status).toBe(200);
});


const saveText = async (path: string, text: string) => {
  const res = await call("/v/api/gh/commit", { method: "POST", cookie: await cookie(), body: JSON.stringify({ files: [{ path, content: b64(text), baseSha: gh.notes.get(path)?.oid ?? null }] }) });
  expect(res.status).toBe(200);
  await flush();
};
const listShares = async () => ((await (await call("/v/api/share", { cookie: await cookie() })).json()) as { shares: (Entry & { blocked: { reason: string; line?: number } | null })[] }).shares;

test("公開中のノートに、コメントの印が入った。公開ページは読めなくなり、直して保存すれば同じリンクでまた読める", async () => {
  const entry = await share(await enable("Docs/Plan.md"));
  const id = idOf(entry);
  const html = await (await call("/s/" + id)).text();
  const src = /src="(\/s\/[^"]+)"/.exec(html)![1]!;
  expect(html).toContain("Ship it.");

  // 前の本文を隠すつもりで、コメントで囲んだ（印があるので、公開を断る）
  await saveText("Docs/Plan.md", "# Launch plan\n\nSHOWN_LINE\n\n%%\nShip it.\n\nSECOND_PARAGRAPH\n%%\n\n![chart](chart.png)");
  const hidden = await call("/s/" + id);
  expect(hidden.status).toBe(404);
  expect(hidden.headers.get("Cache-Control")).toBe("no-store");
  expect((await call(src)).status).toBe(404);
  // 前の本文も、画像の写しも、サーバーに残らない
  expect(bucket.dump()).not.toMatch(/Ship it|SHOWN_LINE|SECOND_PARAGRAPH/);
  expect(bucket.keys("s/" + id + "/").filter((k) => k.includes("/a/"))).toEqual([]);
  // 持ち主の画面には、理由と行番号が出る（古い印ではない）
  const [blocked] = await listShares();
  expect(blocked!.id).toBe(id);
  expect(blocked!.blocked).toEqual({ reason: "comment", line: 5 });
  expect(blocked!.stale).toBe(false);
  // 開いたときの照合（更新）でも、同じ状態のまま。GitHub を読み直すだけで、公開は戻らない
  const refreshed = await call("/v/api/share/" + id + "/refresh", { method: "POST", cookie: await cookie() });
  expect(refreshed.status).toBe(200);
  expect(((await refreshed.json()) as { share: { blocked: unknown } }).share.blocked).toEqual({ reason: "comment", line: 5 });
  expect((await call("/s/" + id)).status).toBe(404);

  // 直して保存すると、同じリンクでまた読める（画像も）
  await saveText("Docs/Plan.md", "# Launch plan\n\nSHOWN_LINE\n\n![chart](chart.png)");
  const back = await call("/s/" + id);
  expect(back.status).toBe(200);
  const backHtml = await back.text();
  expect(backHtml).toContain("SHOWN_LINE");
  expect((await call(/src="(\/s\/[^"]+)"/.exec(backHtml)![1]!)).status).toBe(200);
  expect((await listShares())[0]!.blocked).toBeNull();
});

test("大きすぎる・重すぎる形に直されたときも、前の内容を出し続けない", async () => {
  const id = idOf(await share(await enable("Docs/Plan.md")));
  await saveText("Docs/Plan.md", "# Launch plan\n\n" + Array.from({ length: 4000 }, () => "- line").join("\n"));
  expect((await call("/s/" + id)).status).toBe(404);
  expect((await listShares())[0]!.blocked).toEqual({ reason: "too_large" });
  expect(bucket.dump()).not.toContain("Ship it");
});

test("GitHub に届かないなどの一時的な失敗では、前の内容を残し、古い印だけ付く", async () => {
  const id = idOf(await share(await enable("Docs/Plan.md")));
  gh.failLookups = true;
  await saveText("Docs/Plan.md", "# Launch plan\n\nTEMP_EDIT\n\n![chart](chart.png)");
  gh.failLookups = false;
  const page = await call("/s/" + id);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("Ship it.");
  const [entry] = await listShares();
  expect(entry!.stale).toBe(true);
  expect(entry!.blocked).toBeNull();
});

test("コメントの印があるノートは、オンにできない（最初の印の行番号つきの断り）", async () => {
  gh.setNote("Docs/Unclear.md", "# T\n\nfine\n\n50%% growth\n\nmore");
  const res = await enable("Docs/Unclear.md");
  expect(res.status).toBe(422);
  expect(await res.json()).toEqual({ error: "comment", line: 5 });
  expect(bucket.keys("")).toEqual([]);
  gh.setNote("Docs/Heavy.md", Array.from({ length: 3000 }, () => "> a").join("\n\n"));
  const heavy = await enable("Docs/Heavy.md");
  expect(heavy.status).toBe(413);
  expect(((await heavy.json()) as { error: string }).error).toBe("too_large");
});

// 公開をオンにできる人を絞る（SHARE_LOGINS）。判断はサーバー側の shareOpenTo の1か所。閲覧・オフ・一覧・管理者の停止は、名前が外れたあとも使える
describe("SHARE_LOGINS", () => {
  const configOf = async (login: string) =>
    ((await (await call("/v/.config", { cookie: await cookie(login, { owner: "me", repo: "notes", branch: "main" }, "7") })).json()) as { shareEnabled: boolean }).shareEnabled;
  const manageOf = async (login: string, userId: string) =>
    ((await (await call("/v/.config", { cookie: await cookie(login, { owner: "me", repo: "notes", branch: "main" }, userId) })).json()) as { shareManage: boolean }).shareManage;
  const enableAs = async (login: string, path = "Docs/Plan.md") => enable(path, { cookie: await cookie(login, { owner: "me", repo: "notes", branch: "main" }, login === "me" ? "42" : "7") });

  test("未設定・空・カンマだけなら、誰にも出さず、オンにできない（SHARE_ENABLED が true でも）", async () => {
    for (const value of [undefined, "", " ", ",", " , "]) {
      if (value === undefined) delete env.SHARE_LOGINS;
      else env.SHARE_LOGINS = value;
      expect(await configOf("me")).toBe(false);
      const res = await enableAs("me");
      expect(res.status, JSON.stringify(value)).toBe(403);
      expect(await res.json()).toEqual({ error: "not_allowed" });
    }
    expect(bucket.keys("")).toEqual([]);
  });

  test("書いた人にだけ出て、オンにできる。大文字小文字と空白は問わない。書いていない人は、画面にも出ず、オンにもできない", async () => {
    env.SHARE_LOGINS = " ME , someone-else ";
    expect(await configOf("me")).toBe(true);
    expect(await configOf("friend")).toBe(false);
    expect((await enableAs("friend")).status).toBe(403);
    expect(bucket.keys("")).toEqual([]);
    expect((await enableAs("me")).status).toBe(201);
    // 部分一致では通らない
    env.SHARE_LOGINS = "mex,m";
    expect(await configOf("me")).toBe(false);
    expect((await enableAs("me", "Docs/Plan.md")).status).toBe(403);
  });

  test('"*" は全員に開く。"*" が混じっていても、書いた人は変わらず使える', async () => {
    env.SHARE_LOGINS = "*";
    expect(await configOf("me")).toBe(true);
    expect(await configOf("friend")).toBe(true);
    expect((await enableAs("friend")).status).toBe(201);
    env.SHARE_LOGINS = "someone, *";
    expect(await configOf("anyone")).toBe(true);
  });

  test("SHARE_ENABLED が false なら、名前を書いてあっても出ない", async () => {
    env.SHARE_LOGINS = "me";
    env.SHARE_ENABLED = "false";
    expect(await configOf("me")).toBe(false);
    expect((await enableAs("me")).status).toBe(404);
  });

  test("名前が外れたあとも、閲覧・自動更新・一覧・オフ・管理者の停止は使える。新しくオンにはできない", async () => {
    env.SHARE_LOGINS = "me";
    const first = await share(await enableAs("me"));
    gh.setNote("Docs/Second.md", "# Second\n\nSECOND_BODY");
    const second = await share(await enableAs("me", "Docs/Second.md"));
    // 名前が外れた
    env.SHARE_LOGINS = "someone-else";
    expect(await configOf("me")).toBe(false);
    // 画面には、一覧とオフだけが出る（shareManage）。前に公開したものが無い人や、載っている人には付かない
    expect(await manageOf("me", "42")).toBe(true);
    expect(await manageOf("friend", "7")).toBe(false);
    env.SHARE_LOGINS = "me";
    expect(await manageOf("me", "42")).toBe(false);
    env.SHARE_LOGINS = "someone-else";
    // 閲覧できる
    expect((await call("/s/" + idOf(first))).status).toBe(200);
    // 保存すると、公開ページも自動で更新される
    await saveText("Docs/Plan.md", "# Launch plan\n\nEDITED_AFTER_REMOVAL");
    expect(await (await call("/s/" + idOf(first))).text()).toContain("EDITED_AFTER_REMOVAL");
    // 一覧が見える
    expect((await listShares()).map((s) => s.id).sort()).toEqual([idOf(first), idOf(second)].sort());
    // 新しくオンにはできない
    gh.setNote("Docs/Third.md", "# Third");
    const blocked = await enableAs("me", "Docs/Third.md");
    expect(blocked.status).toBe(403);
    // オフにできる
    const off = await call("/v/api/share/" + idOf(first), { method: "DELETE", cookie: await cookie() });
    expect(off.status).toBe(200);
    expect((await call("/s/" + idOf(first))).status).toBe(404);
    // 管理者は、リンクを貼って止められる
    const admin = await cookie("admin", { owner: "me", repo: "notes", branch: "main" }, "1");
    const done = await call("/v/admin/share", { method: "POST", cookie: admin, repo: null, body: new URLSearchParams({ link: second.url }).toString(), headers: { "Content-Type": "application/x-www-form-urlencoded" } });
    expect(done.status).toBe(200);
    expect((await call("/s/" + idOf(second))).status).toBe(404);
  });
});

// 当社（rootlore.app）の規約へのリンクは、LEGAL_HOST と同じホストで動いているときだけ出す（worker/legal.ts）。自分のサーバーでは出さない
describe("LEGAL_HOST", () => {
  const configLegal = async () => ((await (await call("/v/.config", { cookie: await cookie() })).json()) as { legalLinks: boolean }).legalLinks;

  test("未設定（自分のサーバー）なら、ログイン画面・公開ページ・画面の設定のどこにも出ない", async () => {
    delete env.LEGAL_HOST;
    const id = idOf(await share(await enable("Docs/Plan.md")));
    const page = await (await call("/s/" + id)).text();
    expect(page).not.toContain("rootlore.app/terms");
    expect(page).not.toContain("Report abuse");
    expect(await configLegal()).toBe(false);
    expect(((await (await call("/v/.config", { cookie: await cookie() })).json()) as { termsUrl?: string }).termsUrl).toBeUndefined();
    const login = await (await call("/.auth")).text();
    expect(login).toContain("Sign in with GitHub");
    expect(login).not.toContain("rootlore.app/terms");
  });

  test("別のホストを指しているときも出ない", async () => {
    env.LEGAL_HOST = "rootlore.app";
    const id = idOf(await share(await enable("Docs/Plan.md")));
    expect(await (await call("/s/" + id)).text()).not.toContain("Report abuse");
    expect(await configLegal()).toBe(false);
    expect(await (await call("/.auth")).text()).not.toContain("rootlore.app/terms");
  });

  test("同じホストなら、公開ページの「問題を報告」・ログイン画面・画面の設定に出る", async () => {
    env.LEGAL_HOST = "APP.example";
    const id = idOf(await share(await enable("Docs/Plan.md")));
    const page = await call("/s/" + id);
    expect(await page.text()).toContain('<a href="https://rootlore.app/terms#contact" rel="noopener noreferrer">Report abuse</a>');
    expect(page.headers.get("Content-Security-Policy")).not.toContain("allow-same-origin");
    expect(await configLegal()).toBe(true);
    const config = (await (await call("/v/.config", { cookie: await cookie() })).json()) as { termsUrl?: string };
    expect(config.termsUrl).toBe("https://rootlore.app/terms");
    const login = await (await call("/.auth")).text();
    expect(login).toContain('<a href="https://rootlore.app/terms">Terms of Service</a>');
    expect(login).toContain('<a href="https://rootlore.app/privacy">Privacy Policy</a>');
  });
});

