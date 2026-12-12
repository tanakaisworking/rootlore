// vault-web: 設定のページの「Obsidian と同期」（デスクトップ版だけ）の、画面に出す中身を決める純粋な関数と、本体（Rust）への呼び出し。
// 同期は同梱の CLI（rootlore sync …）が常駐して行い、アプリは常駐しない。様子は CLI の status.json を本体が読んで返す
// （desktop/src-tauri/src/obsidian_sync.rs）。画面の部品は components/vault_web_obsidian_sync_section.tsx。
import { t } from "./vault_web_i18n.ts";

export type SyncConflict = { note: string; copy: string };

/** status.json（cli/src/sync/status.rs）のうち、本体が返すもの */
export type SyncStatus = {
  updatedAt?: number | null;
  lastPullAt?: number | null;
  lastPushAt?: number | null;
  pending?: number | null;
  conflicts: SyncConflict[];
  stopReason?: string | null;
  lastError?: string | null;
};

export type SyncOverview = {
  supported: boolean;
  cli: boolean;
  configured: boolean;
  folder: string | null;
  folderOk: boolean;
  repo: string | null;
  obsidian: boolean;
  allowPublic: boolean;
  autostart: boolean;
  daemon: "running" | "paused" | "stopped";
  status: SyncStatus | null;
  defaultFolder: string;
};

export type SyncAction =
  | "login"
  | "preview"
  | "init"
  | "install"
  | "uninstall"
  | "pause"
  | "resume"
  | "obsidian-on"
  | "obsidian-off";

export type SyncActionResult = { ok: boolean; code: number | null; output: string; timedOut: boolean };

/** rootlore sync init <フォルダ> --dry-run --json の結果（cli/src/sync/mod.rs の Preview::json） */
export type SyncPreview = {
  folder: string;
  repo: string;
  branch: string;
  same: number;
  localOnly: number;
  remoteOnly: number;
  differ: number;
  held: number;
  paused: number;
  other: number;
  differPaths: string[];
};

const PREVIEW_COUNTS = ["same", "localOnly", "remoteOnly", "differ", "held", "paused", "other"] as const;

/** CLI の出力から、JSON の1行を読む。形が違えば null */
export function parsePreview(output: string): SyncPreview | null {
  for (const line of output.split("\n")) {
    if (!line.trimStart().startsWith("{")) continue;
    try {
      const v = JSON.parse(line);
      if (typeof v?.folder !== "string" || typeof v.repo !== "string" || typeof v.branch !== "string") return null;
      if (!PREVIEW_COUNTS.every((k) => Number.isInteger(v[k]) && v[k] >= 0)) return null;
      const paths = Array.isArray(v.differPaths) ? v.differPaths.filter((p: unknown) => typeof p === "string") : [];
      return { ...v, differPaths: paths };
    } catch {
      return null;
    }
  }
  return null;
}

export type PreviewRow = { key: string; label: string; count: number; effect: string };

/** 確認結果の行。4区分はいつも、そのほかは1件以上あるときだけ */
export function previewRows(p: SyncPreview): PreviewRow[] {
  const rows: PreviewRow[] = [
    { key: "same", label: t("一致", "Same in both"), count: p.same, effect: t("そのまま", "Left as is") },
    { key: "localOnly", label: t("手元のみ", "Only in this folder"), count: p.localOnly, effect: t("GitHub に送ります", "Sent to GitHub") },
    { key: "remoteOnly", label: t("GitHub のみ", "Only on GitHub"), count: p.remoteOnly, effect: t("このフォルダに取り込みます", "Downloaded to this folder") },
    {
      key: "differ",
      label: t("食い違い", "Different"),
      count: p.differ,
      effect: t(
        "GitHub の版にそろえ、このフォルダの版は「.conflicted-日時」の写しに残します",
        "The GitHub version is kept, and this folder's version is saved as a .conflicted-<date> copy",
      ),
    },
  ];
  if (p.held > 0) {
    rows.push({
      key: "held",
      label: t("触らない", "Skipped"),
      count: p.held,
      effect: t("大文字と小文字だけが違う名前や、このパソコンでは作れない名前です", "Names that differ only in case, or that this computer can't store"),
    });
  }
  if (p.paused > 0) {
    rows.push({
      key: "paused",
      label: t("消すのを止めている", "Deletions on hold"),
      count: p.paused,
      effect: t(
        "このフォルダから一度に多く消えたため、GitHub からは消さずに止めます",
        "Many files disappeared from this folder at once, so they won't be deleted on GitHub for now",
      ),
    });
  }
  if (p.other > 0) {
    rows.push({
      key: "other",
      label: t("前回の同期からの変更", "Changes since the last sync"),
      count: p.other,
      effect: t("このフォルダを前に同期していたときの記録から引き継ぎます", "Picked up from when this folder was synced before"),
    });
  }
  return rows;
}

/** 画面で確かめた結果と、そのとき選んでいたフォルダ（CLI が返すパスは OS が書き直すことがあるので、画面の値で比べる） */
export type CheckedPreview = { folder: string; preview: SyncPreview };

/** 「同期を始める」を押せるか。今のフォルダで確かめ終えて、Obsidian Sync をオフにしたと確かめたときだけ */
export function canStart(checked: CheckedPreview | null, folder: string, obsidianSyncOff: boolean): boolean {
  return checked !== null && checked.folder === folder && obsidianSyncOff;
}

export type OpenResult = "opened" | "not-installed" | "failed" | "missing" | "not-set-up";

/** 画面の大きな分かれ目 */
export type SyncScreen = "loading" | "error" | "unsupported" | "no-cli" | "setup" | "ready";

export function syncScreen(overview: SyncOverview | null | "error"): SyncScreen {
  if (overview === null) return "loading";
  if (overview === "error") return "error";
  if (!overview.supported) return "unsupported";
  if (!overview.cli) return "no-cli";
  return overview.configured ? "ready" : "setup";
}

/** 常駐の様子。tone は印の色（ok・warn・off） */
export function daemonLabel(o: Pick<SyncOverview, "daemon" | "status">): { text: string; tone: "ok" | "warn" | "off" } {
  if (o.daemon === "paused") return { text: t("一時停止中", "Paused"), tone: "warn" };
  if (o.daemon === "stopped") return { text: t("停止中", "Stopped"), tone: "off" };
  if (o.status?.stopReason) return { text: t("動作中（同期を止めています）", "Running (sync on hold)"), tone: "warn" };
  return { text: t("動作中", "Running"), tone: "ok" };
}

/** 同期を止めている理由（cli/src/sync/status.rs の stop_reason）を、何をすればよいかと一緒に */
export function stopReasonText(reason: string | null | undefined): string | null {
  switch (reason) {
    case null:
    case undefined:
    case "":
      return null;
    case "login":
      return t(
        "ログインの有効期限が切れたため、同期を止めています。下の「ログイン」から、ログインし直してください。",
        "Sync is on hold because your sign-in expired. Use Sign in below to sign in again.",
      );
    case "public":
      return t(
        "リポジトリが公開になったため、同期を止めています。.obsidian/ の同期をオフにするか、リポジトリを非公開に戻してください。",
        "Sync is on hold because the repository is now public. Turn off .obsidian/ sync or make the repository private.",
      );
    case "folder":
      return t(
        "同期フォルダが見つかりません。移動した場合や外付けディスクを外した場合は、元に戻してください。",
        "The sync folder can't be found. If you moved it or disconnected its drive, put it back.",
      );
    case "repo":
      return t(
        "Rootlore で開いているリポジトリが、同期フォルダのリポジトリと違うため、同期を止めています。",
        "Sync is on hold because Rootlore is connected to a different repository than the sync folder.",
      );
    case "deletes":
      return t(
        "一度に多くのファイルが消えたため、削除の送信を止めています。ターミナルで rootlore sync confirm-deletes を実行すると送信し、rootlore sync restore を実行すると手元に戻します。",
        "Many files were deleted at once, so the deletions are on hold. In a terminal, run rootlore sync confirm-deletes to send them, or rootlore sync restore to bring the files back.",
      );
    default:
      return t("同期を止めています。", "Sync is on hold.");
  }
}

/** CLI の出力から、失敗の種類を見分ける（CLI の文言は cli/src/main.rs と cli/src/sync/mod.rs・config.rs） */
export type FailureKind = "login" | "public" | "already" | "folder" | "empty" | "timeout" | "busy" | "other";

export function failureKind(result: SyncActionResult | "busy"): FailureKind {
  if (result === "busy") return "busy";
  if (result.timedOut) return "timeout";
  const out = result.output;
  if (out.includes("rootlore login")) return "login";
  if (out.includes("--allow-public")) return "public";
  if (out.includes("もう同期しています")) return "already";
  if (out.includes("リポジトリが空です")) return "empty";
  if (/キャッシュ領域|クラウド同期フォルダ|状態の置き場所|フォルダではありません/.test(out)) return "folder";
  return "other";
}

export function failureText(kind: FailureKind): string {
  switch (kind) {
    case "login":
      return t(
        "同期にはログインが必要です。「ログイン」を押して、ブラウザでログインしてください。",
        "Sync needs you to sign in. Click Sign in and finish in your browser.",
      );
    case "public":
      return t(
        "公開リポジトリでは .obsidian/ を同期できません。プラグインの設定に API キーなどが入っていることがあるためです。",
        "You can't sync .obsidian/ with a public repository, because plugin settings can contain API keys.",
      );
    case "already":
      return t("このパソコンでは、もう別のフォルダを同期しています。", "This computer is already syncing another folder.");
    case "empty":
      return t(
        "GitHub のリポジトリが空です。GitHub でリポジトリに README などのファイルを1つ作ってから、もう一度お試しください。",
        "The GitHub repository is empty. Add one file, such as a README, to it on GitHub, then try again.",
      );
    case "folder":
      return t(
        "このフォルダは同期に使えません。iCloud Drive・Dropbox などのクラウドのフォルダや、アプリのキャッシュは選べません。",
        "This folder can't be used. Choose a folder outside iCloud Drive, Dropbox, other cloud folders, and app caches.",
      );
    case "timeout":
      return t("時間内に終わりませんでした。もう一度お試しください。", "This took too long. Try again.");
    case "busy":
      return t("ほかの操作が終わるまでお待ちください。", "Wait for the other action to finish.");
    case "other":
      return t("完了できませんでした。", "Couldn't finish.");
  }
}

/** .obsidian/ の同期の切り替え。公開リポジトリではオンにできない（オフにはできる） */
export function obsidianToggle(
  o: Pick<SyncOverview, "configured" | "obsidian" | "status">,
  repoPrivate: boolean | undefined,
): { disabled: boolean; reason: string | null } {
  if (!o.configured) return { disabled: true, reason: null };
  const isPublic = repoPrivate === false || o.status?.stopReason === "public";
  if (isPublic && !o.obsidian) {
    return {
      disabled: true,
      reason: t(
        "公開リポジトリでは使えません。プラグインの設定に API キーなどが入っていることがあるためです。",
        "Not available for public repositories, because plugin settings can contain API keys.",
      ),
    };
  }
  return { disabled: false, reason: null };
}

export function openResultText(result: OpenResult): string | null {
  switch (result) {
    case "opened":
      return null;
    case "not-installed":
      return t(
        "Obsidian が見つかりません。obsidian.md からインストールしてから、もう一度お試しください。",
        "Obsidian isn't installed. Install it from obsidian.md, then try again.",
      );
    case "missing":
      return t("ファイルが見つかりません。同期が終わってから、もう一度お試しください。", "The file can't be found. Try again after the next sync.");
    case "not-set-up":
      return t("まだ同期していません。", "Sync isn't set up yet.");
    case "failed":
      return t(
        "Obsidian で開けませんでした。Obsidian で「フォルダを保管庫として開く」から同期フォルダを一度開いてください。",
        "Couldn't open Obsidian. In Obsidian, use Open folder as vault to open the sync folder once.",
      );
  }
}

/** 時刻（秒）。今日なら時刻だけ、ほかの日は日付も */
export function formatSyncTime(secs: number | null | undefined, now = new Date()): string {
  if (!secs) return t("まだありません", "Not yet");
  const date = new Date(secs * 1000);
  const sameDay = date.toDateString() === now.toDateString();
  return new Intl.DateTimeFormat(t("ja-JP", "en-US"), sameDay
    ? { hour: "numeric", minute: "2-digit" }
    : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(date);
}

// --- 本体（Rust）への呼び出し ---

function invoke<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
  const native = (globalThis as any).__TAURI_INTERNALS__?.invoke;
  if (typeof native !== "function") return Promise.reject(new Error("desktop only"));
  return Promise.resolve(native(command, args)) as Promise<T>;
}

export const syncNative = {
  overview: () => invoke<SyncOverview>("sync_overview"),
  pickFolder: () => invoke<string | null>("sync_pick_folder", { title: t("同期するフォルダを選ぶ", "Choose a folder to sync") }),
  /** 本体が "busy" を返したら、ほかの操作の途中 */
  action: (action: SyncAction, folder?: string) =>
    invoke<SyncActionResult>("sync_action", { action, folder: folder ?? null }).catch((e: unknown): "busy" => {
      if (String(e) === "busy") return "busy";
      throw e;
    }),
  openInObsidian: (note?: string) => invoke<OpenResult>("sync_open_in_obsidian", { note: note ?? null }),
  revealFolder: () => invoke<boolean>("sync_reveal_folder"),
};
