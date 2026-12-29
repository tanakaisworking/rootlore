import { describe, expect, test } from "vitest";
import table from "../docs/provenance_cases.txt?raw";
import {
  actorFromClientName,
  cleanActor,
  cleanModel,
  isVia,
  parseProvenance,
  parseTrailers,
  trailerLines,
  withTrailers,
} from "./provenance";

// docs/provenance_cases.txt は CLI（provenance.rs）とデスクトップ（direct_write.rs）の cargo test も読む。3者がこの表と一致する
function decode(text: string): string {
  return text
    .replace(/\{(.)\*(\d+)\}/gu, (_, ch: string, n: string) => ch.repeat(Number(n)))
    .replace(/\\(?:(n|r|t|0)|x([0-9a-f]{2})|u([0-9a-f]{4}))/g, (_, c: string | undefined, x: string | undefined, u: string | undefined) =>
      c ? ({ n: "\n", r: "\r", t: "\t", "0": "\0" })[c]! : String.fromCharCode(parseInt((x ?? u)!, 16)),
    );
}

const cases = table
  .split("\n")
  .filter((line) => line !== "" && !line.startsWith("#"))
  .map((line) => line.split("\t"))
  .map(([kind, verdict, value, expected]) => ({ kind: kind!, ok: verdict === "ok", value: decode(value!), expected: expected === undefined ? undefined : decode(expected) }));

test("the shared case table has every kind", () => {
  expect(cases.length).toBeGreaterThan(30);
  for (const kind of ["actor", "model", "via"]) expect(cases.some((c) => c.kind === kind && c.ok)).toBe(true);
  for (const kind of ["actor", "model", "via"]) expect(cases.some((c) => c.kind === kind && !c.ok)).toBe(true);
});

describe("shared cases", () => {
  for (const c of cases) {
    test(`${c.kind} ${c.ok ? "ok" : "no"} ${JSON.stringify(c.value).slice(0, 30)}`, () => {
      if (c.kind === "actor") expect(cleanActor(c.value)).toBe(c.ok ? c.expected : undefined);
      if (c.kind === "model") expect(cleanModel(c.value)).toBe(c.ok ? c.expected : undefined);
      if (c.kind === "via") expect(isVia(c.value)).toBe(c.ok);
    });
  }
});

describe("parseProvenance", () => {
  test("web, app and obsidian-sync are always a human with no model", () => {
    for (const via of ["web", "app", "obsidian-sync"]) {
      expect(parseProvenance({ via, actor: "Claude", model: "gpt-6" })).toEqual({ via, actor: "human" });
    }
  });
  test("cli keeps a valid actor and model and drops invalid ones", () => {
    expect(parseProvenance({ via: "cli", actor: "コード工場長", model: "claude-opus-5-6" })).toEqual({ via: "cli", actor: "コード工場長", model: "claude-opus-5-6" });
    expect(parseProvenance({ via: "cli", actor: "a\nRootlore-Via: mcp", model: "x;y" })).toEqual({ via: "cli" });
    expect(parseProvenance({ via: "cli" })).toEqual({ via: "cli" });
  });
  test("mcp cannot be claimed by a request body", () => {
    expect(parseProvenance({ via: "mcp", actor: "x" })).toBeUndefined();
    expect(parseProvenance({ via: "mcp", actor: "x" }, { allowMcp: true })).toEqual({ via: "mcp", actor: "x" });
  });
  test("anything else gives no provenance", () => {
    for (const input of [undefined, null, "web", 1, {}, { via: "other" }, { via: 3 }]) expect(parseProvenance(input)).toBeUndefined();
  });
});

test("lone surrogates are refused (the case table cannot spell them, and Rust strings cannot hold them)", () => {
  expect(cleanActor("a\ud800b")).toBeUndefined();
  expect(cleanActor("a\udc00")).toBeUndefined();
  expect(cleanActor("a😀b")).toBe("a😀b");
  expect(cleanModel("m\ud800")).toBeUndefined();
});

test("actorFromClientName cleans a registered app name", () => {
  expect(actorFromClientName("Claude Code")).toBe("Claude Code");
  expect(actorFromClientName("a\nb")).toBe("a b");
  expect(Array.from(actorFromClientName("x".repeat(100))!)).toHaveLength(64);
  expect(actorFromClientName("   ")).toBeUndefined();
  expect(actorFromClientName(undefined)).toBeUndefined();
});

describe("trailers", () => {
  test("are added after a blank line, in a fixed order", () => {
    expect(trailerLines({ via: "mcp", model: "m", actor: "a" })).toEqual(["Rootlore-Via: mcp", "Rootlore-Actor: a", "Rootlore-Model: m"]);
    expect(withTrailers("Rootlore: メモ\n\nメモ.md", { via: "web", actor: "human" })).toBe("Rootlore: メモ\n\nメモ.md\n\nRootlore-Via: web\nRootlore-Actor: human");
    expect(withTrailers("Rootlore: Delete a.md", { via: "obsidian-sync", actor: "human" })).toBe("Rootlore: Delete a.md\n\nRootlore-Via: obsidian-sync\nRootlore-Actor: human");
  });
  test("leave the message alone when there is no provenance", () => {
    expect(withTrailers("Rootlore: メモ\n\nメモ.md", undefined)).toBe("Rootlore: メモ\n\nメモ.md");
  });
  test("can be read back from a commit message", () => {
    const provenance = { via: "mcp" as const, actor: "Claude Code", model: "claude-opus-5-6" };
    expect(parseTrailers(withTrailers("Rootlore: メモ (MCP)\n\nメモ.md", provenance))).toEqual(provenance);
    expect(parseTrailers("Rootlore: メモ\n\nメモ.md")).toBeUndefined();
    expect(parseTrailers("Rootlore: メモ\n\nRootlore-Via: nope")).toBeUndefined();
    expect(parseTrailers("Rootlore: メモ\n\nRootlore-Via: web\nRootlore-Via: cli")).toBeUndefined();
    expect(parseTrailers("Rootlore: メモ\n\nRootlore-Via: web\nSigned-off-by: x")).toBeUndefined();
  });
});
