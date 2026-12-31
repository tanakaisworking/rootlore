// vault-web: 設定のページ。アカウント・スキル・要望・ログアウトも、設定の欄として同じ画面に並ぶ。
// 左のサイドバーと細い帯の下のボタン、またはコマンド（Vault: Settings / Account / Skills / Feedback）から開く（後の3つは、設定の該当の欄までスクロールする）。
// ノートと同じようにページとして開く（アドレス、戻る・進む、タイトル欄もノートと同じ）。
// ページの中身は content_manager.ts が仮に作り、本文の代わりにこの画面を出す（editor_ui.tsx）。
// 元の設定画面（Configuration: Open）は CONFIG.md に書き込むので、読み取り専用の vault-web では使えない。
// 設定はこの端末だけに残す（vault には書かない）。
import { useEffect, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import {
  AlertCircle,
  BarChart2,
  Book,
  Check,
  Clock,
  Command,
  Cpu,
  Droplet,
  ExternalLink,
  GitBranch,
  Github,
  Globe,
  HardDrive,
  HelpCircle,
  Lock,
  LogOut,
  Monitor,
  Moon,
  Package,
  RefreshCw,
  Settings,
  Send,
  Share2,
  Sun,
  Trash2,
  Type,
  User,
} from "preact-feather";
import { Button } from "@silverbulletmd/silverbullet/ui";
import {
  Choices,
  IconLabel,
  SettingsSection,
  SettingsTabPanel,
  SettingsTabs,
  Switch,
  type TabItem,
} from "./vault_web_settings_ui.tsx";
import {
  defaultSettingsTab,
  type SettingsTab,
  parseSettingsTab,
  settingsTabEvent,
  settingsTabFor,
  settingsTabStorageKey,
  settingsTabs,
} from "./vault_web_settings_tabs.ts";
import type { Client } from "../client.ts";
import type { CommandHook } from "../plugos/hooks/command.ts";
import { shortcutKeys, vaultShortcuts } from "../vault_web_shortcuts.ts";
import { keyboardHint } from "../../plug-api/lib/shortcut.ts";
import { version } from "../../version.json";
import { HomeView } from "./vault_web_home_view.tsx";
import { StatsView } from "./vault_web_stats_view.tsx";
import { ShareView } from "./vault_web_share_view.tsx";
import { SkillsView } from "./vault_web_skills_view.tsx";
import { FeedbackView, isDesktopApp } from "./vault_web_feedback_view.tsx";
import { McpSection } from "./vault_web_mcp_section.tsx";
import { LinkShareSection } from "./vault_web_link_share_section.tsx";
import { shareManageAvailable } from "../vault_web_link_share.ts";
import { ObsidianSyncSection } from "./vault_web_obsidian_sync_section.tsx";
import { ReleaseNotesView } from "./vault_web_release_notes_view.tsx";
import { PageFrame as CommonPageFrame } from "./vault_web_page_frame.tsx";
import { githubApiFetch, loginUrl } from "../vault_web_fetch.ts";
import { clearLastSync, readLastSync, subscribeLastSync } from "../vault_web_last_sync.ts";
import { openOnboarding } from "../vault_web_onboarding.ts";
import { hasDesktopApp, readLinkTarget, saveLinkTarget } from "../vault_web_open_in_app.ts";
import { clearAllDrafts } from "../vault_web_save.ts";
import { errorReportsEnabled, saveErrorReportsSetting } from "../vault_web_error_reports.ts";
import { fileTimeFormat, fileTimesEnabled, saveFileTimeFormat, saveFileTimesSetting } from "../vault_web_file_times_setting.ts";
import { isInlineEditing } from "../vault_web_inline_edit.ts";
import { NotFoundView, SyncingView, UnconfirmedView } from "./vault_web_unconfirmed_view.tsx";
import { showSignInToOpen, SignInToOpenView } from "./vault_web_sign_in_view.tsx";
import {
  accentPresets,
  accentVariables,
  clearAccent,
  readAccent,
  saveAccent,
} from "../vault_web_accent.ts";
import {
  clearLanguageSetting,
  language,
  type LanguageSetting,
  languageSetting,
  saveLanguageSetting,
  t,
} from "../vault_web_i18n.ts";

import { openVaultWebPage, pagePaths, type VaultWebPage } from "./vault_web_pages.ts";

// ページの場所と開き方は vault_web_pages.ts（ノート一覧などが、この画面一式を読み込まずに使う）
export { openVaultWebPage, type VaultWebPage };

const pageTitles: Record<VaultWebPage, string> = {
  settings: t("設定", "Settings"),
  account: t("アカウント", "Account"),
  share: t("紹介", "Share"),
  skills: t("スキル", "Skills"),
  feedback: t("要望", "Feedback"),
  updates: t("アップデート履歴", "Update History"),
  stats: t("統計", "Stats"),
};

/** その場所が設定やアカウントのページなら、どちらか */
export function vaultWebPageFor(path: string | undefined): VaultWebPage | undefined {
  return (Object.keys(pagePaths) as VaultWebPage[]).find(
    (page) => pagePaths[page] === path,
  );
}

/** アカウント・スキル・要望は設定の画面の中の欄なので、タイトル欄とタブ名は「設定」 */
export function vaultWebPageTitle(page: VaultWebPage): string {
  return page === "account" || page === "skills" || page === "feedback"
    ? pageTitles.settings
    : pageTitles[page];
}

/**
 * タイトル欄とブラウザのタブ名に、場所の代わりに出す名前。設定とアカウントのページ、
 * 最初のページ（ホーム。場所は日本語の「ホーム」のまま）。ほかは undefined
 */
export function vaultWebTitleFor(path: string, indexPath?: string): string | undefined {
  const page = vaultWebPageFor(path);
  if (page) return vaultWebPageTitle(page);
  if (path === indexPath) return t("ホーム", "Home");
  return undefined;
}

/**
 * 上部のバーのファイル名の欄に出す名前。ファイルでないページ（設定、アカウント、vault に
 * ノートがなく GitHub から作ったホーム）は空にする。ブラウザのタブ名は vaultWebTitleFor のまま
 */
export function vaultWebTopBarName(
  path: string,
  indexPath: string | undefined,
  homeShown: string | undefined,
): string | undefined {
  if (vaultWebPageFor(path)) return "";
  if (homeShown !== undefined && homeShown === path.replace(/\.md$/, "")) return "";
  return vaultWebTitleFor(path, indexPath);
}

/** content_manager.ts で仮に作るページの中身（画面では本文の代わりに VaultWebPageView が出る） */
export function vaultWebPageText(page: VaultWebPage): string {
  return `# ${vaultWebPageTitle(page)}\n`;
}

export function registerVaultWebDialogCommands(
  client: Client,
  hook: CommandHook,
): void {
  hook.registerCommand({
    name: "Vault: Settings",
    ...shortcutKeys("Vault: Settings"),
    run: () => openVaultWebPage(client, "settings"),
  });
  hook.registerCommand({
    name: "Vault: Account",
    run: () => openVaultWebPage(client, "account"),
  });
  hook.registerCommand({
    name: "Vault: Share",
    run: () => openVaultWebPage(client, "share"),
  });
  hook.registerCommand({
    name: "Vault: Skills",
    run: () => openVaultWebPage(client, "skills"),
  });
  hook.registerCommand({
    name: "Vault: Feedback",
    run: () => openVaultWebPage(client, "feedback"),
  });
  hook.registerCommand({
    name: "Vault: Update History",
    run: () => openVaultWebPage(client, "updates"),
  });
  hook.registerCommand({
    name: "Vault: Stats",
    run: () => openVaultWebPage(client, "stats"),
  });
}

// --- 本文の文字の大きさ（localStorage に残し、html の属性で CSS を切り替える） ---

export type FontSize = "small" | "normal" | "large";
const fontSizeKey = "vw-font-size";

export function readFontSize(storage: Pick<Storage, "getItem"> | undefined): FontSize {
  const value = storage?.getItem(fontSizeKey);
  return value === "small" || value === "large" ? value : "normal";
}

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined; // 保存を止めているブラウザ
  }
}

export function applyFontSize(size: FontSize, root?: HTMLElement): void {
  const el = root ?? globalThis.document?.documentElement;
  if (!el) return;
  if (size === "normal") delete el.dataset.vwFontSize;
  else el.dataset.vwFontSize = size;
}

function saveFontSize(size: FontSize): void {
  const store = storage();
  try {
    if (size === "normal") store?.removeItem(fontSizeKey);
    else store?.setItem(fontSizeKey, size);
  } catch {
    // 保存できなくても、この画面を開いている間は効く
  }
  applyFontSize(size);
}

// 起動したらすぐ当てる（本文が一瞬標準の大きさで出ないように）
applyFontSize(readFontSize(storage()));

// --- 配色（元の「Editor: Toggle Dark Mode」と同じ場所に残す: clientStore の darkMode） ---
// 元の仕組みは拡張機能の読み込みを待ってから当てるので、開いてしばらくは端末の配色で出てしまう。
// 起動してすぐ当てられるように、localStorage にも写しておく（VaultWebDialogs が最初に当てる）。

export type ColorScheme = "auto" | "light" | "dark";
const colorSchemeKey = "vw-color-scheme";

export function readColorScheme(
  storage: Pick<Storage, "getItem"> | undefined,
): ColorScheme {
  const value = storage?.getItem(colorSchemeKey);
  return value === "light" || value === "dark" ? value : "auto";
}

function darkModeOf(scheme: ColorScheme): boolean | undefined {
  return scheme === "auto" ? undefined : scheme === "dark";
}

function currentColorScheme(client: Client): ColorScheme {
  const dark = client.ui.viewState.uiOptions.darkMode;
  return dark === undefined ? "auto" : dark ? "dark" : "light";
}

async function setColorScheme(client: Client, scheme: ColorScheme) {
  const value = darkModeOf(scheme);
  client.ui.viewDispatch({ type: "set-ui-option", key: "darkMode", value });
  try {
    if (scheme === "auto") storage()?.removeItem(colorSchemeKey);
    else storage()?.setItem(colorSchemeKey, scheme);
  } catch {
    // 下の clientStore には残る
  }
  if (value === undefined) await client.ds.delete(["client", "darkMode"]);
  else await client.ds.set(["client", "darkMode"], value);
}

/**
 * この端末のデータを消す（この画面の設定も）。
 * 元の client.wipeClient() は Service Worker の返事を待つが、返事が来ずに止まることがある。
 * 待つのは少しだけにして、そのあと自分で消す。開いている接続がある分は、読み込み直したときに消える。
 */
export async function wipeThisDevice(client: Client, waitMs = 3000): Promise<void> {
  try {
    storage()?.removeItem(fontSizeKey);
    storage()?.removeItem(colorSchemeKey);
    saveLinkTarget(storage(), "app");
  } catch {
    // 消せなくても続ける
  }
  clearAccent();
  clearLastSync();
  clearLanguageSetting();
  // 下書きには編集前の本文も入っている。残すと、共有の端末でノートの中身が読めてしまう
  clearAllDrafts();
  await Promise.race([
    client.wipeClient().catch((e) => console.warn("wipeClient failed", e)),
    new Promise((resolve) => setTimeout(resolve, waitMs)),
  ]);
  for (const registration of (await navigator.serviceWorker?.getRegistrations()) ?? []) {
    await registration.unregister();
  }
  for (const db of (await indexedDB.databases?.()) ?? []) {
    if (db.name) indexedDB.deleteDatabase(db.name);
  }
  for (const key of (await globalThis.caches?.keys()) ?? []) {
    await caches.delete(key);
  }
}

// --- 部品 ---

/** テーマカラー。用意した色の丸と、好きな色を選ぶ欄 */
function AccentChoices({ value, onChange }: { value: string; onChange: (color: string) => void }) {
  const preset = accentPresets.some((p) => p.color === value);
  return (
    <div className="vw-accents" role="radiogroup" aria-label={t("テーマカラー", "Accent color")}>
      {accentPresets.map((p) => {
        const contrast = accentVariables(p.color)["--vw-accent-contrast"] ?? "#fff";
        return (
          <button
            type="button"
            key={p.color}
            role="radio"
            aria-checked={value === p.color}
            aria-label={t(p.ja, p.en)}
            title={t(p.ja, p.en)}
            className="vw-accent-swatch"
            style={{ "--vw-swatch": p.color, "--vw-swatch-check": contrast }}
            onClick={() => onChange(p.color)}
          >
            {value === p.color && <Check size={15} aria-hidden="true" />}
          </button>
        );
      })}
      <label className="vw-accent-custom" data-checked={preset ? undefined : "true"}>
        <input
          type="color"
          value={value}
          onInput={(e) => onChange((e.currentTarget as HTMLInputElement).value)}
        />
        {t("好きな色", "Custom")}
        {!preset && <Check size={13} aria-hidden="true" />}
      </label>
    </div>
  );
}

/** 押すと、その場で「本当に〜しますか」を出す。元の確認画面はボタンが英語なので使わない */
function ConfirmAction({
  label,
  icon,
  tone = "default",
  question,
  confirmLabel,
  busyLabel,
  onConfirm,
}: {
  label: string;
  icon?: ComponentChildren;
  /** 入口のボタンを、消す操作の見た目（赤い枠）にする */
  tone?: "default" | "danger";
  question: string;
  confirmLabel: string;
  busyLabel: string;
  onConfirm: () => Promise<void>;
}) {
  const [step, setStep] = useState<"idle" | "asking" | "busy">("idle");
  if (step === "idle") {
    return (
      <Button
        class={tone === "danger" ? "vw-button-danger-outline" : undefined}
        onClick={() => setStep("asking")}
      >
        <IconLabel icon={icon}>{label}</IconLabel>
      </Button>
    );
  }
  return (
    <div className="vw-confirm" role="alert">
      <p>{question}</p>
      <div className="vw-confirm-buttons">
        <Button disabled={step === "busy"} onClick={() => setStep("idle")}>
          {t("キャンセル", "Cancel")}
        </Button>
        <Button
          variant="danger"
          disabled={step === "busy"}
          onClick={() => {
            setStep("busy");
            void onConfirm().catch(() => setStep("asking"));
          }}
        >
          {step === "busy" ? busyLabel : confirmLabel}
        </Button>
      </div>
    </div>
  );
}

function PageFrame({ page, children }: { page: VaultWebPage; children: ComponentChildren }) {
  return (
    <CommonPageFrame title={pageTitles[page]} className="vw-dialog">
      {children}
    </CommonPageFrame>
  );
}

/** ブラウザ版の設定のページ。アプリからは、ブラウザの設定を読み書きできないので、ここへ案内する */
const WEB_SETTINGS_URL = encodeURI(`https://rootlore.app/v/${pagePaths.settings.replace(/\.md$/, "")}`);

/** ノートのリンクを、アプリとブラウザのどちらで開くか（vault_web_open_in_app.ts） */
export function LinkTargetSection({ desktop = isDesktopApp() }: { desktop?: boolean } = {}) {
  const [target, setTarget] = useState(() => readLinkTarget(storage()));
  const title = t("ノートのリンクの開き方", "Opening note links");
  if (desktop) {
    return (
      <SettingsSection icon={<ExternalLink size={16} />} title={title}>
        <p>
          {t(
            "Rootloreのノートのリンクをアプリとブラウザのどちらで開くかは、ふだん使うブラウザで設定します。",
            "Choose whether Rootlore note links open in the app or the browser from the browser you normally use.",
          )}
        </p>
        <p className="vw-card-note">
          <a href={WEB_SETTINGS_URL} target="_blank" rel="noopener noreferrer">
            {t("ブラウザで設定を開く", "Open settings in browser")}
          </a>
        </p>
      </SettingsSection>
    );
  }
  return (
    <SettingsSection icon={<ExternalLink size={16} />} title={title}>
      <Choices
        label={title}
        value={target}
        options={[
          ["app", t("アプリで開く", "Open in app"), <Monitor size={15} />],
          ["browser", t("ブラウザで開く", "Open in browser"), <Globe size={15} />],
        ]}
        onChange={(value) => {
          setTarget(value);
          try {
            saveLinkTarget(storage(), value);
          } catch {
            // 保存できないブラウザでは、アプリを起動しない（noteArrival）
          }
        }}
      />
      <p className="vw-dialog-note vw-card-note">
        {t(
          "ほかのアプリやサイトからRootloreのノートのリンクを開くときの設定です。アプリを開けないときは、ブラウザでノートを読めます。",
          "Applies when you open a Rootlore note link from another app or site. If the app can't open, you can read the note in your browser.",
        )}
      </p>
    </SettingsSection>
  );
}

const settingsSectionIds: Partial<Record<VaultWebPage, string>> = {
  account: "vw-settings-account",
  skills: "vw-settings-skills",
  feedback: "vw-settings-feedback",
};

/**
 * そのページ（コマンドや直接のアドレス）で着く欄の id。設定そのものは先頭のまま（undefined）。
 * 未接続のアカウントは、ログインの入口（接続の欄）がアカウントの欄の上にあるので、そこへ着く
 */
export function settingsScrollTargetId(page: VaultWebPage, connected: boolean): string | undefined {
  if (page === "account" && !connected) return "vw-settings-connect";
  return settingsSectionIds[page];
}

/** 設定の画面の中の、その欄の先頭まで動かし、フォーカスも移す（キーボードと読み上げの利用者が着いた場所を知るため） */
function goToSettingsSection(id: string): void {
  const section = document.getElementById(id);
  if (!section) return;
  section.scrollIntoView({ block: "start" });
  section.tabIndex = -1;
  section.focus({ preventScroll: true });
}

/**
 * ページを開いたら、その欄まで動かす。欄の中身は読み込みで高さが変わるので、少し待ってもう一度合わせる。
 * 2回目は、利用者が自分でスクロールや入力を始めていたら行わない。戻り値は予約の取り消し
 */
function scrollToSettingsSection(page: VaultWebPage, connected: boolean): (() => void) | undefined {
  const id = settingsScrollTargetId(page, connected);
  if (!id) return undefined;
  let touched = false;
  const touch = () => {
    touched = true;
  };
  const events = ["wheel", "touchstart", "keydown", "mousedown"] as const;
  for (const name of events) addEventListener(name, touch, { once: true, passive: true });
  const first = requestAnimationFrame(() => goToSettingsSection(id));
  const second = setTimeout(() => {
    if (!touched) goToSettingsSection(id);
  }, 500);
  return () => {
    cancelAnimationFrame(first);
    clearTimeout(second);
    for (const name of events) removeEventListener(name, touch);
  };
}

function readSessionValue(key: string): string | null {
  try {
    return globalThis.sessionStorage?.getItem(key) ?? null;
  } catch {
    return null;
  }
}

function writeSessionValue(key: string, value: string): void {
  try {
    globalThis.sessionStorage?.setItem(key, value);
  } catch {
    // 保存できなくても、タブは切り替わる
  }
}

function SettingsPage({ client, focus }: { client: Client; focus: VaultWebPage }) {
  const [scheme, setScheme] = useState(currentColorScheme(client));
  // 開いたときのタブ。アカウント・スキル・要望のコマンドと直接のアドレスは、そのタブに着く
  // 前に開いていたタブ（言語を変えると画面を読み込み直すので、覚えておく）は、タブを決めないページ（設定）で使う
  const [tab, setTab] = useState<SettingsTab>(
    settingsTabFor(focus) ?? parseSettingsTab(readSessionValue(settingsTabStorageKey)) ?? defaultSettingsTab,
  );
  // 一度開いたタブ。中身は開いたときに初めて描き、開いたあとは隠すだけで残す
  const [opened, setOpened] = useState<SettingsTab[]>([tab]);
  useEffect(() => {
    setOpened((prev) => (prev.includes(tab) ? prev : [...prev, tab]));
    writeSessionValue(settingsTabStorageKey, tab);
  }, [tab]);
  // 同じ設定の画面のまま、別のコマンドで開き直されたとき、そのタブへ切り替える
  useEffect(() => {
    const target = settingsTabFor(focus);
    if (target) setTab(target);
  }, [focus]);
  // ほかの画面（Obsidian の案内など）が、特定のタブを開かせる
  useEffect(() => {
    const onTab = (event: Event) => setTab((event as CustomEvent<SettingsTab>).detail);
    addEventListener(settingsTabEvent, onTab);
    return () => removeEventListener(settingsTabEvent, onTab);
  }, []);
  // 着いたタブの中の、その欄の先頭までスクロールしてフォーカスを移す。
  // 欄の中身は読み込みで高さが変わるので、少し待ってもう一度合わせる
  // タブを切り替えるたびには動かさない（キーでタブを移っている最中に、フォーカスを奪わないため）
  useEffect(() => scrollToSettingsSection(focus, !!client.bootConfig.githubRepo), [focus]);
  const tabMeta: Record<SettingsTab, { label: string; icon: ComponentChildren }> = {
    account: { label: t("アカウント", "Account"), icon: <User size={15} /> },
    display: { label: t("表示", "Display"), icon: <Sun size={15} /> },
    integrations: { label: t("連携", "Integrations"), icon: <Cpu size={15} /> },
    skills: { label: t("スキル", "Skills"), icon: <Package size={15} /> },
    feedback: { label: t("要望", "Feedback"), icon: <Send size={15} /> },
    help: { label: t("ヘルプ・データ", "Help and data"), icon: <HelpCircle size={15} /> },
  };
  // 並びは settingsTabs（vault_web_settings_tabs.ts）が決める
  const tabItems: TabItem<SettingsTab>[] = settingsTabs.map((id) => ({ id, ...tabMeta[id] }));
  const panel = (id: SettingsTab, children: ComponentChildren) => (
    <SettingsTabPanel idPrefix="vw-settings" id={id} active={tab === id} opened={opened.includes(id)}>
      {children}
    </SettingsTabPanel>
  );
  const [fontSize, setFontSize] = useState(readFontSize(storage()));
  const [accent, setAccent] = useState(readAccent(storage()));
  const [errorReports, setErrorReports] = useState(errorReportsEnabled() ? "on" : "off");
  const [fileTimesOn, setFileTimesOn] = useState(fileTimesEnabled());
  const [timeFormat, setTimeFormat] = useState(fileTimeFormat());
  return (
    <PageFrame page="settings">
      <SettingsTabs
        label={t("設定の項目", "Settings sections")}
        idPrefix="vw-settings"
        tabs={tabItems}
        value={tab}
        onChange={setTab}
      />
      {panel("account", (
        <>
        {/* 接続の案内とアカウントは、ログインの有無で最も困る人のために、いちばん左のタブの先頭に置く */}
        <AccountSections client={client} />
        <SignOutSection client={client} />
        </>
      ))}
      {panel("display", (
        <>
        <SettingsSection icon={<Globe size={16} />} title={t("言語", "Language")}>
          <Choices<LanguageSetting>
            label={t("言語", "Language")}
            value={languageSetting}
            options={[
              ["auto", t("システム言語", "System language"), <Monitor size={15} />],
              // 選ぶ人がその言語を読めるとは限らないので、言語の名前はその言語で書く
              ["en", "English", <span className="vw-lang-glyph">A</span>],
              ["ja", "日本語", <span className="vw-lang-glyph">あ</span>],
            ]}
            onChange={(value) => {
              if (value === languageSetting) return;
              saveLanguageSetting(value);
              location.reload();
            }}
          />
        </SettingsSection>
        <SettingsSection icon={<Sun size={16} />} title={t("テーマ", "Theme")}>
          <Choices
            label={t("テーマ", "Theme")}
            tiles
            value={scheme}
            options={[
              ["auto", t("システム", "System"), <Monitor size={20} />],
              ["light", t("ライト", "Light"), <Sun size={20} />],
              ["dark", t("ダーク", "Dark"), <Moon size={20} />],
            ]}
            onChange={(value) => {
              setScheme(value);
              void setColorScheme(client, value).catch((e) =>
                client.reportError(e, "save color scheme"),
              );
            }}
          />
        </SettingsSection>
        <SettingsSection icon={<Droplet size={16} />} title={t("テーマカラー", "Accent color")}>
          <AccentChoices
            value={accent}
            onChange={(color) => {
              setAccent(color);
              saveAccent(color);
            }}
          />
        </SettingsSection>
        <SettingsSection icon={<Type size={16} />} title={t("文字サイズ", "Text size")}>
          <Choices
            label={t("文字サイズ", "Text size")}
            value={fontSize}
            options={[
              ["small", t("小", "Small"), <span className="vw-size-glyph" data-size="small">A</span>],
              ["normal", t("標準", "Default"), <span className="vw-size-glyph" data-size="normal">A</span>],
              ["large", t("大", "Large"), <span className="vw-size-glyph" data-size="large">A</span>],
            ]}
            onChange={(value) => {
              setFontSize(value);
              saveFontSize(value);
              client.editorView?.requestMeasure();
            }}
          />
        </SettingsSection>
        <SettingsSection icon={<Clock size={16} />} title={t("ファイル一覧に最終更新を表示", "Show last updated in file list")}>
          <div className="vw-switch-row">
            <Switch
              label={t("ファイル一覧に最終更新を表示", "Show last updated in file list")}
              checked={fileTimesOn}
              onChange={(on) => {
                setFileTimesOn(on);
                saveFileTimesSetting(on);
              }}
            />
          </div>
          <Choices
            label={t("最終更新の表記", "Last updated format")}
            value={timeFormat}
            disabled={!fileTimesOn}
            options={[
              ["short", t("英字略（3h・1d）", "Compact (3h, 1d)")],
              ["locale", t("日本語（3時間・1日）", "Standard (3 hr, 1 day)")],
            ]}
            onChange={(value) => {
              const next = value === "locale" ? "locale" : "short";
              setTimeFormat(next);
              saveFileTimeFormat(next);
            }}
          />
        </SettingsSection>
        </>
      ))}
      {panel("integrations", (
        <>
        {(isDesktopApp() || hasDesktopApp(globalThis.navigator)) && <LinkTargetSection />}
        {/* AI アプリからノートを読む（MCP）。URL・足し方・内蔵サーバーとの使い分けはここだけに書く */}
        <McpSection client={client} />
        {/* Obsidian で編集する同期フォルダ（デスクトップ版だけ。同期は CLI の常駐が続ける） */}
        {isDesktopApp() && <ObsidianSyncSection client={client} />}
        </>
      ))}
      {panel("skills", (
        <>
        <SettingsSection id="vw-settings-skills" icon={<Package size={16} />} title={t("スキル", "Skills")}>
          <SkillsView
            client={client}
            onConnect={() => {
              // いまがアカウントの場所のままだと遷移は何も起きないので、欄へは直接動かす
              void openVaultWebPage(client, "account").catch((e) => client.reportError(e, "open page"));
              const id = settingsScrollTargetId("account", !!client.bootConfig.githubRepo);
              if (id) goToSettingsSection(id);
            }}
          />
        </SettingsSection>
        </>
      ))}
      {panel("feedback", (
        <>
        <SettingsSection id="vw-settings-feedback" icon={<Send size={16} />} title={t("要望", "Feedback")}>
          <FeedbackView />
        </SettingsSection>
        </>
      ))}
      {panel("help", (
        <>
        <SettingsSection icon={<HelpCircle size={16} />} title={t("使い方", "How it works")}>
          <p className="vw-dialog-note">
            {t("Rootlore でできることを、3つの画面でもう一度見られます。", "See what Rootlore does again in three short screens.")}
          </p>
          <Button onClick={() => openOnboarding()}>
            <IconLabel icon={<HelpCircle size={15} />}>{t("使い方を見る", "See how it works")}</IconLabel>
          </Button>
        </SettingsSection>
        <SettingsSection icon={<AlertCircle size={16} />} title={t("エラーの報告", "Error reports")}>
          <div className="vw-switch-row">
            <Switch
              label={t("エラーの報告", "Error reports")}
              checked={errorReports === "on"}
              onLabel={t("送る", "Send")}
              offLabel={t("送らない", "Don't send")}
              onChange={(on) => {
                const value = on ? "on" : "off";
                setErrorReports(value);
                saveErrorReportsSetting(value === "on");
              }}
            />
          </div>
          <p className="vw-dialog-note">
            {t(
              "アプリで起きたエラーを開発元に送り、不具合の修正に使います。ノートの本文やファイル名は送りません。",
              "Sends errors that happen in the app to the developers so they can fix problems. Note contents and file names are never sent.",
            )}
          </p>
        </SettingsSection>
        <SettingsSection icon={<Command size={16} />} title={t("キーボードショートカット", "Keyboard shortcuts")}>
          <dl className="vw-shortcuts">
            {vaultShortcuts.map((shortcut) => (
              <div key={shortcut.command}>
                <dt>{t(shortcut.ja, shortcut.en)}</dt>
                <dd><kbd>{keyboardHint(shortcut)}</kbd></dd>
              </div>
            ))}
          </dl>
          <p className="vw-dialog-note">
            {t("移動の取り消し履歴は、再読み込みするとリセットされます。", "File move history resets when you reload.")}
          </p>
        </SettingsSection>
        <SettingsSection icon={<HardDrive size={16} />} title={t("保存データ", "Stored data")}>
          <p>
            {t(
              "ノートが正しく表示されないときは、この端末に保存したデータを削除して、GitHub から読み込み直します。GitHub のノートは消えず、表示設定は初期状態に戻ります。",
              "If your notes don't display correctly, clear the data stored on this device and download them again from GitHub. Your notes on GitHub aren't deleted; display settings return to their defaults.",
            )}
          </p>
          <ConfirmAction
            label={t("データを削除", "Delete data")}
            icon={<Trash2 size={15} />}
            tone="danger"
            question={t(
              "この端末に保存されたデータを削除して、ページを再読み込みします。GitHub のノートには影響しません。",
              "This deletes the data stored on this device and reloads the page. Your notes on GitHub are not affected.",
            )}
            confirmLabel={t("削除する", "Delete")}
            busyLabel={t("削除中…", "Deleting…")}
            onConfirm={async () => {
              await wipeThisDevice(client);
              location.reload();
            }}
          />
        </SettingsSection>
        {/* 端末のデータを消す操作は、設定のいちばん奥のタブの最後に置く */}
        </>
      ))}
      <p className="vw-dialog-meta">
        {t("バージョン", "Version")} {version} ·{" "}
        <a
          href="#"
          onClick={(e) => {
            e.preventDefault();
            void openVaultWebPage(client, "updates").catch((err) => client.reportError(err, "open page"));
          }}
        >
          {t("アップデート履歴", "Update History")}
        </a>
      </p>
    </PageFrame>
  );
}

type Login = { status: "loading" } | { status: "ok"; login: string } | { status: "error" };

export async function fetchLogin(fetchFn: typeof fetch = fetch): Promise<Login> {
  try {
    const response = await fetchFn("/.auth/me", { cache: "no-store" });
    if (!response.ok) return { status: "error" };
    const body = await response.json();
    return typeof body?.login === "string" ? { status: "ok", login: body.login } : { status: "error" };
  } catch {
    return { status: "error" };
  }
}

/** Worker の /.auth/profile（表示名とプロフィールの URL）。取れなければ null */
type Profile = { name: string | null; htmlUrl: string | null };

async function fetchProfile(): Promise<Profile | null> {
  try {
    const res = await fetch("/.auth/profile", { cache: "no-store" });
    if (!res.ok) return null;
    const body = await res.json();
    return {
      name: typeof body?.name === "string" && body.name ? body.name : null,
      htmlUrl: typeof body?.htmlUrl === "string" ? body.htmlUrl : null,
    };
  } catch {
    return null;
  }
}

/** GitHub の /repos/{owner}/{repo} のうち、画面に出すもの */
type RepoInfo = {
  private: boolean;
  description: string | null;
  html_url: string;
  pushed_at: string | null;
};

/**
 * リポジトリの情報の読み込み結果。401 はトークンの更新を試したあとも通らなかったもの（vault_web_fetch.ts）。
 * {error:"login"} はログインが切れた（"signedOut"）。それ以外の 401 は更新できていない（"refreshFailed"。
 * 更新の口に届かない・GitHub に届かないなど。続くと同期が止まったままになる）。
 * ほかの失敗（5xx、通信の失敗）は一時的なものとして null
 */
export type RepoDetails = RepoInfo | "signedOut" | "refreshFailed" | null;

export async function readRepoDetails(res: Response): Promise<RepoDetails> {
  if (res.ok) return (await res.json()) as RepoInfo;
  if (res.status !== 401) return null;
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return body.error === "login" ? "signedOut" : "refreshFailed";
}

/**
 * アカウントの欄の、ログインの状態。/.auth/me は長く続くセッションだけで通るので、アカウント名が出ていても
 * GitHub には繋がらないことがある。繋がらないときは、同期できないことと、ログインし直すボタンを出す（ログインのあとはこのページに戻る）
 */
export function SignInStatus({ repoDetails, href }: { repoDetails: RepoDetails | undefined; href: string | undefined }) {
  if (repoDetails !== "signedOut" && repoDetails !== "refreshFailed") {
    return (
      <p className="vw-account-sub vw-card-note">
        <Github size={13} aria-hidden="true" />
        {t("GitHubアカウントでログインしています", "Signed in with your GitHub account")}
      </p>
    );
  }
  return (
    <>
      <p className="vw-connect-error" role="alert">
        {repoDetails === "signedOut"
          ? t(
              "ログインの有効期限が切れたため、GitHubと同期できません。ログインし直すと、同期を再開します。",
              "Your sign-in has expired, so your notes can't sync with GitHub. Sign in again to resume syncing.",
            )
          : t(
              "ログインを更新できないため、GitHubと同期できていません。しばらくしても直らない場合は、ログインし直してください。",
              "Your sign-in couldn't be renewed, so your notes aren't syncing with GitHub. If this doesn't clear up soon, sign in again.",
            )}
      </p>
      <p className="vw-card-note">
        <a className="vw-home-connect" href={loginUrl(href, "/.auth/login")}>
          {t("ログインし直す", "Sign in again")}
        </a>
      </p>
    </>
  );
}

const updatedFormat = new Intl.DateTimeFormat(t("ja-JP", "en-US"), {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

/** GitHub のアイコン画像（Worker の /.auth/avatar）。読めなければ頭文字 */
function Avatar({ login }: { login?: string }) {
  const [failed, setFailed] = useState(false);
  if (!login || failed) {
    return (
      <div className="vw-avatar" aria-hidden="true">
        {login ? Array.from(login)[0]?.toUpperCase() : <User size={22} />}
      </div>
    );
  }
  return (
    <img
      className="vw-avatar"
      src="/.auth/avatar"
      alt=""
      width={56}
      height={56}
      onError={() => setFailed(true)}
    />
  );
}


/**
 * まだ GitHub に繋いでいないときの欄。アカウントのページに出す。
 * トークンを貼る道は、手元で動いているアプリだけが受け付ける（/connect/available があるかで決める）。
 * 繋いだら、その場で読み込み直してノートを読む
 */
function ConnectSection() {
  const [token, setToken] = useState("");
  const [repoName, setRepoName] = useState("");
  const [branch, setBranch] = useState("main");
  const [state, setState] = useState<"idle" | "busy" | "error">("idle");
  const [message, setMessage] = useState("");
  const [tokenAllowed, setTokenAllowed] = useState(false);

  useEffect(() => {
    // 手元のアプリだけが、トークンを貼る口を持つ
    void fetch("/connect/available", { cache: "no-store" })
      .then((res) => setTokenAllowed(res.ok))
      .catch(() => setTokenAllowed(false));
  }, []);

  const connect = async () => {
    if (!token.trim()) {
      setState("error");
      setMessage(t("トークンが空です。", "Token is empty."));
      return;
    }
    if (!/^[^/\s]+\/[^/\s]+$/.test(repoName.trim())) {
      setState("error");
      setMessage(t("リポジトリは owner/repo の形で入れてください（例：your-name/notes）。", "Use owner/repo, like your-name/notes."));
      return;
    }
    setState("busy");
    setMessage("");
    try {
      const res = await fetch("/connect/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: token.trim(), repo: repoName.trim(), branch: branch.trim() || "main" }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string };
        throw new Error(body.message ?? t("接続できませんでした。", "Couldn't connect."));
      }
      location.reload();
    } catch (e) {
      setState("error");
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <SettingsSection id="vw-settings-connect" icon={<Github size={16} />} title={t("GitHubに接続", "Connect to GitHub")}>
      <a className="vw-card vw-repo" href="/.auth/login">
        <span className="vw-repo-head">
          <Github size={18} aria-hidden="true" />
          <span className="vw-repo-name">
            <strong>{t("GitHubでログイン", "Sign in with GitHub")}</strong>
          </span>
          <span className="vw-card-action">
            <ExternalLink size={14} aria-hidden="true" />
          </span>
        </span>
        <span className="vw-repo-desc">
          {t("設定は要りません", "No setup needed")}
        </span>
      </a>
      {tokenAllowed && (
        <div className="vw-connect-token">
          <h4>{t("トークンを使う", "Use a token")}</h4>
          <p className="vw-account-sub">
            {t(
              "GitHubで作ったトークンで、直接つなぎます。",
              "Connect directly with a token from GitHub.",
            )}
          </p>
          <p className="vw-account-sub">
            {t(
              "必要な権限は Contents の読み書きだけです。",
              "Only Contents read and write is needed.",
            )}
          </p>
          <label>
            {t("トークン", "Token")}
            <input
              type="password"
              autocomplete="off"
              spellcheck={false}
              value={token}
              onInput={(e) => setToken((e.currentTarget as HTMLInputElement).value)}
              placeholder="github_pat_…"
            />
          </label>
          <label>
            {t("リポジトリ（owner/repo）", "Repository (owner/repo)")}
            <input
              type="text"
              autocomplete="off"
              spellcheck={false}
              value={repoName}
              onInput={(e) => setRepoName((e.currentTarget as HTMLInputElement).value)}
              placeholder="your-name/notes"
            />
          </label>
          <label>
            {t("ブランチ", "Branch")}
            <input
              type="text"
              autocomplete="off"
              spellcheck={false}
              value={branch}
              onInput={(e) => setBranch((e.currentTarget as HTMLInputElement).value)}
            />
          </label>
          <Button disabled={state === "busy"} onClick={() => void connect()}>
            {state === "busy" ? t("接続中…", "Connecting…") : t("接続する", "Connect")}
          </Button>
          {state === "error" && <p className="vw-connect-error">{message}</p>}
        </div>
      )}
    </SettingsSection>
  );
}

/** 設定の画面の先頭に並ぶ、GitHub のアカウントと接続中のリポジトリ（と、リンクでの公開） */
function AccountSections({ client }: { client: Client }) {
  const [login, setLogin] = useState<Login>({ status: "loading" });
  const [profile, setProfile] = useState<Profile | null>(null);
  const [repoDetails, setRepoDetails] = useState<RepoDetails | undefined>(undefined);
  const repoInfo = repoDetails === "signedOut" || repoDetails === "refreshFailed" ? undefined : repoDetails;
  const [lastSync, setLastSync] = useState(readLastSync());
  const repo = client.bootConfig.githubRepo;
  // 開いている間に「最新の状態に更新」が終わったら、すぐ書き換える
  useEffect(() => subscribeLastSync(() => setLastSync(readLastSync())), []);
  useEffect(() => {
    void fetchLogin().then(setLogin);
    void fetchProfile().then(setProfile);
    if (repo) {
      const apiBase = `${document.baseURI.replace(/\/*$/, "")}/api/gh`;
      void githubApiFetch(
        apiBase,
        `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`,
      )
        .then(readRepoDetails)
        .catch(() => null)
        .then(setRepoDetails);
    }
  }, []);
  const loginName = login.status === "ok" ? login.login : undefined;
  const profileUrl =
    profile?.htmlUrl ?? (loginName ? `https://github.com/${encodeURIComponent(loginName)}` : undefined);
  const repoUrl =
    repoInfo?.html_url ??
    (repo ? `https://github.com/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}` : undefined);
  return (
    <>
      {!repo && <ConnectSection />}
      <SettingsSection id="vw-settings-account" icon={<User size={16} />} title={t("GitHubアカウント", "GitHub account")}>
        {login.status === "error" ? (
          <p className="vw-account-sub">
            {t("アカウント情報を取得できませんでした", "Couldn't load your account information")}
          </p>
        ) : (
          <a
            className="vw-card vw-profile"
            href={profileUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t(
              `${loginName ?? ""} のプロフィールをGitHubで開く`,
              `Open ${loginName ?? ""}'s profile on GitHub`,
            )}
          >
            <Avatar login={loginName} />
            <span className="vw-profile-text">
              <span className="vw-profile-name">
                {profile?.name ?? loginName ?? t("読み込み中…", "Loading…")}
              </span>
              {loginName && <span className="vw-profile-login">@{loginName}</span>}
            </span>
            <span className="vw-card-action">
              <Github size={16} aria-hidden="true" />
              {t("プロフィール", "Profile")}
              <ExternalLink size={14} aria-hidden="true" />
            </span>
          </a>
        )}
        <SignInStatus repoDetails={repoDetails} href={globalThis.location?.href} />
      </SettingsSection>
      {repo && (
        <SettingsSection icon={<Book size={16} />} title={t("接続中のリポジトリ", "Connected repository")}>
          <a
            className="vw-card vw-repo"
            href={repoUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t(
              `${repo.owner}/${repo.repo} をGitHubで開く`,
              `Open ${repo.owner}/${repo.repo} on GitHub`,
            )}
          >
            <span className="vw-repo-head">
              <Book size={18} aria-hidden="true" />
              <span className="vw-repo-name">
                <span className="vw-repo-owner">{repo.owner}/</span>
                <strong>{repo.repo}</strong>
              </span>
              {repoInfo && (
                <span className="vw-badge">
                  {repoInfo.private ? <Lock size={12} aria-hidden="true" /> : <Globe size={12} aria-hidden="true" />}
                  {repoInfo.private ? t("非公開", "Private") : t("公開", "Public")}
                </span>
              )}
              <span className="vw-card-action">
                <Github size={16} aria-hidden="true" />
                <ExternalLink size={14} aria-hidden="true" />
              </span>
            </span>
            {repoInfo?.description && <span className="vw-repo-desc">{repoInfo.description}</span>}
            <span className="vw-repo-meta">
              <span>
                <GitBranch size={14} aria-hidden="true" />
                {repo.branch}
              </span>
              {repoInfo?.pushed_at && (
                <span>
                  <Clock size={14} aria-hidden="true" />
                  {t("最終更新 ", "Updated ")}
                  {updatedFormat.format(new Date(repoInfo.pushed_at))}
                </span>
              )}
              <span title={t("このブラウザがGitHubから最後に読み込んだ日時", "When this browser last loaded from GitHub")}>
                <RefreshCw size={14} aria-hidden="true" />
                {t("最終同期 ", "Synced ")}
                {lastSync ? updatedFormat.format(new Date(lastSync)) : t("まだ同期していません", "Not synced yet")}
              </span>
            </span>
          </a>
          {repoInfo === null && (
            <p className="vw-account-sub vw-card-note">
              {t(
                "リポジトリの詳しい情報を取得できませんでした。",
                "Couldn't load the repository details.",
              )}
            </p>
          )}
          {/* 選ぶ画面は Worker のログインの画面（worker/auth.ts の /.auth/repo）。デスクトップ版は手元のサーバーなので、ログインし直して選ぶ */}
          {!isDesktopApp() && (
            <p className="vw-account-sub vw-card-note">
              <a href="/.auth/repo?switch=1">{t("別のリポジトリを開く", "Open a different repository")}</a>
            </p>
          )}
        </SettingsSection>
      )}
      {shareManageAvailable(client) && <LinkShareSection client={client} />}
    </>
  );
}

/** ログアウトは設定の最後に置き、押すと確認が出る（誤って押さないため） */
function SignOutSection({ client }: { client: Client }) {
  return (
    <SettingsSection icon={<LogOut size={16} />} title={t("ログアウト", "Sign out")}>
        <ConfirmAction
          label={t("ログアウト", "Sign out")}
          question={t(
            "ログアウトすると、このブラウザに保存されたデータも削除されます。GitHub上のノートには影響しません。",
            "Signing out also deletes the data stored in this browser. Your notes on GitHub are not affected.",
          )}
          confirmLabel={t("ログアウト", "Sign out")}
          busyLabel={t("ログアウト中…", "Signing out…")}
          onConfirm={async () => {
            await wipeThisDevice(client);
            location.href = "/.logout";
          }}
        />
    </SettingsSection>
  );
}

/**
 * editor_ui.tsx の本文の隣に置く。設定やアカウントのページを開いているときは、本文の代わりにその画面を出す
 * （本文は CSS で隠す: `#sb-main:has(> .vw-page) > #sb-editor`）。起動したときに配色も当て、
 * 言語をプラグに伝える（clientStore の vwLanguage。plugs/sync/sync.ts が読む）
 */
export function VaultWebPageView({ client, path }: { client: Client; path?: string }) {
  useEffect(() => {
    const value = darkModeOf(readColorScheme(storage()));
    if (value !== undefined) {
      client.ui.viewDispatch({ type: "set-ui-option", key: "darkMode", value });
    }
    void client.ds?.set(["client", "vwLanguage"], language).catch(() => {});
  }, []);
  const page = vaultWebPageFor(path);
  if (page === "settings" || page === "account" || page === "skills" || page === "feedback") {
    return <SettingsPage client={client} focus={page} />;
  }
  if (page === "share") return <ShareView client={client} />;
  if (page === "updates") return <ReleaseNotesView />;
  if (page === "stats") return <StatsView client={client} />;
  // ホーム（vault に同じ名前のノートがなく、GitHub から作ったとき）
  if (
    path &&
    client.contentManager?.vaultWebHomeShown === path.replace(/\.md$/, "")
  ) {
    return <HomeView client={client} />;
  }
  // ログインしていないときに開いたノート。「見つかりません」の代わりにログインを案内する
  if (showSignInToOpen(client, path)) {
    return <SignInToOpenView href={globalThis.location?.href} />;
  }
  // 下書きを編集しているあいだは、本文（編集画面）を隠さない
  if (path && !isInlineEditing(client, path)) {
    if (client.contentManager?.syncing?.location.path === path) return <SyncingView />;
    if (client.contentManager?.unconfirmedShown === path.replace(/\.md$/, "")) {
      return <UnconfirmedView offline={globalThis.navigator?.onLine === false} />;
    }
    if (client.contentManager?.notFoundShown === path.replace(/\.md$/, "")) {
      return <NotFoundView client={client} name={path.replace(/\.md$/, "")} />;
    }
  }
  return null;
}

/** 左のサイドバーと細い帯の下に置くボタン */
export function SidebarFooterButtons({ client }: { client: Client }) {
  const found = vaultWebPageFor(client.ui.viewState.current?.path);
  // アカウント・スキル・要望は設定の画面の中なので、設定のボタンを選択中にする
  const current = found === "account" || found === "skills" || found === "feedback" ? "settings" : found;
  const button = (page: VaultWebPage, icon: ComponentChildren) => (
    <button
      type="button"
      className="vw-sidebar-action"
      title={page === "settings" ? `${pageTitles[page]} (${keyboardHint(shortcutKeys("Vault: Settings"))})` : pageTitles[page]}
      aria-label={pageTitles[page]}
      aria-current={current === page ? "page" : undefined}
      onClick={() =>
        void openVaultWebPage(client, page).catch((e) => client.reportError(e, "open page"))
      }
    >
      {icon}
    </button>
  );
  return (
    <>
      {button("settings", <Settings size={18} />)}
      {button("stats", <BarChart2 size={18} />)}
      {button("share", <Share2 size={18} />)}
    </>
  );
}
