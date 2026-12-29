import { sync } from "@silverbulletmd/silverbullet/syscalls";
import type { Client } from "./client.ts";
import { hasUnsavedEdit } from "./vault_web_inline_edit.ts";
import { githubApiFetch } from "./vault_web_fetch.ts";
import { gitBlobSha, hasDraftsUnder, listDrafts } from "./vault_web_save.ts";
import { otherRepoMessage, t } from "./vault_web_i18n.ts";
import { parsePageMetaLastModified } from "./lib/page_meta.ts";
import { notFoundError } from "@silverbulletmd/silverbullet/constants";
import type { Path } from "@silverbulletmd/silverbullet/lib/ref";
import type { CommandHook } from "./plugos/hooks/command.ts";
import { shortcutKeys } from "./vault_web_shortcuts.ts";

export const moveConflictMessage = () => t(
  "最新版と衝突するため移動を一時停止しました",
  "Move paused because it conflicts with the latest version.",
);

let moving = false;
/** フォルダの移動は sha を持たない（中身ごと付け替えるので、版を突き合わせない。worker/move.ts） */
type Move = { source: string; destination: string; sha: string } | { source: string; destination: string; folder: true };
const histories = new WeakMap<Client, { undo: Move[]; redo: Move[] }>();
function historyFor(client: Client) {
  let history = histories.get(client);
  if (!history) { history = { undo: [], redo: [] }; histories.set(client, history); }
  return history;
}

export function registerVaultMoveCommands(client: Client, hook: CommandHook) {
  if (!client.bootConfig.githubRepo) return;
  hook.registerCommand({ name: "Vault: Undo move", ...shortcutKeys("Vault: Undo move"), run: () => undoVaultMove(client) });
  hook.registerCommand({ name: "Vault: Redo move", ...shortcutKeys("Vault: Redo move"), run: () => redoVaultMove(client) });
  hook.registerCommand({ name: renameNoteCommand, run: () => renameCurrentNote(client) });
}

/** ノートのタイトルを押したとき（components/top_bar.tsx）。同じフォルダの中で名前だけ変える */
export const renameNoteCommand = "Vault: Rename note";

/** 名前を変えた後の場所。フォルダと拡張子はそのまま。使えない名前や、変わらない名前なら undefined */
export function renamedPath(path: string, name: string): string | undefined {
  const slash = path.lastIndexOf("/");
  const folder = path.slice(0, slash + 1);
  const file = path.slice(slash + 1);
  const dot = file.lastIndexOf(".");
  const ext = dot > 0 ? file.slice(dot) : "";
  let base = name.trim();
  if (ext && base.toLowerCase().endsWith(ext.toLowerCase())) base = base.slice(0, -ext.length).trim();
  if (!base || base.startsWith(".") || /[\/\\:\u0000-\u001f\u007f]/.test(base)) return undefined;
  const next = folder + base + ext;
  return next === path ? undefined : next;
}

async function renameCurrentNote(client: Client): Promise<void> {
  const path = client.currentPath();
  if (!path || path.startsWith("Library/")) return;
  const file = path.slice(path.lastIndexOf("/") + 1);
  const dot = file.lastIndexOf(".");
  const current = dot > 0 ? file.slice(0, dot) : file;
  const name = await client.ui.prompt(t("新しい名前", "New name"), current);
  if (name === undefined || name.trim() === current) return;
  const next = renamedPath(path, name);
  if (!next) {
    client.ui.flashNotification(t("名前を確認してください。空の名前、「.」で始まる名前、/ を含む名前は使えません。", "Check the name. Empty names, names starting with a dot, and names with / aren't allowed."), "error");
    return;
  }
  await moveVaultFile(client, path, next, client.currentPageMeta()?.lastModified);
}

export function undoVaultMove(client: Client): Promise<boolean> {
  return replayMove(client, "undo");
}
export function redoVaultMove(client: Client): Promise<boolean> {
  return replayMove(client, "redo");
}

async function replayMove(client: Client, direction: "undo" | "redo"): Promise<boolean> {
  const history = historyFor(client);
  const move = history[direction].at(-1);
  if (!move || moving) return false;
  const source = direction === "undo" ? move.destination : move.source;
  const destination = direction === "undo" ? move.source : move.destination;
  const replayed = () => {
    history[direction].pop();
    history[direction === "undo" ? "redo" : "undo"].push(move);
  };
  if ("folder" in move) return performFolderMove(client, source, destination, replayed);
  return performMove(client, source, destination, undefined, move.sha, replayed);
}

/** GitHubが受け付けるまで、一覧も手元のファイルも動かさない。 */
export async function moveVaultFile(client: Client, source: string, destination: string, lastModified?: string | number): Promise<boolean> {
  return performMove(client, source, destination, lastModified, undefined, (sha) => {
    const history = historyFor(client);
    history.undo.push({ source, destination, sha });
    history.redo.length = 0;
  });
}

/** フォルダ（末尾の / なし）を中身ごと移す。GitHub では1回のコミットになる */
export async function moveVaultFolder(client: Client, source: string, destination: string): Promise<boolean> {
  return performFolderMove(client, source, destination, () => {
    const history = historyFor(client);
    history.undo.push({ source, destination, folder: true });
    history.redo.length = 0;
  });
}

/** 新しい名前を付けたフォルダの場所。親のフォルダはそのまま。使えない名前や、変わらない名前なら undefined */
export function renamedFolder(folder: string, name: string): string | undefined {
  const parent = folder.slice(0, folder.lastIndexOf("/") + 1);
  const base = name.trim();
  if (!base || base.startsWith(".") || /[\/\\:\u0000-\u001f\u007f]/.test(base)) return undefined;
  const next = parent + base;
  return next === folder ? undefined : next;
}

async function performFolderMove(client: Client, source: string, destination: string, onCommit: () => void): Promise<boolean> {
  const repo = client.bootConfig.githubRepo;
  if (!repo || moving) return false;
  const current = client.currentPath();
  const inside = (folder: string) => !!current && current.startsWith(`${folder}/`);
  if ((inside(source) || inside(destination)) && hasUnsavedEdit(client, current)) {
    client.ui.flashNotification(t("未保存の変更があるノートがあるフォルダは移動できません。保存するかキャンセルしてから移動してください。", "A note in this folder has unsaved changes. Save or cancel them before moving the folder."), "error");
    return false;
  }
  if (hasDraftsUnder(repo, source) || hasDraftsUnder(repo, destination)) {
    client.ui.flashNotification(t("フォルダの中に下書きがあるため移動できません。保存または破棄してから移動してください。", "A file in this folder has a draft. Save or discard it before moving the folder."), "error");
    return false;
  }
  moving = true;
  let committed = false;
  try {
    client.ui.flashNotification(t("フォルダを移動しています…", "Moving folder…"));
    const res = await githubApiFetch(`${document.baseURI.replace(/\/*$/, "")}/api/gh`, "/move", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source, destination, folder: true }),
    }, { redirectToLogin: false });
    if (res.status === 409) {
      client.ui.flashNotification(t("移動先に同じ名前があるか、フォルダが見つからないため移動しませんでした。最新の状態に更新して確かめてください。", "Didn't move the folder: the destination already has that name, or the folder wasn't found. Refresh from GitHub and check."), "error");
      return false;
    }
    if (res.status === 412) {
      client.ui.flashNotification(otherRepoMessage(), "error");
      return false;
    }
    if (!res.ok) throw new Error(`Move folder HTTP ${res.status}`);
    committed = true;
    onCommit();
    await sync.performSpaceSync();
    if (current && inside(source)) await client.navigate({ path: (destination + current.slice(source.length)) as Path });
    client.ui.flashNotification(t("フォルダを移動しました。", "Folder moved."));
    return true;
  } catch (e) {
    client.ui.flashNotification(committed
      ? t("移動しましたが、表示を更新できませんでした。再読み込みしてください。", "Moved, but couldn't refresh the view. Please reload.")
      : t("移動の完了を確認できませんでした。最新の状態に更新して確認してください。", "Couldn't confirm the move. Refresh from GitHub to check."), "error");
    client.reportError(e, "move folder");
    return false;
  } finally {
    moving = false;
  }
}

async function performMove(client: Client, source: string, destination: string, lastModified: string | number | undefined, expectedSha: string | undefined, onCommit: (sha: string) => void): Promise<boolean> {
  const repo = client.bootConfig.githubRepo;
  if (!repo || moving) return false;
  if (hasUnsavedEdit(client, source) || hasUnsavedEdit(client, destination)) {
    client.ui.flashNotification(t("未保存の変更があるノートは移動できません。保存するかキャンセルしてから移動してください。", "This note has unsaved changes. Save or cancel them before moving it."), "error");
    return false;
  }
  if ([source, destination].some((path) => listDrafts({ repo, path }).length > 0)) {
    client.ui.flashNotification(t("下書きがあるため移動できません。保存または破棄してから移動してください。", "Save or discard the draft before moving this file."), "error");
    return false;
  }
  moving = true;
  let committed = false;
  try {
    client.ui.flashNotification(t("移動しています…", "Moving…"));
    const { data, meta } = await client.space.spacePrimitives.readFile(source);
    const expected = typeof lastModified === "string" ? parsePageMetaLastModified(lastModified) : lastModified;
    if (expected !== undefined && expected !== meta.lastModified) {
      client.ui.flashNotification(moveConflictMessage(), "error");
      return false;
    }
    const baseSha = await gitBlobSha(data);
    if (expectedSha !== undefined && expectedSha !== baseSha) {
      client.ui.flashNotification(moveConflictMessage(), "error");
      return false;
    }
    const res = await githubApiFetch(`${document.baseURI.replace(/\/*$/, "")}/api/gh`, "/move", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source, destination, baseSha }),
    }, { redirectToLogin: false });
    if (res.status === 409) {
      client.ui.flashNotification(moveConflictMessage(), "error");
      return false;
    }
    if (res.status === 412) {
      client.ui.flashNotification(otherRepoMessage(), "error");
      return false;
    }
    if (!res.ok) throw new Error(`Move HTTP ${res.status}`);
    committed = true;
    // 表示の同期に失敗してもGitHubの移動は成立済み。取り消し履歴をここで確定する。
    onCommit(baseSha);
    await sync.performSpaceSync();
    if (client.currentPath() === source) await client.navigate({ path: destination as Path });
    client.ui.flashNotification(t("移動しました。", "Moved."));
    return true;
  } catch (e) {
    if (e instanceof Error && e.message === notFoundError.message) {
      client.ui.flashNotification(moveConflictMessage(), "error");
      return false;
    }
    client.ui.flashNotification(committed
      ? t("移動しましたが、表示を更新できませんでした。再読み込みしてください。", "Moved, but couldn't refresh the view. Please reload.")
      : t("移動の完了を確認できませんでした。最新の状態に更新して確認してください。", "Couldn't confirm the move. Refresh from GitHub to check."), "error");
    client.reportError(e, "move file");
    return false;
  } finally {
    moving = false;
  }
}
