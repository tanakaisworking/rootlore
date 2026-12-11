import { EditorState } from "@codemirror/state";
import type { DecorationSet } from "@codemirror/view";
import { BasenameIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import { afterEach, expect, test, vi } from "vitest";
import { extendedMarkdownLanguage } from "../markdown_parser/parser.ts";
import { followNoteLink, noteLinkPlugin } from "./vault_web_note_links.ts";

const space = new BasenameIndex();
space.rebuild(["2_Areas/sample/note.md", "3_Resources/メモ/会議 メモ.md"]);

type Link = { text: string; attributes: Record<string, string> };

function links(
  doc: string,
  options: { cursor?: number; readOnly?: boolean } = {},
) {
  const plugin = noteLinkPlugin(() => space);
  const state = EditorState.create({
    doc,
    selection: { anchor: options.cursor ?? doc.length },
    extensions: [
      extendedMarkdownLanguage,
      EditorState.readOnly.of(options.readOnly ?? false),
      plugin,
    ],
  });
  const found: Link[] = [];
  (state.field(plugin) as DecorationSet).between(
    0,
    doc.length,
    (from, to, d) => {
      found.push({ text: doc.slice(from, to), attributes: d.spec.attributes });
    },
  );
  return found;
}

// Ends every sample with a line the cursor can sit on, away from the links.
const end = "\n\nend";

test("inline code holding only a URL becomes a link to it", () => {
  expect(links("See `https://example.com/share/ar5INQ` now" + end)).toEqual([
    {
      text: "https://example.com/share/ar5INQ",
      attributes: {
        href: "https://example.com/share/ar5INQ",
        "data-sb-note-link": "url",
      },
    },
  ]);
  expect(links("`http://example.com`" + end)).toHaveLength(1);
});

test("a naked URL becomes a link, so it reads as one and a tap can open it", () => {
  expect(links("Open https://example.com/a?b=c today" + end)).toEqual([
    {
      text: "https://example.com/a?b=c",
      attributes: {
        href: "https://example.com/a?b=c",
        "data-sb-note-link": "url",
      },
    },
  ]);
});

test("inline code naming a note in the space links to that note", () => {
  const found = links(
    "`2_Areas/sample/note.md` and `2_Areas/sample/note` and `3_Resources/メモ/会議 メモ`" +
      end,
  );
  expect(found.map((l) => l.attributes["data-note-path"])).toEqual([
    "2_Areas/sample/note.md",
    "2_Areas/sample/note.md",
    "3_Resources/メモ/会議 メモ.md",
  ]);
  expect(found[2].attributes.href).toBe(
    "3_Resources/%E3%83%A1%E3%83%A2/%E4%BC%9A%E8%AD%B0%20%E3%83%A1%E3%83%A2",
  );
});

test.each([
  ["a dangerous scheme", "`javascript:alert(1)`"],
  ["a data URL", "`data:text/html,x`"],
  ["a command", "`curl https://example.com`"],
  [
    "a fenced code block",
    "```\nhttps://example.com\n2_Areas/sample/note.md\n```",
  ],
  ["a path outside the space", "`/Users/sample/2_Areas/sample/note.md`"],
  ["a path that does not exist", "`2_Areas/sample/missing.md`"],
  [
    "a URL already inside a markdown link",
    "[https://example.com](https://example.org)",
  ],
])("%s does not link", (_, doc) => {
  expect(links(doc + end)).toEqual([]);
});

test("the cursor inside a link shows its raw text for editing", () => {
  const doc = "`https://example.com` https://example.org" + end;
  expect(links(doc, { cursor: 5 }).map((l) => l.text)).toEqual([
    "https://example.org",
  ]);
  expect(links(doc, { cursor: 25 }).map((l) => l.text)).toEqual([
    "https://example.com",
  ]);
  // Reading: there is no cursor to edit with, so links stay links.
  expect(links(doc, { cursor: 5, readOnly: true })).toHaveLength(2);
});

class FakeElement {
  classList: { contains: (c: string) => boolean };
  constructor(
    private attrs: Record<string, string>,
    classes: string[] = [],
    private parent: FakeElement | null = null,
    private tag = "a",
  ) {
    this.classList = { contains: (c) => classes.includes(c) };
  }
  closest(selector: string): FakeElement | null {
    if (this.tag === selector) return this;
    return this.parent?.closest(selector) ?? null;
  }
  getAttribute(name: string) {
    return this.attrs[name] ?? null;
  }
  hasAttribute(name: string) {
    return name in this.attrs;
  }
}

afterEach(() => vi.unstubAllGlobals());

function fakeClient() {
  return {
    openUrl: vi.fn(),
    navigate: vi.fn(async () => {}),
    clientSystem: { allKnownFiles: space },
  };
}

test("following a URL link opens the page within the same event", () => {
  vi.stubGlobal("Element", FakeElement);
  const client = fakeClient();
  const anchor = new FakeElement(
    { href: "https://example.com/x", "data-sb-note-link": "url" },
    ["sb-link", "sb-note-link"],
  );
  // The tap lands on the code text inside the anchor.
  const inner = new FakeElement({}, ["sb-code"], anchor, "span");
  expect(followNoteLink(client as any, inner as any, false)).toBe(true);
  expect(client.openUrl).toHaveBeenCalledWith("https://example.com/x");
  expect(client.navigate).not.toHaveBeenCalled();
});

test("following a note path link navigates inside the app", () => {
  vi.stubGlobal("Element", FakeElement);
  const client = fakeClient();
  const anchor = new FakeElement(
    {
      href: "2_Areas/sample/note",
      "data-sb-note-link": "path",
      "data-note-path": "2_Areas/sample/note.md",
    },
    ["sb-link"],
  );
  expect(followNoteLink(client as any, anchor as any, true)).toBe(true);
  expect(client.navigate).toHaveBeenCalledWith(
    { path: "2_Areas/sample/note.md" },
    false,
    true,
  );
  expect(client.openUrl).not.toHaveBeenCalled();
});

test("a markdown link to an external page also opens within the event", () => {
  vi.stubGlobal("Element", FakeElement);
  const client = fakeClient();
  const anchor = new FakeElement({ href: "https://example.com" }, ["sb-link"]);
  expect(followNoteLink(client as any, anchor as any, false)).toBe(true);
  expect(client.openUrl).toHaveBeenCalledWith("https://example.com");
});

test.each([
  [
    "a local markdown link (the plug resolves it)",
    { href: "2_Areas/sample/note" },
    ["sb-link"],
  ],
  [
    "an unsafe href",
    { href: "javascript:alert(1)", "data-sb-note-link": "url" },
    ["sb-link"],
  ],
  ["an anchor this editor did not render", { href: "https://example.com" }, []],
  [
    "a path that is not a known file (note HTML can set any attribute)",
    {
      href: "x",
      "data-sb-note-link": "path",
      "data-note-path": "2_Areas/sample/other.md",
    },
    ["sb-link"],
  ],
])("%s is left to its existing route", (_, attrs, classes) => {
  vi.stubGlobal("Element", FakeElement);
  const client = fakeClient();
  const anchor = new FakeElement(attrs as Record<string, string>, classes);
  expect(followNoteLink(client as any, anchor as any, false)).toBe(false);
  expect(client.openUrl).not.toHaveBeenCalled();
  expect(client.navigate).not.toHaveBeenCalled();
});

test("text outside any anchor is left alone", () => {
  vi.stubGlobal("Element", FakeElement);
  const client = fakeClient();
  const span = new FakeElement({}, [], null, "span");
  expect(followNoteLink(client as any, span as any, false)).toBe(false);
  expect(followNoteLink(client as any, null, false)).toBe(false);
});
