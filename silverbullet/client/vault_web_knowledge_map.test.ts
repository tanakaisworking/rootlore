import { expect, test } from "vitest";
import { buildGrowth, folderSizes } from "./vault_web_growth.ts";
import {
  buildKnowledgeMap,
  folderBranches,
  knowledgeMapNodeRadius,
  mapFolderColors,
  mapModes,
  readMapMode,
  writeMapMode,
} from "./vault_web_knowledge_map.ts";

test("dots remain visible and connected notes stand out when fitting thousands of notes", () => {
  for (const scale of [0.005, 0.05, 0.5, 1, 4]) {
    expect(knowledgeMapNodeRadius(0, scale) * scale).toBeGreaterThanOrEqual(1.5);
    expect(knowledgeMapNodeRadius(1, scale) * scale).toBeGreaterThanOrEqual(2.5);
    expect(knowledgeMapNodeRadius(9, scale)).toBeGreaterThanOrEqual(Math.sqrt(10) * 3);
  }
});

const page = (name: string, tags: string[] = ["page"]) => ({ name, tags });
const link = (from: string, to: string, kind = "link") => ({ page: from, to, toTag: "page", kind });

test("connects notes, resolving short links by note name", () => {
  const { nodes, links } = buildKnowledgeMap(
    [page("Projects/plan"), page("Ideas/plan"), page("Projects/goal"), page("inbox")],
    [
      link("inbox", "goal"), // 名前が1つだけ → Projects/goal
      link("inbox", "plan"), // 名前が2つ → つながない
      link("inbox", "Projects/plan#見出し"),
    ],
  );
  expect(links).toEqual([
    { source: "inbox", target: "Projects/goal" },
    { source: "inbox", target: "Projects/plan" },
  ]);
  expect(nodes.find((n) => n.id === "inbox")).toEqual({
    id: "inbox",
    label: "inbox",
    degree: 2,
    folder: "",
    bytes: 0,
  });
  expect(nodes.find((n) => n.id === "Projects/plan")!.folder).toBe("Projects");
  expect(nodes.find((n) => n.id === "Ideas/plan")!.degree).toBe(0);
});

test("counts a link in both directions once and ignores self links and co-mentions", () => {
  const { links } = buildKnowledgeMap(
    [page("a"), page("b")],
    [link("a", "b"), link("b", "a"), link("a", "a"), link("a", "b", "co-mention")],
  );
  expect(links).toHaveLength(1);
});

test("leaves out bundled pages, templates, meta pages and links to files", () => {
  const { nodes, links } = buildKnowledgeMap(
    [page("a"), page("Library/Std/Config"), page("tpl", ["template"]), page("m", ["meta/x"])],
    [link("a", "Library/Std/Config"), link("a", "tpl"), { page: "a", to: "img.png", toTag: "document", kind: "link" }],
  );
  expect(nodes.map((n) => n.id)).toEqual(["a"]);
  expect(links).toEqual([]);
});

test("folder branches go from parent to child folder and from a folder to its own notes only", () => {
  const { nodes } = buildKnowledgeMap([page("A/B/x"), page("A/B/y"), page("A"), page("top")], []);
  // ノートの A とフォルダの A/ は別の点。フォルダの外のノートには枝がない。x と y は結ばない
  expect(folderBranches(nodes)).toEqual([
    { source: "A/", target: "A/B/" },
    { source: "A/B/", target: "A/B/x" },
    { source: "A/B/", target: "A/B/y" },
  ]);
});

test("remembers the last mode, and falls back to Both", () => {
  const saved = new Map<string, string>();
  const store = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
  };
  expect(readMapMode(store)).toBe("both");
  for (const mode of mapModes) {
    writeMapMode(store, mode);
    expect(readMapMode(store)).toBe(mode);
  }
  for (const key of saved.keys()) saved.set(key, "unknown");
  expect(readMapMode(store)).toBe("both");
  expect(readMapMode(undefined)).toBe("both");
  const blocked = () => {
    throw new Error("blocked");
  };
  expect(readMapMode({ getItem: blocked })).toBe("both");
  expect(() => writeMapMode({ setItem: blocked }, "links")).not.toThrow();
});

test("folders get the same colors as the growth chart, before and after it loads", () => {
  const files = [["B/x", 50], ["A/a/y", 30], ["A/z", 40], ["top", 10]] as const;
  const { nodes } = buildKnowledgeMap(files.map(([name, size]) => ({ ...page(name), size })), []);
  const tree = files.map(([name, size]) => ({ path: name + ".md", type: "blob", size }));
  const growth = buildGrowth([{ time: 1, folders: folderSizes(tree) }]);
  expect(mapFolderColors(nodes, undefined)).toEqual(["A", "B", ""]);
  expect(mapFolderColors(nodes, growth)).toEqual(["A", "B", ""]);
  // 食い違うとき（索引が古いなど）は、画面に出ている「成長の記録」に合わせる
  const older = buildGrowth([{ time: 1, folders: new Map([["B", { bytes: 9, notes: 1 }], ["A", { bytes: 1, notes: 1 }]]) }]);
  expect(mapFolderColors(nodes, older)).toEqual(["B", "A"]);
});
