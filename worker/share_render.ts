// 公開ページの本文を作る。ノートの Markdown を、許可したものだけの HTML にする（スクリプト・フォーム・生の HTML は通さない）。
// 流れは Markdown → mdast（GFM）→ 私たちの整形（ウィキリンク・コメント・画像・リンクの扱い）→ hast → hast-util-sanitize（許可リスト）。
// 画像は parseNote が参照を集め、取れたものだけ renderNote が /s/<ID>/a/<画像ID> に置き換える（worker/share_sync.ts）。
// 出さないもの: frontmatter、コメント（%%…%% と HTML コメント。木にしたあとで外す。pruneComments）、ほかのノートへのリンク先、ノートの埋め込み、外部画像、脚注、生の HTML

import type { Element, ElementContent, Root as HastRoot } from "hast";
import { toHtml } from "hast-util-to-html";
import { defaultSchema, sanitize, type Schema } from "hast-util-sanitize";
import type { Definition, Nodes, Parents, PhrasingContent, Root, RootContent, Text } from "mdast";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { fromMarkdown } from "mdast-util-from-markdown";
import { toHast } from "mdast-util-to-hast";
import { gfm } from "micromark-extension-gfm";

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

/**
 * コメント（%%…%%、<!-- … -->）を、木にしたあとで外す。
 * 文章を切り分けてから外すと、コメントの中のコードブロックなどで切れ目が合わなくなり、隠したはずの中身が出る。
 * そこで、ノート全体を Markdown の解析に任せ、できた木を文書の順に1回だけ歩く。歩きながら「本文」「コメントの中」の
 * 2つの状態を持ち、コードブロックやインラインコードの中の印は（解析がコードと見たものなので）印と数えない。
 * コメントの中にあるものは、コードブロック・リンク・画像・見出しなども含め、まるごと捨てる。
 * 閉じが無いコメントは、そこから後ろをすべて捨てる。コメントの開始と終了が別の入れ物にまたがる形は、またがった入れ物ごと捨てる。
 * 迷う形は、出さない側に倒す
 */
type CommentMode = "%%" | "-->" | null;

function pruneComments(tree: Root): void {
  let mode: CommentMode = null;
  /** 文字の中の印を読み、コメントの外の文字だけ返す */
  const visible = (value: string, rawHtml = false): string => {
    let out = "";
    let i = 0;
    while (i < value.length) {
      if (mode === null) {
        // 生の HTML（出さない）の中では、%% は印と数えない。<!-- だけ見る
        const percent = rawHtml ? -1 : value.indexOf("%%", i);
        const html = value.indexOf("<!--", i);
        const at = percent < 0 ? html : html < 0 ? percent : Math.min(percent, html);
        if (at < 0) {
          out += value.slice(i);
          break;
        }
        out += value.slice(i, at);
        mode = at === percent ? "%%" : "-->";
        i = at + (mode === "%%" ? 2 : 4);
      } else {
        const end = value.indexOf(mode, i);
        if (end < 0) break;
        i = end + mode.length;
        mode = null;
      }
    }
    return out;
  };
  const walk = (parent: Parents): void => {
    const kept: Nodes[] = [];
    for (const child of parent.children as Nodes[]) {
      const before = mode;
      if (child.type === "text") {
        const value = visible(child.value);
        if (value) kept.push({ ...child, value });
        continue;
      }
      if (!("children" in child)) {
        // 生の HTML は出さない。ただし中の <!-- と --> は読む（閉じの無い HTML コメントが、入れ物の終わりで切れても、そこから後ろを捨てるため）
        if (child.type === "html") visible(child.value, true);
        else if (mode === null) kept.push(child);
        continue;
      }
      const hadChildren = (child as Parents).children.length > 0;
      walk(child as Parents);
      // リンクは、行き先がコメントの中にあるかもしれないので、またがったら捨てる
      const straddles = (child.type === "link" || child.type === "linkReference") && (before !== null || mode !== before);
      if (straddles || (hadChildren && (child as Parents).children.length === 0)) continue;
      kept.push(child);
    }
    (parent.children as Nodes[]) = kept;
  };
  walk(tree);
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
 * 解析の前に、形の偏ったノートを断る。Markdown の解析は、入れ子や記号の並びによっては、大きさのわりに何十秒もかかり、
 * その間ほかの人の要求も待たされる。普通のノートに出てくる量より十分大きい上限を置き、超えたら ShareTooLarge("source")
 */
export const SHAPE = {
  /** 引用（>）の入れ子の深さ */
  quoteDepth: 12,
  /** 1行の先頭の空白（箇条書きの入れ子の深さ）。タブは4つと数える */
  indent: 80,
  /** 1つの段落（空行か、箇条書き・見出し・表の行の始まりで区切った塊）の中の、強調（* _ ~ =）・かっこ（[ ] ( ) !）・バッククォートの記号の数 */
  marks: 500,
  /**
   * コードブロック（フェンス）と HTML ブロックの中の塊の上限。どちらも解析が安いので、ゆるくする（数百行のコードが通る）。
   * ここで取り違えて、実際は段落の行にゆるい上限を使っても、時間が数倍で済むよう、上限は置く
   */
  lenientMarks: 10000,
};

const HTML_BLOCK_NAMES =
  "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";

/** HTML ブロックの始まりの行か（CommonMark の 1〜7）。終わりの印があるものは、その正規表現を返す。空行で終わるものは "blank" */
function htmlBlockStart(rest: string, afterBlank: boolean): RegExp | "blank" | null {
  if (!rest.startsWith("<")) return null;
  if (/^<(script|pre|style|textarea)(\s|>|$)/i.test(rest)) return /<\/(script|pre|style|textarea)>/i;
  if (rest.startsWith("<!--")) return /-->/;
  if (rest.startsWith("<?")) return /\?>/;
  if (rest.startsWith("<![CDATA[")) return /\]\]>/;
  if (/^<![A-Za-z]/.test(rest)) return />/;
  if (new RegExp("^</?(" + HTML_BLOCK_NAMES + ")(\\s|/?>|$)", "i").test(rest)) return "blank";
  // 7: 1つのタグだけの行。段落の途中からは始められない
  if (afterBlank && /^(<[A-Za-z][A-Za-z0-9-]*(\s[^>]*)?\/?>|<\/[A-Za-z][A-Za-z0-9-]*\s*>)\s*$/.test(rest)) return "blank";
  return null;
}

const HEADING = /^#{1,6}([ \t]|$)/;
const THEMATIC_BREAK = /^(?:\*[ \t]*){3,}$|^(?:-[ \t]*){3,}$|^(?:_[ \t]*){3,}$/;

export function checkShape(text: string): void {
  let marks = 0;
  let fence: { char: string; size: number; quoted: boolean } | null = null;
  /** 開いている HTML ブロックの終わり（空行で終わるときは "blank"）と、引用の中で開いたか */
  let html: { end: RegExp | "blank"; quoted: boolean } | null = null;
  let afterBlank = true;
  for (const line of text.split("\n")) {
    const head = /^[ \t>]*/.exec(line)![0];
    let width = 0;
    let depth = 0;
    let after = 0;
    for (const ch of head) {
      if (ch === ">") {
        depth++;
        after = 0;
      } else {
        width += ch === "\t" ? 4 : 1;
        after += ch === "\t" ? 4 : 1;
      }
    }
    const rest = line.slice(head.length);
    const quoted = depth > 0;
    const blank = rest.trim() === "";
    // 引用の中で開いたフェンス・HTML ブロックは、引用が終わると終わる。引用の外で開いた HTML ブロックは、引用の行が来ると終わる（フェンスは、閉じる行まで続く）
    if ((!quoted && fence?.quoted) || (!quoted && html?.quoted) || (quoted && html && !html.quoted)) {
      if (!quoted && fence?.quoted) fence = null;
      if (html && html.quoted !== quoted) html = null;
      marks = 0;
    }
    const fenceable = after <= (quoted ? 4 : 3);
    let lenient = false;
    if (fence) {
      lenient = true;
      const close = /^(`{3,}|~{3,})[ \t]*$/.exec(rest);
      if (fenceable && close && close[1]![0] === fence.char && close[1]!.length >= fence.size) {
        fence = null;
        marks = 0;
        // フェンスのあとは、新しい段落が始まる
        afterBlank = true;
        continue;
      }
    } else if (html) {
      lenient = true;
      if (html.end === "blank" ? blank : html.end.test(rest)) {
        html = null;
        marks = 0;
      }
    } else if (fenceable) {
      const open = /^(`{3,}|~{3,})/.exec(rest);
      // バッククォートのフェンスは、同じ行（情報の文字）にバッククォートがあるとフェンスにならない（インラインコードになる）
      if (open && !(open[1]![0] === "`" && rest.slice(open[0].length).includes("`"))) {
        fence = { char: open[1]![0]!, size: open[1]!.length, quoted };
        marks = 0;
        afterBlank = false;
        continue;
      }
      const start = htmlBlockStart(rest, afterBlank);
      if (start) {
        // 終わりが同じ行にあれば、その行だけで終わる
        const endsHere = start !== "blank" && start.test(rest.slice(1));
        if (!endsHere) html = { end: start, quoted };
        lenient = true;
        marks = 0;
      }
    }
    // 引用の深さは、HTML ブロックなどの取り違えがあっても守る。字下げは、コードや HTML の中では守るものが無い
    if (depth > SHAPE.quoteDepth || (!lenient && width > SHAPE.indent)) throw new ShareTooLarge("source");
    if (blank) {
      marks = 0;
      afterBlank = true;
      continue;
    }
    // 見出しと区切り線のあとは、新しい段落が始まる
    afterBlank = HEADING.test(rest) || THEMATIC_BREAK.test(rest);
    if (!lenient && /^([-*+]|\d{1,9}[.)])[ \t]|^#{1,6}[ \t]|^\|/.test(rest)) marks = 0;
    const limit = lenient ? SHAPE.lenientMarks : SHAPE.marks;
    for (let i = head.length; i < line.length; i++) {
      const ch = line.charCodeAt(i);
      // * _ ~ = [ ] ( ) ! `
      if (ch === 42 || ch === 95 || ch === 126 || ch === 61 || ch === 91 || ch === 93 || ch === 40 || ch === 41 || ch === 33 || ch === 96) {
        if (++marks > limit) throw new ShareTooLarge("source");
      }
    }
  }
}

/** frontmatter とコメントを外し、Markdown を木にする。画像の参照を集める。fallbackTitle は見出しが無いときの題名（ファイル名） */
export function parseNote(text: string, fallbackTitle: string): PreparedNote {
  const source = stripFrontmatter(text.replace(/\r\n?/g, "\n"));
  checkShape(source);
  const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  pruneComments(tree);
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

