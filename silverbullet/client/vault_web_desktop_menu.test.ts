import { afterEach, expect, test, vi } from "vitest";
import type { Client } from "./client.ts";
import { desktopMenuAction, installDesktopMenu } from "./vault_web_desktop_menu.ts";
import { inlineEditor } from "./vault_web_inline_edit.ts";

afterEach(() => vi.unstubAllGlobals());

test("native actions route to existing commands and ignore arbitrary command names", () => {
  const run = vi.fn(async () => {});
  vi.stubGlobal("document", { querySelector: () => null });
  const client = { runCommandByName: run } as unknown as Client;
  desktopMenuAction(client, "new"); desktopMenuAction(client, "settings"); desktopMenuAction(client, "undo_move");
  desktopMenuAction(client, "constructor"); desktopMenuAction(client, "Delete everything");
  expect(run.mock.calls).toEqual([["Vault: New note"], ["Vault: Settings"], ["Vault: Undo move"]]);
});

test("Save clicks the editor's existing save control; other actions run even while a note is open for typing", () => {
  const save = vi.fn(); const run = vi.fn(async () => {}); const notify = vi.fn();
  vi.stubGlobal("document", { querySelector: (selector: string) => selector.includes("data-rootlore") ? { click: save } : {} });
  const client = { runCommandByName: run, ui: { flashNotification: notify } } as unknown as Client;
  desktopMenuAction(client, "save"); desktopMenuAction(client, "new");
  // 未保存の変更があるときの確認は、移動の入り口（content_manager の leaveCurrentPage）が出す
  expect(save).toHaveBeenCalledOnce(); expect(run).toHaveBeenCalledOnce(); expect(notify).not.toHaveBeenCalled();
});

test("Reload and quit ask first when there are unsaved changes, and quit only after it is safe", async () => {
  const invoke = vi.fn(async () => {}); const reload = vi.fn();
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke }); vi.stubGlobal("location", { reload });
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => "" }));
  vi.stubGlobal("MutationObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("document", { documentElement: { lang: "ja" }, querySelector: () => null });
  const confirm = vi.fn(async () => false);
  const client = { ui: { confirm, flashNotification: vi.fn() }, bootConfig: { githubRepo: undefined } } as unknown as Client;
  const editor = inlineEditor(client);
  editor.state = { path: "a.md", base: { text: "x", sha: null }, text: "typed", draftId: "d", saving: false, conflict: false, stale: false };
  const dispose = installDesktopMenu(client);
  expect(invoke).toHaveBeenCalledWith("set_menu_state", expect.objectContaining({ unsaved: true }));
  desktopMenuAction(client, "reload"); await Promise.resolve(); await Promise.resolve();
  expect(confirm).toHaveBeenCalledOnce(); expect(reload).not.toHaveBeenCalled();
  globalThis.rootloreQuitRequested!(); await new Promise((r) => setTimeout(r, 0));
  expect(confirm).toHaveBeenCalledTimes(2); expect(invoke).not.toHaveBeenCalledWith("finish_quit");
  // 「戻る」で終了をやめたら、本体に伝える（更新後の開き直しの取りやめ）
  expect(invoke).toHaveBeenCalledWith("quit_cancel");
  editor.state.text = "x";
  globalThis.rootloreQuitRequested!(); await new Promise((r) => setTimeout(r, 0));
  expect(invoke).toHaveBeenCalledWith("finish_quit");
  dispose();
});

test("menu state follows UI language and save availability, without repeatedly sending identical state", async () => {
  const invoke = vi.fn(async () => {}); let changed: () => void = () => {}; const disconnect = vi.fn();
  let canSave = false; const root = { lang: "ja" };
  let color = "#262626";
  vi.stubGlobal("getComputedStyle", () => ({ getPropertyValue: () => color }));
  vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
  vi.stubGlobal("document", { documentElement: root, querySelector: () => canSave ? {} : null });
  vi.stubGlobal("MutationObserver", class { constructor(callback: () => void) { changed = callback; } observe() {} disconnect = disconnect; });
  const dispose = installDesktopMenu({} as Client);
  const menuCalls = () => invoke.mock.calls.filter((call: unknown[]) => call[0] === "set_menu_state");
  expect(menuCalls().at(-1)).toEqual(["set_menu_state", { language: "ja", canSave: false, backgroundColor: "#262626", unsaved: false }]);
  // 本体が受け止めた失敗を送るかも、画面の設定（標準はオン）から伝える
  expect(invoke).toHaveBeenCalledWith("set_error_reports", { enabled: true });
  changed(); expect(menuCalls()).toHaveLength(1);
  root.lang = "en"; canSave = true; color = "#f6f6f6"; changed();
  expect(menuCalls().at(-1)).toEqual(["set_menu_state", { language: "en", canSave: true, backgroundColor: "#f6f6f6", unsaved: false }]);
  dispose(); expect(disconnect).toHaveBeenCalledOnce(); expect(globalThis.rootloreMenuAction).toBeUndefined();
});
