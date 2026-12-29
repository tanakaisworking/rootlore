// リモートの MCP の通しの確認。AI アプリがつなぐ順に、Worker の入口（worker/main.ts）と本物の OAuth のライブラリを通す。
// GitHub は偽物（fetch を差し替える）。
//
// 確かめること:
//   1. 登録 → 同意 → GitHub でログイン → コードをトークンに → rootlore_exec の search・read・list・write が、その人のリポジトリだけで動く
//   2. トークンが無い・取り消した・GitHub で許可を取り消した・許可リストから外れた、ときは読めない
//   3. 同意の画面はアプリが名乗った名前をエスケープし、キャンセルはアプリに access_denied で返す
//   4. 書き込みは既定で許可。同意の画面で「読むだけ」を選んだ接続は書けない。読んだあとに変わったノートは上書きしない

import { afterEach, expect, test, vi } from "vitest";
import worker from "./main";
import { saveAppConfig } from "./app_config";
import { gitBlobSha } from "./commit";
import { seal } from "./session";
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
  /** パス → blob SHA（ブランチの先頭）。書き込みで変わる */
  files: Record<string, string>;
  /** blob SHA → 本文 */
  blobs: Record<string, string>;
  /** ブランチの先頭のコミット */
  head: string;
  /** 書き込み（createCommitOnBranch）を GitHub の障害で失敗させる */
  commitFails?: boolean;
  /** 誰かがブランチを進め続けている（createCommitOnBranch が毎回断る） */
  headMoves?: boolean;
  /** createCommitOnBranch を権限なしで断る（403） */
  commitDenied?: boolean;
  /** GraphQL だけが利用上限（200 のまま errors で返す） */
  graphqlLimited?: boolean;
  /** ノートの場所 → 最後に触れたコミットの日時（無ければ 2026-01-01）。false で履歴の問い合わせを 502 にし、"limited" で GraphQL の利用上限（200 の errors）にする */
  dates?: Record<string, string> | false | "limited";
  /** ノートの場所 → 履歴のコミット（新しい順）。無ければ空の履歴。false で履歴の問い合わせを 502 にする（read は成功し、provenanceUnavailable が付く） */
  history?: Record<string, { oid: string; committedDate: string; message: string; author: { name: string; user: { login: string } | null } }[]> | false;
  /** 届いたコミットの見出し */
  commits: string[];
  /** コミットのメッセージの本文（パス一覧と trailer） */
  bodies: string[];
};

/** repos: App を入れたリポジトリ（1つなら選ぶ画面を出さずに進む） */
function fakeGitHub(repos = ["notes"]): GitHubState {
  const state: GitHubState = {
    tokens: new Set(),
    refresh: new Set(),
    issued: 0,
    calls: [],
    files: { "日記/11-07.md": sha(1), "買い物.md": sha(2), ".obsidian/workspace.md": sha(3) },
    blobs: { [sha(1)]: "# 11月7日\nRootlore の MCP を足した\n", [sha(2)]: "# 買い物\n牛乳\n" },
    head: "c".repeat(40),
    commits: [],
    bodies: [],
  };
  const issue = () => {
    state.issued += 1;
    const access = `gh-access-${state.issued}`;
    const refresh = `gh-refresh-${state.issued}`;
    state.tokens.add(access);
    state.refresh.add(refresh);
    return Response.json({ access_token: access, expires_in: 28800, refresh_token: refresh, refresh_token_expires_in: 15897600 });
  };
  const notes = state.blobs;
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
            ...Object.entries(state.files).map(([path, blob]) => ({ path, type: "blob", sha: blob })),
            { path: "日記", type: "tree", sha: sha(4) },
          ],
        });
      }
      if (url === "https://api.github.com/graphql" && method === "POST") {
        if (state.limited) return new Response("rate limited", { status: 403, headers: { "x-ratelimit-remaining": "0" } });
        if (state.graphqlLimited) return Response.json({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] });
        expect(new Headers(init.headers).get("Content-Type")).toBe("application/json");
        const { query, variables } = JSON.parse(init.body as string) as { query: string; variables: Record<string, any> };
        // 書き込みの前の確認（worker/commit.ts の headQuery）: ブランチの先頭と、各パスの今の blob SHA
        if (query.includes("ref(qualifiedName")) {
          expect(variables).toMatchObject({ owner: "me", name: "notes", ref: "refs/heads/main" });
          const target: Record<string, unknown> = { oid: state.head };
          const errors: unknown[] = [];
          for (const [key, path] of Object.entries(variables).filter(([k]) => /^p\d+$/.test(k))) {
            const field = "f" + key.slice(1);
            const blob = state.files[path as string];
            target[field] = blob ? { oid: blob, type: "blob" } : null;
            if (!blob) errors.push({ type: "NOT_FOUND", message: "missing", path: ["repository", "ref", "target", field] });
          }
          return Response.json({ data: { repository: { ref: { target } } }, ...(errors.length ? { errors } : {}) });
        }
        if (query.includes("createCommitOnBranch")) {
          if (state.commitFails) return new Response("bad gateway", { status: 502 });
          if (state.commitDenied) return new Response("Resource not accessible by integration", { status: 403 });
          const input = variables.input;
          expect(input.branch).toEqual({ repositoryNameWithOwner: "me/notes", branchName: "main" });
          if (state.headMoves || input.expectedHeadOid !== state.head) {
            return Response.json({ errors: [{ message: "Expected branch to point to something else" }] });
          }
          for (const { path, contents } of input.fileChanges.additions as { path: string; contents: string }[]) {
            const blob = await gitBlobSha(contents);
            state.files[path] = blob;
            state.blobs[blob] = new TextDecoder().decode(Uint8Array.from(atob(contents), (ch) => ch.charCodeAt(0)));
          }
          state.commits.push(input.message.headline);
          state.bodies.push(input.message.body);
          state.head = String(state.commits.length).repeat(40).slice(0, 40);
          return Response.json({ data: { createCommitOnBranch: { commit: { oid: state.head } } } });
        }
        // ノートの履歴の問い合わせ（worker/proxy.ts の historyGraphQL）
        if (query.includes("history(first: $first")) {
          if (state.history === false) return new Response("bad gateway", { status: 502 });
          expect(variables).toMatchObject({ owner: "me", name: "notes", expr: "main" });
          const nodes = (state.history?.[variables.path as string] ?? []).slice(0, variables.first as number);
          return Response.json({ data: { repository: { object: { history: { nodes } } } } });
        }
        // 更新日の問い合わせ（worker/proxy.ts の datesGraphQL）。場所は変数で渡る
        if (query.includes("history(first: 1")) {
          if (state.dates === false) return new Response("bad gateway", { status: 502 });
          if (state.dates === "limited") return Response.json({ errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }] });
          expect(variables).toMatchObject({ owner: "me", name: "notes", expr: "main" });
          const object: Record<string, unknown> = {};
          for (const [key, path] of Object.entries(variables).filter(([k]) => /^p\d+$/.test(k))) {
            object["h" + key.slice(1)] = { nodes: [{ committedDate: (state.dates ?? {})[path as string] ?? "2026-01-01T00:00:00Z" }] };
          }
          return Response.json({ data: { repository: { object } } });
        }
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

/** AI アプリがつなぐまでを通す。返すのはトークンの応答。readonly は同意の画面で「読むだけ」に印を付ける */
async function connect(env: Env, { readonly = false, tokenScope }: { readonly?: boolean; tokenScope?: string } = {}) {
  const go = browser(env);
  const clientId = await register(go);
  const { verifier, challenge } = await pkce();
  const handle = await consentHandle(await go(authorizeUrl(clientId, challenge)));
  const approve = await go("/.auth/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN },
    body: new URLSearchParams({ handle, decision: "approve", ...(readonly ? { readonly: "yes" } : {}) }),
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
      ...(tokenScope ? { scope: tokenScope } : {}),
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

/** rootlore_exec でコマンドを1つ呼ぶ */
async function exec(env: Env, token: string, command: string, params?: unknown) {
  const { status, body } = await rpc(env, token, "tools/call", { name: "rootlore_exec", arguments: { command, params } });
  expect(status).toBe(200);
  const result = body.result as { content: { text: string }[]; isError?: boolean };
  return { isError: !!result.isError, text: result.content[0]!.text };
}

test("AI アプリは、GitHub でログインした人のノートだけを探して読める", async () => {
  const env = await makeEnv();
  const github = fakeGitHub();
  const { tokens } = await connect(env);
  // 書き込みは既定で許可
  expect(tokens.scope).toBe("notes:read notes:write");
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
  // 道具は1つだけ。コマンドは中で振り分ける
  const tools = list.body.result.tools as { name: string; annotations: Record<string, boolean> }[];
  expect(tools.map((t) => t.name)).toEqual(["rootlore_exec"]);
  expect(tools[0]!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });

  const search = await exec(env, tokens.access_token, "search", { query: "mcp" });
  expect(search.isError).toBe(false);
  const found = JSON.parse(search.text);
  expect(found.total).toBe(1);
  expect(found.scanned).toBe(2);
  expect(found.results[0]).toMatchObject({
    path: "日記/11-07.md",
    hits: [{ line: 2, text: "Rootlore の MCP を足した" }],
    web: "https://rootlore.app/v/%E6%97%A5%E8%A8%98/11-07",
  });

  github.history = {
    "買い物.md": [
      {
        oid: "a".repeat(40),
        committedDate: "2026-12-30T01:02:03Z",
        message: "Rootlore: 買い物 (MCP)\n\n買い物.md\n\nRootlore-Via: mcp\nRootlore-Actor: Claude\nRootlore-Model: claude-opus-5-6",
        author: { name: "Rootlore", user: { login: "me" } },
      },
      { oid: "b".repeat(40), committedDate: "2026-12-01T00:00:00Z", message: "古いコミット", author: { name: "Taro", user: null } },
    ],
  };
  const read = JSON.parse((await exec(env, tokens.access_token, "read", { path: "買い物" })).text);
  // 既存のキー（path・sha・text・web）は変えず、来歴を足す
  expect(read).toEqual({
    path: "買い物.md",
    sha: sha(2),
    text: "# 買い物\n牛乳\n",
    web: "https://rootlore.app/v/%E8%B2%B7%E3%81%84%E7%89%A9",
    lastEdit: { commit: "a".repeat(40), date: "2026-12-30T01:02:03Z", author: "Rootlore", via: "mcp", actor: "Claude", model: "claude-opus-5-6" },
    history: [
      { commit: "a".repeat(40), date: "2026-12-30T01:02:03Z", headline: "Rootlore: 買い物 (MCP)", author: "Rootlore", via: "mcp", actor: "Claude", model: "claude-opus-5-6" },
      { commit: "b".repeat(40), date: "2026-12-01T00:00:00Z", headline: "古いコミット", author: "Taro" },
    ],
  });

  // 履歴が取れなくても read は成功する
  github.history = false;
  const noHistory = JSON.parse((await exec(env, tokens.access_token, "read", { path: "買い物" })).text);
  expect(noHistory).toEqual({ path: "買い物.md", sha: sha(2), text: "# 買い物\n牛乳\n", web: "https://rootlore.app/v/%E8%B2%B7%E3%81%84%E7%89%A9", provenanceUnavailable: true });
  github.history = undefined;

  // 隠しフォルダはノートとして出さない（画面・デスクトップ版と同じ）
  const all = JSON.parse((await exec(env, tokens.access_token, "list", {})).text);
  expect(all).toEqual({ total: 2, notes: ["日記/11-07.md", "買い物.md"] });
  const hidden = await exec(env, tokens.access_token, "read", { path: ".obsidian/workspace.md" });
  expect(hidden).toEqual({ isError: true, text: "ノートが見つかりません: .obsidian/workspace.md" });
  const outside = await exec(env, tokens.access_token, "read", { path: "../other/notes/秘密.md" });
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
  expect((await exec(env, next.access_token, "list", {})).isError).toBe(false);
  expect(github.calls.at(-1)).toContain("/repos/me/notes/git/trees/main");

  // GitHub で Rootlore の許可を取り消した（トークンも refresh token も使えない）
  github.tokens.clear();
  github.refresh.clear();
  const denied = await exec(env, next.access_token, "list", {});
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
  const res = await exec(env, tokens.access_token, "search", { query: "mcp" });
  expect(res).toEqual({ isError: true, text: expect.stringContaining("利用上限") });
});

test("同意の画面は、Rootlore にログイン中のときだけアカウントを出す。アバターは同じサイトの画像で、CSP は img-src 'self' だけ足す", async () => {
  const env = await makeEnv("");
  fakeGitHub();
  const go = browser(env);
  const clientId = await register(go);
  const { challenge } = await pkce();
  const anonymous = await go(authorizeUrl(clientId, challenge));
  const plain = await anonymous.text();
  expect(plain).not.toContain("Signed in to Rootlore as");
  expect(plain).not.toContain('class="avatar"');

  const session = {
    login: "a<b",
    accessToken: "token",
    accessTokenExpiresAt: Date.now() + 3_600_000,
    refreshToken: "refresh",
    refreshTokenExpiresAt: Date.now() + 86_400_000,
  };
  const cookie = "vw_session=" + (await seal(session, secret));
  const res = await browser(env)(authorizeUrl(clientId, challenge), { headers: { Cookie: cookie } });
  const html = await res.text();
  expect(html).toContain("Signed in to Rootlore as");
  expect(html).toContain("@a&#60;b");
  expect(html).not.toContain("@a<b");
  expect(html).toContain("url(/.auth/avatar)");
  expect(html).toContain('<span class="avatar" aria-hidden="true">A</span>');
  expect(html).toContain("another GitHub account");
  expect(res.headers.get("Content-Security-Policy")).toContain("img-src 'self'");
  expect(res.headers.get("Content-Security-Policy")).not.toContain("avatars.githubusercontent.com");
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
  // 既定は読み書き。「読み取りだけ」を選ぶ欄がある
  expect(html).toContain("read and write your notes");
  expect(html).toContain('<input type="checkbox" name="readonly" value="yes">');
  // 「読み取りだけ」は、閉じた「詳細設定」の中に置く（open は付けない）
  expect(html).toMatch(/<details class="advanced"><summary>Advanced settings<\/summary><label[^>]*><input type="checkbox" name="readonly"/);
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

test("ブラウザで覚えたノートの戻し先は、MCP の接続では使わず消す", async () => {
  const env = await makeEnv();
  fakeGitHub(["notes", "wiki"]);
  const go = browser(env);
  // ブラウザでノートの URL からログインを始めて、放っておいた
  const started = await go("/.auth/login?return=" + encodeURIComponent("/v/Projects/sample-note"));
  expect(started.headers.getSetCookie().some((c) => /^vw_return=[^;]/.test(c))).toBe(true);
  const clientId = await register(go);
  const { challenge } = await pkce();
  const handle = await consentHandle(await go(authorizeUrl(clientId, challenge)));
  const approve = await go("/.auth/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN },
    body: new URLSearchParams({ handle, decision: "approve" }),
  });
  expect(approve.headers.getSetCookie().some((c) => /^vw_return=;/.test(c))).toBe(true);
  const state = new URL(approve.headers.get("Location")!).searchParams.get("state");
  expect((await go(`/.auth/callback?code=gh-code&state=${state}`)).headers.get("Location")).toBe("/.auth/repo");
  const done = await go("/.auth/repo", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN },
    body: "repo=me%2Fnotes",
  });
  expect(done.status).toBe(200);
  expect(await done.text()).toContain("http://127.0.0.1:5555/callback?code=");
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


test("書き込み: コミットに来歴の trailer（経路・AI アプリの名前・自己申告のモデル）が付く", async () => {
  const env0 = await makeEnv();
  const github0 = fakeGitHub();
  const { tokens: tokens0 } = await connect(env0);
  // 来歴: 経路 mcp、登録された AI アプリの名前、自己申告のモデル。不正なモデルは捨てて保存は成功する
  expect((await exec(env0, tokens0.access_token, "write", { path: "A", text: "a", model: "claude-opus-5-6" })).isError).toBe(false);
  expect(github0.bodies.at(-1)).toBe("A.md\n\nRootlore-Via: mcp\nRootlore-Actor: Test App\nRootlore-Model: claude-opus-5-6");
  expect((await exec(env0, tokens0.access_token, "write", { path: "B", text: "b", model: "x\nRootlore-Via: web" })).isError).toBe(false);
  expect(github0.bodies.at(-1)).toBe("B.md\n\nRootlore-Via: mcp\nRootlore-Actor: Test App");
  // 長すぎる model でも、ノートの保存は成功する（Rootlore-Model だけが付かない）
  expect((await exec(env0, tokens0.access_token, "write", { path: "D", text: "d", model: "m".repeat(100) })).isError).toBe(false);
  expect(github0.bodies.at(-1)).toBe("D.md\n\nRootlore-Via: mcp\nRootlore-Actor: Test App");
  expect((await exec(env0, tokens0.access_token, "write", { path: "C", text: "c" })).isError).toBe(false);
  expect(github0.bodies.at(-1)).toBe("C.md\n\nRootlore-Via: mcp\nRootlore-Actor: Test App");
});

test("書き込み: 新しいノートを作り、読んだ版から書き換える。読んだあとに変わっていたら上書きしない", async () => {
  const env = await makeEnv();
  const github = fakeGitHub();
  const { tokens } = await connect(env);
  const token = tokens.access_token;

  // 作る（sha なし）
  const created = JSON.parse((await exec(env, token, "write", { path: "Inbox/メモ", text: "# メモ\n一行目\n" })).text);
  expect(created).toMatchObject({ path: "Inbox/メモ.md", created: true });
  expect(github.files["Inbox/メモ.md"]).toBe(created.sha);
  expect(github.blobs[created.sha]).toBe("# メモ\n一行目\n");
  // 履歴で AI の書き込みと分かる
  expect(github.commits).toEqual(["Rootlore: メモ (MCP)"]);

  // 名前が長くても、見出しの (MCP) は残す
  for (const long of ["a".repeat(220), "🗒".repeat(100)]) {
    expect((await exec(env, token, "write", { path: long, text: "x" })).isError, long).toBe(false);
    expect(github.commits.at(-1)).toMatch(/^Rootlore: .+ \(MCP\)$/u);
    expect(github.commits.at(-1)!.length).toBeLessThanOrEqual(200);
    github.commits.pop();
  }

  // もうあるノートを、sha なしで作ろうとしても上書きしない
  const again = await exec(env, token, "write", { path: "Inbox/メモ.md", text: "上書き" });
  expect(again).toEqual({ isError: true, text: expect.stringContaining("already exists") });
  expect(github.blobs[github.files["Inbox/メモ.md"]!]).toBe("# メモ\n一行目\n");

  // 読んだ版（sha）から書き換える
  const read = JSON.parse((await exec(env, token, "read", { path: "Inbox/メモ.md" })).text);
  expect(read.sha).toBe(created.sha);
  const updated = JSON.parse((await exec(env, token, "write", { path: "Inbox/メモ.md", text: "# メモ\n二行目\n", sha: read.sha })).text);
  expect(updated).toMatchObject({ path: "Inbox/メモ.md", created: false });
  expect(github.blobs[github.files["Inbox/メモ.md"]!]).toBe("# メモ\n二行目\n");

  // 古い版（read.sha）のまま書くと、今の版を返して書かない
  const stale = await exec(env, token, "write", { path: "Inbox/メモ.md", text: "古い版からの変更", sha: read.sha });
  expect(stale.isError).toBe(true);
  expect(stale.text).toContain("changed after you read it");
  expect(stale.text).toContain(updated.sha);
  expect(github.blobs[github.files["Inbox/メモ.md"]!]).toBe("# メモ\n二行目\n");

  // 消えたノートを sha 付きで書こうとしても作り直さない
  delete github.files["Inbox/メモ.md"];
  const gone = await exec(env, token, "write", { path: "Inbox/メモ.md", text: "x", sha: updated.sha });
  expect(gone).toEqual({ isError: true, text: expect.stringContaining("no longer exists") });
  expect(github.files["Inbox/メモ.md"]).toBeUndefined();
  expect(github.commits).toHaveLength(2);
});

test("探す: 多くの語に当たったノートが先頭、total は当たった全件、sort=new は更新日の新しい順。更新日が取れなくても探せる", async () => {
  const env = await makeEnv();
  const github = fakeGitHub();
  const { tokens } = await connect(env);
  const token = tokens.access_token;
  await exec(env, token, "write", { path: "古い.md", text: "# 古い\nalpha beta\n" });
  await exec(env, token, "write", { path: "新しい.md", text: "# 新しい\nalpha\n" });
  await exec(env, token, "write", { path: "両方.md", text: "# 両方\nBeta-ALPHA の話\n" });
  github.dates = { "古い.md": "2026-01-01T00:00:00Z", "新しい.md": "2026-12-01T00:00:00Z", "両方.md": "2026-06-01T00:00:00Z" };

  // 語を分けて、全部に当たった両方と古いが、1語だけの新しいより前（区切りと大文字小文字は同じ扱い）
  const byMatch = JSON.parse((await exec(env, token, "search", { query: "alpha beta" })).text);
  expect(byMatch).toMatchObject({ total: 3, sort: "relevance" });
  expect(byMatch.results.map((r: { path: string }) => r.path).slice(0, 2).sort()).toEqual(["両方.md", "古い.md"]);
  expect(byMatch.results[2]).toMatchObject({ path: "新しい.md", matched: 1, updated: "2026-12-01T00:00:00Z" });
  expect(byMatch).not.toHaveProperty("more");

  // 件数の上限に当たったら、全件の数と残りを示す
  const capped = JSON.parse((await exec(env, token, "search", { query: "alpha beta", limit: 2 })).text);
  expect(capped).toMatchObject({ total: 3, more: 1 });
  expect(capped.results).toHaveLength(2);

  // 新しい順
  const byNew = JSON.parse((await exec(env, token, "search", { query: "alpha beta", sort: "new" })).text);
  expect(byNew.results.map((r: { path: string }) => r.path)).toEqual(["新しい.md", "両方.md", "古い.md"]);
  expect(byNew).toMatchObject({ sort: "new", sorted_among: 3, dated: 3 });

  // 履歴の問い合わせが失敗しても、関連順で返す（日付なし）
  github.dates = false;
  const noDates = JSON.parse((await exec(env, token, "search", { query: "alpha beta", sort: "new" })).text);
  expect(noDates).toMatchObject({ total: 3, dated: 0 });
  expect(noDates.results[0]).not.toHaveProperty("updated");

  // 利用上限（200 のまま errors で返る）でも、検索は返す
  github.dates = "limited";
  const limited = await exec(env, token, "search", { query: "alpha beta", sort: "new" });
  expect(limited.isError).toBe(false);
  expect(JSON.parse(limited.text)).toMatchObject({ total: 3, dated: 0 });

  // 制御文字の入った名前が1つ混ざっても、ほかのノートの更新日は取れる（名前だけ日付なし）
  github.dates = { "古い.md": "2026-01-01T00:00:00Z", "新しい.md": "2026-12-01T00:00:00Z", "両方.md": "2026-06-01T00:00:00Z" };
  github.files["タブ\t入り.md"] = "d".repeat(40);
  github.blobs["d".repeat(40)] = "# タブ\nalpha beta\n";
  const odd = JSON.parse((await exec(env, token, "search", { query: "alpha beta", sort: "new" })).text);
  expect(odd).toMatchObject({ total: 4, dated: 3 });
  expect(odd.results.map((r: { path: string }) => r.path)).toEqual(["新しい.md", "両方.md", "古い.md", "タブ\t入り.md"]);

  const bad = await exec(env, token, "search", { query: "alpha", sort: "oldest" });
  expect(bad.isError).toBe(true);
});

test("読む・探す・書くの返事に、Web 版でノートを開く URL を添える。開けない名前と、WEB_URL の上書き", async () => {
  const env = await makeEnv();
  fakeGitHub();
  const { tokens } = await connect(env);
  const token = tokens.access_token;

  // 書く: 空白や日本語は % で包み、.md は付けない。返ったとおりに読み直せる
  const created = JSON.parse((await exec(env, token, "write", { path: "Inbox/新しい 考え", text: "# 考え\n" })).text);
  expect(created.web).toBe("https://rootlore.app/v/Inbox/%E6%96%B0%E3%81%97%E3%81%84%20%E8%80%83%E3%81%88");
  // 書き換えにも付く
  const updated = JSON.parse((await exec(env, token, "write", { path: "Inbox/新しい 考え", text: "# 考え\n2\n", sha: created.sha })).text);
  expect(updated.web).toBe(created.web);

  // 画面が別のページとして読む名前（# を含む、拡張子に見える終わり）は、書けても URL は付けない
  const hash = JSON.parse((await exec(env, token, "write", { path: "Inbox/案#1", text: "x" })).text);
  expect(hash).toMatchObject({ path: "Inbox/案#1.md", created: true });
  expect(hash).not.toHaveProperty("web");
  const readHash = JSON.parse((await exec(env, token, "read", { path: "Inbox/案#1" })).text);
  expect(readHash).not.toHaveProperty("web");
  const found = JSON.parse((await exec(env, token, "search", { query: "x", prefix: "Inbox/案" })).text);
  expect(found.results).toHaveLength(1);
  expect(found.results[0]).not.toHaveProperty("web");

  // WEB_URL で基準を変えられる（末尾の / は無視）
  const local = { ...env, WEB_URL: "http://127.0.0.1:8790/" } as Env;
  const read = JSON.parse((await exec(local, token, "read", { path: "買い物" })).text);
  expect(read.web).toBe("http://127.0.0.1:8790/v/%E8%B2%B7%E3%81%84%E7%89%A9");
});

test("書き込み: 隠しフォルダ・Library/・リポジトリの外には書かない", async () => {
  const env = await makeEnv();
  const github = fakeGitHub();
  const { tokens } = await connect(env);
  for (const path of [".obsidian/workspace.md", ".claude/skills/x/SKILL.md", "Library/Std/a.md", "../other.md", "a//b.md", "a:b.md", "Inbox/Idea.MD"]) {
    const res = await exec(env, tokens.access_token, "write", { path, text: "x" });
    expect(res.isError, path).toBe(true);
  }
  expect(github.commits).toEqual([]);
});

test("書き込み: MCP からは .obsidian/ と添付に書けない（obsidianConfig を渡しても）", async () => {
  const env = await makeEnv();
  const github = fakeGitHub();
  const { tokens } = await connect(env);
  for (const path of [".obsidian/app.json", ".obsidian/plugins/x/main.js", ".obsidian/snippets/a.css", "board.canvas", "画像/a.PNG", "a.pdf.MD"]) {
    const res = await exec(env, tokens.access_token, "write", { path, text: "x", obsidianConfig: true });
    expect(res.isError, path).toBe(true);
  }
  expect(github.commits).toEqual([]);
  // 添付の名前を渡しても、.md を足したノートになる（画像そのものは書けない）
  const note = JSON.parse((await exec(env, tokens.access_token, "write", { path: "画像/a.png", text: "x" })).text);
  expect(note.path).toBe("画像/a.png.md");
  expect(Object.keys(github.files).every((path) => path.endsWith(".md"))).toBe(true);
});

test("書き込み: GitHub が途中で失敗したら、保存されたか分からないと返し、もう一度書かせない", async () => {
  const env = await makeEnv();
  const github = fakeGitHub();
  const { tokens } = await connect(env);
  github.commitFails = true;
  const res = await exec(env, tokens.access_token, "write", { path: "新しい.md", text: "x" });
  expect(res).toEqual({ isError: true, text: expect.stringContaining("couldn't confirm whether the note was saved") });
});

test("同意の画面で「読むだけ」を選んだ接続は、読めるが書けない", async () => {
  const env = await makeEnv();
  const github = fakeGitHub();
  const { tokens } = await connect(env, { readonly: true });
  expect(tokens.scope).toBe("notes:read");
  const list = await rpc(env, tokens.access_token, "tools/list");
  expect(list.body.result.tools[0]).toMatchObject({ name: "rootlore_exec", annotations: { readOnlyHint: true } });
  expect(list.body.result.tools[0].description).toContain("read-only");

  expect((await exec(env, tokens.access_token, "list", {})).isError).toBe(false);
  const write = await exec(env, tokens.access_token, "write", { path: "新しい.md", text: "x" });
  expect(write).toEqual({ isError: true, text: expect.stringContaining("can only read notes") });
  expect((await exec(env, tokens.access_token, "describe", { command: "write" })).isError).toBe(true);
  const caps = JSON.parse((await exec(env, tokens.access_token, "capabilities", {})).text);
  expect(caps.commands.map((c: { command: string }) => c.command)).toEqual(["search", "read", "list"]);
  expect(caps.notice).toContain("can only read notes");
  expect(github.commits).toEqual([]);
});

test("help・capabilities・describe で使い方を案内し、引数の誤りや知らないコマンドは文で返す", async () => {
  const env = await makeEnv();
  fakeGitHub();
  const { tokens } = await connect(env);
  const token = tokens.access_token;

  const help = JSON.parse((await exec(env, token, "help")).text);
  expect(help.discovery).toEqual(["help", "capabilities", "describe"]);
  expect(help.commands).toEqual(["search", "read", "list", "write"]);
  expect(help.scopes).toEqual(["notes:read", "notes:write"]);

  const caps = JSON.parse((await exec(env, token, "capabilities", {})).text);
  expect(caps.commands).toContainEqual(expect.objectContaining({ command: "write", side_effect: "write", required_scope: "notes:write" }));
  expect(caps.notice).toBeUndefined();

  const described = JSON.parse((await exec(env, token, "describe", { command: "write" })).text);
  expect(described.input_schema.required).toEqual(["path", "text"]);
  expect(described.example.command).toBe("write");

  const bad = await exec(env, token, "search", { query: "", extra: 1 });
  expect(bad.isError).toBe(true);
  expect(bad.text).toContain("describe");
  const badSha = await exec(env, token, "write", { path: "a.md", text: "x", sha: "not-a-sha" });
  expect(badSha.isError).toBe(true);

  // 前の道具の名前や、オブジェクトの組み込みの名前はコマンドにならない
  for (const name of ["search_notes", "toString", "__proto__", "constructor"]) {
    const res = await exec(env, token, name, {});
    expect(res, name).toEqual({ isError: true, text: expect.stringContaining("No such command") });
  }
  expect((await exec(env, token, "describe", { command: "toString" })).isError).toBe(true);
});

test("権限は同意の画面で決まる。AI アプリがトークンの要求で notes:read だけを求めても、書き込みは落ちない", async () => {
  const env = await makeEnv();
  fakeGitHub();
  const { go, clientId, tokens } = await connect(env, { tokenScope: "notes:read" });
  expect(tokens.scope).toBe("notes:read notes:write");
  const refreshed = await go("/.auth/mcp/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId, scope: "notes:read" }),
  });
  expect(((await refreshed.json()) as { scope: string }).scope).toBe("notes:read notes:write");
});

test("書き込み: GitHub の利用上限に当たったら、保存されていないと分かる文で返す", async () => {
  const env = await makeEnv();
  const github = fakeGitHub();
  const { tokens } = await connect(env);
  github.limited = true;
  const res = await exec(env, tokens.access_token, "write", { path: "新しい.md", text: "x" });
  expect(res).toEqual({ isError: true, text: expect.stringContaining("利用上限") });
  expect(github.commits).toEqual([]);
  // GraphQL の上限は 200 のまま errors で返る
  github.limited = false;
  github.graphqlLimited = true;
  const graphql = await exec(env, tokens.access_token, "write", { path: "新しい.md", text: "x" });
  expect(graphql).toEqual({ isError: true, text: expect.stringContaining("利用上限") });
  expect(github.commits).toEqual([]);
});

test("書き込み: ブランチが進み続けてコミットを断られたら、保存されていないと返す", async () => {
  const env = await makeEnv();
  const github = fakeGitHub();
  const { tokens } = await connect(env);
  github.headMoves = true;
  const res = await exec(env, tokens.access_token, "write", { path: "新しい.md", text: "x" });
  expect(res).toEqual({ isError: true, text: expect.stringContaining("nothing was changed") });
  expect(github.files["新しい.md"]).toBeUndefined();

  // GitHub がコミットを権限で断った（4xx）ときも、保存されていないと分かる
  github.headMoves = false;
  github.commitDenied = true;
  const denied = await exec(env, tokens.access_token, "write", { path: "新しい.md", text: "x" });
  expect(denied).toEqual({ isError: true, text: expect.stringContaining("nothing was changed") });
  expect(github.files["新しい.md"]).toBeUndefined();
});

test("「読むだけ」の接続は、更新で notes:write を求めても書けるようにならない", async () => {
  const env = await makeEnv();
  fakeGitHub();
  const { go, clientId, tokens } = await connect(env, { readonly: true, tokenScope: "notes:read notes:write" });
  expect(tokens.scope).toBe("notes:read");
  const refreshed = await go("/.auth/mcp/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId, scope: "notes:read notes:write" }),
  });
  const body = (await refreshed.json()) as { scope?: string; access_token?: string; error?: string };
  // ライブラリは grant の外の scope を落とす（断らない）。書けるようにはならない
  expect(refreshed.status).toBe(200);
  expect(body.scope).toBe("notes:read");
  const write = await exec(env, body.access_token!, "write", { path: "新しい.md", text: "x" });
  expect(write).toEqual({ isError: true, text: expect.stringContaining("can only read notes") });
});
