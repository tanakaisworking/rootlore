import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (name: string) => readFileSync(new URL(name, import.meta.url), "utf8");

describe("知識マップの置き場所", () => {
  const home = read("./vault_web_home_view.tsx");
  const stats = read("./vault_web_stats_view.tsx");

  it("ホームには知識マップを描かない", () => {
    expect(home).not.toContain("<KnowledgeMap");
  });

  it("統計では知識マップがいちばん上（人とAIの書き分けより前）にある", () => {
    const map = stats.indexOf("<KnowledgeMap");
    const writers = stats.indexOf("人とAIの書き分け");
    expect(map).toBeGreaterThan(-1);
    expect(map).toBeLessThan(writers);
  });

  it("統計は追加の取得をせず、ホームと同じ ensureHomeData で供給する", () => {
    expect(stats).toContain("ensureHomeData()");
    expect(stats).toContain("version={state.version}");
    expect(stats).toContain("growth={state.growth}");
  });
});
