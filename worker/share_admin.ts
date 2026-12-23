// 管理者が、悪用された公開ページを止める画面（/v/admin/share）。リンク（または ID）を貼ると、公開をやめる。
// 見られるのは ADMIN_LOGINS のアカウントだけ（worker/admin.ts と同じ）。公開機能そのものを止めるときは、SHARE_ENABLED を false にする

import type { Context } from "hono";
import { devToken, readSession } from "./auth";
import { isAdmin } from "./admin";
import type { Env } from "./env";
import { escapeHtml, page, pageCsp, pageLang, postedFromOtherSite, type Lang } from "./pages";
import { shareStore } from "./share_env";
import { SHARE_ID } from "./share_store";

type C = Context<{ Bindings: Env }>;

/** 管理者か。ログインしていなければログインへ、管理者でなければ「無い」と答える（worker/index.ts の /v/admin と同じ） */
async function admin(c: C): Promise<Response | null> {
  if (devToken(c)) return null;
  const login = (await readSession(c))?.login;
  if (!login) return c.redirect("/.auth");
  if (!isAdmin(c.env, login)) return c.text("Not found", 404);
  return null;
}

const headers = { "Content-Security-Policy": pageCsp(), "Cache-Control": "no-store", "X-Robots-Tag": "noindex" };

function view(lang: Lang, message?: string): string {
  const ja = lang !== "en";
  const title = ja ? "管理: 公開ページを止める" : "Admin: Stop a shared page";
  return page(
    lang,
    title,
    "<h1>" + escapeHtml(title) + "</h1>" +
      "<p>" + (ja ? "止めたいページのリンクを貼ってください。止めると、そのリンクは読めなくなり、本文と画像の写しも消えます。" : "Paste the link of the page to stop. The link stops working and the stored copy of the text and images is deleted.") + "</p>" +
      (message ? '<p class="warning">' + escapeHtml(message) + "</p>" : "") +
      '<form method="post" action="/v/admin/share"><label>' + (ja ? "リンク" : "Link") + '<br><input name="link" required maxlength="300" style="width:100%;margin-top:6px;padding:10px;font:inherit;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--text)"></label>' +
      '<button class="button" type="submit">' + (ja ? "公開を止める" : "Stop sharing") + "</button></form>",
    { wide: false },
  );
}

export async function adminSharePage(c: C): Promise<Response> {
  const blocked = await admin(c);
  if (blocked) return blocked;
  return c.html(view(pageLang(c.req.header("Cookie"), c.req.header("Accept-Language"))), 200, headers);
}

export async function adminShareOff(c: C): Promise<Response> {
  const blocked = await admin(c);
  if (blocked) return blocked;
  const lang = pageLang(c.req.header("Cookie"), c.req.header("Accept-Language"));
  const ja = lang !== "en";
  if (postedFromOtherSite(c.req.header("Origin"), c.req.url)) return c.text("Forbidden", 403);
  const store = shareStore(c.env, (job) => {
    try {
      c.executionCtx.waitUntil(job);
    } catch {
      void job;
    }
  });
  if (!store) return c.html(view(lang, ja ? "公開機能が無効です。" : "Sharing is turned off."), 200, headers);
  const form = await c.req.parseBody();
  const text = typeof form.link === "string" ? form.link : "";
  const id = /\/s\/([A-Za-z0-9_-]{22})(?:[/?#]|$)/.exec(text)?.[1] ?? (SHARE_ID.test(text.trim()) ? text.trim() : null);
  if (!id) return c.html(view(lang, ja ? "リンクの形が違います。" : "That doesn't look like a share link."), 400, headers);
  let done: boolean;
  try {
    done = await store.turnOff(id);
  } catch {
    // 読めなくはなったが、写しの削除が途中で止まった。もう一度押せば続きをやる
    return c.html(view(lang, ja ? "公開は止まりましたが、写しの削除が終わっていません。もう一度押してください。" : "The page is stopped, but deleting the stored copy did not finish. Press the button again."), 500, headers);
  }
  return c.html(view(lang, done ? (ja ? "公開を止めました。" : "Sharing stopped.") : (ja ? "公開中のページは見つかりませんでした（すでに止まっています）。" : "No active page found (it may already be stopped).")), 200, headers);
}

