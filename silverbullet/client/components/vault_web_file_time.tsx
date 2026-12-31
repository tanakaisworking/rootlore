// vault-web: サイドバーのファイル名の右に出す、最終変更の相対時刻（今 / 5分 / 2時間 / 1日 …）。
// 描かれた行だけが時刻を頼む（閉じたフォルダの中身・画面の外の行は頼まない）。取れるまでは何も出さない。
// 24時間以内は控えめなアクセント色。正確な日時は title。読み上げでは繰り返さない（aria-hidden）。
// 置き場所と取得は vault_web_file_times_store.ts、文字の作り方は vault_web_file_times.ts

import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { Client } from "../client.ts";
import type { TreeNode } from "../../plug-api/ui/tree_model.ts";
import { exactTime, isFresh, repoPathOf, shortAge } from "../vault_web_file_times.ts";
import { fileTimes } from "../vault_web_file_times_store.ts";
import { fileTimeFormat, fileTimeFormatEvent, fileTimesEnabled, fileTimesSettingEvent } from "../vault_web_file_times_setting.ts";
import { recentLoader } from "../vault_web_recent.ts";
import { getHomeState, subscribeHome } from "../vault_web_home.ts";
import { parseTime } from "../vault_web_file_times.ts";
import { language } from "../vault_web_i18n.ts";

/** ツリーの行（TreeView の trailing）。フォルダだけの行には何も出さない */
export function renderFileTime(node: TreeNode): ComponentChildren {
  if (node.isFolder && !node.row) return null;
  const path = repoPathOf(node.row?.obj);
  return path ? <FileTime path={path} /> : null;
}

function FileTime({ path }: { path: string }) {
  const [, redraw] = useState(0);
  useEffect(() => fileTimes.subscribe(path, () => redraw((n) => n + 1)), [path]);
  const [format, setFormat] = useState(fileTimeFormat());
  useEffect(() => {
    const onFormat = () => setFormat(fileTimeFormat());
    globalThis.addEventListener(fileTimeFormatEvent, onFormat);
    return () => globalThis.removeEventListener(fileTimeFormatEvent, onFormat);
  }, []);
  const time = fileTimes.get(path);
  const enabled = fileTimes.enabled;
  useEffect(() => {
    if (enabled && time === undefined) fileTimes.want(path);
  }, [path, time, enabled]);
  if (!enabled) return null;
  const now = fileTimes.now();
  const text = shortAge(time, now, language, format);
  if (!text) return null;
  return (
    <span
      class={"vw-file-time" + (isFresh(time, now) ? " vw-file-time-fresh" : "")}
      title={exactTime(time, language)}
      aria-hidden="true"
    >
      {text}
    </span>
  );
}

/**
 * 左のサイドバーのファイル一覧が開いている間、時刻の置き場所をこのリポジトリに向け、通信なしで分かる時刻を流し込む。
 * - サイドバーの「最新」のコミット（保存・復元した直後を含む）と、ホームの履歴から
 * - 設定の「ファイル一覧に最終更新を表示」の切り替えをその場で受ける
 */
export function useFileTimes(client: Client, active: boolean): void {
  useEffect(() => {
    const repo = client.bootConfig.githubRepo;
    if (!active || !repo) return;
    const apiBase = `${document.baseURI.replace(/\/*$/, "")}/api/gh`;
    fileTimes.configure({ apiBase, owner: repo.owner, repo: repo.repo, branch: repo.branch });
    fileTimes.setEnabled(fileTimesEnabled());
    const onSetting = (e: Event) => {
      const on = (e as CustomEvent<boolean>).detail;
      fileTimes.setEnabled(typeof on === "boolean" ? on : fileTimesEnabled());
    };
    globalThis.addEventListener(fileTimesSettingEvent, onSetting);

    const recent = recentLoader(repo, apiBase);
    const fromRecent = () => {
      const { entries, loading, loaded } = recent.state;
      fileTimes.applyCommits(recent.commits(), loaded && !loading, entries);
    };
    const unsubscribeRecent = recent.subscribe(fromRecent);
    fromRecent();

    const fromHome = () => {
      const entries: { path: string; time: number }[] = [];
      for (const commit of getHomeState().timeline ?? []) {
        const time = parseTime(commit.committed ?? commit.date);
        if (time === undefined) continue;
        for (const path of commit.paths ?? []) entries.push({ path, time });
      }
      fileTimes.seed(entries);
    };
    const unsubscribeHome = subscribeHome(fromHome);
    fromHome();

    return () => {
      globalThis.removeEventListener(fileTimesSettingEvent, onSetting);
      unsubscribeRecent();
      unsubscribeHome();
    };
  }, [active, client]);
}

