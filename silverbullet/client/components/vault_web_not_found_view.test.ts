import { h } from "preact";
import { render } from "preact-render-to-string";
import { expect, test } from "vitest";
import type { Client } from "../client.ts";
import { VaultWebPageView } from "./vault_web_dialogs.tsx";
import { NotFoundView } from "./vault_web_unconfirmed_view.tsx";

function clientWith(contentManager: Record<string, unknown>) {
  return { bootConfig: { connected: true }, contentManager } as unknown as Client;
}

test("the doesn't-exist screen explains it and offers Reload", () => {
  const html = render(h(NotFoundView, { client: clientWith({}) }));
  expect(html).toMatch(/このノートは存在しません|This note doesn.t exist/);
  expect(html).toMatch(/再読み込み|Reload/);
  expect(html).not.toContain("最新の状態に更新");
  expect(html).not.toContain("Refresh from GitHub");
  expect(html).not.toContain("disabled");
});

test("while checking, it shows the loading mark and no button, so it can't be pressed twice", () => {
  const html = render(h(NotFoundView, { client: clientWith({ retryingMissing: "Missing" }) }));
  expect(html).toContain("vw-boot-spinner");
  expect(html).not.toContain("<button");
});

test("the page view shows it only for the page content_manager marked as not found", () => {
  const client = clientWith({ notFoundShown: "Missing" });
  expect(render(h(VaultWebPageView, { client, path: "Missing.md" }))).toContain("vw-page");
  expect(render(h(VaultWebPageView, { client, path: "はじめに.md" }))).toBe("");
});
