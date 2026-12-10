// ノートを Web 版で開く URL。CLI（cli/src/main.rs の web_url、cli/src/linkable.rs）と同じ決まりで作る。
// リモートの MCP（worker/mcp_commands.ts）が、読む・探す・書くの返事に添える。
// 「リンクにできる名前」の決まりは Rust と2か所にあるので、例のファイル cli/src/linkable_cases.txt を両方のテストが読む。
// 片方を変えたら、もう片方と例も変える。

/** 基準の URL の既定（本番）。Env の WEB_URL で上書きできる */
export const DEFAULT_WEB_URL = "https://rootlore.app";

/** アプリ自身が /v/ の下で使う場所。大文字小文字は区別しない（ASCII だけ） */
const RESERVED = ["api", "_base_fs", "_headers"];

const asciiLower = (text: string) => text.replace(/[A-Z]/g, (c) => c.toLowerCase());

function reserved(name: string): boolean {
  const [first = "", second, third] = name.split("/");
  const head = asciiLower(first);
  return RESERVED.includes(head) || (head === "library" && second !== undefined && asciiLower(second) === "std" && third !== undefined);
}

/** path（リポジトリの中の場所。例: 2_Areas/会社/メモ.md）を、URL で開けるか */
export function linkable(path: string): boolean {
  if (!path.endsWith(".md")) return false;
  const name = path.slice(0, -3);
  const dot = name.lastIndexOf(".");
  const looksLikeFile = dot >= 0 && /^[A-Za-z0-9]+$/.test(name.slice(dot + 1));
  return (
    new TextEncoder().encode(path).length <= 1024 &&
    !reserved(name) &&
    !name.startsWith("^") &&
    !/[\p{Cc}@#$|<>\\]/u.test(name) &&
    !name.includes("[[") &&
    !name.includes("]]") &&
    name.split("/").every((part) => part !== "" && !part.startsWith(".")) &&
    !looksLikeFile
  );
}

/** 区切りごとに % で包む（Rust の path_segment と同じ。チャットや端末で、日本語や空白のリンクが途中で切れないように） */
function encodePath(path: string): string {
  return path
    .split("/")
    .map((part) => encodeURIComponent(part).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase()))
    .join("/");
}

/**
 * ノートを開く Web の URL。リンクにできない名前には null を返す（付けない）。
 * まだあるノートにだけ使う: このコマンドには消す・名前を変える操作が無く、書いたあと・読んだあと・探して見つかったノートだけに付く
 */
export function noteWebUrl(base: string | undefined, path: string): string | null {
  if (!linkable(path)) return null;
  const origin = (base?.trim() || DEFAULT_WEB_URL).replace(/\/+$/, "");
  return `${origin}/v/${encodePath(path.slice(0, -3))}`;
}
