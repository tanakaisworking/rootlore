import { expect, test } from "vitest";
import {
  finishObsidianSetup,
  obsidianSetupKey,
  planObsidianSetup,
  reviewNeeded,
  setupText,
  shouldShowObsidianSetup,
  startActions,
} from "./vault_web_obsidian_setup.ts";
import type { SyncPreview } from "./vault_web_obsidian_sync.ts";

function memory(initial?: string) {
  const values = new Map<string, string>(initial ? [[obsidianSetupKey, initial]] : []);
  return {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, v: string) => void values.set(k, v),
  };
}
const home = { path: "/v/", search: "", framed: false };
const connected = { connected: true, spaceFolderPath: "github:me/notes" };

test("初回の案内からつなぐほうへ進んだ人に、つないで戻った起動で1回だけ出す", () => {
  const s = memory();
  planObsidianSetup(s);
  // まだつないでいない間は出さない
  expect(shouldShowObsidianSetup({ connected: false }, s, home, true)).toBe(false);
  expect(shouldShowObsidianSetup(connected, s, home, true)).toBe(true);
  finishObsidianSetup(s);
  expect(shouldShowObsidianSetup(connected, s, home, true)).toBe(false);
  // 案内をもう一度見ても、自動では出さない
  planObsidianSetup(s);
  expect(shouldShowObsidianSetup(connected, s, home, true)).toBe(false);
});

test("更新前からつないでいる人と、案内を飛ばした人には出さない", () => {
  expect(shouldShowObsidianSetup(connected, memory(), home, true)).toBe(false);
  expect(shouldShowObsidianSetup(connected, undefined, home, true)).toBe(false);
});

test("ノートのリンク、埋め込み、自動テスト、アプリのない環境では出さない", () => {
  const s = memory("pending");
  expect(shouldShowObsidianSetup(connected, s, { ...home, path: "/v/a.md" }, true)).toBe(false);
  expect(shouldShowObsidianSetup(connected, s, { ...home, framed: true }, true)).toBe(false);
  expect(shouldShowObsidianSetup(connected, s, { ...home, search: "?headless" }, true)).toBe(false);
  expect(shouldShowObsidianSetup(connected, s, home, false)).toBe(false);
});

const preview = (counts: Partial<SyncPreview> = {}): SyncPreview => ({
  folder: "/f", repo: "me/notes", branch: "main", same: 0, localOnly: 0, remoteOnly: 340, differ: 0, held: 0, paused: 0, other: 0, differPaths: [], ...counts,
});
const app = { owner: "me", repo: "notes" };
const fresh = { new: true, cloud: false };

test("新しい空のフォルダだけ、確認なしで始める", () => {
  expect(reviewNeeded({ preview: preview(), state: fresh }, app)).toBeNull();
  expect(reviewNeeded({ preview: preview(), state: { new: false, cloud: false } }, app)).toEqual({ used: true, cloud: false, repo: null });
  // 空に見えても、送るものや食い違いが1件でもあれば確認する
  for (const key of ["same", "localOnly", "differ", "held", "paused", "other"] as const) {
    expect(reviewNeeded({ preview: preview({ [key]: 1 }), state: fresh }, app)?.used).toBe(true);
  }
});

test("クラウドの中のフォルダと、アプリと違うリポジトリは、空でも確認する", () => {
  expect(reviewNeeded({ preview: preview(), state: { new: true, cloud: true } }, app)).toEqual({ used: false, cloud: true, repo: null });
  const other = reviewNeeded({ preview: preview({ repo: "me/other" }), state: fresh }, app);
  expect(other).toEqual({ used: false, cloud: false, repo: { app: "me/notes", sync: "me/other" } });
  expect(setupText("review", { review: other }).body).toContain("me/other");
  // GitHub の名前は大文字と小文字を区別しない
  expect(reviewNeeded({ preview: preview({ repo: "Me/Notes" }), state: fresh }, app)).toBeNull();
});

test("終わりの見出しは、Obsidian での登録を確かめられたときだけ Obsidian とつながったと言う", () => {
  expect(setupText("done", { registered: true }).title).toContain("Obsidian");
  expect(setupText("done").title).not.toContain("Obsidian");
  expect(setupText("done").body.split("\n")[0]).toContain("続きます");
});

test("取り込みまで済んでいるやり直しは、自動起動の登録だけにする", () => {
  expect(startActions({ configured: false })).toEqual(["init", "install"]);
  expect(startActions({ configured: true })).toEqual(["install"]);
});
