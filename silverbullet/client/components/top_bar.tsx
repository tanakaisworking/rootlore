import type { Notification } from "@silverbulletmd/silverbullet/type/client";
import { Icon, Input } from "@silverbulletmd/silverbullet/ui";
import type { ComponentChildren, FunctionalComponent } from "preact";
import { createPortal } from "preact/compat";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Copy, Menu, MoreHorizontal, Sidebar } from "preact-feather";
import { resolveIconNode } from "../lib/icon.ts";
import { t } from "../vault_web_i18n.ts";
import { AnchoredMenu } from "./anchored_menu.tsx";

export type ActionButton = {
  icon: FunctionalComponent<any>;
  description: string;
  class?: string;
  callback: (el?: HTMLElement) => void;
  href?: string;
  mobile?: boolean;
  destructive?: boolean;
  hasPopup?: boolean;
  expanded?: boolean;
};

export type MobileDockButton = {
  label: string;
  expanded: boolean;
  onClick: () => void;
};

function DockButton({
  side,
  dock,
}: {
  side: "left" | "right";
  dock?: MobileDockButton;
}) {
  if (!dock) return null;
  return (
    <button
      type="button"
      className={`sb-mobile-dock-button sb-mobile-dock-${side}`}
      aria-label={
        // vault-web: 左はハンバーガーメニュー（左のサイドバーを開く）
        side === "left"
          ? dock.expanded
            ? t("サイドバーを閉じる", "Close sidebar")
            : t("サイドバーを開く", "Open sidebar")
          : `${dock.expanded ? "Close" : "Open"} ${dock.label}`
      }
      aria-expanded={dock.expanded}
      onClick={dock.onClick}
    >
      {side === "left" ? <Menu size={20} /> : <Sidebar size={20} />}
    </button>
  );
}

function pageNameClass(
  isLoading: boolean,
  unsavedChanges: boolean,
  cssClass?: string,
): string {
  const state = isLoading
    ? "sb-loading"
    : unsavedChanges
      ? "sb-unsaved"
      : "sb-saved";
  return cssClass ? `${state} sb-decorated-object ${cssClass}` : state;
}

function useEditorPaneMetrics() {
  // Layout effect, not effect: this runs before paint, so the overlay never
  // renders at the fallback position and then jumps.
  useLayoutEffect(() => {
    const root = document.documentElement;
    const editor = document.querySelector("#sb-editor");
    if (!editor) return;

    const publish = () => {
      const { left, width } = editor.getBoundingClientRect();
      // A zero box means the pane has not been laid out yet; the observer
      // fires again once it has, and the CSS fallbacks hold until then.
      if (width === 0) return;
      root.style.setProperty("--sb-editor-pane-left", `${left}px`);
      root.style.setProperty("--sb-editor-pane-width", `${width}px`);
    };
    publish();

    const observer = new ResizeObserver(publish);
    observer.observe(editor);

    return () => {
      observer.disconnect();
      root.style.removeProperty("--sb-editor-pane-left");
      root.style.removeProperty("--sb-editor-pane-width");
    };
  }, []);
}

function NotificationPanel({
  notifications,
  onDismiss,
}: {
  notifications: Notification[];
  onDismiss: (id: number) => void;
}) {
  if (notifications.length === 0) return null;
  return createPortal(
    <NotificationList notifications={notifications} onDismiss={onDismiss} />,
    document.body,
  );
}

function NotificationList({
  notifications,
  onDismiss,
}: {
  notifications: Notification[];
  onDismiss: (id: number) => void;
}) {
  useEditorPaneMetrics();
  return (
    <div className="sb-notifications">
      {notifications.map((notification) => (
        <div
          key={notification.id}
          className={`sb-notification-${notification.type}`}
        >
          <span className="sb-notification-message">
            {notification.message}
          </span>
          {notification.actions && notification.actions.length > 0 && (
            <span className="sb-notification-actions">
              {notification.actions.map((action, i) => (
                <button
                  key={i}
                  className="sb-button"
                  onClick={(e) => {
                    e.stopPropagation();
                    action.run();
                  }}
                >
                  {action.name}
                </button>
              ))}
            </span>
          )}
          {notification.persistent && (
            <button
              className="sb-notification-dismiss"
              onClick={(e) => {
                e.stopPropagation();
                onDismiss(notification.id);
              }}
            >
              &times;
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

function SyncProgressIndicator({
  percentage,
  type,
  withLabel,
}: {
  percentage?: number;
  type?: string;
  withLabel?: boolean;
}) {
  if (percentage === undefined) return null;
  return (
    <div className="sb-sync-progress">
      <div
        className="progress-wrapper"
        title={`${type} progress: ${percentage}%`}
      >
        {withLabel && (
          <span className="progress-label">
            {type === "sync" ? "Syncing space" : "Indexing"}
          </span>
        )}
        <div className="progress-bar">
          <div
            className="progress-ring"
            style={`background: conic-gradient(var(--progress-${type}-color) ${percentage}%, var(--progress-background-color) 0);`}
          />
          <div className="progress-hole">{percentage}</div>
        </div>
      </div>
    </div>
  );
}

function ActionButtons({ buttons }: { buttons: ActionButton[] }) {
  return (
    <div className="sb-actions">
      {buttons.map((actionButton) => {
        const btn = (
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault();
              e.stopPropagation();
              actionButton.callback(e.currentTarget as HTMLElement);
            }}
            title={actionButton.description}
            className={actionButton.class}
            aria-haspopup={actionButton.hasPopup ? "menu" : undefined}
            aria-expanded={
              actionButton.hasPopup ? !!actionButton.expanded : undefined
            }
          >
            <actionButton.icon size={18} />
          </button>
        );
        return actionButton.href ? (
          <a href={actionButton.href} key={actionButton.href}>
            {btn}
          </a>
        ) : (
          btn
        );
      })}
    </div>
  );
}

function MobileNoteActions({ buttons, onCopyPath }: {
  buttons: ActionButton[];
  onCopyPath?: () => void;
}) {
  const [trigger, setTrigger] = useState<HTMLButtonElement>();
  if (!onCopyPath && !buttons.length) return null;

  const label = t("ノートの操作", "Note actions");
  const menuId = "vw-note-actions-menu";
  return (
    <div className="sb-actions">
      <button
        type="button"
        className="vw-note-actions-button"
        title={label}
        aria-label={label}
        aria-expanded={!!trigger}
        aria-controls={trigger ? menuId : undefined}
        onClick={(event) => setTrigger(trigger ? undefined : event.currentTarget)}
      >
        <MoreHorizontal size={20} aria-hidden="true" />
      </button>
      {trigger && (
        <AnchoredMenu
          id={menuId}
          trigger={trigger}
          onClose={() => setTrigger(undefined)}
          items={[
            ...(onCopyPath ? [{
              name: t("パスをコピー", "Copy path"),
              run: () => {
                trigger.focus({ preventScroll: true });
                onCopyPath();
              },
            }] : []),
            ...buttons.toSorted((a, b) => Number(!!a.destructive) - Number(!!b.destructive)).map((button) => ({
              name: button.description,
              run: () => {
                trigger.focus({ preventScroll: true });
                button.callback(trigger);
              },
            })),
          ]}
        />
      )}
    </div>
  );
}

function PageNameEditor({
  pageName,
  readOnly,
  onRename,
}: {
  pageName?: string;
  readOnly: boolean;
  onRename: (newName?: string) => Promise<void>;
}) {
  const [name, setName] = useState(pageName ?? "");
  // Guards against the blur that fires when a successful rename refocuses the
  // editor, which would otherwise trigger a second (same-name) commit.
  const committing = useRef(false);
  useEffect(() => setName(pageName ?? ""), [pageName]);

  const commit = (newName: string) => {
    if (committing.current) {
      return;
    }
    if (newName !== pageName) {
      committing.current = true;
      Promise.resolve(onRename(newName))
        .catch(() => setName(pageName ?? ""))
        .finally(() => {
          committing.current = false;
        });
    } else {
      void onRename();
    }
  };

  return (
    <Input
      class="sb-page-name-editor"
      value={name}
      readOnly={readOnly}
      onInput={(e) => setName(e.currentTarget.value)}
      onConfirm={(value) => commit(value)}
      onBlur={(e) => commit(e.currentTarget.value)}
    />
  );
}

/**
 * vault-web: タイトル欄にはノート名（パスの最後の部分）だけを出す。フォルダを含む全体は、
 * マウスを乗せると見える。onRename を渡したとき（vault のファイル）は、押すと名前を変えられる（vault_web_move.ts）
 */
function PageTitle({ pageName, onRename }: { pageName?: string; onRename?: () => void }) {
  const path = pageName ?? "";
  const name = path.split("/").pop() || path;
  if (onRename) {
    return (
      <button
        type="button"
        className="vw-page-title vw-page-title-rename"
        title={`${path}\n${t("押すと名前を変更", "Click to rename")}`}
        onClick={onRename}
      >
        {name}
      </button>
    );
  }
  return (
    <span className="vw-page-title" title={path}>
      {name}
    </span>
  );
}

export function TopBar({
  pageName,
  unsavedChanges,
  isOnline,
  isLoading,
  notifications,
  onRename,
  onDismissNotification,
  actionButtons,
  extraActions,
  onCopyPath,
  onRenameTitle,
  progressPercentage,
  progressType,
  progressWithLabel,
  lhs,
  rhs,
  pageNamePrefix,
  pageIcon,
  cssClass,
  compactActions,
  pagePath,
  readOnly,
  leftDock,
  rightDock,
}: {
  pageName?: string;
  unsavedChanges: boolean;
  isOnline: boolean;
  isLoading: boolean;
  notifications: Notification[];
  progressPercentage?: number;
  progressType?: string;
  progressWithLabel?: boolean;
  onRename: (newName?: string) => Promise<void>;
  onDismissNotification: (id: number) => void;
  actionButtons: ActionButton[];
  extraActions?: ComponentChildren;
  /** vault-web: 「パスをコピー」。vault のファイルではないページでは渡さない（vault_web_copy_path.ts） */
  onCopyPath?: () => void;
  /** vault-web: タイトルを押して名前を変える。vault のファイルのときだけ渡す */
  onRenameTitle?: () => void;
  lhs?: ComponentChildren;
  rhs?: ComponentChildren;
  pageNamePrefix?: string;
  pageIcon?: string;
  cssClass?: string;
  compactActions?: boolean;
  pagePath?: string;
  readOnly: boolean;
  leftDock?: MobileDockButton;
  rightDock?: MobileDockButton;
}) {
  const pageIconNode = resolveIconNode(pageIcon);
  return (
    <div id="sb-top" className={isOnline ? undefined : "sb-sync-error"}>
      <DockButton side="left" dock={leftDock} />
      {lhs}
      <div className="main">
        <div className="inner">
          <div className="wrapper">
            <div className="sb-page-prefix">
              {pageIconNode && (
                <Icon node={pageIconNode} class="sb-page-decoration-icon" />
              )}
              {pageNamePrefix}
            </div>
            <span
              id="sb-current-page"
              className={pageNameClass(isLoading, unsavedChanges, cssClass)}
            >
              <PageTitle pageName={pageName} onRename={onRenameTitle} />
            </span>
            {!compactActions && onCopyPath && (
              <button
                type="button"
                className="vw-copy-path"
                title={t("パスをコピー", "Copy path")}
                aria-label={t("パスをコピー", "Copy path")}
                onClick={onCopyPath}
              >
                <Copy size={15} aria-hidden="true" />
              </button>
            )}
            <NotificationPanel
              notifications={notifications}
              onDismiss={onDismissNotification}
            />
            <SyncProgressIndicator
              percentage={progressPercentage}
              type={progressType}
              withLabel={progressWithLabel}
            />
            {extraActions}
            {compactActions ? (
              <MobileNoteActions key={pagePath} buttons={actionButtons} onCopyPath={onCopyPath} />
            ) : (
              <ActionButtons buttons={actionButtons} />
            )}
          </div>
        </div>
      </div>
      {rhs}
      <DockButton side="right" dock={rightDock} />
    </div>
  );
}
