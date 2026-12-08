// vault-web: アカウントのページの「AI アプリで使う」。リモートの MCP（Worker の /mcp、worker/mcp.ts）の URL と、
// Claude Code・Codex に足すコマンドを出す。AI アプリに足すと、GitHub でのログインを求められる（worker/mcp_auth.ts）。
// デスクトップ版は手元の MCP（desktop/src-tauri/src/mcp.rs）を持ち、画面の場所も手元なので出さない（vault_web_dialogs.tsx）。
import { Button } from "@silverbulletmd/silverbullet/ui";
import type { Client } from "../client.ts";
import { copyToClipboard } from "../clipboard.ts";
import { t } from "../vault_web_i18n.ts";

/** AI アプリに足すときの名前（コマンドの rootlore） */
const SERVER_NAME = "rootlore";

export function mcpServerUrl(origin: string): string {
  return `${origin}/mcp`;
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

export function McpSection({ client }: { client: Client }) {
  const url = mcpServerUrl(location.origin);
  return (
    <section className="vw-dialog-section">
      <h3>{t("AIアプリで使う", "Use with AI apps")}</h3>
      <p className="vw-account-sub">
        {t(
          "Claude Code や Codex などの AI アプリから、ノートを探して読めるようになります。追加すると GitHub でのログインを求められます。AI アプリはノートを読むだけで、書き換えません。",
          "Let AI apps like Claude Code and Codex search and read your notes. When you add Rootlore, the app asks you to sign in with GitHub. AI apps can only read your notes, not change them.",
        )}
      </p>
      <CopyRow client={client} label={t("MCPサーバーのURL", "MCP server URL")} text={url} />
      <CopyRow client={client} label="Claude Code" text={`claude mcp add --transport http ${SERVER_NAME} ${url}`} />
      <CopyRow client={client} label="Codex" text={`codex mcp add ${SERVER_NAME} --url ${url}`} />
      <p className="vw-account-sub vw-card-note">
        {t(
          "Claude（Web版・デスクトップ版）では、設定の「コネクタ」でこのURLを追加します。",
          "In Claude on the web or desktop, add this URL under Settings > Connectors.",
        )}
      </p>
    </section>
  );
}
