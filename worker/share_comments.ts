// 公開してよいか、コメントの印から判断する。
//
// 方針は「コメントの開きの印（%% か <!--）が、コードの中も含めて1つでもあるノートは、公開を断る」。コメントを外す処理は無い。
// 判断は、frontmatter を外したあとの元の文字列に対する単純な文字列の検索だけで、Markdown の解析結果（部品の分かれ方、自動リンク、
// コードの判定、文字参照）には頼らない。解析器の解釈に頼る方式は、検証のたびに、コメントの続きが出る形が見つかった（4回）。
//
// これで足りる理由。
//   - 隠れた中身があるのは、コメントが開いたときだけ。開きは、ノートに書かれた %% か <!-- という連続した文字で、木にする前の
//     元の文字列から、そのまま検索で見つかる。元の文字列に開きが無ければ、コメントは始まらないので、隠すつもりの中身も無い。
//   - 閉じの印（%% や -->）だけでは何も隠れない。閉じの --> だけのノート（矢印の ASCII アートなど）は断らない。
//   - 文字参照（&#37;&#37;、&lt;!--）や \ の打ち消しで書いた印は、元の文字列に連続した印が無いので、コメントとして始まらず、
//     検索にも掛からない。木になると文字の %% や <!-- になるが、公開ページでは文字として出る（< は &#x3C; に変わる）。
//     生の HTML は許可リストで落とすので、公開ページにコメントとして働く形は出ない。
//   - 位置や長さが変わる処理（BOM、改行の正規化、frontmatter）は、検索の前に済ませた文字列だけを見る。frontmatter の中の印は
//     公開ページに出ないので、見ない（frontmatter が閉じていなければ、本文の一部として見る）。
// 本文に普通に %% が出てくるノート（「50%%」）も断る。持ち主には、最初の印の行番号を示して知らせる。

/** 公開できない（コメントの印がある）。line は、そのノートの何行目か（frontmatter も数える。1から） */
export class ShareRefused extends Error {
  constructor(
    readonly reason: "comment",
    readonly line: number,
  ) {
    super("share refused: " + reason);
  }
}

/** コメントの開きの印のうち、いちばん前のものの位置。無ければ -1 */
function firstOpeningMark(source: string): number {
  const found = [source.indexOf("%%"), source.indexOf("<!--")].filter((n) => n >= 0);
  return found.length ? Math.min(...found) : -1;
}

/**
 * コメントの開きの印があれば ShareRefused を投げる。source は frontmatter を外したあとの文字列（改行は \n）。
 * lineOffset は、取り除いた frontmatter の行数（行番号をノートの先頭から数えるため）
 */
export function refuseComments(source: string, lineOffset: number): void {
  const at = firstOpeningMark(source);
  if (at < 0) return;
  throw new ShareRefused("comment", lineOffset + 1 + (source.slice(0, at).match(/\n/g)?.length ?? 0));
}
