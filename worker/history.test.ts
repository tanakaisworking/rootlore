import { describe, expect, test } from "vitest";
import { historyEntry, lastEdit, parseHistory } from "./history";

const node = (message: string, extra: Record<string, unknown> = {}) => ({
  oid: "a".repeat(40),
  committedDate: "2026-12-30T01:02:03Z",
  message,
  author: { name: "Taro", user: { login: "taro" } },
  ...extra,
});

describe("historyEntry", () => {
  test("reads the trailers and the first line of the message", () => {
    expect(historyEntry(node("Rootlore: メモ\n\nメモ.md\n\nRootlore-Via: mcp\nRootlore-Actor: Claude\nRootlore-Model: claude-opus-5-6"))).toEqual({
      commit: "a".repeat(40),
      date: "2026-12-30T01:02:03Z",
      headline: "Rootlore: メモ",
      author: "Taro",
      via: "mcp",
      actor: "Claude",
      model: "claude-opus-5-6",
    });
  });

  test("an old commit without trailers has only the author and the date", () => {
    expect(historyEntry(node("fix typo"))).toEqual({ commit: "a".repeat(40), date: "2026-12-30T01:02:03Z", headline: "fix typo", author: "Taro" });
  });

  test("falls back to the login when the author has no name, and to nothing when there is neither", () => {
    expect(historyEntry(node("x", { author: { name: " ", user: { login: "taro" } } }))?.author).toBe("taro");
    expect(historyEntry(node("x", { author: null }))?.author).toBeUndefined();
  });

  test("drops trailer values that are not valid", () => {
    const entry = historyEntry(node("x\n\nRootlore-Via: web\nRootlore-Actor: human\nRootlore-Model: bad\u202Emodel"));
    expect(entry).toMatchObject({ via: "web", actor: "human" });
    expect(entry?.model).toBeUndefined();
  });

  test("skips nodes without an id or a date", () => {
    expect(historyEntry({ message: "x" })).toBeUndefined();
  });
});

describe("parseHistory", () => {
  const response = (nodes: unknown) => ({ data: { repository: { object: { history: { nodes } } } } });

  test("lists the commits newest first as GitHub returned them", () => {
    const entries = parseHistory(response([node("one"), node("two", { oid: "b".repeat(40) })]))!;
    expect(entries.map((e) => e.headline)).toEqual(["one", "two"]);
    expect(lastEdit(entries)).toEqual({ commit: "a".repeat(40), date: "2026-12-30T01:02:03Z", author: "Taro" });
  });

  test("an empty history is an empty list; an unreadable answer is undefined", () => {
    expect(parseHistory(response([]))).toEqual([]);
    expect(lastEdit([])).toBeUndefined();
    expect(parseHistory({ data: { repository: { object: null } } })).toBeUndefined();
    expect(parseHistory({ errors: [{ type: "RATE_LIMITED" }] })).toBeUndefined();
    expect(parseHistory(null)).toBeUndefined();
  });
});
