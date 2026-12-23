// 公開の中身を作って R2 に入れる・更新する・やめる。画面の操作（worker/share_api.ts）と、保存のあとの自動更新（ShareSync）が使う。
// 自動更新の切り替えは AUTO_PUBLISH の1か所。false にすると、保存しても公開ページは変えず「古い」印だけ付け、持ち主が更新ボタンで反映する。

import { GitHubUnauthorized } from "./commit";
import { readBlobBytes, lookupBlobs, readNoteAt, type RepoAt } from "./share_github";
import { cleanImage } from "./share_image";
import { IMAGE_TYPES, imageCandidates, imageExtension, parseNote, renderNote, ShareRefused, ShareTooLarge } from "./share_render";
import { newToken, repoKey, type Blocked, type Content, type Found, type NewAsset, type ShareMeta, type ShareStore, MAX_PATH_BYTES } from "./share_store";

/** 保存したら公開ページも自動で更新するか。false なら、保存では公開ページを変えず、持ち主が更新ボタンを押したときに反映する */
export const AUTO_PUBLISH = true;

export const LIMITS = {
  /**
   * ノート本文。Markdown を HTML にする処理は、本文の大きさに（表や箇条書きが多いと、それ以上に）時間がかかる。
   * 手元の計測（Node）で、表のある 300KB が約1.5秒、500KB が約4秒の CPU 時間。128KB で止める（遅くなる形の多くは大きさの2乗で増えるので、半分にすると、まだ見つかっていない形の時間も約4分の1になる）
   */
  sourceBytes: 128 * 1024,
  /** 1ページの画像の数、1枚の大きさ、合計の大きさ */
  images: 20,
  imageBytes: 5 * 1024 * 1024,
  imagesTotalBytes: 10 * 1024 * 1024,
  /** 1人が同時に公開できるノートの数 */
  perOwner: 50,
};

export type Actor = { token: string; repo: RepoAt };
export type Owner = { id: string; login: string };

const PLACEHOLDER = "/s/__SHARE_ID__/a/";

function lang(text: string): "ja" | "en" {
  return /[\u3040-\u30ff\u3400-\u9fff]/.test(text) ? "ja" : "en";
}

/** 画像の中身の先頭から、種類を決める（拡張子や GitHub の返事は信じない）。公開できない種類は null */
export function sniffImage(bytes: Uint8Array): string | null {
  const at = (offset: number, text: string) => [...text].every((ch, i) => bytes[offset + i] === ch.charCodeAt(0));
  if (bytes[0] === 0x89 && at(1, "PNG\r\n")) return IMAGE_TYPES.png!;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return IMAGE_TYPES.jpg!;
  if (at(0, "GIF87a") || at(0, "GIF89a")) return IMAGE_TYPES.gif!;
  if (at(0, "RIFF") && at(8, "WEBP")) return IMAGE_TYPES.webp!;
  if (at(4, "ftyp") && (at(8, "avif") || at(8, "avis"))) return IMAGE_TYPES.avif!;
  return null;
}

export type Built = {
  content: Content;
  /** 本文の HTML。画像の場所に ID が入る */
  html: (id: string) => string;
  /** 更新のとき、前の画像のうち使い続けるもの（ID） */
  keep: string[];
  added: NewAsset[];
};

function addSkipped(skipped: Record<string, number>, reason: string): void {
  skipped[reason] = (skipped[reason] ?? 0) + 1;
}

/**
 * ノートの本文から、公開する内容を作る。画像は本文が参照するものだけ GitHub から取る（数・大きさに上限）。
 * 前の公開（existing）にある同じ版の画像は取り直さない。入れられなかった画像は skipped に理由ごとの数を残す
 */
export async function buildShare(input: {
  actor: Actor;
  path: string;
  text: string;
  sha: string;
  sourceAt: number;
  existing?: ShareMeta;
}): Promise<Built> {
  if (new TextEncoder().encode(input.text).length > LIMITS.sourceBytes) throw new ShareTooLarge("source");
  const stem = (input.path.split("/").pop() ?? "").replace(/\.md$/, "");
  const prepared = parseNote(input.text, stem);
  const skipped: Record<string, number> = {};

  const refs = prepared.imageRefs.slice(0, LIMITS.images);
  for (let i = refs.length; i < prepared.imageRefs.length; i++) addSkipped(skipped, "too_many");
  const candidates = new Map(refs.map((ref) => [ref, imageCandidates(input.path, ref)]));
  const blobs = await lookupBlobs(input.actor.token, input.actor.repo, [...new Set([...candidates.values()].flat())]);

  const reusable = new Map<string, string>();
  // 付加情報を取り除いた写しだけを使い回す（それ以前の写しは、取り除く前かもしれないので、取り直して整える）
  for (const [id, info] of Object.entries(input.existing?.assets ?? {})) if (info.clean) reusable.set(info.src + "\0" + info.oid, id);

  const assetByPath = new Map<string, string | null>();
  const images = new Map<string, string>();
  const keep: string[] = [];
  const added: NewAsset[] = [];
  let total = 0;
  for (const ref of refs) {
    const path = (candidates.get(ref) ?? []).find((p) => blobs.has(p));
    if (!path) {
      addSkipped(skipped, "not_found");
      continue;
    }
    if (!assetByPath.has(path)) {
      const blob = blobs.get(path)!;
      let id: string | null = null;
      if (blob.size > LIMITS.imageBytes) addSkipped(skipped, "too_large");
      else if (total + blob.size > LIMITS.imagesTotalBytes) addSkipped(skipped, "too_large_total");
      else {
        const reused = reusable.get(path + "\0" + blob.oid);
        if (imageExtension(path) === "avif") {
          // AVIF は、撮影場所などの付加情報を安全に取り除けないので、公開しない（取得も、使い回しもしない）
          addSkipped(skipped, "avif");
        } else if (reused) {
          id = reused;
          keep.push(reused);
          total += blob.size;
        } else {
          const bytes = await readBlobBytes(input.actor.token, input.actor.repo, blob.oid, LIMITS.imageBytes);
          if (bytes === null) addSkipped(skipped, "not_found");
          else if (bytes === "too-large") addSkipped(skipped, "too_large");
          else {
            const type = sniffImage(bytes);
            if (!type || !imageExtension(path)) addSkipped(skipped, "unsupported");
            else {
              // 撮影場所などの付加情報を取り除いた写しを置く（向きは残す）。取り除けない画像は公開しない
              const clean = cleanImage(bytes, type);
              if (!clean) addSkipped(skipped, type === IMAGE_TYPES.avif ? "avif" : "unprocessable");
              else {
                id = newToken();
                added.push({ id, type, bytes: clean.length, src: path, oid: blob.oid, clean: true, data: clean });
                total += clean.length;
              }
            }
          }
        }
      }
      assetByPath.set(path, id);
    }
    const id = assetByPath.get(path);
    if (id) images.set(ref, id);
    else addSkipped(skipped, "unavailable");
  }
  // 同じ画像を何度も使うノートでは、数が重なって数えられる。人に見せるのは「入れられなかった画像がある」ことなので、これで足りる
  const rendered = renderNote(prepared, images, PLACEHOLDER);
  return {
    content: { sha: input.sha, sourceAt: input.sourceAt, title: prepared.title, lang: lang(input.text), skipped },
    html: (id) => rendered.replaceAll(PLACEHOLDER, "/s/" + id + "/a/"),
    keep,
    added,
  };
}

/** ノートとして公開できるパスか（.md、隠しフォルダと Library/ の外、保存できる長さ） */
export function isSharablePath(path: string): boolean {
  return (
    path.endsWith(".md") &&
    !path.startsWith("Library/") &&
    !path.split("/").some((segment) => segment === "" || segment.startsWith(".")) &&
    new TextEncoder().encode(path).length <= MAX_PATH_BYTES
  );
}

export type CreateResult =
  | { status: "created" | "exists"; meta: ShareMeta }
  | { status: "bad_path" | "not_found" | "too_large" | "limit" | "busy" }
  | { status: "comment"; line: number };

/** ノートを公開する。すでに公開中なら、そのリンクを返す */
export async function createShare(store: ShareStore, actor: Actor, owner: Owner, path: string): Promise<CreateResult> {
  if (!isSharablePath(path)) return { status: "bad_path" };
  const key = repoKey(actor.repo);
  const existing = await store.findByNote(key, path);
  if (existing) return { status: "exists", meta: existing.meta };
  if ((await store.listOwner(owner.id)).length >= LIMITS.perOwner) return { status: "limit" };
  // 時刻は GitHub から読む前に取る（読んでいるあいだの保存より後の時刻にならないように）
  const sourceAt = Date.now();
  const note = await readNoteAt(actor.token, actor.repo, path);
  if (!note) return { status: "not_found" };
  let built: Built;
  try {
    built = await buildShare({ actor, path, text: note.text, sha: note.oid, sourceAt });
  } catch (e) {
    if (e instanceof ShareRefused) return { status: "comment", line: e.line };
    if (e instanceof ShareTooLarge) return { status: "too_large" };
    throw e;
  }
  const result = await store.create({
    ownerId: owner.id,
    ownerLogin: owner.login,
    repo: key,
    path,
    content: built.content,
    html: built.html,
    assets: () => built.added,
  });
  if (result.status !== "created") return result;
  // 作っているあいだに保存や削除があっても、公開の側にはまだ無く、保存の自動更新が届かない。公開が済んだあとに今の版をもう一度見る
  try {
    const checkedAt = Date.now();
    const latest = await readNoteAt(actor.token, actor.repo, path);
    if (!latest) {
      await store.turnOff(result.meta.id);
      return { status: "not_found" };
    }
    if (latest.oid !== note.oid) {
      const found = await store.find(result.meta.id);
      if (found) {
        const again = await rewrite(store, actor, found, { text: latest.text, sha: latest.oid, sourceAt: checkedAt });
        // 保存のあとの版が公開できない形になっていたら、公開ページは読めない状態（blocked）で返る
        if (again.status === "updated" || again.status === "blocked") return { status: "created", meta: again.meta };
      }
    }
  } catch (e) {
    // 確かめられなかったときは、古い印を付けて、次の保存か画面を開いたときにやり直す
    await store.markStale(result.meta.id).catch(() => {});
    if (e instanceof GitHubUnauthorized) throw e;
  }
  return result;
}

/** blocked は、今の内容が公開できない形（コメントの印がある、重すぎる）で、公開ページを読めない状態にした */
export type RefreshResult = { status: "updated" | "unchanged" | "blocked"; meta: ShareMeta } | { status: "gone" | "newer" };

/** 公開を断る理由なら、その内容を返す（一時的な失敗は null。呼び出し側は投げ直す） */
function refusal(error: unknown): Blocked | null {
  if (error instanceof ShareRefused) return { reason: error.reason, line: error.line };
  if (error instanceof ShareTooLarge) return { reason: "too_large" };
  return null;
}

/** 内容を作り直して差し替える。別の更新に先を越されたら、読み直してやり直す（3回まで） */
async function rewrite(store: ShareStore, actor: Actor, found: Found, note: { text: string; sha: string; sourceAt: number }): Promise<RefreshResult> {
  let current: Found | null = found;
  for (let attempt = 0; current && attempt < 3; attempt++) {
    let built: Built;
    try {
      built = await buildShare({ actor, path: current.meta.path, text: note.text, sha: note.sha, sourceAt: note.sourceAt, existing: current.meta });
    } catch (e) {
      // 公開できない形になった。前の内容を出し続けると、隠すつもりで直した人の前の本文が見えてしまうので、公開ページを読めなくする
      // （直して保存すれば、同じリンクでまた読める）。GitHub に届かないなどの一時的な失敗は、ここに来ず、前の内容のまま「古い」印になる
      const why = refusal(e);
      if (!why) throw e;
      const blocked = await store.block(current, { sha: note.sha, sourceAt: note.sourceAt }, why);
      if (blocked.status === "blocked") {
        // 公開ページを止めたことを、運用の記録に残す（理由の種類だけ。リンクの ID・ノート名・行番号は書かない）。上限が厳しすぎないかを後から見るため
        console.log(JSON.stringify({ stage: "share-blocked", reason: why.reason }));
        return blocked;
      }
      if (blocked.status !== "retry") return { status: blocked.status };
      current = await store.find(current.meta.id);
      continue;
    }
    const result = await store.update(current, {
      ...built.content,
      html: built.html(current.meta.id),
      keep: built.keep,
      added: built.added,
    });
    if (result.status === "updated") return result;
    if (result.status !== "retry") return { status: result.status };
    current = await store.find(current.meta.id);
  }
  return { status: "gone" };
}

/** GitHub の今のノートで、公開ページを作り直す（画面を開いたときの照合、更新ボタン）。ノートが無ければ公開をやめる */
export async function refreshShare(store: ShareStore, actor: Actor, found: Found): Promise<RefreshResult> {
  // 時刻は読む前に取る。読んでいるあいだに保存があれば、その保存のほうが新しい扱いになり、古い版で上書きしない
  const sourceAt = Date.now();
  const note = await readNoteAt(actor.token, actor.repo, found.meta.path);
  if (!note) {
    await store.turnOff(found.meta.id);
    return { status: "gone" };
  }
  if (note.oid === found.meta.sha && !found.meta.stale) return { status: "unchanged", meta: found.meta };
  return rewrite(store, actor, found, { text: note.text, sha: note.oid, sourceAt });
}

/**
 * ほかの要求に順番を譲る。待ち時間を0にすると、すぐ次の1件が動き出して、待っていた要求は何件か分あとになった
 * （実 workerd で、1件 0.5 秒の形を10件まとめて保存したとき、ほかの人の待ちが最大 1.5 秒。25ms なら 0.7 秒で、1件分に収まった）
 */
function yieldToOthers(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

export type SavedNote = {
  path: string;
  /** 保存した本文（UTF-8 を base64 にしたもの） */
  content: string;
  sha: string;
  /** 新しく作る保存（そのパスにファイルが無かった）。公開中のノートがあれば、それは前のノートのものなので、更新せず止める */
  created: boolean;
};

export type ShareSync = {
  /**
   * 新しく作る保存で、コミットを送る前に呼ぶ（GitHub の今の状態を確かめ、その場所にファイルが無いと分かったあと）。
   * そこに残っていた前のノートの公開を止める。失敗しても投げない（3回試し、だめなら記録して、保存は続ける）。
   * 置き場の返事を待つのは、1つの要求で合わせて STORE_WAIT_MS まで
   */
  beforeCommit(createdPaths: string[]): Promise<void>;
  /** 移動を送る前に呼ぶ（移動先に何も無いと分かったあと）。移動先に残っていた公開を止める。失敗しても投げない */
  beforeMove(destination: string, folder: boolean): Promise<void>;
  committed(files: SavedNote[]): void;
  /**
   * 移動のあと、返事の前に待つ。公開を新しい場所へ付け替える（返事を受けた人が続けて同じ場所を操作しても、順番が入れ替わらない）。
   * 待つのは beforeMove と合わせて STORE_WAIT_MS まで。過ぎたら、続きは返事のあとに行う。投げない
   */
  moved(source: string, destination: string, folder: boolean): Promise<void>;
  deleted(path: string): void;
};

/** 前の公開を止める書き込みを試す回数。3回とも失敗したら、保存は続けて、失敗を記録する */
const STOP_ATTEMPTS = 3;

/** 保存や移動の返事の前に、公開用の置き場（R2）を待つ時間の上限。1つの要求の中の、すべての試行と付け替えを合わせた長さ */
export const STORE_WAIT_MS = 3000;

/** 上限の時間のうちに置き場の返事が無かった（エラー収集に、この名前だけが出る） */
export class ShareStoreTimeout extends Error {}

/**
 * 保存・移動・削除のあと、公開中のノートの写しを合わせる。移動の付け替えのほかは、結果を待たない（defer に渡す）。
 * 失敗してもノートの保存は成功のままで、公開ページに「古い」印を残して次の機会にやり直す。
 * report には、種類だけを渡す（リンクの ID やノート名は送らない）
 */
export function createShareSync(opts: {
  store: ShareStore;
  actor: Actor;
  defer: (job: Promise<unknown>) => void;
  report: (kind: "update" | "move" | "delete" | "stop", error: unknown) => void;
  /** 保存で公開ページも自動で更新するか。既定は AUTO_PUBLISH（テストで切り替える） */
  auto?: boolean;
  /** 置き場を待つ時間の上限。既定は STORE_WAIT_MS（テストで短くする） */
  waitMs?: number;
}): ShareSync {
  const { store, actor } = opts;
  const key = repoKey(actor.repo);
  const report: typeof opts.report = (kind, error) => {
    try {
      opts.report(kind, error);
    } catch {}
  };
  // 保存の返事に影響しないよう、ここで起きたことは何も外に出さない。返す Promise は投げない
  const run = (kind: "update" | "move" | "delete", job: () => Promise<void>): Promise<void> => {
    const done = job().catch((e) => report(kind, e));
    try {
      opts.defer(done);
    } catch (e) {
      report(kind, e);
    }
    return done;
  };

  let remaining = opts.waitMs ?? STORE_WAIT_MS;
  /** job を、残りの時間だけ待つ。済めば true、時間切れなら false（job は止まらず、裏で続く） */
  const waitFor = async (job: Promise<unknown>): Promise<boolean> => {
    const begun = Date.now();
    let expire = () => {};
    const expired = new Promise<false>((resolve) => (expire = () => resolve(false)));
    const timer = setTimeout(expire, remaining);
    const done = await Promise.race([job.then(() => true), expired]);
    clearTimeout(timer);
    remaining = done ? Math.max(0, remaining - (Date.now() - begun)) : 0;
    return done;
  };

  // その場所にファイルが無いと分かった時刻。これより前に作られた公開は前のノートのもので、あとに作られた公開は、保存や移動のあとで
  // 共有を押された新しいもの。返事のあとに動く処理は、この時刻で見分けて、新しい公開を止めない。
  // 新しい公開は、GitHub への送信が済んでからでないと作れないので、時刻は重ならない。同じ時刻なら、漏れないように前のものとして扱う
  const emptyAt = new Map<string, number>();
  const madeBefore = (meta: ShareMeta, time: number) => Date.parse(meta.createdAt) <= time;

  /** どの件が失敗しても残りは進め、最後に最初の失敗を投げる（やり直しでは、止まっていない件だけが残る） */
  const stopAll = async (ids: string[]) => {
    const failed = (await Promise.allSettled(ids.map((id) => store.turnOff(id)))).find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  };
  /**
   * 送る前に、places に残った公開を探して止める。3回まで試し、全部の試行を合わせて残りの時間だけ待つ。3回とも失敗したか、時間が
   * 過ぎたら記録して、保存や移動は続ける（公開用の置き場の障害で、共有を使っていない人の保存や移動まで止めない）。投げない。
   * やり直しでは、前に見つけた ID に turnOff をもう一度呼ぶ。墓標は書けたが後片付けで失敗した公開は、探し直しでは
   * 見つからない（オフの扱い）ので、見つけた ID を覚えておき、turnOff に後片付けの続きをさせる
   */
  const stopBeforeSend = async (places: string[], find: () => Promise<string[]>): Promise<void> => {
    const now = Date.now();
    for (const place of places) emptyAt.set(place, now);
    // 前の試行で時間を使い切っている。止めるのは、保存や移動のあとの処理に任せる
    if (remaining <= 0) return;
    let expired = false;
    const attempts = async () => {
      const ids = new Set<string>();
      let last: unknown;
      for (let attempt = 0; attempt < STOP_ATTEMPTS && !expired; attempt++) {
        try {
          const found = await find();
          // 時間が過ぎてから届いた結果には、保存のあとで共有された公開が混ざりうるので使わない。
          // 過ぎる前に見つけた公開は前のノートのものなので、止め始めていたら最後まで続ける
          if (expired) return;
          for (const id of found) ids.add(id);
          await stopAll([...ids]);
          return;
        } catch (e) {
          last = e;
        }
      }
      if (!expired) report("stop", last);
    };
    const job = attempts();
    if (await waitFor(job)) return;
    expired = true;
    report("stop", new ShareStoreTimeout());
    try {
      opts.defer(job);
    } catch {}
  };

  /** 公開を移動先に付け替える。移動先でほかの公開がすでに始まっていたら、付け替えるほうを止める（1つのノートに2本のリンクにしない） */
  const relocate = async (found: Found | null, destination: string): Promise<void> => {
    const source = found?.meta.path;
    for (let attempt = 0; found && found.meta.path === source && attempt < 3; attempt++) {
      const result = await store.relocate(found, destination);
      if (result === "taken") await store.turnOff(found.meta.id);
      if (result !== "retry") return;
      found = await store.find(found.meta.id);
    }
  };

  return {
    async beforeCommit(createdPaths) {
      const paths = createdPaths.filter(isSharablePath);
      if (paths.length === 0) return;
      await stopBeforeSend(paths, async () => (await store.findByPaths(key, paths)).map((f) => f.meta.id));
    },

    async beforeMove(destination, folder) {
      if (!folder && !isSharablePath(destination)) return;
      await stopBeforeSend([destination], async () =>
        folder
          ? (await store.listRepo(key)).filter((m) => m.path.startsWith(destination + "/")).map((m) => m.id)
          : (await store.findByPaths(key, [destination])).map((f) => f.meta.id),
      );
    },

    committed(files) {
      const notes = files.filter((f) => isSharablePath(f.path));
      if (notes.length === 0) return;
      const sourceAt = Date.now();
      const leftover = (meta: ShareMeta) => madeBefore(meta, emptyAt.get(meta.path) ?? sourceAt);
      void run("update", async () => {
        const isCreated = (f: Found) => notes.find((n) => n.path === f.meta.path)?.created === true;
        // 新しく作られた場所の止める処理を先に回す（あとの件の譲りに巻き込まない）
        const shared = (await store.findByPaths(key, notes.map((n) => n.path))).sort((a, b) => Number(isCreated(b)) - Number(isCreated(a)));
        for (const found of shared) {
          const note = notes.find((n) => n.path === found.meta.path)!;
          try {
            if (note.created) {
              // 新しく作られたノートの場所に、前のノートの公開が残っていた（GitHub やアプリで消えたあとだった）。
              // ふつうは送る前に止めてある（beforeCommit）。止められなかったとき（3回失敗した、時間が過ぎた）は、ここでもう一度止める。
              // 保存のあとに共有を押されて作られた新しい公開には触らない。順番を譲る前に済ませる
              if (leftover(found.meta)) await store.turnOff(found.meta.id);
              continue;
            }
            // 1件ごとに、保存の返事や、ほかの人の要求へ順番を譲る（1件の変換は重いことがあり、続けて何件も走らせると、同じ場所で動く
            // ほかの要求が、その間ずっと待たされる）。最初の1件の前にも譲るので、保存の返事は写しの更新より先に返る
            await yieldToOthers();
            if (!(opts.auto ?? AUTO_PUBLISH)) {
              await store.markStale(found.meta.id);
              continue;
            }
            const bytes = Uint8Array.from(atob(note.content), (c) => c.charCodeAt(0));
            await rewrite(store, actor, found, { text: new TextDecoder().decode(bytes), sha: note.sha, sourceAt });
          } catch (e) {
            await store.markStale(found.meta.id).catch(() => {});
            opts.report("update", e);
          }
        }
      });
    },

    async moved(source, destination, folder) {
      // 画像などの移動では、置き場を見ない（公開があるのはノートの場所だけ）
      if (!folder && !isSharablePath(source) && !isSharablePath(destination)) return;
      const since = emptyAt.get(destination) ?? Date.now();
      const job = run("move", async () => {
        // 移動先には、移動の時点でファイルが無かった。そこに前からの公開が残っていたら（beforeMove で止められなかった）、
        // 付け替えの前に止める（前のリンクに、別のノートの本文が出たり、1つのノートに2本のリンクができたりしないように）
        if (!folder) {
          const [found, there] = await Promise.all([store.findByNote(key, source), store.findByNote(key, destination)]);
          if (there && madeBefore(there.meta, since)) await store.turnOff(there.meta.id);
          await relocate(found, destination);
          return;
        }
        // フォルダごとの移動。中の公開中のノートの場所を付け替える。古い索引が残っていると同じ公開が2回出るので、1つにする
        const shared = [...new Map((await store.listRepo(key)).map((m) => [m.id, m])).values()];
        // 1件が失敗しても、残りの付け替えは続ける（止めると、名前を変えただけのノートが古いパスのまま残り、リンクが死ぬ）
        const each = (metas: ShareMeta[], act: (meta: ShareMeta) => Promise<unknown>) =>
          Promise.all(metas.map((meta) => act(meta).catch((e) => report("move", e))));
        await each(shared.filter((m) => m.path.startsWith(destination + "/") && madeBefore(m, since)), (m) => store.turnOff(m.id));
        await each(shared.filter((m) => m.path.startsWith(source + "/")), async (m) => {
          const found = await store.find(m.id);
          if (found?.meta.path === m.path) await relocate(found, destination + m.path.slice(source.length));
        });
      });
      if (remaining > 0 && !(await waitFor(job))) report("move", new ShareStoreTimeout());
    },

    deleted(path) {
      const deletedAt = Date.now();
      void run("delete", async () => {
        const found = await store.findByNote(key, path);
        // 返事のあとに同じ場所で作り直され、共有された新しい公開は止めない
        if (found && madeBefore(found.meta, deletedAt)) await store.turnOff(found.meta.id);
      });
    },
  };
}
