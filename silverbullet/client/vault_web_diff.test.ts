import { describe, expect, it } from "vitest";
import { diffView, foldHunks, MAX_DIFF_LINES, parsePatch, toCommitFile } from "./vault_web_diff.ts";

const patch = [
  "@@ -1,4 +1,4 @@",
  " # Title",
  "-old line",
  "+new line",
  " keep",
  " keep2",
  "@@ -20,3 +20,4 @@ section",
  " a",
  "+added",
  " b",
  "\\ No newline at end of file",
].join("\n");

describe("unified diff の読み取り", () => {
  it("追加・削除・前後の行に分け、行番号を数える", () => {
    const hunks = parsePatch(patch);
    expect(hunks).toHaveLength(2);
    expect(hunks[0]!.newStart).toBe(1);
    expect(hunks[0]!.lines).toEqual([
      { kind: "ctx", text: "# Title", oldNo: 1, newNo: 1 },
      { kind: "del", text: "old line", oldNo: 2 },
      { kind: "add", text: "new line", newNo: 2 },
      { kind: "ctx", text: "keep", oldNo: 3, newNo: 3 },
      { kind: "ctx", text: "keep2", oldNo: 4, newNo: 4 },
    ]);
    expect(hunks[1]!.newStart).toBe(20);
    // "\ No newline at end of file" は行にしない
    expect(hunks[1]!.lines.map((l) => l.kind)).toEqual(["ctx", "add", "ctx"]);
  });

  it("@@ が無い patch も 1 つのまとまりとして読み、+++ のような本文の行も追加として数える", () => {
    const hunks = parsePatch("+first\n+++ not a header\n-gone\n");
    expect(hunks).toHaveLength(1);
    expect(hunks[0]!.lines.map((l) => [l.kind, l.text])).toEqual([["add", "first"], ["add", "++ not a header"], ["del", "gone"]]);
  });

  it("CRLF と、先頭の空白が落ちた空の文脈行を壊さない", () => {
    const hunks = parsePatch("@@ -1,3 +1,3 @@\r\n a\r\n\r\n-b\r\n+c\r\n");
    expect(hunks[0]!.lines.map((l) => l.kind)).toEqual(["ctx", "ctx", "del", "add"]);
  });

  it("空の patch は何も返さない", () => {
    expect(parsePatch("")).toEqual([]);
  });
});

describe("長い差分を畳む", () => {
  const many = (n: number) => "@@ -1," + n + " +1," + n + " @@\n" + Array.from({ length: n }, (_, i) => "+line " + i).join("\n");

  it("上限以内ならそのまま", () => {
    const hunks = parsePatch(many(MAX_DIFF_LINES));
    expect(foldHunks(hunks)).toEqual({ hunks, hidden: 0 });
  });

  it("上限を超えたら、先頭から上限の行数だけ残し、残りの行数を返す", () => {
    const folded = foldHunks(parsePatch(many(MAX_DIFF_LINES + 25)));
    expect(folded.hidden).toBe(25);
    expect(folded.hunks.flatMap((h) => h.lines)).toHaveLength(MAX_DIFF_LINES);
  });

  it("複数の hunk をまたいでも上限で切れる", () => {
    const two = parsePatch(many(5) + "\n" + many(5));
    const folded = foldHunks(two, 7);
    expect(folded.hidden).toBe(3);
    expect(folded.hunks.map((h) => h.lines.length)).toEqual([5, 2]);
  });
});

describe("差分の出し方", () => {
  it("patch があれば hunk を出す", () => {
    expect(diffView({ status: "modified", additions: 1, deletions: 1, patch }).kind).toBe("hunks");
  });

  it("GitHub が patch を省いた（大きすぎる・バイナリ）ときは、クラッシュせず出せない扱いにする", () => {
    expect(diffView({ status: "modified", additions: 5000, deletions: 20 })).toEqual({ kind: "unavailable" });
    expect(diffView({ status: "modified", additions: 1, deletions: 0, patch: "   " })).toEqual({ kind: "unavailable" });
  });

  it("名前の変更だけ・内容の変更なしは、それぞれの案内にする", () => {
    expect(diffView({ status: "renamed", additions: 0, deletions: 0 })).toEqual({ kind: "rename-only" });
    expect(diffView({ status: "modified", additions: 0, deletions: 0, patch: "" })).toEqual({ kind: "no-content-change" });
    // バイナリの追加・削除は変更行が 0 でも「変更なし」と言わない
    expect(diffView({ status: "added", additions: 0, deletions: 0 })).toEqual({ kind: "unavailable" });
    expect(diffView({ status: "removed", additions: 0, deletions: 0 })).toEqual({ kind: "unavailable" });
  });

  it("名前の変更と内容の変更が一緒なら、patch から差分を出す", () => {
    expect(diffView({ status: "renamed", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n a\n+b" }).kind).toBe("hunks");
  });
});

describe("files[] の整え方", () => {
  it("patch と blob SHA を捨てない", () => {
    expect(toCommitFile({ filename: "a.md", status: "modified", additions: 2, deletions: 1, sha: "s", patch: "@@" })).toEqual({
      filename: "a.md",
      status: "modified",
      additions: 2,
      deletions: 1,
      sha: "s",
      patch: "@@",
    });
    expect(toCommitFile({ filename: "b.png", status: "added" })).toEqual({ filename: "b.png", status: "added", additions: 0, deletions: 0 });
  });
});
