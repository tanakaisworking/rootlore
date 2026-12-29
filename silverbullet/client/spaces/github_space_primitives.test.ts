import { afterEach, expect, test, vi } from "vitest";
import { MemoryKvPrimitives } from "../data/memory_kv_primitives.ts";
import { DataStoreSpacePrimitives } from "./datastore_space_primitives.ts";
import { ConfirmedMissingError } from "../vault_web_missing_note.ts";
import { GitHubSpacePrimitives } from "./github_space_primitives.ts";

const repo = { owner: "o", repo: "r", branch: "main" };

function setup(files: Record<string, string>) {
  const tree = Object.entries(files).map(([path, text], i) => ({
    path,
    type: "blob",
    sha: `sha${i}`,
    size: new TextEncoder().encode(text).byteLength,
  }));
  tree.push({ path: ".obsidian/app.json", type: "blob", sha: "x", size: 2 });
  const bySha = new Map(tree.map((t, i) => [t.sha, Object.values(files)[i]]));
  let etag = '"e1"';
  const calls: string[] = [];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const path = url.replace("http://h/api/gh", "");
    calls.push(`${init?.method ?? "GET"} ${path}`);
    if (url === "http://h/_base_fs/manifest.json") {
      return Response.json([
        {
          name: "Library/Std/Config.md",
          size: 3,
          created: 1,
          lastModified: 1,
          contentType: "text/markdown",
          perm: "ro",
        },
      ]);
    }
    if (path.startsWith("/repos/o/r/git/trees/main")) {
      const headers = init?.headers as Record<string, string>;
      if (headers["If-None-Match"] === etag) {
        return new Response(null, { status: 304 });
      }
      return Response.json(
        { truncated: false, tree },
        { headers: { ETag: etag } },
      );
    }
    if (path === "/graphql") {
      const { shas } = JSON.parse(init!.body as string) as { shas: string[] };
      const repository: Record<string, unknown> = {};
      for (const [i, sha] of shas.entries()) {
        const text = bySha.get(sha);
        repository[`b${i}`] = sha === "sha1"
          ? { text: null, isBinary: false, isTruncated: true, byteSize: 9 }
          : {
            text,
            isBinary: false,
            isTruncated: false,
            byteSize: new TextEncoder().encode(text!).byteLength,
          };
      }
      return Response.json({ data: { repository } });
    }
    const blob = path.match(/^\/repos\/o\/r\/git\/blobs\/(\w+)$/);
    if (blob) return new Response(bySha.get(blob[1]));
    return new Response("nope", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("navigator", { onLine: true });
  const kv = new MemoryKvPrimitives();
  const local = new DataStoreSpacePrimitives(new MemoryKvPrimitives());
  const gh = new GitHubSpacePrimitives(
    "http://h/api/gh",
    "http://h/_base_fs",
    repo,
    kv,
    local,
  );
  /** GitHub にファイルを足す（CLI・MCP・ほかの端末で書いたのと同じ） */
  const add = (path: string, text: string) => {
    const sha = `sha-${path}`;
    tree.push({ path, type: "blob", sha, size: new TextEncoder().encode(text).byteLength });
    bySha.set(sha, text);
    etag = `"e${tree.length}"`;
  };
  return { gh, calls, kv, local, add };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("lists notes, hides dot folders, overlays Library/Std", async () => {
  const { gh } = setup({ "a.md": "A", "img/p.png": "PNG" });
  const names = (await gh.fetchFileList()).map((f) => f.name).sort();
  expect(names).toEqual(["Library/Std/Config.md", "a.md", "img/p.png"]);
  const meta = await gh.getFileMeta("a.md");
  expect(meta.perm).toBe("ro");
  expect(meta.contentType).toBe("text/markdown");
});

test("reads notes in one GraphQL batch, falls back to REST when truncated", async () => {
  const { gh, calls } = setup({
    "a.md": "A",
    "big.md": "truncated",
    "c.md": "日本語",
  });
  await gh.fetchFileList();
  const texts = await Promise.all(
    ["a.md", "big.md", "c.md"].map(async (p) =>
      new TextDecoder().decode((await gh.readFile(p)).data)
    ),
  );
  expect(texts).toEqual(["A", "truncated", "日本語"]);
  expect(calls.filter((c) => c === "POST /graphql")).toHaveLength(1);
  expect(calls).toContain("GET /repos/o/r/git/blobs/sha1");
  expect(gh.stats.graphqlRequests).toBe(1);
});

test("keeps lastModified stable while the blob is unchanged, reuses tree on 304", async () => {
  const { gh } = setup({ "a.md": "A" });
  const first = await gh.fetchFileList();
  const second = await gh.fetchFileList();
  const lm = (files: typeof first) =>
    files.find((f) => f.name === "a.md")!.lastModified;
  expect(lm(second)).toBe(lm(first));
  expect(gh.stats.tree304).toBe(1);
});

test("does not prefetch notes the local store already has", async () => {
  const { gh, local, calls } = setup({ "a.md": "A" });
  const [meta] = (await gh.fetchFileList()).filter((f) => f.name === "a.md");
  await gh.readFile("a.md");
  await local.writeFile("a.md", new TextEncoder().encode("A"), meta);
  calls.length = 0;
  await gh.fetchFileList();
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).not.toContain("POST /graphql");
});

test("a note added on GitHub after the last sync opens without another sync", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { gh, add } = setup({ "a.md": "A" });
    await gh.fetchFileList();
    // 同期の直後は、開くのでなければ聞き直さない（一覧はいま取ったばかり）
    vi.advanceTimersByTime(1);
    await expect(gh.getFileMeta("missing.md")).rejects.toThrow("Not found");
    expect(gh.stats.treeRequests).toBe(1);

    vi.advanceTimersByTime(5_000);
    add("1_Projects/ai-closet-for-engineers.md", "# 新しいノート");
    const { data } = await gh.readFile("1_Projects/ai-closet-for-engineers.md");
    expect(new TextDecoder().decode(data)).toBe("# 新しいノート");
    expect((await gh.getFileMeta("1_Projects/ai-closet-for-engineers.md")).size).toBeGreaterThan(0);
    expect(gh.stats.treeRequests).toBe(2);

    // 無いページを続けて開いても、数秒のうちは GitHub に聞き直さない
    await expect(gh.getFileMeta("missing.md")).rejects.toThrow("Not found");
    await expect(gh.getFileMeta("missing2.md")).rejects.toThrow("Not found");
    expect(gh.stats.treeRequests).toBe(2);
    // 隠しフォルダは一覧に出さないので、聞き直さない
    vi.advanceTimersByTime(5_000);
    await expect(gh.getFileMeta(".obsidian/app.json")).rejects.toThrow("Not found");
    expect(gh.stats.treeRequests).toBe(2);

    // 一覧が変わっていなければ 304。聞き直した時刻は残るので、すぐには聞き直さない
    await expect(gh.getFileMeta("missing3.md")).rejects.toThrow("Not found");
    expect(gh.stats.treeRequests).toBe(3);
    expect(gh.stats.tree304).toBe(1);
    await expect(gh.getFileMeta("missing4.md")).rejects.toThrow("Not found");
    expect(gh.stats.treeRequests).toBe(3);
  } finally {
    vi.useRealTimers();
  }
});

test("a read during a running list refresh waits for its result", async () => {
  const { gh, add } = setup({ "a.md": "A" });
  await gh.fetchFileList();
  add("b.md", "B");
  // 同期が一覧を取り直している途中に、足されたばかりのノートを開く（聞き直しの間隔の内側）
  const listing = gh.fetchFileList();
  await expect(gh.getFileMeta("b.md")).resolves.toMatchObject({ name: "b.md" });
  await listing;
  expect(gh.stats.treeRequests).toBe(2);
});

test("a failed recheck is a failure, not Not found, and the next read asks again", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { gh, add } = setup({ "a.md": "A" });
    await gh.fetchFileList();
    vi.advanceTimersByTime(1);
    const ok = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async () => new Response("busy", { status: 502 })));
    await expect(gh.readFile("new.md")).rejects.toThrow("GitHub tree: 502");
    vi.stubGlobal("fetch", ok);
    // 失敗の直後でも、開き直せば聞き直す
    add("new.md", "N");
    await expect(gh.readFile("new.md")).resolves.toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

test("opening a note asks again even just after a sync, and names a folder's files", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    const { gh, add } = setup({ "a.md": "A" });
    await gh.fetchFileList();
    vi.advanceTimersByTime(1);
    add("Fresh/b.md", "B");
    await expect(gh.readFile("Fresh/b.md")).resolves.toBeDefined();
    const error = await gh.readFile("Fresh.md").catch((e) => e);
    expect(error).toBeInstanceOf(ConfirmedMissingError);
    expect(error.folderFiles).toEqual(["Fresh/b.md"]);
  } finally {
    vi.useRealTimers();
  }
});

test("refreshes an expired token once and retries the requests", async () => {
  const { gh, calls } = setup({ "a.md": "hello" });
  const realFetch = globalThis.fetch as unknown as (
    url: string,
    init?: RequestInit,
  ) => Promise<Response>;
  let refreshed = false;
  let refreshCalls = 0;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (url === "http://h/.auth/refresh") {
      refreshCalls++;
      refreshed = true;
      return new Response(null, { status: 204 });
    }
    if (url.startsWith("http://h/api/gh") && !refreshed) {
      return Response.json({ error: "refresh" }, { status: 401 });
    }
    return realFetch(url, init);
  });
  const files = await gh.fetchFileList();
  expect(files.map((f) => f.name)).toContain("a.md");
  expect(refreshCalls).toBe(1);
  expect(calls.some((c) => c.startsWith("GET /repos/o/r/git/trees/main"))).toBe(true);
});

test("does not refresh when the login is gone", async () => {
  const { gh } = setup({ "a.md": "hello" });
  let refreshCalls = 0;
  vi.stubGlobal("fetch", async (url: string) => {
    if (url === "http://h/.auth/refresh") refreshCalls++;
    if (url === "http://h/_base_fs/manifest.json") return Response.json([]);
    return Response.json({ error: "login" }, { status: 401 });
  });
  await expect(gh.fetchFileList()).rejects.toThrow();
  expect(refreshCalls).toBe(0);
});

// --- まだ GitHub に繋いでいないときの見本（デモ） ---

function demoSetup() {
  const manifest = [
    { name: "Library/Std/Config.md", size: 3, created: 1, lastModified: 1, contentType: "text/markdown", perm: "ro" },
    { name: "Library/Std/Rootlore/Demo/ja/はじめに.md", size: 5, created: 1, lastModified: 1, contentType: "text/markdown", perm: "ro" },
    { name: "Library/Std/Rootlore/Demo/ja/デモ/計画.md", size: 5, created: 1, lastModified: 1, contentType: "text/markdown", perm: "ro" },
    { name: "Library/Std/Rootlore/Demo/en/Getting started.md", size: 5, created: 1, lastModified: 1, contentType: "text/markdown", perm: "ro" },
    { name: "Library/Std/Rootlore/Demo/en/Demo/Plan.md", size: 5, created: 1, lastModified: 1, contentType: "text/markdown", perm: "ro" },
  ];
  const texts: Record<string, string> = {
    "Library/Std/Rootlore/Demo/ja/はじめに.md": "にほんご",
    "Library/Std/Rootlore/Demo/ja/デモ/計画.md": "けいかく",
    "Library/Std/Rootlore/Demo/en/Getting started.md": "english",
    "Library/Std/Rootlore/Demo/en/Demo/Plan.md": "plan",
  };
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/manifest.json")) return Response.json(manifest);
    const path = url.replace("http://h/_base_fs/", "");
    const decoded = decodeURIComponent(path);
    return texts[decoded] === undefined ? new Response("nope", { status: 404 }) : new Response(texts[decoded]);
  });
  vi.stubGlobal("navigator", { onLine: true });
  const gh = new GitHubSpacePrimitives(
    "http://h/api/gh",
    "http://h/_base_fs",
    { owner: "", repo: "", branch: "", disconnected: true },
    new MemoryKvPrimitives(),
    new DataStoreSpacePrimitives(new MemoryKvPrimitives()),
  );
  return gh;
}

test("まだ繋いでいないときは、日本語の画面なら日本語の見本を出す", async () => {
  const gh = demoSetup();
  gh.setUiLanguage("ja");
  const names = (await gh.fetchFileList()).map((f) => f.name);
  expect(names).toContain("はじめに.md");
  expect(names).toContain("デモ/計画.md");
  // 英語の見本は出さない（標準ライブラリの一覧には入っているが、見本としては出さない）
  expect(names.some((n) => n.includes("/Rootlore/Demo/en/"))).toBe(false);
  expect(names.some((n) => n === "Getting started.md")).toBe(false);
  // 標準ライブラリは今までどおり
  expect(names).toContain("Library/Std/Config.md");
});

test("英語の画面なら、英語の見本を出す", async () => {
  const gh = demoSetup();
  gh.setUiLanguage("en");
  const names = (await gh.fetchFileList()).map((f) => f.name);
  expect(names).toContain("Getting started.md");
  expect(names).toContain("Demo/Plan.md");
  expect(names.some((n) => n.includes("/Rootlore/Demo/ja/"))).toBe(false);
  expect(names.some((n) => n === "はじめに.md")).toBe(false);
});

test("見本の本文は、一覧に出した名前で読める", async () => {
  const gh = demoSetup();
  gh.setUiLanguage("ja");
  const { data, meta } = await gh.readFile("はじめに.md");
  expect(new TextDecoder().decode(data)).toBe("にほんご");
  expect(meta.name).toBe("はじめに.md");
  // 一覧の名前でも、メタ情報が取れる
  expect((await gh.getFileMeta("デモ/計画.md")).name).toBe("デモ/計画.md");
});

test("繋いだあとは、見本を出さない", async () => {
  const gh = demoSetup();
  gh.setUiLanguage("ja");
  // 繋いだ状態に切り替える（GitHub の一覧は空）
  vi.stubGlobal("fetch", async (url: string) => {
    if (url.endsWith("/manifest.json")) {
      return Response.json([
        { name: "Library/Std/Config.md", size: 3, created: 1, lastModified: 1, contentType: "text/markdown", perm: "ro" },
        // 実際の同梱の一覧には、見本のファイルも入っている
        { name: "Library/Std/Rootlore/Demo/ja/はじめに.md", size: 5, created: 1, lastModified: 1, contentType: "text/markdown", perm: "ro" },
        { name: "Library/Std/Rootlore/Demo/en/Getting started.md", size: 5, created: 1, lastModified: 1, contentType: "text/markdown", perm: "ro" },
      ]);
    }
    if (url.includes("/git/trees/")) return Response.json({ truncated: false, tree: [] }, { headers: { ETag: '"e"' } });
    // 一覧から外しても、同梱の見本の本文はパスを指定すれば読める
    if (decodeURIComponent(url).endsWith("/Library/Std/Rootlore/Demo/ja/はじめに.md")) return new Response("にほんご");
    return new Response("nope", { status: 404 });
  });
  const connected = new GitHubSpacePrimitives(
    "http://h/api/gh",
    "http://h/_base_fs",
    repo,
    new MemoryKvPrimitives(),
    new DataStoreSpacePrimitives(new MemoryKvPrimitives()),
  );
  connected.setUiLanguage("ja");
  const names = (await connected.fetchFileList()).map((f) => f.name);
  expect(names.some((n) => n.includes("/Rootlore/Demo/"))).toBe(false);
  expect(names).toContain("Library/Std/Config.md");
  // 一覧から外しても、同梱の見本はパスを指定すれば読める（直接 URL を壊さない）
  const { data } = await connected.readFile("Library/Std/Rootlore/Demo/ja/はじめに.md");
  expect(new TextDecoder().decode(data)).toBe("にほんご");
});
