import { expect, test } from "vitest";
import { baseRadius, buildKnowledgeMap, folderId, isTmp } from "./vault_web_knowledge_map.ts";
import { islandLayout } from "./vault_web_knowledge_map_layout.ts";

const build = (names: string[], hub?: string) =>
  buildKnowledgeMap(
    names.map((name) => ({ name, tags: ["page"] })),
    hub ? names.map((name) => ({ page: name, to: hub, toTag: "page", kind: "link" })) : [],
  ).nodes;

const many = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => prefix + "n" + i);

/** 点がどれも自分の島の中にあり、子の島が親の中にあり、点どうし・島どうしが重ならない */
function check(nodes: ReturnType<typeof build>) {
  const { positions, islands } = islandLayout(nodes, 1.7);
  const byFolder = new Map(islands.map((i) => [i.folder, i]));
  const dots = nodes.map((n) => ({ ...positions.get(n.id)!, r: baseRadius(n.degree), folder: n.folder }));
  for (const d of dots) {
    const island = byFolder.get(d.folder)!;
    expect(Math.hypot(d.x - island.x, d.y - island.y) + d.r).toBeLessThanOrEqual(island.r + 0.01);
  }
  for (const i of islands) {
    if (i.folder) dots.push({ ...positions.get(folderId(i.folder))!, r: 7, folder: i.folder });
    if (i.depth > 1) {
      const parent = byFolder.get(i.folder.split("/").slice(0, -1).join("/"))!;
      expect(Math.hypot(i.x - parent.x, i.y - parent.y) + i.r).toBeLessThanOrEqual(parent.r + 0.01);
    }
    for (const j of islands) {
      if (i === j || i.depth !== j.depth) continue;
      expect(Math.hypot(i.x - j.x, i.y - j.y)).toBeGreaterThanOrEqual(i.r + j.r);
    }
  }
  let overlaps = 0;
  dots.forEach((a, i) => {
    for (const b of dots.slice(0, i)) {
      if (Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r) overlaps++;
    }
  });
  expect(overlaps).toBe(0);
  return islands;
}

test("puts notes inside their folder's island and child islands inside the parent", () => {
  const islands = check(
    build(
      [...many("A/", 30), ...many("A/B/", 12), ...many("A/B/C/D/E/", 3), ...many("Z/", 5), "inbox"],
      "A/n0",
    ),
  );
  expect(islands.map((i) => i.folder).sort()).toEqual([
    "", "A", "A/B", "A/B/C", "A/B/C/D", "A/B/C/D/E", "Z",
  ]);
});

test("a thousand notes in one folder, no folders at all, or a single note do not overlap", () => {
  check(build([...many("big/", 1000), ...many("small/", 2)], "big/n0"));
  check(build(many("", 400)));
  check(build(Array.from({ length: 200 }, (_, i) => many("daily/d" + i + "/", 1 + (i % 7))).flat()));
  check(build(["only"]));
});

test("places the same notes at the same spot whatever order the index returns", () => {
  const names = [...many("A/", 20), ...many("B/C/", 20), "x"];
  const at = (list: string[]) =>
    [...islandLayout(build(list)).positions].sort(([a], [b]) => (a < b ? -1 : 1));
  expect(at([...names].reverse())).toEqual(at(names));
});

test("lays out thousands of notes and a thousand folders quickly", () => {
  const folders = Array.from({ length: 1000 }, (_, i) => "daily/d" + i + "/note");
  const nodes = build([...many("main/log/", 3000), ...folders]);
  const start = performance.now();
  islandLayout(nodes);
  expect(performance.now() - start).toBeLessThan(5000);
});

test("tmp at any depth is a temporary folder", () => {
  expect(["tmp", "a/tmp", "tmp/x", "tmpfiles", ""].map(isTmp)).toEqual([true, true, true, false, false]);
});
