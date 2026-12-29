import { describe, expect, it } from "vitest";
import { shareGonePage, sharePage, shareCsp } from "./share_page";

const input = { lang: "en" as const, title: "T", body: "<p>Hello</p>", updatedAt: "2026-12-01T00:00:00Z", legal: true };

describe("公開ページのフッター", () => {
  it("英語では、共有元のリンクの隣に「Report abuse」を置く", () => {
    const html = sharePage(input);
    expect(html).toContain('<a href="https://rootlore.app/terms#contact" rel="noopener noreferrer">Report abuse</a>');
    expect(html).toContain("Shared with Rootlore</a> · ");
  });

  it("日本語では「問題を報告」", () => {
    expect(sharePage({ ...input, lang: "ja" })).toContain(">問題を報告</a>");
  });

  it("本文より前には出さず、フッターの中にだけある", () => {
    const html = sharePage(input);
    expect(html.indexOf("terms#contact")).toBeGreaterThan(html.indexOf("<footer>"));
    expect(html.indexOf("terms#contact")).toBeGreaterThan(html.indexOf("<p>Hello</p>"));
  });

  it("自分のサーバー（legal なし）では付けない", () => {
    expect(sharePage({ ...input, legal: false })).not.toContain("terms#contact");
    expect(sharePage({ ...input, legal: undefined })).not.toContain("Report abuse");
  });

  it("「見られません」の画面には付けない", () => {
    expect(shareGonePage("en")).not.toContain("terms#contact");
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


describe("来歴は公開ページに出ない", () => {
  it("ページ・「見られません」の画面のどちらにも、trailer の名前は無い", () => {
    const html = sharePage(input) + sharePage({ ...input, lang: "ja" }) + shareGonePage("en") + shareGonePage("ja");
    expect(html).not.toMatch(/Rootlore-(Via|Actor|Model)/);
  });
});
