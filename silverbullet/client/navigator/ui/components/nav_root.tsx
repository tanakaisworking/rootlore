import { inferColumns } from "../../table_model.ts";
import { TableView } from "./table_view.tsx";
import { useLoading } from "../hooks/use_loading.ts";
import { LoadingIndicator } from "./loading_indicator.tsx";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "preact/hooks";
import { ResizeHandle } from "../../../../plug-api/ui/resize_handle.tsx";
import { revealInClosest } from "../../../../plug-api/ui/scroll.ts";
import { SegmentedControl } from "../../../../plug-api/ui/segmented_control.tsx";
import {
  allFolderPaths,
  nodeObject,
} from "../../../../plug-api/ui/tree_model.ts";
import { TreeView } from "../../../../plug-api/ui/tree_view.tsx";
import { ChevronsDown, ChevronsLeft, ChevronsUp } from "preact-feather";
import { maximumDocumentSize } from "@silverbulletmd/silverbullet/constants";
import type { Client } from "../../../client.ts";
import { shouldFocusModalFilter } from "../../../lib/mobile.ts";
import { resize } from "../../navigator.ts";
import { createCommands } from "../commands.ts";
import { engineFor } from "../engine.ts";
import { SidebarActionButtons } from "../../../components/vault_web_sidebar_actions.tsx";
import { SidebarConnectCard } from "../../../components/vault_web_connect_card.tsx";
import { SidebarFooterButtons } from "../../../components/vault_web_dialogs.tsx";
import { SidebarSections } from "../../../components/vault_web_sidebar_sections.tsx";
import { useDerived } from "../hooks/use_derived.ts";
import { usePanelEvents } from "../hooks/use_panel_events.ts";
import { useSourceQuery } from "../hooks/use_source_query.ts";
import { handleKeyDown } from "../keyboard.ts";
import type { ActiveView, PanelSetters, SharedRefs } from "../panel.ts";
import { resolvePrefix } from "../prefix.ts";
import { markSlotReady, type NavActivation } from "../slots.ts";
import { CloseIcon } from "./chrome_icons.tsx";
import { ContentBody, CopyMarkdownButton } from "./content_view.tsx";
import { CreateRow } from "./create_row.tsx";
import { DockMenu } from "./dock_menu.tsx";
import {
  collectDroppedFiles,
  uploadFiles,
  uploadPathExists,
} from "../file_drop_upload.ts";
import { ListView } from "./list_view.tsx";
import { fileDragData } from "../file_drag_export.ts";
import { t } from "../../../vault_web_i18n.ts";
import { AnchoredMenu } from "../../../components/anchored_menu.tsx";
import { renderFileTime, useFileTimes } from "../../../components/vault_web_file_time.tsx";
import { type TreeMenuTarget, treeMenuItems } from "../../../vault_web_tree_menu.ts";

/**
 * The panel itself: the input state a view is browsed with, wired to the
 * pieces that act on it -- `usePanelEvents` (everything outside its own
 * keystrokes drives), `useDerived` (everything shown), `createCommands`
 * (everything done) and `handleKeyDown` (the one keyboard pipeline).
 */
export function NavRoot({
  slot,
  client,
  activation,
  mode,
}: {
  slot: string;
  client: Client;
  activation: NavActivation;
  /** The flex mode for a dock; the modal sizes to its own content. */
  mode?: number | string;
}) {
  const engine = engineFor(slot);
  const { pending, visible: loading } = useLoading(engine.loading);
  const [view, setView] = useState<ActiveView | undefined>(undefined);
  const [bootError, setBootError] = useState<string | undefined>(undefined);
  const [phrase, setPhrase] = useState("");
  const [segmentIndex, setSegmentIndex] = useState(0);
  const [dropdownValue, setDropdownValue] = useState<unknown>(undefined);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selectedPath, setSelectedPath] = useState<string | undefined>(
    undefined,
  );
  // vault-web: サイドバーのファイル一覧で右クリックした行（vault_web_tree_menu.ts）
  const [treeMenu, setTreeMenu] = useState<{ row: HTMLElement; obj: TreeMenuTarget } | undefined>(undefined);

  const inputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const createRef = useRef<HTMLDivElement>(null);
  const interaction = useRef<"typing" | "navigating">("typing");
  // Kept current every render so the handlers registered once per slot can
  // read the latest view and phrase without re-registering.
  const viewRef = useRef<ActiveView | undefined>(undefined);
  viewRef.current = view;
  const phraseRef = useRef("");
  phraseRef.current = phrase;
  const returnTo = useRef<string | undefined>(undefined);
  const segmentDirty = useRef(false);
  const dropdownDirty = useRef(false);
  const expandedDirty = useRef(false);
  const lastQueried = useRef<string | undefined>(undefined);
  const displayed = useRef<string | undefined>(undefined);
  const handledToken = useRef<number | undefined>(undefined);
  const readySignaledToken = useRef<number | undefined>(undefined);

  const refs: SharedRefs = {
    view: viewRef,
    phrase: phraseRef,
    input: inputRef,
    interaction,
    returnTo,
    segmentDirty,
    dropdownDirty,
    expandedDirty,
    lastQueried,
    displayed,
    handledToken,
    readySignaledToken,
  };
  const set: PanelSetters = {
    setView,
    setBootError,
    setPhrase,
    setSegmentIndex,
    setDropdownValue,
    setSelectedIndex,
    setSelectedPath,
    setExpanded,
  };

  const publish = useCallback(() => {
    const state = engine.activeState();
    if (state) setView({ name: state.meta.name, ...state });
  }, []);

  const { currentName, readOnly, mobile, refresh } = usePanelEvents({
    slot,
    client,
    engine,
    activation,
    refs,
    set,
    publish,
  });

  const content = view?.meta.hasContent ? (view.content ?? "") : undefined;

  const [paintedContent, setPaintedContent] = useState<string | undefined>(
    undefined,
  );
  useLayoutEffect(() => {
    const token = handledToken.current;
    if (
      token === undefined ||
      token === readySignaledToken.current ||
      (view === undefined && bootError === undefined && !loading)
    ) {
      return;
    }
    // Only when there is something to render: an empty content view draws
    // nothing and would otherwise never be revealed at all.
    if (
      !loading &&
      content !== undefined &&
      content.trim() !== "" &&
      paintedContent !== content
    ) {
      return;
    }
    readySignaledToken.current = token;
    markSlotReady(slot, token);
  }, [view, bootError, paintedContent, loading]);

  const tableColumns = useMemo(
    () =>
      view?.meta.mode === "table"
        ? (view.meta.columns ?? inferColumns(view.rows))
        : [],
    [view?.meta, view?.rows],
  );
  const derived = useDerived({
    allowReadOnlyMove: !!client.bootConfig.githubRepo && view?.name === "std.spaceTree",
    engine,
    view,
    bootError,
    phrase,
    segmentIndex,
    dropdownValue,
    selectedIndex,
    selectedPath,
    expanded,
    readOnly,
  });

  // A phrase edit, a segment switch or a dropdown pick is a deliberate change
  // of what's on screen, so the list goes back to the top -- unlike a
  // refresh, which must leave scroll alone.
  useEffect(() => {
    bodyRef.current?.scrollTo({ top: 0 });
  }, [phrase, segmentIndex, dropdownValue]);

  useSourceQuery({
    engine,
    view,
    sourceMode: derived.sourceMode,
    phrase,
    segments: derived.segments,
    segmentIndex,
    refs,
    set,
    publish,
  });

  // The create row isn't part of ListView, so nothing else reveals it, and in
  // list mode (unlike tree mode) it isn't sticky either -- with enough
  // matches, End would select it off-screen.
  useEffect(() => {
    if (derived.createSelected) {
      revealInClosest(createRef.current, ".sb-nav-body");
    }
  }, [derived.createSelected]);

  const cmd = createCommands({
    slot,
    view,
    engine,
    mobile,
    phrase,
    segmentIndex,
    derived,
    refs,
    set,
    refresh: () => refresh.current(),
  });

  const {
    segments,
    dropdownIndex,
    rankPhrase,
    trimmedPhrase,
    listItems,
    activeIndex,
    createIndex,
    createSelected,
    canCreate,
    canDrag,
    error,
    fatalError,
    segmentUnavailable,
    dropdownUnavailable,
    isTreeMode,
    treeFiltering,
    treeDisplay,
    activeTreeNode,
    truncated,
  } = derived;

  const isDock = slot !== "modal";
  const placeholder =
    segments?.[segmentIndex]?.placeholder ?? view?.meta.placeholder ?? t("絞り込み", "Filter");
  const noFilter = !!view?.meta.noFilter;
  // vault-web: 案内は新しいページの作り方なので、読み取り専用では出さない
  const helpText = readOnly
    ? undefined
    : (segments?.[segmentIndex]?.helpText ?? view?.meta.helpText);
  const spaceTree = view?.name === "std.spaceTree";
  // vault-web: ファイル名の横の最終変更の時刻は、左のサイドバーのファイル一覧（接続済み）だけ。公開共有などの画面には出ない
  const showFileTimes = slot === "lhs" && spaceTree && !!client.bootConfig.githubRepo && client.bootConfig.connected !== false;
  useFileTimes(client, showFileTimes);
  const desktopFileDrag = (
    globalThis as typeof globalThis & {
      silverbulletDesktop?: { startSpaceFileDrag(item: unknown): void };
    }
  ).silverbulletDesktop?.startSpaceFileDrag;
  const folderPaths = useMemo(
    () =>
      spaceTree && treeDisplay
        ? allFolderPaths(treeDisplay.tree)
        : new Set<string>(),
    [spaceTree, treeDisplay?.tree],
  );
  const openFolders = [...folderPaths].filter((path) =>
    treeDisplay?.effectiveExpanded.has(path),
  ).length;
  const allFoldersOpen = folderPaths.size > 0 && openFolders === folderPaths.size;
  const toggleFoldersLabel = allFoldersOpen
    ? t("すべてのフォルダを折りたたむ", "Collapse all folders")
    : t("すべてのフォルダを展開", "Expand all folders");

  // A drawer has no draggable edge, so it needs no room reserved beside its
  // scrollbar either -- the class that reserves it goes with the handle.
  const showResizer = isDock && !mobile;
  // vault-web: 左のサイドバーのノート一覧は「ファイル一覧」と「タイムライン」の2つのセクションにする
  // （components/vault_web_sidebar_sections.tsx）。GitHub に繋いでいるときだけ（タイムラインはコミットから作る）
  const sectioned =
    slot === "lhs" && spaceTree && !!client.bootConfig.githubRepo && client.bootConfig.connected !== false;

  // vault-web: 左のサイドバーの一覧には表示の切り替えが無い（常にすべて）ので、すべて展開のボタンだけが残る
  const segmentRow = (segments || spaceTree) && (
    <div
      className={
        spaceTree
          ? "sb-nav-segment-row sb-nav-segment-row-actions"
          : "sb-nav-segment-row"
      }
    >
      {segments && (
      <SegmentedControl
        items={segments.map((s, i) => ({
          label: s.label,
          icon: view?.segmentIcons?.[i],
          // Say the prefix explicitly because it is not otherwise displayed.
          tooltip: s.prefix ? `${s.label} (${s.prefix})` : undefined,
        }))}
        activeIndex={segmentIndex}
        onPick={cmd.pickSegment}
        ariaLabel={t("表示の切り替え", "Segments")}
      />
      )}
      {spaceTree && (
        <div className="sb-nav-tree-actions">
          <button
            type="button"
            title={toggleFoldersLabel}
            aria-label={toggleFoldersLabel}
            aria-expanded={allFoldersOpen}
            disabled={treeFiltering || folderPaths.size === 0}
            onClick={allFoldersOpen ? cmd.collapseAllFolders : cmd.expandAllFolders}
          >
            {allFoldersOpen
              ? <ChevronsUp size={16} aria-hidden="true" />
              : <ChevronsDown size={16} aria-hidden="true" />}
          </button>
        </div>
      )}
    </div>
  );

  const body = (
    <div className="sb-nav-body" ref={bodyRef}>
      {error && !fatalError && (
        <div className="sb-nav-error sb-nav-error-inline">{error}</div>
      )}
      {segmentUnavailable && (
        <div className="sb-nav-notice">
          This segment is unavailable right now
        </div>
      )}
      {dropdownUnavailable && (
        <div className="sb-nav-notice">
          This selection is unavailable right now
        </div>
      )}
      {fatalError ? (
        <div className="sb-nav-error">{error}</div>
      ) : content !== undefined ? (
        content.trim() || view?.contentWidget ? (
          <ContentBody
            client={client}
            markdown={content}
            widget={view?.contentWidget}
            onPainted={setPaintedContent}
          />
        ) : null
      ) : view && isTreeMode && treeDisplay ? (
        <TreeView
          tree={treeDisplay.tree}
          expanded={treeDisplay.effectiveExpanded}
          selectedPath={activeTreeNode?.path}
          currentPath={
            view.name === "std.spaceTree" ? currentName : undefined
          }
          phrase={treeFiltering ? rankPhrase : undefined}
          showEmpty={!canCreate}
          separator={view.meta.hierarchy.separator}
          canDrag={canDrag}
          canDragNode={client.bootConfig.githubRepo ? (node) => node.isFolder ? !node.row : !!node.row : undefined}
          fileDragData={
            view.name === "std.spaceTree" &&
            (globalThis.matchMedia?.("(pointer: fine)").matches ?? false)
              ? (node) =>
                  node.row
                    ? fileDragData(
                        node.row.obj as {
                          name: string;
                          tag?: string;
                          contentType?: string;
                          isAspiring?: boolean;
                        },
                        client.httpSpacePrimitives.url,
                      )
                    : null
              : undefined
          }
          nativeFileDrag={
            spaceTree && desktopFileDrag && !canDrag
              ? (payload) => desktopFileDrag(JSON.parse(payload))
              : undefined
          }
          trailing={showFileTimes ? renderFileTime : undefined}
          actions={view.meta.actions}
          actionIcons={view.actionIcons}
          rowState={view.rowState}
          hasIcon={!!view.meta.hasRowIcon}
          readOnly={readOnly}
          scrollContainerSelector=".sb-nav-body"
          onToggle={cmd.toggleExpanded}
          onSelect={
            view.meta.hasSelect !== false ? cmd.onTreeRowClick : undefined
          }
          onMove={(from, to) => void cmd.moveNode(from, to)}
          onExternalFiles={
            view.meta.uploadFiles && !readOnly && !treeFiltering
              ? (transfer, folder) => {
                  void (async () => {
                    try {
                      const files = await collectDroppedFiles(transfer);
                      await uploadFiles(files, folder, {
                        prompt: (message, initial) =>
                          client.ui.prompt(message, initial),
                        exists: (path) =>
                          uploadPathExists(
                            (name) =>
                              client.space.spacePrimitives.getFileMeta(name),
                            path,
                          ),
                        writePage: (name, content) =>
                          client.space.writePage(name, content),
                        writeDocument: (name, content) =>
                          client.space.writeDocument(name, content),
                        notify: (message, type) =>
                          client.ui.flashNotification(message, type),
                        refresh: () => refresh.current(),
                        maxSizeBytes:
                          client.config.get(
                            "maximumDocumentSize",
                            maximumDocumentSize,
                          ) *
                          1024 *
                          1024,
                      });
                    } catch (error) {
                      client.ui.flashNotification(
                        `Upload failed: ${String(error)}`,
                        "error",
                      );
                    }
                  })();
                }
              : undefined
          }
          onAction={(node, index) =>
            void cmd.runAction(index, nodeObject(node))
          }
          onContextMenu={
            spaceTree && client.bootConfig.githubRepo
              ? (node, row) => {
                  const obj = nodeObject(node) as TreeMenuTarget;
                  if (treeMenuItems(client, obj).length) setTreeMenu({ row, obj });
                }
              : undefined
          }
        />
      ) : view?.meta.mode === "table" ? (
        <TableView
          key={view.name}
          rows={listItems.map((entry) => entry?.row)}
          columns={tableColumns}
          client={client}
          actions={view.meta.actions}
          actionIcons={view.actionIcons}
          rowState={view.rowState}
          readOnly={readOnly}
          actionsDisabled={pending}
          selectedIndex={activeIndex}
          onSelect={
            view.meta.hasSelect
              ? (index) => void cmd.selectRow(index)
              : undefined
          }
          onAction={(index, action) => {
            const row = listItems[index]?.row;
            return row ? cmd.runAction(action, row.obj) : undefined;
          }}
          createRow={
            createIndex < 0
              ? undefined
              : (selected) => (
                  <CreateRow
                    phrase={trimmedPhrase}
                    icon={view.createIcon}
                    hasIcon={!!view.meta.hasRowIcon}
                    selected={selected}
                    elRef={selected ? createRef : undefined}
                    onClick={() => void cmd.runCreate()}
                  />
                )
          }
        />
      ) : view ? (
        <ListView
          rows={listItems}
          selectedIndex={activeIndex}
          showEmpty={!canCreate}
          emptyText={view.meta.emptyText}
          actions={view.meta.actions}
          actionIcons={view.actionIcons}
          rowState={view.rowState}
          hasIcon={!!view.meta.hasRowIcon}
          readOnly={readOnly}
          phrase={trimmedPhrase ? rankPhrase : undefined}
          createRow={
            createIndex < 0
              ? undefined
              : (selected) => (
                  <CreateRow
                    phrase={trimmedPhrase}
                    icon={view.createIcon}
                    hasIcon={!!view.meta.hasRowIcon}
                    selected={selected}
                    elRef={selected ? createRef : undefined}
                    onClick={() => void cmd.runCreate()}
                  />
                )
          }
          onSelect={
            view.meta.hasSelect !== false
              ? (i) => void cmd.selectRow(i)
              : undefined
          }
          onAction={(i, index) => {
            const row = listItems[i]?.row;
            if (row) void cmd.runAction(index, row.obj);
          }}
        />
      ) : null}
      {truncated > 0 && !fatalError && (
        <div className="sb-nav-row sb-nav-more">
          {t(
            `ほか${truncated}件。キーワードを追加すると絞り込めます`,
            `${truncated} more ${truncated === 1 ? "match" : "matches"} — keep typing`,
          )}
        </div>
      )}
      {/* A tree pins its create row below the whole tree: there is no
          "second row" in a hierarchy, and splicing one between a folder and
          its children would read as a child of it. A list splices it in at
          index 1 instead -- see `createIndex`. */}
      {canCreate && isTreeMode && !fatalError && (
        <CreateRow
          phrase={trimmedPhrase}
          icon={view?.createIcon}
          hasIcon={!!view?.meta.hasRowIcon}
          selected={createSelected}
          pinned
          elRef={createRef}
          onClick={() => void cmd.runCreate()}
        />
      )}
    </div>
  );

  return (
    <div
      className={
        `sb-nav-root sb-nav-root-${slot}` +
        (content !== undefined ? " sb-nav-root-content" : "") +
        (showResizer ? " sb-nav-resizable" : "")
      }
      data-slot={slot}
      aria-busy={pending}
      style={mode === undefined ? undefined : { flex: mode }}
      onKeyDownCapture={(event) => {
        if (
          event.key === "Escape" &&
          (event.target as HTMLElement).closest(".sb-table-scroll")
        ) {
          event.preventDefault();
          event.stopPropagation();
          void cmd.close();
        }
      }}
      onMouseDownCapture={(e) => {
        const target = e.target as HTMLElement;
        if (
          target.closest("input, select, [draggable='true'], .sb-table-scroll")
        )
          return;
        if (
          target === bodyRef.current &&
          (e.offsetX >= target.clientWidth || e.offsetY >= target.clientHeight)
        ) {
          return;
        }
        e.preventDefault();
      }}
    >
      <div className={`sb-nav-header${noFilter ? " sb-nav-no-filter" : ""}`}>
        {/* vault-web: 左のサイドバーの上の段に、上部のバーから移したボタンと「たたむ」を並べる */}
        {slot === "lhs" && (
          <div className="vw-sidebar-actions">
            <SidebarActionButtons client={client} />
            <button
              type="button"
              className="vw-sidebar-action vw-sidebar-collapse"
              title={t("サイドバーを閉じる", "Collapse sidebar")}
              aria-label={t("サイドバーを閉じる", "Collapse sidebar")}
              onClick={() => void cmd.close()}
            >
              <ChevronsLeft size={18} />
            </button>
          </div>
        )}
        <div className="sb-nav-header-row">
          {view && (
            <label className="sb-nav-title">
              {view.meta.label ?? view.meta.title}
            </label>
          )}
          <input
            ref={inputRef}
            className="sb-nav-input"
            type="text"
            autofocus={slot === "modal" && shouldFocusModalFilter()}
            autocapitalize="off"
            autocorrect="off"
            spellcheck={false}
            placeholder={noFilter ? undefined : placeholder}
            aria-label={
              noFilter ? (view?.meta.label ?? view?.meta.title) : undefined
            }
            value={phrase}
            onInput={(e) => {
              // Whatever slipped past the keydown swallow (paste, IME) would
              // invisibly filter the rows of a filterless view.
              if (noFilter) {
                e.currentTarget.value = "";
                return;
              }
              interaction.current = "typing";
              const value = e.currentTarget.value;
              const routed = resolvePrefix(view?.meta, phrase, value);
              if (routed) {
                e.currentTarget.value = routed.rest;
                setPhrase(routed.rest);
                setSelectedIndex(0);
                setSelectedPath(undefined);
                if (routed.kind === "view") {
                  cmd.routeToView(routed.view, routed.rest, view?.name);
                } else {
                  cmd.pickSegment(routed.index);
                }
                return;
              }
              setPhrase(value);
              setSelectedIndex(0);
              setSelectedPath(undefined);
            }}
            onKeyDown={(e) =>
              handleKeyDown(e, {
                view,
                phrase,
                segmentIndex,
                interaction,
                derived,
                cmd,
                set,
              })
            }
          />
          {loading && <LoadingIndicator />}
          {/* The same Copy the page-docked container puts in its own strip,
              and the same one the inline Lua widget button bar has: the
              markdown source, on the clipboard. */}
          {content && !fatalError && (
            <CopyMarkdownButton client={client} markdown={content} />
          )}
          {/* vault-web: 左のサイドバーは左に固定する。置き場所のメニューと × を出さない
              （「たたむ」は上の段。閉じても細い帯が残る。vault_web_sidebar_rail.tsx） */}
          {view && slot !== "lhs" && (
            <DockMenu
              name={view.name}
              current={slot}
              supported={view.meta.supportedDocks ?? [slot]}
            />
          )}
          {slot !== "lhs" && (
            <button
              type="button"
              className="sb-nav-close"
              title={t("閉じる", "Close")}
              aria-label={t("閉じる", "Close")}
              onClick={() => void cmd.close()}
            >
              <CloseIcon />
            </button>
          )}
        </div>
        {!sectioned && segmentRow}
        {view?.meta.dropdown && (
          <select
            className="sb-select sb-nav-dropdown"
            aria-label={view.meta.dropdown.placeholder ?? t("絞り込み", "Filter")}
            // Options are addressed by index: an option's value need not be a
            // string, and the DOM attribute would flatten it into one.
            value={dropdownIndex >= 0 ? String(dropdownIndex) : ""}
            onChange={(e) => {
              const picked = e.currentTarget.value;
              cmd.pickDropdown(picked === "" ? -1 : Number(picked));
            }}
            // A dismissed select (Escape, click-away, re-picking the same
            // option) never fires onChange, so `pickDropdown`'s focus handback
            // never runs -- and Tab interception lives on the input, so focus
            // stranded here would let Tab walk out of the panel.
            onBlur={() => inputRef.current?.focus()}
          >
            {/* The built-in "All": no filtering. allLabel names it explicitly;
                absent that, it's always "All". */}
            <option value="">{view.meta.dropdown.allLabel ?? t("すべて", "All")}</option>
            {(view.dropdownOptions ?? []).map((o, i) => (
              <option key={i} value={String(i)}>
                {o.label}
              </option>
            ))}
          </select>
        )}
      </div>
      {helpText && <div className="sb-nav-help">{helpText}</div>}
      {sectioned ? (
        <SidebarSections
          client={client}
          currentName={currentName}
          filesToolbar={segmentRow}
          files={body}
          onOpened={mobile ? () => void cmd.close({ recordIntent: false, restoreDisplaced: false }) : undefined}
        />
      ) : (
        body
      )}
      {/* vault-web: まだ GitHub に繋いでいないときは、下のボタンの上に連携の案内を出す */}
      {slot === "lhs" && <SidebarConnectCard client={client} />}
      {treeMenu && treeMenu.row.isConnected && (
        <AnchoredMenu
          trigger={treeMenu.row}
          header={{ title: treeMenu.obj.name.slice(treeMenu.obj.name.lastIndexOf("/") + 1) }}
          items={treeMenuItems(client, treeMenu.obj)}
          onClose={() => setTreeMenu(undefined)}
        />
      )}
      {/* vault-web: 左のサイドバーの下に、設定と紹介のボタン（スキル・アカウント・要望は設定の中） */}
      {slot === "lhs" && (
        <div className="vw-sidebar-footer">
          <SidebarFooterButtons client={client} />
        </div>
      )}
      {/* A drawer is the full width of the screen: there is no edge to drag,
          and the handle would only sit over the first column of every row. */}
      {showResizer && (
        <ResizeHandle
          slot={slot as "lhs" | "rhs" | "bhs"}
          onResize={(size, commit) =>
            void resize(
              slot === "bhs"
                ? { slot, height: size, commit }
                : { slot, width: size, commit },
            )
          }
        />
      )}
    </div>
  );
}
