// ファイルとフォルダの移動。blob や tree をそのまま付け替える（tree_edit.ts）。
// フォルダは、コミットする時点の中身（tree）を丸ごと付け替える。直前に中のファイルが書き換えられていても、その変更ごと移る
// （読んだときの版を突き合わせる必要がない）。中のファイルの数に関係なく1回のコミットになる。
// 動かしてよい場所は file_rules.ts の isEditablePath（削除と同じ）。.obsidian/ の設定は、CLI の同期が obsidianConfig を付けたときだけ。
import { isEditablePath, parseObsidianConfig } from "./file_rules";
import { parseProvenance, type Provenance } from "./provenance";
import { ApiError, editTree, readJsonRequest, type BeforeEdit } from "./tree_edit";
import type { Repo } from "./proxy";
import type { ShareSync } from "./share_sync";

export type MoveRequest =
  | { source: string; destination: string; baseSha: string; folder?: false; provenance?: Provenance }
  | { source: string; destination: string; folder: true; provenance?: Provenance };

/** 移動できる場所の決まりは file_rules.ts の isEditablePath（削除と同じ） */
export const isMovablePath = isEditablePath;

export function parseMoveRequest(body: unknown): MoveRequest | null {
  if (!body || typeof body !== "object") return null;
  const { source, destination, baseSha, folder, obsidianConfig: rawObsidian, provenance: rawProvenance } = body as Record<string, unknown>;
  const provenance = parseProvenance(rawProvenance);
  const obsidianConfig = parseObsidianConfig(rawObsidian);
  if (obsidianConfig === null) return null;
  const editable = (path: string) => isEditablePath(path, { obsidianConfig });
  if (typeof source !== "string" || typeof destination !== "string" ||
    !editable(source) || !editable(destination) || source === destination ||
    destination.startsWith(`${source}/`) || source.startsWith(`${destination}/`)) return null;
  if (folder === true) {
    // フォルダごとの移動は、隠しフォルダ（.obsidian/ を含む）には使えない
    if (!isEditablePath(source) || !isEditablePath(destination)) return null;
    return { source, destination, folder: true, ...(provenance ? { provenance } : {}) };
  }
  if (typeof baseSha !== "string" || !/^[a-f0-9]{40}$/.test(baseSha)) return null;
  return { source, destination, baseSha, ...(provenance ? { provenance } : {}) };
}

export function moveFile(token: string, repo: Repo, branch: string, move: MoveRequest, beforeEdit?: BeforeEdit): Promise<boolean> {
  return editTree(token, repo, branch, [move.source, move.destination], ([source, destination]) => {
    if (move.folder) {
      if (!source || source === "blocked" || source.type !== "tree" || destination !== null) return null;
      return {
        message: `Rootlore: Move ${move.source}/ → ${move.destination}/`,
        changes: [
          { path: move.source, mode: "040000", type: "tree", sha: null },
          { path: move.destination, mode: "040000", type: "tree", sha: source.sha },
        ],
      };
    }
    if (!source || source === "blocked" || source.type !== "blob" || source.sha !== move.baseSha || destination !== null) return null;
    return {
      message: `Rootlore: Move ${move.source} → ${move.destination}`,
      changes: [
        { path: move.source, mode: source.mode, type: "blob", sha: null },
        { path: move.destination, mode: source.mode, type: "blob", sha: source.sha },
      ],
    };
  }, beforeEdit, move.provenance);
}

export async function handleMove(request: Request, token: string, repo: Repo, branch: string, sync?: ShareSync): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  const read = await readJsonRequest(request);
  if (read instanceof Response) return read;
  const move = parseMoveRequest(read.body);
  if (!move) return new Response("Bad Request", { status: 400, headers });
  try {
    // 移動先には、移動を送る時点で何も無い（無ければ move.ts の plan が断る）。そこに残った公開は、送る前に止める
    const before = sync && (() => sync.beforeMove(move.destination, move.folder === true));
    if (!(await moveFile(token, repo, branch, move, before))) return Response.json({ error: "conflict" }, { status: 409, headers });
    // 公開の付け替えは、返事の前に済ませる（待つ時間には上限がある。worker/share_sync.ts）
    await sync?.moved(move.source, move.destination, move.folder === true);
    return Response.json({ moved: true }, { headers });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return Response.json({ error: "refresh" }, { status: 401, headers });
    throw e;
  }
}
