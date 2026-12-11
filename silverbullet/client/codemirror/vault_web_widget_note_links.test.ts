// 表・埋め込みの中のノートのリンク（widget_util.ts の a[data-note-path]）を確かめる。
import { BasenameIndex } from "@silverbulletmd/silverbullet/lib/resolve_path";
import { expect, test, vi } from "vitest";
import type { Client } from "../client.ts";
import { attachWidgetEventHandlers } from "./widget_util.ts";

// No DOM in this vitest run: a stand-in that answers the selectors used.
function fakeAnchor(path: string) {
  const listeners: Record<string, (e: any) => void> = {};
  return {
    listeners,
    dataset: {},
    getAttribute: (name: string) => (name === "data-note-path" ? path : null),
    addEventListener: (type: string, fn: (e: any) => void) => {
      listeners[type] = fn;
    },
  };
}

function setup(path: string) {
  const anchor = fakeAnchor(path);
  const div = {
    dataset: {},
    addEventListener: () => {},
    querySelector: () => null,
    querySelectorAll: (selector: string) =>
      selector === "a[data-note-path]" ? [anchor] : [],
  };
  const files = new BasenameIndex();
  files.rebuild(["2_Areas/sample/note.md"]);
  const client = {
    navigate: vi.fn(async () => {}),
    clientSystem: { allKnownFiles: files },
  };
  attachWidgetEventHandlers(div as any, client as unknown as Client);
  const click = (extra: Record<string, unknown> = {}) => {
    const event = {
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn(),
      ...extra,
    };
    anchor.listeners.click(event);
    return event;
  };
  return { client, click };
}

test("a note link in a table opens the note, without the table's own click", () => {
  const { client, click } = setup("2_Areas/sample/note.md");
  const event = click({ metaKey: true });
  expect(client.navigate).toHaveBeenCalledWith(
    { path: "2_Areas/sample/note.md" },
    false,
    true,
  );
  // The table would otherwise move the cursor into its source.
  expect(event.stopPropagation).toHaveBeenCalled();
  expect(event.preventDefault).toHaveBeenCalled();
});

test("Alt-click leaves the link to edit the table source", () => {
  const { client, click } = setup("2_Areas/sample/note.md");
  const event = click({ altKey: true });
  expect(client.navigate).not.toHaveBeenCalled();
  expect(event.preventDefault).not.toHaveBeenCalled();
});

test("a path that is not a known file goes nowhere (note HTML can set it)", () => {
  const { client, click } = setup("2_Areas/sample/other.md");
  const event = click();
  expect(client.navigate).not.toHaveBeenCalled();
  expect(event.preventDefault).toHaveBeenCalled();
});
