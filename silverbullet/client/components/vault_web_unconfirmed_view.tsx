// vault-web: ノートの本文の代わりに出す状態の画面のうち、存在しない・同期中・確かめられなかった画面。
// どれも StatusCard（画面中央の枠にアイコン・見出し・説明・ボタンをまとめる。vault_web_page_frame.tsx）で描く。
// 「見つかりません」と出すと消えたように見えるので、確かめられなかったときは、そのことと再読み込みを出す。
// 出すかどうかは content_manager.ts が決めて notFoundShown・syncing・unconfirmedShown に残す
import { HelpCircle, WifiOff } from "preact-feather";
import type { Client } from "../client.ts";
import { t } from "../vault_web_i18n.ts";
import { LoadingMark, StatusCard } from "./vault_web_page_frame.tsx";

export function notFoundTitle(): string {
  return t("このノートは存在しません", "This note doesn't exist");
}

/**
 * GitHub で確かめても無かったノートの画面。ノートができれば自動で開く（content_manager.ts の watchForMissingNote）。
 * 「再読み込み」で、すぐに確かめ直せる。確かめている間は読み込み中の印を出し、押せなくする
 */
export function NotFoundView({ client, name }: { client: Client; name: string }) {
  const retrying = client.contentManager?.retryingMissing === name;
  return (
    <StatusCard icon={<HelpCircle size={22} />} title={notFoundTitle()} busy={retrying}>
      <p>
        {t(
          "GitHubで確かめましたが、このノートはリポジトリにありません。名前の変更や削除で無くなった可能性があります。",
          "We checked GitHub and this note isn't in your repository. It may have been renamed or deleted.",
        )}
      </p>
      <p>
        {t(
          "あとからノートができたときは、この画面のまま自動で開きます。すぐに確かめたいときは「再読み込み」を押してください。",
          "If the note is added later, it opens here by itself. To check right now, select Reload.",
        )}
      </p>
      {/* 確かめ中も、ボタンは残す（キーボードの位置を失わない）。押しても何も起きず、読み上げには状態の文を使う */}
      <button
        type="button"
        className="vw-home-connect"
        aria-disabled={retrying}
        onClick={() => {
          if (!retrying) void client.contentManager?.retryMissingNote();
        }}
      >
        {t("再読み込み", "Reload")}
      </button>
      {retrying && <LoadingMark>{t("GitHubで確かめています…", "Checking GitHub…")}</LoadingMark>}
      <p className="vw-status-note">
        {t("サイドバーの「ノートを検索」から探すこともできます。", "You can also look for it with \"Search notes\" in the sidebar.")}
        {" "}
        <a href="#home" onClick={(e) => { e.preventDefault(); void client.navigate(client.getIndexRef()); }}>
          {t("ホームに戻る", "Go to home")}
        </a>
      </p>
    </StatusCard>
  );
}

/** 確かめ直しているあいだの画面。本文（空）は隠す */
export function SyncingView() {
  return (
    <StatusCard
      icon={<span className="vw-boot-spinner" />}
      title={t("GitHubと同期しています…", "Syncing with GitHub…")}
      busy
    />
  );
}

export function UnconfirmedView({ offline }: { offline: boolean }) {
  return (
    <StatusCard icon={<WifiOff size={22} />} title={t("ノートを読み込めませんでした", "Couldn't load this note")} alert>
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
    </StatusCard>
  );
}
