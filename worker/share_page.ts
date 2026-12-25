// 公開ページ（/s/<ID>）の見た目と、返事に付ける決まり。ログインなしで読むだけの画面で、スクリプトは1つも動かさない。
//
// 安全の決まり（配信も同じ rootlore.app の場所なので、次の3つで、ログイン中の Cookie・localStorage・API・Service Worker に触れられないようにする）
//   1. Content-Security-Policy の sandbox（allow-same-origin を付けない）。ページはどこの出所でもない扱いになり、rootlore.app のものに触れない
//   2. script-src なし（default-src 'none'）。スクリプト・フォーム・iframe・外部の読み込みは動かない。画像は同じ場所の /s/<ID>/a/ だけ
//   3. /v/ の外に置く。Service Worker（/v/ の中だけを受け持つ）が受け取らない
// リンクを知っている人だけが読めるので、Referrer-Policy: no-referrer で、外のリンクを押しても URL が漏れない。
// Cache-Control: no-store で、オフにしたあとブラウザやキャッシュから読み続けられない。検索には載せない（X-Robots-Tag と meta の両方）

import { REPORT_URL } from "./legal";
import { escapeHtml, pageLang, type Lang } from "./pages";

const css = [
  ":root{color-scheme:light dark;--bg:#fff;--text:#1f1e1b;--muted:#6b675f;--line:#e4e1da;--soft:#f6f5f2;--link:#2f5d50}",
  "@media(prefers-color-scheme:dark){:root{--bg:#191917;--text:#ecebe6;--muted:#a19d93;--line:#34332e;--soft:#22221f;--link:#8fc4b2}}",
  "*{box-sizing:border-box}",
  "html{-webkit-text-size-adjust:100%}",
  "body{margin:0;background:var(--bg);color:var(--text);font:16px/1.85 -apple-system,BlinkMacSystemFont,'Hiragino Sans','Hiragino Kaku Gothic ProN','Noto Sans JP','Yu Gothic UI',Meiryo,system-ui,sans-serif;line-break:strict;overflow-wrap:break-word}",
  "main{max-width:44rem;margin:0 auto;padding:32px 20px 24px}",
  "article>:first-child{margin-top:0}",
  "h1,h2,h3,h4,h5,h6{line-height:1.45;margin:1.8em 0 .6em}",
  "h1{font-size:1.75rem}h2{font-size:1.4rem}h3{font-size:1.2rem}h4,h5,h6{font-size:1rem}",
  "p,ul,ol,blockquote,pre,.table{margin:0 0 1em}",
  "ul,ol{padding-left:1.6em}li>ul,li>ol{margin:.3em 0}",
  "a{color:var(--link);text-decoration:underline;text-underline-offset:2px;overflow-wrap:anywhere}",
  "a:focus-visible{outline:3px solid var(--line);outline-offset:2px;border-radius:3px}",
  "img{max-width:100%;height:auto;border-radius:6px}",
  "blockquote{margin-left:0;padding:.1em 1em;border-left:4px solid var(--line);color:var(--muted)}",
  "hr{border:0;border-top:1px solid var(--line);margin:2em 0}",
  "code{font:.9em ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--soft);border-radius:4px;padding:.1em .35em}",
  "pre{background:var(--soft);border-radius:8px;padding:12px 14px;overflow-x:auto;line-height:1.6}",
  "pre code{background:none;padding:0}",
  "mark{background:#ffe27a;color:#1f1e1b;border-radius:3px;padding:0 .15em}",
  ".table{overflow-x:auto;-webkit-overflow-scrolling:touch}",
  "table{border-collapse:collapse;min-width:100%}",
  "th,td{border:1px solid var(--line);padding:6px 10px;text-align:left;vertical-align:top}",
  "th{background:var(--soft)}",
  "input[type=checkbox]{margin-right:.4em}",
  "footer{max-width:44rem;margin:0 auto;padding:16px 20px 40px;color:var(--muted);font-size:.8125rem;border-top:1px solid var(--line)}",
  "footer a{color:inherit;white-space:nowrap}",
  ".gone{max-width:28rem;margin:18vh auto 0;padding:0 20px}.gone h1{font-size:1.25rem;margin:0 0 .6em}.gone p{color:var(--muted)}",
].join("\n");

let cspPromise: Promise<string> | undefined;

/** /s/ のページに付ける Content-Security-Policy。style のハッシュは上の css から作る */
export function shareCsp(): Promise<string> {
  cspPromise ??= (async () => {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(css)));
    let binary = "";
    for (const b of digest) binary += String.fromCharCode(b);
    return [
      "default-src 'none'",
      "img-src 'self'",
      "style-src 'sha256-" + btoa(binary) + "'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
      "sandbox",
    ].join("; ");
  })();
  return cspPromise;
}

/** 公開側のすべての返事（本文・画像・無い・回数制限）に付ける */
export async function shareHeaders(extra: Record<string, string> = {}): Promise<Record<string, string>> {
  return {
    "Content-Security-Policy": await shareCsp(),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow, noarchive",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    ...extra,
  };
}

function head(lang: Lang, title: string): string {
  return (
    '<!doctype html>\n<html lang="' + lang + '"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="robots" content="noindex, nofollow, noarchive">' +
    '<meta name="referrer" content="no-referrer">' +
    "<title>" + escapeHtml(title) + "</title><style>" + css + "</style></head>"
  );
}

const SITE = "https://rootlore.app/";

function date(iso: string, lang: Lang): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return "";
  return new Intl.DateTimeFormat(lang === "ja" ? "ja-JP" : "en-US", {
    timeZone: lang === "ja" ? "Asia/Tokyo" : "UTC",
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(time);
}

/**
 * body は worker/share_render.ts が作った、許可した HTML だけの本文。
 * legal は、当社の規約へのリンク（「問題を報告」）を出してよいか（worker/legal.ts。自分のサーバーでは出さない）。本文より目立たせず、フッターの小さなリンクにする
 */
export function sharePage(input: { lang: Lang; title: string; body: string; updatedAt: string; legal?: boolean }): string {
  const { lang } = input;
  const updated = date(input.updatedAt, lang);
  const note = lang === "ja" ? (updated ? "最終更新 " + updated + " ・ " : "") : updated ? "Updated " + updated + " · " : "";
  const brand = lang === "ja" ? "Rootlore で共有" : "Shared with Rootlore";
  const report = lang === "ja" ? "問題を報告" : "Report abuse";
  return (
    head(lang, input.title) +
    "<body><main><article>" + input.body + "</article></main><footer>" + note +
    '<a href="' + SITE + '" rel="noopener noreferrer">' + brand + "</a>" +
    (input.legal ? (lang === "ja" ? " ・ " : " · ") + '<a href="' + REPORT_URL + '" rel="noopener noreferrer">' + report + "</a>" : "") +
    "</footer></body></html>"
  );
}

/** 公開していない・やめた・もとから無い、のどれでも同じ画面（どれかを見分けさせない）。言語はブラウザの言語から */
export function shareGonePage(acceptLanguage: string | undefined): string {
  const lang = pageLang(undefined, acceptLanguage);
  const title = lang === "ja" ? "このページは見られません" : "This page isn't available";
  const text = lang === "ja" ? "リンクが無効になったか、公開が終わった可能性があります。共有した人に確かめてください。" : "The link may be turned off or no longer shared. Ask the person who sent it.";
  return head(lang, title) + '<body><main class="gone"><h1>' + escapeHtml(title) + "</h1><p>" + escapeHtml(text) + "</p></main></body></html>";
}
