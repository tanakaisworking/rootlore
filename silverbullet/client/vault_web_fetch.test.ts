import { afterEach, expect, test, vi } from "vitest";
import { githubApiFetch, loginUrl } from "./vault_web_fetch.ts";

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

afterEach(() => vi.unstubAllGlobals());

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
