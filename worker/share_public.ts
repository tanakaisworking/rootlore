// 公開ページの配信（GET /s/<ID>、GET /s/<ID>/a/<画像>）。ログインなしで読める。Cookie は読まない。
// 公開をやめた・無い・公開機能がオフ、のどれも、同じ 404 の画面にする。返事にはすべて worker/share_page.ts の決まりを付ける

import { Hono, type Context } from "hono";
import type { Env } from "./env";
import { shareGonePage, sharePage, shareHeaders } from "./share_page";
import { reportShareFailure } from "./share_report";
import { legalLinks } from "./legal";
import { shareStore } from "./share_env";
import { SHARE_ID } from "./share_store";

export const sharePublic = new Hono<{ Bindings: Env }>();

type C = Context<{ Bindings: Env }>;

function defer(c: C): (job: Promise<unknown>) => void {
  return (job) => {
    try {
      c.executionCtx.waitUntil(job);
    } catch {
      void job;
    }
  };
}

async function gone(acceptLanguage: string | undefined, status = 404): Promise<Response> {
  return new Response(shareGonePage(acceptLanguage), {
    status,
    headers: await shareHeaders({ "Content-Type": "text/html; charset=utf-8" }),
  });
}

/** 公開の道を通してよいか。無効のとき、回数を超えたとき、メソッドが違うときの返事を返す */
async function gate(c: C): Promise<Response | null> {
  const language = c.req.header("Accept-Language");
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405, headers: await shareHeaders({ Allow: "GET, HEAD" }) });
  }
  if (!shareStore(c.env)) return gone(language);
  const limit = c.env.SHARE_VIEW_LIMIT;
  if (limit && !(await limit.limit({ key: c.req.header("CF-Connecting-IP") ?? "unknown" })).success) {
    return new Response("Too Many Requests", { status: 429, headers: await shareHeaders({ "Retry-After": "60" }) });
  }
  return null;
}

sharePublic.get("/s/:id", async (c) => {
  const blocked = await gate(c);
  if (blocked) return blocked;
  const language = c.req.header("Accept-Language");
  const id = c.req.param("id");
  if (!SHARE_ID.test(id)) return gone(language);
  try {
    const store = shareStore(c.env)!;
    // 更新と重なって、読んだ meta の本文がもう無いことがある。1回だけ読み直す
    for (let attempt = 0; attempt < 2; attempt++) {
      const found = await store.findReadable(id);
      if (!found) return gone(language);
      const body = await store.page(found.meta);
      if (body === null) continue;
      return new Response(sharePage({ lang: found.meta.lang, title: found.meta.title, body, updatedAt: found.meta.updatedAt, legal: legalLinks(c.env, c.req.url) }), {
        headers: await shareHeaders({ "Content-Type": "text/html; charset=utf-8" }),
      });
    }
    return gone(language);
  } catch (e) {
    reportShareFailure(c.env, defer(c), "view", e);
    return gone(language, 503);
  }
});

sharePublic.get("/s/:id/a/:asset", async (c) => {
  const blocked = await gate(c);
  if (blocked) return blocked;
  const language = c.req.header("Accept-Language");
  const id = c.req.param("id");
  if (!SHARE_ID.test(id)) return gone(language);
  try {
    const store = shareStore(c.env)!;
    // 画像も、まず meta で公開中かを確かめる（オフにしたら読めない）
    const found = await store.findReadable(id);
    const asset = found ? await store.asset(found.meta, c.req.param("asset")) : null;
    if (!asset) return gone(language);
    return new Response(asset.body, {
      headers: await shareHeaders({ "Content-Type": asset.info.type, "Content-Disposition": "inline" }),
    });
  } catch (e) {
    reportShareFailure(c.env, defer(c), "view", e);
    return gone(language, 503);
  }
});

// /s の下のそれ以外は、画面の入口（SPA）にも回さず、同じ「無い」にする
sharePublic.all("/s", async (c) => (await gate(c)) ?? gone(c.req.header("Accept-Language")));
sharePublic.all("/s/*", async (c) => (await gate(c)) ?? gone(c.req.header("Accept-Language")));

