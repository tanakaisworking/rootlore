// vault-web: 最初の画面（ホーム）の中身。最近のコミットと、そこで変わったノート、
// 草のグラフとグロースグラフの元（/stats/commit_activity）を GitHub から取る。
// ホームのページがないとき、content_manager.ts が vaultWebHome() を呼ぶ。画面は
// components/vault_web_home_view.tsx が、ここに残した中身（homeState）から描く（本文は隠す）。
// 戻す Markdown は、ページの中身（隠れている本文）にする。
// Lua（virtualPage）にしないのは、初回は索引が終わるまで Lua が読み込まれず、数分のあいだ「見つかりません」になるため。

import { githubApiFetch } from "./vault_web_fetch.ts";
import { t } from "./vault_web_i18n.ts";
import type { ActivityWeek } from "./vault_web_activity.ts";
import type { Growth } from "./vault_web_growth.ts";
import {
  type CommitDetail,
  FILES_PER_COMMIT,
  type HomeSnapshot,
  type HomeUpdate,
  readSnapshot,
  refreshHome,
  writeSnapshot,
} from "./vault_web_home_cache.ts";

export { type CommitDetail, FILES_PER_COMMIT };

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

/** 「（変更）」。英語では「 (modified)」 */
const paren = (label: string) => t(`（${label}）`, ` (${label})`);

/** コミットのメッセージなど、vault の外から来た文字を Markdown として解釈させない */
export function escapeInline(text: string): string {
  return text.replace(/[\\`*[\]<>~]/g, (ch) => `\\${ch}`);
}

function noteLine(file: NonNullable<CommitDetail["files"]>[number]): string {
  const name = file.filename.replace(/\.md$/, "");
  const label = statusLabel[file.status] ?? file.status;
  const slash = name.lastIndexOf("/");
  const base = name.slice(slash + 1);
  const folder = slash >= 0 ? ` · ${escapeInline(name.slice(0, slash))}` : "";
  if (file.status === "removed") {
    return `- ~~${escapeInline(base)}~~${paren(label)}${folder}`;
  }
  return `- [[${name}|${base}]]${paren(label)}${folder}`;
}

export function renderHome(commits: CommitDetail[]): string {
  // ノートの件数は出さない（端末の一覧は同期の途中だと少なく見え、誤解させるため）
  const lines = [`## ${recentUpdates()}`, ""];
  if (commits.length === 0) {
    lines.push(t("更新履歴はまだありません。", "No updates yet."));
  }
  for (const c of commits) {
    const title =
      c.commit.message.split("\n")[0]!.trim() || t("（コメントなし）", "(no message)");
    const when = c.commit.author?.date
      ? dateFormat.format(new Date(c.commit.author.date))
      : "";
    lines.push(`### ${escapeInline(title)}`);
    lines.push(`${when}${c.commit.author?.name ? ` · ${escapeInline(c.commit.author.name)}` : ""}`);
    lines.push("");
    // 詳細は FILES_PER_COMMIT + 1 件だけ取る（差分が大きいコミットで重くならないように）
    const files = (c.files ?? []).slice(0, FILES_PER_COMMIT);
    const more = (c.files?.length ?? 0) > FILES_PER_COMMIT;
    const notes = files.filter((f) => f.filename.endsWith(".md"));
    for (const f of notes) lines.push(noteLine(f));
    const others = files.length - notes.length;
    if (others > 0 || more) {
      const parts = [];
      if (others > 0) {
        parts.push(t(`ノート以外のファイル ${others}件`, `${others} other ${others === 1 ? "file" : "files"}`));
      }
      if (more) parts.push(t("ほかの変更は省略", "more changes not shown"));
      lines.push(`- ${parts.join(t("、", ", "))}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

// --- 画面に渡す中身 ---

export type HomeState = {
  /** 最近のコミット。取れなかったら null、取る前は undefined */
  commits?: CommitDetail[] | null;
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * ホームを開くとき、GitHub の一覧を確かめ直さずに済むか。同期も索引も終わっていて、
 * 端末の一覧に「ホーム」のノートが無いなら、無いものとしてアプリのホームを出す。
 * （確かめ直すと、その通信の分だけ、ホームを押してから出るまでが遅れる。
 * 外で足したばかりの「ホーム」のノートは、次の同期（「最新の状態に更新」）のあとに開く）
 */
export function canSkipHomeCheck(
  pageName: string,
  indexName: string,
  ready: boolean,
  notes: { name: string }[],
): boolean {
  return ready && pageName === indexName && !notes.some((n) => n.name === pageName);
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
let refreshing = false;
/** 確かめている途中で同期が終わった。終わったら、もう1回確かめる */
let recheck = false;
let lastCheckAt = 0;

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
    // 前回の結果が無いときだけ、取れなかったと出す
    const failed: HomeUpdate = {};
    if (homeState.commits === undefined) failed.commits = null;
    if (homeState.activity === undefined) failed.activity = null;
    if (homeState.growth === undefined) failed.growth = null;
    setHomeState(failed);
  }
}

/** force は「同期が終わった」とき（「最新の状態に更新」を含む）。間隔を待たずに確かめる */
function scheduleRefresh(force: boolean) {
  const ctx = context;
  if (!ctx) return;
  if (refreshing) {
    if (force) recheck = true;
    return;
  }
  if (!force && Date.now() - lastCheckAt < CHECK_INTERVAL_MS) return;
  lastCheckAt = Date.now();
  refreshing = true;
  void whenIdle()
    .then(() => runRefresh(ctx))
    .finally(() => {
      refreshing = false;
      if (recheck) {
        recheck = false;
        scheduleRefresh(true);
      }
    });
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

export function registerVaultWebHome(apiBase: string, repo: Repo & { disconnected?: boolean }) {
  const base = "/repos/" + repo.owner + "/" + repo.repo;
  context = { apiBase, repo, base };
  (globalThis as any).vaultWebHome = async (): Promise<string> => {
    // まだ GitHub に繋いでいなければ、繋ぎ方を案内する（ノートは無い）
    if (repo.disconnected) {
      setHomeState({ commits: [], activity: [], growth: null });
      return `## ${t("GitHubに接続", "Connect to GitHub")}

${t(
  "まだノートのリポジトリに接続していません。設定の「アカウント」から接続してください。",
  "You haven't connected a notes repository yet. Connect one from Account in Settings.",
)}`;
    }
    homeOpened = true;
    // 前回の結果があれば、それをすぐ出す（画面を開いてから1回だけ読む）
    if (!snapshotRead) {
      snapshotRead = true;
      snapshot = readSnapshot(localStorageOrUndefined(), repo);
      if (snapshot) {
        setHomeState({
          commits: snapshot.commits,
          activity: snapshot.activity ?? undefined,
          growth: snapshot.growth ?? undefined,
        });
      }
    }
    scheduleRefresh(false);
    // 前回の結果が無いうちは、読み込み中と出す（本文は画面では隠れていて、画面は homeState から描く）
    return homeState.commits ? renderHome(homeState.commits) : "## " + t("最近の更新", "Recent updates") + "\n\n" + t("読み込み中…", "Loading…");
  };
}

