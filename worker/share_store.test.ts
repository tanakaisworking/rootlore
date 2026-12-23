import { beforeEach, describe, expect, test, vi } from "vitest";
import { FakeBucket } from "./share_fake_bucket";
import { ShareStore, repoKey, type Content, type NewAsset } from "./share_store";

const REPO = repoKey({ owner: "Acme", repo: "Docs" });
const content = (over: Partial<Content> = {}): Content => ({ sha: "a".repeat(40), sourceAt: 1000, title: "T", lang: "en", skipped: {}, ...over });
const png = (id: string): NewAsset => ({ id, type: "image/png", bytes: 3, src: "img/" + id + ".png", oid: "b".repeat(40), data: new Uint8Array([1, 2, 3]) });

let bucket: FakeBucket;
let store: ShareStore;
beforeEach(() => {
  bucket = new FakeBucket();
  store = new ShareStore(bucket);
});

async function create(path = "Plan.md", over: { assets?: NewAsset[]; ownerId?: string; repo?: string; html?: string } = {}) {
  const result = await store.create({
    ownerId: over.ownerId ?? "42",
    ownerLogin: "alice",
    repo: over.repo ?? REPO,
    path,
    content: content(),
    html: () => over.html ?? "<p>body</p>",
    assets: () => over.assets ?? [],
  });
  if (result.status === "busy") throw new Error("busy");
  return result;
}

describe("公開する", () => {
  test("ID は22文字の乱数で、ノート名・リポジトリ名・持ち主の名前をキーに含まない", async () => {
    const { meta } = await create("Secret Folder/Plan.md");
    expect(meta.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    for (const key of bucket.keys("s/")) expect(key).not.toMatch(/Secret|Plan|acme|docs|alice/i);
    for (const key of bucket.keys()) expect(key).not.toMatch(/Secret|Plan|alice/i);
    expect((await store.find(meta.id))?.meta.path).toBe("Secret Folder/Plan.md");
  });

  test("同じノートをもう一度オンにしても、リンクは増えない", async () => {
    const first = await create();
    const second = await create();
    expect(second.status).toBe("exists");
    expect(second.meta.id).toBe(first.meta.id);
    expect(bucket.keys("s/").filter((k) => k.endsWith("meta.json"))).toHaveLength(1);
  });

  test("作っている最中に別の操作が来ても、リンクは1つのまま（先の索引を横取りしない）", async () => {
    let injected: unknown;
    bucket.beforePut = async (key) => {
      // 1つ目が画像を置いている最中（索引は取ってあるが meta はまだ無い）に、2つ目が来る
      if (key.startsWith("s/") && key.includes("/a/") && !injected) {
        injected = await store.create({
          ownerId: "43",
          ownerLogin: "bob",
          repo: REPO,
          path: "Plan.md",
          content: content(),
          html: () => "<p>second</p>",
          assets: () => [],
        });
      }
    };
    const first = await create("Plan.md", { assets: [png("A".repeat(16))] });
    bucket.beforePut = undefined;
    expect(first.status).toBe("created");
    expect(injected).toEqual({ status: "busy" });
    expect(bucket.keys("s/").filter((k) => k.endsWith("meta.json"))).toHaveLength(1);
    expect((await store.findByNote(REPO, "Plan.md"))?.meta.id).toBe(first.meta.id);
  });

  test("作っている最中の索引は、一覧を引いても消されない", async () => {
    let listed: unknown;
    bucket.beforePut = async (key) => {
      // 画像を置いている最中（索引は取ってあるが meta は無い）に、リポジトリと持ち主の一覧を引く
      if (key.includes("/a/") && listed === undefined) listed = [await store.listRepo(REPO), await store.listOwner("42")];
    };
    const first = await create("Plan.md", { assets: [png("A".repeat(16))] });
    bucket.beforePut = undefined;
    expect(listed).toEqual([[], []]);
    expect(first.status).toBe("created");
    expect(bucket.keys("x/")).toHaveLength(1);
    expect((await store.findByNote(REPO, "Plan.md"))?.meta.id).toBe(first.meta.id);
  });

  test("作っている間に索引を奪われていたら、公開せずに片付けて busy を返す", async () => {
    let stolen = false;
    bucket.beforePut = async (key) => {
      if (key.endsWith("meta.json") && !stolen) {
        stolen = true;
        const index = bucket.keys("x/")[0]!;
        bucket.beforePut = undefined;
        await bucket.put(index, new Uint8Array(0), { customMetadata: { id: "z".repeat(22), path: "Plan.md", repo: REPO, ownerId: "43", claimedAt: new Date().toISOString() } });
      }
    };
    const result = await store.create({ ownerId: "42", ownerLogin: "alice", repo: REPO, path: "Plan.md", content: content(), html: () => "<p>a</p>", assets: () => [] });
    bucket.beforePut = undefined;
    expect(result).toEqual({ status: "busy" });
    expect(await store.listOwner("42")).toEqual([]);
    expect(bucket.keys("x/")).toHaveLength(1);
    for (const key of bucket.keys("s/").filter((k) => k.endsWith("meta.json"))) expect(await bucket.get(key).then((o: any) => o.json())).toMatchObject({ state: "off" });
  });

  test("オフの索引を掃除するとき、一覧を取ってから別の ID に取り直されていたら消さない", async () => {
    const first = await create("Plan.md");
    // meta だけをオフの墓標にして、索引が残った状態にする
    await bucket.put("s/" + first.meta.id + "/meta.json", JSON.stringify({ v: 1, id: first.meta.id, state: "off", ownerId: "42", offAt: new Date().toISOString() }));
    let swapped = false;
    bucket.beforeHead = async (key) => {
      if (key.startsWith("x/") && !swapped) {
        swapped = true;
        await bucket.put(key, new TextEncoder().encode("z".repeat(22)), { customMetadata: { id: "z".repeat(22), path: "Plan.md", repo: REPO, ownerId: "43", claimedAt: new Date().toISOString() } });
      }
    };
    expect(await store.listRepo(REPO)).toEqual([]);
    bucket.beforeHead = undefined;
    expect(swapped).toBe(true);
    expect(bucket.keys("x/")).toHaveLength(1);
    expect((await bucket.head(bucket.keys("x/")[0]!)).customMetadata.id).toBe("z".repeat(22));
  });

  test("一覧の掃除が遅れて届いても、そのあいだに同じ場所で始まった新しい公開の索引を消さない", async () => {
    const old = await create("Plan.md");
    await bucket.put("s/" + old.meta.id + "/meta.json", JSON.stringify({ v: 1, id: old.meta.id, state: "off", ownerId: "42", offAt: new Date().toISOString() }));
    let fresh: Awaited<ReturnType<typeof create>> | undefined;
    for (const op of ["put", "delete"] as const) {
      const real = (bucket[op] as (...args: any[]) => Promise<any>).bind(bucket);
      (bucket as any)[op] = async (key: any, ...rest: any[]) => {
        // 掃除が索引に手を付ける直前に、新しい公開が始まって終わる
        if (typeof key === "string" && key.startsWith("x/") && !fresh && (op === "delete" || rest[0].length === 0)) {
          fresh = {} as never;
          fresh = await create("Plan.md");
        }
        return real(key, ...rest);
      };
    }
    await store.listRepo(REPO);
    expect(fresh?.status).toBe("created");
    expect((await store.findByNote(REPO, "Plan.md"))?.meta.id).toBe(fresh!.meta.id);
  });

  test("放棄された claim（meta が無く、十分古い）は、一覧を引くときに、残った本文・画像と一緒に片付く", async () => {
    const realDelete = bucket.delete.bind(bucket);
    // 落ちたあとは、後片付けの書き込みも届かない
    let crashed = false;
    bucket.beforePut = async (key) => {
      crashed ||= key.endsWith("meta.json");
      if (crashed) throw new Error("crash");
    };
    bucket.delete = async () => {};
    await expect(create("Plan.md", { assets: [png("A".repeat(16))] })).rejects.toThrow("crash");
    bucket.beforePut = undefined;
    bucket.delete = realDelete;
    expect(bucket.keys("x/")).toHaveLength(1);
    expect(bucket.keys("s/").length).toBeGreaterThan(0);
    expect(await store.listRepo(REPO)).toEqual([]);
    expect(bucket.keys("x/")).toHaveLength(1);
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 3 * 60_000);
      expect(await store.listRepo(REPO)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
    expect(bucket.noteIndexes()).toEqual([]);
    expect(bucket.keys("s/")).toEqual([]);
  });

  test("オフの墓標だけ書けて削除が途中で止まったものは、一覧を引くときに本文・画像も片付く", async () => {
    const first = await create("Plan.md", { assets: [png("A".repeat(16))] });
    await bucket.put("s/" + first.meta.id + "/meta.json", JSON.stringify({ v: 1, id: first.meta.id, state: "off", ownerId: "42", offAt: new Date().toISOString() }));
    expect(bucket.keys("s/").length).toBeGreaterThan(1);
    expect(await store.listOwner("42")).toEqual([]);
    expect(bucket.keys("s/")).toEqual(["s/" + first.meta.id + "/meta.json"]);
    expect(bucket.keys("u/")).toEqual([]);
  });

  test("リポジトリの一覧に、別のリポジトリの公開は出ない", async () => {
    const other = repoKey({ owner: "acme", repo: "other" });
    const a = await create("Plan.md");
    const b = await create("Plan.md", { repo: other });
    // 古い索引が別のリポジトリの ID を指したまま残った状態を作る
    const aKey = bucket.keys("x/").find((k) => bucket.objects.get(k)!.customMetadata.id === a.meta.id)!;
    const bInfo = bucket.objects.get(bucket.keys("x/").find((k) => bucket.objects.get(k)!.customMetadata.id === b.meta.id)!)!.customMetadata;
    await bucket.put(aKey, new TextEncoder().encode(b.meta.id), { customMetadata: { ...bInfo } });
    expect((await store.listRepo(REPO)).map((m) => m.id)).toEqual([]);
  });

  test("掃除の直前に公開が完成していたら、索引を消さない", async () => {
    const realDelete = bucket.delete.bind(bucket);
    // 落ちたあとは、後片付けの書き込みも届かない
    let crashed = false;
    bucket.beforePut = async (key) => {
      crashed ||= key.endsWith("meta.json");
      if (crashed) throw new Error("crash");
    };
    bucket.delete = async () => {};
    await expect(create("Plan.md")).rejects.toThrow("crash");
    bucket.beforePut = undefined;
    bucket.delete = realDelete;
    const claim = (await bucket.head(bucket.keys("x/")[0]!)).customMetadata;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 3 * 60_000);
      // 一覧を取ったあと、head の直前に、同じ ID の公開が完成する（meta と、claim の印の無い本物の索引）
      let finished = false;
      bucket.beforeHead = async (key) => {
        if (key.startsWith("x/") && !finished) {
          finished = true;
          const meta = { v: 1, id: claim.id, state: "on", ownerId: "42", ownerLogin: "alice", repo: REPO, path: "Plan.md", sha: "a".repeat(40), sourceAt: 1, title: "T", lang: "en", skipped: {}, version: "v1", assets: {}, createdAt: "x", updatedAt: "x", stale: false };
          await bucket.put("s/" + claim.id + "/meta.json", JSON.stringify(meta));
          await bucket.put(key, new TextEncoder().encode(claim.id), { customMetadata: { id: claim.id, path: "Plan.md", repo: REPO, ownerId: "42" } });
        }
      };
      await store.listRepo(REPO);
      bucket.beforeHead = undefined;
      expect(finished).toBe(true);
    } finally {
      vi.useRealTimers();
    }
    expect(bucket.keys("x/")).toHaveLength(1);
    expect(bucket.keys("s/")).toContain("s/" + claim.id + "/meta.json");
  });

  test("止まって放棄された索引（meta が無く、十分古い）は、次のオンで引き継ぐ", async () => {
    // 1つ目が画像のところで落ち、後片付けもできなかった状態（索引だけ残る）
    const realDelete = bucket.delete.bind(bucket);
    // 落ちたあとは、後片付けの書き込みも届かない
    let crashed = false;
    bucket.beforePut = async (key) => {
      crashed ||= key.includes("/a/");
      if (crashed) throw new Error("crash");
    };
    bucket.delete = async () => {};
    await expect(create("Plan.md", { assets: [png("A".repeat(16))] })).rejects.toThrow("crash");
    bucket.beforePut = undefined;
    bucket.delete = realDelete;
    expect(bucket.keys("x/")).toHaveLength(1);
    // すぐのやり直しは、作っている最中かもしれないので待たせる
    expect(await store.create({ ownerId: "42", ownerLogin: "alice", repo: REPO, path: "Plan.md", content: content(), html: () => "<p>b</p>", assets: () => [] })).toEqual({ status: "busy" });
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.now() + 3 * 60_000);
      expect((await create("Plan.md")).status).toBe("created");
    } finally {
      vi.useRealTimers();
    }
  });

  test("別のリポジトリの同じパスのノートは、別のリンクになる", async () => {
    const a = await create("Plan.md", { repo: repoKey({ owner: "acme", repo: "one" }) });
    const b = await create("Plan.md", { repo: repoKey({ owner: "acme", repo: "two" }) });
    expect(a.meta.id).not.toBe(b.meta.id);
    expect((await store.findByNote(repoKey({ owner: "acme", repo: "one" }), "Plan.md"))?.meta.id).toBe(a.meta.id);
    expect((await store.findByNote(repoKey({ owner: "acme", repo: "two" }), "Plan.md"))?.meta.id).toBe(b.meta.id);
    expect(await store.findByNote(repoKey({ owner: "acme", repo: "three" }), "Plan.md")).toBeNull();
  });

  test("本文と画像が読める。meta に載っていない画像 ID は読めない", async () => {
    const { meta } = await create("Plan.md", { assets: [png("A".repeat(16))] });
    expect(await store.page(meta)).toBe("<p>body</p>");
    expect((await store.asset(meta, "A".repeat(16)))?.info.type).toBe("image/png");
    expect(await store.asset(meta, "B".repeat(16))).toBeNull();
    expect(await store.asset(meta, "../meta.json")).toBeNull();
    expect(await store.asset(meta, "__proto__")).toBeNull();
  });

  test("作りかけで失敗したら、読めるものも残らない", async () => {
    bucket.beforePut = async (key) => {
      if (key.endsWith("page.html")) throw new Error("boom");
    };
    await expect(create()).rejects.toThrow("boom");
    bucket.beforePut = undefined;
    expect(bucket.keys("s/")).toEqual([]);
    expect(bucket.noteIndexes()).toEqual([]);
    // そのあとで、同じノートをオンにできる
    expect((await create()).status).toBe("created");
  });
});

describe("オフにする", () => {
  test("墓標だけが残り、本文・画像・索引は消える。読めない", async () => {
    const { meta } = await create("Plan.md", { assets: [png("A".repeat(16))] });
    expect(await store.turnOff(meta.id)).toBe(true);
    expect(await store.find(meta.id)).toBeNull();
    expect(bucket.keys("s/")).toEqual(["s/" + meta.id + "/meta.json"]);
    expect(bucket.noteIndexes()).toEqual([]);
    expect(bucket.keys("u/")).toEqual([]);
    expect(bucket.dump()).not.toContain("body");
    expect(bucket.dump()).not.toMatch(/Plan|alice/);
    expect(await store.turnOff(meta.id)).toBe(false);
  });

  test("オンに戻すと新しい ID になり、前のリンクは読めないまま", async () => {
    const first = await create();
    await store.turnOff(first.meta.id);
    const second = await create();
    expect(second.status).toBe("created");
    expect(second.meta.id).not.toBe(first.meta.id);
    expect(await store.find(first.meta.id)).toBeNull();
    expect(await store.find(second.meta.id)).not.toBeNull();
  });

  test("片付けの途中で失敗しても、すでに読めない。もう一度オフにすると続きが済む", async () => {
    const { meta } = await create("Plan.md", { assets: [png("A".repeat(16))] });
    let failing = true;
    const original = bucket.delete.bind(bucket);
    bucket.delete = async (keys) => {
      if (failing) throw new Error("r2 down");
      return original(keys);
    };
    await expect(store.turnOff(meta.id)).rejects.toThrow("r2 down");
    expect(await store.find(meta.id)).toBeNull();
    expect(bucket.keys("s/").length).toBeGreaterThan(1);
    failing = false;
    await store.turnOff(meta.id);
    expect(bucket.keys("s/")).toEqual(["s/" + meta.id + "/meta.json"]);
  });
});

describe("更新する", () => {
  const next = (over: Partial<Content> & { html?: string; keep?: string[]; added?: NewAsset[] } = {}) => ({
    ...content({ sha: "c".repeat(40), sourceAt: 2000 }),
    html: "<p>new</p>",
    keep: [] as string[],
    added: [] as NewAsset[],
    ...over,
  });

  test("新しい本文に切り替わり、古い版と使わない画像は消える。残す画像は残る", async () => {
    const { meta } = await create("Plan.md", { assets: [png("A".repeat(16)), png("B".repeat(16))] });
    const found = (await store.find(meta.id))!;
    const result = await store.update(found, next({ keep: ["A".repeat(16)], added: [png("C".repeat(16))] }));
    expect(result.status).toBe("updated");
    const now = (await store.find(meta.id))!.meta;
    expect(await store.page(now)).toBe("<p>new</p>");
    expect(Object.keys(now.assets).sort()).toEqual(["A".repeat(16), "C".repeat(16)]);
    expect(bucket.keys("s/" + meta.id + "/a/")).toHaveLength(2);
    expect(bucket.keys("s/" + meta.id + "/").filter((k) => k.endsWith("page.html"))).toHaveLength(1);
  });

  test("保存と同時にオフにしても、公開は復活しない", async () => {
    const { meta } = await create("Plan.md", { assets: [png("A".repeat(16))] });
    const found = (await store.find(meta.id))!;
    // 更新が meta を書く直前に、オフが入る
    bucket.beforePut = async (key) => {
      if (key.endsWith("meta.json")) {
        bucket.beforePut = undefined;
        await store.turnOff(meta.id);
      }
    };
    const result = await store.update(found, next({ keep: ["A".repeat(16)], added: [png("C".repeat(16))] }));
    expect(result.status).toBe("gone");
    expect(await store.find(meta.id)).toBeNull();
    expect(bucket.keys("s/")).toEqual(["s/" + meta.id + "/meta.json"]);
    expect(bucket.dump()).not.toContain("new");
  });

  test("オフにしたあとに、古い meta で更新しても書けない", async () => {
    const { meta } = await create();
    const found = (await store.find(meta.id))!;
    await store.turnOff(meta.id);
    expect((await store.update(found, next())).status).toBe("gone");
    expect(await store.find(meta.id)).toBeNull();
    expect(bucket.keys("s/")).toEqual(["s/" + meta.id + "/meta.json"]);
  });

  test("別の更新に先を越されたら retry。もっと新しい内容があれば、古い内容では上書きしない", async () => {
    const { meta } = await create();
    const stale = (await store.find(meta.id))!;
    expect((await store.update(stale, next({ sourceAt: 3000, html: "<p>third</p>" }))).status).toBe("updated");
    expect((await store.update(stale, next({ sourceAt: 4000 }))).status).toBe("retry");
    const current = (await store.find(meta.id))!;
    expect((await store.update(current, next({ sourceAt: 2500, html: "<p>older</p>" }))).status).toBe("newer");
    expect(await store.page((await store.find(meta.id))!.meta)).toBe("<p>third</p>");
  });

  test("失敗を残し、次の更新で消える", async () => {
    const { meta } = await create();
    await store.markStale(meta.id);
    expect((await store.find(meta.id))!.meta.stale).toBe(true);
    expect((await store.listOwner("42"))[0]!.stale).toBe(true);
    await store.update((await store.find(meta.id))!, next());
    expect((await store.find(meta.id))!.meta.stale).toBe(false);
  });

  test("オフのものに stale は付けない", async () => {
    const { meta } = await create();
    await store.turnOff(meta.id);
    await store.markStale(meta.id);
    expect((await store.read(meta.id))!.stored.state).toBe("off");
  });

  test("名前の変更・移動でもリンクは同じで、新しい場所から見つかる", async () => {
    const { meta } = await create("Old/Plan.md");
    await store.relocate((await store.find(meta.id))!, "New/Plan.md");
    expect(await store.findByNote(REPO, "Old/Plan.md")).toBeNull();
    expect((await store.findByNote(REPO, "New/Plan.md"))?.meta.id).toBe(meta.id);
    expect((await store.find(meta.id))!.meta.path).toBe("New/Plan.md");
  });

  test("手放した場所の索引は空のまま残り、名前の情報を持たない。同じ場所へ戻しても、新しく公開しても使える", async () => {
    const { meta } = await create("A.md");
    expect(await store.relocate((await store.find(meta.id))!, "B.md")).toBe("moved");
    expect(bucket.noteIndexes()).toHaveLength(1);
    expect(bucket.dump()).not.toContain("A.md");
    expect(await store.relocate((await store.find(meta.id))!, "A.md")).toBe("moved");
    expect((await store.findByNote(REPO, "A.md"))?.meta.id).toBe(meta.id);
    const other = await create("B.md");
    expect(other.status).toBe("created");
    expect((await store.findByNote(REPO, "B.md"))?.meta.id).toBe(other.meta.id);
    expect((await store.listRepo(REPO)).map((m) => m.id).sort()).toEqual([meta.id, other.meta.id].sort());
  });

  test("索引を手放す書き込みが遅れて届いても、そのあいだに同じ場所で始まった新しい公開の索引を消さない", async () => {
    const old = await create("Plan.md");
    let arrive = () => {};
    const delayed = new Promise<void>((resolve) => (arrive = resolve));
    let waiting = () => {};
    const reached = new Promise<void>((resolve) => (waiting = resolve));
    const realPut = bucket.put.bind(bucket);
    bucket.put = async (key: string, value: any, options?: any) => {
      if (key.startsWith("x/") && value.length === 0) {
        waiting();
        await delayed;
      }
      return realPut(key, value, options);
    };
    const stopping = store.turnOff(old.meta.id);
    await reached;
    const fresh = await create("Plan.md");
    arrive();
    await stopping;
    expect(fresh.meta.id).not.toBe(old.meta.id);
    expect((await store.findByNote(REPO, "Plan.md"))?.meta.id).toBe(fresh.meta.id);
  });

  test.each([1, 2])("付け替え先の索引の書き込みが %i 回失敗しても、やり直して、新しい場所から見つかる", async (failures) => {
    const { meta } = await create("A.md");
    let left = failures;
    bucket.beforePut = async (key) => {
      if (key.startsWith("x/") && bucket.noteIndexes()[0] !== key && left-- > 0) throw new Error("R2 down");
    };
    expect(await store.relocate((await store.find(meta.id))!, "B.md")).toBe("moved");
    bucket.beforePut = undefined;
    expect((await store.findByNote(REPO, "B.md"))?.meta.id).toBe(meta.id);
  });

  test("付け替え先の索引を書けないままなら、失敗を記録する", async () => {
    const failed: unknown[] = [];
    store = new ShareStore(bucket, (e) => failed.push(e));
    const { meta } = await create("A.md");
    const oldKey = bucket.noteIndexes()[0]!;
    bucket.beforePut = async (key) => {
      if (key.startsWith("x/") && key !== oldKey) throw new Error("R2 down");
    };
    expect(await store.relocate((await store.find(meta.id))!, "B.md")).toBe("moved");
    expect(failed).toHaveLength(1);
  });

  test("付け替える先に、オフの公開の索引が残っていたら引き継ぐ。公開中か、作っている最中なら taken", async () => {
    const moving = await create("A.md");
    const dead = await create("B.md");
    await bucket.put("s/" + dead.meta.id + "/meta.json", JSON.stringify({ v: 1, id: dead.meta.id, state: "off", ownerId: "42", offAt: new Date().toISOString() }));
    expect(await store.relocate((await store.find(moving.meta.id))!, "B.md")).toBe("moved");
    expect((await store.findByNote(REPO, "B.md"))?.meta.id).toBe(moving.meta.id);

    const live = await create("C.md");
    expect(await store.relocate((await store.find(moving.meta.id))!, "C.md")).toBe("taken");
    expect((await store.findByNote(REPO, "C.md"))?.meta.id).toBe(live.meta.id);
  });
});

describe("探す・一覧", () => {
  test("作った人ごと、リポジトリごとに分かれる。オフになったものは出ない", async () => {
    const a = await create("A.md", { ownerId: "1" });
    const b = await create("B.md", { ownerId: "2" });
    await create("C.md", { ownerId: "1", repo: repoKey({ owner: "acme", repo: "other" }) });
    expect((await store.listOwner("1")).map((m) => m.path).sort()).toEqual(["A.md", "C.md"]);
    expect((await store.listRepo(REPO)).map((m) => m.path).sort()).toEqual(["A.md", "B.md"]);
    await store.turnOff(a.meta.id);
    expect((await store.listOwner("1")).map((m) => m.path)).toEqual(["C.md"]);
    expect((await store.listRepo(REPO)).map((m) => m.path)).toEqual(["B.md"]);
    expect(b.meta.id).toBeTruthy();
  });

  test("保存したパスが少なければ1件ずつ、多ければ一覧を1回で探す", async () => {
    const a = await create("A.md");
    await create("B.md");
    bucket.lists = 0;
    expect((await store.findByPaths(REPO, ["A.md", "Z.md"])).map((f) => f.meta.id)).toEqual([a.meta.id]);
    expect(bucket.lists).toBe(0);
    const many = Array.from({ length: 30 }, (_, i) => "N" + i + ".md").concat("A.md");
    expect((await store.findByPaths(REPO, many)).map((f) => f.meta.id)).toEqual([a.meta.id]);
    expect(bucket.lists).toBe(1);
  });

  test("移動のあとに古い索引が残っていても、21件以上の探し方は、元の場所の公開として返さない", async () => {
    const moved = await create("Old.md");
    const oldKey = bucket.noteIndexes()[0]!;
    const oldIndex = bucket.objects.get(oldKey)!;
    await store.relocate((await store.find(moved.meta.id))!, "New.md");
    bucket.objects.set(oldKey, oldIndex);
    const many = Array.from({ length: 30 }, (_, i) => "N" + i + ".md");
    expect(await store.findByPaths(REPO, [...many, "Old.md"])).toEqual([]);
    // 元の場所と今の場所の両方を頼まれても、今の場所の1件だけ
    expect((await store.findByPaths(REPO, [...many, "Old.md", "New.md"])).map((f) => f.meta.path)).toEqual(["New.md"]);
  });
});

describe("後始末の失敗", () => {
  const failDeletes = (times: number) => {
    const real = bucket.delete.bind(bucket);
    let left = times;
    bucket.delete = async (keys) => {
      if (Array.isArray(keys) && left-- > 0) throw new Error("R2 down");
      return real(keys);
    };
  };
  const pages = () => bucket.keys("s/").filter((k) => !k.endsWith("meta.json"));

  test("オフの削除が失敗しても読めない。索引は残し、失敗を記録し、もう一度オフにすると続きをやる", async () => {
    const failures: unknown[] = [];
    store = new ShareStore(bucket, (e) => failures.push(e));
    const { meta } = await create("a.md", { assets: [png("A".repeat(16))] });
    failDeletes(1);
    await expect(store.turnOff(meta.id)).rejects.toThrow("R2 down");
    expect(await store.find(meta.id)).toBeNull();
    expect(pages().length).toBeGreaterThan(0);
    expect(bucket.keys("x/")).toHaveLength(1);
    expect(bucket.keys("u/")).toHaveLength(1);
    // もう一度オフにする（墓標でも続きをやる）
    expect(await store.turnOff(meta.id)).toBe(false);
    expect(pages()).toEqual([]);
    expect(bucket.noteIndexes()).toEqual([]);
    expect(bucket.keys("u/")).toEqual([]);
  });

  test("一覧からの掃除で本文を消せなかったら、索引を残す（本文だけが見つからなくならない）。失敗は記録する", async () => {
    const failures: unknown[] = [];
    store = new ShareStore(bucket, (e) => failures.push(e));
    const { meta } = await create("a.md");
    failDeletes(1);
    await expect(store.turnOff(meta.id)).rejects.toThrow();
    failDeletes(2);
    expect(await store.listOwner("42")).toEqual([]);
    expect(pages().length).toBeGreaterThan(0);
    expect(bucket.keys("u/")).toHaveLength(1);
    expect(failures).toHaveLength(1);
    expect(await store.listRepo(REPO)).toEqual([]);
    expect(await store.listOwner("42")).toEqual([]);
    expect(await store.listRepo(REPO)).toEqual([]);
    expect(pages()).toEqual([]);
    expect(bucket.keys("u/")).toEqual([]);
    expect(bucket.noteIndexes()).toEqual([]);
  });

  test("オフに負けた更新の後始末が1回失敗しても、写しは残らない", async () => {
    const { meta } = await create("a.md");
    const found = (await store.find(meta.id))!;
    const realPut = bucket.put.bind(bucket);
    let hit = false;
    bucket.put = async (key, ...rest) => {
      // オフが先に済んだあとで、更新の本文が置かれる（遅れて来た更新）
      if (!hit && key.endsWith("page.html")) {
        hit = true;
        await store.turnOff(meta.id);
        failDeletes(1);
      }
      return realPut(key, ...rest);
    };
    const result = await store.update(found, { ...content({ sha: "b".repeat(40), sourceAt: 2000 }), html: "<p>NEW</p>", keep: [], added: [] });
    expect(result.status).toBe("gone");
    expect(hit).toBe(true);
    expect(pages()).toEqual([]);
  });

  test("オフに負けた更新の後始末が続けて失敗したら、失敗として知らせる（黙って残さない）", async () => {
    const { meta } = await create("a.md");
    const found = (await store.find(meta.id))!;
    const realPut = bucket.put.bind(bucket);
    let hit = false;
    bucket.put = async (key, ...rest) => {
      if (!hit && key.endsWith("page.html")) {
        hit = true;
        await store.turnOff(meta.id);
        failDeletes(100);
      }
      return realPut(key, ...rest);
    };
    await expect(store.update(found, { ...content({ sha: "b".repeat(40), sourceAt: 2000 }), html: "<p>NEW</p>", keep: [], added: [] })).rejects.toThrow("R2 down");
  });
});

describe("更新の索引書きが遅れても、1ノート2リンクにならない", () => {
  test("更新が meta を書いたあと、オフと再オンが先に終わっても、新しい公開の索引を上書きしない", async () => {
    const first = await create("a.md");
    const found = (await store.find(first.meta.id))!;
    const realDelete = bucket.delete.bind(bucket);
    let second: Awaited<ReturnType<typeof create>> | undefined;
    let started = false;
    bucket.delete = async (keys) => {
      if (!started) {
        started = true;
        second = await (async () => {
          await store.turnOff(first.meta.id);
          return create("a.md");
        })();
      }
      return realDelete(keys);
    };
    await store.update(found, { ...content({ sha: "b".repeat(40), sourceAt: 2000 }), html: "<p>NEW</p>", keep: [], added: [] });
    bucket.delete = realDelete;
    expect(second).toBeDefined();
    expect((await store.findByNote(REPO, "a.md"))?.meta.id).toBe(second!.meta.id);
    const live = bucket.keys("s/").filter((k) => k.endsWith("meta.json"));
    expect((await Promise.all(live.map(async (k) => (await bucket.get(k) as any).json()))).filter((m: any) => m.state === "on")).toHaveLength(1);
  });
});


describe("公開できない形になったとき（block）", () => {
  const note = { sha: "c".repeat(40), sourceAt: 2000 };

  test("公開ページを読めない状態にし、本文と画像の写しを消す。同じ ID で、直して保存すればまた読める", async () => {
    const { meta } = await create("Plan.md", { assets: [png("A".repeat(16))], html: "<p>OLD_BODY</p>" });
    const found = (await store.find(meta.id))!;
    const result = await store.block(found, note, { reason: "comment", line: 7 });
    expect(result.status).toBe("blocked");
    // 公開側は読めない（findReadable は無し）。持ち主の画面のための meta は残り、理由を持つ
    expect(await store.findReadable(meta.id)).toBeNull();
    expect((await store.find(meta.id))?.meta.blocked).toEqual({ reason: "comment", line: 7 });
    expect((await store.find(meta.id))?.meta.stale).toBe(false);
    expect(bucket.dump()).not.toContain("OLD_BODY");
    expect(bucket.keys("s/" + meta.id + "/").filter((k) => !k.endsWith("meta.json"))).toEqual([]);
    // 一覧には、理由つきで出る
    expect((await store.listOwner("42"))[0]?.blocked).toEqual({ reason: "comment", line: 7 });
    // 直して保存すると、同じ ID で読める。理由は消える
    const again = await store.update((await store.find(meta.id))!, { ...content({ sha: "d".repeat(40), sourceAt: 3000 }), html: "<p>NEW_BODY</p>", keep: [], added: [] });
    expect(again.status).toBe("updated");
    const readable = await store.findReadable(meta.id);
    expect(readable?.meta.blocked).toBeUndefined();
    expect(await store.page(readable!.meta)).toBe("<p>NEW_BODY</p>");
  });

  test("オフに負ける。止めたあとの block は、公開を復活させない", async () => {
    const { meta } = await create();
    const found = (await store.find(meta.id))!;
    await store.turnOff(meta.id);
    const result = await store.block(found, note, { reason: "too_large" });
    expect(["gone", "retry"]).toContain(result.status);
    expect(await store.find(meta.id)).toBeNull();
    expect(await store.findReadable(meta.id)).toBeNull();
  });

  test("もっと新しい内容がすでに入っているときは、古い内容では止めない", async () => {
    const { meta } = await create();
    const found = (await store.find(meta.id))!;
    expect(await store.block(found, { sha: "e".repeat(40), sourceAt: 1 }, { reason: "comment", line: 1 })).toEqual({ status: "newer" });
    expect((await store.findReadable(meta.id))?.meta.id).toBe(meta.id);
  });

  test("片付けに失敗しても、すでに読めない。失敗は記録に残る", async () => {
    const failures: unknown[] = [];
    const failing = new ShareStore(bucket, (e) => failures.push(e));
    const { meta } = await create("Plan.md", { assets: [png("A".repeat(16))], html: "<p>OLD_BODY</p>" });
    const realDelete = bucket.delete.bind(bucket);
    bucket.delete = async () => {
      throw new Error("r2 down");
    };
    const result = await failing.block((await failing.find(meta.id))!, note, { reason: "comment", line: 2 });
    bucket.delete = realDelete;
    expect(result.status).toBe("blocked");
    expect(await failing.findReadable(meta.id)).toBeNull();
    expect(failures.length).toBeGreaterThan(0);
    // オフにすると、残った写しも消える
    await failing.turnOff(meta.id);
    expect(bucket.dump()).not.toContain("OLD_BODY");
  });
});
