// 公開機能が使う設定の読み取り。SHARE_ENABLED（wrangler.jsonc の vars。既定は false）が "true" で、R2 のバケット（SHARES）があるときだけ動く。
// false のあいだは、/s/ は何も返さず（どれも「無い」）、公開の操作と保存のあとの自動更新も動かない。切り戻しはこの値を false にするだけ

import type { Env } from "./env";
import { reportShareFailure } from "./share_report";
import { createShareSync, type ShareSync } from "./share_sync";
import { ShareStore } from "./share_store";

export function shareEnabled(env: Env): boolean {
  return env.SHARE_ENABLED === "true" && !!env.SHARES;
}

/** 公開機能が有効なときだけ、R2 の入口を返す */
export function shareStore(env: Env): ShareStore | null {
  return shareEnabled(env) ? new ShareStore(env.SHARES!) : null;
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
  const store = shareStore(env);
  if (!store) return undefined;
  return createShareSync({ store, actor, defer, report: (kind, error) => reportShareFailure(env, defer, kind, error) });
}
