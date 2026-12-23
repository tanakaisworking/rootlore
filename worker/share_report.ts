// 公開機能の失敗を、エラー収集（Sentry）に送る。送るのは「どの処理か」と例外の種類だけ。
// リンクの ID、ノートの名前、リポジトリの名前、GitHub のエラー文は送らない（文は、種類の名前に置き換える）

import type { Env } from "./env";
import { reportWorkerError } from "./errors";

export type ShareFailure = "view" | "enable" | "disable" | "refresh" | "list" | "cleanup" | "update" | "move" | "delete" | "stop" | "admin";

export function reportShareFailure(env: Env, defer: (job: Promise<unknown>) => void, where: ShareFailure, error: unknown): void {
  const kind = error instanceof Error ? error.constructor.name : typeof error;
  console.error(JSON.stringify({ stage: "share-error", where, kind }));
  const safe = new Error("share " + where + " failed (" + kind + ")");
  safe.name = "ShareError";
  // 要求の場所も、公開の ID や名前を含まない固定の場所にする
  defer(reportWorkerError(safe, new Request("https://rootlore.app/share"), env.SENTRY_DSN).catch(() => {}));
}

