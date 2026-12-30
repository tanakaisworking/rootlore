// vault-web: サイドバーの「タイムライン」。最近変わったファイルを、新しい順に並べる。
// 更新時刻は GitHub のコミットから取る（ファイルの一覧＝ツリーには時刻がない）。
// - コミットの一覧（/commits、30件ずつ）と、1件ずつの詳細（/commits/{sha}。変わったファイル）を読む。
//   詳細は SHA で決まるので Worker が immutable で返し、2回目からはブラウザのキャッシュから読む
//   （呼び出しが増えるのは新しいコミットの分だけ）。Worker の口はホームと同じで、増やしていない
// - 起動直後は前回の一覧（localStorage）をすぐ出し、裏で読み直す
// - この画面で保存・作成したら、同期を待たずに先頭へ足す（recordRecentChange）。同期が終わると読み直す
// 画面は components/vault_web_sidebar_sections.tsx

import { githubApiFetch } from "./vault_web_fetch.ts";
import { reportException } from "./vault_web_error_reports.ts";
import { language } from "./vault_web_i18n.ts";

export type RecentEntry = { path: string; time: number };

export type RecentCommit = {
  sha: string;
  commit: {
    author?: { date: string } | null;
    committer?: { date: string } | null;
  };
  files?: { filename: string; status: string; previous_filename?: string }[];
};

/** 最初に出す件数と、「さらに表示」で増やす件数 */
export const RECENT_PAGE = 30;
/**
 * 1回の読み込みでたどるコミットの上限（30件 × 2）。同じファイルを何度も直すリポジトリでも、
 * 初めて開いたときの呼び出しを約60回までに抑える（2回目からは詳細がキャッシュから出る）。
 * 30件に届かなければ、そこまでを出し、「さらに表示」で続きを読む
 */
const MAX_COMMIT_PAGES_PER_LOAD = 2;
const COMMITS_PER_PAGE = 30;
/** 1つのコミットで見るファイルの数。大きなコミットでも詳細は1回で済ませる */
export const FILES_PER_COMMIT = 100;
/** 前回の一覧として残す件数 */
const CACHE_LIMIT = 100;

/** サイドバーに出すファイルか。「.」で始まるフォルダやファイル（.github、.obsidian など）は出さない */
export function isListedPath(path: string): boolean {
  return path !== "" && !path.split("/").some((part) => part.startsWith("."));
}

function commitTime(c: RecentCommit): number {
  const date = c.commit.committer?.date ?? c.commit.author?.date;
  return date ? Date.parse(date) : Number.NaN;
}

/**
 * 新しい順のコミットから、ファイルごとに最後に変わった時刻を集める。
 * 消されたファイル・名前を変える前のファイルは、それより古いコミットに出てきても並べない
 */
export function collectRecent(commits: RecentCommit[], limit: number): RecentEntry[] {
  const seen = new Set<string>();
  const entries: RecentEntry[] = [];
  for (const c of commits) {
    const time = commitTime(c);
    if (!Number.isFinite(time)) continue;
    for (const file of c.files ?? []) {
      if (file.previous_filename) seen.add(file.previous_filename);
      if (seen.has(file.filename)) continue;
      seen.add(file.filename);
      if (file.status === "removed" || !isListedPath(file.filename)) continue;
      entries.push({ path: file.filename, time });
      if (entries.length >= limit) return sortRecent(entries);
    }
  }
  return sortRecent(entries);
}

/** 新しい順。同じ時刻なら名前順（並びが読み込みごとに揺れないように） */
export function sortRecent(entries: RecentEntry[]): RecentEntry[] {
  return [...entries].sort((a, b) => b.time - a.time || a.path.localeCompare(b.path));
}

/** この画面で保存したものを足す。同じファイルは新しいほうの時刻だけ残す */
export function mergeRecent(base: RecentEntry[], extra: RecentEntry[]): RecentEntry[] {
  const latest = new Map<string, number>();
  for (const e of [...base, ...extra]) {
    const known = latest.get(e.path);
    if (known === undefined || e.time > known) latest.set(e.path, e.time);
  }
  return sortRecent([...latest].map(([path, time]) => ({ path, time })));
}

/** ノート（.md）は拡張子を外した名前で開く。ほかのファイルはそのまま */
export function recentTarget(path: string): string {
  return path.endsWith(".md") ? path.slice(0, -3) : path;
}

/** 表示する名前と、補助に出すフォルダ */
export function recentLabel(path: string): { name: string; folder: string } {
  const target = recentTarget(path);
  const slash = target.lastIndexOf("/");
  return { name: target.slice(slash + 1), folder: slash >= 0 ? target.slice(0, slash) : "" };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** 「たった今」「3分前」「2時間前」「昨日」「3日前」。1週間より前は日付 */
export function relativeTime(time: number, now: number, lang: "ja" | "en" = language): string {
  const locale = lang === "ja" ? "ja-JP" : "en-US";
  const diff = Math.max(0, now - time);
  if (diff < MINUTE) return lang === "ja" ? "たった今" : "just now";
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  // Intl は日本語でも「3 分前」と空ける。画面の日本語に合わせて詰める
  const rtf = (value: number, unit: Intl.RelativeTimeFormatUnit) => {
    const text = format.format(value, unit);
    return lang === "ja" ? text.replace(/\s+/g, "") : text;
  };
  if (diff < HOUR) return rtf(-Math.floor(diff / MINUTE), "minute");
  // 24時間以内でも、日付が変わっていれば「昨日」にする
  const days = calendarDays(time, now);
  if (diff < DAY && days === 0) return rtf(-Math.floor(diff / HOUR), "hour");
  if (days < 7) return rtf(-Math.max(1, days), "day");
  const then = new Date(time);
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(then.getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }),
  }).format(then);
}

function calendarDays(time: number, now: number): number {
  const a = new Date(time);
  const b = new Date(now);
  const start = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.round((start(b) - start(a)) / DAY);
}

// --- 読み込みと、画面に渡す中身 ---

export type RecentRepo = { owner: string; repo: string; branch: string };

export type RecentState = {
  entries: RecentEntry[];
  /** 読み込み中 */
  loading: boolean;
  /** 最後の読み込みに失敗した */
  failed: boolean;
  /** まだ古いコミットがある（「さらに表示」を出す） */
  hasMore: boolean;
  /** 一度でも読み込みが終わった（前回の一覧だけを出している間は false） */
  loaded: boolean;
};

type Fetch = typeof githubApiFetch;

type Loader = {
  repo: RecentRepo;
  apiBase: string;
  fetchApi: Fetch;
  storage: Pick<Storage, "getItem" | "setItem"> | undefined;
  limit: number;
  commits: RecentCommit[];
  nextPage: number;
  exhausted: boolean;
  local: RecentEntry[];
  run: number;
  /** 最後に読み込みを始めた時刻 */
  refreshedAt: number;
  state: RecentState;
  listeners: Set<() => void>;
  /** 画面に渡すもの。同じ読み込み係には同じものを返す（画面の useEffect が毎回やり直さないように） */
  api?: RecentApi;
};

let current: Loader | undefined;

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** 「ローカルのデータを削除」とログアウト（logout_cleanup.ts）で消えるよう、silverbullet. で始める */
function cacheKey(repo: RecentRepo): string {
  return `silverbullet.vw-recent:${repo.owner}/${repo.repo}/${repo.branch}`;
}

function readCache(loader: Loader): RecentEntry[] {
  try {
    const parsed = JSON.parse(loader.storage?.getItem(cacheKey(loader.repo)) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (e): e is RecentEntry =>
        typeof e?.path === "string" && typeof e?.time === "number" && isListedPath(e.path),
    );
  } catch {
    return [];
  }
}

function writeCache(loader: Loader, entries: RecentEntry[]) {
  try {
    loader.storage?.setItem(cacheKey(loader.repo), JSON.stringify(entries.slice(0, CACHE_LIMIT)));
  } catch {
    // 残せなくても、開いている間の表示には効かせる
  }
}

function emit(loader: Loader, patch: Partial<RecentState>) {
  loader.state = { ...loader.state, ...patch };
  for (const listener of loader.listeners) listener();
}

/**
 * 最新の一覧を持つもの。リポジトリごとに1つ（タブの中で共有する）。
 * テストでは fetchApi と storage を差し替える
 */
export function recentLoader(
  repo: RecentRepo,
  apiBase: string,
  options: { fetchApi?: Fetch; storage?: Pick<Storage, "getItem" | "setItem"> } = {},
) {
  const same =
    current &&
    current.repo.owner === repo.owner &&
    current.repo.repo === repo.repo &&
    current.repo.branch === repo.branch &&
    current.apiBase === apiBase &&
    !options.fetchApi;
  if (!same) {
    const loader: Loader = {
      repo,
      apiBase,
      fetchApi: options.fetchApi ?? githubApiFetch,
      storage: "storage" in options ? options.storage : storage(),
      limit: RECENT_PAGE,
      commits: [],
      nextPage: 1,
      exhausted: false,
      local: [],
      run: 0,
      refreshedAt: 0,
      state: { entries: [], loading: false, failed: false, hasMore: false, loaded: false },
      listeners: new Set(),
    };
    loader.state = { ...loader.state, entries: readCache(loader) };
    current = loader;
  }
  return (current!.api ??= api(current!));
}

function api(loader: Loader) {
  return {
    get state() {
      return loader.state;
    },
    subscribe(listener: () => void): () => void {
      loader.listeners.add(listener);
      return () => loader.listeners.delete(listener);
    },
    /** 最初から読み直す（起動時と、同期が終わったとき）。詳細はキャッシュから読むので、増えるのは新しいコミットの分 */
    refresh: () => load(loader, true),
    /** サイドバーを開き直したとき。直前に読んでいれば読み直さない */
    refreshIfStale: (maxAge: number) =>
      Date.now() - loader.refreshedAt < maxAge ? Promise.resolve() : load(loader, true),
    /** 「さらに表示」 */
    more: () => {
      loader.limit += RECENT_PAGE;
      return load(loader, false);
    },
    /** 読み込んだコミット（新しい順、ファイルの一覧つき）。ファイル名の横の時刻が、前回から変わったファイルを知るのに使う */
    commits: (): RecentCommit[] => loader.commits,
    /** この画面で保存・作成した */
    record: (path: string, time = Date.now()) => {
      if (!isListedPath(path)) return;
      loader.local = mergeRecent(loader.local, [{ path, time }]);
      emit(loader, { entries: mergeRecent(loader.state.entries, [{ path, time }]) });
    },
  };
}

export type RecentApi = ReturnType<typeof api>;

/** この画面で保存・作成したら呼ぶ（vault_web_save.ts、vault_web_new_note.ts）。最新をまだ開いていなければ何もしない */
export function recordRecentChange(path: string): void {
  if (current) recentLoaderApi(current).record(path);
}

function recentLoaderApi(loader: Loader): RecentApi {
  return (loader.api ??= api(loader));
}

/** GitHub が断った（通信の失敗とは分ける）。報告にはステータスだけを入れ、ファイル名やリポジトリ名は入れない */
class RecentHttpError extends Error {
  constructor(readonly status: number, what: string) {
    super(`recent ${what}: HTTP ${status}`);
  }
}

async function load(loader: Loader, fresh: boolean): Promise<void> {
  const run = ++loader.run;
  const startedAt = Date.now();
  // 「さらに表示」で深く読んでいれば、読み直しでも同じ深さまで読む（一覧が縮まないように。詳細はキャッシュから出る）
  const maxPages = fresh ? Math.max(MAX_COMMIT_PAGES_PER_LOAD, loader.nextPage - 1) : MAX_COMMIT_PAGES_PER_LOAD;
  if (fresh) {
    loader.refreshedAt = startedAt;
    loader.commits = [];
    loader.nextPage = 1;
    loader.exhausted = false;
  }
  emit(loader, { loading: true, failed: false });
  // 途中経過を出すのは、まだ何も出していないときと「さらに表示」だけ（前回の一覧を短い一覧で置き換えない）
  const progressive = !fresh || loader.state.entries.length === 0;
  const base = `/repos/${loader.repo.owner}/${loader.repo.repo}`;
  try {
    let entries = collectRecent(loader.commits, loader.limit);
    let pages = 0;
    while (entries.length < loader.limit && !loader.exhausted && pages < maxPages) {
      pages++;
      const res = await loader.fetchApi(
        loader.apiBase,
        `${base}/commits?sha=${encodeURIComponent(loader.repo.branch)}&per_page=${COMMITS_PER_PAGE}&page=${loader.nextPage}`,
      );
      if (!res.ok) throw new RecentHttpError(res.status, "commits");
      const list = (await res.json()) as RecentCommit[];
      if (run !== loader.run) return;
      loader.nextPage++;
      if (list.length < COMMITS_PER_PAGE) loader.exhausted = true;
      // 詳細は4件ずつ。足りたところで止める
      for (let i = 0; i < list.length && entries.length < loader.limit; i += 4) {
        const details = await Promise.all(
          list.slice(i, i + 4).map(async (c) => {
            const r = await loader.fetchApi(
              loader.apiBase,
              `${base}/commits/${c.sha}?per_page=${FILES_PER_COMMIT}`,
              { cache: "default" },
            );
            if (!r.ok) throw new RecentHttpError(r.status, "commit");
            return (await r.json()) as RecentCommit;
          }),
        );
        if (run !== loader.run) return;
        loader.commits.push(...details);
        entries = collectRecent(loader.commits, loader.limit);
        if (progressive) emit(loader, { entries: mergeRecent(entries, loader.local) });
      }
      // 一覧の途中で止めたときは、残りを次の「さらに表示」で読む
      const read = loader.commits.length % COMMITS_PER_PAGE;
      if (read !== 0 && !loader.exhausted) {
        loader.commits = loader.commits.slice(0, loader.commits.length - read);
        loader.nextPage--;
        break;
      }
    }
    // 読み込みを始める前にこの画面で保存したものは、もうコミットに入っている
    loader.local = loader.local.filter((e) => e.time > startedAt);
    const merged = mergeRecent(entries, loader.local);
    writeCache(loader, merged);
    emit(loader, {
      entries: merged,
      loading: false,
      loaded: true,
      hasMore: !loader.exhausted || collectRecent(loader.commits, Infinity).length > entries.length,
    });
  } catch (e) {
    if (run !== loader.run) return;
    console.error("[vault-web] recent", e);
    // GitHub に断られた（レート制限の 403 など）は送って気づけるようにする。ログイン切れ（401）と通信の失敗は送らない
    if (e instanceof RecentHttpError && e.status !== 401) reportException(e);
    emit(loader, { loading: false, failed: true });
  }
}

/** テスト用 */
export function resetRecentForTests() {
  current = undefined;
}
