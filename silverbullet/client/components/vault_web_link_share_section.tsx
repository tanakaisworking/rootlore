// vault-web: アカウントのページの「共有中のノート」。リンクで共有しているノートの一覧。リンクのコピー、ノートを開く、共有をやめる。
// 自分が共有したノートは、別のリポジトリを開いていても、連携を外したあとでも、ここから止められる。
// 開いているリポジトリの、書き込める人が共有したノートも出る（共同のリポジトリで、誰かが共有したままにならないように）。
import { useEffect, useState } from "preact/hooks";
import { Button } from "@silverbulletmd/silverbullet/ui";
import { ExternalLink, Link, RefreshCw, Trash2 } from "preact-feather";
import type { Client } from "../client.ts";
import { t } from "../vault_web_i18n.ts";
import { blockedMessage, errorMessage, linkShares, repoKeyOf, type SharedNote, type ShareErrorCode } from "../vault_web_link_share.ts";
import { CopyLinkButton } from "./vault_web_link_share_dialog.tsx";
import { SettingsSection } from "./vault_web_settings_ui.tsx";

/** 開いているリポジトリのノートは、アプリの中で開く。ほかのリポジトリのノートは、場所だけ出す */
function openHere(client: Client, share: SharedNote): boolean {
  const repo = client.bootConfig.githubRepo;
  return !!repo && share.repo === repoKeyOf(repo);
}

export function LinkShareSection({ client }: { client: Client }) {
  const shares = linkShares(client);
  const [, refresh] = useState(0);
  const [error, setError] = useState<{ code: ShareErrorCode; line?: number } | undefined>();
  useEffect(() => shares.subscribe(() => refresh((n) => n + 1)), [shares]);
  useEffect(() => {
    void shares.load();
  }, [shares]);

  const stop = async (share: SharedNote) => {
    const confirmed = await client.ui.confirm(
      t(
        "「" + share.title + "」の共有をやめますか？\nリンクを知っている人は、読めなくなります。もう一度共有すると、新しいリンクになります。",
        "Stop sharing \"" + share.title + "\"?\nPeople with the link will no longer be able to read it. Sharing again creates a new link.",
      ),
      { destructive: true },
    );
    if (!confirmed) return;
    setError(undefined);
    const result = await shares.disable(share.id);
    if (!result.ok) setError({ code: result.error, line: result.line });
  };

  const list = [...shares.shares].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  return (
    <SettingsSection icon={<Link size={16} />} title={t("共有中のノート", "Shared notes")} busy={!shares.loaded}>
      {!shares.loaded ? (
        <p className="vw-account-sub">{t("読み込んでいます…", "Loading…")}</p>
      ) : shares.loadFailed && list.length === 0 ? (
        <>
          <p className="vw-account-sub">{t("共有中のノートを読み込めませんでした。", "Couldn't load your shared notes.")}</p>
          <Button onClick={() => void shares.load()}>{t("もう一度読み込む", "Try again")}</Button>
        </>
      ) : list.length === 0 ? (
        <p className="vw-account-sub">
          {t(
            "共有中のノートはありません。ノートを開いて「リンクで共有」を押すと、リンクを作れます。",
            "No shared notes. Open a note and choose Share with a link to create one.",
          )}
        </p>
      ) : (
        <ul className="vw-share-list">
          {list.map((share) => (
            <li key={share.id} className="vw-share-item">
              <div className="vw-share-item-text">
                {openHere(client, share) ? (
                  <a href={document.baseURI.replace(/\/*$/, "/") + share.path.replace(/\.md$/, "").split("/").map(encodeURIComponent).join("/")} className="vw-share-item-title">
                    {share.title}
                  </a>
                ) : (
                  <span className="vw-share-item-title">{share.title}</span>
                )}
                <span className="vw-account-sub">{share.repo}/{share.path}</span>
                {!share.mine && <span className="vw-account-sub">{t("共有した人: ", "Shared by ")}{share.owner}</span>}
                {share.blocked && (
                  <span className="vw-share-item-stale">
                    {t("公開ページは、いま読めない状態です。", "The shared page can't be opened right now.")} {blockedMessage(share.blocked)}
                  </span>
                )}
                {share.stale && !share.blocked && <span className="vw-share-item-stale">{t("公開ページが古い可能性があります。", "The shared page may be out of date.")}</span>}
              </div>
              <div className="vw-share-item-actions">
                <CopyLinkButton client={client} url={share.url} />
                <a className="vw-share-open" href={share.url} target="_blank" rel="noopener noreferrer">
                  <ExternalLink size={14} aria-hidden="true" />
                  {t("ページを開く", "Open page")}
                </a>
                {(share.stale || share.blocked) && openHere(client, share) && (
                  <Button disabled={shares.busy.has(share.id)} onClick={() => void shares.refresh(share.id).then((r) => !r.ok && setError({ code: r.error, line: r.line }))}>
                    <span className="vw-icon-label">
                      <span className="vw-icon-label-icon" aria-hidden="true"><RefreshCw size={14} /></span>
                      <span>{t("更新", "Update")}</span>
                    </span>
                  </Button>
                )}
                <Button class="vw-button-danger-outline" disabled={shares.busy.has(share.id)} onClick={() => void stop(share)}>
                  <span className="vw-icon-label">
                    <span className="vw-icon-label-icon" aria-hidden="true"><Trash2 size={14} /></span>
                    <span>{shares.busy.has(share.id) ? t("止めています…", "Stopping…") : t("共有をやめる", "Stop sharing")}</span>
                  </span>
                </Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="vw-share-error" role="alert">{errorMessage(error.code, error.line)}</p>}
    </SettingsSection>
  );
}

