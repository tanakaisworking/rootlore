// vault-web: ノートの「この版に戻す」。選んだ過去のコミットの時点の本文を取り、いまの版の上に新しいコミットとして保存する。
// 履歴は消さない（強制 push も、巻き戻しもしない。戻した内容も 1 回の普通の保存として履歴に残る）。
// 本文の取り方は、すでに通している経路だけ。/commits/{sha} のファイル一覧からその時点の blob SHA を読み、git/blobs/{sha} で本文を取る
// （Worker とデスクトップ（アプリ・トークン直）のどちらでも同じ）。保存は /api/gh/commit（来歴 via=web/app, actor=human は githubApiFetch が添える）。
// いまの版から変わっていたら（baseSha が合わない）、まとめずに止める。戻す操作が、ほかの人の編集を黙って混ぜないように。

import { githubApiFetch } from "./vault_web_fetch.ts";
import { base64, type Base, readBlob, SaveError } from "./vault_web_save.ts";
import { fetchCommitFile } from "./vault_web_commit_files.ts";
import { recordRecentChange } from "./vault_web_recent.ts";
import { reportException } from "./vault_web_error_reports.ts";
import { t } from "./vault_web_i18n.ts";

type Fetch = typeof githubApiFetch;
type Repo = { owner: string; repo: string; branch: string };

export type RestoreFailure =
  /** ログインが切れた */
  | "login"
  /** 別のタブで開くリポジトリが切り替わった */
  | "other-repo"
  /** その版ではこのノートが無い（削除された版・見つからない） */
  | "missing"
  /** UTF-8 のテキストではない */
  | "not-utf8"
  /** いまの版が、読んだあとに変わった */
  | "changed"
  /** すでにその内容になっている */
  | "same"
  | "failed";

export class RestoreError extends Error {
  constructor(readonly code: RestoreFailure, readonly detail?: unknown) {
    super("restore: " + code);
  }
}

/** コミットメッセージの 1 行目（Worker の上限 200 字・制御文字なし）。例「Rootlore: Restore 買い物メモ to a1b2c3d」 */
export function restoreMessage(path: string, sha: string): string {
  const name = path.split("/").pop()!.replace(/\.md$/, "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  const short = Array.from(name).slice(0, 80).join("");
  return "Rootlore: Restore " + (short || "note") + " to " + sha.slice(0, 7);
}

export type RestoreDeps = {
  apiBase: string;
  repo: Repo;
  path: string;
  /** 戻す先のコミット */
  sha: string;
  /** いまの GitHub 上の版。ノートが無ければ null */
  readCurrent: () => Promise<Base | null>;
  fetchApi?: Fetch;
};

/** 本文を取って、新しいコミットとして保存する。保存したコミット後のファイルの blob SHA を返す */
export async function restoreVersion({ apiBase, repo, path, sha, readCurrent, fetchApi = githubApiFetch }: RestoreDeps): Promise<string> {
  const file = await fetchCommitFile(fetchApi, apiBase, "/repos/" + repo.owner + "/" + repo.repo, sha, path).catch((e) => {
    if ((e as { status?: number }).status === 401) throw new RestoreError("login");
    throw new RestoreError("failed", e);
  });
  if (!file || file.status === "removed" || !file.sha) throw new RestoreError("missing");
  const current = await readCurrent();
  if (current && current.sha === file.sha) throw new RestoreError("same");
  let text: string;
  try {
    text = await readBlob(apiBase, repo, file.sha, fetchApi);
  } catch (e) {
    if (e instanceof SaveError && e.message === "login") throw new RestoreError("login");
    if (e instanceof SaveError && e.message === "not-utf8") throw new RestoreError("not-utf8");
    throw new RestoreError("failed", e);
  }
  const res = await fetchApi(
    apiBase,
    "/commit",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files: [{ path, content: base64(text), baseSha: current?.sha ?? null }], message: restoreMessage(path, sha) }),
    },
    { redirectToLogin: false },
  );
  if (res.status === 401) throw new RestoreError("login");
  if (res.status === 412) throw new RestoreError("other-repo");
  if (res.status === 409) throw new RestoreError("changed");
  if (!res.ok) throw new RestoreError("failed", new Error("restore commit: " + res.status));
  const body = (await res.json().catch(() => ({}))) as { files?: { path: string; sha: string }[] };
  const saved = body.files?.find((f) => f.path === path)?.sha;
  if (!saved) throw new RestoreError("failed", new Error("restore commit: no sha"));
  recordRecentChange(path);
  return saved;
}

/** 確認ダイアログの文。いつ・誰の版に戻すか、履歴が消えないこと、未保存の変更があれば上書きされることを書く */
export function confirmText({ when, who, unsaved }: { when: string; who?: string; unsaved: boolean }): string {
  const by = who ? t("（" + who + "）", " (" + who + ")") : "";
  const base = t(
    when + by + "の版に戻しますか？\n履歴は消えません。戻した内容は、新しい保存として履歴に残ります。",
    "Restore the version from " + when + by + "?\nNo history is deleted. The restored content is saved as a new entry in the history.",
  );
  // 警告は先頭に置く（本文に埋もれないように）。改行は .sb-prompt > label の white-space: pre-line で保たれる
  return unsaved
    ? t(
      "⚠ 保存していない変更があります。戻すと、その変更は失われます。",
      "⚠ You have unsaved changes. Restoring will discard them.",
    ) + "\n\n" + base
    : base;
}

/** 失敗の理由を、利用者に見せる文にする */
export function failureText(code: RestoreFailure): string {
  switch (code) {
    case "login":
      return t("ログインし直してから、もう一度試してください。", "Sign in again, then try again.");
    case "other-repo":
      return t("別のタブで、開くリポジトリが切り替わりました。ページを再読み込みしてください。", "Another tab opened a different repository. Reload this page.");
    case "missing":
      return t("この版にはこのノートが見つからないため、戻せません。", "This note doesn't exist in that version, so it can't be restored.");
    case "not-utf8":
      return t("この版は UTF-8 のテキストではないため、ここでは戻せません。", "That version isn't UTF-8 text, so it can't be restored here.");
    case "changed":
      return t("ノートが先に更新されました。履歴を開き直して、もう一度試してください。", "The note was updated in the meantime. Reopen the history and try again.");
    case "same":
      return t("すでにこの版と同じ内容です。", "The note already matches this version.");
    default:
      return t("戻せませんでした。もう一度試してください。", "Couldn't restore. Please try again.");
  }
}

export type RestoreHost = {
  apiBase: string;
  repo: Repo;
  path: string;
  /** 保存していない変更があるか */
  hasUnsaved: () => boolean;
  /** 保存の途中か */
  isSaving: () => boolean;
  confirm: (message: string) => Promise<boolean>;
  readCurrent: () => Promise<Base | null>;
  /** 保存したあと、エディタの本文と履歴を最新にする */
  afterRestore: () => Promise<void>;
  notify: (message: string, kind?: "error") => void;
  fetchApi?: Fetch;
};

/** 「この版に戻す」の全体。確認 → 取得・保存 → 画面の更新。戻したら true */
export async function restoreFromHistory(
  host: RestoreHost,
  target: { sha: string; when: string; who?: string },
): Promise<boolean> {
  if (host.isSaving()) {
    host.notify(t("保存が終わってから、もう一度試してください。", "Wait for the save to finish, then try again."), "error");
    return false;
  }
  const ok = await host.confirm(confirmText({ when: target.when, who: target.who, unsaved: host.hasUnsaved() }));
  if (!ok) return false;
  try {
    await restoreVersion({
      apiBase: host.apiBase,
      repo: host.repo,
      path: host.path,
      sha: target.sha,
      readCurrent: host.readCurrent,
      ...(host.fetchApi ? { fetchApi: host.fetchApi } : {}),
    });
  } catch (e) {
    // 想定内の理由（ログイン切れ・先に更新された、など）は送らず、想定外の失敗だけエラー収集へ送る
    if (!(e instanceof RestoreError) || e.code === "failed") reportException(e instanceof RestoreError ? (e.detail ?? e) : e);
    host.notify(failureText(e instanceof RestoreError ? e.code : "failed"), "error");
    return false;
  }
  try {
    await host.afterRestore();
    host.notify(t("この版に戻しました。", "Restored this version."));
  } catch (e) {
    reportException(e);
    host.notify(
      t("戻しましたが、表示の更新を完了できませんでした。再読み込みしてください。", "Restored, but couldn't refresh the view. Reload the page."),
      "error",
    );
  }
  return true;
}
