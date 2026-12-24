// vault-web: 設定のページの「AIアプリ（MCP）」。リモートの MCP（Worker の /mcp、worker/mcp.ts）の URL と、
// Claude Code・Codex に足すコマンドを出す。AI アプリに足すと、GitHub でのログインを求められる（worker/mcp_auth.ts）。
// デスクトップ版は画面が手元のサーバーから出るので、リモートの URL は rootlore.app に固定し、
// 内蔵の MCP（desktop/src-tauri/src/mcp.rs、接続の設定は mcp_config.rs が書く mcp.json）の場所も添える。
import { useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { Button } from "@silverbulletmd/silverbullet/ui";
import {
  Check,
  ChevronDown,
  Copy,
  Cpu,
  Download,
  FileText,
  Link,
  MessageSquare,
  Server,
  Terminal,
} from "preact-feather";
import type { Client } from "../client.ts";
import { copyToClipboard } from "../clipboard.ts";
import { recordError } from "../vault_web_error_reports.ts";
import { t } from "../vault_web_i18n.ts";
import { IconLabel, SettingsSection } from "./vault_web_settings_ui.tsx";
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

/** 「コピー」のボタン。label は何をコピーするか（読み上げ用） */
export function CopyButton({ client, label, text, context }: {
  client: Client;
  label: string;
  text: string;
  /** コピーできなかったときの、エラーの報告に付ける名前 */
  context: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await copyToClipboard(text);
      setCopied(true);
      globalThis.setTimeout(() => setCopied(false), 1800);
      client.ui.flashNotification(t("コピーしました", "Copied"), "info");
    } catch (e) {
      recordError(e, context);
      client.ui.flashNotification(
        t("コピーできませんでした。文字を選んでコピーしてください。", "Couldn't copy. Select the text and copy it."),
        "error",
      );
    }
  };
  return (
    <Button
      class="vw-copy-button"
      aria-label={`${copied ? t("コピーしました", "Copied") : t("コピー", "Copy")}: ${label}`}
      onClick={() => void copy()}
    >
      <IconLabel icon={copied ? <Check size={14} /> : <Copy size={14} />}>
        {copied ? t("コピーしました", "Copied") : t("コピー", "Copy")}
      </IconLabel>
    </Button>
  );
}

function CopyRow({
  client,
  label,
  icon,
  text,
}: {
  client: Client;
  label: string;
  icon?: ComponentChildren;
  text: string;
}) {
  return (
    <div className="vw-mcp-row">
      <span className="vw-mcp-label">
        {icon && <span className="vw-mcp-label-icon" aria-hidden="true">{icon}</span>}
        <span>{label}</span>
      </span>
      <div className="vw-mcp-value">
        <input
          type="text"
          readOnly
          value={text}
          aria-label={label}
          spellcheck={false}
          onFocus={(e) => e.currentTarget.select()}
        />
        <CopyButton client={client} label={label} text={text} context="copy mcp setting" />
      </div>
    </div>
  );
}

export function McpSection({ client, desktop = isDesktopApp() }: { client: Client; desktop?: boolean }) {
  const url = mcpServerUrl(location.origin, desktop);
  return (
    <SettingsSection className="vw-mcp" icon={<Cpu size={16} />} title={t("AIアプリ（MCP）", "AI apps (MCP)")}>
      <p className="vw-account-sub">
        {t(
          "Claude Code や Codex などの AI アプリから、ノートを探して読み、作ったり書き換えたりできます。",
          "Let AI apps like Claude Code and Codex search, read, create, and edit your notes.",
        )}
      </p>
      <details className="vw-more">
        <summary>
          <span className="vw-more-chevron" aria-hidden="true"><ChevronDown size={14} /></span>
          {t("使い方と許可", "How it works and permissions")}
        </summary>
        <ul>
          <li>
            {t(
              "追加すると、許可の画面、GitHub でのログイン、リポジトリの選択の順に進みます。",
              "When you add Rootlore, you approve access, sign in with GitHub, and choose a repository.",
            )}
          </li>
          <li>
            {t(
              "読むだけにしたいときは、許可の画面の「詳細設定」を開き、「読み取りだけを許可する」に印を付けます。",
              "To let it only read, open Advanced settings on the consent page and check Only allow reading.",
            )}
          </li>
          <li>
            {t(
              "変更は1件ずつ GitHub の履歴に残ります。",
              "Each change is saved as a commit in your GitHub history.",
            )}
          </li>
          <li>
            {t(
              "ノートを消したり名前を変えたりはできません。",
              "AI apps can't delete or rename notes.",
            )}
          </li>
        </ul>
      </details>
      <CopyRow
        client={client}
        label={t("MCPサーバーのURL", "MCP server URL")}
        icon={<Link size={13} />}
        text={url}
      />
      <div className="vw-mcp-icon">
        <img src={MCP_ICON_URL} width={40} height={40} alt="" />
        <div className="vw-mcp-icon-text">
          <a href={MCP_ICON_URL} download="rootlore-icon.png">
            <IconLabel icon={<Download size={14} />}>
              {t("アイコンをダウンロード", "Download icon")}
            </IconLabel>
          </a>
          <span>{t("コネクタのアイコンに使えます", "Use it as the connector icon")}</span>
        </div>
      </div>
      <CopyRow
        client={client}
        label="Claude Code"
        icon={<Terminal size={13} />}
        text={`claude mcp add --transport http ${SERVER_NAME} ${url}`}
      />
      <CopyRow
        client={client}
        label="Codex"
        icon={<Terminal size={13} />}
        text={`codex mcp add ${SERVER_NAME} --url ${url}`}
      />
      <p className="vw-account-sub vw-card-note">
        <IconLabel icon={<MessageSquare size={13} />}>
          {t(
            "Claude（Web版・デスクトップ版）では、設定の「コネクタ」でこのURLを追加します。",
            "In Claude on the web or desktop, add this URL under Settings > Connectors.",
          )}
        </IconLabel>
      </p>
      {desktop && (
        <div className="vw-mcp-local">
          <h4 className="vw-subhead">
            <span className="vw-subhead-icon" aria-hidden="true"><Server size={15} /></span>
            {t("このパソコンの内蔵サーバー", "Built-in server on this computer")}
          </h4>
          <p className="vw-account-sub">
            {t(
              "このパソコンの AI アプリなら、内蔵サーバーも使えます。Rootlore を開いている間だけ動き、ここで開いているノートを読むだけです。",
              "AI apps on this computer can also use the server built into this app. It runs only while Rootlore is open and only reads the notes open here.",
            )}
          </p>
          <CopyRow
            client={client}
            label={t("接続の設定ファイル", "Connection file")}
            icon={<FileText size={13} />}
            text={localMcpConfigPath(navigator.userAgent)}
          />
        </div>
      )}
    </SettingsSection>
  );
}
