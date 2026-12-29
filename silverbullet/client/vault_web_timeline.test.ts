import { expect, test } from "vitest";
import {
  badgeLabel,
  dayRange,
  groupSessions,
  inFoldFolder,
  matchesWriter,
  mergeTimeline,
  parseTrailers,
  prefsKey,
  readPrefs,
  shouldFold,
  type TimelineCommit,
  toTimelineCommit,
  writePrefs,
  writerKind,
} from "./vault_web_timeline.ts";

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 30, 0, 0) + minutes * 60_000).toISOString();
const commit = (sha: string, minutes: number, extra: Partial<TimelineCommit> = {}): TimelineCommit => ({
  sha,
  title: "t " + sha,
  date: at(minutes),
  author: "kota",
  ...extra,
});
const raw = (message: string) => ({
  sha: "s",
  commit: { message, author: { name: "kota", date: at(0) }, committer: { date: at(1) } },
});

test("reads the trailer and the path list from a Rootlore commit message", () => {
  const c = toTimelineCommit(
    raw("Rootlore: メモ ほか1件\n\nメモ.md\nDaily/2026-12-30.md\n\nRootlore-Via: mcp\nRootlore-Actor: claude-code\nRootlore-Model: claude-opus-5-6"),
  );
  expect(c).toMatchObject({ via: "mcp", actor: "claude-code", model: "claude-opus-5-6", paths: ["メモ.md", "Daily/2026-12-30.md"] });
  expect(c.title).toBe("Rootlore: メモ ほか1件");
});

test("an old Rootlore commit without a trailer still lists its paths, other commits do not", () => {
  expect(toTimelineCommit(raw("Rootlore: a\n\na.md")).paths).toEqual(["a.md"]);
  expect(toTimelineCommit(raw("Rootlore: a\n\na.md")).via).toBeUndefined();
  // 外から push された本文は読まない
  expect(toTimelineCommit(raw("fix typo\n\nlong explanation here")).paths).toBeUndefined();
  // 移動・削除は本文にパスが無い
  const move = toTimelineCommit(raw("Rootlore: Move a → b\n\nRootlore-Via: web\nRootlore-Actor: human"));
  expect(move.paths).toBeUndefined();
  expect(move.via).toBe("web");
});

test("a message with no trailer falls back to the author name", () => {
  const c = toTimelineCommit(raw("update"));
  expect(c).toEqual({ sha: "s", title: "update", date: at(0), committed: at(1), author: "kota" });
  expect(parseTrailers("a\n\nRootlore-Via: unknown-route")).toBeUndefined();
  expect(writerKind(c)).toBe("unknown");
  expect(badgeLabel(c)).toBeUndefined();
});

test("badge text carries the information in words", () => {
  expect(badgeLabel({ via: "web", actor: "human" })).toBe("web");
  expect(badgeLabel({ via: "mcp", actor: "claude-code", model: "claude-opus-5-6" })).toBe("MCP · claude-code · claude-opus-5-6");
  expect(badgeLabel({ via: "cli" })).toBe("CLI");
});

test("writer kinds: untagged commits are neither human nor AI", () => {
  expect(writerKind({ via: "web", actor: "human" })).toBe("human");
  expect(writerKind({ via: "mcp" })).toBe("ai");
  expect(writerKind({ via: "cli", actor: "my-bot" })).toBe("ai");
  expect(writerKind({ via: "cli" })).toBe("unknown");
  expect(writerKind({})).toBe("unknown");
  expect(matchesWriter({}, "human")).toBe(false);
  expect(matchesWriter({}, "ai")).toBe(false);
  expect(matchesWriter({}, "all")).toBe(true);
});

test("groups neighbours by writer within 10 minutes, as a chain", () => {
  // 新しい順。0, 8, 16 分は鎖でつながる（隣との間隔が 10 分以内）
  const list = [commit("c", 16), commit("b", 8), commit("a", 0), commit("z", -30)];
  const groups = groupSessions(list);
  expect(groups.map((g) => g.commits.map((c) => c.sha))).toEqual([["c", "b", "a"], ["z"]]);
  expect(groups[0]).toMatchObject({ id: "c", newest: Date.parse(at(16)), oldest: Date.parse(at(0)) });
});

test("a gap just over 10 minutes or a different writer starts a new group", () => {
  expect(groupSessions([commit("b", 11), commit("a", 0)]).length).toBe(2);
  expect(groupSessions([commit("b", 10), commit("a", 0)]).length).toBe(1);
  const mixed = [
    commit("c", 5, { via: "mcp", actor: "x", model: "m1" }),
    commit("b", 4, { via: "mcp", actor: "x", model: "m2" }),
    commit("a", 3, { author: "other" }),
  ];
  expect(groupSessions(mixed).length).toBe(3);
});

test("a group never runs longer than 24 hours", () => {
  const list = Array.from({ length: 200 }, (_, i) => commit("c" + i, (200 - i) * 9));
  const groups = groupSessions(list);
  expect(groups.length).toBeGreaterThan(1);
  for (const g of groups) expect(g.newest - g.oldest).toBeLessThanOrEqual(24 * 3_600_000);
});

test("counts distinct notes from the commits whose paths are known", () => {
  const g = groupSessions([
    commit("c", 2, { paths: ["a.md", "img/x.png"] }),
    commit("b", 1, { paths: ["a.md", "b.md"] }),
    commit("a", 0),
  ])[0]!;
  expect(g.commits.length).toBe(3);
  expect(g.paths).toEqual(["a.md", "img/x.png", "b.md"]);
  expect(g.notes).toBe(2);
  // パスが 1 つも分からない塊は、ノート数を出さない
  expect(groupSessions([commit("a", 0)])[0]!.notes).toBeUndefined();
});

test("folds working folders case-insensitively and big imports, but not unknown paths", () => {
  const folders = ["tmp", "inbox", "Clippings", "attachments", ".obsidian"];
  expect(inFoldFolder("TMP/x.md", folders)).toBe(true);
  expect(inFoldFolder("tmpfile.md", folders)).toBe(false);
  expect(shouldFold({ paths: ["tmp/a.md", ".obsidian/app.json"], notes: 1 }, folders)).toBe(true);
  expect(shouldFold({ paths: ["tmp/a.md", "Notes/b.md"], notes: 2 }, folders)).toBe(false);
  const many = Array.from({ length: 20 }, (_, i) => "Notes/n" + i + ".md");
  expect(shouldFold({ paths: many, notes: 20 }, folders)).toBe(true);
  expect(shouldFold({ paths: many.slice(1), notes: 19 }, folders)).toBe(false);
  expect(shouldFold({}, folders)).toBe(false);
  // 利用者が足したフォルダ
  expect(shouldFold({ paths: ["Archive/a.md"], notes: 1 }, [...folders, "archive"])).toBe(true);
});

test("a selected day becomes a UTC since/until range", () => {
  expect(dayRange("2026-12-30")).toEqual({ since: "2026-12-30T00:00:00Z", until: "2026-12-30T23:59:59Z" });
  expect(dayRange("2026-02-30")).toBeUndefined();
  expect(dayRange("tomorrow")).toBeUndefined();
});

test("merging keeps the new commits first and each commit once, up to the limit", () => {
  const prev = [commit("b", 1), commit("a", 0)];
  expect(mergeTimeline([commit("c", 2), commit("b", 1)], prev, 10).map((c) => c.sha)).toEqual(["c", "b", "a"]);
  expect(mergeTimeline([commit("c", 2)], prev, 2).map((c) => c.sha)).toEqual(["c", "b"]);
});

test("preferences are stored per repository on the device and bad values fall back", () => {
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
  const repo = { owner: "o", repo: "r" };
  expect(readPrefs(storage, repo)).toEqual({ folders: ["tmp", "inbox", "Clippings", "attachments", ".obsidian"], badges: true });
  writePrefs(storage, repo, { folders: [" Archive/ ", "", "archive"], badges: false });
  expect(prefsKey(repo)).toBe("silverbullet.vw-timeline:o/r");
  expect(readPrefs(storage, repo)).toEqual({ folders: ["Archive"], badges: false });
  expect(readPrefs(storage, { owner: "o", repo: "other" }).badges).toBe(true);
  store.set(prefsKey(repo), "{broken");
  expect(readPrefs(storage, repo).badges).toBe(true);
});


test("keeps the committer time and does not read an ordinary description as a path list", () => {
  expect(toTimelineCommit(raw("Rootlore: a\n\na.md")).committed).toBe(at(1));
  expect(toTimelineCommit(raw("Rootlore: a\n\nこの変更では設定を直しました。\n次に確認します。")).paths).toBeUndefined();
  expect(toTimelineCommit(raw("Rootlore: a\n\nRootlore-Via: web\nRootlore-Actor: human\n\nRootlore-Via: cli")).paths).toBeUndefined();
});
