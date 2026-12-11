// ログインのあとに戻すページ。ログインする前に開こうとしていたノート（/v/ の下）だけを受け付ける。
// よそのサイトへ送り出す口（オープンリダイレクト）にしないよう、決めた形以外はすべて捨てる。

import { APP_PREFIX } from "./paths";

/** 受け付ける長さの上限。長いノートの名前（日本語は %XX で3倍になる）も入る長さ */
const MAX_LENGTH = 2048;
/** 形を確かめるためだけの仮の origin。ここから外れた URL は、よそを指している */
const BASE = "https://rootlore.invalid";

/**
 * 戻し先として使える場所なら、整えた /v/...（# 以降も残す）を返す。使えなければ undefined。
 * - /v/ で始まるパスだけ（http://、//、\、制御文字は捨てる）
 * - .. や %2e%2e で /v/ の外へ出るものは捨てる
 * - /v/.auth などアプリの口（. で始まる名前と api）は捨てる。ログインに戻って回り続けないように
 */
export function safeReturnPath(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_LENGTH) return undefined;
  if (!raw.startsWith(`${APP_PREFIX}/`)) return undefined;
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) return undefined;
  let url: URL;
  try {
    url = new URL(raw, BASE);
  } catch {
    return undefined;
  }
  if (url.origin !== BASE || !url.pathname.startsWith(`${APP_PREFIX}/`)) return undefined;
  let first: string;
  try {
    first = decodeURIComponent(url.pathname.slice(APP_PREFIX.length + 1).split("/")[0] ?? "");
  } catch {
    return undefined;
  }
  if (first.startsWith(".") || first === "api") return undefined;
  return url.pathname + url.hash;
}
