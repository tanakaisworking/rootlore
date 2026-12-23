// 保存・移動・削除のあとの公開ページの追従（ShareSync）。GitHub は偽物（画像の確認だけ答える）、R2 はメモリ
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakeBucket } from "./share_fake_bucket";
import { createShareSync, type SavedNote } from "./share_sync";
import { repoKey, ShareStore } from "./share_store";

const repo = { owner: "Acme", repo: "Docs", branch: "main" };
const KEY = repoKey(repo);
const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const saved = (path: string, text: string, created = false): SavedNote => ({ path, content: b64(text), sha: "e".repeat(40), created });

let bucket: FakeBucket;
let store: ShareStore;
let jobs: Promise<unknown>[];
let reports: { kind: string; error: unknown }[];

beforeEach(() => {
  bucket = new FakeBucket();
  store = new ShareStore(bucket);
  jobs = [];
  reports = [];
  // 画像の確認（GraphQL）には「何も無い」と答える
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: { repository: {} } })));
});
afterEach(() => vi.unstubAllGlobals());

const sync = (extra: { auto?: boolean } = {}) =>
  createShareSync({ store, actor: { token: "t", repo }, defer: (job) => void jobs.push(job), report: (kind, error) => reports.push({ kind, error }), ...extra });
const settle = async () => {
  await Promise.all(jobs.splice(0));
};
async function share(path: string, text = "# Old\n\nold body") {
  const result = await store.create({
    ownerId: "1",
    ownerLogin: "alice",
    repo: KEY,
    path,
    content: { sha: "a".repeat(40), sourceAt: 1000, title: "Old", lang: "en", skipped: {} },
    html: () => "<p>old body</p>",
    assets: () => [],
  });
  if (result.status === "busy") throw new Error("busy");
  void text;
  return result.meta;
}

test("保存すると、公開中のノートだけ公開ページが新しくなる（日本語も崩れない）", async () => {
  const meta = await share("Docs/Plan.md");
  await share("Docs/Other.md");
  const writes = bucket.puts.length;
  sync().committed([saved("Docs/Plan.md", "# 計画\n\n新しい本文です。"), saved("Docs/Unshared.md", "# x")]);
  await settle();
  const found = (await store.find(meta.id))!;
  expect(await store.page(found.meta)).toContain("新しい本文です。");
  expect(found.meta.title).toBe("計画");
  expect(found.meta.lang).toBe("ja");
  expect(found.meta.sha).toBe("e".repeat(40));
  // 共有していないノートでは、何も書かない
  expect(bucket.puts.length).toBeGreaterThan(writes);
  expect(bucket.dump()).not.toContain("Unshared");
  expect(reports).toEqual([]);
});

test("まとめて保存しても、1件ごとに順番を譲る。保存の返事は、写しの更新より先に返る", async () => {
  const paths = ["Docs/A.md", "Docs/B.md", "Docs/C.md", "Docs/D.md"];
  for (const path of paths) await share(path);
  const base = bucket.puts.length;
  // 譲る = 25ms のタイマーを1回挟む。件数分（最初の1件の前にも）挟まれることを数える
  const timers = vi.spyOn(globalThis, "setTimeout");
  sync().committed(paths.map((p) => saved(p, "# 新しい\n\n本文")));
  // 呼び出しの時点では、まだ何も書いていない（返事は更新を待たない）
  expect(bucket.puts.length).toBe(base);
  await settle();
  const yields = timers.mock.calls.filter(([, delay]) => delay === 25).length;
  timers.mockRestore();
  expect(yields).toBeGreaterThanOrEqual(paths.length);
  for (const path of paths) expect(await store.page((await store.findByNote(KEY, path))!.meta)).toContain("本文");
  expect(reports).toEqual([]);
});

test(".md 以外・公開できないパスの保存は、R2 を読みも書きもしない", async () => {
  await share("Docs/Plan.md");
  bucket.puts = [];
  bucket.lists = 0;
  const get = vi.spyOn(bucket, "head");
  sync().committed([saved("Docs/pic.png", "x"), saved(".obsidian/app.json", "{}"), saved("Library/a.md", "x")]);
  await settle();
  expect(bucket.puts).toEqual([]);
  expect(get).not.toHaveBeenCalled();
});

test("更新に失敗しても例外は外に出ず、公開ページに古い印が付き、種類だけが報告される。次の保存で直る", async () => {
  const meta = await share("Docs/Plan.md");
  vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 502 })));
  sync().committed([saved("Docs/Plan.md", "# T\n\n![a](a.png)")]);
  await settle();
  expect((await store.find(meta.id))!.meta.stale).toBe(true);
  expect(await store.page((await store.find(meta.id))!.meta)).toBe("<p>old body</p>");
  expect(reports.map((r) => r.kind)).toEqual(["update"]);
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: { repository: {} } })));
  sync().committed([saved("Docs/Plan.md", "# T2\n\nfixed")]);
  await settle();
  const after = (await store.find(meta.id))!.meta;
  expect(after.stale).toBe(false);
  expect(await store.page(after)).toContain("fixed");
});

test("R2 が落ちていても、保存の側に例外を返さない", async () => {
  await share("Docs/Plan.md");
  bucket.head = async () => {
    throw new Error("r2 down");
  };
  expect(() => sync().committed([saved("Docs/Plan.md", "# x")])).not.toThrow();
  await settle();
  expect(reports.map((r) => r.kind)).toEqual(["update"]);
});

test("手動の設定（auto: false）では、保存しても公開ページは変えず、古い印だけ付ける", async () => {
  const meta = await share("Docs/Plan.md");
  sync({ auto: false }).committed([saved("Docs/Plan.md", "# New\n\nnew body")]);
  await settle();
  const found = (await store.find(meta.id))!;
  expect(found.meta.stale).toBe(true);
  expect(await store.page(found.meta)).toBe("<p>old body</p>");
});

test("名前の変更・移動ではリンクが同じ。フォルダごとの移動も追従する", async () => {
  const a = await share("Old/A.md");
  const b = await share("Old/Sub/B.md");
  const c = await share("Keep/C.md");
  sync().moved("Old/A.md", "New/A2.md", false);
  await settle();
  expect((await store.findByNote(KEY, "New/A2.md"))?.meta.id).toBe(a.id);
  expect(await store.findByNote(KEY, "Old/A.md")).toBeNull();
  sync().moved("Old", "Moved", true);
  await settle();
  expect((await store.findByNote(KEY, "Moved/Sub/B.md"))?.meta.id).toBe(b.id);
  expect((await store.findByNote(KEY, "Keep/C.md"))?.meta.id).toBe(c.id);
  expect(reports).toEqual([]);
});

test("消したノートは、公開をやめる。本文は残らない", async () => {
  const meta = await share("Docs/Plan.md");
  sync().deleted("Docs/Plan.md");
  await settle();
  expect(await store.find(meta.id)).toBeNull();
  expect(bucket.dump()).not.toContain("old body");
  // 公開していないノートを消しても何も起きない
  sync().deleted("Docs/Nothing.md");
  await settle();
  expect(reports).toEqual([]);
});

test("別のリポジトリの同じ名前のノートには触れない", async () => {
  const other = await store.create({
    ownerId: "1", ownerLogin: "alice", repo: repoKey({ owner: "acme", repo: "other" }), path: "Docs/Plan.md",
    content: { sha: "a".repeat(40), sourceAt: 1000, title: "Other", lang: "en", skipped: {} }, html: () => "<p>other repo</p>", assets: () => [],
  });
  if (other.status === "busy") throw new Error("busy");
  sync().committed([saved("Docs/Plan.md", "# Mine")]);
  sync().deleted("Docs/Plan.md");
  await settle();
  expect(await store.page((await store.find(other.meta.id))!.meta)).toBe("<p>other repo</p>");
});

test("新しく作る保存は、同じ場所の前のノートの公開を止める（更新はしない）", async () => {
  const meta = await share("Docs/Plan.md");
  sync().committed([saved("Docs/Plan.md", "# New\n\nNEVER-SHARED", true)]);
  await settle();
  expect(await store.find(meta.id)).toBeNull();
  expect(await store.findByNote(KEY, "Docs/Plan.md")).toBeNull();
  expect(bucket.dump()).not.toContain("NEVER-SHARED");
  expect(bucket.keys("s/").filter((k) => k.endsWith("page.html"))).toEqual([]);
  expect(reports).toEqual([]);
});

test("名前の変更で、移動先に前の公開が残っていたら止める（共有していないノートが前のリンクに出ない）", async () => {
  const stale = await share("R4.md");
  sync().moved("Private.md", "R4.md", false);
  await settle();
  expect(await store.find(stale.id)).toBeNull();
  expect(await store.findByNote(KEY, "R4.md")).toBeNull();
  expect(reports).toEqual([]);
});

test("公開中のノートを、前の公開が残る場所へ移すと、前の公開を止めてから付け替える（1ノート1リンク）", async () => {
  const a = await share("R5a.md");
  const b = await share("R5b.md");
  sync().moved("R5a.md", "R5b.md", false);
  await settle();
  expect(await store.find(b.id)).toBeNull();
  expect((await store.findByNote(KEY, "R5b.md"))?.meta.id).toBe(a.id);
  expect((await store.listRepo(KEY)).map((m) => m.id)).toEqual([a.id]);
  expect(bucket.dump()).not.toContain("R5b-old");
});

test("フォルダごとの移動で、1件の後始末が失敗しても、残りの付け替えは続く", async () => {
  const stale = await share("New/A.md");
  const moving = await share("Old/B.md");
  const realTurnOff = store.turnOff.bind(store);
  store.turnOff = async (id: string) => {
    if (id === stale.id) throw new Error("R2 down");
    return realTurnOff(id);
  };
  sync().moved("Old", "New", true);
  await settle();
  expect((await store.findByNote(KEY, "New/B.md"))?.meta.id).toBe(moving.id);
  expect(reports).toHaveLength(1);
  expect(reports[0]!.kind).toBe("move");
});

test("フォルダごとの移動でも、移動先の下に残っていた公開は止める", async () => {
  const moving = await share("Old/A.md");
  const stale = await share("New/A.md");
  const unrelated = await share("Keep/C.md");
  sync().moved("Old", "New", true);
  await settle();
  expect(await store.find(stale.id)).toBeNull();
  expect((await store.findByNote(KEY, "New/A.md"))?.meta.id).toBe(moving.id);
  expect((await store.findByNote(KEY, "Keep/C.md"))?.meta.id).toBe(unrelated.id);
});
