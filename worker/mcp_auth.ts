// リモートの MCP（worker/mcp.ts）に AI アプリをつなぐときの、ブラウザの画面。
// AI アプリが /.auth/mcp を開く → 同意の画面 → 許可したら、ふつうのログイン（worker/auth.ts）と同じく GitHub で本人を確かめ、
// リポジトリを選ぶ → AI アプリに戻す。ログインの途中（App のインストール、リポジトリを選ぶ画面）は、アプリ・CLI のログインと同じ道を通る。
//
// 同意の画面と、その画面の偽造・埋め込みの防止は workers-oauth-provider の helper（beginConsent など）を使う。
// 同意した認可の要求は、GitHub から戻るまで KV に暗号化して置き、番号だけを Cookie で運ぶ（アプリの desktop-code と同じ置き方）。

import {
  AuthorizationError,
  CimdFetchError,
  type AuthRequest,
} from "@cloudflare/workers-oauth-provider";
import type { Context } from "hono";
import type { Env } from "./env";
import { consentPage, desktopReturnPage, messageFor, messages, pageCsp, pageLang, postedFromOtherSite } from "./pages";
import { actorFromClientName } from "./provenance";
import { randomToken, seal, unseal, type Session } from "./session";

/** ノートを読む権限。MCP の口を使うのに必ず要る */
export const READ_SCOPE = "notes:read";
/** ノートを作る・書き換える権限。既定で付け、同意の画面で利用者が「読むだけ」を選んだときは付けない */
export const WRITE_SCOPE = "notes:write";
/** ログインの途中で運ぶ番号（worker/auth.ts の Handoff） */
export const MCP_HANDOFF_ID = /^[A-Za-z0-9]{16,64}$/;
const REQUEST_PREFIX = "mcp-request:";
/** GitHub のログインと App のインストール、リポジトリを選ぶまでの時間（vw_pending と同じ） */
const REQUEST_TTL = 900;

type C = Context<{ Bindings: Env }>;

function lang(c: C) {
  return pageLang(c.req.header("Cookie"), c.req.header("Accept-Language"));
}

/**
 * 画面を返す。c.html を通して、ログインの途中で消した Cookie（vw_state・vw_pending）も一緒に送る。
 * extra はライブラリが渡すヘッダー（同意の画面との結び付けの Cookie、埋め込みの禁止）
 */
function html(c: C, body: string, status: 200 | 400, extra?: Headers): Response {
  // 許可したあとの行き先（GitHub）を form-action で許す
  const res = c.html(body, status, { "Content-Security-Policy": pageCsp("self"), "Cache-Control": "no-store" });
  for (const cookie of extra?.getSetCookie() ?? []) res.headers.append("Set-Cookie", cookie);
  const frame = extra?.get("X-Frame-Options");
  if (frame) res.headers.set("X-Frame-Options", frame);
  return res;
}

function failed(c: C, kind: "mcpStartFailed" | "mcpExpired"): Response {
  return html(c, messageFor(lang(c), messages(lang(c))[kind]), 400);
}

// GET /.auth/mcp: AI アプリが開く、認可の入口（authorizeEndpoint）。同意の画面を出す
export async function mcpConsent(c: C, login?: string): Promise<Response> {
  const oauth = c.env.OAUTH_PROVIDER;
  try {
    const request: AuthRequest = await oauth.parseAuthRequest(c.req.raw);
    // URL で名乗るアプリ（CIMD）は、ここでも情報を取り直す。取れないときは下で知らせる
    const details = await oauth.describeConsent(request);
    const consent = await oauth.beginConsent(request);
    return html(c, consentPage(lang(c), details, consent.handle, login), 200, consent.headers);
  } catch (e) {
    // クライアントと戻し先が確かめられたときだけ、AI アプリにエラーを返す。それ以外はここで知らせる
    if (e instanceof AuthorizationError && e.redirectTo) return Response.redirect(e.redirectTo, 302);
    if (e instanceof AuthorizationError || e instanceof CimdFetchError) {
      // どの確認で断ったか（Workers Logs で追う）。秘密の値は入らない
      console.warn(JSON.stringify({ stage: "mcp-authorize-rejected", ...(e instanceof AuthorizationError ? { code: e.code, description: e.description } : { reason: e.reason, url: e.metadataUrl }) }));
      return failed(c, "mcpStartFailed");
    }
    throw e;
  }
}

// POST /.auth/mcp: 同意の画面の「許可」「キャンセル」。許可なら start（GitHub のログイン）へ
export async function mcpDecide(c: C, start: (handoff: { mcp: string }) => Promise<Response>): Promise<Response> {
  // よそのサイトからの送信は断る。同意の画面との結び付け（__Host- の Cookie）はライブラリの approveConsent が確かめる
  if (postedFromOtherSite(c.req.header("Origin"), c.req.url)) return c.text("Forbidden", 403);
  const form = await c.req.parseBody();
  const handle = typeof form.handle === "string" ? form.handle : "";
  const oauth = c.env.OAUTH_PROVIDER;
  try {
    if (form.decision !== "approve") {
      const denied = await oauth.denyConsent(c.req.raw, handle);
      const m = messages(lang(c)).mcpDenied;
      return html(c, messageFor(lang(c), { ...m, link: { ...m.link, href: denied.redirectTo } }), 200, denied.headers);
    }
    // 許可するのは、同意の画面で選んだものだけ（AI アプリが何を求めても）。既定は読み書き、「読むだけ」に印があれば読むだけ
    const scope = form.readonly === "yes" ? [READ_SCOPE] : [READ_SCOPE, WRITE_SCOPE];
    const approved = await oauth.approveConsent(c.req.raw, handle, { scope });
    const id = randomToken();
    await c.env.APP_KV.put(REQUEST_PREFIX + id, await seal(approved.request, c.env.SESSION_SECRET), {
      expirationTtl: REQUEST_TTL,
    });
    const res = await start({ mcp: id });
    const out = new Response(res.body, res);
    for (const cookie of approved.headers.getSetCookie()) out.headers.append("Set-Cookie", cookie);
    return out;
  } catch (e) {
    // 同意の画面の期限切れ、使用済み、別のブラウザで開いた
    if (e instanceof AuthorizationError) return failed(c, "mcpExpired");
    throw e;
  }
}

/** GitHub のログインとリポジトリ選びが済んだ。MCP の許可を作って AI アプリに戻す（worker/auth.ts の finishLogin から） */
export async function finishMcpLogin(c: C, session: Session, id: string): Promise<Response> {
  const key = REQUEST_PREFIX + id;
  const raw = await c.env.APP_KV.get(key);
  if (raw) await c.env.APP_KV.delete(key);
  const request = raw ? await unseal<AuthRequest>(raw, c.env.SESSION_SECRET) : null;
  if (!request) return failed(c, "mcpExpired");
  // 登録された AI アプリの名前を、来歴の actor に使う。取れなくても許可は進める
  const client = await c.env.OAUTH_PROVIDER.lookupClient(request.clientId).catch(() => null);
  const mcpClient = actorFromClientName(client?.clientName);
  const { redirectTo } = await c.env.OAUTH_PROVIDER.completeAuthorization({
    request,
    userId: session.login,
    metadata: {},
    scope: request.scope,
    // MCP の口（worker/mcp.ts）が ctx.props として受け取る。ライブラリが暗号化して置く
    props: mcpClient ? { ...session, mcpClient } : session,
  });
  // 302 で返すと、同意の画面のフォームの続きとして CSP（form-action）に止められる。アプリと CLI のログインと同じ戻る画面にする
  return html(c, desktopReturnPage(lang(c), redirectTo), 200);
}
