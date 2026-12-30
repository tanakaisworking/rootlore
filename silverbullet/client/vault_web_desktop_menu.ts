import type { Client } from "./client.ts";
import { tellDesktop } from "./vault_web_error_reports.ts";
import { language, t } from "./vault_web_i18n.ts";
import { inlineEditor } from "./vault_web_inline_edit.ts";
import { releaseToAnnounce } from "./vault_web_releases.ts";

declare global {
  var rootloreMenuAction: ((action: string) => void) | undefined;
  /** 本体（Rust）が、未保存の変更があるまま閉じる・終了しようとされたときに呼ぶ */
  var rootloreQuitRequested: (() => void) | undefined;
}

const commands: Record<string, string> = {
  new: "Vault: New note", open: "Navigate: Page Picker", edit: "Vault: Edit note",
  settings: "Vault: Settings", shortcuts: "Vault: Settings", home: "Navigate: Home",
  sync: "Sync: Space", undo_move: "Vault: Undo move", redo_move: "Vault: Redo move",
  updates: "Vault: Update History",
};

export function desktopMenuAction(client: Client, action: string): void {
  if (action === "save") {
    document.querySelector<HTMLButtonElement>('#sb-top .vw-inline-editor-controls [data-rootlore-action="save"]')?.click();
    return;
  }
  if (action === "reload") {
    // 未保存の変更があれば「変更が失われます」を出す（保存するか、戻って編集を続ける）
    void inlineEditor(client).settle().then((ok) => { if (ok) location.reload(); });
    return;
  }
  const command = Object.hasOwn(commands, action) ? commands[action] : undefined;
  if (!command) return;
  void client.runCommandByName(command).catch((e) => client.reportError(e, "desktop menu"));
}

export function installDesktopMenu(client: Client): () => void {
  const native = (globalThis as any).__TAURI_INTERNALS__;
  if (!native?.invoke) return () => {};
  globalThis.rootloreMenuAction = (action) => desktopMenuAction(client, action);
  // 閉じる・終了・更新の再起動のとき、本体が止めてここに確認を任せる。保存できたら（または変更がなければ）本体に終了を頼む
  globalThis.rootloreQuitRequested = () => {
    void native.invoke("quit_ack").catch(() => {});
    void inlineEditor(client).settle()
      .then((ok) => native.invoke(ok ? "finish_quit" : "quit_cancel"))
      .catch((e: unknown) => console.warn("Rootlore: couldn't quit", e));
  };
  let previous = "";
  const update = () => {
    const canSave = !!document.querySelector<HTMLButtonElement>('#sb-top .vw-inline-editor-controls [data-rootlore-action="save"]:not(:disabled)');
    const unsaved = inlineEditor(client).dirty;
    const locale = document.documentElement.lang === "ja" ? "ja" : document.documentElement.lang === "en" ? "en" : language;
    const backgroundColor = getComputedStyle(document.documentElement).getPropertyValue("--panel-background-color").trim();
    const state = locale + ":" + canSave + ":" + unsaved + ":" + backgroundColor;
    if (state === previous) return;
    previous = state;
    void native.invoke("set_menu_state", { language: locale, canSave, backgroundColor, unsaved }).catch((e: unknown) => {
      previous = "";
      console.warn("Rootlore: couldn't update native menu", e);
    });
  };
  const observer = new MutationObserver(update);
  observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["lang", "disabled", "data-theme"] });
  const scheme = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
  scheme?.addEventListener("change", update);
  update();
  // 本体（Rust）が受け止めた失敗を送るかは、画面の「エラーの報告」の設定に従う
  tellDesktop();
  // 新しい版を初めて開いたときは、アップデート履歴を出す（画面の読み込みが落ち着いてから）
  if (releaseToAnnounce(globalThis.localStorage)) {
    setTimeout(() => desktopMenuAction(client, "updates"), 1500);
  }
  return () => { observer.disconnect(); scheme?.removeEventListener("change", update); globalThis.rootloreMenuAction = undefined; globalThis.rootloreQuitRequested = undefined; };
}
