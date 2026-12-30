// vault-web: 左のサイドバーを「ファイル一覧」と「タイムライン」の2つのセクションに分ける。
// 上下に積み、境目をドラッグ（またはフォーカスして矢印キー）で高さを変える。各セクションは折りたためる。
// 高さと折りたたみは vault_web_sidebar_layout.ts、タイムラインの中身は vault_web_recent.ts
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { ChevronDown, ChevronRight } from "preact-feather";
import { editor } from "@silverbulletmd/silverbullet/syscalls";
import type { Client } from "../client.ts";
import { t } from "../vault_web_i18n.ts";
import {
  recentLabel,
  recentLoader,
  type RecentApi,
  type RecentState,
  recentTarget,
  relativeTime,
} from "../vault_web_recent.ts";
import {
  MAX_RATIO,
  MIN_RATIO,
  ratioFromKey,
  ratioFromPointer,
  readLayout,
  type SectionLayout,
  writeLayout,
} from "../vault_web_sidebar_layout.ts";

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/** タイムラインを開き直したとき、これより前に読んでいれば読み直す */
const REFRESH_AFTER_MS = 60_000;
const syncCompleteEvent = "service-worker:space-sync-complete";

export function SidebarSections({
  client,
  currentName,
  filesToolbar,
  files,
  onOpened,
}: {
  client: Client;
  currentName?: string;
  /** 「ファイル一覧」の見出しの右に置くもの（すべて展開） */
  filesToolbar?: ComponentChildren;
  /** ファイル一覧の本体（.sb-nav-body） */
  files: ComponentChildren;
  /** タイムラインからノートを開いた（スマホではサイドバーを閉じる） */
  onOpened?: () => void;
}) {
  const [layout, setLayout] = useState<SectionLayout>(() => readLayout(storage()));
  const containerRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);

  const update = (patch: Partial<SectionLayout>, save = true) => {
    setLayout((prev) => {
      const next = { ...prev, ...patch };
      if (save) writeLayout(storage(), next);
      return next;
    });
  };

  const bothOpen = !layout.filesCollapsed && !layout.recentCollapsed;

  const ratioAt = (clientY: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    return rect ? ratioFromPointer(clientY, rect.top, rect.height) : layout.recentRatio;
  };

  return (
    <div className="vw-sidebar-sections" ref={containerRef}>
      <section
        className={"vw-sidebar-section vw-section-files" + (layout.filesCollapsed ? " vw-section-collapsed" : "")}
        style={bothOpen ? { flex: `${1 - layout.recentRatio} 1 0` } : undefined}
        aria-labelledby="vw-section-files-title"
      >
        <SectionHeader
          id="vw-section-files"
          title={t("ファイル一覧", "Files")}
          collapsed={layout.filesCollapsed}
          onToggle={() => update({ filesCollapsed: !layout.filesCollapsed })}
        >
          {!layout.filesCollapsed && filesToolbar}
        </SectionHeader>
        {/* 折りたたんでも外さずに隠す（ツリーのスクロール位置と、nav_root.tsx が持つ本体の参照を残す） */}
        <div id="vw-section-files" className="vw-section-body" hidden={layout.filesCollapsed}>{files}</div>
      </section>
      {bothOpen && (
        <div
          className="vw-section-splitter"
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("セクションの高さを変更", "Resize sections")}
          aria-controls="vw-section-files vw-section-recent"
          aria-valuemin={Math.round((1 - MAX_RATIO) * 100)}
          aria-valuemax={Math.round((1 - MIN_RATIO) * 100)}
          aria-valuenow={Math.round((1 - layout.recentRatio) * 100)}
          tabIndex={0}
          onKeyDown={(e) => {
            const next = ratioFromKey(e.key, layout.recentRatio);
            if (next === undefined) return;
            e.preventDefault();
            e.stopPropagation();
            update({ recentRatio: next });
          }}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            dragging.current = true;
            e.currentTarget.setPointerCapture(e.pointerId);
            e.preventDefault();
          }}
          onPointerMove={(e) => {
            if (dragging.current) update({ recentRatio: ratioAt(e.clientY) }, false);
          }}
          onPointerUp={(e) => {
            if (!dragging.current) return;
            dragging.current = false;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
            update({ recentRatio: ratioAt(e.clientY) });
          }}
          onPointerCancel={() => {
            dragging.current = false;
            // 動かしていた途中の高さは残さず、保存してある高さに戻す
            setLayout(readLayout(storage()));
          }}
        />
      )}
      <section
        className={"vw-sidebar-section vw-section-recent" + (layout.recentCollapsed ? " vw-section-collapsed" : "")}
        style={bothOpen ? { flex: `${layout.recentRatio} 1 0` } : undefined}
        aria-labelledby="vw-section-recent-title"
      >
        <SectionHeader
          id="vw-section-recent"
          title={t("タイムライン", "Timeline")}
          collapsed={layout.recentCollapsed}
          onToggle={() => update({ recentCollapsed: !layout.recentCollapsed })}
        />
        {!layout.recentCollapsed && (
          <div id="vw-section-recent" className="vw-section-body sb-nav-body">
            <RecentList client={client} currentName={currentName} onOpened={onOpened} />
          </div>
        )}
      </section>
    </div>
  );
}

function SectionHeader({
  id,
  title,
  collapsed,
  onToggle,
  children,
}: {
  id: string;
  title: string;
  collapsed: boolean;
  onToggle: () => void;
  children?: ComponentChildren;
}) {
  // 見出しの行全体を押せる。ボタンの当たり判定は行いっぱいに広げ（_vault_web_theme.scss の ::before）、
  // 右に置いたボタン（すべて展開）はその上に重ねるので、押しても開閉は起きない
  return (
    <div className="vw-section-header">
      <button
        type="button"
        id={`${id}-title`}
        className="vw-section-toggle"
        aria-expanded={!collapsed}
        aria-controls={collapsed ? undefined : id}
        onClick={onToggle}
      >
        {collapsed
          ? <ChevronRight size={14} aria-hidden="true" />
          : <ChevronDown size={14} aria-hidden="true" />}
        <span>{title}</span>
      </button>
      {children}
    </div>
  );
}

function useRecent(client: Client): { recent: RecentApi | undefined; state: RecentState | undefined } {
  const repo = client.bootConfig.githubRepo;
  const recent = repo
    ? recentLoader(repo, `${document.baseURI.replace(/\/*$/, "")}/api/gh`)
    : undefined;
  const [state, setState] = useState(recent?.state);
  useEffect(() => {
    if (!recent) return;
    setState(recent.state);
    const unsubscribe = recent.subscribe(() => setState(recent.state));
    void recent.refreshIfStale(REFRESH_AFTER_MS);
    // 同期が終わった（保存のあと、「最新の状態に更新」、別の端末の変更を読んだ）ら読み直す
    const synced = () => void recent.refresh();
    client.eventHook.addLocalListener(syncCompleteEvent, synced);
    return () => {
      unsubscribe();
      client.eventHook.removeLocalListener(syncCompleteEvent, synced);
    };
  }, [recent]);
  return { recent, state };
}

/** 「3分前」を、開いている間も1分ごとに進める */
function useNow(): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function RecentList({
  client,
  currentName,
  onOpened,
}: {
  client: Client;
  currentName?: string;
  onOpened?: () => void;
}) {
  const { recent, state } = useRecent(client);
  const now = useNow();
  if (!recent || !state) return null;
  const { entries, loading, failed, hasMore } = state;

  return (
    <>
      {entries.length > 0 && (
        <ul className="vw-recent-list">
          {entries.map((entry) => {
            const target = recentTarget(entry.path);
            const { name, folder } = recentLabel(entry.path);
            const date = new Date(entry.time);
            return (
              <li key={entry.path}>
                <a
                  className="sb-nav-row vw-recent-row"
                  href={target.split("/").map(encodeURIComponent).join("/")}
                  title={entry.path}
                  aria-current={currentName === target ? "page" : undefined}
                  onClick={(e) => {
                    // 新しいタブで開く操作は、ブラウザに任せる
                    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
                    e.preventDefault();
                    void editor.navigate(target).then(() => onOpened?.());
                  }}
                >
                  <span className="vw-recent-name">{name}</span>
                  {folder && <span className="vw-recent-folder">{folder}</span>}
                  <time
                    className="vw-recent-time"
                    dateTime={date.toISOString()}
                    title={date.toLocaleString(t("ja-JP", "en-US"))}
                  >
                    {relativeTime(entry.time, now)}
                  </time>
                </a>
              </li>
            );
          })}
        </ul>
      )}
      {failed ? (
        <div className="vw-recent-note">
          <span>{t("最新の変更を読み込めませんでした。", "Couldn't load recent changes.")}</span>
          <button type="button" className="vw-recent-button" onClick={() => void recent.refresh()}>
            {t("再試行", "Try again")}
          </button>
        </div>
      ) : loading && entries.length === 0 ? (
        <div className="vw-recent-note">{t("読み込み中…", "Loading…")}</div>
      ) : !loading && entries.length === 0 ? (
        <div className="vw-recent-note">{t("最近の変更はありません。", "No recent changes.")}</div>
      ) : hasMore ? (
        <button
          type="button"
          className="vw-recent-button vw-recent-more"
          disabled={loading}
          onClick={() => void recent.more()}
        >
          {loading ? t("読み込み中…", "Loading…") : t("さらに表示", "Show more")}
        </button>
      ) : null}
    </>
  );
}
