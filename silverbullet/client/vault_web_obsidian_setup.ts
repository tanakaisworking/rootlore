// vault-web: 案内の続き「Obsidian のセットアップ」の、出し分けと判断（純粋な関数）。
// 初回の案内からつないで戻ってきた起動で、1回だけ続きとして出す。画面は components/vault_web_obsidian_setup_view.tsx、
// 同期を始める処理は設定の「Obsidian との連携」と同じもの（components/vault_web_obsidian_sync_hook.ts）を使う。
// - 出すのは、初回の案内で「GitHub でつなぐ」か「見本を見る」を選んだ人（この端末に「続きあり」の印が残る）だけ。
//   更新前からつないでいる人と、案内を飛ばした人には印がないので、出ない
// - 飛ばした・終えたら印を「済み」にして、二度と自動では出さない。設定からはいつでも開ける
import { t } from "./vault_web_i18n.ts";
import { isHomePath, type OnboardingBoot, type OnboardingEntry } from "./vault_web_onboarding.ts";
import { type CheckedPreview, downloadPending, type SyncAction, type SyncOverview } from "./vault_web_obsidian_sync.ts";

export const obsidianSetupKey = "vw-obsidian-setup";
/** 設定と案内のボタンが出す合図。画面の部品が受ける */
export const obsidianSetupOpenEvent = "vw-obsidian-setup-open";

type Reader = Pick<Storage, "getItem">;
type Writer = Pick<Storage, "setItem">;

function read(storage: Reader | undefined): string | null {
  try {
    return storage?.getItem(obsidianSetupKey) ?? null;
  } catch {
    return null;
  }
}

function write(storage: Writer | undefined, value: "pending" | "done"): void {
  try {
    storage?.setItem(obsidianSetupKey, value);
  } catch {
    // 残せない環境では、自動では出さない（設定から開ける）
  }
}

/** 初回の案内から、つなぐほうへ進んだ。つないで戻ってきたら続きを出す */
export function planObsidianSetup(storage: (Reader & Writer) | undefined): void {
  if (read(storage) !== "done") write(storage, "pending");
}

export function finishObsidianSetup(storage: Writer | undefined): void {
  write(storage, "done");
}

/** 今回の起動で、続きとして出すか */
export function shouldShowObsidianSetup(
  boot: OnboardingBoot,
  storage: Reader | undefined,
  entry: OnboardingEntry,
  /** Mac か Windows のパソコンか（アプリの中か、アプリを入れられるブラウザ） */
  supported: boolean,
): boolean {
  if (boot.connected === false || !supported) return false;
  if (entry.framed || new URLSearchParams(entry.search).has("headless")) return false;
  return isHomePath(entry.path) && read(storage) === "pending";
}

export function openObsidianSetup(target: Pick<EventTarget, "dispatchEvent"> = globalThis): void {
  target.dispatchEvent(new Event(obsidianSetupOpenEvent));
}

/**
 * 同期を始めるときに動かす操作。CLI は取り込みの前に設定を書くので、設定があっても取り込みが済んだとは限らない。
 * 済んでいなければ取り込みの続きから、済んでいれば（自動起動の登録だけ失敗したやり直し）登録だけにする。
 * 設定のフォルダが無くなっているときは、選んだフォルダで最初から始める（続きは、設定のフォルダにしか取り込めない）。
 * downloadFailed は、この画面で動かした取り込みが失敗したまま。前に同期していた記録が残っていても、済んだとみなさない
 */
export function startActions(
  overview: Pick<SyncOverview, "configured" | "folderOk" | "synced">,
  { downloadFailed = false } = {},
): SyncAction[] {
  if (!overview.configured || overview.folderOk === false) return ["init", "install"];
  return downloadFailed || downloadPending(overview) ? ["pull", "install"] : ["install"];
}

export type StepMark = "done" | "now" | "failed" | "todo";

/** 「同期を始める」の3つの手順（確認・取り込み・登録）の印。last は、いま動いているか、最後に動かした操作 */
export function stepMarks(last: SyncAction | null, stopped: boolean): StepMark[] {
  const current = last === "install" ? 2 : last === "init" || last === "pull" ? 1 : 0;
  return [0, 1, 2].map((i) => i < current ? "done" : i > current ? "todo" : stopped ? "failed" : "now");
}

/** 確認が要る理由。used は、すでにファイルがある。vault は、別の保管庫の中にある。cloud は、iCloud や OneDrive が同期している場所にある。repo は、アプリと同期のログインで選んだリポジトリかブランチが違う（両方の名前） */
export type Review = { used: boolean; vault: boolean; cloud: boolean; repo: { app: string; sync: string } | null };

/**
 * 始める前に、比べた結果を見せて確認を取るか。null なら、そのまま始めてよい。
 * 新しい空のフォルダは、GitHub から取り込むだけで、送るものも上書きするものも無い。Obsidian の保管庫になったことが
 * ないので、Obsidian Sync がつながっていることもない。それ以外は、設定の画面と同じ確認を必ず通す。
 * 同期のログインで選んだリポジトリやブランチが、アプリで開いているものと違うときも、取り違えに気づけるよう止める
 */
export function reviewNeeded(
  { preview, state }: Pick<CheckedPreview, "preview" | "state">,
  appRepo: { owner: string; repo: string; branch: string } | null | undefined,
): Review | null {
  const app = appRepo ? `${appRepo.owner}/${appRepo.repo}` : null;
  let repo: Review["repo"] = null;
  // GitHub のリポジトリの名前は大文字と小文字を区別しない。ブランチの名前は区別する
  if (app && appRepo && preview.repo.toLowerCase() !== app.toLowerCase()) repo = { app, sync: preview.repo };
  else if (app && appRepo && preview.branch !== appRepo.branch) {
    repo = { app: `${app} (${appRepo.branch})`, sync: `${preview.repo} (${preview.branch})` };
  }
  const touched = preview.same + preview.localOnly + preview.differ + preview.held + preview.paused + preview.other;
  const used = !state.new || touched > 0;
  return used || state.cloud || repo ? { used, vault: state.vault, cloud: state.cloud, repo } : null;
}

export type SetupStep = "folder" | "progress" | "review" | "open" | "done";

export type SetupText = { title: string; body: string };

export function setupText(
  step: SetupStep | "app" | "failed" | "unfinished",
  { review = null, registered = false }: { review?: Review | null; registered?: boolean } = {},
): SetupText {
  switch (step) {
    case "folder":
      return {
        title: t("Obsidian でも、同じノートを", "Use the same notes in Obsidian"),
        body: t(
          "このフォルダを、GitHub のノートと同期します。\nObsidian では、このフォルダを保管庫として開きます。",
          "Rootlore keeps this folder in sync with your notes on GitHub.\nIn Obsidian, you open it as a vault.",
        ),
      };
    case "progress":
      return {
        title: t("同期を始めています", "Starting sync"),
        body: t("ノートが多いと、数分かかることがあります。", "This can take a few minutes if you have many notes."),
      };
    case "failed":
      return {
        title: t("同期を始められませんでした", "Couldn't start sync"),
        body: "",
      };
    case "unfinished":
      return {
        title: t("取り込みがまだ終わっていません", "The download isn't finished"),
        body: t("GitHub のノートの取り込みが、途中で止まっています。\n続きから取り込めます。", "Downloading your notes from GitHub stopped partway.\nYou can pick up where it left off."),
      };
    case "review":
      return review?.repo
        ? {
          title: t("リポジトリを確認してください", "Check the repository and branch"),
          body: t(
            `Rootlore で開いているのは ${review.repo.app}、\n同期のログインで選んだのは ${review.repo.sync} です。\nまだ何も変えていません。`,
            `Rootlore has ${review.repo.app} open.\nFor sync, you chose ${review.repo.sync}.\nNothing has changed yet.`,
          ),
        }
        : {
          title: t("始める前に確認してください", "Check before you start"),
          body: (review?.vault ? t("このフォルダは、別の保管庫の中にあります。\n", "This folder is inside another vault.\n") : review?.used ? t("このフォルダには、すでにファイルがあります。\n", "This folder already has files.\n") : "") +
            t("まだ何も変えていません。", "Nothing has changed yet."),
        };
    case "open":
      return {
        title: t("Obsidian でフォルダを開く", "Open the folder in Obsidian"),
        body: registered
          ? t("このフォルダは、もう保管庫として登録されています。", "This folder is already a vault in Obsidian.")
          : t("最初の1回だけ、保管庫として登録します。", "You only need to add it as a vault once."),
      };
    case "done":
      return {
        title: registered
          ? t("Obsidian と GitHub がつながりました", "Obsidian and GitHub are connected")
          : t("フォルダと GitHub がつながりました", "Your folder is connected to GitHub"),
        body: t(
          "これからも、Rootlore を閉じても同期は続きます。\nフォルダの変更は、書き終えて数秒ほどで GitHub へ。\nGitHub の変更は、1分ほどでフォルダへ届きます。",
          "Sync keeps going from now on, even after you close Rootlore.\nEdits in the folder reach GitHub a few seconds after you stop typing.\nChanges on GitHub usually arrive in the folder within a minute.",
        ),
      };
    case "app":
      return {
        title: t("Obsidian で使うには、アプリが必要です", "To use Obsidian, get the app"),
        body: t(
          "Mac と Windows の Rootlore アプリが、パソコンのフォルダを GitHub のノートと同期します。",
          "The Rootlore app for Mac and Windows keeps a folder on your computer in sync with your notes on GitHub.",
        ),
      };
  }
}
