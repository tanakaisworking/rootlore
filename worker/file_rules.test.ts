import { describe, expect, test } from "vitest";
import table from "../docs/file_rules_cases.txt?raw";
import {
  classify,
  isEditablePath,
  isExcludedName,
  isWritablePath,
  MAX_BINARY_BYTES,
  MAX_REQUEST_BYTES,
  MAX_TEXT_BYTES,
  readLimitedText,
  type FileRule,
} from "./file_rules";

// docs/file_rules_cases.txt はデスクトップ（direct_write.rs の cargo test）も読む。両方がこの表と一致する
const cases = table
  .split("\n")
  .filter((line) => line.length > 0 && !line.startsWith("#"))
  .map((line) => {
    const [plain, obsidian, note, path] = line.split("\t");
    return { plain: plain!, obsidian: obsidian!, note: note!, path: path! };
  });

function label(rule: FileRule | null): string {
  if (!rule) return "no";
  if (rule.kind === "binary") return rule.maxBytes === MAX_BINARY_BYTES ? "binary" : "binary?";
  return rule.maxBytes === MAX_TEXT_BYTES ? "text" : rule.maxBytes === MAX_BINARY_BYTES ? "text10" : "text?";
}

test("the shared case table has rows", () => {
  expect(cases.length).toBeGreaterThan(50);
  expect(cases.every((c) => ["no", "text", "text10", "binary"].includes(c.plain) && ["yes", "no"].includes(c.note))).toBe(true);
});

describe.each(cases)("$path", ({ plain, obsidian, note, path }) => {
  test("classify without obsidianConfig", () => expect(label(classify(path))).toBe(plain));
  test("classify with obsidianConfig", () => expect(label(classify(path, { obsidianConfig: true }))).toBe(obsidian));
  test("isWritablePath (MCP)", () => expect(isWritablePath(path)).toBe(note === "yes"));
  test("a note is always a 1MB text file", () => {
    if (note === "yes") expect(classify(path)).toEqual({ kind: "text", maxBytes: MAX_TEXT_BYTES });
  });
  test("obsidianConfig: false is the same as leaving it out", () => {
    expect(classify(path, { obsidianConfig: false })).toEqual(classify(path));
    expect(isEditablePath(path, { obsidianConfig: false })).toBe(isEditablePath(path));
  });
  test("moving and deleting: .obsidian/ only with obsidianConfig", () => {
    if (path.startsWith(".obsidian/")) {
      expect(isEditablePath(path)).toBe(false);
      expect(isEditablePath(path, { obsidianConfig: true })).toBe(obsidian !== "no");
    }
  });
});

test("moving and deleting keep the old rule: any non-hidden file or folder outside Library/Std", () => {
  for (const path of ["folder", "a/b", "画像/a.png", "notes.txt", "Thumbs.db", "~$x.docx"]) expect(isEditablePath(path)).toBe(true);
  for (const path of ["", ".git", ".obsidian", "a/.trash/x", "Library/Std/x.md", "a//b", "a\\b", "x:y"]) expect(isEditablePath(path)).toBe(false);
  // フォルダとしての .obsidian/plugins は、obsidianConfig があっても動かせない
  expect(isEditablePath(".obsidian/plugins", { obsidianConfig: true })).toBe(false);
  // 長さは UTF-16 の単位で数える（デスクトップと同じ。日本語は1文字1単位）
  expect(isEditablePath("日".repeat(1024))).toBe(true);
  expect(isEditablePath("日".repeat(1025))).toBe(false);
});

test("excluded names match any segment", () => {
  expect(isExcludedName("a/.DS_Store")).toBe(true);
  expect(isExcludedName("a/.trash/b.md")).toBe(true);
  expect(isExcludedName("a/b.md")).toBe(false);
});

describe("readLimitedText", () => {
  const post = (body: string | ReadableStream, headers: Record<string, string> = {}) =>
    new Request("https://app.example/x", { method: "POST", body, headers, duplex: "half" } as RequestInit);

  test("reads a body under the limit", async () => {
    expect(await readLimitedText(post("hello"), 5)).toBe("hello");
    expect(await readLimitedText(post("日本"), 6)).toBe("日本");
  });
  test("decodes characters split across chunks", async () => {
    const bytes = new TextEncoder().encode("日本語");
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 2) controller.enqueue(bytes.subarray(i, i + 2));
        controller.close();
      },
    });
    expect(await readLimitedText(post(stream), 9)).toBe("日本語");
  });
  test("refuses by Content-Length before reading the body", async () => {
    let pulled = false;
    const stream = new ReadableStream(
      { pull(controller) { pulled = true; controller.enqueue(new Uint8Array(1)); controller.close(); } },
      { highWaterMark: 0 },
    );
    expect(await readLimitedText(post(stream, { "Content-Length": String(MAX_REQUEST_BYTES + 1) }), MAX_REQUEST_BYTES)).toBe("too-large");
    expect(pulled).toBe(false);
  });
  test("stops reading once a body without Content-Length grows past the limit", async () => {
    let chunks = 0;
    const stream = new ReadableStream({
      pull(controller) {
        chunks++;
        controller.enqueue(new Uint8Array(1024));
        if (chunks > 100) controller.close();
      },
    });
    expect(await readLimitedText(post(stream), 4096)).toBe("too-large");
    expect(chunks).toBeLessThan(10);
  });
});
