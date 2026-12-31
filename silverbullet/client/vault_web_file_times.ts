// vault-web: サイドバーのファイル名の横に出す「最終変更の相対時刻」の、画面に依存しない部分。
// - 相対時刻の文字（既定は英字略 5m / 2h / 1d / 3w / 2mo / 1y、言語表記なら 今 / 5分 / 2時間 …）、24時間以内の判定、ツールチップの日時
// - GitHub の更新日の問い合わせ（worker/proxy.ts の datesGraphQL。{paths, branch}）の本文と答えの読み取り
// - 取りに行くパスの選び方（未知のものだけ）、コミットの一覧から「前回から変わったファイル」を知る手順
// 状態を持つ側は vault_web_file_times_store.ts、行の部品は components/vault_web_file_time.tsx

import type { RecentCommit, RecentEntry } from "./vault_web_recent.ts";
import { collectRecent, FILES_PER_COMMIT } from "./vault_web_recent.ts";

/** 1回の問い合わせで調べるファイルの上限（worker/proxy.ts の MAX_DATES と同じ。テストで一致を確かめる） */
export const DATES_BATCH = 50;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

type Lang = "ja" | "en";

/** 使える時刻か（有限の正の数。0 や NaN、文字列は使わない） */
export function validTime(time: unknown): time is number {
  return typeof time === "number" && Number.isFinite(time) && time > 0;
}

/** GitHub の日時の文字（ISO）を時刻にする。読めないものは undefined */
export function parseTime(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return validTime(time) ? time : undefined;
}

export type AgeStyle = "short" | "locale";

/**
 * 相対時刻。読めない時刻は空（行には何も出さない）。時計のずれで未来になったものは「今」にする。
 * short（既定、UI の言語によらない）now / 5m / 2h / 1d / 3w / 2mo / 1y
 * locale（言語表記）日本語 今 / 5分 / 2時間 / 1日 / 3週 / 2か月 / 1年、英語 now / 5 min / 2 hr / 1 day / 3 wk / 2 mo / 1 yr
 */
export function shortAge(time: unknown, now: number, lang: Lang, style: AgeStyle = "short"): string {
  if (!validTime(time) || !Number.isFinite(now)) return "";
  const diff = Math.max(0, now - time);
  const ja = style === "locale" && lang === "ja";
  const en = style === "locale" && lang !== "ja";
  const unit = (n: number, jaUnit: string, enUnit: string, shortUnit: string) =>
    ja ? n + jaUnit : en ? n + " " + enUnit : n + shortUnit;
  if (diff < MINUTE) return ja ? "今" : "now";
  if (diff < HOUR) return unit(Math.floor(diff / MINUTE), "分", "min", "m");
  if (diff < DAY) return unit(Math.floor(diff / HOUR), "時間", "hr", "h");
  const days = Math.floor(diff / DAY);
  if (days < 7) return unit(days, "日", days === 1 ? "day" : "days", "d");
  if (days < 30) return unit(Math.floor(days / 7), "週", "wk", "w");
  if (days < 365) return unit(Math.min(11, Math.floor(days / 30)), "か月", "mo", "mo");
  return unit(Math.floor(days / 365), "年", "yr", "y");
}

/** 24時間以内の更新か（ツリーの中で「最近触ったノート」を、控えめに目立たせる） */
export function isFresh(time: unknown, now: number): boolean {
  return validTime(time) && Number.isFinite(now) && now - time < DAY;
}

/** ツールチップに出す正確な日時。読めない時刻は空 */
export function exactTime(time: unknown, lang: Lang): string {
  if (!validTime(time)) return "";
  try {
    return new Intl.DateTimeFormat(lang === "ja" ? "ja-JP" : "en-US", { dateStyle: "medium", timeStyle: "short" }).format(time);
  } catch {
    return "";
  }
}

/**
 * ツリーの行が指す GitHub 上のパス。ノート（.md）は拡張子を足し、ほかのファイルはそのまま。
 * まだ無いページ（isAspiring）、名前の無い行、「.」で始まる場所は undefined
 */
export function repoPathOf(obj: { name?: unknown; tag?: unknown; isAspiring?: unknown } | undefined): string | undefined {
  if (!obj || obj.isAspiring === true) return undefined;
  const name = obj.name;
  if (typeof name !== "string" || name === "" || name.split("/").some((part) => part.startsWith("."))) return undefined;
  return obj.tag === "document" ? name : `${name}.md`;
}

/** 更新日の問い合わせの本文（worker/proxy.ts の datesGraphQL が受け取る形）。query は Worker が組み立てる */
export function datesRequestBody(paths: string[], branch: string): string {
  return JSON.stringify({ paths, branch });
}

/** 束の大きさで区切る */
export function chunkPaths(paths: string[], size = DATES_BATCH): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < paths.length; i += size) chunks.push(paths.slice(i, i + size));
  return chunks;
}

export type DatesResult =
  | { kind: "ok"; times: Map<string, number>; missing: string[] }
  | { kind: "limit" }
  | { kind: "failed" };

/**
 * 答えを読む。利用上限は limit、読めない・GraphQL のエラー・ブランチが無いは failed。
 * 履歴が空のファイル（まだコミットが無い）は missing に入れる
 */
export function parseDatesResponse(body: unknown, paths: string[]): DatesResult {
  const root = body as {
    errors?: { type?: string }[];
    data?: { repository?: { object?: Record<string, { nodes?: { committedDate?: unknown }[] } | undefined> | null } | null } | null;
  } | null;
  if (!root || typeof root !== "object") return { kind: "failed" };
  if (Array.isArray(root.errors) && root.errors.some((e) => e?.type === "RATE_LIMITED")) return { kind: "limit" };
  if (Array.isArray(root.errors) && root.errors.length > 0) return { kind: "failed" };
  const object = root.data?.repository?.object;
  if (!object || typeof object !== "object") return { kind: "failed" };
  const times = new Map<string, number>();
  const missing: string[] = [];
  paths.forEach((path, i) => {
    const time = parseTime(object[`h${i}`]?.nodes?.[0]?.committedDate);
    if (time === undefined) missing.push(path);
    else times.set(path, time);
  });
  return { kind: "ok", times, missing };
}

/** 取りに行くパス。時刻が分かっているもの・取得中のもの・取れなかったものは除き、重複もまとめる */
export function planFetch(
  wanted: Iterable<string>,
  has: (path: string) => boolean,
): string[] {
  const out = new Set<string>();
  for (const path of wanted) if (!has(path)) out.add(path);
  return [...out];
}

export type HeadChange =
  | { kind: "same" }
  /** 前回の先頭からの新しいコミットで変わったファイルと、その時刻 */
  | { kind: "changed"; entries: RecentEntry[] }
  /** 前回の先頭がたどれない（間が長い・大きなコミットがある）。取得済みの時刻は信用できない */
  | { kind: "unknown" };

/**
 * 新しい順のコミット（詳細つき）と前回の先頭 SHA から、前回から変わったファイルを調べる。
 * 前回の先頭が一覧に無い、または新しいコミットのファイルが上限で切れているときは unknown
 */
export function changesSince(commits: RecentCommit[], previousHead: string | undefined): HeadChange {
  if (commits.length === 0) return { kind: "same" };
  if (previousHead === undefined) return { kind: "unknown" };
  if (commits[0]!.sha === previousHead) return { kind: "same" };
  const index = commits.findIndex((c) => c.sha === previousHead);
  if (index < 0) return { kind: "unknown" };
  const newer = commits.slice(0, index);
  if (newer.some((c) => (c.files?.length ?? 0) >= FILES_PER_COMMIT)) return { kind: "unknown" };
  // 名前の変更・消したファイルは、取得済みの時刻から外せるよう、変わったファイルとして並べる（消したものは行に出ない）
  return { kind: "changed", entries: collectRecent(newer, Infinity) };
}
