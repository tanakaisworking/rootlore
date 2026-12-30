import { h } from "preact";
import { render } from "preact-render-to-string";
import { expect, test, vi } from "vitest";
import { defaultSettingsTab, requestSettingsTab, settingsTabEvent, settingsTabFor, settingsTabs } from "./vault_web_settings_tabs.ts";
import { SettingsTabPanel, SettingsTabs } from "./vault_web_settings_ui.tsx";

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
      h(SettingsTabPanel, { idPrefix: "x", id: "b", children: "body" }),
    ]),
  );
  expect(html).toContain('role="tablist"');
  expect(html.match(/role="tab"/g)).toHaveLength(2);
  expect(html).toMatch(/id="x-tab-b"[^>]*aria-selected="true"|aria-selected="true"[^>]*id="x-tab-b"/);
  expect(html).toContain('aria-controls="x-panel-b"');
  expect(html).toContain('role="tabpanel" id="x-panel-b" aria-labelledby="x-tab-b"');
  // 選んでいるタブだけがキーボードの tab で止まる
  expect(html.match(/tabindex="0"/g)).toHaveLength(1);
  expect(html.match(/tabindex="-1"/g)).toHaveLength(1);
});
