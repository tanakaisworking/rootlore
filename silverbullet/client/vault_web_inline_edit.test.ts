import { beforeEach, afterEach, expect, test, vi } from "vitest";
import { Compartment, EditorState, StateEffect, type TransactionSpec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { history } from "@codemirror/commands";
import type { Client } from "./client.ts";
import { h } from "preact";
import { render } from "preact-render-to-string";
import { VaultWebNoteEditor } from "./components/vault_web_note_editor.tsx";
import { sync } from "@silverbulletmd/silverbullet/syscalls";
import { createEditorUpdateHandler } from "./codemirror/editor_state.ts";
import { ContentManager } from "./content_manager.ts";
import { gitBlobSha, saveNote, listDrafts } from "./vault_web_save.ts";
import { inlineEditor, inlineEditExtensions, leaveInlineEdit, isInlineEditing, hasUnsavedEdit, confirmLeaveInlineEdit, navigationCancelled } from "./vault_web_inline_edit.ts";

vi.hoisted(() => {
  vi.stubGlobal("document", { documentElement: { style: { removeProperty() {}, setProperty() {} }, dataset: {} }, addEventListener() {} });
  vi.stubGlobal("navigator", { platform: "Linux", userAgent: "", vendor: "" });
});
vi.mock("./components/widget_sandbox_iframe.ts", () => ({
  prepareSandboxIFrame() { throw new Error("Unexpected iframe"); },
  getSandboxIFrame() { throw new Error("Unexpected iframe"); },
}));
vi.mock("@silverbulletmd/silverbullet/syscalls", async (original) => ({ ...await original<typeof import("@silverbulletmd/silverbullet/syscalls")>(), sync: { performSpaceSync: vi.fn() } }));
vi.mock("./vault_web_i18n.ts", () => ({ t: (ja: string) => ja }));
vi.mock("./vault_web_save.ts", async (original) => ({ ...await original<typeof import("./vault_web_save.ts")>(), saveNote: vi.fn() }));

const repo = { owner: "me", repo: "notes", branch: "main" };
const path = "notes/test.md";
let store: Map<string, string>;
beforeEach(() => {
  vi.clearAllMocks(); vi.useFakeTimers(); store = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); }, removeItem: (key: string) => { store.delete(key); },
    key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size; },
  });
  vi.stubGlobal("document", { baseURI: "https://app.example/" });
  vi.mocked(sync.performSpaceSync).mockResolvedValue(1);
});
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function setup() {
  let currentPath = path; let remote = "# Original\n\nBody";
  const readFile = vi.fn(async () => ({ data: new TextEncoder().encode(remote), meta: { lastModified: 1000 } }));
  const client = {
    bootConfig: { githubRepo: repo, readOnly: true },
    currentPath: () => currentPath, focus: vi.fn(), reportError: vi.fn(), save: vi.fn(async () => {}), dispatchAppEvent: vi.fn(),
    ui: { viewState: { isLoading: false }, viewDispatch: vi.fn(), flashNotification: vi.fn(), confirm: vi.fn(async () => true) },
    contentManager: { debouncedUpdateEvent: vi.fn(), reloadPageContent: vi.fn(async () => {}), refreshPageMeta: vi.fn(async () => {}) },
    space: { spacePrimitives: { readFile }, readPage: vi.fn() }, undoHistoryCompartment: new Compartment(),
  } as unknown as Client;
  let state = EditorState.create({ doc: remote, extensions: [
    inlineEditExtensions(client, [EditorState.readOnly.of(true), EditorView.editable.of(false)]),
    client.undoHistoryCompartment!.of(history()),
  ] });
  const listener = createEditorUpdateHandler(client, { kind: "page", pageName: "notes/test" });
  const view = {
    get state() { return state; }, composing: false,
    scrollSnapshot: () => StateEffect.define<null>().of(null),
    dispatch: (spec: TransactionSpec) => {
      const tr = state.update(spec); state = tr.state;
      listener({ state, transactions: [tr], docChanged: tr.docChanged, view, changes: tr.changes } as any);
    },
  } as unknown as EditorView;
  client.editorView = view;
  const edit = (text: string) => view.dispatch({ changes: { from: 0, to: state.doc.length, insert: text } });
  const switchPath = (next: string, text: string) => {
    currentPath = next;
    state = EditorState.create({ doc: text, extensions: [EditorState.readOnly.of(true)] });
  };
  return { client, view, editor: inlineEditor(client), edit, readFile, switchPath, remote: (text: string) => { remote = text; } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("a note opens writable on its own, and every change goes to a draft, never the legacy autosave", async () => {
  const s = setup(); const view = s.view;
  expect(view.state.readOnly).toBe(true);
  expect(await s.editor.begin(path, { auto: true })).toBe(true);
  expect(s.client.focus).not.toHaveBeenCalled();
  expect(s.client.editorView).toBe(view); expect(view.state.readOnly).toBe(false);
  expect(s.editor.dirty).toBe(false); expect(hasUnsavedEdit(s.client)).toBe(false);
  s.edit("# Edited\n\nSame view");
  expect(s.editor.dirty).toBe(true); expect(hasUnsavedEdit(s.client, path)).toBe(true); expect(s.editor.state?.text).toBe("# Edited\n\nSame view");
  expect(s.client.save).not.toHaveBeenCalled(); expect(saveNote).not.toHaveBeenCalled();
  expect(s.editor.persist()).toBe(true);
  expect(listDrafts({ repo, path })[0]?.draft.text).toBe("# Edited\n\nSame view");
});

test("an automatic open that fails tells the user, because there is no edit button to retry", async () => {
  const s = setup(); s.readFile.mockRejectedValueOnce(new Error("offline"));
  expect(await s.editor.begin(path, { auto: true })).toBe(false);
  expect(s.client.ui.flashNotification).toHaveBeenCalledOnce(); expect(s.view.state.readOnly).toBe(true);
});

test("Cancel returns to the opened text, clears the draft, and keeps the note editable", async () => {
  const s = setup(); await s.editor.begin(path, { auto: true }); s.edit("unsaved"); s.editor.persist();
  s.editor.revert();
  expect(s.view.state.doc.toString()).toBe("# Original\n\nBody");
  expect(s.editor.dirty).toBe(false); expect(isInlineEditing(s.client)).toBe(true); expect(s.view.state.readOnly).toBe(false);
  expect(listDrafts({ repo, path })).toEqual([]);
});

test("leaving with unsaved changes asks; Back stays, Save saves first, clean notes leave without asking", async () => {
  const s = setup(); await s.editor.begin(path, { auto: true });
  await confirmLeaveInlineEdit(s.client, "other.md");
  expect(s.client.ui.confirm).not.toHaveBeenCalled();
  s.edit("unsaved");
  vi.mocked(s.client.ui.confirm).mockResolvedValue(false);
  await expect(confirmLeaveInlineEdit(s.client, "other.md")).rejects.toThrow(navigationCancelled);
  expect(saveNote).not.toHaveBeenCalled(); expect(s.editor.state?.text).toBe("unsaved");
  // 同じノートの中の移動（見出しなど）は聞かない
  await confirmLeaveInlineEdit(s.client, path);
  expect(vi.mocked(s.client.ui.confirm)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(s.client.ui.confirm).mock.calls[0]![1]).toEqual({ confirmLabels: { ok: "保存", cancel: "戻る" } });
  vi.mocked(s.client.ui.confirm).mockResolvedValue(true);
  vi.mocked(saveNote).mockResolvedValue({ status: "saved", sha: "a".repeat(40), merged: false }); s.remote("unsaved");
  await confirmLeaveInlineEdit(s.client, "other.md");
  expect(saveNote).toHaveBeenCalledOnce(); expect(s.editor.dirty).toBe(false);
});

test("a save that ends in a conflict also keeps the user on the note", async () => {
  const s = setup(); await s.editor.begin(path, { auto: true }); s.edit("ours");
  vi.mocked(saveNote).mockResolvedValue({ status: "conflict", base: { text: "theirs", sha: "b".repeat(40) }, text: "<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs" });
  await expect(confirmLeaveInlineEdit(s.client, "other.md")).rejects.toThrow(navigationCancelled);
  expect(isInlineEditing(s.client)).toBe(true);
});

test("leaving a note preserves its draft and storage failure blocks leaving", async () => {
  const s = setup(); await s.editor.begin(path); s.edit("unsaved");
  leaveInlineEdit(s.client, "other.md");
  expect(isInlineEditing(s.client)).toBe(false);
  expect(listDrafts({ repo, path })[0]?.draft.text).toBe("unsaved");
  await s.editor.begin(path);
  vi.stubGlobal("localStorage", { setItem() { throw new Error("full"); } });
  expect(() => leaveInlineEdit(s.client, "other.md")).toThrow("preserve");
  expect(isInlineEditing(s.client)).toBe(true);
});

test("save freezes typing, uses the original blob SHA and keeps editing on the saved text", async () => {
  const s = setup(); await s.editor.begin(path); s.edit("saved text");
  const pending = deferred<any>(); vi.mocked(saveNote).mockReturnValue(pending.promise);
  const saving = s.editor.save(); expect(s.view.state.readOnly).toBe(true);
  expect(saveNote).toHaveBeenCalledWith("https://app.example/api/gh", repo, path,
    { text: "# Original\n\nBody", sha: await gitBlobSha(new TextEncoder().encode("# Original\n\nBody")) }, "saved text");
  s.remote("saved text"); pending.resolve({ status: "saved", sha: "a".repeat(40), merged: false }); await saving;
  expect(s.editor.state).toBeDefined(); expect(s.view.state.readOnly).toBe(false); expect(s.editor.dirty).toBe(false);
  expect(s.editor.state?.base).toEqual({ text: "saved text", sha: await gitBlobSha(new TextEncoder().encode("saved text")) });
  expect(s.view.state.doc.toString()).toBe("saved text"); expect(listDrafts({ repo, path })).toEqual([]);
  expect(s.client.contentManager.refreshPageMeta).toHaveBeenCalledWith(path);
});

test("conflicts stay in the live editor and retain the updated base for resolution", async () => {
  const s = setup(); await s.editor.begin(path); s.edit("ours");
  const base = { text: "theirs", sha: "b".repeat(40) };
  vi.mocked(saveNote).mockResolvedValue({ status: "conflict", base, text: "<<<<<<< ours\nours\n=======\ntheirs\n>>>>>>> theirs" });
  await s.editor.save(); expect(s.editor.state?.base).toEqual(base);
  expect(s.view.state.readOnly).toBe(false); expect(s.view.state.doc.toString()).toContain("<<<<<<<");
  expect(listDrafts({ repo, path })[0]?.draft.base).toEqual(base);
});

test("late save results never overwrite a different note, including the final refresh read", async () => {
  const s = setup(); await s.editor.begin(path); s.edit("ours");
  vi.mocked(saveNote).mockResolvedValue({ status: "saved", sha: "a".repeat(40), merged: false });
  const refreshed = deferred<any>();
  s.readFile.mockReturnValueOnce(refreshed.promise);
  const saving = s.editor.save();
  await vi.waitFor(() => expect(s.readFile).toHaveBeenCalledTimes(2));
  leaveInlineEdit(s.client, "other.md"); s.switchPath("other.md", "other note");
  refreshed.resolve({ data: new TextEncoder().encode("ours"), meta: { lastModified: 2000 } }); await saving;
  expect(s.view.state.doc.toString()).toBe("other note");
});

test("a pending edit open is cancelled by navigation", async () => {
  const s = setup(); const pending = deferred<any>(); s.readFile.mockReturnValueOnce(pending.promise);
  const opening = s.editor.begin(path);
  leaveInlineEdit(s.client, "other.md"); s.switchPath("other.md", "other note");
  pending.resolve({ data: new TextEncoder().encode("old note"), meta: { lastModified: 1000 } });
  expect(await opening).toBe(false); expect(s.view.state.doc.toString()).toBe("other note");
});

test("reload cannot overwrite an active inline draft and undo never falls through to file moves", async () => {
  const s = setup(); await s.editor.begin(path); s.edit("local draft");
  await ContentManager.prototype.reloadPageContent.call({ client: s.client } as any);
  await ContentManager.prototype.loadPage.call({ client: s.client } as any, { path: path as any });
  expect(s.client.space.readPage).not.toHaveBeenCalled();
  const bindings = s.view.state.facet(keymap).flat();
  // Escape は編集を終わらせない
  expect(bindings.find((binding) => binding.key === "Escape")!.run!(s.view)).toBe(false);
  expect(s.editor.state?.text).toBe("local draft");
  expect(bindings.find((binding) => binding.key === "Mod-z")!.run!(s.view)).toBe(true);
});

test("a change made elsewhere replaces an untouched note, but never an edited one", async () => {
  const s = setup(); await s.editor.begin(path, { auto: true });
  s.remote("# Original\n\nBody\n\nAdded by an AI");
  await ContentManager.prototype.reloadPageContent.call({ client: s.client } as any);
  await vi.waitFor(() => expect(s.view.state.doc.toString()).toBe("# Original\n\nBody\n\nAdded by an AI"));
  expect(s.editor.dirty).toBe(false); expect(s.editor.state?.base.text).toBe("# Original\n\nBody\n\nAdded by an AI");
  s.edit("my typing");
  s.remote("changed again elsewhere");
  await s.editor.onExternalChange();
  expect(s.view.state.doc.toString()).toBe("my typing"); expect(s.editor.state?.stale).toBe(true);
  vi.advanceTimersByTime(500);
  expect(listDrafts({ repo, path })[0]?.draft.text).toBe("my typing");
  // 保存は、編集を始めたときの版を添えて送る（GitHub 側の変更はサーバーが断り、まとめ直す）
  vi.mocked(saveNote).mockResolvedValue({ status: "saved", sha: "a".repeat(40), merged: true }); s.remote("merged result");
  await s.editor.save();
  expect(vi.mocked(saveNote).mock.calls[0]![3].text).toBe("# Original\n\nBody\n\nAdded by an AI");
  expect(s.view.state.doc.toString()).toBe("merged result"); expect(s.editor.state?.stale).toBe(false);
});

test("Cancel after GitHub changed the note shows the latest text", async () => {
  const s = setup(); await s.editor.begin(path, { auto: true }); s.edit("mine");
  s.remote("newer on GitHub"); await s.editor.onExternalChange();
  s.editor.revert();
  await vi.waitFor(() => expect(s.view.state.doc.toString()).toBe("newer on GitHub"));
  expect(s.editor.dirty).toBe(false);
});

test("controls appear only while there are unsaved changes", async () => {
  const s = setup(); await s.editor.begin(path, { auto: true });
  expect(render(h(VaultWebNoteEditor, { client: s.client }))).toBe("");
  s.edit("edited");
  const html = render(h(VaultWebNoteEditor, { client: s.client }));
  expect(html).toContain('class="vw-inline-editor-controls"');
  expect(html).toContain('data-rootlore-action="save"');
  expect(html).toContain('data-rootlore-action="cancel"');
  expect(html).not.toContain('data-rootlore-action="close"');
  expect(html).not.toContain("textarea"); expect(html).not.toContain('role="dialog"');
});

test("leaving while a save is running waits for it instead of dropping the move", async () => {
  const s = setup(); await s.editor.begin(path, { auto: true }); s.edit("typed");
  const pending = deferred<any>(); vi.mocked(saveNote).mockReturnValue(pending.promise);
  const saving = s.editor.save();
  const leaving = confirmLeaveInlineEdit(s.client, "other.md");
  expect(s.editor.save()).toBe(saving);
  s.remote("typed"); pending.resolve({ status: "saved", sha: "a".repeat(40), merged: false });
  await leaving; await saving;
  expect(saveNote).toHaveBeenCalledOnce(); expect(s.client.ui.confirm).not.toHaveBeenCalled();
});

test("an automatic open tells the user when the note is not UTF-8", async () => {
  const s = setup(); s.readFile.mockResolvedValueOnce({ data: new Uint8Array([0xff, 0xfe, 0x00]), meta: { lastModified: 1000 } } as any);
  expect(await s.editor.begin(path, { auto: true })).toBe(false);
  expect(s.client.ui.flashNotification).toHaveBeenCalledOnce();
});

test("a move waiting on the confirmation is dropped when another move started meanwhile", async () => {
  const s = setup(); await s.editor.begin(path, { auto: true }); s.edit("typed");
  const asking = deferred<boolean>(); vi.mocked(s.client.ui.confirm).mockReturnValue(asking.promise);
  vi.mocked(saveNote).mockResolvedValue({ status: "saved", sha: "a".repeat(40), merged: false }); s.remote("typed");
  const self = { client: s.client, loadEpoch: 1 };
  const moving = (ContentManager.prototype as any).leaveCurrentPage.call(self, "other.md");
  self.loadEpoch++;
  asking.resolve(true);
  await expect(moving).rejects.toThrow(navigationCancelled);
  expect(isInlineEditing(s.client)).toBe(true);
});

test("Cancel and an incoming change reset undo, so Ctrl+Z cannot bring back discarded or older text", async () => {
  const s = setup(); await s.editor.begin(path, { auto: true }); s.edit("typed then cancelled");
  s.editor.revert();
  const { undo } = await import("@codemirror/commands");
  undo(s.view);
  expect(s.view.state.doc.toString()).toBe("# Original\n\nBody"); expect(s.editor.dirty).toBe(false);
});

test("two leave questions at once share one confirmation", async () => {
  const s = setup(); await s.editor.begin(path, { auto: true }); s.edit("typed");
  const asking = deferred<boolean>(); vi.mocked(s.client.ui.confirm).mockReturnValue(asking.promise);
  const first = s.editor.settle(); const second = s.editor.settle();
  expect(second).toBe(first); expect(s.client.ui.confirm).toHaveBeenCalledOnce();
  asking.resolve(false); expect(await first).toBe(false);
});

test("a request to edit made while the automatic start is still running focuses the editor when it is ready", async () => {
  const s = setup(); const pending = deferred<any>(); s.readFile.mockReturnValueOnce(pending.promise);
  const auto = s.editor.begin(path, { auto: true });
  expect(await s.editor.begin(path)).toBe(false);
  expect(s.client.focus).not.toHaveBeenCalled();
  pending.resolve({ data: new TextEncoder().encode("# Original\n\nBody"), meta: { lastModified: 1000 } });
  expect(await auto).toBe(true); expect(s.client.focus).toHaveBeenCalledOnce();
});

test("moving to another page with unsaved changes is held back by loadPage itself, and the text stays", async () => {
  const s = setup(); await s.editor.begin(path, { auto: true }); s.edit("typed");
  vi.mocked(s.client.ui.confirm).mockResolvedValue(false);
  const self = { client: s.client, loadEpoch: 0, missingPageShown: undefined, leaveCurrentPage: (ContentManager.prototype as any).leaveCurrentPage };
  await expect(ContentManager.prototype.loadPage.call(self as any, { path: "other.md" as any })).rejects.toThrow(navigationCancelled);
  expect(isInlineEditing(s.client)).toBe(true); expect(s.view.state.doc.toString()).toBe("typed");
  expect(s.client.space.readPage).not.toHaveBeenCalled();
});
