// vault-web: ノートがあるかどうかを確かめられなかった画面（通信の失敗、ログイン切れ、権限が無い、GitHub の制限）。
// 「見つかりません」と出すと消えたように見えるので、確かめられなかったことと再読み込みを出す。
// 出すかどうかは content_manager.ts が決めて unconfirmedShown に残す
import { t } from "../vault_web_i18n.ts";
import { LoadingMark, PageFrame } from "./vault_web_page_frame.tsx";

/** 確かめ直しているあいだの画面。本文（空）は隠す */
export function SyncingView() {
  return (
    <main className="vw-page" aria-busy="true">
      <LoadingMark>{t("GitHubと同期しています…", "Syncing with GitHub…")}</LoadingMark>
    </main>
  );
}

export function UnconfirmedView({ offline }: { offline: boolean }) {
  return (
    <PageFrame title={t("ノートを読み込めませんでした", "Couldn't load this note")} className="vw-home">
      <section className="vw-home-welcome" role="alert">
        <p>
          {offline
            ? t(
              "インターネットにつながっていません。接続を確認して、再読み込みしてください。",
              "You're offline. Check your connection, then reload.",
            )
            : t(
              "GitHubに接続できず、ノートがあるか確認できませんでした。少し待ってから、再読み込みしてください。続くときは、リポジトリを開く権限があるか確認してください。",
              "We couldn't reach GitHub to check for this note. Wait a moment, then reload. If this keeps happening, check that you have access to the repository.",
            )}
        </p>
        <button type="button" className="vw-home-connect" onClick={() => location.reload()}>
          {t("再読み込み", "Reload")}
        </button>
      </section>
    </PageFrame>
  );
}
