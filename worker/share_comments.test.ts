import { describe, expect, test } from "vitest";
import { parseNote, renderNote } from "./share_render";

// コメント（%%…%%、<!-- … -->）の中身が、公開ページに一度も出ないことを確かめる。
// コメントの中にコードブロック・インラインコード・引用・表・リンクなどが入る形を、機械的に組み合わせて作る。
// 出してよいのは「コメントの外」の PUBLIC だけ。SECRET は、どの形でも出てはいけない。
const render = (text: string) => renderNote(parseNote(text, "fallback"), new Map(), "/s/abc/a/");

const T = "\x60"; // バッククォート
const F = T + T + T;

describe("報告された5つの形", () => {
  test("コメントの中のコードブロック", () => {
    const html = render("# Public\n\n%%\nSECRET_A\n" + F + "\nSECRET_B\n" + F + "\nSECRET_C\n%%\n\nPUBLIC_AFTER");
    expect(html).not.toContain("SECRET");
    expect(html).toContain("PUBLIC_AFTER");
  });

  test("HTML コメントの中のコードブロック", () => {
    const html = render("# Public\n\n<!--\nSECRET_A\n" + F + "\nSECRET_B\n" + F + "\nSECRET_C\n-->\n\nPUBLIC_AFTER");
    expect(html).not.toContain("SECRET");
    expect(html).toContain("PUBLIC_AFTER");
  });

  test("~~~ のコードブロック", () => {
    const html = render("%%\nSECRET_A\n~~~\nSECRET_B\n~~~\nSECRET_C\n%%\n\nPUBLIC_AFTER");
    expect(html).not.toContain("SECRET");
    expect(html).toContain("PUBLIC_AFTER");
  });

  test("閉じていないコメントのあとのコードブロックと、その後ろの本文", () => {
    const html = render("PUBLIC_BEFORE\n\n%% SECRET_A\n\n" + F + "\nSECRET_B\n" + F + "\n\nSECRET_C");
    expect(html).not.toContain("SECRET");
    expect(html).toContain("PUBLIC_BEFORE");
  });

  test("別々の段落に1つずつあるバッククォートに挟まれた %%…%%（\x60 も含む）", () => {
    for (const tick of [T, T + T, "\\" + T]) {
      const html = render("it" + tick + "s open\n\n%%SECRET_A%%\n\nthat" + tick + "s closed");
      expect(html).not.toContain("SECRET");
    }
    expect(render("it" + T + "s\n\n<!-- SECRET_A -->\n\nthat" + T + "s")).not.toContain("SECRET");
    expect(render("it" + T + "s\n\ntext <!-- SECRET_A --> more\n\nthat" + T + "s")).not.toContain("SECRET");
  });
});

describe("コードの中の印は、コメントの印と数えない", () => {
  test("インラインコードとコードブロックの %% は残り、そのあとのコメントは外れる", () => {
    const html = render("PUBLIC_A " + T + "%%" + T + " b\n\n" + F + "\n%%\n" + F + "\n\n%%SECRET_A%% PUBLIC_B");
    expect(html).toContain("PUBLIC_A");
    expect(html).toContain("%%");
    expect(html).toContain("PUBLIC_B");
    expect(html).not.toContain("SECRET");
  });

  test("コメントの外のコードブロックの中身は、そのまま出る", () => {
    expect(render(F + "\nCODE_TEXT\n" + F)).toContain("CODE_TEXT");
  });
});

describe("コメントの中のさまざまな形", () => {
  const cases: Record<string, string> = {
    "段落をまたぐ": "%%\nSECRET_A\n\nSECRET_B\n%%",
    "見出し": "%%\n# SECRET_A\n%%",
    "リンクと画像": "%%\n[SECRET_A](https://secret.example/SECRET_B) ![SECRET_C](secret.png)\n%%",
    "リンクの中で開く": "[a %%SECRET_A](https://secret.example/SECRET_B) hidden %%",
    "強調の中で開く": "*a %%SECRET_A* b%%",
    "引用の中": "> %%\n> SECRET_A\n> %%",
    "引用の中で開いて外で閉じる": "> %%SECRET_A\n\nSECRET_B %%",
    "箇条書きの中": "- a\n- %%SECRET_A\n- SECRET_B\n- %%",
    "表の中": "| a | b |\n|---|---|\n| %%SECRET_A | SECRET_B%% | c |",
    "インラインコードをはさんだ開きと閉じ": "%% " + T + "SECRET_A" + T + " %%",
    "HTML ブロック": "<div>\nSECRET_A\n</div>\n\n%%\n<div>SECRET_B</div>\n%%",
    "定義": "%%\n[r]: https://secret.example/SECRET_A\n%%\n\n[x][r]",
    "ウィキリンクと埋め込み": "%%[[SECRET_A]] ![[SECRET_B.png]] ![](SECRET_C.png)%%",
    "水平線とsetext": "%%\nSECRET_A\n---\nSECRET_B\n===\n%%",
    "HTML コメントが段落の途中で閉じない": "a <!-- SECRET_A\n\nSECRET_B",
    "frontmatter 風": "%%\n---\nowner: SECRET_A\n---\n%%",
  };
  for (const [name, body] of Object.entries(cases)) {
    test(name, () => {
      const html = render("PUBLIC_BEFORE\n\n" + body + "\n\nPUBLIC_AFTER");
      expect(html).not.toContain("SECRET");
      expect(html).toContain("PUBLIC_BEFORE");
    });
  }
});

// 組み合わせを機械的に作る。中身の部品を1〜3個つなげ、4種類のコメント（%%、HTML、どちらも閉じ無し）と、
// 外側の入れ物（そのまま、引用、箇条書き、段落の途中）に入れる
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
  ];
  const bodies: string[] = [];
  for (const a of pieces) {
    bodies.push(a);
    for (const b of pieces) {
      for (const j of joiners) {
        bodies.push(a + j + b);
      }
    }
  }
  // 3つ組は、部品を絞って作る
  const core = [pieces[1]!, pieces[3]!, pieces[4]!, pieces[5]!, pieces[6]!, pieces[13]!];
  for (const a of core) for (const b of core) for (const c of core) bodies.push(a + "\n" + b + "\n\n" + c);

  test("コメントの中の印は、どの組み合わせでも公開ページに出ない（" + bodies.length * kinds.length * wrappers.length + " 通り）", () => {
    let count = 0;
    const leaks: string[] = [];
    const errors: string[] = [];
    for (const [open, close, closed] of kinds) {
      for (const wrap of wrappers) {
        for (const body of bodies) {
          const source = "PUBLIC_BEFORE\n\n" + wrap(open + "\n" + body + "\n" + close) + (closed ? "\n\nPUBLIC_AFTER" : "\n\nSECRET_after");
          count++;
          let html: string;
          try {
            html = render(source);
          } catch (e) {
            errors.push(JSON.stringify(source));
            continue;
          }
          if (html.includes("SECRET") || html.includes("secret.example")) leaks.push(JSON.stringify(source));
        }
      }
    }
    expect(count).toBeGreaterThan(5000);
    expect(leaks.slice(0, 5)).toEqual([]);
    expect(errors.slice(0, 5)).toEqual([]);
  }, 120_000);

  test("閉じたコメントのあとの本文は、普通の入れ物なら出る", () => {
    for (const [open, close] of [["%%", "%%"], ["<!--", "-->"]] as const) {
      for (const body of [pieces[0]!, pieces[1]!, pieces[2]!, pieces[4]!]) {
        expect(render("PUBLIC_BEFORE\n\n" + open + "\n" + body + "\n" + close + "\n\nPUBLIC_AFTER")).toContain("PUBLIC_AFTER");
      }
    }
  });
});

