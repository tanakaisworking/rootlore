import { afterEach, expect, test, vi } from "vitest";
import { githubApiFetch, loginUrl, refreshUrl, setRefreshFailureReporter } from "./vault_web_fetch.ts";

const api = "https://app.example/api/gh";

function stubServer(refreshResult: "ok" | "login") {
  let fresh = false;
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(url);
    if (url.endsWith("/.auth/refresh")) {
      await new Promise((r) => setTimeout(r, 5));
      if (refreshResult === "login") {
        return Response.json({ error: "login" }, { status: 401 });
      }
      fresh = true;
      return new Response(null, { status: 204 });
    }
    return fresh
      ? Response.json({ ok: true })
      : Response.json({ error: "refresh" }, { status: 401 });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setRefreshFailureReporter(undefined);
});

test("concurrent expired calls refresh once and both succeed", async () => {
  const calls = stubServer("ok");
  const [a, b] = await Promise.all([
    githubApiFetch(api, "/x"),
    githubApiFetch(api, "/y"),
  ]);
  expect([a.status, b.status]).toEqual([200, 200]);
  expect(calls.filter((c) => c.endsWith("/.auth/refresh"))).toHaveLength(1);
});

test("a rejected refresh is returned as a login error", async () => {
  stubServer("login");
  const res = await githubApiFetch(api, "/x");
  expect(res.status).toBe(401);
  expect(await res.json()).toEqual({ error: "login" });
});

test("writes carry the repository this page has open, so another tab's switch can't redirect them", async () => {
  const seen: (string | null)[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    seen.push(new Headers(init.headers).get("X-Rootlore-Repo"));
    return Response.json({});
  });
  vi.stubGlobal("client", { bootConfig: { githubRepo: { owner: "me", repo: "notes", branch: "main" } } });
  await githubApiFetch(api, "/commit", { method: "POST", headers: { "Content-Type": "application/json" } });
  await githubApiFetch(api, "/move", { method: "POST" });
  await githubApiFetch(api, "/repos/me/notes/commits");
  expect(seen).toEqual(["me/notes", "me/notes", null]);
});

test("the login URL carries the open note so sign-in can come back to it", () => {
  expect(loginUrl("https://app.example/v/Projects/sample-note")).toBe("/.auth?return=%2Fv%2FProjects%2Fsample-note");
  expect(loginUrl("https://app.example/v/%E3%83%95%E3%82%A9%E3%83%AB%E3%83%80/%E3%83%A1%E3%83%A2#top")).toBe(
    "/.auth?return=" + encodeURIComponent("/v/%E3%83%95%E3%82%A9%E3%83%AB%E3%83%80/%E3%83%A1%E3%83%A2#top"),
  );
  // ホームや /v/ の外、読めない URL は、ただのログイン
  expect(loginUrl("https://app.example/v/")).toBe("/.auth");
  expect(loginUrl("https://app.example/other")).toBe("/.auth");
  expect(loginUrl(undefined)).toBe("/.auth");
  expect(loginUrl("not a url")).toBe("/.auth");
  expect(loginUrl("https://app.example/v/" + "a".repeat(5000))).toBe("/.auth");
});

test("an ended session sends the page to sign-in with the open note as the place to come back to", async () => {
  const assign = vi.fn();
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", { href: "https://app.example/v/Projects/sample-note", assign });
  stubServer("login");
  await githubApiFetch(api, "/x");
  expect(assign).toHaveBeenCalledWith("/.auth?return=%2Fv%2FProjects%2Fsample-note");
});

test("from the Service Worker, each open page is sent to sign-in with its own note", async () => {
  const a = vi.fn();
  const b = vi.fn();
  vi.stubGlobal("clients", {
    matchAll: async () => [
      { url: "https://app.example/v/Projects/sample-note", navigate: a },
      { url: "https://app.example/v/", navigate: b },
    ],
  });
  stubServer("login");
  await githubApiFetch(api, "/x");
  await vi.waitFor(() => expect(b).toHaveBeenCalled());
  expect(a).toHaveBeenCalledWith("/.auth?return=%2Fv%2FProjects%2Fsample-note");
  expect(b).toHaveBeenCalledWith("/.auth");
});

test("saving an edit does not leave the page for sign-in", async () => {
  const assign = vi.fn();
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", { href: "https://app.example/v/Projects/sample-note", assign });
  stubServer("login");
  await githubApiFetch(api, "/commit", {}, { redirectToLogin: false });
  expect(assign).not.toHaveBeenCalled();
});

// 画面は /v/ の下にあり、apiBase も /v/api/gh。ログインの口は根にだけある
const appApi = "https://rootlore.app/v/api/gh";

test("refresh goes to the root /.auth/refresh even when the API is under /v/", () => {
  expect(refreshUrl(appApi)).toBe("https://rootlore.app/.auth/refresh");
  expect(refreshUrl("https://rootlore.app/api/gh")).toBe("https://rootlore.app/.auth/refresh");
  expect(refreshUrl("http://127.0.0.1:37420/api/gh")).toBe("http://127.0.0.1:37420/.auth/refresh");
  expect(refreshUrl("/v/api/gh")).toBe("/.auth/refresh");
});

test("under /v/, an expired token is refreshed at the root and the call is retried", async () => {
  let fresh = false;
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push(`${init?.method ?? "GET"} ${url}`);
    if (url === "https://rootlore.app/.auth/refresh" && init?.method === "POST") {
      fresh = true;
      return new Response(null, { status: 204 });
    }
    if (url.includes("/.auth/")) return new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } });
    return fresh ? Response.json({ ok: true }) : Response.json({ error: "refresh" }, { status: 401 });
  });
  const res = await githubApiFetch(appApi, "/repos/me/notes");
  expect(res.status).toBe(200);
  expect(calls).toEqual([
    "GET https://rootlore.app/v/api/gh/repos/me/notes",
    "GET https://rootlore.app/v/api/gh/repos/me/notes",
    "POST https://rootlore.app/.auth/refresh",
    "GET https://rootlore.app/v/api/gh/repos/me/notes",
  ]);
});

test("under /v/, a rejected refresh sends the page to sign-in and back to the open note", async () => {
  const assign = vi.fn();
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", { href: "https://rootlore.app/v/Projects/sample-note", assign });
  const refreshes: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/.auth/refresh")) {
      refreshes.push(url);
      return Response.json({ error: "login" }, { status: 401 });
    }
    return Response.json({ error: "refresh" }, { status: 401 });
  });
  const res = await githubApiFetch(appApi, "/repos/me/notes");
  expect(await res.json()).toEqual({ error: "login" });
  expect(refreshes).toEqual(["https://rootlore.app/.auth/refresh"]);
  expect(assign).toHaveBeenCalledWith("/.auth?return=%2Fv%2FProjects%2Fsample-note");
});

test("a refresh that never reaches the server is not taken as success: the call stays 401 and is not resent", async () => {
  const assign = vi.fn();
  vi.stubGlobal("window", {});
  vi.stubGlobal("location", { href: "https://rootlore.app/v/Projects/sample-note", assign });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  const report = vi.fn();
  setRefreshFailureReporter(report);
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(url);
    // 更新の口の代わりに画面の HTML が返ってくる（以前の 302 で起きていたこと）
    if (url.endsWith("/.auth/refresh")) return new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } });
    return Response.json({ error: "refresh" }, { status: 401 });
  });
  const res = await githubApiFetch(appApi, "/repos/me/notes");
  expect(res.status).toBe(401);
  expect(await res.json()).toEqual({ error: "refresh" });
  expect(calls.filter((c) => c.includes("/api/gh/"))).toHaveLength(2);
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("status 200") }));
  expect(assign).not.toHaveBeenCalled();
});

test("a refresh the server could not finish for now (GitHub unreachable) or a network failure is not reported", async () => {
  const report = vi.fn();
  setRefreshFailureReporter(report);
  for (const refresh of [
    async () => Response.json({ error: "refresh" }, { status: 401 }),
    async () => {
      throw new TypeError("Failed to fetch");
    },
  ]) {
    vi.stubGlobal("fetch", async (url: string) =>
      url.endsWith("/.auth/refresh") ? refresh() : Response.json({ error: "refresh" }, { status: 401 }),
    );
    const res = await githubApiFetch(appApi, "/repos/me/notes");
    expect(await res.json()).toEqual({ error: "refresh" });
  }
  expect(report).not.toHaveBeenCalled();
});

test("the sign-in-again URL skips the sign-in page and still comes back to the open page", () => {
  expect(loginUrl("https://rootlore.app/v/Projects/sample-note", "/.auth/login")).toBe(
    "/.auth/login?return=%2Fv%2FProjects%2Fsample-note",
  );
  expect(loginUrl(undefined, "/.auth/login")).toBe("/.auth/login");
});

test("writes carry their route (web or app) as provenance; other calls and bodies are left alone", async () => {
  const sent: (string | undefined)[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(init.body as string | undefined);
    return Response.json({ ok: true });
  });
  const json = { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ path: "a.md", baseSha: "x" }) };
  await githubApiFetch(api, "/delete", json);
  expect(JSON.parse(sent.pop()!)).toEqual({ path: "a.md", baseSha: "x", provenance: { via: "web" } });
  // デスクトップアプリの画面（Tauri）では app
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  await githubApiFetch(api, "/commit", { ...json, body: JSON.stringify({ files: [] }) });
  expect(JSON.parse(sent.pop()!)).toEqual({ files: [], provenance: { via: "app" } });
  vi.unstubAllGlobals();
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    sent.push(init.body as string | undefined);
    return Response.json({ ok: true });
  });
  // すでにある provenance、JSON でない本文、読み取りの呼び出しはそのまま
  await githubApiFetch(api, "/move", { ...json, body: JSON.stringify({ provenance: { via: "cli" } }) });
  expect(JSON.parse(sent.pop()!)).toEqual({ provenance: { via: "cli" } });
  await githubApiFetch(api, "/commit", { ...json, body: "not json" });
  expect(sent.pop()).toBe("not json");
  await githubApiFetch(api, "/graphql", json);
  expect(JSON.parse(sent.pop()!)).toEqual({ path: "a.md", baseSha: "x" });
});
