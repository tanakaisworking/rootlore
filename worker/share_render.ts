// 公開ページの本文を作る。ノートの Markdown を、許可したものだけの HTML にする（スクリプト・フォーム・生の HTML は通さない）。
// 流れは Markdown → mdast（GFM）→ 私たちの整形（ウィキリンク・コメント・画像・リンクの扱い）→ hast → hast-util-sanitize（許可リスト）。
// 画像は parseNote が参照を集め、取れたものだけ renderNote が /s/<ID>/a/<画像ID> に置き換える（worker/share_sync.ts）。
// 出さないもの: frontmatter、コメント（%%…%% と HTML コメントの開きの印が1つでもあるノートは、公開を断る。worker/share_comments.ts）、ほかのノートへのリンク先、ノートの埋め込み、外部画像、脚注、生の HTML

import type { Element, ElementContent, Root as HastRoot } from "hast";
import { toHtml } from "hast-util-to-html";
import { defaultSchema, sanitize, type Schema } from "hast-util-sanitize";
import type { Definition, Nodes, Parents, PhrasingContent, Root, RootContent, Text } from "mdast";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toHast } from "mdast-util-to-hast";
import { gfmFootnote } from "micromark-extension-gfm-footnote";
import { gfmStrikethrough } from "micromark-extension-gfm-strikethrough";
import { gfmTable } from "micromark-extension-gfm-table";
import { gfmTaskListItem } from "micromark-extension-gfm-task-list-item";
import { combineExtensions } from "micromark-util-combine-extensions";
import { refuseComments, ShareRefused } from "./share_comments";

export { ShareRefused };

/** 画像として出せる種類（SVG と PDF は出さない） */
export const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
};

/** 整形後の HTML の大きさの上限（バイト） */
export const MAX_HTML_BYTES = 1024 * 1024;

/** 公開できる大きさを超えた。what は html（整形後の本文）か source（元のノート） */
export class ShareTooLarge extends Error {
  constructor(readonly what: "html" | "source") {
    super("share too large: " + what);
  }
}

export type PreparedNote = {
  tree: Root;
  title: string;
  /** 本文が参照する画像（出てきた順、重複なし）。ノートからの相対か、リポジトリの根からのパス */
  imageRefs: string[];
};

export function imageExtension(target: string): string | null {
  const ext = /\.([A-Za-z0-9]+)$/.exec(target)?.[1]?.toLowerCase();
  return ext && Object.hasOwn(IMAGE_TYPES, ext) ? ext : null;
}

/** frontmatter（先頭の --- で囲んだ部分）を外す。閉じが無いときは何も外さない（本文として出る） */
export function stripFrontmatter(text: string): string {
  const match = /^\uFEFF?---[ \t]*\n[\s\S]*?\n(?:---|\.\.\.)[ \t]*(?:\n|$)/.exec(text);
  return match ? text.slice(match[0].length) : text;
}

function lastSegment(target: string): string {
  const name = target.split("#")[0]!.split("/").pop() ?? "";
  return name.replace(/\.md$/i, "");
}

function textOf(node: Nodes): string {
  if ("value" in node && typeof node.value === "string") return node.value;
  if ("children" in node) return (node.children as Nodes[]).map(textOf).join("");
  return "";
}

/**
 * 画像の参照を、ノートの場所からの相対で解く。返すのは、リポジトリの根からのパスの候補（近い順）。
 * 外のサイトの画像、.. で根の外へ出るもの、隠しフォルダ、画像でない種類は候補にしない
 */
export function imageCandidates(notePath: string, ref: string): string[] {
  let target = ref.trim();
  if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("//")) return [];
  try {
    target = decodeURIComponent(target.split(/[?#]/)[0]!);
  } catch {
    return [];
  }
  if (target.includes("\\") || target.includes("\0")) return [];
  const resolve = (base: string[], rel: string): string | null => {
    const parts = [...base];
    for (const segment of rel.split("/")) {
      if (segment === "" || segment === ".") continue;
      if (segment === "..") {
        if (parts.length === 0) return null;
        parts.pop();
      } else {
        parts.push(segment);
      }
    }
    return parts.length > 0 ? parts.join("/") : null;
  };
  const folder = notePath.split("/").slice(0, -1);
  // /a.png はリポジトリの根から。それ以外はノートのあるフォルダから、なければ根から
  const found = target.startsWith("/") ? [resolve([], target)] : [resolve(folder, target), resolve([], target)];
  const out: string[] = [];
  for (const path of found) {
    if (path && !path.split("/").some((s) => s.startsWith(".")) && imageExtension(path) && !out.includes(path)) out.push(path);
  }
  return out;
}

const EXTERNAL_LINK = /^(?:https?:\/\/|mailto:)/i;

/**
 * 本文の中の ![[…]]、[[…]]、==…== を、ノードに直す。コードの中は text ではないので届かない。
 * 中の長さに上限を置く（上限が無いと、開きだけが並ぶ入力で、探す時間が2乗に増える）。
 * リンクとして読まれなかった [表示](行き先) は、行き先を出さず、表示だけにする
 */
function rewriteText(node: Text): PhrasingContent[] {
  const pattern = /!\[\[([^\]\n]{0,300})\]\]|\[\[([^\]\n]{0,300})\]\]|==(?=\S)([^\n=]{0,300}?[^\s=])==|\[([^\]\n]{0,300})\]\(([^)\n]{0,500})\)/g;
  const out: PhrasingContent[] = [];
  const value = node.value;
  let last = 0;
  for (const match of value.matchAll(pattern)) {
    if (match.index! > last) out.push({ type: "text", value: value.slice(last, match.index) });
    last = match.index! + match[0].length;
    if (match[1] !== undefined) {
      // ノートや PDF の埋め込みは出さない。画像だけ
      const target = match[1].split("|")[0]!.trim();
      if (imageExtension(target.split("#")[0]!)) out.push({ type: "image", url: target.split("#")[0]!, alt: "" });
    } else if (match[2] !== undefined) {
      const [target = "", alias] = match[2].split("|");
      const shown = alias?.trim() || lastSegment(target.trim());
      if (shown) out.push({ type: "text", value: shown });
    } else if (match[3] !== undefined) {
      out.push({ type: "emphasis", children: [{ type: "text", value: match[3] }], data: { hName: "mark" } });
    } else if (match[4] !== undefined) {
      if (match[4]) out.push({ type: "text", value: match[4] });
    }
  }
  if (last === 0) return [node];
  if (last < value.length) out.push({ type: "text", value: value.slice(last) });
  return out;
}

/** text の中で、閉じ（]]）がこの文字の中に無く、改行も挟まない [[ の位置（直前の ! を含む）。無ければ -1 */
function openWikilink(value: string): number {
  const at = value.lastIndexOf("[[");
  if (at < 0 || value.indexOf("]]", at + 2) >= 0 || value.indexOf("\n", at) >= 0) return -1;
  return at > 0 && value[at - 1] === "!" ? at - 1 : at;
}

/**
 * [[…]] の途中に強調などの記号が入ると、木では別々の枝に分かれる。
 * 開きだけがある文字から、閉じのある文字までを、間の枝ごと捨てる（行き先の名前を出さないため）。閉じが見つからなければそのまま
 */
function dropSplitWikilinks(children: Nodes[]): Nodes[] {
  const out: Nodes[] = [];
  for (let i = 0; i < children.length; i++) {
    const node = children[i]!;
    const open = node.type === "text" ? openWikilink(node.value) : -1;
    if (node.type !== "text" || open < 0) {
      out.push(node);
      continue;
    }
    let end = -1;
    for (let j = i + 1; j < children.length && j <= i + 64; j++) {
      const next = children[j]!;
      if (next.type === "break") break;
      if (next.type !== "text") continue;
      const close = next.value.indexOf("]]");
      const newline = next.value.indexOf("\n");
      if (close >= 0 && (newline < 0 || close < newline)) {
        end = j;
        break;
      }
      if (newline >= 0) break;
    }
    if (end < 0) {
      out.push(node);
      continue;
    }
    const last = children[end] as Text;
    const before = node.value.slice(0, open);
    if (before) out.push({ ...node, value: before });
    const after = last.value.slice(last.value.indexOf("]]") + 2);
    if (after) out.push({ ...last, value: after });
    i = end;
  }
  return out;
}

/** > [!note] 見出し の1行目を、太字の見出しにする */
function rewriteCallout(quote: Parents): void {
  const first = quote.children[0];
  if (!first || first.type !== "paragraph") return;
  const head = first.children[0];
  if (!head || head.type !== "text") return;
  const match = /^\[!([A-Za-z-]+)\][+-]?[ \t]*([^\n]*)(?:\n|$)/.exec(head.value);
  if (!match) return;
  const title = match[2]!.trim() || match[1]!.charAt(0).toUpperCase() + match[1]!.slice(1).toLowerCase();
  const rest = head.value.slice(match[0].length);
  first.children.splice(0, 1, { type: "strong", children: [{ type: "text", value: title }] }, ...(rest ? [{ type: "text" as const, value: "\n" + rest }] : []));
}

function collectDefinitions(parent: Parents, into: Map<string, string>): void {
  for (const child of parent.children as Nodes[]) {
    if (child.type === "definition") {
      const key = (child as Definition).identifier.toLowerCase();
      if (!into.has(key)) into.set(key, (child as Definition).url);
    } else if ("children" in child) collectDefinitions(child as Parents, into);
  }
}

/** このサイトの中の画像の参照（外のサイトの URL でなく、画像の種類）なら集める。どこにあるかは、あとでノートの場所から解く */
function collectImage(url: string, into: Set<string>): void {
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith("//") && imageExtension(url.split(/[?#]/)[0]!)) into.add(url);
}

/** 木を私たちの形に整える。画像の参照は imageRefs に集める */
function tidy(parent: Parents, definitions: Map<string, string>, imageRefs: Set<string>): void {
  const next: Nodes[] = [];
  for (const child of dropSplitWikilinks(parent.children as Nodes[])) {
    switch (child.type) {
      // 生の HTML、定義、脚注は出さない（定義は参照のところで使う）
      case "html":
      case "yaml":
      case "definition":
      case "footnoteDefinition":
      case "footnoteReference":
        continue;
      case "text":
        for (const part of rewriteText(child)) {
          if (part.type === "image") collectImage(part.url, imageRefs);
          next.push(part);
        }
        continue;
      case "linkReference": {
        const url = definitions.get(child.identifier.toLowerCase());
        tidy(child, definitions, imageRefs);
        if (url && EXTERNAL_LINK.test(url.trim())) next.push({ type: "link", url: url.trim(), title: null, children: child.children });
        else next.push(...child.children);
        continue;
      }
      case "imageReference": {
        const url = definitions.get(child.identifier.toLowerCase());
        if (url) {
          collectImage(url, imageRefs);
          next.push({ type: "image", url, alt: child.alt ?? "" });
        }
        else if (child.alt) next.push({ type: "text", value: child.alt });
        continue;
      }
      case "link":
        tidy(child, definitions, imageRefs);
        // 外のサイトへのリンクだけ残す。ほかのノートや見出しへのリンクは、文字だけにする（行き先の名前を出さない）
        if (EXTERNAL_LINK.test(child.url.trim())) next.push({ ...child, url: child.url.trim(), title: null });
        else next.push(...child.children);
        continue;
      case "image":
        collectImage(child.url, imageRefs);
        next.push(child);
        continue;
      default:
        if ("children" in child) tidy(child as Parents, definitions, imageRefs);
        if (child.type === "blockquote") rewriteCallout(child);
        next.push(child);
    }
  }
  (parent.children as Nodes[]) = next;
}

/**
 * 解析の前に、形の偏ったノートを断る。Markdown の解析は、記号の並びや入れ子、行の数によっては、大きさのわりに何十秒もかかり、
 * その間ほかの人の要求も待たされる。ここでは Markdown の構造（コード・引用・箇条書き・表・HTML ブロック・見出し）を読まず、
 * 行の見た目だけで数える。構造を読んで数え方を変えると、読み違えた形がすり抜けた。コードの中かどうかも問わない。
 *   - 半角空白とタブだけの行で区切った塊ごとに、解析が遅くなる記号（強調・かっこ・バッククォート・<）の数を数える（chunkMarks）。
 *     塊の途中で数を戻すのは、その空白だけの行だけ。
 *   - 塊ごとの記号の数の2乗を、ノート全体で足す（work）。強調の記号を並べた形は、記号の数の2乗に近い時間がかかる。
 *     小さい塊がたくさんあっても時間が積み上がらないようにするため。
 *   - 空でない行の数（lines）。引用・見出し（下線つき）・箇条書きを並べた形は、行の数の2乗に近い時間がかかる。
 *   - 記号、表の区切り（|）、入れ物の印の合計（nodes）。1つ1つが解析結果の1つの部品になり、数に比例して時間がかかる。
 *   - 1行の先頭に並ぶ入れ物の印（>、箇条書き、番号。混在も）の数と、字下げの幅（containers、indent）。
 * 超えたら ShareTooLarge("source")。値の決め方と測った時間は docs/share-links.md
 */
export const SHAPE = {
  /** 1行の先頭に並ぶ入れ物の印の数 */
  containers: 16,
  /** 1行の先頭の字下げの幅（タブは4）。入れ物の印のあいだの空白も数える */
  indent: 120,
  /** 1つの塊の中の、記号の数 */
  chunkMarks: 5000,
  /** 塊ごとの記号の数の2乗の合計 */
  work: 25_000_000,
  /**
   * 塊ごとの、「"<"、"]"、バックスラッシュの直後のバッククォートの数」× 塊の文字数を、ノート全体で足した値。閉じない "<?" や "<!A" は、
   * "<" の1つごとに塊の終わりまで読み進む。バックスラッシュの直後のバッククォート（"\`"）は、字句の上では長さ1の開きだが、コードの終わりを探す側は
   * バックスラッシュを読み飛ばさず長さ2の並びと見るので、閉じが見つからず、1つごとに塊の終わりまで読み進む。"]" は、"![" のあとに "]]" を含む行が
   * 続く形で、積に比例して遅くなった（99 KB で3秒）。どれもこの積に比例して遅くなる。実際の Markdown の最大は約270万
   */
  ltWork: 10_000_000,
  /** 空でない行の数 */
  lines: 2500,
  /** 記号、表の区切り、入れ物の印の合計 */
  nodes: 15000,
};

/** 解析が遅くなる記号。* _ ~ = [ ] ( ) ! バッククォート < & バックスラッシュ（& は文字参照、バックスラッシュは打ち消しで、どちらも解析器が先読みして、空の並びの形で遅くなった） */
const SLOW_MARKS = new Set([42, 95, 126, 61, 91, 93, 40, 41, 33, 96, 60, 38, 92]);
const PIPE = 124;

export function checkShape(text: string): void {
  let marks = 0;
  let work = 0;
  let lines = 0;
  let nodes = 0;
  let lt = 0;
  let chars = 0;
  let ltWork = 0;
  const closeChunk = () => {
    work += marks * marks;
    ltWork += lt * chars;
    marks = 0;
    if (work > SHAPE.work || ltWork > SHAPE.ltWork) throw new ShareTooLarge("source");
    lt = 0;
    chars = 0;
  };
  for (const line of text.split("\n")) {
    // 先頭の入れ物の印と字下げ
    let i = 0;
    let containers = 0;
    let indent = 0;
    for (;;) {
      while (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9) indent += line.charCodeAt(i++) === 9 ? 4 : 1;
      const ch = line[i];
      const next = line.charCodeAt(i + 1);
      const spaced = next === 32 || next === 9;
      if (ch === ">") i += 1;
      else if ((ch === "-" || ch === "*" || ch === "+") && spaced) i += 1;
      else if (ch === "[" && line[i + 1] === "^") {
        // 脚注の定義（[^名前]:）も入れ物。解析器は、そのあとも入れ子として読む
        let j = i + 2;
        // 名前の中の \] は打ち消し（解析器の labelEscape と同じ）。読み飛ばす
        while (j < line.length && line[j] !== "]" && line[j] !== " " && line[j] !== "\t") j += line[j] === "\\" ? 2 : 1;
        if (line[j] !== "]" || line[j + 1] !== ":") break;
        i = j + 2;
      }
      else if (ch !== undefined && ch >= "0" && ch <= "9") {
        let j = i;
        while (j < line.length && j - i < 10 && line[j]! >= "0" && line[j]! <= "9") j++;
        const after = line.charCodeAt(j + 1);
        if (!((line[j] === "." || line[j] === ")") && (after === 32 || after === 9))) break;
        i = j + 1;
      } else break;
      containers++;
    }
    if (containers > SHAPE.containers || indent > SHAPE.indent) throw new ShareTooLarge("source");
    if (i >= line.length && containers === 0) {
      // 半角空白とタブだけの行。ここで塊が変わる
      closeChunk();
      continue;
    }
    chars += line.length + 1;
    if (++lines > SHAPE.lines) throw new ShareTooLarge("source");
    // 入れ物の印も、解析結果の部品になる
    if ((nodes += containers) > SHAPE.nodes) throw new ShareTooLarge("source");
    for (; i < line.length; i++) {
      const code = line.charCodeAt(i);
      if (SLOW_MARKS.has(code)) {
        if (code === 60 || code === 93 || (code === 96 && line.charCodeAt(i - 1) === 92)) lt++;
        if (++marks > SHAPE.chunkMarks || ++nodes > SHAPE.nodes) throw new ShareTooLarge("source");
      } else if (code === PIPE && ++nodes > SHAPE.nodes) throw new ShareTooLarge("source");
    }
  }
  closeChunk();
}

/**
 * GFM の自動リンク（URL やメールアドレスを書いただけでリンクにする）を、2つに分ける。
 *   - micromark の字句解析（micromark-extension-gfm の一部）は使わない。閉じない [ や ![ のあとで、語の頭ごとに、それまでの部品を
 *     全部さかのぼって調べるので、語の数の2乗に近い時間がかかる（250 KB のノートで20秒以上）。
 *   - 木にしたあとの文字を正規表現でリンクに置き換える処理（mdast-util-gfm の側）は、木にしたあとで動かす（linkifyBareUrls）。
 *     ほかのノートへのリンク（[[…]]）の名前にメールアドレスや URL が入っていても、名前が出ない形に整えたあとで置き換える
 */
const GFM_SYNTAX = combineExtensions([gfmFootnote(), gfmStrikethrough(), gfmTable(), gfmTaskListItem()]);
// 自動リンクの置き換え（transforms を持つ拡張）を、並び順に頼らず選ぶ
const GFM_FROM_MARKDOWN = gfmFromMarkdown();
const AUTOLINK_LITERAL = GFM_FROM_MARKDOWN.find((extension) => extension.transforms?.length);
if (!AUTOLINK_LITERAL) throw new Error("mdast-util-gfm: autolink literal transform not found");
const AUTOLINK_TRANSFORMS = AUTOLINK_LITERAL.transforms ?? [];
/** Markdown を木にする設定 */
const PARSE_OPTIONS = {
  extensions: [GFM_SYNTAX],
  mdastExtensions: GFM_FROM_MARKDOWN.map((extension) => (extension === AUTOLINK_LITERAL ? { ...extension, transforms: [] } : extension)),
};

/** 書いただけの URL・メールアドレスをリンクにする */
function linkifyBareUrls(tree: Root): Root {
  let result = tree;
  for (const transform of AUTOLINK_TRANSFORMS) result = transform(result) || result;
  return result;
}

/** frontmatter とコメントを外し、Markdown を木にする。画像の参照を集める。fallbackTitle は見出しが無いときの題名（ファイル名） */
export function parseNote(text: string, fallbackTitle: string): PreparedNote {
  const normalized = text.replace(/\r\n?/g, "\n");
  const source = stripFrontmatter(normalized);
  // コメントの印があれば、解析の前に断る（取り除いた frontmatter の行数は、行番号をノートの先頭から数えるため）
  refuseComments(source, (normalized.match(/\n/g)?.length ?? 0) - (source.match(/\n/g)?.length ?? 0));
  checkShape(source);
  const tree = linkifyBareUrls(fromMarkdown(source, PARSE_OPTIONS));
  const definitions = new Map<string, string>();
  collectDefinitions(tree, definitions);
  const imageRefs = new Set<string>();
  tidy(tree, definitions, imageRefs);
  const heading = (tree.children as RootContent[]).find((n) => n.type === "heading" && n.depth === 1);
  const title = (heading ? textOf(heading).trim() : "") || fallbackTitle;
  return { tree, title: title.slice(0, 200), imageRefs: [...imageRefs] };
}

const TAGS = [
  "h1", "h2", "h3", "h4", "h5", "h6", "p", "br", "hr", "blockquote", "ul", "ol", "li", "strong", "em", "del", "mark",
  "code", "pre", "a", "img", "table", "thead", "tbody", "tr", "th", "td", "input", "sup", "sub",
];

const schema: Schema = {
  ...defaultSchema,
  tagNames: TAGS,
  // id は付けない（見出しの id でページ内を指さない）
  clobber: [],
  attributes: {
    a: ["href"],
    img: ["src", "alt"],
    code: [["className", /^language-[\w-]+$/]],
    th: ["align"],
    td: ["align"],
    ol: ["start"],
    input: [["type", "checkbox"], "checked", "disabled"],
  },
  protocols: { href: ["http", "https", "mailto"], src: [] },
  // 許可しない要素は、中身ごと捨てる（外すだけだと、script の中の文字が本文に出る）
  strip: ["script", "style", "iframe", "object", "embed", "form", "button", "textarea", "select", "noscript", "template", "title", "svg", "math", "head"],
};

/** 許可した HTML だけにしたあとの仕上げ。リンクの rel、画像の読み込み、表のはみ出し */
function finish(tree: HastRoot): HastRoot {
  const visit = (parent: Element | HastRoot) => {
    const children = parent.children as ElementContent[];
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      if (child.type !== "element") continue;
      visit(child);
      if (child.tagName === "a") {
        child.properties = { href: child.properties?.href, rel: ["noopener", "noreferrer", "nofollow", "ugc"] };
      } else if (child.tagName === "img") {
        child.properties = { src: child.properties?.src, alt: child.properties?.alt ?? "", loading: "lazy", decoding: "async" };
      } else if (child.tagName === "table") {
        children[i] = { type: "element", tagName: "div", properties: { className: ["table"] }, children: [child] };
      }
    }
  };
  visit(tree);
  return tree;
}

/**
 * 本文の HTML を作る。images は、画像の参照（imageRefs の要素）から画像 ID への対応で、取れた画像だけが入っている。
 * ない画像は、代わりの文字（alt）にする。assetBase は "/s/<ID>/a/"
 */
export function renderNote(prepared: PreparedNote, images: ReadonlyMap<string, string>, assetBase: string): string {
  const tree = structuredClone(prepared.tree);
  const replace = (parent: Parents) => {
    const next: Nodes[] = [];
    for (const child of parent.children as Nodes[]) {
      if (child.type === "image") {
        const id = images.get(child.url);
        if (id) next.push({ ...child, url: assetBase + id, title: null });
        else if (child.alt) next.push({ type: "text", value: child.alt });
        continue;
      }
      if ("children" in child) replace(child as Parents);
      next.push(child);
    }
    (parent.children as Nodes[]) = next;
  };
  replace(tree);
  const clean = sanitize(toHast(tree, { allowDangerousHtml: false }), schema) as HastRoot;
  // 画像の src は、私たちが付けた /s/<ID>/a/ の下だけ通す。リンクは外のサイトだけ（sanitize は相対パスを通すので、ここで確かめる）
  const check = (parent: Element | HastRoot) => {
    const children = parent.children as ElementContent[];
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      if (child.type !== "element") continue;
      check(child);
      if (child.tagName === "img") {
        const src = child.properties?.src;
        if (typeof src !== "string" || !src.startsWith(assetBase) || !/^[A-Za-z0-9_-]+$/.test(src.slice(assetBase.length))) {
          children.splice(i, 1);
        }
      } else if (child.tagName === "a") {
        const href = child.properties?.href;
        if (typeof href !== "string" || !EXTERNAL_LINK.test(href)) children.splice(i, 1, ...child.children);
      }
    }
  };
  check(clean);
  const html = toHtml(finish(clean), { allowDangerousHtml: false });
  if (new TextEncoder().encode(html).length > MAX_HTML_BYTES) throw new ShareTooLarge("html");
  return html;
}

