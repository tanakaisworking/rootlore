// vault-web: SVG の添付（Obsidian の同期で入る .svg）。SVG はスクリプトを含められるので、同じオリジンの文書としては開かない。
// - 画面では <img> でだけ出す（media.ts）。<img> の中の SVG は、スクリプトを動かさず、外のものも読まない
// - ファイルそのものを開かれたとき（Service Worker の応答、service_worker/byte_range.ts）は、ダウンロード扱い（attachment）にし、
//   さらに CSP の sandbox を付けて、開いてもスクリプトが動かないようにする
// <object>・<iframe>・<embed> や、本文に SVG のマークアップを差し込む形では出さない。

export function isSvgContentType(contentType: string | undefined): boolean {
  return (contentType ?? "").split(";")[0].trim().toLowerCase() === "image/svg+xml";
}

/** SVG のファイルの応答に付ける CSP。文書として開かれても、スクリプト・フォーム・外の読み込みを止める */
export const svgResponseCsp = "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'";
