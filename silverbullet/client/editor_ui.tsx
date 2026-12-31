import { closeSearchPanel } from "@codemirror/search";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { getNameFromPath } from "@silverbulletmd/silverbullet/lib/ref";
import type {
  FilterOption,
  NotificationAction,
  NotificationType,
} from "@silverbulletmd/silverbullet/type/client";
import { notificationDismissTimeouts } from "@silverbulletmd/silverbullet/type/client";
import { h, render as preactRender } from "preact";
import { useEffect, useMemo, useReducer, useRef, useState } from "preact/hooks";
import * as featherIcons from "preact-feather";
import type { Client } from "./client.ts";
import { canEditNote, editNoteCommand, historyUrlFor, noteHistoryCommand } from "./vault_web_edit.ts";
import { deleteNoteCommand } from "./vault_web_delete.ts";
import { renameNoteCommand } from "./vault_web_move.ts";
import { VaultWebNoteEditor } from "./components/vault_web_note_editor.tsx";
import { t } from "./vault_web_i18n.ts";
import { isSharablePath, shareAvailable, shareLinkCommand } from "./vault_web_link_share.ts";
import { LinkShareDialog } from "./components/vault_web_link_share_dialog.tsx";
import { editHistoryCommand } from "./vault_web_provenance.ts";
import { ProvenancePanelView } from "./components/vault_web_provenance_panel.tsx";
import { copyablePath } from "./vault_web_copy_path.ts";
import { copyToClipboard } from "./clipboard.ts";
import {
  type ConfiguredActionButton,
  visibleActionButtons,
} from "./action_buttons.ts";
import { Confirm, Prompt } from "./components/basic_modals.tsx";
import { isMacLike, keyboardHint } from "../plug-api/lib/shortcut.ts";
import { resolveButtonIcon } from "./lib/feather_icons.ts";
import { FilterList } from "./components/filter.tsx";
import { NavigatorDock, NavigatorModal } from "./navigator/ui/panels.tsx";
import { resolveMeta } from "./navigator/registry.ts";
import { toggleMobileDock } from "./navigator/navigator.ts";
import { RevisionPreviewModal } from "./navigator/ui/components/revision_preview.tsx";
import {
  useNavigatorDockTarget,
  useNavigatorSlot,
} from "./navigator/ui/slots.ts";
import { Panel } from "./components/panel.tsx";
import { TopBar } from "./components/top_bar.tsx";
import {
  rememberLeftView,
  leftViewToOpen,
  SidebarRail,
} from "./components/vault_web_sidebar_rail.tsx";
import { SidebarDock } from "./components/vault_web_sidebar_dock.tsx";
import {
  VaultWebPageView,
  vaultWebPageFor,
  vaultWebTitleFor,
  vaultWebTopBarName,
} from "./components/vault_web_dialogs.tsx";
import { Onboarding } from "./components/vault_web_onboarding_view.tsx";
import { ObsidianSetup } from "./components/vault_web_obsidian_setup_view.tsx";
import { BootMark } from "./components/vault_web_boot_mark.tsx";
import { SidebarBackdrop } from "./components/vault_web_sidebar_backdrop.tsx";
import { shouldCloseSidebarOnPageChange } from "./vault_web_sidebar_autoclose.ts";
import { isNarrowScreen, MOBILE_MEDIA_QUERY } from "./lib/mobile.ts";
import {
  KeyboardBar,
  type KeyboardBarButton,
} from "./components/keyboard_bar.tsx";
import { installKeyboardViewport } from "./lib/keyboard_viewport.ts";
import { installVaultShortcuts } from "./vault_web_shortcuts.ts";
import { installDesktopMenu } from "./vault_web_desktop_menu.ts";
import { CaptureController } from "./capture/CaptureController.tsx";
import { AnchoredMenu } from "./components/anchored_menu.tsx";
import {
  ProfileAvatar,
  profileMenuHeader,
  editorProfileMenuItems,
  profileMenuLabel,
} from "./components/profile_button.tsx";
import { loadProfile, type ProfileState } from "./profile.ts";
import reducer from "./reducer.ts";
import {
  type Action,
  type AppViewState,
  type ConfirmLabels,
  initialViewState,
} from "./types/ui.ts";

export class MainUI {
  viewState: AppViewState = initialViewState;

  constructor(private client: Client) {
    installVaultShortcuts(client);
    installDesktopMenu(client);
    // Safari treats Cmd-O as its own "Open File..." shortcut and wins before
    // any bubble-phase listener -- including CodeMirror's own keymap and the
    // bubble-phase fallback right below -- ever sees the keydown. Caught here
    // at capture phase, ahead of that default, and only prevented when a
    // handler actually claims it (an unbound Cmd-O still opens Safari's
    // dialog, same as before). `stopPropagation` keeps the bubble-phase
    // listeners from also matching the same chord and running it twice.
    globalThis.addEventListener(
      "keydown",
      (ev) => {
        if (
          ev.target instanceof Element &&
          ev.target.closest(".sb-anchored-menu")
        )
          return;
        const cmd = isMacLike ? ev.metaKey : ev.ctrlKey;
        if (!cmd || ev.altKey || ev.shiftKey || ev.key.toLowerCase() !== "o") {
          return;
        }
        if (runScopeHandlers(client.editorView, ev, "editor")) {
          ev.preventDefault();
          ev.stopPropagation();
        }
      },
      { capture: true },
    );

    // Make keyboard shortcuts work even when the editor is in read only mode or not focused
    globalThis.addEventListener("keydown", (ev) => {
      if (!client.editorView.hasFocus) {
        const target = ev.target as HTMLElement;
        if (target.className === "cm-textfield" && ev.key === "Escape") {
          console.log("Closing search panel");
          closeSearchPanel(client.editorView);
          return;
        } else if (
          target.className === "cm-textfield" ||
          target.closest(".cm-content") ||
          target.closest(".cm-vim-panel")
        ) {
          return;
        } else if (
          target.closest('input, textarea, select, [contenteditable="true"]')
        ) {
          // Let native fields handle typing, navigation, and editing shortcuts while
          // forwarding command shortcuts such as Cmd-K.
          const cmd = ev.metaKey || ev.ctrlKey;
          const key = ev.key.toLowerCase();
          const fieldHandlesNatively =
            !cmd ||
            ["a", "c", "v", "x", "z", "y"].includes(key) ||
            [
              "arrowleft",
              "arrowright",
              "arrowup",
              "arrowdown",
              "home",
              "end",
              "backspace",
              "delete",
            ].includes(key);
          if (fieldHandlesNatively) {
            return;
          }
        }
        if (runScopeHandlers(client.editorView, ev, "editor")) {
          ev.preventDefault();
        }
      }
    });

    globalThis.addEventListener("touchstart", (ev) => {
      if (ev.touches.length === 2) {
        ev.stopPropagation();
        ev.preventDefault();
        void client.startPageNavigate("page");
      }
      // vault-web: 3本指でコマンドパレットを開く動きは外した（コマンドパレットは使わない）
    });

    globalThis.addEventListener("mouseup", (_) => {
      setTimeout(() => {
        client.editorView.dispatch({});
      });
    });
  }

  private progressMap = new Map<
    "index" | "sync",
    {
      percentage: number;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();

  viewDispatch: (action: Action) => void = () => {};

  flashNotification(
    message: string,
    type: NotificationType = "info",
    options?: {
      timeout?: number;
      actions?: NotificationAction[];
    },
  ): number {
    const id = Math.floor(Math.random() * 1000000);
    const dismiss = () => {
      this.viewDispatch({ type: "dismiss-notification", id });
    };
    const persistent = options?.timeout === 0;
    const actions = options?.actions?.map((action) => ({
      name: action.name,
      run: () => {
        action.run();
        dismiss();
      },
    }));
    this.viewDispatch({
      type: "show-notification",
      notification: {
        id,
        type,
        message,
        date: new Date(),
        actions,
        persistent,
      },
    });
    if (!persistent) {
      const timeout = options?.timeout ?? notificationDismissTimeouts[type];
      setTimeout(dismiss, timeout);
    }
    return id;
  }

  dismissNotification(id: number) {
    this.viewDispatch({ type: "dismiss-notification", id });
  }

  private dispatchProgressState() {
    if (this.progressMap.size === 0) {
      this.viewDispatch({ type: "set-progress" });
      return;
    }

    // Sync takes precedence over index so the indicator
    // doesn't flip between the two when both streams are firing.
    const progressType: "sync" | "index" = this.progressMap.has("sync")
      ? "sync"
      : "index";
    const entry = this.progressMap.get(progressType);
    if (entry) {
      this.viewDispatch({
        type: "set-progress",
        progressPercentage: entry.percentage,
        progressType,
      });
    }
  }

  private removeProgressType(progressType: "index" | "sync") {
    const entry = this.progressMap.get(progressType);
    if (entry) {
      clearTimeout(entry.timeout);
      this.progressMap.delete(progressType);
    }
  }

  showProgress(progressType: "sync" | "index", progressPercentage?: number) {
    this.removeProgressType(progressType);

    if (progressPercentage !== undefined) {
      const timeout = setTimeout(() => {
        this.removeProgressType(progressType);
        this.dispatchProgressState();
      }, 5000);
      this.progressMap.set(progressType, {
        percentage: progressPercentage,
        timeout,
      });
    }

    this.dispatchProgressState();
  }

  filterBox(
    label: string,
    options: FilterOption[],
    helpText = "",
    placeHolder = "",
  ): Promise<FilterOption | undefined> {
    return new Promise((resolve) => {
      this.viewDispatch({
        type: "show-filterbox",
        label,
        options,
        placeHolder,
        helpText,
        onSelect: (option: any) => {
          this.viewDispatch({ type: "hide-filterbox" });
          this.client.focus();
          resolve(option);
        },
      });
    });
  }

  prompt(message: string, defaultValue = ""): Promise<string | undefined> {
    return new Promise((resolve) => {
      this.viewDispatch({
        type: "show-prompt",
        message,
        defaultValue,
        callback: (value: string | undefined) => {
          this.viewDispatch({ type: "hide-prompt" });
          this.client.focus();
          resolve(value);
        },
      });
    });
  }

  confirm(
    message: string,
    options?: { destructive?: boolean; confirmLabels?: ConfirmLabels },
  ): Promise<boolean> {
    // 確認は1つしか出せない。出ているものがあれば「いいえ」で閉じる（待っている処理を止めたままにしない）
    if (this.viewState.showConfirm) this.viewState.confirmCallback?.(false);
    return new Promise((resolve) => {
      this.viewDispatch({
        type: "show-confirm",
        message,
        destructive: options?.destructive,
        labels: options?.confirmLabels,
        callback: (value: boolean) => {
          this.viewDispatch({ type: "hide-confirm" });
          this.client.focus();
          resolve(value);
        },
      });
    });
  }

  ViewComponent() {
    const [viewState, dispatch] = useReducer(reducer, initialViewState);
    this.viewState = viewState;
    this.viewDispatch = dispatch;

    const client = this.client;

    // Loaded once on mount, not polled or re-fetched on navigation
    const [profile, setProfile] = useState<ProfileState>({
      status: "unavailable",
    });
    useEffect(() => {
      // `/.dashboard/*` only exists on account-managed servers; asking for it
      // anywhere else is a guaranteed 404 on every boot.
      if (!client.bootConfig.accountManaged) return;
      void loadProfile().then(setProfile);
    }, []);

    const [menuTrigger, setMenuTrigger] = useState<HTMLElement | undefined>(
      undefined,
    );

    const navSlots = {
      lhs: useNavigatorSlot("lhs"),
      rhs: useNavigatorSlot("rhs"),
      bhs: useNavigatorSlot("bhs"),
      modal: useNavigatorSlot("modal"),
    };
    const leftDockTarget = useNavigatorDockTarget("lhs");
    // vault-web: 左が閉じているときは細い帯を出す（components/vault_web_sidebar_rail.tsx）
    rememberLeftView(navSlots.lhs?.activation.view);
    const showLeftRail = !navSlots.lhs && !viewState.panels.lhs.mode;
    const rightDockTarget = useNavigatorDockTarget("rhs");
    const mobileDockButton = (slot: "lhs" | "rhs", name?: string) => {
      if (!name) return undefined;
      const meta = resolveMeta(name);
      if (!meta) return undefined;
      return {
        label: meta.title ?? meta.label ?? name,
        expanded: !!navSlots[slot],
        onClick: () => void toggleMobileDock(slot, name),
      };
    };

    // vault-web: サイドバーがドロワー表示（本文に重なる）になる幅かどうか。
    // `viewState.isMobile` は端末の種類の判定で、ドロワー表示は main.scss の
    // 幅ブレークポイントで決まるので、ここは別に追う（navigator/ui/hooks/use_panel_events.ts
    // の `mobile` と同じ判定）
    const [narrowScreen, setNarrowScreen] = useState<boolean>(isNarrowScreen);
    useEffect(() => {
      const mql = globalThis.matchMedia(MOBILE_MEDIA_QUERY);
      const onChange = (ev: MediaQueryListEvent) => setNarrowScreen(ev.matches);
      mql.addEventListener("change", onChange);
      return () => mql.removeEventListener("change", onChange);
    }, []);

    const compactActions = narrowScreen || viewState.isMobile;

    // vault-web: ドロワー表示のサイドバーから本文のページが変わったら閉じる（判定は vault_web_sidebar_autoclose.ts）
    const currentPagePath = viewState.current?.path;
    const previousPagePath = useRef<string | undefined>(undefined);
    useEffect(() => {
      const previousPath = previousPagePath.current;
      previousPagePath.current = currentPagePath;
      if (
        shouldCloseSidebarOnPageChange({
          previousPath,
          currentPath: currentPagePath,
          narrowScreen,
          sidebarOpen: !!navSlots.lhs,
        })
      ) {
        void toggleMobileDock("lhs", navSlots.lhs!.activation.view);
      }
    }, [currentPagePath]);

    useEffect(() => {
      if (viewState.current) {
        // vault-web: 設定とアカウントのページ、ホームは、場所（Library/Std/Rootlore/…）でなく「設定」などにする
        const vaultWebTitle = vaultWebTitleFor(
          viewState.current.path,
          this.client.getIndexRef().path,
        );
        document.title = vaultWebTitle
          ? vaultWebTitle
          : (this.client.currentPageMeta()?.pageDecoration?.prefix ?? "") +
            getNameFromPath(viewState.current.path);
      }
    }, [viewState.current]);

    useEffect(() => {
      installKeyboardViewport();
    }, []);

    useEffect(() => {
      void this.client.rebuildEditorState();
      void this.client.dispatchAppEvent("editor:modeswitch");
    }, [viewState.uiOptions.vimMode]);

    useEffect(() => {
      const updateTheme = () => {
        const darkMode =
          viewState.uiOptions.darkMode === undefined
            ? globalThis.matchMedia("(prefers-color-scheme: dark)").matches
            : viewState.uiOptions.darkMode;

        document.documentElement.dataset.theme = darkMode ? "dark" : "light";

        const editorView = this.client.editorView;
        const themeCompartment = this.client.themeCompartment;
        if (
          editorView &&
          themeCompartment?.get(editorView.state) !== undefined &&
          editorView.state.facet(EditorView.darkTheme) !== darkMode
        ) {
          editorView.dispatch({
            effects: themeCompartment.reconfigure(
              EditorView.theme({}, { dark: darkMode }),
            ),
          });
        }

        if (this.client.contentManager.isDocumentEditor()) {
          this.client.contentManager.documentEditor.updateTheme();
        }
      };

      updateTheme();

      if (viewState.uiOptions.darkMode === undefined) {
        const mediaQuery = globalThis.matchMedia(
          "(prefers-color-scheme: dark)",
        );
        mediaQuery.addEventListener("change", updateTheme);

        return () => {
          mediaQuery.removeEventListener("change", updateTheme);
        };
      }
    }, [viewState.uiOptions.darkMode]);

    useEffect(() => {
      document.documentElement.dataset.markdownSyntaxRendering = viewState
        .uiOptions.markdownSyntaxRendering
        ? "on"
        : "off";
    }, [viewState.uiOptions.markdownSyntaxRendering]);

    // A navigator dock reserves top-bar space the same way a plug's own
    // sidebar panel does, falling back to that panel's mode when no dock is
    // open so nothing changes for a plug that has one.
    const sidebarSpacer = (slot: "lhs" | "rhs") => {
      const dockMode = navSlots[slot]?.mode;
      const plugMode = viewState.panels[slot].mode;
      if (!dockMode && plugMode) {
        return <div className="panel" style={{ flex: plugMode }} />;
      }
      // The navigator's spacer deliberately doesn't carry the classic "panel"
      // class: space styles that target `#sb-top .panel` (a common hack to
      // neutralize the classic spacer) would otherwise break the title
      // alignment this spacer exists for.
      return (
        <div
          className={`sb-nav-spacer vw-sidebar-size vw-sidebar-size-${slot}`}
          data-rail={slot === "lhs" && showLeftRail ? "true" : undefined}
          style={{ flex: dockMode }}
        />
      );
    };
    const navDockSignature = (["lhs", "rhs"] as const)
      .map((slot) => `${slot}:${navSlots[slot]?.mode ?? ""}`)
      .join(",");

    useEffect(() => {
      // Need to dispatch a resize event so that the top_bar can pick it up
      globalThis.dispatchEvent(new Event("resize"));
    }, [viewState.panels, navDockSignature]);

    const actionButtons = client.config.get<ConfiguredActionButton[]>(
      "actionButtons",
      [],
    );
    // A fresh component identity would remount the avatar on every
    // top-bar render, and the top bar re-renders on sync progress.
    const profileAvatarComponent = useMemo(
      () => ProfileAvatar(profile),
      [profile],
    );

    // Only one modal may occupy the slot; close the plug panel before the
    // navigator takes its backdrop and focus.
    const plugModalMode = viewState.panels.modal.mode;
    useEffect(() => {
      if (navSlots.modal && plugModalMode !== undefined) {
        dispatch({ type: "hide-panel", id: "modal" });
      }
    }, [navSlots.modal, plugModalMode]);
    const modalVisible = plugModalMode !== undefined && !navSlots.modal;
    const modalInset = plugModalMode;

    const bhsVisible = viewState.panels.bhs.mode !== undefined;
    const plugBhsMode = viewState.panels.bhs.mode;
    useEffect(() => {
      if (navSlots.bhs && plugBhsMode !== undefined) {
        dispatch({ type: "hide-panel", id: "bhs" });
      }
    }, [navSlots.bhs, plugBhsMode]);

    // vault-web: 開いているページの、vault の中での場所。vault のファイルでないページは undefined、
    // フォルダの一覧は「フォルダ/」（vault_web_copy_path.ts）。パスをコピーと、タイトルを押して名前を変えるに使う
    const vaultPath = copyablePath(viewState.current?.path, {
      appPage: !!vaultWebPageFor(viewState.current?.path),
      homeShown: client.contentManager?.vaultWebHomeShown,
      folderShown: client.contentManager?.vaultWebFolderShown,
      missingShown: client.contentManager?.missingPageShown,
    });

    return (
      <>
        {viewState.showFilterBox && (
          <FilterList
            label={viewState.filterBoxLabel}
            placeholder={viewState.filterBoxPlaceHolder}
            options={viewState.filterBoxOptions}
            darkMode={viewState.uiOptions.darkMode}
            allowNew={false}
            helpText={viewState.filterBoxHelpText}
            onSelect={viewState.filterBoxOnSelect}
          />
        )}
        {viewState.showPrompt && (
          <Prompt
            message={viewState.promptMessage!}
            defaultValue={viewState.promptDefaultValue}
            darkMode={viewState.uiOptions.darkMode}
            callback={(value) => {
              dispatch({ type: "hide-prompt" });
              viewState.promptCallback!(value);
            }}
          />
        )}
        {viewState.showConfirm && (
          <Confirm
            message={viewState.confirmMessage!}
            destructive={viewState.confirmDestructive}
            labels={viewState.confirmLabels}
            callback={(value) => {
              dispatch({ type: "hide-confirm" });
              viewState.confirmCallback!(value);
            }}
          />
        )}
        <TopBar
          pageName={
            !viewState.current
              ? ""
              : // vault-web: 設定、アカウント、GitHub から作ったホームは空。vault の「ホーム」のノートは「ホーム」
                (vaultWebTopBarName(
                  viewState.current.path,
                  this.client.getIndexRef().path,
                  this.client.contentManager?.vaultWebHomeShown,
                ) ?? getNameFromPath(viewState.current.path))
          }
          notifications={viewState.notifications}
          onDismissNotification={(id) => {
            dispatch({ type: "dismiss-notification", id });
          }}
          isOnline={viewState.isOnline}
          unsavedChanges={viewState.unsavedChanges}
          isLoading={viewState.isLoading}
          progressPercentage={viewState.progressPercentage}
          progressType={viewState.progressType}
          progressWithLabel={
            !client.fullIndexCompleted || client.objectIndex.rebuildInProgress
          }
          onRename={async (newName) => {
            if (client.contentManager.isDocumentEditor()) {
              if (!newName) return;

              console.log("Now renaming document to...", newName);
              await client.clientSystem.system.invokeFunction(
                "index.renameDocumentCommand",
                [{ document: newName }],
              );
            } else {
              if (!newName) {
                client.editorView.dispatch({
                  selection: { anchor: 0 },
                });
                client.focus();
                return;
              }
              console.log("Now renaming page to...", newName);
              await client.clientSystem.system.invokeFunction(
                "index.renamePageCommand",
                [{ page: newName }],
              );
              client.focus();
            }
          }}
          actionButtons={[
            // vault-web: ノートを操作するボタンだけを上部のバーに出す
            ...visibleActionButtons(actionButtons, {
              isMobile: viewState.isMobile,
              isStandalone: viewState.isStandalone,
              accountManaged: !!client.bootConfig.accountManaged,
            })
              .filter(
                (button) =>
                  button.command === shareLinkCommand
                    ? // 共有は、Worker が公開機能を有効にしていて、リポジトリにあるノートを開いているときだけ
                      shareAvailable(client) && isSharablePath(viewState.current?.path) && !!client.currentPageMeta()?.lastModified
                    : button.command === noteHistoryCommand || button.command === editHistoryCommand || button.command === deleteNoteCommand
                    ? // 履歴と削除は GitHub にあるノートだけ（下書きだけのノートには、まだ履歴も消すものもない）
                      !!client.bootConfig.githubRepo &&
                      !!viewState.current &&
                      !!historyUrlFor(
                        client.bootConfig.githubRepo,
                        viewState.current.path,
                        client.currentPageMeta()?.lastModified,
                      )
                    : // ノート（.md）は開けばそのまま打てるので、編集の切り替えボタンは出さない（vault_web_edit.ts の startEditingOpenNote）。
                      // .base（Obsidian の Bases）は表で出すので、YAML を直す画面へ入るボタンを残す
                      button.command === editNoteCommand &&
                      !!client.bootConfig.githubRepo &&
                      !!viewState.current?.path.endsWith(".base") &&
                      canEditNote(
                        client.bootConfig.githubRepo,
                        viewState.current.path,
                        client.currentPageMeta()?.lastModified,
                      ),
              )
              // Until the profile request settles we do not know who the
              // visitor is, and offering "Log in" to someone who is signed in
              // is worse than offering nothing.
              .filter(
                (button) =>
                  button.icon !== "profile" || profile.status !== "unavailable",
              )
              .map((button) => {
                const isProfileButton = button.icon === "profile";
                // vault-web: 説明（ボタンの名前）を今の言語にする
                let description =
                  button.command === editNoteCommand
                    ? t("編集", "Edit")
                    : button.command === noteHistoryCommand
                      ? t("履歴（GitHub）", "History (GitHub)")
                      : button.command === editHistoryCommand
                        ? t("編集履歴", "Edit history")
                      : button.command === deleteNoteCommand
                        ? t("削除", "Delete")
                        : button.command === shareLinkCommand
                          ? t("リンクで共有", "Share with a link")
                        : button.description || "";
                if (button.command && !compactActions) {
                  const cmd = viewState.commands.get(button.command);
                  if (cmd) {
                    const hint = keyboardHint(cmd);
                    if (hint) {
                      description = description
                        ? `${description} (${hint})`
                        : hint;
                    }
                  }
                }

                return {
                  icon: isProfileButton
                    ? profileAvatarComponent
                    : resolveButtonIcon(button.icon),
                  description,
                  destructive: button.command === deleteNoteCommand,
                  hasPopup: isProfileButton ? true : undefined,
                  expanded: isProfileButton
                    ? menuTrigger !== undefined
                    : undefined,
                  callback: isProfileButton
                    ? (el?: HTMLElement) => {
                        const items = editorProfileMenuItems(profile, client);
                        if (viewState.isMobile || !el) {
                          void client.ui
                            .filterBox(
                              profileMenuLabel(profile),
                              items.map((i) => ({ name: i.name })),
                            )
                            .then((selected) => {
                              items
                                .find((i) => i.name === selected?.name)
                                ?.run();
                            });
                          return;
                        }
                        setMenuTrigger((current) =>
                          current === el ? undefined : el,
                        );
                      }
                    : button.command
                      ? () => this.client.runCommandByName(button.command!)
                      : button.run ||
                        (() => {
                          this.flashNotification(
                            "actionButton did not specify a command or run() callback",
                            "error",
                          );
                        }),
                  href: "",
                };
              }),
          ]}
          extraActions={<><VaultWebNoteEditor client={client} /><LinkShareDialog client={client} /><ProvenancePanelView client={client} /></>}
          // vault-web: AI などに場所を伝えるための「パスをコピー」
          onCopyPath={vaultPath ? () => {
            copyToClipboard(vaultPath).then(
              () => client.ui.flashNotification(t(`パスをコピーしました: ${vaultPath}`, `Copied path: ${vaultPath}`)),
              () => client.ui.flashNotification(t("パスをコピーできませんでした。", "Couldn't copy the path."), "error"),
            );
          } : undefined}
          // vault-web: vault のファイル（フォルダの一覧ではない）は、タイトルを押して名前を変えられる（vault_web_move.ts）
          onRenameTitle={vaultPath && !vaultPath.endsWith("/") && client.bootConfig.githubRepo
            ? () => void client.runCommandByName(renameNoteCommand).catch((e) => client.reportError(e, "rename note"))
            : undefined}
          rhs={sidebarSpacer("rhs")}
          lhs={sidebarSpacer("lhs")}
          // vault-web: スマートフォンの「☰」は、閉じたあとも左のサイドバーを開けるようにする
          leftDock={mobileDockButton("lhs", leftViewToOpen(leftDockTarget))}
          rightDock={mobileDockButton("rhs", rightDockTarget)}
          pageNamePrefix={
            client.currentPageMeta()?.pageDecoration?.prefix ?? ""
          }
          pageIcon={client.currentPageMeta()?.pageDecoration?.icon}
          cssClass={(client.currentPageMeta()?.pageDecoration?.cssClasses ?? [])
            .join(" ")
            .replaceAll(/[^a-zA-Z0-9-_ ]/g, "")}
          compactActions={compactActions}
          pagePath={viewState.current?.path}
          readOnly={
            viewState.uiOptions.forcedROMode || client.bootConfig.readOnly
          }
        />
        {menuTrigger && (
          <AnchoredMenu
            trigger={menuTrigger}
            header={profileMenuHeader(profile)}
            items={editorProfileMenuItems(profile, client)}
            onClose={() => setMenuTrigger(undefined)}
          />
        )}
        <div id="sb-main">
          <SidebarDock
            slot="lhs"
            state={navSlots.lhs}
            client={client}
            rail={showLeftRail && <SidebarRail dockTarget={leftDockTarget} client={client} />}
          />
          {viewState.panels.lhs.mode !== undefined && (
            <Panel config={viewState.panels.lhs} editor={client} slot="lhs" />
          )}
          {/* vault-web: サイドバーがドロワー表示で開いているとき、裏に見えている
              本文をタップしたら閉じる（SidebarActionButtons の「たたむ」と同じ経路） */}
          {narrowScreen && navSlots.lhs && (
            <SidebarBackdrop
              onClose={() =>
                void toggleMobileDock("lhs", navSlots.lhs!.activation.view)
              }
            />
          )}
          <div id="sb-editor" />
          <Onboarding client={client} />
          <ObsidianSetup client={client} />
          {/* vault-web: 画面の枠を描いてから最初のページが開くまで（プラグインの読み込みなど、数秒かかる）、
              本文の場所に読み込み中の印を出す。index.html の起動中の印（scripts/build.mjs）は枠を描いた時点で消える */}
          {!viewState.current && <BootMark />}
          {/* vault-web: 設定とアカウントのページは、本文の代わりにこの画面（components/vault_web_dialogs.tsx） */}
          <VaultWebPageView client={client} path={viewState.current?.path} />
          {viewState.panels.rhs.mode !== undefined && (
            <Panel config={viewState.panels.rhs} editor={client} slot="rhs" />
          )}
          <SidebarDock slot="rhs" state={navSlots.rhs} client={client} />
        </div>
        <NavigatorModal state={navSlots.modal} client={client} />
        <RevisionPreviewModal />
        <CaptureController
          client={client}
          initialId={globalThis.sbRuntime.captureId}
        />
        {modalVisible && (
          <div className="sb-modal-backdrop">
            <div
              className="sb-modal"
              style={{
                inset:
                  typeof modalInset === "number"
                    ? `${modalInset}px`
                    : modalInset,
              }}
            >
              <Panel
                config={viewState.panels.modal}
                editor={client}
                slot="modal"
              />
            </div>
          </div>
        )}
        {navSlots.bhs ? (
          <div className="sb-bhs" style={{ flex: navSlots.bhs.mode }}>
            <NavigatorDock slot="bhs" state={navSlots.bhs} client={client} />
          </div>
        ) : bhsVisible ? (
          <div className="sb-bhs">
            <Panel config={viewState.panels.bhs} editor={client} slot="bhs" />
          </div>
        ) : null}
        {viewState.isMobile && viewState.uiOptions.keyboardBar && (
          <KeyboardBar
            client={client}
            buttons={client.config.get<KeyboardBarButton[]>("keyboardBar", [])}
          />
        )}
      </>
    );
  }

  render(container: Element) {
    container.innerHTML = "";
    preactRender(h(this.ViewComponent.bind(this), {}), container);
  }
}
