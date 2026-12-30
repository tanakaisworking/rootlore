// vault-web: コミット 1 件の変更ファイル（patch つき）を GitHub から取る。コミットは変わらないので、同じものは取り直さない
// （応答は immutable で、ブラウザのキャッシュにも乗る）。ホームのタイムラインとノートの編集履歴パネルが使う。
// 通信は既存の GET /repos/{owner}/{repo}/commits/{sha} だけ（Worker・デスクトップのどちらの口も、すでに通している）。

import { githubApiFetch } from "./vault_web_fetch.ts";
import { type CommitFile, toCommitFile } from "./vault_web_diff.ts";

type Fetch = typeof githubApiFetch;

/** 1 つのコミットで、パスを探して読むページ数の上限（100 件ずつ） */
const MAX_PAGES = 5;

export class CommitFetchError extends Error {
  constructor(readonly status: number) {
    super("commit: " + status);
  }
}

/** コミットの変更ファイル（最初の 100 件）。ホームの展開で使う */
export async function fetchCommitFiles(fetchApi: Fetch, apiBase: string, repoBase: string, sha: string): Promise<CommitFile[]> {
  const res = await fetchApi(apiBase, repoBase + "/commits/" + sha + "?per_page=100", { cache: "default" });
  if (!res.ok) throw new CommitFetchError(res.status);
  const body = (await res.json()) as { files?: Partial<CommitFile>[] };
  return (body.files ?? []).map(toCommitFile);
}

/** コミットの中から、1 つのファイルの変更を探す。変更が 100 件を超えるコミットは、見つかるか尽きるまでページを進める。無ければ undefined */
export async function fetchCommitFile(
  fetchApi: Fetch,
  apiBase: string,
  repoBase: string,
  sha: string,
  path: string,
): Promise<CommitFile | undefined> {
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await fetchApi(
      apiBase,
      repoBase + "/commits/" + sha + "?per_page=100" + (page > 1 ? "&page=" + page : ""),
      { cache: "default" },
      { redirectToLogin: false },
    );
    if (!res.ok) throw new CommitFetchError(res.status);
    const files = (((await res.json()) as { files?: Partial<CommitFile>[] }).files ?? []).map(toCommitFile);
    const found = files.find((f) => f.filename === path);
    if (found) return found;
    if (files.length < 100) return undefined;
  }
  return undefined;
}
