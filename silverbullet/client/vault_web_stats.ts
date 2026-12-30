// vault-web: 「統計」タブの集計。取得済みのコミット（来歴 trailer と触れたパス）と、成長の記録から計算する純粋な関数だけを持つ。
// 通信・画面は持たない（取得と保存は vault_web_home.ts / vault_web_home_cache.ts、描画は components/vault_web_stats_view.tsx）。
// 来歴は書き手の自己申告で、認証ではない。trailer の無い古いコミットは、人にも AI にも混ぜず「不明 / 未記録」にする。

import type { Growth, GrowthSeries } from "./vault_web_growth.ts";
import { namedFolders } from "./vault_web_folder_legend.ts";
import { inFoldFolder, type TimelineCommit, writerKind } from "./vault_web_timeline.ts";

// --- 期間 ---

export type Period = "7d" | "30d" | "all";
export const PERIODS: readonly Period[] = ["7d", "30d", "all"];

const DAY_MS = 86_400_000;
const periodDays: Record<Exclude<Period, "all">, number> = { "7d": 7, "30d": 30 };

/** 期間に入るコミット。日時が読めないコミットは、全期間以外では数えない */
export function filterByPeriod<T extends Pick<TimelineCommit, "date">>(commits: T[], period: Period, now: number): T[] {
  if (period === "all") return commits;
  const since = now - periodDays[period] * DAY_MS;
  return commits.filter((c) => {
    const time = Date.parse(c.date);
    return Number.isFinite(time) && time >= since && time <= now + DAY_MS;
  });
}

// --- 人 vs AI・書き手・経路 ---

export type RankedItem = { key: string; count: number; share: number };

export type Provenance = {
  total: number;
  human: number;
  ai: number;
  /** 来歴の無い古いコミットと、書き手が決められないコミット */
  unknown: number;
  /** 来歴の trailer がある（経路が分かる）コミットの数 */
  recorded: number;
  /** 書き手ごと（人は "human"、AI は書き手の名前。書き手の名前が無い MCP などは経路の名前）。多い順 */
  writers: RankedItem[];
  /** モデルごと（モデルが記録されたコミットだけ）。多い順 */
  models: RankedItem[];
  /** 経路ごと（来歴のあるコミット）。多い順 */
  vias: RankedItem[];
};

function ranked(counts: Map<string, number>, denominator: number): RankedItem[] {
  return [...counts]
    .map(([key, count]) => ({ key, count, share: denominator > 0 ? count / denominator : 0 }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

function bump(map: Map<string, number>, key: string) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

export function summarizeProvenance(commits: TimelineCommit[]): Provenance {
  let human = 0;
  let ai = 0;
  let unknown = 0;
  const writers = new Map<string, number>();
  const models = new Map<string, number>();
  const vias = new Map<string, number>();
  for (const c of commits) {
    const kind = writerKind(c);
    if (kind === "human") human++;
    else if (kind === "ai") ai++;
    else unknown++;
    if (c.via) bump(vias, c.via);
    if (c.model) bump(models, c.model);
    if (kind === "human") bump(writers, "human");
    else if (kind === "ai") bump(writers, c.actor || c.via || "ai");
  }
  const recorded = commits.filter((c) => c.via).length;
  return {
    total: commits.length,
    human,
    ai,
    unknown,
    recorded,
    writers: ranked(writers, human + ai),
    models: ranked(models, [...models.values()].reduce((a, b) => a + b, 0)),
    vias: ranked(vias, recorded),
  };
}

// --- 週ごとの推移 ---

export type WeekBucket = { start: string; human: number; ai: number; unknown: number };

/** その日（UTC）を含む週の月曜日（YYYY-MM-DD） */
export function weekStart(time: number): string {
  const d = new Date(time);
  const day = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - day)).toISOString().slice(0, 10);
}

/** 推移に出す週の数の上限。これより古い週は数えない（古い日付のコミットがあっても、長い空白を埋めない） */
export const MAX_TREND_WEEKS = 26;

/**
 * 週（UTC、月曜はじまり）ごとの書き手の数。最初から最後までの間の、コミットの無い週も 0 で埋める。
 * 日時が読めないコミットと、今より先の日付のコミットは数えない。出すのは最新の MAX_TREND_WEEKS 週まで
 */
export function weeklyTrend(commits: TimelineCommit[], now: number = Date.now()): WeekBucket[] {
  const buckets = new Map<string, WeekBucket>();
  for (const c of commits) {
    const time = Date.parse(c.date);
    if (!Number.isFinite(time) || time > now + DAY_MS) continue;
    const start = weekStart(time);
    const b = buckets.get(start) ?? { start, human: 0, ai: 0, unknown: 0 };
    b[writerKind(c)]++;
    buckets.set(start, b);
  }
  const starts = [...buckets.keys()].sort();
  if (starts.length === 0) return [];
  const out: WeekBucket[] = [];
  const last = Date.parse(starts[starts.length - 1]! + "T00:00:00Z");
  let cursor = Math.max(Date.parse(starts[0]! + "T00:00:00Z"), last - (MAX_TREND_WEEKS - 1) * 7 * DAY_MS);
  while (cursor <= last) {
    const key = new Date(cursor).toISOString().slice(0, 10);
    out.push(buckets.get(key) ?? { start: key, human: 0, ai: 0, unknown: 0 });
    cursor += 7 * DAY_MS;
  }
  return out;
}

// --- 一時・取り込みフォルダを除く ---

/** 「1 行に畳むフォルダ」の設定のうち、いちばん上のフォルダだけを指すもの（成長の記録はいちばん上のフォルダごとなので、深い指定は使えない） */
export function topLevelFolds(folders: readonly string[]): string[] {
  return folders.filter((f) => f && !f.includes("/")).map((f) => f.toLowerCase());
}

export function isFoldedTopFolder(folder: string | null, folds: readonly string[]): boolean {
  return folder !== null && folder !== "" && topLevelFolds(folds).includes(folder.toLowerCase());
}

/**
 * 成長の記録から、畳むフォルダを除いて組み直す。
 * 全フォルダの値が残っていれば、除いたあとで大きい順に選び直す（一時置き場が「その他」に隠れていても除ける）。
 * 古い保存で無いときは、今出ているフォルダだけを除く（「その他」の中は除けない）
 */
export function growthWithout(growth: Growth, folds: readonly string[], top?: number): Growth {
  if (growth.folders) {
    const kept = growth.folders.filter((s) => !isFoldedTopFolder(s.folder, folds));
    return buildGrowthFromSeries(growth.times, kept, top);
  }
  const series = growth.series.filter((s) => !isFoldedTopFolder(s.folder, folds));
  const last = (s: GrowthSeries) => s.values[s.values.length - 1] ?? 0;
  return {
    times: growth.times,
    series,
    totalBytes: series.reduce((sum, s) => sum + last(s), 0),
    totalNotes: series.reduce((sum, s) => sum + s.notes, 0),
  };
}

function buildGrowthFromSeries(times: number[], all: GrowthSeries[], top?: number): Growth {
  const lastIndex = times.length - 1;
  // folder が null のものは、上限を超えた小さいフォルダのまとまり。名前が無いので、いつも「その他」に入る
  const real = all.filter((s) => s.folder !== null);
  const named = namedFolders(real.map((s) => [s.folder!, s.values[lastIndex] ?? 0] as [string, number]), top);
  const names = new Set(named);
  const series: GrowthSeries[] = named.map((folder) => real.find((s) => s.folder === folder)!);
  const rest = all.filter((s) => s.folder === null || !names.has(s.folder));
  const other = times.map((_, k) => rest.reduce((sum, s) => sum + (s.values[k] ?? 0), 0));
  if (other.some((v) => v > 0)) {
    series.push({ folder: null, values: other, notes: rest.reduce((sum, s) => sum + s.notes, 0) });
  }
  return {
    times,
    series,
    folders: all,
    totalBytes: all.reduce((sum, s) => sum + (s.values[lastIndex] ?? 0), 0),
    totalNotes: all.reduce((sum, s) => sum + s.notes, 0),
  };
}

/** 日時の文字を整える。読めない日時（壊れた値）は、例外にせず空文字にする */
export function formatDateSafe(iso: string, format: { format(date: Date): string }): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  try {
    return format.format(new Date(time));
  } catch {
    return "";
  }
}

// --- ホットスポット（よく更新されているノート） ---

export type Hotspot = { path: string; count: number; last: string };

export type Hotspots = {
  items: Hotspot[];
  /** 触れたパスが分かったコミットの数（外から push された古いコミットなどは、開くまでパスが分からず数えない） */
  commitsWithPaths: number;
  commitsTotal: number;
};

/** ノート（.md）ごとの更新回数の多い順。畳むフォルダの中を除くとき、exclude を true にする */
export function hotspots(
  commits: TimelineCommit[],
  folds: readonly string[],
  exclude: boolean,
  limit = 10,
): Hotspots {
  const counts = new Map<string, { count: number; last: string; lastTime: number }>();
  let commitsWithPaths = 0;
  for (const c of commits) {
    if (!c.paths) continue;
    commitsWithPaths++;
    const time = Date.parse(c.date);
    // 1 つのコミットで同じパスが 2 回出ても、1 回と数える
    for (const path of new Set(c.paths)) {
      if (!/\.md$/i.test(path)) continue;
      if (exclude && inFoldFolder(path, folds)) continue;
      const cur = counts.get(path) ?? { count: 0, last: "", lastTime: -Infinity };
      cur.count++;
      const t = Number.isFinite(time) ? time : -Infinity;
      if (t >= cur.lastTime) {
        cur.lastTime = t;
        cur.last = c.date;
      }
      counts.set(path, cur);
    }
  }
  const items = [...counts]
    .map(([path, v]) => ({ path, count: v.count, last: v.last }))
    .sort((a, b) => b.count - a.count || Date.parse(b.last) - Date.parse(a.last) || a.path.localeCompare(b.path))
    .slice(0, limit);
  return { items, commitsWithPaths, commitsTotal: commits.length };
}

// --- Vault 構成の目安 ---

export type FolderShare = { folder: string; notes: number; share: number; folded: boolean };

export type Composition = {
  totalNotes: number;
  foldedNotes: number;
  /** 全体のノートに対する、畳むフォルダの割合（0 から 1） */
  foldedShare: number;
  folders: FolderShare[];
};

/** ノートの数をフォルダごとに数える。全フォルダの値が残っていないとき（古い保存）は、今出ているフォルダだけで数える */
export function composition(growth: Growth, folds: readonly string[], limit = 8): Composition {
  const source = (growth.folders ?? growth.series).filter((s) => s.folder !== null);
  const totalNotes = growth.totalNotes;
  const all: FolderShare[] = source
    .map((s) => ({
      folder: s.folder as string,
      notes: s.notes,
      share: totalNotes > 0 ? s.notes / totalNotes : 0,
      folded: isFoldedTopFolder(s.folder, folds),
    }))
    .filter((f) => f.notes > 0)
    .sort((a, b) => b.notes - a.notes || a.folder.localeCompare(b.folder));
  const foldedNotes = all.filter((f) => f.folded).reduce((sum, f) => sum + f.notes, 0);
  return {
    totalNotes,
    foldedNotes,
    foldedShare: totalNotes > 0 ? foldedNotes / totalNotes : 0,
    folders: all.slice(0, limit),
  };
}

// --- 端末ごとの設定（localStorage。リポジトリ別。リポジトリの中には何も書かない） ---

export type StatsPrefs = { excludeFolded: boolean };

/** 既定は除く（一時置き場が大半を占めると、本体のノートの増え方が見えないため） */
export const defaultStatsPrefs = (): StatsPrefs => ({ excludeFolded: true });

export const statsPrefsKey = (repo: { owner: string; repo: string }) =>
  "silverbullet.vw-stats:" + repo.owner + "/" + repo.repo;

export function readStatsPrefs(
  storage: Pick<Storage, "getItem"> | undefined,
  repo: { owner: string; repo: string },
): StatsPrefs {
  try {
    const raw = storage?.getItem(statsPrefsKey(repo));
    if (!raw) return defaultStatsPrefs();
    const p = JSON.parse(raw) as Partial<StatsPrefs>;
    return { excludeFolded: typeof p.excludeFolded === "boolean" ? p.excludeFolded : true };
  } catch {
    return defaultStatsPrefs();
  }
}

export function writeStatsPrefs(
  storage: Pick<Storage, "setItem"> | undefined,
  repo: { owner: string; repo: string },
  prefs: StatsPrefs,
): void {
  try {
    storage?.setItem(statsPrefsKey(repo), JSON.stringify(prefs));
  } catch {
    // 保存できなくても、開いている間は反映される
  }
}
