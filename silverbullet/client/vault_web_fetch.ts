// vault-web: Worker の /api/gh を呼ぶ。アクセストークンが切れていたら、/.auth/refresh で更新して1回だけやり直す。
// Service Worker と画面のどちらからも使う。

type AuthError = "refresh" | "login" | undefined;

async function authError(res: Response): Promise<AuthError> {
  if (res.status !== 401) return undefined;
  const body = (await res.clone().json().catch(() => ({}))) as {
    error?: string;
  };
  return body.error === "refresh" || body.error === "login"
    ? body.error
    : undefined;
}

let localLock: Promise<unknown> = Promise.resolve();

/**
 * refresh token は1回しか使えないので、更新は同時に1つだけ。
 * 画面・Service Worker・別のタブで共有するため Web Locks を使う（使えない環境ではこの中だけで順番にする）
 */
function withRefreshLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (locks) return locks.request("vault-web-refresh", fn);
  const run = localLock.then(fn, fn);
  localLock = run.catch(() => undefined);
  return run;
}

/**
 * ログイン画面の URL。ノート（/v/ の下）を開いていれば、ログインのあとにそこへ戻るよう ?return= に添える。
 * 戻し先として使ってよいかは Worker が確かめる（worker/return_to.ts）。ここでは場所を渡すだけ
 * page に "/.auth/login" を渡すと、ログイン画面を飛ばして GitHub の認可からやり直す（セッションが切れた画面のボタン）
 */
export function loginUrl(href: string | undefined, page: "/.auth" | "/.auth/login" = "/.auth"): string {
  let url: URL;
  try {
    url = new URL(href ?? "");
  } catch {
    return page;
  }
  if (!url.pathname.startsWith("/v/") || url.pathname === "/v/") return page;
  const back = url.pathname + url.hash;
  // Worker が戻し先として受け付ける長さ（worker/return_to.ts の MAX_LENGTH）を超えるなら付けない（URL が長すぎて開けなくなる）
  if (back.length > 4096) return page;
  return `${page}?return=${encodeURIComponent(back)}`;
}

/**
 * トークンの更新の口。ログインの口は根にだけある（worker/index.ts）ので、apiBase が /v/api/gh でも根の /.auth/refresh を指す。
 * apiBase が相対なら、根からの相対で返す
 */
export function refreshUrl(apiBase: string): string {
  try {
    return new URL("/.auth/refresh", apiBase).href;
  } catch {
    return "/.auth/refresh";
  }
}

/**
 * 更新の口に届かなかったことを知らせる先。画面だけが設定する（vault_web_error_reports.ts の startErrorReports）。
 * Service Worker のバンドルに Sentry を入れないため、ここからは読み込まない
 */
let refreshFailureReporter: ((e: Error) => void) | undefined;

export function setRefreshFailureReporter(report: ((e: Error) => void) | undefined): void {
  refreshFailureReporter = report;
}

/** セッションが切れた。開いている画面をログイン画面へ移す。ログインのあとは、開いていたノートに戻る */
function goToLogin() {
  const self = globalThis as any;
  if (typeof self.window !== "undefined") {
    self.location.assign(loginUrl(self.location.href));
    return;
  }
  // Service Worker から: 管理している画面をすべて移す
  self.clients
    ?.matchAll({ type: "window" })
    .then((clients: any[]) => {
      for (const client of clients) client.navigate?.(loginUrl(client.url));
    })
    .catch(() => undefined);
}

/**
 * 書き込み（/commit・/move・/delete）に添える、この画面が開いているリポジトリ（owner/repo）。
 * 別のタブでリポジトリを切り替えると、Cookie のセッションは新しいほうを指す。古いタブからの書き込みが
 * 新しいリポジトリに入らないよう、Worker が照合する（worker/index.ts。違えば 412 {error:"repo"}）
 */
export const repoHeader = "X-Rootlore-Repo";

function expectedRepo(path: string): string | undefined {
  if (path !== "/commit" && path !== "/move" && path !== "/delete") return undefined;
  const repo = (globalThis as any).client?.bootConfig?.githubRepo as { owner: string; repo: string } | null | undefined;
  return repo ? `${repo.owner}/${repo.repo}` : undefined;
}

/**
 * 書き込みに添える来歴の経路（Worker の worker/provenance.ts）。デスクトップアプリの画面なら app、ブラウザなら web。
 * 書き手（actor）は Worker が human にする。Service Worker からは画面の判定ができないので web にする（そこから書き込みはしない）
 */
export function writeVia(): "app" | "web" {
  return (globalThis as any).__TAURI_INTERNALS__ ? "app" : "web";
}

/** 書き込み（/commit・/move・/delete）の JSON の本文に provenance を足す。JSON でない本文や、すでにある本文はそのまま */
export function withProvenance(path: string, init: RequestInit): RequestInit {
  if (path !== "/commit" && path !== "/move" && path !== "/delete") return init;
  if (typeof init.body !== "string") return init;
  try {
    const body = JSON.parse(init.body);
    if (!body || typeof body !== "object" || Array.isArray(body) || "provenance" in body) return init;
    return { ...init, body: JSON.stringify({ ...body, provenance: { via: writeVia() } }) };
  } catch {
    return init;
  }
}

/** apiBase は `<origin>/api/gh` か `<origin>/v/api/gh` */
export async function githubApiFetch(
  apiBase: string,
  path: string,
  init: RequestInit = {},
  // 画面で直した本文を保存しているときは、ログイン画面へ移らない（移ると、直した本文がなくなる）。呼んだ側が 401 を見て知らせる
  { redirectToLogin = true }: { redirectToLogin?: boolean } = {},
): Promise<Response> {
  init = withProvenance(path, init);
  const expected = expectedRepo(path);
  if (expected) {
    const headers = new Headers(init.headers);
    headers.set(repoHeader, expected);
    init = { ...init, headers };
  }
  const send = () =>
    fetch(`${apiBase}${path}`, {
      // tree の ETag は呼ぶ側で管理する。変わらないもの（commit）は呼ぶ側で cache を指定する
      cache: "no-store",
      ...init,
      credentials: "same-origin",
    });
  let res = await send();
  let error = await authError(res);
  if (error === "refresh") {
    res = await withRefreshLock(async () => {
      // 待っている間に、別のタブや Service Worker が更新を済ませていることがある
      const retry = await send();
      if ((await authError(retry)) !== "refresh") return retry;
      const refreshed = await fetch(refreshUrl(apiBase), {
        method: "POST",
        credentials: "same-origin",
      }).catch(() => undefined);
      // 更新できた（Worker は 204 を返す）ときだけやり直す
      if (refreshed?.status === 204) return send();
      if (refreshed && (await authError(refreshed)) === "login") return refreshed;
      // 更新できなかった。401 {error:"refresh"} は Worker が GitHub に届かなかったなど一時的なもので、通信の失敗と同じく次の呼び出しでまた試す。
      // それ以外（HTML や 404 など）は更新の口に届いていない。報告して後から分かるようにする。
      // どれも 401 {error:"refresh"} のまま返し、呼んだ側に「更新できていない」と分かるようにする
      if (refreshed && (await authError(refreshed)) !== "refresh") {
        const error = new Error(`Token refresh did not reach the server (status ${refreshed.status})`);
        console.warn(error.message);
        refreshFailureReporter?.(error);
      }
      return retry;
    });
    error = await authError(res);
  }
  if (error === "login" && redirectToLogin) goToLogin();
  return res;
}
