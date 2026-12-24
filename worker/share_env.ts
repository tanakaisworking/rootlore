// 公開機能が使う設定の読み取り。SHARE_ENABLED（wrangler.jsonc の vars。未設定なら止まっている）が "true" で、R2 のバケット（SHARES）があるときだけ動く。
// false のあいだは、/s/ は何も返さず（どれも「無い」）、公開の操作と保存のあとの自動更新も動かない。切り戻しはこの値を false にするだけ

import type { Env } from "./env";
import { reportShareFailure } from "./share_report";
import { createShareSync, type ShareSync } from "./share_sync";
import { ShareStore } from "./share_store";

export function shareEnabled(env: Env): boolean {
  return env.SHARE_ENABLED === "true" && !!env.SHARES;
}

/**
 * この人に共有を出す（オンにさせる）か。SHARE_LOGINS（カンマ区切りの GitHub ログイン名、大文字小文字は問わない）に書いた人だけ。
 * "*" は全員。空や未設定は誰も（設定を忘れたときに、全員に開かないため）。画面に出すかの判断（/.config）と、オンにする操作の
 * 判断は、どちらもこの関数を使う。閲覧、オフ、一覧、管理者の停止には使わない（名前が外れたあとも使える）
 */
export function shareOpenTo(env: Env, login: string | null | undefined): boolean {
  if (!shareEnabled(env)) return false;
  const logins = (env.SHARE_LOGINS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (logins.includes("*")) return true;
  return !!login && logins.includes(login.toLowerCase());
}

/**
 * 公開機能が有効なときだけ、R2 の入口を返す。defer を渡すと、後始末（写しの削除）の失敗をエラー収集に送る
 * （種類だけ。ID・ノート名は送らない）。渡さない読み取りだけの場所では、後始末をしないので要らない
 */
export function shareStore(env: Env, defer?: (job: Promise<unknown>) => void): ShareStore | null {
  if (!shareEnabled(env)) return null;
  return new ShareStore(env.SHARES!, defer ? (error) => reportShareFailure(env, defer, "cleanup", error) : undefined);
}


/**
 * 保存・移動・削除のあとに公開中のノートの写しを合わせるもの（worker/share_sync.ts）。公開機能が無効なら undefined。
 * defer は結果を待たずに走らせる口（waitUntil）。失敗はノートの保存に影響せず、種類だけをエラー収集に送る
 */
export function shareSyncFor(
  env: Env,
  actor: { token: string; repo: { owner: string; repo: string; branch: string } },
  defer: (job: Promise<unknown>) => void,
): ShareSync | undefined {
  const store = shareStore(env, defer);
  if (!store) return undefined;
  return createShareSync({ store, actor, defer, report: (kind, error) => reportShareFailure(env, defer, kind, error) });
}
