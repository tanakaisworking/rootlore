// ノートの履歴（GitHub の history(path:)）の応答を、来歴つきの一覧にする。Worker（MCP の read）と画面（ノート画面の来歴パネル）が使う。
// 来歴は書き手の自己申告（worker/provenance.ts）。trailer の無い古いコミットは、author の名前と日時だけを持つ。
// history(path:) は名前の変更を追わないので、移したノートの履歴は移したあとから。

import { parseTrailers, type Via } from "./provenance";

export type HistoryEntry = {
  /** コミットの SHA */
  commit: string;
  /** コミットの日時（ISO 8601） */
  date: string;
  /** コミットメッセージの1行目 */
  headline: string;
  /** GitHub 上の author（名前、無ければログイン名） */
  author?: string;
  via?: Via;
  actor?: string;
  model?: string;
};

type Node = {
  oid?: unknown;
  committedDate?: unknown;
  message?: unknown;
  author?: { name?: unknown; user?: { login?: unknown } | null } | null;
};

/** コミットの本文から来歴を読んで、1件にする。形が違うものは undefined */
export function historyEntry(node: Node): HistoryEntry | undefined {
  if (typeof node.oid !== "string" || typeof node.committedDate !== "string") return undefined;
  const message = typeof node.message === "string" ? node.message : "";
  const entry: HistoryEntry = {
    commit: node.oid,
    date: node.committedDate,
    headline: message.split("\n")[0]!.trim(),
  };
  const name = node.author?.name;
  const login = node.author?.user?.login;
  const author = typeof name === "string" && name.trim() ? name.trim() : typeof login === "string" ? login : undefined;
  if (author) entry.author = author;
  const provenance = parseTrailers(message);
  if (provenance) {
    entry.via = provenance.via;
    if (provenance.actor) entry.actor = provenance.actor;
    if (provenance.model) entry.model = provenance.model;
  }
  return entry;
}

/** historyGraphQL（worker/proxy.ts）の応答から、新しい順の一覧を取り出す。履歴を読めなかったとき（ブランチが無い、など）は undefined */
export function parseHistory(response: unknown): HistoryEntry[] | undefined {
  const nodes = (response as { data?: { repository?: { object?: { history?: { nodes?: unknown } } | null } | null } | null })?.data?.repository
    ?.object?.history?.nodes;
  if (!Array.isArray(nodes)) return undefined;
  return nodes.flatMap((node) => (node && typeof node === "object" ? (historyEntry(node as Node) ?? []) : []));
}

/** 最後の編集（履歴の先頭）。見出しは付けない */
export function lastEdit(entries: HistoryEntry[]): Omit<HistoryEntry, "headline"> | undefined {
  const first = entries[0];
  if (!first) return undefined;
  const { headline: _headline, ...rest } = first;
  return rest;
}
