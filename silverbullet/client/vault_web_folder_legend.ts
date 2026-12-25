// vault-web: ホームの「成長の記録」と知識マップで使う、フォルダの色と名前。
// 同じフォルダが2つのグラフで違う色にならないよう、順位と色はここだけで決める。

import { t } from "./vault_web_i18n.ts";

/** 色を分けて出すフォルダの数。ほかは「その他」（1つだけ余るときは、それも名前で出す） */
export const NAMED_FOLDERS = 6;

/** フォルダの色（明るい配色でも暗い配色でも見分けられる色）。NAMED_FOLDERS + 1 色 */
export const FOLDER_COLORS = [
  "#7f6df2",
  "#3b9ede",
  "#2fb380",
  "#e5a630",
  "#e0607e",
  "#a9714b",
  "#c45fc9",
];
export const OTHER_COLOR = "#9aa0a6";

/** 色を分けるフォルダを、ノートの量（バイト数）が大きい順に選ぶ */
export function namedFolders(
  bytes: Iterable<[folder: string, bytes: number]>,
  top = NAMED_FOLDERS,
): string[] {
  const ranked = [...bytes].filter(([, size]) => size > 0).sort((a, b) => b[1] - a[1]);
  // 「その他」にまとめるのが1つだけなら、そのまま出す
  const count = ranked.length === top + 1 ? top + 1 : top;
  return ranked.slice(0, count).map(([folder]) => folder);
}

/** named は namedFolders の順。そこに無いフォルダは「その他」の灰色 */
export function folderColor(named: string[], folder: string | null): string {
  const i = folder === null ? -1 : named.indexOf(folder);
  return FOLDER_COLORS[i] ?? OTHER_COLOR;
}

/** "" はフォルダの外、null は「その他」 */
export const folderName = (folder: string | null) =>
  folder === null ? t("その他", "Other") : folder === "" ? t("フォルダなし", "No folder") : folder;

const numberFormat = new Intl.NumberFormat(t("ja-JP", "en-US"));

export const notesCount = (n: number) =>
  t(`${numberFormat.format(n)}件`, `${numberFormat.format(n)} ${n === 1 ? "note" : "notes"}`);
