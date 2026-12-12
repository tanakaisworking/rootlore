// ログインのあとに戻すページ。ログインする前に開こうとしていたノート（/v/ の下）だけを受け付ける。
// よそのサイトへ送り出す口（オープンリダイレクト）にしないよう、決めた形以外はすべて捨てる。

import { APP_PREFIX } from "./paths";

/**
 * 受け付ける長さの上限（%XX にした形で数える）。日本語は1文字が %E3%83%95 の9文字になる。
 * CLI と MCP が URL を作るパスの上限（worker/note_link.ts、1024 バイト）が入る長さにする
 */
const MAX_LENGTH = 4096;
/** Cookie 1つの上限（名前と属性を含めて 4096 バイト）に収める、値の長さ */
const MAX_COOKIE_VALUE = 3800;
/** /v/api/ の下でアプリが使っている口（worker/paths.ts） */
const APP_API = new Set(["gh", "feedback", "errors"]);
/** 形を確かめるためだけの仮の origin。ここから外れた URL は、よそを指している */
const BASE = "https://rootlore.invalid";

/**
 * 戻し先として使える場所なら、整えた /v/...（# 以降も残す）を返す。使えなければ undefined。
 * - /v/ で始まるパスだけ（http://、//、\、制御文字は捨てる）
 * - .. や %2e%2e で /v/ の外へ出るものは捨てる
 * - /v/.auth などアプリの口（. で始まる名前と /v/api/gh・feedback・errors）は捨てる。ログインに戻って回り続けないように。
 *   api という名前のフォルダのノート（/v/api/設計 など）は戻せる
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
  let segments: string[];
  try {
    segments = url.pathname.slice(APP_PREFIX.length + 1).split("/").slice(0, 2).map(decodeURIComponent);
  } catch {
    return undefined;
  }
  const [first = "", second = ""] = segments;
  if (first.startsWith(".")) return undefined;
  if (first === "api" && APP_API.has(second)) return undefined;
  return url.pathname + url.hash;
}

/**
 * Cookie に入れる形。Cookie の値はもう一度 %XX にされる（%E3 → %25E3）ので、日本語などの
 * 2バイト以上の文字だけ元の文字に戻して短くする（%25 や %2F などの記号は戻さない）。
 * それでも Cookie に入らない長さなら undefined（ログインのあとはホームへ）
 */
export function returnCookieValue(path: string): string | undefined {
  const compact = path.replace(/(?:%[89A-F][0-9A-F])+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
  return encodeURIComponent(compact).length <= MAX_COOKIE_VALUE ? compact : undefined;
}
