// ノートは開けばそのまま打てる。変更があるときだけ、右上に「キャンセル」「保存」を出す。
import { useEffect, useState } from "preact/hooks";
import { Button } from "@silverbulletmd/silverbullet/ui";
import type { Client } from "../client.ts";
import { inlineEditor } from "../vault_web_inline_edit.ts";
import { t } from "../vault_web_i18n.ts";
import { linkShares } from "../vault_web_link_share.ts";

export function openNoteEditor(path: string, client: Client = globalThis.client): Promise<boolean> {
  return inlineEditor(client).begin(path);
}

export function VaultWebNoteEditor({ client }: { client: Client }) {
  const editor = inlineEditor(client);
  const [, refresh] = useState(0);
  const [discarding, setDiscarding] = useState(false);
  useEffect(() => editor.subscribe(() => refresh((version) => version + 1)), [editor]);
  // リンクで共有しているノートを直しているときは、保存が公開ページにも反映されると伝える（client/vault_web_link_share.ts）
  const shares = linkShares(client);
  useEffect(() => shares.subscribe(() => refresh((version) => version + 1)), [shares]);
  useEffect(() => {
    const flush = () => { editor.persist(); };
    // 未保存のまま閉じる・読み込み直すときは、ブラウザの確認を出す（下書きもこの端末に残す）
    const beforeUnload = (event: BeforeUnloadEvent) => {
      const kept = editor.persist();
      if (editor.dirty || !kept) { event.preventDefault(); event.returnValue = ""; }
    };
    globalThis.addEventListener("pagehide", flush);
    globalThis.addEventListener("beforeunload", beforeUnload);
    return () => {
      globalThis.removeEventListener("pagehide", flush);
      globalThis.removeEventListener("beforeunload", beforeUnload);
    };
  }, [editor]);
  const state = editor.state;
  // 変更がないあいだは何も出さない（読むときと同じ画面）
  if (!state || (!editor.dirty && !state.saving)) return null;
  return (
    <div className="vw-inline-editor-controls" aria-label={t("ノートの編集", "Note editing")}>
      {shares.forPath(state.path) && (
        <span className="vw-inline-editor-shared">
          <span className="vw-inline-editor-shared-long">{t("共有中。保存すると公開ページにも反映されます", "Shared. Saving also updates the shared page")}</span>
          <span className="vw-inline-editor-shared-short">{t("保存で公開ページも更新", "Saving updates shared page")}</span>
        </span>
      )}
      <span className="vw-inline-editor-status" role="status">
        {state.conflict
          ? t("競合あり", "Conflict")
          : state.stale
          ? t("GitHubでも更新あり。保存でまとめます", "Also changed on GitHub. Saving merges both")
          : t("未保存", "Unsaved")}
      </span>
      <Button data-rootlore-action="cancel" disabled={state.saving || discarding} onClick={() => {
        setDiscarding(true);
        void client.ui.confirm(t("編集内容を取り消して、開いたときの本文に戻しますか？", "Discard your edits and go back to the note as it was when opened?"), { destructive: true }).then((confirmed) => {
          if (confirmed && editor.state === state) editor.revert();
        }).finally(() => setDiscarding(false));
      }}>{t("キャンセル", "Cancel")}</Button>
      <Button data-rootlore-action="save" variant="primary" disabled={state.saving || !editor.dirty} onClick={() => void editor.save()}>
        {state.saving ? t("保存中…", "Saving…") : t("保存", "Save")}
      </Button>
    </div>
  );
}
