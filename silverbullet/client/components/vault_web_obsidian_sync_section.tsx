// vault-web: 設定のページの「Obsidian と同期」（デスクトップ版だけ）。
// 同期フォルダを選んで同梱の CLI で同期を始め、常駐の様子・食い違い（衝突）を出し、Obsidian で開く。
// 文言と状態の分かれ目は vault_web_obsidian_sync.ts、本体（Rust）の命令は desktop/src-tauri/src/obsidian_sync.rs。
// アプリは常駐しない。同期は CLI の常駐（ログイン時に自動起動）が続ける。
import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import { Button } from "@silverbulletmd/silverbullet/ui";
import type { Client } from "../client.ts";
import { githubApiFetch } from "../vault_web_fetch.ts";
import { t } from "../vault_web_i18n.ts";
import {
  canStart,
  type CheckedPreview,
  daemonLabel,
  failureKind,
  failureText,
  formatSyncTime,
  obsidianToggle,
  openResultText,
  parsePreview,
  previewRows,
  type SyncAction,
  type SyncActionResult,
  type SyncOverview,
  stopReasonText,
  syncNative,
  syncScreen,
} from "../vault_web_obsidian_sync.ts";
import { Choices } from "./vault_web_dialogs.tsx";

/** 開いている間、status.json を読み直す間隔 */
const REFRESH_MS = 5000;

/** preview は初回の「比べる」の失敗（初回の画面では、その手順の中に出す） */
type Message = { text: string; detail?: string; login?: boolean; preview?: boolean };

/** 同期しているリポジトリが、画面でつないでいるリポジトリと同じなら、非公開かを調べる（違えば分からない） */
function useRepoPrivate(client: Client, repo: string | null): boolean | undefined {
  const [repoPrivate, setRepoPrivate] = useState<boolean | undefined>(undefined);
  const connected = client.bootConfig.githubRepo;
  const same = !!repo && !!connected &&
    repo.toLowerCase().startsWith(`${connected.owner}/${connected.repo} `.toLowerCase());
  useEffect(() => {
    if (!same || !connected) return;
    const apiBase = `${document.baseURI.replace(/\/*$/, "")}/api/gh`;
    void githubApiFetch(
      apiBase,
      `/repos/${encodeURIComponent(connected.owner)}/${encodeURIComponent(connected.repo)}`,
      {},
      { redirectToLogin: false },
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((info) => setRepoPrivate(typeof info?.private === "boolean" ? info.private : undefined))
      .catch(() => setRepoPrivate(undefined));
  }, [same]);
  return same ? repoPrivate : undefined;
}

export function ObsidianSyncSection({ client }: { client: Client }) {
  const [overview, setOverview] = useState<SyncOverview | null | "error">(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState<SyncAction | null>(null);
  /** 「同期を始める」の途中。CLI は取り込みの前に設定を書くので、終わるまで始める前の画面を出したままにする */
  const [starting, setStarting] = useState(false);
  const [message, setMessage] = useState<Message | null>(null);
  /** 初回の確認（dry-run）の結果と、そのときのフォルダ */
  const [checked, setChecked] = useState<CheckedPreview | null>(null);
  /** 「Obsidian Sync をオフにした」の確認 */
  const [syncOff, setSyncOff] = useState(false);
  const loaded = overview && overview !== "error" ? overview : null;
  const repoPrivate = useRepoPrivate(client, loaded?.repo ?? null);

  const refresh = () =>
    syncNative.overview().then(setOverview, (e) => {
      client.reportError(e, "obsidian sync overview");
      setOverview("error");
    });
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, []);

  /** CLI の操作を1つ動かす。失敗したら知らせて null */
  const runOne = async (step: { action: SyncAction; folder?: string }): Promise<SyncActionResult | null> => {
    setBusy(step.action);
    const result = await syncNative.action(step.action, step.folder);
    if (result === "busy" || !result.ok) {
      const kind = failureKind(result);
      // 見分けられない失敗と時間切れは、種類と終了コードだけを送る（CLI の出力はパスを含むので送らない）
      if (result !== "busy" && (kind === "other" || kind === "timeout")) {
        client.reportError(new Error(`obsidian sync ${step.action} failed: ${kind}, exit ${result.code}`), "obsidian sync action");
      }
      setMessage({
        text: failureText(kind),
        detail: result !== "busy" && kind === "other" ? result.output : undefined,
        login: kind === "login",
        preview: step.action === "preview",
      });
      return null;
    }
    return result;
  };

  /** CLI の操作を順に動かす。成功したら次の操作（init のあとの install など）に続ける */
  const run = async (steps: { action: SyncAction; folder?: string }[]) => {
    setMessage(null);
    try {
      for (const step of steps) {
        if (!(await runOne(step))) return;
      }
    } catch (e) {
      client.reportError(e, "obsidian sync action");
      setMessage({ text: failureText("other") });
    } finally {
      setBusy(null);
      await refresh();
    }
  };

  /** 始める前に、何も変えずにフォルダと GitHub を比べる（rootlore sync init --dry-run --json） */
  const check = async (folder: string) => {
    setMessage(null);
    setChecked(null);
    try {
      const result = await runOne({ action: "preview", folder });
      if (!result) return;
      const preview = parsePreview(result.output);
      if (!preview) {
        client.reportError(new Error("obsidian sync preview: unreadable output"), "obsidian sync action");
        setMessage({ text: failureText("other"), preview: true });
        return;
      }
      setChecked({ folder, preview });
    } catch (e) {
      client.reportError(e, "obsidian sync action");
      setMessage({ text: failureText("other"), preview: true });
    } finally {
      setBusy(null);
    }
  };

  const open = async (note?: string) => {
    setMessage(null);
    try {
      const text = openResultText(await syncNative.openInObsidian(note));
      if (text) setMessage({ text });
    } catch (e) {
      client.reportError(e, "open in obsidian");
      setMessage({ text: openResultText("failed")! });
    }
  };

  const current = syncScreen(overview);
  const screen = starting && current === "ready" ? "setup" : current;
  const messageView = message && (
    <div className="vw-sync-message" role="alert">
      <p className="vw-connect-error">{message.text}</p>
      {message.login && (
        <Button disabled={busy !== null} onClick={() => void run([{ action: "login" }])}>
          {busy === "login" ? t("ブラウザでログインしてください…", "Finish signing in in your browser…") : t("ログイン", "Sign in")}
        </Button>
      )}
      {message.detail && (
        <details>
          <summary>{t("詳細", "Details")}</summary>
          <pre>{message.detail}</pre>
        </details>
      )}
    </div>
  );
  const inSetupStep = screen === "setup" && !!message?.preview;
  return (
    <section className="vw-dialog-section vw-sync" aria-busy={busy !== null}>
      <h3>{t("Obsidian と同期", "Obsidian sync")}</h3>
      <p className="vw-account-sub">
        {t(
          "このパソコンのフォルダをノートと同期し、Obsidian で編集できるようにします。同期はバックグラウンドで続き、このアプリを閉じても止まりません。",
          "Keep a folder on this computer in sync with your notes so you can edit them in Obsidian. Sync runs in the background and keeps going after you close this app.",
        )}
      </p>
      {screen === "loading" && <p className="vw-dialog-note">{t("読み込み中…", "Loading…")}</p>}
      {screen === "error" && <p className="vw-connect-error" role="alert">{t("同期の状態を読み込めませんでした。", "Couldn't load the sync status.")}</p>}
      {screen === "unsupported" && <p className="vw-dialog-note">{t("今は Mac と Windows でだけ使えます。", "Available on Mac and Windows only for now.")}</p>}
      {screen === "no-cli" && (
        <p className="vw-dialog-note">
          {t("このアプリには同期のためのコマンドが入っていません。最新版を入れ直してください。", "This copy of the app doesn't include the sync tool. Reinstall the latest version.")}
        </p>
      )}
      {screen === "setup" && loaded && (
        <SetupView
          folder={picked ?? loaded.defaultFolder}
          busy={busy}
          checked={checked}
          checkMessage={inSetupStep ? messageView : null}
          syncOff={syncOff}
          onSyncOff={setSyncOff}
          onCheck={() => void check(picked ?? loaded.defaultFolder)}
          onPick={async () => {
            try {
              const folder = await syncNative.pickFolder();
              if (folder) setPicked(folder);
            } catch (e) {
              client.reportError(e, "pick sync folder");
            }
          }}
          onStart={() => {
            setStarting(true);
            void run([{ action: "init", folder: picked ?? loaded.defaultFolder }, { action: "install" }]).finally(() => setStarting(false));
          }}
        />
      )}
      {screen === "ready" && loaded && (
        <ReadyView overview={loaded} busy={busy} repoPrivate={repoPrivate} run={run} open={open} />
      )}
      {!inSetupStep && messageView}
    </section>
  );
}

function SetupView({ folder, busy, checked, checkMessage, syncOff, onSyncOff, onCheck, onPick, onStart }: {
  folder: string;
  busy: SyncAction | null;
  checked: CheckedPreview | null;
  /** 「比べる」が失敗したときの知らせ（ログインのボタンを含む） */
  checkMessage: ComponentChildren;
  syncOff: boolean;
  onSyncOff: (value: boolean) => void;
  onCheck: () => void;
  onPick: () => void;
  onStart: () => void;
}) {
  const preview = checked?.folder === folder ? checked.preview : null;
  return (
    <ol className="vw-sync-steps">
      <li>
        <h4>{t("同期するフォルダ", "Folder to sync")}</h4>
        <div className="vw-mcp-value">
          <input type="text" readOnly value={folder} aria-label={t("同期するフォルダ", "Folder to sync")} spellcheck={false} />
          <Button disabled={busy !== null} onClick={onPick}>{t("選ぶ…", "Choose…")}</Button>
        </div>
        <p className="vw-dialog-note">
          {t(
            "今の Obsidian の保管庫（Vault）のフォルダも、新しいフォルダも選べます。iCloud Drive や Dropbox などのクラウドのフォルダは選べません。",
            "Choose the folder of your current Obsidian vault, or a new folder. Cloud folders such as iCloud Drive and Dropbox can't be used.",
          )}
        </p>
      </li>
      <li>
        <h4>{t("始める前に比べる", "Compare before you start")}</h4>
        <p className="vw-dialog-note">
          {t("何も変えずに、このフォルダと GitHub のノートを比べます。", "Compares this folder with your notes on GitHub without changing anything.")}
        </p>
        <div className="vw-sync-actions">
          <Button disabled={busy !== null} onClick={onCheck}>
            {busy === "preview" ? t("比べています…", "Comparing…") : preview ? t("もう一度比べる", "Compare again") : t("比べる", "Compare")}
          </Button>
        </div>
        {checkMessage}
        {preview && (
          <>
            <p className="vw-sync-preview-repo">
              {t("リポジトリ", "Repository")}: {preview.repo} ({preview.branch})
            </p>
            <dl className="vw-sync-preview">
              {previewRows(preview).map((row) => (
                <div key={row.key} data-attention={row.key === "differ" && row.count > 0 ? "" : undefined}>
                  <dt>{row.label}</dt>
                  <dd className="vw-sync-preview-count">{t(`${row.count} 件`, `${row.count}`)}</dd>
                  <dd>{row.effect}</dd>
                </div>
              ))}
            </dl>
            {preview.differPaths.length > 0 && (
              <details className="vw-sync-error">
                <summary>{t("食い違うファイル", "Files that differ")}</summary>
                <pre>{preview.differPaths.join("\n")}{preview.differ > preview.differPaths.length ? `\n…` : ""}</pre>
              </details>
            )}
          </>
        )}
      </li>
      <li>
        <h4>{t("Obsidian Sync をオフにする", "Turn off Obsidian Sync")}</h4>
        <p className="vw-dialog-note">
          {t(
            "Obsidian Sync と Rootlore の両方が同じフォルダに書き込むと、変更がぶつかります。Obsidian の 設定 → Sync で、リモート保管庫を切断（Disconnect）してください。",
            "If Obsidian Sync and Rootlore both write to the same folder, their changes collide. In Obsidian, go to Settings → Sync and disconnect the remote vault.",
          )}
        </p>
        <label className="vw-sync-check">
          <input type="checkbox" checked={syncOff} onChange={(e) => onSyncOff((e.currentTarget as HTMLInputElement).checked)} />
          {t("オフにした（または使っていない）", "It's off, or I don't use it")}
        </label>
      </li>
      <li>
        <Button variant="primary" disabled={busy !== null || !canStart(checked, folder, syncOff)} onClick={onStart}>
          {busy === "init" ? t("ノートを取り込み中…", "Downloading notes…") : busy === "install" ? t("自動起動を登録中…", "Turning on background sync…") : t("同期を始める", "Start syncing")}
        </Button>
      </li>
    </ol>
  );
}

function ReadyView({ overview: o, busy, repoPrivate, run, open }: {
  overview: SyncOverview;
  busy: SyncAction | null;
  repoPrivate: boolean | undefined;
  run: (steps: { action: SyncAction }[]) => Promise<void>;
  open: (note?: string) => Promise<void>;
}) {
  const label = daemonLabel(o);
  const stop = stopReasonText(o.status?.stopReason);
  const conflicts = o.status?.conflicts ?? [];
  const toggle = obsidianToggle(o, repoPrivate);
  const pending = o.status?.pending;
  return (
    <>
      <dl className="vw-sync-facts">
        <div>
          <dt>{t("状態", "Status")}</dt>
          <dd>
            <span className="vw-sync-dot" data-tone={label.tone} aria-hidden="true" />
            {label.text}
            {o.autostart && <span className="vw-sync-sub">{t("ログイン時に自動で開始", "Starts at login")}</span>}
          </dd>
        </div>
        <div>
          <dt>{t("フォルダ", "Folder")}</dt>
          <dd className="vw-sync-path">{o.folder}</dd>
        </div>
        <div>
          <dt>{t("リポジトリ", "Repository")}</dt>
          <dd>{o.repo}</dd>
        </div>
        <div>
          <dt>{t("最後の取り込み", "Last received")}</dt>
          <dd>{formatSyncTime(o.status?.lastPullAt)}</dd>
        </div>
        <div>
          <dt>{t("最後の送信", "Last sent")}</dt>
          <dd>{formatSyncTime(o.status?.lastPushAt)}</dd>
        </div>
        <div>
          <dt>{t("未送信", "Waiting to send")}</dt>
          <dd>{pending === null || pending === undefined ? "—" : t(`${pending} 件`, `${pending} ${pending === 1 ? "file" : "files"}`)}</dd>
        </div>
      </dl>
      {stop && <p className="vw-connect-error" role="alert">{stop}</p>}
      {o.status?.stopReason === "login" && (
        <div className="vw-sync-actions">
          <Button disabled={busy !== null} onClick={() => void run([{ action: "login" }])}>
            {busy === "login" ? t("ブラウザでログインしてください…", "Finish signing in in your browser…") : t("ログイン", "Sign in")}
          </Button>
        </div>
      )}
      {stop === null && o.status?.lastError && (
        <details className="vw-sync-error">
          <summary>{t("最後のエラー", "Last error")}</summary>
          <pre>{o.status.lastError}</pre>
        </details>
      )}
      <div className="vw-sync-actions">
        <Button variant="primary" disabled={!o.folderOk} onClick={() => void open()}>{t("Obsidian で開く", "Open in Obsidian")}</Button>
        <Button disabled={!o.folderOk} onClick={() => void syncNative.revealFolder().catch(() => false)}>{t("フォルダを表示", "Show folder")}</Button>
      </div>
      {conflicts.length > 0 && (
        <div className="vw-sync-conflicts" role="status">
          <h4>{t(`競合 ${conflicts.length} 件`, `${conflicts.length} ${conflicts.length === 1 ? "conflict" : "conflicts"}`)}</h4>
          <p className="vw-account-sub">
            {t(
              "同じノートが両方で変わったため、手元の版を写しに残しました。ノートを直したい内容にしてから、写しを消すと解消します。",
              "A note changed in both places, so your local version was saved as a copy. Edit the note to what you want, then delete the copy.",
            )}
          </p>
          <ul>
            {conflicts.map((c) => (
              <li key={c.copy}>
                <span className="vw-sync-path">{c.note}</span>
                <span className="vw-sync-conflict-buttons">
                  <Button onClick={() => void open(c.note)}>{t("ノートを開く", "Open note")}</Button>
                  <Button onClick={() => void open(c.copy)}>{t("写しを開く", "Open copy")}</Button>
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="vw-sync-row">
        <span className="vw-mcp-label">{t(".obsidian/ の設定も同期", "Also sync .obsidian/ settings")}</span>
        <Choices
          label={t(".obsidian/ の設定も同期", "Also sync .obsidian/ settings")}
          value={o.obsidian ? "on" : "off"}
          disabled={toggle.disabled || busy !== null}
          options={[
            ["on", t("オン", "On")],
            ["off", t("オフ", "Off")],
          ]}
          onChange={(value) => {
            if ((value === "on") === o.obsidian) return;
            void run([{ action: value === "on" ? "obsidian-on" : "obsidian-off" }]);
          }}
        />
        <p className="vw-dialog-note">
          {toggle.reason ??
            t(
              "テーマ、スニペット、プラグインとその設定をそろえます。ワークスペースの配置は同期しません。",
              "Keeps themes, snippets, plugins, and their settings the same. Workspace layout isn't synced.",
            )}
        </p>
      </div>
      <div className="vw-sync-actions">
        {o.daemon === "paused" ? (
          <Button disabled={busy !== null} onClick={() => void run([{ action: "resume" }])}>{t("再開", "Resume")}</Button>
        ) : (
          <Button disabled={busy !== null || o.daemon === "stopped"} onClick={() => void run([{ action: "pause" }])}>{t("一時停止", "Pause")}</Button>
        )}
        {o.autostart ? (
          <Button disabled={busy !== null} onClick={() => void run([{ action: "uninstall" }])}>{t("バックグラウンド同期を止める", "Stop background sync")}</Button>
        ) : (
          <Button disabled={busy !== null} onClick={() => void run([{ action: "install" }])}>{t("バックグラウンド同期を始める", "Start background sync")}</Button>
        )}
      </div>
    </>
  );
}
