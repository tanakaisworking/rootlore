import { expect, test } from "vitest";
import {
  canStart,
  daemonLabel,
  failureKind,
  failureText,
  heldNameReason,
  obsidianToggle,
  openResultText,
  parsePreview,
  previewRows,
  startProgressView,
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
  expect(daemonLabel({ ...base, synced: false }).tone).toBe("warn");
  expect(daemonLabel({ ...base, synced: null }).tone).toBe("ok");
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
  expect(failureKind(r("canceled"))).toBe("canceled");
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
  expect(openResultText("choose")).toContain("保管庫としてフォルダを開く");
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

test("比べ終えて Obsidian Sync を切断したときだけ始められる", () => {
  const checked = { folder: "/Users/me/Vault", preview: parsePreview(previewLine)!, state: { new: false, vault: false, cloud: false } };
  expect(canStart(null, "/Users/me/Vault", true)).toBe(false);
  expect(canStart(checked, "/Users/me/Vault", false)).toBe(false);
  expect(canStart(checked, "/Users/me/Vault", true)).toBe(true);
  // 比べたあとでフォルダを選び直したら、比べ直す
  expect(canStart(checked, "/Users/me/Other", true)).toBe(false);
});

test("同期を始める途中の表示: 件数が届くまでは割合を出さず、届いたら N / M 件と割合", () => {
  expect(startProgressView(null, null)).toBeNull();
  expect(startProgressView("preview", { done: 1, total: 2 })).toBeNull();
  // CLI がまだ数えていない（走査中）、書くものがない、形が違う、は割合なし
  for (const p of [null, { done: 0, total: 0 }, { done: 3, total: 2 }, { done: -1, total: 2 }, { done: 0.5, total: 2 }]) {
    expect(startProgressView("init", p)).toEqual({ label: "ノートを取り込み中…", count: null, percent: null });
  }
  expect(startProgressView("init", { done: 0, total: 340 })).toEqual({ label: "ノートを取り込み中…", count: "0 / 340 件（0%）", percent: 0 });
  // 終わる前に 100% にしない（切り捨て）
  expect(startProgressView("init", { done: 339, total: 340 })?.percent).toBe(99);
  expect(startProgressView("init", { done: 340, total: 340 })?.count).toBe("340 / 340 件（100%）");
  // 次の段階も同じ表示のまま、割合なしで続く
  expect(startProgressView("install", { done: 340, total: 340 })).toEqual({ label: "自動起動を登録中…", count: null, percent: null });
});

test("名前のせいで同期していないファイルの理由", () => {
  const reasons = ["name", "taken", "case", "unknown"].map(heldNameReason);
  expect(reasons.every((r) => r.length > 0)).toBe(true);
  expect(new Set(reasons).size).toBe(4);
  // 次にすること（GitHub で名前を変える）は一覧の説明に1回だけ書き、1件ごとには繰り返さない
  expect(reasons.some((r) => r.includes("GitHub"))).toBe(false);
});
