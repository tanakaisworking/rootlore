import { describe, expect, test } from "vitest";
import { checkShape, imageCandidates, parseNote, renderNote, ShareTooLarge, stripFrontmatter } from "./share_render";

const BASE = "/s/abc/a/";
const render = (text: string, images: Record<string, string> = {}) =>
  renderNote(parseNote(text, "fallback"), new Map(Object.entries(images)), BASE);

describe("frontmatter とコメント", () => {
  test("frontmatter は出さない。閉じが無ければ本文として残る", () => {
    expect(render("---\ntitle: Secret\ntags: [a]\n---\n# Hello")).not.toContain("Secret");
    expect(stripFrontmatter("---\nno close\nbody")).toContain("no close");
  });

  test("コメントは外し、コードの中は残す", () => {
    const html = render("before %%secret1%% after\n\n<!-- secret2 -->\n\n`%%keep%%`\n\n```\n%%fenced%%\n```");
    expect(html).not.toContain("secret1");
    expect(html).not.toContain("secret2");
    expect(html).toContain("%%keep%%");
    expect(html).toContain("%%fenced%%");
  });

  test("閉じの無いコメントは、そこから後ろを出さない", () => {
    expect(render("public\n\n%% private\n\nmore private")).not.toMatch(/private/);
    expect(render("public <!-- private")).not.toContain("private");
    expect(render("# T\n\nvisible\n\n%% never closed\n\nhidden")).not.toContain("hidden");
  });
});

describe("許可したものだけを通す", () => {
  test("script・iframe・form・meta refresh・style は効かない", () => {
    const html = render(
      [
        "<script>alert(1)</script>",
        '<iframe src="https://evil.example"></iframe>',
        '<form action="https://evil.example"><input name="x"><button>go</button></form>',
        '<meta http-equiv="refresh" content="0;url=https://evil.example">',
        "<style>body{display:none}</style>",
        '<img src=x onerror="alert(1)">',
        '<a href="javascript:alert(1)" onclick="x()">click</a>',
        "text",
      ].join("\n\n"),
    );
    expect(html).not.toMatch(/<script|<iframe|<form|<meta|<style|<button|onerror|onclick|javascript:/i);
    expect(html).toContain("text");
  });

  test("Markdown のリンクの javascript: / data: は外し、文字だけ残す", () => {
    const html = render("[a](javascript:alert(1)) [b](data:text/html,x) [c](https://example.com/p?q=1)");
    expect(html).not.toMatch(/javascript:|data:/);
    expect(html).toContain('href="https://example.com/p?q=1"');
    expect(html).toContain('rel="noopener noreferrer nofollow ugc"');
    expect(html).not.toContain("target=");
  });

  test("ほかのノート・見出しへのリンクは文字だけにする", () => {
    const html = render("[secret note](Private/Salary.md) [[Private/Plan|the plan]] [[Plain Name]] [top](#top)");
    expect(html).not.toMatch(/<a /);
    expect(html).not.toContain("Salary");
    expect(html).not.toContain("Private/Plan");
    expect(html).toContain("the plan");
    expect(html).toContain("Plain Name");
  });

  test("ノートの埋め込みは出さない", () => {
    const html = render("![[Other Note]] ![[Other Note#Heading]] tail");
    expect(html).not.toContain("Other Note");
    expect(html).toContain("tail");
  });

  test("外部画像は読み込まず、代わりの文字にする", () => {
    const html = render("![logo](https://tracker.example/p.png) ![](//tracker.example/p.png)");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("tracker.example");
    expect(html).toContain("logo");
  });

  test("参照形式のリンクと画像", () => {
    const html = render("[x][r] ![pic][i]\n\n[r]: https://example.com/\n[i]: img/a.png");
    expect(html).toContain('href="https://example.com/"');
    const prepared = parseNote("![pic][i]\n\n[i]: img/a.png", "f");
    expect(prepared.imageRefs).toEqual(["img/a.png"]);
  });

  test("脚注は出さず、タグはそのまま文字にする", () => {
    const html = render("text[^1] #tag\n\n[^1]: footnote secret");
    expect(html).not.toContain("footnote secret");
    expect(html).toContain("#tag");
    expect(html).not.toMatch(/<a /);
  });

  test("表・タスク・コード・取り消し線・ハイライト・コールアウト", () => {
    const html = render(
      "| a | b |\n|---|:-:|\n| 1 | 2 |\n\n- [x] done\n- [ ] todo\n\n```ts\nconst x = '<b>';\n```\n\n~~gone~~ ==marked==\n\n> [!warning] Careful\n> body",
    );
    expect(html).toContain('<div class="table"><table>');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain("disabled");
    expect(html).toContain('class="language-ts"');
    expect(html).toContain("&#x3C;b>");
    expect(html).toContain("<del>gone</del>");
    expect(html).toContain("<mark>marked</mark>");
    expect(html).toContain("<strong>Careful</strong>");
    expect(html).not.toContain("[!warning]");
  });

  test("タイトルは最初の見出し、無ければ代わりの名前", () => {
    expect(parseNote("# My *Title*\n\nbody", "file").title).toBe("My Title");
    expect(parseNote("body only", "file").title).toBe("file");
  });
});

describe("画像", () => {
  const text = "![pic](img/a.png) ![[b.webp|300]] ![[Note.md]] ![x](img/a.png) ![svg](v.svg) ![up](../../x.png)";

  test("参照は画像の種類だけ集め、重複を省く", () => {
    expect(parseNote(text, "f").imageRefs).toEqual(["img/a.png", "b.webp", "../../x.png"]);
  });

  test("置き換えた画像だけ出し、ほかは alt の文字になる。src は /s/<ID>/a/ の下だけ", () => {
    const html = render(text, { "img/a.png": "A1" });
    expect(html.match(/<img /g)?.length).toBe(2);
    expect(html).toContain('src="/s/abc/a/A1"');
    expect(html).not.toContain("img/a.png");
    expect(html).not.toContain("b.webp");
  });

  test("候補は、ノートのあるフォルダ、リポジトリの根の順。根の外・隠しフォルダ・外のサイトは無い", () => {
    expect(imageCandidates("Docs/Note.md", "pics/a.png")).toEqual(["Docs/pics/a.png", "pics/a.png"]);
    expect(imageCandidates("Docs/Note.md", "/a.png")).toEqual(["a.png"]);
    expect(imageCandidates("Docs/Note.md", "../a.png")).toEqual(["a.png"]);
    expect(imageCandidates("Note.md", "../a.png")).toEqual([]);
    expect(imageCandidates("Note.md", ".git/a.png")).toEqual([]);
    expect(imageCandidates("Note.md", "https://x.example/a.png")).toEqual([]);
    expect(imageCandidates("Note.md", "a.svg")).toEqual([]);
    expect(imageCandidates("Note.md", "my%20pic.png")).toEqual(["my pic.png"]);
  });
});

describe("ほかのノートの名前が出ない書き方", () => {
  test("[[…]] の途中に強調の記号が入っても、フォルダ名が出ない", () => {
    for (const note of ["[[SECRETFOLDER/*x*/Note]]", "![[SECRETFOLDER/*x*/Note]]", "[[SECRETFOLDER/_x_/Note|shown]]", "a [[SECRETFOLDER/**x**/Note]] b"]) {
      const html = render("before " + note + " after");
      expect(html).not.toContain("SECRETFOLDER");
      expect(html).toContain("before");
      expect(html).toContain("after");
    }
  });

  test("閉じが無い [[ は、そのまま文字として残る", () => {
    expect(render("a [[open only and *x* more")).toContain("[[open only");
  });

  test("空白の入った .md へのリンクは、リンクとして読まれなくても、行き先を出さない", () => {
    const html = render("[表示](SECRET note.md) and [x](SECRET2/a b.md)");
    expect(html).not.toContain("SECRET");
    expect(html).toContain("表示");
  });
});

describe("解析の前の上限", () => {
  test("引用の入れ子が深すぎるノートは断る", () => {
    expect(() => parseNote(">".repeat(200) + " a", "t")).toThrow(ShareTooLarge);
    expect(() => parseNote("> ".repeat(8) + "a", "t")).not.toThrow();
  });

  test("箇条書きの入れ子が深すぎるノートは断る", () => {
    expect(() => parseNote(" ".repeat(200) + "- a", "t")).toThrow(ShareTooLarge);
  });

  test("1つの段落に強調やかっこの記号が並びすぎるノートは断る。段落や箇条書きを分ければ通る", () => {
    expect(() => parseNote("*a_ ".repeat(2000), "t")).toThrow(ShareTooLarge);
    expect(() => parseNote("![[".repeat(2000), "t")).toThrow(ShareTooLarge);
    expect(() => parseNote("*a_ ".repeat(100) + "\n\n" + "*a_ ".repeat(100), "t")).not.toThrow();
    expect(() => parseNote(Array.from({ length: 3000 }, () => "- **a** [b](c)").join("\n"), "t")).not.toThrow();
    expect(() => checkShape("# Title\n\nplain text only")).not.toThrow();
  });

  const line = "if (a[i] == (b)) { f(x_y, [1, 2]); }";
  const lines = (n: number, prefix = "") => Array.from({ length: n }, () => prefix + line).join("\n");

  test("コードブロックの中は、ゆるい上限で数える（数百行のコードは通る）", () => {
    expect(() => parseNote("# T\n\n```js\n" + lines(300) + "\n```\n\nafter", "t")).not.toThrow();
    expect(() => parseNote("~~~\n" + lines(300) + "\n~~~", "t")).not.toThrow();
    // 引用の中のフェンスも同じ。抜けたあとの段落に、コードの記号を持ち越さない
    expect(() => parseNote("> ```js\n" + lines(300, "> ") + "\n> ```\n\nafter *x*", "t")).not.toThrow();
    expect(() => parseNote("> ```js\n" + lines(39, "> ") + "\nparagraph *with* **marks** [a](b)", "t")).not.toThrow();
    // 段落の中なら断る
    expect(() => parseNote(lines(300), "t")).toThrow(ShareTooLarge);
    // コードの中でも、極端に多ければ断る
    expect(() => parseNote("```\n" + lines(1000), "t")).toThrow(ShareTooLarge);
  });

  test("コードブロックの中の字下げは、上限に入れない。引用記号の並びは入れる", () => {
    expect(() => parseNote("```xml\n" + " ".repeat(120) + "<a/>\n```", "t")).not.toThrow();
    expect(() => parseNote("```\n" + ">".repeat(40) + " x\n```", "t")).toThrow(ShareTooLarge);
  });

  test("情報の文字にバッククォートがある行は、フェンスではない（インラインコードの段落になる）", () => {
    expect(() => parseNote("``` js `x`\n" + lines(300), "t")).toThrow(ShareTooLarge);
    expect(() => parseNote("```code fence```\n" + lines(300), "t")).toThrow(ShareTooLarge);
    // ~ のフェンスは、情報にバッククォートがあってもフェンス
    expect(() => parseNote("~~~ `x`\n" + lines(100) + "\n~~~", "t")).not.toThrow();
  });

  test("HTML ブロックの中のフェンスらしい行は、フェンスの始まりではない", () => {
    // HTML ブロック（空行まで）の中のフェンスらしい行のあとが、実際は段落
    expect(() => parseNote("<div>\n```\n</div>\n\n" + lines(300), "t")).toThrow(ShareTooLarge);
    // HTML コメントは、空行をはさんでも --> まで続く。そのあとが段落
    expect(() => parseNote("<!--\n\n```\n-->\n" + lines(300), "t")).toThrow(ShareTooLarge);
    expect(() => parseNote("<pre>\n\n```\n</pre>\n" + lines(300), "t")).toThrow(ShareTooLarge);
    // 段落の途中の <x> は HTML ブロックではない
    expect(() => parseNote("text\n<x>\n" + lines(300), "t")).toThrow(ShareTooLarge);
    // HTML ブロックの中の長い行は、ゆるい上限で通る
    expect(() => parseNote("<div>\n" + lines(300) + "\n</div>", "t")).not.toThrow();
  });

  test("引用の中で開いた HTML ブロックは、引用が終わると終わる（そのあとの段落は普通に数える）", () => {
    const paragraph = Array.from({ length: 300 }, () => "text *with* **marks** [a](b) _x_").join("\n");
    for (const open of ["> <!--", "> <?", "> <script>", "> <div>"]) {
      expect(() => parseNote(open + "\n" + paragraph, "t")).toThrow(ShareTooLarge);
    }
    // 引用の外で開いた HTML ブロックも、引用の行が来ると終わる
    expect(() => parseNote("<!--\n> x\n" + paragraph, "t")).toThrow(ShareTooLarge);
  });

  test("見出しやフェンスのあとの1行だけのタグは、HTML ブロックとして読む（段落ではない）", () => {
    const paragraph = Array.from({ length: 300 }, () => "text *with* **marks** [a](b) _x_").join("\n");
    expect(() => parseNote("# T\n<br>\n" + paragraph, "t")).not.toThrow();
    expect(() => parseNote("```\nx\n```\n<my-el>\n" + paragraph, "t")).not.toThrow();
    // 段落の途中の1行だけのタグは、HTML ブロックではない
    expect(() => parseNote("text\n<br>\n" + paragraph, "t")).toThrow(ShareTooLarge);
    // 区切り線のあとも段落が切れる。「-」だけの行は区切り線ではない
    expect(() => parseNote("---\n<br>\n" + paragraph, "t")).not.toThrow();
    expect(() => parseNote("_ _ _\n<br>\n" + paragraph, "t")).not.toThrow();
    expect(() => parseNote("-\n<br>\n" + paragraph, "t")).toThrow(ShareTooLarge);
  });

  test("閉じていない引用の中のフェンスは、引用が終わると終わる", () => {
    expect(() => parseNote("> ```\n> x\n\n" + lines(300), "t")).toThrow(ShareTooLarge);
  });

  test("開きだけが並ぶノートも、上限の手前なら時間がかからない", () => {
    const started = performance.now();
    parseNote(("==a".repeat(160) + "\n\n").repeat(400), "t");
    parseNote(("[[a".repeat(160) + "\n\n").repeat(400), "t");
    parseNote(("![[".repeat(160) + "\n\n").repeat(400), "t");
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
