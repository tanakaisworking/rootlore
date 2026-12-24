import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

export type Env = {
  ASSETS: Fetcher;
  /** GitHub App の設定を置く */
  APP_KV: KVNamespace;
  /**
   * リモートの MCP の許可とトークン（workers-oauth-provider が使う。worker/main.ts）。
   * トークンはハッシュだけ、ログインのセッションは暗号化して置かれる
   */
  OAUTH_KV: KVNamespace;
  /** workers-oauth-provider が、/mcp 以外の口（Hono のアプリ）に渡す helper */
  OAUTH_PROVIDER: OAuthHelpers;
  /**
   * ログインしてよい GitHub アカウント（カンマ区切り）。空か無ければ、誰でもログインできる。
   * セルフホストで自分だけに絞るときに使う
   */
  ALLOWED_LOGINS?: string;
  /** 管理画面（/v/admin）を見てよい GitHub アカウント（カンマ区切り） */
  ADMIN_LOGINS: string;
  /** Cookie と KV の暗号化の鍵（secret） */
  SESSION_SECRET: string;
  /** 初期設定の画面を開くための合言葉（secret）。App を作ったあとは使わない */
  SETUP_TOKEN?: string;
  /** 手元の開発だけで使うトークン（`gh auth token`）。localhost 以外では使わない */
  DEV_GITHUB_TOKEN?: string;
  /** 手元の開発で開くリポジトリ（"owner/repo"）。DEV_GITHUB_TOKEN と一緒に使う */
  DEV_GITHUB_REPO?: string;
  /** DEV_GITHUB_REPO のブランチ。無ければ main */
  DEV_GITHUB_BRANCH?: string;
  /** MCP の返事に添える、Web 版の URL の基準（例: https://rootlore.app）。無ければ本番。プレビューや手元の開発で自分の画面に向けるときに使う */
  WEB_URL?: string;
  /** Worker 自身の例外を送る Sentry の DSN（secret）。無ければ送らない（worker/errors.ts） */
  SENTRY_DSN?: string;
  /** 画面とデスクトップ版のエラーを送る Sentry の DSN（secret）。無ければ /api/errors は受け取って捨てる */
  SENTRY_APP_DSN?: string;
  /** /api/errors の回数の上限（wrangler.jsonc の ratelimits） */
  ERRORS_LIMIT?: RateLimit;
  /**
   * 公開したノートの写しを置く R2（worker/share_store.ts）。公開機能は SHARE_ENABLED が "true" のときだけ動く（worker/share_env.ts）。
   * バケットが無い環境（セルフホスト、プレビュー）では、何も起きない
   */
  SHARES?: R2Bucket;
  /** 公開機能の全体の切り替え（"true" のときだけ有効）。無ければ無効 */
  SHARE_ENABLED?: string;
  /**
   * 公開をオンにできる人（GitHub のログイン名をカンマ区切り。全員に開くときは "*"）。SHARE_ENABLED が "true" でも、ここに書いた人にだけ
   * 共有の画面が出て、オンにできる。空や未設定なら誰にも出さない。閲覧・オフ・一覧・管理者の停止は、この値に関わらず使える（worker/share_env.ts）
   */
  SHARE_LOGINS?: string;
  /** 公開の操作（オン・オフ・更新）の回数の上限。持ち主ごと（wrangler.jsonc の ratelimits） */
  SHARE_WRITE_LIMIT?: RateLimit;
  /** 公開ページの閲覧の回数の上限。接続元の IP ごと（wrangler.jsonc の ratelimits） */
  SHARE_VIEW_LIMIT?: RateLimit;
  /**
   * 当社の利用規約・プライバシーポリシーへのリンクを出すホスト名（本番は rootlore.app）。自分のサーバーで動かす人は未設定のままにし、リンクは出ない（worker/legal.ts）
   */
  LEGAL_HOST?: string;
  /** MCP のクライアント登録（/.auth/mcp/register）の回数の上限（wrangler.jsonc の ratelimits、worker/main.ts） */
  MCP_REGISTER_LIMIT?: RateLimit;
};
