// Worker の入口。リモートの MCP（/mcp）とその OAuth（トークンの発行、クライアントの登録、/.well-known の案内）は
// workers-oauth-provider が受け持ち、それ以外はアプリ（worker/index.ts）に渡す。
// /mcp に来た要求は、ライブラリがトークンを確かめてから worker/mcp.ts に渡す。

import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import app from "./index";
import type { Env } from "./env";
import { MCP_PATH, mcpApi, tokenExchange } from "./mcp";
import { READ_SCOPE, WRITE_SCOPE } from "./mcp_auth";

// OAuth の口は /.auth の下に置く。rootlore.app の根を持つ LP の Worker が、/.auth をこの Worker に渡しているため
// （/mcp と /.well-known/oauth-* も渡してもらう）。認可の画面（/.auth/mcp）は worker/auth.ts
const AUTHORIZE_ENDPOINT = "/.auth/mcp";
const TOKEN_ENDPOINT = "/.auth/mcp/token";
const REGISTER_ENDPOINT = "/.auth/mcp/register";

const providers = new Map<string, OAuthProvider<Env>>();

/**
 * サイトの場所（rootlore.app、プレビュー、手元の wrangler dev）ごとに作る。
 * トークンは、出した場所の /mcp でだけ使える（resource に結び付く）
 */
function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: MCP_PATH,
      apiHandler: mcpApi as unknown as ExportedHandler<Env> & { fetch: NonNullable<ExportedHandler<Env>["fetch"]> },
      defaultHandler: app as unknown as ExportedHandler<Env> & { fetch: NonNullable<ExportedHandler<Env>["fetch"]> },
      authorizeEndpoint: AUTHORIZE_ENDPOINT,
      tokenEndpoint: TOKEN_ENDPOINT,
      // Codex など、クライアントを自分で登録する AI アプリ用（RFC 7591）
      clientRegistrationEndpoint: REGISTER_ENDPOINT,
      // Claude など、クライアントの情報を URL で示す AI アプリ用（wrangler.jsonc の global_fetch_strictly_public と組で有効になる）
      clientIdMetadataDocumentEnabled: true,
      // 書き込み（notes:write）は既定で付き、同意の画面で「読むだけ」を選ぶと付かない（worker/mcp_auth.ts）
      scopesSupported: [READ_SCOPE, WRITE_SCOPE],
      requiredScopes: [READ_SCOPE],
      resourceMetadata: { resource: `${origin}${MCP_PATH}`, resource_name: "Rootlore" },
      tokenExchangeCallback: tokenExchange,
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    // クライアントの登録は誰でも呼べて、1件ごとに OAUTH_KV に90日残る。接続元の IP ごとに回数を絞る（wrangler.jsonc の ratelimits）。
    // 同意の画面は絞らない（人が開くもので、同じ出口の職場から何人もつなぐと、絞ると画面の代わりにエラーが出る）
    if (request.method === "POST" && url.pathname === REGISTER_ENDPOINT && env.MCP_REGISTER_LIMIT) {
      const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
      if (!(await env.MCP_REGISTER_LIMIT.limit({ key })).success) {
        return Response.json(
          { error: "slow_down", error_description: "Too many client registrations. Try again in a minute." },
          { status: 429, headers: { "Retry-After": "60", "Cache-Control": "no-store" } },
        );
      }
    }
    return providerFor(url.origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
