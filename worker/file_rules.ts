// どのファイルを書いてよいか、どれだけの大きさまでかの決まり。Worker ではここが唯一の置き場所。
// 保存（commit.ts）・移動（move.ts）・削除（delete.ts）・MCP（notes.ts）は、ここの関数を組み合わせて使う。
// デスクトップの直接書き込み（desktop/src-tauri/src/direct_write.rs）も同じ区分にそろえ、
// 両方が docs/file_rules_cases.txt の例で一致を確かめる（.obsidian/ はデスクトップでは常に不可）。

export const MB = 1_048_576;
/** ノート・.canvas・.obsidian/ の設定（テキスト）の上限。3方向マージの対象を大きくしない */
export const MAX_TEXT_BYTES = MB;
/** 添付（画像・PDF）と .obsidian/plugins/<id>/main.js の上限 */
export const MAX_BINARY_BYTES = 10 * MB;
/** 1回の保存で送れる合計（base64 を戻したあとの大きさ） */
export const MAX_TOTAL_BYTES = 10 * MB;
/**
 * 保存の要求本文（JSON）の上限。10MB を base64 にすると約 13.4MB、そこにパスと JSON の枠が乗る。
 * Content-Length がこれを超えたら、本文を読む前に 413 で断る
 */
export const MAX_REQUEST_BYTES = 14 * MB;

export type FileKind = "text" | "binary";
export type FileRule = { kind: FileKind; maxBytes: number };
export type RuleOptions = {
  /** CLI の同期だけが付ける。true のときだけ .obsidian/ の許可リストを使う（MCP と画面は付けない） */
  obsidianConfig?: boolean;
};

const TEXT: FileRule = { kind: "text", maxBytes: MAX_TEXT_BYTES };
const LARGE_TEXT: FileRule = { kind: "text", maxBytes: MAX_BINARY_BYTES };
const BINARY: FileRule = { kind: "binary", maxBytes: MAX_BINARY_BYTES };

/** 添付の拡張子（大文字・小文字を区別しない。カメラの .JPG も通す） */
const BINARY_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "svg", "bmp", "pdf"]);

/** スキルの id（Agent Skills の name と同じ形。小文字・数字・ハイフン） */
const SKILL_ID = "[a-z0-9]+(?:-[a-z0-9]+)*";

/** 空・長すぎ・使えない文字（\ : 制御文字）を含まない */
function isSafePath(path: string): boolean {
  return path.length > 0 && path.length <= 1024 && !/[\\:\u0000-\u001f\u007f]/.test(path);
}

/** どの段も空でなく、. で始まらない（隠しフォルダ・..・. を含まない） */
function hasPlainSegments(path: string): boolean {
  return path.split("/").every((segment) => segment.length > 0 && !segment.startsWith("."));
}

/**
 * OS やエディタが置く一時ファイル・管理用のフォルダ。どの段にあっても受け付けない。
 * . で始まるもの（.DS_Store、.trash/、.git/ など）は隠しフォルダとしても断るが、意図を残すためここにも書く
 */
export function isExcludedName(path: string): boolean {
  return path.split("/").some((segment) =>
    segment === ".DS_Store" || segment === "Thumbs.db" || segment === "desktop.ini" ||
    segment === ".trash" || segment === ".git" || segment === ".rootlore-sync" ||
    segment.startsWith("~$") || segment.startsWith(".#") ||
    segment.endsWith(".tmp") || segment.endsWith(".swp") || segment.includes(".vw-tmp-"));
}

/**
 * スキルの本体。`.claude/skills/<id>/SKILL.md` だけ、隠しフォルダの例外として書ける。
 * エージェントがリポジトリで作業したときに、そのまま読む場所
 */
export function isSkillPath(path: string): boolean {
  return new RegExp(`^\\.claude/skills/${SKILL_ID}/SKILL\\.md$`).test(path);
}

/** スキルの写し。Codex は .agents/skills を読むので、そこに symlink を1本だけ置く */
export function isSkillLinkPath(path: string): boolean {
  return new RegExp(`^\\.agents/skills/${SKILL_ID}$`).test(path);
}

/** symlink の指す先。同じ id の .claude/skills/<id> だけを許す（ほかの場所は指せない） */
export function isSkillLinkTarget(path: string, target: string): boolean {
  return target === `../../.claude/skills/${path.split("/").pop()}`;
}

/**
 * ノートとして書いてよいパスか。Markdown（.md）と Obsidian の Bases（.base）だけで、隠しフォルダと同梱の標準ライブラリは除く。
 * MCP（notes.ts）はこれだけを使う（添付や .obsidian/ には書けない）。
 * 前からある決まりなので、除外名は当てない（古い要求の結果を変えない）
 */
export function isWritablePath(path: string): boolean {
  if (!isSafePath(path)) return false;
  if (!(path.endsWith(".md") || path.endsWith(".base")) || path.startsWith("Library/Std/")) return false;
  return isSkillPath(path) || hasPlainSegments(path);
}

/** 食い違いの写し（CLI が作る「ノート名.conflicted-20261104-153000.md」）か。保存と一緒に消してよいのはこれだけ */
export function isConflictCopy(path: string): boolean {
  return isWritablePath(path) && /\.conflicted-[0-9-]+\.md$/.test(path);
}

/**
 * .obsidian/ の中で同期してよい設定（CLI の同期が obsidianConfig を付けたときだけ）。
 * workspace*.json（開いているタブなど、端末ごとの状態）とキャッシュは、許可リストに無いので常に入らない
 */
function obsidianRule(path: string): FileRule | null {
  if (!path.startsWith(".obsidian/") || !isSafePath(path) || isExcludedName(path)) return null;
  const parts = path.slice(".obsidian/".length).split("/");
  if (!parts.every((part) => part.length > 0 && !part.startsWith("."))) return null;
  const [first, second, third] = parts as [string, string?, string?];
  if (parts.length === 1) return first.endsWith(".json") && !first.startsWith("workspace") ? TEXT : null;
  if (parts.length === 2) return first === "snippets" && second!.endsWith(".css") ? TEXT : null;
  if (parts.length !== 3) return null;
  if (first === "themes") return third === "manifest.json" || third === "theme.css" ? TEXT : null;
  if (first === "plugins") {
    if (third === "main.js") return LARGE_TEXT;
    return third === "manifest.json" || third === "styles.css" || third === "data.json" ? TEXT : null;
  }
  return null;
}

/**
 * パスの種類と大きさの上限。書けないパスは null。
 * - ノート（.md・.base、スキルの SKILL.md）: テキスト 1MB
 * - .canvas: テキスト 1MB
 * - 添付（png・jpg・jpeg・gif・webp・avif・svg・bmp・pdf）: バイナリ 10MB
 * - .obsidian/ の許可リスト（obsidianConfig のときだけ）: テキスト 1MB、plugins/<id>/main.js は 10MB
 */
export function classify(path: string, { obsidianConfig = false }: RuleOptions = {}): FileRule | null {
  if (isWritablePath(path)) return TEXT;
  if (obsidianConfig && path.startsWith(".obsidian/")) return obsidianRule(path);
  if (!isSafePath(path) || !hasPlainSegments(path) || path.startsWith("Library/Std/") || isExcludedName(path)) return null;
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  const extension = name.slice(dot + 1);
  if (extension === "canvas") return TEXT;
  return BINARY_EXTENSIONS.has(extension.toLowerCase()) ? BINARY : null;
}

/**
 * 移動・削除してよいパスか（ファイルとフォルダ）。隠しフォルダと同梱の標準ライブラリ以外なら、種類を問わない（前からの決まり）。
 * obsidianConfig のときだけ、.obsidian/ の許可リストにあるファイルも足す（フォルダごとの移動はできない）
 */
export function isEditablePath(path: string, { obsidianConfig = false }: RuleOptions = {}): boolean {
  if (isSafePath(path) && !path.startsWith("Library/Std/") && hasPlainSegments(path)) return true;
  return obsidianConfig && obsidianRule(path) !== null;
}

/** 要求の obsidianConfig 欄。無ければ false、真偽値でなければ null（形が違う） */
export function parseObsidianConfig(value: unknown): boolean | null {
  if (value === undefined) return false;
  return typeof value === "boolean" ? value : null;
}

/**
 * 要求本文を、上限までだけ読む。Content-Length が上限を超えていれば読まずに too-large。
 * 書いていない（または偽っている）ときも、読みながら上限を超えた時点で止める
 */
export async function readLimitedText(request: Request, maxBytes: number): Promise<string | "too-large"> {
  const declared = Number(request.headers.get("Content-Length") ?? "NaN");
  if (Number.isFinite(declared) && declared > maxBytes) return "too-large";
  if (!request.body) return "";
  const reader = request.body.getReader();
  // 読みながら文字にする（受け取ったバイト列と連結した写しを、同時に持たない）
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > maxBytes) {
      await reader.cancel().catch(() => {});
      return "too-large";
    }
    parts.push(decoder.decode(value, { stream: true }));
  }
  parts.push(decoder.decode());
  return parts.join("");
}
