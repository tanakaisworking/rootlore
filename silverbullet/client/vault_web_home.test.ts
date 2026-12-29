import { expect, test } from "vitest";
import { canSkipHomeCheck, escapeInline, renderHome } from "./vault_web_home.ts";

const commit = (title: string) => ({
  sha: "a".repeat(40),
  title,
  date: "2026-11-02T09:00:00Z",
  author: "bot",
});

test("renders a light text copy of the recent updates", () => {
  const md = renderHome([commit("AI: update notes")]);
  expect(md).toContain("## 最近の更新");
  expect(md).toContain("- AI: update notes");
  expect(md).toContain("bot");
  expect(renderHome([])).toContain("更新履歴はまだありません");
});

test("commit messages cannot inject links or html", () => {
  const md = renderHome([commit("see [[secret]] <img src=x> `code`")]);
  expect(md).not.toContain("[[secret]]");
  expect(md).toContain("\\<img");
  expect(escapeInline("a*b")).toBe("a\\*b");
});

test("skips the GitHub check only for the app's home when no note has that name and the file list is loaded", () => {
  const files = new Set(["a.md", "b/c.md"]);
  const has = (name: string) => files.has(name + ".md");
  expect(canSkipHomeCheck("ホーム", "ホーム", true, has)).toBe(true);
  // 一覧が出そろうまでは、いつもどおり確かめる
  expect(canSkipHomeCheck("ホーム", "ホーム", false, has)).toBe(false);
  // 同じ名前のノートがあれば、そのノートを読む（同期のたびに作り直される一覧を見る）
  files.add("ホーム.md");
  expect(canSkipHomeCheck("ホーム", "ホーム", true, has)).toBe(false);
  // ほかのページは、これまでどおり確かめる
  expect(canSkipHomeCheck("a", "ホーム", true, has)).toBe(false);
});
