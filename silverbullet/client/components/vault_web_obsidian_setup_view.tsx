// vault-web: 案内の続き「Obsidian のセットアップ」。フォルダを決める → 同期を始める → Obsidian で開く → 終わり。
// 出し分けと文言は vault_web_obsidian_setup.ts、同期を始める処理は設定の「Obsidian との連携」と共通（vault_web_obsidian_sync_hook.ts）。
// 閉じても、始めた同期は続く（この部品は画面を閉じても残り、開き直すと途中の様子が出る）。
import { requestSettingsTab } from "./vault_web_settings_tabs.ts";
import { Button } from "@silverbulletmd/silverbullet/ui";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { AlertTriangle, Check, Download, ExternalLink, Folder } from "preact-feather";
import type { Client } from "../client.ts";
import { t } from "../vault_web_i18n.ts";
import { onboardingArrival } from "../vault_web_onboarding.ts";
import { hasDesktopApp } from "../vault_web_open_in_app.ts";
import { downloadPending, type OpenResult, startProgressView, syncNative } from "../vault_web_obsidian_sync.ts";
import { recordError } from "../vault_web_error_reports.ts";
import {
  finishObsidianSetup,
  obsidianSetupOpenEvent,
  type Review,
  reviewNeeded,
  type SetupStep,
  setupText,
  type StepMark,
  stepMarks,
  shouldShowObsidianSetup,
} from "../vault_web_obsidian_setup.ts";
import { isDesktopApp } from "./vault_web_feedback_view.tsx";
import { CopyButton } from "./vault_web_mcp_section.tsx";
import { useObsidianSync } from "./vault_web_obsidian_sync_hook.ts";
import { PreviewTable, StartProgress, SyncOffCheck } from "./vault_web_obsidian_sync_section.tsx";
import { ObsidianArt } from "./vault_web_onboarding_art.tsx";
import { browserStorage, OnboardingShell, SlideText, useOnboardingKeys } from "./vault_web_onboarding_view.tsx";
import { openVaultWebPage } from "./vault_web_pages.ts";
import { IconLabel } from "./vault_web_settings_ui.tsx";

const appDownloadUrl = "https://github.com/tanakaisworking/rootlore/releases/latest";
const obsidianDownloadUrl = "https://obsidian.md/download";

/** 点で示す3段階（フォルダ・Obsidian・終わり）のどこか */
const dotOf: Record<SetupStep, number> = { folder: 0, review: 0, progress: 0, open: 1, done: 2 };

export function ObsidianSetup({ client }: { client: Client }) {
  const desktop = isDesktopApp();
  /** auto は、案内の続きとして自動で出す候補（同期の設定がないと分かってから出す） */
  const [mode, setMode] = useState<"closed" | "auto" | "open">(() =>
    shouldShowObsidianSetup(client.bootConfig, browserStorage(), onboardingArrival(), desktop || hasDesktopApp(globalThis.navigator))
      ? "auto"
      : "closed"
  );
  const [step, setStep] = useState<SetupStep>("folder");
  const [review, setReview] = useState<Review | null>(null);
  const [opened, setOpened] = useState<OpenResult | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const sync = useObsidianSync(desktop && mode !== "closed");
  const { busy, message } = sync;
  // 様子を1回読めなかっただけで、開いている画面を閉じない
  const last = useRef(sync.loaded);
  if (sync.loaded) last.current = sync.loaded;
  const loaded = last.current;
  const ready = !!loaded?.supported && loaded.cli;
  // 設定はあっても、最初の取り込みが済んでいなければ、続きから始められるようにする
  const pending = !!loaded && downloadPending(loaded);
  const setUp = !!loaded?.configured && !pending;
  /** 設定のフォルダがある（確かめられなかったときも、無いとはみなさない） */
  const kept = !!loaded?.configured && loaded.folderOk !== false;
  const visible = mode !== "closed" && (!desktop || (ready && (mode === "open" || !setUp)));

  const close = () => {
    finishObsidianSetup(browserStorage());
    setMode("closed");
    if (opener.current?.isConnected) opener.current.focus();
    opener.current = null;
  };

  const showSettings = () => {
    close();
    void openVaultWebPage(client, "settings").then(() => showSyncSection(), (e) => client.reportError(e, "open page"));
  };

  // すでに同期している人には、続きを出さない
  useEffect(() => {
    if (mode === "auto" && !visible && setUp) close();
    else if (mode === "auto" && visible) setMode("open");
  }, [mode, visible, setUp]);

  // 設定の「使い方」「Obsidian との連携」のボタン
  useEffect(() => {
    const show = () => {
      opener.current = document.activeElement as HTMLElement | null;
      if (!busy) setStep("folder");
      setMode("open");
    };
    globalThis.addEventListener(obsidianSetupOpenEvent, show);
    return () => globalThis.removeEventListener(obsidianSetupOpenEvent, show);
  }, [busy]);

  // すでに同期している人が開いたら、設定の様子を見せる。始められないとき（部品がない、様子を読めない）も、設定に理由が出る
  const unable = loaded ? !ready : sync.overview === "error";
  const settled = desktop && mode === "open" && step === "folder" && !busy && (setUp || unable);
  useEffect(() => {
    if (settled) showSettings();
  }, [settled]);

  // Obsidian に保管庫として登録されたら、終わりの画面へ
  useEffect(() => {
    if (step === "open" && opened !== null && loaded?.inObsidian) setStep("done");
  }, [step, opened, loaded?.inObsidian]);

  useEffect(() => {
    if (visible) headingRef.current?.focus();
  }, [visible, step]);

  useOnboardingKeys({ open: visible, dialogRef, headingRef, index: 0, count: 1, onClose: close, onMove: () => {} });

  // 途中で止まった取り込みがあれば、フォルダを選ぶ画面の代わりに、続きの画面から始める（フォルダが無くなっていれば、選び直す）
  const unfinished = step === "folder" && pending && kept;
  useEffect(() => {
    if (visible && unfinished) setStep("progress");
  }, [visible, unfinished]);

  // 続きの画面を開いている間に、裏の同期が取り込みを終えたら、次へ進む
  const idle = step === "progress" && busy === null && !sync.starting;
  const arrived = idle && message === null && setUp && kept;
  useEffect(() => {
    if (visible && arrived) setStep("open");
  }, [visible, arrived]);

  if (!visible || settled) return null;

  const go = async (target: string) => {
    setStep("progress");
    if (await sync.start(target)) setStep("open");
  };
  const begin = async ({ login = false } = {}) => {
    // 設定まで済んでいるやり直し（取り込みの続きか、自動起動の登録だけが残っている）は、比べ直さない
    if (kept) {
      // 続きの途中でログインが切れていたら、先にログインし直す
      if (message?.login) {
        setStep("progress");
        if (!(await sync.run([{ action: "login" }]))) return;
      }
      return go(sync.folder);
    }
    setStep("progress");
    if (login && !(await sync.run([{ action: "login" }]))) return;
    const checked = await sync.check({ login: true });
    if (!checked) return;
    const why = reviewNeeded(checked, client.bootConfig.githubRepo);
    setReview(why);
    if (why) return setStep("review");
    return go(checked.folder);
  };
  const change = async () => {
    if (await sync.pick()) setStep("folder");
  };

  const failed = idle && message !== null;
  // 失敗の知らせが無いまま止まっている（アプリを開き直した、など）
  const stopped = idle && !failed && pending;
  const registered = !!loaded?.inObsidian;
  const text = setupText(!desktop ? "app" : failed ? "failed" : stopped ? "unfinished" : step, { review, registered });
  const { checked } = sync;
  // 設定のフォルダが無くなっているときは、選び直したフォルダを見せる
  const folder = kept && loaded?.folder ? loaded.folder : sync.folder;
  const pathField = (
    <FolderPath client={client} folder={folder}>
      {step === "folder" && <Button onClick={() => void change()}>{t("変更…", "Change…")}</Button>}
    </FolderPath>
  );

  let content: ComponentChildren = null;
  let actions: ComponentChildren;
  if (!desktop) {
    actions = (
      <>
        <LinkButton href={appDownloadUrl} icon={<Download size={16} />}>{t("アプリを入手", "Get the app")}</LinkButton>
        <Button class="vw-ob-action" onClick={close}>{t("ブラウザで続ける", "Continue in browser")}</Button>
      </>
    );
  } else if (step === "folder") {
    content = (
      <div className="vw-ob-panel">
        {pathField}
        <p className="vw-dialog-note">
          {t("今の保管庫を使うときは「変更」で選びます。", "To use a vault you already have, choose it with Change.")}
        </p>
      </div>
    );
    actions = <Button variant="primary" class="vw-ob-action" onClick={() => void begin()}>{t("同期を始める", "Start syncing")}</Button>;
  } else if (step === "review" && checked) {
    content = (
      <div className="vw-ob-panel">
        <p className="vw-sync-path">{checked.folder}</p>
        <PreviewTable checked={checked} />
        {review?.used && (
          <div className="vw-ob-panel-gap">
            <SyncOffCheck checked={sync.syncOff} onChange={sync.setSyncOff} />
          </div>
        )}
      </div>
    );
    actions = (
      <>
        {review?.repo
          ? <Button variant="primary" class="vw-ob-action" onClick={() => void begin({ login: true })}>{t("リポジトリを選び直す", "Choose repository again")}</Button>
          : <Button variant={review?.cloud ? "primary" : undefined} class="vw-ob-action" onClick={() => void change()}>{t("フォルダを変更…", "Change folder…")}</Button>}
        <Button
          variant={review?.repo || review?.cloud ? undefined : "primary"}
          class="vw-ob-action"
          disabled={review?.used && !sync.syncOff}
          onClick={() => void go(checked.folder)}
        >
          {review?.repo || review?.cloud ? t("このまま始める", "Start anyway") : t("この内容で始める", "Start syncing")}
        </Button>
      </>
    );
  } else if (step === "progress") {
    content = (
      <div className="vw-ob-panel">
        <ProgressSteps marks={stepMarks(stopped ? "pull" : sync.last, failed || stopped)} />
        {busy === "login" && <SignInNote repo={client.bootConfig.githubRepo} />}
        <StartProgress view={startProgressView(busy, sync.progress)} />
        {failed && (
          <div className="vw-sync-message" role="alert">
            <p className="vw-connect-error">{message.text}</p>
            {message.detail && (
              <details>
                <summary>{t("詳細", "Details")}</summary>
                <pre>{message.detail}</pre>
              </details>
            )}
          </div>
        )}
      </div>
    );
    actions = busy === "login"
      ? (
        <Button class="vw-ob-action" onClick={() => void syncNative.cancelLogin().catch((e) => recordError(e, "cancel sync login"))}>
          {t("ログインをやめる", "Cancel sign-in")}
        </Button>
      )
      : (failed || stopped) && (
      <>
        {!kept && (
          <Button class="vw-ob-action" onClick={() => void change()}>{t("フォルダを変更…", "Change folder…")}</Button>
        )}
        <Button variant="primary" class="vw-ob-action" onClick={() => void begin()}>
          {stopped ? t("取り込みを続ける", "Continue download") : message?.login ? t("ログイン", "Sign in") : t("もう一度試す", "Try again")}
        </Button>
      </>
    );
  } else if (step === "open") {
    const missing = opened === "not-installed";
    content = (
      <div className="vw-ob-panel">
        {registered ? null : missing
          ? (
            <p className="vw-connect-error" role="alert">
              {t(
                "Obsidian が見つかりません。入手して一度起動してから、もう一度開いてください。",
                "Obsidian isn't installed. Get it, open it once, then try again.",
              )}
            </p>
          )
          : (
            <ol className="vw-ob-steps">
              <li>{t("下の「Obsidian を開く」を押す", "Click Open Obsidian below")}</li>
              <li>
                {t("「保管庫としてフォルダを開く」の「開く」を押す", "Next to \"Open folder as vault\", click Open")}
                <VaultPicker />
              </li>
              <li>{t("このフォルダを選ぶ", "Choose this folder")}</li>
            </ol>
          )}
        {pathField}
        {!missing && !registered && <p className="vw-dialog-note">{pasteHint()}</p>}
        {message && !message.info && !missing && <p className="vw-connect-error" role="alert">{message.text}</p>}
      </div>
    );
    const openObsidian = () => void sync.open().then(setOpened);
    actions = (
      <>
        {missing
          ? (
            <>
              <LinkButton href={obsidianDownloadUrl} icon={<Download size={16} />}>{t("Obsidian を入手", "Get Obsidian")}</LinkButton>
              <Button class="vw-ob-action" onClick={openObsidian}>{t("Obsidian を開く", "Open Obsidian")}</Button>
            </>
          )
          : (
            <Button variant="primary" class="vw-ob-action" onClick={openObsidian}>
              <IconLabel icon={<ExternalLink size={16} />}>{t("Obsidian を開く", "Open Obsidian")}</IconLabel>
            </Button>
          )}
        {!missing && (
          <Button class="vw-ob-action" onClick={() => void syncNative.revealFolder().catch(() => false)}>
            {t("フォルダを表示", "Show folder")}
          </Button>
        )}
        <Button class="vw-ob-action" onClick={() => setStep("done")}>{t("次へ", "Next")}</Button>
      </>
    );
  } else {
    content = (
      <div className="vw-ob-panel">
        <p className="vw-dialog-note">
          {t(
            "同じフォルダで Obsidian Sync や iCloud を使うと変更がぶつかるため、オフのままにしてください。",
            "Leave Obsidian Sync and iCloud off for this folder, because their changes would collide.",
          )}
        </p>
      </div>
    );
    actions = (
      <>
        <Button
          class="vw-ob-action"
          onClick={showSettings}
        >
          {t("同期の様子を見る", "See sync status")}
        </Button>
        <Button variant="primary" class="vw-ob-action" onClick={close}>{t("ノートを開く", "Go to my notes")}</Button>
      </>
    );
  }

  return (
    <OnboardingShell
      dialogRef={dialogRef}
      steady
      stageKey={step}
      skipLabel={desktop && step === "folder" ? t("あとで", "Not now") : t("閉じる", "Close")}
      onSkip={close}
      dots={desktop ? { index: dotOf[step], count: 3 } : undefined}
      actions={actions}
    >
      {step !== "review" && <ObsidianArt stage={step === "done" ? (registered ? "done" : "folder") : step === "open" ? "open" : "plan"} />}
      <SlideText
        eyebrow={t("Obsidian のセットアップ", "Set up Obsidian")}
        title={text.title}
        body={text.body}
        headingRef={headingRef}
        compact
      />
      {content}
      {desktop && step === "folder" && (
        <p className="vw-dialog-note vw-ob-later">
          {t("あとで、設定の「Obsidian との連携」からも始められます。", "You can also do this later in Settings, under Work with Obsidian.")}
        </p>
      )}
    </OnboardingShell>
  );
}

/** 設定のページが描かれたら、「Obsidian との連携」まで送る（ページは移ったあとに描かれるので、少し待つ） */
function showSyncSection(tries = 20): void {
  // 「Obsidian との連携」は設定の「連携」タブにある。まだ別のタブが出ていても、そのタブへ切り替えさせる
  requestSettingsTab("integrations");
  const section = document.querySelector(".vw-sync");
  if (section) section.scrollIntoView({ block: "start" });
  else if (tries > 0) setTimeout(() => showSyncSection(tries - 1), 100);
}

/** 保管庫にするフォルダの場所。省略せず、入りきらなければ折り返す */
function FolderPath({ client, folder, children }: { client: Client; folder: string; children?: ComponentChildren }) {
  const label = t("保管庫にするフォルダ", "Folder for your vault");
  return (
    <div className="vw-ob-path" data-wide={children ? "" : undefined}>
      <div>
        <p className="vw-mcp-label">
          <span className="vw-mcp-label-icon" aria-hidden="true"><Folder size={14} /></span>
          <span>{label}</span>
        </p>
        <p className="vw-sync-path">{folder}</p>
      </div>
      <div className="vw-ob-path-buttons">
        <CopyButton client={client} label={label} text={folder} context="copy sync folder" />
        {children}
      </div>
    </div>
  );
}

/** 同期用のログインが、もう一度要る理由 */
function SignInNote({ repo }: { repo?: { owner: string; repo: string } | null }) {
  return (
    <p className="vw-dialog-note">
      {t("同期用に、もう一度ログインします。", "Sync needs its own sign-in. ")}
      {repo
        ? (
          <>
            {t("ブラウザで、同じ ", "In your browser, choose the same repository, ")}
            <strong>{repo.owner}/{repo.repo}</strong>
            {t(" を選んでください。", ".")}
          </>
        )
        : t("ブラウザで続けてください。", "Continue in your browser.")}
    </p>
  );
}

/** 選ぶ画面に、コピーした場所を貼り付ける方法 */
function pasteHint(): string {
  return /Windows/.test(globalThis.navigator?.userAgent ?? "")
    ? t("「コピー」した場所は、選ぶ画面の「フォルダー」欄に貼り付けられます。", "Tip: Copy the location, then paste it into the Folder box.")
    : t("「コピー」した場所は、選ぶ画面で ⌘⇧G を押すと貼り付けられます。", "Tip: Copy the location, press ⌘⇧G in the file window, then paste.");
}

function LinkButton({ href, icon, children }: { href: string; icon: ComponentChildren; children: ComponentChildren }) {
  return (
    <a className="sb-button sb-button-primary vw-ob-action" href={href} target="_blank" rel="noreferrer">
      <IconLabel icon={icon}>{children}</IconLabel>
    </a>
  );
}

/** 「同期を始める」の3つの手順。済み・途中・失敗を、色だけでなく印でも示す */
function ProgressSteps({ marks }: { marks: StepMark[] }) {
  const labels = [
    t("ログインとフォルダを確認", "Check sign-in and folder"),
    t("GitHub のノートを取り込む", "Download notes from GitHub"),
    t("自動で同期するように登録", "Turn on background sync"),
  ];
  return (
    <ol className="vw-ob-progress">
      {labels.map((label, i) => {
        const state = marks[i];
        return (
          <li key={label} data-state={state} aria-current={state === "now" ? "step" : undefined}>
            <span className="vw-ob-progress-mark" aria-hidden="true">
              {state === "done" ? <Check size={14} /> : state === "failed" ? <AlertTriangle size={14} /> : i + 1}
            </span>
            {label}
          </li>
        );
      })}
    </ol>
  );
}

/** Obsidian の保管庫を選ぶ画面の、押す場所（実際の画面の並びと言葉。読み上げは手順の文が伝える） */
function VaultPicker() {
  const rows = [
    [t("保管庫を新規作成する", "Create new vault"), t("作成", "Create")],
    [t("保管庫としてフォルダを開く", "Open folder as vault"), t("開く", "Open")],
  ];
  return (
    <span className="vw-ob-picker" aria-hidden="true">
      {rows.map(([name, button], i) => (
        <span key={name} data-target={i === 1 ? "" : undefined}>
          <span>{name}</span>
          <span className="vw-ob-picker-button">{button}</span>
        </span>
      ))}
    </span>
  );
}
