// editor_state.ts の click / touchend が、URL とノートのリンクをその操作の中で開くことを
// 実際のハンドラで確かめる（スマホでは、プラグを経由して後から開くとポップアップとして止められる）。
import { EditorView } from "@codemirror/view";
import { BasenameIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import { afterEach, expect, test, vi } from "vitest";
import type { Client } from "../client.ts";

vi.hoisted(() => {
  vi.stubGlobal("document", {
    documentElement: { style: {} },
    addEventListener: () => {},
  });
  vi.stubGlobal("navigator", { platform: "Linux", userAgent: "", vendor: "" });
});
vi.mock("../components/widget_sandbox_iframe.ts", () => ({}));

const { buildPageExtensions } = await import("./editor_state.ts");

class FakeElement {
  classList: { contains: (c: string) => boolean };
  constructor(
    private attrs: Record<string, string>,
    classes: string[] = [],
    private tag = "a",
  ) {
    this.classList = { contains: (c) => classes.includes(c) };
  }
  closest(selector: string): FakeElement | null {
    return this.tag === selector ? this : null;
  }
  getAttribute(name: string) {
    return this.attrs[name] ?? null;
  }
  hasAttribute(name: string) {
    return name in this.attrs;
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const files = new BasenameIndex();
files.rebuild(["2_Areas/sample/note.md"]);

function setup() {
  vi.stubGlobal("Element", FakeElement);
  const client = {
    ui: {
      viewState: { uiOptions: { markdownSyntaxRendering: true } },
      viewDispatch: vi.fn(),
    },
    bootConfig: { readOnly: false },
    config: { get: (_key: string, fallback: unknown) => fallback },
    clientSystem: {
      commandHook: { buildAllCommands: () => new Map() },
      slashCommandHook: { slashCommandCompleter: () => null },
      scriptsLoaded: false,
      allKnownFiles: files,
    },
    contentManager: { isDocumentEditor: () => false },
    editorComplete: () => null,
    currentPageMeta: () => undefined,
    currentName: () => "Notes/Test",
    isReadOnlyMode: () => false,
    focus: vi.fn(),
    reportError: vi.fn(),
    openUrl: vi.fn(),
    navigate: vi.fn(async () => {}),
    dispatchAppEvent: vi.fn(async () => {}),
    dispatchClickEvent: vi.fn(async () => {}),
  };
  const spy = vi.spyOn(EditorView, "domEventHandlers");
  buildPageExtensions(client as unknown as Client, "Example");
  const handlers = spy.mock.calls.find(([h]) => h.touchend)![0] as Record<
    string,
    (event: any, view: any) => void
  >;
  const view = {
    posAtCoords: () => 5,
    coordsAtPos: () => ({ left: 0 }),
    defaultCharacterWidth: 8,
  };
  return { client, handlers, view };
}

const urlLink = () =>
  new FakeElement(
    { href: "https://example.com/x", "data-sb-note-link": "url" },
    ["sb-link", "sb-note-link"],
  );
const pathLink = () =>
  new FakeElement(
    {
      href: "2_Areas/sample/note",
      "data-sb-note-link": "path",
      "data-note-path": "2_Areas/sample/note.md",
    },
    ["sb-link", "sb-note-link"],
  );

function pointer(target: FakeElement, extra: Record<string, unknown> = {}) {
  return {
    button: 0,
    clientX: 10,
    clientY: 10,
    x: 10,
    y: 10,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    target,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...extra,
  };
}

function touch(target: FakeElement) {
  return {
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    target,
    preventDefault: vi.fn(),
    changedTouches: { item: () => ({ clientX: 10, clientY: 10 }) },
  };
}

test("a click on a URL link opens it before the handler returns", () => {
  const { client, handlers, view } = setup();
  const event = pointer(urlLink());
  handlers.mousedown(event, view);
  handlers.click(event, view);
  expect(client.openUrl).toHaveBeenCalledWith("https://example.com/x");
  expect(event.preventDefault).toHaveBeenCalled();
  expect(client.dispatchAppEvent).not.toHaveBeenCalled();
});

test("a tap on a URL link opens it inside the tap, once", () => {
  const { client, handlers, view } = setup();
  const event = touch(urlLink());
  handlers.touchend(event, view);
  expect(client.openUrl).toHaveBeenCalledTimes(1);
  expect(client.openUrl).toHaveBeenCalledWith("https://example.com/x");
  expect(event.preventDefault).toHaveBeenCalled();
  expect(client.dispatchAppEvent).not.toHaveBeenCalled();
});

test("a tap on a note path link opens the note in the app", () => {
  const { client, handlers, view } = setup();
  handlers.touchend(touch(pathLink()), view);
  expect(client.navigate).toHaveBeenCalledWith(
    { path: "2_Areas/sample/note.md" },
    false,
    false,
  );
  expect(client.openUrl).not.toHaveBeenCalled();
});

test("Alt-click and drag release do not follow the link", () => {
  const { client, handlers, view } = setup();
  const alt = pointer(urlLink(), { altKey: true });
  handlers.mousedown(alt, view);
  handlers.click(alt, view);
  const dragEnd = pointer(urlLink());
  handlers.mousedown({ ...dragEnd, clientX: 100 }, view);
  handlers.click(dragEnd, view);
  expect(client.openUrl).not.toHaveBeenCalled();
  expect(client.navigate).not.toHaveBeenCalled();
});
