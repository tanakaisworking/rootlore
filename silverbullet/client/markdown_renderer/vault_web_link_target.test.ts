import { BasenameIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import { expect, test } from "vitest";
import { parse } from "../markdown_parser/parse_tree.ts";
import { extendedMarkdownLanguage } from "../markdown_parser/parser.ts";
import { renderMarkdownToHtml } from "./markdown_render.ts";
import {
  inlineCodeLinkTarget,
  vaultPathTarget,
  webUrlTarget,
} from "./vault_web_link_target.ts";

function files(...paths: string[]) {
  const index = new BasenameIndex();
  index.rebuild(paths);
  return index;
}

const space = files(
  "2_Areas/sample/note.md",
  "3_Resources/メモ/会議 メモ.md",
  "README.md",
  "index.md",
  "2_Areas/sample/diagram.png",
  "2_Areas/sample/a#b.md",
);

test("an http(s) URL alone links", () => {
  expect(webUrlTarget("https://example.com/share/ar5INQ")).toBe(
    "https://example.com/share/ar5INQ",
  );
  expect(webUrlTarget("http://example.com")).toBe("http://example.com");
  expect(webUrlTarget("HTTPS://example.com/a?b=c#d")).toBe(
    "HTTPS://example.com/a?b=c#d",
  );
});

test.each([
  "javascript:alert(1)",
  "data:text/html,x",
  "file:///etc/passwd",
  "ftp://example.com",
  "curl https://example.com",
  "https://example.com and more",
  "https://",
  "see https://example.com",
  "",
])("%j never links as a URL", (text) => {
  expect(webUrlTarget(text)).toBeNull();
  expect(inlineCodeLinkTarget(text, space)).toBeNull();
});

test("a path that names a file in the space links, with or without .md", () => {
  expect(vaultPathTarget("2_Areas/sample/note.md", space)).toBe(
    "2_Areas/sample/note.md",
  );
  expect(vaultPathTarget("2_Areas/sample/note", space)).toBe(
    "2_Areas/sample/note.md",
  );
  expect(vaultPathTarget("3_Resources/メモ/会議 メモ", space)).toBe(
    "3_Resources/メモ/会議 メモ.md",
  );
  expect(vaultPathTarget("3_Resources/メモ/会議 メモ.md", space)).toBe(
    "3_Resources/メモ/会議 メモ.md",
  );
  expect(vaultPathTarget("README.md", space)).toBe("README.md");
  expect(vaultPathTarget("2_Areas/sample/diagram.png", space)).toBe(
    "2_Areas/sample/diagram.png",
  );
});

test.each([
  // outside the space
  "/Users/sample/2_Areas/sample/note.md",
  "C:\\notes\\2_Areas\\sample\\note.md",
  "~/2_Areas/sample/note.md",
  "/2_Areas/sample/note.md",
  // not there
  "2_Areas/sample/missing.md",
  "2_Areas/sample",
  "2_areas/sample/note.md",
  // a bare word is not a path, even when such a page exists
  "index",
  "README",
  // a ref cannot carry it
  "2_Areas/sample/a#b.md",
  // command fragments
  "cat 2_Areas/sample/note.md",
])("%j stays plain code", (text) => {
  expect(vaultPathTarget(text, space)).toBeNull();
  expect(inlineCodeLinkTarget(text, space)).toBeNull();
});

test("inline code text is trimmed the way code spans are, then classified", () => {
  expect(inlineCodeLinkTarget(" https://example.com ", space)).toEqual({
    kind: "url",
    url: "https://example.com",
  });
  expect(inlineCodeLinkTarget("2_Areas/sample/note", space)).toEqual({
    kind: "path",
    path: "2_Areas/sample/note.md",
  });
  // Without a file list, paths do not link (nothing to check them against).
  expect(inlineCodeLinkTarget("2_Areas/sample/note", undefined)).toBeNull();
});

test("tables and embeds render the same links (HTML renderer)", () => {
  const render = (md: string, knownFiles = space) =>
    renderMarkdownToHtml(parse(extendedMarkdownLanguage, md), { knownFiles });
  expect(render("`https://example.com/x`")).toContain(
    '<a href="https://example.com/x" target="_blank"><code class="sb-code">https://example.com/x</code></a>',
  );
  const note = render("`3_Resources/メモ/会議 メモ`");
  expect(note).toContain('data-note-path="3_Resources/メモ/会議 メモ.md"');
  expect(note).toContain(
    '<code class="sb-code">3_Resources/メモ/会議 メモ</code>',
  );
  for (const md of [
    "`javascript:alert(1)`",
    "`curl https://example.com`",
    "`/Users/sample/2_Areas/sample/note.md`",
    "`2_Areas/sample/missing.md`",
  ]) {
    expect(render(md)).not.toContain("<a");
  }
  // Without a file list (e.g. a renderer that has none), paths stay code.
  expect(
    renderMarkdownToHtml(
      parse(extendedMarkdownLanguage, "`2_Areas/sample/note`"),
    ),
  ).not.toContain("<a");
  // Code that is the text of a markdown link keeps the author's target only.
  const titled = render("[`2_Areas/sample/note.md`](https://example.net/doc)");
  expect(titled).not.toContain("data-note-path");
  expect(titled.match(/<a /g)).toHaveLength(1);
});
