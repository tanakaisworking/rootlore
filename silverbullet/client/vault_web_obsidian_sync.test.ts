import { expect, test } from "vitest";
import {
  daemonLabel,
  failureKind,
  failureText,
  obsidianToggle,
  openResultText,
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
