// 起動中の印と、起動が進まないときの案内。index.html に直接書き込む（build.mjs）。
// 画面の JavaScript（client.js）が届かないときにも出せるよう、ほかのファイルを読まずに動く形にする。
// 画面（Preact）が描かれると #sb-root ごと消える（client/editor_ui.tsx の render）ので、
// 案内が出ている間は、編集中のノートは無い。再読み込みは押したときだけ行い、自動では行わない。

/** これだけたっても画面が描かれなければ、案内を出す。client/boot.ts が受け持ちを待つ上限（15秒）より長くする */
export const SLOW_MS = 30_000;

/** index.html の中で動く。外の変数は使えない（文字列にして埋め込むため） */
export function bootScreen(slowMs) {
  let setting;
  try {
    setting = localStorage.getItem("vw-language");
  } catch {}
  // 言語の決め方は画面と同じ（client/vault_web_i18n.ts）
  const ja = setting === "ja" || (setting !== "en" && (navigator.language || "").toLowerCase().startsWith("ja"));
  const box = document.querySelector(".vw-boot");
  const text = box.querySelector(".vw-boot-text");
  if (ja) text.textContent = "読み込んでいます…";
  const show = (message) => {
    if (!box.isConnected) return;
    text.textContent = message;
    if (box.querySelector("button")) return;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = ja ? "再読み込み" : "Reload";
    button.addEventListener("click", () => location.reload());
    box.append(button);
  };
  const failed = () => {
    clearTimeout(timer);
    box.querySelector(".vw-boot-spinner")?.remove();
    // デスクトップ版の画面は手元のサーバーから読むので、通信が無くても開く。通信のせいにしない
    const offline = navigator.onLine === false && !["127.0.0.1", "localhost"].includes(location.hostname);
    show(offline
      ? ja ? "読み込めませんでした。インターネットにつないで、再読み込みしてください。" : "Couldn't load Rootlore. Connect to the internet, then reload."
      : ja ? "読み込めませんでした。もう一度お試しください。" : "Couldn't load Rootlore. Please try again.");
  };
  const timer = setTimeout(() => {
    if (!box.isConnected) return;
    // client.js がこのあとに届いたとき、30秒過ぎたと分かるようにする（client/vault_web_boot.ts の reportSlowBoot）
    box.dataset.slow = "";
    show(ja
      ? "時間がかかっています。進まないときは、再読み込みしてください。"
      : "This is taking longer than usual. If nothing changes, reload.");
    dispatchEvent(new Event("vw-boot-slow"));
  }, slowMs);
  // client/boot.ts が、起動を続けられないときに知らせる
  addEventListener("vw-boot-failed", failed);
  // 起動に要る自分のファイル（.client/ の下）が届かなかったとき（要素の error は上に伝わらないので capture で受ける）。
  // Cloudflare が足す計測のスクリプト（CSP が止める）や、ブラウザの拡張機能のものは、失敗しても起動に関係ない
  const style = document.querySelector('link[href=".client/main.css"]');
  addEventListener("error", ({ target }) => {
    if (target === style || (target instanceof HTMLScriptElement && target.src.startsWith(document.baseURI + ".client/"))) failed();
  }, true);
  // ブラウザは、前にあるスタイルを待ってからこのスクリプトを動かすので、スタイルの失敗の知らせはふつうもう過ぎている。
  // 読み終わっていれば（sheet がある）、中身を直接見る。404 なら空、通信が切れたときは読もうとすると例外になる
  if (style?.sheet) {
    let styled = false;
    try {
      styled = style.sheet.cssRules.length > 0;
    } catch {}
    if (!styled) failed();
  }
}

export const bootScreenHtml = [
  '<div class="vw-boot" role="status"><span class="vw-boot-spinner" aria-hidden="true"></span><span class="vw-boot-text">Loading…</span></div>',
  "<style>",
  // すぐ開くときにちらつかないよう、0.4秒たってから出す
  ".vw-boot{position:fixed;inset:0;display:flex;flex-wrap:wrap;align-items:center;align-content:center;justify-content:center;gap:10px;padding:24px;text-align:center;text-wrap:balance;",
  'font:14px -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif;color:var(--subtle-color);opacity:0;animation:vw-boot-in .2s .4s forwards}',
  ".vw-boot-spinner{width:16px;height:16px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:vw-boot-spin .8s linear infinite}",
  // .vw-home-connect（styles/_vault_web_theme.scss）と同じ見た目。CSS が届かないときのために、値も置く
  ".vw-boot button{border:0;cursor:pointer;font:inherit;font-size:var(--vw-button-font-size,14px);font-weight:var(--vw-button-font-weight,600);line-height:1.4;padding:var(--vw-button-padding-y,9px) var(--vw-button-padding-x,16px);",
  "border-radius:var(--vw-button-radius,8px);background:var(--ui-accent-color,#7f6df2);color:var(--ui-accent-contrast-color,#fff)}",
  "@keyframes vw-boot-spin{to{transform:rotate(360deg)}}@keyframes vw-boot-in{to{opacity:1}}",
  "@media (prefers-reduced-motion:reduce){.vw-boot-spinner{animation:none}}",
  "</style>",
  "<script>(" + bootScreen + ")(" + SLOW_MS + ")</script>",
].join("");
