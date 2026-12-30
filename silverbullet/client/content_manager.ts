import { isolateHistory } from "@codemirror/commands";
import type { ChangeSet, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { confirmLeaveInlineEdit, isInlineEditing, leaveInlineEdit, navigationCancelled, noteChangedElsewhere } from "./vault_web_inline_edit.ts";
import { startEditingOpenNote } from "./vault_web_edit.ts";
import { notFoundError } from "@silverbulletmd/silverbullet/constants";
import { throttle } from "@silverbulletmd/silverbullet/lib/async";
import {
  encodePageURI,
  getNameFromPath,
  getOffsetFromHeader,
  getOffsetFromLineColumn,
  isMarkdownPath,
  type Path,
  type Ref,
} from "@silverbulletmd/silverbullet/lib/ref";
import type {
  PageCreatingContent,
  PageCreatingEvent,
} from "@silverbulletmd/silverbullet/type/event";
import type {
  DocumentMeta,
  PageMeta,
} from "@silverbulletmd/silverbullet/type/index";
import type { Client } from "./client.ts";
import { diffAndPrepareChanges } from "./codemirror/cm_util.ts";
import {
  type ConflictHunk,
  findConflictHunks,
} from "./codemirror/conflict_markers.ts";
import {
  buildMarkdownLanguageExtension,
  createEditorState,
  createInactiveEditorState,
  type EditorMode,
  externalUpdate,
  forceParseVisibleRegion,
} from "./codemirror/editor_state.ts";
import { externalSource } from "./codemirror/external_presence.ts";
import { luaDirectivePageName } from "./vault_web_trust.ts";
import { renderFolderPage } from "./vault_web_folder.ts";
import {
  vaultWebPageFor,
  vaultWebPageText,
} from "./components/vault_web_dialogs.tsx";
import { ConfirmedMissingError } from "./vault_web_missing_note.ts";
import { canSkipHomeCheck } from "./vault_web_home.ts";
import { reportUnconfirmedNote } from "./vault_web_error_reports.ts";
import { RETRY_DELAYS_MS } from "./vault_web_boot.ts";
import { signInToOpenTitle } from "./components/vault_web_sign_in_view.tsx";
import { notFoundTitle } from "./components/vault_web_unconfirmed_view.tsx";
import { isDesktopApp } from "./components/vault_web_feedback_view.tsx";
import { syncNative } from "./vault_web_obsidian_sync.ts";
import { openArrivalInApp } from "./vault_web_open_in_app.ts";
import {
  type ActiveDocumentEditor,
  IFrameDocumentEditor,
} from "./document_editor.ts";
import {
  type DocumentEditorResolution,
  resolveDocumentEditor,
} from "./document_editor_resolver.ts";
import { computeExternalChanges } from "./external_merge.ts";
import { parsePageMetaLastModified } from "./lib/page_meta.ts";
import { parseMarkdown } from "./markdown_parser/parser.ts";
import { browserMediaCapabilities, type MediaCapabilities } from "./media.ts";
import { MediaDocumentViewer } from "./media_document_viewer.ts";
// vault-web: .base（Obsidian の Bases）を表で開く
import { BaseDocumentViewer } from "./vault_web_base_viewer.tsx";
import type { LocationState } from "./navigator.ts";
import { fsEndpoint } from "./spaces/constants.ts";
import { PermissionDeniedError } from "./spaces/http_space_primitives.ts";
import { t } from "./vault_web_i18n.ts";
import {
  TextDocumentEditor,
  TextDocumentOpenError,
} from "./text_document_editor.ts";

const frontMatterRegex = /^---\n(([^\n]|\n)*?)---\n/;

/** The conflict hunk the selection head sits in, if any. */
function selectionHunk(state: {
  doc: Text;
  selection: { main: { head: number } };
}): ConflictHunk | undefined {
  const head = state.selection.main.head;
  return findConflictHunks(state.doc).find(
    (h) => head >= h.from && head <= h.to,
  );
}

/** vault-web: デスクトップ版で、同期フォルダに GitHub へまだ送っていない変更があり、同期が動いているか */
async function localNotesWaitingToUpload(): Promise<boolean> {
  if (!isDesktopApp()) return false;
  try {
    const overview = await syncNative.overview();
    return overview.daemon === "running" && (overview.status?.pending ?? 0) > 0;
  } catch {
    return false;
  }
}

const autoSaveInterval = 1000;
/** vault-web: 「見つかりません」から全体の同期を頼む間隔の下限 */
const missingPageSyncIntervalMs = 10_000;
/**
 * vault-web: 開き始めてから、確かめ直しをあきらめるまでの上限。/.fs の1回の読み取りの上限（http_space_primitives.ts）と、
 * 起動が遅いときの案内（scripts/boot_screen.mjs）と同じ30秒。Service Worker が設定を待つ15秒（proxy_router.ts）の2回分にあたる
 */
const confirmLimitMs = 30_000;
/**
 * vault-web: GitHub の一覧に無かったノートを開いたとき、「存在しません」と言う前に同期を待つ時間。
 * 端末の一覧や GitHub の応答が少し古いことがあり、足したばかりのノートがここで見つかる
 */
const syncWaitMs = 10_000;
/** vault-web: デスクトップ版の同期フォルダに、まだ GitHub へ送っていない変更があるあいだ待つ上限 */
const localSyncWaitMs = 30_000;
/** vault-web: 上の待ちを延ばしているあいだ、確かめ直す間隔 */
const syncPollMs = 3_000;
/** vault-web: 「存在しません」を出したまま、ノートができたかを確かめる間隔。最初は短く、だんだん延ばして上限に止める */
const missingWatchFirstMs = 10_000;
const missingWatchMaxMs = 30_000;
/** vault-web: 「再読み込み」を押したあと、確かめ中の表示を最低限出し続ける時間 */
const retryShownMs = 600;
/** vault-web: Service Worker の全体の同期が終わった知らせ（client.ts が service-worker: を付けて流す） */
const spaceSyncCompleteEvent = "service-worker:space-sync-complete";

/**
 * Manages content lifecycle: loading, saving, reloading, and editor mode switching
 * for both markdown pages and non-markdown documents.
 */
export class ContentManager {
  documentEditor: ActiveDocumentEditor | null = null;
  private documentEditorResolution?: DocumentEditorResolution;
  hostEditorMode: EditorMode | null = { kind: "page", pageName: "" };
  private inactiveDocumentReadOnly = false;
  saveTimeout?: ReturnType<typeof setTimeout>;
  private scrollRestoreCleanup?: () => void;
  // Last content known to be on disk (base for 3-way external merges)
  private lastKnownDiskText = "";
  // lastModified backing lastKnownDiskText, used to reject an apply whose
  // fetched content is older than what's already applied (out-of-order
  // resolution of overlapping reloads for the same page)
  private lastKnownDiskModified?: number;
  // An external update computeExternalChanges withheld because it collided
  // with unsaved local edits. The base above deliberately stays put while
  // this is set: the buffer still descends from it, not from the withheld
  // revision.
  /** vault-web: 移動の世代。確認を出している間に別の移動が始まったかを確かめる（leaveCurrentPage） */
  private loadEpoch = 0;
  /** vault-web: ページの移動（リンク・戻る・進むなど、navigator を通るもの）が始まった。同じページの読み直しでは呼ばない */
  markNavigation(): void {
    this.loadEpoch++;
  }
  private pendingExternal?: {
    text: string;
    modified: number | undefined;
    source: string;
  };
  // Resolves once the in-flight write has updated the base above
  private pendingWrite?: Promise<void>;
  debouncedUpdateEvent = throttle(() => {
    this.client.eventHook
      .dispatchEvent("editor:updated")
      .catch((e) => console.error("Error dispatching editor:updated event", e));
  }, 1000);

  constructor(
    private client: Client,
    private mediaCapabilities: MediaCapabilities = browserMediaCapabilities,
  ) {}

  reconfigureLanguage(): void {
    if (
      this.hostEditorMode?.kind === "page" &&
      this.client.markdownLanguageCompartment
    ) {
      this.client.editorView.dispatch({
        effects: this.client.markdownLanguageCompartment.reconfigure(
          buildMarkdownLanguageExtension(this.client),
        ),
      });
    }
  }

  rebuildEditorState(): void {
    const editorView = this.client.editorView;
    const previousSelection = editorView.state.selection;
    const previousScrollTop = editorView.scrollDOM.scrollTop;
    const previousScrollLeft = editorView.scrollDOM.scrollLeft;

    let cursorWasVisible = false;
    try {
      const block = editorView.lineBlockAt(previousSelection.main.head);
      const scrollBottom =
        previousScrollTop + editorView.scrollDOM.clientHeight;
      cursorWasVisible =
        block.bottom > previousScrollTop && block.top < scrollBottom;
    } catch {
      // The view may not have layout yet during initial loading.
    }

    const text = editorView.state.sliceDoc();
    editorView.setState(
      this.hostEditorMode
        ? createEditorState(
            this.client,
            this.hostEditorMode,
            text,
            this.client.currentPageMeta()?.perm === "ro",
            previousSelection,
            // vault-web: 中身は前の state のまま。ページ名も前の state から引き継ぐ
            editorView.state.facet(luaDirectivePageName),
          )
        : createInactiveEditorState(
            this.client,
            editorView.state,
            this.inactiveDocumentReadOnly,
          ),
    );
    editorView.scrollDOM.scrollTop = previousScrollTop;
    editorView.scrollDOM.scrollLeft = previousScrollLeft;

    if (this.hostEditorMode?.kind === "page" && cursorWasVisible) {
      editorView.dispatch({
        effects: EditorView.scrollIntoView(previousSelection.main.head),
      });
    }
  }

  // Save the current page or document
  save(immediate = false): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.saveTimeout) {
        clearTimeout(this.saveTimeout);
      }
      this.saveTimeout = setTimeout(
        async () => {
          if (
            (!this.client.ui.viewState.unsavedChanges &&
              !(
                this.documentEditor instanceof TextDocumentEditor &&
                this.documentEditor.hasUnsavedChanges
              )) ||
            this.client.isReadOnlyMode()
          ) {
            return resolve();
          }

          if (this.isDocumentEditor()) {
            console.log(
              "Requesting save for document",
              this.client.currentPath(),
            );
            void this.client.dispatchAppEvent(
              "editor:documentSaving",
              this.client.currentPath(),
            );

            try {
              const editor = this.documentEditor;
              for (;;) {
                await editor.requestSave();
                if (
                  this.documentEditor !== editor ||
                  !(editor instanceof TextDocumentEditor) ||
                  !editor.hasUnsavedChanges ||
                  this.client.editorView.state.readOnly ||
                  this.client.isReadOnlyMode()
                ) {
                  return resolve();
                }
              }
            } catch (error) {
              return reject(error);
            }
          } else {
            if (this.client.editorView.composing) {
              this.saveTimeout = setTimeout(
                this.save.bind(this),
                autoSaveInterval,
              );
              return resolve();
            }

            // Captured before the await below: clearTimeout can't cancel a
            // callback that already suspended, so without pinning these a
            // save resuming after a navigation would write this buffer under
            // the *next* page's name.
            const path = this.client.currentPath();
            const pageName = getNameFromPath(path);

            const divergentBase = this.settlePendingExternal();
            if (divergentBase !== undefined) {
              await this.client
                .declareDivergentBase(path, divergentBase)
                .catch((e) =>
                  console.error("Could not declare divergent base", e),
                );
              if (this.client.currentPath() !== path) {
                console.log("Page changed while saving, dropping write", path);
                return resolve();
              }
            }

            console.log("Saving page", path);
            void this.client.dispatchAppEvent("editor:pageSaving", pageName);
            const text = this.client.editorView.state.sliceDoc(0);
            const writePromise = this.client.space.writePage(pageName, text);
            // Separate from the promise save() returns: waiters need the base
            // updated, not the events and meta fetch that follow it.
            const baseUpdated = writePromise.then(
              (meta) =>
                this.adoptOwnWriteAsBase(
                  text,
                  parsePageMetaLastModified(meta.lastModified),
                ),
              () => {}, // errors are reported by the .catch() below
            );
            this.pendingWrite = baseUpdated;
            void baseUpdated.then(() => {
              if (this.pendingWrite === baseUpdated) {
                this.pendingWrite = undefined;
              }
            });
            writePromise
              .then(async (meta) => {
                this.client.ui.viewDispatch({ type: "page-saved" });
                await this.client.dispatchAppEvent(
                  "editor:pageSaved",
                  this.client.currentName(),
                  meta,
                );

                resolve();

                const enrichedMeta =
                  await this.client.objectIndex.getObjectByRef(
                    this.client.currentName(),
                    "page",
                    this.client.currentName(),
                  );
                if (enrichedMeta) {
                  this.client.ui.viewDispatch({
                    type: "update-current-page-meta",
                    meta: enrichedMeta,
                  });

                  if (!this.client.editorView.composing) {
                    // Trigger editor re-render to update Lua widgets
                    // with the new metadata
                    this.client.editorView.dispatch({});
                  }
                }
              })
              .catch((e) => {
                if (e instanceof PermissionDeniedError) {
                  this.client.ui.flashNotification(
                    "You have read-only access to this space",
                    "error",
                  );
                  reject(e);
                  return;
                }
                this.client.ui.flashNotification(
                  "Could not save page, retrying again in 10 seconds",
                  "error",
                );
                this.saveTimeout = setTimeout(this.save.bind(this), 10000);
                reject(e);
              });
          }
        },
        immediate ? 0 : autoSaveInterval,
      );
    });
  }

  /**
   * Saves the current buffer without clobbering an edit made to the page on
   * disk since it was loaded or last saved: that edit is first pulled in
   * through the same three-way merge as any other external change, so an
   * unmodified buffer simply adopts it and local edits are merged (or, when
   * they collide, saved against the shared base for the sync engine to
   * reconcile).
   */
  async saveOverDiskChanges(): Promise<void> {
    if (!this.isDocumentEditor() && isMarkdownPath(this.client.currentPath())) {
      // A debounced save firing during the read below would write the stale
      // buffer over the very edit being pulled in; save(true) reschedules it.
      clearTimeout(this.saveTimeout);
      try {
        await this.reloadPageContent();
      } catch (e: any) {
        if (e.message !== notFoundError.message) {
          console.error("Could not check the page on disk before saving", e);
        }
      }
    }
    await this.save(true);
  }

  /**
   * Records the text we just wrote as the new base, unless a newer state was
   * adopted while this write was in flight: dragging the base backwards would
   * make the next merge apply that newer change a second time.
   */
  private adoptOwnWriteAsBase(text: string, modified: number | undefined) {
    if (
      modified !== undefined &&
      this.lastKnownDiskModified !== undefined &&
      modified < this.lastKnownDiskModified
    ) {
      return;
    }
    this.lastKnownDiskText = text;
    this.lastKnownDiskModified = modified;
  }

  /** vault-web: その名前のフォルダがあれば、中身の一覧（vault_web_folder.ts） */
  private async vaultWebFolderPage(pageName: string, onGitHub: string[]): Promise<string | undefined> {
    // GitHub の一覧で確かめられたときは、それを使う（足されたばかりのフォルダは、端末の一覧に無い）
    const page = renderFolderPage(pageName, onGitHub);
    if (page) return page;
    try {
      const files = await this.client.space.deduplicatedFileList();
      return renderFolderPage(pageName, files.map((f) => f.name));
    } catch (e) {
      console.warn("[vault-web] folder list", e);
      return undefined;
    }
  }

  /**
   * vault-web: 「ページが見つかりません」、確かめ直している画面（syncing）、確かめられなかった画面（unconfirmedShown）、ログインの案内（signInShown）のどれかを出したページ名。
   * 案内のときは同期を頼まない（未ログインの同期は 401 で画面をログインへ移し、案内が消える）。同期を頼むのは recheckMissingPage だけ
   */
  missingPageShown?: string;

  /** vault-web: 「見つかりません」のあとに同期を頼んだページ名。同じページで何度も頼まない */
  private missingPageSynced = new Set<string>();
  /** vault-web: 同期を待ったあと「存在しません」まで行ったページ名。開き直しても、もう一度待たない（見つかれば外す） */
  private waitSettled = new Set<string>();
  /** vault-web: 最後にその同期を頼んだ時刻。無いページを続けて開いても、全体の同期を続けて走らせない */
  private missingPageSyncedAt = 0;
  /** vault-web: 間を空けるために待たせている同期の依頼 */
  private missingPageSyncTimer?: ReturnType<typeof setTimeout>;

  /**
   * vault-web: 端末の一覧は同期のときにしか新しくならない。CLI・MCP・ほかの端末で足したばかりのフォルダは
   * 一覧に無く「見つかりません」になるので、一度だけ全体の同期を頼む。全体の同期が終わるたびに、
   * まだそのページで「見つかりません」を出していれば開き直す（頼む前から走っていた同期が先に終わることがあるので、1回で終えない）
   */
  private recheckMissingPage(pageName: string) {
    // 同期は Service Worker がする。使わない場では頼んでも何も起きない
    if (this.client.bootConfig.disableServiceWorker) return;
    if (this.missingPageSynced.has(pageName)) return;
    this.missingPageSynced.add(pageName);
    // sync.performSpaceSync は、ほかのファイルだけの同期が終わっても返るので使わない
    const synced = () => {
      // 別のページに移った、または見つかった（loadPage が始めに missingPageShown を消す）。
      // 知らせを配っている途中に外すと、次の受け手が飛ばされるので、配り終えてから外す
      if (this.missingPageShown !== pageName) {
        queueMicrotask(() =>
          this.client.eventHook.removeLocalListener(spaceSyncCompleteEvent, synced)
        );
        return;
      }
      // 同期を待っている画面なら、同期が終わったことを覚えておく（待つのをやめてよいかの判断に使う）
      const waiting = this.syncing;
      if (waiting && getNameFromPath(waiting.location.path) === pageName) waiting.synced = true;
      void this.reloadEditor();
    };
    this.client.eventHook.addLocalListener(spaceSyncCompleteEvent, synced);
    // 同期を頼むのは間を空けて。間が短ければ、残りの時間を待ってから1回だけ頼む
    // （全体の同期は頼まれたときしか走らないので、見送ると開き直す機会が来ない）
    const wait = missingPageSyncIntervalMs - (Date.now() - this.missingPageSyncedAt);
    if (wait > 0) {
      this.missingPageSyncTimer ??= setTimeout(() => {
        this.missingPageSyncTimer = undefined;
        this.requestSyncForMissingPages();
      }, wait);
      return;
    }
    this.requestSyncForMissingPages();
  }

  private requestSyncForMissingPages() {
    this.missingPageSyncedAt = Date.now();
    this.client
      .postServiceWorkerMessage({ type: "perform-space-sync" })
      .catch((e) => console.warn("[vault-web] sync for missing page", e));
  }

  /** vault-web: GitHub から作ったホームを出しているページ名。画面は vault_web_home_view.tsx が描く */
  vaultWebHomeShown?: string;
  /** vault-web: ログインの案内を出しているページ名。画面は components/vault_web_sign_in_view.tsx が描く */
  signInShown?: string;
  /** vault-web: あるかどうかを確かめられなかった画面を出しているページ名。画面は components/vault_web_unconfirmed_view.tsx が描く */
  unconfirmedShown?: string;
  /** vault-web: 確かめられず、「GitHubと同期しています…」を出したまま確かめ直しているページ。画面は同じファイルが描く */
  syncing?: { location: LocationState; startedAt: number; cause: Error; synced?: boolean; waiting?: boolean };
  /** vault-web: GitHub で確かめて「存在しません」を出しているページ名。画面は components/vault_web_unconfirmed_view.tsx の NotFoundView が描く */
  notFoundShown?: string;
  /** vault-web: 「存在しません」の画面で「再読み込み」を押して、確かめ直している最中のページ名 */
  retryingMissing?: string;
  private missingWatch?: { timer?: ReturnType<typeof setTimeout>; onVisible: () => void; warned?: boolean };

  /** vault-web: そのページを確かめ直している途中なら、その状態 */
  private syncingPage(path: string) {
    return this.syncing?.location.path === path ? this.syncing : undefined;
  }

  /** vault-web: 本文の場所の画面を描き直す */
  private repaintPageView() {
    const meta = this.client.currentPageMeta();
    if (meta) this.client.ui.viewDispatch({ type: "update-current-page-meta", meta });
  }

  /**
   * vault-web: 「存在しません」の画面の「再読み込み」。押すと確かめ中の表示にして、GitHub の最新の一覧で確かめ直す。
   * 見つかれば本文を出し、無ければ「存在しません」に戻る。確かめられなければ、確かめ直しの画面（通信の失敗）になる。連打は無視する
   */
  async retryMissingNote() {
    const path = this.client.currentPath();
    const name = getNameFromPath(path);
    if (this.retryingMissing || this.notFoundShown !== name) return;
    this.retryingMissing = name;
    this.repaintPageView();
    // 一瞬で終わっても、確かめたことが見えるように最低限の時間は出す
    const shownLongEnough = new Promise((resolve) => setTimeout(resolve, retryShownMs));
    try {
      await this.loadPage({ path }, false).catch((e) => console.warn("[vault-web] retry missing note", e));
      await shownLongEnough;
    } finally {
      this.retryingMissing = undefined;
      this.repaintPageView();
    }
  }

  private stopWatchingForMissingNote() {
    const watch = this.missingWatch;
    if (!watch) return;
    clearTimeout(watch.timer);
    globalThis.document?.removeEventListener?.("visibilitychange", watch.onVisible);
    globalThis.removeEventListener?.("online", watch.onVisible);
    this.missingWatch = undefined;
  }

  /**
   * vault-web: 「存在しません」を出したまま、ノートが GitHub にできたら操作なしで開く。同期の知らせは、画面を開いたときと
   * 更新ボタンのときにしか来ないので、この画面を出しているあいだだけ、画面が見えているときに GitHub の一覧を確かめる
   * （ETag 付きの問い合わせで、変わっていなければ 304）。間隔は 10 秒から 30 秒まで延ばす。画面が隠れているあいだと、
   * 端末が通信できないあいだは止まり、見えるようになったらすぐに確かめる
   */
  private watchForMissingNote(path: Path) {
    this.stopWatchingForMissingNote();
    const name = getNameFromPath(path);
    const doc = globalThis.document;
    let delay = missingWatchFirstMs;
    // 下書きを編集しているあいだは「存在しません」の画面を出していない（本文の編集画面を出している）ので、確かめない
    const active = () => this.notFoundShown === name && this.client.currentPath() === path && !isInlineEditing(this.client, path);
    const canCheck = () => doc?.visibilityState !== "hidden" && globalThis.navigator?.onLine !== false;
    const watch: NonNullable<ContentManager["missingWatch"]> = { onVisible: () => {} };
    const schedule = () => {
      clearTimeout(watch.timer);
      watch.timer = canCheck() ? setTimeout(check, delay) : undefined;
      delay = Math.min(Math.round(delay * 1.5), missingWatchMaxMs);
    };
    const check = async () => {
      watch.timer = undefined;
      if (!active()) return this.stopWatchingForMissingNote();
      if (!canCheck()) return;
      if (!this.retryingMissing) {
        try {
          await this.client.space.readPage(name);
          // できていた。開き直せば本文が出る
          if (active()) void this.reloadEditor();
          return;
        } catch (e) {
          // まだ無い、または確かめられなかった。次の機会に確かめる。確かめられない理由は、続けて残さないよう最初の1回だけ書く
          if (!(e instanceof ConfirmedMissingError) && !watch.warned) {
            watch.warned = true;
            console.warn("[vault-web] could not check for the missing note", e);
          }
        }
      }
      if (active()) schedule();
    };
    // 見えるようになったときと、通信が戻ったときに、すぐ確かめる。隠れた・通信が無いあいだは止める
    watch.onVisible = () => {
      if (!active()) return this.stopWatchingForMissingNote();
      clearTimeout(watch.timer);
      watch.timer = canCheck() ? setTimeout(check, 0) : undefined;
    };
    doc?.addEventListener?.("visibilitychange", watch.onVisible);
    globalThis.addEventListener?.("online", watch.onVisible);
    this.missingWatch = watch;
    schedule();
  }

  /**
   * vault-web: 「存在しません」と言う前に、まだ同期を待つか。同期が終わった、または待ち始めて syncWaitMs が過ぎたら、
   * 最後の確かめ（この読み取りが GitHub の最新の一覧で確かめた結果）を信じる。
   * デスクトップ版で同期フォルダにまだ GitHub へ送っていない変更があるときだけ、localSyncWaitMs まで延ばす
   */
  private async keepWaitingForSync(state: NonNullable<ContentManager["syncing"]>): Promise<boolean> {
    const elapsed = Date.now() - state.startedAt;
    if (elapsed < syncWaitMs && !state.synced) return true;
    if (elapsed >= localSyncWaitMs) return false;
    return await localNotesWaitingToUpload();
  }

  /** vault-web: 同期を待つ画面から、待ち時間が過ぎたら確かめ直す（同期の知らせが来ない場合の保険。延ばしているあいだは繰り返す） */
  private async waitForSync(state: NonNullable<ContentManager["syncing"]>) {
    // 同じ状態では1つだけ動かす。ループが止まったあとにこの状態へ戻ったときは、また動かす
    if (state.waiting) return;
    state.waiting = true;
    const { path } = state.location;
    const waiting = () =>
      this.syncing === state && this.client.currentPath() === path && !isInlineEditing(this.client, path);
    let next = state.startedAt + syncWaitMs;
    try {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, Math.max(next - Date.now(), 0)));
        if (!waiting()) return;
        // 見つかる・まだ待つ・「存在しません」のどれになるかは loadPage が決める。待つときは this.syncing が同じ状態のまま残る
        await this.loadPage(state.location).catch((e) => console.warn("[vault-web] wait for sync", e));
        if (!waiting()) return;
        next = Date.now() + syncPollMs;
      }
    } finally {
      state.waiting = false;
    }
  }

  /**
   * vault-web: 決まった回数（起動の設定の読み直しと同じ間隔）だけ開き直す。全部失敗するか上限の時間を過ぎたら、
   * 確かめられなかった画面にする。途中で開けた、または別のページへ移ったら、何もしない
   */
  private async confirmAgain(state: NonNullable<ContentManager["syncing"]>) {
    const { path } = state.location;
    const waiting = () => this.syncing === state && this.client.currentPath() === path;
    const giveUp = () => {
      if (!waiting()) return;
      this.syncing = undefined;
      this.unconfirmedShown = getNameFromPath(path);
      reportUnconfirmedNote(state.cause);
      // 描き直す
      const meta = this.client.currentPageMeta();
      if (meta) this.client.ui.viewDispatch({ type: "update-current-page-meta", meta });
    };
    const timer = setTimeout(giveUp, state.startedAt + confirmLimitMs - Date.now());
    for (const delay of RETRY_DELAYS_MS) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      if (!waiting()) break;
      await this.loadPage(state.location).catch((e) => console.warn("[vault-web] confirm again", e));
    }
    clearTimeout(timer);
    giveUp();
  }

  /** vault-web: 中身の一覧を出しているフォルダの名前（上部のバーの「パスをコピー」が フォルダ/ を写す。vault_web_copy_path.ts） */
  vaultWebFolderShown?: string;

  async reloadEditor() {
    if (!this.client.systemReady) return;

    console.log("Reloading editor");
    clearTimeout(this.saveTimeout);

    try {
      if (isMarkdownPath(this.client.currentPath())) {
        const path = this.client.currentPath();
        // vault-web: まだ本文を出していないページは、URL の見出しなどの位置も合わせて開く
        const syncing = this.syncingPage(path);
        await this.loadPage(syncing?.location ?? { path }, !!syncing);
      } else {
        await this.loadDocumentEditor({ path: this.client.currentPath() });
      }
    } catch {
      console.log(this.client.currentPath());
      console.error("There was an error during reload");
    }
  }

  /**
   * Cleanly leave the current page/document before navigating to a new one:
   * unwatches the file, saves pending changes, and waits for index processing.
   * Returns { previousPath, loadingDifferentPath }.
   */
  private async leaveCurrentPage(newPath: string) {
    // vault-web: ノートを開けばいつも編集中。未保存の変更があれば「変更が失われます」を出し、「戻る」なら移動をやめる
    const epoch = this.loadEpoch;
    const leaving = confirmLeaveInlineEdit(this.client, newPath);
    if (leaving) {
      await leaving;
      // 確認を出している間に、ほかのページ（戻るボタンなど）へ移っていたら、この移動は取りやめる
      if (this.loadEpoch !== epoch) throw new Error(navigationCancelled);
    }
    leaveInlineEdit(this.client, newPath);
    const previousPath = this.client.ui.viewState.current?.path;
    const loadingDifferentPath = previousPath ? previousPath !== newPath : true;

    if (previousPath) {
      await this.save(true);
      // Wait briefly for saved-page indexing so widgets see fresh data. Skip
      // initial indexing and cap the wait to keep navigation responsive.
      if (await this.client.objectIndex.hasFullIndexCompleted()) {
        await Promise.race([
          this.client.objectIndex.awaitIndexQueueDrain(),
          new Promise<void>((resolve) => setTimeout(resolve, 2000)),
        ]);
      }
    }

    if (loadingDifferentPath) {
      // Drop session prewarmed widget results: iframe widgets key prewarms
      // by bodyText alone, so without this the next page would reuse the
      // previous page's query results.
      this.client.widgetCache.clearPrewarm();
    }

    return { previousPath, loadingDifferentPath };
  }

  async loadDocumentEditor(locationState: LocationState) {
    const path = locationState.path;
    if (isMarkdownPath(path)) throw Error("This is a markdown path");
    this.stopWatchingForMissingNote();
    this.notFoundShown = undefined;
    // vault-web: 「見つかりません」のページから離れた（loadPage と同じ）
    this.missingPageShown = undefined;

    const { previousPath, loadingDifferentPath } =
      await this.leaveCurrentPage(path);

    let meta = await this.client.space.getDocumentMeta(path, "cheap");
    const resolution = resolveDocumentEditor(
      meta,
      this.client.clientSystem.documentEditorHook.documentEditors,
      this.mediaCapabilities,
    );
    if (resolution.kind === "external") {
      this.openDocumentExternally(path, resolution.reason);
    }
    let data: Uint8Array | undefined;
    if (resolution.needsBytes) {
      const doc = await this.client.space.readDocument(path);
      data = doc.data;
      meta = doc.meta;
    }
    leaveInlineEdit(this.client, path);
    const active = this.documentEditorResolution;
    const sameImplementation =
      active?.kind === resolution.kind &&
      (resolution.kind !== "media" ||
        (active.kind === "media" &&
          active.mediaType === resolution.mediaType)) &&
      (resolution.kind !== "plug" ||
        (active.kind === "plug" &&
          active.name === resolution.name &&
          active.callback === resolution.callback));
    try {
      if (this.documentEditor && sameImplementation) {
        await this.documentEditor.openFile(data, meta, locationState.details);
        if (resolution.kind !== "text") {
          const readOnly = meta.perm === "ro";
          if (this.inactiveDocumentReadOnly !== readOnly) {
            this.inactiveDocumentReadOnly = readOnly;
            this.client.rebuildEditorState();
          }
        }
      } else {
        await this.switchToDocumentEditor(
          resolution,
          data,
          meta,
          locationState.details,
        );
      }
    } catch (error) {
      if (error instanceof TextDocumentOpenError) {
        this.openDocumentExternally(path, error.reason);
      }
      throw error;
    }
    this.documentEditorResolution = resolution;

    if (previousPath) this.client.space.unwatchFile(previousPath);
    this.client.space.watchFile(path);

    this.client.ui.viewDispatch({
      type: "document-editor-loaded",
      meta,
      path: path,
    });

    this.client.eventHook
      .dispatchEvent(
        loadingDifferentPath
          ? "editor:documentLoaded"
          : "editor:documentReloaded",
        path,
        previousPath,
      )
      .catch(console.error);
  }

  private openDocumentExternally(
    path: Path,
    reason: Extract<DocumentEditorResolution, { kind: "external" }>["reason"],
  ): never {
    const message =
      reason === "too-large"
        ? "This document exceeds the 5 MiB text limit. Opening externally."
        : reason === "unsupported-media"
          ? "This media type cannot be viewed here. Opening externally."
          : "This document cannot be edited as UTF-8 text. Opening externally.";
    this.client.ui.flashNotification(message);
    this.client.openUrl(
      `${document.baseURI.replace(/\/*$/, "") + fsEndpoint}/${encodePageURI(path)}`,
    );
    throw new Error("Opened externally");
  }

  async loadPage(
    locationState: LocationState,
    navigateWithinPage: boolean = true,
  ) {
    const path = locationState.path;
    if (isInlineEditing(this.client, path)) {
      // vault-web: 開いているノートの中の見出しなどへの移動は、編集中のまま位置だけ動かす
      if (locationState.details) {
        try { this.navigateWithinPage(locationState); } catch {}
      }
      return;
    }
    if (!isMarkdownPath(path)) throw Error("This is not a markdown path");
    const startedAt = Date.now();
    const previousSyncing = this.syncing;
    // vault-web: 「見つかりません」のページから離れる。前のページを離れる処理を待つあいだに同期が終わっても、前のページを開き直さない
    if (this.missingPageShown !== getNameFromPath(path)) this.missingPageShown = undefined;

    const { previousPath, loadingDifferentPath } =
      await this.leaveCurrentPage(path);
    this.stopWatchingForMissingNote();
    const pageName = getNameFromPath(path);
    // vault-web: 開き直し（reloadEditor）の答えを待つあいだに別のページへ移っていたら、そのページを上書きしない
    const movedOn = () => !loadingDifferentPath && this.client.currentPath() !== path;
    // vault-web: 本文の代わりに出す画面。答えが決まってから入れ替える。同じページを開き直しているあいだは、出ている画面を残す
    const shown: Pick<
      ContentManager,
      "missingPageShown" | "vaultWebHomeShown" | "vaultWebFolderShown" | "signInShown" | "unconfirmedShown" | "syncing" | "notFoundShown"
    > = {};

    // vault-web: 「存在しません」と言う前に同期を待っている最中のページ（確かめ直しの失敗で待っているものは含めない）
    const sameSyncing = previousSyncing?.location.path === path ? previousSyncing : undefined;
    const waitState = sameSyncing?.cause instanceof ConfirmedMissingError ? sameSyncing : undefined;
    let doc;
    let markerIndex = -1;
    // vault-web: 中身をファイルから読んだか。ページがなく、ここで作った中身（仮想ページの一覧など）なら false
    let textFromFile = true;
    let folderPage: string | undefined;
    try {
      // vault-web: ホームを開くたびに GitHub の一覧を確かめに行かない。端末にホームのノートが無いと分かっていれば、
      // 無いものとして、アプリのホームを出す（確かめる通信の分だけ表示が遅れるため）
      if (
        (globalThis as any).vaultWebHome &&
        canSkipHomeCheck(
          pageName,
          getNameFromPath(this.client.getIndexRef().path),
          this.client.fullSyncCompleted && this.client.clientSystem.knownFilesLoaded,
          (name) => this.client.clientSystem.allKnownFiles.has(name + ".md"),
        )
      ) {
        throw new ConfirmedMissingError();
      }
      doc = await this.client.space.readPage(pageName);
      this.waitSettled.delete(pageName);
    } catch (e: any) {
      if (movedOn()) return;
      // vault-web: 無いと言えるのは、GitHub の最新の一覧で確かめたときだけ。
      // 確かめられなくても、ホームや設定などのアプリのページは開けるので、下へ進む。
      // ノートを出したまま読み直しに失敗したときは、出ている中身を残す
      const confirmed = e instanceof ConfirmedMissingError;
      if (
        this.client.bootConfig.readOnly
          ? !confirmed && !loadingDifferentPath && this.client.currentPageMeta()?.lastModified
          : e.message !== notFoundError.message
      ) {
        throw e;
      }
      textFromFile = false;

      console.log(`Page doesn't exist, creating new page: ${pageName}`);

      // Mock up the page. We won't yet safe it, because the user may not even
      // want to create that page
      doc = {
        text: "",
        meta: {
          ref: pageName,
          tags: ["page"],
          name: pageName,
          lastModified: "",
          created: "",
          perm: "rw",
        } as PageMeta,
      };

      const results = (await this.client.dispatchAppEvent(
        "editor:pageCreating",
        {
          name: pageName,
        } as PageCreatingEvent,
      )) as PageCreatingContent[];

      const vaultWebHome = (globalThis as any).vaultWebHome as
        | (() => Promise<string>)
        | undefined;
      const vaultWebPage = vaultWebPageFor(path);
      const isHome = () =>
        pageName === this.client.getIndexRef().path.replace(/\.md$/, "");
      if (results.length === 0 && vaultWebPage) {
        // vault-web: 設定とアカウントのページ。画面では本文の代わりに components/vault_web_dialogs.tsx が出る
        doc.text = vaultWebPageText(vaultWebPage);
        doc.meta.perm = "ro";
      } else if (
        results.length === 0 &&
        vaultWebHome &&
        isHome()
      ) {
        // vault-web: ホーム（最近の更新）。vault に同じ名前のノートがあれば、そちらを開く
        doc.text = `# ${t("ホーム", "Home")}\n\n${await vaultWebHome()}`;
        doc.meta.perm = "ro";
        shown.vaultWebHomeShown = pageName;
      } else if (results.length === 1) {
        doc.text = results[0].text;
        doc.meta.perm = results[0].perm;
        const cursorMarker = "|^|";
        const idx = doc.text.indexOf(cursorMarker);
        if (idx !== -1) {
          markerIndex = idx;
          doc.text =
            doc.text.slice(0, idx) + doc.text.slice(idx + cursorMarker.length);
        }
      } else if (
        results.length === 0 &&
        this.client.bootConfig.readOnly &&
        (folderPage = await this.vaultWebFolderPage(pageName, confirmed ? e.folderFiles : []))
      ) {
        // vault-web: フォルダを開いたときは、中身の一覧（vault_web_folder.ts）
        doc.text = folderPage;
        doc.meta.perm = "ro";
        shown.vaultWebFolderShown = pageName;
      } else if (
        results.length === 0 &&
        this.client.bootConfig.readOnly &&
        this.client.bootConfig.connected === false &&
        !isHome() &&
        // デスクトップ版のログインはアプリの中の画面で、終わるとホームへ移る。戻れないので、これまでどおり
        !isDesktopApp()
      ) {
        // vault-web: ログインしていない（セッションが切れた）ときは、見本のノートとアプリのページしか無い。
        // 「見つかりません」ではなく、ログインすれば開けることを出す（画面は components/vault_web_sign_in_view.tsx）。
        // 同期しても見つからないので頼まない。起動直後の開き直し（client.ts）のため missingPageShown は付ける。
        // ホームは起動直後にまだ作れていないだけなので除く（下の「見つかりません」のあと開き直す）
        doc.text = `# ${signInToOpenTitle()}\n`;
        doc.meta.perm = "ro";
        shown.missingPageShown = pageName;
        shown.signInShown = pageName;
        // ブラウザでログインしていなくても、アプリでは開けることがある
        openArrivalInApp();
      } else if (results.length === 0 && this.client.bootConfig.readOnly && !confirmed) {
        // vault-web: 通信の失敗や、Service Worker の準備が間に合わないなどで、確かめられなかった
        const syncing = this.syncingPage(path);
        // 同期を待っていた（無いと確かめられていた）ページの確かめが失敗したら、確かめ直しの待ちに切り替える。待ち始めの時刻は引き継ぐ
        const wasWaitingForSync = syncing?.cause instanceof ConfirmedMissingError;
        if (!loadingDifferentPath && ((syncing && !wasWaitingForSync) || this.unconfirmedShown === pageName)) {
          // 確かめ直しも失敗した。出ている画面のまま
          if (syncing) syncing.cause = e;
          return;
        }
        doc.meta.perm = "ro";
        shown.missingPageShown = pageName;
        if (globalThis.navigator?.onLine === false || Date.now() - startedAt >= confirmLimitMs) {
          shown.unconfirmedShown = pageName;
          reportUnconfirmedNote(e);
        } else {
          shown.syncing = { location: locationState, startedAt: wasWaitingForSync ? syncing!.startedAt : startedAt, cause: e };
        }
        this.recheckMissingPage(pageName);
      } else if (
        results.length === 0 &&
        this.client.bootConfig.readOnly &&
        !isHome() &&
        !this.client.bootConfig.disableServiceWorker &&
        // 一度同期を頼んだページは、開き直しても待たない（待つ間に走る同期が無い。GitHub への確かめは毎回している）。
        // 確かめ直しの失敗から戻ってきたとき（sameSyncing）は、待ち始めた時刻を引き継ぐ
        (waitState ? await this.keepWaitingForSync(waitState) : !this.waitSettled.has(pageName) || !!sameSyncing)
      ) {
        // vault-web: GitHub の一覧には無かった。同期が終わるまでは「存在しません」と言わず「同期中」を出す。
        // 同期で見つかれば recheckMissingPage が開き直し、操作なしで本文を出す
        doc.meta.perm = "ro";
        shown.missingPageShown = pageName;
        shown.syncing = waitState ?? { location: locationState, startedAt: sameSyncing?.startedAt ?? startedAt, cause: e };
        this.recheckMissingPage(pageName);
      } else if (results.length === 0 && this.client.bootConfig.readOnly) {
        // vault-web: 同期のあとも無かった。日本語にする。起動直後はホームなどの virtual page がまだ定義されていないので、
        // スクリプトを読み終えたら開き直す（client.ts の maybeDispatchWidgetsReady）
        // 本文は見出しだけ。説明と「再読み込み」は components/vault_web_unconfirmed_view.tsx の NotFoundView が出す
        doc.text = `# ${notFoundTitle()}\n`;
        doc.meta.perm = "ro";
        shown.missingPageShown = pageName;
        shown.notFoundShown = pageName;
        this.waitSettled.add(pageName);
        this.recheckMissingPage(pageName);
      } else if (results.length > 1) {
        console.error(
          "Multiple responses for editor:pageCreating event, this is not supported",
        );
      }
    }

    if (movedOn()) return;
    this.missingPageShown = shown.missingPageShown;
    this.vaultWebHomeShown = shown.vaultWebHomeShown;
    this.vaultWebFolderShown = shown.vaultWebFolderShown;
    this.signInShown = shown.signInShown;
    this.unconfirmedShown = shown.unconfirmedShown;
    this.syncing = shown.syncing;
    this.notFoundShown = shown.notFoundShown;
    // 「存在しません」を出しているあいだだけ、ノートができたかを軽く確かめ続ける
    if (shown.notFoundShown) this.watchForMissingNote(path);
    if (shown.syncing) {
      if (shown.syncing.cause instanceof ConfirmedMissingError) {
        // すでに動いていれば waitForSync が何もしない（待つ処理が止まった状態へ戻ったときは、また動かす）
        void this.waitForSync(shown.syncing);
      } else if (shown.syncing !== previousSyncing) {
        void this.confirmAgain(shown.syncing);
      }
    }

    if (isInlineEditing(this.client, path)) return;
    leaveInlineEdit(this.client, path);
    this.switchToPageEditor();
    this.hostEditorMode = { kind: "page", pageName };

    // Record last-opened time best-effort and non-blocking: this is a write
    // to the shared index store, and awaiting it would stall navigation
    // behind an in-progress reindex for no user-visible benefit.
    void this.client.pageMetaAugmenter
      .setAugmentation(pageName, { lastOpened: Date.now() })
      .catch((e) =>
        console.warn("Could not record lastOpened for", pageName, e),
      );

    this.client.ui.viewDispatch({
      type: "page-loaded",
      meta: doc.meta,
      path: path,
    });

    await this.refreshCurrentPageMeta(pageName, doc.meta);

    // vault-web: ファイルから読んでいない中身は、前の state に差分で当てずに作り直す（ページ名を "" にするため）
    if (loadingDifferentPath || doc.meta.perm === "ro" || !textFromFile) {
      // Fresh state, nothing to diff against yet: doc.text *is* the new base.
      this.pendingExternal = undefined;
      this.lastKnownDiskText = doc.text;
      this.lastKnownDiskModified = parsePageMetaLastModified(
        doc.meta.lastModified,
      );
      const editorState = createEditorState(
        this.client,
        this.hostEditorMode,
        doc.text,
        doc.meta.perm === "ro",
        undefined,
        // vault-web: doc.text を読んだページの名前。hostEditorMode は、後から始まった移動で変わっていることがある。
        // ファイルから読んでいない中身（仮想ページなど）には名前を付けない。中で ${...} を描かせない
        textFromFile ? pageName : "",
      );
      this.client.editorView.setState(editorState);
      performance.mark("sb:page-content");
    } else {
      // Same-page reload: applyExternalPatches diffs against the base from
      // the *previous* load (this.lastKnownDiskText, untouched above) and
      // updates it to doc.text itself.
      this.applyExternalPatches(
        doc.text,
        parsePageMetaLastModified(doc.meta.lastModified),
      );
    }

    if (previousPath) this.client.space.unwatchFile(previousPath);
    this.client.space.watchFile(path);

    if (navigateWithinPage) {
      try {
        this.navigateWithinPage(locationState);
      } catch {}
    }

    forceParseVisibleRegion(this.client.editorView, locationState.scrollTop);
    // Note: these events are dispatched asynchronously deliberately (not waiting for results)
    this.client.eventHook
      .dispatchEvent(
        loadingDifferentPath ? "editor:pageLoaded" : "editor:pageReloaded",
        pageName,
        previousPath ? getNameFromPath(previousPath) : undefined,
      )
      .catch(console.error);

    // If a cursor marker was found for a newly-created page, place the
    // cursor there now (after navigateWithinPage so it doesn't get
    // overwritten by default positioning).
    if (markerIndex !== -1) {
      try {
        const pos = Math.max(
          0,
          Math.min(markerIndex, this.client.editorView.state.doc.length),
        );
        this.client.editorView.dispatch({
          selection: { anchor: pos },
          effects: [EditorView.scrollIntoView(pos, { y: "center" })],
        });
        this.client.editorView.focus();
      } catch (e) {
        console.error("Failed to set cursor at cursor marker:", e);
      }
    }

    // vault-web: ノートを開いたら、そのまま打てる状態にする（鉛筆ボタンで切り替えない）
    if (!movedOn()) void startEditingOpenNote(this.client, path).catch(console.error);
  }

  isDocumentEditor(): this is { documentEditor: ActiveDocumentEditor } & this {
    return this.documentEditor !== null;
  }

  switchToPageEditor() {
    this.hostEditorMode = { kind: "page", pageName: this.client.currentName() };
    this.inactiveDocumentReadOnly = false;
    if (!this.documentEditor) return;

    void Promise.resolve(this.documentEditor.destroy()).catch(console.error);
    this.documentEditor = null;
    this.documentEditorResolution = undefined;

    document.getElementById("sb-editor")!.classList.remove("hide-cm");
  }

  async switchToDocumentEditor(
    resolution: Extract<
      DocumentEditorResolution,
      { kind: "text" | "plug" | "media" | "base" }
    >,
    data: Uint8Array | undefined,
    meta: DocumentMeta,
    details: Ref["details"],
  ) {
    const parent = document.getElementById("sb-editor")!;
    const nextEditor =
      resolution.kind === "text"
        ? new TextDocumentEditor(parent, this.client)
        : resolution.kind === "base"
          ? new BaseDocumentViewer(parent, this.client)
          : resolution.kind === "media"
          ? new MediaDocumentViewer(parent, this.client, this.mediaCapabilities)
          : new IFrameDocumentEditor(parent, this.client, (path, content) => {
              this.client.space
                .writeDocument(path, content)
                .then(async (meta) => {
                  this.client.ui.viewDispatch({
                    type: "document-editor-saved",
                  });

                  await this.client.dispatchAppEvent(
                    "editor:documentSaved",
                    path,
                    meta,
                  );
                })
                .catch(() => {
                  this.client.ui.flashNotification(
                    "Could not save document, retrying again in 10 seconds",
                    "error",
                  );
                  this.saveTimeout = setTimeout(this.save.bind(this), 10000);
                });
            });

    if (
      nextEditor instanceof IFrameDocumentEditor &&
      resolution.kind === "plug"
    ) {
      await nextEditor.init(resolution);
    }
    if (nextEditor instanceof TextDocumentEditor) {
      const install = await nextEditor.prepareFile(data, meta, details);
      await this.documentEditor?.destroy();
      install();
    } else if (
      nextEditor instanceof MediaDocumentViewer ||
      nextEditor instanceof BaseDocumentViewer
    ) {
      await this.documentEditor?.destroy();
      await nextEditor.openFile(data, meta, details);
    } else {
      await nextEditor.openFile(data, meta, details);
      if (this.documentEditor) {
        void Promise.resolve(this.documentEditor.destroy()).catch(
          console.error,
        );
      }
    }
    this.documentEditor = nextEditor;
    if (resolution.kind !== "text") {
      parent.classList.add("hide-cm");
      this.hostEditorMode = null;
      this.inactiveDocumentReadOnly = meta.perm === "ro";
      this.client.rebuildEditorState();
      this.client.editorView.contentDOM.blur();
    }
  }

  setEditorText(newText: string, shouldIsolateHistory = false) {
    const currentText = this.client.editorView.state.sliceDoc();
    const allChanges = diffAndPrepareChanges(currentText, newText);
    this.client.editorView.dispatch({
      changes: allChanges,
      annotations: shouldIsolateHistory ? isolateHistory.of("full") : undefined,
    });
  }

  // Applies an external (storage-side) content change as a minimal,
  // cursor-preserving transaction: a 3-way merge against the last known
  // on-disk text so unsaved local edits survive. The transaction is marked
  // externalUpdate (skips the save-on-change handler) and isolated in undo
  // history, so a single undo reverts exactly this external change.
  // Returns whether a change was actually dispatched, so callers can skip
  // follow-up work (meta refresh, notifications) for a dropped/no-op apply.
  private applyExternalPatches(
    newText: string,
    modified: number | undefined,
    source = "external",
  ): boolean {
    // A withheld update is newer than the base, so it -- not the base -- is
    // the high-water mark while one is outstanding.
    const seenModified =
      this.pendingExternal?.modified ?? this.lastKnownDiskModified;
    if (
      modified !== undefined &&
      seenModified !== undefined &&
      modified < seenModified
    ) {
      // Two reloads for this page were in flight and this older one resolved
      // last (e.g. a direct reloadEditor racing an SSE-triggered
      // reloadPageContent). Applying it would revert already-applied,
      // newer content.
      console.log(
        "Dropping stale external patch, older than already-applied content",
        { source, modified, seenModified },
      );
      return false;
    }
    const currentText = this.client.editorView.state.sliceDoc();
    const { changes, deferred } = computeExternalChanges(
      this.lastKnownDiskText,
      newText,
      currentText,
      { canDefer: this.client.canDeferExternalUpdate() },
    );
    if (deferred) {
      this.pendingExternal = { text: newText, modified, source };
      return false;
    }
    this.pendingExternal = undefined;
    this.lastKnownDiskText = newText;
    this.lastKnownDiskModified = modified;
    if (changes.empty) {
      return false;
    }
    this.dispatchExternal(changes, source);
    return true;
  }

  private dispatchExternal(changes: ChangeSet, source: string) {
    const view = this.client.editorView;
    const hadCursorInHunk = selectionHunk(view.state);
    view.dispatch({
      changes,
      annotations: [
        isolateHistory.of("full"),
        externalUpdate.of(true),
        externalSource.of(source),
      ],
    });
    if (!hadCursorInHunk) {
      const hunk = selectionHunk(view.state);
      if (hunk) {
        // The widget-vs-source check treats both hunk bounds as inclusive,
        // so the cursor must land strictly past the hunk (or before it when
        // the hunk runs to the end of the document).
        const docLen = view.state.doc.length;
        const anchor =
          hunk.to + 1 <= docLen ? hunk.to + 1 : Math.max(hunk.from - 1, 0);
        view.dispatch({
          selection: { anchor },
          scrollIntoView: true,
        });
      }
    }
  }

  /**
   * Re-attempts an external update withheld earlier, right before the buffer
   * is written. The retry is what resolves the common case: by save time the
   * local edit has often moved off the contested line, and the update then
   * merges in cleanly instead of costing a round trip through the server.
   *
   * Returns the revision the buffer still descends from when the collision
   * persists, for SyncEngine.declareDivergentBase to reconcile the write
   * against.
   */
  private settlePendingExternal(): string | undefined {
    const pending = this.pendingExternal;
    if (!pending) {
      return undefined;
    }
    // Cleared either way: after the write the base moves to what was written,
    // which leaves this text with no common ancestor to be merged against.
    this.pendingExternal = undefined;
    const base = this.lastKnownDiskText;
    const { changes, deferred } = computeExternalChanges(
      base,
      pending.text,
      this.client.editorView.state.sliceDoc(),
      { canDefer: this.client.canDeferExternalUpdate() },
    );
    if (deferred) {
      return base;
    }
    this.lastKnownDiskText = pending.text;
    this.lastKnownDiskModified = pending.modified;
    if (!changes.empty) {
      this.dispatchExternal(changes, pending.source);
    }
    return undefined;
  }

  async reloadPageContent(source = "external"): Promise<void> {
    const path = this.client.currentPath();
    if (isInlineEditing(this.client, path)) {
      // vault-web: 編集中の本文は上書きしない。手を付けていなければ最新に入れ替え、編集中なら保存のときにまとめる
      noteChangedElsewhere(this.client, path);
      return;
    }
    if (!isMarkdownPath(path)) {
      return this.reloadEditor();
    }
    const doc = await this.client.space.readPage(getNameFromPath(path));
    if (this.pendingWrite) {
      await this.pendingWrite;
    }
    // The user may have navigated to a different page while this fetch was
    // in flight. Applying now would diff/merge page-A content against
    // whatever page is currently open -- bail out rather than corrupt it.
    if (this.client.currentPath() !== path) {
      return;
    }
    if (isInlineEditing(this.client, path)) return;
    const pageName = getNameFromPath(path);
    const applied = this.applyExternalPatches(
      doc.text,
      parsePageMetaLastModified(doc.meta.lastModified),
      source,
    );
    if (!applied) {
      return;
    }

    await this.refreshCurrentPageMeta(pageName, doc.meta);

    // Note: dispatched asynchronously deliberately (not waiting for
    // results), matching the full-reload path in loadPage.
    this.client.eventHook
      .dispatchEvent("editor:pageReloaded", pageName, pageName)
      .catch(console.error);
  }

  /** vault-web: 編集中のまま保存した直後に、ノートの更新日時などを読み直す */
  async refreshPageMeta(path: Path): Promise<void> {
    const pageName = getNameFromPath(path);
    const doc = await this.client.space.readPage(pageName);
    if (this.client.currentPath() !== path) return;
    await this.refreshCurrentPageMeta(pageName, doc.meta);
  }

  private async refreshCurrentPageMeta(
    pageName: string,
    fallbackMeta: PageMeta,
  ): Promise<void> {
    if (!(await this.client.objectIndex.hasFullIndexCompleted())) {
      return;
    }
    try {
      const enrichedMeta =
        (await this.client.objectIndex.getObjectByRef(
          pageName,
          "page",
          pageName,
        )) ?? fallbackMeta;

      const body = document.body;
      body.removeAttribute("class");

      if (enrichedMeta.pageDecoration?.cssClasses) {
        body.className = enrichedMeta.pageDecoration.cssClasses
          .join(" ")
          .replaceAll(/[^a-zA-Z0-9-_ ]/g, "");
      }

      this.client.ui.viewDispatch({
        type: "update-current-page-meta",
        meta: enrichedMeta,
      });

      // Trigger editor re-render to update Lua widgets with the new metadata
      this.client.editorView.dispatch({});
    } catch (e: any) {
      console.log(
        `There was an error trying to fetch enriched metadata: ${e.message}`,
      );
    }
  }

  private navigateWithinPage(pageState: LocationState) {
    if (!isMarkdownPath(pageState.path)) return;

    // We can't use getOffsetFromRef here, because it is asyncronous.
    let pos: number | undefined;

    if (pageState.details?.type === "header") {
      const pageText = this.client.editorView.state.sliceDoc();

      pos = getOffsetFromHeader(
        parseMarkdown(pageText),
        pageState.details.header,
      );

      if (pos === -1) {
        this.client.ui.flashNotification(
          `Could not find header "${pageState.details.header}"`,
          "error",
        );

        pos = undefined;
      }
    } else if (pageState.details?.type === "position") {
      pos = Math.max(
        0,
        Math.min(
          pageState.details.pos,
          this.client.editorView.state.doc.length,
        ),
      );
    } else if (pageState.details?.type === "linecolumn") {
      const pageText = this.client.editorView.state.sliceDoc();

      pos = getOffsetFromLineColumn(
        pageText,
        pageState.details.line,
        pageState.details.column,
      );
    }

    if (pos !== undefined) {
      this.client.editorView.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, {
          y: "start",
          yMargin: 5,
        }),
      });

      return;
    }

    let adjustedPosition = false;

    // A remembered scrollTop of 0 must still be applied: setState() keeps the
    // previous page's scroll offset, and the selection restore below skips
    // the scroll-to-top fallback.
    if (pageState.scrollTop !== undefined) {
      if (pageState.scrollTop > 0) {
        this.restoreScrollPosition(pageState.scrollTop);
      } else {
        this.scrollRestoreCleanup?.();
        this.client.editorView.scrollDOM.scrollTop = 0;
      }
      adjustedPosition = true;
    }

    if (pageState.selection?.anchor) {
      this.client.editorView.dispatch({
        selection: pageState.selection,
      });
      adjustedPosition = true;
    }

    if (!adjustedPosition && this.scrollRestoreCleanup) {
      this.scrollRestoreCleanup();
      this.scrollRestoreCleanup = undefined;
    }
    if (!adjustedPosition) {
      const pageText = this.client.editorView.state.sliceDoc();

      let initialCursorPos = 0;
      const match = frontMatterRegex.exec(pageText);
      if (match) {
        initialCursorPos = match[0].length;
      }
      this.client.editorView.scrollDOM.scrollTop = 0;
      this.client.editorView.dispatch({
        selection: { anchor: initialCursorPos },
        scrollIntoView: true,
      });
    }
  }

  /**
   * Restores scroll position after page navigation, accounting for async widget
   * rendering that may change the page layout. Uses a MutationObserver to
   * re-apply the scroll position whenever the DOM changes (e.g. widgets finish
   * rendering), with a timeout to stop after the layout has stabilized.
   */
  private restoreScrollPosition(scrollTop: number) {
    if (this.scrollRestoreCleanup) {
      this.scrollRestoreCleanup();
    }

    const scrollDOM = this.client.editorView.scrollDOM;
    let settled = false;

    const applyScroll = () => {
      if (settled) return;
      // Skip no-op writes so the observer below doesn't fight CodeMirror's
      // own scroll-anchoring on widget-unrelated mutations.
      if (scrollDOM.scrollTop !== scrollTop) {
        scrollDOM.scrollTop = scrollTop;
      }
    };

    // Hide the editor until CodeMirror has done its first measure pass: a
    // sync set after setState gets clamped to 0 because scrollHeight isn't
    // established yet, and without hiding the browser paints once at 0.
    scrollDOM.style.visibility = "hidden";
    applyScroll();
    requestAnimationFrame(() => {
      applyScroll();
      scrollDOM.style.visibility = "";
    });

    const observer = new MutationObserver(() => {
      applyScroll();
    });

    observer.observe(scrollDOM, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["style", "class"],
    });

    const onUserScroll = () => {
      cleanup();
    };
    // Delay attaching the scroll listener so our own scroll assignments don't
    // trigger it
    const scrollListenerTimer = setTimeout(() => {
      scrollDOM.addEventListener("scroll", onUserScroll, { once: true });
    }, 100);

    const timeout = setTimeout(() => {
      cleanup();
    }, 2000);

    const cleanup = () => {
      if (settled) return;
      settled = true;
      scrollDOM.style.visibility = "";
      observer.disconnect();
      clearTimeout(timeout);
      clearTimeout(scrollListenerTimer);
      scrollDOM.removeEventListener("scroll", onUserScroll);
      if (this.scrollRestoreCleanup === cleanup) {
        this.scrollRestoreCleanup = undefined;
      }
    };

    this.scrollRestoreCleanup = cleanup;
  }
}
