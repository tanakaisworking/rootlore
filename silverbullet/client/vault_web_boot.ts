// vault-web: 起動の設定の読み込みをやり直す処理と、起動が進まないことを知らせる処理（boot.ts から使う）。
// 案内の画面は index.html に直接書いてある（scripts/boot_screen.mjs）。
import { notAuthenticatedError, offlineError } from "@silverbulletmd/silverbullet/constants";
import { reportException } from "./vault_web_error_reports.ts";

/** やり直すまでの待ち時間。この回数だけやり直す */
export const RETRY_DELAYS_MS = [1000, 3000];

/**
 * 起動に要る設定を読む。失敗したら、ページは読み込み直さずに、読むところだけを決まった回数やり直す。
 * ログインが要るとき（移動が始まっている）はやり直さない。最後まで失敗したら、最後の失敗を投げる
 */
export async function loadWithRetry<T>(
  load: () => Promise<T>,
  delays: number[] = RETRY_DELAYS_MS,
): Promise<T> {
  for (const delay of delays) {
    try {
      return await load();
    } catch (e: any) {
      if (e?.message === notAuthenticatedError.message) throw e;
      console.warn("Could not load boot config, retrying", e);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return await load();
}

/**
 * 設定を読めなかったことを記録する。offlineError は、通信が無いときにも、サーバーが答えないときにも投げられる。
 * 送られるのは種類の名前だけ（worker/errors.ts）なので、名前で見分けられるようにする
 */
export function reportBootConfigFailed(e: unknown): void {
  if (e !== offlineError) return reportException(e);
  const error = new Error("Could not load boot config");
  error.name = navigator.onLine === false ? "BootConfigOffline" : "BootConfigUnanswered";
  reportException(error);
}

/** 起動を続けられないことを、画面の中に出す。画面がもう描かれていれば何も起きない */
export function showBootFailed(): void {
  globalThis.dispatchEvent?.(new Event("vw-boot-failed"));
}

/**
 * 起動が30秒たっても終わらないことを記録する。文は送られない（worker/errors.ts）ので、どこまで進んだかを種類の名前に入れる。
 * この JavaScript が30秒より遅れて届いたときは、案内がもう出ているので、すぐに記録する。
 * 届かないままのときは記録できない
 */
export function reportSlowBoot(): void {
  const report = () => {
    const step = performance
      .getEntriesByType("mark")
      .filter((mark) => mark.name.startsWith("sb:"))
      .at(-1)?.name.slice(3).replaceAll("-", "_") ?? "script";
    const error = new Error("Boot is taking longer than 30 seconds");
    error.name = "SlowBoot." + step;
    reportException(error);
  };
  if (globalThis.document?.querySelector(".vw-boot[data-slow]")) report();
  else globalThis.addEventListener?.("vw-boot-slow", report, { once: true });
}
