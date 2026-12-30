// vault-web: 最初の画面（ホーム）の中身。最近のコミットと、そこで変わったノート、
// 草のグラフとグロースグラフの元（/stats/commit_activity）を GitHub から取る。
// ホームのページがないとき、content_manager.ts が vaultWebHome() を呼ぶ。画面は
// components/vault_web_home_view.tsx が、ここに残した中身（homeState）から描く（本文は隠す）。
// 戻す Markdown は、ページの中身（隠れている本文）にする。
// Lua（virtualPage）にしないのは、初回は索引が終わるまで Lua が読み込まれず、数分のあいだ「見つかりません」になるため。

import { githubApiFetch } from "./vault_web_fetch.ts";
import { fetchCommitFiles } from "./vault_web_commit_files.ts";
import type { CommitFile } from "./vault_web_diff.ts";
import { reportException } from "./vault_web_error_reports.ts";
import { t } from "./vault_web_i18n.ts";
import type { ActivityWeek } from "./vault_web_activity.ts";
import type { Growth } from "./vault_web_growth.ts";
import {
  type HomeSnapshot,
  type HomeUpdate,
  createRefreshScheduler,
  readSnapshot,
  refreshHome,
  writeSnapshot,
} from "./vault_web_home_cache.ts";
import { dayRange, mergeTimeline, type RawCommit, type TimelineCommit, toTimelineCommit } from "./vault_web_timeline.ts";

type Repo = { owner: string; repo: string; branch: string };

export const statusLabel: Record<string, string> = {
  added: t("追加", "added"),
  modified: t("変更", "modified"),
  changed: t("変更", "modified"),
  removed: t("削除", "deleted"),
  renamed: t("名前の変更", "renamed"),
  copied: t("複製", "copied"),
};

export const dateFormat = new Intl.DateTimeFormat(t("ja-JP", "en-US"), {
  month: "numeric",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

const recentUpdates = () => t("最近の更新", "Recent updates");

/** コミットのメッセージなど、vault の外から来た文字を Markdown として解釈させない */
export function escapeInline(text: string): string {
  return text.replace(/[\\`*[\]<>~]/g, (ch) => `\\${ch}`);
}

export function renderHome(timeline: TimelineCommit[]): string {
  // ノートの件数は出さない（端末の一覧は同期の途中だと少なく見え、誤解させるため）
  // 画面は homeState から描くので、本文は隠れたまま。ここは見出しと日時・書き手だけの軽い写し
  const lines = [`## ${recentUpdates()}`, ""];
  if (timeline.length === 0) {
    lines.push(t("更新履歴はまだありません。", "No updates yet."));
  }
  for (const c of timeline.slice(0, 20)) {
    const title = c.title || t("（コメントなし）", "(no message)");
    const when = c.date ? dateFormat.format(new Date(c.date)) : "";
    lines.push(`- ${escapeInline(title)} — ${when}${c.author ? ` · ${escapeInline(c.author)}` : ""}`);
  }
  return lines.join("\n");
}

// --- 画面に渡す中身 ---

export type HomeState = {
  /** 最近のコミット（新しい順、軽いメタデータだけ）。取れなかったら null、取る前は undefined */
  timeline?: TimelineCommit[] | null;
  /** 「さらに表示」で足した、timeline より古いコミット */
  extra?: TimelineCommit[];
  /** これより古いコミットは無い（「さらに表示」を出さない） */
  moreDone?: boolean;
  moreLoading?: boolean;
  /** ヒートマップで選んだ日（UTC、YYYY-MM-DD）。無ければ全期間 */
  day?: string;
  /** 選んだ日のコミット。読み込み中は undefined、取れなかったら null */
  dayCommits?: TimelineCommit[] | null;
  /** 展開したコミットの変更ファイル（展開するまで取らない） */
  files?: Record<string, CommitFiles>;
  /** 過去1年の週ごとの数。GitHub が集計中なら "pending"、取れなかったら null */
  activity?: ActivityWeek[] | "pending" | null;
  /** フォルダごとのノートの量の移り変わり。取れなかったら null */
  growth?: Growth | null;
  /** 索引ができたとき、ノートが変わったときに増える（知識マップを作り直す） */
  version: number;
};

let homeState: HomeState = { version: 0 };
const listeners = new Set<() => void>();

export function getHomeState(): HomeState {
  return homeState;
}

export function subscribeHome(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setHomeState(patch: Partial<HomeState>) {
  homeState = { ...homeState, ...patch };
  for (const listener of listeners) listener();
}

/** 索引ができた（client.ts）。知識マップを作り直す */
export function notifyIndexReady() {
  setHomeState({ version: homeState.version + 1 });
}

export type { CommitFile } from "./vault_web_diff.ts";
/** 読み込み中は "loading"、取れなかったら "error" */
export type CommitFiles = CommitFile[] | "loading" | "error";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * ホームを開くとき、GitHub の一覧を確かめ直さずに済むか。同期が終わっていて、端末の一覧
 * （同期のたびに作り直される allKnownFiles）に「ホーム」のノートが無いなら、無いものとしてアプリのホームを出す。
 * （確かめ直すと、その通信の分だけ、ホームを押してから出るまでが遅れる。
 * 外で足したばかりの「ホーム」のノートは、次の同期（「最新の状態に更新」）のあとに開く）
 */
export function canSkipHomeCheck(
  pageName: string,
  indexName: string,
  ready: boolean,
  hasNote: (name: string) => boolean,
): boolean {
  return ready && pageName === indexName && !hasNote(pageName);
}

// --- 前回の結果で先に出し、裏で確かめる ---
// ホームを押したとき GitHub の返事を待たない。保存した前回の結果（vault_web_home_cache.ts）をすぐ出し、
// 画面が落ち着いた（手が空いた）あとに、ブランチの先頭が変わったかだけ確かめる。変わっていなければ何も計算し直さない。
// 変わっていれば、取れたものから順に画面へ渡す。

/** 続けて押しても、確かめに行くのはこの間隔に1回まで（同期が終わったときは待たずに確かめる） */
const CHECK_INTERVAL_MS = 60_000;
/** ノートが変わったあと、索引が追いつくのを待ってから知識マップを作り直す */
const MAP_REBUILD_DELAY_MS = 2_000;

type Context = { apiBase: string; repo: Repo; base: string };
let context: Context | undefined;
let snapshot: HomeSnapshot | undefined;
let snapshotRead = false;
let homeOpened = false;
function localStorageOrUndefined(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** 手が空くまで待つ。requestIdleCallback の無い WebKit では、少し待ってから始める */
function whenIdle(): Promise<void> {
  return new Promise((resolve) => {
    const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => void })
      .requestIdleCallback;
    if (ric) ric(() => resolve(), { timeout: 3000 });
    else setTimeout(resolve, 800);
  });
}

function publish(update: HomeUpdate) {
  setHomeState(update);
}

async function runRefresh(ctx: Context) {
  const before = snapshot;
  try {
    const next = await refreshHome(
      {
        api: (path, init) => githubApiFetch(ctx.apiBase, path, init),
        base: ctx.base,
        branch: ctx.repo.branch,
        publish,
        sleep,
        yieldToUi: sleep.bind(null, 0),
        report: reportException,
      },
      before,
    );
    if (next === before) return;
    snapshot = next;
    writeSnapshot(localStorageOrUndefined(), ctx.repo, next);
    // ノートが変わった。索引が追いついたころに知識マップを作り直す（初めての計算では、まだ作っていない）
    if (before) setTimeout(() => setHomeState({ version: homeState.version + 1 }), MAP_REBUILD_DELAY_MS);
  } catch (e) {
    console.error("[vault-web] home", e);
    reportException(e);
    // 前回の結果が無いときだけ、取れなかったと出す
    const failed: HomeUpdate = {};
    if (homeState.timeline === undefined) failed.timeline = null;
    if (homeState.activity === undefined) failed.activity = null;
    if (homeState.growth === undefined) failed.growth = null;
    setHomeState(failed);
  }
}

const scheduler = createRefreshScheduler({
  now: Date.now,
  whenIdle,
  run: () => (context ? runRefresh(context) : Promise.resolve()),
  intervalMs: CHECK_INTERVAL_MS,
});

/** force は「同期が終わった」とき（「最新の状態に更新」を含む）。間隔を待たずに確かめる */
function scheduleRefresh(force: boolean) {
  if (context) scheduler.schedule(force);
}

/**
 * 同期が終わったら（保存のあと、「最新の状態に更新」、別の端末の変更を読んだ）、ホームを開いたことがあれば確かめ直す。
 * ホームを開いていなければ何もしない（ホームを使わない人の通信を増やさない）
 */
export function watchHomeSync(
  client: { eventHook: { addLocalListener: (name: string, fn: () => void) => void } },
) {
  client.eventHook.addLocalListener("service-worker:space-sync-complete", () => {
    if (homeOpened) scheduleRefresh(true);
  });
}

let activeRepo: (Repo & { disconnected?: boolean }) | undefined;

/**
 * ホームか統計タブを開いたとき。前回の結果があればすぐ出し（画面を開いてから1回だけ読む）、裏で確かめる。
 * 統計タブはホームと同じ取得済みの中身（コミット・草・成長）を使うので、ここを通せば通信は増えない
 */
function startHome(repo: Repo) {
  homeOpened = true;
  if (!snapshotRead) {
    snapshotRead = true;
    snapshot = readSnapshot(localStorageOrUndefined(), repo);
    if (snapshot) {
      setHomeState({
        timeline: snapshot.timeline,
        activity: snapshot.activity ?? undefined,
        growth: snapshot.growth ?? undefined,
      });
    }
  }
  scheduleRefresh(false);
}

/** 統計タブを開いたとき、ホームを開かなくても中身を読み込む */
export function ensureHomeData() {
  if (activeRepo && !activeRepo.disconnected) startHome(activeRepo);
}

export function registerVaultWebHome(apiBase: string, repo: Repo & { disconnected?: boolean }) {
  const base = "/repos/" + repo.owner + "/" + repo.repo;
  context = { apiBase, repo, base };
  activeRepo = repo;
  (globalThis as any).vaultWebHome = async (): Promise<string> => {
    // まだ GitHub に繋いでいなければ、繋ぎ方を案内する（ノートは無い）
    if (repo.disconnected) {
      setHomeState({ timeline: [], activity: [], growth: null });
      return `## ${t("GitHubに接続", "Connect to GitHub")}

${t(
  "まだノートのリポジトリに接続していません。設定の「アカウント」から接続してください。",
  "You haven't connected a notes repository yet. Connect one from Account in Settings.",
)}`;
    }
    startHome(repo);
    // 前回の結果が無いうちは、読み込み中と出す（本文は画面では隠れていて、画面は homeState から描く）
    return homeState.timeline ? renderHome(homeState.timeline) : "## " + t("最近の更新", "Recent updates") + "\n\n" + t("読み込み中…", "Loading…");
  };
}


// --- ヒートマップの日・さらに表示・展開（どれも、操作したときだけ通信する） ---

/** 日付で絞るとき、1 日分を取るページ数の上限（100 件ずつ） */
const DAY_PAGES = 5;

export function getRepo(): Repo | undefined {
  return context?.repo;
}

const commitsPath = (ctx: Context, query: string) =>
  ctx.base + "/commits?sha=" + encodeURIComponent(ctx.repo.branch) + "&per_page=100" + query;

async function fetchCommits(ctx: Context, query: string): Promise<TimelineCommit[]> {
  const res = await githubApiFetch(ctx.apiBase, commitsPath(ctx, query));
  if (!res.ok) throw new Error("commits: " + res.status);
  return ((await res.json()) as RawCommit[]).map(toTimelineCommit);
}

/** ヒートマップの日を選ぶ（UTC の YYYY-MM-DD）。同じ日をもう一度選ぶか undefined で全期間に戻す */
/** 統計タブから、ホームのタイムラインをその日で絞る（すでにその日なら、そのまま） */
export async function showDay(day: string): Promise<void> {
  if (homeState.day !== day) await selectDay(day);
}

export async function selectDay(day: string | undefined): Promise<void> {
  if (!day || day === homeState.day || !dayRange(day)) {
    setHomeState({ day: undefined, dayCommits: undefined });
    return;
  }
  const ctx = context;
  if (!ctx) {
    setHomeState({ day, dayCommits: null });
    return;
  }
  setHomeState({ day, dayCommits: undefined });
  const range = dayRange(day)!;
  try {
    const all: TimelineCommit[] = [];
    for (let page = 1; page <= DAY_PAGES; page++) {
      const list = await fetchCommits(ctx, `&since=${range.since}&until=${range.until}&page=${page}`);
      all.push(...list);
      if (list.length < 100) break;
    }
    if (homeState.day === day) setHomeState({ dayCommits: all });
  } catch (e) {
    console.error("[vault-web] home day", e);
    reportException(e);
    if (homeState.day === day) setHomeState({ dayCommits: null });
  }
}

/** 「さらに表示」。いま出している中でいちばん古いコミットの日時より前を 100 件取る */
export async function loadMore(): Promise<void> {
  const ctx = context;
  const shown = mergeTimeline(homeState.timeline ?? [], homeState.extra ?? [], Infinity);
  const oldest = shown[shown.length - 1];
  if (!ctx || !oldest || homeState.moreLoading || homeState.moreDone) return;
  setHomeState({ moreLoading: true });
  try {
    const list = await fetchCommits(ctx, "&until=" + encodeURIComponent(oldest.committed ?? oldest.date));
    const extra = mergeTimeline(homeState.extra ?? [], list, Infinity);
    const grew = mergeTimeline(homeState.timeline ?? [], extra, Infinity).length > shown.length;
    setHomeState({ extra, moreLoading: false, moreDone: list.length < 100 || !grew });
  } catch (e) {
    console.error("[vault-web] home more", e);
    reportException(e);
    setHomeState({ moreLoading: false });
  }
}

/** コミットを展開したとき、変更したファイルと行数を 1 回だけ取る。応答の patch（差分）も持っておき、「差分を見る」では追加の通信をしない。閉じている間は呼ばない */
export async function loadCommitFiles(sha: string): Promise<void> {
  const ctx = context;
  if (!ctx || !/^[0-9a-f]{40}$/.test(sha)) return;
  const have = homeState.files?.[sha];
  if (have === "loading" || Array.isArray(have)) return;
  const set = (value: CommitFiles) => setHomeState({ files: { ...homeState.files, [sha]: value } });
  set("loading");
  try {
    set(await fetchCommitFiles(githubApiFetch, ctx.apiBase, ctx.base, sha));
  } catch (e) {
    console.error("[vault-web] home commit", e);
    reportException(e);
    set("error");
  }
}
