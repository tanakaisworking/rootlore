// リモートの MCP（https://<このサイト>/mcp）。Claude Code・Codex・Claude などの AI アプリが、ログインした人のノートを探して読み、書く。
// - 認可は OAuth 2.1（MCP の仕様）。Worker が認可サーバーになり、本人の確認は GitHub のログイン（worker/auth.ts）に任せる。
//   ライブラリは Cloudflare の workers-oauth-provider（worker/main.ts）。同意の画面と GitHub への受け渡しは worker/mcp_auth.ts
// - MCP のトークンに結び付けて持つのは、ログインのセッション（GitHub のトークンと、選んだリポジトリ）。ライブラリが暗号化して KV に置く。
//   ノートは、そのトークンで GitHub から読み書きする。触れるのは、その人が GitHub で許可したリポジトリのうち、ログインで選んだ1つ
// - 道具は rootlore_exec の1つ（worker/mcp_commands.ts）。書き込みは notes:write の許可があるときだけで、既定で許可し、
//   同意の画面で「読むだけ」を選べる。書き込みは画面の保存と同じ commitFiles を通り、読んだときの版から変わっていたら書かない

import { GrantType, OAuthError, type TokenExchangeCallbackOptions } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler, McpServer, originValidationResponse } from "@modelcontextprotocol/server";
import { z } from "zod";
import { allowedLogin } from "./auth";
import { loadAppConfig } from "./app_config";
import type { Env } from "./env";
import { reportWorkerError } from "./errors";
import { refreshToken, TokenRejected } from "./github";
import { READ_SCOPE } from "./mcp_auth";
import { canWrite, execDescription, execute, type CommandContext } from "./mcp_commands";
import { shareSyncFor } from "./share_env";
import { actorFromClientName } from "./provenance";
import type { Session } from "./session";

/** MCP の口の場所 */
export const MCP_PATH = "/mcp";
/** MCP のアクセストークンの長さの上限（秒）。GitHub のトークン（8時間）より先に切れるようにし、更新のたびに GitHub 側も確かめる */
const ACCESS_TOKEN_TTL = 3600;
/** GitHub のトークンが切れる少し前に、MCP のトークンを切らす（使っている途中で GitHub に断られないように） */
const EXPIRY_MARGIN_SECONDS = 60;

function secondsUntil(epochMs: number): number {
  return Math.floor((epochMs - Date.now()) / 1000);
}

/** MCP のアクセストークンの長さ。GitHub のトークンの残りより長くしない */
function accessTokenTtl(session: Session): number {
  return Math.max(60, Math.min(ACCESS_TOKEN_TTL, secondsUntil(session.accessTokenExpiresAt) - EXPIRY_MARGIN_SECONDS));
}

/**
 * MCP のトークンを出すとき（認可コードの引き換えと、更新）。
 * 更新のたびに GitHub のトークンも更新する。GitHub で Rootlore の許可を取り消した人は、ここで断られ、
 * MCP の許可もまとめて取り消される（invalid_grant）。AI アプリはログインし直しを求める
 */
export async function tokenExchange(options: TokenExchangeCallbackOptions<Env>) {
  const env = options.env;
  const session = options.props as Session;
  // セルフホストで許可リストから外したアカウントは、更新もさせない
  if (!allowedLogin(env, session.login)) {
    throw new OAuthError("invalid_grant", { description: "This account can no longer sign in" });
  }
  if (options.grantType === GrantType.AUTHORIZATION_CODE) {
    return {
      // 権限は同意の画面で決めたもの（grant の scope）。AI アプリがトークンの要求で scope を絞っても、書き込みを落とさない
      accessTokenScope: options.scope,
      accessTokenTTL: accessTokenTtl(session),
      // MCP の許可は、GitHub の refresh token が切れるとき（6か月）まで
      refreshTokenTTL: Math.max(60, secondsUntil(session.refreshTokenExpiresAt)),
    };
  }
  if (options.grantType !== GrantType.REFRESH_TOKEN) return undefined;
  const config = await loadAppConfig(env.APP_KV, env.SESSION_SECRET);
  if (!config) throw new OAuthError("temporarily_unavailable", { description: "Sign-in is not set up", statusCode: 503 });
  let next: Session;
  try {
    next = { ...session, ...(await refreshToken(config.clientId, config.clientSecret, session.refreshToken)) };
  } catch (e) {
    // GitHub が refresh token を受け付けない（許可の取り消し、期限切れ）ときだけ、MCP の許可ごと取り消す。
    // それ以外の断り（App の鍵の食い違いなど）は運用側の問題なので、利用者の許可は残して Sentry に送る
    if (e instanceof TokenRejected && e.code === "bad_refresh_token") {
      throw new OAuthError("invalid_grant", { description: "GitHub access was revoked" });
    }
    console.error(e);
    // GitHub に届かない・混んでいる・設定の食い違い。AI アプリは更新に失敗するので、本番で気づけるよう Sentry にも送る
    await reportWorkerError(e, new Request(options.resource), env.SENTRY_DSN).catch(() => {});
    throw new OAuthError("temporarily_unavailable", { description: "GitHub is unavailable", statusCode: 503 });
  }
  return {
    newProps: next,
    accessTokenScope: options.scope,
    accessTokenTTL: accessTokenTtl(next),
    refreshTokenIdleTTL: Math.max(60, secondsUntil(next.refreshTokenExpiresAt)),
  };
}

/**
 * 道具は rootlore_exec の1つだけ。中で search・read・list・write などのコマンドに振り分ける（worker/mcp_commands.ts）。
 * コマンドを足しても道具の形は変わらない（Reki の reki_exec と同じ作り）。読むだけの許可なら、読むだけの道具として出す
 */
function createServer(context: CommandContext) {
  const server = new McpServer({ name: "rootlore", version: "0.0.2" });
  const write = canWrite(context.scopes);
  server.registerTool(
    "rootlore_exec",
    {
      title: "Rootlore notes",
      description: execDescription(context.scopes),
      inputSchema: z.object({
        command: z.string().min(1).max(100).describe("help, capabilities, describe, or a command such as search"),
        params: z.record(z.string(), z.unknown()).optional().describe("Arguments of the command"),
      }),
      annotations: write
        ? { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
        : { readOnlyHint: true, openWorldHint: false },
    },
    ({ command, params }) => execute(context, command, params ?? {}),
  );
  return server;
}

/** workers-oauth-provider が、トークンを確かめたあとに渡す ctx */
type McpContext = ExecutionContext & { props: Session; auth?: { scope: string[] } };

/** /mcp の中身。トークンの確認はライブラリが済ませている（ctx.props がログインのセッション） */
export const mcpApi = {
  async fetch(request: Request, env: Env, ctx: McpContext): Promise<Response> {
    // ブラウザのページからの呼び出しは、このサイトのものだけ（DNS rebinding 対策。MCP の仕様）
    const url = new URL(request.url);
    const rejected = originValidationResponse(request, [url.hostname]);
    if (rejected) return rejected;
    const session = ctx.props;
    if (!ctx.auth?.scope.includes(READ_SCOPE) || !session.repo || !allowedLogin(env, session.login)) {
      return Response.json({ error: "forbidden" }, { status: 403 });
    }
    const report = (e: unknown) => {
      // GitHub のエラー文はノートのパスを引用することがある。Workers Logs には種類だけ残し、中身は伏せて Sentry に送る（errors.ts）
      console.error(JSON.stringify({ stage: "mcp-error", name: e instanceof Error ? e.constructor.name : typeof e }));
      ctx.waitUntil(reportWorkerError(e, request, env.SENTRY_DSN));
    };
    const shareSync = shareSyncFor(env, { token: session.accessToken, repo: session.repo }, (job) => ctx.waitUntil(job));
    const context: CommandContext = { token: session.accessToken, repo: session.repo, scopes: ctx.auth.scope, report, webUrl: env.WEB_URL, shareSync, actor: actorFromClientName(session.mcpClient) };
    const handler = createMcpHandler(() => createServer(context), {
      // 形の崩れた要求なども来る。記録だけにして、Sentry にはコマンドの失敗（mcp_commands.ts）だけを送る
      onerror: (e) => console.error(e),
    });
    return handler.fetch(request);
  },
};
