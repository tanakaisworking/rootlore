// リモートの MCP（worker/mcp.ts）が使う、ノートの読み書き。
// ログインした本人の GitHub のトークンで、その人が選んだリポジトリだけを読む。本文は返すだけで、Worker には残さない。
// 書き込み（writeNote）は、画面の保存（/api/gh/commit）と同じ commitFiles を通す。読んだときの版（sha）から変わっていたら書かない。
//
// どのファイルをノートとみなすかは、デスクトップ版の desktop/src-tauri/src/mcp.js と同じにしている（片方を変えたら、もう片方も変える）。
// 探し方・点数の付け方は mcp.js とは別で、CLI（cli/src/rank.rs）と同じ式を worker/search_rank.ts に置く。
// 道具の形（Web 版は rootlore_exec の1つ、デスクトップ版は3つ）と書き込みは Web 版だけ。

import {
  base64Of,
  type BeforeSend,
  commitFiles,
  commitHeadline,
  GitHubRateLimited,
  GitHubUnauthorized as CommitUnauthorized,
  isWritablePath,
  NothingSaved,
  parseCommitRequest,
} from "./commit";
import { githubHeaders } from "./github";
import { lastEdit, parseHistory, type HistoryEntry } from "./history";
import { parseProvenance } from "./provenance";
import { blobsGraphQL, datesGraphQL, historyGraphQL, MAX_BLOBS, MAX_DATES, type Repo } from "./proxy";
import { analyze, type Found, rank, round2, searchTerms } from "./search_rank";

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
    throw new NotesError(RATE_LIMITED);
  }
  return res;
}

const RATE_LIMITED = "GitHub の利用上限に達しました。しばらく待ってから、もう一度試してください。";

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
  const { tree, truncated } = (await res.json()) as { tree: TreeEntry[]; truncated?: boolean };
  // 一覧が途中で切れたら、無いノートを「無い」と答えてしまう（画面も同じ場合は止める）
  if (truncated) throw new NotesError("GitHub から返ったファイルの一覧が途中で切れています。リポジトリのファイルが多すぎます。");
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

/**
 * 本文をまとめて取り（画面と同じく GraphQL で250件ずつ）、取れたものから visit に渡す。
 * 渡し終えた本文は持ち続けない（大きな Vault でも、Worker のメモリに全部を載せない）
 */
async function eachNoteText(token: string, repo: NotesRepo, list: Note[], visit: (note: Note, text: string) => void) {
  const batches: Note[][] = [];
  for (let i = 0; i < list.length; i += MAX_BLOBS) batches.push(list.slice(i, i + MAX_BLOBS));
  const run = async (batch: Note[]) => {
    const shas = [...new Set(batch.map((n) => n.sha))];
    const res = await github(token, "/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(blobsGraphQL({ shas }, repo)),
    });
    if (!res.ok) throw new Error(`GitHub GraphQL failed: ${res.status}`);
    const body = (await res.json()) as {
      data?: { repository?: Record<string, GqlBlob> | null } | null;
      errors?: { type?: string }[];
    };
    // GraphQL の利用上限は 200 のまま errors で返る
    if (body.errors?.some((e) => e.type === "RATE_LIMITED")) throw new NotesError(RATE_LIMITED);
    const found = body.data?.repository;
    if (!found) throw new Error("GitHub GraphQL returned no repository");
    const texts = new Map<string, string>();
    for (const [i, sha] of shas.entries()) {
      const blob = found[`b${i}`];
      if (!blob || blob.isBinary) continue;
      texts.set(sha, blob.isTruncated || blob.text === null ? await blobText(token, repo, sha) : blob.text);
    }
    for (const note of batch) {
      const text = texts.get(note.sha);
      if (text !== undefined) visit(note, text);
    }
  };
  for (let i = 0; i < batches.length; i += CONCURRENT_BATCHES) {
    await Promise.all(batches.slice(i, i + CONCURRENT_BATCHES).map(run));
  }
}

export async function listNotes(token: string, repo: NotesRepo, { prefix = "", limit = 500 }: { prefix?: string; limit?: number } = {}) {
  const list = (await notes(token, repo)).filter((n) => n.name.startsWith(prefix)).map((n) => n.name);
  return { total: list.length, notes: list.slice(0, limit) };
}

/** read が返す履歴の件数（直近） */
export const READ_HISTORY = 5;

/**
 * ノートの履歴（新しい順）。そのパスに触れたコミットだけで、名前を変える前の履歴は含まない。
 * 取れなければ undefined（種類だけ記録する。パスや本文は記録しない）
 */
export async function noteHistory(token: string, repo: NotesRepo, path: string, first: number): Promise<HistoryEntry[] | undefined> {
  const skipped = (reason: string) => {
    console.warn(JSON.stringify({ stage: "read-history", reason }));
    return undefined;
  };
  try {
    const query = historyGraphQL({ path, branch: repo.branch, first }, repo);
    if (!query) return skipped("bad request");
    const res = await github(token, "/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(query),
    });
    if (!res.ok) return skipped(`http ${res.status}`);
    const body = (await res.json()) as { errors?: { type?: string }[] };
    if (body.errors?.some((e) => e.type === "RATE_LIMITED")) return skipped("rate limited");
    return parseHistory(body) ?? skipped("no history");
  } catch (e) {
    return skipped(e instanceof NotesError ? "rate limited" : e instanceof GitHubUnauthorized ? "unauthorized" : "fetch failed");
  }
}

export async function readNote(token: string, repo: NotesRepo, { path }: { path?: string }) {
  if (!path) throw new NotesError("path を指定してください（例: 0_AgentBrain/INDEX.md）");
  const name = path.endsWith(".md") ? path : path + ".md";
  const note = (await notes(token, repo)).find((n) => n.name === name);
  if (!note) throw new NotesError("ノートが見つかりません: " + name);
  const [text, history] = await Promise.all([blobText(token, repo, note.sha), noteHistory(token, repo, name, READ_HISTORY)]);
  // sha は書き換えるとき（writeNote）に渡す版。来歴は書き手の自己申告で、取れなくても読みは成功させる
  return history
    ? { path: name, sha: note.sha, text, lastEdit: lastEdit(history) ?? null, history }
    : { path: name, sha: note.sha, text, provenanceUnavailable: true };
}

/** 書き込みの結果が分からない（GitHub に届いたあとで失敗したかもしれない）。AI に繰り返させず、読んで確かめさせる */
export class WriteUnknown extends Error {}

/**
 * ノートを1つ作る・書き換える。sha が無ければ新しいノート（もうあれば書かない）、あれば読んだときの版からの書き換え。
 * どちらも GitHub 上の今の版と比べ、違えば上書きせずに NotesError で今の版を返す。消す・名前を変えることはしない
 */
export async function writeNote(
  token: string,
  repo: NotesRepo,
  { path, text, sha, model }: { path: string; text: string; sha?: string | null; model?: string },
  beforeSend?: BeforeSend,
  /** 来歴の書き手。OAuth に登録された AI アプリの名前（worker/mcp_auth.ts）。無ければ付けない */
  actor?: string,
) {
  const name = path.endsWith(".md") ? path : path + ".md";
  // Idea.MD のような指定に .md を足すと、別のノート（Idea.MD.md）を作ってしまう
  if (/\.md$/i.test(path) && !path.endsWith(".md")) {
    throw new NotesError(`Note paths end in lowercase .md. Nothing was saved; write to ${path.slice(0, -3)}.md instead.`);
  }
  // 読めるノート（isNote）と、画面が保存できる場所（isWritablePath）の両方に当たるものだけ。隠しフォルダや Library/ には書かない
  if (!isNote(name) || !isWritablePath(name)) {
    throw new NotesError(`Can't write to ${name}. Use a Markdown path inside the repository, outside hidden folders and Library/.`);
  }
  // 履歴で AI の書き込みと分かるように、コミットの見出しに (MCP) を付ける。見出しの上限（UTF-16 で200）に収まるよう、
  // 文字を割らずに後ろから削る
  let base = commitHeadline([name]);
  while (base.length > 194) base = Array.from(base).slice(0, -1).join("");
  const headline = `${base.trim()} (MCP)`;
  const request = parseCommitRequest({
    files: [{ path: name, content: base64Of(text), baseSha: sha ?? null }],
    message: headline,
  });
  if (!request) throw new NotesError("The note is too large to save (the limit is 1 MB).");
  // 来歴（コミットメッセージの trailer）。model は AI の自己申告で、不正な値は捨てる。経路 mcp はここだけが付ける
  const provenance = parseProvenance({ via: "mcp", actor, model }, { allowMcp: true });
  if (provenance) request.provenance = provenance;
  let outcome;
  try {
    outcome = await commitFiles(token, repo, repo.branch, request, beforeSend);
  } catch (e) {
    if (e instanceof CommitUnauthorized) throw new GitHubUnauthorized("GitHub rejected the token");
    // 利用上限の断りは、コミットの前に返る（何も保存されていない）
    if (e instanceof GitHubRateLimited) throw new NotesError(RATE_LIMITED);
    if (e instanceof NothingSaved) throw e;
    throw new WriteUnknown(e instanceof Error ? e.message : String(e), { cause: e });
  }
  if (outcome.status === "conflict") {
    const current = outcome.conflicts[0]?.sha ?? null;
    if (!sha) {
      throw new NotesError(`${name} already exists (sha ${current}). Nothing was saved. Read it, then write with that sha to change it.`);
    }
    if (!current) {
      throw new NotesError(`${name} no longer exists; it was deleted or moved. Nothing was saved. Write without sha to create it again.`);
    }
    throw new NotesError(
      `${name} changed after you read it (now sha ${current}). Nothing was saved. Read it again, apply your change to the new text, and write with the new sha.`,
    );
  }
  return { path: name, sha: outcome.files[0]!.sha, commit: outcome.commit, created: !sha };
}

/** 新しい順のとき、更新日を調べる候補の数（関連順の上位から） */
export const DATE_CANDIDATES = 100;
/** 更新日を調べる GraphQL を同時に投げる数 */
const CONCURRENT_DATES = 4;

/**
 * ノートの最終更新日（そのノートに触れた最後のコミットの日時）。ファイルの日時や同期の時刻は使わない。
 * 取れなかったノートは結果に入れない。どんな失敗でも検索そのものは返す（失敗の種類だけ記録する。パスや本文は記録しない）
 */
export async function noteDates(token: string, repo: NotesRepo, paths: string[]): Promise<Map<string, string>> {
  const dates = new Map<string, string>();
  // Worker が受け付けない名前（制御文字、1024 文字超）が混ざると、同じ束の 50 件が全部断られる。その名前だけ日付なしにする
  paths = paths.filter((p) => p.length > 0 && p.length <= 1024 && !/[\u0000-\u001f]/.test(p));
  const batches: string[][] = [];
  for (let i = 0; i < paths.length; i += MAX_DATES) batches.push(paths.slice(i, i + MAX_DATES));
  const skipped = (reason: string) => console.warn(JSON.stringify({ stage: "search-dates", reason }));
  const run = async (batch: string[]) => {
    try {
      const res = await github(token, "/graphql", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(datesGraphQL({ paths: batch, branch: repo.branch }, repo)),
      });
      if (!res.ok) return skipped(`http ${res.status}`);
      const body = (await res.json()) as {
        data?: { repository?: { object?: Record<string, { nodes?: { committedDate?: string }[] }> | null } | null } | null;
        errors?: { type?: string }[];
      };
      if (body.errors?.some((e) => e.type === "RATE_LIMITED")) return skipped("rate limited");
      const found = body.data?.repository?.object;
      if (!found) return skipped("no history");
      batch.forEach((path, i) => {
        const date = found[`h${i}`]?.nodes?.[0]?.committedDate;
        if (date) dates.set(path, date);
      });
    } catch (e) {
      skipped(e instanceof NotesError ? "rate limited" : e instanceof GitHubUnauthorized ? "unauthorized" : "fetch failed");
    }
  };
  for (let i = 0; i < batches.length; i += CONCURRENT_DATES) {
    await Promise.all(batches.slice(i, i + CONCURRENT_DATES).map(run));
  }
  return dates;
}

export type SearchSort = "relevance" | "new";

export async function searchNotes(
  token: string,
  repo: NotesRepo,
  { query, limit = 20, prefix = "", sort = "relevance" }: { query?: string; limit?: number; prefix?: string; sort?: SearchSort },
) {
  const terms = searchTerms(String(query || ""));
  if (terms.length === 0) throw new NotesError("query を指定してください");
  const started = Date.now();
  const list = (await notes(token, repo)).filter((n) => n.name.startsWith(prefix));
  const found: Found[] = [];
  let totalLen = 0;
  await eachNoteText(token, repo, list, (note, text) => {
    const a = analyze(note.name, text, terms);
    totalLen += a.len;
    if (a.found) found.push(a.found);
  });
  // 当たった語の数、BM25 と題名・場所の加点の順。同点はノートの場所の順（本文が届いた順は一定でない）
  const ranked = rank(found, list.length, totalLen, terms.length);
  const total = ranked.length;
  const byNew = sort === "new";
  const pool = ranked.slice(0, byNew ? DATE_CANDIDATES : limit);
  const dates = await noteDates(token, repo, pool.map((r) => r.found.path));
  if (byNew) {
    // 更新日が取れなかったものは最後に（関連順のまま）
    pool.sort((a, b) => (dates.get(b.found.path) ?? "").localeCompare(dates.get(a.found.path) ?? ""));
  }
  const results = pool.slice(0, limit).map((r) => {
    const updated = dates.get(r.found.path);
    return { path: r.found.path, score: round2(r.score), matched: r.matched, ...(updated ? { updated } : {}), hits: r.found.hits };
  });
  return {
    total,
    ...(total > results.length ? { more: total - results.length } : {}),
    sort,
    ...(byNew ? { sorted_among: pool.length } : {}),
    dated: dates.size,
    scanned: list.length,
    ms: Date.now() - started,
    results,
  };
}
