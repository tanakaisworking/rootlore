// ログインまわりの画面。アプリ本体（SilverBullet）が動く前に出すので、Worker が HTML を返す。

import { PRIVACY_URL, TERMS_URL } from "./legal";
import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

export type Lang = "ja" | "en";

/**
 * 画面の言語。アプリの設定で選んだ言語（Cookie の vw-lang。client/vault_web_i18n.ts）、
 * なければブラウザの言語（日本語なら日本語、ほかは英語）
 */
export function pageLang(cookie: string | undefined, acceptLanguage: string | undefined): Lang {
  const chosen = /(?:^|;\s*)vw-lang=(ja|en)(?:;|$)/.exec(cookie ?? "")?.[1];
  if (chosen === "ja" || chosen === "en") return chosen;
  const first = (acceptLanguage ?? "").split(",")[0]!.trim().toLowerCase();
  return first.startsWith("ja") ? "ja" : "en";
}

const tr = (lang: Lang, ja: string, en: string) => (lang === "en" ? en : ja);

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

/** フォームがよそのサイトから送られたか（Origin が付いていて、このサイトと違う。"null" もよそ扱い） */
export function postedFromOtherSite(origin: string | undefined, url: string): boolean {
  return !!origin && origin !== new URL(url).origin;
}

const style = `
:root { color-scheme: light dark; --bg:#f7f6f3; --card:#fff; --text:#1f1e1b; --muted:#6b675f; --line:#e4e1da; --accent:#2f5d50; --accent-text:#fff; }
@media (prefers-color-scheme: dark) { :root { --bg:#191917; --card:#22221f; --text:#ecebe6; --muted:#a19d93; --line:#34332e; --accent:#7fb3a2; --accent-text:#13201c; } }
* { box-sizing: border-box; }
body { margin:0; min-height:100vh; display:grid; place-items:center; padding:24px; background:var(--bg); color:var(--text);
  font: 16px/1.8 "Hiragino Sans","Hiragino Kaku Gothic ProN","Noto Sans JP",system-ui,sans-serif; }
main { width:100%; max-width:440px; background:var(--card); border:1px solid var(--line); border-radius:16px; padding:32px 28px; }
.brand { font-size:13px; letter-spacing:.08em; color:var(--muted); margin:0 0 20px; }
h1 { font-size:22px; line-height:1.5; margin:0 0 12px; }
p { margin:0 0 12px; color:var(--muted); }
ul { margin:0 0 16px; padding-left:1.2em; color:var(--muted); }
code { font-size:.92em; background:var(--bg); border:1px solid var(--line); border-radius:6px; padding:1px 6px; color:var(--text); }
.button { display:block; width:100%; margin-top:20px; padding:13px 16px; border:0; border-radius:10px; background:var(--accent); color:var(--accent-text);
  font:inherit; font-weight:600; text-align:center; text-decoration:none; cursor:pointer; }
.button:focus-visible { outline:3px solid var(--line); outline-offset:2px; }
.button.secondary { margin-top:8px; background:transparent; color:var(--text); border:1px solid var(--line); font-weight:400; }
.warning { color:var(--text); border-left:3px solid var(--accent); padding-left:10px; }
.choice { display:flex; gap:10px; align-items:flex-start; margin:16px 0 0; padding:12px 14px; border:1px solid var(--line); border-radius:10px;
  color:var(--text); cursor:pointer; }
.choice input { flex:none; width:18px; height:18px; margin:5px 0 0; accent-color:var(--accent); }
.choice small { display:block; color:var(--muted); font-size:13px; line-height:1.6; }
.advanced { margin:16px 0 0; }
.advanced summary { width:fit-content; color:var(--muted); font-size:13px; cursor:pointer; border-radius:6px; }
.advanced summary:focus-visible { outline:3px solid var(--line); outline-offset:2px; }
.advanced .choice { margin-top:8px; }
.account { margin:16px 0 0; padding:12px 14px; border:1px solid var(--line); border-radius:10px; }
.account p { margin:0; }
.account-label { font-size:13px; }
.account-row { display:flex; align-items:center; gap:12px; margin:8px 0; min-width:0; }
.account-row strong { min-width:0; overflow-wrap:anywhere; }
.avatar { position:relative; flex:none; width:44px; height:44px; border-radius:50%; overflow:hidden; display:grid; place-items:center;
  background:var(--bg); border:1px solid var(--line); color:var(--muted); font-weight:600; line-height:1; }
.avatar::after { content:""; position:absolute; inset:0; background:url(/.auth/avatar) center/cover; }
.account-note { font-size:13px; line-height:1.6; }
.note { font-size:13px; margin-top:16px; }
.note a { color:var(--text); }
.legal-note a { white-space:nowrap; }
.repos { display:grid; gap:8px; margin:20px 0 0; }
.repo { display:flex; align-items:center; gap:10px; width:100%; padding:12px 14px; border:1px solid var(--line); border-radius:10px;
  background:var(--card); color:var(--text); font:inherit; text-align:left; cursor:pointer; }
.repo:hover { border-color:var(--muted); }
.repo:focus-visible { outline:3px solid var(--line); outline-offset:2px; }
.repo-name { flex:1; min-width:0; overflow-wrap:anywhere; }
.repo-owner { color:var(--muted); }
.tag { flex:none; font-size:12px; color:var(--muted); border:1px solid var(--line); border-radius:999px; padding:0 8px; }
.tag.current { color:var(--accent); border-color:var(--accent); }
main.wide { max-width:880px; }
`;

export function page(lang: Lang, title: string, body: string, { wide = false }: { wide?: boolean } = {}): string {
  // よそのサイト（GitHub など）には referrer を送らない。same-origin にするのは、このサイトのフォームの送信に
  // ブラウザが本当の Origin を付けるため（no-referrer だと Origin が "null" になり、上の確認で断ってしまう）
  return `<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="same-origin"><title>${escapeHtml(title)} · Rootlore</title><style>${style}</style></head>
<body><main${wide ? ' class="wide"' : ""}><p class="brand">Rootlore</p>${body}</main></body></html>`;
}

/**
 * returnPath は、ログインのあとに開くノート（worker/return_to.ts で確かめたもの）。ボタンの先へ渡す。
 * legal は、当社の規約へのリンクを出してよいか（worker/legal.ts。自分のサーバーでは出さない）
 */
export function loginPage(lang: Lang, returnPath?: string, legal = false): string {
  const title = tr(lang, "ログイン", "Sign in");
  const href = returnPath ? `/.auth/login?return=${encodeURIComponent(returnPath)}` : "/.auth/login";
  return page(
    lang,
    title,
    `<h1>${title}</h1>
<p>${tr(lang, "GitHubアカウントで本人確認を行います。リポジトリへのアクセスは、次の画面で個別に許可します。", "Sign in with your GitHub account. You'll grant access to the repository separately on the next screen.")}</p>
<a class="button" href="${escapeHtml(href)}">${tr(lang, "GitHubでログイン", "Sign in with GitHub")}</a>
${legal ? `<p class="note legal-note">${tr(lang, `ログインすると、<a href="${TERMS_URL}">利用規約</a>と<a href="${PRIVACY_URL}">プライバシーポリシー</a>に同意したものとみなされます。`, `By signing in, you agree to the <a href="${TERMS_URL}">Terms of Service</a> and <a href="${PRIVACY_URL}">Privacy Policy</a>.`)}</p>` : ""}`,
  );
}

/**
 * アプリ（デスクトップ版）に戻るページ。ふだんのブラウザでログインしたあと、使い捨ての番号を
 * `rootlore://` のリンクでアプリに渡す。ボタンを押さなくても、開いたらすぐアプリに戻る
 */
export function desktopReturnPage(lang: Lang, appUrl: string): string {
  const title = tr(lang, "アプリに戻ります", "Returning to the app");
  const href = escapeHtml(appUrl);
  return page(
    lang,
    title,
    `<meta http-equiv="refresh" content="0;url=${href}">
<h1>${title}</h1>
<p>${tr(lang, "ブラウザでのログインが済みました。アプリが開かないときは、下のボタンを押してください。このタブは閉じてかまいません。", "You're signed in. If the app doesn't open, press the button below. You can close this tab.")}</p>
<a class="button" href="${href}">${tr(lang, "アプリを開く", "Open the app")}</a>`,
  );
}

export function installPage(lang: Lang, installUrl: string): string {
  return page(
    lang,
    tr(lang, "リポジトリへのアクセス", "Repository access"),
    `<h1>${tr(lang, "ノートのリポジトリへのアクセスを許可", "Allow access to your notes repository")}</h1>
<p>${tr(lang, "GitHubの画面で「Only select repositories」を選び、ノートを置いているリポジトリだけを選んでください。", 'On GitHub, choose "Only select repositories" and select the repository that holds your notes.')}</p>
<ul><li>${tr(lang, "選んだリポジトリにだけアクセスします", "Rootlore can access only the repositories you select")}</li><li>${tr(lang, "必要な権限はファイルの読み書き（Contents）のみです", "The only permission needed is read and write access to files (Contents)")}</li></ul>
<a class="button" href="${escapeHtml(installUrl)}">${tr(lang, "GitHubで許可", "Allow on GitHub")}</a>
<p class="note">${tr(lang, "許可が完了すると、この画面に戻ります。", "You'll come back here once access is granted.")}</p>
<p class="note">${tr(lang, "ノートのリポジトリがまだないときは、", "No notes repository yet? ")}<a href="https://github.com/new" target="_blank" rel="noopener noreferrer">${tr(lang, "GitHubで新しく作成", "Create one on GitHub")}</a>${tr(lang, "してから許可してください。非公開（Private）にできます。", " first. It can be private.")}</p>`,
  );
}

/**
 * MCP（AI アプリ）の接続を許可するかを聞く画面（worker/mcp_auth.ts）。
 * アプリの名前・戻し先は AI アプリが送ってきたものなので、必ずエスケープする。名前は確かめられていないことも書く
 */
export function consentPage(lang: Lang, details: ConsentDescription, handle: string, login?: string): string {
  const name = `<strong>${escapeHtml(details.clientName)}</strong>`;
  const host = `<strong>${escapeHtml(details.redirectHost)}</strong>`;
  const origin = details.clientDomain
    ? tr(lang, `提供元: <strong>${escapeHtml(details.clientDomain)}</strong>`, `Published by <strong>${escapeHtml(details.clientDomain)}</strong>.`)
    : tr(lang, "アプリの名前はアプリ自身が名乗ったもので、Rootlore では確かめていません。", "The app's name comes from the app itself. Rootlore hasn't verified it.");
  // Rootlore にログイン中のときだけ出す。GitHub でどのアカウントになるかは GitHub 側で決まるので、補足を添える。
  // 画像は同じサイトの /.auth/avatar を CSS の背景に敷く。読めないときは、下の頭文字の円がそのまま見える（img 要素にしないので、壊れた画像の表示も出ない）
  const account = login
    ? `<div class="account"><p class="account-label">${tr(lang, "Rootlore にログイン中のアカウント", "Signed in to Rootlore as")}</p>
<div class="account-row"><span class="avatar" aria-hidden="true">${escapeHtml([...login][0]!.toUpperCase())}</span><strong>@${escapeHtml(login)}</strong></div>
<p class="account-note">${tr(lang, "別の GitHub アカウントでログイン中なら、そちらで接続します。", "If another GitHub account is signed in, that one is used.")}</p></div>`
    : "";
  return page(
    lang,
    tr(lang, "AI アプリの接続", "Connect an AI app"),
    `<h1>${tr(lang, `${name} に、ノートの読み書きを許可しますか？`, `Allow ${name} to read and write your notes?`)}</h1>
<p>${tr(lang, "許可すると、このアプリは GitHub でログインしたあなたとして、選んだリポジトリのノートを探して読み、ノートを作ったり書き換えたりできます。変更は GitHub の履歴に残るので、あとから見て戻せます。ノートを消したり名前を変えたりはできません。", "If you allow it, this app can search and read the notes in the repository you choose, and create and edit notes, signed in as you on GitHub. Each change is saved in the GitHub history, so you can review and undo it. It can't delete or rename notes.")}</p>
<p>${origin}</p>
<p>${tr(lang, `許可したあとは ${host} に戻ります。`, `After you allow it, you'll go back to ${host}.`)}</p>
${details.redirectIsLoopback ? `<p class="warning">${tr(lang, "このパソコンで動いているアプリに戻ります。いま自分で接続を始めたときだけ許可してください。", "This goes back to an app running on this computer. Allow it only if you just started connecting from that app.")}</p>` : ""}
<form method="post" action="/.auth/mcp">
<input type="hidden" name="handle" value="${escapeHtml(handle)}">
${account}<details class="advanced"><summary>${tr(lang, "詳細設定", "Advanced settings")}</summary><label class="choice"><input type="checkbox" name="readonly" value="yes"><span>${tr(lang, "読み取りだけを許可する", "Only allow reading")}<small>${tr(lang, "印を付けると、このアプリはノートを探して読むだけで、作ったり書き換えたりできません。", "The app can search and read notes, but can't create or edit them.")}</small></span></label></details>
<button class="button" type="submit" name="decision" value="approve">${tr(lang, "許可して GitHub でログイン", "Allow and sign in with GitHub")}</button>
<button class="button secondary" type="submit" name="decision" value="deny">${tr(lang, "キャンセル", "Cancel")}</button>
</form>`,
  );
}

/** 開くリポジトリを選ぶ画面。一覧は App を入れたリポジトリ（worker/repos.ts）。current は今開いているもの */
export function repoPage(
  lang: Lang,
  repos: { owner: string; repo: string; private: boolean }[],
  installUrl: string,
  current?: { owner: string; repo: string },
): string {
  const isCurrent = (r: { owner: string; repo: string }) =>
    !!current && `${r.owner}/${r.repo}`.toLowerCase() === `${current.owner}/${current.repo}`.toLowerCase();
  const items = repos
    .map((r) => {
      const name = `${r.owner}/${r.repo}`;
      const tag = isCurrent(r)
        ? `<span class="tag current">${tr(lang, "開いています", "Open now")}</span>`
        : r.private
          ? `<span class="tag">${tr(lang, "非公開", "Private")}</span>`
          : "";
      return `<button class="repo" type="submit" name="repo" value="${escapeHtml(name)}"><span class="repo-name"><span class="repo-owner">${escapeHtml(r.owner)}/</span>${escapeHtml(r.repo)}</span>${tag}</button>`;
    })
    .join("");
  const title = tr(lang, "開くリポジトリを選ぶ", "Choose a repository");
  return page(
    lang,
    title,
    `<h1>${title}</h1>
<p>${tr(lang, "ノートを置いているリポジトリを選んでください。あとからアカウントのページで変えられます。", "Pick the repository that holds your notes. You can change it later on the Account page.")}</p>
<form method="post" action="/.auth/repo" class="repos">${items}</form>
<p class="note">${tr(lang, "一覧にないときは、", "Not listed? ")}<a href="${escapeHtml(installUrl)}">${tr(lang, "GitHubでアクセスを許可するリポジトリを足してください", "Allow access to more repositories on GitHub")}</a>${tr(lang, "。", ".")}</p>`,
  );
}

export function setupPage(lang: Lang, manifest: unknown, state: string): string {
  return page(
    lang,
    tr(lang, "初期設定", "Setup"),
    `<h1>${tr(lang, "ログイン用のGitHub Appを作成", "Create the GitHub App for sign-in")}</h1>
<p>${tr(lang, "このサービス専用のGitHub Appを、管理者のGitHubアカウントに作成します。作成した時点では、どのリポジトリにもアクセスしません。", "This creates a GitHub App for this service under the administrator's GitHub account. It has no access to any repository when created.")}</p>
<form method="post" action="https://github.com/settings/apps/new?state=${encodeURIComponent(state)}">
<input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(manifest))}">
<button class="button" type="submit">${tr(lang, "GitHub Appを作成", "Create GitHub App")}</button>
</form>
<p class="note">${tr(lang, "GitHubの画面で名前を確認し、「Create GitHub App」をクリックしてください。", 'On GitHub, check the name and click "Create GitHub App".')}</p>`,
  );
}

export function messagePage(lang: Lang, title: string, message: string, link?: { href: string; label: string }): string {
  return page(
    lang,
    title,
    `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>${
      link ? `<a class="button" href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a>` : ""
    }`,
  );
}

type Message = { title: string; message: string; link?: { href: string; label: string } };

/** Worker が返すお知らせの画面の文言 */
export function messages(lang: Lang) {
  return {
    notReady: {
      title: tr(lang, "ただいま準備中です", "Not available yet"),
      message: tr(lang, "ログインの設定が完了していません。管理者による初期設定の完了後にご利用いただけます。", "Sign-in hasn't been set up yet. You can use this service once the administrator completes the setup."),
    },
    loginFailed: {
      title: tr(lang, "ログインできませんでした", "Couldn't sign in"),
      message: tr(lang, "ログインの有効期限が切れたか、別の画面から開かれました。もう一度ログインしてください。", "The sign-in link expired or was opened from another window. Please sign in again."),
      link: { href: "/.auth", label: tr(lang, "ログイン画面へ", "Go to sign-in") },
    },
    githubBusy: {
      title: tr(lang, "GitHubから一覧を受け取れませんでした", "Couldn't get your repositories from GitHub"),
      message: tr(lang, "GitHubが混み合っているか、つながりにくくなっています。少し待ってから、もう一度お試しください。", "GitHub is busy or hard to reach. Wait a moment, then try again."),
      // 選ぶ画面からやり直す（途中のログインがあれば引き継ぎ、なければログインに回る）
      link: { href: "/.auth/repo", label: tr(lang, "もう一度試す", "Try again") },
    },
    notAllowed: {
      title: tr(lang, "このアカウントではご利用いただけません", "This account can't use this service"),
      message: tr(lang, "現在は限定公開中のため、許可されたアカウントのみご利用いただけます。", "Access is currently limited to approved accounts."),
    },
    appCreated: {
      title: tr(lang, "GitHub Appを作成しました", "GitHub App created"),
      message: tr(lang, "続けてGitHubでログインし、ノートのリポジトリへのアクセスを許可してください。", "Next, sign in with GitHub and allow access to your notes repository."),
      link: { href: "/.auth", label: tr(lang, "ログインに進む", "Continue to sign in") },
    },
    serverError: {
      title: tr(lang, "ページを表示できませんでした", "Couldn't display this page"),
      message: tr(lang, "時間をおいて、もう一度お試しください。", "Please wait a moment and try again."),
      link: { href: "/", label: tr(lang, "ホームに戻る", "Go to home") },
    },
    mcpStartFailed: {
      title: tr(lang, "接続を始められませんでした", "Couldn't start connecting"),
      message: tr(lang, "AI アプリから届いた接続の情報を確かめられませんでした。AI アプリから、もう一度接続してください。", "Rootlore couldn't verify the connection request from the AI app. Start connecting again from the app."),
    },
    mcpExpired: {
      title: tr(lang, "接続の有効期限が切れました", "This connection request expired"),
      message: tr(lang, "時間がたったか、別のブラウザで開かれました。AI アプリから、もう一度接続してください。", "It timed out or was opened in another browser. Start connecting again from your AI app."),
    },
    mcpDenied: {
      title: tr(lang, "接続をキャンセルしました", "Connection canceled"),
      message: tr(lang, "AI アプリはノートを読めません。このタブは閉じてかまいません。", "The AI app can't read your notes. You can close this tab."),
      // 行き先は、キャンセルを AI アプリに伝える URL（worker/mcp_auth.ts が差し替える）
      link: { href: "/", label: tr(lang, "AI アプリに戻る", "Return to the AI app") },
    },
  } satisfies Record<string, Message>;
}

export function messageFor(lang: Lang, m: Message): string {
  return messagePage(lang, m.title, m.message, m.link);
}

/** フォームの送り先。GitHub App を作るフォームは github.com、リポジトリを選ぶフォームはこのサイト */
export type FormTarget = "github" | "self";

/** Worker が返す画面の CSP */
export function pageCsp(formTo?: FormTarget): string {
  // 選んだあとの行き先（ログインのやり直しで GitHub、CLI のログインなら手元の受け口）も form-action で確かめられるので、並べておく
  const formAction =
    formTo === "github" ? "https://github.com" : formTo === "self" ? "'self' https://github.com http://127.0.0.1:*" : "'none'";
  return [
    "default-src 'none'",
    "style-src 'unsafe-inline'",
    "img-src 'self'",
    `form-action ${formAction}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
