// vault-web: エラーの報告（Sentry）。画面で起きた例外を、Worker の api/errors を通して送る。
// - 送り先（DSN）は Worker が持つ。ここの DSN は形だけのもので、Worker が本物に差し替える（worker/errors.ts）
// - ノートの中身を送らないための削りも Worker がかける。ここでは、操作の記録（breadcrumbs）と
//   セッションの記録を最初から取らない
// - 設定の「エラーの報告」で止められる（localStorage の rootlore-error-reports = off。この端末だけ）
// boot.ts の最初に読み込む（起動中に止まったときも拾うため）。

import {
  type BrowserClient,
  type BrowserOptions,
  captureException,
  getClient,
  init,
} from "@sentry/browser";
import { notFoundError, offlineError } from "@silverbulletmd/silverbullet/constants";
import { version as publicVersion } from "../version.json";
import { setRefreshFailureReporter } from "./vault_web_fetch.ts";

const settingKey = "rootlore-error-reports";
/** 1回の読み込みで送る数の上限。同じ例外が続いても、無料枠を使い切らない */
const MAX_EVENTS_PER_PAGE = 10;
/** デスクトップ版の同梱の画面（desktop/src-tauri/src/local.rs の PORT） */
const DESKTOP_PORT = "37420";

function storage(): Storage | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

export function readErrorReportsSetting(
  store: Pick<Storage, "getItem"> | undefined,
): boolean {
  return store?.getItem(settingKey) !== "off";
}

export function surfaceOf(location: Pick<Location, "hostname" | "port">): "desktop" | "web" {
  return (location.hostname === "127.0.0.1" || location.hostname === "localhost") &&
      location.port === DESKTOP_PORT
    ? "desktop"
    : "web";
}

function environmentOf(location: Pick<Location, "hostname" | "port">): string {
  if (surfaceOf(location) === "desktop") return "production";
  return location.hostname === "rootlore.app" ? "production" : "development";
}

/** init に渡す設定。送り先は baseURI からの相対（Web は /v/api/errors、デスクトップも同じ） */
export function errorReportOptions(
  location: Pick<Location, "hostname" | "port">,
  baseURI: string,
): BrowserOptions {
  let sent = 0;
  return {
    dsn: "https://rootlore@errors.rootlore.invalid/0",
    tunnel: new URL("api/errors", baseURI).href,
    release: `rootlore@${publicVersion}`,
    environment: environmentOf(location),
    initialScope: { tags: { surface: surfaceOf(location) } },
    // 利用者・Cookie・ヘッダー・通信の中身・URL の query を集めない（Worker でも削る）
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      // 関数の中の変数（ノートの本文が入りうる）と、ソースの前後の行を取らない
      stackFrameVariables: false,
      frameContextLines: 0,
    },
    maxBreadcrumbs: 0,
    integrations: (defaults) =>
      defaults.filter((i) => i.name !== "Breadcrumbs" && i.name !== "BrowserSession"),
    beforeSend: (event) => (++sent > MAX_EVENTS_PER_PAGE ? null : event),
  };
}

let active = false;

export function startErrorReports(): void {
  if (!globalThis.document || active) return;
  active = true;
  // 報告の仕組みが動かなくても、アプリは止めない
  try {
    init(errorReportOptions(location, document.baseURI));
    // トークンの更新が口に届かないと、同期が黙って止まる（vault_web_fetch.ts）。画面からだけ送る
    setRefreshFailureReporter(reportException);
  } catch (e) {
    active = false;
    console.warn("Could not start error reports", e);
  }
}

/** アプリが自分で受け止めた例外を送る（未捕捉の例外は SDK が拾う）。止めているときは何もしない */
export function reportException(e: unknown): void {
  if (!active) return;
  try {
    captureException(e);
  } catch {
    // 報告の失敗でアプリを止めない
  }
}

/**
 * 記録だけして、通知は出さない（client.reportError は、例外の文をそのまま画面の通知に出す）。
 * 何が起きて次に何をすればよいかを、画面が自分で出しているときに使う
 */
export function recordError(e: unknown, context: string): void {
  console.error(`Error during ${context}:`, e);
  reportException(e);
}

let unconfirmedReported = false;

/**
 * ノートがあるかを確かめられなかったことを記録する。端末に通信が無いときと、同じ読み込みの2回目からは送らない。
 * 通信や GitHub の失敗でないもの（読み取りの不具合など）は、切り分けられるよう元の例外を送る
 */
export function reportUnconfirmedNote(cause: Error): void {
  if (unconfirmedReported || globalThis.navigator?.onLine === false) return;
  unconfirmedReported = true;
  const expected = [offlineError.message, notFoundError.message, "Request timed out"];
  if (!expected.some((message) => cause.message.startsWith(message))) return reportException(cause);
  const error = new Error("Could not check whether a note exists");
  error.name = "NoteUnconfirmed";
  reportException(error);
}

export function errorReportsEnabled(): boolean {
  return readErrorReportsSetting(storage());
}

export function saveErrorReportsSetting(on: boolean): void {
  try {
    if (on) storage()?.removeItem(settingKey);
    else storage()?.setItem(settingKey, "off");
  } catch {
    // 保存できないブラウザでは、この読み込みの間だけ切り替える
  }
  tellDesktop(on);
  if (on) {
    startErrorReports();
  } else if (active) {
    active = false;
    void (getClient() as BrowserClient | undefined)?.close();
  }
}

/**
 * デスクトップ版の本体（Rust）にも、報告するかを伝える。本体が受け止めた失敗も、この設定に従って送る
 * （desktop/src-tauri/src/error_report.rs）。本体は知らされるまで送らずに待つ。ブラウザ版では何もしない
 */
export function tellDesktop(on = errorReportsEnabled()): void {
  const invoke = (globalThis as any).__TAURI_INTERNALS__?.invoke;
  if (typeof invoke !== "function") return;
  try {
    void Promise.resolve(invoke("set_error_reports", { enabled: on })).catch(() => {});
  } catch {
    // 伝えられなくても、アプリは止めない（本体は送らずに待つだけ）
  }
}

if (errorReportsEnabled()) startErrorReports();
