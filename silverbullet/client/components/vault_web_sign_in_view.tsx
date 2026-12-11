// vault-web: ログインしていない（セッションが切れた）ときに、ノートの URL を開いた画面。
// AI（MCP・CLI）が返した URL をスマホで開くと、サイドバーが閉じていて「連携してはじめる」が見えない。
// 「見つかりません」と出すと消えたように見えるので、本文の場所でログインを案内し、ログインのあとはこのノートに戻す。
// 出すかどうかは content_manager.ts が決める（見本・ホーム・設定などのページには出さない）
import type { Client } from "../client.ts";
import { t } from "../vault_web_i18n.ts";
import { loginUrl } from "../vault_web_fetch.ts";
import { PageFrame } from "./vault_web_page_frame.tsx";

export function signInToOpenTitle(): string {
  return t("ログインが必要です", "Sign in required");
}

/**
 * 無いページを開いたとき、「見つかりません」の代わりにログインを案内するか。ログインしていないときだけ。
 * ホームは起動直後にまだ作れていないだけなので除く（スクリプトを読んだあとで開き直す。client.ts）
 */
export function signInNeededFor(
  client: Pick<Client, "bootConfig" | "getIndexRef">,
  pageName: string,
): boolean {
  return (
    client.bootConfig.connected === false &&
    pageName !== client.getIndexRef().path.replace(/\.md$/, "")
  );
}

/** このページで案内を出すか（content_manager.ts が、無いページとして開いたもの） */
export function showSignInToOpen(client: Client, path: string | undefined): boolean {
  if (!path) return false;
  const name = path.replace(/\.md$/, "");
  return client.contentManager?.missingPageShown === name && signInNeededFor(client, name);
}

/** href は今の画面の URL。ログインのあとに戻る場所になる */
export function SignInToOpenView({ href }: { href: string | undefined }) {
  return (
    <PageFrame title={signInToOpenTitle()} className="vw-home">
      <section className="vw-home-welcome">
        <h2>{t("ログインすると、このノートを開けます", "Sign in to open this note")}</h2>
        <p>
          {t(
            "ノートはGitHubのリポジトリにあります。ログインが切れた場合も、もう一度ログインすれば開けます。ログインのあとは、このノートに戻ります。",
            "Your notes are in your GitHub repository. If your session has ended, sign in again to open this note. You'll come back here afterward.",
          )}
        </p>
        <a className="vw-home-connect" href={loginUrl(href)}>
          {t("ログイン", "Sign in")}
        </a>
      </section>
    </PageFrame>
  );
}
