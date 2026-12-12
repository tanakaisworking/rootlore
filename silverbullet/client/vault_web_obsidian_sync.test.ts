import { expect, test } from "vitest";
import {
  canStart,
  daemonLabel,
  failureKind,
  failureText,
  obsidianToggle,
  openResultText,
  parsePreview,
  previewRows,
  stopReasonText,
  type SyncOverview,
  syncScreen,
} from "./vault_web_obsidian_sync.ts";

const base: SyncOverview = {
  supported: true,
  cli: true,
  configured: true,
  folder: "/Users/me/Documents/Rootlore/notes",
  folderOk: true,
  repo: "me/notes (main)",
  obsidian: false,
  allowPublic: false,
  autostart: true,
  daemon: "running",
  status: { conflicts: [], lastPullAt: 1, lastPushAt: 1, pending: 0, stopReason: null, lastError: null },
  defaultFolder: "/Users/me/Documents/Rootlore/notes",
};

test("画面の分かれ目", () => {
  expect(syncScreen(null)).toBe("loading");
  expect(syncScreen("error")).toBe("error");
  expect(syncScreen({ ...base, supported: false })).toBe("unsupported");
  expect(syncScreen({ ...base, cli: false })).toBe("no-cli");
  expect(syncScreen({ ...base, configured: false })).toBe("setup");
  expect(syncScreen(base)).toBe("ready");
});

test("常駐の様子と、止めている理由", () => {
  expect(daemonLabel(base).tone).toBe("ok");
  expect(daemonLabel({ ...base, daemon: "paused" }).tone).toBe("warn");
  expect(daemonLabel({ ...base, daemon: "stopped" }).tone).toBe("off");
  expect(daemonLabel({ ...base, status: { ...base.status!, stopReason: "login" } }).tone).toBe("warn");
  expect(stopReasonText(null)).toBeNull();
  for (const reason of ["login", "public", "folder", "repo", "deletes", "unknown"]) {
    expect(stopReasonText(reason)).toBeTruthy();
  }
  expect(stopReasonText("deletes")).toContain("rootlore sync confirm-deletes");
});

// CLI の文言（cli/src/main.rs の LOGIN_NEEDED、cli/src/sync/mod.rs の PUBLIC_REFUSED など）から見分ける
test("CLI の失敗を見分ける", () => {
  const r = (output: string, timedOut = false) => ({ ok: false, code: 1, output, timedOut });
  expect(failureKind(r("ログインが必要です。rootlore login を実行してください。"))).toBe("login");
  expect(failureKind(r("Public のリポジトリなので… --allow-public を付けてください"))).toBe("public");
  expect(failureKind(r("もう同期しています: /x（同期フォルダは今は1つだけです）"))).toBe("already");
  expect(failureKind(r("rootlore: GitHub のリポジトリが空です（コミットがまだありません）。…"))).toBe("empty");
  expect(failureKind(r("クラウド同期フォルダ（iCloud Drive…）は…同期先にできません"))).toBe("folder");
  expect(failureKind(r("", true))).toBe("timeout");
  expect(failureKind("busy")).toBe("busy");
  expect(failureKind(r("Rootlore に届きませんでした"))).toBe("other");
  expect(failureText("login")).toBeTruthy();
});

test(".obsidian/ の同期は、公開リポジトリではオンにできない（オフにはできる）", () => {
  expect(obsidianToggle(base, true)).toEqual({ disabled: false, reason: null });
  expect(obsidianToggle(base, undefined)).toEqual({ disabled: false, reason: null });
  const pub = obsidianToggle(base, false);
  expect(pub.disabled).toBe(true);
  expect(pub.reason).toBeTruthy();
  expect(obsidianToggle({ ...base, status: { ...base.status!, stopReason: "public" } }, undefined).disabled).toBe(true);
  expect(obsidianToggle({ ...base, obsidian: true }, false).disabled).toBe(false);
  expect(obsidianToggle({ ...base, configured: false }, true).disabled).toBe(true);
});

test("Obsidian で開けなかったときの案内", () => {
  expect(openResultText("opened")).toBeNull();
  expect(openResultText("not-installed")).toContain("obsidian.md");
  for (const r of ["failed", "missing", "not-set-up"] as const) expect(openResultText(r)).toBeTruthy();
});

const previewLine = JSON.stringify({
  folder: "/Users/me/Vault",
  repo: "me/notes",
  branch: "main",
  same: 3,
  localOnly: 120,
  remoteOnly: 1,
  differ: 2,
  held: 0,
  paused: 0,
  other: 0,
  differPaths: ["日記/a.md", "b.md"],
});

test("初回の確認（--dry-run --json）を読む", () => {
  const p = parsePreview(`注意: 何か\n${previewLine}\n`)!;
  expect(p.repo).toBe("me/notes");
  expect(p.differPaths).toEqual(["日記/a.md", "b.md"]);
  // 4区分はいつも出し、そのほかは1件以上のときだけ
  expect(previewRows(p).map((r) => [r.key, r.count])).toEqual([["same", 3], ["localOnly", 120], ["remoteOnly", 1], ["differ", 2]]);
  expect(previewRows({ ...p, held: 1, paused: 25, other: 2 }).map((r) => [r.key, r.count])).toEqual([
    ["same", 3],
    ["localOnly", 120],
    ["remoteOnly", 1],
    ["differ", 2],
    ["held", 1],
    ["paused", 25],
    ["other", 2],
  ]);
  // 形が違う・読めないものは null（画面は「完了できませんでした」と出す）
  expect(parsePreview("")).toBeNull();
  expect(parsePreview("{broken")).toBeNull();
  expect(parsePreview(JSON.stringify({ ...JSON.parse(previewLine), differ: -1 }))).toBeNull();
  expect(parsePreview(JSON.stringify({ ...JSON.parse(previewLine), repo: 1 }))).toBeNull();
});

test("比べ終えて Obsidian Sync をオフにしたときだけ始められる", () => {
  const checked = { folder: "/Users/me/Vault", preview: parsePreview(previewLine)! };
  expect(canStart(null, "/Users/me/Vault", true)).toBe(false);
  expect(canStart(checked, "/Users/me/Vault", false)).toBe(false);
  expect(canStart(checked, "/Users/me/Vault", true)).toBe(true);
  // 比べたあとでフォルダを選び直したら、比べ直す
  expect(canStart(checked, "/Users/me/Other", true)).toBe(false);
});

