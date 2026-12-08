// リモートの MCP の通しの確認。AI アプリがつなぐ順に、Worker の入口（worker/main.ts）と本物の OAuth のライブラリを通す。
// GitHub は偽物（fetch を差し替える）。
//
// 確かめること:
//   1. 登録 → 同意 → GitHub でログイン → コードをトークンに → search・read・list が、その人のリポジトリだけで動く
//   2. トークンが無い・取り消した・GitHub で許可を取り消した・許可リストから外れた、ときは読めない
//   3. 同意の画面はアプリが名乗った名前をエスケープし、キャンセルはアプリに access_denied で返す

import { afterEach, expect, test, vi } from "vitest";
import worker from "./main";
import { saveAppConfig } from "./app_config";
import type { Env } from "./env";

// Cloudflare Workers だけにある関数の代わり（テストは Node で動くため）
if (!("timingSafeEqual" in crypto.subtle)) {
  Object.defineProperty(crypto.subtle, "timingSafeEqual", {
    value: (a: ArrayBufferView, b: ArrayBufferView) => {
      const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      const y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      return x.length === y.length && x.every((v, i) => v === y[i]);
    },
  });
}

const ORIGIN = "https://app.example";
const RESOURCE = `${ORIGIN}/mcp`;
const REDIRECT = "http://127.0.0.1:5555/callback";
const secret = "x".repeat(32);
const sha = (n: number) => String(n).repeat(40).slice(0, 40);

/** テストだけの KV（workers-oauth-provider が使う metadata と list も） */
function fakeKv(): KVNamespace {
  const store = new Map<string, { value: string; metadata?: unknown }>();
  return {
    get: async (key: string, type?: unknown) => {
      const hit = store.get(key);
      if (!hit) return null;
      const kind = typeof type === "string" ? type : (type as { type?: string } | undefined)?.type;
      return kind === "json" ? JSON.parse(hit.value) : hit.value;
    },
    getWithMetadata: async (key: string) => {
      const hit = store.get(key);
      return { value: hit?.value ?? null, metadata: hit?.metadata ?? null };
    },
    put: async (key: string, value: string, options?: { metadata?: unknown }) => {
      store.set(key, { value, metadata: options?.metadata });
    },
    delete: async (key: string) => {
      store.delete(key);
    },
    list: async ({ prefix = "" }: { prefix?: string } = {}) => ({
      keys: [...store.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, v]) => ({ name, metadata: v.metadata })),
      list_complete: true,
      cacheStatus: null,
    }),
  } as unknown as KVNamespace;
}

async function makeEnv(allowed = "me"): Promise<Env> {
  const kv = fakeKv();
  await saveAppConfig(kv, secret, {
    id: 1,
    slug: "rootlore-me",
    clientId: "cid",
    clientSecret: "csecret",
    htmlUrl: "https://github.com/apps/rootlore-me",
  });
  return {
    ASSETS: { fetch: async () => new Response("asset") } as unknown as Fetcher,
    APP_KV: kv,
    OAUTH_KV: fakeKv(),
    ALLOWED_LOGINS: allowed,
    ADMIN_LOGINS: "me",
    SESSION_SECRET: secret,
  } as Env;
}

/** Worker の入口に1つ送る（テストの Request は Workers の型と少し違うので、ここで合わせる） */
const send = (request: Request, env: Env, context: ExecutionContext) =>
  worker.fetch(request as Parameters<typeof worker.fetch>[0], env, context);

const ctx = () => ({ waitUntil() {}, passThroughOnException() {}, props: {} }) as unknown as ExecutionContext;

/** ブラウザの代わり。Set-Cookie を覚えて、次の要求に付ける */
function browser(env: Env) {
  const jar = new Map<string, string>();
  return async (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (jar.size) headers.set("Cookie", [...jar].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await send(new Request(ORIGIN + path, { ...init, headers, redirect: "manual" }), env, ctx());
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair!.indexOf("=");
      const name = pair!.slice(0, at);
      const value = pair!.slice(at + 1);
      if (value === "" || /max-age=0/i.test(line)) jar.delete(name);
      else jar.set(name, value);
    }
    return res;
  };
}

/** GitHub の偽物。トークンごとに、誰か・どのリポジトリかを決める */
type GitHubState = {
  /** 発行済みのアクセストークン */
  tokens: Set<string>;
  /** 使える refresh token */
  refresh: Set<string>;
  issued: number;
  calls: string[];
  /** GitHub の利用上限に当たった状態にする */
  limited?: boolean;
};

/** repos: App を入れたリポジトリ（1つなら選ぶ画面を出さずに進む） */
function fakeGitHub(repos = ["notes"]): GitHubState {
  const state: GitHubState = { tokens: new Set(), refresh: new Set(), issued: 0, calls: [] };
  const issue = () => {
    state.issued += 1;
    const access = `gh-access-${state.issued}`;
    const refresh = `gh-refresh-${state.issued}`;
    state.tokens.add(access);
    state.refresh.add(refresh);
    return Response.json({ access_token: access, expires_in: 28800, refresh_token: refresh, refresh_token_expires_in: 15897600 });
  };
  const notes: Record<string, string> = {
    [sha(1)]: "# 11月7日\nRootlore の MCP を足した\n",
    [sha(2)]: "# 買い物\n牛乳\n",
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input instanceof Request ? input.url : input);
      const method = (init.method ?? "GET").toUpperCase();
      state.calls.push(`${method} ${url}`);
      if (url === "https://github.com/login/oauth/access_token") {
        const body = JSON.parse(init.body as string) as { code?: string; refresh_token?: string };
        if (body.code) return issue();
        if (body.refresh_token && state.refresh.delete(body.refresh_token)) return issue();
        return Response.json({ error: "bad_refresh_token" });
      }
      const auth = new Headers(init.headers).get("Authorization")?.replace("Bearer ", "") ?? "";
      if (!state.tokens.has(auth)) return new Response("Bad credentials", { status: 401 });
      if (state.limited && url.includes("/repos/")) {
        return new Response("rate limited", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
      }
      if (url === "https://api.github.com/user") return Response.json({ login: "me" });
      if (url.startsWith("https://api.github.com/user/installations?")) return Response.json({ installations: [{ id: 1 }] });
      if (url.startsWith("https://api.github.com/user/installations/1/repositories")) {
        return Response.json({
          repositories: repos.map((name) => ({ name, owner: { login: "me" }, default_branch: "main", private: true })),
        });
      }
      if (url === "https://api.github.com/repos/me/notes/git/trees/main?recursive=1") {
        return Response.json({
          truncated: false,
          tree: [
            { path: "日記/11-07.md", type: "blob", sha: sha(1) },
            { path: "買い物.md", type: "blob", sha: sha(2) },
            { path: ".obsidian/workspace.md", type: "blob", sha: sha(3) },
            { path: "日記", type: "tree", sha: sha(4) },
          ],
        });
      }
      if (url === "https://api.github.com/graphql" && method === "POST") {
        expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
        const { query, variables } = JSON.parse(init.body as string) as { query: string; variables: { owner: string; name: string } };
        expect(variables).toEqual({ owner: "me", name: "notes" });
        const repository: Record<string, unknown> = {};
        for (const [, alias, oid] of query.matchAll(/(b\d+): object\(oid: "([0-9a-f]{40})"\)/g)) {
          repository[alias!] = { text: notes[oid!] ?? null, isBinary: false, isTruncated: false, byteSize: 1 };
        }
        return Response.json({ data: { repository } });
      }
      const blob = /^https:\/\/api\.github\.com\/repos\/me\/notes\/git\/blobs\/([0-9a-f]{40})$/.exec(url);
      if (blob && notes[blob[1]!]) return new Response(notes[blob[1]!]);
      return new Response("Not Found", { status: 404 });
    }),
  );
  return state;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function pkce() {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

async function register(go: ReturnType<typeof browser>, name = "Test App") {
  const res = await go("/.auth/mcp/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: name, redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

function authorizeUrl(clientId: string, challenge: string, state = "client-state") {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "notes:read",
    resource: RESOURCE,
  });
  return `/.auth/mcp?${q}`;
}

/** 同意の画面から、隠し項目の handle を取り出す */
async function consentHandle(res: Response): Promise<string> {
  expect(res.status).toBe(200);
  const html = await res.text();
  return /name="handle" value="([^"]+)"/.exec(html)![1]!;
}

/** AI アプリがつなぐまでを通す。返すのはトークンの応答 */
async function connect(env: Env) {
  const go = browser(env);
  const clientId = await register(go);
  const { verifier, challenge } = await pkce();
  const handle = await consentHandle(await go(authorizeUrl(clientId, challenge)));
  const approve = await go("/.auth/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  expect(approve.status).toBe(302);
  const github = new URL(approve.headers.get("Location")!);
  expect(github.origin + github.pathname).toBe("https://github.com/login/oauth/authorize");
  // GitHub で許可して戻ってくる
  const back = await go(`/.auth/callback?code=gh-code&state=${github.searchParams.get("state")}`);
  expect(back.status).toBe(200);
  const page = await back.text();
  const redirect = new URL(/url=([^"]+)"/.exec(page)![1]!.replace(/&#38;/g, "&"));
  expect(redirect.origin + redirect.pathname).toBe(REDIRECT);
  expect(redirect.searchParams.get("state")).toBe("client-state");
  const token = await go("/.auth/mcp/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: redirect.searchParams.get("code")!,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: verifier,
      resource: RESOURCE,
    }),
  });
  expect(token.status).toBe(200);
  const tokens = (await token.json()) as { access_token: string; refresh_token: string; expires_in: number; scope: string };
  return { go, clientId, tokens };
}

let rpcId = 0;
/** MCP の要求を1つ送る。答えが SSE でも JSON でも、JSON-RPC の結果を返す */
async function rpc(env: Env, token: string | undefined, method: string, params: unknown = {}) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-06-18",
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await send(
    new Request(RESOURCE, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }) }),
    env,
    ctx(),
  );
  const text = await res.text();
  const data = text.includes("data: ") ? text.split("\n").find((l) => l.startsWith("data: "))!.slice(6) : text;
  return { status: res.status, headers: res.headers, body: data ? (JSON.parse(data) as any) : null };
}

async function callTool(env: Env, token: string, name: string, args: unknown) {
  const { status, body } = await rpc(env, token, "tools/call", { name, arguments: args });
  expect(status).toBe(200);
  const result = body.result as { content: { text: string }[]; isError?: boolean };
  return { isError: !!result.isError, text: result.content[0]!.text };
}

test("AI アプリは、GitHub でログインした人のノートだけを探して読める", async () => {
  const env = await makeEnv();
  const github = fakeGitHub();
  const { tokens } = await connect(env);
  expect(tokens.scope).toBe("notes:read");
  // GitHub のトークン（8時間）より先に切れる
  expect(tokens.expires_in).toBeLessThanOrEqual(3600);

  const init = await rpc(env, tokens.access_token, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  expect(init.status).toBe(200);
  expect(init.body.result.serverInfo.name).toBe("rootlore");

  const list = await rpc(env, tokens.access_token, "tools/list");
  expect(list.body.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(["list_notes", "read_note", "search_notes"]);

  const search = await callTool(env, tokens.access_token, "search_notes", { query: "mcp" });
  expect(search.isError).toBe(false);
  const found = JSON.parse(search.text);
  expect(found.total).toBe(1);
  expect(found.scanned).toBe(2);
  expect(found.results[0]).toMatchObject({ path: "日記/11-07.md", hits: [{ line: 2, text: "Rootlore の MCP を足した" }] });

  const read = JSON.parse((await callTool(env, tokens.access_token, "read_note", { path: "買い物" })).text);
  expect(read).toEqual({ path: "買い物.md", text: "# 買い物\n牛乳\n" });

  // 隠しフォルダはノートとして出さない（画面・デスクトップ版と同じ）
  const all = JSON.parse((await callTool(env, tokens.access_token, "list_notes", {})).text);
  expect(all).toEqual({ total: 2, notes: ["日記/11-07.md", "買い物.md"] });
  const hidden = await callTool(env, tokens.access_token, "read_note", { path: ".obsidian/workspace.md" });
  expect(hidden).toEqual({ isError: true, text: "ノートが見つかりません: .obsidian/workspace.md" });
  const outside = await callTool(env, tokens.access_token, "read_note", { path: "../other/notes/秘密.md" });
  expect(outside.isError).toBe(true);

  // GitHub に問い合わせたのは、ログインした人が選んだリポジトリだけ
  const repoCalls = github.calls.filter((c) => c.includes("/repos/"));
  expect(repoCalls.length).toBeGreaterThan(0);
  expect(repoCalls.every((c) => c.includes("/repos/me/notes/"))).toBe(true);
});

test("トークンが無い、または取り消したら読めない", async () => {
  const env = await makeEnv();
  fakeGitHub();
  const none = await rpc(env, undefined, "tools/list");
  expect(none.status).toBe(401);
  expect(none.headers.get("WWW-Authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  expect((await rpc(env, "made-up-token", "tools/list")).status).toBe(401);

  const { go, clientId, tokens } = await connect(env);
  expect((await rpc(env, tokens.access_token, "tools/list")).status).toBe(200);
  // RFC 7009 の取り消し（AI アプリが外すときに呼ぶ）
  const revoke = await go("/.auth/mcp/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: tokens.access_token, client_id: clientId }),
  });
  expect(revoke.status).toBe(200);
  expect((await rpc(env, tokens.access_token, "tools/list")).status).toBe(401);
});

test("更新のたびに GitHub のトークンも更新し、GitHub で許可を取り消した人は読めなくなる", async () => {
  const env = await makeEnv();
  const github = fakeGitHub();
  const { go, clientId, tokens } = await connect(env);
  const refresh = (refreshToken: string) =>
    go("/.auth/mcp/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
    });

  const first = await refresh(tokens.refresh_token);
  expect(first.status).toBe(200);
  const next = (await first.json()) as { access_token: string; refresh_token: string };
  // 新しい MCP のトークンは、新しい GitHub のトークン（gh-access-2）で読む
  expect(github.issued).toBe(2);
  expect((await callTool(env, next.access_token, "list_notes", {})).isError).toBe(false);
  expect(github.calls.at(-1)).toContain("/repos/me/notes/git/trees/main");

  // GitHub で Rootlore の許可を取り消した（トークンも refresh token も使えない）
  github.tokens.clear();
  github.refresh.clear();
  const denied = await callTool(env, next.access_token, "list_notes", {});
  expect(denied).toEqual({ isError: true, text: expect.stringContaining("ログインし直して") });
  const second = await refresh(next.refresh_token);
  expect(second.status).toBe(400);
  expect(((await second.json()) as { error: string }).error).toBe("invalid_grant");
  // 許可ごと取り消されるので、手元に残ったトークンも使えない
  expect((await rpc(env, next.access_token, "tools/list")).status).toBe(401);
});

test("許可リスト（ALLOWED_LOGINS）から外した人は、つないだあとでも読めない", async () => {
  const env = await makeEnv("me");
  fakeGitHub();
  const { tokens } = await connect(env);
  env.ALLOWED_LOGINS = "someone-else";
  expect((await rpc(env, tokens.access_token, "tools/list")).status).toBe(403);
});

test("GitHub の利用上限に当たったときは、アクセス権の問題ではなく上限だと返す", async () => {
  const env = await makeEnv();
  const github = fakeGitHub();
  const { tokens } = await connect(env);
  github.limited = true;
  const res = await callTool(env, tokens.access_token, "search_notes", { query: "mcp" });
  expect(res).toEqual({ isError: true, text: expect.stringContaining("利用上限") });
});

test("同意の画面は、アプリが名乗った名前をそのまま HTML にしない。キャンセルは access_denied で返す", async () => {
  const env = await makeEnv();
  fakeGitHub();
  const go = browser(env);
  const clientId = await register(go, '<img src=x onerror="alert(1)">');
  const { challenge } = await pkce();
  const res = await go(authorizeUrl(clientId, challenge));
  const html = await res.clone().text();
  expect(html).not.toContain("<img");
  expect(html).toContain("&#60;img");
  expect(html).toContain("127.0.0.1");
  expect(res.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  const handle = await consentHandle(res);

  // 別のサイトからは送れない
  const forged = await go("/.auth/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://evil.example" },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  expect(forged.status).toBe(403);

  const cancel = await go("/.auth/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN },
    body: new URLSearchParams({ handle, decision: "deny" }),
  });
  expect(cancel.status).toBe(200);
  const back = new URL(/href="([^"]+)"/.exec(await cancel.text())![1]!.replace(/&#38;/g, "&"));
  expect(back.origin + back.pathname).toBe(REDIRECT);
  expect(back.searchParams.get("error")).toBe("access_denied");
});

test("同意の画面を通さずに、GitHub のログインへは進めない", async () => {
  const env = await makeEnv();
  fakeGitHub();
  const go = browser(env);
  const res = await go("/.auth/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN },
    body: new URLSearchParams({ handle: "made-up", decision: "approve" }),
  });
  expect(res.status).toBe(400);
  expect(res.headers.get("Location")).toBeNull();
});

test("MCP の入口を通しても、これまでの口はそのまま動く", async () => {
  const env = await makeEnv();
  const me = await send(new Request(`${ORIGIN}/.auth/me`), env, ctx());
  expect(me.status).toBe(401);
  expect((await send(new Request(`${ORIGIN}/.ping`), env, ctx())).status).toBe(200);
  expect((await send(new Request(`${ORIGIN}/v/api/gh/repos/me/notes/git/trees/main`), env, ctx())).status).toBe(401);
  const asset = await send(new Request(`${ORIGIN}/v/`), env, ctx());
  expect(await asset.text()).toBe("asset");
  const meta = await send(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`), env, ctx());
  expect(((await meta.json()) as { resource: string }).resource).toBe(RESOURCE);
});

test("リポジトリが2つ以上なら選ぶ画面を通り、選んだものだけを読む。途中の Cookie は残さない", async () => {
  const env = await makeEnv();
  const github = fakeGitHub(["notes", "wiki"]);
  const go = browser(env);
  const clientId = await register(go);
  const { challenge } = await pkce();
  const handle = await consentHandle(await go(authorizeUrl(clientId, challenge)));
  const approve = await go("/.auth/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  const state = new URL(approve.headers.get("Location")!).searchParams.get("state");
  const back = await go(`/.auth/callback?code=gh-code&state=${state}`);
  expect(back.headers.get("Location")).toBe("/.auth/repo");
  const picker = await go("/.auth/repo");
  expect(await picker.text()).toContain('value="me/notes"');
  const done = await go("/.auth/repo", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN },
    body: "repo=me%2Fnotes",
  });
  expect(done.status).toBe(200);
  expect(await done.text()).toContain("http://127.0.0.1:5555/callback?code=");
  // ログインの途中（vw_pending）は、この応答で消す。ブラウザのログイン（vw_session）は作らない
  const cookies = done.headers.getSetCookie();
  expect(cookies.some((c) => /^vw_pending=;/.test(c))).toBe(true);
  expect(cookies.some((c) => /^vw_session=[^;]/.test(c))).toBe(false);
  expect(github.calls.some((c) => c.includes("/repos/me/wiki"))).toBe(false);
});

test("クライアントの登録は、接続元ごとの回数の上限を超えると断る", async () => {
  const env = await makeEnv();
  fakeGitHub();
  const seen: string[] = [];
  env.MCP_REGISTER_LIMIT = { limit: async ({ key }: { key: string }) => (seen.push(key), { success: seen.length <= 1 }) } as unknown as RateLimit;
  const register = () =>
    send(
      new Request(`${ORIGIN}/.auth/mcp/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" },
        body: JSON.stringify({ client_name: "x", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
      }),
      env,
      ctx(),
    );
  expect((await register()).status).toBe(201);
  expect((await register()).status).toBe(429);
  expect(seen).toEqual(["203.0.113.9", "203.0.113.9"]);
});

