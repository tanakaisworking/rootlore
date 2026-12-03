import { Compartment, EditorState } from "@codemirror/state";
import { expect, test } from "vitest";
import { isCursorInRange, showsMarkdownSource } from "./codemirror/util.ts";

test("Markdown stays rendered after moving the caret or selecting text in read-only mode", () => {
  const mode = new Compartment();
  const range: [number, number] = [0, 10];
  const client = {
    ui: { viewState: { uiOptions: { markdownSyntaxRendering: true } } },
  } as Parameters<typeof showsMarkdownSource>[1];

  let state = EditorState.create({
    doc: "## Heading",
    extensions: [mode.of(EditorState.readOnly.of(true))],
  });
  state = state.update({ selection: { anchor: 4 } }).state;
  expect(isCursorInRange(state, range)).toBe(false);
  state = state.update({ selection: { anchor: 2, head: 7 } }).state;
  expect(isCursorInRange(state, range)).toBe(false);
  expect(showsMarkdownSource(state, client)).toBe(false);

  state = state.update({ effects: mode.reconfigure(EditorState.readOnly.of(false)) }).state;
  expect(isCursorInRange(state, range)).toBe(true);
  expect(showsMarkdownSource(state, client)).toBe(true);

  state = state.update({ effects: mode.reconfigure(EditorState.readOnly.of(true)) }).state;
  expect(isCursorInRange(state, range)).toBe(false);
  expect(showsMarkdownSource(state, client)).toBe(false);
});
