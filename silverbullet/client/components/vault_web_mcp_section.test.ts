import { expect, test } from "vitest";
import { localMcpConfigPath, mcpServerUrl } from "./vault_web_mcp_section.tsx";

test("Web 版は開いているサイトの /mcp を出す", () => {
  expect(mcpServerUrl("https://rootlore.app", false)).toBe("https://rootlore.app/mcp");
  expect(mcpServerUrl("https://preview.example.workers.dev", false)).toBe("https://preview.example.workers.dev/mcp");
});

test("デスクトップ版は手元のサーバーではなく rootlore.app の /mcp を出す", () => {
  expect(mcpServerUrl("http://127.0.0.1:37420", true)).toBe("https://rootlore.app/mcp");
});

// mcp_config.rs の prepare() が書く場所（識別子は tauri.conf.json の jp.hibachi.rootlore）。どちらかを変えたら両方直す
test("内蔵サーバーの接続の設定は、mcp_config.rs が書く場所を指す", () => {
  expect(localMcpConfigPath("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")).toBe(
    "~/Library/Application Support/jp.hibachi.rootlore/mcp.json",
  );
  expect(localMcpConfigPath("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe(
    "%LOCALAPPDATA%\\jp.hibachi.rootlore\\mcp.json",
  );
});
