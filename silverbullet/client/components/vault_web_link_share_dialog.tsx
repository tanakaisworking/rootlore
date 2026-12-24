// vault-web: 開いているノートをリンクで共有する窓（上部のバーの「リンクで共有」、スマホは「…」の中）。
// オンにすると rootlore.app のリンクができ、コピーして送れる。リンクを知っている人は、アカウントなしで読める。オフにすると読めなくなる。
// 公開ページは検索に載らない。公開中のノートを保存すると、公開ページにも反映される（Worker が自動で合わせる）。
import { useEffect, useRef, useState } from "preact/hooks";
import { Button } from "@silverbulletmd/silverbullet/ui";
import { Check, Copy, ExternalLink, Link, RefreshCw, X } from "preact-feather";
import type { Client } from "../client.ts";
import { copyToClipboard } from "../clipboard.ts";
import { t } from "../vault_web_i18n.ts";
import { inlineEditor } from "../vault_web_inline_edit.ts";
import {
  blockedMessage,
  errorMessage,
  isSharablePath,
  linkShares,
  skippedMessages,
  type ShareErrorCode,
} from "../vault_web_link_share.ts";
import { Switch } from "./vault_web_settings_ui.tsx";

/** ノートの名前（フォルダを除き、.md を除く） */
function noteName(path: string): string {
  return path.split("/").pop()!.replace(/\.md$/, "");
}

/** リンクをコピーするボタン。押すと、少しのあいだ「コピーしました」にする */
export function CopyLinkButton({ client, url, variant }: { client: Client; url: string; variant?: "primary" }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  return (
    <Button
      variant={variant}
      onClick={() => {
        copyToClipboard(url).then(
          () => setCopied(true),
          () => client.ui.flashNotification(t("リンクをコピーできませんでした。", "Couldn't copy the link."), "error"),
        );
      }}
    >
      <span className="vw-icon-label">
        <span className="vw-icon-label-icon" aria-hidden="true">
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </span>
        <span aria-live="polite">{copied ? t("コピーしました", "Copied") : t("リンクをコピー", "Copy link")}</span>
      </span>
    </Button>
  );
}

export function LinkShareDialog({ client }: { client: Client }) {
  const shares = linkShares(client);
  const [, refresh] = useState(0);
  const [error, setError] = useState<{ code: ShareErrorCode; line?: number } | undefined>();
  const [notice, setNotice] = useState<string[]>([]);
  const opener = useRef<Element | null>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  useEffect(() => shares.subscribe(() => refresh((n) => n + 1)), [shares]);
  const open = shares.dialogOpen;
  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement;
    setError(undefined);
    setNotice([]);
    closeButton.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        shares.setDialog(false);
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      (opener.current as HTMLElement | null)?.focus?.({ preventScroll: true });
    };
  }, [open, shares]);
  if (!open) return null;

  const path = client.currentPath();
  if (!isSharablePath(path)) return null;
  const share = shares.forPath(path);
  const busy = shares.busy.has(path) || (!!share && shares.busy.has(share.id));
  const editing = inlineEditor(client);
  const unsaved = editing.state?.path === path && editing.dirty;

  const toggle = async (on: boolean) => {
    setError(undefined);
    setNotice([]);
    if (on) {
      const result = await shares.enable(path);
      if (!result.ok) return setError({ code: result.error, line: result.line });
      setNotice(skippedMessages(result.share?.skipped ?? {}));
      return;
    }
    if (!share) return;
    const result = await shares.disable(share.id);
    if (!result.ok) setError({ code: result.error, line: result.line });
  };

  return (
    <div className="vw-share-backdrop" onClick={(event) => event.target === event.currentTarget && shares.setDialog(false)}>
      <div className="vw-share-dialog" role="dialog" aria-modal="true" aria-labelledby="vw-share-title">
        <div className="vw-share-head">
          <h2 id="vw-share-title">
            <Link size={16} aria-hidden="true" />
            {t("リンクで共有", "Share with a link")}
          </h2>
          <button ref={closeButton} type="button" className="vw-share-close" aria-label={t("閉じる", "Close")} onClick={() => shares.setDialog(false)}>
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <p className="vw-share-note-name">{noteName(path)}</p>
        {!shares.loaded ? (
          <p className="vw-dialog-note">{t("読み込んでいます…", "Loading…")}</p>
        ) : shares.loadFailed && !share ? (
          <>
            <p className="vw-share-error" role="alert">{t("共有の状態を読み込めませんでした。", "Couldn't load the sharing status.")}</p>
            <Button onClick={() => void shares.load()}>{t("もう一度読み込む", "Try again")}</Button>
          </>
        ) : (
          <>
            <div className="vw-share-switch">
              <Switch
                label={t("リンクで共有", "Share with a link")}
                checked={!!share}
                disabled={busy}
                onChange={(on) => void toggle(on)}
                onLabel={t("オン", "On")}
                offLabel={t("オフ", "Off")}
              />
              {busy && <span className="vw-dialog-note" role="status">{t("反映しています…", "Updating…")}</span>}
            </div>
            {share ? (
              <>
                <input
                  className="vw-share-url"
                  type="text"
                  readOnly
                  value={share.url}
                  aria-label={t("共有リンク", "Share link")}
                  onFocus={(event) => event.currentTarget.select()}
                />
                <div className="vw-share-buttons">
                  <CopyLinkButton client={client} url={share.url} variant="primary" />
                  <a className="vw-share-open" href={share.url} target="_blank" rel="noopener noreferrer">
                    <ExternalLink size={14} aria-hidden="true" />
                    {t("ページを開く", "Open page")}
                  </a>
                </div>
                <p className="vw-dialog-note">
                  {t(
                    "リンクを知っている人は、アカウントなしで読めます。オフにすると読めなくなります。検索には表示されません。",
                    "Anyone with the link can read this note without an account. Turn this off to stop sharing. It won't appear in search engines.",
                  )}
                </p>
                <p className="vw-dialog-note">{t("保存すると、公開ページにも反映されます。", "Saving also updates the shared page.")}</p>
                {unsaved && (
                  <p className="vw-dialog-note">{t("未保存の変更は、保存すると反映されます。", "Unsaved changes appear after you save.")}</p>
                )}
                {share.blocked && (
                  <div className="vw-share-blocked" role="alert">
                    <p>{t("公開ページは、いま読めない状態です。", "The shared page can't be opened right now.")}</p>
                    <p>{blockedMessage(share.blocked)}</p>
                    <p>{t("ノートを直して保存すると、同じリンクでまた読めるようになります。", "Fix the note and save it, and the same link works again.")}</p>
                  </div>
                )}
                {share.stale && !share.blocked && (
                  <div className="vw-share-stale" role="status">
                    <span>{t("公開ページが古い可能性があります。", "The shared page may be out of date.")}</span>
                    <Button disabled={busy} onClick={() => void shares.refresh(share.id).then((r) => !r.ok && setError({ code: r.error, line: r.line }))}>
                      <span className="vw-icon-label">
                        <span className="vw-icon-label-icon" aria-hidden="true"><RefreshCw size={14} /></span>
                        <span>{t("更新", "Update")}</span>
                      </span>
                    </Button>
                  </div>
                )}
                {(notice.length > 0 || skippedMessages(share.skipped).length > 0) && (
                  <div className="vw-share-skipped" role="status">
                    <p>{t("次の画像は公開ページに含まれていません。", "These images aren't on the shared page.")}</p>
                    <ul>{(notice.length > 0 ? notice : skippedMessages(share.skipped)).map((line) => <li key={line}>{line}</li>)}</ul>
                  </div>
                )}
              </>
            ) : (
              <p className="vw-dialog-note">
                {t(
                  "オンにすると、リンクを知っている人がアカウントなしで読めるようになります。検索には表示されません。",
                  "Turn on to let anyone with the link read this note without an account. It won't appear in search engines.",
                )}
              </p>
            )}
            <p className="vw-dialog-note">
              {t("共有すると、", "By sharing, you agree to the ")}
              <a href="https://rootlore.app/terms" target="_blank" rel="noopener noreferrer">{t("利用規約", "Terms of Service")}</a>
              {t("と", " and ")}
              <a href="https://rootlore.app/privacy" target="_blank" rel="noopener noreferrer">{t("プライバシーポリシー", "Privacy Policy")}</a>
              {t("に同意したものとみなされます。", ".")}
            </p>
            {error && <p className="vw-share-error" role="alert">{errorMessage(error.code, error.line)}</p>}
          </>
        )}
      </div>
    </div>
  );
}

