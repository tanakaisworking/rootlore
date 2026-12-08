// リモートの MCP（https://<このサイト>/mcp）。Claude Code・Codex・Claude などの AI アプリが、ログインした人のノートを探して読む。
// - 認可は OAuth 2.1（MCP の仕様）。Worker が認可サーバーになり、本人の確認は GitHub のログイン（worker/auth.ts）に任せる。
//   ライブラリは Cloudflare の workers-oauth-provider（worker/main.ts）。同意の画面と GitHub への受け渡しは worker/mcp_auth.ts
// - MCP のトークンに結び付けて持つのは、ログインのセッション（GitHub のトークンと、選んだリポジトリ）。ライブラリが暗号化して KV に置く。
//   ノートは、そのトークンで GitHub から読むだけ。読めるのは、その人が GitHub で許可したリポジトリのうち、ログインで選んだ1つ
// - 道具は読むだけ（search_notes・read_note・list_notes）。名前と返す形はデスクトップ版（desktop/src-tauri/src/mcp.rs）と同じ

import { GrantType, OAuthError, type TokenExchangeCallbackOptions } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler, McpServer, originValidationResponse } from "@modelcontextprotocol/server";
import { z } from "zod";
import { allowedLogin } from "./auth";
import { loadAppConfig } from "./app_config";
import type { Env } from "./env";
import { reportWorkerError } from "./errors";
import { refreshToken, TokenRejected } from "./github";
import { READ_SCOPE } from "./mcp_auth";
import { GitHubUnauthorized, listNotes, NotesError, readNote, searchNotes, type NotesRepo } from "./notes";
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
    accessTokenTTL: accessTokenTtl(next),
    refreshTokenIdleTTL: Math.max(60, secondsUntil(next.refreshTokenExpiresAt)),
  };
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/** 道具の答え。デスクトップ版と同じく、結果の JSON を文字で返す。失敗は isError にして、AI に読める文で返す */
async function answer(run: () => Promise<unknown>, report: (e: unknown) => void): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: JSON.stringify(await run()) }] };
  } catch (e) {
    if (e instanceof NotesError) return { content: [{ type: "text", text: e.message }], isError: true };
    if (e instanceof GitHubUnauthorized) {
      return {
        content: [{ type: "text", text: "GitHub がこのログインを受け付けませんでした。AI アプリで Rootlore にログインし直してください。" }],
        isError: true,
      };
    }
    report(e);
    return {
      content: [{ type: "text", text: "GitHub からノートを読めませんでした。少し待ってから、もう一度試してください。" }],
      isError: true,
    };
  }
}

/** 道具の説明と引数は desktop/src-tauri/src/mcp.rs の tools_list と同じ */
function createServer(token: string, repo: NotesRepo, report: (e: unknown) => void) {
  const server = new McpServer({ name: "rootlore", version: "0.0.1" });
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  server.registerTool(
    "search_notes",
    {
      description:
        "Rootlore の Vault（GitHub が正本の Markdown ノート）を、言葉で探す。名前と本文の両方を見て、当たった行を返す。言い換えて何度か探すとよい。",
      inputSchema: z.object({
        query: z.string().describe("探す言葉。空白で区切ると全部を含むノート"),
        limit: z.number().optional(),
        prefix: z.string().optional().describe("フォルダで絞る（例: 0_AgentBrain/）"),
      }),
      annotations: readOnly,
    },
    (args) => answer(() => searchNotes(token, repo, args), report),
  );
  server.registerTool(
    "read_note",
    {
      description: "ノートを読む。path は Vault の中の場所（例: 0_AgentBrain/INDEX.md）。",
      inputSchema: z.object({ path: z.string() }),
      annotations: readOnly,
    },
    (args) => answer(() => readNote(token, repo, args), report),
  );
  server.registerTool(
    "list_notes",
    {
      description: "ノートの場所の一覧。prefix でフォルダを絞る。",
      inputSchema: z.object({ prefix: z.string().optional(), limit: z.number().optional() }),
      annotations: readOnly,
    },
    (args) => answer(() => listNotes(token, repo, args), report),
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
      console.error(e);
      ctx.waitUntil(reportWorkerError(e, request, env.SENTRY_DSN));
    };
    const handler = createMcpHandler(() => createServer(session.accessToken, session.repo!, report), {
      // 形の崩れた要求なども来る。記録だけにして、Sentry には道具の失敗（answer）だけを送る
      onerror: (e) => console.error(e),
    });
    return handler.fetch(request);
  },
};
