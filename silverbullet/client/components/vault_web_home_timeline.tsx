// vault-web: ホームの「最近の更新」。近い時間の同じ書き手のコミットを 1 つの塊にして出し、展開すると個別のコミットを見られる。
// 塊の見出しに、来歴バッジ（経路・書き手・モデル。書き手の自己申告）を小さく添える。
// 取得は vault_web_home.ts（一覧は軽いメタデータだけ。ファイルの差分は展開したコミットだけ取る）、まとめ方は vault_web_timeline.ts。
import { useMemo, useState } from "preact/hooks";
import type { Client } from "../client.ts";
import { encodePageURI, type Path } from "@silverbulletmd/silverbullet/lib/ref";
import { t } from "../vault_web_i18n.ts";
import { CommitDiff } from "./vault_web_diff.tsx";
import {
  type CommitFiles,
  type CommitFile,
  dateFormat,
  getRepo,
  type HomeState,
  loadCommitFiles,
  loadMore,
  selectDay,
  statusLabel,
} from "../vault_web_home.ts";
import {
  badgeLabel,
  cleanFolders,
  defaultPrefs,
  groupSessions,
  matchesWriter,
  mergeTimeline,
  readPrefs,
  type SessionGroup,
  shouldFold,
  type TimelineCommit,
  type TimelinePrefs,
  type WriterFilter,
  writePrefs,
} from "../vault_web_timeline.ts";

/** 1 つの塊で、閉じているときに名前を出すノートの数。ほかは「ほか○件」 */
const NOTES_SHOWN = 3;

const timeFormat = new Intl.DateTimeFormat(t("ja-JP", "en-US"), { hour: "2-digit", minute: "2-digit" });
const dayLabelFormat = new Intl.DateTimeFormat(t("ja-JP", "en-US"), {
  year: "numeric",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

const isMarkdown = (path: string) => /\.md$/i.test(path);

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

const Note = ({ children }: { children: string }) => <p className="vw-home-note">{children}</p>;

export function RecentUpdates({ client, state }: { client: Client; state: HomeState }) {
  const repo = getRepo();
  const [prefs, setPrefs] = useState<TimelinePrefs>(() => (repo ? readPrefs(storage(), repo) : defaultPrefs()));
  const [filter, setFilter] = useState<WriterFilter>("all");
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const update = (next: TimelinePrefs) => {
    setPrefs(next);
    if (repo) writePrefs(storage(), repo, next);
  };
  const toggle = (id: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const source = state.day
    ? state.dayCommits
    : state.timeline === undefined || state.timeline === null
    ? state.timeline
    : mergeTimeline(state.timeline, state.extra ?? [], Infinity);
  const groups = useMemo(
    () => (source ? groupSessions(source.filter((c) => matchesWriter(c, filter))) : []),
    [source, filter],
  );

  return (
    <div className="vw-timeline">
      <Toolbar filter={filter} onFilter={setFilter} prefs={prefs} onPrefs={update} />
      {state.day && (
        <p className="vw-timeline-day">
          <span>
            {t(
              dayLabelFormat.format(new Date(state.day)) + "（UTC）の更新だけを表示中",
              "Showing updates on " + dayLabelFormat.format(new Date(state.day)) + " (UTC)",
            )}
          </span>
          <button type="button" className="vw-home-link-button" onClick={() => void selectDay(undefined)}>
            {t("全期間に戻す", "Show all")}
          </button>
        </p>
      )}
      {source === undefined ? (
        <Note>{t("読み込み中…", "Loading…")}</Note>
      ) : source === null ? (
        <Note>
          {state.day
            ? t("この日の更新を取得できませんでした。", "Couldn't load updates for this day.")
            : t(
              "更新履歴を取得できませんでした。サイドバーの「最新の状態に更新」から再度お試しください。",
              "Couldn't load recent updates. Try again with Refresh from GitHub in the sidebar.",
            )}
        </Note>
      ) : source.length === 0 ? (
        <Note>
          {state.day ? t("この日の更新はありません。", "No updates on this day.") : t("更新履歴はまだありません。", "No updates yet.")}
        </Note>
      ) : groups.length === 0 ? (
        <Note>{t("この書き手の更新はありません。", "No updates from this kind of writer.")}</Note>
      ) : (
        <ol className="vw-home-commits">
          {groups.map((g) => (
            <GroupItem
              key={g.id}
              client={client}
              group={g}
              folded={shouldFold(g, prefs.folders)}
              badges={prefs.badges}
              open={open}
              toggle={toggle}
              files={state.files}
            />
          ))}
        </ol>
      )}
      {!state.day && source && source.length >= 100 && !state.moreDone && (
        <button
          type="button"
          className="vw-home-link-button vw-timeline-more"
          disabled={state.moreLoading}
          onClick={() => void loadMore()}
        >
          {state.moreLoading ? t("読み込み中…", "Loading…") : t("さらに表示", "Show more")}
        </button>
      )}
    </div>
  );
}

function Toolbar(
  { filter, onFilter, prefs, onPrefs }: {
    filter: WriterFilter;
    onFilter: (f: WriterFilter) => void;
    prefs: TimelinePrefs;
    onPrefs: (p: TimelinePrefs) => void;
  },
) {
  const options: [WriterFilter, string][] = [
    ["all", t("すべて", "All")],
    ["human", t("人", "People")],
    ["ai", "AI"],
  ];
  return (
    <div className="vw-timeline-toolbar">
      <div
        className="vw-timeline-filter"
        role="group"
        aria-label={t("書き手", "Writer")}
        title={t(
          "書き手の記録（来歴）が無い更新は「すべて」にだけ出ます",
          "Updates without a recorded writer appear only under All",
        )}
      >
        {options.map(([value, label]) => (
          <button
            key={value}
            type="button"
            className="vw-home-link-button"
            aria-pressed={filter === value}
            onClick={() => onFilter(value)}
          >
            {label}
          </button>
        ))}
      </div>
      <details className="vw-timeline-settings">
        <summary>{t("表示の設定", "Display options")}</summary>
        <label className="vw-timeline-check">
          <input
            type="checkbox"
            checked={prefs.badges}
            onChange={(e) => onPrefs({ ...prefs, badges: (e.target as HTMLInputElement).checked })}
          />
          {t("書き手のバッジを表示", "Show writer badges")}
        </label>
        <label className="vw-timeline-folders">
          {t("1 行に畳むフォルダ（1 行に 1 つ。この端末だけの設定）", "Folders to fold into one line (one per line, this device only)")}
          <textarea
            rows={4}
            value={prefs.folders.join("\n")}
            onChange={(e) =>
              onPrefs({ ...prefs, folders: (e.target as HTMLTextAreaElement).value.split("\n") })}
            onBlur={() => onPrefs({ ...prefs, folders: cleanFolders(prefs.folders) })}
          />
        </label>
        <button
          type="button"
          className="vw-home-link-button"
          onClick={() => onPrefs({ ...prefs, folders: defaultPrefs().folders })}
        >
          {t("畳むフォルダを初期値に戻す", "Reset folded folders")}
        </button>
      </details>
    </div>
  );
}

function Badge({ commit }: { commit: Pick<TimelineCommit, "via" | "actor" | "model"> }) {
  const label = badgeLabel(commit);
  if (!label) return null;
  const ai = commit.via === "mcp" || (!!commit.actor && commit.actor !== "human");
  return (
    <span
      className="vw-timeline-badge"
      data-kind={ai ? "ai" : "human"}
      title={t("書き手が報告した情報です", "Reported by the writer")}
    >
      {label}
    </span>
  );
}

function whenOf(group: SessionGroup): string {
  if (group.newest - group.oldest < 60_000) return dateFormat.format(new Date(group.newest));
  const start = dateFormat.format(new Date(group.oldest));
  const sameDay = new Date(group.newest).toDateString() === new Date(group.oldest).toDateString();
  const end = sameDay ? timeFormat.format(new Date(group.newest)) : dateFormat.format(new Date(group.newest));
  return start + "–" + end;
}

function NoteLinks({ client, paths, limit }: { client: Client; paths: string[]; limit: number }) {
  const ordered = [...paths.filter(isMarkdown), ...paths.filter((p) => !isMarkdown(p))];
  const shown = ordered.slice(0, limit);
  const rest = ordered.length - shown.length;
  return (
    <div className="vw-home-files">
      {shown.map((path) => {
        const note = isMarkdown(path);
        const name = note ? path.slice(0, -3) : path;
        const base = name.slice(name.lastIndexOf("/") + 1);
        if (!note) return <span key={path} title={path}>{base}</span>;
        return (
          <a
            key={path}
            href={encodePageURI(name)}
            title={path}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey) return;
              e.preventDefault();
              void client.navigate({ path: path as Path });
            }}
          >
            {base}
          </a>
        );
      })}
      {rest > 0 && <span className="vw-home-file-more">{t("ほか" + rest + "件", "+" + rest + " more")}</span>}
    </div>
  );
}

function GroupItem(
  { client, group, folded, badges, open, toggle, files }: {
    client: Client;
    group: SessionGroup;
    folded: boolean;
    badges: boolean;
    open: Set<string>;
    toggle: (id: string) => void;
    files: HomeState["files"];
  },
) {
  const expanded = open.has(group.id);
  const count = group.commits.length;
  const folding = folded && !expanded;
  const title = group.commits[0]!.title || t("（コメントなし）", "(no message)");
  const countLabel = t(count + "件の更新", count + (count === 1 ? " update" : " updates"));
  const notesLabel = group.notes === undefined
    ? undefined
    : t("ノート" + group.notes + "件", group.notes + (group.notes === 1 ? " note" : " notes"));
  const summary = [count > 1 || folding ? countLabel : undefined, notesLabel].filter(Boolean).join(t("・", " · "));
  return (
    <li className="vw-home-commit vw-timeline-group" data-folded={folding ? "true" : undefined}>
      <div className="vw-home-commit-line">
        <span className="vw-home-commit-date">{whenOf(group)}</span>
        <span className="vw-home-commit-title" title={title}>
          {folding ? t("取り込み・作業用の更新", "Import / working updates") : title}
        </span>
        <button
          type="button"
          className="vw-home-link-button vw-timeline-toggle"
          aria-expanded={expanded}
          onClick={() => toggle(group.id)}
        >
          {expanded ? t("閉じる", "Close") : t("詳細", "Details")}
        </button>
      </div>
      <div className="vw-timeline-meta">
        {group.author && <span className="vw-timeline-author">{group.author}</span>}
        {badges && <Badge commit={group} />}
        {summary && <span className="vw-timeline-counts">{summary}</span>}
      </div>
      {!expanded && !folded && group.paths && group.paths.length > 0 && (
        <NoteLinks client={client} paths={group.paths} limit={NOTES_SHOWN} />
      )}
      {expanded && (
        <ol className="vw-timeline-commits">
          {group.commits.map((c) => (
            <CommitRow key={c.sha} client={client} commit={c} files={files?.[c.sha]} />
          ))}
        </ol>
      )}
    </li>
  );
}

function CommitRow({ client, commit, files }: { client: Client; commit: TimelineCommit; files: CommitFiles | undefined }) {
  // 変更の行数は、ここを押したときだけ取る（閉じている間は取らない）
  const [showFiles, setShowFiles] = useState(false);
  const when = commit.date ? dateFormat.format(new Date(commit.date)) : "";
  return (
    <li className="vw-timeline-commit">
      <div className="vw-home-commit-line">
        <span className="vw-home-commit-date">{when}</span>
        <span className="vw-home-commit-title" title={commit.title}>
          {commit.title || t("（コメントなし）", "(no message)")}
        </span>
        <button
          type="button"
          className="vw-home-link-button vw-timeline-toggle"
          aria-expanded={showFiles}
          onClick={() => {
            setShowFiles(!showFiles);
            if (!showFiles) void loadCommitFiles(commit.sha);
          }}
        >
          {showFiles ? t("変更を隠す", "Hide changes") : t("変更を見る", "Show changes")}
        </button>
      </div>
      {!showFiles && commit.paths && <NoteLinks client={client} paths={commit.paths} limit={6} />}
      {showFiles && <FileList client={client} files={files} />}
    </li>
  );
}

function FileList({ client, files }: { client: Client; files: CommitFiles | undefined }) {
  if (files === undefined || files === "loading") return <Note>{t("読み込み中…", "Loading…")}</Note>;
  if (files === "error") return <Note>{t("変更を取得できませんでした。", "Couldn't load the changes.")}</Note>;
  if (files.length === 0) return <Note>{t("変更したファイルはありません。", "No changed files.")}</Note>;
  return (
    <ul className="vw-timeline-files">
      {files.map((f) => <FileRow key={f.filename} client={client} file={f} />)}
    </ul>
  );
}

/** 1 つのファイル。「差分を見る」は、展開したときに取り済みの patch をそのまま出す（追加の通信はしない） */
function FileRow({ client, file: f }: { client: Client; file: CommitFile }) {
  const [showDiff, setShowDiff] = useState(false);
  const note = isMarkdown(f.filename) && f.status !== "removed";
  const label = statusLabel[f.status] ?? f.status;
  return (
    <li>
      {note
        ? (
          <a
            href={encodePageURI(f.filename.slice(0, -3))}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey) return;
              e.preventDefault();
              void client.navigate({ path: f.filename as Path });
            }}
          >
            {f.filename}
          </a>
        )
        : <span>{f.status === "removed" ? <s>{f.filename}</s> : f.filename}</span>}
      <span className="vw-timeline-stat">
        {label}
        {t("・", " · ")}
        <span className="vw-timeline-add">+{f.additions}</span> <span className="vw-timeline-del">−{f.deletions}</span>
        {" "}
        <button
          type="button"
          className="vw-home-link-button vw-timeline-toggle"
          aria-expanded={showDiff}
          onClick={() => setShowDiff(!showDiff)}
        >
          {showDiff ? t("差分を隠す", "Hide diff") : t("差分を見る", "Show diff")}
        </button>
      </span>
      {showDiff && <div className="vw-timeline-diff"><CommitDiff file={f} /></div>}
    </li>
  );
}

