// リモートの MCP（worker/mcp.ts）が使う、ノートの読み出し。
// ログインした本人の GitHub のトークンで、その人が選んだリポジトリだけを読む。本文は返すだけで、Worker には残さない。
//
// 道具の中身（どのファイルをノートとみなすか、探し方、点数の付け方、返す形）はデスクトップ版の
// desktop/src-tauri/src/mcp.js と同じにしている。AI から見て、どちらにつないでも同じに使えるように。片方を変えたら、もう片方も変える。

import { githubHeaders } from "./github";
import { blobsGraphQL, MAX_BLOBS, type Repo } from "./proxy";

const API = "https://api.github.com";
/** GraphQL で本文をまとめて取るときに、同時に投げる数。3,400件の vault で14回になるので、待ち時間を数回分に縮める */
const CONCURRENT_BATCHES = 5;

export type NotesRepo = Repo & { branch: string };

/** GitHub がトークンを受け付けなかった（取り消された、など）。AI にはログインし直しを頼む */
export class GitHubUnauthorized extends Error {}

/** AI に見せてよい失敗（ノートが無い、リポジトリを読めない、など）。message はそのまま返す */
export class NotesError extends Error {}

type Note = { name: string; sha: string };
type TreeEntry = { path: string; type: string; sha: string };
type GqlBlob = { text: string | null; isBinary: boolean; isTruncated: boolean } | null;

async function github(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { ...githubHeaders(token), ...(init.headers as Record<string, string> | undefined) },
  });
  if (res.status === 401) throw new GitHubUnauthorized("GitHub rejected the token");
  // 利用上限（1時間あたり。検索は呼ぶたびに本文を取り直すので当たりうる）。アクセス権の問題と取り違えさせない
  if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) {
    throw new NotesError("GitHub の利用上限に達しました。しばらく待ってから、もう一度試してください。");
  }
  return res;
}

function repoPath({ owner, repo }: Repo): string {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
}

/** ノートとして扱うファイル。画面（client/spaces/github_space_primitives.ts）と同じく隠しフォルダは除き、デスクトップ版と同じく Library/ も除く */
function isNote(path: string): boolean {
  return (
    path.endsWith(".md") &&
    !path.startsWith("Library/") &&
    !path.split("/").some((segment) => segment.startsWith("."))
  );
}

async function notes(token: string, repo: NotesRepo): Promise<Note[]> {
  const res = await github(token, `${repoPath(repo)}/git/trees/${encodeURIComponent(repo.branch)}?recursive=1`);
  if (res.status === 403 || res.status === 404 || res.status === 409) {
    // App が外された、リポジトリやブランチが無い、空のリポジトリ
    throw new NotesError(
      `${repo.owner}/${repo.repo} のノートを読めません。GitHub で Rootlore にこのリポジトリへのアクセスを許可しているか確かめ、ログインし直してください。`,
    );
  }
  if (!res.ok) throw new Error(`GitHub tree failed: ${res.status}`);
  const { tree } = (await res.json()) as { tree: TreeEntry[] };
  return tree.filter((e) => e.type === "blob" && isNote(e.path)).map((e) => ({ name: e.path, sha: e.sha }));
}

/** 1件の本文（REST）。GraphQL が途中で切った大きなファイル（512KB 超）にも使う */
async function blobText(token: string, repo: NotesRepo, sha: string): Promise<string> {
  const res = await github(token, `${repoPath(repo)}/git/blobs/${sha}`, {
    headers: { Accept: "application/vnd.github.raw+json" },
  });
  if (!res.ok) throw new Error(`GitHub blob failed: ${res.status}`);
  return new TextDecoder().decode(await res.arrayBuffer());
}

/** 本文をまとめて取る（画面と同じく GraphQL で250件ずつ）。返すのは SHA → 本文 */
async function blobTexts(token: string, repo: NotesRepo, shas: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(shas)];
  const batches: string[][] = [];
  for (let i = 0; i < unique.length; i += MAX_BLOBS) batches.push(unique.slice(i, i + MAX_BLOBS));
  const texts = new Map<string, string>();
  const run = async (batch: string[]) => {
    const res = await github(token, "/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(blobsGraphQL({ shas: batch }, repo)),
    });
    if (!res.ok) throw new Error(`GitHub GraphQL failed: ${res.status}`);
    const body = (await res.json()) as { data?: { repository?: Record<string, GqlBlob> | null } };
    const found = body.data?.repository;
    if (!found) throw new Error("GitHub GraphQL returned no repository");
    for (const [i, sha] of batch.entries()) {
      const blob = found[`b${i}`];
      if (!blob || blob.isBinary) continue;
      texts.set(sha, blob.isTruncated || blob.text === null ? await blobText(token, repo, sha) : blob.text);
    }
  };
  for (let i = 0; i < batches.length; i += CONCURRENT_BATCHES) {
    await Promise.all(batches.slice(i, i + CONCURRENT_BATCHES).map(run));
  }
  return texts;
}

export async function listNotes(token: string, repo: NotesRepo, { prefix = "", limit = 500 }: { prefix?: string; limit?: number } = {}) {
  const list = (await notes(token, repo)).filter((n) => n.name.startsWith(prefix)).map((n) => n.name);
  return { total: list.length, notes: list.slice(0, limit) };
}

export async function readNote(token: string, repo: NotesRepo, { path }: { path?: string }) {
  if (!path) throw new NotesError("path を指定してください（例: 0_AgentBrain/INDEX.md）");
  const name = path.endsWith(".md") ? path : path + ".md";
  const note = (await notes(token, repo)).find((n) => n.name === name);
  if (!note) throw new NotesError("ノートが見つかりません: " + name);
  return { path: name, text: await blobText(token, repo, note.sha) };
}

export async function searchNotes(
  token: string,
  repo: NotesRepo,
  { query, limit = 20, prefix = "" }: { query?: string; limit?: number; prefix?: string },
) {
  const words = String(query || "").toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) throw new NotesError("query を指定してください");
  const started = Date.now();
  const list = (await notes(token, repo)).filter((n) => n.name.startsWith(prefix));
  const texts = await blobTexts(token, repo, list.map((n) => n.sha));
  const results: { path: string; score: number; hits: { line: number; text: string }[] }[] = [];
  for (const note of list) {
    const text = texts.get(note.sha);
    if (text === undefined) continue;
    const hay = (note.name + "\n" + text).toLowerCase();
    if (!words.every((w) => hay.includes(w))) continue;
    const hits: { line: number; text: string }[] = [];
    text.split("\n").forEach((line, n) => {
      const l = line.toLowerCase();
      if (words.some((w) => l.includes(w)) && hits.length < 3) hits.push({ line: n + 1, text: line.slice(0, 200) });
    });
    const score = words.reduce(
      (s, w) => s + (note.name.toLowerCase().includes(w) ? 5 : 0) + hay.split(w).length - 1,
      0,
    );
    results.push({ path: note.name, score, hits });
  }
  results.sort((a, b) => b.score - a.score);
  return { total: results.length, scanned: list.length, ms: Date.now() - started, results: results.slice(0, limit) };
}
