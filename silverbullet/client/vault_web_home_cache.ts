// vault-web: ホームの「前回の結果」。ホームを押したとき、GitHub を待たずに保存した結果ですぐ出し、
// 裏で新しいコミットがあるかだけ確かめる。変わっていなければ何も計算し直さない。
// 保存先はブラウザの localStorage（リポジトリごと。vault には書かない）。サイドバーの「最新」と同じく、
// 「ローカルのデータを削除」とログアウトで消えるよう、silverbullet. で始める（vault_web_recent.ts）。
// 成長の記録は、いちばん重い（コミットを最大10ページ、ファイルの一覧を最大60個読む）ので、
// 1日の最後のコミットの一覧と、コミットごとのフォルダの量を残し、増えた分だけ読む。

import type { ActivityWeek } from "./vault_web_activity.ts";
import {
  buildGrowth,
  type CommitRef,
  type FolderSize,
  folderSizes,
  type Growth,
  lastCommitOfEachDay,
  pickSnapshots,
  type Snapshot,
  type TreeEntry,
} from "./vault_web_growth.ts";
import { mergeTimeline, type RawCommit, type TimelineCommit, toTimelineCommit } from "./vault_web_timeline.ts";

export type HomeRepo = { owner: string; repo: string; branch: string };

/** ホームの「最近の更新」に保存する件数（コミットの一覧 1 ページ分。続きは「さらに表示」で取る） */
export const TIMELINE_LIMIT = 100;
/** コミットの一覧を読む上限（100件ずつ）。これより古いコミットは「成長の記録」に入れない */
const GROWTH_COMMIT_PAGES = 10;
/** 「成長の記録」の時点の数の上限（ファイルの一覧を読む回数） */
const GROWTH_POINTS = 60;
/** 保存する「1日の最後のコミット」の日数の上限（保存が大きくなりすぎないように） */
const DAYS_KEPT = 400;

/** 1日の最後のコミット（成長の記録の元） */
export type DayRef = CommitRef & { sha: string };

/** コミットのファイルの一覧（tree の SHA）ごとの、フォルダの [名前, バイト数, ノート数] */
type StoredSizes = Record<string, [string, number, number][]>;

export type HomeSnapshot = {
  v: 2;
  /** 計算したときのブランチの先頭コミット。すべて取れたときだけ入れる（空なら次に計算し直す） */
  head: string;
  savedAt: number;
  /** 新しい順。軽いメタデータだけ（ファイルの差分は展開したときに取る） */
  timeline: TimelineCommit[];
  activity: ActivityWeek[] | null;
  growth: Growth | null;
  days: DayRef[];
  sizes: StoredSizes;
};

export type HomeUpdate = {
  timeline?: TimelineCommit[] | null;
  activity?: ActivityWeek[] | "pending" | null;
  growth?: Growth | null;
};

export type HomeApi = (path: string, init?: RequestInit) => Promise<Response>;

export type RefreshDeps = {
  api: HomeApi;
  /** /repos/{owner}/{repo} */
  base: string;
  branch: string;
  /** 取れたものから順に画面へ渡す */
  publish: (update: HomeUpdate) => void;
  sleep: (ms: number) => Promise<void>;
  /** 重い計算のあいだに、画面の操作を先に通す */
  yieldToUi: () => Promise<void>;
  /** 途中で失敗したものを記録する（エラー報告）。確認全体の失敗は呼び出し側が記録する */
  report?: (e: unknown) => void;
};

export function snapshotKey(repo: HomeRepo): string {
  return "silverbullet.vw-home:" + repo.owner + "/" + repo.repo + "/" + repo.branch;
}

/** 保存する paths の上限。大量取り込みで localStorage（約 5MB）を超えて、保存が黙って失敗しないように */
export const SNAPSHOT_MAX_PATHS = 3000;
export const SNAPSHOT_MAX_PATH_CHARS = 150_000;

/** 保存用に、タイムライン内の paths を件数・合計文字数の上限まで間引く（新しいコミットから残す。切ったコミットは paths 無し = 開くまで分からない） */
export function trimSnapshot(snapshot: HomeSnapshot): HomeSnapshot {
  let count = 0;
  let chars = 0;
  const timeline = snapshot.timeline.map((c) => {
    if (!c.paths) return c;
    const size = c.paths.reduce((n, p) => n + p.length, 0);
    if (count + c.paths.length > SNAPSHOT_MAX_PATHS || chars + size > SNAPSHOT_MAX_PATH_CHARS) {
      const { paths: _drop, ...rest } = c;
      return rest;
    }
    count += c.paths.length;
    chars += size;
    return c;
  });
  return { ...snapshot, timeline };
}

function validCommit(c: unknown): boolean {
  const x = c as TimelineCommit | null;
  return (
    !!x &&
    typeof x.sha === "string" &&
    typeof x.title === "string" &&
    typeof x.date === "string" &&
    typeof x.author === "string" &&
    (x.paths === undefined || (Array.isArray(x.paths) && x.paths.every((p) => typeof p === "string")))
  );
}

function validSnapshot(value: unknown): value is HomeSnapshot {
  const s = value as HomeSnapshot | null;
  const growth = s?.growth;
  return (
    !!s &&
    s.v === 2 &&
    typeof s.head === "string" &&
    Array.isArray(s.timeline) &&
    s.timeline.every(validCommit) &&
    (s.activity === null || Array.isArray(s.activity)) &&
    (growth === null || (Array.isArray(growth?.times) && Array.isArray(growth?.series))) &&
    Array.isArray(s.days) &&
    typeof s.sizes === "object" &&
    s.sizes !== null
  );
}

/** 前回の結果。無いか、壊れていれば undefined */
export function readSnapshot(
  storage: Pick<Storage, "getItem"> | undefined,
  repo: HomeRepo,
): HomeSnapshot | undefined {
  try {
    const raw = storage?.getItem(snapshotKey(repo));
    if (!raw) return undefined;
    const parsed: unknown = JSON.parse(raw);
    return validSnapshot(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function writeSnapshot(
  storage: Pick<Storage, "setItem"> | undefined,
  repo: HomeRepo,
  snapshot: HomeSnapshot,
): void {
  try {
    storage?.setItem(snapshotKey(repo), JSON.stringify(trimSnapshot(snapshot)));
  } catch {
    // 容量いっぱいなど。保存できなくても、開いている間は画面に出ている
  }
}

/**
 * GitHub は初めて頼まれたとき 202 を返して集計を始める。少し待って3回まで頼み直す。
 * 取れなければ "pending"（集計中）か null（失敗）
 */
async function loadActivity(deps: RefreshDeps): Promise<ActivityWeek[] | "pending" | null> {
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt > 0) await deps.sleep(2000);
      const res = await deps.api(deps.base + "/stats/commit_activity");
      if (res.status === 202) continue;
      if (res.status === 204) return [];
      if (!res.ok) throw new Error("commit_activity: " + res.status);
      return (await res.json()) as ActivityWeek[];
    }
    return "pending";
  } catch (e) {
    console.error("[vault-web] home activity", e);
    deps.report?.(e);
    return null;
  }
}

type CommitPageItem = RawCommit & { commit: { committer: { date: string } | null; tree: { sha: string } } };

/**
 * 前回の先頭に着くまで、新しい順にコミットを読む（初めてなら上限まで）。
 * 1 回の取得で、成長の記録の元（日ごとの最後のコミット）と、タイムラインの元（メッセージ・作者）の両方を作る。
 * 1 ページ目が読めたら onFirstPage で渡す（画面を先に出す）
 */
async function newCommits(
  deps: RefreshDeps,
  stopAt: string,
  onFirstPage: (fresh: TimelineCommit[], reached: boolean) => void,
): Promise<{ refs: DayRef[]; fresh: TimelineCommit[]; reached: boolean; pages: number }> {
  const refs: DayRef[] = [];
  const fresh: TimelineCommit[] = [];
  let reached = false;
  let pages = 0;
  for (let page = 1; page <= GROWTH_COMMIT_PAGES && !reached; page++) {
    const res = await deps.api(
      deps.base + "/commits?sha=" + encodeURIComponent(deps.branch) + "&per_page=100&page=" + page,
    );
    if (!res.ok) throw new Error("commits: " + res.status);
    const list = (await res.json()) as CommitPageItem[];
    for (const c of list) {
      if (stopAt && c.sha === stopAt) {
        reached = true;
        break;
      }
      fresh.push(toTimelineCommit(c));
      if (c.commit.committer) {
        refs.push({ sha: c.sha, date: c.commit.committer.date, tree: c.commit.tree.sha });
      }
    }
    pages = page;
    if (page === 1) onFirstPage(fresh.slice(), reached);
    if (list.length < 100) break;
  }
  return { refs, fresh, reached, pages };
}

const toStored = (folders: Map<string, FolderSize>): [string, number, number][] =>
  [...folders].map(([name, f]) => [name, f.bytes, f.notes]);

const fromStored = (rows: [string, number, number][]): Map<string, FolderSize> =>
  new Map(rows.map(([name, bytes, notes]) => [name, { bytes, notes }]));

/** 成長の記録を作る。ファイルの一覧は、前回までに読んだ分を使い、足りない分だけ読む */
async function loadGrowth(
  deps: RefreshDeps,
  prev: HomeSnapshot | undefined,
  fresh: DayRef[],
): Promise<{ growth: Growth; days: DayRef[]; sizes: StoredSizes }> {
  const days = lastCommitOfEachDay([...(prev?.days ?? []), ...fresh]).slice(-DAYS_KEPT);
  const picked = pickSnapshots(days, GROWTH_POINTS);
  const sizes: StoredSizes = {};
  const missing: CommitRef[] = [];
  for (const ref of picked) {
    const known = prev?.sizes[ref.tree];
    if (known) sizes[ref.tree] = known;
    else if (!missing.some((m) => m.tree === ref.tree)) missing.push(ref);
  }
  // ファイルの一覧は SHA で決まるので、ブラウザのキャッシュを使ってよい。大きいので3つずつ読む
  let next = 0;
  const worker = async () => {
    while (next < missing.length) {
      const ref = missing[next++]!;
      const res = await deps.api(deps.base + "/git/trees/" + ref.tree + "?recursive=1", {
        cache: "default",
      });
      if (!res.ok) throw new Error("tree: " + res.status);
      const tree = (await res.json()) as { tree: TreeEntry[] };
      await deps.yieldToUi();
      sizes[ref.tree] = toStored(folderSizes(tree.tree));
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  await deps.yieldToUi();
  const snapshots: Snapshot[] = picked.map((ref) => ({
    time: Date.parse(ref.date),
    folders: fromStored(sizes[ref.tree]!),
  }));
  return { growth: buildGrowth(snapshots), days, sizes };
}

/**
 * 前回の結果から、いまのブランチの先頭が変わっていなければ前回のもの（同じ object）をそのまま返す（確かめるのは先頭 1 件だけ）。
 * 変わっていれば、前回の先頭に着くまでのコミットを 1 回の取得で読み、最近の更新（タイムライン）・更新の記録・成長の記録を作り直す
 * （成長は増えた分だけ）。取れた順に publish で画面へ渡す。
 */
export async function refreshHome(
  deps: RefreshDeps,
  prev: HomeSnapshot | undefined,
): Promise<HomeSnapshot> {
  let head = "";
  if (prev) {
    const res = await deps.api(deps.base + "/commits?sha=" + encodeURIComponent(deps.branch) + "&per_page=1");
    if (!res.ok) throw new Error("commits: " + res.status);
    head = ((await res.json()) as { sha: string }[])[0]?.sha ?? "";
    // 統計タブが使う「全フォルダの値」（growth.folders）が無い古い保存は、先頭が同じでも作り直す。
    // ファイルの一覧は保存済みの sizes から組み直せるので、通信は増えない（前回の結果は先に画面へ出している）
    const growthIsCurrent = !prev.growth || prev.growth.folders !== undefined;
    if (head && prev.head === head && growthIsCurrent) return prev;
  }

  // 前回の続きから読む。head は取り切れなかったとき空になるので、保存した日付の最新のコミットを目印にする
  const merge = (fresh: TimelineCommit[], reached: boolean) =>
    reached || !prev ? mergeTimeline(fresh, prev?.timeline ?? [], TIMELINE_LIMIT) : fresh.slice(0, TIMELINE_LIMIT);
  const loaded = await newCommits(deps, prev?.days[prev.days.length - 1]?.sha ?? "", (fresh, reached) =>
    deps.publish({ timeline: merge(fresh, reached) }),
  );
  const timeline = merge(loaded.fresh, loaded.reached);
  head = timeline[0]?.sha ?? head;
  // 1 ページで済んだなら、1 ページ目で出したものと同じ
  if (loaded.pages > 1) deps.publish({ timeline });

  let complete = true;
  const activity = await loadActivity(deps);
  // 取れなかったときは、前回の草のグラフを出したままにする
  if (Array.isArray(activity) || !prev?.activity) deps.publish({ activity });
  if (!Array.isArray(activity)) complete = false;

  let growth = prev?.growth ?? null;
  let days = prev?.days ?? [];
  let sizes = prev?.sizes ?? {};
  try {
    const built = await loadGrowth(deps, prev, loaded.refs);
    growth = built.growth;
    days = built.days;
    sizes = built.sizes;
    deps.publish({ growth });
  } catch (e) {
    console.error("[vault-web] home growth", e);
    deps.report?.(e);
    complete = false;
    // 前回の結果があれば、それを出したままにする
    if (!growth) deps.publish({ growth: null });
  }

  return {
    v: 2,
    head: complete ? head : "",
    savedAt: Date.now(),
    timeline,
    activity: Array.isArray(activity) ? activity : (prev?.activity ?? null),
    growth,
    days,
    sizes,
  };
}


/**
 * 裏での確認の予約。手が空くまで待ってから run を1つだけ動かす。
 * 通常の要求は intervalMs に1回まで。force（同期が終わった）は間隔を待たず、確認中なら終わったあとにもう1回動かす
 */
export function createRefreshScheduler(deps: {
  now: () => number;
  whenIdle: () => Promise<void>;
  run: () => Promise<void>;
  intervalMs: number;
}): { schedule: (force: boolean) => void } {
  let running = false;
  let again = false;
  let lastStartedAt = -Infinity;
  const schedule = (force: boolean): void => {
    if (running) {
      if (force) again = true;
      return;
    }
    if (!force && deps.now() - lastStartedAt < deps.intervalMs) return;
    lastStartedAt = deps.now();
    running = true;
    void deps
      .whenIdle()
      .then(deps.run)
      .catch(() => {})
      .finally(() => {
        running = false;
        if (again) {
          again = false;
          schedule(true);
        }
      });
  };
  return { schedule };
}
