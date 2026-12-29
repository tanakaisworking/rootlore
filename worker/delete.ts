// ファイルの削除。読んだときの版（baseSha）と GitHub の今の版が同じときだけ消す（tree_edit.ts）。
// 間に誰か（AI など）が書き換えていたら、消さずに 409 を返す。消したファイルも GitHub の履歴には残る。
// 消してよい場所は file_rules.ts の isEditablePath。.obsidian/ の設定は、CLI の同期が obsidianConfig を付けたときだけ。
import { isEditablePath, parseObsidianConfig } from "./file_rules";
import { parseProvenance, type Provenance } from "./provenance";
import { ApiError, editTree, readJsonRequest } from "./tree_edit";
import type { Repo } from "./proxy";
import type { ShareSync } from "./share_sync";

export type DeleteRequest = { path: string; baseSha: string; provenance?: Provenance };

export function parseDeleteRequest(body: unknown): DeleteRequest | null {
  if (!body || typeof body !== "object") return null;
  const { path, baseSha, obsidianConfig: rawObsidian, provenance: rawProvenance } = body as Record<string, unknown>;
  const obsidianConfig = parseObsidianConfig(rawObsidian);
  if (obsidianConfig === null) return null;
  if (typeof path !== "string" || !isEditablePath(path, { obsidianConfig }) ||
    typeof baseSha !== "string" || !/^[a-f0-9]{40}$/.test(baseSha)) return null;
  const provenance = parseProvenance(rawProvenance);
  return { path, baseSha, ...(provenance ? { provenance } : {}) };
}

export function deleteFile(token: string, repo: Repo, branch: string, request: DeleteRequest): Promise<boolean> {
  return editTree(token, repo, branch, [request.path], ([found]) => {
    if (!found || found === "blocked" || found.type !== "blob" || found.sha !== request.baseSha) return null;
    return {
      message: `Rootlore: Delete ${request.path}`,
      changes: [{ path: request.path, mode: found.mode, type: "blob", sha: null }],
    };
  }, undefined, request.provenance);
}

export async function handleDelete(request: Request, token: string, repo: Repo, branch: string, sync?: ShareSync): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  const read = await readJsonRequest(request);
  if (read instanceof Response) return read;
  const target = parseDeleteRequest(read.body);
  if (!target) return new Response("Bad Request", { status: 400, headers });
  try {
    if (!(await deleteFile(token, repo, branch, target))) return Response.json({ error: "conflict" }, { status: 409, headers });
    sync?.deleted(target.path);
    return Response.json({ deleted: true }, { headers });
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return Response.json({ error: "refresh" }, { status: 401, headers });
    throw e;
  }
}
