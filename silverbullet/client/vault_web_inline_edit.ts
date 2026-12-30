import { Annotation, Compartment, EditorState, Prec, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { acceptCompletion, closeCompletion } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab, undo, redo } from "@codemirror/commands";
import { sync } from "@silverbulletmd/silverbullet/syscalls";
import { notFoundError } from "@silverbulletmd/silverbullet/constants";
import type { Client } from "./client.ts";
import type { Path } from "@silverbulletmd/silverbullet/lib/ref";
import { customEnterCommand } from "./codemirror/markdown_enter.ts";
import { diffAndPrepareChanges } from "./codemirror/cm_util.ts";
import { inlineEditingPresentation } from "./codemirror/util.ts";
import { decodeNote, gitBlobSha, listDrafts, writeDraft, clearDraft, newDraftId, saveNote, SaveError, type Base } from "./vault_web_save.ts";
import { t } from "./vault_web_i18n.ts";

export const inlineEditTransaction = Annotation.define<boolean>();
/** stale: 編集中に GitHub 側でも同じノートが変わった（保存のときに自動でまとめる） */
export type InlineEdit = { path: string; base: Base; text: string; draftId: string; saving: boolean; conflict: boolean; stale: boolean };
/** 未保存の変更があって、移動をやめた（確認で「戻る」を選んだ、または保存できなかった）ときのエラーの文言。画面には出さない */
export const navigationCancelled = "Navigation cancelled";
const editors = new WeakMap<Client, InlineNoteEditor>();
const normalize = (text: string) => text.replace(/\r\n?/g, "\n");

export function inlineEditor(client: Client): InlineNoteEditor {
  let editor = editors.get(client);
  if (!editor) { editor = new InlineNoteEditor(client); editors.set(client, editor); }
  return editor;
}
export function isInlineEditing(client: Client, path?: string): boolean {
  const state = editors.get(client)?.state;
  return !!state && (path === undefined || state.path === path);
}
/** 保存していない変更があるか。ノートを開けばいつも編集中なので、「編集中か」ではなくこちらで判断する */
export function hasUnsavedEdit(client: Client, path?: string): boolean {
  const editor = editors.get(client);
  return !!editor?.state && editor.dirty && (path === undefined || editor.state.path === path);
}
/** 別のページへ移る前に呼ぶ。未保存の変更があれば「変更が失われます」を出し、保存できなければ移動をやめる（navigationCancelled を投げる） */
export function confirmLeaveInlineEdit(client: Client, newPath: string): Promise<void> | undefined {
  const editor = editors.get(client);
  // 変更がなければ待たずに進む（移動の流れに余計な待ちを足さない）
  if (!editor?.state || editor.state.path === newPath || !editor.dirty) return undefined;
  return editor.settle().then((ok) => { if (!ok) throw new Error(navigationCancelled); });
}
/** 開いているノートが、外（AI・ほかの端末）で変わったと分かったとき */
export function noteChangedElsewhere(client: Client, path: string): void {
  const editor = editors.get(client);
  if (editor?.state?.path === path) void editor.onExternalChange();
}
export function captureInlineChange(client: Client, text: string): boolean {
  return editors.get(client)?.change(text) ?? false;
}
export function leaveInlineEdit(client: Client, path: string): void {
  editors.get(client)?.leave(path);
}
/** 「この版に戻す」で GitHub 上の本文が入れ替わったあと、開いているノートの本文と同期を最新にする（未保存の変更は破棄する） */
export async function refreshAfterRestore(client: Client, path: string): Promise<void> {
  const editor = editors.get(client);
  if (editor?.state?.path === path) return editor.reloadAfterRestore();
  await sync.performSpaceSync();
  await client.contentManager.refreshPageMeta(path as Path);
  client.reloadEditor();
}
export function inlineEditExtensions(client: Client, fallback: Extension[]): Extension {
  if (!client.bootConfig.githubRepo) return fallback;
  const editor = inlineEditor(client);
  editor.fallback = fallback;
  return editor.compartment.of(editor.extensions());
}

export class InlineNoteEditor {
  state?: InlineEdit;
  readonly compartment = new Compartment();
  fallback: Extension[] = [];
  private listeners = new Set<() => void>();
  private draftTimer?: ReturnType<typeof setTimeout>;
  private opening = 0;
  private pending = false;
  private settling?: Promise<boolean>;
  private wantFocus = false;
  private inflight?: Promise<void>;

  constructor(private client: Client) {}
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; }
  private emit() { for (const listener of this.listeners) listener(); }
  get dirty(): boolean { return !!this.state && this.state.text !== normalize(this.state.base.text); }

  extensions(): Extension[] {
    if (!this.state) return this.fallback;
    return [
      EditorState.readOnly.of(this.state.saving), EditorView.editable.of(!this.state.saving),
      inlineEditingPresentation.of(true),
      EditorView.editorAttributes.of({ "data-vw-inline-editing": "true" }),
      Prec.highest(keymap.of([
        { key: "Mod-s", run: () => { void this.save(); return true; } },
        { key: "Escape", run: (view) => closeCompletion(view) },
        { key: "Mod-z", run: (view) => { if (!this.state?.saving) undo(view); return true; } },
        { key: "Mod-Shift-z", run: (view) => { if (!this.state?.saving) redo(view); return true; } },
        { key: "Ctrl-y", mac: "Cmd-Shift-z", run: (view) => { if (!this.state?.saving) redo(view); return true; } },
        { key: "Enter", run: (view) => acceptCompletion(view) || customEnterCommand(view) }, ...historyKeymap, ...defaultKeymap, indentWithTab,
      ])),
    ];
  }
  private reconfigure() {
    const view = this.client.editorView;
    if (this.compartment.get(view.state) !== undefined) {
      view.dispatch({ effects: this.compartment.reconfigure(this.extensions()) });
    }
  }
  private replace(text: string) {
    const view = this.client.editorView;
    text = normalize(text);
    if (view.state.doc.toString() === text) return;
    view.dispatch({ changes: diffAndPrepareChanges(view.state.doc.toString(), text),
      annotations: inlineEditTransaction.of(true), effects: view.scrollSnapshot() });
    // 取り消し履歴は作り直す。残すと、⌘Z で入れ替える前の本文（キャンセルした内容や、外で変わる前の本文）が戻り、そのまま保存して上書きしてしまう
    if (this.client.undoHistoryCompartment) view.dispatch({ effects: this.client.undoHistoryCompartment.reconfigure(history()) });
  }

  /** auto: ノートを開いたときに自動で始める（入力欄に移らず、読み込み中の判定も画面側に任せる。失敗したときは理由を知らせる） */
  async begin(path: string, { auto = false }: { auto?: boolean } = {}): Promise<boolean> {
    const repo = this.client.bootConfig.githubRepo;
    // 自動で始めている最中に、人が頼んだ（新規作成の直後など）ときは、始まりしだい入力欄に移す
    if (this.pending && !auto && this.client.currentPath() === path) this.wantFocus = true;
    if (!repo || this.pending || (!auto && this.client.ui.viewState?.isLoading) || !path.endsWith(".md") || path.startsWith("Library/Std/")) return false;
    if (this.state) { if (!auto) this.client.focus(); return this.state.path === path; }
    const opening = ++this.opening;
    this.pending = true;
    try {
      const scope = { repo, path };
      const drafts = listDrafts(scope);
      let base: Base;
      try {
        const { data } = await this.client.space.spacePrimitives.readFile(path);
        const text = decodeNote(data);
        if (text === undefined) throw new Error("not-utf8");
        base = { text, sha: await gitBlobSha(data) };
      } catch (e) {
        if (!drafts.length) throw e;
        base = drafts[0]!.draft.base;
      }
      if (opening !== this.opening || this.client.currentPath() !== path) return false;
      const draft = drafts.find(({ draft }) => normalize(draft.text) !== normalize(base.text));
      this.state = { path, base: draft?.draft.base ?? base, text: normalize(draft?.draft.text ?? base.text), draftId: newDraftId(), saving: false, conflict: false, stale: false };
      if (draft && this.persist()) clearDraft(scope, draft.id);
      this.replace(this.state.text);
      this.reconfigure();
      if (this.client.undoHistoryCompartment) this.client.editorView.dispatch({ effects: this.client.undoHistoryCompartment.reconfigure(history()) });
      this.emit();
      if (!auto || this.wantFocus) this.client.focus();
      this.wantFocus = false;
      if (draft) this.client.ui.flashNotification(t("下書きから編集を再開しました。", "Resumed your draft."));
      return true;
    } catch (e) {
      // 想定内（UTF-8 でないノート）は、画面の通知だけにして、エラー収集に送らない
      const notUtf8 = e instanceof Error && e.message === "not-utf8";
      if (!notUtf8) this.client.reportError(e, "begin inline editing");
      // 鉛筆ボタンは無いので、読むだけのままになったときは理由を知らせる
      this.client.ui.flashNotification(notUtf8
        ? t("このノートは UTF-8 ではないため、ここでは編集できません。", "This note isn't UTF-8, so it can't be edited here.")
        : auto
        ? t("このノートを編集できる状態にできませんでした。再読み込みしてください。", "Couldn't make this note editable. Reload the page.")
        : t("このノートを編集できませんでした。", "Couldn't edit this note."), "error");
      return false;
    } finally { if (opening === this.opening) this.pending = false; }
  }

  change(text: string): boolean {
    const state = this.state;
    if (!state || this.client.currentPath() !== state.path) return false;
    state.text = text;
    clearTimeout(this.draftTimer);
    this.draftTimer = setTimeout(() => this.persist(), 400);
    this.emit();
    return true;
  }
  persist(): boolean {
    const state = this.state;
    const repo = this.client.bootConfig.githubRepo;
    if (!state || !repo) return true;
    const scope = { repo, path: state.path };
    if (!this.dirty) { clearDraft(scope, state.draftId); return true; }
    const saved = writeDraft(scope, state.draftId, { text: state.text, base: state.base, savedAt: Date.now() });
    if (!saved) this.client.ui.flashNotification(t("下書きを保存できません。ノートを保存してから移動してください。", "Couldn't keep a draft. Save the note before leaving."), "error");
    return saved;
  }
  leave(path: string): void {
    if (this.state?.path === path) return;
    if (!this.persist()) throw new Error("Couldn't preserve the inline draft");
    ++this.opening; this.pending = false;
    this.end();
  }
  /**
   * 未保存の変更を残したまま別の場所へ移る前の確認。「保存」で保存して続ける、「戻る」で編集に残る。
   * 続けてよければ true（変更がない、または保存できた）
   */
  /** 同じ確認を2枚出さない（移動と再読み込みが重なっても、1つの答えを共有する） */
  settle(): Promise<boolean> {
    this.settling ??= this.runSettle().finally(() => { this.settling = undefined; });
    return this.settling;
  }
  private async runSettle(): Promise<boolean> {
    const state = this.state;
    // 保存の途中なら、終わるのを待ってから判断する（保存が通れば、そのまま移れる）
    if (state?.saving && this.inflight) await this.inflight;
    if (!state || this.state !== state || !this.dirty) return true;
    if (state.saving) return false;
    const save = await this.client.ui.confirm(
      t("変更が失われます。保存しますか？", "Your changes will be lost. Save them?"),
      { confirmLabels: { ok: t("保存", "Save"), cancel: t("戻る", "Back") } },
    );
    if (!save || this.state !== state) return false;
    await this.save();
    return this.state !== state || !this.dirty;
  }
  /** 取り消す: 開いた（最後に保存した）ときの本文に戻す。編集は続けられる */
  revert(): void {
    const state = this.state;
    const repo = this.client.bootConfig.githubRepo;
    if (!state || !repo || state.saving) return;
    clearTimeout(this.draftTimer);
    clearDraft({ repo, path: state.path }, state.draftId);
    state.text = normalize(state.base.text);
    state.conflict = false;
    this.replace(state.base.text);
    this.emit();
    // 編集の途中で GitHub 側が変わっていたら、取り消したあとは最新の本文を出す
    if (state.stale) { state.stale = false; void this.onExternalChange(); }
  }
  /** 過去の版に戻した直後。編集中の本文は（未保存の変更も）捨て、GitHub の今の本文を基準にして入れ替える */
  async reloadAfterRestore(): Promise<void> {
    const state = this.state;
    const repo = this.client.bootConfig.githubRepo;
    if (!state || !repo || state.saving) return;
    clearTimeout(this.draftTimer);
    await sync.performSpaceSync();
    if (this.state !== state || this.client.currentPath() !== state.path) return;
    const { data } = await this.client.space.spacePrimitives.readFile(state.path);
    const text = decodeNote(data);
    if (text === undefined) return;
    state.base = { text, sha: await gitBlobSha(data) };
    state.text = normalize(text);
    state.conflict = false;
    state.stale = false;
    clearDraft({ repo, path: state.path }, state.draftId);
    this.replace(text);
    await this.client.contentManager.refreshPageMeta(state.path);
    this.emit();
  }
  /** GitHub 側で同じノートが変わった。手を付けていなければ最新に入れ替え、編集中なら保存のときにまとめる（上書きしない） */
  async onExternalChange(): Promise<void> {
    const state = this.state;
    if (!state || state.saving) return;
    try {
      const { data } = await this.client.space.spacePrimitives.readFile(state.path);
      if (this.state !== state || state.saving || this.client.currentPath() !== state.path) return;
      const sha = await gitBlobSha(data);
      if (this.state !== state || state.saving || sha === state.base.sha) return;
      const text = decodeNote(data);
      if (text === undefined) return;
      if (this.dirty) {
        if (!state.stale) { state.stale = true; this.emit(); }
        return;
      }
      state.base = { text, sha };
      state.text = normalize(text);
      this.replace(text);
      this.persist();
      this.emit();
    } catch (e) {
      // 外で消されたノートは想定内。ほかは報告する
      if (!(e instanceof Error && e.message === notFoundError.message)) this.client.reportError(e, "refresh inline note");
    }
  }
  private end() {
    clearTimeout(this.draftTimer);
    if (!this.state) return;
    this.state = undefined;
    this.reconfigure();
    this.emit();
  }

  /** 保存の途中で押されたら、同じ保存の終わりを待つ（二重に送らない） */
  save(): Promise<void> {
    this.inflight ??= this.runSave().finally(() => { this.inflight = undefined; });
    return this.inflight;
  }
  private async runSave(): Promise<void> {
    const state = this.state;
    const repo = this.client.bootConfig.githubRepo;
    if (!state || !repo || state.saving || !this.dirty) return;
    clearTimeout(this.draftTimer);
    this.persist();
    state.saving = true; this.reconfigure(); this.emit();
    const sentText = state.text;
    let committed = false;
    try {
      const result = await saveNote(`${document.baseURI.replace(/\/*$/, "")}/api/gh`, repo, state.path, state.base, sentText);
      committed = result.status === "saved";
      if (state.text !== sentText) { this.persist(); throw new Error("Note changed while saving"); }
      // 送った本文がそのまま確定した。あとの同期や読み直しが失敗しても「未保存」に戻らないよう、先に基準を進める
      if (result.status === "saved" && !result.merged) state.base = { text: sentText, sha: result.sha };
      if (result.status === "conflict") {
        state.base = result.base; state.text = result.text; state.conflict = true;
        writeDraft({ repo, path: state.path }, state.draftId, { text: state.text, base: state.base, savedAt: Date.now() });
        if (this.state === state) this.replace(state.text);
        this.client.ui.flashNotification(t("最新版と衝突しました。本文の競合箇所を直して保存してください。", "Conflicting changes found. Resolve the markers in the note and save."), "error");
        return;
      }
      clearDraft({ repo, path: state.path }, state.draftId);
      // 同期の差し込みは編集中のまま止め、保存後の本文だけを受け取る。
      await sync.performSpaceSync();
      if (this.state === state && this.client.currentPath() === state.path) {
        const { data } = await this.client.space.spacePrimitives.readFile(state.path);
        if (this.state !== state || this.client.currentPath() !== state.path) return;
        if (state.text !== sentText) { this.persist(); throw new Error("Note changed while refreshing"); }
        const text = decodeNote(data);
        // 保存した本文を新しい基準にして、編集は続ける（まとめた結果が入っていれば、それを出す）
        state.base = text === undefined ? { text: sentText, sha: result.sha } : { text, sha: await gitBlobSha(data) };
        state.conflict = false;
        state.stale = false;
        if (text !== undefined) { state.text = normalize(text); this.replace(text); }
        await this.client.contentManager.refreshPageMeta(state.path);
      }
      this.client.ui.flashNotification(t("保存しました。", "Saved."));
    } catch (e) {
      this.client.reportError(e, "save inline note");
      this.client.ui.flashNotification(e instanceof SaveError && e.message === "conflict-markers"
        ? t("本文に競合の印が残っています。修正してから保存してください。", "Resolve the conflict markers before saving.")
        : e instanceof SaveError && e.message === "other-repo"
        ? t("別のタブで、開くリポジトリが切り替わりました。編集中の内容を写してから、ページを再読み込みしてください。", "Another tab opened a different repository. Copy your edits, then reload this page.")
        : committed ? t("保存しましたが、表示の更新を完了できませんでした。編集内容は残しています。", "Saved, but couldn't finish refreshing. Your edits are still here.")
        : t("保存を完了できませんでした。編集中の内容はそのまま残しています。", "Couldn't finish saving. Your edits are still here."), "error");
    } finally {
      state.saving = false;
      if (this.state === state) { this.reconfigure(); this.emit(); }
    }
  }
}
