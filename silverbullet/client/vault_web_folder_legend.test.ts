import { expect, test } from "vitest";
import { FOLDER_COLORS, folderColor, namedFolders, OTHER_COLOR } from "./vault_web_folder_legend.ts";

const sizes = (n: number): [string, number][] =>
  Array.from({ length: n }, (_, i) => [`F${i}`, 100 - i]);

test("the largest folders get their own colors and the rest share gray", () => {
  const named = namedFolders([...sizes(9), ["empty", 0]]);
  expect(named).toEqual(["F0", "F1", "F2", "F3", "F4", "F5"]);
  expect(folderColor(named, "F0")).toBe(FOLDER_COLORS[0]);
  expect(folderColor(named, "F8")).toBe(OTHER_COLOR);
  expect(folderColor(named, null)).toBe(OTHER_COLOR);
});

test("seven folders are all named, each with a different color", () => {
  const named = namedFolders(sizes(7));
  expect(new Set(named.map((f) => folderColor(named, f))).size).toBe(7);
  expect(named.map((f) => folderColor(named, f))).not.toContain(OTHER_COLOR);
});
