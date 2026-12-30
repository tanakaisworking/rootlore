// vault-web: アプリのページ（設定・アカウントなど）の場所と、その開き方。
// 画面の部品（vault_web_dialogs.tsx）を読み込まずに使えるよう分けている。ノート一覧やホームの
// 「GitHubに接続」がここだけを使い、設定画面の一式（アクセント色の適用など）を引き込まない。
import type { Path } from "@silverbulletmd/silverbullet/lib/ref";
import type { Client } from "../client.ts";
import { requestSettingsTab, settingsTabFor } from "./vault_web_settings_tabs.ts";

export type VaultWebPage = "settings" | "account" | "share" | "skills" | "feedback" | "updates" | "stats";

// 同梱のページ（Library/Std/）の下に置き、vault のノートと名前がぶつからないようにする。
// 場所は日本語のまま変えない（英語の画面でも、ブックマークや履歴が同じページを指すように）。
// タイトル欄とブラウザのタブ名は vaultWebPageTitle() にする（top_bar.tsx、editor_ui.tsx）。
export const pagePaths: Record<VaultWebPage, Path> = {
  settings: "Library/Std/Rootlore/設定.md",
  account: "Library/Std/Rootlore/アカウント.md",
  share: "Library/Std/Rootlore/紹介.md",
  skills: "Library/Std/Rootlore/スキル.md",
  feedback: "Library/Std/Rootlore/要望.md",
  updates: "Library/Std/Rootlore/アップデート履歴.md",
  stats: "Library/Std/Rootlore/統計.md",
};

/** 設定・アカウント・紹介のページを、アプリの中で開く（/v/ の外に出ない） */
export function openVaultWebPage(
  client: Client,
  page: VaultWebPage,
): Promise<void> {
  // アカウント・スキル・要望は設定の画面のタブ。すでにその場所を開いていて、別のタブに居るときも、そのタブへ切り替える
  const tab = settingsTabFor(page);
  return client.navigate({ path: pagePaths[page] }).then(() => {
    if (tab) requestSettingsTab(tab);
  });
}
