// vault-web: 初回の案内（オンボーディング）の出し分け。
// 出すのは、まだリポジトリをつないでいない人が、アプリのホームを開いたときだけ。次の人には出さない。
// - つないだことがある人。つないで起動した端末に「済み」の印を残す。アプリにリポジトリの記録が残っている人
//   （ログインの期限が切れただけの人。更新前から使っている人を含む）も、つないだことがあるとみなす（hasConnectedBefore）。
//   記録も消えている人（サイトデータを消した人、これまで使ったことのない端末やブラウザで未接続の人）は、初めての人と見分けられないので、案内が1回出る。
//   同じブラウザでつないで使っていた人は、ログアウトしても印が残るので出ない
// - 見終えた・飛ばした人
// - ノートのリンクから来た人（読む前に案内をかぶせない）、埋め込み・自動テスト（?headless）・別の画面の中
// 「済み」の印はこの端末（localStorage）だけに残し、vault にも外にも書かない。ログアウトでは消えない（掃除は silverbullet. の鍵だけ）。
// 設定の「使い方を見る」から、いつでも見直せる（openOnboarding）。

export const onboardingKey = "vw-onboarding";
/** つないである起動なら、済みの印を残す（あとで接続を外しても、使ったことがある人に案内を出さない） */
export function rememberConnected(
  bootConfig: OnboardingBoot,
  storage: Writer | undefined,
): void {
  if (hasConnectedBefore(bootConfig)) markOnboardingDone(storage);
}

/** 設定の「使い方を見る」が出す合図。案内の部品（components/vault_web_onboarding_view.tsx）が受ける */
export const onboardingOpenEvent = "vw-onboarding-open";

type Reader = Pick<Storage, "getItem">;
type Writer = Pick<Storage, "setItem">;

/** 設定の応答（bootConfig）のうち、ここで見る項目 */
export type OnboardingBoot = { connected?: boolean; spaceFolderPath?: string };

/** まだ何もつないでいないときの spaceFolderPath（Worker とデスクトップ版が返す値） */
const noRepo = "github:unknown/none";

/**
 * 今、つないでいるか。または、つないだことがあるか。
 * つないでいる（connected が false でない）か、アプリにリポジトリの記録が残っている（spaceFolderPath が
 * 「何もつないでいない」の値でない）なら、つないだことがあるとみなす。ログインの期限が切れただけの人
 * （リポジトリの記録は残り、ログインの情報だけが無い）に、初めての人向けの案内を出さないため。
 * 記録も消えている人（サイトデータを消した人、使ったことのない端末やブラウザで未接続の人）は、初めての人と見分けられないので、案内が1回出る。
 */
export function hasConnectedBefore(boot: OnboardingBoot): boolean {
  if (boot.connected !== false) return true;
  return !!boot.spaceFolderPath && boot.spaceFolderPath !== noRepo;
}

export type OnboardingEntry = {
  /** 開いた URL の path（location.pathname） */
  path: string;
  /** 開いた URL の search（location.search） */
  search: string;
  /** 別の画面の中に埋め込まれているか（window.top !== window） */
  framed: boolean;
};

let arrival: OnboardingEntry | undefined;

/**
 * 開いたときの URL を、読み込みの始めに1回だけ控える（モジュールを読み込んだとき）。
 * アプリは起動の途中で URL を書き換える（?headless などを取る）ので、案内を出すかどうかは、書き換わる前の URL で決める
 */
export function onboardingArrival(): OnboardingEntry {
  arrival ??= {
    path: globalThis.location?.pathname ?? "",
    search: globalThis.location?.search ?? "",
    framed: globalThis.top !== globalThis.self,
  };
  return arrival;
}

if (typeof globalThis.location !== "undefined") onboardingArrival();

/** アプリのホーム（/v/ か、デスクトップ版の /）だけ。ノートのページや、ほかのページの URL は含まない */
export function isHomePath(path: string): boolean {
  return /^\/(v\/?)?$/.test(path) || path === "";
}

/** 今回の起動で案内を出すか */
export function shouldShowOnboarding(
  bootConfig: OnboardingBoot,
  storage: Reader | undefined,
  entry: OnboardingEntry,
): boolean {
  if (hasConnectedBefore(bootConfig)) return false;
  if (readSeen(storage)) return false;
  if (entry.framed || new URLSearchParams(entry.search).has("headless"))
    return false;
  return isHomePath(entry.path);
}

function readSeen(storage: Reader | undefined): boolean {
  // 保存を止めているブラウザ（localStorage に触れない）では、毎回は出さないよう、出さない側に倒す
  if (!storage) return true;
  try {
    return storage.getItem(onboardingKey) === "done";
  } catch {
    // 保存を止めているブラウザ。毎回は出さないよう、出さない側に倒す
    return true;
  }
}

/** 見終えた・飛ばした・つないだことがある、のどれかを残す */
export function markOnboardingDone(storage: Writer | undefined): void {
  try {
    storage?.setItem(onboardingKey, "done");
  } catch {
    // 残せなくても案内は閉じる
  }
}

/** 設定の「使い方を見る」。案内を最初の画面から開く */
export function openOnboarding(
  target: Pick<EventTarget, "dispatchEvent"> = globalThis,
): void {
  target.dispatchEvent(new Event(onboardingOpenEvent));
}

export type OnboardingSlide = {
  art: "hub" | "history" | "connect";
  title: string;
  body: string;
};

export function onboardingSlides(
  t: (ja: string, en: string) => string,
): OnboardingSlide[] {
  // 本文の改行（\n）は文の区切り。画面では文ごとに折り返す
  return [
    {
      art: "hub",
      title: t(
        "ノートの置き場所は、GitHub にひとつ",
        "Your notes live in one place on GitHub",
      ),
      body: t(
        "どこで開いても、同じ最新のノート。\n今の Obsidian もそのまま使えます。",
        "The same latest notes, wherever you open them.\nYour current Obsidian works as is.",
      ),
    },
    {
      art: "history",
      title: t(
        "AI が書いた変更も、すぐ分かる",
        "See what AI changed, right away",
      ),
      body: t(
        "Claude や Codex などが書いた変更が、新しい順に並びます。",
        "Changes written by Claude, Codex, and other AI are listed newest first.",
      ),
    },
    {
      art: "connect",
      title: t("あなたのノートをつなぐ", "Connect your notes"),
      body: t(
        "GitHub のリポジトリを選ぶと、ノートが開きます。\n先に見本を見ることもできます。",
        "Choose a GitHub repository and your notes open.\nOr look at a sample first.",
      ),
    },
  ];
}

export type KeyInput = {
  key: string;
  shiftKey: boolean;
  index: number;
  count: number;
  /** フォーカスが、案内の中にあるか */
  inside: boolean;
  /** フォーカスが、案内の最初のボタン（または見出し）か */
  atFirst: boolean;
  /** フォーカスが、案内の最後のボタンか */
  atLast: boolean;
  /** 案内より前面に、ほかのモーダル（検索や確認）が開いているか */
  otherModalOpen: boolean;
};

export type KeyAction =
  | "close"
  | "next"
  | "back"
  | "focus-first"
  | "focus-last"
  | undefined;

/** 案内が開いているときのキーの扱い。ほかのモーダルが前面にあるときは、何もしない（そのモーダルのキーを奪わない） */
export function onboardingKeyAction(i: KeyInput): KeyAction {
  if (i.otherModalOpen) return undefined;
  if (i.key === "Escape") return "close";
  if (i.key === "ArrowRight" && i.index < i.count - 1) return "next";
  if (i.key === "ArrowLeft" && i.index > 0) return "back";
  if (i.key !== "Tab") return undefined;
  // 案内の外にフォーカスがあるときは、案内の中へ戻す
  if (!i.inside) return i.shiftKey ? "focus-last" : "focus-first";
  if (i.shiftKey && i.atFirst) return "focus-last";
  if (!i.shiftKey && i.atLast) return "focus-first";
  return undefined;
}
