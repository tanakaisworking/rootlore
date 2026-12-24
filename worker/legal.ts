// 当社（rootlore.app）の利用規約・プライバシーポリシーへのリンクを出してよいか。
// 自分のサーバーで Rootlore を動かしている人の画面に、当社の規約への同意が出るのは誤りなので、
// 配信しているホスト名が LEGAL_HOST（wrangler.jsonc の vars。本番は rootlore.app）と同じときだけ出す。
// ログイン画面（worker/pages.ts）、公開ページの「問題を報告」（worker/share_page.ts）、画面の設定 /.config の legalLinks
// （共有の画面の「利用規約」）は、すべてこの関数で決める。LEGAL_HOST が無い環境（セルフホスト、プレビュー）では常に出さない。

import type { Env } from "./env";

/** 当社の規約のページ（rootlore-bff が配る）。報告の窓口は「お問い合わせ・違反の報告」の節 */
export const TERMS_URL = "https://rootlore.app/terms";
export const PRIVACY_URL = "https://rootlore.app/privacy";
export const REPORT_URL = TERMS_URL + "#contact";

export function legalLinks(env: Pick<Env, "LEGAL_HOST">, requestUrl: string): boolean {
  if (!env.LEGAL_HOST) return false;
  try {
    return new URL(requestUrl).hostname === env.LEGAL_HOST.toLowerCase();
  } catch {
    return false;
  }
}
