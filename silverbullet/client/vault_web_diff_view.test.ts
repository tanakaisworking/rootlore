import { describe, expect, it } from "vitest";
import { h } from "preact";
import { render } from "preact-render-to-string";
import { CommitDiff } from "./components/vault_web_diff.tsx";
import { MAX_DIFF_LINES } from "./vault_web_diff.ts";

const html = (file: Parameters<typeof CommitDiff>[0]["file"]) => render(h(CommitDiff, { file }));

describe("CommitDiff の描画", () => {
  it("追加と削除を data-kind で区別し、本文の HTML は文字として出す", () => {
    const out = html({ status: "modified", additions: 1, deletions: 1, patch: "@@ -1,2 +1,2 @@\n ctx\n-<b>old</b>\n+new" });
    expect(out).toContain('data-kind="add"');
    expect(out).toContain('data-kind="del"');
    expect(out).toContain('data-kind="ctx"');
    expect(out).toContain("&lt;b>old&lt;/b>");
    expect(out).not.toContain("<b>old</b>");
  });

  it("patch が省かれたら、案内の文を出して差分の枠は出さない", () => {
    const out = html({ status: "modified", additions: 9000, deletions: 1 });
    expect(out).toMatch(/大きすぎる|too large/);
    expect(out).not.toContain("vw-diff-line");
  });

  it("名前の変更だけのときは、その案内を出す", () => {
    expect(html({ status: "renamed", additions: 0, deletions: 0 })).toMatch(/名前の変更のみ|Renamed only/);
  });

  it("長い差分は上限で畳み、「すべて表示」を出す", () => {
    const patch = "@@ -1,0 +1,300 @@\n" + Array.from({ length: 300 }, (_, i) => "+l" + i).join("\n");
    const out = html({ status: "modified", additions: 300, deletions: 0, patch });
    expect(out.match(/vw-diff-line/g)).toHaveLength(MAX_DIFF_LINES);
    expect(out).toMatch(/すべて表示|Show all/);
    expect(out).toContain("150");
  });
});
