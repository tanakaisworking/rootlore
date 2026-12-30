// vault-web: 設定の画面の上に並ぶタブ。どの欄がどのタブにあるか、ページ（コマンド・直接のアドレス）からどのタブへ着くか、
// ほかの画面（Obsidian の案内など）から特定のタブを開く合図を、画面の部品から分けて持つ。
import type { VaultWebPage } from "./vault_web_pages.ts";

export type SettingsTab = "account" | "display" | "integrations" | "skills" | "feedback" | "help";

/** 並ぶ順。いちばん左（アカウント）が、設定を開いたときの最初のタブ */
export const settingsTabs: SettingsTab[] = ["account", "display", "integrations", "skills", "feedback", "help"];

export const defaultSettingsTab: SettingsTab = "account";

/** そのページを開いたときに着くタブ。設定そのもの（と、タブを持たないページ）は undefined */
export function settingsTabFor(page: VaultWebPage): SettingsTab | undefined {
  if (page === "account") return "account";
  if (page === "skills") return "skills";
  if (page === "feedback") return "feedback";
  return undefined;
}

/** 設定を開き直したときに前のタブへ戻すための覚え（言語を変えると画面を読み込み直すので、そのあとも同じタブに居られる） */
export const settingsTabStorageKey = "vw-settings-tab";

export function parseSettingsTab(value: string | null | undefined): SettingsTab | undefined {
  return settingsTabs.find((tab) => tab === value);
}

export const settingsTabEvent = "vw-settings-tab";

/** 設定の画面が開いていれば、そのタブへ切り替えさせる（まだ開いていなければ何も起きない。呼ぶ側が開いたあとにもう一度呼ぶ） */
export function requestSettingsTab(tab: SettingsTab): void {
  globalThis.dispatchEvent?.(new CustomEvent(settingsTabEvent, { detail: tab }));
}
