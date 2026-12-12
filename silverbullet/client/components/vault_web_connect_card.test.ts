import { h, type VNode } from "preact";
import { render } from "preact-render-to-string";
import { expect, test, vi } from "vitest";
import type { Client } from "../client.ts";
import { ConnectButton, showConnectCard } from "./vault_web_connect_card.tsx";

test("まだ繋いでいないときだけ、サイドバーの下に連携の案内を出す", () => {
  expect(showConnectCard({ connected: false })).toBe(true);
});

test("繋いだあとは出さない", () => {
  expect(showConnectCard({ connected: true })).toBe(false);
});

test("判定が無いときは出さない（デスクトップ版など、口が connected を返さない場合）", () => {
  expect(showConnectCard({})).toBe(false);
});

// 「GitHubに接続」が /v の外（/Library/Std/...）へのリンクに戻ると、Service Worker の範囲の外に出て
// 「読み込んでいます…」のまま止まる。アプリの中でアカウントのページへ移ることを固定する
test("「GitHubに接続」は、リンクでなくアプリの中でアカウントのページを開く", () => {
  const navigate = vi.fn(() => Promise.resolve());
  const client = { navigate, reportError: () => {} } as unknown as Client;
  const html = render(h(ConnectButton, { client, className: "vw-home-connect" }));
  expect(html).toContain("<button");
  expect(html).not.toContain("href=");
  const button = ConnectButton({ client, className: "vw-home-connect" }) as VNode<{ onClick: () => void }>;
  button.props.onClick();
  expect(navigate).toHaveBeenCalledWith({ path: "Library/Std/Rootlore/アカウント.md" });
});
