// ノート本文の `インラインコード` と裸の URL を、どこへのリンクとして扱うかを決める。
// 編集画面（codemirror/vault_web_note_links.ts）と HTML レンダラー（表・埋め込み）が
// 同じ判定を使う。ノートは AI が書くことが多いので、偽陽性を出さない側に倒す。
import { type Path, parseToRef } from "@silverbulletmd/silverbullet/lib/ref";
import type { PathIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import { isSafeUrl } from "./sanitize_html.ts";

const webUrlPattern = /^https?:\/\/[^\s`<>"]+$/i;

/**
 * Returns the URL when `text` is exactly one http(s) URL, else null.
 * Any other scheme (javascript:, data:, file:, …) or extra words never link.
 */
export function webUrlTarget(text: string): string | null {
  if (!webUrlPattern.test(text) || !isSafeUrl(text)) {
    return null;
  }
  try {
    const url = new URL(text);
    if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.host) {
      return null;
    }
  } catch {
    return null;
  }
  return text;
}

/**
 * Returns the path of the space file that `text` names exactly, else null.
 *
 * `2_Areas/sample/note.md` and `2_Areas/sample/note` both name
 * `2_Areas/sample/note.md`. A name without a folder must carry its `.md`, so a
 * word like `index` in code does not turn into a link. Only exact matches
 * against the known file list count: paths outside the space (`/Users/…`,
 * `C:\…`) and files that do not exist stay plain code.
 */
export function vaultPathTarget(text: string, files: PathIndex): Path | null {
  if (
    text === "" ||
    text.startsWith("/") ||
    /[\\\n]/.test(text) ||
    text.includes("://")
  ) {
    return null;
  }
  const candidates = text.toLowerCase().endsWith(".md")
    ? [text]
    : text.includes("/")
      ? [`${text}.md`, text]
      : [];
  for (const candidate of candidates) {
    if (!files.has(candidate)) {
      continue;
    }
    // Navigation goes through a ref; skip names a ref cannot carry
    // (`#`, `@`, `|`, …) instead of opening the wrong place.
    const ref = parseToRef(candidate);
    if (ref?.path === candidate && !ref.details && !ref.meta) {
      return candidate as Path;
    }
  }
  return null;
}

export type InlineCodeLinkTarget =
  | { kind: "url"; url: string }
  | { kind: "path"; path: Path };

/** The anchor attribute that carries a note link's path, in the editor and in rendered HTML. */
export const notePathAttribute = "data-note-path";

/**
 * Reads a note link's path back from its anchor. Note HTML can set any
 * data attribute, so only a path that still names a known file is followed.
 */
export function followablePath(
  value: string | null | undefined,
  files: PathIndex,
): Path | null {
  return value && vaultPathTarget(value, files) === value
    ? (value as Path)
    : null;
}

/** Decides where the text inside an inline code span links to, if anywhere. */
export function inlineCodeLinkTarget(
  code: string,
  files: PathIndex | undefined,
): InlineCodeLinkTarget | null {
  const text = code.trim();
  const url = webUrlTarget(text);
  if (url) {
    return { kind: "url", url };
  }
  const path = files ? vaultPathTarget(text, files) : null;
  return path ? { kind: "path", path } : null;
}
