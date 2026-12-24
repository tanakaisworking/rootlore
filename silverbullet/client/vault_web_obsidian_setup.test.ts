import { expect, test } from "vitest";
import {
  finishObsidianSetup,
  obsidianSetupKey,
  planObsidianSetup,
  reviewNeeded,
  setupText,
  shouldShowObsidianSetup,
  startActions,
  stepMarks,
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
const app = { owner: "me", repo: "notes", branch: "main" };
const fresh = { new: true, vault: false, cloud: false };

test("新しい空のフォルダだけ、確認なしで始める", () => {
  expect(reviewNeeded({ preview: preview(), state: fresh }, app)).toBeNull();
  expect(reviewNeeded({ preview: preview(), state: { ...fresh, new: false } }, app)).toEqual({ used: true, vault: false, cloud: false, repo: null });
  // 空に見えても、送るものや食い違いが1件でもあれば確認する
  for (const key of ["same", "localOnly", "differ", "held", "paused", "other"] as const) {
    expect(reviewNeeded({ preview: preview({ [key]: 1 }), state: fresh }, app)?.used).toBe(true);
  }
});

test("クラウドの中のフォルダと、アプリと違うリポジトリは、空でも確認する", () => {
  expect(reviewNeeded({ preview: preview(), state: { ...fresh, cloud: true } }, app)).toEqual({ used: false, vault: false, cloud: true, repo: null });
  const other = reviewNeeded({ preview: preview({ repo: "me/other" }), state: fresh }, app);
  expect(other).toEqual({ used: false, vault: false, cloud: false, repo: { app: "me/notes", sync: "me/other" } });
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
  expect(startActions({ configured: false, folderOk: false })).toEqual(["init", "install"]);
  expect(startActions({ configured: true, folderOk: true, synced: true })).toEqual(["install"]);
  // 取り込みの記録を確かめられないときも、前から同期している人として扱う
  expect(startActions({ configured: true, folderOk: true, synced: null })).toEqual(["install"]);
  expect(startActions({ configured: true, folderOk: true })).toEqual(["install"]);
});

test("取り込みが済んでいないやり直しは、取り込みの続きから始める", () => {
  expect(startActions({ configured: true, folderOk: true, synced: false })).toEqual(["pull", "install"]);
  // 前に同期していた記録が残っていても、いまの取り込みが失敗していれば続きから
  expect(startActions({ configured: true, folderOk: true, synced: true }, { downloadFailed: true })).toEqual(["pull", "install"]);
});

test("設定のフォルダが無くなっていたら、選んだフォルダで最初から始める", () => {
  expect(startActions({ configured: true, folderOk: false, synced: false })).toEqual(["init", "install"]);
  // 遅いネットワークで確かめられなかっただけなら、続きから
  expect(startActions({ configured: true, folderOk: null, synced: false })).toEqual(["pull", "install"]);
});

test("手順の印は、実際に動かした操作に付く", () => {
  expect(stepMarks("login", false)).toEqual(["now", "todo", "todo"]);
  expect(stepMarks("preview", true)).toEqual(["failed", "todo", "todo"]);
  expect(stepMarks("init", true)).toEqual(["done", "failed", "todo"]);
  expect(stepMarks("pull", false)).toEqual(["done", "now", "todo"]);
  expect(stepMarks("install", true)).toEqual(["done", "done", "failed"]);
});

test("ブランチだけが違うときも止まり、両方のブランチを出す", () => {
  const other = reviewNeeded({ preview: preview({ branch: "draft" }), state: fresh }, app);
  expect(other?.repo).toEqual({ app: "me/notes (main)", sync: "me/notes (draft)" });
  expect(reviewNeeded({ preview: preview({ branch: "Main" }), state: fresh }, app)?.repo).toBeTruthy();
});

test("別の保管庫の中のフォルダは、空でもそうと伝える", () => {
  const inside = reviewNeeded({ preview: preview(), state: { new: false, vault: true, cloud: false } }, app);
  expect(inside?.used).toBe(true);
  expect(setupText("review", { review: inside }).body).toContain("別の保管庫の中");
});
