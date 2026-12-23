// 公開の操作（持ち主のセッションだけが使える）。画面（Web 版）が /v/api/share で呼ぶ。
//   GET    /v/api/share              自分が公開しているノートと、いま開いているリポジトリで公開中のノート（書き込み権限のある人だけ）
//   POST   /v/api/share              {path} ノートを公開する（そのリポジトリに書き込める人だけ）。すでに公開中なら同じリンクを返す
//   POST   /v/api/share/:id/refresh  GitHub の今のノートで公開ページを作り直す（ノートが無ければ公開をやめる）
//   DELETE /v/api/share/:id          公開をやめる（作った本人、または、そのリポジトリに書き込める人）
// 公開を作る・更新する・やめる操作は、X-Rootlore-Repo（画面が開いているリポジトリ）が合わないと断る。
// これは別のサイトのフォームからは付けられない見出しなので、勝手に呼ばせない目印にもなる。

import { Hono, type Context } from "hono";
import { devToken, readSession, tokenFor } from "./auth";
import { GitHubRateLimited, GitHubUnauthorized } from "./commit";
import type { Env } from "./env";
import { postedFromOtherSite } from "./pages";
import { githubUser, repoAccess } from "./share_github";
import { shareOpenTo, shareStore } from "./share_env";
import { reportShareFailure, type ShareFailure } from "./share_report";
import { createShare, LIMITS, refreshShare, type Actor, type Owner } from "./share_sync";
import { repoKey, SHARE_ID, type ShareMeta, type ShareStore } from "./share_store";

type C = Context<{ Bindings: Env }>;
type Ctx = { token: string; repo: { owner: string; repo: string; branch: string }; owner: Owner; store: ShareStore; origin: string };

export const shareApi = new Hono<{ Bindings: Env }>();

const noStore = { "Cache-Control": "no-store" };
const fail = (error: string, status: number, extra: Record<string, unknown> = {}) => Response.json({ error, ...extra }, { status, headers: noStore });

function defer(c: C): (job: Promise<unknown>) => void {
  return (job) => {
    try {
      c.executionCtx.waitUntil(job);
    } catch {
      void job;
    }
  };
}

/** 持ち主の GitHub のユーザー ID。ログイン時に Cookie へ入れてある（古い Cookie には無いので、そのときは GitHub に聞く） */
async function ownerOf(c: C, token: string): Promise<Owner> {
  const session = devToken(c) ? null : await readSession(c);
  if (session?.userId) return { id: session.userId, login: session.login };
  return githubUser(token);
}

/** 操作する人と、開いているリポジトリを決める。だめなら返事を返す */
async function context(c: C, write: boolean): Promise<Ctx | Response> {
  const store = shareStore(c.env, defer(c));
  if (!store) return fail("disabled", 404);
  const access = await tokenFor(c);
  if ("error" in access) return fail(access.error, 401);
  if (!access.repo) return fail("login", 401);
  if (write) {
    if (postedFromOtherSite(c.req.header("Origin"), c.req.url)) return fail("origin", 403);
    const expected = c.req.header("X-Rootlore-Repo");
    if (expected === undefined) return fail("repo", 400);
    if (expected.toLowerCase() !== (access.repo.owner + "/" + access.repo.repo).toLowerCase()) return fail("repo", 412);
  }
  const owner = await ownerOf(c, access.token);
  if (write && c.env.SHARE_WRITE_LIMIT && !(await c.env.SHARE_WRITE_LIMIT.limit({ key: owner.id })).success) {
    return fail("rate_limited", 429, { retryAfter: 60 });
  }
  return { token: access.token, repo: access.repo, owner, store, origin: new URL(c.req.url).origin };
}

function entry(meta: ShareMeta, ctx: Ctx) {
  return {
    id: meta.id,
    url: ctx.origin + "/s/" + meta.id,
    path: meta.path,
    title: meta.title,
    repo: meta.repo,
    owner: meta.ownerLogin,
    mine: meta.ownerId === ctx.owner.id,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    stale: meta.stale,
    sha: meta.sha,
    skipped: meta.skipped,
    blocked: meta.blocked ?? null,
  };
}

/** 失敗を返事にする。ログインし直し・GitHub の利用上限は見分け、ほかは種類だけを記録して 500 */
async function guarded(c: C, where: ShareFailure, run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (e) {
    if (e instanceof GitHubUnauthorized) return fail("refresh", 401);
    if (e instanceof GitHubRateLimited) return fail("rate_limited", 429, { retryAfter: 60 });
    reportShareFailure(c.env, defer(c), where, e);
    return fail("server", 500);
  }
}

const actorOf = (ctx: Ctx): Actor => ({ token: ctx.token, repo: ctx.repo });

/** このノートの公開を、この人が止めたり更新したりできるか。作った本人は、連携を外した後・権限を失った後でもできる */
async function canManage(meta: ShareMeta, ctx: Ctx): Promise<boolean> {
  if (meta.ownerId === ctx.owner.id) return true;
  if (meta.repo !== repoKey(ctx.repo)) return false;
  return (await repoAccess(ctx.token, ctx.repo)) === "push";
}

shareApi.get("/", async (c) => {
  if (!shareStore(c.env)) return c.json({ enabled: false, shares: [], limit: LIMITS.perOwner }, 200, noStore);
  const ctx = await context(c, false);
  if (ctx instanceof Response) return ctx;
  return guarded(c, "list", async () => {
    const own = await ctx.store.listOwner(ctx.owner.id);
    const shares = new Map(own.map((m) => [m.id, m]));
    // いま開いているリポジトリの、ほかの人が公開したもの。パスと題名が見えるので、書き込み権限のある人にだけ見せる
    const inRepo = (await ctx.store.listRepo(repoKey(ctx.repo))).filter((m) => !shares.has(m.id));
    if (inRepo.length > 0 && (await repoAccess(ctx.token, ctx.repo)) === "push") for (const m of inRepo) shares.set(m.id, m);
    return Response.json({ enabled: true, limit: LIMITS.perOwner, shares: [...shares.values()].map((m) => entry(m, ctx)) }, { headers: noStore });
  });
});

shareApi.post("/", async (c) => {
  const ctx = await context(c, true);
  if (ctx instanceof Response) return ctx;
  if (!(c.req.header("Content-Type") ?? "").toLowerCase().startsWith("application/json")) return fail("content_type", 415);
  const body = (await c.req.json().catch(() => null)) as { path?: unknown } | null;
  if (!body || typeof body.path !== "string") return fail("bad_request", 400);
  const path = body.path;
  // オンにできるのは SHARE_LOGINS に載っている人だけ（画面を隠すだけにしない）。オフ・一覧・閲覧・管理者の停止は、この判断を通らない
  if (!shareOpenTo(c.env, ctx.owner.login)) return fail("not_allowed", 403);
  return guarded(c, "enable", async () => {
    if ((await repoAccess(ctx.token, ctx.repo)) !== "push") return fail("permission", 403);
    const result = await createShare(ctx.store, actorOf(ctx), ctx.owner, path);
    switch (result.status) {
      case "created":
      case "exists":
        return Response.json({ share: entry(result.meta, ctx) }, { status: result.status === "created" ? 201 : 200, headers: noStore });
      case "bad_path":
        return fail("bad_path", 400);
      case "not_found":
        return fail("not_found", 404);
      case "too_large":
        return fail("too_large", 413);
      case "comment":
        return fail("comment", 422, { line: result.line });
      case "limit":
        return fail("limit", 409, { limit: LIMITS.perOwner });
      case "busy":
        return fail("busy", 409);
    }
  });
});

shareApi.post("/:id/refresh", async (c) => {
  const ctx = await context(c, true);
  if (ctx instanceof Response) return ctx;
  const id = c.req.param("id");
  if (!SHARE_ID.test(id)) return fail("not_found", 404);
  return guarded(c, "refresh", async () => {
    const found = await ctx.store.find(id);
    if (!found || !(await canManage(found.meta, ctx))) return fail("not_found", 404);
    // 読むのは、いま開いているリポジトリのノートだけ（トークンはこのリポジトリのものとして渡っている）
    if (found.meta.repo !== repoKey(ctx.repo)) return fail("repo", 409);
    const result = await refreshShare(ctx.store, actorOf(ctx), found);
    // blocked は、今の内容が公開できない形で、公開ページは読めない状態になった。理由は share に入っている
    if (result.status === "updated" || result.status === "unchanged" || result.status === "blocked") return Response.json({ share: entry(result.meta, ctx) }, { headers: noStore });
    // 読んでいるあいだに、もっと新しい保存が公開側に入っていた（古い内容では上書きしない）。公開は生きているので、今の内容を返す
    if (result.status === "newer") {
      const current = await ctx.store.find(id);
      if (current) return Response.json({ share: entry(current.meta, ctx) }, { headers: noStore });
    }
    return Response.json({ gone: true }, { headers: noStore });
  });
});

shareApi.delete("/:id", async (c) => {
  const ctx = await context(c, true);
  if (ctx instanceof Response) return ctx;
  const id = c.req.param("id");
  if (!SHARE_ID.test(id)) return fail("not_found", 404);
  return guarded(c, "disable", async () => {
    const current = await ctx.store.read(id);
    if (!current) return Response.json({ off: true }, { headers: noStore });
    // すでにオフ（墓標）でも、削除が途中で止まっていることがある。続きをやる（消せなければ 500 になり、もう一度押せる）。
    // 墓標には持ち主の ID しか無く、公開中のものは何も見えないので、誰が押しても同じ結果（続きの削除）になる
    if (current.stored.state !== "on") {
      await ctx.store.turnOff(id);
      return Response.json({ off: true }, { headers: noStore });
    }
    if (!(await canManage(current.stored, ctx))) return fail("not_found", 404);
    await ctx.store.turnOff(id);
    return Response.json({ off: true }, { headers: noStore });
  });
});

