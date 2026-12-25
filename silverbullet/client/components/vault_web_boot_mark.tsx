// vault-web: 画面の枠を描いてから、最初のページが開くまでの読み込み中の印。
// index.html の起動中の印（scripts/boot_screen.mjs）は枠を描いた時点で消えるので、そのあとに起動が進まないときの案内をここで出す
import { useEffect, useState } from "preact/hooks";
import { t } from "../vault_web_i18n.ts";
import { LoadingMark } from "./vault_web_page_frame.tsx";

/** 開き始めてから案内を出すまで。scripts/boot_screen.mjs の SLOW_MS と同じ値にする */
const SLOW_MS = 30_000;

export function BootMark() {
  const [state, setState] = useState<"loading" | "slow" | "failed">("loading");
  useEffect(() => {
    const failed = () => setState("failed");
    // client/boot.ts が、起動を続けられないときに知らせる
    globalThis.addEventListener("vw-boot-failed", failed);
    const timer = setTimeout(() => {
      setState((now) => (now === "failed" ? now : "slow"));
      // どこまで進んだかを記録する（client/vault_web_boot.ts の reportSlowBoot）
      globalThis.dispatchEvent(new Event("vw-boot-slow"));
    }, Math.max(0, SLOW_MS - performance.now()));
    return () => {
      clearTimeout(timer);
      globalThis.removeEventListener("vw-boot-failed", failed);
    };
  }, []);
  if (state === "loading") return <LoadingMark>{t("読み込んでいます…", "Loading…")}</LoadingMark>;
  return (
    <LoadingMark spinning={state === "slow"} reload>
      {state === "slow"
        ? t("時間がかかっています。進まないときは、再読み込みしてください。", "This is taking longer than usual. If nothing changes, reload.")
        : t("読み込めませんでした。もう一度お試しください。", "Couldn't load Rootlore. Please try again.")}
    </LoadingMark>
  );
}
