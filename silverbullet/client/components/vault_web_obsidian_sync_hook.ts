// vault-web: Obsidian 用フォルダの同期を始める・続ける操作（状態と、本体への呼び出しの順番）。
// 設定の「Obsidian との連携」と、案内の「Obsidian のセットアップ」の両方が、この1つを使う。
import { useEffect, useRef, useState } from "preact/hooks";
import { recordError } from "../vault_web_error_reports.ts";
import {
  type CheckedPreview,
  type FailureKind,
  type FolderState,
  failureKind,
  failureText,
  openResultText,
  parsePreview,
  type SyncAction,
  type SyncActionResult,
  type SyncOverview,
  type SyncProgress,
  syncNative,
} from "../vault_web_obsidian_sync.ts";
import { startActions } from "../vault_web_obsidian_setup.ts";

/** 開いている間、status.json を読み直す間隔 */
const REFRESH_MS = 5000;
/** 取り込み中に、進み具合を読み直す間隔 */
const PROGRESS_MS = 500;

/** preview は初回の「比べる」の失敗（初回の画面では、その手順の中に出す） */
export type SyncMessage = { text: string; /** 失敗ではなく、次にすることの案内 */ info?: boolean; detail?: string; login?: boolean; preview?: boolean };

/** 取り込み（init）の間だけ、本体から進み具合を読み直す。それ以外は null */
function useInitProgress(busy: SyncAction | null): SyncProgress | null {
  const [progress, setProgress] = useState<SyncProgress | null>(null);
  useEffect(() => {
    if (busy !== "init") return;
    let stopped = false;
    let reported = false;
    const read = () =>
      syncNative.progress().then(
        (p) => !stopped && setProgress(p),
        (e) => {
          // 読めなくても取り込みは続く（割合を出さず、動き続ける帯のまま）。知らせるのは最初の1回だけ
          if (!reported) recordError(e, "obsidian sync progress");
          reported = true;
        },
      );
    void read();
    const timer = setInterval(() => void read(), PROGRESS_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
      setProgress(null);
    };
  }, [busy]);
  return progress;
}

export function useObsidianSync(active = true) {
  const [overview, setOverview] = useState<SyncOverview | null | "error">(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState<SyncAction | null>(null);
  /** いま動いているか、最後に動かした操作 */
  const [last, setLast] = useState<SyncAction | null>(null);
  /** 取り込みが失敗したまま（やり直しで、取り込みを飛ばさないため） */
  const downloadFailed = useRef(false);
  /** 「同期を始める」の途中。CLI は取り込みの前に設定を書くので、終わるまで始める前の画面を出したままにする */
  const [starting, setStarting] = useState(false);
  const [message, setMessage] = useState<SyncMessage | null>(null);
  /** 初回の確認（dry-run）の結果と、そのときのフォルダ */
  const [checked, setChecked] = useState<CheckedPreview | null>(null);
  /** 「Obsidian Sync を切断した」の確認 */
  const [syncOff, setSyncOff] = useState(false);
  const loaded = overview && overview !== "error" ? overview : null;
  const folder = picked ?? loaded?.defaultFolder ?? "";
  const progress = useInitProgress(busy);

  const refresh = () =>
    syncNative.overview().then(setOverview, (e) => {
      recordError(e, "obsidian sync overview");
      setOverview("error");
    });
  useEffect(() => {
    if (!active) return;
    void refresh();
    const timer = setInterval(() => void refresh(), REFRESH_MS);
    return () => clearInterval(timer);
  }, [active]);

  /** CLI の操作を1つ動かす。失敗したら知らせて、その種類を返す */
  const runOne = async (step: { action: SyncAction; folder?: string }): Promise<{ result?: SyncActionResult; failed?: FailureKind }> => {
    setBusy(step.action);
    setLast(step.action);
    const result = await syncNative.action(step.action, step.folder);
    if (step.action === "init" || step.action === "pull") downloadFailed.current = result === "busy" || !result.ok;
    if (result !== "busy" && result.ok) return { result };
    const kind = failureKind(result);
    // 見分けられない失敗と時間切れは、種類と終了コードだけを送る（CLI の出力はパスを含むので送らない）
    if (result !== "busy" && (kind === "other" || kind === "timeout")) {
      recordError(new Error(`obsidian sync ${step.action} failed: ${kind}, exit ${result.code}`), "obsidian sync action");
    }
    setMessage({
      text: failureText(kind),
      detail: result !== "busy" && kind === "other" ? result.output : undefined,
      login: kind === "login",
      preview: step.action === "preview",
    });
    return { failed: kind };
  };

  /** CLI の操作を順に動かす。成功したら次の操作（init のあとの install など）に続ける。全部できたら true */
  const run = async (steps: { action: SyncAction; folder?: string }[]): Promise<boolean> => {
    setMessage(null);
    try {
      for (const step of steps) {
        if ((await runOne(step)).failed) return false;
      }
      return true;
    } catch (e) {
      recordError(e, "obsidian sync action");
      setMessage({ text: failureText("other") });
      return false;
    } finally {
      setBusy(null);
      await refresh();
    }
  };

  /**
   * 始める前に、何も変えずにフォルダと GitHub を比べる（rootlore sync init --dry-run --json）。
   * login を渡すと、ログインが要るときはブラウザでのログインに続けて、もう一度比べる
   */
  const check = async ({ login = false } = {}): Promise<CheckedPreview | null> => {
    setMessage(null);
    setChecked(null);
    let target = folder;
    const compare = async () => {
      let step = await runOne({ action: "preview", folder: target });
      if (login && step.failed === "login") {
        setMessage(null);
        if ((await runOne({ action: "login" })).failed) return null;
        step = await runOne({ action: "preview", folder: target });
      }
      if (!step.result) return null;
      const preview = parsePreview(step.result.output);
      if (!preview) {
        recordError(new Error("obsidian sync preview: unreadable output"), "obsidian sync action");
        setMessage({ text: failureText("other"), preview: true });
      }
      return preview;
    };
    try {
      let preview = await compare();
      if (!preview) return null;
      if (picked === null) {
        // 同期のログインで選んだリポジトリがアプリと違うと、既定のフォルダ名もそのリポジトリの名前に変わる。そのフォルダで比べ直す
        const next = await syncNative.overview();
        setOverview(next);
        if (next.defaultFolder !== target) {
          target = next.defaultFolder;
          setSyncOff(false);
          preview = await compare();
          if (!preview) return null;
        }
      }
      // 様子を確かめられないときは、ファイルがあるものとして確認を取る
      const state = await syncNative.folderState(target).catch((e): FolderState => {
        recordError(e, "obsidian sync folder state");
        return { new: false, vault: false, cloud: false };
      });
      const result = { folder: target, preview, state };
      setChecked(result);
      return result;
    } catch (e) {
      recordError(e, "obsidian sync action");
      setMessage({ text: failureText("other"), preview: true });
      return null;
    } finally {
      setBusy(null);
    }
  };

  /** 同期を始める（取り込みと、自動起動の登録）。target は比べ終えたフォルダ */
  const start = async (target: string): Promise<boolean> => {
    setStarting(true);
    try {
      const actions = startActions(loaded ?? { configured: false, folderOk: false }, { downloadFailed: downloadFailed.current });
      return await run(actions.map((action) => action === "init" ? { action, folder: target } : { action }));
    } finally {
      setStarting(false);
    }
  };

  /** フォルダを選ぶ画面を出す。選んだら true */
  const pick = async (): Promise<boolean> => {
    try {
      const chosen = await syncNative.pickFolder();
      if (chosen) {
        setPicked(chosen);
        // 「切断した」の確認は、フォルダごとに取り直す
        setSyncOff(false);
      }
      return !!chosen;
    } catch (e) {
      recordError(e, "pick sync folder");
      setMessage({ text: failureText("other") });
      return false;
    }
  };

  const open = async (note?: string) => {
    setMessage(null);
    try {
      const result = await syncNative.openInObsidian(note);
      const text = openResultText(result);
      if (text) setMessage({ text, info: result === "choose" });
      return result;
    } catch (e) {
      recordError(e, "open in obsidian");
      setMessage({ text: openResultText("failed")! });
      return "failed" as const;
    }
  };

  return { overview, loaded, folder, busy, last, starting, progress, message, checked, syncOff, setSyncOff, run, check, start, pick, open };
}
