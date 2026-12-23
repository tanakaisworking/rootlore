import { describe, expect, test } from "vitest";
import { parseNote, renderNote, ShareRefused } from "./share_render";

// コメントは、開きの印（%% か <!--）が1つでもあれば、コードの中も含めて公開を断る（worker/share_comments.ts）。
// 外す処理は無い。確かめるのは、(1) 印があれば必ず断り、行番号が合うこと、(2) 印が無ければコメントの扱いで断らないこと、
// (3) 文字参照などで書いた印は文字として出て、HTML のコメントとして出ないこと
const render = (text: string) => renderNote(parseNote(text, "fallback"), new Map(), "/s/abc/a/");
const refusedLine = (text: string): number | null => {
  try {
    parseNote(text, "fallback");
    return null;
  } catch (e) {
    if (e instanceof ShareRefused) return e.line;
    throw e;
  }
};

const T = "`";
const F = T + T + T;

describe("印があれば断る", () => {
  const cases: Record<string, string> = {
    "%% で囲んだコメント": "PUB\n\n%% SECRET %%\n\nPUB",
    "HTML のコメント": "PUB <!-- SECRET --> PUB",
    "閉じていない %%": "PUB %% SECRET\n\nSECRET2",
    "閉じていない HTML のコメント": "PUB <!-- SECRET\n\nSECRET2",
    "コードブロックの中": F + "\n%% x\n" + F,
    "インラインコードの中": "a " + T + "<!--" + T + " b",
    "~~~ のコードの中": "~~~\n%%\n~~~",
    "字下げのコードの中": "    %% x",
    "見出しの中": "# Title %%",
    "表の中": "| a | b |\n|---|---|\n| %% | c |",
    "引用の中": "> %% SECRET",
    "箇条書きの中": "- a\n- %% SECRET",
    "リンクの行き先": "[x](https://example.com/%%SECRET)",
    "画像の説明": "![図 %%](a.png)",
    "脚注": "a[^1]\n\n[^1]: %% SECRET",
    "HTML の中": "<div>%% SECRET</div>",
    "文章の中の %%（50%%）": "売上は50%%伸びた。",
    "メールの直後": "PUB <!--me@example.com SECRET\n\nSECRET2",
    "URL の直後": "https://e.example/x%%SECRET",
    "重なった印（文字参照の > を後ろに）": "PUB <!-- a <!--&gt; SECRET",
    "重なった印（\\ の > を後ろに）": "PUB <!-- a <!--\\> SECRET",
    "3つ以上の % ": "PUB %%% SECRET",
    "BOM のあと": "\ufeff%% SECRET",
    "frontmatter が閉じていない": "---\ntitle: x\n%% SECRET",
    "タブ・全角空白のあと": "\t%%\t\u3000SECRET",
  };
  for (const [name, text] of Object.entries(cases)) {
    test(name, () => {
      expect(refusedLine("PUBLIC\n\n" + text)).not.toBeNull();
    });
  }

  test("公開された場合に、コメントの中身が出ないことを、組み合わせで確かめる（印がある形はすべて断られる）", () => {
    const marks = ["%%", "<!--", "%%%", "<!--<!--"];
    const wrappers = ["", "> ", "- ", "# ", "    ", "1. ", "| a | b |\n|---|---|\n| ", "[^1]: ", "<div>", "a [x](", "![", "**", "~~"];
    const bodies = ["SECRET", "SECRET\n\nSECRET2", "[SECRET](u)", F + "\nSECRET\n" + F, "https://e.example/SECRET", "me@example.com SECRET", "&#37;&#37; SECRET", "--> SECRET"];
    const tails = ["", " -->", " %%", "\n"];
    let n = 0;
    for (const mark of marks) for (const w of wrappers) for (const b of bodies) for (const tail of tails) {
      const text = "PUB\n\n" + w + mark + " " + b + tail + "\n\nPUB2";
      n++;
      let html: string | null = null;
      try {
        html = render(text);
      } catch (e) {
        if (!(e instanceof ShareRefused)) throw e;
      }
      expect(html, JSON.stringify(text)).toBeNull();
    }
    expect(n).toBeGreaterThan(1500);
  });
});

describe("行番号は、最初の印のある行（frontmatter も数える）", () => {
  test("本文", () => {
    expect(refusedLine("a\n\nb\n\n%% c")).toBe(5);
    expect(refusedLine("%% a")).toBe(1);
    expect(refusedLine("a\nb\nc <!-- d")).toBe(3);
    // 複数あるときは、最初のもの
    expect(refusedLine("a\nb %%\n\n<!--\n%%")).toBe(2);
    expect(refusedLine("a\n<!--\n\n%%")).toBe(2);
  });

  test("frontmatter のあと、CRLF、CR、BOM", () => {
    expect(refusedLine("---\ntitle: x\n---\nline4\n\n%% open")).toBe(6);
    expect(refusedLine("a\r\n\r\n<details>\r\n%% x")).toBe(4);
    expect(refusedLine("a\rb\r%% x")).toBe(3);
    expect(refusedLine("\ufeffa\n\nb %% c")).toBe(3);
    expect(refusedLine("\ufeff---\ntitle: x\n---\nPUB %% open")).toBe(4);
  });

  test("frontmatter の中の印は、公開ページに出ないので見ない。閉じていなければ本文として見る", () => {
    expect(refusedLine("---\nnote: %% private\n---\nPUB")).toBeNull();
    expect(refusedLine("---\nnote: <!-- private\n---\nPUB")).toBeNull();
    expect(refusedLine("---\nnote: %% private\nPUB")).toBe(2);
  });
});

describe("印が無ければ断らない", () => {
  test("閉じの印だけ（矢印）は断らない。開きが無ければ隠れた中身は無い", () => {
    const html = render("a --> b\n\nSTART --> END\n\n-->");
    expect(html).toContain("START");
    expect(html).toContain("END");
    expect(html).toContain("a --> b");
  });

  test("% が1つだけ、2つが離れている、< ! - が離れている形は断らない", () => {
    expect(refusedLine("50% of 100% % done")).toBeNull();
    expect(refusedLine("% %")).toBeNull();
    expect(refusedLine("<! -- x")).toBeNull();
    expect(refusedLine("<!-")).toBeNull();
    expect(refusedLine("a <!- - b")).toBeNull();
    expect(refusedLine("%\u200b%")).toBeNull();
    expect(refusedLine("%\\%")).toBeNull();
    expect(refusedLine("％％ ＜！－－")).toBeNull();
  });

  test("普通のノートは断らない", () => {
    expect(refusedLine("# Title\n\nSome *text* with [a link](https://example.com), a table and code.\n\n" + F + "ts\nconst a = 1;\n" + F)).toBeNull();
  });
});

describe("文字参照などで書いた印は、コメントとして働かず、文字として出る", () => {
  const entities = ["&#37;&#37; SECRET", "%&#37; SECRET", "&percnt;&percnt; SECRET", "&lt;!-- SECRET", "&lt;!-- SECRET --&gt;", "&#60;&#33;&#45;&#45; SECRET", "\\%\\% SECRET", "<!\\-- SECRET"];
  for (const text of entities) {
    test(JSON.stringify(text), () => {
      const body = "PUB " + text + " PUB2";
      // 元の文字列に連続した印が無いので、断らない。公開ページには文字として出て、HTML のコメントにはならない
      expect(refusedLine(body)).toBeNull();
      const html = render(body);
      expect(html).not.toContain("<!--");
      expect(html).not.toMatch(/<!--|<!\[CDATA/);
      expect(html).toContain("SECRET");
    });
  }

  test("文字参照で書いた印の組み合わせでも、HTML のコメントや、ページを壊す印は出ない", () => {
    const html = render("A &lt;!-- B --&gt; C &#37;&#37; D\n\n&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script");
    expect(html).not.toMatch(/<!--/);
    expect(html).toContain("&#x3C;!--");
  });
});

describe("自動生成（実際の Markdown に近い段落に、印と、印に似た形を差し込む）", () => {
  let seed = 7;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const int = (n: number) => Math.floor(rnd() * n);
  const pick = <V>(a: V[]): V => a[int(a.length)]!;
  const paragraphs = [
    "# Project notes\n\nThis is a short overview of the project and how to run it locally.",
    "- First item with a [link](https://example.org/docs) inside\n- Second item with " + T + "inline code" + T + " and **bold text**",
    "| Name | Value |\n|---|---|\n| alpha | one |\n| beta | two |",
    "> A quoted line that continues\n> on the next line.",
    "Contact docs@example.org or see https://example.org/help for the details.",
    "1. Install the tools\n2. Run the build\n3. Open the page",
    F + "sh\nnpm run build && npm test\n" + F,
    "日本語の段落です。連絡先は info@example.jp、詳細は https://example.jp/guide を見てください。",
    "Some text with a footnote[^1] and an image ![diagram](a.png) and a wiki link [[Other note|label]].\n\n[^1]: The footnote says something.",
    "<details>\n<summary>More</summary>\n\nHidden by default.\n\n</details>",
  ];
  // 印と、印に似ていて印でない形
  const inserts = ["%%", "<!--", "%", "<!", "<!-", "--", "-->", "&#37;", "&lt;", "&gt;", "\\", "\\%", "\u200b", "\ufeff", "\n\n", "\n> ", T, "[", "](", "<b>", "https://e.example/x", "me@example.com ", "\t", "\r\n"];
  const literal = (text: string) => /%%|<!--/.test(text.replace(/\r\n?/g, "\n"));

  test("元の文字列に印があれば断り、無ければ断らない（断る理由は印だけ）", () => {
    let refused = 0;
    let published = 0;
    for (let k = 0; k < 6000; k++) {
      let text = Array.from({ length: 1 + int(4) }, () => pick(paragraphs)).join("\n\n");
      for (let j = 1 + int(5); j > 0; j--) {
        const at = int(text.length + 1);
        text = text.slice(0, at) + pick(inserts) + text.slice(at);
      }
      if (/^\ufeff?---/.test(text)) continue;
      const line = refusedLine(text);
      if (literal(text)) {
        expect(line, JSON.stringify(text)).not.toBeNull();
        // 行番号は、最初の印がある行
        const normalized = text.replace(/\r\n?/g, "\n");
        const first = Math.min(...[normalized.indexOf("%%"), normalized.indexOf("<!--")].filter((n) => n >= 0));
        expect(line).toBe(normalized.slice(0, first).split("\n").length);
        refused++;
      } else {
        expect(line, JSON.stringify(text)).toBeNull();
        // 公開できる形は、HTML のコメントを出さない
        expect(render(text)).not.toMatch(/<!--/);
        published++;
      }
    }
    expect(refused).toBeGreaterThan(500);
    expect(published).toBeGreaterThan(500);
  }, 60_000);
});
