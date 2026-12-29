// GitHub のファイルの並び（ツリー）を、確かめてから1回のコミットで書き換える。移動（move.ts）と削除（delete.ts）が使う。
// 本文の取得や再アップロードはせず、blob をそのまま付け替える（画像や実行属性も保つ）。
// 確かめた後に別のコミットが入ったら、それを取り込んでやり直す（force:false の fast-forward で上書きしない）。
import { githubHeaders } from "./github";
import { readLimitedText } from "./file_rules";
import { withTrailers, type Provenance } from "./provenance";
import type { Repo } from "./proxy";

/** 移動・削除してよい場所の決まりは file_rules.ts にある */
export { isEditablePath } from "./file_rules";

export type Entry = { path: string; sha: string; mode: string; type: string };
/** そのパスの今の状態。無ければ null、途中がファイルで辿れなければ "blocked" */
export type Found = Entry | null | "blocked";
export type TreeChange = { path: string; mode: string; type: "blob" | "tree"; sha: string | null };
/** 今の状態を見て、書き換える中身を決める。書き換えてはいけなければ null */
export type Plan = (found: Found[]) => { changes: TreeChange[]; message: string } | null;

export class ApiError extends Error {
  constructor(readonly status: number) { super(`GitHub tree edit: HTTP ${status}`); }
}

/**
 * plan が書き換えると決めたあと、送る前に呼ぶ（その時点の GitHub の状態で、書き換えてよいと分かっている）。投げても書き換えは続ける。
 * 移動で、移動先に残った公開を止めるために使う（worker/share_sync.ts）
 */
export type BeforeEdit = () => Promise<void>;

export async function editTree(token: string, repo: Repo, branch: string, paths: string[], plan: Plan, beforeEdit?: BeforeEdit, provenance?: Provenance): Promise<boolean> {
  const base = `https://api.github.com/repos/${repo.owner}/${repo.repo}/git`;
  async function api(path: string, method = "GET", body?: unknown): Promise<any> {
    const res = await fetch(base + path, {
      method,
      headers: { ...githubHeaders(token), "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new ApiError(res.status);
    return res.json();
  }
  const refPath = `/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`;
  const head = async (): Promise<string> => {
    const data = await api(refPath.replace("/refs/", "/ref/"));
    if (!/^[a-f0-9]{40}$/.test(data.object?.sha)) throw new Error("GitHub: no branch head");
    return data.object.sha;
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const oid = await head();
    const commit = await api(`/commits/${oid}`);
    const root = commit.tree?.sha;
    if (typeof root !== "string") throw new Error("GitHub: no commit tree");
    const trees = new Map<string, Entry[]>();
    async function entry(path: string): Promise<Found> {
      const parts = path.split("/");
      let sha = root;
      for (let i = 0; i < parts.length; i++) {
        if (!trees.has(sha)) {
          const tree = await api(`/trees/${sha}`);
          if (tree.truncated || !Array.isArray(tree.tree)) throw new Error("GitHub: incomplete tree");
          trees.set(sha, tree.tree);
        }
        const found = trees.get(sha)!.find((e) => e.path === parts[i]);
        if (!found) return null;
        if (i === parts.length - 1) return found;
        if (found.type !== "tree") return "blocked";
        sha = found.sha;
      }
      return null;
    }
    const found: Found[] = [];
    for (const path of paths) found.push(await entry(path));
    const decided = plan(found);
    if (!decided) return false;
    if (beforeEdit) await beforeEdit().catch(() => {});
    const tree = await api("/trees", "POST", { base_tree: root, tree: decided.changes });
    const next = await api("/commits", "POST", { message: withTrailers(decided.message, provenance), tree: tree.sha, parents: [oid] });
    try {
      await api(refPath, "PATCH", { sha: next.sha, force: false });
      return true;
    } catch (e) {
      if (!(e instanceof ApiError) || ![409, 422].includes(e.status)) throw e;
      if (await head() === oid) throw e;
      // 別ファイルの更新なら取り込んで再試行。対象が変われば次の plan で止まる。
    }
  }
  return false;
}

/** JSON を受け取る口の共通の入口（移動と削除）。読めない中身は body: null */
export async function readJsonRequest(request: Request): Promise<{ body: unknown } | Response> {
  const headers = { "Cache-Control": "no-store" };
  if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405, headers });
  if (!(request.headers.get("Content-Type") ?? "").toLowerCase().startsWith("application/json")) {
    return new Response("Unsupported Media Type", { status: 415, headers });
  }
  // 移動・削除の本文は小さい（4096 文字まで。前と同じ 400）。UTF-8 は1文字（UTF-16 の1単位）が最大3バイトなので、
  // バイトでは 3 倍まで読み、Content-Length がそれを超えるものは読まずに断る
  const text = await readLimitedText(request, 4096 * 3);
  if (text === "too-large" || text.length > 4096) return new Response("Bad Request", { status: 400, headers });
  try { return { body: JSON.parse(text) }; } catch { return { body: null }; }
}
