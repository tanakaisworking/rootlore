// vault-web: ノートをリンクで公開する（リンクを知っている人が、アカウントなしで読める）。
// 画面の側の持ち物は、公開中の一覧（Worker の /v/api/share、worker/share_api.ts）と、操作（オン・オフ・更新）。
// 公開ページそのものは Worker が /s/<ID> で配る（worker/share_public.ts）。公開の写しは、保存したときに Worker が自動で合わせる。
// 画面を開いたとき、公開した版と今の版を比べて、食い違いがあれば作り直しを頼む（GitHub 上で直したノートや、デスクトップ版で直したノートのため）。
// 公開機能は /.config の shareEnabled が true のときだけ使える。デスクトップ版の画面は、対応した版が出るまで shareEnabled を持たず、何も出ない

import type { Client } from "./client.ts";
import type { CommandHook } from "./plugos/hooks/command.ts";
import { githubApiFetch } from "./vault_web_fetch.ts";
import { gitBlobSha } from "./vault_web_save.ts";
import { otherRepoMessage, t } from "./vault_web_i18n.ts";
import { subscribeLastSync } from "./vault_web_last_sync.ts";

export const shareLinkCommand = "Vault: Share link";

export type SharedNote = {
  id: string;
  url: string;
  path: string;
  title: string;
  /** "owner/repo"（小文字） */
  repo: string;
  /** 公開した人の GitHub のログイン名 */
  owner: string;
  mine: boolean;
  createdAt: string;
  updatedAt: string;
  /** 公開ページが古いままになっている（自動の更新に失敗した） */
  stale: boolean;
  sha: string;
  /** 今のノートが公開できない形のとき、その理由。公開ページは読めない状態になっている。直して保存すると、同じリンクでまた読める */
  blocked?: SharedBlocked | null;
  /** 入れられなかった画像の数。理由ごと */
  skipped: Record<string, number>;
};

export type SharedBlocked = { reason: "comment" | "too_large"; line?: number };

export type ShareErrorCode =
  | "permission"
  | "too_large"
  | "comment"
  | "not_allowed"
  | "limit"
  | "rate_limited"
  | "not_found"
  | "bad_path"
  | "busy"
  | "repo"
  | "login"
  | "refresh"
  | "disabled"
  | "network"
  | "server";

export type ShareResult = { ok: true; share?: SharedNote; gone?: boolean } | { ok: false; error: ShareErrorCode; line?: number };

type Repo = { owner: string; repo: string };
type FetchApi = typeof githubApiFetch;

/** 公開できるノートの場所か（worker/share_sync.ts の isSharablePath と同じ決まり） */
export function isSharablePath(path: string | undefined): path is string {
  return (
    !!path &&
    path.endsWith(".md") &&
    !path.startsWith("Library/") &&
    !path.split("/").some((segment) => segment === "" || segment.startsWith(".")) &&
    new TextEncoder().encode(path).length <= 600
  );
}

/** 公開機能を使える画面か（Worker が有効にしていて、この人が SHARE_LOGINS に載っていて、リポジトリを開いている）。オンにする操作も出す */
export function shareAvailable(client: Pick<Client, "bootConfig">): boolean {
  const config = client.bootConfig as { shareEnabled?: boolean; githubRepo?: Repo | null; connected?: boolean };
  return config.shareEnabled === true && !!config.githubRepo && config.connected !== false;
}

/**
 * 共有の画面に出す、当社の利用規約の URL。Worker が rootlore.app で動いているとき（legalLinks が true で termsUrl がある）だけ。
 * 自分のサーバーとデスクトップ版の画面では null（リンクを出さない）
 */
export function termsLinkUrl(client: Pick<Client, "bootConfig">): string | null {
  const config = client.bootConfig as { legalLinks?: boolean; termsUrl?: string };
  return config.legalLinks === true && typeof config.termsUrl === "string" && /^https:\/\//.test(config.termsUrl) ? config.termsUrl : null;
}

/**
 * 公開中のノートの一覧・オフ・更新を出す画面か。上に加えて、SHARE_LOGINS に載っていないが、前に公開したノートが残っている人
 * （shareManage）。この人には、オンにする操作は出さない
 */
export function shareManageAvailable(client: Pick<Client, "bootConfig">): boolean {
  const config = client.bootConfig as { shareEnabled?: boolean; shareManage?: boolean; githubRepo?: Repo | null; connected?: boolean };
  return (config.shareEnabled === true || config.shareManage === true) && !!config.githubRepo && config.connected !== false;
}

export function repoKeyOf(repo: Repo): string {
  return (repo.owner + "/" + repo.repo).toLowerCase();
}

/** 入れられなかった画像の説明（理由ごと）。1つも無ければ空 */
export function skippedMessages(skipped: Record<string, number>): string[] {
  const reasons: [string, (n: number) => string][] = [
    ["too_many", (n) => t(`20枚を超えた画像 ${n}枚`, `${n} images beyond the 20-image limit`)],
    ["too_large", (n) => t(`大きすぎる画像 ${n}枚（1枚 5 MB まで）`, `${n} images over 5 MB`)],
    ["too_large_total", (n) => t(`合計 10 MB を超えた画像 ${n}枚`, `${n} images beyond the 10 MB total`)],
    ["not_found", (n) => t(`見つからない画像 ${n}枚`, `${n} images that weren't found`)],
    ["unsupported", (n) => t(`対応していない画像 ${n}枚（PNG・JPEG・GIF・WebP のみ）`, `${n} unsupported images (PNG, JPEG, GIF and WebP only)`)],
    // 共有する画像の写しからは、撮影場所などの情報を取り除く。AVIF は安全に取り除けないので共有しない
    ["avif", (n) => t(`AVIF 画像 ${n}枚（撮影場所などの情報を取り除けないため共有しません）`, `${n} AVIF images (not shared, because their location and other details can't be removed)`)],
    ["unprocessable", (n) => t(`整えられなかった画像 ${n}枚（壊れているか、撮影場所などの情報を取り除けませんでした）`, `${n} images that couldn't be prepared (damaged, or their location and other details couldn't be removed)`)],
  ];
  return reasons.filter(([key]) => (skipped[key] ?? 0) > 0).map(([key, text]) => text(skipped[key]!));
}

/** （最初の印は N 行目）。どの行か分かるときだけ */
function markLine(line: number | undefined): string {
  return line ? t(`（最初の印は${line}行目）`, ` on line ${line}`) : "";
}

/** 公開中のノートが公開できない形になっているときの、理由と直し方 */
export function blockedMessage(blocked: SharedBlocked): string {
  if (blocked.reason === "comment") {
    const where = markLine(blocked.line);
    return t(
      `コメントの印（%% または <!--）があるため、公開ページを読めない状態にしています${where}。印を消して保存すると、同じリンクでまた読めます。`,
      `This note has a comment mark (%% or <!--)${where}, so the page can't be opened. Remove the mark and save, and the same link works again.`,
    );
  }
  return t(
    "ノートが大きすぎるか、行・記号・入れ子・字下げが多すぎます（128 KB、2,500 行まで）。長い段落や一覧は空行で区切るか、ノートを分けてください。",
    "This note is too large, or has too many lines, symbols, nested items, or too much indentation (up to 128 KB and 2,500 lines). Break long runs of text with blank lines, or split the note.",
  );
}

export function errorMessage(code: ShareErrorCode, line?: number): string {
  switch (code) {
    case "comment": {
      const where = markLine(line);
      return t(
        `コメントの印（%% または <!--）があるため、このノートは共有できません${where}。印を消すと共有できます。`,
        `This note can't be shared because it has a comment mark (%% or <!--)${where}. Remove the mark to share it.`,
      );
    }
    case "not_allowed":
      return t("共有は、まだ一部の人だけが使えます。", "Sharing is only available to some people for now.");
    case "permission":
      return t("このリポジトリに書き込める人だけが共有できます。", "Only people who can write to this repository can share its notes.");
    case "too_large":
      return t(
        "ノートが大きすぎるか、行・記号・入れ子・字下げが多すぎて共有できません（128 KB、2,500 行まで）。長い段落や一覧は空行で区切るか、ノートを分けてください。",
        "This note is too large, or has too many lines, symbols, nested items, or too much indentation, to share (up to 128 KB and 2,500 lines). Break long runs of text with blank lines, or split the note.",
      );
    case "limit":
      return t("共有できるノートは50件までです。使っていないリンクをオフにしてください。", "You can share up to 50 notes. Turn off links you no longer need.");
    case "rate_limited":
      return t("操作が続いています。1分ほど待ってから、もう一度お試しください。", "Too many requests. Wait a minute, then try again.");
    case "not_found":
      return t("ノートが見つかりません。最新の状態に更新して、もう一度お試しください。", "Couldn't find the note. Refresh from GitHub, then try again.");
    case "bad_path":
      return t("このノートは共有できません。", "This note can't be shared.");
    case "busy":
      return t("ほかの操作と重なりました。もう一度お試しください。", "Another change was in progress. Try again.");
    case "repo":
      return otherRepoMessage();
    case "login":
    case "refresh":
      return t("ログインし直してから、もう一度お試しください。", "Sign in again, then try again.");
    case "disabled":
      return t("共有は、いまは使えません。", "Sharing isn't available right now.");
    case "network":
      return t("通信できませんでした。接続を確かめて、もう一度お試しください。", "Couldn't connect. Check your connection and try again.");
    default:
      return t("共有を変更できませんでした。もう一度お試しください。", "Couldn't change sharing. Try again.");
  }
}

const KNOWN: ShareErrorCode[] = ["permission", "too_large", "comment", "not_allowed", "limit", "rate_limited", "not_found", "bad_path", "busy", "repo", "login", "refresh", "disabled"];

async function answer(res: Response): Promise<ShareResult> {
  const body = (await res.json().catch(() => ({}))) as { share?: SharedNote; gone?: boolean; error?: string; line?: unknown };
  if (res.ok) return { ok: true, share: body.share, gone: body.gone };
  const code = KNOWN.find((known) => known === body.error);
  return { ok: false, error: code ?? "server", ...(typeof body.line === "number" ? { line: body.line } : {}) };
}

/** 同期のあと、1回に作り直しを頼む件数の上限 */
const RECONCILE_BATCH = 5;

export class LinkShares {
  shares: SharedNote[] = [];
  /** 一覧を読み込んだか。読む前は、公開中かどうか分からない */
  loaded = false;
  loadFailed = false;
  /** 操作中の ID（公開前は path）。ボタンを押せなくする */
  busy = new Set<string>();
  dialogOpen = false;
  private listeners = new Set<() => void>();
  private loading?: Promise<void>;
  private reconcilingSince = 0;
  private reconciledAt = 0;

  constructor(
    private readonly client: Pick<Client, "bootConfig">,
    private readonly fetchApi: FetchApi = githubApiFetch,
    private readonly origin: () => string = () => document.baseURI.replace(/\/*$/, ""),
  ) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  emit(): void {
    for (const listener of this.listeners) listener();
  }

  /** ダイアログの開閉 */
  setDialog(open: boolean): void {
    this.dialogOpen = open;
    this.emit();
  }

  private get repo(): Repo | null | undefined {
    return (this.client.bootConfig as { githubRepo?: Repo | null }).githubRepo;
  }

  private call(path: string, init: RequestInit = {}): Promise<Response> {
    const repo = this.repo;
    const headers = new Headers(init.headers);
    if (init.method && init.method !== "GET" && repo) headers.set("X-Rootlore-Repo", repo.owner + "/" + repo.repo);
    if (init.body) headers.set("Content-Type", "application/json");
    return this.fetchApi(this.origin() + "/api/share", path, { ...init, headers }, { redirectToLogin: false });
  }

  /** いま開いているノートの公開（無ければ undefined）。別のリポジトリの同じ名前のノートとは混ぜない */
  forPath(path: string | undefined): SharedNote | undefined {
    const repo = this.repo;
    if (!repo || !path) return undefined;
    const key = repoKeyOf(repo);
    return this.shares.find((s) => s.repo === key && s.path === path);
  }

  /** 公開中の一覧を読む。同時に何度呼んでも読むのは1回 */
  load(): Promise<void> {
    this.loading ??= (async () => {
      try {
        const res = await this.call("", { method: "GET" });
        if (res.ok) {
          const body = (await res.json()) as { shares?: SharedNote[] };
          this.shares = body.shares ?? [];
          this.loadFailed = false;
        } else {
          this.loadFailed = true;
        }
      } catch {
        this.loadFailed = true;
      } finally {
        this.loaded = true;
        this.loading = undefined;
        this.emit();
      }
    })();
    return this.loading;
  }

  private replace(share: SharedNote): void {
    this.shares = [...this.shares.filter((s) => s.id !== share.id), share];
  }

  private async act(key: string, run: () => Promise<Response>, apply: (result: Extract<ShareResult, { ok: true }>) => void): Promise<ShareResult> {
    this.busy.add(key);
    this.emit();
    try {
      const result = await answer(await run());
      if (result.ok) apply(result);
      return result;
    } catch {
      return { ok: false, error: "network" };
    } finally {
      this.busy.delete(key);
      this.emit();
    }
  }

  /** ノートを公開する（オン）。すでに公開中なら同じリンクが返る */
  enable(path: string): Promise<ShareResult> {
    return this.act(
      path,
      () => this.call("", { method: "POST", body: JSON.stringify({ path }) }),
      (result) => result.share && this.replace(result.share),
    );
  }

  /** 公開をやめる（オフ）。すでにやめていても成功にする */
  disable(id: string): Promise<ShareResult> {
    return this.act(
      id,
      () => this.call("/" + encodeURIComponent(id), { method: "DELETE" }),
      () => {
        this.shares = this.shares.filter((s) => s.id !== id);
      },
    );
  }

  /** GitHub の今のノートで公開ページを作り直す。ノートが無くなっていれば公開をやめた扱いになる */
  refresh(id: string): Promise<ShareResult> {
    return this.act(
      id,
      () => this.call("/" + encodeURIComponent(id) + "/refresh", { method: "POST" }),
      (result) => {
        if (result.gone) this.shares = this.shares.filter((s) => s.id !== id);
        else if (result.share) this.replace(result.share);
      },
    );
  }

  /**
   * 開いているリポジトリで自分が公開したノートのうち、公開した版と今の版が違うもの（と、古い印のあるもの）の作り直しを頼む。
   * ノートが無くなっていれば Worker が公開をやめる。「今の版」はこの端末が最後に GitHub から読み込んだものなので、
   * 同期が終わるたびに呼ぶ。続けて何度も頼まないよう、20秒あけ、同時には1つだけ動かす
   */
  async reconcile(currentSha: (path: string) => Promise<string | undefined>, now = Date.now()): Promise<void> {
    if (this.reconcilingSince || now - this.reconciledAt < 20_000) return;
    this.reconcilingSince = now;
    try {
      await this.reconcileNow(currentSha);
    } finally {
      this.reconciledAt = now;
      this.reconcilingSince = 0;
    }
  }

  private async reconcileNow(currentSha: (path: string) => Promise<string | undefined>): Promise<void> {
    const repo = this.repo;
    if (!repo) return;
    const key = repoKeyOf(repo);
    let asked = 0;
    for (const share of this.shares.filter((s) => s.mine && s.repo === key).slice(0, 50)) {
      let sha: string | undefined;
      try {
        sha = await currentSha(share.path);
      } catch {
        sha = undefined;
      }
      if (share.stale || sha !== share.sha) {
        // 書き込みの回数制限（1分30回）をユーザーの操作と奪い合わないよう、1回に頼むのは数件まで。残りは次の同期で
        if (asked >= RECONCILE_BATCH) break;
        asked++;
        const result = await this.refresh(share.id);
        if (!result.ok && result.error === "rate_limited") break;
      }
    }
  }
}

const instances = new WeakMap<object, LinkShares>();

export function linkShares(client: Client): LinkShares {
  let shares = instances.get(client);
  if (!shares) {
    shares = new LinkShares(client);
    instances.set(client, shares);
  }
  return shares;
}

/** ノートの今の版（blob SHA）。この端末に読み込んである内容から数える。無ければ undefined */
async function localSha(client: Client, path: string): Promise<string | undefined> {
  try {
    const { data } = await client.space.spacePrimitives.readFile(path);
    return await gitBlobSha(data);
  } catch {
    return undefined;
  }
}

export function registerLinkShare(client: Client, hook: CommandHook): void {
  if (!shareManageAvailable(client)) return;
  const shares = linkShares(client);
  // 共有のダイアログ（オンにする操作を含む）は、オンにできる人だけ
  if (shareAvailable(client)) {
    hook.registerCommand({
      name: shareLinkCommand,
      run: async () => {
        if (!isSharablePath(client.currentPath())) {
          client.ui.flashNotification(t("このページは共有できません。共有できるのは、リポジトリ内のノートのみです。", "This page can't be shared. Only notes in the repository can be shared."), "error");
          return;
        }
        shares.setDialog(true);
        void shares.load();
      },
    });
  }
  // 同期が終わるたびに（この端末が GitHub の今の内容を読み込んだあと）、一覧を読み直して古い公開を直す。
  // 同期の知らせが届かない環境のために、15秒たっても動いていなければ1度だけ動かす
  const reconcile = () => void shares.load().then(() => shares.reconcile((path) => localSha(client, path)));
  subscribeLastSync(reconcile);
  setTimeout(reconcile, 15_000);
}

