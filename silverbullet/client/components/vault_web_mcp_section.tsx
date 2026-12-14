// vault-web: 設定のページの「AIアプリ（MCP）」。リモートの MCP（Worker の /mcp、worker/mcp.ts）の URL と、
// Claude Code・Codex に足すコマンドを出す。AI アプリに足すと、GitHub でのログインを求められる（worker/mcp_auth.ts）。
// デスクトップ版は画面が手元のサーバーから出るので、リモートの URL は rootlore.app に固定し、
// 内蔵の MCP（desktop/src-tauri/src/mcp.rs、接続の設定は mcp_config.rs が書く mcp.json）の場所も添える。
import { Button } from "@silverbulletmd/silverbullet/ui";
import type { Client } from "../client.ts";
import { copyToClipboard } from "../clipboard.ts";
import { t } from "../vault_web_i18n.ts";
import { isDesktopApp } from "./vault_web_feedback_view.tsx";

/** AI アプリに足すときの名前（コマンドの rootlore） */
const SERVER_NAME = "rootlore";

/** 公開中のサイトの MCP。デスクトップ版はここを使う */
const PUBLIC_MCP_URL = "https://rootlore.app/mcp";

/** コネクタのアイコン（PNG、256×256）。LP（rootlore-bff の public/）が配る。どの画面からも同じ URL を指す */
export const MCP_ICON_URL = "https://rootlore.app/rootlore-icon.png";

export function mcpServerUrl(origin: string, desktop: boolean): string {
  return desktop ? PUBLIC_MCP_URL : `${origin}/mcp`;
}

/** 内蔵の MCP の接続の設定（mcp_config.rs: macOS は app_data_dir、Windows は app_local_data_dir。識別子は tauri.conf.json） */
export function localMcpConfigPath(userAgent: string): string {
  return /Windows/.test(userAgent)
    ? "%LOCALAPPDATA%\\jp.hibachi.rootlore\\mcp.json"
    : "~/Library/Application Support/jp.hibachi.rootlore/mcp.json";
}

function CopyRow({ client, label, text }: { client: Client; label: string; text: string }) {
  const copy = async () => {
    try {
      await copyToClipboard(text);
      client.ui.flashNotification(t("写しました", "Copied"), "info");
    } catch (e) {
      client.reportError(e, "copy mcp setting");
      client.ui.flashNotification(
        t("写せませんでした。欄を選んで写してください。", "Couldn't copy. Select the text and copy it."),
        "error",
      );
    }
  };
  return (
    <div className="vw-mcp-row">
      <span className="vw-mcp-label">{label}</span>
      <div className="vw-mcp-value">
        <input
          type="text"
          readOnly
          value={text}
          aria-label={label}
          spellcheck={false}
          onFocus={(e) => e.currentTarget.select()}
        />
        <Button onClick={() => void copy()}>{t("写す", "Copy")}</Button>
      </div>
    </div>
  );
}

export function McpSection({ client, desktop = isDesktopApp() }: { client: Client; desktop?: boolean }) {
  const url = mcpServerUrl(location.origin, desktop);
  return (
    <section className="vw-dialog-section">
      <h3>{t("AIアプリ（MCP）", "AI apps (MCP)")}</h3>
      <p className="vw-account-sub">
        {t(
          "Claude Code や Codex などの AI アプリから、ノートを探して読み、作ったり書き換えたりできます。AI アプリに追加すると、許可の画面、GitHub でのログイン、リポジトリの選択の順に進みます。読むだけにしたいときは、許可の画面の「詳細設定」を開き、「読み取りだけを許可する」に印を付けます。変更は1件ずつ GitHub の履歴に残ります。ノートを消したり名前を変えたりはできません。",
          "Let AI apps like Claude Code and Codex search, read, create, and edit your notes. When you add Rootlore, the app shows a consent page, then asks you to sign in with GitHub and choose a repository. To let it only read, open Advanced settings on the consent page and check Only allow reading. Each change is saved as a commit in your GitHub history. AI apps can't delete or rename notes.",
        )}
      </p>
      <CopyRow client={client} label={t("MCPサーバーのURL", "MCP server URL")} text={url} />
      <div className="vw-mcp-icon">
        <img src={MCP_ICON_URL} width={40} height={40} alt="" />
        <a href={MCP_ICON_URL} download="rootlore-icon.png">
          {t("アイコンをダウンロード", "Download icon")}
        </a>
        <span>{t("コネクタのアイコンに使えます", "Use it as the connector icon")}</span>
      </div>
      <CopyRow client={client} label="Claude Code" text={`claude mcp add --transport http ${SERVER_NAME} ${url}`} />
      <CopyRow client={client} label="Codex" text={`codex mcp add ${SERVER_NAME} --url ${url}`} />
      <p className="vw-account-sub vw-card-note">
        {t(
          "Claude（Web版・デスクトップ版）では、設定の「コネクタ」でこのURLを追加します。",
          "In Claude on the web or desktop, add this URL under Settings > Connectors.",
        )}
      </p>
      {desktop && (
        <div className="vw-mcp-local">
          <h4>{t("このパソコンの内蔵サーバー", "Built-in server on this computer")}</h4>
          <p className="vw-account-sub">
            {t(
              "上のURLは、どのパソコンからも、クラウドのAIからも使えます。このパソコンのAIアプリなら、アプリの内蔵サーバーも使えます。内蔵サーバーは Rootlore を開いている間だけ動き、ここで開いているノートを読むだけです。アドレスと鍵は次のファイルにあります。",
              "The URL above works from any computer and from AI services in the cloud. AI apps on this computer can also use the server built into this app. It runs only while Rootlore is open and only reads the notes open here. Its address and key are in this file.",
            )}
          </p>
          <CopyRow
            client={client}
            label={t("接続の設定ファイル", "Connection file")}
            text={localMcpConfigPath(navigator.userAgent)}
          />
        </div>
      )}
    </section>
  );
}
