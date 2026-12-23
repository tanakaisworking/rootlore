// vault-web: ブラウザで開いたノートのリンク（/v/<ノート>）を、デスクトップ版のアプリで開く。
//
// ブラウザからは、アプリが入っているかを確かめられない。そこで画面はいつもどおりノートを出し、
// その裏で rootlore://open を1回だけ試す。アプリが無い・起動を断った・失敗したときも、ノートはブラウザで読める。
// 見えない iframe から開くのは、受け取るアプリが無いブラウザで、ノートの画面がエラーの画面に置き換わらないようにするため
// （scripts/build.mjs の CSP で frame-src に rootlore: を許している）。
//
// 開き方の設定は、このブラウザの localStorage に残す。リンクを受け取って決めるのがブラウザで、
// ログインしていないときにも要るため（アプリの画面は 127.0.0.1 で動くので、保存場所は共有されない）
import { linkable } from "../../worker/note_link.ts";

export type LinkTarget = "app" | "browser";

const targetKey = "vw-open-links-in";
/** このタブで最後に開いていたノート。ログインの戻りや開き直しで、もう一度起動しないために見る */
const lastPathKey = "vw-last-path";

/** 既定はアプリ */
export function readLinkTarget(storage: Pick<Storage, "getItem"> | undefined): LinkTarget {
  return storage?.getItem(targetKey) === "browser" ? "browser" : "app";
}

export function saveLinkTarget(storage: Pick<Storage, "setItem" | "removeItem"> | undefined, target: LinkTarget): void {
  if (target === "app") storage?.removeItem(targetKey);
  else storage?.setItem(targetKey, target);
}

/** アプリがある環境（Mac と Windows のパソコン）か。iPad は Mac と名乗るので、タッチの数で見分ける */
export function hasDesktopApp(nav: Pick<Navigator, "userAgent" | "maxTouchPoints"> | undefined): boolean {
  if (!nav) return false;
  return /Windows NT/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && !(nav.maxTouchPoints > 1));
}

/**
 * ノートの URL から、アプリで開くリンクを作る（読む側は desktop/src-tauri/src/page_link.rs）。
 * ノートを指していない URL（ホーム、設定などのアプリのページ、画像）には undefined。
 * repo が無い（ブラウザでログインしていない）ときは付けない。アプリは、接続中のリポジトリのノートを開く
 */
export function appLink(
  href: string,
  baseURI: string,
  repo?: { owner: string; repo: string } | null,
  indexPage?: string,
): string | undefined {
  const base = `${baseURI.replace(/\/+$/, "")}/`;
  const url = href.replace(/[?#].*$/, "");
  if (!url.startsWith(base)) return undefined;
  let name: string;
  try {
    name = decodeURIComponent(url.slice(base.length));
  } catch {
    return undefined;
  }
  if (name === indexPage || !linkable(`${name}.md`)) return undefined;
  const encode = (path: string) => path.split("/").map(encodeURIComponent).join("/");
  const query = repo ? `repo=${encode(`${repo.owner}/${repo.repo}`)}&` : "";
  return `rootlore://open?${query}page=${encode(`${name}.md`)}`;
}

/** ページを開いたときの様子のうち、アプリで開くかを決めるもの */
export type Arrival = {
  target: LinkTarget;
  supported: boolean;
  /** デスクトップ版のアプリの画面、ほかのページの中、?headless */
  embedded: boolean;
  /** PerformanceNavigationTiming.type */
  navigation: string | undefined;
  referrer: string;
  origin: string;
  path: string;
  /** このタブで最後に開いていた場所 */
  lastPath: string | null;
};

/**
 * 外から開いたリンクのときだけ true。Rootlore の中のリンク（新しいタブで開いた場合も）、再読み込み、
 * 戻る・進む、ログインの戻りでは起動しない
 */
export function shouldOpenInApp(a: Arrival): boolean {
  return (
    a.target === "app" &&
    a.supported &&
    !a.embedded &&
    a.navigation === "navigate" &&
    !(a.referrer === a.origin || a.referrer.startsWith(`${a.origin}/`)) &&
    a.path !== a.lastPath
  );
}

/** 起動を試してから、画面の切り替わりを待つ長さ */
const OPEN_WAIT_MS = 2500;

const notOpened = Promise.withResolvers<() => void>();
/**
 * アプリが開いた様子がないとき、もう一度開くための関数を渡す。アプリが無いときのほか、Chrome と Edge は、
 * 利用者の操作をはさまずに続けて起動すると2回目から止めるので、クリックで開ける道を残す（boot.ts が知らせる）
 */
export const appNotOpened: Promise<() => void> = notOpened.promise;

/** 起動して、アプリや確認の画面に切り替わらなければ appNotOpened で知らせる */
function tryLaunch(link: string): void {
  const stop = () => {
    clearTimeout(timer);
    removeEventListener("blur", stop);
    document.removeEventListener("visibilitychange", stop);
  };
  const timer = setTimeout(() => {
    stop();
    notOpened.resolve(() => launch(link));
  }, OPEN_WAIT_MS);
  addEventListener("blur", stop);
  document.addEventListener("visibilitychange", stop);
  launch(link);
}

function launch(link: string): void {
  const frame = document.createElement("iframe");
  frame.hidden = true;
  frame.setAttribute("aria-hidden", "true");
  frame.src = link;
  document.body.append(frame);
}

/** このページを読み込んだときの場所。使ったら（起動を試したら）消す */
let arrivalHref: string | undefined;
let allowed = false;

/** 起動の始め（boot.ts）に1回だけ呼び、外から開いたリンクかを決めておく */
export function noteArrival(desktopApp: boolean): void {
  try {
    const path = location.pathname;
    allowed = shouldOpenInApp({
      target: readLinkTarget(localStorage),
      supported: hasDesktopApp(navigator),
      embedded: desktopApp || window.top !== window || new URLSearchParams(location.search).has("headless"),
      navigation: (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.type,
      referrer: document.referrer,
      origin: location.origin,
      path,
      lastPath: sessionStorage.getItem(lastPathKey),
    });
    sessionStorage.setItem(lastPathKey, path);
    addEventListener("pagehide", () => {
      try {
        sessionStorage.setItem(lastPathKey, location.pathname);
      } catch {
        // 残せなければ、読み込んだときの場所のまま
      }
    });
    arrivalHref = location.href;
  } catch {
    // 保存を止めているブラウザ。設定も「もう試したか」も分からないので、ブラウザで開く
    allowed = false;
  }
}

/**
 * 外から開いたノートを、アプリでも開いてみる。1回の読み込みで1度だけ。
 * 裏のタブ（まとめて開いた、先読み）では、見える状態になってから試す
 */
export function openArrivalInApp(repo?: { owner: string; repo: string } | null, indexPage?: string): void {
  if (!allowed || arrivalHref === undefined) return;
  // 読み込んだあとに別のノートへ移っていたら、開こうとしていたリンクではない
  const link = new URL(arrivalHref).pathname === location.pathname && appLink(arrivalHref, document.baseURI, repo, indexPage);
  allowed = false;
  if (!link) return;
  if (document.visibilityState === "visible") {
    tryLaunch(link);
    return;
  }
  const onVisible = () => {
    if (document.visibilityState !== "visible") return;
    document.removeEventListener("visibilitychange", onVisible);
    tryLaunch(link);
  };
  document.addEventListener("visibilitychange", onVisible);
}
