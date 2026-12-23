// 公開機能が GitHub から読むもの（ノート1つ、画像、リポジトリの権限、ログインした人）。持ち主のトークンで、その人のリポジトリだけを読む。
// 書き込みはしない。GraphQL の query はここで組み立て、パスは変数で渡す（worker/commit.ts と同じ決まり）。

import { GitHubRateLimited, GitHubUnauthorized } from "./commit";
import { githubHeaders } from "./github";

const API = "https://api.github.com";

export type RepoAt = { owner: string; repo: string; branch: string };

/** GitHub の返事を確かめる。ログインし直し・利用上限は、呼び出し側が見分けられる例外にする */
function check(res: Response): void {
  if (res.status === 401) throw new GitHubUnauthorized();
  if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) throw new GitHubRateLimited();
}

type GqlBlob = { __typename?: string; oid: string; byteSize?: number; isBinary?: boolean; isTruncated?: boolean; text?: string | null } | null;

async function graphql(token: string, query: string, variables: Record<string, unknown>): Promise<Record<string, GqlBlob>> {
  const res = await fetch(API + "/graphql", {
    method: "POST",
    headers: { ...githubHeaders(token), "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  check(res);
  if (!res.ok) throw new Error("GitHub GraphQL: " + res.status);
  const body = (await res.json()) as {
    data?: { repository?: Record<string, GqlBlob> | null } | null;
    errors?: { type?: string; message?: string }[];
  };
  if (!body.data && body.errors?.some((e) => e.type === "RATE_LIMITED")) throw new GitHubRateLimited();
  if (!body.data?.repository) throw new Error("GitHub GraphQL: repository is not readable");
  return body.data.repository;
}

/** ブランチのパスにあるファイルを、expression（"ブランチ:パス"）で探す GraphQL の断片と変数 */
function objectFields(repo: RepoAt, paths: string[], fields: string) {
  const declarations = paths.map((_, i) => "$e" + i + ": String!").join(", ");
  const selections = paths.map((_, i) => "o" + i + ": object(expression: $e" + i + ") { __typename oid ... on Blob { " + fields + " } }").join("\n");
  const variables: Record<string, unknown> = { owner: repo.owner, name: repo.repo };
  paths.forEach((path, i) => (variables["e" + i] = repo.branch + ":" + path));
  return {
    query: "query($owner: String!, $name: String!, " + declarations + ") { repository(owner: $owner, name: $name) {\n" + selections + "\n} }",
    variables,
  };
}

/** blob の本文（REST）。GraphQL が途中で切った大きなファイルにも使う */
export async function readBlobBytes(token: string, repo: RepoAt, oid: string, max: number): Promise<Uint8Array | "too-large" | null> {
  if (!/^[0-9a-f]{40}$/.test(oid)) return null;
  const res = await fetch(API + "/repos/" + encodeURIComponent(repo.owner) + "/" + encodeURIComponent(repo.repo) + "/git/blobs/" + oid, {
    headers: { ...githubHeaders(token), Accept: "application/vnd.github.raw+json" },
  });
  check(res);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error("GitHub blob: " + res.status);
  const length = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(length) && length > max) {
    await res.body?.cancel();
    return "too-large";
  }
  // 大きさの分からない返事も、上限を超えたところで読むのをやめる
  const reader = res.body!.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel();
      return "too-large";
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
}

/** ノート1つの本文と版。無ければ null */
export async function readNoteAt(token: string, repo: RepoAt, path: string): Promise<{ oid: string; text: string } | null> {
  const { query, variables } = objectFields(repo, [path], "byteSize isBinary isTruncated text");
  const blob = (await graphql(token, query, variables)).o0;
  if (!blob || blob.__typename !== "Blob" || blob.isBinary) return null;
  if (blob.isTruncated || blob.text === null || blob.text === undefined) {
    const bytes = await readBlobBytes(token, repo, blob.oid, 2 * 1024 * 1024);
    if (!bytes || bytes === "too-large") return null;
    return { oid: blob.oid, text: new TextDecoder().decode(bytes) };
  }
  return { oid: blob.oid, text: blob.text };
}

/** パスにあるファイルの版（blob SHA）と大きさ。無いパスは入らない */
export async function lookupBlobs(token: string, repo: RepoAt, paths: string[]): Promise<Map<string, { oid: string; size: number }>> {
  const found = new Map<string, { oid: string; size: number }>();
  if (paths.length === 0) return found;
  const { query, variables } = objectFields(repo, paths, "byteSize");
  const result = await graphql(token, query, variables);
  paths.forEach((path, i) => {
    const blob = result["o" + i];
    if (blob && blob.__typename === "Blob") found.set(path, { oid: blob.oid, size: blob.byteSize ?? 0 });
  });
  return found;
}

/** そのリポジトリで、この人にできること。読めない（見つからない）ときは null */
export async function repoAccess(token: string, repo: { owner: string; repo: string }): Promise<"push" | "read" | null> {
  const res = await fetch(API + "/repos/" + encodeURIComponent(repo.owner) + "/" + encodeURIComponent(repo.repo), { headers: githubHeaders(token) });
  check(res);
  if (res.status === 404 || res.status === 403) return null;
  if (!res.ok) throw new Error("GitHub repo: " + res.status);
  const body = (await res.json()) as { permissions?: { push?: boolean; admin?: boolean; maintain?: boolean } };
  const p = body.permissions;
  return p?.push || p?.admin || p?.maintain ? "push" : "read";
}

/** ログインしている人の GitHub のユーザー ID とログイン名 */
export async function githubUser(token: string): Promise<{ id: string; login: string }> {
  const res = await fetch(API + "/user", { headers: githubHeaders(token) });
  check(res);
  if (!res.ok) throw new Error("GitHub user: " + res.status);
  const body = (await res.json()) as { id?: number; login?: string };
  if (typeof body.id !== "number" || !body.login) throw new Error("GitHub user: unexpected answer");
  return { id: String(body.id), login: body.login };
}

