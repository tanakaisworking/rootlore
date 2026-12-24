// 保存・移動・削除のあとの公開ページの追従（ShareSync）。GitHub は偽物（画像の確認だけ答える）、R2 はメモリ
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FakeBucket } from "./share_fake_bucket";
import { createShareSync, ShareStoreTimeout, type SavedNote } from "./share_sync";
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

const sync = (extra: { auto?: boolean; waitMs?: number } = {}) =>
  createShareSync({ store, actor: { token: "t", repo }, defer: (job) => void jobs.push(job), report: (kind, error) => reports.push({ kind, error }), ...extra });
const settle = async () => {
  await Promise.all(jobs.splice(0));
};
/** 時計（ミリ秒）を必ず進める。公開を作った時刻で、前のものか新しいものかを見分けるため */
const tick = () => new Promise((resolve) => setTimeout(resolve, 3));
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

// 前の公開を止める処理は、コミットや移動を送る前に済ませる（beforeCommit・beforeMove）。
// 保存の返事のあとの1回だけだと、R2 の書き込みが1回失敗したり遅れたりしただけで、新しい本文が前のリンクに出る

/** turnOff を、先頭から failures 回だけ失敗させる */
function failTurnOff(failures: number) {
  const real = store.turnOff.bind(store);
  let left = failures;
  store.turnOff = async (id: string) => {
    if (left-- > 0) throw new Error("R2 down");
    return real(id);
  };
}

test("送る前に止める: 新しく作る保存で、残った公開は、beforeCommit が返った時点で読めない", async () => {
  const stale = await share("Docs/Plan.md");
  await sync().beforeCommit(["Docs/Plan.md"]);
  // 待たずに（保存のあとの処理を待たずに）止まっている
  expect(await store.find(stale.id)).toBeNull();
  expect(await store.findByNote(KEY, "Docs/Plan.md")).toBeNull();
  expect(reports).toEqual([]);
});

test("送る前に止める: R2 が遅くても、返った時点で止まっている", async () => {
  const stale = await share("Docs/Plan.md");
  bucket.beforeHead = () => new Promise((resolve) => setTimeout(resolve, 30));
  bucket.beforePut = () => new Promise((resolve) => setTimeout(resolve, 30));
  await sync().beforeCommit(["Docs/Plan.md"]);
  bucket.beforeHead = undefined;
  bucket.beforePut = undefined;
  expect(await store.find(stale.id)).toBeNull();
});

test.each([1, 2])("送る前に止める: 止める書き込みが %i 回失敗しても、3回までやり直して止める（記録は残さない）", async (failures) => {
  const stale = await share("Docs/Plan.md");
  failTurnOff(failures);
  await sync().beforeCommit(["Docs/Plan.md"]);
  expect(await store.find(stale.id)).toBeNull();
  expect(reports).toEqual([]);
});

test("送る前に止める: 索引や meta の読み取りが1回失敗しても、やり直して止める", async () => {
  const stale = await share("Docs/Plan.md");
  let fail = true;
  const realHead = bucket.head.bind(bucket);
  bucket.head = async (key: string) => {
    if (fail) {
      fail = false;
      throw new Error("R2 down");
    }
    return realHead(key);
  };
  await sync().beforeCommit(["Docs/Plan.md"]);
  expect(await store.find(stale.id)).toBeNull();
  expect(reports).toEqual([]);
  const realGet = bucket.get.bind(bucket);
  const other = await share("Docs/Other.md");
  let failGet = true;
  bucket.get = async (key: string) => {
    if (failGet && key.endsWith("meta.json")) {
      failGet = false;
      throw new Error("R2 down");
    }
    return realGet(key);
  };
  await sync().beforeCommit(["Docs/Other.md"]);
  expect(await store.find(other.id)).toBeNull();
  expect(reports).toEqual([]);
});

test("送る前に止める: 3回とも失敗しても投げない。失敗を1回だけ記録する（ID とノート名は渡さない）", async () => {
  const stale = await share("Docs/Plan.md");
  failTurnOff(99);
  await expect(sync().beforeCommit(["Docs/Plan.md"])).resolves.toBeUndefined();
  expect(reports).toHaveLength(1);
  expect(reports[0]!.kind).toBe("stop");
  void stale;
});

test("送る前に止める: 3回失敗したあとに保存が済むと、保存のあとの処理がもう一度止める", async () => {
  const stale = await share("Docs/Plan.md");
  failTurnOff(3);
  const s = sync();
  await s.beforeCommit(["Docs/Plan.md"]);
  expect(reports).toHaveLength(1);
  s.committed([saved("Docs/Plan.md", "# New\n\nNEVER-SHARED", true)]);
  await settle();
  expect(await store.find(stale.id)).toBeNull();
  expect(bucket.dump()).not.toContain("NEVER-SHARED");
});

test("送る前に止める: 止められた場所に、保存のあとで新しく共有された公開は、保存のあとの処理が止めない", async () => {
  const stale = await share("Docs/Plan.md");
  const s = sync();
  await s.beforeCommit(["Docs/Plan.md"]);
  expect(await store.find(stale.id)).toBeNull();
  // 保存が済んだあと、持ち主が同じ場所の共有を押した（新しいリンク。GitHub の新しいノートから作られる）
  await tick();
  const fresh = await share("Docs/Plan.md");
  s.committed([saved("Docs/Plan.md", "# New", true)]);
  await settle();
  expect((await store.findByNote(KEY, "Docs/Plan.md"))?.meta.id).toBe(fresh.id);
});

test("送る前に止める: 同じ保存の何件かのうち1件の止める書き込みが失敗しても、残りは止まる", async () => {
  const a = await share("Docs/A.md");
  const b = await share("Docs/B.md");
  const real = store.turnOff.bind(store);
  let first = true;
  store.turnOff = async (id: string) => {
    if (id === a.id && first) {
      first = false;
      throw new Error("R2 down");
    }
    return real(id);
  };
  await sync().beforeCommit(["Docs/A.md", "Docs/B.md"]);
  expect(await store.find(a.id)).toBeNull();
  expect(await store.find(b.id)).toBeNull();
});

test("送る前に止める: 共有できない場所（ノートでないファイル）だけの保存では、R2 に何もしない", async () => {
  const find = vi.spyOn(store, "findByPaths");
  await sync().beforeCommit(["image.png", "Docs/data.json"]);
  await sync().beforeCommit([]);
  await sync().beforeMove("Docs/photo.png", false);
  expect(find).not.toHaveBeenCalled();
  expect(bucket.lists).toBe(0);
});

test("送る前に止める: 共有していない場所の新しいノートは、何も止めず、ほかの公開も動かさない", async () => {
  const other = await share("Docs/Other.md");
  await sync().beforeCommit(["Docs/Unshared.md"]);
  expect((await store.findByNote(KEY, "Docs/Other.md"))?.meta.id).toBe(other.id);
  expect(reports).toEqual([]);
});

test("送る前に止める: 別のリポジトリの同じ名前の公開は止めない", async () => {
  const other = await store.create({
    ownerId: "1", ownerLogin: "alice", repo: repoKey({ owner: "acme", repo: "other" }), path: "Docs/Plan.md",
    content: { sha: "a".repeat(40), sourceAt: 1000, title: "Other", lang: "en", skipped: {} }, html: () => "<p>other repo</p>", assets: () => [],
  });
  if (other.status === "busy") throw new Error("busy");
  await sync().beforeCommit(["Docs/Plan.md"]);
  await sync().beforeMove("Docs/Plan.md", false);
  await sync().beforeMove("Docs", true);
  expect(await store.find(other.meta.id)).not.toBeNull();
});

test("送る前に止める: 移動先に残った公開は、beforeMove が返った時点で読めない。移動元の公開は動かさない", async () => {
  const stale = await share("R4.md");
  const source = await share("Private.md");
  await sync().beforeMove("R4.md", false);
  expect(await store.find(stale.id)).toBeNull();
  expect((await store.findByNote(KEY, "Private.md"))?.meta.id).toBe(source.id);
  expect(reports).toEqual([]);
});

test("送る前に止める: フォルダごとの移動で、移動先の下に残った公開は止まる。外の公開は動かさない", async () => {
  const stale = await share("New/A.md");
  const deep = await share("New/Sub/B.md");
  const near = await share("Newer/C.md");
  const source = await share("Old/D.md");
  await sync().beforeMove("New", true);
  expect(await store.find(stale.id)).toBeNull();
  expect(await store.find(deep.id)).toBeNull();
  // 名前が前方一致するだけのフォルダ、移動元は止めない
  expect((await store.findByNote(KEY, "Newer/C.md"))?.meta.id).toBe(near.id);
  expect((await store.findByNote(KEY, "Old/D.md"))?.meta.id).toBe(source.id);
});

test.each([1, 2])("送る前に止める: 移動でも、止める書き込みが %i 回失敗しても、やり直して止める", async (failures) => {
  const stale = await share("R4.md");
  failTurnOff(failures);
  await sync().beforeMove("R4.md", false);
  expect(await store.find(stale.id)).toBeNull();
  expect(reports).toEqual([]);
});

test("送る前に止める: 移動で3回失敗しても投げない。記録して、移動のあとの処理がもう一度止める", async () => {
  const stale = await share("R4.md");
  const moving = await share("Private.md");
  failTurnOff(3);
  const s = sync();
  await expect(s.beforeMove("R4.md", false)).resolves.toBeUndefined();
  expect(reports.map((r) => r.kind)).toEqual(["stop"]);
  s.moved("Private.md", "R4.md", false);
  await settle();
  expect(await store.find(stale.id)).toBeNull();
  expect((await store.findByNote(KEY, "R4.md"))?.meta.id).toBe(moving.id);
});

test("送る前に止めた移動先は、移動のあとの処理がもう一度止めない（そのあいだに共有された新しい公開を守る）", async () => {
  const s = sync();
  const stale = await share("R4.md");
  await s.beforeMove("R4.md", false);
  expect(await store.find(stale.id)).toBeNull();
  await tick();
  const fresh = await share("R4.md");
  s.moved("Private.md", "R4.md", false);
  await settle();
  expect(await store.find(fresh.id)).not.toBeNull();
});

test("送る前に止めた移動先に、移動のあとで共有された公開があっても、それは残し、付け替えるほうを止める（1つのノートに2本のリンクにしない）", async () => {
  const s = sync();
  const stale = await share("R4.md");
  const moving = await share("Private.md");
  await s.beforeMove("R4.md", false);
  expect(await store.find(stale.id)).toBeNull();
  await tick();
  const fresh = await share("R4.md");
  s.moved("Private.md", "R4.md", false);
  await settle();
  expect(await store.find(moving.id)).toBeNull();
  expect((await store.findByNote(KEY, "R4.md"))?.meta.id).toBe(fresh.id);
  expect((await store.listRepo(KEY)).map((m) => m.id)).toEqual([fresh.id]);
});

test("フォルダの移動でも同じ。付け替える先に、移動のあとで共有された公開があれば、付け替えるほうを止める。ほかの公開は守る", async () => {
  const s = sync();
  await share("New/Old.md");
  const moving = await share("Old/A.md");
  await s.beforeMove("New", true);
  await tick();
  const clash = await share("New/A.md");
  const other = await share("New/Fresh.md");
  s.moved("Old", "New", true);
  await settle();
  expect(await store.find(moving.id)).toBeNull();
  expect(await store.find(other.id)).not.toBeNull();
  expect((await store.findByNote(KEY, "New/A.md"))?.meta.id).toBe(clash.id);
});

test("送る前に止める: 墓標は書けて、後片付けで失敗しても、見つけた公開をやり直す（失敗を見落とさず、索引を残さない）", async () => {
  const stale = await share("Docs/Plan.md");
  const realList = bucket.list.bind(bucket);
  let fail = true;
  bucket.list = async (options: any) => {
    if (fail && String(options?.prefix).startsWith("s/" + stale.id + "/")) {
      fail = false;
      throw new Error("R2 list down");
    }
    return realList(options);
  };
  await sync().beforeCommit(["Docs/Plan.md"]);
  expect(fail).toBe(false);
  expect(reports).toEqual([]);
  // 本文・画像・索引まで消えている（次に共有を押すと「もう一度」にならない）
  expect(bucket.keys("s/" + stale.id + "/").filter((k) => !k.endsWith("meta.json"))).toEqual([]);
  expect(bucket.noteIndexes()).toEqual([]);
  expect(bucket.keys("u/")).toEqual([]);
});

// 置き場（R2）を待つ時間には上限がある。過ぎたら保存と移動は続け、あとから届いた返事は、新しい公開に触らない

/** 条件に合う R2 の操作を、open を呼ぶまで返さない（操作が効くのも、そのとき） */
function holdStore(match: (op: string, key: string, value?: any) => boolean = () => true) {
  let open = () => {};
  const gate = new Promise<void>((resolve) => (open = resolve));
  for (const op of ["get", "head", "put", "delete", "list"] as const) {
    const real = (bucket[op] as (...args: any[]) => Promise<any>).bind(bucket);
    (bucket as any)[op] = async (first: any, ...rest: any[]) => {
      if (match(op, typeof first === "string" ? first : String(first?.prefix ?? first), rest[0])) await gate;
      return real(first, ...rest);
    };
  }
  return () => open();
}
const elapsed = async (job: Promise<unknown>) => {
  const begun = performance.now();
  await job;
  return performance.now() - begun;
};

test.each([
  ["新規保存", (s: ReturnType<typeof sync>) => s.beforeCommit(["Docs/Plan.md"])],
  ["21件以上の新規保存", (s: ReturnType<typeof sync>) => s.beforeCommit(Array.from({ length: 25 }, (_, i) => "Docs/" + i + ".md"))],
  ["移動", (s: ReturnType<typeof sync>) => s.beforeMove("Docs/Plan.md", false).then(() => s.moved("A.md", "Docs/Plan.md", false))],
  ["フォルダの移動", (s: ReturnType<typeof sync>) => s.beforeMove("Docs", true).then(() => s.moved("Old", "Docs", true))],
])("置き場が返事をしなくても、%s は合わせて上限の時間だけ待って進む。stop として1回だけ記録する", async (_name, act) => {
  const open = holdStore();
  expect(await elapsed(act(sync({ waitMs: 60 })))).toBeLessThan(200);
  expect(reports.map((r) => r.kind)).toEqual(["stop"]);
  expect(reports[0]!.error).toBeInstanceOf(ShareStoreTimeout);
  open();
  await settle();
  expect(reports).toHaveLength(1);
});

test("上限は、送る前の試行と付け替えを合わせた長さ。確かめ直しで何度呼ばれても延びない", async () => {
  await share("A.md");
  // 1つ1つの返事は上限より早いが、足すと超える
  for (const op of ["get", "head", "put", "delete", "list"] as const) {
    const real = (bucket[op] as (...args: any[]) => Promise<any>).bind(bucket);
    (bucket as any)[op] = async (...args: any[]) => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return real(...args);
    };
  }
  const s = sync({ waitMs: 100 });
  const took = await elapsed(
    (async () => {
      for (let i = 0; i < 3; i++) await s.beforeMove("B.md", false);
      await s.moved("A.md", "B.md", false);
    })(),
  );
  expect(took).toBeLessThan(250);
  await settle();
  // 待ちきれなかった付け替えも、返事のあとに済む
  expect(await store.findByNote(KEY, "B.md")).not.toBeNull();
});

test("上限を過ぎて届いた探した結果で、保存のあとに共有された新しい公開を止めない", async () => {
  const open = holdStore((op, key) => op === "head" && key.startsWith("x/"));
  const s = sync({ waitMs: 20 });
  await s.beforeCommit(["Docs/Plan.md"]);
  const fresh = await share("Docs/Plan.md");
  s.committed([saved("Docs/Plan.md", "# New", true)]);
  open();
  await settle();
  expect((await store.findByNote(KEY, "Docs/Plan.md"))?.meta.id).toBe(fresh.id);
});

test("上限を過ぎたあとの保存の処理は、前の公開だけを止める", async () => {
  const stale = await share("Docs/Plan.md");
  const open = holdStore((op, key) => op === "head" && key.startsWith("x/"));
  const s = sync({ waitMs: 20 });
  await s.beforeCommit(["Docs/Plan.md"]);
  expect(await store.find(stale.id)).not.toBeNull();
  s.committed([saved("Docs/Plan.md", "# New\n\nNEVER-SHARED", true)]);
  open();
  await settle();
  expect(await store.find(stale.id)).toBeNull();
  expect(bucket.dump()).not.toContain("NEVER-SHARED");
});

test("止める処理の後片付けが上限を過ぎて届いても、そのあいだに同じ場所で共有された新しい公開を壊さない", async () => {
  const stale = await share("Docs/Plan.md");
  // 索引を手放す書き込みだけが返ってこない
  const open = holdStore((op, key, value) => op === "put" && key.startsWith("x/") && value.length === 0);
  const s = sync({ waitMs: 20 });
  await s.beforeCommit(["Docs/Plan.md"]);
  expect(await store.find(stale.id)).toBeNull();
  const fresh = await share("Docs/Plan.md");
  s.committed([saved("Docs/Plan.md", "# New", true)]);
  open();
  await settle();
  expect((await store.findByNote(KEY, "Docs/Plan.md"))?.meta.id).toBe(fresh.id);
  expect(await store.page((await store.find(fresh.id))!.meta)).toBe("<p>old body</p>");
});

test("付け替えが上限を過ぎて遅れ、そのあいだに移動先で共有されても、新しいリンク1本だけが残る", async () => {
  const moving = await share("A.md");
  const s = sync({ waitMs: 20 });
  await s.beforeMove("B.md", false);
  const open = holdStore((op, key) => op === "put" && key === "s/" + moving.id + "/meta.json");
  await s.moved("A.md", "B.md", false);
  expect(reports.map((r) => r.kind)).toEqual(["move"]);
  const fresh = await share("B.md");
  open();
  await settle();
  expect(await store.find(moving.id)).toBeNull();
  expect((await store.listRepo(KEY)).map((m) => m.id)).toEqual([fresh.id]);
  expect((await store.findByNote(KEY, "B.md"))?.meta.id).toBe(fresh.id);
});

// 移動の返事の直後に続けて操作したとき。moved を待った時点（= 返事の時点）で、付け替えが済んでいる
test("移動の直後: 返事の時点で、公開は新しい場所にあり、元の場所には無い", async () => {
  const moving = await share("A.md");
  const s = sync();
  await s.beforeMove("B.md", false);
  await s.moved("A.md", "B.md", false);
  expect((await store.findByNote(KEY, "B.md"))?.meta.id).toBe(moving.id);
  expect(await store.findByNote(KEY, "A.md")).toBeNull();
});

test("移動の直後: 移動先を消して（アプリでも外でも）同じ場所に新しいノートを作ると、前の公開は止まる", async () => {
  const moving = await share("A.md");
  const s = sync();
  await s.beforeMove("B.md", false);
  await s.moved("A.md", "B.md", false);
  await sync().beforeCommit(["B.md"]);
  expect(await store.find(moving.id)).toBeNull();
});

test("移動の直後: 元の場所に新しいノートを作っても、移動したノートの公開は続く", async () => {
  const moving = await share("A.md");
  const s = sync();
  await s.beforeMove("B.md", false);
  await s.moved("A.md", "B.md", false);
  const next = sync();
  await next.beforeCommit(["A.md"]);
  next.committed([saved("A.md", "# New", true)]);
  await settle();
  expect((await store.findByNote(KEY, "B.md"))?.meta.id).toBe(moving.id);
});

test("移動の直後: フォルダの中のノートも、返事の時点で付け替わっている。古い索引が残っていても1回だけ", async () => {
  const a = await share("Old/A.md");
  const b = await share("Old/Sub/B.md");
  const s = sync();
  await s.beforeMove("New", true);
  await s.moved("Old", "New", true);
  expect((await store.findByNote(KEY, "New/A.md"))?.meta.id).toBe(a.id);
  expect((await store.findByNote(KEY, "New/Sub/B.md"))?.meta.id).toBe(b.id);
  expect(bucket.noteIndexes()).toHaveLength(2);
  expect(reports).toEqual([]);
});

test("削除のあとの処理が遅れても、同じ場所で作り直して共有された新しい公開は止めない", async () => {
  const open = holdStore((op, key) => op === "head" && key.startsWith("x/"));
  sync().deleted("Docs/Plan.md");
  await tick();
  const fresh = await share("Docs/Plan.md");
  open();
  await settle();
  expect((await store.findByNote(KEY, "Docs/Plan.md"))?.meta.id).toBe(fresh.id);
});

test("画像の移動では、R2 に何もしない", async () => {
  const touched = (["get", "head", "put", "list", "delete"] as const).map((name) => vi.spyOn(bucket, name));
  const s = sync();
  await s.beforeMove("img/b.png", false);
  await s.moved("img/a.png", "img/b.png", false);
  await settle();
  for (const spy of touched) expect(spy).not.toHaveBeenCalled();
});
