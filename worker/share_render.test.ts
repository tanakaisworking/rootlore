import { describe, expect, test } from "vitest";
import { checkShape, imageCandidates, parseNote, renderNote, SHAPE, ShareRefused, ShareTooLarge, stripFrontmatter } from "./share_render";
import adminSource from "./share_admin.ts?raw";
import apiSource from "./share_api.ts?raw";
import commentsSource from "./share_comments.ts?raw";
import envSource from "./share_env.ts?raw";
import githubSource from "./share_github.ts?raw";
import imageSource from "./share_image.ts?raw";
import pageSource from "./share_page.ts?raw";
import publicSource from "./share_public.ts?raw";
import renderSource from "./share_render.ts?raw";
import reportSource from "./share_report.ts?raw";
import storeSource from "./share_store.ts?raw";
import syncSource from "./share_sync.ts?raw";
import { parseHistory } from "./history";
import { sharePage } from "./share_page";

const BASE = "/s/abc/a/";
const render = (text: string, images: Record<string, string> = {}) =>
  renderNote(parseNote(text, "fallback"), new Map(Object.entries(images)), BASE);

describe("frontmatter とコメント", () => {
  test("frontmatter は出さない。閉じが無ければ本文として残る", () => {
    expect(render("---\ntitle: Secret\ntags: [a]\n---\n# Hello")).not.toContain("Secret");
    expect(stripFrontmatter("---\nno close\nbody")).toContain("no close");
  });

  test("コメントの印（%% か <!--）があれば、コードの中も含めて、公開を断る", () => {
    expect(() => render("public\n\n%% private\n\nmore private")).toThrow(ShareRefused);
    expect(() => render("public <!-- private")).toThrow(ShareRefused);
    expect(() => render("before %%secret1%% after")).toThrow(ShareRefused);
    expect(() => render("`%%keep%%`")).toThrow(ShareRefused);
    expect(() => render("```\n%%fenced%%\n```")).toThrow(ShareRefused);
  });

  test("閉じの印だけなら断らない", () => {
    expect(render("a --> b")).toContain("a --> b");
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

describe("解析の前の上限（構造を読まず、行の見た目だけで数える）", () => {
  const T = "\x60";
  const refused = (text: string) => expect(() => parseNote(text, "t")).toThrow(ShareTooLarge);
  const accepted = (text: string) => expect(() => parseNote(text, "t")).not.toThrow();
  const marks = (n: number) => "*a_ ".repeat(n / 2);

  test("1行の先頭に並ぶ入れ物の印の数。引用・箇条書き・番号・混在のどれも数える", () => {
    refused(">".repeat(200) + " a");
    refused("- ".repeat(SHAPE.containers + 1) + "a");
    refused("1. ".repeat(SHAPE.containers + 1) + "a");
    refused("- > 1. ".repeat(10) + "a");
    refused("> - ".repeat(10) + "a");
    accepted("> ".repeat(8) + "a");
    accepted("- ".repeat(SHAPE.containers) + "a");
    // 箇条書きの印でない * や - は数えない
    accepted("*a* **b** -c 1.d");
  });

  test("脚注の定義（[^名前]:）も入れ物として数える。そのあとに入れ物の印が続く形は、行頭から17個以上で断る", () => {
    // 検証役が見つけた形。20 KB の1行で10秒かかった
    refused("[^1]: " + " -".repeat(10_000) + " a");
    refused("- [^1]: " + " -".repeat(10_000) + " a");
    refused("[^1]: ".repeat(20) + "a");
    // 名前の中の \\] は打ち消し。解析器は脚注の定義として読むので、同じように数える
    refused("[^a\\]b]: " + " -".repeat(10_000) + " a");
    refused("[^1]: [^2]: " + "- ".repeat(15) + "a");
    refused("> [^a]: " + "1. ".repeat(16) + "a");
    // 普通の脚注は通る
    accepted("text[^1]\n\n[^1]: The note.");
    accepted("[^1]: first\n[^2]: second\n    - nested item");
    accepted("[^1]: " + "- ".repeat(10) + "a");
    // 名前の途中で終わる形や、後ろに : が無い形は、入れ物として数えない（脚注の定義ではない）
    accepted("[^1] " + "- ".repeat(20) + "a".repeat(5));
  });

  test("] も、< と同じ積に数える。![ のあとに ]] を含む行が続く形", () => {
    refused(("![\n" + "]]\n".repeat(2500)).repeat(1));
    refused("![ " + "a ]] \n".repeat(2400));
    // 普通のリンクの多い文書は通る
    accepted(Array.from({ length: 100 }, () => "- [item](https://example.com/page) and [other](https://example.com/x)").join("\n"));
    // 空行で区切れば、400行のリンクの一覧も通る
    accepted(Array.from({ length: 400 }, (_, i) => "- [item](https://example.com/page) and [other](https://example.com/x)" + (i % 50 === 49 ? "\n" : "")).join("\n"));
  });

  test("字下げの幅。空白もタブも数える", () => {
    refused(" ".repeat(200) + "- a");
    refused("\t".repeat(40) + "a");
    refused("- " + " ".repeat(SHAPE.indent) + "- a");
    accepted(" ".repeat(60) + "- a");
  });

  test("空白だけの行で区切った塊ごとに、記号の数を数える。コードの中も同じ", () => {
    refused(marks(SHAPE.chunkMarks + 2));
    refused(marks(SHAPE.chunkMarks + 2).replace(/ /g, "\n"));
    refused("![[".repeat(2000));
    refused("<!- ".repeat(SHAPE.chunkMarks + 1));
    // 空白だけの行で区切れば通る（半角空白とタブだけの行も）
    accepted(marks(1000) + "\n\n" + marks(1000));
    accepted(marks(1000) + "\n \t\n" + marks(1000));
    // コードブロックの中も、塊の記号の数は同じ。空行で区切ったコードは通る
    const code = "if (a[i] == (b)) { f(x_y, [1, 2]); }";
    accepted("# T\n\n" + T.repeat(3) + "js\n" + Array.from({ length: 300 }, (_, i) => code + (i % 20 === 19 ? "\n" : "")).join("\n").replace(/\n\n/g, "\n\n") + "\n" + T.repeat(3));
    refused(T.repeat(3) + "\n" + Array.from({ length: 1000 }, () => code).join("\n") + "\n" + T.repeat(3));
  });

  test("空白だけでない行（全角空白・入れ物の印だけの行）は、塊を区切らない", () => {
    refused(marks(2600) + "\n\u3000\n" + marks(2600));
    refused(marks(2600) + "\n\u00a0\n" + marks(2600));
    refused(marks(2600) + "\n>\n" + marks(2600));
    refused(marks(2600) + "\n-\n" + marks(2600));
  });

  test("塊ごとの記号の数の2乗の合計に上限がある。小さい塊なら、たくさんあっても通る", () => {
    const big = marks(SHAPE.chunkMarks);
    accepted(big);
    refused([big, big].join("\n\n"));
    accepted(Array.from({ length: 30 }, () => marks(100)).join("\n\n"));
  });

  test("塊ごとの「< の数 × 塊の文字数」に上限がある。閉じない <? や <!A は、< のたびに塊の終わりまで読み進む", () => {
    const F = "word word word word word word word word word ";
    // 実測: この形は、上限の手前（250個）は一瞬、上限を超える形（500個で約1,200万）は数秒かかる
    accepted("x " + ("<?" + F).repeat(250));
    refused("x " + ("<?" + F).repeat(500));
    refused("x " + ("<?" + F).repeat(5000));
    refused("x " + ("<!A" + F).repeat(2500));
    refused("x " + ("<" + F).repeat(2500));
    // バックスラッシュの直後のバッククォートも同じ（コードの終わりを探す側と長さが合わず、閉じが見つからない）
    refused("<> " + ("``xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx word wordword word word xxxxxxxx\\").repeat(2400) + "+ ");
    accepted("a \`b` and \`c` more text. ".repeat(40));
    // & とバックスラッシュも、塊の記号として数える（空の並びの形で遅くなった）
    refused("#" + "&amp&\\".repeat(2600));
    accepted("Tom & Jerry \\* a?b=1&c=2 ".repeat(100));
    // 塊ごとの積は、ノート全体で足す（塊を並べても、時間は積み上がる）
    refused(Array.from({ length: 12 }, () => ("<?" + F).repeat(460)).join("\n\n"));
    // 小さい塊に区切れば、< がたくさんあっても通る
    accepted(Array.from({ length: 300 }, () => ("<?" + F).repeat(20)).join("\n\n"));
    // 普通の文章や、HTML を少し含む文書は通る
    accepted("# T\n\n" + "text <b>bold</b> and <i>it</i> and a < b. ".repeat(100));
  });

  test("空でない行の数に上限がある。引用・見出し・箇条書きを大量に並べた形は、行の数の2乗に近い時間がかかる", () => {
    refused(Array.from({ length: SHAPE.lines + 1 }, () => "> a").join("\n\n"));
    refused(Array.from({ length: SHAPE.lines + 1 }, () => "a\n===").join("\n\n"));
    refused(Array.from({ length: SHAPE.lines + 1 }, () => "- a").join("\n"));
    accepted(Array.from({ length: 1000 }, () => "- a").join("\n"));
    accepted(Array.from({ length: SHAPE.lines }, () => "text").join("\n"));
    // 上限の手前の、長い一覧（1行1項目）は通る。書式つきなら、1つの塊の記号の数（5,000）まで
    accepted(Array.from({ length: 500 }, () => "- [ ] task").join("\n"));
    accepted(Array.from({ length: 600 }, () => "- **a** [b](c)").join("\n"));
    accepted(Array.from({ length: 1200 }, (_, i) => "- **a** [b](c)" + (i % 100 === 99 ? "\n" : "")).join("\n"));
  });

  test("記号・表の区切り・入れ物の印の合計に上限がある。表の列を並べた形も数える", () => {
    refused(Array.from({ length: 2000 }, () => "| a | b | c | d | e | f | g |").join("\n"));
    refused("|" + "a|".repeat(SHAPE.nodes));
    refused(Array.from({ length: 1000 }, () => "> ".repeat(16) + "a").join("\n\n"));
    accepted(Array.from({ length: 100 }, () => "| a | b | c | d |").join("\n"));
  });

  test("普通のノートは通る（見出し、段落、リスト、表、コード、リンク）", () => {
    accepted(
      [
        "# Title",
        "",
        "Some **bold**, *italic*, `code` and a [link](https://example.com).",
        "",
        "- one",
        "- two",
        "  - nested",
        "",
        "| a | b |",
        "|---|---|",
        "| 1 | 2 |",
        "",
        "> quote",
        "",
        T.repeat(3),
        "code",
        T.repeat(3),
      ].join("\n"),
    );
    expect(() => checkShape("# Title\n\nplain text only")).not.toThrow();
  });

  test("上限の手前なら時間がかからない（開きだけが並ぶ形）", () => {
    const started = performance.now();
    parseNote(("==a".repeat(160) + "\n\n").repeat(30), "t");
    parseNote(("[[a".repeat(160) + "\n\n").repeat(30), "t");
    parseNote(("![[".repeat(160) + "\n\n").repeat(30), "t");
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe("来歴（コミットの trailer）は公開の出力に出ない", () => {
  // コミットの履歴（Rootlore-Via・Actor・Model つき）を持つノート。公開の出力は、ノートの本文の写しだけから作る
  const history = parseHistory({
    data: {
      repository: {
        object: {
          history: {
            nodes: [
              {
                oid: "a".repeat(40),
                committedDate: "2026-12-30T00:00:00Z",
                message: "Rootlore: Plan (MCP)\n\nPlan.md\n\nRootlore-Via: mcp\nRootlore-Actor: SecretBot\nRootlore-Model: secret-model-9",
                author: { name: "Taro", user: { login: "taro" } },
              },
            ],
          },
        },
      },
    },
  })!;
  const leak = /Rootlore-(Via|Actor|Model)|SecretBot|secret-model-9/;

  test("履歴は読めているが、ページの出力には出ない", () => {
    expect(history[0]).toMatchObject({ via: "mcp", actor: "SecretBot", model: "secret-model-9" });
    const html = sharePage({ lang: "en", title: "Plan", body: render("# Plan\n\nShip it."), updatedAt: "2026-12-30T00:00:00Z", legal: true });
    expect(html).toContain("Ship it.");
    expect(html).not.toMatch(leak);
  });

  test("公開の処理（share_*.ts）は、履歴・来歴・ノートの読み出しを読み込まず、trailer の名前も持たない", () => {
    const sources = { share_admin: adminSource, share_api: apiSource, share_comments: commentsSource, share_env: envSource, share_github: githubSource, share_image: imageSource, share_page: pageSource, share_public: publicSource, share_render: renderSource, share_report: reportSource, share_store: storeSource, share_sync: syncSource };
    for (const [name, source] of Object.entries(sources)) {
      expect(source, name).not.toMatch(/from "\.\/(history|provenance|notes)"/);
      expect(source, name).not.toMatch(/Rootlore-(Via|Actor|Model)/);
    }
  });
});
