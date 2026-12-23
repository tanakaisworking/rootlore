// 公開してよいか、コメントの印から判断する。
//
// 方針は「確実に外せる形だけ外し、残りは公開を断る」。コメントの範囲を推測しない。
//   1. 解析した木の、文字の部品（text）と HTML の部品（html）の中で、開き（%% か <!--）と閉じ（%% か -->）が
//      同じ部品の中に揃っているコメントだけを外す。HTML の部品は、そもそも公開ページに出さない。
//   2. そのあと、コード（コードブロックとインラインコード）の中以外のどこかに %%・<!--・--> の印が1つでも残っていたら、
//      公開を断る（ShareRefused）。見るのは木のすべての文字列（文字、HTML、画像の説明、リンクや定義の行き先と題名、脚注の名前、
//      知らない種類の部品の文字列も）。
//
// これで足りる理由。コメントは、開きの印から閉じの印までの範囲のことだ。
//   - 範囲が1つの部品の中に収まるなら、1. で外れる（HTML の部品なら、部品ごと出ない）。
//   - 範囲が2つ以上の部品にまたがるなら、開きの印は、閉じに届かないまま、どこかの部品に残る。コードの中の印は印と数えないので、
//     開きの印が見つかる場所は、コード以外の部品の文字列のどこかになる。残った印は 2. で必ず見つかり、公開は断られる。
//     中身が出ることは無い。
//   - 印が文字の部品でなく、画像の説明やリンクの行き先・題名・定義・脚注に入っていても、それらの文字列も 2. で調べる。
//     1. の対象は文字と HTML の部品だけなので、それ以外の文字列に印があれば、閉じが揃っていても断る。
//   - 外したあとで部品が増えたり変わったりする処理（[[…]] や ==…== の置き換え、リンクの整形）は、この判断のあとで動く。
//     それらは、すでに印を含まない文字列を切り分けるだけで、印を足さない。
//   - 文字参照（&#37;&#37; など）と \ での打ち消しは、木になった時点で印の文字（%%）に戻る。ノートに書かれた印ではないのに、
//     数えると、組み合わせ（開き・閉じ）がずれて、本物のコメントの中身が出ることがある。そこで、文字の部品について、
//     木の上の印の並びと、ノートの元の文字の印の並びを比べ、違えば断る。元の文字は、部品の位置から切り出す。
//   - 外したことで、前後の文字が新しい印をつくる形（"<!" + 外した部分 + "--"）は、外したあとの文字列を調べるので断られる。
// コードの中の印は、コメントの印と数えない（コードは文字どおりに出る）。「50%%」のように普通の本文に %% があるノートも、
// 閉じが無ければ断られる。ノートの持ち主には、行番号を示して知らせる。

import type { Nodes, Parents, Root } from "mdast";

/** 公開できない（コメントの範囲を判断できない）。line は、そのノートの何行目か（frontmatter も数える。1から） */
export class ShareRefused extends Error {
  constructor(
    readonly reason: "comment",
    readonly line: number,
  ) {
    super("share refused: " + reason);
  }
}

const OPEN = [
  ["%%", "%%"],
  ["<!--", "-->"],
] as const;

/** 開きと閉じが揃っているコメントを外した文字列と、外した文字列の位置から元の位置を引く表 */
function strip(value: string): { text: string; origin: (index: number) => number } {
  const parts: { from: number; start: number }[] = [];
  let text = "";
  let i = 0;
  // 開きの印の次の位置。i を過ぎたときだけ探し直す（毎回探すと、片方の印が無い長い文字で、文字数の2乗の走査になる）。-1 はもう無い
  const next = OPEN.map(([open]) => value.indexOf(open));
  while (i < value.length) {
    let at = -1;
    let close = "";
    let width = 0;
    OPEN.forEach(([open, end], k) => {
      if (next[k]! >= 0 && next[k]! < i) next[k] = value.indexOf(open, i);
      const found = next[k]!;
      if (found >= 0 && (at < 0 || found < at)) {
        at = found;
        close = end;
        width = open.length;
      }
    });
    const end = at < 0 ? -1 : value.indexOf(close, at + width);
    if (end < 0) {
      // 閉じが無い印は、外さずに残す（あとの 2. で見つかる）
      parts.push({ from: text.length, start: i });
      text += value.slice(i);
      break;
    }
    parts.push({ from: text.length, start: i });
    text += value.slice(i, at);
    i = end + close.length;
  }
  return {
    text,
    origin: (index) => {
      let part = parts[0] ?? { from: 0, start: 0 };
      for (const p of parts) if (p.from <= index) part = p;
      return part.start + (index - part.from);
    },
  };
}

/** 文字列の中の、最初のコメントの印の位置。無ければ -1 */
function findMark(text: string): number {
  const found = ["%%", "<!--", "-->"].map((mark) => text.indexOf(mark)).filter((n) => n >= 0);
  return found.length ? Math.min(...found) : -1;
}

/** 文字列の中の印を、出てくる順に並べたもの（比べるための形） */
function marksIn(text: string): string {
  const found: string[] = [];
  for (let i = 0; i < text.length; ) {
    const mark = ["%%", "<!--", "-->"].find((m) => text.startsWith(m, i));
    if (mark) {
      found.push(mark);
      i += mark.length;
    } else i++;
  }
  return found.join(" ");
}

/** コードの文字は、文字どおりに出る（印と数えない） */
const LITERAL = new Set(["code", "inlineCode"]);

/**
 * コメントを外し、残った印があれば ShareRefused を投げる。木を書き換える（外したあとの文字と、中身の無くなった部品を除く）。
 * lineOffset は、解析の前に取り除いた frontmatter の行数
 */
export function pruneComments(tree: Root, source: string, lineOffset: number): void {
  const lineOf = (node: Nodes, value: string, index: number) =>
    lineOffset + (node.position?.start.line ?? 1) + (value.slice(0, Math.max(index, 0)).match(/\n/g)?.length ?? 0);

  /** 文字列を調べる。外せるコメントを外した文字列を返し、印が残れば断る */
  const clean = (node: Nodes, value: string): string => {
    const { text, origin } = strip(value);
    const mark = findMark(text);
    if (mark >= 0) throw new ShareRefused("comment", lineOf(node, value, origin(mark)));
    return text;
  };

  /** 文字の部品と HTML の部品のほかの、部品の持つ文字列（行き先、題名、説明、名前、知らない種類の部品のものも）をすべて調べる */
  const checkProperties = (node: Nodes): void => {
    for (const [key, value] of Object.entries(node)) {
      if (key === "type" || key === "position" || key === "children") continue;
      if (key === "value" && LITERAL.has(node.type)) continue;
      if (typeof value === "string") {
        if (key === "value" && node.type === "html") clean(node, value);
        else if (findMark(value) >= 0) throw new ShareRefused("comment", lineOf(node, value, findMark(value)));
      } else if (value !== null && value !== undefined && typeof value === "object") {
        const json = JSON.stringify(value);
        if (findMark(json) >= 0) throw new ShareRefused("comment", lineOf(node, "", 0));
      }
    }
  };

  const walk = (parent: Parents): void => {
    const kept: Nodes[] = [];
    for (const child of parent.children as Nodes[]) {
      if (child.type === "text") {
        // 木の上の印が、元の文字の印と同じか（文字参照や \ の打ち消しが、ノートに無い印をつくっていないか）
        const start = child.position?.start.offset;
        const end = child.position?.end.offset;
        const raw = start === undefined || end === undefined ? undefined : source.slice(start, end);
        if (raw === undefined ? findMark(child.value) >= 0 : marksIn(raw) !== marksIn(child.value)) throw new ShareRefused("comment", lineOf(child, child.value, Math.max(findMark(child.value), 0)));
        const value = clean(child, child.value);
        if (value) kept.push({ ...child, value });
        continue;
      }
      checkProperties(child);
      if (!("children" in child)) {
        kept.push(child);
        continue;
      }
      const hadChildren = (child as Parents).children.length > 0;
      walk(child as Parents);
      // 中身がコメントだけだった部品（空の段落など）は残さない
      if (hadChildren && (child as Parents).children.length === 0) continue;
      kept.push(child);
    }
    (parent.children as Nodes[]) = kept;
  };
  checkProperties(tree);
  walk(tree);
}
