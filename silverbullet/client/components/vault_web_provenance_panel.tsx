// vault-web: ノート画面の「編集履歴」パネル（右側。スマホ幅では下から出る）。中身と取り方は vault_web_provenance.ts。
// 自己申告の値（経路・書き手・モデル）であることを、パネルの中に書く。
// 履歴の行を押すと、その版での変更（差分）をその場に出す。前後の版へたどる操作と、「この版に戻す」もここにある。
// 公開共有のページ（Worker が /s/ で配る）は、この画面のコードを読み込まないので、履歴・差分・復元は出ない。
import { useEffect, useRef, useState } from "preact/hooks";
import { Button } from "@silverbulletmd/silverbullet/ui";
import { ChevronDown, ChevronUp, X } from "preact-feather";
import { notFoundError } from "@silverbulletmd/silverbullet/constants";
import type { Client } from "../client.ts";
import type { HistoryEntry } from "../../../worker/history.ts";
import { hasUnsavedEdit, inlineEditor, refreshAfterRestore } from "../vault_web_inline_edit.ts";
import { t } from "../vault_web_i18n.ts";
import { PANEL_ENTRIES, type ProvenancePanel, provenancePanel, viaLabel, whenLabel, whoLabel } from "../vault_web_provenance.ts";
import { decodeNote, gitBlobSha } from "../vault_web_save.ts";
import { restoreFromHistory } from "../vault_web_restore.ts";
import { CommitDiff } from "./vault_web_diff.tsx";

function noteName(path: string): string {
  return path.split("/").pop()!.replace(/\.md$/, "");
}

/** 日時・書き手・経路・モデル。ある項目だけを並べる */
function Meta({ entry }: { entry: HistoryEntry }) {
  const who = whoLabel(entry);
  const parts = [who, entry.via ? viaLabel(entry.via) : undefined, entry.model].filter((part): part is string => !!part);
  return (
    <span className="vw-prov-meta">
      <time dateTime={entry.date}>{whenLabel(entry.date)}</time>
      {parts.map((part, index) => (
        <span key={index}>{part}</span>
      ))}
    </span>
  );
}

/** 選んだ版でのこのノートの変更 */
function EntryDiff({ panel, path, sha }: { panel: ProvenancePanel; path: string; sha: string }) {
  const diff = panel.diffOf(path, sha);
  if (!diff || diff.status === "loading") return <p className="vw-diff-note" role="status">{t("読み込んでいます…", "Loading…")}</p>;
  if (diff.status === "error") {
    return (
      <>
        <p className="vw-share-error" role="alert">
          {diff.reason === "login"
            ? t("ログインし直してから、もう一度試してください。", "Sign in again, then try again.")
            : diff.reason === "limit"
            ? t("GitHub の利用上限に達しました。しばらく待ってから、もう一度試してください。", "GitHub's rate limit was reached. Wait a while and try again.")
            : t("変更内容を読み込めませんでした。", "Couldn't load the changes.")}
        </p>
        <Button onClick={() => void panel.loadDiff(path, sha)}>{t("もう一度読み込む", "Try again")}</Button>
      </>
    );
  }
  if (!diff.file) {
    return <p className="vw-diff-note">{t("この版の変更一覧に、このノートが見つかりませんでした。", "This note wasn't found in that version's changes.")}</p>;
  }
  return <CommitDiff file={diff.file} />;
}

export function ProvenancePanelView({ client }: { client: Client }) {
  const panel = provenancePanel(client);
  const [, refresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const closeButton = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLElement>(null);
  const opener = useRef<Element | null>(null);
  useEffect(() => panel.subscribe(() => refresh((n) => n + 1)), [panel]);
  // 本文を直し始めたら閉じる（パネルが編集中の本文を覆わないように）。「この版に戻す」で本文が入れ替わるときは閉じない
  const editor = inlineEditor(client);
  useEffect(
    () => editor.subscribe(() => {
      if (editor.state && !panel.restoring) panel.close();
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
        return;
      }
      // 時間軸をたどる。↓ は古い版、↑ は新しい版。パネルの中にフォーカスがあるときだけ（編集欄のカーソル移動は奪わない）
      if ((event.key !== "ArrowDown" && event.key !== "ArrowUp") || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target as HTMLElement | null;
      // 差分の領域の中では奪わない（上下キーでその領域をスクロールできるように）
      if (!target || !root.current?.contains(target) || target.closest("input, textarea, select, [contenteditable], .vw-prov-diff")) return;
      event.preventDefault();
      panel.step(event.key === "ArrowDown" ? 1 : -1);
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
  const selectedIndex = state.status === "ready" ? shown.findIndex((e) => e.commit === state.selected) : -1;
  const selected = selectedIndex >= 0 ? shown[selectedIndex] : undefined;
  const repo = client.bootConfig.githubRepo;

  const restore = async (entry: HistoryEntry) => {
    if (!repo || busy) return;
    const path = state.path;
    setBusy(true);
    panel.restoring = true;
    try {
      await restoreFromHistory(
        {
          apiBase: panel.apiBase(),
          repo,
          path,
          hasUnsaved: () => hasUnsavedEdit(client, path),
          isSaving: () => !!inlineEditor(client).state?.saving,
          confirm: (message) =>
            client.ui.confirm(message, { confirmLabels: { ok: t("この版に戻す", "Restore this version"), cancel: t("キャンセル", "Cancel") } }),
          readCurrent: async () => {
            try {
              const { data } = await client.space.spacePrimitives.readFile(path);
              return { text: decodeNote(data) ?? "", sha: await gitBlobSha(data) };
            } catch (e) {
              if (e instanceof Error && e.message === notFoundError.message) return null;
              throw e;
            }
          },
          afterRestore: async () => {
            await refreshAfterRestore(client, path);
            // 戻している間に別のノートへ移っていたら、そのノートのパネルとして開き直さない
            if (client.currentPath() === path) await panel.open(path);
          },
          notify: (message, kind) => client.ui.flashNotification(message, kind),
        },
        { sha: entry.commit, when: whenLabel(entry.date), who: whoLabel(entry) },
      );
    } finally {
      panel.restoring = false;
      setBusy(false);
    }
  };

  const entryRow = (entry: HistoryEntry) => {
    const isSelected = entry.commit === (state.status === "ready" ? state.selected : undefined);
    return (
      <li key={entry.commit} className="vw-prov-entry" data-selected={isSelected ? "true" : undefined}>
        <button
          type="button"
          className="vw-prov-entry-button"
          aria-expanded={isSelected}
          onClick={() => panel.select(entry.commit)}
        >
          <Meta entry={entry} />
          <span className="vw-prov-headline">{entry.headline}</span>
        </button>
        {isSelected && (
          <div className="vw-prov-diff">
            <EntryDiff panel={panel} path={state.path} sha={entry.commit} />
          </div>
        )}
      </li>
    );
  };

  return (
    <aside ref={root} className="vw-prov-panel" role="complementary" aria-labelledby="vw-prov-title">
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
          <div className="vw-prov-nav" role="group" aria-label={t("時間をたどる", "Browse through time")}>
            <button
              type="button"
              className="vw-home-link-button"
              disabled={selectedIndex >= shown.length - 1}
              aria-keyshortcuts="ArrowDown"
              onClick={() => panel.step(1)}
            >
              <ChevronDown size={14} aria-hidden="true" />
              {t("古い版へ", "Older")}
            </button>
            <span className="vw-prov-count" aria-live="polite">
              {selected ? t(selectedIndex + 1 + " / " + shown.length + " 件目", selectedIndex + 1 + " of " + shown.length) : t(shown.length + " 件", shown.length + (shown.length === 1 ? " edit" : " edits"))}
            </span>
            <button
              type="button"
              className="vw-home-link-button"
              disabled={selectedIndex <= 0}
              aria-keyshortcuts="ArrowUp"
              onClick={() => panel.step(-1)}
            >
              <ChevronUp size={14} aria-hidden="true" />
              {t("新しい版へ", "Newer")}
            </button>
          </div>
          {selected && selectedIndex > 0 && (
            <div className="vw-prov-restore">
              <Button disabled={busy} onClick={() => void restore(selected)}>
                {busy ? t("戻しています…", "Restoring…") : t("この版に戻す", "Restore this version")}
              </Button>
            </div>
          )}
          {!selected && (
            <p className="vw-dialog-note">
              {t("行を押すと、その版での変更を見られます（↑↓ キーでもたどれます）。", "Select an edit to see what changed (the arrow keys also work).")}
            </p>
          )}
          <section className="vw-prov-last" aria-label={t("最後の編集", "Last edit")}>
            <h3>{t("最後の編集", "Last edit")}</h3>
            <ol className="vw-prov-list">{entryRow(last)}</ol>
          </section>
          {earlier.length > 0 && (
            <section aria-label={t("これまでの編集", "Earlier edits")}>
              <h3>{t("これまでの編集", "Earlier edits")}</h3>
              <ol className="vw-prov-list">{earlier.map(entryRow)}</ol>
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
