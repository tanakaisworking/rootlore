import { h } from "preact";
import { render } from "preact-render-to-string";
import { expect, test, vi } from "vitest";
import {
  defaultSettingsTab,
  parseSettingsTab,
  requestSettingsTab,
  settingsTabEvent,
  settingsTabFor,
  settingsTabs,
} from "./vault_web_settings_tabs.ts";
import { nextTabId, SettingsTabPanel, SettingsTabs } from "./vault_web_settings_ui.tsx";
import { openVaultWebPage } from "./vault_web_pages.ts";
import type { Client } from "../client.ts";

test("コマンドと直接のアドレスは、アカウント・スキル・要望の各タブに着く。設定そのものは着くタブを決めない", () => {
  expect(settingsTabFor("account")).toBe("account");
  expect(settingsTabFor("skills")).toBe("skills");
  expect(settingsTabFor("feedback")).toBe("feedback");
  expect(settingsTabFor("settings")).toBeUndefined();
  expect(settingsTabFor("share")).toBeUndefined();
  // 最初のタブはアカウント（未接続の人のログインの入口がある）
  expect(defaultSettingsTab).toBe("account");
  expect(settingsTabs[0]).toBe("account");
});

test("タブの切り替えの合図は、設定の画面が聞いているイベントで送る", () => {
  const dispatch = vi.fn();
  vi.stubGlobal("dispatchEvent", dispatch);
  try {
    requestSettingsTab("integrations");
  } finally {
    vi.unstubAllGlobals();
  }
  const event = dispatch.mock.calls[0][0] as CustomEvent;
  expect(event.type).toBe(settingsTabEvent);
  expect(event.detail).toBe("integrations");
});

test("タブは tablist・tab・tabpanel の関係で出し、選んだタブだけを tab 順に入れる", () => {
  const tabs = [
    { id: "a", label: "A" },
    { id: "b", label: "B" },
  ];
  const html = render(
    h("div", null, [
      h(SettingsTabs, { label: "Sections", idPrefix: "x", tabs, value: "b", onChange: vi.fn() }),
      h(SettingsTabPanel, { idPrefix: "x", id: "b", active: true, opened: true, children: "body" }),
      h(SettingsTabPanel, { idPrefix: "x", id: "a", active: false, opened: false, children: "later" }),
    ]),
  );
  expect(html).toContain('role="tablist"');
  expect(html.match(/role="tab"/g)).toHaveLength(2);
  expect(html).toMatch(/id="x-tab-b"[^>]*aria-selected="true"|aria-selected="true"[^>]*id="x-tab-b"/);
  expect(html).toContain('aria-controls="x-panel-b"');
  expect(html).toContain('role="tabpanel" id="x-panel-b" aria-labelledby="x-tab-b"');
  // 開いていないタブの枠も描く（aria-controls の指す先がある）。中身は開くまで描かない
  expect(html).toMatch(/id="x-panel-a"[^>]*hidden/);
  expect(html).not.toContain("later");
  // 選んでいるタブだけがキーボードの tab で止まる
  expect(html.match(/tabindex="0"/g)).toHaveLength(1);
  expect(html.match(/tabindex="-1"/g)).toHaveLength(1);
});

test("開いたことのあるタブは、隠れても中身を残す（入力途中の内容を消さない）", () => {
  const html = render(h(SettingsTabPanel, { idPrefix: "x", id: "a", active: false, opened: true, children: "kept" }));
  expect(html).toContain("kept");
  expect(html).toMatch(/hidden/);
});

test("左右の矢印・Home・End で移るタブは、並びの端でつながる", () => {
  const ids = ["a", "b", "c"];
  expect(nextTabId(ids, "a", "ArrowRight")).toBe("b");
  expect(nextTabId(ids, "c", "ArrowRight")).toBe("a");
  expect(nextTabId(ids, "a", "ArrowLeft")).toBe("c");
  expect(nextTabId(ids, "b", "Home")).toBe("a");
  expect(nextTabId(ids, "b", "End")).toBe("c");
  expect(nextTabId(ids, "b", "Enter")).toBeUndefined();
  expect(nextTabId(ids, "z", "ArrowRight")).toBeUndefined();
});

test("覚えておいたタブは、並びにある名前だけ受け取る", () => {
  expect(parseSettingsTab("display")).toBe("display");
  expect(parseSettingsTab("nope")).toBeUndefined();
  expect(parseSettingsTab(null)).toBeUndefined();
});

test("アカウント・スキル・要望を開くと、すでにその場所に居ても、そのタブへ切り替えさせる", async () => {
  const dispatch = vi.fn();
  vi.stubGlobal("dispatchEvent", dispatch);
  try {
    const navigate = vi.fn(async () => {});
    await openVaultWebPage({ navigate } as unknown as Client, "skills");
    expect((dispatch.mock.calls[0][0] as CustomEvent).detail).toBe("skills");
    dispatch.mockClear();
    await openVaultWebPage({ navigate } as unknown as Client, "settings");
    expect(dispatch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
