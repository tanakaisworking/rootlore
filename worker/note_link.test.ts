import { expect, test } from "vitest";
import table from "../cli/src/linkable_cases.txt?raw";
import { DEFAULT_WEB_URL, linkable, noteWebUrl } from "./note_link";

// 例は CLI（cli/src/linkable.rs）と画面（silverbullet/client/vault_web_page_link.test.ts）と同じファイル
const cases = table
  .split("\n")
  .filter((line) => line && !line.startsWith("#"))
  .map((line) => line.split("\t") as [string, string]);

test("follows the cases shared with the CLI", () => {
  expect(cases.length).toBeGreaterThan(30);
  for (const [expected, path] of cases) expect(linkable(path), path).toBe(expected === "ok");
});

test("refuses control characters and overlong paths", () => {
  for (const path of ["a\nb.md", "a\tb.md", "a\0b.md", "a\u007fb.md", "a\u0085b.md"]) expect(linkable(path), JSON.stringify(path)).toBe(false);
  expect(linkable("a".repeat(1021) + ".md")).toBe(true);
  expect(linkable("a".repeat(1022) + ".md")).toBe(false);
  // 長さは UTF-8 のバイト数（Rust の str::len と同じ）
  expect(linkable("あ".repeat(340) + ".md")).toBe(true);
  expect(linkable("あ".repeat(341) + ".md")).toBe(false);
});

test("builds the same URL as the CLI", () => {
  // cli/src/main.rs の link_tests と同じ入力と出力
  expect(noteWebUrl("https://rootlore.app", "2_Areas/会社/事業 計画?100%+A&B=C.md")).toBe(
    "https://rootlore.app/v/2_Areas/%E4%BC%9A%E7%A4%BE/%E4%BA%8B%E6%A5%AD%20%E8%A8%88%E7%94%BB%3F100%25%2BA%26B%3DC",
  );
  expect(noteWebUrl("https://rootlore.app", "it's (a) note!.md")).toBe("https://rootlore.app/v/it%27s%20%28a%29%20note%21");
});

test("uses production by default and takes an override without a trailing slash", () => {
  expect(DEFAULT_WEB_URL).toBe("https://rootlore.app");
  expect(noteWebUrl(undefined, "INDEX.md")).toBe("https://rootlore.app/v/INDEX");
  expect(noteWebUrl("", "INDEX.md")).toBe("https://rootlore.app/v/INDEX");
  expect(noteWebUrl("http://127.0.0.1:8790/", "日記/メモ.md")).toBe("http://127.0.0.1:8790/v/%E6%97%A5%E8%A8%98/%E3%83%A1%E3%83%A2");
});

test("gives no URL to a name the screen would read as another page", () => {
  expect(noteWebUrl(undefined, "a#b.md")).toBeNull();
  expect(noteWebUrl(undefined, "api/x.md")).toBeNull();
  expect(noteWebUrl(undefined, "メモ.2024.md")).toBeNull();
});
