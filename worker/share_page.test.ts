import { describe, expect, it } from "vitest";
import { shareGonePage, sharePage, shareCsp } from "./share_page";

const input = { lang: "en" as const, title: "T", body: "<p>Hello</p>", updatedAt: "2026-12-01T00:00:00Z" };

describe("公開ページのフッター", () => {
  it("英語では、共有元のリンクの隣に「Report this page」を置く", () => {
    const html = sharePage(input);
    expect(html).toContain('<a href="https://rootlore.app/terms#report" rel="noopener noreferrer">Report this page</a>');
    expect(html).toContain("Shared with Rootlore</a> · ");
  });

  it("日本語では「このページを報告」", () => {
    expect(sharePage({ ...input, lang: "ja" })).toContain(">このページを報告</a>");
  });

  it("本文より前には出さず、フッターの中にだけある", () => {
    const html = sharePage(input);
    expect(html.indexOf("terms#report")).toBeGreaterThan(html.indexOf("<footer>"));
    expect(html.indexOf("terms#report")).toBeGreaterThan(html.indexOf("<p>Hello</p>"));
  });

  it("「見られません」の画面には付けない", () => {
    expect(shareGonePage("en")).not.toContain("terms#report");
  });

  it("CSP は緩めない（外への読み込み・スクリプト・フォームは無いまま）", async () => {
    const csp = await shareCsp();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toMatch(/(^|; )sandbox($|;)/);
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).not.toContain("script-src");
  });
});

