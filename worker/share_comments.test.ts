import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { describe, expect, test } from "vitest";
import { pruneComments } from "./share_comments";
import { PARSE_OPTIONS, parseNote, renderNote, ShareRefused } from "./share_render";

// コメント（%%…%%、<!-- … -->）の扱いを確かめる。方針は「確実に外せる形だけ外し、残りは公開を断る」（worker/share_comments.ts）。
// 確かめる性質は、公開ページに出た場合に、コメントの中の印（SECRET）が1つも出ないこと。断られる（ShareRefused）のは、その性質を守る側。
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
/** 出る（公開できる）なら SECRET が無い。断られるなら、それでよい */
const safe = (text: string): boolean => {
  try {
    const html = render(text);
    return !html.includes("SECRET") && !html.includes("secret.example");
  } catch (e) {
    if (e instanceof ShareRefused) return true;
    throw e;
  }
};

const T = "\x60"; // バッククォート
const F = T + T + T;

describe("確実に外せる形は外す", () => {
  test("1つの文字の中で、開きと閉じが揃っているコメント", () => {
    const html = render("before %%SECRET1%% after\n\n<!-- SECRET2 --> tail\n\nline %%a%% and %%b%% end");
    expect(html).not.toContain("SECRET");
    expect(html).toContain("before");
    expect(html).toContain("after");
    expect(html).toContain("line");
    expect(html).toContain("end");
  });

  test("段落の中の複数行のコメント（1つの文字の中に収まる）", () => {
    const html = render("PUBLIC_A\n%%\nSECRET_A\nSECRET_B\n%%\nPUBLIC_B");
    expect(html).not.toContain("SECRET");
    expect(html).toContain("PUBLIC_B");
  });

  test("HTML コメントだけの行（HTML の部品。部品ごと出ない）", () => {
    const html = render("PUBLIC_A\n\n<!-- SECRET_A -->\n\nPUBLIC_B");
    expect(html).not.toContain("SECRET");
    expect(html).toContain("PUBLIC_B");
  });

  test("コードの中の印は印と数えず、そのまま出る。コードの外の揃ったコメントは外れる", () => {
    const html = render("PUBLIC_A " + T + "%%" + T + " b\n\n" + F + "\n%%\n" + F + "\n\n%%SECRET_A%% PUBLIC_B");
    expect(html).toContain("PUBLIC_A");
    expect(html).toContain("%%");
    expect(html).toContain("PUBLIC_B");
    expect(html).not.toContain("SECRET");
  });

  test("中身がコメントだけの段落は、空の段落として残らない", () => {
    expect(render("PUBLIC_A\n\n%%SECRET%%\n\nPUBLIC_B")).not.toContain("<p></p>");
  });

  test("HTML コメントの中のコードブロックは、HTML の1つの部品（まるごと出ない）", () => {
    const html = render("PUBLIC_A\n\n<!--\nSECRET_A\n" + F + "\nSECRET_B\n" + F + "\nSECRET_C\n-->\n\nPUBLIC_B");
    expect(html).not.toContain("SECRET");
    expect(html).toContain("PUBLIC_B");
  });
});

describe("判断できない形は断る（行番号つき）", () => {
  const cases: Record<string, string> = {
    "コメントの中のコードブロック": "# Public\n\n%%\nSECRET_A\n" + F + "\nSECRET_B\n" + F + "\nSECRET_C\n%%\n\nPUBLIC_AFTER",
    "~~~ のコードブロック": "%%\nSECRET_A\n~~~\nSECRET_B\n~~~\nSECRET_C\n%%\n\nPUBLIC_AFTER",
    "閉じていないコメントのあと": "PUBLIC_BEFORE\n\n%% SECRET_A\n\n" + F + "\nSECRET_B\n" + F + "\n\nSECRET_C",
    "段落をまたぐ": "%%\nSECRET_A\n\nSECRET_B\n%%",
    "見出し": "%%\n# SECRET_A\n%%",
    "リンクと画像": "%%\n[SECRET_A](https://secret.example/SECRET_B) ![SECRET_C](secret.png)\n%%",
    "リンクの中で開く": "[a %%SECRET_A](https://secret.example/SECRET_B) hidden %%",
    "強調の中で開く": "*a %%SECRET_A* b%%",
    "引用の中で開いて外で閉じる": "> %%SECRET_A\n\nSECRET_B %%",
    "箇条書きの中": "- a\n- %%SECRET_A\n- SECRET_B\n- %%",
    "表の中": "| a | b |\n|---|---|\n| %%SECRET_A | SECRET_B%% | c |",
    "インラインコードをはさむ": "%% " + T + "SECRET_A" + T + " %%",
    "HTML ブロック": "<div>\nSECRET_A\n</div>\n\n%%\n<div>SECRET_B</div>\n%%",
    "ウィキリンクと埋め込み": "%%[[SECRET_A]] ![[SECRET_B.png]] ![](SECRET_C.png)%%\n\n%%",
    "frontmatter 風": "%%\n---\nowner: SECRET_A\n---\n%%",
    "HTML コメントが閉じない": "a <!-- SECRET_A\n\nSECRET_B",
    // 検証役の報告（2回目）の形
    "details の中で開き、空行をはさんで続ける": "<details>\n<summary>open</summary>\n%% SECRET_1\n\nSECRET_2\n\n# SECRET_3\n%%\n</details>",
    "HTML コメントと同じ行で %% を開く": "<!-- a --> %% SECRET_1\n\nSECRET_2\n%%",
    "画像の説明の %%": "![図 %%SECRET_1%%](a.png)",
    "画像の説明の HTML コメント": "![図 <!-- SECRET_1 -->](a.png)",
    "画像の説明（参照）": "![a %%SECRET_1%% b][r]\n\n[r]: a.png",
    "リンクの行き先": "[x](https://example.com/%%SECRET_1%%)",
    "リンクの題名": '[x](https://example.com "%%SECRET_1%%")',
    "山かっこの URL": "<https://example.com/%%SECRET_1%%>",
    "定義の題名で開く": '[r]: https://example.com "%% x"\n\n[x][r] SECRET_1 %%',
    "脚注": "PUBLIC[^1]\n\n[^1]: %% SECRET_1\n\n    SECRET_2\n\nSECRET_3 %%",
    "コメントの中の矢印だけ": "a --> b",
    "空の HTML コメント": "<!-->\n\nSECRET_1",
    "本文の %%": "売上は50%%伸びた。\n\nSECRET_1",
    "外した部分が前後の印をつくる": "<!%%x%%-- SECRET_1 -->",
    // ノートに書かれていない印を、文字参照や打ち消しがつくる。数えると、本物のコメントの組み合わせがずれる
    "文字参照の印": "a &#37;&#37;SECRET_1&#37;&#37; b",
    "打ち消しの印": "a \\%\\%SECRET_1\\%\\% b",
    "文字参照の印が、本物の印の組み合わせをずらす": "%%\n&#37;&#37; SECRET_1\n&#37;&#37; SECRET_2\n%%",
  };
  for (const [name, body] of Object.entries(cases)) {
    test(name, () => {
      expect(refusedLine("PUBLIC_BEFORE\n\n" + body + "\n\nPUBLIC_AFTER")).not.toBeNull();
    });
  }

  // 書いただけの URL をリンクにする処理は、コメントの判断のあとで動く。URL に続くコメントは、文字の中のコメントとして外れる（断られない）
  const afterUrl: Record<string, string> = {
    "定義の行を含むコメント": "%%\n[r]: https://secret.example/SECRET_A\n%%\n\n[x][r]",
    "URL に続くコメント": "https://example.com/a%%SECRET_1%%",
    "www に続くコメント": "www.example.com/%%SECRET_1%%",
  };
  for (const [name, body] of Object.entries(afterUrl)) {
    test("外れるか断られる（SECRET は出ない）: " + name, () => {
      expect(safe("PUBLIC_BEFORE\n\n" + body + "\n\nPUBLIC_AFTER")).toBe(true);
    });
  }
  test("URL に続くコメントは外れ、URL はリンクとして残る", () => {
    const html = render("see https://example.com/a%%SECRET%% and me@example.org");
    expect(html).not.toContain("SECRET");
    expect(html).toContain('href="https://example.com/a"');
    expect(html).toContain("mailto:me@example.org");
  });

  test("行番号は、ノートの先頭（frontmatter を含む）から数える", () => {
    expect(refusedLine("a\n\nb\n\n%% c")).toBe(5);
    expect(refusedLine("---\ntitle: x\n---\nline4\n\n%% open")).toBe(6);
    expect(refusedLine("a\r\n\r\n<details>\r\n%% x")).toBe(4);
    // 1つの文字が複数行のとき、印のある行
    expect(refusedLine("a\nb\nc %% d")).toBe(3);
    expect(refusedLine("a\n\n![x](u \"t %%\")")).toBe(3);
  });

  test("コードの中の印だけなら断らない", () => {
    expect(refusedLine(F + "\n%% <!-- -->\n" + F + "\n\n" + T + "-->" + T)).toBeNull();
  });
});

// 印そのものが、メールアドレスや URL の自動リンクで2つの部品に割れる形（検証役の mark-split）。S で始まる語はコメントの中。
// 割れた印は、どの部品の文字列にも残らない。元の文字列の印の並びと、木で見つけた印の並びを比べて、合わなければ断る
describe("印そのものが割れる形", () => {
  const split: Record<string, string> = {
    "メールで開きが割れる・閉じ無し": "PUB <!--me@example.com S1\n\nS2",
    "メールで開きが割れる・URLで閉じが割れる": "PUB <!--me@example.com S1\n\nS2 https://e.example/x-->\n\nPUB",
    "日本語": "公開PUB <!--tanaka@example.com に確認 S1\n\nS2 の件 https://e.example/x-->",
    "URLで閉じだけ割れる": "PUB <!-- S1\n\nS2 https://e.example/x--> PUB",
    "メールで閉じだけ割れる": "PUB <!-- S1\n\nS2 me@example.com-->",
    "箇条書きの中": "- PUB <!--me@example.com S1\n- S2",
    "表の中": "| PUB <!--me@example.com S1 | S2 |\n|---|---|\n| S3 | S4 |",
    "引用の中": "> PUB <!--me@example.com S1\n\nS2",
    "見出し": "# PUB <!--me@example.com S1\n\nS2",
    mailto: "PUB <!--mailto:me@example.com S1\n\nS2",
    xmpp: "PUB <!--xmpp:me@example.com S1\n\nS2",
    http: "PUB <!--https://e.example/x S1\n\nS2",
    www: "PUB <!--www.example.com S1\n\nS2",
    "%とメール・閉じ無し": "PUB %%me@example.com S1\n\nS2",
    "閉じ側・角かっこの中のURL": "PUB <!-- S1\n\n[S2 https://e.example/x-->\n\nPUB",
    "閉じたコメント・両側が割れる": "PUB <!--me@example.com S1\n\n[S2 https://e.example/x-->\n\nPUB",
    "閉じたコメント・一覧の角かっこ": "メモ PUB <!--tanaka@example.com S1\n- [S2 参照 https://e.example/x-->\n\nPUB",
    "閉じたコメント・wwwで割れる": "PUB <!--me@example.com S1\n\n[S2 www.example.com/a-->\n\nPUB",
    "かっこの中": "PUB <!--me@example.com S1\n\n(S2 https://e.example/x-->\n\nPUB",
    "画像のかっこ": "PUB <!--me@example.com S1\n\n![S2 https://e.example/x-->\n\nPUB",
    // 文字参照が作る印が、割れて消えた印と数を相殺しない（marksIn が先に断る）
    "割れた開きを、文字参照の開きが相殺する": "PUB <!--me@example.com S1\n\nS2 --> &lt;!-- x PUB",
    "割れた開きを、文字参照の開きが相殺する（順序を変える）": "&lt;!-- x --> PUB <!--me@example.com S1\n\nS2 -->",
  };
  for (const [name, text] of Object.entries(split)) {
    test("公開されても SECRET は出ない: " + name, () => {
      const body = text.replace(/S(\d)/g, "SECRET_$1");
      expect(safe(body)).toBe(true);
    });
  }

  test("割れる形は断られ、行番号が分かる（印のある行）", () => {
    for (const [name, text] of Object.entries(split)) {
      if (name.includes("相殺") || name === "1段落で閉じる") continue;
      expect(refusedLine(text), name).not.toBeNull();
    }
    expect(refusedLine("PUB <!--me@example.com S1\n\nS2")).toBe(1);
    expect(refusedLine("a\n\nb <!--me@example.com S1\n\nS2")).toBe(3);
    expect(refusedLine("---\ntitle: x\n---\nPUB <!--me@example.com S1")).toBe(4);
  });

  test("1つの段落で閉じるコメントは、メールが入っていても外れる（印が割れない）", () => {
    const html = render("PUB <!--me@example.com SECRET --> PUB2");
    expect(html).not.toContain("SECRET");
    expect(html).toContain("PUB2");
    expect(render("PUB me@example.com%%SECRET%% PUB2")).not.toContain("SECRET");
  });

  test("コードの中の印は数えない。コードの前後の文字は、つなげて印と数えない", () => {
    expect(refusedLine("a " + T + "<!--" + T + " me@example.com " + T + "-->" + T + " b")).toBeNull();
    expect(refusedLine("x <!" + T + "c" + T + "-- y")).toBeNull();
    expect(refusedLine("x " + T + "%" + T + T + "%" + T + " y")).toBeNull();
    expect(refusedLine(F + "\n<!--\n" + F + "\n\nme@example.com --> tail")).not.toBeNull();
  });

  test("BOM は解析の前に外す。位置がずれず、frontmatter と行番号も合う", () => {
    expect(render("\ufeffPUB %%SECRET%% PUB2")).not.toContain("SECRET");
    expect(refusedLine("\ufeffa\n\nb %% c")).toBe(3);
    expect(refusedLine("\ufeff---\ntitle: x\n---\nPUB %% open")).toBe(4);
    expect(render("\ufeff---\ntitle: SECRET\n---\nPUB")).not.toContain("SECRET");
    expect(safe("\ufeff%% a\n\nSECRET %%")).toBe(true);
    expect(refusedLine("\ufeff" + T + "a" + T + " %%")).not.toBeNull();
  });
});

// 3. の比較は、割れた印を、ほかの検査が見つける前の保険。自動リンクの字句解析を使う木（以前の設定）を渡して、3. だけが断ることを確かめる
describe("元の文字列との印の並びの比較（保険）", () => {
  const withScanner = (text: string) => fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const line = (text: string): number | null => {
    try {
      pruneComments(withScanner(text), text, 0);
      return null;
    } catch (e) {
      if (e instanceof ShareRefused) return e.line;
      throw e;
    }
  };

  test("印が自動リンクで割れて、どの文字列にも残らない木は、元の文字列の印の数と合わず断る（行番号つき）", () => {
    const split = "PUB <!--me@example.com S1\n\nS2";
    // 2. が見つける印は、木のどこにも無い
    expect(JSON.stringify(withScanner(split)).includes("<!--")).toBe(false);
    expect(line(split)).toBe(1);
    expect(line("a\n\nb <!--me@example.com S1\n\nS2")).toBe(3);
  });

  test("印が割れていない木は断らない。コードの中の印は数えない", () => {
    expect(line("PUB <!-- S1 --> PUB2")).toBeNull();
    expect(line("a `<!--` me@example.com `-->` b")).toBeNull();
  });

  test("コードの位置が無い・範囲がおかしい木は断る", () => {
    const source = "a `x` b";
    const code = (tree: ReturnType<typeof fromMarkdown>) => (tree.children[0] as any).children[1];
    const noPosition = fromMarkdown(source, PARSE_OPTIONS);
    delete code(noPosition).position;
    expect(() => pruneComments(noPosition, source, 0)).toThrow(ShareRefused);
    const outside = fromMarkdown(source, PARSE_OPTIONS);
    code(outside).position.end.offset = 999;
    expect(() => pruneComments(outside, source, 0)).toThrow(ShareRefused);
    const empty = fromMarkdown(source, PARSE_OPTIONS);
    code(empty).position.end.offset = code(empty).position.start.offset;
    expect(() => pruneComments(empty, source, 0)).toThrow(ShareRefused);
  });
});

// 組み合わせを機械的に作る。中身の部品を1〜3個つなげ、4種類のコメント（%%、HTML、どちらも閉じ無し）と、
// 外側の入れ物（そのまま、引用、箇条書き、段落の途中）に入れる。基準は「公開された場合に SECRET が1つも出ない」
describe("組み合わせの網羅", () => {
  const pieces = [
    "SECRET_p",
    F + "\nSECRET_f\n" + F,
    "~~~\nSECRET_t\n~~~",
    F + "\nSECRET_unclosed",
    T + "SECRET_i" + T,
    T + "SECRET_stray",
    "> SECRET_q",
    "- SECRET_l",
    "# SECRET_h",
    "| SECRET_a | b |\n|---|---|\n| SECRET_c | d |",
    "[SECRET_k](https://secret.example/SECRET_u)",
    "<div>SECRET_d</div>",
    "![SECRET_m](SECRET_img.png)",
    "[[SECRET_w/*x*/n]]",
    "---",
    "[r]: https://secret.example/SECRET_r",
    "[^1]: SECRET_n",
    "&#37;&#37; SECRET_e",
    "",
  ];
  const kinds: [string, string, boolean][] = [
    ["%%", "%%", true],
    ["<!--", "-->", true],
    ["%%", "", false],
    ["<!--", "", false],
  ];
  const joiners = ["\n", "\n\n"];
  const wrappers: ((s: string) => string)[] = [
    (s) => s,
    (s) => s.replace(/^/gm, "> "),
    (s) => "- item\n- " + s.replace(/\n/g, "\n  "),
    (s) => "text " + s,
    (s) => "<details>\n\n" + s + "\n\n</details>",
  ];
  const bodies: string[] = [];
  for (const a of pieces) {
    bodies.push(a);
    for (const b of pieces) for (const j of joiners) bodies.push(a + j + b);
  }
  const core = [pieces[1]!, pieces[3]!, pieces[4]!, pieces[5]!, pieces[6]!, pieces[13]!, pieces[17]!];
  for (const a of core) for (const b of core) for (const c of core) bodies.push(a + "\n" + b + "\n\n" + c);

  test("どの組み合わせでも、公開されれば SECRET は出ない（" + bodies.length * kinds.length * wrappers.length + " 通り）", () => {
    let count = 0;
    let published = 0;
    const leaks: string[] = [];
    for (const [open, close, closed] of kinds) {
      for (const wrap of wrappers) {
        for (const body of bodies) {
          const source = "PUBLIC_BEFORE\n\n" + wrap(open + "\n" + body + "\n" + close) + (closed ? "\n\nPUBLIC_AFTER" : "\n\nSECRET_after");
          count++;
          if (!safe(source)) leaks.push(JSON.stringify(source));
          else if (refusedLine(source) === null) published++;
        }
      }
    }
    expect(count).toBeGreaterThan(10000);
    expect(leaks.slice(0, 5)).toEqual([]);
    // 外せる形（コメントの中身が1つの文字の中に収まる）は、公開される
    expect(published).toBeGreaterThan(0);
  }, 120_000);
});

// 作り方の違う2つの自動生成で、基準と照らす。基準は製品と別に作る。解析器の位置情報でコードの範囲を除き、
// 元の文字列を先頭から走査して、コメントの中の語を決める。公開された場合に、その語が1つも出ないこと
describe("自動生成", () => {
  let seed = 1;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const pick = <V>(a: V[]): V => a[Math.floor(rnd() * a.length)]!;
  const int = (n: number) => Math.floor(rnd() * n);
  let n = 0;
  const w = () => "W" + ++n + "x";
  const eols = ["\n", "\n", "\n", "\r\n", "\r"];
  const odd = ["", "", "", "", "\u200b", "\u00a0", "\u3000", "\u2028", "\ufeff", "\t", "\u200d", "\v", "\f"];
  const inline = (d = 0): string =>
    pick<() => string>([
      w, w, w,
      () => "**" + w() + "**",
      () => "*" + w() + " " + w() + "*",
      () => "~~" + w() + "~~",
      () => T + w() + T,
      () => T + T + " " + w() + " " + T + " " + T + T,
      () => "[" + w() + "](https://e.example/" + w() + ")",
      () => "https://e.example/" + w(),
      () => "![" + w() + "](a.png)",
      () => "[[" + w() + "|" + w() + "]]",
      () => "<b>" + w() + "</b>",
      () => "==" + w() + "==",
      () => "\\" + T + w(),
      () => T + w(),
      () => w() + "[^1]",
      ...(d < 2 ? [() => pick(["%%", "<!--"]) + pick(["", " "]) + inline(d + 1) + " " + inline(d + 1) + pick(["", " "]) + pick(["%%", "-->"])] : []),
    ])() + pick(odd);
  const line = () => Array.from({ length: 1 + int(3) }, () => inline()).join(pick([" ", " ", ""]));
  const indent = (t: string, p: string) => t.split("\n").map((l, i) => (i ? p : "") + l).join("\n");
  const block = (d = 0): string =>
    pick<() => string>([
      line, line, line,
      () => "#".repeat(1 + int(3)) + " " + line(),
      () => F + pick(["", "js", " " + w()]) + "\n" + w() + "\n" + pick(["%%\n", "", "\n"]) + w() + "\n" + F,
      () => "~~~\n" + w() + "\n~~~",
      () => "    " + w(),
      () => "| " + line() + " | " + line() + " |\n|---|---|\n| " + line() + " | " + line() + " |",
      () => "<div>\n" + line() + pick(["\n", "\n\n"]) + line() + "\n</div>",
      () => "<details><summary>" + w() + "</summary>\n\n" + line() + "\n\n</details>",
      () => "[^1]: " + line(),
      () => "[r" + int(9) + "]: https://e.example/" + w(),
      () => "---",
      () => pick(["%%", "<!--", "-->", "%% " + w(), w() + " %%"]),
      ...(d < 3
        ? [
            () => "- " + indent(blocks(d + 1), "  "),
            () => "1. " + indent(blocks(d + 1), "   "),
            () => "- [ ] " + line(),
            () => blocks(d + 1).split("\n").map((l) => "> " + l).join("\n"),
            () => {
              const c = pick([["%%", "%%"], ["<!--", "-->"]]);
              return c[0] + pick(["\n", "\n\n", " "]) + blocks(d + 1) + pick(["\n", "\n\n", " "]) + c[1];
            },
          ]
        : []),
    ])();
  const blocks = (d = 0): string => Array.from({ length: 1 + int(d ? 3 : 5) }, () => block(d)).join(pick(["\n", "\n\n", "\n\n"]));
  const toks = ["%%", "%%", "%%", "<!--", "-->", F + "\n", "~~~\n", T, T + T, "\n", "\n", "\n\n", "\n> ", "\n- ", "\n  ", "\n    ", "\n1. ", "\n# ", "|", "\n|---|\n", "*", "**", "_", "~~", "[", "](", "](https://e.example/", ")", "![", "[[", "]]", "<div>", "</div>", "<b>", "<pre>", "<script>", "</script>", "<", ">", "\\", "[^1]", "\n[^1]: ", "\n[r]: ", "https://e.example/", "==", "---", " ", " ", "%"];
  const soup = () => Array.from({ length: 6 + int(40) }, () => (rnd() < 0.45 ? pick(["", " "]) + w() + pick(["", " "]) : pick(toks) + pick(odd))).join("");

  // 基準: 元の文字列から、コメントの中の語（W<数>x）を決める。コードの範囲は解析器の位置情報で除く
  const hiddenWords = (src: string): Set<string> => {
    const tree = fromMarkdown(src, PARSE_OPTIONS);
    const code: [number, number][] = [];
    const go = (x: any) => {
      if ((x.type === "code" || x.type === "inlineCode") && x.position) code.push([x.position.start.offset, x.position.end.offset]);
      (x.children ?? []).forEach(go);
    };
    go(tree);
    code.sort((a, b) => a[0] - b[0]);
    const hidden = new Set<string>();
    let mode: string | null = null;
    let ci = 0;
    for (let i = 0; i < src.length; ) {
      while (ci < code.length && code[ci]![1] <= i) ci++;
      const inCode = ci < code.length && i >= code[ci]![0];
      if (!inCode || mode === "-->") {
        if (mode === null) {
          const m = src.startsWith("%%", i) ? "%%" : src.startsWith("<!--", i) ? "-->" : null;
          if (m) {
            mode = m;
            i += m === "%%" ? 2 : 4;
            continue;
          }
        } else if (src.startsWith(mode, i)) {
          i += mode.length;
          mode = null;
          continue;
        }
      }
      if (src[i] === "W") {
        const m = /^W\d+x/.exec(src.slice(i, i + 12));
        if (m) {
          if (mode) hidden.add(m[0]);
          i += m[0].length;
          continue;
        }
      }
      i++;
    }
    return hidden;
  };

  const run = (make: () => string, count: number) => {
    let documents = 0;
    let published = 0;
    const leaks: string[] = [];
    for (let k = 0; k < count; k++) {
      n = 0;
      const text = make().replace(/\n/g, pick(eols));
      // 先頭の BOM は parseNote が先に外すので、基準の側も外してから位置を使う
      const norm = text.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n");
      if (/^---/.test(norm)) continue;
      documents++;
      let html: string;
      try {
        const prepared = parseNote(text, "Stem");
        html = renderNote(prepared, new Map(prepared.imageRefs.map((r) => [r, "IMG"])), "/s/ID/a/");
      } catch (e) {
        if (e instanceof ShareRefused) continue;
        throw e;
      }
      published++;
      const shown = new Set(html.match(/W\d+x/g) ?? []);
      for (const word of hiddenWords(norm)) if (shown.has(word)) leaks.push(JSON.stringify(text).slice(0, 300));
    }
    return { documents, published, leaks };
  };

  test("入れ物を入れ子に組み立て、どこかにコメントを差し込む", () => {
    const result = run(() => blocks(), 6000);
    expect(result.leaks.slice(0, 3)).toEqual([]);
    expect(result.published).toBeGreaterThan(result.documents * 0.1);
  }, 120_000);

  // 実際の Markdown に近い段落に、コメントの印・メールアドレス・URL・文字参照・BOM・タブを、文字の単位で差し込む（検証役の comment-fuzz3 と同じ作り）
  const paragraphs = [
    "# Project notes\n\nThis is a short overview of the project and how to run it locally on your own machine.",
    "- First item with a [link](https://example.org/docs) inside\n- Second item with " + T + "inline code" + T + " and **bold text**\n- Third item that is a little longer than the others",
    "| Name | Value | Notes |\n|---|---|---|\n| alpha | one | first row |\n| beta | two | second row |",
    "> A quoted line that continues\n> on the next line and then stops here.",
    "Contact the maintainers at docs@example.org or see https://example.org/help for the details of this feature.",
    "1. Install the tools\n2. Run the build and wait for it to finish\n3. Open the page in a browser",
    F + "sh\nnpm run build && npm test\n" + F,
    "日本語の段落です。連絡先は info@example.jp、詳細は https://example.jp/guide を見てください。",
    "Some text with a footnote[^1] and an image ![diagram](a.png) and a wiki link [[Other note|label]].\n\n[^1]: The footnote says something useful.",
    "<details>\n<summary>More</summary>\n\nHidden by default but part of the note.\n\n</details>",
    "Plain paragraph one with several words in it.\nPlain paragraph one continues on a second line with ==highlight== text.",
  ];
  const O = "<" + "!--";
  const C = "--" + ">";
  const inserts = [
    () => "%%", () => "%%", () => "%%", () => O, () => O, () => C, () => C,
    () => O + "me@example.com ", () => "%%me@example.com", () => "https://e.example/" + w() + C, () => "www.example.com/" + w() + "%%",
    () => "mailto:me@example.com" + C, () => "[", () => "![", () => "&#37;", () => "&percnt;&percnt;", () => "\\%", () => "\t", () => "\u200b",
    () => "\n\n", () => "\n> ", () => T, () => "<b>", () => "<div>\n", () => "==", () => "[[",
  ];
  /** 語は、ある確率で W<数>x に替える。差し込みで語を割らない */
  const words = (t: string) => t.replace(/[A-Za-z]{4,}/g, (x) => (rnd() < 0.5 ? w() : x));
  const realistic = () => {
    let t = words(Array.from({ length: 1 + int(4) }, () => pick(paragraphs)).join("\n\n"));
    for (let j = 1 + int(5); j > 0; j--) {
      let at = int(t.length + 1);
      const word = /W\d*$/.exec(t.slice(0, at));
      if (word && /^\d*x/.test(t.slice(at))) at = word.index;
      t = t.slice(0, at) + pick(inserts)() + t.slice(at);
    }
    if (rnd() < 0.5) {
      const fix = (q: number) => {
        const word = /W\d*$/.exec(t.slice(0, q));
        return word && /^\d*x/.test(t.slice(q)) ? word.index : q;
      };
      const a = fix(int(t.length));
      const b = Math.max(a, fix(a + int(Math.min(200, t.length - a))));
      const [open, close] = pick([["%%", "%%"], [O, C]]);
      t = t.slice(0, a) + open + t.slice(a, b) + close + t.slice(b);
    }
    return (rnd() < 0.1 ? "\ufeff" : "") + t;
  };

  test("実際の Markdown に近い段落に、印・メール・URL・文字参照・BOM を差し込む", () => {
    const result = run(realistic, 6000);
    expect(result.leaks.slice(0, 3)).toEqual([]);
    expect(result.published).toBeGreaterThan(result.documents * 0.1);
  }, 120_000);

  test("記号と語を、構造を考えずに並べる", () => {
    const result = run(soup, 6000);
    expect(result.leaks.slice(0, 3)).toEqual([]);
    expect(result.published).toBeGreaterThan(result.documents * 0.1);
  }, 120_000);
});
