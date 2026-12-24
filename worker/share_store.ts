// 公開したノートの写しを置く R2（バケット SHARES）の読み書き。ほかのファイルは R2 に直接さわらず、ここを通る。
//
// 置き方（リンクの ID は推測できない乱数。URL にノート名・リポジトリ名・持ち主の名前は出ない）
//   s/<id>/meta.json            公開の正本。state が "on" のときだけ読める。オフにすると本文と画像の参照を持たない墓標に書き換える
//   s/<id>/<version>/page.html  整形済みの本文。更新のたびに version を変え、meta の version を差し替えて切り替える
//   s/<id>/a/<assetId>          本文が使う画像
//   x/<repoHash>/<pathHash>     ノート（リポジトリ+パス）から ID を引く索引。1ノート1リンク。customMetadata に一覧用の情報
//                               公開をやめた・場所が変わったあとは、中身も情報も空のまま残す（releaseIndex）
//   u/<ownerId>/<id>            作った本人の一覧用の索引（連携を外したあとでも、一覧から止められる）
// 公開側の読み取りは、まず meta を読む。オフ・墓標・無いものはどれも同じ「無い」になる。
//
// 同時に起きても公開が復活しないように、meta の書き換えはすべて R2 の条件付き書き込みにする。
//   - 更新は meta を読んだときの etag で書く。先にオフが入っていれば、条件が合わず、書いた分を消して終わる
//   - オフは、先に meta を墓標にして（この時点で読めない）、そのあとで本文・画像・索引を消す。途中で失敗しても、すでに読めない
//   - 墓標は残す。ID を使い回さず、遅れて来た更新が復活させられない。オンにし直すと新しい ID になる
// 索引（x・u）は一覧と探し物のためのもので、正本ではない。ずれたら、読むときに meta と照らして直す。

export type ShareBucket = Pick<R2Bucket, "get" | "head" | "put" | "delete" | "list">;

export const SHARE_ID = /^[A-Za-z0-9_-]{22}$/;
const ASSET_ID = /^[A-Za-z0-9_-]{16,32}$/;

export type AssetInfo = {
  /** 配るときの Content-Type（worker/share_render.ts の IMAGE_TYPES のどれか） */
  type: string;
  bytes: number;
  /** 画像があったリポジトリの中のパスと、その blob SHA。更新のとき、変わっていない画像を取り直さないために持つ */
  src: string;
  oid: string;
  /** 撮影場所などの付加情報を取り除いた写し（worker/share_image.ts）。印の無い画像は、取り除く前の写しかもしれないので、再利用しない */
  clean?: boolean;
};

export type ShareMeta = {
  v: 1;
  id: string;
  state: "on";
  /** GitHub のユーザー ID と、そのときのログイン名（表示用） */
  ownerId: string;
  ownerLogin: string;
  /** "owner/repo"（小文字） */
  repo: string;
  path: string;
  /** 公開した版の blob SHA。今の版と比べて、古さを見る */
  sha: string;
  /** 元にした内容を GitHub に保存した（読んだ）時刻（ミリ秒）。古い内容で新しい公開を上書きしないために見る */
  sourceAt: number;
  version: string;
  title: string;
  lang: "ja" | "en";
  assets: Record<string, AssetInfo>;
  /** 入れられなかった画像の数。理由ごと */
  skipped: Record<string, number>;
  createdAt: string;
  updatedAt: string;
  /** 写しの更新に失敗して、公開側が古いままのとき true */
  stale: boolean;
  /**
   * いまのノートが公開できない形のとき、その理由。公開ページは読めない（404 と同じ）で、本文と画像の写しも消してある。
   * ノートを直して保存すると、同じリンクでまた読める。一時的な失敗（GitHub に届かないなど）では付かず、stale になる
   */
  blocked?: Blocked;
};

/** 公開できない理由。comment はコメントの印がある（line は最初の印が何行目か）、too_large は大きすぎる・重すぎる */
export type Blocked = { reason: "comment" | "too_large"; line?: number };

/** index は、ノートの索引のキー（名前を含まない）。オフにしたあと削除が途中で止まっても、続きでその索引を消せるように持つ */
export type ShareOff = { v: 1; id: string; state: "off"; ownerId: string; offAt: string; index?: string };
export type Stored = ShareMeta | ShareOff;

export type IndexInfo = {
  id: string;
  path: string;
  title: string;
  owner: string;
  ownerId: string;
  repo: string;
  createdAt: string;
  updatedAt: string;
  stale: "1" | "0";
  sha: string;
  /** 公開を作っている最中の索引だけにある印（meta ができると索引は作り直され、この印は消える） */
  claimedAt?: string;
};

export type NewAsset = AssetInfo & { id: string; data: ArrayBuffer | Uint8Array };

export type Content = {
  sha: string;
  sourceAt: number;
  title: string;
  lang: "ja" | "en";
  skipped: Record<string, number>;
};

const enc = new TextEncoder();

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** 推測できない ID（乱数128ビット、22文字） */
export function newShareId(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(16)));
}

/** 画像と版の乱数（乱数128ビット） */
export function newToken(): string {
  return base64Url(crypto.getRandomValues(new Uint8Array(16)));
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(text)));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** "owner/repo" の形（小文字）。別のリポジトリの同じ名前のノートと混ざらないよう、索引のキーに入る */
export function repoKey(repo: { owner: string; repo: string }): string {
  return (repo.owner + "/" + repo.repo).toLowerCase();
}

const metaKey = (id: string) => "s/" + id + "/meta.json";
const pageKey = (id: string, version: string) => "s/" + id + "/" + version + "/page.html";
const assetKey = (id: string, asset: string) => "s/" + id + "/a/" + asset;
const ownerKey = (ownerId: string, id: string) => "u/" + ownerId + "/" + id;

async function noteKey(repo: string, path: string): Promise<string> {
  return "x/" + (await sha256Hex(repo)).slice(0, 32) + "/" + (await sha256Hex(repo + "\n" + path)).slice(0, 40);
}
async function repoPrefix(repo: string): Promise<string> {
  return "x/" + (await sha256Hex(repo)).slice(0, 32) + "/";
}

/** パスの長さの上限（R2 の customMetadata は合計2KB。一覧用の索引に入れる） */
export const MAX_PATH_BYTES = 600;
function clip(text: string, max: number): string {
  let out = "";
  for (const ch of text) {
    if (enc.encode(out + ch).length > max) break;
    out += ch;
  }
  return out;
}

function indexInfo(meta: ShareMeta): IndexInfo {
  return {
    id: meta.id,
    path: meta.path,
    title: clip(meta.title, 120),
    owner: meta.ownerLogin,
    ownerId: meta.ownerId,
    repo: clip(meta.repo, 200),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    stale: meta.stale ? "1" : "0",
    sha: meta.sha,
  };
}

function fromIndex(raw: Record<string, string> | undefined): IndexInfo | null {
  if (!raw || !SHARE_ID.test(raw.id ?? "") || typeof raw.path !== "string") return null;
  return {
    id: raw.id!,
    path: raw.path,
    title: raw.title ?? "",
    owner: raw.owner ?? "",
    ownerId: raw.ownerId ?? "",
    repo: raw.repo ?? "",
    createdAt: raw.createdAt ?? "",
    updatedAt: raw.updatedAt ?? "",
    stale: raw.stale === "1" ? "1" : "0",
    sha: raw.sha ?? "",
    claimedAt: raw.claimedAt,
  };
}

const createOnly = () => ({ onlyIf: new Headers({ "If-None-Match": "*" }) });
const json = { contentType: "application/json" };
const html = { contentType: "text/html; charset=utf-8" };
/** 保存のたびに R2 を引かずに済ませる、ノートの数の目安。これを超える保存は、一覧を1回引く */
const HEAD_LIMIT = 20;
/** 公開を作っている最中の索引を、別の操作が横取りしないための待ち時間（これを過ぎた索引は放棄されたものとして引き継ぐ） */
const CLAIM_TTL_MS = 120_000;

/** 公開を作っている最中の索引か（claim が新しい）。古い claim は放棄されたもの */
function freshClaim(claimedAt: string | undefined): boolean {
  const at = Date.parse(claimedAt ?? "");
  return Number.isFinite(at) && Date.now() - at < CLAIM_TTL_MS;
}

export type Found = { meta: ShareMeta; etag: string };

export class ShareStore {
  /** onFailure は、後始末（写しの削除）が失敗したときの記録口。種類だけを渡す（ID・ノート名は渡さない） */
  constructor(
    private readonly bucket: ShareBucket,
    private readonly onFailure?: (error: unknown) => void,
  ) {}

  /** 消せなかったときは、記録に残して false。消せたら true。失敗したとき、索引は消さずに残す（あとで同じ掃除をやり直せる） */
  private async dropKeys(keys: string[]): Promise<boolean> {
    if (keys.length === 0) return true;
    let last: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await this.bucket.delete(keys);
        return true;
      } catch (e) {
        last = e;
      }
    }
    this.onFailure?.(last);
    return false;
  }

  /** meta を読む。無い・壊れている ものは null。オフの墓標は state が "off" で返る */
  async read(id: string): Promise<{ stored: Stored; etag: string } | null> {
    if (!SHARE_ID.test(id)) return null;
    const object = await this.bucket.get(metaKey(id));
    if (!object) return null;
    try {
      const stored = (await object.json()) as Stored;
      if (stored?.v !== 1 || stored.id !== id) return null;
      return { stored, etag: object.etag };
    } catch {
      return null;
    }
  }

  /** 読める公開だけ返す（公開側では、オフ・墓標・無い・公開できない形になっているものは、どれも同じ「無い」） */
  async findReadable(id: string): Promise<Found | null> {
    const found = await this.find(id);
    return found && !found.meta.blocked ? found : null;
  }

  /** 公開中の meta だけ返す（公開側では、オフ・墓標・無いものはどれも同じ「無い」） */
  async find(id: string): Promise<Found | null> {
    const found = await this.read(id);
    return found && found.stored.state === "on" ? { meta: found.stored, etag: found.etag } : null;
  }

  async page(meta: ShareMeta): Promise<string | null> {
    const object = await this.bucket.get(pageKey(meta.id, meta.version));
    return object ? await object.text() : null;
  }

  async asset(meta: ShareMeta, assetId: string): Promise<{ body: ReadableStream; info: AssetInfo } | null> {
    const info = ASSET_ID.test(assetId) && Object.hasOwn(meta.assets, assetId) ? meta.assets[assetId] : undefined;
    if (!info) return null;
    const object = await this.bucket.get(assetKey(meta.id, assetId));
    return object ? { body: object.body, info } : null;
  }

  /** ノート（リポジトリ+パス）の公開を探す。索引から ID を引き、meta で確かめる */
  async findByNote(repo: string, path: string): Promise<Found | null> {
    const entry = await this.bucket.head(await noteKey(repo, path));
    const id = entry?.customMetadata?.id;
    if (!id) return null;
    const found = await this.find(id);
    return found && found.meta.repo === repo && found.meta.path === path ? found : null;
  }

  /** 保存したパスのうち、公開中のものを探す。少なければ1件ずつ、多ければリポジトリの一覧を1回引く */
  async findByPaths(repo: string, paths: string[]): Promise<Found[]> {
    const unique = [...new Set(paths)];
    if (unique.length <= HEAD_LIMIT) {
      return (await Promise.all(unique.map((path) => this.findByNote(repo, path)))).filter((f): f is Found => f !== null);
    }
    const wanted = new Set(unique);
    const out: Found[] = [];
    for (const info of await this.listIndex(await repoPrefix(repo))) {
      if (!wanted.has(info.path)) continue;
      const found = await this.find(info.id);
      // 索引の場所ではなく、公開の今の場所で確かめる（移動のあとに古い索引が残っていると、別の場所の公開を返してしまう）
      if (found && found.meta.repo === repo && found.meta.path === info.path) out.push(found);
    }
    return out;
  }

  /** 作った人の公開中の一覧（索引と meta を照らし、オフになっているものは索引を消す） */
  async listOwner(ownerId: string): Promise<ShareMeta[]> {
    return this.verify(await this.listIndex("u/" + ownerId + "/"), (info) => ownerKey(info.ownerId, info.id));
  }

  /** リポジトリの公開中の一覧 */
  async listRepo(repo: string): Promise<ShareMeta[]> {
    // 索引の指す meta が別のリポジトリのものなら出さない（移動の途中で古い索引が残った場合に、名前が混ざらないように）
    const metas = await this.verify(await this.listIndex(await repoPrefix(repo)), (info) => noteKey(info.repo, info.path));
    return metas.filter((m) => m.repo === repo);
  }

  private async listIndex(prefix: string): Promise<IndexInfo[]> {
    const out: IndexInfo[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix, cursor, limit: 1000, include: ["customMetadata"] });
      for (const object of page.objects) {
        const info = fromIndex(object.customMetadata);
        if (info) out.push(info);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return out;
  }

  private async verify(infos: IndexInfo[], keyOf: (info: IndexInfo) => string | Promise<string>): Promise<ShareMeta[]> {
    const result = await Promise.all(
      infos.map(async (info) => {
        const stored = await this.read(info.id);
        if (stored?.stored.state === "on") return stored.stored;
        // 作っている最中の索引（meta がまだ無く、claim が新しい）は消さない。古くなった claim は放棄されたものとして消す
        if (!stored && freshClaim(info.claimedAt)) return null;
        // オフになったあとで索引だけ残ったもの、または放棄された claim。読むついでに消す。一覧を取ってからの間に、同じキーが
        // 別の ID に取り直されていたら消さない
        const key = await keyOf(info);
        const current = await this.bucket.head(key).catch(() => null);
        if (current?.customMetadata?.id !== info.id || current.customMetadata.claimedAt !== info.claimedAt) return null;
        // 一覧を取ってから公開が完成していたら消さない（確かめる直前に読み直す）
        const again = await this.read(info.id).catch(() => null);
        if (again?.stored.state === "on") return again.stored;
        // 放棄された claim は meta が無いまま、オフの墓標は削除の途中で止まったまま、本文・画像だけが残っていることがある。
        // 本文・画像を消せたときだけ索引を消す（消せなかったら索引を残し、次の一覧や、もう一度オフにしたときにやり直す）
        if (!again || again.stored.state === "off") {
          try {
            await this.deleteContent(info.id);
          } catch (e) {
            this.onFailure?.(e);
            return null;
          }
        }
        // ノートの索引は、確かめたときのままなら空にする（releaseIndex と同じ理由で、削除しない）。持ち主の索引は、キーに ID が入っていて
        // 取り直されないので、消してよい
        if (key.startsWith("x/")) await this.bucket.put(key, new Uint8Array(0), { onlyIf: { etagMatches: current.etag } }).catch(() => {});
        else await this.bucket.delete(key).catch(() => {});
        return null;
      }),
    );
    return result.filter((m): m is ShareMeta => m !== null);
  }

  /** 索引を書く。noteEtag を渡すと、ノートの索引は「自分が取った claim のまま」のときだけ書く（奪われていたら false） */
  private async writeIndexes(meta: ShareMeta, noteEtag?: string): Promise<boolean> {
    const customMetadata = indexInfo(meta) as unknown as Record<string, string>;
    // ノートの索引を先に書く。奪われていたら持ち主の一覧には載せない
    // 索引の本文は ID にする。R2 の etag は本文から決まるので、空のままだと、どの ID の索引でも etag が同じになり、
    // claim の所有確認（etagMatches）が別の操作の索引と取り違えられる
    const body = new TextEncoder().encode(meta.id);
    const note = await this.bucket.put(await noteKey(meta.repo, meta.path), body, { customMetadata, ...(noteEtag ? { onlyIf: { etagMatches: noteEtag } } : {}) });
    if (note === null) return false;
    await this.bucket.put(ownerKey(meta.ownerId, meta.id), body, { customMetadata });
    return true;
  }

  /**
   * 更新・古い印・場所の変更のあとに、索引を新しい内容にする。ノートの索引は、ほかの公開のものでないときだけ書く
   * （そのあいだにオフ→再オンがあって別の ID に取り替わっていたら、上書きして1ノート2リンクにしない）。
   * ほかの公開のものだったら false
   */
  private async touchIndexes(meta: ShareMeta): Promise<boolean> {
    const customMetadata = indexInfo(meta) as unknown as Record<string, string>;
    const body = new TextEncoder().encode(meta.id);
    const [mine] = await Promise.all([
      this.takeIndex(await noteKey(meta.repo, meta.path), meta, body, customMetadata),
      this.bucket.put(ownerKey(meta.ownerId, meta.id), body, { customMetadata }),
    ]);
    return mine;
  }

  /** ノートの索引を自分のものにする。先を越されたか失敗したら、読み直して3回まで試す（失敗のままだと、消したノートの公開を場所から探せない） */
  private async takeIndex(key: string, meta: ShareMeta, body: Uint8Array, customMetadata: Record<string, string>): Promise<boolean> {
    let failure: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      failure = undefined;
      try {
        const entry = await this.bucket.head(key);
        const holder = entry?.customMetadata?.id;
        if (holder && holder !== meta.id) {
          const other = await this.read(holder);
          const alive = other ? other.stored.state === "on" && other.stored.repo === meta.repo && other.stored.path === meta.path : freshClaim(entry.customMetadata?.claimedAt);
          if (alive) return false;
        }
        if (await this.bucket.put(key, body, { customMetadata, ...(entry ? { onlyIf: { etagMatches: entry.etag } } : createOnly()) })) return true;
      } catch (e) {
        failure = e;
      }
    }
    if (failure) throw failure;
    return false;
  }

  /**
   * ノートの索引を手放す。いまも自分の ID のときだけ、中身も情報も無い空の置き物にする。
   * R2 の削除は条件付きにできない。返事が遅れた削除があとから効くと、そのあいだに同じ場所で共有された新しい公開の索引を
   * 消してしまうので、消さずに条件付きで空にする（空の索引は、無いのと同じに扱われる）
   */
  private async releaseIndex(key: string, id: string): Promise<void> {
    const entry = await this.bucket.head(key);
    if (entry?.customMetadata?.id === id) await this.bucket.put(key, new Uint8Array(0), { onlyIf: { etagMatches: entry.etag } });
  }

  private async putAssets(id: string, assets: NewAsset[]): Promise<void> {
    for (const asset of assets) {
      await this.bucket.put(assetKey(id, asset.id), asset.data, { httpMetadata: { contentType: asset.type } });
    }
  }

  /**
   * 新しく公開する。同じノートがすでに公開中なら、新しく作らず、そのまま返す（exists）。
   * 索引で「このノートの ID」を先に取り（If-None-Match: *）、2つの操作が同時に来ても、リンクは1つになる。
   * 本文と画像は ID が決まってから作る（html と assets は ID を受け取る）
   */
  async create(input: {
    ownerId: string;
    ownerLogin: string;
    repo: string;
    path: string;
    content: Content;
    html: (id: string) => string;
    assets: (id: string) => NewAsset[];
  }): Promise<{ status: "created" | "exists"; meta: ShareMeta } | { status: "busy" }> {
    const id = newShareId();
    const key = await noteKey(input.repo, input.path);
    const now = new Date().toISOString();
    const claim = { customMetadata: { id, path: input.path, repo: clip(input.repo, 200), ownerId: input.ownerId, claimedAt: now } };
    // claim の本文は ID の文字列にする。R2 の etag は本文から決まるので、本文が同じ（空）だと、claim が別の操作に
    // 取り替わっても etag が同じになり、下の所有確認（etagMatches）が効かなくなる
    const claimBody = new TextEncoder().encode(id);
    let claimed = await this.bucket.put(key, claimBody, { ...claim, ...createOnly() });
    if (!claimed) {
      const existing = await this.bucket.head(key);
      if (!existing) return { status: "busy" };
      const existingId = existing.customMetadata?.id;
      const stored = existingId ? await this.read(existingId) : null;
      if (stored?.stored.state === "on") {
        const meta = stored.stored;
        if (meta.repo === input.repo && meta.path === input.path) return { status: "exists", meta };
      } else if (!stored) {
        // meta がまだ無い索引は、別の操作が作っている最中かもしれない。十分古いもの（止まって放棄された索引）だけ引き継ぐ
        if (freshClaim(existing.customMetadata?.claimedAt)) return { status: "busy" };
      }
      // オフ（墓標）になったあとに残った索引、または放棄された索引。いまの etag のときだけ引き継ぐ
      claimed = await this.bucket.put(key, claimBody, { ...claim, onlyIf: { etagMatches: existing.etag } });
      if (!claimed) return { status: "busy" };
    }
    const version = newToken();
    const assets = input.assets(id);
    const meta: ShareMeta = {
      v: 1,
      id,
      state: "on",
      ownerId: input.ownerId,
      ownerLogin: input.ownerLogin,
      repo: input.repo,
      path: input.path,
      ...input.content,
      version,
      assets: Object.fromEntries(assets.map((a) => [a.id, { type: a.type, bytes: a.bytes, src: a.src, oid: a.oid, clean: a.clean }])),
      createdAt: now,
      updatedAt: now,
      stale: false,
    };
    try {
      await this.putAssets(id, assets);
      await this.bucket.put(pageKey(id, version), input.html(id), { httpMetadata: html });
      const written = await this.bucket.put(metaKey(id), JSON.stringify(meta), { ...createOnly(), httpMetadata: json });
      if (!written) throw new Error("share: id collision");
      // 作っている間に claim を奪われていたら（遅すぎて放棄とみなされた）、公開せずに片付ける
      if (!(await this.writeIndexes(meta, claimed.etag))) {
        await this.discard(id, key);
        return { status: "busy" };
      }
    } catch (e) {
      await this.discard(id, key);
      throw e;
    }
    return { status: "created", meta };
  }

  /** 作りかけの書き込みを片付ける（meta を置いたあとなら、先に墓標にして読めなくする）。本文を消せなかったときは、索引を残す */
  private async discard(id: string, key: string): Promise<void> {
    const found = await this.read(id).catch(() => null);
    try {
      if (found?.stored.state === "on") await this.turnOff(id);
      else await this.deleteContent(id);
    } catch (e) {
      this.onFailure?.(e);
      return;
    }
    await this.releaseIndex(key, id).catch(() => {});
  }

  /**
   * 写しを新しい内容にする。読んだ meta の etag で書くので、そのあいだにオフ・別の更新が入っていれば書かない。
   * gone はオフ（またはない）、newer はもっと新しい内容がすでに入っている（古い内容では上書きしない）、
   * retry は別の更新に先を越された（読み直してもう一度）
   */
  async update(
    found: Found,
    next: Content & { html: string; keep: string[]; added: NewAsset[] },
  ): Promise<{ status: "updated"; meta: ShareMeta } | { status: "gone" | "newer" | "retry" }> {
    const old = found.meta;
    if (next.sourceAt < old.sourceAt) return { status: "newer" };
    const version = newToken();
    const keep = new Set(next.keep);
    const assets: Record<string, AssetInfo> = {};
    for (const [assetId, info] of Object.entries(old.assets)) if (keep.has(assetId)) assets[assetId] = info;
    for (const a of next.added) assets[a.id] = { type: a.type, bytes: a.bytes, src: a.src, oid: a.oid, clean: a.clean };
    const meta: ShareMeta = {
      ...old,
      sha: next.sha,
      sourceAt: next.sourceAt,
      version,
      title: next.title,
      lang: next.lang,
      assets,
      skipped: next.skipped,
      updatedAt: new Date().toISOString(),
      stale: false,
    };
    // 公開できない形で止めていたのが直った。同じリンクでまた読める
    delete meta.blocked;
    const newKeys = [pageKey(old.id, version), ...next.added.map((a) => assetKey(old.id, a.id))];
    try {
      await this.putAssets(old.id, next.added);
      await this.bucket.put(pageKey(old.id, version), next.html, { httpMetadata: html });
      const written = await this.bucket.put(metaKey(old.id), JSON.stringify(meta), { onlyIf: { etagMatches: found.etag }, httpMetadata: json });
      if (!written) {
        // 先にオフか別の更新が入った。書いた分を消す。オフに負けたときは、消せなかった写しが誰にも見つからなくなるので、
        // 消せるまで（3回まで）やり直し、それでも消せなければ失敗として知らせる
        const cleaned = await this.dropKeys(newKeys);
        const alive = await this.find(old.id);
        if (!alive && !cleaned) await this.deleteContent(old.id);
        return alive ? { status: "retry" } : { status: "gone" };
      }
    } catch (e) {
      await this.dropKeys(newKeys);
      throw e;
    }
    // 古い版と、使わなくなった画像を消す（失敗しても、meta から参照されないので読めない。記録には残す）
    const dropped = Object.keys(old.assets).filter((assetId) => !keep.has(assetId));
    await this.dropKeys([pageKey(old.id, old.version), ...dropped.map((assetId) => assetKey(old.id, assetId))]);
    await this.touchIndexes(meta).catch(() => {});
    return { status: "updated", meta };
  }

  /**
   * いまのノートが公開できない形になった。公開ページを読めない状態にして（meta に理由を書く。ここで読めなくなる）、
   * 本文と画像の写しを消す。直して保存すれば、update が同じリンクで作り直す。
   * gone はオフ、newer はもっと新しい内容がすでに入っている、retry は別の更新に先を越された
   */
  async block(found: Found, note: { sha: string; sourceAt: number }, blocked: Blocked): Promise<{ status: "blocked"; meta: ShareMeta } | { status: "gone" | "newer" | "retry" }> {
    const old = found.meta;
    if (note.sourceAt < old.sourceAt) return { status: "newer" };
    const meta: ShareMeta = { ...old, sha: note.sha, sourceAt: note.sourceAt, assets: {}, skipped: {}, stale: false, blocked, updatedAt: new Date().toISOString() };
    const written = await this.bucket.put(metaKey(old.id), JSON.stringify(meta), { onlyIf: { etagMatches: found.etag }, httpMetadata: json });
    if (!written) return (await this.find(old.id)) ? { status: "retry" } : { status: "gone" };
    // 読めなくなったあとの片付け。消せなくても、meta が参照しないので読めない（記録には残す。オフにするとき、残りも消える）
    await this.dropKeys([pageKey(old.id, old.version), ...Object.keys(old.assets).map((assetId) => assetKey(old.id, assetId))]);
    await this.touchIndexes(meta).catch(() => {});
    return { status: "blocked", meta };
  }

  /** 公開側が古いままであることを残す（次の機会にやり直す）。すでにオフなら何もしない */
  async markStale(id: string): Promise<void> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const found = await this.find(id);
      if (!found || found.meta.stale) return;
      const meta = { ...found.meta, stale: true };
      const written = await this.bucket.put(metaKey(id), JSON.stringify(meta), { onlyIf: { etagMatches: found.etag }, httpMetadata: json });
      if (written) {
        await this.touchIndexes(meta).catch(() => {});
        return;
      }
    }
  }

  /**
   * ノートの場所が変わった（名前の変更・移動）。リンクはそのまま。
   * retry は別の更新に先を越された（読み直してもう一度）、taken は移動先でほかの公開がすでに始まっている（meta は移動先を指すが、索引は相手のもの）
   */
  async relocate(found: Found, path: string): Promise<"moved" | "retry" | "taken"> {
    const meta: ShareMeta = { ...found.meta, path, updatedAt: new Date().toISOString() };
    const written = await this.bucket.put(metaKey(meta.id), JSON.stringify(meta), { onlyIf: { etagMatches: found.etag }, httpMetadata: json });
    if (!written) return "retry";
    const [mine] = await Promise.all([
      // 索引を書けなくても、公開は移動先を指している。記録して、付け替えは済んだものとする（次の保存の更新が、索引を書き直す）
      this.touchIndexes(meta).catch((e) => {
        this.onFailure?.(e);
        return true;
      }),
      this.releaseIndex(await noteKey(found.meta.repo, found.meta.path), meta.id).catch(() => {}),
    ]);
    return mine ? "moved" : "taken";
  }

  /**
   * 公開をやめる。まず meta を墓標にして（ここで読めなくなる）、本文・画像・索引を消す。
   * すでにオフ・ないときは何もしない（false）。墓標が残って片付けが途中で止まったものは、ここで続きをやる
   */
  async turnOff(id: string): Promise<boolean> {
    for (let attempt = 0; attempt < 6; attempt++) {
      const current = await this.read(id);
      if (!current) return false;
      if (current.stored.state !== "on") {
        // 墓標のまま削除が途中で止まったもの。続きをやり、本文・画像が消せたときだけ持ち主の索引を消す（消せなければ例外にして、やり直しを促す）
        await this.deleteContent(id);
        if (current.stored.index) await this.releaseIndex(current.stored.index, id).catch(() => {});
        await this.bucket.delete(ownerKey(current.stored.ownerId, id)).catch(() => {});
        return false;
      }
      const meta = current.stored;
      const key = await noteKey(meta.repo, meta.path);
      const tombstone: ShareOff = { v: 1, id, state: "off", ownerId: meta.ownerId, offAt: new Date().toISOString(), index: key };
      const written = await this.bucket.put(metaKey(id), JSON.stringify(tombstone), { onlyIf: { etagMatches: current.etag }, httpMetadata: json });
      if (!written) continue;
      // ここから先で失敗しても、すでに読めない。本文・画像を消せたときだけ索引を消す（失敗は呼び出し元に伝え、記録に残る）
      await this.deleteContent(id);
      await this.releaseIndex(key, id);
      await this.bucket.delete(ownerKey(meta.ownerId, id));
      return true;
    }
    throw new Error("share: could not turn off");
  }

  /** s/<id>/ の下から、meta 以外をすべて消す */
  private async deleteContent(id: string): Promise<void> {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix: "s/" + id + "/", cursor, limit: 1000 });
      for (const object of page.objects) if (object.key !== metaKey(id)) keys.push(object.key);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    for (let i = 0; i < keys.length; i += 500) await this.bucket.delete(keys.slice(i, i + 500));
  }
}

