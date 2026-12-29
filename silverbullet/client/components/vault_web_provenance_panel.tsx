// vault-web: ノート画面の「編集履歴」パネル（右側。スマホ幅では下から出る）。中身と取り方は vault_web_provenance.ts。
// 自己申告の値（経路・書き手・モデル）であることを、パネルの中に書く。
import { useEffect, useRef, useState } from "preact/hooks";
import { Button } from "@silverbulletmd/silverbullet/ui";
import { X } from "preact-feather";
import type { Client } from "../client.ts";
import type { HistoryEntry } from "../../../worker/history.ts";
import { inlineEditor } from "../vault_web_inline_edit.ts";
import { t } from "../vault_web_i18n.ts";
import { PANEL_ENTRIES, provenancePanel, viaLabel, whenLabel, whoLabel } from "../vault_web_provenance.ts";

function noteName(path: string): string {
  return path.split("/").pop()!.replace(/\.md$/, "");
}

/** 日時・書き手・経路・モデル。ある項目だけを並べる */
function Meta({ entry }: { entry: HistoryEntry }) {
  const who = whoLabel(entry);
  const parts = [who, entry.via ? viaLabel(entry.via) : undefined, entry.model].filter((part): part is string => !!part);
  return (
    <p className="vw-prov-meta">
      <time dateTime={entry.date}>{whenLabel(entry.date)}</time>
      {parts.map((part, index) => (
        <span key={index}>{part}</span>
      ))}
    </p>
  );
}

export function ProvenancePanelView({ client }: { client: Client }) {
  const panel = provenancePanel(client);
  const [, refresh] = useState(0);
  const closeButton = useRef<HTMLButtonElement>(null);
  const opener = useRef<Element | null>(null);
  useEffect(() => panel.subscribe(() => refresh((n) => n + 1)), [panel]);
  // 編集を始めたら閉じる（パネルが編集中の本文を覆わないように）
  const editor = inlineEditor(client);
  useEffect(
    () => editor.subscribe(() => {
      if (editor.state) panel.close();
    }),
    [editor, panel],
  );
  const state = panel.state;
  const open = state.status !== "closed";
  const current = client.currentPath();
  // 開いたあとに別のノートへ移ったら閉じる（前のノートの履歴を、いまのノートのものとして見せない）
  useEffect(() => {
    if (open && state.path !== current) panel.close();
  }, [open, open ? state.path : undefined, current, panel]);
  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement;
    closeButton.current?.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        panel.close();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      (opener.current as HTMLElement | null)?.focus?.({ preventScroll: true });
    };
  }, [open, panel]);
  if (!open || state.path !== current) return null;

  const shown = state.status === "ready" ? state.entries.slice(0, PANEL_ENTRIES) : [];
  const [last, ...earlier] = shown;
  return (
    <aside className="vw-prov-panel" role="complementary" aria-labelledby="vw-prov-title">
      <div className="vw-prov-head">
        <h2 id="vw-prov-title">{t("編集履歴", "Edit history")}</h2>
        <button ref={closeButton} type="button" className="vw-share-close" aria-label={t("閉じる", "Close")} onClick={() => panel.close()}>
          <X size={18} aria-hidden="true" />
        </button>
      </div>
      <p className="vw-share-note-name">{noteName(state.path)}</p>
      {state.status === "loading" && <p className="vw-dialog-note" role="status">{t("読み込んでいます…", "Loading…")}</p>}
      {state.status === "error" && (
        <>
          <p className="vw-share-error" role="alert">
            {state.reason === "login"
              ? t("ログインし直してから、もう一度開いてください。", "Sign in again, then open this panel again.")
              : state.reason === "limit"
                ? t("GitHub の利用上限に達しました。しばらく待ってから、もう一度試してください。", "GitHub's rate limit was reached. Wait a while and try again.")
                : t("履歴を読み込めませんでした。", "Couldn't load the history.")}
          </p>
          <Button onClick={() => void panel.open(state.path)}>{t("もう一度読み込む", "Try again")}</Button>
        </>
      )}
      {state.status === "ready" && !last && <p className="vw-dialog-note">{t("このパスの履歴はまだありません。", "There is no history for this path yet.")}</p>}
      {last && (
        <>
          <section className="vw-prov-last" aria-label={t("最後の編集", "Last edit")}>
            <h3>{t("最後の編集", "Last edit")}</h3>
            <Meta entry={last} />
            <p className="vw-prov-headline">{last.headline}</p>
          </section>
          {earlier.length > 0 && (
            <section aria-label={t("これまでの編集", "Earlier edits")}>
              <h3>{t("これまでの編集", "Earlier edits")}</h3>
              <ol className="vw-prov-list">
                {earlier.map((entry) => (
                  <li key={entry.commit}>
                    <Meta entry={entry} />
                    <p className="vw-prov-headline">{entry.headline}</p>
                  </li>
                ))}
              </ol>
            </section>
          )}
          <p className="vw-dialog-note vw-prov-note">
            {t(
              "経路・書き手・モデルは、書き込んだ側が報告した値で、確かめたものではありません。人が書いたものを優先し、AI が書いたものは、モデルと日付を判断の手がかりにしてください。",
              "The route, writer, and model are reported by whoever saved the change and are not verified. Give more weight to what a person wrote, and use the model and date to judge what an AI wrote.",
            )}
          </p>
          <p className="vw-dialog-note vw-prov-note">
            {t(
              "このパスでの履歴です。名前を変える前の履歴は含みません。",
              "This is the history of this path only. Edits from before a rename are not included.",
            )}
          </p>
        </>
      )}
    </aside>
  );
}
